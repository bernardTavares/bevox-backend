/**
 * Bulk actions on an organization's FAQ items: `submit`, `publish` or
 * `archive` applied to several items, each with the revision the caller
 * read.
 *
 * - First, once: the caller must reach the action's minimum (`FAQ_MINIMUM`;
 *   `FORBIDDEN` with `details: { required_role }`), and the request must fit
 *   `faqBulkSchema` (1 to 500 items, no item twice, `confirm_evaluation`
 *   only with `publish`; `INVALID_INPUT`). Then nothing has been done yet.
 * - Then each item, in the order given, in its own transaction, through
 *   `transitionItem`: the same rules, the same audit event per item. An
 *   `AppError` for one item (a stale revision, a state that does not allow
 *   the action, an item that is not the organization's) becomes that item's
 *   result and the others go on; any other error propagates, and the items
 *   already done stay done.
 * - A bulk `publish` takes `confirmEvaluation` for every item of the
 *   request. Without it, an item whose evaluation asks for a confirmation is
 *   refused with `FAQ_EVALUATION_CONFIRMATION_REQUIRED`, and its result
 *   carries what to confirm (`evaluation`: ids and counts, never a text).
 * - A bulk `submit` starts the review rounds of the changes it sent to
 *   review after the whole batch: one round for every
 *   `KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS` changes that were submitted, in
 *   the order of the request (`startReviewRounds`). They never fail the
 *   batch, and they are started also when an unexpected error stops it, for
 *   what was submitted until then.
 */

import { isAppError, type AppError } from "@/shared/errors.js";

import type { FaqPublishRefusal } from "./evaluation-policy.js";
import { startReviewRounds, type FaqReviewTarget } from "./evaluation-review.js";
import { faqAuthorRef, requireFaqMinimum, type FaqCaller } from "./policy.js";
import {
  checkFaqInput,
  faqBulkSchema,
  FAQ_BULK_ACTIONS,
  toFaqPublishRefusal,
  type FaqBulkAction,
} from "./schemas.js";
import { transitionItem } from "./service.js";

export interface FaqBulkItemResult {
  item_id: string;
  ok: boolean;
  /** The error's code when the item was not changed; null otherwise. */
  error_code: string | null;
  /** The item's new revision when it was changed; null otherwise. */
  revision: number | null;
  /**
   * What the item's publication asks to be confirmed, when it was refused
   * with `FAQ_EVALUATION_CONFIRMATION_REQUIRED`; null otherwise.
   */
  evaluation: FaqPublishRefusal | null;
}

/** What a bulk action takes besides the action and its items. */
export interface FaqBulkOptions {
  /** A bulk `publish` only: every publication goes on although its evaluation asks for a confirmation. */
  confirmEvaluation?: boolean;
}

/** What a refused publication asks to be confirmed, from the refusal itself; null for any other error. */
function evaluationOf(err: AppError): FaqPublishRefusal | null {
  return err.code === "FAQ_EVALUATION_CONFIRMATION_REQUIRED"
    ? toFaqPublishRefusal(err.details)
    : null;
}

export async function bulkTransition(
  organizationId: string,
  action: FaqBulkAction,
  targets: Array<{ item_id: string; base_revision: number }>,
  caller: FaqCaller,
  options: FaqBulkOptions = {},
): Promise<{ results: FaqBulkItemResult[] }> {
  // An action outside the list has no minimum to check: the schema refuses it.
  if ((FAQ_BULK_ACTIONS as readonly string[]).includes(action)) requireFaqMinimum(caller, action);
  const body = checkFaqInput(faqBulkSchema, {
    action,
    items: targets,
    ...(options.confirmEvaluation === undefined
      ? {}
      : { confirm_evaluation: options.confirmEvaluation }),
  });

  const results: FaqBulkItemResult[] = [];
  // The changes this request sent to review, in its order.
  const submitted: FaqReviewTarget[] = [];
  try {
    for (const target of body.items) {
      try {
        const view = await transitionItem(
          organizationId,
          target.item_id,
          body.action,
          target.base_revision,
          caller,
          { confirmEvaluation: body.confirm_evaluation === true, deferReview: true },
        );
        if (body.action === "submit" && view.pending !== null) {
          submitted.push({ itemId: view.item.id, versionId: view.pending.id });
        }
        results.push({
          item_id: target.item_id,
          ok: true,
          error_code: null,
          revision: view.item.revision,
          evaluation: null,
        });
      } catch (err) {
        if (!isAppError(err)) throw err;
        results.push({
          item_id: target.item_id,
          ok: false,
          error_code: err.code,
          revision: null,
          evaluation: evaluationOf(err),
        });
      }
    }
  } finally {
    // After the whole batch, and never failing it: one round per group of changes.
    if (submitted.length > 0) {
      await startReviewRounds(organizationId, faqAuthorRef(caller.author), submitted);
    }
  }
  return { results };
}
