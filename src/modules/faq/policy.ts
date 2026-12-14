/**
 * The rules of an organization's FAQ that need no database: the status the
 * screen shows for an item, its head version, the normalized question, the
 * lowest organization role for each thing the module does, and what each
 * action does to an item, or the refusal. Pure functions; `service.ts`
 * applies them inside one transaction per write.
 *
 * An item has versions. The AI only uses the `published` one. Editing a
 * published item creates a pending version (`draft`, then `in_review`); the
 * published version stays in force until the change is published.
 *
 * The head of an item is its pending version; without one, its published
 * version; without one, its latest version: what a save edits.
 *
 * Every item has a revision that goes up by one on every write to it. Every
 * write to an existing item carries the revision the caller read
 * (`base_revision`); any other is a version conflict, checked before
 * anything else. A draft edited in place keeps its version id, so the
 * revision, not the version id, is what tells two writers apart.
 */

import {
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_VALIDATE_VERDICTS,
  type KnowledgeResultErrorCode,
} from "@/integration/knowledge-messages.schema.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

export type FaqVersionState = "draft" | "in_review" | "published" | "superseded" | "discarded";
export type FaqItemStatus = "draft" | "in_review" | "published" | "archived";
export type FaqSource = "form" | "import" | "usage" | "preset";
export type FaqAction =
  | "save"
  | "submit"
  | "return_to_draft"
  | "discard_change"
  | "publish"
  | "archive"
  | "unarchive";

export const FAQ_VERSION_STATES: readonly FaqVersionState[] = [
  "draft",
  "in_review",
  "published",
  "superseded",
  "discarded",
];
export const FAQ_ITEM_STATUSES: readonly FaqItemStatus[] = [
  "draft",
  "in_review",
  "published",
  "archived",
];
export const FAQ_SOURCES: readonly FaqSource[] = ["form", "import", "usage", "preset"];
export const FAQ_ACTIONS: readonly FaqAction[] = [
  "save",
  "submit",
  "return_to_draft",
  "discard_change",
  "publish",
  "archive",
  "unarchive",
];

/**
 * Where an item stands in the search copy the harness keeps of the published
 * items: nothing there (`not_indexed`), a request sent and not answered yet
 * (`pending`), the copy holds a version (`indexed`), or the last request
 * failed (`failed`). `index-sync.ts` moves an item between them.
 */
export type FaqIndexState = "not_indexed" | "pending" | "indexed" | "failed";
export const FAQ_INDEX_STATES: readonly FaqIndexState[] = [
  "not_indexed",
  "pending",
  "indexed",
  "failed",
];

/**
 * Why the last request about an item failed: one of the harness's codes, or
 * one of the backend's own, `timeout` (no result after every attempt) and
 * `superseded` (the copy holds a newer revision of the item).
 */
export type FaqIndexError =
  | "invalid_payload"
  | "embedding_failed"
  | "store_failed"
  | "internal"
  | "timeout"
  | "superseded";
export const FAQ_INDEX_ERRORS: readonly FaqIndexError[] = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
  "timeout",
  "superseded",
];

/**
 * A request that calls a language model on the harness (`ai-requests.ts`):
 * suggesting an answer for a question, or validating a version against the
 * published items. The table (`faq_ai_requests.kind`) also takes `triage`,
 * which this module does not ask for yet. On the queue the kind is `ai.`
 * and this name.
 */
export type FaqAiKind = "suggest_answer" | "validate";
export const FAQ_AI_KINDS: readonly FaqAiKind[] = ["suggest_answer", "validate"];

/**
 * Where such a request stands: on the queue, done with its result, or failed
 * with a code. There is no state for "running": the harness does not say
 * when it starts.
 */
export type FaqAiState = "queued" | "done" | "failed";
export const FAQ_AI_STATES: readonly FaqAiState[] = ["queued", "done", "failed"];

/**
 * Why such a request failed: one of the harness's codes, or one of the
 * backend's own, `timeout` (no result by the deadline) and `not_queued` (the
 * request never reached the queue).
 */
export type FaqAiErrorCode = KnowledgeResultErrorCode | "timeout" | "not_queued";
export const FAQ_AI_ERRORS: readonly FaqAiErrorCode[] = [
  ...KNOWLEDGE_RESULT_ERROR_CODES,
  "timeout",
  "not_queued",
];

/** What the last validation of a version concluded: nothing to point out, or findings. */
export type FaqValidationState = (typeof KNOWLEDGE_VALIDATE_VERDICTS)[number];
export const FAQ_VALIDATION_STATES: readonly FaqValidationState[] = [
  ...KNOWLEDGE_VALIDATE_VERDICTS,
];

/** Who is calling, whatever the way in. Built by the routes; the service only reads it. */
export interface FaqCaller {
  author: AuditAuthor;
  /** Whether the caller reaches this minimum. A partner key, and staff admin and support, reach every one. */
  atLeast(minimum: "operator" | "admin"): boolean;
  /** Staff only: why. Recorded with the change. */
  reason: string | null;
}

/** The caller's reason, trimmed; null when there is none. */
export function faqCallerReason(caller: FaqCaller): string | null {
  const reason = typeof caller.reason === "string" ? caller.reason.trim() : "";
  return reason.length > 0 ? reason : null;
}

/** How an author is stored on an item or a version (`*_by_type`). */
export type FaqAuthorType = "user" | "partner" | "partner_person" | "staff" | "system";
export const FAQ_AUTHOR_TYPES: readonly FaqAuthorType[] = [
  "user",
  "partner",
  "partner_person",
  "staff",
  "system",
];

/**
 * The author as an item or a version stores it: the kind, and the id of the
 * user, the partner, the partner's person or the staff member. The command
 * line has no kind of its own here: it is stored as `system`, with no id.
 */
export function faqAuthorRef(author: AuditAuthor): { type: FaqAuthorType; id: string | null } {
  switch (author.kind) {
    case "user":
      return { type: "user", id: author.userId };
    case "partner":
      return { type: "partner", id: author.partnerId };
    case "partner_person":
      return { type: "partner_person", id: author.personId };
    case "staff":
      return { type: "staff", id: author.staffId };
    case "cli":
    case "system":
      return { type: "system", id: null };
  }
}

/** The lowest organization role for each thing the module does. */
export const FAQ_MINIMUM: Readonly<
  Record<"read" | "create" | "import" | "resync" | FaqAiKind | FaqAction, "operator" | "admin">
> = Object.freeze({
  read: "operator",
  create: "operator",
  import: "operator",
  save: "operator",
  submit: "operator",
  return_to_draft: "operator",
  discard_change: "operator",
  publish: "admin",
  archive: "admin",
  unarchive: "admin",
  // Sending an item to the search copy again: not a write to the item.
  resync: "admin",
  // Asking the AI for a suggested answer, or to validate what is being
  // edited: what whoever edits may ask.
  suggest_answer: "operator",
  validate: "operator",
});

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`.
 */
export function requireFaqMinimum(caller: FaqCaller, what: keyof typeof FAQ_MINIMUM): void {
  const minimum = FAQ_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

/** What the rules need to know about an item. */
export interface FaqItemState {
  itemId: string;
  archived: boolean;
  published: { id: string } | null;
  pending: { id: string; state: "draft" | "in_review"; answer: string | null } | null;
  /** The version with the highest number. */
  latest: { id: string };
  /** Goes up by one on every write to the item. */
  revision: number;
}

/**
 * The status the screen shows for an item.
 *
 * | Published | Pending           | Archived | status      | has_pending_change | pending_state |
 * |-----------|-------------------|----------|-------------|--------------------|---------------|
 * | no        | draft             | no       | draft       | false              | draft         |
 * | no        | in review         | no       | in_review   | false              | in_review     |
 * | yes       | none              | no       | published   | false              | null          |
 * | yes       | draft / in review | no       | published   | true               | its state     |
 * | any       | any               | yes      | archived    | false              | null          |
 *
 * An item that is not archived always has a published or a pending version;
 * one with neither (which no action leaves behind) reads as `draft`.
 */
export function itemStatus(item: FaqItemState): {
  status: FaqItemStatus;
  has_pending_change: boolean;
  pending_state: "draft" | "in_review" | null;
} {
  if (item.archived) return { status: "archived", has_pending_change: false, pending_state: null };
  const pendingState = item.pending?.state ?? null;
  if (item.published) {
    return {
      status: "published",
      has_pending_change: pendingState !== null,
      pending_state: pendingState,
    };
  }
  return {
    status: pendingState ?? "draft",
    has_pending_change: false,
    pending_state: pendingState,
  };
}

/** The pending version; without one, the published; without one, the latest. */
export function headVersionId(item: FaqItemState): string {
  return item.pending?.id ?? item.published?.id ?? item.latest.id;
}

/** Trimmed, inner whitespace collapsed to one space, lower-cased. */
export function normalizeQuestion(question: string): string {
  return question.trim().replace(/\s+/g, " ").toLowerCase();
}

export type FaqPlan =
  | { kind: "update_draft"; versionId: string }
  | { kind: "create_pending_from_published"; fromVersionId: string }
  | { kind: "set_pending_state"; versionId: string; to: "draft" | "in_review" }
  | { kind: "discard_pending"; versionId: string; archiveItem: boolean }
  | { kind: "publish"; versionId: string; supersede: string | null }
  | { kind: "archive"; supersede: string | null; discard: string | null }
  | { kind: "unarchive" };

/**
 * What `action` does to the item, or the refusal. Throws FAQ_VERSION_CONFLICT
 * when `baseRevision` is not the item's revision, FAQ_INVALID_STATE when the item's
 * state does not allow the action, FAQ_ANSWER_REQUIRED on a publish without
 * an answer.
 *
 * | Action          | Requires                                                 |
 * |-----------------|----------------------------------------------------------|
 * | save            | a pending draft, or no pending version and a published one |
 * | submit          | a pending draft                                          |
 * | return_to_draft | a pending version in review                              |
 * | discard_change  | a pending version                                        |
 * | publish         | a pending version with an answer                         |
 * | archive         | not archived                                             |
 * | unarchive       | archived                                                 |
 *
 * An archived item accepts only `unarchive`.
 */
export function planAction(item: FaqItemState, action: FaqAction, baseRevision: number): FaqPlan {
  if (baseRevision !== item.revision) throw errors.faqVersionConflict(item.itemId, item.revision);

  const refuse = () => errors.faqInvalidState(item.itemId, action, itemStatus(item).status);
  if (item.archived) {
    if (action === "unarchive") return { kind: "unarchive" };
    throw refuse();
  }

  const { pending, published } = item;
  switch (action) {
    case "save":
      if (pending?.state === "draft") return { kind: "update_draft", versionId: pending.id };
      if (pending === null && published !== null) {
        return { kind: "create_pending_from_published", fromVersionId: published.id };
      }
      throw refuse();

    case "submit":
      if (pending?.state === "draft") {
        return { kind: "set_pending_state", versionId: pending.id, to: "in_review" };
      }
      throw refuse();

    case "return_to_draft":
      if (pending?.state === "in_review") {
        return { kind: "set_pending_state", versionId: pending.id, to: "draft" };
      }
      throw refuse();

    case "discard_change":
      if (pending !== null) {
        return { kind: "discard_pending", versionId: pending.id, archiveItem: published === null };
      }
      throw refuse();

    case "publish":
      if (pending === null) throw refuse();
      if (!pending.answer) throw errors.faqAnswerRequired(item.itemId);
      return { kind: "publish", versionId: pending.id, supersede: published?.id ?? null };

    case "archive":
      return { kind: "archive", supersede: published?.id ?? null, discard: pending?.id ?? null };

    case "unarchive":
      throw refuse();
  }
}
