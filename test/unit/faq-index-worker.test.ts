/**
 * Unit — the two job handlers of the FAQ's search copy
 * (src/modules/faq/index-worker.ts): the one of the results queue and the
 * one of the sweep. `applyIndexResult` and `runFaqSweep` are replaced; the
 * real ones are checked in test/unit/faq-index-sync.test.ts.
 *
 *  - a result that was applied, is stale, does not fit the contract, is for a
 *    request nobody awaits or has nothing to handle it completes its job:
 *    trying it again would change nothing;
 *  - an unexpected error fails the job, so the queue tries it again, and the
 *    error that leaves carries the class and the code of the original, never
 *    its text.
 *
 * All texts are invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as IndexSyncModule from "@/modules/faq/index-sync.js";

type IndexSync = typeof IndexSyncModule;

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

const mocks = vi.hoisted(() => ({
  applyIndexResult: vi.fn(),
  runFaqSweep: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/modules/faq/index-sync.js", async (importOriginal) => ({
  // The real one: what a log line may say about an error.
  indexErrorFields: (await importOriginal<IndexSync>()).indexErrorFields,
  applyIndexResult: mocks.applyIndexResult,
  runFaqSweep: mocks.runFaqSweep,
}));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => mocks.log(level, ...args)]),
    ),
}));

import {
  FAQ_SWEEP_EVERY_MS,
  FAQ_SWEEP_JOB_NAME,
  FAQ_SWEEP_QUEUE,
  FAQ_SWEEP_SCHEDULER_ID,
  handleFaqSweep,
  handleKnowledgeResult,
} from "@/modules/faq/index-worker.js";

const MARKER = "MARKER-parking-2b7e";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099c0001";
const ORG = "01890a5d-ac96-774b-bcce-b302099c0002";

const result = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "index.upsert",
  status: "done",
  result: { applied: true },
};

function everythingLogged(): string {
  return JSON.stringify(mocks.log.mock.calls, (_key, value: unknown) =>
    value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value,
  );
}

async function thrown(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as Error,
  );
}

beforeEach(() => {
  mocks.applyIndexResult.mockReset();
  mocks.runFaqSweep.mockReset();
  mocks.log.mockReset();
});

describe("the sweep's schedule", () => {
  it("is one schedule with a fixed id, every 60 seconds, on its own queue", () => {
    expect(FAQ_SWEEP_QUEUE).toBe("bevox.faq.sweep");
    expect(FAQ_SWEEP_JOB_NAME).toBe("faq.sweep");
    expect(FAQ_SWEEP_SCHEDULER_ID).toBe("faq-sweep");
    expect(FAQ_SWEEP_EVERY_MS).toBe(60_000);
    // A queue name with a colon is refused by the queue library.
    expect(FAQ_SWEEP_QUEUE).not.toContain(":");
  });
});

describe("handleKnowledgeResult", () => {
  for (const outcome of [
    "applied",
    "stale",
    "invalid",
    "unknown",
    "already_closed",
    "unhandled",
  ] as const) {
    it(`completes the job of a result that is ${outcome}`, async () => {
      mocks.applyIndexResult.mockResolvedValue(outcome);

      await expect(handleKnowledgeResult({ id: "7", data: result })).resolves.toBeUndefined();

      expect(mocks.applyIndexResult).toHaveBeenCalledTimes(1);
      expect(mocks.applyIndexResult).toHaveBeenCalledWith(result);
    });
  }

  it("completes the job of the result of a task that calls a model, and logs nothing of its own", async () => {
    // Whatever became of it is said where it is applied; the job is done.
    mocks.applyIndexResult.mockResolvedValue("applied");
    const aiResult = {
      request_id: REQUEST,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "done",
      result: {
        suggestion: `We open at nine. ${MARKER}`,
        missing: [],
        used_item_ids: [],
        compared: 0,
      },
    };

    await expect(handleKnowledgeResult({ id: "10", data: aiResult })).resolves.toBeUndefined();

    expect(mocks.applyIndexResult).toHaveBeenCalledWith(aiResult);
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("passes the job's data as it came, whatever it is", async () => {
    mocks.applyIndexResult.mockResolvedValue("invalid");
    await handleKnowledgeResult({ id: "8", data: `not a result ${MARKER}` });
    expect(mocks.applyIndexResult).toHaveBeenCalledWith(`not a result ${MARKER}`);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("fails the job on an unexpected error, so the queue tries it again", async () => {
    const database = Object.assign(new Error(`connection refused ${MARKER}`), {
      code: "ECONNREFUSED",
    });
    mocks.applyIndexResult.mockRejectedValue(
      new Error(`Failed query: update faq_items ... params: ${MARKER}`, { cause: database }),
    );

    const err = await thrown(handleKnowledgeResult({ id: "9", data: result }));

    expect(err.name).toBe("AppError");
    expect(err.message).toBe("faq index: applying a result failed (Error ECONNREFUSED)");
    // Neither the error that leaves nor the log carries the original's text.
    expect(err.cause).toBeUndefined();
    expect(String(err.stack)).not.toContain(MARKER);
    expect(mocks.log).toHaveBeenCalledTimes(1);
    const [level, fields] = mocks.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("error");
    expect(fields).toEqual({ job_id: "9", error: "Error", code: "ECONNREFUSED" });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("names the class of an error without a code", async () => {
    class QueryError extends Error {}
    mocks.applyIndexResult.mockRejectedValue(new QueryError(`params: ${MARKER}`));

    const err = await thrown(handleKnowledgeResult({ data: result }));

    expect(err.message).toBe("faq index: applying a result failed (QueryError)");
    expect(mocks.log.mock.calls[0]![1]).toEqual({ job_id: null, error: "QueryError" });
  });
});

describe("handleFaqSweep", () => {
  it("runs one sweep with the clock of now", async () => {
    mocks.runFaqSweep.mockResolvedValue({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    const before = Date.now();

    await expect(handleFaqSweep()).resolves.toBeUndefined();

    expect(mocks.runFaqSweep).toHaveBeenCalledTimes(1);
    const now = mocks.runFaqSweep.mock.calls[0]![0] as Date;
    expect(now).toBeInstanceOf(Date);
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
    expect(now.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("says what it did when it did something", async () => {
    mocks.runFaqSweep.mockResolvedValue({
      resent: 2,
      failed: 1,
      erased: 4,
      ai_timed_out: 3,
      triage_started: 0,
    });

    await handleFaqSweep();

    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(mocks.log.mock.calls[0]![0]).toBe("info");
    expect(mocks.log.mock.calls[0]![1]).toEqual({
      resent: 2,
      failed: 1,
      erased: 4,
      ai_timed_out: 3,
      triage_started: 0,
    });
  });

  it("says so when all it did was start triages, with how many", async () => {
    mocks.runFaqSweep.mockResolvedValue({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 5,
    });

    await handleFaqSweep();

    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(mocks.log.mock.calls[0]![0]).toBe("info");
    expect(mocks.log.mock.calls[0]![1]).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 5,
    });
    expect(String(mocks.log.mock.calls[0]![2])).toContain("started triages");
  });

  it("says so when all it did was close requests that call a model at their deadline", async () => {
    mocks.runFaqSweep.mockResolvedValue({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 1,
      triage_started: 0,
    });

    await handleFaqSweep();

    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(mocks.log.mock.calls[0]![0]).toBe("info");
    expect(mocks.log.mock.calls[0]![1]).toMatchObject({ ai_timed_out: 1, triage_started: 0 });
  });

  it("stays quiet at info level when there was nothing to do", async () => {
    mocks.runFaqSweep.mockResolvedValue({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    await handleFaqSweep();
    expect(mocks.log.mock.calls.filter(([level]) => level !== "debug")).toEqual([]);
  });

  it("fails the job on an unexpected error, without the error's text", async () => {
    mocks.runFaqSweep.mockRejectedValue(
      Object.assign(new Error(`relation is missing ${MARKER}`), { code: "42P01" }),
    );

    const err = await thrown(handleFaqSweep());

    expect(err.name).toBe("AppError");
    expect(err.message).toBe("faq: the sweep failed (Error 42P01)");
    expect(mocks.log.mock.calls[0]![0]).toBe("error");
    expect(mocks.log.mock.calls[0]![1]).toEqual({ error: "Error", code: "42P01" });
    expect(everythingLogged()).not.toContain(MARKER);
    expect(String(err.stack)).not.toContain(MARKER);
  });
});
