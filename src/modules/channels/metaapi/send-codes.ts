/**
 * What each answer of the channel's gateway to a message says of that
 * message, in one place: whether the customer may have it all the same, and
 * whether the gateway may still be at it. Everything that decides on a
 * sending that was not confirmed asks here.
 *
 * Two gateways are understood, by the code and never by the status. An older
 * one keeps the name of a message only when its request ends well, and says
 * `META_UNAVAILABLE` or `INTERNAL` when it does not know. A newer one keeps
 * the name before it calls the channel, and has two codes of its own:
 *
 *  - `IDEMPOTENCY_IN_PROGRESS`: a request with this name is still running
 *    there. Asking again under the same name never sends twice, so it is
 *    waited for; it is never "not sent";
 *  - `SEND_OUTCOME_UNKNOWN`: the channel was called and nobody knows whether
 *    it took the message, said to the very request it happened in and to every
 *    repeat of it. Nothing is ever sent again under this name.
 *
 * From the newer one `META_UNAVAILABLE` says that nothing was sent. Nothing in
 * an answer tells the two apart, so it stays a doubt: a person is warned for
 * nothing now and then, and never told "not sent" of what was.
 *
 * No database, no clock, no log.
 */

/** No word of how the request ended, or a gateway that could not tell. */
const NOT_CONFIRMED: ReadonlySet<string> = new Set([
  "META_UNAVAILABLE",
  "INTERNAL",
  "UNKNOWN",
  "SEND_OUTCOME_UNKNOWN",
  "IDEMPOTENCY_IN_PROGRESS",
]);

/** Whether nobody can tell from this code if the channel took the message it answers for. */
export const notConfirmed = (code: string): boolean => NOT_CONFIRMED.has(code);

/**
 * Whether the customer may have a message after this code: the ones above,
 * and a gateway that holds the message's name with another text, which it
 * took, or may have taken, before.
 */
export const mayHaveArrived = (code: string): boolean =>
  notConfirmed(code) || code === "IDEMPOTENCY_CONFLICT";

/** Whether the request may still be running at the gateway after this code. */
export const mayStillRun = (code: string): boolean =>
  code === "UNKNOWN" || code === "IDEMPOTENCY_IN_PROGRESS";

/**
 * Whether the delivery ended with nothing decided: a code that confirms
 * nothing, or the gateway asking for a pause. Any other is a refusal.
 */
export const endedOpen = (code: string): boolean => notConfirmed(code) || code === "RATE_LIMITED";

/**
 * The codes after which asking again under the same name cannot deliver a
 * second copy, by any gateway: it said that it sent nothing, or that a
 * request with this name is running, which an older gateway never says.
 */
export const safeToAskAgain = (code: string): boolean =>
  code === "RATE_LIMITED" || code === "IDEMPOTENCY_IN_PROGRESS";
