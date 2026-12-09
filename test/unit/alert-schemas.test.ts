import { describe, expect, it } from "vitest";

import {
  alertListQuerySchema,
  alertRuleUpdateBodySchema,
  checkAlertRuleUpdate,
  toStaffAlert,
  toStaffAlertDelivery,
  toStaffAlertRule,
} from "@/modules/alerts/schemas.js";
import type { AlertRuleKind } from "@/modules/alerts/rules.js";
import { AppError } from "@/shared/errors.js";

const RULE = "0193e45a-c5e4-7000-b000-0000000000a1";
const ALERT = "0193e45a-c5e4-7000-b000-0000000000e1";
const DELIVERY = "0193e45a-c5e4-7000-b000-0000000000d1";
const ORG = "0193e45a-c5e4-7000-b000-000000000a01";

const ALERT_KEYS = [
  "deliveries",
  "error_executions",
  "id",
  "opened_at",
  "organization_id",
  "organization_name",
  "resolution",
  "resolved_at",
  "resolved_value",
  "rule_id",
  "rule_kind",
  "scope",
  "status",
  "stuck_windows",
  "threshold",
  "threshold_unit",
  "total_executions",
  "value",
  "window_minutes",
];
const DELIVERY_KEYS = ["attempt", "channel", "created_at", "error", "id", "kind", "status"];
const RULE_KEYS = [
  "channels",
  "enabled",
  "id",
  "kind",
  "last_change",
  "min_interval_minutes",
  "min_sample",
  "scope",
  "threshold",
  "threshold_unit",
  "updated_at",
  "window_minutes",
];

const deliveryRow = {
  id: DELIVERY,
  alert_event_id: ALERT,
  rule_id: RULE,
  kind: "fired",
  channel: "telegram",
  attempt: 1,
  status: "failed",
  error: "HTTP 500",
  actor_staff_id: null,
  created_at: new Date("2026-12-09T16:21:00.000Z"),
};

const platformAlertRow = {
  id: ALERT,
  rule_id: RULE,
  rule_kind: "dead_letter_spike",
  scope_key: "platform",
  organization_id: null,
  organization_name: null,
  status: "open",
  breach_count: 1,
  value: 7,
  threshold: 5,
  window_minutes: 10,
  total_executions: null,
  error_executions: null,
  stuck_windows: null,
  opened_at: new Date("2026-12-09T16:21:00.000Z"),
  resolved_at: null,
  resolved_value: null,
  resolution: null,
  first_seen_at: new Date("2026-12-09T16:21:00.000Z"),
  created_at: new Date("2026-12-09T16:21:00.000Z"),
};

const organizationAlertRow = {
  ...platformAlertRow,
  rule_kind: "error_rate",
  scope_key: `org:${ORG}`,
  organization_id: ORG,
  organization_name: "Example Organization",
  status: "resolved",
  value: 20,
  threshold: 8,
  window_minutes: 60,
  total_executions: 20,
  error_executions: 4,
  resolved_at: new Date("2026-12-09T17:00:00.000Z"),
  resolved_value: 2.5,
  resolution: "condition_cleared",
};

const ruleRow = {
  id: RULE,
  kind: "error_rate",
  enabled: true,
  threshold: 8,
  window_minutes: 60,
  min_sample: 10,
  channels: ["telegram", "webhook"],
  min_interval_minutes: 15,
  created_at: new Date("2026-12-09T10:00:00.000Z"),
  updated_at: new Date("2026-12-09T11:00:00.000Z"),
};

describe("alert wire formats", () => {
  it("builds a delivery with only the declared keys", () => {
    const delivery = toStaffAlertDelivery({ ...deliveryRow, url: "https://example.com/x" });
    expect(Object.keys(delivery).sort()).toEqual(DELIVERY_KEYS);
    expect(delivery).toEqual({
      id: DELIVERY,
      kind: "fired",
      channel: "telegram",
      attempt: 1,
      status: "failed",
      error: "HTTP 500",
      created_at: "2026-12-09T16:21:00.000Z",
    });
  });

  it("builds a platform alert: no organization, scope and unit from the catalog", () => {
    const alert = toStaffAlert({ ...platformAlertRow, extra_column: "dropped" }, [deliveryRow]);
    expect(Object.keys(alert).sort()).toEqual(ALERT_KEYS);
    expect(alert.scope).toBe("platform");
    expect(alert.organization_id).toBeNull();
    expect(alert.organization_name).toBeNull();
    expect(alert.threshold_unit).toBe("count");
    expect(alert.opened_at).toBe("2026-12-09T16:21:00.000Z");
    expect(alert.resolved_at).toBeNull();
    expect(alert.deliveries).toHaveLength(1);
    expect(Object.keys(alert.deliveries[0]!).sort()).toEqual(DELIVERY_KEYS);
  });

  it("builds an organization alert with its id and name", () => {
    const alert = toStaffAlert(organizationAlertRow, []);
    expect(alert.scope).toBe("organization");
    expect(alert.organization_id).toBe(ORG);
    expect(alert.organization_name).toBe("Example Organization");
    expect(alert.threshold_unit).toBe("percent");
    expect(alert.status).toBe("resolved");
    expect(alert.resolution).toBe("condition_cleared");
    expect(alert.resolved_value).toBe(2.5);
    expect(alert.resolved_at).toBe("2026-12-09T17:00:00.000Z");
    expect(alert.deliveries).toEqual([]);
  });

  it("builds a rule with only the declared keys, and its last change", () => {
    const never = toStaffAlertRule({ ...ruleRow, secret: "dropped" }, null);
    expect(Object.keys(never).sort()).toEqual(RULE_KEYS);
    expect(never.scope).toBe("organization");
    expect(never.threshold_unit).toBe("percent");
    expect(never.updated_at).toBe("2026-12-09T11:00:00.000Z");
    expect(never.last_change).toBeNull();

    const changed = toStaffAlertRule(ruleRow, {
      id: "0193e45a-c5e4-7000-b000-0000000000c1",
      rule_id: RULE,
      action: "updated",
      actor_staff_id: "0193e45a-c5e4-7000-b000-0000000000f1",
      reason: "too noisy",
      before_json: { threshold: 8 },
      after_json: { threshold: 12 },
      created_at: new Date("2026-12-09T12:00:00.000Z"),
    });
    expect(changed.last_change).toEqual({
      action: "updated",
      actor_staff_id: "0193e45a-c5e4-7000-b000-0000000000f1",
      reason: "too noisy",
      created_at: "2026-12-09T12:00:00.000Z",
    });
  });

  it("refuses a row that does not fit the format as a server fault", () => {
    expect(() => toStaffAlertDelivery({ ...deliveryRow, status: "lost" })).toThrow(AppError);
    try {
      toStaffAlertDelivery({ ...deliveryRow, status: "lost" });
    } catch (err) {
      expect((err as AppError).code).toBe("INTERNAL");
    }
  });
});

describe("alert list query", () => {
  it("accepts the filters and nothing outside their values", () => {
    expect(alertListQuerySchema.parse({})).toEqual({});
    expect(
      alertListQuerySchema.parse({ status: "open", rule_kind: "error_rate", organization_id: ORG }),
    ).toEqual({ status: "open", rule_kind: "error_rate", organization_id: ORG });
    expect(alertListQuerySchema.safeParse({ status: "pending" }).success).toBe(false);
    expect(alertListQuerySchema.safeParse({ rule_kind: "cpu" }).success).toBe(false);
    expect(alertListQuerySchema.safeParse({ organization_id: "not-a-uuid" }).success).toBe(false);
  });
});

describe("rule update body", () => {
  const ok = (body: unknown) => alertRuleUpdateBodySchema.safeParse(body).success;

  it("accepts a reason with at least one field, and trims the reason", () => {
    expect(alertRuleUpdateBodySchema.parse({ reason: "  quieter  ", threshold: 12 })).toEqual({
      reason: "quieter",
      threshold: 12,
    });
    expect(ok({ reason: "off", enabled: false })).toBe(true);
    expect(ok({ reason: "console only", channels: [] })).toBe(true);
    expect(ok({ reason: "both", channels: ["webhook", "telegram"] })).toBe(true);
    expect(ok({ reason: "now", min_interval_minutes: 0 })).toBe(true);
  });

  it("refuses an unknown key", () => {
    expect(ok({ reason: "x", threshold: 3, kind: "error_rate" })).toBe(false);
    expect(ok({ reason: "x", threshold: 3, webhook_secret: "test-secret" })).toBe(false);
  });

  it("refuses a missing, empty or blank reason", () => {
    expect(ok({ threshold: 3 })).toBe(false);
    expect(ok({ reason: "", threshold: 3 })).toBe(false);
    expect(ok({ reason: "   ", threshold: 3 })).toBe(false);
  });

  it("refuses a body with only the reason", () => {
    expect(ok({ reason: "nothing to change" })).toBe(false);
  });

  it("refuses each field out of its range or of the wrong type", () => {
    for (const [field, values] of [
      ["threshold", [0, -1, 10_001, 1.5, "5"]],
      ["window_minutes", [0, 1_441, 2.5]],
      ["min_sample", [0, 10_001]],
      ["min_interval_minutes", [-1, 1_441]],
      ["enabled", ["true", 1]],
    ] as const) {
      for (const value of values) {
        expect(ok({ reason: "x", [field]: value }), `${field}=${String(value)}`).toBe(false);
      }
    }
    expect(ok({ reason: "x", threshold: 10_000 })).toBe(true);
    expect(ok({ reason: "x", window_minutes: 1_440 })).toBe(true);
    expect(ok({ reason: "x", min_sample: 10_000 })).toBe(true);
    expect(ok({ reason: "x", min_interval_minutes: 1_440 })).toBe(true);
  });

  it("refuses a repeated or unknown channel", () => {
    expect(ok({ reason: "x", channels: ["telegram", "telegram"] })).toBe(false);
    expect(ok({ reason: "x", channels: ["email"] })).toBe(false);
    expect(ok({ reason: "x", channels: "telegram" })).toBe(false);
  });
});

describe("rule update limits of each kind", () => {
  function refusal(kind: AlertRuleKind, body: Record<string, unknown>): string | null {
    const parsed = alertRuleUpdateBodySchema.parse({ reason: "x", ...body });
    try {
      checkAlertRuleUpdate(kind, parsed);
      return null;
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      return (err as AppError).code;
    }
  }

  it("caps the threshold by the unit of the kind", () => {
    // count
    expect(refusal("dead_letter_spike", { threshold: 10_000 })).toBeNull();
    // percent
    expect(refusal("error_rate", { threshold: 100 })).toBeNull();
    expect(refusal("error_rate", { threshold: 101 })).toBe("INVALID_INPUT");
    // evaluations
    expect(refusal("harness_down", { threshold: 10 })).toBeNull();
    expect(refusal("harness_down", { threshold: 11 })).toBe("INVALID_INPUT");
    // minutes
    expect(refusal("stuck_window", { threshold: 10_000 })).toBeNull();
  });

  it("refuses a window on a kind without one", () => {
    expect(refusal("dead_letter_spike", { window_minutes: 30 })).toBeNull();
    expect(refusal("error_rate", { window_minutes: 30 })).toBeNull();
    expect(refusal("harness_down", { window_minutes: 30 })).toBe("INVALID_INPUT");
    expect(refusal("stuck_window", { window_minutes: 30 })).toBe("INVALID_INPUT");
  });

  it("refuses a minimum sample on any kind but the error rate", () => {
    expect(refusal("error_rate", { min_sample: 20 })).toBeNull();
    expect(refusal("dead_letter_spike", { min_sample: 20 })).toBe("INVALID_INPUT");
    expect(refusal("harness_down", { min_sample: 20 })).toBe("INVALID_INPUT");
    expect(refusal("stuck_window", { min_sample: 20 })).toBe("INVALID_INPUT");
  });

  it("lets every kind change what all kinds share", () => {
    for (const kind of [
      "dead_letter_spike",
      "error_rate",
      "harness_down",
      "stuck_window",
    ] as const) {
      expect(
        refusal(kind, { enabled: false, channels: ["webhook"], min_interval_minutes: 30 }),
      ).toBeNull();
    }
  });
});
