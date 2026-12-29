/**
 * Finishing the deletion of an account: what is left to do after the
 * deletion itself (`account-deletion.ts`) has committed.
 *
 * **The login at the identity provider.** The deletion erases the person and
 * ends its memberships here first, and leaves the account `pending`: its
 * login is still to be deleted at the provider (`DELETE /v1/users/{id}`,
 * `clerk-client.ts`). Deleted there, or already gone (the provider's 404), is
 * the same success, recorded by `confirmProviderDeletion`. Two callers ask:
 *
 *  - `finishProviderDeletion`, right after the commit of the person's own
 *    request (`src/modules/me/service.ts`): one try, which never throws.
 *    Whatever fails (the provider down, slow or refusing, the confirmation
 *    not recorded) leaves the account `pending`, for the sweep;
 *  - the sweep, for every account still `pending`, whatever left it so: a
 *    failed try, a process that died between the commit and the call, an
 *    answer that was lost, a deletion made by the command line.
 *
 * Neither asks without the provider's key, nor while the provider asked this
 * process to wait (`clerkLookupMemory`: its "too many requests" pauses every
 * call that can wait, and a "too many requests" to a deletion starts the
 * pause too). The provider's own event (`user.deleted`, `clerk-sync.ts`)
 * confirms as well, when it arrives.
 *
 * **The sweep** (`runAccountSweep`, the queue `bevox.accounts.sweep`, every
 * minute), in this order:
 *
 *  1. one batch of at most `ACCOUNT_PROVIDER_BATCH_SIZE` pending accounts, in
 *     one transaction with their rows locked and the locked ones skipped, the
 *     ones tried longest ago first. Each is asked once. A success is
 *     confirmed in that transaction; a failure sends the row to the back of
 *     the line. The provider down, slow, failing or asking to wait stops the
 *     batch (the next run tries again); its refusal of one login does not,
 *     so one login never holds the others back;
 *  2. `ACCOUNT_PURGE_AFTER_DAYS` days after the provider confirmed, by the
 *     clock of the run: the person **no membership points at** is deleted for
 *     good; then the others lose their login's id, which until then kept the
 *     login from being linked or made a person again. Their row stays, without
 *     a name: authorship points at their memberships. Batches of
 *     `ACCOUNT_PURGE_BATCH_SIZE`, at most `ACCOUNT_PURGE_MAX_BATCHES` a run;
 *  3. the accounts that have waited more than an hour for the provider are
 *     counted, and are a warning.
 *
 * Nothing else is ever deleted here: not a person that is not deleted, not
 * one whose login is still to be deleted, not one with a membership.
 *
 * No log line here carries a name, an e-mail, a phone, a login's id or a key:
 * the person's id, a short code and counts.
 */

import type { FastifyBaseLogger } from "fastify";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  ClerkApiError,
  type ClerkFailureCode,
  type ClerkUserDeleter,
  clerkClientFromEnv,
  clerkFailureCode,
} from "@/modules/team/clerk-client.js";
import { type ClerkLookupMemory, clerkLookupMemory } from "@/modules/team/clerk-lookup-memory.js";
import {
  confirmProviderDeletion,
  countOverdueProviderDeletions,
  deferProviderDeletion,
  lockPendingProviderDeletions,
  type PersonDeletionState,
  purgeDeletedPeople,
  releaseDeletedLogins,
} from "@/modules/team/repository.js";
import { errorForLog } from "@/shared/error-log.js";
import { errors } from "@/shared/errors.js";
import { contextLogger, logger } from "@/shared/logger.js";

/** The BullMQ queue of the sweep (one repeated job). */
export const ACCOUNT_SWEEP_QUEUE = "bevox.accounts.sweep";

/** The name of each job the scheduler adds. */
export const ACCOUNT_SWEEP_JOB_NAME = "accounts.sweep";

/** The fixed id of the job scheduler: one schedule, whatever its interval. */
export const ACCOUNT_SWEEP_SCHEDULER_ID = "accounts-sweep";

/** How often the sweep runs. */
export const ACCOUNT_SWEEP_EVERY_MS = 60_000;

/** How many pending accounts one run asks the identity provider about. */
export const ACCOUNT_PROVIDER_BATCH_SIZE = 20;

/** How long after the provider's confirmation a deleted account is purged. */
export const ACCOUNT_PURGE_AFTER_DAYS = 30;

/** How many rows one statement of the purge takes. */
export const ACCOUNT_PURGE_BATCH_SIZE = 50;

/** How many batches of each kind one run of the purge makes at most. */
export const ACCOUNT_PURGE_MAX_BATCHES = 10;

/** After how long an account still waiting for the provider is a warning. */
export const ACCOUNT_PENDING_WARN_AFTER_MS = 3_600_000;

const DAY_MS = 86_400_000;

/**
 * The failures that say the provider itself cannot be asked now (down, slow,
 * failing, or asking to wait): the batch stops. The others are about one
 * login (`http_4xx`) or one answer.
 */
const PROVIDER_UNWELL: ReadonlySet<ClerkFailureCode> = new Set([
  "timeout",
  "network",
  "http_5xx",
  "rate_limited",
]);

/** What finishing a deletion asks besides the database; a test gives its own. */
export interface AccountSweepDeps {
  /** Null: the identity provider is not configured, and nothing is asked of it. */
  clerk: ClerkUserDeleter | null;
  /** The provider's pause of this process: read before asking, started by its 429. */
  memory: Pick<ClerkLookupMemory, "pause" | "pausedSeconds">;
  log: Pick<FastifyBaseLogger, "info" | "warn">;
}

function defaultDeps(): AccountSweepDeps {
  return { clerk: clerkClientFromEnv(env()), memory: clerkLookupMemory, log: contextLogger() };
}

/** Whether the identity provider can be asked now: configured, and not asking to wait. */
function providerCanBeAsked(
  deps: AccountSweepDeps,
): deps is AccountSweepDeps & { clerk: ClerkUserDeleter } {
  return deps.clerk !== null && deps.memory.pausedSeconds() <= 0;
}

/**
 * Asks the identity provider to delete one login. Never throws: a failure is
 * its short code, and a "too many requests" starts the pause. An error that
 * is not the client's own counts as `network`, and nothing of it is kept.
 */
async function askProvider(
  deps: AccountSweepDeps & { clerk: ClerkUserDeleter },
  clerkUserId: string,
): Promise<{ ok: true } | { ok: false; code: ClerkFailureCode }> {
  try {
    await deps.clerk.deleteUser(clerkUserId);
    return { ok: true };
  } catch (err) {
    const code = clerkFailureCode(err);
    if (err instanceof ClerkApiError && code === "rate_limited") {
      deps.memory.pause(err.retryAfterSeconds);
    }
    return { ok: false, code };
  }
}

/**
 * Deletes the login of an account just deleted here at the identity provider,
 * and records it. Returns where the deletion stands after it: `deleted`, or
 * `pending` when the provider was not asked (not configured, asking to wait)
 * or anything failed. Never throws: the deletion has committed, and the sweep
 * finishes what is left.
 */
export async function finishProviderDeletion(
  target: { personId: string; clerkUserId: string },
  deps: AccountSweepDeps = defaultDeps(),
): Promise<PersonDeletionState> {
  if (!providerCanBeAsked(deps)) return "pending";

  const asked = await askProvider(deps, target.clerkUserId);
  if (!asked.ok) {
    deps.log.warn(
      { person_id: target.personId, code: asked.code },
      "accounts: the login of a deleted account was not deleted at the identity provider; the sweep tries again",
    );
    return "pending";
  }
  try {
    // False when the provider's own event recorded it first: deleted all the same.
    await confirmProviderDeletion(getDb(), target.personId);
  } catch (err) {
    deps.log.warn(
      { err: errorForLog(err), person_id: target.personId },
      "accounts: the identity provider deleted a login and that could not be recorded; the sweep records it",
    );
    return "pending";
  }
  return "deleted";
}

/** What one run of the sweep did. Counts only. */
export interface AccountSweepResult {
  /** Logins the identity provider deleted, or no longer had, in this run. */
  provider_confirmed: number;
  /** Logins the provider was asked to delete and did not; they are tried again. */
  provider_failed: number;
  /** Deleted accounts that have waited more than an hour for the provider. */
  pending_overdue: number;
  /** People that lost their login's id, their row kept. */
  logins_released: number;
  /** People deleted for good: no membership pointed at them. */
  people_purged: number;
}

/** Step 1: one batch of pending accounts, asked one by one, in one transaction. */
async function sweepPendingAtProvider(
  deps: AccountSweepDeps & { clerk: ClerkUserDeleter },
): Promise<{ confirmed: number; failed: number }> {
  return getDb().transaction(async (tx) => {
    const rows = await lockPendingProviderDeletions(tx, ACCOUNT_PROVIDER_BATCH_SIZE);
    let confirmed = 0;
    let failed = 0;
    for (const row of rows) {
      const asked = await askProvider(deps, row.clerk_user_id);
      if (asked.ok) {
        await confirmProviderDeletion(tx, row.id);
        confirmed += 1;
        continue;
      }
      failed += 1;
      await deferProviderDeletion(tx, row.id);
      deps.log.warn(
        { person_id: row.id, code: asked.code },
        "accounts: the login of a deleted account is still to be deleted at the identity provider",
      );
      if (PROVIDER_UNWELL.has(asked.code)) break;
    }
    return { confirmed, failed };
  });
}

/** Runs one kind of batch until one comes back short, at most the limit of a run. */
async function inBatches(take: () => Promise<string[]>): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < ACCOUNT_PURGE_MAX_BATCHES; batch++) {
    const taken = (await take()).length;
    total += taken;
    if (taken < ACCOUNT_PURGE_BATCH_SIZE) break;
  }
  return total;
}

/**
 * The periodic sweep (see the file's comment). `now` is the clock of the run:
 * the thirty days and the hour are counted from it. A failure of the database
 * goes through, and the next run tries again.
 */
export async function runAccountSweep(
  now: Date,
  deps: AccountSweepDeps = defaultDeps(),
): Promise<AccountSweepResult> {
  const provider = providerCanBeAsked(deps)
    ? await sweepPendingAtProvider(deps)
    : { confirmed: 0, failed: 0 };

  const confirmedBefore = new Date(now.getTime() - ACCOUNT_PURGE_AFTER_DAYS * DAY_MS);
  const purged = await inBatches(() =>
    purgeDeletedPeople(getDb(), confirmedBefore, ACCOUNT_PURGE_BATCH_SIZE),
  );
  const released = await inBatches(() =>
    releaseDeletedLogins(getDb(), confirmedBefore, ACCOUNT_PURGE_BATCH_SIZE),
  );

  const overdue = await countOverdueProviderDeletions(
    getDb(),
    new Date(now.getTime() - ACCOUNT_PENDING_WARN_AFTER_MS),
  );
  if (overdue > 0) {
    deps.log.warn(
      { pending_overdue: overdue },
      "accounts: deleted accounts have waited more than an hour for the identity provider to delete their login",
    );
  }

  return {
    provider_confirmed: provider.confirmed,
    provider_failed: provider.failed,
    pending_overdue: overdue,
    logins_released: released,
    people_purged: purged,
  };
}

/** The handler of the sweep: one run with the clock of now, and its log line. */
export async function handleAccountSweep(): Promise<void> {
  const log = logger();
  let result: AccountSweepResult;
  try {
    result = await runAccountSweep(new Date());
  } catch (err) {
    log.error({ err: errorForLog(err) }, "accounts: the sweep failed; the next run tries again");
    // The job's failure keeps the error's class only: a database error's text
    // is the statement and its parameters.
    const kind = err instanceof Error ? err.name : "unknown";
    throw errors.internal(`accounts: the sweep failed (${kind})`);
  }
  if (Object.values(result).some((count) => count > 0)) {
    log.info(
      result,
      "accounts: the sweep finished deletions at the identity provider, released logins or deleted people for good",
    );
    return;
  }
  log.debug(result, "accounts: the sweep found nothing to do");
}
