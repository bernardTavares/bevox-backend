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

const { TX, ...mocks } = vi.hoisted(() => {
  const TX = { name: "the transaction of the lock" };
  return {
    TX,
    findExecutionForAction: vi.fn(),
    readAnswerSending: vi.fn<() => Promise<"none" | "unconfirmed" | "sent">>(async () => "none"),
    guardedSetStatus: vi.fn(async () => true),
    releaseGuardAndPromote: vi.fn(async () => true),
    findReplacement: vi.fn<() => Promise<string | null>>(async () => null),
    setStatusFrom: vi.fn(async () => true),
    statusChanged: vi.fn(async () => undefined),
    prepareRedispatch: vi.fn(async () => ({ executionId: "new-exec" })),
    insertRedispatch: vi.fn(async () => ({ execution_id: "new-exec" })),
    insertManualActionAndAudit: vi.fn(async () => undefined),
    setConversationOwnerAi: vi.fn(async () => undefined),
    enqueueDispatch: vi.fn(async () => undefined),
    /** The transaction of the lock; null when another press has it. */
    lock: vi.fn<() => unknown>(() => TX),
  };
});

vi.mock("@/modules/staff-ops/answer-sending.js", () => ({
  readAnswerSending: mocks.readAnswerSending,
}));
vi.mock("@/integration/harness-dispatcher.js", () => ({
  enqueueDispatch: mocks.enqueueDispatch,
}));
vi.mock("@/modules/realtime/publish.js", () => ({
  publishExecutionUpdated: vi.fn(async () => undefined),
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));
vi.mock("@/modules/staff-ops/actions.repository.js", () => ({
  findExecutionForAction: mocks.findExecutionForAction,
  findReplacement: mocks.findReplacement,
  underReplacementLock: async (_id: string, work: (tx: unknown) => Promise<unknown>) => {
    const tx = mocks.lock();
    return tx === null ? null : work(tx);
  },
  guardedSetStatus: mocks.guardedSetStatus,
  prepareRedispatch: mocks.prepareRedispatch,
  insertRedispatch: mocks.insertRedispatch,
  insertManualActionAndAudit: mocks.insertManualActionAndAudit,
  publishManualAction: vi.fn(async () => undefined),
  setConversationOwnerAi: mocks.setConversationOwnerAi,
  setStatusFrom: mocks.setStatusFrom,
  statusChanged: mocks.statusChanged,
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

function expectNothingWritten() {
  expect(mocks.setStatusFrom).not.toHaveBeenCalled();
  expect(mocks.insertRedispatch).not.toHaveBeenCalled();
  expect(mocks.insertManualActionAndAudit).not.toHaveBeenCalled();
  expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
}

describe("what is decided and written under the lock", () => {
  it("uses the transaction of the lock and nothing else, and the queue comes after it", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("waiting_approval"));
    await overrideAi("ex-1", "wrong answer", "staff-1");
    expect(mocks.findExecutionForAction).toHaveBeenLastCalledWith("ex-1", TX);
    expect(mocks.findReplacement).toHaveBeenLastCalledWith("ex-1", TX);
    expect(mocks.readAnswerSending).toHaveBeenLastCalledWith(expect.anything(), TX);
    expect(mocks.insertRedispatch).toHaveBeenCalledWith(expect.anything(), expect.anything(), TX);
    expect(mocks.insertManualActionAndAudit).toHaveBeenCalledWith(
      expect.objectContaining({ resultSnapshot: { new_execution_id: "new-exec" } }),
      TX,
    );
    expect(mocks.insertManualActionAndAudit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueDispatch.mock.invocationCallOrder[0]!,
    );
  });

  it("a press that finds the lock taken looks again, and is told what took the place", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("error"));
    mocks.lock.mockReturnValueOnce(null);
    mocks.findReplacement.mockResolvedValueOnce(null).mockResolvedValue("new-exec-1");
    await expect(replay("ex-1", "again", "staff-1")).rejects.toMatchObject({
      code: "CONFLICT",
      details: { replaced_by_execution_id: "new-exec-1" },
    });
    expectNothingWritten();
  });

  it("one that moved while it was being cancelled is decided again, as it is now", async () => {
    mocks.findExecutionForAction
      .mockResolvedValueOnce(row("waiting_approval"))
      .mockResolvedValueOnce(row("waiting_approval"))
      .mockResolvedValue(row("error"));
    mocks.setStatusFrom.mockResolvedValueOnce(false);
    mocks.readAnswerSending
      .mockResolvedValueOnce("none")
      .mockResolvedValueOnce("none")
      .mockResolvedValue("unconfirmed");
    await expect(overrideAi("ex-1", "again", "staff-1")).rejects.toMatchObject({
      code: "EXECUTION_ANSWER_SENT",
    });
    expect(mocks.insertRedispatch).not.toHaveBeenCalled();
    expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
  });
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
      expectNothingWritten();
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
    expectNothingWritten();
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
    expect(mocks.setStatusFrom).toHaveBeenCalledTimes(1);
    expect(mocks.setStatusFrom).toHaveBeenCalledWith(
      "ex-1",
      expect.arrayContaining(["waiting_approval"]),
      "cancelled",
      TX,
    );
    expect(mocks.setStatusFrom.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.insertRedispatch.mock.invocationCallOrder[0]!,
    );
  });

  it.each(["dispatching", "processing"])("still cancels an execution in %s", async (status) => {
    mocks.findExecutionForAction.mockResolvedValue(row(status));

    await overrideAi("ex-1", "stuck", "staff-1");

    expect(mocks.setStatusFrom).toHaveBeenCalledTimes(1);
    expect(mocks.setStatusFrom.mock.calls[0]).toEqual(
      expect.arrayContaining(["ex-1", "cancelled"]),
    );
    expect(mocks.insertRedispatch).toHaveBeenCalledTimes(1);
  });

  it.each(["done", "error", "dead_letter", "rejected", "expired"])(
    "leaves an execution already in %s as it is",
    async (status) => {
      mocks.findExecutionForAction.mockResolvedValue(row(status));

      await overrideAi("ex-1", "have the AI answer again", "staff-1");

      expect(mocks.setStatusFrom).not.toHaveBeenCalled();
      expect(mocks.insertRedispatch).toHaveBeenCalledTimes(1);
    },
  );
});
