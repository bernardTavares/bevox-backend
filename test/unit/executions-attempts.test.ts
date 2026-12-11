/**
 * Unit test: the attempts of an execution (src/modules/executions/attempts.ts).
 *
 *  - which attempt a `running` status opens, if any (pure);
 *  - the error summaries: short, cut to 500 characters, and for /complete a
 *    code from a closed list, never the text the callback carried (pure);
 *  - both operations never reject: a database failure is logged at error
 *    level with the execution id and the operation only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: mocks.transaction }),
}));
vi.mock("@/shared/logger.js", () => ({
  logger: () => ({ error: mocks.error, warn: vi.fn(), info: vi.fn() }),
}));

import {
  ERROR_SUMMARY_MAX_LENGTH,
  attemptToOpen,
  closeAttempt,
  closeAttempts,
  completeErrorSummary,
  openAttempt,
  shortenErrorSummary,
} from "@/modules/executions/attempts.js";

const EXEC = "00000000-0000-7000-8000-00000000000b";
const EXEC_2 = "00000000-0000-7000-8000-00000000000c";

beforeEach(() => {
  mocks.transaction.mockReset();
  mocks.error.mockReset();
});

describe("attemptToOpen", () => {
  it("opens attempt 1 on an execution with no attempt", () => {
    expect(attemptToOpen([], undefined)).toBe(1);
    expect(attemptToOpen([], 1)).toBe(1);
  });

  it("without a number: nothing while an attempt is open", () => {
    expect(attemptToOpen([{ attempt_number: 1, outcome: "running" }], undefined)).toBeNull();
  });

  it("without a number: the highest recorded plus 1 when none is open", () => {
    expect(
      attemptToOpen(
        [
          { attempt_number: 1, outcome: "retried" },
          { attempt_number: 2, outcome: "failed" },
        ],
        undefined,
      ),
    ).toBe(3);
  });

  it("with a number: nothing when that attempt exists, open or closed", () => {
    expect(attemptToOpen([{ attempt_number: 2, outcome: "running" }], 2)).toBeNull();
    expect(attemptToOpen([{ attempt_number: 2, outcome: "completed" }], 2)).toBeNull();
  });

  it("with a number: that number when it is new", () => {
    expect(attemptToOpen([{ attempt_number: 1, outcome: "running" }], 2)).toBe(2);
  });

  it("with a number: nothing when a later attempt is already recorded", () => {
    // A `running` of attempt 2 that arrives after attempt 3 opened is late
    // news: opening 2 now would leave two attempts open.
    expect(attemptToOpen([{ attempt_number: 3, outcome: "running" }], 2)).toBeNull();
    expect(
      attemptToOpen(
        [
          { attempt_number: 1, outcome: "retried" },
          { attempt_number: 3, outcome: "failed" },
        ],
        2,
      ),
    ).toBeNull();
  });
});

describe("shortenErrorSummary", () => {
  it("keeps a short reason as it is, trimmed", () => {
    expect(shortenErrorSummary("  provider timeout  ")).toBe("provider timeout");
  });

  it("is null when there is nothing", () => {
    expect(shortenErrorSummary(undefined)).toBeNull();
    expect(shortenErrorSummary(null)).toBeNull();
    expect(shortenErrorSummary("   ")).toBeNull();
  });

  it("cuts a long reason to 500 characters", () => {
    expect(ERROR_SUMMARY_MAX_LENGTH).toBe(500);
    expect(shortenErrorSummary("x".repeat(2_000))).toBe("x".repeat(500));
  });

  it("does not split a character made of two code units", () => {
    const cut = shortenErrorSummary("a" + "😀".repeat(600))!;
    expect(Array.from(cut)).toHaveLength(500);
    expect(cut.endsWith("😀")).toBe(true);
  });
});

describe("completeErrorSummary", () => {
  it("says the harness reported the failure", () => {
    expect(completeErrorSummary("failed")).toBe("harness_failed");
    expect(completeErrorSummary("aborted_timeout")).toBe("harness_aborted_timeout");
    expect(completeErrorSummary("aborted_cost")).toBe("harness_aborted_cost");
    expect(completeErrorSummary("empty_response")).toBe("harness_empty_response");
  });

  it("says the delivery failed", () => {
    expect(completeErrorSummary("delivery_failed")).toBe("delivery_failed");
  });

  it("says the organization was not active, so the answer was not sent", () => {
    expect(completeErrorSummary("organization_not_active")).toBe("organization_not_active");
  });

  it("never carries a text it does not know", () => {
    expect(completeErrorSummary("the customer said something private")).toBe("complete_error");
    expect(completeErrorSummary(undefined)).toBe("complete_error");
    expect(completeErrorSummary(42)).toBe("complete_error");
    expect(completeErrorSummary("constructor")).toBe("complete_error");
    expect(completeErrorSummary("toString")).toBe("complete_error");
  });
});

describe("the operations never reject", () => {
  it("openAttempt logs the execution id and the operation, nothing else", async () => {
    mocks.transaction.mockRejectedValueOnce(
      new Error("Failed query: INSERT ... params: some private text"),
    );

    await expect(openAttempt(EXEC, 2)).resolves.toBeUndefined();

    expect(mocks.error).toHaveBeenCalledTimes(1);
    const [fields, message] = mocks.error.mock.calls[0]! as [Record<string, unknown>, string];
    expect(fields).toEqual({ execution_id: EXEC, operation: "open" });
    expect(message).not.toContain("private");
  });

  it("closeAttempt logs the execution id and the operation, never the reason", async () => {
    mocks.transaction.mockRejectedValueOnce(new Error("connection lost"));

    await expect(
      closeAttempt(EXEC, "dead_letter", "a reason that must not be logged"),
    ).resolves.toBeUndefined();

    expect(mocks.error).toHaveBeenCalledTimes(1);
    const [fields] = mocks.error.mock.calls[0]! as [Record<string, unknown>];
    expect(fields).toEqual({ execution_ids: [EXEC], operation: "close" });
    expect(JSON.stringify(mocks.error.mock.calls)).not.toContain("must not be logged");
  });

  it("a database failure is logged with its SQLSTATE, so the log says why", async () => {
    const database = Object.assign(new Error("duplicate key"), { code: "23505" });
    mocks.transaction.mockRejectedValueOnce(
      new Error("Failed query: INSERT ... params: some private text", { cause: database }),
    );

    await expect(openAttempt(EXEC, 1)).resolves.toBeUndefined();

    expect(mocks.error.mock.calls[0]![0]).toEqual({
      execution_id: EXEC,
      operation: "open",
      sqlstate: "23505",
    });
    expect(JSON.stringify(mocks.error.mock.calls)).not.toContain("private");
  });

  it("a batch close that fails logs every execution id once", async () => {
    mocks.transaction.mockImplementationOnce(() => {
      throw new Error("client not ready");
    });

    await expect(closeAttempts([EXEC, EXEC_2], "timeout")).resolves.toBeUndefined();

    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(mocks.error.mock.calls[0]![0]).toEqual({
      execution_ids: [EXEC, EXEC_2],
      operation: "close",
    });
  });

  it("a batch close of no execution does not touch the database", async () => {
    await closeAttempts([], "timeout");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
