/**
 * Completing an execution: what is done with the answer the harness gives at
 * the end of a run (/complete). What the answer becomes is decided in
 * `complete-service.ts`; here is who does it, and that it is done once.
 *
 * **One answer of the AI is one message, however many times its /complete
 * arrives.** The harness gives up on a /complete after ten seconds and runs
 * its job again; a slow gateway takes longer than that. So:
 *
 *  - the first /complete takes the execution (`takeCompletion`); no other
 *    does anything, whatever it says;
 *  - the try at sending is recorded before the gateway is called
 *    (`recordSendTry`), once for an execution, and only by whoever holds it;
 *  - the harness that starts the run again is refused (`applyStatusTransition`),
 *    before it asks a model anything.
 *
 * **Nothing is left in the middle.** What the harness said is stored with the
 * first statement. When whoever had a completion is gone (the process died,
 * or a database failure ended the request), the sweep of the worker process
 * (`finishInterruptedCompletions`, every two minutes with the timeouts) takes
 * it after `COMPLETION_LEASE_SECONDS` and finishes it: from what was stored
 * when nothing was sent, from the delivery's own record when it was, and with
 * a person when nobody can tell. A person also gets the one that cannot be
 * finished.
 *
 * No connection is held while the gateway works.
 */
import {
  findExecution,
  handoffAiConversationToQueue,
} from "@/integration/harness-callbacks.repository.js";
import { settlePendingWindow } from "@/modules/orchestration/guard.js";
import { errorForLog } from "@/shared/error-log.js";
import { logger } from "@/shared/logger.js";
import { uuidv7 } from "@/shared/uuid.js";

import { completeErrorSummary } from "./attempts.js";
import { CompletionLostError, resolveComplete, type CompleteOutcome } from "./complete-service.js";
import {
  findInterruptedCompletions,
  finishCompletion,
  readEarlierSending,
  recordSendTry,
  retakeCompletion,
  takeCompletion,
  type EarlierSending,
  type ReceivedCompletion,
  type RetakenCompletion,
  type TakenCompletion,
} from "./completion.repository.js";

/**
 * How long a completion may go untouched before whoever had it is taken as
 * gone. The longest a live one takes: four tries of twelve seconds and the
 * seven of the pauses between them, and then thirty more in which the
 * gateway may still be working on the last. Longer than that on purpose, so
 * that the delivery's own record is read only when it can say everything.
 *
 * Taking one that is alive after all does no harm: it finds that it lost the
 * claim before it sends or writes anything.
 */
export const COMPLETION_LEASE_SECONDS = 120;

/** How many times a completion is taken before it goes to a person as it is. */
const MAX_TIMES_TAKEN = 3;

/** How many completions one sweep finishes, at the same time: each may wait a minute for the gateway. */
const COMPLETIONS_PER_SWEEP = 10;

/** What a /complete found, or left. */
export type CompletionAnswer =
  /** It was this one's, and this is how the execution ended. */
  | { kind: "completed"; status: string }
  /** The execution had its answer already: nothing was done. */
  | { kind: "over"; status: string }
  /** Another is being worked on now: nothing was done. */
  | { kind: "busy" }
  | { kind: "not_found" };

/** Statuses in which a /complete can still be the first, or in which the first is being worked on. */
const NOT_OVER = new Set(["pending", "dispatching", "processing", "waiting_input", "completing"]);

/** Completes an execution with what the harness says of its run, if nobody did or is doing it. */
export async function completeExecution(
  executionId: string,
  received: ReceivedCompletion,
): Promise<CompletionAnswer> {
  const taken = await takeCompletion(executionId, uuidv7(), received);
  if (taken !== null) {
    const status = await complete(taken, received);
    if (status !== null) return { kind: "completed", status };
  }
  const found = await findExecution(executionId);
  if (found === null) return { kind: "not_found" };
  return NOT_OVER.has(found.status) ? { kind: "busy" } : { kind: "over", status: found.status };
}

/** Decides and writes the outcome of a completion. Null when it stopped being the caller's. */
async function complete(
  taken: TakenCompletion,
  received: ReceivedCompletion,
  resumed = false,
): Promise<string | null> {
  let outcome: CompleteOutcome;
  try {
    outcome = await resolveComplete({
      organizationId: taken.organizationId,
      executionId: taken.executionId,
      executionMode: taken.executionMode,
      strategy: received.strategy,
      responseText: received.response_text,
      proposals: received.proposals,
      handoffReason: received.handoff_reason,
      recordTry: () => recordSendTry(taken),
    });
  } catch (err) {
    if (err instanceof CompletionLostError) return null;
    throw err;
  }
  return finish(taken, received, outcome, resumed);
}

async function finish(
  taken: TakenCompletion,
  received: ReceivedCompletion | null,
  outcome: CompleteOutcome,
  resumed: boolean,
): Promise<string | null> {
  const status = outcome.finalStatus;
  const finished = await finishCompletion(taken, {
    status,
    resultPayload: { ...received, ...outcome.resultPayloadExtra },
    event: {
      suggestion_type: outcome.suggestionType,
      strategy: received?.strategy ?? null,
      ...(resumed ? { resumed: true } : {}),
    },
    announce: status === "waiting_approval" ? { suggestion_type: outcome.suggestionType } : {},
    // A code from the failure_reason the outcome already carries, never the
    // answer nor the handoff reason.
    errorSummary:
      status === "error"
        ? completeErrorSummary(outcome.resultPayloadExtra["failure_reason"])
        : null,
    release: outcome.releaseConversationGuard,
  });
  if (finished === null) return null;
  // The conversation is free: what the customer wrote meanwhile goes on.
  if (finished.released) await settlePendingWindow(taken.executionId);
  return status;
}

/** An outcome with nothing for the customer from here: a person of the team answers, if the AI still had it. */
async function leaveToAPerson(
  taken: RetakenCompletion,
  failureReason: "completion_interrupted" | "delivery_failed" | "delivery_unconfirmed",
  extra: Record<string, unknown> = {},
): Promise<CompleteOutcome> {
  // Not when another execution has the conversation: it is that one's to end.
  const handedOff =
    !taken.replaced &&
    (await handoffAiConversationToQueue({
      organizationId: taken.organizationId,
      conversationId: taken.conversationId,
      executionId: taken.executionId,
      action: "conversation.handoff_execution_failed",
      // The reason a screen knows for an answer the customer may not have.
      reason: failureReason === "completion_interrupted" ? failureReason : "delivery_failed",
    }));
  return {
    finalStatus: "error",
    suggestionType: failureReason === "completion_interrupted" ? null : "reply",
    resultPayloadExtra: {
      ...extra,
      escalated: handedOff ? "execution_failed" : "skipped_owner",
      failure_reason: failureReason,
    },
    releaseConversationGuard: true,
  };
}

/** The outcome of an answer whose sending was already tried: never tried again. */
async function outcomeOfEarlier(
  taken: RetakenCompletion,
  earlier: EarlierSending,
): Promise<CompleteOutcome> {
  const known = (delivery: Record<string, unknown>) => ({
    suggestion_type: "reply",
    delivery: { ...delivery, recovered: true },
  });
  switch (earlier.end) {
    case "sent":
    case "skipped":
      return {
        finalStatus: "done",
        suggestionType: "reply",
        resultPayloadExtra: known(
          earlier.end === "sent"
            ? { status: "sent", sent_at: earlier.sentAt.toISOString() }
            : { status: `skipped_${earlier.reason}` },
        ),
        releaseConversationGuard: true,
      };
    case "failed":
      return leaveToAPerson(
        taken,
        "delivery_failed",
        known({ status: "failed", error_code: earlier.errorCode }),
      );
    case "unknown":
      return leaveToAPerson(taken, "delivery_unconfirmed", known({ status: "unconfirmed" }));
  }
}

/** Finishes a completion that was left. Null when it is not left any more. */
async function resume(executionId: string): Promise<string | null> {
  const taken = await retakeCompletion(executionId, uuidv7(), COMPLETION_LEASE_SECONDS);
  if (taken === null) return null;
  const { received } = taken;

  const earlier = await readEarlierSending(taken);
  if (earlier) return finish(taken, received, await outcomeOfEarlier(taken, earlier), true);

  // The team started another execution in its place: this one says nothing,
  // and the conversation is the other's.
  if (taken.replaced) {
    return finish(
      taken,
      received,
      {
        finalStatus: "error",
        suggestionType: null,
        resultPayloadExtra: { failure_reason: "completion_replaced" },
        releaseConversationGuard: true,
      },
      true,
    );
  }
  if (received === null || taken.taken > MAX_TIMES_TAKEN) {
    return finish(taken, received, await leaveToAPerson(taken, "completion_interrupted"), true);
  }
  return complete(taken, received, true);
}

/**
 * Finishes the completions that were left in the middle. One that fails does
 * not stop the others and is taken again later; the failure is a log line
 * with ids and the error's class. Answers how many it finished.
 */
export async function finishInterruptedCompletions(): Promise<number> {
  const left = await findInterruptedCompletions(COMPLETION_LEASE_SECONDS, COMPLETIONS_PER_SWEEP);
  const ended = await Promise.all(
    left.map(async (executionId) => {
      try {
        const status = await resume(executionId);
        if (status === null) return 0;
        logger().warn(
          { execution_id: executionId, status },
          "complete: an interrupted one finished",
        );
        return 1;
      } catch (err) {
        logger().error(
          { err: errorForLog(err), execution_id: executionId },
          "complete: an interrupted one could not be finished",
        );
        return 0;
      }
    }),
  );
  return ended.reduce<number>((sum, one) => sum + one, 0);
}
