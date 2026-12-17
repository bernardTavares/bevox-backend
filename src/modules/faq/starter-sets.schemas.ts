/**
 * Wire formats of the staff routes of the FAQ starter sets, and their inputs.
 *
 * Inputs (strict bodies: an unknown key is refused with 400):
 *
 *  - `faqStarterSetCreateSchema`: a new set, with the staff's `reason`.
 *  - `faqStarterSetUpdateSchema`: a change, with the `reason`, the
 *    `base_revision` the caller read and at least one field; `items`
 *    replaces the whole list.
 *  - `faqStarterSetListQuerySchema`: the list's filters (not strict: `page`
 *    and `per_page` sit next to them and go through the pagination schema).
 *  - `faqStarterSetParamsSchema`: the set of the path, a UUID (400 otherwise).
 *
 * Each item of `items` is judged by `readStarterSetItems`
 * (starter-sets-policy.ts), with the rules of one line of an import; here
 * the list is only a list.
 *
 * Answers: built by the `to*` functions below, which end in a parse, so only
 * the declared keys leave and a row of the wrong shape is a server fault.
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.StaffFaqStarterSet*);
 * test/unit/openapi-staff-read-contract.test.ts keeps the two in step.
 */
import { z } from "zod";

import { staffReasonField } from "@/modules/organizations/staff.schemas.js";
import { toIso } from "@/modules/staff-ops/read.schemas.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";
import { isLocaleTag } from "@/shared/locale-data.js";

import {
  FAQ_STARTER_SET_DESCRIPTION_MAX,
  FAQ_STARTER_SET_NAME_MAX,
  FAQ_STARTER_SET_NICHE_MAX,
} from "./starter-sets-policy.js";

type Row = Record<string, unknown>;

// ----- Inputs -----

/** A text trimmed, then 1 to `max` characters. */
const text = (max: number) => z.string().trim().min(1).max(max);

const nameField = text(FAQ_STARTER_SET_NAME_MAX);
const nicheField = text(FAQ_STARTER_SET_NICHE_MAX);
// As an organization's locale is checked.
const languageField = z
  .string()
  .min(2)
  .max(12)
  .refine(isLocaleTag, { message: "must be a language tag, such as pt-BR" });
const descriptionField = z.string().trim().max(FAQ_STARTER_SET_DESCRIPTION_MAX);
// Each entry is judged by readStarterSetItems.
const itemsField = z.array(z.unknown());

export const faqStarterSetCreateSchema = z.strictObject({
  reason: staffReasonField,
  name: nameField,
  niche: nicheField,
  language: languageField,
  description: descriptionField.optional(),
  active: z.boolean().optional(),
  items: itemsField,
});
export type FaqStarterSetCreateRequest = z.infer<typeof faqStarterSetCreateSchema>;

const UPDATE_FIELDS = ["name", "niche", "language", "description", "active", "items"] as const;

export const faqStarterSetUpdateSchema = z
  .strictObject({
    reason: staffReasonField,
    base_revision: z.number().int().min(1),
    name: nameField.optional(),
    niche: nicheField.optional(),
    language: languageField.optional(),
    description: descriptionField.optional(),
    active: z.boolean().optional(),
    items: itemsField.optional(),
  })
  .refine((body) => UPDATE_FIELDS.some((field) => body[field] !== undefined), {
    message: `at least one of ${UPDATE_FIELDS.join(", ")} is required`,
  });
export type FaqStarterSetUpdateRequest = z.infer<typeof faqStarterSetUpdateSchema>;

/** `active` is `true` or `false`; `niche` is compared trimmed, ignoring case. */
export const faqStarterSetListQuerySchema = z.object({
  active: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  niche: nicheField.optional(),
});
export type FaqStarterSetListQuery = z.output<typeof faqStarterSetListQuerySchema>;

export const faqStarterSetParamsSchema = z.object({ set_id: z.string().uuid() });

// ----- Answers -----

// Identifiers are uuid columns: the database guarantees the format.
const id = z.string();
// ISO 8601 in UTC, produced by toIso().
const isoDateTime = z.string();

/** A row that does not fit the declared format is a server fault, not invalid input. */
function build<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw errors.internal("faq starter sets: unexpected row shape", result.error);
  }
  return result.data;
}

export const StaffFaqStarterSetItemSchema = z.object({
  position: z.number().int().min(1),
  question: z.string(),
  answer: z.string().nullable(),
  category: z.string().nullable(),
  keywords: z.array(z.string()),
  sensitive: z.boolean(),
});
export type StaffFaqStarterSetItem = z.infer<typeof StaffFaqStarterSetItemSchema>;

export const StaffFaqStarterSetSummarySchema = z.object({
  id,
  name: z.string(),
  niche: z.string(),
  language: z.string(),
  description: z.string(),
  active: z.boolean(),
  revision: z.number().int().min(1),
  item_count: z.number().int().min(0),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
export type StaffFaqStarterSetSummary = z.infer<typeof StaffFaqStarterSetSummarySchema>;

export const StaffFaqStarterSetSchema = StaffFaqStarterSetSummarySchema.extend({
  // By position.
  items: z.array(StaffFaqStarterSetItemSchema),
});
export type StaffFaqStarterSet = z.infer<typeof StaffFaqStarterSetSchema>;

export const StaffFaqStarterSetPageSchema = z.object({
  data: z.array(StaffFaqStarterSetSummarySchema),
  pagination: z.object({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type StaffFaqStarterSetPage = z.infer<typeof StaffFaqStarterSetPageSchema>;

function summaryOf(row: Row): Row {
  return {
    id: row["id"],
    name: row["name"],
    niche: row["niche"],
    language: row["language"],
    description: row["description"],
    active: row["active"],
    revision: row["revision"] === undefined ? undefined : Number(row["revision"]),
    item_count: row["item_count"] === undefined ? undefined : Number(row["item_count"]),
    created_at: toIso(row["created_at"]),
    updated_at: toIso(row["updated_at"]),
  };
}

export function toStaffFaqStarterSetItem(row: Row): StaffFaqStarterSetItem {
  return build(StaffFaqStarterSetItemSchema, {
    position: row["position"] === undefined ? undefined : Number(row["position"]),
    question: row["question"],
    answer: row["answer"],
    category: row["category"],
    keywords: row["keywords"],
    sensitive: row["sensitive"],
  });
}

/** One line of the list: the set without its items, with how many it has. */
export function toStaffFaqStarterSetSummary(row: Row): StaffFaqStarterSetSummary {
  return build(StaffFaqStarterSetSummarySchema, summaryOf(row));
}

/** One set with its items (by position); `item_count` is the number of items. */
export function toStaffFaqStarterSet(row: Row, items: Row[]): StaffFaqStarterSet {
  return build(StaffFaqStarterSetSchema, {
    ...summaryOf({ ...row, item_count: items.length }),
    items: items.map(toStaffFaqStarterSetItem),
  });
}

export function toStaffFaqStarterSetPage(
  rows: Row[],
  page: number,
  perPage: number,
  total: number,
): StaffFaqStarterSetPage {
  return build(
    StaffFaqStarterSetPageSchema,
    paginated(rows.map(toStaffFaqStarterSetSummary), page, perPage, total),
  );
}
