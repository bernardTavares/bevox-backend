/**
 * What deciding an answer reads and writes, as parameterized SQL through
 * `getDb()`. The rules are the service's (`decide.ts`); nothing here decides.
 *
 * The lock. A decision holds the answer's row (`executions`) from its first
 * statement to its last, in one transaction, taken without waiting: whoever
 * comes second is told at once. It is `FOR NO KEY UPDATE`, the lock an
 * `UPDATE` of the row takes, not `FOR UPDATE`: two decisions exclude each
 * other, and so does anything else that would change the answer (the expiry
 * sweep, a staff action), while the rows that only point at the execution
 * (an audit event, a trace) are still written by the other connections the
 * decision itself uses while it holds the lock.
 *
 * What tells where an answer stands (its conversation, what the person saw,
 * the customer's last message, the business's clock) is not read here: a
 * read and a decision ask the same readers (`standing.ts`,
 * `src/modules/conversations/thread.ts`).
 *
 * Every instant leaves the database as milliseconds, never as the driver's
 * text of a timestamp.
 *
 * This file logs nothing, and no error it throws carries a text, a name or a
 * phone.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import type { NamedTry } from "@/modules/channels/metaapi/send-names.js";
import { toAuditRow, type AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { sqlStateOf } from "@/shared/sqlstate.js";
import { uuidv7, uuidv7Timestamp } from "@/shared/uuid.js";

import type { DecidingAuthor } from "./decision-record.js";

type Db = ReturnType<typeof getDb>;
/** The transaction that holds an answer's lock. */
export type DecideTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type DecideDb = Pick<Db, "execute">;

type Raw = Record<string, unknown>;

/** SQLSTATE of a row lock that could not be taken at once. */
const LOCK_NOT_AVAILABLE = "55P03";

const instant = (ms: unknown): Date | null =>
  ms === null || ms === undefined ? null : new Date(Number(ms));

/** An answer as its lock found it. */
export interface LockedAnswer {
  id: string;
  organizationId: string;
  conversationId: string;
  status: string;
  resultPayload: Record<string, unknown>;
  /** Since when it waits, or waited: a decision leaves it as it is. */
  completedAt: Date | null;
  /** The database's clock when the lock was taken: the instant the decision is judged at. */
  now: Date;
}

/**
 * Runs `fn` with the answer's row locked, in one transaction that commits
 * when `fn` returns and rolls back when it throws.
 *
 * - No such execution in the organization: 404, the same for another
 *   organization's id and for one that does not exist.
 * - The row is locked by another request: 409 `APPROVAL_BEING_DECIDED`, at
 *   once, without waiting.
 */
export async function withAnswerLock<T>(
  input: { organizationId: string; approvalId: string },
  fn: (tx: DecideTx, answer: LockedAnswer) => Promise<T>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    let rows: unknown[];
    try {
      const res = await tx.execute(
        sql`SELECT e.id, e.organization_id, e.conversation_id, e.status, e.result_payload,
                   (extract(epoch FROM e.completed_at) * 1000)::float8 AS completed_at_ms,
                   (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms
              FROM executions e
             WHERE e.organization_id = ${input.organizationId} AND e.id = ${input.approvalId}
               FOR NO KEY UPDATE NOWAIT`,
      );
      rows = res.rows;
    } catch (err) {
      if (sqlStateOf(err) === LOCK_NOT_AVAILABLE) {
        throw errors.approvalBeingDecided(input.approvalId);
      }
      throw err;
    }
    const row = rows[0] as Raw | undefined;
    if (!row) throw errors.notFound("Approval", input.approvalId);
    const payload = row["result_payload"];
    return fn(tx, {
      id: String(row["id"]),
      organizationId: String(row["organization_id"]),
      conversationId: String(row["conversation_id"]),
      status: String(row["status"]),
      resultPayload:
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {},
      completedAt: instant(row["completed_at_ms"]),
      now: new Date(Number(row["now_ms"])),
    });
  });
}

/** The proof that an answer's message reached the channel. */
export interface SendEvidence {
  sentAt: Date;
  /** The text that was sent, when the conversation kept it. */
  text: string | null;
}

/**
 * Whether a message of this answer is already recorded as delivered to the
 * channel: the record the delivery writes right after the gateway accepts a
 * message (its success event, or the message in the conversation). An answer
 * that still waits and has one was sent by a request that did not live to
 * record the decision.
 */
export async function readSendEvidence(
  db: DecideDb,
  input: { organizationId: string; approvalId: string; conversationKey: string | null },
): Promise<SendEvidence | null> {
  const audited = await db.execute(
    sql`SELECT (extract(epoch FROM a.created_at) * 1000)::float8 AS at_ms
          FROM audit_events a
         WHERE a.organization_id = ${input.organizationId}
           AND a.entity_type = 'metaapi_send' AND a.entity_id = ${input.approvalId}
           AND a.action = 'metaapi.send.success'
         ORDER BY a.created_at ASC
         LIMIT 1`,
  );
  const auditedAt = instant((audited.rows[0] as Raw | undefined)?.["at_ms"]);

  let recorded: { id: string; text: string | null } | null = null;
  if (input.conversationKey !== null) {
    const res = await db.execute(
      sql`SELECT m.id, m.content_text
            FROM message_records m
           WHERE m.conversation_key = ${input.conversationKey} AND m.direction = 'outgoing'
             AND m.sender_snapshot_json->>'execution_id' = ${input.approvalId}
           ORDER BY m.id ASC
           LIMIT 1`,
    );
    const row = res.rows[0] as Raw | undefined;
    if (row) {
      recorded = {
        id: String(row["id"]),
        text: typeof row["content_text"] === "string" ? row["content_text"] : null,
      };
    }
  }

  if (auditedAt === null && recorded === null) return null;
  return {
    sentAt: auditedAt ?? new Date(uuidv7Timestamp(recorded!.id)),
    text: recorded?.text ?? null,
  };
}

/** A try at sending an answer, as its own record keeps it. */
export interface SendAttempt {
  id: string;
  at: Date;
  /** Who asked for it; null when the record names nobody that decides. */
  author: DecidingAuthor | null;
  edited: boolean;
  actions: "run" | "skip";
  /** The doubt over which a person chose to send again; null for a try that was no such choice. */
  again: string | null;
  /** How it ended, as the delivery recorded it; null while it runs, and for one whose request died. */
  end: NamedTry["end"];
}

/** Who asked for a try at sending an answer, from its record; null when it names nobody that decides. */
export function attemptAuthor(row: Raw): DecidingAuthor | null {
  const actorId = typeof row["actor_id"] === "string" ? row["actor_id"] : null;
  const after = (row["after_json"] ?? {}) as Raw;
  if (row["actor_type"] === "user" && actorId !== null) return { kind: "user", userId: actorId };
  const personId = after["partner_person_id"];
  if (row["actor_type"] === "partner" && actorId !== null && typeof personId === "string") {
    return { kind: "partner_person", partnerId: actorId, personId };
  }
  return null;
}

/** More tries than a person ever makes at one answer. */
const ATTEMPTS_READ = 50;

/** The last tries at sending an answer, the newest first. */
export async function readSendAttempts(
  db: DecideDb,
  organizationId: string,
  approvalId: string,
): Promise<SendAttempt[]> {
  const res = await db.execute(
    // The delivery's record is under the answer's id, so a try's end is the last
    // one written between it and the next try.
    sql`SELECT a.id, (extract(epoch FROM a.created_at) * 1000)::float8 AS at_ms,
               a.actor_type, a.actor_id, a.after_json,
               ended.action AS end_action, ended.error_code, ended.name AS end_name
          FROM (SELECT t.*, lead(t.created_at) OVER (ORDER BY t.created_at, t.id) AS next_at
                  FROM audit_events t
                 WHERE t.organization_id = ${organizationId}
                   AND t.entity_type = 'execution' AND t.entity_id = ${approvalId}
                   AND t.action = 'execution.send_attempted') a
          LEFT JOIN LATERAL (
                 SELECT s.action, s.after_json->>'error_code' AS error_code,
                        s.after_json->>'name' AS name
                   FROM audit_events s
                  WHERE s.organization_id = ${organizationId}
                    AND s.entity_type = 'metaapi_send' AND s.entity_id = ${approvalId}
                    AND s.created_at >= a.created_at
                    AND (a.next_at IS NULL OR s.created_at < a.next_at)
                  ORDER BY s.created_at DESC
                  LIMIT 1
               ) ended ON TRUE
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ${ATTEMPTS_READ}`,
  );
  return (res.rows as Raw[]).map((row) => {
    const after = (row["after_json"] ?? {}) as Raw;
    return {
      id: String(row["id"]),
      at: new Date(Number(row["at_ms"])),
      author: attemptAuthor(row),
      edited: after["edited"] === true,
      actions: after["actions"] === "skip" ? "skip" : "run",
      again: typeof after["again"] === "string" ? after["again"] : null,
      end:
        typeof row["end_action"] !== "string"
          ? null
          : {
              code:
                row["end_action"] === "metaapi.send.success"
                  ? null
                  : String(row["error_code"] ?? "UNKNOWN"),
              name: typeof row["end_name"] === "string" ? row["end_name"] : null,
            },
    };
  });
}

/**
 * Writes an event of an answer in the audit trail (`entity_type`
 * `execution`), by the author as the trail names authors, and answers its id
 * and its instant. Ids and codes only: the caller passes no text but a
 * rejection's own free detail, which goes to the reason.
 */
export async function insertAnswerEvent(
  /** The transaction of the decision, or null to write it at once, on its own. */
  tx: DecideDb | null,
  input: {
    organizationId: string;
    approvalId: string;
    action: string;
    author: AuditAuthor;
    after: Record<string, unknown>;
    reason?: string | null;
    /** When it happened, for an event recorded after the fact. Default: now. */
    at?: Date;
  },
): Promise<{ id: string; at: Date }> {
  const row = toAuditRow(
    {
      organizationId: input.organizationId,
      entityType: "execution",
      entityId: input.approvalId,
      action: input.action,
      reason: input.reason ?? null,
      after: input.after,
    },
    input.author,
  );
  const id = uuidv7();
  const res = await (tx ?? getDb()).execute(
    // The instant is the clock's, not the transaction's: a decision's
    // transaction starts before its message is sent, and its events are
    // written after.
    sql`INSERT INTO audit_events
          (id, organization_id, entity_type, entity_id, action, actor_type, actor_id,
           reason_text, execution_id, after_json, created_at)
        VALUES (${id}, ${row.organization_id}, ${row.entity_type}, ${row.entity_id},
                ${row.action}, ${row.actor_type}, ${row.actor_id}, ${row.reason_text},
                ${input.approvalId}, ${JSON.stringify(row.after_json ?? {})}::jsonb,
                COALESCE(${input.at ? input.at.toISOString() : null}::timestamptz,
                         clock_timestamp()))
        RETURNING (extract(epoch FROM created_at) * 1000)::float8 AS at_ms`,
  );
  return { id, at: new Date(Number((res.rows[0] as Raw)["at_ms"])) };
}

/** Keeps what a decision learned on an answer that goes on waiting. */
export async function saveWaitingPayload(
  tx: DecideTx,
  approvalId: string,
  resultPayload: Record<string, unknown>,
): Promise<void> {
  await tx.execute(
    sql`UPDATE executions
           SET result_payload = ${JSON.stringify(resultPayload)}::jsonb, updated_at = now()
         WHERE id = ${approvalId} AND status = 'waiting_approval'`,
  );
}

/**
 * Ends an answer that waits: its status and its payload, with the mark of
 * the decision, in one statement. `completed_at` is left as it is: it says
 * since when the answer waited. False when the answer no longer waited,
 * which the lock rules out.
 */
export async function finishAnswer(
  tx: DecideTx,
  input: {
    organizationId: string;
    approvalId: string;
    status: "done" | "error" | "rejected";
    resultPayload: Record<string, unknown>;
  },
): Promise<boolean> {
  const res = await tx.execute(
    sql`UPDATE executions
           SET status = ${input.status},
               result_payload = ${JSON.stringify(input.resultPayload)}::jsonb,
               updated_at = now()
         WHERE organization_id = ${input.organizationId} AND id = ${input.approvalId}
           AND status = 'waiting_approval'
        RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * The answers that still wait and whose message is recorded as delivered to
 * the channel: each was sent by a request that did not live to record the
 * decision. For the periodic sweep, which completes their record.
 */
export async function findSentNotRecorded(
  limit: number,
): Promise<Array<{ id: string; organizationId: string }>> {
  const res = await getDb().execute(
    sql`SELECT e.id, e.organization_id
          FROM executions e
         WHERE e.status = 'waiting_approval'
           AND (EXISTS (SELECT 1 FROM audit_events a
                         WHERE a.entity_type = 'metaapi_send' AND a.entity_id = e.id
                           AND a.action = 'metaapi.send.success')
             OR EXISTS (SELECT 1
                          FROM conversation_pipeline_state cps
                          JOIN message_records m ON m.conversation_key = cps.conversation_key
                         WHERE cps.conversation_id = e.conversation_id
                           AND m.direction = 'outgoing'
                           AND m.sender_snapshot_json->>'execution_id' = e.id::text))
         ORDER BY e.completed_at ASC
         LIMIT ${limit}`,
  );
  return (res.rows as Raw[]).map((row) => ({
    id: String(row["id"]),
    organizationId: String(row["organization_id"]),
  }));
}
