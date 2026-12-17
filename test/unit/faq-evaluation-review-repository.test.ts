/**
 * Unit — the statements of the evaluation of a change sent to review
 * (src/modules/faq/repository.ts and src/modules/faq/evaluation.repository.ts):
 * what each one sends to the database, as text and parameters, and what it
 * makes of the rows that come back. The database handle is a recorder; the
 * statements run against a real Postgres in
 * test/integration/faq-evaluation-review.test.ts.
 *
 * What matters here:
 *  - an item's versions are read with the round that evaluated each, in the
 *    statement that reads them: never one more query per version;
 *  - what a version records of its evaluation is not a write of content: not
 *    its text, not its `updated_at`, not the item;
 *  - a version returned to draft loses what it recorded, in the statement
 *    that returns it;
 *  - the changes of a review round are read after their items are locked, in
 *    the order of the ids;
 *  - the limit of the review rounds counts them whatever made them run;
 *  - a promotion writes the last results of the questions without their
 *    `updated_at`, and leaves out a question changed after the round ended;
 *  - the questions that got worse are read in the questions' own order.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  countFaqEvaluationRunsInWindow,
  keepFaqEvaluationLastResults,
  listFaqEvaluationWorsenedQuestions,
  readFaqEvaluationState,
} from "@/modules/faq/evaluation.repository.js";
import {
  lastPublishedFaqVersion,
  listFaqVersions,
  lockFaqReviewChanges,
  publishedFaqVersionsOf,
  readFaqItem,
  setFaqVersionEvaluation,
  setFaqVersionState,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f2000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f2001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099f2002";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f2003";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b302099f2004";
const RUN = "01890a5d-ac96-774b-bcce-b302099f2005";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099f2006";
const OTHER_QUESTION = "01890a5d-ac96-774b-bcce-b302099f2007";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f2008";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";

/** In the text of a version and of a question: content. */
const MARKER = "MARKER-review-statement-3c7a";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const ITEM_ROW = {
  id: ITEM,
  organization_id: ORG,
  source: "form",
  revision: 4,
  created_by_type: "user",
  created_at: PG_TEXT,
  updated_at: PG_TEXT,
  index_state: "not_indexed",
  index_attempts: 0,
  asked_count: 0,
  evaluation_measured: 0,
  evaluation_passed: 0,
};

/** A version in review as the driver hands its row, with no round and no reason. */
const VERSION_ROW = {
  id: VERSION,
  item_id: ITEM,
  organization_id: ORG,
  number: 2,
  state: "in_review",
  question: `What are your opening hours? ${MARKER}`,
  question_key: `what are your opening hours? ${MARKER.toLowerCase()}`,
  answer: `We open at nine. ${MARKER}`,
  category: null,
  keywords: ["hours"],
  sensitive: false,
  created_by_type: "user",
  created_by_id: USER_ID,
  created_at: PG_TEXT,
  updated_at: PG_TEXT,
  submitted_at: PG_TEXT,
  submitted_by_type: "user",
  submitted_by_id: USER_ID,
  published_at: null,
  published_by_type: null,
  published_by_id: null,
  validation_state: null,
  validation_json: null,
  validated_at: null,
  validation_request_id: null,
  evaluation_skip: null,
  evaluation_run_id: null,
  evaluation_state: null,
  evaluation_error_code: null,
  evaluation_version_id: null,
  evaluation_content_version: null,
  evaluation_evaluated_count: null,
  evaluation_passed_before: null,
  evaluation_measured_before: null,
  evaluation_passed_after: null,
  evaluation_measured_after: null,
  evaluation_worsened_count: null,
};

/** The same version with a round that was done. */
const EVALUATED_ROW = {
  ...VERSION_ROW,
  evaluation_run_id: RUN,
  evaluation_state: "done",
  evaluation_version_id: VERSION,
  evaluation_content_version: 4,
  evaluation_evaluated_count: 3,
  evaluation_passed_before: 2,
  evaluation_measured_before: 3,
  evaluation_passed_after: 1,
  evaluation_measured_after: 3,
  evaluation_worsened_count: 1,
};

const VERSION_COLUMNS =
  "v.id, v.item_id, v.organization_id, v.number, v.state, v.question, v.question_key, v.answer, v.category, v.keywords, v.sensitive, v.created_by_type, v.created_by_id, v.created_at, v.updated_at, v.submitted_at, v.submitted_by_type, v.submitted_by_id, v.published_at, v.published_by_type, v.published_by_id, v.validation_state, v.validation_json, v.validated_at, v.validation_request_id";

const EVALUATION_COLUMNS =
  "v.evaluation_skip, er.id AS evaluation_run_id, ea.state AS evaluation_state, ea.error_code AS evaluation_error_code, ea.version_id AS evaluation_version_id, er.content_version AS evaluation_content_version, er.evaluated_count AS evaluation_evaluated_count, er.passed_before AS evaluation_passed_before, er.measured_before AS evaluation_measured_before, er.passed_after AS evaluation_passed_after, er.measured_after AS evaluation_measured_after, er.worsened_count AS evaluation_worsened_count";

/**
 * What a version is read with besides its evaluation: the finding of the
 * auditor it was created from, the items its publication archives, and those
 * items as they stand now (test/unit/faq-audit-actions-repository.test.ts).
 */
const MERGE_COLUMNS =
  "v.audit_finding_id, v.merge_archive_item_ids, (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', mi.id, 'question', mh.question, 'archived', mi.archived_at IS NOT NULL, 'published_version_id', mp.id, 'pending_state', mn.state) ORDER BY mi.id), '[]'::jsonb) FROM faq_items mi LEFT JOIN faq_item_versions mp ON mp.item_id = mi.id AND mp.organization_id = mi.organization_id AND mp.state = 'published' LEFT JOIN faq_item_versions mn ON mn.item_id = mi.id AND mn.organization_id = mi.organization_id AND mn.state IN ('draft', 'in_review') JOIN LATERAL ( SELECT h.question FROM faq_item_versions h WHERE h.item_id = mi.id AND h.organization_id = mi.organization_id ORDER BY CASE WHEN h.state IN ('draft', 'in_review') THEN 0 WHEN h.state = 'published' THEN 1 ELSE 2 END, h.number DESC LIMIT 1 ) mh ON true WHERE mi.organization_id = v.organization_id AND mi.id = ANY(v.merge_archive_item_ids)) AS merge_archive";

const VERSIONS_FROM =
  "FROM faq_item_versions v LEFT JOIN faq_evaluation_runs er ON er.id = v.evaluation_run_id AND er.organization_id = v.organization_id LEFT JOIN faq_ai_requests ea ON ea.id = er.id AND ea.organization_id = er.organization_id";

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

// ----- A version is read with its evaluation -----

describe("readFaqItem, the evaluation of each version", () => {
  it("reads the versions with the round of each and its request, in the one statement that reads them", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [EVALUATED_ROW] });

    const view = await readFaqItem(db, ORG, ITEM);

    // The item, then its versions: never one more query per version.
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(1);
    expect(sql).toBe(
      `SELECT ${VERSION_COLUMNS}, ${EVALUATION_COLUMNS}, ${MERGE_COLUMNS} ${VERSIONS_FROM} WHERE v.organization_id = $1 AND v.item_id = $2 AND (v.state IN ('published', 'draft', 'in_review') OR v.number = (SELECT max(number) FROM faq_item_versions WHERE organization_id = $3 AND item_id = $4))`,
    );
    expect(params).toEqual([ORG, ITEM, ORG, ITEM]);
    expect(view!.pending).toMatchObject({
      id: VERSION,
      state: "in_review",
      evaluation_skip: null,
      evaluation_run: {
        id: RUN,
        state: "done",
        error_code: null,
        version_id: VERSION,
        content_version: 4,
        evaluated_count: 3,
        passed_before: 2,
        measured_before: 3,
        passed_after: 1,
        measured_after: 3,
        worsened_count: 1,
      },
    });
  });

  it("a version with no round has none, and says why when it records a reason", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [{ ...VERSION_ROW, evaluation_skip: "limit" }] });
    expect((await readFaqItem(db, ORG, ITEM))!.pending).toMatchObject({
      evaluation_skip: "limit",
      evaluation_run: null,
    });

    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });
    expect((await readFaqItem(db, ORG, ITEM))!.pending).toMatchObject({
      evaluation_skip: null,
      evaluation_run: null,
    });
  });

  it("a round on its way, and one that failed, are read with no totals", async () => {
    execute.mockResolvedValueOnce({ rows: [ITEM_ROW] }).mockResolvedValueOnce({
      rows: [
        {
          ...VERSION_ROW,
          evaluation_run_id: RUN,
          evaluation_state: "queued",
          evaluation_content_version: "0",
        },
      ],
    });
    expect((await readFaqItem(db, ORG, ITEM))!.pending!.evaluation_run).toEqual({
      id: RUN,
      state: "queued",
      error_code: null,
      // A round of several changes: its request is about no version.
      version_id: null,
      content_version: 0,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });

    execute.mockResolvedValueOnce({ rows: [ITEM_ROW] }).mockResolvedValueOnce({
      rows: [
        {
          ...VERSION_ROW,
          evaluation_run_id: RUN,
          evaluation_state: "failed",
          evaluation_error_code: "not_queued",
          evaluation_version_id: VERSION,
          evaluation_content_version: 2,
        },
      ],
    });
    expect((await readFaqItem(db, ORG, ITEM))!.pending!.evaluation_run).toMatchObject({
      state: "failed",
      error_code: "not_queued",
      version_id: VERSION,
      worsened_count: null,
    });
  });

  it("the lock of an item read for a write is still the item's own row", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });
    await readFaqItem(db, ORG, ITEM, { forUpdate: true });
    expect(sent(0).sql).toMatch(/ FOR UPDATE$/);
    // The versions, their rounds and the requests of those are read, not locked.
    expect(sent(1).sql).not.toContain("FOR UPDATE");
  });
});

describe("listFaqVersions, the evaluation of each version", () => {
  it("lists the versions with the round of each, in one statement", async () => {
    execute.mockResolvedValueOnce({
      rows: [EVALUATED_ROW, { ...VERSION_ROW, id: OTHER_VERSION, number: 1, state: "published" }],
    });

    const versions = await listFaqVersions(db, ORG, ITEM);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      `SELECT ${VERSION_COLUMNS}, ${EVALUATION_COLUMNS}, ${MERGE_COLUMNS} ${VERSIONS_FROM} WHERE v.organization_id = $1 AND v.item_id = $2 AND v.state IN ('published', 'superseded', 'draft', 'in_review') ORDER BY v.number DESC`,
    );
    expect(params).toEqual([ORG, ITEM]);
    expect(versions.map((version) => version.evaluation_run?.id ?? null)).toEqual([RUN, null]);
    expect(versions[0]!.evaluation_run).toMatchObject({ state: "done", worsened_count: 1 });
  });
});

describe("the reads that show no evaluation", () => {
  it("the last version ever published and the published versions of the sweep read the version's own columns", async () => {
    await lastPublishedFaqVersion(db, ORG, ITEM);
    await publishedFaqVersionsOf(db, [ITEM]);
    for (const call of [0, 1]) {
      expect(sent(call).sql).not.toContain("faq_evaluation_runs");
      expect(sent(call).sql).not.toContain("evaluation_");
    }
  });
});

// ----- What a version records of its evaluation -----

describe("setFaqVersionEvaluation", () => {
  it("records the round on the versions it evaluates, and clears the reason, in one statement", async () => {
    execute.mockResolvedValue({ rows: [{ id: VERSION }, { id: OTHER_VERSION }] });

    expect(
      await setFaqVersionEvaluation(db, {
        organizationId: ORG,
        versionIds: [VERSION, OTHER_VERSION],
        runId: RUN,
        skip: null,
      }),
    ).toBe(2);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_item_versions SET evaluation_run_id = $1, evaluation_skip = $2 WHERE organization_id = $3 AND id = ANY(ARRAY[$4, $5]::uuid[]) AND state = 'in_review' RETURNING id",
    );
    expect(params).toEqual([RUN, null, ORG, VERSION, OTHER_VERSION]);
  });

  it("records why no round was made, and no round", async () => {
    for (const skip of ["limit", "ai_disabled"] as const) {
      execute.mockReset();
      execute.mockResolvedValue({ rows: [{ id: VERSION }] });
      expect(
        await setFaqVersionEvaluation(db, {
          organizationId: ORG,
          versionIds: [VERSION],
          runId: null,
          skip,
        }),
      ).toBe(1);
      expect(sent().params).toEqual([null, skip, ORG, VERSION]);
    }
  });

  it("is not a write of content: not the version's text or time of change, not the item", async () => {
    await setFaqVersionEvaluation(db, {
      organizationId: ORG,
      versionIds: [VERSION],
      runId: RUN,
      skip: null,
    });
    const { sql } = sent();
    expect(sql).not.toContain("updated_at");
    expect(sql).not.toContain("faq_items");
    expect(sql).not.toContain("revision");
    for (const column of ["question", "answer", "keywords", "category", "sensitive"]) {
      expect(sql, column).not.toContain(column);
    }
  });

  it("only a version still in review is written: one returned to draft meanwhile keeps nothing", async () => {
    await setFaqVersionEvaluation(db, {
      organizationId: ORG,
      versionIds: [VERSION],
      runId: null,
      skip: "limit",
    });
    expect(sent().sql).toContain("AND state = 'in_review'");
  });

  it("sends nothing for no version, and for an id that is no UUID", async () => {
    expect(
      await setFaqVersionEvaluation(db, {
        organizationId: ORG,
        versionIds: [],
        runId: RUN,
        skip: null,
      }),
    ).toBe(0);
    expect(
      await setFaqVersionEvaluation(db, {
        organizationId: ORG,
        versionIds: ["abc"],
        runId: null,
        skip: "ai_disabled",
      }),
    ).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("a round and a reason together are a server fault: a version has one of the two", async () => {
    await expect(
      setFaqVersionEvaluation(db, {
        organizationId: ORG,
        versionIds: [VERSION],
        runId: RUN,
        skip: "limit",
      }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("setFaqVersionState, back to draft", () => {
  const author = { type: "user" as const, id: USER_ID };

  it("clears the submission and what the version recorded of its evaluation, in the one statement", async () => {
    await setFaqVersionState(db, ORG, VERSION, "draft", author);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_item_versions SET state = $1, updated_at = now(), submitted_at = NULL, submitted_by_type = NULL, submitted_by_id = NULL, evaluation_run_id = NULL, evaluation_skip = NULL WHERE organization_id = $2 AND id = $3",
    );
    expect(params).toEqual(["draft", ORG, VERSION]);
  });

  it("no other state touches what the version recorded: a published version keeps its round", async () => {
    for (const to of ["in_review", "published", "superseded", "discarded"] as const) {
      execute.mockReset();
      execute.mockResolvedValue({ rows: [] });
      await setFaqVersionState(db, ORG, VERSION, to, author);
      expect(sent().sql, to).not.toContain("evaluation_");
    }
  });
});

// ----- The changes of a review round -----

describe("lockFaqReviewChanges", () => {
  it("locks the items of the versions in the order of their ids, then reads the versions still in review", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: ITEM }, { id: OTHER_ITEM }] })
      .mockResolvedValueOnce({
        rows: [
          {
            version_id: OTHER_VERSION,
            item_id: OTHER_ITEM,
            question: `Do you take cards? ${MARKER}`,
            answer: `Yes, every card. ${MARKER}`,
            keywords: [],
            category: "Payments",
            sensitive: true,
          },
          {
            version_id: VERSION,
            item_id: ITEM,
            question: `What are your opening hours? ${MARKER}`,
            answer: `We open at nine. ${MARKER}`,
            keywords: ["hours", "open"],
            category: null,
            sensitive: false,
          },
        ],
      });

    const changes = await lockFaqReviewChanges(db, ORG, [VERSION, OTHER_VERSION]);

    expect(execute).toHaveBeenCalledTimes(2);
    const lock = sent(0);
    expect(lock.sql).toBe(
      "SELECT i.id FROM faq_items i WHERE i.organization_id = $1 AND i.id IN (SELECT v.item_id FROM faq_item_versions v WHERE v.organization_id = $2 AND v.id = ANY(ARRAY[$3, $4]::uuid[])) ORDER BY i.id FOR UPDATE OF i",
    );
    expect(lock.params).toEqual([ORG, ORG, VERSION, OTHER_VERSION]);
    // Read once the locks are held: what a save or a return to draft wrote meanwhile is seen.
    const read = sent(1);
    expect(read.sql).toBe(
      "SELECT v.id AS version_id, v.item_id, v.question, v.answer, v.keywords, v.category, v.sensitive FROM faq_item_versions v JOIN faq_items i ON i.id = v.item_id AND i.organization_id = v.organization_id WHERE v.organization_id = $1 AND v.id = ANY(ARRAY[$2, $3]::uuid[]) AND v.state = 'in_review' AND v.answer IS NOT NULL AND i.archived_at IS NULL",
    );
    expect(read.params).toEqual([ORG, VERSION, OTHER_VERSION]);
    expect(read.sql).not.toContain("FOR UPDATE");

    // In the order the versions were asked for, whatever the order the rows came in.
    expect(changes).toEqual([
      {
        item_id: ITEM,
        version_id: VERSION,
        question: `What are your opening hours? ${MARKER}`,
        answer: `We open at nine. ${MARKER}`,
        keywords: ["hours", "open"],
        category: null,
        sensitive: false,
      },
      {
        item_id: OTHER_ITEM,
        version_id: OTHER_VERSION,
        question: `Do you take cards? ${MARKER}`,
        answer: `Yes, every card. ${MARKER}`,
        keywords: [],
        category: "Payments",
        sensitive: true,
      },
    ]);
  });

  it("a version that is no longer in review, has no answer or is of an archived item is not read", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: ITEM }] }).mockResolvedValueOnce({ rows: [] });
    expect(await lockFaqReviewChanges(db, ORG, [VERSION])).toEqual([]);
  });

  it("asks nothing for no version, and for ids that are no UUID", async () => {
    expect(await lockFaqReviewChanges(db, ORG, [])).toEqual([]);
    expect(await lockFaqReviewChanges(db, ORG, ["abc"])).toEqual([]);
    expect(await lockFaqReviewChanges(db, "abc", [VERSION])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

// ----- The limit of the review rounds -----

describe("countFaqEvaluationRunsInWindow, the review rounds", () => {
  it("without a trigger, counts the rounds of the mode whatever made them run", async () => {
    execute.mockResolvedValue({ rows: [{ n: 100, oldest: PG_TEXT, now: PG_TEXT }] });

    const counted = await countFaqEvaluationRunsInWindow(db, ORG, {
      mode: "review",
      windowSeconds: 86_400,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT count(*)::int AS n, min(created_at) AS oldest, now() AS now FROM faq_evaluation_runs WHERE organization_id = $1 AND mode = $2 AND created_at > now() - make_interval(secs => $3)",
    );
    expect(params).toEqual([ORG, "review", 86_400]);
    // Whatever became of them: nothing is said of their requests.
    expect(sql).not.toContain("faq_ai_requests");
    expect(counted).toEqual({ count: 100, oldest: new Date(ISO), now: new Date(ISO) });
  });
});

// ----- A publication promotes the results of its round -----

describe("readFaqEvaluationState", () => {
  it("reads the content version and what the last results are of", async () => {
    execute.mockResolvedValueOnce({
      rows: [{ content_version: 6, results_content_version: 5, results_run_id: RUN }],
    });

    expect(await readFaqEvaluationState(db, ORG)).toEqual({
      content_version: 6,
      results_content_version: 5,
      results_run_id: RUN,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT content_version, results_content_version, results_run_id FROM faq_evaluation_state WHERE organization_id = $1",
    );
    expect(params).toEqual([ORG]);
  });

  it("an organization with no row is at content version 0, with no results", async () => {
    expect(await readFaqEvaluationState(db, ORG)).toEqual({
      content_version: 0,
      results_content_version: null,
      results_run_id: null,
    });
  });
});

describe("keepFaqEvaluationLastResults, promoting a round that ended", () => {
  it("leaves out a question changed after the round's request finished, in the one statement", async () => {
    execute.mockResolvedValue({ rows: [{ id: QUESTION }] });

    expect(await keepFaqEvaluationLastResults(db, ORG, RUN, { unchangedSinceFinished: true })).toBe(
      1,
    );

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_evaluation_questions q SET last_run_id = r.run_id, last_passed = r.passed, last_outcome = r.outcome, last_evaluated_at = now() FROM faq_evaluation_results r JOIN faq_ai_requests a ON a.id = r.run_id AND a.organization_id = r.organization_id WHERE r.organization_id = $1 AND r.run_id = $2 AND r.evaluated AND r.passed IS NOT NULL AND q.id = r.question_id AND q.organization_id = r.organization_id AND q.updated_at <= a.finished_at RETURNING q.id",
    );
    expect(params).toEqual([ORG, RUN]);
  });

  it("is not a change to the question: its updated_at is compared, never written", async () => {
    await keepFaqEvaluationLastResults(db, ORG, RUN, { unchangedSinceFinished: true });
    const { sql } = sent();
    expect(sql.slice(0, sql.indexOf(" FROM "))).not.toContain("updated_at");
  });
});

describe("listFaqEvaluationWorsenedQuestions", () => {
  it("reads the questions that passed before the round and fail in it, in the questions' own order", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        { id: QUESTION, text: `Are you open on Sundays? ${MARKER}` },
        { id: OTHER_QUESTION, text: `Do you take cards? ${MARKER}` },
      ],
    });

    const worsened = await listFaqEvaluationWorsenedQuestions(db, ORG, RUN, 50);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT q.id, q.text FROM faq_evaluation_results r JOIN faq_evaluation_questions q ON q.id = r.question_id AND q.organization_id = r.organization_id WHERE r.organization_id = $1 AND r.run_id = $2 AND r.evaluated AND r.passed_before AND r.passed IS FALSE ORDER BY q.created_at, q.id LIMIT $3",
    );
    expect(params).toEqual([ORG, RUN, 50]);
    expect(worsened).toEqual([
      { id: QUESTION, text: `Are you open on Sundays? ${MARKER}` },
      { id: OTHER_QUESTION, text: `Do you take cards? ${MARKER}` },
    ]);
  });

  it("names no round for an id that is no UUID", async () => {
    expect(await listFaqEvaluationWorsenedQuestions(db, ORG, "abc", 50)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});
