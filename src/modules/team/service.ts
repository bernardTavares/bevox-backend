/**
 * The team's routes, behind the route table (`route-table.ts`): reading the
 * people of an organization, inviting, resending and cancelling, changing a
 * membership's profile, adjustments and business function, disabling and
 * enabling it, and a member reading its own membership (`me`).
 *
 * Every write asks the rules of the team (`team-policy.ts`), in its
 * transaction, with the membership locked:
 *
 *  - `mayChangeMember(actor, target, change)`: a refusal is 403 `FORBIDDEN`
 *    (`forbidden`: the actor does not manage the team) or 409
 *    `TEAM_INVALID_STATE` with `details.reason` `owner_only` or `self`;
 *  - for a disable, a cancel and an update that changes the effective role,
 *    `wouldLeaveNoOwner` with the organization's active owners counted under
 *    the team's lock (`lockActiveOwners`, an advisory lock of the
 *    organization taken after the membership's row lock): 409 `last_owner`.
 *
 * Then, in this order, what each change needs: a write on a membership takes
 * `base_revision`, the `revision` the caller read (409
 * `TEAM_VERSION_CONFLICT` with `details.current_revision` otherwise); a
 * disable or an enable of an `invited` membership is 409 `not_invited` (an
 * invitation is cancelled, not disabled); a change that changes nothing (a
 * patch to the values stored, a disable of a disabled membership, an enable
 * of an active one) writes nothing, no revision and no audit event, and
 * answers the membership as it is.
 *
 * Audit events, entity `membership`, ids and values of the access only (never
 * a name, an e-mail or a phone): `team.member_updated` (before and after:
 * profile id, adjustments, role, business function), `team.member_disabled`,
 * `team.member_enabled` (before and after: the status), and the invitations'
 * own (`invitations.ts`). A staff member's reason is recorded with each.
 *
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { type AuditAuthor, writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  type AccessAdjustments,
  effectiveAccess,
  type PartnerAccessRequest,
  validateAdjustments,
} from "./access.js";
import { cancel, type InvitationDeps, invite, resend, teamAuthorRef } from "./invitations.js";
import {
  findMember,
  listMemberInvitations,
  listMembers as listMemberRows,
  lockActiveOwners,
  lockMember,
  type LockedTeamMember,
  readMemberDoors,
  readMemberProfessional,
  resolveProfile,
  type TeamMemberRow,
  updateMember as writeMember,
  updateMemberStatus,
} from "./members.repository.js";
import type { TeamDbOrTx } from "./repository.js";
import type {
  TeamMemberCardView,
  TeamMeView,
  TeamMemberInviteBody,
  TeamMemberListFilters,
  TeamMemberPatchBody,
} from "./schemas.js";
import {
  effectiveRoleOf,
  mayChangeMember,
  type TeamActor,
  type TeamChange,
  teamRefusalError,
  type TeamTarget,
  wouldLeaveNoOwner,
} from "./team-policy.js";

/** Who calls a route of the team, as each mount builds it. */
export interface TeamCaller {
  /** The actor the rules judge. */
  actor: TeamActor;
  /** The author the audit trail and the team's rows record. */
  author: AuditAuthor;
  /** Staff only: why. Recorded with the change. */
  reason: string | null;
}

/**
 * The caller's own membership, for `me`: a login's, or the membership of a
 * partner's person with what the partner asked for it. A partner key has
 * none.
 */
export interface TeamSelf {
  membershipId: string;
  partnerRequest: PartnerAccessRequest | null;
}

/** The stored adjustments, checked; a stored value that does not pass is a server fault. */
function storedAdjustments(value: unknown): AccessAdjustments {
  const parsed = validateAdjustments.safeParse(value ?? {});
  if (!parsed.success) throw errors.internal("team: stored adjustments cannot be read");
  return parsed.data;
}

function targetOf(member: Pick<LockedTeamMember, "membership_id" | "role" | "status">): TeamTarget {
  return { membershipId: member.membership_id, role: member.role, status: member.status };
}

/** Throws the refusal of the rules, if any. */
function authorize(caller: TeamCaller, target: TeamTarget, change: TeamChange): void {
  const decision = mayChangeMember(caller.actor, target, change);
  if (!decision.allowed) {
    throw teamRefusalError(
      decision.reason,
      target.membershipId ? { membership_id: target.membershipId } : {},
    );
  }
}

/** Throws `last_owner` when the change takes the organization's last active owner away. */
async function checkOwners(
  tx: TeamDbOrTx,
  organizationId: string,
  target: TeamTarget,
  change: TeamChange,
): Promise<void> {
  const owners = await lockActiveOwners(tx, organizationId);
  if (wouldLeaveNoOwner(owners, target, change)) {
    throw teamRefusalError("last_owner", { membership_id: target.membershipId });
  }
}

/** The membership locked again in the caller's transaction; it was locked by its caller. */
async function lockedTarget(
  tx: TeamDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<LockedTeamMember> {
  const member = await lockMember(tx, organizationId, membershipId);
  if (!member) throw errors.notFound("Membership", membershipId);
  return member;
}

/** A JSON value with its object keys sorted: two equal values give the same text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listMembers(
  organizationId: string,
  filters: TeamMemberListFilters,
  page: number,
  perPage: number,
): Promise<{ rows: TeamMemberRow[]; total: number }> {
  return listMemberRows(organizationId, filters, page, perPage);
}

async function cardOf(organizationId: string, member: TeamMemberRow): Promise<TeamMemberCardView> {
  const adjustments = storedAdjustments(member.adjustments);
  const access = effectiveAccess({
    profile: { role: member.profile.role, modules: member.profile.modules },
    adjustments,
  });
  const [doors, professional, invitations] = await Promise.all([
    readMemberDoors(organizationId, member.membership_id),
    readMemberProfessional(organizationId, member.membership_id),
    listMemberInvitations(organizationId, member.membership_id),
  ]);
  return { member, adjustments, access, doors, professional, invitations };
}

/** A member's card; 404 for a membership that is not the organization's. */
export async function getMember(
  organizationId: string,
  membershipId: string,
): Promise<TeamMemberCardView> {
  const member = await findMember(organizationId, membershipId);
  if (!member) throw errors.notFound("Membership", membershipId);
  return cardOf(organizationId, member);
}

/**
 * The caller's own membership and its effective access: a partner's person
 * gets the access crossed with what the partner asked for it, the one the
 * role guard judges it by.
 */
export async function getMe(organizationId: string, self: TeamSelf): Promise<TeamMeView> {
  const member = await findMember(organizationId, self.membershipId);
  if (!member) throw errors.notFound("Membership", self.membershipId);
  const access = effectiveAccess({
    profile: { role: member.profile.role, modules: member.profile.modules },
    adjustments: storedAdjustments(member.adjustments),
    ...(self.partnerRequest ? { partnerRequest: self.partnerRequest } : {}),
  });
  return { member, access };
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

/**
 * Invites a person (`invite`), the rules asked in its transaction: a new
 * membership with the role its profile and adjustments give; a person already
 * `invited` there is a resend, judged on the membership as it is. Answers the
 * membership's card.
 */
export async function inviteMember(
  organizationId: string,
  body: TeamMemberInviteBody,
  caller: TeamCaller,
  deps?: InvitationDeps,
): Promise<TeamMemberCardView> {
  const result = await invite(
    organizationId,
    caller.author,
    {
      name: body.name,
      email: body.email,
      profileKeyOrId: body.profile,
      ...(body.business_function !== undefined ? { businessFunction: body.business_function } : {}),
      ...(body.adjustments !== undefined ? { adjustments: body.adjustments } : {}),
    },
    deps,
    caller.reason,
    async (tx, existing, role) => {
      if (existing) {
        const member = await lockedTarget(tx, organizationId, existing.id);
        authorize(caller, targetOf(member), { action: "resend" });
        return;
      }
      authorize(
        caller,
        { membershipId: "", role, status: "invited" },
        {
          action: "invite",
          newRole: role,
        },
      );
    },
  );
  return getMember(organizationId, result.membershipId);
}

/** Sends an `invited` membership's invitation again (`resend`). Answers the card. */
export async function resendInvitation(
  organizationId: string,
  membershipId: string,
  caller: TeamCaller,
  deps?: InvitationDeps,
): Promise<TeamMemberCardView> {
  await resend(organizationId, membershipId, caller.author, deps, {
    reason: caller.reason,
    authorize: async (tx, locked) => {
      const member = await lockedTarget(tx, organizationId, locked.id);
      authorize(caller, targetOf(member), { action: "resend" });
    },
  });
  return getMember(organizationId, membershipId);
}

/** Cancels an `invited` membership's invitation (`cancel`): the membership goes. */
export async function cancelInvitation(
  organizationId: string,
  membershipId: string,
  caller: TeamCaller,
  deps?: InvitationDeps,
): Promise<void> {
  await cancel(organizationId, membershipId, caller.author, deps, {
    reason: caller.reason,
    authorize: async (tx, locked) => {
      const member = await lockedTarget(tx, organizationId, locked.id);
      const target = targetOf(member);
      const change: TeamChange = { action: "cancel" };
      authorize(caller, target, change);
      await checkOwners(tx, organizationId, target, change);
    },
  });
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

/**
 * Changes a membership's profile, adjustments (the whole set) and business
 * function; the effective role is computed again (`effectiveRoleOf`). Answers
 * the card.
 */
export async function updateMember(
  organizationId: string,
  membershipId: string,
  patch: TeamMemberPatchBody,
  caller: TeamCaller,
): Promise<TeamMemberCardView> {
  await getDb().transaction(async (tx) => {
    const current = await lockedTarget(tx, organizationId, membershipId);
    const profile = await resolveProfile(tx, organizationId, patch.profile ?? current.profile_id);
    if (!profile) throw errors.notFound("Access profile");
    const stored = storedAdjustments(current.adjustments);
    const adjustments: AccessAdjustments = patch.adjustments ?? stored;
    const businessFunction =
      patch.business_function === undefined ? current.business_function : patch.business_function;
    const role = effectiveRoleOf(profile, adjustments);

    const target = targetOf(current);
    const change: TeamChange = { action: "update", newRole: role };
    authorize(caller, target, change);
    if (patch.base_revision !== current.revision) {
      throw errors.teamVersionConflict(membershipId, current.revision);
    }
    const unchanged =
      profile.id === current.profile_id &&
      canonical(adjustments) === canonical(stored) &&
      businessFunction === current.business_function;
    if (unchanged) return;
    if (role !== current.role) await checkOwners(tx, organizationId, target, change);

    await writeMember(tx, organizationId, membershipId, {
      profileId: profile.id,
      adjustments: { ...adjustments },
      role,
      businessFunction,
    });
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "membership",
        entityId: membershipId,
        action: "team.member_updated",
        reason: caller.reason,
        before: {
          profile_id: current.profile_id,
          adjustments: { ...stored },
          role: current.role,
          business_function: current.business_function,
        },
        after: {
          profile_id: profile.id,
          adjustments: { ...adjustments },
          role,
          business_function: businessFunction,
        },
      },
      caller.author,
    );
  });
  return getMember(organizationId, membershipId);
}

/** Disables an `active` membership, or enables a `disabled` one. Answers the card. */
export async function changeMemberStatus(
  organizationId: string,
  membershipId: string,
  action: "disable" | "enable",
  baseRevision: number,
  caller: TeamCaller,
): Promise<TeamMemberCardView> {
  await getDb().transaction(async (tx) => {
    const current = await lockedTarget(tx, organizationId, membershipId);
    const target = targetOf(current);
    const change: TeamChange = { action };
    authorize(caller, target, change);
    if (baseRevision !== current.revision) {
      throw errors.teamVersionConflict(membershipId, current.revision);
    }
    if (current.status === "invited") {
      throw errors.teamInvalidState("not_invited", { membership_id: membershipId });
    }
    const status = action === "disable" ? "disabled" : "active";
    if (current.status === status) return;
    if (action === "disable") await checkOwners(tx, organizationId, target, change);

    await updateMemberStatus(
      tx,
      organizationId,
      membershipId,
      status,
      teamAuthorRef(caller.author),
    );
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "membership",
        entityId: membershipId,
        action: action === "disable" ? "team.member_disabled" : "team.member_enabled",
        reason: caller.reason,
        before: { person_id: current.person_id, status: current.status },
        after: { status },
      },
      caller.author,
    );
  });
  return getMember(organizationId, membershipId);
}
