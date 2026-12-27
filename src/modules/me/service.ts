/**
 * "Who am I" for a login (`GET /api/v1/me`): the person of the login, the
 * memberships it sees, the effective access of each active one, and whether
 * creating its own organization would be accepted now.
 *
 *  - **Which memberships a login sees** (`isShownToLogin`): the `active`
 *    ones; the `invited` ones with an open invitation (coming into the
 *    organization accepts it, as on the organization routes); the `disabled`
 *    ones, so that the screen without access can name the organization. A
 *    deleted organization is never read. The order is the organization's
 *    name.
 *  - **The access** is the effective access of the membership (its profile,
 *    then its adjustments), computed by the team's function
 *    (`effectiveAccess`), only for an `active` membership; null for the
 *    others.
 *  - **Creating an organization** (`mayCreateOrganization`): one per sign-up
 *    for now, so only a person with no membership at all, in any status, in
 *    an organization that is not deleted. An `invited` membership without an
 *    open invitation is not shown and still counts.
 *
 * Reading never changes a membership: accepting an invitation is entering
 * the organization, as today.
 *
 * And the language of the person (`changeLanguage`, `PATCH /api/v1/me`): a
 * preference of the login's own person, not a write in an organization, so
 * it has no audit event.
 */

import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import { type EffectiveAccess, effectiveAccess } from "@/modules/team/access.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";
import { storedAdjustments } from "@/modules/team/service.js";
import { errors } from "@/shared/errors.js";

import { readLoginMemberships, writeLoginLanguage } from "./repository.js";

/** One membership a login sees, with its effective access when it is active. */
export interface MeMembershipView {
  membership: LoginMembershipRow;
  access: EffectiveAccess | null;
}

/** What "who am I" answers, before its wire format. */
export interface MeView {
  person: LoginPersonRow;
  memberships: MeMembershipView[];
  canCreateOrganization: boolean;
}

/** Whether a login sees this membership of its own (see the file's comment). */
export function isShownToLogin(
  row: Pick<LoginMembershipRow, "status" | "open_invitation">,
): boolean {
  if (row.status === "active" || row.status === "disabled") return true;
  return row.status === "invited" && row.open_invitation;
}

/**
 * Whether the person may create its own organization: only with no
 * membership at all, whatever its status, in an organization that is not
 * deleted.
 */
export function mayCreateOrganization(memberships: readonly LoginMembershipRow[]): boolean {
  return memberships.length === 0;
}

function accessOf(row: LoginMembershipRow): EffectiveAccess | null {
  if (row.status !== "active") return null;
  return effectiveAccess({
    profile: { role: row.profile.role, modules: row.profile.modules },
    adjustments: storedAdjustments(row.adjustments),
  });
}

/** The person of the login, the memberships it sees and whether it may create an organization. */
export async function getMe(person: LoginPersonRow): Promise<MeView> {
  const rows = await readLoginMemberships(person.id);
  return {
    person,
    memberships: rows
      .filter(isShownToLogin)
      .map((membership) => ({ membership, access: accessOf(membership) })),
    canCreateOrganization: mayCreateOrganization(rows),
  };
}

/** Sets the language of the login's own person (null clears it), and returns it as stored. */
export async function changeLanguage(
  person: LoginPersonRow,
  language: string | null,
): Promise<LoginPersonRow> {
  const stored = await writeLoginLanguage(person.id, language);
  // The guard has just read this person, and no person is ever deleted.
  if (!stored) throw errors.internal("me: the login's person is no longer there");
  return stored;
}
