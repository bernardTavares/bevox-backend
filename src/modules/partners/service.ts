/**
 * Service — managing integration partners: create and rename a partner, set
 * how many organizations it may create, issue and revoke its keys, register
 * the origins its pages open embedded screens from, link organizations to it,
 * disable and enable it, and describe it. Called by the partners command line
 * (`scripts/partners.ts`) and by the staff.
 *
 * A partner is referred to by its id (UUID) or its public id (`ptn_...`).
 * Each function returns plain data and throws `AppError` for a refusal.
 *
 * Every change takes its author and an optional reason, and writes its record
 * in the partner's history (`changes.ts`) in the same transaction. A request
 * that changes nothing (the status, name or ceiling it already has, a key
 * already revoked, a link already in place) records nothing.
 *
 * A partner key leaves this module once, in the return of `issueCredential`.
 * The tables keep its prefix and its SHA-256, and the history its prefix and
 * label; nothing else here returns, stores or puts in an error message the
 * key or its hash.
 */

import { getDb } from "@/db/client.js";
import { writeOrganizationAudit } from "@/modules/organizations/audit.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  changeReason,
  credentialChangeFields,
  type PartnerChangeAuthor,
  recordPartnerChange,
  toOrganizationAuthor,
} from "./changes.js";
import {
  issuePartnerKey,
  newPublicId,
  normalizeOrigin,
  PARTNER_KEY_PREFIX_FORMAT,
} from "./keys.js";
import {
  countLivePartnerOrganizations,
  deleteOrigin,
  findPartnerByRef,
  findPartnerOrganizationByExternalId,
  getPartnerById,
  insertCredential,
  insertOrigin,
  insertPartner,
  listCredentials,
  listOrigins,
  listPartnerOrganizations,
  lockCredentialByPrefix,
  lockOrganizationLink,
  type PartnerDbOrTx,
  type PartnerOrganizationRow,
  type PartnerRow,
  type PartnerStatus,
  revokeCredentialByPrefix,
  updateOrganizationLink,
  updatePartnerLimit,
  updatePartnerName,
  updatePartnerStatus,
} from "./repository.js";

export {
  listPartnerChanges,
  PARTNER_CHANGE_ACTIONS,
  type PartnerChangeAction,
  type PartnerChangeAuthor,
  type PartnerChangeView,
} from "./changes.js";
export { findActiveCredentialByPrefix } from "./repository.js";
export type { PartnerCredentialLookupRow, PartnerRow, PartnerStatus } from "./repository.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 200;
const LABEL_MAX = 200;
const EXTERNAL_ID_MAX = 200;
// A fresh prefix colliding with a stored one is astronomically unlikely; a
// few attempts make it a non-event rather than an error.
const ISSUE_ATTEMPTS = 3;
// The unique index of the partner's identifier for its organizations.
const EXTERNAL_ID_INDEX = "organizations_partner_external_uniq";

/** The highest ceiling of organizations a partner may be given. */
export const PARTNER_MAX_ORGANIZATIONS_LIMIT = 100_000;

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
  /** The partner, its ceiling (`max_organizations`) included. */
  partner: PartnerRow;
  origins: PartnerOriginView[];
  organizations: PartnerOrganizationRow[];
  /** How many of its organizations are not deleted: the count its ceiling applies to. */
  organization_count: number;
  credentials: PartnerCredentialView[];
}

export interface OrganizationLink {
  organization_id: string;
  partner_id: string | null;
  /** The partner's identifier for the organization. */
  external_id: string | null;
}

/** Finds a partner by id or public id, or throws not found. */
async function resolvePartner(
  db: PartnerDbOrTx,
  ref: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PartnerRow> {
  const partner = await findPartnerByRef(db, ref, opts);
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

function checkName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > NAME_MAX) {
    throw errors.invalidInput(`partner name must be 1 to ${NAME_MAX} characters`);
  }
  return trimmed;
}

/** The partner's identifier for an organization: trimmed, 1 to 200 characters; null when not given. */
function checkExternalId(externalId: string | undefined): string | null {
  if (externalId === undefined) return null;
  const trimmed = typeof externalId === "string" ? externalId.trim() : "";
  if (trimmed.length < 1 || trimmed.length > EXTERNAL_ID_MAX) {
    throw errors.invalidInput(`external id must be 1 to ${EXTERNAL_ID_MAX} characters`, {
      field: "externalId",
    });
  }
  return trimmed;
}

function externalIdConflict() {
  return errors.conflict("the partner already has an organization with this external id", {
    field: "externalId",
  });
}

/**
 * Whether the error is the unique index of the partner's identifier refusing
 * a second organization: the last guard when two links race. The pg error
 * may come wrapped by Drizzle, with its code on `cause`.
 */
function isExternalIdUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; cause?: unknown };
  const target = (e.code !== undefined ? e : (e.cause ?? e)) as {
    code?: unknown;
    constraint?: unknown;
  };
  return target.code === "23505" && target.constraint === EXTERNAL_ID_INDEX;
}

/** The partner of this reference (its id or public id), or not found. */
export async function getPartner(partnerRef: string): Promise<PartnerRow> {
  return resolvePartner(getDb(), partnerRef);
}

/**
 * Creates an active partner with a new public id and the table's ceiling, and
 * records `created`. The name is trimmed, 1 to 200 characters.
 */
export async function createPartner(
  name: string,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerRow> {
  const trimmed = checkName(name);
  return getDb().transaction(async (tx) => {
    for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
      const row = await insertPartner(tx, { id: uuidv7(), publicId: newPublicId(), name: trimmed });
      if (!row) continue;
      await recordPartnerChange(tx, {
        partnerId: row.id,
        action: "created",
        author,
        reason,
        after: {
          name: row.name,
          public_id: row.public_id,
          max_organizations: row.max_organizations,
        },
      });
      return row;
    }
    throw errors.internal("could not allocate a partner public id");
  });
}

/** Renames the partner and records `renamed`. The same name changes nothing. */
export async function renamePartner(
  partnerRef: string,
  name: string,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerRow> {
  const trimmed = checkName(name);
  return getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef, { forUpdate: true });
    if (partner.name === trimmed) return partner;
    const row = await updatePartnerName(tx, partner.id, trimmed);
    if (!row) throw errors.notFound("partner", partnerRef);
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: "renamed",
      author,
      reason,
      before: { name: partner.name },
      after: { name: row.name },
    });
    return row;
  });
}

/**
 * Sets how many organizations the partner may create with its key (an
 * integer from 0 to 100000) and records `limit_changed`. Organizations it
 * already has are kept when the ceiling goes below their count. The same
 * ceiling changes nothing.
 */
export async function setPartnerLimit(
  partnerRef: string,
  maxOrganizations: number,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerRow> {
  if (
    !Number.isInteger(maxOrganizations) ||
    maxOrganizations < 0 ||
    maxOrganizations > PARTNER_MAX_ORGANIZATIONS_LIMIT
  ) {
    throw errors.invalidInput(
      `partner organization limit must be an integer from 0 to ${PARTNER_MAX_ORGANIZATIONS_LIMIT}`,
      { field: "maxOrganizations" },
    );
  }
  return getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef, { forUpdate: true });
    if (partner.max_organizations === maxOrganizations) return partner;
    const row = await updatePartnerLimit(tx, partner.id, maxOrganizations);
    if (!row) throw errors.notFound("partner", partnerRef);
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: "limit_changed",
      author,
      reason,
      before: { max_organizations: partner.max_organizations },
      after: { max_organizations: row.max_organizations },
    });
    return row;
  });
}

/**
 * Issues a key for the partner and records `key_issued` with the key's prefix
 * and label. The key is returned here and only here: the table keeps its
 * prefix and its SHA-256. A disabled partner may be given a key; it works
 * once the partner is enabled.
 */
export async function issueCredential(
  partnerRef: string,
  label: string | null | undefined,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<IssuedCredential> {
  let storedLabel: string | null = null;
  if (label !== undefined && label !== null) {
    storedLabel = label.trim();
    if (storedLabel.length < 1 || storedLabel.length > LABEL_MAX) {
      throw errors.invalidInput(`key label must be 1 to ${LABEL_MAX} characters`);
    }
  }
  return getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef);
    for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
      const issued = issuePartnerKey();
      const row = await insertCredential(tx, {
        id: uuidv7(),
        partnerId: partner.id,
        prefix: issued.prefix,
        hash: issued.hash,
        label: storedLabel,
      });
      if (!row) continue;
      await recordPartnerChange(tx, {
        partnerId: partner.id,
        action: "key_issued",
        author,
        reason,
        after: credentialChangeFields({ prefix: row.key_prefix, label: row.label }),
      });
      return { key: issued.key, prefix: row.key_prefix, credential_id: row.id };
    }
    throw errors.internal("could not allocate a key prefix");
  });
}

/**
 * Revokes the key of this prefix and records `key_revoked` with its prefix
 * and label. Revoking twice is not an error, and records nothing.
 */
export async function revokeCredential(
  prefix: string,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerCredentialView> {
  if (typeof prefix !== "string" || !PARTNER_KEY_PREFIX_FORMAT.test(prefix)) {
    throw errors.notFound("credential");
  }
  return getDb().transaction(async (tx) => {
    const current = await lockCredentialByPrefix(tx, prefix);
    if (!current) throw errors.notFound("credential", prefix);
    if (current.revoked_at !== null) return toCredentialView(current);
    const row = await revokeCredentialByPrefix(tx, prefix);
    if (!row) throw errors.notFound("credential", prefix);
    await recordPartnerChange(tx, {
      partnerId: current.partner_id,
      action: "key_revoked",
      author,
      reason,
      after: credentialChangeFields({ prefix: row.key_prefix, label: row.label }),
    });
    return toCredentialView(row);
  });
}

/** Registers an origin for the partner, normalized, and records `origin_added`. A duplicate is a conflict. */
export async function addOrigin(
  partnerRef: string,
  origin: string,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerOriginView> {
  const normalized = checkOrigin(origin);
  return getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef);
    const row = await insertOrigin(tx, { id: uuidv7(), partnerId: partner.id, origin: normalized });
    if (!row) throw errors.conflict("the partner already has this origin", { origin: normalized });
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: "origin_added",
      author,
      reason,
      after: { origin: row.origin },
    });
    return { origin: row.origin, created_at: row.created_at };
  });
}

/**
 * Removes an origin of the partner and records `origin_removed`. An origin
 * the partner does not have is not found.
 */
export async function removeOrigin(
  partnerRef: string,
  origin: string,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<void> {
  const normalized = checkOrigin(origin);
  await getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef);
    const removed = await deleteOrigin(tx, partner.id, normalized);
    if (!removed) throw errors.notFound("origin", normalized);
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: "origin_removed",
      author,
      reason,
      before: { origin: normalized },
    });
  });
}

/**
 * Links the organization to the partner, optionally with the partner's
 * identifier for it (`externalId`: trimmed, 1 to 200 characters, unique per
 * partner), and records `organization_linked` in the partner's history and
 * `organization.partner_linked` in the organization's trail.
 *
 * - An organization linked to another partner is a conflict; so is an
 *   external id the partner already gives another organization.
 * - Linking again to the same partner is not an error. Without an external
 *   id it keeps the one the organization has; with the same one, or none,
 *   nothing changes and nothing is recorded.
 * - An organization that had no partner takes the external id given, or
 *   none: an identifier only means something to its partner.
 */
export async function linkOrganization(
  partnerRef: string,
  organizationId: string,
  author: PartnerChangeAuthor,
  options: { externalId?: string; reason?: string } = {},
): Promise<OrganizationLink> {
  checkOrganizationId(organizationId);
  const externalId = checkExternalId(options.externalId);
  try {
    return await getDb().transaction(async (tx) => {
      const partner = await resolvePartner(tx, partnerRef);
      const org = await lockOrganizationLink(tx, organizationId);
      if (!org) throw errors.notFound("organization", organizationId);
      if (org.partner_id !== null && org.partner_id !== partner.id) {
        throw errors.conflict("the organization is linked to another partner", {
          organization_id: organizationId,
        });
      }
      const relink = org.partner_id === partner.id;
      const nextExternalId = externalId ?? (relink ? org.external_id : null);
      const link = {
        organization_id: organizationId,
        partner_id: partner.id,
        external_id: nextExternalId,
      };
      if (relink && nextExternalId === org.external_id) return link;

      if (nextExternalId !== null) {
        const holder = await findPartnerOrganizationByExternalId(tx, partner.id, nextExternalId);
        if (holder !== null && holder !== organizationId) throw externalIdConflict();
      }
      await updateOrganizationLink(tx, organizationId, partner.id, nextExternalId);
      await recordPartnerChange(tx, {
        partnerId: partner.id,
        action: "organization_linked",
        author,
        reason: options.reason,
        before: relink ? { organization_id: organizationId, external_id: org.external_id } : null,
        after: { organization_id: organizationId, external_id: nextExternalId },
      });
      await writeOrganizationAudit(
        tx,
        {
          organizationId,
          action: "organization.partner_linked",
          reason: changeReason(options.reason),
          before: { partner_id: org.partner_id, external_id: org.external_id },
          after: {
            partner_id: partner.id,
            partner_public_id: partner.public_id,
            external_id: nextExternalId,
          },
        },
        toOrganizationAuthor(author),
      );
      return link;
    });
  } catch (err) {
    if (isExternalIdUniqueViolation(err)) throw externalIdConflict();
    throw err;
  }
}

/**
 * Clears the organization's partner and the partner's identifier for it, and
 * records `organization_unlinked` in that partner's history and
 * `organization.partner_unlinked` in the organization's trail, with the
 * external id it had. An organization with no partner is not an error, and
 * records nothing.
 *
 * With `options.partnerId`, the organization must be linked to that partner,
 * checked on the locked row: otherwise it is not found (the staff routes,
 * where the partner is in the path).
 */
export async function unlinkOrganization(
  organizationId: string,
  author: PartnerChangeAuthor,
  reason?: string,
  options: { partnerId?: string } = {},
): Promise<OrganizationLink> {
  checkOrganizationId(organizationId);
  return getDb().transaction(async (tx) => {
    const org = await lockOrganizationLink(tx, organizationId);
    if (!org) throw errors.notFound("organization", organizationId);
    if (options.partnerId !== undefined && org.partner_id !== options.partnerId) {
      throw errors.notFound("organization", organizationId);
    }
    if (org.partner_id === null) {
      return { organization_id: organizationId, partner_id: null, external_id: org.external_id };
    }
    const partner = await getPartnerById(tx, org.partner_id);
    if (!partner) throw errors.internal("partners: the organization's partner is missing");

    await updateOrganizationLink(tx, organizationId, null, null);
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: "organization_unlinked",
      author,
      reason,
      before: { organization_id: organizationId, external_id: org.external_id },
    });
    await writeOrganizationAudit(
      tx,
      {
        organizationId,
        action: "organization.partner_unlinked",
        reason: changeReason(reason),
        before: {
          partner_id: partner.id,
          partner_public_id: partner.public_id,
          external_id: org.external_id,
        },
        after: { partner_id: null, external_id: null },
      },
      toOrganizationAuthor(author),
    );
    return { organization_id: organizationId, partner_id: null, external_id: null };
  });
}

/**
 * Sets the partner `active` or `disabled` and records `enabled` or
 * `disabled`. The status it already has changes nothing and records nothing.
 */
export async function setPartnerStatus(
  partnerRef: string,
  status: PartnerStatus,
  author: PartnerChangeAuthor,
  reason?: string,
): Promise<PartnerRow> {
  if (!PARTNER_STATUSES.includes(status)) {
    throw errors.invalidInput("partner status must be active or disabled");
  }
  return getDb().transaction(async (tx) => {
    const partner = await resolvePartner(tx, partnerRef, { forUpdate: true });
    if (partner.status === status) return partner;
    const row = await updatePartnerStatus(tx, partner.id, status);
    if (!row) throw errors.notFound("partner", partnerRef);
    await recordPartnerChange(tx, {
      partnerId: partner.id,
      action: status === "disabled" ? "disabled" : "enabled",
      author,
      reason,
      before: { status: partner.status },
      after: { status: row.status },
    });
    return row;
  });
}

/**
 * The partner (its ceiling included), its origins, its organizations and how
 * many of them count toward the ceiling, and its credentials (prefix, label
 * and dates). No key and no hash.
 */
export async function describePartner(partnerRef: string): Promise<PartnerDescription> {
  const db = getDb();
  const partner = await resolvePartner(db, partnerRef);
  const [origins, organizations, organizationCount, credentials] = await Promise.all([
    listOrigins(db, partner.id),
    listPartnerOrganizations(db, partner.id),
    countLivePartnerOrganizations(db, partner.id),
    listCredentials(db, partner.id),
  ]);
  return {
    partner,
    origins: origins.map((o) => ({ origin: o.origin, created_at: o.created_at })),
    organizations: organizations.map((o) => ({ id: o.id, name: o.name })),
    organization_count: organizationCount,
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
