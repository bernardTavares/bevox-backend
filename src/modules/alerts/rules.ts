/**
 * The alert rule catalog. Pure: no database, no environment.
 *
 * There is one rule per kind (table `alert_rules`, one row per kind). The
 * scope and the unit of the threshold belong to the kind and live here, not
 * in the table; the table holds only what staff may change (enabled,
 * threshold, window, minimum sample, channels, minimum interval), and the
 * defaults below are the values a missing rule is created with.
 *
 *  - `dead_letter_spike` (platform): dead-letter executions in the window
 *    above the threshold (a count);
 *  - `error_rate` (per organization): with at least `min_sample` executions
 *    in the window, the share of errors above the threshold (a percent);
 *  - `harness_down` (platform): the harness reported down in this many
 *    evaluations in a row (evaluations);
 *  - `stuck_window` (platform): the oldest open window older than the
 *    threshold (minutes);
 *  - `human_queue_age` (per organization): the oldest inbound message with no
 *    reply, in a conversation a person or the human queue owns, older than
 *    the threshold (minutes). The age, not how many are waiting.
 */

export const ALERT_RULE_KINDS = [
  "dead_letter_spike",
  "error_rate",
  "harness_down",
  "stuck_window",
  "human_queue_age",
] as const;

export type AlertRuleKind = (typeof ALERT_RULE_KINDS)[number];

export const ALERT_CHANNELS = ["telegram", "webhook"] as const;

export type AlertChannel = (typeof ALERT_CHANNELS)[number];

/** Whom an alert of the kind is about: the whole platform or one organization. */
export type AlertRuleScope = "platform" | "organization";

export type AlertThresholdUnit = "count" | "percent" | "evaluations" | "minutes";

export interface AlertRuleDefaults {
  threshold: number;
  /** The counting window; null when the kind has none. */
  windowMinutes: number | null;
  /** The minimum number of executions; null when the kind has none. */
  minSample: number | null;
  channels: readonly AlertChannel[];
  minIntervalMinutes: number;
}

export interface AlertRuleCatalogEntry {
  scope: AlertRuleScope;
  thresholdUnit: AlertThresholdUnit;
  defaults: AlertRuleDefaults;
}

const DEFAULT_CHANNELS: readonly AlertChannel[] = ALERT_CHANNELS;
const DEFAULT_MIN_INTERVAL_MINUTES = 15;

export const ALERT_RULE_CATALOG: Readonly<Record<AlertRuleKind, AlertRuleCatalogEntry>> = {
  dead_letter_spike: {
    scope: "platform",
    thresholdUnit: "count",
    defaults: {
      threshold: 5,
      windowMinutes: 10,
      minSample: null,
      channels: DEFAULT_CHANNELS,
      minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES,
    },
  },
  error_rate: {
    scope: "organization",
    thresholdUnit: "percent",
    defaults: {
      threshold: 8,
      windowMinutes: 60,
      minSample: 10,
      channels: DEFAULT_CHANNELS,
      minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES,
    },
  },
  harness_down: {
    scope: "platform",
    thresholdUnit: "evaluations",
    defaults: {
      threshold: 2,
      windowMinutes: null,
      minSample: null,
      channels: DEFAULT_CHANNELS,
      minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES,
    },
  },
  stuck_window: {
    scope: "platform",
    thresholdUnit: "minutes",
    defaults: {
      threshold: 360,
      windowMinutes: null,
      minSample: null,
      channels: DEFAULT_CHANNELS,
      minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES,
    },
  },
  human_queue_age: {
    scope: "organization",
    thresholdUnit: "minutes",
    defaults: {
      // 12 hours: a message of the night does not fire before the morning.
      threshold: 720,
      windowMinutes: null,
      minSample: null,
      channels: DEFAULT_CHANNELS,
      minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES,
    },
  },
};

/**
 * How many true evaluations in a row open an alert. For `harness_down` the
 * threshold is that number (an alert stays pending until then); every other
 * kind opens on the first true evaluation.
 */
export function confirmationsOf(rule: { kind: AlertRuleKind; threshold: number }): number {
  return rule.kind === "harness_down" ? rule.threshold : 1;
}

/** The scope key of an alert: `platform`, or `org:<id>` for one organization. */
export function scopeKeyOf(organizationId: string | null): string {
  return organizationId === null ? "platform" : `org:${organizationId}`;
}
