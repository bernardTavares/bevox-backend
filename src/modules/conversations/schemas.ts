/**
 * What the conversations' routes take and answer, and the formats both areas
 * that show a conversation share: its customer, one message and the clock of
 * an answer.
 *
 * What the reads take: the id of one conversation, from the path; the page of
 * the list, from the address; and, for the older messages, the message to
 * come before and how many. A page and a count of messages are never a
 * refusal: what is missing or out of range is brought into range, as the
 * other lists do. The address takes no search term and no filter. A message
 * to come before that is no id is refused.
 *
 * What the writes take is a closed body: what the person had seen
 * (`last_seen_message_id`) and, for a message, its text, the name its screen
 * gave it and the messages in doubt the person was told of. An unknown field is refused, and no refusal repeats a text.
 * What they answer carries none either: it is kept for a day to answer a
 * repeat of the same `Idempotency-Key`.
 *
 * What they answer is closed: every format is a strict object, built field by
 * field from what was read. A row of the database is never passed on, so a
 * column added to a read cannot reach an answer by itself, and a line of the
 * list has no field that could hold a text. A value that does not fit its
 * format is a server error that says nothing of the value: it may be a
 * customer's.
 *
 * The formats are the contract's (`Conversation*`); the contract test
 * compares them at compile time.
 */
import { z } from "zod";

import { MESSAGE_TEXT_MAX } from "@/modules/approvals/decide.schemas.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import {
  CONVERSATION_EVENT_KINDS,
  CONVERSATION_PERMISSION_REASONS,
  WAITING_REASONS,
} from "./policy.js";
import { MESSAGE_FROM, MESSAGE_MEDIA, THREAD_PAGE_SIZE } from "./thread.js";
import { CONVERSATION_OWNERS } from "./waiting.js";

// ----- What a read takes -----

/** How many conversations a page of the list has unless the caller says, and at most. */
export const CONVERSATIONS_PER_PAGE = 25;
export const CONVERSATIONS_PER_PAGE_MAX = 100;

/** How many older messages a read answers unless the caller says, and at most. */
export const MESSAGES_PER_PAGE = THREAD_PAGE_SIZE;
export const MESSAGES_PER_PAGE_MAX = 100;

export const conversationParamsSchema = z.object({ id: z.string().uuid() });

/** A whole number from the address, brought into `1..max`; `fallback` when it is none. */
function inRange(value: unknown, fallback: number, max: number): number {
  const number = Number(value ?? fallback);
  return Math.min(Math.max(Number.isFinite(number) ? Math.trunc(number) : fallback, 1), max);
}

/** The page of the list. Not strict: the address may carry what these routes do not read. */
export const conversationListQuerySchema = z
  .object({ page: z.unknown().optional(), per_page: z.unknown().optional() })
  .transform(({ page, per_page }) => ({
    // Bounded, so that the offset is always a number the database takes.
    page: inRange(page, 1, 1_000_000),
    perPage: inRange(per_page, CONVERSATIONS_PER_PAGE, CONVERSATIONS_PER_PAGE_MAX),
  }));
export type ConversationListPage = z.output<typeof conversationListQuerySchema>;

/** Which older messages: the ones before a message, and how many. */
export const conversationMessagesQuerySchema = z
  .object({ before: z.string().uuid().optional(), limit: z.unknown().optional() })
  .transform(({ before, limit }) => ({
    before,
    limit: inRange(limit, MESSAGES_PER_PAGE, MESSAGES_PER_PAGE_MAX),
  }));
export type ConversationMessagesQuery = z.output<typeof conversationMessagesQuerySchema>;

// ----- What a write takes -----

/** An id as the database spells it, so that one name is one name however it was typed. */
const givenId = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());

/** How many messages in doubt a write names, at most: more than a conversation ever has. */
const UNCONFIRMED_SEEN_MAX = 200;

/** A message a person writes. */
export const conversationMessageBodySchema = z
  .object({
    // Sent as it is written; a text with nothing but white space is refused.
    text: z
      .string()
      .min(1)
      .max(MESSAGE_TEXT_MAX)
      .refine((text) => text.trim().length > 0, "text must not be blank"),
    client_message_id: givenId,
    last_seen_message_id: givenId,
    // What the person was told the customer may have. A screen that does not
    // say it told them of nothing.
    unconfirmed_seen: z.array(givenId).max(UNCONFIRMED_SEEN_MAX).default([]),
  })
  .strict();

/** Giving a conversation back to the AI. */
export const conversationReturnBodySchema = z.object({ last_seen_message_id: givenId }).strict();

// ----- What both areas answer -----

export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const instant = z.iso.datetime();

/** The customer of a conversation: the name and the end of the phone, never the whole one. */
export const ConversationCustomerSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  phone_tail: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
});
export type ConversationCustomer = z.infer<typeof ConversationCustomerSchema>;

export const ConversationMessageSchema = z.strictObject({
  id: z.string(),
  from: z.enum(MESSAGE_FROM),
  person_name: z.string().nullable(),
  by_me: z.boolean(),
  text: z.string().nullable(),
  media: z.enum(MESSAGE_MEDIA).nullable(),
  at: instant,
  day,
  time,
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;

/** The clock every read answers: the server's now, and the business's today and time zone. */
export const clockFields = { now: instant, today: day, timezone: z.string() };

/** The clock of an answer: the instant the read began, and the business's today and zone at it. */
export interface AnswerClock {
  now: Date;
  today: string;
  timezone: string;
}

export const clockOf = (clock: AnswerClock) => ({
  now: clock.now.toISOString(),
  today: clock.today,
  timezone: clock.timezone,
});

// ----- What the conversations answer -----

export const ConversationLastReplySchema = z.strictObject({
  person_name: z.string().nullable(),
  at: instant,
  day,
  time,
});

/** The fields of a line of the list. None of them is a text of a conversation. */
export const ConversationSummarySchema = z.strictObject({
  id: z.string(),
  customer: ConversationCustomerSchema,
  why: z.enum(WAITING_REASONS),
  needs_reply: z.boolean(),
  waiting_since: instant.nullable(),
  reply_until: instant.nullable(),
  reply_until_day: day.nullable(),
  reply_until_time: time.nullable(),
  last_reply: ConversationLastReplySchema.nullable(),
  send_unconfirmed: z.boolean(),
});
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;

export const ConversationPageSchema = z.strictObject({
  data: z.array(ConversationSummarySchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
  ...clockFields,
});
export type ConversationPage = z.infer<typeof ConversationPageSchema>;

export const ConversationCountsSchema = z.strictObject({
  waiting_person: z.number().int(),
  needs_reply: z.number().int(),
  ...clockFields,
});
export type ConversationCounts = z.infer<typeof ConversationCountsSchema>;

export const ConversationHolderSchema = z.strictObject({ person_name: z.string().nullable() });

export const ConversationPermissionSchema = z.strictObject({
  allowed: z.boolean(),
  because: z.enum(CONVERSATION_PERMISSION_REASONS).nullable(),
});

export const ConversationCanSchema = z.strictObject({
  reply: ConversationPermissionSchema,
  return_to_ai: ConversationPermissionSchema,
});

/** Something that happened to a conversation: a kind, a fixed word and when. Never a name. */
export const ConversationEventSchema = z.strictObject({
  kind: z.enum(CONVERSATION_EVENT_KINDS),
  why: z.enum(WAITING_REASONS).nullable(),
  at: instant,
  day,
  time,
});
export type ConversationEventView = z.infer<typeof ConversationEventSchema>;

/** A message the customer may have and the conversation does not show. */
export const ConversationMessageInDoubtSchema = z.strictObject({
  id: z.string(),
  from: z.enum(["ai", "person"]),
  text: z.string().nullable(),
  by_me: z.boolean(),
  person_name: z.string().nullable(),
  at: instant,
  day,
  time,
  running_until: instant.nullable(),
});
export type ConversationMessageInDoubt = z.infer<typeof ConversationMessageInDoubtSchema>;

export const ConversationDetailSchema = z.strictObject({
  id: z.string(),
  customer: ConversationCustomerSchema,
  channel: z.enum(["whatsapp", "instagram"]).nullable(),
  owner: z.enum(CONVERSATION_OWNERS),
  with: ConversationHolderSchema.nullable(),
  reply_until: instant.nullable(),
  reply_until_day: day.nullable(),
  reply_until_time: time.nullable(),
  messages: z.array(ConversationMessageSchema).max(MESSAGES_PER_PAGE),
  has_more: z.boolean(),
  send_unconfirmed: z.boolean(),
  unconfirmed_messages: z.array(ConversationMessageInDoubtSchema),
  events: z.array(ConversationEventSchema),
  pending_approval_id: z.string().nullable(),
  can: ConversationCanSchema,
  ...clockFields,
});
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;

export const ConversationMessagePageSchema = z.strictObject({
  messages: z.array(ConversationMessageSchema).max(MESSAGES_PER_PAGE_MAX),
  has_more: z.boolean(),
  events: z.array(ConversationEventSchema),
  ...clockFields,
});
export type ConversationMessagePage = z.infer<typeof ConversationMessagePageSchema>;

/** What sending a person's message did: ids and the moment, never the text. */
export const ConversationMessageSentSchema = z.strictObject({
  message: z.strictObject({ id: z.string(), at: instant, day, time }),
  owner: z.enum(CONVERSATION_OWNERS),
});
export type ConversationMessageSent = z.infer<typeof ConversationMessageSentSchema>;

export const ConversationReturnedSchema = z.strictObject({
  id: z.string(),
  owner: z.literal("ai"),
});
export type ConversationReturned = z.infer<typeof ConversationReturnedSchema>;

// ----- Builders -----

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  // Nothing of the value: it may be what a customer wrote.
  if (!result.success) throw errors.internal(`conversations: unexpected ${what} shape`);
  return result.data;
}

type WithoutClock<T> = Omit<T, keyof ReturnType<typeof clockOf>>;

export function toConversationPage(
  lines: readonly ConversationSummary[],
  page: number,
  perPage: number,
  total: number,
  clock: AnswerClock,
): ConversationPage {
  return parseOrFault(
    ConversationPageSchema,
    { ...paginated([...lines], page, perPage, total), ...clockOf(clock) },
    "page",
  );
}

export function toConversationCounts(
  counts: { waitingPerson: number; needsReply: number },
  clock: AnswerClock,
): ConversationCounts {
  return parseOrFault(
    ConversationCountsSchema,
    {
      waiting_person: counts.waitingPerson,
      needs_reply: counts.needsReply,
      ...clockOf(clock),
    },
    "counts",
  );
}

export function toConversationDetail(
  detail: WithoutClock<ConversationDetail>,
  clock: AnswerClock,
): ConversationDetail {
  return parseOrFault(ConversationDetailSchema, { ...detail, ...clockOf(clock) }, "conversation");
}

export function toConversationMessageSent(sent: ConversationMessageSent): ConversationMessageSent {
  return parseOrFault(ConversationMessageSentSchema, sent, "sent message");
}

export function toConversationReturned(id: string): ConversationReturned {
  return parseOrFault(ConversationReturnedSchema, { id, owner: "ai" }, "returned conversation");
}

export function toConversationMessagePage(
  page: WithoutClock<ConversationMessagePage>,
  clock: AnswerClock,
): ConversationMessagePage {
  return parseOrFault(ConversationMessagePageSchema, { ...page, ...clockOf(clock) }, "messages");
}
