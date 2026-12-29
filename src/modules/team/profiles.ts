/**
 * An organization's access profiles, behind the route table
 * (`route-table.ts`, part `team.profiles`): reading the platform's and the
 * organization's, and creating, changing and deleting the organization's
 * own. The platform profiles are read only here.
 *
 *  - **Who:** the role guard asks for `admin`; the rules ask
 *    `mayChangeProfile`: an actor that does not manage the team is 403
 *    `FORBIDDEN`, and a profile that touches an owner (its role is or
 *    becomes `owner`, or a membership with the role `owner` follows it)
 *    needs an actor that touches owners (409 `TEAM_INVALID_STATE`
 *    `owner_only`).
 *  - **The profile:** `checkOrganizationProfile` (a name of 1 to 80
 *    characters, a role, the catalog's modules, each reachable by the role;
 *    400 `INVALID_INPUT` with the issues otherwise). A name another profile
 *    of the organization has, ignoring case, is 409 `name_taken` (the unique
 *    index says the same when two writes race).
 *  - **A change** takes `base_revision` (409 `TEAM_VERSION_CONFLICT` with
 *    `details.current_revision`), is refused on a platform profile (409
 *    `platform_profile`; another organization's or an unknown one is 404),
 *    and, when the role or the modules change, recomputes in its transaction
 *    the effective role of every membership of the organization that follows
 *    the profile (`effectiveRoleOf` with the membership's adjustments),
 *    bumping each one's `revision`: its effective access changed. A change
 *    that would leave a membership that follows it, in any status, with the
 *    role `owner` and without the module `team` (`ownerWithoutTeam`, with the
 *    membership's own adjustments) is 409 `owner_needs_team`, with the first
 *    such membership's id. A change that takes the role `owner` from the
 *    organization's last active owner is 409 `last_owner`, counted under the
 *    team's lock. A rename alone touches no membership. A change that
 *    changes nothing writes nothing. A profile nobody follows may have the
 *    role `owner` without the module: giving it to somebody is what is
 *    refused (`service.ts`, `invitations.ts`).
 *  - **A delete** is refused while a membership follows the profile (409
 *    `profile_in_use`).
 *
 * Lock order of a change, the one every write of the team keeps: the
 * memberships that follow the profile (by id), the profile, then the team's
 * lock.
 *
 * Audit events, entity `access_profile`: `team.profile_created`,
 * `team.profile_updated` (the name, role and modules before and after, and
 * how many memberships were recomputed) and `team.profile_deleted`. Ids, the
 * profile's own fields and counts only: never a person's name, e-mail or
 * phone. A staff member's reason is recorded with each.
 *
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import type { OrganizationRole } from "@/shared/organization-roles.js";
import { uuidv7 } from "@/shared/uuid.js";

import { lockActiveOwners } from "./members.repository.js";
import { PLATFORM_PROFILES } from "./platform-profiles.js";
import {
  type AccessProfileListRow,
  type AccessProfileRow,
  countProfileMemberships,
  deleteProfile as removeProfile,
  findProfile,
  insertProfile,
  listProfiles as listProfileRows,
  lockProfile,
  lockProfileMemberships,
  profileNameTaken,
  setMembershipRoles,
  updateProfile as writeProfile,
} from "./profiles.repository.js";
import type { TeamProfileCreateBody, TeamProfilePatchBody } from "./schemas.js";
import { canonicalJson, storedAdjustments, type TeamCaller } from "./service.js";
import {
  checkOrganizationProfile,
  effectiveRoleOf,
  mayChangeProfile,
  type OrganizationProfileInput,
  ownerWithoutTeam,
  teamRefusalError,
  wouldLeaveNoOwnerAfterAll,
} from "./team-policy.js";

/** The platform profiles' order: owner, admin, reception, professional. */
const PLATFORM_ORDER: ReadonlyMap<string, number> = new Map(
  PLATFORM_PROFILES.map((p, index) => [p.id, index]),
);

function byListOrder(a: AccessProfileListRow, b: AccessProfileListRow): number {
  const pa = PLATFORM_ORDER.get(a.id);
  const pb = PLATFORM_ORDER.get(b.id);
  if (pa !== undefined || pb !== undefined) {
    return (pa ?? Number.MAX_SAFE_INTEGER) - (pb ?? Number.MAX_SAFE_INTEGER);
  }
  const na = a.name.toLowerCase();
  const nb = b.name.toLowerCase();
  if (na !== nb) return na < nb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The platform profiles first, in their fixed order, then the organization's by name. */
export async function listProfiles(organizationId: string): Promise<AccessProfileListRow[]> {
  const rows = await listProfileRows(organizationId);
  return [...rows].sort(byListOrder);
}

/** One profile of the list, as it is now; 404 when it is not there. */
async function readProfile(
  organizationId: string,
  profileId: string,
): Promise<AccessProfileListRow> {
  const row = (await listProfileRows(organizationId)).find((p) => p.id === profileId);
  if (!row) throw errors.notFound("Access profile", profileId);
  return row;
}

/** The profile checked by the rules of the team; a 400 with the issues otherwise. */
function checked(input: unknown): OrganizationProfileInput {
  const result = checkOrganizationProfile(input);
  if (!result.ok) {
    throw errors.invalidInput("The access profile does not pass", {
      issues: result.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    });
  }
  return result.value;
}

/** Throws the refusal of the rules for a profile, if any. */
function authorizeProfile(caller: TeamCaller, touchesAnOwner: boolean, profileId?: string): void {
  const decision = mayChangeProfile(caller.actor, touchesAnOwner);
  if (!decision.allowed) {
    throw teamRefusalError(decision.reason, profileId ? { profile_id: profileId } : {});
  }
}

/** Whether the error is the unique index of a profile's name in its organization. */
function isNameUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++) {
    const { code, constraint, cause } = e as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (code === "23505" && constraint === "access_profiles_org_name_uniq") return true;
    e = cause;
  }
  return false;
}

function nameTaken(profileId: string | null): never {
  throw errors.teamInvalidState("name_taken", profileId ? { profile_id: profileId } : {});
}

/** The audit form of a profile's fields. */
function fieldsOf(profile: Pick<AccessProfileRow, "name" | "role" | "modules">) {
  return {
    name: profile.name,
    role: profile.role,
    modules: profile.modules.map((entry) => ({ module: entry.module, hidden: [...entry.hidden] })),
  };
}

/** Creates a profile of the organization. Answers it, followed by no membership. */
export async function createProfile(
  organizationId: string,
  body: TeamProfileCreateBody,
  caller: TeamCaller,
): Promise<AccessProfileListRow> {
  const value = checked(body);
  authorizeProfile(caller, value.role === "owner");
  const id = uuidv7();
  try {
    await getDb().transaction(async (tx) => {
      if (await profileNameTaken(tx, organizationId, value.name)) nameTaken(null);
      await insertProfile(tx, { id, organizationId, ...value });
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: "access_profile",
          entityId: id,
          action: "team.profile_created",
          reason: caller.reason,
          after: fieldsOf(value),
        },
        caller.author,
      );
    });
  } catch (err) {
    if (isNameUniqueViolation(err)) nameTaken(null);
    throw err;
  }
  return {
    id,
    organization_id: organizationId,
    key: null,
    name: value.name,
    role: value.role,
    modules: value.modules.map((entry) => ({ module: entry.module, hidden: [...entry.hidden] })),
    revision: 1,
    membership_count: 0,
  };
}

/**
 * The organization's profile, read without a lock: 404 when it is neither
 * the organization's nor the platform's, 409 `platform_profile` for a
 * platform profile.
 */
async function ownProfile(
  tx: Parameters<typeof findProfile>[0],
  organizationId: string,
  profileId: string,
): Promise<AccessProfileRow> {
  const found = await findProfile(tx, organizationId, profileId);
  if (!found) throw errors.notFound("Access profile", profileId);
  if (found.organization_id === null) {
    throw errors.teamInvalidState("platform_profile", { profile_id: profileId });
  }
  return found;
}

/**
 * Changes a profile of the organization and recomputes the memberships that
 * follow it, in one transaction. Answers the profile as it is now.
 */
export async function updateProfile(
  organizationId: string,
  profileId: string,
  patch: TeamProfilePatchBody,
  caller: TeamCaller,
): Promise<AccessProfileListRow> {
  try {
    await getDb().transaction(async (tx) => {
      await ownProfile(tx, organizationId, profileId);
      // The lock order: the memberships, the profile, the team's lock. The
      // memberships are read again under the profile's lock, for one that
      // came to follow it meanwhile.
      await lockProfileMemberships(tx, organizationId, profileId);
      const current = await lockProfile(tx, organizationId, profileId);
      if (!current) throw errors.notFound("Access profile", profileId);
      const members = await lockProfileMemberships(tx, organizationId, profileId);

      const nextRole: OrganizationRole = patch.role ?? current.role;
      const touchesAnOwner =
        current.role === "owner" || nextRole === "owner" || members.some((m) => m.role === "owner");
      authorizeProfile(caller, touchesAnOwner, profileId);
      if (patch.base_revision !== current.revision) {
        throw errors.teamProfileVersionConflict(profileId, current.revision);
      }
      const value = checked({
        name: patch.name ?? current.name,
        role: nextRole,
        modules: patch.modules ?? current.modules,
      });

      const accessChanged =
        value.role !== current.role ||
        canonicalJson(value.modules) !== canonicalJson(current.modules);
      const nameChanged = value.name !== current.name;
      if (!accessChanged && !nameChanged) return;
      if (nameChanged && (await profileNameTaken(tx, organizationId, value.name, profileId))) {
        nameTaken(profileId);
      }

      const recomputed = accessChanged
        ? members.map((m) => {
            const adjustments = storedAdjustments(m.adjustments);
            return {
              member: m,
              role: effectiveRoleOf(value, adjustments),
              ownerWithoutTeam: ownerWithoutTeam({ profile: value, adjustments }),
            };
          })
        : [];
      // The profile's new role and modules give each follower its access: none
      // may come out an owner without the module `team`.
      const stranded = recomputed.find((entry) => entry.ownerWithoutTeam);
      if (stranded) {
        throw teamRefusalError("owner_needs_team", {
          profile_id: profileId,
          membership_id: stranded.member.membership_id,
        });
      }
      const roleChanges = recomputed.filter(({ member, role }) => role !== member.role);
      if (roleChanges.length > 0) {
        const owners = await lockActiveOwners(tx, organizationId);
        const leavesNone = wouldLeaveNoOwnerAfterAll(
          owners,
          roleChanges.map(({ member, role }) => ({
            target: {
              membershipId: member.membership_id,
              role: member.role,
              status: member.status,
            },
            newRole: role,
          })),
        );
        if (leavesNone) throw teamRefusalError("last_owner", { profile_id: profileId });
      }

      await writeProfile(tx, organizationId, profileId, value);
      if (recomputed.length > 0) {
        await setMembershipRoles(
          tx,
          organizationId,
          recomputed.map(({ member, role }) => ({ membershipId: member.membership_id, role })),
        );
      }
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: "access_profile",
          entityId: profileId,
          action: "team.profile_updated",
          reason: caller.reason,
          before: fieldsOf(current),
          after: { ...fieldsOf(value), memberships_recomputed: recomputed.length },
        },
        caller.author,
      );
    });
  } catch (err) {
    if (isNameUniqueViolation(err)) nameTaken(profileId);
    throw err;
  }
  return readProfile(organizationId, profileId);
}

/** Deletes a profile of the organization that no membership follows. */
export async function deleteProfile(
  organizationId: string,
  profileId: string,
  caller: TeamCaller,
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await ownProfile(tx, organizationId, profileId);
    const current = await lockProfile(tx, organizationId, profileId);
    if (!current) throw errors.notFound("Access profile", profileId);
    authorizeProfile(caller, current.role === "owner", profileId);
    const following = await countProfileMemberships(tx, profileId);
    if (following > 0) {
      throw errors.teamInvalidState("profile_in_use", {
        profile_id: profileId,
        membership_count: following,
      });
    }
    await removeProfile(tx, organizationId, profileId);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "access_profile",
        entityId: profileId,
        action: "team.profile_deleted",
        reason: caller.reason,
        before: fieldsOf(current),
      },
      caller.author,
    );
  });
}
