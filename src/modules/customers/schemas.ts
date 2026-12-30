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
 * `preferred_name`, and on a change `ai_opt_out`.
 *
 * **A refusal never repeats what the caller wrote.** The message of every
 * refusal names the field and the bound, never a value; the one message that
 * would quote the caller, the one that names an unknown key, is replaced
 * here by a fixed one (`closed`). So a name, a phone, an e-mail, a note or a
 * search term put in a body never comes back in the 400.
 *
 * The page of a list comes from the address (`customerListQuerySchema`),
 * brought into range like every other list: 25 a page unless said, 100 at
 * most.
 *
 * Answers, built field by field by the `to*` functions, which end in a parse:
 * only the declared keys leave, and a value of the wrong shape is a server
 * fault. A line of a list has the id, the name and the last four digits of
 * the phone; only the card has the whole phone, the e-mail and the notes.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Customer*`); test/unit/openapi-customers-contract.test.ts keeps the two in
 * step.
 */

import { z } from "zod";

import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import type { CustomerRow, CustomerSummaryRow } from "./repository.js";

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
 * The page of the list, from the address. Never a refusal: what is missing
 * or out of range is brought into range, as the other lists do. Not strict:
 * the address may carry what this route does not read, and it reads no
 * search term.
 */
export const customerListQuerySchema = z
  .object({ page: z.unknown().optional(), per_page: z.unknown().optional() })
  .transform(({ page, per_page }) => ({
    // Bounded, so that the offset is always a number the database takes.
    page: inRange(page, 1, Number.MAX_SAFE_INTEGER),
    perPage: inRange(per_page, CUSTOMERS_PER_PAGE, CUSTOMERS_PER_PAGE_MAX),
  }));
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
  /** The last four digits of the phone, or null. */
  phone_tail: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
});
export type CustomerSummary = z.infer<typeof CustomerSummarySchema>;

export const CustomerPageSchema = z.strictObject({
  data: z.array(CustomerSummarySchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type CustomerPage = z.infer<typeof CustomerPageSchema>;

/** A customer's card: the contact and the team's notes, which no list carries. */
export const CustomerCardSchema = z.strictObject({
  id: z.string(),
  organization_id: z.string(),
  full_name: z.string(),
  preferred_name: z.string().nullable(),
  primary_phone: z.string().nullable(),
  primary_email: z.string().nullable(),
  notes_internal: z.string().nullable(),
  ai_opt_out: z.boolean(),
  status: z.enum(["active", "archived", "blocked"]),
  revision: z.number().int(),
});
export type CustomerCard = z.infer<typeof CustomerCardSchema>;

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
      primary_email: row.primary_email,
      notes_internal: row.notes_internal,
      ai_opt_out: row.ai_opt_out,
      status: row.status,
      revision: row.revision,
    },
    "customer card",
  );
}
