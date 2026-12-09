/**
 * The alert evaluation, run by a repeated job (every minute by default).
 *
 * One evaluation, in this order:
 *
 *  1. The rules: the missing ones are created with the catalog's defaults,
 *     then all are read.
 *  2. Observe, outside any transaction: the reading of every enabled rule.
 *     A reading that could not be done (null) skips its rule this time.
 *  3. Decide and write, in one transaction that first takes an advisory
 *     transaction lock; when another worker holds it, nothing is written.
 *     For each rule and scope, `decideTransition` says what to write. A
 *     disabled rule resolves its open alerts (`rule_disabled`) and deletes
 *     its pending ones, without a notice.
 *  4. After the commit, one realtime event (staff channel) per alert opened
 *     or resolved.
 *  5. Retry the notices whose latest attempt failed (before the new ones, so
 *     a notice gets at most one attempt per evaluation).
 *  6. Send the new notices: one delivery row per channel of the rule.
 *
 * Every timestamp written or compared comes from `deps.now()` (one instant
 * per evaluation), never from the database clock. A failing send or publish
 * never stops the others; a database error propagates (the job fails).
 *
 * Logs carry ids, kinds, channels and error summaries only: never a token, a
 * secret, a URL or an organization's name.
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { publishStaffRealtime } from "@/modules/realtime/publish.js";
import { readHarnessHealth as readRealHarnessHealth } from "@/modules/staff-ops/harness-health.js";
import { logger } from "@/shared/logger.js";
import { uuidv7 } from "@/shared/uuid.js";

import { type Observation, observeRule } from "./conditions.js";
import {
  ALERT_DELIVERY_ERROR_MAX_LENGTH,
  ALERT_DELIVERY_MAX_ATTEMPTS,
  ALERT_DELIVERY_RETRY_WINDOW_MINUTES,
  ALERT_EVALUATION_ADVISORY_LOCK_KEY,
} from "./constants.js";
import { alertNotifiers } from "./notifiers/index.js";
import { type AlertNotice, type AlertNotifier, AlertSendError } from "./notifiers/types.js";
import {
  type AlertDbOrTx,
  type AlertDeliveryStatus,
  type AlertEventRow,
  type AlertMeasure,
  type AlertNoticeRow,
  type AlertRuleRow,
  deletePendingAlert,
  ensureDefaultAlertRules,
  getAlertNoticeRow,
  hasSentFired,
  insertAlertDelivery,
  insertAlertEvent,
  lastSentFiredAt,
  listActiveAlertsOfRule,
  listAlertDeliveriesToRetry,
  listAlertRules,
  openPendingAlert,
  resolveAlert,
  updatePendingAlert,
} from "./repository.js";
import { ALERT_RULE_CATALOG, type AlertRuleKind, confirmationsOf } from "./rules.js";
import { type CurrentAlert, decideTransition } from "./transitions.js";

export type AlertRealtimeEventType = "alert.opened" | "alert.resolved";

export interface AlertEvaluationDeps {
  now: () => Date;
  notifiers: AlertNotifier[];
  readHarnessHealth: () => Promise<{ status: "ok" | "degraded" | "down" }>;
  publish: (type: AlertRealtimeEventType, data: Record<string, unknown>) => Promise<void>;
}

/** An alert this evaluation opened or resolved. */
export interface AlertChange {
  alertId: string;
  ruleId: string;
  ruleKind: AlertRuleKind;
  organizationId: string | null;
  change: "opened" | "resolved";
  /** False for an alert resolved because its rule was disabled: no notice. */
  notify: boolean;
}

/** What one evaluation did; the tests and the log read it. */
export interface AlertEvaluationResult {
  /** Another worker held the lock: nothing was written. */
  skipped: boolean;
  /** Ids of the alerts opened. */
  opened: string[];
  /** Ids of the alerts resolved (condition cleared or rule disabled). */
  resolved: string[];
  /** Delivery rows written (retries and new notices). */
  deliveries: number;
  /** The alerts opened or resolved, with their rule kind. */
  changes: AlertChange[];
  /** Rule kinds whose condition could not be read this time. */
  skippedRules: AlertRuleKind[];
  /** Sends that failed this time. */
  failedSends: Array<{
    alertId: string;
    channel: string;
    kind: "fired" | "resolved";
    error: string;
  }>;
}

function defaultDeps(overrides: Partial<AlertEvaluationDeps>): AlertEvaluationDeps {
  return {
    now: overrides.now ?? (() => new Date()),
    notifiers: overrides.notifiers ?? alertNotifiers(),
    readHarnessHealth: overrides.readHarnessHealth ?? (() => readRealHarnessHealth()),
    publish: overrides.publish ?? publishStaffRealtime,
  };
}

/** The value and context written on an alert, from its observation. */
function measureOf(
  rule: AlertRuleRow,
  observation: Observation,
  breachCount: number,
): AlertMeasure {
  return {
    // For harness_down the value is the number of evaluations in a row.
    value: rule.kind === "harness_down" ? breachCount : observation.value,
    threshold: rule.threshold,
    windowMinutes: rule.window_minutes,
    totalExecutions: observation.totalExecutions ?? null,
    errorExecutions: observation.errorExecutions ?? null,
    stuckWindows: observation.stuckWindows ?? null,
  };
}

function currentOf(alert: AlertEventRow | undefined): CurrentAlert {
  if (!alert) return null;
  return alert.status === "pending"
    ? { status: "pending", breachCount: Number(alert.breach_count) }
    : { status: "open" };
}

/** Applies one rule's decisions inside the transaction. */
async function decideRule(
  tx: AlertDbOrTx,
  rule: AlertRuleRow,
  observations: Observation[] | null | undefined,
  now: Date,
  changes: AlertChange[],
): Promise<void> {
  const active = await listActiveAlertsOfRule(tx, rule.id);

  if (!rule.enabled) {
    for (const alert of active) {
      if (alert.status === "open") {
        await resolveAlert(tx, {
          id: alert.id,
          resolvedValue: null,
          resolution: "rule_disabled",
          at: now,
        });
        changes.push({
          alertId: alert.id,
          ruleId: rule.id,
          ruleKind: rule.kind,
          organizationId: alert.organization_id,
          change: "resolved",
          notify: false,
        });
      } else {
        await deletePendingAlert(tx, alert.id);
      }
    }
    return;
  }

  // Could not be read: the rule is left exactly as it is.
  if (observations === null || observations === undefined) return;

  const byScope = new Map<string, Observation>();
  for (const o of observations) byScope.set(o.scopeKey, o);
  const alertByScope = new Map<string, AlertEventRow>();
  for (const a of active) alertByScope.set(a.scope_key, a);
  const scopes = [...new Set([...byScope.keys(), ...alertByScope.keys()])].sort();

  const confirmations = confirmationsOf(rule);
  for (const scopeKey of scopes) {
    const observation = byScope.get(scopeKey) ?? null;
    const alert = alertByScope.get(scopeKey);
    const decision = decideTransition({ confirmations, current: currentOf(alert), observation });

    switch (decision.action) {
      case "pending": {
        if (!observation) break;
        const measure = measureOf(rule, observation, decision.breachCount);
        if (alert) {
          await updatePendingAlert(tx, {
            id: alert.id,
            breachCount: decision.breachCount,
            measure,
          });
        } else {
          await insertAlertEvent(tx, {
            ruleId: rule.id,
            scopeKey,
            organizationId: observation.organizationId,
            status: "pending",
            breachCount: decision.breachCount,
            measure,
            at: now,
          });
        }
        break;
      }
      case "open": {
        if (!observation) break;
        const measure = measureOf(rule, observation, decision.breachCount);
        let alertId: string;
        if (alert) {
          await openPendingAlert(tx, {
            id: alert.id,
            breachCount: decision.breachCount,
            measure,
            at: now,
          });
          alertId = alert.id;
        } else {
          alertId = await insertAlertEvent(tx, {
            ruleId: rule.id,
            scopeKey,
            organizationId: observation.organizationId,
            status: "open",
            breachCount: decision.breachCount,
            measure,
            at: now,
          });
        }
        changes.push({
          alertId,
          ruleId: rule.id,
          ruleKind: rule.kind,
          organizationId: observation.organizationId,
          change: "opened",
          notify: true,
        });
        break;
      }
      case "drop":
        if (alert) await deletePendingAlert(tx, alert.id);
        break;
      case "resolve":
        if (!alert) break;
        await resolveAlert(tx, {
          id: alert.id,
          resolvedValue: observation ? observation.value : null,
          resolution: "condition_cleared",
          at: now,
        });
        changes.push({
          alertId: alert.id,
          ruleId: rule.id,
          ruleKind: rule.kind,
          organizationId: alert.organization_id,
          change: "resolved",
          notify: true,
        });
        break;
      case "keep":
      case "none":
        break;
    }
  }
}

function noticeOf(row: AlertNoticeRow, kind: "fired" | "resolved"): AlertNotice {
  const catalog = ALERT_RULE_CATALOG[row.rule_kind];
  const at = kind === "fired" ? row.opened_at : row.resolved_at;
  return {
    kind,
    alertId: row.id,
    ruleKind: row.rule_kind,
    scope: catalog.scope,
    thresholdUnit: catalog.thresholdUnit,
    organization:
      row.organization_id === null
        ? null
        : { id: row.organization_id, name: row.organization_name ?? "" },
    value:
      kind === "fired"
        ? Number(row.value)
        : row.resolved_value === null
          ? null
          : Number(row.resolved_value),
    threshold: Number(row.threshold),
    windowMinutes: row.window_minutes === null ? null : Number(row.window_minutes),
    at: at ? new Date(at) : new Date(0),
  };
}

/**
 * The error stored in a delivery row for a failed send: the sender's short
 * code, cut to the column's limit. Also used by the test notice of the staff
 * routes, so both write the same thing.
 */
export function deliveryErrorSummary(err: unknown): string {
  const summary = err instanceof AlertSendError ? err.summary : "error";
  return summary.slice(0, ALERT_DELIVERY_ERROR_MAX_LENGTH);
}

function findNotifier(deps: AlertEvaluationDeps, channel: string): AlertNotifier | undefined {
  return deps.notifiers.find((n) => n.channel === channel);
}

interface SendContext {
  deps: AlertEvaluationDeps;
  now: Date;
  result: AlertEvaluationResult;
}

/** Sends one notice to one channel and writes the delivery row. */
async function attemptSend(
  ctx: SendContext,
  input: {
    row: AlertNoticeRow;
    kind: "fired" | "resolved";
    channel: string;
    attempt: number;
  },
): Promise<void> {
  const db = getDb();
  const deliveryId = uuidv7();
  const notifier = findNotifier(ctx.deps, input.channel);
  let status: AlertDeliveryStatus;
  let error: string | null = null;
  if (!notifier || !notifier.configured) {
    status = "not_configured";
  } else {
    try {
      await notifier.send(noticeOf(input.row, input.kind), { deliveryId });
      status = "sent";
    } catch (err) {
      status = "failed";
      error = deliveryErrorSummary(err);
      ctx.result.failedSends.push({
        alertId: input.row.id,
        channel: input.channel,
        kind: input.kind,
        error,
      });
      logger().warn(
        {
          alert_id: input.row.id,
          rule_kind: input.row.rule_kind,
          kind: input.kind,
          channel: input.channel,
          attempt: input.attempt,
          error,
        },
        "alerts: notice send failed",
      );
    }
  }
  await insertAlertDelivery(db, {
    id: deliveryId,
    ruleId: input.row.rule_id,
    alertEventId: input.row.id,
    kind: input.kind,
    channel: input.channel,
    attempt: input.attempt,
    status,
    error,
    at: ctx.now,
  });
  ctx.result.deliveries += 1;
}

/** Step 5: the notices whose latest attempt failed, tried once more. */
async function retryFailedNotices(ctx: SendContext): Promise<void> {
  const db = getDb();
  const rows = await listAlertDeliveriesToRetry(db, {
    now: ctx.now,
    maxAttempts: ALERT_DELIVERY_MAX_ATTEMPTS,
    retryWindowMinutes: ALERT_DELIVERY_RETRY_WINDOW_MINUTES,
  });
  for (const retry of rows) {
    const row = await getAlertNoticeRow(db, retry.alert_event_id);
    if (!row) continue;
    await attemptSend(ctx, {
      row,
      kind: retry.kind,
      channel: retry.channel,
      attempt: Number(retry.attempt) + 1,
    });
  }
}

/** Step 6: the notices of the alerts this evaluation opened or resolved. */
async function sendNewNotices(
  ctx: SendContext,
  changes: AlertChange[],
  rulesById: Map<string, AlertRuleRow>,
): Promise<void> {
  const db = getDb();
  for (const change of changes) {
    if (!change.notify) continue;
    const rule = rulesById.get(change.ruleId);
    if (!rule) continue;
    const row = await getAlertNoticeRow(db, change.alertId);
    if (!row) continue;
    const kind = change.change === "opened" ? "fired" : "resolved";

    for (const channel of rule.channels) {
      if (kind === "resolved") {
        // The resolution goes only where the firing was received.
        if (!(await hasSentFired(db, { alertId: row.id, channel }))) continue;
      }
      const notifier = findNotifier(ctx.deps, channel);
      if (kind === "fired" && notifier?.configured) {
        const last = await lastSentFiredAt(db, {
          ruleId: rule.id,
          scopeKey: row.scope_key,
          channel,
        });
        const minIntervalMs = Number(rule.min_interval_minutes) * 60_000;
        if (last !== null && ctx.now.getTime() - last.getTime() < minIntervalMs) {
          await insertAlertDelivery(db, {
            id: uuidv7(),
            ruleId: rule.id,
            alertEventId: row.id,
            kind,
            channel,
            attempt: 1,
            status: "suppressed",
            error: null,
            at: ctx.now,
          });
          ctx.result.deliveries += 1;
          continue;
        }
      }
      await attemptSend(ctx, { row, kind, channel, attempt: 1 });
    }
  }
}

/** Step 4: one staff realtime event per alert opened or resolved. */
async function publishChanges(deps: AlertEvaluationDeps, changes: AlertChange[]): Promise<void> {
  for (const change of changes) {
    const type: AlertRealtimeEventType =
      change.change === "opened" ? "alert.opened" : "alert.resolved";
    try {
      await deps.publish(type, {
        alert_id: change.alertId,
        rule_id: change.ruleId,
        rule_kind: change.ruleKind,
        scope: ALERT_RULE_CATALOG[change.ruleKind].scope,
        organization_id: change.organizationId,
      });
    } catch (err) {
      logger().warn(
        {
          type,
          alert_id: change.alertId,
          error: err instanceof Error ? err.name : "error",
        },
        "alerts: realtime publish failed",
      );
    }
  }
}

/**
 * Runs one evaluation. Every dependency may be replaced (the tests inject
 * the clock, the senders, the harness health and the publisher); the ones
 * left out are the real ones.
 */
export async function runAlertEvaluation(
  overrides: Partial<AlertEvaluationDeps> = {},
): Promise<AlertEvaluationResult> {
  const deps = defaultDeps(overrides);
  const now = deps.now();
  const result: AlertEvaluationResult = {
    skipped: false,
    opened: [],
    resolved: [],
    deliveries: 0,
    changes: [],
    skippedRules: [],
    failedSends: [],
  };

  // 1. The rules.
  await ensureDefaultAlertRules();
  const rules = await listAlertRules();
  const rulesById = new Map(rules.map((r) => [r.id, r]));

  // 2. Observe, outside any transaction.
  const observed = new Map<string, Observation[] | null>();
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const observations = await observeRule(rule, {
      now,
      readHarnessHealth: deps.readHarnessHealth,
    });
    observed.set(rule.id, observations);
    if (observations === null) {
      result.skippedRules.push(rule.kind);
      logger().warn({ rule_kind: rule.kind }, "alerts: rule skipped, condition could not be read");
    }
  }

  // 3. Decide and write, under the lock.
  const changes = await getDb().transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(${ALERT_EVALUATION_ADVISORY_LOCK_KEY.namespace}, ${ALERT_EVALUATION_ADVISORY_LOCK_KEY.workerId}) AS acquired`,
    );
    const acquired = (lockRes.rows[0] as { acquired: boolean } | undefined)?.acquired === true;
    if (!acquired) return null;

    const written: AlertChange[] = [];
    for (const rule of rules) {
      await decideRule(tx, rule, observed.get(rule.id), now, written);
    }
    return written;
  });

  if (changes === null) {
    result.skipped = true;
    return result;
  }

  result.changes = changes;
  result.opened = changes.filter((c) => c.change === "opened").map((c) => c.alertId);
  result.resolved = changes.filter((c) => c.change === "resolved").map((c) => c.alertId);

  // 4. Publish, after the commit.
  await publishChanges(deps, changes);

  const ctx: SendContext = { deps, now, result };
  // 5. Retry first: a notice gets at most one attempt per evaluation.
  await retryFailedNotices(ctx);
  // 6. The new notices.
  await sendNewNotices(ctx, changes, rulesById);

  return result;
}

/** The job handler: one evaluation with the real dependencies, and its log line. */
export async function handleAlertEvaluation(): Promise<void> {
  const log = logger();
  const result = await runAlertEvaluation();
  if (result.skipped) {
    log.debug("alerts: evaluation skipped, another worker holds the lock");
    return;
  }
  if (result.changes.length > 0) {
    log.info(
      {
        opened: result.changes
          .filter((c) => c.change === "opened")
          .map((c) => ({ alert_id: c.alertId, rule_kind: c.ruleKind })),
        resolved: result.changes
          .filter((c) => c.change === "resolved")
          .map((c) => ({ alert_id: c.alertId, rule_kind: c.ruleKind })),
        deliveries: result.deliveries,
      },
      "alerts: evaluation opened or resolved alerts",
    );
    return;
  }
  log.debug({ deliveries: result.deliveries }, "alerts: evaluation done, nothing changed");
}
