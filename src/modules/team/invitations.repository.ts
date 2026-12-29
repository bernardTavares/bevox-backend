/**
 * Repository of the invitations to an organization's team
 * (`membership_invitations`, `db/schema/team.ts`) and of the link between a
 * login and its person. Parameterized SQL with explicit columns; no static
 * `@db` import. Every read of a membership is scoped by its organization.
 *
 * An invitation is accepted in two places only, each for one membership of
 * one organization: a login coming into that organization
 * (`acceptInvitedMembership`) and a partner presenting the person there
 * (`acceptInvitedMembershipByPartner`). Linking a login to its person
 * (`linkLoginToPersonByEmail`) accepts nothing.
 *
 * No function here logs, and none puts a name or an e-mail in an error.
 */

import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db/client.js";
import type { TeamDbOrTx } from "@/modules/team/repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import { errors } from "@/shared/errors.js";
import { isModuleName, type ModuleName } from "@/shared/module-catalog.js";
import { isOrganizationRole, type OrganizationRole } from "@/shared/organization-roles.js";

type Db = ReturnType<typeof getDb>;

/** An invitation's status. */
export type InvitationStatus = "sent" | "not_sent" | "revoked" | "accepted" | "failed";

/** How an author is stored on a team row (`*_by_type`, the FAQ's convention). */
export type TeamAuthorType = "user" | "partner" | "partner_person" | "staff" | "system";
export interface TeamAuthorRef {
  type: TeamAuthorType;
  id: string | null;
}

/** A profile a membership can follow: its id, its role and its modules. */
export interface InviteProfile {
  id: string;
  role: OrganizationRole;
  /** The modules the catalog knows, as the platform profile or the stored row has them. */
  modules: Array<{ module: ModuleName; hidden: string[] }>;
}

/** A profile's stored modules, read leniently: a module the catalog does not know is left out. */
const storedModulesSchema = z.array(z.object({ module: z.string(), hidden: z.array(z.string()) }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The profile named by a platform key (`owner`, `admin`, `reception`,
 * `professional`) or by an id: a platform profile or one of this
 * organization. Null when it is none of these. With `lock: "share"`, the
 * row is held against a change until the commit (`FOR SHARE`): the role a
 * new membership gets is the profile's as it stays.
 */
export async function resolveInviteProfile(
  db: TeamDbOrTx,
  organizationId: string,
  profileKeyOrId: string,
  lock: "share" | null = null,
): Promise<InviteProfile | null> {
  const platform = PLATFORM_PROFILES.find((p) => p.key === profileKeyOrId);
  if (platform) {
    return {
      id: platform.id,
      role: platform.role,
      modules: platform.modules.map((entry) => ({
        module: entry.module,
        hidden: [...entry.hidden],
      })),
    };
  }
  if (!UUID.test(profileKeyOrId)) return null;
  const res = await db.execute(
    sql`SELECT id, role, modules FROM access_profiles
         WHERE id = ${profileKeyOrId}
           AND (organization_id = ${organizationId} OR organization_id IS NULL)
         LIMIT 1${lock === "share" ? sql` FOR SHARE` : sql``}`,
  );
  const row = res.rows[0] as { id: unknown; role: unknown; modules: unknown } | undefined;
  if (!row) return null;
  const role = String(row.role);
  if (!isOrganizationRole(role)) return null;
  const stored = storedModulesSchema.safeParse(row.modules);
  if (!stored.success) throw errors.internal("team: a stored access profile cannot be read");
  const modules: InviteProfile["modules"] = [];
  for (const entry of stored.data) {
    if (isModuleName(entry.module)) modules.push({ module: entry.module, hidden: entry.hidden });
  }
  return { id: String(row.id), role, modules };
}

/** Whether the organization exists and is not deleted. */
export async function organizationExists(db: TeamDbOrTx, organizationId: string): Promise<boolean> {
  if (!UUID.test(organizationId)) return false;
  const res = await db.execute(
    sql`SELECT 1 FROM organizations WHERE id = ${organizationId} AND status <> 'deleted' LIMIT 1`,
  );
  return res.rows.length > 0;
}

/**
 * The organization of a membership, whatever it is; null when unknown. Only
 * for the command line, which names a membership by its id alone.
 */
export async function organizationOfMembership(
  membershipId: string,
  db: TeamDbOrTx = getDb(),
): Promise<string | null> {
  if (!UUID.test(membershipId)) return null;
  const res = await db.execute(
    sql`SELECT organization_id FROM memberships WHERE id = ${membershipId} LIMIT 1`,
  );
  const row = res.rows[0] as { organization_id: unknown } | undefined;
  return row ? String(row.organization_id) : null;
}

/** A membership locked for a team action, with its person's e-mail. */
export interface LockedMembership {
  id: string;
  person_id: string;
  status: "invited" | "active" | "disabled";
  email: string | null;
}

function lockedOf(row: Record<string, unknown> | undefined): LockedMembership | null {
  if (!row) return null;
  return {
    id: String(row["id"]),
    person_id: String(row["person_id"]),
    status: row["status"] as LockedMembership["status"],
    email: row["email"] === null || row["email"] === undefined ? null : String(row["email"]),
  };
}

/** The membership of `organizationId` with this id, locked; null when unknown or another organization's. */
export async function lockMembership(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<LockedMembership | null> {
  if (!UUID.test(membershipId)) return null;
  const res = await db.execute(
    sql`SELECT m.id, m.person_id, m.status, p.email
          FROM memberships m
          JOIN people p ON p.id = m.person_id
         WHERE m.id = ${membershipId} AND m.organization_id = ${organizationId}
         FOR UPDATE OF m`,
  );
  return lockedOf(res.rows[0] as Record<string, unknown> | undefined);
}

/** The membership of this person in `organizationId`, locked; null when there is none. */
export async function lockPersonMembership(
  db: TeamDbOrTx,
  organizationId: string,
  personId: string,
): Promise<LockedMembership | null> {
  const res = await db.execute(
    sql`SELECT m.id, m.person_id, m.status, p.email
          FROM memberships m
          JOIN people p ON p.id = m.person_id
         WHERE m.person_id = ${personId} AND m.organization_id = ${organizationId}
         FOR UPDATE OF m`,
  );
  return lockedOf(res.rows[0] as Record<string, unknown> | undefined);
}

/**
 * Inserts an `invited` membership with this profile, adjustments (none by
 * default) and role, its status changed by the author.
 */
export async function insertInvitedMembership(
  db: TeamDbOrTx,
  input: {
    id: string;
    personId: string;
    organizationId: string;
    profileId: string;
    adjustments?: Record<string, unknown>;
    role: OrganizationRole;
    businessFunction: string | null;
    author: TeamAuthorRef;
    at: Date;
  },
): Promise<void> {
  const at = input.at.toISOString();
  await db.execute(
    sql`INSERT INTO memberships
            (id, person_id, organization_id, profile_id, adjustments, role, business_function,
             status, status_changed_at, status_changed_by_type, status_changed_by_id,
             created_at, updated_at)
        VALUES (${input.id}, ${input.personId}, ${input.organizationId}, ${input.profileId},
                ${JSON.stringify(input.adjustments ?? {})}::jsonb, ${input.role}::user_role,
                ${input.businessFunction},
                'invited'::user_status, ${at}::timestamptz, ${input.author.type},
                ${input.author.id}, ${at}::timestamptz, ${at}::timestamptz)`,
  );
}

/** The latest invitation of a membership that Clerk took (`sent`), or null. */
export async function latestSentInvitation(
  db: TeamDbOrTx,
  membershipId: string,
): Promise<{ id: string; clerk_invitation_id: string | null } | null> {
  const res = await db.execute(
    sql`SELECT id, clerk_invitation_id FROM membership_invitations
         WHERE membership_id = ${membershipId} AND status = 'sent'
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
  );
  const row = res.rows[0] as { id: unknown; clerk_invitation_id: unknown } | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    clerk_invitation_id:
      row.clerk_invitation_id === null || row.clerk_invitation_id === undefined
        ? null
        : String(row.clerk_invitation_id),
  };
}

/** Inserts an invitation row. */
export async function insertInvitation(
  db: TeamDbOrTx,
  input: {
    id: string;
    membershipId: string;
    organizationId: string;
    status: InvitationStatus;
    author: TeamAuthorRef;
    at: Date;
  },
): Promise<void> {
  const at = input.at.toISOString();
  await db.execute(
    sql`INSERT INTO membership_invitations
            (id, membership_id, organization_id, status, invited_by_type, invited_by_id,
             created_at, updated_at)
        VALUES (${input.id}, ${input.membershipId}, ${input.organizationId}, ${input.status},
                ${input.author.type}, ${input.author.id}, ${at}::timestamptz, ${at}::timestamptz)`,
  );
}

/** Records what Clerk did with an invitation row: its id when it took it, or the failure's code. */
export async function updateInvitation(
  db: TeamDbOrTx,
  id: string,
  change: { status: InvitationStatus; clerkInvitationId?: string; errorCode?: string | null },
): Promise<void> {
  await db.execute(
    sql`UPDATE membership_invitations
           SET status = ${change.status},
               clerk_invitation_id = COALESCE(${change.clerkInvitationId ?? null}::text,
                                              clerk_invitation_id),
               error_code = ${change.errorCode ?? null},
               updated_at = now()
         WHERE id = ${id}`,
  );
}

/**
 * Marks every invitation row of a membership that is still open (`sent`,
 * `not_sent`, `failed`) as `revoked`. Returns the rows that Clerk had taken,
 * with Clerk's id, so the caller revokes them there.
 */
export async function revokeOpenInvitations(
  db: TeamDbOrTx,
  membershipId: string,
): Promise<Array<{ id: string; clerk_invitation_id: string }>> {
  const res = await db.execute(
    sql`WITH still_open AS (
          SELECT id, status, clerk_invitation_id FROM membership_invitations
           WHERE membership_id = ${membershipId} AND status IN ('sent','not_sent','failed')
           FOR UPDATE
        ), revoked AS (
          UPDATE membership_invitations mi
             SET status = 'revoked', updated_at = now()
            FROM still_open o
           WHERE mi.id = o.id
       RETURNING mi.id
        )
        SELECT o.id, o.clerk_invitation_id
          FROM still_open o JOIN revoked r ON r.id = o.id
         WHERE o.status = 'sent' AND o.clerk_invitation_id IS NOT NULL
         ORDER BY o.id`,
  );
  return (res.rows as Array<{ id: unknown; clerk_invitation_id: unknown }>).map((r) => ({
    id: String(r.id),
    clerk_invitation_id: String(r.clerk_invitation_id),
  }));
}

/** Whether a partner's person points at this membership (it cannot be deleted then). */
export async function membershipHasPartnerPerson(
  db: TeamDbOrTx,
  membershipId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM partner_people WHERE membership_id = ${membershipId} LIMIT 1`,
  );
  return res.rows.length > 0;
}

/** Deletes a membership of `organizationId`. */
export async function deleteMembership(
  db: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<void> {
  await db.execute(
    sql`DELETE FROM memberships WHERE id = ${membershipId} AND organization_id = ${organizationId}`,
  );
}

// ---------------------------------------------------------------------------
// Activation: an invitation accepted
// ---------------------------------------------------------------------------

/** A membership that became active, and the invitation that was accepted with it (if any). */
export interface ActivatedMembership {
  membership_id: string;
  organization_id: string;
  invitation_id: string | null;
}

/** How an activation is recorded, and which invitation rows it accepts. */
interface ActivationOptions {
  /** Who changed the membership's status. */
  author: TeamAuthorRef;
  /** When; null takes the database clock. */
  at: Date | null;
  /**
   * `latest_sent`: the latest `sent` invitation of each membership (a login
   * came in through it). `all_open`: every open one (`sent`, `not_sent`,
   * `failed`): the person came in another way, and none of them is waiting
   * any more.
   */
  invitations: "latest_sent" | "all_open";
}

const SYSTEM_ACTIVATION: ActivationOptions = {
  author: { type: "system", id: null },
  at: null,
  invitations: "latest_sent",
};

/**
 * Turns the `invited` memberships that `where` selects (a condition on
 * `memberships`, aliased `m`) into `active`, changed by the author at the
 * time of `options`, with their `revision` up by one (a status change is a
 * write, whichever door it comes through), and their invitations that
 * `options` names into `accepted`, in one statement. Each activated
 * membership comes back with the latest invitation accepted with it (or
 * null). Its two callers each name one membership of one organization:
 * nothing activates a person's memberships as a set.
 */
async function activateInvited(
  db: TeamDbOrTx,
  where: SQL,
  options: ActivationOptions = SYSTEM_ACTIVATION,
): Promise<ActivatedMembership[]> {
  const at = options.at === null ? sql`now()` : sql`${options.at.toISOString()}::timestamptz`;
  const chosen =
    options.invitations === "latest_sent"
      ? sql`SELECT DISTINCT ON (mi.membership_id) mi.id
              FROM membership_invitations mi
              JOIN activated a ON a.id = mi.membership_id
             WHERE mi.status = 'sent'
             ORDER BY mi.membership_id, mi.created_at DESC, mi.id DESC`
      : sql`SELECT mi.id
              FROM membership_invitations mi
              JOIN activated a ON a.id = mi.membership_id
             WHERE mi.status IN ('sent','not_sent','failed')`;
  const res = await db.execute(
    sql`WITH activated AS (
          UPDATE memberships m
             SET status = 'active',
                 status_changed_at = ${at},
                 status_changed_by_type = ${options.author.type},
                 status_changed_by_id = ${options.author.id},
                 revision = m.revision + 1,
                 updated_at = ${at}
           WHERE m.status = 'invited' AND ${where}
       RETURNING m.id, m.organization_id
        ), chosen AS (
          ${chosen}
        ), accepted AS (
          UPDATE membership_invitations
             SET status = 'accepted', updated_at = ${at}
           WHERE id IN (SELECT id FROM chosen)
       RETURNING id, membership_id, created_at
        )
        SELECT a.id AS membership_id, a.organization_id,
               (SELECT acc.id FROM accepted acc
                 WHERE acc.membership_id = a.id
                 ORDER BY acc.created_at DESC, acc.id DESC
                 LIMIT 1) AS invitation_id
          FROM activated a
         ORDER BY a.id`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["membership_id"]),
    organization_id: String(r["organization_id"]),
    invitation_id:
      r["invitation_id"] === null || r["invitation_id"] === undefined
        ? null
        : String(r["invitation_id"]),
  }));
}

/** What linking a login to the person of its verified e-mail did. */
export type LinkOutcome =
  /** The login is now the person's. No membership changed. */
  | "linked"
  /** The person already had this login (another request linked it first). */
  | "already_linked"
  /** No person has this e-mail. */
  | "no_person"
  /** The person of this e-mail has another login. */
  | "person_has_other_login"
  /** Another person already has this login. */
  | "login_taken";

export interface LinkResult {
  outcome: LinkOutcome;
  person_id: string | null;
}

/**
 * Links the login to the person with this e-mail (ignoring case), only when
 * that person has no login and no other person has this one. One
 * transaction, and the person's row is the only one written.
 *
 * **Linking is not accepting.** No membership and no invitation changes
 * here: an invitation is accepted only when the person comes into its
 * organization (`acceptInvitedMembership`, or a partner presenting the
 * person). Whoever knows an address can invite it, so a first login must not
 * make the person a member of anything.
 *
 * `name`, when given, becomes the person's: it is the name its own login has
 * at the identity provider, and the one stored until now was typed by
 * whoever invited the person. It is written with the login, so only by the
 * request that links: a person that already has a login is not renamed here.
 */
export async function linkLoginToPersonByEmail(
  input: { clerkUserId: string; email: string; name?: string | null },
  db: Db = getDb(),
): Promise<LinkResult> {
  return db.transaction(async (tx) => {
    const found = await tx.execute(
      sql`SELECT id, clerk_user_id FROM people
           WHERE lower(email) = lower(${input.email})
           LIMIT 1
           FOR UPDATE`,
    );
    const person = found.rows[0] as { id: unknown; clerk_user_id: unknown } | undefined;
    if (!person) return { outcome: "no_person", person_id: null };
    const personId = String(person.id);
    if (person.clerk_user_id !== null && person.clerk_user_id !== undefined) {
      const outcome =
        String(person.clerk_user_id) === input.clerkUserId
          ? "already_linked"
          : "person_has_other_login";
      return { outcome, person_id: personId };
    }

    const linked = await tx.execute(
      sql`UPDATE people
             SET clerk_user_id = ${input.clerkUserId},
                 name = COALESCE(${input.name ?? null}::text, name),
                 updated_at = now()
           WHERE id = ${personId}
             AND clerk_user_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM people o WHERE o.clerk_user_id = ${input.clerkUserId})
       RETURNING id`,
    );
    if (linked.rows.length === 0) return { outcome: "login_taken", person_id: personId };
    return { outcome: "linked", person_id: personId };
  });
}

/**
 * The `invited` membership of a login's own person in `organizationId`
 * becomes `active` (by `system`) when it has an open invitation (`sent`,
 * `not_sent` or `failed`): the person accepted it by coming in with the
 * login. Its latest `sent` invitation becomes `accepted`. Null when nothing
 * was activated (no open invitation, or not `invited` any more). One
 * transaction; `onActivated` runs in it.
 */
export async function acceptInvitedMembership(
  input: { organizationId: string; membershipId: string },
  onActivated: (tx: TeamDbOrTx, activated: ActivatedMembership) => Promise<void> = async () =>
    undefined,
  db: Db = getDb(),
): Promise<ActivatedMembership | null> {
  return db.transaction(async (tx) => {
    const rows = await activateInvited(
      tx,
      sql`m.id = ${input.membershipId}
          AND m.organization_id = ${input.organizationId}
          AND EXISTS (
            SELECT 1 FROM membership_invitations oi
             WHERE oi.membership_id = m.id
               AND oi.status IN ('sent','not_sent','failed')
          )`,
    );
    const activated = rows[0] ?? null;
    if (activated) await onActivated(tx, activated);
    return activated;
  });
}

/**
 * A partner presents the person of an `invited` membership of
 * `organizationId` (an embed grant): the presentation counts as the
 * acceptance. The membership becomes `active`, changed by the partner at
 * `at`, and every open invitation row of it (`sent`, `not_sent`, `failed`)
 * `accepted`. Runs in the caller's transaction. Null when the membership is
 * not `invited` (nothing changed).
 */
export async function acceptInvitedMembershipByPartner(
  db: TeamDbOrTx,
  input: { organizationId: string; membershipId: string; partnerId: string; at: Date },
): Promise<ActivatedMembership | null> {
  const rows = await activateInvited(
    db,
    sql`m.id = ${input.membershipId} AND m.organization_id = ${input.organizationId}`,
    {
      author: { type: "partner", id: input.partnerId },
      at: input.at,
      invitations: "all_open",
    },
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// The team of an organization, for the command line
// ---------------------------------------------------------------------------

/** A membership as the command line shows it. */
export interface TeamListRow {
  membership_id: string;
  status: string;
  role: string;
  profile_key: string | null;
  profile_name: string;
  email: string | null;
  invitation_status: string | null;
}

/** The memberships of an organization with their profile and latest invitation, the oldest first. */
export async function listTeamWithInvitations(
  organizationId: string,
  db: TeamDbOrTx = getDb(),
): Promise<TeamListRow[]> {
  const res = await db.execute(
    sql`SELECT m.id AS membership_id, m.status, m.role, ap.key AS profile_key,
               ap.name AS profile_name, p.email,
               (SELECT mi.status FROM membership_invitations mi
                 WHERE mi.membership_id = m.id
                 ORDER BY mi.created_at DESC, mi.id DESC
                 LIMIT 1) AS invitation_status
          FROM memberships m
          JOIN people p ON p.id = m.person_id
          JOIN access_profiles ap ON ap.id = m.profile_id
         WHERE m.organization_id = ${organizationId}
         ORDER BY m.created_at ASC, m.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    membership_id: String(r["membership_id"]),
    status: String(r["status"]),
    role: String(r["role"]),
    profile_key: r["profile_key"] === null ? null : String(r["profile_key"]),
    profile_name: String(r["profile_name"]),
    email: r["email"] === null || r["email"] === undefined ? null : String(r["email"]),
    invitation_status:
      r["invitation_status"] === null || r["invitation_status"] === undefined
        ? null
        : String(r["invitation_status"]),
  }));
}
