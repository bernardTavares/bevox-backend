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
 *    organization taken after the membership's row lock): 409 `last_owner`;
 *  - for an update that changes the profile or the adjustments,
 *    `ownerWithoutTeam` with the new ones: 409 `owner_needs_team` when the
 *    membership would be an owner without the module `team`, whoever writes
 *    (a member, a partner key, staff). A write that leaves the access as it
 *    is stored is not judged, so a membership already in that state can still
 *    be changed otherwise, and repaired.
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
 * The link to the calendar (part `team.agenda`): a membership is linked to
 * at most one professional of its organization, and a professional to at
 * most one membership. Linking asks the rules as a change of the membership
 * (`update`: only an owner touches an owner's); another organization's or an
 * unknown professional is 404; a professional linked to another membership
 * is 409 `professional_linked`; the membership's previous professional is
 * unlinked in the same transaction. Linking the one already linked, or
 * unlinking when none is, writes nothing. The link is the professional's
 * row: the membership's `revision` does not move. Locks: the membership,
 * then the professional, then the previous one. The professionals a link
 * can take are listed by `listProfessionals` (a read: no lock, nothing
 * written), with the membership each is linked to and never their e-mail or
 * phone.
 *
 * Audit events, entity `membership`, ids and values of the access only (never
 * a name, an e-mail or a phone): `team.member_updated` (before and after:
 * profile id, adjustments, role, business function), `team.member_disabled`,
 * `team.member_enabled` (before and after: the status),
 * `team.professional_linked` and `team.professional_unlinked` (before and
 * after: the professional id), and the invitations' own (`invitations.ts`).
 * A staff member's reason is recorded with each.
 *
 * The staff's search for a person (`searchPerson`, a platform route,
 * `people.staff.routes.ts`): by an exact e-mail (ignoring case) or an id,
 * the person and its memberships in every organization, each with its
 * effective access. It writes nothing, no audit event either.
 *
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { type AuditAuthor, writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  type AccessAdjustments,
  effectiveAccess,
  type EffectiveAccess,
  type PartnerAccessRequest,
  validateAdjustments,
} from "./access.js";
import { cancel, type InvitationDeps, invite, resend, teamAuthorRef } from "./invitations.js";
import {
  findMember,
  findPersonForStaff,
  listMemberInvitations,
  listMembers as listMemberRows,
  listPersonMemberships,
  listTeamProfessionals,
  lockActiveOwners,
  lockLinkedProfessional,
  lockMember,
  type LockedTeamMember,
  lockProfessional,
  readMemberDoors,
  readMemberProfessional,
  resolveProfile,
  setProfessionalMembership,
  type StaffPersonMembershipRow,
  type StaffPersonRow,
  type TeamMemberRow,
  type TeamProfessionalRow,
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
  TeamProfessionalListFilters,
} from "./schemas.js";
import {
  effectiveRoleOf,
  mayChangeMember,
  ownerWithoutTeam,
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
export function storedAdjustments(value: unknown): AccessAdjustments {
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
export function canonicalJson(value: unknown): string {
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

/**
 * The organization's professionals a membership can be linked to, by name,
 * each with its link; `unlinked: true` keeps only the free ones.
 */
export async function listProfessionals(
  organizationId: string,
  filters: TeamProfessionalListFilters,
): Promise<TeamProfessionalRow[]> {
  return listTeamProfessionals(organizationId, { unlinkedOnly: filters.unlinked === true });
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
    // Held against a change until the commit, after the membership's lock.
    const profile = await resolveProfile(
      tx,
      organizationId,
      patch.profile ?? current.profile_id,
      "share",
    );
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
    const accessUnchanged =
      profile.id === current.profile_id && canonicalJson(adjustments) === canonicalJson(stored);
    if (accessUnchanged && businessFunction === current.business_function) return;
    // Only a write of the access is judged: a membership already stored as an
    // owner without the module keeps taking the other writes, and its repair.
    if (!accessUnchanged && ownerWithoutTeam({ profile, adjustments })) {
      throw teamRefusalError("owner_needs_team", { membership_id: membershipId });
    }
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

// ---------------------------------------------------------------------------
// The link to the calendar
// ---------------------------------------------------------------------------

/**
 * Links a professional of the organization to the membership, unlinking the
 * membership's previous one. Answers the card.
 */
export async function linkProfessional(
  organizationId: string,
  membershipId: string,
  professionalId: string,
  caller: TeamCaller,
): Promise<TeamMemberCardView> {
  await getDb().transaction(async (tx) => {
    const current = await lockedTarget(tx, organizationId, membershipId);
    authorize(caller, targetOf(current), { action: "update" });
    const professional = await lockProfessional(tx, organizationId, professionalId);
    if (!professional) throw errors.notFound("Professional", professionalId);
    if (professional.membership_id === membershipId) return;
    if (professional.membership_id !== null) {
      throw errors.teamInvalidState("professional_linked", {
        professional_id: professionalId,
        membership_id: membershipId,
      });
    }
    const previous = await lockLinkedProfessional(tx, organizationId, membershipId);
    if (previous !== null) await setProfessionalMembership(tx, organizationId, previous, null);
    await setProfessionalMembership(tx, organizationId, professionalId, membershipId);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "membership",
        entityId: membershipId,
        action: "team.professional_linked",
        reason: caller.reason,
        before: { professional_id: previous },
        after: { professional_id: professionalId },
      },
      caller.author,
    );
  });
  return getMember(organizationId, membershipId);
}

/** Unlinks the membership's professional, if any. Answers the card. */
export async function unlinkProfessional(
  organizationId: string,
  membershipId: string,
  caller: TeamCaller,
): Promise<TeamMemberCardView> {
  await getDb().transaction(async (tx) => {
    const current = await lockedTarget(tx, organizationId, membershipId);
    authorize(caller, targetOf(current), { action: "update" });
    const previous = await lockLinkedProfessional(tx, organizationId, membershipId);
    if (previous === null) return;
    await setProfessionalMembership(tx, organizationId, previous, null);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "membership",
        entityId: membershipId,
        action: "team.professional_unlinked",
        reason: caller.reason,
        before: { professional_id: previous },
        after: { professional_id: null },
      },
      caller.author,
    );
  });
  return getMember(organizationId, membershipId);
}

// ---------------------------------------------------------------------------
// The staff's search for a person
// ---------------------------------------------------------------------------

/** A person found by the staff, and its memberships with their effective access. */
export interface StaffPersonView {
  person: StaffPersonRow;
  memberships: Array<{ membership: StaffPersonMembershipRow; access: EffectiveAccess }>;
}

/**
 * The person of an exact e-mail (ignoring case) or of an id, and its
 * memberships in every organization; 404 when there is none (the e-mail is
 * never in the error).
 */
export async function searchPerson(
  by: { email: string } | { personId: string },
): Promise<StaffPersonView> {
  const person = await findPersonForStaff(by);
  if (!person) throw errors.notFound("Person");
  const rows = await listPersonMemberships(person.id);
  return {
    person,
    memberships: rows.map((membership) => ({
      membership,
      access: effectiveAccess({
        profile: { role: membership.profile.role, modules: membership.profile.modules },
        adjustments: storedAdjustments(membership.adjustments),
      }),
    })),
  };
}
