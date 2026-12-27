/**
 * Repository of an organization's team: the people of the platform and their
 * memberships (`db/schema/team.ts`). Parameterized SQL with explicit columns;
 * no static `@db` import (flat-dist alias gate, R3). Every read of a
 * membership is scoped by its organization.
 *
 * Since `users` went, this is where every reader of the team comes:
 *
 *  - a Bevox login is the person whose `clerk_user_id` is the login's id; its
 *    place in an organization is its membership there, and **the id of that
 *    membership is the login's author id** (the FAQ's `*_by_id` of type
 *    `user`, `audit_events.actor_id`). A membership brought from `users` kept
 *    that row's id, so what was stored before still points at it;
 *  - the login guard reads that membership with its profile's role and
 *    modules (`findMembershipWithProfileByClerkUser`), all as stored: the
 *    read serves every route of a login, and most never look at the access.
 *    Whoever does look checks it first with `readStoredAccess`;
 *  - a person a partner presents (`partner_people`) is linked to a
 *    membership too, whose stored access the role guard reads
 *    (`findPartnerPersonAccess`);
 *  - the login's identity provider updates the person (`updatePersonFromClerk`)
 *    and, when the login is deleted there, every active membership of the
 *    person is disabled (`disablePersonByClerkUser`): nothing is deleted, so
 *    authorship stays valid;
 *  - an embed grant makes sure its person has a person and a membership
 *    (`findOrCreatePersonByEmail`, `findOrCreateMembership`);
 *  - the login's own routes (`/api/v1/me`) read the person of a login with
 *    its language (`findLoginPersonByClerkUser`), change that language
 *    (`updatePersonLanguage`), lock the person while it creates its own
 *    organization (`lockLoginPerson`) and, at a first login whose e-mail no
 *    person has, create the person (`createPersonForLogin`).
 *
 * No function here logs, and none puts a name, an e-mail or a phone in an
 * error.
 */

import { sql } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db/client.js";
import {
  type AccessAdjustments,
  type AccessProfile,
  type ModuleAccess,
  validateAdjustments,
} from "@/modules/team/access.js";
import {
  PLATFORM_PROFILE_IDS,
  PLATFORM_PROFILE_KEY_BY_ROLE,
} from "@/modules/team/platform-profiles.js";
import { errors } from "@/shared/errors.js";
import { isModuleName } from "@/shared/module-catalog.js";
import { isOrganizationRole, type OrganizationRole } from "@/shared/organization-roles.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type TeamDbOrTx = Db | Tx;

/** A membership's status. */
export type MembershipStatus = "invited" | "active" | "disabled";

/** A membership, with the name and e-mail of its person. */
export interface MembershipRow {
  membership_id: string;
  person_id: string;
  organization_id: string;
  /** The effective role, stored on every write. */
  role: OrganizationRole;
  status: MembershipStatus;
  profile_id: string;
  /** As stored: checked by `validateAdjustments` before it is used for access. */
  adjustments: unknown;
  name: string;
  email: string | null;
}

/** A person of the platform. */
export interface PersonRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  clerk_user_id: string | null;
}

/**
 * The local record of a Bevox login in the organization of its token, set as
 * `req.user` by the clerk-auth plugin: `id` is the membership's id (the
 * login's author id there), `role` the membership's effective role, `name`
 * and `email` the person's.
 */
export interface LocalUserRow {
  id: string;
  organization_id: string;
  role: OrganizationRole;
  email: string | null;
  name: string;
}

const MEMBERSHIP_COLUMNS = sql`m.id AS membership_id, m.person_id, m.organization_id, m.role,
  m.status, m.profile_id, m.adjustments, p.name, p.email`;

function membershipOf(row: Record<string, unknown> | undefined): MembershipRow | null {
  if (!row) return null;
  return {
    membership_id: String(row["membership_id"]),
    person_id: String(row["person_id"]),
    organization_id: String(row["organization_id"]),
    role: row["role"] as OrganizationRole,
    status: row["status"] as MembershipStatus,
    profile_id: String(row["profile_id"]),
    adjustments: row["adjustments"],
    name: String(row["name"]),
    email: row["email"] === null || row["email"] === undefined ? null : String(row["email"]),
  };
}

/** The membership in `organizationId` of the person with this login, or null. */
export async function findMembershipByClerkUser(
  organizationId: string,
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<MembershipRow | null> {
  const res = await db.execute(
    sql`SELECT ${MEMBERSHIP_COLUMNS}
          FROM people p
          JOIN memberships m ON m.person_id = p.id
         WHERE p.clerk_user_id = ${clerkUserId}
           AND m.organization_id = ${organizationId}
         LIMIT 1`,
  );
  return membershipOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * A membership with its profile's role and modules, as stored: a value that
 * `readStoredAccess` has not checked is not an access.
 */
export interface MembershipWithProfileRow extends MembershipRow {
  profile_role: unknown;
  profile_modules: unknown;
}

/**
 * The membership in `organizationId` of the person with this login, as
 * `findMembershipByClerkUser` reads it, with its profile's role and modules
 * in the same statement; null when there is none. Every membership has a
 * profile, so the join leaves none out. Nothing stored is checked here: an
 * access that cannot be read is no error of this read.
 */
export async function findMembershipWithProfileByClerkUser(
  organizationId: string,
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<MembershipWithProfileRow | null> {
  const res = await db.execute(
    sql`SELECT ${MEMBERSHIP_COLUMNS},
               ap.role AS profile_role, ap.modules AS profile_modules
          FROM people p
          JOIN memberships m ON m.person_id = p.id
          JOIN access_profiles ap ON ap.id = m.profile_id
         WHERE p.clerk_user_id = ${clerkUserId}
           AND m.organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  const membership = membershipOf(row);
  if (!row || !membership) return null;
  return {
    ...membership,
    profile_role: row["profile_role"],
    profile_modules: row["profile_modules"],
  };
}

/** A membership of `organizationId` by its id, or null (unknown or another organization's). */
export async function findMembershipById(
  organizationId: string,
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<MembershipRow | null> {
  const res = await db.execute(
    sql`SELECT ${MEMBERSHIP_COLUMNS}
          FROM memberships m
          JOIN people p ON p.id = m.person_id
         WHERE m.id = ${membershipId}
           AND m.organization_id = ${organizationId}
         LIMIT 1`,
  );
  return membershipOf(res.rows[0] as Record<string, unknown> | undefined);
}

/** The person with this login, or null. */
export async function findPersonByClerkUser(
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<PersonRow | null> {
  const res = await db.execute(
    sql`SELECT id, name, email, phone, clerk_user_id
          FROM people
         WHERE clerk_user_id = ${clerkUserId}
         LIMIT 1`,
  );
  return (res.rows[0] as PersonRow | undefined) ?? null;
}

/** The person of a login, as the login's own routes carry it (`req.loginPerson`). */
export interface LoginPersonRow {
  id: string;
  name: string;
  email: string | null;
  /** The language the person chose; null while they have not. */
  language: string | null;
}

function loginPersonOf(row: Record<string, unknown> | undefined): LoginPersonRow | null {
  if (!row) return null;
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    email: row["email"] === null || row["email"] === undefined ? null : String(row["email"]),
    language:
      row["language"] === null || row["language"] === undefined ? null : String(row["language"]),
  };
}

/** The person with this login, with its language, or null. */
export async function findLoginPersonByClerkUser(
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<LoginPersonRow | null> {
  const res = await db.execute(
    sql`SELECT id, name, email, language
          FROM people
         WHERE clerk_user_id = ${clerkUserId}
         LIMIT 1`,
  );
  return loginPersonOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * The person, its row locked until the end of the transaction (`FOR
 * UPDATE`); null when unknown. A new membership references the person's row,
 * so none can be made for it, by any door, while the lock is held.
 */
export async function lockLoginPerson(
  db: TeamDbOrTx,
  personId: string,
): Promise<LoginPersonRow | null> {
  const res = await db.execute(
    sql`SELECT id, name, email, language
          FROM people
         WHERE id = ${personId}
           FOR UPDATE`,
  );
  return loginPersonOf(res.rows[0] as Record<string, unknown> | undefined);
}

/** Sets the person's language (null clears it); the person as stored, or null when unknown. */
export async function updatePersonLanguage(
  personId: string,
  language: string | null,
  db: TeamDbOrTx = getDb(),
): Promise<LoginPersonRow | null> {
  const res = await db.execute(
    sql`UPDATE people
           SET language = ${language}, updated_at = now()
         WHERE id = ${personId}
     RETURNING id, name, email, language`,
  );
  return loginPersonOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * A new person for a login: `id`, `name`, `email` and the login, when no
 * person has this e-mail (ignoring case) and none has this login. Returns
 * whether it was written: false when either unique index already holds one
 * (another request created or linked it first), and nothing is written then.
 */
export async function createPersonForLogin(
  input: { id: string; name: string; email: string; clerkUserId: string },
  db: TeamDbOrTx = getDb(),
): Promise<boolean> {
  const res = await db.execute(
    sql`INSERT INTO people (id, name, email, clerk_user_id)
        VALUES (${input.id}, ${input.name}, ${input.email}, ${input.clerkUserId})
        ON CONFLICT DO NOTHING
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/** The memberships of an organization, the oldest first. */
export async function listMemberships(
  organizationId: string,
  db: TeamDbOrTx = getDb(),
): Promise<MembershipRow[]> {
  const res = await db.execute(
    sql`SELECT ${MEMBERSHIP_COLUMNS}
          FROM memberships m
          JOIN people p ON p.id = m.person_id
         WHERE m.organization_id = ${organizationId}
         ORDER BY m.created_at ASC, m.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((row) => membershipOf(row)!);
}

/**
 * `req.user` for a Bevox login: its membership in the organization of its
 * token, in the shape the request carries. Null when the login has no
 * membership there.
 */
export async function findLocalUser(
  organizationId: string,
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<LocalUserRow | null> {
  const membership = await findMembershipByClerkUser(organizationId, clerkUserId, db);
  if (!membership) return null;
  return {
    id: membership.membership_id,
    organization_id: membership.organization_id,
    role: membership.role,
    email: membership.email,
    name: membership.name,
  };
}

// ---------------------------------------------------------------------------
// The stored access of a membership, checked
// ---------------------------------------------------------------------------

/** The stored values a membership's access is made of, not checked. */
export interface StoredAccessValues {
  profile_role: unknown;
  profile_modules: unknown;
  adjustments: unknown;
}

/** A profile's stored modules, read leniently: a module the catalog does not know is left out. */
const storedModulesSchema = z.array(z.object({ module: z.string(), hidden: z.array(z.string()) }));

/**
 * The profile and the adjustments of a stored access, checked: what
 * `effectiveAccess` takes. The one check of the role guard, for a login and
 * for a partner's person. A module the catalog does not know is left out; a
 * role, modules or adjustments that cannot be read are a server error, never
 * an access and never a refusal.
 */
export function readStoredAccess(stored: StoredAccessValues): {
  profile: AccessProfile;
  adjustments: AccessAdjustments;
} {
  const role = String(stored.profile_role);
  const modules = storedModulesSchema.safeParse(stored.profile_modules);
  const adjustments = validateAdjustments.safeParse(stored.adjustments);
  if (!isOrganizationRole(role) || !modules.success || !adjustments.success) {
    throw errors.internal("team: a stored access cannot be read");
  }
  const profileModules: ModuleAccess[] = [];
  for (const entry of modules.data) {
    if (isModuleName(entry.module)) {
      profileModules.push({ module: entry.module, hidden: entry.hidden });
    }
  }
  return { profile: { role, modules: profileModules }, adjustments: adjustments.data };
}

// ---------------------------------------------------------------------------
// A partner's person: the stored access of its membership
// ---------------------------------------------------------------------------

/** What the role guard reads about a person a partner presents. */
export interface PartnerPersonAccess {
  membership_id: string;
  status: MembershipStatus;
  /** The membership's profile: its role and modules. */
  profile: AccessProfile;
  adjustments: AccessAdjustments;
}

/**
 * The membership of the `partner_people` row `partnerPersonId` (the embed
 * access token's subject) of `partnerId` in `organizationId`, with its
 * profile and adjustments. Null when the row or its membership is not there
 * (another organization's or partner's row counts as none). A stored profile
 * or adjustment that cannot be read is a server error, never an access.
 */
export async function findPartnerPersonAccess(
  organizationId: string,
  partnerPersonId: string,
  partnerId: string,
  db: TeamDbOrTx = getDb(),
): Promise<PartnerPersonAccess | null> {
  const res = await db.execute(
    sql`SELECT m.id AS membership_id, m.status, m.adjustments,
               ap.role AS profile_role, ap.modules AS profile_modules
          FROM partner_people pp
          JOIN memberships m ON m.id = pp.membership_id AND m.organization_id = pp.organization_id
          JOIN access_profiles ap ON ap.id = m.profile_id
         WHERE pp.id = ${partnerPersonId}
           AND pp.partner_id = ${partnerId}
           AND pp.organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  const { profile, adjustments } = readStoredAccess({
    profile_role: row["profile_role"],
    profile_modules: row["profile_modules"],
    adjustments: row["adjustments"],
  });
  return {
    membership_id: String(row["membership_id"]),
    status: row["status"] as MembershipStatus,
    profile,
    adjustments,
  };
}

// ---------------------------------------------------------------------------
// The login's identity provider
// ---------------------------------------------------------------------------

/** What `updatePersonFromClerk` did. */
export type PersonUpdateOutcome =
  /** No person has this login: nothing was written. */
  | "no_person"
  /** The person was updated (its e-mail too, when one was given and free). */
  | "updated"
  /** The person was updated, but the e-mail given is another person's: it was kept. */
  | "email_taken";

/**
 * Updates the name and e-mail of the person with this login. A null name or
 * e-mail keeps the stored one. An e-mail another person has (ignoring case)
 * is not written: the stored one stays. Creates nothing.
 */
export async function updatePersonFromClerk(
  input: { clerkUserId: string; name: string | null; email: string | null },
  db: TeamDbOrTx = getDb(),
): Promise<PersonUpdateOutcome> {
  const res = await db.execute(
    sql`WITH target AS (
          SELECT id,
                 ${input.email}::text IS NOT NULL AND EXISTS (
                   SELECT 1 FROM people o
                    WHERE lower(o.email) = lower(${input.email}::text)
                      AND o.id <> people.id
                 ) AS email_taken
            FROM people
           WHERE clerk_user_id = ${input.clerkUserId}
        )
        UPDATE people p
           SET name = COALESCE(${input.name}::text, p.name),
               email = CASE WHEN t.email_taken THEN p.email
                            ELSE COALESCE(${input.email}::text, p.email) END,
               updated_at = now()
          FROM target t
         WHERE p.id = t.id
     RETURNING t.email_taken`,
  );
  const row = res.rows[0] as { email_taken: boolean } | undefined;
  if (!row) return "no_person";
  return row.email_taken ? "email_taken" : "updated";
}

/**
 * The login was deleted at the identity provider: every `active` membership
 * of its person becomes `disabled` (changed by `system`, now, its `revision`
 * up by one), and the person loses its login (`clerk_user_id` null). An
 * `invited` membership stays `invited`: the person never came in, so there
 * is no access to take away, and a membership is only ever `disabled` after
 * it was `active` (enabling it again must not stand for an acceptance the
 * person never gave). Nothing is deleted: what the person authored keeps
 * pointing at its memberships. Returns whether a person had the login and
 * how many memberships changed.
 */
export async function disablePersonByClerkUser(
  clerkUserId: string,
  db: Db = getDb(),
): Promise<{ person: boolean; disabled: number }> {
  return db.transaction(async (tx) => {
    const person = await tx.execute(
      sql`SELECT id FROM people WHERE clerk_user_id = ${clerkUserId} FOR UPDATE`,
    );
    const personRow = person.rows[0] as { id: string } | undefined;
    if (!personRow) return { person: false, disabled: 0 };

    const disabled = await tx.execute(
      sql`UPDATE memberships
             SET status = 'disabled',
                 status_changed_at = now(),
                 status_changed_by_type = 'system',
                 status_changed_by_id = NULL,
                 revision = revision + 1,
                 updated_at = now()
           WHERE person_id = ${personRow.id}
             AND status = 'active'
       RETURNING id`,
    );
    await tx.execute(
      sql`UPDATE people SET clerk_user_id = NULL, updated_at = now() WHERE id = ${personRow.id}`,
    );
    return { person: true, disabled: disabled.rows.length };
  });
}

// ---------------------------------------------------------------------------
// An embed grant's person
// ---------------------------------------------------------------------------

/**
 * The person of this e-mail (ignoring case), created with `id`, `name` and
 * `createdAt` when there is none. Without an e-mail, always a new person of
 * its own. Returns the person's id.
 */
export async function findOrCreatePersonByEmail(
  db: TeamDbOrTx,
  input: { id: string; name: string; email: string | null; createdAt: Date },
): Promise<string> {
  const createdAt = input.createdAt.toISOString();
  if (input.email === null) {
    await db.execute(
      sql`INSERT INTO people (id, name, created_at, updated_at)
          VALUES (${input.id}, ${input.name}, ${createdAt}::timestamptz, ${createdAt}::timestamptz)`,
    );
    return input.id;
  }
  const inserted = await db.execute(
    sql`INSERT INTO people (id, name, email, created_at, updated_at)
        VALUES (${input.id}, ${input.name}, ${input.email},
                ${createdAt}::timestamptz, ${createdAt}::timestamptz)
        ON CONFLICT ((lower(email))) WHERE email IS NOT NULL DO NOTHING
     RETURNING id`,
  );
  const row = inserted.rows[0] as { id: unknown } | undefined;
  if (row) return String(row.id);
  const existing = await db.execute(
    sql`SELECT id FROM people WHERE lower(email) = lower(${input.email}) LIMIT 1`,
  );
  const found = existing.rows[0] as { id: unknown } | undefined;
  if (!found) throw errors.internal("team: the person of an e-mail could not be found");
  return String(found.id);
}

/**
 * The membership of `personId` in `organizationId`. When there is none, it is
 * created with `id`: the platform profile of `role`
 * (`PLATFORM_PROFILE_KEY_BY_ROLE`), that role, `active`, changed by the
 * author given, at `createdAt`. A membership that is already there is left
 * exactly as it is: its profile, adjustments, role and status are not
 * touched. Returns its id and whether it was created.
 */
export async function findOrCreateMembership(
  db: TeamDbOrTx,
  input: {
    id: string;
    personId: string;
    organizationId: string;
    role: OrganizationRole;
    author: { type: "user" | "partner" | "partner_person" | "staff" | "system"; id: string | null };
    createdAt: Date;
  },
): Promise<{ id: string; created: boolean }> {
  const createdAt = input.createdAt.toISOString();
  const profileId = PLATFORM_PROFILE_IDS[PLATFORM_PROFILE_KEY_BY_ROLE[input.role]];
  const inserted = await db.execute(
    sql`INSERT INTO memberships
            (id, person_id, organization_id, profile_id, adjustments, role, status,
             status_changed_at, status_changed_by_type, status_changed_by_id,
             created_at, updated_at)
        VALUES (${input.id}, ${input.personId}, ${input.organizationId}, ${profileId},
                '{}'::jsonb, ${input.role}::user_role, 'active'::user_status,
                ${createdAt}::timestamptz, ${input.author.type}, ${input.author.id},
                ${createdAt}::timestamptz, ${createdAt}::timestamptz)
        ON CONFLICT (person_id, organization_id) DO NOTHING
     RETURNING id`,
  );
  const row = inserted.rows[0] as { id: unknown } | undefined;
  if (row) return { id: String(row.id), created: true };
  const existing = await db.execute(
    sql`SELECT id FROM memberships
         WHERE person_id = ${input.personId} AND organization_id = ${input.organizationId}
         LIMIT 1`,
  );
  const found = existing.rows[0] as { id: unknown } | undefined;
  if (!found) throw errors.internal("team: the membership of a person could not be found");
  return { id: String(found.id), created: false };
}
