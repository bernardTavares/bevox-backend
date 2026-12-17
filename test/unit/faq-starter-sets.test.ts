/**
 * Unit — the service of the FAQ starter sets (src/modules/faq/starter-sets.ts):
 * the list with its filters and its page, the read of one set, a creation
 * and a change. The repository is replaced by a store in memory and the
 * database handle by one whose transaction puts the store back as it was
 * when the work fails, so "nothing is written" can be checked. The real
 * statements run in test/integration/faq-starter-sets.test.ts.
 *
 * Checked: a creation writes the set at revision 1, its items in order and
 * one `created` log row (the staff id, the reason, nothing before, the set
 * and its items after); each field of a change, the items replaced as a
 * whole, the revision stepped, who changed it and when; a change that
 * changes nothing writes nothing and answers the set as it is; a stale
 * revision is 409 `FAQ_VERSION_CONFLICT` with the current revision; an
 * unknown set is 404; a refused item writes nothing; the limit of items
 * comes from `FAQ_IMPORT_MAX_ITEMS`. Nothing touches an organization or the
 * audit trail.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface StoredSet {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  active: boolean;
  revision: number;
  created_by_staff_id: string;
  updated_by_staff_id: string;
  created_at: Date;
  updated_at: Date;
}
interface StoredItem {
  set_id: string;
  position: number;
  question: string;
  question_key: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}
interface StoredChange {
  set_id: string;
  action: string;
  actor_staff_id: string;
  reason: string;
  before: unknown;
  after: unknown;
  at: Date;
}

const h = vi.hoisted(() => ({
  sets: [] as StoredSet[],
  items: [] as StoredItem[],
  changes: [] as StoredChange[],
  /** What happened, in order. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  env: { FAQ_IMPORT_MAX_ITEMS: 500 },
  pages: [] as Array<{ filters: unknown; page: number; perPage: number }>,
}));

function failOnce(name: string): void {
  if (h.failing === name) {
    h.failing = null;
    throw new Error(`the database is not there (${name})`);
  }
}

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: () => {
    throw new Error("a starter set never writes the audit trail");
  },
}));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = structuredClone({ sets: h.sets, items: h.items, changes: h.changes });
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.sets = before.sets;
        h.items = before.items;
        h.changes = before.changes;
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/modules/faq/starter-sets.repository.js", () => {
  const itemsOf = (setId: string) =>
    h.items
      .filter((i) => i.set_id === setId)
      .sort((a, b) => a.position - b.position)
      .map((i) => ({
        position: i.position,
        question: i.question,
        answer: i.answer,
        category: i.category,
        keywords: [...i.keywords],
        sensitive: i.sensitive,
      }));
  return {
    listStarterSetsPage: async (
      _db: unknown,
      filters: { active?: boolean; niche?: string },
      page: number,
      perPage: number,
    ) => {
      h.pages.push({ filters, page, perPage });
      const matching = h.sets
        .filter((s) => filters.active === undefined || s.active === filters.active)
        .filter(
          (s) =>
            filters.niche === undefined ||
            s.niche.trim().toLowerCase() === filters.niche.trim().toLowerCase(),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      const rows = matching.slice((page - 1) * perPage, page * perPage).map((s) => ({
        id: s.id,
        name: s.name,
        niche: s.niche,
        language: s.language,
        description: s.description,
        active: s.active,
        revision: s.revision,
        item_count: itemsOf(s.id).length,
        created_at: s.created_at,
        updated_at: s.updated_at,
      }));
      return { rows, total: matching.length };
    },
    getStarterSet: async (_db: unknown, id: string, options: { forUpdate?: boolean } = {}) => {
      h.events.push(options.forUpdate ? `lock:${id}` : `read:${id}`);
      const found = h.sets.find((s) => s.id === id);
      return found ? structuredClone(found) : null;
    },
    listStarterSetItems: async (_db: unknown, setId: string) => itemsOf(setId),
    insertStarterSet: async (
      _db: unknown,
      input: {
        id: string;
        fields: Omit<StoredSet, "id" | "revision" | `${string}_at` | `${string}_staff_id`>;
        actorStaffId: string;
        at: Date;
      },
    ) => {
      failOnce("insertStarterSet");
      h.events.push("insert-set");
      const row: StoredSet = {
        id: input.id,
        ...input.fields,
        revision: 1,
        created_by_staff_id: input.actorStaffId,
        updated_by_staff_id: input.actorStaffId,
        created_at: input.at,
        updated_at: input.at,
      };
      h.sets.push(row);
      return structuredClone(row);
    },
    updateStarterSet: async (
      _db: unknown,
      input: { id: string; fields: Partial<StoredSet>; actorStaffId: string; at: Date },
    ) => {
      failOnce("updateStarterSet");
      h.events.push("update-set");
      const row = h.sets.find((s) => s.id === input.id)!;
      Object.assign(row, input.fields, {
        revision: row.revision + 1,
        updated_by_staff_id: input.actorStaffId,
        updated_at: input.at,
      });
      return structuredClone(row);
    },
    deleteStarterSetItems: async (_db: unknown, setId: string) => {
      h.events.push("delete-items");
      h.items = h.items.filter((i) => i.set_id !== setId);
    },
    insertStarterSetItems: async (
      _db: unknown,
      setId: string,
      items: Array<Omit<StoredItem, "set_id" | "question_key"> & { questionKey: string }>,
    ) => {
      failOnce("insertStarterSetItems");
      h.events.push(`insert-items:${items.length}`);
      for (const item of items) {
        if (h.items.some((i) => i.set_id === setId && i.position === item.position)) {
          throw new Error("unique position");
        }
        h.items.push({
          set_id: setId,
          position: item.position,
          question: item.question,
          question_key: item.questionKey,
          answer: item.answer,
          category: item.category,
          keywords: [...item.keywords],
          sensitive: item.sensitive,
        });
      }
    },
    insertStarterSetChange: async (
      _db: unknown,
      input: {
        setId: string;
        action: string;
        actorStaffId: string;
        reason: string;
        before: unknown;
        after: unknown;
        at: Date;
      },
    ) => {
      failOnce("insertStarterSetChange");
      h.events.push(`change:${input.action}`);
      h.changes.push({
        set_id: input.setId,
        action: input.action,
        actor_staff_id: input.actorStaffId,
        reason: input.reason,
        before: structuredClone(input.before),
        after: structuredClone(input.after),
        at: input.at,
      });
    },
  };
});

import {
  createStarterSet,
  getStarterSet,
  listStarterSets,
  updateStarterSet,
} from "@/modules/faq/starter-sets.js";
import type {
  FaqStarterSetCreateRequest,
  FaqStarterSetUpdateRequest,
} from "@/modules/faq/starter-sets.schemas.js";

const ADMIN = "01890a5d-ac96-774b-bcce-b302099ae000";
const OTHER_ADMIN = "01890a5d-ac96-774b-bcce-b302099ae001";
const UNKNOWN = "01890a5d-ac96-774b-bcce-b302099ae0ff";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUNDAY = {
  question: "Do you open on Sundays?",
  answer: "Yes, from seven to noon.",
  category: "Hours",
  keywords: ["sunday", "hours"],
  sensitive: false,
};
const CROISSANT = { question: "Do you sell croissants?" };
const GLUTEN = { question: "Do you have gluten-free bread?", sensitive: true };

function createBody(patch: Partial<FaqStarterSetCreateRequest> = {}): FaqStarterSetCreateRequest {
  return {
    reason: "First set for bakeries",
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    items: [SUNDAY, CROISSANT],
    ...patch,
  };
}

function thrownBy(promise: Promise<unknown>) {
  return promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (err: { name?: string; code?: string; httpStatus?: number; details?: unknown }) => err,
  );
}

beforeEach(() => {
  h.sets = [];
  h.items = [];
  h.changes = [];
  h.events = [];
  h.failing = null;
  h.pages = [];
  h.env = { FAQ_IMPORT_MAX_ITEMS: 500 };
});

describe("createStarterSet", () => {
  it("writes the set at revision 1, its items in order and a created log row, in one transaction", async () => {
    const set = await createStarterSet(createBody(), ADMIN);

    expect(set.id).toMatch(UUID_SHAPE);
    expect(set).toMatchObject({
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "",
      active: true,
      revision: 1,
      item_count: 2,
    });
    expect(set.items).toEqual([
      { position: 1, ...SUNDAY },
      {
        position: 2,
        question: "Do you sell croissants?",
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
      },
    ]);
    expect(h.events).toEqual(["begin", "insert-set", "insert-items:2", "change:created", "commit"]);
    expect(h.sets[0]).toMatchObject({ created_by_staff_id: ADMIN, updated_by_staff_id: ADMIN });
    expect(h.items.map((i) => i.question_key)).toEqual([
      "do you open on sundays?",
      "do you sell croissants?",
    ]);

    expect(h.changes).toHaveLength(1);
    const change = h.changes[0]!;
    expect(change).toMatchObject({
      set_id: set.id,
      action: "created",
      actor_staff_id: ADMIN,
      reason: "First set for bakeries",
      before: null,
    });
    expect(change.after).toEqual({
      revision: 1,
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "",
      active: true,
      items: set.items,
    });
  });

  it("takes the description and active when given, and no item at all", async () => {
    const set = await createStarterSet(
      createBody({ description: "What a bakery is asked.", active: false, items: [] }),
      ADMIN,
    );
    expect(set).toMatchObject({ description: "What a bakery is asked.", active: false });
    expect(set.items).toEqual([]);
    expect(h.events).toContain("insert-items:0");
  });

  it("refuses a repeated question before anything is written", async () => {
    const err = await thrownBy(
      createStarterSet(
        createBody({ items: [SUNDAY, CROISSANT, { question: " do you open ON sundays? " }] }),
        ADMIN,
      ),
    );
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.details).toEqual({ field: "items", repeated_positions: [[1, 3]] });
    expect(h.events).toEqual([]);
    expect(h.sets).toEqual([]);
  });

  it("follows FAQ_IMPORT_MAX_ITEMS for the limit of items", async () => {
    h.env = { FAQ_IMPORT_MAX_ITEMS: 2 };
    await createStarterSet(createBody(), ADMIN);
    const err = await thrownBy(
      createStarterSet(createBody({ items: [SUNDAY, CROISSANT, GLUTEN] }), ADMIN),
    );
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.details).toEqual({ field: "items", limit: 2, items: 3 });
  });

  it("writes nothing when a write fails", async () => {
    h.failing = "insertStarterSetChange";
    await expect(createStarterSet(createBody(), ADMIN)).rejects.toThrow();
    expect(h.events.at(-1)).toBe("rollback");
    expect(h.sets).toEqual([]);
    expect(h.items).toEqual([]);
    expect(h.changes).toEqual([]);
  });
});

describe("getStarterSet and listStarterSets", () => {
  it("reads one set with its items by position", async () => {
    const created = await createStarterSet(
      createBody({ items: [GLUTEN, SUNDAY, CROISSANT] }),
      ADMIN,
    );
    const set = await getStarterSet(created.id);
    expect(set).toEqual(created);
    expect(set.items.map((i) => i.position)).toEqual([1, 2, 3]);
    expect(set.items.map((i) => i.question)).toEqual([
      GLUTEN.question,
      SUNDAY.question,
      CROISSANT.question,
    ]);
  });

  it("answers 404 for an unknown set", async () => {
    const err = await thrownBy(getStarterSet(UNKNOWN));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
  });

  it("lists by name, with the item count and no items, filtered by active and niche, a page at a time", async () => {
    await createStarterSet(createBody({ name: "Bakery basics", items: [SUNDAY] }), ADMIN);
    await createStarterSet(
      createBody({ name: "Advanced bakery", items: [SUNDAY, CROISSANT] }),
      ADMIN,
    );
    await createStarterSet(
      createBody({ name: "Cafe set", niche: "Coffee shop", active: false, items: [] }),
      ADMIN,
    );

    const all = await listStarterSets({}, 1, 20);
    expect(all.data.map((s) => s.name)).toEqual(["Advanced bakery", "Bakery basics", "Cafe set"]);
    expect(all.data.map((s) => s.item_count)).toEqual([2, 1, 0]);
    expect(all.data[0]).not.toHaveProperty("items");
    expect(all.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });

    expect((await listStarterSets({ active: false }, 1, 20)).data.map((s) => s.name)).toEqual([
      "Cafe set",
    ]);
    expect((await listStarterSets({ active: true }, 1, 20)).pagination.total).toBe(2);
    expect(
      (await listStarterSets({ niche: "coffee SHOP" }, 1, 20)).data.map((s) => s.name),
    ).toEqual(["Cafe set"]);

    const second = await listStarterSets({ active: true, niche: "bakery" }, 2, 1);
    expect(second.data.map((s) => s.name)).toEqual(["Bakery basics"]);
    expect(second.pagination).toEqual({ page: 2, per_page: 1, total: 2, total_pages: 2 });
    expect(h.pages.at(-1)).toEqual({
      filters: { active: true, niche: "bakery" },
      page: 2,
      perPage: 1,
    });
  });
});

describe("updateStarterSet", () => {
  async function seeded() {
    const set = await createStarterSet(createBody(), ADMIN);
    h.events = [];
    return set;
  }

  function patch(p: Partial<FaqStarterSetUpdateRequest>): FaqStarterSetUpdateRequest {
    return { reason: "Keep it current", base_revision: 1, ...p };
  }

  it("changes each field, steps the revision and logs the change with before and after", async () => {
    const set = await seeded();
    const fields = [
      { name: "Bakery essentials" },
      { niche: "patisserie" },
      { language: "en" },
      { description: "For bakeries and patisseries." },
      { active: false },
    ];
    let revision = 1;
    for (const field of fields) {
      const updated = await updateStarterSet(
        set.id,
        patch({ ...field, base_revision: revision }),
        OTHER_ADMIN,
      );
      revision += 1;
      expect(updated, JSON.stringify(field)).toMatchObject({ ...field, revision });
      expect(updated.items).toEqual(set.items);
      const change = h.changes.at(-1)!;
      const key = Object.keys(field)[0] as keyof typeof field;
      expect(change.action).toBe("updated");
      expect(change.actor_staff_id).toBe(OTHER_ADMIN);
      expect(change.reason).toBe("Keep it current");
      expect((change.after as Record<string, unknown>)[key]).toEqual(field[key]);
      expect((change.after as Record<string, unknown>)["revision"]).toBe(revision);
      expect((change.before as Record<string, unknown>)["revision"]).toBe(revision - 1);
      expect((change.before as Record<string, unknown>)["items"]).toEqual(set.items);
    }
    expect(h.changes.filter((c) => c.action === "updated")).toHaveLength(5);
    const stored = h.sets[0]!;
    expect(stored).toMatchObject({
      name: "Bakery essentials",
      niche: "patisserie",
      language: "en",
      description: "For bakeries and patisseries.",
      active: false,
      revision: 6,
      created_by_staff_id: ADMIN,
      updated_by_staff_id: OTHER_ADMIN,
    });
    expect(stored.updated_at.getTime()).toBeGreaterThanOrEqual(stored.created_at.getTime());
    // The first change's before is the set as it was created.
    expect(h.changes[1]!.before).toEqual(h.changes[0]!.after);
  });

  it("replaces the whole list of items in the same transaction", async () => {
    const set = await seeded();
    const updated = await updateStarterSet(
      set.id,
      patch({ items: [GLUTEN, { ...SUNDAY, answer: "Only until ten." }] }),
      ADMIN,
    );
    expect(updated.revision).toBe(2);
    expect(updated.item_count).toBe(2);
    expect(updated.items.map((i) => [i.position, i.question, i.answer])).toEqual([
      [1, GLUTEN.question, null],
      [2, SUNDAY.question, "Only until ten."],
    ]);
    expect(h.events).toEqual([
      "begin",
      `lock:${set.id}`,
      "update-set",
      "delete-items",
      "insert-items:2",
      "change:updated",
      "commit",
    ]);
    expect(h.items.map((i) => i.question)).toEqual([GLUTEN.question, SUNDAY.question]);
    const change = h.changes.at(-1)!;
    expect((change.before as { items: unknown[] }).items).toEqual(set.items);
    expect((change.after as { items: unknown[] }).items).toEqual(updated.items);
    expect(await getStarterSet(set.id)).toEqual(updated);
  });

  it("empties the list when items is empty", async () => {
    const set = await seeded();
    const updated = await updateStarterSet(set.id, patch({ items: [] }), ADMIN);
    expect(updated.items).toEqual([]);
    expect(updated.item_count).toBe(0);
    expect(h.items).toEqual([]);
  });

  it("writes nothing for a change that changes nothing, and answers the set as it is", async () => {
    const set = await seeded();
    const same = await updateStarterSet(
      set.id,
      patch({
        name: set.name,
        niche: set.niche,
        language: set.language,
        description: set.description,
        active: set.active,
        items: [SUNDAY, CROISSANT],
      }),
      OTHER_ADMIN,
    );
    expect(same).toEqual(set);
    expect(same.revision).toBe(1);
    expect(h.events).toEqual(["begin", `lock:${set.id}`, "commit"]);
    expect(h.changes).toHaveLength(1);
    expect(h.sets[0]!.updated_by_staff_id).toBe(ADMIN);
  });

  it("refuses a stale revision with 409 FAQ_VERSION_CONFLICT and the current revision, writing nothing", async () => {
    const set = await seeded();
    await updateStarterSet(set.id, patch({ active: false }), ADMIN);
    for (const base of [1, 3]) {
      const err = await thrownBy(
        updateStarterSet(set.id, patch({ base_revision: base, active: true }), ADMIN),
      );
      expect(err).toMatchObject({
        name: "AppError",
        code: "FAQ_VERSION_CONFLICT",
        httpStatus: 409,
        details: { set_id: set.id, current_revision: 2 },
      });
    }
    // Even when the change would change nothing.
    const stale = await thrownBy(
      updateStarterSet(set.id, patch({ base_revision: 1, active: false }), ADMIN),
    );
    expect(stale.code).toBe("FAQ_VERSION_CONFLICT");
    expect(h.sets[0]!.revision).toBe(2);
    expect(h.sets[0]!.active).toBe(false);
    expect(h.changes).toHaveLength(2);
  });

  it("answers 404 for an unknown set", async () => {
    const err = await thrownBy(updateStarterSet(UNKNOWN, patch({ active: false }), ADMIN));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
  });

  it("refuses a repeated question in the new items before anything is written", async () => {
    const set = await seeded();
    const err = await thrownBy(
      updateStarterSet(set.id, patch({ items: [CROISSANT, GLUTEN, CROISSANT] }), ADMIN),
    );
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.details).toEqual({ field: "items", repeated_positions: [[1, 3]] });
    expect(h.events).toEqual([]);
    expect(h.items.map((i) => i.question)).toEqual([SUNDAY.question, CROISSANT.question]);
  });

  it("puts everything back when a write fails", async () => {
    const set = await seeded();
    h.failing = "insertStarterSetItems";
    await expect(
      updateStarterSet(set.id, patch({ name: "Other", items: [GLUTEN] }), ADMIN),
    ).rejects.toThrow();
    expect(h.events.at(-1)).toBe("rollback");
    expect(await getStarterSet(set.id)).toEqual(set);
    expect(h.changes).toHaveLength(1);
  });
});
