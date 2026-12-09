/**
 * Schema de execution traces — Modelo §10.7 / PRD §11.2. Tenant =
 * organization_id UUID (ADR-021); UUIDv7 PK (ADR-001).
 */

import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { executions } from "./executions.js";
import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const executionTraces = pgTable(
  "execution_traces",
  {
    id: uuidv7PrimaryKey(),
    executionId: uuidFk("execution_id")
      .notNull()
      .references(() => executions.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    stepType: text("step_type").notNull(),
    stepName: text("step_name").notNull(),
    isCritical: boolean("is_critical").notNull().default(false),
    ingestStatus: text("ingest_status").notNull().default("ingested"),
    ingestAttempts: integer("ingest_attempts").notNull().default(0),
    ingestError: text("ingest_error"),
    inputJson: jsonb("input_json"),
    outputJson: jsonb("output_json"),
    durationMs: integer("duration_ms"),
    // Harness contract 1.2.0 (`TraceEntry`): the step's order within its
    // attempt, the attempt number, the step summary and, for model steps,
    // the model, token usage and estimated cost.
    stepIndex: integer("step_index").notNull().default(0),
    attemptNumber: integer("attempt_number").notNull().default(1),
    content: text("content"),
    model: text("model"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    // Estimated cost of the step in millionths of a US dollar (1 cent is 10_000).
    costUsdMicros: integer("cost_usd_micros"),
    isError: boolean("is_error").notNull().default(false),
    // When the step happened (the entry's `timestamp`). Every row written by
    // the /traces callback has it; rows from before 1.2.0 do not.
    stepAt: timestamp("step_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (table) => ({
    execIdIdx: index("idx_execution_traces_execution_id").on(table.executionId, table.createdAt),
    criticalIdx: index("idx_execution_traces_critical").on(
      table.executionId,
      table.isCritical,
      table.createdAt,
    ),
    // One row per execution, attempt and step, so a resent batch does not
    // duplicate. Partial: rows from before 1.2.0 have no step_at and all
    // carry step 0 of attempt 1, so they stay outside the index and the
    // migration cannot fail on what a database already holds.
    stepUniq: uniqueIndex("execution_traces_step_uniq")
      .on(table.executionId, table.attemptNumber, table.stepIndex)
      .where(sql`step_at IS NOT NULL`),
  }),
);

export type ExecutionTrace = typeof executionTraces.$inferSelect;
export type NewExecutionTrace = typeof executionTraces.$inferInsert;
