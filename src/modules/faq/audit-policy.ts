/**
 * The rules of the auditor of an organization's FAQ that need no database
 * (harness contract 1.6.0). Pure functions; `audit-runs.ts`,
 * `audit-actions.ts` and `service.ts` apply them.
 *
 * The auditor looks for problems between the items of an organization: two
 * or more items that contradict each other, that repeat each other, or that
 * can be mistaken for each other. A report (`ai.audit`) asks the harness to
 * compare the items that are alike; what it answers are findings, each about
 * some items at the version that was read.
 *
 * Decided here:
 *
 *  - which text of an item a report is about (`auditedVersion`): its
 *    published version; for an item with nothing published, its version in
 *    review; nothing for any other item;
 *  - what a report is asked with, and when there is nothing to ask
 *    (`planAuditReport`);
 *  - the identity of a finding (`auditItemsKey`, `auditFindingIdentity`): its
 *    type and the set of its pairs of item and version, whatever their order;
 *  - when a finding is about a text that is no longer current
 *    (`auditFindingStale`);
 *  - what becomes of each finding of a result (`sortAuditFindings`): it is
 *    stale, it is already known, or it is written;
 *  - what the two actions that turn the fix of a finding into a change in
 *    review take and refuse (`auditFixTaken`, `planAuditFix`), and which
 *    items the publication of a merge archives (`auditMergeArchiveIds`);
 *  - who writes a message of the conversation with the auditor
 *    (`FaqAuditMessageRole`), and what becomes of the finding an answer
 *    proposes (`FaqAuditProposalOutcome`).
 *
 * The explanation of a finding and the text of its fix are the
 * organization's content: nothing here hands one to a log line or an error.
 */

import {
  KNOWLEDGE_AUDIT_CHAT_ROLES,
  KNOWLEDGE_AUDIT_FINDING_TYPES,
  KNOWLEDGE_AUDIT_FIX_KINDS,
  KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN,
  KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
  KNOWLEDGE_AUDIT_SEVERITIES,
  type AiAuditFinding,
  type AiAuditFix,
  type AiAuditInReviewItem,
  type AiAuditItemRef,
  type AiAuditPayload,
} from "@/integration/knowledge-messages.schema.js";

import { faqAiLocale } from "./policy.js";

/** What a finding says of its items: they contradict, repeat, or can be mistaken for each other. */
export type FaqAuditFindingType = (typeof KNOWLEDGE_AUDIT_FINDING_TYPES)[number];
export const FAQ_AUDIT_FINDING_TYPES: readonly FaqAuditFindingType[] = [
  ...KNOWLEDGE_AUDIT_FINDING_TYPES,
];

/** How much a finding matters, the most severe first. */
export type FaqAuditSeverity = (typeof KNOWLEDGE_AUDIT_SEVERITIES)[number];
export const FAQ_AUDIT_SEVERITIES: readonly FaqAuditSeverity[] = [...KNOWLEDGE_AUDIT_SEVERITIES];

/** What a finding proposes: the new text of one item, or one text for several items. */
export type FaqAuditFixKind = (typeof KNOWLEDGE_AUDIT_FIX_KINDS)[number];
export const FAQ_AUDIT_FIX_KINDS: readonly FaqAuditFixKind[] = [...KNOWLEDGE_AUDIT_FIX_KINDS];

/**
 * Where a finding stands: nobody acted on it and its texts are current
 * (`open`), a person set it aside (`ignored`), its fix was applied
 * (`applied`), or one of the texts it was about is no longer current
 * (`outdated`).
 */
export type FaqAuditFindingState = "open" | "ignored" | "applied" | "outdated";
export const FAQ_AUDIT_FINDING_STATES: readonly FaqAuditFindingState[] = [
  "open",
  "ignored",
  "applied",
  "outdated",
];

/** Where a finding came from: a report, or the conversation with the auditor. */
export type FaqAuditFindingOrigin = "report" | "chat";
export const FAQ_AUDIT_FINDING_ORIGINS: readonly FaqAuditFindingOrigin[] = ["report", "chat"];

/** Who wrote a message of the conversation with the auditor: a person, or the auditor. */
export type FaqAuditMessageRole = (typeof KNOWLEDGE_AUDIT_CHAT_ROLES)[number];
export const FAQ_AUDIT_MESSAGE_ROLES: readonly FaqAuditMessageRole[] = [
  ...KNOWLEDGE_AUDIT_CHAT_ROLES,
];

/**
 * What became of the finding an answer of the auditor proposed: it was
 * written (`written`); the organization already has it open, and the answer
 * points at that one (`known`); one of its items is not at the version it
 * names any more (`stale`); or it names an id that is not an item of the
 * organization (`unknown_item`). The last two are dropped, and the answer
 * stays.
 */
export type FaqAuditProposalOutcome = "written" | "known" | "stale" | "unknown_item";
export const FAQ_AUDIT_PROPOSAL_OUTCOMES: readonly FaqAuditProposalOutcome[] = [
  "written",
  "known",
  "stale",
  "unknown_item",
];

/** Why a report is not asked for: there is nothing to compare, or more than one request carries. */
export type FaqAuditReportRefusal = "nothing_to_compare" | "too_many_items";

// ----- Which text of an item a report is about -----

/**
 * What the rule needs to know of an item: whether it is archived, its
 * published version and its pending one. What the module reads of an item
 * (`FaqItemState`, `policy.ts`) has all three.
 */
export interface FaqAuditedItem {
  archived: boolean;
  published: { id: string } | null;
  pending: { id: string; state: "draft" | "in_review" } | null;
}

/** The version of an item a report reads, and which of the two it is. */
export interface FaqAuditedVersion {
  id: string;
  /** The published version, or the version in review of an item with nothing published. */
  state: "published" | "in_review";
}

/**
 * The text of an item a report is about, its *audited version*, or null
 * when the item is not audited.
 *
 * | Archived | Published | Pending           | Audited version          |
 * |----------|-----------|-------------------|--------------------------|
 * | yes      | any       | any               | none                     |
 * | no       | yes       | any               | the published version    |
 * | no       | no        | in review         | the version in review    |
 * | no       | no        | draft, or none    | none                     |
 *
 * A pending change of a published item is never audited: what the AI
 * answers from is the published version, until the change is published.
 */
export function auditedVersion(item: FaqAuditedItem): FaqAuditedVersion | null {
  if (item.archived) return null;
  if (item.published !== null) return { id: item.published.id, state: "published" };
  if (item.pending?.state === "in_review") return { id: item.pending.id, state: "in_review" };
  return null;
}

// ----- What a report is asked with -----

/** What a report is asked with, or why it is not asked for. */
export type FaqAuditReportPlan =
  | { ready: false; reason: "nothing_to_compare" }
  | { ready: false; reason: "too_many_items"; limit: number }
  | {
      ready: true;
      /** Carries the text of the items in review: for the job, and nothing else. */
      payload: AiAuditPayload;
      publishedCount: number;
      inReviewCount: number;
      /** The items in review that did not fit in the request. */
      inReviewLeftOut: number;
    };

/**
 * What a report is asked with: every published item at its published
 * version, and the items in review with their text, in the order given (the
 * ones submitted last first), at most as many as one request carries
 * (`KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS`). The ones that did not fit are
 * counted (`inReviewTotal` says how many there are in all).
 *
 * A report never leaves published items out without saying so, and nothing
 * says it: with more of them than one request carries
 * (`KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS`) there is no report. With fewer than
 * `KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN` items in all there is nothing to compare.
 */
export function planAuditReport(v: {
  locale: string | null;
  published: readonly AiAuditItemRef[];
  inReview: readonly AiAuditInReviewItem[];
  /** How many items in review the organization has; at least the ones given. */
  inReviewTotal: number;
}): FaqAuditReportPlan {
  if (v.published.length > KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS) {
    return { ready: false, reason: "too_many_items", limit: KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS };
  }
  const inReview = v.inReview.slice(0, KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS);
  if (v.published.length + inReview.length < KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN) {
    return { ready: false, reason: "nothing_to_compare" };
  }
  return {
    ready: true,
    payload: {
      locale: faqAiLocale(v.locale),
      published: v.published.map((entry) => ({
        item_id: entry.item_id,
        version_id: entry.version_id,
      })),
      in_review: inReview.map((entry) => ({
        item_id: entry.item_id,
        version_id: entry.version_id,
        question: entry.question,
        answer: entry.answer,
        keywords: [...entry.keywords],
        category: entry.category,
        sensitive: entry.sensitive,
      })),
    },
    publishedCount: v.published.length,
    inReviewCount: inReview.length,
    inReviewLeftOut: Math.max(v.inReviewTotal, v.inReview.length) - inReview.length,
  };
}

// ----- The identity of a finding -----

/**
 * The set of the pairs of item and version of a finding, as text: each pair
 * as `item:version`, lower-cased, the pairs in the order of their text and
 * joined by a comma. Two findings about the same versions of the same items
 * have the same key, whatever the order their items came in.
 */
export function auditItemsKey(items: readonly AiAuditItemRef[]): string {
  return items
    .map((entry) => `${entry.item_id.toLowerCase()}:${entry.version_id.toLowerCase()}`)
    .sort()
    .join(",");
}

/**
 * The identity of a finding: its type and the set of its pairs of item and
 * version. Its severity, its explanation and its fix are not part of it: the
 * same problem found again is the same finding, however it is worded.
 */
export function auditFindingIdentity(type: FaqAuditFindingType, itemsKey: string): string {
  return `${type}|${itemsKey}`;
}

/**
 * Whether a finding is about a text that is no longer current: for one of
 * its items, the version it names is not that item's audited version now.
 * `audited` holds the audited version of each item, by the item's id in
 * lower case, and null (or nothing) for an item that is not audited.
 */
export function auditFindingStale(
  items: readonly AiAuditItemRef[],
  audited: ReadonlyMap<string, string | null>,
): boolean {
  return items.some((entry) => {
    const current = audited.get(entry.item_id.toLowerCase()) ?? null;
    return current === null || current.toLowerCase() !== entry.version_id.toLowerCase();
  });
}

// ----- What becomes of the findings of a result -----

/** The fix of a finding as its row stores it. */
export interface FaqAuditFixWrite {
  kind: FaqAuditFixKind;
  /** The item that takes the text: the one rewritten, or the one that stays. */
  itemId: string;
  /** The items a merge archives; null for a rewrite. */
  archiveItemIds: string[] | null;
  question: string;
  answer: string;
}

/** A finding to write, as its row stores it. `explanation` and the fix are content. */
export interface FaqAuditFindingWrite {
  type: FaqAuditFindingType;
  severity: FaqAuditSeverity;
  explanation: string;
  /** The items in the order they came and, at the same position, the version of each. */
  itemIds: string[];
  versionIds: string[];
  itemsKey: string;
  fix: FaqAuditFixWrite | null;
}

/**
 * The fix of a finding as its row stores it: the item that takes the text is
 * the `item_id` of a rewrite or the `keep_item_id` of a merge, and only a
 * merge has items to archive.
 */
export function auditFixWrite(fix: AiAuditFix | null): FaqAuditFixWrite | null {
  if (fix === null) return null;
  if (fix.kind === "rewrite") {
    return {
      kind: "rewrite",
      itemId: fix.item_id,
      archiveItemIds: null,
      question: fix.question,
      answer: fix.answer,
    };
  }
  return {
    kind: "merge",
    itemId: fix.keep_item_id,
    archiveItemIds: [...fix.archive_item_ids],
    question: fix.question,
    answer: fix.answer,
  };
}

/** What became of the findings of a result. */
export interface FaqAuditFindingsSorted {
  /** The findings to write, in the order they came. */
  written: FaqAuditFindingWrite[];
  /** The ones the organization already has, open or ignored, and the ones that came twice. */
  known: number;
  /** The ones about a version that is no longer the audited one. */
  stale: number;
}

/**
 * What becomes of each finding of a result, in the order they came:
 *
 *  1. *stale*, when one of its items is no longer at the version it names
 *     (`auditFindingStale`): it is counted, not written;
 *  2. *known*, when its identity is in `known` (the identities of the
 *     organization's findings that are open or ignored) or is that of a
 *     finding that came before it in the same result: counted, not written.
 *     This is what keeps a new report from bringing back what a person
 *     ignored;
 *  3. otherwise it is written.
 */
export function sortAuditFindings(
  findings: readonly AiAuditFinding[],
  v: {
    /** The audited version of each item the findings name, by the item's id in lower case. */
    audited: ReadonlyMap<string, string | null>;
    /** The identities (`auditFindingIdentity`) of the findings the organization already has. */
    known: ReadonlySet<string>;
  },
): FaqAuditFindingsSorted {
  const seen = new Set(v.known);
  const sorted: FaqAuditFindingsSorted = { written: [], known: 0, stale: 0 };
  for (const finding of findings) {
    if (auditFindingStale(finding.items, v.audited)) {
      sorted.stale += 1;
      continue;
    }
    const itemsKey = auditItemsKey(finding.items);
    const identity = auditFindingIdentity(finding.type, itemsKey);
    if (seen.has(identity)) {
      sorted.known += 1;
      continue;
    }
    seen.add(identity);
    sorted.written.push({
      type: finding.type,
      severity: finding.severity,
      explanation: finding.explanation,
      itemIds: finding.items.map((entry) => entry.item_id),
      versionIds: finding.items.map((entry) => entry.version_id),
      itemsKey,
      fix: auditFixWrite(finding.fix),
    });
  }
  return sorted;
}

/** The ids of the items the findings name, each once, in lower case and in order. */
export function auditFindingItemIds(findings: readonly AiAuditFinding[]): string[] {
  const ids = new Set<string>();
  for (const finding of findings) {
    for (const entry of finding.items) ids.add(entry.item_id.toLowerCase());
  }
  return [...ids].sort();
}

// ----- Turning the fix of a finding into a change in review -----

/**
 * The two actions a person takes on the fix of a finding. Each creates a
 * pending change of an item, already in review: `apply` takes a rewrite (the
 * new text of one item), `merge` takes a merge (one text for the item that
 * stays, and the items that are archived when that change is published).
 */
export type FaqAuditFixAction = "apply" | "merge";
export const FAQ_AUDIT_FIX_ACTIONS: readonly FaqAuditFixAction[] = ["apply", "merge"];

/** The kind of fix an action takes. */
export function auditFixActionKind(action: FaqAuditFixAction): FaqAuditFixKind {
  return action === "merge" ? "merge" : "rewrite";
}

/**
 * Why an action on a finding is refused: the finding is not open any more,
 * it has no fix the action takes, or an item has a pending change a person
 * resolves first.
 */
export type FaqAuditFixRefusal =
  | { reason: "finding_not_open"; state: FaqAuditFindingState }
  | { reason: "fix_unavailable" }
  | { reason: "pending_change"; itemId: string };

/** What the rules need to know of a finding: what its row stores has all of it. */
export interface FaqAuditFixFinding {
  state: FaqAuditFindingState;
  /** The items in the order they came and, at the same position, the version of each. */
  item_ids: readonly string[];
  version_ids: readonly string[];
  fix: {
    kind: FaqAuditFixKind;
    /** The item that takes the text: the one rewritten, or the one that stays. */
    item_id: string;
    /** The items a merge archives; empty for a rewrite. */
    archive_item_ids: readonly string[];
    question: string;
    answer: string;
  } | null;
}

/** The fix an action takes from a finding. `question` and `answer` are content. */
export interface FaqAuditFixTaken {
  /** The item that takes the text: the one rewritten, or the one that stays. */
  itemId: string;
  /** The items a merge archives, each once, in the order of their ids; empty for a rewrite. */
  archiveItemIds: string[];
  question: string;
  answer: string;
}

/** The ids each once, in lower case and in their order: the order several items are locked in. */
function orderedIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

/**
 * The fix an action takes from a finding, or null when the finding has none
 * for it: it has no fix, or its fix is of the other kind. The text is
 * trimmed, as every text of an item is, and a fix with a blank question or a
 * blank answer is none. Neither is a merge that archives nothing or that
 * archives the item that stays, nor a rewrite that names items to archive:
 * the harness sends no such fix, and the backend does not take one.
 */
export function auditFixTaken(
  action: FaqAuditFixAction,
  finding: Pick<FaqAuditFixFinding, "fix">,
): FaqAuditFixTaken | null {
  const { fix } = finding;
  if (fix === null || fix.kind !== auditFixActionKind(action)) return null;
  const question = fix.question.trim();
  const answer = fix.answer.trim();
  if (question.length === 0 || answer.length === 0) return null;
  const itemId = fix.item_id.toLowerCase();
  const archiveItemIds = orderedIds(fix.archive_item_ids);
  if (action === "merge") {
    if (archiveItemIds.length === 0 || archiveItemIds.includes(itemId)) return null;
  } else if (archiveItemIds.length > 0) {
    return null;
  }
  return { itemId, archiveItemIds, question, answer };
}

/**
 * The items an action locks before it decides anything, in the order of
 * their ids: the item that takes the text and, for a merge, the items to
 * archive. None when the finding has no fix the action takes. The state of
 * the finding is not looked at: that is decided under the locks.
 */
export function auditFixItemIds(
  action: FaqAuditFixAction,
  finding: Pick<FaqAuditFixFinding, "fix">,
): string[] {
  const taken = auditFixTaken(action, finding);
  return taken === null ? [] : orderedIds([taken.itemId, ...taken.archiveItemIds]);
}

/**
 * An item of a fix as it stands under the locks: what says which text of it
 * a report is about, and whether that text is marked sensitive (null when
 * the item has no audited version).
 */
export interface FaqAuditFixItem extends FaqAuditedItem {
  sensitive: boolean | null;
}

/**
 * Why the tables do not agree with a finding that is still open: an item of
 * its fix is not the organization's (`item_not_found`), the finding names no
 * version of it (`item_not_named`), or the item is not at the version the
 * finding names (`not_at_version`). Every transition of an item marks such a
 * finding outdated, so none of the three is a refusal: it is a server fault.
 */
export type FaqAuditFixFault = "item_not_found" | "item_not_named" | "not_at_version";

/** What an action on a finding comes to. */
export type FaqAuditFixPlan =
  | { outcome: "refused"; refusal: FaqAuditFixRefusal }
  | { outcome: "fault"; fault: FaqAuditFixFault; itemId: string }
  | {
      outcome: "ready";
      fix: FaqAuditFixTaken;
      /** The published version of the item that takes the text: what the change is made from. */
      publishedVersionId: string;
    };

/** The version of an item a finding names, in lower case, or null when it names none. */
function namedVersion(finding: FaqAuditFixFinding, itemId: string): string | null {
  const at = finding.item_ids.findIndex((id) => id.toLowerCase() === itemId);
  return at === -1 ? null : (finding.version_ids[at]?.toLowerCase() ?? null);
}

/**
 * What an action on a finding comes to, with the finding and the items of
 * its fix as they stand under the locks (`items`, by the item's id in lower
 * case; an item that is not the organization's is not there).
 *
 * The refusals, in this order:
 *
 *  1. the finding is not open (`finding_not_open`, with its state);
 *  2. it has no fix the action takes (`fix_unavailable`, `auditFixTaken`);
 *  3. the item that takes the text has a pending version, draft or in review
 *     (`pending_change`, with the item);
 *  4. a merge only: an item to archive that has a published version also has
 *     a pending one (`pending_change`, with the first such item in the order
 *     of the ids). An item to archive that was never published and is in
 *     review is fine: the finding read it at that version;
 *  5. a merge only: the item that stays and the items to archive are not all
 *     sensitive or all not sensitive (`fix_unavailable`). One text for them
 *     would publish what is held back, or hold back what is published.
 *
 * Then the fault, which is no refusal: the item that takes the text must be
 * published at the version the finding names, and each item to archive must
 * be at the version the finding names (its audited version: the published
 * one, or the one in review of an item never published).
 */
export function planAuditFix(
  action: FaqAuditFixAction,
  finding: FaqAuditFixFinding,
  items: ReadonlyMap<string, FaqAuditFixItem>,
): FaqAuditFixPlan {
  if (finding.state !== "open") {
    return { outcome: "refused", refusal: { reason: "finding_not_open", state: finding.state } };
  }
  const fix = auditFixTaken(action, finding);
  if (fix === null) return { outcome: "refused", refusal: { reason: "fix_unavailable" } };

  const pendingChange = (itemId: string): FaqAuditFixPlan => ({
    outcome: "refused",
    refusal: { reason: "pending_change", itemId },
  });
  const stays = items.get(fix.itemId);
  if (stays !== undefined && stays.pending !== null) return pendingChange(fix.itemId);
  for (const itemId of fix.archiveItemIds) {
    const item = items.get(itemId);
    if (item !== undefined && item.published !== null && item.pending !== null) {
      return pendingChange(itemId);
    }
  }

  const everyId = [fix.itemId, ...fix.archiveItemIds];
  const marks = new Set<boolean>();
  for (const itemId of everyId) {
    const sensitive = items.get(itemId)?.sensitive ?? null;
    if (sensitive !== null) marks.add(sensitive);
  }
  if (marks.size > 1) return { outcome: "refused", refusal: { reason: "fix_unavailable" } };

  for (const itemId of everyId) {
    const item = items.get(itemId);
    if (item === undefined) return { outcome: "fault", fault: "item_not_found", itemId };
    const named = namedVersion(finding, itemId);
    if (named === null) return { outcome: "fault", fault: "item_not_named", itemId };
    const audited = auditedVersion(item);
    const fits =
      audited !== null &&
      audited.id.toLowerCase() === named &&
      // The item that takes the text is changed from what it has published.
      (itemId !== fix.itemId || audited.state === "published");
    if (!fits) return { outcome: "fault", fault: "not_at_version", itemId };
  }
  const publishedVersionId = items.get(fix.itemId)?.published?.id;
  if (publishedVersionId === undefined) {
    return { outcome: "fault", fault: "not_at_version", itemId: fix.itemId };
  }
  return { outcome: "ready", fix, publishedVersionId };
}

// ----- Publishing a merge -----

/**
 * The items the publication of a version archives: the ones the version of a
 * merge records, each once, in lower case and in the order of their ids (the
 * order every statement that locks several items uses), never the item that
 * is published itself. A version that is not a merge archives nothing.
 */
export function auditMergeArchiveIds(
  recorded: readonly string[] | null | undefined,
  publishedItemId: string,
): string[] {
  if (recorded === null || recorded === undefined) return [];
  const itself = publishedItemId.toLowerCase();
  return orderedIds(recorded).filter((id) => id !== itself);
}
