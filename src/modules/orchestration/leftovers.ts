/**
 * What a process that died between two writes leaves of a conversation, put
 * right by the sweep that runs with the timeouts:
 *
 *  - a conversation still held by an execution that is over, which nothing
 *    would ever free: no message of its customer would reach the AI again;
 *  - a message that arrived while the AI was busy and whose cutoff was never
 *    scheduled when the conversation was freed: it would wait until the
 *    customer wrote once more;
 *  - a message that was kept and never taken into its conversation, and a
 *    window whose cutoff never ran: Redis lost the job, or gave it up after
 *    the last of its runs failed.
 *
 * What is found is older than `LEFT_AFTER_SECONDS`: a live process does these
 * writes one right after the other.
 */
import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import { getBufferCutoffQueue } from "@/lib/queues.js";
import { errorForLog } from "@/shared/error-log.js";
import { logger } from "@/shared/logger.js";

import { CUTOFF_JOB_NAME } from "./constants.js";
import { settlePendingWindow } from "./guard.js";
import { queueIntake } from "./intake-queue.js";
import { findOwedIntakes } from "./intake.repository.js";
import {
  findExecutionsWithForgottenWindow,
  findHeldByEnded,
  findWindowsPastCutoff,
  handoffConversationOnTimeout,
  releaseConversationGuard,
  type HeldByEnded,
} from "./repository.js";

const LEFT_AFTER_SECONDS = 120;
/**
 * A forgotten message is only taken up again while it is recent: past this
 * the AI would answer, out of nowhere, something of long ago. It is in the
 * history of the customer's next message.
 */
const FORGOTTEN_WITHIN_SECONDS = 3600;
const BATCH = 100;

async function free(held: HeldByEnded): Promise<void> {
  const { executionId, organizationId, conversationId, status } = held;
  if (status === "timeout") return handoffConversationOnTimeout(held);
  if (status === "dead_letter") {
    await handoffAiConversationToQueue({
      organizationId,
      conversationId,
      executionId,
      action: "conversation.handoff_execution_failed",
      reason: "dead_letter",
    });
  }
  await releaseConversationGuard(executionId, status);
}

async function each<T>(items: T[], idOf: (item: T) => string, fn: (item: T) => Promise<unknown>) {
  for (const item of items) {
    try {
      await fn(item);
    } catch (err) {
      logger().error(
        { err: errorForLog(err), id: idOf(item) },
        "guard: a conversation left behind could not be put right",
      );
    }
  }
}

/** Frees the conversations held by an execution that is over, then takes up the messages nobody did. */
export async function settleLeftConversations(): Promise<void> {
  await each(await findHeldByEnded(LEFT_AFTER_SECONDS, BATCH), (held) => held.executionId, free);
  await each(
    await findExecutionsWithForgottenWindow({
      afterSeconds: LEFT_AFTER_SECONDS,
      withinSeconds: FORGOTTEN_WITHIN_SECONDS,
      limit: BATCH,
    }),
    (executionId) => executionId,
    settlePendingWindow,
  );
  await each(
    await findOwedIntakes(LEFT_AFTER_SECONDS, BATCH),
    (owed) => owed.received_event_id,
    queueIntake,
  );
  await each(
    await findWindowsPastCutoff({
      afterSeconds: LEFT_AFTER_SECONDS,
      withinSeconds: FORGOTTEN_WITHIN_SECONDS,
      limit: BATCH,
    }),
    (window) => window.buffer_window_id,
    // Without a name: the cutoff's own is taken by the job that did not do it.
    (window) => getBufferCutoffQueue().add(CUTOFF_JOB_NAME, window),
  );
}
