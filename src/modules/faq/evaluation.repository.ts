/**
 * Repository — the evaluation of an organization's FAQ: its test questions
 * (`faq_evaluation_questions`), what a generation of them reads and leaves
 * behind, its rounds (`faq_evaluation_runs`, one row of
 * `faq_evaluation_results` per question of a round) and the content version
 * of what it has published (`faq_evaluation_state`). Parameterized SQL
 * through the handle it is given (no static @db import — flat-dist alias
 * gate). Every query filters by `organization_id`.
 *
 * A round is the AI request of the same id (`faq_ai_requests`, kind
 * `evaluation`): its state, who asked, its deadline and what the model
 * consumed are the request's, and are read with it.
 *
 * The answers of the AI and the sentences of the judge are the
 * organization's content. They are written on the rows of
 * `faq_evaluation_results` and read from there, and travel as query
 * parameters: a caller that logs a failure of one of these writes logs its
 * SQLSTATE, never the error itself.
 *
 * The functions take a database or transaction handle first: the service
 * runs every write inside one transaction, under the organization's FAQ lock
 * (`lockFaqOrganization`, `repository.ts`), which is what makes a count and
 * the write that depends on it run one after the other.
 *
 * A question is read with the item it refers to as it stands now: the
 * question of the item's head version (for display), whether the item is
 * archived, and its published version, which is what a round over what is
 * published evaluates. A question with no item has none of it.
 *
 * A raw query returns a timestamptz column as the driver's text: every row
 * is converted here, so the row types hold `Date`.
 */

import { sql, type SQL } from "drizzle-orm";

import { errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

import type {
  FaqEvaluationExpect,
  FaqEvaluationExpectation,
  FaqEvaluationHandoffCause,
  FaqEvaluationMode,
  FaqEvaluationOrigin,
  FaqEvaluationOutcome,
  FaqEvaluationResultFilter,
  FaqEvaluationTrigger,
  FaqRoundRow,
  FaqRoundTotals,
} from "./evaluation-policy.js";
import type { FaqAiState, FaqAuthorType } from "./policy.js";
import { isFaqId, type FaqAuthorRef, type FaqDbOrTx } from "./repository.js";

type Raw = Record<string, unknown>;

/** The item a test question refers to, as it stands now. */
export interface FaqEvaluationQuestionItem {
  /** The question of the item's head version: the pending one; without one, the published; without one, the latest. */
  question: string;
  archived: boolean;
  /** The item's published version: what the AI answers from today. Null when it has none. */
  published: { answer: string | null; sensitive: boolean } | null;
}

/** A test question as `faq_evaluation_questions` stores it, with the item it refers to. */
export interface FaqEvaluationQuestionRow {
  id: string;
  organization_id: string;
  text: string;
  /** The text trimmed, inner whitespace collapsed, lower-cased: unique in the organization. */
  text_key: string;
  expectation: FaqEvaluationExpectation;
  item_id: string | null;
  expected_text: string | null;
  origin: FaqEvaluationOrigin;
  active: boolean;
  /** The last result of the question; all four null until it is measured. */
  last_run_id: string | null;
  last_passed: boolean | null;
  last_outcome: FaqEvaluationOutcome | null;
  last_evaluated_at: Date | null;
  created_by_type: FaqAuthorType;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
  /** Null when the question refers to no item. */
  item: FaqEvaluationQuestionItem | null;
}

/** The fields of a question that a creation or a change writes. */
export interface FaqEvaluationQuestionFields {
  text: string;
  textKey: string;
  expectation: FaqEvaluationExpectation;
  itemId: string | null;
  expectedText: string | null;
  active: boolean;
}

export interface FaqEvaluationQuestionFilterValues {
  active?: boolean;
  origin?: FaqEvaluationOrigin;
  item_id?: string;
  result?: FaqEvaluationResultFilter;
  q?: string;
}

/** A test question as a generation counts it: its text, what it refers to and whether it is in use. */
export interface FaqEvaluationQuestionRef {
  text: string;
  item_id: string | null;
  expectation: FaqEvaluationExpectation;
  active: boolean;
}

/** An item that is not archived, with what says whether a generation may write about it. */
export interface FaqGenerationItemRow {
  item_id: string;
  /** When the item was last changed. */
  updated_at: Date;
  published_version_id: string | null;
  pending: { version_id: string; state: "draft" | "in_review"; has_answer: boolean } | null;
}

/** What a generation is told about an item: the text of one of its versions. */
export interface FaqGenerationContentRow {
  version_id: string;
  item_id: string;
  question: string;
  /** Cut by the database to the length asked for; null when the version has none. */
  answer: string | null;
  sensitive: boolean;
}

/** An evaluation round, as `faq_evaluation_runs` stores it. Its id is the id of its AI request. */
export interface FaqEvaluationRoundRow {
  id: string;
  organization_id: string;
  mode: FaqEvaluationMode;
  trigger: FaqEvaluationTrigger;
  /** The organization's content version when the round was asked for. */
  content_version: number;
  /** How many questions the round was asked with. */
  question_count: number;
  /** What the result brought; all null until it is applied. */
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
  /** The agent profile that answered, and the models that answered and judged. */
  profile: string | null;
  answer_model: string | null;
  judge_model: string | null;
  created_at: Date;
}

/**
 * A round as an answer shows it: the round, what its request says of it
 * (where it stands, who asked, its deadline, what the model consumed) and
 * the organization's content version now.
 */
export interface FaqEvaluationRunRow extends FaqEvaluationRoundRow {
  state: FaqAiState;
  /** Why the request failed: a short code, never a message. */
  error_code: string | null;
  requested_by_type: FaqAuthorType;
  requested_by_id: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd_micros: number | null;
  model: string | null;
  deadline_at: Date;
  finished_at: Date | null;
  /** What the organization's content version is now; 0 when nothing was ever published. */
  current_content_version: number;
}

/** What a round is opened with for one question. */
export interface FaqEvaluationResultInsert {
  questionId: string;
  expect: FaqEvaluationExpect;
  /** The question's last result at that moment; null when it had none. */
  passedBefore: boolean | null;
}

/** What the result of a round says of one question. `reason` and `answer` are content. */
export interface FaqEvaluationResultFill {
  question_id: string;
  evaluated: boolean;
  outcome: FaqEvaluationOutcome | null;
  handoff_cause: FaqEvaluationHandoffCause | null;
  passed: boolean | null;
  judged: boolean;
  reason: string | null;
  answer: string | null;
  retrieved_item_ids: readonly string[];
  reference_retrieved: boolean | null;
  best_score: number | null;
}

/** One question of a round, with its result and the question as it is now. */
export interface FaqEvaluationResultRow {
  question_id: string;
  expect: FaqEvaluationExpect;
  passed_before: boolean | null;
  /** Null until the result of the round is written. */
  evaluated: boolean | null;
  outcome: FaqEvaluationOutcome | null;
  handoff_cause: FaqEvaluationHandoffCause | null;
  passed: boolean | null;
  judged: boolean | null;
  reason: string | null;
  answer: string | null;
  retrieved_item_ids: string[];
  reference_retrieved: boolean | null;
  best_score: number | null;
  question: {
    text: string;
    expectation: FaqEvaluationExpectation;
    item_id: string | null;
    active: boolean;
  };
}

export interface FaqEvaluationRunFilterValues {
  mode?: FaqEvaluationMode;
}

/** What the summary of the FAQ reads of the evaluation, in one statement. */
export interface FaqEvaluationSummaryRow {
  /** The questions in use; of them, the ones with a last result, and the ones that passed. */
  active_questions: number;
  measured: number;
  passed: number;
  /** The organization's content version now; 0 when nothing was ever published. */
  content_version: number;
  /** The content version and the round the questions' last results are of. */
  results_content_version: number | null;
  results_run_id: string | null;
  /** The full round that was done most recently. */
  last_full_run: { id: string; completed_at: Date; passed: number; measured: number } | null;
  /** The full round on its way, and the generation of test questions on its way. */
  queued_full_run_id: string | null;
  queued_generation_id: string | null;
}

// ----- Row conversion -----

function asDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (value === null || value === undefined || Number.isNaN(date.getTime())) {
    throw errors.internal("faq evaluation: unexpected timestamp value");
  }
  return date;
}

function asDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : asDate(value);
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function booleanOrNull(value: unknown): boolean | null {
  return value === null || value === undefined ? null : value === true;
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function toRoundRow(row: unknown): FaqEvaluationRoundRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    mode: String(r["mode"]) as FaqEvaluationMode,
    trigger: String(r["trigger"]) as FaqEvaluationTrigger,
    content_version: Number(r["content_version"]),
    question_count: Number(r["question_count"]),
    evaluated_count: numberOrNull(r["evaluated_count"]),
    passed_before: numberOrNull(r["passed_before"]),
    measured_before: numberOrNull(r["measured_before"]),
    passed_after: numberOrNull(r["passed_after"]),
    measured_after: numberOrNull(r["measured_after"]),
    worsened_count: numberOrNull(r["worsened_count"]),
    profile: textOrNull(r["profile"]),
    answer_model: textOrNull(r["answer_model"]),
    judge_model: textOrNull(r["judge_model"]),
    created_at: asDate(r["created_at"]),
  };
}

function toRunRow(row: unknown): FaqEvaluationRunRow | null {
  const round = toRoundRow(row);
  if (!round) return null;
  const r = row as Raw;
  return {
    ...round,
    state: String(r["state"]) as FaqAiState,
    error_code: textOrNull(r["error_code"]),
    requested_by_type: String(r["requested_by_type"]) as FaqAuthorType,
    requested_by_id: textOrNull(r["requested_by_id"]),
    input_tokens: numberOrNull(r["input_tokens"]),
    output_tokens: numberOrNull(r["output_tokens"]),
    // A 64-bit column: the driver hands it as text.
    cost_usd_micros: numberOrNull(r["cost_usd_micros"]),
    model: textOrNull(r["model"]),
    deadline_at: asDate(r["deadline_at"]),
    finished_at: asDateOrNull(r["finished_at"]),
    current_content_version: Number(r["current_content_version"] ?? 0),
  };
}

function toResultRow(row: unknown): FaqEvaluationResultRow {
  const r = row as Raw;
  const retrieved = r["retrieved_item_ids"];
  if (!Array.isArray(retrieved)) {
    throw errors.internal("faq evaluation: unexpected retrieved items value");
  }
  return {
    question_id: String(r["question_id"]),
    expect: String(r["expect"]) as FaqEvaluationExpect,
    passed_before: booleanOrNull(r["passed_before"]),
    evaluated: booleanOrNull(r["evaluated"]),
    outcome: textOrNull(r["outcome"]) as FaqEvaluationOutcome | null,
    handoff_cause: textOrNull(r["handoff_cause"]) as FaqEvaluationHandoffCause | null,
    passed: booleanOrNull(r["passed"]),
    judged: booleanOrNull(r["judged"]),
    reason: textOrNull(r["reason"]),
    answer: textOrNull(r["answer"]),
    retrieved_item_ids: retrieved.map(String),
    reference_retrieved: booleanOrNull(r["reference_retrieved"]),
    best_score: numberOrNull(r["best_score"]),
    question: {
      text: String(r["question_text"]),
      expectation: String(r["question_expectation"]) as FaqEvaluationExpectation,
      item_id: textOrNull(r["question_item_id"]),
      active: r["question_active"] === true,
    },
  };
}

function toQuestionRow(row: unknown): FaqEvaluationQuestionRow | null {
  if (!row) return null;
  const r = row as Raw;
  const itemId = textOrNull(r["item_id"]);
  const itemQuestion = textOrNull(r["item_question"]);
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    text: String(r["text"]),
    text_key: String(r["text_key"]),
    expectation: String(r["expectation"]) as FaqEvaluationExpectation,
    item_id: itemId,
    expected_text: textOrNull(r["expected_text"]),
    origin: String(r["origin"]) as FaqEvaluationOrigin,
    active: r["active"] === true,
    last_run_id: textOrNull(r["last_run_id"]),
    last_passed: booleanOrNull(r["last_passed"]),
    last_outcome: textOrNull(r["last_outcome"]) as FaqEvaluationOutcome | null,
    last_evaluated_at: asDateOrNull(r["last_evaluated_at"]),
    created_by_type: String(r["created_by_type"]) as FaqAuthorType,
    created_by_id: textOrNull(r["created_by_id"]),
    created_at: asDate(r["created_at"]),
    updated_at: asDate(r["updated_at"]),
    // An item always has a version: without its question there is no item here.
    item:
      itemId === null || itemQuestion === null
        ? null
        : {
            question: itemQuestion,
            archived: r["item_archived"] === true,
            published:
              textOrNull(r["item_published_version_id"]) === null
                ? null
                : {
                    answer: textOrNull(r["item_published_answer"]),
                    sensitive: r["item_published_sensitive"] === true,
                  },
          },
  };
}

function uuidArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::uuid[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::uuid[]`;
}

/**
 * The organization's questions, each with the item it refers to as it stands
 * now. The unique indexes allow at most one published version per item, so
 * the joins never multiply rows.
 */
function questionsOf(organizationId: string): SQL {
  return sql`SELECT q.id, q.organization_id, q.text, q.text_key, q.expectation, q.item_id,
                    q.expected_text, q.origin, q.active, q.last_run_id, q.last_passed,
                    q.last_outcome, q.last_evaluated_at, q.created_by_type, q.created_by_id,
                    q.created_at, q.updated_at,
                    (i.archived_at IS NOT NULL) AS item_archived,
                    h.question AS item_question,
                    pub.id AS item_published_version_id,
                    pub.answer AS item_published_answer,
                    pub.sensitive AS item_published_sensitive
               FROM faq_evaluation_questions q
               LEFT JOIN faq_items i
                 ON i.id = q.item_id AND i.organization_id = q.organization_id
               LEFT JOIN faq_item_versions pub
                 ON pub.item_id = i.id AND pub.organization_id = i.organization_id
                AND pub.state = 'published'
               LEFT JOIN LATERAL (
                 SELECT v.question
                   FROM faq_item_versions v
                  WHERE v.item_id = i.id AND v.organization_id = i.organization_id
                  ORDER BY CASE WHEN v.state IN ('draft', 'in_review') THEN 0
                                WHEN v.state = 'published' THEN 1
                                ELSE 2 END,
                           v.number DESC
                  LIMIT 1
               ) h ON true
              WHERE q.organization_id = ${organizationId}`;
}

// ----- One question -----

/**
 * The organization's question with the item it refers to, or null when the
 * organization has no such question. With `forUpdate`, the question's row is
 * locked until the caller's transaction ends, before it is read.
 */
export async function readFaqEvaluationQuestion(
  db: FaqDbOrTx,
  organizationId: string,
  questionId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<FaqEvaluationQuestionRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(questionId)) return null;
  if (opts.forUpdate) {
    const locked = await db.execute(
      sql`SELECT id FROM faq_evaluation_questions
           WHERE organization_id = ${organizationId} AND id = ${questionId}
             FOR UPDATE`,
    );
    if (locked.rows.length === 0) return null;
  }
  const res = await db.execute(sql`${questionsOf(organizationId)} AND q.id = ${questionId}`);
  return toQuestionRow(res.rows[0]);
}

/**
 * The id of the organization's question with this `text_key`, or null: the
 * one a creation or a change of text would repeat.
 */
export async function findFaqEvaluationQuestionIdByKey(
  db: FaqDbOrTx,
  organizationId: string,
  textKey: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT id FROM faq_evaluation_questions
         WHERE organization_id = ${organizationId} AND text_key = ${textKey}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

/** How many questions of the organization are in use. */
export async function countActiveFaqEvaluationQuestions(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_evaluation_questions
         WHERE organization_id = ${organizationId} AND active`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

/**
 * Which of these items are the organization's, archived or not. An id that
 * is not a UUID names no item.
 */
export async function findFaqItemsOfOrganization(
  db: FaqDbOrTx,
  organizationId: string,
  itemIds: readonly string[],
): Promise<Set<string>> {
  const ids = itemIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return new Set();
  const res = await db.execute(
    sql`SELECT id FROM faq_items
         WHERE organization_id = ${organizationId} AND id = ANY(${uuidArray(ids)})`,
  );
  return new Set(res.rows.map((row) => String((row as Raw)["id"])));
}

// ----- Writes -----

/**
 * Inserts a question, unless the organization already has one with the same
 * `text_key`: the unique index decides, in the statement itself, so two
 * writers never both insert it. Returns whether it was inserted.
 */
export async function insertFaqEvaluationQuestion(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    fields: FaqEvaluationQuestionFields;
    origin: FaqEvaluationOrigin;
    createdBy: FaqAuthorRef;
  },
): Promise<boolean> {
  const f = v.fields;
  const res = await db.execute(
    sql`INSERT INTO faq_evaluation_questions
          (id, organization_id, text, text_key, expectation, item_id, expected_text, origin,
           active, created_by_type, created_by_id)
        VALUES (${v.id}, ${v.organizationId}, ${f.text}, ${f.textKey}, ${f.expectation},
                ${f.itemId}, ${f.expectedText}, ${v.origin}, ${f.active}, ${v.createdBy.type},
                ${v.createdBy.id})
        ON CONFLICT (organization_id, text_key) DO NOTHING
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Sets the fields of the organization's question. With `eraseLastResult`,
 * its last result goes in the same statement: the four columns together, as
 * the table requires. Returns whether a question was updated.
 */
export async function updateFaqEvaluationQuestion(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    questionId: string;
    fields: FaqEvaluationQuestionFields;
    eraseLastResult: boolean;
  },
): Promise<boolean> {
  const f = v.fields;
  const erase = v.eraseLastResult
    ? sql`last_run_id = NULL, last_passed = NULL, last_outcome = NULL,
               last_evaluated_at = NULL, `
    : sql``;
  const res = await db.execute(
    sql`UPDATE faq_evaluation_questions
           SET text = ${f.text}, text_key = ${f.textKey}, expectation = ${f.expectation},
               item_id = ${f.itemId}, expected_text = ${f.expectedText}, active = ${f.active},
               ${erase}updated_at = now()
         WHERE organization_id = ${v.organizationId} AND id = ${v.questionId}
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- The list -----

/**
 * A page of the organization's questions, the newest first, and how many
 * there are in all with the same filters. `q` matches a part of the text,
 * case-insensitively, with `%`, `_` and `\` taken literally. `result`
 * filters by the last result: it passed, it failed, or the question was
 * never measured.
 */
export async function listFaqEvaluationQuestionsPage(
  db: FaqDbOrTx,
  organizationId: string,
  filters: FaqEvaluationQuestionFilterValues,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqEvaluationQuestionRow[]; total: number }> {
  const conditions: SQL[] = [];
  if (filters.active !== undefined) conditions.push(sql`q.active = ${filters.active}`);
  if (filters.origin !== undefined) conditions.push(sql`q.origin = ${filters.origin}`);
  if (filters.item_id !== undefined) conditions.push(sql`q.item_id = ${filters.item_id}`);
  if (filters.result === "passed") conditions.push(sql`q.last_passed IS TRUE`);
  if (filters.result === "failed") conditions.push(sql`q.last_passed IS FALSE`);
  if (filters.result === "unmeasured") conditions.push(sql`q.last_passed IS NULL`);
  if (filters.q !== undefined) {
    conditions.push(sql`q.text ILIKE ${containsPattern(filters.q)} ESCAPE '\\'`);
  }
  // Each one after the organization's own condition; none leaves the text as it is.
  const filter = sql.join(conditions.map((condition) => sql` AND ${condition}`));

  const res = await db.execute(
    sql`${questionsOf(organizationId)}${filter}
         ORDER BY q.created_at DESC, q.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_evaluation_questions q
         WHERE q.organization_id = ${organizationId}${filter}`,
  );
  return {
    rows: res.rows
      .map(toQuestionRow)
      .filter((row): row is FaqEvaluationQuestionRow => row !== null),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

// ----- What a generation reads -----

/**
 * Every question of the organization as a generation counts it, active or
 * not, the newest first: its text, the item it refers to, what it expects
 * and whether it is in use.
 */
export async function listFaqEvaluationQuestionRefs(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqEvaluationQuestionRef[]> {
  const res = await db.execute(
    sql`SELECT text, item_id, expectation, active
          FROM faq_evaluation_questions
         WHERE organization_id = ${organizationId}
         ORDER BY created_at DESC, id DESC`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      text: String(r["text"]),
      item_id: textOrNull(r["item_id"]),
      expectation: String(r["expectation"]) as FaqEvaluationExpectation,
      active: r["active"] === true,
    };
  });
}

/**
 * The organization's items that are not archived and have a published
 * version or a pending one in review, each with when it was last changed,
 * its published version and its pending one (with its state and whether it
 * has an answer): what says whether a generation may write about the item,
 * and from which version. No text is read here.
 */
export async function listFaqGenerationItems(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqGenerationItemRow[]> {
  const res = await db.execute(
    sql`SELECT i.id AS item_id, i.updated_at,
               pub.id AS published_version_id,
               pen.id AS pending_version_id,
               pen.state AS pending_state,
               (pen.answer IS NOT NULL) AS pending_has_answer
          FROM faq_items i
          LEFT JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
          LEFT JOIN faq_item_versions pen
            ON pen.item_id = i.id AND pen.organization_id = i.organization_id
           AND pen.state IN ('draft', 'in_review')
         WHERE i.organization_id = ${organizationId}
           AND i.archived_at IS NULL
           AND (pub.id IS NOT NULL OR pen.state = 'in_review')
         ORDER BY i.id`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    const pendingId = textOrNull(r["pending_version_id"]);
    return {
      item_id: String(r["item_id"]),
      updated_at: asDate(r["updated_at"]),
      published_version_id: textOrNull(r["published_version_id"]),
      pending:
        pendingId === null
          ? null
          : {
              version_id: pendingId,
              state: String(r["pending_state"]) as "draft" | "in_review",
              has_answer: r["pending_has_answer"] === true,
            },
    };
  });
}

/**
 * The text of these versions of the organization: the question, the answer
 * cut to `answerMax` characters, and the mark of a sensitive subject. One
 * row per version found.
 */
export async function readFaqGenerationContents(
  db: FaqDbOrTx,
  organizationId: string,
  versionIds: readonly string[],
  answerMax: number,
): Promise<FaqGenerationContentRow[]> {
  const ids = versionIds.filter(isFaqId);
  if (ids.length === 0) return [];
  const res = await db.execute(
    sql`SELECT v.id AS version_id, v.item_id, v.question, left(v.answer, ${answerMax}) AS answer,
               v.sensitive
          FROM faq_item_versions v
         WHERE v.organization_id = ${organizationId} AND v.id = ANY(${uuidArray(ids)})`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      version_id: String(r["version_id"]),
      item_id: String(r["item_id"]),
      question: String(r["question"]),
      answer: textOrNull(r["answer"]),
      sensitive: r["sensitive"] === true,
    };
  });
}

// ----- What a generation leaves on its request -----

/**
 * Writes on a generation that was done what became of the questions it
 * brought: counts, never a text. Only a done request of that organization
 * and kind is written. Returns whether one was.
 */
export async function keepFaqGenerationCounts(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    requestId: string;
    counts: { written: number; inserted: number; skipped: number; dropped: number };
  },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_ai_requests
           SET result_json = ${JSON.stringify(v.counts)}::jsonb
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.requestId}
           AND kind = 'generate_questions'
           AND state = 'done'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- The content version of what is published -----
//
// `faq_evaluation_state` has one row per organization, written the first
// time something of it is published or a round's results are held. An
// organization with no row is at content version 0, with no results.

/** The organization's content version now; 0 when it has no row yet. */
export async function readFaqContentVersion(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT content_version FROM faq_evaluation_state
         WHERE organization_id = ${organizationId}`,
  );
  return Number((res.rows[0] as { content_version: number } | undefined)?.content_version ?? 0);
}

/** What `faq_evaluation_state` holds of an organization. */
export interface FaqEvaluationStateRow {
  /** The organization's content version now; 0 when nothing was ever published. */
  content_version: number;
  /** The content version and the round the questions' last results are of; null while there are none. */
  results_content_version: number | null;
  results_run_id: string | null;
}

/**
 * The organization's state: its content version, and which content version
 * and round the questions' last results are of. An organization with no row
 * yet is at content version 0, with no results.
 */
export async function readFaqEvaluationState(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqEvaluationStateRow> {
  const res = await db.execute(
    sql`SELECT content_version, results_content_version, results_run_id
          FROM faq_evaluation_state
         WHERE organization_id = ${organizationId}`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  return {
    content_version: Number(r["content_version"] ?? 0),
    results_content_version: numberOrNull(r["results_content_version"]),
    results_run_id: textOrNull(r["results_run_id"]),
  };
}

/**
 * Adds 1 to the organization's content version, now: what it has published
 * changed. One statement, which inserts the organization's row at version 1
 * when it has none. Called in the transaction of the write that changed it;
 * it touches no item. Returns the new version.
 */
export async function bumpFaqContentVersion(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<number> {
  const res = await db.execute(
    sql`INSERT INTO faq_evaluation_state (organization_id, content_version, content_changed_at)
        VALUES (${organizationId}, 1, now())
        ON CONFLICT (organization_id) DO UPDATE
           SET content_version = faq_evaluation_state.content_version + 1,
               content_changed_at = now(),
               updated_at = now()
     RETURNING content_version`,
  );
  const row = res.rows[0] as { content_version: number } | undefined;
  if (!row) throw errors.internal("faq evaluation: the content version did not come back");
  return Number(row.content_version);
}

/**
 * Records which content version and which round the questions' last results
 * are of. One statement, which inserts the organization's row (at content
 * version 0) when it has none.
 */
export async function setFaqEvaluationResultsVersion(
  db: FaqDbOrTx,
  v: { organizationId: string; contentVersion: number; runId: string },
): Promise<void> {
  await db.execute(
    sql`INSERT INTO faq_evaluation_state
          (organization_id, results_content_version, results_run_id)
        VALUES (${v.organizationId}, ${v.contentVersion}, ${v.runId})
        ON CONFLICT (organization_id) DO UPDATE
           SET results_content_version = EXCLUDED.results_content_version,
               results_run_id = EXCLUDED.results_run_id,
               updated_at = now()`,
  );
}

// ----- Opening a round -----

const ROUND_SELECT = sql`id, organization_id, mode, "trigger", content_version, question_count,
                         evaluated_count, passed_before, measured_before, passed_after,
                         measured_after, worsened_count, profile, answer_model, judge_model,
                         created_at`;

/**
 * How many rounds of that mode the organization asked for in the last
 * `windowSeconds`, whatever became of them, when the oldest of them was
 * asked for, and the database's clock: what the limit of such rounds is
 * decided with. With `trigger`, only the rounds that one made run; without
 * it, the rounds of the mode whatever made them run.
 */
export async function countFaqEvaluationRunsInWindow(
  db: FaqDbOrTx,
  organizationId: string,
  v: { mode: FaqEvaluationMode; trigger?: FaqEvaluationTrigger; windowSeconds: number },
): Promise<{ count: number; oldest: Date | null; now: Date }> {
  const trigger = v.trigger === undefined ? sql`` : sql` AND "trigger" = ${v.trigger}`;
  const res = await db.execute(
    sql`SELECT count(*)::int AS n, min(created_at) AS oldest, now() AS now
          FROM faq_evaluation_runs
         WHERE organization_id = ${organizationId}
           AND mode = ${v.mode}${trigger}
           AND created_at > now() - make_interval(secs => ${v.windowSeconds})`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  return {
    count: Number(r["n"] ?? 0),
    oldest: asDateOrNull(r["oldest"]),
    now: asDate(r["now"]),
  };
}

/**
 * Whether the organization has a round of that mode whose request is still
 * on the queue, whatever made it run.
 */
export async function hasQueuedFaqEvaluationRun(
  db: FaqDbOrTx,
  organizationId: string,
  mode: FaqEvaluationMode,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok
          FROM faq_evaluation_runs r
          JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id
         WHERE r.organization_id = ${organizationId}
           AND r.mode = ${mode}
           AND a.state = 'queued'
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/**
 * The organization's questions in use, the oldest first, each with the item
 * it refers to as it stands, at most `limit`: what a round over what is
 * published asks.
 */
export async function listActiveFaqEvaluationQuestions(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<FaqEvaluationQuestionRow[]> {
  const res = await db.execute(
    sql`${questionsOf(organizationId)} AND q.active
         ORDER BY q.created_at, q.id
         LIMIT ${limit}`,
  );
  return res.rows.map(toQuestionRow).filter((row): row is FaqEvaluationQuestionRow => row !== null);
}

/**
 * Inserts a round, with the id of its AI request, which was inserted before
 * it in the same transaction.
 */
export async function insertFaqEvaluationRun(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    mode: FaqEvaluationMode;
    trigger: FaqEvaluationTrigger;
    contentVersion: number;
    questionCount: number;
  },
): Promise<FaqEvaluationRoundRow> {
  const res = await db.execute(
    sql`INSERT INTO faq_evaluation_runs
          (id, organization_id, mode, "trigger", content_version, question_count)
        VALUES (${v.id}, ${v.organizationId}, ${v.mode}, ${v.trigger}, ${v.contentVersion},
                ${v.questionCount})
     RETURNING ${ROUND_SELECT}`,
  );
  const row = toRoundRow(res.rows[0]);
  if (!row) throw errors.internal("faq evaluation: the round that was inserted did not come back");
  return row;
}

/**
 * Inserts the rows of a round, one per question it is asked with, in one
 * statement: what is expected of each, and its last result at that moment.
 * Everything a result brings stays empty until it arrives. An empty list
 * sends nothing to the database.
 */
export async function insertFaqEvaluationResults(
  db: FaqDbOrTx,
  v: { organizationId: string; runId: string; rows: readonly FaqEvaluationResultInsert[] },
): Promise<void> {
  if (v.rows.length === 0) return;
  const values = v.rows.map(
    (row) =>
      sql`(${v.runId}, ${row.questionId}, ${v.organizationId}, ${row.expect}, ${row.passedBefore})`,
  );
  await db.execute(
    sql`INSERT INTO faq_evaluation_results
          (run_id, question_id, organization_id, expect, passed_before)
        VALUES ${sql.join(values, sql`, `)}`,
  );
}

// ----- Applying the result of a round -----

/** The organization's round with this id, or null. */
export async function readFaqEvaluationRound(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
): Promise<FaqEvaluationRoundRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(runId)) return null;
  const res = await db.execute(
    sql`SELECT ${ROUND_SELECT} FROM faq_evaluation_runs
         WHERE organization_id = ${organizationId} AND id = ${runId}`,
  );
  return toRoundRow(res.rows[0]);
}

/**
 * Writes what the result of a round says of each question on the question's
 * row of the round, in one statement. An entry whose row is not there any
 * more (its question went with its item, or was changed while the round ran)
 * writes nothing. Returns the questions whose row was written. An empty list
 * sends nothing to the database.
 */
export async function fillFaqEvaluationResults(
  db: FaqDbOrTx,
  v: { organizationId: string; runId: string; entries: readonly FaqEvaluationResultFill[] },
): Promise<string[]> {
  if (v.entries.length === 0) return [];
  // Every value is cast: a row of VALUES has no column to take its type from.
  const values = v.entries.map(
    (e) =>
      sql`(${e.question_id}::uuid, ${e.evaluated}::boolean, ${e.outcome}::text,
           ${e.handoff_cause}::text, ${e.passed}::boolean, ${e.judged}::boolean,
           ${e.reason}::text, ${e.answer}::text, ${uuidArray(e.retrieved_item_ids)},
           ${e.reference_retrieved}::boolean, ${e.best_score}::double precision)`,
  );
  const res = await db.execute(
    sql`UPDATE faq_evaluation_results r
           SET evaluated = v.evaluated,
               outcome = v.outcome,
               handoff_cause = v.handoff_cause,
               passed = v.passed,
               judged = v.judged,
               reason = v.reason,
               answer = v.answer,
               retrieved_item_ids = v.retrieved_item_ids,
               reference_retrieved = v.reference_retrieved,
               best_score = v.best_score
          FROM (VALUES ${sql.join(values, sql`, `)})
               AS v (question_id, evaluated, outcome, handoff_cause, passed, judged, reason,
                     answer, retrieved_item_ids, reference_retrieved, best_score)
         WHERE r.organization_id = ${v.organizationId}
           AND r.run_id = ${v.runId}
           AND r.question_id = v.question_id
     RETURNING r.question_id`,
  );
  return res.rows.map((row) => String((row as Raw)["question_id"]));
}

/**
 * Every row of a round as its totals count it: whether the question passed
 * before the round, whether the round evaluated it, and whether it passed.
 */
export async function listFaqEvaluationRoundRows(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
): Promise<FaqRoundRow[]> {
  const res = await db.execute(
    sql`SELECT passed_before, evaluated, passed
          FROM faq_evaluation_results
         WHERE organization_id = ${organizationId} AND run_id = ${runId}`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      passed_before: booleanOrNull(r["passed_before"]),
      evaluated: booleanOrNull(r["evaluated"]),
      passed: booleanOrNull(r["passed"]),
    };
  });
}

/**
 * Writes on a round what its result added up to, and which profile and
 * models did it. Returns whether a round was written.
 */
export async function setFaqEvaluationRunTotals(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    runId: string;
    totals: FaqRoundTotals;
    profile: string | null;
    answerModel: string;
    judgeModel: string | null;
  },
): Promise<boolean> {
  const t = v.totals;
  const res = await db.execute(
    sql`UPDATE faq_evaluation_runs
           SET evaluated_count = ${t.evaluated_count},
               passed_before = ${t.passed_before},
               measured_before = ${t.measured_before},
               passed_after = ${t.passed_after},
               measured_after = ${t.measured_after},
               worsened_count = ${t.worsened_count},
               profile = ${v.profile},
               answer_model = ${v.answerModel},
               judge_model = ${v.judgeModel}
         WHERE organization_id = ${v.organizationId} AND id = ${v.runId}
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Makes each question a round evaluated carry that result as its last one:
 * the round, whether it passed, what the AI did, and now. One statement.
 * Not a change to the question: its `updated_at` is left alone. Returns how
 * many questions were written.
 *
 * With `unchangedSinceFinished`, for a round whose results are taken up
 * after it ended (a publication promotes them): a question changed after the
 * round's request finished (its `updated_at` is later than the request's
 * `finished_at`) is left out, because what the round measured is no longer
 * that question's. A round applied as its result arrives needs no such
 * condition: a question that changes while a round runs loses its row of it.
 */
export async function keepFaqEvaluationLastResults(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
  opts: { unchangedSinceFinished?: boolean } = {},
): Promise<number> {
  const request = opts.unchangedSinceFinished
    ? sql`
          JOIN faq_ai_requests a ON a.id = r.run_id AND a.organization_id = r.organization_id`
    : sql``;
  const unchanged = opts.unchangedSinceFinished
    ? sql`
           AND q.updated_at <= a.finished_at`
    : sql``;
  const res = await db.execute(
    sql`UPDATE faq_evaluation_questions q
           SET last_run_id = r.run_id,
               last_passed = r.passed,
               last_outcome = r.outcome,
               last_evaluated_at = now()
          FROM faq_evaluation_results r${request}
         WHERE r.organization_id = ${organizationId}
           AND r.run_id = ${runId}
           AND r.evaluated
           AND r.passed IS NOT NULL
           AND q.id = r.question_id
           AND q.organization_id = r.organization_id${unchanged}
     RETURNING q.id`,
  );
  return res.rows.length;
}

/**
 * The questions that got worse in a round: the ones that passed before it
 * and fail in it, in the questions' own order (the oldest first), at most
 * `limit`. The text of a question is the organization's content: it is for
 * the audit trail of the organization, never for a log line or an error.
 */
export async function listFaqEvaluationWorsenedQuestions(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
  limit: number,
): Promise<Array<{ id: string; text: string }>> {
  if (!isFaqId(organizationId) || !isFaqId(runId)) return [];
  const res = await db.execute(
    sql`SELECT q.id, q.text
          FROM faq_evaluation_results r
          JOIN faq_evaluation_questions q
            ON q.id = r.question_id AND q.organization_id = r.organization_id
         WHERE r.organization_id = ${organizationId}
           AND r.run_id = ${runId}
           AND r.evaluated
           AND r.passed_before
           AND r.passed IS FALSE
         ORDER BY q.created_at, q.id
         LIMIT ${limit}`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return { id: String(r["id"]), text: String(r["text"]) };
  });
}

/**
 * Writes on a round's request that was done what the round added up to:
 * counts, never a text. Only a done request of that organization and kind is
 * written. Returns whether one was.
 */
export async function keepFaqEvaluationCounts(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    requestId: string;
    counts: {
      questions: number;
      evaluated: number;
      passed: number;
      measured: number;
      worsened: number;
    };
  },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_ai_requests
           SET result_json = ${JSON.stringify(v.counts)}::jsonb
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.requestId}
           AND kind = 'evaluation'
           AND state = 'done'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Deletes the rows a question has in the rounds whose request is still on
 * the queue: the question changed, so what such a round measures is another
 * question's. The rows of the rounds that ended stay. Returns how many rows
 * went.
 */
export async function deleteQueuedFaqEvaluationResults(
  db: FaqDbOrTx,
  organizationId: string,
  questionId: string,
): Promise<number> {
  const res = await db.execute(
    sql`DELETE FROM faq_evaluation_results r
         USING faq_ai_requests a
         WHERE r.organization_id = ${organizationId}
           AND r.question_id = ${questionId}
           AND a.id = r.run_id
           AND a.organization_id = r.organization_id
           AND a.state = 'queued'
     RETURNING r.run_id`,
  );
  return res.rows.length;
}

/**
 * Makes every test question of the organization that expects the answer of
 * one item expect the answer of another: the first item was merged into the
 * second. Only a question held against the item's answer (`expectation`
 * `item`) moves, in use or not; one held against a text of its own keeps the
 * item it is about.
 *
 * It is a change of the item of each question, and does to each what that
 * change does: its last result goes in the same statement (the four columns
 * together, as the table requires), and a second statement deletes its rows
 * in the rounds whose request is still on the queue, so that what such a
 * round measures of the question as it was never becomes its result.
 * Returns how many questions moved; with none, the second statement is not
 * sent.
 */
export async function moveFaqEvaluationQuestions(
  db: FaqDbOrTx,
  v: { organizationId: string; fromItemId: string; toItemId: string },
): Promise<number> {
  if (!isFaqId(v.organizationId) || !isFaqId(v.fromItemId) || !isFaqId(v.toItemId)) return 0;
  const moved = await db.execute(
    sql`UPDATE faq_evaluation_questions
           SET item_id = ${v.toItemId},
               last_run_id = NULL, last_passed = NULL, last_outcome = NULL,
               last_evaluated_at = NULL, updated_at = now()
         WHERE organization_id = ${v.organizationId}
           AND expectation = 'item'
           AND item_id = ${v.fromItemId}
     RETURNING id`,
  );
  const ids = moved.rows.map((row) => String((row as Raw)["id"]));
  if (ids.length === 0) return 0;
  await db.execute(
    sql`DELETE FROM faq_evaluation_results r
         USING faq_ai_requests a
         WHERE r.organization_id = ${v.organizationId}
           AND r.question_id = ANY(${uuidArray(ids)})
           AND a.id = r.run_id
           AND a.organization_id = r.organization_id
           AND a.state = 'queued'`,
  );
  return ids.length;
}

// ----- Reading rounds -----

/**
 * The organization's rounds, each with what its request says of it and the
 * organization's content version now.
 */
function runsOf(organizationId: string): SQL {
  return sql`SELECT r.id, r.organization_id, r.mode, r."trigger", r.content_version,
                    r.question_count, r.evaluated_count, r.passed_before, r.measured_before,
                    r.passed_after, r.measured_after, r.worsened_count, r.profile,
                    r.answer_model, r.judge_model, r.created_at,
                    a.state, a.error_code, a.requested_by_type, a.requested_by_id,
                    a.input_tokens, a.output_tokens, a.cost_usd_micros, a.model,
                    a.deadline_at, a.finished_at,
                    coalesce((SELECT s.content_version FROM faq_evaluation_state s
                               WHERE s.organization_id = r.organization_id), 0)
                      AS current_content_version
               FROM faq_evaluation_runs r
               JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id
              WHERE r.organization_id = ${organizationId}`;
}

/** The organization's round with this id, as an answer shows it, or null. */
export async function readFaqEvaluationRun(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
): Promise<FaqEvaluationRunRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(runId)) return null;
  const res = await db.execute(sql`${runsOf(organizationId)} AND r.id = ${runId}`);
  return toRunRow(res.rows[0]);
}

/**
 * A page of the organization's rounds, the newest first, and how many there
 * are in all with the same filter.
 */
export async function listFaqEvaluationRunsPage(
  db: FaqDbOrTx,
  organizationId: string,
  filters: FaqEvaluationRunFilterValues,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqEvaluationRunRow[]; total: number }> {
  const filter = filters.mode !== undefined ? sql` AND r.mode = ${filters.mode}` : sql``;
  const res = await db.execute(
    sql`${runsOf(organizationId)}${filter}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_evaluation_runs r
         WHERE r.organization_id = ${organizationId}${filter}`,
  );
  return {
    rows: res.rows.map(toRunRow).filter((row): row is FaqEvaluationRunRow => row !== null),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

/**
 * The rows of a round, each with its question as it is now, in the
 * questions' own order (the oldest first). With `changedOnly`, only the
 * questions the round evaluated whose result is not what it was before: a
 * question with no result before counts as changed.
 */
export async function listFaqEvaluationRunResults(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
  opts: { changedOnly: boolean },
): Promise<FaqEvaluationResultRow[]> {
  const changed = opts.changedOnly
    ? sql` AND res.evaluated AND res.passed IS DISTINCT FROM res.passed_before`
    : sql``;
  const res = await db.execute(
    sql`SELECT res.question_id, res.expect, res.passed_before, res.evaluated, res.outcome,
               res.handoff_cause, res.passed, res.judged, res.reason, res.answer,
               res.retrieved_item_ids, res.reference_retrieved, res.best_score,
               q.text AS question_text, q.expectation AS question_expectation,
               q.item_id AS question_item_id, q.active AS question_active
          FROM faq_evaluation_results res
          JOIN faq_evaluation_questions q
            ON q.id = res.question_id AND q.organization_id = res.organization_id
         WHERE res.organization_id = ${organizationId}
           AND res.run_id = ${runId}${changed}
         ORDER BY q.created_at, q.id`,
  );
  return res.rows.map(toResultRow);
}

// ----- The summary -----

/**
 * What the summary of the FAQ says of the evaluation, in one statement: the
 * questions in use, the ones of them that have a last result and the ones
 * that passed; the content version now and the one the last results are of,
 * with their round; the full round that was done most recently; and what is
 * on its way, a full round and a generation of test questions.
 */
export async function summarizeFaqEvaluation(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqEvaluationSummaryRow> {
  const res = await db.execute(
    sql`SELECT q.active_questions, q.measured, q.passed,
               coalesce(st.content_version, 0) AS content_version,
               st.results_content_version, st.results_run_id,
               lf.id AS last_full_run_id, lf.finished_at AS last_full_completed_at,
               lf.passed_after AS last_full_passed, lf.measured_after AS last_full_measured,
               (SELECT r.id
                  FROM faq_evaluation_runs r
                  JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id
                 WHERE r.organization_id = ${organizationId}
                   AND r.mode = 'full'
                   AND a.state = 'queued'
                 ORDER BY r.created_at DESC, r.id DESC
                 LIMIT 1) AS queued_full_run_id,
               (SELECT g.id
                  FROM faq_ai_requests g
                 WHERE g.organization_id = ${organizationId}
                   AND g.kind = 'generate_questions'
                   AND g.state = 'queued'
                 ORDER BY g.created_at DESC, g.id DESC
                 LIMIT 1) AS queued_generation_id
          FROM (SELECT count(*) FILTER (WHERE active)::int AS active_questions,
                       count(*) FILTER (WHERE active AND last_passed IS NOT NULL)::int AS measured,
                       count(*) FILTER (WHERE active AND last_passed)::int AS passed
                  FROM faq_evaluation_questions
                 WHERE organization_id = ${organizationId}) q
          LEFT JOIN faq_evaluation_state st ON st.organization_id = ${organizationId}
          LEFT JOIN LATERAL (
            SELECT r.id, a.finished_at, r.passed_after, r.measured_after
              FROM faq_evaluation_runs r
              JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id
             WHERE r.organization_id = ${organizationId}
               AND r.mode = 'full'
               AND a.state = 'done'
             ORDER BY a.finished_at DESC, r.id DESC
             LIMIT 1
          ) lf ON true`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  const lastFullId = textOrNull(r["last_full_run_id"]);
  return {
    active_questions: Number(r["active_questions"] ?? 0),
    measured: Number(r["measured"] ?? 0),
    passed: Number(r["passed"] ?? 0),
    content_version: Number(r["content_version"] ?? 0),
    results_content_version: numberOrNull(r["results_content_version"]),
    results_run_id: textOrNull(r["results_run_id"]),
    last_full_run:
      lastFullId === null
        ? null
        : {
            id: lastFullId,
            completed_at: asDate(r["last_full_completed_at"]),
            passed: Number(r["last_full_passed"] ?? 0),
            measured: Number(r["last_full_measured"] ?? 0),
          },
    queued_full_run_id: textOrNull(r["queued_full_run_id"]),
    queued_generation_id: textOrNull(r["queued_generation_id"]),
  };
}
