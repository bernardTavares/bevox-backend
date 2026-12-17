/**
 * Integration test — an organization's FAQ routes for the staff, over HTTP:
 * the same routes as the organization's, under
 * `/api/v1/staff/organizations/{organization_id}/faq`.
 *
 * The three staff roles read; bevox_observer is refused every write; a write
 * needs a reason, which is taken out of the body (the route's strict schema
 * never sees it) and recorded in the audit trail with the staff member's id
 * and the action prefixed `staff.`; an organization that does not exist (or
 * is deleted, or is not a UUID) is 404; a disabled organization is read, and
 * refused a write with `ORGANIZATION_DISABLED`; support and admin publish.
 *
 * The writes that ask for no reason are the ones that write none of the
 * organization's items: the two requests of a person who edits, a round of
 * the evaluation, a report of the auditor and a message to it. Here only the
 * guards every write shares see them; what they do is in the integration
 * tests of each (test/integration/faq-ai-requests.test.ts and the others).
 *
 * The synchronization of the search copy is on, as by default: publishing
 * puts a request on the knowledge queue of this Redis, which nobody consumes
 * here. The resync routes and what happens to the requests are checked in
 * test/integration/faq-index-sync.test.ts.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. One staff
 * account per role logs in through the staff session route. Organizations
 * are planted directly in the table. Afterwards every FAQ row and audit event
 * is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-faq.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as RouteTable from "@/modules/faq/route-table.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";
const REASON = "Example reason";
const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";

type Role = "admin" | "support" | "observer";

const faqUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;
const itemUrl = (organizationId: string, itemId: string, action = "") =>
  faqUrl(organizationId, `/items/${itemId}${action ? `/${action}` : ""}`);

interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  pending: { created_by: { type: string; id: string | null } } | null;
  index: { state: string; indexed_version_id: string | null; error: string | null };
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface AuditRow {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  after_json: Record<string, unknown> | null;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let routes: typeof RouteTable.FAQ_ROUTES;
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const tokens: Record<Role, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<Role, string> = { admin: "", support: "", observer: "" };

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();
  redisContainer = await new GenericContainer(REDIS_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .withStartupTimeout(60_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";
  delete process.env.FAQ_MAX_ITEMS_PER_ORGANIZATION;
  delete process.env.FAQ_IMPORT_MAX_ITEMS;
  // The synchronization of the search copy runs with its defaults.
  delete process.env.FAQ_INDEX_ENABLED;
  delete process.env.KNOWLEDGE_REQUESTS_QUEUE_NAME;
  delete process.env.KNOWLEDGE_RESULTS_QUEUE_NAME;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  ({ FAQ_ROUTES: routes } = await import("@/modules/faq/route-table.js"));
  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  const hash = await hashStaffPassword(PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    staffIds[role] = uuidv7();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [staffIds[role], email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    tokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  await flushRedis();
});

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  const { closeRedis } = await import("@/lib/redis.js");
  await closeRedis();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

// ----- Helpers -----

async function seedOrganization(status = "active"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo',
             'BRL','pt-BR',$2)`,
    [id, status],
  );
  return id;
}

function call(
  method: "GET" | "POST" | "PATCH",
  url: string,
  role?: Role,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: role ? { authorization: `Bearer ${tokens[role]}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as ErrorBody).error.code;
}

function itemOf(res: LightMyRequestResponse, status = 200): FaqItemBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as FaqItemBody;
}

async function createItem(
  organizationId: string,
  role: Role = "admin",
  body: Record<string, unknown> = { question: QUESTION, answer: ANSWER },
): Promise<FaqItemBody> {
  return itemOf(
    await call("POST", faqUrl(organizationId, "/items"), role, { ...body, reason: REASON }),
    201,
  );
}

async function countItems(organizationId: string): Promise<number> {
  const res = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM faq_items WHERE organization_id = $1`,
    [organizationId],
  );
  return Number(res.rows[0]!.n);
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type, actor_id, reason_text, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type IN ('faq_item', 'faq_import')
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/**
 * A concrete URL and a plausible body for a route: with the reason on a
 * write, but on the writes that ask for none.
 */
function sample(
  route: (typeof RouteTable.FAQ_ROUTES)[number],
  organizationId: string,
  itemId: string = newId(),
): { url: string; body: unknown } {
  const url = faqUrl(
    organizationId,
    route.path
      .replace(":item_id", itemId)
      .replace(":request_id", newId())
      .replace(":question_id", newId())
      .replace(":run_id", newId())
      .replace(":finding_id", newId())
      .replace(":set_id", newId()),
  );
  if (!route.write) return { url, body: undefined };
  // A request that calls a model: its own fields, and no reason.
  if (route.path === "/ai/suggest-answer") return { url, body: { question: QUESTION } };
  if (route.path.endsWith("/validate")) return { url, body: {} };
  // A round of the evaluation: no field, and no reason either.
  if (route.path === "/evaluation/runs") return { url, body: {} };
  // A report of the auditor: the same.
  if (route.path === "/audit/runs") return { url, body: {} };
  // A message to the auditor: its text, and no reason.
  if (route.path === "/audit/messages") return { url, body: { text: QUESTION } };
  let body: Record<string, unknown> = { base_revision: 1 };
  if (route.path === "/items") body = { question: QUESTION };
  if (route.method === "PATCH") body = { base_revision: 1, answer: ANSWER };
  if (route.path === "/items/import") body = { format: "csv", content: `question\n${QUESTION}\n` };
  if (route.path === "/items/bulk") {
    body = { action: "submit", items: [{ item_id: itemId, base_revision: 1 }] };
  }
  // A resync takes the reason and no other field.
  if (route.path.endsWith("/resync")) body = {};
  // The test questions of the evaluation; a generation takes the reason only.
  if (route.path === "/evaluation/questions") body = { text: QUESTION, expectation: "handoff" };
  if (route.path === "/evaluation/questions/:question_id") body = { active: false };
  if (route.path === "/evaluation/questions/generate") body = {};
  // Setting a finding of the auditor aside takes the reason only.
  if (route.path === "/audit/findings/:finding_id/ignore") body = {};
  // So do applying the rewrite a finding proposes, and taking its merge.
  if (route.path === "/audit/findings/:finding_id/apply") body = {};
  if (route.path === "/audit/findings/:finding_id/merge") body = {};
  // Applying a starter set takes the reason only.
  if (route.path === "/starter-sets/:set_id/apply") body = {};
  return { url, body: { ...body, reason: REASON } };
}

// ----- Reads -----

describe("reads", () => {
  for (const role of ["admin", "support", "observer"] as const) {
    it(`${role} reads the items, an item, its versions, the categories and the summary`, async () => {
      const org = await seedOrganization();
      const item = await createItem(org, "admin", {
        question: QUESTION,
        answer: ANSWER,
        category: "Hours",
      });
      for (const url of [
        faqUrl(org, "/items"),
        itemUrl(org, item.id),
        itemUrl(org, item.id, "versions"),
        faqUrl(org, "/categories"),
        faqUrl(org, "/summary"),
      ]) {
        const res = await call("GET", url, role);
        expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      }
      const categories = await call("GET", faqUrl(org, "/categories"), role);
      expect(categories.json()).toEqual({ categories: ["Hours"] });
    });
  }

  it("401 without the staff token", async () => {
    const org = await seedOrganization();
    const res = await call("GET", faqUrl(org, "/items"));
    expect(res.statusCode, res.body).toBe(401);
  });
});

// ----- Writes -----

describe("writes", () => {
  it("the observer gets 403 on every write", async () => {
    const org = await seedOrganization();
    const writes = routes.filter((r) => r.write);
    // Thirty-seven routes: fourteen reads and twenty-three writes.
    expect(routes).toHaveLength(37);
    expect(writes).toHaveLength(23);
    for (const route of writes) {
      const { url, body } = sample(route, org);
      const res = await call(route.method, url, "observer", body);
      expect(res.statusCode, `${route.method} ${route.path}: ${res.body}`).toBe(403);
      expect(errorCode(res)).toBe("FORBIDDEN");
    }
    expect(await countItems(org)).toBe(0);
  });

  it("a write without a reason, or with a blank one, is 400 and writes nothing", async () => {
    const org = await seedOrganization();
    for (const body of [{ question: QUESTION }, { question: QUESTION, reason: "   " }]) {
      const res = await call("POST", faqUrl(org, "/items"), "admin", body);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorCode(res)).toBe("INVALID_INPUT");
    }
    const noBody = await call("POST", itemUrl(org, newId(), "submit"), "admin");
    expect(noBody.statusCode, noBody.body).toBe(400);
    expect(await countItems(org)).toBe(0);
  });

  it("a valid write with a reason succeeds: the reason is not an unknown key to the route", async () => {
    const org = await seedOrganization();
    const created = await createItem(org, "support", { question: QUESTION });
    expect(created.pending?.created_by).toEqual({ type: "staff", id: staffIds.support });
    const patched = itemOf(
      await call("PATCH", itemUrl(org, created.id), "support", {
        base_revision: created.revision,
        answer: ANSWER,
        reason: REASON,
      }),
    );
    const submitted = itemOf(
      await call("POST", itemUrl(org, created.id, "submit"), "support", {
        base_revision: patched.revision,
        reason: REASON,
      }),
    );
    expect(submitted.status).toBe("in_review");
    // An unknown key next to the reason is still refused by the route's own schema.
    const extra = await call("POST", itemUrl(org, created.id, "return-to-draft"), "support", {
      base_revision: submitted.revision,
      reason: REASON,
      extra: true,
    });
    expect(extra.statusCode, extra.body).toBe(400);
  });

  it("records the reason and the staff member in the audit trail, the action prefixed staff.", async () => {
    const org = await seedOrganization();
    const created = await createItem(org, "admin");
    itemOf(
      await call("POST", itemUrl(org, created.id, "publish"), "support", {
        base_revision: created.revision,
        reason: "Publish the answer",
      }),
    );
    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "staff.faq.item_created",
      "staff.faq.item_published",
    ]);
    expect(audit[0]).toMatchObject({ actor_type: "user", actor_id: null, reason_text: REASON });
    expect(audit[0]!.after_json).toMatchObject({ actor_staff_id: staffIds.admin });
    expect(audit[1]).toMatchObject({ reason_text: "Publish the answer" });
    expect(audit[1]!.after_json).toMatchObject({ actor_staff_id: staffIds.support });
  });

  for (const role of ["admin", "support"] as const) {
    it(`${role} publishes`, async () => {
      const org = await seedOrganization();
      const created = await createItem(org, role);
      const published = itemOf(
        await call("POST", itemUrl(org, created.id, "publish"), role, {
          base_revision: created.revision,
          reason: REASON,
        }),
      );
      expect(published.status).toBe("published");
      // Sent to the search copy; the answer has not come back.
      expect(published.index).toMatchObject({ state: "pending", indexed_version_id: null });
    });
  }

  it("imports and applies a bulk action, each with a reason", async () => {
    const org = await seedOrganization();
    const imported = await call("POST", faqUrl(org, "/items/import"), "admin", {
      format: "json",
      items: [
        { question: QUESTION, answer: ANSWER },
        { question: "Do you take cards?", answer: "Yes" },
      ],
      reason: REASON,
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const lines = (imported.json() as { lines: Array<{ item_id: string }> }).lines;
    expect(lines).toHaveLength(2);

    const bulk = await call("POST", faqUrl(org, "/items/bulk"), "support", {
      action: "publish",
      items: lines.map((l) => ({ item_id: l.item_id, base_revision: 1 })),
      reason: REASON,
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    const results = (bulk.json() as { results: Array<{ ok: boolean }> }).results;
    expect(results.every((r) => r.ok)).toBe(true);

    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "staff.faq.items_imported",
      "staff.faq.item_published",
      "staff.faq.item_published",
    ]);
    expect(audit.every((a) => a.reason_text === REASON)).toBe(true);
  });
});

// ----- The organization of the path -----

describe("the organization", () => {
  it("one that does not exist, is deleted or is not a UUID is 404, read and write", async () => {
    const deleted = await seedOrganization("deleted");
    for (const org of [newId(), deleted, "not-a-uuid"]) {
      const read = await call("GET", faqUrl(org, "/items"), "observer");
      expect(read.statusCode, `${org}: ${read.body}`).toBe(404);
      expect(errorCode(read)).toBe("NOT_FOUND");
      const res = await call("POST", faqUrl(org, "/items"), "admin", {
        question: QUESTION,
        reason: REASON,
      });
      expect(res.statusCode, `${org}: ${res.body}`).toBe(404);
    }
  });

  it("a disabled one is read, and refused a write with ORGANIZATION_DISABLED", async () => {
    const org = await seedOrganization();
    const item = await createItem(org, "admin");
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

    for (const role of ["admin", "support", "observer"] as const) {
      const read = await call("GET", itemUrl(org, item.id), role);
      expect(read.statusCode, read.body).toBe(200);
    }
    for (const route of routes.filter((r) => r.write)) {
      const { url, body } = sample(route, org, item.id);
      const res = await call(route.method, url, "admin", body);
      expect(res.statusCode, `${route.method} ${route.path}: ${res.body}`).toBe(403);
      expect(errorCode(res)).toBe("ORGANIZATION_DISABLED");
    }
    expect(await countItems(org)).toBe(1);
  });
});
