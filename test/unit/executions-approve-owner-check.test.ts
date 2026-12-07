import { beforeEach, describe, expect, it, vi } from "vitest";

// vitest 4.x: mocks referenced inside a vi.mock factory must come from vi.hoisted.
const mocks = vi.hoisted(() => ({
  executeProposals: vi.fn(async () => ({ status: "executed", results: [] })),
  deliverToChannel: vi.fn(async () => ({ status: "skipped_empty_text" })),
  findApprovable: vi.fn(),
  insertApprovalAudit: vi.fn(async () => undefined),
  listPendingApprovals: vi.fn(),
  transitionApproved: vi.fn(async () => true),
  transitionError: vi.fn(async () => true),
  transitionRejected: vi.fn(async () => true),
  releaseGuardAndPromote: vi.fn(async () => true),
}));
vi.mock("@/modules/executions/seams.js", async () => {
  // Keep the real isDeliveryFailure helper.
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
  listPendingApprovals: mocks.listPendingApprovals,
  transitionApproved: mocks.transitionApproved,
  transitionError: mocks.transitionError,
  transitionRejected: mocks.transitionRejected,
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));

import { approve, edit, reject } from "@/modules/executions/service.js";
import type * as executionsSeamsTypes from "@/modules/executions/seams.js";

/** The row findApprovable returns for an execution that waits for approval. */
function pendingRow(owner: string | undefined, status = "waiting_approval") {
  return {
    id: "ex-1",
    organization_id: "org-1",
    conversation_id: "conv-1",
    status,
    result_payload: {
      response_text: "the AI answer",
      proposals: [{ action: "create-refund", params: { charge_id: "c" }, idempotency_key: "k" }],
    },
    ...(owner === undefined ? {} : { current_owner_type: owner }),
  };
}

function expectNothingHappened() {
  expect(mocks.executeProposals).not.toHaveBeenCalled();
  expect(mocks.deliverToChannel).not.toHaveBeenCalled();
  expect(mocks.transitionApproved).not.toHaveBeenCalled();
  expect(mocks.transitionError).not.toHaveBeenCalled();
  expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
  expect(mocks.insertApprovalAudit).not.toHaveBeenCalled();
}

const ownerConflict = {
  code: "CONFLICT",
  httpStatus: 409,
  message: "Conversation is no longer owned by the AI",
  details: { execution_id: "ex-1", conversation_id: "conv-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("approve and edit only while the AI owns the conversation", () => {
  it.each(["user", "queue"])(
    "approve is refused with 409 when the owner is %s, and nothing runs",
    async (owner) => {
      mocks.findApprovable.mockResolvedValue(pendingRow(owner));

      await expect(approve("org-1", "ex-1", "clerk_approver")).rejects.toMatchObject(ownerConflict);

      expectNothingHappened();
    },
  );

  it.each(["user", "queue"])(
    "edit is refused with 409 when the owner is %s, and nothing runs",
    async (owner) => {
      mocks.findApprovable.mockResolvedValue(pendingRow(owner));

      await expect(
        edit("org-1", "ex-1", { response_text: "edited answer" }, "clerk_approver"),
      ).rejects.toMatchObject(ownerConflict);

      expectNothingHappened();
    },
  );

  it("approve goes through when the AI owns the conversation", async () => {
    mocks.findApprovable.mockResolvedValue(pendingRow("ai"));

    await expect(approve("org-1", "ex-1", "clerk_approver")).resolves.toEqual({
      id: "ex-1",
      status: "done",
    });

    expect(mocks.executeProposals).toHaveBeenCalledTimes(1);
    expect(mocks.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(mocks.transitionApproved).toHaveBeenCalledTimes(1);
  });

  it("a row without the owner column is treated as owned by the AI", async () => {
    mocks.findApprovable.mockResolvedValue(pendingRow(undefined));

    await expect(approve("org-1", "ex-1", "clerk_approver")).resolves.toEqual({
      id: "ex-1",
      status: "done",
    });
  });

  it("an execution that no longer waits for approval keeps its own 409", async () => {
    mocks.findApprovable.mockResolvedValue(pendingRow("user", "done"));

    await expect(approve("org-1", "ex-1", "clerk_approver")).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Execution is not awaiting approval",
    });

    expectNothingHappened();
  });
});

describe("reject does not depend on the conversation owner", () => {
  it.each(["user", "queue"])("reject still works when the owner is %s", async (owner) => {
    mocks.findApprovable.mockResolvedValue(pendingRow(owner));

    await expect(
      reject("org-1", "ex-1", { rejection_reason_code: "not_needed" }, "clerk_approver"),
    ).resolves.toEqual({ id: "ex-1", status: "rejected" });

    expect(mocks.transitionRejected).toHaveBeenCalledWith("org-1", "ex-1");
    expect(mocks.executeProposals).not.toHaveBeenCalled();
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
  });
});
