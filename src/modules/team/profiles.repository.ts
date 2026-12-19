/**
 * Repository of the access profiles an organization reads and keeps
 * (`access_profiles`, `db/schema/team.ts`): the platform's, which nobody
 * changes here, and the organization's own. Parameterized SQL with explicit
 * columns; no static `@db` import. An organization never sees another
 * organization's profile.
 *
 *  - `listProfiles`: the platform's and the organization's, each with how
 *    many memberships of the organization follow it.
 *  - `findProfile`: one of them, without a lock (the refusals that need no
 *    lock: unknown, the platform's).
 *  - `lockProfileMemberships`, `lockProfile`: a change of a profile locks the
 *    memberships of the organization that follow it (by id), then the
 *    profile (`FOR UPDATE`), then, when a role changes, the team's lock
 *    (`lockActiveOwners`, `members.repository.ts`): the order every write of
 *    the team takes, so that two writes never wait for each other in the
 *    opposite order.
 *  - `profileNameTaken`: whether another profile of the organization has the
 *    name, ignoring case (the unique index says the same at the commit).
 *  - `insertProfile`, `updateProfile`, `deleteProfile`: the writes of a
 *    profile; a change bumps its `revision`.
 *  - `setMembershipRoles`: the roles of the memberships recomputed, each
 *    with its `revision` up by one.
 *  - `countProfileMemberships`: how many memberships follow a profile.
 *
 * No function here logs.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db/client.js";
import type { MembershipStatus, TeamDbOrTx } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";
import { isModuleName, type ModuleName } from "@/shared/module-catalog.js";
import { isOrganizationRole, type OrganizationRole } from "@/shared/organization-roles.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An access profile as the profile routes show it. */
export interface AccessProfileRow {
  id: string;
  /** Null for a platform profile. */
  organization_id: string | null;
  /** The platform profile's key; null for an organization's. */
  key: string | null;
  name: string;
  role: OrganizationRole;
  /** The stored modules the catalog knows, as stored. */
  modules: Array<{ module: ModuleName; hidden: string[] }>;
  revision: number;
}

/** A profile in the list, with how many memberships of the organization follow it. */
export interface AccessProfileListRow extends AccessProfileRow {
  membership_count: number;
}

/** A membership that follows a profile, locked for its recompute. */
export interface ProfileMemberRow {
  membership_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
  /** As stored: checked by `validateAdjustments` before it is used. */
  adjustments: unknown;
}

const storedModulesSchema = z.array(z.object({ module: z.string(), hidden: z.array(z.string()) }));

function profileRowOf(row: Record<string, unknown>): AccessProfileRow {
  const role = String(row["role"]);
  const modules = storedModulesSchema.safeParse(row["modules"]);
  if (!isOrganizationRole(role) || !modules.success) {
    throw errors.internal("team: a stored access profile cannot be read");
  }
  const known: AccessProfileRow["modules"] = [];
  for (const entry of modules.data) {
    if (isModuleName(entry.module)) known.push({ module: entry.module, hidden: entry.hidden });
  }
  const nullable = (value: unknown) =>
    value === null || value === undefined ? null : String(value);
  return {
    id: String(row["id"]),
    organization_id: nullable(row["organization_id"]),
    key: nullable(row["key"]),
    name: String(row["name"]),
    role,
    modules: known,
    revision: Number(row["revision"]),
  };
}

const PROFILE_COLUMNS = sql`ap.id, ap.organization_id, ap.key, ap.name, ap.role, ap.modules, ap.revision`;

/**
 * The platform profiles and the organization's, each with how many
 * memberships of the organization follow it (whatever their status). The
 * platform's first, by key; then the organization's by name.
 */
export async function listProfiles(
  organizationId: string,
  db: TeamDbOrTx = getDb(),
): Promise<AccessProfileListRow[]> {
  const res = await db.execute(
    sql`SELECT ${PROFILE_COLUMNS},
               (SELECT count(*)::int FROM memberships m
                 WHERE m.profile_id = ap.id AND m.organization_id = ${organizationId})
                 AS membership_count
          FROM access_profiles ap
         WHERE ap.organization_id IS NULL OR ap.organization_id = ${organizationId}
         ORDER BY (ap.organization_id IS NOT NULL) ASC, ap.key ASC, lower(ap.name) ASC, ap.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    ...profileRowOf(r),
    membership_count: Number(r["membership_count"] ?? 0),
  }));
}

/** A platform profile or one of the organization, without a lock; null otherwise. */
export async function findProfile(
  db: TeamDbOrTx,
  organizationId: string,
  profileId: string,
): Promise<AccessProfileRow | null> {
  if (!UUID.test(profileId)) return null;
  const res = await db.execute(
    sql`SELECT ${PROFILE_COLUMNS}
          FROM access_profiles ap
         WHERE ap.id = ${profileId}
           AND (ap.organization_id IS NULL OR ap.organization_id = ${organizationId})
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? profileRowOf(row) : null;
}

/** An organization's own profile, locked for a write (`FOR UPDATE`); null otherwise. */
export async function lockProfile(
  db: TeamDbOrTx,
  organizationId: string,
  profileId: string,
): Promise<AccessProfileRow | null> {
  if (!UUID.test(profileId)) return null;
  const res = await db.execute(
    sql`SELECT ${PROFILE_COLUMNS}
          FROM access_profiles ap
         WHERE ap.id = ${profileId} AND ap.organization_id = ${organizationId}
         FOR UPDATE`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? profileRowOf(row) : null;
}

/** The memberships of the organization that follow the profile, locked, by id. */
export async function lockProfileMemberships(
  db: TeamDbOrTx,
  organizationId: string,
  profileId: string,
): Promise<ProfileMemberRow[]> {
  const res = await db.execute(
    sql`SELECT id, role, status, adjustments
          FROM memberships
         WHERE profile_id = ${profileId} AND organization_id = ${organizationId}
         ORDER BY id
         FOR UPDATE`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["id"]),
    role: r["role"] as OrganizationRole,
    status: r["status"] as MembershipStatus,
    adjustments: r["adjustments"],
  }));
}

/** Whether another profile of the organization has this name, ignoring case. */
export async function profileNameTaken(
  db: TeamDbOrTx,
  organizationId: string,
  name: string,
  exceptProfileId: string | null = null,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM access_profiles
         WHERE organization_id = ${organizationId}
           AND lower(name) = lower(${name})
           ${exceptProfileId === null ? sql`` : sql`AND id <> ${exceptProfileId}`}
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/** The fields of an organization's profile. */
export interface ProfileFields {
  name: string;
  role: OrganizationRole;
  modules: Array<{ module: string; hidden: string[] }>;
}

/** A new profile of the organization, at revision 1. */
export async function insertProfile(
  db: TeamDbOrTx,
  input: ProfileFields & { id: string; organizationId: string },
): Promise<void> {
  await db.execute(
    sql`INSERT INTO access_profiles (id, organization_id, key, name, role, modules)
        VALUES (${input.id}, ${input.organizationId}, NULL, ${input.name},
                ${input.role}::user_role, ${JSON.stringify(input.modules)}::jsonb)`,
  );
}

/** Writes an organization's profile; bumps its revision. */
export async function updateProfile(
  db: TeamDbOrTx,
  organizationId: string,
  profileId: string,
  fields: ProfileFields,
): Promise<void> {
  await db.execute(
    sql`UPDATE access_profiles
           SET name = ${fields.name},
               role = ${fields.role}::user_role,
               modules = ${JSON.stringify(fields.modules)}::jsonb,
               revision = revision + 1,
               updated_at = now()
         WHERE id = ${profileId} AND organization_id = ${organizationId}`,
  );
}

/** Deletes an organization's profile. */
export async function deleteProfile(
  db: TeamDbOrTx,
  organizationId: string,
  profileId: string,
): Promise<void> {
  await db.execute(
    sql`DELETE FROM access_profiles WHERE id = ${profileId} AND organization_id = ${organizationId}`,
  );
}

/** How many memberships follow the profile, in any organization. */
export async function countProfileMemberships(db: TeamDbOrTx, profileId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS total FROM memberships WHERE profile_id = ${profileId}`,
  );
  return Number((res.rows[0] as { total: unknown } | undefined)?.total ?? 0);
}

/**
 * Writes the recomputed effective role of each membership of the
 * organization given, one statement per role, each with its `revision` up
 * by one.
 */
export async function setMembershipRoles(
  db: TeamDbOrTx,
  organizationId: string,
  roles: ReadonlyArray<{ membershipId: string; role: OrganizationRole }>,
): Promise<void> {
  const byRole = new Map<OrganizationRole, string[]>();
  for (const { membershipId, role } of roles) {
    byRole.set(role, [...(byRole.get(role) ?? []), membershipId]);
  }
  for (const [role, ids] of byRole) {
    await db.execute(
      sql`UPDATE memberships
             SET role = ${role}::user_role,
                 revision = revision + 1,
                 updated_at = now()
           WHERE organization_id = ${organizationId}
             AND id = ANY(ARRAY[${sql.join(
               ids.map((id) => sql`${id}`),
               sql`, `,
             )}]::uuid[])`,
    );
  }
}
