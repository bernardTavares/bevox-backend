/**
 * Linking a Clerk login to its person by the login's verified e-mail, and
 * accepting an invitation when its person comes in.
 *
 *  - `linkLoginByVerifiedEmail`: the one function that links. The login
 *    becomes the person's with that e-mail (ignoring case), only when that
 *    person has no login and no other person has this one; every `invited`
 *    membership of the person becomes `active` (by `system`), and the latest
 *    `sent` invitation of each `accepted`. One transaction, with an audit
 *    event `team.invitation_accepted` per membership activated. `disabled`
 *    memberships stay disabled: a deleted and re-created Clerk account with
 *    the same e-mail links again to the same person and gets nothing back.
 *    The webhook (`clerk-sync.ts`) calls it with the event's primary e-mail
 *    when it is verified.
 *  - `linkLoginAtFirstUse`: the login guard (`src/plugins/clerk-auth.ts`)
 *    calls it when a verified login token has no membership in the
 *    organization of the request. When no person has the login yet, it asks
 *    Clerk for the user (`GET /v1/users/{id}`) and links by the primary
 *    e-mail when Clerk verified it. Each lookup that did not link is
 *    remembered per login for `LOGIN_LOOKUP_CACHE_SECONDS` in Redis (longer
 *    when Clerk answers 429 with `Retry-After`), so a refused login does not
 *    call Clerk on every request. Without `CLERK_SECRET_KEY` nothing is asked
 *    and nothing is linked.
 *  - `acceptInvitationAtLogin`: a login whose person is already linked comes
 *    into an organization where its membership is `invited` with an open
 *    invitation (`sent`, `not_sent`, `failed`): the membership becomes
 *    `active`, by `system`, and the latest `sent` invitation `accepted`.
 *    An `invited` membership without an open invitation stays as it is.
 *
 * Nothing here refuses a request: the guard decides with what it reads
 * after. A failure is a log line with ids and a short code only, never the
 * e-mail, a name or the key.
 */

import type { FastifyBaseLogger } from "fastify";

import { env } from "@/config/env.js";
import { getRedis } from "@/lib/redis.js";
import {
  type ClerkClient,
  ClerkApiError,
  clerkClientFromEnv,
  clerkFailureCode,
  primaryEmailOf,
} from "@/modules/team/clerk-client.js";
import {
  acceptInvitedMembership,
  type ActivatedMembership,
  linkLoginToPersonByEmail,
  type LinkResult,
} from "@/modules/team/invitations.repository.js";
import { findPersonByClerkUser, type TeamDbOrTx } from "@/modules/team/repository.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";

/** How long a lookup at Clerk that did not link is remembered for a login. */
export const LOGIN_LOOKUP_CACHE_SECONDS = 60;
/** The longest a 429's `Retry-After` keeps a login from asking again. */
const LOGIN_LOOKUP_CACHE_MAX_SECONDS = 3600;

const LOOKUP_KEY_PREFIX = "team:clerk-lookup:";

type Log = Pick<FastifyBaseLogger, "info" | "warn">;

/** Writes `team.invitation_accepted` for each membership activated, in the linking transaction. */
async function auditActivated(
  tx: TeamDbOrTx,
  personId: string,
  activated: ActivatedMembership[],
): Promise<void> {
  for (const a of activated) {
    await writeAuditEvent(
      tx,
      {
        organizationId: a.organization_id,
        entityType: "membership",
        entityId: a.membership_id,
        action: "team.invitation_accepted",
        before: { status: "invited" },
        after: { status: "active", person_id: personId, invitation_id: a.invitation_id },
      },
      { kind: "system" },
    );
  }
}

/** Links the login to the person of this verified e-mail (see the file's comment). */
export async function linkLoginByVerifiedEmail(
  clerkUserId: string,
  email: string,
): Promise<LinkResult> {
  return linkLoginToPersonByEmail({ clerkUserId, email }, async (tx, result) => {
    if (result.person_id !== null) await auditActivated(tx, result.person_id, result.activated);
  });
}

/** What a first use did. */
export type FirstUseOutcome =
  | "linked"
  | "has_person"
  | "not_configured"
  | "cached"
  | "no_email"
  | "not_verified"
  | "not_linked"
  | "clerk_failed";

/** The cache of the lookups, and what is asked; tests give their own. */
export interface FirstUseDeps {
  clerk: ClerkClient | null;
  hasPerson: (clerkUserId: string) => Promise<boolean>;
  link: (clerkUserId: string, email: string) => Promise<LinkResult>;
  cache: {
    has(key: string): Promise<boolean>;
    remember(key: string, seconds: number): Promise<void>;
  };
}

function defaultFirstUseDeps(): FirstUseDeps | null {
  const clerk = clerkClientFromEnv(env());
  if (clerk === null) return null;
  return {
    clerk,
    hasPerson: async (clerkUserId) => (await findPersonByClerkUser(clerkUserId)) !== null,
    link: linkLoginByVerifiedEmail,
    cache: {
      has: async (key) => (await getRedis().exists(key)) > 0,
      remember: async (key, seconds) => {
        await getRedis().set(key, "1", "EX", seconds);
      },
    },
  };
}

/**
 * When the login has no person yet: asks Clerk for its primary e-mail and
 * links it when verified. Returns what happened; never throws for Clerk or
 * the cache (a database error goes through: a server error, never a pass).
 */
export async function linkLoginAtFirstUse(
  clerkUserId: string,
  log: Log,
  deps: FirstUseDeps | null = defaultFirstUseDeps(),
): Promise<FirstUseOutcome> {
  if (deps === null || deps.clerk === null) return "not_configured";
  const key = `${LOOKUP_KEY_PREFIX}${clerkUserId}`;

  try {
    if (await deps.cache.has(key)) return "cached";
  } catch {
    log.warn({ code: "cache_unavailable" }, "team: the login lookup cache could not be read");
  }
  if (await deps.hasPerson(clerkUserId)) return "has_person";

  const remember = async (seconds = LOGIN_LOOKUP_CACHE_SECONDS) => {
    try {
      await deps.cache.remember(key, seconds);
    } catch {
      log.warn({ code: "cache_unavailable" }, "team: the login lookup could not be remembered");
    }
  };

  let outcome: FirstUseOutcome;
  try {
    const user = await deps.clerk.getUser(clerkUserId);
    const primary = primaryEmailOf(user);
    if (primary === null) {
      outcome = "no_email";
    } else if (!primary.verified) {
      outcome = "not_verified";
    } else {
      const linked = await deps.link(clerkUserId, primary.email);
      if (linked.outcome === "linked" || linked.outcome === "already_linked") {
        log.info(
          { person_id: linked.person_id, memberships_activated: linked.activated.length },
          "team: a login was linked to its person at first use",
        );
        return "linked";
      }
      log.info({ outcome: linked.outcome }, "team: a login was not linked at first use");
      outcome = "not_linked";
    }
  } catch (err) {
    if (!(err instanceof ClerkApiError)) throw err;
    const code = clerkFailureCode(err);
    log.warn({ code }, "team: Clerk could not be asked for a login's e-mail");
    const wait =
      err.retryAfterSeconds === null
        ? LOGIN_LOOKUP_CACHE_SECONDS
        : Math.min(
            LOGIN_LOOKUP_CACHE_MAX_SECONDS,
            Math.max(LOGIN_LOOKUP_CACHE_SECONDS, err.retryAfterSeconds),
          );
    await remember(wait);
    return "clerk_failed";
  }
  await remember();
  return outcome;
}

/**
 * Accepts the invitation of a login's own `invited` membership in this
 * organization (see the file's comment). Returns whether the membership is
 * now active.
 */
export async function acceptInvitationAtLogin(
  organizationId: string,
  membershipId: string,
  personId: string,
): Promise<boolean> {
  const activated = await acceptInvitedMembership({ organizationId, membershipId }, async (tx, a) =>
    auditActivated(tx, personId, [a]),
  );
  return activated !== null;
}
