/**
 * Reading the conversations that wait for a person: the list, its count, one
 * conversation with its messages, and its older messages.
 *
 * The clock is one for a whole answer (`clockAt`): the instant the read
 * began, from which the channel's window is judged open or closed and an
 * answer of the AI past its limit is no longer one that waits.
 *
 * The list and the count read no text of a conversation (`repository.ts`).
 * The read of one conversation and of its older messages do, and they are the
 * only ones: the reader both areas use (`thread.ts`) hands the messages over,
 * and each is answered field by field.
 *
 * A line of the list is one of three cases, by the conversation's newest
 * message. The customer's: it needs a reply, and says since when the customer
 * waits. A person's of the team: it says who answered, by a first name, and
 * when. The AI's, or no message at all: neither.
 *
 * A conversation that is another organization's reads as one that does not
 * exist, on every read that takes its id.
 *
 * Every read writes nothing, and logs nothing.
 */
import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { toMetaApiChannel } from "@/modules/channels/metaapi/provider-vocabulary.js";
import { localDayTime, localDayTimeOrNull } from "@/shared/business-clock.js";
import { errors } from "@/shared/errors.js";
import { uuidv7Timestamp } from "@/shared/uuid.js";

import { clockAt } from "./clock.js";
import { messagesInDoubt, type MessageInDoubt } from "./in-doubt.js";
import {
  conversationEvent,
  eventWindow,
  requireConversationsMinimum,
  waitingReason,
  type ConversationsCaller,
} from "./policy.js";
import { replyWindow } from "./reply-window.js";
import {
  conversationExists,
  countWaiting,
  findPendingApproval,
  isMessageOf,
  listWaiting,
  membershipOf,
  readOwnerChanges,
  type RecordedOwnerChange,
  type WaitingConversationRow,
} from "./repository.js";
import {
  toConversationCounts,
  toConversationDetail,
  toConversationMessagePage,
  toConversationPage,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationEventView,
  type ConversationListPage,
  type ConversationMessageInDoubt,
  type ConversationMessagePage,
  type ConversationMessagesQuery,
  type ConversationPage,
  type ConversationSummary,
} from "./schemas.js";
import { readConversationStanding } from "./standing.js";
import {
  lastCustomerMessages,
  messageFrom,
  readPersonNames,
  readThread,
  toConversationMessage,
  type LastCustomerMessage,
  type Thread,
} from "./thread.js";
import { countWaitingPerson } from "./waiting.js";

const HOUR_MS = 60 * 60 * 1000;

/** A line of the list, from what was read of its conversation. */
function lineOf(
  row: WaitingConversationRow,
  lastOfCustomer: LastCustomerMessage | undefined,
  personNames: ReadonlyMap<string, string | null>,
  timezone: string,
  sendUnconfirmed: boolean,
): ConversationSummary {
  const replyUntil = replyWindow(
    toMetaApiChannel(row.channel_provider),
    lastOfCustomer?.at ?? null,
  ).until;
  const reply = localDayTimeOrNull(replyUntil, timezone);
  // Whose the newest message is; none for a conversation with no message.
  const last =
    row.last_direction === null || row.last_at === null
      ? null
      : {
          ...messageFrom(
            row.last_direction,
            row.last_actor,
            row.last_membership_id,
            row.last_edited,
          ),
          at: row.last_at,
        };
  return {
    id: row.id,
    customer: { id: row.customer_id, name: row.customer_name, phone_tail: row.phone_tail },
    why: waitingReason(row.left),
    needs_reply: row.needs_reply,
    waiting_since:
      row.needs_reply && row.waiting_since !== null ? row.waiting_since.toISOString() : null,
    reply_until: replyUntil?.toISOString() ?? null,
    reply_until_day: reply.day,
    reply_until_time: reply.time,
    last_reply:
      last?.from === "person"
        ? {
            person_name:
              last.membershipId === null ? null : (personNames.get(last.membershipId) ?? null),
            at: last.at.toISOString(),
            ...localDayTime(last.at, timezone),
          }
        : null,
    send_unconfirmed: sendUnconfirmed,
  };
}

/**
 * A page of the conversations that wait for a person: first the ones that
 * need a reply, the customer that waits longest first.
 */
export async function listWaitingConversations(
  organizationId: string,
  page: ConversationListPage,
  caller: ConversationsCaller,
  now: Date = new Date(),
): Promise<ConversationPage> {
  requireConversationsMinimum(caller, "read");
  const db = getDb();
  // The total needs no message read: how many need a reply is the count's own question.
  const total = await countWaitingPerson(db, organizationId);
  // Nothing can be on a page that starts at or after the last conversation.
  const rows =
    (page.page - 1) * page.perPage >= total
      ? []
      : await listWaiting(db, organizationId, page.page, page.perPage);
  const lastOfCustomer = await lastCustomerMessages(
    db,
    organizationId,
    rows.map((row) => row.id),
  );
  const inDoubt = await messagesInDoubt(
    db,
    organizationId,
    rows.map((row) => row.id),
  );
  // The members whose message is the newest of a conversation on this page.
  const writers = [
    ...new Set(
      rows.flatMap((row) => {
        if (row.last_direction === null) return [];
        const who = messageFrom(
          row.last_direction,
          row.last_actor,
          row.last_membership_id,
          row.last_edited,
        );
        return who.from === "person" && who.membershipId !== null ? [who.membershipId] : [];
      }),
    ),
  ];
  const personNames = await readPersonNames(db, organizationId, writers);
  const clock = await clockAt(organizationId, now);
  const lines = rows.map((row) =>
    lineOf(row, lastOfCustomer.get(row.id), personNames, clock.timezone, inDoubt.has(row.id)),
  );
  return toConversationPage(lines, page.page, page.perPage, total, clock);
}

/** How many conversations wait for a person, and how many of them need a reply. */
export async function countWaitingConversations(
  organizationId: string,
  caller: ConversationsCaller,
  now: Date = new Date(),
): Promise<ConversationCounts> {
  requireConversationsMinimum(caller, "read");
  const counted = await countWaiting(getDb(), organizationId);
  return toConversationCounts(counted, await clockAt(organizationId, now));
}

/** What happened to a conversation, as a route answers it. */
function eventsOf(
  changes: readonly RecordedOwnerChange[],
  timezone: string,
): ConversationEventView[] {
  return changes.flatMap((change) => {
    const event = conversationEvent(change);
    if (event === null) return [];
    return [{ ...event, at: change.at.toISOString(), ...localDayTime(change.at, timezone) }];
  });
}

/** What happened to a conversation among the messages of a page of it. */
async function eventsBeside(
  organizationId: string,
  conversationId: string,
  thread: Thread,
  before: string | undefined,
  timezone: string,
): Promise<ConversationEventView[]> {
  const window = eventWindow({
    oldestShown: thread.messages[0]?.recordedAt ?? null,
    hasMore: thread.hasMore,
    before: before === undefined ? null : new Date(uuidv7Timestamp(before)),
  });
  const changes = await readOwnerChanges(getDb(), { organizationId, conversationId, ...window });
  return eventsOf(changes, timezone);
}

/**
 * The messages in doubt as a route answers them: whose, since when, the text
 * where the server has it, and never a membership's id.
 */
async function inDoubtViews(
  organizationId: string,
  messages: readonly MessageInDoubt[],
  reader: string | null,
  timezone: string,
): Promise<ConversationMessageInDoubt[]> {
  const db = getDb();
  const writers = await Promise.all(
    messages.map(({ author }) => (author ? membershipOf(db, organizationId, author) : null)),
  );
  const names = await readPersonNames(db, organizationId, [
    ...new Set(writers.filter((id): id is string => id !== null)),
  ]);
  return messages.map((message, i) => {
    const writer = writers[i] ?? null;
    return {
      id: message.id,
      from: message.from,
      text: message.text,
      by_me: writer !== null && writer === reader,
      person_name: writer === null ? null : (names.get(writer) ?? null),
      at: message.at.toISOString(),
      ...localDayTime(message.at, timezone),
      running_until: message.runningUntil?.toISOString() ?? null,
    };
  });
}

/**
 * One conversation, with its last messages, what happened to it among them
 * and what the caller may do now. The same 404 for an id that does not exist
 * and one that is another organization's.
 */
export async function readConversation(
  organizationId: string,
  id: string,
  caller: ConversationsCaller,
  now: Date = new Date(),
): Promise<ConversationDetail> {
  requireConversationsMinimum(caller, "read");
  const db = getDb();
  const standing = await readConversationStanding(db, organizationId, id, now);
  if (!standing) throw errors.notFound("Conversation", id);
  const { row, owner, channel, window } = standing;

  const clock = await clockAt(organizationId, now);
  // Before the messages: one that arrives between the two reads is shown and
  // still in doubt, never missing with nothing said of it.
  const inDoubt =
    (await messagesInDoubt(db, organizationId, [id], { withText: true })).get(id) ?? [];
  const thread = await readThread(db, { organizationId, conversationId: id });
  const reader = await membershipOf(db, organizationId, caller.author);
  const unconfirmed = await inDoubtViews(organizationId, inDoubt, reader, clock.timezone);
  const events = await eventsBeside(organizationId, id, thread, undefined, clock.timezone);
  const pendingApprovalId = await findPendingApproval(db, {
    organizationId,
    conversationId: id,
    // An answer past its limit is expired by the clock, whatever its stored status.
    expiredBefore: new Date(now.getTime() - env().AI_SUGGESTION_TTL_HOURS * HOUR_MS),
  });

  const reply = localDayTimeOrNull(window.until, clock.timezone);
  // The first name of the member the conversation is in the name of, when one is named.
  const holderNames =
    owner === "person" && row.owner_id !== null
      ? await readPersonNames(db, organizationId, [row.owner_id])
      : new Map<string, string | null>();

  return toConversationDetail(
    {
      id: row.id,
      customer: { id: row.customer_id, name: row.customer_name, phone_tail: row.phone_tail },
      channel,
      owner,
      with:
        owner === "person"
          ? { person_name: row.owner_id === null ? null : (holderNames.get(row.owner_id) ?? null) }
          : null,
      reply_until: window.until?.toISOString() ?? null,
      reply_until_day: reply.day,
      reply_until_time: reply.time,
      messages: thread.messages.map((message) =>
        toConversationMessage(message, clock.timezone, thread.personNames, reader),
      ),
      has_more: thread.hasMore,
      send_unconfirmed: unconfirmed.length > 0,
      unconfirmed_messages: unconfirmed,
      events,
      pending_approval_id: pendingApprovalId,
      can: standing.can,
    },
    clock,
  );
}

/**
 * Messages of a conversation older than one of them (the newest, without
 * one), the oldest first, with what happened to the conversation among them.
 * The same 404 as the conversation's own read; a message to come before that
 * is no message of this conversation is 400, whether or not it exists
 * elsewhere.
 */
export async function readOlderMessages(
  organizationId: string,
  id: string,
  query: ConversationMessagesQuery,
  caller: ConversationsCaller,
  now: Date = new Date(),
): Promise<ConversationMessagePage> {
  requireConversationsMinimum(caller, "read");
  const db = getDb();
  if (!(await conversationExists(db, organizationId, id))) {
    throw errors.notFound("Conversation", id);
  }
  if (
    query.before !== undefined &&
    !(await isMessageOf(db, { organizationId, conversationId: id, messageId: query.before }))
  ) {
    throw errors.invalidInput("`before` is no message of this conversation", { field: "before" });
  }

  const clock = await clockAt(organizationId, now);
  const thread = await readThread(db, {
    organizationId,
    conversationId: id,
    limit: query.limit,
    ...(query.before === undefined ? {} : { before: query.before }),
  });
  const reader = await membershipOf(db, organizationId, caller.author);
  return toConversationMessagePage(
    {
      messages: thread.messages.map((message) =>
        toConversationMessage(message, clock.timezone, thread.personNames, reader),
      ),
      has_more: thread.hasMore,
      events: await eventsBeside(organizationId, id, thread, query.before, clock.timezone),
    },
    clock,
  );
}
