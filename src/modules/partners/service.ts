/**
 * Service — managing integration partners: create a partner, issue and revoke
 * its keys, register the origins its pages open embedded screens from, link
 * organizations to it, disable and enable it, and describe it. Called by the
 * partners command line (`scripts/partners.ts`).
 *
 * A partner is referred to by its id (UUID) or its public id (`ptn_...`).
 * Each function returns plain data and throws `AppError` for a refusal.
 *
 * A partner key leaves this module once, in the return of `issueCredential`.
 * The tables keep its prefix and its SHA-256; nothing else here returns,
 * stores or puts in an error message the key or its hash.
 */

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  issuePartnerKey,
  newPublicId,
  normalizeOrigin,
  PARTNER_KEY_PREFIX_FORMAT,
  PARTNER_PUBLIC_ID_FORMAT,
} from "./keys.js";
import {
  clearOrganizationPartner,
  deleteOrigin,
  getOrganizationPartner,
  getPartnerById,
  getPartnerByPublicId,
  insertCredential,
  insertOrigin,
  insertPartner,
  listCredentials,
  listOrigins,
  listPartnerOrganizations,
  type PartnerDbOrTx,
  type PartnerOrganizationRow,
  type PartnerRow,
  type PartnerStatus,
  revokeCredentialByPrefix,
  setOrganizationPartner,
  updatePartnerStatus,
} from "./repository.js";

export { findActiveCredentialByPrefix } from "./repository.js";
export type { PartnerCredentialLookupRow, PartnerRow, PartnerStatus } from "./repository.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 200;
const LABEL_MAX = 200;
// A fresh prefix colliding with a stored one is astronomically unlikely; a
// few attempts make it a non-event rather than an error.
const ISSUE_ATTEMPTS = 3;

export const PARTNER_STATUSES: readonly PartnerStatus[] = ["active", "disabled"];

export interface IssuedCredential {
  /** The whole key. Returned only here; never stored. */
  key: string;
  prefix: string;
  credential_id: string;
}

export interface PartnerCredentialView {
  prefix: string;
  label: string | null;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export interface PartnerOriginView {
  origin: string;
  created_at: Date;
}

export interface PartnerDescription {
  partner: PartnerRow;
  origins: PartnerOriginView[];
  organizations: PartnerOrganizationRow[];
  credentials: PartnerCredentialView[];
}

export interface OrganizationLink {
  organization_id: string;
  partner_id: string | null;
}

/** Finds a partner by id or public id, or throws not found. */
async function resolvePartner(db: PartnerDbOrTx, ref: string): Promise<PartnerRow> {
  let partner: PartnerRow | null = null;
  if (typeof ref === "string" && UUID.test(ref)) partner = await getPartnerById(db, ref);
  else if (typeof ref === "string" && PARTNER_PUBLIC_ID_FORMAT.test(ref)) {
    partner = await getPartnerByPublicId(db, ref);
  }
  if (!partner) throw errors.notFound("partner", typeof ref === "string" ? ref : undefined);
  return partner;
}

function checkOrganizationId(organizationId: string): void {
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) {
    throw errors.invalidInput("organization id must be a UUID");
  }
}

function checkOrigin(origin: string): string {
  const normalized = normalizeOrigin(origin);
  if (!normalized) {
    throw errors.invalidInput(
      "origin must be scheme://host[:port] without a path, query or credentials; http only for localhost",
    );
  }
  return normalized;
}

/** Creates an active partner with a new public id. The name is trimmed, 1 to 200 characters. */
export async function createPartner(name: string): Promise<PartnerRow> {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > NAME_MAX) {
    throw errors.invalidInput(`partner name must be 1 to ${NAME_MAX} characters`);
  }
  const db = getDb();
  for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
    const row = await insertPartner(db, { id: uuidv7(), publicId: newPublicId(), name: trimmed });
    if (row) return row;
  }
  throw errors.internal("could not allocate a partner public id");
}

/**
 * Issues a key for the partner. The key is returned here and only here: the
 * table keeps its prefix and its SHA-256. A disabled partner may be given a
 * key; it works once the partner is enabled.
 */
export async function issueCredential(
  partnerRef: string,
  label?: string | null,
): Promise<IssuedCredential> {
  let storedLabel: string | null = null;
  if (label !== undefined && label !== null) {
    storedLabel = label.trim();
    if (storedLabel.length < 1 || storedLabel.length > LABEL_MAX) {
      throw errors.invalidInput(`key label must be 1 to ${LABEL_MAX} characters`);
    }
  }
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
    const issued = issuePartnerKey();
    const row = await insertCredential(db, {
      id: uuidv7(),
      partnerId: partner.id,
      prefix: issued.prefix,
      hash: issued.hash,
      label: storedLabel,
    });
    if (row) return { key: issued.key, prefix: row.key_prefix, credential_id: row.id };
  }
  throw errors.internal("could not allocate a key prefix");
}

/** Revokes the key of this prefix. Revoking twice is not an error. */
export async function revokeCredential(prefix: string): Promise<PartnerCredentialView> {
  if (typeof prefix !== "string" || !PARTNER_KEY_PREFIX_FORMAT.test(prefix)) {
    throw errors.notFound("credential");
  }
  const row = await revokeCredentialByPrefix(getDb(), prefix);
  if (!row) throw errors.notFound("credential", prefix);
  return toCredentialView(row);
}

/** Registers an origin for the partner, normalized. A duplicate is a conflict. */
export async function addOrigin(partnerRef: string, origin: string): Promise<PartnerOriginView> {
  const normalized = checkOrigin(origin);
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  const row = await insertOrigin(db, { id: uuidv7(), partnerId: partner.id, origin: normalized });
  if (!row) throw errors.conflict("the partner already has this origin", { origin: normalized });
  return { origin: row.origin, created_at: row.created_at };
}

/** Removes an origin of the partner. An origin the partner does not have is not found. */
export async function removeOrigin(partnerRef: string, origin: string): Promise<void> {
  const normalized = checkOrigin(origin);
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  const removed = await deleteOrigin(db, partner.id, normalized);
  if (!removed) throw errors.notFound("origin", normalized);
}

/**
 * Links the organization to the partner. Linking again to the same partner is
 * not an error; an organization linked to another partner is a conflict.
 */
export async function linkOrganization(
  partnerRef: string,
  organizationId: string,
): Promise<OrganizationLink> {
  checkOrganizationId(organizationId);
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  if (await setOrganizationPartner(db, organizationId, partner.id)) {
    return { organization_id: organizationId, partner_id: partner.id };
  }
  const org = await getOrganizationPartner(db, organizationId);
  if (!org) throw errors.notFound("organization", organizationId);
  throw errors.conflict("the organization is linked to another partner", {
    organization_id: organizationId,
  });
}

/** Clears the organization's partner. An organization with no partner is not an error. */
export async function unlinkOrganization(organizationId: string): Promise<OrganizationLink> {
  checkOrganizationId(organizationId);
  if (!(await clearOrganizationPartner(getDb(), organizationId))) {
    throw errors.notFound("organization", organizationId);
  }
  return { organization_id: organizationId, partner_id: null };
}

/** Sets the partner `active` or `disabled`. */
export async function setPartnerStatus(
  partnerRef: string,
  status: PartnerStatus,
): Promise<PartnerRow> {
  if (!PARTNER_STATUSES.includes(status)) {
    throw errors.invalidInput("partner status must be active or disabled");
  }
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  const row = await updatePartnerStatus(db, partner.id, status);
  if (!row) throw errors.notFound("partner", partnerRef);
  return row;
}

/**
 * The partner, its origins, its organizations and its credentials (prefix,
 * label and dates). No key and no hash.
 */
export async function describePartner(partnerRef: string): Promise<PartnerDescription> {
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  const [origins, organizations, credentials] = await Promise.all([
    listOrigins(db, partner.id),
    listPartnerOrganizations(db, partner.id),
    listCredentials(db, partner.id),
  ]);
  return {
    partner,
    origins: origins.map((o) => ({ origin: o.origin, created_at: o.created_at })),
    organizations: organizations.map((o) => ({ id: o.id, name: o.name })),
    credentials: credentials.map(toCredentialView),
  };
}

function toCredentialView(row: {
  key_prefix: string;
  label: string | null;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}): PartnerCredentialView {
  return {
    prefix: row.key_prefix,
    label: row.label,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  };
}
