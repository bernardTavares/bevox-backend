/**
 * Actions ops (B4 — Módulo 17). UPDATE guardado idempotente (precedente
 * E+B3: RETURNING → 409 se perdeu) + ledger staff_manual_actions + audit
 * (padrão E+B3 insertApprovalAudit: actor_id NULL literal, staff id em
 * after_json) + publishRealtime. O redispatch reusa o seam B2
 * (harness-dispatcher) + os builders de cutoff (orchestration/repository).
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
import type { DispatchPayload } from "@/integration/harness-dispatch.schema.js";
import {
  insertExecution,
  prepareDispatch,
  type PreparedDispatch,
} from "@/integration/harness-dispatcher.js";
import { resolveExecutionMode } from "@/modules/autonomy/resolver.js";
import { closeAttempt, type AttemptCloseOutcome } from "@/modules/executions/attempts.js";
import { getAgentDispatchConfig } from "@/modules/orchestration/agent-profiles.js";
import { buildDispatchMessages, getOrgContext } from "@/modules/orchestration/repository.js";
import { publishExecutionUpdated, publishRealtime } from "@/modules/realtime/publish.js";
import { uuidv7 } from "@/shared/uuid.js";

/** The pool, or the transaction of a caller that has one. */
type OpsDb = Pick<ReturnType<typeof getDb>, "execute">;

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

export async function findExecutionForAction(
  id: string,
  db: OpsDb = getDb(),
): Promise<OpsExecutionRow | null> {
  const r = await db.execute(sql`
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
 * Runs `work` in one transaction that holds a lock of the database on one
 * execution, so that of the presses of an action that replaces it, on this
 * process or another, one writes at a time and the next sees what it wrote.
 *
 * Null, at once, when another press has the lock: waiting for it here would
 * keep a connection of the pool. For the same reason `work` uses only the
 * transaction it is given: asking the pool for a second connection while
 * holding one stops the whole server as soon as enough presses do it.
 */
export async function underReplacementLock<T>(
  executionId: string,
  work: (tx: OpsDb) => Promise<T>,
): Promise<T | null> {
  return getDb().transaction(async (tx) => {
    const r = await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(hashtext(${`staff_replace|${executionId}`})) AS acquired`,
    );
    if (!(r.rows[0] as { acquired: boolean }).acquired) return null;
    return work(tx);
  });
}

/**
 * The execution a staff action put in the place of this one, when one did: the
 * first, if there were ever more. The ledger line is written with the new
 * execution, in one transaction, so it is what a second press finds.
 */
export async function findReplacement(
  executionId: string,
  db: OpsDb = getDb(),
): Promise<string | null> {
  const r = await db.execute(sql`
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

/** The guarded UPDATE alone; false when the execution was in none of `fromStatuses`. */
export async function setStatusFrom(
  id: string,
  fromStatuses: readonly string[],
  toStatus: string,
  db: OpsDb = getDb(),
): Promise<boolean> {
  const r = await db.execute(sql`
    UPDATE executions SET status = ${toStatus}, updated_at = now()
    WHERE id = ${id} AND status IN (${sql.join(
      fromStatuses.map((s) => sql`${s}`),
      sql`, `,
    )})
    RETURNING id`);
  return r.rows.length > 0;
}

/**
 * What follows a status change, once it is committed: `execution.updated`
 * and the end of the open attempt. The attempt is closed in a transaction of
 * its own, which locks the execution: never call it from inside another.
 */
export async function statusChanged(
  row: { id: string; organization_id: string },
  toStatus: string,
  attempt: AttemptClose,
): Promise<void> {
  void publishExecutionUpdated(row.organization_id, row.id, toStatus);
  await closeAttempt(row.id, attempt.outcome, attempt.errorSummary ?? null);
}

/**
 * Guarded status change of a staff action. Publishes execution.updated with
 * the new status when it changed the row, and closes the open attempt as
 * `attempt` says; the ledger event that follows (writeManualActionAndAudit)
 * names the action and carries no status. A lost race changes nothing.
 */
export async function guardedSetStatus(
  row: { id: string; organization_id: string },
  fromStatuses: readonly string[],
  toStatus: string,
  attempt: AttemptClose,
): Promise<boolean> {
  if (!(await setStatusFrom(row.id, fromStatuses, toStatus))) return false;
  await statusChanged(row, toStatus, attempt);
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
  db: OpsDb = getDb(),
): Promise<void> {
  await db.execute(sql`
    UPDATE conversation_pipeline_state
       SET active_execution_id = ${newExecutionId},
           version = (CAST(version AS bigint) + 1)::text,
           updated_at = now()
     WHERE conversation_id = ${conversationId}`);
}

/**
 * Reads what a new attempt at an execution is dispatched with (the builders
 * of the cutoff) and validates it. Writes nothing of the execution.
 */
export async function prepareRedispatch(row: OpsExecutionRow): Promise<PreparedDispatch> {
  const executionMode = await resolveExecutionMode({
    organizationId: row.organization_id,
    channelConnectionId: row.channel_connection_id,
  });
  const agentConfig = await getAgentDispatchConfig(row.organization_id);
  const messages = await buildDispatchMessages(row.conversation_key ?? "", row.conversation_id);
  const orgCtx = await getOrgContext(row.organization_id);
  return prepareDispatch({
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
}

/**
 * Writes the new attempt and points the conversation's guard at it, in the
 * caller's transaction. The old execution stays as history. The payload is
 * for `enqueueDispatch`, after the commit: the harness must never hear of an
 * execution that is not there. It is written as `dispatching`, not `pending`:
 * if the process dies before the queue has it, the timeout sweep ends it.
 */
export async function insertRedispatch(
  row: OpsExecutionRow,
  prepared: PreparedDispatch,
  db: OpsDb,
): Promise<DispatchPayload> {
  const payload = await insertExecution(prepared, "dispatching", db);
  await repointPipeline(row.conversation_id, prepared.executionId, db);
  return payload;
}

export interface ManualAction {
  organizationId: string;
  executionId: string;
  bufferWindowId: string | null;
  actionType: string;
  reason: string;
  actorStaffId: string;
  requestPayload: Record<string, unknown>;
  resultSnapshot: Record<string, unknown>;
}

export async function writeManualActionAndAudit(input: ManualAction): Promise<void> {
  await insertManualActionAndAudit(input);
  await publishManualAction(input);
}

/** Tells the live readers which action was taken; carries no status. */
export async function publishManualAction(
  input: Pick<ManualAction, "organizationId" | "executionId" | "actionType">,
): Promise<void> {
  await publishRealtime(input.organizationId, "execution.updated", {
    execution_id: input.executionId,
    action: input.actionType,
  });
}

/** The ledger line and the audit event of a staff action. */
export async function insertManualActionAndAudit(
  input: ManualAction,
  db: OpsDb = getDb(),
): Promise<void> {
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
}
