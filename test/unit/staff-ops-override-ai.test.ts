/**
 * An execution whose answer was sent, or may have been, is not run again as if
 * nothing had left.
 *
 * Staff override-ai dispatches a new attempt for the conversation. Whatever
 * the overridden execution still had alive is closed first: work in flight
 * and a reply waiting for approval. Otherwise the old reply could still be
 * approved next to the answer of the new attempt.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findExecutionForAction: vi.fn(),
  readAnswerSending: vi.fn<() => Promise<"none" | "unconfirmed" | "sent">>(async () => "none"),
  guardedSetStatus: vi.fn(async () => true),
  findReplacement: vi.fn<() => Promise<string | null>>(async () => null),
  redispatchExecution: vi.fn(async () => "new-exec"),
  writeManualActionAndAudit: vi.fn(async () => undefined),
}));

vi.mock("@/modules/staff-ops/answer-sending.js", () => ({
  readAnswerSending: mocks.readAnswerSending,
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: vi.fn(async () => true),
}));
vi.mock("@/modules/staff-ops/actions.repository.js", () => ({
  findExecutionForAction: mocks.findExecutionForAction,
  findReplacement: mocks.findReplacement,
  underReplacementLock: async (_id: string, work: () => Promise<unknown>) => work(),
  guardedSetStatus: mocks.guardedSetStatus,
  redispatchExecution: mocks.redispatchExecution,
  writeManualActionAndAudit: mocks.writeManualActionAndAudit,
}));

import { deadLetterReplay, overrideAi, replay } from "@/modules/staff-ops/actions.service.js";

function row(status: string) {
  return {
    id: "ex-1",
    organization_id: "org-1",
    conversation_id: "conv-1",
    status,
    buffer_window_id: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readAnswerSending.mockResolvedValue("none");
  mocks.findReplacement.mockResolvedValue(null);
});

describe("an execution that was already replaced", () => {
  it.each([
    ["replay", replay, "error"],
    ["dead-letter replay", deadLetterReplay, "dead_letter"],
    ["override-ai", overrideAi, "error"],
    ["override-ai", overrideAi, "cancelled"],
  ] as const)(
    "%s of one in %s is refused, says which took its place, and changes nothing",
    async (_name, run, status) => {
      mocks.findExecutionForAction.mockResolvedValue(row(status));
      mocks.findReplacement.mockResolvedValue("new-exec-1");
      await expect(run("ex-1", "again", "staff-1")).rejects.toMatchObject({
        code: "CONFLICT",
        httpStatus: 409,
        details: { execution_id: "ex-1", replaced_by_execution_id: "new-exec-1" },
      });
      expect(mocks.readAnswerSending).not.toHaveBeenCalled();
      expect(mocks.guardedSetStatus).not.toHaveBeenCalled();
      expect(mocks.redispatchExecution).not.toHaveBeenCalled();
      expect(mocks.writeManualActionAndAudit).not.toHaveBeenCalled();
    },
  );
});

describe("an execution whose answer left, or may have", () => {
  const AGAIN = [
    ["replay", replay, "error"],
    ["replay", replay, "dead_letter"],
    ["dead-letter replay", deadLetterReplay, "dead_letter"],
    ["override-ai", overrideAi, "waiting_approval"],
    ["override-ai", overrideAi, "error"],
    ["override-ai", overrideAi, "completing"],
  ] as const;

  it.each(
    AGAIN.flatMap(([name, run, status]) =>
      (["sent", "unconfirmed"] as const).map((sending) => [name, status, sending, run] as const),
    ),
  )("%s of one in %s, %s: refused, and nothing changes", async (_name, status, sending, run) => {
    mocks.findExecutionForAction.mockResolvedValue(row(status));
    mocks.readAnswerSending.mockResolvedValue(sending);
    await expect(run("ex-1", "try again", "staff-1")).rejects.toMatchObject({
      code: "EXECUTION_ANSWER_SENT",
      httpStatus: 409,
      details: { execution_id: "ex-1", sending },
    });
    expect(mocks.guardedSetStatus).not.toHaveBeenCalled();
    expect(mocks.redispatchExecution).not.toHaveBeenCalled();
    expect(mocks.writeManualActionAndAudit).not.toHaveBeenCalled();
  });

  it("one that ended as sent is in the conversation: the staff may ask the AI for more", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("done"));
    mocks.readAnswerSending.mockResolvedValue("sent");
    await expect(overrideAi("ex-1", "wrong answer", "staff-1")).resolves.toMatchObject({
      ok: true,
    });
  });
});

describe("staff override-ai closes what the overridden execution had alive", () => {
  it("cancels a reply waiting for approval before dispatching the new attempt", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("waiting_approval"));

    const result = await overrideAi("ex-1", "wrong suggestion, try again", "staff-1");

    expect(result).toEqual({ ok: true, new_execution_id: "new-exec" });
    expect(mocks.guardedSetStatus).toHaveBeenCalledTimes(1);
    const [id, from, to] = mocks.guardedSetStatus.mock.calls[0] as unknown as [
      string,
      string[],
      string,
    ];
    expect(id).toBe("ex-1");
    expect(from).toContain("waiting_approval");
    expect(to).toBe("cancelled");
    expect(mocks.guardedSetStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.redispatchExecution.mock.invocationCallOrder[0]!,
    );
  });

  it.each(["dispatching", "processing"])("still cancels an execution in %s", async (status) => {
    mocks.findExecutionForAction.mockResolvedValue(row(status));

    await overrideAi("ex-1", "stuck", "staff-1");

    expect(mocks.guardedSetStatus).toHaveBeenCalledTimes(1);
    expect(mocks.guardedSetStatus.mock.calls[0]).toEqual(
      expect.arrayContaining(["ex-1", "cancelled"]),
    );
    expect(mocks.redispatchExecution).toHaveBeenCalledTimes(1);
  });

  it.each(["done", "error", "dead_letter", "rejected", "expired"])(
    "leaves an execution already in %s as it is",
    async (status) => {
      mocks.findExecutionForAction.mockResolvedValue(row(status));

      await overrideAi("ex-1", "have the AI answer again", "staff-1");

      expect(mocks.guardedSetStatus).not.toHaveBeenCalled();
      expect(mocks.redispatchExecution).toHaveBeenCalledTimes(1);
    },
  );
});
