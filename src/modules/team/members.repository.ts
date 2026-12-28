/**
 * Repository of the team's routes (`service.ts`): the memberships of an
 * organization as the routes show them, the reads of a member's card, and
 * the writes of a change. Parameterized SQL with explicit columns; no static
 * `@db` import. Every read and write of a membership is scoped by its
 * organization: another organization's membership is never seen.
 *
 *  - `listMembers`: a page of memberships, with their person, profile and
 *    latest invitation, the oldest first; filters on the status, the
 *    profile, the business function (exact) and a prefix of the person's
 *    name (case-insensitive; never the e-mail).
 *  - `findMember`: one of them; `readMemberDoors`, `readMemberProfessional`
 *    and `listMemberInvitations`: what a card adds.
 *  - `lockMember`: a membership for a write, locked (`FOR UPDATE`).
 *  - `lockActiveOwners`: the organization's active owners, counted under the
 *    team's lock (below); never a person whose account was deleted.
 *  - `resolveProfile`: a profile by platform key or by id (held with
 *    `FOR SHARE` in a write).
 *  - `updateMember`, `updateMemberStatus`: the writes; each bumps `revision`.
 *  - `lockProfessional`, `lockLinkedProfessional`, `setProfessionalMembership`:
 *    the link of a membership to a professional of the organization (the
 *    calendar), each scoped by the organization.
 *  - `listTeamProfessionals`: the organization's professionals for the link,
 *    by name, each with the membership it is linked to; never their e-mail
 *    or phone, which the statement does not read.
 *  - `findPersonForStaff`, `listPersonMemberships`: the staff's search for a
 *    person, by exact e-mail (ignoring case) or id, and its memberships in
 *    every organization.
 *  - `listLoginMemberships`: a login's own read (`GET /api/v1/me`): the
 *    person's memberships in the organizations that are not deleted, each
 *    with its organization's status, whether it has an open invitation and
 *    whether the person was ever an active member there.
 *  - `lockPersonMemberships`, `readAccountDeletionFacts`,
 *    `endMembershipOfDeletedAccount`, `clearBusinessFunctions`: what the
 *    deletion of a person's account (`account-deletion.ts`) locks, reads and
 *    writes. They are by the person, across its organizations.
 *
 * **The team's lock.** A change that can take the last active owner away
 * (disable, cancel, an update that changes the role) takes a transaction
 * advisory lock keyed by the organization (`team_owners|<organization id>`)
 * before it counts the active owners, after it locked the membership it
 * changes: two such changes of one organization run one after the other, so
 * each one counts the owners the other left. The membership is always locked
 * first and the team's lock second, by every caller, so that two changes
 * never wait for each other in the opposite order. A write that reads an
 * access profile holds it between the two (`FOR SHARE`), and a change of a
 * profile (`profiles.repository.ts`) locks the memberships that follow it,
 * then the profile, then the team's lock: the same order.
 *
 * **Several organizations at once.** Only the deletion of an account takes
 * the team's lock of more than one organization in one transaction. Its
 * order, the same everywhere: the person's row; every membership of the
 * person, by membership id; the team's lock of each organization the person
 * is an active owner of, by organization id; the rows of those
 * organizations, by id. All the memberships come before the first team's
 * lock, and the organizations are taken in the order of their ids, so two
 * deletions never wait for each other, and a deletion never holds a team's
 * lock while it waits for a membership.
 *
 * No function here logs, and none puts a name, an e-mail or a phone in an
 * error.
 */

import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db/client.js";
import type { InvitationStatus, TeamAuthorRef } from "@/modules/team/invitations.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { MembershipStatus, TeamDbOrTx } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";
import { prefixPattern } from "@/shared/like.js";
import { isModuleName, type ModuleName } from "@/shared/module-catalog.js";
import { isOrganizationRole, type OrganizationRole } from "@/shared/organization-roles.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An access profile as the team's routes need it. */
export interface TeamProfileRow {
  id: string;
  /** The platform profile's key; null for an organization's own profile. */
  key: string | null;
  name: string;
  role: OrganizationRole;
  /** The stored modules the catalog knows, as stored. */
  modules: Array<{ module: ModuleName; hidden: string[] }>;
}

/** A membership as the list and the card show it. */
export interface TeamMemberRow {
  membership_id: string;
  person_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  /** Whether the person has a login. */
  login_linked: boolean;
  role: OrganizationRole;
  status: MembershipStatus;
  business_function: string | null;
  revision: number;
  created_at: Date;
  /** As stored: checked by `validateAdjustments` before it is used. */
  adjustments: unknown;
  profile: TeamProfileRow;
  /** The status of the latest invitation row; null when none was ever sent. */
  invitation_status: InvitationStatus | null;
}

/** A partner that presents the person: its public id and its own id of the person. */
export interface TeamMemberDoor {
  partner_public_id: string;
  external_id: string;
}

/** The professional linked to a membership. */
export interface TeamMemberProfessional {
  id: string;
  name: string;
}

/** One invitation row of a membership. */
export interface TeamMemberInvitationRow {
  id: string;
  status: InvitationStatus;
  error_code: string | null;
  created_at: Date;
  invited_by_type: TeamAuthorRef["type"];
  invited_by_id: string | null;
}

/** A membership locked for a write: what the rules and the change need. */
export interface LockedTeamMember {
  membership_id: string;
  person_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
  profile_id: string;
  adjustments: unknown;
  business_function: string | null;
  revision: number;
}

/** The filters of the list. */
export interface TeamMemberFilters {
  status?: MembershipStatus;
  profile_id?: string;
  business_function?: string;
  /** A prefix of the person's name, case-insensitive. */
  q?: string;
}

/** A profile's stored modules, read leniently: the ones the catalog does not know are left out. */
const storedModulesSchema = z.array(z.object({ module: z.string(), hidden: z.array(z.string()) }));

function profileOf(row: Record<string, unknown>): TeamProfileRow {
  const role = String(row["profile_role"]);
  const modules = storedModulesSchema.safeParse(row["profile_modules"]);
  if (!isOrganizationRole(role) || !modules.success) {
    throw errors.internal("team: a stored access profile cannot be read");
  }
  const known: TeamProfileRow["modules"] = [];
  for (const entry of modules.data) {
    if (isModuleName(entry.module)) known.push({ module: entry.module, hidden: entry.hidden });
  }
  return {
    id: String(row["profile_id"]),
    key:
      row["profile_key"] === null || row["profile_key"] === undefined
        ? null
        : String(row["profile_key"]),
    name: String(row["profile_name"]),
    role,
    modules: known,
  };
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function dateOf(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function memberOf(row: Record<string, unknown>): TeamMemberRow {
  return {
    membership_id: String(row["membership_id"]),
    person_id: String(row["person_id"]),
    name: String(row["name"]),
    email: textOrNull(row["email"]),
    phone: textOrNull(row["phone"]),
    login_linked: row["login_linked"] === true,
    role: row["role"] as OrganizationRole,
    status: row["status"] as MembershipStatus,
    business_function: textOrNull(row["business_function"]),
    revision: Number(row["revision"]),
    created_at: dateOf(row["created_at"]),
    adjustments: row["adjustments"],
    profile: profileOf(row),
    invitation_status: textOrNull(row["invitation_status"]) as InvitationStatus | null,
  };
}

const MEMBER_COLUMNS = sql`m.id AS membership_id, m.person_id, p.name, p.email, p.phone,
  (p.clerk_user_id IS NOT NULL) AS login_linked, m.role, m.status, m.business_function,
  m.revision, m.created_at, m.adjustments,
  ap.id AS profile_id, ap.key AS profile_key, ap.name AS profile_name,
  ap.role AS profile_role, ap.modules AS profile_modules,
  (SELECT mi.status FROM membership_invitations mi
    WHERE mi.membership_id = m.id
    ORDER BY mi.created_at DESC, mi.id DESC
    LIMIT 1) AS invitation_status`;

const MEMBER_FROM = sql`FROM memberships m
  JOIN people p ON p.id = m.person_id
  JOIN access_profiles ap ON ap.id = m.profile_id`;

function whereOf(organizationId: string, filters: TeamMemberFilters): SQL {
  const parts: SQL[] = [sql`m.organization_id = ${organizationId}`];
  if (filters.status !== undefined) parts.push(sql`m.status = ${filters.status}::user_status`);
  if (filters.profile_id !== undefined) parts.push(sql`m.profile_id = ${filters.profile_id}`);
  if (filters.business_function !== undefined) {
    parts.push(sql`m.business_function = ${filters.business_function}`);
  }
  if (filters.q !== undefined) {
    parts.push(sql`lower(p.name) LIKE lower(${prefixPattern(filters.q)}) ESCAPE '\\'`);
  }
  return sql.join(parts, sql` AND `);
}

/** A page of the organization's memberships, the oldest first, and how many match. */
export async function listMembers(
  organizationId: string,
  filters: TeamMemberFilters,
  page: number,
  perPage: number,
  db: TeamDbOrTx = getDb(),
): Promise<{ rows: TeamMemberRow[]; total: number }> {
  const where = whereOf(organizationId, filters);
  const counted = await db.execute(
    sql`SELECT count(*)::int AS total ${MEMBER_FROM} WHERE ${where}`,
  );
  const total = Number((counted.rows[0] as { total: unknown } | undefined)?.total ?? 0);
  const res = await db.execute(
    sql`SELECT ${MEMBER_COLUMNS} ${MEMBER_FROM}
         WHERE ${where}
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
  );
  return { rows: (res.rows as Array<Record<string, unknown>>).map(memberOf), total };
}

/** A membership of the organization as the routes show it, or null (unknown or another's). */
export async function findMember(
  organizationId: string,
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<TeamMemberRow | null> {
  if (!UUID.test(membershipId)) return null;
  const res = await db.execute(
    sql`SELECT ${MEMBER_COLUMNS} ${MEMBER_FROM}
         WHERE m.id = ${membershipId} AND m.organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? memberOf(row) : null;
}

/** Each partner that presents the person of this membership, by public id. */
export async function readMemberDoors(
  organizationId: string,
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<TeamMemberDoor[]> {
  const res = await db.execute(
    sql`SELECT pa.public_id, pp.external_id
          FROM partner_people pp
          JOIN partners pa ON pa.id = pp.partner_id
         WHERE pp.membership_id = ${membershipId}
           AND pp.organization_id = ${organizationId}
         ORDER BY pa.public_id ASC, pp.external_id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    partner_public_id: String(r["public_id"]),
    external_id: String(r["external_id"]),
  }));
}

/** The professional linked to this membership, or null. */
export async function readMemberProfessional(
  organizationId: string,
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<TeamMemberProfessional | null> {
  const res = await db.execute(
    sql`SELECT id, name FROM professionals
         WHERE membership_id = ${membershipId} AND organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as { id: unknown; name: unknown } | undefined;
  return row ? { id: String(row.id), name: String(row.name) } : null;
}

/** The invitation rows of this membership, the newest first. */
export async function listMemberInvitations(
  organizationId: string,
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<TeamMemberInvitationRow[]> {
  const res = await db.execute(
    sql`SELECT id, status, error_code, created_at, invited_by_type, invited_by_id
          FROM membership_invitations
         WHERE membership_id = ${membershipId} AND organization_id = ${organizationId}
         ORDER BY created_at DESC, id DESC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r["id"]),
    status: String(r["status"]) as InvitationStatus,
    error_code: textOrNull(r["error_code"]),
    created_at: dateOf(r["created_at"]),
    invited_by_type: String(r["invited_by_type"]) as TeamAuthorRef["type"],
    invited_by_id: textOrNull(r["invited_by_id"]),
  }));
}

/** A membership of the organization, locked for a write; null when unknown or another's. */
export async function lockMember(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<LockedTeamMember | null> {
  if (!UUID.test(membershipId)) return null;
  const res = await db.execute(
    sql`SELECT id, person_id, role, status, profile_id, adjustments, business_function, revision
          FROM memberships
         WHERE id = ${membershipId} AND organization_id = ${organizationId}
         FOR UPDATE`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    membership_id: String(row["id"]),
    person_id: String(row["person_id"]),
    role: row["role"] as OrganizationRole,
    status: row["status"] as MembershipStatus,
    profile_id: String(row["profile_id"]),
    adjustments: row["adjustments"],
    business_function: textOrNull(row["business_function"]),
    revision: Number(row["revision"]),
  };
}

/**
 * Takes the team's lock of the organization (a transaction advisory lock,
 * released at the commit or the rollback) and returns the ids of its active
 * owners, read under it. Call it after locking the membership the change is
 * about.
 *
 * **A person whose account was deleted is never an active owner**, whatever
 * its membership says. Somebody may enable such a membership again (it then
 * serves the person a partner presents, and nothing else: the deleted
 * person's own login reaches no organization), and it must not be what keeps
 * the last real owner from being counted as the last.
 */
export async function lockActiveOwners(db: TeamDbOrTx, organizationId: string): Promise<string[]> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`team_owners|${organizationId}`}))`);
  const res = await db.execute(
    sql`SELECT m.id
          FROM memberships m
          JOIN people p ON p.id = m.person_id
         WHERE m.organization_id = ${organizationId}
           AND m.status = 'active'
           AND m.role = 'owner'
           AND p.deleted_at IS NULL
         ORDER BY m.id`,
  );
  return (res.rows as Array<{ id: unknown }>).map((r) => String(r.id));
}

/**
 * The profile named by a platform key (`owner`, `admin`, `reception`,
 * `professional`) or by an id: a platform profile or one of this
 * organization. Null when it is none of these. With `lock: "share"` (a
 * write), the row is held against a change until the commit (`FOR SHARE`),
 * after the membership's row lock: a change of the profile running at the
 * same time either sees the membership's new values or waits for them.
 */
export async function resolveProfile(
  db: TeamDbOrTx,
  organizationId: string,
  keyOrId: string,
  lock: "share" | null = null,
): Promise<TeamProfileRow | null> {
  const platform = PLATFORM_PROFILES.find((p) => p.key === keyOrId);
  const id = platform ? platform.id : keyOrId;
  if (!UUID.test(id)) return null;
  const res = await db.execute(
    sql`SELECT id AS profile_id, key AS profile_key, name AS profile_name,
               role AS profile_role, modules AS profile_modules
          FROM access_profiles
         WHERE id = ${id}
           AND (organization_id = ${organizationId} OR organization_id IS NULL)
         LIMIT 1${lock === "share" ? sql` FOR SHARE` : sql``}`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? profileOf(row) : null;
}

/** Writes a membership's profile, adjustments, role and business function; bumps its revision. */
export async function updateMember(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
  change: {
    profileId: string;
    adjustments: Record<string, unknown>;
    role: OrganizationRole;
    businessFunction: string | null;
  },
): Promise<void> {
  await db.execute(
    sql`UPDATE memberships
           SET profile_id = ${change.profileId},
               adjustments = ${JSON.stringify(change.adjustments)}::jsonb,
               role = ${change.role}::user_role,
               business_function = ${change.businessFunction},
               revision = revision + 1,
               updated_at = now()
         WHERE id = ${membershipId} AND organization_id = ${organizationId}`,
  );
}

/** Writes a membership's status, changed by the author now; bumps its revision. */
export async function updateMemberStatus(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
  status: Exclude<MembershipStatus, "invited">,
  author: TeamAuthorRef,
): Promise<void> {
  await db.execute(
    sql`UPDATE memberships
           SET status = ${status}::user_status,
               status_changed_at = now(),
               status_changed_by_type = ${author.type},
               status_changed_by_id = ${author.id},
               revision = revision + 1,
               updated_at = now()
         WHERE id = ${membershipId} AND organization_id = ${organizationId}`,
  );
}

// ---------------------------------------------------------------------------
// The link to the calendar: a professional of the organization
// ---------------------------------------------------------------------------

/** A professional of the organization, locked for a link, and the membership it is linked to. */
export interface LockedProfessional {
  id: string;
  membership_id: string | null;
}

/**
 * A professional of the organization, locked for a write (`FOR UPDATE`);
 * null when unknown or another organization's. Taken after the membership's
 * row lock.
 */
export async function lockProfessional(
  db: TeamDbOrTx,
  organizationId: string,
  professionalId: string,
): Promise<LockedProfessional | null> {
  if (!UUID.test(professionalId)) return null;
  const res = await db.execute(
    sql`SELECT id, membership_id FROM professionals
         WHERE id = ${professionalId} AND organization_id = ${organizationId}
         FOR UPDATE`,
  );
  const row = res.rows[0] as { id: unknown; membership_id: unknown } | undefined;
  return row ? { id: String(row.id), membership_id: textOrNull(row.membership_id) } : null;
}

/** The professional linked to this membership, locked (`FOR UPDATE`); its id or null. */
export async function lockLinkedProfessional(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT id FROM professionals
         WHERE membership_id = ${membershipId} AND organization_id = ${organizationId}
         FOR UPDATE`,
  );
  const row = res.rows[0] as { id: unknown } | undefined;
  return row ? String(row.id) : null;
}

/** Links a professional of the organization to a membership, or unlinks it (null). */
export async function setProfessionalMembership(
  db: TeamDbOrTx,
  organizationId: string,
  professionalId: string,
  membershipId: string | null,
): Promise<void> {
  await db.execute(
    sql`UPDATE professionals
           SET membership_id = ${membershipId}, updated_at = now()
         WHERE id = ${professionalId} AND organization_id = ${organizationId}`,
  );
}

/** The kinds of professional of the calendar (`professional_role_type`). */
export type ProfessionalRoleType = "provider" | "operator" | "provider_operator";

/**
 * A professional of the organization as the team's list shows it: what a
 * link needs, and never its e-mail or phone.
 */
export interface TeamProfessionalRow {
  id: string;
  name: string;
  role_type: ProfessionalRoleType;
  is_active: boolean;
  is_bookable: boolean;
  /** The membership it is linked to; null when it is free. */
  membership_id: string | null;
}

/**
 * The organization's professionals, by name (ignoring case), each with the
 * membership it is linked to; with `unlinkedOnly`, only those linked to none.
 * No page: an organization has few professionals.
 */
export async function listTeamProfessionals(
  organizationId: string,
  filters: { unlinkedOnly?: boolean },
  db: TeamDbOrTx = getDb(),
): Promise<TeamProfessionalRow[]> {
  const unlinked = filters.unlinkedOnly === true ? sql` AND membership_id IS NULL` : sql``;
  const res = await db.execute(
    sql`SELECT id, name, role_type, is_active, is_bookable, membership_id
          FROM professionals
         WHERE organization_id = ${organizationId}${unlinked}
         ORDER BY lower(name) ASC, id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r["id"]),
    name: String(r["name"]),
    role_type: String(r["role_type"]) as ProfessionalRoleType,
    is_active: r["is_active"] === true,
    is_bookable: r["is_bookable"] === true,
    membership_id: textOrNull(r["membership_id"]),
  }));
}

// ---------------------------------------------------------------------------
// The staff's search for a person, across the organizations
// ---------------------------------------------------------------------------

/** A person as the staff's search finds it. */
export interface StaffPersonRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  login_linked: boolean;
}

/** One membership of the person, in any organization. */
export interface StaffPersonMembershipRow {
  organization_id: string;
  organization_name: string;
  membership_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
  business_function: string | null;
  /** As stored: checked by `validateAdjustments` before it is used. */
  adjustments: unknown;
  profile: TeamProfileRow;
}

/**
 * The person with this e-mail (exact, ignoring case) or this id; null when
 * there is none. Never a partial match.
 */
export async function findPersonForStaff(
  by: { email: string } | { personId: string },
  db: TeamDbOrTx = getDb(),
): Promise<StaffPersonRow | null> {
  if ("personId" in by && !UUID.test(by.personId)) return null;
  const where = "email" in by ? sql`lower(email) = lower(${by.email})` : sql`id = ${by.personId}`;
  const res = await db.execute(
    sql`SELECT id, name, email, phone, (clerk_user_id IS NOT NULL) AS login_linked
          FROM people
         WHERE ${where}
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    email: textOrNull(row["email"]),
    phone: textOrNull(row["phone"]),
    login_linked: row["login_linked"] === true,
  };
}

/** Every membership of the person, in every organization, by organization name. */
export async function listPersonMemberships(
  personId: string,
  db: TeamDbOrTx = getDb(),
): Promise<StaffPersonMembershipRow[]> {
  const res = await db.execute(
    sql`SELECT m.organization_id, o.name AS organization_name, m.id AS membership_id,
               m.role, m.status, m.business_function, m.adjustments,
               ap.id AS profile_id, ap.key AS profile_key, ap.name AS profile_name,
               ap.role AS profile_role, ap.modules AS profile_modules
          FROM memberships m
          JOIN organizations o ON o.id = m.organization_id
          JOIN access_profiles ap ON ap.id = m.profile_id
         WHERE m.person_id = ${personId}
         ORDER BY lower(o.name) ASC, m.organization_id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    organization_id: String(r["organization_id"]),
    organization_name: String(r["organization_name"]),
    membership_id: String(r["membership_id"]),
    role: r["role"] as OrganizationRole,
    status: r["status"] as MembershipStatus,
    business_function: textOrNull(r["business_function"]),
    adjustments: r["adjustments"],
    profile: profileOf(r),
  }));
}

// ---------------------------------------------------------------------------
// A login's own memberships, across the organizations (`GET /api/v1/me`)
// ---------------------------------------------------------------------------

/** An organization's status, as a login's own read shows it (a deleted one is never read). */
export type LoginOrganizationStatus = "active" | "suspended" | "disabled";

/** One membership of the person, in an organization that is not deleted. */
export interface LoginMembershipRow {
  membership_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
  business_function: string | null;
  /** As stored: checked by `validateAdjustments` before it is used. */
  adjustments: unknown;
  profile: TeamProfileRow;
  organization_id: string;
  organization_name: string;
  organization_status: LoginOrganizationStatus;
  /** Whether the membership has an open invitation (`sent`, `not_sent` or `failed`). */
  open_invitation: boolean;
  /**
   * Whether the person is or once was an active member there: true for an
   * `active` membership, false for an `invited` one, and for a `disabled`
   * one, whether it was active before (see `listLoginMemberships`).
   */
  ever_active: boolean;
}

/**
 * Every membership of the person, whatever its status, in every organization
 * that is not deleted, by organization name, each with whether it has an open
 * invitation and whether the person was ever an active member there. A read
 * only: nothing is locked or written. Which of them a login sees, and which
 * count, are the caller's rules.
 *
 * **Whether a `disabled` membership was ever active** is read from what its
 * invitation left, since the membership's row does not say what it was
 * before:
 *
 *  - no invitation row at all: it was never an invitation (the partner's
 *    door, the person's own sign-up, a membership brought from `users`), so
 *    it was made active;
 *  - an invitation row `accepted`, or the audit event
 *    `team.invitation_accepted` of the membership: the invitation was
 *    accepted. Every acceptance writes the event in its own transaction, and
 *    has since invitations exist; the row alone would miss an acceptance
 *    whose invitation was never sent (`not_sent`, `failed`);
 *  - otherwise it was disabled while still an invitation, which only a login
 *    deleted at the identity provider did, before that stopped touching
 *    invitations.
 */
export async function listLoginMemberships(
  personId: string,
  db: TeamDbOrTx = getDb(),
): Promise<LoginMembershipRow[]> {
  const res = await db.execute(
    sql`SELECT m.id AS membership_id, m.role, m.status, m.business_function, m.adjustments,
               ap.id AS profile_id, ap.key AS profile_key, ap.name AS profile_name,
               ap.role AS profile_role, ap.modules AS profile_modules,
               o.id AS organization_id, o.name AS organization_name,
               o.status AS organization_status,
               EXISTS (
                 SELECT 1 FROM membership_invitations mi
                  WHERE mi.membership_id = m.id
                    AND mi.status IN ('sent','not_sent','failed')
               ) AS open_invitation,
               CASE
                 WHEN m.status = 'active' THEN true
                 WHEN m.status = 'invited' THEN false
                 ELSE NOT EXISTS (
                        SELECT 1 FROM membership_invitations mi WHERE mi.membership_id = m.id
                      )
                      OR EXISTS (
                        SELECT 1 FROM membership_invitations mi
                         WHERE mi.membership_id = m.id AND mi.status = 'accepted'
                      )
                      OR EXISTS (
                        SELECT 1 FROM audit_events ae
                         WHERE ae.entity_type = 'membership'
                           AND ae.entity_id = m.id
                           AND ae.organization_id = m.organization_id
                           AND ae.action = 'team.invitation_accepted'
                      )
               END AS ever_active
          FROM memberships m
          JOIN organizations o ON o.id = m.organization_id
          JOIN access_profiles ap ON ap.id = m.profile_id
         WHERE m.person_id = ${personId}
           AND o.status <> 'deleted'
         ORDER BY lower(o.name) ASC, o.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["membership_id"]),
    role: r["role"] as OrganizationRole,
    status: r["status"] as MembershipStatus,
    business_function: textOrNull(r["business_function"]),
    adjustments: r["adjustments"],
    profile: profileOf(r),
    organization_id: String(r["organization_id"]),
    organization_name: String(r["organization_name"]),
    organization_status: String(r["organization_status"]) as LoginOrganizationStatus,
    open_invitation: r["open_invitation"] === true,
    ever_active: r["ever_active"] === true,
  }));
}

// ---------------------------------------------------------------------------
// The deletion of a person's account, across its organizations
// ---------------------------------------------------------------------------

/** A membership of the person, locked for the deletion of its account. */
export interface LockedPersonMembership {
  membership_id: string;
  organization_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
}

/**
 * Every membership of the person, whatever its status and its organization,
 * locked until the end of the transaction (`FOR UPDATE`), in the order of
 * their ids. Call it with the person's row locked: no membership of the
 * person is made meanwhile. A change another transaction is making to one of
 * them is waited for, and the row comes back as that change left it.
 */
export async function lockPersonMemberships(
  db: TeamDbOrTx,
  personId: string,
): Promise<LockedPersonMembership[]> {
  const res = await db.execute(
    sql`SELECT id AS membership_id, organization_id, role, status
          FROM memberships
         WHERE person_id = ${personId}
         ORDER BY id
           FOR UPDATE`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["membership_id"]),
    organization_id: String(r["organization_id"]),
    role: r["role"] as OrganizationRole,
    status: r["status"] as MembershipStatus,
  }));
}

/**
 * What the deletion of a person's account needs to know about one of its
 * memberships: ids, codes, counts and the organization's name, never the name
 * of a person, an e-mail or a phone. Of another person only one thing is
 * read: whether its account was deleted, for the count of the other owners.
 */
export interface AccountDeletionFactRow {
  membership_id: string;
  organization_id: string;
  organization_name: string;
  /** `active`, `suspended`, `disabled` or `deleted`. */
  organization_status: string;
  /** Whether the organization belongs to a partner. */
  partner_owned: boolean;
  /** The membership's effective role, as stored. */
  role: OrganizationRole;
  status: MembershipStatus;
  /**
   * The organization's other active memberships with the role `owner`, of
   * people whose account is not deleted: a deleted person is never an active
   * owner (`lockActiveOwners`).
   */
  other_active_owners: number;
  /** The organization's other active memberships, owners included. */
  other_active_members: number;
  /** Whether the membership has an open invitation (`sent`, `not_sent` or `failed`). */
  open_invitation: boolean;
  /** Whether a partner's person points at the membership (it cannot be deleted then). */
  partner_person: boolean;
}

/**
 * Every membership of the person, in every organization whatever its status,
 * by organization name, with what its deletion's plan is made of. A read
 * only: nothing is locked here. The deletion calls it after its locks (so
 * what it reads cannot change before its commit), and the preview of a
 * deletion calls it with none.
 */
export async function readAccountDeletionFacts(
  db: TeamDbOrTx,
  personId: string,
): Promise<AccountDeletionFactRow[]> {
  const res = await db.execute(
    sql`SELECT m.id AS membership_id, m.organization_id, m.role, m.status,
               o.name AS organization_name, o.status AS organization_status,
               (o.partner_id IS NOT NULL) AS partner_owned,
               (SELECT count(*)::int
                  FROM memberships x
                  JOIN people xp ON xp.id = x.person_id
                 WHERE x.organization_id = m.organization_id
                   AND x.status = 'active' AND x.role = 'owner' AND x.id <> m.id
                   AND xp.deleted_at IS NULL
               ) AS other_active_owners,
               (SELECT count(*)::int FROM memberships x
                 WHERE x.organization_id = m.organization_id
                   AND x.status = 'active' AND x.id <> m.id
               ) AS other_active_members,
               EXISTS (
                 SELECT 1 FROM membership_invitations mi
                  WHERE mi.membership_id = m.id
                    AND mi.status IN ('sent','not_sent','failed')
               ) AS open_invitation,
               EXISTS (
                 SELECT 1 FROM partner_people pp WHERE pp.membership_id = m.id
               ) AS partner_person
          FROM memberships m
          JOIN organizations o ON o.id = m.organization_id
         WHERE m.person_id = ${personId}
         ORDER BY lower(o.name) ASC, o.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["membership_id"]),
    organization_id: String(r["organization_id"]),
    organization_name: String(r["organization_name"]),
    organization_status: String(r["organization_status"]),
    partner_owned: r["partner_owned"] === true,
    role: r["role"] as OrganizationRole,
    status: r["status"] as MembershipStatus,
    other_active_owners: Number(r["other_active_owners"]),
    other_active_members: Number(r["other_active_members"]),
    open_invitation: r["open_invitation"] === true,
    partner_person: r["partner_person"] === true,
  }));
}

/**
 * Ends an `active` membership of a person whose account is deleted:
 * `disabled`, changed by the author now, what the person did there
 * (`business_function`) erased, its `revision` up by one. Returns whether the
 * membership was ended: false when it was not `active` any more.
 */
export async function endMembershipOfDeletedAccount(
  db: TeamDbOrTx,
  input: { organizationId: string; membershipId: string; author: TeamAuthorRef },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE memberships
           SET status = 'disabled',
               status_changed_at = now(),
               status_changed_by_type = ${input.author.type},
               status_changed_by_id = ${input.author.id},
               business_function = NULL,
               revision = revision + 1,
               updated_at = now()
         WHERE id = ${input.membershipId}
           AND organization_id = ${input.organizationId}
           AND status = 'active'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Erases what the person did in each organization (`business_function`) from
 * every membership of the person that still has one, each `revision` up by
 * one: the memberships already disabled, and an invitation that could not be
 * cancelled. Returns how many were written.
 */
export async function clearBusinessFunctions(db: TeamDbOrTx, personId: string): Promise<number> {
  const res = await db.execute(
    sql`UPDATE memberships
           SET business_function = NULL, revision = revision + 1, updated_at = now()
         WHERE person_id = ${personId}
           AND business_function IS NOT NULL
     RETURNING id`,
  );
  return res.rows.length;
}
