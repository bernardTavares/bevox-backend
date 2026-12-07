import { describe, expect, it } from "vitest";

import {
  INTENTS,
  MAX_AGENT_PROFILES,
  checkAgentProfiles,
} from "@/integration/agent-profiles.schema.js";

const ATTENDANT = {
  system_prompt: "You are the assistant.",
  tools: ["search-faq", "request-human"],
};

function check(over: { agents?: unknown; routing?: unknown } = {}) {
  return checkAgentProfiles({
    agents: { attendant: ATTENDANT },
    routing: { default: "attendant", complaint: "human" },
    ...over,
  });
}

function messages(over: { agents?: unknown; routing?: unknown }): string[] {
  return check(over).issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("checkAgentProfiles", () => {
  it("accepts a valid set and returns it", () => {
    const { value, issues } = check();
    expect(issues).toEqual([]);
    expect(value).toEqual({
      agents: { attendant: ATTENDANT },
      routing: { default: "attendant", complaint: "human" },
    });
  });

  it("keeps the blocks of a profile as they were written", () => {
    const profile = {
      ...ATTENDANT,
      model: "openai/gpt-4o",
      reasoning: { default: "react", escalation: { on_failure: "abort" } },
      knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" },
    };
    expect(check({ agents: { attendant: profile } }).value?.agents["attendant"]).toEqual(profile);
  });

  it("knows the seven intents of the contract", () => {
    expect(INTENTS).toEqual([
      "scheduling",
      "scheduling_confirmation",
      "scheduling_cancellation",
      "scheduling_reschedule",
      "question",
      "complaint",
      "unknown",
    ]);
  });

  it("requires both agents and routing as objects", () => {
    expect(messages({ agents: undefined })).toEqual([
      "agents: agents must be an object keyed by profile name",
    ]);
    expect(messages({ routing: undefined })).toEqual(["routing: routing must be an object"]);
    expect(messages({ routing: ["attendant"] })).toEqual(["routing: routing must be an object"]);
  });

  it("rejects a name that is not lowercase kebab-case, and the reserved names", () => {
    for (const name of ["Attendant", "human", "request-human", "a".repeat(41)]) {
      const issues = messages({ agents: { [name]: ATTENDANT }, routing: { default: "human" } });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain(`agents.${name}: profile name must match`);
    }
  });

  it(`allows 1 to ${MAX_AGENT_PROFILES} profiles`, () => {
    expect(MAX_AGENT_PROFILES).toBe(8);
    expect(messages({ agents: {}, routing: { default: "human" } })).toEqual([
      "agents: agents must have 1 to 8 profiles",
    ]);
    const nine = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`profile-${i}`, ATTENDANT]),
    );
    expect(messages({ agents: nine, routing: { default: "human" } })).toEqual([
      "agents: agents must have 1 to 8 profiles",
    ]);
  });

  it("requires routing.default", () => {
    expect(messages({ routing: { complaint: "human" } })).toEqual([
      "routing.default: routing.default is required",
    ]);
  });

  it("rejects a routing key that is not an intent", () => {
    expect(messages({ routing: { default: "attendant", pricing: "attendant" } })).toEqual([
      'routing.pricing: "pricing" is not an intent',
    ]);
  });

  it("rejects a destination that is neither a profile nor human", () => {
    expect(messages({ routing: { default: "seller" } })).toEqual([
      'routing.default: destination must be "human" or the name of a profile in agents',
    ]);
  });

  it("rejects unknown keys, a repeated tool and values outside the limits", () => {
    expect(messages({ agents: { attendant: { ...ATTENDANT, persona: "x" } } })).toHaveLength(1);
    expect(
      messages({ agents: { attendant: { ...ATTENDANT, tools: ["search-faq", "search-faq"] } } }),
    ).toEqual(["agents.attendant.tools: tools must not repeat a name"]);
    expect(
      messages({ agents: { attendant: { ...ATTENDANT, knowledge: { max_tokens: 50 } } } }),
    ).toHaveLength(1);
    expect(messages({ agents: { attendant: { ...ATTENDANT, system_prompt: "" } } })).toHaveLength(
      1,
    );
  });

  it("returns no value when there is any issue", () => {
    expect(check({ routing: { default: "seller" } }).value).toBeUndefined();
  });
});
