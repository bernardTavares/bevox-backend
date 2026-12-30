/**
 * Aprovação sobre a execução (bevox-backend/ADR-019 — supersedes hub ADR-025). approve/edit → seams + done;
 * reject → rejected. Idempotente: a transição só dispara de
 * waiting_approval (reaplicar = 409 conflict).
 */
import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import { approvalHold } from "@/modules/approvals/actions.js";
import { releaseGuardAndPromote } from "@/modules/orchestration/guard.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";
import { deliverToChannel, executeProposals, isDeliveryFailure, type Proposal } from "./seams.js";
import {
  findApprovable,
  insertApprovalAudit,
  listPendingApprovals,
  transitionApproved,
  transitionError,
  transitionRejected,
} from "./repository.js";
import type { EditBody, RejectBody } from "./schemas.js";
import { errorForLog } from "@/shared/error-log.js";

export async function list(
  orgId: string,
  status: string | undefined,
  suggestionType: string | undefined,
) {
  return { items: await listPendingApprovals(orgId, status, suggestionType) };
}

async function runApproval(
  orgId: string,
  id: string,
  clerkUserId: string | null,
  responseTextOverride: string | undefined,
  action: "execution.approved" | "execution.edited",
) {
  const row = await findApprovable(orgId, id);
  if (!row) throw errors.notFound("Execution", id);
  if (row.status !== "waiting_approval") {
    throw errors.conflict("Execution is not awaiting approval", { execution_id: id });
  }
  // The AI's answer only goes into a conversation the AI still owns. Once a
  // person or the queue has it, approve/edit are refused before any proposal
  // runs or anything is delivered; reject stays available. A row without the
  // owner counts as AI-owned: the column is NOT NULL, so a real row always
  // has it and only a test double of findApprovable can leave it out.
  if ((row.current_owner_type ?? "ai") !== "ai") {
    throw errors.conflict("Conversation is no longer owned by the AI", {
      execution_id: id,
      conversation_id: row.conversation_id,
    });
  }
  const payload = (row.result_payload ?? {}) as Record<string, unknown>;
  const responseText =
    responseTextOverride ??
    (typeof payload["response_text"] === "string" ? (payload["response_text"] as string) : "");
  const proposals = (Array.isArray(payload["proposals"]) ? payload["proposals"] : []) as Proposal[];

  // NOTE (M3): os seams rodam ANTES do UPDATE guardado; sob concorrência dois
  // aprovadores passam o check de status e ambos chegam aqui. Seguro hoje
  // (seams são no-op). Quando executeProposals/deliverToChannel virarem reais
  // (M3/M4), exactly-once depende de Proposal.idempotency_key — NÃO deste read
  // de status nem do plugin requireIdempotency (que chaveia por header do
  // cliente e não serializa aprovadores concorrentes).
  const proposalExecution = await executeProposals({
    organizationId: orgId,
    executionId: id,
    conversationId: row.conversation_id,
    proposals,
    approverClerkUserId: clerkUserId ?? undefined, // P3b: o aprovador humano (audit do refund)
  });
  // Any action that was not made holds the approval, not only a slot somebody
  // took: the AI's text says the action was done, and it is not sent when it
  // was not. 409, and the execution keeps waiting (no transition ran: the
  // seam runs before the guarded UPDATE). `details` carries codes only.
  const hold = approvalHold(proposalExecution.results);
  if (hold) {
    throw errors.conflict(hold.reason === "slot_taken" ? "slot_conflict" : "action_not_possible", {
      execution_id: id,
      action: hold.action,
      reason: hold.reason,
    });
  }
  // M4: quando deliverToChannel virar envio real, responseText vazio (approve
  // sem texto canônico) NÃO deve produzir outbound — guardar/decidir semântica
  // no spec do M4.
  const delivery = await deliverToChannel({
    organizationId: orgId,
    conversationId: row.conversation_id,
    responseText,
    executionId: id,
  });
  const nextPayload = {
    ...payload,
    response_text: responseText,
    proposal_execution: proposalExecution,
    delivery,
  };

  // PRD §8.1: approve/edit pode falhar na ENTREGA outbound mesmo com seams
  // OK (META rejeitou / retries exauridos). Nesse caso, a execução transiciona
  // p/ `error` — NÃO `done` (delivery payload completo em result_payload p/
  // forensic). Skips (texto vazio / recipient ausente / tenant ausente) são
  // no-op intencional auditados no próprio seam → mantêm `done`.
  // Follow-on: retry queue + SSE event de status='error' (não neste POC).
  if (isDeliveryFailure(delivery)) {
    const wonError = await transitionError(orgId, id, nextPayload);
    if (!wonError) {
      throw errors.conflict("Execution is not awaiting approval", { execution_id: id });
    }
    // The answer did not reach the customer: a person takes the conversation,
    // as after a failed run. Before the guard is released, so a pending open
    // window is closed (skipped_owner) instead of dispatched. Only while the
    // AI still owns the conversation: one that a person already took stays
    // with that person.
    // A handoff that fails must not keep the guard held: the execution is
    // already 'error' and no later call would release it.
    try {
      await handoffAiConversationToQueue({
        organizationId: orgId,
        conversationId: row.conversation_id,
        executionId: id,
        action: "conversation.handoff_execution_failed",
        reason: "delivery_failed",
      });
    } catch (err) {
      logger().error(
        { err: errorForLog(err), execution_id: id },
        "delivery failure: conversation handoff failed",
      );
    }
    await releaseGuardAndPromote(id, "error");
    await insertApprovalAudit({
      organizationId: orgId,
      executionId: id,
      action,
      actorType: "user",
      afterJson: {
        final_status: "error",
        actor_clerk_id: clerkUserId,
        edited: action === "execution.edited",
        delivery_status: delivery.status,
      },
    });
    return { id, status: "error" as const };
  }

  const won = await transitionApproved(orgId, id, nextPayload);
  if (!won) throw errors.conflict("Execution is not awaiting approval", { execution_id: id });
  await releaseGuardAndPromote(id, "done");

  await insertApprovalAudit({
    organizationId: orgId,
    executionId: id,
    action,
    actorType: "user",
    afterJson: {
      final_status: "done",
      actor_clerk_id: clerkUserId,
      edited: action === "execution.edited",
    },
  });
  return { id, status: "done" as const };
}

export function approve(orgId: string, id: string, clerkUserId: string | null) {
  return runApproval(orgId, id, clerkUserId, undefined, "execution.approved");
}

export function edit(orgId: string, id: string, body: EditBody, clerkUserId: string | null) {
  return runApproval(orgId, id, clerkUserId, body.response_text, "execution.edited");
}

export async function reject(
  orgId: string,
  id: string,
  body: RejectBody,
  clerkUserId: string | null,
) {
  const row = await findApprovable(orgId, id);
  if (!row) throw errors.notFound("Execution", id);
  if (row.status !== "waiting_approval") {
    throw errors.conflict("Execution is not awaiting approval", { execution_id: id });
  }
  const won = await transitionRejected(orgId, id);
  if (!won) throw errors.conflict("Execution is not awaiting approval", { execution_id: id });
  // Rejected is terminal: free the conversation. Its owner does not change,
  // so the AI answers the customer's next message.
  await releaseGuardAndPromote(id, "rejected");
  await insertApprovalAudit({
    organizationId: orgId,
    executionId: id,
    action: "execution.rejected",
    actorType: "user",
    reasonText: body.rejection_reason_text ?? null,
    afterJson: {
      final_status: "rejected",
      rejection_reason_code: body.rejection_reason_code,
      actor_clerk_id: clerkUserId,
    },
  });
  return { id, status: "rejected" as const };
}
