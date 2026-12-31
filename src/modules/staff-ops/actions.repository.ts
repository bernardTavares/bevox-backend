/**
 * Actions ops (B4 — Módulo 17). UPDATE guardado idempotente (precedente
 * E+B3: RETURNING → 409 se perdeu) + ledger staff_manual_actions + audit
 * (padrão E+B3 insertApprovalAudit: actor_id NULL literal, staff id em
 * after_json) + publishRealtime. redispatchExecution reusa o seam B2
 * dispatchExecution + os builders de cutoff (orchestration/repository).
 * Reconciliação: guard/lease/version em conversation_pipeline_state.
 *
 * Nota id: staff_manual_actions.id é uuid PRIMARY KEY NOT NULL SEM default
 * de DB (migration 0006_majestic_the_phantom.sql) — raw `sql` execute NÃO
 * dispara o $defaultFn do Drizzle (mesmo caso de storeTraceBatch).
 * Logo geramos o id app-side com uuidv7(). audit_events.id mantém default
 * de DB (precedente insertApprovalAudit omite id).
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { dispatchExecution } from "@/integration/harness-dispatcher.js";
import { resolveExecutionMode } from "@/modules/autonomy/resolver.js";
import { closeAttempt, type AttemptCloseOutcome } from "@/modules/executions/attempts.js";
import { getAgentDispatchConfig } from "@/modules/orchestration/agent-profiles.js";
import { buildDispatchMessages, getOrgContext } from "@/modules/orchestration/repository.js";
import { publishExecutionUpdated, publishRealtime } from "@/modules/realtime/publish.js";
import { uuidv7 } from "@/shared/uuid.js";

export interface OpsExecutionRow {
  id: string;
  organization_id: string;
  conversation_id: string;
  buffer_window_id: string | null;
  status: string;
  channel_connection_id: string | null;
  conversation_key: string | null;
  // Replay lineage root (dispatch-contract amendment, aceito 2026-06-03);
  // NULL for an execution that is itself a root.
  original_execution_id: string | null;
}

export async function findExecutionForAction(id: string): Promise<OpsExecutionRow | null> {
  const r = await getDb().execute(sql`
    SELECT e.id, e.organization_id, e.conversation_id, e.buffer_window_id, e.status,
           e.original_execution_id,
           c.channel_connection_id, ps.conversation_key
    FROM executions e
    LEFT JOIN conversations c ON c.id = e.conversation_id
    LEFT JOIN conversation_pipeline_state ps ON ps.conversation_id = e.conversation_id
    WHERE e.id = ${id} LIMIT 1`);
  return (r.rows[0] as OpsExecutionRow | undefined) ?? null;
}

/** The staff actions that put a new execution in the place of one. */
export const REPLACING_ACTIONS = ["replay", "dead_letter_replay", "override_ai"] as const;

/**
 * Runs `work` while holding a lock of the database on one execution, so that
 * two presses of an action that replaces it, at the same instant, on this
 * process or another, run one after the other and the second can see what the
 * first did. The lock is the transaction's own and goes with it, however
 * `work` ends. `work` uses the usual connection: only the lock is held here.
 */
export async function underReplacementLock<T>(
  executionId: string,
  work: () => Promise<T>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`staff_replace|${executionId}`}))`,
    );
    return work();
  });
}

/**
 * The execution a staff action put in the place of this one, when one did: the
 * first, if there were ever more. The ledger line is written last by the
 * action, still under the lock, so it is what a second press finds.
 */
export async function findReplacement(executionId: string): Promise<string | null> {
  const r = await getDb().execute(sql`
    SELECT result_snapshot_json->>'new_execution_id' AS new_execution_id
      FROM staff_manual_actions
     WHERE execution_id = ${executionId}
       AND action_type IN (${sql.join(
         REPLACING_ACTIONS.map((a) => sql`${a}`),
         sql`, `,
       )})
       AND result_snapshot_json->>'new_execution_id' IS NOT NULL
     ORDER BY created_at, id LIMIT 1`);
  return (r.rows[0] as { new_execution_id: string } | undefined)?.new_execution_id ?? null;
}

/** How a staff status change ends the execution's open attempt. */
export interface AttemptClose {
  outcome: AttemptCloseOutcome;
  errorSummary?: string;
}

/**
 * Guarded status change of a staff action. Publishes execution.updated with
 * the new status when it changed the row, and closes the open attempt as
 * `attempt` says; the ledger event that follows (writeManualActionAndAudit)
 * names the action and carries no status. A lost race changes nothing.
 */
export async function guardedSetStatus(
  id: string,
  fromStatuses: string[],
  toStatus: string,
  attempt: AttemptClose,
): Promise<boolean> {
  const r = await getDb().execute(sql`
    UPDATE executions SET status = ${toStatus}, updated_at = now()
    WHERE id = ${id} AND status IN (${sql.join(
      fromStatuses.map((s) => sql`${s}`),
      sql`, `,
    )})
    RETURNING id, organization_id`);
  const updated = r.rows[0] as { id: string; organization_id: string } | undefined;
  if (!updated) return false;
  void publishExecutionUpdated(updated.organization_id, id, toStatus);
  await closeAttempt(id, attempt.outcome, attempt.errorSummary ?? null);
  return true;
}

export async function setConversationWaitingHuman(conversationId: string): Promise<void> {
  await getDb().execute(sql`
    UPDATE conversations
       SET status = 'waiting_human', current_owner_type = 'user',
           current_owner_id = NULL, updated_at = now()
     WHERE id = ${conversationId}`);
}

/**
 * Puts the AI back in charge of the conversation: owner 'ai', status 'open'.
 * Used by every staff action that is an explicit decision to have the AI
 * act (replay, dead-letter replay, override-ai).
 */
export async function setConversationOwnerAi(conversationId: string): Promise<void> {
  await getDb().execute(sql`
    UPDATE conversations
       SET status = 'open', current_owner_type = 'ai',
           current_owner_id = NULL, updated_at = now()
     WHERE id = ${conversationId}`);
}

export interface ConversationActionRow {
  id: string;
  organization_id: string;
  current_owner_type: string;
}

export async function findConversationForAction(
  conversationId: string,
): Promise<ConversationActionRow | null> {
  const r = await getDb().execute(sql`
    SELECT id, organization_id, current_owner_type
      FROM conversations WHERE id = ${conversationId} LIMIT 1`);
  return (r.rows[0] as ConversationActionRow | undefined) ?? null;
}

/**
 * Guarded return to the AI: only acts when a person or the queue owns the
 * conversation. Returns false when the AI already owned it (lost race → 409).
 */
export async function returnConversationToAi(conversationId: string): Promise<boolean> {
  const r = await getDb().execute(sql`
    UPDATE conversations
       SET status = 'open', current_owner_type = 'ai',
           current_owner_id = NULL, updated_at = now()
     WHERE id = ${conversationId} AND current_owner_type <> 'ai'
    RETURNING id`);
  return r.rows.length > 0;
}

/**
 * Ledger + audit of a staff action on a conversation (no execution). Same
 * non-transactional pattern as writeManualActionAndAudit.
 */
export async function writeConversationActionAndAudit(input: {
  organizationId: string;
  conversationId: string;
  actionType: string;
  auditAction: string;
  reason: string;
  actorStaffId: string;
}): Promise<void> {
  const db = getDb();
  await db.execute(sql`
    INSERT INTO staff_manual_actions
      (id, organization_id, execution_id, buffer_window_id, action_type, reason,
       actor_staff_id, request_payload_json, result_snapshot_json)
    VALUES (${uuidv7()}, ${input.organizationId}, NULL, NULL,
            ${input.actionType}, ${input.reason}, ${input.actorStaffId},
            ${JSON.stringify({ reason: input.reason, conversation_id: input.conversationId })}::jsonb,
            ${JSON.stringify({ conversation: "open", owner: "ai" })}::jsonb)`);
  await db.execute(sql`
    INSERT INTO audit_events
      (organization_id, entity_type, entity_id, action, actor_type,
       actor_id, reason_text, execution_id, after_json)
    VALUES (${input.organizationId}, 'conversation', ${input.conversationId},
            ${input.auditAction}, 'user', NULL, ${input.reason}, NULL,
            ${JSON.stringify({ actor_staff_id: input.actorStaffId })}::jsonb)`);
}

export async function clearPipelineLease(conversationId: string): Promise<void> {
  await getDb().execute(sql`
    UPDATE conversation_pipeline_state
       SET lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE conversation_id = ${conversationId}`);
}

/**
 * Repoint do guard p/ a NOVA execução + bump atômico de version
 * (UPDATE conversations SET active_execution_id/version). Bump single-statement (CAST(version AS bigint)+1)::text —
 * mesma forma atômica de handoffConversationOnTimeout; sem read-then-write
 * (elimina a corrida não-CAS). Se a linha pipeline não existir (não
 * deveria p/ um redispatch), o UPDATE é no-op.
 */
export async function repointPipeline(
  conversationId: string,
  newExecutionId: string,
): Promise<void> {
  await getDb().execute(sql`
    UPDATE conversation_pipeline_state
       SET active_execution_id = ${newExecutionId},
           version = (CAST(version AS bigint) + 1)::text,
           updated_at = now()
     WHERE conversation_id = ${conversationId}`);
}

/**
 * Replay/dead-letter-replay/override-ai: NOVA tentativa via seam B2
 * (dispatchExecution) + repoint do guard. Reusa os builders de cutoff;
 * NÃO reconstrói dispatch. A execução antiga permanece como histórico
 * (status terminal error/dead_letter/cancelled — fora do select-set de
 * todo worker status-scanner e excluída por findExecutionIdByTokenHash;
 * nenhum worker re-atua nela).
 *
 * Janela de falha parcial NÃO-transacional (sem tx helper no codebase —
 * mesmo padrão de handoffConversationOnTimeout): dispatchExecution
 * (nova execução + job harness enfileirado) e repointPipeline são 2
 * statements separados. Se repointPipeline falhar após o dispatch, a
 * nova execução está viva/enfileirada mas o guard ainda aponta p/ a
 * antiga — limitado: a nova execução segue o ciclo normal de
 * timeout/dead-letter pelo scan, e o alvo antigo do guard é terminal.
 * Follow-on: envolver em transação quando existir tx helper compartilhado
 * (paridade com a nota de handoffConversationOnTimeout). Retorna o novo
 * execution_id.
 */
export async function redispatchExecution(row: OpsExecutionRow): Promise<string> {
  const executionMode = await resolveExecutionMode({
    organizationId: row.organization_id,
    channelConnectionId: row.channel_connection_id,
  });
  const agentConfig = await getAgentDispatchConfig(row.organization_id);
  const messages = await buildDispatchMessages(row.conversation_key ?? "", row.conversation_id);
  const orgCtx = await getOrgContext(row.organization_id);
  const result = await dispatchExecution({
    organizationId: row.organization_id,
    executionMode,
    conversation: {
      id: row.conversation_id,
      channel_account_id: row.channel_connection_id ?? row.conversation_id,
    },
    messages,
    context: { timezone: orgCtx.timezone, locale: orgCtx.locale },
    agentConfig,
    skills: [],
    // Dispatch-contract amendment (PRD §10.4 / ADR-019 Amendment 1, aceito
    // 2026-06-03): carry the lineage ROOT so the harness idempotency-key dedups
    // external mutations against the original execution. Chain `?? row.id` so a
    // replay-of-a-replay still points at the root, not the immediate parent.
    originalExecutionId: row.original_execution_id ?? row.id,
    // A replay answers the same window as the execution it replays.
    bufferWindowId: row.buffer_window_id ?? undefined,
  });
  await repointPipeline(row.conversation_id, result.execution_id);
  // A staff re-dispatch is an explicit decision to have the AI act on this
  // conversation, so the AI owns it again (it may have been handed to the
  // queue when the original execution failed).
  await setConversationOwnerAi(row.conversation_id);
  return result.execution_id;
}

export async function writeManualActionAndAudit(input: {
  organizationId: string;
  executionId: string;
  bufferWindowId: string | null;
  actionType: string;
  reason: string;
  actorStaffId: string;
  requestPayload: Record<string, unknown>;
  resultSnapshot: Record<string, unknown>;
}): Promise<void> {
  const db = getDb();
  await db.execute(sql`
    INSERT INTO staff_manual_actions
      (id, organization_id, execution_id, buffer_window_id, action_type, reason,
       actor_staff_id, request_payload_json, result_snapshot_json)
    VALUES (${uuidv7()}, ${input.organizationId}, ${input.executionId}, ${input.bufferWindowId},
            ${input.actionType}, ${input.reason}, ${input.actorStaffId},
            ${JSON.stringify(input.requestPayload)}::jsonb,
            ${JSON.stringify(input.resultSnapshot)}::jsonb)`);
  await db.execute(sql`
    INSERT INTO audit_events
      (organization_id, entity_type, entity_id, action, actor_type,
       actor_id, reason_text, execution_id, after_json)
    VALUES (${input.organizationId}, 'execution', ${input.executionId},
            ${`staff.${input.actionType}`}, 'user', NULL, ${input.reason},
            ${input.executionId},
            ${JSON.stringify({
              actor_staff_id: input.actorStaffId,
              request: input.requestPayload,
            })}::jsonb)`);
  await publishRealtime(input.organizationId, "execution.updated", {
    execution_id: input.executionId,
    action: input.actionType,
  });
}
