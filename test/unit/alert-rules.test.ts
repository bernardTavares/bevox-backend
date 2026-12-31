/**
 * Unit test: the alert rule catalog (src/modules/alerts/rules.ts).
 *
 *  - exactly five kinds, each with its scope, threshold unit and defaults;
 *  - only `error_rate` has a minimum sample; only `dead_letter_spike` and
 *    `error_rate` have a counting window;
 *  - how many true evaluations in a row open an alert;
 *  - the scope key of a platform alert and of an organization alert.
 */
import { describe, expect, it } from "vitest";

import {
  ALERT_CHANNELS,
  ALERT_RULE_CATALOG,
  ALERT_RULE_KINDS,
  confirmationsOf,
  scopeKeyOf,
} from "@/modules/alerts/rules.js";

describe("alert rule catalog", () => {
  it("has exactly the five kinds, in order", () => {
    expect(ALERT_RULE_KINDS).toEqual([
      "dead_letter_spike",
      "error_rate",
      "harness_down",
      "stuck_window",
      "human_queue_age",
    ]);
    expect(Object.keys(ALERT_RULE_CATALOG).sort()).toEqual([...ALERT_RULE_KINDS].sort());
  });

  it("has two channels", () => {
    expect(ALERT_CHANNELS).toEqual(["telegram", "webhook"]);
  });

  it("gives each kind its scope, unit and defaults", () => {
    const channels = ["telegram", "webhook"];
    expect(ALERT_RULE_CATALOG.dead_letter_spike).toEqual({
      scope: "platform",
      thresholdUnit: "count",
      defaults: {
        threshold: 5,
        windowMinutes: 10,
        minSample: null,
        channels,
        minIntervalMinutes: 15,
      },
    });
    expect(ALERT_RULE_CATALOG.error_rate).toEqual({
      scope: "organization",
      thresholdUnit: "percent",
      defaults: {
        threshold: 8,
        windowMinutes: 60,
        minSample: 10,
        channels,
        minIntervalMinutes: 15,
      },
    });
    expect(ALERT_RULE_CATALOG.harness_down).toEqual({
      scope: "platform",
      thresholdUnit: "evaluations",
      defaults: {
        threshold: 2,
        windowMinutes: null,
        minSample: null,
        channels,
        minIntervalMinutes: 15,
      },
    });
    expect(ALERT_RULE_CATALOG.stuck_window).toEqual({
      scope: "platform",
      thresholdUnit: "minutes",
      defaults: {
        threshold: 360,
        windowMinutes: null,
        minSample: null,
        channels,
        minIntervalMinutes: 15,
      },
    });
    expect(ALERT_RULE_CATALOG.human_queue_age).toEqual({
      scope: "organization",
      thresholdUnit: "minutes",
      defaults: {
        threshold: 720,
        windowMinutes: null,
        minSample: null,
        channels,
        minIntervalMinutes: 15,
      },
    });
  });

  it("gives a minimum sample to error_rate only", () => {
    const withSample = ALERT_RULE_KINDS.filter(
      (kind) => ALERT_RULE_CATALOG[kind].defaults.minSample !== null,
    );
    expect(withSample).toEqual(["error_rate"]);
  });

  it("gives a window to dead_letter_spike and error_rate only", () => {
    const withWindow = ALERT_RULE_KINDS.filter(
      (kind) => ALERT_RULE_CATALOG[kind].defaults.windowMinutes !== null,
    );
    expect(withWindow).toEqual(["dead_letter_spike", "error_rate"]);
  });

  it("defaults every kind to both channels and a 15 minute interval", () => {
    for (const kind of ALERT_RULE_KINDS) {
      expect(ALERT_RULE_CATALOG[kind].defaults.channels).toEqual(["telegram", "webhook"]);
      expect(ALERT_RULE_CATALOG[kind].defaults.minIntervalMinutes).toBe(15);
    }
  });
});

describe("confirmationsOf", () => {
  it("is the threshold for harness_down", () => {
    expect(confirmationsOf({ kind: "harness_down", threshold: 2 })).toBe(2);
    expect(confirmationsOf({ kind: "harness_down", threshold: 5 })).toBe(5);
  });

  it("is 1 for the other kinds, whatever the threshold", () => {
    expect(confirmationsOf({ kind: "dead_letter_spike", threshold: 5 })).toBe(1);
    expect(confirmationsOf({ kind: "error_rate", threshold: 8 })).toBe(1);
    expect(confirmationsOf({ kind: "stuck_window", threshold: 360 })).toBe(1);
    expect(confirmationsOf({ kind: "human_queue_age", threshold: 720 })).toBe(1);
  });
});

describe("scopeKeyOf", () => {
  it("is `platform` without an organization", () => {
    expect(scopeKeyOf(null)).toBe("platform");
  });

  it("is `org:<id>` for an organization", () => {
    const id = "00000000-0000-7000-8000-000000000001";
    expect(scopeKeyOf(id)).toBe(`org:${id}`);
  });
});
