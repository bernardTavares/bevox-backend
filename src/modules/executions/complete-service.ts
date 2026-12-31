/**
 * Algoritmo /complete ADR-007 §6, operando sobre a EXECUÇÃO (ADR-019 —
 * sem entidade AISuggestion). Quem toma a execução, quem termina uma que
 * ficou no meio e quem grava o desfecho é `completion.ts`; este serviço
 * decide entrega vs retenção e dispara a escala.
 */
import type { z } from "zod";

import {
  findExecutionContext,
  handoffAiConversationToQueue,
  type QueueHandoffAction,
} from "@/integration/harness-callbacks.repository.js";
import type { ProposalSchema } from "@/integration/harness-callbacks.schema.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";

import { ALONE_SEND_RETRY } from "./alone-send.js";
import { deliverToChannel, executeProposals, isDeliveryFailure, type Proposal } from "./seams.js";

export type SuggestionType = "reply" | "slot" | "charge" | "refund";

/** A name the callback takes as a proposal's action. */
type ProposalAction = z.infer<typeof ProposalSchema>["action"];

/** What an action of a proposal touches. */
export type ProposalActionKind = "agenda" | "money" | "reply";

/**
 * Every action a proposal may name, and what it touches. The names are the
 * ones the callback takes (`ProposalSchema`): one added there and not here
 * fails the type check.
 *
 *  - `agenda`: it books, moves or cancels an appointment, or puts a customer
 *    on the waiting list, from which a freed slot is booked with no person;
 *  - `money`: it charges or refunds;
 *  - `reply`: it only says something to the customer.
 *
 * Only a reply may run with no person approving it (`runsWithoutApproval`).
 */
export const PROPOSAL_ACTION_KINDS = Object.freeze({
  "create-appointment": "agenda",
  "reschedule-appointment": "agenda",
  "cancel-appointment": "agenda",
  "waitlist-add": "agenda",
  "create-charge": "money",
  "create-refund": "money",
  "send-message": "reply",
} as const satisfies Record<ProposalAction, ProposalActionKind>);

/** What the action touches; null for a name this server does not know. */
export function proposalActionKind(action: string): ProposalActionKind | null {
  return Object.hasOwn(PROPOSAL_ACTION_KINDS, action)
    ? PROPOSAL_ACTION_KINDS[action as ProposalAction]
    : null;
}

/**
 * Whether the proposals may run with no person approving them: every one is
 * a reply. An action of the agenda or of money never does, wherever it is
 * among them, and neither does a name this server does not know: what it
 * would do is not known here.
 */
export function runsWithoutApproval(proposals: Array<{ action: string }>): boolean {
  return proposals.every((p) => proposalActionKind(p.action) === "reply");
}

/**
 * The type of what the AI proposes, by what its proposals touch, wherever
 * each is among them: refund > charge > slot > reply. Money wins over the
 * agenda; an action of the agenda in any position makes it a slot. Anything
 * but a reply waits for a person in every mode.
 */
export function inferSuggestionType(
  strategy: string,
  proposals: Array<{ action: string }>,
): SuggestionType | null {
  if (strategy === "request-human") return null;
  if (proposals.length === 0) return "reply";
  if (proposals.some((p) => p.action === "create-refund")) return "refund";
  if (proposals.some((p) => p.action === "create-charge")) return "charge";
  if (proposals.some((p) => proposalActionKind(p.action) === "agenda")) return "slot";
  return "reply";
}

export interface CompleteOutcome {
  finalStatus: "done" | "waiting_approval" | "error";
  suggestionType: SuggestionType | null;
  resultPayloadExtra: Record<string, unknown>;
  /**
   * Whether writing the outcome also releases the conversation guard
   * (conversation_pipeline_state.active_execution_id).
   * True for every terminal outcome: an answer, a human handoff, a failure.
   * False only for waiting_approval, where a person still decides. The
   * guard is concurrency control; what keeps the AI quiet after a handoff is
   * the conversation owner.
   */
  releaseConversationGuard: boolean;
}

/**
 * The completion is no longer the caller's: somebody else has it, or its
 * answer was already tried. Thrown before anything is run or sent.
 */
export class CompletionLostError extends Error {
  constructor() {
    super("the completion is no longer the caller's");
    this.name = "CompletionLostError";
  }
}

/** Strategies the harness sends when a run produced nothing for the customer. */
const FAILURE_STRATEGIES = new Set(["failed", "aborted_timeout", "aborted_cost"]);

/**
 * Decides the outcome of /complete (ADR-007 §6). Does NOT write it
 * (`finishCompletion` does, with finalStatus and the result_payload).
 *
 *  - request-human                        → conversation to the queue, 'done'.
 *  - failed | aborted_* | empty answer    → conversation to the queue, 'error'.
 *    Nothing is delivered: a run with no answer never reaches the customer.
 *    In both, only while the AI has the conversation: one the team has by
 *    then stays with whoever has it.
 *  - autonomous_supervised & only replies → seams (proposals + delivery),
 *    'done'. When the delivery fails: 'error' and conversation to the queue,
 *    the same rule as a failed run. When the organization is suspended or
 *    disabled: nothing runs or is sent, 'error' and conversation to the
 *    queue. When the team has the conversation by then: nothing runs or is
 *    sent, 'error', and it stays with whoever has it.
 *  - otherwise                            → 'waiting_approval'. In every
 *    mode, what touches the agenda or money waits for a person, and so does
 *    an action this server does not know.
 */
export async function resolveComplete(input: {
  organizationId: string;
  executionId: string;
  executionMode: "manual_assisted" | "copilot" | "autonomous_supervised";
  strategy: string;
  responseText: string;
  proposals: Proposal[];
  handoffReason?: string;
  /**
   * Records that the answer is about to go, right before it does. False when
   * it must not: the completion is not the caller's any more, or its answer
   * was already tried (`CompletionLostError`).
   */
  recordTry: () => Promise<boolean>;
}): Promise<CompleteOutcome> {
  const ctx = await findExecutionContext(input.executionId);
  const conversationId = ctx?.conversation_id ?? "";

  // Only while the AI has the conversation: one that left it while the run
  // worked stays with whoever has it, and neither the trail nor the result
  // claims a handoff that did not happen. What the run found out is in the
  // execution's result either way. conversation_id is NOT NULL in executions,
  // so the first "skipped" is unreachable in practice.
  const handoff = async <Word extends string>(
    action: QueueHandoffAction,
    reason: string,
    word: Word,
  ): Promise<Word | "skipped_owner" | "skipped_no_conversation"> => {
    if (!conversationId) return "skipped_no_conversation";
    const handedOff = await handoffAiConversationToQueue({
      organizationId: input.organizationId,
      conversationId,
      executionId: input.executionId,
      action,
      reason,
    });
    return handedOff ? word : "skipped_owner";
  };

  if (input.strategy === "request-human") {
    const reason = input.handoffReason?.trim() || "strategy_request_human";
    const escalated = await handoff("conversation.handoff_request_human", reason, "request_human");
    return {
      finalStatus: "done",
      suggestionType: null,
      resultPayloadExtra: { escalated },
      releaseConversationGuard: true,
    };
  }

  // The harness proposes also the sending of a message (`modeForHarness`): a
  // blank one that would go by itself is an empty answer, not one sent.
  const nothingToDo =
    input.proposals.length === 0 ||
    (input.executionMode === "autonomous_supervised" && runsWithoutApproval(input.proposals));
  const failureReason = FAILURE_STRATEGIES.has(input.strategy)
    ? input.strategy
    : input.responseText.trim().length === 0 && nothingToDo
      ? "empty_response"
      : null;
  if (failureReason !== null) {
    const escalated = await handoff(
      "conversation.handoff_execution_failed",
      failureReason,
      "execution_failed",
    );
    return {
      finalStatus: "error",
      suggestionType: null,
      resultPayloadExtra: {
        escalated,
        failure_reason: failureReason,
      },
      releaseConversationGuard: true,
    };
  }

  const suggestionType = inferSuggestionType(input.strategy, input.proposals) ?? "reply";

  // Both are asked: the type says what the proposals are, and the second
  // that every one of them is known here and only a reply.
  if (
    input.executionMode === "autonomous_supervised" &&
    suggestionType === "reply" &&
    runsWithoutApproval(input.proposals)
  ) {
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

    // The team took the conversation while the harness worked: the AI does
    // not speak in it, and what it proposes does not run. Whoever has it
    // keeps it, and answers what the customer wrote.
    if (ctx?.conversation_owner && ctx.conversation_owner !== "ai") {
      return {
        finalStatus: "error",
        suggestionType,
        resultPayloadExtra: {
          suggestion_type: suggestionType,
          escalated: "skipped_owner",
          failure_reason: "conversation_with_people",
        },
        releaseConversationGuard: true,
      };
    }

    // From here on something leaves this server: once, and by whoever holds
    // the completion.
    if (!(await input.recordTry())) throw new CompletionLostError();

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
      retryOn: ALONE_SEND_RETRY,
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
    // conversation, as after a failed run. Done here, before the
    // guard is released, so a pending open window is closed instead of
    // dispatched. Only while the AI still owns the conversation: one that a
    // person already took stays with that person.
    // The team is told which: that it failed, or that the customer may have it.
    const failureReason =
      "send_unconfirmed" in delivery && delivery.send_unconfirmed
        ? "delivery_unconfirmed"
        : "delivery_failed";
    let escalated = "skipped_no_conversation";
    if (conversationId) {
      const handedOff = await handoffAiConversationToQueue({
        organizationId: input.organizationId,
        conversationId,
        executionId: input.executionId,
        action: "conversation.handoff_execution_failed",
        reason: failureReason,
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
        failure_reason: failureReason,
      },
      releaseConversationGuard: true,
    };
  }

  // The execution.updated event of waiting_approval is published by
  // finishCompletion, once the status is written.
  return {
    finalStatus: "waiting_approval",
    suggestionType,
    resultPayloadExtra: { suggestion_type: suggestionType },
    releaseConversationGuard: false,
  };
}
