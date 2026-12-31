/**
 * Unit test: PRD §8.1 delivery failure → execution.status='error'.
 *
 * Cobre os 2 caminhos do achado `complete-ignores-delivery-failure-status-done`:
 *
 *   1. approve / edit (service.ts runApproval): quando deliverToChannel retorna
 *      `failed_rejected` / `failed_retryable_exhausted`, transitionError é chamado
 *      (NÃO transitionApproved); retorno = `{ status: 'error' }`; audit registra
 *      final_status='error' + delivery_status.
 *
 *   2. resolveComplete (complete-service.ts autonomous_supervised reply): quando
 *      deliverToChannel retorna `failed_*`, finalStatus = 'error' (NÃO 'done').
 *
 * Skips (texto vazio / recipient ausente / tenant ausente) NÃO degradam para error
 * — auditados no próprio seam como `metaapi.send.skipped` e mantêm `done`.
 *
 * A delivery failure is an execution failure: on both paths the conversation
 * goes to the human queue (only while the AI still owns it) with reason
 * `delivery_failed`, before the execution guard is released. Skips are not
 * failures and leave the conversation with the AI.
 *
 * Mock pattern espelha test/unit/executions-approve-threading.test.ts (vi.hoisted).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliveryResult } from "@/modules/executions/seams.js";
import type * as executionsSeamsTypes from "@/modules/executions/seams.js";

// NOTE vitest 4.x: use vi.hoisted para os mocks referenciados no factory de vi.mock.
// `deliverToChannel` é tipado explicitamente para DeliveryResult: sem isso, TS
// infere `{ status: string }` a partir do default e rejeita os campos `channel`,
// `error_code`, etc. nas variantes `failed_*` e `sent` dos `mockResolvedValueOnce`.
const mocks = vi.hoisted(() => ({
  executeProposals: vi.fn(async () => ({ status: "executed", results: [] })),
  deliverToChannel: vi.fn<() => Promise<DeliveryResult>>(async () => ({
    status: "skipped_empty_text",
  })),
  findApprovable: vi.fn(),
  insertApprovalAudit: vi.fn(async () => undefined),
  listPendingApprovals: vi.fn(),
  transitionApproved: vi.fn(async () => true),
  transitionError: vi.fn(async () => true),
  transitionRejected: vi.fn(),
  findExecutionContext: vi.fn(async () => ({ conversation_id: "conv-1" })),
  handoffConversationToQueue: vi.fn(async () => undefined),
  handoffAiConversationToQueue: vi.fn(async () => true),
  publishRealtime: vi.fn(async () => undefined),
  releaseGuardAndPromote: vi.fn(async () => true),
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
}));
vi.mock("@/modules/executions/seams.js", async () => {
  // Preserve isDeliveryFailure helper (regra centralizada) — única função que NÃO mockamos.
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
vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  findExecutionContext: mocks.findExecutionContext,
  handoffConversationToQueue: mocks.handoffConversationToQueue,
  handoffAiConversationToQueue: mocks.handoffAiConversationToQueue,
}));
vi.mock("@/modules/realtime/publish.js", () => ({
  publishRealtime: mocks.publishRealtime,
}));
// The service logs a handoff that fails; the real logger reads the env.
vi.mock("@/shared/logger.js", () => ({
  logger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));
vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));

import { approve, edit } from "@/modules/executions/service.js";
import { resolveComplete } from "@/modules/executions/complete-service.js";

const REJECTED: DeliveryResult = {
  status: "failed_rejected",
  channel: "whatsapp",
  error_code: "META_REJECTED",
  error_message: "recipient blocked",
};
const EXHAUSTED: DeliveryResult = {
  status: "failed_retryable_exhausted",
  channel: "whatsapp",
  error_code: "META_UNAVAILABLE",
  last_error_message: "503 upstream",
  attempt_count: 4,
};
const SENT: DeliveryResult = {
  status: "sent",
  channel: "whatsapp",
  message_id: "msg-1",
  provider_message_id: "wamid.1",
  attempt_count: 1,
};
const SKIPS: DeliveryResult[] = [
  { status: "skipped_empty_text" },
  { status: "skipped_missing_recipient" },
  { status: "skipped_missing_tenant", organization_id: "org-1" },
];

const DELIVERY_FAILED_HANDOFF = {
  organizationId: "org-1",
  conversationId: "conv-1",
  executionId: "ex-1",
  action: "conversation.handoff_execution_failed",
  reason: "delivery_failed",
};

/** Names of the given mocks, in the order each one was first called. */
function firstCallOrder(
  named: Record<string, { mock: { invocationCallOrder: number[] } }>,
): string[] {
  return Object.entries(named)
    .filter(([, m]) => m.mock.invocationCallOrder.length > 0)
    .sort(([, a], [, b]) => a.mock.invocationCallOrder[0]! - b.mock.invocationCallOrder[0]!)
    .map(([name]) => name);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOrganizationStatus.mockResolvedValue("active");
  mocks.findApprovable.mockResolvedValue({
    status: "waiting_approval",
    conversation_id: "conv-1",
    result_payload: {
      response_text: "ok",
      proposals: [],
    },
  });
  mocks.transitionApproved.mockResolvedValue(true);
  mocks.transitionError.mockResolvedValue(true);
  mocks.findExecutionContext.mockResolvedValue({ conversation_id: "conv-1" });
  mocks.handoffAiConversationToQueue.mockResolvedValue(true);
});

describe("PRD §8.1 — approve/edit honra delivery failure → status='error'", () => {
  it("approve com delivery.failed_rejected → transitionError (não transitionApproved), retorna status='error'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "recipient blocked",
    });

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.transitionError).toHaveBeenCalledTimes(1);
    expect(mocks.transitionApproved).not.toHaveBeenCalled();
    // O delivery payload completo é persistido para forensic (error_code + channel).
    expect(mocks.transitionError).toHaveBeenCalledWith(
      "org-1",
      "ex-1",
      expect.objectContaining({
        delivery: expect.objectContaining({
          status: "failed_rejected",
          error_code: "META_REJECTED",
        }),
      }),
    );
    // Audit registra final_status='error' + delivery_status p/ forensic.
    expect(mocks.insertApprovalAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "execution.approved",
        afterJson: expect.objectContaining({
          final_status: "error",
          delivery_status: "failed_rejected",
        }),
      }),
    );
  });

  it("approve com delivery.failed_retryable_exhausted → transitionError, status='error'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_retryable_exhausted",
      channel: "whatsapp",
      error_code: "META_UNAVAILABLE",
      last_error_message: "503 upstream",
      attempt_count: 4,
    });

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.transitionError).toHaveBeenCalledTimes(1);
    expect(mocks.transitionApproved).not.toHaveBeenCalled();
  });

  it("edit com delivery.failed_rejected → transitionError, status='error'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "blocked",
    });

    const result = await edit("org-1", "ex-1", { response_text: "edited text" }, "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.transitionError).toHaveBeenCalledTimes(1);
    expect(mocks.insertApprovalAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "execution.edited",
        afterJson: expect.objectContaining({
          final_status: "error",
          edited: true,
        }),
      }),
    );
  });

  it("approve com delivery.sent → transitionApproved (caminho feliz preservado)", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg-1",
      provider_message_id: "wamid.1",
      attempt_count: 1,
    });

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "done" });
    expect(mocks.transitionApproved).toHaveBeenCalledTimes(1);
    expect(mocks.transitionError).not.toHaveBeenCalled();
  });

  it("approve com delivery.skipped_empty_text → mantém 'done' (skip é no-op intencional)", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({ status: "skipped_empty_text" });

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "done" });
    expect(mocks.transitionApproved).toHaveBeenCalledTimes(1);
    expect(mocks.transitionError).not.toHaveBeenCalled();
  });

  it("approve com delivery.skipped_missing_recipient → mantém 'done'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({ status: "skipped_missing_recipient" });

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "done" });
    expect(mocks.transitionApproved).toHaveBeenCalledTimes(1);
    expect(mocks.transitionError).not.toHaveBeenCalled();
  });
});

describe("PRD §8.1 — resolveComplete (autonomous_supervised reply) honra delivery failure", () => {
  it("autonomous_supervised + reply + delivery.failed_rejected → finalStatus='error'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "recipient blocked",
    });

    const outcome = await resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });

    expect(outcome.finalStatus).toBe("error");
    expect(outcome.suggestionType).toBe("reply");
    // delivery payload preservado em resultPayloadExtra p/ forensic.
    expect(outcome.resultPayloadExtra).toMatchObject({
      delivery: expect.objectContaining({
        status: "failed_rejected",
        error_code: "META_REJECTED",
      }),
    });
  });

  it("autonomous_supervised + reply + delivery.failed_retryable_exhausted → finalStatus='error'", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "failed_retryable_exhausted",
      channel: "whatsapp",
      error_code: "META_UNAVAILABLE",
      last_error_message: "503",
      attempt_count: 4,
    });

    const outcome = await resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });

    expect(outcome.finalStatus).toBe("error");
  });

  it("autonomous_supervised + reply + delivery.sent → finalStatus='done' (caminho feliz preservado)", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg-1",
      provider_message_id: "wamid.1",
      attempt_count: 1,
    });

    const outcome = await resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });

    expect(outcome.finalStatus).toBe("done");
  });

  it("autonomous_supervised + empty text and no proposals → 'error', handed to the queue, nothing delivered", async () => {
    const outcome = await resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "",
      proposals: [],
    });

    expect(outcome.finalStatus).toBe("error");
    expect(outcome.releaseConversationGuard).toBe(true);
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
    expect(mocks.handoffConversationToQueue).toHaveBeenCalledWith({
      organizationId: "org-1",
      conversationId: "conv-1",
      executionId: "ex-1",
      action: "conversation.handoff_execution_failed",
      reason: "empty_response",
    });
  });
});

describe("a delivery failure on approve/edit hands the conversation to the queue", () => {
  it.each([REJECTED, EXHAUSTED])("approve with delivery $status → handoff", async (delivery) => {
    mocks.deliverToChannel.mockResolvedValueOnce(delivery);

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith(DELIVERY_FAILED_HANDOFF);
  });

  it("edit with a delivery failure → handoff", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);

    const result = await edit("org-1", "ex-1", { response_text: "edited text" }, "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith(DELIVERY_FAILED_HANDOFF);
  });

  it("hands off after the error transition won and before the guard is released", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);

    await approve("org-1", "ex-1", "clerk_approver");

    // Releasing the guard settles a pending open window by the conversation
    // owner: handed off first, that window is closed instead of dispatched.
    expect(
      firstCallOrder({
        transitionError: mocks.transitionError,
        handoff: mocks.handoffAiConversationToQueue,
        releaseGuard: mocks.releaseGuardAndPromote,
        approvalAudit: mocks.insertApprovalAudit,
      }),
    ).toEqual(["transitionError", "handoff", "releaseGuard", "approvalAudit"]);
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "error");
  });

  it("a lost error transition (409) hands nothing off and releases nothing", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);
    mocks.transitionError.mockResolvedValueOnce(false);

    await expect(approve("org-1", "ex-1", "clerk_approver")).rejects.toThrow();

    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
  });

  it("a handoff that fails does not keep the guard held", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);
    mocks.handoffAiConversationToQueue.mockRejectedValueOnce(new Error("db unavailable"));

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "error");
  });

  it("a conversation the AI no longer owns stays where it is; the execution still ends as error", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);
    mocks.handoffAiConversationToQueue.mockResolvedValueOnce(false);

    const result = await approve("org-1", "ex-1", "clerk_approver");

    expect(result).toEqual({ id: "ex-1", status: "error" });
    expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "error");
    expect(mocks.insertApprovalAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        afterJson: expect.objectContaining({
          final_status: "error",
          delivery_status: "failed_rejected",
        }),
      }),
    );
  });

  it.each([SENT, ...SKIPS])(
    "approve with delivery $status is not a failure: 'done', no handoff",
    async (delivery) => {
      mocks.deliverToChannel.mockResolvedValueOnce(delivery);

      const result = await approve("org-1", "ex-1", "clerk_approver");

      expect(result).toEqual({ id: "ex-1", status: "done" });
      expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
      expect(mocks.releaseGuardAndPromote).toHaveBeenCalledWith("ex-1", "done");
    },
  );
});

describe("a delivery failure in autonomous mode hands the conversation to the queue", () => {
  function complete() {
    return resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });
  }

  it.each([REJECTED, EXHAUSTED])(
    "delivery $status → 'error', handoff with reason delivery_failed, recorded in the result",
    async (delivery) => {
      mocks.deliverToChannel.mockResolvedValueOnce(delivery);

      const outcome = await complete();

      expect(outcome.finalStatus).toBe("error");
      expect(outcome.suggestionType).toBe("reply");
      expect(outcome.releaseConversationGuard).toBe(true);
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith(DELIVERY_FAILED_HANDOFF);
      // Only the handoff that respects the current owner is used here.
      expect(mocks.handoffConversationToQueue).not.toHaveBeenCalled();
      expect(outcome.resultPayloadExtra).toEqual({
        suggestion_type: "reply",
        proposal_execution: { status: "executed", results: [] },
        delivery,
        escalated: "execution_failed",
        failure_reason: "delivery_failed",
      });
    },
  );

  it("hands off inside resolveComplete, after the delivery attempt", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);

    await complete();

    // The route finalizes and releases the guard only after resolveComplete
    // returns, so the conversation is already in the queue by then.
    expect(
      firstCallOrder({
        deliver: mocks.deliverToChannel,
        handoff: mocks.handoffAiConversationToQueue,
      }),
    ).toEqual(["deliver", "handoff"]);
  });

  it("a conversation the AI no longer owns is not claimed as escalated", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(REJECTED);
    mocks.handoffAiConversationToQueue.mockResolvedValueOnce(false);

    const outcome = await complete();

    expect(outcome.finalStatus).toBe("error");
    expect(outcome.resultPayloadExtra).toMatchObject({
      delivery: REJECTED,
      escalated: "skipped_owner",
      failure_reason: "delivery_failed",
    });
  });

  it.each([SENT, ...SKIPS])(
    "delivery $status is not a failure: 'done', no handoff, no failure marker",
    async (delivery) => {
      mocks.deliverToChannel.mockResolvedValueOnce(delivery);

      const outcome = await complete();

      expect(outcome.finalStatus).toBe("done");
      expect(outcome.releaseConversationGuard).toBe(true);
      expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
      expect(mocks.handoffConversationToQueue).not.toHaveBeenCalled();
      expect(outcome.resultPayloadExtra).toEqual({
        suggestion_type: "reply",
        proposal_execution: { status: "executed", results: [] },
        delivery,
      });
    },
  );
});

describe("an answer of an organization that is not active is not sent", () => {
  function complete() {
    return resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });
  }

  it.each(["suspended", "disabled"])(
    "%s: nothing runs or is sent, conversation to the queue, execution 'error'",
    async (status) => {
      mocks.getOrganizationStatus.mockResolvedValueOnce(status);

      const outcome = await complete();

      expect(mocks.getOrganizationStatus).toHaveBeenCalledWith("org-1");
      expect(mocks.executeProposals).not.toHaveBeenCalled();
      expect(mocks.deliverToChannel).not.toHaveBeenCalled();
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith({
        organizationId: "org-1",
        conversationId: "conv-1",
        executionId: "ex-1",
        action: "conversation.handoff_organization_suspended",
        reason: `organization_${status}`,
      });
      expect(mocks.handoffConversationToQueue).not.toHaveBeenCalled();
      expect(outcome).toEqual({
        finalStatus: "error",
        suggestionType: "reply",
        resultPayloadExtra: {
          suggestion_type: "reply",
          escalated: "organization_not_active",
          failure_reason: "organization_not_active",
          organization_status: status,
        },
        releaseConversationGuard: true,
      });
    },
  );

  it("a conversation the AI no longer owns stays where it is and is not claimed as escalated", async () => {
    mocks.getOrganizationStatus.mockResolvedValueOnce("suspended");
    mocks.handoffAiConversationToQueue.mockResolvedValueOnce(false);

    const outcome = await complete();

    expect(outcome.finalStatus).toBe("error");
    expect(outcome.resultPayloadExtra).toMatchObject({
      escalated: "skipped_owner",
      failure_reason: "organization_not_active",
    });
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
  });

  it("suspended while the answer was being sent: to the queue, with what already ran", async () => {
    const delivery: DeliveryResult = {
      status: "skipped_organization_suspended",
      organization_id: "org-1",
      attempt_count: 1,
      last_error_code: "UNKNOWN",
    };
    mocks.deliverToChannel.mockResolvedValueOnce(delivery);

    const outcome = await complete();

    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith({
      organizationId: "org-1",
      conversationId: "conv-1",
      executionId: "ex-1",
      action: "conversation.handoff_organization_suspended",
      reason: "organization_suspended",
    });
    expect(outcome).toEqual({
      finalStatus: "error",
      suggestionType: "reply",
      resultPayloadExtra: {
        suggestion_type: "reply",
        proposal_execution: { status: "executed", results: [] },
        delivery,
        escalated: "organization_not_active",
        failure_reason: "organization_not_active",
        organization_status: "suspended",
      },
      releaseConversationGuard: true,
    });
  });

  it("an active organization's answer is sent as before, marked as the AI's", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(SENT);

    const outcome = await complete();

    expect(mocks.deliverToChannel).toHaveBeenCalledWith(expect.objectContaining({ aiReply: true }));

    expect(outcome.finalStatus).toBe("done");
    expect(mocks.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
  });

  it("an answer that waits for approval is not touched: a person decides", async () => {
    mocks.getOrganizationStatus.mockResolvedValue("suspended");

    const outcome = await resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "manual_assisted",
      strategy: "react",
      responseText: "hello",
      proposals: [],
    });

    expect(outcome.finalStatus).toBe("waiting_approval");
    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
  });
});
