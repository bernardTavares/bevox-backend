/**
 * What the approvals' reads take and answer.
 *
 * What they take: the id of one answer, from the path, and the page of the
 * queue, from the address. A page is never a refusal: what is missing or out
 * of range is brought into range, as the other lists do, and the address
 * takes no search term and no filter.
 *
 * What they answer is closed: every format is a strict object, built field by
 * field from what was read (`toApprovalPage`, `toApprovalCounts`,
 * `toApprovalDetail`). A row of the database is never passed on, so a column
 * added to a read cannot reach an answer by itself, and a line of the queue
 * has no field that could hold a text. A value that does not fit its format
 * is a server error that says nothing of the value: it may be a customer's.
 *
 * The formats are the contract's (`Approval*`, `ConversationCustomer`,
 * `ConversationMessage`); the contract test compares them at compile time.
 */
import { z } from "zod";

import { AgendaProfessionalSchema, AgendaServiceSchema } from "@/modules/agenda/schemas.js";
import { MESSAGE_FROM, MESSAGE_MEDIA } from "@/modules/conversations/thread.js";
import { CONVERSATION_OWNERS } from "@/modules/conversations/waiting.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import { APPROVAL_ACTION_PROBLEMS } from "./actions.js";
import { APPROVAL_KINDS, APPROVAL_STATES, PERMISSION_REASONS } from "./policy.js";

// ----- What a read takes -----

/** How many answers a page of the queue has unless the caller says, and at most. */
export const APPROVALS_PER_PAGE = 25;
export const APPROVALS_PER_PAGE_MAX = 100;

export const approvalParamsSchema = z.object({ id: z.string().uuid() });

/** A whole number from the address, brought into `1..max`; `fallback` when it is none. */
function inRange(value: unknown, fallback: number, max: number): number {
  const number = Number(value ?? fallback);
  return Math.min(Math.max(Number.isFinite(number) ? Math.trunc(number) : fallback, 1), max);
}

/** The page of the queue. Not strict: the address may carry what these routes do not read. */
export const approvalListQuerySchema = z
  .object({ page: z.unknown().optional(), per_page: z.unknown().optional() })
  .transform(({ page, per_page }) => ({
    // Bounded, so that the offset is always a number the database takes.
    page: inRange(page, 1, 1_000_000),
    perPage: inRange(per_page, APPROVALS_PER_PAGE, APPROVALS_PER_PAGE_MAX),
  }));
export type ApprovalListPage = z.output<typeof approvalListQuerySchema>;

// ----- What a read answers -----

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const instant = z.iso.datetime();

/** The customer of a conversation: the name and the end of the phone, never the whole one. */
export const ConversationCustomerSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  phone_tail: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
});

export const ConversationMessageSchema = z.strictObject({
  id: z.string(),
  from: z.enum(MESSAGE_FROM),
  person_name: z.string().nullable(),
  text: z.string().nullable(),
  media: z.enum(MESSAGE_MEDIA).nullable(),
  at: instant,
  day,
  time,
});

/** The fields of a line of the queue. None of them is a text of a conversation. */
const summaryFields = {
  id: z.string(),
  kind: z.enum(APPROVAL_KINDS),
  customer: ConversationCustomerSchema,
  conversation_id: z.string(),
  waiting_since: instant,
  expires_at: instant,
  expires_day: day,
  expires_time: time,
  reply_until: instant.nullable(),
  reply_until_day: day.nullable(),
  reply_until_time: time.nullable(),
  customer_wrote_after: z.boolean(),
};

export const ApprovalSummarySchema = z.strictObject(summaryFields);
export type ApprovalSummary = z.infer<typeof ApprovalSummarySchema>;

const clockFields = { now: instant, today: day, timezone: z.string() };

export const ApprovalPageSchema = z.strictObject({
  data: z.array(ApprovalSummarySchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
  ...clockFields,
});
export type ApprovalPage = z.infer<typeof ApprovalPageSchema>;

export const ApprovalCountsSchema = z.strictObject({
  waiting: z.number().int(),
  oldest_waiting_since: instant.nullable(),
  conversations_waiting_person: z.number().int(),
  ...clockFields,
});
export type ApprovalCounts = z.infer<typeof ApprovalCountsSchema>;

export const ApprovalActionAppointmentSchema = z.strictObject({
  id: z.string(),
  date: day,
  start_time: time,
  professional: AgendaProfessionalSchema,
});

/** An action in words. Never a proposal's parameters, its key or the customer. */
export const ApprovalActionSchema = z.strictObject({
  type: z.enum(["book", "move", "cancel", "waitlist"]),
  service: AgendaServiceSchema.nullable(),
  professional: AgendaProfessionalSchema.nullable(),
  date: day.nullable(),
  start_time: time.nullable(),
  appointment: ApprovalActionAppointmentSchema.nullable(),
  runnable: z.boolean(),
  problem: z.enum(APPROVAL_ACTION_PROBLEMS).nullable(),
  outcome: z.enum(["done", "skipped"]).nullable(),
  appointment_id: z.string().nullable(),
});
export type ApprovalActionView = z.infer<typeof ApprovalActionSchema>;

export const ApprovalPermissionSchema = z.strictObject({
  allowed: z.boolean(),
  because: z.enum(PERMISSION_REASONS).nullable(),
});

export const ApprovalCanSchema = z.strictObject({
  approve: ApprovalPermissionSchema,
  edit: ApprovalPermissionSchema,
  run_actions: ApprovalPermissionSchema,
  reject: ApprovalPermissionSchema,
  take: ApprovalPermissionSchema,
});

export const ApprovalConversationSchema = z.strictObject({
  id: z.string(),
  owner: z.enum(CONVERSATION_OWNERS),
  messages: z.array(ConversationMessageSchema).max(50),
  has_more: z.boolean(),
  prepared_through_message_id: z.string().nullable(),
});

export const ApprovalDetailSchema = z.strictObject({
  ...summaryFields,
  state: z.enum(APPROVAL_STATES),
  channel: z.enum(["whatsapp", "instagram"]).nullable(),
  text: z.string().nullable(),
  send_unconfirmed: z.boolean(),
  actions: z.array(ApprovalActionSchema),
  decided_at: instant.nullable(),
  decided_day: day.nullable(),
  decided_time: time.nullable(),
  decided_by_me: z.boolean(),
  conversation: ApprovalConversationSchema,
  can: ApprovalCanSchema,
  ...clockFields,
});
export type ApprovalDetail = z.infer<typeof ApprovalDetailSchema>;

// ----- Builders -----

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  // Nothing of the value: it may be what a customer wrote.
  if (!result.success) throw errors.internal(`approvals: unexpected ${what} shape`);
  return result.data;
}

/** The clock of an answer: the server's now, and the business's today and time zone. */
export interface AnswerClock {
  now: Date;
  today: string;
  timezone: string;
}

const clockOf = (clock: AnswerClock) => ({
  now: clock.now.toISOString(),
  today: clock.today,
  timezone: clock.timezone,
});

export function toApprovalPage(
  lines: readonly ApprovalSummary[],
  page: number,
  perPage: number,
  total: number,
  clock: AnswerClock,
): ApprovalPage {
  return parseOrFault(
    ApprovalPageSchema,
    { ...paginated([...lines], page, perPage, total), ...clockOf(clock) },
    "page",
  );
}

export function toApprovalCounts(
  counts: {
    waiting: number;
    oldestWaitingSince: Date | null;
    conversationsWaitingPerson: number;
  },
  clock: AnswerClock,
): ApprovalCounts {
  return parseOrFault(
    ApprovalCountsSchema,
    {
      waiting: counts.waiting,
      oldest_waiting_since: counts.oldestWaitingSince?.toISOString() ?? null,
      conversations_waiting_person: counts.conversationsWaitingPerson,
      ...clockOf(clock),
    },
    "counts",
  );
}

export function toApprovalDetail(
  detail: Omit<ApprovalDetail, keyof ReturnType<typeof clockOf>>,
  clock: AnswerClock,
): ApprovalDetail {
  return parseOrFault(ApprovalDetailSchema, { ...detail, ...clockOf(clock) }, "answer");
}
