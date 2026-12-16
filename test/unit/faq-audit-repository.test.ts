/**
 * Unit — the statements of the auditor of an organization's FAQ
 * (src/modules/faq/audit.repository.ts) and what the reads of the items say
 * of its findings (src/modules/faq/repository.ts): what each one sends to the
 * database, as text and parameters, and what it makes of the rows that come
 * back. The database handle is a recorder; the statements run against a real
 * Postgres in test/integration/faq-audit-runs.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization;
 *  - a report reads the published items with no text, and the items in
 *    review with theirs, the ones submitted last first;
 *  - the items a result names are locked in the order of their ids before
 *    anything of them is read;
 *  - the findings of a result are inserted in one statement, which leaves a
 *    finding the organization already has open as it is;
 *  - what makes findings outdated is one statement over the index of
 *    `item_ids`, which locks its rows in the order of their ids;
 *  - a finding is ignored only while it is open;
 *  - the findings are listed the most severe first, with their items read in
 *    one statement for the whole page;
 *  - an item and a line of the list count their open findings in the
 *    statement that reads them, and the summary leaves out of `validated`
 *    the items in an open contradiction.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  faqAuditRunExists,
  insertFaqAuditFindings,
  insertFaqAuditRun,
  keepFaqAuditCounts,
  listFaqAuditFindingsPage,
  listFaqAuditInReview,
  listFaqAuditKnownFindings,
  listFaqAuditPublished,
  listFaqAuditRunsPage,
  lockFaqAuditFinding,
  lockFaqAuditItems,
  outdateFaqAuditFindings,
  readFaqAuditFinding,
  setFaqAuditFindingIgnored,
  setFaqAuditRunCounts,
  summarizeFaqAudit,
  type FaqAuditRunCounts,
} from "@/modules/faq/audit.repository.js";
import {
  listFaqItemsPage,
  readFaqItem,
  summarizeFaq,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b3020a300000";
const ITEM = "01890a5d-ac96-774b-bcce-b3020a300001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b3020a300002";
const VERSION = "01890a5d-ac96-774b-bcce-b3020a300003";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b3020a300004";
const RUN = "01890a5d-ac96-774b-bcce-b3020a300005";
const FINDING = "01890a5d-ac96-774b-bcce-b3020a300006";
const OTHER_FINDING = "01890a5d-ac96-774b-bcce-b3020a300007";
const USER_ID = "01890a5d-ac96-774b-bcce-b3020a300008";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";
/** The deadline of a request, as the driver hands it and as it is shown. */
const DEADLINE_PG_TEXT = "2026-03-01 13:30:45.123+00";
const DEADLINE_ISO = "2026-03-01T13:30:45.123Z";

/** In the explanation and in the fix of a finding: content. */
const MARKER = "MARKER-audit-statement-1f6a";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const REPORT_COLUMNS =
  'id, organization_id, published_count, in_review_count, in_review_left_out, audited, skipped, "groups", groups_left_out, findings_left_out, findings_new, findings_known, findings_stale, created_at';

/** A report as the driver hands its row, before its result. */
const REPORT_ROW = {
  id: RUN,
  organization_id: ORG,
  published_count: 3,
  in_review_count: 1,
  in_review_left_out: 0,
  audited: null,
  skipped: null,
  groups: null,
  groups_left_out: null,
  findings_left_out: null,
  findings_new: null,
  findings_known: null,
  findings_stale: null,
  created_at: PG_TEXT,
};

/** The same report with what its request says of it, once done. */
const RUN_ROW = {
  ...REPORT_ROW,
  audited: 4,
  skipped: 0,
  groups: 2,
  groups_left_out: 0,
  findings_left_out: 0,
  findings_new: 1,
  findings_known: 1,
  findings_stale: 0,
  state: "done",
  error_code: null,
  requested_by_type: "user",
  requested_by_id: USER_ID,
  deadline_at: DEADLINE_PG_TEXT,
  finished_at: PG_TEXT,
};

const RUNS_OF =
  'SELECT r.id, r.organization_id, r.published_count, r.in_review_count, r.in_review_left_out, r.audited, r.skipped, r."groups", r.groups_left_out, r.findings_left_out, r.findings_new, r.findings_known, r.findings_stale, r.created_at, a.state, a.error_code, a.requested_by_type, a.requested_by_id, a.deadline_at, a.finished_at FROM faq_audit_runs r JOIN faq_ai_requests a ON a.id = r.id AND a.organization_id = r.organization_id WHERE r.organization_id = $1';

const FINDING_COLUMNS =
  "f.id, f.organization_id, f.origin, f.run_id, f.type, f.severity, f.state, f.explanation, f.item_ids, f.version_ids, f.fix_kind, f.fix_item_id, f.fix_archive_item_ids, f.fix_question, f.fix_answer, f.state_changed_at, f.state_changed_by_type, f.state_changed_by_id, f.applied_version_id, f.created_at";

/** A finding with a merge, as the driver hands its row. */
const FINDING_ROW = {
  id: FINDING,
  organization_id: ORG,
  origin: "report",
  run_id: RUN,
  type: "overlap",
  severity: "medium",
  state: "ignored",
  explanation: `The two items answer the same question. ${MARKER}`,
  item_ids: [ITEM, OTHER_ITEM],
  version_ids: [VERSION, OTHER_VERSION],
  fix_kind: "merge",
  fix_item_id: ITEM,
  fix_archive_item_ids: [OTHER_ITEM],
  fix_question: `What are your opening hours? ${MARKER}`,
  fix_answer: `We open at nine. ${MARKER}`,
  state_changed_at: PG_TEXT,
  state_changed_by_type: "user",
  state_changed_by_id: USER_ID,
  applied_version_id: null,
  created_at: PG_TEXT,
};

const ITEMS_OF_FINDINGS =
  "SELECT f.id AS finding_id, u.item_id, u.version_id, v.question, (i.archived_at IS NOT NULL) AS archived, pub.id AS published_version_id, pen.state AS pending_state FROM faq_audit_findings f CROSS JOIN LATERAL unnest(f.item_ids, f.version_ids) WITH ORDINALITY AS u(item_id, version_id, ord) JOIN faq_items i ON i.id = u.item_id AND i.organization_id = f.organization_id JOIN faq_item_versions v ON v.id = u.version_id AND v.organization_id = f.organization_id LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' LEFT JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state IN ('draft', 'in_review') WHERE f.organization_id = $1 AND f.id = ANY(";

const COUNTS: FaqAuditRunCounts = {
  audited: 7,
  skipped: 1,
  groups: 3,
  groups_left_out: 2,
  findings_left_out: 4,
  findings_new: 5,
  findings_known: 6,
  findings_stale: 8,
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

// ----- What a report is asked with -----

describe("listFaqAuditPublished", () => {
  it("reads the items that are not archived and have a published version, at that version, with no text", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        { item_id: ITEM, version_id: VERSION },
        { item_id: OTHER_ITEM, version_id: OTHER_VERSION },
      ],
    });

    const rows = await listFaqAuditPublished(db, ORG, 2001);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT i.id AS item_id, pub.id AS version_id FROM faq_items i JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' WHERE i.organization_id = $1 AND i.archived_at IS NULL ORDER BY i.id LIMIT $2",
    );
    expect(params).toEqual([ORG, 2001]);
    // The harness reads a published item from its search copy.
    expect(sql).not.toContain("question");
    expect(sql).not.toContain("answer");
    expect(rows).toEqual([
      { item_id: ITEM, version_id: VERSION },
      { item_id: OTHER_ITEM, version_id: OTHER_VERSION },
    ]);
  });
});

describe("listFaqAuditInReview", () => {
  const FROM =
    "FROM faq_items i JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state = 'in_review' WHERE i.organization_id = $1 AND i.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM faq_item_versions pub WHERE pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published')";

  it("reads the items with nothing published whose version is in review, with their text, the ones submitted last first", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [
          {
            item_id: ITEM,
            version_id: VERSION,
            question: `Do you take cards? ${MARKER}`,
            answer: null,
            keywords: ["cards"],
            category: null,
            sensitive: true,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: 203 }] });

    const read = await listFaqAuditInReview(db, ORG, 200);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toBe(
      `SELECT i.id AS item_id, pen.id AS version_id, pen.question, pen.answer, pen.keywords, pen.category, pen.sensitive ${FROM} ORDER BY pen.submitted_at DESC NULLS LAST, pen.id DESC LIMIT $2`,
    );
    expect(sent(0).params).toEqual([ORG, 200]);
    // How many there are in all: the same set, without the cut.
    expect(sent(1).sql).toBe(`SELECT count(*)::int AS n ${FROM}`);
    expect(sent(1).params).toEqual([ORG]);
    expect(read).toEqual({
      rows: [
        {
          item_id: ITEM,
          version_id: VERSION,
          question: `Do you take cards? ${MARKER}`,
          answer: null,
          keywords: ["cards"],
          category: null,
          sensitive: true,
        },
      ],
      total: 203,
    });
  });

  it("with none: no row, and zero", async () => {
    expect(await listFaqAuditInReview(db, ORG, 200)).toEqual({ rows: [], total: 0 });
  });

  it("keywords that are no list are a server fault", async () => {
    execute.mockResolvedValueOnce({
      rows: [{ item_id: ITEM, version_id: VERSION, question: "x", keywords: "cards" }],
    });
    await expect(listFaqAuditInReview(db, ORG, 200)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("insertFaqAuditRun", () => {
  it("inserts the report with the id of its request and what it was asked with", async () => {
    execute.mockResolvedValueOnce({ rows: [REPORT_ROW] });

    const report = await insertFaqAuditRun(db, {
      id: RUN,
      organizationId: ORG,
      publishedCount: 3,
      inReviewCount: 1,
      inReviewLeftOut: 0,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      `INSERT INTO faq_audit_runs (id, organization_id, published_count, in_review_count, in_review_left_out) VALUES ($1, $2, $3, $4, $5) RETURNING ${REPORT_COLUMNS}`,
    );
    expect(params).toEqual([RUN, ORG, 3, 1, 0]);
    expect(report).toEqual({ ...REPORT_ROW, created_at: new Date(ISO) });
  });

  it("a report that does not come back is a server fault", async () => {
    await expect(
      insertFaqAuditRun(db, {
        id: RUN,
        organizationId: ORG,
        publishedCount: 2,
        inReviewCount: 0,
        inReviewLeftOut: 0,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

// ----- Applying the result of a report -----

describe("faqAuditRunExists", () => {
  it("looks for the organization's report", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    expect(await faqAuditRunExists(db, ORG, RUN)).toBe(true);
    expect(sent().sql).toBe(
      "SELECT 1 AS ok FROM faq_audit_runs WHERE organization_id = $1 AND id = $2",
    );
    expect(sent().params).toEqual([ORG, RUN]);
    expect(await faqAuditRunExists(db, ORG, RUN)).toBe(false);
  });

  it("an id that is no UUID names no report, and sends nothing", async () => {
    expect(await faqAuditRunExists(db, ORG, "abc")).toBe(false);
    expect(await faqAuditRunExists(db, "abc", RUN)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("lockFaqAuditItems", () => {
  it("locks the items in the order of their ids, then reads what says which text of each is audited", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: ITEM }, { id: OTHER_ITEM }] })
      .mockResolvedValueOnce({
        rows: [
          {
            item_id: ITEM,
            archived: false,
            published_version_id: VERSION,
            pending_version_id: OTHER_VERSION,
            pending_state: "in_review",
          },
          {
            item_id: OTHER_ITEM,
            archived: true,
            published_version_id: null,
            pending_version_id: null,
            pending_state: null,
          },
        ],
      });

    const rows = await lockFaqAuditItems(db, ORG, [OTHER_ITEM, ITEM]);

    expect(execute).toHaveBeenCalledTimes(2);
    // The lock first, on the items' own rows, whatever the order they were named in.
    expect(sent(0).sql).toBe(
      "SELECT i.id FROM faq_items i WHERE i.organization_id = $1 AND i.id = ANY(ARRAY[$2, $3]::uuid[]) ORDER BY i.id FOR UPDATE OF i",
    );
    expect(sent(0).params).toEqual([ORG, OTHER_ITEM, ITEM]);
    // Then the read, once the locks are held: nothing changes them afterwards.
    expect(sent(1).sql).toBe(
      "SELECT i.id AS item_id, (i.archived_at IS NOT NULL) AS archived, pub.id AS published_version_id, pen.id AS pending_version_id, pen.state AS pending_state FROM faq_items i LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' LEFT JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state IN ('draft', 'in_review') WHERE i.organization_id = $1 AND i.id = ANY(ARRAY[$2, $3]::uuid[]) ORDER BY i.id",
    );
    expect(sent(1).sql).not.toContain("FOR UPDATE");
    expect(rows).toEqual([
      {
        item_id: ITEM,
        archived: false,
        published: { id: VERSION },
        pending: { id: OTHER_VERSION, state: "in_review" },
      },
      { item_id: OTHER_ITEM, archived: true, published: null, pending: null },
    ]);
  });

  it("with no item, or with ids that are no UUID, sends nothing", async () => {
    expect(await lockFaqAuditItems(db, ORG, [])).toEqual([]);
    expect(await lockFaqAuditItems(db, ORG, ["abc"])).toEqual([]);
    expect(await lockFaqAuditItems(db, "abc", [ITEM])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("listFaqAuditKnownFindings", () => {
  it("reads the type and the key of the open and the ignored findings with one of these keys", async () => {
    execute.mockResolvedValueOnce({ rows: [{ type: "overlap", items_key: "k1" }] });

    const known = await listFaqAuditKnownFindings(db, ORG, ["k1", "k2"]);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT f.type, f.items_key FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.state IN ('open', 'ignored') AND f.items_key = ANY(ARRAY[$2, $3]::text[])",
    );
    expect(params).toEqual([ORG, "k1", "k2"]);
    // A finding that became outdated or was applied holds nothing back.
    expect(sql).not.toContain("outdated");
    expect(sql).not.toContain("applied");
    expect(known).toEqual([{ type: "overlap", items_key: "k1" }]);
  });

  it("with no key sends nothing", async () => {
    expect(await listFaqAuditKnownFindings(db, ORG, [])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("insertFaqAuditFindings", () => {
  const base = {
    type: "contradiction" as const,
    severity: "high" as const,
    explanation: `The two items disagree. ${MARKER}`,
    itemIds: [ITEM, OTHER_ITEM],
    versionIds: [VERSION, OTHER_VERSION],
    itemsKey: "k1",
  };

  it("inserts every finding in one statement, open by default and of origin report, with its fix", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }, { id: OTHER_FINDING }, { id: RUN }] });

    const inserted = await insertFaqAuditFindings(db, {
      organizationId: ORG,
      runId: RUN,
      findings: [
        { ...base, id: FINDING, fix: null },
        {
          ...base,
          id: OTHER_FINDING,
          type: "overlap",
          itemsKey: "k2",
          fix: {
            kind: "merge",
            itemId: ITEM,
            archiveItemIds: [OTHER_ITEM],
            question: `Q ${MARKER}`,
            answer: `A ${MARKER}`,
          },
        },
        {
          ...base,
          id: RUN,
          type: "ambiguity",
          itemsKey: "k3",
          fix: {
            kind: "rewrite",
            itemId: OTHER_ITEM,
            archiveItemIds: null,
            question: "Q2",
            answer: "A2",
          },
        },
      ],
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO faq_audit_findings (id, organization_id, origin, run_id, type, severity, explanation, item_ids, version_ids, items_key, fix_kind, fix_item_id, fix_archive_item_ids, fix_question, fix_answer) VALUES ($1, $2, 'report', $3, $4, $5, $6, ARRAY[$7, $8]::uuid[], ARRAY[$9, $10]::uuid[], $11, $12, $13, NULL, $14, $15), ($16, $17, 'report', $18, $19, $20, $21, ARRAY[$22, $23]::uuid[], ARRAY[$24, $25]::uuid[], $26, $27, $28, ARRAY[$29]::uuid[], $30, $31), ($32, $33, 'report', $34, $35, $36, $37, ARRAY[$38, $39]::uuid[], ARRAY[$40, $41]::uuid[], $42, $43, $44, NULL, $45, $46) ON CONFLICT DO NOTHING RETURNING id",
    );
    // A finding with no fix has nothing of one; only a merge has items to archive.
    expect(params.slice(0, 15)).toEqual([
      FINDING,
      ORG,
      RUN,
      "contradiction",
      "high",
      `The two items disagree. ${MARKER}`,
      ITEM,
      OTHER_ITEM,
      VERSION,
      OTHER_VERSION,
      "k1",
      null,
      null,
      null,
      null,
    ]);
    expect(params.slice(26, 31)).toEqual(["merge", ITEM, OTHER_ITEM, `Q ${MARKER}`, `A ${MARKER}`]);
    expect(params.slice(42)).toEqual(["rewrite", OTHER_ITEM, "Q2", "A2"]);
    // The text travels as parameters, never in the statement.
    expect(sql).not.toContain(MARKER);
    // The state is the column's default: nothing here writes another one.
    expect(sql).not.toContain("state");
    expect(inserted).toBe(3);
  });

  it("counts only what was inserted: a finding the organization already has open is left as it is", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });
    expect(
      await insertFaqAuditFindings(db, {
        organizationId: ORG,
        runId: RUN,
        findings: [
          { ...base, id: FINDING, fix: null },
          { ...base, id: OTHER_FINDING, fix: null },
        ],
      }),
    ).toBe(1);
  });

  it("with no finding sends nothing", async () => {
    expect(
      await insertFaqAuditFindings(db, { organizationId: ORG, runId: RUN, findings: [] }),
    ).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("setFaqAuditRunCounts and keepFaqAuditCounts", () => {
  it("writes on the report what the result brought and what was done with its findings", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: RUN }] });

    expect(
      await setFaqAuditRunCounts(db, { organizationId: ORG, runId: RUN, counts: COUNTS }),
    ).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      'UPDATE faq_audit_runs SET audited = $1, skipped = $2, "groups" = $3, groups_left_out = $4, findings_left_out = $5, findings_new = $6, findings_known = $7, findings_stale = $8 WHERE organization_id = $9 AND id = $10 RETURNING id',
    );
    expect(params).toEqual([7, 1, 3, 2, 4, 5, 6, 8, ORG, RUN]);
    expect(
      await setFaqAuditRunCounts(db, { organizationId: ORG, runId: RUN, counts: COUNTS }),
    ).toBe(false);
  });

  it("keeps the counts on the done request of the report, and nothing else of the result", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: RUN }] });

    expect(
      await keepFaqAuditCounts(db, { organizationId: ORG, requestId: RUN, counts: COUNTS }),
    ).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_ai_requests SET result_json = $1::jsonb WHERE organization_id = $2 AND id = $3 AND kind = 'audit' AND state = 'done' RETURNING id",
    );
    expect(params).toEqual([JSON.stringify(COUNTS), ORG, RUN]);
    expect(
      await keepFaqAuditCounts(db, { organizationId: ORG, requestId: RUN, counts: COUNTS }),
    ).toBe(false);
  });
});

// ----- What makes a finding outdated -----

describe("outdateFaqAuditFindings", () => {
  const UPDATE =
    "UPDATE faq_audit_findings f SET state = 'outdated', state_changed_at = now(), state_changed_by_type = 'system', state_changed_by_id = NULL, updated_at = now() FROM due WHERE f.id = due.id RETURNING f.id";

  it("outdates the open findings that name the item with a version that is not its audited one, in one statement", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }, { id: OTHER_FINDING }] });

    const outdated = await outdateFaqAuditFindings(db, {
      organizationId: ORG,
      itemId: ITEM,
      auditedVersionId: VERSION,
      leftReviewVersionId: null,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      `WITH due AS ( SELECT c.id FROM faq_audit_findings c WHERE c.organization_id = $1 AND c.item_ids @> ARRAY[$2]::uuid[] AND (c.state = 'open' AND c.version_ids[array_position(c.item_ids, $3::uuid)] IS DISTINCT FROM $4::uuid) ORDER BY c.id FOR UPDATE) ${UPDATE}`,
    );
    expect(params).toEqual([ORG, ITEM, ITEM, VERSION]);
    // No ignored finding is looked at without a version that left review.
    expect(sql).not.toContain("ignored");
    expect(outdated).toBe(2);
  });

  it("an item that is not audited any more: every open finding that names it", async () => {
    await outdateFaqAuditFindings(db, {
      organizationId: ORG,
      itemId: ITEM,
      auditedVersionId: null,
      leftReviewVersionId: null,
    });
    // Any version is distinct from none.
    expect(sent().sql).toContain("IS DISTINCT FROM $4::uuid");
    expect(sent().params).toEqual([ORG, ITEM, ITEM, null]);
  });

  it("with the version that left review, the ignored findings that name it too", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });

    const outdated = await outdateFaqAuditFindings(db, {
      organizationId: ORG,
      itemId: ITEM,
      auditedVersionId: null,
      leftReviewVersionId: VERSION,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      `WITH due AS ( SELECT c.id FROM faq_audit_findings c WHERE c.organization_id = $1 AND c.item_ids @> ARRAY[$2]::uuid[] AND ((c.state = 'open' AND c.version_ids[array_position(c.item_ids, $3::uuid)] IS DISTINCT FROM $4::uuid) OR (c.state = 'ignored' AND c.version_ids[array_position(c.item_ids, $5::uuid)] = $6::uuid)) ORDER BY c.id FOR UPDATE) ${UPDATE}`,
    );
    expect(params).toEqual([ORG, ITEM, ITEM, null, ITEM, VERSION]);
    expect(outdated).toBe(1);
  });

  it("an id that is no UUID names nothing, and sends nothing", async () => {
    expect(
      await outdateFaqAuditFindings(db, {
        organizationId: ORG,
        itemId: "abc",
        auditedVersionId: null,
        leftReviewVersionId: null,
      }),
    ).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

// ----- Ignoring a finding -----

describe("lockFaqAuditFinding and setFaqAuditFindingIgnored", () => {
  it("reads the state of the organization's finding with its row locked", async () => {
    execute.mockResolvedValueOnce({ rows: [{ state: "open" }] });

    expect(await lockFaqAuditFinding(db, ORG, FINDING)).toEqual({ state: "open" });

    expect(sent().sql).toBe(
      "SELECT state FROM faq_audit_findings WHERE organization_id = $1 AND id = $2 FOR UPDATE",
    );
    expect(sent().params).toEqual([ORG, FINDING]);
    // One of another organization and one that does not exist: the same nothing.
    expect(await lockFaqAuditFinding(db, ORG, FINDING)).toBeNull();
    execute.mockClear();
    expect(await lockFaqAuditFinding(db, ORG, "abc")).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("makes a finding ignored, with who and when, only while it is open", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });

    expect(
      await setFaqAuditFindingIgnored(db, {
        organizationId: ORG,
        findingId: FINDING,
        by: { type: "user", id: USER_ID },
      }),
    ).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_audit_findings SET state = 'ignored', state_changed_at = now(), state_changed_by_type = $1, state_changed_by_id = $2, updated_at = now() WHERE organization_id = $3 AND id = $4 AND state = 'open' RETURNING id",
    );
    expect(params).toEqual(["user", USER_ID, ORG, FINDING]);
    expect(
      await setFaqAuditFindingIgnored(db, {
        organizationId: ORG,
        findingId: FINDING,
        by: { type: "system", id: null },
      }),
    ).toBe(false);
  });
});

// ----- Reads -----

describe("listFaqAuditRunsPage", () => {
  it("reads the reports with what their request says of them, the newest first, and counts them", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [
          RUN_ROW,
          {
            ...REPORT_ROW,
            state: "queued",
            requested_by_type: "staff",
            requested_by_id: null,
            deadline_at: new Date(DEADLINE_ISO),
            finished_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: 12 }] });

    const page = await listFaqAuditRunsPage(db, ORG, { limit: 20, offset: 40 });

    expect(sent(0).sql).toBe(`${RUNS_OF} ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`);
    expect(sent(0).params).toEqual([ORG, 20, 40]);
    expect(sent(1).sql).toBe(
      "SELECT count(*)::int AS n FROM faq_audit_runs r WHERE r.organization_id = $1",
    );
    expect(page.total).toBe(12);
    expect(page.rows[0]).toEqual({
      ...RUN_ROW,
      created_at: new Date(ISO),
      deadline_at: new Date(DEADLINE_ISO),
      finished_at: new Date(ISO),
    });
    expect(page.rows[1]).toMatchObject({
      state: "queued",
      audited: null,
      findings_new: null,
      requested_by_type: "staff",
      requested_by_id: null,
      deadline_at: new Date(DEADLINE_ISO),
      finished_at: null,
    });
  });
});

describe("listFaqAuditFindingsPage", () => {
  const ITEM_ROWS = [
    {
      finding_id: FINDING,
      item_id: ITEM,
      version_id: VERSION,
      question: `What are your opening hours? ${MARKER}`,
      archived: false,
      published_version_id: VERSION,
      pending_state: "draft",
    },
    {
      finding_id: FINDING,
      item_id: OTHER_ITEM,
      version_id: OTHER_VERSION,
      question: `When do you open? ${MARKER}`,
      archived: true,
      published_version_id: null,
      pending_state: null,
    },
  ];

  it("lists the most severe first, then the newest, and reads the items of the whole page in one statement", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [FINDING_ROW, { ...FINDING_ROW, id: OTHER_FINDING, fix_kind: null, state: "open" }],
      })
      .mockResolvedValueOnce({ rows: [{ n: 2 }] })
      .mockResolvedValueOnce({ rows: ITEM_ROWS });

    const page = await listFaqAuditFindingsPage(db, ORG, {}, { limit: 10, offset: 0 });

    // The page, its count, and the items of every finding of the page: three statements.
    expect(execute).toHaveBeenCalledTimes(3);
    expect(sent(0).sql).toBe(
      `SELECT ${FINDING_COLUMNS} FROM faq_audit_findings f WHERE f.organization_id = $1 ORDER BY CASE f.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, f.created_at DESC, f.id DESC LIMIT $2 OFFSET $3`,
    );
    expect(sent(0).params).toEqual([ORG, 10, 0]);
    expect(sent(1).sql).toBe(
      "SELECT count(*)::int AS n FROM faq_audit_findings f WHERE f.organization_id = $1",
    );
    expect(sent(2).sql).toBe(`${ITEMS_OF_FINDINGS}ARRAY[$2, $3]::uuid[]) ORDER BY f.id, u.ord`);
    expect(sent(2).params).toEqual([ORG, FINDING, OTHER_FINDING]);

    expect(page.total).toBe(2);
    expect(page.rows[0]).toEqual({
      id: FINDING,
      organization_id: ORG,
      origin: "report",
      run_id: RUN,
      type: "overlap",
      severity: "medium",
      state: "ignored",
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
      state_changed_at: new Date(ISO),
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
      applied_version_id: null,
      created_at: new Date(ISO),
      // In the order the finding names them, each as the item stands now.
      items: [
        {
          item_id: ITEM,
          version_id: VERSION,
          question: `What are your opening hours? ${MARKER}`,
          archived: false,
          published_version_id: VERSION,
          pending_state: "draft",
        },
        {
          item_id: OTHER_ITEM,
          version_id: OTHER_VERSION,
          question: `When do you open? ${MARKER}`,
          archived: true,
          published_version_id: null,
          pending_state: null,
        },
      ],
    });
    // A finding with no fix, and none of whose items came back.
    expect(page.rows[1]).toMatchObject({ id: OTHER_FINDING, fix: null, items: [] });
  });

  it("each filter is one more condition, in the page and in its count alike", async () => {
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });

    await listFaqAuditFindingsPage(
      db,
      ORG,
      { state: "open", type: "overlap", severity: "low", origin: "report", item_id: OTHER_ITEM },
      { limit: 10, offset: 5 },
    );

    const where =
      "WHERE f.organization_id = $1 AND f.state = $2 AND f.type = $3 AND f.severity = $4 AND f.origin = $5 AND f.item_ids @> ARRAY[$6]::uuid[]";
    expect(sent(0).sql).toContain(`${where} ORDER BY CASE f.severity`);
    expect(sent(0).sql).toMatch(/LIMIT \$7 OFFSET \$8$/);
    expect(sent(0).params).toEqual([ORG, "open", "overlap", "low", "report", OTHER_ITEM, 10, 5]);
    expect(sent(1).sql).toBe(`SELECT count(*)::int AS n FROM faq_audit_findings f ${where}`);
    expect(sent(1).params).toEqual([ORG, "open", "overlap", "low", "report", OTHER_ITEM]);
    // An empty page reads no item.
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("a row that does not fit is a server fault", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ ...FINDING_ROW, item_ids: "abc" }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] });
    await expect(
      listFaqAuditFindingsPage(db, ORG, {}, { limit: 10, offset: 0 }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("readFaqAuditFinding", () => {
  it("reads the organization's finding and its items", async () => {
    execute.mockResolvedValueOnce({ rows: [FINDING_ROW] }).mockResolvedValueOnce({
      rows: [
        {
          finding_id: FINDING,
          item_id: ITEM,
          version_id: VERSION,
          question: "What are your opening hours?",
          archived: false,
          published_version_id: null,
          pending_state: "in_review",
        },
      ],
    });

    const view = await readFaqAuditFinding(db, ORG, FINDING);

    expect(sent(0).sql).toBe(
      `SELECT ${FINDING_COLUMNS} FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.id = $2`,
    );
    expect(sent(0).params).toEqual([ORG, FINDING]);
    expect(sent(1).sql).toBe(`${ITEMS_OF_FINDINGS}ARRAY[$2]::uuid[]) ORDER BY f.id, u.ord`);
    expect(view).toMatchObject({
      id: FINDING,
      state: "ignored",
      items: [{ item_id: ITEM, published_version_id: null, pending_state: "in_review" }],
    });
  });

  it("one that is not the organization's, and an id that is no UUID, are nothing", async () => {
    expect(await readFaqAuditFinding(db, ORG, FINDING)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockClear();
    expect(await readFaqAuditFinding(db, ORG, "abc")).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("summarizeFaqAudit", () => {
  it("counts the open findings and the open contradictions, and reads the report on its way and the last one done", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [{ open_findings: 5, open_contradictions: 2, queued_run_id: FINDING }],
      })
      .mockResolvedValueOnce({ rows: [RUN_ROW] });

    const summary = await summarizeFaqAudit(db, ORG);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toBe(
      "SELECT (SELECT count(*) FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.state = 'open')::int AS open_findings, (SELECT count(*) FROM faq_audit_findings f WHERE f.organization_id = $2 AND f.state = 'open' AND f.type = 'contradiction')::int AS open_contradictions, (SELECT a.id FROM faq_ai_requests a WHERE a.organization_id = $3 AND a.kind = 'audit' AND a.state = 'queued' ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS queued_run_id",
    );
    expect(sent(0).params).toEqual([ORG, ORG, ORG]);
    expect(sent(1).sql).toBe(
      `${RUNS_OF} AND a.state = 'done' ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    );
    expect(sent(1).params).toEqual([ORG]);
    expect(summary).toEqual({
      open_findings: 5,
      open_contradictions: 2,
      last_run: {
        ...RUN_ROW,
        created_at: new Date(ISO),
        deadline_at: new Date(DEADLINE_ISO),
        finished_at: new Date(ISO),
      },
      queued_run_id: FINDING,
    });
  });

  it("an organization that never asked for a report has zeros and none", async () => {
    expect(await summarizeFaqAudit(db, ORG)).toEqual({
      open_findings: 0,
      open_contradictions: 0,
      last_run: null,
      queued_run_id: null,
    });
  });
});

// ----- What the reads of the items say of the findings -----

describe("an item and the list, the open findings that name them", () => {
  const OPEN_FINDINGS =
    "(SELECT count(*) FROM faq_audit_findings f WHERE f.organization_id = faq_items.organization_id AND f.state = 'open' AND f.item_ids @> ARRAY[faq_items.id])::int AS open_findings";
  const ITEM_ROW = {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    revision: 4,
    created_by_type: "user",
    created_at: PG_TEXT,
    updated_at: PG_TEXT,
    index_state: "indexed",
    index_attempts: 1,
    asked_count: 0,
    evaluation_measured: 0,
    evaluation_passed: 0,
  };
  const VERSION_ROW = {
    id: VERSION,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "published",
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: "We open at nine.",
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_at: PG_TEXT,
    updated_at: PG_TEXT,
    published_at: PG_TEXT,
  };

  it("readFaqItem counts them in the statement that reads the item, and the lock stays the item's own row", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ ...ITEM_ROW, open_findings: 3 }] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });

    const view = await readFaqItem(db, ORG, ITEM, { forUpdate: true });

    // No query of its own: the item, then its versions.
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(0);
    expect(sql).toContain(OPEN_FINDINGS);
    expect(sql).toMatch(/FROM faq_items WHERE organization_id = \$1 AND id = \$2 FOR UPDATE$/);
    expect(params).toEqual([ORG, ITEM]);
    expect(view!.open_findings).toBe(3);
  });

  it("an item no open finding names has zero", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ ...ITEM_ROW, open_findings: 0 }] })
      .mockResolvedValueOnce({ rows: [VERSION_ROW] });
    expect((await readFaqItem(db, ORG, ITEM))!.open_findings).toBe(0);
  });

  it("listFaqItemsPage joins them in the page's own statement, and leaves them out of the count", async () => {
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
      evaluation_measured: 0,
      evaluation_passed: 0,
    };
    execute
      .mockResolvedValueOnce({
        rows: [
          { ...LINE, open_findings: 2 },
          { ...LINE, open_findings: 0 },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: 2 }] });

    const page = await listFaqItemsPage(db, ORG, {}, { limit: 20, offset: 0 });

    // One statement for the page and one for the count, whatever the page holds.
    expect(execute).toHaveBeenCalledTimes(2);
    const join =
      "LEFT JOIN (SELECT u.item_id, count(*)::int AS open_findings FROM faq_audit_findings f CROSS JOIN LATERAL unnest(f.item_ids) AS u(item_id) WHERE f.organization_id = $3 AND f.state = 'open' GROUP BY u.item_id) af ON af.item_id = s.id WHERE s.status <> 'archived'";
    expect(sent(0).sql).toContain(join);
    expect(sent(0).sql).toContain("coalesce(af.open_findings, 0) AS open_findings FROM (");
    expect(sent(0).params).toEqual([ORG, ORG, ORG, 20, 0]);
    // No filter looks at the findings: the count does not read them.
    expect(sent(1).sql).not.toContain("faq_audit_findings");
    expect(sent(1).params).toEqual([ORG, ORG]);
    expect(page.rows.map((row) => row.open_findings)).toEqual([2, 0]);
  });

  it("summarizeFaq leaves out of validated the items an open contradiction names", async () => {
    execute.mockResolvedValueOnce({ rows: [{ published: 4, validated: 1 }] });

    const counts = await summarizeFaq(db, ORG);

    const { sql, params } = sent();
    expect(sql).toContain(
      "count(*) FILTER (WHERE s.status = 'published' AND s.published_validation_state = 'consistent' AND oc.item_id IS NULL)::int AS validated",
    );
    // Each such item once, so the join never counts an item twice.
    expect(sql).toMatch(
      /\) s LEFT JOIN \(SELECT DISTINCT u\.item_id FROM faq_audit_findings f CROSS JOIN LATERAL unnest\(f\.item_ids\) AS u\(item_id\) WHERE f\.organization_id = \$4 AND f\.state = 'open' AND f\.type = 'contradiction'\) oc ON oc\.item_id = s\.id$/,
    );
    expect(params).toEqual([ORG, ORG, ORG, ORG]);
    // An overlap or an ambiguity takes nothing out, and neither does a finding that is not open.
    expect(sql).not.toContain("'overlap'");
    expect(sql).not.toContain("'ignored'");
    expect(counts).toMatchObject({ published: 4, validated: 1 });
  });
});
