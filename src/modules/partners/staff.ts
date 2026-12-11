/**
 * Partners through the staff routes: list, read, describe and read the
 * history of a partner, and every change the partners service makes
 * (`service.ts`), with the staff member as the author and its reason.
 *
 * The routes name a partner by its id, and a credential, an origin or an
 * organization by theirs. The service takes a key's prefix and an origin's
 * text: each id is resolved here, scoped to the partner, before the service
 * is called, so a credential or an origin of another partner is "not found".
 * Unlinking checks the partner on the locked row (`unlinkOrganization` with
 * `partnerId`).
 *
 * The key leaves here once, in the return of `issueStaffCredential`. Nothing
 * else here returns a key or a hash: the repository's reads have none.
 */
import { getDb } from "@/db/client.js";
import { getStaffOrganization, type StaffAuthor } from "@/modules/organizations/staff.js";
import type { StaffOrganizationRow } from "@/modules/organizations/repository.js";
import { errors } from "@/shared/errors.js";

import {
  countLivePartnerOrganizations,
  findPartnerCredentialById,
  findPartnerOriginById,
  findPartnerOriginByValue,
  getPartnerById,
  listCredentials,
  listOrigins,
  listPartnerChangeRows,
  listPartnerOrganizationSummaries,
  listStaffPartnersPage,
  type PartnerChangeRow,
  type PartnerCredentialSummaryRow,
  type PartnerOriginRow,
  type PartnerRow,
  type StaffPartnerDetailRow,
  type StaffPartnerRow,
} from "./repository.js";
import {
  addOrigin,
  createPartner,
  issueCredential,
  linkOrganization,
  removeOrigin,
  renamePartner,
  revokeCredential,
  setPartnerLimit,
  setPartnerStatus,
  unlinkOrganization,
} from "./service.js";
import type { StaffPartnerListQuery } from "./staff.schemas.js";

/** The partner with this id, or not found. */
async function requirePartner(partnerId: string): Promise<PartnerRow> {
  const partner = await getPartnerById(getDb(), partnerId);
  if (!partner) throw errors.notFound("partner", partnerId);
  return partner;
}

async function withCount(partner: PartnerRow): Promise<StaffPartnerRow> {
  return {
    ...partner,
    organization_count: await countLivePartnerOrganizations(getDb(), partner.id),
  };
}

/** A page of the partners, newest first, each with its count of organizations. */
export async function listStaffPartners(
  filters: StaffPartnerListQuery,
  page: number,
  perPage: number,
): Promise<{ rows: StaffPartnerRow[]; total: number }> {
  return listStaffPartnersPage(
    getDb(),
    { status: filters.status, nameContains: filters.q },
    { limit: perPage, offset: (page - 1) * perPage },
  );
}

/** The partner with its credentials (no hash), origins and organizations that are not deleted. */
export async function describeStaffPartner(partnerId: string): Promise<StaffPartnerDetailRow> {
  const partner = await withCount(await requirePartner(partnerId));
  const db = getDb();
  const [credentials, origins, organizations] = await Promise.all([
    listCredentials(db, partner.id),
    listOrigins(db, partner.id),
    listPartnerOrganizationSummaries(db, partner.id),
  ]);
  return { ...partner, credentials, origins, organizations };
}

/** A page of the partner's history, newest first, with the staff accounts' names. */
export async function listStaffPartnerChanges(
  partnerId: string,
  page: number,
  perPage: number,
): Promise<{ rows: PartnerChangeRow[]; total: number }> {
  const partner = await requirePartner(partnerId);
  return listPartnerChangeRows(getDb(), partner.id, {
    limit: perPage,
    offset: (page - 1) * perPage,
  });
}

export async function createStaffPartner(
  name: string,
  author: StaffAuthor,
  reason: string,
): Promise<StaffPartnerRow> {
  return withCount(await createPartner(name, author, reason));
}

/**
 * Renames the partner and sets its ceiling, each when given: two changes,
 * each recorded in the history with the same reason.
 */
export async function updateStaffPartner(
  partnerId: string,
  changes: { name?: string; max_organizations?: number },
  author: StaffAuthor,
  reason: string,
): Promise<StaffPartnerRow> {
  let partner = await requirePartner(partnerId);
  if (changes.name !== undefined) {
    partner = await renamePartner(partnerId, changes.name, author, reason);
  }
  if (changes.max_organizations !== undefined) {
    partner = await setPartnerLimit(partnerId, changes.max_organizations, author, reason);
  }
  return withCount(partner);
}

export async function setStaffPartnerStatus(
  partnerId: string,
  status: "active" | "disabled",
  author: StaffAuthor,
  reason: string,
): Promise<StaffPartnerRow> {
  return withCount(await setPartnerStatus(partnerId, status, author, reason));
}

/** Issues a key. The answer of the route is the only place the key goes. */
export async function issueStaffCredential(
  partnerId: string,
  label: string | undefined,
  author: StaffAuthor,
  reason: string,
): Promise<{ key: string; prefix: string; credential_id: string; label: string | null }> {
  await requirePartner(partnerId);
  const issued = await issueCredential(partnerId, label, author, reason);
  return { ...issued, label: label ?? null };
}

/** Revokes the partner's credential with this id; another partner's is not found. */
export async function revokeStaffCredential(
  partnerId: string,
  credentialId: string,
  author: StaffAuthor,
  reason: string,
): Promise<PartnerCredentialSummaryRow> {
  await requirePartner(partnerId);
  const credential = await findPartnerCredentialById(getDb(), partnerId, credentialId);
  if (!credential) throw errors.notFound("credential", credentialId);
  await revokeCredential(credential.key_prefix, author, reason);
  const revoked = await findPartnerCredentialById(getDb(), partnerId, credentialId);
  if (!revoked) throw errors.notFound("credential", credentialId);
  return revoked;
}

/** Registers an origin; a duplicate is a conflict (the service's). */
export async function addStaffOrigin(
  partnerId: string,
  origin: string,
  author: StaffAuthor,
  reason: string,
): Promise<PartnerOriginRow> {
  await requirePartner(partnerId);
  const added = await addOrigin(partnerId, origin, author, reason);
  const row = await findPartnerOriginByValue(getDb(), partnerId, added.origin);
  if (!row) throw errors.notFound("origin", added.origin);
  return row;
}

/** Removes the partner's origin with this id, and returns it; another partner's is not found. */
export async function removeStaffOrigin(
  partnerId: string,
  originId: string,
  author: StaffAuthor,
  reason: string,
): Promise<PartnerOriginRow> {
  await requirePartner(partnerId);
  const origin = await findPartnerOriginById(getDb(), partnerId, originId);
  if (!origin) throw errors.notFound("origin", originId);
  await removeOrigin(partnerId, origin.origin, author, reason);
  return origin;
}

/**
 * Links the organization to the partner, optionally with the partner's
 * identifier for it. One linked to another partner is a conflict (the
 * service's); a deleted one is not found.
 */
export async function linkStaffOrganization(
  partnerId: string,
  organizationId: string,
  externalId: string | undefined,
  author: StaffAuthor,
  reason: string,
): Promise<StaffOrganizationRow> {
  await requirePartner(partnerId);
  await getStaffOrganization(organizationId);
  await linkOrganization(partnerId, organizationId, author, { externalId, reason });
  return getStaffOrganization(organizationId);
}

/** Unlinks the organization from the partner; one not linked to that partner is not found. */
export async function unlinkStaffOrganization(
  partnerId: string,
  organizationId: string,
  author: StaffAuthor,
  reason: string,
): Promise<StaffOrganizationRow> {
  await requirePartner(partnerId);
  await getStaffOrganization(organizationId);
  await unlinkOrganization(organizationId, author, reason, { partnerId });
  return getStaffOrganization(organizationId);
}
