/**
 * Repository — partners module (tables `partners`, `partner_credentials`,
 * `partner_origins`, `partner_changes`, and `organizations.partner_id` and
 * `organizations.external_id`). Parameterized SQL with
 * explicit columns; every function takes the database or a transaction handle
 * first. No static `@db` import (flat-dist alias gate, R3).
 *
 * A partner key never reaches this file: credentials are written and read by
 * their prefix and the SHA-256 of the key. Only `findActiveCredentialByPrefix`
 * returns the hash, for the key check; no other read returns it.
 */

import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

import { PARTNER_PUBLIC_ID_FORMAT } from "./keys.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type PartnerDbOrTx = Db | Tx;

export type PartnerStatus = "active" | "disabled";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PartnerRow {
  id: string;
  public_id: string;
  name: string;
  status: PartnerStatus;
  /** How many organizations the partner may create with its key. */
  max_organizations: number;
  created_at: Date;
  updated_at: Date;
}

const PARTNER_COLUMNS = sql`id, public_id, name, status, max_organizations, created_at, updated_at`;

/** A credential as people see it: no hash. */
export interface PartnerCredentialSummaryRow {
  id: string;
  key_prefix: string;
  label: string | null;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

const CREDENTIAL_SUMMARY_COLUMNS = sql`id, key_prefix, label, created_at, last_used_at, revoked_at`;

/** What the key check needs: the credential and its partner. */
export interface PartnerCredentialLookupRow {
  credential_id: string;
  key_hash: string;
  revoked_at: Date | null;
  partner_id: string;
  partner_public_id: string;
  partner_status: PartnerStatus;
}

export interface PartnerOriginRow {
  id: string;
  origin: string;
  created_at: Date;
}

export interface PartnerOrganizationRow {
  id: string;
  name: string;
}

/** A partner as the staff lists it: with how many of its organizations are not deleted. */
export interface StaffPartnerRow extends PartnerRow {
  organization_count: number;
}

/** One of the partner's organizations, in the partner's detail. */
export interface PartnerOrganizationSummaryRow {
  id: string;
  name: string;
  status: string;
  external_id: string | null;
}

/** The partner's detail for the staff: its credentials (no hash), origins and organizations. */
export interface StaffPartnerDetailRow extends StaffPartnerRow {
  credentials: PartnerCredentialSummaryRow[];
  origins: PartnerOriginRow[];
  organizations: PartnerOrganizationSummaryRow[];
}

/** An organization as a link sees it: its partner and the partner's identifier for it. */
export interface OrganizationLinkRow {
  id: string;
  partner_id: string | null;
  external_id: string | null;
}

/** A `partner_changes` row as it is written. */
export interface PartnerChangeInsert {
  partner_id: string;
  action: string;
  actor_type: "staff" | "cli";
  actor_staff_id: string | null;
  reason: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

/** A `partner_changes` row as it is read. */
export interface PartnerChangeRow {
  id: string;
  action: string;
  actor_type: "staff" | "cli";
  actor_staff_id: string | null;
  /** The staff account's full name; null for the command line. */
  actor_name: string | null;
  reason: string | null;
  before_json: unknown;
  after_json: unknown;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

/**
 * A raw query returns a timestamptz column as the driver's text, not as a
 * Date. The rows of this module are converted here, so the types above hold.
 */
function asDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw errors.internal("partners: unexpected timestamp value");
  return date;
}

function asDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : asDate(value);
}

function toPartnerRow(row: unknown): PartnerRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    public_id: String(r["public_id"]),
    name: String(r["name"]),
    status: r["status"] as PartnerStatus,
    max_organizations: Number(r["max_organizations"]),
    created_at: asDate(r["created_at"]),
    updated_at: asDate(r["updated_at"]),
  };
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** A jsonb column comes back parsed; a text one (from a cast) is parsed here. */
function jsonOrNull(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

function toPartnerChangeRow(row: unknown): PartnerChangeRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    action: String(r["action"]),
    actor_type: r["actor_type"] as PartnerChangeRow["actor_type"],
    actor_staff_id: textOrNull(r["actor_staff_id"]),
    actor_name: textOrNull(r["actor_name"]),
    reason: textOrNull(r["reason"]),
    before_json: jsonOrNull(r["before_json"]),
    after_json: jsonOrNull(r["after_json"]),
    created_at: asDate(r["created_at"]),
  };
}

function toOrganizationLinkRow(row: unknown): OrganizationLinkRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    partner_id: textOrNull(r["partner_id"]),
    external_id: textOrNull(r["external_id"]),
  };
}

function toCredentialSummaryRow(row: unknown): PartnerCredentialSummaryRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    key_prefix: String(r["key_prefix"]),
    label: r["label"] === null || r["label"] === undefined ? null : String(r["label"]),
    created_at: asDate(r["created_at"]),
    last_used_at: asDateOrNull(r["last_used_at"]),
    revoked_at: asDateOrNull(r["revoked_at"]),
  };
}

function toOriginRow(row: unknown): PartnerOriginRow | null {
  if (!row) return null;
  const r = row as Raw;
  return { id: String(r["id"]), origin: String(r["origin"]), created_at: asDate(r["created_at"]) };
}

function present<T>(rows: Array<T | null>): T[] {
  return rows.filter((row): row is T => row !== null);
}

// ---------------------------------------------------------------------------
// Partners
// ---------------------------------------------------------------------------

/** Inserts a partner, or returns null when the public id is already taken. */
export async function insertPartner(
  db: PartnerDbOrTx,
  input: { id: string; publicId: string; name: string },
): Promise<PartnerRow | null> {
  const res = await db.execute(
    sql`INSERT INTO partners (id, public_id, name, status)
        VALUES (${input.id}, ${input.publicId}, ${input.name}, 'active')
        ON CONFLICT (public_id) DO NOTHING
        RETURNING ${PARTNER_COLUMNS}`,
  );
  return toPartnerRow(res.rows[0]);
}

export async function getPartnerById(
  db: PartnerDbOrTx,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PartnerRow | null> {
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${PARTNER_COLUMNS} FROM partners WHERE id = ${id}${lock}`,
  );
  return toPartnerRow(res.rows[0]);
}

export async function getPartnerByPublicId(
  db: PartnerDbOrTx,
  publicId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PartnerRow | null> {
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${PARTNER_COLUMNS} FROM partners WHERE public_id = ${publicId}${lock}`,
  );
  return toPartnerRow(res.rows[0]);
}

/**
 * The partner of this reference: its id (UUID) or its public id. Null when
 * there is no such partner or the reference is neither. With `forUpdate`, the
 * row is locked until the caller's transaction ends.
 */
export async function findPartnerByRef(
  db: PartnerDbOrTx,
  ref: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PartnerRow | null> {
  if (typeof ref !== "string") return null;
  if (UUID.test(ref)) return getPartnerById(db, ref, opts);
  if (PARTNER_PUBLIC_ID_FORMAT.test(ref)) return getPartnerByPublicId(db, ref, opts);
  return null;
}

/** Sets the partner's name. Returns the row, or null when there is no such partner. */
export async function updatePartnerName(
  db: PartnerDbOrTx,
  id: string,
  name: string,
): Promise<PartnerRow | null> {
  const res = await db.execute(
    sql`UPDATE partners SET name = ${name}, updated_at = now()
         WHERE id = ${id}
     RETURNING ${PARTNER_COLUMNS}`,
  );
  return toPartnerRow(res.rows[0]);
}

/** Sets how many organizations the partner may create. Null when there is no such partner. */
export async function updatePartnerLimit(
  db: PartnerDbOrTx,
  id: string,
  maxOrganizations: number,
): Promise<PartnerRow | null> {
  const res = await db.execute(
    sql`UPDATE partners SET max_organizations = ${maxOrganizations}, updated_at = now()
         WHERE id = ${id}
     RETURNING ${PARTNER_COLUMNS}`,
  );
  return toPartnerRow(res.rows[0]);
}

/** Sets the partner's status. Returns the row, or null when there is no such partner. */
export async function updatePartnerStatus(
  db: PartnerDbOrTx,
  id: string,
  status: PartnerStatus,
): Promise<PartnerRow | null> {
  const res = await db.execute(
    sql`UPDATE partners
           SET status = ${status},
               updated_at = CASE WHEN status = ${status} THEN updated_at ELSE now() END
         WHERE id = ${id}
     RETURNING ${PARTNER_COLUMNS}`,
  );
  return toPartnerRow(res.rows[0]);
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** Inserts a credential, or returns null when the prefix is already taken. */
export async function insertCredential(
  db: PartnerDbOrTx,
  input: { id: string; partnerId: string; prefix: string; hash: string; label: string | null },
): Promise<PartnerCredentialSummaryRow | null> {
  const res = await db.execute(
    sql`INSERT INTO partner_credentials (id, partner_id, key_prefix, key_hash, label)
        VALUES (${input.id}, ${input.partnerId}, ${input.prefix}, ${input.hash}, ${input.label})
        ON CONFLICT (key_prefix) DO NOTHING
        RETURNING ${CREDENTIAL_SUMMARY_COLUMNS}`,
  );
  return toCredentialSummaryRow(res.rows[0]);
}

/**
 * Marks the credential of this prefix as revoked. A credential already revoked
 * keeps its first revocation time. Returns null when there is no such prefix.
 */
export async function revokeCredentialByPrefix(
  db: PartnerDbOrTx,
  prefix: string,
): Promise<PartnerCredentialSummaryRow | null> {
  const res = await db.execute(
    sql`UPDATE partner_credentials
           SET revoked_at = COALESCE(revoked_at, now())
         WHERE key_prefix = ${prefix}
     RETURNING ${CREDENTIAL_SUMMARY_COLUMNS}`,
  );
  return toCredentialSummaryRow(res.rows[0]);
}

/**
 * The credential of this prefix (no hash) and its partner's id, locked until
 * the caller's transaction ends. Null when there is no such prefix.
 */
export async function lockCredentialByPrefix(
  db: PartnerDbOrTx,
  prefix: string,
): Promise<(PartnerCredentialSummaryRow & { partner_id: string }) | null> {
  const res = await db.execute(
    sql`SELECT ${CREDENTIAL_SUMMARY_COLUMNS}, partner_id
          FROM partner_credentials
         WHERE key_prefix = ${prefix}
           FOR UPDATE`,
  );
  const row = toCredentialSummaryRow(res.rows[0]);
  if (!row) return null;
  return { ...row, partner_id: String((res.rows[0] as Raw)["partner_id"]) };
}

/**
 * The credential of this prefix and its partner, for the key check: the hash
 * to compare, whether the credential is revoked and whether the partner is
 * active. Revoked credentials and disabled partners are returned too, so the
 * caller decides; null when there is no such prefix.
 */
export async function findActiveCredentialByPrefix(
  db: PartnerDbOrTx,
  prefix: string,
): Promise<PartnerCredentialLookupRow | null> {
  const res = await db.execute(
    sql`SELECT c.id AS credential_id, c.key_hash, c.revoked_at,
               p.id AS partner_id, p.public_id AS partner_public_id, p.status AS partner_status
          FROM partner_credentials c
          JOIN partners p ON p.id = c.partner_id
         WHERE c.key_prefix = ${prefix}`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return {
    credential_id: String(row["credential_id"]),
    key_hash: String(row["key_hash"]),
    revoked_at: asDateOrNull(row["revoked_at"]),
    partner_id: String(row["partner_id"]),
    partner_public_id: String(row["partner_public_id"]),
    partner_status: row["partner_status"] as PartnerStatus,
  };
}

/**
 * Records that the credential was just used, at most once a minute: a
 * credential used less than a minute ago is left as it is, so a busy key
 * does not write on every request.
 */
export async function touchCredentialLastUsed(
  db: PartnerDbOrTx,
  credentialId: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE partner_credentials
           SET last_used_at = now()
         WHERE id = ${credentialId}
           AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
  );
}

/** The partner's credentials, oldest first, without their hashes. */
export async function listCredentials(
  db: PartnerDbOrTx,
  partnerId: string,
): Promise<PartnerCredentialSummaryRow[]> {
  const res = await db.execute(
    sql`SELECT ${CREDENTIAL_SUMMARY_COLUMNS}
          FROM partner_credentials
         WHERE partner_id = ${partnerId}
         ORDER BY created_at, id`,
  );
  return present(res.rows.map(toCredentialSummaryRow));
}

// ---------------------------------------------------------------------------
// Origins
// ---------------------------------------------------------------------------

/** Inserts an origin, or returns null when the partner already has it. */
export async function insertOrigin(
  db: PartnerDbOrTx,
  input: { id: string; partnerId: string; origin: string },
): Promise<PartnerOriginRow | null> {
  const res = await db.execute(
    sql`INSERT INTO partner_origins (id, partner_id, origin)
        VALUES (${input.id}, ${input.partnerId}, ${input.origin})
        ON CONFLICT (partner_id, origin) DO NOTHING
        RETURNING id, origin, created_at`,
  );
  return toOriginRow(res.rows[0]);
}

/** Removes an origin of the partner. Returns false when the partner did not have it. */
export async function deleteOrigin(
  db: PartnerDbOrTx,
  partnerId: string,
  origin: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`DELETE FROM partner_origins
         WHERE partner_id = ${partnerId} AND origin = ${origin}
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/** The partner's origins, in the order they were added. */
export async function listOrigins(
  db: PartnerDbOrTx,
  partnerId: string,
): Promise<PartnerOriginRow[]> {
  const res = await db.execute(
    sql`SELECT id, origin, created_at
          FROM partner_origins
         WHERE partner_id = ${partnerId}
         ORDER BY created_at, id`,
  );
  return present(res.rows.map(toOriginRow));
}

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

/**
 * The organization's partner and external id, locked until the caller's
 * transaction ends. Null when there is no such organization.
 */
export async function lockOrganizationLink(
  db: PartnerDbOrTx,
  organizationId: string,
): Promise<OrganizationLinkRow | null> {
  const res = await db.execute(
    sql`SELECT id, partner_id, external_id FROM organizations
         WHERE id = ${organizationId}
           FOR UPDATE`,
  );
  return toOrganizationLinkRow(res.rows[0]);
}

/** The id of the partner's organization with this external id, or null. */
export async function findPartnerOrganizationByExternalId(
  db: PartnerDbOrTx,
  partnerId: string,
  externalId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT id FROM organizations
         WHERE partner_id = ${partnerId} AND external_id = ${externalId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

/**
 * Sets the organization's partner and the partner's identifier for it. The
 * caller has locked the row and decided the values.
 */
export async function updateOrganizationLink(
  db: PartnerDbOrTx,
  organizationId: string,
  partnerId: string | null,
  externalId: string | null,
): Promise<OrganizationLinkRow | null> {
  const res = await db.execute(
    sql`UPDATE organizations
           SET partner_id = ${partnerId},
               external_id = ${externalId},
               updated_at = now()
         WHERE id = ${organizationId}
     RETURNING id, partner_id, external_id`,
  );
  return toOrganizationLinkRow(res.rows[0]);
}

/** How many of the partner's organizations are not deleted: the count its ceiling applies to. */
export async function countLivePartnerOrganizations(
  db: PartnerDbOrTx,
  partnerId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM organizations
         WHERE partner_id = ${partnerId} AND status <> 'deleted'`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

/** The organizations linked to the partner, by name. */
export async function listPartnerOrganizations(
  db: PartnerDbOrTx,
  partnerId: string,
): Promise<PartnerOrganizationRow[]> {
  const res = await db.execute(
    sql`SELECT id, name
          FROM organizations
         WHERE partner_id = ${partnerId}
         ORDER BY name, id`,
  );
  return res.rows as unknown as PartnerOrganizationRow[];
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/** Writes one row of the partner's history. Never a key: at most its prefix and label. */
export async function insertPartnerChange(
  db: PartnerDbOrTx,
  id: string,
  row: PartnerChangeInsert,
): Promise<void> {
  const json = (value: Record<string, unknown> | null) =>
    value === null ? null : JSON.stringify(value);
  await db.execute(
    sql`INSERT INTO partner_changes
          (id, partner_id, action, actor_type, actor_staff_id, reason, before_json, after_json)
        VALUES (${id}, ${row.partner_id}, ${row.action}, ${row.actor_type},
                ${row.actor_staff_id}, ${row.reason},
                ${json(row.before_json)}::jsonb, ${json(row.after_json)}::jsonb)`,
  );
}

/**
 * A page of the partner's history, newest first, with the name of the staff
 * account that made each change, and how many rows it has in all.
 */
export async function listPartnerChangeRows(
  db: PartnerDbOrTx,
  partnerId: string,
  page: { limit: number; offset: number },
): Promise<{ rows: PartnerChangeRow[]; total: number }> {
  const res = await db.execute(
    sql`SELECT c.id, c.action, c.actor_type, c.actor_staff_id, s.full_name AS actor_name,
               c.reason, c.before_json, c.after_json, c.created_at
          FROM partner_changes c
          LEFT JOIN staff_accounts s ON s.id = c.actor_staff_id
         WHERE c.partner_id = ${partnerId}
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM partner_changes WHERE partner_id = ${partnerId}`,
  );
  return {
    rows: present(res.rows.map(toPartnerChangeRow)),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Staff reads
// ---------------------------------------------------------------------------

export interface StaffPartnerFilters {
  status?: PartnerStatus;
  /** Part of the name, case-insensitive; `%` and `_` are taken literally. */
  nameContains?: string;
}

function toStaffPartnerRow(row: unknown): StaffPartnerRow | null {
  const base = toPartnerRow(row);
  if (!base) return null;
  return { ...base, organization_count: Number((row as Raw)["organization_count"] ?? 0) };
}

/**
 * A page of the partners, newest first, each with how many of its
 * organizations are not deleted, and how many partners there are in all with
 * the same filters.
 */
export async function listStaffPartnersPage(
  db: PartnerDbOrTx,
  filters: StaffPartnerFilters,
  page: { limit: number; offset: number },
): Promise<{ rows: StaffPartnerRow[]; total: number }> {
  const conditions = [sql`TRUE`];
  if (filters.status !== undefined) conditions.push(sql`p.status = ${filters.status}`);
  if (filters.nameContains !== undefined) {
    conditions.push(sql`p.name ILIKE ${containsPattern(filters.nameContains)} ESCAPE '\\'`);
  }
  const where = sql.join(conditions, sql` AND `);

  const res = await db.execute(
    sql`SELECT p.id, p.public_id, p.name, p.status, p.max_organizations, p.created_at,
               p.updated_at,
               (SELECT count(*)::int FROM organizations o
                 WHERE o.partner_id = p.id AND o.status <> 'deleted') AS organization_count
          FROM partners p
         WHERE ${where}
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(sql`SELECT count(*)::int AS n FROM partners p WHERE ${where}`);
  return {
    rows: present(res.rows.map(toStaffPartnerRow)),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

/** The partner's credential with this id, without its hash; null when it is not the partner's. */
export async function findPartnerCredentialById(
  db: PartnerDbOrTx,
  partnerId: string,
  credentialId: string,
): Promise<PartnerCredentialSummaryRow | null> {
  if (typeof credentialId !== "string" || !UUID.test(credentialId)) return null;
  const res = await db.execute(
    sql`SELECT ${CREDENTIAL_SUMMARY_COLUMNS}
          FROM partner_credentials
         WHERE id = ${credentialId} AND partner_id = ${partnerId}`,
  );
  return toCredentialSummaryRow(res.rows[0]);
}

/** The partner's origin with this id; null when it is not the partner's. */
export async function findPartnerOriginById(
  db: PartnerDbOrTx,
  partnerId: string,
  originId: string,
): Promise<PartnerOriginRow | null> {
  if (typeof originId !== "string" || !UUID.test(originId)) return null;
  const res = await db.execute(
    sql`SELECT id, origin, created_at
          FROM partner_origins
         WHERE id = ${originId} AND partner_id = ${partnerId}`,
  );
  return toOriginRow(res.rows[0]);
}

/** The partner's origin with this (normalized) value; null when the partner does not have it. */
export async function findPartnerOriginByValue(
  db: PartnerDbOrTx,
  partnerId: string,
  origin: string,
): Promise<PartnerOriginRow | null> {
  const res = await db.execute(
    sql`SELECT id, origin, created_at
          FROM partner_origins
         WHERE partner_id = ${partnerId} AND origin = ${origin}`,
  );
  return toOriginRow(res.rows[0]);
}

/** The partner's organizations that are not deleted, by name. */
export async function listPartnerOrganizationSummaries(
  db: PartnerDbOrTx,
  partnerId: string,
): Promise<PartnerOrganizationSummaryRow[]> {
  const res = await db.execute(
    sql`SELECT id, name, status, external_id
          FROM organizations
         WHERE partner_id = ${partnerId} AND status <> 'deleted'
         ORDER BY name, id`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      id: String(r["id"]),
      name: String(r["name"]),
      status: String(r["status"]),
      external_id: textOrNull(r["external_id"]),
    };
  });
}
