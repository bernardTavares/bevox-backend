/**
 * Unit test: the messages of the two knowledge queues (harness contract
 * 1.4.0), src/integration/knowledge-messages.schema.ts.
 *
 *  - a request of each kind is accepted, and its payload is the one of its
 *    kind: the three that keep the search copy (`index.*`) and the three
 *    that call a model (`ai.*`);
 *  - the limits of each field, at the limit and one past it;
 *  - every object is closed: an unknown key refuses the message;
 *  - a result is `done` with `result` or `failed` with `error`, never both,
 *    and may say what a model consumed (`usage`);
 *  - the per-kind `result` of a done request.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  type AiSuggestAnswerPayload,
  type AiSuggestAnswerResult,
  type AiTriagePayload,
  type AiTriageResult,
  type AiValidatePayload,
  type AiValidateResult,
  type IndexDeletePayload,
  type IndexReconcilePayload,
  type IndexUpsertPayload,
  type KnowledgeRequest,
  type KnowledgeResult,
  type KnowledgeUsage,
  KNOWLEDGE_AI_REQUEST_KINDS,
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_CURRENCY_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_FINDING_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_FINDING_TYPES,
  KNOWLEDGE_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_INDEX_ERROR_CODES,
  KNOWLEDGE_INDEX_REQUEST_KINDS,
  KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH,
  KNOWLEDGE_KEYWORD_MAX_LENGTH,
  KNOWLEDGE_KEYWORDS_MAX_ITEMS,
  KNOWLEDGE_LLM_ERROR_CODES,
  KNOWLEDGE_LOCALE_MAX_LENGTH,
  KNOWLEDGE_LOCALE_MIN_LENGTH,
  KNOWLEDGE_MISSING_MAX_ITEMS,
  KNOWLEDGE_MISSING_MAX_LENGTH,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_RESULT_STATUSES,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
  KNOWLEDGE_REVISION_MIN,
  KNOWLEDGE_SERVICE_NAME_MAX_LENGTH,
  KNOWLEDGE_SERVICES_MAX_ITEMS,
  KNOWLEDGE_SUGGESTION_MAX_LENGTH,
  KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS,
  KNOWLEDGE_TRIAGE_DISCARD_REASONS,
  KNOWLEDGE_TRIAGE_OUTCOMES,
  KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH,
  KNOWLEDGE_USAGE_MODEL_MAX_LENGTH,
  KNOWLEDGE_USED_ITEMS_MAX_ITEMS,
  KNOWLEDGE_VALIDATE_COMPARED_MAX,
  KNOWLEDGE_VALIDATE_VERDICTS,
  aiSuggestAnswerPayloadSchema,
  aiSuggestAnswerResultSchema,
  aiTriagePayloadSchema,
  aiTriageResultSchema,
  aiValidatePayloadSchema,
  aiValidateResultSchema,
  indexDeletePayloadSchema,
  indexDeleteResultSchema,
  indexReconcilePayloadSchema,
  indexReconcileResultSchema,
  indexUpsertPayloadSchema,
  indexUpsertResultSchema,
  isKnowledgeAiKind,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  knowledgeUsageSchema,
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

const suggestPayload: AiSuggestAnswerPayload = {
  question: "Do you open on Saturdays?",
  category: "Service",
  locale: "en-US",
  instructions: "Answer in a friendly and short way.",
  services: [{ name: "Consultation", duration_minutes: 30, price_amount: 120.5, currency: "USD" }],
};
const validatePayload: AiValidatePayload = {
  item_id: ITEM,
  version_id: VERSION,
  question: "What are your opening hours?",
  answer: "We open at nine, Monday to Friday.",
  category: "Service",
  keywords: ["hours", "opening"],
  sensitive: false,
  locale: "en-US",
};
const triagePayload: AiTriagePayload = {
  text: "u open saturday?",
  locale: "en-US",
  candidates: [{ item_id: ITEM, question: "Do you open on weekends?" }],
};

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
const suggestRequest: KnowledgeRequest = {
  ...envelope,
  kind: "ai.suggest_answer",
  payload: suggestPayload,
};
const validateRequest: KnowledgeRequest = {
  ...envelope,
  kind: "ai.validate",
  payload: validatePayload,
};
const triageRequest: KnowledgeRequest = {
  ...envelope,
  kind: "ai.triage",
  payload: triagePayload,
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

const usage: KnowledgeUsage = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "example/model-small",
};
const suggestResult: AiSuggestAnswerResult = {
  suggestion: "Yes, we open on Saturdays, from nine to one.",
  missing: ["Opening hours on holidays"],
  used_item_ids: [ITEM],
  compared: 4,
};
const finding = {
  type: "contradiction",
  item_id: ITEM,
  explanation: "The published item says there is no service on Saturdays.",
} as const;
const consistentResult: AiValidateResult = { verdict: "consistent", compared: 6, findings: [] };
const findingsResult: AiValidateResult = { verdict: "findings", compared: 6, findings: [finding] };
const matchResult: AiTriageResult = { outcome: "match", item_id: ITEM };
const newResult: AiTriageResult = {
  outcome: "new",
  question: "Do you open on Saturdays?",
  category: "Service",
};
const discardResult: AiTriageResult = { outcome: "discard", reason: "not_a_question" };

describe("knowledge queues: names, kinds and limits", () => {
  it("has the default queue names of the contract", () => {
    expect(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT).toBe("bevox.knowledge.requests");
    expect(KNOWLEDGE_RESULTS_QUEUE_DEFAULT).toBe("bevox.knowledge.results");
  });

  it("has the kinds, the statuses and the error codes of the contract", () => {
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([
      "index.upsert",
      "index.delete",
      "index.reconcile",
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
    ]);
    expect(KNOWLEDGE_RESULT_STATUSES).toEqual(["done", "failed"]);
    expect(KNOWLEDGE_RESULT_ERROR_CODES).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]);
  });

  it("tells the kinds that keep the search copy from the ones that call a model", () => {
    expect(KNOWLEDGE_INDEX_REQUEST_KINDS).toEqual([
      "index.upsert",
      "index.delete",
      "index.reconcile",
    ]);
    expect(KNOWLEDGE_AI_REQUEST_KINDS).toEqual(["ai.suggest_answer", "ai.validate", "ai.triage"]);
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([
      ...KNOWLEDGE_INDEX_REQUEST_KINDS,
      ...KNOWLEDGE_AI_REQUEST_KINDS,
    ]);
    for (const kind of KNOWLEDGE_INDEX_REQUEST_KINDS) expect(isKnowledgeAiKind(kind)).toBe(false);
    for (const kind of KNOWLEDGE_AI_REQUEST_KINDS) expect(isKnowledgeAiKind(kind)).toBe(true);
  });

  it("tells the codes any request can fail with from the two of a model call", () => {
    expect(KNOWLEDGE_INDEX_ERROR_CODES).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
    ]);
    expect(KNOWLEDGE_LLM_ERROR_CODES).toEqual(["llm_failed", "llm_invalid_output"]);
    expect(KNOWLEDGE_RESULT_ERROR_CODES).toEqual([
      ...KNOWLEDGE_INDEX_ERROR_CODES,
      ...KNOWLEDGE_LLM_ERROR_CODES,
    ]);
  });

  it("has the vocabularies of the results of the tasks that call a model", () => {
    expect(KNOWLEDGE_VALIDATE_VERDICTS).toEqual(["consistent", "findings"]);
    expect(KNOWLEDGE_FINDING_TYPES).toEqual(["contradiction", "overlap", "ambiguity"]);
    expect(KNOWLEDGE_TRIAGE_OUTCOMES).toEqual(["match", "new", "discard"]);
    expect(KNOWLEDGE_TRIAGE_DISCARD_REASONS).toEqual([
      "not_a_question",
      "personal_data",
      "unclear",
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

  it("has the limits of the tasks that call a model", () => {
    expect({
      localeMin: KNOWLEDGE_LOCALE_MIN_LENGTH,
      localeMax: KNOWLEDGE_LOCALE_MAX_LENGTH,
      instructions: KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH,
      services: KNOWLEDGE_SERVICES_MAX_ITEMS,
      serviceName: KNOWLEDGE_SERVICE_NAME_MAX_LENGTH,
      currency: KNOWLEDGE_CURRENCY_LENGTH,
      triageText: KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH,
      candidates: KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS,
      suggestion: KNOWLEDGE_SUGGESTION_MAX_LENGTH,
      missing: KNOWLEDGE_MISSING_MAX_ITEMS,
      missingLength: KNOWLEDGE_MISSING_MAX_LENGTH,
      usedItems: KNOWLEDGE_USED_ITEMS_MAX_ITEMS,
      compared: KNOWLEDGE_VALIDATE_COMPARED_MAX,
      findings: KNOWLEDGE_FINDINGS_MAX_ITEMS,
      explanation: KNOWLEDGE_FINDING_EXPLANATION_MAX_LENGTH,
      model: KNOWLEDGE_USAGE_MODEL_MAX_LENGTH,
    }).toEqual({
      localeMin: 2,
      localeMax: 35,
      instructions: 8000,
      services: 50,
      serviceName: 200,
      currency: 3,
      triageText: 1000,
      candidates: 200,
      suggestion: 4000,
      missing: 5,
      missingLength: 200,
      usedItems: 5,
      compared: 20,
      findings: 20,
      explanation: 500,
      model: 120,
    });
  });
});

describe("knowledge request", () => {
  it.each([
    ["index.upsert", upsertRequest],
    ["index.delete", deleteRequest],
    ["index.reconcile", reconcileRequest],
    ["ai.suggest_answer", suggestRequest],
    ["ai.validate", validateRequest],
    ["ai.triage", triageRequest],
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
    const payloads: Array<[string, unknown]> = [
      ["index.upsert", upsertPayload],
      ["index.delete", deletePayload],
      ["index.reconcile", reconcilePayload],
      ["ai.suggest_answer", suggestPayload],
      ["ai.validate", validatePayload],
      ["ai.triage", triagePayload],
    ];
    expect(payloads.map(([kind]) => kind)).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    for (const [kind] of payloads) {
      for (const [other, payload] of payloads) {
        expect(
          knowledgeRequestSchema.safeParse({ ...envelope, kind, payload }).success,
          `${kind} with the payload of ${other}`,
        ).toBe(kind === other);
      }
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
    for (const request of [suggestRequest, validateRequest, triageRequest]) {
      expect(knowledgeRequestSchema.safeParse({ ...request, extra: 1 }).success).toBe(false);
      expect(
        knowledgeRequestSchema.safeParse({ ...request, payload: { ...request.payload, extra: 1 } })
          .success,
        `${request.kind} with an unknown key in the payload`,
      ).toBe(false);
    }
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

describe("ai.suggest_answer payload", () => {
  const service = suggestPayload.services[0]!;

  it("accepts every field at its limit", () => {
    const atLimits: AiSuggestAnswerPayload = {
      question: "q".repeat(500),
      category: "c".repeat(80),
      locale: "l".repeat(35),
      instructions: "i".repeat(8000),
      services: Array.from({ length: 50 }, () => ({
        name: "n".repeat(200),
        duration_minutes: 0,
        price_amount: 0,
        currency: "USD",
      })),
    };
    expect(aiSuggestAnswerPayloadSchema.safeParse(atLimits).success).toBe(true);
  });

  it("accepts no category, empty instructions, no service and a service without a price", () => {
    expect(
      aiSuggestAnswerPayloadSchema.safeParse({
        ...suggestPayload,
        category: null,
        locale: "pt",
        instructions: "",
        services: [],
      }).success,
    ).toBe(true);
    expect(
      aiSuggestAnswerPayloadSchema.safeParse({
        ...suggestPayload,
        services: [{ ...service, price_amount: null }],
      }).success,
    ).toBe(true);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["a question of 501 characters", { question: "q".repeat(501) }],
    ["an empty category", { category: "" }],
    ["a category of 81 characters", { category: "c".repeat(81) }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale of 36 characters", { locale: "l".repeat(36) }],
    ["instructions of 8001 characters", { instructions: "i".repeat(8001) }],
    ["instructions that are null", { instructions: null }],
    ["51 services", { services: Array.from({ length: 51 }, () => service) }],
    ["a service without a name", { services: [{ ...service, name: "" }] }],
    ["a service name of 201 characters", { services: [{ ...service, name: "n".repeat(201) }] }],
    ["a negative duration", { services: [{ ...service, duration_minutes: -1 }] }],
    ["a fractional duration", { services: [{ ...service, duration_minutes: 30.5 }] }],
    ["a negative price", { services: [{ ...service, price_amount: -0.01 }] }],
    ["a price that is a text", { services: [{ ...service, price_amount: "120.50" }] }],
    ["a currency of 2 characters", { services: [{ ...service, currency: "US" }] }],
    ["a currency of 4 characters", { services: [{ ...service, currency: "USDX" }] }],
    ["an unknown key in a service", { services: [{ ...service, extra: 1 }] }],
  ])("refuses %s", (_label, change) => {
    expect(aiSuggestAnswerPayloadSchema.safeParse({ ...suggestPayload, ...change }).success).toBe(
      false,
    );
  });

  it("refuses a payload that lacks a field: all five are required, and the four of a service", () => {
    for (const key of Object.keys(suggestPayload)) {
      const { [key as keyof AiSuggestAnswerPayload]: _dropped, ...rest } = suggestPayload;
      expect(aiSuggestAnswerPayloadSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
    for (const key of Object.keys(service)) {
      const { [key as keyof typeof service]: _dropped, ...rest } = service;
      expect(
        aiSuggestAnswerPayloadSchema.safeParse({ ...suggestPayload, services: [rest] }).success,
        `a service without ${key}`,
      ).toBe(false);
    }
  });
});

describe("ai.validate payload", () => {
  it("accepts every field at its limit", () => {
    const atLimits: AiValidatePayload = {
      ...validatePayload,
      question: "q".repeat(500),
      answer: "a".repeat(4000),
      category: "c".repeat(80),
      keywords: Array.from({ length: 20 }, () => "k".repeat(60)),
      sensitive: true,
      locale: "l".repeat(35),
    };
    expect(aiValidatePayloadSchema.safeParse(atLimits).success).toBe(true);
  });

  it("accepts a version without an answer, a category or a keyword", () => {
    expect(
      aiValidatePayloadSchema.safeParse({
        ...validatePayload,
        answer: null,
        category: null,
        keywords: [],
        locale: "pt",
      }).success,
    ).toBe(true);
  });

  it.each([
    ["an item id that is not a uuid", { item_id: "abc" }],
    ["a version id that is not a uuid", { version_id: "abc" }],
    ["an empty question", { question: "" }],
    ["a question of 501 characters", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer of 4001 characters", { answer: "a".repeat(4001) }],
    ["an empty category", { category: "" }],
    ["a category of 81 characters", { category: "c".repeat(81) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, () => "k") }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword of 61 characters", { keywords: ["k".repeat(61)] }],
    ["sensitive that is not a boolean", { sensitive: "no" }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale of 36 characters", { locale: "l".repeat(36) }],
    // The request does not touch the search copy: it carries no revision.
    ["a revision", { revision: 3 }],
  ])("refuses %s", (_label, change) => {
    expect(aiValidatePayloadSchema.safeParse({ ...validatePayload, ...change }).success).toBe(
      false,
    );
  });

  it("refuses a payload that lacks a field: all eight are required", () => {
    for (const key of Object.keys(validatePayload)) {
      const { [key as keyof AiValidatePayload]: _dropped, ...rest } = validatePayload;
      expect(aiValidatePayloadSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});

describe("ai.triage payload", () => {
  const candidate = triagePayload.candidates[0]!;

  it("accepts every field at its limit", () => {
    const atLimits: AiTriagePayload = {
      text: "t".repeat(1000),
      locale: "l".repeat(35),
      candidates: Array.from({ length: 200 }, () => ({ item_id: ITEM, question: "q".repeat(500) })),
    };
    expect(aiTriagePayloadSchema.safeParse(atLimits).success).toBe(true);
  });

  it("accepts a search with no candidate", () => {
    expect(
      aiTriagePayloadSchema.safeParse({ ...triagePayload, locale: "pt", candidates: [] }).success,
    ).toBe(true);
  });

  it.each([
    ["an empty text", { text: "" }],
    ["a text of 1001 characters", { text: "t".repeat(1001) }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale of 36 characters", { locale: "l".repeat(36) }],
    ["201 candidates", { candidates: Array.from({ length: 201 }, () => candidate) }],
    ["a candidate whose id is not a uuid", { candidates: [{ ...candidate, item_id: "abc" }] }],
    ["a candidate without a question", { candidates: [{ ...candidate, question: "" }] }],
    [
      "a candidate question of 501 characters",
      { candidates: [{ ...candidate, question: "q".repeat(501) }] },
    ],
    ["an unknown key in a candidate", { candidates: [{ ...candidate, answer: "x" }] }],
    ["a candidate without its id", { candidates: [{ question: candidate.question }] }],
  ])("refuses %s", (_label, change) => {
    expect(aiTriagePayloadSchema.safeParse({ ...triagePayload, ...change }).success).toBe(false);
  });

  it("refuses a payload that lacks a field: all three are required", () => {
    for (const key of Object.keys(triagePayload)) {
      const { [key as keyof AiTriagePayload]: _dropped, ...rest } = triagePayload;
      expect(aiTriagePayloadSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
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

  it("accepts the two codes of a model call on a failed result (1.4.0)", () => {
    for (const code of ["llm_failed", "llm_invalid_output"] as const) {
      const failed: KnowledgeResult = {
        ...envelope,
        kind: "ai.validate",
        status: "failed",
        error: { code, message: "The model could not be called." },
      };
      const parsed = knowledgeResultSchema.safeParse(failed);
      expect(parsed.success, code).toBe(true);
      expect(parsed.data).toEqual(failed);
    }
  });

  it("carries the result of a task that calls a model as it came", () => {
    const results: Array<[KnowledgeResult["kind"], Record<string, unknown>]> = [
      ["ai.suggest_answer", suggestResult],
      ["ai.validate", findingsResult],
      ["ai.triage", newResult],
    ];
    for (const [kind, result] of results) {
      const done: KnowledgeResult = { ...envelope, kind, status: "done", result, usage };
      const parsed = knowledgeResultSchema.safeParse(done);
      expect(parsed.success, kind).toBe(true);
      expect(parsed.data).toEqual(done);
    }
  });
});

describe("usage of a result (1.4.0)", () => {
  const done: KnowledgeResult = {
    ...envelope,
    kind: "ai.suggest_answer",
    status: "done",
    result: suggestResult,
  };
  const failed: KnowledgeResult = {
    ...envelope,
    kind: "ai.suggest_answer",
    status: "failed",
    error: { code: "llm_invalid_output", message: "The model answered outside the format." },
  };

  it("goes with done and with failed, and is kept", () => {
    for (const result of [done, failed]) {
      const parsed = knowledgeResultSchema.safeParse({ ...result, usage });
      expect(parsed.success, result.status).toBe(true);
      expect(parsed.data).toEqual({ ...result, usage });
    }
  });

  it("is optional: a result without it is accepted, and gains no key", () => {
    for (const result of [done, failed, doneResult, failedResult]) {
      const parsed = knowledgeResultSchema.safeParse(result);
      expect(parsed.success, `${result.kind} ${result.status}`).toBe(true);
      expect(parsed.data).not.toHaveProperty("usage");
    }
  });

  it("accepts zero tokens, a cost that is not known and a model name of 120 characters", () => {
    const atLimits: KnowledgeUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cost_usd_micros: null,
      model: "m".repeat(120),
    };
    expect(knowledgeUsageSchema.safeParse(atLimits).success).toBe(true);
    expect(knowledgeUsageSchema.safeParse({ ...usage, cost_usd_micros: 0 }).success).toBe(true);
    expect(knowledgeResultSchema.safeParse({ ...done, usage: atLimits }).success).toBe(true);
  });

  it.each([
    ["negative input tokens", { input_tokens: -1 }],
    ["fractional input tokens", { input_tokens: 1.5 }],
    ["negative output tokens", { output_tokens: -1 }],
    ["fractional output tokens", { output_tokens: 0.5 }],
    ["a negative cost", { cost_usd_micros: -1 }],
    ["a fractional cost", { cost_usd_micros: 230.5 }],
    ["an empty model", { model: "" }],
    ["a model name of 121 characters", { model: "m".repeat(121) }],
    ["an unknown key", { total_tokens: 1285 }],
  ])("refuses %s, alone and inside a result", (_label, change) => {
    const changed = { ...usage, ...change };
    expect(knowledgeUsageSchema.safeParse(changed).success).toBe(false);
    expect(knowledgeResultSchema.safeParse({ ...done, usage: changed }).success).toBe(false);
    expect(knowledgeResultSchema.safeParse({ ...failed, usage: changed }).success).toBe(false);
  });

  it("refuses a usage that lacks a field: all four are required", () => {
    for (const key of Object.keys(usage)) {
      const { [key as keyof KnowledgeUsage]: _dropped, ...rest } = usage;
      expect(knowledgeUsageSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
    expect(knowledgeResultSchema.safeParse({ ...done, usage: null }).success).toBe(false);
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

describe("result of a done ai.suggest_answer", () => {
  it("accepts the suggestion, what was missing, the items it used and how many it read", () => {
    const parsed = aiSuggestAnswerResultSchema.safeParse(suggestResult);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(suggestResult);
  });

  it("accepts every field at its limit, and the empty lists", () => {
    const atLimits: AiSuggestAnswerResult = {
      suggestion: "s".repeat(4000),
      missing: Array.from({ length: 5 }, () => "m".repeat(200)),
      used_item_ids: Array.from({ length: 5 }, () => ITEM),
      compared: 0,
    };
    expect(aiSuggestAnswerResultSchema.safeParse(atLimits).success).toBe(true);
    expect(
      aiSuggestAnswerResultSchema.safeParse({ ...suggestResult, missing: [], used_item_ids: [] })
        .success,
    ).toBe(true);
  });

  it.each([
    ["an empty suggestion", { suggestion: "" }],
    ["a suggestion of 4001 characters", { suggestion: "s".repeat(4001) }],
    ["6 missing pieces", { missing: Array.from({ length: 6 }, () => "m") }],
    ["an empty missing piece", { missing: [""] }],
    ["a missing piece of 201 characters", { missing: ["m".repeat(201)] }],
    ["6 used items", { used_item_ids: Array.from({ length: 6 }, () => ITEM) }],
    ["a used item that is not a uuid", { used_item_ids: ["abc"] }],
    ["a negative count", { compared: -1 }],
    ["a fractional count", { compared: 1.5 }],
    ["an unknown key", { confidence: 0.9 }],
  ])("refuses %s", (_label, change) => {
    expect(aiSuggestAnswerResultSchema.safeParse({ ...suggestResult, ...change }).success).toBe(
      false,
    );
  });

  it("refuses a result that lacks a field: all four are required", () => {
    for (const key of Object.keys(suggestResult)) {
      const { [key as keyof AiSuggestAnswerResult]: _dropped, ...rest } = suggestResult;
      expect(aiSuggestAnswerResultSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});

describe("result of a done ai.validate", () => {
  it("accepts consistent with no finding, and findings with at least one", () => {
    for (const result of [consistentResult, findingsResult]) {
      const parsed = aiValidateResultSchema.safeParse(result);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(parsed.data).toEqual(result);
    }
  });

  it("refuses the two impossible combinations", () => {
    // Nothing to point out, and yet a finding.
    expect(
      aiValidateResultSchema.safeParse({ verdict: "consistent", compared: 6, findings: [finding] })
        .success,
    ).toBe(false);
    // Findings, and none listed.
    expect(
      aiValidateResultSchema.safeParse({ verdict: "findings", compared: 6, findings: [] }).success,
    ).toBe(false);
  });

  it.each(KNOWLEDGE_FINDING_TYPES)("accepts a finding of type %s", (type) => {
    expect(
      aiValidateResultSchema.safeParse({ ...findingsResult, findings: [{ ...finding, type }] })
        .success,
    ).toBe(true);
  });

  it("accepts the limits: compared from 0 to 20, 20 findings, an explanation of 500 characters", () => {
    expect(aiValidateResultSchema.safeParse({ ...consistentResult, compared: 0 }).success).toBe(
      true,
    );
    expect(
      aiValidateResultSchema.safeParse({
        verdict: "findings",
        compared: 20,
        findings: Array.from({ length: 20 }, () => ({
          ...finding,
          explanation: "e".repeat(500),
        })),
      }).success,
    ).toBe(true);
  });

  it.each([
    ["an unknown verdict", { verdict: "inconsistent" }],
    ["a negative count", { compared: -1 }],
    ["a count of 21", { compared: 21 }],
    ["a fractional count", { compared: 2.5 }],
    ["21 findings", { findings: Array.from({ length: 21 }, () => finding) }],
    ["an unknown finding type", { findings: [{ ...finding, type: "typo" }] }],
    ["a finding whose item is not a uuid", { findings: [{ ...finding, item_id: "abc" }] }],
    ["a finding without an explanation", { findings: [{ ...finding, explanation: "" }] }],
    [
      "an explanation of 501 characters",
      { findings: [{ ...finding, explanation: "e".repeat(501) }] },
    ],
    ["a finding without its item", { findings: [{ type: "overlap", explanation: "x" }] }],
    ["an unknown key in a finding", { findings: [{ ...finding, severity: "high" }] }],
    ["an unknown key", { summary: "x" }],
  ])("refuses %s", (_label, change) => {
    expect(aiValidateResultSchema.safeParse({ ...findingsResult, ...change }).success).toBe(false);
  });

  it("refuses a result that lacks a field: all three are required", () => {
    for (const result of [consistentResult, findingsResult]) {
      for (const key of Object.keys(result)) {
        const { [key as keyof AiValidateResult]: _dropped, ...rest } = result;
        expect(
          aiValidateResultSchema.safeParse(rest).success,
          `${result.verdict} without ${key}`,
        ).toBe(false);
      }
    }
  });
});

describe("result of a done ai.triage", () => {
  it.each([
    ["match: the candidate that asks the same", matchResult],
    ["new: a clean question and its category", newResult],
    ["new: a clean question without a category", { ...newResult, category: null }],
    ["discard: why", discardResult],
  ])("accepts %s", (_label, result) => {
    const parsed = aiTriageResultSchema.safeParse(result);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(result);
  });

  it.each(KNOWLEDGE_TRIAGE_DISCARD_REASONS)("accepts a discard for %s", (reason) => {
    expect(aiTriageResultSchema.safeParse({ outcome: "discard", reason }).success).toBe(true);
  });

  it("accepts a new question and its category at their limits", () => {
    expect(
      aiTriageResultSchema.safeParse({
        outcome: "new",
        question: "q".repeat(500),
        category: "c".repeat(80),
      }).success,
    ).toBe(true);
  });

  it.each([
    ["an unknown outcome", { outcome: "merge", item_id: ITEM }],
    ["no outcome", { item_id: ITEM }],
    ["a match without its item", { outcome: "match" }],
    ["a match whose item is not a uuid", { outcome: "match", item_id: "abc" }],
    ["a match with the fields of a new question", { ...matchResult, question: "x" }],
    ["a new question that is empty", { ...newResult, question: "" }],
    ["a new question of 501 characters", { ...newResult, question: "q".repeat(501) }],
    ["a new question with an empty category", { ...newResult, category: "" }],
    ["a new question with a category of 81 characters", { ...newResult, category: "c".repeat(81) }],
    ["a new question without the category key", { outcome: "new", question: "x" }],
    ["a new question with an item", { ...newResult, item_id: ITEM }],
    ["a discard without a reason", { outcome: "discard" }],
    ["a discard for an unknown reason", { outcome: "discard", reason: "spam" }],
    ["a discard with a question", { ...discardResult, question: "x" }],
  ])("refuses %s", (_label, result) => {
    expect(aiTriageResultSchema.safeParse(result).success).toBe(false);
  });
});
