/**
 * Unit — the publication of a merge (src/modules/faq/service.ts): a version
 * created from a merge the auditor proposed records the items to archive,
 * and its publication archives them in the same transaction.
 *
 *  - each archived item is left exactly as the `archive` action leaves one:
 *    its published version superseded, its pending one discarded, its row
 *    archived, its revision one step;
 *  - an item that is already archived, and an id that names no item of the
 *    organization, are skipped;
 *  - the locks: the organization's FAQ lock, the item that is published,
 *    then the items to archive in the order of their ids, before the
 *    publication writes anything;
 *  - each archived item gets the audit event of an archiving, by the caller
 *    with their reason, which says into which item it was merged; the event
 *    of the publication says which items it archived and how many test
 *    questions moved;
 *  - the organization's content version: one step for the publication, and
 *    one for each archived item that had a published version;
 *  - the search copy: each archived item is marked in the transaction, and
 *    its request is queued after the commit, after the published item's;
 *  - the findings of the auditor that name an archived item are outdated;
 *  - the test questions that expected the answer of an archived item now
 *    expect the answer of the item that stays;
 *  - a publication that archived at least one item never promotes the round
 *    of its version; one that archived none promotes as any other;
 *  - a publication with no merge does what it always did;
 *  - a return to draft keeps the merge, and a discarded change archives
 *    nothing;
 *  - a bulk publication does the same, item by item.
 *
 * The items live in a small store in memory that the stand-ins of the
 * repositories change as the statements would. The statements themselves are
 * checked in test/unit/faq-audit-actions-repository.test.ts, and all of it
 * against a real Postgres in test/integration/faq-audit-actions.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqItemRow, FaqItemView, FaqVersionView } from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

interface StoredFinding {
  id: string;
  state: "open" | "ignored" | "applied" | "outdated";
  item_ids: string[];
  version_ids: string[];
}

interface StoredQuestion {
  id: string;
  expectation: "item" | "text" | "handoff";
  item_id: string | null;
  last_passed: boolean | null;
  /** Whether it has a row in a round that is still on the queue. */
  queued: boolean;
}

const h = vi.hoisted(() => ({
  items: new Map<string, FaqItemRow>(),
  versions: [] as FaqVersionView[],
  findings: [] as StoredFinding[],
  questions: [] as StoredQuestion[],
  contentVersion: 7,
  /** What happened, in order. */
  events: [] as string[],
  audits: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** Whether the round of the version being published is one a publication promotes. */
  promotable: false,
  now: new Date("2026-05-06T10:00:00.000Z"),
}));

vi.mock("@/config/env.js", () => ({ env: () => ({ FAQ_MAX_ITEMS_PER_ORGANIZATION: 2000 }) }));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = {
        items: structuredClone([...h.items]),
        versions: structuredClone(h.versions),
        findings: structuredClone(h.findings),
        questions: structuredClone(h.questions),
        contentVersion: h.contentVersion,
        audits: [...h.audits],
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.items = new Map(before.items);
        h.versions = before.versions;
        h.findings = before.findings;
        h.questions = before.questions;
        h.contentVersion = before.contentVersion;
        h.audits = before.audits;
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_tx: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.events.push(`audit:${event.action}:${event.entityId}`);
    h.audits.push({ event: structuredClone(event), author });
  },
}));
vi.mock("@/modules/faq/index-sync.js", () => ({
  // What the real one decides: an item with something published is sent, an
  // archived one that had something published is deleted, any other is left.
  markIndexPending: async (_tx: unknown, _organizationId: string, itemId: string) => {
    const item = h.items.get(itemId)!;
    const versions = h.versions.filter((v) => v.item_id === itemId);
    const published = versions.some((v) => v.state === "published");
    const everPublished = versions.some((v) => v.published_at !== null);
    const kind =
      item.archived_at === null && published
        ? "index.upsert"
        : everPublished
          ? "index.delete"
          : null;
    h.events.push(`mark-index:${itemId}:${kind ?? "none"}`);
    return kind === null ? null : { kind, payload: { item_id: itemId, revision: item.revision } };
  },
  enqueueIndexRequest: async (request: { kind: string; payload: { item_id: string } }) => {
    h.events.push(`enqueue:${request.kind}:${request.payload.item_id}`);
  },
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  addUsageQuestion: async () => false,
  summarizeEvaluation: async () => ({}),
}));
vi.mock("@/modules/faq/evaluation.repository.js", () => ({
  bumpFaqContentVersion: async () => {
    h.contentVersion += 1;
    h.events.push(`content-version:${h.contentVersion}`);
    return h.contentVersion;
  },
  // What the statement does: the questions held against the item's answer
  // move, lose their last result and leave the rounds still on the queue.
  moveFaqEvaluationQuestions: async (
    _tx: unknown,
    v: { organizationId: string; fromItemId: string; toItemId: string },
  ) => {
    h.events.push(`move-questions:${v.fromItemId}->${v.toItemId}`);
    let moved = 0;
    for (const question of h.questions) {
      if (question.expectation !== "item" || question.item_id !== v.fromItemId) continue;
      question.item_id = v.toItemId;
      question.last_passed = null;
      question.queued = false;
      moved += 1;
    }
    return moved;
  },
}));
vi.mock("@/modules/faq/evaluation-review.js", () => ({
  confirmPublication: async () => {
    h.events.push("confirm-publication");
    return null;
  },
  planRoundPromotion: async (_tx: unknown, _organizationId: string, version: { id: string }) => {
    h.events.push("plan-promotion");
    return h.promotable ? { versionId: version.id } : null;
  },
  promoteRound: async (
    _tx: unknown,
    _organizationId: string,
    _plan: unknown,
    contentVersion: number,
  ) => {
    h.events.push(`promote:${contentVersion}`);
    return true;
  },
  reviewSubmitted: async (_organizationId: string, view: unknown) => view,
  startReviewRounds: async () => false,
}));
vi.mock("@/modules/faq/repository.js", () => {
  const versionOf = (versionId: string) => {
    const version = h.versions.find((v) => v.id === versionId);
    if (!version) throw new Error(`no version ${versionId}`);
    return version;
  };
  const itemOf = (itemId: string) => {
    const item = h.items.get(itemId);
    if (!item) throw new Error(`no item ${itemId}`);
    return item;
  };
  return {
    isFaqId: () => true,
    lockFaqOrganization: async () => {
      h.events.push("lock-organization");
      return true;
    },
    countActiveFaqItems: async () => 1,
    // What the statement does: the rows of the organization's items among
    // these, locked in the order of their ids, whatever the order given.
    lockFaqItems: async (_db: unknown, organizationId: string, itemIds: readonly string[]) => {
      const found = [...itemIds]
        .sort()
        .filter((itemId) => h.items.get(itemId)?.organization_id === organizationId);
      h.events.push(`lock-items:${found.join(",")}`);
      return found;
    },
    readFaqItem: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
      opts: { forUpdate?: boolean } = {},
    ): Promise<FaqItemView | null> => {
      const item = h.items.get(itemId);
      if (!item || item.organization_id !== organizationId) return null;
      if (opts.forUpdate) h.events.push(`lock-item:${itemId}`);
      const versions = h.versions.filter((v) => v.item_id === itemId);
      const latest = versions.reduce((a, b) => (b.number > a.number ? b : a));
      return structuredClone({
        item,
        published: versions.find((v) => v.state === "published") ?? null,
        pending: versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
        latest,
        evaluation: { measured: 0, passed: 0 },
        open_findings: h.findings.filter((f) => f.state === "open" && f.item_ids.includes(itemId))
          .length,
      });
    },
    maxFaqVersionNumber: async (_db: unknown, _organizationId: string, itemId: string) =>
      Math.max(0, ...h.versions.filter((v) => v.item_id === itemId).map((v) => v.number)),
    lastPublishedFaqVersion: async (_db: unknown, _organizationId: string, itemId: string) =>
      [...h.versions]
        .filter((v) => v.item_id === itemId && v.published_at !== null)
        .sort((a, b) => b.number - a.number)[0] ?? null,
    setFaqVersionState: async (
      _db: unknown,
      _organizationId: string,
      versionId: string,
      to: FaqVersionView["state"],
    ) => {
      const version = versionOf(versionId);
      h.events.push(`version:${to}:${versionId}`);
      version.state = to;
      if (to === "published") version.published_at = h.now;
      if (to === "in_review") version.submitted_at = h.now;
      // What the statement clears, and nothing else: the merge stays on the version.
      if (to === "draft") {
        version.submitted_at = null;
        version.evaluation_run = null;
        version.evaluation_skip = null;
      }
    },
    updateFaqDraftVersion: async (
      _db: unknown,
      _organizationId: string,
      versionId: string,
      fields: { question: string; answer: string | null },
    ) => {
      const version = versionOf(versionId);
      if (version.state !== "draft") return false;
      // The text, and nothing of what the version records of its finding.
      version.question = fields.question;
      version.answer = fields.answer;
      return true;
    },
    insertFaqVersion: async () => {
      throw new Error("no version is created in this file");
    },
    archiveFaqItemRow: async (_db: unknown, _organizationId: string, itemId: string) => {
      h.events.push(`archive-item:${itemId}`);
      itemOf(itemId).archived_at = h.now;
    },
    unarchiveFaqItemRow: async () => {
      throw new Error("no item is unarchived in this file");
    },
    touchFaqItem: async (_db: unknown, _organizationId: string, itemId: string) => {
      h.events.push(`touch:${itemId}`);
      itemOf(itemId).revision += 1;
    },
  };
});
vi.mock("@/modules/faq/audit.repository.js", () => ({
  // What the one statement does: the open findings that name the item with a
  // version that is not its audited one.
  outdateFaqAuditFindings: async (
    _db: unknown,
    v: { itemId: string; auditedVersionId: string | null; leftReviewVersionId: string | null },
  ) => {
    h.events.push(`outdate:${v.itemId}:${v.auditedVersionId ?? "none"}`);
    let outdated = 0;
    for (const finding of h.findings) {
      const at = finding.item_ids.indexOf(v.itemId);
      if (at === -1 || finding.state !== "open") continue;
      if (finding.version_ids[at] === v.auditedVersionId) continue;
      finding.state = "outdated";
      outdated += 1;
    }
    return outdated;
  },
  summarizeFaqAudit: async () => null,
}));

import { bulkTransition } from "@/modules/faq/bulk.js";
import { toFaqItem } from "@/modules/faq/schemas.js";
import { saveItem, transitionItem } from "@/modules/faq/service.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a7${String(n).padStart(5, "0")}`;
const ORG = id(0);
/** Four items, named in the order of their ids. The second one stays. */
const ITEM_A = id(1);
const STAYS = id(2);
const ITEM_C = id(3);
const ITEM_D = id(4);
const UNKNOWN_ITEM = id(9);
const VA = id(11);
const VS = id(12);
const VC = id(13);
const VD = id(14);
/** The version of the merge: the pending version of the item that stays. */
const MERGE = id(22);
const A_PENDING = id(21);
const FINDING = id(31);
const USER_ID = id(41);
const STAFF_ID = id(42);
const AT = new Date("2026-05-01T09:00:00.000Z");

const ADMIN: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: () => true,
  reason: null,
};

function seedItem(itemId: string): void {
  h.items.set(itemId, {
    id: itemId,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 3,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    index_state: "indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
  });
}

function seedVersion(
  itemId: string,
  versionId: string,
  number: number,
  state: FaqVersionView["state"],
  over: Partial<FaqVersionView> = {},
): FaqVersionView {
  const version: FaqVersionView = {
    id: versionId,
    item_id: itemId,
    organization_id: ORG,
    number,
    state,
    question: `Question of ${itemId}?`,
    question_key: `question of ${itemId}?`,
    answer: `Answer of ${itemId}.`,
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    submitted_at: state === "in_review" ? AT : null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: state === "published" || state === "superseded" ? AT : null,
    published_by_type: null,
    published_by_id: null,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
    ...over,
  };
  h.versions.push(version);
  return version;
}

/** A published item, with no pending change. */
function seedPublished(itemId: string, versionId: string): void {
  seedItem(itemId);
  seedVersion(itemId, versionId, 1, "published");
}

/**
 * Three published items and the merge in review on the second one: its
 * pending version records the other two as the items to archive.
 */
function seedMerge(archive: string[] = [ITEM_C, ITEM_A]): void {
  seedPublished(ITEM_A, VA);
  seedPublished(STAYS, VS);
  seedPublished(ITEM_C, VC);
  seedVersion(STAYS, MERGE, 2, "in_review", {
    question: "One question for them all?",
    answer: "One answer for them all.",
    audit_finding_id: FINDING,
    merge_archive_item_ids: archive,
  });
  h.findings.push({
    id: FINDING,
    state: "applied",
    item_ids: [ITEM_A, STAYS, ITEM_C],
    version_ids: [VA, VS, VC],
  });
}

const versionOf = (versionId: string) => h.versions.find((v) => v.id === versionId)!;
const itemOf = (itemId: string) => h.items.get(itemId)!;
const auditsOf = (action: string) => h.audits.filter((a) => a.event.action === action);
const order = (name: string) => h.events.indexOf(name);

beforeEach(() => {
  h.items = new Map();
  h.versions = [];
  h.findings = [];
  h.questions = [];
  h.contentVersion = 7;
  h.events.length = 0;
  h.audits = [];
  h.promotable = false;
});

describe("the publication of a merge", () => {
  it("publishes its version and archives the items it records, each as an archive leaves one", async () => {
    seedMerge();
    // One of them has a pending change: an archiving discards it.
    seedVersion(ITEM_A, A_PENDING, 2, "draft");

    const view = await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    // The item that stays: the merge is its published version.
    expect(view.item.id).toBe(STAYS);
    expect(view.published?.id).toBe(MERGE);
    expect(view.pending).toBeNull();
    expect(view.item.archived_at).toBeNull();
    expect(view.item.revision).toBe(4);
    expect(versionOf(VS).state).toBe("superseded");

    // Each of the others: its published version superseded, its pending one
    // discarded, its row archived, its revision one step.
    for (const [itemId, publishedId] of [
      [ITEM_A, VA],
      [ITEM_C, VC],
    ] as const) {
      expect(itemOf(itemId).archived_at, itemId).toEqual(h.now);
      expect(itemOf(itemId).revision, itemId).toBe(4);
      expect(versionOf(publishedId).state, itemId).toBe("superseded");
    }
    expect(versionOf(A_PENDING).state).toBe("discarded");
    expect(h.versions.filter((v) => v.state === "published").map((v) => v.id)).toEqual([MERGE]);
    expect(h.events).toContain("commit");
  });

  it("does it in the one transaction of the publication, after the publication's own writes", async () => {
    seedMerge();

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events.filter((e) => e === "begin" || e === "commit")).toEqual(["begin", "commit"]);
    // The publication's own: the versions, the revision, the content version, the mark.
    for (const own of [
      `version:superseded:${VS}`,
      `version:published:${MERGE}`,
      `touch:${STAYS}`,
      "content-version:8",
      `mark-index:${STAYS}:index.upsert`,
    ]) {
      expect(order(own), own).toBeGreaterThan(order("begin"));
      // Before the first write of the first item it archives.
      expect(order(own), own).toBeLessThan(order(`version:superseded:${VA}`));
    }
    expect(order(`archive-item:${ITEM_C}`)).toBeLessThan(order("commit"));
  });

  it("locks the organization, then the item that is published and the items to archive together, in the order of their ids", async () => {
    // Recorded out of order.
    seedMerge([ITEM_C, ITEM_A]);

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events.filter((e) => e.startsWith("lock-"))).toEqual([
      "lock-organization",
      // One statement for them all, in the order of their ids: whoever locks
      // several items with no organization's lock takes them in that order.
      `lock-items:${ITEM_A},${STAYS},${ITEM_C}`,
      // Then the item itself, and the items to archive that are the
      // organization's: rows this transaction already holds.
      `lock-item:${STAYS}`,
      `lock-items:${ITEM_A},${ITEM_C}`,
    ]);
  });

  it("holds their rows before it writes anything: a transition of one of them on its way ends first", async () => {
    seedMerge();

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    const locked = order(`lock-items:${ITEM_A},${ITEM_C}`);
    // After the refusals of the item's own and the confirmation, which only read.
    expect(locked).toBeGreaterThan(order("confirm-publication"));
    // Before the first write of the publication: nothing another transition waits for is held yet.
    const writes = h.events.filter(
      (e) =>
        e.startsWith("version:") ||
        e.startsWith("touch:") ||
        e.startsWith("content-version:") ||
        e.startsWith("mark-index:") ||
        e.startsWith("outdate:") ||
        e.startsWith("audit:"),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const written of writes) expect(order(written), written).toBeGreaterThan(locked);
  });

  it("the confirmation and every refusal of the item's own come before anything is written", async () => {
    seedMerge();

    await expect(transitionItem(ORG, STAYS, "publish", 2, ADMIN)).rejects.toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
    });
    versionOf(MERGE).answer = null;
    await expect(transitionItem(ORG, STAYS, "publish", 3, ADMIN)).rejects.toMatchObject({
      code: "FAQ_ANSWER_REQUIRED",
    });
    // A refused publication holds the rows and writes nothing.
    expect(
      h.events.filter(
        (e) =>
          e.startsWith("version:") ||
          e.startsWith("touch:") ||
          e.startsWith("content-version:") ||
          e.startsWith("mark-index:") ||
          e.startsWith("archive-item:") ||
          e.startsWith("audit:"),
      ),
    ).toEqual([]);
    expect(itemOf(ITEM_A).archived_at).toBeNull();

    versionOf(MERGE).answer = "One answer for them all.";
    h.events.length = 0;
    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);
    expect(order("confirm-publication")).toBeLessThan(order(`version:published:${MERGE}`));
    expect(order("confirm-publication")).toBeLessThan(order(`lock-items:${ITEM_A},${ITEM_C}`));
  });

  describe("an item that is skipped", () => {
    it("one that is already archived: nothing of it is written, and the others are archived", async () => {
      seedMerge();
      itemOf(ITEM_A).archived_at = AT;
      versionOf(VA).state = "superseded";

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      // Locked and read, and left as it was.
      expect(h.events).toContain(`lock-items:${ITEM_A},${ITEM_C}`);
      expect(itemOf(ITEM_A)).toMatchObject({ archived_at: AT, revision: 3 });
      expect(h.events.filter((e) => e.endsWith(ITEM_A))).toEqual([]);
      expect(h.events).not.toContain(`move-questions:${ITEM_A}->${STAYS}`);
      expect(itemOf(ITEM_C).archived_at).toEqual(h.now);
      expect(auditsOf("faq.item_published")[0]!.event.after).toMatchObject({
        archived_item_ids: [ITEM_C],
      });
      expect(auditsOf("faq.item_archived").map((a) => a.event.entityId)).toEqual([ITEM_C]);
    });

    it("an id that names no item of the organization: the version only records it", async () => {
      seedMerge([UNKNOWN_ITEM, ITEM_A]);

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      // Only an item of the organization has a row to lock.
      expect(h.events).toContain(`lock-items:${ITEM_A}`);
      expect(itemOf(ITEM_A).archived_at).toEqual(h.now);
      // Not one of the items to archive: it stays published.
      expect(itemOf(ITEM_C).archived_at).toBeNull();
      expect(auditsOf("faq.item_published")[0]!.event.after).toMatchObject({
        archived_item_ids: [ITEM_A],
      });
    });

    it("the item that stays is never archived by its own publication", async () => {
      seedMerge([STAYS.toUpperCase(), ITEM_A]);

      const view = await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      expect(view.item.archived_at).toBeNull();
      expect(view.published?.id).toBe(MERGE);
      expect(h.events).toContain(`lock-items:${ITEM_A}`);
      expect(itemOf(ITEM_A).archived_at).toEqual(h.now);
    });
  });

  it("an item to archive that was never published and is in review: its version is discarded, and nothing leaves what is published", async () => {
    seedPublished(STAYS, VS);
    seedItem(ITEM_C);
    seedVersion(ITEM_C, VC, 1, "in_review");
    seedVersion(STAYS, MERGE, 2, "in_review", { merge_archive_item_ids: [ITEM_C] });

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(itemOf(ITEM_C).archived_at).toEqual(h.now);
    expect(versionOf(VC).state).toBe("discarded");
    // The publication's own step, and none for an item that had nothing published.
    expect(h.events.filter((e) => e.startsWith("content-version:"))).toEqual(["content-version:8"]);
    // Nothing of it was ever in the search copy.
    expect(h.events).toContain(`mark-index:${ITEM_C}:none`);
    expect(h.events.filter((e) => e.startsWith("enqueue:"))).toEqual([
      `enqueue:index.upsert:${STAYS}`,
    ]);
  });

  describe("the audit trail", () => {
    it("each archived item gets the event of an archiving, by the caller, which says into which item it was merged", async () => {
      seedMerge();
      seedVersion(ITEM_A, A_PENDING, 2, "draft");

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      const archived = auditsOf("faq.item_archived");
      expect(archived.map((a) => a.event.entityId)).toEqual([ITEM_A, ITEM_C]);
      expect(archived[0]!.event).toEqual({
        organizationId: ORG,
        entityType: "faq_item",
        entityId: ITEM_A,
        action: "faq.item_archived",
        reason: null,
        before: {
          status: "published",
          revision: 3,
          published_version_id: VA,
          pending_version_id: A_PENDING,
        },
        after: {
          status: "archived",
          revision: 4,
          published_version_id: null,
          pending_version_id: null,
          merged_into_item_id: STAYS,
        },
      });
      expect(archived[1]!.event.after).toMatchObject({
        status: "archived",
        merged_into_item_id: STAYS,
      });
      for (const audit of archived) expect(audit.author).toEqual(ADMIN.author);
    });

    it("the event of the publication says which items it archived and how many test questions moved", async () => {
      seedMerge();
      h.questions.push(
        { id: id(51), expectation: "item", item_id: ITEM_A, last_passed: true, queued: false },
        { id: id(52), expectation: "item", item_id: ITEM_C, last_passed: false, queued: true },
        { id: id(53), expectation: "item", item_id: ITEM_C, last_passed: null, queued: false },
      );

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      const [published] = auditsOf("faq.item_published");
      expect(published!.event).toEqual({
        organizationId: ORG,
        entityType: "faq_item",
        entityId: STAYS,
        action: "faq.item_published",
        reason: null,
        before: {
          status: "published",
          revision: 3,
          published_version_id: VS,
          pending_version_id: MERGE,
        },
        after: {
          status: "published",
          revision: 4,
          published_version_id: MERGE,
          pending_version_id: null,
          archived_item_ids: [ITEM_A, ITEM_C],
          moved_questions: 3,
        },
      });
      // Three events in all, the publication's last: it says what was done.
      expect(h.audits.map((a) => `${a.event.action}:${a.event.entityId}`)).toEqual([
        `faq.item_archived:${ITEM_A}`,
        `faq.item_archived:${ITEM_C}`,
        `faq.item_published:${STAYS}`,
      ]);
    });

    it("a staff member's reason is on every event of the publication", async () => {
      seedMerge();
      const staff: FaqCaller = {
        author: { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" },
        atLeast: () => true,
        reason: "  Example reason  ",
      };

      await transitionItem(ORG, STAYS, "publish", 3, staff);

      expect(h.audits).toHaveLength(3);
      for (const audit of h.audits) {
        expect(audit.event.reason).toBe("Example reason");
        expect(audit.author).toEqual(staff.author);
      }
    });

    it("a merge that archived nothing says so: an empty list, and zero", async () => {
      seedMerge();
      for (const [itemId, versionId] of [
        [ITEM_A, VA],
        [ITEM_C, VC],
      ] as const) {
        itemOf(itemId).archived_at = AT;
        versionOf(versionId).state = "superseded";
      }

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      expect(h.audits.map((a) => a.event.action)).toEqual(["faq.item_published"]);
      expect(h.audits[0]!.event.after).toMatchObject({
        archived_item_ids: [],
        moved_questions: 0,
      });
    });
  });

  it("the content version: one step for the publication, and one for each archived item that had a published version", async () => {
    seedMerge();

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events.filter((e) => e.startsWith("content-version:"))).toEqual([
      "content-version:8",
      "content-version:9",
      "content-version:10",
    ]);
    expect(h.contentVersion).toBe(10);
  });

  it("the search copy: each archived item is marked in the transaction, and its request is queued after the commit, after the item's own", async () => {
    seedMerge();

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    // The mark comes after the revision's step of each item: the request carries the new revision.
    for (const itemId of [ITEM_A, ITEM_C]) {
      expect(order(`mark-index:${itemId}:index.delete`)).toBeGreaterThan(order(`touch:${itemId}`));
      expect(order(`mark-index:${itemId}:index.delete`)).toBeLessThan(order("commit"));
    }
    expect(h.events.slice(order("commit") + 1)).toEqual([
      `enqueue:index.upsert:${STAYS}`,
      `enqueue:index.delete:${ITEM_A}`,
      `enqueue:index.delete:${ITEM_C}`,
    ]);
  });

  it("the findings that name an archived item are outdated, with the ones about the version that was published", async () => {
    seedMerge();
    const aboutArchived: StoredFinding = {
      id: id(32),
      state: "open",
      item_ids: [ITEM_C, ITEM_D],
      version_ids: [VC, VD],
    };
    const aboutStays: StoredFinding = {
      id: id(33),
      state: "open",
      item_ids: [STAYS, ITEM_D],
      version_ids: [VS, VD],
    };
    const elsewhere: StoredFinding = {
      id: id(34),
      state: "open",
      item_ids: [ITEM_D, id(5)],
      version_ids: [VD, id(15)],
    };
    h.findings.push(aboutArchived, aboutStays, elsewhere);

    const view = await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    // Each archived item is not audited any more; the item that stays is, at the merge.
    expect(h.events.filter((e) => e.startsWith("outdate:"))).toEqual([
      `outdate:${ITEM_A}:none`,
      `outdate:${ITEM_C}:none`,
      `outdate:${STAYS}:${MERGE}`,
    ]);
    expect(h.findings.find((f) => f.id === id(32))!.state).toBe("outdated");
    expect(h.findings.find((f) => f.id === id(33))!.state).toBe("outdated");
    expect(h.findings.find((f) => f.id === id(34))!.state).toBe("open");
    // The finding the merge came from was applied: it stays applied.
    expect(h.findings.find((f) => f.id === FINDING)!.state).toBe("applied");
    expect(view.open_findings).toBe(0);
  });

  it("the test questions go along: the ones that expected the answer of an archived item expect the answer of the item that stays, with no last result", async () => {
    seedMerge();
    h.questions.push(
      { id: id(51), expectation: "item", item_id: ITEM_A, last_passed: true, queued: true },
      { id: id(52), expectation: "item", item_id: ITEM_C, last_passed: false, queued: false },
      // Held against a text of its own, about an archived item: it keeps its item and its result.
      { id: id(53), expectation: "text", item_id: ITEM_C, last_passed: true, queued: true },
      // Of the item that stays, and of another item: untouched.
      { id: id(54), expectation: "item", item_id: STAYS, last_passed: true, queued: false },
      { id: id(55), expectation: "item", item_id: ITEM_D, last_passed: true, queued: true },
    );

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events.filter((e) => e.startsWith("move-questions:"))).toEqual([
      `move-questions:${ITEM_A}->${STAYS}`,
      `move-questions:${ITEM_C}->${STAYS}`,
    ]);
    expect(h.questions).toEqual([
      { id: id(51), expectation: "item", item_id: STAYS, last_passed: null, queued: false },
      { id: id(52), expectation: "item", item_id: STAYS, last_passed: null, queued: false },
      { id: id(53), expectation: "text", item_id: ITEM_C, last_passed: true, queued: true },
      { id: id(54), expectation: "item", item_id: STAYS, last_passed: true, queued: false },
      { id: id(55), expectation: "item", item_id: ITEM_D, last_passed: true, queued: true },
    ]);
    expect(auditsOf("faq.item_published")[0]!.event.after).toMatchObject({ moved_questions: 2 });
  });

  describe("the round of the published version", () => {
    it("is never promoted by a publication that archived an item: it did not measure what is published afterwards", async () => {
      seedMerge();
      h.promotable = true;

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      expect(h.events).toContain("plan-promotion");
      expect(h.events.filter((e) => e.startsWith("promote:"))).toEqual([]);
    });

    it("also when only one of the items was left to archive", async () => {
      seedMerge();
      h.promotable = true;
      itemOf(ITEM_A).archived_at = AT;
      versionOf(VA).state = "superseded";

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      expect(h.events.filter((e) => e.startsWith("promote:"))).toEqual([]);
    });

    it("is promoted as for any publication when the merge archived nothing, at the content version of the publication", async () => {
      seedMerge();
      h.promotable = true;
      for (const [itemId, versionId] of [
        [ITEM_A, VA],
        [ITEM_C, VC],
      ] as const) {
        itemOf(itemId).archived_at = AT;
        versionOf(versionId).state = "superseded";
      }

      await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

      expect(h.events.filter((e) => e.startsWith("promote:"))).toEqual(["promote:8"]);
      expect(order("promote:8")).toBeLessThan(order("commit"));
    });
  });

  it("an unexpected failure while an item is archived undoes the whole publication", async () => {
    seedMerge();
    h.questions.push({
      id: id(51),
      expectation: "item",
      item_id: ITEM_A,
      last_passed: true,
      queued: false,
    });
    // The second item to archive has no version at all: reading it fails.
    h.versions = h.versions.filter((v) => v.id !== VC);

    await expect(transitionItem(ORG, STAYS, "publish", 3, ADMIN)).rejects.toThrow();

    expect(h.events).toContain("rollback");
    expect(versionOf(MERGE).state).toBe("in_review");
    expect(versionOf(VS).state).toBe("published");
    expect(itemOf(ITEM_A)).toMatchObject({ archived_at: null, revision: 3 });
    expect(h.questions[0]).toMatchObject({ item_id: ITEM_A, last_passed: true });
    expect(h.contentVersion).toBe(7);
    expect(h.audits).toEqual([]);
    // Nothing was committed: nothing is queued.
    expect(h.events.filter((e) => e.startsWith("enqueue:"))).toEqual([]);
  });
});

describe("a publication with no merge", () => {
  it("does what it always did: its own writes, one event, one request, and no other item", async () => {
    seedPublished(ITEM_A, VA);
    seedPublished(STAYS, VS);
    seedVersion(STAYS, MERGE, 2, "in_review");
    h.promotable = true;
    h.questions.push({
      id: id(51),
      expectation: "item",
      item_id: ITEM_A,
      last_passed: true,
      queued: false,
    });

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      `lock-item:${STAYS}`,
      "confirm-publication",
      `version:superseded:${VS}`,
      `version:published:${MERGE}`,
      `touch:${STAYS}`,
      "plan-promotion",
      "content-version:8",
      // Promoted where it always was: right after the content version is raised.
      "promote:8",
      `mark-index:${STAYS}:index.upsert`,
      `outdate:${STAYS}:${MERGE}`,
      `audit:faq.item_published:${STAYS}`,
      "commit",
      `enqueue:index.upsert:${STAYS}`,
    ]);
    // Its event says nothing of a merge.
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]!.event.after).toEqual({
      status: "published",
      revision: 4,
      published_version_id: MERGE,
      pending_version_id: null,
    });
    expect(itemOf(ITEM_A)).toMatchObject({ archived_at: null, revision: 3 });
    expect(h.questions[0]).toMatchObject({ item_id: ITEM_A, last_passed: true });
  });

  it("the version of a rewrite records its finding and no item: its publication archives nothing", async () => {
    seedPublished(ITEM_A, VA);
    seedPublished(STAYS, VS);
    seedVersion(STAYS, MERGE, 2, "in_review", { audit_finding_id: FINDING });

    await transitionItem(ORG, STAYS, "publish", 3, ADMIN);

    expect(h.events.filter((e) => e.startsWith("lock-item"))).toEqual([`lock-item:${STAYS}`]);
    expect(h.audits.map((a) => a.event.action)).toEqual(["faq.item_published"]);
    expect(h.audits[0]!.event.after).not.toHaveProperty("archived_item_ids");
  });

  it("an archiving is still what it was: the same writes, by the action itself", async () => {
    seedPublished(ITEM_A, VA);
    seedVersion(ITEM_A, A_PENDING, 2, "draft");

    await transitionItem(ORG, ITEM_A, "archive", 3, ADMIN);

    expect(h.events).toEqual([
      "begin",
      `lock-item:${ITEM_A}`,
      `version:superseded:${VA}`,
      `version:discarded:${A_PENDING}`,
      `archive-item:${ITEM_A}`,
      `touch:${ITEM_A}`,
      "content-version:8",
      `mark-index:${ITEM_A}:index.delete`,
      `outdate:${ITEM_A}:none`,
      `audit:faq.item_archived:${ITEM_A}`,
      "commit",
      `enqueue:index.delete:${ITEM_A}`,
    ]);
    expect(h.audits[0]!.event.after).not.toHaveProperty("merged_into_item_id");
  });
});

describe("back to draft, and discarding", () => {
  it("a return to draft leaves the merge on the version: adjusted, submitted and published, it still archives", async () => {
    seedMerge();

    const back = await transitionItem(ORG, STAYS, "return_to_draft", 3, ADMIN);
    expect(back.pending).toMatchObject({
      id: MERGE,
      state: "draft",
      audit_finding_id: FINDING,
      merge_archive_item_ids: [ITEM_C, ITEM_A],
    });
    // Nothing is archived by going back.
    expect(itemOf(ITEM_A).archived_at).toBeNull();
    expect(h.findings.find((f) => f.id === FINDING)!.state).toBe("applied");

    // The person adjusts the text: the draft is saved in place, and keeps the merge.
    const saved = await saveItem(ORG, STAYS, 4, { answer: "One answer, adjusted." }, ADMIN);
    expect(saved.pending).toMatchObject({
      id: MERGE,
      answer: "One answer, adjusted.",
      audit_finding_id: FINDING,
      merge_archive_item_ids: [ITEM_C, ITEM_A],
    });
    expect(itemOf(ITEM_A).archived_at).toBeNull();

    const submitted = await transitionItem(ORG, STAYS, "submit", 5, ADMIN);
    expect(submitted.pending).toMatchObject({
      state: "in_review",
      merge_archive_item_ids: [ITEM_C, ITEM_A],
    });

    const published = await transitionItem(ORG, STAYS, "publish", 6, ADMIN);
    expect(published.published).toMatchObject({ id: MERGE, answer: "One answer, adjusted." });
    for (const itemId of [ITEM_A, ITEM_C]) expect(itemOf(itemId).archived_at).toEqual(h.now);
    expect(auditsOf("faq.item_published")[0]!.event.after).toMatchObject({
      archived_item_ids: [ITEM_A, ITEM_C],
    });
  });

  it("a merge published straight from its draft archives too", async () => {
    seedMerge();
    await transitionItem(ORG, STAYS, "return_to_draft", 3, ADMIN);

    await transitionItem(ORG, STAYS, "publish", 4, ADMIN);

    for (const itemId of [ITEM_A, ITEM_C]) expect(itemOf(itemId).archived_at).toEqual(h.now);
  });

  it("a discarded change discards the version, and the merge dies with it: nothing is archived, and the finding stays applied", async () => {
    seedMerge();
    h.questions.push({
      id: id(51),
      expectation: "item",
      item_id: ITEM_A,
      last_passed: true,
      queued: false,
    });

    const view = await transitionItem(ORG, STAYS, "discard_change", 3, ADMIN);

    expect(versionOf(MERGE).state).toBe("discarded");
    expect(view.pending).toBeNull();
    expect(view.published?.id).toBe(VS);
    for (const itemId of [ITEM_A, ITEM_C]) {
      expect(itemOf(itemId)).toMatchObject({ archived_at: null, revision: 3 });
    }
    expect(h.events.filter((e) => e.startsWith("lock-item"))).toEqual([`lock-item:${STAYS}`]);
    expect(h.events.filter((e) => e.startsWith("move-questions:"))).toEqual([]);
    expect(h.questions[0]).toMatchObject({ item_id: ITEM_A, last_passed: true });
    expect(h.audits.map((a) => a.event.action)).toEqual(["faq.change_discarded"]);
    // A new report writes the problem again if it is still there.
    expect(h.findings.find((f) => f.id === FINDING)!.state).toBe("applied");

    // And the item publishes nothing of it afterwards: it has no pending version.
    await expect(transitionItem(ORG, STAYS, "publish", 4, ADMIN)).rejects.toMatchObject({
      code: "FAQ_INVALID_STATE",
    });
    expect(itemOf(ITEM_A).archived_at).toBeNull();
  });

  it("an archiving of the item that stays discards the merge with its pending version", async () => {
    seedMerge();

    await transitionItem(ORG, STAYS, "archive", 3, ADMIN);

    expect(versionOf(MERGE).state).toBe("discarded");
    for (const itemId of [ITEM_A, ITEM_C]) expect(itemOf(itemId).archived_at).toBeNull();
  });
});

describe("a bulk publication", () => {
  it("does the same, item by item: each merge archives its items in its own transaction", async () => {
    seedMerge([ITEM_A]);
    // A second merge, on another item, which archives the third.
    seedPublished(ITEM_D, VD);
    seedVersion(ITEM_D, id(24), 2, "in_review", { merge_archive_item_ids: [ITEM_C] });

    const done = await bulkTransition(
      ORG,
      "publish",
      [
        { item_id: STAYS, base_revision: 3 },
        { item_id: ITEM_D, base_revision: 3 },
      ],
      ADMIN,
    );

    expect(done.results).toEqual([
      { item_id: STAYS, ok: true, error_code: null, revision: 4, evaluation: null },
      { item_id: ITEM_D, ok: true, error_code: null, revision: 4, evaluation: null },
    ]);
    expect(itemOf(ITEM_A).archived_at).toEqual(h.now);
    expect(itemOf(ITEM_C).archived_at).toEqual(h.now);
    expect(h.events.filter((e) => e === "begin" || e === "commit")).toEqual([
      "begin",
      "commit",
      "begin",
      "commit",
    ]);
    // Each transaction: the organization, its item and the item it archives
    // together in the order of their ids, then the rows it already holds.
    expect(h.events.filter((e) => e.startsWith("lock-"))).toEqual([
      "lock-organization",
      `lock-items:${ITEM_A},${STAYS}`,
      `lock-item:${STAYS}`,
      `lock-items:${ITEM_A}`,
      "lock-organization",
      `lock-items:${ITEM_C},${ITEM_D}`,
      `lock-item:${ITEM_D}`,
      `lock-items:${ITEM_C}`,
    ]);
    expect(h.audits.map((a) => `${a.event.action}:${a.event.entityId}`)).toEqual([
      `faq.item_archived:${ITEM_A}`,
      `faq.item_published:${STAYS}`,
      `faq.item_archived:${ITEM_C}`,
      `faq.item_published:${ITEM_D}`,
    ]);
  });

  it("an item of the request that an earlier publication of the request archived is refused: its revision moved", async () => {
    seedMerge([ITEM_A]);
    seedVersion(ITEM_A, A_PENDING, 2, "in_review");

    const done = await bulkTransition(
      ORG,
      "publish",
      [
        { item_id: STAYS, base_revision: 3 },
        { item_id: ITEM_A, base_revision: 3 },
      ],
      ADMIN,
    );

    expect(done.results.map((r) => [r.item_id, r.ok, r.error_code])).toEqual([
      [STAYS, true, null],
      // Its revision moved when it was archived: the caller read another item.
      [ITEM_A, false, "FAQ_VERSION_CONFLICT"],
    ]);
    expect(versionOf(A_PENDING).state).toBe("discarded");
  });
});

describe("what a version shows", () => {
  it("the finding it was created from, and the items its publication archives, each with its question and its status now", () => {
    seedPublished(STAYS, VS);
    const merge = seedVersion(STAYS, MERGE, 2, "in_review", {
      audit_finding_id: FINDING,
      merge_archive_item_ids: [ITEM_C, ITEM_A],
      // As the statement reads them: in the order of the ids, each as it stands now.
      merge_archive: [
        {
          item_id: ITEM_A,
          question: "When do you open?",
          archived: false,
          published_version_id: VA,
          pending_state: "draft",
        },
        {
          item_id: ITEM_C,
          question: "Are you open in the morning?",
          archived: false,
          published_version_id: null,
          pending_state: "in_review",
        },
        {
          item_id: ITEM_D,
          question: "Do you open on Sundays?",
          archived: true,
          published_version_id: null,
          pending_state: null,
        },
      ],
    });
    const published = versionOf(VS);

    const shown = toFaqItem({
      item: itemOf(STAYS),
      published,
      pending: merge,
      latest: merge,
      evaluation: { measured: 0, passed: 0 },
      open_findings: 0,
    });

    expect(shown.pending).toMatchObject({
      id: MERGE,
      audit_finding_id: FINDING,
      merge_archive: [
        { item_id: ITEM_A, question: "When do you open?", status: "published" },
        { item_id: ITEM_C, question: "Are you open in the morning?", status: "in_review" },
        { item_id: ITEM_D, question: "Do you open on Sundays?", status: "archived" },
      ],
    });
    // Only the three declared keys of each item leave.
    expect(Object.keys(shown.pending!.merge_archive[0]!)).toEqual([
      "item_id",
      "question",
      "status",
    ]);
    // A version a person wrote: no finding, and nothing to archive.
    expect(shown.published).toMatchObject({ audit_finding_id: null, merge_archive: [] });
  });
});
