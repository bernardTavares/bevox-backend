/**
 * Agent profiles of an organization: what the script writes and what every
 * dispatch reads. The harness runs the profiles it receives; an organization
 * with none is dispatched with its prompt and model only.
 */

import { sql } from "drizzle-orm";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  checkAgentProfiles,
  formatAgentProfilesIssue,
  ROUTING_DEFAULT_KEY,
  type AgentConfigWire,
  type AgentProfiles,
} from "@/integration/agent-profiles.schema.js";
import { uuidv7 } from "@/shared/uuid.js";

import { getOrCreateAgentConfig } from "./repository.js";

/** A set of profiles the contract does not accept, given or stored. */
export class AgentProfilesError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid agent profiles: ${issues.join("; ")}`);
    this.name = "AgentProfilesError";
  }
}

interface ProfileRow {
  name: string;
  system_prompt: string;
  model: string | null;
  reasoning_json: unknown;
  tools_json: unknown;
  knowledge_json: unknown;
}

function checked(input: { agents: unknown; routing: unknown }): AgentProfiles {
  const result = checkAgentProfiles(input);
  if (!result.value) {
    throw new AgentProfilesError(result.issues.map(formatAgentProfilesIssue));
  }
  return result.value;
}

/**
 * The profiles and the routing stored for the organization, or null when it
 * has neither. A stored set that is not valid (profiles without routing, or
 * the opposite) throws: it is never dispatched half-read.
 */
export async function readAgentProfiles(organizationId: string): Promise<AgentProfiles | null> {
  const db = getDb();
  const profiles = await db.execute(
    sql`SELECT name, system_prompt, model, reasoning_json, tools_json, knowledge_json
          FROM agent_profiles
         WHERE organization_id = ${organizationId}
         ORDER BY name`,
  );
  const config = await db.execute(
    sql`SELECT routing_json FROM agent_configs
         WHERE organization_id = ${organizationId} LIMIT 1`,
  );
  const rows = profiles.rows as unknown as ProfileRow[];
  const routing = (config.rows[0] as { routing_json: unknown } | undefined)?.routing_json ?? null;
  if (rows.length === 0 && routing === null) return null;

  const agents = Object.fromEntries(
    rows.map((row) => [
      row.name,
      {
        system_prompt: row.system_prompt,
        ...(row.model !== null ? { model: row.model } : {}),
        ...(row.reasoning_json !== null ? { reasoning: row.reasoning_json } : {}),
        tools: row.tools_json,
        ...(row.knowledge_json !== null ? { knowledge: row.knowledge_json } : {}),
      },
    ]),
  );
  return checked({ agents, routing: routing ?? undefined });
}

/** What is stored for the organization, for an operator to look at. */
export type StoredAgentProfiles =
  | { state: "none" }
  | { state: "valid"; profiles: AgentProfiles }
  | { state: "invalid"; issues: string[] };

/**
 * What is stored for the organization, without throwing when the set is not
 * valid: an operator must see it to repair it. Dispatch uses readAgentProfiles.
 */
export async function inspectAgentProfiles(organizationId: string): Promise<StoredAgentProfiles> {
  try {
    const profiles = await readAgentProfiles(organizationId);
    return profiles ? { state: "valid", profiles } : { state: "none" };
  } catch (err) {
    if (err instanceof AgentProfilesError) return { state: "invalid", issues: err.issues };
    throw err;
  }
}

/** The agent configuration an execution of this organization is dispatched with. */
export async function getAgentDispatchConfig(organizationId: string): Promise<AgentConfigWire> {
  const base = await getOrCreateAgentConfig(organizationId);
  const config: AgentConfigWire = {
    default_model: base.default_model ?? env().DEFAULT_LLM_MODEL,
    system_prompt: base.system_prompt,
  };
  const stored = await readAgentProfiles(organizationId);
  return stored ? { ...config, agents: stored.agents, routing: stored.routing } : config;
}

/**
 * The text an organization wrote for its agent, for a task that is not a
 * dispatch: the prompt of the profile its default route names, when it has
 * profiles; otherwise its own prompt; otherwise nothing. A default route that
 * goes to a person names no profile.
 */
export function agentInstructionsOf(
  profiles: AgentProfiles | null,
  ownPrompt: string | null,
): string {
  const destination = profiles?.routing[ROUTING_DEFAULT_KEY];
  if (profiles && destination !== undefined && Object.hasOwn(profiles.agents, destination)) {
    const profile = profiles.agents[destination];
    if (profile) return profile.system_prompt;
  }
  return ownPrompt ?? "";
}

/**
 * `agentInstructionsOf`, from what is stored for the organization. It only
 * reads: an organization with no configuration row gets none (a dispatch
 * creates it, with the default prompt). A stored set of profiles that is not
 * valid counts as no profiles, as it is never dispatched either.
 */
export async function readAgentInstructions(organizationId: string): Promise<string> {
  const stored = await inspectAgentProfiles(organizationId);
  const config = await getDb().execute(
    sql`SELECT system_prompt FROM agent_configs
         WHERE organization_id = ${organizationId} LIMIT 1`,
  );
  const own = (config.rows[0] as { system_prompt: string | null } | undefined)?.system_prompt;
  return agentInstructionsOf(stored.state === "valid" ? stored.profiles : null, own ?? null);
}

/**
 * Replaces the organization's profiles and routing with the given set, in
 * one transaction. Nothing is written when the set is not valid.
 */
export async function applyAgentProfiles(
  organizationId: string,
  input: { agents: unknown; routing: unknown },
): Promise<AgentProfiles> {
  const { agents, routing } = checked(input);
  // The row that holds the routing.
  await getOrCreateAgentConfig(organizationId);
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM agent_profiles WHERE organization_id = ${organizationId}`);
    for (const [name, profile] of Object.entries(agents)) {
      await tx.execute(
        sql`INSERT INTO agent_profiles
              (id, organization_id, name, system_prompt, model,
               reasoning_json, tools_json, knowledge_json)
            VALUES (${uuidv7()}, ${organizationId}, ${name}, ${profile.system_prompt},
                    ${profile.model ?? null},
                    ${profile.reasoning ? JSON.stringify(profile.reasoning) : null}::jsonb,
                    ${JSON.stringify(profile.tools)}::jsonb,
                    ${profile.knowledge ? JSON.stringify(profile.knowledge) : null}::jsonb)`,
      );
    }
    await tx.execute(
      sql`UPDATE agent_configs
             SET routing_json = ${JSON.stringify(routing)}::jsonb, updated_at = now()
           WHERE organization_id = ${organizationId}`,
    );
  });
  return { agents, routing };
}

/** Removes the profiles and the routing: the organization is dispatched as before it had any. */
export async function clearAgentProfiles(organizationId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM agent_profiles WHERE organization_id = ${organizationId}`);
    await tx.execute(
      sql`UPDATE agent_configs SET routing_json = NULL, updated_at = now()
           WHERE organization_id = ${organizationId}`,
    );
  });
}
