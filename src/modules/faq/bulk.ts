/**
 * Bulk actions on an organization's FAQ items: `submit`, `publish` or
 * `archive` applied to several items, each with the revision the caller
 * read.
 *
 * - First, once: the caller must reach the action's minimum (`FAQ_MINIMUM`;
 *   `FORBIDDEN` with `details: { required_role }`), and the request must fit
 *   `faqBulkSchema` (1 to 500 items, no item twice; `INVALID_INPUT`). Then
 *   nothing has been done yet.
 * - Then each item, in the order given, in its own transaction, through
 *   `transitionItem`: the same rules, the same audit event per item. An
 *   `AppError` for one item (a stale revision, a state that does not allow
 *   the action, an item that is not the organization's) becomes that item's
 *   result and the others go on; any other error propagates, and the items
 *   already done stay done.
 */

import { isAppError } from "@/shared/errors.js";

import { requireFaqMinimum, type FaqCaller } from "./policy.js";
import { checkFaqInput, faqBulkSchema, FAQ_BULK_ACTIONS, type FaqBulkAction } from "./schemas.js";
import { transitionItem } from "./service.js";

export interface FaqBulkItemResult {
  item_id: string;
  ok: boolean;
  /** The error's code when the item was not changed; null otherwise. */
  error_code: string | null;
  /** The item's new revision when it was changed; null otherwise. */
  revision: number | null;
}

export async function bulkTransition(
  organizationId: string,
  action: FaqBulkAction,
  targets: Array<{ item_id: string; base_revision: number }>,
  caller: FaqCaller,
): Promise<{ results: FaqBulkItemResult[] }> {
  // An action outside the list has no minimum to check: the schema refuses it.
  if ((FAQ_BULK_ACTIONS as readonly string[]).includes(action)) requireFaqMinimum(caller, action);
  const body = checkFaqInput(faqBulkSchema, { action, items: targets });

  const results: FaqBulkItemResult[] = [];
  for (const target of body.items) {
    try {
      const view = await transitionItem(
        organizationId,
        target.item_id,
        body.action,
        target.base_revision,
        caller,
      );
      results.push({
        item_id: target.item_id,
        ok: true,
        error_code: null,
        revision: view.item.revision,
      });
    } catch (err) {
      if (!isAppError(err)) throw err;
      results.push({ item_id: target.item_id, ok: false, error_code: err.code, revision: null });
    }
  }
  return { results };
}
