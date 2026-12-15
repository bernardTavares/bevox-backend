/**
 * Unit — the wire formats of the test questions of the FAQ evaluation
 * (src/modules/faq/schemas.ts): the body that adds a question, the body that
 * changes one, the filters of the list, the body of a generation, a question
 * as an answer shows it (what it expects today and its last result
 * included), the page, and the request of a generation as an answer shows
 * it. No database.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  FAQ_EVALUATION_EXPECTATIONS,
  FAQ_EVALUATION_EXPECTS,
  FAQ_EVALUATION_ORIGINS,
  FAQ_EVALUATION_OUTCOMES,
  FAQ_EVALUATION_RESULT_FILTERS,
} from "@/modules/faq/evaluation-policy.js";
import type { FaqEvaluationQuestionRow } from "@/modules/faq/evaluation.repository.js";
import type { FaqAiRequestRow } from "@/modules/faq/repository.js";
import {
  FAQ_ANSWER_MAX,
  FAQ_EXPECTED_TEXT_MAX,
  FAQ_QUERY_MAX,
  FAQ_QUESTION_MAX,
  FaqAiGenerateQuestionsResultSchema,
  FaqAiRequestSchema,
  faqEvaluatedItemOf,
  faqEvaluationGenerateSchema,
  faqEvaluationQuestionCreateSchema,
  faqEvaluationQuestionListQuerySchema,
  faqEvaluationQuestionPatchSchema,
  FaqEvaluationQuestionSchema,
  toFaqAiRequest,
  toFaqEvaluationQuestion,
  toFaqEvaluationQuestionPage,
} from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e2000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e2001";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099e2002";
const RUN = "01890a5d-ac96-774b-bcce-b302099e2003";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099e2004";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099e2005";

const ISO = "2026-03-01T12:30:45.123Z";
const LATER = "2026-03-01T12:45:45.123Z";
const PG_TEXT = "2026-03-01 12:30:45.123+00";

const TEXT = "Are you open on Sundays?";
const ANSWER = "We open at nine, from Monday to Saturday.";
const EXPECTED = "No, we are closed on Sundays.";

function parses(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) {
  return schema.safeParse(value).success;
}

function thrown(fn: () => unknown): { code?: string; message?: string } | null {
  try {
    fn();
  } catch (err) {
    return err as { code?: string; message?: string };
  }
  return null;
}

/** A question held against an item that is published, as the repository hands it. */
function row(over: Partial<FaqEvaluationQuestionRow> = {}): FaqEvaluationQuestionRow {
  return {
    id: QUESTION,
    organization_id: ORG,
    text: TEXT,
    text_key: TEXT.toLowerCase(),
    expectation: "item",
    item_id: ITEM,
    expected_text: null,
    origin: "manual",
    active: true,
    last_run_id: null,
    last_passed: null,
    last_outcome: null,
    last_evaluated_at: null,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(LATER),
    item: {
      question: "What are your opening hours?",
      archived: false,
      published: { answer: ANSWER, sensitive: false },
    },
    ...over,
  };
}

// ----- Adding a question -----

describe("faqEvaluationQuestionCreateSchema", () => {
  it("held against an item: the text and the item", () => {
    expect(
      faqEvaluationQuestionCreateSchema.parse({ text: TEXT, expectation: "item", item_id: ITEM }),
    ).toEqual({ text: TEXT, expectation: "item", item_id: ITEM });
  });

  it("held against a text: the text and the expected text, and the item it is about when given", () => {
    expect(
      faqEvaluationQuestionCreateSchema.parse({
        text: TEXT,
        expectation: "text",
        expected_text: EXPECTED,
      }),
    ).toEqual({ text: TEXT, expectation: "text", expected_text: EXPECTED });
    expect(
      faqEvaluationQuestionCreateSchema.parse({
        text: TEXT,
        expectation: "text",
        expected_text: EXPECTED,
        item_id: ITEM,
      }),
    ).toEqual({ text: TEXT, expectation: "text", expected_text: EXPECTED, item_id: ITEM });
  });

  it("the AI must hand over: the text and nothing else", () => {
    expect(faqEvaluationQuestionCreateSchema.parse({ text: TEXT, expectation: "handoff" })).toEqual(
      { text: TEXT, expectation: "handoff" },
    );
  });

  it("requires what the expectation demands", () => {
    for (const body of [
      { text: TEXT, expectation: "item" },
      { text: TEXT, expectation: "text" },
      { text: TEXT, expectation: "text", item_id: ITEM },
      { expectation: "handoff" },
      { text: TEXT },
      {},
    ]) {
      expect(parses(faqEvaluationQuestionCreateSchema, body), JSON.stringify(body)).toBe(false);
    }
  });

  it("refuses a field the expectation forbids", () => {
    for (const body of [
      { text: TEXT, expectation: "item", item_id: ITEM, expected_text: EXPECTED },
      { text: TEXT, expectation: "handoff", item_id: ITEM },
      { text: TEXT, expectation: "handoff", expected_text: EXPECTED },
      // Not even as null: the key itself is not taken.
      { text: TEXT, expectation: "handoff", item_id: null },
      { text: TEXT, expectation: "item", item_id: ITEM, expected_text: null },
    ]) {
      expect(parses(faqEvaluationQuestionCreateSchema, body), JSON.stringify(body)).toBe(false);
    }
  });

  it("refuses what a person does not choose: the origin, whether it is in use, a result, a reason", () => {
    const base = { text: TEXT, expectation: "handoff" };
    for (const extra of [
      { origin: "generated" },
      { active: false },
      { last_result: null },
      { id: QUESTION },
      { organization_id: ORG },
      { base_revision: 1 },
      { reason: "Example reason" },
    ]) {
      expect(
        parses(faqEvaluationQuestionCreateSchema, { ...base, ...extra }),
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it("trims the texts, and measures them trimmed: a question's limit, and an answer's", () => {
    expect(FAQ_EXPECTED_TEXT_MAX).toBe(FAQ_ANSWER_MAX);
    const parsed = faqEvaluationQuestionCreateSchema.parse({
      text: `  ${TEXT}  `,
      expectation: "text",
      expected_text: `\n${EXPECTED}\t`,
    });
    expect(parsed).toMatchObject({ text: TEXT, expected_text: EXPECTED });

    const at = (text: string, expected_text: string) =>
      parses(faqEvaluationQuestionCreateSchema, { text, expectation: "text", expected_text });
    expect(at("q".repeat(FAQ_QUESTION_MAX), "e".repeat(FAQ_EXPECTED_TEXT_MAX))).toBe(true);
    expect(at(`  ${"q".repeat(FAQ_QUESTION_MAX)}  `, EXPECTED)).toBe(true);
    expect(at("q".repeat(FAQ_QUESTION_MAX + 1), EXPECTED)).toBe(false);
    expect(at(TEXT, "e".repeat(FAQ_EXPECTED_TEXT_MAX + 1))).toBe(false);
    expect(at("   ", EXPECTED)).toBe(false);
    expect(at(TEXT, "   ")).toBe(false);
  });

  it("refuses an expectation it does not know, and an item that is no UUID", () => {
    expect(parses(faqEvaluationQuestionCreateSchema, { text: TEXT, expectation: "answer" })).toBe(
      false,
    );
    expect(
      parses(faqEvaluationQuestionCreateSchema, { text: TEXT, expectation: "item", item_id: "x" }),
    ).toBe(false);
    for (const body of [null, "x", [], 3]) {
      expect(parses(faqEvaluationQuestionCreateSchema, body)).toBe(false);
    }
  });
});

// ----- Changing a question -----

describe("faqEvaluationQuestionPatchSchema", () => {
  it("takes any of the five fields, alone or together", () => {
    for (const body of [
      { text: TEXT },
      { expectation: "handoff" },
      { item_id: ITEM },
      { expected_text: EXPECTED },
      { active: false },
      { expectation: "text", expected_text: EXPECTED, item_id: null },
      { text: TEXT, expectation: "item", item_id: ITEM, expected_text: null, active: true },
    ]) {
      expect(faqEvaluationQuestionPatchSchema.parse(body), JSON.stringify(body)).toEqual(body);
    }
  });

  it("null clears the item or the expected text; nothing else takes null", () => {
    expect(parses(faqEvaluationQuestionPatchSchema, { item_id: null })).toBe(true);
    expect(parses(faqEvaluationQuestionPatchSchema, { expected_text: null })).toBe(true);
    for (const body of [{ text: null }, { expectation: null }, { active: null }]) {
      expect(parses(faqEvaluationQuestionPatchSchema, body), JSON.stringify(body)).toBe(false);
    }
  });

  it("needs at least one field", () => {
    expect(parses(faqEvaluationQuestionPatchSchema, {})).toBe(false);
    expect(parses(faqEvaluationQuestionPatchSchema, { text: undefined })).toBe(false);
  });

  it("carries no base revision: a question has none; and nothing a person does not choose", () => {
    for (const extra of [
      { base_revision: 1 },
      { origin: "manual" },
      { last_result: null },
      { reason: "Example reason" },
    ]) {
      expect(
        parses(faqEvaluationQuestionPatchSchema, { active: true, ...extra }),
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it("trims and measures the texts as a creation does", () => {
    expect(faqEvaluationQuestionPatchSchema.parse({ text: `  ${TEXT} ` })).toEqual({ text: TEXT });
    expect(parses(faqEvaluationQuestionPatchSchema, { text: "   " })).toBe(false);
    expect(parses(faqEvaluationQuestionPatchSchema, { text: "q".repeat(501) })).toBe(false);
    expect(parses(faqEvaluationQuestionPatchSchema, { expected_text: "   " })).toBe(false);
    expect(parses(faqEvaluationQuestionPatchSchema, { expected_text: "e".repeat(4001) })).toBe(
      false,
    );
    expect(parses(faqEvaluationQuestionPatchSchema, { item_id: "x" })).toBe(false);
    expect(parses(faqEvaluationQuestionPatchSchema, { active: "yes" })).toBe(false);
  });

  it("does not judge the question as a whole: the service does, against what is stored", () => {
    // Alone these would not make a valid question; with what is stored they may.
    expect(parses(faqEvaluationQuestionPatchSchema, { expectation: "item" })).toBe(true);
    expect(
      parses(faqEvaluationQuestionPatchSchema, { expectation: "handoff", item_id: ITEM }),
    ).toBe(true);
  });
});

// ----- The filters of the list, and a generation's body -----

describe("faqEvaluationQuestionListQuerySchema", () => {
  it("takes no filter at all", () => {
    expect(faqEvaluationQuestionListQuerySchema.parse({})).toEqual({});
  });

  it("reads a yes or no of the query string, and takes one already read", () => {
    expect(faqEvaluationQuestionListQuerySchema.parse({ active: "true" })).toEqual({
      active: true,
    });
    expect(faqEvaluationQuestionListQuerySchema.parse({ active: "false" })).toEqual({
      active: false,
    });
    // What the service checks again is what the route already parsed.
    expect(faqEvaluationQuestionListQuerySchema.parse({ active: true })).toEqual({ active: true });
    expect(faqEvaluationQuestionListQuerySchema.parse({ active: false })).toEqual({
      active: false,
    });
    for (const active of ["yes", "1", "", "TRUE", 1, null]) {
      expect(parses(faqEvaluationQuestionListQuerySchema, { active }), JSON.stringify(active)).toBe(
        false,
      );
    }
  });

  it("takes every origin, every result and an item", () => {
    for (const origin of FAQ_EVALUATION_ORIGINS) {
      expect(faqEvaluationQuestionListQuerySchema.parse({ origin })).toEqual({ origin });
    }
    for (const result of FAQ_EVALUATION_RESULT_FILTERS) {
      expect(faqEvaluationQuestionListQuerySchema.parse({ result })).toEqual({ result });
    }
    expect(faqEvaluationQuestionListQuerySchema.parse({ item_id: ITEM })).toEqual({
      item_id: ITEM,
    });
    expect(parses(faqEvaluationQuestionListQuerySchema, { origin: "imported" })).toBe(false);
    expect(parses(faqEvaluationQuestionListQuerySchema, { result: "pending" })).toBe(false);
    expect(parses(faqEvaluationQuestionListQuerySchema, { item_id: "x" })).toBe(false);
  });

  it("trims the part of the text, 1 to 200 characters", () => {
    expect(faqEvaluationQuestionListQuerySchema.parse({ q: "  sundays " })).toEqual({
      q: "sundays",
    });
    expect(parses(faqEvaluationQuestionListQuerySchema, { q: "s".repeat(FAQ_QUERY_MAX) })).toBe(
      true,
    );
    expect(parses(faqEvaluationQuestionListQuerySchema, { q: "s".repeat(FAQ_QUERY_MAX + 1) })).toBe(
      false,
    );
    expect(parses(faqEvaluationQuestionListQuerySchema, { q: "   " })).toBe(false);
  });

  it("lets the page parameters sit next to the filters, and keeps none of them", () => {
    expect(
      faqEvaluationQuestionListQuerySchema.parse({ origin: "usage", page: "2", per_page: "5" }),
    ).toEqual({ origin: "usage" });
  });
});

describe("faqEvaluationGenerateSchema", () => {
  it("takes a body with no field: the server decides what to ask for", () => {
    expect(faqEvaluationGenerateSchema.parse({})).toEqual({});
    for (const body of [{ want: 10 }, { items: [] }, { reason: "x" }, { base_revision: 1 }]) {
      expect(parses(faqEvaluationGenerateSchema, body), JSON.stringify(body)).toBe(false);
    }
    expect(parses(faqEvaluationGenerateSchema, null)).toBe(false);
  });
});

// ----- A question as an answer shows it -----

describe("toFaqEvaluationQuestion", () => {
  it("shows a question held against a published item: it expects an answer today", () => {
    expect(toFaqEvaluationQuestion(row())).toEqual({
      id: QUESTION,
      text: TEXT,
      expectation: "item",
      item_id: ITEM,
      item_question: "What are your opening hours?",
      expected_text: null,
      origin: "manual",
      active: true,
      expects_now: "answer",
      last_result: null,
      created_at: ISO,
      updated_at: LATER,
    });
  });

  it("leaves only the declared keys: not the organization, not who added it, not the item's answer", () => {
    const shown = toFaqEvaluationQuestion(row());
    expect(Object.keys(shown).sort()).toEqual(
      [
        "id",
        "text",
        "expectation",
        "item_id",
        "item_question",
        "expected_text",
        "origin",
        "active",
        "expects_now",
        "last_result",
        "created_at",
        "updated_at",
      ].sort(),
    );
    const text = JSON.stringify(shown);
    expect(text).not.toContain(ORG);
    expect(text).not.toContain(USER_ID);
    expect(text).not.toContain(ANSWER);
    expect(text).not.toContain(TEXT.toLowerCase());
  });

  describe("what it expects today", () => {
    const expects = (over: Partial<FaqEvaluationQuestionRow>) =>
      toFaqEvaluationQuestion(row(over)).expects_now;
    const item = row().item!;

    it("held against an item: a handoff when the item is archived, has nothing published or is sensitive", () => {
      expect(expects({ item: { ...item, archived: true } })).toBe("handoff");
      expect(expects({ item: { ...item, archived: true, published: null } })).toBe("handoff");
      expect(expects({ item: { ...item, published: null } })).toBe("handoff");
      expect(expects({ item: { ...item, published: { answer: ANSWER, sensitive: true } } })).toBe(
        "handoff",
      );
      expect(expects({ item: { ...item, published: { answer: null, sensitive: false } } })).toBe(
        "handoff",
      );
      expect(expects({})).toBe("answer");
    });

    it("held against a text: an answer, whatever became of the item it is about", () => {
      const text = { expectation: "text", expected_text: EXPECTED } as const;
      expect(expects({ ...text })).toBe("answer");
      expect(expects({ ...text, item: { ...item, archived: true, published: null } })).toBe(
        "answer",
      );
      expect(expects({ ...text, item_id: null, item: null })).toBe("answer");
    });

    it("a question that expects a handoff: a handoff", () => {
      expect(expects({ expectation: "handoff", item_id: null, item: null })).toBe("handoff");
    });

    it("is one of the two the module names", () => {
      expect([...FaqEvaluationQuestionSchema.shape.expects_now.options].sort()).toEqual(
        [...FAQ_EVALUATION_EXPECTS].sort(),
      );
    });
  });

  it("shows the item's question as it is now; null without an item", () => {
    expect(
      toFaqEvaluationQuestion(row({ item: { ...row().item!, question: "When do you open?" } }))
        .item_question,
    ).toBe("When do you open?");
    const offBase = toFaqEvaluationQuestion(
      row({ expectation: "handoff", item_id: null, item: null }),
    );
    expect(offBase).toMatchObject({ item_id: null, item_question: null });
  });

  it("shows the last result: whether it passed, what the AI did, when and in which round", () => {
    const measured = row({
      last_run_id: RUN,
      last_passed: false,
      last_outcome: "handoff",
      last_evaluated_at: new Date(LATER),
    });
    expect(toFaqEvaluationQuestion(measured).last_result).toEqual({
      passed: false,
      outcome: "handoff",
      evaluated_at: LATER,
      run_id: RUN,
    });
    expect(
      toFaqEvaluationQuestion({ ...measured, last_passed: true, last_outcome: "answered" })
        .last_result,
    ).toMatchObject({ passed: true, outcome: "answered" });
  });

  it("a question never measured shows no last result", () => {
    expect(toFaqEvaluationQuestion(row()).last_result).toBeNull();
  });

  it("dates given as the driver's text leave as the same ISO strings", () => {
    const shown = toFaqEvaluationQuestion(
      row({
        created_at: PG_TEXT as unknown as Date,
        updated_at: PG_TEXT as unknown as Date,
        last_run_id: RUN,
        last_passed: true,
        last_outcome: "answered",
        last_evaluated_at: PG_TEXT as unknown as Date,
      }),
    );
    expect(shown.created_at).toBe(ISO);
    expect(shown.updated_at).toBe(ISO);
    expect(shown.last_result?.evaluated_at).toBe(ISO);
  });

  it("shows every expectation, every origin and every outcome the module names", () => {
    expect([...FaqEvaluationQuestionSchema.shape.expectation.options].sort()).toEqual(
      [...FAQ_EVALUATION_EXPECTATIONS].sort(),
    );
    expect([...FaqEvaluationQuestionSchema.shape.origin.options].sort()).toEqual(
      [...FAQ_EVALUATION_ORIGINS].sort(),
    );
    expect(
      [...FaqEvaluationQuestionSchema.shape.last_result.unwrap().shape.outcome.options].sort(),
    ).toEqual([...FAQ_EVALUATION_OUTCOMES].sort());
    for (const origin of FAQ_EVALUATION_ORIGINS) {
      expect(toFaqEvaluationQuestion(row({ origin })).origin).toBe(origin);
    }
  });

  it("a row that does not fit is an error, not a silent pass", () => {
    const bad: Array<Partial<FaqEvaluationQuestionRow>> = [
      { expectation: "answer" as FaqEvaluationQuestionRow["expectation"] },
      { origin: "imported" as FaqEvaluationQuestionRow["origin"] },
      { id: "not-a-uuid" },
      // Measured, but with no outcome or no round: the four come together.
      { last_passed: true, last_evaluated_at: new Date(LATER), last_run_id: RUN },
      { last_passed: true, last_evaluated_at: new Date(LATER), last_outcome: "answered" },
      { last_passed: true, last_outcome: "answered", last_run_id: RUN },
      { last_passed: true, last_outcome: "passed" as never, last_run_id: RUN },
      // Held against a text that has none.
      { expectation: "text", expected_text: null },
    ];
    for (const over of bad) {
      expect(thrown(() => toFaqEvaluationQuestion(row(over)))?.code, JSON.stringify(over)).toBe(
        "INTERNAL",
      );
    }
  });
});

describe("faqEvaluatedItemOf", () => {
  it("the item in the state that is published: whether it is archived, and its published version", () => {
    expect(faqEvaluatedItemOf(row())).toEqual({
      archived: false,
      version: { answer: ANSWER, sensitive: false },
    });
    expect(
      faqEvaluatedItemOf(row({ item: { ...row().item!, archived: true, published: null } })),
    ).toEqual({ archived: true, version: null });
  });

  it("null for a question that refers to no item", () => {
    expect(faqEvaluatedItemOf(row({ item_id: null, item: null }))).toBeNull();
  });
});

describe("toFaqEvaluationQuestionPage", () => {
  it("wraps the questions with the page, as the list of items does", () => {
    const page = toFaqEvaluationQuestionPage([row(), row({ active: false })], 2, 2, 5);
    expect(page.pagination).toEqual({ page: 2, per_page: 2, total: 5, total_pages: 3 });
    expect(page.data).toEqual([
      toFaqEvaluationQuestion(row()),
      toFaqEvaluationQuestion(row({ active: false })),
    ]);
  });

  it("an empty page has one page in all", () => {
    expect(toFaqEvaluationQuestionPage([], 1, 20, 0)).toEqual({
      data: [],
      pagination: { page: 1, per_page: 20, total: 0, total_pages: 1 },
    });
  });
});

// ----- The request of a generation, as an answer shows it -----

describe("a generation of test questions, as a request shows it", () => {
  function requestRow(over: Partial<FaqAiRequestRow> = {}): FaqAiRequestRow {
    return {
      id: REQUEST,
      organization_id: ORG,
      kind: "generate_questions",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(LATER),
      created_at: new Date(ISO),
      finished_at: null,
      ...over,
    };
  }

  it("queued: about no item and no version, with no result yet", () => {
    expect(toFaqAiRequest(requestRow())).toEqual({
      id: REQUEST,
      kind: "generate_questions",
      state: "queued",
      item_id: null,
      version_id: null,
      result: null,
      error_code: null,
      usage: null,
      created_at: ISO,
      deadline_at: LATER,
      finished_at: null,
    });
    expect(FaqAiRequestSchema.shape.kind.options).toContain("generate_questions");
  });

  it("done: the four counts, and what the model consumed", () => {
    const shown = toFaqAiRequest(
      requestRow({
        state: "done",
        result_json: { written: 40, inserted: 33, skipped: 7, dropped: 2 },
        input_tokens: 9000,
        output_tokens: 1800,
        cost_usd_micros: 4200,
        model: "example/model",
        finished_at: new Date(LATER),
      }),
    );
    expect(shown).toMatchObject({
      state: "done",
      result: { written: 40, inserted: 33, skipped: 7, dropped: 2 },
      usage: {
        input_tokens: 9000,
        output_tokens: 1800,
        cost_usd_micros: 4200,
        model: "example/model",
      },
      finished_at: LATER,
    });
  });

  it("shows only the counts: a key that is not one of the four never leaves", () => {
    const shown = toFaqAiRequest(
      requestRow({
        state: "done",
        result_json: {
          written: 1,
          inserted: 1,
          skipped: 0,
          dropped: 0,
          questions: [{ text: TEXT, item_id: null }],
        },
        finished_at: new Date(LATER),
      }),
    );
    expect(shown.result).toEqual({ written: 1, inserted: 1, skipped: 0, dropped: 0 });
    expect(JSON.stringify(shown)).not.toContain(TEXT);
  });

  it("the counts are whole numbers, all four", () => {
    expect(
      parses(FaqAiGenerateQuestionsResultSchema, {
        written: 0,
        inserted: 0,
        skipped: 0,
        dropped: 0,
      }),
    ).toBe(true);
    for (const result of [
      { written: 1, inserted: 1, skipped: 0 },
      { written: 1.5, inserted: 1, skipped: 0, dropped: 0 },
      { written: 1, inserted: 1, skipped: 0, dropped: 0, questions: [] },
    ]) {
      expect(parses(FaqAiGenerateQuestionsResultSchema, result), JSON.stringify(result)).toBe(
        false,
      );
    }
  });

  it("failed: the code, and no result", () => {
    expect(
      toFaqAiRequest(
        requestRow({ state: "failed", error_code: "timeout", finished_at: new Date(LATER) }),
      ),
    ).toMatchObject({ state: "failed", result: null, error_code: "timeout" });
  });

  it("a done generation whose counts do not fit is an error, not a silent pass", () => {
    for (const result_json of [
      null,
      {},
      { written: 2, inserted: 2, skipped: 0 },
      { written: "2", inserted: 2, skipped: 0, dropped: 0 },
      // The result of another kind.
      { suggestion: "Yes.", missing: [], used_item_ids: [], compared: 0 },
    ]) {
      expect(
        thrown(() => toFaqAiRequest(requestRow({ state: "done", result_json })))?.code,
        JSON.stringify(result_json),
      ).toBe("INTERNAL");
    }
  });
});
