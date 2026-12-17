/**
 * Unit — the "FAQ ready" reading (src/modules/faq/readiness-policy.ts): the
 * six criteria in their order, every one passing, each failing on its own,
 * and the edges: exactly the minimum of questions, exactly the cut, nothing
 * measured, the synchronization turned off, an item counted once.
 */
import { describe, expect, it } from "vitest";

import {
  FAQ_READINESS_KEYS,
  readinessOf,
  type FaqReadinessCounts,
  type FaqReadinessKey,
  type FaqReadinessSettings,
} from "@/modules/faq/readiness-policy.js";

const SETTINGS: FaqReadinessSettings = { indexEnabled: true, minQuestions: 50, minPassRate: 80 };

/** A FAQ that is ready: published, in step, no high contradiction, 50 questions, 45 passed. */
const READY: FaqReadinessCounts = {
  published: 12,
  publishedNotIndexed: 0,
  indexPending: 0,
  indexFailed: 0,
  openHighContradictions: 0,
  activeQuestions: 50,
  measured: 50,
  passed: 45,
  resultsCurrent: true,
};

function criterion(counts: Partial<FaqReadinessCounts>, key: FaqReadinessKey, s = SETTINGS) {
  const reading = readinessOf({ ...READY, ...counts }, s);
  const found = reading.criteria.find((c) => c.key === key);
  if (!found) throw new Error(`no criterion ${key}`);
  return { reading, ...found };
}

/** The keys that fail. */
function failing(counts: Partial<FaqReadinessCounts>, s = SETTINGS): FaqReadinessKey[] {
  return readinessOf({ ...READY, ...counts }, s)
    .criteria.filter((c) => !c.passed)
    .map((c) => c.key);
}

describe("readinessOf", () => {
  it("lists the six criteria in their order, and is ready when every one passes", () => {
    expect(FAQ_READINESS_KEYS).toEqual([
      "has_content",
      "synchronized",
      "no_high_contradiction",
      "question_set_complete",
      "evaluation_current",
      "pass_rate",
    ]);
    expect(readinessOf(READY, SETTINGS)).toEqual({
      ready: true,
      criteria: [
        { key: "has_content", passed: true, value: 12, required: 1 },
        { key: "synchronized", passed: true, value: 0, required: 0 },
        { key: "no_high_contradiction", passed: true, value: 0, required: 0 },
        { key: "question_set_complete", passed: true, value: 50, required: 50 },
        { key: "evaluation_current", passed: true, value: 0, required: 0 },
        { key: "pass_rate", passed: true, value: 90, required: 80 },
      ],
    });
  });

  it("has_content: fails with nothing published, and only it fails", () => {
    expect(failing({ published: 0 })).toEqual(["has_content"]);
    expect(criterion({ published: 0 }, "has_content")).toMatchObject({ value: 0, required: 1 });
    expect(criterion({ published: 1 }, "has_content").passed).toBe(true);
  });

  it("synchronized: fails with a published item not indexed at its version, a pending one, a failed one", () => {
    for (const counts of [
      { publishedNotIndexed: 1 },
      { indexPending: 1 },
      { indexFailed: 1 },
    ] as const) {
      expect(failing(counts), JSON.stringify(counts)).toEqual(["synchronized"]);
    }
    // Each item once: the three counts add up.
    expect(
      criterion({ publishedNotIndexed: 2, indexPending: 3, indexFailed: 1 }, "synchronized"),
    ).toMatchObject({ passed: false, value: 6, required: 0 });
  });

  it("synchronized: with the synchronization turned off it never passes, and counts the published items", () => {
    const off = { ...SETTINGS, indexEnabled: false };
    expect(failing({}, off)).toEqual(["synchronized"]);
    expect(criterion({}, "synchronized", off)).toMatchObject({
      passed: false,
      value: 12,
      required: 0,
    });
    expect(criterion({ indexPending: 4 }, "synchronized", off).value).toBe(12);
    expect(readinessOf(READY, off).ready).toBe(false);
  });

  it("no_high_contradiction: fails with one open high contradiction, and counts them", () => {
    expect(failing({ openHighContradictions: 1 })).toEqual(["no_high_contradiction"]);
    expect(criterion({ openHighContradictions: 3 }, "no_high_contradiction")).toMatchObject({
      passed: false,
      value: 3,
      required: 0,
    });
  });

  it("question_set_complete: exactly the minimum passes, one less fails", () => {
    expect(criterion({ activeQuestions: 50 }, "question_set_complete").passed).toBe(true);
    const short = { activeQuestions: 49, measured: 49, passed: 45 };
    expect(failing(short)).toEqual(["question_set_complete"]);
    expect(criterion(short, "question_set_complete")).toMatchObject({ value: 49, required: 50 });
    const low = { ...SETTINGS, minQuestions: 1 };
    expect(
      criterion({ activeQuestions: 1, measured: 1, passed: 1 }, "question_set_complete", low),
    ).toMatchObject({ passed: true, required: 1 });
  });

  it("evaluation_current: fails when the results are of other content, or when there are none", () => {
    expect(failing({ resultsCurrent: false })).toEqual(["evaluation_current"]);
    expect(criterion({ resultsCurrent: false }, "evaluation_current").value).toBe(0);
    expect(failing({ resultsCurrent: null })).toEqual(["evaluation_current"]);
  });

  it("evaluation_current: fails when a question in use has no last result, and counts those", () => {
    const fresh = { activeQuestions: 52, measured: 50, passed: 45 };
    expect(failing(fresh)).toEqual(["evaluation_current"]);
    expect(criterion(fresh, "evaluation_current")).toMatchObject({
      passed: false,
      value: 2,
      required: 0,
    });
  });

  it("pass_rate: exactly the cut passes, one question less fails; the rate is rounded down", () => {
    // 40 of 50 is exactly 80.
    expect(criterion({ passed: 40 }, "pass_rate")).toMatchObject({
      passed: true,
      value: 80,
      required: 80,
    });
    expect(failing({ passed: 39 })).toEqual(["pass_rate"]);
    expect(criterion({ passed: 39 }, "pass_rate").value).toBe(78);
    // 199 of 250 is 79.6: shown as 79, below the cut.
    const near = { activeQuestions: 250, measured: 250, passed: 199 };
    expect(criterion(near, "pass_rate", { ...SETTINGS, minQuestions: 1 })).toMatchObject({
      passed: false,
      value: 79,
    });
    // Every one passed, and none.
    expect(criterion({ passed: 50 }, "pass_rate").value).toBe(100);
    expect(criterion({ passed: 0 }, "pass_rate")).toMatchObject({ passed: false, value: 0 });
  });

  it("pass_rate: nothing measured is no rate, and does not pass, whatever the cut", () => {
    const nothing = { activeQuestions: 0, measured: 0, passed: 0, resultsCurrent: null };
    for (const minPassRate of [1, 80, 100]) {
      expect(criterion(nothing, "pass_rate", { ...SETTINGS, minPassRate })).toMatchObject({
        passed: false,
        value: null,
        required: minPassRate,
      });
    }
  });

  it("pass_rate: the cut comes from the settings", () => {
    expect(criterion({ passed: 30 }, "pass_rate", { ...SETTINGS, minPassRate: 60 }).passed).toBe(
      true,
    );
    expect(criterion({ passed: 49 }, "pass_rate", { ...SETTINGS, minPassRate: 100 }).passed).toBe(
      false,
    );
  });

  it("an empty FAQ fails every criterion that needs content, and passes the two that count problems", () => {
    const empty: FaqReadinessCounts = {
      published: 0,
      publishedNotIndexed: 0,
      indexPending: 0,
      indexFailed: 0,
      openHighContradictions: 0,
      activeQuestions: 0,
      measured: 0,
      passed: 0,
      resultsCurrent: null,
    };
    const reading = readinessOf(empty, SETTINGS);
    expect(reading.ready).toBe(false);
    expect(reading.criteria.filter((c) => !c.passed).map((c) => c.key)).toEqual([
      "has_content",
      "question_set_complete",
      "evaluation_current",
      "pass_rate",
    ]);
  });
});
