import { describe, expect, it } from "vitest";
import {
  CompleteCallbackSchema,
  KNOWLEDGE_GAP_MODES,
  KNOWLEDGE_GAP_QUERY_MAX_LENGTH,
  KnowledgeGapSchema,
  MAX_KNOWLEDGE_GAPS,
  ProposalSchema,
  StatusCallbackSchema,
  parseKnowledgeGaps,
} from "@/integration/harness-callbacks.schema.js";

describe("ProposalSchema action enum (P3b)", () => {
  it("aceita create-refund", () => {
    expect(
      ProposalSchema.safeParse({
        action: "create-refund",
        params: { charge_id: "x", amount: 10, reason_code: "duplicate" },
        idempotency_key: "k1",
      }).success,
    ).toBe(true);
  });
  it("segue aceitando create-charge", () => {
    expect(
      ProposalSchema.safeParse({ action: "create-charge", params: {}, idempotency_key: "k" })
        .success,
    ).toBe(true);
  });
  it("rejeita create-package (não é ação distinta = create-charge(package))", () => {
    expect(
      ProposalSchema.safeParse({ action: "create-package", params: {}, idempotency_key: "k" })
        .success,
    ).toBe(false);
  });
});

// Dispatch-contract amendment (canon PRD §10.4, aceito 2026-06-03): the harness
// emits PATCH /status='dead_letter' on attempts-exhaustion.
describe("StatusCallbackSchema — dead_letter (amendment 2026-06-03)", () => {
  it("aceita dead_letter", () => {
    expect(StatusCallbackSchema.safeParse({ status: "dead_letter" }).success).toBe(true);
  });
  it.each(["running", "paused", "cancelled"])("segue aceitando %s", (s) => {
    expect(StatusCallbackSchema.safeParse({ status: s }).success).toBe(true);
  });
  it("rejeita status desconhecido", () => {
    expect(StatusCallbackSchema.safeParse({ status: "bogus" }).success).toBe(false);
  });
});

// Harness contract 1.3.0: `/complete` may carry `knowledge_gaps`, the searches
// of the knowledge base that found nothing. The field is read with tolerance:
// it never refuses the callback, and each item is judged on its own.
describe("parseKnowledgeGaps (contract 1.3.0)", () => {
  const gap = { mode: "tool", query: "Do you accept credit cards?", best_score: 0.41 };
  const other = { mode: "auto", query: "Is there parking nearby?", best_score: null };

  it("has the limits of the contract", () => {
    expect(MAX_KNOWLEDGE_GAPS).toBe(5);
    expect(KNOWLEDGE_GAP_QUERY_MAX_LENGTH).toBe(1000);
    expect(KNOWLEDGE_GAP_MODES).toEqual(["auto", "tool"]);
  });

  it("keeps valid items as they are, in the order received", () => {
    expect(parseKnowledgeGaps([gap, other])).toEqual([gap, other]);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "Do you accept credit cards?"],
    ["a number", 3],
    ["a boolean", true],
    ["an object", { 0: gap, length: 1 }],
    ["one gap that is not in a list", gap],
    ["an empty list", []],
  ])("gives no gap for %s", (_label, raw) => {
    expect(parseKnowledgeGaps(raw)).toEqual([]);
  });

  it.each([
    ["null", null],
    ["a string", "Do you accept credit cards?"],
    ["a list", [gap]],
    ["a missing mode", { query: "x", best_score: null }],
    ["an unknown mode", { ...gap, mode: "manual" }],
    ["a missing query", { mode: "tool", best_score: null }],
    ["an empty query", { ...gap, query: "" }],
    ["a query that is not a string", { ...gap, query: 42 }],
    ["a missing best_score", { mode: "tool", query: "x" }],
    ["a best_score that is a string", { ...gap, best_score: "0.41" }],
    ["a best_score that is not a number", { ...gap, best_score: Number.NaN }],
    ["an infinite best_score", { ...gap, best_score: Number.POSITIVE_INFINITY }],
    ["a negative infinite best_score", { ...gap, best_score: Number.NEGATIVE_INFINITY }],
  ])("drops an item that is %s and keeps the others", (_label, bad) => {
    expect(parseKnowledgeGaps([gap, bad, other])).toEqual([gap, other]);
    expect(parseKnowledgeGaps([bad])).toEqual([]);
  });

  it("keeps a query of exactly 1000 characters", () => {
    const atLimit = { ...gap, query: "q".repeat(1000) };
    expect(parseKnowledgeGaps([atLimit])).toEqual([atLimit]);
  });

  it("drops a query of 1001 characters instead of cutting it", () => {
    expect(parseKnowledgeGaps([{ ...gap, query: "q".repeat(1001) }, other])).toEqual([other]);
  });

  it("drops a query the database could not hold (a NUL character)", () => {
    expect(parseKnowledgeGaps([{ ...gap, query: "credit\u0000cards" }, other])).toEqual([other]);
  });

  it("accepts any finite score, and null", () => {
    const gaps = [0, 1, -0.25, 0.999999, null].map((best_score) => ({ ...gap, best_score }));
    expect(parseKnowledgeGaps(gaps)).toEqual(gaps);
  });

  it("keeps at most five: the first five valid ones", () => {
    const six = Array.from({ length: 6 }, (_unused, i) => ({ ...gap, query: `question ${i + 1}` }));
    expect(parseKnowledgeGaps(six)).toEqual(six.slice(0, 5));
  });

  it("an invalid item does not use up one of the five places", () => {
    const valid = Array.from({ length: 6 }, (_unused, i) => ({
      ...gap,
      query: `question ${i + 1}`,
    }));
    const mixed = [
      { mode: "tool" },
      valid[0],
      "noise",
      valid[1],
      valid[2],
      null,
      ...valid.slice(3),
    ];
    expect(parseKnowledgeGaps(mixed)).toEqual(valid.slice(0, 5));
  });

  it("drops a key the contract does not declare, and keeps the item", () => {
    expect(
      parseKnowledgeGaps([{ ...gap, customer_name: "someone", score_detail: [1, 2] }]),
    ).toEqual([gap]);
  });

  it("never throws, even on a value that cannot be read", () => {
    const hostile = new Proxy([gap], {
      get(target, key, receiver) {
        if (key === Symbol.iterator) throw new Error("unreadable");
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => parseKnowledgeGaps(hostile)).not.toThrow();
    expect(parseKnowledgeGaps(hostile)).toEqual([]);

    const throwingItem = Object.defineProperty({}, "mode", {
      enumerable: true,
      get() {
        throw new Error("unreadable");
      },
    });
    expect(() => parseKnowledgeGaps([gap, throwingItem, other])).not.toThrow();
  });

  it("KnowledgeGapSchema is the item of the contract: three fields, nothing else kept", () => {
    expect(KnowledgeGapSchema.parse({ ...gap, extra: 1 })).toEqual(gap);
    expect(KnowledgeGapSchema.safeParse({ ...gap, query: "q".repeat(1001) }).success).toBe(false);
  });
});

describe("CompleteCallbackSchema — knowledge_gaps never refuses the callback", () => {
  const body = {
    response_text: "I will check that with the team.",
    sentiment: "neutral",
    strategy: "react",
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
  const gap = { mode: "tool", query: "Do you accept credit cards?", best_score: 0.41 };

  it("accepts a body without the field, as before", () => {
    const parsed = CompleteCallbackSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty("knowledge_gaps");
    expect(parseKnowledgeGaps(parsed.data?.knowledge_gaps)).toEqual([]);
  });

  it("accepts a body with the field and hands it over untouched", () => {
    const parsed = CompleteCallbackSchema.safeParse({ ...body, knowledge_gaps: [gap] });
    expect(parsed.success).toBe(true);
    expect(parseKnowledgeGaps(parsed.data?.knowledge_gaps)).toEqual([gap]);
  });

  it.each([
    ["a string", "Do you accept credit cards?"],
    ["null", null],
    ["a number", 7],
    ["an object", { mode: "tool" }],
    ["a list of things that are not gaps", [1, "two", null, { mode: "manual" }]],
    ["six items", Array.from({ length: 6 }, () => gap)],
    ["an item with a query over the limit", [{ ...gap, query: "q".repeat(5000) }]],
  ])("accepts a body whose knowledge_gaps is %s", (_label, knowledgeGaps) => {
    const parsed = CompleteCallbackSchema.safeParse({ ...body, knowledge_gaps: knowledgeGaps });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(() => parseKnowledgeGaps(parsed.data?.knowledge_gaps)).not.toThrow();
  });

  it("still refuses a body that is wrong elsewhere, with or without the field", () => {
    expect(CompleteCallbackSchema.safeParse({ ...body, strategy: "improvised" }).success).toBe(
      false,
    );
    expect(
      CompleteCallbackSchema.safeParse({ ...body, strategy: "improvised", knowledge_gaps: [gap] })
        .success,
    ).toBe(false);
  });

  it("accepts the sensitive_topic handoff with an empty answer", () => {
    const parsed = CompleteCallbackSchema.safeParse({
      ...body,
      response_text: "",
      strategy: "request-human",
      handoff_reason: "sensitive_topic",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.handoff_reason).toBe("sensitive_topic");
  });

  it("keeps the other unknown keys of the body, as before", () => {
    const parsed = CompleteCallbackSchema.parse({
      ...body,
      organization_id: "00000000-0000-7000-8000-0000000000aa",
    });
    expect(parsed).toHaveProperty("organization_id", "00000000-0000-7000-8000-0000000000aa");
  });
});
