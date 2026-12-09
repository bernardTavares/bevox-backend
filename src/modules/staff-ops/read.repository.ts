/**
 * Reads ops cross-org (B4 — Módulo 17). Tenant = organization_id
 * (bevox-backend/ADR-019 — supersedes hub ADR-025); dados ausentes lidos
 * honestamente (traces p/ reasoning; result_payload p/ intents;
 * agregado computado p/ organization-health).
 */
import { sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client.js";

import {
  toAuditEvent,
  toDashboardOverview,
  toExecutionDetail,
  toExecutionSummary,
  toIntents,
  toIso,
  toOrganizationHealthList,
  toTrace,
  toWindowDetail,
  toWindowSummary,
  windowBuckets,
  type DashboardWindow,
  type StaffAuditEvent,
} from "./read.schemas.js";

type Row = Record<string, unknown>;

/** A long conversation is cut to its most recent messages. */
const MAX_WINDOW_MESSAGES = 500;

const EXECUTION_COLUMNS = sql`
  e.id, e.organization_id, o.name AS organization_name, e.conversation_id,
  COALESCE(bw.conversation_key, ps.conversation_key) AS conversation_key,
  e.buffer_window_id, e.execution_mode, e.status,
  e.processing_timeout_ms, e.original_execution_id, e.dispatched_at,
  e.timeout_at, e.completed_at, e.created_at, e.updated_at`;

const EXECUTION_FROM = sql`
  FROM executions e
  JOIN organizations o ON o.id = e.organization_id
  LEFT JOIN buffer_windows bw ON bw.id = e.buffer_window_id
  LEFT JOIN conversation_pipeline_state ps ON ps.conversation_id = e.conversation_id`;

// The columns of EXECUTION_COLUMNS, read back from the page subquery `p`.
const PAGE_COLUMNS = sql`
  p.id, p.organization_id, p.organization_name, p.conversation_id, p.conversation_key,
  p.buffer_window_id, p.execution_mode, p.status, p.processing_timeout_ms,
  p.original_execution_id, p.dispatched_at, p.timeout_at, p.completed_at, p.created_at,
  p.updated_at`;

/*
 * The totals of each execution: attempts, tokens and cost. Numbers only, so a
 * list never carries the content of a step or an attempt.
 *
 * Joined after the page is cut (see withTotals), so the aggregates run for
 * the rows of the page only, each one on an index by execution_id
 * (execution_attempts_number_uniq, idx_execution_traces_execution_id). An
 * aggregate without GROUP BY always yields one row: zero when there is
 * nothing.
 *
 * The sums are bigint in Postgres, which node-postgres hands back as a
 * string; float8 comes back as a number, exact for every integer below 2^53.
 * The worst case, 500 traces (the cap per execution) of 2^31 - 1 prompt and
 * 2^31 - 1 completion tokens, stays below 2^41. Prompt and completion are
 * summed apart: adding them per row would overflow int4.
 */
const TOTAL_COLUMNS = sql`ac.attempt_count, tt.total_tokens, tt.total_cost_usd_micros`;
const TOTALS_JOIN = sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS attempt_count
      FROM execution_attempts a WHERE a.execution_id = p.id) ac ON true
  LEFT JOIN LATERAL (
    SELECT (COALESCE(SUM(t.prompt_tokens), 0)
            + COALESCE(SUM(t.completion_tokens), 0))::float8 AS total_tokens,
           COALESCE(SUM(t.cost_usd_micros), 0)::float8 AS total_cost_usd_micros
      FROM execution_traces t WHERE t.execution_id = p.id) tt ON true`;

/**
 * `page` selects EXECUTION_COLUMNS (plus `extra`, read back as `p.<name>`)
 * and cuts the page; the totals are joined to its rows and the page is
 * ordered again by `order`, written on `p`.
 */
function withTotals(page: SQL, order: SQL | null, extra: SQL = sql``): SQL {
  return sql`
    SELECT ${PAGE_COLUMNS}${extra}, ${TOTAL_COLUMNS}
    FROM (${page}) p ${TOTALS_JOIN}
    ${order ? sql`ORDER BY ${order}` : sql``}`;
}

// By conversation, not by window: an execution without a window still belongs
// to a conversation that has a key. conversation_pipeline_state holds at most
// one row per conversation, so the join above never repeats an execution.
function executionConversationKeyIs(key: string): SQL {
  return sql`e.conversation_id IN (
    SELECT s.conversation_id FROM conversation_pipeline_state s
     WHERE s.conversation_key = ${key}
    UNION
    SELECT w.conversation_id FROM buffer_windows w
     WHERE w.conversation_key = ${key})`;
}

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
  t.id, t.step_type, t.step_name, t.input_json, t.output_json, t.duration_ms, t.created_at,
  t.step_index AS step, t.attempt_number AS attempt, t.content, t.model, t.prompt_tokens,
  t.completion_tokens, t.cost_usd_micros, t.is_error, t.step_at`;

// Duration in whole milliseconds, null while the attempt is open (GREATEST
// would turn a null into 0). float8: EXTRACT answers numeric, which
// node-postgres hands back as a string.
const ATTEMPT_COLUMNS = sql`
  a.attempt_number, a.started_at, a.ended_at, a.outcome, a.error_summary,
  CASE WHEN a.ended_at IS NULL THEN NULL
       ELSE GREATEST(0, floor(EXTRACT(EPOCH FROM (a.ended_at - a.started_at)) * 1000))::float8
  END AS duration_ms`;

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

export async function dashboardOverview(orgId: string | undefined, window: DashboardWindow) {
  const db = getDb();
  const buckets = windowBuckets(window);
  const from = buckets.from.toISOString();
  const orgAnd = orgId ? sql`AND organization_id = ${orgId}` : sql``;
  const [win, exe, dl, series] = await Promise.all([
    db.execute(
      sql`SELECT state, COUNT(*)::int AS count FROM buffer_windows WHERE true ${orgAnd} GROUP BY state`,
    ),
    db.execute(sql`
      SELECT status, COUNT(*)::int AS count FROM executions
      WHERE COALESCE(dispatched_at, created_at) >= ${from}::timestamptz ${orgAnd}
      GROUP BY status`),
    db.execute(
      sql`SELECT COUNT(*)::int AS count FROM executions WHERE status = 'dead_letter' ${orgAnd}`,
    ),
    db.execute(sql`
      SELECT floor(extract(epoch FROM COALESCE(dispatched_at, created_at)) / ${buckets.stepSeconds})::bigint AS bucket,
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status IN ('error','dead_letter'))::int AS errors
      FROM executions
      WHERE COALESCE(dispatched_at, created_at) >= ${from}::timestamptz ${orgAnd}
      GROUP BY 1`),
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
  const total = Object.values(executions).reduce((sum, n) => sum + n, 0);
  const errorCount = (executions["error"] ?? 0) + (executions["dead_letter"] ?? 0);
  const byBucket = new Map(
    (series.rows as Array<{ bucket: string; total: number; errors: number }>).map((r) => [
      Number(r.bucket),
      r,
    ]),
  );
  return toDashboardOverview({
    window,
    from,
    to: buckets.to.toISOString(),
    windows,
    open_windows: windows["open"] ?? 0,
    executions,
    total_executions: total,
    error_rate: total > 0 ? errorCount / total : 0,
    dead_letters: Number((dl.rows[0] as { count: number } | undefined)?.count ?? 0),
    series: buckets.starts.map((start) => {
      const row = byBucket.get(start.getTime() / 1000 / buckets.stepSeconds);
      return {
        bucket_start: start.toISOString(),
        total: row?.total ?? 0,
        errors: row?.errors ?? 0,
      };
    }),
  });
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
  if (f.conversation_key) conds.push(executionConversationKeyIs(f.conversation_key));
  if (f.date_from) conds.push(sql`COALESCE(e.dispatched_at, e.created_at) >= ${f.date_from}`);
  if (f.date_to) conds.push(sql`COALESCE(e.dispatched_at, e.created_at) <= ${f.date_to}`);
  const where = whereOf(conds);
  const totalR = await db.execute(sql`SELECT COUNT(*)::text AS total ${EXECUTION_FROM} ${where}`);
  const dataR = await db.execute(
    withTotals(
      sql`SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM} ${where}
          ORDER BY COALESCE(e.dispatched_at, e.created_at) DESC NULLS LAST, e.id DESC
          LIMIT ${perPage} OFFSET ${offset}`,
      sql`COALESCE(p.dispatched_at, p.created_at) DESC NULLS LAST, p.id DESC`,
    ),
  );
  return { data: (dataR.rows as Row[]).map(toExecutionSummary), total: totalOf(totalR.rows) };
}

export async function getExecution(orgId: string | undefined, id: string) {
  const db = getDb();
  const r = await db.execute(
    withTotals(
      sql`SELECT ${EXECUTION_COLUMNS}, e.result_payload, e.rejected_trace_count ${EXECUTION_FROM}
          WHERE e.id = ${id} ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``} LIMIT 1`,
      null,
      sql`, p.result_payload, p.rejected_trace_count`,
    ),
  );
  const row = r.rows[0] as Row | undefined;
  if (!row) return null;
  // The execution is in scope: what hangs from it is read by its id.
  const [ma, at] = await Promise.all([
    db.execute(sql`
      SELECT id, action_type, reason, actor_staff_id, buffer_window_id,
             request_payload_json, result_snapshot_json, created_at
      FROM staff_manual_actions WHERE execution_id = ${id} ORDER BY created_at ASC`),
    db.execute(sql`
      SELECT ${ATTEMPT_COLUMNS} FROM execution_attempts a
      WHERE a.execution_id = ${id} ORDER BY a.attempt_number ASC`),
  ]);
  return toExecutionDetail(row, ma.rows as Row[], at.rows as Row[]);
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
  if (f.conversation_key) conds.push(executionConversationKeyIs(f.conversation_key));
  const where = whereOf(conds);
  const totalR = await db.execute(sql`SELECT COUNT(*)::text AS total ${EXECUTION_FROM} ${where}`);
  // The dead-letter transition writes updated_at, not completed_at.
  const dataR = await db.execute(
    withTotals(
      sql`SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM} ${where}
          ORDER BY e.updated_at DESC, e.id DESC LIMIT ${perPage} OFFSET ${offset}`,
      sql`p.updated_at DESC, p.id DESC`,
    ),
  );
  return { data: (dataR.rows as Row[]).map(toExecutionSummary), total: totalOf(totalR.rows) };
}

export async function listConversationExecutions(
  orgId: string | undefined,
  conversationId: string,
) {
  const r = await getDb().execute(
    withTotals(
      sql`SELECT ${EXECUTION_COLUMNS} ${EXECUTION_FROM}
          WHERE e.conversation_id = ${conversationId}
            ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``}
          ORDER BY COALESCE(e.dispatched_at, e.created_at) DESC, e.id DESC LIMIT 50`,
      sql`COALESCE(p.dispatched_at, p.created_at) DESC, p.id DESC`,
    ),
  );
  return { data: (r.rows as Row[]).map(toExecutionSummary) };
}

export async function getTraces(orgId: string | undefined, executionId: string) {
  const r = await getDb().execute(sql`
    SELECT ${TRACE_COLUMNS}
    FROM execution_traces t INNER JOIN executions e ON e.id = t.execution_id
    WHERE t.execution_id = ${executionId}
      ${orgId ? sql`AND e.organization_id = ${orgId}` : sql``}
    ORDER BY t.attempt_number ASC, t.step_index ASC, t.created_at ASC, t.id ASC`);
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

export async function organizationHealth(orgId: string | undefined, window: DashboardWindow) {
  const buckets = windowBuckets(window);
  const from = buckets.from.toISOString();
  const r = await getDb().execute(sql`
    SELECT o.id AS organization_id, o.name AS organization_name,
           COUNT(e.id)::int AS total_count,
           COUNT(e.id) FILTER (WHERE e.status = 'error')::int AS error_count,
           COUNT(e.id) FILTER (WHERE e.status = 'dead_letter')::int AS dead_letter_count,
           (SELECT COUNT(*)::int FROM executions x
             WHERE x.organization_id = o.id AND x.status IN ('dispatching','processing')) AS in_flight_count,
           (SELECT COUNT(*)::int FROM buffer_windows w
             WHERE w.organization_id = o.id AND w.state = 'open') AS open_windows,
           (SELECT MAX(x.completed_at) FROM executions x
             WHERE x.organization_id = o.id) AS last_completed_at
    FROM organizations o
    LEFT JOIN executions e
           ON e.organization_id = o.id
          AND COALESCE(e.dispatched_at, e.created_at) >= ${from}::timestamptz
    ${orgId ? sql`WHERE o.id = ${orgId}` : sql``}
    GROUP BY o.id, o.name
    ORDER BY o.name ASC, o.id ASC`);
  return toOrganizationHealthList({
    window,
    from,
    to: buckets.to.toISOString(),
    data: (r.rows as Row[]).map((row) => ({
      ...row,
      last_completed_at: toIso(row["last_completed_at"]),
    })),
  });
}

/**
 * The last completion of any execution: the same definition as
 * `last_completed_at` of organizationHealth, without the organization filter.
 */
export async function lastCompletedAt(): Promise<string | null> {
  const r = await getDb().execute(
    sql`SELECT MAX(completed_at) AS last_completed_at FROM executions`,
  );
  return toIso((r.rows[0] as Row | undefined)?.["last_completed_at"]);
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

/**
 * The export of an audit trail is itself an audited action. Same shape as the
 * staff actions: actor_id stays NULL and the staff id goes in after_json.
 * The exported content is never stored, only the filters and the row count.
 */
export async function recordAuditExport(input: {
  organizationId: string;
  staffId: string;
  format: string;
  filters: AuditFilters;
  rowCount: number;
}): Promise<void> {
  await getDb().execute(sql`
    INSERT INTO audit_events
      (organization_id, entity_type, entity_id, action, actor_type, actor_id, after_json)
    VALUES (${input.organizationId}, 'audit_export', NULL, 'audit.exported', 'user', NULL,
            ${JSON.stringify({
              actor_staff_id: input.staffId,
              format: input.format,
              filters: input.filters,
              row_count: input.rowCount,
            })}::jsonb)`);
}
