/**
 * The lifecycle of an organization, whatever the way in (staff routes, a
 * partner's key, the command line): create one, and change its status. Every
 * change writes its audit event in the same transaction (`audit.ts`). The
 * audited edits of an existing organization are in `service.ts`.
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
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { writeOrganizationAudit } from "./audit.js";
import {
  checkCreateOrganizationInput,
  checkStatusReason,
  mayChangeStatus,
  ORGANIZATION_STATUS_TARGETS,
  statusChangeAction,
  statusChangedByOf,
  type CreateOrganizationInput,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "./policy.js";
import {
  countPartnerOrganizations,
  findOrganizationByPartnerExternalId,
  insertOrganization,
  invalidateOrganizationCache,
  lockPartnerForCreation,
  readOrganization,
  updateOrganizationStatus,
  type OrganizationRow,
} from "./repository.js";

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

    const organization = await insertOrganization(tx, { id: uuidv7(), ...checked });
    if (!organization) {
      // Only the (partner, external id) index can make the insert do nothing.
      const existing =
        partnerId !== null && externalId !== null
          ? await findOrganizationByPartnerExternalId(tx, partnerId, externalId)
          : null;
      if (!existing) throw errors.internal("organization insert did nothing");
      return alreadyCreated(existing);
    }

    await writeOrganizationAudit(
      tx,
      {
        organizationId: organization.id,
        action: "organization.created",
        reason: reasonText,
        before: null,
        after: createdFields(organization),
      },
      author,
    );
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
