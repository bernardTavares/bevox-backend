/**
 * Unit — finishing the deletion of an account
 * (src/modules/team/account-sweep.ts).
 *
 * The login at the identity provider (`finishProviderDeletion`, what the
 * person's own request does right after its commit):
 *  - deleted there, or already gone: the confirmation is recorded, `deleted`;
 *  - the provider not configured, or asked to wait: nothing is asked,
 *    `pending`;
 *  - any failure: `pending`, one log line with the person's id and a short
 *    code, and never a throw. A "too many requests" starts the pause.
 *
 * The sweep (`runAccountSweep`):
 *  - the deleted accounts whose login is still there: one small batch, the
 *    rows locked and the locked ones skipped, each asked once; a success is
 *    confirmed in the batch's transaction, a failure sends the row to the
 *    back of the line; a provider that is down, slow or asking to wait stops
 *    the batch, a refusal of one login does not;
 *  - nothing is asked without the provider's key, nor during its pause;
 *  - thirty days after the confirmation: the person without a membership is
 *    deleted for good, the other loses its login's id, in small batches,
 *    with the clock of the run;
 *  - the accounts that waited more than an hour for the provider are a
 *    warning;
 *  - the log carries ids, codes and counts only.
 *
 * And the statements it sends (src/modules/team/repository.ts), with the
 * database handle as a recorder: which rows each one can reach, and that the
 * one that deletes repeats the whole rule.
 *
 * The repositories, the database and the logger are mocked: no database, no
 * network. Every value is synthetic.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ClerkApiError, type ClerkFailureCode } from "@/modules/team/clerk-client.js";
import type * as TeamRepository from "@/modules/team/repository.js";

const m = vi.hoisted(() => ({
  lockPendingProviderDeletions: vi.fn(),
  deferProviderDeletion: vi.fn(),
  confirmProviderDeletion: vi.fn(),
  purgeDeletedPeople: vi.fn(),
  releaseDeletedLogins: vi.fn(),
  countOverdueProviderDeletions: vi.fn(),
  transactions: { open: 0, committed: 0, rolledBack: 0 },
  rootLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    marker: "db",
    transaction: async (fn: (tx: unknown) => unknown) => {
      m.transactions.open += 1;
      try {
        const result = await fn("tx");
        m.transactions.committed += 1;
        return result;
      } catch (err) {
        m.transactions.rolledBack += 1;
        throw err;
      }
    },
  }),
}));
vi.mock("@/modules/team/repository.js", () => ({
  lockPendingProviderDeletions: m.lockPendingProviderDeletions,
  deferProviderDeletion: m.deferProviderDeletion,
  confirmProviderDeletion: m.confirmProviderDeletion,
  purgeDeletedPeople: m.purgeDeletedPeople,
  releaseDeletedLogins: m.releaseDeletedLogins,
  countOverdueProviderDeletions: m.countOverdueProviderDeletions,
}));
vi.mock("@/shared/logger.js", () => ({
  logger: () => m.rootLog,
  contextLogger: () => m.rootLog,
}));

import {
  ACCOUNT_PENDING_WARN_AFTER_MS,
  ACCOUNT_PROVIDER_BATCH_SIZE,
  ACCOUNT_PURGE_AFTER_DAYS,
  ACCOUNT_PURGE_BATCH_SIZE,
  ACCOUNT_PURGE_MAX_BATCHES,
  ACCOUNT_SWEEP_EVERY_MS,
  ACCOUNT_SWEEP_JOB_NAME,
  ACCOUNT_SWEEP_QUEUE,
  ACCOUNT_SWEEP_SCHEDULER_ID,
  type AccountSweepDeps,
  finishProviderDeletion,
  handleAccountSweep,
  runAccountSweep,
} from "@/modules/team/account-sweep.js";

const PERSON = "00000000-0000-7000-8000-0000000000a1";
const PERSON_B = "00000000-0000-7000-8000-0000000000a2";
const PERSON_C = "00000000-0000-7000-8000-0000000000a3";
const LOGIN = "user_test_leaving";
const LOGIN_B = "user_test_leaving_b";
const LOGIN_C = "user_test_leaving_c";
const NOW = new Date("2026-06-01T12:00:00.000Z");
const DAY_MS = 86_400_000;

const lines: Array<{ level: "info" | "warn"; fields: Record<string, unknown>; text: string }> = [];
let deleteUser: ReturnType<typeof vi.fn<(userId: string) => Promise<"deleted" | "already_gone">>>;
let paused = 0;
const pause = vi.fn((seconds: number | null) => {
  paused = seconds ?? 10;
  return paused;
});

function deps(over: Partial<AccountSweepDeps> = {}): AccountSweepDeps {
  const line =
    (level: "info" | "warn") =>
    (fields: unknown, text: unknown): void =>
      void lines.push({ level, fields: fields as Record<string, unknown>, text: String(text) });
  return {
    clerk: { deleteUser },
    memory: { pause, pausedSeconds: () => paused },
    log: { info: line("info") as never, warn: line("warn") as never },
    ...over,
  };
}

const pending = (id: string, login: string) => ({ id, clerk_user_id: login });

beforeAll(() => {
  // The handler reads the configuration, which needs these two to parse; no
  // provider's key, so the handler's own runs ask nobody.
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.REDIS_URL ??= "redis://localhost:6379";
  delete process.env.CLERK_SECRET_KEY;
});

beforeEach(() => {
  for (const fn of [
    m.lockPendingProviderDeletions,
    m.deferProviderDeletion,
    m.confirmProviderDeletion,
    m.purgeDeletedPeople,
    m.releaseDeletedLogins,
    m.countOverdueProviderDeletions,
    ...Object.values(m.rootLog),
  ]) {
    fn.mockReset();
  }
  m.transactions.open = 0;
  m.transactions.committed = 0;
  m.transactions.rolledBack = 0;
  m.lockPendingProviderDeletions.mockResolvedValue([]);
  m.confirmProviderDeletion.mockResolvedValue(true);
  m.purgeDeletedPeople.mockResolvedValue([]);
  m.releaseDeletedLogins.mockResolvedValue([]);
  m.countOverdueProviderDeletions.mockResolvedValue(0);
  deleteUser = vi.fn<(userId: string) => Promise<"deleted" | "already_gone">>();
  deleteUser.mockResolvedValue("deleted");
  pause.mockClear();
  paused = 0;
  lines.length = 0;
});

/** Nothing of a login or a key in what was logged: ids, codes and counts. */
function expectIdsAndCodesOnly(): void {
  const text = JSON.stringify([lines, m.rootLog.info.mock.calls, m.rootLog.warn.mock.calls]);
  for (const secret of [LOGIN, LOGIN_B, LOGIN_C, "user_test", "sk_test", "@example.com"]) {
    expect(text, secret).not.toContain(secret);
  }
}

// ---------------------------------------------------------------------------
// Right after a person's own request
// ---------------------------------------------------------------------------

describe("finishProviderDeletion", () => {
  const target = { personId: PERSON, clerkUserId: LOGIN };

  it.each(["deleted", "already_gone"] as const)(
    "the provider answers %s: the confirmation is recorded, and the state is deleted",
    async (answer) => {
      deleteUser.mockResolvedValue(answer);

      expect(await finishProviderDeletion(target, deps())).toBe("deleted");

      expect(deleteUser).toHaveBeenCalledExactlyOnceWith(LOGIN);
      expect(m.confirmProviderDeletion).toHaveBeenCalledOnce();
      expect(m.confirmProviderDeletion.mock.calls[0]![1]).toBe(PERSON);
      expect(lines.filter((l) => l.level === "warn")).toEqual([]);
    },
  );

  it("a confirmation somebody else recorded first is still deleted", async () => {
    m.confirmProviderDeletion.mockResolvedValue(false);
    expect(await finishProviderDeletion(target, deps())).toBe("deleted");
  });

  it("the provider not configured: nothing is asked, pending", async () => {
    expect(await finishProviderDeletion(target, deps({ clerk: null }))).toBe("pending");
    expect(deleteUser).not.toHaveBeenCalled();
    expect(m.confirmProviderDeletion).not.toHaveBeenCalled();
  });

  it("the provider asked to wait: nothing is asked, pending", async () => {
    paused = 12;
    expect(await finishProviderDeletion(target, deps())).toBe("pending");
    expect(deleteUser).not.toHaveBeenCalled();
    expect(m.confirmProviderDeletion).not.toHaveBeenCalled();
  });

  it.each(["timeout", "network", "http_5xx", "http_4xx", "invalid_response"] as const)(
    "the provider fails with %s: pending, one warning with the person's id and the code, no throw",
    async (code) => {
      deleteUser.mockRejectedValue(new ClerkApiError(code));

      expect(await finishProviderDeletion(target, deps())).toBe("pending");

      expect(m.confirmProviderDeletion).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: "warn", fields: { person_id: PERSON, code } });
      expectIdsAndCodesOnly();
    },
  );

  it("too many requests: pending, and the pause starts with the provider's own wait", async () => {
    deleteUser.mockRejectedValue(new ClerkApiError("rate_limited", 25));

    expect(await finishProviderDeletion(target, deps())).toBe("pending");

    expect(pause).toHaveBeenCalledExactlyOnceWith(25);
    expect(lines[0]).toMatchObject({ fields: { person_id: PERSON, code: "rate_limited" } });
  });

  it("an error that is not the client's is a failure like the others, and nothing of it is logged", async () => {
    deleteUser.mockRejectedValue(new Error(`boom ${LOGIN} sk_test_fake_key_not_real`));

    expect(await finishProviderDeletion(target, deps())).toBe("pending");

    expect(lines[0]).toMatchObject({ fields: { person_id: PERSON, code: "network" } });
    expectIdsAndCodesOnly();
  });

  it("the confirmation that cannot be recorded: pending, a warning, no throw (the sweep closes it)", async () => {
    m.confirmProviderDeletion.mockRejectedValue(
      new Error(`update people set ... where clerk_user_id = ${LOGIN}`),
    );

    expect(await finishProviderDeletion(target, deps())).toBe("pending");

    expect(deleteUser).toHaveBeenCalledOnce();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("warn");
    expect(lines[0]!.fields["person_id"]).toBe(PERSON);
    expectIdsAndCodesOnly();
  });
});

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

describe("runAccountSweep — the logins still to be deleted at the provider", () => {
  it("nothing pending, nothing due: nothing is written and nobody is asked", async () => {
    expect(await runAccountSweep(NOW, deps())).toEqual({
      provider_confirmed: 0,
      provider_failed: 0,
      pending_overdue: 0,
      logins_released: 0,
      people_purged: 0,
    });
    expect(deleteUser).not.toHaveBeenCalled();
    expect(m.confirmProviderDeletion).not.toHaveBeenCalled();
    expect(m.deferProviderDeletion).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("one small batch, locked in the batch's transaction; each success is confirmed there", async () => {
    m.lockPendingProviderDeletions.mockResolvedValue([
      pending(PERSON, LOGIN),
      pending(PERSON_B, LOGIN_B),
    ]);
    deleteUser.mockResolvedValueOnce("deleted").mockResolvedValueOnce("already_gone");

    const result = await runAccountSweep(NOW, deps());

    expect(result).toMatchObject({ provider_confirmed: 2, provider_failed: 0 });
    expect(m.lockPendingProviderDeletions).toHaveBeenCalledExactlyOnceWith(
      "tx",
      ACCOUNT_PROVIDER_BATCH_SIZE,
    );
    expect(deleteUser.mock.calls).toEqual([[LOGIN], [LOGIN_B]]);
    expect(m.confirmProviderDeletion.mock.calls).toEqual([
      ["tx", PERSON],
      ["tx", PERSON_B],
    ]);
    expect(m.deferProviderDeletion).not.toHaveBeenCalled();
    expect(m.transactions).toEqual({ open: 1, committed: 1, rolledBack: 0 });
    expect(ACCOUNT_PROVIDER_BATCH_SIZE).toBeLessThanOrEqual(25);
  });

  it("a refusal of one login goes to the back of the line and does not hold the others", async () => {
    m.lockPendingProviderDeletions.mockResolvedValue([
      pending(PERSON, LOGIN),
      pending(PERSON_B, LOGIN_B),
      pending(PERSON_C, LOGIN_C),
    ]);
    deleteUser
      .mockRejectedValueOnce(new ClerkApiError("http_4xx"))
      .mockResolvedValueOnce("deleted")
      .mockResolvedValueOnce("deleted");

    const result = await runAccountSweep(NOW, deps());

    expect(result).toMatchObject({ provider_confirmed: 2, provider_failed: 1 });
    expect(m.deferProviderDeletion.mock.calls).toEqual([["tx", PERSON]]);
    expect(m.confirmProviderDeletion.mock.calls).toEqual([
      ["tx", PERSON_B],
      ["tx", PERSON_C],
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "warn",
      fields: { person_id: PERSON, code: "http_4xx" },
    });
    expectIdsAndCodesOnly();
  });

  it.each(["timeout", "network", "http_5xx"] as const)(
    "the provider unwell (%s): that row goes to the back, and the batch stops there",
    async (code: ClerkFailureCode) => {
      m.lockPendingProviderDeletions.mockResolvedValue([
        pending(PERSON, LOGIN),
        pending(PERSON_B, LOGIN_B),
        pending(PERSON_C, LOGIN_C),
      ]);
      deleteUser.mockResolvedValueOnce("deleted").mockRejectedValueOnce(new ClerkApiError(code));

      const result = await runAccountSweep(NOW, deps());

      expect(result).toMatchObject({ provider_confirmed: 1, provider_failed: 1 });
      expect(deleteUser).toHaveBeenCalledTimes(2);
      expect(m.confirmProviderDeletion.mock.calls).toEqual([["tx", PERSON]]);
      expect(m.deferProviderDeletion.mock.calls).toEqual([["tx", PERSON_B]]);
      // What was confirmed before the failure is kept.
      expect(m.transactions).toEqual({ open: 1, committed: 1, rolledBack: 0 });
      expect(pause).not.toHaveBeenCalled();
    },
  );

  it("too many requests: the pause starts, the batch stops, and the next run asks nobody", async () => {
    m.lockPendingProviderDeletions.mockResolvedValue([
      pending(PERSON, LOGIN),
      pending(PERSON_B, LOGIN_B),
    ]);
    deleteUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 40));

    const first = await runAccountSweep(NOW, deps());

    expect(first).toMatchObject({ provider_confirmed: 0, provider_failed: 1 });
    expect(pause).toHaveBeenCalledExactlyOnceWith(40);
    expect(deleteUser).toHaveBeenCalledOnce();
    expect(m.deferProviderDeletion.mock.calls).toEqual([["tx", PERSON]]);

    // During the pause: no row is taken and the provider is not asked.
    await runAccountSweep(NOW, deps());
    expect(m.lockPendingProviderDeletions).toHaveBeenCalledOnce();
    expect(deleteUser).toHaveBeenCalledOnce();
  });

  it("without the provider's key nobody is asked and no row is taken; the rest of the sweep runs", async () => {
    m.purgeDeletedPeople.mockResolvedValueOnce([PERSON_C]);

    const result = await runAccountSweep(NOW, deps({ clerk: null }));

    expect(m.lockPendingProviderDeletions).not.toHaveBeenCalled();
    expect(m.transactions.open).toBe(0);
    expect(result).toMatchObject({ provider_confirmed: 0, provider_failed: 0, people_purged: 1 });
  });

  it("a failure of the database in the batch goes through: the next run tries again", async () => {
    m.lockPendingProviderDeletions.mockResolvedValue([pending(PERSON, LOGIN)]);
    m.confirmProviderDeletion.mockRejectedValue(new Error("database down"));

    await expect(runAccountSweep(NOW, deps())).rejects.toThrow("database down");
    expect(m.transactions).toEqual({ open: 1, committed: 0, rolledBack: 1 });
  });
});

describe("runAccountSweep — thirty days after the provider confirmed", () => {
  const cutoff = new Date(NOW.getTime() - ACCOUNT_PURGE_AFTER_DAYS * DAY_MS);

  it("thirty days, by the clock of the run", () => {
    expect(ACCOUNT_PURGE_AFTER_DAYS).toBe(30);
    expect(cutoff.toISOString()).toBe("2026-05-02T12:00:00.000Z");
  });

  it("deletes for good the people without a membership, then takes the login's id off the others", async () => {
    const order: string[] = [];
    m.purgeDeletedPeople.mockImplementationOnce(async () => {
      order.push("purge");
      return [PERSON, PERSON_B];
    });
    m.releaseDeletedLogins.mockImplementationOnce(async () => {
      order.push("release");
      return [PERSON_C];
    });

    const result = await runAccountSweep(NOW, deps());

    expect(result).toMatchObject({ people_purged: 2, logins_released: 1 });
    expect(order).toEqual(["purge", "release"]);
    for (const call of [
      m.purgeDeletedPeople.mock.calls[0]!,
      m.releaseDeletedLogins.mock.calls[0]!,
    ]) {
      expect((call[0] as { marker: string }).marker).toBe("db");
      expect((call[1] as Date).toISOString()).toBe(cutoff.toISOString());
      expect(call[2]).toBe(ACCOUNT_PURGE_BATCH_SIZE);
    }
  });

  it("in small batches: goes on while a batch comes back full, and never past the limit of a run", async () => {
    const full = Array.from({ length: ACCOUNT_PURGE_BATCH_SIZE }, (_, i) => `person-${i}`);
    m.purgeDeletedPeople
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce([PERSON]);

    const some = await runAccountSweep(NOW, deps());
    expect(m.purgeDeletedPeople).toHaveBeenCalledTimes(3);
    expect(some.people_purged).toBe(2 * ACCOUNT_PURGE_BATCH_SIZE + 1);

    m.purgeDeletedPeople.mockReset();
    m.purgeDeletedPeople.mockResolvedValue(full);
    m.releaseDeletedLogins.mockReset();
    m.releaseDeletedLogins.mockResolvedValue(full);
    const capped = await runAccountSweep(NOW, deps());
    expect(m.purgeDeletedPeople).toHaveBeenCalledTimes(ACCOUNT_PURGE_MAX_BATCHES);
    expect(m.releaseDeletedLogins).toHaveBeenCalledTimes(ACCOUNT_PURGE_MAX_BATCHES);
    expect(capped.people_purged).toBe(ACCOUNT_PURGE_MAX_BATCHES * ACCOUNT_PURGE_BATCH_SIZE);
    expect(ACCOUNT_PURGE_BATCH_SIZE).toBeLessThanOrEqual(100);
  });

  it("runs during the provider's pause too: it asks the provider nothing", async () => {
    paused = 30;
    m.purgeDeletedPeople.mockResolvedValueOnce([PERSON]);
    m.releaseDeletedLogins.mockResolvedValueOnce([PERSON_B]);

    const result = await runAccountSweep(NOW, deps());

    expect(result).toMatchObject({ people_purged: 1, logins_released: 1 });
    expect(deleteUser).not.toHaveBeenCalled();
  });
});

describe("runAccountSweep — the accounts that wait too long", () => {
  it("counts what has waited more than an hour for the provider, and warns with the count only", async () => {
    m.countOverdueProviderDeletions.mockResolvedValue(3);

    const result = await runAccountSweep(NOW, deps());

    expect(result.pending_overdue).toBe(3);
    expect(ACCOUNT_PENDING_WARN_AFTER_MS).toBe(3_600_000);
    const before = m.countOverdueProviderDeletions.mock.calls[0]![1] as Date;
    expect(before.toISOString()).toBe("2026-06-01T11:00:00.000Z");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", fields: { pending_overdue: 3 } });
  });

  it("is counted after the batch, so what the run just closed is not a warning", async () => {
    const order: string[] = [];
    m.lockPendingProviderDeletions.mockImplementation(async () => {
      order.push("batch");
      return [];
    });
    m.countOverdueProviderDeletions.mockImplementation(async () => {
      order.push("count");
      return 0;
    });
    await runAccountSweep(NOW, deps());
    expect(order).toEqual(["batch", "count"]);
    expect(lines).toEqual([]);
  });

  it("warns without the provider's key too: that is when nothing else will close them", async () => {
    m.countOverdueProviderDeletions.mockResolvedValue(1);
    await runAccountSweep(NOW, deps({ clerk: null }));
    expect(lines[0]).toMatchObject({ level: "warn", fields: { pending_overdue: 1 } });
  });
});

describe("handleAccountSweep — the worker's handler", () => {
  it("the queue, the job, the schedule: one fixed id, every minute", () => {
    expect(ACCOUNT_SWEEP_QUEUE).toBe("bevox.accounts.sweep");
    expect(ACCOUNT_SWEEP_JOB_NAME).toBe("accounts.sweep");
    expect(ACCOUNT_SWEEP_SCHEDULER_ID).toBe("accounts-sweep");
    expect(ACCOUNT_SWEEP_EVERY_MS).toBe(60_000);
  });

  it("the worker process runs it: its worker, its schedule by the fixed id, and its queue closed at shutdown", () => {
    const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
    const worker = readFileSync(resolve(root, "src/queue/index.ts"), "utf8").replace(/\s+/g, " ");
    expect(worker).toContain("new Worker(ACCOUNT_SWEEP_QUEUE, async () => handleAccountSweep(), {");
    expect(worker).toContain("new Queue(ACCOUNT_SWEEP_QUEUE, {");
    expect(worker).toContain(
      "accountSweepQueue.upsertJobScheduler( ACCOUNT_SWEEP_SCHEDULER_ID, { every: ACCOUNT_SWEEP_EVERY_MS }, { name: ACCOUNT_SWEEP_JOB_NAME, data: {},",
    );
    expect(worker).toContain("await accountSweepQueue.close();");
  });

  it("a run that did something is one info line with the counts", async () => {
    m.purgeDeletedPeople.mockResolvedValueOnce([PERSON]);
    await handleAccountSweep();
    expect(m.rootLog.info).toHaveBeenCalledOnce();
    expect(m.rootLog.info.mock.calls[0]![0]).toEqual({
      provider_confirmed: 0,
      provider_failed: 0,
      pending_overdue: 0,
      logins_released: 0,
      people_purged: 1,
    });
    expect(m.rootLog.error).not.toHaveBeenCalled();
  });

  it("a run that found nothing says so at debug only", async () => {
    await handleAccountSweep();
    expect(m.rootLog.info).not.toHaveBeenCalled();
    expect(m.rootLog.debug).toHaveBeenCalledOnce();
  });

  it("a run that fails is logged without the error's text, and fails the job with its class only", async () => {
    const secret = "select * from people where email = 'leaving.person@example.com'";
    m.purgeDeletedPeople.mockRejectedValue(
      Object.assign(new Error(secret), { name: "DrizzleQueryError", code: "57P01" }),
    );

    let thrown: unknown;
    try {
      await handleAccountSweep();
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    const text = `${(thrown as Error).message} ${JSON.stringify(m.rootLog.error.mock.calls)}`;
    expect((thrown as Error).message).toContain("DrizzleQueryError");
    expect(text).not.toContain("leaving.person");
    expect(text).not.toContain("select *");
    expect(m.rootLog.error).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// The statements
// ---------------------------------------------------------------------------

describe("the statements of the sweep", () => {
  const execute = vi.fn();
  const handle = { execute } as unknown as TeamRepository.TeamDbOrTx;
  const repository = () => vi.importActual<typeof TeamRepository>("@/modules/team/repository.js");

  function sent(call = 0): { sql: string; params: unknown[] } {
    const statement = execute.mock.calls[call]![0] as SQL;
    const query = new PgDialect().sqlToQuery(statement);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  }

  beforeEach(() => {
    execute.mockReset();
    execute.mockResolvedValue({ rows: [] });
  });

  /** A statement only ever reaches a deleted account, and reads nothing of who it was. */
  function expectDeletedOnly(sql: string): void {
    expect(sql).toContain("deleted_at IS NOT NULL");
    expect(sql).not.toMatch(/\bname\b|email|phone|language/);
  }

  it("lockPendingProviderDeletions: deleted, not confirmed, with a login; the ones tried longest ago first; locked, the locked ones skipped", async () => {
    execute.mockResolvedValue({ rows: [{ id: PERSON, clerk_user_id: LOGIN }] });

    const rows = await (await repository()).lockPendingProviderDeletions(handle, 20);

    expect(rows).toEqual([{ id: PERSON, clerk_user_id: LOGIN }]);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT id, clerk_user_id FROM people WHERE deleted_at IS NOT NULL AND provider_deleted_at IS NULL AND clerk_user_id IS NOT NULL ORDER BY updated_at ASC, id ASC LIMIT \$1 FOR UPDATE SKIP LOCKED$/,
    );
    expect(params).toEqual([20]);
    expectDeletedOnly(sql);
  });

  it("deferProviderDeletion: marks the attempt on a deleted account still pending, and nothing else", async () => {
    await (await repository()).deferProviderDeletion(handle, PERSON);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /^UPDATE people SET updated_at = now\(\) WHERE id = \$1 AND deleted_at IS NOT NULL AND provider_deleted_at IS NULL$/,
    );
    expect(params).toEqual([PERSON]);
  });

  it("countOverdueProviderDeletions: the deleted accounts with a login the provider has not confirmed since before the time given", async () => {
    execute.mockResolvedValue({ rows: [{ total: 4 }] });
    const before = new Date("2026-06-01T11:00:00.000Z");

    expect(await (await repository()).countOverdueProviderDeletions(handle, before)).toBe(4);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT count\(\*\)::int AS total FROM people WHERE deleted_at IS NOT NULL AND deleted_at < \$1::timestamptz AND provider_deleted_at IS NULL AND clerk_user_id IS NOT NULL$/,
    );
    expect(params).toEqual([before.toISOString()]);
  });

  it("purgeDeletedPeople: only a deleted account the provider confirmed before the time given, with no membership at all; the delete repeats the rule", async () => {
    execute.mockResolvedValue({ rows: [{ id: PERSON }, { id: PERSON_B }] });
    const before = new Date("2026-05-02T12:00:00.000Z");

    expect(await (await repository()).purgeDeletedPeople(handle, before, 50)).toEqual([
      PERSON,
      PERSON_B,
    ]);

    expect(execute).toHaveBeenCalledOnce();
    const { sql, params } = sent();
    // What is taken: locked, the locked ones skipped, a small batch.
    expect(sql).toMatch(
      /^WITH due AS \( SELECT p.id FROM people p WHERE p.deleted_at IS NOT NULL AND p.provider_deleted_at IS NOT NULL AND p.provider_deleted_at <= \$1::timestamptz AND NOT EXISTS \( ?SELECT 1 FROM memberships m WHERE m.person_id = p.id ?\) ORDER BY p.provider_deleted_at ASC, p.id ASC LIMIT \$2 FOR UPDATE OF p SKIP LOCKED \)/,
    );
    // What is deleted: those rows, and the rule again on the row as it is deleted.
    expect(sql).toMatch(
      /DELETE FROM people d USING due WHERE d.id = due.id AND d.deleted_at IS NOT NULL AND d.provider_deleted_at IS NOT NULL AND d.provider_deleted_at <= \$3::timestamptz AND NOT EXISTS \( ?SELECT 1 FROM memberships m WHERE m.person_id = d.id ?\) RETURNING d.id$/,
    );
    expect(params).toEqual([before.toISOString(), 50, before.toISOString()]);
    expect(sql.match(/DELETE FROM/g)).toHaveLength(1);
    expectDeletedOnly(sql);
  });

  it("releaseDeletedLogins: takes the login's id off a deleted account the provider confirmed before the time given, and nothing else off it", async () => {
    execute.mockResolvedValue({ rows: [{ id: PERSON }] });
    const before = new Date("2026-05-02T12:00:00.000Z");

    expect(await (await repository()).releaseDeletedLogins(handle, before, 50)).toEqual([PERSON]);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /^WITH due AS \( SELECT p.id FROM people p WHERE p.deleted_at IS NOT NULL AND p.provider_deleted_at IS NOT NULL AND p.provider_deleted_at <= \$1::timestamptz AND p.clerk_user_id IS NOT NULL ORDER BY p.provider_deleted_at ASC, p.id ASC LIMIT \$2 FOR UPDATE OF p SKIP LOCKED \)/,
    );
    expect(sql).toMatch(
      /UPDATE people u SET clerk_user_id = NULL, updated_at = now\(\) FROM due WHERE u.id = due.id AND u.deleted_at IS NOT NULL AND u.provider_deleted_at IS NOT NULL AND u.provider_deleted_at <= \$3::timestamptz RETURNING u.id$/,
    );
    expect(params).toEqual([before.toISOString(), 50, before.toISOString()]);
    expect(sql).not.toMatch(/DELETE/);
    expectDeletedOnly(sql);
  });
});
