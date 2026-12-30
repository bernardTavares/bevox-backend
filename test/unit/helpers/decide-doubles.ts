/**
 * Unit helper — stand-ins for everything deciding an answer talks to
 * (src/modules/approvals/decide.ts): its repository, the delivery, the
 * actions, the conversation's guard and the live events. No database.
 *
 * A test file mocks each module with the stand-in of the same name:
 *
 *   vi.mock("@/modules/approvals/decide.repository.js", async () =>
 *     (await import("./helpers/decide-doubles.js")).decideRepositoryDouble());
 *
 * and sets the scene through `scene` (the answer the lock finds) and the
 * `doubles` (what each collaborator answers). `resetDecideDoubles()` puts
 * everything back: an answer that waits, of a conversation the AI has, with
 * a text, a number and its channel connected, and a gateway that delivers.
 */
import { vi } from "vitest";

import type { DecisionCaller } from "@/modules/approvals/decide-policy.js";
import type {
  AnswerConversation,
  LockedAnswer,
  SendAttempt,
  SendEvidence,
} from "@/modules/approvals/decide.repository.js";
import type { DeliveryContext } from "@/modules/channels/metaapi/repository.js";
import type { DeliveryResult, ProposalExecutionResult } from "@/modules/executions/seams.js";

export const ORG = "org-1";
export const ANSWER_ID = "ex-1";
export const CONVERSATION = "conv-1";
export const MEMBERSHIP = "membership-1";
/** What stands for the transaction that holds the answer's lock. */
export const TX = { lock: "held" };

export const SENT: DeliveryResult = {
  status: "sent",
  channel: "whatsapp",
  message_id: "msg-1",
  provider_message_id: "wamid.1",
  attempt_count: 1,
};

/** An answer that waits, as its lock finds it. */
export function waitingAnswer(over: Partial<LockedAnswer> = {}): LockedAnswer {
  return {
    id: ANSWER_ID,
    organizationId: ORG,
    conversationId: CONVERSATION,
    status: "waiting_approval",
    resultPayload: { response_text: "ok", proposals: [] },
    completedAt: new Date(Date.now() - 60_000),
    expiredByClock: false,
    now: new Date(),
    ...over,
  };
}

/** A member of the business that decides, with the role given. */
export function callerOf(
  role: "professional_viewer" | "operator" | "admin" | "owner" = "operator",
  over: Partial<DecisionCaller> = {},
): DecisionCaller {
  const order = ["professional_viewer", "operator", "admin", "owner"];
  return {
    author: { kind: "user", userId: MEMBERSHIP },
    atLeast: (minimum) => order.indexOf(role) >= order.indexOf(minimum),
    hasModule: () => false,
    ...over,
  };
}

/** The conversation of the answer: the AI has it, and its channel is connected. */
export function conversationOf(over: Partial<AnswerConversation> = {}): AnswerConversation {
  return { ownerType: "ai", conversationKey: "key-1", channelStatus: "connected", ...over };
}

export const scene: { answer: LockedAnswer } = { answer: waitingAnswer() };

export const doubles = {
  // The repository.
  withAnswerLock: vi.fn(
    async (_input: unknown, fn: (tx: unknown, answer: LockedAnswer) => Promise<unknown>) =>
      fn(TX, scene.answer),
  ),
  readConversation: vi.fn<() => Promise<AnswerConversation | null>>(),
  readSeen: vi.fn<() => Promise<{ known: boolean; newerFromCustomer: number }>>(),
  readLastCustomerMessageAt: vi.fn<() => Promise<Date | null>>(),
  readSendEvidence: vi.fn<() => Promise<SendEvidence | null>>(),
  readSendAttempts: vi.fn<() => Promise<SendAttempt[]>>(),
  insertAnswerEvent:
    vi.fn<(tx: unknown, input: Record<string, unknown>) => Promise<{ id: string; at: Date }>>(),
  saveWaitingPayload:
    vi.fn<(tx: unknown, id: string, payload: Record<string, unknown>) => Promise<void>>(),
  finishAnswer: vi.fn<(tx: unknown, input: Record<string, unknown>) => Promise<boolean>>(),
  readBusinessClock: vi.fn<() => Promise<{ day: string; time: string }>>(),
  findSentNotRecorded: vi.fn<() => Promise<Array<{ id: string; organizationId: string }>>>(),
  // The delivery and the actions.
  deliverToChannel: vi.fn<(input: Record<string, unknown>) => Promise<DeliveryResult>>(),
  executeProposals: vi.fn<(input: Record<string, unknown>) => Promise<ProposalExecutionResult>>(),
  findExecutionDeliveryContext: vi.fn<() => Promise<DeliveryContext | null>>(),
  findMetaApiTenant: vi.fn<() => Promise<string | null>>(),
  // The conversation.
  handoffAiConversationToQueue: vi.fn<(input: unknown, db?: unknown) => Promise<boolean>>(),
  releaseConversationGuard:
    vi.fn<(id: string, outcome: string, db?: unknown) => Promise<boolean>>(),
  settlePendingWindow: vi.fn<(id: string) => Promise<string>>(),
  publishExecutionUpdated: vi.fn<(org: string, id: string, status: string) => Promise<void>>(),
};

export function resetDecideDoubles(): void {
  for (const double of Object.values(doubles)) double.mockReset();
  scene.answer = waitingAnswer();
  doubles.withAnswerLock.mockImplementation(async (_input, fn) => fn(TX, scene.answer));
  doubles.readConversation.mockResolvedValue(conversationOf());
  doubles.readSeen.mockResolvedValue({ known: true, newerFromCustomer: 0 });
  doubles.readLastCustomerMessageAt.mockResolvedValue(new Date(Date.now() - 60_000));
  doubles.readSendEvidence.mockResolvedValue(null);
  doubles.readSendAttempts.mockResolvedValue([]);
  doubles.insertAnswerEvent.mockResolvedValue({ id: "event-1", at: new Date() });
  doubles.saveWaitingPayload.mockResolvedValue(undefined);
  doubles.finishAnswer.mockResolvedValue(true);
  doubles.readBusinessClock.mockResolvedValue({ day: "2027-01-05", time: "14:44" });
  doubles.findSentNotRecorded.mockResolvedValue([]);
  doubles.deliverToChannel.mockResolvedValue(SENT);
  doubles.executeProposals.mockResolvedValue({ status: "deferred", results: [] });
  doubles.findExecutionDeliveryContext.mockResolvedValue({
    channelConnectionId: "channel-1",
    provider: "whatsapp",
    externalAccountId: "account-1",
    customerPhone: "+5500000000011",
    customerId: "customer-1",
    conversationKey: "key-1",
  });
  doubles.findMetaApiTenant.mockResolvedValue("tenant-1");
  doubles.handoffAiConversationToQueue.mockResolvedValue(true);
  doubles.releaseConversationGuard.mockResolvedValue(true);
  doubles.settlePendingWindow.mockResolvedValue("none");
  doubles.publishExecutionUpdated.mockResolvedValue(undefined);
}

/** The names of these doubles in the order each was first called. */
export function calledInOrder(...names: Array<keyof typeof doubles>): string[] {
  return names
    .filter((name) => doubles[name].mock.invocationCallOrder.length > 0)
    .sort(
      (a, b) => doubles[a].mock.invocationCallOrder[0]! - doubles[b].mock.invocationCallOrder[0]!,
    );
}

/** The event of the audit trail a decision wrote under this action, or none. */
export function eventOf(action: string): { tx: unknown; input: Record<string, unknown> } | null {
  const call = doubles.insertAnswerEvent.mock.calls.find(([, input]) => input["action"] === action);
  return call ? { tx: call[0], input: call[1] } : null;
}

// ----- The stand-in of each module -----

export const decideRepositoryDouble = () => ({
  withAnswerLock: doubles.withAnswerLock,
  readConversation: doubles.readConversation,
  readSeen: doubles.readSeen,
  readLastCustomerMessageAt: doubles.readLastCustomerMessageAt,
  readSendEvidence: doubles.readSendEvidence,
  readSendAttempts: doubles.readSendAttempts,
  insertAnswerEvent: doubles.insertAnswerEvent,
  saveWaitingPayload: doubles.saveWaitingPayload,
  finishAnswer: doubles.finishAnswer,
  readBusinessClock: doubles.readBusinessClock,
  findSentNotRecorded: doubles.findSentNotRecorded,
});

export const metaApiRepositoryDouble = () => ({
  findExecutionDeliveryContext: doubles.findExecutionDeliveryContext,
  findMetaApiTenant: doubles.findMetaApiTenant,
});

export const guardDouble = () => ({ settlePendingWindow: doubles.settlePendingWindow });

export const orchestrationRepositoryDouble = () => ({
  releaseConversationGuard: doubles.releaseConversationGuard,
});

export const realtimeDouble = () => ({ publishExecutionUpdated: doubles.publishExecutionUpdated });

export const envDouble = () => ({
  env: () => ({ AI_SUGGESTION_TTL_HOURS: 24, META_API_TIMEOUT_MS: "12000" }),
});

const quiet = (): void => undefined;
export const loggerDouble = () => ({
  logger: () => ({ error: quiet, warn: quiet, info: quiet }),
});
