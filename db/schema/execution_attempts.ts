/**
 * Schema of execution attempts. The harness may run one execution more than
 * once (its queue retries a failed run); each run is an attempt, numbered
 * from 1. Tenant = organization_id UUID (ADR-021); UUIDv7 PK (ADR-001).
 *
 * Written by `src/modules/executions/attempts.ts` where the execution status
 * changes: an attempt opens on the `running` status callback and is closed by
 * the outcome that ends it.
 */

import { integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import { executions } from "./executions.js";
import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const executionAttempts = pgTable(
  "execution_attempts",
  {
    id: uuidv7PrimaryKey(),
    executionId: uuidFk("execution_id")
      .notNull()
      .references(() => executions.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    attemptNumber: integer("attempt_number").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    // running | completed | failed | retried | dead_letter | cancelled | timeout
    outcome: text("outcome").notNull().default("running"),
    // A short code or the harness's failure reason, at most 500 characters.
    // Never conversation content.
    errorSummary: text("error_summary"),
    createdAt: createdAt(),
  },
  (table) => ({
    attemptUniq: uniqueIndex("execution_attempts_number_uniq").on(
      table.executionId,
      table.attemptNumber,
    ),
  }),
);

export type ExecutionAttempt = typeof executionAttempts.$inferSelect;
export type NewExecutionAttempt = typeof executionAttempts.$inferInsert;
