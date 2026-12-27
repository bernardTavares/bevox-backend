/**
 * What the login's identity provider (Clerk, ADR-013) tells the team, through
 * its webhook (`POST /api/v1/webhooks/clerk`, `src/modules/auth/routes.ts`).
 *
 *  - `user.created` and `user.updated`: the e-mail read is the user's
 *    **primary** one (`primary_email_address_id`), and only when Clerk
 *    verified it.
 *    - The person with that login gets the name and that e-mail
 *      (`updatePersonFromClerk`); an e-mail another person has is not written,
 *      and without a verified primary e-mail the stored one stays.
 *    - A login with no person yet is linked, by that verified e-mail, to the
 *      person who has it (`linkLoginByVerifiedEmail`, the same function as at
 *      first login): only a person without a login, which takes the event's
 *      name. No membership changes: an event of the identity provider is not
 *      the person coming into an organization, so no invitation is accepted
 *      here. A person is never created here: a person and a membership come
 *      from an invitation, not from the identity provider. Without a
 *      verified primary e-mail, nothing is linked.
 *    An event about the login of a person whose account was deleted changes
 *    nothing and links nothing: an event that arrives late must not give the
 *    person its name and e-mail back.
 *  - `user.deleted`: the person's account is deleted, by the one core of a
 *    deletion (`deleteAccount`, `account-deletion.ts`), with the provider as
 *    its origin and `system` as its author:
 *    - the person had not asked here: the whole deletion. Its invitations
 *      are cancelled, its memberships end, an organization it was the only
 *      owner of is disabled (never a partner's), and its name, e-mail and
 *      phone are erased. Nobody confirmed anything: the login is already
 *      gone;
 *    - the person's account was already deleted here: the provider's
 *      confirmation is recorded when it was missing, and nothing else;
 *    - no person has the login: nothing.
 *    A failure goes through, so that the delivery is tried again. A new
 *    account with the same e-mail is a new login and a new person.
 *  - any other event: nothing.
 *
 * A log line says what happened with the event type, the outcome and counts:
 * never a name, an e-mail or a phone.
 */

import type { FastifyBaseLogger } from "fastify";

import { type AccountDeletionResult, deleteAccount } from "@/modules/team/account-deletion.js";
import { primaryEmailOf, readClerkUser } from "@/modules/team/clerk-client.js";
import type { LinkResult } from "@/modules/team/invitations.repository.js";
import { linkLoginByVerifiedEmail } from "@/modules/team/login-link.js";
import { type PersonUpdateOutcome, updatePersonFromClerk } from "@/modules/team/repository.js";

/** The longest name a person can have (`people_name_check`). */
const NAME_MAX = 200;

export interface ClerkSyncDeps {
  updatePerson: typeof updatePersonFromClerk;
  /** The deletion of the account of this login's person, with the provider as its origin. */
  deleteAccount: (clerkUserId: string) => Promise<AccountDeletionResult>;
  link: (clerkUserId: string, email: string, name: string | null) => Promise<LinkResult>;
}

const defaultDeps: ClerkSyncDeps = {
  updatePerson: (input) => updatePersonFromClerk(input),
  deleteAccount: (clerkUserId) => deleteAccount({ origin: "provider", clerkUserId }),
  link: (clerkUserId, email, name) => linkLoginByVerifiedEmail(clerkUserId, email, name),
};

/** What an event did. */
export type ClerkSyncOutcome =
  | Exclude<PersonUpdateOutcome, "account_deleted">
  | "linked"
  | "not_linked"
  | "not_verified"
  /** `user.deleted`: the person's account was deleted by this event. */
  | "account_deleted"
  /** `user.deleted`: the account was deleted here before; the provider's confirmation was recorded. */
  | "deletion_confirmed"
  /** `user.deleted`: the account was deleted and confirmed before; nothing to do. */
  | "already_deleted"
  /** An event about the login of a deleted account: nothing was written. */
  | "ignored_account_deleted"
  | "ignored_event"
  | "ignored_without_id";

/** The name of a Clerk user: first and last name, trimmed, or null when empty. */
export function clerkUserName(data: Record<string, unknown>): string | null {
  const first = typeof data["first_name"] === "string" ? data["first_name"] : "";
  const last = typeof data["last_name"] === "string" ? data["last_name"] : "";
  const name = `${first} ${last}`.trim().slice(0, NAME_MAX).trim();
  return name.length > 0 ? name : null;
}

/** The primary e-mail of a Clerk user when Clerk verified it, trimmed; null otherwise. */
export function clerkUserVerifiedEmail(data: Record<string, unknown>): string | null {
  const user = readClerkUser(data);
  if (!user) return null;
  const primary = primaryEmailOf(user);
  return primary && primary.verified ? primary.email : null;
}

/** Applies one verified webhook event to the team. */
export async function applyClerkUserEvent(
  event: { type: string; data: Record<string, unknown> },
  log: FastifyBaseLogger,
  deps: ClerkSyncDeps = defaultDeps,
): Promise<ClerkSyncOutcome> {
  const { type, data } = event;
  if (type !== "user.created" && type !== "user.updated" && type !== "user.deleted") {
    return "ignored_event";
  }
  const clerkUserId = typeof data["id"] === "string" && data["id"].length > 0 ? data["id"] : null;
  if (!clerkUserId) {
    log.info({ event_type: type }, "clerk-sync: event without a user id ignored");
    return "ignored_without_id";
  }

  if (type === "user.deleted") {
    const result = await deps.deleteAccount(clerkUserId);
    if (result.outcome === "no_person") {
      log.info({ event_type: type }, "clerk-sync: no person has this login; ignored");
      return "no_person";
    }
    if (result.outcome === "already_deleted") {
      log.info(
        { event_type: type, person_id: result.personId },
        result.providerConfirmed
          ? "clerk-sync: the deletion of the person's account was confirmed"
          : "clerk-sync: the person's account was already deleted; ignored",
      );
      return result.providerConfirmed ? "deletion_confirmed" : "already_deleted";
    }
    log.info(
      {
        event_type: type,
        person_id: result.personId,
        memberships_ended: result.membershipsEnded,
        organizations_disabled: result.organizationsDisabled.length,
        invitations_cancelled: result.invitationsCancelled,
      },
      "clerk-sync: the person's account was deleted",
    );
    return "account_deleted";
  }

  const email = clerkUserVerifiedEmail(data);
  const name = clerkUserName(data);
  const outcome = await deps.updatePerson({ clerkUserId, name, email });
  if (outcome === "account_deleted") {
    log.info(
      { event_type: type },
      "clerk-sync: the login's account was deleted; the event changed nothing",
    );
    return "ignored_account_deleted";
  }
  if (outcome === "email_taken") {
    log.warn(
      { event_type: type },
      "clerk-sync: the e-mail belongs to another person; the stored one was kept",
    );
    return outcome;
  }
  if (outcome === "updated") return outcome;

  // No person has this login yet: link it by its verified primary e-mail.
  if (email === null) {
    log.info(
      { event_type: type },
      "clerk-sync: no person has this login and its primary e-mail is not verified; ignored",
    );
    return "not_verified";
  }
  const linked = await deps.link(clerkUserId, email, name);
  if (linked.outcome === "linked" || linked.outcome === "already_linked") {
    log.info(
      { event_type: type, person_id: linked.person_id },
      "clerk-sync: the login was linked to its person",
    );
    return "linked";
  }
  if (linked.outcome === "no_person") {
    log.info({ event_type: type }, "clerk-sync: no person has this login nor its e-mail; ignored");
    return "no_person";
  }
  log.warn(
    { event_type: type, outcome: linked.outcome },
    "clerk-sync: the login was not linked to the person of its e-mail",
  );
  return "not_linked";
}
