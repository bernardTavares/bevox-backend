/**
 * Invitations to an organization's team, through Clerk's application
 * invitations (ADR-013; `clerk-client.ts`).
 *
 *  - **Invite** (`invite`): the person of the e-mail (ignoring case) is found
 *    or created. A person already `active` or `disabled` in the organization
 *    is refused (409 `TEAM_INVALID_STATE`, `already_member`); one already
 *    `invited` there is a resend. Otherwise an `invited` membership is
 *    created with the profile given (a platform key or a profile of the
 *    organization), the adjustments given (none by default, checked by
 *    `validateAdjustments`) and the role of its effective access. A profile
 *    and adjustments that give the role `owner` without the module `team`
 *    are refused (409 `owner_needs_team`, `ownerWithoutTeam`), for every
 *    author and for the owner named at an organization's creation, which is
 *    recorded here too. Then the invitation is sent and a row records it.
 *    Audit event `team.member_invited`.
 *  - **Resend** (`resend`): only for an `invited` membership (409
 *    `not_invited` otherwise). The previous invitation Clerk took is revoked
 *    there (a failure to revoke is recorded on its row and does not stop the
 *    resend), and a new one is sent, with a new row. Audit event
 *    `team.invitation_resent`.
 *  - **Cancel** (`cancel`): only for an `invited` membership (409
 *    `not_invited` otherwise). Its open rows become `revoked`, the membership
 *    is deleted (it was never active), and the invitations Clerk took are
 *    revoked there. Audit event `team.invitation_cancelled`. Its two halves
 *    are also there on their own, for a caller that cancels inside its own
 *    transaction with the membership already locked (the deletion of an
 *    account): `recordCancellation` writes, and `revokeCancelledAtClerk`
 *    calls Clerk after that caller's commit.
 *
 * A caller may add a check to each (`InviteAuthorization`,
 * `InvitationAuthorization`), run in the transaction with the membership
 * locked, before anything is written: the routes of the team check their
 * rules there. Resend and cancel also take a staff member's reason, recorded
 * with their audit event.
 *
 * Every write to the database is one transaction; Clerk is called after the
 * commit, and the row is then updated: `sent` with Clerk's id, or `failed`
 * with a short code (`timeout`, `http_5xx`, `rate_limited`, `network`,
 * `http_4xx`, `invalid_response`). Without `CLERK_SECRET_KEY` the row stays
 * `not_sent`. In both cases the membership stays `invited` and the action
 * succeeds; a resend tries again.
 *
 * Clerk gets the e-mail, in `public_metadata` only the membership id, and,
 * when `CLERK_INVITE_REDIRECT_URL` is set, that address with the
 * organization's id (`invitationReturnUrl`). No log line, error or audit
 * event carries a name, an e-mail or that address: ids, status and codes
 * only.
 */

import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { contextLogger } from "@/shared/logger.js";
import { effectiveAccess, type Role, validateAdjustments } from "@/modules/team/access.js";
import { inviteeEmailField, inviteeNameField } from "@/modules/team/invitation-schemas.js";
import {
  type ClerkClient,
  clerkClientFromEnv,
  clerkFailureCode,
} from "@/modules/team/clerk-client.js";
import {
  deleteMembership,
  insertInvitation,
  insertInvitedMembership,
  type InvitationStatus,
  latestSentInvitation,
  type LockedMembership,
  lockMembership,
  lockPersonMembership,
  membershipHasPartnerPerson,
  organizationExists,
  resolveInviteProfile,
  revokeOpenInvitations,
  type TeamAuthorRef,
  updateInvitation,
} from "@/modules/team/invitations.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import { findOrCreatePersonByEmail, type TeamDbOrTx } from "@/modules/team/repository.js";
import { ownerWithoutTeam } from "@/modules/team/team-policy.js";
import { type AuditAuthor, writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

/** The ids of the platform profiles: they never change, so nothing holds them. */
const PLATFORM_PROFILE_ID_SET: ReadonlySet<string> = new Set(PLATFORM_PROFILES.map((p) => p.id));

const inviteInputSchema = z.strictObject({
  name: inviteeNameField,
  email: inviteeEmailField,
  // A platform key (owner, admin, reception, professional) or a profile id.
  profileKeyOrId: z.string().trim().min(1).max(80),
  businessFunction: z.string().trim().min(1).max(80).optional(),
  // The new membership's own adjustments over its profile; none by default.
  adjustments: validateAdjustments.optional(),
});
export type InviteInput = z.input<typeof inviteInputSchema>;

/**
 * A check a caller adds to an invitation, run in its transaction before
 * anything is written there; it throws to refuse. `existing` is the person's
 * membership in the organization, locked, when there is one (then `invited`:
 * the invitation is a resend), null for a new membership; `role` is the
 * effective role the new membership would have. The routes of the team check
 * their rules here (`service.ts`).
 */
export type InviteAuthorization = (
  tx: TeamDbOrTx,
  existing: LockedMembership | null,
  role: Role,
) => Promise<void>;

/**
 * The same for a resend or a cancel: `membership` is the one named, locked,
 * already known to be `invited`.
 */
export type InvitationAuthorization = (
  tx: TeamDbOrTx,
  membership: LockedMembership,
) => Promise<void>;

/** What a resend or a cancel takes besides the membership. */
export interface InvitationActionOptions {
  /** Staff only: why. Recorded with the audit event. */
  reason?: string | null;
  authorize?: InvitationAuthorization;
}

/** Who invites: the audit trail's author. The command line is `cli`. */
export type InviteAuthor = AuditAuthor;

/** What Clerk the invitations go through; tests give their own. */
export interface InvitationDeps {
  /** Null: Clerk is not configured, and nothing is sent. */
  clerk: ClerkClient | null;
  /** The configured return address, as it is; each invitation adds its organization. */
  redirectUrl: string | undefined;
  now: () => Date;
  log: Pick<FastifyBaseLogger, "info" | "warn">;
}

function defaultDeps(): InvitationDeps {
  const cfg = env();
  return {
    clerk: clerkClientFromEnv(cfg),
    redirectUrl: cfg.CLERK_INVITE_REDIRECT_URL,
    now: () => new Date(),
    log: contextLogger(),
  };
}

/** The author as a team row stores it (the FAQ's convention; the command line is `system`). */
export function teamAuthorRef(author: AuditAuthor): TeamAuthorRef {
  switch (author.kind) {
    case "user":
      return { type: "user", id: author.userId };
    case "partner":
      return { type: "partner", id: author.partnerId };
    case "partner_person":
      return { type: "partner_person", id: author.personId };
    case "staff":
      return { type: "staff", id: author.staffId };
    case "cli":
    case "system":
      return { type: "system", id: null };
  }
}

/**
 * An invitation recorded in the database and not sent yet: what the call to
 * Clerk after the commit needs. Holds the e-mail: never logged.
 */
export interface PendingInvitation {
  organizationId: string;
  membershipId: string;
  personId: string;
  invitationId: string;
  email: string;
  /** Clerk's id of the invitation this one replaces, to revoke first. */
  replaces: { rowId: string; clerkInvitationId: string } | null;
  resent: boolean;
}

/** What an invitation ended as. */
export interface InvitationResult {
  membershipId: string;
  personId: string;
  invitationId: string;
  status: Extract<InvitationStatus, "sent" | "not_sent" | "failed">;
  errorCode: string | null;
  resent: boolean;
}

/** The input checked; INVALID_INPUT names the field, never the value. */
function checkInviteInput(input: InviteInput): z.output<typeof inviteInputSchema> {
  const parsed = inviteInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue && issue.path.length > 0 ? String(issue.path[0]) : "input";
    throw errors.invalidInput(`${field}: invalid`, { field });
  }
  return parsed.data;
}

/**
 * The new invitation row of an `invited` membership, in the caller's
 * transaction, with the previous invitation Clerk took (to revoke).
 */
async function recordResend(
  tx: TeamDbOrTx,
  organizationId: string,
  membership: { id: string; person_id: string; email: string | null },
  author: InviteAuthor,
  at: Date,
  reason: string | null,
): Promise<PendingInvitation> {
  if (membership.email === null) {
    throw errors.teamInvalidState("no_email", { membership_id: membership.id });
  }
  const previous = await latestSentInvitation(tx, membership.id);
  const invitationId = uuidv7();
  await insertInvitation(tx, {
    id: invitationId,
    membershipId: membership.id,
    organizationId,
    status: "not_sent",
    author: teamAuthorRef(author),
    at,
  });
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: "membership",
      entityId: membership.id,
      action: "team.invitation_resent",
      reason,
      after: { person_id: membership.person_id, invitation_id: invitationId },
    },
    author,
  );
  return {
    organizationId,
    membershipId: membership.id,
    personId: membership.person_id,
    invitationId,
    email: membership.email,
    replaces:
      previous && previous.clerk_invitation_id
        ? { rowId: previous.id, clerkInvitationId: previous.clerk_invitation_id }
        : null,
    resent: true,
  };
}

/**
 * Records an invitation in the caller's transaction: the person, the
 * `invited` membership (or the resend of the one there), the row and the
 * audit event. Nothing is sent: `deliverInvitation` does it after the
 * commit. The organization must exist (the caller checks it).
 */
export async function recordInvitation(
  tx: TeamDbOrTx,
  organizationId: string,
  author: InviteAuthor,
  input: InviteInput,
  at: Date,
  reason: string | null = null,
  authorize?: InviteAuthorization,
): Promise<PendingInvitation> {
  const v = checkInviteInput(input);
  const profile = await resolveInviteProfile(tx, organizationId, v.profileKeyOrId);
  if (!profile) throw errors.notFound("Access profile");
  const adjustments = v.adjustments ?? {};
  const role = effectiveAccess({
    profile: { role: profile.role, modules: [] },
    adjustments,
  }).role;

  const personId = await findOrCreatePersonByEmail(tx, {
    id: uuidv7(),
    name: v.name,
    email: v.email,
    createdAt: at,
  });

  const existing = await lockPersonMembership(tx, organizationId, personId);
  if (existing) {
    if (existing.status !== "invited") {
      throw errors.teamInvalidState("already_member", { membership_id: existing.id });
    }
    if (authorize) await authorize(tx, existing, role);
    return recordResend(tx, organizationId, { ...existing, email: v.email }, author, at, reason);
  }

  // A new membership takes its role from an organization's profile held
  // against a change until the commit: a change of the profile running at the
  // same time recomputes it, or waits for it.
  const held = PLATFORM_PROFILE_ID_SET.has(profile.id)
    ? profile
    : await resolveInviteProfile(tx, organizationId, profile.id, "share");
  if (!held) throw errors.notFound("Access profile");
  const newRole =
    held.role === profile.role
      ? role
      : effectiveAccess({ profile: { role: held.role, modules: [] }, adjustments }).role;
  if (authorize) await authorize(tx, null, newRole);
  // Nobody is invited as an owner without the module `team`, whoever invites
  // (a route, the command line, the owner at an organization's creation).
  if (ownerWithoutTeam({ profile: held, adjustments })) {
    throw errors.teamInvalidState("owner_needs_team", { profile_id: held.id });
  }
  const membershipId = uuidv7();
  await insertInvitedMembership(tx, {
    id: membershipId,
    personId,
    organizationId,
    profileId: profile.id,
    adjustments,
    role: newRole,
    businessFunction: v.businessFunction ?? null,
    author: teamAuthorRef(author),
    at,
  });
  const invitationId = uuidv7();
  await insertInvitation(tx, {
    id: invitationId,
    membershipId,
    organizationId,
    status: "not_sent",
    author: teamAuthorRef(author),
    at,
  });
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: "membership",
      entityId: membershipId,
      action: "team.member_invited",
      reason,
      after: {
        person_id: personId,
        profile_id: profile.id,
        role: newRole,
        status: "invited",
        invitation_id: invitationId,
      },
    },
    author,
  );
  return {
    organizationId,
    membershipId,
    personId,
    invitationId,
    email: v.email,
    replaces: null,
    resent: false,
  };
}

/**
 * Where an invitation's link lands: the configured address with the
 * organization's id in the `organization_id` parameter, in place of any
 * already there. The other parameters keep their values, and a fragment stays
 * after the query. Undefined when no address is configured. The parameter is
 * a shortcut for the page only: nothing in the backend reads it back, and no
 * permission depends on it.
 */
export function invitationReturnUrl(
  configured: string | undefined,
  organizationId: string,
): string | undefined {
  if (configured === undefined) return undefined;
  const url = new URL(configured);
  url.searchParams.set("organization_id", organizationId);
  return url.href;
}

/**
 * Sends a recorded invitation through Clerk, after the commit, and updates
 * its row. A resend first revokes the invitation it replaces; a failure
 * there is recorded on that row (`error_code`) and the resend goes on.
 * Never throws for Clerk: a failure is the row's `failed` status and code.
 */
export async function deliverInvitation(
  pending: PendingInvitation,
  deps: InvitationDeps = defaultDeps(),
): Promise<InvitationResult> {
  const db = getDb();
  const base = {
    membershipId: pending.membershipId,
    personId: pending.personId,
    invitationId: pending.invitationId,
    resent: pending.resent,
  };
  const ids = {
    organization_id: pending.organizationId,
    membership_id: pending.membershipId,
    invitation_id: pending.invitationId,
  };
  if (deps.clerk === null) {
    deps.log.info(ids, "team: Clerk is not configured; the invitation was not sent");
    return { ...base, status: "not_sent", errorCode: null };
  }

  if (pending.replaces) {
    try {
      await deps.clerk.revokeInvitation(pending.replaces.clerkInvitationId);
      await updateInvitation(db, pending.replaces.rowId, { status: "revoked" });
    } catch (err) {
      const code = clerkFailureCode(err);
      await updateInvitation(db, pending.replaces.rowId, { status: "sent", errorCode: code });
      deps.log.warn(
        { ...ids, replaced_invitation_id: pending.replaces.rowId, code },
        "team: the previous invitation could not be revoked at Clerk",
      );
    }
  }

  try {
    const redirectUrl = invitationReturnUrl(deps.redirectUrl, pending.organizationId);
    const sent = await deps.clerk.createInvitation({
      emailAddress: pending.email,
      membershipId: pending.membershipId,
      ...(redirectUrl !== undefined ? { redirectUrl } : {}),
    });
    await updateInvitation(db, pending.invitationId, {
      status: "sent",
      clerkInvitationId: sent.id,
    });
    deps.log.info(ids, "team: the invitation was sent");
    return { ...base, status: "sent", errorCode: null };
  } catch (err) {
    const code = clerkFailureCode(err);
    await updateInvitation(db, pending.invitationId, { status: "failed", errorCode: code });
    deps.log.warn({ ...ids, code }, "team: Clerk did not take the invitation");
    return { ...base, status: "failed", errorCode: code };
  }
}

/** Invites a person to the organization (or resends an `invited` one's invitation). */
export async function invite(
  organizationId: string,
  author: InviteAuthor,
  input: InviteInput,
  deps: InvitationDeps = defaultDeps(),
  reason: string | null = null,
  authorize?: InviteAuthorization,
): Promise<InvitationResult> {
  // Checked before the database is opened.
  checkInviteInput(input);
  const pending = await getDb().transaction(async (tx) => {
    if (!(await organizationExists(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    return recordInvitation(tx, organizationId, author, input, deps.now(), reason, authorize);
  });
  return deliverInvitation(pending, deps);
}

/** Sends the invitation of an `invited` membership again. */
export async function resend(
  organizationId: string,
  membershipId: string,
  author: InviteAuthor,
  deps: InvitationDeps = defaultDeps(),
  options: InvitationActionOptions = {},
): Promise<InvitationResult> {
  const pending = await getDb().transaction(async (tx) => {
    const membership = await lockMembership(tx, organizationId, membershipId);
    if (!membership) throw errors.notFound("Membership", membershipId);
    if (membership.status !== "invited") {
      throw errors.teamInvalidState("not_invited", { membership_id: membershipId });
    }
    if (options.authorize) await options.authorize(tx, membership);
    return recordResend(tx, organizationId, membership, author, deps.now(), options.reason ?? null);
  });
  return deliverInvitation(pending, deps);
}

/** What a cancel did at Clerk. */
export interface CancelResult {
  membershipId: string;
  /** Invitations revoked at Clerk. */
  revoked: number;
  /** Invitations Clerk did not revoke, with the failure's code. */
  failed: Array<{ invitationId: string; code: string }>;
}

/** A cancellation recorded in the database: what is left to revoke at Clerk after the commit. */
export interface CancelledInvitation {
  organizationId: string;
  membershipId: string;
  /** The invitation rows Clerk had taken, with Clerk's id of each. */
  rows: Array<{ id: string; clerk_invitation_id: string }>;
}

/**
 * Records the cancellation of an `invited` membership in the caller's
 * transaction: its open invitation rows become `revoked`, the membership is
 * deleted (it was never active) and `team.invitation_cancelled` is written,
 * with the reason when there is one. The caller holds the membership's row
 * lock and knows it is `invited`. Nothing is asked of Clerk here:
 * `revokeCancelledAtClerk` does it after the commit.
 *
 * Null, with nothing written, when a partner's person points at the
 * membership: it cannot be deleted.
 */
export async function recordCancellation(
  tx: TeamDbOrTx,
  organizationId: string,
  membership: Pick<LockedMembership, "id" | "person_id">,
  author: InviteAuthor,
  reason: string | null,
): Promise<CancelledInvitation | null> {
  if (await membershipHasPartnerPerson(tx, membership.id)) return null;
  const rows = await revokeOpenInvitations(tx, membership.id);
  await deleteMembership(tx, organizationId, membership.id);
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: "membership",
      entityId: membership.id,
      action: "team.invitation_cancelled",
      ...(reason ? { reason } : {}),
      before: { person_id: membership.person_id, status: "invited" },
    },
    author,
  );
  return { organizationId, membershipId: membership.id, rows };
}

/**
 * Revokes at Clerk the invitations of a cancellation already committed. A
 * failure is recorded on its row (`error_code`) and logged with ids and the
 * code; it never throws for Clerk, and the cancellation stands. Without
 * Clerk configured, nothing is asked.
 */
export async function revokeCancelledAtClerk(
  cancelled: CancelledInvitation,
  deps: Pick<InvitationDeps, "clerk" | "log">,
): Promise<CancelResult> {
  const result: CancelResult = { membershipId: cancelled.membershipId, revoked: 0, failed: [] };
  if (deps.clerk === null) return result;
  const db = getDb();
  for (const row of cancelled.rows) {
    try {
      await deps.clerk.revokeInvitation(row.clerk_invitation_id);
      result.revoked += 1;
    } catch (err) {
      const code = clerkFailureCode(err);
      await updateInvitation(db, row.id, { status: "revoked", errorCode: code });
      result.failed.push({ invitationId: row.id, code });
      deps.log.warn(
        {
          organization_id: cancelled.organizationId,
          membership_id: cancelled.membershipId,
          invitation_id: row.id,
          code,
        },
        "team: a cancelled invitation could not be revoked at Clerk",
      );
    }
  }
  return result;
}

/** Cancels the invitation of an `invited` membership: the membership goes. */
export async function cancel(
  organizationId: string,
  membershipId: string,
  author: InviteAuthor,
  deps: InvitationDeps = defaultDeps(),
  options: InvitationActionOptions = {},
): Promise<CancelResult> {
  const cancelled = await getDb().transaction(async (tx) => {
    const membership = await lockMembership(tx, organizationId, membershipId);
    if (!membership) throw errors.notFound("Membership", membershipId);
    if (membership.status !== "invited") {
      throw errors.teamInvalidState("not_invited", { membership_id: membershipId });
    }
    if (options.authorize) await options.authorize(tx, membership);
    const recorded = await recordCancellation(
      tx,
      organizationId,
      membership,
      author,
      options.reason ?? null,
    );
    if (recorded === null) {
      throw errors.teamInvalidState("in_use", { membership_id: membershipId });
    }
    return recorded;
  });
  return revokeCancelledAtClerk(cancelled, deps);
}
