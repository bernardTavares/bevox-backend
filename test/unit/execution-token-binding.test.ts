/**
 * Execution-token binding: a token minted for execution A must not act on
 * execution B. The callbacks resolve the token to an execution_id; the
 * route's `:id` must equal it, otherwise 403 before any handler/DB work.
 */

import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  applyStatusTransition: vi.fn(async () => "applied"),
  findExecution: vi.fn(async (id: string) => ({
    id,
    organization_id: "00000000-0000-7000-8000-0000000000aa",
    execution_mode: "manual_assisted",
    status: "running",
  })),
  findExecutionContext: vi.fn(async () => ({
    conversation_id: "00000000-0000-7000-8000-0000000000cc",
    channel_connection_id: null,
  })),
  handoffAiConversationToQueue: vi.fn(async () => true),
  insertExecutionAudit: vi.fn(),
  storeTraceBatch: vi.fn(async () => ({ accepted: 1, rejected: 0 })),
  markExecutionDeadLetter: vi.fn(async () => "marked"),
}));
vi.mock("@/modules/executions/completion.js", () => ({
  completeExecution: vi.fn(async () => ({ kind: "over", status: "done" })),
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: vi.fn(async () => true),
}));
vi.mock("@/modules/realtime/publish.js", () => ({ publishRealtime: vi.fn(async () => undefined) }));
vi.mock("@/lib/redis.js", () => ({
  getRedis: () => ({ rpush: vi.fn(async () => 1), expire: vi.fn(async () => 1) }),
}));

import errorHandlerPlugin from "@/plugins/error-handler.js";
import executionToken, {
  hashExecutionToken,
  resolveExecutionTokenForTraces,
  setExecutionTokenLookup,
  setExecutionTokenLookupAnyStatus,
  setExecutionTokenLookupForTraces,
} from "@/plugins/execution-token.js";
import { harnessCallbackRoutes } from "@/integration/harness-callbacks.routes.js";
import * as repo from "@/integration/harness-callbacks.repository.js";
import * as completion from "@/modules/executions/completion.js";
import * as orchestrationGuard from "@/modules/orchestration/guard.js";

const EXEC_A = "00000000-0000-7000-8000-00000000000a";
const EXEC_B = "00000000-0000-7000-8000-00000000000b";
const ORG_ID = "00000000-0000-7000-8000-0000000000aa";
const CONVERSATION_ID = "00000000-0000-7000-8000-0000000000cc";
const TOKEN_A = "a".repeat(64);

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  setExecutionTokenLookup(async () => EXEC_A);
  setExecutionTokenLookupAnyStatus(async () => EXEC_A);
  setExecutionTokenLookupForTraces(async () => EXEC_A);
  app = fastify();
  await app.register(errorHandlerPlugin);
  await app.register(executionToken);
  await app.register(harnessCallbackRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const headers = { "x-execution-token": TOKEN_A, "content-type": "application/json" };

describe("execution token is bound to its own execution", () => {
  it("PATCH /status on another execution → 403, no transition", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/executions/${EXEC_B}/status`,
      headers,
      payload: { status: "cancelled" },
    });
    expect(res.statusCode).toBe(403);
    expect(repo.applyStatusTransition).not.toHaveBeenCalled();
  });

  it("PATCH /status dead_letter on another execution → 403, nothing marked", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/executions/${EXEC_B}/status`,
      headers,
      payload: { status: "dead_letter" },
    });
    expect(res.statusCode).toBe(403);
    expect(repo.markExecutionDeadLetter).not.toHaveBeenCalled();
  });

  it("POST /traces on another execution → 403, nothing inserted", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_B}/traces`,
      headers,
      payload: { traces: [] },
    });
    expect(res.statusCode).toBe(403);
    expect(repo.storeTraceBatch).not.toHaveBeenCalled();
  });

  it("POST /stream on another execution → 403", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_B}/stream`,
      headers,
      payload: { index: 0, chunk: "x" },
    });
    expect(res.statusCode).toBe(403);
    expect(repo.findExecution).not.toHaveBeenCalled();
  });

  it("POST /complete on another execution → 403, nothing completed", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_B}/complete`,
      headers,
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(repo.findExecution).not.toHaveBeenCalled();
    expect(completion.completeExecution).not.toHaveBeenCalled();
  });

  it("PATCH /status on its own execution still works → 200", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/executions/${EXEC_A}/status`,
      headers,
      payload: { status: "cancelled" },
    });
    expect(res.statusCode).toBe(200);
    // The third argument is the attempt number, sent only with `running`.
    expect(repo.applyStatusTransition).toHaveBeenCalledWith(EXEC_A, "cancelled", undefined);
    expect(orchestrationGuard.releaseGuardAndPromote).toHaveBeenCalledWith(EXEC_A, "cancelled");
  });
});

// On its own execution, what a dead letter does to the conversation depends
// on the outcome of the transition: only a real transition hands it to the
// human queue, and it does so before the guard is released (the release
// settles a pending buffer window by looking at the conversation owner).
describe("POST /status dead_letter on its own execution", () => {
  function postDeadLetter() {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/status`,
      headers,
      payload: { status: "dead_letter" },
    });
  }

  it("a real transition hands the conversation to the queue, then releases the guard", async () => {
    vi.mocked(repo.markExecutionDeadLetter).mockResolvedValueOnce("transitioned");

    const res = await postDeadLetter();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "transitioned" });
    expect(repo.handoffAiConversationToQueue).toHaveBeenCalledTimes(1);
    expect(repo.handoffAiConversationToQueue).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      conversationId: CONVERSATION_ID,
      executionId: EXEC_A,
      action: "conversation.handoff_execution_failed",
      reason: "dead_letter",
    });
    expect(orchestrationGuard.releaseGuardAndPromote).toHaveBeenCalledWith(EXEC_A, "dead_letter");
    const handoffOrder = vi.mocked(repo.handoffAiConversationToQueue).mock.invocationCallOrder[0]!;
    const releaseOrder = vi.mocked(orchestrationGuard.releaseGuardAndPromote).mock
      .invocationCallOrder[0]!;
    expect(handoffOrder).toBeLessThan(releaseOrder);
  });

  it("still releases the guard when the conversation cannot be resolved", async () => {
    vi.mocked(repo.markExecutionDeadLetter).mockResolvedValueOnce("transitioned");
    vi.mocked(repo.findExecutionContext).mockResolvedValueOnce(null);

    const res = await postDeadLetter();

    expect(res.statusCode).toBe(200);
    expect(repo.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(orchestrationGuard.releaseGuardAndPromote).toHaveBeenCalledWith(EXEC_A, "dead_letter");
  });

  it("still releases the guard when the handoff itself fails", async () => {
    vi.mocked(repo.markExecutionDeadLetter).mockResolvedValueOnce("transitioned");
    vi.mocked(repo.handoffAiConversationToQueue).mockRejectedValueOnce(new Error("db unavailable"));

    const res = await postDeadLetter();

    expect(res.statusCode).toBe(200);
    expect(orchestrationGuard.releaseGuardAndPromote).toHaveBeenCalledWith(EXEC_A, "dead_letter");
  });

  it.each(["noop_idempotent", "noop_done_anomaly"] as const)(
    "%s → 200, no handoff, guard untouched",
    async (outcome) => {
      vi.mocked(repo.markExecutionDeadLetter).mockResolvedValueOnce(outcome);

      const res = await postDeadLetter();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, outcome });
      expect(repo.handoffAiConversationToQueue).not.toHaveBeenCalled();
      expect(orchestrationGuard.releaseGuardAndPromote).not.toHaveBeenCalled();
    },
  );

  it("not_found → 404, no handoff, guard untouched", async () => {
    vi.mocked(repo.markExecutionDeadLetter).mockResolvedValueOnce("not_found");

    const res = await postDeadLetter();

    expect(res.statusCode).toBe(404);
    expect(repo.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(orchestrationGuard.releaseGuardAndPromote).not.toHaveBeenCalled();
  });
});

// /traces resolves the token with its own lookup: the one that also finds an
// execution that ended a short time ago (harness contract 1.2.0). /status and
// /stream keep the default lookup, which never finds an ended execution, and
// /complete finds one in any status: a repeat is told how it ended.
describe("/traces has its own token lookup", () => {
  /** An ended execution: only the /traces lookup still finds it. */
  function endedExecution(): void {
    setExecutionTokenLookup(async () => null);
    setExecutionTokenLookupAnyStatus(async () => null);
    setExecutionTokenLookupForTraces(async () => EXEC_A);
  }

  it("POST /traces is accepted through the /traces lookup → 200", async () => {
    endedExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/traces`,
      headers,
      payload: { traces: [] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(repo.storeTraceBatch).toHaveBeenCalledTimes(1);
  });

  it("POST /traces does not use the default lookup → 401 when the /traces lookup finds nothing", async () => {
    setExecutionTokenLookup(async () => EXEC_A);
    setExecutionTokenLookupForTraces(async () => null);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/traces`,
      headers,
      payload: { traces: [] },
    });
    expect(res.statusCode).toBe(401);
    expect(repo.storeTraceBatch).not.toHaveBeenCalled();
  });

  it("POST /traces with the token of an ended execution on another execution → 403", async () => {
    endedExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_B}/traces`,
      headers,
      payload: { traces: [] },
    });
    expect(res.statusCode).toBe(403);
    expect(repo.storeTraceBatch).not.toHaveBeenCalled();
  });

  it("POST /status running does not use the /traces lookup → 401", async () => {
    endedExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/status`,
      headers,
      payload: { status: "running" },
    });
    expect(res.statusCode).toBe(401);
    expect(repo.applyStatusTransition).not.toHaveBeenCalled();
  });

  it("POST /stream does not use the /traces lookup → 401", async () => {
    endedExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/stream`,
      headers,
      payload: { index: 0, chunk: "x" },
    });
    expect(res.statusCode).toBe(401);
    expect(repo.findExecution).not.toHaveBeenCalled();
  });

  it("POST /complete does not use the /traces lookup → 401", async () => {
    endedExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/complete`,
      headers,
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(completion.completeExecution).not.toHaveBeenCalled();
  });

  it("POST /complete finds an ended execution, and answers how it ended → 200", async () => {
    setExecutionTokenLookup(async () => null);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${EXEC_A}/complete`,
      headers,
      payload: {
        response_text: "late",
        sentiment: "neutral",
        strategy: "react",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
  });

  it("resolveExecutionTokenForTraces looks up the hash of the token", async () => {
    const lookup = vi.fn(async () => EXEC_A);
    setExecutionTokenLookupForTraces(lookup);
    await expect(resolveExecutionTokenForTraces(TOKEN_A)).resolves.toEqual({
      execution_id: EXEC_A,
    });
    expect(lookup).toHaveBeenCalledWith(hashExecutionToken(TOKEN_A));
  });

  it("resolveExecutionTokenForTraces refuses a malformed token without a lookup", async () => {
    const lookup = vi.fn(async () => EXEC_A);
    setExecutionTokenLookupForTraces(lookup);
    await expect(resolveExecutionTokenForTraces("not-a-token")).rejects.toMatchObject({
      httpStatus: 401,
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("resolveExecutionTokenForTraces refuses a token its lookup does not find", async () => {
    setExecutionTokenLookupForTraces(async () => null);
    await expect(resolveExecutionTokenForTraces(TOKEN_A)).rejects.toMatchObject({
      httpStatus: 401,
    });
  });
});
