/**
 * Staff actions that make the AI run (replay, dead-letter replay, override
 * to the AI, return a conversation to the AI) are refused with 409
 * ORGANIZATION_NOT_ACTIVE while the organization is suspended or disabled,
 * before anything changes and with nothing recorded. The other actions
 * (cancel, override to a person, unlock) stay available.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "01890000-0000-7000-8000-000000000001";

const mocks = vi.hoisted(() => ({
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
  findExecutionForAction: vi.fn(),
  readAnswerSending: vi.fn<() => Promise<"none" | "unconfirmed" | "sent">>(async () => "none"),
  findConversationForAction: vi.fn(),
  guardedSetStatus: vi.fn(async () => true),
  setStatusFrom: vi.fn(async () => true),
  statusChanged: vi.fn(async () => undefined),
  prepareRedispatch: vi.fn(async () => ({ executionId: "new-exec" })),
  insertRedispatch: vi.fn(async () => ({ execution_id: "new-exec" })),
  insertManualActionAndAudit: vi.fn(async () => undefined),
  setConversationOwnerAi: vi.fn(async () => undefined),
  enqueueDispatch: vi.fn(async () => undefined),
  returnConversationToAi: vi.fn(async () => true),
  setConversationWaitingHuman: vi.fn(async () => undefined),
  clearPipelineLease: vi.fn(async () => undefined),
  writeManualActionAndAudit: vi.fn(async () => undefined),
  writeConversationActionAndAudit: vi.fn(async () => undefined),
  releaseGuardAndPromote: vi.fn(async () => true),
}));

vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));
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
  clearPipelineLease: mocks.clearPipelineLease,
  findConversationForAction: mocks.findConversationForAction,
  findExecutionForAction: mocks.findExecutionForAction,
  guardedSetStatus: mocks.guardedSetStatus,
  findReplacement: async () => null,
  underReplacementLock: async (_id: string, work: (tx: unknown) => Promise<unknown>) => work({}),
  prepareRedispatch: mocks.prepareRedispatch,
  insertRedispatch: mocks.insertRedispatch,
  insertManualActionAndAudit: mocks.insertManualActionAndAudit,
  publishManualAction: vi.fn(async () => undefined),
  setConversationOwnerAi: mocks.setConversationOwnerAi,
  setStatusFrom: mocks.setStatusFrom,
  statusChanged: mocks.statusChanged,
  returnConversationToAi: mocks.returnConversationToAi,
  setConversationWaitingHuman: mocks.setConversationWaitingHuman,
  writeConversationActionAndAudit: mocks.writeConversationActionAndAudit,
  writeManualActionAndAudit: mocks.writeManualActionAndAudit,
}));

import {
  cancel,
  deadLetterReplay,
  overrideAi,
  overrideHuman,
  replay,
  returnToAi,
  unlock,
} from "@/modules/staff-ops/actions.service.js";

function row(status: string) {
  return {
    id: "ex-1",
    organization_id: ORG,
    conversation_id: "conv-1",
    status,
    buffer_window_id: null,
    channel_connection_id: null,
    conversation_key: null,
    original_execution_id: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOrganizationStatus.mockResolvedValue("active");
  mocks.findConversationForAction.mockResolvedValue({
    id: "conv-1",
    organization_id: ORG,
    current_owner_type: "queue",
  });
});

const AI_ACTIONS: Array<[string, () => Promise<unknown>, string]> = [
  ["replay", () => replay("ex-1", "try again", "staff-1"), "error"],
  ["dead-letter replay", () => deadLetterReplay("ex-1", "try again", "staff-1"), "dead_letter"],
  ["override to the AI", () => overrideAi("ex-1", "try again", "staff-1"), "waiting_approval"],
  ["return to the AI", () => returnToAi("conv-1", "back to the AI", "staff-1"), "error"],
];

describe("staff actions that make the AI run — the organization's status", () => {
  it.each(
    AI_ACTIONS.flatMap(([name, run, status]) => [
      [name, "suspended", run, status] as const,
      [name, "disabled", run, status] as const,
    ]),
  )(
    "%s, organization %s: 409 ORGANIZATION_NOT_ACTIVE and nothing changes",
    async (_name, organizationStatus, run, executionStatus) => {
      mocks.findExecutionForAction.mockResolvedValue(row(executionStatus));
      mocks.getOrganizationStatus.mockResolvedValue(organizationStatus);

      await expect(run()).rejects.toMatchObject({
        code: "ORGANIZATION_NOT_ACTIVE",
        httpStatus: 409,
        details: { organization_id: ORG, status: organizationStatus },
      });

      expect(mocks.getOrganizationStatus).toHaveBeenCalledWith(ORG);
      expect(mocks.guardedSetStatus).not.toHaveBeenCalled();
      expect(mocks.setStatusFrom).not.toHaveBeenCalled();
      expect(mocks.insertRedispatch).not.toHaveBeenCalled();
      expect(mocks.insertManualActionAndAudit).not.toHaveBeenCalled();
      expect(mocks.enqueueDispatch).not.toHaveBeenCalled();
      expect(mocks.returnConversationToAi).not.toHaveBeenCalled();
      expect(mocks.writeManualActionAndAudit).not.toHaveBeenCalled();
      expect(mocks.writeConversationActionAndAudit).not.toHaveBeenCalled();
    },
  );

  it.each(AI_ACTIONS)("%s goes ahead for an active organization", async (_name, run, status) => {
    mocks.findExecutionForAction.mockResolvedValue(row(status));

    await expect(run()).resolves.toMatchObject({ ok: true });
  });

  it("the actions that do not make the AI run stay available for a suspended organization", async () => {
    mocks.getOrganizationStatus.mockResolvedValue("suspended");

    mocks.findExecutionForAction.mockResolvedValue(row("processing"));
    await expect(cancel("ex-1", "stop", "staff-1")).resolves.toEqual({ ok: true });
    await expect(overrideHuman("ex-1", "a person", "staff-1")).resolves.toEqual({ ok: true });
    await expect(unlock("ex-1", "stuck", "staff-1")).resolves.toEqual({ ok: true });
    expect(mocks.getOrganizationStatus).not.toHaveBeenCalled();
  });
});
