/**
 * Wire formats of the staff organization routes
 * (`/api/v1/staff/organizations`, `staff.routes.ts`).
 *
 *  - `staffReasonSchema` and `staffReasonField`: the reason every staff write
 *    of organizations and partners takes, trimmed, 1 to 500 characters. The
 *    body of a status change is the reason alone, strict.
 *  - `staffOrganizationCreateSchema`: the body of a creation, strict. Its
 *    fields are checked as `createOrganization` checks them
 *    (`organizationCreateFields`); an `external_id` needs a `partner_id`;
 *    the optional `owner` (`name`, `email`) is invited as the owner.
 *  - `staffOrganizationPatchSchema`: the body of an edit, strict, with the
 *    reason and at least one field.
 *  - `staffOrganizationListQuerySchema`: the list's filters; the page
 *    parameters go through the staff lists' `paginationSchema`.
 *  - `toStaffOrganization`, `toStaffOrganizationPage`: the answers, built by
 *    functions that end in a parse, so only the declared keys leave and a
 *    value of the wrong shape is a server fault rather than invalid input.
 *    `status_changed_by` is one of the four the column stores: `staff` and
 *    `partner` for a status change, `user` and `system` for an organization
 *    disabled because the account of its only owner was deleted (by the
 *    person's own request, or not), which staff reads to reopen it.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.StaffReasonRequest, StaffOrganization*);
 * test/unit/staff-organizations-schemas.test.ts keeps the two in step at
 * compile time.
 */
import { z } from "zod";

import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import { ORGANIZATION_STATUS_CHANGED_BY } from "./policy.js";
import type { StaffOrganizationRow } from "./repository.js";
import { organizationCreateFields } from "./schemas.js";

/** The statuses staff sees: a deleted organization is never listed nor read. */
export const STAFF_ORGANIZATION_STATUSES = ["active", "suspended", "disabled"] as const;

export const STAFF_REASON_MAX = 500;

/** Why a staff member changes something: recorded with the change. */
export const staffReasonField = z.string().trim().min(1).max(STAFF_REASON_MAX);

export const staffReasonSchema = z.strictObject({ reason: staffReasonField });
export type StaffReasonRequest = z.infer<typeof staffReasonSchema>;

export const staffOrganizationCreateSchema = z
  .strictObject({
    name: organizationCreateFields.name,
    niche: organizationCreateFields.niche,
    timezone: organizationCreateFields.timezone,
    currency: organizationCreateFields.currency,
    locale: organizationCreateFields.locale,
    business_name: organizationCreateFields.businessName.optional(),
    legal_name: organizationCreateFields.legalName.optional(),
    partner_id: z.string().uuid().optional(),
    // The partner's own identifier for it: only with the partner.
    external_id: organizationCreateFields.externalId.optional(),
    // A person invited as the owner once the organization is created.
    owner: organizationCreateFields.owner.optional(),
    reason: staffReasonField,
  })
  .refine((body) => body.external_id === undefined || body.partner_id !== undefined, {
    message: "external_id needs partner_id",
    path: ["external_id"],
  });
export type StaffOrganizationCreateRequest = z.infer<typeof staffOrganizationCreateSchema>;

const PATCH_FIELDS = [
  "name",
  "business_name",
  "legal_name",
  "niche",
  "timezone",
  "currency",
  "locale",
] as const;

export const staffOrganizationPatchSchema = z
  .strictObject({
    name: organizationCreateFields.name.optional(),
    business_name: organizationCreateFields.businessName.optional(),
    legal_name: organizationCreateFields.legalName.optional(),
    niche: organizationCreateFields.niche.optional(),
    timezone: organizationCreateFields.timezone.optional(),
    currency: organizationCreateFields.currency.optional(),
    locale: organizationCreateFields.locale.optional(),
    reason: staffReasonField,
  })
  .refine((body) => PATCH_FIELDS.some((field) => body[field] !== undefined), {
    message: "at least one field to change",
  });
export type StaffOrganizationPatchRequest = z.infer<typeof staffOrganizationPatchSchema>;

/** Not strict: `page` and `per_page` sit next to the filters. */
export const staffOrganizationListQuerySchema = z.object({
  status: z.enum(STAFF_ORGANIZATION_STATUSES).optional(),
  partner_id: z.string().uuid().optional(),
  // Part of the name, case-insensitive.
  q: z.string().trim().min(1).max(100).optional(),
});
export type StaffOrganizationListQuery = z.infer<typeof staffOrganizationListQuerySchema>;

// ----- Answers -----

const isoDate = z.iso.datetime();

export const StaffOrganizationPartnerSchema = z.object({
  id: z.string(),
  public_id: z.string(),
  name: z.string(),
});

export const StaffOrganizationSchema = z.object({
  id: z.string(),
  external_id: z.string().nullable(),
  name: z.string(),
  business_name: z.string(),
  legal_name: z.string().nullable(),
  niche: z.string(),
  timezone: z.string(),
  currency: z.string(),
  locale: z.string(),
  onboarding_stage: z.string(),
  ai_mode: z.string(),
  status: z.enum(STAFF_ORGANIZATION_STATUSES),
  status_changed_by: z.enum(ORGANIZATION_STATUS_CHANGED_BY).nullable(),
  status_changed_at: isoDate.nullable(),
  status_reason: z.string().nullable(),
  created_at: isoDate,
  updated_at: isoDate,
  partner: StaffOrganizationPartnerSchema.nullable(),
});
export type StaffOrganization = z.infer<typeof StaffOrganizationSchema>;

export interface StaffOrganizationPage {
  data: StaffOrganization[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}

function iso(value: Date | null): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

export function toStaffOrganization(row: StaffOrganizationRow): StaffOrganization {
  const result = StaffOrganizationSchema.safeParse({
    id: row.id,
    external_id: row.external_id,
    name: row.name,
    business_name: row.business_name,
    legal_name: row.legal_name,
    niche: row.niche,
    timezone: row.timezone,
    currency: row.currency,
    locale: row.locale,
    onboarding_stage: row.onboarding_stage,
    ai_mode: row.ai_mode,
    status: row.status,
    status_changed_by: row.status_changed_by,
    status_changed_at: iso(row.status_changed_at),
    status_reason: row.status_reason,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    partner: row.partner,
  });
  if (!result.success) throw errors.internal("organizations: unexpected staff organization shape");
  return result.data;
}

export function toStaffOrganizationPage(
  rows: readonly StaffOrganizationRow[],
  page: number,
  perPage: number,
  total: number,
): StaffOrganizationPage {
  return paginated(rows.map(toStaffOrganization), page, perPage, total);
}
