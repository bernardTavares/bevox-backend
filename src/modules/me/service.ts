/**
 * "Who am I" for a login (`GET /api/v1/me`): the person of the login, the
 * memberships it sees, the effective access of each active one, and whether
 * creating its own organization would be accepted now.
 *
 *  - **Which memberships a login sees** (`isShownToLogin`): the `active`
 *    ones; the `invited` ones with an open invitation (coming into the
 *    organization accepts it, as on the organization routes); the `disabled`
 *    ones where the person was once active, so that the screen without
 *    access can name the organization. An invitation disabled before it was
 *    ever accepted is not shown: the person was never there. A deleted
 *    organization is never read. The order is the organization's name.
 *  - **The access** is the effective access of the membership (its profile,
 *    then its adjustments), computed by the team's function
 *    (`effectiveAccess`), only for an `active` membership; null for the
 *    others.
 *  - **Whether it may create an organization**: the creation's own rule
 *    (`mayLoginCreateOrganization`, `src/modules/organizations/policy.ts`):
 *    one per sign-up for now, so only a person that is not, and never was,
 *    an active member of an organization that is not deleted. An invitation
 *    the person has not accepted does not count, shown or not.
 *
 * Reading never changes a membership: an invitation shown here stays
 * `invited` until the person comes into its organization, which is the only
 * way to accept it (`src/modules/team/login-link.ts`). The first read of a
 * new login links it to its person and accepts nothing either.
 *
 * The creation itself (`createOwnOrganization`, `POST
 * /api/v1/me/organizations`) is the organizations module's
 * (`createOrganizationForLogin`): its rules, its transaction, its audit
 * events and its sign-up gate are there.
 *
 * And the language of the person (`changeLanguage`, `PATCH /api/v1/me`): a
 * preference of the login's own person, not a write in an organization, so
 * it has no audit event.
 */

import { createOrganizationForLogin } from "@/modules/organizations/lifecycle.js";
import { mayLoginCreateOrganization } from "@/modules/organizations/policy.js";
import type { OrganizationRow } from "@/modules/organizations/repository.js";
import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import { type EffectiveAccess, effectiveAccess } from "@/modules/team/access.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";
import { storedAdjustments } from "@/modules/team/service.js";
import { errors } from "@/shared/errors.js";

import { readLoginMemberships, writeLoginLanguage } from "./repository.js";
import type { MeOrganizationCreate } from "./schemas.js";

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

/** The organization a login created, and the id of its owner's membership. */
export interface MeOrganizationCreatedView {
  organization: OrganizationRow;
  membershipId: string;
}

/** Whether a login sees this membership of its own (see the file's comment). */
export function isShownToLogin(
  row: Pick<LoginMembershipRow, "status" | "open_invitation" | "ever_active">,
): boolean {
  if (row.status === "active") return true;
  if (row.status === "disabled") return row.ever_active;
  return row.status === "invited" && row.open_invitation;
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
    canCreateOrganization: mayLoginCreateOrganization(rows),
  };
}

/** Creates the organization of the login's own person, which becomes its active owner. */
export async function createOwnOrganization(
  person: LoginPersonRow,
  body: MeOrganizationCreate,
): Promise<MeOrganizationCreatedView> {
  return createOrganizationForLogin(person.id, body);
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
