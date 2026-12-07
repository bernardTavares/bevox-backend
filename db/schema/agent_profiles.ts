/**
 * Agent profiles of an organization (harness contract 1.1.0, `AgentProfile`).
 * One row per profile; the name is unique inside the organization. The
 * routing between profiles lives in `agent_configs.routing_json`.
 *
 * `reasoning_json`, `tools_json` and `knowledge_json` hold the blocks of the
 * profile exactly as validated by `src/integration/agent-profiles.schema.ts`.
 */

import { jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, updatedAt, uuidv7PrimaryKey } from "./_shared.js";

export const agentProfiles = pgTable(
  "agent_profiles",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    systemPrompt: text("system_prompt").notNull(),
    model: text("model"),
    reasoningJson: jsonb("reasoning_json"),
    toolsJson: jsonb("tools_json").notNull(),
    knowledgeJson: jsonb("knowledge_json"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    orgNameUniq: uniqueIndex("agent_profiles_organization_id_name_uniq").on(
      table.organizationId,
      table.name,
    ),
  }),
);

export type AgentProfileRow = typeof agentProfiles.$inferSelect;
export type NewAgentProfileRow = typeof agentProfiles.$inferInsert;
