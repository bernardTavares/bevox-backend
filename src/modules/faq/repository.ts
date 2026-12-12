/**
 * Repository — FAQ module. Parameterized SQL through getDb() (no static @db
 * import — flat-dist alias gate). Every query filters by `organization_id`.
 *
 * The functions take a database or transaction handle first: the service
 * runs every write inside one transaction, with the item row locked
 * (`readFaqItem(..., { forUpdate: true })`).
 *
 * A raw query returns a timestamptz column as the driver's text: every row
 * is converted here, so the row types hold `Date`.
 */

import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

import type { FaqAuthorType, FaqItemStatus, FaqSource, FaqVersionState } from "./policy.js";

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
}

/** An item with its published version, its pending version and its latest version. */
export interface FaqItemView {
  item: FaqItemRow;
  published: FaqVersionRow | null;
  pending: FaqVersionRow | null;
  /** The version with the highest number. */
  latest: FaqVersionRow;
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
}

export interface FaqSummaryCounts {
  draft: number;
  in_review: number;
  published: number;
  archived: number;
  with_pending_change: number;
  pending_in_review: number;
}

export interface FaqListFilterValues {
  status?: FaqItemStatus;
  pending_state?: "draft" | "in_review";
  category?: string;
  source?: FaqSource;
  q?: string;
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
  };
}

const ITEM_SELECT = sql`id, organization_id, source, archived_at, archived_by_type, archived_by_id,
                        revision, created_by_type, created_by_id, created_at, updated_at`;

const VERSION_SELECT = sql`id, item_id, organization_id, number, state, question, question_key,
                           answer, category, keywords, sensitive, created_by_type, created_by_id,
                           created_at, updated_at, submitted_at, submitted_by_type,
                           submitted_by_id, published_at, published_by_type, published_by_id`;

function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the value is a UUID: anything else names no row (and would not cast). */
export function isFaqId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

// ----- One item -----

/**
 * The item with its published version, its pending version and its latest
 * version (by number), or null when the organization has no such item.
 * With `forUpdate`, the item row is locked until the caller's transaction
 * ends; the versions are read after the lock is held.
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
    sql`SELECT ${ITEM_SELECT} FROM faq_items
         WHERE organization_id = ${organizationId} AND id = ${itemId}${lock}`,
  );
  const item = toItemRow(itemRes.rows[0]);
  if (!item) return null;

  const versionsRes = await db.execute(
    sql`SELECT ${VERSION_SELECT} FROM faq_item_versions
         WHERE organization_id = ${organizationId}
           AND item_id = ${itemId}
           AND (state IN ('published', 'draft', 'in_review')
                OR number = (SELECT max(number) FROM faq_item_versions
                              WHERE organization_id = ${organizationId} AND item_id = ${itemId}))`,
  );
  const versions = versionsRes.rows.map(toVersionRow).filter((v): v is FaqVersionRow => v !== null);
  let latest: FaqVersionRow | null = null;
  for (const v of versions) if (latest === null || v.number > latest.number) latest = v;
  if (latest === null) throw errors.internal("faq: an item without versions");
  return {
    item,
    published: versions.find((v) => v.state === "published") ?? null,
    pending: versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
    latest,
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

export async function insertFaqVersion(
  db: FaqDbOrTx,
  v: {
    id: string;
    organizationId: string;
    itemId: string;
    number: number;
    state: "draft";
    fields: FaqVersionFields;
    createdBy: FaqAuthorRef;
  },
): Promise<void> {
  const f = v.fields;
  await db.execute(
    sql`INSERT INTO faq_item_versions
          (id, item_id, organization_id, number, state, question, question_key, answer,
           category, keywords, sensitive, created_by_type, created_by_id)
        VALUES (${v.id}, ${v.itemId}, ${v.organizationId}, ${v.number}, ${v.state},
                ${f.question}, ${f.questionKey}, ${f.answer}, ${f.category},
                ${textArray(f.keywords)}, ${f.sensitive}, ${v.createdBy.type}, ${v.createdBy.id})`,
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

/** Sets the fields of a version that is still a draft. Returns whether one was updated. */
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
 * submission. `superseded` and `discarded` keep what the version recorded.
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
    extra = sql`, submitted_at = NULL, submitted_by_type = NULL, submitted_by_id = NULL`;
  }
  await db.execute(
    sql`UPDATE faq_item_versions
           SET state = ${to}, updated_at = now()${extra}
         WHERE organization_id = ${organizationId} AND id = ${versionId}`,
  );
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
 * rows.
 */
function itemStates(organizationId: string): SQL {
  return sql`SELECT i.id, i.organization_id, i.source, i.revision, i.updated_at,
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
 * A page of the organization's items, most recently changed first, and how
 * many there are in all with the same filters. Without a `status` filter,
 * archived items are left out. `q` matches the head version's question or
 * answer, case-insensitively, with `%`, `_` and `\` taken literally.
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
  const where = sql.join(conditions, sql` AND `);

  const res = await db.execute(
    sql`SELECT s.id, s.organization_id, s.source, s.status, s.has_pending_change,
               s.pending_state, s.head_version_id, s.question, s.category, s.sensitive,
               s.revision, s.updated_at
          FROM (${itemStates(organizationId)}) s
         WHERE ${where}
         ORDER BY s.updated_at DESC, s.id DESC
         LIMIT ${page.limit} OFFSET ${page.offset}`,
  );
  const counted = await db.execute(
    sql`SELECT count(*)::int AS n FROM (${itemStates(organizationId)}) s WHERE ${where}`,
  );
  return {
    rows: res.rows.map(toSummaryRow),
    total: Number((counted.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

/**
 * The item's versions that are or were published (`published`,
 * `superseded`) and its pending one, newest first. Discarded versions are
 * not listed.
 */
export async function listFaqVersions(
  db: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<FaqVersionRow[]> {
  const res = await db.execute(
    sql`SELECT ${VERSION_SELECT} FROM faq_item_versions
         WHERE organization_id = ${organizationId}
           AND item_id = ${itemId}
           AND state IN ('published', 'superseded', 'draft', 'in_review')
         ORDER BY number DESC`,
  );
  return res.rows.map(toVersionRow).filter((v): v is FaqVersionRow => v !== null);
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
 * have a pending change, and how many items not archived have their pending
 * version in review (published or not).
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
               count(*) FILTER (WHERE s.pending_state = 'in_review')::int AS pending_in_review
          FROM (${itemStates(organizationId)}) s`,
  );
  const r = (res.rows[0] ?? {}) as Raw;
  return {
    draft: Number(r["draft"] ?? 0),
    in_review: Number(r["in_review"] ?? 0),
    published: Number(r["published"] ?? 0),
    archived: Number(r["archived"] ?? 0),
    with_pending_change: Number(r["with_pending_change"] ?? 0),
    pending_in_review: Number(r["pending_in_review"] ?? 0),
  };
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
