/**
 * The cutoff reads the organization's status before anything is dispatched.
 * A suspended or disabled organization gets no AI reply: the conversation
 * goes to the human queue (only while the AI owns it) and the window is
 * closed without an execution, as `skipped_organization`. An active one is
 * dispatched as always. No database: every collaborator is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "01890000-0000-7000-8000-000000000001";
const WINDOW = "01890000-0000-7000-8000-0000000000f1";
const CONVERSATION = "01890000-0000-7000-8000-0000000000c1";

const mocks = vi.hoisted(() => ({
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
  handoffAiConversationToQueue: vi.fn(async () => true),
  prepareDispatch: vi.fn(() => ({ executionId: "exec-new" })),
  dispatchWindow: vi.fn(async () => ({ execution_id: "exec-new" })),
  enqueueDispatch: vi.fn(async () => undefined),
  getPromotableWindow: vi.fn(),
  getConversationOwner: vi.fn(async (): Promise<string | null> => "ai"),
  claimPipelineForCutoff: vi.fn(),
  closeBufferWindow: vi.fn(async () => undefined),
  releasePipelineClaim: vi.fn(async () => undefined),
  buildDispatchMessages: vi.fn(async () => []),
  nothingNewSinceReturn: vi.fn(async () => false),
  getOrgContext: vi.fn(async () => ({ timezone: "America/Sao_Paulo", locale: "pt-BR" })),
}));

vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));
vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  handoffAiConversationToQueue: mocks.handoffAiConversationToQueue,
}));
vi.mock("@/integration/harness-dispatcher.js", () => ({
  prepareDispatch: mocks.prepareDispatch,
  enqueueDispatch: mocks.enqueueDispatch,
}));
vi.mock("@/modules/orchestration/intake.repository.js", () => ({
  dispatchWindow: mocks.dispatchWindow,
}));
vi.mock("@/shared/logger.js", () => ({ logger: () => ({ error: vi.fn() }) }));
vi.mock("@/modules/realtime/publish.js", () => ({ publishExecutionUpdated: vi.fn() }));
vi.mock("@/modules/autonomy/resolver.js", () => ({
  resolveExecutionMode: vi.fn(async () => "autonomous_supervised"),
}));
vi.mock("@/modules/orchestration/agent-profiles.js", () => ({
  AgentProfilesError: class AgentProfilesError extends Error {},
  getAgentDispatchConfig: vi.fn(async () => ({ system_prompt: "p" })),
}));
vi.mock("@/modules/orchestration/repository.js", () => ({
  buildDispatchMessages: mocks.buildDispatchMessages,
  claimPipelineForCutoff: mocks.claimPipelineForCutoff,
  closeBufferWindow: mocks.closeBufferWindow,
  EmptyDispatchMessagesError: class EmptyDispatchMessagesError extends Error {},
  getConversationOwner: mocks.getConversationOwner,
  getOrgContext: mocks.getOrgContext,
  getPromotableWindow: mocks.getPromotableWindow,
  nothingNewSinceReturn: mocks.nothingNewSinceReturn,
  releasePipelineClaim: mocks.releasePipelineClaim,
}));

import { handleCutoff } from "@/modules/orchestration/cutoff.js";

function runCutoff(): Promise<void> {
  return handleCutoff({
    data: { buffer_window_id: WINDOW, conversation_id: CONVERSATION },
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPromotableWindow.mockResolvedValue({
    conversationId: CONVERSATION,
    conversationKey: "channel:wa:acc:5511000000000",
    organizationId: ORG,
  });
  mocks.claimPipelineForCutoff.mockResolvedValue({
    claimed: true,
    organizationId: ORG,
    channelConnectionId: null,
  });
  mocks.getOrganizationStatus.mockResolvedValue("active");
  mocks.getConversationOwner.mockResolvedValue("ai");
  mocks.nothingNewSinceReturn.mockResolvedValue(false);
});

describe("cutoff — the organization's status", () => {
  it.each(["suspended", "disabled"])(
    "a %s organization: no dispatch, conversation to the queue, window skipped_organization",
    async (status) => {
      mocks.getOrganizationStatus.mockResolvedValue(status);

      await runCutoff();

      expect(mocks.getOrganizationStatus).toHaveBeenCalledWith(ORG);
      expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
      expect(mocks.claimPipelineForCutoff).not.toHaveBeenCalled();
      expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledWith({
        organizationId: ORG,
        conversationId: CONVERSATION,
        executionId: null,
        action: "conversation.handoff_organization_suspended",
        reason: `organization_${status}`,
      });
      expect(mocks.closeBufferWindow).toHaveBeenCalledWith({
        bufferWindowId: WINDOW,
        executionId: null,
        status: "skipped_organization",
      });
    },
  );

  it("a conversation a person already owns is left with that person (the handoff is conditional)", async () => {
    mocks.getOrganizationStatus.mockResolvedValue("suspended");
    mocks.getConversationOwner.mockResolvedValue("user");
    mocks.handoffAiConversationToQueue.mockResolvedValue(false);

    await runCutoff();

    // Only the conditional handoff is used: it changes nothing unless the AI owns it.
    expect(mocks.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).toHaveBeenCalledWith(
      expect.objectContaining({ status: "skipped_organization" }),
    );
  });

  it("an active organization is dispatched as always", async () => {
    await runCutoff();

    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(mocks.dispatchWindow).toHaveBeenCalledExactlyOnceWith(
      { executionId: "exec-new" },
      expect.objectContaining({ bufferWindowId: WINDOW, leaseOwner: `cutoff:${WINDOW}` }),
    );
    expect(mocks.enqueueDispatch).toHaveBeenCalledExactlyOnceWith({ execution_id: "exec-new" });
  });

  it("a window already closed reads nothing (debounce)", async () => {
    mocks.getPromotableWindow.mockResolvedValue(null);

    await runCutoff();

    expect(mocks.getOrganizationStatus).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).not.toHaveBeenCalled();
  });
});

describe("cutoff — a dispatch that did not happen", () => {
  it("fails for a moment: the claim is let go, the window stays open and the job runs again", async () => {
    mocks.buildDispatchMessages.mockRejectedValueOnce(new Error("synthetic: database away"));

    await expect(runCutoff()).rejects.toThrow("synthetic: database away");

    expect(mocks.releasePipelineClaim).toHaveBeenCalledExactlyOnceWith(
      CONVERSATION,
      `cutoff:${WINDOW}`,
    );
    expect(mocks.closeBufferWindow).not.toHaveBeenCalled();
    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
  });

  it("the first failure is the one told, when letting go fails too", async () => {
    mocks.buildDispatchMessages.mockRejectedValueOnce(new Error("synthetic: first"));
    mocks.releasePipelineClaim.mockRejectedValueOnce(new Error("synthetic: second"));
    await expect(runCutoff()).rejects.toThrow("synthetic: first");
  });

  it("overtaken by another claimant: nothing is queued and nothing is let go", async () => {
    mocks.dispatchWindow.mockResolvedValueOnce(null as never);

    await runCutoff();

    expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
    expect(mocks.releasePipelineClaim).not.toHaveBeenCalled();
  });
});

describe("cutoff — a conversation a person gave back", () => {
  it("dispatches nothing for messages that person had seen, and closes their window", async () => {
    mocks.nothingNewSinceReturn.mockResolvedValue(true);

    await runCutoff();

    expect(mocks.nothingNewSinceReturn).toHaveBeenCalledWith(
      CONVERSATION,
      "channel:wa:acc:5511000000000",
    );
    expect(mocks.claimPipelineForCutoff).not.toHaveBeenCalled();
    expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).toHaveBeenCalledWith({
      bufferWindowId: WINDOW,
      executionId: null,
      status: "skipped_returned",
    });
  });
});
