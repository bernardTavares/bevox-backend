/**
 * The rules of a starter set of the FAQ, without the database.
 *
 * A starter set is a list of ready questions and answers for a kind of
 * business, kept by Bevox's staff, that an organization can copy into its
 * FAQ. It belongs to the platform, not to an organization.
 *
 *  - `readStarterSetItems`: the items of a set, in the order given. A set
 *    has at most `FAQ_IMPORT_MAX_ITEMS` items, and none is required. Each
 *    item is judged by the rules of one line of an import (one creation's
 *    body, `faqItemCreateSchema`: only the question is required, the same
 *    limits, keywords as a list). The whole request is refused
 *    (`INVALID_INPUT`) for too many items, for any item that fails (with the
 *    position, the field and the rule of each), and for a question repeated
 *    inside the set (the same normalized question), with the positions of
 *    each repeated question. No refusal carries a text of an item.
 *  - `starterSetSnapshot`: what the change log keeps of a set, its fields
 *    and its items.
 *  - `starterSetChanges`: which fields a patch changes, compared with the
 *    set as it is: nothing changed means nothing is written.
 *  - `suggestStarterSets`: the active sets as an organization sees them,
 *    the ones of its niche first; a niche still to be defined
 *    (`NICHE_TO_BE_DEFINED`) counts as none.
 */
import type { z } from "zod";

import { NICHE_TO_BE_DEFINED } from "@/modules/organizations/policy.js";
import { errors } from "@/shared/errors.js";

import { normalizeQuestion } from "./policy.js";
import { faqItemCreateSchema } from "./schemas.js";

export const FAQ_STARTER_SET_NAME_MAX = 120;
export const FAQ_STARTER_SET_NICHE_MAX = 120;
export const FAQ_STARTER_SET_DESCRIPTION_MAX = 1000;

/** One item of a set, as it is stored. */
export interface FaqStarterSetItemFields {
  position: number;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

/** One item read for storing, with its normalized question. */
export interface FaqStarterSetItemInput extends FaqStarterSetItemFields {
  questionKey: string;
}

/** The fields of a set staff can change. */
export interface FaqStarterSetFields {
  name: string;
  niche: string;
  language: string;
  description: string;
  active: boolean;
}

/** The first issue as "field: rule"; an issue of the whole entry is named `item`. */
function describeIssue(issue: z.ZodError["issues"][number] | undefined): string {
  if (!issue) return "item: invalid";
  const field = issue.path.length > 0 ? issue.path.map(String).join(".") : "item";
  return `${field}: ${issue.message}`;
}

/**
 * Pure: the items of a set, each judged, with its position (1, 2, 3...) and
 * its normalized question; or the refusal of the whole request.
 */
export function readStarterSetItems(
  items: readonly unknown[],
  maxItems: number,
): FaqStarterSetItemInput[] {
  if (items.length > maxItems) {
    throw errors.invalidInput(`The set has ${items.length} items; the limit is ${maxItems}`, {
      field: "items",
      limit: maxItems,
      items: items.length,
    });
  }

  const read: FaqStarterSetItemInput[] = [];
  const rejected: Array<{ position: number; error: string }> = [];
  items.forEach((entry, index) => {
    const position = index + 1;
    const parsed = faqItemCreateSchema.safeParse(entry);
    if (!parsed.success) {
      rejected.push({ position, error: describeIssue(parsed.error.issues[0]) });
      return;
    }
    const v = parsed.data;
    read.push({
      position,
      question: v.question,
      questionKey: normalizeQuestion(v.question),
      answer: v.answer ?? null,
      category: v.category ?? null,
      keywords: v.keywords ?? [],
      sensitive: v.sensitive ?? false,
    });
  });
  if (rejected.length > 0) {
    throw errors.invalidInput(`${rejected.length} item(s) of the set are invalid`, {
      field: "items",
      rejected,
    });
  }

  const positionsByKey = new Map<string, number[]>();
  for (const item of read) {
    const positions = positionsByKey.get(item.questionKey) ?? [];
    positions.push(item.position);
    positionsByKey.set(item.questionKey, positions);
  }
  const repeated = [...positionsByKey.values()].filter((positions) => positions.length > 1);
  if (repeated.length > 0) {
    throw errors.invalidInput("A question is repeated in the set", {
      field: "items",
      repeated_positions: repeated,
    });
  }
  return read;
}

/** The items as the log and the comparison see them: no normalized key. */
function itemFieldsOf(item: FaqStarterSetItemFields): FaqStarterSetItemFields {
  return {
    position: item.position,
    question: item.question,
    answer: item.answer,
    category: item.category,
    keywords: [...item.keywords],
    sensitive: item.sensitive,
  };
}

/** What the change log keeps of a set: its revision, its fields and its items, in order. */
export function starterSetSnapshot(
  revision: number,
  fields: FaqStarterSetFields,
  items: readonly FaqStarterSetItemFields[],
): FaqStarterSetFields & { revision: number; items: FaqStarterSetItemFields[] } {
  return {
    revision,
    name: fields.name,
    niche: fields.niche,
    language: fields.language,
    description: fields.description,
    active: fields.active,
    items: items.map(itemFieldsOf),
  };
}

function sameItem(a: FaqStarterSetItemFields, b: FaqStarterSetItemFields): boolean {
  return (
    a.position === b.position &&
    a.question === b.question &&
    a.answer === b.answer &&
    a.category === b.category &&
    a.sensitive === b.sensitive &&
    a.keywords.length === b.keywords.length &&
    a.keywords.every((keyword, i) => keyword === b.keywords[i])
  );
}

/** Whether two lists of items are the same, item by item, in order. */
export function sameStarterSetItems(
  a: readonly FaqStarterSetItemFields[],
  b: readonly FaqStarterSetItemFields[],
): boolean {
  return a.length === b.length && a.every((item, i) => sameItem(item, b[i]!));
}

/**
 * Which fields of a set a patch changes, and whether its items change. A
 * field left out, or given with the value the set has, is not a change.
 */
export function starterSetChanges(
  current: { fields: FaqStarterSetFields; items: readonly FaqStarterSetItemFields[] },
  patch: Partial<FaqStarterSetFields> & { items?: readonly FaqStarterSetItemFields[] },
): { fields: Array<keyof FaqStarterSetFields>; items: boolean } {
  const fields = (["name", "niche", "language", "description", "active"] as const).filter(
    (field) => patch[field] !== undefined && patch[field] !== current.fields[field],
  );
  const items = patch.items !== undefined && !sameStarterSetItems(current.items, patch.items);
  return { fields, items };
}

/** A niche as two niches are compared: trimmed, ignoring case. */
export function nicheKey(niche: string | null): string {
  return (niche ?? "").trim().toLowerCase();
}

/**
 * Pure: the sets as an organization sees them. Each is `suggested` when its
 * niche is the organization's (trimmed, ignoring case; an organization with
 * no niche, or with the reserved one of a niche still to be defined, has no
 * suggestion); the suggested come first, and each group
 * keeps the order it came in (by name).
 */
export function suggestStarterSets<T extends { niche: string }>(
  organizationNiche: string | null,
  sets: readonly T[],
): Array<T & { suggested: boolean }> {
  const own = nicheKey(organizationNiche);
  const defined = own !== "" && own !== NICHE_TO_BE_DEFINED;
  const marked = sets.map((set) => ({
    ...set,
    suggested: defined && nicheKey(set.niche) === own,
  }));
  return [...marked.filter((s) => s.suggested), ...marked.filter((s) => !s.suggested)];
}
