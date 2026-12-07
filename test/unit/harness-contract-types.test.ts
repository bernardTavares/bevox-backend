/**
 * Contract test: the Zod schemas of the harness callbacks against the
 * vendored harness OpenAPI (openapi/vendor/agent-harness-v1.yaml), through
 * the types generated from it (src/types/harness-contract.ts).
 *
 * Two layers:
 *  - compile time: `ContractAssertions` fails `pnpm typecheck` when an enum
 *    or a field of the schema drifts from the contract, and
 *    `BackendOpenApiAssertions` does the same against the backend's own
 *    OpenAPI (src/types/api.ts);
 *  - run time: payloads typed by the contract must parse with the schema.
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
  type ProposalSchema,
} from "@/integration/harness-callbacks.schema.js";
import type { components as BackendApi } from "@/types/api.js";
import type { components } from "@/types/harness-contract.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type ContractComplete = components["schemas"]["CompletePayload"];
type ContractProposal = NonNullable<ContractComplete["proposals"]>[number];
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
