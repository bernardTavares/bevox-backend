/**
 * The lifecycle of an organization, whatever the way in (staff routes, a
 * partner's key, the command line, a login's own creation): create one, and
 * change its status. Every change writes its audit event in the same
 * transaction (`audit.ts`). The audited edits of an existing organization are
 * in `service.ts`.
 *
 * One status change is nobody's request: an organization is disabled when
 * the account of its only active owner is deleted
 * (`disableOrganizationLeftWithoutOwner`). It has a function of its own, so
 * that `mayChangeStatus` stays the rule of every status change somebody asks
 * for, and gives a `user` nothing.
 *
 * Two functions create, over one core (`insertAudited`: the row and its
 * `organization.created`), and differ in the owner: `createOrganization`
 * (staff, partner, command line) may invite one, and
 * `createOrganizationForLogin` makes the login's own person the active owner.
 *
 * The pure rules (the author, the check of a creation's input, who may change
 * a status) live in `policy.ts` and are re-exported here.
 */

import { getDb } from "@/db/client.js";
import {
  deliverInvitation,
  type InvitationDeps,
  type PendingInvitation,
  recordInvitation,
} from "@/modules/team/invitations.js";
import { listLoginMemberships } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILE_IDS } from "@/modules/team/platform-profiles.js";
import { findOrCreateMembership, lockLoginPerson } from "@/modules/team/repository.js";
import { type AuditAuthor, writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { writeOrganizationAudit } from "./audit.js";
import {
  checkCreateOrganizationInput,
  checkStatusReason,
  mayChangeStatus,
  mayLoginCreateOrganization,
  NICHE_TO_BE_DEFINED,
  ORGANIZATION_STATUS_TARGETS,
  OWNER_ACCOUNT_DELETED_REASON,
  statusChangeAction,
  statusChangedByOf,
  type CheckedCreateOrganizationInput,
  type CreateOrganizationInput,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "./policy.js";
import {
  countPartnerOrganizations,
  disableOrganizationWithoutOwner,
  findOrganizationByPartnerExternalId,
  insertOrganization,
  invalidateOrganizationCache,
  lockPartnerForCreation,
  readOrganization,
  updateOrganizationStatus,
  type OrganizationDbOrTx,
  type OrganizationRow,
} from "./repository.js";
import { openSignupGate, type SignupGate } from "./signup-gate.js";

export {
  checkCreateOrganizationInput,
  mayChangeStatus,
  ORGANIZATION_STATUS_TARGETS,
  type CheckedCreateOrganizationInput,
  type CreateOrganizationInput,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "./policy.js";
export { getOrganizationStatus } from "./repository.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A status change that loses a race reads again and decides again; after
// this many attempts it gives up with a conflict.
const STATUS_ATTEMPTS = 3;

/** The fields an `organization.created` event records. */
function createdFields(row: OrganizationRow): Record<string, unknown> {
  return {
    name: row.name,
    business_name: row.business_name,
    legal_name: row.legal_name,
    niche: row.niche,
    timezone: row.timezone,
    currency: row.currency,
    locale: row.locale,
    status: row.status,
    ai_mode: row.ai_mode,
    onboarding_stage: row.onboarding_stage,
    partner_id: row.partner_id,
    external_id: row.external_id,
  };
}

/**
 * The core of every creation: inserts the active organization and writes its
 * `organization.created` by the author, in the caller's transaction. Null,
 * with nothing written, when the insert did nothing (the partner's
 * identifier is taken).
 */
async function insertAudited(
  tx: OrganizationDbOrTx,
  values: CheckedCreateOrganizationInput,
  author: OrganizationAuthor,
  reason: string | null,
): Promise<OrganizationRow | null> {
  const organization = await insertOrganization(tx, { id: uuidv7(), ...values });
  if (!organization) return null;
  await writeOrganizationAudit(
    tx,
    {
      organizationId: organization.id,
      action: "organization.created",
      reason,
      before: null,
      after: createdFields(organization),
    },
    author,
  );
  return organization;
}

/** What the creation's transaction leaves: the organization, and the owner's invitation to send. */
interface Creation {
  organization: OrganizationRow;
  created: boolean;
  pending: PendingInvitation | null;
}

/**
 * A repeated creation answers with the organization the identifier already
 * names, and invites nobody.
 */
function alreadyCreated(existing: OrganizationRow): Creation {
  if (existing.status === "deleted") {
    // The unique index still holds the identifier of a deleted organization,
    // so a new one cannot take it.
    throw errors.conflict("The partner's identifier belongs to a deleted organization", {
      field: "externalId",
    });
  }
  return { organization: existing, created: false, pending: null };
}

/**
 * Creates an active organization and writes `organization.created`, in one
 * transaction.
 *
 * - The input is checked first (`checkCreateOrganizationInput`): nothing has a
 *   hidden default, and the business name takes the name when not given.
 * - With a partner, the partner's row is locked for the transaction, so the
 *   creations for one partner run one after the other.
 * - Repeatable: when the partner already has an organization with this
 *   external id, it is returned unchanged with `created: false` (the body is
 *   not compared). The partial unique index is the last guard: on its
 *   conflict the existing row is read and returned.
 * - A partner author may not go over `partners.max_organizations`
 *   (organizations not deleted): `PARTNER_ORGANIZATION_LIMIT`. Staff, users
 *   and the command line are not limited.
 * - With an owner (a name and an e-mail), the owner is invited with the
 *   platform profile `owner` (`src/modules/team/invitations.ts`): the person,
 *   the `invited` membership and the invitation row in the same transaction,
 *   the call to Clerk after the commit, then the row updated. A repeated
 *   creation invites nobody. The answer does not change.
 */
export async function createOrganization(
  input: CreateOrganizationInput,
  author: OrganizationAuthor,
  reason?: string,
  invitationDeps?: InvitationDeps,
): Promise<{ organization: OrganizationRow; created: boolean }> {
  const { owner, ...checked } = checkCreateOrganizationInput(input, author);
  const reasonText = typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : null;

  const outcome = await getDb().transaction(async (tx): Promise<Creation> => {
    const { partnerId, externalId } = checked;
    if (partnerId !== null) {
      const partner = await lockPartnerForCreation(tx, partnerId);
      if (!partner) throw errors.notFound("Partner", partnerId);
      if (externalId !== null) {
        const existing = await findOrganizationByPartnerExternalId(tx, partnerId, externalId);
        if (existing) return alreadyCreated(existing);
      }
      if (author.kind === "partner") {
        const count = await countPartnerOrganizations(tx, partnerId);
        if (count >= partner.max_organizations) {
          throw errors.partnerOrganizationLimit(partner.max_organizations);
        }
      }
    }

    const organization = await insertAudited(tx, checked, author, reasonText);
    if (!organization) {
      // Only the (partner, external id) index can make the insert do nothing.
      const existing =
        partnerId !== null && externalId !== null
          ? await findOrganizationByPartnerExternalId(tx, partnerId, externalId)
          : null;
      if (!existing) throw errors.internal("organization insert did nothing");
      return alreadyCreated(existing);
    }

    // The owner: an invited membership with the platform profile `owner` and
    // its invitation row, in this transaction; Clerk is called after it.
    const pending =
      owner === null
        ? null
        : await recordInvitation(
            tx,
            organization.id,
            author,
            { name: owner.name, email: owner.email, profileKeyOrId: "owner" },
            new Date(),
            reasonText,
          );
    return { organization, created: true, pending };
  });

  if (outcome.pending) await deliverInvitation(outcome.pending, invitationDeps);
  return { organization: outcome.organization, created: outcome.created };
}

/** What a login gives to create its own organization: nothing has a hidden default. */
export interface OwnOrganizationInput {
  name: string;
  timezone: string;
  currency: string;
  locale: string;
}

/** What the creation by a login asks; only a test gives its own. */
export interface OwnOrganizationDeps {
  signupGate: SignupGate;
}

/**
 * Creates an active organization whose active owner is the person of a
 * login, in one transaction. The person and its login are already known
 * (`requireLogin()`); no partner, no invitation and no call to Clerk.
 *
 * - The input is checked first, as in every creation; the niche is not
 *   asked: it is the reserved `NICHE_TO_BE_DEFINED`.
 * - The person's row is locked for the transaction, before its memberships
 *   are read, so two creations by one person run one after the other, and a
 *   membership another transaction is making is waited for and seen.
 * - The sign-up gate (`signup-gate.ts`): refused, 403 `FORBIDDEN` with
 *   `details.reason` `signup_not_released`.
 * - One organization per sign-up (`mayLoginCreateOrganization`): a person
 *   that is, or once was, an active member of an organization is refused,
 *   409 `CONFLICT` with `details.reason` `already_has_organization`. An
 *   invitation the person has not accepted does not count.
 * - The owner's membership is `active`, with the platform profile `owner`.
 *   Its id is made first: it is the author (`user`) of everything here.
 * - Two audit events: `organization.created`, and
 *   `team.member_registered_by_signup` with ids and codes only (never a
 *   name or an e-mail).
 *
 * A refusal writes nothing.
 */
export async function createOrganizationForLogin(
  personId: string,
  input: OwnOrganizationInput,
  deps: OwnOrganizationDeps = { signupGate: openSignupGate },
): Promise<{ organization: OrganizationRow; membershipId: string }> {
  const membershipId = uuidv7();
  const author: OrganizationAuthor = { kind: "user", userId: membershipId };
  const { owner: _owner, ...checked } = checkCreateOrganizationInput(
    {
      name: input.name,
      niche: NICHE_TO_BE_DEFINED,
      timezone: input.timezone,
      currency: input.currency,
      locale: input.locale,
    },
    author,
  );

  const organization = await getDb().transaction(async (tx) => {
    const person = await lockLoginPerson(tx, personId);
    // The guard has just read this person.
    if (!person) throw errors.internal("organizations: the login's person is no longer there");
    // The person's account was deleted after the guard let the request in:
    // the deletion held this row first (the row then comes as a
    // `DeletedLoginPersonRow`). As the guard answers a deleted account, and
    // nothing is created for it.
    if ("deletion" in person) {
      throw errors.unauthenticated("The account of this login was deleted");
    }
    if (!(await deps.signupGate(tx, person))) {
      throw errors.forbidden("Creating an organization is not open to this person yet", {
        reason: "signup_not_released",
      });
    }
    if (!mayLoginCreateOrganization(await listLoginMemberships(person.id, tx))) {
      throw errors.conflict("The person is or was a member of an organization", {
        reason: "already_has_organization",
      });
    }

    const created = await insertAudited(tx, checked, author, null);
    if (!created) throw errors.internal("organization insert did nothing");
    await findOrCreateMembership(tx, {
      id: membershipId,
      personId: person.id,
      organizationId: created.id,
      role: "owner",
      author: { type: "user", id: membershipId },
      createdAt: new Date(),
    });
    await writeAuditEvent(
      tx,
      {
        organizationId: created.id,
        entityType: "membership",
        entityId: membershipId,
        action: "team.member_registered_by_signup",
        before: null,
        after: {
          person_id: person.id,
          membership_id: membershipId,
          profile_id: PLATFORM_PROFILE_IDS.owner,
          role: "owner",
          status: "active",
        },
      },
      author,
    );
    return created;
  });
  return { organization, membershipId };
}

/**
 * Changes the organization's status, records who changed it, when and why,
 * and writes `organization.suspended`, `organization.reactivated` or
 * `organization.disabled`, in one transaction.
 *
 * - An organization that does not exist or is deleted: not found. So is one
 *   that is not the partner's own, for a partner author.
 * - The status it already has: nothing is written; the organization is
 *   returned.
 * - A change the author may not make (`mayChangeStatus`):
 *   `ORGANIZATION_STATUS_FORBIDDEN`.
 * - The update applies only if the status is still the one read; otherwise
 *   the organization is read again and the decision taken again.
 */
export async function changeOrganizationStatus(
  organizationId: string,
  target: OrganizationStatusTarget,
  reason: string,
  author: OrganizationAuthor,
): Promise<OrganizationRow> {
  if (!ORGANIZATION_STATUS_TARGETS.includes(target)) {
    throw errors.invalidInput("status: must be active, suspended or disabled", {
      field: "status",
    });
  }
  const reasonText = checkStatusReason(reason);
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) {
    throw errors.notFound("Organization", organizationId);
  }

  for (let attempt = 0; attempt < STATUS_ATTEMPTS; attempt++) {
    const outcome = await getDb().transaction(async (tx) => {
      const current = await readOrganization(tx, organizationId);
      if (!current || current.status === "deleted") {
        throw errors.notFound("Organization", organizationId);
      }
      if (author.kind === "partner" && current.partner_id !== author.partnerId) {
        throw errors.notFound("Organization", organizationId);
      }
      if (current.status === target) return { organization: current, changed: false };

      const allowed = mayChangeStatus(
        { status: current.status, statusChangedBy: current.status_changed_by },
        target,
        author,
      );
      const changedBy = statusChangedByOf(author);
      if (!allowed || changedBy === null) {
        throw errors.organizationStatusForbidden(current.status, target);
      }

      const updated = await updateOrganizationStatus(tx, {
        id: organizationId,
        from: current.status,
        to: target,
        changedBy,
        reason: reasonText,
      });
      // The status moved between the read and the update: decide again.
      if (!updated) return null;

      await writeOrganizationAudit(
        tx,
        {
          organizationId,
          action: statusChangeAction(target),
          reason: reasonText,
          before: { status: current.status },
          after: { status: target },
        },
        author,
      );
      return { organization: updated, changed: true };
    });

    if (outcome) {
      if (outcome.changed) await invalidateOrganizationCache(organizationId);
      return outcome.organization;
    }
  }
  throw errors.conflict("The organization's status kept changing; try again", {
    organization_id: organizationId,
  });
}

/**
 * Who is behind an organization disabled because its only owner's account
 * was deleted: the person, by its own membership there; the identity
 * provider's event (`system`); or the command line.
 */
export type OwnerDepartureAuthor = Extract<AuditAuthor, { kind: "user" | "system" | "cli" }>;

/**
 * Disables an organization whose only active owner's account is being
 * deleted, in the caller's transaction, and writes `organization.disabled`
 * with the fixed reason `OWNER_ACCOUNT_DELETED_REASON` and the membership
 * that left. `status_changed_by` is `user` when the person asked, `system`
 * otherwise.
 *
 * The caller (`src/modules/team/account-deletion.ts`) decides that the owner
 * is the last one, under the team's lock, and that the organization is one
 * this applies to (`disabledWhenLastOwnerLeaves`). The statement repeats the
 * second: a partner's organization, or one that is neither `active` nor
 * `suspended`, is left as it is, and then nothing is recorded and false is
 * returned. `mayChangeStatus` is not asked: this is no author's status
 * change, and only staff reopens the organization afterwards.
 *
 * The cache is not touched here: the caller drops it after its commit
 * (`invalidateOrganizationCache`).
 */
export async function disableOrganizationLeftWithoutOwner(
  tx: OrganizationDbOrTx,
  input: { organizationId: string; membershipId: string; author: OwnerDepartureAuthor },
): Promise<boolean> {
  const disabled = await disableOrganizationWithoutOwner(tx, {
    id: input.organizationId,
    changedBy: input.author.kind === "user" ? "user" : "system",
  });
  if (!disabled) return false;
  await writeAuditEvent(
    tx,
    {
      organizationId: input.organizationId,
      entityType: "organization",
      entityId: input.organizationId,
      action: statusChangeAction("disabled"),
      reason: OWNER_ACCOUNT_DELETED_REASON,
      before: { status: disabled.previous_status },
      after: { status: "disabled", membership_id: input.membershipId },
    },
    input.author,
  );
  return true;
}
