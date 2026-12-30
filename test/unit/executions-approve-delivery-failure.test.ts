/**
 * Unit test: a failed delivery of an answer the AI sends by itself makes the
 * execution `error` (PRD §8.1), in resolveComplete (complete-service.ts,
 * autonomous_supervised reply): when deliverToChannel answers `failed_*`,
 * finalStatus is 'error', never 'done', and the conversation goes to the
 * human queue (only while the AI still owns it) with reason
 * `delivery_failed`, or `delivery_unconfirmed` when the customer may have the
 * message all the same. Skips (empty text, no recipient, no tenant) are audited
 * in the seam itself and keep `done` there.
 *
 * The same failure of an answer a person approves is decided by the
 * approvals' own rules, which differ on purpose (a gateway that does not
 * confirm leaves the answer waiting, and a delivery that sent nothing is
 * never an answer that was sent): test/unit/approvals-decide.test.ts.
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
  findExecutionContext: vi.fn(
    async (): Promise<{ conversation_id: string; conversation_owner?: string }> => ({
      conversation_id: "conv-1",
    }),
  ),
  handoffAiConversationToQueue: vi.fn(async () => true),
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
  recordTry: vi.fn(async () => true),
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
vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  findExecutionContext: mocks.findExecutionContext,
  handoffAiConversationToQueue: mocks.handoffAiConversationToQueue,
}));
vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));

import { CompletionLostError, resolveComplete } from "@/modules/executions/complete-service.js";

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
  send_unconfirmed: true,
};
/** Every try was held back by the gateway itself: nothing left. */
const HELD_BACK: DeliveryResult = {
  status: "failed_retryable_exhausted",
  channel: "whatsapp",
  error_code: "RATE_LIMITED",
  last_error_message: "429",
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
  mocks.findExecutionContext.mockResolvedValue({ conversation_id: "conv-1" });
  mocks.handoffAiConversationToQueue.mockResolvedValue(true);
  mocks.recordTry.mockResolvedValue(true);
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
      recordTry: mocks.recordTry,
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
      recordTry: mocks.recordTry,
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
      recordTry: mocks.recordTry,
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
      recordTry: mocks.recordTry,
    });

    expect(outcome.finalStatus).toBe("error");
    expect(outcome.releaseConversationGuard).toBe(true);
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith({
      organizationId: "org-1",
      conversationId: "conv-1",
      executionId: "ex-1",
      action: "conversation.handoff_execution_failed",
      reason: "empty_response",
    });
  });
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
      recordTry: mocks.recordTry,
    });
  }

  it.each([
    ["the channel refused it", REJECTED, "delivery_failed"],
    ["the gateway held every try back", HELD_BACK, "delivery_failed"],
    ["nobody knows whether it arrived", EXHAUSTED, "delivery_unconfirmed"],
    [
      "refused, after a try that may have arrived",
      { ...REJECTED, send_unconfirmed: true } as DeliveryResult,
      "delivery_unconfirmed",
    ],
  ])(
    "%s → 'error', handed over with that reason, recorded in the result",
    async (_name, delivery, reason) => {
      mocks.deliverToChannel.mockResolvedValueOnce(delivery);

      const outcome = await complete();

      expect(outcome.finalStatus).toBe("error");
      expect(outcome.suggestionType).toBe("reply");
      expect(outcome.releaseConversationGuard).toBe(true);
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith({
        ...DELIVERY_FAILED_HANDOFF,
        reason,
      });
      expect(outcome.resultPayloadExtra).toEqual({
        suggestion_type: "reply",
        proposal_execution: { status: "executed", results: [] },
        delivery,
        escalated: "execution_failed",
        failure_reason: reason,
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
      recordTry: mocks.recordTry,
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

  it("an active organization's answer is sent as before", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(SENT);

    const outcome = await complete();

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
      recordTry: mocks.recordTry,
    });

    expect(outcome.finalStatus).toBe("waiting_approval");
    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
  });
});

describe("an answer the AI finished by itself, by who has the conversation then", () => {
  const finish = () =>
    resolveComplete({
      organizationId: "org-1",
      executionId: "ex-1",
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: "hello",
      proposals: [],
      recordTry: mocks.recordTry,
    });

  it.each(["user", "queue"])(
    "the team has it (%s): nothing runs, nothing is sent",
    async (owner) => {
      mocks.findExecutionContext.mockResolvedValue({
        conversation_id: "conv-1",
        conversation_owner: owner,
      });
      const outcome = await finish();
      expect(mocks.deliverToChannel).not.toHaveBeenCalled();
      // It stays with whoever has it, and the conversation is freed.
      expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        finalStatus: "error",
        releaseConversationGuard: true,
        resultPayloadExtra: {
          escalated: "skipped_owner",
          failure_reason: "conversation_with_people",
        },
      });
    },
  );

  it("the AI has it: sent as always", async () => {
    mocks.findExecutionContext.mockResolvedValue({
      conversation_id: "conv-1",
      conversation_owner: "ai",
    });
    mocks.deliverToChannel.mockResolvedValueOnce({
      status: "sent",
      channel: "whatsapp",
      message_id: "m-1",
      provider_message_id: "wamid.1",
      attempt_count: 1,
    });
    expect((await finish()).finalStatus).toBe("done");
  });

  it("the try is recorded before anything runs or is sent", async () => {
    mocks.deliverToChannel.mockResolvedValueOnce(SENT);
    await finish();
    expect(
      firstCallOrder({
        deliverToChannel: mocks.deliverToChannel,
        executeProposals: mocks.executeProposals,
        recordTry: mocks.recordTry,
      }),
    ).toEqual(["recordTry", "executeProposals", "deliverToChannel"]);
  });

  it("a try that may not be recorded stops it: nothing runs, is sent or changes hands", async () => {
    mocks.recordTry.mockResolvedValueOnce(false);
    await expect(finish()).rejects.toBeInstanceOf(CompletionLostError);
    expect(mocks.executeProposals).not.toHaveBeenCalled();
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
  });
});
