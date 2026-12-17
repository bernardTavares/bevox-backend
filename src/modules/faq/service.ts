/**
 * The FAQ of an organization, whatever the way in: read the items, create
 * one, save a change, and move an item through its lifecycle (submit,
 * return to draft, discard the change, publish, archive, unarchive).
 *
 * - Every function first checks the caller's role against `FAQ_MINIMUM`
 *   (`FORBIDDEN`, `details: { required_role }`). The routes check too; this
 *   is the module's own line.
 * - An item that does not exist and an item of another organization get the
 *   same `NOT_FOUND`.
 * - Every write to an existing item carries the item revision the caller
 *   read (`base_revision`). Every write runs in one transaction: lock the
 *   item row, decide with `planAction` (`policy.ts`, which refuses a stale
 *   revision with `FAQ_VERSION_CONFLICT` first), apply the plan, mark the
 *   item as changed and add 1 to its revision, read the item back, and write
 *   one audit event (`entity_type` `faq_item`) with the revision before and
 *   after. Version numbers are assigned under that lock.
 * - A creation and an unarchive count the organization's items that are not
 *   archived under the organization's FAQ lock, and refuse with
 *   `FAQ_ITEM_LIMIT` at `FAQ_MAX_ITEMS_PER_ORGANIZATION`.
 *
 * A write that changes what is published (a publication, an archiving, a
 * discarded change that archives the item, an unarchiving) also tells the
 * search copy the harness keeps of the published items: inside the
 * transaction, after the revision's step, the item is marked as waiting for
 * the copy (`markIndexPending`), and after the commit the request goes on
 * the queue (`enqueueIndexRequest`, which never fails the write). See
 * `index-sync.ts`. A save, a submission and a return to draft change nothing
 * that is published, and send nothing.
 *
 * A publication also takes the organization's FAQ lock, before the item's:
 * when an item that came from use (`source` `usage`: a question customers
 * asked that the AI could not answer) is published for the first time, its
 * question enters the test questions of the evaluation, in the same
 * transaction (`addUsageQuestion`, `evaluation-questions.ts`), and the
 * ceiling of those questions is counted under that lock.
 *
 * A write in which a version of an item enters or leaves the state
 * `published` also adds 1 to the organization's content version
 * (`bumpFaqContentVersion`), in the same transaction: a publication, always,
 * and an archiving of an item that has a published version. That version is
 * what tells an evaluation round whether what it measured is still what is
 * published. Nothing else adds to it: not a save, a submission, a return to
 * draft, a discarded change, an archiving of an item with nothing published,
 * nor an unarchiving, which gives a draft back. It is not a write to the
 * item: the item's `revision` and `updated_at` are the write's own.
 *
 * A change is evaluated when it is sent to review (`evaluation-review.ts`):
 *
 *  - a submit starts a review round for its change, after its commit and
 *    outside its transaction, and never fails because of it;
 *  - a return to draft clears what the version recorded of that round, in
 *    its own transaction;
 *  - a publication asks for an explicit confirmation when the round of the
 *    change shows a question got worse, failed, is still running or never
 *    ran (`FAQ_EVALUATION_CONFIRMATION_REQUIRED`), after every refusal of
 *    the item's own and before anything is written; a confirmed one is
 *    recorded in its audit event;
 *  - a publication whose round measured exactly what is then published has
 *    that round's results taken as the questions' last ones, in the same
 *    transaction.
 *
 * Every transition also tells the auditor (`audit-runs.ts`): in its
 * transaction, after its writes and with the item's row locked, the findings
 * that are about a text of the item that is no longer current become
 * outdated (`outdateItemFindings`). A save does not: it never changes which
 * text of an item a report is about.
 *
 * A version can be the version of a merge: the auditor proposed one text for
 * the item that stays in the place of several items, and a person took it
 * (`audit-actions.ts`). Such a version records the items to archive, and its
 * publication archives them in the same transaction (`archiveMergedItems`):
 * each one exactly as the `archive` action archives it, with its own audit
 * event, and the test questions that expected its answer now expect the
 * answer of the item that stays. A return to draft and a save of that draft
 * keep what the version records; a discarded change is never published, so
 * it archives nothing.
 *
 * The publication of a merge locks more than one item, under the
 * organization's FAQ lock, as the merge action and the application of a
 * report's result do: its own item and the items to archive, all in the
 * order of their ids, in one statement (`lockFaqItems`). Those rows are
 * locked before the publication writes anything, and the items are archived
 * after its own writes: a transition of one of them that is on its way ends first and is
 * then seen as it left the item, instead of waiting for what the publication
 * already wrote while the publication waits for its row.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import { changedFields } from "@/modules/organizations/audit.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { auditMergeArchiveIds } from "./audit-policy.js";
import { countFaqOpenHighContradictions } from "./audit.repository.js";
import { outdateItemFindings, summarizeAudit } from "./audit-runs.js";
import { addUsageQuestion, summarizeEvaluation } from "./evaluation-questions.js";
import {
  confirmPublication,
  planRoundPromotion,
  promoteRound,
  reviewSubmitted,
  type FaqPublishConfirmation,
  type FaqRoundPromotionPlan,
} from "./evaluation-review.js";
import { resultsCurrent } from "./evaluation-policy.js";
import {
  bumpFaqContentVersion,
  moveFaqEvaluationQuestions,
  summarizeFaqEvaluation,
} from "./evaluation.repository.js";
import { enqueueIndexRequest, markIndexPending } from "./index-sync.js";
import {
  FAQ_SOURCES,
  faqAuthorRef,
  faqCallerReason,
  itemStatus,
  normalizeQuestion,
  planAction,
  requireFaqMinimum,
  type FaqAction,
  type FaqCaller,
  type FaqPlan,
  type FaqSource,
} from "./policy.js";
import {
  archiveFaqItemRow,
  countActiveFaqItems,
  countFaqPublishedNotIndexed,
  insertFaqItem,
  insertFaqVersion,
  isFaqId,
  lastPublishedFaqVersion,
  listFaqCategories,
  listFaqItemsPage,
  listFaqVersions,
  lockFaqItems,
  lockFaqOrganization,
  maxFaqVersionNumber,
  readFaqItem,
  setFaqVersionState,
  summarizeFaq,
  touchFaqItem,
  unarchiveFaqItemRow,
  updateFaqDraftVersion,
  type FaqAuthorRef,
  type FaqDbOrTx,
  type FaqItemSummaryRow,
  type FaqItemView,
  type FaqVersionFields,
  type FaqVersionRow,
  type FaqVersionView,
} from "./repository.js";
import { readinessOf, type FaqReadiness } from "./readiness-policy.js";
import {
  checkFaqInput,
  faqBaseRevisionSchema,
  faqItemCreateSchema,
  faqItemPatchSchema,
  faqItemStateOf,
  faqListQuerySchema,
  type FaqItemInput,
  type FaqItemPatch,
  type FaqListFilters,
  type FaqSummaryView,
} from "./schemas.js";

export type { FaqAction, FaqCaller, FaqSource } from "./policy.js";
export type {
  FaqItemSummaryRow,
  FaqItemView,
  FaqVersionRow,
  FaqVersionView,
} from "./repository.js";
export type {
  FaqItemInput,
  FaqItemPatch,
  FaqListFilters,
  FaqSummary,
  FaqSummaryView,
} from "./schemas.js";

type Json = Record<string, unknown>;
type Transition = Exclude<FaqAction, "save">;

const TRANSITIONS: readonly Transition[] = [
  "submit",
  "return_to_draft",
  "discard_change",
  "publish",
  "archive",
  "unarchive",
];

const TRANSITION_AUDIT_ACTION: Record<Transition, string> = {
  submit: "faq.item_submitted",
  return_to_draft: "faq.item_returned_to_draft",
  discard_change: "faq.change_discarded",
  publish: "faq.item_published",
  archive: "faq.item_archived",
  unarchive: "faq.item_unarchived",
};

const PER_PAGE_MAX = 100;

// ----- Helpers -----

/** An organization id that is not a UUID names no organization (and would not cast). */
function checkOrganizationId(organizationId: string): void {
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
}

function itemNotFound(itemId: string) {
  return errors.notFound("FAQ item", itemId);
}

/** The fields a version stores, with the question's key. */
function versionFields(v: {
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}): FaqVersionFields {
  return {
    question: v.question,
    questionKey: normalizeQuestion(v.question),
    answer: v.answer,
    category: v.category,
    keywords: [...v.keywords],
    sensitive: v.sensitive,
  };
}

/** The editable fields of a version, as the audit trail records them. */
function editableOf(row: FaqVersionRow | FaqVersionFields): {
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
} {
  return {
    question: row.question,
    answer: row.answer,
    category: row.category,
    keywords: [...row.keywords],
    sensitive: row.sensitive,
  };
}

/** The pending version; without one, the published; without one, the latest. */
function headVersion(view: FaqItemView): FaqVersionRow {
  return view.pending ?? view.published ?? view.latest;
}

/** Status, version ids and revision: what a transition's audit event records before and after. */
function snapshot(view: FaqItemView): Json {
  return {
    status: itemStatus(faqItemStateOf(view)).status,
    revision: view.item.revision,
    published_version_id: view.published?.id ?? null,
    pending_version_id: view.pending?.id ?? null,
  };
}

function sameKeywords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** The item read back inside the transaction; it was just locked, so it exists. */
async function mustRead(
  tx: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<FaqItemView> {
  const view = await readFaqItem(tx, organizationId, itemId);
  if (!view) throw errors.internal("faq: the item vanished inside its transaction");
  return view;
}

/**
 * Whether the plan changes what the item has published, and so what the
 * search copy should hold: a publication, an archiving, a discarded change
 * that archives the item, and an unarchiving (which matters when the copy
 * still holds what an archiving could not delete).
 */
function changesWhatIsPublished(plan: FaqPlan): boolean {
  switch (plan.kind) {
    case "publish":
    case "archive":
    case "unarchive":
      return true;
    case "discard_pending":
      return plan.archiveItem;
    default:
      return false;
  }
}

/**
 * Whether the plan makes a version of the item enter or leave the state
 * `published`, and so changes what the organization has published: a
 * publication (a version enters it, and the one it replaces leaves it), and
 * an archiving of an item that has a published version (that version leaves
 * it). A discarded change that archives the item archives one that was never
 * published, and an unarchiving gives a draft back: neither does.
 */
function changesContentVersion(plan: FaqPlan): boolean {
  switch (plan.kind) {
    case "publish":
      return true;
    case "archive":
      return plan.supersede !== null;
    default:
      return false;
  }
}

/** Refuses when the organization already holds as many items as it may. */
async function checkItemLimit(tx: FaqDbOrTx, organizationId: string): Promise<void> {
  const limit = env().FAQ_MAX_ITEMS_PER_ORGANIZATION;
  const count = await countActiveFaqItems(tx, organizationId);
  if (count >= limit) throw errors.faqItemLimit(limit);
}

/**
 * The writes of an archiving: the published version is superseded, the
 * pending one discarded, and the item's row archived. What the `archive`
 * action does to its item, and what the publication of a merge does to each
 * item it archives.
 */
async function writeArchive(
  tx: FaqDbOrTx,
  organizationId: string,
  itemId: string,
  plan: Extract<FaqPlan, { kind: "archive" }>,
  author: FaqAuthorRef,
): Promise<void> {
  if (plan.supersede !== null) {
    await setFaqVersionState(tx, organizationId, plan.supersede, "superseded", author);
  }
  if (plan.discard !== null) {
    await setFaqVersionState(tx, organizationId, plan.discard, "discarded", author);
  }
  await archiveFaqItemRow(tx, organizationId, itemId, author);
}

/** What the publication of a merge did besides publishing its version. */
interface FaqMergePublished {
  /** The items it archived, in the order of their ids. */
  archivedItemIds: string[];
  /** How many test questions now expect the answer of the item that stays. */
  movedQuestions: number;
  /** What to tell the search copy about each archived item, after the commit. */
  requests: KnowledgeRequest[];
}

/**
 * In the transaction of the publication of a merge, after the writes of the
 * publication itself: archives the items the published version records
 * (`itemIds`, in the order of their ids). The caller holds the
 * organization's FAQ lock, the row of the item that stays and the rows of
 * these items (`lockFaqItems`, which leaves out an id that names no item of
 * the organization: the version only records them).
 *
 * An item that is already archived is skipped. Every other one
 * is archived exactly as the `archive` action archives it: its published
 * version superseded, its pending version discarded, its row archived, its
 * revision one step, the organization's content version one step when it
 * had a published version, the mark for the search copy, and the findings of
 * the auditor that name it outdated.
 *
 * The test questions go along: every one that expected the answer of an
 * archived item now expects the answer of the item that stays, as a change
 * of the item of a question does it (`moveFaqEvaluationQuestions`). Without
 * it those questions would expect a handoff from then on.
 *
 * Each archived item gets the audit event of an archiving, by the caller of
 * the publication with their reason, which also says into which item it was
 * merged.
 */
async function archiveMergedItems(
  tx: FaqDbOrTx,
  organizationId: string,
  staysItemId: string,
  itemIds: readonly string[],
  caller: FaqCaller,
): Promise<FaqMergePublished> {
  const author = faqAuthorRef(caller.author);
  const done: FaqMergePublished = { archivedItemIds: [], movedQuestions: 0, requests: [] };
  for (const itemId of itemIds) {
    // Its row is locked: what is read is what stays.
    const view = await mustRead(tx, organizationId, itemId);
    if (view.item.archived_at !== null) continue;
    // Its own revision: nobody is asked what they read of an item archived this way.
    const plan = planAction(faqItemStateOf(view), "archive", view.item.revision);
    if (plan.kind !== "archive") {
      throw errors.internal(`faq: unexpected plan for the archiving of a merge: ${plan.kind}`);
    }
    await writeArchive(tx, organizationId, itemId, plan, author);
    await touchFaqItem(tx, organizationId, itemId);
    if (changesContentVersion(plan)) await bumpFaqContentVersion(tx, organizationId);
    // After the revision's step: the request carries the item's new revision.
    const request = await markIndexPending(tx, organizationId, itemId);
    const after = await mustRead(tx, organizationId, itemId);
    await outdateItemFindings(tx, after, null);
    done.movedQuestions += await moveFaqEvaluationQuestions(tx, {
      organizationId,
      fromItemId: view.item.id,
      toItemId: staysItemId,
    });
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: view.item.id,
        action: TRANSITION_AUDIT_ACTION.archive,
        reason: faqCallerReason(caller),
        before: snapshot(view),
        after: { ...snapshot(after), merged_into_item_id: staysItemId },
      },
      caller.author,
    );
    done.archivedItemIds.push(view.item.id);
    if (request) done.requests.push(request);
  }
  return done;
}

// ----- Reads -----

/**
 * A page of the organization's items and how many there are with the same
 * filters. Without a `status` filter, archived items are left out. The order
 * is `filters.sort`: the most recently changed first (`updated`, also when
 * it is left out), or the most asked first (`asked`).
 */
export async function listItems(
  organizationId: string,
  filters: FaqListFilters,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqItemSummaryRow[]; total: number }> {
  requireFaqMinimum(caller, "read");
  checkOrganizationId(organizationId);
  const checked = checkFaqInput(faqListQuerySchema, filters);
  if (!Number.isInteger(page) || page < 1) {
    throw errors.invalidInput("page: must be an integer of at least 1", { field: "page" });
  }
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
    throw errors.invalidInput(`per_page: must be an integer from 1 to ${PER_PAGE_MAX}`, {
      field: "per_page",
    });
  }
  return listFaqItemsPage(getDb(), organizationId, checked, {
    limit: perPage,
    offset: (page - 1) * perPage,
  });
}

/** The item with its published, pending and latest versions. */
export async function getItem(
  organizationId: string,
  itemId: string,
  caller: FaqCaller,
): Promise<FaqItemView> {
  requireFaqMinimum(caller, "read");
  const view = await readFaqItem(getDb(), organizationId, itemId);
  if (!view) throw itemNotFound(itemId);
  return view;
}

/**
 * The item's published and superseded versions and its pending one, newest
 * first, each with the evaluation of the change it is.
 */
export async function listVersions(
  organizationId: string,
  itemId: string,
  caller: FaqCaller,
): Promise<FaqVersionView[]> {
  requireFaqMinimum(caller, "read");
  const db = getDb();
  const view = await readFaqItem(db, organizationId, itemId);
  if (!view) throw itemNotFound(itemId);
  return listFaqVersions(db, organizationId, itemId);
}

/** The categories in use on the head versions of items not archived, alphabetically. */
export async function listCategories(organizationId: string, caller: FaqCaller): Promise<string[]> {
  requireFaqMinimum(caller, "read");
  checkOrganizationId(organizationId);
  return listFaqCategories(getDb(), organizationId);
}

/**
 * How many items are in each status, with a pending change and pending in
 * review; what the search copy waits for; the searches that wait; the
 * candidate questions that came from use; the items validated as
 * consistent that no open finding says contradict another item; of the
 * evaluation, its test questions, their last results, its last full round
 * and what is on its way (`summarizeEvaluation`); and, of the auditor, its
 * open findings, its last report and the one on its way (`summarizeAudit`).
 */
export async function summarize(
  organizationId: string,
  caller: FaqCaller,
): Promise<FaqSummaryView> {
  requireFaqMinimum(caller, "read");
  checkOrganizationId(organizationId);
  const db = getDb();
  const counts = await summarizeFaq(db, organizationId);
  return {
    ...counts,
    evaluation: await summarizeEvaluation(db, organizationId),
    audit: await summarizeAudit(db, organizationId),
  };
}

/**
 * Whether the organization's FAQ is ready (`readinessOf`,
 * `readiness-policy.ts`). Only a reading: no lock, no write, no audit
 * event. Four statements: the summary's counts of the items
 * (`summarizeFaq`) and of the evaluation (`summarizeFaqEvaluation`), the open
 * contradictions of severity high, and the published items the search copy
 * does not hold at their published version.
 */
export async function readiness(organizationId: string, caller: FaqCaller): Promise<FaqReadiness> {
  requireFaqMinimum(caller, "read");
  checkOrganizationId(organizationId);
  const db = getDb();
  const counts = await summarizeFaq(db, organizationId);
  const evaluation = await summarizeFaqEvaluation(db, organizationId);
  const openHighContradictions = await countFaqOpenHighContradictions(db, organizationId);
  const publishedNotIndexed = await countFaqPublishedNotIndexed(db, organizationId);
  const cfg = env();
  return readinessOf(
    {
      published: counts.published,
      publishedNotIndexed,
      indexPending: counts.index_pending,
      indexFailed: counts.index_failed,
      openHighContradictions,
      activeQuestions: evaluation.active_questions,
      measured: evaluation.measured,
      passed: evaluation.passed,
      resultsCurrent: resultsCurrent({
        resultsRunId: evaluation.results_run_id,
        resultsContentVersion: evaluation.results_content_version,
        contentVersion: evaluation.content_version,
      }),
    },
    {
      indexEnabled: cfg.FAQ_INDEX_ENABLED,
      minQuestions: cfg.FAQ_EVALUATION_MIN_QUESTIONS,
      minPassRate: cfg.FAQ_READINESS_MIN_PASS_RATE,
    },
  );
}

// ----- Writes -----

/**
 * Creates an item (with `source`, the caller as its author) and its version
 * number 1 in `draft`, and writes `faq.item_created`. Refuses with
 * `FAQ_ITEM_LIMIT` when the organization already holds as many items not
 * archived as it may.
 */
export async function createItem(
  organizationId: string,
  input: FaqItemInput,
  source: FaqSource,
  caller: FaqCaller,
): Promise<FaqItemView> {
  requireFaqMinimum(caller, "create");
  const v = checkFaqInput(faqItemCreateSchema, input);
  if (!FAQ_SOURCES.includes(source)) {
    throw errors.invalidInput("source: must be form, import, usage or preset", {
      field: "source",
    });
  }
  const fields = versionFields({
    question: v.question,
    answer: v.answer ?? null,
    category: v.category ?? null,
    keywords: v.keywords ?? [],
    sensitive: v.sensitive ?? false,
  });
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    await checkItemLimit(tx, organizationId);

    const itemId = uuidv7();
    const versionId = uuidv7();
    await insertFaqItem(tx, { id: itemId, organizationId, source, createdBy: author });
    await insertFaqVersion(tx, {
      id: versionId,
      organizationId,
      itemId,
      number: 1,
      state: "draft",
      fields,
      createdBy: author,
    });

    const created = await mustRead(tx, organizationId, itemId);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: "faq.item_created",
        reason: faqCallerReason(caller),
        before: null,
        after: {
          ...editableOf(fields),
          source,
          status: "draft",
          version_id: versionId,
          revision: created.item.revision,
        },
      },
      caller.author,
    );
    return created;
  });
}

/**
 * Saves a change to the item's head version. A pending draft is updated in
 * place; a published item without a pending version gets one, in `draft`, a
 * copy of the published version with the new fields. The published version
 * stays in force. The revision is checked first; then a patch that changes
 * nothing compared with the head version writes nothing (the revision does
 * not move) and returns the item as it is.
 */
export async function saveItem(
  organizationId: string,
  itemId: string,
  baseRevision: number,
  patch: FaqItemPatch,
  caller: FaqCaller,
): Promise<FaqItemView> {
  requireFaqMinimum(caller, "save");
  const body = checkFaqInput(faqItemPatchSchema, { ...patch, base_revision: baseRevision });
  const changes: Partial<ReturnType<typeof editableOf>> = {};
  if (body.question !== undefined) changes.question = body.question;
  if (body.answer !== undefined) changes.answer = body.answer;
  if (body.category !== undefined) changes.category = body.category;
  if (body.keywords !== undefined) changes.keywords = body.keywords;
  if (body.sensitive !== undefined) changes.sensitive = body.sensitive;
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    const view = await readFaqItem(tx, organizationId, itemId, { forUpdate: true });
    if (!view) throw itemNotFound(itemId);
    const plan = planAction(faqItemStateOf(view), "save", body.base_revision);

    const head = headVersion(view);
    const current = editableOf(head);
    const compared: Json = { ...changes };
    if (changes.keywords !== undefined && sameKeywords(current.keywords, changes.keywords)) {
      delete compared["keywords"];
    }
    const diff = changedFields(current, compared);
    if (!diff.changed) return view;

    const fields = versionFields({ ...current, ...changes });
    let versionId: string;
    if (plan.kind === "update_draft") {
      const updated = await updateFaqDraftVersion(tx, organizationId, plan.versionId, fields);
      if (!updated) throw errors.internal("faq: the draft to update was not found");
      versionId = plan.versionId;
    } else if (plan.kind === "create_pending_from_published") {
      versionId = uuidv7();
      const number = (await maxFaqVersionNumber(tx, organizationId, itemId)) + 1;
      await insertFaqVersion(tx, {
        id: versionId,
        organizationId,
        itemId,
        number,
        state: "draft",
        fields,
        createdBy: author,
      });
    } else {
      throw errors.internal(`faq: unexpected plan for a save: ${plan.kind}`);
    }
    await touchFaqItem(tx, organizationId, itemId);

    const after = await mustRead(tx, organizationId, itemId);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: "faq.item_updated",
        reason: faqCallerReason(caller),
        before: { ...diff.before, version_id: head.id, revision: view.item.revision },
        after: { ...diff.after, version_id: versionId, revision: after.item.revision },
      },
      caller.author,
    );
    return after;
  });
}

/** What a transition takes besides the item and its revision. */
export interface FaqTransitionOptions {
  /**
   * A publication only: it goes on although the evaluation of the change
   * asks for a confirmation. False is the same as leaving it out, and it is
   * ignored when nothing needs confirming.
   */
  confirmEvaluation?: boolean;
  /**
   * A submit only: no review round is started here. For a caller that
   * submits several items and starts their rounds itself, once, after them
   * all (`bulk.ts`).
   */
  deferReview?: boolean;
}

/**
 * Moves the item through its lifecycle: `submit`, `return_to_draft`,
 * `discard_change`, `publish`, `archive` or `unarchive` (`planAction` says
 * what each requires and does). `unarchive` also checks the item limit, and
 * creates a draft that copies the last version ever published (without one,
 * the latest), with the caller as its author.
 *
 * A `submit` starts the review round of its change after its commit, by the
 * caller (`reviewSubmitted`), unless `deferReview` says the caller does it;
 * the item it answers then shows the evaluation of the change. A round that
 * cannot be started never fails the submit. A `return_to_draft` clears what
 * the version recorded of its round, with the state.
 *
 * A `publish` is refused with `FAQ_EVALUATION_CONFIRMATION_REQUIRED` when
 * the evaluation of the change asks for a confirmation and
 * `confirmEvaluation` is not true (`confirmPublication`): after the refusals
 * of `planAction`, before anything is written. A confirmed one records what
 * was confirmed in what its audit event says of the item afterwards
 * (`evaluation`). A publication also promotes the results of the round of
 * the version it published, when that round measured exactly what is then
 * published (`promoteRound`): the organization's state is read before the
 * content version is raised.
 *
 * When the action changes what is published, the item is marked as waiting
 * for the search copy in the same transaction and the request is put on the
 * queue after the commit. The item returned shows that state.
 *
 * The first publication of an item that came from use adds its question to
 * the test questions of the evaluation, in the same transaction; it is
 * skipped, with nothing said, when that text is already a test question or
 * the organization has as many in use as it may.
 *
 * A publication, and an archiving of an item that has a published version,
 * add 1 to the organization's content version in the same transaction, once
 * per item written (a bulk action runs this function once per item).
 *
 * Whatever the action, the findings of the auditor that are about a text of
 * the item that is no longer current become outdated in the same
 * transaction, once the item is as the action leaves it: the open ones that
 * name a version that is not the item's audited version any more and, on a
 * return to draft, the ignored ones that name the version that left review.
 * The item returned counts its open findings after that.
 *
 * A `publish` of the version of a merge also archives the items that version
 * records, in the same transaction, after its own writes and in the order of
 * their ids (`archiveMergedItems`); its audit event then says which items it
 * archived and how many test questions moved, and the requests to the search
 * copy of the archived items are queued after the commit, after the item's
 * own. Such a publication never promotes the round of its version when it
 * archived at least one item: that round did not measure what is published
 * afterwards. Every refusal of `planAction` and the confirmation apply as
 * for any publication, before anything is written.
 */
export async function transitionItem(
  organizationId: string,
  itemId: string,
  action: Exclude<FaqAction, "save">,
  baseRevision: number,
  caller: FaqCaller,
  options: FaqTransitionOptions = {},
): Promise<FaqItemView> {
  if (!TRANSITIONS.includes(action)) {
    throw errors.invalidInput(`action: must be one of ${TRANSITIONS.join(", ")}`, {
      field: "action",
    });
  }
  requireFaqMinimum(caller, action);
  const { base_revision } = checkFaqInput(faqBaseRevisionSchema, {
    base_revision: baseRevision,
  });
  const author = faqAuthorRef(caller.author);

  const {
    view: changed,
    request,
    mergedRequests,
  } = await getDb().transaction(async (tx) => {
    // The organization's FAQ lock comes before the item's, as in a creation.
    // An unarchive counts the items under it; a publication may add a test
    // question, and counts those.
    if (action === "unarchive" || action === "publish") {
      await lockFaqOrganization(tx, organizationId);
    }
    if (action === "publish") {
      // The version of a merge: its item and the items it archives are
      // locked together, in the order of their ids, before the item's own
      // row is locked alone. Whoever locks several items without the
      // organization's lock (a resync of the whole organization) takes them
      // in that order too, so the two never wait for each other. The pending
      // version is read with no lock first; under the organization's lock no
      // other merge can be recorded on the item in between, since recording
      // one takes that lock.
      const unlocked = await readFaqItem(tx, organizationId, itemId);
      const recorded = auditMergeArchiveIds(
        unlocked?.pending?.merge_archive_item_ids ?? null,
        itemId,
      );
      if (recorded.length > 0) await lockFaqItems(tx, organizationId, [itemId, ...recorded]);
    }
    const view = await readFaqItem(tx, organizationId, itemId, { forUpdate: true });
    if (!view) throw itemNotFound(itemId);
    const plan = planAction(faqItemStateOf(view), action, base_revision);
    // What a confirmed publication records; null when nothing was confirmed.
    let confirmation: FaqPublishConfirmation | null = null;
    // The version a publication publishes: the pending one, read under the lock.
    let publishing: FaqVersionView | null = null;
    // The items the published version records to archive (the version of a
    // merge), and the ones of them that are the organization's, their rows locked.
    let mergeRecorded: string[] = [];
    let mergeLocked: string[] = [];

    switch (plan.kind) {
      case "set_pending_state":
        // Back to draft, the statement also clears what the version recorded
        // of its evaluation: the round was of the change as it was submitted.
        await setFaqVersionState(tx, organizationId, plan.versionId, plan.to, author);
        break;

      case "discard_pending":
        await setFaqVersionState(tx, organizationId, plan.versionId, "discarded", author);
        if (plan.archiveItem) await archiveFaqItemRow(tx, organizationId, itemId, author);
        break;

      case "publish": {
        publishing = view.pending;
        if (publishing === null || publishing.id !== plan.versionId) {
          throw errors.internal("faq: the version to publish is not the pending one");
        }
        // After every refusal of the plan, and before anything is written.
        confirmation = await confirmPublication(
          tx,
          organizationId,
          publishing,
          options.confirmEvaluation === true,
        );
        // The items a merge archives are locked now, after the item's own
        // row and before anything is written, in the order of their ids.
        mergeRecorded = auditMergeArchiveIds(publishing.merge_archive_item_ids, itemId);
        if (mergeRecorded.length > 0) {
          mergeLocked = await lockFaqItems(tx, organizationId, mergeRecorded);
        }
        // A question customers asked, answered in public for the first time:
        // no version of the item was ever published before this one.
        const firstOfUsage =
          view.item.source === "usage" &&
          (await lastPublishedFaqVersion(tx, organizationId, itemId)) === null;
        // Superseded first: an item holds at most one published version.
        if (plan.supersede !== null) {
          await setFaqVersionState(tx, organizationId, plan.supersede, "superseded", author);
        }
        await setFaqVersionState(tx, organizationId, plan.versionId, "published", author);
        if (firstOfUsage) {
          await addUsageQuestion(tx, organizationId, {
            itemId,
            text: headVersion(view).question,
          });
        }
        break;
      }

      case "archive":
        await writeArchive(tx, organizationId, itemId, plan, author);
        break;

      case "unarchive": {
        await checkItemLimit(tx, organizationId);
        const from = (await lastPublishedFaqVersion(tx, organizationId, itemId)) ?? view.latest;
        const number = (await maxFaqVersionNumber(tx, organizationId, itemId)) + 1;
        await unarchiveFaqItemRow(tx, organizationId, itemId);
        await insertFaqVersion(tx, {
          id: uuidv7(),
          organizationId,
          itemId,
          number,
          state: "draft",
          fields: versionFields(editableOf(from)),
          createdBy: author,
        });
        break;
      }

      default:
        throw errors.internal(`faq: unexpected plan for ${action}: ${plan.kind}`);
    }
    await touchFaqItem(tx, organizationId, itemId);
    // The promotion a merge holds back until it knows whether it archived anything.
    let held: { promotion: FaqRoundPromotionPlan; contentVersion: number } | null = null;
    if (changesContentVersion(plan)) {
      // Read before the content version is raised: whether the round of the
      // published version measured what is published from now on.
      const promotion =
        publishing === null ? null : await planRoundPromotion(tx, organizationId, publishing);
      // What the organization has published is another content now.
      const contentVersion = await bumpFaqContentVersion(tx, organizationId);
      if (promotion !== null) {
        if (mergeRecorded.length > 0) held = { promotion, contentVersion };
        else await promoteRound(tx, organizationId, promotion, contentVersion);
      }
    }
    // After the revision's step: the request carries the item's new revision.
    const request = changesWhatIsPublished(plan)
      ? await markIndexPending(tx, organizationId, itemId)
      : null;
    // After the writes of the publication itself: the items its version
    // archives, each with its row locked, in the order of their ids.
    const merged =
      mergeRecorded.length > 0
        ? await archiveMergedItems(tx, organizationId, view.item.id, mergeLocked, caller)
        : null;
    // A round that measured the items a publication archived did not measure
    // what is published afterwards: it is promoted only when none was.
    if (held !== null && (merged === null || merged.archivedItemIds.length === 0)) {
      await promoteRound(tx, organizationId, held.promotion, held.contentVersion);
    }

    let after = await mustRead(tx, organizationId, itemId);
    // What the auditor found about a text of the item that is no longer
    // current is outdated now, with the item as the action left it.
    const outdated = await outdateItemFindings(
      tx,
      after,
      plan.kind === "set_pending_state" && plan.to === "draft" ? plan.versionId : null,
    );
    // The item answered counts the findings that are still open.
    if (outdated > 0) after = await mustRead(tx, organizationId, itemId);
    const said: Json = snapshot(after);
    if (confirmation !== null) said["evaluation"] = confirmation;
    if (merged !== null) {
      // What the publication of a merge did besides publishing: ids and a count.
      said["archived_item_ids"] = merged.archivedItemIds;
      said["moved_questions"] = merged.movedQuestions;
    }
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: TRANSITION_AUDIT_ACTION[action],
        reason: faqCallerReason(caller),
        before: snapshot(view),
        after: said,
      },
      caller.author,
    );
    return { view: after, request, mergedRequests: merged?.requests ?? [] };
  });

  // The write is done; a queue that does not answer is left to the sweep.
  if (request) await enqueueIndexRequest(request);
  // The items a merge archived leave the search copy too, each as its own request.
  for (const mergedRequest of mergedRequests) await enqueueIndexRequest(mergedRequest);
  // The change is in review: its round is started now, outside the item's
  // transaction, and whatever becomes of it the submit stands.
  if (action === "submit" && options.deferReview !== true) {
    return reviewSubmitted(organizationId, changed, author);
  }
  return changed;
}
