/**
 * Unit — the statements of the FAQ repository about the triage of the
 * searches that found nothing (src/modules/faq/repository.ts): what each one
 * sends to the database, as text and parameters, and what it makes of the
 * rows that come back. The database handle is a recorder; the statements run
 * against a real Postgres in test/integration/faq-triage.test.ts.
 *
 * What matters here:
 *  - every statement of an organization is scoped by it;
 *  - a candidate is an item of source `usage` no version of which was ever
 *    published, archived or not, and the three statements that look for one
 *    say so in the same words;
 *  - the next search is taken and counted in one statement, with its row
 *    locked and a locked one skipped;
 *  - one UPDATE takes a search out of `waiting` and erases its text;
 *  - counting an asking leaves the item's revision and time of change alone;
 *  - the list is sorted by the last change or by the askings, and the
 *    summary counts the candidates and the validated items.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeFaqUnanswered,
  countFaqItemAsked,
  hasQueuedFaqAiRequest,
  listFaqItemsPage,
  listFaqTriageCandidates,
  listFaqTriageDueOrganizations,
  lockFaqTriageCandidate,
  lockFaqTriageCandidateByKey,
  lockWaitingFaqUnanswered,
  readFaqItem,
  summarizeFaq,
  takeNextFaqUnanswered,
  type FaqDbOrTx,
} from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099f7999";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f7001";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f7002";
const UNANSWERED = "01890a5d-ac96-774b-bcce-b302099f7003";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";

/** How every statement about a candidate says "never published". */
const NEVER_PUBLISHED = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM faq_item_versions p WHERE p.item_id = ${alias}.id AND p.organization_id = ${alias}.organization_id AND p.published_at IS NOT NULL)`;

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("hasQueuedFaqAiRequest", () => {
  it("says whether the organization has a request of the kind still on the queue", async () => {
    execute.mockResolvedValue({ rows: [{ ok: 1 }] });

    expect(await hasQueuedFaqAiRequest(db, ORG, "triage")).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT 1 AS ok FROM faq_ai_requests WHERE organization_id = $1 AND kind = $2 AND state = 'queued' LIMIT 1",
    );
    expect(params).toEqual([ORG, "triage"]);
  });

  it("is false when there is none", async () => {
    expect(await hasQueuedFaqAiRequest(db, ORG, "triage")).toBe(false);
  });
});

describe("listFaqTriageDueOrganizations", () => {
  const input = { maxAttempts: 2, perWindow: 300, windowSeconds: 86_400, limit: 100 };

  it("lists the organizations with a search to triage, none in flight and room in the day's limit", async () => {
    execute.mockResolvedValue({
      rows: [{ organization_id: ORG }, { organization_id: OTHER_ORG }],
    });

    expect(await listFaqTriageDueOrganizations(db, input)).toEqual([ORG, OTHER_ORG]);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // The searches that may still be sent: they wait, with their text, below the attempts.
    expect(sql).toContain(
      "FROM faq_unanswered WHERE status = 'waiting' AND query_text IS NOT NULL AND triage_attempts < $1 GROUP BY organization_id",
    );
    // No triage of the organization on the queue.
    expect(sql).toContain(
      "NOT EXISTS (SELECT 1 FROM faq_ai_requests q WHERE q.organization_id = w.organization_id AND q.kind = 'triage' AND q.state = 'queued')",
    );
    // Fewer than the limit in the window, by the database's clock.
    expect(sql).toContain(
      "(SELECT count(*) FROM faq_ai_requests d WHERE d.organization_id = w.organization_id AND d.kind = 'triage' AND d.created_at > now() - make_interval(secs => $2)) < $3",
    );
    // The one whose search waits longest first; bounded.
    expect(sql).toMatch(/ORDER BY w\.oldest, w\.organization_id LIMIT \$4$/);
    expect(params).toEqual([2, 86_400, 300, 100]);
  });

  it("locks nothing: each start locks its own organization", async () => {
    await listFaqTriageDueOrganizations(db, input);
    expect(sent().sql).not.toContain("FOR UPDATE");
  });
});

describe("takeNextFaqUnanswered", () => {
  it("takes the organization's next search and counts the attempt, in one statement", async () => {
    execute.mockResolvedValue({
      rows: [{ id: UNANSWERED, query_text: "Do you open on Sundays?", triage_attempts: 1 }],
    });

    const taken = await takeNextFaqUnanswered(db, ORG, 2);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // Fewest attempts first, then the oldest; its row locked, a locked one skipped.
    expect(sql).toMatch(
      /^WITH next AS \( SELECT id FROM faq_unanswered WHERE organization_id = \$1 AND status = 'waiting' AND query_text IS NOT NULL AND triage_attempts < \$2 ORDER BY triage_attempts, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED\)/,
    );
    expect(sql).toContain("UPDATE faq_unanswered u SET triage_attempts = u.triage_attempts + 1");
    expect(sql).toContain("WHERE u.id = next.id AND u.status = 'waiting'");
    expect(sql).toMatch(/RETURNING u\.id, u\.query_text, u\.triage_attempts$/);
    // It still waits, with its text.
    expect(sql).not.toContain("query_text = NULL");
    expect(sql).not.toContain("SET status");
    expect(params).toEqual([ORG, 2]);
    expect(taken).toEqual({
      id: UNANSWERED,
      query_text: "Do you open on Sundays?",
      triage_attempts: 1,
    });
  });

  it("is null when no search of the organization may be sent", async () => {
    expect(await takeNextFaqUnanswered(db, ORG, 2)).toBeNull();
  });

  it("does not ask the database about an organization id that is not a uuid", async () => {
    expect(await takeNextFaqUnanswered(db, "not-a-uuid", 2)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("listFaqTriageCandidates", () => {
  it("lists the organization's candidates, the most asked first, each with its head question", async () => {
    execute.mockResolvedValue({
      rows: [
        { item_id: ITEM, question: "Do you accept cards?" },
        { item_id: VERSION, question: "Is there parking?" },
      ],
    });

    const candidates = await listFaqTriageCandidates(db, ORG, 200);

    const { sql, params } = sent();
    expect(sql).toMatch(/^SELECT i\.id AS item_id, h\.question FROM faq_items i/);
    // The head version: the pending one; without one, the one with the highest number.
    expect(sql).toContain(
      "ORDER BY CASE WHEN v.state IN ('draft', 'in_review') THEN 0 WHEN v.state = 'published' THEN 1 ELSE 2 END, v.number DESC LIMIT 1",
    );
    expect(sql).toContain("WHERE i.organization_id = $1 AND i.source = 'usage'");
    expect(sql).toContain(NEVER_PUBLISHED("i"));
    // Archived candidates are candidates too: one that was discarded is not made again.
    expect(sql).not.toContain("archived_at IS NULL");
    expect(sql).toMatch(
      /ORDER BY i\.asked_count DESC, i\.last_asked_at DESC NULLS LAST, i\.id LIMIT \$2$/,
    );
    expect(params).toEqual([ORG, 200]);
    expect(candidates).toEqual([
      { item_id: ITEM, question: "Do you accept cards?" },
      { item_id: VERSION, question: "Is there parking?" },
    ]);
  });
});

describe("lockFaqTriageCandidate", () => {
  it("says whether the item is a candidate of the organization, and locks its row", async () => {
    execute.mockResolvedValue({ rows: [{ id: ITEM }] });

    expect(await lockFaqTriageCandidate(db, ORG, ITEM)).toBe(true);

    const { sql, params } = sent();
    expect(sql).toContain(
      "FROM faq_items i WHERE i.organization_id = $1 AND i.id = $2 AND i.source = 'usage'",
    );
    expect(sql).toContain(NEVER_PUBLISHED("i"));
    expect(sql).toMatch(/FOR UPDATE OF i$/);
    expect(params).toEqual([ORG, ITEM]);
  });

  it("is false for anything else, and asks nothing about a value that is not a uuid", async () => {
    expect(await lockFaqTriageCandidate(db, ORG, ITEM)).toBe(false);
    execute.mockClear();
    expect(await lockFaqTriageCandidate(db, ORG, "abc")).toBe(false);
    expect(await lockFaqTriageCandidate(db, "abc", ITEM)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("lockFaqTriageCandidateByKey", () => {
  it("finds the candidate whose head version asks that, a live one before an archived one", async () => {
    execute.mockResolvedValue({ rows: [{ id: ITEM }] });

    expect(await lockFaqTriageCandidateByKey(db, ORG, "do you accept cards?")).toBe(ITEM);

    const { sql, params } = sent();
    expect(sql).toContain(
      "FROM faq_item_versions v JOIN faq_items i ON i.id = v.item_id AND i.organization_id = v.organization_id",
    );
    expect(sql).toContain("WHERE v.organization_id = $1 AND v.question_key = $2");
    expect(sql).toContain("AND i.source = 'usage'");
    expect(sql).toContain(NEVER_PUBLISHED("i"));
    // Only the head version counts: what the candidate asks now.
    expect(sql).toContain("AND v.id = (SELECT h.id FROM faq_item_versions h");
    expect(sql).toMatch(
      /ORDER BY \(i\.archived_at IS NOT NULL\), i\.asked_count DESC, i\.id LIMIT 1 FOR UPDATE OF i$/,
    );
    expect(params).toEqual([ORG, "do you accept cards?"]);
  });

  it("is null when no candidate asks that", async () => {
    expect(await lockFaqTriageCandidateByKey(db, ORG, "is there parking?")).toBeNull();
  });
});

describe("countFaqItemAsked", () => {
  it("adds one asking, now, and leaves the revision and the time of change alone", async () => {
    await countFaqItemAsked(db, ORG, ITEM);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_items SET asked_count = asked_count + 1, last_asked_at = now() WHERE organization_id = $1 AND id = $2",
    );
    expect(sql).not.toContain("revision");
    expect(sql).not.toContain("updated_at");
    expect(params).toEqual([ORG, ITEM]);
  });
});

describe("lockWaitingFaqUnanswered", () => {
  it("locks the organization's search while it waits", async () => {
    execute.mockResolvedValue({ rows: [{ id: UNANSWERED }] });

    expect(await lockWaitingFaqUnanswered(db, ORG, UNANSWERED)).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id FROM faq_unanswered WHERE organization_id = $1 AND id = $2 AND status = 'waiting' FOR UPDATE",
    );
    expect(params).toEqual([ORG, UNANSWERED]);
  });

  it("is false for one that no longer waits, or is not there", async () => {
    expect(await lockWaitingFaqUnanswered(db, ORG, UNANSWERED)).toBe(false);
    execute.mockClear();
    expect(await lockWaitingFaqUnanswered(db, ORG, "abc")).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("closeFaqUnanswered", () => {
  it("in one UPDATE takes the search out of waiting and erases its text", async () => {
    execute.mockResolvedValue({ rows: [{ id: UNANSWERED }] });

    const closed = await closeFaqUnanswered(db, {
      organizationId: ORG,
      unansweredId: UNANSWERED,
      status: "matched",
      itemId: ITEM,
      discardReason: null,
    });

    expect(closed).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^UPDATE faq_unanswered SET status = \$1, query_text = NULL, text_erased_at = now\(\), item_id = \$2, discard_reason = \$3 WHERE organization_id = \$4 AND id = \$5 AND status = 'waiting' RETURNING id$/,
    );
    expect(params).toEqual(["matched", ITEM, null, ORG, UNANSWERED]);
  });

  it("a discard records its reason and no item", async () => {
    execute.mockResolvedValue({ rows: [{ id: UNANSWERED }] });
    await closeFaqUnanswered(db, {
      organizationId: ORG,
      unansweredId: UNANSWERED,
      status: "discarded",
      itemId: null,
      discardReason: "not_a_question",
    });
    expect(sent().params).toEqual(["discarded", null, "not_a_question", ORG, UNANSWERED]);
  });

  it("says so when the search did not wait any more", async () => {
    expect(
      await closeFaqUnanswered(db, {
        organizationId: ORG,
        unansweredId: UNANSWERED,
        status: "created",
        itemId: ITEM,
        discardReason: null,
      }),
    ).toBe(false);
  });
});

describe("what came from use, in the reads", () => {
  const listRow = {
    id: ITEM,
    organization_id: ORG,
    source: "usage",
    status: "in_review",
    has_pending_change: false,
    pending_state: "in_review",
    head_version_id: VERSION,
    question: "Do you accept cards?",
    category: null,
    sensitive: false,
    revision: 1,
    updated_at: PG_TEXT,
    index_state: "not_indexed",
    asked_count: 7,
    last_asked_at: PG_TEXT,
  };

  it("an item is read with how many times it was asked, and when last", async () => {
    execute
      .mockResolvedValueOnce({
        rows: [
          {
            id: ITEM,
            organization_id: ORG,
            source: "usage",
            archived_at: null,
            archived_by_type: null,
            archived_by_id: null,
            revision: 1,
            created_by_type: "system",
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
            asked_count: 7,
            last_asked_at: PG_TEXT,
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
            state: "in_review",
            question: "Do you accept cards?",
            question_key: "do you accept cards?",
            answer: null,
            category: null,
            keywords: [],
            sensitive: false,
            created_by_type: "system",
            created_by_id: null,
            created_at: PG_TEXT,
            updated_at: PG_TEXT,
            submitted_at: PG_TEXT,
            submitted_by_type: "system",
            submitted_by_id: null,
            published_at: null,
            published_by_type: null,
            published_by_id: null,
            validation_state: null,
            validation_json: null,
            validated_at: null,
            validation_request_id: null,
          },
        ],
      });

    const view = await readFaqItem(db, ORG, ITEM);

    expect(sent(0).sql).toContain("asked_count, last_asked_at");
    expect(view!.item).toMatchObject({ asked_count: 7, last_asked_at: new Date(ISO) });
  });

  it("an item nobody asked about has zero and no date", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...listRow, asked_count: 0, last_asked_at: null }] });
    execute.mockResolvedValueOnce({ rows: [{ n: 1 }] });

    const page = await listFaqItemsPage(db, ORG, {}, { limit: 20, offset: 0 });

    expect(page.rows[0]).toMatchObject({ asked_count: 0, last_asked_at: null });
  });

  it("a line of the list carries the askings, and the list keeps today's order by default", async () => {
    execute.mockResolvedValueOnce({ rows: [listRow] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });

    const page = await listFaqItemsPage(db, ORG, { source: "usage" }, { limit: 20, offset: 0 });

    const { sql } = sent(0);
    expect(sql).toContain("i.asked_count, i.last_asked_at");
    expect(sql).toContain("s.asked_count, s.last_asked_at");
    expect(sql).toMatch(/ORDER BY s\.updated_at DESC, s\.id DESC LIMIT \$\d+ OFFSET \$\d+$/);
    expect(page.rows[0]).toMatchObject({ asked_count: 7, last_asked_at: new Date(ISO) });

    // Asked for by name, it is the same order.
    execute.mockClear();
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });
    await listFaqItemsPage(db, ORG, { sort: "updated" }, { limit: 20, offset: 0 });
    expect(sent(0).sql).toMatch(
      /ORDER BY s\.updated_at DESC, s\.id DESC LIMIT \$\d+ OFFSET \$\d+$/,
    );
  });

  it("sorted by the askings: the most asked first, then the last asked, then the id", async () => {
    execute.mockResolvedValueOnce({ rows: [listRow] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });

    await listFaqItemsPage(db, ORG, { sort: "asked" }, { limit: 20, offset: 0 });

    expect(sent(0).sql).toMatch(
      /ORDER BY s\.asked_count DESC, s\.last_asked_at DESC NULLS LAST, s\.id LIMIT \$\d+ OFFSET \$\d+$/,
    );
    // The order is not a filter: the count is of the same items.
    expect(sent(1).sql).not.toContain("ORDER BY s.");
  });

  it("the summary counts the candidates and the items validated as consistent", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          draft: 1,
          in_review: 3,
          published: 4,
          archived: 2,
          with_pending_change: 1,
          pending_in_review: 3,
          index_pending: 0,
          index_failed: 0,
          unanswered_waiting: 6,
          usage_candidates: 3,
          validated: 2,
        },
      ],
    });

    const counts = await summarizeFaq(db, ORG);

    const { sql, params } = sent();
    // Not archived, with a published version whose last validation found
    // nothing, and in no open finding of the auditor that says it contradicts
    // another item (test/unit/faq-audit-repository.test.ts).
    expect(sql).toContain(
      "count(*) FILTER (WHERE s.status = 'published' AND s.published_validation_state = 'consistent' AND oc.item_id IS NULL)::int AS validated",
    );
    expect(sql).toContain("pub.validation_state AS published_validation_state");
    // From use, never published, not archived.
    expect(sql).toContain(
      `(SELECT count(*) FROM faq_items c WHERE c.organization_id = $2 AND c.source = 'usage' AND c.archived_at IS NULL AND ${NEVER_PUBLISHED("c")})::int AS usage_candidates`,
    );
    expect(params).toEqual([ORG, ORG, ORG, ORG]);
    expect(counts).toMatchObject({ usage_candidates: 3, validated: 2, unanswered_waiting: 6 });
  });

  it("the summary of an organization with nothing has zero of both", async () => {
    expect(await summarizeFaq(db, ORG)).toMatchObject({ usage_candidates: 0, validated: 0 });
  });
});
