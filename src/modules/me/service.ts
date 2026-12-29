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
 * it has no audit event. A person whose account was deleted after the guard
 * let the request in is not written, and is answered as the guard answers a
 * deleted account: 401.
 *
 * **The deletion of the login's own account** (`GET` and `POST
 * /api/v1/me/deletion`). The deletion itself is the team's
 * (`deleteAccount`, `src/modules/team/account-deletion.ts`): its plan, its
 * locks, its transaction and its audit events are there. Here:
 *
 *  - **the preview** (`previewDeletion`): the team's plan as it is now, read
 *    without a lock: one entry per organization the person is active in and
 *    that is `active` or `suspended` (one already disabled, or deleted, is not
 *    listed: nothing happens to it that the person is told), with its effect
 *    and how many other people are active there, and how many pending
 *    invitations are cancelled. An account already deleted gets only where
 *    its deletion stands;
 *  - **the proof of a recent sign-in** (`requireRecentProof`): the token must
 *    say that the session's first factor was verified at most
 *    `REVERIFICATION_MAX_AGE_MINUTES` minutes ago (the age comes from the
 *    login guard, which reads it from the verified token only). No age, or
 *    an older one: 403 `FORBIDDEN` with `details.reason`
 *    `reverification_required` and `details.max_age_minutes`, for the screen
 *    to ask the person to confirm it is them. Only the request of a deletion
 *    asks it;
 *  - **the request** (`requestDeletion`), in this order:
 *      1. nothing begins while the identity provider cannot be asked to
 *         delete the login: not configured, or asking this process to wait
 *         (502 `UPSTREAM_UNAVAILABLE`, with the wait when there is one). An
 *         account deleted here whose login cannot be deleted there is the
 *         state to avoid, not to start from;
 *      2. the team's deletion, with what the person confirmed: 409
 *         `deletion_plan_changed` when it is not what would happen, and
 *         nothing is written;
 *      3. after its commit, the login at the provider
 *         (`finishProviderDeletion`, `account-sweep.ts`), which never fails
 *         the request: `deleted`, or `pending` for the sweep to finish.
 *    An account already deleted skips the first step (nothing begins: the
 *    deletion stands) and is answered where it stands, its login tried again
 *    when it is still pending. So a repeat is safe, with the same
 *    `Idempotency-Key` or another, from the same device or another.
 */

import { env } from "@/config/env.js";
import { createOrganizationForLogin } from "@/modules/organizations/lifecycle.js";
import { mayLoginCreateOrganization } from "@/modules/organizations/policy.js";
import type { OrganizationRow } from "@/modules/organizations/repository.js";
import {
  type AccountDeletionMembership,
  type AccountDeletionPlan,
  type AccountDeletionRequest,
  type AccountDeletionResult,
  deleteAccount,
  pendingInvitationCount,
} from "@/modules/team/account-deletion.js";
import { finishProviderDeletion } from "@/modules/team/account-sweep.js";
import { type ClerkUserDeleter, clerkClientFromEnv } from "@/modules/team/clerk-client.js";
import { clerkLookupMemory } from "@/modules/team/clerk-lookup-memory.js";
import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import { type EffectiveAccess, effectiveAccess } from "@/modules/team/access.js";
import type { LoginPersonRow, PersonDeletionState } from "@/modules/team/repository.js";
import { storedAdjustments } from "@/modules/team/service.js";
import { errors } from "@/shared/errors.js";

import { readDeletionPlan, readLoginMemberships, writeLoginLanguage } from "./repository.js";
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
  // The guard has just read this person: when the write finds none that is
  // not deleted, its account was deleted meanwhile. As the guard answers it.
  if (!stored) throw errors.unauthenticated("The account of this login was deleted");
  return stored;
}

// ---------------------------------------------------------------------------
// The deletion of the login's own account
// ---------------------------------------------------------------------------

/** Who asks about a deletion: the person of the login, deleted already or not. */
export interface LoginSubject {
  personId: string;
  /** The login that asks: the one to delete at the identity provider. */
  clerkUserId: string;
  /** Where the deletion of its account stands; null while it is not deleted. */
  deletion: PersonDeletionState | null;
}

/**
 * How recent the sign-in (or the confirmation of identity) must be for an
 * account to be deleted, in minutes. The one window: the refusal tells it.
 */
export const REVERIFICATION_MAX_AGE_MINUTES = 10;

/** The `details.reason` of the refusal without a recent proof. */
export const REVERIFICATION_REQUIRED = "reverification_required";

/**
 * Pure: whether this age of the session's first factor, in minutes, is a
 * proof of a recent sign-in: a whole number from 0 to the window. No age is
 * no proof.
 */
export function hasRecentProof(firstFactorAgeMinutes: number | undefined): boolean {
  return (
    typeof firstFactorAgeMinutes === "number" &&
    Number.isSafeInteger(firstFactorAgeMinutes) &&
    firstFactorAgeMinutes >= 0 &&
    firstFactorAgeMinutes <= REVERIFICATION_MAX_AGE_MINUTES
  );
}

/**
 * Throws the 403 `reverification_required` unless the login's verified token
 * told a recent sign-in. `auth` is what the login guard set (`req.auth`).
 */
export function requireRecentProof(auth: { first_factor_age_minutes?: number } | undefined): void {
  if (hasRecentProof(auth?.first_factor_age_minutes)) return;
  throw errors.forbidden("A recent sign-in is required to delete the account", {
    reason: REVERIFICATION_REQUIRED,
    max_age_minutes: REVERIFICATION_MAX_AGE_MINUTES,
  });
}

/** What a person is shown before it confirms the deletion of its account. */
export interface MeDeletionPreviewView {
  state: "none" | PersonDeletionState;
  /** One per organization the person is active in, by organization name. */
  organizations: AccountDeletionMembership[];
  pendingInvitations: number;
}

/** Pure: whether an organization of the plan is one the person is told about. */
function isListed(membership: AccountDeletionMembership): boolean {
  return (
    membership.organization.status === "active" || membership.organization.status === "suspended"
  );
}

/** Pure: the preview of a plan. */
function previewOf(plan: AccountDeletionPlan): MeDeletionPreviewView {
  return {
    state: "none",
    organizations: plan.memberships.filter(isListed),
    pendingInvitations: pendingInvitationCount(plan),
  };
}

/** What the deletion of the account would do now; nothing is written. */
export async function previewDeletion(subject: LoginSubject): Promise<MeDeletionPreviewView> {
  if (subject.deletion !== null) {
    return { state: subject.deletion, organizations: [], pendingInvitations: 0 };
  }
  return previewOf(await readDeletionPlan(subject.personId));
}

/** What a request of deletion asks besides its own rules; a test gives its own. */
export interface DeletionRequestDeps {
  /** Null: the identity provider is not configured. */
  clerk: ClerkUserDeleter | null;
  /** The whole seconds the provider asked this process to wait; 0 when none. */
  pausedSeconds: () => number;
  /** The team's deletion, with the person as its origin. */
  deleteAccount: (
    request: Extract<AccountDeletionRequest, { origin: "self" }>,
  ) => Promise<AccountDeletionResult>;
  /** The login at the identity provider, after the commit; never throws. */
  finishAtProvider: (target: {
    personId: string;
    clerkUserId: string;
  }) => Promise<PersonDeletionState>;
}

function defaultDeletionDeps(): DeletionRequestDeps {
  return {
    clerk: clerkClientFromEnv(env()),
    pausedSeconds: () => clerkLookupMemory.pausedSeconds(),
    deleteAccount: (request) => deleteAccount(request),
    finishAtProvider: (target) => finishProviderDeletion(target),
  };
}

/**
 * Deletes the account of the login's own person (see the file's comment), and
 * answers where the deletion stands: `deleted`, or `pending` while the login
 * is still to be deleted at the identity provider.
 */
export async function requestDeletion(
  subject: LoginSubject,
  confirmedOrganizationIds: readonly string[],
  deps: DeletionRequestDeps = defaultDeletionDeps(),
): Promise<{ state: PersonDeletionState }> {
  // 1. Nothing begins while the login could not be deleted at the provider.
  if (subject.deletion === null) {
    if (deps.clerk === null) throw errors.upstreamUnavailable();
    const wait = deps.pausedSeconds();
    if (wait > 0) {
      throw errors.upstreamUnavailable(undefined, { retry_after_seconds: Math.ceil(wait) });
    }
  }

  // 2. The team's deletion. An account already deleted is left as it is.
  const result = await deps.deleteAccount({
    origin: "self",
    personId: subject.personId,
    confirmedOrganizationIds,
  });
  // The row itself is gone: there is no such person any more.
  if (result.outcome === "no_person" || result.state === null) {
    throw errors.unauthenticated("The account of this login was deleted");
  }
  if (result.state === "deleted") return { state: "deleted" };

  // 3. The login at the provider; whatever fails there leaves `pending`.
  return {
    state: await deps.finishAtProvider({
      personId: subject.personId,
      clerkUserId: subject.clerkUserId,
    }),
  };
}
