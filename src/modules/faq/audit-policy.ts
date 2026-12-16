/**
 * The rules of the auditor of an organization's FAQ that need no database
 * (harness contract 1.6.0). Pure functions; `audit-runs.ts` applies them.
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
 *    stale, it is already known, or it is written.
 *
 * The explanation of a finding and the text of its fix are the
 * organization's content: nothing here hands one to a log line or an error.
 */

import {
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
