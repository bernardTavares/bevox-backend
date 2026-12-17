/**
 * Unit — the core both an import and the application of a starter set use
 * to create drafts (src/modules/faq/draft-batch.ts): the candidates read
 * under the organization's lock, inside the transaction; the live questions
 * looked up once; a repeated question skipped, whether the organization
 * already has it or an earlier candidate does; the ceiling counted for the
 * whole batch, and only when something is to be created; the items created
 * with the origin given, version 1 in draft; one audit event, with the
 * action and the payload given, only when something was created, and the
 * reason of a staff caller. The repository and the database handle are
 * stand-ins that record what is called, in order; the real statements run in
 * the integration tests of the import and of the starter sets.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  organizationExists: true,
  live: new Set<string>(),
  active: 0,
  limit: 10,
  items: [] as Array<{ id: string; source: string; createdBy: unknown }>,
  versions: [] as Array<{ itemId: string; number: number; state: string; fields: unknown }>,
  events: [] as Array<{ event: Record<string, unknown>; author: unknown }>,
  lookedUp: [] as string[][],
}));

vi.mock("@/config/env.js", () => ({
  env: () => ({ FAQ_MAX_ITEMS_PER_ORGANIZATION: h.limit }),
}));
vi.mock("@/db/client.js", () => {
  const tx = { tx: true };
  return {
    getDb: () => ({
      async transaction<T>(run: (handle: unknown) => Promise<T>): Promise<T> {
        h.calls.push("begin");
        try {
          const result = await run(tx);
          h.calls.push("commit");
          return result;
        } catch (err) {
          h.calls.push("rollback");
          throw err;
        }
      },
    }),
  };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_db: unknown, event: Record<string, unknown>, author: unknown) => {
    h.calls.push("audit");
    h.events.push({ event, author });
  },
}));
vi.mock("@/modules/faq/repository.js", () => ({
  lockFaqOrganization: async () => {
    h.calls.push("lock");
    return h.organizationExists;
  },
  findLiveFaqQuestionKeys: async (_db: unknown, _org: string, keys: string[]) => {
    h.calls.push("lookup");
    h.lookedUp.push([...keys]);
    return new Set(keys.filter((k) => h.live.has(k)));
  },
  countActiveFaqItems: async () => {
    h.calls.push("count");
    return h.active;
  },
  insertFaqItems: async (
    _db: unknown,
    _org: string,
    rows: Array<{ id: string; source: string; createdBy: unknown }>,
  ) => {
    h.calls.push("items");
    h.items.push(...rows);
  },
  insertFaqVersions: async (
    _db: unknown,
    _org: string,
    rows: Array<{ itemId: string; number: number; state: string; fields: unknown }>,
  ) => {
    h.calls.push("versions");
    h.versions.push(...rows);
  },
}));

import { createDraftItems, type FaqDraftCandidate } from "@/modules/faq/draft-batch.js";
import type { FaqCaller } from "@/modules/faq/policy.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ad000";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099ad001";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099ad002";

const USER: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: () => true,
  reason: null,
};
const STAFF: FaqCaller = {
  author: { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" },
  atLeast: () => true,
  reason: "  Example reason  ",
};

function candidate(question: string, answer: string | null = null): FaqDraftCandidate {
  return {
    questionKey: question.trim().toLowerCase(),
    input: { question, answer, category: null, keywords: [], sensitive: false },
  };
}

const SUNDAY = candidate("Do you open on Sundays?", "From seven to noon.");
const CROISSANT = candidate("Do you sell croissants?", "Every morning.");
const PARKING = candidate("Is there parking?");

function batch(source: "import" | "preset", candidates: FaqDraftCandidate[], load?: () => void) {
  return {
    source,
    load: async () => {
      h.calls.push("load");
      load?.();
      return candidates;
    },
    event: (done: { created: number; skipped: number; itemIds: string[] }) => ({
      entityType: `entity_${source}`,
      entityId: source === "preset" ? "set-id" : null,
      action: `action.${source}`,
      after: { created: done.created, skipped: done.skipped, item_ids: done.itemIds },
    }),
  };
}

async function rejection(promise: Promise<unknown>): Promise<{ code?: string }> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as { code?: string },
  );
}

beforeEach(() => {
  h.calls = [];
  h.organizationExists = true;
  h.live = new Set();
  h.active = 0;
  h.limit = 10;
  h.items = [];
  h.versions = [];
  h.events = [];
  h.lookedUp = [];
});

describe("createDraftItems", () => {
  it("reads the candidates under the lock, looks the questions up once, creates and records, in that order", async () => {
    const done = await createDraftItems(ORG, USER, batch("preset", [SUNDAY, CROISSANT]));
    expect(h.calls).toEqual([
      "begin",
      "lock",
      "load",
      "lookup",
      "count",
      "items",
      "versions",
      "audit",
      "commit",
    ]);
    expect(h.lookedUp).toEqual([[SUNDAY.questionKey, CROISSANT.questionKey]]);
    expect(done.created).toBe(2);
    expect(done.skipped).toBe(0);
    expect(done.outcomes.map((o) => o.outcome)).toEqual(["created", "created"]);
    expect(done.itemIds).toEqual(done.outcomes.map((o) => o.itemId));
  });

  it("creates the items with the origin given, the caller as author, version 1 in draft", async () => {
    for (const source of ["import", "preset"] as const) {
      h.items = [];
      h.versions = [];
      await createDraftItems(ORG, USER, batch(source, [SUNDAY]));
      expect(h.items).toEqual([
        { id: expect.any(String), source, createdBy: { type: "user", id: USER_ID } },
      ]);
      expect(h.versions).toEqual([
        expect.objectContaining({
          itemId: h.items[0]!.id,
          number: 1,
          state: "draft",
          fields: {
            question: SUNDAY.input.question,
            questionKey: SUNDAY.questionKey,
            answer: SUNDAY.input.answer,
            category: null,
            keywords: [],
            sensitive: false,
          },
        }),
      ]);
    }
  });

  it("skips a question the organization already has live, and one an earlier candidate has", async () => {
    h.live = new Set([SUNDAY.questionKey]);
    const done = await createDraftItems(
      ORG,
      USER,
      batch("import", [SUNDAY, CROISSANT, candidate("do you sell croissants?"), PARKING]),
    );
    expect(done.outcomes.map((o) => o.outcome)).toEqual([
      "skipped_duplicate",
      "created",
      "skipped_duplicate",
      "created",
    ]);
    expect(done.outcomes.map((o) => o.itemId === null)).toEqual([true, false, true, false]);
    expect(done).toMatchObject({ created: 2, skipped: 2 });
    // A key repeated in the batch is looked up once.
    expect(h.lookedUp[0]).toEqual([SUNDAY.questionKey, CROISSANT.questionKey, PARKING.questionKey]);
    expect(h.items).toHaveLength(2);
  });

  it("writes the one event with the action and the payload given, by the caller", async () => {
    const done = await createDraftItems(ORG, USER, batch("preset", [SUNDAY, CROISSANT]));
    expect(h.events).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "entity_preset",
          entityId: "set-id",
          action: "action.preset",
          reason: null,
          before: null,
          after: { created: 2, skipped: 0, item_ids: done.itemIds },
        },
        author: USER.author,
      },
    ]);
  });

  it("a staff caller's reason goes with the event, trimmed", async () => {
    await createDraftItems(ORG, STAFF, batch("import", [SUNDAY]));
    expect(h.events[0]!.event["reason"]).toBe("Example reason");
    expect(h.events[0]!.author).toEqual(STAFF.author);
    expect(h.items[0]!.createdBy).toEqual({ type: "staff", id: STAFF_ID });
  });

  it("with nothing to create: no count, no write, no event", async () => {
    h.live = new Set([SUNDAY.questionKey]);
    const done = await createDraftItems(ORG, USER, batch("preset", [SUNDAY]));
    expect(done).toEqual({
      created: 0,
      skipped: 1,
      outcomes: [{ outcome: "skipped_duplicate", itemId: null }],
      itemIds: [],
    });
    expect(h.calls).toEqual(["begin", "lock", "load", "lookup", "commit"]);
    const empty = await createDraftItems(ORG, USER, batch("preset", []));
    expect(empty).toEqual({ created: 0, skipped: 0, outcomes: [], itemIds: [] });
  });

  it("the ceiling is counted for the whole batch, and refuses it all", async () => {
    h.limit = 3;
    h.active = 2;
    const err = await rejection(createDraftItems(ORG, USER, batch("preset", [SUNDAY, CROISSANT])));
    expect(err).toMatchObject({ code: "FAQ_ITEM_LIMIT", details: { limit: 3 } });
    expect(h.items).toEqual([]);
    expect(h.events).toEqual([]);
    expect(h.calls.at(-1)).toBe("rollback");
    // Exactly at the ceiling is accepted.
    h.active = 1;
    const done = await createDraftItems(ORG, USER, batch("preset", [SUNDAY, CROISSANT]));
    expect(done.created).toBe(2);
  });

  it("an organization that does not exist is NOT_FOUND, before the candidates are read", async () => {
    h.organizationExists = false;
    const err = await rejection(createDraftItems(ORG, USER, batch("import", [SUNDAY])));
    expect(err.code).toBe("NOT_FOUND");
    expect(h.calls).toEqual(["begin", "lock", "rollback"]);
  });

  it("a refusal while the candidates are read rolls everything back", async () => {
    const err = await rejection(
      createDraftItems(
        ORG,
        USER,
        batch("preset", [SUNDAY], () => {
          throw Object.assign(new Error("gone"), { code: "NOT_FOUND" });
        }),
      ),
    );
    expect(err.code).toBe("NOT_FOUND");
    expect(h.calls).toEqual(["begin", "lock", "load", "rollback"]);
  });
});
