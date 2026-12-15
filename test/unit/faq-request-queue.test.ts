/**
 * Unit — putting a request on the knowledge requests queue
 * (src/modules/faq/request-queue.ts): the one bounded wait every kind of
 * request shares. It never throws and never logs: it says whether the request
 * reached the queue, and why not, and whoever asked decides what that means
 * (an index request is left to the sweep; a request a person waits for fails).
 *
 * The queue is a stand-in. All texts are invented; `MARKER` stands for
 * content, and no failure may carry it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";

const h = vi.hoisted(() => ({
  add: vi.fn(),
  ready: true,
}));

vi.mock("@/lib/queues.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKnowledgeRequestsQueue: () => ({ add: h.add }),
  knowledgeRequestsQueueReady: () => h.ready,
}));

import { KNOWLEDGE_AI_REQUEST_JOB_OPTIONS, KNOWLEDGE_REQUEST_JOB_OPTIONS } from "@/lib/queues.js";
import {
  __resetIndexEnqueueForTests,
  enqueueKnowledgeRequest,
  INDEX_ENQUEUE_PAUSE_MS,
  INDEX_ENQUEUE_WAIT_MS,
  indexErrorFields,
} from "@/modules/faq/request-queue.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f1000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f1001";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099f1002";
const MARKER = "MARKER-delivery-area-5d1f";

const suggest: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "ai.suggest_answer",
  payload: {
    question: `Do you deliver? ${MARKER}`,
    category: null,
    locale: "pt-BR",
    instructions: `Be brief. ${MARKER}`,
    services: [],
  },
};
const remove: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "index.delete",
  payload: { item_id: ITEM, revision: 2 },
};

const aiOptions = { ...KNOWLEDGE_AI_REQUEST_JOB_OPTIONS, jobId: REQUEST };
const indexOptions = { ...KNOWLEDGE_REQUEST_JOB_OPTIONS, jobId: REQUEST };

beforeEach(() => {
  h.add.mockReset();
  h.add.mockResolvedValue({ id: "job" });
  h.ready = true;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("enqueueKnowledgeRequest", () => {
  it("adds the job, named by the kind, with the options it was given", async () => {
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({ queued: true });
    expect(await enqueueKnowledgeRequest(remove, indexOptions)).toEqual({ queued: true });

    expect(h.add.mock.calls).toEqual([
      ["ai.suggest_answer", suggest, aiOptions],
      ["index.delete", remove, indexOptions],
    ]);
  });

  it("a queue that refuses: not queued, with the class of the error and never its text", async () => {
    h.add.mockRejectedValueOnce(new Error(`ERR job data too large: ${MARKER}`));

    const outcome = await enqueueKnowledgeRequest(suggest, aiOptions);

    expect(outcome).toEqual({ queued: false, failure: { error: "Error" } });
    expect(JSON.stringify(outcome)).not.toContain(MARKER);
  });

  it("names the code of the error when it has one", async () => {
    h.add.mockRejectedValueOnce(
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    );
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({
      queued: false,
      failure: { error: "Error", code: "ECONNREFUSED" },
    });
  });

  it("a queue that does not answer is waited for about two seconds, not more", async () => {
    vi.useFakeTimers();
    h.ready = false;
    h.add.mockImplementation(() => new Promise(() => undefined));

    let outcome: unknown = null;
    const waiting = enqueueKnowledgeRequest(suggest, aiOptions).then((value) => {
      outcome = value;
    });
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS - 1);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;

    expect(INDEX_ENQUEUE_WAIT_MS).toBe(2000);
    expect(outcome).toEqual({ queued: false, failure: { error: "timeout" } });
  });

  it("after a failure, while the queue is not connected, the next request of any kind is not tried", async () => {
    vi.useFakeTimers();
    h.ready = false;
    h.add.mockImplementation(() => new Promise(() => undefined));
    const first = enqueueKnowledgeRequest(remove, indexOptions);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await first;
    expect(h.add).toHaveBeenCalledTimes(1);

    // One pause for the queue, whatever was being sent.
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({
      queued: false,
      failure: { error: "queue_unreachable" },
    });
    expect(h.add).toHaveBeenCalledTimes(1);

    // The pause ends by itself.
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_PAUSE_MS);
    const again = enqueueKnowledgeRequest(suggest, aiOptions);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await again;
    expect(h.add).toHaveBeenCalledTimes(2);
    expect(INDEX_ENQUEUE_PAUSE_MS).toBe(30_000);
  });

  it("a queue that is connected again is used at once", async () => {
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));
    expect((await enqueueKnowledgeRequest(remove, indexOptions)).queued).toBe(false);

    h.ready = true;
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({ queued: true });
    expect(h.add).toHaveBeenCalledTimes(2);
  });

  it("a job that fails after the wait was given up is not an unhandled rejection", async () => {
    vi.useFakeTimers();
    h.ready = false;
    let fail: (err: Error) => void = () => undefined;
    h.add.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const waiting = enqueueKnowledgeRequest(suggest, aiOptions);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    expect(await waiting).toEqual({ queued: false, failure: { error: "timeout" } });

    fail(new Error("Connection is closed."));
    await vi.advanceTimersByTimeAsync(0);
  });
});

describe("indexErrorFields", () => {
  it("says the class of an error and its short code, never its text", () => {
    class QueryError extends Error {}
    expect(indexErrorFields(new QueryError(`params: ${MARKER}`))).toEqual({ error: "QueryError" });
    expect(
      indexErrorFields(
        new Error(`Failed query ${MARKER}`, {
          cause: Object.assign(new Error("duplicate key"), { code: "23505" }),
        }),
      ),
    ).toEqual({ error: "Error", code: "23505" });
    expect(indexErrorFields("a string")).toEqual({ error: "string" });
  });
});
