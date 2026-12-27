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
 *  - `user.deleted`: every active membership of the person is disabled, by
 *    `system`, and the person loses its login (`disablePersonByClerkUser`).
 *    An invitation not accepted yet stays as it is. Nothing is deleted: what
 *    the person authored keeps pointing at its memberships. A re-created
 *    account with the same e-mail links again to the same person, and its
 *    memberships stay `disabled`.
 *  - any other event: nothing.
 *
 * A log line says what happened with the event type, the outcome and counts:
 * never a name, an e-mail or a phone.
 */

import type { FastifyBaseLogger } from "fastify";

import { primaryEmailOf, readClerkUser } from "@/modules/team/clerk-client.js";
import type { LinkResult } from "@/modules/team/invitations.repository.js";
import { linkLoginByVerifiedEmail } from "@/modules/team/login-link.js";
import {
  disablePersonByClerkUser,
  type PersonUpdateOutcome,
  updatePersonFromClerk,
} from "@/modules/team/repository.js";

/** The longest name a person can have (`people_name_check`). */
const NAME_MAX = 200;

export interface ClerkSyncDeps {
  updatePerson: typeof updatePersonFromClerk;
  disablePerson: (clerkUserId: string) => ReturnType<typeof disablePersonByClerkUser>;
  link: (clerkUserId: string, email: string, name: string | null) => Promise<LinkResult>;
}

const defaultDeps: ClerkSyncDeps = {
  updatePerson: (input) => updatePersonFromClerk(input),
  disablePerson: (clerkUserId) => disablePersonByClerkUser(clerkUserId),
  link: (clerkUserId, email, name) => linkLoginByVerifiedEmail(clerkUserId, email, name),
};

/** What an event did. */
export type ClerkSyncOutcome =
  | PersonUpdateOutcome
  | "linked"
  | "not_linked"
  | "not_verified"
  | "disabled"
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
    const result = await deps.disablePerson(clerkUserId);
    if (!result.person) {
      log.info({ event_type: type }, "clerk-sync: no person has this login; ignored");
      return "no_person";
    }
    log.info(
      { event_type: type, memberships_disabled: result.disabled },
      "clerk-sync: the person's memberships were disabled",
    );
    return "disabled";
  }

  const email = clerkUserVerifiedEmail(data);
  const name = clerkUserName(data);
  const outcome = await deps.updatePerson({ clerkUserId, name, email });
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
