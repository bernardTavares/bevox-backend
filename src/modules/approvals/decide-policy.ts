/**
 * The rules of deciding an answer that need no database: who decides, what
 * stops a message from going, how long a sending stays in doubt, and what a
 * decision's answer says of each action.
 *
 * Deciding is approving (the AI's text is sent as it is), editing (another
 * text is sent in its place) or rejecting (nothing is sent). The service
 * (`decide.ts`) applies these rules under the answer's lock.
 *
 * This file holds no SQL and logs nothing.
 */
import { proposalActionKind } from "@/modules/executions/complete-service.js";
import type { DeliveryResult } from "@/modules/executions/seams.js";

import { approvalActionType, type ApprovalActionType } from "./actions.js";
import { madeActions, type DecidingAuthor } from "./decision-record.js";

/** The module of the conversations, which taking a conversation asks as well. */
export const CONVERSATIONS_MODULE = "conversations";

/**
 * Who calls a decision, as the mount builds it from the guards: a login's
 * membership or a partner's person. Never a partner key: an answer is decided
 * by a person.
 */
export interface DecisionCaller {
  /** The author the audit trail records and the mark names. */
  author: DecidingAuthor;
  /** Whether the caller reaches a minimum role. */
  atLeast(minimum: "operator" | "admin"): boolean;
  /** Whether the caller's effective access has the module. */
  hasModule(module: string): boolean;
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

export type AnswerKind = "reply" | "agenda" | "money";

/** What approving does besides sending the text. Money wins over the agenda. */
export function answerKind(proposals: ReadonlyArray<{ action: string }>): AnswerKind {
  const kinds = proposals.map((p) => proposalActionKind(p.action));
  if (kinds.includes("money")) return "money";
  // An action this server does not know is held like one of the agenda.
  if (kinds.some((kind) => kind === "agenda" || kind === null)) return "agenda";
  return "reply";
}

/** The proposals of an execution's payload, as stored; none when it has no list. */
export function proposalsOf(
  resultPayload: Record<string, unknown>,
): Array<{ action: string; params: Record<string, unknown>; idempotency_key: string }> {
  const raw = resultPayload["proposals"];
  if (!Array.isArray(raw)) return [];
  return raw as Array<{ action: string; params: Record<string, unknown>; idempotency_key: string }>;
}

/** The AI's text of an execution's payload; empty when it prepared none. */
export function preparedTextOf(resultPayload: Record<string, unknown>): string {
  const text = resultPayload["response_text"];
  return typeof text === "string" ? text : "";
}

export type ConversationOwnerWord = "ai" | "queue" | "person";

/** Who has a conversation, in the contract's words. */
export function ownerWord(ownerType: string): ConversationOwnerWord {
  if (ownerType === "ai") return "ai";
  return ownerType === "queue" ? "queue" : "person";
}

// ---------------------------------------------------------------------------
// Whether the message can go
// ---------------------------------------------------------------------------

/** For how long after the customer's last message WhatsApp takes a free message. */
export const REPLY_WINDOW_HOURS = 24;
/** The server refuses from this long before the window closes. */
export const REPLY_WINDOW_MARGIN_SECONDS = 60;

/**
 * Until when the channel takes a free message. Null for a channel with no
 * such rule, and also for WhatsApp when no message of the customer is
 * recorded: there is then nothing to count from, and the window is closed.
 */
export function replyUntil(
  channel: "whatsapp" | "instagram" | null,
  lastCustomerMessageAt: Date | null,
): Date | null {
  if (channel !== "whatsapp" || lastCustomerMessageAt === null) return null;
  return new Date(lastCustomerMessageAt.getTime() + REPLY_WINDOW_HOURS * 3_600_000);
}

export type NotSendableReason =
  | "empty_text"
  | "no_recipient"
  | "channel_not_connected"
  | "window_closed";

export interface SendFacts {
  /** The text that would be sent. */
  text: string;
  /** The conversation's channel, as the gateway names it; null when it has none any more. */
  channel: "whatsapp" | "instagram" | null;
  /**
   * Whether the business's channel can send: the conversation's connection
   * stands and the business has its account at the gateway.
   */
  channelConnected: boolean;
  /** Whether there is a number to send to. */
  hasRecipient: boolean;
  /** When the customer last wrote; null when no message of the customer is recorded. */
  lastCustomerMessageAt: Date | null;
}

/**
 * Why the message cannot go, the first that applies, or null when it can: no
 * text, no number, the channel not connected, the channel's window closed.
 * Asked before anything is booked: nothing is made when it is already known
 * that the text cannot be sent.
 *
 * The same rules, in the same order, as whoever tells a screen what may be
 * done with an answer: a screen never offers what this refuses.
 */
export function whyNotSendable(facts: SendFacts, now: Date): NotSendableReason | null {
  if (facts.text.trim().length === 0) return "empty_text";
  if (!facts.hasRecipient) return "no_recipient";
  if (facts.channel === null || !facts.channelConnected) return "channel_not_connected";
  if (facts.channel === "whatsapp") {
    const until = replyUntil(facts.channel, facts.lastCustomerMessageAt);
    if (until === null) return "window_closed";
    if (now.getTime() >= until.getTime() - REPLY_WINDOW_MARGIN_SECONDS * 1000) {
      return "window_closed";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// A sending with no known end
// ---------------------------------------------------------------------------

/**
 * How long after the gateway's own time limit a sending is still taken as
 * possibly running there. The gateway records the key of a message only when
 * it ends: a second request with the same key while the first still runs
 * would deliver the message twice.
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
}

export const SENDING_KEY = "sending";

export function readSendingNote(resultPayload: Record<string, unknown>): SendingNote | null {
  const raw = resultPayload[SENDING_KEY];
  if (typeof raw !== "object" || raw === null) return null;
  const note = raw as Record<string, unknown>;
  if (typeof note["attempt_id"] !== "string" || typeof note["in_doubt"] !== "boolean") return null;
  return { attempt_id: note["attempt_id"], in_doubt: note["in_doubt"] };
}

/**
 * Until when the last try at sending this answer may still be running at the
 * gateway, or null when it is known to have ended there.
 *
 * A try is recorded before the gateway is called. Its end is noted in the
 * payload only when the request that made it lived to write it. So a try is
 * in doubt when its note says so, and also when it has no note: the request
 * that made it died on the way.
 */
export function sendInDoubtUntil(input: {
  lastAttempt: { id: string; at: Date } | null;
  note: SendingNote | null;
  gatewayTimeoutMs: number;
}): Date | null {
  const { lastAttempt, note } = input;
  if (lastAttempt === null) return null;
  const ended = note !== null && note.attempt_id === lastAttempt.id && !note.in_doubt;
  if (ended) return null;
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
