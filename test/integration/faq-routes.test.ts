/**
 * Integration test — an organization's FAQ routes, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/faq/items            GET, POST
 *   /api/v1/organizations/{organization_id}/faq/items/{item_id}  GET, PATCH
 *   …/items/{item_id}/submit, /return-to-draft, /discard-change,
 *   /publish, /archive, /unarchive, /resync                      POST
 *   …/items/{item_id}/versions                                   GET
 *   …/items/import, …/items/bulk                                 POST
 *   …/categories, …/summary                                      GET
 *
 * The three routes of the requests that call a language model
 * (…/ai/suggest-answer, …/items/{item_id}/validate, …/ai/requests/{request_id})
 * are of the same table: here only the guards every route shares see them;
 * what they do is in test/integration/faq-ai-requests.test.ts.
 *
 * With the three kinds of caller made the real way: a Bevox login through its
 * test seam (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true, as `test_clerk_user`, whose membership a
 * case seeds with the role under test); a partner's person, with an access
 * token obtained by a grant (with the partner key) and its redeem (with the
 * embed service secret); and a partner key, issued at run time through the
 * partners service. No key or token is written in this file; the embed
 * secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user, partner
 * row and Redis key is removed and the environment restored.
 *
 * The synchronization of the search copy is on, as by default: publishing and
 * archiving put a request on the knowledge queue of this Redis, which nobody
 * consumes here, so a published item stays `pending` in `index`. What happens
 * to the requests is checked in test/integration/faq-index-sync.test.ts.
 *
 * Logs: the app logs at trace level into an in-memory stream (pino's stream
 * symbol on the root logger, which every child logger inherits), so a case
 * can check that no line carries a key, a key's prefix, a code or a token.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as RouteTable from "@/modules/faq/route-table.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam, seedMember, setMemberAdjustments } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const LOGIN_CLERK_USER = "test_clerk_user";
const QUESTION = "What are your opening hours?";
const ANSWER = "We open at nine.";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_MAX_ITEMS_PER_ORGANIZATION",
  "FAQ_IMPORT_MAX_ITEMS",
  // Left unset: the synchronization of the search copy runs with its defaults.
  "FAQ_INDEX_ENABLED",
  "FAQ_INDEX_RETRY_SECONDS",
  "FAQ_INDEX_MAX_ATTEMPTS",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
] as const;

const faqUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const itemUrl = (organizationId: string, itemId: string, action = "") =>
  faqUrl(organizationId, `/items/${itemId}${action ? `/${action}` : ""}`);

interface FaqVersionBody {
  id: string;
  number: number;
  state: string;
  question: string;
  answer: string | null;
  category: string | null;
  created_by: { type: string; id: string | null };
}
interface FaqItemBody {
  id: string;
  organization_id: string;
  source: string;
  status: string;
  has_pending_change: boolean;
  pending_state: string | null;
  head_version_id: string;
  revision: number;
  published: FaqVersionBody | null;
  pending: FaqVersionBody | null;
  index: {
    state: string;
    indexed_version_id: string | null;
    indexed_at: string | null;
    error: string | null;
  };
  archived_at: string | null;
}
interface PageBody {
  data: Array<{
    id: string;
    status: string;
    question: string;
    category: string | null;
    index_state: string;
  }>;
  pagination: { page: number; per_page: number; total: number; total_pages: number };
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
let svc: typeof Service;
let routes: typeof RouteTable.FAQ_ROUTES;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

const logLines: string[] = [];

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
  // Verbose, so the check that no line carries a secret sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  setEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  resetEnvCache();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  svc = await import("@/modules/partners/service.js");
  ({ FAQ_ROUTES: routes } = await import("@/modules/faq/route-table.js"));
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM embed_grants`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  setEnv();
  resetEnvCache();
  logLines.length = 0;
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

function setEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
}

/** Sends every line the app logs to `logLines` instead of stdout. */
function captureLogs(instance: FastifyInstance): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (instance.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

async function seedOrganization(name = "Example Organization"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/**
 * The test login's membership in the organization, with the role under test;
 * returns its id, the login's author id there.
 */
async function seedLogin(organizationId: string, role: string): Promise<string> {
  const member = await seedMember(pool, { organizationId, role, clerkUserId: LOGIN_CLERK_USER });
  return member.membershipId;
}

interface PartnerSetup {
  partnerId: string;
  key: string;
  prefix: string;
}

/** A partner with one key, issued now, owning the organizations. */
async function partnerOwning(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await svc.linkOrganization(partner.id, id, CLI);
  return { partnerId: partner.id, key: issued.key, prefix: issued.prefix };
}

interface PersonSetup {
  token: string;
  personId: string;
  code: string;
}

/**
 * A person of the partner in `organizationId`, with an access token obtained
 * the real way: the partner asks for a grant with its key, and the embed
 * server redeems the code with the service secret (direct delivery, no origin).
 */
async function personOf(
  p: PartnerSetup,
  organizationId: string,
  role: string,
  modules: string[],
): Promise<PersonSetup> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: `person-${role}`, name: "Test Person", role },
    modules,
    delivery: "direct",
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await call(
    "POST",
    "/api/v1/embed/grants/redeem",
    { authorization: `Bearer ${EMBED_SERVICE_SECRET}` },
    { code },
  );
  expect(redeem.statusCode, redeem.body).toBe(200);
  const body = redeem.json() as { access_token: string; person: { id: string } };
  return { token: body.access_token, personId: body.person.id, code };
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const idem = () => ({ "idempotency-key": `test-${newId()}` });

function call(
  method: "GET" | "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** A write with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<LightMyRequestResponse> {
  return call(method, url, { ...headers, ...idem() }, payload);
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

function itemOf(res: LightMyRequestResponse, status = 200): FaqItemBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as FaqItemBody;
}

async function createItem(
  organizationId: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = { question: QUESTION, answer: ANSWER },
): Promise<FaqItemBody> {
  return itemOf(await write("POST", faqUrl(organizationId, "/items"), headers, body), 201);
}

async function transition(
  organizationId: string,
  headers: Record<string, string>,
  item: FaqItemBody,
  action: string,
): Promise<LightMyRequestResponse> {
  return write("POST", itemUrl(organizationId, item.id, action), headers, {
    base_revision: item.revision,
  });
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

/** A concrete URL and a plausible body for a route of the table. */
function sample(
  route: (typeof RouteTable.FAQ_ROUTES)[number],
  organizationId: string,
): { url: string; body: unknown } {
  const url = faqUrl(
    organizationId,
    route.path
      .replace(":item_id", newId())
      .replace(":request_id", newId())
      .replace(":question_id", newId())
      .replace(":run_id", newId())
      .replace(":finding_id", newId())
      .replace(":set_id", newId()),
  );
  if (!route.write) return { url, body: undefined };
  if (route.path === "/items") return { url, body: { question: QUESTION } };
  // A round of the evaluation takes no field.
  if (route.path === "/evaluation/runs") return { url, body: {} };
  // Neither does a report of the auditor, nor setting one of its findings aside.
  if (route.path === "/audit/runs") return { url, body: {} };
  if (route.path === "/audit/findings/:finding_id/ignore") return { url, body: {} };
  // Nor applying the rewrite a finding proposes, nor taking its merge.
  if (route.path === "/audit/findings/:finding_id/apply") return { url, body: {} };
  if (route.path === "/audit/findings/:finding_id/merge") return { url, body: {} };
  // Nor applying a starter set: the set is the one of the path.
  if (route.path === "/starter-sets/:set_id/apply") return { url, body: {} };
  // A message to the auditor is its text.
  if (route.path === "/audit/messages") return { url, body: { text: QUESTION } };
  // The test questions of the evaluation; a generation takes no field.
  if (route.path === "/evaluation/questions") {
    return { url, body: { text: QUESTION, expectation: "handoff" } };
  }
  if (route.path === "/evaluation/questions/:question_id") return { url, body: { active: false } };
  if (route.path === "/evaluation/questions/generate") return { url, body: {} };
  if (route.path === "/ai/suggest-answer") return { url, body: { question: QUESTION } };
  // A validation takes no field.
  if (route.path.endsWith("/validate")) return { url, body: {} };
  if (route.method === "PATCH") return { url, body: { base_revision: 1, answer: ANSWER } };
  if (route.path === "/items/import") {
    return { url, body: { format: "csv", content: `question\n${QUESTION}\n` } };
  }
  if (route.path === "/items/bulk") {
    return { url, body: { action: "submit", items: [{ item_id: newId(), base_revision: 1 }] } };
  }
  // A resync takes no field.
  if (route.path.endsWith("/resync")) return { url, body: {} };
  return { url, body: { base_revision: 1 } };
}

// ----- A Bevox login -----

describe("a Bevox login", () => {
  it("an operator creates, edits and submits, and gets 403 on publish, archive and unarchive", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const me = login(org);

    const created = await createItem(org, me, { question: QUESTION });
    expect(created).toMatchObject({
      organization_id: org,
      source: "form",
      status: "draft",
      pending_state: "draft",
      revision: 1,
      published: null,
    });
    expect(created.pending).toMatchObject({ number: 1, state: "draft", question: QUESTION });
    // A draft was never sent to the search copy.
    expect(created.index).toEqual({
      state: "not_indexed",
      indexed_version_id: null,
      indexed_at: null,
      error: null,
    });

    const edited = itemOf(
      await write("PATCH", itemUrl(org, created.id), me, {
        base_revision: created.revision,
        answer: ANSWER,
      }),
    );
    expect(edited.revision).toBe(2);
    expect(edited.pending?.answer).toBe(ANSWER);

    const submitted = itemOf(await transition(org, me, edited, "submit"));
    expect(submitted).toMatchObject({ status: "in_review", revision: 3 });

    for (const action of ["publish", "archive", "unarchive"]) {
      const res = await transition(org, me, submitted, action);
      expect(res.statusCode, `${action}: ${res.body}`).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "admin" },
      });
    }
    // Nothing moved.
    const read = itemOf(await call("GET", itemUrl(org, created.id), me));
    expect(read).toMatchObject({ status: "in_review", revision: 3 });
  });

  for (const role of ["admin", "owner"] as const) {
    it(`an ${role} publishes`, async () => {
      const org = await seedOrganization();
      await seedLogin(org, role);
      const item = await createItem(org, login(org));
      const published = itemOf(await transition(org, login(org), item, "publish"));
      expect(published).toMatchObject({ status: "published", has_pending_change: false });
      expect(published.published).toMatchObject({ state: "published", answer: ANSWER });
      expect(published.pending).toBeNull();
      // Sent to the search copy; the answer has not come back.
      expect(published.index).toEqual({
        state: "pending",
        indexed_version_id: null,
        indexed_at: null,
        error: null,
      });
    });
  }

  it("a professional_viewer gets 403 on every route", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "professional_viewer");
    // Thirty-seven routes: fourteen reads and twenty-three writes.
    expect(routes).toHaveLength(37);
    expect(routes.filter((route) => route.write)).toHaveLength(23);
    for (const route of routes) {
      const { url, body } = sample(route, org);
      const res = await call(
        route.method,
        url,
        { ...login(org), ...(route.write ? idem() : {}) },
        body,
      );
      expect(res.statusCode, `${route.method} ${route.path}: ${res.body}`).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: route.minimum },
      });
    }
    expect(await countItems(org)).toBe(0);
  });

  it("401 without credentials", async () => {
    const org = await seedOrganization();
    const res = await call("GET", faqUrl(org, "/items"), {});
    expect(res.statusCode, res.body).toBe(401);
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without faq among its modules gets 403 on every route", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "owner", ["agenda"]);
    for (const route of routes) {
      const { url, body } = sample(route, org);
      const res = await call(
        route.method,
        url,
        { ...bearer(person.token), ...(route.write ? idem() : {}) },
        body,
      );
      expect(res.statusCode, `${route.method} ${route.path}: ${res.body}`).toBe(403);
      expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN", details: { module: "faq" } });
    }
  });

  it("an operator with faq creates and submits, and gets 403 on publish", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["faq"]);
    const item = await createItem(org, bearer(person.token));
    expect(item.pending?.created_by).toEqual({ type: "partner_person", id: person.personId });
    const submitted = itemOf(await transition(org, bearer(person.token), item, "submit"));
    const res = await transition(org, bearer(person.token), submitted, "publish");
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
  });

  it("an admin with faq publishes", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["faq"]);
    const item = await createItem(org, bearer(person.token));
    const published = itemOf(await transition(org, bearer(person.token), item, "publish"));
    expect(published.status).toBe("published");
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("does the whole cycle", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const key = bearer(p.key);

    const created = await createItem(org, key, { question: QUESTION, category: "Hours" });
    expect(created.pending?.created_by).toEqual({ type: "partner", id: p.partnerId });
    const edited = itemOf(
      await write("PATCH", itemUrl(org, created.id), key, {
        base_revision: created.revision,
        answer: ANSWER,
      }),
    );
    const submitted = itemOf(await transition(org, key, edited, "submit"));
    const returned = itemOf(await transition(org, key, submitted, "return-to-draft"));
    expect(returned.status).toBe("draft");
    const resubmitted = itemOf(await transition(org, key, returned, "submit"));
    const published = itemOf(await transition(org, key, resubmitted, "publish"));
    expect(published.status).toBe("published");

    // A change to a published item waits as a pending draft, then is discarded.
    const changed = itemOf(
      await write("PATCH", itemUrl(org, created.id), key, {
        base_revision: published.revision,
        answer: "We open at ten.",
      }),
    );
    expect(changed).toMatchObject({
      status: "published",
      has_pending_change: true,
      pending_state: "draft",
    });
    expect(changed.published?.answer).toBe(ANSWER);
    const discarded = itemOf(await transition(org, key, changed, "discard-change"));
    expect(discarded).toMatchObject({ status: "published", has_pending_change: false });

    const archived = itemOf(await transition(org, key, discarded, "archive"));
    expect(archived.status).toBe("archived");
    const unarchived = itemOf(await transition(org, key, archived, "unarchive"));
    expect(unarchived).toMatchObject({ status: "draft", pending_state: "draft" });

    const versions = await call("GET", itemUrl(org, created.id, "versions"), key);
    expect(versions.statusCode, versions.body).toBe(200);
    expect((versions.json() as { versions: unknown[] }).versions.length).toBeGreaterThan(1);
    const list = await call("GET", faqUrl(org, "/items"), key);
    expect((list.json() as PageBody).pagination.total).toBe(1);
    const categories = await call("GET", faqUrl(org, "/categories"), key);
    expect(categories.json()).toEqual({ categories: ["Hours"] });
    const summary = await call("GET", faqUrl(org, "/summary"), key);
    expect(summary.json()).toMatchObject({ draft: 1, published: 0, archived: 0 });
  });

  it("another partner's key gets 404, on a read and on a write", async () => {
    const org = await seedOrganization();
    await partnerOwning(org);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    const read = await call("GET", faqUrl(org, "/items"), bearer(other.key));
    expect(read.statusCode, read.body).toBe(404);
    expect(errorOf(read).code).toBe("NOT_FOUND");
    const res = await write("POST", faqUrl(org, "/items"), bearer(other.key), {
      question: QUESTION,
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(await countItems(org)).toBe(0);
  });
});

// ----- Idempotency -----

describe("Idempotency-Key", () => {
  it("a write without it is 400, and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const res = await call("POST", faqUrl(org, "/items"), login(org), { question: QUESTION });
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res).code).toBe("INVALID_INPUT");
    expect(await countItems(org)).toBe(0);
  });

  it("the same key repeated returns the same answer without writing twice", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const headers = { ...login(org), ...idem() };
    const first = await call("POST", faqUrl(org, "/items"), headers, { question: QUESTION });
    expect(first.statusCode, first.body).toBe(201);
    const second = await call("POST", faqUrl(org, "/items"), headers, { question: QUESTION });
    expect(second.statusCode, second.body).toBe(201);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await countItems(org)).toBe(1);
    expect((await auditOf(org)).filter((a) => a.action === "faq.item_created")).toHaveLength(1);
  });

  it("a login that lost the module is refused, and never gets a stored answer back", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "operator");
    const headers = { ...login(org), ...idem() };
    const first = await call("POST", faqUrl(org, "/items"), headers, { question: QUESTION });
    expect(first.statusCode, first.body).toBe(201);

    await setMemberAdjustments(pool, membershipId, { remove_modules: ["faq"] });
    const again = await call("POST", faqUrl(org, "/items"), headers, { question: QUESTION });
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).code).toBe("FORBIDDEN");
    expect(errorOf(again).details).toEqual({ module: "faq" });
    const read = await call("GET", faqUrl(org, "/items"), login(org));
    expect(read.statusCode, read.body).toBe(403);
    expect(errorOf(read).details).toEqual({ module: "faq" });
    expect(await countItems(org)).toBe(1);
  });
});

// ----- Refusals -----

describe("refusals", () => {
  it("a stale base_revision is 409 FAQ_VERSION_CONFLICT, with the current revision", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org, login(org));
    itemOf(await transition(org, login(org), item, "submit"));
    const res = await write("PATCH", itemUrl(org, item.id), login(org), {
      base_revision: item.revision,
      answer: "We open at ten.",
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
      details: { item_id: item.id, current_revision: 2 },
    });
  });

  it("publishing without an answer is 409 FAQ_ANSWER_REQUIRED", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await createItem(org, login(org), { question: QUESTION });
    const res = await transition(org, login(org), item, "publish");
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res).code).toBe("FAQ_ANSWER_REQUIRED");
  });

  it("a body with an unknown key is 400, and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const res = await write("POST", faqUrl(org, "/items"), login(org), {
      question: QUESTION,
      status: "published",
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res).code).toBe("INVALID_INPUT");
    const item = await createItem(org, login(org));
    const transitionRes = await write("POST", itemUrl(org, item.id, "submit"), login(org), {
      base_revision: item.revision,
      reason: "not here",
    });
    expect(transitionRes.statusCode, transitionRes.body).toBe(400);
    expect(await countItems(org)).toBe(1);
  });

  it("an item of another organization is 404", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    const p = await partnerOwning(orgB);
    const theirs = await createItem(orgB, bearer(p.key));
    await seedLogin(orgA, "owner");
    const read = await call("GET", itemUrl(orgA, theirs.id), login(orgA));
    expect(read.statusCode, read.body).toBe(404);
    const versions = await call("GET", itemUrl(orgA, theirs.id, "versions"), login(orgA));
    expect(versions.statusCode, versions.body).toBe(404);
    const res = await transition(orgA, login(orgA), theirs, "submit");
    expect(res.statusCode, res.body).toBe(404);
    expect(errorOf(res).code).toBe("NOT_FOUND");
  });

  it("a disabled organization is refused with 403 ORGANIZATION_DISABLED, read and write", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const p = await partnerOwning(org);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const headers of [login(org), bearer(p.key)]) {
      const read = await call("GET", faqUrl(org, "/items"), headers);
      expect(read.statusCode, read.body).toBe(403);
      expect(errorOf(read).code).toBe("ORGANIZATION_DISABLED");
      const res = await write("POST", faqUrl(org, "/items"), headers, { question: QUESTION });
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
    expect(await countItems(org)).toBe(0);
  });
});

// ----- Reads -----

describe("reads", () => {
  it("the list with filters and paging", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const me = login(org);
    const hours = await createItem(org, me, {
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
    });
    await createItem(org, me, { question: "Do you take cards?", category: "Payment" });
    await createItem(org, me, { question: "Is there parking?" });
    itemOf(await transition(org, me, hours, "submit"));

    const all = (await call("GET", faqUrl(org, "/items"), me)).json() as PageBody;
    expect(all.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
    // Nothing was published: nothing was sent to the search copy.
    expect(all.data.map((i) => i.index_state)).toEqual([
      "not_indexed",
      "not_indexed",
      "not_indexed",
    ]);

    const inReview = (
      await call("GET", faqUrl(org, "/items?status=in_review"), me)
    ).json() as PageBody;
    expect(inReview.data.map((i) => i.id)).toEqual([hours.id]);

    const payment = (
      await call("GET", faqUrl(org, "/items?category=Payment"), me)
    ).json() as PageBody;
    expect(payment.data.map((i) => i.question)).toEqual(["Do you take cards?"]);

    const search = (await call("GET", faqUrl(org, "/items?q=nine"), me)).json() as PageBody;
    expect(search.data.map((i) => i.id)).toEqual([hours.id]);

    const page2 = (
      await call("GET", faqUrl(org, "/items?per_page=1&page=2"), me)
    ).json() as PageBody;
    expect(page2.data).toHaveLength(1);
    expect(page2.pagination).toEqual({ page: 2, per_page: 1, total: 3, total_pages: 3 });

    const bad = await call("GET", faqUrl(org, "/items?status=gone"), me);
    expect(bad.statusCode, bad.body).toBe(400);
  });

  it("versions, categories and summary", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const me = login(org);
    const item = await createItem(org, me, {
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
    });
    const published = itemOf(await transition(org, me, item, "publish"));
    itemOf(
      await write("PATCH", itemUrl(org, item.id), me, {
        base_revision: published.revision,
        answer: "We open at ten.",
      }),
    );
    await createItem(org, me, { question: "Do you take cards?", category: "Payment" });

    const versions = await call("GET", itemUrl(org, item.id, "versions"), me);
    expect(versions.statusCode, versions.body).toBe(200);
    const list = (versions.json() as { versions: FaqVersionBody[] }).versions;
    expect(list.map((v) => [v.number, v.state])).toEqual([
      [2, "draft"],
      [1, "published"],
    ]);

    const categories = await call("GET", faqUrl(org, "/categories"), me);
    expect(categories.json()).toEqual({ categories: ["Hours", "Payment"] });

    const summary = await call("GET", faqUrl(org, "/summary"), me);
    expect(summary.json()).toEqual({
      draft: 1,
      in_review: 0,
      published: 1,
      archived: 0,
      with_pending_change: 1,
      pending_in_review: 0,
      // The published item was sent to the search copy; nobody answers here.
      index_pending: 1,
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

    const rows = (await call("GET", faqUrl(org, "/items?status=published"), me)).json() as PageBody;
    expect(rows.data.map((i) => [i.id, i.index_state])).toEqual([[item.id, "pending"]]);
  });
});

// ----- Import and bulk -----

describe("import and bulk", () => {
  it("imports a CSV text: created, duplicate and rejected lines", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const content = [
      "question,answer,category",
      `${QUESTION},${ANSWER},Hours`,
      `${QUESTION.toUpperCase()},Again,Hours`,
      `,No question,Hours`,
      "Do you take cards?,Yes,Payment",
    ].join("\n");
    const res = await write("POST", faqUrl(org, "/items/import"), login(org), {
      format: "csv",
      content,
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      created: number;
      skipped: number;
      rejected: number;
      lines: Array<{ line: number; outcome: string; item_id: string | null }>;
    };
    expect([body.created, body.skipped, body.rejected]).toEqual([2, 1, 1]);
    expect(body.lines.map((l) => l.outcome)).toEqual([
      "created",
      "skipped_duplicate",
      "rejected",
      "created",
    ]);
    expect(await countItems(org)).toBe(2);
    const audit = await auditOf(org);
    expect(audit.filter((a) => a.action === "faq.items_imported")).toHaveLength(1);
  });

  it("imports a JSON list, each entry judged alone", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const res = await write("POST", faqUrl(org, "/items/import"), login(org), {
      format: "json",
      items: [{ question: QUESTION, answer: ANSWER }, { question: "" }, { nope: true }],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ created: 1, skipped: 0, rejected: 2 });
  });

  it("accepts an import body over 1 MiB and under 4 MiB", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const items = Array.from({ length: 350 }, (_, i) => ({
      question: `Example question number ${i}?`,
      answer: "a".repeat(3500),
    }));
    const body = { format: "json", items };
    const size = Buffer.byteLength(JSON.stringify(body));
    expect(size).toBeGreaterThan(1_048_576);
    expect(size).toBeLessThan(4_194_304);
    const res = await write("POST", faqUrl(org, "/items/import"), login(org), body);
    expect(res.statusCode, res.body.slice(0, 500)).toBe(200);
    expect(res.json()).toMatchObject({ created: 350, rejected: 0 });
  });

  it("refuses an import body over 4 MiB with 413 and creates nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const body = { format: "csv", content: `question\n${"a".repeat(4_300_000)}` };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(4_194_304);
    const res = await write("POST", faqUrl(org, "/items/import"), login(org), body);
    expect(res.statusCode, res.body.slice(0, 500)).toBe(413);
    expect(errorOf(res).code).toBe("INVALID_INPUT");
    const list = await app.inject({
      method: "GET",
      url: faqUrl(org, "/items"),
      headers: login(org),
    });
    expect(list.json().pagination.total).toBe(0);
  });

  it("a create over the default 1 MiB limit is 413, not an internal error", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const body = { question: QUESTION, answer: "a".repeat(1_100_000) };
    const res = await write("POST", faqUrl(org, "/items"), login(org), body);
    expect(res.statusCode, res.body.slice(0, 500)).toBe(413);
    expect(errorOf(res).code).toBe("INVALID_INPUT");
  });

  it("bulk: an operator submits several items, and is refused a bulk publish", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const a = await createItem(org, login(org), { question: QUESTION, answer: ANSWER });
    const b = await createItem(org, login(org), { question: "Do you take cards?", answer: "Yes" });
    const res = await write("POST", faqUrl(org, "/items/bulk"), login(org), {
      action: "submit",
      items: [
        { item_id: a.id, base_revision: a.revision },
        { item_id: b.id, base_revision: b.revision + 5 },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      results: [
        { item_id: a.id, ok: true, error_code: null, revision: 2, evaluation: null },
        {
          item_id: b.id,
          ok: false,
          error_code: "FAQ_VERSION_CONFLICT",
          revision: null,
          evaluation: null,
        },
      ],
    });
    const publish = await write("POST", faqUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items: [{ item_id: b.id, base_revision: b.revision }],
    });
    expect(publish.statusCode, publish.body).toBe(403);
    expect(errorOf(publish)).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "admin" },
    });
  });

  it("bulk: an admin publishes several items", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const a = await createItem(org, login(org), { question: QUESTION, answer: ANSWER });
    const b = await createItem(org, login(org), { question: "Do you take cards?", answer: "Yes" });
    const res = await write("POST", faqUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items: [
        { item_id: a.id, base_revision: a.revision },
        { item_id: b.id, base_revision: b.revision },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const results = (res.json() as { results: Array<{ ok: boolean }> }).results;
    expect(results.every((r) => r.ok)).toBe(true);
  });
});

// ----- The audit trail -----

describe("the audit trail", () => {
  it("shows each kind of author", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "operator");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["faq"]);

    await createItem(org, login(org), { question: QUESTION });
    await createItem(org, bearer(p.key), { question: "Do you take cards?" });
    await createItem(org, bearer(person.token), { question: "Is there parking?" });

    const audit = (await auditOf(org)).filter((a) => a.action === "faq.item_created");
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({ actor_type: "user", actor_id: userId, reason_text: null });
    expect(audit[1]).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
    expect(audit[1]!.after_json).toMatchObject({ credential_prefix: p.prefix });
    expect(audit[2]).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
    expect(audit[2]!.after_json).toMatchObject({ partner_person_id: person.personId });
    // Never a key or a token: only the key's prefix.
    const stored = JSON.stringify(audit);
    expect(stored).not.toContain(p.key);
    expect(stored).not.toContain(person.token);
  });
});

// ----- Logs -----

describe("no key or token in a log line", () => {
  it("logs no key, no key prefix, no code and no token, whatever the outcome", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["faq"]);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));

    const item = await createItem(org, bearer(p.key));
    await transition(org, bearer(person.token), item, "submit");
    // Refusals too: a role below the minimum, a stale revision, another partner's key.
    await transition(org, bearer(person.token), item, "publish");
    await transition(org, bearer(p.key), item, "archive");
    await call("GET", faqUrl(org, "/items"), bearer(other.key));
    await call("POST", faqUrl(org, "/items"), bearer(p.key), { question: QUESTION });

    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of [p.key, p.prefix, other.key, other.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }
  });
});
