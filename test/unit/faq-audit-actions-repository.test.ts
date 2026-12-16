/**
 * Unit — the statements behind the two actions on a finding of the auditor
 * and behind the publication of a merge: what each one sends to the
 * database, as text and parameters, and what it makes of the rows that come
 * back. The database handle is a recorder; the statements run against a real
 * Postgres in test/integration/faq-audit-actions.test.ts.
 *
 *  - src/modules/faq/audit.repository.ts: a finding read whole, locked or
 *    not; whether versions are marked sensitive; a finding made `applied`
 *    only while it is open, with the version it created;
 *  - src/modules/faq/repository.ts: a version created in review, submitted
 *    as it is created, with the finding it came from and the items a merge
 *    archives; a version read with both and with those items as they stand
 *    now, in the statement that reads the versions; a return to draft and a
 *    save of the draft leave both as they are; the rows of the items a
 *    publication archives, locked in the order of their ids;
 *  - src/modules/faq/evaluation.repository.ts: the test questions that expect
 *    the answer of one item made to expect the answer of another.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  readFaqAuditFindingRow,
  readFaqVersionsSensitive,
  setFaqAuditFindingApplied,
} from "@/modules/faq/audit.repository.js";
import { moveFaqEvaluationQuestions } from "@/modules/faq/evaluation.repository.js";
import {
  insertFaqVersion,
  lastPublishedFaqVersion,
  listFaqVersions,
  lockFaqItems,
  readFaqItem,
  setFaqVersionState,
  updateFaqDraftVersion,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b3020a500000";
const ITEM = "01890a5d-ac96-774b-bcce-b3020a500001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b3020a500002";
const THIRD_ITEM = "01890a5d-ac96-774b-bcce-b3020a500003";
const VERSION = "01890a5d-ac96-774b-bcce-b3020a500011";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b3020a500012";
const FINDING = "01890a5d-ac96-774b-bcce-b3020a500021";
const RUN = "01890a5d-ac96-774b-bcce-b3020a500022";
const USER_ID = "01890a5d-ac96-774b-bcce-b3020a500031";
const QUESTION_ID = "01890a5d-ac96-774b-bcce-b3020a500041";
const OTHER_QUESTION_ID = "01890a5d-ac96-774b-bcce-b3020a500042";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";

/** In the texts of a version and of a fix: content. */
const MARKER = "MARKER-audit-action-statement-7c2d";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const FINDING_COLUMNS =
  "f.id, f.organization_id, f.origin, f.run_id, f.type, f.severity, f.state, f.explanation, f.item_ids, f.version_ids, f.fix_kind, f.fix_item_id, f.fix_archive_item_ids, f.fix_question, f.fix_answer, f.state_changed_at, f.state_changed_by_type, f.state_changed_by_id, f.applied_version_id, f.created_at";

/** An open finding with a merge, as the driver hands its row. */
const FINDING_ROW = {
  id: FINDING,
  organization_id: ORG,
  origin: "report",
  run_id: RUN,
  type: "overlap",
  severity: "medium",
  state: "open",
  explanation: `The two items answer the same question. ${MARKER}`,
  item_ids: [ITEM, OTHER_ITEM],
  version_ids: [VERSION, OTHER_VERSION],
  fix_kind: "merge",
  fix_item_id: ITEM,
  fix_archive_item_ids: [OTHER_ITEM],
  fix_question: `What are your opening hours? ${MARKER}`,
  fix_answer: `We open at nine. ${MARKER}`,
  state_changed_at: null,
  state_changed_by_type: null,
  state_changed_by_id: null,
  applied_version_id: null,
  created_at: PG_TEXT,
};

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

/** A version in review as the driver hands its row: not created from a finding. */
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
  audit_finding_id: null,
  merge_archive_item_ids: null,
  merge_archive: [],
};

const FIELDS = {
  question: `What are your opening hours? ${MARKER}`,
  questionKey: `what are your opening hours? ${MARKER.toLowerCase()}`,
  answer: `We open at nine. ${MARKER}`,
  category: "Hours",
  keywords: ["hours"],
  sensitive: false,
};

const AUTHOR = { type: "user" as const, id: USER_ID };

/** What a version is read with of the finding it came from and of the items it archives. */
const MERGE_COLUMNS =
  "v.audit_finding_id, v.merge_archive_item_ids, (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', mi.id, 'question', mh.question, 'archived', mi.archived_at IS NOT NULL, 'published_version_id', mp.id, 'pending_state', mn.state) ORDER BY mi.id), '[]'::jsonb) FROM faq_items mi LEFT JOIN faq_item_versions mp ON mp.item_id = mi.id AND mp.organization_id = mi.organization_id AND mp.state = 'published' LEFT JOIN faq_item_versions mn ON mn.item_id = mi.id AND mn.organization_id = mi.organization_id AND mn.state IN ('draft', 'in_review') JOIN LATERAL ( SELECT h.question FROM faq_item_versions h WHERE h.item_id = mi.id AND h.organization_id = mi.organization_id ORDER BY CASE WHEN h.state IN ('draft', 'in_review') THEN 0 WHEN h.state = 'published' THEN 1 ELSE 2 END, h.number DESC LIMIT 1 ) mh ON true WHERE mi.organization_id = v.organization_id AND mi.id = ANY(v.merge_archive_item_ids)) AS merge_archive";

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

// ----- A finding, read whole -----

describe("readFaqAuditFindingRow", () => {
  it("reads the organization's finding as its row stores it, with its fix, and locks nothing", async () => {
    execute.mockResolvedValueOnce({ rows: [FINDING_ROW] });

    const row = await readFaqAuditFindingRow(db, ORG, FINDING);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      `SELECT ${FINDING_COLUMNS} FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.id = $2`,
    );
    expect(params).toEqual([ORG, FINDING]);
    expect(row).toEqual({
      id: FINDING,
      organization_id: ORG,
      origin: "report",
      run_id: RUN,
      type: "overlap",
      severity: "medium",
      state: "open",
      explanation: `The two items answer the same question. ${MARKER}`,
      item_ids: [ITEM, OTHER_ITEM],
      version_ids: [VERSION, OTHER_VERSION],
      fix: {
        kind: "merge",
        item_id: ITEM,
        archive_item_ids: [OTHER_ITEM],
        question: `What are your opening hours? ${MARKER}`,
        answer: `We open at nine. ${MARKER}`,
      },
      state_changed_at: null,
      state_changed_by_type: null,
      state_changed_by_id: null,
      applied_version_id: null,
      created_at: new Date(ISO),
    });
  });

  it("with forUpdate, the finding's own row is locked in the statement that reads it", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...FINDING_ROW, state: "applied" }] });

    const row = await readFaqAuditFindingRow(db, ORG, FINDING, { forUpdate: true });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(sent().sql).toBe(
      `SELECT ${FINDING_COLUMNS} FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.id = $2 FOR UPDATE`,
    );
    expect(row?.state).toBe("applied");
  });

  it("answers null for a finding that is not the organization's, and sends nothing for an id that is no UUID", async () => {
    expect(await readFaqAuditFindingRow(db, ORG, FINDING)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readFaqAuditFindingRow(db, ORG, "abc", { forUpdate: true })).toBeNull();
    expect(await readFaqAuditFindingRow(db, "abc", FINDING)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("readFaqVersionsSensitive", () => {
  it("reads the mark of each of the organization's versions, by the version's id in lower case, and no text", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        { id: VERSION.toUpperCase(), sensitive: true },
        { id: OTHER_VERSION, sensitive: false },
      ],
    });

    const marks = await readFaqVersionsSensitive(db, ORG, [VERSION, OTHER_VERSION]);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT v.id, v.sensitive FROM faq_item_versions v WHERE v.organization_id = $1 AND v.id = ANY(ARRAY[$2, $3]::uuid[])",
    );
    expect(params).toEqual([ORG, VERSION, OTHER_VERSION]);
    expect([...marks]).toEqual([
      [VERSION, true],
      [OTHER_VERSION, false],
    ]);
  });

  it("with no version, or with ids that are no UUID, sends nothing", async () => {
    expect((await readFaqVersionsSensitive(db, ORG, [])).size).toBe(0);
    expect((await readFaqVersionsSensitive(db, ORG, ["abc"])).size).toBe(0);
    expect((await readFaqVersionsSensitive(db, "abc", [VERSION])).size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("setFaqAuditFindingApplied", () => {
  it("makes an open finding applied, by who did it and now, with the version it created", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });

    const written = await setFaqAuditFindingApplied(db, {
      organizationId: ORG,
      findingId: FINDING,
      by: AUTHOR,
      versionId: VERSION,
    });

    expect(written).toBe(true);
    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_audit_findings SET state = 'applied', state_changed_at = now(), state_changed_by_type = $1, state_changed_by_id = $2, applied_version_id = $3, updated_at = now() WHERE organization_id = $4 AND id = $5 AND state = 'open' RETURNING id",
    );
    expect(params).toEqual(["user", USER_ID, VERSION, ORG, FINDING]);
  });

  it("writes nothing on a finding that is not open any more, and says so", async () => {
    expect(
      await setFaqAuditFindingApplied(db, {
        organizationId: ORG,
        findingId: FINDING,
        by: { type: "staff", id: USER_ID },
        versionId: VERSION,
      }),
    ).toBe(false);
  });
});

// ----- The version of a fix -----

describe("insertFaqVersion", () => {
  const DRAFT =
    "INSERT INTO faq_item_versions (id, item_id, organization_id, number, state, question, question_key, answer, category, keywords, sensitive, created_by_type, created_by_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ARRAY[$10]::text[], $11, $12, $13)";

  it("a draft names neither a submission nor a finding: the statement it always was", async () => {
    await insertFaqVersion(db, {
      id: VERSION,
      organizationId: ORG,
      itemId: ITEM,
      number: 2,
      state: "draft",
      fields: FIELDS,
      createdBy: AUTHOR,
    });

    const { sql, params } = sent();
    expect(sql).toBe(DRAFT);
    expect(params).toEqual([
      VERSION,
      ITEM,
      ORG,
      2,
      "draft",
      FIELDS.question,
      FIELDS.questionKey,
      FIELDS.answer,
      "Hours",
      "hours",
      false,
      "user",
      USER_ID,
    ]);
  });

  it("a version in review is submitted as it is created, by its author; with a finding, it records it", async () => {
    await insertFaqVersion(db, {
      id: VERSION,
      organizationId: ORG,
      itemId: ITEM,
      number: 3,
      state: "in_review",
      fields: FIELDS,
      createdBy: AUTHOR,
      audit: { findingId: FINDING, mergeArchiveItemIds: null },
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_item_versions (id, item_id, organization_id, number, state, question, question_key, answer, category, keywords, sensitive, created_by_type, created_by_id, submitted_at, submitted_by_type, submitted_by_id, audit_finding_id, merge_archive_item_ids) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ARRAY[$10]::text[], $11, $12, $13, now(), $14, $15, $16, NULL)",
    );
    expect(params.slice(4, 5)).toEqual(["in_review"]);
    // The author, twice: who created it, and who submitted it.
    expect(params.slice(11)).toEqual(["user", USER_ID, "user", USER_ID, FINDING]);
  });

  it("the version of a merge records the items it archives when it is published", async () => {
    await insertFaqVersion(db, {
      id: VERSION,
      organizationId: ORG,
      itemId: ITEM,
      number: 3,
      state: "in_review",
      fields: FIELDS,
      createdBy: AUTHOR,
      audit: { findingId: FINDING, mergeArchiveItemIds: [OTHER_ITEM, THIRD_ITEM] },
    });

    const { sql, params } = sent();
    expect(sql).toMatch(
      /audit_finding_id, merge_archive_item_ids\) VALUES \(.*now\(\), \$14, \$15, \$16, ARRAY\[\$17, \$18\]::uuid\[\]\)$/,
    );
    expect(params.slice(15)).toEqual([FINDING, OTHER_ITEM, THIRD_ITEM]);
  });

  it("a list with no item is written as none: the column never holds an empty list", async () => {
    await insertFaqVersion(db, {
      id: VERSION,
      organizationId: ORG,
      itemId: ITEM,
      number: 3,
      state: "in_review",
      fields: FIELDS,
      createdBy: AUTHOR,
      audit: { findingId: FINDING, mergeArchiveItemIds: [] },
    });
    expect(sent().sql).toMatch(/\$16, NULL\)$/);
  });
});

describe("a version is read with the finding it came from and the items it archives", () => {
  it("readFaqItem reads both in the one statement that reads the versions, with a join over the items", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });

    await readFaqItem(db, ORG, ITEM);

    // The item, then its versions: never one more query per version, nor per item to archive.
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(1);
    expect(sql).toContain(`er.worsened_count AS evaluation_worsened_count, ${MERGE_COLUMNS} FROM `);
    expect(params).toEqual([ORG, ITEM, ORG, ITEM]);
    // The items are read, never locked.
    expect(sql).not.toContain("FOR UPDATE");
  });

  it("listFaqVersions reads them the same way, in its one statement", async () => {
    await listFaqVersions(db, ORG, ITEM);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(sent().sql).toContain(`${MERGE_COLUMNS} FROM faq_item_versions v `);
    expect(sent().params).toEqual([ORG, ITEM]);
  });

  it("a version that is not of a finding has neither, and archives nothing", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ITEM_ROW] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });

    expect((await readFaqItem(db, ORG, ITEM))!.pending).toMatchObject({
      audit_finding_id: null,
      merge_archive_item_ids: null,
      merge_archive: [],
    });
  });

  it("the version of a merge has its finding, the items it records, and each as it stands now", async () => {
    const merged = {
      ...VERSION_ROW,
      audit_finding_id: FINDING,
      merge_archive_item_ids: [THIRD_ITEM, OTHER_ITEM],
      // As the statement orders them: by the item's id.
      merge_archive: [
        {
          item_id: OTHER_ITEM,
          question: `When do you open? ${MARKER}`,
          archived: false,
          published_version_id: OTHER_VERSION,
          pending_state: null,
        },
        {
          item_id: THIRD_ITEM,
          question: `Are you open in the morning? ${MARKER}`,
          archived: true,
          published_version_id: null,
          pending_state: null,
        },
      ],
    };
    execute.mockResolvedValueOnce({ rows: [ITEM_ROW] }).mockResolvedValueOnce({ rows: [merged] });

    const view = await readFaqItem(db, ORG, ITEM);

    expect(view!.pending).toMatchObject({
      audit_finding_id: FINDING,
      merge_archive_item_ids: [THIRD_ITEM, OTHER_ITEM],
      merge_archive: merged.merge_archive,
    });
  });

  it("the items come as the driver hands a json value, or as its text; an item in review says so", async () => {
    const asText = JSON.stringify([
      {
        item_id: OTHER_ITEM,
        question: "When do you open?",
        archived: false,
        published_version_id: null,
        pending_state: "in_review",
      },
    ]);
    execute.mockResolvedValueOnce({
      rows: [{ ...VERSION_ROW, merge_archive_item_ids: [OTHER_ITEM], merge_archive: asText }],
    });

    const [version] = await listFaqVersions(db, ORG, ITEM);

    expect(version!.merge_archive).toEqual([
      {
        item_id: OTHER_ITEM,
        question: "When do you open?",
        archived: false,
        published_version_id: null,
        pending_state: "in_review",
      },
    ]);
  });

  it("a row read without them (a statement that shows none) reads as a version that archives nothing", async () => {
    const {
      audit_finding_id: _finding,
      merge_archive_item_ids: _ids,
      merge_archive: _items,
      ...bare
    } = VERSION_ROW;
    execute.mockResolvedValueOnce({ rows: [bare] });

    const [version] = await listFaqVersions(db, ORG, ITEM);

    expect(version).toMatchObject({
      audit_finding_id: null,
      merge_archive_item_ids: null,
      merge_archive: [],
    });
  });

  it("a value that is no list of items is a server fault", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...VERSION_ROW, merge_archive: { item_id: ITEM } }] });
    await expect(listFaqVersions(db, ORG, ITEM)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("the last version ever published is read with the version's own columns: an unarchiving copies no annotation", async () => {
    await lastPublishedFaqVersion(db, ORG, ITEM);
    expect(sent().sql).not.toContain("audit_finding_id");
    expect(sent().sql).not.toContain("merge_archive");
  });
});

describe("what a version records of its finding stays with it", () => {
  it("a return to draft clears the submission and the evaluation, and leaves the finding and the items to archive", async () => {
    await setFaqVersionState(db, ORG, VERSION, "draft", AUTHOR);

    const { sql } = sent();
    expect(sql).toContain("submitted_at = NULL");
    expect(sql).not.toContain("audit_finding_id");
    expect(sql).not.toContain("merge_archive_item_ids");
  });

  it("no other state touches them either: a discarded version keeps what it was, and archives nothing", async () => {
    for (const to of ["in_review", "published", "superseded", "discarded"] as const) {
      execute.mockReset();
      execute.mockResolvedValue({ rows: [] });
      await setFaqVersionState(db, ORG, VERSION, to, AUTHOR);
      expect(sent().sql, to).not.toContain("audit_finding_id");
      expect(sent().sql, to).not.toContain("merge_archive_item_ids");
    }
  });

  it("a save of the draft changes its text and keeps them", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: VERSION }] });

    expect(await updateFaqDraftVersion(db, ORG, VERSION, FIELDS)).toBe(true);

    const { sql } = sent();
    expect(sql).toMatch(/^UPDATE faq_item_versions SET question = \$1, /);
    expect(sql).not.toContain("audit_finding_id");
    expect(sql).not.toContain("merge_archive_item_ids");
  });
});

// ----- The items a publication archives -----

describe("lockFaqItems", () => {
  it("locks the organization's items among these, in the order of their ids, and reads nothing of them", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: OTHER_ITEM }, { id: THIRD_ITEM }] });

    const locked = await lockFaqItems(db, ORG, [THIRD_ITEM, ITEM, OTHER_ITEM]);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT i.id FROM faq_items i WHERE i.organization_id = $1 AND i.id = ANY(ARRAY[$2, $3, $4]::uuid[]) ORDER BY i.id FOR UPDATE OF i",
    );
    expect(params).toEqual([ORG, THIRD_ITEM, ITEM, OTHER_ITEM]);
    // An id that names no item of the organization has no row: it is not among them.
    expect(locked).toEqual([OTHER_ITEM, THIRD_ITEM]);
  });

  it("with no item, or with ids that are no UUID, sends nothing", async () => {
    expect(await lockFaqItems(db, ORG, [])).toEqual([]);
    expect(await lockFaqItems(db, ORG, ["abc"])).toEqual([]);
    expect(await lockFaqItems(db, "abc", [ITEM])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

// ----- The test questions go along -----

describe("moveFaqEvaluationQuestions", () => {
  const MOVE =
    "UPDATE faq_evaluation_questions SET item_id = $1, last_run_id = NULL, last_passed = NULL, last_outcome = NULL, last_evaluated_at = NULL, updated_at = now() WHERE organization_id = $2 AND expectation = 'item' AND item_id = $3 RETURNING id";

  it("makes the questions that expect the answer of one item expect the answer of the other, and clears their last result", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: QUESTION_ID }, { id: OTHER_QUESTION_ID }] })
      .mockResolvedValueOnce({ rows: [{ run_id: RUN }] });

    const moved = await moveFaqEvaluationQuestions(db, {
      organizationId: ORG,
      fromItemId: OTHER_ITEM,
      toItemId: ITEM,
    });

    expect(moved).toBe(2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toBe(MOVE);
    expect(sent(0).params).toEqual([ITEM, ORG, OTHER_ITEM]);
    // In use or not: a question turned off moves too.
    expect(sent(0).sql).not.toContain("active");
    // They leave the rounds still on the queue: what such a round measures is another question's.
    expect(sent(1).sql).toBe(
      "DELETE FROM faq_evaluation_results r USING faq_ai_requests a WHERE r.organization_id = $1 AND r.question_id = ANY(ARRAY[$2, $3]::uuid[]) AND a.id = r.run_id AND a.organization_id = r.organization_id AND a.state = 'queued'",
    );
    expect(sent(1).params).toEqual([ORG, QUESTION_ID, OTHER_QUESTION_ID]);
  });

  it("only a question held against the item's answer moves: one held against a text of its own keeps its item", async () => {
    await moveFaqEvaluationQuestions(db, {
      organizationId: ORG,
      fromItemId: OTHER_ITEM,
      toItemId: ITEM,
    });
    expect(sent(0).sql).toContain("expectation = 'item'");
  });

  it("with no such question there is nothing to take out of a round", async () => {
    expect(
      await moveFaqEvaluationQuestions(db, {
        organizationId: ORG,
        fromItemId: OTHER_ITEM,
        toItemId: ITEM,
      }),
    ).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for an id that is no UUID", async () => {
    for (const v of [
      { organizationId: "abc", fromItemId: OTHER_ITEM, toItemId: ITEM },
      { organizationId: ORG, fromItemId: "abc", toItemId: ITEM },
      { organizationId: ORG, fromItemId: OTHER_ITEM, toItemId: "abc" },
    ]) {
      expect(await moveFaqEvaluationQuestions(db, v)).toBe(0);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});
