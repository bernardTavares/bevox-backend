/**
 * What the two writes of a conversation share: waiting a moment for a message
 * that is on its way, and refusing whoever had not seen the last message.
 */
import { errors, type AppError } from "@/shared/errors.js";

import { recordedAfter } from "./thread.js";
import type { WriteTx } from "./writes.repository.js";

/**
 * How long a write waits for a message of the same conversation that is on
 * its way to the customer. A gateway answers in well under a second, so the
 * second of two presses usually learns how the first ended instead of being
 * told to come back.
 */
export const PATIENCE_MS = 3_000;
const STEP_MS = 150;

/** What one look at a conversation ends with: something to answer, or a message on its way. */
export type Look<T> = { busy: false; result: T } | { busy: true; refusal: AppError };

/**
 * Looks at the conversation until no message of it is on its way, or for
 * `PATIENCE_MS`; then throws the last look's refusal. Each look is a
 * transaction of its own: nothing is held between two of them.
 */
export async function patiently<T>(look: () => Promise<Look<T>>): Promise<T> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    const seen = await look();
    if (!seen.busy) return seen.result;
    if (Date.now() + STEP_MS > deadline) throw seen.refusal;
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
  }
}

/**
 * Throws when a message was recorded after the last one the person had seen,
 * whoever wrote it, or when the one named is no message of the conversation.
 */
export async function requireSeen(
  tx: WriteTx,
  query: { organizationId: string; conversationId: string; lastSeenMessageId: string },
): Promise<void> {
  const { organizationId, conversationId, lastSeenMessageId: messageId } = query;
  const after = await recordedAfter(tx, { organizationId, conversationId, messageId });
  if (!after.known) {
    throw errors.invalidInput("last_seen_message_id is not a message of this conversation", {
      field: "last_seen_message_id",
    });
  }
  if (after.fromAnyone > 0) throw errors.conversationMoved(conversationId, after.fromAnyone);
}
