/**
 * Conversation guard release on terminal outcomes reached OUTSIDE the
 * harness callbacks (the callbacks are covered against Postgres in
 * test/integration/harness-contract.test.ts):
 *
 *   - human approval: approve/edit → done | error; reject → rejected;
 *   - staff ops: cancel → cancelled, unlock (processing) → error,
 *     override-human → cancelled.
 *
 * The guard is concurrency control only. What keeps the AI quiet after a
 * handoff is the conversation owner, so no terminal outcome keeps it held.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliveryResult } from "@/modules/executions/seams.js";
import type * as executionsSeamsTypes from "@/modules/executions/seams.js";

const mocks = vi.hoisted(() => ({
  releaseGuardAndPromote: vi.fn(async () => true),
  // executions
  executeProposals: vi.fn(async () => ({ status: "executed", results: [] })),
  deliverToChannel: vi.fn<() => Promise<DeliveryResult>>(async () => ({
    status: "skipped_empty_text",
  })),
  findApprovable: vi.fn(),
  insertApprovalAudit: vi.fn(async () => undefined),
  transitionApproved: vi.fn(async () => true),
  transitionError: vi.fn(async () => true),
  transitionRejected: vi.fn(async () => true),
  // staff-ops
  findExecutionForAction: vi.fn(),
  guardedSetStatus: vi.fn(async () => true),
  clearPipelineLease: vi.fn(async () => undefined),
  setConversationWaitingHuman: vi.fn(async () => undefined),
  redispatchExecution: vi.fn(async () => "new-exec"),
  writeManualActionAndAudit: vi.fn(async () => undefined),
}));

vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));
vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  handoffAiConversationToQueue: vi.fn(async () => true),
}));
vi.mock("@/modules/executions/seams.js", async () => {
  const actual = await vi.importActual<typeof executionsSeamsTypes>(
    "@/modules/executions/seams.js",
  );
  return {
    ...actual,
    executeProposals: mocks.executeProposals,
    deliverToChannel: mocks.deliverToChannel,
  };
});
vi.mock("@/modules/executions/repository.js", () => ({
  findApprovable: mocks.findApprovable,
  insertApprovalAudit: mocks.insertApprovalAudit,
  listPendingApprovals: vi.fn(),
  transitionApproved: mocks.transitionApproved,
  transitionError: mocks.transitionError,
  transitionRejected: mocks.transitionRejected,
}));
vi.mock("@/modules/staff-ops/actions.repository.js", () => ({
  findExecutionForAction: mocks.findExecutionForAction,
  guardedSetStatus: mocks.guardedSetStatus,
  clearPipelineLease: mocks.clearPipelineLease,
  setConversationWaitingHuman: mocks.setConversationWaitingHuman,
  redispatchExecution: mocks.redispatchExecution,
  writeManualActionAndAudit: mocks.writeManualActionAndAudit,
}));

import { approve, reject } from "@/modules/executions/service.js";
import { cancel, overrideHuman, unlock } from "@/modules/staff-ops/actions.service.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findApprovable.mockResolvedValue({
    status: "waiting_approval",
    conversation_id: "conv-1",
    result_payload: { response_text: "ok", proposals: [] },
  });
  mocks.transitionApproved.mockResolvedValue(true);
  mocks.transitionError.mockResolvedValue(true);
  mocks.guardedSetStatus.mockResolvedValue(true);
});

describe("human approval → terminal outcome releases the guard", () => {
  it("approve → done releases the guard held by this execution", async () => {
    const r = await approve("org-1", "ex-1", "clerk_1");
    expect(r.status).toBe("done");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "done");
  });

  it("approve with a delivery failure → error releases the guard", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "blocked",
    });
    const r = await approve("org-1", "ex-1", "clerk_1");
    expect(r.status).toBe("error");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "error");
  });

  it("a lost transition (409) does not release anything", async () => {
    mocks.transitionApproved.mockResolvedValueOnce(false);
    await expect(approve("org-1", "ex-1", "clerk_1")).rejects.toThrow();
    expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
  });

  it("reject → rejected releases the guard", async () => {
    const r = await reject("org-1", "ex-1", { rejection_reason_code: "wrong_tone" }, "clerk_1");
    expect(r.status).toBe("rejected");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "rejected");
  });

  it("a lost reject transition (409) does not release anything", async () => {
    mocks.transitionRejected.mockResolvedValueOnce(false);
    await expect(
      reject("org-1", "ex-1", { rejection_reason_code: "wrong_tone" }, "clerk_1"),
    ).rejects.toThrow();
    expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
  });
});

describe("staff ops → terminal outcome releases the guard", () => {
  function row(status: string) {
    return {
      id: "ex-1",
      organization_id: "org-1",
      conversation_id: "conv-1",
      status,
      buffer_window_id: null,
    };
  }

  it("cancel → cancelled releases the guard", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("processing"));
    await cancel("ex-1", "stuck", "staff-1");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "cancelled");
  });

  it("unlock of a processing execution → error releases the guard", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("processing"));
    await unlock("ex-1", "stuck", "staff-1");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "error");
  });

  it("override-human releases the guard: the owner ('user') is what keeps the AI quiet", async () => {
    mocks.findExecutionForAction.mockResolvedValue(row("processing"));
    await overrideHuman("ex-1", "human takes over", "staff-1");
    expect(mocks.setConversationWaitingHuman).toHaveBeenCalledWith("conv-1");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "cancelled");
  });
});
