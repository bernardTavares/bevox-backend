/**
 * Unit test: the judgments of the five alert conditions
 * (src/modules/alerts/conditions.ts), and the harness reading with an
 * injected health reader.
 *
 *  - every comparison with the threshold is strictly greater;
 *  - the minimum sample of the error rate is "at least";
 *  - the harness is a state: `down` breaches, `ok` and `degraded` do not;
 *  - a harness health that cannot be read gives no observation (null), and
 *    any other failure propagates.
 *
 * The database readings are covered by the alerts integration test.
 */
import { describe, expect, it } from "vitest";

import {
  judgeDeadLetterSpike,
  judgeErrorRate,
  judgeHarnessDown,
  judgeHumanQueueAge,
  judgeStuckWindow,
  readHarnessDown,
} from "@/modules/alerts/conditions.js";
import type { AlertRuleRow } from "@/modules/alerts/repository.js";
import { AppError, errors } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-000000000001";

describe("judgeDeadLetterSpike", () => {
  it("does not breach at the threshold", () => {
    expect(judgeDeadLetterSpike({ count: 5, threshold: 5 })).toEqual({
      scopeKey: "platform",
      organizationId: null,
      breached: false,
      value: 5,
    });
  });

  it("breaches above the threshold", () => {
    const o = judgeDeadLetterSpike({ count: 6, threshold: 5 });
    expect(o.breached).toBe(true);
    expect(o.value).toBe(6);
  });
});

describe("judgeErrorRate", () => {
  const rule = { threshold: 8, minSample: 10 };

  it("gives no observation below the minimum sample, even with every execution in error", () => {
    expect(
      judgeErrorRate({ ...rule, organizationId: ORG, totalExecutions: 9, errorExecutions: 9 }),
    ).toBeNull();
  });

  it("breaches at the minimum sample with a rate above the threshold (10% > 8%)", () => {
    expect(
      judgeErrorRate({ ...rule, organizationId: ORG, totalExecutions: 10, errorExecutions: 1 }),
    ).toEqual({
      scopeKey: `org:${ORG}`,
      organizationId: ORG,
      breached: true,
      value: 10,
      totalExecutions: 10,
      errorExecutions: 1,
    });
  });

  it("does not breach at the threshold (8% is not greater than 8%)", () => {
    const o = judgeErrorRate({
      ...rule,
      organizationId: ORG,
      totalExecutions: 25,
      errorExecutions: 2,
    });
    expect(o?.breached).toBe(false);
    expect(o?.value).toBe(8);
  });

  it("breaches just above the threshold, without rounding (8.5%)", () => {
    const o = judgeErrorRate({
      ...rule,
      organizationId: ORG,
      totalExecutions: 200,
      errorExecutions: 17,
    });
    expect(o?.breached).toBe(true);
    expect(o?.value).toBe(8.5);
  });
});

describe("judgeHarnessDown", () => {
  it("breaches when the harness is down", () => {
    expect(judgeHarnessDown("down")).toEqual({
      scopeKey: "platform",
      organizationId: null,
      breached: true,
      value: 1,
    });
  });

  it.each(["ok", "degraded"] as const)("does not breach when the harness is %s", (status) => {
    expect(judgeHarnessDown(status)).toEqual({
      scopeKey: "platform",
      organizationId: null,
      breached: false,
      value: 0,
    });
  });
});

describe("judgeStuckWindow", () => {
  it("does not breach at the threshold", () => {
    expect(judgeStuckWindow({ oldestAgeMinutes: 360, stuckWindows: 0, threshold: 360 })).toEqual({
      scopeKey: "platform",
      organizationId: null,
      breached: false,
      value: 360,
      stuckWindows: 0,
    });
  });

  it("breaches above the threshold", () => {
    const o = judgeStuckWindow({ oldestAgeMinutes: 361, stuckWindows: 1, threshold: 360 });
    expect(o.breached).toBe(true);
    expect(o.value).toBe(361);
    expect(o.stuckWindows).toBe(1);
  });

  it("does not breach with no open window, with value 0", () => {
    expect(judgeStuckWindow({ oldestAgeMinutes: null, stuckWindows: 0, threshold: 360 })).toEqual({
      scopeKey: "platform",
      organizationId: null,
      breached: false,
      value: 0,
      stuckWindows: 0,
    });
  });
});

describe("judgeHumanQueueAge", () => {
  it("does not breach at the threshold", () => {
    expect(
      judgeHumanQueueAge({ organizationId: ORG, oldestAgeMinutes: 720, threshold: 720 }),
    ).toEqual({
      scopeKey: `org:${ORG}`,
      organizationId: ORG,
      breached: false,
      value: 720,
    });
  });

  it("breaches above the threshold", () => {
    const o = judgeHumanQueueAge({ organizationId: ORG, oldestAgeMinutes: 721, threshold: 720 });
    expect(o.breached).toBe(true);
    expect(o.value).toBe(721);
  });
});

describe("readHarnessDown", () => {
  const rule: AlertRuleRow = {
    id: "00000000-0000-7000-8000-0000000000aa",
    kind: "harness_down",
    enabled: true,
    threshold: 2,
    window_minutes: null,
    min_sample: null,
    channels: ["telegram", "webhook"],
    min_interval_minutes: 15,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };

  it("observes a breach when the health is down", async () => {
    const observed = await readHarnessDown(rule, {
      readHarnessHealth: async () => ({ status: "down" }),
    });
    expect(observed).toEqual([
      { scopeKey: "platform", organizationId: null, breached: true, value: 1 },
    ]);
  });

  it("observes no breach when the health is ok", async () => {
    const observed = await readHarnessDown(rule, {
      readHarnessHealth: async () => ({ status: "ok" }),
    });
    expect(observed).toEqual([
      { scopeKey: "platform", organizationId: null, breached: false, value: 0 },
    ]);
  });

  it("gives null when the health is unavailable", async () => {
    const observed = await readHarnessDown(rule, {
      readHarnessHealth: async () => {
        throw errors.harnessHealthUnavailable(new Error("test-no-answer"));
      },
    });
    expect(observed).toBeNull();
  });

  it("lets any other error propagate", async () => {
    const failure = errors.internal("test-unexpected-failure");
    await expect(
      readHarnessDown(rule, {
        readHarnessHealth: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    await expect(
      readHarnessDown(rule, {
        readHarnessHealth: async () => {
          throw new TypeError("test-type-error");
        },
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(failure).toBeInstanceOf(AppError);
  });
});
