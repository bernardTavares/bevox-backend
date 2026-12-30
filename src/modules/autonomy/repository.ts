/**
 * Repository of how an organization's AI works: its one profile, and its
 * channels that have a mode of their own. Every statement is scoped by
 * `organization_id`, as a parameter. Parameterized SQL (no static `@db`
 * import: the flat-dist gate).
 *
 * An organization has one profile (a unique index says so). It is made at
 * the first read, as `manual_assisted` at revision 1 (`ensureProfile`): two
 * requests that make it at once make one.
 *
 * A write (`writeProfile`) sets the fields given, and only those, raises the
 * revision by one and sets `updated_at`. It writes only a profile that is
 * still at the revision the caller read: the statement itself says so, as
 * well as the lock the service holds (`lockProfile`), so that no change is
 * ever written over one the caller did not see.
 *
 * The three stored objects are applied by nothing. One that is not an object
 * (a row written by hand) is read as none, so that it can never keep the mode
 * from being read or changed; no write here touches a stored object that the
 * request did not send.
 *
 * `listChannelOverrides` reads the organization's own channels and no other,
 * and tells a channel's mode with the parser the resolver uses
 * (`parseRoutingConfig`): what it lists is what the resolver decides with.
 *
 * Nothing here logs.
 */

import { type SQL, sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { parseRoutingConfig } from "@/modules/channels/routing-config.schema.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { AutonomyMode, AutonomyStoredField, StoredObject } from "./policy.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type AutonomyDbOrTx = Db | Tx;

/** An organization's profile, as an answer shows it. */
export interface AutonomyProfileRow {
  id: string;
  organization_id: string;
  current_mode: AutonomyMode;
  allowed_actions_json: StoredObject | null;
  required_approvals_json: StoredObject | null;
  confidence_thresholds_json: StoredObject | null;
  /** A decimal text, or null. */
  readiness_score: string | null;
  revision: number;
}

/** What a write stores: the fields that changed, and no other. */
export type AutonomyValues = { current_mode?: AutonomyMode } & Partial<
  Record<AutonomyStoredField, StoredObject>
>;

/** A channel of the organization that has a mode of its own. */
export interface ChannelOverrideRow {
  channel_connection_id: string;
  mode: AutonomyMode;
}

const COLUMNS = sql`id, organization_id, current_mode::text AS current_mode,
                    allowed_actions_json, required_approvals_json, confidence_thresholds_json,
                    readiness_score::text AS readiness_score, revision`;

type Raw = Record<string, unknown>;

/** A stored object, or none: what is not an object is applied by nothing and shown as none. */
function objectOrNull(value: unknown): StoredObject | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as StoredObject;
}

function toRow(raw: Raw): AutonomyProfileRow {
  const score = raw["readiness_score"];
  return {
    id: String(raw["id"]),
    organization_id: String(raw["organization_id"]),
    current_mode: String(raw["current_mode"]) as AutonomyMode,
    allowed_actions_json: objectOrNull(raw["allowed_actions_json"]),
    required_approvals_json: objectOrNull(raw["required_approvals_json"]),
    confidence_thresholds_json: objectOrNull(raw["confidence_thresholds_json"]),
    readiness_score: score === null || score === undefined ? null : String(score),
    revision: Number(raw["revision"]),
  };
}

/** The organization's profile; null when it has none yet. */
export async function findProfile(
  db: AutonomyDbOrTx,
  organizationId: string,
): Promise<AutonomyProfileRow | null> {
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM autonomy_profiles
         WHERE organization_id = ${organizationId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/**
 * Makes the organization's profile when it has none: `manual_assisted`, at
 * revision 1. One that exists is left as it is.
 */
export async function ensureProfile(db: AutonomyDbOrTx, organizationId: string): Promise<void> {
  await db.execute(
    sql`INSERT INTO autonomy_profiles (id, organization_id, current_mode, revision)
        VALUES (${uuidv7()}, ${organizationId}, 'manual_assisted', 1)
        ON CONFLICT (organization_id) DO NOTHING`,
  );
}

/** The organization's profile, locked for a write; null when it has none. */
export async function lockProfile(
  db: AutonomyDbOrTx,
  organizationId: string,
): Promise<AutonomyProfileRow | null> {
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM autonomy_profiles
         WHERE organization_id = ${organizationId}
           FOR UPDATE`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

const jsonb = (value: StoredObject): SQL => sql`${JSON.stringify(value)}::jsonb`;

/**
 * Writes the fields given, and only those, and raises the profile's revision
 * by one, when the profile is still at `baseRevision`. Returns the profile as
 * stored; null when the organization has none at that revision, and then
 * nothing was written. The caller gives at least one field.
 */
export async function writeProfile(
  db: AutonomyDbOrTx,
  organizationId: string,
  baseRevision: number,
  changed: AutonomyValues,
): Promise<AutonomyProfileRow | null> {
  const sets: SQL[] = [];
  if (changed.current_mode !== undefined) sets.push(sql`current_mode = ${changed.current_mode}`);
  if (changed.allowed_actions_json !== undefined) {
    sets.push(sql`allowed_actions_json = ${jsonb(changed.allowed_actions_json)}`);
  }
  if (changed.required_approvals_json !== undefined) {
    sets.push(sql`required_approvals_json = ${jsonb(changed.required_approvals_json)}`);
  }
  if (changed.confidence_thresholds_json !== undefined) {
    sets.push(sql`confidence_thresholds_json = ${jsonb(changed.confidence_thresholds_json)}`);
  }
  const res = await db.execute(
    sql`UPDATE autonomy_profiles
           SET ${sql.join([...sets, sql`revision = revision + 1`, sql`updated_at = now()`], sql`, `)}
         WHERE organization_id = ${organizationId} AND revision = ${baseRevision}
        RETURNING ${COLUMNS}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/**
 * The organization's channels that have a mode of their own, the oldest
 * first. On such a channel its own mode wins over the profile's. A channel of
 * another organization is never read.
 */
export async function listChannelOverrides(
  db: AutonomyDbOrTx,
  organizationId: string,
): Promise<ChannelOverrideRow[]> {
  const res = await db.execute(
    sql`SELECT id, routing_config_json
          FROM channel_connections
         WHERE organization_id = ${organizationId}
         ORDER BY created_at, id`,
  );
  const overrides: ChannelOverrideRow[] = [];
  for (const row of res.rows as Raw[]) {
    // The resolver's own reading of a channel's configuration.
    const mode = parseRoutingConfig(row["routing_config_json"]).ai_mode_override;
    if (mode !== undefined) overrides.push({ channel_connection_id: String(row["id"]), mode });
  }
  return overrides;
}
