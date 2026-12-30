/**
 * Unit test: what POST /api/v1/executions/:id/complete does with
 * `knowledge_gaps` (harness contract 1.3.0), with the database, the outcome
 * service and the FAQ's waiting line replaced.
 *
 *  - the searches that found nothing are handed to the waiting line once the
 *    callback's own work is done, under the organization and the conversation
 *    of the execution;
 *  - the field never changes the answer of the callback: not when it is
 *    malformed, not when storing it fails;
 *  - the text of a search goes nowhere else: not to the stored result, not to
 *    the audit event, not to a log line.
 *
 * The integration test against Postgres is
 * test/integration/faq-unanswered.test.ts. All texts are invented.
 */
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EXEC = "00000000-0000-7000-8000-00000000000a";
const ORG = "00000000-0000-7000-8000-0000000000aa";
const OTHER_ORG = "00000000-0000-7000-8000-0000000000bb";
const CONVERSATION = "00000000-0000-7000-8000-0000000000cc";
const TOKEN = "a".repeat(64);
const MARKER = "MARKER-credit-cards-7f3a";

const mocks = vi.hoisted(() => ({
  findExecution: vi.fn(),
  findExecutionContext: vi.fn(),
  takeCompletion: vi.fn(),
  finishCompletion: vi.fn(),
  settlePendingWindow: vi.fn(),
  resolveComplete: vi.fn(),
  recordUnanswered: vi.fn(),
}));

vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  applyStatusTransition: vi.fn(),
  findExecution: mocks.findExecution,
  findExecutionContext: mocks.findExecutionContext,
  handoffAiConversationToQueue: vi.fn(),
  markExecutionDeadLetter: vi.fn(),
  storeTraceBatch: vi.fn(),
}));
vi.mock("@/modules/executions/completion.repository.js", () => ({
  takeCompletion: mocks.takeCompletion,
  finishCompletion: mocks.finishCompletion,
}));
vi.mock("@/modules/executions/complete-service.js", () => ({
  CompletionLostError: class extends Error {},
  resolveComplete: mocks.resolveComplete,
}));
vi.mock("@/modules/faq/unanswered.js", () => ({ recordUnanswered: mocks.recordUnanswered }));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: vi.fn(),
  settlePendingWindow: mocks.settlePendingWindow,
}));
vi.mock("@/modules/realtime/publish.js", () => ({ publishRealtime: vi.fn(async () => undefined) }));
vi.mock("@/lib/redis.js", () => ({ getRedis: () => ({}) }));

import { harnessCallbackRoutes } from "@/integration/harness-callbacks.routes.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import executionToken, { setExecutionTokenLookupAnyStatus } from "@/plugins/execution-token.js";

const gap = { mode: "tool", query: `Do you accept ${MARKER}?`, best_score: 0.41 };
const otherGap = { mode: "auto", query: `Is there parking nearby? ${MARKER}`, best_score: null };

const answer = {
  response_text: "I will check that with the team.",
  sentiment: "neutral",
  strategy: "react",
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};

let app: FastifyInstance;
const logLines: string[] = [];

function complete(body: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/api/v1/executions/${EXEC}/complete`,
    headers: { "x-execution-token": TOKEN, "content-type": "application/json" },
    payload: body,
  });
}

/** Everything the callback stored or logged outside the waiting line, as one text. */
function everythingElse(): string {
  return JSON.stringify([
    mocks.takeCompletion.mock.calls,
    mocks.finishCompletion.mock.calls,
    mocks.resolveComplete.mock.calls,
    mocks.settlePendingWindow.mock.calls,
    logLines,
  ]);
}

beforeEach(async () => {
  vi.resetAllMocks();
  logLines.length = 0;
  mocks.findExecution.mockResolvedValue({
    id: EXEC,
    organization_id: ORG,
    execution_mode: "autonomous_supervised",
    status: "processing",
  });
  mocks.findExecutionContext.mockResolvedValue({
    conversation_id: CONVERSATION,
    channel_connection_id: null,
  });
  mocks.takeCompletion.mockResolvedValue({
    executionId: EXEC,
    organizationId: ORG,
    executionMode: "autonomous_supervised",
    claim: "claim-1",
  });
  mocks.finishCompletion.mockResolvedValue({ released: true });
  mocks.resolveComplete.mockResolvedValue({
    finalStatus: "done",
    suggestionType: "reply",
    resultPayloadExtra: { delivery: { status: "sent" } },
    releaseConversationGuard: true,
  });
  mocks.recordUnanswered.mockResolvedValue(undefined);
  setExecutionTokenLookupAnyStatus(async () => EXEC);

  app = fastify({
    logger: {
      level: "trace",
      stream: {
        write(line: string) {
          logLines.push(line);
        },
      },
    },
  });
  await app.register(errorHandlerPlugin);
  await app.register(executionToken);
  await app.register(harnessCallbackRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe("/complete with knowledge_gaps", () => {
  it("hands the searches to the waiting line, with the conversation of the execution", async () => {
    const res = await complete({ ...answer, knowledge_gaps: [gap, otherGap] });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(mocks.recordUnanswered).toHaveBeenCalledTimes(1);
    expect(mocks.recordUnanswered).toHaveBeenCalledWith({
      organizationId: ORG,
      executionId: EXEC,
      conversationId: CONVERSATION,
      gaps: [gap, otherGap],
    });
  });

  it("uses the organization of the execution, not one named in the body", async () => {
    const res = await complete({ ...answer, organization_id: OTHER_ORG, knowledge_gaps: [gap] });

    expect(res.statusCode, res.body).toBe(200);
    expect(mocks.recordUnanswered.mock.calls[0]![0]).toMatchObject({ organizationId: ORG });
  });

  it("stores them last: after the result is written and the conversation is free", async () => {
    await complete({ ...answer, knowledge_gaps: [gap] });

    const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0]!;
    const recorded = order(mocks.recordUnanswered);
    expect(recorded).toBeGreaterThan(order(mocks.finishCompletion));
    expect(recorded).toBeGreaterThan(order(mocks.settlePendingWindow));
  });

  it("keeps the text out of the stored result, the audit event and the log", async () => {
    await complete({ ...answer, knowledge_gaps: [gap, otherGap] });

    const said = {
      response_text: answer.response_text,
      sentiment: "neutral",
      strategy: "react",
      usage: answer.usage,
      proposals: [],
    };
    expect(mocks.takeCompletion.mock.calls[0]![2]).toEqual(said);
    expect(mocks.finishCompletion.mock.calls[0]![1]).toEqual({
      status: "done",
      resultPayload: { ...said, delivery: { status: "sent" } },
      event: { suggestion_type: "reply", strategy: "react" },
      announce: {},
      errorSummary: null,
      release: true,
    });
    expect(logLines.length).toBeGreaterThan(0);
    expect(everythingElse()).not.toContain(MARKER);
    expect(everythingElse()).not.toContain("knowledge_gaps");
  });

  it("does nothing more when the field is absent", async () => {
    const res = await complete(answer);

    expect(res.statusCode, res.body).toBe(200);
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
    // The outcome service is replaced here, so nobody else reads the context.
    expect(mocks.findExecutionContext).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", `Do you accept ${MARKER}?`, 0],
    ["null", null, 0],
    ["an empty list", [], 0],
    ["a list with nothing valid", [{ mode: "manual", query: MARKER, best_score: 1 }, 7], 0],
    ["one valid and one invalid item", [gap, { ...otherGap, query: "" }], 1],
    ["a query over the limit next to a valid item", [{ ...gap, query: "q".repeat(1001) }, gap], 1],
    [
      "six valid items",
      Array.from({ length: 6 }, (_unused, i) => ({ ...gap, query: `${MARKER} ${i + 1}` })),
      5,
    ],
  ])("a malformed field never fails the callback: %s", async (_label, knowledgeGaps, stored) => {
    const res = await complete({ ...answer, knowledge_gaps: knowledgeGaps });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    if (stored === 0) {
      expect(mocks.recordUnanswered).not.toHaveBeenCalled();
    } else {
      expect(mocks.recordUnanswered).toHaveBeenCalledTimes(1);
      expect(mocks.recordUnanswered.mock.calls[0]![0].gaps).toHaveLength(stored);
    }
    expect(everythingElse()).not.toContain(MARKER);
  });

  it("answers the same when the waiting line fails, and logs no text", async () => {
    mocks.recordUnanswered.mockRejectedValueOnce(
      new Error(`Failed query: INSERT INTO faq_unanswered ... params: ${gap.query}`),
    );

    const res = await complete({ ...answer, knowledge_gaps: [gap] });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    const failure = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["msg"] === "complete: storing the unanswered searches failed");
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({ level: 50, execution_id: EXEC });
    expect(failure[0]).not.toHaveProperty("err");
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("answers the same when the conversation cannot be read, and stores nothing", async () => {
    mocks.findExecutionContext.mockRejectedValueOnce(
      Object.assign(new Error("connection lost"), { code: "08006" }),
    );

    const res = await complete({ ...answer, knowledge_gaps: [gap] });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
    expect(logLines.join("\n")).toContain('"sqlstate":"08006"');
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("stores the searches without a conversation when the execution has none", async () => {
    mocks.findExecutionContext.mockResolvedValueOnce(null);

    await complete({ ...answer, knowledge_gaps: [gap] });

    expect(mocks.recordUnanswered.mock.calls[0]![0]).toMatchObject({ conversationId: null });
  });

  it("does not store anything when the callback itself is refused", async () => {
    mocks.takeCompletion.mockResolvedValueOnce(null);

    const res = await complete({ ...answer, knowledge_gaps: [gap] });

    expect(res.statusCode).toBe(409);
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("does not store anything for a repeat of a /complete that was already done", async () => {
    mocks.takeCompletion.mockResolvedValueOnce(null);
    mocks.findExecution.mockResolvedValue({ id: EXEC, organization_id: ORG, status: "done" });

    const res = await complete({ ...answer, knowledge_gaps: [gap] });

    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
  });

  it("a body refused for another field does not repeat the text in its answer or its log", async () => {
    const res = await complete({ ...answer, strategy: "improvised", knowledge_gaps: [gap] });

    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(MARKER);
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
    expect(logLines.join("\n")).not.toContain(MARKER);
  });
});

describe("/complete with a human handoff (contract 1.3.0)", () => {
  beforeEach(() => {
    mocks.resolveComplete.mockResolvedValue({
      finalStatus: "done",
      suggestionType: null,
      resultPayloadExtra: { escalated: "request_human" },
      releaseConversationGuard: true,
    });
  });

  it("no_knowledge_match with one search: the handoff as always, and the search stored", async () => {
    const res = await complete({
      ...answer,
      response_text: "",
      strategy: "request-human",
      handoff_reason: "no_knowledge_match",
      knowledge_gaps: [gap],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(mocks.resolveComplete.mock.calls[0]![0]).toMatchObject({
      strategy: "request-human",
      responseText: "",
      handoffReason: "no_knowledge_match",
    });
    expect(mocks.recordUnanswered).toHaveBeenCalledWith({
      organizationId: ORG,
      executionId: EXEC,
      conversationId: CONVERSATION,
      gaps: [gap],
    });
    expect(everythingElse()).not.toContain(MARKER);
  });

  it("sensitive_topic with an empty answer is accepted and the stored result carries the reason", async () => {
    const res = await complete({
      ...answer,
      response_text: "",
      strategy: "request-human",
      handoff_reason: "sensitive_topic",
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(mocks.resolveComplete.mock.calls[0]![0]).toMatchObject({
      strategy: "request-human",
      handoffReason: "sensitive_topic",
    });
    expect(mocks.finishCompletion.mock.calls[0]![1].resultPayload).toEqual({
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      usage: answer.usage,
      proposals: [],
      handoff_reason: "sensitive_topic",
      escalated: "request_human",
    });
    expect(mocks.recordUnanswered).not.toHaveBeenCalled();
  });
});
