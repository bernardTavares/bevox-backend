/**
 * Repository — alerts module (tables `alert_rules`, `alert_events`,
 * `alert_deliveries`, `alert_rule_changes`). Platform data, not scoped by
 * organization: only staff reads it. Parameterized SQL via getDb() (no
 * static @db import — flat-dist alias gate, R3).
 *
 * The rules are created by code, not by a data migration: one row per kind
 * of the catalog, with the catalog's defaults, inserted when missing.
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

import { ALERT_RULE_CATALOG, ALERT_RULE_KINDS, type AlertRuleKind } from "./rules.js";

export interface AlertRuleRow {
  id: string;
  kind: AlertRuleKind;
  enabled: boolean;
  threshold: number;
  window_minutes: number | null;
  min_sample: number | null;
  channels: string[];
  min_interval_minutes: number;
  created_at: Date;
  updated_at: Date;
}

const RULE_COLUMNS = sql`
  id, kind, enabled, threshold, window_minutes, min_sample, channels,
  min_interval_minutes, created_at, updated_at`;

/**
 * Inserts the rule of every kind that has none, with the catalog's defaults.
 * A rule that exists is left as it is (staff may have changed it). Safe to
 * run concurrently: the unique index on `kind` lets one insert win.
 */
export async function ensureDefaultAlertRules(): Promise<void> {
  const db = getDb();
  for (const kind of ALERT_RULE_KINDS) {
    const d = ALERT_RULE_CATALOG[kind].defaults;
    const channels = sql.join(
      d.channels.map((channel) => sql`${channel}`),
      sql`, `,
    );
    await db.execute(
      sql`INSERT INTO alert_rules
            (id, kind, enabled, threshold, window_minutes, min_sample, channels,
             min_interval_minutes)
          VALUES (${uuidv7()}, ${kind}, true, ${d.threshold}, ${d.windowMinutes}::int,
                  ${d.minSample}::int, ARRAY[${channels}]::text[], ${d.minIntervalMinutes})
          ON CONFLICT (kind) DO NOTHING`,
    );
  }
}

/** Every rule, in the catalog's order of kinds. */
export async function listAlertRules(): Promise<AlertRuleRow[]> {
  const kinds = sql.join(
    ALERT_RULE_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const res = await getDb().execute(
    sql`SELECT ${RULE_COLUMNS}
          FROM alert_rules
         ORDER BY array_position(ARRAY[${kinds}]::text[], kind)`,
  );
  return res.rows as unknown as AlertRuleRow[];
}

// ---------------------------------------------------------------------------
// Evaluation: alerts and deliveries
//
// Every timestamp is a parameter (the evaluation's clock), never `now()` of
// the database. The writes take a database or a transaction handle.
// ---------------------------------------------------------------------------

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type AlertDbOrTx = Db | Tx;

export type AlertEventStatus = "pending" | "open" | "resolved";
export type AlertResolution = "condition_cleared" | "rule_disabled";
export type AlertDeliveryKind = "fired" | "resolved" | "test";
export type AlertDeliveryStatus = "sent" | "failed" | "suppressed" | "not_configured";

export interface AlertEventRow {
  id: string;
  rule_id: string;
  scope_key: string;
  organization_id: string | null;
  status: AlertEventStatus;
  breach_count: number;
  value: number;
  threshold: number;
  window_minutes: number | null;
  total_executions: number | null;
  error_executions: number | null;
  stuck_windows: number | null;
  resolved_value: number | null;
  resolution: AlertResolution | null;
  first_seen_at: Date;
  opened_at: Date | null;
  resolved_at: Date | null;
  created_at: Date;
}

const EVENT_COLUMNS = sql`
  id, rule_id, scope_key, organization_id, status, breach_count, value, threshold,
  window_minutes, total_executions, error_executions, stuck_windows, resolved_value,
  resolution, first_seen_at, opened_at, resolved_at, created_at`;

/** The measured value of an alert and its context. */
export interface AlertMeasure {
  value: number;
  threshold: number;
  windowMinutes: number | null;
  totalExecutions: number | null;
  errorExecutions: number | null;
  stuckWindows: number | null;
}

function iso(at: Date): string {
  return at.toISOString();
}

/** The pending and open alerts of a rule (at most one per scope). */
export async function listActiveAlertsOfRule(
  db: AlertDbOrTx,
  ruleId: string,
): Promise<AlertEventRow[]> {
  const res = await db.execute(
    sql`SELECT ${EVENT_COLUMNS}
          FROM alert_events
         WHERE rule_id = ${ruleId}
           AND status IN ('pending','open')
         ORDER BY scope_key`,
  );
  return res.rows as unknown as AlertEventRow[];
}

/**
 * Inserts a pending or an open alert. `first_seen_at` and `created_at` are
 * `at`; an open alert also gets `opened_at = at`. Returns its id.
 */
export async function insertAlertEvent(
  db: AlertDbOrTx,
  input: {
    ruleId: string;
    scopeKey: string;
    organizationId: string | null;
    status: "pending" | "open";
    breachCount: number;
    measure: AlertMeasure;
    at: Date;
  },
): Promise<string> {
  const id = uuidv7();
  const m = input.measure;
  const openedAt = input.status === "open" ? iso(input.at) : null;
  await db.execute(
    sql`INSERT INTO alert_events
          (id, rule_id, scope_key, organization_id, status, breach_count, value, threshold,
           window_minutes, total_executions, error_executions, stuck_windows,
           first_seen_at, opened_at, created_at)
        VALUES (${id}, ${input.ruleId}, ${input.scopeKey}, ${input.organizationId}::uuid,
                ${input.status}, ${input.breachCount}, ${m.value}, ${m.threshold},
                ${m.windowMinutes}::int, ${m.totalExecutions}::int, ${m.errorExecutions}::int,
                ${m.stuckWindows}::int, ${iso(input.at)}::timestamptz,
                ${openedAt}::timestamptz, ${iso(input.at)}::timestamptz)`,
  );
  return id;
}

/** A pending alert seen breached once more: its count and its latest value. */
export async function updatePendingAlert(
  db: AlertDbOrTx,
  input: { id: string; breachCount: number; measure: AlertMeasure },
): Promise<void> {
  const m = input.measure;
  await db.execute(
    sql`UPDATE alert_events
           SET breach_count = ${input.breachCount},
               value = ${m.value},
               threshold = ${m.threshold},
               window_minutes = ${m.windowMinutes}::int,
               total_executions = ${m.totalExecutions}::int,
               error_executions = ${m.errorExecutions}::int,
               stuck_windows = ${m.stuckWindows}::int
         WHERE id = ${input.id}
           AND status = 'pending'`,
  );
}

/** Promotes a pending alert to open, with the value and the rule's settings of now. */
export async function openPendingAlert(
  db: AlertDbOrTx,
  input: { id: string; breachCount: number; measure: AlertMeasure; at: Date },
): Promise<void> {
  const m = input.measure;
  await db.execute(
    sql`UPDATE alert_events
           SET status = 'open',
               breach_count = ${input.breachCount},
               value = ${m.value},
               threshold = ${m.threshold},
               window_minutes = ${m.windowMinutes}::int,
               total_executions = ${m.totalExecutions}::int,
               error_executions = ${m.errorExecutions}::int,
               stuck_windows = ${m.stuckWindows}::int,
               opened_at = ${iso(input.at)}::timestamptz
         WHERE id = ${input.id}
           AND status = 'pending'`,
  );
}

/** Deletes a pending alert whose condition cleared before it opened. */
export async function deletePendingAlert(db: AlertDbOrTx, id: string): Promise<void> {
  await db.execute(sql`DELETE FROM alert_events WHERE id = ${id} AND status = 'pending'`);
}

/** Resolves an open alert. */
export async function resolveAlert(
  db: AlertDbOrTx,
  input: {
    id: string;
    resolvedValue: number | null;
    resolution: AlertResolution;
    at: Date;
  },
): Promise<void> {
  await db.execute(
    sql`UPDATE alert_events
           SET status = 'resolved',
               resolved_at = ${iso(input.at)}::timestamptz,
               resolved_value = ${input.resolvedValue}::double precision,
               resolution = ${input.resolution}
         WHERE id = ${input.id}
           AND status = 'open'`,
  );
}

/**
 * The time of the latest `sent` `fired` delivery for a rule, a scope and a
 * channel (any alert of that scope), or null. Drives the minimum interval.
 */
export async function lastSentFiredAt(
  db: AlertDbOrTx,
  input: { ruleId: string; scopeKey: string; channel: string },
): Promise<Date | null> {
  const res = await db.execute(
    sql`SELECT d.created_at
          FROM alert_deliveries d
          JOIN alert_events e ON e.id = d.alert_event_id
         WHERE d.rule_id = ${input.ruleId}
           AND e.scope_key = ${input.scopeKey}
           AND d.channel = ${input.channel}
           AND d.kind = 'fired'
           AND d.status = 'sent'
         ORDER BY d.created_at DESC
         LIMIT 1`,
  );
  const row = res.rows[0] as { created_at: Date } | undefined;
  return row ? new Date(row.created_at) : null;
}

/** Whether the channel received (`sent`) the `fired` notice of this alert. */
export async function hasSentFired(
  db: AlertDbOrTx,
  input: { alertId: string; channel: string },
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS found
          FROM alert_deliveries
         WHERE alert_event_id = ${input.alertId}
           AND channel = ${input.channel}
           AND kind = 'fired'
           AND status = 'sent'
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/** Writes one delivery row (one attempt to notify one channel). */
export async function insertAlertDelivery(
  db: AlertDbOrTx,
  input: {
    id: string;
    ruleId: string;
    alertEventId: string | null;
    kind: AlertDeliveryKind;
    channel: string;
    attempt: number;
    status: AlertDeliveryStatus;
    error: string | null;
    actorStaffId?: string | null;
    at: Date;
  },
): Promise<void> {
  await db.execute(
    sql`INSERT INTO alert_deliveries
          (id, rule_id, alert_event_id, kind, channel, attempt, status, error,
           actor_staff_id, created_at)
        VALUES (${input.id}, ${input.ruleId}, ${input.alertEventId}::uuid, ${input.kind},
                ${input.channel}, ${input.attempt}, ${input.status}, ${input.error}::text,
                ${input.actorStaffId ?? null}::text, ${iso(input.at)}::timestamptz)`,
  );
}

export interface AlertRetryRow {
  alert_event_id: string;
  rule_id: string;
  kind: "fired" | "resolved";
  channel: string;
  /** The latest attempt, which failed. */
  attempt: number;
}

/**
 * The notices of an alert to try again: the latest attempt for the alert,
 * kind and channel failed, fewer than `maxAttempts` were made, and the first
 * attempt is not older than the retry window. A `fired` notice of an alert
 * that is no longer open is not tried again. Test notices never are.
 */
export async function listAlertDeliveriesToRetry(
  db: AlertDbOrTx,
  input: { now: Date; maxAttempts: number; retryWindowMinutes: number },
): Promise<AlertRetryRow[]> {
  const from = iso(new Date(input.now.getTime() - input.retryWindowMinutes * 60_000));
  const res = await db.execute(
    sql`SELECT latest.alert_event_id, latest.rule_id, latest.kind, latest.channel, latest.attempt
          FROM (SELECT DISTINCT ON (d.alert_event_id, d.kind, d.channel)
                       d.alert_event_id, d.rule_id, d.kind, d.channel, d.attempt, d.status,
                       MIN(d.created_at) OVER (PARTITION BY d.alert_event_id, d.kind, d.channel)
                         AS first_attempt_at
                  FROM alert_deliveries d
                 WHERE d.kind IN ('fired','resolved')
                   AND d.alert_event_id IN (SELECT r.alert_event_id
                                              FROM alert_deliveries r
                                             WHERE r.created_at >= ${from}::timestamptz
                                               AND r.alert_event_id IS NOT NULL)
                 ORDER BY d.alert_event_id, d.kind, d.channel, d.attempt DESC, d.created_at DESC)
               AS latest
          JOIN alert_events e ON e.id = latest.alert_event_id
         WHERE latest.status = 'failed'
           AND latest.attempt < ${input.maxAttempts}
           AND latest.first_attempt_at >= ${from}::timestamptz
           AND (latest.kind = 'resolved' OR e.status = 'open')
         ORDER BY latest.first_attempt_at, latest.alert_event_id, latest.kind, latest.channel`,
  );
  return res.rows as unknown as AlertRetryRow[];
}

/** An alert with what its notice needs: the rule kind and the organization's name. */
export interface AlertNoticeRow {
  id: string;
  rule_id: string;
  rule_kind: AlertRuleKind;
  scope_key: string;
  organization_id: string | null;
  organization_name: string | null;
  status: AlertEventStatus;
  value: number;
  threshold: number;
  window_minutes: number | null;
  resolved_value: number | null;
  opened_at: Date | null;
  resolved_at: Date | null;
}

/** One alert for its notice, with the name of its organization; null when gone. */
export async function getAlertNoticeRow(
  db: AlertDbOrTx,
  alertId: string,
): Promise<AlertNoticeRow | null> {
  const res = await db.execute(
    sql`SELECT e.id, e.rule_id, r.kind AS rule_kind, e.scope_key, e.organization_id,
               o.name AS organization_name, e.status, e.value, e.threshold, e.window_minutes,
               e.resolved_value, e.opened_at, e.resolved_at
          FROM alert_events e
          JOIN alert_rules r ON r.id = e.rule_id
          LEFT JOIN organizations o ON o.id = e.organization_id
         WHERE e.id = ${alertId}`,
  );
  return (res.rows[0] as unknown as AlertNoticeRow | undefined) ?? null;
}

// ---------------------------------------------------------------------------
// Staff routes: the alerts page, the rules and their change log
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

export interface AlertListFilters {
  status?: "open" | "resolved" | undefined;
  ruleKind?: AlertRuleKind | undefined;
  organizationId?: string | undefined;
}

const ALERT_LIST_COLUMNS = sql`
  e.id, e.rule_id, r.kind AS rule_kind, e.organization_id, o.name AS organization_name,
  e.status, e.value, e.threshold, e.window_minutes, e.total_executions, e.error_executions,
  e.stuck_windows, e.opened_at, e.resolved_at, e.resolved_value, e.resolution`;

const ALERT_LIST_FROM = sql`
  FROM alert_events e
  JOIN alert_rules r ON r.id = e.rule_id
  LEFT JOIN organizations o ON o.id = e.organization_id`;

/**
 * One page of open and resolved alerts, newest opening first, and the
 * number of alerts the filters match. A pending alert is never listed.
 */
export async function listAlertsPage(
  db: AlertDbOrTx,
  filters: AlertListFilters,
  page: number,
  perPage: number,
): Promise<{ rows: Row[]; total: number }> {
  const conds = [
    filters.status ? sql`e.status = ${filters.status}` : sql`e.status IN ('open','resolved')`,
  ];
  if (filters.ruleKind) conds.push(sql`r.kind = ${filters.ruleKind}`);
  if (filters.organizationId) conds.push(sql`e.organization_id = ${filters.organizationId}`);
  const where = sql`WHERE ${sql.join(conds, sql` AND `)}`;
  const offset = (page - 1) * perPage;

  const totalRes = await db.execute(
    sql`SELECT COUNT(*)::text AS total ${ALERT_LIST_FROM} ${where}`,
  );
  const dataRes = await db.execute(
    sql`SELECT ${ALERT_LIST_COLUMNS} ${ALERT_LIST_FROM} ${where}
         ORDER BY e.opened_at DESC, e.id DESC
         LIMIT ${perPage} OFFSET ${offset}`,
  );
  const total = Number((totalRes.rows[0] as { total: string } | undefined)?.total ?? 0);
  return { rows: dataRes.rows as Row[], total };
}

/** The deliveries of these alerts, each alert's oldest first. */
export async function listDeliveriesOfAlerts(db: AlertDbOrTx, alertIds: string[]): Promise<Row[]> {
  if (alertIds.length === 0) return [];
  const ids = sql.join(
    alertIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const res = await db.execute(
    sql`SELECT id, alert_event_id, kind, channel, attempt, status, error, created_at
          FROM alert_deliveries
         WHERE alert_event_id IN (${ids})
         ORDER BY alert_event_id, created_at, id`,
  );
  return res.rows as Row[];
}

/** One rule, or null. `forUpdate` locks its row until the transaction ends. */
export async function getAlertRule(
  db: AlertDbOrTx,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<AlertRuleRow | null> {
  const lock = options.forUpdate ? sql`FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${RULE_COLUMNS} FROM alert_rules WHERE id = ${id} ${lock}`,
  );
  return (res.rows[0] as unknown as AlertRuleRow | undefined) ?? null;
}

/** What staff may change on a rule; also the shape stored in the change log. */
export interface AlertRuleEditable {
  enabled: boolean;
  threshold: number;
  window_minutes: number | null;
  min_sample: number | null;
  channels: string[];
  min_interval_minutes: number;
}

/** Writes the editable fields of a rule and its `updated_at`; returns the rule. */
export async function updateAlertRule(
  db: AlertDbOrTx,
  input: { id: string; fields: AlertRuleEditable; at: Date },
): Promise<AlertRuleRow> {
  const f = input.fields;
  const channels = sql.join(
    f.channels.map((channel) => sql`${channel}`),
    sql`, `,
  );
  const res = await db.execute(
    sql`UPDATE alert_rules
           SET enabled = ${f.enabled},
               threshold = ${f.threshold},
               window_minutes = ${f.window_minutes}::int,
               min_sample = ${f.min_sample}::int,
               channels = ARRAY[${channels}]::text[],
               min_interval_minutes = ${f.min_interval_minutes},
               updated_at = ${iso(input.at)}::timestamptz
         WHERE id = ${input.id}
     RETURNING ${RULE_COLUMNS}`,
  );
  return res.rows[0] as unknown as AlertRuleRow;
}

export interface AlertRuleChangeRow {
  id: string;
  rule_id: string;
  action: "updated" | "test_sent";
  actor_staff_id: string;
  reason: string;
  created_at: Date;
}

/** Writes one row of the change log (an edit or a test notice); returns it. */
export async function insertAlertRuleChange(
  db: AlertDbOrTx,
  input: {
    ruleId: string;
    action: "updated" | "test_sent";
    actorStaffId: string;
    reason: string;
    before: unknown;
    after: unknown;
    at: Date;
  },
): Promise<AlertRuleChangeRow> {
  const json = (value: unknown) => (value === null ? null : JSON.stringify(value));
  const res = await db.execute(
    sql`INSERT INTO alert_rule_changes
          (id, rule_id, action, actor_staff_id, reason, before_json, after_json, created_at)
        VALUES (${uuidv7()}, ${input.ruleId}, ${input.action}, ${input.actorStaffId},
                ${input.reason}, ${json(input.before)}::jsonb, ${json(input.after)}::jsonb,
                ${iso(input.at)}::timestamptz)
     RETURNING id, rule_id, action, actor_staff_id, reason, created_at`,
  );
  return res.rows[0] as unknown as AlertRuleChangeRow;
}

/** The latest change of each of these rules, by rule id (absent when none). */
export async function latestAlertRuleChanges(
  db: AlertDbOrTx,
  ruleIds: string[],
): Promise<Map<string, AlertRuleChangeRow>> {
  const byRule = new Map<string, AlertRuleChangeRow>();
  if (ruleIds.length === 0) return byRule;
  const ids = sql.join(
    ruleIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const res = await db.execute(
    sql`SELECT DISTINCT ON (rule_id) id, rule_id, action, actor_staff_id, reason, created_at
          FROM alert_rule_changes
         WHERE rule_id IN (${ids})
         ORDER BY rule_id, created_at DESC, id DESC`,
  );
  for (const row of res.rows as unknown as AlertRuleChangeRow[]) byRule.set(row.rule_id, row);
  return byRule;
}
