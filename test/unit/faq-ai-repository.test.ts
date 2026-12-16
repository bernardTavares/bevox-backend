/**
 * Unit — the statements of the FAQ repository about the requests that call a
 * language model (src/modules/faq/repository.ts): what each one sends to the
 * database, as text and parameters, and what it makes of the rows that come
 * back. The database handle is a recorder; the statements run against a real
 * Postgres in test/integration/faq-ai-requests.test.ts.
 *
 * What matters here:
 *  - every statement of an organization is scoped by it;
 *  - one UPDATE closes a request, and only while it is `queued`;
 *  - the time a validated version was last changed is copied and compared
 *    inside the database, never through a JavaScript date;
 *  - the validation written on a version leaves the version's own time of
 *    change alone, and a save of a draft clears it;
 *  - the sweep closes the overdue requests with `FOR UPDATE SKIP LOCKED`.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeFaqAiRequest,
  countFaqAiRequestsInWindow,
  expireFaqAiRequests,
  findFaqAiRequest,
  insertFaqAiRequest,
  insertFaqVersion,
  listFaqActiveServices,
  readFaqItem,
  readFaqOrganizationLocale,
  updateFaqDraftVersion,
  writeFaqVersionValidation,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f2000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f2001";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f2002";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099f2003";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f2004";
const PG_TEXT = "2026-03-01 12:30:45.123456+00";
const ISO = "2026-03-01T12:30:45.123Z";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

/** A request row as the driver hands it: dates as text, the 64-bit cost as text. */
function requestRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REQUEST,
    organization_id: ORG,
    kind: "validate",
    state: "queued",
    requested_by_type: "user",
    requested_by_id: USER_ID,
    item_id: ITEM,
    version_id: VERSION,
    unanswered_id: null,
    result_json: null,
    error_code: null,
    input_tokens: null,
    output_tokens: null,
    cost_usd_micros: null,
    model: null,
    deadline_at: PG_TEXT,
    created_at: PG_TEXT,
    finished_at: null,
    ...over,
  };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("countFaqAiRequestsInWindow", () => {
  it("counts the organization's requests of the kind inside the window, by the database's clock", async () => {
    execute.mockResolvedValue({ rows: [{ n: 3, oldest: PG_TEXT, now: PG_TEXT }] });

    const window = await countFaqAiRequestsInWindow(db, ORG, "suggest_answer", 60);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT count\(\*\)::int AS n, min\(created_at\) AS oldest, now\(\) AS now/,
    );
    expect(sql).toMatch(/FROM faq_ai_requests WHERE organization_id = \$1 AND kind = \$2/);
    expect(sql).toMatch(/AND created_at > now\(\) - make_interval\(secs => \$3\)$/);
    expect(params).toEqual([ORG, "suggest_answer", 60]);
    expect(window).toEqual({ count: 3, oldest: new Date(ISO), now: new Date(ISO) });
  });

  it("an empty window has no oldest request", async () => {
    execute.mockResolvedValue({ rows: [{ n: 0, oldest: null, now: PG_TEXT }] });
    expect(await countFaqAiRequestsInWindow(db, ORG, "validate", 60)).toEqual({
      count: 0,
      oldest: null,
      now: new Date(ISO),
    });
  });
});

describe("insertFaqAiRequest", () => {
  const input = {
    id: REQUEST,
    organizationId: ORG,
    kind: "validate",
    requestedBy: { type: "partner_person", id: USER_ID },
    itemId: ITEM,
    versionId: VERSION,
    unansweredId: null,
    timeoutSeconds: 120,
  } as const;

  it("is one insert of a queued row, with who asked and the deadline from the database's clock", async () => {
    execute.mockResolvedValue({ rows: [requestRow({ requested_by_type: "partner_person" })] });

    const row = await insertFaqAiRequest(db, input);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(/^INSERT INTO faq_ai_requests \(/);
    expect(sql).toContain("'queued'");
    expect(sql).toMatch(/now\(\) \+ make_interval\(secs => \$\d+\)/);
    expect(sql).toMatch(/RETURNING id, organization_id, kind, state,/);
    expect(params).toEqual(
      expect.arrayContaining([REQUEST, ORG, "validate", "partner_person", USER_ID, ITEM, 120]),
    );
    expect(row).toMatchObject({
      id: REQUEST,
      organization_id: ORG,
      kind: "validate",
      state: "queued",
      requested_by_type: "partner_person",
      requested_by_id: USER_ID,
      item_id: ITEM,
      version_id: VERSION,
      result_json: null,
      deadline_at: new Date(ISO),
      created_at: new Date(ISO),
      finished_at: null,
    });
  });

  it("copies the version's time of last change inside the database, scoped by the organization", async () => {
    execute.mockResolvedValue({ rows: [requestRow()] });

    await insertFaqAiRequest(db, input);

    const { sql, params } = sent();
    // Never through a JavaScript date, which would lose the microseconds.
    expect(sql).toMatch(
      /\(SELECT updated_at FROM faq_item_versions WHERE organization_id = \$\d+ AND id = \$\d+\)/,
    );
    expect(params.filter((p) => p instanceof Date)).toEqual([]);
    expect(params.filter((p) => p === VERSION)).toHaveLength(2);
  });

  it("stores no text: the statement names no column a question or an instruction could go to", async () => {
    execute.mockResolvedValue({ rows: [requestRow({ kind: "suggest_answer" })] });

    await insertFaqAiRequest(db, {
      ...input,
      kind: "suggest_answer",
      itemId: null,
      versionId: null,
    });

    const { sql, params } = sent();
    const columns = /^INSERT INTO faq_ai_requests \(([^)]*)\)/.exec(sql)![1]!;
    expect(columns.split(",").map((c) => c.trim())).toEqual([
      "id",
      "organization_id",
      "kind",
      "state",
      "requested_by_type",
      "requested_by_id",
      "item_id",
      "version_id",
      "version_updated_at",
      "unanswered_id",
      "deadline_at",
    ]);
    // Ids, the kind, the author's type and a number of seconds: nothing else travels.
    for (const param of params) {
      expect(
        param === null || typeof param === "number" || /^[0-9a-z_-]+$/.test(String(param)),
        String(param),
      ).toBe(true);
    }
  });
});

describe("findFaqAiRequest", () => {
  it("reads the organization's request, with its result and what the model consumed", async () => {
    execute.mockResolvedValue({
      rows: [
        requestRow({
          state: "done",
          result_json: { verdict: "consistent", compared: 4, findings: [] },
          input_tokens: 900,
          output_tokens: 40,
          cost_usd_micros: "5000000000",
          model: "example/model",
          finished_at: PG_TEXT,
        }),
      ],
    });

    const row = await findFaqAiRequest(db, ORG, REQUEST);

    const { sql, params } = sent();
    expect(sql).toMatch(/FROM faq_ai_requests WHERE organization_id = \$1 AND id = \$2$/);
    expect(params).toEqual([ORG, REQUEST]);
    expect(row).toMatchObject({
      state: "done",
      result_json: { verdict: "consistent", compared: 4, findings: [] },
      input_tokens: 900,
      output_tokens: 40,
      // Past 32 bits, and still a number.
      cost_usd_micros: 5_000_000_000,
      model: "example/model",
      finished_at: new Date(ISO),
    });
  });

  it("reads a result the driver handed as text", async () => {
    execute.mockResolvedValue({
      rows: [requestRow({ state: "done", result_json: '{"verdict":"consistent"}' })],
    });
    expect((await findFaqAiRequest(db, ORG, REQUEST))!.result_json).toEqual({
      verdict: "consistent",
    });
  });

  it("no such request: null; an id that is not a UUID is not even asked for", async () => {
    expect(await findFaqAiRequest(db, ORG, REQUEST)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await findFaqAiRequest(db, ORG, "not-a-uuid")).toBeNull();
    expect(await findFaqAiRequest(db, "not-a-uuid", REQUEST)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("closeFaqAiRequest", () => {
  const usage = {
    input_tokens: 1200,
    output_tokens: 85,
    cost_usd_micros: 231,
    model: "example/model",
  };

  it("is one update that closes the request only while it is queued", async () => {
    execute.mockResolvedValue({ rows: [requestRow({ state: "done", finished_at: PG_TEXT })] });
    const result = { verdict: "consistent", compared: 2, findings: [] };

    const closed = await closeFaqAiRequest(db, {
      organizationId: ORG,
      requestId: REQUEST,
      kind: "validate",
      state: "done",
      result,
      errorCode: null,
      usage,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(/^UPDATE faq_ai_requests SET state = \$1, result_json = \$2::jsonb,/);
    expect(sql).toContain("finished_at = now()");
    expect(sql).toMatch(
      /WHERE organization_id = \$\d+ AND id = \$\d+ AND kind = \$\d+ AND state = 'queued' RETURNING id,/,
    );
    expect(params).toEqual([
      "done",
      JSON.stringify(result),
      null,
      1200,
      85,
      231,
      "example/model",
      ORG,
      REQUEST,
      "validate",
    ]);
    expect(closed).toMatchObject({ id: REQUEST, state: "done", finished_at: new Date(ISO) });
  });

  it("a failure stores the code and no result; what the model consumed is stored all the same", async () => {
    await closeFaqAiRequest(db, {
      organizationId: ORG,
      requestId: REQUEST,
      kind: "suggest_answer",
      state: "failed",
      result: null,
      errorCode: "llm_failed",
      usage: { ...usage, cost_usd_micros: null },
    });
    expect(sent().params).toEqual([
      "failed",
      null,
      "llm_failed",
      1200,
      85,
      null,
      "example/model",
      ORG,
      REQUEST,
      "suggest_answer",
    ]);
  });

  it("without usage, the four columns are left empty", async () => {
    await closeFaqAiRequest(db, {
      organizationId: ORG,
      requestId: REQUEST,
      kind: "validate",
      state: "failed",
      result: null,
      errorCode: "not_queued",
      usage: null,
    });
    expect(sent().params.slice(3, 7)).toEqual([null, null, null, null]);
  });

  it("a request that is not queued any more is not closed again: null", async () => {
    expect(
      await closeFaqAiRequest(db, {
        organizationId: ORG,
        requestId: REQUEST,
        kind: "validate",
        state: "failed",
        result: null,
        errorCode: "internal",
        usage: null,
      }),
    ).toBeNull();
  });
});

describe("expireFaqAiRequests", () => {
  it("closes a batch of the overdue requests as failed, timeout, skipping the locked ones", async () => {
    execute.mockResolvedValue({
      rows: [{ id: REQUEST, organization_id: ORG, kind: "suggest_answer" }],
    });
    const now = new Date("2026-03-01T12:40:00.000Z");

    const closed = await expireFaqAiRequests(db, now, 100);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^WITH due AS \( SELECT id FROM faq_ai_requests WHERE state = 'queued' AND deadline_at < \$1::timestamptz ORDER BY deadline_at, id LIMIT \$2 FOR UPDATE SKIP LOCKED\)/,
    );
    expect(sql).toMatch(
      /UPDATE faq_ai_requests r SET state = 'failed', error_code = 'timeout', finished_at = \$3::timestamptz FROM due WHERE r\.id = due\.id AND r\.state = 'queued' RETURNING r\.id, r\.organization_id, r\.kind$/,
    );
    expect(params).toEqual([now.toISOString(), 100, now.toISOString()]);
    expect(closed).toEqual([{ id: REQUEST, organization_id: ORG, kind: "suggest_answer" }]);
  });

  it("nothing overdue: an empty list", async () => {
    expect(await expireFaqAiRequests(db, new Date(), 100)).toEqual([]);
  });
});

describe("writeFaqVersionValidation", () => {
  const json = {
    compared: 3,
    findings: [{ type: "overlap", item_id: ITEM, explanation: "Example explanation." }],
  };

  it("writes the validation only on the version as it was when the request was made", async () => {
    execute.mockResolvedValue({ rows: [{ id: VERSION }] });

    const written = await writeFaqVersionValidation(db, {
      organizationId: ORG,
      requestId: REQUEST,
      state: "findings",
      json,
    });

    expect(written).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(/^UPDATE faq_item_versions v SET validation_state = \$1,/);
    expect(sql).toContain("validation_json = $2::jsonb");
    expect(sql).toContain("validated_at = now()");
    expect(sql).toContain("validation_request_id = r.id");
    expect(sql).toMatch(/FROM faq_ai_requests r WHERE r\.organization_id = \$3 AND r\.id = \$4/);
    // The same row, unchanged since, and still a version somebody can see.
    expect(sql).toContain("AND v.organization_id = r.organization_id");
    expect(sql).toContain("AND v.id = r.version_id");
    expect(sql).toContain("AND v.updated_at = r.version_updated_at");
    expect(sql).toContain("AND v.state IN ('draft', 'in_review', 'published')");
    expect(params).toEqual(["findings", JSON.stringify(json), ORG, REQUEST]);
  });

  it("leaves the version's own time of change alone, and never touches the item", async () => {
    await writeFaqVersionValidation(db, {
      organizationId: ORG,
      requestId: REQUEST,
      state: "consistent",
      json: { compared: 0, findings: [] },
    });
    const { sql } = sent();
    const assignments = sql.slice(sql.indexOf(" SET ") + 5, sql.indexOf(" FROM "));
    expect(assignments).not.toMatch(/\bupdated_at\b/);
    expect(sql).not.toMatch(/\bfaq_items\b/);
    expect(sql).not.toMatch(/\brevision\b/);
  });

  it("a version that changed since, or is gone: nothing is written", async () => {
    expect(
      await writeFaqVersionValidation(db, {
        organizationId: ORG,
        requestId: REQUEST,
        state: "consistent",
        json: { compared: 0, findings: [] },
      }),
    ).toBe(false);
  });
});

describe("a version's validation in the statements of the versions", () => {
  const fields = {
    question: "What are your opening hours?",
    questionKey: "what are your opening hours?",
    answer: "We open at nine.",
    category: null,
    keywords: [],
    sensitive: false,
  };

  it("a save of a draft clears the validation: the text it was about is gone", async () => {
    execute.mockResolvedValue({ rows: [{ id: VERSION }] });

    expect(await updateFaqDraftVersion(db, ORG, VERSION, fields)).toBe(true);

    const { sql } = sent();
    expect(sql).toMatch(/^UPDATE faq_item_versions SET /);
    for (const column of [
      "validation_state",
      "validation_json",
      "validated_at",
      "validation_request_id",
    ]) {
      expect(sql, column).toContain(`${column} = NULL`);
    }
    expect(sql).toContain("updated_at = now()");
    expect(sql).toMatch(/WHERE organization_id = \$\d+ AND id = \$\d+ AND state = 'draft'/);
  });

  it("a new version starts with none: the insert names no validation column", async () => {
    await insertFaqVersion(db, {
      id: VERSION,
      organizationId: ORG,
      itemId: ITEM,
      number: 2,
      state: "draft",
      fields,
      createdBy: { type: "user", id: USER_ID },
    });
    expect(sent().sql).not.toMatch(/validat/);
  });

  it("a version is read with its validation", async () => {
    const version = {
      id: VERSION,
      item_id: ITEM,
      organization_id: ORG,
      number: 1,
      state: "draft",
      question: "What are your opening hours?",
      question_key: "what are your opening hours?",
      answer: null,
      category: null,
      keywords: [],
      sensitive: false,
      created_by_type: "user",
      created_by_id: null,
      created_at: PG_TEXT,
      updated_at: PG_TEXT,
      submitted_at: null,
      submitted_by_type: null,
      submitted_by_id: null,
      published_at: null,
      published_by_type: null,
      published_by_id: null,
      validation_state: "consistent",
      validation_json: { compared: 2, findings: [] },
      validated_at: PG_TEXT,
      validation_request_id: REQUEST,
    };
    execute
      .mockResolvedValueOnce({
        rows: [
          {
            id: ITEM,
            organization_id: ORG,
            source: "form",
            archived_at: null,
            archived_by_type: null,
            archived_by_id: null,
            revision: 1,
            created_by_type: "user",
            created_by_id: null,
            created_at: PG_TEXT,
            updated_at: PG_TEXT,
            index_state: "not_indexed",
            index_request_id: null,
            index_requested_at: null,
            index_attempts: 0,
            index_error: null,
            indexed_version_id: null,
            indexed_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [version] });

    const view = await readFaqItem(db, ORG, ITEM);

    expect(sent(1).sql).toContain(
      "v.validation_state, v.validation_json, v.validated_at, v.validation_request_id",
    );
    expect(view!.pending).toMatchObject({
      validation_state: "consistent",
      validation_json: { compared: 2, findings: [] },
      validated_at: new Date(ISO),
      validation_request_id: REQUEST,
    });
  });

  it("a version never validated is read with the four empty", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [
          {
            id: ITEM,
            organization_id: ORG,
            source: "form",
            revision: 1,
            created_by_type: "user",
            created_at: PG_TEXT,
            updated_at: PG_TEXT,
            index_state: "not_indexed",
            index_attempts: 0,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: VERSION,
            item_id: ITEM,
            organization_id: ORG,
            number: 1,
            state: "draft",
            question: "What are your opening hours?",
            question_key: "what are your opening hours?",
            keywords: [],
            sensitive: false,
            created_by_type: "user",
            created_at: PG_TEXT,
            updated_at: PG_TEXT,
          },
        ],
      });

    const view = await readFaqItem(db, ORG, ITEM);

    expect(view!.pending).toMatchObject({
      validation_state: null,
      validation_json: null,
      validated_at: null,
      validation_request_id: null,
    });
  });
});

describe("what a suggestion reads of the organization", () => {
  it("readFaqOrganizationLocale: the organization's language, null when there is no such organization", async () => {
    execute.mockResolvedValueOnce({ rows: [{ locale: "en-GB" }] });
    expect(await readFaqOrganizationLocale(db, ORG)).toBe("en-GB");
    expect(sent().sql).toBe("SELECT locale FROM organizations WHERE id = $1");
    expect(sent().params).toEqual([ORG]);

    expect(await readFaqOrganizationLocale(db, ORG)).toBeNull();
    expect(await readFaqOrganizationLocale(db, "not-a-uuid")).toBeNull();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("listFaqActiveServices: the organization's active services, by name, up to the limit", async () => {
    execute.mockResolvedValue({
      rows: [
        { name: "Cut", duration_minutes: 30, price_amount: "45.50", currency: "BRL" },
        { name: "Evaluation", duration_minutes: 15, price_amount: null, currency: "BRL" },
      ],
    });

    const services = await listFaqActiveServices(db, ORG, 50);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT name, duration_minutes, price_amount, currency FROM services WHERE organization_id = $1 AND is_active = true ORDER BY name, id LIMIT $2",
    );
    expect(params).toEqual([ORG, 50]);
    expect(services).toEqual([
      { name: "Cut", duration_minutes: 30, price_amount: 45.5, currency: "BRL" },
      { name: "Evaluation", duration_minutes: 15, price_amount: null, currency: "BRL" },
    ]);
  });
});
