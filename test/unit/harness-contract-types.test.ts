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
import { HarnessHeartbeatSchema } from "@/integration/harness-heartbeat.js";
import {
  type KnowledgeRequestKind,
  type KnowledgeResultErrorCode,
  type KnowledgeResultStatus,
  type indexDeletePayloadSchema,
  type indexReconcilePayloadSchema,
  type indexUpsertPayloadSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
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

// --- Knowledge queues (harness contract 1.3.0) --------------------------------

type ContractRequest = components["schemas"]["KnowledgeRequest"];
type ContractUpsert = components["schemas"]["KnowledgeIndexUpsertPayload"];
type ContractDelete = components["schemas"]["KnowledgeIndexDeletePayload"];
type ContractReconcile = components["schemas"]["KnowledgeIndexReconcilePayload"];
type ContractResult = components["schemas"]["KnowledgeResult"];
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
  Expect<Equal<ContractRequest["payload"], BackendRequest["payload"]>>,
  // Each kind carries its own payload.
  Expect<Equal<BackendRequestOf<"index.upsert">["payload"], ContractUpsert>>,
  Expect<Equal<BackendRequestOf<"index.delete">["payload"], ContractDelete>>,
  Expect<Equal<BackendRequestOf<"index.reconcile">["payload"], ContractReconcile>>,
  // Every request the backend builds is a request of the contract.
  Expect<BackendRequest extends ContractRequest ? true : false>,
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

describe("harness contract: knowledge queue messages", () => {
  const ids = {
    request_id: "5d1c9e2a-3b4f-4a6d-8c7e-9f0a1b2c3d4e",
    organization_id: "9b2e7c3a-4d5e-4f70-8192-a3b4c5d6e7f8",
  };
  const item = "2f6a8c1e-7b3d-4e5f-9a0b-1c2d3e4f5a6b";
  const version = "7e4b2d9c-1a3f-4c6e-8b5d-0f9e8d7c6b5a";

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
