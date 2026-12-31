/**
 * What the tries at sending a person's message say, without a database: which
 * may still be running at the channel's gateway, and which ended with nobody
 * knowing whether the customer received the message.
 *
 * How long a try stays in doubt is the approvals' own rule
 * (`sendInDoubtUntil`): an older gateway keeps the name of a message only
 * once the message is accepted, so a second request while the first still
 * runs would deliver it twice. A try stays in doubt from its record until the
 * server's limit for one request and a margin have passed, unless its end is
 * known.
 *
 * No database and no clock of its own.
 */
import { sendInDoubtUntil, unconfirmedEnd } from "@/modules/approvals/decide-policy.js";
import { notConfirmed } from "@/modules/channels/metaapi/send-codes.js";
import type { NamedTry } from "@/modules/channels/metaapi/send-names.js";

import type { SendTry } from "./writes.repository.js";

/** A try as far as how long it may still run needs, whatever it was sending. */
export interface TimedTry {
  id: string;
  at: Date;
  /** How long ago it was recorded, by the database's clock. */
  ageMs: number;
  /** Null while it runs, and for one whose request died. */
  end: { kind: "sent" } | { kind: "not_sent"; code: string } | null;
}

/** For how much longer the try may still be running at the gateway, in milliseconds; 0 when it cannot be. */
export function inDoubtForMs(one: TimedTry, gatewayTimeoutMs: number): number {
  // Only no word of an end from the gateway leaves the request possibly running.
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
  one.end === null || (one.end.kind === "not_sent" && notConfirmed(one.end.code));

/** Whether the customer may have a message by this try: it delivered it, or nobody knows. */
export const mayHaveDelivered = (one: SendTry): boolean =>
  one.end?.kind === "sent" || unknownEnd(one);

/**
 * The newest try of a message nobody knows the end of, among tries given the
 * newest first: one that ended with no certain word, or died, of a message
 * none of whose tries is known to have delivered it. Null when there is none.
 */
export function newestUnconfirmed(tries: readonly SendTry[]): SendTry | null {
  const delivered = new Set(
    tries.filter((one) => one.end?.kind === "sent").map((one) => one.clientMessageId),
  );
  return tries.find((one) => !delivered.has(one.clientMessageId) && unknownEnd(one)) ?? null;
}

/**
 * The newest try of a message that the channel refused, among the tries at
 * one message given the newest first; null when it refused none. What was
 * refused did not arrive, but its name is spent: an older gateway delivers the
 * next one under it and answers that it failed (`send-names.ts`).
 */
export const newestRefused = (tries: readonly SendTry[]): SendTry | null =>
  tries.find((one) => one.end?.kind === "not_sent" && one.end.code === "META_REJECTED") ?? null;

/** The tries as the choice of their names reads them. */
export const namedTries = (tries: readonly SendTry[]): NamedTry[] =>
  tries.map(({ id, again, end }) => ({
    id,
    again,
    end: end && { code: end.kind === "sent" ? null : end.code, name: end.name },
  }));

/** Whether the conversation has a message nobody knows the end of (`newestUnconfirmed`). */
export const hasUnconfirmed = (tries: readonly SendTry[]): boolean =>
  newestUnconfirmed(tries) !== null;

/**
 * The messages the customer may have, by the name each one's screen gave it:
 * some try at it delivered it, or may have. Whether the conversation shows
 * each is not known here.
 */
export const messagesThatMayHaveArrived = (tries: readonly SendTry[]): string[] => [
  ...new Set(tries.filter(mayHaveDelivered).map((one) => one.clientMessageId)),
];

/** Whole seconds to wait, at least one. */
export const secondsOf = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));
