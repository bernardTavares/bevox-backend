/**
 * Unit — the rules of the evaluation of an organization's FAQ that need no
 * database (src/modules/faq/evaluation-policy.ts): whether a test question
 * is a valid one as a whole, which changes make it another question, what a
 * round expects of it from the state being evaluated, which version of an
 * item a generation writes about, and what a generation asks for.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_EVALUATE_EXPECTATIONS,
  KNOWLEDGE_EVALUATE_OUTCOMES,
  KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
  KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
  KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
  KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
} from "@/integration/knowledge-messages.schema.js";
import {
  changesTheQuestion,
  FAQ_EVALUATION_EXPECTATIONS,
  FAQ_EVALUATION_EXPECTS,
  FAQ_EVALUATION_ORIGINS,
  FAQ_EVALUATION_OUTCOMES,
  FAQ_EVALUATION_QUESTION_CONTENT_FIELDS,
  FAQ_EVALUATION_RESULT_FILTERS,
  FAQ_GENERATION_ITEM_EXISTING_MAX,
  FAQ_GENERATION_ITEM_TARGET_MAX,
  FAQ_GENERATION_ITEM_TARGET_MIN,
  FAQ_GENERATION_ITEMS_MAX,
  FAQ_GENERATION_OFF_BASE_EXISTING_MAX,
  FAQ_GENERATION_OFF_BASE_MAX,
  FAQ_GENERATION_OFF_BASE_MIN,
  FAQ_GENERATION_TOTAL_MAX,
  generationVersionId,
  planGeneration,
  questionExpects,
  questionShapeFault,
  type FaqEvaluatedItem,
  type FaqGenerationPlanInput,
  type FaqGenerationQuestion,
} from "@/modules/faq/evaluation-policy.js";

const ITEM = "01890a5d-ac96-774b-bcce-b302099e1001";
const PUBLISHED = "01890a5d-ac96-774b-bcce-b302099e1002";
const PENDING = "01890a5d-ac96-774b-bcce-b302099e1003";

const ANSWER = "We open at nine, from Monday to Saturday.";
const EXPECTED = "From nine in the morning.";

describe("the words of the evaluation", () => {
  it("a question is held against an item, a text, or nothing", () => {
    expect(FAQ_EVALUATION_EXPECTATIONS).toEqual(["item", "text", "handoff"]);
  });

  it("a question was added by a person, written by the generator, or came from use", () => {
    expect(FAQ_EVALUATION_ORIGINS).toEqual(["manual", "generated", "usage"]);
  });

  it("what a round expects and what the AI did are the contract's own words", () => {
    expect(FAQ_EVALUATION_EXPECTS).toEqual([...KNOWLEDGE_EVALUATE_EXPECTATIONS]);
    expect(FAQ_EVALUATION_EXPECTS).toEqual(["answer", "handoff"]);
    expect(FAQ_EVALUATION_OUTCOMES).toEqual([...KNOWLEDGE_EVALUATE_OUTCOMES]);
    expect(FAQ_EVALUATION_OUTCOMES).toEqual(["answered", "handoff"]);
  });

  it("the list filters by the last result: it passed, it failed, or there is none", () => {
    expect(FAQ_EVALUATION_RESULT_FILTERS).toEqual(["passed", "failed", "unmeasured"]);
  });
});

// ----- A question as a whole -----

describe("questionShapeFault", () => {
  it("held against an item: the item, and no text of its own", () => {
    expect(
      questionShapeFault({ expectation: "item", item_id: ITEM, expected_text: null }),
    ).toBeNull();
    expect(questionShapeFault({ expectation: "item", item_id: null, expected_text: null })).toEqual(
      { field: "item_id", message: "required when the expectation is item" },
    );
    expect(
      questionShapeFault({ expectation: "item", item_id: ITEM, expected_text: EXPECTED }),
    ).toEqual({ field: "expected_text", message: "not allowed when the expectation is item" });
  });

  it("held against a text: the text, and the item it is about when there is one", () => {
    expect(
      questionShapeFault({ expectation: "text", item_id: null, expected_text: EXPECTED }),
    ).toBeNull();
    expect(
      questionShapeFault({ expectation: "text", item_id: ITEM, expected_text: EXPECTED }),
    ).toBeNull();
    expect(questionShapeFault({ expectation: "text", item_id: ITEM, expected_text: null })).toEqual(
      { field: "expected_text", message: "required when the expectation is text" },
    );
  });

  it("the AI must hand over: neither an item nor a text", () => {
    expect(
      questionShapeFault({ expectation: "handoff", item_id: null, expected_text: null }),
    ).toBeNull();
    expect(
      questionShapeFault({ expectation: "handoff", item_id: ITEM, expected_text: null }),
    ).toEqual({ field: "item_id", message: "not allowed when the expectation is handoff" });
    expect(
      questionShapeFault({ expectation: "handoff", item_id: null, expected_text: EXPECTED }),
    ).toEqual({ field: "expected_text", message: "not allowed when the expectation is handoff" });
  });

  it("names the item first when both are wrong, and never repeats a text", () => {
    const fault = questionShapeFault({
      expectation: "handoff",
      item_id: ITEM,
      expected_text: EXPECTED,
    });
    expect(fault?.field).toBe("item_id");
    expect(JSON.stringify(fault)).not.toContain(EXPECTED);
  });
});

describe("changesTheQuestion", () => {
  it("the text, the expectation, the item and the expected text make it another question", () => {
    expect(FAQ_EVALUATION_QUESTION_CONTENT_FIELDS).toEqual([
      "text",
      "expectation",
      "item_id",
      "expected_text",
    ]);
    for (const field of FAQ_EVALUATION_QUESTION_CONTENT_FIELDS) {
      expect(changesTheQuestion([field]), field).toBe(true);
      expect(changesTheQuestion(["active", field]), field).toBe(true);
    }
  });

  it("turning it on or off does not, and neither does nothing", () => {
    expect(changesTheQuestion(["active"])).toBe(false);
    expect(changesTheQuestion([])).toBe(false);
  });
});

// ----- What a question expects -----

describe("questionExpects", () => {
  const published = (over: Partial<NonNullable<FaqEvaluatedItem["version"]>> = {}) => ({
    archived: false,
    version: { answer: ANSWER, sensitive: false, ...over },
  });
  const HANDOFF = { expect: "handoff", reference: null };

  it("a question that expects a handoff expects one, whatever it is handed", () => {
    const question = { expectation: "handoff", expected_text: null } as const;
    expect(questionExpects(question, null)).toEqual(HANDOFF);
    expect(questionExpects(question, published())).toEqual(HANDOFF);
  });

  it("a question held against a text expects an answer, against that text", () => {
    const question = { expectation: "text", expected_text: EXPECTED } as const;
    expect(questionExpects(question, null)).toEqual({ expect: "answer", reference: EXPECTED });
    // The item it is about does not change what is expected of it.
    for (const item of [
      published(),
      published({ sensitive: true }),
      { archived: true, version: null },
      { archived: false, version: null },
    ]) {
      expect(questionExpects(question, item)).toEqual({ expect: "answer", reference: EXPECTED });
    }
  });

  it("a question held against an item expects an answer, against the item's answer in that state", () => {
    const question = { expectation: "item", expected_text: null } as const;
    expect(questionExpects(question, published())).toEqual({ expect: "answer", reference: ANSWER });
  });

  it("an archived item expects a handoff, even with a version", () => {
    const question = { expectation: "item", expected_text: null } as const;
    expect(questionExpects(question, { ...published(), archived: true })).toEqual(HANDOFF);
    expect(questionExpects(question, { archived: true, version: null })).toEqual(HANDOFF);
  });

  it("an item with no version in that state expects a handoff", () => {
    const question = { expectation: "item", expected_text: null } as const;
    expect(questionExpects(question, { archived: false, version: null })).toEqual(HANDOFF);
    // No item at all is no version either.
    expect(questionExpects(question, null)).toEqual(HANDOFF);
  });

  it("a version marked sensitive expects a handoff", () => {
    const question = { expectation: "item", expected_text: null } as const;
    expect(questionExpects(question, published({ sensitive: true }))).toEqual(HANDOFF);
  });

  it("a version with no answer is nothing to answer from: a handoff", () => {
    const question = { expectation: "item", expected_text: null } as const;
    expect(questionExpects(question, published({ answer: null }))).toEqual(HANDOFF);
    expect(questionExpects(question, published({ answer: "" }))).toEqual(HANDOFF);
  });

  it("takes whatever state it is handed: a pending change laid over what is published", () => {
    const question = { expectation: "item", expected_text: null } as const;
    const pendingAnswer = "We open at eight now.";
    // What is published answers one thing; the change being evaluated, another.
    expect(questionExpects(question, published()).reference).toBe(ANSWER);
    expect(questionExpects(question, published({ answer: pendingAnswer })).reference).toBe(
      pendingAnswer,
    );
    // A change that marks the item sensitive turns the expectation into a handoff.
    expect(
      questionExpects(question, published({ answer: pendingAnswer, sensitive: true })),
    ).toEqual(HANDOFF);
  });

  it("the expected text of a question held against an item is not read", () => {
    const question = { expectation: "item", expected_text: EXPECTED } as const;
    expect(questionExpects(question, published())).toEqual({ expect: "answer", reference: ANSWER });
  });

  it("a question held against a text that has none is a server fault", () => {
    for (const expected_text of [null, ""]) {
      let fault: { code?: string; message?: string } = {};
      try {
        questionExpects({ expectation: "text", expected_text }, null);
      } catch (err) {
        fault = err as { code?: string; message?: string };
      }
      expect(fault.code, String(expected_text)).toBe("INTERNAL");
    }
  });

  it("an expectation that is none of the three is a server fault", () => {
    let fault: { code?: string } = {};
    try {
      questionExpects({ expectation: "answer" as never, expected_text: null }, null);
    } catch (err) {
      fault = err as { code?: string };
    }
    expect(fault.code).toBe("INTERNAL");
  });

  it("changes nothing it is handed", () => {
    const item = Object.freeze({
      archived: false,
      version: Object.freeze({ answer: ANSWER, sensitive: false }),
    });
    const question = Object.freeze({ expectation: "item", expected_text: null } as const);
    expect(questionExpects(question, item)).toEqual({ expect: "answer", reference: ANSWER });
  });
});

// ----- Which version a generation writes about -----

describe("generationVersionId", () => {
  const item = (over: Partial<Parameters<typeof generationVersionId>[0]> = {}) => ({
    archived: false,
    publishedVersionId: PUBLISHED,
    pending: null,
    ...over,
  });
  const pending = (state: "draft" | "in_review", hasAnswer: boolean) => ({
    versionId: PENDING,
    state,
    hasAnswer,
  });

  it("the published version, when nothing is pending", () => {
    expect(generationVersionId(item())).toBe(PUBLISHED);
  });

  it("the pending version when it is in review and has an answer", () => {
    expect(generationVersionId(item({ pending: pending("in_review", true) }))).toBe(PENDING);
    // Also for an item never published: the change in review is what there is.
    expect(
      generationVersionId(item({ publishedVersionId: null, pending: pending("in_review", true) })),
    ).toBe(PENDING);
  });

  it("a pending version in review with no answer leaves the published one", () => {
    expect(generationVersionId(item({ pending: pending("in_review", false) }))).toBe(PUBLISHED);
    expect(
      generationVersionId(item({ publishedVersionId: null, pending: pending("in_review", false) })),
    ).toBeNull();
  });

  it("a draft is ignored: the published version, or nothing", () => {
    expect(generationVersionId(item({ pending: pending("draft", true) }))).toBe(PUBLISHED);
    expect(
      generationVersionId(item({ publishedVersionId: null, pending: pending("draft", true) })),
    ).toBeNull();
  });

  it("an item with neither is not eligible", () => {
    expect(generationVersionId(item({ publishedVersionId: null }))).toBeNull();
  });

  it("an archived item is not eligible, whatever it has", () => {
    expect(generationVersionId(item({ archived: true }))).toBeNull();
    expect(
      generationVersionId(item({ archived: true, pending: pending("in_review", true) })),
    ).toBeNull();
  });
});

// ----- What a generation asks for -----

const AT = Date.parse("2026-03-01T12:00:00.000Z");

/** The id of the n-th item: they sort as their numbers do. */
const itemId = (n: number) => `01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;

const active = (text: string): FaqGenerationQuestion => ({ text, active: true });
const turnedOff = (text: string): FaqGenerationQuestion => ({ text, active: false });

/** `count` questions in use, each with its own text. */
const activeQuestions = (count: number, prefix = "Question") =>
  Array.from({ length: count }, (_unused, n) => active(`${prefix} ${n + 1}?`));

/** The n-th item, changed `n` minutes after `AT`, so a higher number was changed more recently. */
function item(n: number, questions: FaqGenerationQuestion[] = []) {
  return { itemId: itemId(n), updatedAt: new Date(AT + n * 60_000), questions };
}

/** `count` items with no question, numbered from 1. */
const items = (count: number) => Array.from({ length: count }, (_unused, n) => item(n + 1));

function plan(over: Partial<FaqGenerationPlanInput> = {}) {
  return planGeneration({
    least: 50,
    most: 200,
    activeQuestions: 0,
    items: [],
    offBase: [],
    ...over,
  });
}

/** Every `want` of the items of a plan, added up. */
const wantedForItems = (p: ReturnType<typeof plan>) =>
  p.items.reduce((sum, entry) => sum + entry.want, 0);

describe("planGeneration", () => {
  it("its numbers are the contract's own limits", () => {
    expect(FAQ_GENERATION_OFF_BASE_MIN).toBe(10);
    expect(FAQ_GENERATION_OFF_BASE_MAX).toBe(KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX);
    expect(FAQ_GENERATION_OFF_BASE_MAX).toBe(30);
    expect(FAQ_GENERATION_ITEM_TARGET_MIN).toBe(KNOWLEDGE_GENERATE_ITEM_WANT_MIN);
    expect(FAQ_GENERATION_ITEM_TARGET_MIN).toBe(1);
    expect(FAQ_GENERATION_ITEM_TARGET_MAX).toBe(KNOWLEDGE_GENERATE_ITEM_WANT_MAX);
    expect(FAQ_GENERATION_ITEM_TARGET_MAX).toBe(8);
    expect(FAQ_GENERATION_ITEMS_MAX).toBe(KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS);
    expect(FAQ_GENERATION_ITEMS_MAX).toBe(100);
    expect(FAQ_GENERATION_TOTAL_MAX).toBe(KNOWLEDGE_GENERATE_WANT_TOTAL_MAX);
    expect(FAQ_GENERATION_TOTAL_MAX).toBe(300);
    expect(FAQ_GENERATION_ITEM_EXISTING_MAX).toBe(KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS);
    expect(FAQ_GENERATION_ITEM_EXISTING_MAX).toBe(10);
    expect(FAQ_GENERATION_OFF_BASE_EXISTING_MAX).toBe(
      KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
    );
    expect(FAQ_GENERATION_OFF_BASE_EXISTING_MAX).toBe(60);
  });

  describe("the target of an item", () => {
    it("is the least minus the ten off base, spread over the eligible items, rounded up", () => {
      // (50 - 10) / 10 items = 4 each.
      expect(plan({ items: items(10) }).items.map((entry) => entry.want)).toEqual(
        Array.from({ length: 10 }, () => 4),
      );
      // (50 - 10) / 7 items = 5.7, rounded up to 6.
      expect(plan({ items: items(7) }).items.map((entry) => entry.want)).toEqual(
        Array.from({ length: 7 }, () => 6),
      );
      // (50 - 10) / 5 items = 8, the most an item is asked for.
      expect(plan({ items: items(5) }).items.map((entry) => entry.want)).toEqual(
        Array.from({ length: 5 }, () => 8),
      );
    });

    it("is never above 8, however few the items", () => {
      expect(plan({ items: items(1) }).items).toEqual([
        { itemId: itemId(1), want: 8, existing: [] },
      ]);
      expect(plan({ items: items(4) }).items.every((entry) => entry.want === 8)).toBe(true);
    });

    it("is never below 1, however many the items or however low the least", () => {
      expect(plan({ items: items(41) }).items.every((entry) => entry.want === 1)).toBe(true);
      // A least below the ten off base would make the target zero or less.
      expect(plan({ least: 5, items: items(3) }).items.map((entry) => entry.want)).toEqual([
        1, 1, 1,
      ]);
      expect(plan({ least: 10, items: items(3) }).items.map((entry) => entry.want)).toEqual([
        1, 1, 1,
      ]);
    });

    it("counts every eligible item, the ones that want nothing included", () => {
      // Ten items, eight of them already full: the target is still 40 / 10 = 4.
      const full = Array.from({ length: 8 }, (_unused, n) => item(n + 1, activeQuestions(4)));
      const p = plan({ activeQuestions: 32, items: [...full, item(9), item(10)] });
      expect(p.items.map((entry) => [entry.itemId, entry.want])).toEqual([
        [itemId(10), 4],
        [itemId(9), 4],
      ]);
    });
  });

  describe("what an item wants", () => {
    it("is the target minus its questions in use, never below zero", () => {
      const p = plan({
        activeQuestions: 3 + 8 + 11,
        items: [
          item(1),
          item(2, activeQuestions(3)),
          item(3, activeQuestions(8)),
          item(4, activeQuestions(11)),
          item(5),
        ],
      });
      // The target is 8: the two full items are left out.
      expect(p.items.map((entry) => [entry.itemId, entry.want])).toEqual([
        [itemId(5), 8],
        [itemId(1), 8],
        [itemId(2), 5],
      ]);
    });

    it("an item with turned-off questions still wants its target, and says which it has", () => {
      const withOff = item(1, [
        turnedOff("Do you open on Sundays?"),
        active("Are you open on weekends?"),
        turnedOff("What time do you close?"),
      ]);
      const p = plan({ activeQuestions: 1, items: [withOff] });
      expect(p.items).toEqual([
        {
          itemId: itemId(1),
          // One in use of the eight: seven more. The two turned off do not count.
          want: 7,
          // Told about all three, so that the ones turned off are not written again.
          existing: [
            "Do you open on Sundays?",
            "Are you open on weekends?",
            "What time do you close?",
          ],
        },
      ]);
    });

    it("an item whose questions are all turned off wants its whole target", () => {
      const p = plan({
        items: [item(1, [turnedOff("Do you deliver?"), turnedOff("Do you ship?")])],
      });
      expect(p.items[0]).toMatchObject({
        want: 8,
        existing: ["Do you deliver?", "Do you ship?"],
      });
    });
  });

  describe("off base", () => {
    it("wants what is missing for ten in use", () => {
      // Ten items of four each reach the least with the ten off base: nothing more.
      const full = plan({ items: items(10) });
      expect(full.offBase.want).toBe(10);
      expect(full.total).toBe(50);

      const some = plan({
        activeQuestions: 4,
        items: items(10),
        offBase: activeQuestions(4, "Off base"),
      });
      expect(some.offBase.want).toBe(6);
      expect(some.total).toBe(46);
    });

    it("counts only the ones in use: one turned off is still missing", () => {
      const p = plan({
        activeQuestions: 2,
        items: items(10),
        offBase: [active("Do you sell cars?"), turnedOff("Do you fix bikes?"), active("Any jobs?")],
      });
      expect(p.offBase).toEqual({
        want: 8,
        existing: ["Do you sell cars?", "Do you fix bikes?", "Any jobs?"],
      });
    });

    it("wants nothing with ten or more in use, when the least is reached without it", () => {
      const p = plan({
        activeQuestions: 12,
        items: items(10),
        offBase: activeQuestions(12, "Off base"),
      });
      expect(p.offBase.want).toBe(0);
      expect(wantedForItems(p)).toBe(40);
    });

    it("a small base that cannot reach the least: off base fills up, up to thirty", () => {
      // Three items of eight are 24; with the ten off base, 34 of the 50: 16 more.
      const three = plan({ items: items(3) });
      expect(wantedForItems(three)).toBe(24);
      expect(three.offBase.want).toBe(26);
      expect(three.total).toBe(50);

      // Two items of eight are 16; with ten, 26: 24 more would be 34, above the thirty.
      const two = plan({ items: items(2) });
      expect(wantedForItems(two)).toBe(16);
      expect(two.offBase.want).toBe(30);
      // It cannot reach the least in one go.
      expect(two.total).toBe(46);
    });

    it("with no eligible item at all, off base is all there is to ask for", () => {
      const p = plan();
      expect(p.items).toEqual([]);
      expect(p.offBase.want).toBe(30);
      expect(p.total).toBe(30);
    });

    it("fills up to what is missing and no more", () => {
      // 30 in use elsewhere, no item: the ten off base make 40; ten more reach the 50.
      const p = plan({ activeQuestions: 30 });
      expect(p.offBase.want).toBe(20);
      // With ten off base already in use among them, only the difference is asked for.
      const withTen = plan({ activeQuestions: 40, offBase: activeQuestions(10, "Off base") });
      expect(withTen.offBase.want).toBe(10);
    });

    it("does not fill up when the questions in use and the ones wanted already reach the least", () => {
      // 45 in use elsewhere and forty items of one each: 45 + 40 + 10 is past the least.
      const p = plan({ activeQuestions: 45, items: items(40) });
      expect(p.offBase.want).toBe(10);
      expect(p.items).toHaveLength(40);
    });

    it("counts what every item wants, the ones past the hundred sent included", () => {
      // 190 items of one each, and the ten off base, reach a least of 200:
      // off base is not asked for more, though only a hundred items are sent.
      const p = plan({ least: 200, items: items(190) });
      expect(p.offBase.want).toBe(10);
      expect(p.items).toHaveLength(100);
      expect(p.total).toBe(110);
    });
  });

  describe("the order of the items", () => {
    it("the fewest questions in use first, then the most recently changed, then by id", () => {
      const sameTime = new Date(AT);
      const p = plan({
        activeQuestions: 6,
        items: [
          item(1, activeQuestions(2)),
          item(2),
          item(3, activeQuestions(1)),
          item(4),
          { itemId: itemId(6), updatedAt: sameTime, questions: [] },
          { itemId: itemId(5), updatedAt: sameTime, questions: [] },
          item(7, activeQuestions(3)),
        ],
      });
      expect(p.items.map((entry) => entry.itemId)).toEqual([
        // None in use: the most recently changed first; the two of the same time by id.
        itemId(4),
        itemId(2),
        itemId(5),
        itemId(6),
        // Then one in use, two, three.
        itemId(3),
        itemId(1),
        itemId(7),
      ]);
    });

    it("turned-off questions do not move an item down the order", () => {
      const p = plan({
        activeQuestions: 1,
        items: [
          item(1, activeQuestions(1)),
          item(2, [turnedOff("Do you deliver?"), turnedOff("Do you ship?")]),
        ],
      });
      expect(p.items.map((entry) => entry.itemId)).toEqual([itemId(2), itemId(1)]);
    });

    it("leaves out the items that want nothing", () => {
      const p = plan({
        activeQuestions: 8,
        items: [item(1, activeQuestions(8)), item(2)],
      });
      expect(p.items.map((entry) => entry.itemId)).toEqual([itemId(2)]);
    });
  });

  describe("a large base", () => {
    it("is cut at a hundred items: the first hundred of the order", () => {
      const p = plan({ items: items(150) });
      expect(p.items).toHaveLength(100);
      // None has a question: the hundred most recently changed, the latest first.
      expect(p.items[0]!.itemId).toBe(itemId(150));
      expect(p.items[99]!.itemId).toBe(itemId(51));
      expect(p.items.every((entry) => entry.want === 1)).toBe(true);
      expect(p.offBase.want).toBe(10);
      expect(p.total).toBe(110);
    });

    it("sends the items with the fewest questions before the cut", () => {
      // 120 items of which the first 30 already have their one question.
      const withOne = Array.from({ length: 30 }, (_unused, n) => item(n + 1, activeQuestions(1)));
      const without = Array.from({ length: 90 }, (_unused, n) => item(n + 31));
      const p = plan({ activeQuestions: 30, items: [...withOne, ...without] });
      // The target is 1: only the ninety without a question want one.
      expect(p.items).toHaveLength(90);
      expect(p.items.every((entry) => Number(entry.itemId.slice(-3)) > 30)).toBe(true);
    });
  });

  describe("the room", () => {
    it("with no room nothing is asked for", () => {
      for (const activeCount of [200, 250]) {
        const p = plan({ activeQuestions: activeCount, items: items(10) });
        expect(p, String(activeCount)).toEqual({
          items: [],
          offBase: { want: 0, existing: [] },
          total: 0,
        });
      }
    });

    it("everything asked for fits the room: off base first, then the items in order", () => {
      // 188 in use elsewhere leave room for 12: the ten off base, then two of
      // the eight the first item wants.
      const p = plan({ activeQuestions: 188, items: items(3) });
      expect(p.offBase.want).toBe(10);
      expect(p.items).toEqual([{ itemId: itemId(3), want: 2, existing: [] }]);
      expect(p.total).toBe(12);
    });

    it("a room smaller than what off base wants goes to off base, and no item is sent", () => {
      const p = plan({ activeQuestions: 196, items: items(3) });
      expect(p.offBase.want).toBe(4);
      expect(p.items).toEqual([]);
      expect(p.total).toBe(4);
    });

    it("an item left with nothing is not sent with a want of zero", () => {
      // Room for 18: ten off base, then eight for the first item; the second gets none.
      const p = plan({ activeQuestions: 182, items: items(2) });
      expect(p.items).toEqual([{ itemId: itemId(2), want: 8, existing: [] }]);
      expect(p.total).toBe(18);
    });

    it("off base is served with all it wants before any item, what it fills up with included", () => {
      // Nothing in use and room for 20 only: three items want 24, off base its
      // ten and the 16 missing for the least. Off base takes the whole room.
      const p = plan({ most: 20, items: items(3) });
      expect(p.offBase.want).toBe(20);
      expect(p.items).toEqual([]);
      expect(p.total).toBe(20);
    });

    it("the room is the most minus every question in use, whatever it refers to", () => {
      // 195 in use, none of them of these items or off base: room for five.
      const p = plan({ activeQuestions: 195, items: items(10) });
      expect(p.total).toBe(5);
      expect(p.offBase.want).toBe(5);
      expect(p.items).toEqual([]);
    });
  });

  describe("three hundred in all", () => {
    it("everything asked for added up never passes 300, whatever the room", () => {
      // A hundred items of eight each would be 800.
      const p = plan({ least: 1000, most: 1000, items: items(100) });
      // Off base fills up to its thirty; the items share the 270 left.
      expect(p.offBase.want).toBe(30);
      expect(wantedForItems(p)).toBe(270);
      expect(p.total).toBe(300);
      // 33 items of eight, and the 34th with the six that are left.
      expect(p.items).toHaveLength(34);
      expect(p.items.slice(0, 33).every((entry) => entry.want === 8)).toBe(true);
      expect(p.items[33]!.want).toBe(6);
    });
  });

  describe("existing", () => {
    it("of an item: the first ten texts of its questions, in the order given", () => {
      const fourteen = [
        ...Array.from({ length: 3 }, (_unused, n) => active(`In use ${n + 1}?`)),
        ...Array.from({ length: 11 }, (_unused, n) => turnedOff(`Turned off ${n + 1}?`)),
      ];
      const p = plan({ activeQuestions: 3, items: [item(1, fourteen)] });
      expect(p.items[0]!.want).toBe(5);
      expect(p.items[0]!.existing).toEqual(fourteen.slice(0, 10).map((question) => question.text));
    });

    it("of off base: the first sixty", () => {
      const seventy = Array.from({ length: 70 }, (_unused, n) => turnedOff(`Off base ${n + 1}?`));
      const p = plan({ items: items(10), offBase: seventy });
      expect(p.offBase.want).toBe(10);
      expect(p.offBase.existing).toHaveLength(60);
      expect(p.offBase.existing[0]).toBe("Off base 1?");
      expect(p.offBase.existing[59]).toBe("Off base 60?");
    });

    it("is told even when off base wants nothing", () => {
      const p = plan({
        activeQuestions: 10,
        items: items(10),
        offBase: activeQuestions(10, "Off base"),
      });
      expect(p.offBase.want).toBe(0);
      expect(p.offBase.existing).toHaveLength(10);
    });
  });

  it("nothing wanted anywhere: nothing is asked for", () => {
    const full = Array.from({ length: 10 }, (_unused, n) => item(n + 1, activeQuestions(4)));
    const p = plan({
      activeQuestions: 50,
      items: full,
      offBase: activeQuestions(10, "Off base"),
    });
    expect(p.items).toEqual([]);
    expect(p.offBase.want).toBe(0);
    expect(p.total).toBe(0);
  });

  it("the total is every want added up", () => {
    for (const input of [
      { items: items(10) },
      { items: items(3) },
      { activeQuestions: 188, items: items(3) },
      { activeQuestions: 30 },
      { least: 200, items: items(190) },
    ]) {
      const p = plan(input);
      expect(p.total, JSON.stringify(Object.keys(input))).toBe(wantedForItems(p) + p.offBase.want);
    }
  });

  it("changes nothing it is handed, and decides the same twice", () => {
    const input: FaqGenerationPlanInput = {
      least: 50,
      most: 200,
      activeQuestions: 1,
      items: [item(2), item(1, [active("Do you deliver?")]), item(3)],
      offBase: [turnedOff("Do you sell cars?")],
    };
    const before = JSON.stringify(input);
    const first = planGeneration(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(input.items.map((entry) => entry.itemId)).toEqual([itemId(2), itemId(1), itemId(3)]);
    expect(planGeneration(input)).toEqual(first);
  });
});
