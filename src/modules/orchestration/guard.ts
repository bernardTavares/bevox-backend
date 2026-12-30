/**
 * Single way out of the per-conversation execution guard.
 *
 * The guard (conversation_pipeline_state.active_execution_id) is concurrency
 * control only: it keeps two executions from running on one conversation.
 * What keeps the AI quiet after a handoff is the conversation owner, read by
 * the cutoff. So the guard is released on every terminal outcome, and here.
 *
 * A message that arrived while the execution was running left its buffer
 * window open (the cutoff could not claim a busy conversation). Releasing
 * the guard without looking at that window would leave the customer
 * unanswered until they wrote again, so this also settles the window:
 *   - the AI still owns the conversation → schedule its cutoff now;
 *   - a person or the queue owns it      → close it as skipped_owner.
 */
import { getBufferCutoffQueue } from "@/lib/queues.js";
import { logger } from "@/shared/logger.js";

import { CUTOFF_JOB_NAME, cutoffReleaseJobId } from "./constants.js";
import {
  closeBufferWindow,
  findOpenWindowOfExecution,
  releaseConversationGuard,
  type TerminalExecutionOutcome,
} from "./repository.js";
import { errorForLog } from "@/shared/error-log.js";

/** Returns true when the guard was held by this execution and is now free. */
export async function releaseGuardAndPromote(
  executionId: string,
  outcome: TerminalExecutionOutcome,
): Promise<boolean> {
  const released = await releaseConversationGuard(executionId, outcome);
  if (!released) return false;
  await settlePendingWindow(executionId);
  return true;
}

/**
 * What became of the messages that arrived while the execution held the
 * conversation: `dispatched` (the AI owns it, and its cutoff was scheduled),
 * `closed` (a person or the queue owns it), `none` (nothing was pending) or
 * `failed` (it could not be settled; the next message schedules its own).
 */
export type PendingWindowOutcome = "dispatched" | "closed" | "none" | "failed";

/**
 * Settles the buffer window left open under an execution whose guard was just
 * released. For a caller that releases the guard itself, inside the
 * transaction of its terminal write, and settles the window after the
 * commit.
 *
 * Best effort: the execution's terminal state and the release are already
 * durable. A failure here must not fail the caller (a harness callback would
 * be retried against an execution that is already final); the next inbound
 * message schedules its own cutoff anyway.
 */
export async function settlePendingWindow(executionId: string): Promise<PendingWindowOutcome> {
  try {
    const pending = await findOpenWindowOfExecution(executionId);
    if (!pending) return "none";
    if (pending.ownerType === "ai") {
      await getBufferCutoffQueue().add(
        CUTOFF_JOB_NAME,
        { buffer_window_id: pending.bufferWindowId, conversation_id: pending.conversationId },
        { jobId: cutoffReleaseJobId(pending.bufferWindowId, executionId) },
      );
      return "dispatched";
    }
    await closeBufferWindow({
      bufferWindowId: pending.bufferWindowId,
      executionId: null,
      status: "skipped_owner",
    });
    return "closed";
  } catch (err) {
    logger().error(
      { err: errorForLog(err), execution_id: executionId },
      "guard released but the pending buffer window could not be settled",
    );
    return "failed";
  }
}
