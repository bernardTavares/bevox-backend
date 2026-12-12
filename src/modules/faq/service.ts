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
 * Publishing only changes state in the database; nothing here talks to any
 * other service.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { changedFields } from "@/modules/organizations/audit.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  FAQ_MINIMUM,
  FAQ_SOURCES,
  faqAuthorRef,
  itemStatus,
  normalizeQuestion,
  planAction,
  type FaqAction,
  type FaqCaller,
  type FaqSource,
} from "./policy.js";
import {
  archiveFaqItemRow,
  countActiveFaqItems,
  insertFaqItem,
  insertFaqVersion,
  isFaqId,
  lastPublishedFaqVersion,
  listFaqCategories,
  listFaqItemsPage,
  listFaqVersions,
  lockFaqOrganization,
  maxFaqVersionNumber,
  readFaqItem,
  setFaqVersionState,
  summarizeFaq,
  touchFaqItem,
  unarchiveFaqItemRow,
  updateFaqDraftVersion,
  type FaqDbOrTx,
  type FaqItemSummaryRow,
  type FaqItemView,
  type FaqVersionFields,
  type FaqVersionRow,
} from "./repository.js";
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
  type FaqSummary,
} from "./schemas.js";

export type { FaqAction, FaqCaller, FaqSource } from "./policy.js";
export type { FaqItemSummaryRow, FaqItemView, FaqVersionRow } from "./repository.js";
export type { FaqItemInput, FaqItemPatch, FaqListFilters, FaqSummary } from "./schemas.js";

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

function requireMinimum(caller: FaqCaller, what: keyof typeof FAQ_MINIMUM): void {
  const minimum = FAQ_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

/** An organization id that is not a UUID names no organization (and would not cast). */
function checkOrganizationId(organizationId: string): void {
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
}

function itemNotFound(itemId: string) {
  return errors.notFound("FAQ item", itemId);
}

function reasonOf(caller: FaqCaller): string | null {
  const reason = typeof caller.reason === "string" ? caller.reason.trim() : "";
  return reason.length > 0 ? reason : null;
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

/** Refuses when the organization already holds as many items as it may. */
async function checkItemLimit(tx: FaqDbOrTx, organizationId: string): Promise<void> {
  const limit = env().FAQ_MAX_ITEMS_PER_ORGANIZATION;
  const count = await countActiveFaqItems(tx, organizationId);
  if (count >= limit) throw errors.faqItemLimit(limit);
}

// ----- Reads -----

/**
 * A page of the organization's items (most recently changed first) and how
 * many there are with the same filters. Without a `status` filter, archived
 * items are left out.
 */
export async function listItems(
  organizationId: string,
  filters: FaqListFilters,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqItemSummaryRow[]; total: number }> {
  requireMinimum(caller, "read");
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
  requireMinimum(caller, "read");
  const view = await readFaqItem(getDb(), organizationId, itemId);
  if (!view) throw itemNotFound(itemId);
  return view;
}

/** The item's published and superseded versions and its pending one, newest first. */
export async function listVersions(
  organizationId: string,
  itemId: string,
  caller: FaqCaller,
): Promise<FaqVersionRow[]> {
  requireMinimum(caller, "read");
  const db = getDb();
  const view = await readFaqItem(db, organizationId, itemId);
  if (!view) throw itemNotFound(itemId);
  return listFaqVersions(db, organizationId, itemId);
}

/** The categories in use on the head versions of items not archived, alphabetically. */
export async function listCategories(organizationId: string, caller: FaqCaller): Promise<string[]> {
  requireMinimum(caller, "read");
  checkOrganizationId(organizationId);
  return listFaqCategories(getDb(), organizationId);
}

/** How many items are in each status, with a pending change, and pending in review. */
export async function summarize(organizationId: string, caller: FaqCaller): Promise<FaqSummary> {
  requireMinimum(caller, "read");
  checkOrganizationId(organizationId);
  return summarizeFaq(getDb(), organizationId);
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
  requireMinimum(caller, "create");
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
        reason: reasonOf(caller),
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
  requireMinimum(caller, "save");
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
        reason: reasonOf(caller),
        before: { ...diff.before, version_id: head.id, revision: view.item.revision },
        after: { ...diff.after, version_id: versionId, revision: after.item.revision },
      },
      caller.author,
    );
    return after;
  });
}

/**
 * Moves the item through its lifecycle: `submit`, `return_to_draft`,
 * `discard_change`, `publish`, `archive` or `unarchive` (`planAction` says
 * what each requires and does). `unarchive` also checks the item limit, and
 * creates a draft that copies the last version ever published (without one,
 * the latest), with the caller as its author.
 */
export async function transitionItem(
  organizationId: string,
  itemId: string,
  action: Exclude<FaqAction, "save">,
  baseRevision: number,
  caller: FaqCaller,
): Promise<FaqItemView> {
  if (!TRANSITIONS.includes(action)) {
    throw errors.invalidInput(`action: must be one of ${TRANSITIONS.join(", ")}`, {
      field: "action",
    });
  }
  requireMinimum(caller, action);
  const { base_revision } = checkFaqInput(faqBaseRevisionSchema, {
    base_revision: baseRevision,
  });
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    // The organization's FAQ lock comes before the item's, as in a creation.
    if (action === "unarchive") await lockFaqOrganization(tx, organizationId);
    const view = await readFaqItem(tx, organizationId, itemId, { forUpdate: true });
    if (!view) throw itemNotFound(itemId);
    const plan = planAction(faqItemStateOf(view), action, base_revision);

    switch (plan.kind) {
      case "set_pending_state":
        await setFaqVersionState(tx, organizationId, plan.versionId, plan.to, author);
        break;

      case "discard_pending":
        await setFaqVersionState(tx, organizationId, plan.versionId, "discarded", author);
        if (plan.archiveItem) await archiveFaqItemRow(tx, organizationId, itemId, author);
        break;

      case "publish":
        // Superseded first: an item holds at most one published version.
        if (plan.supersede !== null) {
          await setFaqVersionState(tx, organizationId, plan.supersede, "superseded", author);
        }
        await setFaqVersionState(tx, organizationId, plan.versionId, "published", author);
        break;

      case "archive":
        if (plan.supersede !== null) {
          await setFaqVersionState(tx, organizationId, plan.supersede, "superseded", author);
        }
        if (plan.discard !== null) {
          await setFaqVersionState(tx, organizationId, plan.discard, "discarded", author);
        }
        await archiveFaqItemRow(tx, organizationId, itemId, author);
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

    const after = await mustRead(tx, organizationId, itemId);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: TRANSITION_AUDIT_ACTION[action],
        reason: reasonOf(caller),
        before: snapshot(view),
        after: snapshot(after),
      },
      caller.author,
    );
    return after;
  });
}
