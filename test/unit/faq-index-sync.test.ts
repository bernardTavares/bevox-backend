/**
 * Unit — the synchronization of the search copy the harness keeps of the
 * published FAQ items (src/modules/faq/index-sync.ts): what the copy should
 * hold for an item, the mark an item gets inside a write's transaction, the
 * enqueue after the commit, the results of the harness, the sweep, and the
 * two resyncs.
 *
 * The repository is replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store back
 * when it fails, the queue by a stand-in, and the logger and the audit trail
 * by recorders. The statements themselves are checked in
 * test/unit/faq-index-repository.test.ts, and all of it against a real
 * Postgres and Redis in test/integration/faq-index-sync.test.ts.
 *
 * The requests that call a model (`ai-requests.ts`) are replaced too: here
 * only the handing over is checked, of a result of theirs, of their deadline
 * in the sweep and of the triages the sweep starts. What they do is in
 * test/unit/faq-ai-requests.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in the question
 * and the answer of every item, and no log line or audit event may carry it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  knowledgeRequestSchema,
  type KnowledgeRequest,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqItemRow, FaqVersionRow } from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

const h = vi.hoisted(() => ({
  items: new Map<string, FaqItemRow>(),
  published: new Map<string, FaqVersionRow>(),
  organizations: new Set<string>(),
  audit: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** What happened, in order: transactions and jobs put on the queue. */
  events: [] as string[],
  expire: [] as Array<{ before: Date; now: Date }>,
  erasable: 0,
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  log: vi.fn(),
  add: vi.fn(),
  waitUntilReady: vi.fn(),
  ready: true,
  /** The three functions of the requests that call a model. */
  applyAiResult: vi.fn(),
  closeOverdueAiRequests: vi.fn(),
  startDueTriages: vi.fn(),
  env: {
    FAQ_INDEX_ENABLED: true,
    FAQ_INDEX_RETRY_SECONDS: 120,
    FAQ_INDEX_MAX_ATTEMPTS: 5,
    FAQ_UNANSWERED_TEXT_HOURS: 24,
  },
}));

/** The time the stand-in database gives when a statement says `now()`. */
const DB_NOW = new Date("2026-03-01T12:00:00.000Z");

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => h.log(level, ...args)]),
    ),
}));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_db: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.audit.push({ event, author });
  },
}));
vi.mock("@/lib/queues.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKnowledgeRequestsQueue: () => ({ add: h.add, waitUntilReady: h.waitUntilReady }),
  knowledgeRequestsQueueReady: () => h.ready,
}));
vi.mock("@/modules/faq/ai-requests.js", () => ({
  applyAiResult: (...args: unknown[]) => h.applyAiResult(...args),
  closeOverdueAiRequests: (now: Date) => h.closeOverdueAiRequests(now),
  startDueTriages: (...args: unknown[]) => h.startDueTriages(...args),
}));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const items = new Map([...h.items].map(([id, row]) => [id, { ...row }]));
      const audit = [...h.audit];
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.items.clear();
        for (const [id, row] of items) h.items.set(id, row);
        h.audit.length = 0;
        h.audit.push(...audit);
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/modules/faq/repository.js", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const fail = (name: string) => {
    if (h.failing === name) {
      h.failing = null;
      throw new Error(`the database is not there (${name})`);
    }
  };
  const row = (organizationId: string, itemId: string): FaqItemRow => {
    const found = h.items.get(itemId);
    if (!found || found.organization_id !== organizationId) throw new Error("no such item");
    return found;
  };
  const byId = (a: FaqItemRow, b: FaqItemRow) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    isFaqId: (value: unknown) => typeof value === "string" && UUID.test(value),
    readFaqItem: async (_db: unknown, organizationId: string, itemId: string) => {
      fail("readFaqItem");
      const item = h.items.get(itemId);
      if (!item || item.organization_id !== organizationId) return null;
      const published = h.published.get(itemId) ?? null;
      return { item: { ...item }, published, pending: null, latest: published };
    },
    setFaqIndexPending: async (
      _db: unknown,
      v: {
        organizationId: string;
        itemId: string;
        requestId: string;
        attempts: number;
        requestedAt: Date | null;
      },
    ) => {
      fail("setFaqIndexPending");
      const item = row(v.organizationId, v.itemId);
      item.index_state = "pending";
      item.index_request_id = v.requestId;
      item.index_requested_at = v.requestedAt ?? DB_NOW;
      item.index_attempts = v.attempts;
      item.index_error = null;
    },
    setFaqIndexed: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
      versionId: string | null,
    ) => {
      fail("setFaqIndexed");
      const item = row(organizationId, itemId);
      item.index_state = "indexed";
      item.indexed_version_id = versionId;
      item.indexed_at = DB_NOW;
      item.index_error = null;
      item.index_request_id = null;
    },
    setFaqNotIndexed: async (_db: unknown, organizationId: string, itemId: string) => {
      const item = row(organizationId, itemId);
      item.index_state = "not_indexed";
      item.indexed_version_id = null;
      item.indexed_at = null;
      item.index_error = null;
      item.index_request_id = null;
    },
    setFaqIndexFailed: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
      error: string,
    ) => {
      const item = row(organizationId, itemId);
      item.index_state = "failed";
      item.index_error = error;
      item.index_request_id = null;
    },
    findFaqItemByIndexRequest: async (_db: unknown, organizationId: string, requestId: string) => {
      fail("findFaqItemByIndexRequest");
      for (const item of h.items.values()) {
        if (
          item.organization_id === organizationId &&
          item.index_request_id === requestId &&
          item.index_state === "pending"
        ) {
          return { ...item };
        }
      }
      return null;
    },
    lockDueFaqIndexItems: async (_db: unknown, before: Date, limit: number) => {
      fail("lockDueFaqIndexItems");
      return [...h.items.values()]
        .filter(
          (item) =>
            item.index_state === "pending" &&
            (item.index_requested_at === null ||
              item.index_requested_at.getTime() < before.getTime()),
        )
        .sort(byId)
        .slice(0, limit)
        .map((item) => ({ ...item }));
    },
    lockFaqItemsBlock: async (
      _db: unknown,
      organizationId: string,
      afterId: string | null,
      limit: number,
    ) => {
      // The first block is let through when only a later one is to fail.
      if (afterId !== null) fail("lockFaqItemsBlock:next");
      fail("lockFaqItemsBlock");
      return [...h.items.values()]
        .filter(
          (item) =>
            item.organization_id === organizationId && (afterId === null || item.id > afterId),
        )
        .sort(byId)
        .slice(0, limit)
        .map((item) => ({ ...item }));
    },
    publishedFaqVersionsOf: async (_db: unknown, itemIds: readonly string[]) => {
      const found = new Map<string, FaqVersionRow>();
      for (const id of itemIds) {
        const version = h.published.get(id);
        if (version) found.set(id, version);
      }
      return found;
    },
    listFaqIndexKeepIds: async (_db: unknown, organizationId: string, limit: number) =>
      [...h.items.values()]
        .filter(
          (item) =>
            item.organization_id === organizationId &&
            item.archived_at === null &&
            h.published.has(item.id),
        )
        .sort(byId)
        .slice(0, limit)
        .map((item) => item.id),
    faqOrganizationExists: async (_db: unknown, organizationId: string) =>
      h.organizations.has(organizationId),
    expireFaqUnanswered: async (_db: unknown, before: Date, now: Date) => {
      fail("expireFaqUnanswered");
      h.expire.push({ before, now });
      return h.erasable;
    },
  };
});

import {
  __resetIndexEnqueueForTests,
  applyIndexResult,
  desiredIndexOp,
  enqueueIndexRequest,
  FAQ_RESYNC_BLOCK_SIZE,
  FAQ_SWEEP_BATCH_SIZE,
  FAQ_SWEEP_MAX_BATCHES,
  INDEX_ENQUEUE_PAUSE_MS,
  INDEX_ENQUEUE_WAIT_MS,
  markIndexPending,
  resyncAll,
  resyncItem,
  runFaqSweep,
  type FaqIndexState,
} from "@/modules/faq/index-sync.js";
import { getDb } from "@/db/client.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099b0000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099b0999";
const ITEM = "01890a5d-ac96-774b-bcce-b302099b0001";
const V1 = "01890a5d-ac96-774b-bcce-b302099b0002";
const V2 = "01890a5d-ac96-774b-bcce-b302099b0003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099b0004";
const OLD_REQUEST = "01890a5d-ac96-774b-bcce-b302099b0005";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099b0006";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099b0007";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-opening-hours-91c4";
const QUESTION = `What are your opening hours? ${MARKER}`;
const ANSWER = `We open at nine. ${MARKER}`;
const CREATED = new Date("2026-02-01T08:00:00.000Z");
const UPDATED = new Date("2026-02-02T09:30:00.000Z");
const NOW = new Date("2026-03-01T12:10:00.000Z");

const SYSTEM: AuditAuthor = { kind: "system" };
const STAFF: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_support" };

function callerOf(
  role: "operator" | "admin",
  author: AuditAuthor = { kind: "user", userId: USER_ID },
  reason: string | null = null,
): FaqCaller {
  return {
    author,
    reason,
    atLeast: (minimum) => role === "admin" || minimum === "operator",
  };
}

/** The n-th item id of a seeded list, in id order. */
const itemId = (n: number) => `01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;

function seedItem(over: Partial<FaqItemRow> = {}): FaqItemRow {
  const item: FaqItemRow = {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 4,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: UPDATED,
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
    ...over,
  };
  h.items.set(item.id, item);
  return item;
}

function seedPublished(item: string = ITEM, over: Partial<FaqVersionRow> = {}): FaqVersionRow {
  const version: FaqVersionRow = {
    id: V1,
    item_id: item,
    organization_id: ORG,
    number: 1,
    state: "published",
    question: QUESTION,
    question_key: QUESTION.toLowerCase(),
    answer: ANSWER,
    category: "Hours",
    keywords: ["hours", "open"],
    sensitive: true,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: CREATED,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: CREATED,
    published_by_type: "user",
    published_by_id: USER_ID,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    ...over,
  };
  h.published.set(item, version);
  return version;
}

/** An item waiting for the result of `REQUEST`, sent `secondsAgo` before `NOW`. */
function seedPending(secondsAgo: number, over: Partial<FaqItemRow> = {}): FaqItemRow {
  return seedItem({
    index_state: "pending",
    index_request_id: REQUEST,
    index_requested_at: new Date(NOW.getTime() - secondsAgo * 1000),
    index_attempts: 1,
    ...over,
  });
}

const stored = (id: string = ITEM) => h.items.get(id)!;

function done(
  kind: "index.upsert" | "index.delete" | "index.reconcile",
  result: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  return {
    request_id: REQUEST,
    organization_id: ORG,
    kind,
    status: "done",
    result,
    ...over,
  };
}

function failed(code: string, over: Record<string, unknown> = {}) {
  return {
    request_id: REQUEST,
    organization_id: ORG,
    kind: "index.upsert",
    status: "failed",
    error: { code, message: "The embedding could not be computed." },
    ...over,
  };
}

/** The jobs put on the queue: name, data and options. */
function jobs(): Array<{ name: string; data: KnowledgeRequest; opts: Record<string, unknown> }> {
  return h.add.mock.calls.map(([name, data, opts]) => ({
    name: name as string,
    data: data as KnowledgeRequest,
    opts: opts as Record<string, unknown>,
  }));
}

/** Everything the logger received, errors included, as one text. */
function everythingLogged(): string {
  const seen = new Set<unknown>();
  const text = (value: unknown): string => {
    if (value instanceof Error) {
      if (seen.has(value)) return "";
      seen.add(value);
      return [value.name, value.message, value.stack ?? "", text(value.cause)].join("\n");
    }
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "";
      seen.add(value);
      return Object.entries(value)
        .map(([key, item]) => `${key}=${text(item)}`)
        .join("\n");
    }
    return String(value);
  };
  return h.log.mock.calls.map((call) => call.map(text).join("\n")).join("\n");
}

async function rejection(promise: Promise<unknown>): Promise<{
  name?: string;
  code?: string;
  httpStatus?: number;
  details?: Record<string, unknown>;
  message?: string;
}> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as { code?: string },
  );
}

beforeEach(() => {
  h.items.clear();
  h.published.clear();
  h.organizations.clear();
  h.organizations.add(ORG);
  h.audit.length = 0;
  h.events.length = 0;
  h.expire.length = 0;
  h.erasable = 0;
  h.failing = null;
  h.ready = true;
  h.log.mockReset();
  h.add.mockReset();
  h.add.mockImplementation(async (name: string) => {
    h.events.push(`add:${name}`);
    return { id: "job" };
  });
  h.waitUntilReady.mockReset();
  h.waitUntilReady.mockResolvedValue(undefined);
  h.applyAiResult.mockReset();
  h.applyAiResult.mockResolvedValue("applied");
  h.closeOverdueAiRequests.mockReset();
  h.closeOverdueAiRequests.mockResolvedValue(0);
  h.startDueTriages.mockReset();
  h.startDueTriages.mockResolvedValue(0);
  h.env.FAQ_INDEX_ENABLED = true;
  h.env.FAQ_INDEX_RETRY_SECONDS = 120;
  h.env.FAQ_INDEX_MAX_ATTEMPTS = 5;
  h.env.FAQ_UNANSWERED_TEXT_HOURS = 24;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- What the copy should hold -----

describe("desiredIndexOp", () => {
  const P = V1;
  const X = V2;
  // archived, published version, version the copy holds, state, what to send.
  const table: ReadonlyArray<
    readonly [boolean, string | null, string | null, FaqIndexState, "upsert" | "delete" | "none"]
  > = [
    // Not archived, with a published version: the copy should hold it, whatever it holds now.
    [false, P, null, "not_indexed", "upsert"],
    [false, P, null, "pending", "upsert"],
    [false, P, null, "indexed", "upsert"],
    [false, P, null, "failed", "upsert"],
    [false, P, X, "not_indexed", "upsert"],
    [false, P, X, "pending", "upsert"],
    [false, P, X, "indexed", "upsert"],
    [false, P, X, "failed", "upsert"],
    // Not archived, nothing published: nothing to hold. Delete what the copy may hold.
    [false, null, null, "not_indexed", "none"],
    [false, null, null, "pending", "delete"],
    [false, null, null, "indexed", "delete"],
    [false, null, null, "failed", "delete"],
    [false, null, X, "not_indexed", "delete"],
    [false, null, X, "pending", "delete"],
    [false, null, X, "indexed", "delete"],
    [false, null, X, "failed", "delete"],
    // Archived, nothing published (what an archive leaves).
    [true, null, null, "not_indexed", "none"],
    [true, null, null, "pending", "delete"],
    [true, null, null, "indexed", "delete"],
    [true, null, null, "failed", "delete"],
    [true, null, X, "not_indexed", "delete"],
    [true, null, X, "pending", "delete"],
    [true, null, X, "indexed", "delete"],
    [true, null, X, "failed", "delete"],
    // Archived with a published version (which no action leaves): archived wins.
    [true, P, null, "not_indexed", "none"],
    [true, P, null, "pending", "delete"],
    [true, P, null, "indexed", "delete"],
    [true, P, null, "failed", "delete"],
    [true, P, X, "not_indexed", "delete"],
    [true, P, X, "pending", "delete"],
    [true, P, X, "indexed", "delete"],
    [true, P, X, "failed", "delete"],
  ];

  it("covers every combination", () => {
    expect(table).toHaveLength(2 * 2 * 2 * 4);
    const keys = table.map(([a, p, x, s]) => `${a}|${p !== null}|${x !== null}|${s}`);
    expect(new Set(keys).size).toBe(table.length);
  });

  for (const [archived, publishedVersionId, indexedVersionId, indexState, expected] of table) {
    const name = [
      archived ? "archived" : "not archived",
      publishedVersionId ? "published" : "nothing published",
      indexedVersionId ? "the copy holds a version" : "the copy holds none",
      indexState,
    ].join(", ");
    it(`${name}: ${expected}`, () => {
      expect(desiredIndexOp({ archived, publishedVersionId, indexedVersionId, indexState })).toBe(
        expected,
      );
    });
  }
});

// ----- The mark, inside the write's transaction -----

describe("markIndexPending", () => {
  it("a published item: pending with a new request id, and the request to send", async () => {
    seedItem();
    seedPublished();

    const request = await markIndexPending(getDb(), ORG, ITEM);

    expect(request).not.toBeNull();
    expect(request!.request_id).toMatch(UUID_V7);
    expect(request).toEqual({
      request_id: request!.request_id,
      organization_id: ORG,
      kind: "index.upsert",
      payload: {
        item_id: ITEM,
        version_id: V1,
        revision: 4,
        question: QUESTION,
        answer: ANSWER,
        keywords: ["hours", "open"],
        category: "Hours",
        sensitive: true,
      },
    });
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(true);
    expect(stored()).toMatchObject({
      index_state: "pending",
      index_request_id: request!.request_id,
      index_requested_at: DB_NOW,
      index_attempts: 1,
      index_error: null,
    });
  });

  it("is not a write to the item: the revision and the time of change stay", async () => {
    seedItem({ index_state: "failed", index_error: "store_failed", index_attempts: 3 });
    seedPublished();

    await markIndexPending(getDb(), ORG, ITEM);

    expect(stored().revision).toBe(4);
    expect(stored().updated_at).toEqual(UPDATED);
    expect(stored()).toMatchObject({
      index_state: "pending",
      index_error: null,
      index_attempts: 1,
    });
    expect(h.audit).toEqual([]);
  });

  it("a category that is absent travels as null, and no keyword as an empty list", async () => {
    seedItem();
    seedPublished(ITEM, { category: null, keywords: [], sensitive: false });

    const request = await markIndexPending(getDb(), ORG, ITEM);

    expect(request!.payload).toMatchObject({ category: null, keywords: [], sensitive: false });
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(true);
  });

  it("an archived item the copy holds: a delete with the item's revision", async () => {
    seedItem({
      archived_at: UPDATED,
      revision: 7,
      index_state: "indexed",
      indexed_version_id: V1,
      indexed_at: CREATED,
    });

    const request = await markIndexPending(getDb(), ORG, ITEM);

    expect(request).toEqual({
      request_id: request!.request_id,
      organization_id: ORG,
      kind: "index.delete",
      payload: { item_id: ITEM, revision: 7 },
    });
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(true);
    // What the copy holds is still on record until the result says it is gone.
    expect(stored()).toMatchObject({
      index_state: "pending",
      index_request_id: request!.request_id,
      indexed_version_id: V1,
    });
  });

  it("an unarchived item whose delete had failed: a delete again", async () => {
    seedItem({ index_state: "failed", index_error: "store_failed" });

    const request = await markIndexPending(getDb(), ORG, ITEM);

    expect(request!.kind).toBe("index.delete");
  });

  it("nothing to send: null, and the item is left as it is", async () => {
    const before = { ...seedItem() };

    expect(await markIndexPending(getDb(), ORG, ITEM)).toBeNull();

    expect(stored()).toEqual(before);
  });

  it("each mark has its own request id", async () => {
    seedItem();
    seedPublished();
    const first = await markIndexPending(getDb(), ORG, ITEM);
    const second = await markIndexPending(getDb(), ORG, ITEM);
    expect(second!.request_id).not.toBe(first!.request_id);
    expect(stored().index_request_id).toBe(second!.request_id);
  });

  it("with the synchronization off: null, and the item is not even read", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    const before = { ...seedItem() };
    seedPublished();
    h.failing = "readFaqItem";

    expect(await markIndexPending(getDb(), ORG, ITEM)).toBeNull();

    expect(stored()).toEqual(before);
    expect(h.failing).toBe("readFaqItem");
  });

  it("an item that is not the organization's: null", async () => {
    seedItem();
    seedPublished();
    expect(await markIndexPending(getDb(), OTHER_ORG, ITEM)).toBeNull();
    expect(stored().index_state).toBe("not_indexed");
  });

  it("a published version the contract does not take is not sent: failed, invalid_payload", async () => {
    seedItem();
    seedPublished(ITEM, { answer: null });

    expect(await markIndexPending(getDb(), ORG, ITEM)).toBeNull();

    expect(stored()).toMatchObject({
      index_state: "failed",
      index_error: "invalid_payload",
      index_request_id: null,
    });
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]!.author).toEqual(SYSTEM);
    expect(h.audit[0]!.event).toMatchObject({
      organizationId: ORG,
      entityType: "faq_item",
      entityId: ITEM,
      action: "faq.item_index_failed",
    });
    expect(h.audit[0]!.event.after).toMatchObject({
      index_state: "failed",
      error: "invalid_payload",
    });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(everythingLogged()).not.toContain(MARKER);
    expect(JSON.stringify(h.audit)).not.toContain(MARKER);
  });
});

// ----- The enqueue, after the commit -----

describe("enqueueIndexRequest", () => {
  const upsert: KnowledgeRequest = {
    request_id: REQUEST,
    organization_id: ORG,
    kind: "index.upsert",
    payload: {
      item_id: ITEM,
      version_id: V1,
      revision: 4,
      question: QUESTION,
      answer: ANSWER,
      keywords: [],
      category: null,
      sensitive: false,
    },
  };
  const remove: KnowledgeRequest = {
    request_id: REQUEST,
    organization_id: ORG,
    kind: "index.delete",
    payload: { item_id: ITEM, revision: 5 },
  };
  const reconcile: KnowledgeRequest = {
    request_id: REQUEST,
    organization_id: ORG,
    kind: "index.reconcile",
    payload: { keep: [ITEM] },
  };

  it("puts the request on the queue: the kind as the job name, the contract's options", async () => {
    await enqueueIndexRequest(upsert);
    await enqueueIndexRequest(remove);

    expect(jobs()).toEqual([
      {
        name: "index.upsert",
        data: upsert,
        opts: {
          jobId: REQUEST,
          attempts: 3,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 86400 },
        },
      },
      {
        name: "index.delete",
        data: remove,
        opts: {
          jobId: REQUEST,
          attempts: 3,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 86400 },
        },
      },
    ]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it("a reconcile is tried once", async () => {
    await enqueueIndexRequest(reconcile);
    expect(jobs()[0]).toMatchObject({ name: "index.reconcile", opts: { attempts: 1 } });
  });

  it("a queue that refuses does not throw: one log line with the ids and the kind", async () => {
    h.add.mockRejectedValueOnce(new Error(`ERR job data too large: ${QUESTION}`));

    await expect(enqueueIndexRequest(upsert)).resolves.toBeUndefined();

    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("warn");
    expect(fields).toEqual({
      request_id: REQUEST,
      organization_id: ORG,
      kind: "index.upsert",
      item_id: ITEM,
      error: "Error",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a queue that does not answer is waited for about two seconds, not more", async () => {
    vi.useFakeTimers();
    h.ready = false;
    h.add.mockImplementation(() => new Promise(() => undefined));

    let settled = false;
    const waiting = enqueueIndexRequest(upsert).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;

    expect(INDEX_ENQUEUE_WAIT_MS).toBe(2000);
    expect(settled).toBe(true);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log.mock.calls[0]![1]).toEqual({
      request_id: REQUEST,
      organization_id: ORG,
      kind: "index.upsert",
      item_id: ITEM,
      error: "timeout",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("after a failure, while the queue is not connected, the next ones do not wait", async () => {
    vi.useFakeTimers();
    h.ready = false;
    h.add.mockImplementation(() => new Promise(() => undefined));
    const first = enqueueIndexRequest(upsert);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await first;
    expect(h.add).toHaveBeenCalledTimes(1);

    // Not attempted: nothing to wait for, and nothing piles up for a dead connection.
    await enqueueIndexRequest(remove);
    await enqueueIndexRequest(upsert);
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledTimes(3);
    expect(h.log.mock.calls[1]![1]).toMatchObject({
      request_id: REQUEST,
      kind: "index.delete",
      error: "queue_unreachable",
    });

    // The pause ends by itself.
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_PAUSE_MS);
    const again = enqueueIndexRequest(upsert);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await again;
    expect(h.add).toHaveBeenCalledTimes(2);
  });

  it("a queue that is connected again is used at once", async () => {
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));
    await enqueueIndexRequest(upsert);
    expect(h.add).toHaveBeenCalledTimes(1);

    h.ready = true;
    await enqueueIndexRequest(remove);
    expect(h.add).toHaveBeenCalledTimes(2);
    expect(jobs()[1]!.name).toBe("index.delete");
  });

  it("a job that fails after the wait was given up is not an unhandled rejection", async () => {
    vi.useFakeTimers();
    h.ready = false;
    let fail: (err: Error) => void = () => undefined;
    h.add.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const waiting = enqueueIndexRequest(upsert);
    await vi.advanceTimersByTimeAsync(INDEX_ENQUEUE_WAIT_MS);
    await waiting;

    fail(new Error("Connection is closed."));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.log).toHaveBeenCalledTimes(1);
  });
});

// ----- The harness's answer -----

describe("applyIndexResult", () => {
  it("an upsert that was done: indexed, with the version the request carried", async () => {
    seedPending(10, { indexed_version_id: null });
    seedPublished(ITEM, { id: V2 });

    const outcome = await applyIndexResult(
      done("index.upsert", {
        item_id: ITEM,
        version_id: V2,
        chunks: 1,
        reembedded: true,
        applied: true,
      }),
    );

    expect(outcome).toBe("applied");
    expect(stored()).toMatchObject({
      index_state: "indexed",
      indexed_version_id: V2,
      indexed_at: DB_NOW,
      index_error: null,
      index_request_id: null,
      revision: 4,
      updated_at: UPDATED,
    });
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]!.author).toEqual(SYSTEM);
    expect(h.audit[0]!.event).toEqual({
      organizationId: ORG,
      entityType: "faq_item",
      entityId: ITEM,
      action: "faq.item_indexed",
      before: { index_state: "pending", indexed_version_id: null },
      after: {
        index_state: "indexed",
        indexed_version_id: V2,
        request_id: REQUEST,
        revision: 4,
      },
    });
    expect(h.events).toEqual(["begin", "commit"]);
  });

  it("reads only what it needs: a result with more keys, or fewer, is still applied", async () => {
    seedPending(10);
    seedPublished();

    // A later harness added a key, and this one left `version_id` out.
    const outcome = await applyIndexResult(
      done("index.upsert", { item_id: ITEM, tokens: 12, nested: { more: true } }),
    );

    expect(outcome).toBe("applied");
    // Without a version in the result: the item's published version.
    expect(stored()).toMatchObject({ index_state: "indexed", indexed_version_id: V1 });
  });

  it("a delete that was done: nothing indexed any more", async () => {
    seedPending(10, {
      archived_at: UPDATED,
      indexed_version_id: V1,
      indexed_at: CREATED,
      index_error: null,
    });

    const outcome = await applyIndexResult(
      done("index.delete", { item_id: ITEM, deleted: true, applied: true }),
    );

    expect(outcome).toBe("applied");
    expect(stored()).toMatchObject({
      index_state: "not_indexed",
      indexed_version_id: null,
      indexed_at: null,
      index_error: null,
      index_request_id: null,
      revision: 4,
    });
    expect(h.audit[0]!.author).toEqual(SYSTEM);
    expect(h.audit[0]!.event).toMatchObject({
      entityType: "faq_item",
      entityId: ITEM,
      action: "faq.item_unindexed",
      before: { index_state: "pending", indexed_version_id: V1 },
      after: { index_state: "not_indexed", indexed_version_id: null, request_id: REQUEST },
    });
  });

  it("a result of a request that is not the item's current one is stale: nothing changes", async () => {
    const before = { ...seedPending(10) };
    seedPublished();

    const outcome = await applyIndexResult(
      done(
        "index.upsert",
        { item_id: ITEM, version_id: V1, applied: true },
        { request_id: OLD_REQUEST },
      ),
    );

    expect(outcome).toBe("stale");
    expect(stored()).toEqual(before);
    expect(h.audit).toEqual([]);
  });

  it("the same result twice: the second one is stale", async () => {
    seedPending(10);
    seedPublished();
    const result = done("index.upsert", { item_id: ITEM, version_id: V1, applied: true });

    expect(await applyIndexResult(result)).toBe("applied");
    const after = { ...stored() };
    expect(await applyIndexResult(result)).toBe("stale");

    expect(stored()).toEqual(after);
    expect(h.audit).toHaveLength(1);
  });

  it("a result that names another organization is stale", async () => {
    const before = { ...seedPending(10) };
    h.organizations.add(OTHER_ORG);

    const outcome = await applyIndexResult(
      done("index.upsert", { item_id: ITEM, applied: true }, { organization_id: OTHER_ORG }),
    );

    expect(outcome).toBe("stale");
    expect(stored()).toEqual(before);
  });

  for (const code of ["invalid_payload", "embedding_failed", "store_failed", "internal"] as const) {
    it(`a failed result leaves the item failed with ${code}`, async () => {
      seedPending(10, { indexed_version_id: V1, indexed_at: CREATED });

      expect(await applyIndexResult(failed(code))).toBe("applied");

      expect(stored()).toMatchObject({
        index_state: "failed",
        index_error: code,
        index_request_id: null,
        // What the copy was last known to hold stays on record.
        indexed_version_id: V1,
        indexed_at: CREATED,
        revision: 4,
      });
      expect(h.audit).toHaveLength(1);
      expect(h.audit[0]!.author).toEqual(SYSTEM);
      expect(h.audit[0]!.event).toMatchObject({
        entityType: "faq_item",
        entityId: ITEM,
        action: "faq.item_index_failed",
        after: { index_state: "failed", error: code, request_id: REQUEST, kind: "index.upsert" },
      });
    });
  }

  // The two codes of a model call are not codes of an index request. One that
  // comes anyway is the harness's own mistake, and the item says so.
  for (const code of ["llm_failed", "llm_invalid_output"] as const) {
    it(`a failed index result with ${code} leaves the item failed with internal`, async () => {
      seedPending(10);

      expect(await applyIndexResult(failed(code))).toBe("applied");

      expect(stored()).toMatchObject({
        index_state: "failed",
        index_error: "internal",
        index_request_id: null,
      });
      expect(h.audit[0]!.event).toMatchObject({
        action: "faq.item_index_failed",
        after: { index_state: "failed", error: "internal", request_id: REQUEST },
      });
    });
  }

  for (const kind of ["index.upsert", "index.delete"] as const) {
    it(`a done ${kind} that was not applied is failed, superseded`, async () => {
      seedPending(10);
      seedPublished();

      expect(await applyIndexResult(done(kind, { item_id: ITEM, applied: false }))).toBe("applied");

      expect(stored()).toMatchObject({
        index_state: "failed",
        index_error: "superseded",
        index_request_id: null,
      });
      expect(h.audit[0]!.event).toMatchObject({
        action: "faq.item_index_failed",
        after: { index_state: "failed", error: "superseded", kind },
      });
    });
  }

  it("a reconcile that was done is recorded on the organization, with the count", async () => {
    const outcome = await applyIndexResult(done("index.reconcile", { deleted: 3 }));

    expect(outcome).toBe("applied");
    expect(h.audit).toEqual([
      {
        author: SYSTEM,
        event: {
          organizationId: ORG,
          entityType: "faq_index",
          entityId: ORG,
          action: "faq.index_reconciled",
          after: { request_id: REQUEST, deleted: 3 },
        },
      },
    ]);
  });

  it("a reconcile that failed is recorded with its code", async () => {
    const outcome = await applyIndexResult(failed("store_failed", { kind: "index.reconcile" }));

    expect(outcome).toBe("applied");
    expect(h.audit).toEqual([
      {
        author: SYSTEM,
        event: {
          organizationId: ORG,
          entityType: "faq_index",
          entityId: ORG,
          action: "faq.index_reconcile_failed",
          after: { request_id: REQUEST, error: "store_failed" },
        },
      },
    ]);
  });

  it("a reconcile result of an organization that does not exist is stale", async () => {
    const outcome = await applyIndexResult(
      done("index.reconcile", { deleted: 0 }, { organization_id: OTHER_ORG }),
    );
    expect(outcome).toBe("stale");
    expect(h.audit).toEqual([]);
  });

  const invalid: ReadonlyArray<readonly [string, unknown]> = [
    ["not an object", `a text with ${MARKER}`],
    ["null", null],
    ["no status", { request_id: REQUEST, organization_id: ORG, kind: "index.upsert" }],
    ["an unknown kind", done("index.rebuild" as "index.upsert", { note: MARKER })],
    ["a request id that is not a uuid", done("index.upsert", {}, { request_id: MARKER })],
    ["done without a result", { ...done("index.upsert", {}), result: undefined }],
    ["failed without an error", { ...failed("internal"), error: undefined }],
    ["an unknown error code", failed(MARKER)],
    ["an unknown key in the envelope", { ...done("index.upsert", {}), question: QUESTION }],
    [
      "done with an error",
      { ...done("index.upsert", {}), error: { code: "internal", message: MARKER } },
    ],
  ];
  for (const [name, raw] of invalid) {
    it(`drops a result outside the contract (${name}), with a log that has no content`, async () => {
      const before = { ...seedPending(10) };
      seedPublished();

      expect(await applyIndexResult(raw)).toBe("invalid");

      expect(stored()).toEqual(before);
      expect(h.audit).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.log).toHaveBeenCalledTimes(1);
      expect(h.log.mock.calls[0]![0]).toBe("warn");
      expect(everythingLogged()).not.toContain(MARKER);
      expect(everythingLogged()).not.toContain("opening hours");
    });
  }

  it("names the request in the log of a dropped result when it can be read", async () => {
    await applyIndexResult({ ...done("index.upsert", {}), extra: MARKER });
    expect(h.log.mock.calls[0]![1]).toMatchObject({
      request_id: REQUEST,
      organization_id: ORG,
      kind: "index.upsert",
    });
  });

  it("an unexpected error is thrown, and nothing is half applied", async () => {
    const before = { ...seedPending(10) };
    seedPublished();
    h.failing = "setFaqIndexed";

    await expect(
      applyIndexResult(done("index.upsert", { item_id: ITEM, version_id: V1, applied: true })),
    ).rejects.toThrow("the database is not there");

    expect(stored()).toEqual(before);
    expect(h.audit).toEqual([]);
    expect(h.events).toEqual(["begin", "rollback"]);
  });

  it("no audit event carries the question, the answer, the keywords or the category", async () => {
    seedPending(10);
    seedPublished();
    await applyIndexResult(done("index.upsert", { item_id: ITEM, version_id: V1, applied: true }));
    const recorded = JSON.stringify(h.audit);
    for (const content of [MARKER, "opening hours", "We open at nine", "Hours", "open"]) {
      expect(recorded).not.toContain(content);
    }
  });
});

// ----- The result of a task that calls a model -----

describe("applyIndexResult, the result of a task that calls a model (contract 1.4.0)", () => {
  const AI_KINDS = ["ai.suggest_answer", "ai.validate", "ai.triage"] as const;
  const usage = {
    input_tokens: 1200,
    output_tokens: 85,
    cost_usd_micros: 231,
    model: `example/model-${MARKER}`,
  };

  /** A result of one of the three kinds, with content everywhere content can be. */
  function aiResult(kind: (typeof AI_KINDS)[number], status: "done" | "failed") {
    const envelope = { request_id: REQUEST, organization_id: ORG, kind, status, usage };
    return status === "done"
      ? {
          ...envelope,
          result: {
            suggestion: ANSWER,
            question: QUESTION,
            missing: [MARKER],
            findings: [{ type: "overlap", item_id: ITEM, explanation: MARKER }],
          },
        }
      : { ...envelope, error: { code: "llm_failed", message: `The model failed. ${MARKER}` } };
  }

  for (const kind of AI_KINDS) {
    for (const status of ["done", "failed"] as const) {
      it(`hands a ${status} ${kind} over to the requests that call a model, as it was read`, async () => {
        // An item that awaits a request with the very same id is not touched.
        const before = { ...seedPending(10) };
        seedPublished();
        const result = aiResult(kind, status);

        expect(await applyIndexResult(result)).toBe("applied");

        expect(h.applyAiResult).toHaveBeenCalledTimes(1);
        expect(h.applyAiResult).toHaveBeenCalledWith(result);
        expect(stored()).toEqual(before);
        expect(h.audit).toEqual([]);
        // Nothing of its own: no transaction, no job, no log line.
        expect(h.events).toEqual([]);
        expect(h.add).not.toHaveBeenCalled();
        expect(h.log).not.toHaveBeenCalled();
      });
    }
  }

  for (const outcome of ["applied", "unknown", "already_closed", "unhandled"] as const) {
    it(`answers what became of it: ${outcome}`, async () => {
      h.applyAiResult.mockResolvedValue(outcome);
      expect(await applyIndexResult(aiResult("ai.validate", "done"))).toBe(outcome);
    });
  }

  it("does the same with the synchronization of the search copy off", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    expect(await applyIndexResult(aiResult("ai.suggest_answer", "done"))).toBe("applied");
    expect(h.applyAiResult).toHaveBeenCalledTimes(1);
    expect(h.audit).toEqual([]);
  });

  it("drops one outside the contract as any other result, and names its kind", async () => {
    const raw = { ...aiResult("ai.validate", "done"), question: QUESTION };

    expect(await applyIndexResult(raw)).toBe("invalid");

    expect(h.applyAiResult).not.toHaveBeenCalled();
    expect(h.audit).toEqual([]);
    expect(h.events).toEqual([]);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log.mock.calls[0]![0]).toBe("warn");
    expect(h.log.mock.calls[0]![1]).toMatchObject({
      request_id: REQUEST,
      organization_id: ORG,
      kind: "ai.validate",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("an unexpected error of theirs is thrown, for the queue to try the result again", async () => {
    h.applyAiResult.mockRejectedValue(new Error("the database is not there"));
    await expect(applyIndexResult(aiResult("ai.suggest_answer", "done"))).rejects.toThrow(
      "the database is not there",
    );
  });

  it("a result of the search copy never reaches them", async () => {
    seedPending(10);
    seedPublished();

    expect(
      await applyIndexResult(
        done("index.upsert", { item_id: ITEM, version_id: V1, applied: true }),
      ),
    ).toBe("applied");

    expect(h.applyAiResult).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ index_state: "indexed", indexed_version_id: V1 });
  });
});

// ----- The reconcile, confirmed -----

describe("applyIndexResult, a reconcile that was confirmed", () => {
  const RECONCILE = "01890a5d-ac96-774b-bcce-b302099b0aaa";
  const FIRST_ROUND = "01890a5d-ac96-774b-bcce-b302099b0bbb";

  /**
   * The organization as a resync of all of it left it: an item the copy
   * holds, one waiting for the first round's result, one published while the
   * reconcile was on its way (never sent in the first round), a draft, and an
   * archived item the copy still holds. And another organization's item.
   */
  function seedAfterFirstRound(): { toSend: string[]; draft: string; theirs: string } {
    seedItem({ id: itemId(1), index_state: "indexed", indexed_version_id: itemId(901) });
    seedPublished(itemId(1), { id: itemId(901) });
    seedItem({
      id: itemId(2),
      index_state: "pending",
      index_request_id: FIRST_ROUND,
      index_requested_at: DB_NOW,
      index_attempts: 1,
    });
    seedPublished(itemId(2), { id: itemId(902) });
    seedItem({ id: itemId(3) });
    seedPublished(itemId(3), { id: itemId(903) });
    seedItem({ id: itemId(4) });
    seedItem({
      id: itemId(5),
      archived_at: UPDATED,
      index_state: "failed",
      index_error: "store_failed",
      indexed_version_id: itemId(905),
    });
    seedItem({ id: itemId(6), organization_id: OTHER_ORG });
    seedPublished(itemId(6), { organization_id: OTHER_ORG });
    return {
      toSend: [itemId(1), itemId(2), itemId(3), itemId(5)],
      draft: itemId(4),
      theirs: itemId(6),
    };
  }

  const reconcileDone = (over: Record<string, unknown> = {}) =>
    done("index.reconcile", { deleted: 2 }, { request_id: RECONCILE, ...over });

  it("sends every item that has something to send again, each with a new request id", async () => {
    const s = seedAfterFirstRound();
    // What the audit trail held when each job went on the queue.
    const auditAtAdd: number[] = [];
    h.add.mockImplementation(async (name: string) => {
      auditAtAdd.push(h.audit.length);
      h.events.push(`add:${name}`);
      return { id: "job" };
    });

    expect(await applyIndexResult(reconcileDone())).toBe("applied");

    const sent = jobs();
    // The items, and no second reconcile.
    expect(sent.map((j) => j.name)).toEqual([
      "index.upsert",
      "index.upsert",
      "index.upsert",
      "index.delete",
    ]);
    expect(sent.map((j) => (j.data.payload as { item_id: string }).item_id)).toEqual(s.toSend);
    const ids = sent.map((j) => j.data.request_id);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      expect(id).toMatch(UUID_V7);
      expect([RECONCILE, FIRST_ROUND]).not.toContain(id);
    }
    for (const job of sent) {
      expect(knowledgeRequestSchema.safeParse(job.data).success).toBe(true);
      expect(job.data.organization_id).toBe(ORG);
      expect(job.opts).toMatchObject({ attempts: 3, jobId: job.data.request_id });
    }
    // The item published on the way, which the reconcile did not keep, is among them.
    expect(sent[2]!.data).toMatchObject({
      kind: "index.upsert",
      payload: { item_id: itemId(3), version_id: itemId(903), revision: 4 },
    });

    // Each item waits for its new request; nothing else about it moved.
    for (const [i, id] of s.toSend.entries()) {
      expect(stored(id)).toMatchObject({
        index_state: "pending",
        index_request_id: ids[i],
        index_attempts: 1,
        index_error: null,
        revision: 4,
        updated_at: UPDATED,
      });
    }
    expect(stored(s.draft)).toMatchObject({ index_state: "not_indexed", index_request_id: null });
    expect(stored(s.theirs)).toMatchObject({ index_state: "not_indexed", index_request_id: null });

    // The confirmation is recorded first, once; the second round records nothing of its own.
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]!.event).toMatchObject({
      action: "faq.index_reconciled",
      entityType: "faq_index",
      entityId: ORG,
      after: { request_id: RECONCILE, deleted: 2 },
    });
    expect(auditAtAdd).toEqual([1, 1, 1, 1]);
    // One block, its own transaction, on the queue after its commit.
    expect(h.events).toEqual([
      "begin",
      "commit",
      "add:index.upsert",
      "add:index.upsert",
      "add:index.upsert",
      "add:index.delete",
    ]);
  });

  it("the first round's result is stale afterwards, and the second round's is applied", async () => {
    seedAfterFirstRound();

    await applyIndexResult(reconcileDone());
    const current = stored(itemId(2)).index_request_id!;

    expect(current).not.toBe(FIRST_ROUND);
    expect(
      await applyIndexResult(
        done(
          "index.upsert",
          { item_id: itemId(2), version_id: itemId(902), applied: true },
          { request_id: FIRST_ROUND },
        ),
      ),
    ).toBe("stale");
    expect(stored(itemId(2)).index_state).toBe("pending");
    expect(
      await applyIndexResult(
        done(
          "index.upsert",
          { item_id: itemId(2), version_id: itemId(902), applied: true },
          { request_id: current },
        ),
      ),
    ).toBe("applied");
    expect(stored(itemId(2))).toMatchObject({
      index_state: "indexed",
      indexed_version_id: itemId(902),
    });
  });

  it("works in blocks, each its own transaction", async () => {
    const total = FAQ_RESYNC_BLOCK_SIZE + 3;
    for (let n = 1; n <= total; n++) {
      seedItem({ id: itemId(n) });
      seedPublished(itemId(n), { id: itemId(500_000 + n) });
    }

    expect(await applyIndexResult(reconcileDone())).toBe("applied");

    expect(h.events.filter((e) => e === "begin")).toHaveLength(2);
    expect(h.events.filter((e) => e === "commit")).toHaveLength(2);
    expect(h.events.filter((e) => e === "add:index.upsert")).toHaveLength(total);
    expect(h.events).not.toContain("add:index.reconcile");
    // The first block is on the queue before the second one is read.
    expect(h.events.slice(0, 2 + FAQ_RESYNC_BLOCK_SIZE)).toEqual([
      "begin",
      "commit",
      ...Array.from({ length: FAQ_RESYNC_BLOCK_SIZE }, () => "add:index.upsert"),
    ]);
  });

  it("an organization with nothing to send: recorded, nothing sent", async () => {
    seedItem();

    expect(await applyIndexResult(reconcileDone())).toBe("applied");

    expect(h.add).not.toHaveBeenCalled();
    expect(h.audit).toHaveLength(1);
    expect(stored().index_state).toBe("not_indexed");
  });

  it("a reconcile that failed sends nothing again", async () => {
    const s = seedAfterFirstRound();
    const before = s.toSend.map((id) => ({ ...stored(id) }));

    expect(
      await applyIndexResult(
        failed("store_failed", { kind: "index.reconcile", request_id: RECONCILE }),
      ),
    ).toBe("applied");

    expect(h.add).not.toHaveBeenCalled();
    expect(s.toSend.map((id) => stored(id))).toEqual(before);
    expect(h.audit.map((a) => a.event.action)).toEqual(["faq.index_reconcile_failed"]);
    expect(h.events).toEqual([]);
  });

  it("with the synchronization off, the confirmation is recorded and nothing is sent again", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    const s = seedAfterFirstRound();
    const before = s.toSend.map((id) => ({ ...stored(id) }));

    expect(await applyIndexResult(reconcileDone())).toBe("applied");

    expect(h.add).not.toHaveBeenCalled();
    expect(s.toSend.map((id) => stored(id))).toEqual(before);
    expect(h.audit.map((a) => a.event.action)).toEqual(["faq.index_reconciled"]);
    expect(h.events).toEqual([]);
  });

  it("an organization that does not exist: stale, nothing recorded, nothing sent", async () => {
    const s = seedAfterFirstRound();
    const theirs = { ...stored(s.theirs) };
    h.organizations.delete(OTHER_ORG);

    expect(await applyIndexResult(reconcileDone({ organization_id: OTHER_ORG }))).toBe("stale");

    expect(h.add).not.toHaveBeenCalled();
    expect(h.audit).toEqual([]);
    expect(stored(s.theirs)).toEqual(theirs);
    expect(h.events).toEqual([]);
  });

  it("sends only the organization of the result", async () => {
    const s = seedAfterFirstRound();
    h.organizations.add(OTHER_ORG);

    expect(await applyIndexResult(reconcileDone({ organization_id: OTHER_ORG }))).toBe("applied");

    expect(jobs().map((j) => (j.data.payload as { item_id: string }).item_id)).toEqual([s.theirs]);
    expect(jobs()[0]!.data.organization_id).toBe(OTHER_ORG);
    expect(stored(itemId(1)).index_state).toBe("indexed");
    expect(stored(itemId(2)).index_request_id).toBe(FIRST_ROUND);
  });

  it("when the pass fails half way the error is thrown, and the result repeated sends the rest", async () => {
    const total = FAQ_RESYNC_BLOCK_SIZE + 2;
    for (let n = 1; n <= total; n++) {
      seedItem({ id: itemId(n) });
      seedPublished(itemId(n), { id: itemId(500_000 + n) });
    }
    h.failing = "lockFaqItemsBlock:next";

    await expect(applyIndexResult(reconcileDone())).rejects.toThrow("the database is not there");

    // The first block was done and stays done; the second was not reached.
    expect(h.events.filter((e) => e === "add:index.upsert")).toHaveLength(FAQ_RESYNC_BLOCK_SIZE);
    expect(stored(itemId(1)).index_state).toBe("pending");
    expect(stored(itemId(total)).index_state).toBe("not_indexed");

    // The queue tries the result again: the whole organization, harmlessly.
    h.add.mockClear();
    expect(await applyIndexResult(reconcileDone())).toBe("applied");
    expect(h.add).toHaveBeenCalledTimes(total);
    expect(stored(itemId(total)).index_state).toBe("pending");
  });

  it("the second round logs ids and counts, never content", async () => {
    seedAfterFirstRound();

    await applyIndexResult(reconcileDone());

    const info = h.log.mock.calls.filter(([level]) => level === "info");
    expect(info).toHaveLength(1);
    expect(info[0]![1]).toEqual({ organization_id: ORG, request_id: RECONCILE, requested: 4 });
    expect(everythingLogged()).not.toContain(MARKER);
  });
});

// ----- The sweep -----

describe("runFaqSweep", () => {
  it("sends again what waited longer than the interval: a new request id, one more attempt", async () => {
    seedPending(121);
    seedPublished();

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({ resent: 1, failed: 0, erased: 0, ai_timed_out: 0, triage_started: 0 });
    const [job] = jobs();
    expect(job!.name).toBe("index.upsert");
    expect(job!.data.request_id).toMatch(UUID_V7);
    expect(job!.data.request_id).not.toBe(REQUEST);
    expect(job!.data).toMatchObject({
      organization_id: ORG,
      kind: "index.upsert",
      payload: { item_id: ITEM, version_id: V1, revision: 4, question: QUESTION, answer: ANSWER },
    });
    expect(stored()).toMatchObject({
      index_state: "pending",
      index_request_id: job!.data.request_id,
      index_attempts: 2,
      index_requested_at: NOW,
      revision: 4,
      updated_at: UPDATED,
    });
    // On the queue only after the transaction is over.
    expect(h.events).toEqual(["begin", "commit", "add:index.upsert"]);
    expect(h.audit).toEqual([]);
  });

  it("the result of the request it replaced is stale afterwards", async () => {
    seedPending(121);
    seedPublished();
    await runFaqSweep(NOW);
    const current = stored().index_request_id;

    expect(
      await applyIndexResult(
        done("index.upsert", { item_id: ITEM, version_id: V1, applied: true }),
      ),
    ).toBe("stale");
    expect(stored().index_state).toBe("pending");
    expect(
      await applyIndexResult(
        done(
          "index.upsert",
          { item_id: ITEM, version_id: V1, applied: true },
          { request_id: current },
        ),
      ),
    ).toBe("applied");
    expect(stored().index_state).toBe("indexed");
  });

  it("sends what the item needs now, not what was sent before", async () => {
    // The upsert got no answer; the item was archived since (with the flag off, say).
    seedPending(300, { archived_at: UPDATED, revision: 9 });

    await runFaqSweep(NOW);

    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({
      name: "index.delete",
      data: { kind: "index.delete", payload: { item_id: ITEM, revision: 9 } },
    });
  });

  it("gives up at the limit of attempts: failed, timeout", async () => {
    seedPending(121, { index_attempts: 5, indexed_version_id: V1 });
    seedPublished();

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({ resent: 0, failed: 1, erased: 0, ai_timed_out: 0, triage_started: 0 });
    expect(h.add).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({
      index_state: "failed",
      index_error: "timeout",
      index_request_id: null,
      index_attempts: 5,
      indexed_version_id: V1,
      revision: 4,
    });
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]!.author).toEqual(SYSTEM);
    expect(h.audit[0]!.event).toMatchObject({
      organizationId: ORG,
      entityType: "faq_item",
      entityId: ITEM,
      action: "faq.item_index_failed",
      after: { index_state: "failed", error: "timeout", request_id: REQUEST, attempts: 5 },
    });
  });

  it("the limit is the configured one", async () => {
    h.env.FAQ_INDEX_MAX_ATTEMPTS = 2;
    seedPending(121, { id: itemId(1), index_attempts: 1 });
    seedPending(121, { id: itemId(2), index_attempts: 2, index_request_id: OLD_REQUEST });
    seedPublished(itemId(1));
    seedPublished(itemId(2));

    expect(await runFaqSweep(NOW)).toEqual({
      resent: 1,
      failed: 1,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    expect(stored(itemId(1))).toMatchObject({ index_state: "pending", index_attempts: 2 });
    expect(stored(itemId(2))).toMatchObject({ index_state: "failed", index_error: "timeout" });
  });

  it("leaves alone what is not old enough, and what is not pending", async () => {
    const fresh = { ...seedPending(119, { id: itemId(1) }) };
    const exactly = { ...seedPending(120, { id: itemId(2), index_request_id: OLD_REQUEST }) };
    const indexed = {
      ...seedItem({
        id: itemId(3),
        index_state: "indexed",
        index_requested_at: new Date(NOW.getTime() - 9_000_000),
        indexed_version_id: V1,
      }),
    };
    const failedItem = {
      ...seedItem({
        id: itemId(4),
        index_state: "failed",
        index_error: "internal",
        index_requested_at: new Date(NOW.getTime() - 9_000_000),
      }),
    };
    const never = { ...seedItem({ id: itemId(5) }) };
    for (const n of [1, 2, 3, 4, 5]) seedPublished(itemId(n));

    expect(await runFaqSweep(NOW)).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });

    expect(h.add).not.toHaveBeenCalled();
    expect(stored(itemId(1))).toEqual(fresh);
    expect(stored(itemId(2))).toEqual(exactly);
    expect(stored(itemId(3))).toEqual(indexed);
    expect(stored(itemId(4))).toEqual(failedItem);
    expect(stored(itemId(5))).toEqual(never);
  });

  it("the interval is the configured one", async () => {
    h.env.FAQ_INDEX_RETRY_SECONDS = 30;
    seedPending(31);
    seedPublished();
    expect(await runFaqSweep(NOW)).toMatchObject({ resent: 1 });
  });

  it("erases the text of the unanswered searches older than the configured hours", async () => {
    h.erasable = 7;
    h.env.FAQ_UNANSWERED_TEXT_HOURS = 6;

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({ resent: 0, failed: 0, erased: 7, ai_timed_out: 0, triage_started: 0 });
    expect(h.expire).toEqual([{ before: new Date(NOW.getTime() - 6 * 3_600_000), now: NOW }]);
  });

  it("with the synchronization off, sends nothing again, and still erases", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    h.erasable = 2;
    const before = { ...seedPending(600, { index_attempts: 5 }) };
    seedPublished();
    h.failing = "lockDueFaqIndexItems";

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({ resent: 0, failed: 0, erased: 2, ai_timed_out: 0, triage_started: 0 });
    expect(h.add).not.toHaveBeenCalled();
    expect(stored()).toEqual(before);
    // The due items were not even read.
    expect(h.failing).toBe("lockDueFaqIndexItems");
    expect(h.expire).toHaveLength(1);
  });

  it("the erasing does not depend on the resend: it runs first", async () => {
    h.erasable = 4;
    h.failing = "lockDueFaqIndexItems";

    await expect(runFaqSweep(NOW)).rejects.toThrow("the database is not there");

    expect(h.expire).toHaveLength(1);
  });

  it("closes the requests that call a model past their deadline, with the clock of the run", async () => {
    h.closeOverdueAiRequests.mockResolvedValue(3);

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({ resent: 0, failed: 0, erased: 0, ai_timed_out: 3, triage_started: 0 });
    expect(h.closeOverdueAiRequests).toHaveBeenCalledTimes(1);
    expect(h.closeOverdueAiRequests).toHaveBeenCalledWith(NOW);
  });

  it("closes them whatever the synchronization of the search copy says", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    h.closeOverdueAiRequests.mockResolvedValue(2);
    seedPending(600);
    seedPublished();

    expect(await runFaqSweep(NOW)).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 2,
      triage_started: 0,
    });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("erases first, then closes the overdue requests, then sends again", async () => {
    seedPending(121);
    seedPublished();
    let seen: { erased: number; events: string[] } | null = null;
    h.closeOverdueAiRequests.mockImplementation(async () => {
      seen = { erased: h.expire.length, events: [...h.events] };
      return 0;
    });

    await runFaqSweep(NOW);

    // When the deadlines were closed the erasing was done and no item was read yet.
    expect(seen).toEqual({ erased: 1, events: [] });
    expect(h.events).toEqual(["begin", "commit", "add:index.upsert"]);
  });

  it("the deadlines do not depend on the resend: they are closed before it", async () => {
    h.closeOverdueAiRequests.mockResolvedValue(1);
    h.failing = "lockDueFaqIndexItems";

    await expect(runFaqSweep(NOW)).rejects.toThrow("the database is not there");

    expect(h.closeOverdueAiRequests).toHaveBeenCalledTimes(1);
  });

  it("when closing the overdue requests fails the error is thrown, after the erasing", async () => {
    h.closeOverdueAiRequests.mockRejectedValue(new Error("the database is not there"));

    await expect(runFaqSweep(NOW)).rejects.toThrow("the database is not there");

    expect(h.expire).toHaveLength(1);
  });

  it("starts the triages of the searches that found nothing, and says how many", async () => {
    h.startDueTriages.mockResolvedValue(3);

    const result = await runFaqSweep(NOW);

    expect(result).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 3,
    });
    expect(h.startDueTriages).toHaveBeenCalledTimes(1);
    // By the database's clock: the run's own is not handed over.
    expect(h.startDueTriages).toHaveBeenCalledWith();
  });

  it("starts them whatever the synchronization of the search copy says", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    h.startDueTriages.mockResolvedValue(2);
    seedPending(600);
    seedPublished();

    expect(await runFaqSweep(NOW)).toMatchObject({ resent: 0, triage_started: 2 });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("starts them after the deadlines: an organization whose triage just ran out gets its next one in the same run", async () => {
    const order: string[] = [];
    h.closeOverdueAiRequests.mockImplementation(async () => {
      order.push("deadlines");
      return 1;
    });
    h.startDueTriages.mockImplementation(async () => {
      order.push("triages");
      return 1;
    });

    expect(await runFaqSweep(NOW)).toMatchObject({ ai_timed_out: 1, triage_started: 1 });
    expect(order).toEqual(["deadlines", "triages"]);
  });

  it("starts them last: what is sent to the search copy again never waits on them", async () => {
    seedPending(121);
    seedPublished();
    let seen: { erased: number; events: string[] } | null = null;
    h.startDueTriages.mockImplementation(async () => {
      seen = { erased: h.expire.length, events: [...h.events] };
      return 0;
    });

    await runFaqSweep(NOW);

    expect(seen).toEqual({ erased: 1, events: ["begin", "commit", "add:index.upsert"] });
  });

  it("when starting them fails the error is thrown, after everything else was done", async () => {
    seedPending(121);
    seedPublished();
    h.closeOverdueAiRequests.mockResolvedValue(1);
    h.startDueTriages.mockRejectedValue(new Error("the database is not there"));

    await expect(runFaqSweep(NOW)).rejects.toThrow("the database is not there");

    expect(h.expire).toHaveLength(1);
    expect(h.closeOverdueAiRequests).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual(["begin", "commit", "add:index.upsert"]);
  });

  it("a resend that fails starts no triage in that run", async () => {
    h.failing = "lockDueFaqIndexItems";

    await expect(runFaqSweep(NOW)).rejects.toThrow("the database is not there");

    expect(h.startDueTriages).not.toHaveBeenCalled();
  });

  it("works in batches, each its own transaction, and stops at the limit of a run", async () => {
    const total = FAQ_SWEEP_BATCH_SIZE + 5;
    for (let n = 1; n <= total; n++) {
      seedPending(121, { id: itemId(n), index_request_id: itemId(100_000 + n) });
      seedPublished(itemId(n), { id: itemId(200_000 + n) });
    }

    expect(await runFaqSweep(NOW)).toEqual({
      resent: total,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });

    expect(h.events.filter((e) => e === "begin")).toHaveLength(2);
    // The first batch is on the queue before the second one is read.
    expect(h.events.slice(0, 2 + FAQ_SWEEP_BATCH_SIZE)).toEqual([
      "begin",
      "commit",
      ...Array.from({ length: FAQ_SWEEP_BATCH_SIZE }, () => "add:index.upsert"),
    ]);
    expect(new Set(jobs().map((j) => j.data.request_id)).size).toBe(total);
    expect(FAQ_SWEEP_BATCH_SIZE).toBe(100);
    expect(FAQ_SWEEP_MAX_BATCHES).toBe(10);
  });

  it("an item whose content the contract does not take is failed, not sent", async () => {
    seedPending(121);
    seedPublished(ITEM, { answer: null });

    expect(await runFaqSweep(NOW)).toEqual({
      resent: 0,
      failed: 1,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    expect(h.add).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ index_state: "failed", index_error: "invalid_payload" });
  });
});

// ----- Asking for a resend -----

describe("resyncItem", () => {
  it("sends the item again: pending, a new request, recorded with the caller", async () => {
    seedItem({
      index_state: "failed",
      index_error: "embedding_failed",
      index_attempts: 5,
      indexed_version_id: null,
    });
    seedPublished();

    const view = await resyncItem(ORG, ITEM, callerOf("admin", STAFF, "Example reason"));

    expect(view.item).toMatchObject({
      index_state: "pending",
      index_error: null,
      index_attempts: 1,
      revision: 4,
      updated_at: UPDATED,
    });
    const [job] = jobs();
    expect(job).toMatchObject({
      name: "index.upsert",
      data: { organization_id: ORG, payload: { item_id: ITEM, version_id: V1, revision: 4 } },
    });
    expect(view.item.index_request_id).toBe(job!.data.request_id);
    expect(h.events).toEqual(["begin", "commit", "add:index.upsert"]);
    expect(h.audit).toEqual([
      {
        author: STAFF,
        event: {
          organizationId: ORG,
          entityType: "faq_item",
          entityId: ITEM,
          action: "faq.item_resync_requested",
          reason: "Example reason",
          before: { index_state: "failed", index_error: "embedding_failed" },
          after: {
            index_state: "pending",
            request_id: job!.data.request_id,
            kind: "index.upsert",
            revision: 4,
          },
        },
      },
    ]);
  });

  it("an item already indexed is sent again all the same", async () => {
    seedItem({ index_state: "indexed", indexed_version_id: V1, indexed_at: CREATED });
    seedPublished();
    const view = await resyncItem(ORG, ITEM, callerOf("admin"));
    expect(view.item.index_state).toBe("pending");
    expect(jobs()).toHaveLength(1);
  });

  it("a draft never published has nothing to send: 409 FAQ_INVALID_STATE", async () => {
    const before = { ...seedItem() };

    const err = await rejection(resyncItem(ORG, ITEM, callerOf("admin")));

    expect(err).toMatchObject({
      name: "AppError",
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { item_id: ITEM, reason: "nothing_to_send" },
    });
    expect(err.message).toContain("nothing to send");
    expect(stored()).toEqual(before);
    expect(h.audit).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("with the synchronization off: 409 FAQ_INVALID_STATE, saying so", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    const before = { ...seedItem() };
    seedPublished();

    const err = await rejection(resyncItem(ORG, ITEM, callerOf("admin")));

    expect(err).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { reason: "index_disabled" },
    });
    expect(err.message).toContain("FAQ_INDEX_ENABLED");
    expect(stored()).toEqual(before);
    expect(h.events).toEqual([]);
  });

  it("needs an admin", async () => {
    seedItem();
    seedPublished();
    const err = await rejection(resyncItem(ORG, ITEM, callerOf("operator")));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    expect(h.events).toEqual([]);
  });

  it("an item that is not the organization's is not found", async () => {
    seedItem();
    seedPublished();
    const err = await rejection(resyncItem(OTHER_ORG, ITEM, callerOf("admin")));
    expect(err).toMatchObject({ code: "NOT_FOUND" });
    expect(stored().index_state).toBe("not_indexed");
  });
});

describe("resyncAll", () => {
  /** Three published items, one draft, one archived item the copy still holds. */
  function seedOrganization(): { published: string[]; draft: string; archived: string } {
    const published = [itemId(1), itemId(2), itemId(3)];
    for (const [i, id] of published.entries()) {
      seedItem({ id, index_state: i === 0 ? "indexed" : "not_indexed" });
      seedPublished(id, { id: itemId(900 + i) });
    }
    seedItem({ id: itemId(4) });
    seedItem({
      id: itemId(5),
      archived_at: UPDATED,
      index_state: "failed",
      index_error: "store_failed",
      indexed_version_id: V1,
    });
    // Another organization's item is never touched.
    seedItem({ id: itemId(6), organization_id: OTHER_ORG });
    seedPublished(itemId(6), { organization_id: OTHER_ORG });
    return { published, draft: itemId(4), archived: itemId(5) };
  }

  it("sends one reconcile that keeps exactly the published items, then every item's request", async () => {
    const s = seedOrganization();

    const result = await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"));

    expect(result).toEqual({ requested: 4, reconciled: true });
    const sent = jobs();
    expect(sent.map((j) => j.name)).toEqual([
      "index.reconcile",
      "index.upsert",
      "index.upsert",
      "index.upsert",
      "index.delete",
    ]);
    const reconcile = sent[0]!;
    expect(reconcile.data).toEqual({
      request_id: reconcile.data.request_id,
      organization_id: ORG,
      kind: "index.reconcile",
      payload: { keep: s.published },
    });
    expect(knowledgeRequestSchema.safeParse(reconcile.data).success).toBe(true);
    expect(reconcile.opts).toMatchObject({ attempts: 1, jobId: reconcile.data.request_id });
    expect(sent.slice(1, 4).map((j) => (j.data.payload as { item_id: string }).item_id)).toEqual(
      s.published,
    );
    expect(sent[4]!.data.payload).toMatchObject({ item_id: s.archived });

    // The reconcile is on the queue before any item is marked.
    expect(h.events.slice(0, 2)).toEqual(["add:index.reconcile", "begin"]);
    for (const id of [...s.published, s.archived]) {
      expect(stored(id)).toMatchObject({ index_state: "pending", index_attempts: 1 });
    }
    expect(stored(s.draft).index_state).toBe("not_indexed");
    expect(stored(itemId(6)).index_state).toBe("not_indexed");

    expect(h.audit).toEqual([
      {
        author: STAFF,
        event: {
          organizationId: ORG,
          entityType: "faq_index",
          entityId: ORG,
          action: "faq.resync_all_requested",
          reason: "Example reason",
          after: {
            requested: 4,
            reconciled: true,
            kept: 3,
            reconcile_request_id: reconcile.data.request_id,
          },
        },
      },
    ]);
  });

  it("an organization with nothing published still reconciles, with an empty list", async () => {
    seedItem();

    expect(await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"))).toEqual({
      requested: 0,
      reconciled: true,
    });
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]!.data.payload).toEqual({ keep: [] });
  });

  it("works in blocks, each its own transaction", async () => {
    const total = FAQ_RESYNC_BLOCK_SIZE + 3;
    for (let n = 1; n <= total; n++) {
      seedItem({ id: itemId(n) });
      seedPublished(itemId(n), { id: itemId(500_000 + n) });
    }

    const result = await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"));

    expect(result).toEqual({ requested: total, reconciled: true });
    expect(h.events.filter((e) => e === "begin")).toHaveLength(2);
    expect(h.events.filter((e) => e === "add:index.upsert")).toHaveLength(total);
    expect(FAQ_RESYNC_BLOCK_SIZE).toBe(200);
  });

  it("with more items to keep than a reconcile can name, skips it and still sends the items", async () => {
    const total = 2001;
    for (let n = 1; n <= total; n++) {
      seedItem({ id: itemId(n) });
      seedPublished(itemId(n), { id: itemId(500_000 + n) });
    }

    const result = await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"));

    expect(result).toEqual({ requested: total, reconciled: false });
    expect(jobs().some((j) => j.name === "index.reconcile")).toBe(false);
    expect(h.audit[0]!.event.after).toEqual({
      requested: total,
      reconciled: false,
      kept: null,
      reconcile_request_id: null,
    });
  });

  it("exactly as many as a reconcile can name are reconciled", async () => {
    for (let n = 1; n <= 2000; n++) {
      seedItem({ id: itemId(n) });
      seedPublished(itemId(n), { id: itemId(500_000 + n) });
    }
    const result = await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"));
    expect(result).toEqual({ requested: 2000, reconciled: true });
    expect((jobs()[0]!.data.payload as { keep: string[] }).keep).toHaveLength(2000);
  });

  it("with the synchronization off: 409 FAQ_INVALID_STATE, and nothing is sent", async () => {
    h.env.FAQ_INDEX_ENABLED = false;
    seedOrganization();

    const err = await rejection(resyncAll(ORG, callerOf("admin", STAFF, "Example reason")));

    expect(err).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { reason: "index_disabled" },
    });
    expect(h.add).not.toHaveBeenCalled();
    expect(h.audit).toEqual([]);
  });

  it("when the queue is not reachable, refuses before marking any item", async () => {
    const s = seedOrganization();
    h.ready = false;

    const err = await rejection(resyncAll(ORG, callerOf("admin", STAFF, "Example reason")));

    expect(err).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", httpStatus: 502 });
    expect(h.add).not.toHaveBeenCalled();
    expect(stored(s.published[1]!).index_state).toBe("not_indexed");
    expect(h.audit).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("when the reconcile cannot be put on the queue, refuses before marking any item", async () => {
    const s = seedOrganization();
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));

    const err = await rejection(resyncAll(ORG, callerOf("admin", STAFF, "Example reason")));

    expect(err).toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(stored(s.published[1]!).index_state).toBe("not_indexed");
    expect(h.audit).toEqual([]);
  });

  it("an organization id that is not a uuid is not found", async () => {
    const err = await rejection(resyncAll("not-a-uuid", callerOf("admin", STAFF, "R")));
    expect(err).toMatchObject({ code: "NOT_FOUND" });
  });
});

// ----- Logs -----

describe("no content in a log line", () => {
  it("marking, enqueueing, applying, sweeping and resyncing log no question and no answer", async () => {
    seedItem();
    seedPublished();
    const db = getDb();

    // Mark and enqueue: a queue that works, one that refuses, one that hangs.
    const first = await markIndexPending(db, ORG, ITEM);
    await enqueueIndexRequest(first!);
    h.add.mockRejectedValueOnce(new Error(`could not add ${QUESTION} ${ANSWER}`));
    await enqueueIndexRequest(first!);
    __resetIndexEnqueueForTests();

    // Apply: stale, failed, superseded, done, invalid.
    await applyIndexResult(done("index.upsert", { applied: true }, { request_id: OLD_REQUEST }));
    await applyIndexResult(failed("embedding_failed", { request_id: first!.request_id }));
    const second = await markIndexPending(db, ORG, ITEM);
    await applyIndexResult(
      done("index.upsert", { applied: false }, { request_id: second!.request_id }),
    );
    const third = await markIndexPending(db, ORG, ITEM);
    await applyIndexResult(
      done("index.upsert", { version_id: V1, applied: true }, { request_id: third!.request_id }),
    );
    await applyIndexResult({ ...done("index.upsert", {}), question: QUESTION, answer: ANSWER });
    await applyIndexResult(done("index.reconcile", { deleted: 1 }));

    // Sweep: a resend, a timeout, and a content the contract does not take.
    seedPending(500, { id: itemId(1) });
    seedPublished(itemId(1));
    seedPending(500, { id: itemId(2), index_attempts: 5, index_request_id: OLD_REQUEST });
    seedPublished(itemId(2));
    seedPending(500, { id: itemId(3), index_request_id: itemId(77) });
    seedPublished(itemId(3), { answer: null });
    h.erasable = 3;
    await runFaqSweep(NOW);

    // Resync, of one item and of all.
    await resyncItem(ORG, ITEM, callerOf("admin"));
    await resyncAll(ORG, callerOf("admin", STAFF, "Example reason"));

    expect(h.log.mock.calls.length).toBeGreaterThan(0);
    const logged = everythingLogged();
    for (const content of [MARKER, "opening hours", "We open at nine"]) {
      expect(logged).not.toContain(content);
    }
    const recorded = JSON.stringify(h.audit);
    for (const content of [MARKER, "opening hours", "We open at nine"]) {
      expect(recorded).not.toContain(content);
    }
  });
});
