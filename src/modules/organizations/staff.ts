/**
 * Organizations through the staff routes: list, read, create, edit and change
 * the status. The rules are the lifecycle's (`lifecycle.ts`) and the audited
 * edit's (`service.ts`), with the staff member as the author:
 *
 *  - who may change a status to what is `mayChangeStatus`
 *    (`ORGANIZATION_STATUS_FORBIDDEN` otherwise): support suspends and
 *    reactivates only what is suspended;
 *  - a creation by staff is not limited by the partner's ceiling, and is
 *    repeatable by the partner's `external_id`;
 *  - every change is written in the organization's audit trail with the
 *    staff account and the reason.
 *
 * Reads see every organization but the deleted ones, disabled ones included:
 * these routes do not go through the organization scope. Every answer carries
 * the organization's partner, so each change reads the organization again
 * once it has committed.
 */
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { changeOrganizationStatus, createOrganization } from "./lifecycle.js";
import type { OrganizationAuthor, OrganizationStatusTarget } from "./policy.js";
import {
  listStaffOrganizationsPage,
  readStaffOrganization,
  type StaffOrganizationRow,
} from "./repository.js";
import { patchOrganization } from "./service.js";
import type {
  StaffOrganizationCreateRequest,
  StaffOrganizationListQuery,
  StaffOrganizationPatchRequest,
} from "./staff.schemas.js";

/** A staff member as the author of a change. */
export type StaffAuthor = Extract<OrganizationAuthor, { kind: "staff" }>;

/**
 * The author of a staff write, from the authenticated staff token
 * (`req.staff`), never from the request body.
 */
export function staffAuthor(
  staff: { staff_id: string; role: StaffAuthor["role"] } | undefined,
): StaffAuthor {
  if (!staff) throw errors.internal("staff route without the staff token");
  return { kind: "staff", staffId: staff.staff_id, role: staff.role };
}

/** The organization with its partner, disabled included; "not found" when unknown or deleted. */
export async function getStaffOrganization(organizationId: string): Promise<StaffOrganizationRow> {
  const row = await readStaffOrganization(getDb(), organizationId);
  if (!row) throw errors.notFound("Organization", organizationId);
  return row;
}

/** A page of the organizations that are not deleted, newest first. */
export async function listStaffOrganizations(
  filters: StaffOrganizationListQuery,
  page: number,
  perPage: number,
): Promise<{ rows: StaffOrganizationRow[]; total: number }> {
  return listStaffOrganizationsPage(
    getDb(),
    { status: filters.status, partnerId: filters.partner_id, nameContains: filters.q },
    { limit: perPage, offset: (page - 1) * perPage },
  );
}

/**
 * Creates an organization, or returns the one the partner already has with
 * this `external_id` (`created: false`, unchanged). The owner given is
 * invited on a creation only.
 */
export async function createStaffOrganization(
  body: StaffOrganizationCreateRequest,
  author: StaffAuthor,
): Promise<{ organization: StaffOrganizationRow; created: boolean }> {
  const { organization, created } = await createOrganization(
    {
      name: body.name,
      niche: body.niche,
      timezone: body.timezone,
      currency: body.currency,
      locale: body.locale,
      businessName: body.business_name,
      legalName: body.legal_name,
      partnerId: body.partner_id,
      externalId: body.external_id,
      ...(body.owner !== undefined ? { owner: body.owner } : {}),
    },
    author,
    body.reason,
  );
  return { organization: await getStaffOrganization(organization.id), created };
}

/** Edits the organization's fields; the reason goes into its audit event. */
export async function patchStaffOrganization(
  organizationId: string,
  body: StaffOrganizationPatchRequest,
  author: StaffAuthor,
): Promise<StaffOrganizationRow> {
  // A deleted organization is not found here, as on the read.
  await getStaffOrganization(organizationId);
  const { reason, ...patch } = body;
  await patchOrganization(organizationId, patch, author, reason);
  return getStaffOrganization(organizationId);
}

/** Suspends, reactivates (`active`) or disables the organization. */
export async function changeStaffOrganizationStatus(
  organizationId: string,
  target: OrganizationStatusTarget,
  reason: string,
  author: StaffAuthor,
): Promise<StaffOrganizationRow> {
  await changeOrganizationStatus(organizationId, target, reason, author);
  return getStaffOrganization(organizationId);
}
