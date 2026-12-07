import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  releaseGuardAndPromote: vi.fn(async () => true),
  expireStaleApprovals: vi.fn(),
  insertApprovalAudit: vi.fn(async () => undefined),
}));

vi.mock("@/config/env.js", () => ({
  env: () => ({ AI_SUGGESTION_TTL_HOURS: 24 }),
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));
vi.mock("@/modules/executions/repository.js", () => ({
  expireStaleApprovals: mocks.expireStaleApprovals,
  insertApprovalAudit: mocks.insertApprovalAudit,
}));

import { handleExpiryScan } from "@/modules/executions/expiry.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("approval expiry releases the guard", () => {
  it("releases the guard of every expired execution as 'expired'", async () => {
    mocks.expireStaleApprovals.mockResolvedValue([
      { id: "ex-1", organization_id: "org-1", conversation_id: "conv-1" },
      { id: "ex-2", organization_id: "org-1", conversation_id: "conv-2" },
    ]);

    await handleExpiryScan();

    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "expired");
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-2", "expired");
    expect(mocks.insertApprovalAudit).toHaveBeenCalledTimes(2);
  });

  it("does nothing when no approval expired", async () => {
    mocks.expireStaleApprovals.mockResolvedValue([]);
    await handleExpiryScan();
    expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
  });
});
