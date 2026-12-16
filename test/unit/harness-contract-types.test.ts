/**
 * Contract test: the Zod schemas of the harness callbacks and of the
 * knowledge queue messages against the vendored harness OpenAPI
 * (openapi/vendor/agent-harness-v1.yaml), through the types generated from it
 * (src/types/harness-contract.ts).
 *
 * Two layers:
 *  - compile time: `ContractAssertions` fails `pnpm typecheck` when an enum
 *    or a field of the schema drifts from the contract, and
 *    `BackendOpenApiAssertions` does the same against the backend's own
 *    OpenAPI (src/types/api.ts);
 *  - run time: payloads typed by the contract must parse with the schema,
 *    and payloads outside its limits must not.
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  type AgentProfileSchema,
  type INTENTS,
  checkAgentProfiles,
} from "@/integration/agent-profiles.schema.js";
import {
  CompleteCallbackSchema,
  type KnowledgeGap,
  type KnowledgeGapSchema,
  parseKnowledgeGaps,
  type ProposalSchema,
  StatusCallbackSchema,
  TraceEntrySchema,
  TracesCallbackSchema,
  type TracesCallbackAnswer,
} from "@/integration/harness-callbacks.schema.js";
import type { DispatchPayload } from "@/integration/harness-dispatch.schema.js";
import { HarnessHeartbeatSchema } from "@/integration/harness-heartbeat.js";
import {
  type AiAuditChatMessage,
  type AiAuditChatPayload,
  type AiAuditChatResult,
  type AiAuditFinding,
  type AiAuditFix,
  type AiAuditInReviewItem,
  type AiAuditItemRef,
  type AiAuditPayload,
  type AiAuditResult,
  type AiEvaluateChange,
  type AiEvaluatePayload,
  type AiEvaluateQuestion,
  type AiEvaluateResult,
  type AiEvaluateResultEntry,
  type AiGeneratedQuestion,
  type AiGenerateQuestionsPayload,
  type AiGenerateQuestionsResult,
  type KNOWLEDGE_AI_REQUEST_KINDS,
  type KNOWLEDGE_AUDIT_CHAT_ROLES,
  type KNOWLEDGE_AUDIT_FINDING_TYPES,
  type KNOWLEDGE_AUDIT_FIX_KINDS,
  type KNOWLEDGE_AUDIT_SEVERITIES,
  type KNOWLEDGE_BATCH_REQUEST_KINDS,
  type KNOWLEDGE_EVALUATE_EXPECTATIONS,
  type KNOWLEDGE_EVALUATE_HANDOFF_CAUSES,
  type KNOWLEDGE_EVALUATE_MODES,
  type KNOWLEDGE_EVALUATE_OUTCOMES,
  type KNOWLEDGE_FINDING_TYPES,
  type KNOWLEDGE_INDEX_ERROR_CODES,
  type KNOWLEDGE_INDEX_REQUEST_KINDS,
  type KNOWLEDGE_LLM_ERROR_CODES,
  type KNOWLEDGE_TRIAGE_DISCARD_REASONS,
  type KNOWLEDGE_TRIAGE_OUTCOMES,
  type KNOWLEDGE_VALIDATE_VERDICTS,
  type KnowledgeAiRequestKind,
  type KnowledgeAuditChatRole,
  type KnowledgeAuditFindingType,
  type KnowledgeAuditFixKind,
  type KnowledgeAuditSeverity,
  type KnowledgeBatchRequestKind,
  type KnowledgeEvaluateExpectation,
  type KnowledgeEvaluateHandoffCause,
  type KnowledgeEvaluateMode,
  type KnowledgeEvaluateOutcome,
  type KnowledgeIndexErrorCode,
  type KnowledgeIndexRequestKind,
  type KnowledgeRequestKind,
  type KnowledgeResultErrorCode,
  type KnowledgeResultStatus,
  type KnowledgeUsage,
  aiAuditChatPayloadSchema,
  aiAuditChatResultSchema,
  aiAuditFindingSchema,
  aiAuditFixSchema,
  aiAuditPayloadSchema,
  aiAuditResultSchema,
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
  type indexDeletePayloadSchema,
  type indexReconcilePayloadSchema,
  type indexUpsertPayloadSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  knowledgeUsageSchema,
} from "@/integration/knowledge-messages.schema.js";
import type { components as BackendApi } from "@/types/api.js";
import type { components, operations } from "@/types/harness-contract.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type ContractComplete = components["schemas"]["CompletePayload"];
type ContractProposal = NonNullable<ContractComplete["proposals"]>[number];
type ContractGaps = NonNullable<ContractComplete["knowledge_gaps"]>;
type BackendComplete = z.infer<typeof CompleteCallbackSchema>;
type BackendProposal = z.infer<typeof ProposalSchema>;

export type ContractAssertions = [
  // Every strategy the harness may send is accepted, and nothing else.
  Expect<Equal<ContractComplete["strategy"], BackendComplete["strategy"]>>,
  // The handoff reason is the same optional string on both sides.
  Expect<Equal<ContractComplete["handoff_reason"], BackendComplete["handoff_reason"]>>,
  // A proposal always carries its idempotency key.
  Expect<Equal<ContractProposal["idempotency_key"], BackendProposal["idempotency_key"]>>,
  // The backend accepts at least the sentiments the contract declares.
  Expect<ContractComplete["sentiment"] extends BackendComplete["sentiment"] ? true : false>,
  // A search that found nothing (contract 1.3.0): the same three fields, the
  // same `mode` values, the same nullable score.
  Expect<Equal<ContractGaps[number], KnowledgeGap>>,
  Expect<Equal<ContractGaps[number], z.infer<typeof KnowledgeGapSchema>>>,
  // What the route reads from the body is a list the contract could carry.
  Expect<Equal<ReturnType<typeof parseKnowledgeGaps>, ContractGaps>>,
  // The body schema itself takes whatever arrives in the field: only
  // `parseKnowledgeGaps` judges it, so it can never refuse the callback.
  Expect<Equal<BackendComplete["knowledge_gaps"], unknown>>,
];

// The backend's own OpenAPI (openapi/bevox-backend-v1.yaml) describes the same
// callback a third time. It must say exactly what the Zod schema accepts.
type DocumentedComplete = BackendApi["schemas"]["ExecutionCompleteCallback"];
type DocumentedProposal = BackendApi["schemas"]["ExecutionProposal"];

export type BackendOpenApiAssertions = [
  Expect<Equal<DocumentedComplete["strategy"], BackendComplete["strategy"]>>,
  Expect<Equal<DocumentedComplete["sentiment"], BackendComplete["sentiment"]>>,
  Expect<Equal<DocumentedComplete["handoff_reason"], BackendComplete["handoff_reason"]>>,
  Expect<Equal<DocumentedProposal["action"], BackendProposal["action"]>>,
  Expect<Equal<DocumentedProposal["idempotency_key"], BackendProposal["idempotency_key"]>>,
  // The searches that found nothing are documented item by item as the
  // route reads them, and the field is optional.
  Expect<Equal<NonNullable<DocumentedComplete["knowledge_gaps"]>[number], KnowledgeGap>>,
  Expect<undefined extends DocumentedComplete["knowledge_gaps"] ? true : false>,
];

const usage = { prompt_tokens: 0, completion_tokens: 0 };

const contractExamples: Array<[string, ContractComplete]> = [
  [
    "answer",
    { response_text: "We open at 10am.", sentiment: "positive", strategy: "react", usage },
  ],
  [
    "pending proposal",
    {
      response_text: "I can book Thursday at 2pm. Shall I?",
      sentiment: "neutral",
      strategy: "react",
      usage,
      proposals: [
        {
          action: "create-appointment",
          params: { service_id: "consultation", date: "2026-12-10", start_time: "14:00" },
          idempotency_key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
      ],
    },
  ],
  [
    "human handoff",
    {
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      handoff_reason: "Customer asked for a person about a refund.",
      usage,
    },
  ],
  ["failed", { response_text: "", sentiment: "neutral", strategy: "failed", usage }],
  [
    "aborted by time",
    { response_text: "", sentiment: "neutral", strategy: "aborted_timeout", usage },
  ],
  ["aborted by cost", { response_text: "", sentiment: "neutral", strategy: "aborted_cost", usage }],
  ["workflow", { response_text: "Done.", sentiment: "neutral", strategy: "workflow", usage }],
  [
    "answer after searches that found nothing (1.3.0)",
    {
      response_text: "I will check that with the team.",
      sentiment: "neutral",
      strategy: "react",
      usage,
      knowledge_gaps: [
        { mode: "tool", query: "Do you accept credit cards?", best_score: 0.41 },
        { mode: "auto", query: "Is there parking nearby?", best_score: null },
      ],
    },
  ],
  [
    "human handoff after a search that found nothing (1.3.0)",
    {
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      handoff_reason: "no_knowledge_match",
      usage,
      knowledge_gaps: [{ mode: "auto", query: "Do you accept credit cards?", best_score: 0.2 }],
    },
  ],
  [
    "human handoff on a sensitive topic (1.3.0)",
    {
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      handoff_reason: "sensitive_topic",
      usage,
    },
  ],
];

describe("harness contract: /complete", () => {
  it.each(contractExamples)("accepts a contract-shaped payload: %s", (_label, payload) => {
    const parsed = CompleteCallbackSchema.safeParse(payload);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it("rejects a proposal without idempotency_key", () => {
    const parsed = CompleteCallbackSchema.safeParse({
      response_text: "ok",
      sentiment: "neutral",
      strategy: "react",
      usage,
      proposals: [{ action: "create-appointment", params: {} }],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a handoff_reason longer than the 500 characters of the contract", () => {
    const parsed = CompleteCallbackSchema.safeParse({
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      handoff_reason: "x".repeat(501),
      usage,
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a strategy the contract does not declare", () => {
    const parsed = CompleteCallbackSchema.safeParse({
      response_text: "ok",
      sentiment: "neutral",
      strategy: "improvised",
      usage,
    });
    expect(parsed.success).toBe(false);
  });

  it("reads contract-shaped knowledge_gaps as they are (1.3.0)", () => {
    const gaps: ContractGaps = [
      { mode: "tool", query: "Do you accept credit cards?", best_score: 0.41 },
      { mode: "auto", query: "q".repeat(1000), best_score: null },
    ];
    const payload: ContractComplete = {
      response_text: "I will check that with the team.",
      sentiment: "neutral",
      strategy: "react",
      usage,
      knowledge_gaps: gaps,
    };
    const parsed = CompleteCallbackSchema.parse(payload);
    expect(parseKnowledgeGaps(parsed.knowledge_gaps)).toEqual(gaps);
  });

  it("accepts the five gaps the contract allows, and keeps them all", () => {
    const gaps: ContractGaps = Array.from({ length: 5 }, (_unused, i) => ({
      mode: "tool" as const,
      query: `question ${i + 1}`,
      best_score: i / 10,
    }));
    expect(parseKnowledgeGaps(gaps)).toEqual(gaps);
  });
});

// --- Knowledge queues (harness contract 1.3.0, model tasks since 1.4.0, ------
// --- test questions and evaluation rounds since 1.5.0, the auditor of the ----
// --- knowledge base since 1.6.0) ---------------------------------------------

type ContractRequest = components["schemas"]["KnowledgeRequest"];
type ContractUpsert = components["schemas"]["KnowledgeIndexUpsertPayload"];
type ContractDelete = components["schemas"]["KnowledgeIndexDeletePayload"];
type ContractReconcile = components["schemas"]["KnowledgeIndexReconcilePayload"];
type ContractResult = components["schemas"]["KnowledgeResult"];
type ContractSuggestPayload = components["schemas"]["KnowledgeAiSuggestAnswerPayload"];
type ContractValidatePayload = components["schemas"]["KnowledgeAiValidatePayload"];
type ContractTriagePayload = components["schemas"]["KnowledgeAiTriagePayload"];
type ContractSuggestResult = components["schemas"]["KnowledgeAiSuggestAnswerResult"];
type ContractValidateResult = components["schemas"]["KnowledgeAiValidateResult"];
type ContractTriageResult = components["schemas"]["KnowledgeAiTriageResult"];
type ContractUsage = components["schemas"]["KnowledgeUsage"];
// The contract says in an `anyOf` that a generation asks for something (an
// item, or a question outside the base). The generator writes that as two
// more members of the type, which are not payloads of their own: the payload
// is the member that has the three fields. What the `anyOf` says is checked
// at run time, below.
type ContractGeneratePayload = Extract<
  components["schemas"]["KnowledgeAiGenerateQuestionsPayload"],
  { locale: string }
>;
type ContractEvaluatePayload = components["schemas"]["KnowledgeAiEvaluatePayload"];
type ContractEvaluateQuestion = components["schemas"]["KnowledgeAiEvaluateQuestion"];
type ContractGenerateResult = components["schemas"]["KnowledgeAiGenerateQuestionsResult"];
type ContractEvaluateResult = components["schemas"]["KnowledgeAiEvaluateResult"];
type ContractAgentConfig = components["schemas"]["AgentConfig"];
// The contract says in an `anyOf` that an audit carries at least two items,
// the two lists added up. As for a generation, the generator writes that as
// more members of the type, which are not payloads of their own: the payload
// is the member that has the three fields. What the `anyOf` says is checked
// at run time, below.
type ContractAuditPayload = Extract<
  components["schemas"]["KnowledgeAiAuditPayload"],
  { locale: string }
>;
type ContractAuditChatPayload = components["schemas"]["KnowledgeAiAuditChatPayload"];
type ContractAuditFinding = components["schemas"]["KnowledgeAiAuditFinding"];
type ContractAuditFix = NonNullable<ContractAuditFinding["fix"]>;
type ContractAuditResult = components["schemas"]["KnowledgeAiAuditResult"];
type ContractAuditChatResult = components["schemas"]["KnowledgeAiAuditChatResult"];
type BackendSuggestResult = z.infer<typeof aiSuggestAnswerResultSchema>;
type BackendValidateResult = z.infer<typeof aiValidateResultSchema>;
type BackendTriageResult = z.infer<typeof aiTriageResultSchema>;
type BackendRequest = z.infer<typeof knowledgeRequestSchema>;
type BackendResult = z.infer<typeof knowledgeResultSchema>;
type BackendRequestOf<K extends KnowledgeRequestKind> = Extract<BackendRequest, { kind: K }>;
type BackendDone = Extract<BackendResult, { status: "done" }>;
type BackendFailed = Extract<BackendResult, { status: "failed" }>;

// The contract writes a request as one object whose `payload` is one of three
// shapes, and a result as one object with `result` and `error` optional. The
// Zod schemas are stricter where the contract's prose is: the payload is the
// one of the kind, and a result has `result` or `error` by its status. So the
// pieces are compared one by one, and the whole in one direction.
export type KnowledgeQueueAssertions = [
  // The three payloads: same fields, same types, all required.
  Expect<Equal<ContractUpsert, z.infer<typeof indexUpsertPayloadSchema>>>,
  Expect<Equal<ContractDelete, z.infer<typeof indexDeletePayloadSchema>>>,
  Expect<Equal<ContractReconcile, z.infer<typeof indexReconcilePayloadSchema>>>,
  // The request: the same four keys, the same kinds, the same payloads.
  Expect<Equal<keyof ContractRequest, keyof BackendRequest>>,
  Expect<Equal<ContractRequest["request_id"], BackendRequest["request_id"]>>,
  Expect<Equal<ContractRequest["organization_id"], BackendRequest["organization_id"]>>,
  Expect<Equal<ContractRequest["kind"], BackendRequest["kind"]>>,
  Expect<Equal<ContractRequest["kind"], KnowledgeRequestKind>>,
  // The payload of a request is one of ten, and each of the ten is compared
  // with its mirror: the three here, the three of a model below
  // (`KnowledgeAiAssertions`), the two long ones after them
  // (`KnowledgeBatchAssertions`) and the two of the auditor
  // (`KnowledgeAuditAssertions`). An eleventh payload in the contract fails
  // here.
  Expect<
    Equal<
      ContractRequest["payload"],
      | ContractUpsert
      | ContractDelete
      | ContractReconcile
      | ContractSuggestPayload
      | ContractValidatePayload
      | ContractTriagePayload
      | ContractAuditChatPayload
      | components["schemas"]["KnowledgeAiGenerateQuestionsPayload"]
      | ContractEvaluatePayload
      | components["schemas"]["KnowledgeAiAuditPayload"]
    >
  >,
  // Each kind carries its own payload.
  Expect<Equal<BackendRequestOf<"index.upsert">["payload"], ContractUpsert>>,
  Expect<Equal<BackendRequestOf<"index.delete">["payload"], ContractDelete>>,
  Expect<Equal<BackendRequestOf<"index.reconcile">["payload"], ContractReconcile>>,
  // Every request the backend builds is a request of the contract. An
  // `ai.evaluate` is the exception to the letter: its `agent_config` is read
  // with the schema of the dispatch, whose type does not spell out the
  // profiles (they are checked at run time). It is compared piece by piece
  // in `KnowledgeBatchAssertions`.
  Expect<Exclude<BackendRequest, { kind: "ai.evaluate" }> extends ContractRequest ? true : false>,
  // The result: the same statuses, the same kinds, the same ids.
  Expect<Equal<ContractResult["status"], BackendResult["status"]>>,
  Expect<Equal<ContractResult["status"], KnowledgeResultStatus>>,
  Expect<Equal<ContractResult["kind"], BackendResult["kind"]>>,
  Expect<Equal<ContractResult["request_id"], BackendResult["request_id"]>>,
  Expect<Equal<ContractResult["organization_id"], BackendResult["organization_id"]>>,
  // `done` carries the open `result`; `failed` the closed `error`.
  Expect<Equal<NonNullable<ContractResult["result"]>, BackendDone["result"]>>,
  Expect<Equal<NonNullable<ContractResult["error"]>, BackendFailed["error"]>>,
  Expect<Equal<NonNullable<ContractResult["error"]>["code"], KnowledgeResultErrorCode>>,
  // Every result the backend accepts is a result of the contract.
  Expect<BackendResult extends ContractResult ? true : false>,
];

// The contract leaves the `result` of a model task open (a later version may
// add a field), which the generated type writes as an index signature next to
// the fields. This is the same type without that signature: the fields the
// harness sends today, one object per format.
type Declared<T> = T extends unknown
  ? { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] }
  : never;
type ValidateOf<V extends ContractValidateResult["verdict"]> = Extract<
  BackendValidateResult,
  { verdict: V }
>;
type TriageOf<O extends BackendTriageResult["outcome"]> = Extract<
  BackendTriageResult,
  { outcome: O }
>;
type ContractFinding = ContractValidateResult["findings"][number];

// The tasks that call a model (contract 1.4.0): three more kinds on the same
// two queues, what each one carries and answers, what a model consumed, and
// two more reasons to fail.
export type KnowledgeAiAssertions = [
  // The kinds are the three of the search copy and the ones of a model: the
  // three short ones, since 1.5.0 the long ones of the batch queue and,
  // since 1.6.0, the conversation with the auditor, a short one.
  Expect<Equal<KnowledgeIndexRequestKind, (typeof KNOWLEDGE_INDEX_REQUEST_KINDS)[number]>>,
  Expect<Equal<KnowledgeAiRequestKind, (typeof KNOWLEDGE_AI_REQUEST_KINDS)[number]>>,
  Expect<Equal<ContractRequest["kind"], KnowledgeIndexRequestKind | KnowledgeAiRequestKind>>,
  Expect<
    Equal<
      KnowledgeAiRequestKind,
      | "ai.suggest_answer"
      | "ai.validate"
      | "ai.triage"
      | "ai.audit_chat"
      | KnowledgeBatchRequestKind
    >
  >,
  // The three payloads: same fields, same types, all required.
  Expect<Equal<ContractSuggestPayload, z.infer<typeof aiSuggestAnswerPayloadSchema>>>,
  Expect<Equal<ContractValidatePayload, z.infer<typeof aiValidatePayloadSchema>>>,
  Expect<Equal<ContractTriagePayload, z.infer<typeof aiTriagePayloadSchema>>>,
  // Each kind carries its own payload.
  Expect<Equal<BackendRequestOf<"ai.suggest_answer">["payload"], ContractSuggestPayload>>,
  Expect<Equal<BackendRequestOf<"ai.validate">["payload"], ContractValidatePayload>>,
  Expect<Equal<BackendRequestOf<"ai.triage">["payload"], ContractTriagePayload>>,
  // The three results: the fields the contract declares, and no other.
  Expect<Equal<Declared<ContractSuggestResult>, BackendSuggestResult>>,
  Expect<Equal<Declared<ContractValidateResult>, BackendValidateResult>>,
  Expect<Equal<Declared<ContractTriageResult>, BackendTriageResult>>,
  // Every result the backend accepts is one the contract describes.
  Expect<BackendSuggestResult extends ContractSuggestResult ? true : false>,
  Expect<BackendValidateResult extends ContractValidateResult ? true : false>,
  Expect<BackendTriageResult extends ContractTriageResult ? true : false>,
  // A validation: the two verdicts, each with its list, and the finding.
  Expect<Equal<ContractValidateResult["verdict"], (typeof KNOWLEDGE_VALIDATE_VERDICTS)[number]>>,
  Expect<Equal<ValidateOf<"consistent">["findings"], ContractFinding[]>>,
  Expect<Equal<ValidateOf<"findings">["findings"], ContractFinding[]>>,
  Expect<Equal<ContractFinding["type"], (typeof KNOWLEDGE_FINDING_TYPES)[number]>>,
  // A triage: the three outcomes, and the reasons of a discard.
  Expect<Equal<ContractTriageResult["outcome"], (typeof KNOWLEDGE_TRIAGE_OUTCOMES)[number]>>,
  Expect<Equal<ContractTriageResult["outcome"], BackendTriageResult["outcome"]>>,
  Expect<
    Equal<
      Extract<ContractTriageResult, { outcome: "discard" }>["reason"],
      (typeof KNOWLEDGE_TRIAGE_DISCARD_REASONS)[number]
    >
  >,
  Expect<Equal<TriageOf<"discard">["reason"], (typeof KNOWLEDGE_TRIAGE_DISCARD_REASONS)[number]>>,
  // What a model consumed: the same four fields, optional on every result.
  Expect<Equal<ContractUsage, z.infer<typeof knowledgeUsageSchema>>>,
  Expect<Equal<ContractUsage, KnowledgeUsage>>,
  Expect<Equal<ContractResult["usage"], BackendDone["usage"]>>,
  Expect<Equal<ContractResult["usage"], BackendFailed["usage"]>>,
  Expect<undefined extends BackendResult["usage"] ? true : false>,
  // The six codes are the four any request can fail with and the two of a
  // model call.
  Expect<Equal<KnowledgeIndexErrorCode, (typeof KNOWLEDGE_INDEX_ERROR_CODES)[number]>>,
  Expect<
    Equal<
      KnowledgeResultErrorCode,
      KnowledgeIndexErrorCode | (typeof KNOWLEDGE_LLM_ERROR_CODES)[number]
    >
  >,
  Expect<Equal<(typeof KNOWLEDGE_LLM_ERROR_CODES)[number], "llm_failed" | "llm_invalid_output">>,
];

// The contract ties `reference` to `expect` with a `oneOf` next to the
// fields, which the generated type writes as an intersection. This is the
// same type with each format written out as one object.
type Flat<T> = T extends unknown ? { [K in keyof T]: T[K] } : never;
type EvaluateOf<T, M extends KnowledgeEvaluateMode> = Extract<T, { mode: M }>;
type ContractChange = EvaluateOf<ContractEvaluatePayload, "review">["changes"][number];
type ContractResultEntry = ContractEvaluateResult["results"][number];
type BackendGenerateResult = z.infer<typeof aiGenerateQuestionsResultSchema>;
type BackendEvaluatePayload = z.infer<typeof aiEvaluatePayloadSchema>;
type BackendEvaluateQuestion = z.infer<typeof aiEvaluateQuestionSchema>;
type BackendEvaluateResult = z.infer<typeof aiEvaluateResultSchema>;
type BackendResultEntry = z.infer<typeof aiEvaluateResultEntrySchema>;
type BackendAgentConfig = BackendEvaluatePayload["agent_config"];
type WithoutAgentConfig<T> = T extends unknown ? Omit<T, "agent_config"> : never;

// Test questions and evaluation rounds (contract 1.5.0): two long kinds that
// travel on a third queue, what each one carries and answers.
export type KnowledgeBatchAssertions = [
  // The two kinds and, since 1.6.0, the report of the auditor: no other.
  Expect<Equal<KnowledgeBatchRequestKind, (typeof KNOWLEDGE_BATCH_REQUEST_KINDS)[number]>>,
  Expect<Equal<KnowledgeBatchRequestKind, "ai.generate_questions" | "ai.evaluate" | "ai.audit">>,
  Expect<KnowledgeBatchRequestKind extends ContractRequest["kind"] ? true : false>,

  // A generation: same fields, same types, all required.
  Expect<Equal<ContractGeneratePayload, z.infer<typeof aiGenerateQuestionsPayloadSchema>>>,
  Expect<Equal<ContractGeneratePayload, AiGenerateQuestionsPayload>>,
  Expect<Equal<BackendRequestOf<"ai.generate_questions">["payload"], ContractGeneratePayload>>,

  // A round: the two modes, each with its own keys. Only a review round has
  // `changes`.
  Expect<Equal<ContractEvaluatePayload["mode"], BackendEvaluatePayload["mode"]>>,
  Expect<Equal<ContractEvaluatePayload["mode"], (typeof KNOWLEDGE_EVALUATE_MODES)[number]>>,
  Expect<Equal<ContractEvaluatePayload["mode"], KnowledgeEvaluateMode>>,
  Expect<
    Equal<
      keyof EvaluateOf<ContractEvaluatePayload, "full">,
      keyof EvaluateOf<BackendEvaluatePayload, "full">
    >
  >,
  Expect<
    Equal<
      keyof EvaluateOf<ContractEvaluatePayload, "review">,
      keyof EvaluateOf<BackendEvaluatePayload, "review">
    >
  >,
  Expect<"changes" extends keyof EvaluateOf<BackendEvaluatePayload, "full"> ? false : true>,
  Expect<Equal<ContractEvaluatePayload["locale"], BackendEvaluatePayload["locale"]>>,
  Expect<Equal<BackendRequestOf<"ai.evaluate">["payload"], AiEvaluatePayload>>,
  Expect<Equal<BackendEvaluatePayload, AiEvaluatePayload>>,
  // A test question: the same five fields, and the reference a text exactly
  // with an expected answer.
  Expect<Equal<Flat<ContractEvaluateQuestion>, BackendEvaluateQuestion>>,
  Expect<Equal<Flat<ContractEvaluateQuestion>, AiEvaluateQuestion>>,
  Expect<
    Equal<
      Flat<ContractEvaluatePayload["questions"][number]>,
      BackendEvaluatePayload["questions"][number]
    >
  >,
  Expect<Equal<ContractEvaluateQuestion["expect"], BackendEvaluateQuestion["expect"]>>,
  Expect<
    Equal<ContractEvaluateQuestion["expect"], (typeof KNOWLEDGE_EVALUATE_EXPECTATIONS)[number]>
  >,
  Expect<Equal<ContractEvaluateQuestion["expect"], KnowledgeEvaluateExpectation>>,
  Expect<Equal<Extract<BackendEvaluateQuestion, { expect: "answer" }>["reference"], string>>,
  Expect<Equal<Extract<BackendEvaluateQuestion, { expect: "handoff" }>["reference"], null>>,
  // A pending change: the content of an `index.upsert` without its revision.
  Expect<Equal<ContractChange, z.infer<typeof aiEvaluateChangeSchema>>>,
  Expect<Equal<ContractChange, AiEvaluateChange>>,
  Expect<Equal<ContractChange, EvaluateOf<BackendEvaluatePayload, "review">["changes"][number]>>,
  Expect<Equal<ContractChange, Omit<ContractUpsert, "revision">>>,
  // `agent_config` is the one of a dispatch: the very type the dispatch
  // payload has, with no key the contract does not declare, and with the two
  // texts a dispatch always sends.
  Expect<Equal<BackendAgentConfig, DispatchPayload["agent_config"]>>,
  Expect<keyof BackendAgentConfig extends keyof Declared<ContractAgentConfig> ? true : false>,
  Expect<
    Pick<BackendAgentConfig, "default_model" | "system_prompt"> extends Pick<
      ContractAgentConfig,
      "default_model" | "system_prompt"
    >
      ? true
      : false
  >,
  // Apart from it, every round the backend builds is a round of the contract.
  Expect<
    WithoutAgentConfig<BackendEvaluatePayload> extends WithoutAgentConfig<ContractEvaluatePayload>
      ? true
      : false
  >,

  // The two results: the fields the contract declares, and no other.
  Expect<Equal<Declared<ContractGenerateResult>, BackendGenerateResult>>,
  Expect<Equal<Declared<ContractGenerateResult>, AiGenerateQuestionsResult>>,
  Expect<Equal<Declared<ContractEvaluateResult>, BackendEvaluateResult>>,
  Expect<Equal<Declared<ContractEvaluateResult>, AiEvaluateResult>>,
  // Every result the backend accepts is one the contract describes.
  Expect<BackendGenerateResult extends ContractGenerateResult ? true : false>,
  Expect<BackendEvaluateResult extends ContractEvaluateResult ? true : false>,
  // One question a generation wrote, and one entry of a round.
  Expect<
    Equal<ContractGenerateResult["questions"][number], z.infer<typeof aiGeneratedQuestionSchema>>
  >,
  Expect<Equal<ContractGenerateResult["questions"][number], AiGeneratedQuestion>>,
  Expect<Equal<ContractResultEntry, BackendResultEntry>>,
  Expect<Equal<ContractResultEntry, AiEvaluateResultEntry>>,
  Expect<
    Equal<NonNullable<ContractResultEntry["outcome"]>, (typeof KNOWLEDGE_EVALUATE_OUTCOMES)[number]>
  >,
  Expect<Equal<NonNullable<ContractResultEntry["outcome"]>, KnowledgeEvaluateOutcome>>,
  Expect<
    Equal<
      NonNullable<ContractResultEntry["handoff_cause"]>,
      (typeof KNOWLEDGE_EVALUATE_HANDOFF_CAUSES)[number]
    >
  >,
  Expect<Equal<NonNullable<ContractResultEntry["handoff_cause"]>, KnowledgeEvaluateHandoffCause>>,
];

// The contract leaves a finding of the auditor and its fix open, as it leaves
// a result. These are the same types without their index signatures: the
// fields the harness sends today, the fix one object per format.
type DeclaredAuditFix = Declared<ContractAuditFix>;
type DeclaredAuditFinding = Flat<
  Omit<Declared<ContractAuditFinding>, "fix"> & { fix: DeclaredAuditFix | null }
>;
type BackendAuditFinding = z.infer<typeof aiAuditFindingSchema>;
type BackendAuditFix = z.infer<typeof aiAuditFixSchema>;
type BackendAuditResult = z.infer<typeof aiAuditResultSchema>;
type BackendAuditChatResult = z.infer<typeof aiAuditChatResultSchema>;

// The auditor of the knowledge base (contract 1.6.0): its report, a long kind
// of the batch queue, and the conversation with it, a short kind; what each
// one carries and answers, and the finding the two results share.
export type KnowledgeAuditAssertions = [
  // The two kinds call a model, and only the report is a long one.
  Expect<"ai.audit" | "ai.audit_chat" extends KnowledgeAiRequestKind ? true : false>,
  Expect<"ai.audit" extends KnowledgeBatchRequestKind ? true : false>,
  Expect<"ai.audit_chat" extends KnowledgeBatchRequestKind ? false : true>,

  // A report: same fields, same types, all required.
  Expect<Equal<ContractAuditPayload, z.infer<typeof aiAuditPayloadSchema>>>,
  Expect<Equal<ContractAuditPayload, AiAuditPayload>>,
  Expect<Equal<BackendRequestOf<"ai.audit">["payload"], ContractAuditPayload>>,
  // A published item is named by its id and its version. An item in review
  // is the content of a pending change of a review round, with an answer
  // that may be missing.
  Expect<Equal<ContractAuditPayload["published"][number], AiAuditItemRef>>,
  Expect<Equal<ContractAuditPayload["in_review"][number], AiAuditInReviewItem>>,
  Expect<
    Equal<Omit<ContractAuditPayload["in_review"][number], "answer">, Omit<ContractChange, "answer">>
  >,
  Expect<Equal<ContractAuditPayload["in_review"][number]["answer"], string | null>>,

  // A message to the auditor: same fields, same types, all required.
  Expect<Equal<ContractAuditChatPayload, z.infer<typeof aiAuditChatPayloadSchema>>>,
  Expect<Equal<ContractAuditChatPayload, AiAuditChatPayload>>,
  Expect<Equal<BackendRequestOf<"ai.audit_chat">["payload"], ContractAuditChatPayload>>,
  Expect<Equal<ContractAuditChatPayload["history"][number], AiAuditChatMessage>>,
  Expect<
    Equal<
      ContractAuditChatPayload["history"][number]["role"],
      (typeof KNOWLEDGE_AUDIT_CHAT_ROLES)[number]
    >
  >,
  Expect<Equal<ContractAuditChatPayload["history"][number]["role"], KnowledgeAuditChatRole>>,

  // A finding: the fields the contract declares, of the finding and of its
  // fix, and no other.
  Expect<Equal<DeclaredAuditFinding, BackendAuditFinding>>,
  Expect<Equal<DeclaredAuditFinding, AiAuditFinding>>,
  Expect<Equal<DeclaredAuditFix, BackendAuditFix>>,
  Expect<Equal<DeclaredAuditFix, AiAuditFix>>,
  Expect<Equal<ContractAuditFinding["items"][number], AiAuditItemRef>>,
  // Its types are the three a finding of a validation has.
  Expect<Equal<ContractAuditFinding["type"], (typeof KNOWLEDGE_AUDIT_FINDING_TYPES)[number]>>,
  Expect<Equal<ContractAuditFinding["type"], KnowledgeAuditFindingType>>,
  Expect<Equal<ContractAuditFinding["type"], ContractFinding["type"]>>,
  Expect<Equal<ContractAuditFinding["severity"], (typeof KNOWLEDGE_AUDIT_SEVERITIES)[number]>>,
  Expect<Equal<ContractAuditFinding["severity"], KnowledgeAuditSeverity>>,
  Expect<Equal<ContractAuditFix["kind"], (typeof KNOWLEDGE_AUDIT_FIX_KINDS)[number]>>,
  Expect<Equal<ContractAuditFix["kind"], KnowledgeAuditFixKind>>,
  Expect<Equal<BackendAuditFix["kind"], KnowledgeAuditFixKind>>,
  // Every finding the backend accepts is one the contract describes.
  Expect<BackendAuditFinding extends ContractAuditFinding ? true : false>,

  // The two results: the fields the contract declares, and no other. Each
  // carries the finding compared above.
  Expect<Equal<keyof Declared<ContractAuditResult>, keyof BackendAuditResult>>,
  Expect<
    Equal<Omit<Declared<ContractAuditResult>, "findings">, Omit<BackendAuditResult, "findings">>
  >,
  Expect<Equal<ContractAuditResult["findings"][number], ContractAuditFinding>>,
  Expect<Equal<BackendAuditResult["findings"][number], BackendAuditFinding>>,
  Expect<Equal<BackendAuditResult, AiAuditResult>>,
  Expect<Equal<keyof Declared<ContractAuditChatResult>, keyof BackendAuditChatResult>>,
  Expect<
    Equal<
      Omit<Declared<ContractAuditChatResult>, "proposal">,
      Omit<BackendAuditChatResult, "proposal">
    >
  >,
  Expect<Equal<ContractAuditChatResult["proposal"], ContractAuditFinding | null>>,
  Expect<Equal<BackendAuditChatResult["proposal"], BackendAuditFinding | null>>,
  Expect<Equal<BackendAuditChatResult, AiAuditChatResult>>,
  // Every result the backend accepts is one the contract describes.
  Expect<BackendAuditResult extends ContractAuditResult ? true : false>,
  Expect<BackendAuditChatResult extends ContractAuditChatResult ? true : false>,
];

describe("harness contract: knowledge queue messages", () => {
  const ids = {
    request_id: "5d1c9e2a-3b4f-4a6d-8c7e-9f0a1b2c3d4e",
    organization_id: "9b2e7c3a-4d5e-4f70-8192-a3b4c5d6e7f8",
  };
  const item = "2f6a8c1e-7b3d-4e5f-9a0b-1c2d3e4f5a6b";
  const version = "7e4b2d9c-1a3f-4c6e-8b5d-0f9e8d7c6b5a";

  const suggestPayload: ContractSuggestPayload = {
    question: "Do you open on Saturdays?",
    category: null,
    locale: "en-US",
    instructions: "",
    services: [{ name: "Consultation", duration_minutes: 30, price_amount: null, currency: "USD" }],
  };
  const validatePayload: ContractValidatePayload = {
    item_id: item,
    version_id: version,
    question: "What are your opening hours?",
    answer: null,
    category: "Service",
    keywords: ["hours"],
    sensitive: false,
    locale: "en-US",
  };
  const triagePayload: ContractTriagePayload = {
    text: "u open saturday?",
    locale: "en-US",
    candidates: [{ item_id: item, question: "Do you open on weekends?" }],
  };
  const modelUsage: ContractUsage = {
    input_tokens: 1200,
    output_tokens: 85,
    cost_usd_micros: null,
    model: "example/model-small",
  };
  const question = "c4d5e6f7-0a1b-4c2d-8e3f-4a5b6c7d8e9f";
  const otherQuestion = "d5e6f7a8-1b2c-4d3e-9f4a-5b6c7d8e9f0a";
  const generatePayload: ContractGeneratePayload = {
    locale: "en-US",
    items: [
      {
        item_id: item,
        question: "What are your opening hours?",
        answer: "We open at nine, Monday to Friday.",
        sensitive: false,
        want: 3,
        existing: ["What time do you open?"],
      },
    ],
    off_base: { want: 2, existing: ["Do you sell gift cards?"] },
  };
  const roundQuestions: ContractEvaluateQuestion[] = [
    {
      question_id: question,
      text: "What time do you open?",
      expect: "answer",
      reference: "We open at nine, Monday to Friday.",
      item_id: item,
    },
    {
      question_id: otherQuestion,
      text: "Do you sell gift cards?",
      expect: "handoff",
      reference: null,
      item_id: null,
    },
  ];
  const roundAgent: ContractAgentConfig = {
    system_prompt: "You are the assistant of a clinic.",
    default_model: "example/model-small",
    agents: {
      attendant: { system_prompt: "You are the attendant.", tools: ["search-faq"] },
    },
    routing: { default: "attendant", complaint: "human" },
  };
  const fullRound: ContractEvaluatePayload = {
    mode: "full",
    locale: "en-US",
    agent_config: roundAgent,
    questions: roundQuestions,
  };
  const roundChange: ContractChange = {
    item_id: item,
    version_id: version,
    question: "What are your opening hours?",
    answer: "We open at nine, Monday to Saturday.",
    keywords: ["hours", "opening"],
    category: "Service",
    sensitive: false,
  };
  const reviewRound: ContractEvaluatePayload = {
    mode: "review",
    locale: "en-US",
    agent_config: roundAgent,
    questions: roundQuestions,
    changes: [roundChange],
  };
  const generated: ContractGenerateResult = {
    questions: [
      { text: "Which days are you open?", item_id: item },
      { text: "Do you accept cryptocurrency?", item_id: null },
    ],
    dropped: 1,
  };
  const evaluated: ContractEvaluateResult = {
    profile: "attendant",
    answer_model: "example/model-small",
    judge_model: "example/model-large",
    results: [
      {
        question_id: question,
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: true,
        judged: true,
        reason: "The answer gives the same hours as the reference.",
        answer: "We open at nine, Monday to Friday.",
        retrieved_item_ids: [item],
        reference_retrieved: true,
        best_score: 0.82,
      },
      {
        question_id: otherQuestion,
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
      },
      {
        question_id: "e6f7a8b9-2c3d-4e4f-8a5b-6c7d8e9f0a1b",
        evaluated: false,
        outcome: null,
        handoff_cause: null,
        passed: null,
        judged: false,
        reason: null,
        answer: null,
        retrieved_item_ids: [item],
        reference_retrieved: null,
        best_score: 0.74,
      },
    ],
  };

  const otherItem = "3a7b9d2f-8c4e-4f6a-9b1c-2d3e4f5a6b7c";
  const otherVersion = "8f5c3e0d-2b4a-4d7f-9c6e-1a0f9e8d7c6b";
  const auditPayload: ContractAuditPayload = {
    locale: "en-US",
    published: [{ item_id: item, version_id: version }],
    in_review: [
      {
        item_id: otherItem,
        version_id: otherVersion,
        question: "Do you open on Saturdays?",
        answer: null,
        keywords: ["saturday"],
        category: "Service",
        sensitive: false,
      },
    ],
  };
  const auditChatPayload: ContractAuditChatPayload = {
    locale: "en-US",
    message: "Do these two items say the same thing?",
    history: [
      { role: "user", text: "Which items talk about Saturdays?" },
      { role: "assistant", text: "Two items do: the opening hours and the Saturday service." },
    ],
    item_ids: [item, otherItem],
  };
  const findingItems: ContractAuditFinding["items"] = [
    { item_id: item, version_id: version },
    { item_id: otherItem, version_id: otherVersion },
  ];
  const rewritten: ContractAuditFinding = {
    type: "contradiction",
    severity: "high",
    items: findingItems,
    explanation: "One item says there is service on Saturdays and the other says there is none.",
    fix: {
      kind: "rewrite",
      item_id: otherItem,
      question: "Do you open on Saturdays?",
      answer: "No. We open from Monday to Friday, from nine to six.",
    },
  };
  const merged: ContractAuditFinding = {
    type: "overlap",
    severity: "medium",
    items: findingItems,
    explanation: "The two items answer the same question about the opening hours.",
    fix: {
      kind: "merge",
      keep_item_id: item,
      archive_item_ids: [otherItem],
      question: "What are your opening hours?",
      answer: "Monday to Friday, from nine to six. We are closed on weekends.",
    },
  };
  const unfixed: ContractAuditFinding = {
    type: "ambiguity",
    severity: "low",
    items: findingItems,
    explanation: "The two items talk about hours and it is not clear which holds on holidays.",
    fix: null,
  };
  const audited: ContractAuditResult = {
    audited: 42,
    skipped: 1,
    groups: 9,
    groups_left_out: 0,
    findings: [rewritten, merged, unfixed],
    findings_left_out: 0,
  };
  const chatted: ContractAuditChatResult = {
    answer: "No: one says there is service on Saturdays and the other says there is none.",
    cited_item_ids: [item, otherItem],
    proposal: rewritten,
  };

  const requests: Array<[string, ContractRequest]> = [
    [
      "index.upsert",
      {
        ...ids,
        kind: "index.upsert",
        payload: {
          item_id: item,
          version_id: version,
          revision: 3,
          question: "What are your opening hours?",
          answer: "We open at nine, Monday to Friday.",
          keywords: ["hours", "opening"],
          category: "Service",
          sensitive: false,
        },
      },
    ],
    ["index.delete", { ...ids, kind: "index.delete", payload: { item_id: item, revision: 4 } }],
    ["index.reconcile", { ...ids, kind: "index.reconcile", payload: { keep: [item] } }],
    ["index.reconcile of nothing", { ...ids, kind: "index.reconcile", payload: { keep: [] } }],
    ["ai.suggest_answer (1.4.0)", { ...ids, kind: "ai.suggest_answer", payload: suggestPayload }],
    ["ai.validate (1.4.0)", { ...ids, kind: "ai.validate", payload: validatePayload }],
    ["ai.triage (1.4.0)", { ...ids, kind: "ai.triage", payload: triagePayload }],
    [
      "ai.generate_questions (1.5.0)",
      { ...ids, kind: "ai.generate_questions", payload: generatePayload },
    ],
    ["ai.evaluate of a full round (1.5.0)", { ...ids, kind: "ai.evaluate", payload: fullRound }],
    [
      "ai.evaluate of a review round (1.5.0)",
      { ...ids, kind: "ai.evaluate", payload: reviewRound },
    ],
    ["ai.audit (1.6.0)", { ...ids, kind: "ai.audit", payload: auditPayload }],
    ["ai.audit_chat (1.6.0)", { ...ids, kind: "ai.audit_chat", payload: auditChatPayload }],
  ];

  it.each(requests)("accepts a contract-shaped request: %s", (_label, request) => {
    const parsed = knowledgeRequestSchema.safeParse(request);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(request);
  });

  it("refuses what the contract's type alone would let through: the payload of another kind", () => {
    const mixed: ContractRequest = {
      ...ids,
      kind: "index.upsert",
      payload: { item_id: item, revision: 4 },
    };
    expect(knowledgeRequestSchema.safeParse(mixed).success).toBe(false);
    const mixedTask: ContractRequest = { ...ids, kind: "ai.triage", payload: suggestPayload };
    expect(knowledgeRequestSchema.safeParse(mixedTask).success).toBe(false);
  });

  const results: Array<[string, ContractResult]> = [
    [
      "done index.upsert",
      {
        ...ids,
        kind: "index.upsert",
        status: "done",
        result: { item_id: item, version_id: version, chunks: 1, reembedded: true, applied: true },
      },
    ],
    [
      "done index.delete that changed nothing",
      {
        ...ids,
        kind: "index.delete",
        status: "done",
        result: { item_id: item, deleted: false, applied: false },
      },
    ],
    ["done index.reconcile", { ...ids, kind: "index.reconcile", status: "done", result: {} }],
    [
      "failed",
      {
        ...ids,
        kind: "index.upsert",
        status: "failed",
        error: { code: "embedding_failed", message: "The embedding could not be computed." },
      },
    ],
    [
      "done ai.suggest_answer with what the model consumed (1.4.0)",
      {
        ...ids,
        kind: "ai.suggest_answer",
        status: "done",
        result: {
          suggestion: "Yes, from nine to one.",
          missing: [],
          used_item_ids: [],
          compared: 0,
        },
        usage: modelUsage,
      },
    ],
    [
      "failed ai.validate after the model was called (1.4.0)",
      {
        ...ids,
        kind: "ai.validate",
        status: "failed",
        error: { code: "llm_invalid_output", message: "The model answered outside the format." },
        usage: modelUsage,
      },
    ],
    [
      "failed ai.triage before any model was called (1.4.0)",
      {
        ...ids,
        kind: "ai.triage",
        status: "failed",
        error: { code: "llm_failed", message: "The model could not be called." },
      },
    ],
    [
      "done ai.generate_questions (1.5.0)",
      {
        ...ids,
        kind: "ai.generate_questions",
        status: "done",
        result: generated,
        usage: modelUsage,
      },
    ],
    [
      "done ai.evaluate, with the model that answered in usage (1.5.0)",
      { ...ids, kind: "ai.evaluate", status: "done", result: evaluated, usage: modelUsage },
    ],
    [
      "failed ai.evaluate (1.5.0)",
      {
        ...ids,
        kind: "ai.evaluate",
        status: "failed",
        error: { code: "store_failed", message: "The search copy could not be read or written." },
      },
    ],
    [
      "done ai.audit (1.6.0)",
      { ...ids, kind: "ai.audit", status: "done", result: audited, usage: modelUsage },
    ],
    [
      "done ai.audit_chat (1.6.0)",
      { ...ids, kind: "ai.audit_chat", status: "done", result: chatted, usage: modelUsage },
    ],
    [
      "failed ai.audit (1.6.0)",
      {
        ...ids,
        kind: "ai.audit",
        status: "failed",
        error: { code: "llm_invalid_output", message: "The model answered outside the format." },
        usage: modelUsage,
      },
    ],
  ];

  it.each(results)("accepts a contract-shaped result: %s", (_label, result) => {
    const parsed = knowledgeResultSchema.safeParse(result);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(result);
  });

  it("refuses what the contract's type alone would let through: a result with neither or both", () => {
    const neither: ContractResult = { ...ids, kind: "index.delete", status: "done" };
    const both: ContractResult = {
      ...ids,
      kind: "index.delete",
      status: "failed",
      result: {},
      error: { code: "internal", message: "The request failed inside the harness." },
    };
    expect(knowledgeResultSchema.safeParse(neither).success).toBe(false);
    expect(knowledgeResultSchema.safeParse(both).success).toBe(false);
  });

  it("accepts the payloads of the model tasks written with the contract's types (1.4.0)", () => {
    expect(aiSuggestAnswerPayloadSchema.parse(suggestPayload)).toEqual(suggestPayload);
    expect(aiValidatePayloadSchema.parse(validatePayload)).toEqual(validatePayload);
    expect(aiTriagePayloadSchema.parse(triagePayload)).toEqual(triagePayload);
    expect(knowledgeUsageSchema.parse(modelUsage)).toEqual(modelUsage);
  });

  it("accepts the results of the model tasks written with the contract's types (1.4.0)", () => {
    const suggested: ContractSuggestResult = {
      suggestion: "Yes, we open on Saturdays, from nine to one.",
      missing: ["Opening hours on holidays"],
      used_item_ids: [item],
      compared: 4,
    };
    const consistent: ContractValidateResult = { verdict: "consistent", compared: 6, findings: [] };
    const withFindings: ContractValidateResult = {
      verdict: "findings",
      compared: 6,
      findings: [
        { type: "contradiction", item_id: item, explanation: "The published item says otherwise." },
      ],
    };
    const triaged: ContractTriageResult[] = [
      { outcome: "match", item_id: item },
      { outcome: "new", question: "Do you open on Saturdays?", category: null },
      { outcome: "discard", reason: "personal_data" },
    ];
    expect(aiSuggestAnswerResultSchema.parse(suggested)).toEqual(suggested);
    expect(aiValidateResultSchema.parse(consistent)).toEqual(consistent);
    expect(aiValidateResultSchema.parse(withFindings)).toEqual(withFindings);
    for (const result of triaged) expect(aiTriageResultSchema.parse(result)).toEqual(result);
  });

  it("refuses what the contract's type alone would let through: a verdict against its list", () => {
    // The generated type cannot say that `consistent` has no finding and that
    // `findings` has at least one; the contract's prose and its `oneOf` do.
    const impossible: ContractValidateResult[] = [
      {
        verdict: "consistent",
        compared: 1,
        findings: [{ type: "overlap", item_id: item, explanation: "The two say the same." }],
      },
      { verdict: "findings", compared: 1, findings: [] },
    ];
    for (const result of impossible) {
      expect(aiValidateResultSchema.safeParse(result).success, result.verdict).toBe(false);
    }
  });

  it("accepts the payloads of the two long kinds written with the contract's types (1.5.0)", () => {
    expect(aiGenerateQuestionsPayloadSchema.parse(generatePayload)).toEqual(generatePayload);
    expect(aiEvaluatePayloadSchema.parse(fullRound)).toEqual(fullRound);
    expect(aiEvaluatePayloadSchema.parse(reviewRound)).toEqual(reviewRound);
    for (const entry of roundQuestions) {
      expect(aiEvaluateQuestionSchema.parse(entry)).toEqual(entry);
    }
    expect(aiEvaluateChangeSchema.parse(roundChange)).toEqual(roundChange);
  });

  it("accepts the results of the two long kinds written with the contract's types (1.5.0)", () => {
    expect(aiGenerateQuestionsResultSchema.parse(generated)).toEqual(generated);
    expect(aiEvaluateResultSchema.parse(evaluated)).toEqual(evaluated);
    for (const entry of evaluated.results) {
      expect(aiEvaluateResultEntrySchema.parse(entry)).toEqual(entry);
    }
    expect(aiGeneratedQuestionSchema.parse(generated.questions[0])).toEqual(generated.questions[0]);
    // No profile and no judge: the platform's defaults answered, and every
    // question went to a person.
    const unjudged: ContractEvaluateResult = {
      profile: null,
      answer_model: "example/model-small",
      judge_model: null,
      results: [evaluated.results[1]!],
    };
    expect(aiEvaluateResultSchema.parse(unjudged)).toEqual(unjudged);
  });

  it("refuses what the contract's type alone would let through: a generation that asks for nothing", () => {
    // The generated type cannot say that the wants add up to something and
    // to at most 300; the contract's prose and its `anyOf` do.
    const nothing: ContractGeneratePayload = {
      locale: "en-US",
      items: [],
      off_base: { want: 0, existing: [] },
    };
    const tooMuch: ContractGeneratePayload = {
      locale: "en-US",
      items: Array.from({ length: 38 }, (_unused, i) => ({
        ...generatePayload.items[0]!,
        item_id: `00000000-0000-7000-9000-${i.toString(16).padStart(12, "0")}`,
        want: 8,
      })),
      off_base: { want: 0, existing: [] },
    };
    expect(aiGenerateQuestionsPayloadSchema.safeParse(nothing).success).toBe(false);
    expect(aiGenerateQuestionsPayloadSchema.safeParse(tooMuch).success).toBe(false);
    const request: ContractRequest = { ...ids, kind: "ai.generate_questions", payload: nothing };
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(false);
  });

  it("refuses what the contract's type alone would let through: an id twice in a round", () => {
    const sameQuestion: ContractEvaluatePayload = {
      ...fullRound,
      questions: [roundQuestions[0]!, { ...roundQuestions[1]!, question_id: question }],
    };
    expect(aiEvaluatePayloadSchema.safeParse(sameQuestion).success).toBe(false);
    const sameItem: ContractEvaluatePayload = {
      ...reviewRound,
      changes: [roundChange, { ...roundChange, version_id: question }],
    };
    expect(aiEvaluatePayloadSchema.safeParse(sameItem).success).toBe(false);
  });

  it("refuses what the contract's type alone would let through: an entry against its own rules", () => {
    // The generated type of an entry is eleven independent fields; the
    // contract's prose ties them.
    type Entry = ContractEvaluateResult["results"][number];
    const [judged, handedOff, skipped] = evaluated.results as [Entry, Entry, Entry];
    const impossible: Array<[string, Entry]> = [
      ["not evaluated, with an outcome", { ...skipped, outcome: "answered" }],
      ["not evaluated, and passed", { ...skipped, passed: true }],
      ["not evaluated, and judged", { ...skipped, judged: true }],
      ["evaluated, without an outcome", { ...handedOff, outcome: null, handoff_cause: null }],
      ["evaluated, without passed", { ...judged, passed: null }],
      ["a handoff without its cause", { ...handedOff, handoff_cause: null }],
      ["an answer with the cause of a handoff", { ...judged, handoff_cause: "sensitive" }],
      ["a judged handoff", { ...handedOff, judged: true, reason: "It should have answered." }],
      ["a judged answer without the judge's sentence", { ...judged, reason: null }],
      ["a judged answer without the answer", { ...judged, answer: null }],
      ["a sentence of a judge nobody called", { ...judged, judged: false }],
    ];
    for (const [label, entry] of impossible) {
      expect(aiEvaluateResultEntrySchema.safeParse(entry).success, label).toBe(false);
      expect(
        aiEvaluateResultSchema.safeParse({ ...evaluated, results: [entry] }).success,
        label,
      ).toBe(false);
    }
  });

  it("refuses a round whose profiles a dispatch would refuse, which the contract's type lets through", () => {
    const lost: ContractEvaluatePayload = {
      ...fullRound,
      agent_config: { ...roundAgent, routing: { default: "nobody" } },
    };
    expect(aiEvaluatePayloadSchema.safeParse(lost).success).toBe(false);
  });

  it("accepts the payloads of the auditor written with the contract's types (1.6.0)", () => {
    expect(aiAuditPayloadSchema.parse(auditPayload)).toEqual(auditPayload);
    expect(aiAuditChatPayloadSchema.parse(auditChatPayload)).toEqual(auditChatPayload);
    // The first message of a conversation, about no item in particular.
    const first: ContractAuditChatPayload = {
      locale: "en-US",
      message: "Is there anything wrong with my questions and answers?",
      history: [],
      item_ids: [],
    };
    expect(aiAuditChatPayloadSchema.parse(first)).toEqual(first);
  });

  it("accepts the results of the auditor written with the contract's types (1.6.0)", () => {
    expect(aiAuditResultSchema.parse(audited)).toEqual(audited);
    expect(aiAuditChatResultSchema.parse(chatted)).toEqual(chatted);
    for (const finding of [rewritten, merged, unfixed]) {
      expect(aiAuditFindingSchema.parse(finding)).toEqual(finding);
    }
    for (const finding of [rewritten, merged]) {
      expect(aiAuditFixSchema.parse(finding.fix)).toEqual(finding.fix);
    }
    // A report that found nothing, and an answer that proposes nothing.
    const clean: ContractAuditResult = { ...audited, findings: [] };
    const plain: ContractAuditChatResult = { ...chatted, cited_item_ids: [], proposal: null };
    expect(aiAuditResultSchema.parse(clean)).toEqual(clean);
    expect(aiAuditChatResultSchema.parse(plain)).toEqual(plain);
  });

  it("refuses what the contract's type alone would let through: an audit of fewer than two items, or of an item twice", () => {
    // The generated type cannot say that the two lists carry two items
    // between them, nor that no item comes twice; the contract's prose and
    // its `anyOf` do.
    const reviewed = auditPayload.in_review[0]!;
    const impossible: Array<[string, ContractAuditPayload]> = [
      ["no item", { ...auditPayload, published: [], in_review: [] }],
      ["one published item alone", { ...auditPayload, in_review: [] }],
      ["one item in review alone", { ...auditPayload, published: [] }],
      [
        "a published item twice",
        {
          ...auditPayload,
          published: [
            { item_id: item, version_id: version },
            { item_id: item, version_id: otherVersion },
          ],
        },
      ],
      ["an item in review twice", { ...auditPayload, in_review: [reviewed, reviewed] }],
      ["an item in both lists", { ...auditPayload, in_review: [{ ...reviewed, item_id: item }] }],
    ];
    for (const [label, payload] of impossible) {
      expect(aiAuditPayloadSchema.safeParse(payload).success, label).toBe(false);
      const request: ContractRequest = { ...ids, kind: "ai.audit", payload };
      expect(knowledgeRequestSchema.safeParse(request).success, label).toBe(false);
    }
    const twice: ContractAuditChatPayload = { ...auditChatPayload, item_ids: [item, item] };
    expect(aiAuditChatPayloadSchema.safeParse(twice).success).toBe(false);
  });

  it("refuses what the contract's type alone would let through: a finding against its own rules", () => {
    // The generated type of a finding does not tie its fix to its items; the
    // contract's prose does.
    const outside = "4b8c0e3a-9d5f-4a7b-8c2d-3e4f5a6b7c8d";
    const impossible: Array<[string, ContractAuditFinding]> = [
      ["about one item", { ...unfixed, items: [findingItems[0]!] }],
      ["about the same item twice", { ...unfixed, items: [findingItems[0]!, findingItems[0]!] }],
      [
        "a rewrite of an item it is not about",
        {
          ...rewritten,
          fix: { kind: "rewrite", item_id: outside, question: "A question?", answer: "An answer." },
        },
      ],
      [
        "a merge that keeps an item it is not about",
        {
          ...merged,
          fix: {
            kind: "merge",
            keep_item_id: outside,
            archive_item_ids: [otherItem],
            question: "A question?",
            answer: "An answer.",
          },
        },
      ],
      [
        "a merge that archives an item it is not about",
        {
          ...merged,
          fix: {
            kind: "merge",
            keep_item_id: item,
            archive_item_ids: [outside],
            question: "A question?",
            answer: "An answer.",
          },
        },
      ],
      [
        "a merge that archives the item it keeps",
        {
          ...merged,
          fix: {
            kind: "merge",
            keep_item_id: item,
            archive_item_ids: [item],
            question: "A question?",
            answer: "An answer.",
          },
        },
      ],
      [
        "a merge that archives an item twice",
        {
          ...merged,
          fix: {
            kind: "merge",
            keep_item_id: item,
            archive_item_ids: [otherItem, otherItem],
            question: "A question?",
            answer: "An answer.",
          },
        },
      ],
    ];
    for (const [label, finding] of impossible) {
      expect(aiAuditFindingSchema.safeParse(finding).success, label).toBe(false);
      expect(
        aiAuditResultSchema.safeParse({ ...audited, findings: [finding] }).success,
        label,
      ).toBe(false);
      expect(
        aiAuditChatResultSchema.safeParse({ ...chatted, proposal: finding }).success,
        label,
      ).toBe(false);
    }
    const citedTwice: ContractAuditChatResult = { ...chatted, cited_item_ids: [item, item] };
    expect(aiAuditChatResultSchema.safeParse(citedTwice).success).toBe(false);
  });

  it("refuses a key the contract leaves room for in a finding and in its fix, until the mirror knows it", () => {
    // The contract leaves a finding and its fix open; the mirror is strict.
    const laterFinding: ContractAuditFinding = { ...unfixed, confidence: 0.9 };
    const laterFix: ContractAuditFinding = {
      ...rewritten,
      fix: {
        kind: "rewrite",
        item_id: otherItem,
        question: "A question?",
        answer: "An answer.",
        keywords: ["saturday"],
      },
    };
    expect(aiAuditFindingSchema.safeParse(laterFinding).success).toBe(false);
    expect(aiAuditFindingSchema.safeParse(laterFix).success).toBe(false);
    // The envelope takes such a result all the same: its `result` is open.
    const result: ContractResult = {
      ...ids,
      kind: "ai.audit",
      status: "done",
      result: { ...audited, findings: [laterFinding] },
    };
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
  });
});

// --- Agent profiles (harness contract 1.1.0) --------------------------------

type ContractProfile = components["schemas"]["AgentProfile"];
type ContractReasoning = NonNullable<ContractProfile["reasoning"]>;
type ContractEscalation = NonNullable<ContractReasoning["escalation"]>;
type ContractKnowledge = NonNullable<ContractProfile["knowledge"]>;
type BackendProfile = z.infer<typeof AgentProfileSchema>;
type BackendReasoning = NonNullable<BackendProfile["reasoning"]>;
type BackendEscalation = NonNullable<BackendReasoning["escalation"]>;
type BackendKnowledge = NonNullable<BackendProfile["knowledge"]>;

export type AgentProfileAssertions = [
  // One intent vocabulary on both sides.
  Expect<Equal<components["schemas"]["Intent"], (typeof INTENTS)[number]>>,
  Expect<Equal<ContractProfile["system_prompt"], BackendProfile["system_prompt"]>>,
  Expect<Equal<ContractProfile["tools"], BackendProfile["tools"]>>,
  Expect<
    Equal<NonNullable<ContractReasoning["default"]>, NonNullable<BackendReasoning["default"]>>
  >,
  Expect<
    Equal<
      NonNullable<ContractEscalation["escalate_to"]>,
      NonNullable<BackendEscalation["escalate_to"]>
    >
  >,
  Expect<
    Equal<
      NonNullable<ContractEscalation["on_failure"]>,
      NonNullable<BackendEscalation["on_failure"]>
    >
  >,
  Expect<Equal<NonNullable<ContractKnowledge["mode"]>, NonNullable<BackendKnowledge["mode"]>>>,
  Expect<
    Equal<
      NonNullable<ContractKnowledge["on_no_match"]>,
      NonNullable<BackendKnowledge["on_no_match"]>
    >
  >,
  Expect<
    Equal<NonNullable<ContractKnowledge["intents"]>, NonNullable<BackendKnowledge["intents"]>>
  >,
];

describe("agent profiles typed by the harness contract", () => {
  it("a profile set written with the contract's types passes the backend's check", () => {
    const profile: ContractProfile = {
      system_prompt: "You are the assistant.",
      tools: ["search-faq", "request-human"],
      reasoning: { default: "react" },
      knowledge: {
        mode: "auto",
        intents: ["question"],
        max_tokens: 1000,
        on_no_match: "handoff",
      },
    };
    const routing: components["schemas"]["AgentRouting"] = {
      default: "attendant",
      complaint: "human",
    };
    expect(checkAgentProfiles({ agents: { attendant: profile }, routing }).issues).toEqual([]);
  });
});

// --- Trace entries and the status body (harness contract 1.2.0) -------------

type ContractTrace = components["schemas"]["TraceEntry"];
type ContractTracesBody = operations["sendTrace"]["requestBody"]["content"]["application/json"];
type ContractTracesAnswer =
  operations["sendTrace"]["responses"][200]["content"]["application/json"];
type ContractStatusBody = operations["updateStatus"]["requestBody"]["content"]["application/json"];
// `attempt` has a default, so what the harness may send is the input type.
type BackendTraceIn = z.input<typeof TraceEntrySchema>;
type BackendTrace = z.output<typeof TraceEntrySchema>;
type BackendTracesBody = z.input<typeof TracesCallbackSchema>;
type BackendStatusIn = z.input<typeof StatusCallbackSchema>;

export type TraceContractAssertions = [
  // Same fields, same optionality, same types, same `type` values.
  Expect<Equal<ContractTrace, BackendTraceIn>>,
  Expect<Equal<ContractTrace["type"], BackendTrace["type"]>>,
  Expect<Equal<ContractTrace["usage"], BackendTraceIn["usage"]>>,
  // Once parsed, every entry belongs to an attempt.
  Expect<Equal<BackendTrace["attempt"], number>>,
  // Every body the harness may send passes the list check.
  Expect<ContractTracesBody extends BackendTracesBody ? true : false>,
  // The route answers both fields of the contract's 200 (optional there only
  // because a backend before 1.2.0 answers `accepted` alone), and nothing else.
  Expect<Equal<Required<ContractTracesAnswer>, TracesCallbackAnswer>>,
  Expect<TracesCallbackAnswer extends ContractTracesAnswer ? true : false>,
];

export type StatusContractAssertions = [
  // The backend accepts at least the statuses the contract declares (it also
  // keeps `paused` and `cancelled`, which the contract does not send).
  Expect<ContractStatusBody["status"] extends BackendStatusIn["status"] ? true : false>,
  Expect<Equal<ContractStatusBody["attempt"], BackendStatusIn["attempt"]>>,
  Expect<Equal<ContractStatusBody["failedReason"], BackendStatusIn["failedReason"]>>,
];

const step110: ContractTrace = {
  step: 0,
  type: "observation",
  content: "Found 3 free slots tomorrow.",
  timestamp: "2026-04-05T10:30:00.000Z",
};

const fullStep: ContractTrace = {
  step: 2,
  type: "llm",
  content: "The model asked for the calendar tool.",
  timestamp: "2026-04-05T10:30:01.250Z",
  name: "reason",
  attempt: 2,
  duration_ms: 840,
  model: "example/model-small",
  usage: { prompt_tokens: 1200, completion_tokens: 85 },
  cost_usd_micros: 231,
  input: { messages: 4 },
  output: { tool: "read-calendar" },
  is_error: false,
};

const traceTypes: Array<ContractTrace["type"]> = [
  "thought",
  "action",
  "observation",
  "classification",
  "retrieval",
  "llm",
  "tool_call",
  "outcome",
];

describe("harness contract: trace entry", () => {
  it("accepts a 1.1.0 entry with only the four required fields, as attempt 1", () => {
    const parsed = TraceEntrySchema.safeParse(step110);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data?.attempt).toBe(1);
  });

  it("accepts an entry with every optional field and keeps them", () => {
    const parsed = TraceEntrySchema.safeParse(fullStep);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).toEqual(fullStep);
  });

  it.each(traceTypes)("accepts the type %s", (type) => {
    expect(TraceEntrySchema.safeParse({ ...step110, type }).success).toBe(true);
  });

  it("accepts content of exactly 2000 characters", () => {
    expect(TraceEntrySchema.safeParse({ ...step110, content: "x".repeat(2000) }).success).toBe(
      true,
    );
  });

  it("drops a field the contract does not declare instead of refusing the entry", () => {
    const parsed = TraceEntrySchema.safeParse({ ...step110, future_field: "x" });
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty("future_field");
  });

  it.each([
    ["attempt 0", { ...step110, attempt: 0 }],
    ["an unknown type", { ...step110, type: "daydream" }],
    ["content of 2001 characters", { ...step110, content: "x".repeat(2001) }],
    ["a negative token count", { ...step110, usage: { prompt_tokens: -1 } }],
    ["a negative step", { ...step110, step: -1 }],
    ["a name of 121 characters", { ...step110, name: "x".repeat(121) }],
    ["a timestamp that is not a date-time", { ...step110, timestamp: "yesterday" }],
    ["a missing required field", { step: 0, type: "thought", content: "x" }],
  ])("refuses %s", (_label, entry) => {
    expect(TraceEntrySchema.safeParse(entry).success).toBe(false);
  });
});

describe("harness contract: /traces body", () => {
  it("accepts a contract-shaped body", () => {
    const body: ContractTracesBody = { traces: [step110, fullStep] };
    expect(TracesCallbackSchema.safeParse(body).success).toBe(true);
  });

  it("accepts 100 entries without validating each one (the route does)", () => {
    const parsed = TracesCallbackSchema.safeParse({
      traces: Array.from({ length: 100 }, () => ({ type: "daydream" })),
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses more than 100 entries", () => {
    expect(
      TracesCallbackSchema.safeParse({ traces: Array.from({ length: 101 }, () => step110) })
        .success,
    ).toBe(false);
  });

  it("refuses traces that are not a list", () => {
    expect(TracesCallbackSchema.safeParse({ traces: step110 }).success).toBe(false);
  });
});

describe("harness contract: /status body", () => {
  const bodies: Array<[string, ContractStatusBody]> = [
    ["running (1.1.0)", { status: "running" }],
    ["running with its attempt (1.2.0)", { status: "running", attempt: 2 }],
    [
      "dead_letter",
      {
        status: "dead_letter",
        action: "retry_exhausted",
        failedReason: "callback /complete failed: 503 Service Unavailable",
        attemptsMade: 7,
      },
    ],
  ];

  it.each(bodies)("accepts a contract-shaped body: %s", (_label, body) => {
    const parsed = StatusCallbackSchema.safeParse(body);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it("keeps the attempt and the failure reason", () => {
    const parsed = StatusCallbackSchema.parse({
      status: "dead_letter",
      attempt: 7,
      failedReason: "timeout",
    });
    expect(parsed).toMatchObject({ attempt: 7, failedReason: "timeout" });
  });

  it("accepts a dead_letter whose failure reason is very long", () => {
    const parsed = StatusCallbackSchema.safeParse({
      status: "dead_letter",
      failedReason: "x".repeat(20_000),
    });
    expect(parsed.success).toBe(true);
  });

  it.each([
    ["attempt 0", { status: "running", attempt: 0 }],
    ["a fractional attempt", { status: "running", attempt: 1.5 }],
  ])("refuses %s", (_label, body) => {
    expect(StatusCallbackSchema.safeParse(body).success).toBe(false);
  });
});

// --- Heartbeat (harness contract 1.2.0) --------------------------------------

type ContractHeartbeat = components["schemas"]["HarnessHeartbeat"];
type BackendHeartbeat = z.infer<typeof HarnessHeartbeatSchema>;

export type HeartbeatContractAssertions = [
  // Same five fields, same types, all required.
  Expect<Equal<ContractHeartbeat, BackendHeartbeat>>,
];

describe("harness contract: heartbeat value", () => {
  const value: ContractHeartbeat = {
    instance_id: "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11",
    version: "0.1.0",
    contract_version: "1.2.0",
    started_at: "2026-12-09T14:00:00.000Z",
    beat_at: "2026-12-09T14:05:15.000Z",
  };

  it("accepts a contract-shaped value", () => {
    expect(HarnessHeartbeatSchema.safeParse(value).success).toBe(true);
  });

  it("accepts the limits of the contract", () => {
    const atLimits = {
      ...value,
      instance_id: "x".repeat(120),
      version: "x".repeat(60),
      contract_version: "x".repeat(20),
    };
    expect(HarnessHeartbeatSchema.safeParse(atLimits).success).toBe(true);
  });

  it.each([
    ["an instance_id of 121 characters", { ...value, instance_id: "x".repeat(121) }],
    ["an empty version", { ...value, version: "" }],
    ["a version of 61 characters", { ...value, version: "x".repeat(61) }],
    ["a contract_version of 21 characters", { ...value, contract_version: "x".repeat(21) }],
    ["a beat_at that is not a date-time", { ...value, beat_at: "now" }],
  ])("refuses %s", (_label, beat) => {
    expect(HarnessHeartbeatSchema.safeParse(beat).success).toBe(false);
  });
});
