/**
 * Integration test — the synchronization of the search copy the harness keeps
 * of the published FAQ items (harness contract 1.3.0), against a real
 * Postgres and a real Redis:
 *
 *   publish, archive, unarchive            → a request on the knowledge queue
 *   the harness's result                   → the item's `index` state
 *   the sweep                              → a resend, then `timeout`
 *   POST …/faq/items/{item_id}/resync      (organization and staff)
 *   POST …/staff/…/faq/resync-all          (staff only)
 *   the reconcile's `done` result          → the items are sent once more
 *
 * There is no harness here. The test stands in its place: it reads the
 * requests queue itself (`takeRequests`), and hands the results to
 * `applyIndexResult` as the worker process would. The sweep runs through
 * `runFaqSweep` with a clock the test moves forward. One case runs the
 * results queue for real, with the worker's own handler.
 *
 * Callers: a Bevox login through its test seam (`x-test-clerk-organization`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true, as `test_clerk_user`,
 * whose `users` row a case inserts with the role under test), and staff
 * accounts that log in through the staff session route. No key or token is
 * written in this file.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organization; afterwards every FAQ row, audit event, user and Redis
 * key is removed and the environment restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries the question or the answer of an item.
 * `MARKER` stands for that content: it is in every question and every answer.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-index-sync.test.ts
 */
import { createHash, randomBytes } from "node:crypto";

import { Queue, Worker, type Job } from "bullmq";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import type * as IndexSync from "@/modules/faq/index-sync.js";
import type * as IndexWorker from "@/modules/faq/index-worker.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const LOGIN_CLERK_USER = "test_clerk_user";
const STAFF_PASSWORD = "correct horse battery staple";
const REASON = "Example reason";

/** In every question and every answer: what must never reach a log line or an audit event. */
const MARKER = "MARKER-faq-content-5d2e";
const QUESTION = `What are your opening hours? ${MARKER}`;
const ANSWER = `We open at nine. ${MARKER}`;
const NEW_ANSWER = `We open at ten. ${MARKER}`;

const REQUESTS_QUEUE = "bevox.knowledge.requests";
const RESULTS_QUEUE = "bevox.knowledge.results";

/** Left unset between cases: the synchronization runs with its defaults. */
const ENV_KEYS = [
  "FAQ_INDEX_ENABLED",
  "FAQ_INDEX_RETRY_SECONDS",
  "FAQ_INDEX_MAX_ATTEMPTS",
  "FAQ_UNANSWERED_TEXT_HOURS",
  "FAQ_MAX_ITEMS_PER_ORGANIZATION",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;

interface FaqVersionBody {
  id: string;
  number: number;
  state: string;
  question: string;
  answer: string | null;
}
interface FaqIndexBody {
  state: string;
  indexed_version_id: string | null;
  indexed_at: string | null;
  error: string | null;
}
interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  updated_at: string;
  published: FaqVersionBody | null;
  pending: FaqVersionBody | null;
  index: FaqIndexBody;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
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
interface IndexRow {
  index_state: string;
  index_request_id: string | null;
  index_requested_at: Date | null;
  index_attempts: number;
  index_error: string | null;
  indexed_version_id: string | null;
  indexed_at: Date | null;
  revision: number;
  updated_at: Date;
}
interface QueuedRequest {
  name: string;
  jobId: string | undefined;
  opts: Record<string, unknown>;
  data: KnowledgeRequest;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let redisUrl: string;
let pool: pg.Pool;
let app: FastifyInstance;
let sync: typeof IndexSync;
let worker: typeof IndexWorker;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;
/** The test's own handle on the requests queue: it reads what the backend put there. */
let requests: Queue;
let requestsConnection: Redis;
let checkRequest: (value: unknown) => KnowledgeRequest;

const tokens: Record<StaffRole, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<StaffRole, string> = { admin: "", support: "", observer: "" };
const logLines: string[] = [];
/** The clock of the last sweep of the case: the next one runs one retry interval later. */
let clock = 0;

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
  redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  // Verbose, so the check that no line carries content sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";
  for (const key of ENV_KEYS) delete process.env[key];

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  resetEnvCache();
  const { __resetLoggerForTests, logger } = await import("@/shared/logger.js");
  __resetLoggerForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  // The routes log through the app's logger; the modules behind them through
  // the root logger. Both are captured.
  captureLogs(app.log);
  captureLogs(logger());

  sync = await import("@/modules/faq/index-sync.js");
  worker = await import("@/modules/faq/index-worker.js");
  const { knowledgeRequestSchema } = await import("@/integration/knowledge-messages.schema.js");
  checkRequest = (value) => knowledgeRequestSchema.parse(value);
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  requestsConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  requests = new Queue(REQUESTS_QUEUE, { connection: requestsConnection });

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const hash = await hashStaffPassword(STAFF_PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    staffIds[role] = newId();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [staffIds[role], email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: STAFF_PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    tokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

beforeEach(() => {
  clock = 0;
});

afterEach(async () => {
  await pool.query(`DELETE FROM faq_unanswered`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM users`);
  // Also empties the knowledge queues.
  await flushRedis();
  for (const key of ENV_KEYS) delete process.env[key];
  resetEnvCache();
  sync.__resetIndexEnqueueForTests();
  logLines.length = 0;
});

afterAll(async () => {
  await app?.close();
  await requests?.close();
  requestsConnection?.disconnect();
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

/** Sends every line the logger writes to `logLines` instead of stdout. */
function captureLogs(log: unknown): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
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

/** The `users` row of the test login, with the role under test; returns its id. */
async function seedLogin(organizationId: string, role: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO users (id, organization_id, name, role, status, clerk_user_id)
     VALUES ($1,$2,'Test User',$3,'active',$4)`,
    [id, organizationId, role, LOGIN_CLERK_USER],
  );
  return id;
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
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

/** An organization write, as the login, with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  organizationId: string,
  path: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return call(
    method,
    orgUrl(organizationId, path),
    { ...login(organizationId), ...idem() },
    payload,
  );
}

function staffCall(
  role: StaffRole | null,
  method: "GET" | "POST",
  url: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return call(method, url, role ? { authorization: `Bearer ${tokens[role]}` } : {}, payload);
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
  body: Record<string, unknown> = { question: QUESTION, answer: ANSWER },
): Promise<FaqItemBody> {
  return itemOf(await write("POST", organizationId, "/items", body), 201);
}

async function transition(
  organizationId: string,
  item: FaqItemBody,
  action: string,
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", organizationId, `/items/${item.id}/${action}`, {
      base_revision: item.revision,
    }),
  );
}

/** Creates an item and publishes it; returns the published item. */
async function publishNew(
  organizationId: string,
  body: Record<string, unknown> = { question: QUESTION, answer: ANSWER },
): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId, body), "publish");
}

/** Creates an item and publishes it as the staff, in an organization the login is not of. */
async function staffPublishNew(organizationId: string): Promise<FaqItemBody> {
  const created = itemOf(
    await staffCall("admin", "POST", staffUrl(organizationId, "/items"), {
      question: QUESTION,
      answer: ANSWER,
      reason: REASON,
    }),
    201,
  );
  return itemOf(
    await staffCall("admin", "POST", staffUrl(organizationId, `/items/${created.id}/publish`), {
      base_revision: created.revision,
      reason: REASON,
    }),
  );
}

async function readItem(organizationId: string, itemId: string): Promise<FaqItemBody> {
  return itemOf(
    await call("GET", orgUrl(organizationId, `/items/${itemId}`), login(organizationId)),
  );
}

/**
 * What the harness would find on the requests queue, oldest first, each one
 * checked against the contract. The jobs are taken off the queue.
 */
async function takeRequests(): Promise<QueuedRequest[]> {
  const jobs = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedRequest[] = [];
  for (const job of jobs) {
    taken.push({
      name: job.name,
      jobId: job.id,
      opts: job.opts as Record<string, unknown>,
      data: checkRequest(job.data),
    });
    await job.remove();
  }
  return taken;
}

/** The one request on the queue. */
async function takeRequest(): Promise<QueuedRequest> {
  const taken = await takeRequests();
  expect(taken.map((r) => r.name)).toHaveLength(1);
  return taken[0]!;
}

async function indexRow(itemId: string): Promise<IndexRow> {
  const res = await pool.query<IndexRow>(
    `SELECT index_state, index_request_id, index_requested_at, index_attempts, index_error,
            indexed_version_id, indexed_at, revision, updated_at
       FROM faq_items WHERE id = $1`,
    [itemId],
  );
  return res.rows[0]!;
}

async function auditOf(organizationId: string, action?: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type::text AS actor_type, actor_id,
            reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type IN ('faq_item', 'faq_index')
      ORDER BY created_at, id`,
    [organizationId],
  );
  return action === undefined ? res.rows : res.rows.filter((row) => row.action === action);
}

/** The result the harness sends for a request it finished. */
function doneResult(request: KnowledgeRequest, over: Record<string, unknown> = {}): unknown {
  let result: Record<string, unknown>;
  if (request.kind === "index.upsert") {
    result = {
      item_id: request.payload.item_id,
      version_id: request.payload.version_id,
      chunks: 1,
      reembedded: true,
      applied: true,
    };
  } else if (request.kind === "index.delete") {
    result = { item_id: request.payload.item_id, deleted: true, applied: true };
  } else {
    result = { deleted: 0 };
  }
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result: { ...result, ...over },
  };
}

function failedResult(request: KnowledgeRequest, code: string): unknown {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "failed",
    error: { code, message: "The request could not be carried out." },
  };
}

/**
 * One sweep, a little more than one retry interval (120 s) after the last
 * one, or after now when no sweep ran yet in the case.
 */
function sweep(): Promise<IndexSync.FaqSweepResult> {
  clock = Math.max(clock, Date.now()) + 121_000;
  return sync.runFaqSweep(new Date(clock));
}

/** A customer, a conversation and an execution of the organization: what a waiting-line row needs. */
async function seedExecution(organizationId: string): Promise<string> {
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Example Customer')`,
    [customerId, organizationId],
  );
  const conversationId = newId();
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,'open','ai')`,
    [conversationId, organizationId, customerId],
  );
  const executionId = newId();
  const tokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms)
     VALUES ($1,$2,$3,'autonomous_supervised','done',$4,'http://harness.invalid',120000)`,
    [executionId, organizationId, conversationId, tokenHash],
  );
  return executionId;
}

/** A row of the waiting line, created `hoursAgo` hours ago; returns its id. */
async function seedUnanswered(
  organizationId: string,
  executionId: string,
  hoursAgo: number,
  text: string,
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO faq_unanswered
       (id, organization_id, execution_id, mode, query_text, best_score, status, created_at)
     VALUES ($1,$2,$3,'tool',$4,0.3,'waiting', now() - make_interval(hours => $5))`,
    [id, organizationId, executionId, text, hoursAgo],
  );
  return id;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const NOT_INDEXED: FaqIndexBody = {
  state: "not_indexed",
  indexed_version_id: null,
  indexed_at: null,
  error: null,
};
const PENDING: FaqIndexBody = { ...NOT_INDEXED, state: "pending" };

// ----- Publishing -----

describe("publishing", () => {
  it("puts one index.upsert on the queue, with the published version's text, and leaves the item pending", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const created = await createItem(org, {
      question: QUESTION,
      answer: ANSWER,
      category: "Hours",
      keywords: ["hours", "open"],
      sensitive: true,
    });
    expect(created.index).toEqual(NOT_INDEXED);
    // A creation sends nothing.
    expect(await takeRequests()).toEqual([]);

    const published = await transition(org, created, "publish");

    const request = await takeRequest();
    expect(request.name).toBe("index.upsert");
    expect(request.data).toEqual({
      request_id: request.data.request_id,
      organization_id: org,
      kind: "index.upsert",
      payload: {
        item_id: created.id,
        version_id: published.published!.id,
        // The item's revision after the publication's own step.
        revision: published.revision,
        question: QUESTION,
        answer: ANSWER,
        keywords: ["hours", "open"],
        category: "Hours",
        sensitive: true,
      },
    });
    expect(published.revision).toBe(2);
    // The job is the request: its kind as the name, its id as the job's, the contract's options.
    expect(request.jobId).toBe(request.data.request_id);
    expect(request.opts).toMatchObject({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 86400 },
    });

    // The API shows the item waiting for the copy.
    expect(published.index).toEqual(PENDING);
    expect((await readItem(org, created.id)).index).toEqual(PENDING);
    const list = await call("GET", orgUrl(org, "/items"), login(org));
    expect(
      (list.json() as { data: Array<{ id: string; index_state: string }> }).data.map((row) => [
        row.id,
        row.index_state,
      ]),
    ).toEqual([[created.id, "pending"]]);
    const row = await indexRow(created.id);
    expect(row).toMatchObject({
      index_state: "pending",
      index_request_id: request.data.request_id,
      index_attempts: 1,
      index_error: null,
      indexed_version_id: null,
    });
    expect(row.index_requested_at).not.toBeNull();
  });

  it("a save, a submission and a return to draft send nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const created = await createItem(org, { question: QUESTION });
    const saved = itemOf(
      await write("PATCH", org, `/items/${created.id}`, {
        base_revision: created.revision,
        answer: ANSWER,
      }),
    );
    const submitted = await transition(org, saved, "submit");
    const returned = await transition(org, submitted, "return-to-draft");

    expect(await takeRequests()).toEqual([]);
    expect(returned.index).toEqual(NOT_INDEXED);

    // Neither does a change to a published item, until it is published.
    const published = await transition(org, returned, "publish");
    await takeRequest();
    const changed = itemOf(
      await write("PATCH", org, `/items/${created.id}`, {
        base_revision: published.revision,
        answer: NEW_ANSWER,
      }),
    );
    const discarded = await transition(org, changed, "discard-change");
    expect(await takeRequests()).toEqual([]);
    expect(discarded.index).toEqual(PENDING);
  });

  it("a bulk publication sends one request per item", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const a = await createItem(org);
    const b = await createItem(org, { question: `Do you take cards? ${MARKER}`, answer: "Yes." });
    const res = await write("POST", org, "/items/bulk", {
      action: "publish",
      items: [
        { item_id: a.id, base_revision: a.revision },
        { item_id: b.id, base_revision: b.revision },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);

    const taken = await takeRequests();
    expect(taken.map((r) => r.name)).toEqual(["index.upsert", "index.upsert"]);
    expect(taken.map((r) => (r.data.payload as { item_id: string }).item_id)).toEqual([a.id, b.id]);
    expect((await readItem(org, a.id)).index.state).toBe("pending");
    expect((await readItem(org, b.id)).index.state).toBe("pending");
  });
});

// ----- The harness's answer -----

describe("the result of the harness", () => {
  it("done: the item is indexed with the version, the system is recorded, the revision does not move", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();
    const before = await indexRow(published.id);

    expect(await sync.applyIndexResult(doneResult(request.data))).toBe("applied");

    const item = await readItem(org, published.id);
    expect(item.index).toMatchObject({
      state: "indexed",
      indexed_version_id: published.published!.id,
      error: null,
    });
    expect(item.index.indexed_at).not.toBeNull();
    // Index bookkeeping is not a write to the item.
    expect(item.revision).toBe(published.revision);
    expect(item.updated_at).toBe(published.updated_at);
    const after = await indexRow(published.id);
    expect(after.revision).toBe(before.revision);
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after.index_request_id).toBeNull();

    const audit = await auditOf(org, "faq.item_indexed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "faq_item",
      entity_id: published.id,
      actor_type: "system",
      actor_id: null,
      reason_text: null,
      before_json: { index_state: "pending", indexed_version_id: null },
      after_json: {
        index_state: "indexed",
        indexed_version_id: published.published!.id,
        request_id: request.data.request_id,
        revision: published.revision,
      },
    });

    // The revision the caller read before the result is still the item's.
    const saved = itemOf(
      await write("PATCH", org, `/items/${published.id}`, {
        base_revision: published.revision,
        answer: NEW_ANSWER,
      }),
    );
    expect(saved.revision).toBe(published.revision + 1);
  });

  it("the same result twice changes nothing the second time", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();

    expect(await sync.applyIndexResult(doneResult(request.data))).toBe("applied");
    const after = await indexRow(published.id);
    expect(await sync.applyIndexResult(doneResult(request.data))).toBe("stale");

    expect(await indexRow(published.id)).toEqual(after);
    expect(await auditOf(org, "faq.item_indexed")).toHaveLength(1);
  });

  it("publishing a change sends another request, and the first one's result is stale afterwards", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const first = await publishNew(org);
    const firstRequest = await takeRequest();

    const changed = itemOf(
      await write("PATCH", org, `/items/${first.id}`, {
        base_revision: first.revision,
        answer: NEW_ANSWER,
      }),
    );
    const second = await transition(org, changed, "publish");
    const secondRequest = await takeRequest();

    expect(secondRequest.data.request_id).not.toBe(firstRequest.data.request_id);
    expect(secondRequest.data).toMatchObject({
      kind: "index.upsert",
      payload: {
        item_id: first.id,
        version_id: second.published!.id,
        revision: second.revision,
        answer: NEW_ANSWER,
      },
    });
    expect(second.published!.id).not.toBe(first.published!.id);
    expect(second.revision).toBeGreaterThan(first.revision);

    // The first request's result arrives late: it is not the current truth.
    const before = await indexRow(first.id);
    expect(await sync.applyIndexResult(doneResult(firstRequest.data))).toBe("stale");
    expect(await indexRow(first.id)).toEqual(before);
    expect((await readItem(org, first.id)).index).toEqual(PENDING);
    expect(await auditOf(org, "faq.item_indexed")).toEqual([]);

    expect(await sync.applyIndexResult(doneResult(secondRequest.data))).toBe("applied");
    expect((await readItem(org, first.id)).index).toMatchObject({
      state: "indexed",
      indexed_version_id: second.published!.id,
    });
  });

  it("failed: the item is failed with the code, and a resync recovers it", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();

    expect(await sync.applyIndexResult(failedResult(request.data, "embedding_failed"))).toBe(
      "applied",
    );

    expect((await readItem(org, published.id)).index).toEqual({
      state: "failed",
      indexed_version_id: null,
      indexed_at: null,
      error: "embedding_failed",
    });
    const failure = await auditOf(org, "faq.item_index_failed");
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({
      entity_type: "faq_item",
      entity_id: published.id,
      actor_type: "system",
      after_json: {
        index_state: "failed",
        error: "embedding_failed",
        request_id: request.data.request_id,
        kind: "index.upsert",
      },
    });

    // A resync: a new request for the same version, the item pending again.
    const userId = (await pool.query<{ id: string }>(`SELECT id FROM users`)).rows[0]!.id;
    const resynced = itemOf(await write("POST", org, `/items/${published.id}/resync`));
    expect(resynced.index).toEqual(PENDING);
    expect(resynced.revision).toBe(published.revision);
    expect(resynced.updated_at).toBe(published.updated_at);
    const again = await takeRequest();
    expect(again.data.request_id).not.toBe(request.data.request_id);
    expect(again.data).toMatchObject({
      kind: "index.upsert",
      payload: {
        item_id: published.id,
        version_id: published.published!.id,
        revision: published.revision,
        question: QUESTION,
        answer: ANSWER,
      },
    });
    expect(await indexRow(published.id)).toMatchObject({
      index_state: "pending",
      index_request_id: again.data.request_id,
      index_attempts: 1,
      index_error: null,
    });
    const asked = await auditOf(org, "faq.item_resync_requested");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      entity_type: "faq_item",
      entity_id: published.id,
      actor_type: "user",
      actor_id: userId,
      before_json: { index_state: "failed", index_error: "embedding_failed" },
      after_json: {
        index_state: "pending",
        request_id: again.data.request_id,
        kind: "index.upsert",
      },
    });

    // The failed request's result, repeated, is stale now.
    expect(await sync.applyIndexResult(failedResult(request.data, "embedding_failed"))).toBe(
      "stale",
    );
    expect(await sync.applyIndexResult(doneResult(again.data))).toBe("applied");
    expect((await readItem(org, published.id)).index).toMatchObject({
      state: "indexed",
      indexed_version_id: published.published!.id,
      error: null,
    });
  });

  it("done with applied: false: the item is failed, superseded", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();

    expect(await sync.applyIndexResult(doneResult(request.data, { applied: false }))).toBe(
      "applied",
    );

    expect((await readItem(org, published.id)).index).toMatchObject({
      state: "failed",
      error: "superseded",
    });
    expect((await auditOf(org, "faq.item_index_failed"))[0]!.after_json).toMatchObject({
      error: "superseded",
    });
  });

  it("a result outside the contract is dropped, and one of another organization is stale", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization("Example Organization B");
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();
    const before = await indexRow(published.id);

    const done = doneResult(request.data) as Record<string, unknown>;
    expect(await sync.applyIndexResult({ ...done, question: QUESTION })).toBe("invalid");
    expect(await sync.applyIndexResult({ ...done, status: "finished" })).toBe("invalid");
    expect(await sync.applyIndexResult(`not a result ${MARKER}`)).toBe("invalid");
    expect(await sync.applyIndexResult({ ...done, organization_id: other })).toBe("stale");
    expect(await sync.applyIndexResult({ ...done, request_id: newId() })).toBe("stale");

    expect(await indexRow(published.id)).toEqual(before);
    expect(await auditOf(org)).toHaveLength(2);
    // The harness may add keys to `result`: the result still counts.
    expect(
      await sync.applyIndexResult(doneResult(request.data, { tokens: 12, extra: { more: true } })),
    ).toBe("applied");
    expect((await readItem(org, published.id)).index.state).toBe("indexed");
  });

  it("the results queue: the worker's handler applies what the harness puts there", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();

    const producerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const producer = new Queue(RESULTS_QUEUE, { connection: producerConnection });
    const consumerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    // As src/queue/index.ts wires it.
    const consumer = new Worker(
      RESULTS_QUEUE,
      async (job: Job) => worker.handleKnowledgeResult(job),
      { connection: consumerConnection, concurrency: 1 },
    );
    try {
      // A result that fits no contract completes its job: trying again would change nothing.
      const invalid = await producer.add("index.upsert", { note: `not a result ${MARKER}` });
      const stale = await producer.add("index.upsert", {
        ...(doneResult(request.data) as Record<string, unknown>),
        request_id: newId(),
      });
      await producer.add("index.upsert", doneResult(request.data));

      await waitFor(
        async () => (await indexRow(published.id)).index_state === "indexed",
        "the result to be applied",
      );
      expect(await invalid.getState()).toBe("completed");
      expect(await stale.getState()).toBe("completed");
      expect((await readItem(org, published.id)).index).toMatchObject({
        state: "indexed",
        indexed_version_id: published.published!.id,
      });
    } finally {
      await consumer.close();
      await producer.close();
      producerConnection.disconnect();
      consumerConnection.disconnect();
    }
  });
});

// ----- Archiving -----

describe("archiving", () => {
  it("sends index.delete, and its result leaves the item not indexed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    expect(await sync.applyIndexResult(doneResult((await takeRequest()).data))).toBe("applied");

    const archived = await transition(org, published, "archive");

    const request = await takeRequest();
    expect(request.name).toBe("index.delete");
    expect(request.data).toEqual({
      request_id: request.data.request_id,
      organization_id: org,
      kind: "index.delete",
      payload: { item_id: published.id, revision: archived.revision },
    });
    expect(archived.revision).toBe(published.revision + 1);
    expect(request.opts).toMatchObject({ attempts: 3 });
    // Until the result says it is gone, the copy is on record as holding the version.
    expect(archived.index).toMatchObject({
      state: "pending",
      indexed_version_id: published.published!.id,
    });

    expect(await sync.applyIndexResult(doneResult(request.data))).toBe("applied");

    const item = await readItem(org, published.id);
    expect(item.status).toBe("archived");
    expect(item.index).toEqual(NOT_INDEXED);
    expect(item.revision).toBe(archived.revision);
    const audit = await auditOf(org, "faq.item_unindexed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "faq_item",
      entity_id: published.id,
      actor_type: "system",
      before_json: { index_state: "pending", indexed_version_id: published.published!.id },
      after_json: { index_state: "not_indexed", indexed_version_id: null },
    });

    // Unarchived, it is a draft the copy holds nothing of: nothing to send.
    const unarchived = await transition(org, item, "unarchive");
    expect(await takeRequests()).toEqual([]);
    expect(unarchived.index).toEqual(NOT_INDEXED);
  });

  it("an item that was never published sends nothing when it is archived", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const draft = await createItem(org);
    const archived = await transition(org, draft, "archive");
    const discardedDraft = await createItem(org, { question: `Is there parking? ${MARKER}` });
    const discarded = await transition(org, discardedDraft, "discard-change");

    expect(await takeRequests()).toEqual([]);
    expect(archived.index).toEqual(NOT_INDEXED);
    expect(discarded.status).toBe("archived");
    expect(discarded.index).toEqual(NOT_INDEXED);
  });

  it("an unarchived item whose delete had failed asks for the delete again", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    expect(await sync.applyIndexResult(doneResult((await takeRequest()).data))).toBe("applied");
    const archived = await transition(org, published, "archive");
    const remove = await takeRequest();
    expect(await sync.applyIndexResult(failedResult(remove.data, "store_failed"))).toBe("applied");
    expect((await readItem(org, published.id)).index).toMatchObject({
      state: "failed",
      error: "store_failed",
      indexed_version_id: published.published!.id,
    });

    const unarchived = await transition(org, archived, "unarchive");

    const again = await takeRequest();
    expect(again.data).toMatchObject({
      kind: "index.delete",
      payload: { item_id: published.id, revision: unarchived.revision },
    });
    expect(unarchived.status).toBe("draft");
    expect(unarchived.index.state).toBe("pending");
  });
});

// ----- The sweep -----

describe("the sweep", () => {
  it("sends again what got no result, and at the limit of attempts fails with timeout", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const first = await takeRequest();

    // Not old enough yet: one minute after the request.
    expect(await sync.runFaqSweep(new Date(Date.now() + 60_000))).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    expect(await takeRequests()).toEqual([]);

    // More than the retry interval (120 s) after it: sent again.
    expect(await sweep()).toEqual({
      resent: 1,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    const second = await takeRequest();
    expect(second.data.request_id).not.toBe(first.data.request_id);
    expect(second.data).toMatchObject({
      kind: "index.upsert",
      payload: {
        item_id: published.id,
        version_id: published.published!.id,
        revision: published.revision,
        question: QUESTION,
        answer: ANSWER,
      },
    });
    expect(second.jobId).toBe(second.data.request_id);
    let row = await indexRow(published.id);
    expect(row).toMatchObject({
      index_state: "pending",
      index_request_id: second.data.request_id,
      index_attempts: 2,
    });
    expect(row.index_requested_at!.getTime()).toBe(clock);
    // The result of the request it replaced does not count any more.
    expect(await sync.applyIndexResult(doneResult(first.data))).toBe("stale");

    // Sent five times in all (FAQ_INDEX_MAX_ATTEMPTS), then given up on.
    const sent = [first.data.request_id, second.data.request_id];
    for (const attempts of [3, 4, 5]) {
      expect(await sweep()).toEqual({
        resent: 1,
        failed: 0,
        erased: 0,
        ai_timed_out: 0,
        triage_started: 0,
      });
      sent.push((await takeRequest()).data.request_id);
      expect((await indexRow(published.id)).index_attempts).toBe(attempts);
    }
    expect(new Set(sent).size).toBe(5);

    expect(await sweep()).toEqual({
      resent: 0,
      failed: 1,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    expect(await takeRequests()).toEqual([]);
    row = await indexRow(published.id);
    expect(row).toMatchObject({
      index_state: "failed",
      index_error: "timeout",
      index_request_id: null,
      index_attempts: 5,
      revision: published.revision,
    });
    expect((await readItem(org, published.id)).index).toMatchObject({
      state: "failed",
      error: "timeout",
    });
    const audit = await auditOf(org, "faq.item_index_failed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_id: published.id,
      actor_type: "system",
      after_json: { index_state: "failed", error: "timeout", request_id: sent[4], attempts: 5 },
    });

    // A failed item is left alone by the sweep; a resync sends it again.
    expect(await sweep()).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    itemOf(await write("POST", org, `/items/${published.id}/resync`));
    expect((await takeRequest()).data.kind).toBe("index.upsert");
  });

  it("sends what the item needs now: a delete for an item archived since", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    await takeRequest();
    const archived = await transition(org, published, "archive");
    await takeRequest();

    expect(await sweep()).toEqual({
      resent: 1,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });

    const request = await takeRequest();
    expect(request.data).toMatchObject({
      kind: "index.delete",
      payload: { item_id: published.id, revision: archived.revision },
    });
  });

  it("erases the text of an old unanswered search and marks it expired", async () => {
    const org = await seedOrganization();
    const execution = await seedExecution(org);
    const old = await seedUnanswered(org, execution, 25, `Do you accept cards? ${MARKER}`);
    const recent = await seedUnanswered(org, execution, 23, `Is there parking? ${MARKER}`);

    const now = new Date();
    expect(await sync.runFaqSweep(now)).toEqual({
      resent: 0,
      failed: 0,
      erased: 1,
      ai_timed_out: 0,
      // The recent one still waits: the same run sends it to its triage.
      triage_started: 1,
    });

    const rows = await pool.query<{
      id: string;
      status: string;
      query_text: string | null;
      text_erased_at: Date | null;
    }>(`SELECT id, status, query_text, text_erased_at FROM faq_unanswered ORDER BY created_at`);
    expect(rows.rows).toEqual([
      { id: old, status: "expired", query_text: null, text_erased_at: now },
      {
        id: recent,
        status: "waiting",
        query_text: `Is there parking? ${MARKER}`,
        text_erased_at: null,
      },
    ]);
    // Nothing left to erase the second time.
    expect(await sync.runFaqSweep(new Date())).toMatchObject({ erased: 0 });
  });
});

// ----- The resync of one item -----

describe("resync of one item", () => {
  it("a draft never published has nothing to send: 409 FAQ_INVALID_STATE", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const draft = await createItem(org);

    const res = await write("POST", org, `/items/${draft.id}/resync`);

    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { item_id: draft.id, reason: "nothing_to_send" },
    });
    expect(await takeRequests()).toEqual([]);
    expect(await auditOf(org, "faq.item_resync_requested")).toEqual([]);
    expect((await readItem(org, draft.id)).index).toEqual(NOT_INDEXED);
  });

  it("an operator is refused, an admin is allowed", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "admin");
    const published = await publishNew(org);
    await takeRequest();

    await pool.query(`UPDATE users SET role = 'operator' WHERE id = $1`, [userId]);
    const refused = await write("POST", org, `/items/${published.id}/resync`);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused)).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "admin" },
    });
    expect(await takeRequests()).toEqual([]);

    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [userId]);
    const allowed = itemOf(await write("POST", org, `/items/${published.id}/resync`, {}));
    expect(allowed.index.state).toBe("pending");
    expect(allowed.revision).toBe(published.revision);
    expect((await takeRequest()).name).toBe("index.upsert");
  });

  it("is a write like the others: an Idempotency-Key, no field in the body, the item of the organization", async () => {
    const org = await seedOrganization();
    const otherOrg = await seedOrganization("Example Organization B");
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    await takeRequest();
    const url = orgUrl(org, `/items/${published.id}/resync`);

    const noKey = await call("POST", url, login(org));
    expect(noKey.statusCode, noKey.body).toBe(400);
    const withField = await write("POST", org, `/items/${published.id}/resync`, {
      base_revision: published.revision,
    });
    expect(withField.statusCode, withField.body).toBe(400);
    expect(errorOf(withField).code).toBe("INVALID_INPUT");
    const missing = await write("POST", org, `/items/${newId()}/resync`);
    expect(missing.statusCode, missing.body).toBe(404);
    const otherPath = await call(
      "POST",
      orgUrl(otherOrg, `/items/${published.id}/resync`),
      { ...login(org), ...idem() },
      {},
    );
    expect(otherPath.statusCode, otherPath.body).toBe(403);
    expect(await takeRequests()).toEqual([]);

    // The same key repeated answers the same item and sends one request.
    const headers = { ...login(org), ...idem() };
    const first = await call("POST", url, headers, {});
    const second = await call("POST", url, headers, {});
    expect(first.statusCode, first.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await takeRequests()).toHaveLength(1);
  });

  it("the staff resyncs an item with a reason, which is recorded", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    const request = await takeRequest();
    expect(await sync.applyIndexResult(failedResult(request.data, "store_failed"))).toBe("applied");
    const url = staffUrl(org, `/items/${published.id}/resync`);

    expect((await staffCall("observer", "POST", url, { reason: REASON })).statusCode).toBe(403);
    expect((await staffCall("support", "POST", url, {})).statusCode).toBe(400);
    expect((await staffCall(null, "POST", url, { reason: REASON })).statusCode).toBe(401);
    expect(await takeRequests()).toEqual([]);

    const resynced = itemOf(await staffCall("support", "POST", url, { reason: REASON }));

    expect(resynced.index).toEqual(PENDING);
    expect((await takeRequest()).name).toBe("index.upsert");
    const audit = await auditOf(org, "staff.faq.item_resync_requested");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "faq_item",
      entity_id: published.id,
      actor_type: "user",
      actor_id: null,
      reason_text: REASON,
      after_json: { index_state: "pending", actor_staff_id: staffIds.support },
    });
  });
});

// ----- The resync of the whole organization -----

describe("resync-all", () => {
  it("sends one reconcile that keeps exactly the published items and one upsert per published item, then the items again once the reconcile is confirmed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    // Two published items, one of them already in the copy.
    const indexed = await publishNew(org);
    expect(await sync.applyIndexResult(doneResult((await takeRequest()).data))).toBe("applied");
    const waiting = await publishNew(org, {
      question: `Do you take cards? ${MARKER}`,
      answer: `Yes. ${MARKER}`,
    });
    // A draft, a draft archived, and an item published then archived and gone from the copy.
    const draft = await createItem(org, { question: `Is there parking? ${MARKER}` });
    const archivedDraft = await transition(
      org,
      await createItem(org, { question: `Do you deliver? ${MARKER}` }),
      "archive",
    );
    const gone = await transition(
      org,
      await publishNew(org, { question: `Are you open on Sundays? ${MARKER}`, answer: "No." }),
      "archive",
    );
    for (const request of await takeRequests()) {
      if (request.data.kind === "index.delete") {
        expect(await sync.applyIndexResult(doneResult(request.data))).toBe("applied");
      }
    }
    expect((await readItem(org, gone.id)).index).toEqual(NOT_INDEXED);
    // Another organization's published item is none of this one's business.
    const otherOrg = await seedOrganization("Example Organization B");
    const theirs = await staffPublishNew(otherOrg);
    await takeRequests();
    const auditBefore = (await auditOf(org)).length;

    const res = await staffCall("admin", "POST", staffUrl(org, "/resync-all"), { reason: REASON });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ requested: 2, reconciled: true });
    const taken = await takeRequests();
    expect(taken.map((r) => r.name)).toEqual(["index.reconcile", "index.upsert", "index.upsert"]);
    const reconcile = taken[0]!;
    expect(reconcile.data).toEqual({
      request_id: reconcile.data.request_id,
      organization_id: org,
      kind: "index.reconcile",
      payload: { keep: [indexed.id, waiting.id].sort() },
    });
    // A reconcile is tried once: a repeated one could run after newer requests.
    expect(reconcile.opts).toMatchObject({ attempts: 1 });
    expect(reconcile.jobId).toBe(reconcile.data.request_id);
    const upserts = taken.slice(1);
    expect(upserts.map((r) => (r.data.payload as { item_id: string }).item_id).sort()).toEqual(
      [indexed.id, waiting.id].sort(),
    );
    expect(upserts.every((r) => r.data.organization_id === org)).toBe(true);
    expect((await readItem(org, indexed.id)).index).toMatchObject({
      state: "pending",
      indexed_version_id: indexed.published!.id,
    });
    for (const untouched of [draft.id, archivedDraft.id, gone.id]) {
      expect((await indexRow(untouched)).index_state).toBe("not_indexed");
    }
    const theirRequest = (await indexRow(theirs.id)).index_request_id;
    expect(theirRequest).not.toBeNull();
    expect(upserts.map((r) => r.data.request_id)).not.toContain(theirRequest);

    const audit = await auditOf(org, "staff.faq.resync_all_requested");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "faq_index",
      entity_id: org,
      actor_type: "user",
      actor_id: null,
      reason_text: REASON,
      after_json: {
        requested: 2,
        reconciled: true,
        kept: 2,
        reconcile_request_id: reconcile.data.request_id,
        actor_staff_id: staffIds.admin,
      },
    });
    expect(await auditOf(org)).toHaveLength(auditBefore + 1);

    // An item is published while the reconcile is still on its way: the
    // reconcile's `keep` does not name it, so the reconcile may delete what
    // this publication indexes.
    const late = await publishNew(org, {
      question: `Do you have wifi? ${MARKER}`,
      answer: `Yes. ${MARKER}`,
    });
    const lateRequest = await takeRequest();
    expect(lateRequest.data).toMatchObject({ kind: "index.upsert", payload: { item_id: late.id } });
    expect((reconcile.data.payload as { keep: string[] }).keep).not.toContain(late.id);

    // The harness confirms the reconcile: recorded on the organization, by the system.
    expect(await sync.applyIndexResult(doneResult(reconcile.data, { deleted: 3 }))).toBe("applied");
    const reconciled = await auditOf(org, "faq.index_reconciled");
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      entity_type: "faq_index",
      entity_id: org,
      actor_type: "system",
      after_json: { request_id: reconcile.data.request_id, deleted: 3 },
    });

    // And every item that has something to send is sent again: a second
    // round, with new request ids and no second reconcile. The item published
    // on the way is in it.
    const second = await takeRequests();
    const itemOfRequest = (r: QueuedRequest) => (r.data.payload as { item_id: string }).item_id;
    expect(second.map((r) => r.name)).toEqual(["index.upsert", "index.upsert", "index.upsert"]);
    expect(second.map(itemOfRequest).sort()).toEqual([indexed.id, waiting.id, late.id].sort());
    const firstRoundIds = [reconcile, ...upserts, lateRequest].map((r) => r.data.request_id);
    const secondRoundIds = second.map((r) => r.data.request_id);
    expect(new Set(secondRoundIds).size).toBe(3);
    for (const id of secondRoundIds) expect(firstRoundIds).not.toContain(id);
    for (const request of second) {
      expect(request.data.organization_id).toBe(org);
      expect(request.jobId).toBe(request.data.request_id);
      expect(request.opts).toMatchObject({ attempts: 3 });
      expect(await indexRow(itemOfRequest(request))).toMatchObject({
        index_state: "pending",
        index_request_id: request.data.request_id,
        index_attempts: 1,
      });
    }
    expect(second.find((r) => itemOfRequest(r) === late.id)!.data).toMatchObject({
      kind: "index.upsert",
      payload: { version_id: late.published!.id, revision: late.revision },
    });
    // Nothing else moved, and the round records nothing of its own.
    for (const untouched of [draft.id, archivedDraft.id, gone.id]) {
      expect((await indexRow(untouched)).index_state).toBe("not_indexed");
    }
    expect((await indexRow(theirs.id)).index_request_id).toBe(theirRequest);
    expect(await auditOf(org, "staff.faq.resync_all_requested")).toHaveLength(1);
    expect(await auditOf(org, "faq.index_reconciled")).toHaveLength(1);

    // A result of the first round that arrives now is not the current truth.
    for (const request of [...upserts, lateRequest]) {
      expect(await sync.applyIndexResult(doneResult(request.data))).toBe("stale");
    }
    for (const item of [indexed, waiting, late]) {
      expect((await readItem(org, item.id)).index.state).toBe("pending");
    }

    // The second round's results leave the items indexed.
    for (const request of second) {
      expect(await sync.applyIndexResult(doneResult(request.data))).toBe("applied");
    }
    for (const item of [indexed, waiting, late]) {
      const read = await readItem(org, item.id);
      expect(read.index).toMatchObject({
        state: "indexed",
        indexed_version_id: item.published!.id,
        error: null,
      });
      // None of it was a write to the item.
      expect(read.revision).toBe(item.revision);
    }
    expect(await takeRequests()).toEqual([]);
  });

  it("a reconcile that failed sends nothing again, and neither does a confirmed one with the synchronization off", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    await takeRequests();
    const url = staffUrl(org, "/resync-all");

    // The harness could not carry the reconcile out: recorded, and that is all.
    const first = await staffCall("admin", "POST", url, { reason: REASON });
    expect(first.statusCode, first.body).toBe(200);
    const firstRound = await takeRequests();
    expect(firstRound.map((r) => r.name)).toEqual(["index.reconcile", "index.upsert"]);
    expect(await sync.applyIndexResult(failedResult(firstRound[0]!.data, "store_failed"))).toBe(
      "applied",
    );
    expect(await takeRequests()).toEqual([]);
    expect((await indexRow(published.id)).index_request_id).toBe(firstRound[1]!.data.request_id);
    const failure = await auditOf(org, "faq.index_reconcile_failed");
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({
      entity_type: "faq_index",
      entity_id: org,
      actor_type: "system",
      after_json: { request_id: firstRound[0]!.data.request_id, error: "store_failed" },
    });
    // The first round's own result still counts.
    expect(await sync.applyIndexResult(doneResult(firstRound[1]!.data))).toBe("applied");
    expect((await readItem(org, published.id)).index.state).toBe("indexed");

    // A confirmation that arrives with the synchronization off: recorded, nothing sent.
    const second = await staffCall("admin", "POST", url, { reason: REASON });
    expect(second.statusCode, second.body).toBe(200);
    const secondRound = await takeRequests();
    expect(secondRound.map((r) => r.name)).toEqual(["index.reconcile", "index.upsert"]);
    process.env.FAQ_INDEX_ENABLED = "false";
    resetEnvCache();
    expect(await sync.applyIndexResult(doneResult(secondRound[0]!.data))).toBe("applied");
    expect(await takeRequests()).toEqual([]);
    expect((await indexRow(published.id)).index_request_id).toBe(secondRound[1]!.data.request_id);
    expect(await auditOf(org, "faq.index_reconciled")).toHaveLength(1);
  });

  it("is for the staff only, admin and support, and needs a reason", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await publishNew(org);
    await takeRequests();
    const url = staffUrl(org, "/resync-all");

    // The organization has no such route, whatever the role.
    const asOrganization = await call(
      "POST",
      orgUrl(org, "/resync-all"),
      { ...login(org), ...idem() },
      { reason: REASON },
    );
    expect(asOrganization.statusCode, asOrganization.body).toBe(404);
    expect((await staffCall(null, "POST", url, { reason: REASON })).statusCode).toBe(401);
    const observer = await staffCall("observer", "POST", url, { reason: REASON });
    expect(observer.statusCode, observer.body).toBe(403);
    for (const body of [{}, { reason: "   " }, { reason: REASON, keep: [] }]) {
      const res = await staffCall("admin", "POST", url, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const unknown = await staffCall("admin", "POST", staffUrl(newId(), "/resync-all"), {
      reason: REASON,
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(await takeRequests()).toEqual([]);
    expect(await auditOf(org, "staff.faq.resync_all_requested")).toEqual([]);

    const support = await staffCall("support", "POST", url, { reason: REASON });
    expect(support.statusCode, support.body).toBe(200);
    expect(support.json()).toEqual({ requested: 1, reconciled: true });
    expect((await takeRequests()).map((r) => r.name)).toEqual(["index.reconcile", "index.upsert"]);
  });

  it("an organization with nothing published still tells the copy to keep nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await createItem(org);

    const res = await staffCall("admin", "POST", staffUrl(org, "/resync-all"), { reason: REASON });

    expect(res.json()).toEqual({ requested: 0, reconciled: true });
    const request = await takeRequest();
    expect(request.data).toMatchObject({ kind: "index.reconcile", payload: { keep: [] } });
  });
});

// ----- The synchronization turned off -----

describe("with FAQ_INDEX_ENABLED=false", () => {
  it("publishing sends nothing and the state stays as it is; the resyncs are refused", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    process.env.FAQ_INDEX_ENABLED = "false";
    resetEnvCache();

    const published = await publishNew(org);

    expect(published.status).toBe("published");
    expect(published.index).toEqual(NOT_INDEXED);
    expect(await takeRequests()).toEqual([]);
    expect(await indexRow(published.id)).toMatchObject({
      index_state: "not_indexed",
      index_request_id: null,
      index_attempts: 0,
    });
    const archived = await transition(org, published, "archive");
    expect(archived.index).toEqual(NOT_INDEXED);
    expect(await takeRequests()).toEqual([]);

    const resync = await write("POST", org, `/items/${published.id}/resync`);
    expect(resync.statusCode, resync.body).toBe(409);
    expect(errorOf(resync)).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { reason: "index_disabled" },
    });
    expect(errorOf(resync).message).toContain("FAQ_INDEX_ENABLED");
    const all = await staffCall("admin", "POST", staffUrl(org, "/resync-all"), { reason: REASON });
    expect(all.statusCode, all.body).toBe(409);
    expect(errorOf(all)).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { reason: "index_disabled" },
    });
    expect(await takeRequests()).toEqual([]);
    expect(await auditOf(org, "staff.faq.resync_all_requested")).toEqual([]);
  });

  it("the sweep sends nothing again, and still erases old unanswered text", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await publishNew(org);
    await takeRequest();
    const execution = await seedExecution(org);
    const old = await seedUnanswered(org, execution, 30, `Do you accept cards? ${MARKER}`);
    const before = await indexRow(published.id);
    process.env.FAQ_INDEX_ENABLED = "false";
    resetEnvCache();

    expect(await sweep()).toEqual({
      resent: 0,
      failed: 0,
      erased: 1,
      ai_timed_out: 0,
      triage_started: 0,
    });

    expect(await takeRequests()).toEqual([]);
    expect(await indexRow(published.id)).toEqual(before);
    const row = await pool.query<{ status: string; query_text: string | null }>(
      `SELECT status, query_text FROM faq_unanswered WHERE id = $1`,
      [old],
    );
    expect(row.rows[0]).toEqual({ status: "expired", query_text: null });
  });
});

// ----- The summary -----

describe("the summary", () => {
  it("counts the items that wait for the copy, the ones that failed, and the searches that wait", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    // One indexed, one failed, one pending; and an archived one whose removal is pending.
    const indexed = await publishNew(org);
    expect(await sync.applyIndexResult(doneResult((await takeRequest()).data))).toBe("applied");
    await publishNew(org, { question: `Do you take cards? ${MARKER}`, answer: "Yes." });
    expect(await sync.applyIndexResult(failedResult((await takeRequest()).data, "internal"))).toBe(
      "applied",
    );
    await publishNew(org, { question: `Is there parking? ${MARKER}`, answer: "Yes." });
    await transition(org, indexed, "archive");
    await createItem(org, { question: `Do you deliver? ${MARKER}` });
    const execution = await seedExecution(org);
    await seedUnanswered(org, execution, 1, "Do you accept cards?");
    await seedUnanswered(org, execution, 2, "Is there parking nearby?");
    const expired = await seedUnanswered(org, execution, 3, "Do you open on holidays?");
    await pool.query(
      `UPDATE faq_unanswered SET status = 'expired', query_text = NULL, text_erased_at = now()
        WHERE id = $1`,
      [expired],
    );
    // Another organization's rows are not counted.
    const otherOrg = await seedOrganization("Example Organization B");
    await seedUnanswered(otherOrg, await seedExecution(otherOrg), 1, "Do you accept cards?");

    const expected = {
      draft: 1,
      in_review: 0,
      published: 2,
      archived: 1,
      with_pending_change: 0,
      pending_in_review: 0,
      index_pending: 2,
      index_failed: 1,
      unanswered_waiting: 2,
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
    };
    const summary = await call("GET", orgUrl(org, "/summary"), login(org));
    expect(summary.statusCode, summary.body).toBe(200);
    expect(summary.json()).toEqual(expected);
    const asStaff = await staffCall("observer", "GET", staffUrl(org, "/summary"));
    expect(asStaff.json()).toEqual(expected);
  });
});

// ----- Logs -----

describe("no content in a log line", () => {
  it("no line carries the question or the answer, whatever happened to the item", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");

    // Publish, a result, a change, a stale result, a failure, a resync.
    const first = await publishNew(org);
    const firstRequest = await takeRequest();
    const changed = itemOf(
      await write("PATCH", org, `/items/${first.id}`, {
        base_revision: first.revision,
        answer: NEW_ANSWER,
      }),
    );
    const second = await transition(org, changed, "publish");
    const secondRequest = await takeRequest();
    await sync.applyIndexResult(doneResult(firstRequest.data));
    await sync.applyIndexResult(failedResult(secondRequest.data, "embedding_failed"));
    itemOf(await write("POST", org, `/items/${first.id}/resync`));
    const thirdRequest = await takeRequest();
    await sync.applyIndexResult(doneResult(thirdRequest.data, { applied: false }));
    itemOf(await write("POST", org, `/items/${first.id}/resync`));
    await sync.applyIndexResult(doneResult((await takeRequest()).data));

    // A result that carries content it should never carry, and garbage.
    await sync.applyIndexResult({
      ...(doneResult(firstRequest.data) as Record<string, unknown>),
      question: QUESTION,
      answer: ANSWER,
    });
    await sync.applyIndexResult(`${QUESTION} ${ANSWER}`);

    // The sweep: resends, then the limit; and the waiting line.
    const other = await publishNew(org, {
      question: `Do you take cards? ${MARKER}`,
      answer: `Yes. ${MARKER}`,
    });
    const execution = await seedExecution(org);
    await seedUnanswered(org, execution, 30, `Do you accept cards? ${MARKER}`);
    for (let i = 0; i < 5; i++) await sweep();
    expect((await indexRow(other.id)).index_error).toBe("timeout");

    // Archive, the delete's result, and a resync of everything.
    await transition(org, second, "archive");
    const removal = (await takeRequests()).find((r) => r.data.kind === "index.delete");
    expect(removal).toBeDefined();
    await sync.applyIndexResult(failedResult(removal!.data, "store_failed"));
    const all = await staffCall("admin", "POST", staffUrl(org, "/resync-all"), { reason: REASON });
    expect(all.statusCode, all.body).toBe(200);
    for (const request of await takeRequests()) {
      await sync.applyIndexResult(doneResult(request.data));
    }
    // A refusal too.
    await write("POST", org, `/items/${newId()}/resync`);

    expect(logLines.length).toBeGreaterThan(0);
    const logged = logLines.join("\n");
    for (const content of [MARKER, "opening hours", "We open at nine", "We open at ten"]) {
      expect(logged).not.toContain(content);
    }
    // The audit events of the search copy carry ids and codes, never the text.
    const recorded = JSON.stringify(
      (await auditOf(org)).filter(
        (row) => /index|resync/.test(row.action) || row.entity_type === "faq_index",
      ),
    );
    expect(recorded.length).toBeGreaterThan(2);
    for (const content of [MARKER, "opening hours", "We open at nine", "We open at ten"]) {
      expect(recorded).not.toContain(content);
    }
  });
});
