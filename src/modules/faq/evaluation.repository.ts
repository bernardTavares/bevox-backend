/**
 * Repository — the evaluation of an organization's FAQ: its test questions
 * (`faq_evaluation_questions`), and what a generation of them reads and
 * leaves behind. Parameterized SQL through the handle it is given (no static
 * @db import — flat-dist alias gate). Every query filters by
 * `organization_id`.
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
  FaqEvaluationExpectation,
  FaqEvaluationOrigin,
  FaqEvaluationOutcome,
  FaqEvaluationResultFilter,
} from "./evaluation-policy.js";
import type { FaqAuthorType } from "./policy.js";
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
