/**
 * Unit — putting a request on its knowledge queue
 * (src/modules/faq/request-queue.ts): the one bounded wait every kind of
 * request shares. It never throws and never logs: it says whether the request
 * reached the queue, and why not, and whoever asked decides what that means
 * (an index request is left to the sweep; a request a person waits for fails).
 *
 * The kind chooses the queue, never the caller: a request of a batch kind
 * (`ai.generate_questions`, `ai.evaluate`, harness contract 1.5.0, and the
 * report of the auditor, `ai.audit`, 1.6.0) goes to the batch queue, every
 * other to the requests queue: a message to the auditor (`ai.audit_chat`) is
 * one of them. Each queue has its own pause after a failure.
 *
 * The queues are stand-ins. All texts are invented; `MARKER` stands for
 * content, and no failure may carry it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_BATCH_REQUEST_KINDS,
  KNOWLEDGE_REQUEST_KINDS,
  type KnowledgeRequest,
} from "@/integration/knowledge-messages.schema.js";

const h = vi.hoisted(() => ({
  add: vi.fn(),
  ready: true,
  batchAdd: vi.fn(),
  batchReady: true,
}));

vi.mock("@/lib/queues.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKnowledgeRequestsQueue: () => ({ add: h.add }),
  knowledgeRequestsQueueReady: () => h.ready,
  getKnowledgeBatchQueue: () => ({ add: h.batchAdd }),
  knowledgeBatchQueueReady: () => h.batchReady,
}));

import {
  KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_REQUEST_JOB_OPTIONS,
} from "@/lib/queues.js";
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
const QUESTION = "01890a5d-ac96-774b-bcce-b302099f1003";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f1004";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099f1005";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b302099f1006";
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

const generate: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "ai.generate_questions",
  payload: {
    locale: "pt-BR",
    items: [
      {
        item_id: ITEM,
        question: `Do you deliver? ${MARKER}`,
        answer: `Yes, in the whole city. ${MARKER}`,
        sensitive: false,
        want: 3,
        existing: [],
      },
    ],
    off_base: { want: 2, existing: [] },
  },
};
const evaluate: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "ai.evaluate",
  payload: {
    mode: "full",
    locale: "pt-BR",
    agent_config: { default_model: "example/model-small", system_prompt: `Be brief. ${MARKER}` },
    questions: [
      {
        question_id: QUESTION,
        text: `Is there delivery? ${MARKER}`,
        expect: "answer",
        reference: `Yes, in the whole city. ${MARKER}`,
        item_id: ITEM,
      },
    ],
  },
};

/** The report of the auditor: one published item, by its version, and one in review. */
const audit: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "ai.audit",
  payload: {
    locale: "pt-BR",
    published: [{ item_id: ITEM, version_id: VERSION }],
    in_review: [
      {
        item_id: OTHER_ITEM,
        version_id: OTHER_VERSION,
        question: `Do you deliver on Sundays? ${MARKER}`,
        answer: `No, from Monday to Saturday. ${MARKER}`,
        keywords: [],
        category: null,
        sensitive: false,
      },
    ],
  },
};
/** One message of a person to the auditor. */
const auditChat: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "ai.audit_chat",
  payload: {
    locale: "pt-BR",
    message: `Do these two items say the same? ${MARKER}`,
    history: [],
    item_ids: [ITEM, OTHER_ITEM],
  },
};

const aiOptions = { ...KNOWLEDGE_AI_REQUEST_JOB_OPTIONS, jobId: REQUEST };
const indexOptions = { ...KNOWLEDGE_REQUEST_JOB_OPTIONS, jobId: REQUEST };
const batchOptions = { ...KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS, jobId: REQUEST };

beforeEach(() => {
  h.add.mockReset();
  h.add.mockResolvedValue({ id: "job" });
  h.ready = true;
  h.batchAdd.mockReset();
  h.batchAdd.mockResolvedValue({ id: "job" });
  h.batchReady = true;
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

describe("enqueueKnowledgeRequest: the queue of each kind", () => {
  it("a request of a batch kind goes to the batch queue, named by the kind, with its options", async () => {
    expect(await enqueueKnowledgeRequest(generate, batchOptions)).toEqual({ queued: true });
    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({ queued: true });

    expect(h.batchAdd.mock.calls).toEqual([
      ["ai.generate_questions", generate, batchOptions],
      ["ai.evaluate", evaluate, batchOptions],
    ]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("the report of the auditor goes to the batch queue, named by its kind, with its options", async () => {
    expect(await enqueueKnowledgeRequest(audit, batchOptions)).toEqual({ queued: true });

    expect(h.batchAdd.mock.calls).toEqual([["ai.audit", audit, batchOptions]]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("every other request goes to the requests queue", async () => {
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({ queued: true });
    expect(await enqueueKnowledgeRequest(remove, indexOptions)).toEqual({ queued: true });

    expect(h.add).toHaveBeenCalledTimes(2);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("a message to the auditor is a short request: it goes to the requests queue", async () => {
    expect(await enqueueKnowledgeRequest(auditChat, aiOptions)).toEqual({ queued: true });

    expect(h.add.mock.calls).toEqual([["ai.audit_chat", auditChat, aiOptions]]);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("a report of the auditor that is not queued says the class of the error and never its text", async () => {
    h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${MARKER}`));

    const outcome = await enqueueKnowledgeRequest(audit, batchOptions);

    expect(outcome).toEqual({ queued: false, failure: { error: "Error" } });
    expect(JSON.stringify(outcome)).not.toContain(MARKER);
  });

  it("the kind alone decides, for every kind of the contract", async () => {
    expect(KNOWLEDGE_BATCH_REQUEST_KINDS).toEqual([
      "ai.generate_questions",
      "ai.evaluate",
      "ai.audit",
    ]);
    for (const kind of KNOWLEDGE_REQUEST_KINDS) {
      h.add.mockClear();
      h.batchAdd.mockClear();
      // Only the kind is read to choose the queue: the payload is not judged here.
      const request = { ...remove, kind } as KnowledgeRequest;

      // The options a caller gives do not move a request to the other queue.
      expect(await enqueueKnowledgeRequest(request, batchOptions), kind).toEqual({ queued: true });
      expect(await enqueueKnowledgeRequest(request, indexOptions), kind).toEqual({ queued: true });

      const batch = (KNOWLEDGE_BATCH_REQUEST_KINDS as readonly string[]).includes(kind);
      expect(h.batchAdd.mock.calls.length, kind).toBe(batch ? 2 : 0);
      expect(h.add.mock.calls.length, kind).toBe(batch ? 0 : 2);
    }
  });

  it("a batch queue that refuses: not queued, with the class of the error and never its text", async () => {
    h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${MARKER}`));

    const outcome = await enqueueKnowledgeRequest(evaluate, batchOptions);

    expect(outcome).toEqual({ queued: false, failure: { error: "Error" } });
    expect(JSON.stringify(outcome)).not.toContain(MARKER);
  });

  it("a batch queue that does not answer is waited for the same two seconds", async () => {
    vi.useFakeTimers();
    h.batchReady = false;
    h.batchAdd.mockImplementation(() => new Promise(() => undefined));

    let outcome: unknown = null;
    const waiting = enqueueKnowledgeRequest(evaluate, batchOptions).then((value) => {
      outcome = value;
    });
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS - 1);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;

    expect(outcome).toEqual({ queued: false, failure: { error: "timeout" } });
  });

  it("after a failure, while the batch queue is not connected, the next batch request is not tried", async () => {
    vi.useFakeTimers();
    h.batchReady = false;
    h.batchAdd.mockImplementation(() => new Promise(() => undefined));
    const first = enqueueKnowledgeRequest(generate, batchOptions);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await first;
    expect(h.batchAdd).toHaveBeenCalledTimes(1);

    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({
      queued: false,
      failure: { error: "queue_unreachable" },
    });
    expect(h.batchAdd).toHaveBeenCalledTimes(1);

    // The pause ends by itself, after the same time.
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_PAUSE_MS);
    const again = enqueueKnowledgeRequest(evaluate, batchOptions);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await again;
    expect(h.batchAdd).toHaveBeenCalledTimes(2);
  });

  it("a batch queue that is connected again is used at once", async () => {
    h.batchReady = false;
    h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
    expect((await enqueueKnowledgeRequest(generate, batchOptions)).queued).toBe(false);
    expect((await enqueueKnowledgeRequest(generate, batchOptions)).queued).toBe(false);
    expect(h.batchAdd).toHaveBeenCalledTimes(1);

    h.batchReady = true;
    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({ queued: true });
    expect(h.batchAdd).toHaveBeenCalledTimes(2);
  });

  it("each queue has its own pause: a batch queue that failed does not hold the requests queue", async () => {
    // The requests queue is not connected either, and yet it is tried: its
    // own last enqueue did not fail.
    h.ready = false;
    h.batchReady = false;
    h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
    expect((await enqueueKnowledgeRequest(evaluate, batchOptions)).queued).toBe(false);

    expect(await enqueueKnowledgeRequest(remove, indexOptions)).toEqual({ queued: true });
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({ queued: true });
    expect(h.add).toHaveBeenCalledTimes(2);
    // And the batch queue is still paused.
    expect(await enqueueKnowledgeRequest(generate, batchOptions)).toEqual({
      queued: false,
      failure: { error: "queue_unreachable" },
    });
    expect(h.batchAdd).toHaveBeenCalledTimes(1);
  });

  it("each queue has its own pause: a requests queue that failed does not hold the batch queue", async () => {
    h.ready = false;
    h.batchReady = false;
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));
    expect((await enqueueKnowledgeRequest(remove, indexOptions)).queued).toBe(false);

    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({ queued: true });
    expect(h.batchAdd).toHaveBeenCalledTimes(1);
    // And the requests queue is still paused.
    expect(await enqueueKnowledgeRequest(suggest, aiOptions)).toEqual({
      queued: false,
      failure: { error: "queue_unreachable" },
    });
    expect(h.add).toHaveBeenCalledTimes(1);
  });

  it("the pause of a queue ends when that queue is connected, whatever the other one is", async () => {
    h.batchReady = false;
    h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
    expect((await enqueueKnowledgeRequest(evaluate, batchOptions)).queued).toBe(false);

    // The requests queue being connected says nothing of the batch queue.
    h.ready = true;
    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({
      queued: false,
      failure: { error: "queue_unreachable" },
    });
    h.batchReady = true;
    expect(await enqueueKnowledgeRequest(evaluate, batchOptions)).toEqual({ queued: true });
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
