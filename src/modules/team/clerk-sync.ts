/**
 * What the login's identity provider (Clerk, ADR-013) tells the team, through
 * its webhook (`POST /api/v1/webhooks/clerk`, `src/modules/auth/routes.ts`).
 *
 *  - `user.created` and `user.updated`: the person with that login gets the
 *    name and e-mail the event carries (`updatePersonFromClerk`). Nothing is
 *    created: a person and a membership are created by an invitation, not by
 *    the identity provider. A login with no person is ignored. The person is
 *    of the platform, not of an organization, so no organization is looked
 *    up: a login in several organizations is one person, updated once.
 *  - `user.deleted`: every membership of the person is disabled, by
 *    `system`, and the person loses its login (`disablePersonByClerkUser`).
 *    Nothing is deleted: what the person authored keeps pointing at its
 *    memberships.
 *  - any other event: nothing.
 *
 * A log line says what happened with the event type, the outcome and counts:
 * never a name, an e-mail or a phone.
 */

import type { FastifyBaseLogger } from "fastify";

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
}

const defaultDeps: ClerkSyncDeps = {
  updatePerson: (input) => updatePersonFromClerk(input),
  disablePerson: (clerkUserId) => disablePersonByClerkUser(clerkUserId),
};

/** What an event did. */
export type ClerkSyncOutcome =
  | PersonUpdateOutcome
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

/** The first e-mail of a Clerk user, trimmed, or null when there is none. */
export function clerkUserEmail(data: Record<string, unknown>): string | null {
  const emails = Array.isArray(data["email_addresses"])
    ? (data["email_addresses"] as Array<{ email_address?: unknown }>)
    : [];
  const email = emails[0]?.email_address;
  if (typeof email !== "string") return null;
  const trimmed = email.trim();
  return trimmed.length > 0 ? trimmed : null;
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

  const outcome = await deps.updatePerson({
    clerkUserId,
    name: clerkUserName(data),
    email: clerkUserEmail(data),
  });
  if (outcome === "no_person") {
    log.info({ event_type: type }, "clerk-sync: no person has this login; ignored");
  } else if (outcome === "email_taken") {
    log.warn(
      { event_type: type },
      "clerk-sync: the e-mail belongs to another person; the stored one was kept",
    );
  }
  return outcome;
}
