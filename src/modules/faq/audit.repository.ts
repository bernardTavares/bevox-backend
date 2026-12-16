/**
 * Repository — the auditor of an organization's FAQ: its reports
 * (`faq_audit_runs`) and its findings (`faq_audit_findings`). Parameterized
 * SQL through the handle it is given (no static @db import — flat-dist alias
 * gate). Every query filters by `organization_id`.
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
 * Locks these items of the organization until the caller's transaction
 * ends, in the order of their ids (the order every statement that locks
 * several items uses), and then reads what says which text of each a report
 * is about: whether it is archived, its published version and its pending
 * one. Two statements: what a transition committed while a lock was awaited
 * is what is read, and no item changes afterwards. An item that is not the
 * organization's is not among the rows. A list with no id sends nothing to
 * the database.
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
  const values = v.findings.map((f) => {
    const archive = f.fix?.archiveItemIds ?? null;
    return sql`(${f.id}, ${v.organizationId}, 'report', ${v.runId}, ${f.type}, ${f.severity},
                ${f.explanation}, ${uuidArray(f.itemIds)}, ${uuidArray(f.versionIds)},
                ${f.itemsKey}, ${f.fix?.kind ?? null}, ${f.fix?.itemId ?? null},
                ${archive === null ? sql`NULL` : uuidArray(archive)},
                ${f.fix?.question ?? null}, ${f.fix?.answer ?? null})`;
  });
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
                    a.state, a.error_code, a.requested_by_type, a.requested_by_id, a.finished_at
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
