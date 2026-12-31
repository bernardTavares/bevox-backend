/**
 * 6 ações manuais (B4 — Módulo 17).
 * Reconciliação documentada no plano. Todas: reason obrigatório (route
 * valida), status-guard → 409, ledger+audit+realtime.
 *
 * Ordering: toda ação faz o(s) side-effect(s) de domínio durável(eis) e
 * CHAMA `ledger()` por ÚLTIMO. O ordering é proposital — o audit reflete
 * realidade já aplicada e nunca audita uma ação não-aplicada.
 *
 * Janela de falha parcial NÃO-transacional (sem tx helper no codebase —
 * mesmo padrão de handoffConversationOnTimeout / redispatchExecution): se
 * uma mutação de domínio commita e `ledger()` falha depois, a transição
 * staff cross-org fica SEM linha em staff_manual_actions/audit_events —
 * perda de rastro de uma ação sensível parcialmente aplicada.
 * `writeManualActionAndAudit` é ele próprio 3 writes sequenciais não-tx
 * (staff_manual_actions + audit_events + realtime), ampliando a janela.
 * Follow-on: envolver em transação quando existir tx helper compartilhado
 * (paridade com a nota de handoffConversationOnTimeout).
 */
import { releaseGuardAndPromote } from "@/modules/orchestration/guard.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { errors } from "@/shared/errors.js";
import { readAnswerSending } from "./answer-sending.js";
import {
  clearPipelineLease,
  findConversationForAction,
  findExecutionForAction,
  findReplacement,
  guardedSetStatus,
  redispatchExecution,
  returnConversationToAi,
  setConversationWaitingHuman,
  underReplacementLock,
  writeConversationActionAndAudit,
  writeManualActionAndAudit,
  type AttemptClose,
  type OpsExecutionRow,
} from "./actions.repository.js";

// How each staff status change ends the execution's open attempt.
const CANCELLED: AttemptClose = { outcome: "cancelled" };
const UNLOCKED: AttemptClose = { outcome: "failed", errorSummary: "staff_unlock" };

async function loaded(id: string): Promise<OpsExecutionRow> {
  const row = await findExecutionForAction(id);
  if (!row) throw errors.notFound("Execution", id);
  return row;
}

/**
 * The AI does not run for a suspended or disabled organization: an action
 * that would dispatch to the harness or give a conversation back to the AI
 * is refused before it changes anything (and so before its ledger).
 */
async function requireOrganizationForAi(organizationId: string): Promise<void> {
  const status = await getOrganizationStatus(organizationId);
  if (status === "suspended" || status === "disabled") {
    throw errors.organizationNotActive(organizationId, status);
  }
}

/**
 * One new execution takes the place of an execution, once. A second press of
 * the replay, of the dead-letter replay or of override-ai on it, at the same
 * instant or later, would make another execution and the customer could
 * receive two answers, so it is refused and told which execution took its
 * place. The database decides, under a lock held until the ledger line is
 * written. One whose new execution failed may be replayed from the new one.
 */
async function requireNotReplaced(id: string): Promise<void> {
  const replacedBy = await findReplacement(id);
  if (replacedBy) {
    throw errors.conflict("Execution was already replaced by a new one", {
      execution_id: id,
      replaced_by_execution_id: replacedBy,
    });
  }
}

/**
 * Takes the lock of the execution, then reads it as it is now: what an action
 * that replaces it decides is decided on what the first press left.
 */
async function replacing<T>(id: string, action: (row: OpsExecutionRow) => Promise<T>): Promise<T> {
  return underReplacementLock(id, async () => {
    const row = await loaded(id);
    await requireNotReplaced(id);
    return action(row);
  });
}

/**
 * An execution is not run again as if nothing had left when its answer was
 * sent, or may have been: the customer would receive another message, with
 * nobody told of the first. The staff reads the conversation, which says it,
 * and gives it back to the AI (`returnToAi`) or to a person.
 */
async function requireNothingSent(row: OpsExecutionRow): Promise<void> {
  const sending = await readAnswerSending(row);
  if (sending !== "none") throw errors.executionAnswerSent(row.id, sending);
}

/**
 * ÚLTIMO passo de toda ação (após o side-effect de domínio durável) e
 * locus da janela de falha parcial não-transacional documentada na nota
 * de módulo: se este `ledger()` falhar, a transição staff já aplicada
 * fica sem rastro em staff_manual_actions/audit_events.
 */
async function ledger(
  row: OpsExecutionRow,
  actionType: string,
  reason: string,
  actorStaffId: string,
  snapshot: Record<string, unknown>,
) {
  await writeManualActionAndAudit({
    organizationId: row.organization_id,
    executionId: row.id,
    bufferWindowId: row.buffer_window_id,
    actionType,
    reason,
    actorStaffId,
    requestPayload: { reason },
    resultSnapshot: snapshot,
  });
}

export async function replay(id: string, reason: string, actorStaffId: string) {
  return replacing(id, async (row) => {
    await requireOrganizationForAi(row.organization_id);
    if (!["error", "dead_letter"].includes(row.status)) {
      throw errors.conflict("Execution cannot be replayed", {
        execution_id: id,
        status: row.status,
      });
    }
    await requireNothingSent(row);
    const newId = await redispatchExecution(row);
    await ledger(row, "replay", reason, actorStaffId, { new_execution_id: newId });
    return { ok: true, new_execution_id: newId };
  });
}

export async function deadLetterReplay(id: string, reason: string, actorStaffId: string) {
  return replacing(id, async (row) => {
    await requireOrganizationForAi(row.organization_id);
    if (row.status !== "dead_letter") {
      throw errors.conflict("Execution is not a dead letter", {
        execution_id: id,
        status: row.status,
      });
    }
    await requireNothingSent(row);
    const newId = await redispatchExecution(row);
    await ledger(row, "dead_letter_replay", reason, actorStaffId, { new_execution_id: newId });
    return { ok: true, new_execution_id: newId };
  });
}

export async function cancel(id: string, reason: string, actorStaffId: string) {
  const row = await loaded(id);
  const won = await guardedSetStatus(id, ["dispatching", "processing"], "cancelled", CANCELLED);
  if (!won)
    throw errors.conflict("Execution cannot be cancelled", {
      execution_id: id,
      status: row.status,
    });
  await releaseGuardAndPromote(id, "cancelled");
  await ledger(row, "cancel", reason, actorStaffId, { status: "cancelled" });
  return { ok: true };
}

// What an overridden execution may still have alive: work in flight, or a
// reply waiting for approval.
const REPLACED_BY_OVERRIDE_AI = ["dispatching", "processing", "waiting_approval"];

// The new attempt replaces the overridden execution. A reply still waiting
// for approval is cancelled with it, so it cannot be approved next to the
// answer of the new attempt. The guard is not released here: the re-dispatch
// points it at the new execution.
export async function overrideAi(id: string, reason: string, actorStaffId: string) {
  return replacing(id, async (row) => {
    await requireOrganizationForAi(row.organization_id);
    // One that ended as sent is in the conversation for everybody, the AI
    // included: asking the AI for more is a decision. One that may have been
    // sent, or was and is not recorded so, nobody would know of.
    if (row.status !== "done") await requireNothingSent(row);
    if (REPLACED_BY_OVERRIDE_AI.includes(row.status)) {
      await guardedSetStatus(id, REPLACED_BY_OVERRIDE_AI, "cancelled", CANCELLED);
    }
    const newId = await redispatchExecution(row);
    await ledger(row, "override_ai", reason, actorStaffId, { new_execution_id: newId });
    return { ok: true, new_execution_id: newId };
  });
}

// Human handoff: the conversation owner ('user') is what keeps the AI quiet
// from here on, so the guard is released like on any other terminal outcome.
// A window left open by a message that arrived meanwhile is closed as
// skipped_owner by releaseGuardAndPromote.
export async function overrideHuman(id: string, reason: string, actorStaffId: string) {
  const row = await loaded(id);
  await setConversationWaitingHuman(row.conversation_id);
  if (["dispatching", "processing"].includes(row.status)) {
    await guardedSetStatus(id, ["dispatching", "processing"], "cancelled", CANCELLED);
  }
  await releaseGuardAndPromote(id, "cancelled");
  await ledger(row, "override_human", reason, actorStaffId, { conversation: "waiting_human" });
  return { ok: true };
}

export async function unlock(id: string, reason: string, actorStaffId: string) {
  const row = await loaded(id);
  await clearPipelineLease(row.conversation_id);
  if (row.status === "processing") {
    const won = await guardedSetStatus(id, ["processing"], "error", UNLOCKED);
    if (won) await releaseGuardAndPromote(id, "error");
  }
  await ledger(row, "unlock", reason, actorStaffId, { lease: "cleared" });
  return { ok: true };
}

/**
 * Returns a conversation to the AI after a handoff. Does not dispatch: the
 * customer's next message opens a window and is dispatched with the history,
 * which includes what arrived while a person had the conversation.
 */
export async function returnToAi(conversationId: string, reason: string, actorStaffId: string) {
  const conversation = await findConversationForAction(conversationId);
  if (!conversation) throw errors.notFound("Conversation", conversationId);
  await requireOrganizationForAi(conversation.organization_id);
  if (conversation.current_owner_type === "ai") {
    throw errors.conflict("Conversation is already owned by the AI", {
      conversation_id: conversationId,
    });
  }
  const won = await returnConversationToAi(conversationId);
  if (!won) {
    throw errors.conflict("Conversation is already owned by the AI", {
      conversation_id: conversationId,
    });
  }
  await writeConversationActionAndAudit({
    organizationId: conversation.organization_id,
    conversationId,
    actionType: "return_to_ai",
    auditAction: "conversation.returned_to_ai",
    reason,
    actorStaffId,
  });
  return { ok: true };
}
