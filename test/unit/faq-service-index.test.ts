/**
 * Unit — where the FAQ service (src/modules/faq/service.ts) tells the search
 * copy that what is published changed: `markIndexPending` inside the write's
 * transaction, after the revision's step, and `enqueueIndexRequest` after the
 * commit; on publish, archive, a discarded change that archives the item and
 * unarchive, and on nothing else.
 *
 * And where it hands a question to the evaluation: a publication takes the
 * organization's FAQ lock before the item's, and the first publication of an
 * item that came from use calls `addUsageQuestion` inside the transaction.
 *
 * And where it tells the evaluation that what is published is another
 * content: `bumpFaqContentVersion` inside the write's transaction, once per
 * item written, on a publication and on an archiving of an item that has a
 * published version, and on nothing else.
 *
 * And where it hands a change to the evaluation: the confirmation a
 * publication may need is asked for after the item is read and before
 * anything is written; the promotion of a round is planned before the
 * content version is raised and applied after it; and a submit starts its
 * review round after its commit, unless the caller says it does that itself.
 * What those do is checked in test/unit/faq-evaluation-review.test.ts.
 *
 * And where it tells the auditor: every transition, in its transaction,
 * after its writes and before its audit event, hands the item as the action
 * left it to what makes findings outdated; a save does not. What becomes
 * outdated is checked in test/unit/faq-audit-outdating.test.ts.
 *
 * The repository, the database handle, the audit trail, the two functions
 * of `index-sync.ts`, the one of `evaluation-questions.ts`, the one of
 * `evaluation.repository.ts`, the four of `evaluation-review.ts` and the
 * statement of the auditor's repository are replaced by recorders; the real
 * ones run in
 * test/integration/faq-index-sync.test.ts,
 * test/integration/faq-evaluation-questions.test.ts,
 * test/integration/faq-evaluation-runs.test.ts and
 * test/integration/faq-evaluation-review.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqItemView, FaqVersionView } from "@/modules/faq/repository.js";

const h = vi.hoisted(() => ({
  /** What happened, in order. */
  events: [] as string[],
  view: null as FaqItemView | null,
  request: null as KnowledgeRequest | null,
  markArgs: [] as unknown[][],
  enqueued: [] as KnowledgeRequest[],
  /** The item's last version ever published, as the repository would find it before the write. */
  lastPublished: null as FaqVersionView | null,
  usageArgs: [] as unknown[][],
  bumpArgs: [] as unknown[][],
  /** What the stand-ins of `evaluation-review.ts` were called with. */
  confirmArgs: [] as unknown[][],
  planArgs: [] as unknown[][],
  promoteArgs: [] as unknown[][],
  reviewArgs: [] as unknown[][],
  /** What planning a promotion hands back: null when there is none to make. */
  promotion: null as unknown,
  /** What the statement that makes findings outdated was called with. */
  outdateArgs: [] as unknown[],
}));

vi.mock("@/config/env.js", () => ({ env: () => ({ FAQ_MAX_ITEMS_PER_ORGANIZATION: 2000 }) }));
vi.mock("@/db/client.js", () => {
  const handle = {
    marker: "tx",
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async () => {
    h.events.push("audit");
  },
}));
vi.mock("@/modules/faq/index-sync.js", () => ({
  markIndexPending: async (...args: unknown[]) => {
    h.events.push("mark");
    h.markArgs.push(args);
    return h.request;
  },
  enqueueIndexRequest: async (request: KnowledgeRequest) => {
    h.events.push("enqueue");
    h.enqueued.push(request);
  },
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  addUsageQuestion: async (...args: unknown[]) => {
    h.events.push("usage-question");
    h.usageArgs.push(args);
    return true;
  },
}));
vi.mock("@/modules/faq/evaluation.repository.js", () => ({
  bumpFaqContentVersion: async (...args: unknown[]) => {
    h.events.push("bump-content-version");
    h.bumpArgs.push(args);
    return 1;
  },
}));
vi.mock("@/modules/faq/evaluation-review.js", () => ({
  confirmPublication: async (...args: unknown[]) => {
    h.events.push("confirm-publication");
    h.confirmArgs.push(args);
    return null;
  },
  planRoundPromotion: async (...args: unknown[]) => {
    h.events.push("plan-promotion");
    h.planArgs.push(args);
    return h.promotion;
  },
  promoteRound: async (...args: unknown[]) => {
    h.events.push("promote-round");
    h.promoteArgs.push(args);
    return true;
  },
  reviewSubmitted: async (...args: unknown[]) => {
    h.events.push("review-submitted");
    h.reviewArgs.push(args);
    // As the real one when nothing was recorded: the item as it was submitted.
    return args[1];
  },
}));
vi.mock("@/modules/faq/audit.repository.js", () => ({
  outdateFaqAuditFindings: async (_tx: unknown, v: unknown) => {
    h.events.push("outdate-findings");
    h.outdateArgs.push(v);
    return 0;
  },
}));
vi.mock("@/modules/faq/repository.js", () => {
  const recorded =
    (name: string, value: unknown = undefined) =>
    async () => {
      h.events.push(name);
      return value;
    };
  return {
    isFaqId: () => true,
    readFaqItem: async () => h.view,
    lockFaqOrganization: recorded("lock-organization", true),
    countActiveFaqItems: async () => 0,
    maxFaqVersionNumber: async () => 1,
    lastPublishedFaqVersion: async () => {
      h.events.push("last-published");
      return h.lastPublished;
    },
    insertFaqVersion: recorded("insert-version"),
    updateFaqDraftVersion: recorded("update-draft", true),
    setFaqVersionState: recorded("set-version-state"),
    archiveFaqItemRow: recorded("archive-item"),
    unarchiveFaqItemRow: recorded("unarchive-item"),
    touchFaqItem: recorded("touch"),
  };
});

import { getDb } from "@/db/client.js";
import { saveItem, transitionItem } from "@/modules/faq/service.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099d0000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099d0001";
const V1 = "01890a5d-ac96-774b-bcce-b302099d0002";
const V2 = "01890a5d-ac96-774b-bcce-b302099d0003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099d0004";
const AT = new Date("2026-02-01T08:00:00.000Z");

const ADMIN: FaqCaller = {
  author: { kind: "user", userId: null },
  atLeast: () => true,
  reason: null,
};

const REQUEST_TO_SEND: KnowledgeRequest = {
  request_id: REQUEST,
  organization_id: ORG,
  kind: "index.delete",
  payload: { item_id: ITEM, revision: 4 },
};

function version(id: string, state: FaqVersionView["state"]): FaqVersionView {
  return {
    id,
    item_id: ITEM,
    organization_id: ORG,
    number: id === V1 ? 1 : 2,
    state,
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: "We open at nine.",
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: state === "published" ? AT : null,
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
  };
}

/** The item as the service reads it, before and after (the stand-in does not change it). */
function setView(opts: {
  archived?: boolean;
  published?: boolean;
  pending?: "draft" | "in_review" | null;
  source?: FaqItemView["item"]["source"];
}): void {
  const published = opts.published ? version(V1, "published") : null;
  const pending = opts.pending ? version(V2, opts.pending) : null;
  h.view = {
    item: {
      id: ITEM,
      organization_id: ORG,
      source: opts.source ?? "form",
      archived_at: opts.archived ? AT : null,
      archived_by_type: null,
      archived_by_id: null,
      revision: 3,
      created_by_type: "user",
      created_by_id: null,
      created_at: AT,
      updated_at: AT,
      index_state: "not_indexed",
      index_request_id: null,
      index_requested_at: null,
      index_attempts: 0,
      index_error: null,
      indexed_version_id: null,
      indexed_at: null,
      asked_count: 0,
      last_asked_at: null,
    },
    published,
    pending,
    latest: pending ?? published ?? version(V1, "superseded"),
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  };
}

beforeEach(() => {
  h.events.length = 0;
  h.markArgs.length = 0;
  h.enqueued.length = 0;
  h.view = null;
  h.request = REQUEST_TO_SEND;
  h.lastPublished = null;
  h.usageArgs.length = 0;
  h.bumpArgs.length = 0;
  h.confirmArgs.length = 0;
  h.planArgs.length = 0;
  h.promoteArgs.length = 0;
  h.reviewArgs.length = 0;
  h.promotion = null;
  h.outdateArgs.length = 0;
});

describe("a write that changes what is published", () => {
  const cases = [
    ["publish", { pending: "draft" }],
    ["publish", { published: true, pending: "in_review" }],
    ["archive", { published: true }],
    ["archive", { pending: "draft" }],
    ["discard_change", { pending: "draft" }],
    ["unarchive", { archived: true }],
  ] as const;

  for (const [action, state] of cases) {
    it(`${action} of ${JSON.stringify(state)}: marks inside the transaction, enqueues after the commit`, async () => {
      setView(state);

      const view = await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(view).toBe(h.view);
      expect(h.markArgs).toEqual([[getDb(), ORG, ITEM]]);
      expect(h.enqueued).toEqual([REQUEST_TO_SEND]);
      const order = (name: string) => h.events.indexOf(name);
      // After the revision's step, so the request carries the new revision.
      expect(order("touch")).toBeGreaterThan(order("begin"));
      expect(order("mark")).toBeGreaterThan(order("touch"));
      expect(order("audit")).toBeGreaterThan(order("mark"));
      expect(order("commit")).toBeGreaterThan(order("audit"));
      expect(order("enqueue")).toBeGreaterThan(order("commit"));
      expect(h.events.filter((e) => e === "mark" || e === "enqueue")).toEqual(["mark", "enqueue"]);
    });
  }

  it("enqueues nothing when the mark has nothing to send", async () => {
    setView({ pending: "draft" });
    h.request = null;

    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    expect(h.events).toContain("mark");
    expect(h.events).not.toContain("enqueue");
  });
});

describe("a write that leaves what is published as it is", () => {
  const cases = [
    ["submit", { pending: "draft" }],
    ["submit", { published: true, pending: "draft" }],
    ["return_to_draft", { pending: "in_review" }],
    // The pending change of a published item is discarded: the published version stays.
    ["discard_change", { published: true, pending: "draft" }],
  ] as const;

  for (const [action, state] of cases) {
    it(`${action} of ${JSON.stringify(state)}: no mark, no enqueue`, async () => {
      setView(state);

      await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(h.events).toContain("commit");
      expect(h.events).not.toContain("mark");
      expect(h.events).not.toContain("enqueue");
    });
  }

  it("a save: no mark, no enqueue", async () => {
    setView({ published: true });

    await saveItem(ORG, ITEM, 3, { answer: "We open at ten." }, ADMIN);

    expect(h.events).toContain("touch");
    expect(h.events).toContain("commit");
    expect(h.events).not.toContain("mark");
    expect(h.events).not.toContain("enqueue");
  });
});

describe("a write that is refused", () => {
  it("a stale revision: nothing marked, nothing enqueued", async () => {
    setView({ pending: "draft" });

    await expect(transitionItem(ORG, ITEM, "publish", 2, ADMIN)).rejects.toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
    });

    // A publication takes the organization's lock before it reads the item.
    expect(h.events).toEqual(["begin", "lock-organization", "rollback"]);
  });
});

describe("the organization's FAQ lock", () => {
  it("is taken by a publication and by an unarchive, before the item is read", async () => {
    setView({ pending: "draft" });
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    expect(h.events.slice(0, 2)).toEqual(["begin", "lock-organization"]);

    h.events.length = 0;
    setView({ archived: true });
    await transitionItem(ORG, ITEM, "unarchive", 3, ADMIN);
    expect(h.events.slice(0, 2)).toEqual(["begin", "lock-organization"]);
  });

  it("is not taken by the other transitions, nor by a save", async () => {
    const cases = [
      ["submit", { pending: "draft" }],
      ["return_to_draft", { pending: "in_review" }],
      ["discard_change", { published: true, pending: "draft" }],
      ["archive", { published: true }],
    ] as const;
    for (const [action, state] of cases) {
      h.events.length = 0;
      setView(state);
      await transitionItem(ORG, ITEM, action, 3, ADMIN);
      expect(h.events, action).not.toContain("lock-organization");
    }
    h.events.length = 0;
    setView({ published: true });
    await saveItem(ORG, ITEM, 3, { answer: "We open at ten." }, ADMIN);
    expect(h.events).not.toContain("lock-organization");
  });
});

describe("the first publication of an item that came from use", () => {
  it("hands its question to the evaluation, inside the transaction, once it is published", async () => {
    setView({ source: "usage", pending: "in_review" });

    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    // The question of the version that was published, and the item it is about.
    expect(h.usageArgs).toEqual([
      [getDb(), ORG, { itemId: ITEM, text: "What are your opening hours?" }],
    ]);
    const order = (name: string) => h.events.indexOf(name);
    expect(order("lock-organization")).toBeGreaterThan(order("begin"));
    // Whether it is the first one is read before the version becomes published.
    expect(order("last-published")).toBeGreaterThan(order("lock-organization"));
    expect(order("set-version-state")).toBeGreaterThan(order("last-published"));
    expect(order("usage-question")).toBeGreaterThan(order("set-version-state"));
    expect(order("commit")).toBeGreaterThan(order("usage-question"));
    expect(h.events.filter((e) => e === "usage-question")).toHaveLength(1);
  });

  it("an item of any other source hands nothing, and does not even look", async () => {
    for (const source of ["form", "import", "preset"] as const) {
      h.events.length = 0;
      setView({ source, pending: "draft" });

      await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

      expect(h.events, source).toContain("commit");
      expect(h.events, source).not.toContain("last-published");
      expect(h.events, source).not.toContain("usage-question");
    }
    expect(h.usageArgs).toEqual([]);
  });

  it("a later publication hands nothing: the change of a published item, or one that was published once", async () => {
    // A change to an item that is published.
    setView({ source: "usage", published: true, pending: "in_review" });
    h.lastPublished = version(V1, "published");
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    expect(h.events).toContain("commit");

    // Published once, archived, brought back and published again.
    h.events.length = 0;
    setView({ source: "usage", pending: "draft" });
    h.lastPublished = version(V1, "superseded");
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    expect(h.events).toContain("commit");

    expect(h.usageArgs).toEqual([]);
  });

  it("no other transition of such an item hands anything", async () => {
    const cases = [
      ["submit", { pending: "draft" }],
      ["return_to_draft", { pending: "in_review" }],
      ["archive", { pending: "in_review" }],
      ["discard_change", { pending: "in_review" }],
    ] as const;
    for (const [action, state] of cases) {
      setView({ source: "usage", ...state });
      await transitionItem(ORG, ITEM, action, 3, ADMIN);
    }
    expect(h.usageArgs).toEqual([]);
  });

  it("when the question cannot be handed over the publication is undone", async () => {
    setView({ source: "usage", pending: "in_review" });
    h.lastPublished = null;
    const failing = vi.spyOn(h.usageArgs, "push").mockImplementationOnce(() => {
      throw new Error("the database is not there");
    });

    await expect(transitionItem(ORG, ITEM, "publish", 3, ADMIN)).rejects.toThrow(
      "the database is not there",
    );

    failing.mockRestore();
    expect(h.events).toContain("rollback");
    expect(h.events).not.toContain("commit");
    expect(h.events).not.toContain("enqueue");
  });
});

describe("the content version of what is published", () => {
  const bumps = () => h.events.filter((e) => e === "bump-content-version");

  it("a publication adds to it, inside the transaction: the first one, and one that replaces what was published", async () => {
    for (const state of [
      { pending: "draft" },
      { pending: "in_review" },
      { published: true, pending: "draft" },
      { published: true, pending: "in_review" },
    ] as const) {
      h.events.length = 0;
      h.bumpArgs.length = 0;
      setView(state);

      await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

      const label = JSON.stringify(state);
      // Once per item written, with the transaction's own handle.
      expect(h.bumpArgs, label).toEqual([[getDb(), ORG]]);
      const order = (name: string) => h.events.indexOf(name);
      expect(order("bump-content-version"), label).toBeGreaterThan(order("set-version-state"));
      expect(order("commit"), label).toBeGreaterThan(order("bump-content-version"));
    }
  });

  it("an archiving of an item that has a published version adds to it", async () => {
    for (const state of [{ published: true }, { published: true, pending: "draft" }] as const) {
      h.events.length = 0;
      h.bumpArgs.length = 0;
      setView(state);

      await transitionItem(ORG, ITEM, "archive", 3, ADMIN);

      expect(h.bumpArgs, JSON.stringify(state)).toEqual([[getDb(), ORG]]);
      expect(h.events.indexOf("commit")).toBeGreaterThan(h.events.indexOf("bump-content-version"));
    }
  });

  it("an archiving of an item with nothing published does not", async () => {
    for (const pending of ["draft", "in_review"] as const) {
      h.events.length = 0;
      setView({ pending });

      await transitionItem(ORG, ITEM, "archive", 3, ADMIN);

      expect(h.events).toContain("commit");
      expect(bumps(), pending).toEqual([]);
    }
  });

  it("no other transition does: submit, return to draft, discard, unarchive", async () => {
    const cases = [
      ["submit", { pending: "draft" }],
      ["submit", { published: true, pending: "draft" }],
      ["return_to_draft", { pending: "in_review" }],
      ["return_to_draft", { published: true, pending: "in_review" }],
      // The published version stays in force.
      ["discard_change", { published: true, pending: "draft" }],
      // The item is archived, and it never had anything published.
      ["discard_change", { pending: "draft" }],
      // It gives a draft back: nothing is published by it.
      ["unarchive", { archived: true }],
    ] as const;
    for (const [action, state] of cases) {
      h.events.length = 0;
      setView(state);

      await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(h.events, action).toContain("commit");
      expect(bumps(), `${action} ${JSON.stringify(state)}`).toEqual([]);
    }
  });

  it("a save does not, of a draft nor of a published item", async () => {
    for (const state of [{ pending: "draft" }, { published: true }] as const) {
      h.events.length = 0;
      setView(state);

      await saveItem(ORG, ITEM, 3, { answer: "We open at ten." }, ADMIN);

      expect(h.events).toContain("commit");
      expect(bumps(), JSON.stringify(state)).toEqual([]);
    }
  });

  it("a write that is refused adds nothing", async () => {
    setView({ pending: "draft" });
    await expect(transitionItem(ORG, ITEM, "publish", 2, ADMIN)).rejects.toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
    });
    expect(bumps()).toEqual([]);
  });

  it("when it cannot be written the publication is undone, and nothing is sent to the search copy", async () => {
    setView({ pending: "draft" });
    const failing = vi.spyOn(h.bumpArgs, "push").mockImplementationOnce(() => {
      throw new Error("the database is not there");
    });

    await expect(transitionItem(ORG, ITEM, "publish", 3, ADMIN)).rejects.toThrow(
      "the database is not there",
    );

    failing.mockRestore();
    expect(h.events).toContain("rollback");
    expect(h.events).not.toContain("commit");
    expect(h.events).not.toContain("enqueue");
  });

  it("touches no item: the item's revision is the write's own, added once", async () => {
    setView({ pending: "draft" });
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    expect(h.events.filter((e) => e === "touch")).toHaveLength(1);
    // The version is the organization's: the item is not named to it.
    expect(h.bumpArgs[0]).toHaveLength(2);
  });
});

describe("the evaluation of a change", () => {
  const order = (name: string) => h.events.indexOf(name);

  it("a publication asks whether it may go on once the item is read, and before anything is written", async () => {
    // An item that came from use: its publication also looks at what was published before.
    setView({ source: "usage", pending: "in_review" });

    await transitionItem(ORG, ITEM, "publish", 3, ADMIN, { confirmEvaluation: true });

    // The version being published, as it was read under the lock, and the confirmation.
    expect(h.confirmArgs).toEqual([[getDb(), ORG, h.view!.pending, true]]);
    expect(order("confirm-publication")).toBeGreaterThan(order("lock-organization"));
    for (const write of ["last-published", "set-version-state", "touch", "mark", "audit"]) {
      expect(order(write), write).toBeGreaterThan(order("confirm-publication"));
    }
  });

  it("without the confirmation, or with it false, none is handed over", async () => {
    setView({ pending: "draft" });
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN, { confirmEvaluation: false });
    expect(h.confirmArgs.map((args) => args[3])).toEqual([false, false]);
  });

  it("a refusal of the item's own comes first: the evaluation is not even asked", async () => {
    setView({ pending: "draft" });
    await expect(transitionItem(ORG, ITEM, "publish", 2, ADMIN)).rejects.toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
    });
    expect(h.events).not.toContain("confirm-publication");
  });

  it("no other transition asks", async () => {
    const cases = [
      ["submit", { pending: "draft" }],
      ["return_to_draft", { pending: "in_review" }],
      ["discard_change", { published: true, pending: "draft" }],
      ["archive", { published: true }],
      ["unarchive", { archived: true }],
    ] as const;
    for (const [action, state] of cases) {
      setView(state);
      await transitionItem(ORG, ITEM, action, 3, ADMIN, { confirmEvaluation: true });
    }
    expect(h.confirmArgs).toEqual([]);
  });

  it("a publication plans the promotion of its round before the content version is raised, and applies it after", async () => {
    setView({ published: true, pending: "in_review" });
    h.promotion = { planned: true };

    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    expect(h.planArgs).toEqual([[getDb(), ORG, h.view!.pending]]);
    // With what was planned, and the content version the publication's step gave.
    expect(h.promoteArgs).toEqual([[getDb(), ORG, { planned: true }, 1]]);
    expect(order("plan-promotion")).toBeLessThan(order("bump-content-version"));
    expect(order("bump-content-version")).toBeLessThan(order("promote-round"));
    expect(order("promote-round")).toBeLessThan(order("commit"));
  });

  it("with nothing planned nothing is promoted; an archiving plans nothing", async () => {
    setView({ pending: "draft" });
    await transitionItem(ORG, ITEM, "publish", 3, ADMIN);
    expect(h.events).toContain("plan-promotion");
    expect(h.events).not.toContain("promote-round");

    h.events.length = 0;
    setView({ published: true });
    await transitionItem(ORG, ITEM, "archive", 3, ADMIN);
    expect(h.events).toContain("bump-content-version");
    expect(h.events).not.toContain("plan-promotion");
  });

  it("a submit hands its change to the review after its commit, by its caller, and answers what that hands back", async () => {
    setView({ published: true, pending: "draft" });

    const view = await transitionItem(ORG, ITEM, "submit", 3, ADMIN);

    expect(h.reviewArgs).toEqual([[ORG, h.view, { type: "user", id: null }]]);
    expect(order("review-submitted")).toBeGreaterThan(order("commit"));
    expect(view).toBe(h.view);
  });

  it("a submit whose caller starts the rounds itself hands nothing; no other transition does", async () => {
    setView({ pending: "draft" });
    await transitionItem(ORG, ITEM, "submit", 3, ADMIN, { deferReview: true });
    const cases = [
      ["return_to_draft", { pending: "in_review" }],
      ["discard_change", { published: true, pending: "draft" }],
      ["publish", { pending: "in_review" }],
      ["archive", { published: true }],
      ["unarchive", { archived: true }],
    ] as const;
    for (const [action, state] of cases) {
      setView(state);
      await transitionItem(ORG, ITEM, action, 3, ADMIN);
    }
    expect(h.reviewArgs).toEqual([]);
  });

  it("a submit that is refused hands nothing", async () => {
    setView({ pending: "in_review" });
    await expect(transitionItem(ORG, ITEM, "submit", 3, ADMIN)).rejects.toMatchObject({
      code: "FAQ_INVALID_STATE",
    });
    expect(h.reviewArgs).toEqual([]);
  });
});

describe("what the auditor found about the item", () => {
  const cases = [
    ["submit", { pending: "draft" }, null],
    // The version that left review: its ignored findings go with it.
    ["return_to_draft", { pending: "in_review" }, V2],
    ["discard_change", { published: true, pending: "draft" }, null],
    ["publish", { pending: "in_review" }, null],
    ["archive", { published: true }, null],
    ["unarchive", { archived: true }, null],
  ] as const;

  for (const [action, state, leftReview] of cases) {
    it(`${action}: is looked at in the transaction, after the writes and before the audit event`, async () => {
      setView(state);

      await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(h.outdateArgs).toHaveLength(1);
      expect(h.outdateArgs[0]).toMatchObject({
        organizationId: ORG,
        itemId: ITEM,
        leftReviewVersionId: leftReview,
      });
      const order = (name: string) => h.events.indexOf(name);
      expect(order("outdate-findings")).toBeGreaterThan(order("touch"));
      expect(order("audit")).toBeGreaterThan(order("outdate-findings"));
      expect(order("commit")).toBeGreaterThan(order("audit"));
    });
  }

  it("the audited version handed over is the one of the item as it is read after the writes", async () => {
    // Published, with a pending change: what a report reads is the published version.
    setView({ published: true, pending: "draft" });
    await transitionItem(ORG, ITEM, "submit", 3, ADMIN);
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: V1, leftReviewVersionId: null },
    ]);

    // Never published, in review: its version in review.
    h.outdateArgs.length = 0;
    setView({ pending: "in_review" });
    await transitionItem(ORG, ITEM, "return_to_draft", 3, ADMIN);
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: V2, leftReviewVersionId: V2 },
    ]);

    // Archived (the stand-in reads the item the same before and after): none.
    h.outdateArgs.length = 0;
    setView({ archived: true });
    await transitionItem(ORG, ITEM, "unarchive", 3, ADMIN);
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: null, leftReviewVersionId: null },
    ]);
  });

  it("a save is not: it never changes which text of an item a report is about", async () => {
    setView({ published: true });

    await saveItem(ORG, ITEM, 3, { answer: "We open at ten." }, ADMIN);

    expect(h.events).toContain("commit");
    expect(h.events).not.toContain("outdate-findings");
  });

  it("a refused transition is not", async () => {
    setView({ pending: "draft" });

    await expect(transitionItem(ORG, ITEM, "publish", 2, ADMIN)).rejects.toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
    });

    expect(h.outdateArgs).toEqual([]);
  });
});
