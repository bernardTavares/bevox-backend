/**
 * The starter sets as an organization sees them: the list of the active
 * ones, and applying one to its FAQ. The sets themselves are kept by the
 * staff (`starter-sets.ts`); nothing here changes a set.
 *
 *  - `listStarterSetsForOrganization`: every active set, without its items,
 *    with how many it has and whether it is `suggested` (its niche is the
 *    organization's, trimmed and ignoring case); the suggested first, then
 *    by name. No page: the list of sets is small.
 *  - `applyStarterSet`: copies the items of an active set into the
 *    organization's FAQ as drafts of origin `preset`, in their position
 *    order, through the same core as an import (`createDraftItems`,
 *    `draft-batch.ts`): a question the organization already has live, or
 *    one repeated, is skipped; the ceiling refuses the whole application
 *    with `FAQ_ITEM_LIMIT`. The set is read inside that transaction, with
 *    its row kept from changing until the end, so its revision and its
 *    items are of one moment. An unknown or inactive set is the same 404.
 *    Sets are the platform's: any active set applies to any organization.
 *    Applying twice creates nothing the second time. What an organization
 *    received is a copy: changing the set later changes none of it.
 *  - The audit event (`faq.starter_set_applied`, entity `faq_starter_set`,
 *    the set's id) is written only when something was created, with the
 *    set's id and revision, the counts and the items created, by the
 *    caller, with the reason of a staff member.
 *
 * Both ask for `manage_starter` (`FAQ_MINIMUM`). No text of a set or of the
 * organization goes into an error.
 */

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { createDraftItems, type FaqDraftCandidate } from "./draft-batch.js";
import { normalizeQuestion, requireFaqMinimum, type FaqCaller } from "./policy.js";
import { isFaqId } from "./repository.js";
import { suggestStarterSets } from "./starter-sets-policy.js";
import {
  getStarterSet,
  listActiveStarterSets,
  listStarterSetItems,
} from "./starter-sets.repository.js";

/** One set of the list an organization sees. */
export interface FaqStarterSetEntry {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  item_count: number;
  suggested: boolean;
}

/** What became of one item of the set. */
export interface FaqStarterSetApplyLine {
  position: number;
  outcome: "created" | "skipped_duplicate";
  item_id: string | null;
}

export interface FaqStarterSetApplyOutcome {
  created: number;
  skipped: number;
  lines: FaqStarterSetApplyLine[];
}

function starterSetNotFound(setId: string) {
  return errors.notFound("Starter set", setId);
}

/** The active sets, the ones of the organization's niche first; see the header. */
export async function listStarterSetsForOrganization(
  organizationId: string,
  caller: FaqCaller,
): Promise<FaqStarterSetEntry[]> {
  requireFaqMinimum(caller, "manage_starter");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  const rows = await listActiveStarterSets(getDb(), organizationId);
  const niche = rows[0]?.organization_niche ?? null;
  return suggestStarterSets(
    niche,
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      niche: row.niche,
      language: row.language,
      description: row.description,
      item_count: Number(row.item_count),
    })),
  );
}

/** Copies an active set into the organization's FAQ as drafts; see the header. */
export async function applyStarterSet(
  organizationId: string,
  setId: string,
  caller: FaqCaller,
): Promise<FaqStarterSetApplyOutcome> {
  requireFaqMinimum(caller, "manage_starter");
  if (!isFaqId(setId)) throw starterSetNotFound(setId);

  let revision = 0;
  let positions: number[] = [];
  const done = await createDraftItems(organizationId, caller, {
    source: "preset",
    async load(tx): Promise<FaqDraftCandidate[]> {
      const set = await getStarterSet(tx, setId, { forShare: true });
      if (!set || !set.active) throw starterSetNotFound(setId);
      revision = Number(set.revision);
      const items = await listStarterSetItems(tx, setId);
      positions = items.map((item) => Number(item.position));
      return items.map((item) => ({
        questionKey: normalizeQuestion(item.question),
        input: {
          question: item.question,
          answer: item.answer,
          category: item.category,
          keywords: [...item.keywords],
          sensitive: item.sensitive,
        },
      }));
    },
    event: (batch) => ({
      entityType: "faq_starter_set",
      entityId: setId,
      action: "faq.starter_set_applied",
      after: {
        set_id: setId,
        revision,
        created: batch.created,
        skipped: batch.skipped,
        item_ids: batch.itemIds,
      },
    }),
  });

  return {
    created: done.created,
    skipped: done.skipped,
    lines: done.outcomes.map((o, index) => ({
      position: positions[index]!,
      outcome: o.outcome,
      item_id: o.itemId,
    })),
  };
}
