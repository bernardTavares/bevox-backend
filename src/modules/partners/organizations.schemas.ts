/**
 * Wire formats of the partner's own organization routes
 * (`/api/v1/partner/organizations`, `organizations.routes.ts`).
 *
 *  - `partnerOrganizationCreateSchema`: the body of a creation, strict (an
 *    unknown key, the partner's id included, is refused). Its fields are
 *    checked as `createOrganization` checks them (`organizationCreateFields`);
 *    the optional `owner` (`name`, `email`) is invited as the owner.
 *  - `partnerOrganizationListQuerySchema`: the list's filters; the page
 *    parameters go through the staff lists' `paginationSchema`.
 *  - `organizationStatusChangeSchema`: the body of a suspension or a
 *    reactivation, strict.
 *  - `toPartnerOrganization`, `toPartnerOrganizationCreated`,
 *    `toPartnerOrganizationPage`: the answers, built by functions that end in
 *    a parse, so only the declared keys leave (never `partner_id`) and a
 *    value of the wrong shape is a server fault rather than invalid input.
 *    `status_changed_by` is one of the four the column stores; `user` and
 *    `system` (an organization disabled because the account of its only
 *    owner was deleted) never happen to a partner's organization, and are
 *    answered all the same rather than failing the read.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.PartnerOrganizationCreateRequest, PartnerOrganization,
 * PartnerOrganizationCreated, PartnerOrganizationPage and
 * OrganizationStatusChangeRequest);
 * test/unit/partner-organizations-schemas.test.ts keeps the two in step at
 * compile time.
 */
import { z } from "zod";

import { ORGANIZATION_STATUS_CHANGED_BY } from "@/modules/organizations/policy.js";
import type { TimedOrganizationRow } from "@/modules/organizations/repository.js";
import { organizationCreateFields } from "@/modules/organizations/schemas.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

/** The statuses a partner sees: a deleted organization is never listed. */
export const PARTNER_ORGANIZATION_STATUSES = ["active", "suspended", "disabled"] as const;

const REASON_MAX = 500;

export const partnerOrganizationCreateSchema = z.strictObject({
  external_id: organizationCreateFields.externalId,
  name: organizationCreateFields.name,
  niche: organizationCreateFields.niche,
  timezone: organizationCreateFields.timezone,
  currency: organizationCreateFields.currency,
  locale: organizationCreateFields.locale,
  business_name: organizationCreateFields.businessName.optional(),
  legal_name: organizationCreateFields.legalName.optional(),
  // A person invited as the owner once the organization is created.
  owner: organizationCreateFields.owner.optional(),
});
export type PartnerOrganizationCreateRequest = z.infer<typeof partnerOrganizationCreateSchema>;

/** Not strict: `page` and `per_page` sit next to the filters. */
export const partnerOrganizationListQuerySchema = z.object({
  status: z.enum(PARTNER_ORGANIZATION_STATUSES).optional(),
  // Exact match on the partner's own identifier.
  external_id: organizationCreateFields.externalId.optional(),
});
export type PartnerOrganizationListQuery = z.infer<typeof partnerOrganizationListQuerySchema>;

export const organizationStatusChangeSchema = z.strictObject({
  reason: z.string().trim().min(1).max(REASON_MAX),
});
export type OrganizationStatusChangeRequest = z.infer<typeof organizationStatusChangeSchema>;

// ----- Answers -----

const isoDate = z.iso.datetime();

export const PartnerOrganizationSchema = z.object({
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
  status: z.enum(PARTNER_ORGANIZATION_STATUSES),
  status_changed_by: z.enum(ORGANIZATION_STATUS_CHANGED_BY).nullable(),
  status_changed_at: isoDate.nullable(),
  status_reason: z.string().nullable(),
  created_at: isoDate,
  updated_at: isoDate,
});
export type PartnerOrganization = z.infer<typeof PartnerOrganizationSchema>;

export const PartnerOrganizationCreatedSchema = z.object({
  organization: PartnerOrganizationSchema,
  created: z.boolean(),
});
export type PartnerOrganizationCreated = z.infer<typeof PartnerOrganizationCreatedSchema>;

export interface PartnerOrganizationPage {
  data: PartnerOrganization[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}

function iso(value: Date | null): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

export function toPartnerOrganization(row: TimedOrganizationRow): PartnerOrganization {
  const result = PartnerOrganizationSchema.safeParse({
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
  });
  if (!result.success) throw errors.internal("partners: unexpected organization shape");
  return result.data;
}

export function toPartnerOrganizationCreated(
  row: TimedOrganizationRow,
  created: boolean,
): PartnerOrganizationCreated {
  return { organization: toPartnerOrganization(row), created };
}

export function toPartnerOrganizationPage(
  rows: readonly TimedOrganizationRow[],
  page: number,
  perPage: number,
  total: number,
): PartnerOrganizationPage {
  return paginated(rows.map(toPartnerOrganization), page, perPage, total);
}
