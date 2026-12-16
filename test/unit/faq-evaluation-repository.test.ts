/**
 * Unit — the statements of the repository of the FAQ evaluation
 * (src/modules/faq/evaluation.repository.ts): what each one sends to the
 * database, as text and parameters, and what it makes of the rows that come
 * back. The database handle is a recorder; the statements run against a real
 * Postgres in test/integration/faq-evaluation-questions.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization;
 *  - a question is read with the item it refers to as it stands: the
 *    question of its head version, whether it is archived, and its published
 *    version;
 *  - the insert lets the unique index decide, in the statement itself;
 *  - a change erases the last result in the same statement, the four columns
 *    together, or leaves them alone;
 *  - the list is the newest first, filtered by what it is asked, and counts
 *    with the same filters;
 *  - a generation reads the items without their text, then the text of the
 *    versions it chose;
 *  - the counts of a generation go on a done request of that kind only.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  countActiveFaqEvaluationQuestions,
  findFaqEvaluationQuestionIdByKey,
  findFaqItemsOfOrganization,
  insertFaqEvaluationQuestion,
  keepFaqGenerationCounts,
  listFaqEvaluationQuestionRefs,
  listFaqEvaluationQuestionsPage,
  listFaqGenerationItems,
  readFaqEvaluationQuestion,
  readFaqGenerationContents,
  updateFaqEvaluationQuestion,
  type FaqEvaluationQuestionFields,
} from "@/modules/faq/evaluation.repository.js";
import type { FaqDbOrTx } from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e5000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e5001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099e5002";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099e5003";
const VERSION = "01890a5d-ac96-774b-bcce-b302099e5004";
const PENDING = "01890a5d-ac96-774b-bcce-b302099e5005";
const RUN = "01890a5d-ac96-774b-bcce-b302099e5006";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099e5007";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099e5008";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

/** A question held against a published item, as the driver hands the row. */
const QUESTION_ROW = {
  id: QUESTION,
  organization_id: ORG,
  text: "Are you open on Sundays?",
  text_key: "are you open on sundays?",
  expectation: "item",
  item_id: ITEM,
  expected_text: null,
  origin: "manual",
  active: true,
  last_run_id: RUN,
  last_passed: false,
  last_outcome: "handoff",
  last_evaluated_at: PG_TEXT,
  created_by_type: "user",
  created_by_id: USER_ID,
  created_at: PG_TEXT,
  updated_at: PG_TEXT,
  item_archived: false,
  item_question: "What are your opening hours?",
  item_published_version_id: VERSION,
  item_published_answer: "We open at nine.",
  item_published_sensitive: false,
};

const FIELDS: FaqEvaluationQuestionFields = {
  text: "Are you open on Sundays?",
  textKey: "are you open on sundays?",
  expectation: "item",
  itemId: ITEM,
  expectedText: null,
  active: true,
};

/** How every read of a question joins the item it refers to. */
const WITH_ITEM =
  "FROM faq_evaluation_questions q LEFT JOIN faq_items i ON i.id = q.item_id AND i.organization_id = q.organization_id LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published'";
/** The head version of the item: the pending one; without one, the published; without one, the latest. */
const HEAD_QUESTION =
  "LEFT JOIN LATERAL ( SELECT v.question FROM faq_item_versions v WHERE v.item_id = i.id AND v.organization_id = i.organization_id ORDER BY CASE WHEN v.state IN ('draft', 'in_review') THEN 0 WHEN v.state = 'published' THEN 1 ELSE 2 END, v.number DESC LIMIT 1 ) h ON true";

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("readFaqEvaluationQuestion", () => {
  it("reads the organization's question with the item it refers to, as it stands", async () => {
    execute.mockResolvedValue({ rows: [QUESTION_ROW] });

    const row = await readFaqEvaluationQuestion(db, ORG, QUESTION);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain(WITH_ITEM);
    expect(sql).toContain(HEAD_QUESTION);
    expect(sql).toMatch(/WHERE q\.organization_id = \$1 AND q\.id = \$2$/);
    expect(sql).not.toContain("*");
    expect(sql).not.toContain("FOR UPDATE");
    expect(params).toEqual([ORG, QUESTION]);
    expect(row).toEqual({
      id: QUESTION,
      organization_id: ORG,
      text: "Are you open on Sundays?",
      text_key: "are you open on sundays?",
      expectation: "item",
      item_id: ITEM,
      expected_text: null,
      origin: "manual",
      active: true,
      last_run_id: RUN,
      last_passed: false,
      last_outcome: "handoff",
      last_evaluated_at: new Date(ISO),
      created_by_type: "user",
      created_by_id: USER_ID,
      created_at: new Date(ISO),
      updated_at: new Date(ISO),
      item: {
        question: "What are your opening hours?",
        archived: false,
        published: { answer: "We open at nine.", sensitive: false },
      },
    });
  });

  it("an item with nothing published, or archived, comes back as such", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          ...QUESTION_ROW,
          item_archived: true,
          item_published_version_id: null,
          item_published_answer: null,
          item_published_sensitive: null,
        },
      ],
    });
    expect((await readFaqEvaluationQuestion(db, ORG, QUESTION))!.item).toEqual({
      question: "What are your opening hours?",
      archived: true,
      published: null,
    });
  });

  it("a question with no item has none, and one never measured has no last result", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          ...QUESTION_ROW,
          expectation: "handoff",
          item_id: null,
          last_run_id: null,
          last_passed: null,
          last_outcome: null,
          last_evaluated_at: null,
          item_archived: false,
          item_question: null,
          item_published_version_id: null,
          item_published_answer: null,
          item_published_sensitive: null,
        },
      ],
    });
    expect(await readFaqEvaluationQuestion(db, ORG, QUESTION)).toMatchObject({
      item_id: null,
      item: null,
      last_run_id: null,
      last_passed: null,
      last_outcome: null,
      last_evaluated_at: null,
    });
  });

  it("with forUpdate, locks the question's own row first, then reads it", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: QUESTION }] })
      .mockResolvedValueOnce({ rows: [QUESTION_ROW] });

    const row = await readFaqEvaluationQuestion(db, ORG, QUESTION, { forUpdate: true });

    expect(row?.id).toBe(QUESTION);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toBe(
      "SELECT id FROM faq_evaluation_questions WHERE organization_id = $1 AND id = $2 FOR UPDATE",
    );
    expect(sent(0).params).toEqual([ORG, QUESTION]);
    expect(sent(1).sql).not.toContain("FOR UPDATE");
  });

  it("with forUpdate, a question that is not the organization's is not read at all", async () => {
    expect(await readFaqEvaluationQuestion(db, ORG, QUESTION, { forUpdate: true })).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("null when there is none; an id that is no UUID names no question, and sends nothing", async () => {
    expect(await readFaqEvaluationQuestion(db, ORG, QUESTION)).toBeNull();
    execute.mockClear();
    expect(await readFaqEvaluationQuestion(db, ORG, "abc")).toBeNull();
    expect(await readFaqEvaluationQuestion(db, "abc", QUESTION)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("a timestamp that is not one is a server fault", async () => {
    execute.mockResolvedValue({ rows: [{ ...QUESTION_ROW, created_at: "yesterday" }] });
    await expect(readFaqEvaluationQuestion(db, ORG, QUESTION)).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });
});

describe("findFaqEvaluationQuestionIdByKey", () => {
  it("finds the organization's question with that key", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }] });
    expect(await findFaqEvaluationQuestionIdByKey(db, ORG, "are you open on sundays?")).toBe(
      QUESTION,
    );
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id FROM faq_evaluation_questions WHERE organization_id = $1 AND text_key = $2",
    );
    expect(params).toEqual([ORG, "are you open on sundays?"]);
  });

  it("null when no question has it", async () => {
    expect(await findFaqEvaluationQuestionIdByKey(db, ORG, "any jobs?")).toBeNull();
  });
});

describe("countActiveFaqEvaluationQuestions", () => {
  it("counts the organization's questions in use", async () => {
    execute.mockResolvedValue({ rows: [{ n: 37 }] });
    expect(await countActiveFaqEvaluationQuestions(db, ORG)).toBe(37);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT count(*)::int AS n FROM faq_evaluation_questions WHERE organization_id = $1 AND active",
    );
    expect(params).toEqual([ORG]);
  });

  it("zero when the database answers no row", async () => {
    expect(await countActiveFaqEvaluationQuestions(db, ORG)).toBe(0);
  });
});

describe("findFaqItemsOfOrganization", () => {
  it("says which of the items are the organization's, in one statement", async () => {
    execute.mockResolvedValue({ rows: [{ id: ITEM }] });

    const found = await findFaqItemsOfOrganization(db, ORG, [ITEM, OTHER_ITEM]);

    expect(found).toEqual(new Set([ITEM]));
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id FROM faq_items WHERE organization_id = $1 AND id = ANY(ARRAY[$2, $3]::uuid[])",
    );
    expect(params).toEqual([ORG, ITEM, OTHER_ITEM]);
    // Archived or not: an archived item is still the organization's.
    expect(sql).not.toContain("archived_at");
  });

  it("an id that is no UUID names no item and is never sent; with none left, nothing is sent", async () => {
    execute.mockResolvedValue({ rows: [{ id: ITEM }] });
    await findFaqItemsOfOrganization(db, ORG, ["abc", ITEM, "'; --"]);
    expect(sent().params).toEqual([ORG, ITEM]);

    execute.mockClear();
    expect(await findFaqItemsOfOrganization(db, ORG, [])).toEqual(new Set());
    expect(await findFaqItemsOfOrganization(db, ORG, ["abc"])).toEqual(new Set());
    expect(await findFaqItemsOfOrganization(db, "abc", [ITEM])).toEqual(new Set());
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("insertFaqEvaluationQuestion", () => {
  const input = {
    id: QUESTION,
    organizationId: ORG,
    fields: FIELDS,
    origin: "manual" as const,
    createdBy: { type: "user" as const, id: USER_ID },
  };

  it("inserts the question, and lets the unique index decide a repeated text", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }] });

    expect(await insertFaqEvaluationQuestion(db, input)).toBe(true);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_evaluation_questions (id, organization_id, text, text_key, expectation, item_id, expected_text, origin, active, created_by_type, created_by_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (organization_id, text_key) DO NOTHING RETURNING id",
    );
    expect(params).toEqual([
      QUESTION,
      ORG,
      "Are you open on Sundays?",
      "are you open on sundays?",
      "item",
      ITEM,
      null,
      "manual",
      true,
      "user",
      USER_ID,
    ]);
  });

  it("says so when the text was already there: nothing came back", async () => {
    expect(await insertFaqEvaluationQuestion(db, input)).toBe(false);
  });

  it("a question by the system, about no item, carries its nulls", async () => {
    await insertFaqEvaluationQuestion(db, {
      ...input,
      fields: { ...FIELDS, expectation: "handoff", itemId: null },
      origin: "generated",
      createdBy: { type: "system", id: null },
    });
    expect(sent().params).toEqual([
      QUESTION,
      ORG,
      "Are you open on Sundays?",
      "are you open on sundays?",
      "handoff",
      null,
      null,
      "generated",
      true,
      "system",
      null,
    ]);
  });
});

describe("updateFaqEvaluationQuestion", () => {
  const input = { organizationId: ORG, questionId: QUESTION, fields: FIELDS };

  it("sets the fields of the organization's question, and leaves its last result alone", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }] });

    expect(await updateFaqEvaluationQuestion(db, { ...input, eraseLastResult: false })).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_evaluation_questions SET text = $1, text_key = $2, expectation = $3, item_id = $4, expected_text = $5, active = $6, updated_at = now() WHERE organization_id = $7 AND id = $8 RETURNING id",
    );
    expect(params).toEqual([
      "Are you open on Sundays?",
      "are you open on sundays?",
      "item",
      ITEM,
      null,
      true,
      ORG,
      QUESTION,
    ]);
    expect(sql).not.toContain("last_");
  });

  it("erases the last result in the same statement, the four columns together", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }] });

    await updateFaqEvaluationQuestion(db, { ...input, eraseLastResult: true });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain(
      "active = $6, last_run_id = NULL, last_passed = NULL, last_outcome = NULL, last_evaluated_at = NULL, updated_at = now()",
    );
    expect(sql).toMatch(/WHERE organization_id = \$7 AND id = \$8 RETURNING id$/);
    expect(params).toHaveLength(8);
  });

  it("says so when no question was updated", async () => {
    expect(await updateFaqEvaluationQuestion(db, { ...input, eraseLastResult: false })).toBe(false);
  });
});

describe("listFaqEvaluationQuestionsPage", () => {
  const page = { limit: 20, offset: 40 };

  it("lists the organization's questions, the newest first, and counts them", async () => {
    execute
      .mockResolvedValueOnce({ rows: [QUESTION_ROW] })
      .mockResolvedValueOnce({ rows: [{ n: 41 }] });

    const result = await listFaqEvaluationQuestionsPage(db, ORG, {}, page);

    expect(result.total).toBe(41);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ id: QUESTION, item: { archived: false } });
    expect(execute).toHaveBeenCalledTimes(2);
    const list = sent(0);
    expect(list.sql).toContain(WITH_ITEM);
    expect(list.sql).toContain(HEAD_QUESTION);
    expect(list.sql).toMatch(
      /WHERE q\.organization_id = \$1 ORDER BY q\.created_at DESC, q\.id DESC LIMIT \$2 OFFSET \$3$/,
    );
    expect(list.params).toEqual([ORG, 20, 40]);
    const count = sent(1);
    expect(count.sql).toBe(
      "SELECT count(*)::int AS n FROM faq_evaluation_questions q WHERE q.organization_id = $1",
    );
    expect(count.params).toEqual([ORG]);
  });

  it("filters by what it is asked, the list and the count alike", async () => {
    await listFaqEvaluationQuestionsPage(
      db,
      ORG,
      { active: false, origin: "generated", item_id: ITEM, result: "passed", q: "sundays" },
      page,
    );

    const filters =
      "WHERE q.organization_id = $1 AND q.active = $2 AND q.origin = $3 AND q.item_id = $4 AND q.last_passed IS TRUE AND q.text ILIKE $5 ESCAPE '\\'";
    const list = sent(0);
    expect(list.sql).toContain(`${filters} ORDER BY q.created_at DESC, q.id DESC`);
    expect(list.params).toEqual([ORG, false, "generated", ITEM, "%sundays%", 20, 40]);
    const count = sent(1);
    expect(count.sql).toBe(`SELECT count(*)::int AS n FROM faq_evaluation_questions q ${filters}`);
    expect(count.params).toEqual([ORG, false, "generated", ITEM, "%sundays%"]);
  });

  it("the last result: it passed, it failed, or the question was never measured", async () => {
    const conditions = {
      passed: "q.last_passed IS TRUE",
      failed: "q.last_passed IS FALSE",
      unmeasured: "q.last_passed IS NULL",
    } as const;
    for (const [result, condition] of Object.entries(conditions)) {
      execute.mockClear();
      await listFaqEvaluationQuestionsPage(db, ORG, { result: result as "passed" }, page);
      expect(sent(0).sql, result).toContain(`WHERE q.organization_id = $1 AND ${condition} ORDER`);
      expect(sent(1).sql, result).toMatch(new RegExp(`AND ${condition.replace(/\./g, "\\.")}$`));
    }
  });

  it("takes the wildcards of a part of the text literally", async () => {
    await listFaqEvaluationQuestionsPage(db, ORG, { q: "50%_off\\" }, page);
    expect(sent(0).params[1]).toBe("%50\\%\\_off\\\\%");
  });

  it("the questions in use, or the ones turned off", async () => {
    await listFaqEvaluationQuestionsPage(db, ORG, { active: true }, page);
    expect(sent(0).params).toEqual([ORG, true, 20, 40]);
    expect(sent(0).sql).toContain("AND q.active = $2 ORDER");
  });
});

describe("listFaqEvaluationQuestionRefs", () => {
  it("every question of the organization as a generation counts it, the newest first", async () => {
    execute.mockResolvedValue({
      rows: [
        { text: "Are you open on Sundays?", item_id: ITEM, expectation: "item", active: true },
        { text: "Do you sell cars?", item_id: null, expectation: "handoff", active: false },
      ],
    });

    expect(await listFaqEvaluationQuestionRefs(db, ORG)).toEqual([
      { text: "Are you open on Sundays?", item_id: ITEM, expectation: "item", active: true },
      { text: "Do you sell cars?", item_id: null, expectation: "handoff", active: false },
    ]);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT text, item_id, expectation, active FROM faq_evaluation_questions WHERE organization_id = $1 ORDER BY created_at DESC, id DESC",
    );
    // In use or not: a question someone turned off is told too.
    expect(sql).not.toContain("AND active");
    expect(params).toEqual([ORG]);
  });
});

describe("listFaqGenerationItems", () => {
  it("the items that are not archived and have something to write about, with no text", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          item_id: ITEM,
          updated_at: PG_TEXT,
          published_version_id: VERSION,
          pending_version_id: PENDING,
          pending_state: "in_review",
          pending_has_answer: true,
        },
        {
          item_id: OTHER_ITEM,
          updated_at: PG_TEXT,
          published_version_id: VERSION,
          pending_version_id: null,
          pending_state: null,
          pending_has_answer: false,
        },
      ],
    });

    expect(await listFaqGenerationItems(db, ORG)).toEqual([
      {
        item_id: ITEM,
        updated_at: new Date(ISO),
        published_version_id: VERSION,
        pending: { version_id: PENDING, state: "in_review", has_answer: true },
      },
      {
        item_id: OTHER_ITEM,
        updated_at: new Date(ISO),
        published_version_id: VERSION,
        pending: null,
      },
    ]);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain(
      "SELECT i.id AS item_id, i.updated_at, pub.id AS published_version_id, pen.id AS pending_version_id, pen.state AS pending_state, (pen.answer IS NOT NULL) AS pending_has_answer FROM faq_items i",
    );
    expect(sql).toContain(
      "LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published'",
    );
    expect(sql).toContain(
      "LEFT JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state IN ('draft', 'in_review')",
    );
    expect(sql).toMatch(
      /WHERE i\.organization_id = \$1 AND i\.archived_at IS NULL AND \(pub\.id IS NOT NULL OR pen\.state = 'in_review'\) ORDER BY i\.id$/,
    );
    expect(params).toEqual([ORG]);
    // No text is read here: no question, and of the answer only whether there is one.
    expect(sql).not.toContain("question");
    expect(sql.match(/answer/g)).toHaveLength(2);
  });

  it("a pending draft comes back as one, with whether it has an answer", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          item_id: ITEM,
          updated_at: PG_TEXT,
          published_version_id: VERSION,
          pending_version_id: PENDING,
          pending_state: "draft",
          pending_has_answer: false,
        },
      ],
    });
    expect((await listFaqGenerationItems(db, ORG))[0]!.pending).toEqual({
      version_id: PENDING,
      state: "draft",
      has_answer: false,
    });
  });
});

describe("readFaqGenerationContents", () => {
  it("reads the text of the versions asked for, of the organization, the answer cut", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          version_id: VERSION,
          item_id: ITEM,
          question: "What are your opening hours?",
          answer: "We open at nine.",
          sensitive: false,
        },
        {
          version_id: PENDING,
          item_id: OTHER_ITEM,
          question: "Do you deliver?",
          answer: null,
          sensitive: true,
        },
      ],
    });

    expect(await readFaqGenerationContents(db, ORG, [VERSION, PENDING], 1500)).toEqual([
      {
        version_id: VERSION,
        item_id: ITEM,
        question: "What are your opening hours?",
        answer: "We open at nine.",
        sensitive: false,
      },
      {
        version_id: PENDING,
        item_id: OTHER_ITEM,
        question: "Do you deliver?",
        answer: null,
        sensitive: true,
      },
    ]);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT v.id AS version_id, v.item_id, v.question, left(v.answer, $1) AS answer, v.sensitive FROM faq_item_versions v WHERE v.organization_id = $2 AND v.id = ANY(ARRAY[$3, $4]::uuid[])",
    );
    expect(params).toEqual([1500, ORG, VERSION, PENDING]);
  });

  it("with no version to read, sends nothing", async () => {
    expect(await readFaqGenerationContents(db, ORG, [], 1500)).toEqual([]);
    expect(await readFaqGenerationContents(db, ORG, ["abc"], 1500)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("keepFaqGenerationCounts", () => {
  const counts = { written: 12, inserted: 9, skipped: 3, dropped: 1 };

  it("writes the counts on the organization's done generation, and on nothing else", async () => {
    execute.mockResolvedValue({ rows: [{ id: REQUEST }] });

    expect(
      await keepFaqGenerationCounts(db, { organizationId: ORG, requestId: REQUEST, counts }),
    ).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_ai_requests SET result_json = $1::jsonb WHERE organization_id = $2 AND id = $3 AND kind = 'generate_questions' AND state = 'done' RETURNING id",
    );
    expect(params).toEqual([JSON.stringify(counts), ORG, REQUEST]);
    // The state, the usage and the time it finished are the closing statement's.
    expect(sql).not.toContain("SET state");
    expect(sql).not.toContain("finished_at");
  });

  it("says so when no such request was done", async () => {
    expect(
      await keepFaqGenerationCounts(db, { organizationId: ORG, requestId: REQUEST, counts }),
    ).toBe(false);
  });
});
