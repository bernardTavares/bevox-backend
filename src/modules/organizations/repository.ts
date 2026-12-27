/**
 * Repository — organizations module. organization_id-scoped, parameterized
 * SQL via getDb() (no static @db import — flat-dist alias gate, R3).
 *
 * The functions that take a database or transaction handle first are the
 * ones the lifecycle (creation, audited edits, status changes) runs inside a
 * transaction; they never touch the cache, so the caller invalidates it once
 * the transaction has committed (`invalidateOrganizationCache`).
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { cacheAside, cacheInvalidate } from "@/lib/cache.js";
import { listMemberships } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

import { OWNER_ACCOUNT_DELETED_REASON, type OrganizationStatusChangedBy } from "./policy.js";
import type { OrganizationPatch, SettingsPatch } from "./schemas.js";

const ORG_CACHE_NAMESPACE = "org";
const ORG_CACHE_TTL_SECONDS = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type OrganizationDbOrTx = Db | Tx;

export interface OrganizationRow {
  id: string;
  name: string;
  business_name: string;
  legal_name: string | null;
  niche: string;
  timezone: string;
  currency: string;
  locale: string;
  onboarding_stage: string;
  ai_mode: string;
  status: string;
  partner_id: string | null;
  external_id: string | null;
  status_changed_by: OrganizationStatusChangedBy | null;
  status_changed_at: Date | null;
  status_reason: string | null;
}

const ORG_SELECT = sql`id, name, business_name, legal_name, niche, timezone, currency, locale,
                       onboarding_stage, ai_mode, status, partner_id, external_id,
                       status_changed_by, status_changed_at, status_reason`;

type Raw = Record<string, unknown>;

function asDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw errors.internal("organizations: unexpected timestamp value");
  }
  return date;
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * A raw query returns a timestamptz column as the driver's text, and a cached
 * row comes back from JSON: both are converted here, so the row type holds.
 */
function toOrganizationRow(row: unknown): OrganizationRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: r["id"] as string,
    name: r["name"] as string,
    business_name: r["business_name"] as string,
    legal_name: textOrNull(r["legal_name"]),
    niche: r["niche"] as string,
    timezone: r["timezone"] as string,
    currency: r["currency"] as string,
    locale: r["locale"] as string,
    onboarding_stage: r["onboarding_stage"] as string,
    ai_mode: r["ai_mode"] as string,
    status: r["status"] as string,
    partner_id: textOrNull(r["partner_id"]),
    external_id: textOrNull(r["external_id"]),
    status_changed_by: textOrNull(r["status_changed_by"]) as OrganizationRow["status_changed_by"],
    status_changed_at: asDateOrNull(r["status_changed_at"]),
    status_reason: textOrNull(r["status_reason"]),
  };
}

export async function getOrganization(id: string): Promise<OrganizationRow | null> {
  const cached = await cacheAside(id, {
    namespace: ORG_CACHE_NAMESPACE,
    ttlSeconds: ORG_CACHE_TTL_SECONDS,
    fetch: async () => {
      const res = await getDb().execute(
        sql`SELECT ${ORG_SELECT} FROM organizations WHERE id = ${id} LIMIT 1`,
      );
      return toOrganizationRow(res.rows[0]);
    },
  });
  return toOrganizationRow(cached);
}

/** Drops the cached organization; call it after the change has committed. */
export async function invalidateOrganizationCache(id: string): Promise<void> {
  await cacheInvalidate(ORG_CACHE_NAMESPACE, id);
}

/**
 * The organization's status, or null when there is no such organization (an
 * id that is not a UUID included). One primary-key lookup, uncached: it is
 * meant to be called on every request.
 */
export async function getOrganizationStatus(organizationId: string): Promise<string | null> {
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) return null;
  const res = await getDb().execute(
    sql`SELECT status FROM organizations WHERE id = ${organizationId}`,
  );
  const row = res.rows[0] as { status: string } | undefined;
  return row ? row.status : null;
}

/** Who owns an organization and its status: what the partner path of the actor guard needs. */
export interface OrganizationOwnerRow {
  partner_id: string | null;
  status: string;
}

/**
 * The organization's partner and status, or null when there is no such
 * organization (an id that is not a UUID included). One primary-key lookup,
 * uncached.
 */
export async function getOrganizationOwner(
  organizationId: string,
): Promise<OrganizationOwnerRow | null> {
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) return null;
  const res = await getDb().execute(
    sql`SELECT partner_id, status FROM organizations WHERE id = ${organizationId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return { partner_id: textOrNull(row["partner_id"]), status: String(row["status"]) };
}

/** An organization with its creation and last change times (the partner's reads). */
export interface TimedOrganizationRow extends OrganizationRow {
  created_at: Date;
  updated_at: Date;
}

const TIMED_ORG_SELECT = sql`${ORG_SELECT}, created_at, updated_at`;

function toTimedOrganizationRow(row: unknown): TimedOrganizationRow | null {
  const base = toOrganizationRow(row);
  if (!base) return null;
  const r = row as Raw;
  const createdAt = asDateOrNull(r["created_at"]);
  const updatedAt = asDateOrNull(r["updated_at"]);
  if (!createdAt || !updatedAt) throw errors.internal("organizations: missing timestamp");
  return { ...base, created_at: createdAt, updated_at: updatedAt };
}

/**
 * The partner's organization with this id, uncached, whatever its status but
 * deleted. Null when there is no such organization, it is another partner's
 * or has none, or it is deleted.
 */
export async function readPartnerOrganization(
  db: OrganizationDbOrTx,
  partnerId: string,
  organizationId: string,
): Promise<TimedOrganizationRow | null> {
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) return null;
  const res = await db.execute(
    sql`SELECT ${TIMED_ORG_SELECT} FROM organizations
         WHERE id = ${organizationId}
           AND partner_id = ${partnerId}
           AND status <> 'deleted'`,
  );
  return toTimedOrganizationRow(res.rows[0]);
}

export interface PartnerOrganizationFilters {
  status?: "active" | "suspended" | "disabled";
  externalId?: string;
}

/**
 * A page of the partner's organizations that are not deleted, newest first,
 * and how many there are in all with the same filters.
 */
export async function listPartnerOrganizationsPage(
  db: OrganizationDbOrTx,
  partnerId: string,
  filters: PartnerOrganizationFilters,
  page: { limit: number; offset: number },
): Promise<{ rows: TimedOrganizationRow[]; total: number }> {
  const conditions = [sql`partner_id = ${partnerId}`, sql`status <> 'deleted'`];
  if (filters.status !== undefined) conditions.push(sql`status = ${filters.status}`);
  if (filters.externalId !== undefined) conditions.push(sql`external_id = ${filters.externalId}`);
  const where = sql.join(conditions, sql` AND `);

  const res = await db.execute(
    sql`SELECT ${TIMED_ORG_SELECT} FROM organizations
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM organizations WHERE ${where}`,
  );
  const rows = res.rows
    .map(toTimedOrganizationRow)
    .filter((row): row is TimedOrganizationRow => row !== null);
  return { rows, total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0) };
}

/** The partner an organization belongs to, as staff sees it next to the organization. */
export interface StaffOrganizationPartnerRef {
  id: string;
  public_id: string;
  name: string;
}

/** An organization as staff reads it: its times and its partner, if any. */
export interface StaffOrganizationRow extends TimedOrganizationRow {
  partner: StaffOrganizationPartnerRef | null;
}

// Qualified: the partner's table is joined, and its columns share names.
const STAFF_ORG_SELECT = sql`o.id, o.name, o.business_name, o.legal_name, o.niche, o.timezone,
                             o.currency, o.locale, o.onboarding_stage, o.ai_mode, o.status,
                             o.partner_id, o.external_id, o.status_changed_by,
                             o.status_changed_at, o.status_reason, o.created_at, o.updated_at,
                             p.public_id AS partner_public_id, p.name AS partner_name`;

function toStaffOrganizationRow(row: unknown): StaffOrganizationRow | null {
  const base = toTimedOrganizationRow(row);
  if (!base) return null;
  const r = row as Raw;
  const publicId = textOrNull(r["partner_public_id"]);
  const partner =
    base.partner_id !== null && publicId !== null
      ? { id: base.partner_id, public_id: publicId, name: String(r["partner_name"]) }
      : null;
  return { ...base, partner };
}

/**
 * The organization with this id and its partner, uncached, whatever its status
 * but deleted. Null when there is no such organization (an id that is not a
 * UUID included) or it is deleted.
 */
export async function readStaffOrganization(
  db: OrganizationDbOrTx,
  organizationId: string,
): Promise<StaffOrganizationRow | null> {
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) return null;
  const res = await db.execute(
    sql`SELECT ${STAFF_ORG_SELECT}
          FROM organizations o
          LEFT JOIN partners p ON p.id = o.partner_id
         WHERE o.id = ${organizationId}
           AND o.status <> 'deleted'`,
  );
  return toStaffOrganizationRow(res.rows[0]);
}

export interface StaffOrganizationFilters {
  status?: "active" | "suspended" | "disabled";
  partnerId?: string;
  /** Part of the name, case-insensitive; `%` and `_` are taken literally. */
  nameContains?: string;
}

/**
 * A page of the organizations that are not deleted, with their partners,
 * newest first, and how many there are in all with the same filters.
 */
export async function listStaffOrganizationsPage(
  db: OrganizationDbOrTx,
  filters: StaffOrganizationFilters,
  page: { limit: number; offset: number },
): Promise<{ rows: StaffOrganizationRow[]; total: number }> {
  const conditions = [sql`o.status <> 'deleted'`];
  if (filters.status !== undefined) conditions.push(sql`o.status = ${filters.status}`);
  if (filters.partnerId !== undefined) conditions.push(sql`o.partner_id = ${filters.partnerId}`);
  if (filters.nameContains !== undefined) {
    conditions.push(sql`o.name ILIKE ${containsPattern(filters.nameContains)} ESCAPE '\\'`);
  }
  const where = sql.join(conditions, sql` AND `);

  const res = await db.execute(
    sql`SELECT ${STAFF_ORG_SELECT}
          FROM organizations o
          LEFT JOIN partners p ON p.id = o.partner_id
         WHERE ${where}
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM organizations o WHERE ${where}`,
  );
  const rows = res.rows
    .map(toStaffOrganizationRow)
    .filter((row): row is StaffOrganizationRow => row !== null);
  return { rows, total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0) };
}

/**
 * The organization read from the database, uncached. With `forUpdate`, the row
 * is locked until the caller's transaction ends.
 */
export async function readOrganization(
  db: OrganizationDbOrTx,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<OrganizationRow | null> {
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${ORG_SELECT} FROM organizations WHERE id = ${id}${lock}`,
  );
  return toOrganizationRow(res.rows[0]);
}

export interface NewOrganizationValues {
  id: string;
  name: string;
  businessName: string;
  legalName: string | null;
  niche: string;
  timezone: string;
  currency: string;
  locale: string;
  partnerId: string | null;
  externalId: string | null;
}

/**
 * Inserts an active organization; the AI mode and the onboarding stage take
 * the table's defaults. Returns null when the partner already has an
 * organization with this external id (the partial unique index
 * `organizations_partner_external_uniq`); the caller reads that one.
 */
export async function insertOrganization(
  db: OrganizationDbOrTx,
  v: NewOrganizationValues,
): Promise<OrganizationRow | null> {
  const res = await db.execute(
    sql`INSERT INTO organizations
          (id, name, business_name, legal_name, niche, timezone, currency, locale,
           status, partner_id, external_id)
        VALUES (${v.id}, ${v.name}, ${v.businessName}, ${v.legalName}, ${v.niche},
                ${v.timezone}, ${v.currency}, ${v.locale}, 'active',
                ${v.partnerId}, ${v.externalId})
        ON CONFLICT (partner_id, external_id)
          WHERE partner_id IS NOT NULL AND external_id IS NOT NULL
          DO NOTHING
        RETURNING ${ORG_SELECT}`,
  );
  return toOrganizationRow(res.rows[0]);
}

/** The partner's organization with this external id, whatever its status. */
export async function findOrganizationByPartnerExternalId(
  db: OrganizationDbOrTx,
  partnerId: string,
  externalId: string,
): Promise<OrganizationRow | null> {
  const res = await db.execute(
    sql`SELECT ${ORG_SELECT} FROM organizations
         WHERE partner_id = ${partnerId} AND external_id = ${externalId}`,
  );
  return toOrganizationRow(res.rows[0]);
}

/** How many of the partner's organizations are not deleted. */
export async function countPartnerOrganizations(
  db: OrganizationDbOrTx,
  partnerId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM organizations
         WHERE partner_id = ${partnerId} AND status <> 'deleted'`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

/**
 * Locks the partner's row until the caller's transaction ends, so that
 * creations for one partner run one after the other, and returns how many
 * organizations it may create. Null when there is no such partner.
 */
export async function lockPartnerForCreation(
  db: OrganizationDbOrTx,
  partnerId: string,
): Promise<{ max_organizations: number } | null> {
  const res = await db.execute(
    sql`SELECT max_organizations FROM partners WHERE id = ${partnerId} FOR UPDATE`,
  );
  const row = res.rows[0] as { max_organizations: number } | undefined;
  return row ? { max_organizations: Number(row.max_organizations) } : null;
}

/**
 * Sets the status and who changed it, when, and why, only if the status is
 * still `from`. Returns null when it is not (someone changed it meanwhile) or
 * the organization does not exist.
 */
export async function updateOrganizationStatus(
  db: OrganizationDbOrTx,
  input: {
    id: string;
    from: string;
    to: string;
    changedBy: "staff" | "partner";
    reason: string;
  },
): Promise<OrganizationRow | null> {
  const res = await db.execute(
    sql`UPDATE organizations
           SET status = ${input.to},
               status_changed_by = ${input.changedBy},
               status_changed_at = now(),
               status_reason = ${input.reason},
               updated_at = now()
         WHERE id = ${input.id} AND status = ${input.from}
     RETURNING ${ORG_SELECT}`,
  );
  return toOrganizationRow(res.rows[0]);
}

/**
 * Locks the rows of these organizations until the caller's transaction ends,
 * in the order of their ids, so that their status and their partner stay as
 * they are read after it. The lock is the one an update of the row takes
 * (`FOR NO KEY UPDATE`): another change of the organization waits, and a row
 * that points at the organization (a message, an audit event, a membership)
 * is still written. An id given twice is locked once; none asks nothing.
 */
export async function lockOrganizationRows(
  db: OrganizationDbOrTx,
  ids: readonly string[],
): Promise<void> {
  const unique = [...new Set(ids)].sort();
  if (unique.length === 0) return;
  await db.execute(
    sql`SELECT id FROM organizations
         WHERE id IN (${sql.join(
           unique.map((id) => sql`${id}`),
           sql`, `,
         )})
         ORDER BY id
           FOR NO KEY UPDATE`,
  );
}

/**
 * Disables an organization whose only active owner's account was deleted,
 * and records who is behind it, when, and the fixed reason. The statement
 * repeats the rule (`disabledWhenLastOwnerLeaves`): only an organization
 * with no partner that is `active` or `suspended` is written, whatever the
 * caller decided. Returns the status it had, or null when nothing changed.
 * Uncached; the caller invalidates after its commit.
 */
export async function disableOrganizationWithoutOwner(
  db: OrganizationDbOrTx,
  input: { id: string; changedBy: Extract<OrganizationStatusChangedBy, "user" | "system"> },
): Promise<{ previous_status: string } | null> {
  const res = await db.execute(
    sql`WITH current AS (
          SELECT id, status FROM organizations
           WHERE id = ${input.id}
             AND partner_id IS NULL
             AND status IN ('active','suspended')
             FOR NO KEY UPDATE
        )
        UPDATE organizations o
           SET status = 'disabled',
               status_changed_by = ${input.changedBy},
               status_changed_at = now(),
               status_reason = ${OWNER_ACCOUNT_DELETED_REASON},
               updated_at = now()
          FROM current c
         WHERE o.id = c.id
     RETURNING c.status AS previous_status`,
  );
  const row = res.rows[0] as { previous_status: unknown } | undefined;
  return row ? { previous_status: String(row.previous_status) } : null;
}

const ORG_COLUMNS: Record<keyof OrganizationPatch, string> = {
  name: "name",
  business_name: "business_name",
  legal_name: "legal_name",
  niche: "niche",
  timezone: "timezone",
  currency: "currency",
  locale: "locale",
};

/** Sets the given fields of the organization. Uncached; the caller invalidates. */
export async function updateOrganizationFields(
  db: OrganizationDbOrTx,
  id: string,
  changes: OrganizationPatch,
): Promise<OrganizationRow | null> {
  const entries = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return readOrganization(db, id);
  const sets = entries.map(
    ([k, v]) => sql`${sql.identifier(ORG_COLUMNS[k as keyof OrganizationPatch])} = ${v}`,
  );
  const res = await db.execute(
    sql`UPDATE organizations
           SET ${sql.join(sets, sql`, `)}, updated_at = now()
         WHERE id = ${id}
     RETURNING ${ORG_SELECT}`,
  );
  return toOrganizationRow(res.rows[0]);
}

/** Sets the onboarding stage. Uncached; the caller invalidates. */
export async function setOnboardingStage(
  db: OrganizationDbOrTx,
  orgId: string,
  stage: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE organizations
           SET onboarding_stage = ${stage}, updated_at = now()
         WHERE id = ${orgId}`,
  );
}

export async function updateOrganization(
  id: string,
  patch: OrganizationPatch,
): Promise<OrganizationRow | null> {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return getOrganization(id);

  const sets = entries.map(
    ([k, v]) => sql`${sql.identifier(ORG_COLUMNS[k as keyof OrganizationPatch])} = ${v}`,
  );
  await getDb().execute(
    sql`UPDATE organizations
           SET ${sql.join(sets, sql`, `)}, updated_at = now()
         WHERE id = ${id}`,
  );
  await cacheInvalidate(ORG_CACHE_NAMESPACE, id);
  return getOrganization(id);
}

export interface SettingsRow {
  organization_id: string;
  default_reply_tone: string | null;
  default_language: string | null;
  allow_same_day_booking: boolean;
  default_booking_notice_minutes: number | null;
  default_cancel_notice_minutes: number | null;
  default_reschedule_notice_minutes: number | null;
}

const SETTINGS_SELECT = sql`organization_id, default_reply_tone, default_language,
                            allow_same_day_booking, default_booking_notice_minutes,
                            default_cancel_notice_minutes, default_reschedule_notice_minutes`;

export async function getSettings(
  orgId: string,
  db: OrganizationDbOrTx = getDb(),
  opts: { forUpdate?: boolean } = {},
): Promise<SettingsRow | null> {
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${SETTINGS_SELECT}
          FROM organization_settings WHERE organization_id = ${orgId} LIMIT 1${lock}`,
  );
  return (res.rows[0] as SettingsRow | undefined) ?? null;
}

const SETTINGS_COLUMNS: Record<keyof SettingsPatch, string> = {
  default_reply_tone: "default_reply_tone",
  default_language: "default_language",
  allow_same_day_booking: "allow_same_day_booking",
  default_booking_notice_minutes: "default_booking_notice_minutes",
  default_cancel_notice_minutes: "default_cancel_notice_minutes",
  default_reschedule_notice_minutes: "default_reschedule_notice_minutes",
};

/** Creates the organization's settings row with its defaults, if it has none. */
export async function ensureSettingsRow(db: OrganizationDbOrTx, orgId: string): Promise<void> {
  await db.execute(
    sql`INSERT INTO organization_settings (organization_id)
        VALUES (${orgId})
        ON CONFLICT (organization_id) DO NOTHING`,
  );
}

/** Sets the given settings fields. */
export async function updateSettingsFields(
  db: OrganizationDbOrTx,
  orgId: string,
  changes: SettingsPatch,
): Promise<SettingsRow | null> {
  const entries = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (entries.length > 0) {
    const sets = entries.map(
      ([k, v]) => sql`${sql.identifier(SETTINGS_COLUMNS[k as keyof SettingsPatch])} = ${v}`,
    );
    await db.execute(
      sql`UPDATE organization_settings
             SET ${sql.join(sets, sql`, `)}, updated_at = now()
           WHERE organization_id = ${orgId}`,
    );
  }
  return getSettings(orgId, db);
}

export async function upsertSettings(
  orgId: string,
  patch: SettingsPatch,
): Promise<SettingsRow | null> {
  // Ensure a row exists (1:1 with organizations).
  const db = getDb();
  await ensureSettingsRow(db, orgId);
  return updateSettingsFields(db, orgId, patch);
}

export interface UserRow {
  id: string;
  name: string;
  email: string | null;
  role: string;
  status: string;
}

/**
 * The organization's people, as `GET …/users` answers them: one per
 * membership, the oldest first. `id` is the membership's id (the author id of
 * the person's login there), `name` and `email` the person's, `role` and
 * `status` the membership's.
 */
export async function listUsers(orgId: string): Promise<UserRow[]> {
  const memberships = await listMemberships(orgId);
  return memberships.map((m) => ({
    id: m.membership_id,
    name: m.name,
    email: m.email,
    role: m.role,
    status: m.status,
  }));
}

export async function getOnboarding(orgId: string): Promise<{ stage: string } | null> {
  const res = await getDb().execute(
    sql`SELECT onboarding_stage AS stage FROM organizations WHERE id = ${orgId} LIMIT 1`,
  );
  return (res.rows[0] as { stage: string } | undefined) ?? null;
}

export async function advanceOnboarding(
  orgId: string,
  stage: string,
): Promise<{ stage: string } | null> {
  const res = await getDb().execute(
    sql`UPDATE organizations
           SET onboarding_stage = ${stage}, updated_at = now()
         WHERE id = ${orgId}
       RETURNING onboarding_stage AS stage`,
  );
  // onboarding_stage está no SELECT shape cacheado por getOrganization →
  // invalidate paired com mutate para evitar staleness.
  await cacheInvalidate(ORG_CACHE_NAMESPACE, orgId);
  return (res.rows[0] as { stage: string } | undefined) ?? null;
}
