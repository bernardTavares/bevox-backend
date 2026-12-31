/**
 * Where an answer stands, read once, for the two that need it: the read of
 * one answer, which tells a screen what may be done with it now, and a
 * decision, which is judged by this same reading under the answer's lock.
 *
 * It is one reading on purpose. A screen must never be offered what the
 * server then refuses for a reason it knew: so what the server knows of an
 * answer is read in one place, and the rules that judge it (`approvalState`,
 * `approvalCan` and what stops a message, `sendProblem`) are the same for
 * whoever asks. Between a read and a press only what changed meanwhile can
 * differ: the clock, a new message, another person's decision, the gateway.
 *
 * What it says:
 *
 *  - whether the execution is an answer at all (`waitedForPerson`); one that
 *    never waited for a person reads as none;
 *  - its state. An answer whose message is already with the channel is
 *    `sent`, also while its record still says it waits (the request that sent
 *    it did not live to record it): the customer has the message;
 *  - who has its conversation, and whether a message can go to the customer:
 *    by the reading the delivery itself uses for the number and the channel
 *    (`findExecutionDeliveryContext`), so that what is judged is where the
 *    message would really go;
 *  - what is known of the tries at sending it: whether the customer may have
 *    received the message although nothing records it as sent, which text
 *    each of them had, and until when the last one may still be running at
 *    the gateway.
 *
 * Every read is made with the handle given, never through another connection:
 * a decision reads on the transaction that holds its lock, and decisions
 * waiting for a second connection each would take the whole pool and wait on
 * each other.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import { env } from "@/config/env.js";
import {
  findExecutionDeliveryContext,
  findMetaApiTenant,
} from "@/modules/channels/metaapi/repository.js";
import type { MetaApiChannel } from "@/modules/channels/metaapi/provider-vocabulary.js";
import {
  channelCanSend,
  replyWindow,
  type DeliveryFacts,
} from "@/modules/conversations/reply-window.js";
import { lastCustomerMessages, type LastCustomerMessage } from "@/modules/conversations/thread.js";
import { conversationOwner, type ConversationOwner } from "@/modules/conversations/waiting.js";

import {
  doubtfulTries,
  endedUnconfirmed,
  readSendingNote,
  sendInDoubtUntil,
  sendUnconfirmed,
} from "./decide-policy.js";
import {
  readSendAttempts,
  readSendEvidence,
  type SendAttempt,
  type SendEvidence,
} from "./decide.repository.js";
import {
  approvalExpiresAt,
  approvalKind,
  approvalState,
  waitedForPerson,
  WAITING_STATUS,
  type ApprovalKind,
  type ApprovalState,
} from "./policy.js";
import { findApproval, type ApprovalRow, type ApprovalsDbOrTx } from "./repository.js";

/** The server's own limit for one request to the gateway, in milliseconds. */
export function gatewayTimeoutMs(): number {
  const parsed = Number.parseInt(env().META_API_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 12_000;
}

/** Since when an answer waits, or waited. */
function waitingSinceOf(row: ApprovalRow): Date {
  // While it waits, the instant its line in the queue is ordered by. Once
  // decided, what was recorded when it started to wait says it.
  if (row.status === WAITING_STATUS) return row.completed_at ?? row.created_at;
  return row.marked_waiting_at ?? row.completed_at ?? row.created_at;
}

export interface AnswerStanding {
  row: ApprovalRow;
  /** Since when it waits, or waited. */
  waitingSince: Date;
  expiresAt: Date;
  state: ApprovalState;
  /**
   * The proof that its message is with the channel while its record still
   * says it waits; null otherwise. Its state is then `sent`.
   */
  sentUnrecorded: SendEvidence | null;
  kind: ApprovalKind;
  /** Who has its conversation. */
  owner: ConversationOwner;
  /** The AI's text or, once sent after an edit, the text sent; null when there is none. */
  text: string | null;
  /** The channel a message would go through; null when the conversation has none any more. */
  channel: MetaApiChannel | null;
  /** The customer's newest message in its conversation. */
  lastOfCustomer: LastCustomerMessage | undefined;
  /** What a message to the customer depends on, whatever its text, at `now`. */
  delivery: DeliveryFacts;
  /** The last tries at sending it, the newest first. */
  attempts: SendAttempt[];
  /** Of `sentUnrecorded`, the try by which its message left; null when none was recorded. */
  sentBy: SendAttempt | null;
  /**
   * Whether a try at sending it was not confirmed, and nothing cleared it up
   * since: the customer may have received the message. Also of an answer that
   * ended as not delivered: a later try was refused, and that clears nothing.
   * And of one that was sent, when the customer may have another text of it
   * besides the one that was.
   */
  sendUnconfirmed: boolean;
  /**
   * The tries that may have delivered a text the customer is not known to
   * have, the newest first, each with its text; null for one not known.
   */
  doubtful: Array<{ id: string; text: string | null }>;
  /** Until when that try may still be running at the gateway; null when it cannot be. */
  sendInDoubtUntil: Date | null;
}

/**
 * What nobody knows of an answer's sending, as a person is told of it: the
 * newest try that may have reached the customer, by its id, and the text it
 * had. The id is what a choice to send again names: a try after it that ends
 * in doubt too is another doubt, which the person was not told of. Null when
 * nothing is in doubt; an id is null only for an answer from before the
 * tries were noted.
 */
export function doubtOf(
  standing: Pick<AnswerStanding, "sendUnconfirmed" | "doubtful" | "attempts">,
): { id: string | null; text: string | null } | null {
  if (!standing.sendUnconfirmed) return null;
  return standing.doubtful[0] ?? { id: standing.attempts[0]?.id ?? null, text: null };
}

/**
 * Where an answer of the organization stands at `now`; null for an id that
 * does not exist, that is another organization's, or that is an execution
 * which never waited for a person.
 */
export async function readAnswerStanding(
  db: ApprovalsDbOrTx,
  organizationId: string,
  id: string,
  now: Date,
): Promise<AnswerStanding | null> {
  const row = await findApproval(db, organizationId, id);
  if (
    !row ||
    !waitedForPerson({
      status: row.status,
      ranToTheEnd: row.completed_at !== null,
      markedWaiting: row.marked_waiting_at !== null,
      decided: row.decision !== null || row.mark !== null,
    })
  ) {
    return null;
  }

  const waitingSince = waitingSinceOf(row);
  const expiresAt = approvalExpiresAt(waitingSince, env().AI_SUGGESTION_TTL_HOURS);
  const stored = approvalState({
    status: row.status,
    deliveryStatus: row.delivery_status,
    expiresAt,
    now,
  });

  // Asked before the clock is believed: an answer that was sent is sent, not expired.
  const sentUnrecorded =
    row.status === WAITING_STATUS
      ? await readSendEvidence(db, {
          organizationId,
          approvalId: id,
          conversationKey: row.conversation_key,
        })
      : null;
  const state: ApprovalState = sentUnrecorded ? "sent" : stored;

  // A try matters to whoever reads an answer that was not sent: it may have
  // left. Of one that was, or was refused, the note says whether another did.
  const ended = state === "sent" || state === "not_delivered";
  const note = readSendingNote({ sending: row.sending_note });
  const attempts =
    ended && !sentUnrecorded && note === null ? [] : await readSendAttempts(db, organizationId, id);
  const lastAttempt = attempts[0] ?? null;
  const maybe = doubtfulTries({ newest: lastAttempt, tries: attempts, note, aiText: row.text });
  const sentBy = sentUnrecorded
    ? (attempts.find((one) =>
        maybe.some(({ id: tried, text: of }) => tried === one.id && of === sentUnrecorded.text),
      ) ?? lastAttempt)
    : null;
  const doubtUntil =
    state === "waiting"
      ? sendInDoubtUntil({ lastAttempt, note, gatewayTimeoutMs: gatewayTimeoutMs() })
      : null;

  const context = await findExecutionDeliveryContext(id, db);
  const gatewayAccount = await findMetaApiTenant(organizationId, db);
  const channel = context?.provider ?? null;
  const lastOfCustomer = (
    await lastCustomerMessages(db, organizationId, [row.conversation_id])
  ).get(row.conversation_id);
  // An edited text that was sent and could not be kept is not the AI's.
  const text = sentUnrecorded?.text ?? (sentBy?.edited ? null : row.text);
  const doubtful = state === "sent" ? maybe.filter((one) => one.text !== text) : maybe;

  return {
    row,
    waitingSince,
    expiresAt,
    state,
    sentUnrecorded,
    kind: approvalKind(row.proposals.map((proposal) => proposal.action)),
    owner: conversationOwner(row.conversation_owner),
    text: text !== null && text.trim().length > 0 ? text : null,
    channel,
    lastOfCustomer,
    delivery: {
      hasRecipient: Boolean(context?.customerPhone),
      channelConnected: channelCanSend({
        channel,
        connectionStatus: row.channel_status,
        hasGatewayAccount: gatewayAccount !== null,
      }),
      window: replyWindow(channel, lastOfCustomer?.at ?? null),
      now,
    },
    attempts,
    sentBy,
    doubtful,
    sendUnconfirmed:
      state === "sent"
        ? !sentUnrecorded && doubtful.length > 0
        : state === "not_delivered"
          ? endedUnconfirmed({
              note,
              deliveryStatus: row.delivery_status,
              deliveryErrorCode: row.delivery_error_code,
            })
          : sendUnconfirmed({ lastAttempt, note }),
    sendInDoubtUntil:
      doubtUntil !== null && doubtUntil.getTime() > now.getTime() ? doubtUntil : null,
  };
}
