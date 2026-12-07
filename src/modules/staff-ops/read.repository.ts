/**
 * Reads ops cross-org (B4 — Módulo 17). Tenant = organization_id
 * (bevox-backend/ADR-019 — supersedes hub ADR-025); dados ausentes lidos
 * honestamente (traces p/ reasoning; result_payload p/ intents;
 * agregado computado p/ organization-health; attempts:[]).
 */
import { sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client.js";

import {
  toAuditEvent,
  toExecutionDetail,
  toExecutionSummary,
  toIntents,
  toTrace,
  toWindowDetail,
  toWindowSummary,
  type StaffAuditEvent,
} from "./read.schemas.js";

type Row = Record<string, unknown>;

/** A long conversation is cut to its most recent messages. */
const MAX_WINDOW_MESSAGES = 500;

const EXECUTION_COLUMNS = sql`
  e.id, e.organization_id, o.name AS organization_name, e.conversation_id,
  bw.conversation_key, e.buffer_window_id, e.execution_mode, e.status,
  e.processing_timeout_ms, e.original_execution_id, e.dispatched_at,
  e.timeout_at, e.completed_at, e.created_at, e.updated_at`;

const EXECUTION_FROM = sql`
  FROM executions e
  JOIN organizations o ON o.id = e.organization_id
  LEFT JOIN buffer_windows bw ON bw.id = e.buffer_window_id`;

// With a linked execution, the status is the live one of that execution.
// Without one, it is the outcome stored on the window (e.g. skipped_owner).
const WINDOW_COLUMNS = sql`
  bw.id, bw.organization_id, o.name AS organization_name, bw.channel_connection_id,
  bw.conversation_id, bw.conversation_key, bw.window_sequence, bw.state,
  bw.created_at AS opened_at, bw.cutoff_at, bw.closed_at, bw.message_count,
  bw.latest_execution_id,
  COALESCE(e.status, bw.latest_execution_status) AS latest_execution_status`;

const WINDOW_FROM = sql`
  FROM buffer_windows bw
  JOIN organizations o ON o.id = bw.organization_id
  LEFT JOIN executions e ON e.id = bw.latest_execution_id`;

const TRACE_COLUMNS = sql`
  t.id, t.step_type, t.step_name, t.input_json, t.output_json, t.duration_ms, t.created_at`;

const AUDIT_COLUMNS = sql`
  ae.id, ae.organization_id, o.name AS organization_name, ae.entity_type, ae.entity_id,
  ae.action, ae.actor_type, ae.actor_id, ae.reason_text, ae.before_json, ae.after_json,
  ae.execution_id, ae.created_at`;

const AUDIT_FROM = sql`
  FROM audit_events ae
  JOIN organizations o ON o.id = ae.organization_id`;

function whereOf(conds: SQL[]): SQL {
  return conds.length ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``;
}

function totalOf(rows: unknown[]): number {
  return Number((rows[0] as { total: string }).total);
}

export async function dashboardOverview(orgId: string | undefined) {
  const db = getDb();
  const ow = orgId ? sql`WHERE organization_id = ${orgId}` : sql``;
  const [win, exe, dl] = await Promise.all([
    db.execute(sql`SELECT state, COUNT(*)::int AS count FROM buffer_windows ${ow} GROUP BY state`),
    db.execute(sql`SELECT status, COUNT(*)::int AS count FROM executions ${ow} GROUP BY status`),
    db.execute(
      sql`SELECT COUNT(*)::int AS count FROM executions ${orgId ? sql`WHERE organization_id = ${orgId} AND` : sql`WHERE`} status = 'dead_letter'`,
    ),
  ]);
  const windows = Object.fromEntries(
    (win.rows as Array<{ state: string | null; count: number }>).map((r) => [
      r.state ?? "unknown",
      r.count,
    ]),
  );
  const executions = Object.fromEntries(
    (exe.rows as Array<{ status: string | null; count: number }>).map((r) => [
      r.status ?? "unknown",
      r.count,
    ]),
  );
  const total = (exe.rows as Array<{ count: number }>).reduce((s, r) => s + r.count, 0);
  const errorCount = Number(executions["error"] ?? 0) + Number(executions["dead_letter"] ?? 0);
  return {
    windows,
    executions,
    dead_letters: Number((dl.rows[0] as { count: number } | undefined)?.count ?? 0),
    error_rate: total > 0 ? errorCount / total : 0,
  };
}

export async function listExecutions(
  orgId: string | undefined,
  f: { status?: string; conversation_key?: string; date_from?: string; date_to?: string },
  page: number,
  perPage: number,
) {
  const db = getDb();
  const offset = (page - 1) * perPage;
  const conds: SQL[] = [];
  if (orgId) conds.push(sql`e.organization_id = ${orgId}`);
  if (f.status) conds.push(sql`e.status = ${f.status}`);
  if (f.conversation_key) conds.push(sql`bw.conversation_key = ${f.conversation_key}`);
  if (f.date_from) conds.push(sql`COALESCE(e.dispatched_at, e.created_at) >= ${f.date_from}`);
  if (f.date_to) conds.push(sql`COALESCE(e.dispatched_at, e.created_at) <= ${f.date_to}`);
  const where = whereOf(conds);
  const totalR = await db.execute(sql`SELECT COUNT(*)::text AS total ${EXECUTION_FROM} ${where}`);
  const dataR = await db.execute(sql`
    SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM} ${where}
    ORDER BY COALESCE(e.dispatched_at, e.created_at) DESC NULLS LAST, e.id DESC
    LIMIT ${perPage} OFFSET ${offset}`);
  return { data: (dataR.rows as Row[]).map(toExecutionSummary), total: totalOf(totalR.rows) };
}

export async function getExecution(orgId: string | undefined, id: string) {
  const db = getDb();
  const r = await db.execute(sql`
    SELECT ${EXECUTION_COLUMNS}, e.result_payload ${EXECUTION_FROM}
    WHERE e.id = ${id} ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``} LIMIT 1`);
  const row = r.rows[0] as Row | undefined;
  if (!row) return null;
  const ma = await db.execute(sql`
    SELECT id, action_type, reason, actor_staff_id, buffer_window_id,
           request_payload_json, result_snapshot_json, created_at
    FROM staff_manual_actions WHERE execution_id = ${id} ORDER BY created_at ASC`);
  return toExecutionDetail(row, ma.rows as Row[]);
}

export async function listWindows(
  orgId: string | undefined,
  f: { status?: string; conversation_key?: string; date_from?: string; date_to?: string },
  page: number,
  perPage: number,
) {
  const db = getDb();
  const offset = (page - 1) * perPage;
  const conds: SQL[] = [];
  if (orgId) conds.push(sql`bw.organization_id = ${orgId}`);
  if (f.status) conds.push(sql`bw.state = ${f.status}`);
  if (f.conversation_key) conds.push(sql`bw.conversation_key = ${f.conversation_key}`);
  if (f.date_from) conds.push(sql`bw.created_at >= ${f.date_from}`);
  if (f.date_to) conds.push(sql`bw.created_at <= ${f.date_to}`);
  const where = whereOf(conds);
  const totalR = await db.execute(
    sql`SELECT COUNT(*)::text AS total FROM buffer_windows bw ${where}`,
  );
  const dataR = await db.execute(sql`
    SELECT ${WINDOW_COLUMNS} ${WINDOW_FROM} ${where}
    ORDER BY bw.created_at DESC, bw.id DESC LIMIT ${perPage} OFFSET ${offset}`);
  return { data: (dataR.rows as Row[]).map(toWindowSummary), total: totalOf(totalR.rows) };
}

export async function getWindow(orgId: string | undefined, id: string) {
  const db = getDb();
  const wr = await db.execute(sql`
    SELECT ${WINDOW_COLUMNS} ${WINDOW_FROM}
    WHERE bw.id = ${id} ${orgId ? sql`AND bw.organization_id = ${orgId}` : sql``} LIMIT 1`);
  const row = wr.rows[0] as Row | undefined;
  if (!row) return null;
  const mr = await db.execute(sql`
    SELECT id, external_message_id, direction, content_text, message_created_at,
           (media_json IS NOT NULL) AS has_media
    FROM message_records
    WHERE conversation_key = ${String(row["conversation_key"])}
    ORDER BY message_created_at DESC NULLS LAST, id DESC
    LIMIT ${MAX_WINDOW_MESSAGES}`);
  return toWindowDetail(row, (mr.rows as Row[]).reverse());
}

export async function listDeadLetters(
  orgId: string | undefined,
  f: { conversation_key?: string },
  page: number,
  perPage: number,
) {
  const db = getDb();
  const offset = (page - 1) * perPage;
  const conds: SQL[] = [sql`e.status = 'dead_letter'`];
  if (orgId) conds.push(sql`e.organization_id = ${orgId}`);
  if (f.conversation_key) conds.push(sql`bw.conversation_key = ${f.conversation_key}`);
  const where = whereOf(conds);
  const totalR = await db.execute(sql`SELECT COUNT(*)::text AS total ${EXECUTION_FROM} ${where}`);
  // The dead-letter transition writes updated_at, not completed_at.
  const dataR = await db.execute(sql`
    SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM} ${where}
    ORDER BY e.updated_at DESC, e.id DESC LIMIT ${perPage} OFFSET ${offset}`);
  return { data: (dataR.rows as Row[]).map(toExecutionSummary), total: totalOf(totalR.rows) };
}

export async function listConversationExecutions(
  orgId: string | undefined,
  conversationId: string,
) {
  const r = await getDb().execute(sql`
    SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM}
    WHERE e.conversation_id = ${conversationId}
      ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``}
    ORDER BY COALESCE(e.dispatched_at, e.created_at) DESC, e.id DESC LIMIT 50`);
  return { data: (r.rows as Row[]).map(toExecutionSummary) };
}

export async function getTraces(orgId: string | undefined, executionId: string) {
  const r = await getDb().execute(sql`
    SELECT ${TRACE_COLUMNS}
    FROM execution_traces t INNER JOIN executions e ON e.id = t.execution_id
    WHERE t.execution_id = ${executionId}
      ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``}
    ORDER BY t.created_at ASC, t.id ASC`);
  return { data: (r.rows as Row[]).map(toTrace) };
}

export async function getReasoning(orgId: string | undefined, executionId: string) {
  const own = await getDb().execute(
    sql`SELECT id FROM executions WHERE id = ${executionId} ${orgId ? sql`AND organization_id = ${orgId}` : sql``} LIMIT 1`,
  );
  if (!own.rows[0]) return null;
  return getTraces(orgId, executionId);
}

export async function getIntents(orgId: string | undefined, executionId: string) {
  const r = await getDb().execute(sql`
    SELECT e.result_payload, c.last_intent
    FROM executions e LEFT JOIN conversations c ON c.id = e.conversation_id
    WHERE e.id = ${executionId} ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``} LIMIT 1`);
  const row = r.rows[0] as
    | { result_payload: Record<string, unknown> | null; last_intent: string | null }
    | undefined;
  if (!row) return null;
  const payload = row.result_payload ?? {};
  const intents = Array.isArray(payload["intents"]) ? (payload["intents"] as unknown[]) : [];
  return toIntents(intents, row.last_intent ?? null);
}

export async function organizationHealth(orgId: string | undefined) {
  const where = orgId ? sql`WHERE organization_id = ${orgId}` : sql``;
  const r = await getDb().execute(sql`
    SELECT organization_id,
           COUNT(*) FILTER (WHERE status = 'error')::int AS error_count,
           COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter_count,
           COUNT(*) FILTER (WHERE status IN ('dispatching','processing'))::int AS in_flight_count,
           MAX(completed_at) AS last_completed_at
    FROM executions ${where} GROUP BY organization_id`);
  return { data: r.rows };
}

export interface AuditFilters {
  organization_id?: string;
  entity_type?: string;
  entity_id?: string;
  actor_id?: string;
  actor_type?: string;
  action?: string;
  date_from?: string;
  date_to?: string;
}

function auditConditions(q: AuditFilters): SQL[] {
  const conds: SQL[] = [];
  if (q.organization_id) conds.push(sql`ae.organization_id = ${q.organization_id}`);
  if (q.entity_type) conds.push(sql`ae.entity_type = ${q.entity_type}`);
  if (q.entity_id) conds.push(sql`ae.entity_id = ${q.entity_id}`);
  if (q.actor_id) conds.push(sql`ae.actor_id = ${q.actor_id}`);
  if (q.actor_type) conds.push(sql`ae.actor_type = ${q.actor_type}`);
  if (q.action) conds.push(sql`ae.action = ${q.action}`);
  if (q.date_from) conds.push(sql`ae.created_at >= ${q.date_from}`);
  if (q.date_to) conds.push(sql`ae.created_at <= ${q.date_to}`);
  return conds;
}

export async function listAuditEvents(q: AuditFilters, page: number, perPage: number) {
  const db = getDb();
  const offset = (page - 1) * perPage;
  const where = whereOf(auditConditions(q));
  const totalR = await db.execute(
    sql`SELECT COUNT(*)::text AS total FROM audit_events ae ${where}`,
  );
  const dataR = await db.execute(sql`
    SELECT ${AUDIT_COLUMNS} ${AUDIT_FROM} ${where}
    ORDER BY ae.created_at DESC, ae.id DESC LIMIT ${perPage} OFFSET ${offset}`);
  return { data: (dataR.rows as Row[]).map(toAuditEvent), total: totalOf(totalR.rows) };
}

/** Used by the audit export: the same filters, no paging, a hard limit. */
export async function exportAuditEvents(
  q: AuditFilters,
  limit: number,
): Promise<StaffAuditEvent[]> {
  const r = await getDb().execute(sql`
    SELECT ${AUDIT_COLUMNS} ${AUDIT_FROM} ${whereOf(auditConditions(q))}
    ORDER BY ae.created_at DESC, ae.id DESC LIMIT ${limit}`);
  return (r.rows as Row[]).map(toAuditEvent);
}
