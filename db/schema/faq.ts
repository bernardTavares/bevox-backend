/**
 * Schema of an organization's FAQ: its questions and answers, with versions.
 * UUIDv7 PKs (ADR-001).
 *
 *  - `faq_items`: one row per question the organization keeps. It says where
 *    the item came from (`form`, `import`, `usage` or `preset`), who created
 *    it, whether and by whom it was archived, and its revision. The text
 *    lives in the versions.
 *  - `faq_items.revision`: starts at 1 and goes up by one on every write to
 *    the item (a save that changes something, and every transition). It is
 *    what a caller sends back to prove it saw the current state; any other
 *    revision is a conflict.
 *  - `faq_item_versions`: the versions of an item, numbered from the item's
 *    first one. Each holds the question, its normalized key (trimmed, inner
 *    whitespace collapsed, lower-cased), the answer, an optional category,
 *    keywords, whether the content is sensitive, and its state: `draft`,
 *    `in_review`, `published`, `superseded` or `discarded`. Who created,
 *    submitted and published the version is recorded with the time.
 *
 * The AI only ever uses the version whose state is `published`. An item has
 * at most one `published` version and at most one pending version (`draft`
 * or `in_review`); the two partial unique indexes
 * (`faq_item_versions_one_published_uniq` and
 * `faq_item_versions_one_pending_uniq`) are what guarantees it in the
 * database.
 *
 * Author ids (`*_by_id`) have no foreign key: depending on the author type
 * (`user`, `partner`, `partner_person`, `staff`, `system`) they point at
 * different tables, and `system` points at none.
 *
 * `faq_items` and `faq_item_versions` hold an organization's own content,
 * never a customer's message.
 *
 *  - `faq_items.index_*` and `indexed_*`: where the item stands in the search
 *    copy the harness keeps of the published items (harness contract 1.3.0).
 *    `index_state` is `not_indexed`, `pending` (a request was sent and its
 *    result has not come back), `indexed` or `failed`; the other columns say
 *    which request, when it was sent, how many times it was tried, why it
 *    failed (a short code, never a message) and which version the copy holds
 *    since when. `indexed_version_id` has no foreign key: it records what
 *    the copy holds, whatever happens to the version here.
 *  - `faq_unanswered`: the waiting line of searches of the knowledge base
 *    that found nothing during an execution (`knowledge_gaps` of the
 *    `/complete` callback, harness contract 1.3.0). One row per search:
 *    where it came from (`auto` or `tool`), the best similarity it saw and
 *    its text. The text is customer speech and is kept for a limited time
 *    (`FAQ_UNANSWERED_TEXT_HOURS`): a row whose text was erased has
 *    `query_text` null and `text_erased_at` set. A `waiting` row always has
 *    its text.
 */

import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { executions } from "./executions.js";
import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, updatedAt, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const faqItems = pgTable(
  "faq_items",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // form | import | usage | preset
    source: text("source").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    archivedByType: text("archived_by_type"),
    archivedById: uuidFk("archived_by_id"),
    // Goes up by one on every write to the item: the concurrency token.
    revision: integer("revision").notNull().default(1),
    // user | partner | partner_person | staff | system
    createdByType: text("created_by_type").notNull(),
    createdById: uuidFk("created_by_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    // The search copy of the item (harness contract 1.3.0):
    // not_indexed | pending | indexed | failed
    indexState: text("index_state").notNull().default("not_indexed"),
    // The last request sent about the item, and when it was sent.
    indexRequestId: uuidFk("index_request_id"),
    indexRequestedAt: timestamp("index_requested_at", { withTimezone: true, mode: "date" }),
    indexAttempts: integer("index_attempts").notNull().default(0),
    // A short code, never a message.
    indexError: text("index_error"),
    // The version the search copy holds, and since when. No foreign key: it
    // records what the copy holds.
    indexedVersionId: uuidFk("indexed_version_id"),
    indexedAt: timestamp("indexed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    sourceCk: check(
      "faq_items_source_check",
      sql`${t.source} IN ('form','import','usage','preset')`,
    ),
    createdByCk: check(
      "faq_items_created_by_type_check",
      sql`${t.createdByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    archivedByCk: check(
      "faq_items_archived_by_type_check",
      sql`${t.archivedByType} IS NULL OR ${t.archivedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    revisionCk: check("faq_items_revision_check", sql`${t.revision} >= 1`),
    indexStateCk: check(
      "faq_items_index_state_check",
      sql`${t.indexState} IN ('not_indexed','pending','indexed','failed')`,
    ),
    indexAttemptsCk: check("faq_items_index_attempts_check", sql`${t.indexAttempts} >= 0`),
    orgArchivedIdx: index("faq_items_org_archived_idx").on(t.organizationId, t.archivedAt),
    // The items of a state by the time of their request, oldest first.
    indexStateRequestedIdx: index("faq_items_index_state_requested_idx").on(
      t.indexState,
      t.indexRequestedAt,
    ),
  }),
);

export const faqItemVersions = pgTable(
  "faq_item_versions",
  {
    id: uuidv7PrimaryKey(),
    itemId: uuidFk("item_id")
      .notNull()
      .references(() => faqItems.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    number: integer("number").notNull(),
    // draft | in_review | published | superseded | discarded
    state: text("state").notNull(),
    question: text("question").notNull(),
    // The question trimmed, inner whitespace collapsed, lower-cased.
    questionKey: text("question_key").notNull(),
    answer: text("answer"),
    category: text("category"),
    keywords: text("keywords")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    sensitive: boolean("sensitive").notNull().default(false),
    // user | partner | partner_person | staff | system
    createdByType: text("created_by_type").notNull(),
    createdById: uuidFk("created_by_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
    submittedByType: text("submitted_by_type"),
    submittedById: uuidFk("submitted_by_id"),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    publishedByType: text("published_by_type"),
    publishedById: uuidFk("published_by_id"),
  },
  (t) => ({
    stateCk: check(
      "faq_item_versions_state_check",
      sql`${t.state} IN ('draft','in_review','published','superseded','discarded')`,
    ),
    questionCk: check(
      "faq_item_versions_question_check",
      sql`char_length(${t.question}) BETWEEN 1 AND 500`,
    ),
    answerCk: check(
      "faq_item_versions_answer_check",
      sql`${t.answer} IS NULL OR char_length(${t.answer}) BETWEEN 1 AND 4000`,
    ),
    categoryCk: check(
      "faq_item_versions_category_check",
      sql`${t.category} IS NULL OR char_length(${t.category}) BETWEEN 1 AND 80`,
    ),
    createdByCk: check(
      "faq_item_versions_created_by_type_check",
      sql`${t.createdByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    submittedByCk: check(
      "faq_item_versions_submitted_by_type_check",
      sql`${t.submittedByType} IS NULL OR ${t.submittedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    publishedByCk: check(
      "faq_item_versions_published_by_type_check",
      sql`${t.publishedByType} IS NULL OR ${t.publishedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // Also serves as the index of the item FK.
    numberUniq: uniqueIndex("faq_item_versions_item_number_uniq").on(t.itemId, t.number),
    // At most one published version per item.
    onePublished: uniqueIndex("faq_item_versions_one_published_uniq")
      .on(t.itemId)
      .where(sql`state = 'published'`),
    // At most one pending version (draft or in review) per item.
    onePending: uniqueIndex("faq_item_versions_one_pending_uniq")
      .on(t.itemId)
      .where(sql`state IN ('draft','in_review')`),
    orgStateIdx: index("faq_item_versions_org_state_idx").on(t.organizationId, t.state),
    orgQuestionKeyIdx: index("faq_item_versions_org_question_key_idx").on(
      t.organizationId,
      t.questionKey,
    ),
    questionTrgmIdx: index("faq_item_versions_question_trgm_idx").using(
      "gin",
      t.question.op("gin_trgm_ops"),
    ),
  }),
);

export const faqUnanswered = pgTable(
  "faq_unanswered",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // The execution whose search found nothing. The row does not outlive it.
    executionId: uuidFk("execution_id")
      .notNull()
      .references(() => executions.id, { onDelete: "cascade" }),
    // The conversation of the execution, kept on the row for the reader.
    conversationId: uuidFk("conversation_id"),
    // auto | tool
    mode: text("mode").notNull(),
    // Customer speech. Null once erased (see `text_erased_at`).
    queryText: text("query_text"),
    // The best similarity the search saw; null when it saw none.
    bestScore: doublePrecision("best_score"),
    // waiting | expired
    status: text("status").notNull().default("waiting"),
    createdAt: createdAt(),
    textErasedAt: timestamp("text_erased_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    modeCk: check("faq_unanswered_mode_check", sql`${t.mode} IN ('auto','tool')`),
    queryTextCk: check(
      "faq_unanswered_query_text_check",
      sql`${t.queryText} IS NULL OR char_length(${t.queryText}) <= 1000`,
    ),
    statusCk: check("faq_unanswered_status_check", sql`${t.status} IN ('waiting','expired')`),
    // A row that waits still has its text.
    waitingTextCk: check(
      "faq_unanswered_waiting_text_check",
      sql`${t.status} <> 'waiting' OR ${t.queryText} IS NOT NULL`,
    ),
    orgStatusIdx: index("faq_unanswered_org_status_idx").on(t.organizationId, t.status),
    // The rows of a status by age, oldest first.
    statusCreatedIdx: index("faq_unanswered_status_created_idx").on(t.status, t.createdAt),
    // The index of the execution FK.
    executionIdx: index("faq_unanswered_execution_idx").on(t.executionId),
  }),
);

export type FaqItem = typeof faqItems.$inferSelect;
export type NewFaqItem = typeof faqItems.$inferInsert;
export type FaqItemVersion = typeof faqItemVersions.$inferSelect;
export type NewFaqItemVersion = typeof faqItemVersions.$inferInsert;
export type FaqUnanswered = typeof faqUnanswered.$inferSelect;
export type NewFaqUnanswered = typeof faqUnanswered.$inferInsert;
