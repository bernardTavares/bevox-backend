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
import { errors } from "@/shared/errors.js";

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
  status_changed_by: "staff" | "partner" | null;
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

export async function listUsers(orgId: string): Promise<UserRow[]> {
  const res = await getDb().execute(
    sql`SELECT id, name, email, role, status
          FROM users WHERE organization_id = ${orgId}
         ORDER BY created_at ASC`,
  );
  return res.rows as unknown as UserRow[];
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
