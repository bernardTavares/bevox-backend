/**
 * Unit — the text an organization wrote for its agent, as a task that is not
 * a dispatch reads it (src/modules/orchestration/agent-profiles.ts,
 * `agentInstructionsOf` and `readAgentInstructions`): the profile of the
 * default route when the organization has profiles, otherwise its own
 * prompt, otherwise nothing. The database handle is a recorder.
 *
 * All texts are invented.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("@/config/env.js", () => ({ env: () => ({ DEFAULT_LLM_MODEL: "example/model" }) }));
vi.mock("@/db/client.js", () => ({ getDb: () => ({ execute: h.execute }) }));

import type { AgentProfiles } from "@/integration/agent-profiles.schema.js";
import {
  agentInstructionsOf,
  readAgentInstructions,
} from "@/modules/orchestration/agent-profiles.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f4000";

const RECEPTION = "You are the reception of the clinic.";
const BOOKING = "You book appointments.";
const OWN = "You are the assistant of this business.";

const profiles: AgentProfiles = {
  agents: {
    reception: { system_prompt: RECEPTION, tools: ["search-faq"] },
    booking: { system_prompt: BOOKING, tools: ["create-appointment"] },
  },
  routing: { default: "reception", scheduling: "booking", complaint: "human" },
};

function statements(): string[] {
  return h.execute.mock.calls.map(([statement]) =>
    new PgDialect()
      .sqlToQuery(statement as SQL)
      .sql.replace(/\s+/g, " ")
      .trim(),
  );
}

/** What the three reads give: the profiles, the routing and the organization's own prompt. */
function stored(v: { profiles?: unknown[]; routing?: unknown; prompt?: string | null }): void {
  h.execute.mockImplementation(async (statement: SQL) => {
    const text = new PgDialect().sqlToQuery(statement).sql;
    if (text.includes("FROM agent_profiles")) return { rows: v.profiles ?? [] };
    if (text.includes("routing_json")) {
      return { rows: v.routing === undefined ? [] : [{ routing_json: v.routing }] };
    }
    if (text.includes("system_prompt")) {
      return {
        rows: v.prompt === undefined || v.prompt === null ? [] : [{ system_prompt: v.prompt }],
      };
    }
    throw new Error("unexpected statement");
  });
}

const receptionRow = {
  name: "reception",
  system_prompt: RECEPTION,
  model: null,
  reasoning_json: null,
  tools_json: ["search-faq"],
  knowledge_json: null,
};

beforeEach(() => {
  h.execute.mockReset();
});

describe("agentInstructionsOf", () => {
  it("with profiles: the prompt of the profile the default route names", () => {
    expect(agentInstructionsOf(profiles, OWN)).toBe(RECEPTION);
    expect(
      agentInstructionsOf(
        { ...profiles, routing: { ...profiles.routing, default: "booking" } },
        OWN,
      ),
    ).toBe(BOOKING);
  });

  it("without profiles: the organization's own prompt", () => {
    expect(agentInstructionsOf(null, OWN)).toBe(OWN);
  });

  it("with neither: nothing", () => {
    expect(agentInstructionsOf(null, null)).toBe("");
  });

  it("a default route that goes to a person names no profile: the organization's own prompt", () => {
    const toPerson = { ...profiles, routing: { default: "human" } };
    expect(agentInstructionsOf(toPerson, OWN)).toBe(OWN);
    expect(agentInstructionsOf(toPerson, null)).toBe("");
  });

  it("a destination that is no profile of the set is not looked up on the object itself", () => {
    for (const destination of ["constructor", "toString", "__proto__", "missing"]) {
      expect(
        agentInstructionsOf({ ...profiles, routing: { default: destination } }, OWN),
        destination,
      ).toBe(OWN);
    }
  });
});

describe("readAgentInstructions", () => {
  it("reads the profile of the default route, scoped by the organization", async () => {
    stored({ profiles: [receptionRow], routing: { default: "reception" }, prompt: OWN });

    expect(await readAgentInstructions(ORG)).toBe(RECEPTION);

    for (const call of h.execute.mock.calls) {
      expect(new PgDialect().sqlToQuery(call[0] as SQL).params).toEqual([ORG]);
    }
  });

  it("without profiles: the organization's own prompt", async () => {
    stored({ prompt: OWN });
    expect(await readAgentInstructions(ORG)).toBe(OWN);
  });

  it("without a configuration: nothing, and none is created", async () => {
    stored({});

    expect(await readAgentInstructions(ORG)).toBe("");

    // Reads only: a suggestion must not leave a default prompt behind.
    for (const statement of statements()) expect(statement).toMatch(/^SELECT /);
  });

  it("a stored set that is not valid counts as no profiles, and does not throw", async () => {
    // Profiles without their routing: never dispatched, and not used here.
    stored({ profiles: [receptionRow], prompt: OWN });
    expect(await readAgentInstructions(ORG)).toBe(OWN);
  });

  it("an unexpected error is thrown", async () => {
    h.execute.mockRejectedValue(new Error("the database is not there"));
    await expect(readAgentInstructions(ORG)).rejects.toThrow("the database is not there");
  });
});
