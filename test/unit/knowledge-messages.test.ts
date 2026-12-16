/**
 * Unit test: the messages of the knowledge queues (harness contract 1.5.0),
 * src/integration/knowledge-messages.schema.ts.
 *
 *  - a request of each kind is accepted, and its payload is the one of its
 *    kind: the three that keep the search copy (`index.*`), the three short
 *    ones that call a model (`ai.*`) and the two long ones of the batch
 *    queue (`ai.generate_questions`, `ai.evaluate`);
 *  - the limits of each field, at the limit and one past it;
 *  - every object is closed: an unknown key refuses the message;
 *  - a result is `done` with `result` or `failed` with `error`, never both,
 *    and may say what a model consumed (`usage`);
 *  - the per-kind `result` of a done request;
 *  - the rules the contract states in words: a generation asks for
 *    something and for at most 300 questions, a round names no question and
 *    no changed item twice, a reference goes with an expected answer, only
 *    a review round carries changes, and what an entry of a round's result
 *    may hold.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import { DispatchPayloadSchema } from "@/integration/harness-dispatch.schema.js";
import {
  type AiEvaluateChange,
  type AiEvaluatePayload,
  type AiEvaluateQuestion,
  type AiEvaluateResult,
  type AiEvaluateResultEntry,
  type AiGenerateQuestionsPayload,
  type AiGenerateQuestionsResult,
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
  KNOWLEDGE_BATCH_QUEUE_DEFAULT,
  KNOWLEDGE_BATCH_REQUEST_KINDS,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_CURRENCY_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_EXPECTATIONS,
  KNOWLEDGE_EVALUATE_HANDOFF_CAUSES,
  KNOWLEDGE_EVALUATE_MODES,
  KNOWLEDGE_EVALUATE_OUTCOMES,
  KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_SCORE_MAX,
  KNOWLEDGE_FINDING_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_FINDING_TYPES,
  KNOWLEDGE_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
  KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
  KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
  KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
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
  aiEvaluateChangeSchema,
  aiEvaluatePayloadSchema,
  aiEvaluateQuestionSchema,
  aiEvaluateResultEntrySchema,
  aiEvaluateResultSchema,
  aiGeneratedQuestionSchema,
  aiGenerateQuestionsPayloadSchema,
  aiGenerateQuestionsResultSchema,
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
  isKnowledgeBatchKind,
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

const QUESTION_ID = "00000000-0000-7000-8000-0000000000e5";
const OTHER_QUESTION_ID = "00000000-0000-7000-8000-0000000000f6";
/** A valid id, a different one for each number. */
const idOf = (n: number): string => `00000000-0000-7000-9000-${n.toString(16).padStart(12, "0")}`;

const generateItem: AiGenerateQuestionsPayload["items"][number] = {
  item_id: ITEM,
  question: "What are your opening hours?",
  answer: "We open at nine, Monday to Friday.",
  sensitive: false,
  want: 3,
  existing: ["What time do you open?"],
};
const generatePayload: AiGenerateQuestionsPayload = {
  locale: "en-US",
  items: [generateItem],
  off_base: { want: 2, existing: ["Do you sell gift cards?"] },
};
const agentConfig: AiEvaluatePayload["agent_config"] = {
  default_model: "example/model-small",
  system_prompt: "You are the assistant of a clinic.",
};
const answerQuestion: AiEvaluateQuestion = {
  question_id: QUESTION_ID,
  text: "What time do you open?",
  expect: "answer",
  reference: "We open at nine, Monday to Friday.",
  item_id: ITEM,
};
const handoffQuestion: AiEvaluateQuestion = {
  question_id: OTHER_QUESTION_ID,
  text: "Do you sell gift cards?",
  expect: "handoff",
  reference: null,
  item_id: null,
};
const change: AiEvaluateChange = {
  item_id: ITEM,
  version_id: VERSION,
  question: "What are your opening hours?",
  answer: "We open at nine, Monday to Saturday.",
  keywords: ["hours", "opening"],
  category: "Service",
  sensitive: false,
};
const fullPayload: AiEvaluatePayload = {
  mode: "full",
  locale: "en-US",
  agent_config: agentConfig,
  questions: [answerQuestion, handoffQuestion],
};
const reviewPayload: AiEvaluatePayload = {
  mode: "review",
  locale: "en-US",
  agent_config: agentConfig,
  questions: [answerQuestion, handoffQuestion],
  changes: [change],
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
const generateRequest: KnowledgeRequest = {
  ...envelope,
  kind: "ai.generate_questions",
  payload: generatePayload,
};
const evaluateRequest: KnowledgeRequest = {
  ...envelope,
  kind: "ai.evaluate",
  payload: reviewPayload,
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
const generateResult: AiGenerateQuestionsResult = {
  questions: [
    { text: "Which days are you open?", item_id: ITEM },
    { text: "Do you accept cryptocurrency?", item_id: null },
  ],
  dropped: 1,
};
/** An answer a model judged. */
const judgedEntry: AiEvaluateResultEntry = {
  question_id: QUESTION_ID,
  evaluated: true,
  outcome: "answered",
  handoff_cause: null,
  passed: true,
  judged: true,
  reason: "The answer gives the same hours as the reference.",
  answer: "We open at nine, Monday to Friday.",
  retrieved_item_ids: [ITEM],
  reference_retrieved: true,
  best_score: 0.82,
};
/** A question that went to a person, as it was expected to. */
const handoffEntry: AiEvaluateResultEntry = {
  question_id: OTHER_QUESTION_ID,
  evaluated: true,
  outcome: "handoff",
  handoff_cause: "no_match",
  passed: true,
  judged: false,
  reason: null,
  answer: null,
  retrieved_item_ids: [],
  reference_retrieved: null,
  best_score: null,
};
/** A question a review round did not evaluate: nothing changed for it. */
const skippedEntry: AiEvaluateResultEntry = {
  question_id: idOf(7),
  evaluated: false,
  outcome: null,
  handoff_cause: null,
  passed: null,
  judged: false,
  reason: null,
  answer: null,
  retrieved_item_ids: [ITEM],
  reference_retrieved: null,
  best_score: 0.74,
};
const evaluateResult: AiEvaluateResult = {
  profile: "attendant",
  answer_model: "example/model-small",
  judge_model: "example/model-large",
  results: [judgedEntry, handoffEntry, skippedEntry],
};

describe("knowledge queues: names, kinds and limits", () => {
  it("has the default queue names of the contract", () => {
    expect(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT).toBe("bevox.knowledge.requests");
    expect(KNOWLEDGE_RESULTS_QUEUE_DEFAULT).toBe("bevox.knowledge.results");
    expect(KNOWLEDGE_BATCH_QUEUE_DEFAULT).toBe("bevox.knowledge.batch");
  });

  it("has the kinds, the statuses and the error codes of the contract", () => {
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([
      "index.upsert",
      "index.delete",
      "index.reconcile",
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.generate_questions",
      "ai.evaluate",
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
    expect(KNOWLEDGE_AI_REQUEST_KINDS).toEqual([
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.generate_questions",
      "ai.evaluate",
    ]);
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([
      ...KNOWLEDGE_INDEX_REQUEST_KINDS,
      ...KNOWLEDGE_AI_REQUEST_KINDS,
    ]);
    for (const kind of KNOWLEDGE_INDEX_REQUEST_KINDS) expect(isKnowledgeAiKind(kind)).toBe(false);
    for (const kind of KNOWLEDGE_AI_REQUEST_KINDS) expect(isKnowledgeAiKind(kind)).toBe(true);
  });

  it("tells the two long kinds of the batch queue from every other", () => {
    expect(KNOWLEDGE_BATCH_REQUEST_KINDS).toEqual(["ai.generate_questions", "ai.evaluate"]);
    // They call a model: they are the last two of the kinds that do.
    expect(KNOWLEDGE_AI_REQUEST_KINDS.slice(-2)).toEqual([...KNOWLEDGE_BATCH_REQUEST_KINDS]);
    for (const kind of KNOWLEDGE_BATCH_REQUEST_KINDS) {
      expect(isKnowledgeBatchKind(kind), kind).toBe(true);
      expect(isKnowledgeAiKind(kind), kind).toBe(true);
    }
    expect(KNOWLEDGE_REQUEST_KINDS.filter((kind) => !isKnowledgeBatchKind(kind))).toEqual([
      "index.upsert",
      "index.delete",
      "index.reconcile",
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
    ]);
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

  it("has the vocabularies of an evaluation round", () => {
    expect(KNOWLEDGE_EVALUATE_MODES).toEqual(["full", "review"]);
    expect(KNOWLEDGE_EVALUATE_EXPECTATIONS).toEqual(["answer", "handoff"]);
    expect(KNOWLEDGE_EVALUATE_OUTCOMES).toEqual(["answered", "handoff"]);
    expect(KNOWLEDGE_EVALUATE_HANDOFF_CAUSES).toEqual(["no_match", "sensitive"]);
  });

  it("has the limits of the two long kinds", () => {
    expect({
      generateItems: KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
      generateAnswer: KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
      itemWantMin: KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
      itemWantMax: KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
      itemExisting: KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
      offBaseWant: KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
      offBaseExisting: KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
      wantTotal: KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
      generatedQuestions: KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS,
      evaluateQuestions: KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
      reference: KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
      changes: KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
      profile: KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH,
      results: KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS,
      reason: KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH,
      evaluateAnswer: KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH,
      retrieved: KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS,
      scoreMax: KNOWLEDGE_EVALUATE_SCORE_MAX,
    }).toEqual({
      generateItems: 100,
      generateAnswer: 1500,
      itemWantMin: 1,
      itemWantMax: 8,
      itemExisting: 10,
      offBaseWant: 30,
      offBaseExisting: 60,
      wantTotal: 300,
      generatedQuestions: 300,
      evaluateQuestions: 200,
      reference: 4000,
      changes: 50,
      profile: 40,
      results: 200,
      reason: 300,
      evaluateAnswer: 2000,
      retrieved: 20,
      scoreMax: 1,
    });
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
    ["ai.generate_questions", generateRequest],
    ["ai.evaluate", evaluateRequest],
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
      ["ai.generate_questions", generatePayload],
      ["ai.evaluate", reviewPayload],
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
    for (const request of [
      suggestRequest,
      validateRequest,
      triageRequest,
      generateRequest,
      evaluateRequest,
    ]) {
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
      ["ai.generate_questions", generateResult],
      ["ai.evaluate", evaluateResult],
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

describe("ai.generate_questions payload", () => {
  const existing = (count: number) => Array.from({ length: count }, () => "q".repeat(500));

  it("accepts every field at its limit", () => {
    const atLimits: AiGenerateQuestionsPayload = {
      locale: "l".repeat(35),
      items: [
        {
          item_id: ITEM,
          question: "q".repeat(500),
          answer: "a".repeat(1500),
          sensitive: true,
          want: 8,
          existing: existing(10),
        },
      ],
      off_base: { want: 30, existing: existing(60) },
    };
    expect(aiGenerateQuestionsPayloadSchema.safeParse(atLimits).success).toBe(true);
  });

  it("accepts 100 items, an item that wants one question and has none yet", () => {
    const items = Array.from({ length: 100 }, (_unused, i) => ({
      ...generateItem,
      item_id: idOf(i),
      want: 1,
      existing: [],
    }));
    expect(
      aiGenerateQuestionsPayloadSchema.safeParse({ ...generatePayload, locale: "pt", items })
        .success,
    ).toBe(true);
  });

  it("refuses a request that asks for nothing: no item and no question outside the base", () => {
    const nothing = { ...generatePayload, items: [], off_base: { want: 0, existing: [] } };
    const parsed = aiGenerateQuestionsPayloadSchema.safeParse(nothing);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([["items"]]);
    // What it already has does not count as asking.
    expect(
      aiGenerateQuestionsPayloadSchema.safeParse({
        ...nothing,
        off_base: { want: 0, existing: ["Do you sell gift cards?"] },
      }).success,
    ).toBe(false);
  });

  it("accepts a request for the base only, and one for outside the base only", () => {
    expect(
      aiGenerateQuestionsPayloadSchema.safeParse({
        ...generatePayload,
        off_base: { want: 0, existing: [] },
      }).success,
    ).toBe(true);
    expect(
      aiGenerateQuestionsPayloadSchema.safeParse({
        ...generatePayload,
        items: [],
        off_base: { want: 1, existing: [] },
      }).success,
    ).toBe(true);
  });

  it("every want added up is at most 300: at the limit it is accepted, one past it refused", () => {
    const withWants = (count: number, want: number, offBase: number) => ({
      ...generatePayload,
      items: Array.from({ length: count }, (_unused, i) => ({
        ...generateItem,
        item_id: idOf(i),
        want,
      })),
      off_base: { want: offBase, existing: [] },
    });
    // 34 items of 8 are 272, and 28 more are 300.
    expect(aiGenerateQuestionsPayloadSchema.safeParse(withWants(34, 8, 28)).success).toBe(true);
    const over = aiGenerateQuestionsPayloadSchema.safeParse(withWants(34, 8, 29));
    expect(over.success).toBe(false);
    expect(over.error?.issues.map((issue) => issue.path)).toEqual([["off_base", "want"]]);
    // 100 items of 3 are 300 by themselves.
    expect(aiGenerateQuestionsPayloadSchema.safeParse(withWants(100, 3, 0)).success).toBe(true);
    expect(aiGenerateQuestionsPayloadSchema.safeParse(withWants(100, 3, 1)).success).toBe(false);
    // Every single limit respected, and still too much in all.
    expect(aiGenerateQuestionsPayloadSchema.safeParse(withWants(100, 8, 30)).success).toBe(false);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale of 36 characters", { locale: "l".repeat(36) }],
    [
      "101 items",
      {
        items: Array.from({ length: 101 }, (_unused, i) => ({
          ...generateItem,
          item_id: idOf(i),
          want: 1,
        })),
      },
    ],
    ["an item whose id is not a uuid", { items: [{ ...generateItem, item_id: "abc" }] }],
    ["an item without a question", { items: [{ ...generateItem, question: "" }] }],
    [
      "an item question of 501 characters",
      { items: [{ ...generateItem, question: "q".repeat(501) }] },
    ],
    ["an item without an answer", { items: [{ ...generateItem, answer: "" }] }],
    ["an item whose answer is null", { items: [{ ...generateItem, answer: null }] }],
    [
      "an item answer of 1501 characters",
      { items: [{ ...generateItem, answer: "a".repeat(1501) }] },
    ],
    ["sensitive that is not a boolean", { items: [{ ...generateItem, sensitive: "no" }] }],
    ["an item that wants no question", { items: [{ ...generateItem, want: 0 }] }],
    ["an item that wants 9 questions", { items: [{ ...generateItem, want: 9 }] }],
    ["an item that wants a fraction", { items: [{ ...generateItem, want: 1.5 }] }],
    [
      "an item with 11 questions it already has",
      { items: [{ ...generateItem, existing: existing(11) }] },
    ],
    ["an empty question an item already has", { items: [{ ...generateItem, existing: [""] }] }],
    [
      "a question an item already has of 501 characters",
      { items: [{ ...generateItem, existing: ["q".repeat(501)] }] },
    ],
    ["an unknown key in an item", { items: [{ ...generateItem, category: "Service" }] }],
    ["a negative number outside the base", { off_base: { want: -1, existing: [] } }],
    ["31 questions outside the base", { off_base: { want: 31, existing: [] } }],
    ["a fraction outside the base", { off_base: { want: 0.5, existing: [] } }],
    [
      "61 questions outside the base it already has",
      { off_base: { want: 1, existing: existing(61) } },
    ],
    ["an empty question outside the base", { off_base: { want: 1, existing: [""] } }],
    [
      "a question outside the base of 501 characters",
      { off_base: { want: 1, existing: ["q".repeat(501)] } },
    ],
    ["an unknown key outside the base", { off_base: { want: 1, existing: [], topics: [] } }],
    ["a number alone outside the base", { off_base: 2 }],
  ])("refuses %s", (_label, changed) => {
    expect(
      aiGenerateQuestionsPayloadSchema.safeParse({ ...generatePayload, ...changed }).success,
    ).toBe(false);
  });

  it("refuses a payload that lacks a field: all three, the six of an item, the two outside the base", () => {
    for (const key of Object.keys(generatePayload)) {
      const { [key as keyof AiGenerateQuestionsPayload]: _dropped, ...rest } = generatePayload;
      expect(aiGenerateQuestionsPayloadSchema.safeParse(rest).success, `without ${key}`).toBe(
        false,
      );
    }
    for (const key of Object.keys(generateItem)) {
      const { [key as keyof typeof generateItem]: _dropped, ...rest } = generateItem;
      expect(
        aiGenerateQuestionsPayloadSchema.safeParse({ ...generatePayload, items: [rest] }).success,
        `an item without ${key}`,
      ).toBe(false);
    }
    for (const key of ["want", "existing"] as const) {
      const { [key]: _dropped, ...rest } = generatePayload.off_base;
      expect(
        aiGenerateQuestionsPayloadSchema.safeParse({ ...generatePayload, off_base: rest }).success,
        `outside the base without ${key}`,
      ).toBe(false);
    }
  });
});

describe("ai.evaluate payload", () => {
  it("accepts a full round and a review round, and keeps each as it is", () => {
    for (const payload of [fullPayload, reviewPayload]) {
      const parsed = aiEvaluatePayloadSchema.safeParse(payload);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(parsed.data).toEqual(payload);
    }
  });

  it("accepts every field at its limit: 200 questions and 50 changes", () => {
    const atLimits: AiEvaluatePayload = {
      mode: "review",
      locale: "l".repeat(35),
      agent_config: agentConfig,
      questions: Array.from({ length: 200 }, (_unused, i) => ({
        question_id: idOf(i),
        text: "t".repeat(500),
        expect: "answer" as const,
        reference: "r".repeat(4000),
        item_id: ITEM,
      })),
      changes: Array.from({ length: 50 }, (_unused, i) => ({
        item_id: idOf(i),
        version_id: VERSION,
        question: "q".repeat(500),
        answer: "a".repeat(4000),
        keywords: Array.from({ length: 20 }, () => "k".repeat(60)),
        category: "c".repeat(80),
        sensitive: true,
      })),
    };
    expect(aiEvaluatePayloadSchema.safeParse(atLimits).success).toBe(true);
    const { changes: _changes, ...full } = atLimits;
    expect(aiEvaluatePayloadSchema.safeParse({ ...full, mode: "full" }).success).toBe(true);
  });

  it("changes go only and always with a review round", () => {
    // A full round with the key, even empty.
    expect(aiEvaluatePayloadSchema.safeParse({ ...fullPayload, changes: [change] }).success).toBe(
      false,
    );
    expect(aiEvaluatePayloadSchema.safeParse({ ...fullPayload, changes: [] }).success).toBe(false);
    // A review round without it, or with none.
    const { changes: _changes, ...withoutChanges } = reviewPayload;
    expect(aiEvaluatePayloadSchema.safeParse(withoutChanges).success).toBe(false);
    expect(aiEvaluatePayloadSchema.safeParse({ ...reviewPayload, changes: [] }).success).toBe(
      false,
    );
    expect(aiEvaluatePayloadSchema.safeParse({ ...reviewPayload, changes: null }).success).toBe(
      false,
    );
  });

  it("refuses a mode the contract does not declare, and a round without one", () => {
    expect(aiEvaluatePayloadSchema.safeParse({ ...fullPayload, mode: "partial" }).success).toBe(
      false,
    );
    const { mode: _mode, ...withoutMode } = fullPayload;
    expect(aiEvaluatePayloadSchema.safeParse(withoutMode).success).toBe(false);
  });

  it("no question_id comes twice, whatever the case of its letters", () => {
    for (const payload of [fullPayload, reviewPayload]) {
      expect(
        aiEvaluatePayloadSchema.safeParse({
          ...payload,
          questions: [answerQuestion, { ...handoffQuestion, question_id: QUESTION_ID }],
        }).success,
        payload.mode,
      ).toBe(false);
      expect(
        aiEvaluatePayloadSchema.safeParse({
          ...payload,
          questions: [
            answerQuestion,
            { ...handoffQuestion, question_id: QUESTION_ID.toUpperCase() },
          ],
        }).success,
        `${payload.mode}, in another case`,
      ).toBe(false);
    }
    // Two questions about the same item are two questions.
    expect(
      aiEvaluatePayloadSchema.safeParse({
        ...fullPayload,
        questions: [answerQuestion, { ...answerQuestion, question_id: OTHER_QUESTION_ID }],
      }).success,
    ).toBe(true);
  });

  it("no changed item_id comes twice, whatever the case of its letters", () => {
    const other = { ...change, version_id: idOf(1) };
    expect(
      aiEvaluatePayloadSchema.safeParse({ ...reviewPayload, changes: [change, other] }).success,
    ).toBe(false);
    expect(
      aiEvaluatePayloadSchema.safeParse({
        ...reviewPayload,
        changes: [
          { ...change, item_id: idOf(0xabc) },
          { ...other, item_id: idOf(0xabc).toUpperCase() },
        ],
      }).success,
    ).toBe(false);
    expect(
      aiEvaluatePayloadSchema.safeParse({
        ...reviewPayload,
        changes: [change, { ...other, item_id: idOf(2) }],
      }).success,
    ).toBe(true);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale of 36 characters", { locale: "l".repeat(36) }],
    ["no question", { questions: [] }],
    [
      "201 questions",
      {
        questions: Array.from({ length: 201 }, (_unused, i) => ({
          ...answerQuestion,
          question_id: idOf(i),
        })),
      },
    ],
    [
      "51 changes",
      {
        changes: Array.from({ length: 51 }, (_unused, i) => ({ ...change, item_id: idOf(i) })),
      },
    ],
    ["an unknown key", { item_ids: [ITEM] }],
  ])("refuses %s", (_label, changed) => {
    expect(aiEvaluatePayloadSchema.safeParse({ ...reviewPayload, ...changed }).success).toBe(false);
  });

  it("refuses a payload that lacks a field: the four of a full round, the five of a review round", () => {
    for (const payload of [fullPayload, reviewPayload]) {
      for (const key of Object.keys(payload)) {
        const { [key as keyof AiEvaluatePayload]: _dropped, ...rest } = payload;
        expect(
          aiEvaluatePayloadSchema.safeParse(rest).success,
          `${payload.mode} without ${key}`,
        ).toBe(false);
      }
    }
  });
});

describe("agent_config of an ai.evaluate", () => {
  const profiles = {
    agents: { attendant: { system_prompt: "You are the attendant.", tools: ["search-faq"] } },
    routing: { default: "attendant", complaint: "human" },
  };
  const withConfig = (config: unknown) =>
    aiEvaluatePayloadSchema.safeParse({ ...fullPayload, agent_config: config });

  it("is the very schema a dispatch reads its agent_config with, in both modes", () => {
    const [full, review] = aiEvaluatePayloadSchema.options;
    expect(full.shape.agent_config).toBe(DispatchPayloadSchema.shape.agent_config);
    expect(review.shape.agent_config).toBe(DispatchPayloadSchema.shape.agent_config);
  });

  it("accepts the organization's profiles and their routing, as a dispatch carries them", () => {
    const parsed = withConfig({ ...agentConfig, ...profiles });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data?.agent_config).toEqual({ ...agentConfig, ...profiles });
  });

  it("refuses a set of profiles a dispatch would refuse", () => {
    // A destination that is no profile of the set.
    expect(
      withConfig({ ...agentConfig, ...profiles, routing: { default: "nobody" } }).success,
    ).toBe(false);
    // Profiles without their routing, and the routing without its profiles.
    expect(withConfig({ ...agentConfig, agents: profiles.agents }).success).toBe(false);
    expect(withConfig({ ...agentConfig, routing: profiles.routing }).success).toBe(false);
    // A profile outside its format.
    expect(
      withConfig({
        ...agentConfig,
        agents: { attendant: { system_prompt: "", tools: [] } },
        routing: { default: "attendant" },
      }).success,
    ).toBe(false);
  });

  it("refuses a round without it, or without what a dispatch always sends in it", () => {
    expect(withConfig(undefined).success).toBe(false);
    expect(withConfig(null).success).toBe(false);
    expect(withConfig({ system_prompt: agentConfig.system_prompt }).success).toBe(false);
    expect(withConfig({ ...agentConfig, default_model: "" }).success).toBe(false);
    expect(withConfig({ default_model: agentConfig.default_model }).success).toBe(false);
  });
});

describe("a test question of an ai.evaluate", () => {
  it("accepts a question that expects an answer, and one that expects a person", () => {
    for (const question of [answerQuestion, handoffQuestion]) {
      const parsed = aiEvaluateQuestionSchema.safeParse(question);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(parsed.data).toEqual(question);
    }
  });

  it("accepts the limits, and an expected answer that is about no item", () => {
    expect(
      aiEvaluateQuestionSchema.safeParse({
        ...answerQuestion,
        text: "t".repeat(500),
        reference: "r".repeat(4000),
        item_id: null,
      }).success,
    ).toBe(true);
    // A question that expects a person may still be about an item.
    expect(aiEvaluateQuestionSchema.safeParse({ ...handoffQuestion, item_id: ITEM }).success).toBe(
      true,
    );
  });

  it("the reference is a text exactly when an answer is expected", () => {
    // An answer is expected, and there is nothing to judge it against.
    expect(aiEvaluateQuestionSchema.safeParse({ ...answerQuestion, reference: null }).success).toBe(
      false,
    );
    // A person is expected, and yet there is a reference.
    expect(
      aiEvaluateQuestionSchema.safeParse({ ...handoffQuestion, reference: "Not for sale." })
        .success,
    ).toBe(false);
    // The same two inside a round.
    for (const questions of [
      [{ ...answerQuestion, reference: null }],
      [answerQuestion, { ...handoffQuestion, reference: "Not for sale." }],
    ]) {
      expect(aiEvaluatePayloadSchema.safeParse({ ...fullPayload, questions }).success).toBe(false);
    }
  });

  it.each([
    ["an id that is not a uuid", { question_id: "abc" }],
    ["an empty text", { text: "" }],
    ["a text of 501 characters", { text: "t".repeat(501) }],
    ["an expectation the contract does not declare", { expect: "refuse" }],
    ["an empty reference", { reference: "" }],
    ["a reference of 4001 characters", { reference: "r".repeat(4001) }],
    ["an item that is not a uuid", { item_id: "abc" }],
    ["an unknown key", { category: "Service" }],
  ])("refuses %s", (_label, changed) => {
    expect(aiEvaluateQuestionSchema.safeParse({ ...answerQuestion, ...changed }).success).toBe(
      false,
    );
  });

  it("refuses a question that lacks a field: all five are required", () => {
    for (const question of [answerQuestion, handoffQuestion]) {
      for (const key of Object.keys(question)) {
        const { [key as keyof AiEvaluateQuestion]: _dropped, ...rest } = question;
        expect(
          aiEvaluateQuestionSchema.safeParse(rest).success,
          `${question.expect} without ${key}`,
        ).toBe(false);
      }
    }
  });
});

describe("a pending change of a review round", () => {
  it("is the content of an index.upsert, without its revision", () => {
    const { revision: _revision, ...content } = upsertPayload;
    expect(aiEvaluateChangeSchema.safeParse(content).success).toBe(true);
    expect(Object.keys(aiEvaluateChangeSchema.shape)).toEqual(Object.keys(content));
    // A round does not touch the search copy: a revision is refused.
    expect(aiEvaluateChangeSchema.safeParse(upsertPayload).success).toBe(false);
  });

  it("accepts no keyword and no category", () => {
    expect(
      aiEvaluateChangeSchema.safeParse({ ...change, keywords: [], category: null }).success,
    ).toBe(true);
  });

  it.each([
    ["an item id that is not a uuid", { item_id: "abc" }],
    ["a version id that is not a uuid", { version_id: "abc" }],
    ["an empty question", { question: "" }],
    ["a question of 501 characters", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer that is null", { answer: null }],
    ["an answer of 4001 characters", { answer: "a".repeat(4001) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, () => "k") }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword of 61 characters", { keywords: ["k".repeat(61)] }],
    ["an empty category", { category: "" }],
    ["a category of 81 characters", { category: "c".repeat(81) }],
    ["sensitive that is not a boolean", { sensitive: "no" }],
    ["an unknown key", { locale: "en-US" }],
  ])("refuses %s, alone and inside a round", (_label, changed) => {
    expect(aiEvaluateChangeSchema.safeParse({ ...change, ...changed }).success).toBe(false);
    expect(
      aiEvaluatePayloadSchema.safeParse({ ...reviewPayload, changes: [{ ...change, ...changed }] })
        .success,
    ).toBe(false);
  });

  it("refuses a change that lacks a field: all seven are required", () => {
    for (const key of Object.keys(change)) {
      const { [key as keyof AiEvaluateChange]: _dropped, ...rest } = change;
      expect(aiEvaluateChangeSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});

describe("result of a done ai.generate_questions", () => {
  it("accepts the questions it wrote and how many were left out", () => {
    const parsed = aiGenerateQuestionsResultSchema.safeParse(generateResult);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(generateResult);
  });

  it("accepts no question at all, and 300 of them at their limit", () => {
    expect(aiGenerateQuestionsResultSchema.safeParse({ questions: [], dropped: 0 }).success).toBe(
      true,
    );
    expect(
      aiGenerateQuestionsResultSchema.safeParse({
        questions: Array.from({ length: 300 }, () => ({ text: "t".repeat(500), item_id: ITEM })),
        dropped: 12,
      }).success,
    ).toBe(true);
  });

  it.each([
    [
      "301 questions",
      { questions: Array.from({ length: 301 }, () => ({ text: "t", item_id: null })) },
    ],
    ["a question without a text", { questions: [{ text: "", item_id: null }] }],
    ["a question of 501 characters", { questions: [{ text: "t".repeat(501), item_id: null }] }],
    ["a question whose item is not a uuid", { questions: [{ text: "t", item_id: "abc" }] }],
    ["a question without the item key", { questions: [{ text: "t" }] }],
    ["an unknown key in a question", { questions: [{ text: "t", item_id: null, score: 1 }] }],
    ["a negative count of left out", { dropped: -1 }],
    ["a fractional count of left out", { dropped: 1.5 }],
    ["an unknown key", { model: "example/model-small" }],
  ])("refuses %s", (_label, changed) => {
    expect(
      aiGenerateQuestionsResultSchema.safeParse({ ...generateResult, ...changed }).success,
    ).toBe(false);
  });

  it("refuses a result that lacks a field: both are required", () => {
    for (const key of Object.keys(generateResult)) {
      const { [key as keyof AiGenerateQuestionsResult]: _dropped, ...rest } = generateResult;
      expect(aiGenerateQuestionsResultSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });

  it("one question is read by its own schema too", () => {
    expect(aiGeneratedQuestionSchema.safeParse(generateResult.questions[0]).success).toBe(true);
    expect(aiGeneratedQuestionSchema.safeParse({ text: "t" }).success).toBe(false);
  });
});

describe("one entry of the result of an ai.evaluate", () => {
  it.each([
    ["an answer a model judged", judgedEntry],
    ["an answer a model judged wrong", { ...judgedEntry, passed: false }],
    ["a question that went to a person", handoffEntry],
    [
      "a question that went to a person for a sensitive item",
      { ...handoffEntry, handoff_cause: "sensitive", retrieved_item_ids: [ITEM], best_score: 0.9 },
    ],
    // A person was expected and the agent answered: there is nothing to judge.
    ["an answer no model judged", { ...judgedEntry, passed: false, judged: false, reason: null }],
    ["a question the round did not evaluate", skippedEntry],
    [
      "a question the round did not evaluate, and found nothing for",
      { ...skippedEntry, retrieved_item_ids: [], best_score: null },
    ],
  ])("accepts %s", (_label, entry) => {
    const parsed = aiEvaluateResultEntrySchema.safeParse(entry);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(entry);
  });

  it("a question that was not evaluated has nothing but what the search found", () => {
    const filled: Array<[string, Partial<AiEvaluateResultEntry>]> = [
      ["outcome", { outcome: "answered" }],
      ["handoff_cause", { handoff_cause: "no_match" }],
      ["passed", { passed: false }],
      ["reason", { reason: "The answer is right." }],
      ["answer", { answer: "We open at nine." }],
      ["reference_retrieved", { reference_retrieved: false }],
      ["judged", { judged: true }],
    ];
    for (const [key, changed] of filled) {
      const parsed = aiEvaluateResultEntrySchema.safeParse({ ...skippedEntry, ...changed });
      expect(parsed.success, key).toBe(false);
      expect(
        parsed.error?.issues.map((issue) => issue.path),
        key,
      ).toEqual([[key]]);
    }
    // Not even a whole evaluated entry with the mark taken off.
    expect(
      aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, evaluated: false }).success,
    ).toBe(false);
    expect(
      aiEvaluateResultEntrySchema.safeParse({ ...handoffEntry, evaluated: false }).success,
    ).toBe(false);
  });

  it("a question that was evaluated has what the agent did and whether it passed", () => {
    for (const [key, changed] of [
      ["outcome", { outcome: null, judged: false, reason: null }],
      ["passed", { passed: null }],
    ] as const) {
      const parsed = aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, ...changed });
      expect(parsed.success, key).toBe(false);
      expect(
        parsed.error?.issues.map((issue) => issue.path),
        key,
      ).toContainEqual([key]);
    }
    expect(aiEvaluateResultEntrySchema.safeParse({ ...handoffEntry, passed: null }).success).toBe(
      false,
    );
  });

  it("the cause of a handoff is there exactly when the question went to a person", () => {
    const noCause = aiEvaluateResultEntrySchema.safeParse({ ...handoffEntry, handoff_cause: null });
    expect(noCause.success).toBe(false);
    expect(noCause.error?.issues.map((issue) => issue.path)).toEqual([["handoff_cause"]]);
    const causeOfAnAnswer = aiEvaluateResultEntrySchema.safeParse({
      ...judgedEntry,
      handoff_cause: "sensitive",
    });
    expect(causeOfAnAnswer.success).toBe(false);
    expect(causeOfAnAnswer.error?.issues.map((issue) => issue.path)).toEqual([["handoff_cause"]]);
  });

  it("only an answer is judged, and a judged answer has the judge's sentence and the answer", () => {
    const judgedHandoff = aiEvaluateResultEntrySchema.safeParse({
      ...handoffEntry,
      judged: true,
      reason: "It should have answered.",
      answer: "We open at nine.",
    });
    expect(judgedHandoff.success).toBe(false);
    expect(judgedHandoff.error?.issues.map((issue) => issue.path)).toEqual([["judged"]]);

    const noReason = aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, reason: null });
    expect(noReason.success).toBe(false);
    expect(noReason.error?.issues.map((issue) => issue.path)).toEqual([["reason"]]);

    const noAnswer = aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, answer: null });
    expect(noAnswer.success).toBe(false);
    expect(noAnswer.error?.issues.map((issue) => issue.path)).toEqual([["answer"]]);
  });

  it("an answer no model judged has no sentence of a judge", () => {
    const parsed = aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, judged: false });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([["reason"]]);
    expect(
      aiEvaluateResultEntrySchema.safeParse({
        ...handoffEntry,
        reason: "Nothing was found.",
      }).success,
    ).toBe(false);
  });

  it("accepts every field at its limit", () => {
    const atLimits: AiEvaluateResultEntry = {
      ...judgedEntry,
      reason: "r".repeat(300),
      answer: "a".repeat(2000),
      retrieved_item_ids: Array.from({ length: 20 }, () => ITEM),
      reference_retrieved: false,
      best_score: 1,
    };
    expect(aiEvaluateResultEntrySchema.safeParse(atLimits).success).toBe(true);
    expect(aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, best_score: 0 }).success).toBe(
      true,
    );
  });

  it.each([
    ["an id that is not a uuid", { question_id: "abc" }],
    ["evaluated that is not a boolean", { evaluated: "yes" }],
    ["an outcome the contract does not declare", { outcome: "refused" }],
    ["a cause the contract does not declare", { handoff_cause: "timeout" }],
    ["passed that is not a boolean", { passed: "yes" }],
    ["judged that is null", { judged: null }],
    ["an empty sentence of the judge", { reason: "" }],
    ["a sentence of the judge of 301 characters", { reason: "r".repeat(301) }],
    ["an empty answer", { answer: "" }],
    ["an answer of 2001 characters", { answer: "a".repeat(2001) }],
    ["21 items found", { retrieved_item_ids: Array.from({ length: 21 }, () => ITEM) }],
    ["an item found that is not a uuid", { retrieved_item_ids: ["abc"] }],
    ["items found that are null", { retrieved_item_ids: null }],
    ["reference_retrieved that is not a boolean", { reference_retrieved: "yes" }],
    ["a score below 0", { best_score: -0.01 }],
    ["a score above 1", { best_score: 1.01 }],
    ["an unknown key", { latency_ms: 840 }],
  ])("refuses %s", (_label, changed) => {
    expect(aiEvaluateResultEntrySchema.safeParse({ ...judgedEntry, ...changed }).success).toBe(
      false,
    );
  });

  it("refuses an entry that lacks a field: all eleven are required", () => {
    expect(Object.keys(judgedEntry)).toHaveLength(11);
    for (const entry of [judgedEntry, handoffEntry, skippedEntry]) {
      for (const key of Object.keys(entry)) {
        const { [key as keyof AiEvaluateResultEntry]: _dropped, ...rest } = entry;
        expect(
          aiEvaluateResultEntrySchema.safeParse(rest).success,
          `${entry.question_id} without ${key}`,
        ).toBe(false);
      }
    }
  });
});

describe("result of a done ai.evaluate", () => {
  it("accepts the profile, the two models and what happened with each question", () => {
    const parsed = aiEvaluateResultSchema.safeParse(evaluateResult);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(evaluateResult);
  });

  it("accepts the platform's defaults as the profile, and no judge at all", () => {
    expect(
      aiEvaluateResultSchema.safeParse({
        ...evaluateResult,
        profile: null,
        judge_model: null,
        results: [handoffEntry],
      }).success,
    ).toBe(true);
  });

  it("accepts every field at its limit: 200 entries", () => {
    const atLimits: AiEvaluateResult = {
      profile: "p".repeat(40),
      answer_model: "m".repeat(120),
      judge_model: "j".repeat(120),
      results: Array.from({ length: 200 }, (_unused, i) => ({
        ...judgedEntry,
        question_id: idOf(i),
      })),
    };
    expect(aiEvaluateResultSchema.safeParse(atLimits).success).toBe(true);
  });

  it.each([
    ["an empty profile", { profile: "" }],
    ["a profile of 41 characters", { profile: "p".repeat(41) }],
    ["an empty answer model", { answer_model: "" }],
    ["an answer model that is null", { answer_model: null }],
    ["an answer model of 121 characters", { answer_model: "m".repeat(121) }],
    ["an empty judge model", { judge_model: "" }],
    ["a judge model of 121 characters", { judge_model: "j".repeat(121) }],
    ["no entry", { results: [] }],
    [
      "201 entries",
      {
        results: Array.from({ length: 201 }, (_unused, i) => ({
          ...judgedEntry,
          question_id: idOf(i),
        })),
      },
    ],
    ["an entry against the rules of one", { results: [{ ...handoffEntry, handoff_cause: null }] }],
    ["an unknown key in an entry", { results: [{ ...judgedEntry, latency_ms: 840 }] }],
    ["an unknown key", { usage: { input_tokens: 1 } }],
  ])("refuses %s", (_label, changed) => {
    expect(aiEvaluateResultSchema.safeParse({ ...evaluateResult, ...changed }).success).toBe(false);
  });

  it("refuses a result that lacks a field: all four are required", () => {
    for (const key of Object.keys(evaluateResult)) {
      const { [key as keyof AiEvaluateResult]: _dropped, ...rest } = evaluateResult;
      expect(aiEvaluateResultSchema.safeParse(rest).success, `without ${key}`).toBe(false);
    }
  });
});
