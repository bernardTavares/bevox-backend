/**
 * Unit — the wire formats of the FAQ requests that call a language model
 * (src/modules/faq/schemas.ts): the two bodies, the request as an answer
 * shows it, and the validation a version shows. No database.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_FINDING_TYPES,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
} from "@/integration/knowledge-messages.schema.js";
import {
  FAQ_AI_ERRORS,
  FAQ_AI_ASKED_KINDS,
  FAQ_AI_KINDS,
  FAQ_AI_STATES,
  FAQ_VALIDATION_STATES,
} from "@/modules/faq/policy.js";
import type { FaqAiRequestRow, FaqVersionView } from "@/modules/faq/repository.js";
import {
  faqAiSuggestAnswerSchema,
  faqAiValidateSchema,
  FaqAiRequestSchema,
  FaqValidationFindingSchema,
  FaqVersionValidationSchema,
  FAQ_QUESTION_MAX,
  toFaqAiRequest,
  toFaqVersion,
} from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f3000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f3001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099f3002";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f3003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099f3004";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f3005";

const ISO = "2026-03-01T12:30:45.123Z";
const LATER = "2026-03-01T12:32:45.123Z";
const PG_TEXT = "2026-03-01 12:30:45.123+00";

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

function requestRow(over: Partial<FaqAiRequestRow> = {}): FaqAiRequestRow {
  return {
    id: REQUEST,
    organization_id: ORG,
    kind: "suggest_answer",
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

function version(over: Partial<FaqVersionView> = {}): FaqVersionView {
  return {
    id: VERSION,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "draft",
    question: "Do you deliver?",
    question_key: "do you deliver?",
    answer: null,
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(ISO),
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: null,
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
}

const finding = { type: "overlap", item_id: OTHER_ITEM, explanation: "Example explanation." };

// ----- Bodies -----

describe("faqAiSuggestAnswerSchema", () => {
  it("takes a question, trimmed; the category and the item are optional", () => {
    expect(faqAiSuggestAnswerSchema.parse({ question: "  Do you deliver?  " })).toEqual({
      question: "Do you deliver?",
    });
    expect(
      faqAiSuggestAnswerSchema.parse({
        question: "Do you deliver?",
        category: " Delivery ",
        item_id: ITEM,
      }),
    ).toEqual({ question: "Do you deliver?", category: "Delivery", item_id: ITEM });
    expect(faqAiSuggestAnswerSchema.parse({ question: "Do you deliver?", category: null })).toEqual(
      { question: "Do you deliver?", category: null },
    );
  });

  it("the question is 1 to 500 characters after trimming, as the contract's", () => {
    expect(FAQ_QUESTION_MAX).toBe(KNOWLEDGE_QUESTION_MAX_LENGTH);
    expect(parses(faqAiSuggestAnswerSchema, { question: "q".repeat(500) })).toBe(true);
    expect(parses(faqAiSuggestAnswerSchema, { question: `  ${"q".repeat(500)}  ` })).toBe(true);
    expect(parses(faqAiSuggestAnswerSchema, { question: "q".repeat(501) })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question: "   " })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question: "" })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, {})).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question: 3 })).toBe(false);
  });

  it("the category is 1 to 80 characters, and the item a uuid", () => {
    const question = "Do you deliver?";
    expect(parses(faqAiSuggestAnswerSchema, { question, category: "c".repeat(80) })).toBe(true);
    expect(parses(faqAiSuggestAnswerSchema, { question, category: "c".repeat(81) })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question, category: "  " })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question, item_id: "abc" })).toBe(false);
    expect(parses(faqAiSuggestAnswerSchema, { question, item_id: null })).toBe(false);
  });

  it("refuses an unknown key: an answer, a locale, a reason", () => {
    const question = "Do you deliver?";
    for (const extra of [{ answer: "Yes." }, { locale: "en" }, { reason: "Example reason" }]) {
      expect(parses(faqAiSuggestAnswerSchema, { question, ...extra }), JSON.stringify(extra)).toBe(
        false,
      );
    }
    expect(parses(faqAiSuggestAnswerSchema, undefined)).toBe(false);
  });
});

describe("faqAiValidateSchema", () => {
  it("takes no field: not a base revision, not a reason", () => {
    expect(faqAiValidateSchema.parse({})).toEqual({});
    for (const body of [{ base_revision: 1 }, { reason: "Example reason" }, [], "x", null]) {
      expect(parses(faqAiValidateSchema, body), JSON.stringify(body)).toBe(false);
    }
  });
});

// ----- A version's validation -----

describe("toFaqVersion, the validation", () => {
  it("a version never validated shows none", () => {
    expect(toFaqVersion(version()).validation).toBeNull();
  });

  it("shows what the validation concluded, what it found and when", () => {
    const shown = toFaqVersion(
      version({
        validation_state: "findings",
        validation_json: { compared: 3, findings: [finding] },
        validated_at: new Date(LATER),
        validation_request_id: REQUEST,
      }),
    );
    expect(shown.validation).toEqual({
      state: "findings",
      compared: 3,
      findings: [finding],
      validated_at: LATER,
    });
    // The request that validated it is not part of the answer.
    expect(JSON.stringify(shown)).not.toContain(REQUEST);
  });

  it("consistent comes with no finding; a date as the driver's text leaves as ISO", () => {
    const shown = toFaqVersion(
      version({
        validation_state: "consistent",
        validation_json: { compared: 0, findings: [] },
        validated_at: PG_TEXT as unknown as Date,
      }),
    );
    expect(shown.validation).toEqual({
      state: "consistent",
      compared: 0,
      findings: [],
      validated_at: ISO,
    });
  });

  it("leaves only the declared keys of a finding", () => {
    const shown = toFaqVersion(
      version({
        validation_state: "findings",
        validation_json: {
          compared: 1,
          findings: [{ ...finding, severity: "high" }],
          summary: "x",
        },
        validated_at: new Date(LATER),
      }),
    );
    expect(shown.validation).toEqual({
      state: "findings",
      compared: 1,
      findings: [finding],
      validated_at: LATER,
    });
  });

  it("a stored validation that does not fit is an error, not a silent pass", () => {
    for (const validation_json of [
      null,
      "text",
      { findings: [] },
      { compared: 1, findings: "none" },
      { compared: 1, findings: [{ ...finding, type: "typo" }] },
    ]) {
      const bad = version({
        validation_state: "findings",
        validation_json,
        validated_at: new Date(LATER),
      });
      expect(thrown(() => toFaqVersion(bad))?.code, JSON.stringify(validation_json)).toBe(
        "INTERNAL",
      );
    }
    const badState = version({
      validation_state: "unsure" as FaqVersionView["validation_state"],
      validation_json: { compared: 0, findings: [] },
      validated_at: new Date(LATER),
    });
    expect(thrown(() => toFaqVersion(badState))?.code).toBe("INTERNAL");
  });

  it("names the vocabularies the module and the contract use", () => {
    expect([...FaqVersionValidationSchema.shape.state.options].sort()).toEqual(
      [...FAQ_VALIDATION_STATES].sort(),
    );
    expect([...FaqValidationFindingSchema.shape.type.options].sort()).toEqual(
      [...KNOWLEDGE_FINDING_TYPES].sort(),
    );
  });
});

// ----- The request, as an answer shows it -----

describe("toFaqAiRequest", () => {
  it("a queued request: no result, no error, nothing consumed yet", () => {
    expect(toFaqAiRequest(requestRow({ item_id: ITEM }))).toEqual({
      id: REQUEST,
      kind: "suggest_answer",
      state: "queued",
      item_id: ITEM,
      version_id: null,
      result: null,
      error_code: null,
      usage: null,
      created_at: ISO,
      deadline_at: LATER,
      finished_at: null,
    });
  });

  it("a suggestion that was done: the result of the kind, and what the model consumed", () => {
    const shown = toFaqAiRequest(
      requestRow({
        state: "done",
        result_json: {
          suggestion: "Yes, we deliver on weekdays.",
          missing: ["The delivery fee"],
          used_item_ids: [OTHER_ITEM],
          compared: 4,
        },
        input_tokens: 1200,
        output_tokens: 85,
        cost_usd_micros: 231,
        model: "example/model",
        finished_at: new Date(LATER),
      }),
    );
    expect(shown).toMatchObject({
      state: "done",
      result: {
        suggestion: "Yes, we deliver on weekdays.",
        missing: ["The delivery fee"],
        used_item_ids: [OTHER_ITEM],
        compared: 4,
      },
      error_code: null,
      usage: {
        input_tokens: 1200,
        output_tokens: 85,
        cost_usd_micros: 231,
        model: "example/model",
      },
      finished_at: LATER,
    });
  });

  it("a validation that was done: the verdict, the count and the findings", () => {
    const shown = toFaqAiRequest(
      requestRow({
        kind: "validate",
        state: "done",
        item_id: ITEM,
        version_id: VERSION,
        result_json: { verdict: "findings", compared: 2, findings: [finding] },
        finished_at: new Date(LATER),
      }),
    );
    expect(shown).toMatchObject({
      kind: "validate",
      state: "done",
      item_id: ITEM,
      version_id: VERSION,
      result: { verdict: "findings", compared: 2, findings: [finding] },
      usage: null,
    });
  });

  it("a failed request: the code, no result; an estimate the harness could not make is null", () => {
    const shown = toFaqAiRequest(
      requestRow({
        state: "failed",
        error_code: "llm_failed",
        input_tokens: 300,
        output_tokens: 0,
        cost_usd_micros: null,
        model: "example/model",
        finished_at: new Date(LATER),
      }),
    );
    expect(shown).toMatchObject({
      state: "failed",
      result: null,
      error_code: "llm_failed",
      usage: { input_tokens: 300, output_tokens: 0, cost_usd_micros: null, model: "example/model" },
    });
  });

  it.each([...FAQ_AI_ERRORS])("shows the error code %s", (code) => {
    expect(
      toFaqAiRequest(
        requestRow({ state: "failed", error_code: code, finished_at: new Date(LATER) }),
      ).error_code,
    ).toBe(code);
  });

  it("leaves only the declared keys: not who asked, not the organization", () => {
    const shown = toFaqAiRequest(
      requestRow({
        state: "done",
        result_json: {
          suggestion: "Yes.",
          missing: [],
          used_item_ids: [],
          compared: 0,
          confidence: 0.9,
        },
        finished_at: new Date(LATER),
      }),
    );
    expect(Object.keys(shown).sort()).toEqual(
      [
        "id",
        "kind",
        "state",
        "item_id",
        "version_id",
        "result",
        "error_code",
        "usage",
        "created_at",
        "deadline_at",
        "finished_at",
      ].sort(),
    );
    expect(shown.result).toEqual({
      suggestion: "Yes.",
      missing: [],
      used_item_ids: [],
      compared: 0,
    });
    expect(JSON.stringify(shown)).not.toContain(USER_ID);
    expect(JSON.stringify(shown)).not.toContain(ORG);
  });

  it("dates given as the driver's text leave as the same ISO strings", () => {
    const shown = toFaqAiRequest(
      requestRow({
        created_at: PG_TEXT as unknown as Date,
        deadline_at: PG_TEXT as unknown as Date,
      }),
    );
    expect(shown.created_at).toBe(ISO);
    expect(shown.deadline_at).toBe(ISO);
  });

  it("a row that does not fit is an error, not a silent pass", () => {
    const bad: Array<Partial<FaqAiRequestRow>> = [
      // A triage is never shown: the system opens it, and nobody reads it.
      { kind: "triage" },
      { kind: "triage", state: "done", result_json: { outcome: "new" } },
      // Nor is a message to the auditor: it is read in the conversation.
      { kind: "audit_chat" },
      { kind: "audit_chat", state: "done", result_json: { cited_items: 1, proposal: false } },
      { state: "running" as FaqAiRequestRow["state"] },
      { state: "failed", error_code: "some_new_code" },
      { state: "done", result_json: null },
      { state: "done", result_json: { suggestion: "Yes." } },
      { kind: "validate", state: "done", result_json: { verdict: "unsure", findings: [] } },
    ];
    for (const over of bad) {
      expect(thrown(() => toFaqAiRequest(requestRow(over)))?.code, JSON.stringify(over)).toBe(
        "INTERNAL",
      );
    }
  });

  it("names the kinds a person asks for, and the states and the codes the module uses", () => {
    expect([...FaqAiRequestSchema.shape.kind.options].sort()).toEqual(
      [...FAQ_AI_ASKED_KINDS].sort(),
    );
    // The triage is a kind of the module, and of no answer.
    expect(FAQ_AI_KINDS).toContain("triage");
    expect(FaqAiRequestSchema.shape.kind.options).not.toContain("triage");
    expect([...FaqAiRequestSchema.shape.state.options].sort()).toEqual([...FAQ_AI_STATES].sort());
    expect([...FaqAiRequestSchema.shape.error_code.unwrap().options].sort()).toEqual(
      [...FAQ_AI_ERRORS].sort(),
    );
  });
});
