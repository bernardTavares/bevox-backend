/**
 * What the tries at sending a person's message say, without a database: which
 * may still be running at the channel's gateway, and which ended with nobody
 * knowing whether the customer received the message.
 *
 * How long a try stays in doubt is the approvals' own rule
 * (`sendInDoubtUntil`): the gateway keeps the name of a message only once the
 * message is accepted, so a second request while the first still runs would
 * deliver it twice. A try stays in doubt from its record until the server's
 * limit for one request and a margin have passed, unless its end is known.
 *
 * No database and no clock of its own.
 */
import { sendInDoubtUntil, unconfirmedEnd } from "@/modules/approvals/decide-policy.js";

import type { SendTry } from "./writes.repository.js";

/** The gateway's answers that leave open whether the channel took the message. */
const UNCONFIRMED: ReadonlySet<string> = new Set(["UNKNOWN", "META_UNAVAILABLE", "INTERNAL"]);

/** For how much longer the try may still be running at the gateway, in milliseconds; 0 when it cannot be. */
export function inDoubtForMs(
  one: Pick<SendTry, "id" | "at" | "ageMs" | "end">,
  gatewayTimeoutMs: number,
): number {
  // Only no word at all from the gateway leaves the request possibly running.
  const over =
    one.end !== null && (one.end.kind === "sent" || !unconfirmedEnd(one.end.code).in_doubt);
  const until = sendInDoubtUntil({
    lastAttempt: { id: one.id, at: one.at },
    note: over ? { attempt_id: one.id, in_doubt: false, unconfirmed: false } : null,
    gatewayTimeoutMs,
  });
  if (until === null) return 0;
  return Math.max(0, until.getTime() - (one.at.getTime() + one.ageMs));
}

/** Whether nobody knows if this try delivered its message: it died, or ended with no certain word. */
const unknownEnd = (one: SendTry): boolean =>
  one.end === null || (one.end.kind === "not_sent" && UNCONFIRMED.has(one.end.code));

/**
 * Whether the conversation has a message nobody knows the end of: some try
 * at it ended with no certain word, or died, and none of its tries is known
 * to have delivered it.
 */
export function hasUnconfirmed(tries: readonly SendTry[]): boolean {
  const delivered = new Set(
    tries.filter((one) => one.end?.kind === "sent").map((one) => one.clientMessageId),
  );
  return tries.some((one) => !delivered.has(one.clientMessageId) && unknownEnd(one));
}

/**
 * The messages the customer may have, by the name each one's screen gave it:
 * some try at it delivered it, or may have. Whether the conversation shows
 * each is not known here.
 */
export const messagesThatMayHaveArrived = (tries: readonly SendTry[]): string[] => [
  ...new Set(
    tries
      .filter((one) => one.end?.kind === "sent" || unknownEnd(one))
      .map((one) => one.clientMessageId),
  ),
];

/** Whole seconds to wait, at least one. */
export const secondsOf = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));
