/**
 * What the approvals read from the database: the answers that wait, their
 * count and one answer with what a decision of it needs to be shown.
 *
 * An answer is a row of `executions`. Every read is by the organization, and
 * the answer's conversation and its customer are joined by the same
 * organization: a row whose conversation is another organization's is not
 * read at all.
 *
 * The queue. The rows with the literal status `waiting_approval`, started to
 * wait after the instant given (an answer past its limit is expired by the
 * clock, whatever its stored status), by `completed_at`, the oldest first:
 * the read the partial index of the queue serves. The page is chosen first,
 * and only then are its conversations and customers read.
 *
 * **A line of the queue reads no text.** Its statement selects neither the
 * AI's text nor a proposal's parameters: of what the AI proposed, only the
 * names of the actions leave the database, of its last try at sending only
 * whether it was confirmed, and of a phone only its last four digits
 * (`phoneTail`, the customers' own rule). What is not selected cannot leak
 * from a line.
 *
 * **The phone is the number the answer goes to** (`recipientPhone`,
 * `src/modules/conversations/recipient.ts`): the number the customer wrote
 * from first, the phone on the card only when the conversation has none. The
 * end of it is what a line shows, and the delivery sends to it by the same
 * fragments.
 *
 * One answer reads the AI's text and its proposals, for the route that
 * answers one. The proposals are handed to the reader that puts them in
 * words and go no further. Whether a message can go to its customer is not
 * read here: the delivery's own reader says where it would go
 * (`standing.ts`).
 *
 * Instants leave the database as milliseconds since the epoch, so that no
 * read depends on how the driver spells a timestamp.
 *
 * Parameterized SQL; no static `@db` import. Nothing here logs, and no error
 * of this file carries a value read.
 */
import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import {
  ownChannel,
  primaryChannelPhones,
  recipientPhone,
} from "@/modules/conversations/recipient.js";
import { phoneTail } from "@/modules/customers/repository.js";

import { readSendingNote, SENDING_KEY, sendUnconfirmed } from "./decide-policy.js";
import { DECISION_KEY, readDecision, type DecisionMark } from "./decision-record.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ApprovalsDbOrTx = Db | Tx;

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const filledOrNull = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const dateOrNull = (value: unknown): Date | null =>
  value === null || value === undefined ? null : new Date(Number(value));

/** An instant as milliseconds since the epoch. */
const ms = (column: SQL): SQL => sql`floor(extract(epoch FROM ${column}) * 1000)::float8`;

/** The names of the actions an answer proposes, and nothing else of them. */
const ACTION_NAMES = sql`CASE WHEN jsonb_typeof(e.result_payload->'proposals') = 'array'
                              THEN ARRAY(SELECT proposal->>'action'
                                           FROM jsonb_array_elements(e.result_payload->'proposals')
                                                AS proposal)
                              ELSE ARRAY[]::text[]
                         END`;

const namesOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];

/**
 * The number the answer goes to, in a statement that joins the conversation's
 * own channel as `own`, its customers' primary channels as `main` and the
 * customer as `cu`.
 */
const RECIPIENT = recipientPhone({
  own: sql`own.phone_number`,
  primary: sql`main.phone_number`,
  card: sql`cu.primary_phone`,
});

// ---------------------------------------------------------------------------
// The queue and its count
// ---------------------------------------------------------------------------

/** One answer that waits, as a line of the queue reads it. */
export interface WaitingRow {
  id: string;
  conversation_id: string;
  customer_id: string;
  customer_name: string;
  phone_tail: string | null;
  /** The stored provider of the conversation's channel; null without a channel. */
  channel_provider: string | null;
  waiting_since: Date;
  dispatched_at: Date | null;
  /** The names of the actions the answer proposes. */
  actions: string[];
  /** Whether a try at sending it was not confirmed, and nothing cleared it up since. */
  send_unconfirmed: boolean;
}

function toWaitingRow(raw: Raw): WaitingRow {
  return {
    id: String(raw["id"]),
    conversation_id: String(raw["conversation_id"]),
    customer_id: String(raw["customer_id"]),
    customer_name: String(raw["customer_name"]),
    phone_tail: textOrNull(raw["phone_tail"]),
    channel_provider: textOrNull(raw["channel_provider"]),
    waiting_since: new Date(Number(raw["waiting_ms"])),
    dispatched_at: dateOrNull(raw["dispatched_ms"]),
    actions: namesOf(raw["actions"]),
    // By the rule the read of one answer uses, over what it reads.
    send_unconfirmed: sendUnconfirmed({
      lastAttempt: typeof raw["last_try"] === "string" ? { id: raw["last_try"] } : null,
      note: readSendingNote({ [SENDING_KEY]: raw["sending_note"] }),
    }),
  };
}

/**
 * The one rule of which answers wait: the organization's, with the status of
 * an answer that waits, started to wait after `expiredBefore`. The count and
 * the page both use it. The status is written in the statement, not sent as
 * a parameter: the index of the queue is partial on it.
 */
function waiting(organizationId: string, expiredBefore: Date): SQL {
  return sql`e.organization_id = ${organizationId}
             AND e.status = 'waiting_approval'
             AND e.completed_at > ${expiredBefore.toISOString()}::timestamptz`;
}

/** How many answers wait, and since when the oldest one does. */
export async function countWaiting(
  db: ApprovalsDbOrTx,
  organizationId: string,
  expiredBefore: Date,
): Promise<{ waiting: number; oldestWaitingSince: Date | null }> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS waiting, ${ms(sql`min(e.completed_at)`)} AS oldest_ms
          FROM executions e
          JOIN conversations co
            ON co.id = e.conversation_id AND co.organization_id = e.organization_id
         WHERE ${waiting(organizationId, expiredBefore)}`,
  );
  const row = (res.rows[0] as Raw | undefined) ?? {};
  return {
    waiting: Number(row["waiting"] ?? 0),
    oldestWaitingSince: dateOrNull(row["oldest_ms"]),
  };
}

/**
 * A page of the answers that wait, the one that waits longest first. A page
 * past the last one is empty.
 */
export async function listWaiting(
  db: ApprovalsDbOrTx,
  organizationId: string,
  expiredBefore: Date,
  page: number,
  perPage: number,
): Promise<WaitingRow[]> {
  const offset = (page - 1) * perPage;
  const res = await db.execute(
    sql`WITH page AS MATERIALIZED (
          SELECT e.id, e.conversation_id, e.completed_at, e.dispatched_at,
                 ${ACTION_NAMES} AS actions, e.result_payload->'sending' AS sending_note,
                 co.customer_id, co.channel_connection_id,
                 co.customer_channel_id
            FROM executions e
            JOIN conversations co
              ON co.id = e.conversation_id AND co.organization_id = e.organization_id
           WHERE ${waiting(organizationId, expiredBefore)}
           ORDER BY e.completed_at ASC, e.id ASC
           LIMIT ${perPage} OFFSET ${offset}
        )
        SELECT page.id, page.conversation_id, page.actions, page.sending_note,
               tried.id AS last_try,
               ${ms(sql`page.completed_at`)} AS waiting_ms,
               ${ms(sql`page.dispatched_at`)} AS dispatched_ms,
               cu.id AS customer_id, cu.full_name AS customer_name,
               ${phoneTail(RECIPIENT)} AS phone_tail,
               cc.provider AS channel_provider
          FROM page
          JOIN customers cu
            ON cu.id = page.customer_id AND cu.organization_id = ${organizationId}
          LEFT JOIN channel_connections cc
            ON cc.id = page.channel_connection_id AND cc.organization_id = ${organizationId}
          LEFT JOIN customer_channels own ON ${ownChannel(sql`own`, sql`page`, organizationId)}
          LEFT JOIN (${primaryChannelPhones(
            organizationId,
            sql` AND customer_id IN (SELECT customer_id FROM page)`,
          )}) main ON main.customer_id = cu.id AND main.provider = cc.provider
          LEFT JOIN LATERAL (
                 SELECT a.id::text AS id
                   FROM audit_events a
                  WHERE a.organization_id = ${organizationId}
                    AND a.entity_type = 'execution' AND a.entity_id = page.id
                    AND a.action = 'execution.send_attempted'
                  ORDER BY a.created_at DESC, a.id DESC
                  LIMIT 1
               ) tried ON TRUE
         ORDER BY page.completed_at ASC, page.id ASC`,
  );
  return (res.rows as Raw[]).map(toWaitingRow);
}

// ---------------------------------------------------------------------------
// One answer
// ---------------------------------------------------------------------------

/** A proposal as the execution stores it: handed to the reader of actions, never answered. */
export interface StoredProposal {
  action: string;
  params: unknown;
  idempotency_key: string;
}

/** What a decision's result recorded of one action. */
export interface StoredActionResult {
  idempotency_key: string;
  status: string;
  appointment_id: string | null;
}

/** Who a recorded decision was made by, as the audit trail writes an author. */
export interface RecordedDecision {
  at: Date;
  actor_type: string;
  actor_id: string | null;
  partner_person_id: string | null;
}

/** One execution of the organization, with what tells whether and how it waited. */
export interface ApprovalRow {
  id: string;
  status: string;
  conversation_id: string;
  /** The stored owner of the conversation: `ai`, `queue` or `user`. */
  conversation_owner: string;
  customer_id: string;
  customer_name: string;
  phone_tail: string | null;
  /** The key the conversation's messages are kept under; null for one that never received any. */
  conversation_key: string | null;
  /** The status of the conversation's channel connection; null when it has none any more. */
  channel_status: string | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  dispatched_at: Date | null;
  /** When the event of its starting to wait was recorded; null without one. */
  marked_waiting_at: Date | null;
  /** The last decision a person made of it, as the audit trail records it; null without one. */
  decision: RecordedDecision | null;
  /** The mark of that decision in the execution's payload; null without one. */
  mark: DecisionMark | null;
  /** The AI's text or, after an edit, the text sent. */
  text: string | null;
  delivery_status: string | null;
  /** The gateway's code of a delivery that failed, as an ended answer keeps it. */
  delivery_error_code: string | null;
  /** What a decision noted of its last try at sending, as stored; null without one. */
  sending_note: unknown;
  proposals: StoredProposal[];
  action_results: StoredActionResult[];
}

function proposalsOf(value: unknown): StoredProposal[] {
  if (!Array.isArray(value)) return [];
  const proposals: StoredProposal[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as Raw;
    if (typeof raw["action"] !== "string") continue;
    proposals.push({
      action: raw["action"],
      params: raw["params"],
      idempotency_key: typeof raw["idempotency_key"] === "string" ? raw["idempotency_key"] : "",
    });
  }
  return proposals;
}

function resultsOf(value: unknown): StoredActionResult[] {
  if (!Array.isArray(value)) return [];
  const results: StoredActionResult[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as Raw;
    if (typeof raw["idempotency_key"] !== "string" || typeof raw["status"] !== "string") continue;
    results.push({
      idempotency_key: raw["idempotency_key"],
      status: raw["status"],
      appointment_id: typeof raw["appointment_id"] === "string" ? raw["appointment_id"] : null,
    });
  }
  return results;
}

/** The actions an execution's audit trail records a person's decision under. */
const DECISIONS = sql`'execution.approved', 'execution.edited', 'execution.rejected'`;

/**
 * One execution of the organization, by its id; null when it does not exist,
 * is another organization's, or its conversation is.
 */
export async function findApproval(
  db: ApprovalsDbOrTx,
  organizationId: string,
  id: string,
): Promise<ApprovalRow | null> {
  const res = await db.execute(
    sql`SELECT e.id, e.status, e.conversation_id,
               ${ms(sql`e.completed_at`)} AS completed_ms,
               ${ms(sql`e.created_at`)} AS created_ms,
               ${ms(sql`e.updated_at`)} AS updated_ms,
               ${ms(sql`e.dispatched_at`)} AS dispatched_ms,
               e.result_payload->>'response_text' AS response_text,
               e.result_payload->'proposals' AS proposals,
               e.result_payload->'delivery'->>'status' AS delivery_status,
               e.result_payload->'delivery'->>'error_code' AS delivery_error_code,
               e.result_payload->'decision' AS decision_mark,
               e.result_payload->'sending' AS sending_note,
               e.result_payload->'proposal_execution'->'results' AS action_results,
               co.current_owner_type AS conversation_owner,
               cu.id AS customer_id, cu.full_name AS customer_name,
               ${phoneTail(RECIPIENT)} AS phone_tail,
               cps.conversation_key AS conversation_key,
               cc.status AS channel_status,
               (SELECT ${ms(sql`min(a.created_at)`)}
                  FROM audit_events a
                 WHERE a.organization_id = e.organization_id
                   AND a.entity_type = 'execution' AND a.entity_id = e.id
                   AND a.action = 'execution.complete.waiting_approval') AS marked_ms,
               decision.at_ms AS decision_ms, decision.actor_type AS decision_actor_type,
               decision.actor_id AS decision_actor_id,
               decision.partner_person_id AS decision_partner_person_id
          FROM executions e
          JOIN conversations co
            ON co.id = e.conversation_id AND co.organization_id = e.organization_id
          JOIN customers cu
            ON cu.id = co.customer_id AND cu.organization_id = e.organization_id
          LEFT JOIN channel_connections cc
            ON cc.id = co.channel_connection_id AND cc.organization_id = e.organization_id
          LEFT JOIN conversation_pipeline_state cps
            ON cps.conversation_id = co.id AND cps.organization_id = e.organization_id
          LEFT JOIN customer_channels own ON ${ownChannel(sql`own`, sql`co`, organizationId)}
          LEFT JOIN (${primaryChannelPhones(
            organizationId,
            sql` AND customer_id IN (SELECT c2.customer_id
                                       FROM executions e2
                                       JOIN conversations c2 ON c2.id = e2.conversation_id
                                      WHERE e2.id = ${id}
                                        AND e2.organization_id = ${organizationId})`,
          )}) main ON main.customer_id = cu.id AND main.provider = cc.provider
          LEFT JOIN LATERAL (
                 SELECT ${ms(sql`a.created_at`)} AS at_ms, a.actor_type, a.actor_id::text AS actor_id,
                        a.after_json->>'partner_person_id' AS partner_person_id
                   FROM audit_events a
                  WHERE a.organization_id = e.organization_id
                    AND a.entity_type = 'execution' AND a.entity_id = e.id
                    AND a.action IN (${DECISIONS})
                  ORDER BY a.created_at DESC, a.id DESC
                  LIMIT 1
               ) decision ON TRUE
         WHERE e.organization_id = ${organizationId} AND e.id = ${id}
         LIMIT 1`,
  );
  const raw = res.rows[0] as Raw | undefined;
  if (!raw) return null;
  const decidedAt = dateOrNull(raw["decision_ms"]);
  return {
    id: String(raw["id"]),
    status: String(raw["status"]),
    conversation_id: String(raw["conversation_id"]),
    conversation_owner: String(raw["conversation_owner"]),
    customer_id: String(raw["customer_id"]),
    customer_name: String(raw["customer_name"]),
    phone_tail: textOrNull(raw["phone_tail"]),
    conversation_key: filledOrNull(raw["conversation_key"]),
    channel_status: textOrNull(raw["channel_status"]),
    completed_at: dateOrNull(raw["completed_ms"]),
    created_at: new Date(Number(raw["created_ms"])),
    updated_at: new Date(Number(raw["updated_ms"])),
    dispatched_at: dateOrNull(raw["dispatched_ms"]),
    marked_waiting_at: dateOrNull(raw["marked_ms"]),
    decision:
      decidedAt === null
        ? null
        : {
            at: decidedAt,
            actor_type: String(raw["decision_actor_type"]),
            actor_id: textOrNull(raw["decision_actor_id"]),
            partner_person_id: textOrNull(raw["decision_partner_person_id"]),
          },
    mark: readDecision({ [DECISION_KEY]: raw["decision_mark"] }),
    text: textOrNull(raw["response_text"]),
    delivery_status: textOrNull(raw["delivery_status"]),
    delivery_error_code: textOrNull(raw["delivery_error_code"]),
    sending_note: raw["sending_note"] ?? null,
    proposals: proposalsOf(raw["proposals"]),
    action_results: resultsOf(raw["action_results"]),
  };
}
