/**
 * Unit — the statements of the starter sets as an organization sees them and
 * of the "FAQ ready" reading: what each new statement sends to the database
 * (src/modules/faq/audit.repository.ts, repository.ts,
 * starter-sets.repository.ts), and what the reading costs
 * (`readiness`, src/modules/faq/service.ts): four statements, all reads,
 * scoped by the organization, with no lock and no write. The database handle
 * is a recorder; the statements run against a real Postgres in
 * test/integration/faq-starter-readiness.test.ts.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  execute: vi.fn(),
  env: {
    FAQ_INDEX_ENABLED: true,
    FAQ_EVALUATION_MIN_QUESTIONS: 2,
    FAQ_EVALUATION_MAX_QUESTIONS: 200,
    FAQ_READINESS_MIN_PASS_RATE: 80,
  } as Record<string, unknown>,
}));

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    execute: h.execute,
    transaction: () => {
      throw new Error("the reading opens no transaction");
    },
  }),
}));

import { countFaqOpenHighContradictions } from "@/modules/faq/audit.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import { countFaqPublishedNotIndexed, type FaqDbOrTx } from "@/modules/faq/repository.js";
import { readiness } from "@/modules/faq/service.js";
import { getStarterSet, listActiveStarterSets } from "@/modules/faq/starter-sets.repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099aa000";
const SET = "01890a5d-ac96-774b-bcce-b302099aa001";
const RUN = "01890a5d-ac96-774b-bcce-b302099aa002";

const db = { execute: h.execute } as unknown as FaqDbOrTx;

const CALLER: FaqCaller = {
  author: { kind: "user", userId: null },
  atLeast: () => true,
  reason: null,
};

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = h.execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

beforeEach(() => {
  h.execute.mockReset();
  h.execute.mockResolvedValue({ rows: [] });
  h.env = {
    FAQ_INDEX_ENABLED: true,
    FAQ_EVALUATION_MIN_QUESTIONS: 2,
    FAQ_EVALUATION_MAX_QUESTIONS: 200,
    FAQ_READINESS_MIN_PASS_RATE: 80,
  };
});

describe("countFaqOpenHighContradictions", () => {
  it("counts the organization's open contradictions of severity high, in one statement", async () => {
    h.execute.mockResolvedValueOnce({ rows: [{ n: 2 }] });
    expect(await countFaqOpenHighContradictions(db, ORG)).toBe(2);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(sent().sql).toBe(
      "SELECT count(*)::int AS n FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.state = 'open' AND f.type = 'contradiction' AND f.severity = 'high'",
    );
    expect(sent().params).toEqual([ORG]);
  });

  it("no row is zero", async () => {
    expect(await countFaqOpenHighContradictions(db, ORG)).toBe(0);
  });
});

describe("countFaqPublishedNotIndexed", () => {
  it("counts the published items not held at their published version, leaving out pending and failed ones", async () => {
    h.execute.mockResolvedValueOnce({ rows: [{ n: 3 }] });
    expect(await countFaqPublishedNotIndexed(db, ORG)).toBe(3);
    expect(sent().sql).toBe(
      "SELECT count(*)::int AS n FROM faq_items i JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' WHERE i.organization_id = $1 AND i.archived_at IS NULL AND i.index_state NOT IN ('pending', 'failed') AND NOT (i.index_state = 'indexed' AND i.indexed_version_id IS NOT DISTINCT FROM pub.id)",
    );
    expect(sent().params).toEqual([ORG]);
  });
});

describe("listActiveStarterSets", () => {
  it("reads the active sets by name with their item count and the organization's niche, in one statement", async () => {
    const row = {
      id: SET,
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "",
      item_count: 2,
      organization_niche: "bakery",
    };
    h.execute.mockResolvedValueOnce({ rows: [row] });
    expect(await listActiveStarterSets(db, ORG)).toEqual([row]);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(sent().sql).toBe(
      "SELECT s.id, s.name, s.niche, s.language, s.description, (SELECT COUNT(*)::int FROM faq_starter_set_items i WHERE i.set_id = s.id) AS item_count, (SELECT o.niche FROM organizations o WHERE o.id = $1) AS organization_niche FROM faq_starter_sets s WHERE s.active ORDER BY s.name, s.id",
    );
    expect(sent().params).toEqual([ORG]);
  });
});

describe("getStarterSet", () => {
  it("forShare reads the set FOR SHARE; forUpdate still locks it FOR UPDATE; neither, no lock", async () => {
    await getStarterSet(db, SET, { forShare: true });
    await getStarterSet(db, SET, { forUpdate: true });
    await getStarterSet(db, SET);
    expect(sent(0).sql).toMatch(/ WHERE id = \$1 FOR SHARE$/);
    expect(sent(1).sql).toMatch(/ WHERE id = \$1 FOR UPDATE$/);
    expect(sent(2).sql).toMatch(/ WHERE id = \$1$/);
  });
});

describe("readiness", () => {
  /** The answers of the four statements, in the order they are sent. */
  function answer(over: {
    items?: Record<string, number>;
    evaluation?: Record<string, unknown>;
    high?: number;
    notIndexed?: number;
  }) {
    h.execute
      .mockResolvedValueOnce({
        rows: [{ published: 3, index_pending: 0, index_failed: 0, ...over.items }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            active_questions: 2,
            measured: 2,
            passed: 2,
            content_version: 5,
            results_content_version: 5,
            results_run_id: RUN,
            ...over.evaluation,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: over.high ?? 0 }] })
      .mockResolvedValueOnce({ rows: [{ n: over.notIndexed ?? 0 }] });
  }

  it("costs four statements, all reads of the organization: no lock, no write", async () => {
    answer({});
    const reading = await readiness(ORG, CALLER);
    expect(reading.ready).toBe(true);
    expect(h.execute).toHaveBeenCalledTimes(4);
    for (let call = 0; call < 4; call++) {
      const { sql, params } = sent(call);
      expect(sql, sql).toMatch(/^SELECT /);
      expect(sql, sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE|FOR SHARE|advisory)\b/i);
      expect(params.length, sql).toBeGreaterThan(0);
      expect(
        params.every((p) => p === ORG),
        sql,
      ).toBe(true);
    }
    // The summary's own statements, reused as they are.
    expect(sent(0).sql).toContain("AS index_pending");
    expect(sent(1).sql).toContain("AS active_questions");
    expect(sent(2).sql).toContain("f.severity = 'high'");
    expect(sent(3).sql).toContain("IS NOT DISTINCT FROM pub.id");
  });

  it("reads each count into its criterion, with the settings of the environment", async () => {
    h.env = { ...h.env, FAQ_EVALUATION_MIN_QUESTIONS: 4, FAQ_READINESS_MIN_PASS_RATE: 60 };
    answer({
      items: { published: 7, index_pending: 1, index_failed: 2 },
      evaluation: { active_questions: 5, measured: 4, passed: 3, results_content_version: 4 },
      high: 1,
      notIndexed: 3,
    });
    expect(await readiness(ORG, CALLER)).toEqual({
      ready: false,
      criteria: [
        { key: "has_content", passed: true, value: 7, required: 1 },
        { key: "synchronized", passed: false, value: 6, required: 0 },
        { key: "no_high_contradiction", passed: false, value: 1, required: 0 },
        { key: "question_set_complete", passed: true, value: 5, required: 4 },
        { key: "evaluation_current", passed: false, value: 1, required: 0 },
        { key: "pass_rate", passed: true, value: 75, required: 60 },
      ],
    });
  });

  it("with no round's results held, the evaluation is not current", async () => {
    answer({ evaluation: { results_run_id: null, results_content_version: null } });
    const reading = await readiness(ORG, CALLER);
    expect(reading.criteria[4]).toEqual({
      key: "evaluation_current",
      passed: false,
      value: 0,
      required: 0,
    });
  });

  it("with the synchronization turned off, synchronized does not pass and counts the published items", async () => {
    h.env = { ...h.env, FAQ_INDEX_ENABLED: false };
    answer({});
    const reading = await readiness(ORG, CALLER);
    expect(reading.ready).toBe(false);
    expect(reading.criteria[1]).toEqual({
      key: "synchronized",
      passed: false,
      value: 3,
      required: 0,
    });
  });

  it("a caller below operator, and an organization id that is no UUID, are refused before any statement", async () => {
    const viewer: FaqCaller = { ...CALLER, atLeast: () => false };
    await expect(readiness(ORG, viewer)).rejects.toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "operator" },
    });
    await expect(readiness("not-a-uuid", CALLER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(h.execute).not.toHaveBeenCalled();
  });
});
