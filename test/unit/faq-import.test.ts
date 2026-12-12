/**
 * Unit — the FAQ import (src/modules/faq/import.ts, the body schema and the
 * answer in src/modules/faq/schemas.ts): reading a CSV or a JSON body into
 * lines, each judged alone with the rules of the creation of one item; the
 * refusals of the whole request (header, limit, no line); the caller below
 * the minimum, refused before anything runs. Duplicates and the creation
 * need the database: test/integration/faq-import.test.ts. No database here.
 */
import { describe, expect, it } from "vitest";

import { importItems, readImport, type FaqImportCandidate } from "@/modules/faq/import.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import { faqImportSchema, toFaqImportResult, type FaqImportBody } from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ac000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099ac001";
const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";

/** The error `fn` throws, or null. */
function thrown(fn: () => unknown): { name?: string; code?: string; details?: unknown } | null {
  try {
    fn();
  } catch (err) {
    return err as { name?: string; code?: string; details?: unknown };
  }
  return null;
}

function csv(content: string, max = 500): FaqImportCandidate[] {
  return readImport({ format: "csv", content }, max);
}

function json(items: unknown[], max = 500): FaqImportCandidate[] {
  return readImport({ format: "json", items }, max);
}

function accepted(c: FaqImportCandidate | undefined) {
  if (!c || c.outcome !== "accepted") throw new Error(`expected an accepted line: ${String(c)}`);
  return c;
}

function rejected(c: FaqImportCandidate | undefined) {
  if (!c || c.outcome !== "rejected") throw new Error(`expected a rejected line: ${String(c)}`);
  return c;
}

function invalidInput(fn: () => unknown): { details?: unknown; message?: string } {
  const err = thrown(fn);
  expect(err?.name).toBe("AppError");
  expect(err?.code).toBe("INVALID_INPUT");
  return err as { details?: unknown; message?: string };
}

describe("readImport — CSV", () => {
  it("reads the known columns in any order and case, with the line of each record", () => {
    const lines = csv(
      [
        " Sensitive ,KEYWORDS,Answer,CATEGORY,Question",
        `true,hours; open ,${ANSWER},Hours,${QUESTION}`,
        ",,,,Do you park?",
      ].join("\n"),
    );
    expect(lines).toHaveLength(2);
    expect(accepted(lines[0])).toEqual({
      line: 2,
      outcome: "accepted",
      questionKey: "what are your opening hours?",
      input: {
        question: QUESTION,
        answer: ANSWER,
        category: "Hours",
        keywords: ["hours", "open"],
        sensitive: true,
      },
    });
    expect(accepted(lines[1])).toEqual({
      line: 3,
      outcome: "accepted",
      questionKey: "do you park?",
      input: {
        question: "Do you park?",
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
      },
    });
  });

  it("only the question column is required", () => {
    const lines = csv(`question\n${QUESTION}`);
    expect(accepted(lines[0]).input).toEqual({
      question: QUESTION,
      answer: null,
      category: null,
      keywords: [],
      sensitive: false,
    });
  });

  it("an unknown column refuses the request, naming the column", () => {
    const err = invalidInput(() => csv(`question,colour\n${QUESTION},blue`));
    expect(err.message).toContain("colour");
    expect(err.details).toMatchObject({ column: "colour" });
  });

  it("a repeated column refuses the request, naming the column", () => {
    const err = invalidInput(() => csv(`question,Answer,ANSWER\n${QUESTION},a,b`));
    expect(err.message).toContain("answer");
    expect(err.details).toMatchObject({ column: "answer" });
  });

  it("a header without the question column refuses the request", () => {
    const err = invalidInput(() => csv(`answer,category\n${ANSWER},Hours`));
    expect(err.message).toContain("question");
    expect(err.details).toMatchObject({ column: "question" });
  });

  it("an empty question cell rejects that line only, naming the field", () => {
    const lines = csv(`question,answer\n,${ANSWER}\n${QUESTION},${ANSWER}`);
    expect(rejected(lines[0])).toMatchObject({ line: 2 });
    expect(rejected(lines[0]).error).toMatch(/^question: /);
    expect(accepted(lines[1]).line).toBe(3);
  });

  it("a question over the length limit rejects the line with the same rule as a creation", () => {
    const lines = csv(`question\n${"x".repeat(501)}`);
    expect(rejected(lines[0]).error).toMatch(/^question: /);
  });

  it("splits keywords on ';' and trims them; empty pieces are dropped", () => {
    const lines = csv(`question,keywords\n${QUESTION}, hours ;open;; late ;`);
    expect(accepted(lines[0]).input.keywords).toEqual(["hours", "open", "late"]);
  });

  it("repeated keywords reject the line, with the creation's rule", () => {
    const lines = csv(`question,keywords\n${QUESTION},hours;Hours`);
    expect(rejected(lines[0]).error).toMatch(/^keywords: /);
  });

  it("sensitive accepts true, FALSE and empty, and rejects anything else", () => {
    const lines = csv(
      [
        `question,sensitive`,
        `One?,true`,
        `Two?,FALSE`,
        `Three?,`,
        `Four?,yes`,
        `Five?, True `,
      ].join("\n"),
    );
    expect(accepted(lines[0]).input.sensitive).toBe(true);
    expect(accepted(lines[1]).input.sensitive).toBe(false);
    expect(accepted(lines[2]).input.sensitive).toBe(false);
    expect(rejected(lines[3])).toMatchObject({ line: 5 });
    expect(rejected(lines[3]).error).toMatch(/^sensitive: /);
    expect(accepted(lines[4]).input.sensitive).toBe(true);
  });

  it("an empty cell is none for answer and category", () => {
    const lines = csv(`question,answer,category\n${QUESTION},  ,`);
    expect(accepted(lines[0]).input).toMatchObject({ answer: null, category: null });
  });

  it("skips a record whose cells are all empty, keeping the line numbers", () => {
    const lines = csv(`question,answer\n,\n , \n${QUESTION},${ANSWER}`);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.line).toBe(4);
  });

  it("a record with more cells than the header is rejected", () => {
    const lines = csv(`question\n${QUESTION},extra`);
    expect(rejected(lines[0]).error).toContain("cells");
  });

  it("a record with fewer cells than the header reads the missing ones as empty", () => {
    const lines = csv(`question,answer,category\n${QUESTION}`);
    expect(accepted(lines[0]).input).toMatchObject({ answer: null, category: null });
  });

  it("reports the line where a record starts, after a multi-line answer", () => {
    const lines = csv(`question,answer\nOne?,"Line one\nLine two"\nTwo?,Yes`);
    expect(lines.map((l) => l.line)).toEqual([2, 4]);
    expect(accepted(lines[0]).input.answer).toBe("Line one\nLine two");
  });

  it("over the limit refuses the request, with the limit in details", () => {
    const content = ["question", "One?", "Two?", "Three?"].join("\n");
    expect(csv(content, 3)).toHaveLength(3);
    const err = invalidInput(() => csv(content + "\nFour?", 3));
    expect(err.details).toMatchObject({ limit: 3 });
  });

  it("a header and no line refuses the request; so does an empty text", () => {
    invalidInput(() => csv("question,answer\n"));
    invalidInput(() => csv("question\n,\n\n"));
    invalidInput(() => csv("\n\n"));
  });

  it("an unterminated quote refuses the request", () => {
    invalidInput(() => csv(`question\n"${QUESTION}`));
  });
});

describe("readImport — JSON", () => {
  it("reads the same names, line being the 1-based position in the list", () => {
    const lines = json([
      {
        question: QUESTION,
        answer: ANSWER,
        category: "Hours",
        keywords: ["hours"],
        sensitive: true,
      },
      { question: "  Do you   park? ", answer: null, category: null },
    ]);
    expect(accepted(lines[0])).toEqual({
      line: 1,
      outcome: "accepted",
      questionKey: "what are your opening hours?",
      input: {
        question: QUESTION,
        answer: ANSWER,
        category: "Hours",
        keywords: ["hours"],
        sensitive: true,
      },
    });
    expect(accepted(lines[1])).toMatchObject({
      line: 2,
      questionKey: "do you park?",
      input: {
        question: "Do you   park?",
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
      },
    });
  });

  it("a wrong type rejects the line, naming the field", () => {
    const lines = json([
      { question: 42 },
      { question: QUESTION, sensitive: "yes" },
      { question: QUESTION, keywords: "hours" },
      { question: QUESTION },
    ]);
    expect(rejected(lines[0]).error).toMatch(/^question: /);
    expect(rejected(lines[1]).error).toMatch(/^sensitive: /);
    expect(rejected(lines[2]).error).toMatch(/^keywords: /);
    expect(accepted(lines[3]).line).toBe(4);
  });

  it("an unknown key rejects the line, naming the key", () => {
    const lines = json([{ question: QUESTION, colour: "blue" }]);
    expect(rejected(lines[0]).error).toContain("colour");
  });

  it("an entry that is not an object rejects the line", () => {
    const lines = json(["What?", null, [QUESTION], 7]);
    expect(lines.map((l) => l.outcome)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect(lines.map((l) => l.line)).toEqual([1, 2, 3, 4]);
  });

  it("over the limit refuses the request, with the limit in details", () => {
    expect(json([{ question: "One?" }, { question: "Two?" }], 2)).toHaveLength(2);
    const err = invalidInput(() =>
      json([{ question: "One?" }, { question: "Two?" }, { question: "Three?" }], 2),
    );
    expect(err.details).toMatchObject({ limit: 2 });
  });

  it("an empty list refuses the request", () => {
    invalidInput(() => json([]));
  });
});

describe("faqImportSchema", () => {
  const parses = (value: unknown) => faqImportSchema.safeParse(value).success;

  it("accepts a CSV body and a JSON body", () => {
    expect(parses({ format: "csv", content: "question\nWhat?" })).toBe(true);
    expect(parses({ format: "json", items: [{ question: "What?" }] })).toBe(true);
  });

  it("refuses an unknown format, csv without content, json without items", () => {
    expect(parses({ format: "xlsx", content: "x" })).toBe(false);
    expect(parses({ format: "csv" })).toBe(false);
    expect(parses({ format: "csv", content: "" })).toBe(false);
    expect(parses({ format: "json" })).toBe(false);
    expect(parses({ format: "json", items: [] })).toBe(false);
    expect(parses({ content: "question\nWhat?" })).toBe(false);
  });

  it("is strict: an unknown key, or the other format's field, is refused", () => {
    expect(parses({ format: "csv", content: "x", extra: true })).toBe(false);
    expect(parses({ format: "csv", content: "x", items: [] })).toBe(false);
    expect(parses({ format: "json", items: [{}], content: "x" })).toBe(false);
  });
});

describe("toFaqImportResult", () => {
  it("builds the answer with only the declared keys", () => {
    const result = {
      created: 1,
      skipped: 1,
      rejected: 1,
      lines: [
        { line: 2, outcome: "created" as const, item_id: ITEM, error: null },
        { line: 3, outcome: "skipped_duplicate" as const, item_id: null, error: null },
        { line: 4, outcome: "rejected" as const, item_id: null, error: "question: too small" },
      ],
    };
    expect(toFaqImportResult({ ...result, extra: true } as typeof result)).toEqual(result);
  });

  it("a line of the wrong shape is a server fault", () => {
    const err = thrown(() =>
      toFaqImportResult({
        created: 0,
        skipped: 0,
        rejected: 0,
        lines: [{ line: 1, outcome: "maybe" as "created", item_id: null, error: null }],
      }),
    );
    expect(err?.code).toBe("INTERNAL");
  });
});

describe("importItems — who may", () => {
  it("a caller below operator is refused before anything runs", async () => {
    const viewer: FaqCaller = {
      author: { kind: "user", userId: null },
      reason: null,
      atLeast: () => false,
    };
    const body: FaqImportBody = { format: "json", items: [{ question: QUESTION }] };
    const err = await importItems(ORG, body, viewer).then(
      () => null,
      (e: unknown) => e as { code?: string; details?: unknown },
    );
    expect(err?.code).toBe("FORBIDDEN");
    expect(err?.details).toEqual({ required_role: "operator" });
  });
});
