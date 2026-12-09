/**
 * Service — the staff alert routes: the alerts list, the rules, a rule edit
 * and a test notice.
 *
 * A rule edit and a test notice are recorded in `alert_rule_changes` (who,
 * when, why, and the rule's fields before and after), not in the audit
 * trail: the audit trail belongs to an organization, and a rule belongs to
 * the platform.
 *
 * Nothing here returns, stores or logs a channel's token, secret or URL: a
 * failed send is stored as the sender's short code.
 */

import { getDb } from "@/db/client.js";
import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { deliveryErrorSummary } from "./evaluator.js";
import { alertNotifiers } from "./notifiers/index.js";
import type { AlertNotice } from "./notifiers/types.js";
import {
  type AlertDeliveryStatus,
  type AlertRuleEditable,
  type AlertRuleRow,
  ensureDefaultAlertRules,
  getAlertRule,
  insertAlertDelivery,
  insertAlertRuleChange,
  latestAlertRuleChanges,
  listAlertRules,
  listAlertsPage,
  listDeliveriesOfAlerts,
  updateAlertRule,
} from "./repository.js";
import { ALERT_CHANNELS, ALERT_RULE_CATALOG } from "./rules.js";
import {
  type AlertListQuery,
  type AlertRuleUpdateBody,
  checkAlertRuleUpdate,
  type StaffAlert,
  type StaffAlertRuleEnvelope,
  type StaffAlertRuleList,
  type StaffAlertTestResult,
  toStaffAlert,
  toStaffAlertRule,
  toStaffAlertRuleEnvelope,
  toStaffAlertRuleList,
  toStaffAlertTestResult,
} from "./schemas.js";

type Row = Record<string, unknown>;

/** A page of open and resolved alerts, each with its deliveries (oldest first). */
export async function listAlerts(
  query: AlertListQuery,
  page: number,
  perPage: number,
): Promise<ReturnType<typeof paginated<StaffAlert>>> {
  const db = getDb();
  const { rows, total } = await listAlertsPage(
    db,
    { status: query.status, ruleKind: query.rule_kind, organizationId: query.organization_id },
    page,
    perPage,
  );
  const deliveries = await listDeliveriesOfAlerts(
    db,
    rows.map((row) => String(row["id"])),
  );
  const byAlert = new Map<string, Row[]>();
  for (const delivery of deliveries) {
    const alertId = String(delivery["alert_event_id"]);
    const list = byAlert.get(alertId) ?? [];
    list.push(delivery);
    byAlert.set(alertId, list);
  }
  const data = rows.map((row) => toStaffAlert(row, byAlert.get(String(row["id"])) ?? []));
  return paginated(data, page, perPage, total);
}

/**
 * Every rule (created with the catalog's defaults when missing) with its
 * latest change, and whether each channel is configured.
 */
export async function listRules(): Promise<StaffAlertRuleList> {
  await ensureDefaultAlertRules();
  const rules = await listAlertRules();
  const changes = await latestAlertRuleChanges(
    getDb(),
    rules.map((rule) => rule.id),
  );
  const channels = alertNotifiers().map((n) => ({ channel: n.channel, configured: n.configured }));
  return toStaffAlertRuleList(
    rules.map((rule) => toStaffAlertRule(rule as unknown as Row, rowOrNull(changes.get(rule.id)))),
    channels,
  );
}

function rowOrNull(value: object | undefined): Row | null {
  return value === undefined ? null : (value as Row);
}

function editableOf(rule: AlertRuleRow): AlertRuleEditable {
  return {
    enabled: rule.enabled,
    threshold: Number(rule.threshold),
    window_minutes: rule.window_minutes === null ? null : Number(rule.window_minutes),
    min_sample: rule.min_sample === null ? null : Number(rule.min_sample),
    channels: [...rule.channels],
    min_interval_minutes: Number(rule.min_interval_minutes),
  };
}

/**
 * Changes the editable fields of a rule. The rule and its row in
 * `alert_rule_changes` (`updated`, with the fields before and after) are
 * written in one transaction; nothing is written when the update does not
 * fit the rule's kind. 404 for an unknown rule.
 */
export async function updateRule(
  id: string,
  body: AlertRuleUpdateBody,
  actorStaffId: string,
): Promise<StaffAlertRuleEnvelope> {
  return getDb().transaction(async (tx) => {
    const rule = await getAlertRule(tx, id, { forUpdate: true });
    if (!rule) throw errors.notFound("AlertRule", id);
    checkAlertRuleUpdate(rule.kind, body);

    const before = editableOf(rule);
    const after: AlertRuleEditable = {
      enabled: body.enabled ?? before.enabled,
      threshold: body.threshold ?? before.threshold,
      window_minutes: body.window_minutes ?? before.window_minutes,
      min_sample: body.min_sample ?? before.min_sample,
      // Stored in the catalog's order of channels.
      channels:
        body.channels === undefined
          ? before.channels
          : ALERT_CHANNELS.filter((channel) => body.channels!.includes(channel)),
      min_interval_minutes: body.min_interval_minutes ?? before.min_interval_minutes,
    };

    const at = new Date();
    const updated = await updateAlertRule(tx, { id, fields: after, at });
    const change = await insertAlertRuleChange(tx, {
      ruleId: id,
      action: "updated",
      actorStaffId,
      reason: body.reason,
      before,
      after,
      at,
    });
    return toStaffAlertRuleEnvelope(
      toStaffAlertRule(updated as unknown as Row, change as unknown as Row),
    );
  });
}

/**
 * Sends a notice marked as a test to each channel of the rule, in the
 * catalog's order of channels. A channel without its configuration gets a
 * `not_configured` row and nothing is sent; a send that fails gets a
 * `failed` row with its short code. A failed send never fails the call.
 * The rows (`kind = 'test'`, no alert) and one `test_sent` change are
 * written together after the sends. 404 for an unknown rule.
 */
export async function sendTestNotice(
  id: string,
  reason: string,
  actorStaffId: string,
): Promise<StaffAlertTestResult> {
  const db = getDb();
  const rule = await getAlertRule(db, id);
  if (!rule) throw errors.notFound("AlertRule", id);

  const catalog = ALERT_RULE_CATALOG[rule.kind];
  const notifiers = alertNotifiers();
  const now = new Date();
  const notice: AlertNotice = {
    kind: "test",
    alertId: null,
    ruleKind: rule.kind,
    scope: catalog.scope,
    organization: null,
    value: null,
    threshold: Number(rule.threshold),
    thresholdUnit: catalog.thresholdUnit,
    windowMinutes: rule.window_minutes === null ? null : Number(rule.window_minutes),
    at: now,
  };

  const deliveries: Array<{
    id: string;
    kind: "test";
    channel: string;
    attempt: number;
    status: AlertDeliveryStatus;
    error: string | null;
    created_at: Date;
  }> = [];
  for (const channel of ALERT_CHANNELS.filter((c) => rule.channels.includes(c))) {
    const deliveryId = uuidv7();
    const notifier = notifiers.find((n) => n.channel === channel);
    let status: AlertDeliveryStatus;
    let error: string | null = null;
    if (!notifier || !notifier.configured) {
      status = "not_configured";
    } else {
      try {
        await notifier.send(notice, { deliveryId });
        status = "sent";
      } catch (err) {
        status = "failed";
        error = deliveryErrorSummary(err);
      }
    }
    deliveries.push({
      id: deliveryId,
      kind: "test",
      channel,
      attempt: 1,
      status,
      error,
      created_at: new Date(),
    });
  }

  await db.transaction(async (tx) => {
    for (const d of deliveries) {
      await insertAlertDelivery(tx, {
        id: d.id,
        ruleId: rule.id,
        alertEventId: null,
        kind: d.kind,
        channel: d.channel,
        attempt: d.attempt,
        status: d.status,
        error: d.error,
        actorStaffId,
        at: d.created_at,
      });
    }
    await insertAlertRuleChange(tx, {
      ruleId: rule.id,
      action: "test_sent",
      actorStaffId,
      reason,
      before: null,
      after: deliveries.map((d) => ({ channel: d.channel, status: d.status, error: d.error })),
      at: new Date(),
    });
  });

  return toStaffAlertTestResult(deliveries);
}
