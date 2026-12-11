/**
 * Algoritmo /complete ADR-007 §6, operando sobre a EXECUÇÃO (ADR-019 —
 * sem entidade AISuggestion). O bloco Marco-1 (lock/finalize/audit) é
 * PRESERVADO na rota; este serviço roda DEPOIS, decidindo entrega vs
 * retenção e disparando a escala (o evento realtime sai do finalize).
 */
import {
  findExecutionContext,
  handoffAiConversationToQueue,
  handoffConversationToQueue,
  type QueueHandoffAction,
} from "@/integration/harness-callbacks.repository.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";

import { deliverToChannel, executeProposals, isDeliveryFailure, type Proposal } from "./seams.js";

export type SuggestionType = "reply" | "slot" | "charge" | "refund";

export function inferSuggestionType(
  strategy: string,
  proposals: Array<{ action: string }>,
): SuggestionType | null {
  if (strategy === "request-human") return null;
  if (proposals.length === 0) return "reply";
  // P3b money-safety: QUALQUER ação de dinheiro força tipo não-`reply` (→ waiting_approval,
  // nunca auto-executa em autonomous_supervised), independente da posição. refund > charge > slot > reply.
  if (proposals.some((p) => p.action === "create-refund")) return "refund";
  if (proposals.some((p) => p.action === "create-charge")) return "charge";
  const a = proposals[0]!.action;
  if (a === "create-appointment" || a === "reschedule-appointment" || a === "cancel-appointment") {
    return "slot";
  }
  return "reply";
}

export interface CompleteOutcome {
  finalStatus: "done" | "waiting_approval" | "error";
  suggestionType: SuggestionType | null;
  resultPayloadExtra: Record<string, unknown>;
  /**
   * Whether the route releases the conversation guard
   * (conversation_pipeline_state.active_execution_id) after finalizing.
   * True for every terminal outcome: an answer, a human handoff, a failure.
   * False only for waiting_approval, where a person still decides. The
   * guard is concurrency control; what keeps the AI quiet after a handoff is
   * the conversation owner.
   */
  releaseConversationGuard: boolean;
}

/** Strategies the harness sends when a run produced nothing for the customer. */
const FAILURE_STRATEGIES = new Set(["failed", "aborted_timeout", "aborted_cost"]);

/**
 * Decides the outcome of /complete (ADR-007 §6). Does NOT do the final
 * UPDATE (the route calls finalizeCompletion with finalStatus and the
 * result_payload).
 *
 *  - request-human                        → conversation to the queue, 'done'.
 *  - failed | aborted_* | empty answer    → conversation to the queue, 'error'.
 *    Nothing is delivered: a run with no answer never reaches the customer.
 *  - autonomous_supervised & reply        → seams (proposals + delivery),
 *    'done'. When the delivery fails: 'error' and conversation to the queue,
 *    the same rule as a failed run. When the organization is suspended or
 *    disabled: nothing runs or is sent, 'error' and conversation to the
 *    queue.
 *  - otherwise                            → 'waiting_approval'.
 */
export async function resolveComplete(input: {
  organizationId: string;
  executionId: string;
  executionMode: "manual_assisted" | "copilot" | "autonomous_supervised";
  strategy: string;
  responseText: string;
  proposals: Proposal[];
  handoffReason?: string;
}): Promise<CompleteOutcome> {
  const ctx = await findExecutionContext(input.executionId);
  const conversationId = ctx?.conversation_id ?? "";

  // conversation_id is NOT NULL in executions, so the "skipped" branch is
  // unreachable in practice. When it is reached, the trail must not claim a
  // handoff that did not happen.
  const handoff = async (action: QueueHandoffAction, reason: string): Promise<boolean> => {
    if (!conversationId) return false;
    await handoffConversationToQueue({
      organizationId: input.organizationId,
      conversationId,
      executionId: input.executionId,
      action,
      reason,
    });
    return true;
  };

  if (input.strategy === "request-human") {
    const reason = input.handoffReason?.trim() || "strategy_request_human";
    const handedOff = await handoff("conversation.handoff_request_human", reason);
    return {
      finalStatus: "done",
      suggestionType: null,
      resultPayloadExtra: { escalated: handedOff ? "request_human" : "skipped_no_conversation" },
      releaseConversationGuard: true,
    };
  }

  const failureReason = FAILURE_STRATEGIES.has(input.strategy)
    ? input.strategy
    : input.responseText.trim().length === 0 && input.proposals.length === 0
      ? "empty_response"
      : null;
  if (failureReason !== null) {
    const handedOff = await handoff("conversation.handoff_execution_failed", failureReason);
    return {
      finalStatus: "error",
      suggestionType: null,
      resultPayloadExtra: {
        escalated: handedOff ? "execution_failed" : "skipped_no_conversation",
        failure_reason: failureReason,
      },
      releaseConversationGuard: true,
    };
  }

  const suggestionType = inferSuggestionType(input.strategy, input.proposals) ?? "reply";

  if (input.executionMode === "autonomous_supervised" && suggestionType === "reply") {
    // The organization was suspended or disabled while the harness worked:
    // the AI's answer is not sent and its proposals do not run. A person
    // takes the conversation, as after a failed delivery.
    const organizationStatus = await getOrganizationStatus(input.organizationId);
    if (organizationStatus === "suspended" || organizationStatus === "disabled") {
      let escalated = "skipped_no_conversation";
      if (conversationId) {
        const handedOff = await handoffAiConversationToQueue({
          organizationId: input.organizationId,
          conversationId,
          executionId: input.executionId,
          action: "conversation.handoff_organization_suspended",
          reason: `organization_${organizationStatus}`,
        });
        escalated = handedOff ? "organization_not_active" : "skipped_owner";
      }
      return {
        finalStatus: "error",
        suggestionType,
        resultPayloadExtra: {
          suggestion_type: suggestionType,
          escalated,
          failure_reason: "organization_not_active",
          organization_status: organizationStatus,
        },
        releaseConversationGuard: true,
      };
    }

    const proposalExecution = await executeProposals({
      organizationId: input.organizationId,
      executionId: input.executionId,
      conversationId,
      proposals: input.proposals,
    });
    const delivery = await deliverToChannel({
      organizationId: input.organizationId,
      conversationId,
      responseText: input.responseText,
      executionId: input.executionId,
    });
    // PRD §8.1: a failed delivery (META rejected / retries exhausted) makes
    // the execution 'error', not 'done'. Skips (missing recipient / tenant)
    // are an intentional no-op and keep 'done'; they are audited in the seam.
    if (!isDeliveryFailure(delivery)) {
      return {
        finalStatus: "done",
        suggestionType,
        resultPayloadExtra: {
          suggestion_type: suggestionType,
          proposal_execution: proposalExecution,
          delivery,
        },
        releaseConversationGuard: true,
      };
    }

    // The answer exists but did not reach the customer: a person takes the
    // conversation, as after a failed run. Done here, before the route
    // releases the guard, so a pending open window is closed instead of
    // dispatched. Only while the AI still owns the conversation: one that a
    // person already took stays with that person.
    let escalated = "skipped_no_conversation";
    if (conversationId) {
      const handedOff = await handoffAiConversationToQueue({
        organizationId: input.organizationId,
        conversationId,
        executionId: input.executionId,
        action: "conversation.handoff_execution_failed",
        reason: "delivery_failed",
      });
      escalated = handedOff ? "execution_failed" : "skipped_owner";
    }
    return {
      finalStatus: "error",
      suggestionType,
      resultPayloadExtra: {
        suggestion_type: suggestionType,
        proposal_execution: proposalExecution,
        delivery,
        escalated,
        failure_reason: "delivery_failed",
      },
      releaseConversationGuard: true,
    };
  }

  // The execution.updated event of waiting_approval is published by
  // finalizeCompletion, once the status is written.
  return {
    finalStatus: "waiting_approval",
    suggestionType,
    resultPayloadExtra: { suggestion_type: suggestionType },
    releaseConversationGuard: false,
  };
}
