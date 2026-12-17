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
 *  - `faq_items.asked_count` and `last_asked_at`: how many times customers
 *    asked what the item asks, and when the last time was. They are counted
 *    from the searches that found nothing (`faq_unanswered`), for an item
 *    that is a candidate question; an item nobody asked about has zero and
 *    no date.
 *  - `faq_item_versions.validation_*` and `validated_at`: what the last
 *    validation of the version against the published items concluded
 *    (`consistent` or `findings`), what it found, when, and which request
 *    (`faq_ai_requests.id`) it was. A version that was never validated has
 *    all four null; the state and the date come together.
 *    `validation_request_id` has no foreign key: it records which request it
 *    was, whatever happens to that row.
 *  - `faq_item_versions.evaluation_run_id` and `evaluation_skip`: the
 *    evaluation round that evaluated the version when it went to review
 *    (`faq_evaluation_runs.id`), or why no round was made for it, a short
 *    code: `limit` (the organization was at its limit of the day) or
 *    `ai_disabled`. A version has one of the two or neither, never both.
 *    `evaluation_run_id` has no foreign key: it records which round it was,
 *    whatever happens to that row.
 *  - `faq_item_versions.audit_finding_id` and `merge_archive_item_ids`: the
 *    finding of the auditor the version was created from
 *    (`faq_audit_findings.id`), and, for the version of a merge (one text
 *    for the item that stays, in the place of several items), the items
 *    that are archived when the version is published. A version that is not
 *    a merge has `merge_archive_item_ids` null; the list is never empty.
 *    `audit_finding_id` has no foreign key: it records which finding it was,
 *    whatever happens to that row. The items to archive are ids only
 *    recorded, with no foreign key.
 *  - `faq_unanswered`: the waiting line of searches of the knowledge base
 *    that found nothing during an execution (`knowledge_gaps` of the
 *    `/complete` callback, harness contract 1.3.0). One row per search:
 *    where it came from (`auto` or `tool`), the best similarity it saw and
 *    its text. A row waits (`waiting`) until its triage decides: the search
 *    asks what a candidate already asks (`matched`), it became a new
 *    candidate (`created`) or it was dropped (`discarded`, with
 *    `discard_reason`); a row that waited too long is `expired`. `item_id`
 *    is the candidate the search matched or created, and `triage_attempts`
 *    how many times its triage was tried. The text is customer speech and
 *    only a row that waits has it: a `waiting` row always has its text, and
 *    a row in any other status has `query_text` null. It is kept for a
 *    limited time (`FAQ_UNANSWERED_TEXT_HOURS`), and `text_erased_at` says
 *    when it was erased.
 *  - `faq_ai_requests`: one row per request that calls a language model on
 *    the harness (harness contract 1.4.0): suggesting an answer for a
 *    question (`suggest_answer`), validating a version against the published
 *    items (`validate`) and triaging an unanswered search (`triage`); and,
 *    since contract 1.5.0, the two long requests of the batch queue: writing
 *    test questions for the organization's FAQ (`generate_questions`) and
 *    running an evaluation round (`evaluation`); and, since contract 1.6.0,
 *    the two of the auditor: its report (`audit`), a long request of the
 *    batch queue too, and one message of a person to it (`audit_chat`). The
 *    row's `id` is the `request_id` on the knowledge queue the request
 *    travels on. It says who asked, what the request is about (`item_id`,
 *    `version_id` with the time the version was last changed when the
 *    request was made, or `unanswered_id`), where it stands (`queued`,
 *    `done` with `result_json`, or `failed` with `error_code`), until when a
 *    result is awaited (`deadline_at`), and what the model consumed (tokens,
 *    the estimated cost in millionths of a dollar, the model). `error_code`
 *    is one of the harness's codes or one of the backend's own, `timeout`
 *    (no result by the deadline) and `not_queued` (the request never reached
 *    the queue). The text a request is about is not stored here: no
 *    question, no instructions, no text of a customer search. A request goes
 *    with the item, the version or the search it is about.
 *  - `faq_evaluation_questions`: the test questions of an organization, which
 *    its evaluation rounds ask. Each has its text and the normalized key of
 *    it (`text_key`: trimmed, inner whitespace collapsed, lower-cased, as
 *    `question_key`), unique in the organization. `expectation` says what the
 *    AI's answer is held against: the answer of the item the question refers
 *    to (`item`, with `item_id` and no `expected_text`), an expected text
 *    (`text`, with `expected_text`; `item_id` is optional), or nothing,
 *    because the AI must hand the customer to a person (`handoff`, with
 *    neither). `origin` says where the question came from: `generated`
 *    (written by the AI), `usage` (from what customers asked) or `manual`
 *    (written by a person). `active`, true by default, says whether the
 *    question is in use. `last_*` is its last result: which round measured
 *    it, whether it passed, what the AI did (`answered` or `handoff`) and
 *    when; all four are null until it is measured, and `last_passed` comes
 *    together with `last_evaluated_at`. `last_run_id` has no foreign key: it
 *    records which round it was. A question goes with the item it refers to.
 *  - `faq_evaluation_runs`: one row per evaluation round (harness contract
 *    1.5.0). A round is the AI request of the same id (`faq_ai_requests`,
 *    kind `evaluation`): its state, its deadline, its error and what the
 *    models consumed are the request's, never repeated here, and the round
 *    goes with its request. The row says the `mode` (`full`, against what is
 *    published, or `review`, with pending changes laid over it), what made
 *    it run (`trigger`: a person asked for it, `requested`; it ran by itself
 *    after test questions were generated, `generator`; or it ran by itself
 *    when a change went to review, `submit`), the organization's content
 *    version when it was asked for and how many questions it carried. What
 *    the result brought is null until that result is applied: how many
 *    questions were evaluated, how many passed and how many were measured
 *    before and after, how many got worse, and the agent profile and the
 *    two models that answered and judged.
 *  - `faq_evaluation_results`: one row per question of a round. `expect`
 *    (what was expected of the question in that round, `answer` or
 *    `handoff`) and `passed_before` (the question's last result at that
 *    moment; null when it had none) are written when the round is asked
 *    for. The rest is null until the result arrives: whether the question
 *    was evaluated, what the AI did and why it handed off, whether it
 *    passed, whether a model judged the answer, the judge's sentence, the
 *    answer, whether the item the question refers to was among the ones the
 *    search found, and the best score the search saw. `retrieved_item_ids`
 *    are the items the search found: ids only recorded, with no foreign
 *    key. A row goes with its round and with its question.
 *  - `faq_evaluation_state`: one row per organization. `content_version` goes
 *    up by one every time what the organization has published changes (a
 *    publication, the archiving of a published item), and
 *    `content_changed_at` says when it last did. `results_content_version`
 *    is the content version the questions' last results correspond to, and
 *    `results_run_id` the round they are of (no foreign key: it records
 *    which round it was); both are null while there are none.
 *  - `faq_audit_runs`: one row per report of the auditor (harness contract
 *    1.6.0), which looks for problems between the items of an organization:
 *    two items that contradict each other, that repeat each other, or that
 *    can be mistaken for each other. A report is the AI request of the same
 *    id (`faq_ai_requests`, kind `audit`): its state, its deadline, its
 *    error and what the model consumed are the request's, never repeated
 *    here, and the report goes with its request. The row says what was
 *    sent: how many published items, how many items in review, and how many
 *    items in review did not fit in the request (`in_review_left_out`). What
 *    the result brought is null until that result is applied: how many
 *    items the harness read (`audited`), how many published items it left
 *    out (`skipped`), how many groups of similar items it showed the model
 *    and how many it did not (`groups`, `groups_left_out`), how many
 *    findings it cut (`findings_left_out`), and what was done with the
 *    findings it sent: written (`findings_new`), already there, open or
 *    ignored (`findings_known`), or about a version that was no longer the
 *    current one (`findings_stale`).
 *  - `faq_audit_findings`: one row per finding of the auditor, a problem
 *    between items. `origin` says where it came from: a report (`report`) or
 *    the conversation with the auditor (`chat`). `run_id` is the report
 *    (`faq_audit_runs.id`), null unless it came from one, and `message_id`
 *    the message that proposed it (`faq_audit_messages.id`), null unless it
 *    came from the conversation; neither has a foreign key: they record
 *    where it came from. `type` is `contradiction`, `overlap` or
 *    `ambiguity`, and `severity` `high`, `medium` or `low`. `item_ids` are
 *    the items the finding is about, 2 to 6, and `version_ids` the version
 *    of each that was read, at the same position; `items_key` is the
 *    identity of that set of pairs of item and version, computed by the
 *    application. The fix the auditor proposes is optional: `fix_kind` is
 *    `rewrite` (the new text of one item, `fix_item_id`) or `merge` (one
 *    text for the item that stays, `fix_item_id`, while the items of
 *    `fix_archive_item_ids` are archived), and the text is `fix_question`
 *    and `fix_answer`. A finding with no fix has the five null, one with a
 *    fix has its item and its text, and only a merge has items to archive,
 *    at least one. `state` is `open`, `ignored`, `applied` or `outdated`;
 *    `state_changed_*` say who took the finding out of `open` and when, and
 *    are null while it is open; `applied_version_id` is the version an
 *    applied finding created (no foreign key: it records which version it
 *    was). An organization never has two open findings of one type about
 *    the same versions of the same items
 *    (`faq_audit_findings_one_open_uniq`).
 *  - `faq_audit_messages`: the conversation with the auditor, one per
 *    organization. Each row is one message: of a person (`user`, with who
 *    wrote it) or of the auditor (`assistant`, with no author). `request_id`
 *    is the AI request of the turn (`faq_ai_requests`, kind `audit_chat`):
 *    the message of the person and the answer to it share it, one of each
 *    role at most, and go with it. `item_ids` are the items the person
 *    named, on a `user` message, and the items the answer cites, on an
 *    `assistant` one. `finding_id` is the finding an `assistant` message
 *    proposed (no foreign key: it records which finding it was).
 *
 * `faq_audit_findings` and `faq_audit_messages` hold an organization's own
 * content too: the explanation and the fix of a finding and the text of a
 * message are written by its people, or by the model about its items, never
 * a customer's message.
 *
 *  - `faq_starter_sets`: the starter sets, lists of ready questions and
 *    answers for a kind of business (`niche`, free text, as an
 *    organization's) in one language (`language`, a language tag the
 *    application checks), which an organization can copy into its FAQ.
 *    They belong to the platform, not to an organization: no
 *    `organization_id`. Each has a name, a description (empty by default),
 *    whether it is offered (`active`, true by default; a set is never
 *    deleted, it is turned off), its revision (starts at 1 and goes up by
 *    one on every write, the concurrency token, as `faq_items.revision`),
 *    and which staff account created it and last changed it
 *    (`*_by_staff_id`, as `alert_rule_changes.actor_staff_id`).
 *  - `faq_starter_set_items`: the questions of a set, in order (`position`,
 *    from 1, unique in the set). Each holds what a version holds, with the
 *    same limits: the question and its normalized key (`question_key`,
 *    unique in the set), the answer, an optional category, keywords and
 *    whether the content is sensitive. An item goes with its set.
 *  - `faq_starter_set_changes`: the log of the sets, as `alert_rule_changes`
 *    is for the alert rules: who created (`created`) or changed (`updated`)
 *    a set, when, why, and the set's fields with its items before (null on
 *    a creation) and after.
 *
 * The three hold platform content written by Bevox's staff, never an
 * organization's or a customer's data.
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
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
    // How many times customers asked what the item asks, and when last.
    askedCount: integer("asked_count").notNull().default(0),
    lastAskedAt: timestamp("last_asked_at", { withTimezone: true, mode: "date" }),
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
    askedCountCk: check("faq_items_asked_count_check", sql`${t.askedCount} >= 0`),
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
    // The last validation of the version against the published items:
    // consistent | findings. Null when it was never validated.
    validationState: text("validation_state"),
    // What the validation found.
    validationJson: jsonb("validation_json"),
    validatedAt: timestamp("validated_at", { withTimezone: true, mode: "date" }),
    // The request that validated it (`faq_ai_requests.id`). No foreign key:
    // it records which request it was.
    validationRequestId: uuidFk("validation_request_id"),
    // The round that evaluated the version when it went to review
    // (`faq_evaluation_runs.id`). No foreign key: it records which round it
    // was.
    evaluationRunId: uuidFk("evaluation_run_id"),
    // Why no round was made for the version, a short code: limit | ai_disabled
    evaluationSkip: text("evaluation_skip"),
    // The finding of the auditor the version was created from
    // (`faq_audit_findings.id`). No foreign key: it records which finding it
    // was.
    auditFindingId: uuidFk("audit_finding_id"),
    // The items that are archived when the version is published: the version
    // of a merge. Null for a version that is not a merge. No foreign key:
    // they are only recorded.
    mergeArchiveItemIds: uuid("merge_archive_item_ids").array(),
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
    validationStateCk: check(
      "faq_item_versions_validation_state_check",
      sql`${t.validationState} IS NULL OR ${t.validationState} IN ('consistent','findings')`,
    ),
    // The state and the date of a validation come together.
    validationDateCk: check(
      "faq_item_versions_validation_date_check",
      sql`(${t.validationState} IS NULL) = (${t.validatedAt} IS NULL)`,
    ),
    evaluationSkipCk: check(
      "faq_item_versions_evaluation_skip_check",
      sql`${t.evaluationSkip} IS NULL OR ${t.evaluationSkip} IN ('limit','ai_disabled')`,
    ),
    // A version has its round or the reason it has none, never both.
    evaluationRunOrSkipCk: check(
      "faq_item_versions_evaluation_run_or_skip_check",
      sql`${t.evaluationRunId} IS NULL OR ${t.evaluationSkip} IS NULL`,
    ),
    // A merge archives at least one item: null, never an empty list.
    mergeArchiveItemIdsCk: check(
      "faq_item_versions_merge_archive_item_ids_check",
      sql`${t.mergeArchiveItemIds} IS NULL OR cardinality(${t.mergeArchiveItemIds}) >= 1`,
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
    // Customer speech. Only a row that waits has it (see `text_erased_at`).
    queryText: text("query_text"),
    // The best similarity the search saw; null when it saw none.
    bestScore: doublePrecision("best_score"),
    // waiting | matched | created | discarded | expired
    status: text("status").notNull().default("waiting"),
    createdAt: createdAt(),
    textErasedAt: timestamp("text_erased_at", { withTimezone: true, mode: "date" }),
    // The candidate the search matched or created. The row outlives the
    // item: the column goes back to null.
    itemId: uuidFk("item_id").references(() => faqItems.id, { onDelete: "set null" }),
    // How many times the triage of the search was tried.
    triageAttempts: integer("triage_attempts").notNull().default(0),
    // Why the search was discarded: a short code, never a text.
    discardReason: text("discard_reason"),
  },
  (t) => ({
    modeCk: check("faq_unanswered_mode_check", sql`${t.mode} IN ('auto','tool')`),
    queryTextCk: check(
      "faq_unanswered_query_text_check",
      sql`${t.queryText} IS NULL OR char_length(${t.queryText}) <= 1000`,
    ),
    statusCk: check(
      "faq_unanswered_status_check",
      sql`${t.status} IN ('waiting','matched','created','discarded','expired')`,
    ),
    // A row that waits still has its text.
    waitingTextCk: check(
      "faq_unanswered_waiting_text_check",
      sql`${t.status} <> 'waiting' OR ${t.queryText} IS NOT NULL`,
    ),
    // And a row that does not wait has none.
    textOnlyWaitingCk: check(
      "faq_unanswered_text_only_waiting_check",
      sql`${t.status} = 'waiting' OR ${t.queryText} IS NULL`,
    ),
    triageAttemptsCk: check("faq_unanswered_triage_attempts_check", sql`${t.triageAttempts} >= 0`),
    orgStatusIdx: index("faq_unanswered_org_status_idx").on(t.organizationId, t.status),
    // The rows of a status by age, oldest first.
    statusCreatedIdx: index("faq_unanswered_status_created_idx").on(t.status, t.createdAt),
    // The index of the execution FK.
    executionIdx: index("faq_unanswered_execution_idx").on(t.executionId),
    // The index of the item FK.
    itemIdx: index("faq_unanswered_item_idx").on(t.itemId),
  }),
);

export const faqAiRequests = pgTable(
  "faq_ai_requests",
  {
    // Also the `request_id` of the request on its knowledge queue.
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // suggest_answer | validate | triage | generate_questions | evaluation |
    // audit | audit_chat
    kind: text("kind").notNull(),
    // queued | done | failed
    state: text("state").notNull().default("queued"),
    // user | partner | partner_person | staff | system
    requestedByType: text("requested_by_type").notNull(),
    requestedById: uuidFk("requested_by_id"),
    // What the request is about. The row goes with it.
    itemId: uuidFk("item_id").references(() => faqItems.id, { onDelete: "cascade" }),
    versionId: uuidFk("version_id").references(() => faqItemVersions.id, { onDelete: "cascade" }),
    // When the validated version was last changed, at the time of the request.
    versionUpdatedAt: timestamp("version_updated_at", { withTimezone: true, mode: "date" }),
    unansweredId: uuidFk("unanswered_id").references(() => faqUnanswered.id, {
      onDelete: "cascade",
    }),
    // What the task produced, once done.
    resultJson: jsonb("result_json"),
    // A short code, never a message: one of the harness's, `timeout` or
    // `not_queued`.
    errorCode: text("error_code"),
    // What the model consumed; the cost is an estimate, in millionths of a dollar.
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsdMicros: bigint("cost_usd_micros", { mode: "number" }),
    model: text("model"),
    // Until when a result is awaited.
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    kindCk: check(
      "faq_ai_requests_kind_check",
      sql`${t.kind} IN ('suggest_answer','validate','triage','generate_questions','evaluation','audit','audit_chat')`,
    ),
    stateCk: check("faq_ai_requests_state_check", sql`${t.state} IN ('queued','done','failed')`),
    requestedByCk: check(
      "faq_ai_requests_requested_by_type_check",
      sql`${t.requestedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // A request that was done has its result.
    doneResultCk: check(
      "faq_ai_requests_done_result_check",
      sql`${t.state} <> 'done' OR ${t.resultJson} IS NOT NULL`,
    ),
    // A request that failed says why.
    failedErrorCk: check(
      "faq_ai_requests_failed_error_check",
      sql`${t.state} <> 'failed' OR ${t.errorCode} IS NOT NULL`,
    ),
    // A request still on the queue has not finished.
    queuedOpenCk: check(
      "faq_ai_requests_queued_open_check",
      sql`${t.state} <> 'queued' OR ${t.finishedAt} IS NULL`,
    ),
    // The requests of a kind an organization made in a window of time.
    orgKindCreatedIdx: index("faq_ai_requests_org_kind_created_idx").on(
      t.organizationId,
      t.kind,
      t.createdAt,
    ),
    // Whether an organization has a request of a kind in a state.
    orgKindStateIdx: index("faq_ai_requests_org_kind_state_idx").on(
      t.organizationId,
      t.kind,
      t.state,
    ),
    // The requests still awaited, by their deadline.
    queuedDeadlineIdx: index("faq_ai_requests_queued_deadline_idx")
      .on(t.deadlineAt)
      .where(sql`state = 'queued'`),
    // The indexes of the three FKs.
    itemIdx: index("faq_ai_requests_item_idx").on(t.itemId),
    versionIdx: index("faq_ai_requests_version_idx").on(t.versionId),
    unansweredIdx: index("faq_ai_requests_unanswered_idx").on(t.unansweredId),
  }),
);

export const faqEvaluationQuestions = pgTable(
  "faq_evaluation_questions",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    text: text("text").notNull(),
    // The text trimmed, inner whitespace collapsed, lower-cased.
    textKey: text("text_key").notNull(),
    // What the AI's answer is held against: item | text | handoff
    expectation: text("expectation").notNull(),
    // The item the question refers to. The question goes with it.
    itemId: uuidFk("item_id").references(() => faqItems.id, { onDelete: "cascade" }),
    expectedText: text("expected_text"),
    // generated | usage | manual
    origin: text("origin").notNull(),
    // Whether the question is in use.
    active: boolean("active").notNull().default(true),
    // The last result of the question; all four null until it is measured.
    // The round has no foreign key: it records which round it was.
    lastRunId: uuidFk("last_run_id"),
    lastPassed: boolean("last_passed"),
    // answered | handoff
    lastOutcome: text("last_outcome"),
    lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true, mode: "date" }),
    // user | partner | partner_person | staff | system
    createdByType: text("created_by_type").notNull(),
    createdById: uuidFk("created_by_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    textCk: check(
      "faq_evaluation_questions_text_check",
      sql`char_length(${t.text}) BETWEEN 1 AND 500`,
    ),
    expectationCk: check(
      "faq_evaluation_questions_expectation_check",
      sql`${t.expectation} IN ('item','text','handoff')`,
    ),
    expectedTextCk: check(
      "faq_evaluation_questions_expected_text_check",
      sql`${t.expectedText} IS NULL OR char_length(${t.expectedText}) BETWEEN 1 AND 4000`,
    ),
    // Held against the answer of an item: the item, and no text of its own.
    itemExpectationCk: check(
      "faq_evaluation_questions_item_expectation_check",
      sql`${t.expectation} <> 'item' OR (${t.itemId} IS NOT NULL AND ${t.expectedText} IS NULL)`,
    ),
    // Held against an expected text: the text. The item is optional.
    textExpectationCk: check(
      "faq_evaluation_questions_text_expectation_check",
      sql`${t.expectation} <> 'text' OR ${t.expectedText} IS NOT NULL`,
    ),
    // The AI must hand over: neither an item nor a text.
    handoffExpectationCk: check(
      "faq_evaluation_questions_handoff_expectation_check",
      sql`${t.expectation} <> 'handoff' OR (${t.itemId} IS NULL AND ${t.expectedText} IS NULL)`,
    ),
    originCk: check(
      "faq_evaluation_questions_origin_check",
      sql`${t.origin} IN ('generated','usage','manual')`,
    ),
    lastOutcomeCk: check(
      "faq_evaluation_questions_last_outcome_check",
      sql`${t.lastOutcome} IS NULL OR ${t.lastOutcome} IN ('answered','handoff')`,
    ),
    // Whether the question passed and when it was measured come together.
    lastResultCk: check(
      "faq_evaluation_questions_last_result_check",
      sql`(${t.lastPassed} IS NULL) = (${t.lastEvaluatedAt} IS NULL)`,
    ),
    createdByCk: check(
      "faq_evaluation_questions_created_by_type_check",
      sql`${t.createdByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // One question per text in an organization. Also serves as an index of
    // the organization FK.
    orgTextKeyUniq: uniqueIndex("faq_evaluation_questions_org_text_key_uniq").on(
      t.organizationId,
      t.textKey,
    ),
    // The questions of an organization that are asked.
    orgActiveIdx: index("faq_evaluation_questions_org_active_idx").on(t.organizationId, t.active),
    // The index of the item FK.
    itemIdx: index("faq_evaluation_questions_item_idx").on(t.itemId),
  }),
);

export const faqEvaluationRuns = pgTable(
  "faq_evaluation_runs",
  {
    // The round is the AI request of the same id, and goes with it. Never
    // generated here: it is the id the request already has.
    id: uuidFk("id")
      .primaryKey()
      .references(() => faqAiRequests.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // full | review
    mode: text("mode").notNull(),
    // What made the round run: requested | generator | submit
    trigger: text("trigger").notNull(),
    // The organization's content version (`faq_evaluation_state`) when the
    // round was asked for.
    contentVersion: integer("content_version").notNull(),
    questionCount: integer("question_count").notNull(),
    // What the result brought; all null until it is applied.
    evaluatedCount: integer("evaluated_count"),
    passedBefore: integer("passed_before"),
    measuredBefore: integer("measured_before"),
    passedAfter: integer("passed_after"),
    measuredAfter: integer("measured_after"),
    worsenedCount: integer("worsened_count"),
    // The agent profile that answered, and the models that answered and judged.
    profile: text("profile"),
    answerModel: text("answer_model"),
    judgeModel: text("judge_model"),
    createdAt: createdAt(),
  },
  (t) => ({
    modeCk: check("faq_evaluation_runs_mode_check", sql`${t.mode} IN ('full','review')`),
    triggerCk: check(
      "faq_evaluation_runs_trigger_check",
      sql`${t.trigger} IN ('requested','generator','submit')`,
    ),
    contentVersionCk: check(
      "faq_evaluation_runs_content_version_check",
      sql`${t.contentVersion} >= 0`,
    ),
    questionCountCk: check(
      "faq_evaluation_runs_question_count_check",
      sql`${t.questionCount} >= 0`,
    ),
    evaluatedCountCk: check(
      "faq_evaluation_runs_evaluated_count_check",
      sql`${t.evaluatedCount} IS NULL OR ${t.evaluatedCount} >= 0`,
    ),
    passedBeforeCk: check(
      "faq_evaluation_runs_passed_before_check",
      sql`${t.passedBefore} IS NULL OR ${t.passedBefore} >= 0`,
    ),
    measuredBeforeCk: check(
      "faq_evaluation_runs_measured_before_check",
      sql`${t.measuredBefore} IS NULL OR ${t.measuredBefore} >= 0`,
    ),
    passedAfterCk: check(
      "faq_evaluation_runs_passed_after_check",
      sql`${t.passedAfter} IS NULL OR ${t.passedAfter} >= 0`,
    ),
    measuredAfterCk: check(
      "faq_evaluation_runs_measured_after_check",
      sql`${t.measuredAfter} IS NULL OR ${t.measuredAfter} >= 0`,
    ),
    worsenedCountCk: check(
      "faq_evaluation_runs_worsened_count_check",
      sql`${t.worsenedCount} IS NULL OR ${t.worsenedCount} >= 0`,
    ),
    // The rounds of an organization, by the time they were asked for.
    orgCreatedIdx: index("faq_evaluation_runs_org_created_idx").on(t.organizationId, t.createdAt),
    // The rounds of a kind an organization asked for in a window of time.
    orgModeTriggerCreatedIdx: index("faq_evaluation_runs_org_mode_trigger_created_idx").on(
      t.organizationId,
      t.mode,
      t.trigger,
      t.createdAt,
    ),
  }),
);

export const faqEvaluationResults = pgTable(
  "faq_evaluation_results",
  {
    // The row goes with its round and with its question.
    runId: uuidFk("run_id")
      .notNull()
      .references(() => faqEvaluationRuns.id, { onDelete: "cascade" }),
    questionId: uuidFk("question_id")
      .notNull()
      .references(() => faqEvaluationQuestions.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // Written when the round is asked for. What was expected of the question
    // in that round: answer | handoff
    expect: text("expect").notNull(),
    // The question's last result at that moment; null when it had none.
    passedBefore: boolean("passed_before"),
    // Written when the result arrives; null until then.
    evaluated: boolean("evaluated"),
    // answered | handoff
    outcome: text("outcome"),
    // no_match | sensitive
    handoffCause: text("handoff_cause"),
    passed: boolean("passed"),
    // A model judged the answer.
    judged: boolean("judged"),
    // The sentence of the judge.
    reason: text("reason"),
    // The answer of the AI.
    answer: text("answer"),
    // The item the question refers to was among the ones the search found.
    referenceRetrieved: boolean("reference_retrieved"),
    // The best score the search saw; null when it saw none.
    bestScore: doublePrecision("best_score"),
    // The items the search found. No foreign key: they are only recorded.
    retrievedItemIds: uuid("retrieved_item_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
  },
  (t) => ({
    // One row per question of a round. Also serves as the index of the round FK.
    pk: primaryKey({ columns: [t.runId, t.questionId] }),
    expectCk: check(
      "faq_evaluation_results_expect_check",
      sql`${t.expect} IN ('answer','handoff')`,
    ),
    outcomeCk: check(
      "faq_evaluation_results_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('answered','handoff')`,
    ),
    handoffCauseCk: check(
      "faq_evaluation_results_handoff_cause_check",
      sql`${t.handoffCause} IS NULL OR ${t.handoffCause} IN ('no_match','sensitive')`,
    ),
    reasonCk: check(
      "faq_evaluation_results_reason_check",
      sql`${t.reason} IS NULL OR char_length(${t.reason}) <= 300`,
    ),
    answerCk: check(
      "faq_evaluation_results_answer_check",
      sql`${t.answer} IS NULL OR char_length(${t.answer}) <= 2000`,
    ),
    // The index of the question FK.
    questionIdx: index("faq_evaluation_results_question_idx").on(t.questionId),
    // The index of the organization FK.
    orgIdx: index("faq_evaluation_results_org_idx").on(t.organizationId),
  }),
);

export const faqEvaluationState = pgTable("faq_evaluation_state", {
  organizationId: organizationIdFk()
    .primaryKey()
    .references(() => organizations.id, { onDelete: "restrict" }),
  // Goes up by one every time what the organization has published changes.
  contentVersion: integer("content_version").notNull().default(0),
  contentChangedAt: timestamp("content_changed_at", { withTimezone: true, mode: "date" }),
  // The content version the questions' last results correspond to.
  resultsContentVersion: integer("results_content_version"),
  // The round those results are of. No foreign key: it records which round
  // it was.
  resultsRunId: uuidFk("results_run_id"),
  updatedAt: updatedAt(),
});

export const faqAuditRuns = pgTable(
  "faq_audit_runs",
  {
    // The report is the AI request of the same id, and goes with it. Never
    // generated here: it is the id the request already has.
    id: uuidFk("id")
      .primaryKey()
      .references(() => faqAiRequests.id, { onDelete: "cascade" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // What was sent: the published items, the items in review, and the items
    // in review that did not fit in the request.
    publishedCount: integer("published_count").notNull(),
    inReviewCount: integer("in_review_count").notNull(),
    inReviewLeftOut: integer("in_review_left_out").notNull(),
    // What the result brought; all null until it is applied. The items the
    // harness read, the published items it left out, the groups of similar
    // items it showed the model and the ones it did not, and the findings
    // it cut.
    audited: integer("audited"),
    skipped: integer("skipped"),
    groups: integer("groups"),
    groupsLeftOut: integer("groups_left_out"),
    findingsLeftOut: integer("findings_left_out"),
    // What was done with the findings the result sent: written, already
    // there (open or ignored), or about a version that was no longer the
    // current one.
    findingsNew: integer("findings_new"),
    findingsKnown: integer("findings_known"),
    findingsStale: integer("findings_stale"),
    createdAt: createdAt(),
  },
  (t) => ({
    publishedCountCk: check("faq_audit_runs_published_count_check", sql`${t.publishedCount} >= 0`),
    inReviewCountCk: check("faq_audit_runs_in_review_count_check", sql`${t.inReviewCount} >= 0`),
    inReviewLeftOutCk: check(
      "faq_audit_runs_in_review_left_out_check",
      sql`${t.inReviewLeftOut} >= 0`,
    ),
    auditedCk: check(
      "faq_audit_runs_audited_check",
      sql`${t.audited} IS NULL OR ${t.audited} >= 0`,
    ),
    skippedCk: check(
      "faq_audit_runs_skipped_check",
      sql`${t.skipped} IS NULL OR ${t.skipped} >= 0`,
    ),
    groupsCk: check("faq_audit_runs_groups_check", sql`${t.groups} IS NULL OR ${t.groups} >= 0`),
    groupsLeftOutCk: check(
      "faq_audit_runs_groups_left_out_check",
      sql`${t.groupsLeftOut} IS NULL OR ${t.groupsLeftOut} >= 0`,
    ),
    findingsLeftOutCk: check(
      "faq_audit_runs_findings_left_out_check",
      sql`${t.findingsLeftOut} IS NULL OR ${t.findingsLeftOut} >= 0`,
    ),
    findingsNewCk: check(
      "faq_audit_runs_findings_new_check",
      sql`${t.findingsNew} IS NULL OR ${t.findingsNew} >= 0`,
    ),
    findingsKnownCk: check(
      "faq_audit_runs_findings_known_check",
      sql`${t.findingsKnown} IS NULL OR ${t.findingsKnown} >= 0`,
    ),
    findingsStaleCk: check(
      "faq_audit_runs_findings_stale_check",
      sql`${t.findingsStale} IS NULL OR ${t.findingsStale} >= 0`,
    ),
    // The reports of an organization, by the time they were asked for.
    orgCreatedIdx: index("faq_audit_runs_org_created_idx").on(t.organizationId, t.createdAt),
  }),
);

export const faqAuditFindings = pgTable(
  "faq_audit_findings",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // Where the finding came from: report | chat
    origin: text("origin").notNull(),
    // The report it came from (`faq_audit_runs.id`); null unless it came from
    // one. No foreign key: it records where the finding came from.
    runId: uuidFk("run_id"),
    // The message that proposed it (`faq_audit_messages.id`); null unless it
    // came from the conversation. No foreign key either.
    messageId: uuidFk("message_id"),
    // contradiction | overlap | ambiguity
    type: text("type").notNull(),
    // high | medium | low
    severity: text("severity").notNull(),
    // Written by the model about the organization's items.
    explanation: text("explanation").notNull(),
    // The items the finding is about and, at the same position, the version
    // of each that was read. No foreign key: they are only recorded.
    itemIds: uuid("item_ids").array().notNull(),
    versionIds: uuid("version_ids").array().notNull(),
    // The identity of the set of pairs of item and version, computed by the
    // application.
    itemsKey: text("items_key").notNull(),
    // The fix the auditor proposes, when it proposes one: rewrite | merge
    fixKind: text("fix_kind"),
    // The item that takes the text: the one rewritten, or the one that stays.
    fixItemId: uuidFk("fix_item_id"),
    // The items a merge archives.
    fixArchiveItemIds: uuid("fix_archive_item_ids").array(),
    fixQuestion: text("fix_question"),
    fixAnswer: text("fix_answer"),
    // open | ignored | applied | outdated
    state: text("state").notNull().default("open"),
    // Who took the finding out of `open`, and when; null while it is open.
    stateChangedAt: timestamp("state_changed_at", { withTimezone: true, mode: "date" }),
    // user | partner | partner_person | staff | system
    stateChangedByType: text("state_changed_by_type"),
    stateChangedById: uuidFk("state_changed_by_id"),
    // The version an applied finding created (`faq_item_versions.id`). No
    // foreign key: it records which version it was.
    appliedVersionId: uuidFk("applied_version_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    originCk: check("faq_audit_findings_origin_check", sql`${t.origin} IN ('report','chat')`),
    typeCk: check(
      "faq_audit_findings_type_check",
      sql`${t.type} IN ('contradiction','overlap','ambiguity')`,
    ),
    severityCk: check(
      "faq_audit_findings_severity_check",
      sql`${t.severity} IN ('high','medium','low')`,
    ),
    explanationCk: check(
      "faq_audit_findings_explanation_check",
      sql`char_length(${t.explanation}) BETWEEN 1 AND 500`,
    ),
    // A finding is between items: 2 to 6 of them.
    itemIdsCk: check(
      "faq_audit_findings_item_ids_check",
      sql`cardinality(${t.itemIds}) BETWEEN 2 AND 6`,
    ),
    // One version for each item.
    versionIdsCk: check(
      "faq_audit_findings_version_ids_check",
      sql`cardinality(${t.versionIds}) = cardinality(${t.itemIds})`,
    ),
    fixKindCk: check(
      "faq_audit_findings_fix_kind_check",
      sql`${t.fixKind} IS NULL OR ${t.fixKind} IN ('rewrite','merge')`,
    ),
    // A finding with no fix has nothing of one.
    noFixCk: check(
      "faq_audit_findings_no_fix_check",
      sql`${t.fixKind} IS NOT NULL OR (${t.fixItemId} IS NULL AND ${t.fixArchiveItemIds} IS NULL AND ${t.fixQuestion} IS NULL AND ${t.fixAnswer} IS NULL)`,
    ),
    // A fix has the item that takes the text, and the text.
    fixTextCk: check(
      "faq_audit_findings_fix_text_check",
      sql`${t.fixKind} IS NULL OR (${t.fixItemId} IS NOT NULL AND ${t.fixQuestion} IS NOT NULL AND ${t.fixAnswer} IS NOT NULL)`,
    ),
    fixQuestionCk: check(
      "faq_audit_findings_fix_question_check",
      sql`${t.fixQuestion} IS NULL OR char_length(${t.fixQuestion}) BETWEEN 1 AND 500`,
    ),
    fixAnswerCk: check(
      "faq_audit_findings_fix_answer_check",
      sql`${t.fixAnswer} IS NULL OR char_length(${t.fixAnswer}) BETWEEN 1 AND 4000`,
    ),
    // The items to archive are there exactly when the fix is a merge.
    fixMergeArchiveCk: check(
      "faq_audit_findings_fix_merge_archive_check",
      sql`(${t.fixArchiveItemIds} IS NOT NULL) = (${t.fixKind} IS NOT NULL AND ${t.fixKind} = 'merge')`,
    ),
    // And a merge archives at least one item.
    fixArchiveItemIdsCk: check(
      "faq_audit_findings_fix_archive_item_ids_check",
      sql`${t.fixArchiveItemIds} IS NULL OR cardinality(${t.fixArchiveItemIds}) >= 1`,
    ),
    stateCk: check(
      "faq_audit_findings_state_check",
      sql`${t.state} IN ('open','ignored','applied','outdated')`,
    ),
    stateChangedByCk: check(
      "faq_audit_findings_state_changed_by_type_check",
      sql`${t.stateChangedByType} IS NULL OR ${t.stateChangedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // The findings of an organization in a state, by the time they were
    // written.
    orgStateCreatedIdx: index("faq_audit_findings_org_state_created_idx").on(
      t.organizationId,
      t.state,
      t.createdAt,
    ),
    // The findings an item is in.
    itemIdsIdx: index("faq_audit_findings_item_ids_idx").using("gin", t.itemIds),
    // At most one open finding of a type about the same versions of the same
    // items, in an organization.
    oneOpen: uniqueIndex("faq_audit_findings_one_open_uniq")
      .on(t.organizationId, t.type, t.itemsKey)
      .where(sql`state = 'open'`),
  }),
);

export const faqAuditMessages = pgTable(
  "faq_audit_messages",
  {
    id: uuidv7PrimaryKey(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // user | assistant
    role: text("role").notNull(),
    // Written by a person of the organization, or by the model about its
    // items.
    text: text("text").notNull(),
    // The request of the turn: the message of the person and the answer to
    // it share it. The message goes with it.
    requestId: uuidFk("request_id")
      .notNull()
      .references(() => faqAiRequests.id, { onDelete: "cascade" }),
    // Who wrote a `user` message; both null on an `assistant` one.
    // user | partner | partner_person | staff | system
    authorType: text("author_type"),
    authorId: uuidFk("author_id"),
    // On a `user` message the items the person named, on an `assistant` one
    // the items the answer cites. No foreign key: they are only recorded.
    itemIds: uuid("item_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    // The finding an `assistant` message proposed (`faq_audit_findings.id`).
    // No foreign key: it records which finding it was.
    findingId: uuidFk("finding_id"),
    createdAt: createdAt(),
  },
  (t) => ({
    roleCk: check("faq_audit_messages_role_check", sql`${t.role} IN ('user','assistant')`),
    textCk: check("faq_audit_messages_text_check", sql`char_length(${t.text}) BETWEEN 1 AND 2000`),
    authorTypeCk: check(
      "faq_audit_messages_author_type_check",
      sql`${t.authorType} IS NULL OR ${t.authorType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // The message of a person says who wrote it; the one of the auditor has
    // no author.
    authorRoleCk: check(
      "faq_audit_messages_author_role_check",
      sql`(${t.role} <> 'user' OR ${t.authorType} IS NOT NULL) AND (${t.role} <> 'assistant' OR (${t.authorType} IS NULL AND ${t.authorId} IS NULL))`,
    ),
    // The messages of an organization in order: by time, then by id.
    orgCreatedIdx: index("faq_audit_messages_org_created_idx").on(
      t.organizationId,
      t.createdAt,
      t.id,
    ),
    // One message of each role per request. Also serves as the index of the
    // request FK.
    requestRoleUniq: uniqueIndex("faq_audit_messages_request_role_uniq").on(t.requestId, t.role),
  }),
);

export const faqStarterSets = pgTable(
  "faq_starter_sets",
  {
    id: uuidv7PrimaryKey(),
    name: text("name").notNull(),
    // Free text, as an organization's niche.
    niche: text("niche").notNull(),
    // A language tag, checked by the application.
    language: text("language").notNull(),
    description: text("description").notNull().default(""),
    // Whether the set is offered; a set is turned off, never deleted.
    active: boolean("active").notNull().default(true),
    // Goes up by one on every write to the set: the concurrency token.
    revision: integer("revision").notNull().default(1),
    createdByStaffId: text("created_by_staff_id").notNull(),
    updatedByStaffId: text("updated_by_staff_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    nameCk: check("faq_starter_sets_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    nicheCk: check("faq_starter_sets_niche_check", sql`char_length(${t.niche}) BETWEEN 1 AND 120`),
    descriptionCk: check(
      "faq_starter_sets_description_check",
      sql`char_length(${t.description}) <= 1000`,
    ),
    revisionCk: check("faq_starter_sets_revision_check", sql`${t.revision} >= 1`),
    // The list: the offered sets (or not) by name.
    activeNameIdx: index("faq_starter_sets_active_name_idx").on(t.active, t.name),
  }),
);

export const faqStarterSetItems = pgTable(
  "faq_starter_set_items",
  {
    id: uuidv7PrimaryKey(),
    setId: uuidFk("set_id")
      .notNull()
      .references(() => faqStarterSets.id, { onDelete: "cascade" }),
    // From 1, in the set's order.
    position: integer("position").notNull(),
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
  },
  (t) => ({
    positionCk: check("faq_starter_set_items_position_check", sql`${t.position} >= 1`),
    questionCk: check(
      "faq_starter_set_items_question_check",
      sql`char_length(${t.question}) BETWEEN 1 AND 500`,
    ),
    answerCk: check(
      "faq_starter_set_items_answer_check",
      sql`${t.answer} IS NULL OR char_length(${t.answer}) BETWEEN 1 AND 4000`,
    ),
    categoryCk: check(
      "faq_starter_set_items_category_check",
      sql`${t.category} IS NULL OR char_length(${t.category}) BETWEEN 1 AND 80`,
    ),
    keywordsCk: check(
      "faq_starter_set_items_keywords_check",
      sql`cardinality(${t.keywords}) <= 20`,
    ),
    // Also serves as the index of the set FK.
    positionUniq: uniqueIndex("faq_starter_set_items_set_position_uniq").on(t.setId, t.position),
    questionKeyUniq: uniqueIndex("faq_starter_set_items_set_question_key_uniq").on(
      t.setId,
      t.questionKey,
    ),
  }),
);

export const faqStarterSetChanges = pgTable(
  "faq_starter_set_changes",
  {
    id: uuidv7PrimaryKey(),
    setId: uuidFk("set_id")
      .notNull()
      .references(() => faqStarterSets.id),
    // created | updated
    action: text("action").notNull(),
    actorStaffId: text("actor_staff_id").notNull(),
    reason: text("reason").notNull(),
    // The set's fields and its items; null on a creation.
    beforeJson: jsonb("before_json"),
    afterJson: jsonb("after_json").notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    actionCk: check(
      "faq_starter_set_changes_action_check",
      sql`${t.action} IN ('created','updated')`,
    ),
    // A creation has nothing before; an edit has what was there.
    beforeCk: check(
      "faq_starter_set_changes_before_check",
      sql`(${t.action} = 'created') = (${t.beforeJson} IS NULL)`,
    ),
    setIdx: index("faq_starter_set_changes_set_created_idx").on(t.setId, t.createdAt),
  }),
);

export type FaqItem = typeof faqItems.$inferSelect;
export type NewFaqItem = typeof faqItems.$inferInsert;
export type FaqItemVersion = typeof faqItemVersions.$inferSelect;
export type NewFaqItemVersion = typeof faqItemVersions.$inferInsert;
export type FaqUnanswered = typeof faqUnanswered.$inferSelect;
export type NewFaqUnanswered = typeof faqUnanswered.$inferInsert;
export type FaqAiRequest = typeof faqAiRequests.$inferSelect;
export type NewFaqAiRequest = typeof faqAiRequests.$inferInsert;
export type FaqEvaluationQuestion = typeof faqEvaluationQuestions.$inferSelect;
export type NewFaqEvaluationQuestion = typeof faqEvaluationQuestions.$inferInsert;
export type FaqEvaluationRun = typeof faqEvaluationRuns.$inferSelect;
export type NewFaqEvaluationRun = typeof faqEvaluationRuns.$inferInsert;
export type FaqEvaluationResult = typeof faqEvaluationResults.$inferSelect;
export type NewFaqEvaluationResult = typeof faqEvaluationResults.$inferInsert;
export type FaqEvaluationState = typeof faqEvaluationState.$inferSelect;
export type NewFaqEvaluationState = typeof faqEvaluationState.$inferInsert;
export type FaqAuditRun = typeof faqAuditRuns.$inferSelect;
export type NewFaqAuditRun = typeof faqAuditRuns.$inferInsert;
export type FaqAuditFinding = typeof faqAuditFindings.$inferSelect;
export type NewFaqAuditFinding = typeof faqAuditFindings.$inferInsert;
export type FaqAuditMessage = typeof faqAuditMessages.$inferSelect;
export type NewFaqAuditMessage = typeof faqAuditMessages.$inferInsert;
export type FaqStarterSet = typeof faqStarterSets.$inferSelect;
export type NewFaqStarterSet = typeof faqStarterSets.$inferInsert;
export type FaqStarterSetItem = typeof faqStarterSetItems.$inferSelect;
export type NewFaqStarterSetItem = typeof faqStarterSetItems.$inferInsert;
export type FaqStarterSetChange = typeof faqStarterSetChanges.$inferSelect;
export type NewFaqStarterSetChange = typeof faqStarterSetChanges.$inferInsert;
