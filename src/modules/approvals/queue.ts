/**
 * Reading the approvals: the queue of the answers that wait, its count, and
 * one answer with its conversation beside it.
 *
 * The clock is one for a whole answer: the instant the read began (`now`),
 * from which an answer is judged expired, the reply window open or closed,
 * and which the answer carries back, with the business's today and time
 * zone, for a screen to count from. No read here asks the device's clock or
 * the database's.
 *
 * An answer past its limit is expired from that instant on: it leaves the
 * queue and its count, and reads as expired, whether or not the sweep that
 * stores the status has reached it.
 *
 * The queue and the count read no text of a conversation: not a message's,
 * not the AI's (`repository.ts`). The read of one answer does, and it is the
 * only one: the last messages of its conversation, the AI's text, and what
 * approving would do, put in words by the reader of actions. What the AI
 * proposed goes to that reader and no further.
 *
 * An execution that never waited for a person is no answer: it reads as one
 * that does not exist, exactly as another organization's does.
 *
 * Who decided an answer, and when, is read from the mark the decision left in
 * the execution's own payload (`decision`) and, for an answer decided before
 * that mark existed, from the decision's event in the audit trail.
 *
 * Every read writes nothing, and logs nothing.
 */
import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { readBusinessFrame } from "@/modules/agenda/repository.js";
import {
  toMetaApiChannel,
  type MetaApiChannel,
} from "@/modules/channels/metaapi/provider-vocabulary.js";
import { channelCanSend, replyWindow } from "@/modules/conversations/reply-window.js";
import {
  lastCustomerMessages,
  readThread,
  toConversationMessage,
  type LastCustomerMessage,
  type ThreadMessage,
} from "@/modules/conversations/thread.js";
import { conversationOwner, countWaitingPerson } from "@/modules/conversations/waiting.js";
import { localDayTime, localDayTimeOrNull } from "@/shared/business-clock.js";
import { errors } from "@/shared/errors.js";

import { readAnswerActions, type AnswerAction } from "./actions.js";
import {
  actionsKnown,
  approvalCan,
  approvalExpiresAt,
  approvalKind,
  approvalState,
  decidedBy,
  markedBy,
  requireApprovalsMinimum,
  waitedForPerson,
  WAITING_STATUS,
  type ApprovalsCaller,
  type ApprovalState,
} from "./policy.js";
import {
  countWaiting,
  findApproval,
  listWaiting,
  type ApprovalRow,
  type StoredActionResult,
} from "./repository.js";
import {
  toApprovalCounts,
  toApprovalDetail,
  toApprovalPage,
  type AnswerClock,
  type ApprovalActionView,
  type ApprovalCounts,
  type ApprovalDetail,
  type ApprovalListPage,
  type ApprovalPage,
  type ApprovalSummary,
} from "./schemas.js";

const HOUR_MS = 60 * 60 * 1000;

/** The clock of an answer: the instant given, and the business's today and time zone at it. */
async function clockAt(organizationId: string, now: Date): Promise<AnswerClock> {
  const frame = await readBusinessFrame(getDb(), organizationId, now);
  return { now, today: frame.today, timezone: frame.timezone };
}

/** What a line of the queue is built from. */
interface Waited {
  id: string;
  conversation_id: string;
  customer_id: string;
  customer_name: string;
  phone_tail: string | null;
  waiting_since: Date;
  dispatched_at: Date | null;
  /** The names of the actions the answer proposes. */
  actions: readonly string[];
}

/** The fields of a line, of the queue or of one answer. */
function summaryOf(
  answer: Waited,
  channel: MetaApiChannel | null,
  lastOfCustomer: LastCustomerMessage | undefined,
  timezone: string,
): ApprovalSummary {
  const expiresAt = approvalExpiresAt(answer.waiting_since, env().AI_SUGGESTION_TTL_HOURS);
  const expires = localDayTime(expiresAt, timezone);
  const replyUntil = replyWindow(channel, lastOfCustomer?.at ?? null).until;
  const reply = localDayTimeOrNull(replyUntil, timezone);
  return {
    id: answer.id,
    kind: approvalKind(answer.actions),
    customer: {
      id: answer.customer_id,
      name: answer.customer_name,
      phone_tail: answer.phone_tail,
    },
    conversation_id: answer.conversation_id,
    waiting_since: answer.waiting_since.toISOString(),
    expires_at: expiresAt.toISOString(),
    expires_day: expires.day,
    expires_time: expires.time,
    reply_until: replyUntil?.toISOString() ?? null,
    reply_until_day: reply.day,
    reply_until_time: reply.time,
    // What the server recorded of the customer after it handed the conversation to the AI.
    customer_wrote_after:
      answer.dispatched_at !== null &&
      lastOfCustomer !== undefined &&
      lastOfCustomer.recordedAt.getTime() > answer.dispatched_at.getTime(),
  };
}

/** A page of the answers that wait, the one that waits longest first. */
export async function listApprovals(
  organizationId: string,
  page: ApprovalListPage,
  caller: ApprovalsCaller,
  now: Date = new Date(),
): Promise<ApprovalPage> {
  requireApprovalsMinimum(caller, "read");
  const db = getDb();
  const expiredBefore = new Date(now.getTime() - env().AI_SUGGESTION_TTL_HOURS * HOUR_MS);
  const { waiting: total } = await countWaiting(db, organizationId, expiredBefore);
  // Nothing can be on a page that starts at or after the last answer.
  const rows =
    (page.page - 1) * page.perPage >= total
      ? []
      : await listWaiting(db, organizationId, expiredBefore, page.page, page.perPage);
  const lastOfCustomer = await lastCustomerMessages(
    db,
    organizationId,
    rows.map((row) => row.conversation_id),
  );
  const clock = await clockAt(organizationId, now);
  const lines = rows.map((row) =>
    summaryOf(
      row,
      toMetaApiChannel(row.channel_provider),
      lastOfCustomer.get(row.conversation_id),
      clock.timezone,
    ),
  );
  return toApprovalPage(lines, page.page, page.perPage, total, clock);
}

/** How many answers wait and since when, and how many conversations wait for a person. */
export async function countApprovals(
  organizationId: string,
  caller: ApprovalsCaller,
  now: Date = new Date(),
): Promise<ApprovalCounts> {
  requireApprovalsMinimum(caller, "read");
  const db = getDb();
  const expiredBefore = new Date(now.getTime() - env().AI_SUGGESTION_TTL_HOURS * HOUR_MS);
  const counted = await countWaiting(db, organizationId, expiredBefore);
  const conversationsWaitingPerson = await countWaitingPerson(db, organizationId);
  return toApprovalCounts(
    { ...counted, conversationsWaitingPerson },
    await clockAt(organizationId, now),
  );
}

/** Since when an answer waits, or waited. */
function waitingSinceOf(row: ApprovalRow): Date {
  // While it waits, the instant its line in the queue is ordered by. Once
  // decided, a decision may have written that column again: what was
  // recorded when it started to wait says it.
  if (row.status === WAITING_STATUS) return row.completed_at ?? row.created_at;
  return row.marked_waiting_at ?? row.completed_at ?? row.created_at;
}

/** When an answer left the wait; null while it waits. */
function decidedAtOf(row: ApprovalRow, state: ApprovalState, expiresAt: Date): Date | null {
  if (state === "waiting") return null;
  if (state === "expired") return expiresAt;
  // The decision's own mark first, then its audit event, then the last write.
  return row.mark?.at ?? row.decision?.at ?? row.updated_at;
}

/** Whether the caller is who decided the answer, by the mark or by the audit trail. */
function decidedByCaller(row: ApprovalRow, caller: ApprovalsCaller): boolean {
  if (row.mark !== null) return markedBy(row.mark.by, caller.author);
  return row.decision !== null && decidedBy(row.decision, caller.author);
}

/** The last message the AI had read when it was handed the conversation, among those shown. */
function preparedThrough(
  messages: readonly ThreadMessage[],
  dispatchedAt: Date | null,
): string | null {
  if (dispatchedAt === null) return null;
  let last: string | null = null;
  for (const message of messages) {
    if (message.recordedAt.getTime() > dispatchedAt.getTime()) break;
    last = message.id;
  }
  return last;
}

/**
 * An action as the answer shows it: in words, with what became of it. Done,
 * when a decision recorded it as made or the agenda already holds what it
 * makes; skipped, when the answer was sent without it. What was made stays
 * made: done wins over a later sending that left the actions out.
 */
function actionView(
  action: AnswerAction,
  results: readonly StoredActionResult[],
  state: ApprovalState,
): ApprovalActionView {
  const recorded =
    action.key === "" ? undefined : results.find((result) => result.idempotency_key === action.key);
  const done = recorded?.status === "success" || action.made !== null;
  const makesAppointment = action.words.type === "book" || action.words.type === "move";
  const approved = state === "sent" || state === "not_delivered";
  return {
    type: action.words.type,
    service: action.words.service,
    professional: action.words.professional,
    date: action.words.date,
    start_time: action.words.start_time,
    appointment: action.words.appointment,
    runnable: action.words.runnable,
    problem: action.words.problem,
    outcome: done ? "done" : approved ? "skipped" : null,
    appointment_id:
      done && makesAppointment
        ? (recorded?.appointment_id ?? action.made?.appointmentId ?? null)
        : null,
  };
}

/**
 * One answer, with its conversation and what the caller may do now. The same
 * 404 for an id that does not exist, that is another organization's, and for
 * an execution that never waited for a person.
 */
export async function readApproval(
  organizationId: string,
  id: string,
  caller: ApprovalsCaller,
  now: Date = new Date(),
): Promise<ApprovalDetail> {
  requireApprovalsMinimum(caller, "read");
  const db = getDb();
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
    throw errors.notFound("Approval", id);
  }

  const clock = await clockAt(organizationId, now);
  const thread = await readThread(db, { organizationId, conversationId: row.conversation_id });
  const lastOfCustomer = (
    await lastCustomerMessages(db, organizationId, [row.conversation_id])
  ).get(row.conversation_id);
  const actions = await readAnswerActions({
    organizationId,
    conversationId: row.conversation_id,
    proposals: row.proposals,
  });

  const names = row.proposals.map((proposal) => proposal.action);
  const channel = toMetaApiChannel(row.channel_provider);
  const waitingSince = waitingSinceOf(row);
  const summary = summaryOf(
    {
      id: row.id,
      conversation_id: row.conversation_id,
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      phone_tail: row.phone_tail,
      waiting_since: waitingSince,
      dispatched_at: row.dispatched_at,
      actions: names,
    },
    channel,
    lastOfCustomer,
    clock.timezone,
  );
  const expiresAt = approvalExpiresAt(waitingSince, env().AI_SUGGESTION_TTL_HOURS);
  const state = approvalState({
    status: row.status,
    deliveryStatus: row.delivery_status,
    expiresAt,
    now,
  });
  const decidedAt = decidedAtOf(row, state, expiresAt);
  const decided = localDayTimeOrNull(decidedAt, clock.timezone);
  const text = row.text !== null && row.text.trim().length > 0 ? row.text : null;
  const owner = conversationOwner(row.conversation_owner);

  return toApprovalDetail(
    {
      ...summary,
      state,
      channel,
      text,
      actions: actions.map((action) => actionView(action, row.action_results, state)),
      decided_at: decidedAt?.toISOString() ?? null,
      decided_day: decided.day,
      decided_time: decided.time,
      decided_by_me:
        (state === "sent" || state === "not_delivered" || state === "rejected") &&
        decidedByCaller(row, caller),
      conversation: {
        id: row.conversation_id,
        owner,
        messages: thread.messages.map((message) =>
          toConversationMessage(message, clock.timezone, thread.personNames),
        ),
        has_more: thread.hasMore,
        prepared_through_message_id: preparedThrough(thread.messages, row.dispatched_at),
      },
      can: approvalCan({
        state,
        kind: summary.kind,
        owner,
        text,
        hasRecipient: row.has_recipient,
        channelConnected: channelCanSend({
          channel,
          connectionStatus: row.channel_status,
          hasGatewayAccount: row.has_gateway_account,
        }),
        window: replyWindow(channel, lastOfCustomer?.at ?? null),
        now,
        actionsRunnable: actionsKnown(names) && actions.every((action) => action.words.runnable),
        caller,
      }),
    },
    clock,
  );
}
