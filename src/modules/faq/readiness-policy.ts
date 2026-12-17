/**
 * Whether an organization's FAQ is ready for the AI to answer from it: six
 * criteria, each read from counts, without the database. `readinessOf` is
 * the rule; the service (`readiness`, `service.ts`) only reads the counts.
 *
 * | key                     | passes when                                                   | value                         | required   |
 * |-------------------------|---------------------------------------------------------------|-------------------------------|------------|
 * | `has_content`           | at least one item is published (not archived)                 | the published items           | 1          |
 * | `synchronized`          | the search copy is on, every published item is indexed at its | the items not in step, each   | 0          |
 * |                         | published version, and no item is pending or failed           | once                          |            |
 * | `no_high_contradiction` | no open finding of type contradiction with severity high      | those findings                | 0          |
 * | `question_set_complete` | the test questions in use reach the minimum                   | the questions in use          | the minimum|
 * | `evaluation_current`    | the last results are of what is published now, and every      | the questions in use with no  | 0          |
 * |                         | question in use has a last result                             | last result                   |            |
 * | `pass_rate`             | something was measured, and passed / measured * 100 reaches   | the rate, rounded down; null  | the cut    |
 * |                         | the cut                                                       | with nothing measured         |            |
 *
 * `ready` is true when every criterion passes. With the synchronization of
 * the search copy turned off, `synchronized` never passes, and its value is
 * the published items: none of them reaches the copy. Whether the requests
 * that call a model are on changes nothing: the criteria that depend on
 * rounds read what is stored.
 *
 * The rate is rounded down, so a value that reaches the cut is one that
 * passes: 79.6 shows as 79 and does not reach 80.
 */

export type FaqReadinessKey =
  | "has_content"
  | "synchronized"
  | "no_high_contradiction"
  | "question_set_complete"
  | "evaluation_current"
  | "pass_rate";

/** The six criteria, in the order the reading lists them. */
export const FAQ_READINESS_KEYS: readonly FaqReadinessKey[] = [
  "has_content",
  "synchronized",
  "no_high_contradiction",
  "question_set_complete",
  "evaluation_current",
  "pass_rate",
];

export interface FaqReadinessCriterion {
  key: FaqReadinessKey;
  passed: boolean;
  /** What was counted; null only for the rate with nothing measured. */
  value: number | null;
  required: number;
}

export interface FaqReadiness {
  ready: boolean;
  criteria: FaqReadinessCriterion[];
}

/** What the reading counts. */
export interface FaqReadinessCounts {
  /** Items published and not archived. */
  published: number;
  /** Published items, not archived, whose index state is neither pending nor failed, not indexed at their published version. */
  publishedNotIndexed: number;
  /** Items, archived ones included, whose request to the search copy awaits its result. */
  indexPending: number;
  /** Items, archived ones included, whose last request to the search copy failed. */
  indexFailed: number;
  /** Open findings of type contradiction with severity high. */
  openHighContradictions: number;
  /** Test questions in use. */
  activeQuestions: number;
  /** Test questions in use that have a last result. */
  measured: number;
  /** Test questions in use whose last result passed. */
  passed: number;
  /** Whether the last results are of what is published now; null while there are none. */
  resultsCurrent: boolean | null;
}

/** The settings the criteria are measured against. */
export interface FaqReadinessSettings {
  /** `FAQ_INDEX_ENABLED`. */
  indexEnabled: boolean;
  /** `FAQ_EVALUATION_MIN_QUESTIONS`. */
  minQuestions: number;
  /** `FAQ_READINESS_MIN_PASS_RATE`, 1 to 100. */
  minPassRate: number;
}

/** Pure: the reading of the counts; see the header of this file. */
export function readinessOf(c: FaqReadinessCounts, s: FaqReadinessSettings): FaqReadiness {
  // The three counts never hold the same item twice: a pending or failed
  // item is not among the published ones counted as not indexed.
  const outOfStep = c.publishedNotIndexed + c.indexPending + c.indexFailed;
  const unmeasured = Math.max(0, c.activeQuestions - c.measured);
  const rate = c.measured > 0 ? Math.floor((c.passed * 100) / c.measured) : null;

  const criteria: FaqReadinessCriterion[] = [
    { key: "has_content", passed: c.published >= 1, value: c.published, required: 1 },
    s.indexEnabled
      ? { key: "synchronized", passed: outOfStep === 0, value: outOfStep, required: 0 }
      : { key: "synchronized", passed: false, value: c.published, required: 0 },
    {
      key: "no_high_contradiction",
      passed: c.openHighContradictions === 0,
      value: c.openHighContradictions,
      required: 0,
    },
    {
      key: "question_set_complete",
      passed: c.activeQuestions >= s.minQuestions,
      value: c.activeQuestions,
      required: s.minQuestions,
    },
    {
      key: "evaluation_current",
      passed: c.resultsCurrent === true && unmeasured === 0,
      value: unmeasured,
      required: 0,
    },
    {
      key: "pass_rate",
      // In whole numbers, so 4 of 5 is exactly 80.
      passed: c.measured > 0 && c.passed * 100 >= s.minPassRate * c.measured,
      value: rate,
      required: s.minPassRate,
    },
  ];
  return { ready: criteria.every((criterion) => criterion.passed), criteria };
}
