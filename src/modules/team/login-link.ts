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
 *  - `ensureLoginPerson`: the login's own routes (`/api/v1/me`, no
 *    organization; `requireLogin()` in `src/plugins/clerk-auth.ts`) make
 *    sure the login has its person: linked by the same function when a
 *    person has its verified e-mail and no login, created when nobody has
 *    that e-mail. It does not use the remembered lookup above; those routes
 *    have a per-login rate limit instead. It says why there is no person
 *    (Clerk unavailable, no verified e-mail, the e-mail's person has another
 *    login); the guard turns that into the refusal.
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
  type ClerkUser,
  primaryEmailOf,
} from "@/modules/team/clerk-client.js";
import {
  acceptInvitedMembership,
  type ActivatedMembership,
  linkLoginToPersonByEmail,
  type LinkResult,
} from "@/modules/team/invitations.repository.js";
import {
  createPersonForLogin,
  findLoginPersonByClerkUser,
  findPersonByClerkUser,
  type LoginPersonRow,
  type TeamDbOrTx,
} from "@/modules/team/repository.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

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

// ---------------------------------------------------------------------------
// The person of a login, at the login's own routes
// ---------------------------------------------------------------------------

/** The longest name of a person (`people_name_check`). */
const PERSON_NAME_MAX = 200;

/**
 * The name a person created at a first login gets: Clerk's first and last
 * names, trimmed and joined; without either, the part of the e-mail before
 * the `@`. At most 200 characters (counted as characters, not code units).
 */
export function personNameFromClerk(user: ClerkUser, email: string): string {
  const named = [user.firstName, user.lastName]
    .map((part) => (part ?? "").trim())
    .filter((part) => part.length > 0)
    .join(" ");
  const at = email.indexOf("@");
  const local = (at > 0 ? email.slice(0, at) : email).trim();
  const name = named.length > 0 ? named : local;
  return Array.from(name).slice(0, PERSON_NAME_MAX).join("");
}

/** How a login's person was found or made. */
export type LoginPersonOutcome = "existing" | "linked" | "created";

/** Why a login gets no person: what the login guard answers. */
export type LoginPersonRefusal = "clerk_unavailable" | "email_not_verified" | "login_conflict";

export type LoginPersonResult =
  | { ok: true; outcome: LoginPersonOutcome; person: LoginPersonRow }
  | { ok: false; refusal: LoginPersonRefusal };

/** What `ensureLoginPerson` reads and writes; tests give their own. */
export interface LoginPersonDeps {
  clerk: ClerkClient | null;
  findPerson: (clerkUserId: string) => Promise<LoginPersonRow | null>;
  link: (clerkUserId: string, email: string) => Promise<LinkResult>;
  create: (input: {
    id: string;
    name: string;
    email: string;
    clerkUserId: string;
  }) => Promise<boolean>;
  newId: () => string;
}

function defaultLoginPersonDeps(): LoginPersonDeps {
  return {
    clerk: clerkClientFromEnv(env()),
    findPerson: (clerkUserId) => findLoginPersonByClerkUser(clerkUserId),
    link: linkLoginByVerifiedEmail,
    create: (input) => createPersonForLogin(input),
    newId: uuidv7,
  };
}

/** How many times a first login tries to link or create before it gives up. */
const LOGIN_PERSON_ATTEMPTS = 2;

/**
 * The person of a login, at the login's own routes (no organization), made
 * when there is none yet, in this order:
 *
 *  1. the login has a person: it goes on, Clerk is not asked;
 *  2. otherwise Clerk is asked for the user (every time: this door does not
 *     remember a lookup; the routes' per-login rate limit is the brake).
 *     Clerk not configured or failing: `clerk_unavailable`;
 *  3. no primary e-mail, or one Clerk did not verify: `email_not_verified`,
 *     nothing written;
 *  4. a person with that e-mail and no login: linked, by the same function as
 *     the organization routes (`linkLoginByVerifiedEmail`: its invitations
 *     are accepted, with their audit events);
 *  5. no person with that e-mail: one is created with Clerk's name, the
 *     e-mail and the login, and nothing else (no membership);
 *  6. the person of that e-mail has another login: `login_conflict`.
 *
 * Two requests at once make one person: the two unique indexes of `people`
 * decide, and the one that loses reads the winner's person (or, when an
 * invitation wrote the e-mail meanwhile, links to it). A person made here is
 * one log line with its id and the outcome; there is no audit event, since
 * the audit trail is per organization. A database error goes through: a
 * server error, never a pass.
 */
export async function ensureLoginPerson(
  clerkUserId: string,
  log: Log,
  deps: LoginPersonDeps = defaultLoginPersonDeps(),
): Promise<LoginPersonResult> {
  const existing = await deps.findPerson(clerkUserId);
  if (existing) return { ok: true, outcome: "existing", person: existing };

  if (deps.clerk === null) {
    log.warn({ code: "not_configured" }, "team: Clerk is not configured for a first login");
    return { ok: false, refusal: "clerk_unavailable" };
  }
  let user: ClerkUser;
  try {
    user = await deps.clerk.getUser(clerkUserId);
  } catch (err) {
    if (!(err instanceof ClerkApiError)) throw err;
    log.warn({ code: clerkFailureCode(err) }, "team: Clerk could not be asked for a first login");
    return { ok: false, refusal: "clerk_unavailable" };
  }
  const primary = primaryEmailOf(user);
  if (primary === null || !primary.verified) {
    log.info({ outcome: "email_not_verified" }, "team: a first login has no verified e-mail");
    return { ok: false, refusal: "email_not_verified" };
  }

  const settled = async (outcome: LoginPersonOutcome): Promise<LoginPersonResult> => {
    const person = await deps.findPerson(clerkUserId);
    if (!person) throw errors.internal("team: the person of a login could not be read");
    if (outcome !== "existing") {
      log.info({ person_id: person.id, outcome }, "team: the person of a first login was settled");
    }
    return { ok: true, outcome, person };
  };

  for (let attempt = 0; attempt < LOGIN_PERSON_ATTEMPTS; attempt++) {
    const linked = await deps.link(clerkUserId, primary.email);
    switch (linked.outcome) {
      case "linked":
        return settled("linked");
      // Another request linked this login first.
      case "already_linked":
      case "login_taken":
        return settled("existing");
      case "person_has_other_login":
        log.info({ outcome: "login_conflict" }, "team: the person of a first login has another");
        return { ok: false, refusal: "login_conflict" };
      case "no_person": {
        const created = await deps.create({
          id: deps.newId(),
          name: personNameFromClerk(user, primary.email),
          email: primary.email,
          clerkUserId,
        });
        if (created) return settled("created");
        // Another request created this login's person first; or an
        // invitation wrote the e-mail meanwhile, and the link is tried again.
        const winner = await deps.findPerson(clerkUserId);
        if (winner) return { ok: true, outcome: "existing", person: winner };
        break;
      }
    }
  }
  throw errors.internal("team: the person of a first login could not be settled");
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
