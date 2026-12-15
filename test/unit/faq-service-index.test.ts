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
 * The repository, the database handle, the audit trail, the two functions
 * of `index-sync.ts`, the one of `evaluation-questions.ts` and the one of
 * `evaluation.repository.ts` are replaced by recorders; the real ones run in
 * test/integration/faq-index-sync.test.ts,
 * test/integration/faq-evaluation-questions.test.ts and
 * test/integration/faq-evaluation-runs.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqItemView, FaqVersionRow } from "@/modules/faq/repository.js";

const h = vi.hoisted(() => ({
  /** What happened, in order. */
  events: [] as string[],
  view: null as FaqItemView | null,
  request: null as KnowledgeRequest | null,
  markArgs: [] as unknown[][],
  enqueued: [] as KnowledgeRequest[],
  /** The item's last version ever published, as the repository would find it before the write. */
  lastPublished: null as FaqVersionRow | null,
  usageArgs: [] as unknown[][],
  bumpArgs: [] as unknown[][],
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

function version(id: string, state: FaqVersionRow["state"]): FaqVersionRow {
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
