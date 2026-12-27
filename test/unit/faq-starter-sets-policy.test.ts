/**
 * Unit — the rules of a FAQ starter set (src/modules/faq/starter-sets-policy.ts)
 * and its wire formats (src/modules/faq/starter-sets.schemas.ts): each item
 * judged as one line of an import, the order kept, the limit of items (500
 * and 501), the repeated question refused with its positions and no text,
 * the strict bodies with their reason, the language tag, the filters of the
 * list, the comparison that finds a change that changes nothing, and the
 * answers built with only their declared keys, and no suggestion for an
 * organization whose niche is still to be defined. No database here.
 */
import { describe, expect, it } from "vitest";

import {
  FAQ_ANSWER_MAX,
  FAQ_CATEGORY_MAX,
  FAQ_KEYWORD_MAX,
  FAQ_KEYWORDS_MAX,
  FAQ_QUESTION_MAX,
} from "@/modules/faq/schemas.js";
import {
  readStarterSetItems,
  sameStarterSetItems,
  starterSetChanges,
  starterSetSnapshot,
  suggestStarterSets,
  type FaqStarterSetFields,
  type FaqStarterSetItemFields,
} from "@/modules/faq/starter-sets-policy.js";
import {
  faqStarterSetCreateSchema,
  faqStarterSetListQuerySchema,
  faqStarterSetParamsSchema,
  faqStarterSetUpdateSchema,
  toStaffFaqStarterSet,
  toStaffFaqStarterSetPage,
  toStaffFaqStarterSetSummary,
} from "@/modules/faq/starter-sets.schemas.js";
import { NICHE_TO_BE_DEFINED } from "@/modules/organizations/policy.js";

const SET = "01890a5d-ac96-774b-bcce-b302099ad000";
const ISO = "2026-01-02T03:04:05.000Z";

/** The error `fn` throws, or null. */
function thrown(fn: () => unknown): { name?: string; code?: string; details?: unknown } | null {
  try {
    fn();
  } catch (err) {
    return err as { name?: string; code?: string; details?: unknown };
  }
  return null;
}

function invalidInput(fn: () => unknown): { details?: Record<string, unknown>; message?: string } {
  const err = thrown(fn);
  expect(err?.name).toBe("AppError");
  expect(err?.code).toBe("INVALID_INPUT");
  return err as { details?: Record<string, unknown>; message?: string };
}

/** `count` distinct questions of an invented bakery. */
function bakeryItems(count: number): Array<{ question: string }> {
  return Array.from({ length: count }, (_, i) => ({ question: `Do you bake bread number ${i}?` }));
}

describe("readStarterSetItems", () => {
  it("keeps the order given, numbers the positions from 1 and normalizes each question", () => {
    const items = readStarterSetItems(
      [
        {
          question: "  What time   do you open? ",
          answer: " At seven. ",
          category: "Hours",
          keywords: [" open ", "hours"],
          sensitive: true,
        },
        { question: "Do you sell gluten-free bread?", answer: null, category: null },
      ],
      500,
    );
    expect(items).toEqual([
      {
        position: 1,
        question: "What time   do you open?",
        questionKey: "what time do you open?",
        answer: "At seven.",
        category: "Hours",
        keywords: ["open", "hours"],
        sensitive: true,
      },
      {
        position: 2,
        question: "Do you sell gluten-free bread?",
        questionKey: "do you sell gluten-free bread?",
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
      },
    ]);
  });

  it("accepts no item at all", () => {
    expect(readStarterSetItems([], 500)).toEqual([]);
  });

  it("accepts the limit of items and refuses one more, with the limit", () => {
    expect(readStarterSetItems(bakeryItems(500), 500)).toHaveLength(500);
    const err = invalidInput(() => readStarterSetItems(bakeryItems(501), 500));
    expect(err.details).toEqual({ field: "items", limit: 500, items: 501 });
  });

  it("follows the limit it is given", () => {
    expect(readStarterSetItems(bakeryItems(3), 3)).toHaveLength(3);
    invalidInput(() => readStarterSetItems(bakeryItems(4), 3));
  });

  it("accepts every field at its limit", () => {
    const [item] = readStarterSetItems(
      [
        {
          question: "q".repeat(FAQ_QUESTION_MAX),
          answer: "a".repeat(FAQ_ANSWER_MAX),
          category: "c".repeat(FAQ_CATEGORY_MAX),
          keywords: Array.from({ length: FAQ_KEYWORDS_MAX }, (_, i) =>
            `${i}`.padEnd(FAQ_KEYWORD_MAX, "k"),
          ),
          sensitive: false,
        },
      ],
      500,
    );
    expect(item?.question).toHaveLength(FAQ_QUESTION_MAX);
    expect(item?.keywords).toHaveLength(FAQ_KEYWORDS_MAX);
  });

  it("refuses every item over a limit, with its position and the rule, and no text", () => {
    const secret = "A text that must not leave in an error";
    const err = invalidInput(() =>
      readStarterSetItems(
        [
          { question: "Do you deliver?" },
          { question: "q".repeat(FAQ_QUESTION_MAX + 1) },
          { question: "Do you cater?", answer: "a".repeat(FAQ_ANSWER_MAX + 1) },
          { question: "Is there parking?", category: "c".repeat(FAQ_CATEGORY_MAX + 1) },
          {
            question: "Any vegan cakes?",
            keywords: Array.from({ length: FAQ_KEYWORDS_MAX + 1 }, (_, i) => `k${i}`),
          },
          { question: "Long keyword?", keywords: ["k".repeat(FAQ_KEYWORD_MAX + 1)] },
          { question: "Repeated keyword?", keywords: ["Cake", "cake"] },
          { question: "   " },
          { answer: secret },
          { question: "Unknown field?", price: 3 },
          "not an object",
        ],
        500,
      ),
    );
    const rejected = err.details?.["rejected"] as Array<{ position: number; error: string }>;
    expect(err.details?.["field"]).toBe("items");
    expect(rejected.map((r) => r.position)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(rejected[0]?.error).toMatch(/^question: /);
    expect(rejected[1]?.error).toMatch(/^answer: /);
    expect(rejected[2]?.error).toMatch(/^category: /);
    expect(rejected[3]?.error).toMatch(/^keywords: /);
    expect(rejected[4]?.error).toMatch(/^keywords\.0: /);
    expect(rejected[5]?.error).toMatch(/^keywords: /);
    expect(rejected[6]?.error).toMatch(/^question: /);
    expect(rejected[7]?.error).toMatch(/^question: /);
    expect(rejected[9]?.error).toMatch(/^item: /);
    expect(JSON.stringify(err)).not.toContain(secret);
  });

  it("refuses a question repeated in the set, with the positions of each repetition and no text", () => {
    const err = invalidInput(() =>
      readStarterSetItems(
        [
          { question: "Do you open on Sundays?" },
          { question: "Do you sell croissants?" },
          { question: "  do you OPEN   on sundays? " },
          { question: "Do you take orders?" },
          { question: "DO YOU SELL CROISSANTS?" },
          { question: "Do you open on Sundays?" },
        ],
        500,
      ),
    );
    expect(err.details).toEqual({
      field: "items",
      repeated_positions: [
        [1, 3, 6],
        [2, 5],
      ],
    });
    expect(JSON.stringify(err)).not.toContain("Sundays");
    expect(err.message).not.toContain("Sundays");
  });
});

describe("the bodies", () => {
  const create = {
    reason: "First bakery set",
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    items: [{ question: "Do you open on Sundays?" }],
  };

  it("a creation takes the reason, the name, the niche, the language and the items; the rest is optional", () => {
    expect(faqStarterSetCreateSchema.parse(create)).toEqual(create);
    expect(
      faqStarterSetCreateSchema.parse({
        ...create,
        reason: "  trimmed  ",
        name: "  Bakery  ",
        niche: " bakery ",
        description: "  Questions a bakery gets.  ",
        active: false,
        items: [],
      }),
    ).toEqual({
      reason: "trimmed",
      name: "Bakery",
      niche: "bakery",
      language: "pt-BR",
      description: "Questions a bakery gets.",
      active: false,
      items: [],
    });
    for (const field of ["reason", "name", "niche", "language", "items"] as const) {
      const body: Record<string, unknown> = { ...create };
      delete body[field];
      expect(faqStarterSetCreateSchema.safeParse(body).success, field).toBe(false);
    }
  });

  it("a creation is strict and refuses a blank reason, name or niche", () => {
    expect(faqStarterSetCreateSchema.safeParse({ ...create, price: 1 }).success).toBe(false);
    expect(faqStarterSetCreateSchema.safeParse({ ...create, organization_id: SET }).success).toBe(
      false,
    );
    for (const field of ["reason", "name", "niche"]) {
      expect(faqStarterSetCreateSchema.safeParse({ ...create, [field]: "   " }).success).toBe(
        false,
      );
    }
  });

  it("the limits of the name, the niche, the description and the reason", () => {
    const ok = (patch: Record<string, unknown>) =>
      faqStarterSetCreateSchema.safeParse({ ...create, ...patch }).success;
    expect(ok({ name: "n".repeat(120), niche: "b".repeat(120) })).toBe(true);
    expect(ok({ name: "n".repeat(121) })).toBe(false);
    expect(ok({ niche: "b".repeat(121) })).toBe(false);
    expect(ok({ description: "d".repeat(1000) })).toBe(true);
    expect(ok({ description: "d".repeat(1001) })).toBe(false);
    expect(ok({ description: "" })).toBe(true);
    expect(ok({ reason: "r".repeat(500) })).toBe(true);
    expect(ok({ reason: "r".repeat(501) })).toBe(false);
    expect(ok({ items: "not a list" })).toBe(false);
  });

  it("the language is a well-formed language tag, as an organization's locale", () => {
    const ok = (language: unknown) =>
      faqStarterSetCreateSchema.safeParse({ ...create, language }).success;
    for (const language of ["pt-BR", "en", "en-GB", "es-419", "fr"]) {
      expect(ok(language), language).toBe(true);
    }
    for (const language of ["", "x", "not a tag", "pt_BR!", "e", "en-GB-extra-long-tag", 7]) {
      expect(ok(language), String(language)).toBe(false);
    }
  });

  it("a change takes the reason, the revision read and at least one field", () => {
    const base = { reason: "Fix the name", base_revision: 2 };
    expect(faqStarterSetUpdateSchema.parse({ ...base, name: "Bakery" })).toEqual({
      ...base,
      name: "Bakery",
    });
    for (const field of [
      { name: "Bakery" },
      { niche: "bakery" },
      { language: "en" },
      { description: "" },
      { active: false },
      { items: [] },
    ]) {
      expect(
        faqStarterSetUpdateSchema.safeParse({ ...base, ...field }).success,
        JSON.stringify(field),
      ).toBe(true);
    }
    expect(faqStarterSetUpdateSchema.safeParse(base).success).toBe(false);
    expect(faqStarterSetUpdateSchema.safeParse({ reason: "x", active: false }).success).toBe(false);
    expect(faqStarterSetUpdateSchema.safeParse({ base_revision: 1, active: false }).success).toBe(
      false,
    );
    expect(
      faqStarterSetUpdateSchema.safeParse({ ...base, base_revision: 0, active: true }).success,
    ).toBe(false);
    expect(faqStarterSetUpdateSchema.safeParse({ ...base, active: true, id: SET }).success).toBe(
      false,
    );
    expect(faqStarterSetUpdateSchema.safeParse({ ...base, language: "not a tag" }).success).toBe(
      false,
    );
  });

  it("the filters of the list: active as true or false, the niche trimmed", () => {
    expect(faqStarterSetListQuerySchema.parse({})).toEqual({});
    expect(faqStarterSetListQuerySchema.parse({ active: "true", niche: " Bakery " })).toEqual({
      active: true,
      niche: "Bakery",
    });
    expect(faqStarterSetListQuerySchema.parse({ active: "false", page: "2" })).toEqual({
      active: false,
    });
    expect(faqStarterSetListQuerySchema.safeParse({ active: "yes" }).success).toBe(false);
    expect(faqStarterSetListQuerySchema.safeParse({ niche: "b".repeat(121) }).success).toBe(false);
  });

  it("the set of the path is a UUID", () => {
    expect(faqStarterSetParamsSchema.parse({ set_id: SET })).toEqual({ set_id: SET });
    expect(faqStarterSetParamsSchema.safeParse({ set_id: "not-a-uuid" }).success).toBe(false);
  });
});

describe("a change that changes nothing", () => {
  const fields: FaqStarterSetFields = {
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    description: "",
    active: true,
  };
  const items: FaqStarterSetItemFields[] = [
    {
      position: 1,
      question: "Do you open on Sundays?",
      answer: "Yes, until noon.",
      category: "Hours",
      keywords: ["sunday", "hours"],
      sensitive: false,
    },
  ];

  it("finds no change when every field and item given is what the set has", () => {
    expect(
      starterSetChanges({ fields, items }, { ...fields, items: structuredClone(items) }),
    ).toEqual({ fields: [], items: false });
    expect(starterSetChanges({ fields, items }, {})).toEqual({ fields: [], items: false });
  });

  it("finds each field and the items that change", () => {
    expect(
      starterSetChanges(
        { fields, items },
        { name: "Bakery", niche: "bakery", active: false, description: "New" },
      ),
    ).toEqual({ fields: ["name", "description", "active"], items: false });
    expect(starterSetChanges({ fields, items }, { language: "en" }).fields).toEqual(["language"]);
    expect(starterSetChanges({ fields, items }, { items: [] }).items).toBe(true);
  });

  it("compares items field by field, in order, keywords in their order", () => {
    const one = items[0]!;
    expect(sameStarterSetItems(items, [{ ...one }])).toBe(true);
    for (const change of [
      { question: "Do you open on Saturdays?" },
      { answer: null },
      { category: null },
      { sensitive: true },
      { keywords: ["hours", "sunday"] },
      { keywords: ["sunday"] },
      { position: 2 },
    ]) {
      expect(sameStarterSetItems(items, [{ ...one, ...change }]), JSON.stringify(change)).toBe(
        false,
      );
    }
    expect(sameStarterSetItems(items, [one, one])).toBe(false);
  });

  it("the log keeps the revision, the fields and the items, without the normalized key", () => {
    const snapshot = starterSetSnapshot(3, fields, [
      { ...items[0]!, questionKey: "do you open on sundays?" } as FaqStarterSetItemFields,
    ]);
    expect(snapshot).toEqual({ revision: 3, ...fields, items });
  });
});

describe("suggestStarterSets, for a niche still to be defined", () => {
  const sets = [
    { id: "a", niche: "bakery" },
    { id: "b", niche: "to_be_defined" },
    { id: "c", niche: " To_Be_Defined " },
  ];

  it("counts as no niche: nothing is suggested, not even a set with the same text", () => {
    for (const niche of [NICHE_TO_BE_DEFINED, ` ${NICHE_TO_BE_DEFINED.toUpperCase()} `]) {
      expect(suggestStarterSets(niche, sets), niche).toEqual(
        sets.map((set) => ({ ...set, suggested: false })),
      );
    }
  });

  it("a defined niche is still suggested its sets", () => {
    expect(suggestStarterSets("Bakery", sets).map((s) => s.suggested)).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe("the answers", () => {
  const row = {
    id: SET,
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    description: "",
    active: true,
    revision: 2,
    item_count: 7,
    created_by_staff_id: "staff-that-must-not-leave",
    updated_by_staff_id: "staff-that-must-not-leave",
    created_at: new Date(ISO),
    updated_at: ISO,
  };
  const item = {
    position: 1,
    question: "Do you open on Sundays?",
    question_key: "do you open on sundays?",
    answer: null,
    category: null,
    keywords: [],
    sensitive: false,
    set_id: SET,
  };

  it("a line of the list has only its declared keys, dates as ISO strings", () => {
    expect(toStaffFaqStarterSetSummary(row)).toEqual({
      id: SET,
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "",
      active: true,
      revision: 2,
      item_count: 7,
      created_at: ISO,
      updated_at: ISO,
    });
  });

  it("a set has its items by position and counts them", () => {
    const set = toStaffFaqStarterSet(row, [item]);
    expect(set.item_count).toBe(1);
    expect(set.items).toEqual([
      {
        position: 1,
        question: "Do you open on Sundays?",
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
      },
    ]);
    expect(JSON.stringify(set)).not.toContain("staff-that-must-not-leave");
    expect(JSON.stringify(set)).not.toContain("question_key");
  });

  it("a page carries its pagination", () => {
    expect(toStaffFaqStarterSetPage([row], 2, 1, 3)).toEqual({
      data: [toStaffFaqStarterSetSummary(row)],
      pagination: { page: 2, per_page: 1, total: 3, total_pages: 3 },
    });
  });

  it("a row of the wrong shape is a server fault", () => {
    const err = thrown(() => toStaffFaqStarterSetSummary({ ...row, active: "yes" }));
    expect(err?.code).toBe("INTERNAL");
  });
});
