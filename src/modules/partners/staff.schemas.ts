/**
 * Wire formats of the staff partner routes (`/api/v1/staff/partners`,
 * `staff.routes.ts`).
 *
 *  - Bodies, strict, each with the staff reason (`staffReasonField`):
 *    `staffPartnerCreateSchema`, `staffPartnerPatchSchema` (a name, a ceiling
 *    or both), `staffPartnerCredentialIssueSchema`,
 *    `staffPartnerOriginAddSchema` and `staffPartnerLinkSchema`. The rest of
 *    the checks are the service's (`service.ts`): an origin's format, for
 *    one.
 *  - `staffPartnerListQuerySchema`: the list's filters; the page parameters
 *    go through the staff lists' `paginationSchema`.
 *  - The answers, built by `to*` functions that end in a parse, so only the
 *    declared keys leave: a credential never carries its key or its hash. The
 *    one answer that carries a key is `toStaffPartnerCredentialIssued`, for
 *    the route that issues it.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.StaffPartner*); test/unit/staff-partners-schemas.test.ts
 * keeps the two in step at compile time.
 */
import { z } from "zod";

import {
  STAFF_ORGANIZATION_STATUSES,
  staffReasonField,
} from "@/modules/organizations/staff.schemas.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import { PARTNER_CHANGE_ACTIONS } from "./changes.js";
import type {
  PartnerChangeRow,
  PartnerCredentialSummaryRow,
  PartnerOriginRow,
  StaffPartnerDetailRow,
  StaffPartnerRow,
} from "./repository.js";

export const STAFF_PARTNER_STATUSES = ["active", "disabled"] as const;

/** The highest ceiling of organizations a partner may be given (the service's). */
const MAX_ORGANIZATIONS_LIMIT = 100_000;

const nameField = z.string().trim().min(1).max(200);

export const partnerIdParamSchema = z.object({ partner_id: z.string().uuid() });
export const partnerCredentialParamSchema = z.object({
  partner_id: z.string().uuid(),
  credential_id: z.string().uuid(),
});
export const partnerOriginParamSchema = z.object({
  partner_id: z.string().uuid(),
  origin_id: z.string().uuid(),
});
export const partnerOrganizationParamSchema = z.object({
  partner_id: z.string().uuid(),
  organization_id: z.string().uuid(),
});

export const staffPartnerCreateSchema = z.strictObject({
  name: nameField,
  reason: staffReasonField,
});
export type StaffPartnerCreateRequest = z.infer<typeof staffPartnerCreateSchema>;

export const staffPartnerPatchSchema = z
  .strictObject({
    name: nameField.optional(),
    max_organizations: z.number().int().min(0).max(MAX_ORGANIZATIONS_LIMIT).optional(),
    reason: staffReasonField,
  })
  .refine((body) => body.name !== undefined || body.max_organizations !== undefined, {
    message: "name or max_organizations",
  });
export type StaffPartnerPatchRequest = z.infer<typeof staffPartnerPatchSchema>;

export const staffPartnerCredentialIssueSchema = z.strictObject({
  label: z.string().trim().min(1).max(200).optional(),
  reason: staffReasonField,
});
export type StaffPartnerCredentialRequest = z.infer<typeof staffPartnerCredentialIssueSchema>;

export const staffPartnerOriginAddSchema = z.strictObject({
  // scheme://host[:port]; the service checks and normalizes it.
  origin: z.string().min(1).max(300),
  reason: staffReasonField,
});
export type StaffPartnerOriginRequest = z.infer<typeof staffPartnerOriginAddSchema>;

export const staffPartnerLinkSchema = z.strictObject({
  external_id: z.string().trim().min(1).max(200).optional(),
  reason: staffReasonField,
});
export type StaffPartnerLinkRequest = z.infer<typeof staffPartnerLinkSchema>;

/** Not strict: `page` and `per_page` sit next to the filters. */
export const staffPartnerListQuerySchema = z.object({
  status: z.enum(STAFF_PARTNER_STATUSES).optional(),
  // Part of the name, case-insensitive.
  q: z.string().trim().min(1).max(100).optional(),
});
export type StaffPartnerListQuery = z.infer<typeof staffPartnerListQuerySchema>;

// ----- Answers -----

const isoDate = z.iso.datetime();

export const StaffPartnerSchema = z.object({
  id: z.string(),
  public_id: z.string(),
  name: z.string(),
  status: z.enum(STAFF_PARTNER_STATUSES),
  max_organizations: z.number().int(),
  organization_count: z.number().int(),
  created_at: isoDate,
  updated_at: isoDate,
});
export type StaffPartner = z.infer<typeof StaffPartnerSchema>;

export const StaffPartnerCredentialSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  label: z.string().nullable(),
  created_at: isoDate,
  last_used_at: isoDate.nullable(),
  revoked_at: isoDate.nullable(),
});
export type StaffPartnerCredential = z.infer<typeof StaffPartnerCredentialSchema>;

export const StaffPartnerOriginSchema = z.object({
  id: z.string(),
  origin: z.string(),
  created_at: isoDate,
});
export type StaffPartnerOrigin = z.infer<typeof StaffPartnerOriginSchema>;

export const StaffPartnerOrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(STAFF_ORGANIZATION_STATUSES),
  external_id: z.string().nullable(),
});

export const StaffPartnerDetailSchema = StaffPartnerSchema.extend({
  credentials: z.array(StaffPartnerCredentialSchema),
  origins: z.array(StaffPartnerOriginSchema),
  organizations: z.array(StaffPartnerOrganizationSchema),
});
export type StaffPartnerDetail = z.infer<typeof StaffPartnerDetailSchema>;

export const StaffPartnerCredentialIssuedSchema = z.object({
  key: z.string(),
  prefix: z.string(),
  credential_id: z.string(),
  label: z.string().nullable(),
});
export type StaffPartnerCredentialIssued = z.infer<typeof StaffPartnerCredentialIssuedSchema>;

export const StaffPartnerChangeSchema = z.object({
  id: z.string(),
  action: z.enum(PARTNER_CHANGE_ACTIONS),
  actor_type: z.enum(["staff", "cli"]),
  actor_staff_id: z.string().nullable(),
  actor_name: z.string().nullable(),
  reason: z.string().nullable(),
  before: z.unknown(),
  after: z.unknown(),
  created_at: isoDate,
});
export type StaffPartnerChange = z.infer<typeof StaffPartnerChangeSchema>;

interface Pagination {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
}

export interface StaffPartnerPage {
  data: StaffPartner[];
  pagination: Pagination;
}

export interface StaffPartnerChangePage {
  data: StaffPartnerChange[];
  pagination: Pagination;
}

function iso(value: Date | null): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

function build<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`partners: unexpected ${what} shape`);
  return result.data;
}

function partnerFields(row: StaffPartnerRow): Record<string, unknown> {
  return {
    id: row.id,
    public_id: row.public_id,
    name: row.name,
    status: row.status,
    max_organizations: row.max_organizations,
    organization_count: row.organization_count,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

export function toStaffPartner(row: StaffPartnerRow): StaffPartner {
  return build(StaffPartnerSchema, partnerFields(row), "partner");
}

export function toStaffPartnerPage(
  rows: readonly StaffPartnerRow[],
  page: number,
  perPage: number,
  total: number,
): StaffPartnerPage {
  return paginated(rows.map(toStaffPartner), page, perPage, total);
}

/** A credential: its prefix, label and dates. Nothing else of the row leaves, a hash least of all. */
export function toStaffPartnerCredential(row: PartnerCredentialSummaryRow): StaffPartnerCredential {
  return build(
    StaffPartnerCredentialSchema,
    {
      id: row.id,
      prefix: row.key_prefix,
      label: row.label,
      created_at: iso(row.created_at),
      last_used_at: iso(row.last_used_at),
      revoked_at: iso(row.revoked_at),
    },
    "credential",
  );
}

export function toStaffPartnerOrigin(row: PartnerOriginRow): StaffPartnerOrigin {
  return build(
    StaffPartnerOriginSchema,
    { id: row.id, origin: row.origin, created_at: iso(row.created_at) },
    "origin",
  );
}

export function toStaffPartnerDetail(row: StaffPartnerDetailRow): StaffPartnerDetail {
  return build(
    StaffPartnerDetailSchema,
    {
      ...partnerFields(row),
      credentials: row.credentials.map(toStaffPartnerCredential),
      origins: row.origins.map(toStaffPartnerOrigin),
      organizations: row.organizations.map((o) => ({
        id: o.id,
        name: o.name,
        status: o.status,
        external_id: o.external_id,
      })),
    },
    "partner detail",
  );
}

/** The answer of the route that issues a key: the only answer that carries one. */
export function toStaffPartnerCredentialIssued(issued: {
  key: string;
  prefix: string;
  credential_id: string;
  label: string | null;
}): StaffPartnerCredentialIssued {
  return build(
    StaffPartnerCredentialIssuedSchema,
    {
      key: issued.key,
      prefix: issued.prefix,
      credential_id: issued.credential_id,
      label: issued.label,
    },
    "issued credential",
  );
}

export function toStaffPartnerChange(row: PartnerChangeRow): StaffPartnerChange {
  return build(
    StaffPartnerChangeSchema,
    {
      id: row.id,
      action: row.action,
      actor_type: row.actor_type,
      actor_staff_id: row.actor_staff_id,
      actor_name: row.actor_name,
      reason: row.reason,
      before: row.before_json,
      after: row.after_json,
      created_at: iso(row.created_at),
    },
    "partner change",
  );
}

export function toStaffPartnerChangePage(
  rows: readonly PartnerChangeRow[],
  page: number,
  perPage: number,
  total: number,
): StaffPartnerChangePage {
  return paginated(rows.map(toStaffPartnerChange), page, perPage, total);
}
