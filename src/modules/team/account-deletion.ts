/**
 * The deletion of a person's account: one core, whatever the way in. The
 * person asks for it with its own login (origin `self`), the identity
 * provider says the login was deleted there (`provider`, the webhook,
 * `clerk-sync.ts`), or an operator runs the command line (`operator`,
 * `pnpm team delete-account`). No rule lives in a door.
 *
 * **What it does**, in one transaction (`deleteAccount`):
 *
 *  1. cancels the invitations the person has not accepted (an `invited`
 *     membership goes, as a cancel of the team does it; one a partner's
 *     person points at cannot be deleted, stays as it is and is counted);
 *  2. ends every `active` membership: `disabled`, its revision up by one,
 *     with the audit event `team.member_account_deleted`;
 *  3. disables each organization the person was the only active owner of,
 *     when it is an organization of the platform itself that is active or
 *     suspended (`disabledWhenLastOwnerLeaves`,
 *     `disableOrganizationLeftWithoutOwner`). A partner's organization is
 *     never disabled by this;
 *  4. erases what the person did in each organization (`business_function`)
 *     from every membership of it that is left, and what identifies the
 *     person: its name becomes a reserved value, its e-mail, phone and
 *     language null (`erasePerson`). The memberships stay, disabled:
 *     authorship points at them. The login's id stays on the row for a time,
 *     so that the login is neither linked nor made a person again.
 *
 * Nothing is half written: a failure anywhere undoes all of it.
 *
 * **What the person confirmed.** With the origin `self`, the request carries
 * the organizations the person was told would be disabled. The plan is made
 * again under the locks and compared (`confirmsPlan`): when it is not those
 * organizations exactly, nothing is written and the answer is 409 `CONFLICT`
 * with `details.reason` `deletion_plan_changed`. No organization is disabled
 * that the person did not see. The other two origins confirm nothing: nobody
 * was asked, and with `provider` the login is already gone.
 *
 * **The locks, always in this order:**
 *
 *  1. the person's row (`lockPersonForDeletion`): two deletions of one
 *     person, and a creation of its own organization, run one after the
 *     other, and no membership is made for the person meanwhile;
 *  2. every membership of the person, by membership id
 *     (`lockPersonMemberships`): a change of one of them (an invitation
 *     being accepted, a role or a status changed by the team) either
 *     committed before, and is read, or waits;
 *  3. the team's lock of each organization the person is an active owner
 *     of, by organization id (`lockActiveOwners`): its active owners are
 *     counted as every change that takes an owner away leaves them;
 *  4. the rows of those organizations, by id (`lockOrganizationRows`): their
 *     status and partner are read as they stay.
 *
 * It is the order of the team's writes (the membership, then the team's
 * lock). All the memberships are locked before the first team's lock, and
 * the organizations are taken in the order of their ids, so two deletions
 * that share organizations never wait for each other. Only then is the plan
 * read (`readAccountDeletionFacts`), in one statement, and nothing it read
 * can change before the commit.
 *
 * **An account already deleted** is left as it is: the answer says where
 * the deletion stands, whatever was confirmed this time. With the origin
 * `provider`, the provider's confirmation is recorded when it was missing.
 *
 * **After the commit**, none of which can fail the deletion: the cancelled
 * invitations are revoked at the identity provider, the cache of each
 * disabled organization is dropped, and one log line says what happened,
 * with ids and counts. The login itself is deleted at the identity provider
 * by the caller, after this: `state` is `pending` until
 * `confirmProviderDeletion` records it.
 *
 * No log line, error or audit event here carries a name, an e-mail or a
 * phone: ids, codes and counts only.
 */

import type { FastifyBaseLogger } from "fastify";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  disableOrganizationLeftWithoutOwner,
  type OwnerDepartureAuthor,
} from "@/modules/organizations/lifecycle.js";
import { disabledWhenLastOwnerLeaves } from "@/modules/organizations/policy.js";
import {
  invalidateOrganizationCache,
  lockOrganizationRows,
} from "@/modules/organizations/repository.js";
import { type ClerkClient, clerkClientFromEnv } from "@/modules/team/clerk-client.js";
import {
  type CancelledInvitation,
  recordCancellation,
  revokeCancelledAtClerk,
} from "@/modules/team/invitations.js";
import type { TeamAuthorRef } from "@/modules/team/invitations.repository.js";
import {
  type AccountDeletionFactRow,
  clearBusinessFunctions,
  endMembershipOfDeletedAccount,
  lockActiveOwners,
  lockPersonMemberships,
  readAccountDeletionFacts,
} from "@/modules/team/members.repository.js";
import {
  confirmProviderDeletion,
  erasePerson,
  lockPersonForDeletion,
  type PersonDeletionOrigin,
  type PersonDeletionState,
  type TeamDbOrTx,
} from "@/modules/team/repository.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errorForLog } from "@/shared/error-log.js";
import { errors } from "@/shared/errors.js";
import { contextLogger } from "@/shared/logger.js";

/** The reason recorded with an invitation cancelled because its person's account was deleted. */
export const ACCOUNT_DELETED_REASON = "account_deleted";

/** The `details.reason` of the refusal when what was confirmed is not the plan. */
export const DELETION_PLAN_CHANGED = "deletion_plan_changed";

export type AccountDeletionOrigin = PersonDeletionOrigin;

/** What the deletion of the account does to one organization the person is active in. */
export type AccountDeletionEffect = "organization_disabled" | "membership_ends";

/** One active membership of the person, and what its deletion does there. */
export interface AccountDeletionMembership {
  membership_id: string;
  organization: {
    id: string;
    name: string;
    /** `active`, `suspended`, `disabled` or `deleted`, as it is before the deletion. */
    status: string;
  };
  effect: AccountDeletionEffect;
  /** The organization's other active people. */
  other_active_members: number;
}

/** What the deletion of a person's account will do, before anything is written. */
export interface AccountDeletionPlan {
  /** One per `active` membership, in the order read (the organization's name). */
  memberships: AccountDeletionMembership[];
  /**
   * The `invited` memberships that are cancelled, each with its
   * organization's status and whether its invitation is open.
   */
  invitations: Array<{
    membership_id: string;
    organization_id: string;
    organization_status: string;
    open: boolean;
  }>;
  /** The `invited` memberships a partner's person points at: left as they are. */
  keptInvitations: Array<{ membership_id: string; organization_id: string }>;
  /** The organizations that are disabled, in the order of their ids. */
  disabledOrganizationIds: string[];
}

/**
 * Pure: the plan of a deletion, from what was read about each membership of
 * the person (`readAccountDeletionFacts`).
 *
 * An organization is disabled only when all of this holds: the person's
 * membership there is `active` with the role `owner`; no other membership
 * there is an active owner; and the organization is one this applies to
 * (`disabledWhenLastOwnerLeaves`: no partner, `active` or `suspended`). In
 * every other organization the person is active in, the membership just
 * ends. An `invited` membership is never an owner: it is cancelled, or kept
 * when a partner's person points at it. A `disabled` one is not part of the
 * plan.
 */
export function planAccountDeletion(facts: readonly AccountDeletionFactRow[]): AccountDeletionPlan {
  const plan: AccountDeletionPlan = {
    memberships: [],
    invitations: [],
    keptInvitations: [],
    disabledOrganizationIds: [],
  };
  for (const fact of facts) {
    if (fact.status === "invited") {
      if (fact.partner_person) {
        plan.keptInvitations.push({
          membership_id: fact.membership_id,
          organization_id: fact.organization_id,
        });
      } else {
        plan.invitations.push({
          membership_id: fact.membership_id,
          organization_id: fact.organization_id,
          organization_status: fact.organization_status,
          open: fact.open_invitation,
        });
      }
      continue;
    }
    if (fact.status !== "active") continue;

    const lastOwner = fact.role === "owner" && fact.other_active_owners === 0;
    const disabled =
      lastOwner &&
      disabledWhenLastOwnerLeaves({
        status: fact.organization_status,
        partnerOwned: fact.partner_owned,
      });
    plan.memberships.push({
      membership_id: fact.membership_id,
      organization: {
        id: fact.organization_id,
        name: fact.organization_name,
        status: fact.organization_status,
      },
      effect: disabled ? "organization_disabled" : "membership_ends",
      other_active_members: fact.other_active_members,
    });
    if (disabled) plan.disabledOrganizationIds.push(fact.organization_id);
  }
  plan.disabledOrganizationIds.sort();
  return plan;
}

/**
 * Pure: how many invitations the person sees as pending and the deletion
 * cancels: the open ones, in organizations that are not deleted (the ones a
 * login's own read shows as `invited`). The deletion cancels the others too.
 */
export function pendingInvitationCount(plan: AccountDeletionPlan): number {
  return plan.invitations.filter(
    (invitation) => invitation.open && invitation.organization_status !== "deleted",
  ).length;
}

/**
 * Pure: whether the organizations the person confirmed are exactly the ones
 * the plan disables. The order does not matter, nor the letter case of an
 * id, nor an id given twice; one missing or one too many is a mismatch.
 */
export function confirmsPlan(
  plan: AccountDeletionPlan,
  confirmedOrganizationIds: readonly string[],
): boolean {
  const confirmed = new Set(confirmedOrganizationIds.map((id) => id.toLowerCase()));
  const planned = new Set(plan.disabledOrganizationIds.map((id) => id.toLowerCase()));
  if (confirmed.size !== planned.size) return false;
  for (const id of planned) {
    if (!confirmed.has(id)) return false;
  }
  return true;
}

/**
 * The plan of the person's deletion as it is now, read without a lock: what
 * a person is shown before it confirms. The deletion makes it again under
 * its locks and compares.
 */
export async function readAccountDeletionPlan(
  personId: string,
  db: TeamDbOrTx = getDb(),
): Promise<AccountDeletionPlan> {
  return planAccountDeletion(await readAccountDeletionFacts(db, personId));
}

/** A deletion, by its origin: each names the person its own way. */
export type AccountDeletionRequest =
  | {
      origin: "self";
      personId: string;
      /** The organizations the person was told would be disabled, as it saw them. */
      confirmedOrganizationIds: readonly string[];
    }
  /** The identity provider deleted this login. */
  | { origin: "provider"; clerkUserId: string }
  | { origin: "operator"; personId: string };

/** What a deletion did. Ids, codes and counts only. */
export interface AccountDeletionResult {
  /**
   * `deleted`: this call deleted the account. `already_deleted`: it was
   * deleted before, and nothing of it was written again. `no_person`: there
   * is no such person.
   */
  outcome: "deleted" | "already_deleted" | "no_person";
  personId: string | null;
  /**
   * Where the deletion stands after this call: `pending` while the login is
   * still to be deleted at the identity provider, `deleted` once that is
   * recorded. Null with `no_person`.
   */
  state: PersonDeletionState | null;
  origin: AccountDeletionOrigin;
  membershipsEnded: number;
  /** The organizations disabled by this call, in the order of their ids. */
  organizationsDisabled: string[];
  invitationsCancelled: number;
  /** Invitations left as they are: a partner's person points at their membership. */
  invitationsKept: number;
  /** Whether this call recorded that the identity provider has deleted the login. */
  providerConfirmed: boolean;
}

/** What a deletion asks besides the database; a test gives its own. */
export interface AccountDeletionDeps {
  /** Null: Clerk is not configured, and no cancelled invitation is revoked there. */
  clerk: ClerkClient | null;
  log: Pick<FastifyBaseLogger, "info" | "warn">;
}

function defaultDeps(): AccountDeletionDeps {
  return { clerk: clerkClientFromEnv(env()), log: contextLogger() };
}

/** What the transaction leaves to do after its commit. */
interface Committed {
  result: AccountDeletionResult;
  cancelled: CancelledInvitation[];
}

function nothingDone(
  request: AccountDeletionRequest,
  over: Partial<AccountDeletionResult>,
): AccountDeletionResult {
  return {
    outcome: "no_person",
    personId: null,
    state: null,
    origin: request.origin,
    membershipsEnded: 0,
    organizationsDisabled: [],
    invitationsCancelled: 0,
    invitationsKept: 0,
    providerConfirmed: false,
    ...over,
  };
}

/** The authors of a deletion's writes in one organization, by its origin. */
function authorsOf(
  origin: AccountDeletionOrigin,
  membershipId: string,
): { audit: OwnerDepartureAuthor; row: TeamAuthorRef } {
  switch (origin) {
    // The person, by its own membership in that organization.
    case "self":
      return {
        audit: { kind: "user", userId: membershipId },
        row: { type: "user", id: membershipId },
      };
    case "provider":
      return { audit: { kind: "system" }, row: { type: "system", id: null } };
    case "operator":
      return { audit: { kind: "cli" }, row: { type: "system", id: null } };
  }
}

/**
 * Deletes a person's account (see the file's comment). Returns what it did;
 * throws 409 `deletion_plan_changed`, with nothing written, when the person's
 * confirmation is not the plan read under the locks. A failure of the
 * database goes through, and nothing is written then.
 */
export async function deleteAccount(
  request: AccountDeletionRequest,
  deps: AccountDeletionDeps = defaultDeps(),
): Promise<AccountDeletionResult> {
  const { result, cancelled } = await getDb().transaction(async (tx): Promise<Committed> => {
    // 1. The person's row.
    const person = await lockPersonForDeletion(
      tx,
      request.origin === "provider"
        ? { clerkUserId: request.clerkUserId }
        : { personId: request.personId },
    );
    if (!person) return { result: nothingDone(request, {}), cancelled: [] };

    if (person.deletion !== null) {
      // Deleted before: the first deletion stands. The provider's event after
      // it is the confirmation that the login is gone.
      const confirmed =
        request.origin === "provider" && person.deletion === "pending"
          ? await confirmProviderDeletion(tx, person.id)
          : false;
      return {
        result: nothingDone(request, {
          outcome: "already_deleted",
          personId: person.id,
          state: confirmed ? "deleted" : person.deletion,
          providerConfirmed: confirmed,
        }),
        cancelled: [],
      };
    }

    // 2. Every membership of the person, by membership id.
    const locked = await lockPersonMemberships(tx, person.id);
    // 3. The team's lock of each organization it is an active owner of, by
    // organization id; 4. then those organizations' rows.
    const owned = [
      ...new Set(
        locked
          .filter((membership) => membership.status === "active" && membership.role === "owner")
          .map((membership) => membership.organization_id),
      ),
    ].sort();
    for (const organizationId of owned) await lockActiveOwners(tx, organizationId);
    if (owned.length > 0) await lockOrganizationRows(tx, owned);

    // The plan, read once under the locks, and what the person confirmed.
    const plan = planAccountDeletion(await readAccountDeletionFacts(tx, person.id));
    if (request.origin === "self" && !confirmsPlan(plan, request.confirmedOrganizationIds)) {
      throw errors.conflict("What the deletion of the account would do has changed", {
        reason: DELETION_PLAN_CHANGED,
      });
    }

    // The invitations not accepted.
    const cancelled: CancelledInvitation[] = [];
    let kept = plan.keptInvitations.length;
    for (const invitation of plan.invitations) {
      const recorded = await recordCancellation(
        tx,
        invitation.organization_id,
        { id: invitation.membership_id, person_id: person.id },
        authorsOf(request.origin, invitation.membership_id).audit,
        ACCOUNT_DELETED_REASON,
      );
      if (recorded === null) kept += 1;
      else cancelled.push(recorded);
    }

    // The active memberships, by membership id.
    const ending = [...plan.memberships].sort((a, b) =>
      a.membership_id < b.membership_id ? -1 : a.membership_id > b.membership_id ? 1 : 0,
    );
    let ended = 0;
    for (const membership of ending) {
      const authors = authorsOf(request.origin, membership.membership_id);
      const wasActive = await endMembershipOfDeletedAccount(tx, {
        organizationId: membership.organization.id,
        membershipId: membership.membership_id,
        author: authors.row,
      });
      // Locked and read as active a moment ago: this cannot be false.
      if (!wasActive) throw errors.internal("team: a membership to end was not active any more");
      ended += 1;
      await writeAuditEvent(
        tx,
        {
          organizationId: membership.organization.id,
          entityType: "membership",
          entityId: membership.membership_id,
          action: "team.member_account_deleted",
          before: { status: "active" },
          after: { status: "disabled", origin: request.origin },
        },
        authors.audit,
      );
    }

    // The organizations left without an owner, by organization id.
    const disabled: string[] = [];
    for (const organizationId of plan.disabledOrganizationIds) {
      const membership = plan.memberships.find((item) => item.organization.id === organizationId);
      if (!membership) throw errors.internal("team: an organization to disable has no membership");
      const done = await disableOrganizationLeftWithoutOwner(tx, {
        organizationId,
        membershipId: membership.membership_id,
        author: authorsOf(request.origin, membership.membership_id).audit,
      });
      if (done) disabled.push(organizationId);
    }

    // What identifies the person.
    await clearBusinessFunctions(tx, person.id);
    // The provider has nothing left to delete when its own event brought the
    // deletion, or when the person never had a login.
    const providerConfirmed = request.origin === "provider" || !person.has_login;
    const erased = await erasePerson(tx, {
      personId: person.id,
      origin: request.origin,
      providerConfirmed,
    });
    // The row is locked and was read as not deleted.
    if (!erased) throw errors.internal("team: the person to delete could not be erased");

    return {
      result: {
        outcome: "deleted",
        personId: person.id,
        state: providerConfirmed ? "deleted" : "pending",
        origin: request.origin,
        membershipsEnded: ended,
        organizationsDisabled: disabled,
        invitationsCancelled: cancelled.length,
        invitationsKept: kept,
        providerConfirmed,
      },
      cancelled,
    };
  });

  // After the commit: none of this can undo or fail the deletion.
  for (const invitation of cancelled) {
    try {
      await revokeCancelledAtClerk(invitation, deps);
    } catch (err) {
      deps.log.warn(
        {
          err: errorForLog(err),
          organization_id: invitation.organizationId,
          membership_id: invitation.membershipId,
        },
        "team: a cancelled invitation of a deleted account could not be revoked",
      );
    }
  }
  for (const organizationId of result.organizationsDisabled) {
    try {
      await invalidateOrganizationCache(organizationId);
    } catch (err) {
      deps.log.warn(
        { err: errorForLog(err), organization_id: organizationId },
        "team: the cache of a disabled organization could not be dropped",
      );
    }
  }
  if (result.outcome !== "no_person") {
    deps.log.info(
      {
        person_id: result.personId,
        origin: result.origin,
        outcome: result.outcome,
        state: result.state,
        memberships_ended: result.membershipsEnded,
        organizations_disabled: result.organizationsDisabled,
        invitations_cancelled: result.invitationsCancelled,
        invitations_kept: result.invitationsKept,
      },
      "team: the deletion of an account",
    );
  }
  return result;
}
