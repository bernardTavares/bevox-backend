/**
 * Unit — the starter sets as an organization sees them
 * (src/modules/faq/starter-sets-organization.ts and `suggestStarterSets` in
 * src/modules/faq/starter-sets-policy.ts): the list of the active sets, the
 * ones of the organization's niche first (trimmed, ignoring case), then by
 * name; applying a set as drafts of origin `preset`, in position order, a
 * question the organization already has live or repeated skipped, applying
 * twice creating nothing the second time, the ceiling, an unknown or
 * inactive set, the audit event (only when something was created, with the
 * set's revision and the reason of a staff member), and a caller below
 * admin refused before anything runs.
 *
 * The repositories are replaced by a store in memory, and the database
 * handle by one whose transaction puts the store back as it was when the
 * work fails. The real core of the drafts (`draft-batch.ts`) runs. The real
 * statements run in test/integration/faq-starter-readiness.test.ts.
 *
 * Fixtures are an invented bakery.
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
}
interface StoredSetItem {
  set_id: string;
  position: number;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}
interface StoredItem {
  id: string;
  source: string;
  createdBy: { type: string; id: string | null };
  archived: boolean;
  questionKey: string;
  fields: Record<string, unknown>;
}

const h = vi.hoisted(() => ({
  sets: [] as StoredSet[],
  setItems: [] as StoredSetItem[],
  items: [] as StoredItem[],
  events: [] as Array<{ event: Record<string, unknown>; author: unknown }>,
  organizationNiche: " Bakery " as string | null,
  limit: 100,
  /** How the set was read in the transaction. */
  setReads: [] as Array<{ id: string; options: unknown }>,
}));

vi.mock("@/config/env.js", () => ({
  env: () => ({ FAQ_MAX_ITEMS_PER_ORGANIZATION: h.limit }),
}));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = structuredClone({ items: h.items, events: h.events });
      try {
        return await run(handle);
      } catch (err) {
        h.items = before.items;
        h.events = before.events;
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_db: unknown, event: Record<string, unknown>, author: unknown) => {
    h.events.push({ event, author });
  },
}));
vi.mock("@/modules/faq/repository.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lockFaqOrganization: async () => true,
  findLiveFaqQuestionKeys: async (_db: unknown, _org: string, keys: string[]) =>
    new Set(keys.filter((k) => h.items.some((item) => !item.archived && item.questionKey === k))),
  countActiveFaqItems: async () => h.items.filter((item) => !item.archived).length,
  insertFaqItems: async (
    _db: unknown,
    _org: string,
    rows: Array<{ id: string; source: string; createdBy: StoredItem["createdBy"] }>,
  ) => {
    for (const row of rows) {
      h.items.push({ ...row, archived: false, questionKey: "", fields: {} });
    }
  },
  insertFaqVersions: async (
    _db: unknown,
    _org: string,
    rows: Array<{
      itemId: string;
      number: number;
      state: string;
      fields: Record<string, unknown> & { questionKey: string };
    }>,
  ) => {
    for (const row of rows) {
      const item = h.items.find((i) => i.id === row.itemId)!;
      item.questionKey = row.fields.questionKey;
      item.fields = { ...row.fields, number: row.number, state: row.state };
    }
  },
}));
vi.mock("@/modules/faq/starter-sets.repository.js", () => ({
  getStarterSet: async (_db: unknown, id: string, options: unknown) => {
    h.setReads.push({ id, options });
    return h.sets.find((s) => s.id === id) ?? null;
  },
  listStarterSetItems: async (_db: unknown, setId: string) =>
    h.setItems
      .filter((i) => i.set_id === setId)
      .sort((a, b) => a.position - b.position)
      .map(({ set_id: _set, ...item }) => ({ ...item, keywords: [...item.keywords] })),
  listActiveStarterSets: async () =>
    h.sets
      .filter((s) => s.active)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => ({
        id: s.id,
        name: s.name,
        niche: s.niche,
        language: s.language,
        description: s.description,
        item_count: h.setItems.filter((i) => i.set_id === s.id).length,
        organization_niche: h.organizationNiche,
      })),
}));

import type { FaqCaller } from "@/modules/faq/policy.js";
import {
  applyStarterSet,
  listStarterSetsForOrganization,
} from "@/modules/faq/starter-sets-organization.js";
import { suggestStarterSets } from "@/modules/faq/starter-sets-policy.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ab000";
const BAKERY = "01890a5d-ac96-774b-bcce-b302099ab001";
const CAFE = "01890a5d-ac96-774b-bcce-b302099ab002";
const OLD = "01890a5d-ac96-774b-bcce-b302099ab003";
const BAKERY_EXTRA = "01890a5d-ac96-774b-bcce-b302099ab004";
const UNKNOWN = "01890a5d-ac96-774b-bcce-b302099ab0ff";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099ab005";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099ab006";

const ADMIN: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: () => true,
  reason: null,
};
const OPERATOR: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: (minimum) => minimum === "operator",
  reason: null,
};
const STAFF: FaqCaller = {
  author: { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
  atLeast: () => true,
  reason: "Start the bakery's FAQ",
};

function set(id: string, name: string, niche: string, patch: Partial<StoredSet> = {}): StoredSet {
  return {
    id,
    name,
    niche,
    language: "pt-BR",
    description: "",
    active: true,
    revision: 1,
    ...patch,
  };
}

function setItem(setId: string, position: number, question: string): StoredSetItem {
  return {
    set_id: setId,
    position,
    question,
    answer: `Answer to ${question}`,
    category: position === 1 ? "Hours" : null,
    keywords: position === 1 ? ["sunday"] : [],
    sensitive: position === 3,
  };
}

async function rejection(promise: Promise<unknown>): Promise<{ code?: string; details?: unknown }> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as { code?: string; details?: unknown },
  );
}

beforeEach(() => {
  h.sets = [
    set(BAKERY, "Bakery basics", "bakery", { revision: 4 }),
    set(CAFE, "Café basics", "cafe"),
    set(OLD, "Archived bakery", "bakery", { active: false }),
    set(BAKERY_EXTRA, "Bakery extras", "  BAKERY "),
  ];
  h.setItems = [
    // Out of order on purpose: positions decide.
    setItem(BAKERY, 2, "Do you sell croissants?"),
    setItem(BAKERY, 1, "Do you open on Sundays?"),
    setItem(BAKERY, 3, "Do you have gluten-free bread?"),
    setItem(CAFE, 1, "Do you have wifi?"),
    setItem(OLD, 1, "Do you bake to order?"),
  ];
  h.items = [];
  h.events = [];
  h.organizationNiche = " Bakery ";
  h.limit = 100;
  h.setReads = [];
});

describe("suggestStarterSets", () => {
  const sets = [
    { id: "a", niche: "cafe" },
    { id: "b", niche: " Bakery" },
    { id: "c", niche: "dentist" },
    { id: "d", niche: "BAKERY  " },
  ];

  it("marks the sets of the organization's niche, trimmed and ignoring case, and puts them first in their order", () => {
    expect(suggestStarterSets("bakery", sets)).toEqual([
      { id: "b", niche: " Bakery", suggested: true },
      { id: "d", niche: "BAKERY  ", suggested: true },
      { id: "a", niche: "cafe", suggested: false },
      { id: "c", niche: "dentist", suggested: false },
    ]);
  });

  it("an organization with no niche, or a blank one, has no suggestion, and the order stays", () => {
    for (const niche of [null, "", "   "]) {
      const out = suggestStarterSets(niche, sets);
      expect(out.map((s) => s.id)).toEqual(["a", "b", "c", "d"]);
      expect(out.every((s) => !s.suggested)).toBe(true);
    }
  });

  it("a niche that is only a part of another is not the same niche", () => {
    expect(suggestStarterSets("bake", sets).some((s) => s.suggested)).toBe(false);
  });
});

describe("listStarterSetsForOrganization", () => {
  it("lists the active sets only, the suggested first, then by name, with how many items and no item", async () => {
    const list = await listStarterSetsForOrganization(ORG, ADMIN);
    expect(list).toEqual([
      {
        id: BAKERY,
        name: "Bakery basics",
        niche: "bakery",
        language: "pt-BR",
        description: "",
        item_count: 3,
        suggested: true,
      },
      {
        id: BAKERY_EXTRA,
        name: "Bakery extras",
        niche: "  BAKERY ",
        language: "pt-BR",
        description: "",
        item_count: 0,
        suggested: true,
      },
      {
        id: CAFE,
        name: "Café basics",
        niche: "cafe",
        language: "pt-BR",
        description: "",
        item_count: 1,
        suggested: false,
      },
    ]);
  });

  it("an organization of another niche gets the same sets by name, none suggested", async () => {
    h.organizationNiche = "dentist";
    const list = await listStarterSetsForOrganization(ORG, ADMIN);
    expect(list.map((s) => [s.name, s.suggested])).toEqual([
      ["Bakery basics", false],
      ["Bakery extras", false],
      ["Café basics", false],
    ]);
  });

  it("no active set: an empty list", async () => {
    h.sets = h.sets.map((s) => ({ ...s, active: false }));
    expect(await listStarterSetsForOrganization(ORG, ADMIN)).toEqual([]);
  });

  it("a caller below admin is refused before anything is read", async () => {
    const err = await rejection(listStarterSetsForOrganization(ORG, OPERATOR));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
  });

  it("an organization id that is no UUID names no organization", async () => {
    const err = await rejection(listStarterSetsForOrganization("not-a-uuid", ADMIN));
    expect(err.code).toBe("NOT_FOUND");
  });
});

describe("applyStarterSet", () => {
  it("creates a draft of origin preset per item, in position order, with the item's fields", async () => {
    const out = await applyStarterSet(ORG, BAKERY, ADMIN);
    expect(out.created).toBe(3);
    expect(out.skipped).toBe(0);
    expect(out.lines.map((l) => [l.position, l.outcome])).toEqual([
      [1, "created"],
      [2, "created"],
      [3, "created"],
    ]);
    expect(out.lines.map((l) => l.item_id)).toEqual(h.items.map((i) => i.id));
    expect(h.items.map((i) => i.source)).toEqual(["preset", "preset", "preset"]);
    expect(h.items[0]!.createdBy).toEqual({ type: "user", id: USER_ID });
    expect(h.items[0]!.fields).toEqual({
      question: "Do you open on Sundays?",
      questionKey: "do you open on sundays?",
      answer: "Answer to Do you open on Sundays?",
      category: "Hours",
      keywords: ["sunday"],
      sensitive: false,
      number: 1,
      state: "draft",
    });
    expect(h.items[2]!.fields).toMatchObject({ sensitive: true, category: null, keywords: [] });
    // The set was read in the transaction, kept from changing until its end.
    expect(h.setReads).toEqual([{ id: BAKERY, options: { forShare: true } }]);
  });

  it("skips a question the organization already has live, whatever its spaces and case", async () => {
    h.items.push({
      id: "existing",
      source: "form",
      createdBy: { type: "user", id: USER_ID },
      archived: false,
      questionKey: "do you sell croissants?",
      fields: {},
    });
    const out = await applyStarterSet(ORG, BAKERY, ADMIN);
    expect(out).toMatchObject({ created: 2, skipped: 1 });
    expect(out.lines[1]).toEqual({ position: 2, outcome: "skipped_duplicate", item_id: null });
  });

  it("an archived item's question does not count: it is created again", async () => {
    h.items.push({
      id: "archived",
      source: "form",
      createdBy: { type: "user", id: USER_ID },
      archived: true,
      questionKey: "do you sell croissants?",
      fields: {},
    });
    expect((await applyStarterSet(ORG, BAKERY, ADMIN)).created).toBe(3);
  });

  it("applying twice creates nothing the second time, and records nothing", async () => {
    await applyStarterSet(ORG, BAKERY, ADMIN);
    const second = await applyStarterSet(ORG, BAKERY, ADMIN);
    expect(second.created).toBe(0);
    expect(second.skipped).toBe(3);
    expect(second.lines.every((l) => l.outcome === "skipped_duplicate" && l.item_id === null)).toBe(
      true,
    );
    expect(h.items).toHaveLength(3);
    expect(h.events).toHaveLength(1);
  });

  it("records one event of the organization, with the set's id and revision, the counts and the items", async () => {
    const out = await applyStarterSet(ORG, BAKERY, ADMIN);
    expect(h.events).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_starter_set",
          entityId: BAKERY,
          action: "faq.starter_set_applied",
          reason: null,
          before: null,
          after: {
            set_id: BAKERY,
            revision: 4,
            created: 3,
            skipped: 0,
            item_ids: out.lines.map((l) => l.item_id),
          },
        },
        author: ADMIN.author,
      },
    ]);
    // Ids and counts only: no text of the set.
    expect(JSON.stringify(h.events)).not.toContain("croissant");
  });

  it("a staff member applies with a reason, recorded with the event", async () => {
    await applyStarterSet(ORG, CAFE, STAFF);
    expect(h.events[0]!.event["reason"]).toBe("Start the bakery's FAQ");
    expect(h.events[0]!.author).toEqual(STAFF.author);
    expect(h.items[0]!.createdBy).toEqual({ type: "staff", id: STAFF_ID });
  });

  it("the ceiling refuses the whole application, and nothing is written", async () => {
    h.limit = 2;
    const err = await rejection(applyStarterSet(ORG, BAKERY, ADMIN));
    expect(err).toMatchObject({ code: "FAQ_ITEM_LIMIT", details: { limit: 2 } });
    expect(h.items).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("an unknown set, an inactive one and an id that is no UUID are the same 404", async () => {
    for (const id of [UNKNOWN, OLD, "not-a-uuid"]) {
      const err = await rejection(applyStarterSet(ORG, id, ADMIN));
      expect(err, id).toMatchObject({ code: "NOT_FOUND", details: { resource: "Starter set" } });
    }
    expect(h.items).toEqual([]);
  });

  it("a set with no item creates nothing and records nothing", async () => {
    const out = await applyStarterSet(ORG, BAKERY_EXTRA, ADMIN);
    expect(out).toEqual({ created: 0, skipped: 0, lines: [] });
    expect(h.events).toEqual([]);
  });

  it("an operator is refused before anything runs", async () => {
    const err = await rejection(applyStarterSet(ORG, BAKERY, OPERATOR));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    expect(h.setReads).toEqual([]);
  });

  it("changes nothing of the set, and what was received is a copy", async () => {
    const before = structuredClone({ sets: h.sets, setItems: h.setItems });
    await applyStarterSet(ORG, BAKERY, ADMIN);
    expect({ sets: h.sets, setItems: h.setItems }).toEqual(before);
    h.setItems.find((i) => i.set_id === BAKERY && i.position === 1)!.answer = "Changed later.";
    expect(h.items[0]!.fields["answer"]).toBe("Answer to Do you open on Sundays?");
  });
});
