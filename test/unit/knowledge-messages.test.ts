/**
 * Unit test: the messages of the two knowledge queues (harness contract
 * 1.3.0), src/integration/knowledge-messages.schema.ts.
 *
 *  - a request of each kind is accepted, and its payload is the one of its
 *    kind;
 *  - the limits of each field, at the limit and one past it;
 *  - every object is closed: an unknown key refuses the message;
 *  - a result is `done` with `result` or `failed` with `error`, never both;
 *  - the per-kind `result` of a done request.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  type IndexDeletePayload,
  type IndexReconcilePayload,
  type IndexUpsertPayload,
  type KnowledgeRequest,
  type KnowledgeResult,
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_KEYWORD_MAX_LENGTH,
  KNOWLEDGE_KEYWORDS_MAX_ITEMS,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_RESULT_STATUSES,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
  KNOWLEDGE_REVISION_MIN,
  indexDeletePayloadSchema,
  indexDeleteResultSchema,
  indexReconcilePayloadSchema,
  indexReconcileResultSchema,
  indexUpsertPayloadSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
} from "@/integration/knowledge-messages.schema.js";

const REQUEST = "00000000-0000-7000-8000-0000000000a1";
const ORGANIZATION = "00000000-0000-7000-8000-0000000000b2";
const ITEM = "00000000-0000-7000-8000-0000000000c3";
const VERSION = "00000000-0000-7000-8000-0000000000d4";

const upsertPayload: IndexUpsertPayload = {
  item_id: ITEM,
  version_id: VERSION,
  revision: 3,
  question: "What are your opening hours?",
  answer: "We open at nine, Monday to Friday.",
  keywords: ["hours", "opening"],
  category: "Service",
  sensitive: false,
};
const deletePayload: IndexDeletePayload = { item_id: ITEM, revision: 4 };
const reconcilePayload: IndexReconcilePayload = { keep: [ITEM] };

const envelope = { request_id: REQUEST, organization_id: ORGANIZATION };

const upsertRequest: KnowledgeRequest = {
  ...envelope,
  kind: "index.upsert",
  payload: upsertPayload,
};
const deleteRequest: KnowledgeRequest = {
  ...envelope,
  kind: "index.delete",
  payload: deletePayload,
};
const reconcileRequest: KnowledgeRequest = {
  ...envelope,
  kind: "index.reconcile",
  payload: reconcilePayload,
};

const doneResult: KnowledgeResult = {
  ...envelope,
  kind: "index.upsert",
  status: "done",
  result: { item_id: ITEM, version_id: VERSION, chunks: 1, reembedded: true, applied: true },
};
const failedResult: KnowledgeResult = {
  ...envelope,
  kind: "index.upsert",
  status: "failed",
  error: { code: "embedding_failed", message: "The embedding could not be computed." },
};

describe("knowledge queues: names, kinds and limits", () => {
  it("has the default queue names of the contract", () => {
    expect(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT).toBe("bevox.knowledge.requests");
    expect(KNOWLEDGE_RESULTS_QUEUE_DEFAULT).toBe("bevox.knowledge.results");
  });

  it("has the kinds, the statuses and the error codes of the contract", () => {
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    expect(KNOWLEDGE_RESULT_STATUSES).toEqual(["done", "failed"]);
    expect(KNOWLEDGE_RESULT_ERROR_CODES).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
    ]);
  });

  it("has the limits of the contract", () => {
    expect({
      question: KNOWLEDGE_QUESTION_MAX_LENGTH,
      answer: KNOWLEDGE_ANSWER_MAX_LENGTH,
      keywords: KNOWLEDGE_KEYWORDS_MAX_ITEMS,
      keyword: KNOWLEDGE_KEYWORD_MAX_LENGTH,
      category: KNOWLEDGE_CATEGORY_MAX_LENGTH,
      keep: KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
      errorMessage: KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
      revisionMin: KNOWLEDGE_REVISION_MIN,
    }).toEqual({
      question: 500,
      answer: 4000,
      keywords: 20,
      keyword: 60,
      category: 80,
      keep: 2000,
      errorMessage: 200,
      revisionMin: 1,
    });
  });
});

describe("knowledge request", () => {
  it.each([
    ["index.upsert", upsertRequest],
    ["index.delete", deleteRequest],
    ["index.reconcile", reconcileRequest],
  ])("accepts a request of kind %s and keeps it as it is", (_kind, request) => {
    const parsed = knowledgeRequestSchema.safeParse(request);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(request);
  });

  it("refuses a kind the contract does not declare", () => {
    expect(
      knowledgeRequestSchema.safeParse({ ...upsertRequest, kind: "index.rebuild" }).success,
    ).toBe(false);
    expect(knowledgeRequestSchema.safeParse({ ...envelope, payload: upsertPayload }).success).toBe(
      false,
    );
  });

  it("checks the payload by the kind: the payload of another kind is refused", () => {
    const cases: Array<[string, unknown]> = [
      ["index.upsert", deletePayload],
      ["index.upsert", reconcilePayload],
      ["index.delete", upsertPayload],
      ["index.delete", reconcilePayload],
      ["index.reconcile", upsertPayload],
      ["index.reconcile", deletePayload],
    ];
    for (const [kind, payload] of cases) {
      expect(
        knowledgeRequestSchema.safeParse({ ...envelope, kind, payload }).success,
        `${kind} with another payload`,
      ).toBe(false);
    }
  });

  it("refuses a request without its payload, or without one of its ids", () => {
    expect(knowledgeRequestSchema.safeParse({ ...envelope, kind: "index.delete" }).success).toBe(
      false,
    );
    expect(
      knowledgeRequestSchema.safeParse({
        organization_id: ORGANIZATION,
        kind: "index.delete",
        payload: deletePayload,
      }).success,
    ).toBe(false);
    expect(
      knowledgeRequestSchema.safeParse({
        request_id: REQUEST,
        kind: "index.delete",
        payload: deletePayload,
      }).success,
    ).toBe(false);
  });

  it("refuses an id that is not a uuid", () => {
    expect(knowledgeRequestSchema.safeParse({ ...deleteRequest, request_id: "abc" }).success).toBe(
      false,
    );
    expect(
      knowledgeRequestSchema.safeParse({ ...deleteRequest, organization_id: "abc" }).success,
    ).toBe(false);
    expect(
      knowledgeRequestSchema.safeParse({
        ...deleteRequest,
        payload: { ...deletePayload, item_id: "abc" },
      }).success,
    ).toBe(false);
  });

  it("refuses an unknown key, in the request and in each payload", () => {
    expect(knowledgeRequestSchema.safeParse({ ...upsertRequest, extra: 1 }).success).toBe(false);
    expect(
      knowledgeRequestSchema.safeParse({
        ...upsertRequest,
        payload: { ...upsertPayload, extra: 1 },
      }).success,
    ).toBe(false);
    expect(
      knowledgeRequestSchema.safeParse({
        ...deleteRequest,
        payload: { ...deletePayload, extra: 1 },
      }).success,
    ).toBe(false);
    expect(
      knowledgeRequestSchema.safeParse({
        ...reconcileRequest,
        payload: { ...reconcilePayload, extra: 1 },
      }).success,
    ).toBe(false);
  });
});

describe("index.upsert payload", () => {
  it("accepts every field at its limit", () => {
    const atLimits: IndexUpsertPayload = {
      ...upsertPayload,
      revision: 1,
      question: "q".repeat(500),
      answer: "a".repeat(4000),
      keywords: Array.from({ length: 20 }, () => "k".repeat(60)),
      category: "c".repeat(80),
      sensitive: true,
    };
    expect(indexUpsertPayloadSchema.safeParse(atLimits).success).toBe(true);
  });

  it("accepts no keyword and no category", () => {
    expect(
      indexUpsertPayloadSchema.safeParse({ ...upsertPayload, keywords: [], category: null })
        .success,
    ).toBe(true);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["a question of 501 characters", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer of 4001 characters", { answer: "a".repeat(4001) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, () => "k") }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword of 61 characters", { keywords: ["k".repeat(61)] }],
    ["an empty category", { category: "" }],
    ["a category of 81 characters", { category: "c".repeat(81) }],
    ["revision 0", { revision: 0 }],
    ["a fractional revision", { revision: 1.5 }],
    ["a revision that is not a number", { revision: "3" }],
    ["sensitive that is not a boolean", { sensitive: "no" }],
  ])("refuses %s", (_label, change) => {
    expect(indexUpsertPayloadSchema.safeParse({ ...upsertPayload, ...change }).success).toBe(false);
  });

  it("refuses a payload that lacks a field: all eight are required", () => {
    for (const key of Object.keys(upsertPayload)) {
      const { [key as keyof IndexUpsertPayload]: _dropped, ...rest } = upsertPayload;
      expect(indexUpsertPayloadSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});

describe("index.delete payload", () => {
  it("carries the item and its revision", () => {
    expect(indexDeletePayloadSchema.safeParse(deletePayload).success).toBe(true);
    expect(indexDeletePayloadSchema.safeParse({ item_id: ITEM }).success).toBe(false);
    expect(indexDeletePayloadSchema.safeParse({ revision: 4 }).success).toBe(false);
  });

  it("refuses a revision below 1 or not whole", () => {
    expect(indexDeletePayloadSchema.safeParse({ item_id: ITEM, revision: 0 }).success).toBe(false);
    expect(indexDeletePayloadSchema.safeParse({ item_id: ITEM, revision: 2.5 }).success).toBe(
      false,
    );
  });
});

describe("index.reconcile payload", () => {
  it("accepts an empty list and a list of 2000 items", () => {
    expect(indexReconcilePayloadSchema.safeParse({ keep: [] }).success).toBe(true);
    expect(
      indexReconcilePayloadSchema.safeParse({ keep: Array.from({ length: 2000 }, () => ITEM) })
        .success,
    ).toBe(true);
  });

  it("refuses 2001 items, an item that is not a uuid, and a missing list", () => {
    expect(
      indexReconcilePayloadSchema.safeParse({ keep: Array.from({ length: 2001 }, () => ITEM) })
        .success,
    ).toBe(false);
    expect(indexReconcilePayloadSchema.safeParse({ keep: ["abc"] }).success).toBe(false);
    expect(indexReconcilePayloadSchema.safeParse({}).success).toBe(false);
  });
});

describe("knowledge result", () => {
  it("accepts a done result and keeps what it carries", () => {
    const parsed = knowledgeResultSchema.safeParse(doneResult);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(doneResult);
  });

  it("accepts a failed result with its code and sentence", () => {
    const parsed = knowledgeResultSchema.safeParse(failedResult);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(failedResult);
  });

  it.each(KNOWLEDGE_REQUEST_KINDS)("accepts a result of kind %s", (kind) => {
    expect(knowledgeResultSchema.safeParse({ ...doneResult, kind }).success).toBe(true);
  });

  it.each(KNOWLEDGE_RESULT_ERROR_CODES)("accepts the error code %s", (code) => {
    expect(
      knowledgeResultSchema.safeParse({ ...failedResult, error: { code, message: "x" } }).success,
    ).toBe(true);
  });

  it("keeps a key a later harness adds to the result of a done request", () => {
    const parsed = knowledgeResultSchema.safeParse({
      ...doneResult,
      result: { ...doneResult.result, future_field: 1 },
    });
    expect(parsed.success).toBe(true);
  });

  it("done carries result and never error; failed carries error and never result", () => {
    const { result: _result, ...doneWithoutResult } = doneResult;
    const { error: _error, ...failedWithoutError } = failedResult;
    expect(knowledgeResultSchema.safeParse(doneWithoutResult).success).toBe(false);
    expect(knowledgeResultSchema.safeParse(failedWithoutError).success).toBe(false);
    expect(
      knowledgeResultSchema.safeParse({ ...doneResult, error: failedResult.error }).success,
    ).toBe(false);
    expect(
      knowledgeResultSchema.safeParse({ ...failedResult, result: doneResult.result }).success,
    ).toBe(false);
  });

  it("refuses a status, a kind or an error code the contract does not declare", () => {
    expect(knowledgeResultSchema.safeParse({ ...doneResult, status: "pending" }).success).toBe(
      false,
    );
    expect(knowledgeResultSchema.safeParse({ ...doneResult, kind: "index.rebuild" }).success).toBe(
      false,
    );
    expect(
      knowledgeResultSchema.safeParse({
        ...failedResult,
        error: { code: "out_of_memory", message: "x" },
      }).success,
    ).toBe(false);
  });

  it("refuses an error sentence that is empty or longer than 200 characters", () => {
    const withMessage = (message: string) =>
      knowledgeResultSchema.safeParse({
        ...failedResult,
        error: { code: "internal", message },
      }).success;
    expect(withMessage("x".repeat(200))).toBe(true);
    expect(withMessage("")).toBe(false);
    expect(withMessage("x".repeat(201))).toBe(false);
  });

  it("refuses an unknown key, in the result envelope and in the error", () => {
    expect(knowledgeResultSchema.safeParse({ ...doneResult, extra: 1 }).success).toBe(false);
    expect(knowledgeResultSchema.safeParse({ ...failedResult, extra: 1 }).success).toBe(false);
    expect(
      knowledgeResultSchema.safeParse({
        ...failedResult,
        error: { ...failedResult.error, detail: "x" },
      }).success,
    ).toBe(false);
  });

  it("refuses a result without the ids or the kind of its request", () => {
    for (const key of ["request_id", "organization_id", "kind"] as const) {
      const { [key]: _dropped, ...rest } = doneResult;
      expect(knowledgeResultSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});

describe("result of a done request, by kind", () => {
  it("index.upsert: the item, its version, the chunks, and whether it was applied", () => {
    const result = {
      item_id: ITEM,
      version_id: VERSION,
      chunks: 0,
      reembedded: false,
      applied: false,
    };
    expect(indexUpsertResultSchema.safeParse(result).success).toBe(true);
    expect(indexUpsertResultSchema.safeParse({ ...result, chunks: -1 }).success).toBe(false);
    expect(indexUpsertResultSchema.safeParse({ ...result, chunks: 1.5 }).success).toBe(false);
    expect(indexUpsertResultSchema.safeParse({ ...result, extra: 1 }).success).toBe(false);
    const { applied: _applied, ...withoutApplied } = result;
    expect(indexUpsertResultSchema.safeParse(withoutApplied).success).toBe(false);
  });

  it("index.delete: the item, whether something was deleted, and whether it was applied", () => {
    const result = { item_id: ITEM, deleted: true, applied: true };
    expect(indexDeleteResultSchema.safeParse(result).success).toBe(true);
    expect(indexDeleteResultSchema.safeParse({ ...result, deleted: 1 }).success).toBe(false);
    expect(indexDeleteResultSchema.safeParse({ ...result, extra: 1 }).success).toBe(false);
    expect(indexDeleteResultSchema.safeParse({ item_id: ITEM, deleted: true }).success).toBe(false);
  });

  it("index.reconcile: how many documents were removed", () => {
    expect(indexReconcileResultSchema.safeParse({ deleted: 0 }).success).toBe(true);
    expect(indexReconcileResultSchema.safeParse({ deleted: 12 }).success).toBe(true);
    expect(indexReconcileResultSchema.safeParse({ deleted: -1 }).success).toBe(false);
    expect(indexReconcileResultSchema.safeParse({ deleted: 0, extra: 1 }).success).toBe(false);
    expect(indexReconcileResultSchema.safeParse({}).success).toBe(false);
  });
});
