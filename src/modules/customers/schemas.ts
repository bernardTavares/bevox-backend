/**
 * The wire formats of an organization's customers.
 *
 * Bodies, checked before the service runs (a body with an unknown key is a
 * 400):
 *
 *  - `customerCreateSchema`: a new customer, its name (trimmed, 1 to 200
 *    characters) and, when there are any, its phone, e-mail and notes;
 *  - `customerPatchSchema`: a change, `base_revision` and at least one field;
 *    null clears a phone, an e-mail or the notes;
 *  - `customerSearchSchema`: what a person typed (`q`, trimmed, 2 to 80
 *    characters) and the page asked. Closed: a page out of its bounds is a
 *    400.
 *
 * A phone or notes made only of spaces are no phone and no notes: they are
 * stored as none (null), so that "no phone" is written one way. A phone is
 * stored trimmed, otherwise as it was typed.
 *
 * Both writes still take what callers from before the revision send:
 * `preferred_name`, and on a change `ai_opt_out`. Neither takes
 * `channel_phone`, which only the channel writes.
 *
 * **A refusal never repeats what the caller wrote.** The message of every
 * refusal names the field and the bound, never a value; the one message that
 * would quote the caller, the one that names an unknown key, is replaced
 * here by a fixed one (`closed`). So a name, a phone, an e-mail, a note or a
 * search term put in a body never comes back in the 400.
 *
 * The page of a list comes from the address (`customerListQuerySchema`, and
 * `customerAppointmentsQuerySchema` for a customer's appointments), brought
 * into range like every other list: 25 customers or 10 appointments a page
 * unless said, 100 at most.
 *
 * Answers, built field by field by the `to*` functions, which end in a parse:
 * only the declared keys leave, and a value of the wrong shape is a server
 * fault. A line of a list has the id, the name and the last four digits of
 * the phone; only the card, and the two older answers that hold the card,
 * have the whole phones, the e-mail and the notes.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Customer*`); test/unit/openapi-customers-contract.test.ts keeps the two in
 * step.
 */

import { z } from "zod";

import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import type { CustomerAppointmentRow } from "./appointments.js";
import type { CustomerRow, CustomerSummaryRow, FactRow } from "./repository.js";
import type { CustomerExportData } from "./service.js";

// ----- Params -----

export const customerIdParamSchema = z.object({
  id: z.string().uuid(),
});

// ----- Bodies -----

/**
 * A closed body: an unknown key is refused, and the refusal does not name
 * it. The key is the caller's own text; every other message is about a
 * declared field and its bounds.
 */
function closed<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) => (issue.code === "unrecognized_keys" ? "Unrecognized key" : undefined),
  });
}

/** Text that is only spaces is no text. */
const blankAsNone = (text: string): string | null => (text.trim() === "" ? null : text);

const nameField = z.string().trim().min(1).max(200);
const preferredNameField = z.string().max(120);
/** Trimmed; a phone of spaces only is no phone. */
const phoneField = z
  .string()
  .max(40)
  .transform((phone) => blankAsNone(phone.trim()));
const emailField = z.string().email().max(320);
/** As typed; notes of spaces only are no notes. */
const notesField = z.string().max(8000).transform(blankAsNone);

export const customerCreateSchema = closed({
  full_name: nameField,
  primary_phone: phoneField.optional(),
  primary_email: emailField.optional(),
  notes_internal: notesField.optional(),
  preferred_name: preferredNameField.optional(),
});
export type CustomerCreateBody = z.output<typeof customerCreateSchema>;

export const customerPatchSchema = closed({
  base_revision: z.number().int().min(1),
  full_name: nameField.optional(),
  primary_phone: phoneField.nullable().optional(),
  primary_email: emailField.nullable().optional(),
  notes_internal: notesField.nullable().optional(),
  preferred_name: preferredNameField.nullable().optional(),
  ai_opt_out: z.boolean().optional(),
}).superRefine((body, ctx) => {
  const sent = Object.values(body).filter((value) => value !== undefined).length;
  if (sent < 2) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: "send at least one field besides base_revision",
    });
  }
});
export type CustomerPatchBody = z.output<typeof customerPatchSchema>;

/** How many customers a page has unless the caller says, and at most. */
export const CUSTOMERS_PER_PAGE = 25;
export const CUSTOMERS_PER_PAGE_MAX = 100;
/** The same, of a customer's appointments. */
export const CUSTOMER_APPOINTMENTS_PER_PAGE = 10;
export const CUSTOMER_APPOINTMENTS_PER_PAGE_MAX = 100;

export const customerSearchSchema = closed({
  q: z.string().trim().min(2).max(80),
  page: z.number().int().min(1).default(1),
  per_page: z.number().int().min(1).max(CUSTOMERS_PER_PAGE_MAX).default(CUSTOMERS_PER_PAGE),
});
export type CustomerSearchBody = z.output<typeof customerSearchSchema>;

/** A whole number from the address, brought into `1..max`; `fallback` when it is none. */
function inRange(value: unknown, fallback: number, max: number): number {
  const number = Number(value ?? fallback);
  return Math.min(Math.max(Number.isFinite(number) ? Math.trunc(number) : fallback, 1), max);
}

/**
 * A page, from the address. Never a refusal: what is missing or out of range
 * is brought into range, as the other lists do. Not strict: the address may
 * carry what these routes do not read, and they read no search term.
 */
function pageQuery(perPageDefault: number, perPageMax: number) {
  return z
    .object({ page: z.unknown().optional(), per_page: z.unknown().optional() })
    .transform(({ page, per_page }) => ({
      // Bounded, so that the offset is always a number the database takes.
      page: inRange(page, 1, Number.MAX_SAFE_INTEGER),
      perPage: inRange(per_page, perPageDefault, perPageMax),
    }));
}

/** The page of the list of customers. */
export const customerListQuerySchema = pageQuery(CUSTOMERS_PER_PAGE, CUSTOMERS_PER_PAGE_MAX);
/** The page of a customer's appointments. */
export const customerAppointmentsQuerySchema = pageQuery(
  CUSTOMER_APPOINTMENTS_PER_PAGE,
  CUSTOMER_APPOINTMENTS_PER_PAGE_MAX,
);
export type CustomerListPage = z.output<typeof customerListQuerySchema>;

export const factCreateSchema = z
  .object({
    fact_key: z.string().min(1).max(200),
    fact_value: z.string().min(1).max(4000),
    category: z.string().max(120).optional(),
    confidence: z.number().min(0).max(1).optional(),
    source_type: z.enum(["ai_extracted", "manual", "imported"]).default("manual"),
    is_private: z.boolean().optional(),
  })
  .strict();
export type FactCreate = z.infer<typeof factCreateSchema>;

// ----- Answers -----

/** A customer in a list. Never the whole phone, the e-mail or the notes. */
export const CustomerSummarySchema = z.strictObject({
  id: z.string(),
  full_name: z.string(),
  /** The last four digits of the card's phone or, without one, of the channel's; or null. */
  phone_tail: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
});
export type CustomerSummary = z.infer<typeof CustomerSummarySchema>;

const PaginationSchema = z.strictObject({
  page: z.number().int(),
  per_page: z.number().int(),
  total: z.number().int(),
  total_pages: z.number().int(),
});

export const CustomerPageSchema = z.strictObject({
  data: z.array(CustomerSummarySchema),
  pagination: PaginationSchema,
});
export type CustomerPage = z.infer<typeof CustomerPageSchema>;

/** A customer's card: the contact and the team's notes, which no list carries. */
export const CustomerCardSchema = z.strictObject({
  id: z.string(),
  organization_id: z.string(),
  full_name: z.string(),
  preferred_name: z.string().nullable(),
  primary_phone: z.string().nullable(),
  /** The phone of the customer's channel, beside the card's. No write takes it. */
  channel_phone: z.string().nullable(),
  primary_email: z.string().nullable(),
  notes_internal: z.string().nullable(),
  ai_opt_out: z.boolean(),
  status: z.enum(["active", "archived", "blocked"]),
  revision: z.number().int(),
});
export type CustomerCard = z.infer<typeof CustomerCardSchema>;

/** An appointment in a customer's history, in the business's time. */
export const CustomerAppointmentSchema = z.strictObject({
  id: z.string(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  service_name: z.string(),
  professional_name: z.string(),
  status: z.enum(["scheduled", "confirmed", "cancelled", "completed", "no_show"]),
});
export type CustomerAppointment = z.infer<typeof CustomerAppointmentSchema>;

export const CustomerAppointmentPageSchema = z.strictObject({
  data: z.array(CustomerAppointmentSchema),
  pagination: PaginationSchema,
});
export type CustomerAppointmentPage = z.infer<typeof CustomerAppointmentPageSchema>;

/** A fact in force about a customer, the private ones included. */
export const CustomerFactSchema = z.strictObject({
  id: z.string(),
  organization_id: z.string(),
  customer_id: z.string(),
  fact_key: z.string(),
  fact_value: z.string(),
  category: z.string().nullable(),
  /** A decimal text, as the database keeps it. */
  confidence: z.string().nullable(),
  source_type: z.enum(["ai_extracted", "manual", "imported"]),
  is_private: z.boolean(),
});
export type CustomerFact = z.infer<typeof CustomerFactSchema>;

export const CustomerFactListSchema = z.strictObject({ items: z.array(CustomerFactSchema) });
export type CustomerFactList = z.infer<typeof CustomerFactListSchema>;

export const CustomerProfileSchema = z.strictObject({
  customer: CustomerCardSchema,
  facts: z.array(CustomerFactSchema),
});
export type CustomerProfile = z.infer<typeof CustomerProfileSchema>;

export const CustomerExportSchema = z.strictObject({
  schema_version: z.literal("1.0.0-poc"),
  generated_at: z.string(),
  organization_id: z.string(),
  customer: CustomerCardSchema,
  facts: z.array(CustomerFactSchema),
  messages: z.array(z.unknown()).max(0),
  audit_events: z.array(z.unknown()).max(0),
});
export type CustomerExport = z.infer<typeof CustomerExportSchema>;

// ----- Builders -----

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  // Nothing of the value: it may be a customer's.
  if (!result.success) throw errors.internal(`customers: unexpected ${what} shape`);
  return result.data;
}

export function toCustomerPage(
  rows: readonly CustomerSummaryRow[],
  page: number,
  perPage: number,
  total: number,
): CustomerPage {
  const lines = rows.map((row) => ({
    id: row.id,
    full_name: row.full_name,
    phone_tail: row.phone_tail,
  }));
  return parseOrFault(CustomerPageSchema, paginated(lines, page, perPage, total), "customer page");
}

export function toCustomerCard(row: CustomerRow): CustomerCard {
  return parseOrFault(
    CustomerCardSchema,
    {
      id: row.id,
      organization_id: row.organization_id,
      full_name: row.full_name,
      preferred_name: row.preferred_name,
      primary_phone: row.primary_phone,
      channel_phone: row.channel_phone,
      primary_email: row.primary_email,
      notes_internal: row.notes_internal,
      ai_opt_out: row.ai_opt_out,
      status: row.status,
      revision: row.revision,
    },
    "customer card",
  );
}

export function toCustomerAppointmentPage(
  rows: readonly CustomerAppointmentRow[],
  page: number,
  perPage: number,
  total: number,
): CustomerAppointmentPage {
  const lines = rows.map((row) => ({
    id: row.id,
    date: row.date,
    start_time: row.start_time,
    service_name: row.service_name,
    professional_name: row.professional_name,
    status: row.status,
  }));
  return parseOrFault(
    CustomerAppointmentPageSchema,
    paginated(lines, page, perPage, total),
    "appointment page",
  );
}

/** The declared fields of a fact, and no other. */
function factFields(row: FactRow) {
  return {
    id: row.id,
    organization_id: row.organization_id,
    customer_id: row.customer_id,
    fact_key: row.fact_key,
    fact_value: row.fact_value,
    category: row.category,
    confidence: row.confidence,
    source_type: row.source_type,
    is_private: row.is_private,
  };
}

/** One fact, as the write of a fact answers it. */
export function toCustomerFact(row: FactRow): CustomerFact {
  return parseOrFault(CustomerFactSchema, factFields(row), "fact");
}

export function toCustomerFactList(rows: readonly FactRow[]): CustomerFactList {
  return parseOrFault(CustomerFactListSchema, { items: rows.map(factFields) }, "fact list");
}

export function toCustomerProfile(
  customer: CustomerRow,
  facts: readonly FactRow[],
): CustomerProfile {
  return { customer: toCustomerCard(customer), facts: toCustomerFactList(facts).items };
}

export function toCustomerExport(data: CustomerExportData): CustomerExport {
  return parseOrFault(
    CustomerExportSchema,
    {
      schema_version: data.schema_version,
      generated_at: data.generated_at,
      organization_id: data.organization_id,
      ...toCustomerProfile(data.customer, data.facts),
      messages: data.messages,
      audit_events: data.audit_events,
    },
    "customer export",
  );
}
