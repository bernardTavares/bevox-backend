/**
 * Attempts of an execution (table `execution_attempts`).
 *
 * The harness may run one execution more than once (its queue retries a
 * failed run). Each run is an attempt: its number, when it started, when and
 * how it ended. Two operations, called where the execution status changes,
 * right after the write that changed the row:
 *
 *  - `openAttempt`: the `running` status callback, with the attempt number
 *    of contract 1.2.0 or without it (1.1.0, the backend numbers);
 *  - `closeAttempts` / `closeAttempt`: the outcome that ends the run.
 *
 * Both are best effort: recording an attempt never breaks the flow it
 * describes. They never reject; a failure is logged at error level with the
 * execution id, the operation and the SQLSTATE only (a database error
 * carries the query parameters, which may hold the harness's failure reason).
 *
 * Concurrency: each operation is one transaction that first locks the
 * execution row(s) (`FOR NO KEY UPDATE`), so two operations on the same
 * execution run one after the other, and the second reads what the first
 * committed. `NO KEY UPDATE` and not `UPDATE`: it does not block the
 * foreign-key checks of rows inserted elsewhere for the execution (traces,
 * audit events).
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { logger } from "@/shared/logger.js";
import { sqlStateOf } from "@/shared/sqlstate.js";
import { uuidv7 } from "@/shared/uuid.js";

/** How an attempt ends. `retried` is not here: only opening a newer one sets it. */
export type AttemptCloseOutcome = "completed" | "failed" | "dead_letter" | "cancelled" | "timeout";

export const ERROR_SUMMARY_MAX_LENGTH = 500;

interface RecordedAttempt {
  attempt_number: number;
  outcome: string;
}

/**
 * Which attempt a `running` status opens, or null when nothing changes.
 *
 *  - Without a number: nothing while an attempt is open (the harness may
 *    send `running` twice in one attempt); otherwise the highest recorded
 *    number plus 1.
 *  - With a number: nothing when that attempt, or a later one, is already
 *    recorded (a `running` that arrives late must not open an attempt next
 *    to its successor).
 */
export function attemptToOpen(
  existing: RecordedAttempt[],
  requested: number | undefined,
): number | null {
  if (requested === undefined) {
    if (existing.some((a) => a.outcome === "running")) return null;
    return existing.reduce((max, a) => Math.max(max, a.attempt_number), 0) + 1;
  }
  return existing.some((a) => a.attempt_number >= requested) ? null : requested;
}

/**
 * A failure reason as stored: trimmed, at most 500 characters (cut on a
 * character boundary), null when empty.
 */
export function shortenErrorSummary(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const chars = Array.from(trimmed);
  return chars.length <= ERROR_SUMMARY_MAX_LENGTH
    ? trimmed
    : chars.slice(0, ERROR_SUMMARY_MAX_LENGTH).join("");
}

/**
 * Where a /complete that ended in `error` failed, from the `failure_reason`
 * the outcome already carries. A closed list: an unknown value becomes a
 * generic code, so no text of the callback can reach the attempt.
 */
const COMPLETE_ERROR_CODES = new Map<string, string>([
  ["failed", "harness_failed"],
  ["aborted_timeout", "harness_aborted_timeout"],
  ["aborted_cost", "harness_aborted_cost"],
  ["empty_response", "harness_empty_response"],
  ["delivery_failed", "delivery_failed"],
  ["delivery_unconfirmed", "delivery_unconfirmed"],
  ["completion_interrupted", "completion_interrupted"],
  ["completion_replaced", "completion_replaced"],
  ["organization_not_active", "organization_not_active"],
  ["conversation_with_people", "conversation_with_people"],
]);

export function completeErrorSummary(failureReason: unknown): string {
  return (
    (typeof failureReason === "string" && COMPLETE_ERROR_CODES.get(failureReason)) ||
    "complete_error"
  );
}

/**
 * Opens an attempt for a `running` status (see `attemptToOpen`). When it
 * opens attempt N, any open attempt with a lower number is closed as
 * `retried` at the same moment.
 */
export async function openAttempt(executionId: string, attempt?: number): Promise<void> {
  try {
    await getDb().transaction(async (tx) => {
      const locked = await tx.execute(
        sql`SELECT organization_id FROM executions WHERE id = ${executionId} FOR NO KEY UPDATE`,
      );
      const execution = locked.rows[0] as { organization_id: string } | undefined;
      if (!execution) return;

      const existing = await tx.execute(
        sql`SELECT attempt_number, outcome FROM execution_attempts
             WHERE execution_id = ${executionId}`,
      );
      const number = attemptToOpen(existing.rows as unknown as RecordedAttempt[], attempt);
      if (number === null) return;

      // now() is the transaction's start: the retried attempt ends at the
      // instant the new one starts.
      await tx.execute(
        sql`UPDATE execution_attempts SET outcome = 'retried', ended_at = now()
             WHERE execution_id = ${executionId} AND outcome = 'running'
               AND attempt_number < ${number}`,
      );
      await tx.execute(
        sql`INSERT INTO execution_attempts
              (id, execution_id, organization_id, attempt_number, started_at, outcome)
            VALUES (${uuidv7()}, ${executionId}, ${execution.organization_id}, ${number},
                    now(), 'running')`,
      );
    });
  } catch (err) {
    logger().error(
      { execution_id: executionId, operation: "open", sqlstate: sqlStateOf(err) },
      "attempts: recording the attempt failed",
    );
  }
}

/**
 * Closes the open attempt of each execution with `outcome` (and
 * `errorSummary`, cut to 500 characters). Three statements whatever the
 * number of executions:
 *
 *  1. lock the execution rows, in id order;
 *  2. close the open attempts: the highest number of each execution gets the
 *     outcome, any other open one (it should not happen) becomes `retried`;
 *  3. an execution with no attempt at all (a harness that never sent
 *     `running`) gets attempt 1, already closed, started when the execution
 *     was dispatched (or created, when it never was).
 *
 * An execution whose attempts are all closed is left as it is: a repeated
 * signal does not rewrite history.
 */
export async function closeAttempts(
  executionIds: string[],
  outcome: AttemptCloseOutcome,
  errorSummary: string | null = null,
): Promise<void> {
  if (executionIds.length === 0) return;
  try {
    const summary = shortenErrorSummary(errorSummary);
    const ids = sql.join(
      executionIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const newRows = sql.join(
      executionIds.map((id) => sql`(${id}::uuid, ${uuidv7()}::uuid)`),
      sql`, `,
    );
    await getDb().transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM executions WHERE id IN (${ids}) ORDER BY id FOR NO KEY UPDATE`,
      );
      await tx.execute(
        sql`WITH open_attempts AS (
              SELECT id, row_number() OVER (
                       PARTITION BY execution_id ORDER BY attempt_number DESC) AS rank
                FROM execution_attempts
               WHERE execution_id IN (${ids}) AND outcome = 'running'
            )
            UPDATE execution_attempts a
               SET outcome = CASE WHEN o.rank = 1 THEN ${outcome} ELSE 'retried' END,
                   error_summary = CASE WHEN o.rank = 1 THEN ${summary}::text ELSE NULL END,
                   ended_at = now()
              FROM open_attempts o
             WHERE a.id = o.id`,
      );
      await tx.execute(
        sql`INSERT INTO execution_attempts
              (id, execution_id, organization_id, attempt_number,
               started_at, ended_at, outcome, error_summary)
            SELECT n.new_id, e.id, e.organization_id, 1,
                   COALESCE(e.dispatched_at, e.created_at), now(), ${outcome}, ${summary}::text
              FROM (VALUES ${newRows}) AS n(execution_id, new_id)
              JOIN executions e ON e.id = n.execution_id
             WHERE NOT EXISTS (
               SELECT 1 FROM execution_attempts a WHERE a.execution_id = e.id)
            ON CONFLICT (execution_id, attempt_number) DO NOTHING`,
      );
    });
  } catch (err) {
    logger().error(
      { execution_ids: executionIds, operation: "close", sqlstate: sqlStateOf(err) },
      "attempts: closing the attempt failed",
    );
  }
}

/** `closeAttempts` for one execution. */
export async function closeAttempt(
  executionId: string,
  outcome: AttemptCloseOutcome,
  errorSummary: string | null = null,
): Promise<void> {
  await closeAttempts([executionId], outcome, errorSummary);
}
