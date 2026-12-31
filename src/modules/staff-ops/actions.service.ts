/**
 * 6 ações manuais (B4 — Módulo 17).
 * Reconciliação documentada no plano. Todas: reason obrigatório (route
 * valida), status-guard → 409, ledger+audit+realtime.
 *
 * As três que põem uma execução nova no lugar de outra (replay, dead-letter
 * replay, override-ai) gravam tudo numa transação só: ver `replaceExecution`.
 * O que segue vale para as outras.
 *
 * Ordering: toda ação faz o(s) side-effect(s) de domínio durável(eis) e
 * CHAMA `ledger()` por ÚLTIMO. O ordering é proposital — o audit reflete
 * realidade já aplicada e nunca audita uma ação não-aplicada.
 *
 * Janela de falha parcial NÃO-transacional (sem tx helper no codebase —
 * mesmo padrão de handoffConversationOnTimeout): se
 * uma mutação de domínio commita e `ledger()` falha depois, a transição
 * staff cross-org fica SEM linha em staff_manual_actions/audit_events —
 * perda de rastro de uma ação sensível parcialmente aplicada.
 * `writeManualActionAndAudit` é ele próprio 3 writes sequenciais não-tx
 * (staff_manual_actions + audit_events + realtime), ampliando a janela.
 * Follow-on: envolver em transação quando existir tx helper compartilhado
 * (paridade com a nota de handoffConversationOnTimeout).
 */
import { enqueueDispatch } from "@/integration/harness-dispatcher.js";
import { patiently } from "@/modules/conversations/writing.js";
import { releaseGuardAndPromote } from "@/modules/orchestration/guard.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { errors } from "@/shared/errors.js";
import { readAnswerSending } from "./answer-sending.js";
import {
  clearPipelineLease,
  findConversationForAction,
  findExecutionForAction,
  findReplacement,
  guardedSetStatus,
  insertManualActionAndAudit,
  insertRedispatch,
  prepareRedispatch,
  publishManualAction,
  returnConversationToAi,
  setConversationOwnerAi,
  setConversationWaitingHuman,
  setStatusFrom,
  statusChanged,
  underReplacementLock,
  writeConversationActionAndAudit,
  writeManualActionAndAudit,
  type AttemptClose,
  type ManualAction,
  type OpsExecutionRow,
  type REPLACING_ACTIONS,
} from "./actions.repository.js";

// How each staff status change ends the execution's open attempt.
const CANCELLED: AttemptClose = { outcome: "cancelled" };
const UNLOCKED: AttemptClose = { outcome: "failed", errorSummary: "staff_unlock" };
const NOT_ENQUEUED: AttemptClose = { outcome: "failed", errorSummary: "dispatch_failed" };

/** The transaction that holds the lock of an execution. */
type LockTx = Parameters<Parameters<typeof underReplacementLock>[1]>[0];

async function loaded(id: string, tx?: LockTx): Promise<OpsExecutionRow> {
  const row = await findExecutionForAction(id, tx);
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
 * A second press of the replay, of the dead-letter replay or of override-ai
 * on an execution, at the same instant or later, would make another execution
 * and the customer could receive two answers, so it is refused and told which
 * execution took its place.
 */
async function requireNotReplaced(id: string, tx?: LockTx): Promise<void> {
  const replacedBy = await findReplacement(id, tx);
  if (replacedBy) {
    throw errors.conflict("Execution was already replaced by a new one", {
      execution_id: id,
      replaced_by_execution_id: replacedBy,
    });
  }
}

/**
 * An execution is not run again as if nothing had left when its answer was
 * sent, or may have been: the customer would receive another message, with
 * nobody told of the first. The staff reads the conversation, which says it,
 * and gives it back to the AI (`returnToAi`) or to a person.
 */
async function requireNothingSent(row: OpsExecutionRow, tx?: LockTx): Promise<void> {
  const sending = await readAnswerSending(row, tx);
  if (sending !== "none") throw errors.executionAnswerSent(row.id, sending);
}

interface Replacement {
  actionType: (typeof REPLACING_ACTIONS)[number];
  reason: string;
  actorStaffId: string;
  /** Throws when an execution as it is now cannot be replaced by this action. */
  requireReplaceable: (row: OpsExecutionRow, tx?: LockTx) => Promise<void>;
  /** The statuses in which the replaced execution is cancelled. */
  cancels: readonly string[];
}

/**
 * Puts one new execution in the place of an execution, once. One whose new
 * execution failed may be replayed from the new one.
 *
 *  1. With nothing held: whether it can be replaced, and what the new one is
 *     dispatched with.
 *  2. In one transaction, under the lock of the execution: whether it still
 *     can, then the cancelling of the old one, the new one, the guard, the
 *     ledger and the audit event. All of it or nothing.
 *  3. After the commit, with nothing held again: the queue and the rest.
 *
 * A press that finds the lock taken looks again from 1 a moment later, and
 * by then usually learns which execution took the place. It holds no
 * connection meanwhile, and no press ever holds one while it needs another:
 * however many there are, the pool stays free for everybody else.
 */
async function replaceExecution(id: string, replacement: Replacement) {
  const { actionType, reason, actorStaffId, requireReplaceable, cancels } = replacement;
  const busy = {
    busy: true as const,
    refusal: errors.conflict("Execution is being changed by another request", {
      execution_id: id,
    }),
  };

  const { row, payload, cancelled, action } = await patiently(async () => {
    const seen = await loaded(id);
    await requireNotReplaced(id);
    await requireOrganizationForAi(seen.organization_id);
    await requireReplaceable(seen);
    const prepared = await prepareRedispatch(seen);

    const written = await underReplacementLock(id, async (tx) => {
      const row = await loaded(id, tx);
      await requireNotReplaced(id, tx);
      await requireReplaceable(row, tx);
      const cancelled = cancels.includes(row.status);
      // It moved since it was read: what was decided is decided again.
      if (cancelled && !(await setStatusFrom(id, cancels, "cancelled", tx))) return null;
      const payload = await insertRedispatch(row, prepared, tx);
      const action = manualAction(row, actionType, reason, actorStaffId, {
        new_execution_id: payload.execution_id,
      });
      await insertManualActionAndAudit(action, tx);
      return { row, payload, cancelled, action };
    });
    return written ? { busy: false, result: written } : busy;
  });

  const newId = payload.execution_id;
  if (cancelled) await statusChanged(row, "cancelled", CANCELLED);
  try {
    await enqueueDispatch(payload);
  } catch (err) {
    // It will not run. It ends here, so that the conversation is free and the
    // staff may replay it; if the queue has it all the same, the harness is
    // refused when it starts.
    const created = { id: newId, organization_id: row.organization_id };
    if (await guardedSetStatus(created, ["dispatching"], "error", NOT_ENQUEUED)) {
      await releaseGuardAndPromote(newId, "error");
    }
    throw err;
  }
  void publishExecutionUpdated(row.organization_id, newId, "dispatching");
  // An explicit decision to have the AI act on this conversation, so the AI
  // owns it again (it may have been handed to the queue when the original
  // execution failed).
  await setConversationOwnerAi(row.conversation_id);
  await publishManualAction(action);
  return { ok: true, new_execution_id: newId };
}

function manualAction(
  row: OpsExecutionRow,
  actionType: string,
  reason: string,
  actorStaffId: string,
  resultSnapshot: Record<string, unknown>,
): ManualAction {
  return {
    organizationId: row.organization_id,
    executionId: row.id,
    bufferWindowId: row.buffer_window_id,
    actionType,
    reason,
    actorStaffId,
    requestPayload: { reason },
    resultSnapshot,
  };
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
  await writeManualActionAndAudit(manualAction(row, actionType, reason, actorStaffId, snapshot));
}

export async function replay(id: string, reason: string, actorStaffId: string) {
  return replaceExecution(id, {
    actionType: "replay",
    reason,
    actorStaffId,
    cancels: [],
    requireReplaceable: async (row, tx) => {
      if (!["error", "dead_letter"].includes(row.status)) {
        throw errors.conflict("Execution cannot be replayed", {
          execution_id: id,
          status: row.status,
        });
      }
      await requireNothingSent(row, tx);
    },
  });
}

export async function deadLetterReplay(id: string, reason: string, actorStaffId: string) {
  return replaceExecution(id, {
    actionType: "dead_letter_replay",
    reason,
    actorStaffId,
    cancels: [],
    requireReplaceable: async (row, tx) => {
      if (row.status !== "dead_letter") {
        throw errors.conflict("Execution is not a dead letter", {
          execution_id: id,
          status: row.status,
        });
      }
      await requireNothingSent(row, tx);
    },
  });
}

export async function cancel(id: string, reason: string, actorStaffId: string) {
  const row = await loaded(id);
  const won = await guardedSetStatus(row, ["dispatching", "processing"], "cancelled", CANCELLED);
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
  return replaceExecution(id, {
    actionType: "override_ai",
    reason,
    actorStaffId,
    cancels: REPLACED_BY_OVERRIDE_AI,
    // One that ended as sent is in the conversation for everybody, the AI
    // included: asking the AI for more is a decision. One that may have been
    // sent, or was and is not recorded so, nobody would know of.
    requireReplaceable: async (row, tx) => {
      if (row.status !== "done") await requireNothingSent(row, tx);
    },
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
    await guardedSetStatus(row, ["dispatching", "processing"], "cancelled", CANCELLED);
  }
  await releaseGuardAndPromote(id, "cancelled");
  await ledger(row, "override_human", reason, actorStaffId, { conversation: "waiting_human" });
  return { ok: true };
}

export async function unlock(id: string, reason: string, actorStaffId: string) {
  const row = await loaded(id);
  await clearPipelineLease(row.conversation_id);
  if (row.status === "processing") {
    const won = await guardedSetStatus(row, ["processing"], "error", UNLOCKED);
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
