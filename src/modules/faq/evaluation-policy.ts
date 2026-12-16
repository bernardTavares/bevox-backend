/**
 * The rules of the evaluation of an organization's FAQ that need no
 * database. Pure functions; `evaluation-questions.ts` applies them.
 *
 * The evaluation measures how well the AI answers from what the organization
 * has published. Each organization keeps a set of test questions; an
 * evaluation round answers each one from the published FAQ and judges the
 * answer.
 *
 * A test question says what is expected of the AI for it (`expectation`):
 *
 *  - `item`: its answer must agree with the answer of the item the question
 *    refers to;
 *  - `text`: it must agree with a text a person wrote;
 *  - `handoff`: it must hand the customer to a person.
 *
 * What a round expects of a question is not written on the question when
 * its item changes: it is computed when it is needed (`questionExpects`),
 * from the question and from the item in the state being evaluated. Today
 * that state is what is published; a caller may hand another version of the
 * item instead (a pending change laid over what is published).
 *
 * The test questions can be written by the AI (`ai.generate_questions`).
 * What a generation asks for is decided here (`planGeneration`), from how
 * many questions the organization has and what each item already has.
 *
 * A round (`ai.evaluate`) is `full`, over what is published, or a `review`,
 * with pending changes laid over it. What a round asks of a question
 * (`roundQuestionOf`), when its result does not agree with it
 * (`roundResultFault`) and its totals (`roundTotals`) are decided here; so
 * are the confidence of an item (`itemConfidence`), from the last results of
 * the questions that refer to it, and whether those last results are of what
 * is published now (`resultsCurrent`).
 *
 * A change sent to review is evaluated by a review round. Decided here too:
 * the item a review round holds a question against (`evaluatedItemOver`),
 * what a version shows of its evaluation (`versionEvaluation`), what that
 * evaluation asks to be confirmed before the version is published
 * (`publishGate`), and when a publication promotes the results of its round
 * to the questions' last results (`promotableRound`, `roundPromotion`).
 */

import {
  KNOWLEDGE_EVALUATE_EXPECTATIONS,
  KNOWLEDGE_EVALUATE_HANDOFF_CAUSES,
  KNOWLEDGE_EVALUATE_MODES,
  KNOWLEDGE_EVALUATE_OUTCOMES,
  KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
  KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
  KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
  KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
  KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
} from "@/integration/knowledge-messages.schema.js";
import { errors } from "@/shared/errors.js";

import { cutText, type FaqAiState } from "./policy.js";

/** What the AI's answer to a test question is held against. */
export type FaqEvaluationExpectation = "item" | "text" | "handoff";
export const FAQ_EVALUATION_EXPECTATIONS: readonly FaqEvaluationExpectation[] = [
  "item",
  "text",
  "handoff",
];

/**
 * Where a test question came from: a person added it (`manual`), the
 * generator wrote it (`generated`), or it is a question customers asked that
 * the organization then answered (`usage`).
 */
export type FaqEvaluationOrigin = "manual" | "generated" | "usage";
export const FAQ_EVALUATION_ORIGINS: readonly FaqEvaluationOrigin[] = [
  "manual",
  "generated",
  "usage",
];

/** What a round expects of a test question: an answer, or the customer handed to a person. */
export type FaqEvaluationExpect = (typeof KNOWLEDGE_EVALUATE_EXPECTATIONS)[number];
export const FAQ_EVALUATION_EXPECTS: readonly FaqEvaluationExpect[] = [
  ...KNOWLEDGE_EVALUATE_EXPECTATIONS,
];

/** What the AI did with a test question in the round that measured it. */
export type FaqEvaluationOutcome = (typeof KNOWLEDGE_EVALUATE_OUTCOMES)[number];
export const FAQ_EVALUATION_OUTCOMES: readonly FaqEvaluationOutcome[] = [
  ...KNOWLEDGE_EVALUATE_OUTCOMES,
];

/** Why the AI handed a test question to a person: the search found nothing, or a sensitive item. */
export type FaqEvaluationHandoffCause = (typeof KNOWLEDGE_EVALUATE_HANDOFF_CAUSES)[number];
export const FAQ_EVALUATION_HANDOFF_CAUSES: readonly FaqEvaluationHandoffCause[] = [
  ...KNOWLEDGE_EVALUATE_HANDOFF_CAUSES,
];

/**
 * What a round reads: what is published (`full`), or that with pending
 * changes laid over it (`review`).
 */
export type FaqEvaluationMode = (typeof KNOWLEDGE_EVALUATE_MODES)[number];
export const FAQ_EVALUATION_MODES: readonly FaqEvaluationMode[] = [...KNOWLEDGE_EVALUATE_MODES];

/**
 * What made a round run: a person asked for it (`requested`), a generation
 * of test questions added some (`generator`), or a change was sent to review
 * (`submit`).
 */
export type FaqEvaluationTrigger = "requested" | "generator" | "submit";
export const FAQ_EVALUATION_TRIGGERS: readonly FaqEvaluationTrigger[] = [
  "requested",
  "generator",
  "submit",
];

/**
 * A filter of the list by the last result of a question: it passed, it
 * failed, or it was never measured.
 */
export type FaqEvaluationResultFilter = "passed" | "failed" | "unmeasured";
export const FAQ_EVALUATION_RESULT_FILTERS: readonly FaqEvaluationResultFilter[] = [
  "passed",
  "failed",
  "unmeasured",
];

// ----- A question as a whole -----

/** What decides whether a question is a valid one as a whole. */
export interface FaqEvaluationQuestionShape {
  expectation: FaqEvaluationExpectation;
  item_id: string | null;
  expected_text: string | null;
}

/**
 * The first thing wrong with a question as a whole, by its field; null when
 * the question is a valid one.
 *
 * | Expectation | `item_id`   | `expected_text` |
 * |-------------|-------------|-----------------|
 * | `item`      | required    | not allowed     |
 * | `text`      | optional    | required        |
 * | `handoff`   | not allowed | not allowed     |
 */
export function questionShapeFault(
  question: FaqEvaluationQuestionShape,
): { field: "item_id" | "expected_text"; message: string } | null {
  const { expectation, item_id, expected_text } = question;
  const required = (field: "item_id" | "expected_text") => ({
    field,
    message: `required when the expectation is ${expectation}`,
  });
  const notAllowed = (field: "item_id" | "expected_text") => ({
    field,
    message: `not allowed when the expectation is ${expectation}`,
  });
  switch (expectation) {
    case "item":
      if (item_id === null) return required("item_id");
      if (expected_text !== null) return notAllowed("expected_text");
      return null;
    case "text":
      if (expected_text === null) return required("expected_text");
      return null;
    case "handoff":
      if (item_id !== null) return notAllowed("item_id");
      if (expected_text !== null) return notAllowed("expected_text");
      return null;
  }
}

/**
 * The fields that make a question the question it is. A change to one of
 * them erases the question's last result: that result was of another
 * question. Turning a question on or off is not such a change.
 */
export const FAQ_EVALUATION_QUESTION_CONTENT_FIELDS = [
  "text",
  "expectation",
  "item_id",
  "expected_text",
] as const;

/** Whether a change to these fields makes the question another question. */
export function changesTheQuestion(fields: readonly string[]): boolean {
  return fields.some((field) =>
    (FAQ_EVALUATION_QUESTION_CONTENT_FIELDS as readonly string[]).includes(field),
  );
}

// ----- What a question expects -----

/**
 * An item in the state being evaluated: whether it is archived, and its
 * version in that state. For what is published that is the item's published
 * version; a caller that evaluates a pending change hands the pending
 * version instead. `version` is null when the item has none in that state.
 */
export interface FaqEvaluatedItem {
  archived: boolean;
  version: { answer: string | null; sensitive: boolean } | null;
}

/**
 * What a round expects of a question: an answer, with the text the answer is
 * judged against, or the customer handed to a person.
 */
export type FaqQuestionExpects =
  | { expect: "answer"; reference: string }
  | { expect: "handoff"; reference: null };

const EXPECTS_HANDOFF: FaqQuestionExpects = Object.freeze({ expect: "handoff", reference: null });

/**
 * What is expected of a question, from the question and from the item it
 * refers to in the state being evaluated (`item`; null when the question
 * refers to no item).
 *
 * | Expectation | The item, in that state                     | Expected                             |
 * |-------------|---------------------------------------------|--------------------------------------|
 * | `handoff`   |                                             | a handoff                            |
 * | `text`      |                                             | an answer, against the expected text |
 * | `item`      | archived, or with no version there          | a handoff                            |
 * | `item`      | its version there is marked sensitive       | a handoff                            |
 * | `item`      | its version there has an answer             | an answer, against that answer       |
 *
 * A version with no answer is one the AI has nothing to answer from: the
 * same as no version. A question held against a text that has none, and one
 * with an expectation that is none of the three, are not questions the
 * tables accept: a server fault.
 */
export function questionExpects(
  question: { expectation: FaqEvaluationExpectation; expected_text: string | null },
  item: FaqEvaluatedItem | null,
): FaqQuestionExpects {
  switch (question.expectation) {
    case "handoff":
      return EXPECTS_HANDOFF;

    case "text":
      if (!question.expected_text) {
        throw errors.internal("faq evaluation: a question held against a text has none");
      }
      return { expect: "answer", reference: question.expected_text };

    case "item": {
      const version = item === null || item.archived ? null : item.version;
      if (version === null || version.sensitive || !version.answer) return EXPECTS_HANDOFF;
      return { expect: "answer", reference: version.answer };
    }

    default:
      // Not one of the three the tables accept.
      throw errors.internal("faq evaluation: unexpected expectation of a question");
  }
}

// ----- What a generation asks for -----

/** The active questions an organization should have that no item answers, at least. */
export const FAQ_GENERATION_OFF_BASE_MIN = 10;
/** The questions no item answers that one generation asks for, at most. */
export const FAQ_GENERATION_OFF_BASE_MAX = KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX;
/** The active questions an item should have: never below this target, nor above. */
export const FAQ_GENERATION_ITEM_TARGET_MIN = KNOWLEDGE_GENERATE_ITEM_WANT_MIN;
export const FAQ_GENERATION_ITEM_TARGET_MAX = KNOWLEDGE_GENERATE_ITEM_WANT_MAX;
/** The items one generation writes about, at most. */
export const FAQ_GENERATION_ITEMS_MAX = KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS;
/** The questions one generation asks for in all, at most. */
export const FAQ_GENERATION_TOTAL_MAX = KNOWLEDGE_GENERATE_WANT_TOTAL_MAX;
/** The questions an item already has that a generation is told about, at most. */
export const FAQ_GENERATION_ITEM_EXISTING_MAX = KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS;
/** The questions no item answers that a generation is told about, at most. */
export const FAQ_GENERATION_OFF_BASE_EXISTING_MAX = KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS;

/** What says whether a generation may write about an item, and from which version. */
export interface FaqGenerationItemState {
  archived: boolean;
  /** The item's published version, when it has one. */
  publishedVersionId: string | null;
  /** The item's pending version: its state, and whether it has an answer. */
  pending: { versionId: string; state: "draft" | "in_review"; hasAnswer: boolean } | null;
}

/**
 * The version of an item a generation writes about, or null when the item
 * is not eligible: the pending version when it is in review and has an
 * answer (it is what the organization is about to publish), otherwise the
 * published version. An archived item, and one with neither, is not
 * eligible. A draft is ignored: nobody sent it to review yet.
 */
export function generationVersionId(item: FaqGenerationItemState): string | null {
  if (item.archived) return null;
  const { pending } = item;
  if (pending !== null && pending.state === "in_review" && pending.hasAnswer) {
    return pending.versionId;
  }
  return item.publishedVersionId;
}

/** A test question as a generation counts it and is told about it. */
export interface FaqGenerationQuestion {
  text: string;
  active: boolean;
}

export interface FaqGenerationPlanInput {
  /** The least and the most test questions of an evaluation. */
  least: number;
  most: number;
  /** How many active questions the organization has, whatever they refer to. */
  activeQuestions: number;
  /**
   * The eligible items, each with when it was last changed and the questions
   * that refer to it, active or not, in the order a generation is told about
   * them.
   */
  items: ReadonlyArray<{
    itemId: string;
    updatedAt: Date;
    questions: readonly FaqGenerationQuestion[];
  }>;
  /** The questions that refer to no item and expect a handoff ("off base"), active or not. */
  offBase: readonly FaqGenerationQuestion[];
}

/** What a generation asks for. `total` is every `want` added up: 0 asks for nothing. */
export interface FaqGenerationPlan {
  /** In the order they are sent: each with how many questions to write, and the ones it has. */
  items: Array<{ itemId: string; want: number; existing: string[] }>;
  offBase: { want: number; existing: string[] };
  total: number;
}

const activeOf = (questions: readonly FaqGenerationQuestion[]) =>
  questions.reduce((count, question) => count + (question.active ? 1 : 0), 0);

const textsOf = (questions: readonly FaqGenerationQuestion[], max: number) =>
  questions.slice(0, max).map((question) => question.text);

/**
 * What a generation asks for, with no database.
 *
 *  1. Room: the most minus the active questions. Without room, nothing is
 *     asked for.
 *  2. Per item: a target of `ceil((least − 10) / eligible items)` active
 *     questions, never below 1 nor above 8. Each item wants the target minus
 *     its active questions, never below 0.
 *  3. Off base: the organization should have 10 active ones, and off base
 *     wants what is missing. If the active questions plus everything wanted
 *     so far, by every item and by off base, still do not reach the least,
 *     off base wants the difference as well. Never above 30.
 *  4. Order: the items with the fewest active questions first, then the most
 *     recently changed, then by id. The ones that want nothing are left out,
 *     and at most 100 are sent.
 *  5. Caps: every `want` added up cannot pass the room nor 300. Off base is
 *     served first, then the items in order, each getting what is left up to
 *     what it wants; an item left with nothing is not sent.
 *  6. `existing`: of each item sent, the first 10 texts of the questions that
 *     refer to it, active or not, so that a question someone turned off is
 *     not written again; of off base, the first 60.
 */
export function planGeneration(input: FaqGenerationPlanInput): FaqGenerationPlan {
  const offBaseExisting = textsOf(input.offBase, FAQ_GENERATION_OFF_BASE_EXISTING_MAX);
  const room = input.most - input.activeQuestions;
  if (room <= 0) return { items: [], offBase: { want: 0, existing: offBaseExisting }, total: 0 };

  const eligible = input.items.length;
  const target =
    eligible === 0
      ? 0
      : Math.min(
          FAQ_GENERATION_ITEM_TARGET_MAX,
          Math.max(
            FAQ_GENERATION_ITEM_TARGET_MIN,
            Math.ceil((input.least - FAQ_GENERATION_OFF_BASE_MIN) / eligible),
          ),
        );
  const wanting = input.items
    .map((item) => {
      const active = activeOf(item.questions);
      return { item, active, want: Math.max(0, target - active) };
    })
    .filter((entry) => entry.want > 0);

  let offBaseWant = Math.max(0, FAQ_GENERATION_OFF_BASE_MIN - activeOf(input.offBase));
  const wantedSoFar = wanting.reduce((sum, entry) => sum + entry.want, offBaseWant);
  const short = input.least - (input.activeQuestions + wantedSoFar);
  if (short > 0) offBaseWant += short;
  offBaseWant = Math.min(offBaseWant, FAQ_GENERATION_OFF_BASE_MAX);

  wanting.sort(
    (a, b) =>
      a.active - b.active ||
      b.item.updatedAt.getTime() - a.item.updatedAt.getTime() ||
      (a.item.itemId < b.item.itemId ? -1 : a.item.itemId > b.item.itemId ? 1 : 0),
  );

  let left = Math.min(room, FAQ_GENERATION_TOTAL_MAX);
  const offBase = Math.min(offBaseWant, left);
  left -= offBase;
  const items: FaqGenerationPlan["items"] = [];
  for (const entry of wanting.slice(0, FAQ_GENERATION_ITEMS_MAX)) {
    if (left <= 0) break;
    const want = Math.min(entry.want, left);
    left -= want;
    items.push({
      itemId: entry.item.itemId,
      want,
      existing: textsOf(entry.item.questions, FAQ_GENERATION_ITEM_EXISTING_MAX),
    });
  }
  return {
    items,
    offBase: { want: offBase, existing: offBaseExisting },
    total: items.reduce((sum, item) => sum + item.want, offBase),
  };
}

// ----- A round -----

/**
 * What a round asks of one question: the question, what is expected of the
 * AI for it and the text its answer is judged against, the item it refers
 * to, and the question's last result when the round is asked for.
 */
export interface FaqRoundQuestion {
  question_id: string;
  text: string;
  expect: FaqEvaluationExpect;
  /** The text an expected answer is judged against; null when a handoff is expected. */
  reference: string | null;
  /** The item the question refers to, also when a handoff is expected of it; null when it refers to none. */
  item_id: string | null;
  /** Whether the question passed in its last result; null when it has none. */
  passed_before: boolean | null;
}

/**
 * What a round asks of a question, from the question and from the item it
 * refers to in the state being evaluated (`questionExpects`). The reference
 * is cut to the length the contract takes.
 */
export function roundQuestionOf(
  question: {
    id: string;
    text: string;
    expectation: FaqEvaluationExpectation;
    expected_text: string | null;
    item_id: string | null;
    last_passed: boolean | null;
  },
  item: FaqEvaluatedItem | null,
): FaqRoundQuestion {
  const expected = questionExpects(question, item);
  return {
    question_id: question.id,
    text: question.text,
    expect: expected.expect,
    reference:
      expected.reference === null
        ? null
        : cutText(expected.reference, KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH),
    item_id: question.item_id,
    passed_before: question.last_passed,
  };
}

/**
 * Where the result of a round does not agree with its round, or null when it
 * does. The result has one entry for each question the round was asked with,
 * no question twice (two ids that differ only in the case of their letters
 * are the same question), and a full round evaluates every one of them: only
 * a review round may leave a question as it was. `issue` is a short code and
 * `field` a path: never a value.
 */
export function roundResultFault(
  round: { mode: FaqEvaluationMode; questionCount: number },
  entries: ReadonlyArray<{ question_id: string; evaluated: boolean }>,
): { issue: string; field: string } | null {
  if (entries.length !== round.questionCount) return { issue: "question_count", field: "results" };
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const id = entry.question_id.toLowerCase();
    if (seen.has(id)) return { issue: "repeated_question", field: `results.${index}.question_id` };
    seen.add(id);
    if (round.mode === "full" && !entry.evaluated) {
      return { issue: "not_evaluated", field: `results.${index}.evaluated` };
    }
  }
  return null;
}

/**
 * One question of a round, as its totals count it: whether it passed before
 * the round, whether the round evaluated it, and whether it passed then. The
 * last two are null until the result is written on the row.
 */
export interface FaqRoundRow {
  passed_before: boolean | null;
  evaluated: boolean | null;
  passed: boolean | null;
}

/** What a round adds up to, once its result is applied. */
export interface FaqRoundTotals {
  /** The questions the round evaluated. */
  evaluated_count: number;
  /** Of the questions that had a result before the round, how many passed, and how many there were. */
  passed_before: number;
  measured_before: number;
  /** The same after the round: a question it did not evaluate counts as it was before. */
  passed_after: number;
  measured_after: number;
  /** The questions that passed before the round and fail in it. */
  worsened_count: number;
}

/** The totals of a round, from the rows of its questions. */
export function roundTotals(rows: readonly FaqRoundRow[]): FaqRoundTotals {
  const totals: FaqRoundTotals = {
    evaluated_count: 0,
    passed_before: 0,
    measured_before: 0,
    passed_after: 0,
    measured_after: 0,
    worsened_count: 0,
  };
  for (const row of rows) {
    const evaluated = row.evaluated === true;
    const after = evaluated ? row.passed : row.passed_before;
    if (evaluated) totals.evaluated_count += 1;
    if (row.passed_before !== null) totals.measured_before += 1;
    if (row.passed_before === true) totals.passed_before += 1;
    if (after !== null) totals.measured_after += 1;
    if (after === true) totals.passed_after += 1;
    if (evaluated && row.passed_before === true && row.passed === false) totals.worsened_count += 1;
  }
  return totals;
}

// ----- The confidence of an item -----

/**
 * How far an item can be trusted to be answered well: of the test questions
 * in use that refer to it and have a last result (`measured`), how many
 * passed, and the two as a rate from 0 to 1.
 */
export interface FaqItemConfidence {
  passed: number;
  measured: number;
  rate: number;
}

/** A rate is rounded to this many decimal places. */
export const FAQ_CONFIDENCE_RATE_DECIMALS = 4;

/**
 * The confidence of an item, or null when there is none to show: the item is
 * archived, it has no published version (the AI answers nothing from it), or
 * none of its questions in use was measured.
 */
export function itemConfidence(v: {
  archived: boolean;
  /** Whether the item has a published version. */
  published: boolean;
  measured: number;
  passed: number;
}): FaqItemConfidence | null {
  if (v.archived || !v.published || v.measured <= 0) return null;
  const scale = 10 ** FAQ_CONFIDENCE_RATE_DECIMALS;
  return {
    passed: v.passed,
    measured: v.measured,
    rate: Math.round((v.passed / v.measured) * scale) / scale,
  };
}

// ----- Whether the last results are of what is published now -----

/**
 * Whether the last results of the questions are of what the organization has
 * published now: null while no round's results are held; otherwise whether
 * the content version those results correspond to is the current one.
 */
export function resultsCurrent(v: {
  resultsRunId: string | null;
  resultsContentVersion: number | null;
  contentVersion: number;
}): boolean | null {
  if (v.resultsRunId === null) return null;
  return v.resultsContentVersion === v.contentVersion;
}

// ----- The evaluation of a change -----

/**
 * Why no round was made for a version when it went to review: the
 * organization had its day's review rounds (`limit`), or the requests that
 * call a model were turned off (`ai_disabled`).
 */
export type FaqEvaluationSkip = "limit" | "ai_disabled";
export const FAQ_EVALUATION_SKIPS: readonly FaqEvaluationSkip[] = ["limit", "ai_disabled"];

/**
 * A pending change as a review round lays it over what is published: the
 * content its item would have if the change were published. The version is
 * in review and has an answer.
 */
export interface FaqReviewChange {
  item_id: string;
  version_id: string;
  question: string;
  answer: string;
  keywords: string[];
  category: string | null;
  sensitive: boolean;
}

/**
 * The item a review round holds a question against: with a change of the
 * item in the round, its version in review, whatever is published of it;
 * without one, the item as it is published.
 */
export function evaluatedItemOver(
  published: FaqEvaluatedItem | null,
  change: Pick<FaqReviewChange, "answer" | "sensitive"> | undefined,
): FaqEvaluatedItem | null {
  if (change === undefined) return published;
  return { archived: false, version: { answer: change.answer, sensitive: change.sensitive } };
}

/**
 * The round that evaluated a version when it went to review, as the version
 * is read with it: the round's own row and what its request says of it.
 */
export interface FaqVersionRound {
  id: string;
  /** Where the round's request stands. */
  state: FaqAiState;
  /** Why the request failed: a short code, never a message. */
  error_code: string | null;
  /** The one version the request is about; null when the round carried several changes. */
  version_id: string | null;
  /** The organization's content version when the round was asked for. */
  content_version: number;
  /** What the result brought; all null until it is applied. */
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
}

/**
 * Where the evaluation of a version stands: its round is on its way
 * (`running`), ended with a result (`done`) or without one (`failed`), or no
 * round was made and the version says why (`skipped`).
 */
export type FaqVersionEvaluationState = "running" | "done" | "failed" | "skipped";
export const FAQ_VERSION_EVALUATION_STATES: readonly FaqVersionEvaluationState[] = [
  "running",
  "done",
  "failed",
  "skipped",
];

/** What a version shows of its evaluation. Counts and codes: never a text. */
export interface FaqVersionEvaluation {
  state: FaqVersionEvaluationState;
  /** Why no round was made; null when one was. */
  skip: FaqEvaluationSkip | null;
  run_id: string | null;
  /** The code of the round's request when it failed. */
  error_code: string | null;
  /** The totals of the round; null unless it is done. */
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
}

/**
 * What a version shows of its evaluation, from what it records (`skip`) and
 * the round it is read with; null when it has neither a round nor a reason.
 *
 * | The version has          | state     | the six numbers |
 * |--------------------------|-----------|-----------------|
 * | a round, request queued  | `running` | null            |
 * | a round, request done    | `done`    | the round's     |
 * | a round, request failed  | `failed`  | null            |
 * | no round, and a reason   | `skipped` | null            |
 * | neither                  | (null)    |                 |
 */
export function versionEvaluation(v: {
  skip: FaqEvaluationSkip | null;
  round: FaqVersionRound | null;
}): FaqVersionEvaluation | null {
  const { round } = v;
  const none = {
    evaluated_count: null,
    passed_before: null,
    measured_before: null,
    passed_after: null,
    measured_after: null,
    worsened_count: null,
  };
  if (round === null) {
    if (v.skip === null) return null;
    return { state: "skipped", skip: v.skip, run_id: null, error_code: null, ...none };
  }
  if (round.state === "done") {
    return {
      state: "done",
      skip: null,
      run_id: round.id,
      error_code: null,
      evaluated_count: round.evaluated_count,
      passed_before: round.passed_before,
      measured_before: round.measured_before,
      passed_after: round.passed_after,
      measured_after: round.measured_after,
      worsened_count: round.worsened_count,
    };
  }
  const failed = round.state === "failed";
  return {
    state: failed ? "failed" : "running",
    skip: null,
    run_id: round.id,
    error_code: failed ? round.error_code : null,
    ...none,
  };
}

/**
 * What the evaluation of a change asks to be confirmed before the change is
 * published: its round is still on its way (`running`), ended without a
 * result (`failed`), shows a question that got worse (`worse`), or never ran
 * (`missing`).
 */
export type FaqPublishGateState = "running" | "failed" | "worse" | "missing";
export const FAQ_PUBLISH_GATE_STATES: readonly FaqPublishGateState[] = [
  "running",
  "failed",
  "worse",
  "missing",
];

/** The questions that got worse a refusal and an audit event name, at most. */
export const FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX = 50;

/** What a publication is asked to confirm: ids and counts, never a text. */
export interface FaqPublishGate {
  state: FaqPublishGateState;
  /** The round of the version; null when it has none. */
  run_id: string | null;
  /** The questions that passed before the round and fail in it; 0 unless `worse`. */
  worsened_count: number;
}

/**
 * What a publication refused for want of a confirmation says: what is asked
 * to be confirmed, and the questions that got worse, by their ids, at most
 * `FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX` (empty unless `worse`).
 */
export interface FaqPublishRefusal extends FaqPublishGate {
  question_ids: string[];
}

/**
 * What the evaluation of the version being published asks to be confirmed,
 * from the round the version is read with (null when it has none, whatever
 * reason it records); null when nothing is asked.
 *
 * | The round                      | Asked     |
 * |--------------------------------|-----------|
 * | none                           | `missing` |
 * | its request is queued          | `running` |
 * | its request failed             | `failed`  |
 * | done, a question got worse     | `worse`   |
 * | done, nothing worse            | nothing   |
 *
 * Whether anything is asked at all (the requests that call a model turned
 * on, a test question in use) is the caller's to say first.
 */
export function publishGate(
  round: Pick<FaqVersionRound, "id" | "state" | "worsened_count"> | null,
): FaqPublishGate | null {
  if (round === null) return { state: "missing", run_id: null, worsened_count: 0 };
  if (round.state === "queued") return { state: "running", run_id: round.id, worsened_count: 0 };
  if (round.state === "failed") return { state: "failed", run_id: round.id, worsened_count: 0 };
  const worsened = round.worsened_count ?? 0;
  return worsened > 0 ? { state: "worse", run_id: round.id, worsened_count: worsened } : null;
}

/**
 * Whether the round of a version that is being published is one a
 * publication can promote: it is done, and its request is about this version
 * and no other (the round carried this change alone).
 */
export function promotableRound(
  versionId: string,
  round: Pick<FaqVersionRound, "state" | "version_id"> | null,
): boolean {
  return (
    round !== null &&
    round.state === "done" &&
    round.version_id !== null &&
    round.version_id.toLowerCase() === versionId.toLowerCase()
  );
}

/**
 * What a publication promotes of the round of the version it published. The
 * round measured what is published with this change on top; once the change
 * is published, and nothing else was meanwhile, that is what is published.
 *
 * Promoted when the round is one a publication can promote
 * (`promotableRound`), it was asked at the content version the publication
 * found (`before.content_version`), and the publication's own step is the
 * only one since (`after` is that version plus one). Then each question the
 * round evaluated takes its result as its last one, and, when the last
 * results were of what was published before (`results_content_version`
 * equal to that content version), they stay current
 * (`resultsStayCurrent`).
 *
 * A round that shows questions got worse is promoted like any other: those
 * questions then show as failed.
 */
export function roundPromotion(v: {
  /** The version that was published. */
  versionId: string;
  round: Pick<FaqVersionRound, "state" | "version_id" | "content_version"> | null;
  /** The organization's state as the publication found it, before raising the content version. */
  before: { content_version: number; results_content_version: number | null };
  /** The content version the publication raised it to. */
  after: number;
}): { promoted: false } | { promoted: true; resultsStayCurrent: boolean } {
  const { round, before } = v;
  if (round === null || !promotableRound(v.versionId, round)) return { promoted: false };
  if (round.content_version !== before.content_version) return { promoted: false };
  if (v.after !== before.content_version + 1) return { promoted: false };
  return {
    promoted: true,
    resultsStayCurrent: before.results_content_version === before.content_version,
  };
}
