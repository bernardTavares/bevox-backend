/**
 * The two actions a person takes on the fix of a finding of the auditor of an
 * organization's FAQ.
 *
 * A finding sometimes proposes a fix: a rewrite (a new question and answer
 * for one item) or a merge (one question and answer for the item that stays,
 * and the items to archive). Each action turns the fix into a pending change
 * of an item that is already in review:
 *
 *  - `applyAuditFinding` takes a rewrite: a new version of the item, with the
 *    text of the fix;
 *  - `mergeAuditFinding` takes a merge: a new version of the item that stays,
 *    with the text of the fix, which records the items to archive.
 *
 * Neither publishes anything, and a merge archives nothing: publishing stays
 * a separate step of a person. When the version of a merge is published, the
 * publication archives the items it records (`service.ts`).
 *
 * Both ask for `FAQ_MINIMUM.manage_audit` and run in one transaction. The
 * finding is read first, with no lock, to know which items it is about. Then
 * the locks, in the order the result of a report is applied in, which cannot
 * deadlock with a transition of an item (it locks the item's row and then
 * writes on findings): the organization's FAQ lock, the rows of the items in
 * the order of their ids (`lockFaqAuditItems`), then the row of the finding.
 * What decides is what is read under them (`planAuditFix`,
 * `audit-policy.ts`).
 *
 * Refuses with `NOT_FOUND` for a finding that is not the organization's (the
 * same as for one that does not exist) and with `FAQ_INVALID_STATE`, naming
 * the action and the reason (`finding_not_open`, `fix_unavailable`,
 * `pending_change`). An item that is not at the version the finding names is
 * no refusal: every transition of an item marks such a finding outdated, so
 * it is a server fault.
 *
 * Then, in that transaction: the version, `in_review`, numbered after the
 * item's last one, with the fields of the published version and the question
 * and the answer of the fix, the caller as its author and the finding it
 * came from; the item's revision, one step; the finding, `applied`, with who
 * and when and the version created; and two audit events, the one a change
 * of the item's text has (`faq.item_updated`) and the finding's own
 * (`faq.audit_finding_applied`, `faq.audit_finding_merged`).
 *
 * After the commit the review round of the change is started exactly as
 * after a submit (`reviewSubmitted`): whatever becomes of it, the action
 * stands.
 *
 * The explanation of a finding and the text of its fix are the
 * organization's content. They go to the version and to the audit trail of
 * the organization, which already holds its texts: a refusal, a fault and a
 * log line carry ids and short codes only.
 */

import { getDb } from "@/db/client.js";
import { changedFields } from "@/modules/organizations/audit.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors, type AppError } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  auditedVersion,
  auditFixItemIds,
  planAuditFix,
  type FaqAuditFixAction,
  type FaqAuditFixItem,
  type FaqAuditFixRefusal,
} from "./audit-policy.js";
import {
  lockFaqAuditItems,
  readFaqAuditFinding,
  readFaqAuditFindingRow,
  readFaqVersionsSensitive,
  setFaqAuditFindingApplied,
  type FaqAuditFindingView,
} from "./audit.repository.js";
import { reviewSubmitted } from "./evaluation-review.js";
import {
  faqAuthorRef,
  faqCallerReason,
  normalizeQuestion,
  requireFaqMinimum,
  type FaqCaller,
} from "./policy.js";
import {
  insertFaqVersion,
  lockFaqOrganization,
  maxFaqVersionNumber,
  readFaqItem,
  touchFaqItem,
  type FaqDbOrTx,
  type FaqItemView,
} from "./repository.js";

/** What an action on a finding answers: the finding, and the item its change is of. */
export interface FaqAuditFixResult {
  /** The finding as the list shows one: `applied`, with the version created. */
  finding: FaqAuditFindingView;
  /** The item as the item route shows it: with its pending version and the evaluation of the change. */
  item: FaqItemView;
}

/** The audit event of the finding, by the action that applied its fix. */
const FINDING_AUDIT_ACTION: Readonly<Record<FaqAuditFixAction, string>> = Object.freeze({
  apply: "faq.audit_finding_applied",
  merge: "faq.audit_finding_merged",
});

/** The refusal of an action, as the routes answer it: the action, the reason and ids. */
function refusalOf(action: FaqAuditFixAction, refusal: FaqAuditFixRefusal): AppError {
  switch (refusal.reason) {
    case "finding_not_open":
      return errors.faqAuditFindingNotOpen(refusal.state, action);
    case "fix_unavailable":
      return errors.faqAuditFixUnavailable(action);
    case "pending_change":
      return errors.faqAuditPendingChange(action, refusal.itemId);
  }
}

/**
 * Locks the items of a fix, in the order of their ids, and reads each as it
 * stands under its lock: what says which text of it a report is about and,
 * for a merge, whether that text is marked sensitive (one more statement,
 * for all the items). A rewrite is of one item: its mark is not read.
 */
async function lockItemsOfFix(
  tx: FaqDbOrTx,
  organizationId: string,
  action: FaqAuditFixAction,
  itemIds: readonly string[],
): Promise<Map<string, FaqAuditFixItem>> {
  const rows = await lockFaqAuditItems(tx, organizationId, itemIds);
  const audited = rows.map((row) => auditedVersion(row)?.id ?? null);
  const marks =
    action === "merge"
      ? await readFaqVersionsSensitive(
          tx,
          organizationId,
          audited.filter((id): id is string => id !== null),
        )
      : new Map<string, boolean>();
  const items = new Map<string, FaqAuditFixItem>();
  for (const [at, row] of rows.entries()) {
    const versionId = audited[at] ?? null;
    items.set(row.item_id.toLowerCase(), {
      archived: row.archived,
      published: row.published,
      pending: row.pending,
      sensitive: versionId === null ? null : (marks.get(versionId.toLowerCase()) ?? null),
    });
  }
  return items;
}

/** The item read inside the transaction; its row is locked, so it exists. */
async function mustRead(
  tx: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<FaqItemView> {
  const view = await readFaqItem(tx, organizationId, itemId);
  if (!view) throw errors.internal("faq audit: the item vanished inside its transaction");
  return view;
}

async function actOnFinding(
  action: FaqAuditFixAction,
  organizationId: string,
  findingId: string,
  caller: FaqCaller,
): Promise<FaqAuditFixResult> {
  requireFaqMinimum(caller, "manage_audit");
  const by = faqAuthorRef(caller.author);
  const reason = faqCallerReason(caller);

  const done = await getDb().transaction(async (tx) => {
    // Which items the fix is about: read before any lock, and decided again under them.
    const seen = await readFaqAuditFindingRow(tx, organizationId, findingId);
    if (!seen) throw errors.notFound("FAQ audit finding", findingId);

    await lockFaqOrganization(tx, organizationId);
    const items = await lockItemsOfFix(tx, organizationId, action, auditFixItemIds(action, seen));
    const finding = await readFaqAuditFindingRow(tx, organizationId, findingId, {
      forUpdate: true,
    });
    if (!finding) throw errors.internal("faq audit: the finding vanished inside its transaction");

    const plan = planAuditFix(action, finding, items);
    if (plan.outcome === "refused") throw refusalOf(action, plan.refusal);
    if (plan.outcome === "fault") {
      // Ids and a short code: the finding should have been outdated already.
      throw errors.internal(
        `faq audit: the fix of finding ${finding.id} cannot be applied: item ${plan.itemId} ${plan.fault}`,
      );
    }
    const { fix } = plan;

    const view = await mustRead(tx, organizationId, fix.itemId);
    const published = view.published;
    if (
      published === null ||
      published.id.toLowerCase() !== plan.publishedVersionId.toLowerCase()
    ) {
      throw errors.internal(
        `faq audit: the fix of finding ${finding.id} cannot be applied: item ${fix.itemId} not_at_version`,
      );
    }
    const itemId = view.item.id;

    // The fields of the published version, with the question and the answer of the fix.
    const current = { question: published.question, answer: published.answer };
    const versionId = uuidv7();
    const number = (await maxFaqVersionNumber(tx, organizationId, itemId)) + 1;
    const archive = fix.archiveItemIds.length > 0 ? fix.archiveItemIds : null;
    await insertFaqVersion(tx, {
      id: versionId,
      organizationId,
      itemId,
      number,
      state: "in_review",
      fields: {
        question: fix.question,
        questionKey: normalizeQuestion(fix.question),
        answer: fix.answer,
        category: published.category,
        keywords: [...published.keywords],
        sensitive: published.sensitive,
      },
      createdBy: by,
      audit: { findingId: finding.id, mergeArchiveItemIds: archive },
    });
    await touchFaqItem(tx, organizationId, itemId);
    const applied = await setFaqAuditFindingApplied(tx, {
      organizationId,
      findingId: finding.id,
      by,
      versionId,
    });
    if (!applied) {
      throw errors.internal("faq audit: the finding to apply was not found open under its lock");
    }

    const after = await mustRead(tx, organizationId, itemId);
    const diff = changedFields(current, { question: fix.question, answer: fix.answer });
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: "faq.item_updated",
        reason,
        before: { ...diff.before, version_id: published.id, revision: view.item.revision },
        after: {
          ...diff.after,
          version_id: versionId,
          revision: after.item.revision,
          state: "in_review",
          audit_finding_id: finding.id,
          ...(archive === null ? {} : { merge_archive_item_ids: archive }),
        },
      },
      caller.author,
    );
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_audit_finding",
        entityId: finding.id,
        action: FINDING_AUDIT_ACTION[action],
        reason,
        before: { state: finding.state },
        after: { state: "applied", applied_version_id: versionId },
      },
      caller.author,
    );

    const shown = await readFaqAuditFinding(tx, organizationId, finding.id);
    if (!shown) throw errors.internal("faq audit: the finding vanished inside its transaction");
    return { finding: shown, item: after };
  });

  // The change is in review: its round is started now, outside the action's
  // transaction, and whatever becomes of it the action stands.
  return { finding: done.finding, item: await reviewSubmitted(organizationId, done.item, by) };
}

/**
 * Applies the rewrite a finding proposes: the item of the fix gets a pending
 * version, already in review, with the question and the answer of the fix,
 * and the finding becomes `applied`. Nothing is published.
 *
 * Refuses, in this order, with `FAQ_INVALID_STATE` and `action: "apply"`: a
 * finding that is not open (`finding_not_open`, with its state); one with no
 * fix, or whose fix is not a rewrite (`fix_unavailable`); an item that has a
 * pending version, draft or in review (`pending_change`, with the item: the
 * person resolves that change first).
 */
export async function applyAuditFinding(
  organizationId: string,
  findingId: string,
  caller: FaqCaller,
): Promise<FaqAuditFixResult> {
  return actOnFinding("apply", organizationId, findingId, caller);
}

/**
 * Takes the merge a finding proposes: the item that stays gets a pending
 * version, already in review, with the unified question and answer, which
 * records the items to archive; the finding becomes `applied`. Nothing is
 * published and nothing is archived: the publication of that version
 * archives them. The item answered is the one that stays.
 *
 * Refuses, in this order, with `FAQ_INVALID_STATE` and `action: "merge"`: a
 * finding that is not open (`finding_not_open`, with its state); one with no
 * fix, or whose fix is not a merge (`fix_unavailable`); the item that stays
 * with a pending version (`pending_change`, with the item); a published item
 * to archive with a pending version (`pending_change`, with the first such
 * item in the order of the ids; one that was never published and is in
 * review is fine); items that are not all sensitive or all not sensitive
 * (`fix_unavailable`).
 */
export async function mergeAuditFinding(
  organizationId: string,
  findingId: string,
  caller: FaqCaller,
): Promise<FaqAuditFixResult> {
  return actOnFinding("merge", organizationId, findingId, caller);
}
