/**
 * Unit — the FAQ's wire formats (src/modules/faq/schemas.ts): the rules of
 * every input (limits at both edges, trimming, unknown keys, the patch's
 * base version and fields, clearing with null, duplicate keywords) and the
 * `to*` functions that build the answers from repository rows (a date as
 * text or as a Date leaves as the same ISO string; a row that does not fit
 * is an error). No database.
 */
import { describe, expect, it } from "vitest";

import type {
  FaqItemRow,
  FaqItemSummaryRow,
  FaqItemView,
  FaqVersionView,
} from "@/modules/faq/repository.js";
import {
  checkFaqInput,
  faqBaseRevisionSchema,
  faqItemCreateSchema,
  faqItemPatchSchema,
  faqItemStateOf,
  faqListQuerySchema,
  faqResyncSchema,
  toFaqCategories,
  toFaqItem,
  toFaqItemPage,
  toFaqItemSummary,
  toFaqResyncAllResult,
  toFaqSummary,
  toFaqVersion,
  toFaqVersionList,
} from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ab000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099ab001";
const V1 = "01890a5d-ac96-774b-bcce-b302099ab002";
const V2 = "01890a5d-ac96-774b-bcce-b302099ab003";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099ab004";

const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";

const ISO = "2026-03-01T12:30:45.123Z";
const PG_TEXT = "2026-03-01 12:30:45.123+00";

function parses(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) {
  return schema.safeParse(value).success;
}

/** The error `fn` throws, or null. */
function thrown(fn: () => unknown): { name?: string; code?: string; details?: unknown } | null {
  try {
    fn();
  } catch (err) {
    return err as { name?: string; code?: string; details?: unknown };
  }
  return null;
}

// ----- Inputs -----

describe("faqItemCreateSchema", () => {
  it("needs only the question", () => {
    expect(faqItemCreateSchema.parse({ question: QUESTION })).toEqual({ question: QUESTION });
  });

  it("takes every field", () => {
    const value = {
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
      keywords: ["hours", "open"],
      sensitive: true,
    };
    expect(faqItemCreateSchema.parse(value)).toEqual(value);
  });

  it("refuses a missing question", () => {
    expect(parses(faqItemCreateSchema, { answer: ANSWER })).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(parses(faqItemCreateSchema, { question: QUESTION, status: "published" })).toBe(false);
  });

  it("trims every text, and stores the trimmed text", () => {
    expect(
      faqItemCreateSchema.parse({
        question: `  ${QUESTION}\n`,
        answer: "\t" + ANSWER + " ",
        category: " Hours ",
        keywords: [" hours ", "open\t"],
      }),
    ).toEqual({
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
      keywords: ["hours", "open"],
    });
  });

  it("refuses a text that is empty after trimming", () => {
    expect(parses(faqItemCreateSchema, { question: "   " })).toBe(false);
    expect(parses(faqItemCreateSchema, { question: QUESTION, answer: " \n " })).toBe(false);
    expect(parses(faqItemCreateSchema, { question: QUESTION, category: "\t" })).toBe(false);
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: [" "] })).toBe(false);
  });

  it("question: 1 to 500 characters, measured after trimming", () => {
    expect(parses(faqItemCreateSchema, { question: "a" })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: "a".repeat(500) })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: `  ${"a".repeat(500)}  ` })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: "a".repeat(501) })).toBe(false);
    expect(parses(faqItemCreateSchema, { question: "" })).toBe(false);
  });

  it("answer: 1 to 4000 characters", () => {
    expect(parses(faqItemCreateSchema, { question: QUESTION, answer: "a" })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: QUESTION, answer: "a".repeat(4000) })).toBe(
      true,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, answer: "a".repeat(4001) })).toBe(
      false,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, answer: "" })).toBe(false);
  });

  it("category: 1 to 80 characters", () => {
    expect(parses(faqItemCreateSchema, { question: QUESTION, category: "a" })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: QUESTION, category: "a".repeat(80) })).toBe(
      true,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, category: "a".repeat(81) })).toBe(
      false,
    );
  });

  it("keywords: up to 20, each 1 to 60 characters", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `keyword${i}`);
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: [] })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: twenty })).toBe(true);
    expect(
      parses(faqItemCreateSchema, { question: QUESTION, keywords: [...twenty, "keyword20"] }),
    ).toBe(false);
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: ["a".repeat(60)] })).toBe(
      true,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: ["a".repeat(61)] })).toBe(
      false,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: [""] })).toBe(false);
  });

  it("keywords: no duplicates, compared trimmed and case-insensitively", () => {
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: ["hours", "Hours "] })).toBe(
      false,
    );
    expect(parses(faqItemCreateSchema, { question: QUESTION, keywords: ["hours", "open"] })).toBe(
      true,
    );
  });

  it("sensitive: a boolean only", () => {
    expect(parses(faqItemCreateSchema, { question: QUESTION, sensitive: false })).toBe(true);
    expect(parses(faqItemCreateSchema, { question: QUESTION, sensitive: "yes" })).toBe(false);
  });

  it("the question cannot be null", () => {
    expect(parses(faqItemCreateSchema, { question: null })).toBe(false);
  });
});

describe("faqItemPatchSchema", () => {
  it("needs base_revision and at least one field", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 3, answer: ANSWER })).toBe(true);
    expect(parses(faqItemPatchSchema, { base_revision: 3 })).toBe(false);
    expect(parses(faqItemPatchSchema, { answer: ANSWER })).toBe(false);
  });

  it("base_revision must be an integer of at least 1", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 1, answer: ANSWER })).toBe(true);
    expect(parses(faqItemPatchSchema, { base_revision: 0, answer: ANSWER })).toBe(false);
    expect(parses(faqItemPatchSchema, { base_revision: 1.5, answer: ANSWER })).toBe(false);
    expect(parses(faqItemPatchSchema, { base_revision: "3", answer: ANSWER })).toBe(false);
    // The old token is an unknown key now.
    expect(parses(faqItemPatchSchema, { base_version_id: V1, answer: ANSWER })).toBe(false);
  });

  it("null clears the answer and the category", () => {
    expect(faqItemPatchSchema.parse({ base_revision: 3, answer: null, category: null })).toEqual({
      base_revision: 3,
      answer: null,
      category: null,
    });
  });

  it("the question cannot be null", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 3, question: null })).toBe(false);
  });

  it("keywords and sensitive cannot be null", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 3, keywords: null })).toBe(false);
    expect(parses(faqItemPatchSchema, { base_revision: 3, sensitive: null })).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 3, answer: ANSWER, state: "x" })).toBe(
      false,
    );
  });

  it("applies the field rules: trimmed, limits, duplicates", () => {
    expect(faqItemPatchSchema.parse({ base_revision: 3, question: ` ${QUESTION} ` })).toEqual({
      base_revision: 3,
      question: QUESTION,
    });
    expect(parses(faqItemPatchSchema, { base_revision: 3, question: "a".repeat(501) })).toBe(false);
    expect(parses(faqItemPatchSchema, { base_revision: 3, answer: "  " })).toBe(false);
    expect(parses(faqItemPatchSchema, { base_revision: 3, keywords: ["A", "a"] })).toBe(false);
  });

  it("sensitive: false alone is a field to change", () => {
    expect(parses(faqItemPatchSchema, { base_revision: 3, sensitive: false })).toBe(true);
  });
});

describe("faqBaseRevisionSchema", () => {
  it("takes base_revision only, an integer of at least 1", () => {
    expect(faqBaseRevisionSchema.parse({ base_revision: 1 })).toEqual({ base_revision: 1 });
    expect(faqBaseRevisionSchema.parse({ base_revision: 42 })).toEqual({ base_revision: 42 });
    expect(parses(faqBaseRevisionSchema, {})).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_revision: 1, reason: "x" })).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_revision: 0 })).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_revision: -1 })).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_revision: 2.5 })).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_revision: "1" })).toBe(false);
    expect(parses(faqBaseRevisionSchema, { base_version_id: V1 })).toBe(false);
  });
});

describe("faqListQuerySchema", () => {
  it("every filter is optional", () => {
    expect(faqListQuerySchema.parse({})).toEqual({});
  });

  it("takes the known values of status, pending_state and source", () => {
    expect(
      faqListQuerySchema.parse({
        status: "archived",
        pending_state: "in_review",
        source: "import",
        category: "Hours",
        q: "hours",
      }),
    ).toEqual({
      status: "archived",
      pending_state: "in_review",
      source: "import",
      category: "Hours",
      q: "hours",
    });
    expect(parses(faqListQuerySchema, { status: "superseded" })).toBe(false);
    expect(parses(faqListQuerySchema, { pending_state: "published" })).toBe(false);
    expect(parses(faqListQuerySchema, { source: "email" })).toBe(false);
  });

  it("q: 1 to 200 characters, trimmed", () => {
    expect(parses(faqListQuerySchema, { q: "a".repeat(200) })).toBe(true);
    expect(parses(faqListQuerySchema, { q: "a".repeat(201) })).toBe(false);
    expect(parses(faqListQuerySchema, { q: "  " })).toBe(false);
    expect(faqListQuerySchema.parse({ q: " 50% " })).toEqual({ q: "50%" });
  });

  it("leaves page and per_page to the pagination schema", () => {
    expect(faqListQuerySchema.parse({ page: "2", per_page: "10" })).toEqual({});
  });

  it("sort: by the last change or by the askings, and nothing else", () => {
    expect(faqListQuerySchema.parse({ sort: "updated" })).toEqual({ sort: "updated" });
    expect(faqListQuerySchema.parse({ sort: "asked", source: "usage" })).toEqual({
      sort: "asked",
      source: "usage",
    });
    // Left out, the list keeps the order it always had: nothing is filled in.
    expect(faqListQuerySchema.parse({ source: "usage" })).toEqual({ source: "usage" });
    for (const sort of ["created", "asked_count", "ASKED", "", "-asked"]) {
      expect(parses(faqListQuerySchema, { sort }), sort).toBe(false);
    }
  });

  it("confidence_below: a whole percentage from 1 to 100, as the query string writes it or as a number", () => {
    expect(faqListQuerySchema.parse({ confidence_below: "70" })).toEqual({ confidence_below: 70 });
    expect(faqListQuerySchema.parse({ confidence_below: 1 })).toEqual({ confidence_below: 1 });
    expect(faqListQuerySchema.parse({ confidence_below: "100" })).toEqual({
      confidence_below: 100,
    });
    // It combines with the other filters.
    expect(
      faqListQuerySchema.parse({ confidence_below: "50", status: "published", sort: "asked" }),
    ).toEqual({ confidence_below: 50, status: "published", sort: "asked" });
    for (const value of ["0", "101", "-5", "7.5", "70%", "", " 70", "seventy", 0, 101, 7.5, true]) {
      expect(parses(faqListQuerySchema, { confidence_below: value }), String(value)).toBe(false);
    }
  });
});

describe("checkFaqInput", () => {
  it("returns the parsed value", () => {
    expect(checkFaqInput(faqItemCreateSchema, { question: ` ${QUESTION}` })).toEqual({
      question: QUESTION,
    });
  });

  it("throws INVALID_INPUT naming the field at fault", () => {
    const err = thrown(() => checkFaqInput(faqItemCreateSchema, { question: "" }));
    expect(err?.name).toBe("AppError");
    expect(err?.code).toBe("INVALID_INPUT");
    expect(err?.details).toEqual({ field: "question" });
  });
});

// ----- Answers -----

function version(overrides: Partial<FaqVersionView> = {}): FaqVersionView {
  return {
    id: V1,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "published",
    question: QUESTION,
    question_key: "what are your opening hours?",
    answer: ANSWER,
    category: "Hours",
    keywords: ["hours"],
    sensitive: false,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(ISO),
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: new Date(ISO),
    published_by_type: "user",
    published_by_id: USER_ID,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
    ...overrides,
  };
}

function itemRow(overrides: Partial<FaqItemRow> = {}): FaqItemRow {
  return {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 4,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(ISO),
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
    ...overrides,
  };
}

/** A row as the driver could hand it: dates as text. */
function asText<T extends object>(row: T): T {
  const out: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    if (value instanceof Date) out[key] = PG_TEXT;
  }
  return out as unknown as T;
}

describe("toFaqVersion", () => {
  it("leaves only the declared fields, dates as ISO strings", () => {
    expect(toFaqVersion(version())).toEqual({
      id: V1,
      number: 1,
      state: "published",
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
      keywords: ["hours"],
      sensitive: false,
      created_by: { type: "user", id: USER_ID },
      created_at: ISO,
      updated_at: ISO,
      submitted_at: null,
      published_at: ISO,
      // Never validated. What a validation shows is in faq-ai-schemas.test.ts.
      validation: null,
      // Never sent to review. What an evaluation shows is in faq-evaluation-review-schemas.test.ts.
      evaluation: null,
      // A version a person wrote. What the version of a finding shows is in
      // faq-audit-merge-publish.test.ts.
      audit_finding_id: null,
      merge_archive: [],
    });
  });

  it("a version created from a finding shows it, and the items its publication archives with their status now", () => {
    const FINDING = "01890a5d-ac96-774b-bcce-b302099ab0f1";
    const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099ab0f2";
    const shown = toFaqVersion(
      version({
        state: "in_review",
        audit_finding_id: FINDING,
        merge_archive_item_ids: [OTHER_ITEM],
        merge_archive: [
          {
            item_id: OTHER_ITEM,
            question: "When do you open?",
            archived: false,
            published_version_id: V1,
            pending_state: "draft",
          },
        ],
      }),
    );
    expect(shown.audit_finding_id).toBe(FINDING);
    // The ids the version records are not shown twice: the items are.
    expect(shown).not.toHaveProperty("merge_archive_item_ids");
    expect(shown.merge_archive).toEqual([
      { item_id: OTHER_ITEM, question: "When do you open?", status: "published" },
    ]);
  });

  it("an item to archive that does not fit is an error, not a silent pass", () => {
    const bad = version({
      merge_archive: [
        {
          item_id: "not-an-id",
          question: "When do you open?",
          archived: false,
          published_version_id: null,
          pending_state: null,
        },
      ],
    });
    expect(thrown(() => toFaqVersion(bad))?.code).toBe("INTERNAL");
  });

  it("a date given as the driver's text leaves as the same ISO string as a Date", () => {
    expect(toFaqVersion(asText(version()))).toEqual(toFaqVersion(version()));
    expect(toFaqVersion(asText(version())).created_at).toBe(ISO);
  });

  it("a system author has no id", () => {
    expect(
      toFaqVersion(version({ created_by_type: "system", created_by_id: null })).created_by,
    ).toEqual({ type: "system", id: null });
  });

  it("a row that does not fit is an error, not a silent pass", () => {
    const bad = version({ state: "bogus" as FaqVersionView["state"] });
    const err = thrown(() => toFaqVersion(bad));
    expect(err?.code).toBe("INTERNAL");
    const badDate = version({ created_at: "not a date" as unknown as Date });
    expect(thrown(() => toFaqVersion(badDate))?.code).toBe("INTERNAL");
    const badAuthor = version({ created_by_type: "cli" as FaqVersionView["created_by_type"] });
    expect(thrown(() => toFaqVersion(badAuthor))?.code).toBe("INTERNAL");
  });
});

describe("faqItemStateOf and toFaqItem", () => {
  const published = version();
  const pending = version({
    id: V2,
    number: 2,
    state: "in_review",
    answer: null,
    published_at: null,
    published_by_type: null,
    published_by_id: null,
    submitted_at: new Date(ISO),
    submitted_by_type: "user",
    submitted_by_id: USER_ID,
  });
  const view: FaqItemView = {
    item: itemRow(),
    published,
    pending,
    latest: pending,
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  };

  it("builds what the rules need from a view", () => {
    expect(faqItemStateOf(view)).toEqual({
      itemId: ITEM,
      archived: false,
      published: { id: V1 },
      pending: { id: V2, state: "in_review", answer: null },
      latest: { id: V2 },
      revision: 4,
    });
  });

  it("builds the item with its status, head, published and pending versions", () => {
    const item = toFaqItem(view);
    expect(item).toMatchObject({
      id: ITEM,
      organization_id: ORG,
      source: "form",
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
      head_version_id: V2,
      revision: 4,
      archived_at: null,
      created_at: ISO,
      updated_at: ISO,
    });
    expect(item.published?.id).toBe(V1);
    expect(item.pending?.id).toBe(V2);
    expect(item.pending?.submitted_at).toBe(ISO);
    // An item the search copy never heard of.
    expect(item.index).toEqual({
      state: "not_indexed",
      indexed_version_id: null,
      indexed_at: null,
      error: null,
    });
  });

  it("counts the open findings of the auditor that name it", () => {
    expect(toFaqItem(view).open_findings).toBe(0);
    expect(toFaqItem({ ...view, open_findings: 2 }).open_findings).toBe(2);
    expect(Object.keys(toFaqItem(view))).toContain("open_findings");
    const bad: FaqItemView = { ...view, open_findings: Number.NaN };
    expect(thrown(() => toFaqItem(bad))?.code).toBe("INTERNAL");
  });

  it("shows how many times customers asked it, and when last", () => {
    // An item nobody asked about.
    expect(toFaqItem(view)).toMatchObject({ asked_count: 0, last_asked_at: null });

    const asked = toFaqItem({
      ...view,
      item: itemRow({ source: "usage", asked_count: 12, last_asked_at: new Date(ISO) }),
    });
    expect(asked).toMatchObject({ source: "usage", asked_count: 12, last_asked_at: ISO });
    expect(
      toFaqItem({
        ...view,
        item: asText(itemRow({ asked_count: 12, last_asked_at: new Date(ISO) })),
      }).last_asked_at,
    ).toBe(ISO);

    const bad: FaqItemView = { ...view, item: itemRow({ asked_count: 1.5 }) };
    expect(thrown(() => toFaqItem(bad))?.code).toBe("INTERNAL");
  });

  it("shows where the item stands in the search copy, and nothing of the request", () => {
    const indexed = toFaqItem({
      ...view,
      item: itemRow({ index_state: "indexed", indexed_version_id: V1, indexed_at: new Date(ISO) }),
    });
    expect(indexed.index).toEqual({
      state: "indexed",
      indexed_version_id: V1,
      indexed_at: ISO,
      error: null,
    });

    const waiting = toFaqItem({
      ...view,
      item: itemRow({
        index_state: "pending",
        index_request_id: V2,
        index_requested_at: new Date(ISO),
        index_attempts: 2,
        indexed_version_id: V1,
        indexed_at: new Date(ISO),
      }),
    });
    expect(waiting.index).toEqual({
      state: "pending",
      indexed_version_id: V1,
      indexed_at: ISO,
      error: null,
    });
    // The request id, its time and the attempts stay inside.
    expect(Object.keys(waiting.index).sort()).toEqual([
      "error",
      "indexed_at",
      "indexed_version_id",
      "state",
    ]);
    expect(JSON.stringify(waiting)).not.toContain("index_request_id");
    expect(JSON.stringify(waiting)).not.toContain("index_attempts");
  });

  it("shows each reason a request can fail for, and refuses any other", () => {
    for (const error of [
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "timeout",
      "superseded",
    ]) {
      const failed = toFaqItem({
        ...view,
        item: itemRow({ index_state: "failed", index_error: error }),
      });
      expect(failed.index).toMatchObject({ state: "failed", error });
    }
    const unknownError: FaqItemView = {
      ...view,
      item: itemRow({ index_state: "failed", index_error: "a free text" }),
    };
    expect(thrown(() => toFaqItem(unknownError))?.code).toBe("INTERNAL");
    const unknownState: FaqItemView = {
      ...view,
      item: itemRow({ index_state: "queued" as FaqItemRow["index_state"] }),
    };
    expect(thrown(() => toFaqItem(unknownState))?.code).toBe("INTERNAL");
  });

  it("an archived item: archived, its head the latest version", () => {
    const latest = version({ state: "superseded" });
    const archived: FaqItemView = {
      item: itemRow({ archived_at: new Date(ISO), archived_by_type: "user" }),
      published: null,
      pending: null,
      latest,
      evaluation: { measured: 3, passed: 2 },
      open_findings: 0,
    };
    expect(toFaqItem(archived)).toMatchObject({
      status: "archived",
      has_pending_change: false,
      pending_state: null,
      head_version_id: V1,
      published: null,
      pending: null,
      archived_at: ISO,
      // An archived item shows no confidence, whatever its questions last did.
      confidence: null,
    });
  });

  it("shows the confidence of a published item: how many measured questions passed, and the rate", () => {
    expect(toFaqItem(view).confidence).toBeNull();
    const measured: FaqItemView = { ...view, evaluation: { measured: 3, passed: 2 } };
    expect(toFaqItem(measured).confidence).toEqual({ passed: 2, measured: 3, rate: 0.6667 });
    expect(Object.keys(toFaqItem(measured))).toContain("confidence");
    // Nothing published: the AI answers nothing from the item.
    const draft: FaqItemView = { ...measured, published: null };
    expect(toFaqItem(draft).confidence).toBeNull();
    const bad: FaqItemView = { ...view, evaluation: { measured: 2.5, passed: 1 } };
    expect(thrown(() => toFaqItem(bad))?.code).toBe("INTERNAL");
  });

  it("dates as text give the same answer", () => {
    const textView: FaqItemView = {
      item: asText(itemRow()),
      published: asText(published),
      pending: asText(pending),
      latest: asText(pending),
      evaluation: { measured: 0, passed: 0 },
      open_findings: 0,
    };
    expect(toFaqItem(textView)).toEqual(toFaqItem(view));
  });

  it("an item row that does not fit is an error", () => {
    const bad: FaqItemView = {
      ...view,
      item: itemRow({ source: "email" as FaqItemRow["source"] }),
    };
    expect(thrown(() => toFaqItem(bad))?.code).toBe("INTERNAL");
    const badRevision: FaqItemView = { ...view, item: itemRow({ revision: Number.NaN }) };
    expect(thrown(() => toFaqItem(badRevision))?.code).toBe("INTERNAL");
  });
});

describe("toFaqItemSummary and toFaqItemPage", () => {
  const row: FaqItemSummaryRow = {
    id: ITEM,
    organization_id: ORG,
    source: "import",
    status: "draft",
    has_pending_change: false,
    pending_state: "draft",
    head_version_id: V1,
    question: QUESTION,
    category: null,
    sensitive: true,
    revision: 2,
    updated_at: new Date(ISO),
    index_state: "pending",
    asked_count: 0,
    last_asked_at: null,
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  };

  it("leaves the declared fields only", () => {
    expect(toFaqItemSummary(row)).toEqual({
      id: ITEM,
      status: "draft",
      has_pending_change: false,
      pending_state: "draft",
      source: "import",
      head_version_id: V1,
      revision: 2,
      updated_at: ISO,
      question: QUESTION,
      category: null,
      sensitive: true,
      index_state: "pending",
      asked_count: 0,
      last_asked_at: null,
      confidence: null,
      open_findings: 0,
    });
    expect(toFaqItemSummary(asText(row))).toEqual(toFaqItemSummary(row));
  });

  it("a line counts the open findings of the auditor that name its item", () => {
    expect(toFaqItemSummary({ ...row, open_findings: 3 }).open_findings).toBe(3);
    expect(thrown(() => toFaqItemSummary({ ...row, open_findings: 0.5 }))?.code).toBe("INTERNAL");
  });

  it("a line shows the confidence of a published item, and none of any other", () => {
    const published: FaqItemSummaryRow = {
      ...row,
      status: "published",
      pending_state: null,
      evaluation: { measured: 4, passed: 1 },
    };
    expect(toFaqItemSummary(published).confidence).toEqual({ passed: 1, measured: 4, rate: 0.25 });
    expect(
      toFaqItemSummary({ ...published, evaluation: { measured: 0, passed: 0 } }).confidence,
    ).toBeNull();
    for (const status of ["draft", "in_review", "archived"] as const) {
      expect(toFaqItemSummary({ ...published, status }).confidence, status).toBeNull();
    }
  });

  it("a candidate that came from use shows its askings", () => {
    const candidate: FaqItemSummaryRow = {
      ...row,
      source: "usage",
      status: "in_review",
      pending_state: "in_review",
      asked_count: 7,
      last_asked_at: new Date(ISO),
    };
    expect(toFaqItemSummary(candidate)).toMatchObject({
      source: "usage",
      status: "in_review",
      asked_count: 7,
      last_asked_at: ISO,
    });
    expect(toFaqItemSummary(asText(candidate)).last_asked_at).toBe(ISO);
    const bad = { ...candidate, asked_count: "7" } as unknown as FaqItemSummaryRow;
    expect(thrown(() => toFaqItemSummary(bad))?.code).toBe("INTERNAL");
  });

  it("wraps the page in the paginated envelope", () => {
    expect(toFaqItemPage([row], 2, 10, 11)).toEqual({
      data: [toFaqItemSummary(row)],
      pagination: { page: 2, per_page: 10, total: 11, total_pages: 2 },
    });
    expect(toFaqItemPage([], 1, 20, 0).pagination.total_pages).toBe(1);
  });

  it("a summary row that does not fit is an error", () => {
    const bad = { ...row, status: "superseded" } as unknown as FaqItemSummaryRow;
    expect(thrown(() => toFaqItemSummary(bad))?.code).toBe("INTERNAL");
    const badIndex = { ...row, index_state: "queued" } as unknown as FaqItemSummaryRow;
    expect(thrown(() => toFaqItemSummary(badIndex))?.code).toBe("INTERNAL");
  });
});

describe("toFaqVersionList, toFaqCategories, toFaqSummary", () => {
  it("lists the versions", () => {
    expect(toFaqVersionList([version()])).toEqual({ versions: [toFaqVersion(version())] });
  });

  it("lists the categories", () => {
    expect(toFaqCategories(["Billing", "Hours"])).toEqual({ categories: ["Billing", "Hours"] });
  });

  /** The evaluation of an organization that never ran a round. */
  const noRounds = {
    active_questions: 12,
    min_questions: 50,
    max_questions: 200,
    measured: 0,
    passed: 0,
    results_current: null,
    results_run_id: null,
    last_full_run: null,
    queued_full_run_id: null,
    queued_generation_id: null,
  };

  /** The auditor of an organization that never asked for a report. */
  const noAudit = {
    open_findings: 0,
    open_contradictions: 0,
    last_run: null,
    queued_run_id: null,
  };

  it("counts, as integers", () => {
    const counts = {
      draft: 1,
      in_review: 2,
      published: 3,
      archived: 4,
      with_pending_change: 1,
      pending_in_review: 2,
      index_pending: 3,
      index_failed: 1,
      unanswered_waiting: 5,
      usage_candidates: 2,
      validated: 1,
      evaluation: noRounds,
      audit: noAudit,
    };
    expect(toFaqSummary(counts)).toEqual(counts);
    expect(thrown(() => toFaqSummary({ ...counts, draft: 1.5 }))?.code).toBe("INTERNAL");
    expect(thrown(() => toFaqSummary({ ...counts, index_failed: 0.5 }))?.code).toBe("INTERNAL");
    expect(thrown(() => toFaqSummary({ ...counts, usage_candidates: 0.5 }))?.code).toBe("INTERNAL");
    expect(thrown(() => toFaqSummary({ ...counts, validated: Number.NaN }))?.code).toBe("INTERNAL");
  });

  it("says of the evaluation its questions, their last results, its last full round and what is on its way", () => {
    const counts = {
      draft: 0,
      in_review: 0,
      published: 0,
      archived: 0,
      with_pending_change: 0,
      pending_in_review: 0,
      index_pending: 0,
      index_failed: 0,
      unanswered_waiting: 0,
      usage_candidates: 0,
      validated: 0,
      evaluation: { ...noRounds, active_questions: 0 },
      audit: noAudit,
    };
    expect(toFaqSummary(counts).evaluation).toEqual({ ...noRounds, active_questions: 0 });

    const measured = {
      active_questions: 40,
      min_questions: 50,
      max_questions: 200,
      measured: 38,
      passed: 31,
      results_current: false,
      results_run_id: V1,
      last_full_run: { id: V1, completed_at: ISO, passed: 31, measured: 38 },
      queued_full_run_id: V2,
      queued_generation_id: ITEM,
    };
    expect(toFaqSummary({ ...counts, evaluation: measured }).evaluation).toEqual(measured);

    // Only the declared keys leave, of the evaluation and of its last full round.
    const extra = {
      ...measured,
      running: true,
      last_full_run: { ...measured.last_full_run, answer_model: "example/model" },
    };
    expect(toFaqSummary({ ...counts, evaluation: extra }).evaluation).toEqual(measured);
    for (const evaluation of [
      { ...measured, active_questions: 0.5 },
      { ...measured, results_current: "yes" },
      { ...measured, results_run_id: "abc" },
      { ...measured, last_full_run: { ...measured.last_full_run, completed_at: "yesterday" } },
      { ...measured, queued_full_run_id: 7 },
      { active_questions: 0, min_questions: 50, max_questions: 200 },
      null,
    ]) {
      expect(
        thrown(() => toFaqSummary({ ...counts, evaluation: evaluation as never }))?.code,
        JSON.stringify(evaluation),
      ).toBe("INTERNAL");
    }
  });
});

describe("a resync", () => {
  it("takes a body with no field", () => {
    expect(faqResyncSchema.parse({})).toEqual({});
    expect(parses(faqResyncSchema, { base_revision: 1 })).toBe(false);
    expect(parses(faqResyncSchema, { reason: "x" })).toBe(false);
    expect(parses(faqResyncSchema, null)).toBe(false);
  });

  it("answers how many requests were sent, and whether the copy was reconciled", () => {
    expect(toFaqResyncAllResult({ requested: 12, reconciled: true })).toEqual({
      requested: 12,
      reconciled: true,
    });
    const extra = { requested: 0, reconciled: false, kept: 3 };
    expect(toFaqResyncAllResult(extra)).toEqual({ requested: 0, reconciled: false });
    expect(thrown(() => toFaqResyncAllResult({ requested: -1, reconciled: true }))?.code).toBe(
      "INTERNAL",
    );
  });
});
