/**
 * Agent profiles of an organization, as they travel in `agent_config` of the
 * dispatch (harness contract 1.1.0: `AgentProfile`, `AgentRouting`, `Intent`).
 *
 * Mirror of the vendored contract. `test/unit/harness-contract-types.test.ts`
 * fails the typecheck when the enums or the shape drift from it.
 */

import { z } from "zod";

/** The closed intent vocabulary of the harness (contract schema `Intent`). */
export const INTENTS = [
  "scheduling",
  "scheduling_confirmation",
  "scheduling_cancellation",
  "scheduling_reschedule",
  "question",
  "complaint",
  "unknown",
] as const;

/** Routing destination that is not a profile: the conversation goes to a person. */
export const HUMAN_DESTINATION = "human";
/** Routing key that applies to every intent the table does not list. */
export const ROUTING_DEFAULT_KEY = "default";
export const MAX_AGENT_PROFILES = 8;

const PROFILE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set([HUMAN_DESTINATION, "request-human"]);

export const AgentProfileSchema = z
  .object({
    system_prompt: z.string().min(1).max(20_000),
    model: z.string().min(1).max(64).optional(),
    reasoning: z
      .object({
        default: z.enum(["react", "direct", "plan-execute", "rewoo"]).optional(),
        escalation: z
          .object({
            escalate_to: z.enum(["plan-execute", "rewoo"]).optional(),
            step_threshold: z.number().int().min(1).optional(),
            parallel_threshold: z.number().int().min(2).optional(),
            on_failure: z.enum(["reflexion", "abort"]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    tools: z
      .array(z.string().min(1).max(64))
      .max(50)
      .refine((names) => new Set(names).size === names.length, "tools must not repeat a name"),
    knowledge: z
      .object({
        mode: z.enum(["tool", "auto"]).optional(),
        intents: z.array(z.enum(INTENTS)).min(1).optional(),
        top_k: z.number().int().min(1).max(20).optional(),
        min_score: z.number().min(0).max(1).optional(),
        max_tokens: z.number().int().min(100).max(4000).optional(),
        on_no_match: z.enum(["answer", "handoff"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export interface AgentProfiles {
  agents: Record<string, AgentProfile>;
  /** An intent, or "default", to the name of a profile or to "human". */
  routing: Record<string, string>;
}

/** `agent_config` as the dispatch carries it. */
export interface AgentConfigWire {
  default_model: string;
  system_prompt: string;
  agents?: Record<string, AgentProfile>;
  routing?: Record<string, string>;
}

export interface AgentProfilesIssue {
  path: (string | number)[];
  message: string;
}

export interface AgentProfilesCheck {
  /** The validated set; undefined when there is any issue. */
  value: AgentProfiles | undefined;
  issues: AgentProfilesIssue[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One line per issue, for a log, an error message or the terminal. */
export function formatAgentProfilesIssue(issue: AgentProfilesIssue): string {
  return `${issue.path.join(".")}: ${issue.message}`;
}

/**
 * Checks a set of profiles and its routing table against the contract:
 * profile names, limits, the blocks of each profile, and destinations that
 * are profiles of the set or a person.
 */
export function checkAgentProfiles(input: {
  agents: unknown;
  routing: unknown;
}): AgentProfilesCheck {
  const issues: AgentProfilesIssue[] = [];
  const rawAgents = input.agents;
  const rawRouting = input.routing;
  if (!isPlainObject(rawAgents)) {
    issues.push({ path: ["agents"], message: "agents must be an object keyed by profile name" });
  }
  if (!isPlainObject(rawRouting)) {
    issues.push({ path: ["routing"], message: "routing must be an object" });
  }
  if (!isPlainObject(rawAgents) || !isPlainObject(rawRouting)) {
    return { value: undefined, issues };
  }

  const names = Object.keys(rawAgents);
  if (names.length === 0 || names.length > MAX_AGENT_PROFILES) {
    issues.push({
      path: ["agents"],
      message: `agents must have 1 to ${MAX_AGENT_PROFILES} profiles`,
    });
  }

  const agents: Record<string, AgentProfile> = {};
  for (const name of names) {
    if (RESERVED_NAMES.has(name) || !PROFILE_NAME.test(name)) {
      issues.push({
        path: ["agents", name],
        message: `profile name must match ${PROFILE_NAME.source} and must not be "human" or "request-human"`,
      });
      continue;
    }
    const parsed = AgentProfileSchema.safeParse(rawAgents[name]);
    if (parsed.success) {
      agents[name] = parsed.data;
      continue;
    }
    for (const issue of parsed.error.issues) {
      issues.push({
        path: ["agents", name, ...issue.path.map((p) => (typeof p === "number" ? p : String(p)))],
        message: issue.message,
      });
    }
  }

  const routing: Record<string, string> = {};
  if (rawRouting[ROUTING_DEFAULT_KEY] === undefined) {
    issues.push({ path: ["routing", ROUTING_DEFAULT_KEY], message: "routing.default is required" });
  }
  for (const [key, destination] of Object.entries(rawRouting)) {
    if (key !== ROUTING_DEFAULT_KEY && !(INTENTS as readonly string[]).includes(key)) {
      issues.push({ path: ["routing", key], message: `"${key}" is not an intent` });
      continue;
    }
    if (
      typeof destination !== "string" ||
      (destination !== HUMAN_DESTINATION && !names.includes(destination))
    ) {
      issues.push({
        path: ["routing", key],
        message: 'destination must be "human" or the name of a profile in agents',
      });
      continue;
    }
    routing[key] = destination;
  }

  return issues.length > 0
    ? { value: undefined, issues }
    : { value: { agents, routing }, issues: [] };
}
