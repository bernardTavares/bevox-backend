/**
 * What this process remembers of its lookups of a login at Clerk
 * (`GET /v1/users/{id}`), so that a login without a person does not make the
 * backend ask Clerk on every request, and so that Clerk's "slow down" is
 * obeyed. In memory, per process, bounded in size; nothing here is stored or
 * logged, and nothing but a login's id and a refusal's code is kept.
 *
 * Two things, for the two doors that look a login up
 * (`src/modules/team/login-link.ts`):
 *
 *  - **A refused or failed lookup, per login**, on the login's own routes
 *    (`ensureLoginPerson`): the refusal is answered again from here, without
 *    Clerk, until it expires. `email_not_verified` for
 *    `EMAIL_NOT_VERIFIED_SECONDS`, short on purpose: a person who has just
 *    confirmed the e-mail waits at most that. A lookup that failed
 *    (`clerk_unavailable`) for `FAILED_LOOKUP_SECONDS`, and `login_conflict`
 *    for `LOGIN_CONFLICT_SECONDS`. At most `maxEntries` logins are kept: the
 *    expired ones go first, then the oldest. The first use of an
 *    organization's route keeps its own memory, in Redis, as before: its
 *    refusals are other ones (a login whose e-mail no person has is refused
 *    there and gets a person here) and last longer.
 *
 *  - **The pause, for every login**: when Clerk answers 429, no login is
 *    looked up by this process until its `Retry-After` has passed, at most
 *    `PAUSE_MAX_SECONDS` (and `PAUSE_DEFAULT_SECONDS` when Clerk gives
 *    none). Both doors obey it, and both start it. The limit is the key's,
 *    not the login's: asking for another login would be refused too, and
 *    would keep the key at its limit.
 *
 * **The deletion of a login obeys the pause and starts it too**
 * (`DELETE /v1/users/{id}`, `account-sweep.ts`): it is a call that can wait
 * (the sweep tries again every minute), and a person's own request to delete
 * its account is refused before anything is written while the pause lasts,
 * since its login could not be deleted. A 429 to a deletion is the key's
 * limit like any other, so it pauses the lookups as well.
 *
 * **The pause does not hold invitations**, which the same key sends
 * (`invitations.ts`), and a 429 to an invitation does not start it:
 *
 *  - an invitation is one request for one action of somebody who manages a
 *    team, made after the commit. Held, it would be recorded as `failed`
 *    without having been tried, for a person to send again by hand; tried,
 *    it costs one request, and when Clerk still refuses it the record is the
 *    same (`failed`, `rate_limited`);
 *  - the lookups are the requests that a stranger's traffic multiplies, one
 *    per request of a login without a person. The pause exists to stop that,
 *    and stopping it is what leaves room for the invitations;
 *  - the other way round, a refused invitation must not lock every sign-up
 *    out for a limit that may be the invitations' own.
 */

/** Why a login got no person; the refusals `ensureLoginPerson` answers. */
export type RememberedRefusal = "clerk_unavailable" | "email_not_verified" | "login_conflict";

/** How long an unverified (or missing) primary e-mail is remembered. */
export const EMAIL_NOT_VERIFIED_SECONDS = 10;
/** How long a lookup that failed (Clerk down, refusing, unknown user) is remembered. */
export const FAILED_LOOKUP_SECONDS = 10;
/** How long "the person of that e-mail has another login" is remembered. */
export const LOGIN_CONFLICT_SECONDS = 30;
/** The longest a 429's `Retry-After` pauses the lookups. */
export const PAUSE_MAX_SECONDS = 60;
/** The pause when a 429 gives no `Retry-After`. */
export const PAUSE_DEFAULT_SECONDS = 10;
/** How many logins are remembered at most. */
export const LOOKUP_MEMORY_MAX_ENTRIES = 10_000;

/** A refusal remembered for a login, and how long it still holds. */
export interface RememberedLookup {
  refusal: RememberedRefusal;
  /** Whole seconds left, at least 1. */
  secondsLeft: number;
}

export interface ClerkLookupMemory {
  /** The refusal remembered for this login, when it has not expired. */
  recall(clerkUserId: string): RememberedLookup | null;
  /** Remembers the refusal for `seconds`; returns the seconds it will hold. */
  remember(clerkUserId: string, refusal: RememberedRefusal, seconds: number): number;
  /** The login got its person: nothing is remembered of it any more. */
  forget(clerkUserId: string): void;
  /**
   * Clerk answered 429: pauses every lookup for its `Retry-After` (null when
   * it gave none), within the bounds. A pause already running is never
   * shortened. Returns the seconds left.
   */
  pause(retryAfterSeconds: number | null): number;
  /** The whole seconds the pause still lasts; 0 when there is none. */
  pausedSeconds(): number;
  /** How many logins are remembered now. */
  size(): number;
  /** Forgets everything, the pause included. */
  clear(): void;
}

export interface ClerkLookupMemoryOptions {
  maxEntries?: number;
  /** The clock, in milliseconds; tests give their own. */
  now?: () => number;
}

interface Entry {
  refusal: RememberedRefusal;
  until: number;
}

/** A memory of its own; the process uses `clerkLookupMemory`. */
export function createClerkLookupMemory(options: ClerkLookupMemoryOptions = {}): ClerkLookupMemory {
  const maxEntries = Math.max(1, options.maxEntries ?? LOOKUP_MEMORY_MAX_ENTRIES);
  // Read at each call, not kept: the clock may be replaced after this is made.
  const now = options.now ?? (() => Date.now());
  // In insertion order: the oldest first.
  const entries = new Map<string, Entry>();
  let pausedUntil = 0;

  const secondsUntil = (until: number, at: number) => Math.max(1, Math.ceil((until - at) / 1000));

  /** Makes room for one more: the expired ones go first, then the oldest. */
  function makeRoom(at: number): void {
    if (entries.size < maxEntries) return;
    for (const [key, entry] of entries) if (entry.until <= at) entries.delete(key);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  return {
    recall(clerkUserId) {
      const entry = entries.get(clerkUserId);
      if (!entry) return null;
      const at = now();
      if (entry.until <= at) {
        entries.delete(clerkUserId);
        return null;
      }
      return { refusal: entry.refusal, secondsLeft: secondsUntil(entry.until, at) };
    },

    remember(clerkUserId, refusal, seconds) {
      const at = now();
      const held = Math.max(1, Math.ceil(seconds));
      // Written again: it becomes the newest.
      entries.delete(clerkUserId);
      makeRoom(at);
      entries.set(clerkUserId, { refusal, until: at + held * 1000 });
      return held;
    },

    forget(clerkUserId) {
      entries.delete(clerkUserId);
    },

    pause(retryAfterSeconds) {
      const at = now();
      const asked =
        retryAfterSeconds === null || !Number.isFinite(retryAfterSeconds)
          ? PAUSE_DEFAULT_SECONDS
          : Math.ceil(retryAfterSeconds);
      const seconds = Math.min(PAUSE_MAX_SECONDS, Math.max(1, asked));
      pausedUntil = Math.max(pausedUntil, at + seconds * 1000);
      return secondsUntil(pausedUntil, at);
    },

    pausedSeconds() {
      const at = now();
      return pausedUntil > at ? secondsUntil(pausedUntil, at) : 0;
    },

    size: () => entries.size,

    clear() {
      entries.clear();
      pausedUntil = 0;
    },
  };
}

/** The memory of this process: the one both doors use. */
export const clerkLookupMemory: ClerkLookupMemory = createClerkLookupMemory();
