/**
 * Wire format of the staff alert routes, and their inputs.
 *
 * Every answer is built by one of the `to*` functions below, which end in a
 * parse: Zod drops the keys a schema does not declare, so a column added to
 * a table never reaches a client by accident, and a value of the wrong type
 * fails here instead of in the client. The scope and the unit of the
 * threshold come from the rule catalog (rules.ts), not from the tables.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.StaffAlert*). test/unit/openapi-staff-read-contract.test.ts
 * keeps the two in step.
 *
 * No format here carries a channel's token, secret or URL: those live only
 * in the environment.
 */
import { z } from "zod";

import { toIso } from "@/modules/staff-ops/read.schemas.js";
import { errors } from "@/shared/errors.js";

import {
  ALERT_CHANNELS,
  ALERT_RULE_CATALOG,
  ALERT_RULE_KINDS,
  type AlertRuleKind,
} from "./rules.js";

type Row = Record<string, unknown>;

/** The alert statuses staff sees: a pending alert never leaves the backend. */
export const LISTED_ALERT_STATUSES = ["open", "resolved"] as const;
export const ALERT_RESOLUTIONS = ["condition_cleared", "rule_disabled"] as const;
export const ALERT_DELIVERY_KINDS = ["fired", "resolved", "test"] as const;
export const ALERT_DELIVERY_STATUSES = ["sent", "failed", "suppressed", "not_configured"] as const;
export const ALERT_RULE_SCOPES = ["platform", "organization"] as const;
export const ALERT_THRESHOLD_UNITS = ["count", "percent", "evaluations", "minutes"] as const;
export const ALERT_RULE_CHANGE_ACTIONS = ["updated", "test_sent"] as const;

// Identifiers are uuid columns: the database guarantees the format.
const id = z.string();
// ISO 8601 in UTC, produced by toIso().
const isoDateTime = z.string();
const int = z.number().int();
const count = int.nonnegative();

/** A row that does not fit the declared format is a server fault, not invalid input. */
function build<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw errors.internal("alerts: unexpected row shape", result.error);
  }
  return result.data;
}

/** A double precision or integer column; null stays null. */
function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

// ----- Deliveries -----

export const StaffAlertDeliverySchema = z.object({
  id,
  kind: z.enum(ALERT_DELIVERY_KINDS),
  channel: z.enum(ALERT_CHANNELS),
  attempt: int.positive(),
  status: z.enum(ALERT_DELIVERY_STATUSES),
  // A short code (`HTTP 500`, `timeout`, `network`); never a URL or a credential.
  error: z.string().nullable(),
  created_at: isoDateTime,
});
export type StaffAlertDelivery = z.infer<typeof StaffAlertDeliverySchema>;

export function toStaffAlertDelivery(row: Row): StaffAlertDelivery {
  return build(StaffAlertDeliverySchema, {
    ...row,
    attempt: numberOrNull(row["attempt"]),
    created_at: toIso(row["created_at"]),
  });
}

// ----- Alerts -----

export const StaffAlertSchema = z.object({
  id,
  rule_id: id,
  rule_kind: z.enum(ALERT_RULE_KINDS),
  scope: z.enum(ALERT_RULE_SCOPES),
  // Null on a platform alert.
  organization_id: id.nullable(),
  organization_name: z.string().nullable(),
  status: z.enum(LISTED_ALERT_STATUSES),
  // The value measured when the alert opened, in the unit of the threshold.
  value: z.number(),
  // The rule's threshold and window when the alert opened.
  threshold: int,
  threshold_unit: z.enum(ALERT_THRESHOLD_UNITS),
  window_minutes: int.nullable(),
  // The context of the value, depending on the kind.
  total_executions: count.nullable(),
  error_executions: count.nullable(),
  stuck_windows: count.nullable(),
  opened_at: isoDateTime,
  resolved_at: isoDateTime.nullable(),
  // The value when the alert closed, if it was measured.
  resolved_value: z.number().nullable(),
  resolution: z.enum(ALERT_RESOLUTIONS).nullable(),
  // Oldest first.
  deliveries: z.array(StaffAlertDeliverySchema),
});
export type StaffAlert = z.infer<typeof StaffAlertSchema>;

/** One alert with its deliveries. `row.rule_kind` comes from the joined rule. */
export function toStaffAlert(row: Row, deliveries: Row[]): StaffAlert {
  const kind = row["rule_kind"] as AlertRuleKind;
  const catalog = ALERT_RULE_CATALOG[kind];
  return build(StaffAlertSchema, {
    ...row,
    scope: catalog?.scope,
    threshold_unit: catalog?.thresholdUnit,
    value: numberOrNull(row["value"]),
    threshold: numberOrNull(row["threshold"]),
    window_minutes: numberOrNull(row["window_minutes"]),
    total_executions: numberOrNull(row["total_executions"]),
    error_executions: numberOrNull(row["error_executions"]),
    stuck_windows: numberOrNull(row["stuck_windows"]),
    resolved_value: numberOrNull(row["resolved_value"]),
    opened_at: toIso(row["opened_at"]),
    resolved_at: toIso(row["resolved_at"]),
    deliveries: deliveries.map(toStaffAlertDelivery),
  });
}

// ----- Rules -----

export const StaffAlertRuleChangeSchema = z.object({
  action: z.enum(ALERT_RULE_CHANGE_ACTIONS),
  actor_staff_id: z.string(),
  reason: z.string(),
  created_at: isoDateTime,
});
export type StaffAlertRuleChange = z.infer<typeof StaffAlertRuleChangeSchema>;

export const StaffAlertRuleSchema = z.object({
  id,
  kind: z.enum(ALERT_RULE_KINDS),
  scope: z.enum(ALERT_RULE_SCOPES),
  enabled: z.boolean(),
  threshold: int,
  threshold_unit: z.enum(ALERT_THRESHOLD_UNITS),
  // Null when the kind has no counting window.
  window_minutes: int.nullable(),
  // Null on every kind but error_rate.
  min_sample: int.nullable(),
  channels: z.array(z.enum(ALERT_CHANNELS)),
  min_interval_minutes: int,
  updated_at: isoDateTime,
  // The latest edit or test notice; null when the rule never changed.
  last_change: StaffAlertRuleChangeSchema.nullable(),
});
export type StaffAlertRule = z.infer<typeof StaffAlertRuleSchema>;

/** One rule with its latest change (a row of `alert_rule_changes`, or null). */
export function toStaffAlertRule(row: Row, lastChange: Row | null): StaffAlertRule {
  const kind = row["kind"] as AlertRuleKind;
  const catalog = ALERT_RULE_CATALOG[kind];
  return build(StaffAlertRuleSchema, {
    ...row,
    scope: catalog?.scope,
    threshold_unit: catalog?.thresholdUnit,
    threshold: numberOrNull(row["threshold"]),
    window_minutes: numberOrNull(row["window_minutes"]),
    min_sample: numberOrNull(row["min_sample"]),
    min_interval_minutes: numberOrNull(row["min_interval_minutes"]),
    updated_at: toIso(row["updated_at"]),
    last_change:
      lastChange === null
        ? null
        : {
            action: lastChange["action"],
            actor_staff_id: lastChange["actor_staff_id"],
            reason: lastChange["reason"],
            created_at: toIso(lastChange["created_at"]),
          },
  });
}

export const StaffAlertChannelSchema = z.object({
  channel: z.enum(ALERT_CHANNELS),
  // Whether the environment holds the channel's configuration.
  configured: z.boolean(),
});
export type StaffAlertChannel = z.infer<typeof StaffAlertChannelSchema>;

export const StaffAlertRuleListSchema = z.object({
  // In the catalog's order of kinds.
  rules: z.array(StaffAlertRuleSchema),
  // Telegram, then webhook.
  channels: z.array(StaffAlertChannelSchema),
});
export type StaffAlertRuleList = z.infer<typeof StaffAlertRuleListSchema>;

export function toStaffAlertRuleList(
  rules: StaffAlertRule[],
  channels: Array<{ channel: string; configured: boolean }>,
): StaffAlertRuleList {
  return build(StaffAlertRuleListSchema, {
    rules,
    channels: channels.map((c) => ({ channel: c.channel, configured: c.configured })),
  });
}

export const StaffAlertRuleEnvelopeSchema = z.object({ rule: StaffAlertRuleSchema });
export type StaffAlertRuleEnvelope = z.infer<typeof StaffAlertRuleEnvelopeSchema>;

export function toStaffAlertRuleEnvelope(rule: StaffAlertRule): StaffAlertRuleEnvelope {
  return build(StaffAlertRuleEnvelopeSchema, { rule });
}

export const StaffAlertTestResultSchema = z.object({
  // One per channel of the rule, in the catalog's order of channels.
  deliveries: z.array(StaffAlertDeliverySchema),
});
export type StaffAlertTestResult = z.infer<typeof StaffAlertTestResultSchema>;

export function toStaffAlertTestResult(deliveries: Row[]): StaffAlertTestResult {
  return build(StaffAlertTestResultSchema, {
    deliveries: deliveries.map(toStaffAlertDelivery),
  });
}

// ----- Inputs -----

/** Filters of GET /alerts; `page` and `per_page` go through paginationSchema. */
export const alertListQuerySchema = z.object({
  status: z.enum(LISTED_ALERT_STATUSES).optional(),
  rule_kind: z.enum(ALERT_RULE_KINDS).optional(),
  organization_id: z.string().uuid().optional(),
});
export type AlertListQuery = z.infer<typeof alertListQuerySchema>;

/** The fields of a rule that staff may change. */
export const EDITABLE_ALERT_RULE_FIELDS = [
  "enabled",
  "threshold",
  "window_minutes",
  "min_sample",
  "channels",
  "min_interval_minutes",
] as const;

export const ALERT_THRESHOLD_MAX = 10_000;
/** A lower ceiling of the threshold for the units that need one. */
export const ALERT_THRESHOLD_MAX_BY_UNIT: Partial<
  Record<(typeof ALERT_THRESHOLD_UNITS)[number], number>
> = {
  percent: 100,
  evaluations: 10,
};

/**
 * The body of PATCH /alert-rules/{id}: the reason (trimmed, like the staff
 * actions) and at least one editable field. The limits that depend on the
 * rule's kind are checked by checkAlertRuleUpdate, which needs the rule.
 */
export const alertRuleUpdateBodySchema = z
  .object({
    reason: z.string().trim().min(1),
    enabled: z.boolean().optional(),
    threshold: int.min(1).max(ALERT_THRESHOLD_MAX).optional(),
    window_minutes: int.min(1).max(1_440).optional(),
    min_sample: int.min(1).max(10_000).optional(),
    // An empty list is allowed: the alert shows in the console only.
    channels: z
      .array(z.enum(ALERT_CHANNELS))
      .refine((list) => new Set(list).size === list.length, {
        message: "channels must not repeat",
      })
      .optional(),
    min_interval_minutes: int.min(0).max(1_440).optional(),
  })
  .strict()
  .refine((body) => EDITABLE_ALERT_RULE_FIELDS.some((field) => body[field] !== undefined), {
    message: `at least one of ${EDITABLE_ALERT_RULE_FIELDS.join(", ")} is required`,
  });
export type AlertRuleUpdateBody = z.infer<typeof alertRuleUpdateBodySchema>;

/**
 * The limits of an update that depend on the rule's kind: the ceiling of the
 * threshold by unit, and the fields the kind does not use (a window on a
 * kind without one, a minimum sample on any kind but error_rate). Throws an
 * INVALID_INPUT AppError; returns nothing when the update fits.
 */
export function checkAlertRuleUpdate(kind: AlertRuleKind, body: AlertRuleUpdateBody): void {
  const catalog = ALERT_RULE_CATALOG[kind];
  const max = ALERT_THRESHOLD_MAX_BY_UNIT[catalog.thresholdUnit];
  if (body.threshold !== undefined && max !== undefined && body.threshold > max) {
    throw errors.invalidInput(`threshold of ${kind} is at most ${max}`, {
      field: "threshold",
      max,
      unit: catalog.thresholdUnit,
    });
  }
  if (body.window_minutes !== undefined && catalog.defaults.windowMinutes === null) {
    throw errors.invalidInput(`${kind} has no window`, { field: "window_minutes" });
  }
  if (body.min_sample !== undefined && catalog.defaults.minSample === null) {
    throw errors.invalidInput(`${kind} has no minimum sample`, { field: "min_sample" });
  }
}
