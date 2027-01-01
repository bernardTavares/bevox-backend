/**
 * The rules of deciding an answer that need no database and are the
 * decision's own: who decides, how long a sending stays in doubt, and what a
 * decision's answer says of each action.
 *
 * Deciding is approving (the AI's text is sent as it is), editing (another
 * text is sent in its place) or rejecting (nothing is sent). The service
 * (`decide.ts`) applies these rules under the answer's lock.
 *
 * What an answer is, where it stands and what stops a message are not here:
 * they are the same for a read and for a decision, and each has one place
 * (`policy.ts`, `standing.ts`, `src/modules/conversations/reply-window.ts`).
 *
 * This file holds no SQL and logs nothing.
 */
import { mayStillRun, notConfirmed } from "@/modules/channels/metaapi/send-codes.js";
import type { DeliveryResult, EarlierText } from "@/modules/executions/seams.js";

import { approvalActionType, type ApprovalActionType } from "./actions.js";
import { madeActions } from "./decision-record.js";
import type { ApprovalsCaller } from "./policy.js";

/**
 * Who calls a decision, as the mount builds it from the guards: a login's
 * membership or a partner's person. Never a partner key: an answer is decided
 * by a person.
 */
export interface DecisionCaller extends ApprovalsCaller {
  /**
   * The login's id at the identity provider, only on the older routes: the
   * refund of an approved answer still names its approver by it. Never
   * recorded by a decision.
   */
  loginId?: string;
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** The proposals of an execution's payload, as stored; none when it has no list. */
export function proposalsOf(
  resultPayload: Record<string, unknown>,
): Array<{ action: string; params: Record<string, unknown>; idempotency_key: string }> {
  const raw = resultPayload["proposals"];
  if (!Array.isArray(raw)) return [];
  return raw as Array<{ action: string; params: Record<string, unknown>; idempotency_key: string }>;
}

// ---------------------------------------------------------------------------
// A sending with no known end
// ---------------------------------------------------------------------------

/**
 * How long after the gateway's own time limit a sending is still taken as
 * possibly running there. A gateway that records the key of a message only
 * when it ends would, asked a second time with the same key while the first
 * request still runs, deliver the message twice.
 */
export const SEND_DOUBT_MARGIN_SECONDS = 30;

/** What a decision notes of its last try at sending, in the execution's payload. */
export interface SendingNote {
  /** The id of the try's own record (`execution.send_attempted`). */
  attempt_id: string;
  /**
   * Whether the try ended with no word from the gateway (the request timed
   * out, the connection broke, or what came back could not be read): the
   * request may still be running there.
   */
  in_doubt: boolean;
  /**
   * Whether the customer may have received the message all the same, by this
   * try or by one before it that nothing cleared up: every end but the
   * gateway's word that it did not send. A gateway that says that the
   * channel did not answer it, or that it failed, may have sent it.
   */
  unconfirmed: boolean;
  /**
   * Every try that may have delivered its text, by its id, with that text:
   * the words of who edited the answer are kept nowhere else until the
   * gateway takes them. Null for a text that is not known (the request died
   * before it could note it). Absent on a note from before it was kept.
   */
  tries?: Record<string, string | null>;
}

export const SENDING_KEY = "sending";

export function readSendingNote(resultPayload: Record<string, unknown>): SendingNote | null {
  const raw = resultPayload[SENDING_KEY];
  if (typeof raw !== "object" || raw === null) return null;
  const note = raw as Record<string, unknown>;
  if (typeof note["attempt_id"] !== "string" || typeof note["in_doubt"] !== "boolean") return null;
  const unconfirmed = note["unconfirmed"];
  return {
    attempt_id: note["attempt_id"],
    in_doubt: note["in_doubt"],
    // A note that does not say it leaves the worse of the two to be believed.
    unconfirmed: typeof unconfirmed === "boolean" ? unconfirmed : true,
    ...triesOf(note["tries"]),
  };
}

function triesOf(raw: unknown): Pick<SendingNote, "tries"> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return {
    tries: Object.fromEntries(
      Object.entries(raw).map(([id, text]) => [id, typeof text === "string" ? text : null]),
    ),
  };
}

/**
 * How a try that the gateway did not confirm ended, by its code. Only its
 * own rate limit says that nothing was sent. After no word at all, or the
 * word that a request with the message's name is running, one may still be
 * running there. Anything else is the gateway's word that it could not tell,
 * or that it failed: it is over there, and the channel may have taken the
 * message.
 */
export function unconfirmedEnd(errorCode: string): Pick<SendingNote, "in_doubt" | "unconfirmed"> {
  return { in_doubt: mayStillRun(errorCode), unconfirmed: notConfirmed(errorCode) };
}

/** A try at sending an answer, as far as what is not known of it needs. */
export interface DoubtfulTry {
  id: string;
  edited: boolean;
}

/**
 * The tries at an answer that may have delivered their text and that nothing
 * cleared up, the newest first. `newest` is the newest try of all: its end is
 * in the note only when the request that made it lived to write it, so one
 * the note does not speak of is one of these too. `aiText` is what a try that
 * edited nothing sent.
 */
export function doubtfulTries(input: {
  newest: DoubtfulTry | null;
  tries: readonly DoubtfulTry[];
  note: SendingNote | null;
  aiText: string | null;
}): Array<{ id: string; text: string | null }> {
  const { newest, note, aiText } = input;
  const own = (one: DoubtfulTry) => (one.edited ? null : aiText);
  const known = note?.tries;
  const found = input.tries.flatMap((one) =>
    known !== undefined && Object.hasOwn(known, one.id)
      ? [{ id: one.id, text: known[one.id] ?? null }]
      : one.id === newest?.id && note?.attempt_id !== one.id
        ? [{ id: one.id, text: own(one) }]
        : known === undefined && note?.unconfirmed && note.attempt_id === one.id
          ? [{ id: one.id, text: own(one) }]
          : [],
  );
  return found;
}

/**
 * The other texts of an answer that its doubtful tries may have delivered,
 * the newest first, each once: what a gateway that holds the answer's name
 * with another text is asked about.
 */
export function otherTexts(
  tries: ReadonlyArray<{ id: string; text: string | null }>,
  text: string,
): Array<Pick<EarlierText, "tryId" | "text">> {
  const seen = new Set([text]);
  return tries.flatMap((one) => {
    if (one.text === null || seen.has(one.text)) return [];
    seen.add(one.text);
    return [{ tryId: one.id, text: one.text }];
  });
}

/**
 * Whether the customer may have received the message of an answer that is not
 * recorded as sent.
 *
 * A try is recorded before the gateway is called. Its end is noted in the
 * payload only when the request that made it lived to write it. So the note
 * says it, and a try with no note is unconfirmed too: the request that made
 * it died on the way.
 */
export function sendUnconfirmed(input: {
  lastAttempt: { id: string } | null;
  note: SendingNote | null;
}): boolean {
  const { lastAttempt, note } = input;
  if (lastAttempt === null) return false;
  return note === null || note.attempt_id !== lastAttempt.id || note.unconfirmed;
}

/**
 * The same of an answer that ended as not delivered. The try that ended it
 * was refused, which says nothing of one before it: the decision left in the
 * note what was not known then. An answer from before the note is told by its
 * own delivery: it ended also when the gateway did not say.
 */
export function endedUnconfirmed(input: {
  note: SendingNote | null;
  deliveryStatus: string | null;
  deliveryErrorCode: string | null;
}): boolean {
  if (input.note !== null) return input.note.unconfirmed;
  return (
    input.deliveryStatus === "failed_retryable_exhausted" &&
    unconfirmedEnd(input.deliveryErrorCode ?? "UNKNOWN").unconfirmed
  );
}

/**
 * Until when the last try at sending this answer may still be running at the
 * gateway, or null when it is known to have ended there. While it may, every
 * decision of the answer is held: an older gateway keeps the key of a message
 * only when the request ends.
 */
export function sendInDoubtUntil(input: {
  lastAttempt: { id: string; at: Date } | null;
  note: SendingNote | null;
  gatewayTimeoutMs: number;
}): Date | null {
  const { lastAttempt, note } = input;
  if (lastAttempt === null) return null;
  // Its own note says that it is over there. One of an earlier try says nothing of it.
  if (note !== null && note.attempt_id === lastAttempt.id && !note.in_doubt) return null;
  return new Date(
    lastAttempt.at.getTime() + input.gatewayTimeoutMs + SEND_DOUBT_MARGIN_SECONDS * 1000,
  );
}

/**
 * How many sendings one process holds at once. Each holds a connection of
 * the pool for as long as the gateway takes, and uses a second one for its
 * own reads: with the pool at 20, six sendings hold at most twelve.
 */
export const MAX_SENDS_IN_FLIGHT = 6;

// ---------------------------------------------------------------------------
// What is kept and answered of a decision
// ---------------------------------------------------------------------------

/**
 * A delivery as a decision keeps it: its status, the channel, the gateway's
 * ids and codes. Never the gateway's own sentence, which is not this
 * server's text.
 */
export function deliveryCodes(delivery: DeliveryResult): Record<string, unknown> {
  switch (delivery.status) {
    case "sent":
      return {
        status: delivery.status,
        channel: delivery.channel,
        message_id: delivery.message_id,
        provider_message_id: delivery.provider_message_id,
        attempt_count: delivery.attempt_count,
      };
    case "failed_retryable_exhausted":
      return {
        status: delivery.status,
        channel: delivery.channel,
        error_code: delivery.error_code,
        attempt_count: delivery.attempt_count,
      };
    case "failed_rejected":
      return {
        status: delivery.status,
        channel: delivery.channel,
        error_code: delivery.error_code,
      };
    default:
      return { status: delivery.status };
  }
}

/** The action a hold names, in words: never the name a model gave a tool. */
export function actionWord(action: string): ApprovalActionType | "charge" | "refund" | "unknown" {
  const type = approvalActionType(action);
  if (type !== null) return type;
  if (action === "create-charge") return "charge";
  if (action === "create-refund") return "refund";
  return "unknown";
}

export interface ActionOutcome {
  type: ApprovalActionType;
  outcome: "done" | "skipped";
  appointment_id: string | null;
}

/**
 * What became of each action of the agenda of an answer that was sent, in
 * the order proposed. An action that was made is `done`, whichever request
 * made it; one that was not is `skipped`, which only a decision that left
 * the actions out reaches.
 */
export function actionOutcomes(
  proposals: ReadonlyArray<{ action: string; idempotency_key: string }>,
  resultPayload: Record<string, unknown>,
): ActionOutcome[] {
  const made = madeActions(resultPayload);
  const outcomes: ActionOutcome[] = [];
  for (const proposal of proposals) {
    const type = approvalActionType(proposal.action);
    if (type === null) continue;
    const done = made.get(proposal.idempotency_key);
    outcomes.push(
      done
        ? { type, outcome: "done", appointment_id: done.appointment_id }
        : { type, outcome: "skipped", appointment_id: null },
    );
  }
  return outcomes;
}
