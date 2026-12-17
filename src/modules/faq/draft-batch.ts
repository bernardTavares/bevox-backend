/**
 * Creating many drafts of an organization's FAQ at once: what an import
 * (`import.ts`, origin `import`) and the application of a starter set
 * (`starter-sets-organization.ts`, origin `preset`) both do.
 *
 * `createDraftItems`, in one transaction under the organization's FAQ lock:
 *
 *  - reads its candidates (`load`), in order, inside that transaction: what
 *    is read there is what is created;
 *  - looks up, in one statement, which of their normalized questions are
 *    already the key of a `draft`, `in_review` or `published` version of an
 *    item not archived;
 *  - skips as `skipped_duplicate` a candidate whose key is one of those, or
 *    the key of an earlier candidate of the same batch;
 *  - refuses the whole batch with `FAQ_ITEM_LIMIT` when the items not
 *    archived plus the new ones would pass `FAQ_MAX_ITEMS_PER_ORGANIZATION`
 *    (nothing is counted when nothing is to be created);
 *  - creates the rest with the given origin, the caller as author and
 *    version 1 in `draft`, a few statements for the whole batch;
 *  - and writes one audit event, the action and the payload the caller
 *    gives (`event`), only when it created anything. A staff caller's reason
 *    goes with it.
 *
 * An organization that does not exist is `NOT_FOUND`. The texts of the
 * candidates never go into an error.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { faqAuthorRef, faqCallerReason, type FaqCaller } from "./policy.js";
import {
  countActiveFaqItems,
  findLiveFaqQuestionKeys,
  insertFaqItems,
  insertFaqVersions,
  lockFaqOrganization,
  type FaqDbOrTx,
} from "./repository.js";

/** The fields of one item to create, as the creation of one item would store them. */
export interface FaqDraftFields {
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

/** One item to create, with its normalized question. */
export interface FaqDraftCandidate {
  questionKey: string;
  input: FaqDraftFields;
}

/** What became of one candidate, at its place in the batch. */
export interface FaqDraftOutcome {
  outcome: "created" | "skipped_duplicate";
  /** The item created; null for a skipped candidate. */
  itemId: string | null;
}

export interface FaqDraftBatchResult {
  created: number;
  skipped: number;
  /** One per candidate, in order. */
  outcomes: FaqDraftOutcome[];
  /** The items created, in order. */
  itemIds: string[];
}

/** The audit event of a batch: what it is about, its action and what it records after. */
export interface FaqDraftBatchEvent {
  entityType: string;
  entityId: string | null;
  action: string;
  after: Record<string, unknown>;
}

export interface FaqDraftBatch {
  /** `import` or `preset`. */
  source: "import" | "preset";
  /** The candidates, in order, read in the transaction under the lock. */
  load(tx: FaqDbOrTx): Promise<readonly FaqDraftCandidate[]>;
  /** The one audit event, built from what was done; asked only when something was created. */
  event(done: FaqDraftBatchResult): FaqDraftBatchEvent;
}

/** Creates the drafts of a batch; see the header of this file. */
export async function createDraftItems(
  organizationId: string,
  caller: FaqCaller,
  batch: FaqDraftBatch,
): Promise<FaqDraftBatchResult> {
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }

    const candidates = await batch.load(tx);
    const keys = [...new Set(candidates.map((c) => c.questionKey))];
    const existing = await findLiveFaqQuestionKeys(tx, organizationId, keys);

    const seen = new Set<string>();
    const outcomes: FaqDraftOutcome[] = [];
    const toCreate: Array<{
      itemId: string;
      versionId: string;
      item: FaqDraftFields;
      key: string;
    }> = [];
    for (const c of candidates) {
      if (existing.has(c.questionKey) || seen.has(c.questionKey)) {
        outcomes.push({ outcome: "skipped_duplicate", itemId: null });
        continue;
      }
      seen.add(c.questionKey);
      const itemId = uuidv7();
      toCreate.push({ itemId, versionId: uuidv7(), item: c.input, key: c.questionKey });
      outcomes.push({ outcome: "created", itemId });
    }

    const done: FaqDraftBatchResult = {
      created: toCreate.length,
      skipped: outcomes.length - toCreate.length,
      outcomes,
      itemIds: toCreate.map((c) => c.itemId),
    };
    if (toCreate.length === 0) return done;

    const limit = env().FAQ_MAX_ITEMS_PER_ORGANIZATION;
    const count = await countActiveFaqItems(tx, organizationId);
    if (count + toCreate.length > limit) throw errors.faqItemLimit(limit);

    await insertFaqItems(
      tx,
      organizationId,
      toCreate.map((c) => ({ id: c.itemId, source: batch.source, createdBy: author })),
    );
    await insertFaqVersions(
      tx,
      organizationId,
      toCreate.map((c) => ({
        id: c.versionId,
        itemId: c.itemId,
        number: 1,
        state: "draft" as const,
        fields: {
          question: c.item.question,
          questionKey: c.key,
          answer: c.item.answer,
          category: c.item.category,
          keywords: [...c.item.keywords],
          sensitive: c.item.sensitive,
        },
        createdBy: author,
      })),
    );

    const event = batch.event(done);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: event.entityType,
        entityId: event.entityId,
        action: event.action,
        reason: faqCallerReason(caller),
        before: null,
        after: event.after,
      },
      caller.author,
    );
    return done;
  });
}
