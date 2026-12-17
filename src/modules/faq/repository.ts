/**
 * Repository — FAQ module. Parameterized SQL through getDb() (no static @db
 * import — flat-dist alias gate). Every query filters by `organization_id`,
 * but the ones of the sweep, which is the platform's and says so where it
 * reads (`lockDueFaqIndexItems`, `publishedFaqVersionsOf`,
 * `expireFaqUnanswered`, `expireFaqAiRequests`,
 * `listFaqTriageDueOrganizations`).
 *
 * The functions take a database or transaction handle first: the service
 * runs every write inside one transaction, with the item row locked
 * (`readFaqItem(..., { forUpdate: true })`).
 *
 * A raw query returns a timestamptz column as the driver's text: every row
 * is converted here, so the row types hold `Date`.
 *
 * A version is shown with the evaluation of the change it is: the round that
 * evaluated it when it went to review (`faq_evaluation_runs`, with what the
 * round's request says of it), or why none was made. The two reads an answer
 * is built from (`readFaqItem`, `listFaqVersions`) bring it in the statement
 * that reads the versions.
 *
 * An item is shown with how many open findings of the auditor name it
 * (`faq_audit_findings`, read through the index of `item_ids`): the read of
 * one item counts them in the statement that reads the item, and the list in
 * the statement that reads the page. The findings themselves are read and
 * written by `audit.repository.ts`.
 *
 * A version is also shown with the finding of the auditor it was created
 * from, when it was created from one, and with the items its publication
 * archives, when it is the version of a merge: each of those items as it
 * stands now, read with a join in the statement that reads the versions,
 * never one query per item.
 */

import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

import type { FaqEvaluationSkip, FaqReviewChange, FaqVersionRound } from "./evaluation-policy.js";
import type {
  FaqAiKind,
  FaqAiState,
  FaqAuthorType,
  FaqIndexError,
  FaqIndexState,
  FaqItemStatus,
  FaqListSort,
  FaqSource,
  FaqTriageDiscardReason,
  FaqUnansweredStatus,
  FaqValidationState,
  FaqVersionState,
} from "./policy.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type FaqDbOrTx = Db | Tx;

type Raw = Record<string, unknown>;

/** An author as the tables store it. */
export interface FaqAuthorRef {
  type: FaqAuthorType;
  id: string | null;
}

export interface FaqItemRow {
  id: string;
  organization_id: string;
  source: FaqSource;
  archived_at: Date | null;
  archived_by_type: FaqAuthorType | null;
  archived_by_id: string | null;
  /** Goes up by one on every write to the item: the concurrency token. */
  revision: number;
  created_by_type: FaqAuthorType;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
  /** Where the item stands in the search copy the harness keeps. */
  index_state: FaqIndexState;
  /** The request whose result is awaited; null when none is. */
  index_request_id: string | null;
  index_requested_at: Date | null;
  /** How many times the awaited request was sent. */
  index_attempts: number;
  /** Why the last request failed: a short code, never a message. */
  index_error: string | null;
  /** The version the search copy holds, and since when. */
  indexed_version_id: string | null;
  indexed_at: Date | null;
  /** How many times customers asked what the item asks, and when last. */
  asked_count: number;
  last_asked_at: Date | null;
}

export interface FaqVersionRow {
  id: string;
  item_id: string;
  organization_id: string;
  number: number;
  state: FaqVersionState;
  question: string;
  question_key: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
  created_by_type: FaqAuthorType;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
  submitted_by_type: FaqAuthorType | null;
  submitted_by_id: string | null;
  published_at: Date | null;
  published_by_type: FaqAuthorType | null;
  published_by_id: string | null;
  /** What the last validation of the version concluded; null when it was never validated. */
  validation_state: FaqValidationState | null;
  /** What that validation found: `{ compared, findings }`. */
  validation_json: unknown;
  validated_at: Date | null;
  /** The request that validated it (`faq_ai_requests.id`). */
  validation_request_id: string | null;
}

/**
 * A version with the evaluation of the change it is: what an answer shows of
 * a version, and what a publication decides with.
 */
export interface FaqVersionView extends FaqVersionRow {
  /** Why no round was made for the version when it went to review; null when one was, or none was due. */
  evaluation_skip: FaqEvaluationSkip | null;
  /**
   * The round that evaluated the version when it went to review, with what
   * its request says of it; null when the version has none, and when the
   * round it names is no longer there.
   */
  evaluation_run: FaqVersionRound | null;
  /**
   * The finding of the auditor the version was created from
   * (`faq_audit_findings.id`); null for a version a person wrote.
   */
  audit_finding_id: string | null;
  /**
   * The items the publication of the version archives, as the version
   * records them: the version of a merge. Null for any other version.
   */
  merge_archive_item_ids: string[] | null;
  /**
   * Those items as they stand now, in the order of their ids; empty for a
   * version that is not a merge. An id that names no item of the
   * organization is not among them.
   */
  merge_archive: FaqMergeArchiveItemRow[];
}

/** An item the publication of a merge archives, as it stands now. */
export interface FaqMergeArchiveItemRow {
  item_id: string;
  /** The question of the item's head version: the pending one; without one, the published; without one, the latest. */
  question: string;
  archived: boolean;
  /** The item's published version now, and the state of its pending one; null without one. */
  published_version_id: string | null;
  pending_state: "draft" | "in_review" | null;
}

/**
 * A request that calls a language model on the harness, as `faq_ai_requests`
 * stores it. The row's id is the `request_id` on the queue. It holds no text
 * a request is about: no question, no instructions.
 */
export interface FaqAiRequestRow {
  id: string;
  organization_id: string;
  kind: FaqAiKind;
  state: FaqAiState;
  requested_by_type: FaqAuthorType;
  requested_by_id: string | null;
  /** What the request is about. */
  item_id: string | null;
  version_id: string | null;
  unanswered_id: string | null;
  /** What the task produced, once done. */
  result_json: unknown;
  /** Why it failed: a short code, never a message. */
  error_code: string | null;
  /** What the model consumed; the cost is an estimate, in millionths of a dollar. */
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd_micros: number | null;
  model: string | null;
  /** Until when a result is awaited. */
  deadline_at: Date;
  created_at: Date;
  finished_at: Date | null;
}

/**
 * What the evaluation measured of an item: of the test questions in use that
 * refer to it, how many have a last result, and how many of those passed.
 * What an answer shows of it (the confidence of the item) is decided by
 * `itemConfidence` (`evaluation-policy.ts`).
 */
export interface FaqItemEvaluationCounts {
  measured: number;
  passed: number;
}

/** An item with its published version, its pending version and its latest version. */
export interface FaqItemView {
  item: FaqItemRow;
  published: FaqVersionView | null;
  pending: FaqVersionView | null;
  /** The version with the highest number. */
  latest: FaqVersionView;
  /** The last results of the test questions in use that refer to the item. */
  evaluation: FaqItemEvaluationCounts;
  /** How many open findings of the auditor name the item. */
  open_findings: number;
}

/** One line of the list: the item, its displayed status and its head version's fields. */
export interface FaqItemSummaryRow {
  id: string;
  organization_id: string;
  source: FaqSource;
  status: FaqItemStatus;
  has_pending_change: boolean;
  pending_state: "draft" | "in_review" | null;
  head_version_id: string;
  question: string;
  category: string | null;
  sensitive: boolean;
  revision: number;
  updated_at: Date;
  index_state: FaqIndexState;
  asked_count: number;
  last_asked_at: Date | null;
  /**
   * The last results of the test questions in use that refer to the item;
   * zero of both for an item that is archived or has nothing published.
   */
  evaluation: FaqItemEvaluationCounts;
  /** How many open findings of the auditor name the item. */
  open_findings: number;
}

export interface FaqSummaryCounts {
  draft: number;
  in_review: number;
  published: number;
  archived: number;
  with_pending_change: number;
  pending_in_review: number;
  /** Items, archived ones included, whose request to the search copy awaits its result. */
  index_pending: number;
  /** Items, archived ones included, whose last request to the search copy failed. */
  index_failed: number;
  /** Searches that found nothing and still wait in the line. */
  unanswered_waiting: number;
  /** Candidate questions that came from use: source `usage`, never published, not archived. */
  usage_candidates: number;
  /**
   * Items not archived whose published version was validated with nothing to
   * point out, and that no open finding of the auditor says contradict
   * another item.
   */
  validated: number;
}

export interface FaqListFilterValues {
  status?: FaqItemStatus;
  pending_state?: "draft" | "in_review";
  category?: string;
  source?: FaqSource;
  q?: string;
  /** The order of the page; `updated` when absent. */
  sort?: FaqListSort;
  /**
   * A percentage from 1 to 100: only the items that have a confidence, and
   * one below it.
   */
  confidence_below?: number;
}

/** The fields of a version that a creation or a save writes. */
export interface FaqVersionFields {
  question: string;
  questionKey: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

/**
 * One search of the knowledge base that found nothing, as the waiting line
 * (`faq_unanswered`) stores it. `queryText` is customer speech.
 */
export interface FaqUnansweredInsert {
  id: string;
  organizationId: string;
  executionId: string;
  conversationId: string | null;
  mode: "auto" | "tool";
  queryText: string;
  bestScore: number | null;
}

// ----- Row conversion -----

function asDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (value === null || value === undefined || Number.isNaN(date.getTime())) {
    throw errors.internal("faq: unexpected timestamp value");
  }
  return date;
}

function asDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : asDate(value);
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** A `jsonb` value: the driver parses it, and a value handed as text is parsed here. */
function jsonOrNull(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw errors.internal("faq: unexpected json value");
  }
}

function toItemRow(row: unknown): FaqItemRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    source: String(r["source"]) as FaqSource,
    archived_at: asDateOrNull(r["archived_at"]),
    archived_by_type: textOrNull(r["archived_by_type"]) as FaqAuthorType | null,
    archived_by_id: textOrNull(r["archived_by_id"]),
    revision: Number(r["revision"]),
    created_by_type: String(r["created_by_type"]) as FaqAuthorType,
    created_by_id: textOrNull(r["created_by_id"]),
    created_at: asDate(r["created_at"]),
    updated_at: asDate(r["updated_at"]),
    index_state: String(r["index_state"]) as FaqIndexState,
    index_request_id: textOrNull(r["index_request_id"]),
    index_requested_at: asDateOrNull(r["index_requested_at"]),
    index_attempts: Number(r["index_attempts"]),
    index_error: textOrNull(r["index_error"]),
    indexed_version_id: textOrNull(r["indexed_version_id"]),
    indexed_at: asDateOrNull(r["indexed_at"]),
    asked_count: Number(r["asked_count"]),
    last_asked_at: asDateOrNull(r["last_asked_at"]),
  };
}

function toVersionRow(row: unknown): FaqVersionRow | null {
  if (!row) return null;
  const r = row as Raw;
  const keywords = r["keywords"];
  if (!Array.isArray(keywords)) throw errors.internal("faq: unexpected keywords value");
  return {
    id: String(r["id"]),
    item_id: String(r["item_id"]),
    organization_id: String(r["organization_id"]),
    number: Number(r["number"]),
    state: String(r["state"]) as FaqVersionState,
    question: String(r["question"]),
    question_key: String(r["question_key"]),
    answer: textOrNull(r["answer"]),
    category: textOrNull(r["category"]),
    keywords: keywords.map(String),
    sensitive: r["sensitive"] === true,
    created_by_type: String(r["created_by_type"]) as FaqAuthorType,
    created_by_id: textOrNull(r["created_by_id"]),
    created_at: asDate(r["created_at"]),
    updated_at: asDate(r["updated_at"]),
    submitted_at: asDateOrNull(r["submitted_at"]),
    submitted_by_type: textOrNull(r["submitted_by_type"]) as FaqAuthorType | null,
    submitted_by_id: textOrNull(r["submitted_by_id"]),
    published_at: asDateOrNull(r["published_at"]),
    published_by_type: textOrNull(r["published_by_type"]) as FaqAuthorType | null,
    published_by_id: textOrNull(r["published_by_id"]),
    validation_state: textOrNull(r["validation_state"]) as FaqValidationState | null,
    validation_json: jsonOrNull(r["validation_json"]),
    validated_at: asDateOrNull(r["validated_at"]),
    validation_request_id: textOrNull(r["validation_request_id"]),
  };
}

/** A version read with its evaluation (`VERSION_VIEW_SELECT`). */
function toVersionView(row: unknown): FaqVersionView | null {
  const version = toVersionRow(row);
  if (!version) return null;
  const r = row as Raw;
  const runId = textOrNull(r["evaluation_run_id"]);
  const state = textOrNull(r["evaluation_state"]);
  return {
    ...version,
    evaluation_skip: textOrNull(r["evaluation_skip"]) as FaqEvaluationSkip | null,
    // A round is read with its request: without both there is no round to show.
    evaluation_run:
      runId === null || state === null
        ? null
        : {
            id: runId,
            state: state as FaqAiState,
            error_code: textOrNull(r["evaluation_error_code"]),
            version_id: textOrNull(r["evaluation_version_id"]),
            content_version: Number(r["evaluation_content_version"] ?? 0),
            evaluated_count: numberOrNull(r["evaluation_evaluated_count"]),
            passed_before: numberOrNull(r["evaluation_passed_before"]),
            measured_before: numberOrNull(r["evaluation_measured_before"]),
            passed_after: numberOrNull(r["evaluation_passed_after"]),
            measured_after: numberOrNull(r["evaluation_measured_after"]),
            worsened_count: numberOrNull(r["evaluation_worsened_count"]),
          },
    audit_finding_id: textOrNull(r["audit_finding_id"]),
    merge_archive_item_ids: idListOrNull(r["merge_archive_item_ids"]),
    merge_archive: mergeArchiveOf(r["merge_archive"]),
  };
}

/** A column of ids, or null when the row has none. */
function idListOrNull(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw errors.internal("faq: unexpected list of ids");
  return value.map(String);
}

/**
 * The items the publication of a version archives, as the statement that
 * reads the version aggregates them (`VERSION_VIEW_SELECT`): a json list, in
 * the order of the items' ids. A row read without it archives nothing.
 */
function mergeArchiveOf(value: unknown): FaqMergeArchiveItemRow[] {
  const read = jsonOrNull(value);
  if (read === null) return [];
  if (!Array.isArray(read)) throw errors.internal("faq: unexpected merge items value");
  return read.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw errors.internal("faq: unexpected merge item value");
    }
    const e = entry as Raw;
    return {
      item_id: String(e["item_id"]),
      question: String(e["question"]),
      archived: e["archived"] === true,
      published_version_id: textOrNull(e["published_version_id"]),
      pending_state: textOrNull(e["pending_state"]) as "draft" | "in_review" | null,
    };
  });
}

function toAiRequestRow(row: unknown): FaqAiRequestRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    kind: String(r["kind"]) as FaqAiKind,
    state: String(r["state"]) as FaqAiState,
    requested_by_type: String(r["requested_by_type"]) as FaqAuthorType,
    requested_by_id: textOrNull(r["requested_by_id"]),
    item_id: textOrNull(r["item_id"]),
    version_id: textOrNull(r["version_id"]),
    unanswered_id: textOrNull(r["unanswered_id"]),
    result_json: jsonOrNull(r["result_json"]),
    error_code: textOrNull(r["error_code"]),
    input_tokens: numberOrNull(r["input_tokens"]),
    output_tokens: numberOrNull(r["output_tokens"]),
    // A 64-bit column: the driver hands it as text.
    cost_usd_micros: numberOrNull(r["cost_usd_micros"]),
    model: textOrNull(r["model"]),
    deadline_at: asDate(r["deadline_at"]),
    created_at: asDate(r["created_at"]),
    finished_at: asDateOrNull(r["finished_at"]),
  };
}

function toSummaryRow(row: unknown): FaqItemSummaryRow {
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    source: String(r["source"]) as FaqSource,
    status: String(r["status"]) as FaqItemStatus,
    has_pending_change: r["has_pending_change"] === true,
    pending_state: textOrNull(r["pending_state"]) as "draft" | "in_review" | null,
    head_version_id: String(r["head_version_id"]),
    question: String(r["question"]),
    category: textOrNull(r["category"]),
    sensitive: r["sensitive"] === true,
    revision: Number(r["revision"]),
    updated_at: asDate(r["updated_at"]),
    index_state: String(r["index_state"]) as FaqIndexState,
    asked_count: Number(r["asked_count"]),
    last_asked_at: asDateOrNull(r["last_asked_at"]),
    evaluation: evaluationCountsOf(r),
    open_findings: Number(r["open_findings"] ?? 0),
  };
}

/** The two counts of the evaluation of an item, from the columns a read names them by. */
function evaluationCountsOf(r: Raw): FaqItemEvaluationCounts {
  return {
    measured: Number(r["evaluation_measured"] ?? 0),
    passed: Number(r["evaluation_passed"] ?? 0),
  };
}

const ITEM_SELECT = sql`id, organization_id, source, archived_at, archived_by_type, archived_by_id,
                        revision, created_by_type, created_by_id, created_at, updated_at,
                        index_state, index_request_id, index_requested_at, index_attempts,
                        index_error, indexed_version_id, indexed_at, asked_count, last_asked_at`;

const VERSION_SELECT = sql`id, item_id, organization_id, number, state, question, question_key,
                           answer, category, keywords, sensitive, created_by_type, created_by_id,
                           created_at, updated_at, submitted_at, submitted_by_type,
                           submitted_by_id, published_at, published_by_type, published_by_id,
                           validation_state, validation_json, validated_at, validation_request_id`;

/**
 * A version with its evaluation: the version's own columns, why no round was
 * made for it, and the round that evaluated it with what the round's request
 * says. Goes with `VERSION_VIEW_FROM`, which names the three tables.
 *
 * Then the finding of the auditor the version was created from, the items
 * its publication archives as it records them, and those items as they stand
 * now: one aggregate per version, joined over the items and their versions
 * (`mi`, `mp`, `mn`, `mh`), in the order of the items' ids. A version that
 * records no item gets an empty list; nothing of it is locked.
 */
const VERSION_VIEW_SELECT = sql`v.id, v.item_id, v.organization_id, v.number, v.state, v.question,
                                v.question_key, v.answer, v.category, v.keywords, v.sensitive,
                                v.created_by_type, v.created_by_id, v.created_at, v.updated_at,
                                v.submitted_at, v.submitted_by_type, v.submitted_by_id,
                                v.published_at, v.published_by_type, v.published_by_id,
                                v.validation_state, v.validation_json, v.validated_at,
                                v.validation_request_id,
                                v.evaluation_skip,
                                er.id AS evaluation_run_id,
                                ea.state AS evaluation_state,
                                ea.error_code AS evaluation_error_code,
                                ea.version_id AS evaluation_version_id,
                                er.content_version AS evaluation_content_version,
                                er.evaluated_count AS evaluation_evaluated_count,
                                er.passed_before AS evaluation_passed_before,
                                er.measured_before AS evaluation_measured_before,
                                er.passed_after AS evaluation_passed_after,
                                er.measured_after AS evaluation_measured_after,
                                er.worsened_count AS evaluation_worsened_count,
                                v.audit_finding_id, v.merge_archive_item_ids,
                                (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', mi.id,
                                           'question', mh.question,
                                           'archived', mi.archived_at IS NOT NULL,
                                           'published_version_id', mp.id,
                                           'pending_state', mn.state)
                                         ORDER BY mi.id), '[]'::jsonb)
                                   FROM faq_items mi
                                   LEFT JOIN faq_item_versions mp
                                     ON mp.item_id = mi.id
                                    AND mp.organization_id = mi.organization_id
                                    AND mp.state = 'published'
                                   LEFT JOIN faq_item_versions mn
                                     ON mn.item_id = mi.id
                                    AND mn.organization_id = mi.organization_id
                                    AND mn.state IN ('draft', 'in_review')
                                   JOIN LATERAL (
                                     SELECT h.question
                                       FROM faq_item_versions h
                                      WHERE h.item_id = mi.id
                                        AND h.organization_id = mi.organization_id
                                      ORDER BY CASE WHEN h.state IN ('draft', 'in_review') THEN 0
                                                    WHEN h.state = 'published' THEN 1
                                                    ELSE 2 END,
                                               h.number DESC
                                      LIMIT 1
                                   ) mh ON true
                                  WHERE mi.organization_id = v.organization_id
                                    AND mi.id = ANY(v.merge_archive_item_ids)) AS merge_archive`;

/**
 * The versions (`v`), each with the round it records (`er`) and that round's
 * request (`ea`). A version records at most one round and a round is one
 * request, so the joins never multiply the versions.
 */
const VERSION_VIEW_FROM = sql`faq_item_versions v
                              LEFT JOIN faq_evaluation_runs er
                                ON er.id = v.evaluation_run_id
                               AND er.organization_id = v.organization_id
                              LEFT JOIN faq_ai_requests ea
                                ON ea.id = er.id AND ea.organization_id = er.organization_id`;

// `version_updated_at` is left out on purpose: it is only ever copied and
// compared inside the database (a JavaScript date would lose its microseconds).
const AI_REQUEST_SELECT = sql`id, organization_id, kind, state, requested_by_type, requested_by_id,
                              item_id, version_id, unanswered_id, result_json, error_code,
                              input_tokens, output_tokens, cost_usd_micros, model, deadline_at,
                              created_at, finished_at`;

/**
 * What the evaluation measured of the item of a statement over `faq_items`:
 * of the test questions in use that refer to it, how many have a last
 * result, and how many of those passed. Two scalar subqueries, so the item's
 * own row is still the only one the statement locks.
 */
const ITEM_EVALUATION_SELECT = sql`(SELECT count(*) FROM faq_evaluation_questions q
                                     WHERE q.organization_id = faq_items.organization_id
                                       AND q.item_id = faq_items.id
                                       AND q.active
                                       AND q.last_passed IS NOT NULL)::int
                                     AS evaluation_measured,
                                   (SELECT count(*) FROM faq_evaluation_questions q
                                     WHERE q.organization_id = faq_items.organization_id
                                       AND q.item_id = faq_items.id
                                       AND q.active
                                       AND q.last_passed)::int
                                     AS evaluation_passed`;

/**
 * How many open findings of the auditor name the item of a statement over
 * `faq_items`. A scalar subquery, so the item's own row is still the only
 * one the statement locks.
 */
const ITEM_AUDIT_SELECT = sql`(SELECT count(*) FROM faq_audit_findings f
                                WHERE f.organization_id = faq_items.organization_id
                                  AND f.state = 'open'
                                  AND f.item_ids @> ARRAY[faq_items.id])::int
                                AS open_findings`;

function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

function uuidArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::uuid[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::uuid[]`;
}

/**
 * No version of the item was ever published. `alias` is the alias the
 * statement gives `faq_items`. A version that was published keeps its
 * `published_at` when it is superseded, so this is true of an item for good
 * or never again.
 */
function neverPublished(alias: "i" | "c"): SQL {
  const item = sql.raw(alias);
  return sql`NOT EXISTS (SELECT 1 FROM faq_item_versions p
                          WHERE p.item_id = ${item}.id
                            AND p.organization_id = ${item}.organization_id
                            AND p.published_at IS NOT NULL)`;
}

/**
 * The order that puts an item's head version first among its versions `v`:
 * the pending one; without one, the published one; without one, the one with
 * the highest number.
 */
function headFirst(alias: "v" | "h"): SQL {
  const version = sql.raw(alias);
  return sql`CASE WHEN ${version}.state IN ('draft', 'in_review') THEN 0
                  WHEN ${version}.state = 'published' THEN 1
                  ELSE 2 END,
             ${version}.number DESC`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the value is a UUID: anything else names no row (and would not cast). */
export function isFaqId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

// ----- One item -----

/**
 * The item with its published version, its pending version and its latest
 * version (by number), what the evaluation measured of it and how many open
 * findings of the auditor name it, or null when the organization has no such
 * item. With `forUpdate`, the item row is
 * locked until the caller's transaction ends; the versions are read after
 * the lock is held. Each version comes with the evaluation of the change it
 * is, in the statement that reads the versions.
 */
export async function readFaqItem(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<FaqItemView | null> {
  if (!isFaqId(organizationId) || !isFaqId(itemId)) return null;
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const itemRes = await db.execute(
    sql`SELECT ${ITEM_SELECT}, ${ITEM_EVALUATION_SELECT}, ${ITEM_AUDIT_SELECT} FROM faq_items
         WHERE organization_id = ${organizationId} AND id = ${itemId}${lock}`,
  );
  const item = toItemRow(itemRes.rows[0]);
  if (!item) return null;
  const evaluation = evaluationCountsOf(itemRes.rows[0] as Raw);
  const openFindings = Number((itemRes.rows[0] as Raw)["open_findings"] ?? 0);

  const versionsRes = await db.execute(
    sql`SELECT ${VERSION_VIEW_SELECT}
          FROM ${VERSION_VIEW_FROM}
         WHERE v.organization_id = ${organizationId}
           AND v.item_id = ${itemId}
           AND (v.state IN ('published', 'draft', 'in_review')
                OR v.number = (SELECT max(number) FROM faq_item_versions
                                WHERE organization_id = ${organizationId}
                                  AND item_id = ${itemId}))`,
  );
  const versions = versionsRes.rows
    .map(toVersionView)
    .filter((v): v is FaqVersionView => v !== null);
  let latest: FaqVersionView | null = null;
  for (const v of versions) if (latest === null || v.number > latest.number) latest = v;
  if (latest === null) throw errors.internal("faq: an item without versions");
  return {
    item,
    published: versions.find((v) => v.state === "published") ?? null,
    pending: versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
    latest,
    evaluation,
    open_findings: openFindings,
  };
}

/** The highest version number of the item, 0 when it has none. */
export async function maxFaqVersionNumber(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT coalesce(max(number), 0)::int AS n FROM faq_item_versions
         WHERE organization_id = ${organizationId} AND item_id = ${itemId}`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

/** The item's last version that was ever published (has a `published_at`), or null. */
export async function lastPublishedFaqVersion(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<FaqVersionRow | null> {
  const res = await db.execute(
    sql`SELECT ${VERSION_SELECT} FROM faq_item_versions
         WHERE organization_id = ${organizationId}
           AND item_id = ${itemId}
           AND published_at IS NOT NULL
         ORDER BY number DESC
         LIMIT 1`,
  );
  return toVersionRow(res.rows[0]);
}

// ----- Writes -----

/**
 * Holds the organization's FAQ lock until the caller's transaction ends, so
 * that the count of its items and the write that depends on it (a creation,
 * an unarchive) run one after the other. Returns whether the organization
 * exists.
 */
export async function lockFaqOrganization(db: FaqDbOrTx, organizationId: string): Promise<boolean> {
  if (!isFaqId(organizationId)) return false;
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`faq_items|${organizationId}`}))`);
  const res = await db.execute(sql`SELECT 1 AS ok FROM organizations WHERE id = ${organizationId}`);
  return res.rows.length > 0;
}

/** How many items of the organization are not archived. */
export async function countActiveFaqItems(db: FaqDbOrTx, organizationId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_items
         WHERE organization_id = ${organizationId} AND archived_at IS NULL`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

export async function insertFaqItem(
  db: FaqDbOrTx,
  v: { id: string; organizationId: string; source: FaqSource; createdBy: FaqAuthorRef },
): Promise<void> {
  await db.execute(
    sql`INSERT INTO faq_items (id, organization_id, source, created_by_type, created_by_id)
        VALUES (${v.id}, ${v.organizationId}, ${v.source}, ${v.createdBy.type}, ${v.createdBy.id})`,
  );
}

/**
 * Inserts a version of an item. A `draft` is what a person writes. A version
 * `in_review` is one created already in review: it is submitted as it is
 * created, by its author and now. `audit` says the version was created from
 * a finding of the auditor: the finding, and, for the version of a merge,
 * the items its publication archives (none, and an empty list, are written
 * as no list: the column never holds an empty one).
 *
 * A draft with no finding sends the statement it always did: only a version
 * that has a submission or a finding names those columns.
 */
export async function insertFaqVersion(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    itemId: string;
    number: number;
    state: "draft" | "in_review";
    fields: FaqVersionFields;
    createdBy: FaqAuthorRef;
    audit?: { findingId: string; mergeArchiveItemIds: readonly string[] | null };
  },
): Promise<void> {
  const f = v.fields;
  const columns: SQL[] = [];
  const values: SQL[] = [];
  if (v.state === "in_review") {
    columns.push(sql`, submitted_at, submitted_by_type, submitted_by_id`);
    values.push(sql`, now(), ${v.createdBy.type}, ${v.createdBy.id}`);
  }
  if (v.audit !== undefined) {
    const archive = v.audit.mergeArchiveItemIds;
    columns.push(sql`, audit_finding_id, merge_archive_item_ids`);
    values.push(
      sql`, ${v.audit.findingId}, ${
        archive === null || archive.length === 0 ? sql`NULL` : uuidArray(archive)
      }`,
    );
  }
  await db.execute(
    sql`INSERT INTO faq_item_versions
          (id, item_id, organization_id, number, state, question, question_key, answer,
           category, keywords, sensitive, created_by_type, created_by_id${sql.join(columns)})
        VALUES (${v.id}, ${v.itemId}, ${v.organizationId}, ${v.number}, ${v.state},
                ${f.question}, ${f.questionKey}, ${f.answer}, ${f.category},
                ${textArray(f.keywords)}, ${f.sensitive}, ${v.createdBy.type},
                ${v.createdBy.id}${sql.join(values)})`,
  );
}

/** Rows per statement of a bulk insert: well under the driver's parameter limit. */
const BULK_INSERT_CHUNK = 250;

function chunks<T>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += BULK_INSERT_CHUNK) {
    out.push(rows.slice(i, i + BULK_INSERT_CHUNK));
  }
  return out;
}

/**
 * Inserts many items at once (an import), a few hundred per statement. Each
 * starts at revision 1, as one created alone.
 */
export async function insertFaqItems(
  db: FaqDbOrTx,
  organizationId: string,
  rows: ReadonlyArray<{ id: string; source: FaqSource; createdBy: FaqAuthorRef }>,
): Promise<void> {
  for (const chunk of chunks(rows)) {
    const values = chunk.map(
      (r) => sql`(${r.id}, ${organizationId}, ${r.source}, ${r.createdBy.type}, ${r.createdBy.id})`,
    );
    await db.execute(
      sql`INSERT INTO faq_items (id, organization_id, source, created_by_type, created_by_id)
          VALUES ${sql.join(values, sql`, `)}`,
    );
  }
}

/** Inserts many versions at once (an import), all drafts, a few hundred per statement. */
export async function insertFaqVersions(
  db: FaqDbOrTx,
  organizationId: string,
  rows: ReadonlyArray<{
    id: string;
    itemId: string;
    number: number;
    state: "draft";
    fields: FaqVersionFields;
    createdBy: FaqAuthorRef;
  }>,
): Promise<void> {
  for (const chunk of chunks(rows)) {
    const values = chunk.map((v) => {
      const f = v.fields;
      return sql`(${v.id}, ${v.itemId}, ${organizationId}, ${v.number}, ${v.state},
                  ${f.question}, ${f.questionKey}, ${f.answer}, ${f.category},
                  ${textArray(f.keywords)}, ${f.sensitive}, ${v.createdBy.type}, ${v.createdBy.id})`;
    });
    await db.execute(
      sql`INSERT INTO faq_item_versions
            (id, item_id, organization_id, number, state, question, question_key, answer,
             category, keywords, sensitive, created_by_type, created_by_id)
          VALUES ${sql.join(values, sql`, `)}`,
    );
  }
}

/**
 * Which of `keys` (normalized questions) are already the `question_key` of
 * a `draft`, `in_review` or `published` version of an item of the
 * organization that is not archived.
 */
export async function findLiveFaqQuestionKeys(
  db: FaqDbOrTx,
  organizationId: string,
  keys: readonly string[],
): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const res = await db.execute(
    sql`SELECT DISTINCT v.question_key
          FROM faq_item_versions v
          JOIN faq_items i ON i.id = v.item_id AND i.organization_id = v.organization_id
         WHERE v.organization_id = ${organizationId}
           AND i.archived_at IS NULL
           AND v.state IN ('draft', 'in_review', 'published')
           AND v.question_key = ANY(${textArray(keys)})`,
  );
  return new Set(res.rows.map((row) => String((row as Raw)["question_key"])));
}

/**
 * Sets the fields of a version that is still a draft. Returns whether one was
 * updated. The validation the draft had goes with its old text: the four
 * validation columns are cleared in the same statement. The finding the
 * draft was created from, and the items its publication archives, stay.
 */
export async function updateFaqDraftVersion(
  db: FaqDbOrTx,
  organizationId: string,
  versionId: string,
  f: FaqVersionFields,
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_item_versions
           SET question = ${f.question},
               question_key = ${f.questionKey},
               answer = ${f.answer},
               category = ${f.category},
               keywords = ${textArray(f.keywords)},
               sensitive = ${f.sensitive},
               validation_state = NULL,
               validation_json = NULL,
               validated_at = NULL,
               validation_request_id = NULL,
               updated_at = now()
         WHERE organization_id = ${organizationId}
           AND id = ${versionId}
           AND state = 'draft'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Sets a version's state. `in_review` records who submitted it and when;
 * `published` records who published it and when; back to `draft` clears the
 * submission, and with it what the version recorded of its evaluation (the
 * round that evaluated it, or why none was made): that was of the change as
 * it was sent to review. `superseded` and `discarded` keep what the version
 * recorded, and so does `published`.
 *
 * No state touches the finding of the auditor a version was created from,
 * nor the items its publication archives: a version returned to draft is
 * still the version of that merge when it is submitted and published again,
 * and a discarded one is never published.
 */
export async function setFaqVersionState(
  db: FaqDbOrTx,
  organizationId: string,
  versionId: string,
  to: FaqVersionState,
  author: FaqAuthorRef,
): Promise<void> {
  let extra = sql``;
  if (to === "in_review") {
    extra = sql`, submitted_at = now(), submitted_by_type = ${author.type},
                submitted_by_id = ${author.id}`;
  } else if (to === "published") {
    extra = sql`, published_at = now(), published_by_type = ${author.type},
                published_by_id = ${author.id}`;
  } else if (to === "draft") {
    extra = sql`, submitted_at = NULL, submitted_by_type = NULL, submitted_by_id = NULL,
                evaluation_run_id = NULL, evaluation_skip = NULL`;
  }
  await db.execute(
    sql`UPDATE faq_item_versions
           SET state = ${to}, updated_at = now()${extra}
         WHERE organization_id = ${organizationId} AND id = ${versionId}`,
  );
}

// ----- The evaluation of a change sent to review -----
//
// What a version records of its evaluation is bookkeeping, as its validation
// is: none of these writes changes the version's text or its `updated_at`,
// and none touches the item (no `revision`, no `updated_at`). A caller's
// `base_revision` stays valid across them.

/**
 * Records on versions in review what became of their evaluation: the round
 * that evaluates them (`runId`, and the reason is cleared), or why no round
 * was made (`skip`, and no round). One statement. Only a version that is
 * still in review is written: one that was returned to draft, published or
 * discarded meanwhile keeps what it has. Returns how many versions were
 * written. A list with no id sends nothing to the database.
 */
export async function setFaqVersionEvaluation(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    versionIds: readonly string[];
    runId: string | null;
    skip: FaqEvaluationSkip | null;
  },
): Promise<number> {
  if (v.runId !== null && v.skip !== null) {
    throw errors.internal("faq: a version records its round or why it has none, never both");
  }
  const ids = v.versionIds.filter(isFaqId);
  if (!isFaqId(v.organizationId) || ids.length === 0) return 0;
  const res = await db.execute(
    sql`UPDATE faq_item_versions
           SET evaluation_run_id = ${v.runId}, evaluation_skip = ${v.skip}
         WHERE organization_id = ${v.organizationId}
           AND id = ANY(${uuidArray(ids)})
           AND state = 'in_review'
     RETURNING id`,
  );
  return res.rows.length;
}

/**
 * The changes a review round lays over what is published, of these versions
 * of the organization, in the order the versions are given: each one that is
 * still in review (so the pending version of its item), has an answer and is
 * of an item that is not archived. Any other is left out.
 *
 * Two statements. The first locks the items of the versions until the
 * caller's transaction ends, in the order of their ids (the order every
 * statement that locks several items uses). The second reads the versions,
 * once the locks are held: what a save, a return to draft or a publication
 * committed while the lock was awaited is what is read, and nothing changes
 * the versions afterwards.
 */
export async function lockFaqReviewChanges(
  db: FaqDbOrTx,
  organizationId: string,
  versionIds: readonly string[],
): Promise<FaqReviewChange[]> {
  const ids = versionIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return [];
  await db.execute(
    sql`SELECT i.id
          FROM faq_items i
         WHERE i.organization_id = ${organizationId}
           AND i.id IN (SELECT v.item_id FROM faq_item_versions v
                         WHERE v.organization_id = ${organizationId}
                           AND v.id = ANY(${uuidArray(ids)}))
         ORDER BY i.id
           FOR UPDATE OF i`,
  );
  const res = await db.execute(
    sql`SELECT v.id AS version_id, v.item_id, v.question, v.answer, v.keywords, v.category,
               v.sensitive
          FROM faq_item_versions v
          JOIN faq_items i ON i.id = v.item_id AND i.organization_id = v.organization_id
         WHERE v.organization_id = ${organizationId}
           AND v.id = ANY(${uuidArray(ids)})
           AND v.state = 'in_review'
           AND v.answer IS NOT NULL
           AND i.archived_at IS NULL`,
  );
  const found = new Map<string, FaqReviewChange>();
  for (const row of res.rows) {
    const r = row as Raw;
    const keywords = r["keywords"];
    if (!Array.isArray(keywords)) throw errors.internal("faq: unexpected keywords value");
    const versionId = String(r["version_id"]);
    found.set(versionId.toLowerCase(), {
      item_id: String(r["item_id"]),
      version_id: versionId,
      question: String(r["question"]),
      answer: String(r["answer"]),
      keywords: keywords.map(String),
      category: textOrNull(r["category"]),
      sensitive: r["sensitive"] === true,
    });
  }
  const changes: FaqReviewChange[] = [];
  for (const id of ids) {
    const change = found.get(id.toLowerCase());
    if (change === undefined) continue;
    changes.push(change);
    // A version named twice is one change.
    found.delete(id.toLowerCase());
  }
  return changes;
}

/**
 * Locks these items of the organization until the caller's transaction ends,
 * in the order of their ids (the order every statement that locks several
 * items uses), and returns the ids of the ones that are the organization's,
 * in that order. Nothing of them is read: the caller reads each one
 * afterwards, under its lock. A list with no id sends nothing to the
 * database.
 */
export async function lockFaqItems(
  db: FaqDbOrTx,
  organizationId: string,
  itemIds: readonly string[],
): Promise<string[]> {
  const ids = itemIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return [];
  const res = await db.execute(
    sql`SELECT i.id
          FROM faq_items i
         WHERE i.organization_id = ${organizationId}
           AND i.id = ANY(${uuidArray(ids)})
         ORDER BY i.id
           FOR UPDATE OF i`,
  );
  return res.rows.map((row) => String((row as Raw)["id"]));
}

/** Archives the item: when, and by whom. */
export async function archiveFaqItemRow(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
  author: FaqAuthorRef,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET archived_at = now(), archived_by_type = ${author.type},
               archived_by_id = ${author.id}, updated_at = now()
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/** Clears the item's archiving. */
export async function unarchiveFaqItemRow(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET archived_at = NULL, archived_by_type = NULL, archived_by_id = NULL,
               updated_at = now()
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/**
 * Marks the item as changed now and adds 1 to its revision. Called once per
 * write that changes anything, in the write's transaction.
 */
export async function touchFaqItem(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items SET updated_at = now(), revision = revision + 1
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

// ----- Reads of the whole FAQ -----

/**
 * One row per item of the organization with its displayed status (the
 * policy's `itemStatus`, in SQL) and its head version (pending; else
 * published; else the highest number). The unique indexes allow at most one
 * published and one pending version per item, so the joins never multiply
 * rows. With how much the item was asked, and what the last validation of
 * its published version concluded.
 */
function itemStates(organizationId: string): SQL {
  return sql`SELECT i.id, i.organization_id, i.source, i.revision, i.updated_at, i.index_state,
                    i.asked_count, i.last_asked_at,
                    pub.validation_state AS published_validation_state,
                    CASE WHEN i.archived_at IS NOT NULL THEN 'archived'
                         WHEN pub.id IS NOT NULL THEN 'published'
                         WHEN pen.id IS NOT NULL THEN pen.state
                         ELSE 'draft' END AS status,
                    (i.archived_at IS NULL AND pub.id IS NOT NULL AND pen.id IS NOT NULL)
                      AS has_pending_change,
                    CASE WHEN i.archived_at IS NULL THEN pen.state END AS pending_state,
                    h.id AS head_version_id, h.question, h.answer, h.category, h.sensitive
               FROM faq_items i
               LEFT JOIN faq_item_versions pub
                 ON pub.item_id = i.id AND pub.organization_id = i.organization_id
                AND pub.state = 'published'
               LEFT JOIN faq_item_versions pen
                 ON pen.item_id = i.id AND pen.organization_id = i.organization_id
                AND pen.state IN ('draft', 'in_review')
               LEFT JOIN LATERAL (
                 SELECT v.id, v.question, v.answer, v.category, v.sensitive
                   FROM faq_item_versions v
                  WHERE v.item_id = i.id AND v.organization_id = i.organization_id
                  ORDER BY CASE WHEN v.state IN ('draft', 'in_review') THEN 0
                                WHEN v.state = 'published' THEN 1
                                ELSE 2 END,
                           v.number DESC
                  LIMIT 1
               ) h ON true
              WHERE i.organization_id = ${organizationId}`;
}

/**
 * Per item of the organization that test questions in use refer to: how many
 * of them have a last result, and how many of those passed. One row per
 * item, so joining it never multiplies the items.
 */
function itemEvaluations(organizationId: string): SQL {
  return sql`SELECT q.item_id,
                    count(*)::int AS measured,
                    count(*) FILTER (WHERE q.last_passed)::int AS passed
               FROM faq_evaluation_questions q
              WHERE q.organization_id = ${organizationId}
                AND q.active
                AND q.item_id IS NOT NULL
                AND q.last_passed IS NOT NULL
              GROUP BY q.item_id`;
}

/**
 * Per item of the organization that open findings of the auditor name: how
 * many of them. One row per item, so joining it never multiplies the items.
 */
function itemOpenFindings(organizationId: string): SQL {
  return sql`SELECT u.item_id, count(*)::int AS open_findings
               FROM faq_audit_findings f
              CROSS JOIN LATERAL unnest(f.item_ids) AS u(item_id)
              WHERE f.organization_id = ${organizationId}
                AND f.state = 'open'
              GROUP BY u.item_id`;
}

/**
 * The items of the organization that an open finding of the auditor says
 * contradict another item, each once: joining it never multiplies the items.
 */
function itemsInOpenContradiction(organizationId: string): SQL {
  return sql`SELECT DISTINCT u.item_id
               FROM faq_audit_findings f
              CROSS JOIN LATERAL unnest(f.item_ids) AS u(item_id)
              WHERE f.organization_id = ${organizationId}
                AND f.state = 'open'
                AND f.type = 'contradiction'`;
}

/**
 * A page of the organization's items and how many there are in all with the
 * same filters. Without a `status` filter, archived items are left out. `q`
 * matches the head version's question or answer, case-insensitively, with
 * `%`, `_` and `\` taken literally.
 *
 * Each line carries what the evaluation measured of its item, joined in the
 * same statement (never one query per line); an item that is archived or has
 * nothing published carries zero of both, as it has no confidence to show.
 * `confidence_below` keeps only the items that have a confidence, and one
 * below that percentage: `passed * 100 < confidence_below * measured`.
 *
 * Each line also carries how many open findings of the auditor name its
 * item, joined in that same statement.
 *
 * The order is `filters.sort`: `updated` (the default) puts the most
 * recently changed first; `asked` the most asked first, then the most
 * recently asked (an item nobody asked about last), then the id.
 */
export async function listFaqItemsPage(
  db: FaqDbOrTx,
  organizationId: string,
  filters: FaqListFilterValues,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqItemSummaryRow[]; total: number }> {
  const conditions: SQL[] = [
    filters.status !== undefined ? sql`s.status = ${filters.status}` : sql`s.status <> 'archived'`,
  ];
  if (filters.pending_state !== undefined) {
    conditions.push(sql`s.pending_state = ${filters.pending_state}`);
  }
  if (filters.category !== undefined) conditions.push(sql`s.category = ${filters.category}`);
  if (filters.source !== undefined) conditions.push(sql`s.source = ${filters.source}`);
  if (filters.q !== undefined) {
    const pattern = containsPattern(filters.q);
    conditions.push(
      sql`(s.question ILIKE ${pattern} ESCAPE '\\' OR s.answer ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  if (filters.confidence_below !== undefined) {
    // Only an item that shows a confidence: published, with a measured question.
    conditions.push(
      sql`(s.status = 'published' AND ev.measured > 0
           AND ev.passed * 100 < ${filters.confidence_below} * ev.measured)`,
    );
  }
  const where = sql.join(conditions, sql` AND `);
  const order =
    filters.sort === "asked"
      ? sql`s.asked_count DESC, s.last_asked_at DESC NULLS LAST, s.id`
      : sql`s.updated_at DESC, s.id DESC`;
  const from = sql`(${itemStates(organizationId)}) s
          LEFT JOIN (${itemEvaluations(organizationId)}) ev ON ev.item_id = s.id`;
  // Joined to the page only: no filter looks at the findings, so the count
  // of the lines does not need them.
  const findings = sql`LEFT JOIN (${itemOpenFindings(organizationId)}) af ON af.item_id = s.id`;

  const res = await db.execute(
    sql`SELECT s.id, s.organization_id, s.source, s.status, s.has_pending_change,
               s.pending_state, s.head_version_id, s.question, s.category, s.sensitive,
               s.revision, s.updated_at, s.index_state, s.asked_count, s.last_asked_at,
               CASE WHEN s.status = 'published' THEN coalesce(ev.measured, 0) ELSE 0 END
                 AS evaluation_measured,
               CASE WHEN s.status = 'published' THEN coalesce(ev.passed, 0) ELSE 0 END
                 AS evaluation_passed,
               coalesce(af.open_findings, 0) AS open_findings
          FROM ${from}
          ${findings}
         WHERE ${where}
         ORDER BY ${order}
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(sql`SELECT count(*)::int AS n FROM ${from} WHERE ${where}`);
  return {
    rows: res.rows.map(toSummaryRow),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

/**
 * The item's versions that are or were published (`published`,
 * `superseded`) and its pending one, newest first, each with the evaluation
 * of the change it is, in the one statement. Discarded versions are not
 * listed.
 */
export async function listFaqVersions(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<FaqVersionView[]> {
  const res = await db.execute(
    sql`SELECT ${VERSION_VIEW_SELECT}
          FROM ${VERSION_VIEW_FROM}
         WHERE v.organization_id = ${organizationId}
           AND v.item_id = ${itemId}
           AND v.state IN ('published', 'superseded', 'draft', 'in_review')
         ORDER BY v.number DESC`,
  );
  return res.rows.map(toVersionView).filter((v): v is FaqVersionView => v !== null);
}

/** The distinct categories of the head versions of items not archived, alphabetically. */
export async function listFaqCategories(db: FaqDbOrTx, organizationId: string): Promise<string[]> {
  const res = await db.execute(
    sql`SELECT DISTINCT s.category FROM (${itemStates(organizationId)}) s
         WHERE s.status <> 'archived' AND s.category IS NOT NULL
         ORDER BY s.category`,
  );
  return res.rows.map((row) => String((row as Raw)["category"]));
}

/**
 * How many items are in each displayed status, how many published items
 * have a pending change, how many items not archived have their pending
 * version in review (published or not), how many items (archived ones
 * included) await a result of the search copy or had their last request
 * fail, and how many unanswered searches still wait in the line. Then what
 * came from use and what was checked: how many candidate questions there are
 * (source `usage`, never published, not archived), and how many items not
 * archived have a published version whose last validation found nothing to
 * point out and are in no open finding of the auditor of type
 * `contradiction`: what a validation found consistent is not counted as
 * validated while the auditor says it contradicts another item.
 */
export async function summarizeFaq(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqSummaryCounts> {
  const res = await db.execute(
    sql`SELECT count(*) FILTER (WHERE s.status = 'draft')::int AS draft,
               count(*) FILTER (WHERE s.status = 'in_review')::int AS in_review,
               count(*) FILTER (WHERE s.status = 'published')::int AS published,
               count(*) FILTER (WHERE s.status = 'archived')::int AS archived,
               count(*) FILTER (WHERE s.has_pending_change)::int AS with_pending_change,
               count(*) FILTER (WHERE s.pending_state = 'in_review')::int AS pending_in_review,
               count(*) FILTER (WHERE s.index_state = 'pending')::int AS index_pending,
               count(*) FILTER (WHERE s.index_state = 'failed')::int AS index_failed,
               count(*) FILTER (WHERE s.status = 'published'
                                  AND s.published_validation_state = 'consistent'
                                  AND oc.item_id IS NULL)::int
                 AS validated,
               (SELECT count(*) FROM faq_unanswered u
                 WHERE u.organization_id = ${organizationId}
                   AND u.status = 'waiting')::int AS unanswered_waiting,
               (SELECT count(*) FROM faq_items c
                 WHERE c.organization_id = ${organizationId}
                   AND c.source = 'usage'
                   AND c.archived_at IS NULL
                   AND ${neverPublished("c")})::int AS usage_candidates
          FROM (${itemStates(organizationId)}) s
          LEFT JOIN (${itemsInOpenContradiction(organizationId)}) oc ON oc.item_id = s.id`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  return {
    draft: Number(r["draft"] ?? 0),
    in_review: Number(r["in_review"] ?? 0),
    published: Number(r["published"] ?? 0),
    archived: Number(r["archived"] ?? 0),
    with_pending_change: Number(r["with_pending_change"] ?? 0),
    pending_in_review: Number(r["pending_in_review"] ?? 0),
    index_pending: Number(r["index_pending"] ?? 0),
    index_failed: Number(r["index_failed"] ?? 0),
    unanswered_waiting: Number(r["unanswered_waiting"] ?? 0),
    usage_candidates: Number(r["usage_candidates"] ?? 0),
    validated: Number(r["validated"] ?? 0),
  };
}

/**
 * How many items of the organization are published, not archived, and not
 * held by the search copy at their published version, leaving out the ones
 * whose index state is `pending` or `failed` (the summary counts those): an
 * item never sent (`not_indexed`), or one the copy holds at another version.
 * With the summary's two counts it gives each item not in step once
 * (`readiness-policy.ts`). One statement.
 */
export async function countFaqPublishedNotIndexed(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n
          FROM faq_items i
          JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
         WHERE i.organization_id = ${organizationId}
           AND i.archived_at IS NULL
           AND i.index_state NOT IN ('pending', 'failed')
           AND NOT (i.index_state = 'indexed' AND i.indexed_version_id IS NOT DISTINCT FROM pub.id)`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

// ----- The search copy -----
//
// These writes are bookkeeping about the copy the harness keeps, not content
// writes: none of them adds to `revision` or changes `updated_at`. A caller's
// `base_revision` stays valid across them, and the list keeps its order.

/**
 * Records that a request about the item was sent and its result is awaited:
 * `pending`, with the request's id, when it was sent (`requestedAt`, or the
 * database's clock when null) and how many times. Clears the last error.
 */
export async function setFaqIndexPending(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    itemId: string;
    requestId: string;
    attempts: number;
    requestedAt: Date | null;
  },
): Promise<void> {
  const requestedAt =
    v.requestedAt === null ? sql`now()` : sql`${v.requestedAt.toISOString()}::timestamptz`;
  await db.execute(
    sql`UPDATE faq_items
           SET index_state = 'pending', index_request_id = ${v.requestId},
               index_requested_at = ${requestedAt}, index_attempts = ${v.attempts},
               index_error = NULL
         WHERE organization_id = ${v.organizationId} AND id = ${v.itemId}`,
  );
}

/** Records that the search copy holds this version of the item, since now. */
export async function setFaqIndexed(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
  versionId: string | null,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET index_state = 'indexed', indexed_version_id = ${versionId}, indexed_at = now(),
               index_error = NULL, index_request_id = NULL
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/** Records that the search copy holds nothing of the item. */
export async function setFaqNotIndexed(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET index_state = 'not_indexed', indexed_version_id = NULL, indexed_at = NULL,
               index_error = NULL, index_request_id = NULL
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/**
 * Records that the last request about the item failed, with its code. What
 * the copy was last known to hold (`indexed_version_id`, `indexed_at`) is
 * kept.
 */
export async function setFaqIndexFailed(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
  error: FaqIndexError,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET index_state = 'failed', index_error = ${error}, index_request_id = NULL
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/**
 * The organization's item whose awaited request is this one, its row locked
 * until the caller's transaction ends; null when no item awaits it.
 */
export async function findFaqItemByIndexRequest(
  db: FaqDbOrTx,
  organizationId: string,
  requestId: string,
): Promise<FaqItemRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(requestId)) return null;
  const res = await db.execute(
    sql`SELECT ${ITEM_SELECT} FROM faq_items
         WHERE organization_id = ${organizationId}
           AND index_request_id = ${requestId}
           AND index_state = 'pending'
           FOR UPDATE`,
  );
  return toItemRow(res.rows[0]);
}

/**
 * Up to `limit` items, of any organization, whose request was sent before
 * `before` and still has no result, oldest first, their rows locked until
 * the caller's transaction ends. Rows another transaction holds are skipped,
 * so two sweeps never take the same item. The only read here that is not of
 * one organization: the sweep is the platform's; what it writes afterwards
 * is scoped by each row's organization.
 */
export async function lockDueFaqIndexItems(
  db: FaqDbOrTx,
  before: Date,
  limit: number,
): Promise<FaqItemRow[]> {
  const res = await db.execute(
    sql`SELECT ${ITEM_SELECT} FROM faq_items
         WHERE index_state = 'pending'
           AND (index_requested_at IS NULL
                OR index_requested_at < ${before.toISOString()}::timestamptz)
         ORDER BY index_requested_at NULLS FIRST, id
         LIMIT ${limit}
           FOR UPDATE SKIP LOCKED`,
  );
  return res.rows.map(toItemRow).filter((row): row is FaqItemRow => row !== null);
}

/**
 * The organization's next `limit` items by id, after `afterId` (from the
 * first one when null), their rows locked until the caller's transaction
 * ends.
 */
export async function lockFaqItemsBlock(
  db: FaqDbOrTx,
  organizationId: string,
  afterId: string | null,
  limit: number,
): Promise<FaqItemRow[]> {
  const after = afterId === null ? sql`` : sql` AND id > ${afterId}`;
  const res = await db.execute(
    sql`SELECT ${ITEM_SELECT} FROM faq_items
         WHERE organization_id = ${organizationId}${after}
         ORDER BY id
         LIMIT ${limit}
           FOR UPDATE`,
  );
  return res.rows.map(toItemRow).filter((row): row is FaqItemRow => row !== null);
}

/** The published version of each of these items that has one, by item id. */
export async function publishedFaqVersionsOf(
  db: FaqDbOrTx,
  itemIds: readonly string[],
): Promise<Map<string, FaqVersionRow>> {
  const found = new Map<string, FaqVersionRow>();
  if (itemIds.length === 0) return found;
  const res = await db.execute(
    sql`SELECT ${VERSION_SELECT} FROM faq_item_versions
         WHERE item_id = ANY(${uuidArray(itemIds)}) AND state = 'published'`,
  );
  for (const row of res.rows) {
    const version = toVersionRow(row);
    if (version) found.set(version.item_id, version);
  }
  return found;
}

/**
 * The ids of the organization's items the search copy should hold (not
 * archived, with a published version), by id, at most `limit`.
 */
export async function listFaqIndexKeepIds(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<string[]> {
  const res = await db.execute(
    sql`SELECT i.id
          FROM faq_items i
          JOIN faq_item_versions v
            ON v.item_id = i.id AND v.organization_id = i.organization_id
           AND v.state = 'published'
         WHERE i.organization_id = ${organizationId}
           AND i.archived_at IS NULL
         ORDER BY i.id
         LIMIT ${limit}`,
  );
  return res.rows.map((row) => String((row as Raw)["id"]));
}

/** Whether the organization exists. */
export async function faqOrganizationExists(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<boolean> {
  if (!isFaqId(organizationId)) return false;
  const res = await db.execute(sql`SELECT 1 AS ok FROM organizations WHERE id = ${organizationId}`);
  return res.rows.length > 0;
}

// ----- Unanswered searches -----

/**
 * Puts searches that found nothing in the waiting line, one `waiting` row
 * each, in one statement. An empty list sends nothing to the database.
 *
 * The text of a search is customer speech and travels as a query parameter:
 * a caller that logs a failure of this write logs its SQLSTATE, never the
 * error itself.
 */
export async function insertFaqUnanswered(
  db: FaqDbOrTx,
  rows: readonly FaqUnansweredInsert[],
): Promise<void> {
  if (rows.length === 0) return;
  const values = rows.map(
    (r) =>
      sql`(${r.id}, ${r.organizationId}, ${r.executionId}, ${r.conversationId}, ${r.mode},
           ${r.queryText}, ${r.bestScore}, 'waiting')`,
  );
  await db.execute(
    sql`INSERT INTO faq_unanswered
          (id, organization_id, execution_id, conversation_id, mode, query_text, best_score,
           status)
        VALUES ${sql.join(values, sql`, `)}`,
  );
}

/**
 * Erases the text of the searches, of any organization, that have waited
 * since before `before`: in one statement each becomes `expired`, loses its
 * text and records when (`now`). A `waiting` row always has its text, so the
 * status and the text change together. Returns how many were erased.
 */
export async function expireFaqUnanswered(db: FaqDbOrTx, before: Date, now: Date): Promise<number> {
  const res = await db.execute(
    sql`WITH erased AS (
          UPDATE faq_unanswered
             SET status = 'expired', query_text = NULL,
                 text_erased_at = ${now.toISOString()}::timestamptz
           WHERE status = 'waiting'
             AND created_at < ${before.toISOString()}::timestamptz
       RETURNING 1)
        SELECT count(*)::int AS n FROM erased`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

// ----- The triage of the unanswered searches -----
//
// A candidate is an item of source `usage` no version of which was ever
// published, archived or not: a question customers asked that the
// organization has not answered yet, or one it discarded. The three
// statements that look for candidates share that condition.

/** A search taken for its triage: its text is customer speech. */
export interface FaqUnansweredTaken {
  id: string;
  query_text: string;
  /** How many times its triage was tried, this one included. */
  triage_attempts: number;
}

/** A candidate question as a triage is told about it. */
export interface FaqTriageCandidateRow {
  item_id: string;
  question: string;
}

/**
 * Up to `limit` organizations a triage can start for now: with a search that
 * waits, has its text and was tried fewer than `maxAttempts` times; with no
 * triage on the queue; and with fewer than `perWindow` triages in the last
 * `windowSeconds`, by the database's clock. The one whose search waits
 * longest comes first. Not of one organization: the sweep is the platform's.
 * Nothing is locked here: each start takes its own organization's lock and
 * checks again.
 */
export async function listFaqTriageDueOrganizations(
  db: FaqDbOrTx,
  v: { maxAttempts: number; perWindow: number; windowSeconds: number; limit: number },
): Promise<string[]> {
  const res = await db.execute(
    sql`SELECT w.organization_id
          FROM (SELECT organization_id, min(created_at) AS oldest
                  FROM faq_unanswered
                 WHERE status = 'waiting'
                   AND query_text IS NOT NULL
                   AND triage_attempts < ${v.maxAttempts}
                 GROUP BY organization_id) w
         WHERE NOT EXISTS (SELECT 1 FROM faq_ai_requests q
                            WHERE q.organization_id = w.organization_id
                              AND q.kind = 'triage'
                              AND q.state = 'queued')
           AND (SELECT count(*) FROM faq_ai_requests d
                 WHERE d.organization_id = w.organization_id
                   AND d.kind = 'triage'
                   AND d.created_at > now() - make_interval(secs => ${v.windowSeconds}))
               < ${v.perWindow}
         ORDER BY w.oldest, w.organization_id
         LIMIT ${v.limit}`,
  );
  return res.rows.map((row) => String((row as Raw)["organization_id"]));
}

/**
 * Takes the organization's next search for its triage and counts the
 * attempt, in one statement: among the ones that wait, have their text and
 * were tried fewer than `maxAttempts` times, the one tried least, then the
 * oldest. Its row is locked until the caller's transaction ends; a row
 * another transaction holds is skipped. The search still waits, with its
 * text. Returns null when there is none.
 */
export async function takeNextFaqUnanswered(
  db: FaqDbOrTx,
  organizationId: string,
  maxAttempts: number,
): Promise<FaqUnansweredTaken | null> {
  if (!isFaqId(organizationId)) return null;
  const res = await db.execute(
    sql`WITH next AS (
          SELECT id FROM faq_unanswered
           WHERE organization_id = ${organizationId}
             AND status = 'waiting'
             AND query_text IS NOT NULL
             AND triage_attempts < ${maxAttempts}
           ORDER BY triage_attempts, created_at, id
           LIMIT 1
             FOR UPDATE SKIP LOCKED)
        UPDATE faq_unanswered u
           SET triage_attempts = u.triage_attempts + 1
          FROM next
         WHERE u.id = next.id AND u.status = 'waiting'
     RETURNING u.id, u.query_text, u.triage_attempts`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return {
    id: String(row["id"]),
    query_text: String(row["query_text"]),
    triage_attempts: Number(row["triage_attempts"]),
  };
}

/**
 * The organization's candidates, each with the question of its head version:
 * the most asked first, then the most recently asked, at most `limit`.
 */
export async function listFaqTriageCandidates(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<FaqTriageCandidateRow[]> {
  const res = await db.execute(
    sql`SELECT i.id AS item_id, h.question
          FROM faq_items i
          JOIN LATERAL (
            SELECT v.question
              FROM faq_item_versions v
             WHERE v.item_id = i.id AND v.organization_id = i.organization_id
             ORDER BY ${headFirst("v")}
             LIMIT 1
          ) h ON true
         WHERE i.organization_id = ${organizationId}
           AND i.source = 'usage'
           AND ${neverPublished("i")}
         ORDER BY i.asked_count DESC, i.last_asked_at DESC NULLS LAST, i.id
         LIMIT ${limit}`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return { item_id: String(r["item_id"]), question: String(r["question"]) };
  });
}

/**
 * Whether the item is a candidate of the organization. When it is, its row is
 * locked until the caller's transaction ends, so that it stays one.
 */
export async function lockFaqTriageCandidate(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<boolean> {
  if (!isFaqId(organizationId) || !isFaqId(itemId)) return false;
  const res = await db.execute(
    sql`SELECT i.id
          FROM faq_items i
         WHERE i.organization_id = ${organizationId}
           AND i.id = ${itemId}
           AND i.source = 'usage'
           AND ${neverPublished("i")}
           FOR UPDATE OF i`,
  );
  return res.rows.length > 0;
}

/**
 * The organization's candidate whose head version has this `question_key`,
 * its row locked until the caller's transaction ends, or null. When several
 * ask the same, one that is not archived comes before an archived one, then
 * the most asked.
 */
export async function lockFaqTriageCandidateByKey(
  db: FaqDbOrTx,
  organizationId: string,
  questionKey: string,
): Promise<string | null> {
  if (!isFaqId(organizationId)) return null;
  const res = await db.execute(
    sql`SELECT i.id
          FROM faq_item_versions v
          JOIN faq_items i ON i.id = v.item_id AND i.organization_id = v.organization_id
         WHERE v.organization_id = ${organizationId}
           AND v.question_key = ${questionKey}
           AND i.source = 'usage'
           AND ${neverPublished("i")}
           AND v.id = (SELECT h.id FROM faq_item_versions h
                        WHERE h.item_id = i.id AND h.organization_id = i.organization_id
                        ORDER BY ${headFirst("h")}
                        LIMIT 1)
         ORDER BY (i.archived_at IS NOT NULL), i.asked_count DESC, i.id
         LIMIT 1
           FOR UPDATE OF i`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

/**
 * Counts one more asking of the item, now. Not a content write: the item's
 * `revision` and `updated_at` are left alone, so a caller's `base_revision`
 * stays valid and the list keeps its order by the last change.
 */
export async function countFaqItemAsked(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE faq_items
           SET asked_count = asked_count + 1, last_asked_at = now()
         WHERE organization_id = ${organizationId} AND id = ${itemId}`,
  );
}

/**
 * Whether the organization's search still waits. When it does, its row is
 * locked until the caller's transaction ends: nothing else takes it out of
 * `waiting` meanwhile.
 */
export async function lockWaitingFaqUnanswered(
  db: FaqDbOrTx,
  organizationId: string,
  unansweredId: string,
): Promise<boolean> {
  if (!isFaqId(organizationId) || !isFaqId(unansweredId)) return false;
  const res = await db.execute(
    sql`SELECT id FROM faq_unanswered
         WHERE organization_id = ${organizationId}
           AND id = ${unansweredId}
           AND status = 'waiting'
           FOR UPDATE`,
  );
  return res.rows.length > 0;
}

/**
 * Records what the triage decided about a search, in one statement: its new
 * status, the candidate it matched or created, the reason of a discard, and
 * its text erased, with when. Only a search that still waits is changed.
 * Returns whether one was.
 */
export async function closeFaqUnanswered(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    unansweredId: string;
    /** What a triage can make of a search; `expired` is the sweep's. */
    status: Exclude<FaqUnansweredStatus, "waiting" | "expired">;
    itemId: string | null;
    discardReason: FaqTriageDiscardReason | null;
  },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_unanswered
           SET status = ${v.status}, query_text = NULL, text_erased_at = now(),
               item_id = ${v.itemId}, discard_reason = ${v.discardReason}
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.unansweredId}
           AND status = 'waiting'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- Requests that call a language model -----
//
// One row of `faq_ai_requests` per request put on the knowledge requests
// queue for a task that calls a model. The row never holds the text the
// request is about.

/**
 * How many requests of the kind the organization made in the last
 * `windowSeconds`, when the oldest of them was made, and the database's
 * clock: what the limit of a kind is decided with.
 */
export async function countFaqAiRequestsInWindow(
  db: FaqDbOrTx,
  organizationId: string,
  kind: FaqAiKind,
  windowSeconds: number,
): Promise<{ count: number; oldest: Date | null; now: Date }> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n, min(created_at) AS oldest, now() AS now
          FROM faq_ai_requests
         WHERE organization_id = ${organizationId}
           AND kind = ${kind}
           AND created_at > now() - make_interval(secs => ${windowSeconds})`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  return {
    count: Number(r["n"] ?? 0),
    oldest: asDateOrNull(r["oldest"]),
    now: asDate(r["now"]),
  };
}

/**
 * Inserts a request, `queued`, with who asked, what it is about and its
 * deadline (`timeoutSeconds` from the database's clock). With a version, the
 * time the version was last changed is copied from the version's row in the
 * same statement: `writeFaqVersionValidation` compares the two later, and a
 * value that went through a JavaScript date would never be equal again.
 */
export async function insertFaqAiRequest(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    kind: FaqAiKind;
    requestedBy: FaqAuthorRef;
    itemId: string | null;
    versionId: string | null;
    unansweredId: string | null;
    timeoutSeconds: number;
  },
): Promise<FaqAiRequestRow> {
  const res = await db.execute(
    sql`INSERT INTO faq_ai_requests
          (id, organization_id, kind, state, requested_by_type, requested_by_id, item_id,
           version_id, version_updated_at, unanswered_id, deadline_at)
        VALUES (${v.id}, ${v.organizationId}, ${v.kind}, 'queued', ${v.requestedBy.type},
                ${v.requestedBy.id}, ${v.itemId}, ${v.versionId},
                (SELECT updated_at FROM faq_item_versions
                  WHERE organization_id = ${v.organizationId} AND id = ${v.versionId}),
                ${v.unansweredId}, now() + make_interval(secs => ${v.timeoutSeconds}))
     RETURNING ${AI_REQUEST_SELECT}`,
  );
  const row = toAiRequestRow(res.rows[0]);
  if (!row) throw errors.internal("faq: the request that was inserted did not come back");
  return row;
}

/** Whether the organization has a request of the kind that is still on the queue. */
export async function hasQueuedFaqAiRequest(
  db: FaqDbOrTx,
  organizationId: string,
  kind: FaqAiKind,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM faq_ai_requests
         WHERE organization_id = ${organizationId} AND kind = ${kind} AND state = 'queued'
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/** The organization's request with this id, or null. */
export async function findFaqAiRequest(
  db: FaqDbOrTx,
  organizationId: string,
  requestId: string,
): Promise<FaqAiRequestRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(requestId)) return null;
  const res = await db.execute(
    sql`SELECT ${AI_REQUEST_SELECT} FROM faq_ai_requests
         WHERE organization_id = ${organizationId} AND id = ${requestId}`,
  );
  return toAiRequestRow(res.rows[0]);
}

/**
 * Closes a request, in one statement: its state, its result or its error
 * code, what the model consumed and when. Only a request of that
 * organization and kind that is still `queued` is closed, so two workers
 * never both apply a result, and a result that comes after the deadline
 * changes nothing. Returns the row as it is now, or null when nothing was
 * closed.
 */
export async function closeFaqAiRequest(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    requestId: string;
    kind: FaqAiKind;
    state: "done" | "failed";
    result: unknown;
    errorCode: string | null;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cost_usd_micros: number | null;
      model: string;
    } | null;
  },
): Promise<FaqAiRequestRow | null> {
  const result = v.result === null || v.result === undefined ? null : JSON.stringify(v.result);
  const res = await db.execute(
    sql`UPDATE faq_ai_requests
           SET state = ${v.state}, result_json = ${result}::jsonb, error_code = ${v.errorCode},
               input_tokens = ${v.usage?.input_tokens ?? null},
               output_tokens = ${v.usage?.output_tokens ?? null},
               cost_usd_micros = ${v.usage?.cost_usd_micros ?? null},
               model = ${v.usage?.model ?? null},
               finished_at = now()
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.requestId}
           AND kind = ${v.kind}
           AND state = 'queued'
     RETURNING ${AI_REQUEST_SELECT}`,
  );
  return toAiRequestRow(res.rows[0]);
}

/**
 * Closes up to `limit` requests, of any organization and any kind, that are
 * still `queued` past their deadline: `failed` with `timeout`, finished at
 * `now`. One statement, oldest deadline first; rows another transaction holds
 * are skipped, so two sweeps never close the same request. Not of one
 * organization: the sweep is the platform's. Returns what was closed.
 */
export async function expireFaqAiRequests(
  db: FaqDbOrTx,
  now: Date,
  limit: number,
): Promise<Array<{ id: string; organization_id: string; kind: string }>> {
  const at = now.toISOString();
  const res = await db.execute(
    sql`WITH due AS (
          SELECT id FROM faq_ai_requests
           WHERE state = 'queued' AND deadline_at < ${at}::timestamptz
           ORDER BY deadline_at, id
           LIMIT ${limit}
             FOR UPDATE SKIP LOCKED)
        UPDATE faq_ai_requests r
           SET state = 'failed', error_code = 'timeout', finished_at = ${at}::timestamptz
          FROM due
         WHERE r.id = due.id AND r.state = 'queued'
     RETURNING r.id, r.organization_id, r.kind`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      id: String(r["id"]),
      organization_id: String(r["organization_id"]),
      kind: String(r["kind"]),
    };
  });
}

/**
 * Writes what a validation concluded on the version the request was about,
 * only if the version is still as it was when the request was made: the same
 * row, not changed since (its `updated_at` is the one the request recorded)
 * and still pending or published. Returns whether it was written.
 *
 * Not a content write: the version's own `updated_at` is left alone, and the
 * item is not touched (no `revision`, no `updated_at`).
 */
export async function writeFaqVersionValidation(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    requestId: string;
    state: FaqValidationState;
    /** `{ compared, findings }`. */
    json: unknown;
  },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_item_versions v
           SET validation_state = ${v.state},
               validation_json = ${JSON.stringify(v.json)}::jsonb,
               validated_at = now(),
               validation_request_id = r.id
          FROM faq_ai_requests r
         WHERE r.organization_id = ${v.organizationId}
           AND r.id = ${v.requestId}
           AND v.organization_id = r.organization_id
           AND v.id = r.version_id
           AND v.updated_at = r.version_updated_at
           AND v.state IN ('draft', 'in_review', 'published')
     RETURNING v.id`,
  );
  return res.rows.length > 0;
}

/** The organization's language tag, or null when there is no such organization. */
export async function readFaqOrganizationLocale(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<string | null> {
  if (!isFaqId(organizationId)) return null;
  const res = await db.execute(sql`SELECT locale FROM organizations WHERE id = ${organizationId}`);
  const row = res.rows[0] as Raw | undefined;
  return row ? textOrNull(row["locale"]) : null;
}

/** A service as a suggestion is told about it. The price is null when the service has none. */
export interface FaqServiceRow {
  name: string;
  duration_minutes: number;
  price_amount: number | null;
  currency: string;
}

/** The organization's active services, by name, at most `limit`. */
export async function listFaqActiveServices(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<FaqServiceRow[]> {
  const res = await db.execute(
    sql`SELECT name, duration_minutes, price_amount, currency
          FROM services
         WHERE organization_id = ${organizationId} AND is_active = true
         ORDER BY name, id
         LIMIT ${limit}`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      name: String(r["name"]),
      duration_minutes: Number(r["duration_minutes"]),
      // A numeric column: the driver hands it as text.
      price_amount: numberOrNull(r["price_amount"]),
      currency: String(r["currency"]),
    };
  });
}
