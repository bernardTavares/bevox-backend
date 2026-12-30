/**
 * Unit helper — stand-ins for everything deciding an answer talks to
 * (src/modules/approvals/decide.ts): its repository, the readers of where
 * an answer stands, the delivery, the actions, the conversation's guard and
 * the live events. No database. The rules that judge what was read
 * (`standing.ts`, `policy.ts`, `reply-window.ts`) are the real ones.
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
  LockedAnswer,
  SendAttempt,
  SendEvidence,
} from "@/modules/approvals/decide.repository.js";
import { readDecision } from "@/modules/approvals/decision-record.js";
import type { ApprovalRow } from "@/modules/approvals/repository.js";
import type { LastCustomerMessage, RecordedAfter } from "@/modules/conversations/thread.js";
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

/** What the scene says of the answer's conversation: who has it, and its channel's connection. */
export interface SceneConversation {
  owner: string;
  channelStatus: string | null;
}

/** The execution as the reader of one answer finds it: the one the lock holds. */
export function rowOf(answer: LockedAnswer, conversation: SceneConversation): ApprovalRow {
  const payload = answer.resultPayload;
  const delivery = payload["delivery"] as { status?: string; error_code?: string } | undefined;
  const text = payload["response_text"];
  const proposals = payload["proposals"];
  return {
    id: answer.id,
    status: answer.status,
    conversation_id: answer.conversationId,
    conversation_owner: conversation.owner,
    customer_id: "customer-1",
    customer_name: "Example Customer",
    phone_tail: "0011",
    conversation_key: "key-1",
    channel_status: conversation.channelStatus,
    completed_at: answer.completedAt,
    created_at: answer.completedAt ?? answer.now,
    updated_at: answer.now,
    dispatched_at: answer.completedAt,
    marked_waiting_at: null,
    decision: null,
    mark: readDecision(payload),
    text: typeof text === "string" ? text : null,
    delivery_status: delivery?.status ?? null,
    delivery_error_code: delivery?.error_code ?? null,
    sending_note: payload["sending"] ?? null,
    proposals: Array.isArray(proposals) ? (proposals as ApprovalRow["proposals"]) : [],
    action_results: [],
  };
}

/** The customer's newest message, written `msAgo` ago. */
export function wroteAgo(msAgo: number): Map<string, LastCustomerMessage> {
  const at = new Date(Date.now() - msAgo);
  return new Map([[CONVERSATION, { id: "message-1", at, recordedAt: at }]]);
}

const WITH_THE_AI: SceneConversation = { owner: "ai", channelStatus: "connected" };

export const scene: { answer: LockedAnswer; conversation: SceneConversation } = {
  answer: waitingAnswer(),
  conversation: { ...WITH_THE_AI },
};

export const doubles = {
  // The repository.
  withAnswerLock: vi.fn(
    async (_input: unknown, fn: (tx: unknown, answer: LockedAnswer) => Promise<unknown>) =>
      fn(TX, scene.answer),
  ),
  // The readers a read of an answer asks too.
  findApproval: vi.fn<(db: unknown) => Promise<ApprovalRow | null>>(),
  recordedAfter: vi.fn<(db: unknown) => Promise<RecordedAfter>>(),
  lastCustomerMessages: vi.fn<(db: unknown) => Promise<Map<string, LastCustomerMessage>>>(),
  readSendEvidence: vi.fn<() => Promise<SendEvidence | null>>(),
  readSendAttempts: vi.fn<() => Promise<SendAttempt[]>>(),
  insertAnswerEvent:
    vi.fn<(tx: unknown, input: Record<string, unknown>) => Promise<{ id: string; at: Date }>>(),
  saveWaitingPayload:
    vi.fn<(tx: unknown, id: string, payload: Record<string, unknown>) => Promise<void>>(),
  finishAnswer: vi.fn<(tx: unknown, input: Record<string, unknown>) => Promise<boolean>>(),
  readBusinessFrame: vi.fn<() => Promise<{ timezone: string; today: string }>>(),
  findSentNotRecorded: vi.fn<() => Promise<Array<{ id: string; organizationId: string }>>>(),
  // The delivery and the actions.
  deliverToChannel: vi.fn<(input: Record<string, unknown>) => Promise<DeliveryResult>>(),
  executeProposals: vi.fn<(input: Record<string, unknown>) => Promise<ProposalExecutionResult>>(),
  findExecutionDeliveryContext:
    vi.fn<(id: string, db?: unknown) => Promise<DeliveryContext | null>>(),
  findMetaApiTenant: vi.fn<(id: string, db?: unknown) => Promise<string | null>>(),
  // The conversation.
  handoffAiConversationToQueue: vi.fn<(input: unknown, db?: unknown) => Promise<boolean>>(),
  releaseConversationGuard:
    vi.fn<(id: string, outcome: string, db?: unknown) => Promise<boolean>>(),
  settlePendingWindow: vi.fn<(id: string) => Promise<string>>(),
  takeConversation:
    vi.fn<
      (tx: unknown, input: Record<string, unknown>) => Promise<{ owner: string; mine: boolean }>
    >(),
  publishExecutionUpdated: vi.fn<(org: string, id: string, status: string) => Promise<void>>(),
};

export function resetDecideDoubles(): void {
  for (const double of Object.values(doubles)) double.mockReset();
  scene.answer = waitingAnswer();
  scene.conversation = { ...WITH_THE_AI };
  doubles.withAnswerLock.mockImplementation(async (_input, fn) => fn(TX, scene.answer));
  doubles.findApproval.mockImplementation(async () => rowOf(scene.answer, scene.conversation));
  doubles.recordedAfter.mockResolvedValue({ known: true, fromCustomer: 0, fromAnyone: 0 });
  doubles.lastCustomerMessages.mockImplementation(async () => wroteAgo(60_000));
  doubles.readSendEvidence.mockResolvedValue(null);
  doubles.readSendAttempts.mockResolvedValue([]);
  doubles.insertAnswerEvent.mockResolvedValue({ id: "event-1", at: new Date() });
  doubles.saveWaitingPayload.mockResolvedValue(undefined);
  doubles.finishAnswer.mockResolvedValue(true);
  doubles.readBusinessFrame.mockResolvedValue({ timezone: "UTC", today: "2027-01-05" });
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
  doubles.takeConversation.mockResolvedValue({ owner: "person", mine: true });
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
  readSendEvidence: doubles.readSendEvidence,
  readSendAttempts: doubles.readSendAttempts,
  insertAnswerEvent: doubles.insertAnswerEvent,
  saveWaitingPayload: doubles.saveWaitingPayload,
  finishAnswer: doubles.finishAnswer,
  findSentNotRecorded: doubles.findSentNotRecorded,
});

export const approvalsRepositoryDouble = () => ({ findApproval: doubles.findApproval });

export const threadDouble = () => ({
  recordedAfter: doubles.recordedAfter,
  lastCustomerMessages: doubles.lastCustomerMessages,
});

export const agendaRepositoryDouble = () => ({ readBusinessFrame: doubles.readBusinessFrame });

export const metaApiRepositoryDouble = () => ({
  findExecutionDeliveryContext: doubles.findExecutionDeliveryContext,
  findMetaApiTenant: doubles.findMetaApiTenant,
});

export const ownerDouble = () => ({
  takeConversation: doubles.takeConversation,
  requireMembership: async () => MEMBERSHIP,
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
