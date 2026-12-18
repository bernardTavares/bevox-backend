/**
 * Integration helper — the people of an organization's team, written straight
 * to Postgres for a test: a person and its membership (`seedMember`), a change
 * of role or status (`setMemberRole`, `setMemberStatus`), and the clean-up of
 * every team row a file made (`clearTeam`).
 *
 * A Bevox login reaches the server in these tests through its test seam
 * (`x-test-clerk-user` and `x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true) as `TEST_LOGIN_CLERK_USER` unless
 * `x-test-clerk-user` names another login. Every organization route lets it
 * in only with an active membership in the organization of the path (the
 * organization header stands for the token's claim, read only by the routes
 * without an organization in the path); its role there is the membership's.
 * The membership's id is the login's author id in that organization.
 *
 * Every value is synthetic. The four platform profiles come from migration
 * 0037 and are never deleted here.
 */
import type pg from "pg";

import {
  PLATFORM_PROFILE_IDS,
  PLATFORM_PROFILE_KEY_BY_ROLE,
} from "@/modules/team/platform-profiles.js";
import { isOrganizationRole } from "@/shared/organization-roles.js";

/** The login id of the test seam's login. */
export const TEST_LOGIN_CLERK_USER = "test_clerk_user";

export type MemberStatus = "invited" | "active" | "disabled";

export interface SeedMemberInput {
  organizationId: string;
  /** One of the four organization roles. */
  role: string;
  /** Default `active`. */
  status?: MemberStatus;
  /** Default none. A person with this e-mail (ignoring case) is reused. */
  email?: string | null;
  /** Default `Test User`; used only when the person is new. */
  name?: string;
  /**
   * The person's login. Default: the test seam's login; null for a person
   * without one. A person with this login is reused, so one login can be a
   * member of several organizations.
   */
  clerkUserId?: string | null;
}

export interface SeededMember {
  personId: string;
  membershipId: string;
  clerkUserId: string | null;
}

/** A membership, by its id or by the login and organization. */
export type MemberTarget = string | { organizationId: string; clerkUserId?: string };

function profileOf(role: string): string {
  if (!isOrganizationRole(role)) throw new Error(`Not an organization role: ${role}`);
  return PLATFORM_PROFILE_IDS[PLATFORM_PROFILE_KEY_BY_ROLE[role]];
}

async function findPerson(
  pool: pg.Pool,
  clerkUserId: string | null,
  email: string | null,
): Promise<string | null> {
  if (clerkUserId !== null) {
    const res = await pool.query<{ id: string }>(`SELECT id FROM people WHERE clerk_user_id = $1`, [
      clerkUserId,
    ]);
    if (res.rows[0]) return res.rows[0].id;
  }
  if (email !== null) {
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM people WHERE lower(email) = lower($1)`,
      [email],
    );
    if (res.rows[0]) return res.rows[0].id;
  }
  return null;
}

/**
 * A person (found by login or e-mail, created otherwise) and its membership
 * in the organization, with the platform profile of the role, that role and
 * the status. Returns the ids.
 */
export async function seedMember(pool: pg.Pool, input: SeedMemberInput): Promise<SeededMember> {
  const clerkUserId = input.clerkUserId === undefined ? TEST_LOGIN_CLERK_USER : input.clerkUserId;
  const email = input.email ?? null;
  const profileId = profileOf(input.role);

  let personId = await findPerson(pool, clerkUserId, email);
  if (personId === null) {
    const created = await pool.query<{ id: string }>(
      `INSERT INTO people (id, name, email, clerk_user_id)
       VALUES (gen_uuid_v7(), $1, $2, $3)
       RETURNING id`,
      [input.name ?? "Test User", email, clerkUserId],
    );
    personId = created.rows[0]!.id;
  }

  const membership = await pool.query<{ id: string }>(
    `INSERT INTO memberships (id, person_id, organization_id, profile_id, role, status)
     VALUES (gen_uuid_v7(), $1, $2, $3, $4::user_role, $5::user_status)
     RETURNING id`,
    [personId, input.organizationId, profileId, input.role, input.status ?? "active"],
  );
  return { personId, membershipId: membership.rows[0]!.id, clerkUserId };
}

function targetClause(target: MemberTarget, first: number): { where: string; params: string[] } {
  if (typeof target === "string") return { where: `id = $${first}`, params: [target] };
  return {
    where: `organization_id = $${first}
            AND person_id IN (SELECT id FROM people WHERE clerk_user_id = $${first + 1})`,
    params: [target.organizationId, target.clerkUserId ?? TEST_LOGIN_CLERK_USER],
  };
}

/** Gives a membership another role, with that role's platform profile and no adjustment. */
export async function setMemberRole(
  pool: pg.Pool,
  target: MemberTarget,
  role: string,
): Promise<void> {
  const { where, params } = targetClause(target, 3);
  await pool.query(
    `UPDATE memberships
        SET role = $1::user_role, profile_id = $2, adjustments = '{}'::jsonb, updated_at = now()
      WHERE ${where}`,
    [role, profileOf(role), ...params],
  );
}

/** Gives a membership another status. */
export async function setMemberStatus(
  pool: pg.Pool,
  target: MemberTarget,
  status: MemberStatus,
): Promise<void> {
  const { where, params } = targetClause(target, 2);
  await pool.query(
    `UPDATE memberships SET status = $1::user_status, updated_at = now() WHERE ${where}`,
    [status, ...params],
  );
}

export interface SeedPartnerPersonInput {
  partnerId: string;
  organizationId: string;
  /** The role of the membership (stored) and of the row (what the partner asked last). */
  role: string;
  /** The membership's status. Default `active`. */
  status?: MemberStatus;
  /** Default `ext-` and a random suffix. */
  externalId?: string;
}

export interface SeededPartnerPerson extends SeededMember {
  /** The `partner_people` row's id: an embed access token's subject. */
  partnerPersonId: string;
}

/**
 * A person a partner presents, as a grant leaves it: a person of its own
 * (no login, no e-mail), its membership in the organization with the role's
 * platform profile, and the `partner_people` row linked to it.
 */
export async function seedPartnerPerson(
  pool: pg.Pool,
  input: SeedPartnerPersonInput,
): Promise<SeededPartnerPerson> {
  const member = await seedMember(pool, {
    organizationId: input.organizationId,
    role: input.role,
    status: input.status ?? "active",
    clerkUserId: null,
    name: "Test Partner Person",
  });
  const row = await pool.query<{ id: string }>(
    `INSERT INTO partner_people
       (id, partner_id, organization_id, external_id, name, role, membership_id)
     VALUES (gen_uuid_v7(), $1, $2, $3, 'Test Partner Person', $4::user_role, $5)
     RETURNING id`,
    [
      input.partnerId,
      input.organizationId,
      input.externalId ?? `ext-${Math.random().toString(36).slice(2, 10)}`,
      input.role,
      member.membershipId,
    ],
  );
  return { ...member, partnerPersonId: row.rows[0]!.id };
}

/** Replaces a membership's adjustments over its profile. */
export async function setMemberAdjustments(
  pool: pg.Pool,
  membershipId: string,
  adjustments: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `UPDATE memberships SET adjustments = $1::jsonb, updated_at = now() WHERE id = $2`,
    [JSON.stringify(adjustments), membershipId],
  );
}

/**
 * Deletes every invitation, grant, partner's person, membership and person,
 * in the order their foreign keys need. The platform profiles stay.
 */
export async function clearTeam(pool: pg.Pool): Promise<void> {
  await pool.query(`DELETE FROM membership_invitations`);
  await pool.query(`DELETE FROM embed_grants`);
  await pool.query(`DELETE FROM partner_people`);
  await pool.query(`DELETE FROM memberships`);
  await pool.query(`DELETE FROM people`);
}
