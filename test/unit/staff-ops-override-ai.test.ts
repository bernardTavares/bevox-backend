/**
 * Staff override-ai dispatches a new attempt for the conversation. Whatever
 * the overridden execution still had alive is closed first: work in flight
 * and a reply waiting for approval. Otherwise the old reply could still be
 * approved next to the answer of the new attempt.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findExecutionForAction: vi.fn(),
  guardedSetStatus: vi.fn(async () => true),
  redispatchExecution: vi.fn(async () => "new-exec"),
  writeManualActionAndAudit: vi.fn(async () => undefined),
}));

vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: vi.fn(async () => true),
}));
vi.mock("@/modules/staff-ops/actions.repository.js", () => ({
  findExecutionForAction: mocks.findExecutionForAction,
  guardedSetStatus: mocks.guardedSetStatus,
  redispatchExecution: mocks.redispatchExecution,
  writeManualActionAndAudit: mocks.writeManualActionAndAudit,
}));

import { overrideAi } from "@/modules/staff-ops/actions.service.js";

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
