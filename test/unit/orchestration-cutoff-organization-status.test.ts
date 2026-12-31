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
  dispatchExecution: vi.fn(async () => ({ execution_id: "exec-new" })),
  getPromotableWindow: vi.fn(),
  getConversationOwner: vi.fn(async (): Promise<string | null> => "ai"),
  claimPipelineForCutoff: vi.fn(),
  closeBufferWindow: vi.fn(async () => undefined),
  fillPipelineActiveExecution: vi.fn(async () => undefined),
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
  dispatchExecution: mocks.dispatchExecution,
}));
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
  fillPipelineActiveExecution: mocks.fillPipelineActiveExecution,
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
      expect(mocks.dispatchExecution).not.toHaveBeenCalled();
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
    expect(mocks.dispatchExecution).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).toHaveBeenCalledWith(
      expect.objectContaining({ status: "skipped_organization" }),
    );
  });

  it("an active organization is dispatched as always", async () => {
    await runCutoff();

    expect(mocks.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(mocks.dispatchExecution).toHaveBeenCalledTimes(1);
    expect(mocks.closeBufferWindow).toHaveBeenCalledWith({
      bufferWindowId: WINDOW,
      executionId: "exec-new",
      status: "dispatching",
    });
  });

  it("a window already closed reads nothing (debounce)", async () => {
    mocks.getPromotableWindow.mockResolvedValue(null);

    await runCutoff();

    expect(mocks.getOrganizationStatus).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).not.toHaveBeenCalled();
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
    expect(mocks.dispatchExecution).not.toHaveBeenCalled();
    expect(mocks.closeBufferWindow).toHaveBeenCalledWith({
      bufferWindowId: WINDOW,
      executionId: null,
      status: "skipped_returned",
    });
  });
});
