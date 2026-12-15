/**
 * Integration test — bulk import (src/modules/faq/import.ts) and bulk
 * actions (src/modules/faq/bulk.ts) on an organization's FAQ, against a
 * real Postgres: a CSV and a JSON import with good lines, duplicates of an
 * existing item and of an earlier line, and invalid lines, judged line by
 * line; the database holding exactly the created items; the same file
 * twice; which versions count as duplicates (archived items and superseded
 * versions do not); the item limit; one audit event per import; another
 * organization; a caller below the minimum. Bulk: items in different
 * states, a stale revision, another organization's item, each with its own
 * result; the role each action needs; one audit event per changed item.
 *
 * Starts Postgres (pg_uuidv7) with testcontainers on its own ephemeral port
 * and applies the migrations. There is no Redis here, on purpose: `REDIS_URL`
 * points at a port nothing listens on. The synchronization of the search copy
 * is on, as by default, so a bulk publication or archiving tries the
 * knowledge queue for each item and does not reach it: each write is done
 * all the same. Every case seeds its own organizations, so nothing is
 * cleaned between cases.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-import.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Bulk from "@/modules/faq/bulk.js";
import type * as Import from "@/modules/faq/import.js";
import type * as Schemas from "@/modules/faq/schemas.js";
import type * as Service from "@/modules/faq/service.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const USER_ID = "01890a5d-ac96-774b-bcce-b302099ae001";
const MISSING_ID = "01890a5d-ac96-774b-bcce-b302099ae0ff";

const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";
const REASON = "Example reason";

const USER: AuditAuthor = { kind: "user", userId: USER_ID };

type Role = "viewer" | "operator" | "admin";

/** A caller with this author and this organization role. */
function callerOf(
  author: AuditAuthor,
  role: Role = "admin",
  reason: string | null = null,
): Service.FaqCaller {
  return {
    author,
    reason,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

const ADMIN = callerOf(USER, "admin");
const OPERATOR = callerOf(USER, "operator");
const VIEWER = callerOf(USER, "viewer");

let pgContainer: StartedTestContainer;
let pool: pg.Pool;
let svc: typeof Service;
let imp: typeof Import;
let bulk: typeof Bulk;
let schemas: typeof Schemas;
let resetEnvCache: () => void;
let newId: () => string;

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  // Required by the environment schema; nothing listens there. A publication
  // or an archiving tries the knowledge queue, does not reach it, and is done
  // all the same.
  process.env.REDIS_URL = "redis://localhost:1";
  delete process.env.FAQ_MAX_ITEMS_PER_ORGANIZATION;
  delete process.env.FAQ_IMPORT_MAX_ITEMS;
  // The synchronization of the search copy runs with its defaults.
  delete process.env.FAQ_INDEX_ENABLED;
  delete process.env.KNOWLEDGE_REQUESTS_QUEUE_NAME;
  delete process.env.KNOWLEDGE_RESULTS_QUEUE_NAME;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  resetEnvCache();
  const { initDb } = await import("@/db/client.js");
  await initDb();
  svc = await import("@/modules/faq/service.js");
  imp = await import("@/modules/faq/import.js");
  bulk = await import("@/modules/faq/bulk.js");
  schemas = await import("@/modules/faq/schemas.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
}, 180_000);

afterAll(async () => {
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  // The knowledge queue a publication opened, which never reached a Redis.
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  await pool?.end();
  await pgContainer?.stop();
});

// ----- Helpers -----

async function seedOrganization(): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1, 'Example Organization', 'Example Organization', 'clinic',
             'America/Sao_Paulo', 'BRL', 'pt-BR')`,
    [id],
  );
  return id;
}

/** Expects the promise to reject with an AppError of this code; returns the error. */
async function rejectsWith(
  promise: Promise<unknown>,
  code: string,
): Promise<{ code: string; details?: Record<string, unknown> }> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected a rejection with ${code}`).not.toBeNull();
  expect((err as { name?: string }).name).toBe("AppError");
  expect((err as { code?: string }).code).toBe(code);
  return err as { code: string; details?: Record<string, unknown> };
}

interface AuditRow {
  entity_type: string;
  entity_id: string | null;
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

async function auditRows(organizationId: string, entityType: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type, actor_id, reason_text,
            before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type = $2
      ORDER BY created_at, id`,
    [organizationId, entityType],
  );
  return res.rows;
}

interface StoredItem {
  id: string;
  source: string;
  created_by_type: string;
  created_by_id: string | null;
  revision: number;
  archived_at: Date | null;
  number: number;
  state: string;
  question: string;
  question_key: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
  version_created_by_id: string | null;
}

/** Every item of the organization with every version, by question. */
async function storedItems(organizationId: string): Promise<StoredItem[]> {
  const res = await pool.query<StoredItem>(
    `SELECT i.id, i.source, i.created_by_type, i.created_by_id, i.revision, i.archived_at,
            v.number, v.state, v.question, v.question_key, v.answer, v.category,
            v.keywords, v.sensitive, v.created_by_id AS version_created_by_id
       FROM faq_items i
       JOIN faq_item_versions v ON v.item_id = i.id
      WHERE i.organization_id = $1
      ORDER BY v.question, v.number`,
    [organizationId],
  );
  return res.rows;
}

async function importedItems(organizationId: string): Promise<StoredItem[]> {
  return (await storedItems(organizationId)).filter((row) => row.source === "import");
}

/** The item's revision, as a client would read it and send back. */
function rev(view: Service.FaqItemView): number {
  return schemas.toFaqItem(view).revision;
}

async function statusOf(organizationId: string, itemId: string): Promise<string> {
  return schemas.toFaqItem(await svc.getItem(organizationId, itemId, ADMIN)).status;
}

async function withEnv<T>(name: string, value: number, run: () => Promise<T>): Promise<T> {
  process.env[name] = String(value);
  resetEnvCache();
  try {
    return await run();
  } finally {
    delete process.env[name];
    resetEnvCache();
  }
}

/** The created ids of a result, in line order. */
function createdIds(result: Import.FaqImportOutcome): string[] {
  return result.lines.flatMap((l) => (l.outcome === "created" && l.item_id ? [l.item_id] : []));
}

// A header in another order and case; good lines, a duplicate of an existing
// item's question in other case and spacing, a duplicate of an earlier line,
// a multi-line answer, and two invalid lines.
const CSV = [
  "Question,ANSWER,category,Keywords,sensitive",
  'Do you have parking?,"Yes, behind the building.",Location,parking; car ,false', // 2
  "  WHAT are   your opening HOURS?  ,We open at ten.,,,", // 3: an existing item
  "Do you accept cards?,Yes.,Billing,,TRUE", // 4
  "do you have   PARKING?,Again.,,,", // 5: line 2
  ",An answer without a question.,,,", // 6: no question
  '"Is there a quiet room?","Yes.\nOn the first floor.",,,', // 7 and 8
  "Do you open on holidays?,No.,,,sometimes", // 9: sensitive is not true or false
  "", // an empty line at the end
].join("\n");

// ----- Import -----

describe("import", () => {
  it("a CSV: each line has its outcome, and the database holds exactly the created items", async () => {
    const org = await seedOrganization();
    const existing = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const caller = callerOf(USER, "operator", REASON);

    const result = await imp.importItems(org, { format: "csv", content: CSV }, caller);

    expect(result.lines.map((l) => [l.line, l.outcome])).toEqual([
      [2, "created"],
      [3, "skipped_duplicate"],
      [4, "created"],
      [5, "skipped_duplicate"],
      [6, "rejected"],
      [7, "created"],
      [9, "rejected"],
    ]);
    expect(result).toMatchObject({ created: 3, skipped: 2, rejected: 2 });
    for (const line of result.lines) {
      expect(line.item_id !== null).toBe(line.outcome === "created");
      expect(line.error !== null).toBe(line.outcome === "rejected");
    }
    expect(result.lines[4]!.error).toMatch(/^question: /);
    expect(result.lines[6]!.error).toMatch(/^sensitive: /);
    // The wire format accepts it as it is.
    expect(schemas.toFaqImportResult(result)).toEqual(result);

    const ids = createdIds(result);
    const stored = await importedItems(org);
    expect(stored.map((s) => s.id).sort()).toEqual([...ids].sort());
    expect(stored.map((s) => [s.question, s.answer, s.category, s.keywords, s.sensitive])).toEqual([
      ["Do you accept cards?", "Yes.", "Billing", [], true],
      ["Do you have parking?", "Yes, behind the building.", "Location", ["parking", "car"], false],
      ["Is there a quiet room?", "Yes.\nOn the first floor.", null, [], false],
    ]);
    for (const s of stored) {
      expect(s).toMatchObject({
        source: "import",
        created_by_type: "user",
        created_by_id: USER_ID,
        revision: 1,
        archived_at: null,
        number: 1,
        state: "draft",
        version_created_by_id: USER_ID,
      });
      expect(s.question_key).toBe(s.question.trim().replace(/\s+/g, " ").toLowerCase());
    }
    // The item that was there is untouched; nothing else exists.
    expect((await storedItems(org)).length).toBe(4);
    expect(rev(await svc.getItem(org, existing.item.id, ADMIN))).toBe(1);
    // Each created item reads as a draft through the service.
    for (const id of ids) expect(await statusOf(org, id)).toBe("draft");

    // Exactly one audit event for the import, and none per item.
    const events = await auditRows(org, "faq_import");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entity_id: null,
      action: "faq.items_imported",
      actor_type: "user",
      actor_id: USER_ID,
      reason_text: REASON,
      before_json: null,
    });
    expect(events[0]!.after_json).toEqual({ created: 3, skipped: 2, rejected: 2, item_ids: ids });
    expect(await auditRows(org, "faq_item")).toHaveLength(1); // the creation of `existing`
  });

  it("a JSON list: the same rules, line being the position in the list", async () => {
    const org = await seedOrganization();
    await svc.createItem(org, { question: QUESTION, answer: ANSWER }, "form", ADMIN);

    const result = await imp.importItems(
      org,
      {
        format: "json",
        items: [
          { question: "Do you have parking?", answer: "Yes.", keywords: ["parking"] }, // 1
          { question: " what are your OPENING   hours? " }, // 2: an existing item
          { question: "DO YOU HAVE PARKING?", answer: "Again." }, // 3: line 1
          { question: 5 }, // 4: wrong type
          { question: "Do you deliver?", colour: "blue" }, // 5: unknown key
          "Do you deliver?", // 6: not an object
          { question: "Do you accept cards?", answer: null, category: null, sensitive: true }, // 7
        ],
      },
      OPERATOR,
    );

    expect(result.lines.map((l) => [l.line, l.outcome])).toEqual([
      [1, "created"],
      [2, "skipped_duplicate"],
      [3, "skipped_duplicate"],
      [4, "rejected"],
      [5, "rejected"],
      [6, "rejected"],
      [7, "created"],
    ]);
    expect(result).toMatchObject({ created: 2, skipped: 2, rejected: 3 });
    expect(result.lines[3]!.error).toMatch(/^question: /);
    expect(result.lines[4]!.error).toContain("colour");

    const stored = await importedItems(org);
    expect(stored.map((s) => s.id).sort()).toEqual(createdIds(result).sort());
    expect(stored.map((s) => [s.question, s.answer, s.keywords, s.sensitive, s.state])).toEqual([
      ["Do you accept cards?", null, [], true, "draft"],
      ["Do you have parking?", "Yes.", ["parking"], false, "draft"],
    ]);
    expect(stored.every((s) => s.created_by_id === USER_ID)).toBe(true);
    expect(await auditRows(org, "faq_import")).toHaveLength(1);
  });

  it("the same file twice creates nothing the second time, and writes no audit event", async () => {
    const org = await seedOrganization();
    const first = await imp.importItems(org, { format: "csv", content: CSV }, OPERATOR);
    expect(first.created).toBe(4); // without an existing item, line 3 is created too
    const before = await storedItems(org);

    const second = await imp.importItems(org, { format: "csv", content: CSV }, OPERATOR);
    // Lines 2, 3, 4 and 7 match the items the first import created; line 5 matches line 2.
    expect(second).toMatchObject({ created: 0, skipped: 5, rejected: 2 });
    expect(second.lines.map((l) => [l.line, l.outcome])).toEqual([
      [2, "skipped_duplicate"],
      [3, "skipped_duplicate"],
      [4, "skipped_duplicate"],
      [5, "skipped_duplicate"],
      [6, "rejected"],
      [7, "skipped_duplicate"],
      [9, "rejected"],
    ]);
    expect(second.lines.every((l) => l.item_id === null)).toBe(true);
    expect(await storedItems(org)).toEqual(before);
    expect(await auditRows(org, "faq_import")).toHaveLength(1);
  });

  it("only draft, in-review and published versions of items not archived count as duplicates", async () => {
    const org = await seedOrganization();
    // Archived: its question is free again.
    const archivedOnly = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    await svc.transitionItem(org, archivedOnly.item.id, "archive", rev(archivedOnly), ADMIN);
    // Published as "Old question?", then renamed and published again: the old one is superseded.
    const renamed = await svc.createItem(
      org,
      { question: "Old question?", answer: ANSWER },
      "form",
      ADMIN,
    );
    let view = await svc.transitionItem(org, renamed.item.id, "publish", rev(renamed), ADMIN);
    view = await svc.saveItem(
      org,
      renamed.item.id,
      rev(view),
      { question: "New question?" },
      ADMIN,
    );
    await svc.transitionItem(org, renamed.item.id, "publish", rev(view), ADMIN);
    // Published as "Published question?", with a pending draft "Pending question?".
    const pending = await svc.createItem(
      org,
      { question: "Published question?", answer: ANSWER },
      "form",
      ADMIN,
    );
    view = await svc.transitionItem(org, pending.item.id, "publish", rev(pending), ADMIN);
    await svc.saveItem(org, pending.item.id, rev(view), { question: "Pending question?" }, ADMIN);
    // In review.
    const inReview = await svc.createItem(org, { question: "Reviewed question?" }, "form", ADMIN);
    await svc.transitionItem(org, inReview.item.id, "submit", rev(inReview), ADMIN);

    const result = await imp.importItems(
      org,
      {
        format: "json",
        items: [
          { question: QUESTION },
          { question: "Old question?" },
          { question: "New question?" },
          { question: "Published question?" },
          { question: "Pending question?" },
          { question: "Reviewed question?" },
        ],
      },
      OPERATOR,
    );
    expect(result.lines.map((l) => l.outcome)).toEqual([
      "created",
      "created",
      "skipped_duplicate",
      "skipped_duplicate",
      "skipped_duplicate",
      "skipped_duplicate",
    ]);
  });

  it("the item limit refuses the whole import and creates nothing", async () => {
    const org = await seedOrganization();
    await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const archived = await svc.createItem(org, { question: "Archived question?" }, "form", ADMIN);
    await svc.transitionItem(org, archived.item.id, "archive", rev(archived), ADMIN);
    const items = [{ question: "One?" }, { question: "Two?" }, { question: QUESTION }];

    await withEnv("FAQ_MAX_ITEMS_PER_ORGANIZATION", 2, async () => {
      // One item not archived plus two new ones passes 2; the duplicate does not count.
      const err = await rejectsWith(
        imp.importItems(org, { format: "json", items }, OPERATOR),
        "FAQ_ITEM_LIMIT",
      );
      expect(err.details).toEqual({ limit: 2 });
      expect(await importedItems(org)).toEqual([]);
      expect(await auditRows(org, "faq_import")).toHaveLength(0);

      // Exactly up to the limit is allowed (the archived item does not count).
      const result = await imp.importItems(
        org,
        { format: "json", items: [{ question: "One?" }, { question: QUESTION }] },
        OPERATOR,
      );
      expect(result).toMatchObject({ created: 1, skipped: 1, rejected: 0 });
    });
  });

  it("more lines than FAQ_IMPORT_MAX_ITEMS refuse the request", async () => {
    const org = await seedOrganization();
    await withEnv("FAQ_IMPORT_MAX_ITEMS", 2, async () => {
      const err = await rejectsWith(
        imp.importItems(org, { format: "csv", content: "question\nOne?\nTwo?\nThree?" }, OPERATOR),
        "INVALID_INPUT",
      );
      expect(err.details).toMatchObject({ limit: 2 });
    });
    expect(await storedItems(org)).toEqual([]);
  });

  it("an import that creates nothing writes no audit event", async () => {
    const org = await seedOrganization();
    const result = await imp.importItems(
      org,
      { format: "json", items: [{ question: "" }, { answer: ANSWER }] },
      OPERATOR,
    );
    expect(result).toMatchObject({ created: 0, skipped: 0, rejected: 2 });
    expect(await auditRows(org, "faq_import")).toHaveLength(0);
  });

  it("another organization does not see the items, and its own import is not a duplicate", async () => {
    const orgA = await seedOrganization();
    const orgB = await seedOrganization();
    const a = await imp.importItems(orgA, { format: "csv", content: CSV }, OPERATOR);

    expect((await svc.listItems(orgB, {}, 1, 100, ADMIN)).total).toBe(0);
    for (const id of createdIds(a)) {
      await rejectsWith(svc.getItem(orgB, id, ADMIN), "NOT_FOUND");
    }
    expect(await auditRows(orgB, "faq_import")).toHaveLength(0);

    const b = await imp.importItems(orgB, { format: "csv", content: CSV }, OPERATOR);
    expect(b.created).toBe(a.created);
    expect((await svc.listItems(orgA, {}, 1, 100, ADMIN)).total).toBe(a.created);
  });

  it("a caller below the minimum is refused, and an organization that does not exist is NOT_FOUND", async () => {
    const org = await seedOrganization();
    const err = await rejectsWith(
      imp.importItems(org, { format: "csv", content: CSV }, VIEWER),
      "FORBIDDEN",
    );
    expect(err.details).toEqual({ required_role: "operator" });
    expect(await storedItems(org)).toEqual([]);
    expect(await auditRows(org, "faq_import")).toHaveLength(0);

    await rejectsWith(
      imp.importItems(MISSING_ID, { format: "csv", content: CSV }, OPERATOR),
      "NOT_FOUND",
    );
  });
});

// ----- Bulk actions -----

describe("bulk actions", () => {
  it("submit: each item has its own result; the good ones change, the others do not", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const draftA = await svc.createItem(org, { question: "Draft A?" }, "form", ADMIN);
    const draftB = await svc.createItem(org, { question: "Draft B?" }, "form", ADMIN);
    const stale = await svc.saveItem(
      org,
      (await svc.createItem(org, { question: "Stale?" }, "form", ADMIN)).item.id,
      1,
      { answer: ANSWER },
      ADMIN,
    );
    const reviewed = await svc.createItem(org, { question: "Reviewed?" }, "form", ADMIN);
    const inReview = await svc.transitionItem(
      org,
      reviewed.item.id,
      "submit",
      rev(reviewed),
      ADMIN,
    );
    const foreign = await svc.createItem(other, { question: "Foreign?" }, "form", ADMIN);
    const before = await auditRows(org, "faq_item");
    const foreignBefore = await auditRows(other, "faq_item");

    const { results } = await bulk.bulkTransition(
      org,
      "submit",
      [
        { item_id: draftA.item.id, base_revision: rev(draftA) },
        { item_id: stale.item.id, base_revision: rev(stale) - 1 },
        { item_id: inReview.item.id, base_revision: rev(inReview) },
        { item_id: foreign.item.id, base_revision: rev(foreign) },
        { item_id: draftB.item.id, base_revision: rev(draftB) },
      ],
      OPERATOR,
    );

    expect(results).toEqual([
      { item_id: draftA.item.id, ok: true, error_code: null, revision: 2, evaluation: null },
      {
        item_id: stale.item.id,
        ok: false,
        error_code: "FAQ_VERSION_CONFLICT",
        revision: null,
        evaluation: null,
      },
      {
        item_id: inReview.item.id,
        ok: false,
        error_code: "FAQ_INVALID_STATE",
        revision: null,
        evaluation: null,
      },
      {
        item_id: foreign.item.id,
        ok: false,
        error_code: "NOT_FOUND",
        revision: null,
        evaluation: null,
      },
      { item_id: draftB.item.id, ok: true, error_code: null, revision: 2, evaluation: null },
    ]);
    expect(schemas.toFaqBulkResult({ results })).toEqual({ results });

    expect(await statusOf(org, draftA.item.id)).toBe("in_review");
    expect(await statusOf(org, draftB.item.id)).toBe("in_review");
    const staleNow = await svc.getItem(org, stale.item.id, ADMIN);
    expect([schemas.toFaqItem(staleNow).status, rev(staleNow)]).toEqual(["draft", rev(stale)]);
    expect(rev(await svc.getItem(org, inReview.item.id, ADMIN))).toBe(rev(inReview));
    const foreignNow = await svc.getItem(other, foreign.item.id, ADMIN);
    expect([schemas.toFaqItem(foreignNow).status, rev(foreignNow)]).toEqual(["draft", 1]);

    // One audit event per item that changed, and none for the others.
    const added = (await auditRows(org, "faq_item")).slice(before.length);
    expect(added.map((e) => [e.entity_id, e.action])).toEqual([
      [draftA.item.id, "faq.item_submitted"],
      [draftB.item.id, "faq.item_submitted"],
    ]);
    expect(await auditRows(other, "faq_item")).toHaveLength(foreignBefore.length);
  });

  it("publish and archive in bulk, with the refusals of the item's state", async () => {
    const org = await seedOrganization();
    const ready = await svc.createItem(org, { question: "Ready?", answer: ANSWER }, "form", ADMIN);
    const noAnswer = await svc.createItem(org, { question: "No answer?" }, "form", ADMIN);

    const published = await bulk.bulkTransition(
      org,
      "publish",
      [
        { item_id: ready.item.id, base_revision: rev(ready) },
        { item_id: noAnswer.item.id, base_revision: rev(noAnswer) },
      ],
      ADMIN,
    );
    expect(published.results).toEqual([
      { item_id: ready.item.id, ok: true, error_code: null, revision: 2, evaluation: null },
      {
        item_id: noAnswer.item.id,
        ok: false,
        error_code: "FAQ_ANSWER_REQUIRED",
        revision: null,
        evaluation: null,
      },
    ]);
    expect(await statusOf(org, ready.item.id)).toBe("published");

    const archived = await bulk.bulkTransition(
      org,
      "archive",
      [
        { item_id: ready.item.id, base_revision: 2 },
        { item_id: noAnswer.item.id, base_revision: 1 },
      ],
      ADMIN,
    );
    expect(archived.results.map((r) => [r.ok, r.revision])).toEqual([
      [true, 3],
      [true, 2],
    ]);
    expect(await statusOf(org, ready.item.id)).toBe("archived");
    expect(await statusOf(org, noAnswer.item.id)).toBe("archived");

    const again = await bulk.bulkTransition(
      org,
      "archive",
      [{ item_id: ready.item.id, base_revision: 3 }],
      ADMIN,
    );
    expect(again.results[0]).toMatchObject({ ok: false, error_code: "FAQ_INVALID_STATE" });
  });

  it("an operator is refused publish and archive in bulk, before anything runs, and allowed submit", async () => {
    const org = await seedOrganization();
    const item = await svc.createItem(org, { question: QUESTION, answer: ANSWER }, "form", ADMIN);
    const before = await auditRows(org, "faq_item");
    const targets = [{ item_id: item.item.id, base_revision: rev(item) }];

    for (const action of ["publish", "archive"] as const) {
      const err = await rejectsWith(
        bulk.bulkTransition(org, action, targets, OPERATOR),
        "FORBIDDEN",
      );
      expect(err.details).toEqual({ required_role: "admin" });
    }
    expect(await auditRows(org, "faq_item")).toHaveLength(before.length);
    expect(rev(await svc.getItem(org, item.item.id, ADMIN))).toBe(rev(item));

    const err = await rejectsWith(bulk.bulkTransition(org, "submit", targets, VIEWER), "FORBIDDEN");
    expect(err.details).toEqual({ required_role: "operator" });

    const { results } = await bulk.bulkTransition(org, "submit", targets, OPERATOR);
    expect(results).toEqual([
      { item_id: item.item.id, ok: true, error_code: null, revision: 2, evaluation: null },
    ]);
    expect(await auditRows(org, "faq_item")).toHaveLength(before.length + 1);
  });
});
