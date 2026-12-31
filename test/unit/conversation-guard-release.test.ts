/**
 * Conversation guard release on terminal outcomes reached by the Bevox staff
 * (the harness callbacks are covered against Postgres in
 * test/integration/harness-contract.test.ts, and a person's decision of an
 * answer, which releases the guard inside its own transaction, in
 * test/unit/approvals-decide.test.ts and
 * test/integration/approvals-decide.test.ts):
 *
 *   - staff ops: cancel → cancelled, unlock (processing) → error,
 *     override-human → cancelled.
 *
 * The guard is concurrency control only. What keeps the AI quiet after a
 * handoff is the conversation owner, so no terminal outcome keeps it held.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  releaseGuardAndPromote: vi.fn(async () => true),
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
vi.mock("@/modules/staff-ops/actions.repository.js", () => ({
  findExecutionForAction: mocks.findExecutionForAction,
  guardedSetStatus: mocks.guardedSetStatus,
  findReplacement: async () => null,
  underReplacementLock: async (_id: string, work: () => Promise<unknown>) => work(),
  clearPipelineLease: mocks.clearPipelineLease,
  setConversationWaitingHuman: mocks.setConversationWaitingHuman,
  redispatchExecution: mocks.redispatchExecution,
  writeManualActionAndAudit: mocks.writeManualActionAndAudit,
}));

import { cancel, overrideHuman, unlock } from "@/modules/staff-ops/actions.service.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guardedSetStatus.mockResolvedValue(true);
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
