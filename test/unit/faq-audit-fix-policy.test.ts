/**
 * Unit — the rules of the two actions that turn the fix of a finding into a
 * change in review (src/modules/faq/audit-policy.ts), with no database:
 *
 *  - which fix each action takes: `apply` a rewrite, `merge` a merge, and
 *    nothing of a fix that is not a whole one;
 *  - which items an action locks, in the order of their ids;
 *  - the refusals of each action, in their order: the finding is not open,
 *    its fix is not there for the action, an item has a pending change, and,
 *    for a merge, its items are not all sensitive or all not sensitive;
 *  - the fault: an item that is not at the version the finding names, which
 *    is no refusal;
 *  - which items the publication of a merge archives, in the order of their
 *    ids.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  auditFixActionKind,
  auditFixItemIds,
  auditFixTaken,
  auditMergeArchiveIds,
  FAQ_AUDIT_FINDING_STATES,
  FAQ_AUDIT_FIX_ACTIONS,
  planAuditFix,
  type FaqAuditFixFinding,
  type FaqAuditFixItem,
} from "@/modules/faq/audit-policy.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a4${String(n).padStart(5, "0")}`;
/** Three items, named in the order of their ids. */
const ITEM_A = id(1);
const ITEM_B = id(2);
const ITEM_C = id(3);
const OUTSIDE = id(9);
const VA = id(11);
const VB = id(12);
const VC = id(13);
const VA2 = id(21);
const VB2 = id(22);

const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine, from Monday to Saturday.";

/** An open finding between the three items, with a rewrite of the first. */
function rewrite(over: Partial<FaqAuditFixFinding> = {}): FaqAuditFixFinding {
  return {
    state: "open",
    item_ids: [ITEM_B, ITEM_A, ITEM_C],
    version_ids: [VB, VA, VC],
    fix: {
      kind: "rewrite",
      item_id: ITEM_A,
      archive_item_ids: [],
      question: QUESTION,
      answer: ANSWER,
    },
    ...over,
  };
}

/** The same finding with a merge: the second item stays, the other two are archived. */
function merge(over: Partial<FaqAuditFixFinding> = {}): FaqAuditFixFinding {
  return rewrite({
    fix: {
      kind: "merge",
      item_id: ITEM_B,
      // Not in the order of the ids.
      archive_item_ids: [ITEM_C, ITEM_A],
      question: QUESTION,
      answer: ANSWER,
    },
    ...over,
  });
}

/** An item published at a version, with no pending change. */
function publishedAt(versionId: string, over: Partial<FaqAuditFixItem> = {}): FaqAuditFixItem {
  return {
    archived: false,
    published: { id: versionId },
    pending: null,
    sensitive: false,
    ...over,
  };
}

/** An item that was never published, in review at a version. */
function inReviewAt(versionId: string, over: Partial<FaqAuditFixItem> = {}): FaqAuditFixItem {
  return {
    archived: false,
    published: null,
    pending: { id: versionId, state: "in_review" },
    sensitive: false,
    ...over,
  };
}

/** The three items as the finding read them. */
function items(
  over: Record<string, FaqAuditFixItem | undefined> = {},
): Map<string, FaqAuditFixItem> {
  const all: Record<string, FaqAuditFixItem | undefined> = {
    [ITEM_A]: publishedAt(VA),
    [ITEM_B]: publishedAt(VB),
    [ITEM_C]: publishedAt(VC),
    ...over,
  };
  const map = new Map<string, FaqAuditFixItem>();
  for (const [itemId, item] of Object.entries(all)) if (item) map.set(itemId, item);
  return map;
}

describe("the two actions", () => {
  it("are apply, which takes a rewrite, and merge, which takes a merge", () => {
    expect([...FAQ_AUDIT_FIX_ACTIONS]).toEqual(["apply", "merge"]);
    expect(auditFixActionKind("apply")).toBe("rewrite");
    expect(auditFixActionKind("merge")).toBe("merge");
  });
});

describe("auditFixTaken", () => {
  it("apply takes a rewrite: the item, and its text", () => {
    expect(auditFixTaken("apply", rewrite())).toEqual({
      itemId: ITEM_A,
      archiveItemIds: [],
      question: QUESTION,
      answer: ANSWER,
    });
  });

  it("merge takes a merge: the item that stays, and the items to archive in the order of their ids", () => {
    expect(auditFixTaken("merge", merge())).toEqual({
      itemId: ITEM_B,
      archiveItemIds: [ITEM_A, ITEM_C],
      question: QUESTION,
      answer: ANSWER,
    });
  });

  it("neither takes the fix of the other, nor a finding with no fix", () => {
    expect(auditFixTaken("apply", merge())).toBeNull();
    expect(auditFixTaken("merge", rewrite())).toBeNull();
    expect(auditFixTaken("apply", rewrite({ fix: null }))).toBeNull();
    expect(auditFixTaken("merge", merge({ fix: null }))).toBeNull();
  });

  it("the text is trimmed, as every text of an item is, and a blank one is no fix", () => {
    const padded = rewrite();
    padded.fix = { ...padded.fix!, question: `  ${QUESTION}\n`, answer: `\t${ANSWER}  ` };
    expect(auditFixTaken("apply", padded)).toMatchObject({ question: QUESTION, answer: ANSWER });
    for (const blank of [{ question: "   " }, { answer: "\n\t" }, { question: "", answer: "" }]) {
      const finding = rewrite();
      finding.fix = { ...finding.fix!, ...blank };
      expect(auditFixTaken("apply", finding), JSON.stringify(blank)).toBeNull();
    }
  });

  it("a merge that archives nothing, or the item that stays, is no fix; an item named twice is archived once", () => {
    const none = merge();
    none.fix = { ...none.fix!, archive_item_ids: [] };
    expect(auditFixTaken("merge", none)).toBeNull();

    const itself = merge();
    itself.fix = { ...itself.fix!, archive_item_ids: [ITEM_A, ITEM_B.toUpperCase()] };
    expect(auditFixTaken("merge", itself)).toBeNull();

    const twice = merge();
    twice.fix = { ...twice.fix!, archive_item_ids: [ITEM_C, ITEM_A, ITEM_C.toUpperCase()] };
    expect(auditFixTaken("merge", twice)?.archiveItemIds).toEqual([ITEM_A, ITEM_C]);
  });

  it("a rewrite with items to archive is no rewrite", () => {
    const odd = rewrite();
    odd.fix = { ...odd.fix!, archive_item_ids: [ITEM_C] };
    expect(auditFixTaken("apply", odd)).toBeNull();
  });
});

describe("auditFixItemIds", () => {
  it("apply locks the item of the rewrite", () => {
    expect(auditFixItemIds("apply", rewrite())).toEqual([ITEM_A]);
  });

  it("merge locks the item that stays and the items to archive, in the order of their ids", () => {
    expect(auditFixItemIds("merge", merge())).toEqual([ITEM_A, ITEM_B, ITEM_C]);
  });

  it("with no fix the action takes, there is no item to lock", () => {
    expect(auditFixItemIds("apply", merge())).toEqual([]);
    expect(auditFixItemIds("merge", rewrite())).toEqual([]);
    expect(auditFixItemIds("apply", rewrite({ fix: null }))).toEqual([]);
  });

  it("whatever the state of the finding: the refusal is decided under the locks", () => {
    expect(auditFixItemIds("apply", rewrite({ state: "ignored" }))).toEqual([ITEM_A]);
  });
});

describe("planAuditFix, apply", () => {
  it("ready: the item is published at the version the finding names, with no pending change", () => {
    expect(planAuditFix("apply", rewrite(), items())).toEqual({
      outcome: "ready",
      fix: { itemId: ITEM_A, archiveItemIds: [], question: QUESTION, answer: ANSWER },
      publishedVersionId: VA,
    });
  });

  it("the ids are compared whatever the case of their letters", () => {
    const finding = rewrite({
      item_ids: [ITEM_B, ITEM_A.toUpperCase(), ITEM_C],
      version_ids: [VB, VA.toUpperCase(), VC],
    });
    expect(planAuditFix("apply", finding, items())).toMatchObject({ outcome: "ready" });
  });

  describe("refuses, in this order", () => {
    it("1. a finding that is not open, with its state", () => {
      for (const state of FAQ_AUDIT_FINDING_STATES.filter((s) => s !== "open")) {
        // Also when everything else would be refused too.
        const finding = rewrite({ state, fix: null });
        expect(planAuditFix("apply", finding, items({ [ITEM_A]: undefined })), state).toEqual({
          outcome: "refused",
          refusal: { reason: "finding_not_open", state },
        });
      }
    });

    it("2. a finding with no fix, or with a fix that is not a rewrite", () => {
      // Also when the item has a pending change.
      const pending = items({
        [ITEM_A]: publishedAt(VA, { pending: { id: VA2, state: "draft" } }),
        [ITEM_B]: publishedAt(VB, { pending: { id: VB2, state: "draft" } }),
      });
      for (const finding of [rewrite({ fix: null }), merge()]) {
        expect(planAuditFix("apply", finding, pending)).toEqual({
          outcome: "refused",
          refusal: { reason: "fix_unavailable" },
        });
      }
    });

    it("3. an item with a pending version, draft or in review, naming the item", () => {
      for (const state of ["draft", "in_review"] as const) {
        const pending = items({ [ITEM_A]: publishedAt(VA, { pending: { id: VA2, state } }) });
        expect(planAuditFix("apply", rewrite(), pending), state).toEqual({
          outcome: "refused",
          refusal: { reason: "pending_change", itemId: ITEM_A },
        });
      }
      // An item that was never published and is in review has a pending version too.
      expect(planAuditFix("apply", rewrite(), items({ [ITEM_A]: inReviewAt(VA) }))).toEqual({
        outcome: "refused",
        refusal: { reason: "pending_change", itemId: ITEM_A },
      });
      // A pending change of another item of the finding holds nothing back.
      const other = items({
        [ITEM_B]: publishedAt(VB, { pending: { id: VB2, state: "in_review" } }),
      });
      expect(planAuditFix("apply", rewrite(), other)).toMatchObject({ outcome: "ready" });
    });
  });

  describe("a fault, not a refusal: the finding should have been outdated already", () => {
    it("the item is published at another version", () => {
      expect(planAuditFix("apply", rewrite(), items({ [ITEM_A]: publishedAt(VA2) }))).toEqual({
        outcome: "fault",
        fault: "not_at_version",
        itemId: ITEM_A,
      });
    });

    it("the item is archived, or has nothing published", () => {
      for (const item of [
        publishedAt(VA, { archived: true }),
        { archived: true, published: null, pending: null, sensitive: null },
        { archived: false, published: null, pending: null, sensitive: null },
      ] satisfies FaqAuditFixItem[]) {
        expect(planAuditFix("apply", rewrite(), items({ [ITEM_A]: item }))).toEqual({
          outcome: "fault",
          fault: "not_at_version",
          itemId: ITEM_A,
        });
      }
    });

    it("the item is not the organization's, or the finding names no version of it", () => {
      expect(planAuditFix("apply", rewrite(), items({ [ITEM_A]: undefined }))).toEqual({
        outcome: "fault",
        fault: "item_not_found",
        itemId: ITEM_A,
      });
      const outside = rewrite();
      outside.fix = { ...outside.fix!, item_id: OUTSIDE };
      expect(planAuditFix("apply", outside, items({ [OUTSIDE]: publishedAt(VA) }))).toEqual({
        outcome: "fault",
        fault: "item_not_named",
        itemId: OUTSIDE,
      });
    });
  });
});

describe("planAuditFix, merge", () => {
  it("ready: the item that stays is published at its version, and each item to archive is at its own", () => {
    expect(planAuditFix("merge", merge(), items())).toEqual({
      outcome: "ready",
      fix: { itemId: ITEM_B, archiveItemIds: [ITEM_A, ITEM_C], question: QUESTION, answer: ANSWER },
      publishedVersionId: VB,
    });
  });

  it("an item to archive that was never published and is in review is fine: the finding read it there", () => {
    expect(planAuditFix("merge", merge(), items({ [ITEM_C]: inReviewAt(VC) }))).toMatchObject({
      outcome: "ready",
    });
  });

  it("all sensitive is as fine as none sensitive", () => {
    const sensitive = items({
      [ITEM_A]: publishedAt(VA, { sensitive: true }),
      [ITEM_B]: publishedAt(VB, { sensitive: true }),
      [ITEM_C]: inReviewAt(VC, { sensitive: true }),
    });
    expect(planAuditFix("merge", merge(), sensitive)).toMatchObject({ outcome: "ready" });
  });

  describe("refuses, in this order", () => {
    it("1. a finding that is not open, with its state", () => {
      const finding = merge({ state: "applied", fix: null });
      expect(planAuditFix("merge", finding, items({ [ITEM_B]: undefined }))).toEqual({
        outcome: "refused",
        refusal: { reason: "finding_not_open", state: "applied" },
      });
    });

    it("2. a finding with no fix, or with a fix that is not a merge", () => {
      const pending = items({
        [ITEM_A]: publishedAt(VA, { pending: { id: VA2, state: "draft" } }),
      });
      for (const finding of [merge({ fix: null }), rewrite()]) {
        expect(planAuditFix("merge", finding, pending)).toEqual({
          outcome: "refused",
          refusal: { reason: "fix_unavailable" },
        });
      }
    });

    it("3. the item that stays has a pending version, before any item to archive is looked at", () => {
      const pending = items({
        [ITEM_A]: publishedAt(VA, { pending: { id: VA2, state: "draft" } }),
        [ITEM_B]: publishedAt(VB, { pending: { id: VB2, state: "in_review" } }),
      });
      expect(planAuditFix("merge", merge(), pending)).toEqual({
        outcome: "refused",
        refusal: { reason: "pending_change", itemId: ITEM_B },
      });
    });

    it("4. a published item to archive has a pending version: the first one, in the order of the ids", () => {
      const pending = items({
        [ITEM_A]: publishedAt(VA, { pending: { id: VA2, state: "in_review" } }),
        [ITEM_C]: publishedAt(VC, { pending: { id: id(23), state: "draft" } }),
      });
      expect(planAuditFix("merge", merge(), pending)).toEqual({
        outcome: "refused",
        refusal: { reason: "pending_change", itemId: ITEM_A },
      });
      const last = items({
        [ITEM_C]: publishedAt(VC, { pending: { id: id(23), state: "draft" } }),
      });
      expect(planAuditFix("merge", merge(), last)).toEqual({
        outcome: "refused",
        refusal: { reason: "pending_change", itemId: ITEM_C },
      });
    });

    it("5. the items are not all sensitive or all not sensitive: the backend does not trust the fix", () => {
      for (const marked of [ITEM_A, ITEM_B, ITEM_C]) {
        const mixed = items({
          [marked]: publishedAt({ [ITEM_A]: VA, [ITEM_B]: VB, [ITEM_C]: VC }[marked]!, {
            sensitive: true,
          }),
        });
        expect(planAuditFix("merge", merge(), mixed), marked).toEqual({
          outcome: "refused",
          refusal: { reason: "fix_unavailable" },
        });
      }
      // A pending change is said before it.
      const both = items({
        [ITEM_A]: publishedAt(VA, { sensitive: true, pending: { id: VA2, state: "draft" } }),
      });
      expect(planAuditFix("merge", merge(), both)).toEqual({
        outcome: "refused",
        refusal: { reason: "pending_change", itemId: ITEM_A },
      });
    });
  });

  describe("a fault, not a refusal", () => {
    it("the item that stays is not published at the version the finding names", () => {
      for (const item of [publishedAt(VB2), publishedAt(VB, { archived: true })]) {
        expect(planAuditFix("merge", merge(), items({ [ITEM_B]: item }))).toEqual({
          outcome: "fault",
          fault: "not_at_version",
          itemId: ITEM_B,
        });
      }
    });

    it("an item to archive is not at the version the finding names: another one, a draft, or archived", () => {
      for (const item of [
        publishedAt(VA2),
        inReviewAt(VA2),
        { archived: false, published: null, pending: { id: VA, state: "draft" }, sensitive: null },
        publishedAt(VA, { archived: true }),
      ] satisfies FaqAuditFixItem[]) {
        expect(planAuditFix("merge", merge(), items({ [ITEM_A]: item }))).toEqual({
          outcome: "fault",
          fault: "not_at_version",
          itemId: ITEM_A,
        });
      }
    });

    it("an item that is not the organization's, or that the finding names no version of", () => {
      expect(planAuditFix("merge", merge(), items({ [ITEM_C]: undefined }))).toEqual({
        outcome: "fault",
        fault: "item_not_found",
        itemId: ITEM_C,
      });
      const outside = merge();
      outside.fix = { ...outside.fix!, archive_item_ids: [ITEM_A, OUTSIDE] };
      expect(planAuditFix("merge", outside, items({ [OUTSIDE]: publishedAt(VC) }))).toEqual({
        outcome: "fault",
        fault: "item_not_named",
        itemId: OUTSIDE,
      });
    });
  });
});

describe("auditMergeArchiveIds", () => {
  it("the items a publication archives, each once, in the order of their ids", () => {
    expect(auditMergeArchiveIds([ITEM_C, ITEM_A, ITEM_C.toUpperCase()], ITEM_B)).toEqual([
      ITEM_A,
      ITEM_C,
    ]);
  });

  it("never the item that is published", () => {
    expect(auditMergeArchiveIds([ITEM_B.toUpperCase(), ITEM_A], ITEM_B)).toEqual([ITEM_A]);
  });

  it("a version that is not a merge archives nothing", () => {
    expect(auditMergeArchiveIds(null, ITEM_B)).toEqual([]);
    expect(auditMergeArchiveIds(undefined, ITEM_B)).toEqual([]);
    expect(auditMergeArchiveIds([], ITEM_B)).toEqual([]);
  });
});
