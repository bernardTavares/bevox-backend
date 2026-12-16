/**
 * Integration test — the lifecycle of an organization's FAQ items
 * (src/modules/faq/service.ts) against a real Postgres: the whole cycle
 * (create, save, submit, return to draft, publish, edit a published item,
 * publish the change, archive, unarchive), every refusal with its code, the
 * item revision as the concurrency token (a stale save or transition, two
 * saves of a published item or of a draft at the same time, one step per
 * write and none on a save that changes nothing), the item limit, another organization's item, a caller below the minimum, the list
 * and its filters, the categories, the summary, the versions, and exactly
 * one audit event per write, for each kind of author.
 *
 * Starts Postgres (pg_uuidv7) with testcontainers on its own ephemeral port
 * and applies the migrations. There is no Redis here, on purpose: `REDIS_URL`
 * points at a port nothing listens on. The synchronization of the search copy
 * is on, as by default, so every publication and archiving tries the
 * knowledge queue and does not reach it: the write is done all the same, and
 * the item stays `pending` for the sweep (checked in
 * test/integration/faq-index-sync.test.ts, with a Redis). Every case seeds
 * its own organizations, so nothing is cleaned between cases.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-lifecycle.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Schemas from "@/modules/faq/schemas.js";
import type * as Service from "@/modules/faq/service.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const USER_ID = "01890a5d-ac96-774b-bcce-b302099ac001";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099ac002";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099ac003";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099ac004";
const MISSING_ID = "01890a5d-ac96-774b-bcce-b302099ac0ff";

const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";
const NEW_ANSWER = "We open at ten.";
const REASON = "Example reason";

const USER: AuditAuthor = { kind: "user", userId: USER_ID };
const PARTNER: AuditAuthor = {
  kind: "partner",
  partnerId: PARTNER_ID,
  credentialPrefix: "exampleprefix",
};
const PERSON: AuditAuthor = { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID };
const STAFF: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_support" };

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
  // Required by the environment schema; nothing listens there.
  process.env.REDIS_URL = "redis://localhost:1";
  delete process.env.FAQ_MAX_ITEMS_PER_ORGANIZATION;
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
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

async function auditOf(organizationId: string, itemId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type = 'faq_item' AND entity_id = $2
      ORDER BY created_at, id`,
    [organizationId, itemId],
  );
  return res.rows;
}

async function auditCount(organizationId: string): Promise<number> {
  const res = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_events
      WHERE organization_id = $1 AND entity_type = 'faq_item'`,
    [organizationId],
  );
  return res.rows[0]!.n;
}

interface VersionDbRow {
  id: string;
  number: number;
  state: string;
  answer: string | null;
  category: string | null;
  published_at: Date | null;
}

async function versionsOf(itemId: string): Promise<VersionDbRow[]> {
  const res = await pool.query<VersionDbRow>(
    `SELECT id, number, state, answer, category, published_at
       FROM faq_item_versions WHERE item_id = $1 ORDER BY number`,
    [itemId],
  );
  return res.rows;
}

/** The item's head version id, as a client would read it. */
function head(view: Service.FaqItemView): string {
  return schemas.toFaqItem(view).head_version_id;
}

/** The item's revision, as a client would read it and send back. */
function rev(view: Service.FaqItemView): number {
  return schemas.toFaqItem(view).revision;
}

/** Creates an item with an answer and publishes it; returns the item. */
async function seedPublished(
  organizationId: string,
  input: Service.FaqItemInput = { question: QUESTION, answer: ANSWER },
  source: Service.FaqSource = "form",
): Promise<Service.FaqItemView> {
  const created = await svc.createItem(organizationId, input, source, ADMIN);
  return svc.transitionItem(organizationId, created.item.id, "publish", rev(created), ADMIN);
}

async function withItemLimit<T>(limit: number, run: () => Promise<T>): Promise<T> {
  process.env.FAQ_MAX_ITEMS_PER_ORGANIZATION = String(limit);
  resetEnvCache();
  try {
    return await run();
  } finally {
    delete process.env.FAQ_MAX_ITEMS_PER_ORGANIZATION;
    resetEnvCache();
  }
}

// ----- The whole cycle -----

describe("the lifecycle of an item", () => {
  it("create, save, submit, return, submit, publish, edit, publish the change, archive, unarchive", async () => {
    const org = await seedOrganization();

    const created = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const itemId = created.item.id;
    expect(schemas.toFaqItem(created)).toMatchObject({
      organization_id: org,
      source: "form",
      status: "draft",
      has_pending_change: false,
      pending_state: "draft",
      published: null,
      archived_at: null,
    });
    const v1 = created.pending!.id;
    expect(created.pending).toMatchObject({ number: 1, state: "draft", answer: null });
    expect(head(created)).toBe(v1);

    expect(rev(created)).toBe(1);

    const saved = await svc.saveItem(org, itemId, rev(created), { answer: ANSWER }, ADMIN);
    expect(saved.pending).toMatchObject({ id: v1, answer: ANSWER, state: "draft" });

    const submitted = await svc.transitionItem(org, itemId, "submit", rev(saved), ADMIN);
    expect(schemas.toFaqItem(submitted)).toMatchObject({
      status: "in_review",
      pending_state: "in_review",
    });
    expect(submitted.pending!.submitted_at).not.toBeNull();
    expect(submitted.pending!.submitted_by_type).toBe("user");
    expect(submitted.pending!.submitted_by_id).toBe(USER_ID);

    const returned = await svc.transitionItem(
      org,
      itemId,
      "return_to_draft",
      rev(submitted),
      ADMIN,
    );
    expect(schemas.toFaqItem(returned).status).toBe("draft");
    expect(returned.pending!.submitted_at).toBeNull();

    const resubmitted = await svc.transitionItem(org, itemId, "submit", rev(returned), ADMIN);
    const published = await svc.transitionItem(org, itemId, "publish", rev(resubmitted), ADMIN);
    expect(schemas.toFaqItem(published)).toMatchObject({
      status: "published",
      has_pending_change: false,
      pending_state: null,
      pending: null,
      head_version_id: v1,
    });
    expect(published.published).toMatchObject({ id: v1, state: "published", answer: ANSWER });
    expect(published.published!.published_at).not.toBeNull();
    expect(published.published!.published_by_id).toBe(USER_ID);

    // Edit the published item: a pending version; the published one is untouched.
    const edited = await svc.saveItem(org, itemId, rev(published), { answer: NEW_ANSWER }, ADMIN);
    const v2 = edited.pending!.id;
    expect(v2).not.toBe(v1);
    expect(schemas.toFaqItem(edited)).toMatchObject({
      status: "published",
      has_pending_change: true,
      pending_state: "draft",
      head_version_id: v2,
    });
    expect(edited.pending).toMatchObject({ number: 2, state: "draft", answer: NEW_ANSWER });
    expect(edited.published).toMatchObject({ id: v1, state: "published", answer: ANSWER });
    expect((await versionsOf(itemId)).map((v) => [v.number, v.state, v.answer])).toEqual([
      [1, "published", ANSWER],
      [2, "draft", NEW_ANSWER],
    ]);

    const changeSubmitted = await svc.transitionItem(org, itemId, "submit", rev(edited), ADMIN);
    const republished = await svc.transitionItem(
      org,
      itemId,
      "publish",
      rev(changeSubmitted),
      ADMIN,
    );
    expect(republished.published).toMatchObject({ id: v2, answer: NEW_ANSWER });
    expect(republished.pending).toBeNull();
    expect((await versionsOf(itemId)).map((v) => v.state)).toEqual(["superseded", "published"]);

    const archived = await svc.transitionItem(org, itemId, "archive", rev(republished), ADMIN);
    expect(schemas.toFaqItem(archived)).toMatchObject({
      status: "archived",
      published: null,
      pending: null,
      head_version_id: v2,
    });
    expect(archived.item.archived_at).not.toBeNull();
    expect(archived.item.archived_by_type).toBe("user");
    expect(archived.item.archived_by_id).toBe(USER_ID);
    expect((await versionsOf(itemId)).map((v) => v.state)).toEqual(["superseded", "superseded"]);

    const unarchived = await svc.transitionItem(org, itemId, "unarchive", rev(archived), ADMIN);
    // One write each: created, saved, submitted, returned, submitted, published, edited,
    // submitted, published, archived, unarchived.
    expect(rev(unarchived)).toBe(11);
    expect(schemas.toFaqItem(unarchived)).toMatchObject({
      status: "draft",
      has_pending_change: false,
      pending_state: "draft",
      published: null,
      archived_at: null,
    });
    // A copy of the last published version, by the caller.
    expect(unarchived.pending).toMatchObject({
      number: 3,
      state: "draft",
      question: QUESTION,
      answer: NEW_ANSWER,
      created_by_type: "user",
      created_by_id: USER_ID,
      published_at: null,
    });
    expect(unarchived.item.archived_by_type).toBeNull();

    const actions = (await auditOf(org, itemId)).map((row) => row.action);
    expect(actions).toEqual([
      "faq.item_created",
      "faq.item_updated",
      "faq.item_submitted",
      "faq.item_returned_to_draft",
      "faq.item_submitted",
      "faq.item_published",
      "faq.item_updated",
      "faq.item_submitted",
      "faq.item_published",
      "faq.item_archived",
      "faq.item_unarchived",
    ]);
  });

  it("a publication is done although the knowledge queue cannot be reached: the item waits for the sweep", async () => {
    const org = await seedOrganization();
    const created = await svc.createItem(
      org,
      { question: QUESTION, answer: ANSWER },
      "form",
      ADMIN,
    );
    expect(schemas.toFaqItem(created).index).toEqual({
      state: "not_indexed",
      indexed_version_id: null,
      indexed_at: null,
      error: null,
    });

    const started = Date.now();
    const published = await svc.transitionItem(
      org,
      created.item.id,
      "publish",
      rev(created),
      ADMIN,
    );
    // The wait for the queue is bounded: about two seconds, and none while
    // the queue is known to be out of reach.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(schemas.toFaqItem(published)).toMatchObject({ status: "published", revision: 2 });
    expect(schemas.toFaqItem(published).index).toEqual({
      state: "pending",
      indexed_version_id: null,
      indexed_at: null,
      error: null,
    });
    const stored = await pool.query<{
      index_state: string;
      index_request_id: string | null;
      index_attempts: number;
      index_requested_at: Date | null;
      revision: number;
    }>(
      `SELECT index_state, index_request_id, index_attempts, index_requested_at, revision
         FROM faq_items WHERE id = $1`,
      [created.item.id],
    );
    expect(stored.rows[0]).toMatchObject({
      index_state: "pending",
      index_attempts: 1,
      revision: 2,
    });
    expect(stored.rows[0]!.index_request_id).not.toBeNull();
    expect(stored.rows[0]!.index_requested_at).not.toBeNull();

    // An archiving asks for the removal of what the copy may hold.
    const archived = await svc.transitionItem(
      org,
      created.item.id,
      "archive",
      rev(published),
      ADMIN,
    );
    expect(schemas.toFaqItem(archived).index.state).toBe("pending");
    expect(archived.item.index_request_id).not.toBe(stored.rows[0]!.index_request_id);

    // An item that was never published has nothing in the copy: nothing is sent.
    const draft = await svc.createItem(org, { question: "Do you take cards?" }, "form", ADMIN);
    const archivedDraft = await svc.transitionItem(
      org,
      draft.item.id,
      "archive",
      rev(draft),
      ADMIN,
    );
    expect(schemas.toFaqItem(archivedDraft).index.state).toBe("not_indexed");
    expect(archivedDraft.item.index_request_id).toBeNull();
  });

  it("unarchive of an item that was never published copies its latest version", async () => {
    const org = await seedOrganization();
    const created = await svc.createItem(
      org,
      { question: QUESTION, answer: ANSWER, category: "Hours", keywords: ["hours"] },
      "import",
      ADMIN,
    );
    const archived = await svc.transitionItem(org, created.item.id, "archive", rev(created), ADMIN);
    expect((await versionsOf(created.item.id)).map((v) => v.state)).toEqual(["discarded"]);

    const unarchived = await svc.transitionItem(
      org,
      created.item.id,
      "unarchive",
      rev(archived),
      callerOf(PARTNER, "admin"),
    );
    expect(unarchived.pending).toMatchObject({
      number: 2,
      state: "draft",
      answer: ANSWER,
      category: "Hours",
      keywords: ["hours"],
      created_by_type: "partner",
      created_by_id: PARTNER_ID,
    });
  });

  it("discarding the change of an unpublished item archives it; of a published one keeps it published", async () => {
    const org = await seedOrganization();

    const draft = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const discarded = await svc.transitionItem(
      org,
      draft.item.id,
      "discard_change",
      rev(draft),
      OPERATOR,
    );
    expect(schemas.toFaqItem(discarded).status).toBe("archived");
    expect((await versionsOf(draft.item.id)).map((v) => v.state)).toEqual(["discarded"]);

    const published = await seedPublished(org);
    const edited = await svc.saveItem(
      org,
      published.item.id,
      rev(published),
      { answer: NEW_ANSWER },
      OPERATOR,
    );
    const kept = await svc.transitionItem(
      org,
      published.item.id,
      "discard_change",
      rev(edited),
      OPERATOR,
    );
    expect(schemas.toFaqItem(kept)).toMatchObject({
      status: "published",
      has_pending_change: false,
      pending: null,
      archived_at: null,
    });
    expect(kept.published!.answer).toBe(ANSWER);
    expect((await versionsOf(published.item.id)).map((v) => v.state)).toEqual([
      "published",
      "discarded",
    ]);
  });
});

// ----- Refusals -----

describe("refusals", () => {
  it("each action the item's state does not allow is FAQ_INVALID_STATE, and writes nothing", async () => {
    const org = await seedOrganization();
    const draft = await svc.createItem(org, { question: QUESTION, answer: ANSWER }, "form", ADMIN);
    const published = await seedPublished(org);
    const toReview = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const inReview = await svc.transitionItem(
      org,
      toReview.item.id,
      "submit",
      rev(toReview),
      ADMIN,
    );
    const archivedSource = await seedPublished(org);
    const archived = await svc.transitionItem(
      org,
      archivedSource.item.id,
      "archive",
      rev(archivedSource),
      ADMIN,
    );
    const before = await auditCount(org);

    // A draft cannot go back to draft nor be unarchived.
    await rejectsWith(
      svc.transitionItem(org, draft.item.id, "return_to_draft", rev(draft), ADMIN),
      "FAQ_INVALID_STATE",
    );
    await rejectsWith(
      svc.transitionItem(org, draft.item.id, "unarchive", rev(draft), ADMIN),
      "FAQ_INVALID_STATE",
    );
    // A published item without a change has nothing to submit, discard or publish.
    for (const action of ["submit", "return_to_draft", "discard_change", "publish"] as const) {
      await rejectsWith(
        svc.transitionItem(org, published.item.id, action, rev(published), ADMIN),
        "FAQ_INVALID_STATE",
      );
    }
    // In review: return it to draft before saving; it cannot be submitted again.
    await rejectsWith(
      svc.saveItem(org, inReview.item.id, rev(inReview), { answer: ANSWER }, ADMIN),
      "FAQ_INVALID_STATE",
    );
    await rejectsWith(
      svc.transitionItem(org, inReview.item.id, "submit", rev(inReview), ADMIN),
      "FAQ_INVALID_STATE",
    );
    // An archived item accepts only unarchive.
    await rejectsWith(
      svc.saveItem(org, archived.item.id, rev(archived), { answer: NEW_ANSWER }, ADMIN),
      "FAQ_INVALID_STATE",
    );
    for (const action of [
      "submit",
      "return_to_draft",
      "discard_change",
      "publish",
      "archive",
    ] as const) {
      await rejectsWith(
        svc.transitionItem(org, archived.item.id, action, rev(archived), ADMIN),
        "FAQ_INVALID_STATE",
      );
    }

    expect(await auditCount(org)).toBe(before);
  });

  it("publishing a pending version without an answer is FAQ_ANSWER_REQUIRED", async () => {
    const org = await seedOrganization();
    const created = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    await rejectsWith(
      svc.transitionItem(org, created.item.id, "publish", rev(created), ADMIN),
      "FAQ_ANSWER_REQUIRED",
    );

    // Clearing the answer of a change to a published item: same refusal.
    const published = await seedPublished(org);
    const cleared = await svc.saveItem(
      org,
      published.item.id,
      rev(published),
      { answer: null },
      ADMIN,
    );
    expect(cleared.pending!.answer).toBeNull();
    expect(cleared.published!.answer).toBe(ANSWER);
    await rejectsWith(
      svc.transitionItem(org, published.item.id, "publish", rev(cleared), ADMIN),
      "FAQ_ANSWER_REQUIRED",
    );
  });

  it("a base revision that is not the item's is FAQ_VERSION_CONFLICT, with the current revision", async () => {
    const org = await seedOrganization();
    const published = await seedPublished(org);
    const stale = rev(published);
    const edited = await svc.saveItem(org, published.item.id, stale, { answer: NEW_ANSWER }, ADMIN);
    expect(rev(edited)).toBe(stale + 1);
    const before = await auditCount(org);

    // The save moved the revision: the one read before it is stale.
    const err = await rejectsWith(
      svc.saveItem(org, published.item.id, stale, { answer: "Another answer." }, ADMIN),
      "FAQ_VERSION_CONFLICT",
    );
    expect(err.details).toEqual({ item_id: published.item.id, current_revision: rev(edited) });
    await rejectsWith(
      svc.transitionItem(org, published.item.id, "publish", stale, ADMIN),
      "FAQ_VERSION_CONFLICT",
    );
    // A revision ahead of the item's is a conflict too.
    await rejectsWith(
      svc.transitionItem(org, published.item.id, "archive", rev(edited) + 1, ADMIN),
      "FAQ_VERSION_CONFLICT",
    );
    // Even a save that would change nothing checks the revision first.
    await rejectsWith(
      svc.saveItem(org, published.item.id, stale, { answer: NEW_ANSWER }, ADMIN),
      "FAQ_VERSION_CONFLICT",
    );
    expect(await auditCount(org)).toBe(before);
    const now = await svc.getItem(org, published.item.id, ADMIN);
    expect(head(now)).toBe(head(edited));
    expect(rev(now)).toBe(rev(edited));
  });

  it("two saves of a published item at the same time with the same base: one wins, the other is FAQ_VERSION_CONFLICT", async () => {
    const org = await seedOrganization();
    const published = await seedPublished(org);
    const base = rev(published);

    const results = await Promise.allSettled([
      svc.saveItem(org, published.item.id, base, { answer: "First answer." }, ADMIN),
      svc.saveItem(org, published.item.id, base, { answer: "Second answer." }, ADMIN),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(((rejected[0] as PromiseRejectedResult).reason as { code?: string }).code).toBe(
      "FAQ_VERSION_CONFLICT",
    );

    const versions = await versionsOf(published.item.id);
    expect(versions.map((v) => v.state)).toEqual(["published", "draft"]);
    const updates = (await auditOf(org, published.item.id)).filter(
      (row) => row.action === "faq.item_updated",
    );
    expect(updates).toHaveLength(1);
  });

  it("two saves of the same draft at the same time with the same base revision: one wins, the other is FAQ_VERSION_CONFLICT", async () => {
    const org = await seedOrganization();
    const draft = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    const base = rev(draft);

    const results = await Promise.allSettled([
      svc.saveItem(org, draft.item.id, base, { answer: "First answer." }, ADMIN),
      svc.saveItem(org, draft.item.id, base, { answer: "Second answer." }, ADMIN),
    ]);
    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Service.FaqItemView> => r.status === "fulfilled",
    );
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as {
      code?: string;
      details?: Record<string, unknown>;
    };
    expect(reason.code).toBe("FAQ_VERSION_CONFLICT");
    expect(reason.details).toEqual({ item_id: draft.item.id, current_revision: base + 1 });

    // The draft was edited in place once, with the winner's answer; nothing was overwritten.
    const winner = fulfilled[0]!.value;
    const versions = await versionsOf(draft.item.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.id).toBe(head(draft));
    expect(versions[0]!.answer).toBe(winner.pending!.answer);
    expect(rev(await svc.getItem(org, draft.item.id, ADMIN))).toBe(base + 1);
    const updates = (await auditOf(org, draft.item.id)).filter(
      (row) => row.action === "faq.item_updated",
    );
    expect(updates).toHaveLength(1);
  });

  it("a transition with a revision read before another write is FAQ_VERSION_CONFLICT, and the change stays", async () => {
    const org = await seedOrganization();
    const published = await seedPublished(org);
    const edited = await svc.saveItem(
      org,
      published.item.id,
      rev(published),
      { answer: NEW_ANSWER },
      ADMIN,
    );
    // Both callers read the item now; the first submits the change.
    const readByBoth = rev(edited);
    const submitted = await svc.transitionItem(
      org,
      published.item.id,
      "submit",
      readByBoth,
      OPERATOR,
    );
    const before = await auditCount(org);

    // The second still holds the revision it read before the submit.
    const err = await rejectsWith(
      svc.transitionItem(org, published.item.id, "discard_change", readByBoth, OPERATOR),
      "FAQ_VERSION_CONFLICT",
    );
    expect(err.details).toEqual({ item_id: published.item.id, current_revision: rev(submitted) });

    const now = await svc.getItem(org, published.item.id, ADMIN);
    expect(schemas.toFaqItem(now)).toMatchObject({
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
      head_version_id: head(edited),
      revision: rev(submitted),
    });
    expect(now.pending!.answer).toBe(NEW_ANSWER);
    expect(await auditCount(org)).toBe(before);
  });

  it("the revision goes up by exactly one per write, and not at all on a save that changes nothing", async () => {
    const org = await seedOrganization();
    const created = await svc.createItem(org, { question: QUESTION }, "form", ADMIN);
    expect(rev(created)).toBe(1);

    const steps: Array<(current: Service.FaqItemView) => Promise<Service.FaqItemView>> = [
      (c) => svc.saveItem(org, c.item.id, rev(c), { answer: ANSWER }, ADMIN),
      (c) => svc.saveItem(org, c.item.id, rev(c), { keywords: ["hours"] }, ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "submit", rev(c), ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "return_to_draft", rev(c), ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "submit", rev(c), ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "publish", rev(c), ADMIN),
      (c) => svc.saveItem(org, c.item.id, rev(c), { answer: NEW_ANSWER }, ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "discard_change", rev(c), ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "archive", rev(c), ADMIN),
      (c) => svc.transitionItem(org, c.item.id, "unarchive", rev(c), ADMIN),
    ];
    let current = created;
    for (const step of steps) {
      const next = await step(current);
      expect(rev(next)).toBe(rev(current) + 1);
      current = next;
    }

    // A save that changes nothing leaves the revision where it is.
    const same = await svc.saveItem(
      org,
      current.item.id,
      rev(current),
      { answer: current.pending!.answer, keywords: current.pending!.keywords },
      ADMIN,
    );
    expect(rev(same)).toBe(rev(current));
    expect(rev(await svc.getItem(org, current.item.id, ADMIN))).toBe(1 + steps.length);

    // The database agrees, and the list carries the same revision.
    const { rows } = await pool.query<{ revision: number }>(
      `SELECT revision FROM faq_items WHERE id = $1`,
      [current.item.id],
    );
    expect(rows[0]!.revision).toBe(1 + steps.length);
    const listed = await svc.listItems(org, {}, 1, 20, ADMIN);
    expect(listed.rows.find((r) => r.id === current.item.id)!.revision).toBe(1 + steps.length);
    expect((await auditOf(org, current.item.id)).length).toBe(1 + steps.length);
  });

  it("the item limit: a creation and an unarchive over FAQ_MAX_ITEMS_PER_ORGANIZATION are refused", async () => {
    const org = await seedOrganization();
    await withItemLimit(2, async () => {
      const first = await svc.createItem(org, { question: "Question one?" }, "form", ADMIN);
      await svc.createItem(org, { question: "Question two?" }, "form", ADMIN);
      const err = await rejectsWith(
        svc.createItem(org, { question: "Question three?" }, "form", ADMIN),
        "FAQ_ITEM_LIMIT",
      );
      expect(err.details).toEqual({ limit: 2 });

      // Archived items do not count.
      const archived = await svc.transitionItem(org, first.item.id, "archive", rev(first), ADMIN);
      await svc.createItem(org, { question: "Question three?" }, "form", ADMIN);

      // Back to two items not archived: the archived one cannot come back.
      await rejectsWith(
        svc.transitionItem(org, first.item.id, "unarchive", rev(archived), ADMIN),
        "FAQ_ITEM_LIMIT",
      );
      expect(schemas.toFaqItem(await svc.getItem(org, first.item.id, ADMIN)).status).toBe(
        "archived",
      );
    });
  });

  it("another organization's item, a missing one and a malformed id are all NOT_FOUND", async () => {
    const orgA = await seedOrganization();
    const orgB = await seedOrganization();
    const item = await seedPublished(orgA);
    const base = rev(item);

    for (const [org, id] of [
      [orgB, item.item.id],
      [orgA, MISSING_ID],
      [orgA, "not-a-uuid"],
    ] as const) {
      await rejectsWith(svc.getItem(org, id, ADMIN), "NOT_FOUND");
      await rejectsWith(svc.listVersions(org, id, ADMIN), "NOT_FOUND");
      await rejectsWith(svc.saveItem(org, id, base, { answer: NEW_ANSWER }, ADMIN), "NOT_FOUND");
      await rejectsWith(svc.transitionItem(org, id, "archive", base, ADMIN), "NOT_FOUND");
    }
    // Nothing changed on the item of organization A.
    expect(schemas.toFaqItem(await svc.getItem(orgA, item.item.id, ADMIN)).status).toBe(
      "published",
    );
    expect(await auditCount(orgB)).toBe(0);
    // Organization B's list does not see it.
    expect((await svc.listItems(orgB, {}, 1, 20, ADMIN)).total).toBe(0);
  });

  it("a caller below the minimum is FORBIDDEN with the role it needs, and nothing is written", async () => {
    const org = await seedOrganization();
    const created = await svc.createItem(
      org,
      { question: QUESTION, answer: ANSWER },
      "form",
      OPERATOR,
    );
    const before = await auditCount(org);

    // An operator edits, but does not publish, archive or unarchive.
    for (const action of ["publish", "archive", "unarchive"] as const) {
      const err = await rejectsWith(
        svc.transitionItem(org, created.item.id, action, rev(created), OPERATOR),
        "FORBIDDEN",
      );
      expect(err.details).toEqual({ required_role: "admin" });
    }
    // Below operator: not even a read. Each call starts only when it is awaited.
    const calls: Array<() => Promise<unknown>> = [
      () => svc.getItem(org, created.item.id, VIEWER),
      () => svc.listItems(org, {}, 1, 20, VIEWER),
      () => svc.listVersions(org, created.item.id, VIEWER),
      () => svc.listCategories(org, VIEWER),
      () => svc.summarize(org, VIEWER),
      () => svc.createItem(org, { question: QUESTION }, "form", VIEWER),
      () => svc.saveItem(org, created.item.id, rev(created), { answer: NEW_ANSWER }, VIEWER),
      () => svc.transitionItem(org, created.item.id, "submit", rev(created), VIEWER),
    ];
    for (const call of calls) {
      const err = await rejectsWith(call(), "FORBIDDEN");
      expect(err.details).toEqual({ required_role: "operator" });
    }

    expect(await auditCount(org)).toBe(before);
    expect(schemas.toFaqItem(await svc.getItem(org, created.item.id, ADMIN)).status).toBe("draft");
  });
});

// ----- Reads -----

describe("the list, categories, summary and versions", () => {
  /**
   * One organization with an item in each state:
   *  - draft: draft only, "Hours", source form;
   *  - review: in review only, "Billing", source import, "50%" in the question;
   *  - published: published, "Hours", "Parking_lot" in the answer;
   *  - changed: published as "Directions", with a pending change in review as "Location";
   *  - archived: archived, "Old".
   */
  async function seedList() {
    const org = await seedOrganization();
    const draft = await svc.createItem(
      org,
      { question: QUESTION, category: "Hours" },
      "form",
      ADMIN,
    );
    const reviewCreated = await svc.createItem(
      org,
      { question: "Do you take 50% deposits?", answer: "Yes.", category: "Billing" },
      "import",
      ADMIN,
    );
    const review = await svc.transitionItem(
      org,
      reviewCreated.item.id,
      "submit",
      rev(reviewCreated),
      ADMIN,
    );
    const published = await seedPublished(org, {
      question: "Is parking free?",
      answer: "The Parking_lot is free.",
      category: "Hours",
    });
    const changedPublished = await seedPublished(org, {
      question: "Where are you?",
      answer: "Downtown.",
      category: "Directions",
    });
    const changedEdited = await svc.saveItem(
      org,
      changedPublished.item.id,
      rev(changedPublished),
      { category: "Location" },
      ADMIN,
    );
    const changed = await svc.transitionItem(
      org,
      changedEdited.item.id,
      "submit",
      rev(changedEdited),
      ADMIN,
    );
    const archivedCreated = await svc.createItem(
      org,
      { question: "An old question?", category: "Old" },
      "preset",
      ADMIN,
    );
    const archived = await svc.transitionItem(
      org,
      archivedCreated.item.id,
      "archive",
      rev(archivedCreated),
      ADMIN,
    );
    return { org, draft, review, published, changed, archived };
  }

  async function idsOf(
    org: string,
    filters: Service.FaqListFilters,
  ): Promise<{ ids: string[]; total: number }> {
    const { rows, total } = await svc.listItems(org, filters, 1, 100, OPERATOR);
    return { ids: rows.map((row) => row.id).sort(), total };
  }

  it("filters by status, pending state, category, source and text", async () => {
    const s = await seedList();
    const sorted = (...views: Service.FaqItemView[]) => views.map((v) => v.item.id).sort();

    // No status: everything but archived, most recently changed first.
    const all = await svc.listItems(s.org, {}, 1, 100, OPERATOR);
    expect(all.total).toBe(4);
    expect(all.rows.map((r) => r.id).sort()).toEqual(
      sorted(s.draft, s.review, s.published, s.changed),
    );
    const times = all.rows.map((r) => r.updated_at.getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(all.rows[0]!.id).toBe(s.changed.item.id);

    expect(await idsOf(s.org, { status: "archived" })).toEqual({
      ids: sorted(s.archived),
      total: 1,
    });
    expect((await idsOf(s.org, { status: "draft" })).ids).toEqual(sorted(s.draft));
    expect((await idsOf(s.org, { status: "in_review" })).ids).toEqual(sorted(s.review));
    expect((await idsOf(s.org, { status: "published" })).ids).toEqual(
      sorted(s.published, s.changed),
    );

    // Pending state: the pending version's, published or not.
    expect((await idsOf(s.org, { pending_state: "in_review" })).ids).toEqual(
      sorted(s.review, s.changed),
    );
    expect((await idsOf(s.org, { pending_state: "draft" })).ids).toEqual(sorted(s.draft));

    // Category: exact, on the head version.
    expect((await idsOf(s.org, { category: "Hours" })).ids).toEqual(sorted(s.draft, s.published));
    expect((await idsOf(s.org, { category: "Location" })).ids).toEqual(sorted(s.changed));
    expect((await idsOf(s.org, { category: "Directions" })).ids).toEqual([]);
    expect((await idsOf(s.org, { category: "hours" })).ids).toEqual([]);

    expect((await idsOf(s.org, { source: "import" })).ids).toEqual(sorted(s.review));
    expect((await idsOf(s.org, { status: "archived", source: "preset" })).ids).toEqual(
      sorted(s.archived),
    );

    // Text: case-insensitive, on the head's question and answer; % and _ are literal.
    expect((await idsOf(s.org, { q: "OPENING hours" })).ids).toEqual(sorted(s.draft));
    expect((await idsOf(s.org, { q: "downtown" })).ids).toEqual(sorted(s.changed));
    expect((await idsOf(s.org, { q: "50%" })).ids).toEqual(sorted(s.review));
    expect((await idsOf(s.org, { q: "%" })).ids).toEqual(sorted(s.review));
    expect((await idsOf(s.org, { q: "_" })).ids).toEqual(sorted(s.published));
    expect((await idsOf(s.org, { q: "parking_lot" })).ids).toEqual(sorted(s.published));
    expect((await idsOf(s.org, { q: "\\" })).ids).toEqual([]);

    // The row carries the head version's fields.
    const changedRow = all.rows.find((r) => r.id === s.changed.item.id)!;
    expect(changedRow).toMatchObject({
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
      head_version_id: s.changed.pending!.id,
      question: "Where are you?",
      category: "Location",
      sensitive: false,
    });
    expect(schemas.toFaqItemSummary(changedRow).id).toBe(s.changed.item.id);
  });

  it("pages the list, with the total", async () => {
    const s = await seedList();
    const first = await svc.listItems(s.org, {}, 1, 3, OPERATOR);
    const second = await svc.listItems(s.org, {}, 2, 3, OPERATOR);
    expect(first.total).toBe(4);
    expect(first.rows).toHaveLength(3);
    expect(second.rows).toHaveLength(1);
    expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(4);
    expect(schemas.toFaqItemPage(second.rows, 2, 3, second.total).pagination).toEqual({
      page: 2,
      per_page: 3,
      total: 4,
      total_pages: 2,
    });
    await rejectsWith(svc.listItems(s.org, {}, 0, 3, OPERATOR), "INVALID_INPUT");
    await rejectsWith(svc.listItems(s.org, {}, 1, 101, OPERATOR), "INVALID_INPUT");
  });

  it("lists the categories of head versions of items not archived, alphabetically", async () => {
    const s = await seedList();
    expect(await svc.listCategories(s.org, OPERATOR)).toEqual(["Billing", "Hours", "Location"]);
  });

  it("summarizes the counts", async () => {
    const s = await seedList();
    expect(await svc.summarize(s.org, OPERATOR)).toEqual({
      draft: 1,
      in_review: 1,
      published: 2,
      archived: 1,
      with_pending_change: 1,
      pending_in_review: 2,
      // The two published items wait for the search copy; the archived one
      // was never published, so nothing of it was ever sent.
      index_pending: 2,
      index_failed: 0,
      unanswered_waiting: 0,
      usage_candidates: 0,
      validated: 0,
      // No test question of the evaluation; the least and the most by default.
      evaluation: {
        active_questions: 0,
        min_questions: 50,
        max_questions: 200,
        // No round ever ran: nothing measured, nothing held, nothing on its way.
        measured: 0,
        passed: 0,
        results_current: null,
        results_run_id: null,
        last_full_run: null,
        queued_full_run_id: null,
        queued_generation_id: null,
      },
      // No report of the auditor was ever asked for: nothing found, nothing on its way.
      audit: {
        open_findings: 0,
        open_contradictions: 0,
        last_run: null,
        queued_run_id: null,
      },
    });
    expect(await svc.summarize(await seedOrganization(), OPERATOR)).toEqual({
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
      evaluation: {
        active_questions: 0,
        min_questions: 50,
        max_questions: 200,
        // No round ever ran: nothing measured, nothing held, nothing on its way.
        measured: 0,
        passed: 0,
        results_current: null,
        results_run_id: null,
        last_full_run: null,
        queued_full_run_id: null,
        queued_generation_id: null,
      },
      // No report of the auditor was ever asked for: nothing found, nothing on its way.
      audit: {
        open_findings: 0,
        open_contradictions: 0,
        last_run: null,
        queued_run_id: null,
      },
    });
  });

  it("lists the published, superseded and pending versions, newest first, never the discarded", async () => {
    const org = await seedOrganization();
    const published = await seedPublished(org);
    const v1 = head(published);
    const firstChange = await svc.saveItem(
      org,
      published.item.id,
      rev(published),
      { answer: "A change." },
      ADMIN,
    );
    const v2 = head(firstChange);
    expect((await svc.listVersions(org, published.item.id, OPERATOR)).map((v) => v.id)).toEqual([
      v2,
      v1,
    ]);

    const discarded = await svc.transitionItem(
      org,
      published.item.id,
      "discard_change",
      rev(firstChange),
      ADMIN,
    );
    const secondChange = await svc.saveItem(
      org,
      published.item.id,
      rev(discarded),
      { answer: NEW_ANSWER },
      ADMIN,
    );
    const v3 = head(secondChange);
    await svc.transitionItem(org, published.item.id, "publish", rev(secondChange), ADMIN);

    const versions = await svc.listVersions(org, published.item.id, OPERATOR);
    expect(versions.map((v) => [v.id, v.number, v.state])).toEqual([
      [v3, 3, "published"],
      [v1, 1, "superseded"],
    ]);
    expect(schemas.toFaqVersionList(versions).versions).toHaveLength(2);
  });
});

// ----- The audit trail -----

describe("the audit trail", () => {
  it("records each kind of author", async () => {
    const org = await seedOrganization();
    const cases: Array<{
      caller: Service.FaqCaller;
      action: string;
      actorType: string;
      actorId: string | null;
      authorData: Record<string, unknown>;
      reason: string | null;
      storedType: string;
      storedId: string | null;
    }> = [
      {
        caller: callerOf(USER, "operator"),
        action: "faq.item_created",
        actorType: "user",
        actorId: USER_ID,
        authorData: {},
        reason: null,
        storedType: "user",
        storedId: USER_ID,
      },
      {
        caller: callerOf(PARTNER, "admin"),
        action: "faq.item_created",
        actorType: "partner",
        actorId: PARTNER_ID,
        authorData: { credential_prefix: "exampleprefix" },
        reason: null,
        storedType: "partner",
        storedId: PARTNER_ID,
      },
      {
        caller: callerOf(PERSON, "operator"),
        action: "faq.item_created",
        actorType: "partner",
        actorId: PARTNER_ID,
        authorData: { partner_person_id: PERSON_ID },
        reason: null,
        storedType: "partner_person",
        storedId: PERSON_ID,
      },
      {
        caller: callerOf(STAFF, "admin", REASON),
        action: "staff.faq.item_created",
        actorType: "user",
        actorId: null,
        authorData: { actor_staff_id: STAFF_ID },
        reason: REASON,
        storedType: "staff",
        storedId: STAFF_ID,
      },
    ];

    for (const c of cases) {
      const created = await svc.createItem(
        org,
        { question: QUESTION, answer: ANSWER, keywords: ["hours"] },
        "form",
        c.caller,
      );
      const rows = await auditOf(org, created.item.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: c.action,
        actor_type: c.actorType,
        actor_id: c.actorId,
        reason_text: c.reason,
        before_json: null,
      });
      expect(rows[0]!.after_json).toEqual({
        question: QUESTION,
        answer: ANSWER,
        category: null,
        keywords: ["hours"],
        sensitive: false,
        source: "form",
        status: "draft",
        version_id: created.pending!.id,
        revision: 1,
        ...c.authorData,
      });
      expect(created.item.created_by_type).toBe(c.storedType);
      expect(created.item.created_by_id).toBe(c.storedId);
      expect(created.pending!.created_by_type).toBe(c.storedType);
      expect(created.pending!.created_by_id).toBe(c.storedId);
    }
  });

  it("a save records the changed fields, the version ids and the revisions; a transition the status, version ids and revisions", async () => {
    const org = await seedOrganization();
    const staff = callerOf(STAFF, "admin", REASON);
    const created = await svc.createItem(org, { question: QUESTION }, "form", staff);
    const v1 = head(created);

    const saved = await svc.saveItem(
      org,
      created.item.id,
      rev(created),
      { question: QUESTION, answer: ANSWER, keywords: ["hours", "open"] },
      staff,
    );
    const submitted = await svc.transitionItem(org, created.item.id, "submit", rev(saved), staff);
    const published = await svc.transitionItem(
      org,
      created.item.id,
      "publish",
      rev(submitted),
      staff,
    );
    const edited = await svc.saveItem(
      org,
      created.item.id,
      rev(published),
      { category: "Hours", sensitive: true },
      staff,
    );
    const v2 = head(edited);

    const rows = await auditOf(org, created.item.id);
    expect(rows.map((r) => r.action)).toEqual([
      "staff.faq.item_created",
      "staff.faq.item_updated",
      "staff.faq.item_submitted",
      "staff.faq.item_published",
      "staff.faq.item_updated",
    ]);
    for (const row of rows) {
      expect(row.reason_text).toBe(REASON);
      expect(row.actor_type).toBe("user");
      expect(row.actor_id).toBeNull();
      expect(row.after_json!["actor_staff_id"]).toBe(STAFF_ID);
    }
    expect(rows[0]!.after_json).toMatchObject({ version_id: v1, revision: 1 });
    // The question did not change, so it is not recorded.
    expect(rows[1]!.before_json).toEqual({
      answer: null,
      keywords: [],
      version_id: v1,
      revision: 1,
    });
    expect(rows[1]!.after_json).toEqual({
      answer: ANSWER,
      keywords: ["hours", "open"],
      version_id: v1,
      revision: 2,
      actor_staff_id: STAFF_ID,
    });
    expect(rows[2]!.before_json).toEqual({
      status: "draft",
      revision: 2,
      published_version_id: null,
      pending_version_id: v1,
    });
    expect(rows[2]!.after_json).toEqual({
      status: "in_review",
      revision: 3,
      published_version_id: null,
      pending_version_id: v1,
      actor_staff_id: STAFF_ID,
    });
    expect(rows[3]!.before_json).toEqual({
      status: "in_review",
      revision: 3,
      published_version_id: null,
      pending_version_id: v1,
    });
    expect(rows[3]!.after_json).toMatchObject({
      status: "published",
      revision: 4,
      published_version_id: v1,
      pending_version_id: null,
    });
    // Editing the published item: from the published version to the new pending one.
    expect(rows[4]!.before_json).toEqual({
      category: null,
      sensitive: false,
      version_id: v1,
      revision: 4,
    });
    expect(rows[4]!.after_json).toEqual({
      category: "Hours",
      sensitive: true,
      version_id: v2,
      revision: 5,
      actor_staff_id: STAFF_ID,
    });
  });

  it("a save that changes nothing writes nothing", async () => {
    const org = await seedOrganization();
    const draft = await svc.createItem(
      org,
      { question: QUESTION, answer: ANSWER, keywords: ["hours"] },
      "form",
      ADMIN,
    );
    const published = await seedPublished(org);
    const auditBefore = await auditCount(org);
    const draftTime = draft.item.updated_at.getTime();
    const publishedTime = published.item.updated_at.getTime();

    const sameDraft = await svc.saveItem(
      org,
      draft.item.id,
      rev(draft),
      { question: `  ${QUESTION} `, answer: ANSWER, keywords: ["hours"], sensitive: false },
      ADMIN,
    );
    expect(sameDraft.item.updated_at.getTime()).toBe(draftTime);
    expect(head(sameDraft)).toBe(head(draft));
    expect(rev(sameDraft)).toBe(rev(draft));

    // On a published item, no pending version is created either.
    const samePublished = await svc.saveItem(
      org,
      published.item.id,
      rev(published),
      { answer: ANSWER, category: null },
      ADMIN,
    );
    expect(samePublished.pending).toBeNull();
    expect(samePublished.item.updated_at.getTime()).toBe(publishedTime);
    expect(rev(samePublished)).toBe(rev(published));
    expect((await versionsOf(published.item.id)).map((v) => v.state)).toEqual(["published"]);

    expect(await auditCount(org)).toBe(auditBefore);
  });
});
