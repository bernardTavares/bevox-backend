/**
 * Unit — the statements of the rounds of the FAQ evaluation
 * (src/modules/faq/evaluation.repository.ts) and of the confidence of an
 * item (src/modules/faq/repository.ts): what each one sends to the database,
 * as text and parameters, and what it makes of the rows that come back. The
 * database handle is a recorder; the statements run against a real Postgres
 * in test/integration/faq-evaluation-runs.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization;
 *  - the content version goes up in one statement, which also makes the
 *    organization's row when it has none, and touches no item;
 *  - the limit of the rounds a person asks for counts rounds by their mode
 *    and what made them run, whatever became of them;
 *  - a round on its way is told by its mode, not only by the kind of its
 *    request;
 *  - the rows of a round are inserted in one statement, and its result is
 *    written on them in one statement, every value cast;
 *  - the last results of the questions are written without their
 *    `updated_at`;
 *  - a question that changed loses its rows only in the rounds whose request
 *    is still on the queue;
 *  - the list of items carries the confidence in the same statement, and
 *    `confidence_below` filters it and its count alike.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  bumpFaqContentVersion,
  countFaqEvaluationRunsInWindow,
  deleteQueuedFaqEvaluationResults,
  fillFaqEvaluationResults,
  hasQueuedFaqEvaluationRun,
  insertFaqEvaluationResults,
  insertFaqEvaluationRun,
  keepFaqEvaluationCounts,
  keepFaqEvaluationLastResults,
  listActiveFaqEvaluationQuestions,
  listFaqEvaluationRoundRows,
  listFaqEvaluationRunResults,
  listFaqEvaluationRunsPage,
  readFaqContentVersion,
  readFaqEvaluationRound,
  readFaqEvaluationRun,
  setFaqEvaluationResultsVersion,
  setFaqEvaluationRunTotals,
  summarizeFaqEvaluation,
  type FaqEvaluationResultFill,
} from "@/modules/faq/evaluation.repository.js";
import { listFaqItemsPage, readFaqItem, type FaqDbOrTx } from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e6000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e6001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099e6002";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099e6003";
const OTHER_QUESTION = "01890a5d-ac96-774b-bcce-b302099e6004";
const RUN = "01890a5d-ac96-774b-bcce-b302099e6005";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099e6006";
const VERSION = "01890a5d-ac96-774b-bcce-b302099e6007";
const GENERATION = "01890a5d-ac96-774b-bcce-b302099e6008";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";

/** In the answer of the AI and in the sentence of the judge: content. */
const MARKER = "MARKER-round-result-8b4e";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

/** A round as the driver hands its row. */
const ROUND_ROW = {
  id: RUN,
  organization_id: ORG,
  mode: "full",
  trigger: "requested",
  content_version: 4,
  question_count: 2,
  evaluated_count: null,
  passed_before: null,
  measured_before: null,
  passed_after: null,
  measured_after: null,
  worsened_count: null,
  profile: null,
  answer_model: null,
  judge_model: null,
  created_at: PG_TEXT,
};

/** The same round with what its request says of it, once done. */
const RUN_ROW = {
  ...ROUND_ROW,
  evaluated_count: 2,
  passed_before: 1,
  measured_before: 1,
  passed_after: 1,
  measured_after: 2,
  worsened_count: 1,
  profile: "reception",
  answer_model: "example/answer-model",
  judge_model: "example/judge-model",
  state: "done",
  error_code: null,
  requested_by_type: "user",
  requested_by_id: USER_ID,
  input_tokens: 9000,
  output_tokens: 1200,
  // A 64-bit column: the driver hands it as text.
  cost_usd_micros: "4100",
  model: "example/answer-model",
  deadline_at: PG_TEXT,
  finished_at: PG_TEXT,
  current_content_version: 5,
};

const ROUND_COLUMNS =
  'id, organization_id, mode, "trigger", content_version, question_count, evaluated_count, passed_before, measured_before, passed_after, measured_after, worsened_count, profile, answer_model, judge_model, created_at';

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

// ----- The content version -----

describe("readFaqContentVersion", () => {
  it("reads the organization's version, and is 0 when it has no row yet", async () => {
    execute.mockResolvedValueOnce({ rows: [{ content_version: 7 }] });
    expect(await readFaqContentVersion(db, ORG)).toBe(7);
    expect(sent().sql).toBe(
      "SELECT content_version FROM faq_evaluation_state WHERE organization_id = $1",
    );
    expect(sent().params).toEqual([ORG]);

    expect(await readFaqContentVersion(db, ORG)).toBe(0);
  });
});

describe("bumpFaqContentVersion", () => {
  it("adds 1 in one statement, which makes the organization's row at version 1 when it has none", async () => {
    execute.mockResolvedValue({ rows: [{ content_version: 8 }] });

    expect(await bumpFaqContentVersion(db, ORG)).toBe(8);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_evaluation_state (organization_id, content_version, content_changed_at) VALUES ($1, 1, now()) ON CONFLICT (organization_id) DO UPDATE SET content_version = faq_evaluation_state.content_version + 1, content_changed_at = now(), updated_at = now() RETURNING content_version",
    );
    expect(params).toEqual([ORG]);
  });

  it("touches no item: not its revision, not its time of change", async () => {
    execute.mockResolvedValue({ rows: [{ content_version: 1 }] });
    await bumpFaqContentVersion(db, ORG);
    expect(sent().sql).not.toContain("faq_items");
    expect(sent().sql).not.toContain("revision");
    // What the results are of is left as it is.
    expect(sent().sql).not.toContain("results_");
  });

  it("a version that does not come back is a server fault", async () => {
    await expect(bumpFaqContentVersion(db, ORG)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("setFaqEvaluationResultsVersion", () => {
  it("records the content version and the round the last results are of, making the row when there is none", async () => {
    await setFaqEvaluationResultsVersion(db, {
      organizationId: ORG,
      contentVersion: 4,
      runId: RUN,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_evaluation_state (organization_id, results_content_version, results_run_id) VALUES ($1, $2, $3) ON CONFLICT (organization_id) DO UPDATE SET results_content_version = EXCLUDED.results_content_version, results_run_id = EXCLUDED.results_run_id, updated_at = now()",
    );
    expect(params).toEqual([ORG, 4, RUN]);
    // The content version itself is not this statement's to change.
    expect(sql).not.toContain("content_version = faq_evaluation_state");
    expect(sql).not.toContain("content_changed_at");
  });
});

// ----- Opening a round -----

describe("countFaqEvaluationRunsInWindow", () => {
  it("counts the rounds of that mode and trigger in the window, whatever became of them", async () => {
    execute.mockResolvedValue({ rows: [{ n: 3, oldest: PG_TEXT, now: PG_TEXT }] });

    const counted = await countFaqEvaluationRunsInWindow(db, ORG, {
      mode: "full",
      trigger: "requested",
      windowSeconds: 86_400,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      'SELECT count(*)::int AS n, min(created_at) AS oldest, now() AS now FROM faq_evaluation_runs WHERE organization_id = $1 AND mode = $2 AND "trigger" = $3 AND created_at > now() - make_interval(secs => $4)',
    );
    expect(params).toEqual([ORG, "full", "requested", 86_400]);
    // The rounds themselves are counted: nothing is said of their requests.
    expect(sql).not.toContain("faq_ai_requests");
    expect(sql).not.toContain("state");
    expect(counted).toEqual({ count: 3, oldest: new Date(ISO), now: new Date(ISO) });
  });

  it("no round in the window: zero, and no oldest one", async () => {
    execute.mockResolvedValue({ rows: [{ n: 0, oldest: null, now: PG_TEXT }] });
    expect(
      await countFaqEvaluationRunsInWindow(db, ORG, {
        mode: "full",
        trigger: "requested",
        windowSeconds: 60,
      }),
    ).toEqual({ count: 0, oldest: null, now: new Date(ISO) });
  });
});

describe("hasQueuedFaqEvaluationRun", () => {
  it("looks for a round of that mode whose request is still on the queue", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ok: 1 }] });

    expect(await hasQueuedFaqEvaluationRun(db, ORG, "full")).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT 1 AS ok FROM faq_evaluation_runs r JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id WHERE r.organization_id = $1 AND r.mode = $2 AND a.state = 'queued' LIMIT 1",
    );
    expect(params).toEqual([ORG, "full"]);
    // Whatever made it run.
    expect(sql).not.toContain("trigger");

    expect(await hasQueuedFaqEvaluationRun(db, ORG, "review")).toBe(false);
    expect(sent(1).params).toEqual([ORG, "review"]);
  });
});

describe("listActiveFaqEvaluationQuestions", () => {
  it("reads the questions in use with their item as it stands, the oldest first", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          id: QUESTION,
          organization_id: ORG,
          text: "Are you open on Sundays?",
          text_key: "are you open on sundays?",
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
          created_at: PG_TEXT,
          updated_at: PG_TEXT,
          item_archived: false,
          item_question: "What are your opening hours?",
          item_published_version_id: VERSION,
          item_published_answer: "We open at nine.",
          item_published_sensitive: false,
        },
      ],
    });

    const rows = await listActiveFaqEvaluationQuestions(db, ORG, 200);

    const { sql, params } = sent();
    expect(sql).toContain("LEFT JOIN faq_item_versions pub");
    expect(sql).toContain("AND pub.state = 'published'");
    expect(sql).toMatch(
      /WHERE q\.organization_id = \$1 AND q\.active ORDER BY q\.created_at, q\.id LIMIT \$2$/,
    );
    expect(params).toEqual([ORG, 200]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: QUESTION,
      item_id: ITEM,
      last_passed: null,
      item: { archived: false, published: { answer: "We open at nine.", sensitive: false } },
    });
  });
});

describe("insertFaqEvaluationRun", () => {
  it("inserts the round with the id of its request, and gives it back", async () => {
    execute.mockResolvedValue({ rows: [{ ...ROUND_ROW, trigger: "generator" }] });

    const round = await insertFaqEvaluationRun(db, {
      id: RUN,
      organizationId: ORG,
      mode: "full",
      trigger: "generator",
      contentVersion: 4,
      questionCount: 2,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      `INSERT INTO faq_evaluation_runs (id, organization_id, mode, "trigger", content_version, question_count) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${ROUND_COLUMNS}`,
    );
    expect(params).toEqual([RUN, ORG, "full", "generator", 4, 2]);
    expect(round).toEqual({
      id: RUN,
      organization_id: ORG,
      mode: "full",
      trigger: "generator",
      content_version: 4,
      question_count: 2,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
      profile: null,
      answer_model: null,
      judge_model: null,
      created_at: new Date(ISO),
    });
  });

  it("a round that does not come back is a server fault", async () => {
    await expect(
      insertFaqEvaluationRun(db, {
        id: RUN,
        organizationId: ORG,
        mode: "full",
        trigger: "requested",
        contentVersion: 0,
        questionCount: 1,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("insertFaqEvaluationResults", () => {
  it("inserts one row per question in one statement: what is expected of it, and its last result", async () => {
    await insertFaqEvaluationResults(db, {
      organizationId: ORG,
      runId: RUN,
      rows: [
        { questionId: QUESTION, expect: "answer", passedBefore: true },
        { questionId: OTHER_QUESTION, expect: "handoff", passedBefore: null },
      ],
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_evaluation_results (run_id, question_id, organization_id, expect, passed_before) VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10)",
    );
    expect(params).toEqual([
      RUN,
      QUESTION,
      ORG,
      "answer",
      true,
      RUN,
      OTHER_QUESTION,
      ORG,
      "handoff",
      null,
    ]);
    // What a result brings is left for the result to write.
    for (const column of ["evaluated", "outcome", "answer", "reason"]) {
      expect(sql, column).not.toContain(column);
    }
  });

  it("with no question, sends nothing", async () => {
    await insertFaqEvaluationResults(db, { organizationId: ORG, runId: RUN, rows: [] });
    expect(execute).not.toHaveBeenCalled();
  });
});

// ----- Applying a result -----

describe("readFaqEvaluationRound", () => {
  it("reads the organization's round by its id", async () => {
    execute.mockResolvedValue({ rows: [{ ...ROUND_ROW, mode: "review", trigger: "submit" }] });

    const round = await readFaqEvaluationRound(db, ORG, RUN);

    expect(sent().sql).toBe(
      `SELECT ${ROUND_COLUMNS} FROM faq_evaluation_runs WHERE organization_id = $1 AND id = $2`,
    );
    expect(sent().params).toEqual([ORG, RUN]);
    expect(round).toMatchObject({ id: RUN, mode: "review", trigger: "submit", question_count: 2 });
  });

  it("null when there is none; an id that is no UUID names no round, and sends nothing", async () => {
    expect(await readFaqEvaluationRound(db, ORG, RUN)).toBeNull();
    execute.mockClear();
    expect(await readFaqEvaluationRound(db, ORG, "abc")).toBeNull();
    expect(await readFaqEvaluationRound(db, "abc", RUN)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("fillFaqEvaluationResults", () => {
  const answered: FaqEvaluationResultFill = {
    question_id: QUESTION,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed: true,
    judged: true,
    reason: `The answer agrees with the reference. ${MARKER}`,
    answer: `We open at nine. ${MARKER}`,
    retrieved_item_ids: [ITEM, OTHER_ITEM],
    reference_retrieved: true,
    best_score: 0.91,
  };
  const handedOver: FaqEvaluationResultFill = {
    question_id: OTHER_QUESTION,
    evaluated: true,
    outcome: "handoff",
    handoff_cause: "no_match",
    passed: false,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: null,
  };

  it("writes every entry on its question's row of the round, in one statement", async () => {
    execute.mockResolvedValue({
      rows: [{ question_id: QUESTION }, { question_id: OTHER_QUESTION }],
    });

    const filled = await fillFaqEvaluationResults(db, {
      organizationId: ORG,
      runId: RUN,
      entries: [answered, handedOver],
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_evaluation_results r SET evaluated = v.evaluated, outcome = v.outcome, handoff_cause = v.handoff_cause, passed = v.passed, judged = v.judged, reason = v.reason, answer = v.answer, retrieved_item_ids = v.retrieved_item_ids, reference_retrieved = v.reference_retrieved, best_score = v.best_score " +
        "FROM (VALUES ($1::uuid, $2::boolean, $3::text, $4::text, $5::boolean, $6::boolean, $7::text, $8::text, ARRAY[$9, $10]::uuid[], $11::boolean, $12::double precision), " +
        "($13::uuid, $14::boolean, $15::text, $16::text, $17::boolean, $18::boolean, $19::text, $20::text, '{}'::uuid[], $21::boolean, $22::double precision)) " +
        "AS v (question_id, evaluated, outcome, handoff_cause, passed, judged, reason, answer, retrieved_item_ids, reference_retrieved, best_score) " +
        "WHERE r.organization_id = $23 AND r.run_id = $24 AND r.question_id = v.question_id RETURNING r.question_id",
    );
    expect(params).toEqual([
      QUESTION,
      true,
      "answered",
      null,
      true,
      true,
      `The answer agrees with the reference. ${MARKER}`,
      `We open at nine. ${MARKER}`,
      ITEM,
      OTHER_ITEM,
      true,
      0.91,
      OTHER_QUESTION,
      true,
      "handoff",
      "no_match",
      false,
      false,
      null,
      null,
      null,
      null,
      ORG,
      RUN,
    ]);
    expect(filled).toEqual([QUESTION, OTHER_QUESTION]);
  });

  it("the texts travel as parameters, never in the statement", async () => {
    await fillFaqEvaluationResults(db, { organizationId: ORG, runId: RUN, entries: [answered] });
    expect(sent().sql).not.toContain(MARKER);
  });

  it("says which questions had a row: an entry whose row is gone writes nothing", async () => {
    execute.mockResolvedValue({ rows: [{ question_id: OTHER_QUESTION }] });
    expect(
      await fillFaqEvaluationResults(db, {
        organizationId: ORG,
        runId: RUN,
        entries: [answered, handedOver],
      }),
    ).toEqual([OTHER_QUESTION]);
  });

  it("touches neither the round nor the question: only the rows of the round", async () => {
    await fillFaqEvaluationResults(db, { organizationId: ORG, runId: RUN, entries: [answered] });
    const { sql } = sent();
    expect(sql).not.toContain("faq_evaluation_questions");
    expect(sql).not.toContain("faq_evaluation_runs");
    // What the round was opened with stays.
    expect(sql).not.toContain("passed_before");
    expect(sql).not.toMatch(/SET[^F]*expect =/);
  });

  it("with no entry, sends nothing", async () => {
    expect(
      await fillFaqEvaluationResults(db, { organizationId: ORG, runId: RUN, entries: [] }),
    ).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("listFaqEvaluationRoundRows", () => {
  it("reads every row of the round as its totals count it, and no text", async () => {
    execute.mockResolvedValue({
      rows: [
        { passed_before: true, evaluated: true, passed: false },
        { passed_before: null, evaluated: null, passed: null },
      ],
    });

    const rows = await listFaqEvaluationRoundRows(db, ORG, RUN);

    expect(sent().sql).toBe(
      "SELECT passed_before, evaluated, passed FROM faq_evaluation_results WHERE organization_id = $1 AND run_id = $2",
    );
    expect(sent().params).toEqual([ORG, RUN]);
    expect(rows).toEqual([
      { passed_before: true, evaluated: true, passed: false },
      { passed_before: null, evaluated: null, passed: null },
    ]);
  });
});

describe("setFaqEvaluationRunTotals", () => {
  it("writes the totals, the profile and the models on the organization's round", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: RUN }] });

    const written = await setFaqEvaluationRunTotals(db, {
      organizationId: ORG,
      runId: RUN,
      totals: {
        evaluated_count: 5,
        passed_before: 2,
        measured_before: 3,
        passed_after: 3,
        measured_after: 5,
        worsened_count: 1,
      },
      profile: "reception",
      answerModel: "example/answer-model",
      judgeModel: null,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_evaluation_runs SET evaluated_count = $1, passed_before = $2, measured_before = $3, passed_after = $4, measured_after = $5, worsened_count = $6, profile = $7, answer_model = $8, judge_model = $9 WHERE organization_id = $10 AND id = $11 RETURNING id",
    );
    expect(params).toEqual([5, 2, 3, 3, 5, 1, "reception", "example/answer-model", null, ORG, RUN]);
    expect(written).toBe(true);

    expect(
      await setFaqEvaluationRunTotals(db, {
        organizationId: ORG,
        runId: RUN,
        totals: {
          evaluated_count: 0,
          passed_before: 0,
          measured_before: 0,
          passed_after: 0,
          measured_after: 0,
          worsened_count: 0,
        },
        profile: null,
        answerModel: "example/answer-model",
        judgeModel: null,
      }),
    ).toBe(false);
  });
});

describe("keepFaqEvaluationLastResults", () => {
  it("makes each question the round evaluated carry that result, in one statement", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }, { id: OTHER_QUESTION }] });

    expect(await keepFaqEvaluationLastResults(db, ORG, RUN)).toBe(2);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_evaluation_questions q SET last_run_id = r.run_id, last_passed = r.passed, last_outcome = r.outcome, last_evaluated_at = now() FROM faq_evaluation_results r WHERE r.organization_id = $1 AND r.run_id = $2 AND r.evaluated AND r.passed IS NOT NULL AND q.id = r.question_id AND q.organization_id = r.organization_id RETURNING q.id",
    );
    expect(params).toEqual([ORG, RUN]);
  });

  it("is not a change to the question: its updated_at is left alone", async () => {
    await keepFaqEvaluationLastResults(db, ORG, RUN);
    expect(sent().sql).not.toContain("updated_at");
    expect(sent().sql).not.toContain("active");
  });
});

describe("keepFaqEvaluationCounts", () => {
  const counts = { questions: 5, evaluated: 5, passed: 3, measured: 5, worsened: 1 };

  it("writes the counts on a done request of a round of the organization, and on no other", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: RUN }] });

    expect(await keepFaqEvaluationCounts(db, { organizationId: ORG, requestId: RUN, counts })).toBe(
      true,
    );

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_ai_requests SET result_json = $1::jsonb WHERE organization_id = $2 AND id = $3 AND kind = 'evaluation' AND state = 'done' RETURNING id",
    );
    expect(params).toEqual([JSON.stringify(counts), ORG, RUN]);
    expect(await keepFaqEvaluationCounts(db, { organizationId: ORG, requestId: RUN, counts })).toBe(
      false,
    );
  });
});

describe("deleteQueuedFaqEvaluationResults", () => {
  it("deletes the question's rows in the rounds whose request is still on the queue, and only those", async () => {
    execute.mockResolvedValue({ rows: [{ run_id: RUN }] });

    expect(await deleteQueuedFaqEvaluationResults(db, ORG, QUESTION)).toBe(1);

    const { sql, params } = sent();
    expect(sql).toBe(
      "DELETE FROM faq_evaluation_results r USING faq_ai_requests a WHERE r.organization_id = $1 AND r.question_id = $2 AND a.id = r.run_id AND a.organization_id = r.organization_id AND a.state = 'queued' RETURNING r.run_id",
    );
    expect(params).toEqual([ORG, QUESTION]);
  });

  it("none on the queue: nothing goes", async () => {
    expect(await deleteQueuedFaqEvaluationResults(db, ORG, QUESTION)).toBe(0);
  });
});

// ----- Reading rounds -----

const WITH_REQUEST =
  "FROM faq_evaluation_runs r JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id WHERE r.organization_id = $1";
const CURRENT_VERSION =
  "coalesce((SELECT s.content_version FROM faq_evaluation_state s WHERE s.organization_id = r.organization_id), 0) AS current_content_version";

describe("readFaqEvaluationRun", () => {
  it("reads the round with what its request says of it and the content version of now", async () => {
    execute.mockResolvedValue({ rows: [RUN_ROW] });

    const run = await readFaqEvaluationRun(db, ORG, RUN);

    const { sql, params } = sent();
    expect(sql).toContain(WITH_REQUEST);
    expect(sql).toContain(CURRENT_VERSION);
    expect(sql).toMatch(/WHERE r\.organization_id = \$1 AND r\.id = \$2$/);
    expect(sql).not.toContain("*");
    // The request's own result is not read: it keeps counts the round already has.
    expect(sql).not.toContain("result_json");
    expect(params).toEqual([ORG, RUN]);
    expect(run).toEqual({
      id: RUN,
      organization_id: ORG,
      mode: "full",
      trigger: "requested",
      content_version: 4,
      question_count: 2,
      evaluated_count: 2,
      passed_before: 1,
      measured_before: 1,
      passed_after: 1,
      measured_after: 2,
      worsened_count: 1,
      profile: "reception",
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
      created_at: new Date(ISO),
      state: "done",
      error_code: null,
      requested_by_type: "user",
      requested_by_id: USER_ID,
      input_tokens: 9000,
      output_tokens: 1200,
      cost_usd_micros: 4100,
      model: "example/answer-model",
      deadline_at: new Date(ISO),
      finished_at: new Date(ISO),
      current_content_version: 5,
    });
  });

  it("null when there is none; an id that is no UUID names no round, and sends nothing", async () => {
    expect(await readFaqEvaluationRun(db, ORG, RUN)).toBeNull();
    execute.mockClear();
    expect(await readFaqEvaluationRun(db, ORG, "abc")).toBeNull();
    expect(await readFaqEvaluationRun(db, "abc", RUN)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("a timestamp that is not one is a server fault", async () => {
    execute.mockResolvedValue({ rows: [{ ...RUN_ROW, deadline_at: "tomorrow" }] });
    await expect(readFaqEvaluationRun(db, ORG, RUN)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("listFaqEvaluationRunsPage", () => {
  it("the newest first, by page, and counts the organization's rounds", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [RUN_ROW, { ...RUN_ROW, state: "queued", finished_at: null }],
      })
      .mockResolvedValueOnce({ rows: [{ n: 12 }] });

    const page = await listFaqEvaluationRunsPage(db, ORG, {}, { limit: 2, offset: 4 });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toContain(WITH_REQUEST);
    expect(sent(0).sql).toMatch(
      /WHERE r\.organization_id = \$1 ORDER BY r\.created_at DESC, r\.id DESC LIMIT \$2 OFFSET \$3$/,
    );
    expect(sent(0).params).toEqual([ORG, 2, 4]);
    expect(sent(1).sql).toBe(
      "SELECT count(*)::int AS n FROM faq_evaluation_runs r WHERE r.organization_id = $1",
    );
    expect(sent(1).params).toEqual([ORG]);
    expect(page.total).toBe(12);
    expect(page.rows.map((row) => row.state)).toEqual(["done", "queued"]);
    expect(page.rows[1]!.finished_at).toBeNull();
  });

  it("with a mode, lists and counts only the rounds of that mode", async () => {
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });

    await listFaqEvaluationRunsPage(db, ORG, { mode: "review" }, { limit: 20, offset: 0 });

    expect(sent(0).sql).toMatch(
      /WHERE r\.organization_id = \$1 AND r\.mode = \$2 ORDER BY r\.created_at DESC, r\.id DESC LIMIT \$3 OFFSET \$4$/,
    );
    expect(sent(0).params).toEqual([ORG, "review", 20, 0]);
    expect(sent(1).sql).toBe(
      "SELECT count(*)::int AS n FROM faq_evaluation_runs r WHERE r.organization_id = $1 AND r.mode = $2",
    );
    expect(sent(1).params).toEqual([ORG, "review"]);
  });
});

describe("listFaqEvaluationRunResults", () => {
  const RESULT_ROW = {
    question_id: QUESTION,
    expect: "answer",
    passed_before: false,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed: true,
    judged: true,
    reason: `The answer agrees with the reference. ${MARKER}`,
    answer: `We open at nine. ${MARKER}`,
    retrieved_item_ids: [ITEM],
    reference_retrieved: true,
    best_score: 0.91,
    question_text: "Are you open on Sundays?",
    question_expectation: "item",
    question_item_id: ITEM,
    question_active: true,
  };

  it("reads the rows of the round with each question as it is now, in the questions' own order", async () => {
    execute.mockResolvedValue({ rows: [RESULT_ROW] });

    const rows = await listFaqEvaluationRunResults(db, ORG, RUN, { changedOnly: false });

    const { sql, params } = sent();
    expect(sql).toContain(
      "FROM faq_evaluation_results res JOIN faq_evaluation_questions q ON q.id = res.question_id AND q.organization_id = res.organization_id",
    );
    expect(sql).toMatch(
      /WHERE res\.organization_id = \$1 AND res\.run_id = \$2 ORDER BY q\.created_at, q\.id$/,
    );
    expect(sql).not.toContain("IS DISTINCT FROM");
    expect(params).toEqual([ORG, RUN]);
    expect(rows).toEqual([
      {
        question_id: QUESTION,
        expect: "answer",
        passed_before: false,
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: true,
        judged: true,
        reason: `The answer agrees with the reference. ${MARKER}`,
        answer: `We open at nine. ${MARKER}`,
        retrieved_item_ids: [ITEM],
        reference_retrieved: true,
        best_score: 0.91,
        question: {
          text: "Are you open on Sundays?",
          expectation: "item",
          item_id: ITEM,
          active: true,
        },
      },
    ]);
  });

  it("changed only: evaluated, and not what it was before; no result before counts as changed", async () => {
    await listFaqEvaluationRunResults(db, ORG, RUN, { changedOnly: true });
    expect(sent().sql).toMatch(
      /WHERE res\.organization_id = \$1 AND res\.run_id = \$2 AND res\.evaluated AND res\.passed IS DISTINCT FROM res\.passed_before ORDER BY q\.created_at, q\.id$/,
    );
  });

  it("a row the result did not fill comes back empty, with no item found", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          ...RESULT_ROW,
          evaluated: null,
          outcome: null,
          passed: null,
          judged: null,
          reason: null,
          answer: null,
          retrieved_item_ids: [],
          reference_retrieved: null,
          best_score: null,
        },
      ],
    });
    const [row] = await listFaqEvaluationRunResults(db, ORG, RUN, { changedOnly: false });
    expect(row).toMatchObject({
      evaluated: null,
      judged: null,
      passed: null,
      retrieved_item_ids: [],
      best_score: null,
    });
  });

  it("items that are not a list are a server fault", async () => {
    execute.mockResolvedValue({ rows: [{ ...RESULT_ROW, retrieved_item_ids: `{${ITEM}}` }] });
    await expect(
      listFaqEvaluationRunResults(db, ORG, RUN, { changedOnly: false }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

// ----- The summary -----

describe("summarizeFaqEvaluation", () => {
  it("reads the questions, the state, the last full round and what is on its way, in one statement", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          active_questions: 40,
          measured: 38,
          passed: 31,
          content_version: 7,
          results_content_version: 6,
          results_run_id: RUN,
          last_full_run_id: RUN,
          last_full_completed_at: PG_TEXT,
          last_full_passed: 31,
          last_full_measured: 38,
          queued_full_run_id: OTHER_QUESTION,
          queued_generation_id: GENERATION,
        },
      ],
    });

    const summary = await summarizeFaqEvaluation(db, ORG);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // The questions in use; of them, the measured and the passed.
    expect(sql).toContain(
      "count(*) FILTER (WHERE active)::int AS active_questions, count(*) FILTER (WHERE active AND last_passed IS NOT NULL)::int AS measured, count(*) FILTER (WHERE active AND last_passed)::int AS passed FROM faq_evaluation_questions WHERE organization_id =",
    );
    // An organization with no row is at version 0.
    expect(sql).toContain("coalesce(st.content_version, 0) AS content_version");
    expect(sql).toContain("LEFT JOIN faq_evaluation_state st ON st.organization_id =");
    // The full round done most recently: by when its request ended.
    expect(sql).toMatch(
      /r\.mode = 'full' AND a\.state = 'done' ORDER BY a\.finished_at DESC, r\.id DESC LIMIT 1 \) lf ON true$/,
    );
    // A full round on its way, told by its mode; and a generation on its way.
    expect(sql).toMatch(
      /r\.mode = 'full' AND a\.state = 'queued' ORDER BY r\.created_at DESC, r\.id DESC LIMIT 1\) AS queued_full_run_id/,
    );
    expect(sql).toMatch(
      /g\.kind = 'generate_questions' AND g\.state = 'queued' ORDER BY g\.created_at DESC, g\.id DESC LIMIT 1\) AS queued_generation_id/,
    );
    // Every part is the organization's.
    expect(params).toEqual([ORG, ORG, ORG, ORG, ORG]);
    expect(summary).toEqual({
      active_questions: 40,
      measured: 38,
      passed: 31,
      content_version: 7,
      results_content_version: 6,
      results_run_id: RUN,
      last_full_run: { id: RUN, completed_at: new Date(ISO), passed: 31, measured: 38 },
      queued_full_run_id: OTHER_QUESTION,
      queued_generation_id: GENERATION,
    });
  });

  it("an organization with nothing: zeros, version 0, and nothing held or on its way", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          active_questions: 0,
          measured: 0,
          passed: 0,
          content_version: 0,
          results_content_version: null,
          results_run_id: null,
          last_full_run_id: null,
          last_full_completed_at: null,
          last_full_passed: null,
          last_full_measured: null,
          queued_full_run_id: null,
          queued_generation_id: null,
        },
      ],
    });
    const empty = {
      active_questions: 0,
      measured: 0,
      passed: 0,
      content_version: 0,
      results_content_version: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: null,
      queued_generation_id: null,
    };
    expect(await summarizeFaqEvaluation(db, ORG)).toEqual(empty);
    // And when the database answers no row at all.
    execute.mockResolvedValue({ rows: [] });
    expect(await summarizeFaqEvaluation(db, ORG)).toEqual(empty);
  });
});

// ----- The confidence of an item -----

const ITEM_ROW = {
  id: ITEM,
  organization_id: ORG,
  source: "form",
  revision: 4,
  created_by_type: "user",
  created_at: PG_TEXT,
  updated_at: PG_TEXT,
  index_state: "indexed",
  index_attempts: 1,
  asked_count: 0,
};
const VERSION_ROW = {
  id: VERSION,
  item_id: ITEM,
  organization_id: ORG,
  number: 1,
  state: "published",
  question: "What are your opening hours?",
  question_key: "what are your opening hours?",
  keywords: [],
  sensitive: false,
  created_by_type: "user",
  created_at: PG_TEXT,
  updated_at: PG_TEXT,
  published_at: PG_TEXT,
};

describe("readFaqItem, what the evaluation measured of the item", () => {
  it("counts the questions in use that refer to the item and have a last result, and the ones that passed", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [{ ...ITEM_ROW, evaluation_measured: 4, evaluation_passed: 3 }],
      })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });

    const view = await readFaqItem(db, ORG, ITEM);

    // In the statement that reads the item: no query of its own.
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(0);
    expect(sql).toContain(
      "(SELECT count(*) FROM faq_evaluation_questions q WHERE q.organization_id = faq_items.organization_id AND q.item_id = faq_items.id AND q.active AND q.last_passed IS NOT NULL)::int AS evaluation_measured",
    );
    expect(sql).toContain(
      "(SELECT count(*) FROM faq_evaluation_questions q WHERE q.organization_id = faq_items.organization_id AND q.item_id = faq_items.id AND q.active AND q.last_passed)::int AS evaluation_passed",
    );
    expect(sql).toMatch(/FROM faq_items WHERE organization_id = \$1 AND id = \$2$/);
    expect(params).toEqual([ORG, ITEM]);
    expect(view!.evaluation).toEqual({ measured: 4, passed: 3 });
  });

  it("with the item locked, the lock is still the item's own row", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [{ ...ITEM_ROW, evaluation_measured: 0, evaluation_passed: 0 }],
      })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });

    const view = await readFaqItem(db, ORG, ITEM, { forUpdate: true });

    expect(sent(0).sql).toMatch(
      /FROM faq_items WHERE organization_id = \$1 AND id = \$2 FOR UPDATE$/,
    );
    expect(view!.evaluation).toEqual({ measured: 0, passed: 0 });
  });
});

describe("listFaqItemsPage, the confidence of each line", () => {
  const LINE = {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    status: "published",
    has_pending_change: false,
    pending_state: null,
    head_version_id: VERSION,
    question: "What are your opening hours?",
    category: null,
    sensitive: false,
    revision: 4,
    updated_at: PG_TEXT,
    index_state: "indexed",
    asked_count: 0,
    last_asked_at: null,
    evaluation_measured: 4,
    evaluation_passed: 1,
  };
  const EVALUATIONS =
    "LEFT JOIN (SELECT q.item_id, count(*)::int AS measured, count(*) FILTER (WHERE q.last_passed)::int AS passed FROM faq_evaluation_questions q WHERE q.organization_id = $2 AND q.active AND q.item_id IS NOT NULL AND q.last_passed IS NOT NULL GROUP BY q.item_id) ev ON ev.item_id = s.id";

  it("joins what the evaluation measured of each item in the page's own statement", async () => {
    execute.mockResolvedValueOnce({ rows: [LINE] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });

    const page = await listFaqItemsPage(db, ORG, {}, { limit: 20, offset: 0 });

    // One statement for the page and one for the count, whatever the page holds.
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(0);
    expect(sql).toContain(EVALUATIONS);
    // An item that is archived or has nothing published carries zero of both.
    expect(sql).toContain(
      "CASE WHEN s.status = 'published' THEN coalesce(ev.measured, 0) ELSE 0 END AS evaluation_measured, CASE WHEN s.status = 'published' THEN coalesce(ev.passed, 0) ELSE 0 END AS evaluation_passed",
    );
    // The items, what the evaluation measured, and the open findings of the
    // auditor (test/unit/faq-audit-repository.test.ts): all the organization's.
    expect(params).toEqual([ORG, ORG, ORG, 20, 0]);
    expect(page.rows[0]!.evaluation).toEqual({ measured: 4, passed: 1 });
  });

  it("an item no question measured has zero of both", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ ...LINE, evaluation_measured: 0, evaluation_passed: 0 }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] });
    const page = await listFaqItemsPage(db, ORG, {}, { limit: 20, offset: 0 });
    expect(page.rows[0]!.evaluation).toEqual({ measured: 0, passed: 0 });
  });

  it("confidence_below keeps the items that have a confidence, and one below the percentage", async () => {
    execute.mockResolvedValueOnce({ rows: [LINE] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });

    await listFaqItemsPage(db, ORG, { confidence_below: 70 }, { limit: 20, offset: 0 });

    const condition =
      "(s.status = 'published' AND ev.measured > 0 AND ev.passed * 100 < $4 * ev.measured)";
    expect(sent(0).sql).toContain(`WHERE s.status <> 'archived' AND ${condition} ORDER BY`);
    expect(sent(0).params).toEqual([ORG, ORG, ORG, 70, 20, 0]);
    // The total counts the same set: the same join, the same condition.
    expect(sent(1).sql).toContain(EVALUATIONS);
    expect(sent(1).sql).toMatch(
      /^SELECT count\(\*\)::int AS n FROM .* WHERE s\.status <> 'archived' AND \(s\.status = 'published' AND ev\.measured > 0 AND ev\.passed \* 100 < \$3 \* ev\.measured\)$/,
    );
    expect(sent(1).params).toEqual([ORG, ORG, 70]);
  });

  it("combines with the other filters and with the order", async () => {
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });

    await listFaqItemsPage(
      db,
      ORG,
      { confidence_below: 50, source: "usage", category: "Hours", sort: "asked" },
      { limit: 10, offset: 10 },
    );

    const { sql, params } = sent(0);
    expect(sql).toContain("s.category = $4 AND s.source = $5 AND (s.status = 'published'");
    expect(sql).toMatch(
      /ORDER BY s\.asked_count DESC, s\.last_asked_at DESC NULLS LAST, s\.id LIMIT \$7 OFFSET \$8$/,
    );
    expect(params).toEqual([ORG, ORG, ORG, "Hours", "usage", 50, 10, 10]);
  });

  it("an archived item is left out even when archived items are asked for", async () => {
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });
    await listFaqItemsPage(
      db,
      ORG,
      { status: "archived", confidence_below: 100 },
      { limit: 20, offset: 0 },
    );
    // The two conditions exclude each other: an archived item has no confidence.
    expect(sent(0).sql).toContain(
      "WHERE s.status = $4 AND (s.status = 'published' AND ev.measured > 0",
    );
  });
});
