/**
 * Repository — partners module (tables `partners`, `partner_credentials`,
 * `partner_origins`, and `organizations.partner_id`). Parameterized SQL with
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

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type PartnerDbOrTx = Db | Tx;

export type PartnerStatus = "active" | "disabled";

export interface PartnerRow {
  id: string;
  public_id: string;
  name: string;
  status: PartnerStatus;
  created_at: Date;
  updated_at: Date;
}

const PARTNER_COLUMNS = sql`id, public_id, name, status, created_at, updated_at`;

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

export interface OrganizationPartnerRow {
  id: string;
  partner_id: string | null;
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
    created_at: asDate(r["created_at"]),
    updated_at: asDate(r["updated_at"]),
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

export async function getPartnerById(db: PartnerDbOrTx, id: string): Promise<PartnerRow | null> {
  const res = await db.execute(sql`SELECT ${PARTNER_COLUMNS} FROM partners WHERE id = ${id}`);
  return toPartnerRow(res.rows[0]);
}

export async function getPartnerByPublicId(
  db: PartnerDbOrTx,
  publicId: string,
): Promise<PartnerRow | null> {
  const res = await db.execute(
    sql`SELECT ${PARTNER_COLUMNS} FROM partners WHERE public_id = ${publicId}`,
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

/** The organization's id and partner, or null when there is no such organization. */
export async function getOrganizationPartner(
  db: PartnerDbOrTx,
  organizationId: string,
): Promise<OrganizationPartnerRow | null> {
  const res = await db.execute(
    sql`SELECT id, partner_id FROM organizations WHERE id = ${organizationId}`,
  );
  return (res.rows[0] as unknown as OrganizationPartnerRow | undefined) ?? null;
}

/**
 * Links the organization to the partner when it has no partner or already has
 * this one. Returns false when the organization does not exist or belongs to
 * another partner (the caller tells the two apart).
 */
export async function setOrganizationPartner(
  db: PartnerDbOrTx,
  organizationId: string,
  partnerId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE organizations
           SET partner_id = ${partnerId},
               updated_at = CASE WHEN partner_id IS NULL THEN now() ELSE updated_at END
         WHERE id = ${organizationId}
           AND (partner_id IS NULL OR partner_id = ${partnerId})
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/** Clears the organization's partner. Returns false when there is no such organization. */
export async function clearOrganizationPartner(
  db: PartnerDbOrTx,
  organizationId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE organizations
           SET partner_id = NULL,
               updated_at = CASE WHEN partner_id IS NULL THEN updated_at ELSE now() END
         WHERE id = ${organizationId}
     RETURNING id`,
  );
  return res.rows.length > 0;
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
