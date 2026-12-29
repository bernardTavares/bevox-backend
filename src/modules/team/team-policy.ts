/**
 * The rules of an organization's team, without the database: the routes of
 * the team (and the command line) ask these functions, and the repository
 * applies what they decide.
 *
 *  - `mayChangeMember(actor, target, change)`: whether an actor may make a
 *    change to a membership, in this order:
 *      1. **Who manages the team at all.** A member needs the role `admin`
 *         or `owner`; staff `bevox_observer` only reads. Otherwise
 *         `forbidden` (403 `FORBIDDEN`, like the role guard).
 *      2. **Only an owner touches an owner.** Any change to a membership
 *         whose role is `owner` (update, disable, enable, invite, cancel,
 *         resend), and any change to the role `owner` (`newRole`), needs a
 *         member with the role `owner`, the partner key, the system or staff
 *         `bevox_admin`. Staff `bevox_support` and a member `admin` get
 *         `owner_only`.
 *      3. **An admin manages the rest.**
 *      4. **Nobody disables themselves:** a member disabling its own
 *         membership gets `self`.
 *  - `wouldLeaveNoOwner(activeOwnerIds, target, change)`: whether the change
 *    disables, demotes or cancels the last active owner (`last_owner`). The
 *    repository counts the active owners under a lock; this only decides.
 *  - `checkOrganizationProfile(input, catalog)`: an organization's access
 *    profile: a name of 1 to 80 characters (trimmed), a role, and modules and
 *    parts the catalog knows (`profileModulesSchema`), each module reachable
 *    by the role (its minimum role in `catalog`).
 *  - `effectiveRoleOf(profile, adjustments)`: the effective role a membership
 *    stores, computed again on every write (`effectiveAccess`).
 *  - `mayChangeProfile(actor, touchesAnOwner)`: whether an actor may create,
 *    change or delete an organization's access profile (`forbidden`, and
 *    `owner_only` for a profile that touches an owner).
 *  - `wouldLeaveNoOwnerAfterAll(activeOwnerIds, changes)`: `wouldLeaveNoOwner`
 *    for several memberships whose role changes at once (a profile changed).
 *  - `ownerWithoutTeam(access)`: whether a profile and adjustments give the
 *    role `owner` without the module `team` (`owner_needs_team`). Every write
 *    of a membership's access asks it, whoever the author: an organization
 *    always keeps an active owner (`last_owner`), and an owner always reaches
 *    the team, so somebody in the organization can always manage it.
 *
 * A refusal of the team is a 409 `TEAM_INVALID_STATE` with `details.reason`,
 * one of `TEAM_REFUSAL_REASONS` (`teamRefusalError` builds it); `forbidden`
 * is the 403.
 */
import { z } from "zod";

import { effectiveAccess, type AccessAdjustments, type Role } from "@/modules/team/access.js";
import type { MembershipStatus } from "@/modules/team/repository.js";
import type { StaffRole } from "@/plugins/staff-auth.js";
import { type AppError, errors } from "@/shared/errors.js";
import {
  MODULE_CATALOG,
  profileModulesSchema,
  type ModuleDefinition,
  type ProfileModules,
} from "@/shared/module-catalog.js";
import { ORGANIZATION_ROLES, roleAtLeast } from "@/shared/organization-roles.js";

/** The reasons `errors.teamInvalidState` takes. */
type TeamInvalidStateReason = Parameters<typeof errors.teamInvalidState>[0];

/** Why the team refuses a change: `details.reason` of a 409 `TEAM_INVALID_STATE`. */
export const TEAM_REFUSAL_REASONS = [
  "last_owner",
  "owner_only",
  "self",
  "already_member",
  "not_invited",
  "profile_in_use",
  "in_use",
  "name_taken",
  "platform_profile",
  "professional_linked",
  "owner_needs_team",
] as const satisfies readonly TeamInvalidStateReason[];
export type TeamRefusalReason = (typeof TEAM_REFUSAL_REASONS)[number];

/** The changes to a membership. */
export const TEAM_ACTIONS = ["update", "disable", "enable", "invite", "cancel", "resend"] as const;
export type TeamAction = (typeof TEAM_ACTIONS)[number];

/** Who asks for a change. */
export type TeamActor =
  | { kind: "member"; role: Role; membershipId: string }
  | { kind: "partner" }
  | { kind: "staff"; staffRole: StaffRole }
  | { kind: "system" };

/** The membership a change is about, as it is stored now. */
export interface TeamTarget {
  membershipId: string;
  role: Role;
  status: MembershipStatus;
}

/**
 * The change. `newRole` is the effective role the membership would have
 * after it (`effectiveRoleOf` the new profile and adjustments), when the
 * change can change the role; for an invitation, the role of the profile it
 * is sent with.
 */
export interface TeamChange {
  action: TeamAction;
  newRole?: Role;
}

/** A refusal of `mayChangeMember`: a reason of the team, or `forbidden`. */
export type TeamPolicyRefusal = TeamRefusalReason | "forbidden";

export type TeamDecision = { allowed: true } | { allowed: false; reason: TeamPolicyRefusal };

const ALLOWED: TeamDecision = { allowed: true };

function refuse(reason: TeamPolicyRefusal): TeamDecision {
  return { allowed: false, reason };
}

/** Whether the actor manages the team at all. */
function managesTeam(actor: TeamActor): boolean {
  switch (actor.kind) {
    case "member":
      return roleAtLeast(actor.role, "admin");
    case "staff":
      return actor.staffRole !== "bevox_observer";
    case "partner":
    case "system":
      return true;
  }
}

/** Whether the actor may touch an owner. */
function touchesOwners(actor: TeamActor): boolean {
  switch (actor.kind) {
    case "member":
      return actor.role === "owner";
    case "staff":
      return actor.staffRole === "bevox_admin";
    case "partner":
    case "system":
      return true;
  }
}

export function mayChangeMember(
  actor: TeamActor,
  target: TeamTarget,
  change: TeamChange,
): TeamDecision {
  if (!managesTeam(actor)) return refuse("forbidden");

  const aboutAnOwner = target.role === "owner" || change.newRole === "owner";
  if (aboutAnOwner && !touchesOwners(actor)) return refuse("owner_only");

  if (
    change.action === "disable" &&
    actor.kind === "member" &&
    actor.membershipId === target.membershipId
  ) {
    return refuse("self");
  }
  return ALLOWED;
}

/**
 * Whether the change would leave the organization without an active owner.
 * `activeOwnerIds` are the ids of the organization's active owners, read
 * under a lock; the target counts as one when it is in the list, or when it
 * is itself `active` with the role `owner`.
 */
export function wouldLeaveNoOwner(
  activeOwnerIds: readonly string[],
  target: TeamTarget,
  change: TeamChange,
): boolean {
  const owners = new Set(activeOwnerIds);
  const targetIsActiveOwner =
    owners.has(target.membershipId) || (target.status === "active" && target.role === "owner");
  if (!targetIsActiveOwner) return false;

  const removesTheOwner =
    change.action === "disable" ||
    change.action === "cancel" ||
    (change.action === "update" && change.newRole !== undefined && change.newRole !== "owner");
  if (!removesTheOwner) return false;

  owners.delete(target.membershipId);
  return owners.size === 0;
}

/**
 * Whether the actor may create, change or delete an organization's access
 * profile: it must manage the team (`forbidden` otherwise), and a profile
 * that touches an owner (its role is or becomes `owner`, or a membership
 * with the role `owner` follows it) needs an actor that touches owners
 * (`owner_only`), as a change to an owner's membership does.
 */
export function mayChangeProfile(actor: TeamActor, touchesAnOwner: boolean): TeamDecision {
  if (!managesTeam(actor)) return refuse("forbidden");
  if (touchesAnOwner && !touchesOwners(actor)) return refuse("owner_only");
  return ALLOWED;
}

/**
 * Whether changing the effective roles of several memberships at once (a
 * profile they follow changed) would leave the organization without an
 * active owner. `activeOwnerIds` are read under the team's lock; each change
 * is a membership as it is stored and the role it gets.
 */
export function wouldLeaveNoOwnerAfterAll(
  activeOwnerIds: readonly string[],
  changes: ReadonlyArray<{ target: TeamTarget; newRole: Role }>,
): boolean {
  const owners = new Set(activeOwnerIds);
  let removed = false;
  for (const { target, newRole } of changes) {
    const isActiveOwner =
      owners.has(target.membershipId) || (target.status === "active" && target.role === "owner");
    if (isActiveOwner && newRole !== "owner") {
      owners.delete(target.membershipId);
      removed = true;
    }
  }
  return removed && owners.size === 0;
}

/** One issue of a profile that does not pass. */
export interface ProfileIssue {
  path: PropertyKey[];
  message: string;
}

/** An organization's access profile, once checked. */
export interface OrganizationProfileInput {
  name: string;
  role: Role;
  modules: ProfileModules;
}

export type ProfileCheck =
  | { ok: true; value: OrganizationProfileInput }
  | { ok: false; issues: ProfileIssue[] };

const organizationProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  role: z.enum(ORGANIZATION_ROLES),
  modules: profileModulesSchema,
});

/**
 * Checks an organization's access profile. `catalog` is the module catalog
 * whose minimum roles the profile's role must reach (the console's,
 * `MODULE_CATALOG`, unless a test gives another); a module the role does not
 * reach is refused rather than given and then dropped by `effectiveAccess`.
 */
export function checkOrganizationProfile(
  input: unknown,
  catalog: readonly ModuleDefinition[] = MODULE_CATALOG,
): ProfileCheck {
  const parsed = organizationProfileSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    };
  }

  const minimumOf = new Map(catalog.map((m) => [m.name, m.minimumRole]));
  const issues: ProfileIssue[] = [];
  parsed.data.modules.forEach((entry, index) => {
    const minimum = minimumOf.get(entry.module);
    if (minimum !== undefined && !roleAtLeast(parsed.data.role, minimum)) {
      issues.push({
        path: ["modules", index, "module"],
        message: `The module ${entry.module} needs the role ${minimum} or above`,
      });
    }
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: parsed.data };
}

/** The effective role of a membership: the one stored in `memberships.role`. */
export function effectiveRoleOf(
  profile: { role: Role; modules: ProfileModules },
  adjustments: AccessAdjustments,
): Role {
  return effectiveAccess({ profile, adjustments }).role;
}

/** The module the team is managed through. */
const TEAM_MODULE = "team";

/**
 * Whether this profile with these adjustments is an owner's access without
 * the module `team`: the effective role is `owner` and the effective modules
 * do not have it. A hidden part of the module is not the module. A write that
 * would store such an access is refused (`owner_needs_team`); a membership
 * already stored that way is not judged until its access is written again.
 */
export function ownerWithoutTeam(input: {
  profile: { role: Role; modules: ProfileModules };
  adjustments: AccessAdjustments;
}): boolean {
  const access = effectiveAccess(input);
  return access.role === "owner" && !access.modules.some((m) => m.module === TEAM_MODULE);
}

/**
 * The error of a refusal: 409 `TEAM_INVALID_STATE` with `details.reason` and
 * the ids given, or 403 `FORBIDDEN` for `forbidden`. Ids only in `details`.
 */
export function teamRefusalError(
  reason: TeamPolicyRefusal,
  details: Record<string, unknown> = {},
): AppError {
  if (reason === "forbidden") {
    return errors.forbidden("The actor may not manage this organization's team", details);
  }
  return errors.teamInvalidState(reason, details);
}
