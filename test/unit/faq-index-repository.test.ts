/**
 * Unit — the statements of the FAQ repository that keep track of the search
 * copy (src/modules/faq/repository.ts): what each one sends to the database,
 * as text and parameters, and what it makes of the rows that come back. The
 * database handle is a recorder; the statements run against a real Postgres
 * in test/integration/faq-index-sync.test.ts.
 *
 * What matters here:
 *  - index bookkeeping never adds to `revision` and never changes
 *    `updated_at`;
 *  - every write is scoped by the organization and the item;
 *  - the sweep takes its rows with `FOR UPDATE SKIP LOCKED`;
 *  - the text of an unanswered search is erased in the same statement that
 *    makes the row `expired`.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  expireFaqUnanswered,
  faqOrganizationExists,
  findFaqItemByIndexRequest,
  listFaqIndexKeepIds,
  listFaqItemsPage,
  lockDueFaqIndexItems,
  lockFaqItemsBlock,
  publishedFaqVersionsOf,
  readFaqItem,
  setFaqIndexed,
  setFaqIndexFailed,
  setFaqIndexPending,
  setFaqNotIndexed,
  summarizeFaq,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e0000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e0001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099e0002";
const VERSION = "01890a5d-ac96-774b-bcce-b302099e0003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099e0004";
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

/** An item row as the driver hands it: dates as text. */
function itemRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 4,
    created_by_type: "user",
    created_by_id: null,
    created_at: PG_TEXT,
    updated_at: PG_TEXT,
    index_state: "pending",
    index_request_id: REQUEST,
    index_requested_at: PG_TEXT,
    index_attempts: 2,
    index_error: null,
    indexed_version_id: VERSION,
    indexed_at: PG_TEXT,
    asked_count: 0,
    last_asked_at: null,
    ...over,
  };
}

function versionRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: VERSION,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "published",
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: "We open at nine.",
    category: null,
    keywords: ["hours"],
    sensitive: false,
    created_by_type: "user",
    created_by_id: null,
    created_at: PG_TEXT,
    updated_at: PG_TEXT,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: PG_TEXT,
    published_by_type: "user",
    published_by_id: null,
    ...over,
  };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("the writes about the search copy", () => {
  const writes: ReadonlyArray<readonly [string, () => Promise<void>]> = [
    [
      "setFaqIndexPending",
      () =>
        setFaqIndexPending(db, {
          organizationId: ORG,
          itemId: ITEM,
          requestId: REQUEST,
          attempts: 1,
          requestedAt: null,
        }),
    ],
    ["setFaqIndexed", () => setFaqIndexed(db, ORG, ITEM, VERSION)],
    ["setFaqNotIndexed", () => setFaqNotIndexed(db, ORG, ITEM)],
    ["setFaqIndexFailed", () => setFaqIndexFailed(db, ORG, ITEM, "timeout")],
  ];

  for (const [name, run] of writes) {
    it(`${name} is one update of the item that leaves its revision and its time of change alone`, async () => {
      await run();

      expect(execute).toHaveBeenCalledTimes(1);
      const { sql, params } = sent();
      expect(sql).toMatch(/^UPDATE faq_items SET /);
      expect(sql).not.toMatch(/\brevision\b/);
      expect(sql).not.toMatch(/\bupdated_at\b/);
      // Scoped by the organization and the item, in that order, last.
      expect(sql).toMatch(/WHERE organization_id = \$\d+ AND id = \$\d+$/);
      expect(params.slice(-2)).toEqual([ORG, ITEM]);
    });
  }

  it("pending: the request, the attempts, the database's clock, and no error", async () => {
    await setFaqIndexPending(db, {
      organizationId: ORG,
      itemId: ITEM,
      requestId: REQUEST,
      attempts: 3,
      requestedAt: null,
    });

    const { sql, params } = sent();
    expect(sql).toContain("index_state = 'pending'");
    expect(sql).toContain("index_request_id = $1");
    expect(sql).toContain("index_requested_at = now()");
    expect(sql).toContain("index_attempts = $2");
    expect(sql).toContain("index_error = NULL");
    expect(params).toEqual([REQUEST, 3, ORG, ITEM]);
  });

  it("pending: the clock of the caller when it gives one", async () => {
    await setFaqIndexPending(db, {
      organizationId: ORG,
      itemId: ITEM,
      requestId: REQUEST,
      attempts: 2,
      requestedAt: new Date(ISO),
    });

    const { sql, params } = sent();
    expect(sql).toContain("index_requested_at = $2::timestamptz");
    expect(sql).not.toContain("now()");
    expect(params).toEqual([REQUEST, ISO, 2, ORG, ITEM]);
  });

  it("indexed: the version, since now, and no request awaited", async () => {
    await setFaqIndexed(db, ORG, ITEM, VERSION);
    const { sql, params } = sent();
    expect(sql).toContain("index_state = 'indexed'");
    expect(sql).toContain("indexed_version_id = $1");
    expect(sql).toContain("indexed_at = now()");
    expect(sql).toContain("index_error = NULL");
    expect(sql).toContain("index_request_id = NULL");
    expect(params).toEqual([VERSION, ORG, ITEM]);
  });

  it("not indexed: nothing held, no request awaited", async () => {
    await setFaqNotIndexed(db, ORG, ITEM);
    const { sql, params } = sent();
    expect(sql).toContain("index_state = 'not_indexed'");
    expect(sql).toContain("indexed_version_id = NULL");
    expect(sql).toContain("indexed_at = NULL");
    expect(sql).toContain("index_error = NULL");
    expect(sql).toContain("index_request_id = NULL");
    expect(params).toEqual([ORG, ITEM]);
  });

  it("failed: the code, no request awaited, and what the copy held stays on record", async () => {
    await setFaqIndexFailed(db, ORG, ITEM, "embedding_failed");
    const { sql, params } = sent();
    expect(sql).toContain("index_state = 'failed'");
    expect(sql).toContain("index_error = $1");
    expect(sql).toContain("index_request_id = NULL");
    expect(sql).not.toContain("indexed_version_id");
    expect(sql).not.toContain("indexed_at");
    expect(params).toEqual(["embedding_failed", ORG, ITEM]);
  });
});

describe("findFaqItemByIndexRequest", () => {
  it("looks for the organization's item that awaits this request, and locks it", async () => {
    execute.mockResolvedValue({ rows: [itemRow()] });

    const item = await findFaqItemByIndexRequest(db, ORG, REQUEST);

    const { sql, params } = sent();
    expect(sql).toMatch(/^SELECT .* FROM faq_items WHERE organization_id = \$1/);
    expect(sql).toContain("AND index_request_id = $2");
    expect(sql).toContain("AND index_state = 'pending'");
    expect(sql).toMatch(/FOR UPDATE$/);
    expect(params).toEqual([ORG, REQUEST]);
    expect(item).toMatchObject({
      id: ITEM,
      organization_id: ORG,
      revision: 4,
      index_state: "pending",
      index_request_id: REQUEST,
      index_attempts: 2,
      index_error: null,
      indexed_version_id: VERSION,
    });
    expect(item!.index_requested_at).toEqual(new Date(ISO));
    expect(item!.indexed_at).toEqual(new Date(ISO));
  });

  it("is null when no item awaits it", async () => {
    expect(await findFaqItemByIndexRequest(db, ORG, REQUEST)).toBeNull();
  });

  it("does not ask the database about a value that is not a uuid", async () => {
    expect(await findFaqItemByIndexRequest(db, ORG, "not-a-uuid")).toBeNull();
    expect(await findFaqItemByIndexRequest(db, "not-a-uuid", REQUEST)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("lockDueFaqIndexItems", () => {
  it("takes the oldest pending items sent before the time, skipping the locked ones", async () => {
    execute.mockResolvedValue({
      rows: [itemRow(), itemRow({ id: OTHER_ITEM, index_requested_at: null })],
    });

    const items = await lockDueFaqIndexItems(db, new Date(ISO), 100);

    const { sql, params } = sent();
    expect(sql).toContain("FROM faq_items WHERE index_state = 'pending'");
    expect(sql).toContain(
      "AND (index_requested_at IS NULL OR index_requested_at < $1::timestamptz)",
    );
    expect(sql).toContain("ORDER BY index_requested_at NULLS FIRST, id");
    expect(sql).toMatch(/LIMIT \$2 FOR UPDATE SKIP LOCKED$/);
    expect(params).toEqual([ISO, 100]);
    expect(items.map((item) => item.id)).toEqual([ITEM, OTHER_ITEM]);
    expect(items[1]!.index_requested_at).toBeNull();
  });
});

describe("lockFaqItemsBlock", () => {
  it("takes the organization's first items by id, locked", async () => {
    execute.mockResolvedValue({ rows: [itemRow()] });

    const items = await lockFaqItemsBlock(db, ORG, null, 200);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /FROM faq_items WHERE organization_id = \$1 ORDER BY id LIMIT \$2 FOR UPDATE$/,
    );
    expect(sql).not.toContain("SKIP LOCKED");
    expect(params).toEqual([ORG, 200]);
    expect(items).toHaveLength(1);
  });

  it("goes on after the last item of the block before", async () => {
    await lockFaqItemsBlock(db, ORG, ITEM, 200);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /WHERE organization_id = \$1 AND id > \$2 ORDER BY id LIMIT \$3 FOR UPDATE$/,
    );
    expect(params).toEqual([ORG, ITEM, 200]);
  });
});

describe("publishedFaqVersionsOf", () => {
  it("reads the published version of each item, by item", async () => {
    execute.mockResolvedValue({ rows: [versionRow()] });

    const found = await publishedFaqVersionsOf(db, [ITEM, OTHER_ITEM]);

    const { sql, params } = sent();
    expect(sql).toContain("FROM faq_item_versions WHERE item_id = ANY(ARRAY[$1, $2]::uuid[])");
    expect(sql).toMatch(/AND state = 'published'$/);
    expect(params).toEqual([ITEM, OTHER_ITEM]);
    expect([...found.keys()]).toEqual([ITEM]);
    expect(found.get(ITEM)).toMatchObject({ id: VERSION, state: "published", keywords: ["hours"] });
  });

  it("asks nothing for no item", async () => {
    expect((await publishedFaqVersionsOf(db, [])).size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("listFaqIndexKeepIds", () => {
  it("lists the items that are not archived and have a published version, by id", async () => {
    execute.mockResolvedValue({ rows: [{ id: ITEM }, { id: OTHER_ITEM }] });

    const ids = await listFaqIndexKeepIds(db, ORG, 2001);

    const { sql, params } = sent();
    expect(sql).toContain("FROM faq_items i JOIN faq_item_versions v");
    expect(sql).toContain("v.item_id = i.id AND v.organization_id = i.organization_id");
    expect(sql).toContain("v.state = 'published'");
    expect(sql).toContain("WHERE i.organization_id = $1 AND i.archived_at IS NULL");
    expect(sql).toMatch(/ORDER BY i\.id LIMIT \$2$/);
    expect(params).toEqual([ORG, 2001]);
    expect(ids).toEqual([ITEM, OTHER_ITEM]);
  });
});

describe("faqOrganizationExists", () => {
  it("says whether the organization is there", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    expect(await faqOrganizationExists(db, ORG)).toBe(true);
    expect(sent().params).toEqual([ORG]);
    expect(await faqOrganizationExists(db, ORG)).toBe(false);
    expect(await faqOrganizationExists(db, "not-a-uuid")).toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe("expireFaqUnanswered", () => {
  it("in one statement makes the old waiting rows expired and erases their text", async () => {
    execute.mockResolvedValue({ rows: [{ n: 3 }] });
    const before = new Date("2026-02-28T12:30:45.123Z");

    const erased = await expireFaqUnanswered(db, before, new Date(ISO));

    expect(erased).toBe(3);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // The status and the text change together: a waiting row always has its text.
    expect(sql).toContain(
      "UPDATE faq_unanswered SET status = 'expired', query_text = NULL, text_erased_at = $1::timestamptz",
    );
    expect(sql).toContain("WHERE status = 'waiting' AND created_at < $2::timestamptz");
    expect(sql).toMatch(/^WITH erased AS \(/);
    expect(sql).toMatch(/SELECT count\(\*\)::int AS n FROM erased$/);
    expect(params).toEqual([ISO, before.toISOString()]);
  });

  it("is zero when the database answers no row", async () => {
    expect(await expireFaqUnanswered(db, new Date(ISO), new Date(ISO))).toBe(0);
  });
});

describe("the reads that show the search copy", () => {
  it("an item is read with its place in the copy", async () => {
    execute
      .mockResolvedValueOnce({ rows: [itemRow({ index_state: "failed", index_error: "timeout" })] })
      .mockResolvedValueOnce({ rows: [versionRow()] });

    const view = await readFaqItem(db, ORG, ITEM, { forUpdate: true });

    const { sql } = sent(0);
    for (const column of [
      "index_state",
      "index_request_id",
      "index_requested_at",
      "index_attempts",
      "index_error",
      "indexed_version_id",
      "indexed_at",
    ]) {
      expect(sql, column).toContain(column);
    }
    expect(view!.item).toMatchObject({
      index_state: "failed",
      index_error: "timeout",
      index_attempts: 2,
      indexed_version_id: VERSION,
    });
  });

  it("a line of the list carries the item's state in the copy", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [
          {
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
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] });

    const page = await listFaqItemsPage(db, ORG, {}, { limit: 20, offset: 0 });

    expect(sent(0).sql).toContain("s.index_state");
    expect(sent(0).sql).toContain("i.index_state");
    expect(page.rows[0]!.index_state).toBe("indexed");
  });

  it("the summary counts what waits for the copy, what failed, and the searches that wait", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          draft: 1,
          in_review: 0,
          published: 4,
          archived: 2,
          with_pending_change: 1,
          pending_in_review: 0,
          index_pending: 3,
          index_failed: 1,
          unanswered_waiting: 6,
          usage_candidates: 0,
          validated: 0,
        },
      ],
    });

    const counts = await summarizeFaq(db, ORG);

    const { sql, params } = sent();
    expect(sql).toContain(
      "count(*) FILTER (WHERE s.index_state = 'pending')::int AS index_pending",
    );
    expect(sql).toContain("count(*) FILTER (WHERE s.index_state = 'failed')::int AS index_failed");
    expect(sql).toContain(
      "(SELECT count(*) FROM faq_unanswered u WHERE u.organization_id = $1 AND u.status = 'waiting')::int AS unanswered_waiting",
    );
    // The waiting line, the candidates, the items and the open findings of
    // the auditor are all the organization's.
    expect(params).toEqual([ORG, ORG, ORG, ORG]);
    expect(counts).toEqual({
      draft: 1,
      in_review: 0,
      published: 4,
      archived: 2,
      with_pending_change: 1,
      pending_in_review: 0,
      index_pending: 3,
      index_failed: 1,
      unanswered_waiting: 6,
      usage_candidates: 0,
      validated: 0,
    });
  });

  it("the summary of an organization with nothing is all zeros", async () => {
    expect(await summarizeFaq(db, ORG)).toEqual({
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
    });
  });
});
