/**
 * Linking a Clerk login to its person by the login's verified e-mail, and
 * accepting an invitation when its person comes in. They are two things:
 * **linking accepts nothing**, and an invitation is accepted only by the
 * person coming into the organization that sent it.
 *
 *  - `linkLoginByVerifiedEmail`: the one function that links. The login
 *    becomes the person's with that e-mail (ignoring case), only when that
 *    person has no login and no other person has this one. Nothing else is
 *    written but the person's name, when the login has one at Clerk: it is
 *    the person's own, and the stored one was typed by whoever invited it.
 *    No membership changes, whatever its status: the invited ones wait for
 *    the person to come in. A person whose account was deleted has no e-mail
 *    any more, so nothing links to it: a new account with the same e-mail is
 *    a new person. The webhook (`clerk-sync.ts`) calls it with the event's
 *    primary e-mail when it is verified.
 *  - `linkLoginAtFirstUse`: the login guard (`src/plugins/clerk-auth.ts`)
 *    calls it when a verified login token has no membership in the
 *    organization of the request. When no person has the login yet, it asks
 *    Clerk for the user (`GET /v1/users/{id}`) and links by the primary
 *    e-mail when Clerk verified it; the guard then reads the membership
 *    again, whatever the outcome (another request of the same login may have
 *    linked it meanwhile), and, when it is `invited` there, accepts that one
 *    invitation (`acceptInvitationAtLogin`). Each lookup that did not link is
 *    remembered per login for `LOGIN_LOOKUP_CACHE_SECONDS` in Redis (longer
 *    when Clerk answers 429 with `Retry-After`), so a refused login does not
 *    call Clerk on every request. Without `CLERK_SECRET_KEY` nothing is asked
 *    and nothing is linked. Clerk's 429 also pauses every login's lookup in
 *    this process (below).
 *  - `ensureLoginPerson`: the login's own routes (`/api/v1/me`, no
 *    organization; `requireLogin()` in `src/plugins/clerk-auth.ts`) make
 *    sure the login has its person: linked by the same function when a
 *    person has its verified e-mail and no login (its invitations stay
 *    `invited`), created when nobody has that e-mail. It says why there is
 *    no person (Clerk unavailable, no verified e-mail, the e-mail's person
 *    has another login); the guard turns that into the refusal. A lookup
 *    that was refused or failed is remembered per login in this process's
 *    memory for a short time (`clerk-lookup-memory.ts`: ten seconds for an
 *    unverified e-mail), and answered from there without Clerk: the routes'
 *    per-login rate limit alone let each such login cost a call to Clerk on
 *    every request. A login whose person's account was deleted has that
 *    person still, while its row keeps the login: the answer is the refusal
 *    `account_deleted`, with the person's id and where its deletion stands,
 *    and the guard turns it into a 401. It is never looked up at Clerk
 *    again, so it cannot become a new person.
 *  - **Clerk's 429 pauses every lookup**, on both doors: no login is looked
 *    up by this process until Clerk's `Retry-After` has passed, at most a
 *    minute (`clerkLookupMemory.pause`). On the login's own routes the
 *    answer says how long. Invitations are not held (the reasons are in
 *    `clerk-lookup-memory.ts`).
 *  - `acceptInvitationAtLogin`: a login whose person is linked (just now or
 *    before) comes into an organization where its membership is `invited`
 *    with an open invitation (`sent`, `not_sent`, `failed`): that membership
 *    becomes `active`, by `system`, and the latest `sent` invitation
 *    `accepted`, with the audit event `team.invitation_accepted`. Only that
 *    one: the person's invitations to other organizations stay open. An
 *    `invited` membership without an open invitation stays as it is.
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
  type ClerkLookupMemory,
  clerkLookupMemory,
  EMAIL_NOT_VERIFIED_SECONDS,
  FAILED_LOOKUP_SECONDS,
  LOGIN_CONFLICT_SECONDS,
} from "@/modules/team/clerk-lookup-memory.js";
import {
  acceptInvitedMembership,
  type ActivatedMembership,
  linkLoginToPersonByEmail,
  type LinkResult,
} from "@/modules/team/invitations.repository.js";
import {
  createPersonForLogin,
  type DeletedLoginPersonRow,
  findLoginPersonByClerkUser,
  findPersonByClerkUser,
  isDeletedLoginPerson,
  type LoginPersonLookup,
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

/** Writes `team.invitation_accepted` for the membership activated, in its transaction. */
async function auditActivated(
  tx: TeamDbOrTx,
  personId: string,
  a: ActivatedMembership,
): Promise<void> {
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

/**
 * Links the login to the person of this verified e-mail, and gives the
 * person the name the login has at the identity provider, when there is one
 * (see the file's comment). No membership changes: there is nothing to audit.
 */
export async function linkLoginByVerifiedEmail(
  clerkUserId: string,
  email: string,
  name: string | null = null,
): Promise<LinkResult> {
  return linkLoginToPersonByEmail({ clerkUserId, email, name });
}

/** What a first use did. */
export type FirstUseOutcome =
  | "linked"
  | "has_person"
  | "not_configured"
  | "cached"
  /** Clerk asked this process to wait: no login is looked up until then. */
  | "paused"
  | "no_email"
  | "not_verified"
  | "not_linked"
  | "clerk_failed";

/** The cache of the lookups, and what is asked; tests give their own. */
export interface FirstUseDeps {
  clerk: ClerkClient | null;
  hasPerson: (clerkUserId: string) => Promise<boolean>;
  link: (clerkUserId: string, email: string, name: string | null) => Promise<LinkResult>;
  cache: {
    has(key: string): Promise<boolean>;
    remember(key: string, seconds: number): Promise<void>;
  };
  /** The process's memory: here, only its pause is read and started. */
  memory: Pick<ClerkLookupMemory, "pause" | "pausedSeconds">;
}

function defaultFirstUseDeps(): FirstUseDeps | null {
  const clerk = clerkClientFromEnv(env());
  if (clerk === null) return null;
  return {
    clerk,
    hasPerson: async (clerkUserId) => (await findPersonByClerkUser(clerkUserId)) !== null,
    link: linkLoginByVerifiedEmail,
    memory: clerkLookupMemory,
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
  // Clerk asked to slow down: nobody is looked up, and nothing is remembered
  // of this login, so that it is asked for as soon as the pause ends.
  if (deps.memory.pausedSeconds() > 0) return "paused";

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
      const linked = await deps.link(clerkUserId, primary.email, clerkPersonName(user));
      if (linked.outcome === "linked" || linked.outcome === "already_linked") {
        log.info(
          { person_id: linked.person_id },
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
    // The limit is the key's: every login's lookup waits, on both doors.
    if (code === "rate_limited") deps.memory.pause(err.retryAfterSeconds);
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
 * The name a login has at Clerk: its first and last names, trimmed and
 * joined, at most 200 characters (counted as characters, not code units);
 * null when it has neither. A person linked to the login takes it.
 */
export function clerkPersonName(user: ClerkUser): string | null {
  const named = [user.firstName, user.lastName]
    .map((part) => (part ?? "").trim())
    .filter((part) => part.length > 0)
    .join(" ");
  return named.length > 0 ? Array.from(named).slice(0, PERSON_NAME_MAX).join("") : null;
}

/**
 * The name a person created at a first login gets: the name the login has
 * at Clerk (`clerkPersonName`); without one, the part of the e-mail before
 * the `@`. At most 200 characters (counted as characters, not code units).
 */
export function personNameFromClerk(user: ClerkUser, email: string): string {
  const named = clerkPersonName(user);
  if (named !== null) return named;
  const at = email.indexOf("@");
  const local = (at > 0 ? email.slice(0, at) : email).trim();
  return Array.from(local).slice(0, PERSON_NAME_MAX).join("");
}

/** How a login's person was found or made. */
export type LoginPersonOutcome = "existing" | "linked" | "created";

/** Why a login gets no person from Clerk's lookup: what the login guard answers. */
export type LoginPersonRefusal = "clerk_unavailable" | "email_not_verified" | "login_conflict";

export type LoginPersonResult =
  | { ok: true; outcome: LoginPersonOutcome; person: LoginPersonRow }
  /**
   * The login's person had its account deleted: the login is that person's
   * still, and it is nobody's person on any route. Nothing was asked of
   * Clerk and nothing written.
   */
  | { ok: false; refusal: "account_deleted"; person: DeletedLoginPersonRow }
  | {
      ok: false;
      refusal: LoginPersonRefusal;
      /**
       * Only with `clerk_unavailable`: the whole seconds until Clerk is asked
       * again for this login (the pause Clerk asked for, or the time the
       * failed lookup is remembered). Absent when no wait is known.
       */
      retryAfterSeconds?: number;
    };

/** What `ensureLoginPerson` reads and writes; tests give their own. */
export interface LoginPersonDeps {
  clerk: ClerkClient | null;
  findPerson: (clerkUserId: string) => Promise<LoginPersonLookup | null>;
  link: (clerkUserId: string, email: string, name: string | null) => Promise<LinkResult>;
  create: (input: {
    id: string;
    name: string;
    email: string;
    clerkUserId: string;
  }) => Promise<boolean>;
  newId: () => string;
  /** What this process remembers of its lookups, and its pause. */
  memory: ClerkLookupMemory;
}

function defaultLoginPersonDeps(): LoginPersonDeps {
  return {
    clerk: clerkClientFromEnv(env()),
    findPerson: (clerkUserId) => findLoginPersonByClerkUser(clerkUserId),
    link: linkLoginByVerifiedEmail,
    create: (input) => createPersonForLogin(input),
    newId: uuidv7,
    memory: clerkLookupMemory,
  };
}

/** How many times a first login tries to link or create before it gives up. */
const LOGIN_PERSON_ATTEMPTS = 2;

/**
 * The person of a login, at the login's own routes (no organization), made
 * when there is none yet, in this order:
 *
 *  1. the login has a person: it goes on, Clerk is not asked. A person
 *     whose account was deleted is the refusal `account_deleted`, at once
 *     and every time: Clerk is not asked, and nothing links the login or
 *     makes it a person again;
 *  2. otherwise, what this process remembers of the login's last lookup
 *     (`clerk-lookup-memory.ts`) is answered again, without Clerk, while it
 *     holds; and while Clerk's 429 pauses the lookups, `clerk_unavailable`
 *     with the seconds left;
 *  3. otherwise Clerk is asked for the user. Clerk not configured:
 *     `clerk_unavailable`, with no wait to tell. Clerk failing:
 *     `clerk_unavailable`, remembered for `FAILED_LOOKUP_SECONDS`; when the
 *     failure is a 429, every login's lookup is paused for Clerk's
 *     `Retry-After` instead, at most a minute;
 *  4. no primary e-mail, or one Clerk did not verify: `email_not_verified`,
 *     nothing written, remembered for `EMAIL_NOT_VERIFIED_SECONDS`: a person
 *     who confirms the e-mail waits at most that;
 *  5. a person with that e-mail and no login: linked, by the same function as
 *     the organization routes (`linkLoginByVerifiedEmail`), and given the
 *     name the login has at Clerk. Its invitations are not accepted: they
 *     stay `invited` until the person comes into each organization;
 *  6. no person with that e-mail: one is created with Clerk's name, the
 *     e-mail and the login, and nothing else (no membership);
 *  7. the person of that e-mail has another login: `login_conflict`,
 *     remembered for `LOGIN_CONFLICT_SECONDS`.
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
  if (existing) return found("existing", existing);

  if (deps.clerk === null) {
    log.warn({ code: "not_configured" }, "team: Clerk is not configured for a first login");
    return { ok: false, refusal: "clerk_unavailable" };
  }

  // What the last lookup of this login ended as, while it holds: answered
  // again without Clerk, and without a log line (the first answer has one).
  const remembered = deps.memory.recall(clerkUserId);
  if (remembered !== null) {
    return remembered.refusal === "clerk_unavailable"
      ? { ok: false, refusal: "clerk_unavailable", retryAfterSeconds: remembered.secondsLeft }
      : { ok: false, refusal: remembered.refusal };
  }
  // Clerk asked to slow down: no login is looked up until then.
  const paused = deps.memory.pausedSeconds();
  if (paused > 0) return { ok: false, refusal: "clerk_unavailable", retryAfterSeconds: paused };

  let user: ClerkUser;
  try {
    user = await deps.clerk.getUser(clerkUserId);
  } catch (err) {
    if (!(err instanceof ClerkApiError)) throw err;
    const code = clerkFailureCode(err);
    if (code === "rate_limited") {
      // The limit is the key's, not this login's: every lookup waits.
      const pausedSeconds = deps.memory.pause(err.retryAfterSeconds);
      log.warn(
        { code, paused_seconds: pausedSeconds },
        "team: Clerk is rate limiting; the lookups of first logins are paused",
      );
      return { ok: false, refusal: "clerk_unavailable", retryAfterSeconds: pausedSeconds };
    }
    log.warn({ code }, "team: Clerk could not be asked for a first login");
    const held = deps.memory.remember(clerkUserId, "clerk_unavailable", FAILED_LOOKUP_SECONDS);
    return { ok: false, refusal: "clerk_unavailable", retryAfterSeconds: held };
  }
  const primary = primaryEmailOf(user);
  if (primary === null || !primary.verified) {
    log.info({ outcome: "email_not_verified" }, "team: a first login has no verified e-mail");
    deps.memory.remember(clerkUserId, "email_not_verified", EMAIL_NOT_VERIFIED_SECONDS);
    return { ok: false, refusal: "email_not_verified" };
  }

  const settled = async (outcome: LoginPersonOutcome): Promise<LoginPersonResult> => {
    const person = await deps.findPerson(clerkUserId);
    if (!person) throw errors.internal("team: the person of a login could not be read");
    // Deleted while this request was settling it: the deletion stands.
    if (isDeletedLoginPerson(person)) return found(outcome, person);
    // The login has its person: an old refusal of it takes no room any more.
    deps.memory.forget(clerkUserId);
    if (outcome !== "existing") {
      log.info({ person_id: person.id, outcome }, "team: the person of a first login was settled");
    }
    return { ok: true, outcome, person };
  };

  for (let attempt = 0; attempt < LOGIN_PERSON_ATTEMPTS; attempt++) {
    const linked = await deps.link(clerkUserId, primary.email, clerkPersonName(user));
    switch (linked.outcome) {
      case "linked":
        return settled("linked");
      // Another request linked this login first.
      case "already_linked":
      case "login_taken":
        return settled("existing");
      case "person_has_other_login":
        log.info({ outcome: "login_conflict" }, "team: the person of a first login has another");
        deps.memory.remember(clerkUserId, "login_conflict", LOGIN_CONFLICT_SECONDS);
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
        if (winner) return found("existing", winner);
        break;
      }
    }
  }
  throw errors.internal("team: the person of a first login could not be settled");
}

/** The answer for a person found: the person, or the refusal of a deleted account. */
function found(outcome: LoginPersonOutcome, person: LoginPersonLookup): LoginPersonResult {
  return isDeletedLoginPerson(person)
    ? { ok: false, refusal: "account_deleted", person }
    : { ok: true, outcome, person };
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
    auditActivated(tx, personId, a),
  );
  return activated !== null;
}
