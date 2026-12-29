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
 *  - the login's identity provider updates the person (`updatePersonFromClerk`),
 *    never one whose account was deleted;
 *  - an embed grant makes sure its person has a person and a membership
 *    (`findOrCreatePersonByEmail`, `findOrCreateMembership`);
 *  - the login's own routes (`/api/v1/me`) read the person of a login with
 *    its language (`findLoginPersonByClerkUser`), change that language
 *    (`updatePersonLanguage`), lock the person while it creates its own
 *    organization (`lockLoginPerson`) and, at a first login whose e-mail no
 *    person has, create the person (`createPersonForLogin`);
 *  - the deletion of a person's account (`account-deletion.ts`) locks the
 *    person's row (`lockPersonForDeletion`), erases what identifies the
 *    person (`erasePerson`) and records that the identity provider has
 *    deleted its login (`confirmProviderDeletion`);
 *  - the sweep that finishes a deletion (`account-sweep.ts`) takes the
 *    deleted accounts whose login is still to be deleted at the identity
 *    provider (`lockPendingProviderDeletions`, `deferProviderDeletion`,
 *    `countOverdueProviderDeletions`) and, long after the provider confirmed,
 *    deletes for good the person no membership points at
 *    (`purgeDeletedPeople`) and takes the login's id off the others
 *    (`releaseDeletedLogins`).
 *
 * **A person whose account was deleted** keeps its row while a membership
 * points at it, with `deleted_at` set, the reserved name
 * `ACCOUNT_DELETED_PERSON_NAME` and no e-mail, phone or language. Its
 * `clerk_user_id` stays for a time: while it does, the login is that person's
 * and nobody else's, so it can neither be linked to another person nor made a
 * new one. The reads of a login's person give a deleted one in a shape of
 * its own (`DeletedLoginPersonRow`: its id and where its deletion stands,
 * nothing else), so whoever reads a login's person has to say what it does
 * with a deleted one; and the reads of a login's membership leave a deleted
 * person out: its login reaches no organization, even through a membership
 * somebody enabled again.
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The name of a person whose account was deleted. A name is required, so the
 * row keeps this reserved value; a screen shows words of its own for it.
 */
export const ACCOUNT_DELETED_PERSON_NAME = "account_deleted";

/**
 * Where the deletion of a person's account stands: `pending` while the
 * identity provider has not confirmed the login is gone, `deleted` once it
 * has.
 */
export type PersonDeletionState = "pending" | "deleted";

/** Who asked for a deletion: the person, the identity provider's event, or the command line. */
export type PersonDeletionOrigin = "self" | "provider" | "operator";

/**
 * The deletion's state from the two columns that record it, as a row brings
 * them. A row that does not carry them is a server fault, never a person
 * read as not deleted.
 */
function deletionOf(row: Record<string, unknown>): PersonDeletionState | null {
  if (!("deleted_at" in row) || !("provider_deleted_at" in row)) {
    throw errors.internal("team: a person was read without its deletion columns");
  }
  if (row["deleted_at"] === null || row["deleted_at"] === undefined) return null;
  return row["provider_deleted_at"] === null || row["provider_deleted_at"] === undefined
    ? "pending"
    : "deleted";
}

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

/**
 * The membership in `organizationId` of the person with this login, or null.
 * A person whose account was deleted has none for its login, whatever its
 * memberships are.
 */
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
           AND p.deleted_at IS NULL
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
 * in the same statement; null when there is none, and for a person whose
 * account was deleted. Every membership has a profile, so the join leaves
 * none out. Nothing stored is checked here: an access that cannot be read is
 * no error of this read.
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
           AND p.deleted_at IS NULL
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

/**
 * The person with this login, or null. A person whose account was deleted
 * is still the person of its login while its row keeps it.
 */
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

/**
 * The person of a login whose account was deleted: its id and where the
 * deletion stands, and nothing of what it was. It is not a `LoginPersonRow`:
 * no route of a login gets it as its person.
 */
export interface DeletedLoginPersonRow {
  id: string;
  deletion: PersonDeletionState;
}

/** What a read of a login's person finds: the person, or one whose account was deleted. */
export type LoginPersonLookup = LoginPersonRow | DeletedLoginPersonRow;

/** Whether the person a login's read found is one whose account was deleted. */
export function isDeletedLoginPerson(person: LoginPersonLookup): person is DeletedLoginPersonRow {
  return "deletion" in person;
}

const LOGIN_PERSON_COLUMNS = sql`id, name, email, language, deleted_at, provider_deleted_at`;

function livePersonOf(row: Record<string, unknown>): LoginPersonRow {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    email: row["email"] === null || row["email"] === undefined ? null : String(row["email"]),
    language:
      row["language"] === null || row["language"] === undefined ? null : String(row["language"]),
  };
}

function loginPersonOf(row: Record<string, unknown> | undefined): LoginPersonLookup | null {
  if (!row) return null;
  const deletion = deletionOf(row);
  return deletion === null ? livePersonOf(row) : { id: String(row["id"]), deletion };
}

/**
 * The person with this login, with its language, or null. A person whose
 * account was deleted is still found, as a `DeletedLoginPersonRow`: the
 * caller refuses it, and the login is not looked up again as a new one.
 */
export async function findLoginPersonByClerkUser(
  clerkUserId: string,
  db: TeamDbOrTx = getDb(),
): Promise<LoginPersonLookup | null> {
  const res = await db.execute(
    sql`SELECT ${LOGIN_PERSON_COLUMNS}
          FROM people
         WHERE clerk_user_id = ${clerkUserId}
         LIMIT 1`,
  );
  return loginPersonOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * The person, its row locked until the end of the transaction (`FOR
 * UPDATE`); null when unknown. A new membership references the person's row,
 * so none can be made for it, by any door, while the lock is held. The
 * deletion of the person's account takes the same lock first, so the caller
 * reads here whether the account was deleted before it got the row (a
 * `DeletedLoginPersonRow` then).
 */
export async function lockLoginPerson(
  db: TeamDbOrTx,
  personId: string,
): Promise<LoginPersonLookup | null> {
  const res = await db.execute(
    sql`SELECT ${LOGIN_PERSON_COLUMNS}
          FROM people
         WHERE id = ${personId}
           FOR UPDATE`,
  );
  return loginPersonOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * Sets the person's language (null clears it); the person as stored, or null
 * when unknown or when its account was deleted (nothing is written then: the
 * language was erased with the rest).
 */
export async function updatePersonLanguage(
  personId: string,
  language: string | null,
  db: TeamDbOrTx = getDb(),
): Promise<LoginPersonRow | null> {
  const res = await db.execute(
    sql`UPDATE people
           SET language = ${language}, updated_at = now()
         WHERE id = ${personId}
           AND deleted_at IS NULL
     RETURNING id, name, email, language`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? livePersonOf(row) : null;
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
  | "email_taken"
  /** The person of this login had its account deleted: nothing was written. */
  | "account_deleted";

/**
 * Updates the name and e-mail of the person with this login. A null name or
 * e-mail keeps the stored one. An e-mail another person has (ignoring case)
 * is not written: the stored one stays. Creates nothing.
 *
 * A person whose account was deleted is never written: an event of the
 * identity provider that arrives late must not give it its name and e-mail
 * back. The update checks `deleted_at` on the row as it is when it reaches
 * it, so a deletion that committed while the update waited is seen too; a
 * login that has a person and was not updated is then a deleted account.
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
        ), updated AS (
          UPDATE people p
             SET name = COALESCE(${input.name}::text, p.name),
                 email = CASE WHEN t.email_taken THEN p.email
                              ELSE COALESCE(${input.email}::text, p.email) END,
                 updated_at = now()
            FROM target t
           WHERE p.id = t.id
             AND p.deleted_at IS NULL
       RETURNING t.email_taken
        )
        SELECT u.email_taken, false AS account_deleted FROM updated u
        UNION ALL
        SELECT NULL::boolean, true
          FROM target t
         WHERE NOT EXISTS (SELECT 1 FROM updated)`,
  );
  const row = res.rows[0] as { email_taken: boolean | null; account_deleted?: boolean } | undefined;
  if (!row) return "no_person";
  if (row.account_deleted === true) return "account_deleted";
  return row.email_taken ? "email_taken" : "updated";
}

// ---------------------------------------------------------------------------
// The deletion of a person's account
// ---------------------------------------------------------------------------

/** How a deletion names its person: by id, or by the login the identity provider names. */
export type PersonDeletionTarget = { personId: string } | { clerkUserId: string };

/** A person locked for its deletion: ids and states only. */
export interface DeletionPersonRow {
  id: string;
  /** Whether the person has a login at the identity provider. */
  has_login: boolean;
  /** Where a deletion already made stands; null when the account was not deleted. */
  deletion: PersonDeletionState | null;
}

/**
 * The person, its row locked until the end of the transaction (`FOR
 * UPDATE`), for the deletion of its account; null when there is none (an id
 * that is not a UUID included). The first lock a deletion takes: no
 * membership can be made for the person while it is held, and whoever links
 * or looks the person up by its e-mail waits for the commit. Neither the
 * name, the e-mail nor the phone is read.
 */
export async function lockPersonForDeletion(
  db: TeamDbOrTx,
  target: PersonDeletionTarget,
): Promise<DeletionPersonRow | null> {
  if ("personId" in target && !UUID.test(target.personId)) return null;
  const where =
    "personId" in target
      ? sql`id = ${target.personId}`
      : sql`clerk_user_id = ${target.clerkUserId}`;
  const res = await db.execute(
    sql`SELECT id, (clerk_user_id IS NOT NULL) AS has_login, deleted_at, provider_deleted_at
          FROM people
         WHERE ${where}
           FOR UPDATE`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return { id: String(row["id"]), has_login: row["has_login"] === true, deletion: deletionOf(row) };
}

/**
 * Erases what identifies a person whose account is deleted, once: the name
 * becomes the reserved `ACCOUNT_DELETED_PERSON_NAME`, the e-mail, the phone
 * and the language become null, and `deleted_at` and `deletion_origin` say
 * when and who asked. `providerConfirmed` also records that the identity
 * provider has nothing of the login left (its event brought the deletion, or
 * the person never had a login). The login's id is not touched. Returns
 * whether a row was erased: false for an account already deleted, which is
 * left exactly as it is.
 */
export async function erasePerson(
  db: TeamDbOrTx,
  input: { personId: string; origin: PersonDeletionOrigin; providerConfirmed: boolean },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE people
           SET name = ${ACCOUNT_DELETED_PERSON_NAME},
               email = NULL,
               phone = NULL,
               language = NULL,
               deleted_at = now(),
               deletion_origin = ${input.origin},
               provider_deleted_at = CASE WHEN ${input.providerConfirmed}::boolean
                                          THEN now() ELSE NULL END,
               updated_at = now()
         WHERE id = ${input.personId}
           AND deleted_at IS NULL
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Records that the identity provider deleted the login of a person whose
 * account was deleted here, once. Returns whether it was recorded now: false
 * when the account is not deleted, or the confirmation was already there.
 */
export async function confirmProviderDeletion(db: TeamDbOrTx, personId: string): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE people
           SET provider_deleted_at = now(), updated_at = now()
         WHERE id = ${personId}
           AND deleted_at IS NOT NULL
           AND provider_deleted_at IS NULL
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Finishing the deletion of an account (`account-sweep.ts`)
// ---------------------------------------------------------------------------
//
// Every statement here reaches deleted accounts only (`deleted_at IS NOT
// NULL` is in each of them), and reads nothing of who the person was.

/** A deleted account whose login the identity provider has not confirmed gone. */
export interface PendingProviderDeletionRow {
  id: string;
  clerk_user_id: string;
}

/**
 * At most `limit` deleted accounts whose login is still to be deleted at the
 * identity provider, their rows locked until the end of the transaction and
 * the ones another worker holds skipped (`FOR UPDATE SKIP LOCKED`): two
 * workers never ask for the same login. The ones tried longest ago come first
 * (`updated_at`, which `deferProviderDeletion` moves), so a login the provider
 * keeps refusing never holds the others back.
 */
export async function lockPendingProviderDeletions(
  db: TeamDbOrTx,
  limit: number,
): Promise<PendingProviderDeletionRow[]> {
  const res = await db.execute(
    sql`SELECT id, clerk_user_id
          FROM people
         WHERE deleted_at IS NOT NULL
           AND provider_deleted_at IS NULL
           AND clerk_user_id IS NOT NULL
         ORDER BY updated_at ASC, id ASC
         LIMIT ${limit}
           FOR UPDATE SKIP LOCKED`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row["id"]),
    clerk_user_id: String(row["clerk_user_id"]),
  }));
}

/**
 * Records that the identity provider was asked to delete this account's login
 * and did not: the row goes to the back of the line of
 * `lockPendingProviderDeletions`. Nothing else of the row changes.
 */
export async function deferProviderDeletion(db: TeamDbOrTx, personId: string): Promise<void> {
  await db.execute(
    sql`UPDATE people
           SET updated_at = now()
         WHERE id = ${personId}
           AND deleted_at IS NOT NULL
           AND provider_deleted_at IS NULL`,
  );
}

/**
 * How many accounts deleted before `before` still wait for the identity
 * provider to delete their login.
 */
export async function countOverdueProviderDeletions(db: TeamDbOrTx, before: Date): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS total
          FROM people
         WHERE deleted_at IS NOT NULL
           AND deleted_at < ${before.toISOString()}::timestamptz
           AND provider_deleted_at IS NULL
           AND clerk_user_id IS NOT NULL`,
  );
  return Number((res.rows[0] as { total: unknown } | undefined)?.total ?? 0);
}

/**
 * Deletes for good at most `limit` people whose account was deleted, whose
 * login the identity provider confirmed gone at or before `confirmedBefore`,
 * and that **no membership points at**, whatever its status. Returns their
 * ids. One statement: the rows are taken locked, the ones another worker
 * holds skipped, and the delete repeats the whole rule on each row as it
 * deletes it.
 *
 * Every other person stays: one that is not deleted, one whose login is still
 * to be deleted at the provider, one confirmed after that time, and one with
 * a membership (authorship points at its memberships, so its row is kept,
 * without a name).
 */
export async function purgeDeletedPeople(
  db: TeamDbOrTx,
  confirmedBefore: Date,
  limit: number,
): Promise<string[]> {
  const before = confirmedBefore.toISOString();
  const res = await db.execute(
    sql`WITH due AS (
          SELECT p.id
            FROM people p
           WHERE p.deleted_at IS NOT NULL
             AND p.provider_deleted_at IS NOT NULL
             AND p.provider_deleted_at <= ${before}::timestamptz
             AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.person_id = p.id)
           ORDER BY p.provider_deleted_at ASC, p.id ASC
           LIMIT ${limit}
             FOR UPDATE OF p SKIP LOCKED
        )
        DELETE FROM people d
         USING due
         WHERE d.id = due.id
           AND d.deleted_at IS NOT NULL
           AND d.provider_deleted_at IS NOT NULL
           AND d.provider_deleted_at <= ${before}::timestamptz
           AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.person_id = d.id)
     RETURNING d.id`,
  );
  return (res.rows as Array<{ id: unknown }>).map((row) => String(row.id));
}

/**
 * Takes the login's id off at most `limit` people whose account was deleted
 * and whose login the identity provider confirmed gone at or before
 * `confirmedBefore`: until then the id kept the login from being linked or
 * made a person again. Returns their ids. Nothing else of the row changes,
 * and the row stays: these are the people a membership points at (the others
 * were deleted by `purgeDeletedPeople`).
 */
export async function releaseDeletedLogins(
  db: TeamDbOrTx,
  confirmedBefore: Date,
  limit: number,
): Promise<string[]> {
  const before = confirmedBefore.toISOString();
  const res = await db.execute(
    sql`WITH due AS (
          SELECT p.id
            FROM people p
           WHERE p.deleted_at IS NOT NULL
             AND p.provider_deleted_at IS NOT NULL
             AND p.provider_deleted_at <= ${before}::timestamptz
             AND p.clerk_user_id IS NOT NULL
           ORDER BY p.provider_deleted_at ASC, p.id ASC
           LIMIT ${limit}
             FOR UPDATE OF p SKIP LOCKED
        )
        UPDATE people u
           SET clerk_user_id = NULL, updated_at = now()
          FROM due
         WHERE u.id = due.id
           AND u.deleted_at IS NOT NULL
           AND u.provider_deleted_at IS NOT NULL
           AND u.provider_deleted_at <= ${before}::timestamptz
     RETURNING u.id`,
  );
  return (res.rows as Array<{ id: unknown }>).map((row) => String(row.id));
}

// ---------------------------------------------------------------------------
// An embed grant's person
// ---------------------------------------------------------------------------

/** How many times a person is made or looked for by its e-mail before giving up. */
const PERSON_BY_EMAIL_ATTEMPTS = 3;

/**
 * The person of this e-mail (ignoring case), created with `id`, `name` and
 * `createdAt` when there is none. Without an e-mail, always a new person of
 * its own. Returns the person's id.
 *
 * A person found is held until the caller's commit (`FOR KEY SHARE`), read
 * by its e-mail as the row is when the lock is given: the deletion of an
 * account locks the person's row first, so a caller that comes while one is
 * running waits for it, finds that nobody has the e-mail any more and makes
 * a new person, instead of giving a membership to a person just deleted.
 * And a deletion that comes after waits for the caller's commit, and sees
 * the membership it made.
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
  for (let attempt = 0; attempt < PERSON_BY_EMAIL_ATTEMPTS; attempt++) {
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
      sql`SELECT id FROM people WHERE lower(email) = lower(${input.email}) LIMIT 1 FOR KEY SHARE`,
    );
    const found = existing.rows[0] as { id: unknown } | undefined;
    if (found) return String(found.id);
    // The person that had the e-mail lost it meanwhile (its account was
    // deleted, or its e-mail changed): the e-mail is free, try again.
  }
  throw errors.internal("team: the person of an e-mail could not be found");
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
