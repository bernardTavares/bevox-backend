/**
 * Repository for the 4 harness → backend callbacks (PRD §10.4).
 *
 * Runtime parameterized SQL via getDb() (no static @db import — flat-dist
 * alias gate, R3). All access is execution-scoped (the execution-token
 * plugin already resolved execution_id from the token hash).
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { closeAttempt, openAttempt } from "@/modules/executions/attempts.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { TracesCallbackAnswer } from "./harness-callbacks.schema.js";
import {
  type JudgedTraceBatch,
  selectTracesToStore,
  TRACE_GRACE_AFTER_END_MINUTES,
  traceKey,
} from "./harness-traces.js";

export interface ExecutionRow {
  id: string;
  organization_id: string;
  execution_mode: "manual_assisted" | "copilot" | "autonomous_supervised";
  status: string;
}

export async function findExecution(id: string): Promise<ExecutionRow | null> {
  const res = await getDb().execute(
    sql`SELECT id, organization_id, execution_mode, status
          FROM executions WHERE id = ${id} LIMIT 1`,
  );
  return (res.rows[0] as ExecutionRow | undefined) ?? null;
}

/** Token-hash → execution_id (execution-token plugin DB seam). */
export async function findExecutionIdByTokenHash(tokenHash: string): Promise<string | null> {
  const res = await getDb().execute(
    sql`SELECT id FROM executions
         WHERE execution_token_hash = ${tokenHash}
           AND status NOT IN ('done','error','cancelled','dead_letter')
         LIMIT 1`,
  );
  const row = res.rows[0] as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Token→execution_id lookup for /traces ONLY (harness contract 1.2.0): a live
 * execution as in `findExecutionIdByTokenHash`, and also one that ended
 * (done, error, cancelled, dead_letter) at most
 * `TRACE_GRACE_AFTER_END_MINUTES` ago, so the harness can send its last steps
 * after /complete. The end is `COALESCE(completed_at, updated_at)`: /complete
 * writes completed_at; a person's decision of an answer, a dead letter, a
 * cancel and the staff transitions write only updated_at. Storing traces
 * writes neither, so the window does not move.
 */
export async function findExecutionIdByTokenHashForTraces(
  tokenHash: string,
): Promise<string | null> {
  const res = await getDb().execute(
    sql`SELECT id FROM executions
         WHERE execution_token_hash = ${tokenHash}
           AND (status NOT IN ('done','error','cancelled','dead_letter')
                OR COALESCE(completed_at, updated_at)
                   >= now() - make_interval(mins => ${TRACE_GRACE_AFTER_END_MINUTES}::int))
         LIMIT 1`,
  );
  const row = res.rows[0] as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Status-agnostic token→execution_id lookup. Used by the dead_letter signal
 * (/status='dead_letter', dispatch-contract amendment 2026-06-03): the
 * authoritative dead_letter transition (ADR-019 Amendment 1) must resolve
 * terminal executions that `findExecutionIdByTokenHash` excludes. And by
 * /complete, which tells the harness how an execution that is over ended.
 */
export async function findExecutionIdByTokenHashAnyStatus(
  tokenHash: string,
): Promise<string | null> {
  const res = await getDb().execute(
    sql`SELECT id FROM executions WHERE execution_token_hash = ${tokenHash} LIMIT 1`,
  );
  const row = res.rows[0] as { id: string } | undefined;
  return row?.id ?? null;
}

/** The statuses of an execution whose run is not over: only then does the harness's /status move it. */
const RUN_NOT_OVER = ["pending", "dispatching", "processing", "waiting_input"];

/**
 * What a /status finds the execution in, when it may change it. A run that
 * already gave its answer is over: the harness that starts it again (it gave
 * up on a /complete this server is still working on, or whose answer it did
 * not hear) is refused, since taking the execution back to `processing`
 * would let a second answer be sent, or replace one a person is reading.
 * A `cancelled` also ends an answer that waits for a person.
 */
const STATUS_MAY_FOLLOW = {
  running: RUN_NOT_OVER,
  paused: RUN_NOT_OVER,
  cancelled: [...RUN_NOT_OVER, "waiting_approval"],
} as const;

/**
 * /status (POST; PATCH alias) — map harness status to internal execution
 * status. `running` opens an attempt (`attempt` is its number, contract
 * 1.2.0; absent from a 1.1.0 harness), `cancelled` closes it, `paused` leaves
 * it open. `refused` when the execution is past the point where the status
 * could change it (`STATUS_MAY_FOLLOW`): nothing is written.
 */
export async function applyStatusTransition(
  id: string,
  status: "running" | "paused" | "cancelled",
  attempt?: number,
): Promise<"applied" | "refused" | "not_found"> {
  const internal =
    status === "running" ? "processing" : status === "paused" ? "waiting_input" : "cancelled";
  const res = await getDb().execute(
    sql`UPDATE executions SET status = ${internal}, updated_at = now()
         WHERE id = ${id} AND status IN (${sql.join(
           STATUS_MAY_FOLLOW[status].map((from) => sql`${from}`),
           sql`, `,
         )})
         RETURNING id, organization_id`,
  );
  const updated = res.rows[0] as { id: string; organization_id: string } | undefined;
  if (!updated) return (await findExecution(id)) ? "refused" : "not_found";
  void publishExecutionUpdated(updated.organization_id, id, internal);
  if (status === "running") await openAttempt(id, attempt);
  else if (status === "cancelled") await closeAttempt(id, "cancelled");
  return "applied";
}

export type DeadLetterOutcome =
  | "transitioned"
  | "noop_idempotent"
  | "noop_done_anomaly"
  | "not_found";

/**
 * Why an execution whose run did give its answer ended in `error`: what this
 * server did with the answer, or found of its conversation. The other reasons
 * (`failed`, `aborted_*`, `empty_response`) are the run's own.
 */
const FAILED_AFTER_THE_ANSWER = [
  "delivery_failed",
  "delivery_unconfirmed",
  "completion_interrupted",
  "completion_replaced",
  "organization_not_active",
  "conversation_with_people",
];

/**
 * /status='dead_letter' — authoritative, idempotent terminal transition
 * (ADR-019 Amendment 1, aceito 2026-06-03). Wins over `error` and any state of
 * a run that gave no answer; idempotent no-op over `dead_letter`/`cancelled`;
 * NEVER overwrites a successful `done` (records an anomaly AuditEvent instead),
 * nor an answer: one this server is still working on (`completing`), one that
 * waits for a person or one a person or the clock ended (`waiting_approval`,
 * `rejected`, `expired`), or one whose sending failed (an `error` of
 * `FAILED_AFTER_THE_ANSWER`, or of an answer a person decided): the run was not
 * lost, and `dead_letter` would say that nothing of it is known. The harness
 * that did not hear the answer of its /complete, because the gateway was slower
 * than its patience, runs out of attempts all the same some minutes later, and
 * says so here. Emits
 * `action='retry_exhausted'` on a real transition. Order-independent vs a prior
 * `/complete('failed')`: a late `/complete` does nothing once the row is
 * `dead_letter`.
 *
 * A real transition closes the open attempt as `dead_letter`, with the
 * harness's `failedReason` (cut to 500 characters) when it sent one. A no-op
 * leaves the attempts as they are.
 */
export async function markExecutionDeadLetter(
  id: string,
  failedReason?: string,
): Promise<DeadLetterOutcome> {
  const db = getDb();
  const upd = await db.execute(
    sql`UPDATE executions SET status = 'dead_letter', updated_at = now()
         WHERE id = ${id}
           AND status NOT IN ('done','cancelled','dead_letter',
                              'completing','waiting_approval','rejected','expired')
           AND NOT (status = 'error' AND (
                 result_payload->>'failure_reason' IN (${sql.join(
                   FAILED_AFTER_THE_ANSWER.map((reason) => sql`${reason}`),
                   sql`, `,
                 )})
                 OR jsonb_typeof(result_payload->'decision') = 'object') IS TRUE)
         RETURNING id, organization_id`,
  );
  const updated = upd.rows[0] as { id: string; organization_id: string } | undefined;
  if (updated) {
    void publishExecutionUpdated(updated.organization_id, id, "dead_letter");
    await closeAttempt(id, "dead_letter", failedReason ?? null);
    await insertExecutionAudit({
      organizationId: updated.organization_id,
      executionId: id,
      action: "retry_exhausted",
      afterJson: { status: "dead_letter" },
    });
    return "transitioned";
  }
  // 0 rows updated: classify the no-op.
  const cur = await db.execute(
    sql`SELECT organization_id, status FROM executions WHERE id = ${id} LIMIT 1`,
  );
  const row = cur.rows[0] as { organization_id: string; status: string } | undefined;
  if (!row) return "not_found";
  if (row.status !== "done") return "noop_idempotent";
  // Never regress a successful execution. Record the anomaly for forensics:
  // the harness did not hear how its /complete ended.
  await insertExecutionAudit({
    organizationId: row.organization_id,
    executionId: id,
    action: "dead_letter_ignored_done_anomaly",
    afterJson: { kept_status: row.status, ignored_signal: "dead_letter" },
  });
  return "noop_done_anomaly";
}

export async function insertExecutionAudit(
  input: {
    organizationId: string;
    executionId: string;
    action: string;
    afterJson: Record<string, unknown>;
  },
  // The caller's transaction, when the event belongs to a write of its own.
  db: Pick<ReturnType<typeof getDb>, "execute"> = getDb(),
): Promise<void> {
  await db.execute(
    sql`INSERT INTO audit_events
          (organization_id, entity_type, entity_id, action,
           actor_type, actor_id, execution_id, after_json)
        VALUES (${input.organizationId}, 'execution', ${input.executionId},
                ${input.action}, 'ai', NULL, ${input.executionId},
                ${JSON.stringify(input.afterJson)}::jsonb)`,
  );
}

/** A JSON value for a jsonb column: SQL NULL when there is none. */
function jsonOrNull(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

/**
 * /traces (contract 1.2.0) — stores the judged entries of one batch, in one
 * transaction:
 *
 *  1. locks the execution row (`FOR UPDATE`), so two batches of the same
 *     execution run one after the other and cannot both pass the cap;
 *  2. reads what the execution already holds (row count, and the
 *     (attempt, step) of the rows written by this callback);
 *  3. inserts the new entries that fit under the cap, in one statement;
 *     `ON CONFLICT DO NOTHING` on the partial unique index is a second guard
 *     against duplicates, and `accepted` counts the rows it really wrote;
 *  4. adds what was refused to `executions.rejected_trace_count` in a single
 *     statement. It does not touch `updated_at`: after the execution ended,
 *     that column can be the end the /traces token window is measured from
 *     (`findExecutionIdByTokenHashForTraces`), and writing it would extend
 *     the window with every batch.
 *
 * A database error rolls the whole batch back and is thrown: the caller
 * answers 5xx, and the harness may resend, since a resend does not duplicate.
 */
export async function storeTraceBatch(
  executionId: string,
  organizationId: string,
  judged: JudgedTraceBatch,
): Promise<TracesCallbackAnswer> {
  return getDb().transaction(async (tx) => {
    const locked = await tx.execute(
      sql`SELECT id FROM executions WHERE id = ${executionId} FOR UPDATE`,
    );
    if (locked.rows.length === 0) throw errors.notFound("Execution", executionId);

    const existing = await tx.execute(
      sql`SELECT attempt_number, step_index, step_at IS NOT NULL AS keyed
            FROM execution_traces WHERE execution_id = ${executionId}`,
    );
    const rows = existing.rows as Array<{
      attempt_number: number;
      step_index: number;
      keyed: boolean;
    }>;
    const keys = new Set(
      rows.filter((r) => r.keyed).map((r) => traceKey(r.attempt_number, r.step_index)),
    );
    const { toStore, overCap } = selectTracesToStore(judged.entries, {
      count: rows.length,
      keys,
    });

    let accepted = 0;
    if (toStore.length > 0) {
      const values = toStore.map(
        (e) =>
          sql`(${uuidv7()}, ${executionId}, ${organizationId}, ${e.type}, ${e.name ?? e.type},
               ${e.step}, ${e.attempt}, ${e.content}, ${e.model ?? null},
               ${e.usage?.prompt_tokens ?? null}, ${e.usage?.completion_tokens ?? null},
               ${e.cost_usd_micros ?? null}, ${e.is_error ?? false}, ${e.duration_ms ?? null},
               ${e.timestamp}::timestamptz, ${jsonOrNull(e.input)}::jsonb,
               ${jsonOrNull(e.output)}::jsonb)`,
      );
      const inserted = await tx.execute(
        sql`INSERT INTO execution_traces
              (id, execution_id, organization_id, step_type, step_name,
               step_index, attempt_number, content, model,
               prompt_tokens, completion_tokens,
               cost_usd_micros, is_error, duration_ms,
               step_at, input_json,
               output_json)
            VALUES ${sql.join(values, sql`, `)}
            ON CONFLICT (execution_id, attempt_number, step_index)
              WHERE step_at IS NOT NULL DO NOTHING
            RETURNING id`,
      );
      accepted = inserted.rows.length;
    }

    const rejected = judged.refused + overCap;
    if (rejected > 0) {
      await tx.execute(
        sql`UPDATE executions SET rejected_trace_count = rejected_trace_count + ${rejected}
             WHERE id = ${executionId}`,
      );
    }
    return { accepted, rejected };
  });
}

/** An execution's conversation, its channel connection and who has it now. */
export interface ExecutionContext {
  conversation_id: string;
  channel_connection_id: string | null;
  /** The stored owner: `ai`, `queue` or `user`; null when the conversation is gone. */
  conversation_owner: string | null;
}

/** The conversation of an execution, for the seams. */
export async function findExecutionContext(id: string): Promise<ExecutionContext | null> {
  const res = await getDb().execute(
    sql`SELECT e.conversation_id, c.channel_connection_id,
               c.current_owner_type AS conversation_owner
          FROM executions e
          LEFT JOIN conversations c ON c.id = e.conversation_id
         WHERE e.id = ${id} LIMIT 1`,
  );
  return (res.rows[0] as ExecutionContext | undefined) ?? null;
}

export type QueueHandoffAction =
  | "conversation.handoff_request_human"
  | "conversation.handoff_execution_failed"
  // The run passed its time.
  | "conversation.handoff_timeout"
  // The conversation could not be dispatched at all: no execution exists.
  | "conversation.handoff_dispatch_failed"
  // The organization is suspended or disabled: the AI does not answer.
  | "conversation.handoff_organization_suspended";

/** A database handle or a transaction. */
type HandoffDb = Pick<ReturnType<typeof getDb>, "execute">;

interface QueueHandoffInput {
  organizationId: string;
  conversationId: string;
  /** null when the handoff happens before an execution exists. */
  executionId: string | null;
  action: QueueHandoffAction;
  reason: string;
}

async function insertQueueHandoffAudit(
  input: QueueHandoffInput,
  db: HandoffDb = getDb(),
): Promise<void> {
  // The agent asked for a person; a failed run is the system's decision.
  const actorType = input.action === "conversation.handoff_request_human" ? "ai" : "system";
  await db.execute(
    sql`INSERT INTO audit_events
          (organization_id, entity_type, entity_id, action,
           actor_type, actor_id, execution_id, after_json)
        VALUES (${input.organizationId}, 'conversation', ${input.conversationId},
                ${input.action}, ${actorType}, NULL, ${input.executionId},
                ${JSON.stringify({ reason: input.reason })}::jsonb)`,
  );
}

/**
 * Hands the conversation to the human queue and records why, only while the
 * AI still owns it: the UPDATE is conditional and the audit event is written
 * only when it took effect. Returns whether the conversation was handed off.
 * From here on the cutoff does not dispatch it: only a conversation owned by
 * the AI is dispatched.
 *
 * A run may end after the conversation already left the AI: a dead letter
 * that follows a failed /complete (the conversation is already in the queue,
 * and must not be audited twice), or a run that fails or asks for a person
 * after a person took the conversation (it must stay with that person).
 *
 * Two sequential writes, with NO transaction unless the caller gives its own.
 * /complete calls it BEFORE the outcome is written: if a later step fails, the
 * conversation may be handed off while the execution stays in 'completing',
 * until the sweep finishes it.
 */
export async function handoffAiConversationToQueue(
  input: QueueHandoffInput,
  // The caller's transaction, when the handoff belongs to a write of its own:
  // the two statements are then part of it.
  db: HandoffDb = getDb(),
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE conversations
          SET status = 'waiting_human', current_owner_type = 'queue',
              current_owner_id = NULL, updated_at = now()
        WHERE id = ${input.conversationId} AND current_owner_type = 'ai'
        RETURNING id`,
  );
  if (res.rows.length === 0) return false;
  await insertQueueHandoffAudit(input, db);
  return true;
}
