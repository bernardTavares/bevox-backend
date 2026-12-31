/**
 * Schema of the platform alerts. UUIDv7 PKs (ADR-001); the organization of an
 * alert, when it has one, is `organization_id` (ADR-021).
 *
 *  - `alert_rules`: one row per rule kind (see `src/modules/alerts/rules.ts`
 *    for the kinds, their scope and the unit of the threshold) with what
 *    staff may change: enabled, threshold, window, minimum sample, channels
 *    and the minimum interval between notifications.
 *  - `alert_events`: the alerts. A rule that needs more than one true
 *    evaluation in a row first writes a `pending` row, which turns `open`
 *    once confirmed; a closed alert is `resolved`. At most one pending or
 *    open alert per rule and scope (`platform` or `org:<uuid>`). The row
 *    keeps the measured value and the rule's settings at the time it opened.
 *  - `alert_deliveries`: one row per attempt to notify a channel (fired,
 *    resolved or test), with its outcome and a short error code.
 *  - `alert_rule_changes`: the log of rule edits and test notifications: who,
 *    when, why, and the rule's fields before and after.
 *
 * None of these tables holds customer text or a secret: values are numbers,
 * codes and identifiers, and the channels' credentials live only in the
 * environment.
 */

import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, updatedAt, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const alertRules = pgTable(
  "alert_rules",
  {
    id: uuidv7PrimaryKey(),
    // dead_letter_spike | error_rate | harness_down | stuck_window | human_queue_age
    kind: text("kind").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    // The unit depends on the kind: count, percent, evaluations or minutes.
    threshold: integer("threshold").notNull(),
    // Null when the kind has no counting window.
    windowMinutes: integer("window_minutes"),
    // The minimum number of executions; error_rate only.
    minSample: integer("min_sample"),
    // A subset of telegram, webhook.
    channels: text("channels")
      .array()
      .notNull()
      .default(sql`ARRAY['telegram','webhook']::text[]`),
    minIntervalMinutes: integer("min_interval_minutes").notNull().default(15),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    kindCk: check(
      "alert_rules_kind_check",
      sql`${t.kind} IN ('dead_letter_spike','error_rate','harness_down','stuck_window','human_queue_age')`,
    ),
    kindUniq: uniqueIndex("alert_rules_kind_uniq").on(t.kind),
  }),
);

export const alertEvents = pgTable(
  "alert_events",
  {
    id: uuidv7PrimaryKey(),
    ruleId: uuidFk("rule_id")
      .notNull()
      .references(() => alertRules.id),
    // `platform` or `org:<uuid>`.
    scopeKey: text("scope_key").notNull(),
    organizationId: organizationIdFk().references(() => organizations.id, {
      onDelete: "cascade",
    }),
    // pending | open | resolved
    status: text("status").notNull(),
    // True evaluations in a row while pending.
    breachCount: integer("breach_count").notNull(),
    // The measured value and the rule's settings when the alert opened.
    value: doublePrecision("value").notNull(),
    threshold: integer("threshold").notNull(),
    windowMinutes: integer("window_minutes"),
    // The context of the value, depending on the kind.
    totalExecutions: integer("total_executions"),
    errorExecutions: integer("error_executions"),
    stuckWindows: integer("stuck_windows"),
    // The value when the alert closed, if it was measured.
    resolvedValue: doublePrecision("resolved_value"),
    // condition_cleared | rule_disabled
    resolution: text("resolution"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: "date" }).notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (t) => ({
    statusCk: check("alert_events_status_check", sql`${t.status} IN ('pending','open','resolved')`),
    activeUniq: uniqueIndex("alert_events_active_uniq")
      .on(t.ruleId, t.scopeKey)
      .where(sql`status IN ('pending','open')`),
    statusOpenedIdx: index("alert_events_status_opened_idx").on(t.status, t.openedAt),
    ruleIdx: index("alert_events_rule_idx").on(t.ruleId),
    orgIdx: index("alert_events_organization_idx").on(t.organizationId),
  }),
);

export const alertDeliveries = pgTable(
  "alert_deliveries",
  {
    id: uuidv7PrimaryKey(),
    ruleId: uuidFk("rule_id")
      .notNull()
      .references(() => alertRules.id),
    // Null for a test notification.
    alertEventId: uuidFk("alert_event_id").references(() => alertEvents.id, {
      onDelete: "cascade",
    }),
    // fired | resolved | test
    kind: text("kind").notNull(),
    // telegram | webhook
    channel: text("channel").notNull(),
    // From 1, per notification and channel.
    attempt: integer("attempt").notNull(),
    // sent | failed | suppressed | not_configured
    status: text("status").notNull(),
    // A short code (`HTTP 500`, `timeout`, `network`), at most 200 characters.
    // Never a URL or a credential.
    error: text("error"),
    // Set on a test notification only.
    actorStaffId: text("actor_staff_id"),
    createdAt: createdAt(),
  },
  (t) => ({
    kindCk: check("alert_deliveries_kind_check", sql`${t.kind} IN ('fired','resolved','test')`),
    channelCk: check("alert_deliveries_channel_check", sql`${t.channel} IN ('telegram','webhook')`),
    statusCk: check(
      "alert_deliveries_status_check",
      sql`${t.status} IN ('sent','failed','suppressed','not_configured')`,
    ),
    eventIdx: index("alert_deliveries_event_created_idx").on(t.alertEventId, t.createdAt),
    ruleIdx: index("alert_deliveries_rule_created_idx").on(t.ruleId, t.createdAt),
  }),
);

export const alertRuleChanges = pgTable(
  "alert_rule_changes",
  {
    id: uuidv7PrimaryKey(),
    ruleId: uuidFk("rule_id")
      .notNull()
      .references(() => alertRules.id),
    // updated | test_sent
    action: text("action").notNull(),
    actorStaffId: text("actor_staff_id").notNull(),
    reason: text("reason").notNull(),
    // The rule's fields; never a secret.
    beforeJson: jsonb("before_json"),
    afterJson: jsonb("after_json"),
    createdAt: createdAt(),
  },
  (t) => ({
    actionCk: check("alert_rule_changes_action_check", sql`${t.action} IN ('updated','test_sent')`),
    ruleIdx: index("alert_rule_changes_rule_created_idx").on(t.ruleId, t.createdAt),
  }),
);

export type AlertRule = typeof alertRules.$inferSelect;
export type NewAlertRule = typeof alertRules.$inferInsert;
export type AlertEvent = typeof alertEvents.$inferSelect;
export type NewAlertEvent = typeof alertEvents.$inferInsert;
export type AlertDelivery = typeof alertDeliveries.$inferSelect;
export type NewAlertDelivery = typeof alertDeliveries.$inferInsert;
export type AlertRuleChange = typeof alertRuleChanges.$inferSelect;
export type NewAlertRuleChange = typeof alertRuleChanges.$inferInsert;
