/**
 * Repository — the auditor of an organization's FAQ: its reports
 * (`faq_audit_runs`), its findings (`faq_audit_findings`) and the
 * conversation with it (`faq_audit_messages`). Parameterized SQL through the
 * handle it is given (no static @db import — flat-dist alias gate). Every
 * query filters by `organization_id`.
 *
 * A report is the AI request of the same id (`faq_ai_requests`, kind
 * `audit`): its state, who asked, its error and when it ended are the
 * request's, and are read with it.
 *
 * A finding names its items and, at the same position, the version of each
 * that was read (`item_ids`, `version_ids`). Which findings an item is in is
 * read through the GIN index of `item_ids` (`item_ids @> ARRAY[item]`).
 *
 * The explanation of a finding and the text of its fix are the
 * organization's content. They are written on the rows of
 * `faq_audit_findings` and read from there, and travel as query parameters:
 * a caller that logs a failure of one of these writes logs its SQLSTATE,
 * never the error itself.
 *
 * The conversation with the auditor is one per organization. A message is
 * of a person or of the auditor, and both of one turn share the AI request
 * of the turn (`faq_ai_requests`, kind `audit_chat`): where a message of a
 * person stands is the state of that request, read with it. The text of a
 * message is content too, and travels as a query parameter. A message is
 * read with the items it names and the finding it points at through joins:
 * one statement for the messages of a page, one for all their items, one for
 * all their findings and one for the items of those.
 *
 * The functions take a database or transaction handle first. What the
 * result of a report writes runs under the organization's FAQ lock
 * (`lockFaqOrganization`, `repository.ts`) and with the rows of the items it
 * names locked (`lockFaqAuditItems`). So do the two actions that turn the fix
 * of a finding into a change in review, which then lock the finding's own
 * row (`readFaqAuditFindingRow`) and make it applied
 * (`setFaqAuditFindingApplied`).
 *
 * A raw query returns a timestamptz column as the driver's text: every row
 * is converted here, so the row types hold `Date`.
 */

import { sql, type SQL } from "drizzle-orm";

import { errors } from "@/shared/errors.js";

import type {
  FaqAuditFindingOrigin,
  FaqAuditFindingState,
  FaqAuditFindingType,
  FaqAuditFindingWrite,
  FaqAuditFixKind,
  FaqAuditMessageRole,
  FaqAuditProposalOutcome,
  FaqAuditSeverity,
} from "./audit-policy.js";
import type { FaqAiState, FaqAuthorType } from "./policy.js";
import { isFaqId, type FaqAuthorRef, type FaqDbOrTx } from "./repository.js";

type Raw = Record<string, unknown>;

/** A report of the auditor, as `faq_audit_runs` stores it. Its id is the id of its AI request. */
export interface FaqAuditReportRow {
  id: string;
  organization_id: string;
  /** What was sent: the published items, the items in review, and the ones in review that did not fit. */
  published_count: number;
  in_review_count: number;
  in_review_left_out: number;
  /** What the result brought; all null until it is applied. */
  audited: number | null;
  skipped: number | null;
  groups: number | null;
  groups_left_out: number | null;
  findings_left_out: number | null;
  /** What was done with the findings the result sent. */
  findings_new: number | null;
  findings_known: number | null;
  findings_stale: number | null;
  created_at: Date;
}

/** A report as an answer shows it: the report, and what its request says of it. */
export interface FaqAuditRunRow extends FaqAuditReportRow {
  state: FaqAiState;
  /** Why the request failed: a short code, never a message. */
  error_code: string | null;
  requested_by_type: FaqAuthorType;
  requested_by_id: string | null;
  /** Until when a result is awaited; past it the request fails with `timeout`. */
  deadline_at: Date;
  finished_at: Date | null;
}

/** What the result of a report brought, and what was done with its findings. */
export interface FaqAuditRunCounts {
  audited: number;
  skipped: number;
  groups: number;
  groups_left_out: number;
  findings_left_out: number;
  findings_new: number;
  findings_known: number;
  findings_stale: number;
}

/** An item in review as a report carries it: the text of its version in review. */
export interface FaqAuditInReviewRow {
  item_id: string;
  version_id: string;
  question: string;
  answer: string | null;
  keywords: string[];
  category: string | null;
  sensitive: boolean;
}

/** What says which text of an item a report is about, as the tables hold it now. */
export interface FaqAuditItemRow {
  item_id: string;
  archived: boolean;
  published: { id: string } | null;
  pending: { id: string; state: "draft" | "in_review" } | null;
}

/** The fix a finding proposes. `question` and `answer` are content. */
export interface FaqAuditFixRow {
  kind: FaqAuditFixKind;
  /** The item that takes the text: the one rewritten, or the one that stays. */
  item_id: string;
  /** The items a merge archives; empty for a rewrite. */
  archive_item_ids: string[];
  question: string;
  answer: string;
}

/** A finding of the auditor, as `faq_audit_findings` stores it. `explanation` is content. */
export interface FaqAuditFindingRow {
  id: string;
  organization_id: string;
  origin: FaqAuditFindingOrigin;
  /** The report it came from; null unless it came from one. */
  run_id: string | null;
  type: FaqAuditFindingType;
  severity: FaqAuditSeverity;
  state: FaqAuditFindingState;
  explanation: string;
  /** The items in the order they came and, at the same position, the version of each. */
  item_ids: string[];
  version_ids: string[];
  fix: FaqAuditFixRow | null;
  /** Who took the finding out of `open`, and when; null while it is open. */
  state_changed_at: Date | null;
  state_changed_by_type: FaqAuthorType | null;
  state_changed_by_id: string | null;
  /** The version an applied finding created. */
  applied_version_id: string | null;
  created_at: Date;
}

/** One item of a finding: the version that was read, its question, and the item as it stands now. */
export interface FaqAuditFindingItemRow {
  item_id: string;
  version_id: string;
  /** The question of the version the finding is about. */
  question: string;
  archived: boolean;
  /** The item's published version now, and the state of its pending one; null without one. */
  published_version_id: string | null;
  pending_state: "draft" | "in_review" | null;
}

/** A finding with its items, in the order the finding names them. */
export interface FaqAuditFindingView extends FaqAuditFindingRow {
  items: FaqAuditFindingItemRow[];
}

export interface FaqAuditFindingFilterValues {
  state?: FaqAuditFindingState;
  type?: FaqAuditFindingType;
  severity?: FaqAuditSeverity;
  origin?: FaqAuditFindingOrigin;
  /** Only the findings that name this item. */
  item_id?: string;
}

/** What the summary of the FAQ reads of the auditor. */
export interface FaqAuditSummaryRow {
  open_findings: number;
  open_contradictions: number;
  /** The newest report that was done. */
  last_run: FaqAuditRunRow | null;
  /** The report on its way. */
  queued_run_id: string | null;
}

/** A message of the conversation with the auditor, as `faq_audit_messages` stores it. `text` is content. */
export interface FaqAuditMessageRow {
  id: string;
  organization_id: string;
  role: FaqAuditMessageRole;
  text: string;
  /** The AI request of the turn: the message of the person and the answer to it share it. */
  request_id: string;
  /** Who wrote a message of a person; both null on an answer. */
  author_type: FaqAuthorType | null;
  author_id: string | null;
  /** The items the person named, or the items the answer cites, in the order they came. */
  item_ids: string[];
  /** The finding an answer points at; null on any other message. */
  finding_id: string | null;
  created_at: Date;
}

/** One item of a message: the question of its head version, and the item as it stands now. */
export interface FaqAuditMessageItemRow {
  item_id: string;
  /** The question of the item's head version: the pending one; without one, the published; without one, the latest. */
  question: string;
  archived: boolean;
  /** The item's published version now, and the state of its pending one; null without one. */
  published_version_id: string | null;
  pending_state: "draft" | "in_review" | null;
}

/**
 * A message as an answer shows it: the message, where the request of its
 * turn stands, its items in the order the message names them, and the
 * finding it points at, with its items, as it stands now.
 */
export interface FaqAuditMessageView extends FaqAuditMessageRow {
  request_state: FaqAiState;
  /** Why the request of the turn failed: a short code, never a message. */
  request_error_code: string | null;
  /** Until when a result of the request of the turn is awaited. */
  request_deadline_at: Date;
  /** An id that names no item of the organization is not among them. */
  items: FaqAuditMessageItemRow[];
  finding: FaqAuditFindingView | null;
}

/** One answered turn of the conversation: what the person wrote, and what the auditor answered. Both are content. */
export interface FaqAuditChatTurnRow {
  question: string;
  answer: string;
}

/**
 * What became of the answer to a message, as counts and codes: what its
 * request keeps, and what a log line may say. Never a text.
 */
export interface FaqAuditChatCounts {
  /** The items the answer cites that are the organization's, and the ids it cited that are not. */
  cited_items: number;
  cited_dropped: number;
  /** Whether the answer brought a proposal, whether a finding stands for it, and what became of it. */
  proposal: boolean;
  proposal_kept: boolean;
  proposal_outcome: FaqAuditProposalOutcome | null;
}

// ----- Row conversion -----

function asDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (value === null || value === undefined || Number.isNaN(date.getTime())) {
    throw errors.internal("faq audit: unexpected timestamp value");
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

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) throw errors.internal("faq audit: unexpected list of ids");
  return value.map(String);
}

function toReportRow(row: unknown): FaqAuditReportRow | null {
  if (!row) return null;
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    published_count: Number(r["published_count"]),
    in_review_count: Number(r["in_review_count"]),
    in_review_left_out: Number(r["in_review_left_out"]),
    audited: numberOrNull(r["audited"]),
    skipped: numberOrNull(r["skipped"]),
    groups: numberOrNull(r["groups"]),
    groups_left_out: numberOrNull(r["groups_left_out"]),
    findings_left_out: numberOrNull(r["findings_left_out"]),
    findings_new: numberOrNull(r["findings_new"]),
    findings_known: numberOrNull(r["findings_known"]),
    findings_stale: numberOrNull(r["findings_stale"]),
    created_at: asDate(r["created_at"]),
  };
}

function toRunRow(row: unknown): FaqAuditRunRow | null {
  const report = toReportRow(row);
  if (!report) return null;
  const r = row as Raw;
  return {
    ...report,
    state: String(r["state"]) as FaqAiState,
    error_code: textOrNull(r["error_code"]),
    requested_by_type: String(r["requested_by_type"]) as FaqAuthorType,
    requested_by_id: textOrNull(r["requested_by_id"]),
    deadline_at: asDate(r["deadline_at"]),
    finished_at: asDateOrNull(r["finished_at"]),
  };
}

function toFindingRow(row: unknown): FaqAuditFindingRow {
  const r = row as Raw;
  const fixKind = textOrNull(r["fix_kind"]) as FaqAuditFixKind | null;
  const archive = r["fix_archive_item_ids"];
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    origin: String(r["origin"]) as FaqAuditFindingOrigin,
    run_id: textOrNull(r["run_id"]),
    type: String(r["type"]) as FaqAuditFindingType,
    severity: String(r["severity"]) as FaqAuditSeverity,
    state: String(r["state"]) as FaqAuditFindingState,
    explanation: String(r["explanation"]),
    item_ids: idList(r["item_ids"]),
    version_ids: idList(r["version_ids"]),
    // A fix has its item and its text together; only a merge has items to archive.
    fix:
      fixKind === null
        ? null
        : {
            kind: fixKind,
            item_id: String(r["fix_item_id"]),
            archive_item_ids: archive === null || archive === undefined ? [] : idList(archive),
            question: String(r["fix_question"]),
            answer: String(r["fix_answer"]),
          },
    state_changed_at: asDateOrNull(r["state_changed_at"]),
    state_changed_by_type: textOrNull(r["state_changed_by_type"]) as FaqAuthorType | null,
    state_changed_by_id: textOrNull(r["state_changed_by_id"]),
    applied_version_id: textOrNull(r["applied_version_id"]),
    created_at: asDate(r["created_at"]),
  };
}

function toMessageRow(row: unknown): FaqAuditMessageRow {
  const r = row as Raw;
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    role: String(r["role"]) as FaqAuditMessageRole,
    text: String(r["text"]),
    request_id: String(r["request_id"]),
    author_type: textOrNull(r["author_type"]) as FaqAuthorType | null,
    author_id: textOrNull(r["author_id"]),
    item_ids: idList(r["item_ids"]),
    finding_id: textOrNull(r["finding_id"]),
    created_at: asDate(r["created_at"]),
  };
}

function uuidArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::uuid[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::uuid[]`;
}

function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

const REPORT_SELECT = sql`id, organization_id, published_count, in_review_count, in_review_left_out,
                          audited, skipped, "groups", groups_left_out, findings_left_out,
                          findings_new, findings_known, findings_stale, created_at`;

const FINDING_SELECT = sql`f.id, f.organization_id, f.origin, f.run_id, f.type, f.severity, f.state,
                           f.explanation, f.item_ids, f.version_ids, f.fix_kind, f.fix_item_id,
                           f.fix_archive_item_ids, f.fix_question, f.fix_answer,
                           f.state_changed_at, f.state_changed_by_type, f.state_changed_by_id,
                           f.applied_version_id, f.created_at`;

const MESSAGE_SELECT = sql`m.id, m.organization_id, m.role, m.text, m.request_id, m.author_type,
                           m.author_id, m.item_ids, m.finding_id, m.created_at`;

// ----- What a report is asked with -----

/**
 * The organization's items that are not archived and have a published
 * version, each with that version, by the item's id, at most `limit`. No
 * text is read: the harness reads a published item from its search copy.
 */
export async function listFaqAuditPublished(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<Array<{ item_id: string; version_id: string }>> {
  const res = await db.execute(
    sql`SELECT i.id AS item_id, pub.id AS version_id
          FROM faq_items i
          JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
         WHERE i.organization_id = ${organizationId}
           AND i.archived_at IS NULL
         ORDER BY i.id
         LIMIT ${limit}`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return { item_id: String(r["item_id"]), version_id: String(r["version_id"]) };
  });
}

/**
 * The organization's items that are not archived, have no published version
 * and whose pending version is in review, each with the text of that
 * version: the ones submitted last first, at most `limit`. `total` is how
 * many such items there are in all.
 */
export async function listFaqAuditInReview(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<{ rows: FaqAuditInReviewRow[]; total: number }> {
  const from = sql`faq_items i
          JOIN faq_item_versions pen
            ON pen.item_id = i.id AND pen.organization_id = i.organization_id
           AND pen.state = 'in_review'
         WHERE i.organization_id = ${organizationId}
           AND i.archived_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM faq_item_versions pub
                            WHERE pub.item_id = i.id
                              AND pub.organization_id = i.organization_id
                              AND pub.state = 'published')`;
  const res = await db.execute(
    sql`SELECT i.id AS item_id, pen.id AS version_id, pen.question, pen.answer, pen.keywords,
               pen.category, pen.sensitive
          FROM ${from}
         ORDER BY pen.submitted_at DESC NULLS LAST, pen.id DESC
         LIMIT ${limit}`,
  );
  const counted = await db.execute(sql`SELECT count(*)::int AS n FROM ${from}`);
  return {
    rows: res.rows.map((row) => {
      const r = row as Raw;
      const keywords = r["keywords"];
      if (!Array.isArray(keywords)) throw errors.internal("faq audit: unexpected keywords value");
      return {
        item_id: String(r["item_id"]),
        version_id: String(r["version_id"]),
        question: String(r["question"]),
        answer: textOrNull(r["answer"]),
        keywords: keywords.map(String),
        category: textOrNull(r["category"]),
        sensitive: r["sensitive"] === true,
      };
    }),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

/**
 * Inserts a report, with the id of its AI request, which was inserted before
 * it in the same transaction, and what it was asked with.
 */
export async function insertFaqAuditRun(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    publishedCount: number;
    inReviewCount: number;
    inReviewLeftOut: number;
  },
): Promise<FaqAuditReportRow> {
  const res = await db.execute(
    sql`INSERT INTO faq_audit_runs
          (id, organization_id, published_count, in_review_count, in_review_left_out)
        VALUES (${v.id}, ${v.organizationId}, ${v.publishedCount}, ${v.inReviewCount},
                ${v.inReviewLeftOut})
     RETURNING ${REPORT_SELECT}`,
  );
  const row = toReportRow(res.rows[0]);
  if (!row) throw errors.internal("faq audit: the report that was inserted did not come back");
  return row;
}

// ----- Applying the result of a report -----

/** Whether the organization has a report with this id. */
export async function faqAuditRunExists(
  db: FaqDbOrTx,
  organizationId: string,
  runId: string,
): Promise<boolean> {
  if (!isFaqId(organizationId) || !isFaqId(runId)) return false;
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM faq_audit_runs
         WHERE organization_id = ${organizationId} AND id = ${runId}`,
  );
  return res.rows.length > 0;
}

/**
 * What says which text of each of these items of the organization a report
 * is about, as the tables hold it now: whether it is archived, its published
 * version and its pending one. In the order of the items' ids, and with no
 * lock. An item that is not the organization's is not among the rows. A list
 * with no id sends nothing to the database.
 */
export async function readFaqAuditItems(
  db: FaqDbOrTx,
  organizationId: string,
  itemIds: readonly string[],
): Promise<FaqAuditItemRow[]> {
  const ids = itemIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return [];
  const res = await db.execute(
    sql`SELECT i.id AS item_id, (i.archived_at IS NOT NULL) AS archived,
               pub.id AS published_version_id,
               pen.id AS pending_version_id, pen.state AS pending_state
          FROM faq_items i
          LEFT JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
          LEFT JOIN faq_item_versions pen
            ON pen.item_id = i.id AND pen.organization_id = i.organization_id
           AND pen.state IN ('draft', 'in_review')
         WHERE i.organization_id = ${organizationId}
           AND i.id = ANY(${uuidArray(ids)})
         ORDER BY i.id`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    const publishedId = textOrNull(r["published_version_id"]);
    const pendingId = textOrNull(r["pending_version_id"]);
    return {
      item_id: String(r["item_id"]),
      archived: r["archived"] === true,
      published: publishedId === null ? null : { id: publishedId },
      pending:
        pendingId === null
          ? null
          : { id: pendingId, state: String(r["pending_state"]) as "draft" | "in_review" },
    };
  });
}

/**
 * Locks these items of the organization until the caller's transaction
 * ends, in the order of their ids (the order every statement that locks
 * several items uses), and then reads what says which text of each a report
 * is about (`readFaqAuditItems`): whether it is archived, its published
 * version and its pending one. Two statements: what a transition committed
 * while a lock was awaited is what is read, and no item changes afterwards.
 * An item that is not the organization's is not among the rows. A list with
 * no id sends nothing to the database.
 */
export async function lockFaqAuditItems(
  db: FaqDbOrTx,
  organizationId: string,
  itemIds: readonly string[],
): Promise<FaqAuditItemRow[]> {
  const ids = itemIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return [];
  await db.execute(
    sql`SELECT i.id
          FROM faq_items i
         WHERE i.organization_id = ${organizationId}
           AND i.id = ANY(${uuidArray(ids)})
         ORDER BY i.id
           FOR UPDATE OF i`,
  );
  return readFaqAuditItems(db, organizationId, ids);
}

/**
 * The type and the key of the organization's findings that are `open` or
 * `ignored` and have one of these keys: what a new finding is held against,
 * so that it is not written twice and what a person ignored does not come
 * back. A list with no key sends nothing to the database.
 */
export async function listFaqAuditKnownFindings(
  db: FaqDbOrTx,
  organizationId: string,
  itemsKeys: readonly string[],
): Promise<Array<{ type: FaqAuditFindingType; items_key: string }>> {
  if (!isFaqId(organizationId) || itemsKeys.length === 0) return [];
  const res = await db.execute(
    sql`SELECT f.type, f.items_key
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}
           AND f.state IN ('open', 'ignored')
           AND f.items_key = ANY(${textArray(itemsKeys)})`,
  );
  return res.rows.map((row) => {
    const r = row as Raw;
    return {
      type: String(r["type"]) as FaqAuditFindingType,
      items_key: String(r["items_key"]),
    };
  });
}

/**
 * The row of one finding, for the two statements that insert findings: its
 * id, its organization, where it came from (`origin`, written into the
 * statement, and the id of the report or of the message), then what the
 * finding says. A finding with no fix has nothing of one, and only a merge
 * has items to archive.
 */
function findingValues(
  organizationId: string,
  origin: SQL,
  sourceId: string,
  f: FaqAuditFindingWrite & { id: string },
): SQL {
  const archive = f.fix?.archiveItemIds ?? null;
  return sql`(${f.id}, ${organizationId}, ${origin}, ${sourceId}, ${f.type}, ${f.severity},
              ${f.explanation}, ${uuidArray(f.itemIds)}, ${uuidArray(f.versionIds)},
              ${f.itemsKey}, ${f.fix?.kind ?? null}, ${f.fix?.itemId ?? null},
              ${archive === null ? sql`NULL` : uuidArray(archive)},
              ${f.fix?.question ?? null}, ${f.fix?.answer ?? null})`;
}

/**
 * Inserts the findings of a report, `open`, of origin `report`, in one
 * statement. A finding the organization already has open (the unique index
 * of the open ones) is left as it is. Returns how many were inserted. An
 * empty list sends nothing to the database.
 */
export async function insertFaqAuditFindings(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    runId: string;
    findings: ReadonlyArray<FaqAuditFindingWrite & { id: string }>;
  },
): Promise<number> {
  if (v.findings.length === 0) return 0;
  const values = v.findings.map((f) => findingValues(v.organizationId, sql`'report'`, v.runId, f));
  const res = await db.execute(
    sql`INSERT INTO faq_audit_findings
          (id, organization_id, origin, run_id, type, severity, explanation, item_ids,
           version_ids, items_key, fix_kind, fix_item_id, fix_archive_item_ids, fix_question,
           fix_answer)
        VALUES ${sql.join(values, sql`, `)}
        ON CONFLICT DO NOTHING
     RETURNING id`,
  );
  return res.rows.length;
}

/**
 * The organization's `open` finding of this type about this set of pairs of
 * item and version, or null: what the finding an answer proposes is held
 * against. An ignored finding is not looked at: it does not stop a proposal.
 * The unique index of the open ones says there is at most one.
 */
export async function findFaqAuditOpenFinding(
  db: FaqDbOrTx,
  organizationId: string,
  v: { type: FaqAuditFindingType; itemsKey: string },
): Promise<string | null> {
  if (!isFaqId(organizationId)) return null;
  const res = await db.execute(
    sql`SELECT f.id
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}
           AND f.state = 'open'
           AND f.type = ${v.type}
           AND f.items_key = ${v.itemsKey}
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

/**
 * Inserts the finding an answer of the auditor proposes, `open`, of origin
 * `chat`, with the message that proposed it. A finding the organization
 * already has open (the unique index of the open ones) is left as it is.
 * Returns whether it was inserted.
 */
export async function insertFaqAuditChatFinding(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    messageId: string;
    finding: FaqAuditFindingWrite & { id: string };
  },
): Promise<boolean> {
  const res = await db.execute(
    sql`INSERT INTO faq_audit_findings
          (id, organization_id, origin, message_id, type, severity, explanation, item_ids,
           version_ids, items_key, fix_kind, fix_item_id, fix_archive_item_ids, fix_question,
           fix_answer)
        VALUES ${findingValues(v.organizationId, sql`'chat'`, v.messageId, v.finding)}
        ON CONFLICT DO NOTHING
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Writes on a report what its result brought and what was done with its
 * findings. Returns whether a report was written.
 */
export async function setFaqAuditRunCounts(
  db: FaqDbOrTx,
  v: { organizationId: string; runId: string; counts: FaqAuditRunCounts },
): Promise<boolean> {
  const c = v.counts;
  const res = await db.execute(
    sql`UPDATE faq_audit_runs
           SET audited = ${c.audited},
               skipped = ${c.skipped},
               "groups" = ${c.groups},
               groups_left_out = ${c.groups_left_out},
               findings_left_out = ${c.findings_left_out},
               findings_new = ${c.findings_new},
               findings_known = ${c.findings_known},
               findings_stale = ${c.findings_stale}
         WHERE organization_id = ${v.organizationId} AND id = ${v.runId}
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/**
 * Writes on a report's request that was done what the report added up to:
 * counts, never a text. Only a done request of that organization and kind is
 * written. Returns whether one was.
 */
export async function keepFaqAuditCounts(
  db: FaqDbOrTx,
  v: { organizationId: string; requestId: string; counts: FaqAuditRunCounts },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_ai_requests
           SET result_json = ${JSON.stringify(v.counts)}::jsonb
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.requestId}
           AND kind = 'audit'
           AND state = 'done'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- What makes a finding outdated -----

/**
 * Makes `outdated`, by the system and now, the findings of the organization
 * that name the item and are about a text of it that is no longer current,
 * in one statement over the index of `item_ids`:
 *
 *  - the `open` ones that name the item with a version that is not
 *    `auditedVersionId`, the item's audited version now (null when the item
 *    is not audited any more: every open finding that names it);
 *  - with `leftReviewVersionId`, the `ignored` ones that name the item with
 *    that version: it went back to draft, so its text can change under the
 *    same id, and an ignored finding must not hide a finding about the new
 *    text.
 *
 * The rows are locked in the order of their ids before they are written, so
 * that two items of one finding that change at once never wait for each
 * other. Returns how many findings became outdated.
 */
export async function outdateFaqAuditFindings(
  db: FaqDbOrTx,
  v: {
    organizationId: string;
    itemId: string;
    auditedVersionId: string | null;
    leftReviewVersionId: string | null;
  },
): Promise<number> {
  if (!isFaqId(v.organizationId) || !isFaqId(v.itemId)) return 0;
  // The version of the item the finding names: at the item's own position.
  const named = sql`c.version_ids[array_position(c.item_ids, ${v.itemId}::uuid)]`;
  const open = sql`(c.state = 'open' AND ${named} IS DISTINCT FROM ${v.auditedVersionId}::uuid)`;
  const about =
    v.leftReviewVersionId === null
      ? open
      : sql`(${open}
                  OR (c.state = 'ignored' AND ${named} = ${v.leftReviewVersionId}::uuid))`;
  const res = await db.execute(
    sql`WITH due AS (
          SELECT c.id FROM faq_audit_findings c
           WHERE c.organization_id = ${v.organizationId}
             AND c.item_ids @> ARRAY[${v.itemId}]::uuid[]
             AND ${about}
           ORDER BY c.id
             FOR UPDATE)
        UPDATE faq_audit_findings f
           SET state = 'outdated', state_changed_at = now(),
               state_changed_by_type = 'system', state_changed_by_id = NULL,
               updated_at = now()
          FROM due
         WHERE f.id = due.id
     RETURNING f.id`,
  );
  return res.rows.length;
}

// ----- Ignoring a finding -----

/**
 * The state of the organization's finding, its row locked until the caller's
 * transaction ends; null when the organization has no such finding.
 */
export async function lockFaqAuditFinding(
  db: FaqDbOrTx,
  organizationId: string,
  findingId: string,
): Promise<{ state: FaqAuditFindingState } | null> {
  if (!isFaqId(organizationId) || !isFaqId(findingId)) return null;
  const res = await db.execute(
    sql`SELECT state FROM faq_audit_findings
         WHERE organization_id = ${organizationId} AND id = ${findingId}
           FOR UPDATE`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? { state: String(row["state"]) as FaqAuditFindingState } : null;
}

/**
 * Makes an open finding `ignored`, by `by` and now. Only a finding that is
 * still `open` is written. Returns whether one was.
 */
export async function setFaqAuditFindingIgnored(
  db: FaqDbOrTx,
  v: { organizationId: string; findingId: string; by: FaqAuthorRef },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_audit_findings
           SET state = 'ignored', state_changed_at = now(),
               state_changed_by_type = ${v.by.type}, state_changed_by_id = ${v.by.id},
               updated_at = now()
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.findingId}
           AND state = 'open'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- Applying the fix of a finding -----

/**
 * The organization's finding as its row stores it, with its fix, or null
 * when the organization has no such finding. With `forUpdate`, the finding's
 * row is locked until the caller's transaction ends, in the statement that
 * reads it: what is read is what stays.
 */
export async function readFaqAuditFindingRow(
  db: FaqDbOrTx,
  organizationId: string,
  findingId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<FaqAuditFindingRow | null> {
  if (!isFaqId(organizationId) || !isFaqId(findingId)) return null;
  const lock = opts.forUpdate ? sql` FOR UPDATE` : sql``;
  const res = await db.execute(
    sql`SELECT ${FINDING_SELECT}
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId} AND f.id = ${findingId}${lock}`,
  );
  const row = res.rows[0];
  return row ? toFindingRow(row) : null;
}

/**
 * Whether each of these versions of the organization is marked sensitive,
 * by the version's id in lower case. No text is read. A version that is not
 * the organization's is not among them, and a list with no id sends nothing
 * to the database.
 */
export async function readFaqVersionsSensitive(
  db: FaqDbOrTx,
  organizationId: string,
  versionIds: readonly string[],
): Promise<Map<string, boolean>> {
  const marks = new Map<string, boolean>();
  const ids = versionIds.filter(isFaqId);
  if (!isFaqId(organizationId) || ids.length === 0) return marks;
  const res = await db.execute(
    sql`SELECT v.id, v.sensitive
          FROM faq_item_versions v
         WHERE v.organization_id = ${organizationId}
           AND v.id = ANY(${uuidArray(ids)})`,
  );
  for (const row of res.rows) {
    const r = row as Raw;
    marks.set(String(r["id"]).toLowerCase(), r["sensitive"] === true);
  }
  return marks;
}

/**
 * Makes an open finding `applied`, by `by` and now, with the version its fix
 * created. Only a finding that is still `open` is written. Returns whether
 * one was.
 */
export async function setFaqAuditFindingApplied(
  db: FaqDbOrTx,
  v: { organizationId: string; findingId: string; by: FaqAuthorRef; versionId: string },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_audit_findings
           SET state = 'applied', state_changed_at = now(),
               state_changed_by_type = ${v.by.type}, state_changed_by_id = ${v.by.id},
               applied_version_id = ${v.versionId}, updated_at = now()
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.findingId}
           AND state = 'open'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

// ----- Reading reports -----

/** The organization's reports, each with what its request says of it. */
function runsOf(organizationId: string): SQL {
  return sql`SELECT r.id, r.organization_id, r.published_count, r.in_review_count,
                    r.in_review_left_out, r.audited, r.skipped, r."groups", r.groups_left_out,
                    r.findings_left_out, r.findings_new, r.findings_known, r.findings_stale,
                    r.created_at,
                    a.state, a.error_code, a.requested_by_type, a.requested_by_id,
                    a.deadline_at, a.finished_at
               FROM faq_audit_runs r
               JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id
              WHERE r.organization_id = ${organizationId}`;
}

/**
 * A page of the organization's reports, the newest first, and how many
 * there are in all.
 */
export async function listFaqAuditRunsPage(
  db: FaqDbOrTx,
  organizationId: string,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqAuditRunRow[]; total: number }> {
  const res = await db.execute(
    sql`${runsOf(organizationId)}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_audit_runs r
         WHERE r.organization_id = ${organizationId}`,
  );
  return {
    rows: res.rows.map(toRunRow).filter((row): row is FaqAuditRunRow => row !== null),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

// ----- Reading findings -----

/**
 * The items of these findings of the organization, by finding and in the
 * order each finding names them: the version that was read with its
 * question, and the item as it stands now (whether it is archived, its
 * published version, the state of its pending one). One statement
 * for all the findings given. A list with no id sends nothing to the
 * database.
 */
async function itemsOfFindings(
  db: FaqDbOrTx,
  organizationId: string,
  findingIds: readonly string[],
): Promise<Map<string, FaqAuditFindingItemRow[]>> {
  const found = new Map<string, FaqAuditFindingItemRow[]>();
  if (findingIds.length === 0) return found;
  const res = await db.execute(
    sql`SELECT f.id AS finding_id, u.item_id, u.version_id, v.question,
               (i.archived_at IS NOT NULL) AS archived,
               pub.id AS published_version_id,
               pen.state AS pending_state
          FROM faq_audit_findings f
         CROSS JOIN LATERAL unnest(f.item_ids, f.version_ids)
                    WITH ORDINALITY AS u(item_id, version_id, ord)
          JOIN faq_items i
            ON i.id = u.item_id AND i.organization_id = f.organization_id
          JOIN faq_item_versions v
            ON v.id = u.version_id AND v.organization_id = f.organization_id
          LEFT JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
          LEFT JOIN faq_item_versions pen
            ON pen.item_id = i.id AND pen.organization_id = i.organization_id
           AND pen.state IN ('draft', 'in_review')
         WHERE f.organization_id = ${organizationId}
           AND f.id = ANY(${uuidArray(findingIds)})
         ORDER BY f.id, u.ord`,
  );
  for (const row of res.rows) {
    const r = row as Raw;
    const findingId = String(r["finding_id"]);
    const items = found.get(findingId) ?? [];
    items.push({
      item_id: String(r["item_id"]),
      version_id: String(r["version_id"]),
      question: String(r["question"]),
      archived: r["archived"] === true,
      published_version_id: textOrNull(r["published_version_id"]),
      pending_state: textOrNull(r["pending_state"]) as "draft" | "in_review" | null,
    });
    found.set(findingId, items);
  }
  return found;
}

/** The findings with their items, in the order given. */
async function withItems(
  db: FaqDbOrTx,
  organizationId: string,
  findings: readonly FaqAuditFindingRow[],
): Promise<FaqAuditFindingView[]> {
  const items = await itemsOfFindings(
    db,
    organizationId,
    findings.map((finding) => finding.id),
  );
  return findings.map((finding) => ({ ...finding, items: items.get(finding.id) ?? [] }));
}

/** The organization's finding with its items, or null when it has no such finding. */
export async function readFaqAuditFinding(
  db: FaqDbOrTx,
  organizationId: string,
  findingId: string,
): Promise<FaqAuditFindingView | null> {
  if (!isFaqId(organizationId) || !isFaqId(findingId)) return null;
  const res = await db.execute(
    sql`SELECT ${FINDING_SELECT}
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId} AND f.id = ${findingId}`,
  );
  const row = res.rows[0];
  if (!row) return null;
  const [view] = await withItems(db, organizationId, [toFindingRow(row)]);
  return view ?? null;
}

/**
 * A page of the organization's findings and how many there are in all with
 * the same filters: the most severe first (`high`, `medium`, `low`), then
 * the newest. `item_id` keeps the findings that name that item. Each finding
 * comes with its items, read in one statement for the whole page.
 */
export async function listFaqAuditFindingsPage(
  db: FaqDbOrTx,
  organizationId: string,
  filters: FaqAuditFindingFilterValues,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqAuditFindingView[]; total: number }> {
  const conditions: SQL[] = [];
  if (filters.state !== undefined) conditions.push(sql`f.state = ${filters.state}`);
  if (filters.type !== undefined) conditions.push(sql`f.type = ${filters.type}`);
  if (filters.severity !== undefined) conditions.push(sql`f.severity = ${filters.severity}`);
  if (filters.origin !== undefined) conditions.push(sql`f.origin = ${filters.origin}`);
  if (filters.item_id !== undefined) {
    conditions.push(sql`f.item_ids @> ARRAY[${filters.item_id}]::uuid[]`);
  }
  // Each one after the organization's own condition.
  const filter = sql.join(conditions.map((condition) => sql` AND ${condition}`));

  const res = await db.execute(
    sql`SELECT ${FINDING_SELECT}
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}${filter}
         ORDER BY CASE f.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                  f.created_at DESC, f.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}${filter}`,
  );
  return {
    rows: await withItems(db, organizationId, res.rows.map(toFindingRow)),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

// ----- The summary -----

/**
 * What the summary of the FAQ says of the auditor: how many findings are
 * open, and how many of them are contradictions; the report on its way; and
 * the newest report that was done. Two statements.
 */
export async function summarizeFaqAudit(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqAuditSummaryRow> {
  const counted = await db.execute(
    sql`SELECT (SELECT count(*) FROM faq_audit_findings f
                 WHERE f.organization_id = ${organizationId}
                   AND f.state = 'open')::int AS open_findings,
               (SELECT count(*) FROM faq_audit_findings f
                 WHERE f.organization_id = ${organizationId}
                   AND f.state = 'open'
                   AND f.type = 'contradiction')::int AS open_contradictions,
               (SELECT a.id FROM faq_ai_requests a
                 WHERE a.organization_id = ${organizationId}
                   AND a.kind = 'audit'
                   AND a.state = 'queued'
                 ORDER BY a.created_at DESC, a.id DESC
                 LIMIT 1) AS queued_run_id`,
  );
  const last = await db.execute(
    sql`${runsOf(organizationId)} AND a.state = 'done'
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT 1`,
  );
  const r = (counted.rows[0] ?? {}) as Raw;
  return {
    open_findings: Number(r["open_findings"] ?? 0),
    open_contradictions: Number(r["open_contradictions"] ?? 0),
    last_run: toRunRow(last.rows[0]),
    queued_run_id: textOrNull(r["queued_run_id"]),
  };
}

/**
 * How many findings of the organization are open contradictions of severity
 * `high`: what keeps its FAQ from being ready (`readiness-policy.ts`). One
 * statement.
 */
export async function countFaqOpenHighContradictions(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}
           AND f.state = 'open'
           AND f.type = 'contradiction'
           AND f.severity = 'high'`,
  );
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

// ----- The conversation with the auditor -----

/**
 * The last `limit` turns of the organization's conversation that have an
 * answer, the oldest of them first: for each, the message of the person and
 * the answer to it. A message whose request is still on its way, or failed,
 * has no answer and is in no turn. The last ones are the ones whose question
 * is the newest.
 */
export async function listFaqAuditChatTurns(
  db: FaqDbOrTx,
  organizationId: string,
  limit: number,
): Promise<FaqAuditChatTurnRow[]> {
  if (!isFaqId(organizationId) || limit < 1) return [];
  const res = await db.execute(
    sql`SELECT u.text AS question, a.text AS answer
          FROM faq_audit_messages u
          JOIN faq_audit_messages a
            ON a.request_id = u.request_id AND a.organization_id = u.organization_id
           AND a.role = 'assistant'
         WHERE u.organization_id = ${organizationId}
           AND u.role = 'user'
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT ${limit}`,
  );
  return res.rows
    .map((row) => {
      const r = row as Raw;
      return { question: String(r["question"]), answer: String(r["answer"]) };
    })
    .reverse();
}

/**
 * Inserts a message of the conversation: of a person, with who wrote it and
 * the items named, or of the auditor, with no author, the items it cites and
 * the finding it points at. `requestId` is the AI request of the turn, which
 * exists before its messages do.
 */
export async function insertFaqAuditMessage(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    role: FaqAuditMessageRole;
    text: string;
    requestId: string;
    author: FaqAuthorRef | null;
    itemIds: readonly string[];
    findingId: string | null;
  },
): Promise<FaqAuditMessageRow> {
  const res = await db.execute(
    sql`INSERT INTO faq_audit_messages
          (id, organization_id, role, text, request_id, author_type, author_id, item_ids,
           finding_id)
        VALUES (${v.id}, ${v.organizationId}, ${v.role}, ${v.text}, ${v.requestId},
                ${v.author?.type ?? null}, ${v.author?.id ?? null}, ${uuidArray(v.itemIds)},
                ${v.findingId})
     RETURNING id, organization_id, role, text, request_id, author_type, author_id, item_ids,
               finding_id, created_at`,
  );
  const row = res.rows[0];
  if (!row) throw errors.internal("faq audit: the message that was inserted did not come back");
  return toMessageRow(row);
}

/**
 * Writes on the request of a message that was done what its answer added up
 * to: counts and codes, never a text. Only a done request of that
 * organization and kind is written. Returns whether one was.
 */
export async function keepFaqAuditChatCounts(
  db: FaqDbOrTx,
  v: { organizationId: string; requestId: string; counts: FaqAuditChatCounts },
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE faq_ai_requests
           SET result_json = ${JSON.stringify(v.counts)}::jsonb
         WHERE organization_id = ${v.organizationId}
           AND id = ${v.requestId}
           AND kind = 'audit_chat'
           AND state = 'done'
     RETURNING id`,
  );
  return res.rows.length > 0;
}

/** The organization's messages, each with where the request of its turn stands and its deadline. */
function messagesOf(organizationId: string): SQL {
  return sql`SELECT ${MESSAGE_SELECT}, a.state AS request_state,
                    a.error_code AS request_error_code, a.deadline_at AS request_deadline_at
               FROM faq_audit_messages m
               JOIN faq_ai_requests a
                 ON a.id = m.request_id AND a.organization_id = m.organization_id
              WHERE m.organization_id = ${organizationId}`;
}

/**
 * The items of these messages of the organization, by message and in the
 * order each message names them: the question of the item's head version
 * (the pending one; without one, the published; without one, the latest),
 * and the item as it stands now (whether it is archived, its published
 * version, the state of its pending one). One statement for all the messages
 * given. An id that names no item of the organization brings no row. A list
 * with no id sends nothing to the database.
 */
async function itemsOfMessages(
  db: FaqDbOrTx,
  organizationId: string,
  messageIds: readonly string[],
): Promise<Map<string, FaqAuditMessageItemRow[]>> {
  const found = new Map<string, FaqAuditMessageItemRow[]>();
  if (messageIds.length === 0) return found;
  const res = await db.execute(
    sql`SELECT m.id AS message_id, u.item_id, h.question,
               (i.archived_at IS NOT NULL) AS archived,
               pub.id AS published_version_id,
               pen.state AS pending_state
          FROM faq_audit_messages m
         CROSS JOIN LATERAL unnest(m.item_ids) WITH ORDINALITY AS u(item_id, ord)
          JOIN faq_items i
            ON i.id = u.item_id AND i.organization_id = m.organization_id
          LEFT JOIN faq_item_versions pub
            ON pub.item_id = i.id AND pub.organization_id = i.organization_id
           AND pub.state = 'published'
          LEFT JOIN faq_item_versions pen
            ON pen.item_id = i.id AND pen.organization_id = i.organization_id
           AND pen.state IN ('draft', 'in_review')
          JOIN LATERAL (
                 SELECT hv.question
                   FROM faq_item_versions hv
                  WHERE hv.item_id = i.id AND hv.organization_id = i.organization_id
                  ORDER BY CASE WHEN hv.state IN ('draft', 'in_review') THEN 0
                                WHEN hv.state = 'published' THEN 1
                                ELSE 2 END,
                           hv.number DESC
                  LIMIT 1
               ) h ON true
         WHERE m.organization_id = ${organizationId}
           AND m.id = ANY(${uuidArray(messageIds)})
         ORDER BY m.id, u.ord`,
  );
  for (const row of res.rows) {
    const r = row as Raw;
    const messageId = String(r["message_id"]);
    const items = found.get(messageId) ?? [];
    items.push({
      item_id: String(r["item_id"]),
      question: String(r["question"]),
      archived: r["archived"] === true,
      published_version_id: textOrNull(r["published_version_id"]),
      pending_state: textOrNull(r["pending_state"]) as "draft" | "in_review" | null,
    });
    found.set(messageId, items);
  }
  return found;
}

/**
 * These findings of the organization with their items, by the finding's id:
 * one statement for the findings and one for the items of them all. A list
 * with no id sends nothing to the database.
 */
async function findingsById(
  db: FaqDbOrTx,
  organizationId: string,
  findingIds: readonly string[],
): Promise<Map<string, FaqAuditFindingView>> {
  const found = new Map<string, FaqAuditFindingView>();
  if (findingIds.length === 0) return found;
  const res = await db.execute(
    sql`SELECT ${FINDING_SELECT}
          FROM faq_audit_findings f
         WHERE f.organization_id = ${organizationId}
           AND f.id = ANY(${uuidArray(findingIds)})`,
  );
  for (const view of await withItems(db, organizationId, res.rows.map(toFindingRow))) {
    found.set(view.id.toLowerCase(), view);
  }
  return found;
}

/**
 * The messages as an answer shows them, in the order given: each with where
 * its request stands, its items and the finding it points at. Three more
 * statements at most, whatever the number of messages.
 */
async function withItemsAndFindings(
  db: FaqDbOrTx,
  organizationId: string,
  rows: readonly unknown[],
): Promise<FaqAuditMessageView[]> {
  const messages = rows.map((row) => {
    const r = row as Raw;
    return {
      ...toMessageRow(row),
      request_state: String(r["request_state"]) as FaqAiState,
      request_error_code: textOrNull(r["request_error_code"]),
      request_deadline_at: asDate(r["request_deadline_at"]),
    };
  });
  const items = await itemsOfMessages(
    db,
    organizationId,
    messages.filter((message) => message.item_ids.length > 0).map((message) => message.id),
  );
  const findings = await findingsById(db, organizationId, [
    ...new Set(
      messages
        .map((message) => message.finding_id)
        .filter((findingId): findingId is string => findingId !== null),
    ),
  ]);
  return messages.map((message) => ({
    ...message,
    items: items.get(message.id) ?? [],
    finding:
      message.finding_id === null ? null : (findings.get(message.finding_id.toLowerCase()) ?? null),
  }));
}

/** The organization's message as an answer shows it, or null when it has no such message. */
export async function readFaqAuditMessage(
  db: FaqDbOrTx,
  organizationId: string,
  messageId: string,
): Promise<FaqAuditMessageView | null> {
  if (!isFaqId(organizationId) || !isFaqId(messageId)) return null;
  const res = await db.execute(sql`${messagesOf(organizationId)} AND m.id = ${messageId}`);
  const [view] = await withItemsAndFindings(db, organizationId, res.rows.slice(0, 1));
  return view ?? null;
}

/**
 * A page of the organization's conversation and how many messages it has in
 * all: the newest first. Of two messages of the same instant the answer
 * comes after the question, so it is shown first. Each message comes with
 * its items and its finding, read in one statement each for the whole page.
 */
export async function listFaqAuditMessagesPage(
  db: FaqDbOrTx,
  organizationId: string,
  page: { limit: number; offset: number },
): Promise<{ rows: FaqAuditMessageView[]; total: number }> {
  const res = await db.execute(
    sql`${messagesOf(organizationId)}
         ORDER BY m.created_at DESC, (m.role = 'assistant') DESC, m.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM faq_audit_messages m
         WHERE m.organization_id = ${organizationId}`,
  );
  return {
    rows: await withItemsAndFindings(db, organizationId, res.rows),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}
