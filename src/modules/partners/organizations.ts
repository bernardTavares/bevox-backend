/**
 * A partner's own organizations, through its key: create, list, read,
 * suspend and reactivate. The rules are the lifecycle's
 * (`modules/organizations/lifecycle.ts`), with the partner as the author:
 *
 *  - a creation is always for the calling partner, repeatable by its
 *    `external_id`, and refused past the partner's ceiling;
 *  - a status change refuses what the partner may not do
 *    (`ORGANIZATION_STATUS_FORBIDDEN`: no disabling, no reactivating what
 *    staff suspended) and answers "not found" for an organization that is not
 *    the partner's own.
 *
 * Reads see every organization of the partner but the deleted ones, disabled
 * ones included; anything else is the same "not found". The answers carry
 * the creation and last change times, so each change reads the organization
 * again once it has committed.
 */
import { getDb } from "@/db/client.js";
import {
  changeOrganizationStatus,
  createOrganization,
  type OrganizationAuthor,
} from "@/modules/organizations/lifecycle.js";
import {
  listPartnerOrganizationsPage,
  readPartnerOrganization,
  type TimedOrganizationRow,
} from "@/modules/organizations/repository.js";
import { errors } from "@/shared/errors.js";

import type {
  PartnerOrganizationCreateRequest,
  PartnerOrganizationListQuery,
} from "./organizations.schemas.js";

/** The partner as it reaches these functions: `req.partner`. */
export interface PartnerCaller {
  id: string;
  credential_prefix: string;
}

/** The partner as the author of an organization's change. */
export function partnerAuthor(partner: PartnerCaller): OrganizationAuthor {
  return { kind: "partner", partnerId: partner.id, credentialPrefix: partner.credential_prefix };
}

/** One of the partner's organizations, disabled included; "not found" otherwise. */
export async function getOwnOrganization(
  partnerId: string,
  organizationId: string,
): Promise<TimedOrganizationRow> {
  const row = await readPartnerOrganization(getDb(), partnerId, organizationId);
  if (!row) throw errors.notFound("Organization", organizationId);
  return row;
}

/**
 * Creates an organization for the partner, or returns the one it already has
 * with this `external_id` (`created: false`, unchanged, and nobody invited).
 * The owner given is invited on a creation only.
 */
export async function createOwnOrganization(
  partner: PartnerCaller,
  body: PartnerOrganizationCreateRequest,
): Promise<{ organization: TimedOrganizationRow; created: boolean }> {
  const { organization, created } = await createOrganization(
    {
      name: body.name,
      niche: body.niche,
      timezone: body.timezone,
      currency: body.currency,
      locale: body.locale,
      businessName: body.business_name,
      legalName: body.legal_name,
      partnerId: partner.id,
      externalId: body.external_id,
      ...(body.owner !== undefined ? { owner: body.owner } : {}),
    },
    partnerAuthor(partner),
  );
  return { organization: await getOwnOrganization(partner.id, organization.id), created };
}

/** A page of the partner's organizations that are not deleted, newest first. */
export async function listOwnOrganizations(
  partnerId: string,
  filters: PartnerOrganizationListQuery,
  page: number,
  perPage: number,
): Promise<{ rows: TimedOrganizationRow[]; total: number }> {
  return listPartnerOrganizationsPage(
    getDb(),
    partnerId,
    { status: filters.status, externalId: filters.external_id },
    { limit: perPage, offset: (page - 1) * perPage },
  );
}

/** Suspends (`suspended`) or reactivates (`active`) one of the partner's organizations. */
export async function changeOwnOrganizationStatus(
  partner: PartnerCaller,
  organizationId: string,
  target: "suspended" | "active",
  reason: string,
): Promise<TimedOrganizationRow> {
  await changeOrganizationStatus(organizationId, target, reason, partnerAuthor(partner));
  return getOwnOrganization(partner.id, organizationId);
}
