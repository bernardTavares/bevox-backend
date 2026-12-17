/**
 * Integration test — the triage of the searches that found nothing (harness
 * contract 1.4.0, `ai.triage`), against a real Postgres and a real Redis:
 *
 *   a waiting search            → a request by the system, and its job
 *   the harness's result        → matched, created or discarded; text erased
 *   a failed or missing result  → the search keeps waiting, up to the attempts
 *   one at a time               → per organization, and the next after a result
 *   GET …/faq/items?sort=asked  → the candidates, the most asked first
 *   GET …/faq/summary           → `usage_candidates` and `validated`
 *
 * There is no harness here. The test stands in its place: it reads the
 * requests queue itself (`takeTriageRequests`) and hands the results to
 * `applyIndexResult` as the worker process would. The sweep runs through
 * `runFaqSweep` with a clock the test moves forward. The search copy is
 * turned off for the whole file (`FAQ_INDEX_ENABLED=false`): only the
 * triage puts jobs on the queue.
 *
 * The one caller is a Bevox login through its test seam
 * (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true, as `test_clerk_user`, whose `users` row a
 * case inserts with the role it needs). No key or token is written here.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user and
 * Redis key is removed and the environment restored.
 *
 * Every text is invented. `SPOKEN` stands for customer speech: it is in the
 * text of every search, and it may be on the job of a triage and nowhere
 * else: not in a request row, a log line, an audit event, an item.
 * `CLEANED` stands for the question the harness writes for a new candidate:
 * it belongs in the item and in the audit event of its creation, and never
 * in a request row or a log line.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-triage.test.ts
 */
import { createHash, randomBytes } from "node:crypto";

import { Queue, Worker } from "bullmq";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import type * as AiRequests from "@/modules/faq/ai-requests.js";
import type * as IndexSync from "@/modules/faq/index-sync.js";
import type * as IndexWorker from "@/modules/faq/index-worker.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const LOGIN_CLERK_USER = "test_clerk_user";

/** In the text of every search: only the job of a triage may carry it. */
const SPOKEN = "SPOKEN-sunday-hours-6d4a";
/** In the question the harness writes: for the item and its audit event only. */
const CLEANED = "CLEANED-opening-2f7c";

const SEARCH = `hi, are you open this sunday?? ${SPOKEN}`;
const CLEAN = `Do you open on Sundays? ${CLEANED}`;
const CLEAN_KEY = CLEAN.toLowerCase();

const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "FAQ_INDEX_ENABLED",
  "FAQ_UNANSWERED_TEXT_HOURS",
  "FAQ_MAX_ITEMS_PER_ORGANIZATION",
  "FAQ_AI_ENABLED",
  "FAQ_AI_TRIAGE_PER_DAY",
  "FAQ_AI_TRIAGE_TIMEOUT_SECONDS",
  "FAQ_AI_TRIAGE_MAX_ATTEMPTS",
  "FAQ_AI_REQUEST_TIMEOUT_SECONDS",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
] as const;

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;

type TriageRequest = Extract<KnowledgeRequest, { kind: "ai.triage" }>;

interface QueuedTriage {
  name: string;
  jobId: string | undefined;
  opts: Record<string, unknown>;
  data: TriageRequest;
}
/** A row of `faq_unanswered`, as the test's own pool hands it. */
interface SearchRow {
  status: string;
  query_text: string | null;
  item_id: string | null;
  triage_attempts: number;
  discard_reason: string | null;
  text_erased_at: Date | null;
}
/** A row of `faq_ai_requests`. */
interface RequestRow {
  id: string;
  organization_id: string;
  kind: string;
  state: string;
  requested_by_type: string;
  requested_by_id: string | null;
  item_id: string | null;
  version_id: string | null;
  unanswered_id: string | null;
  result_json: Record<string, unknown> | null;
  error_code: string | null;
  input_tokens: number | null;
  model: string | null;
  deadline_at: Date;
  created_at: Date;
  finished_at: Date | null;
}
interface ItemRow {
  id: string;
  source: string;
  revision: number;
  updated_at: Date;
  archived_at: Date | null;
  asked_count: number;
  last_asked_at: Date | null;
  created_by_type: string;
  created_by_id: string | null;
}
interface VersionRow {
  id: string;
  number: number;
  state: string;
  question: string;
  question_key: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
  created_by_type: string;
  created_by_id: string | null;
  submitted_at: Date | null;
  submitted_by_type: string | null;
  published_at: Date | null;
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
interface ItemLine {
  id: string;
  status: string;
  source: string;
  question: string;
  asked_count: number;
  last_asked_at: string | null;
}
interface ItemBody {
  id: string;
  source: string;
  status: string;
  pending_state: string | null;
  revision: number;
  asked_count: number;
  last_asked_at: string | null;
  archived_at: string | null;
  published: unknown;
  pending: {
    state: string;
    question: string;
    answer: string | null;
    category: string | null;
    keywords: string[];
    sensitive: boolean;
    created_by: { type: string; id: string | null };
    submitted_at: string | null;
  } | null;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let redisUrl: string;
let pool: pg.Pool;
let app: FastifyInstance;
let ai: typeof AiRequests;
let sync: typeof IndexSync;
let worker: typeof IndexWorker;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;
/** The test's own handle on the requests queue: it reads what the backend put there. */
let requests: Queue;
let requestsConnection: Redis;
let checkRequest: (value: unknown) => KnowledgeRequest;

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
  redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  // Verbose, so the check that no line carries a text sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  setEnv();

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

  ai = await import("@/modules/faq/ai-requests.js");
  sync = await import("@/modules/faq/index-sync.js");
  worker = await import("@/modules/faq/index-worker.js");
  const { knowledgeRequestSchema } = await import("@/integration/knowledge-messages.schema.js");
  checkRequest = (value) => knowledgeRequestSchema.parse(value);
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  requestsConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  requests = new Queue(REQUESTS_QUEUE, { connection: requestsConnection });
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_ai_requests`);
  await pool.query(`DELETE FROM faq_unanswered`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM users`);
  // Also empties the knowledge queues.
  await flushRedis();
  setEnv();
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

function setEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
  // The search copy is not this file's matter: only the triage uses the queue.
  process.env.FAQ_INDEX_ENABLED = "false";
}

/** Sets one variable for the rest of the case. */
function configure(key: (typeof ENV_KEYS)[number], value: string): void {
  process.env[key] = value;
  resetEnvCache();
}

/** Sends every line the logger writes to `logLines` instead of stdout. */
function captureLogs(log: unknown): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

async function seedOrganization(locale = "pt-BR"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo',
             'BRL',$2,'active')`,
    [id, locale],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** The `users` row of the test login, with the role a case needs. */
async function seedLogin(organizationId: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, organization_id, name, role, status, clerk_user_id)
     VALUES ($1,$2,'Test User',$3,'active',$4)`,
    [newId(), organizationId, role, LOGIN_CLERK_USER],
  );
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

/**
 * A search that found nothing, waiting in the line since `minutesAgo`, its
 * triage tried `attempts` times; returns its id.
 */
async function seedSearch(
  organizationId: string,
  text = SEARCH,
  v: { minutesAgo?: number; attempts?: number } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO faq_unanswered
       (id, organization_id, execution_id, mode, query_text, best_score, status, created_at,
        triage_attempts)
     VALUES ($1,$2,$3,'auto',$4,0.2,'waiting', now() - make_interval(mins => $5), $6)`,
    [
      id,
      organizationId,
      await seedExecution(organizationId),
      text,
      v.minutesAgo ?? 0,
      v.attempts ?? 0,
    ],
  );
  return id;
}

interface SeedItem {
  question: string;
  source?: "form" | "import" | "usage" | "preset";
  /** The state of its only version; `superseded_then_draft` was published once and is a draft again. */
  state?: "draft" | "in_review" | "published" | "discarded" | "superseded_then_draft";
  archived?: boolean;
  asked?: number;
  /** When it was last asked; null for never. */
  lastAskedMinutesAgo?: number | null;
  updatedMinutesAgo?: number;
  validation?: "consistent" | "findings";
}

/**
 * An item written straight into the tables. By default a candidate that came
 * from use: source `usage`, by the system, one version in review, no answer.
 */
async function seedItem(organizationId: string, v: SeedItem): Promise<string> {
  const itemId = newId();
  const state = v.state ?? "in_review";
  await pool.query(
    `INSERT INTO faq_items
       (id, organization_id, source, created_by_type, asked_count, last_asked_at, archived_at,
        archived_by_type, updated_at)
     VALUES ($1,$2,$3,'system',$4,
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(mins => $5::int) END,
             CASE WHEN $6 THEN now() END,
             CASE WHEN $6 THEN 'system' END,
             now() - make_interval(mins => $7))`,
    [
      itemId,
      organizationId,
      v.source ?? "usage",
      v.asked ?? 0,
      v.lastAskedMinutesAgo ?? null,
      v.archived ?? false,
      v.updatedMinutesAgo ?? 0,
    ],
  );
  const version = async (
    number: number,
    versionState: string,
    published: boolean,
    answer: string | null,
  ): Promise<string> => {
    const versionId = newId();
    await pool.query(
      `INSERT INTO faq_item_versions
         (id, item_id, organization_id, number, state, question, question_key, answer,
          created_by_type, published_at, published_by_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'system',
               CASE WHEN $9 THEN now() END, CASE WHEN $9 THEN 'system' END)`,
      [
        versionId,
        itemId,
        organizationId,
        number,
        versionState,
        v.question,
        v.question.trim().replace(/\s+/g, " ").toLowerCase(),
        answer,
        published,
      ],
    );
    return versionId;
  };
  let versionId: string;
  if (state === "superseded_then_draft") {
    await version(1, "superseded", true, "Yes.");
    versionId = await version(2, "draft", false, "Yes.");
  } else if (state === "published") {
    versionId = await version(1, "published", true, "Yes.");
  } else {
    versionId = await version(1, state, false, null);
  }
  if (v.validation !== undefined) {
    await pool.query(
      `UPDATE faq_item_versions
          SET validation_state = $2, validation_json = '{"compared":1,"findings":[]}'::jsonb,
              validated_at = now()
        WHERE id = $1`,
      [versionId, v.validation],
    );
  }
  return itemId;
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });

function call(
  method: "GET" | "POST",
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

async function readItem(organizationId: string, itemId: string): Promise<ItemBody> {
  const res = await call("GET", orgUrl(organizationId, `/items/${itemId}`), login(organizationId));
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ItemBody;
}

/** The lines of the list for a query, in the order the page gives them. */
async function listItems(organizationId: string, query: string): Promise<ItemLine[]> {
  const res = await call("GET", orgUrl(organizationId, `/items?${query}`), login(organizationId));
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { data: ItemLine[] }).data;
}

async function searchRow(searchId: string): Promise<SearchRow> {
  const res = await pool.query<SearchRow>(
    `SELECT status, query_text, item_id, triage_attempts, discard_reason, text_erased_at
       FROM faq_unanswered WHERE id = $1`,
    [searchId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function itemRow(itemId: string): Promise<ItemRow> {
  const res = await pool.query<ItemRow>(
    `SELECT id, source, revision, updated_at, archived_at, asked_count, last_asked_at,
            created_by_type, created_by_id
       FROM faq_items WHERE id = $1`,
    [itemId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function itemsOf(organizationId: string): Promise<ItemRow[]> {
  const res = await pool.query<ItemRow>(
    `SELECT id, source, revision, updated_at, archived_at, asked_count, last_asked_at,
            created_by_type, created_by_id
       FROM faq_items WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function versionsOf(itemId: string): Promise<VersionRow[]> {
  const res = await pool.query<VersionRow>(
    `SELECT id, number, state, question, question_key, answer, category, keywords, sensitive,
            created_by_type, created_by_id, submitted_at, submitted_by_type, published_at
       FROM faq_item_versions WHERE item_id = $1 ORDER BY number`,
    [itemId],
  );
  return res.rows;
}

async function requestRows(organizationId: string): Promise<RequestRow[]> {
  const res = await pool.query<RequestRow>(
    `SELECT id, organization_id, kind, state, requested_by_type, requested_by_id, item_id,
            version_id, unanswered_id, result_json, error_code, input_tokens, model,
            deadline_at, created_at, finished_at
       FROM faq_ai_requests WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type::text AS actor_type, actor_id,
            reason_text, before_json, after_json
       FROM audit_events WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** Every row of a table, as one text. */
async function tableText(
  table: "faq_ai_requests" | "faq_unanswered" | "audit_events",
): Promise<string> {
  const res = await pool.query<{ row: string }>(
    `SELECT row_to_json(t)::text AS row FROM ${table} t`,
  );
  return res.rows.map((r) => r.row).join("\n");
}

/**
 * The triages the harness would find on the queue, oldest first, each one
 * checked against the contract. Every job is taken off the queue.
 */
async function takeTriageRequests(): Promise<QueuedTriage[]> {
  const jobs = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedTriage[] = [];
  for (const job of jobs) {
    const data = checkRequest(job.data);
    if (data.kind === "ai.triage") {
      taken.push({
        name: job.name,
        jobId: job.id,
        opts: job.opts as Record<string, unknown>,
        data,
      });
    }
    await job.remove();
  }
  return taken;
}

/** The one triage on the queue. */
async function takeTriageRequest(): Promise<QueuedTriage> {
  const taken = await takeTriageRequests();
  expect(taken.map((r) => r.name)).toEqual(["ai.triage"]);
  return taken[0]!;
}

/** Starts the organization's next triage and takes its job off the queue. */
async function sendNext(organizationId: string): Promise<QueuedTriage> {
  const start = await ai.startTriage(organizationId);
  expect(start).toMatchObject({ started: true });
  return takeTriageRequest();
}

/** One sweep, `secondsAhead` after now. */
function sweep(secondsAhead = 0): Promise<IndexSync.FaqSweepResult> {
  return sync.runFaqSweep(new Date(Date.now() + secondsAhead * 1000));
}

const USAGE = {
  input_tokens: 800,
  output_tokens: 40,
  cost_usd_micros: 120,
  model: "example/model",
};

/** The result the harness sends for a triage it finished. */
function doneResult(
  request: KnowledgeRequest,
  result: Record<string, unknown>,
): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result,
    usage: USAGE,
  };
}

function failedResult(request: KnowledgeRequest, code: string): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "failed",
    error: { code, message: "The request could not be carried out." },
  };
}

/** The search has left the line: its text is gone, in whatever status it ended. */
function expectErased(row: SearchRow): void {
  expect(row.status).not.toBe("waiting");
  expect(row.query_text).toBeNull();
  expect(row.text_erased_at).toBeInstanceOf(Date);
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ----- Opening the request -----

describe("starting a triage", () => {
  it("opens a request by the system for the search, and sends the text with the candidates", async () => {
    const org = await seedOrganization("en-GB");
    const search = await seedSearch(org);
    const most = await seedItem(org, { question: "Is there parking?", state: "draft", asked: 9 });
    const some = await seedItem(org, { question: "Do you accept cards?", asked: 3 });
    const discarded = await seedItem(org, {
      question: "Do you sell gift cards?",
      state: "discarded",
      archived: true,
      asked: 1,
    });
    // Not candidates: published, written by a person, or published once.
    await seedItem(org, { question: "Where are you?", state: "published", asked: 50 });
    await seedItem(org, { question: "Do you have wifi?", source: "form", asked: 50 });
    await seedItem(org, {
      question: "Can I bring my dog?",
      state: "superseded_then_draft",
      asked: 50,
    });

    const start = await ai.startTriage(org);

    const [row] = await requestRows(org);
    expect(start).toEqual({ started: true, request_id: row!.id, unanswered_id: search });
    expect(row).toMatchObject({
      organization_id: org,
      kind: "triage",
      state: "queued",
      requested_by_type: "system",
      requested_by_id: null,
      item_id: null,
      version_id: null,
      unanswered_id: search,
      result_json: null,
      error_code: null,
      finished_at: null,
    });
    // Ten minutes to answer, by default.
    expect(row!.deadline_at.getTime() - row!.created_at.getTime()).toBe(600_000);

    const request = await takeTriageRequest();
    expect(request.jobId).toBe(row!.id);
    expect(request.data).toEqual({
      request_id: row!.id,
      organization_id: org,
      kind: "ai.triage",
      payload: {
        text: SEARCH,
        locale: "en-GB",
        // The most asked first; a discarded candidate is still one.
        candidates: [
          { item_id: most, question: "Is there parking?" },
          { item_id: some, question: "Do you accept cards?" },
          { item_id: discarded, question: "Do you sell gift cards?" },
        ],
      },
    });
    // The search still waits with its text; its attempt was counted.
    expect(await searchRow(search)).toEqual({
      status: "waiting",
      query_text: SEARCH,
      item_id: null,
      triage_attempts: 1,
      discard_reason: null,
      text_erased_at: null,
    });
  });

  it("the job is tried three times and does not stay in Redis once it is done", async () => {
    const org = await seedOrganization();
    await seedSearch(org);
    const start = await ai.startTriage(org);
    expect(start).toMatchObject({ started: true });
    const [row] = await requestRows(org);

    const job = await requests.getJob(row!.id);
    expect(job?.name).toBe("ai.triage");
    expect(job?.opts).toMatchObject({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: { age: 3600 },
    });

    // A consumer finishes the job, as the harness would: nothing of it is left.
    const consumerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const consumer = new Worker(REQUESTS_QUEUE, async () => ({ taken: true }), {
      connection: consumerConnection,
    });
    try {
      await waitFor(
        async () => (await requests.getJob(row!.id)) === undefined,
        "the finished job to be removed",
      );
      // The queue also counts `paused` when asked for `waiting`: only the four asked for are compared.
      expect(
        await requests.getJobCounts("waiting", "active", "delayed", "completed"),
      ).toMatchObject({ waiting: 0, active: 0, delayed: 0, completed: 0 });
      // Not the job, and not what the queue keeps about it either.
      const keys = await requestsConnection.keys(`bull:${REQUESTS_QUEUE}:*`);
      expect(keys).not.toContain(`bull:${REQUESTS_QUEUE}:${row!.id}`);
      for (const key of keys) {
        const type = await requestsConnection.type(key);
        const kept =
          type === "hash"
            ? await requestsConnection.hgetall(key)
            : type === "stream"
              ? await requestsConnection.xrange(key, "-", "+")
              : null;
        if (kept !== null) expect(JSON.stringify(kept), key).not.toContain(SPOKEN);
      }
    } finally {
      await consumer.close();
      consumerConnection.disconnect();
    }
  });

  it("takes the search tried least, then the oldest", async () => {
    const org = await seedOrganization();
    const tried = await seedSearch(org, `first ${SPOKEN}`, { minutesAgo: 60, attempts: 1 });
    const older = await seedSearch(org, `second ${SPOKEN}`, { minutesAgo: 30 });
    const newer = await seedSearch(org, `third ${SPOKEN}`, { minutesAgo: 10 });

    const first = await sendNext(org);
    expect(first.data.payload.text).toBe(`second ${SPOKEN}`);
    expect((await searchRow(older)).triage_attempts).toBe(1);
    expect((await searchRow(newer)).triage_attempts).toBe(0);
    expect((await searchRow(tried)).triage_attempts).toBe(1);
  });

  it("a triage request is not shown by the route that reads a request", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedSearch(org);
    const request = await sendNext(org);

    const queued = await call(
      "GET",
      orgUrl(org, `/ai/requests/${request.data.request_id}`),
      login(org),
    );
    expect(queued.statusCode, queued.body).toBe(404);
    expect(queued.body).not.toContain(SPOKEN);

    await sync.applyIndexResult(
      doneResult(request.data, { outcome: "discard", reason: "unclear" }),
    );
    const ended = await call(
      "GET",
      orgUrl(org, `/ai/requests/${request.data.request_id}`),
      login(org),
    );
    expect(ended.statusCode, ended.body).toBe(404);
    // The same answer as for a request that does not exist.
    const unknownId = newId();
    const unknown = await call("GET", orgUrl(org, `/ai/requests/${unknownId}`), login(org));
    expect(unknown.statusCode).toBe(404);
    expect(
      (ended.json() as { error: { message: string } }).error.message.replace(
        request.data.request_id,
        "",
      ),
    ).toBe((unknown.json() as { error: { message: string } }).error.message.replace(unknownId, ""));
  });
});

// ----- Each outcome -----

describe("a match", () => {
  it("counts one more asking of the candidate, without touching its revision or its time of change", async () => {
    const org = await seedOrganization();
    const candidate = await seedItem(org, {
      question: "Do you accept cards?",
      asked: 4,
      lastAskedMinutesAgo: 90,
      updatedMinutesAgo: 120,
    });
    const search = await seedSearch(org);
    const before = await itemRow(candidate);
    const request = await sendNext(org);
    const started = Date.now();

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "match", item_id: candidate }),
      ),
    ).toBe("applied");

    const after = await itemRow(candidate);
    expect(after.asked_count).toBe(5);
    expect(after.last_asked_at!.getTime()).toBeGreaterThanOrEqual(started - 1000);
    // Counting is not a content write.
    expect(after.revision).toBe(before.revision);
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after.archived_at).toBeNull();

    const row = await searchRow(search);
    expect(row).toMatchObject({
      status: "matched",
      item_id: candidate,
      discard_reason: null,
      triage_attempts: 1,
    });
    expectErased(row);

    const [closed] = await requestRows(org);
    expect(closed).toMatchObject({
      state: "done",
      result_json: { outcome: "match", item_id: candidate },
      error_code: null,
      input_tokens: 800,
      model: "example/model",
    });
    expect(closed!.finished_at).not.toBeNull();
    // No item was made, and nothing was recorded: a count is not a change.
    expect(await itemsOf(org)).toHaveLength(1);
    expect(await auditOf(org)).toEqual([]);
  });

  it("with an archived candidate: counted, and it stays archived", async () => {
    const org = await seedOrganization();
    const discarded = await seedItem(org, {
      question: "Do you sell gift cards?",
      state: "discarded",
      archived: true,
      asked: 2,
    });
    const search = await seedSearch(org);
    const before = await itemRow(discarded);
    const request = await sendNext(org);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "match", item_id: discarded }),
      ),
    ).toBe("applied");

    const after = await itemRow(discarded);
    expect(after.asked_count).toBe(3);
    expect(after.last_asked_at).not.toBeNull();
    expect(after.archived_at).toEqual(before.archived_at);
    expect(after.revision).toBe(before.revision);
    expect(after.updated_at).toEqual(before.updated_at);
    expect((await versionsOf(discarded)).map((v) => v.state)).toEqual(["discarded"]);
    const row = await searchRow(search);
    expect(row).toMatchObject({ status: "matched", item_id: discarded });
    expectErased(row);
  });

  it("naming anything but a candidate of the organization: discarded, invalid_match", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const published = await seedItem(org, { question: "Where are you?", state: "published" });
    const written = await seedItem(org, { question: "Do you have wifi?", source: "form" });
    const theirs = await seedItem(other, { question: "Do you accept cards?", asked: 6 });
    const candidate = await seedItem(org, { question: "Is there parking?", asked: 2 });

    for (const named of [published, written, theirs, newId()]) {
      const search = await seedSearch(org);
      const request = await sendNext(org);

      expect(
        await sync.applyIndexResult(doneResult(request.data, { outcome: "match", item_id: named })),
      ).toBe("applied");

      const row = await searchRow(search);
      expect(row, named).toMatchObject({
        status: "discarded",
        item_id: null,
        discard_reason: "invalid_match",
      });
      expectErased(row);
    }
    // Nothing was counted anywhere.
    for (const [id, asked] of [
      [published, 0],
      [written, 0],
      [theirs, 6],
      [candidate, 2],
    ] as const) {
      expect((await itemRow(id)).asked_count, id).toBe(asked);
    }
    expect(await itemsOf(org)).toHaveLength(3);
  });
});

describe("a new question", () => {
  it("becomes a candidate in review, asked once, with the audit event of a creation by the system", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const search = await seedSearch(org);
    const request = await sendNext(org);
    const started = Date.now();

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "new", question: `  ${CLEAN}  `, category: " Hours " }),
      ),
    ).toBe("applied");

    const [made] = await itemsOf(org);
    expect(await itemsOf(org)).toHaveLength(1);
    expect(made).toMatchObject({
      source: "usage",
      created_by_type: "system",
      created_by_id: null,
      archived_at: null,
      revision: 1,
      asked_count: 1,
    });
    expect(made!.last_asked_at!.getTime()).toBeGreaterThanOrEqual(started - 1000);
    const versions = await versionsOf(made!.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      number: 1,
      state: "in_review",
      question: CLEAN,
      question_key: CLEAN_KEY,
      answer: null,
      category: "Hours",
      keywords: [],
      sensitive: false,
      created_by_type: "system",
      created_by_id: null,
      submitted_by_type: "system",
      published_at: null,
    });
    expect(versions[0]!.submitted_at).not.toBeNull();

    const row = await searchRow(search);
    expect(row).toMatchObject({ status: "created", item_id: made!.id, discard_reason: null });
    expectErased(row);

    // The audit event an item creation gets, by the system.
    expect(await auditOf(org)).toEqual([
      {
        entity_type: "faq_item",
        entity_id: made!.id,
        action: "faq.item_created",
        actor_type: "system",
        actor_id: null,
        reason_text: null,
        before_json: null,
        after_json: {
          question: CLEAN,
          answer: null,
          category: "Hours",
          keywords: [],
          sensitive: false,
          source: "usage",
          status: "in_review",
          version_id: versions[0]!.id,
          revision: 1,
        },
      },
    ]);

    // The request keeps the decision, never the question.
    const [closed] = await requestRows(org);
    expect(closed).toMatchObject({ state: "done", result_json: { outcome: "new" } });

    // What a screen reads of the candidate.
    const shown = await readItem(org, made!.id);
    expect(shown).toMatchObject({
      id: made!.id,
      source: "usage",
      status: "in_review",
      pending_state: "in_review",
      revision: 1,
      asked_count: 1,
      archived_at: null,
      published: null,
      pending: {
        state: "in_review",
        question: CLEAN,
        answer: null,
        category: "Hours",
        keywords: [],
        sensitive: false,
        created_by: { type: "system", id: null },
      },
    });
    expect(
      Math.abs(Date.parse(shown.last_asked_at!) - made!.last_asked_at!.getTime()),
    ).toBeLessThan(2);
    expect(shown.pending!.submitted_at).not.toBeNull();
  });

  it("that a candidate already asks is counted on it: two searches do not make two candidates", async () => {
    const org = await seedOrganization();
    const first = await seedSearch(org, `first ${SPOKEN}`, { minutesAgo: 10 });
    const second = await seedSearch(org, `second ${SPOKEN}`, { minutesAgo: 5 });
    const fresh = { outcome: "new", question: CLEAN, category: null };

    const one = await sendNext(org);
    expect(await sync.applyIndexResult(doneResult(one.data, fresh))).toBe("applied");
    // The next one went out by itself, with the new candidate among its candidates.
    const two = await takeTriageRequest();
    const [made] = await itemsOf(org);
    expect(two.data.payload.candidates).toEqual([{ item_id: made!.id, question: CLEAN }]);
    // The harness writes the same question again, differently spaced and cased.
    expect(
      await sync.applyIndexResult(
        doneResult(two.data, { ...fresh, question: CLEAN.toUpperCase().replace(" ", "   ") }),
      ),
    ).toBe("applied");

    expect(await itemsOf(org)).toHaveLength(1);
    expect((await itemRow(made!.id)).asked_count).toBe(2);
    expect(await searchRow(first)).toMatchObject({ status: "created", item_id: made!.id });
    const row = await searchRow(second);
    expect(row).toMatchObject({ status: "matched", item_id: made!.id, discard_reason: null });
    expectErased(row);
    // One creation was recorded, and only one.
    expect((await auditOf(org)).map((event) => event.action)).toEqual(["faq.item_created"]);
  });

  it("that a discarded candidate asks is counted on it, and it stays archived", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const fresh = { outcome: "new", question: CLEAN, category: null };
    await seedSearch(org, SEARCH, { minutesAgo: 10 });
    await sync.applyIndexResult(doneResult((await sendNext(org)).data, fresh));
    const [made] = await itemsOf(org);
    // A person discards the candidate: it is archived.
    const archived = await call(
      "POST",
      orgUrl(org, `/items/${made!.id}/archive`),
      { ...login(org), "idempotency-key": `test-${newId()}` },
      { base_revision: 1 },
    );
    expect(archived.statusCode, archived.body).toBe(200);
    expect((archived.json() as ItemBody).status).toBe("archived");
    const before = await itemRow(made!.id);

    // A customer asks the same again.
    const again = await seedSearch(org);
    const request = await sendNext(org);
    expect(request.data.payload.candidates).toEqual([{ item_id: made!.id, question: CLEAN }]);
    expect(await sync.applyIndexResult(doneResult(request.data, fresh))).toBe("applied");

    expect(await itemsOf(org)).toHaveLength(1);
    const after = await itemRow(made!.id);
    expect(after.asked_count).toBe(2);
    expect(after.archived_at).toEqual(before.archived_at);
    expect(after.revision).toBe(before.revision);
    expect(after.updated_at).toEqual(before.updated_at);
    expect(await searchRow(again)).toMatchObject({ status: "matched", item_id: made!.id });
    // What a screen reads of a discarded candidate.
    expect(await listItems(org, "source=usage&status=archived&sort=asked")).toEqual([
      expect.objectContaining({
        id: made!.id,
        status: "archived",
        source: "usage",
        asked_count: 2,
      }),
    ]);
    expect(await listItems(org, "source=usage")).toEqual([]);
  });

  it("that a published item already asks: discarded, already_exists", async () => {
    const org = await seedOrganization();
    const published = await seedItem(org, { question: CLEAN, source: "form", state: "published" });
    const search = await seedSearch(org);
    const request = await sendNext(org);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "new", question: `${CLEAN} `, category: "Hours" }),
      ),
    ).toBe("applied");

    const row = await searchRow(search);
    expect(row).toMatchObject({
      status: "discarded",
      item_id: null,
      discard_reason: "already_exists",
    });
    expectErased(row);
    expect(await itemsOf(org)).toHaveLength(1);
    expect((await itemRow(published)).asked_count).toBe(0);
    expect(await auditOf(org)).toEqual([]);
  });

  it("for an organization at its item ceiling: discarded, item_limit", async () => {
    const org = await seedOrganization();
    await seedItem(org, { question: "Where are you?", source: "form", state: "published" });
    // An archived item does not count against the ceiling.
    await seedItem(org, {
      question: "Do you have wifi?",
      source: "form",
      state: "discarded",
      archived: true,
    });
    configure("FAQ_MAX_ITEMS_PER_ORGANIZATION", "1");
    const search = await seedSearch(org);
    const request = await sendNext(org);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "new", question: CLEAN, category: null }),
      ),
    ).toBe("applied");

    const row = await searchRow(search);
    expect(row).toMatchObject({ status: "discarded", item_id: null, discard_reason: "item_limit" });
    expectErased(row);
    expect(await itemsOf(org)).toHaveLength(2);

    // With room again, the same question becomes a candidate.
    configure("FAQ_MAX_ITEMS_PER_ORGANIZATION", "2");
    const again = await seedSearch(org);
    await sync.applyIndexResult(
      doneResult((await sendNext(org)).data, { outcome: "new", question: CLEAN, category: null }),
    );
    expect((await searchRow(again)).status).toBe("created");
    expect(await itemsOf(org)).toHaveLength(3);
  });
});

describe("a discard", () => {
  for (const reason of ["not_a_question", "personal_data", "unclear"] as const) {
    it(`for ${reason}: the search is discarded with that reason, and nothing else changes`, async () => {
      const org = await seedOrganization();
      const candidate = await seedItem(org, { question: "Do you accept cards?", asked: 2 });
      const search = await seedSearch(org);
      const request = await sendNext(org);

      expect(
        await sync.applyIndexResult(doneResult(request.data, { outcome: "discard", reason })),
      ).toBe("applied");

      const row = await searchRow(search);
      expect(row).toMatchObject({ status: "discarded", item_id: null, discard_reason: reason });
      expectErased(row);
      expect((await itemRow(candidate)).asked_count).toBe(2);
      expect(await itemsOf(org)).toHaveLength(1);
      expect(await auditOf(org)).toEqual([]);
      const [closed] = await requestRows(org);
      expect(closed).toMatchObject({ state: "done", result_json: { outcome: "discard", reason } });
    });
  }
});

// ----- A triage that does not end done -----

describe("a triage that fails", () => {
  it("keeps the search waiting with its text, and stops at the maximum attempts", async () => {
    const org = await seedOrganization();
    const search = await seedSearch(org);

    expect(await sweep()).toMatchObject({ triage_started: 1 });
    const first = await takeTriageRequest();
    expect(await sync.applyIndexResult(failedResult(first.data, "llm_failed"))).toBe("applied");

    // Still waiting, with its text; and the second attempt went out at once.
    expect(await searchRow(search)).toEqual({
      status: "waiting",
      query_text: SEARCH,
      item_id: null,
      triage_attempts: 2,
      discard_reason: null,
      text_erased_at: null,
    });
    const second = await takeTriageRequest();
    expect(second.data.request_id).not.toBe(first.data.request_id);
    expect(second.data.payload.text).toBe(SEARCH);
    // The handler of the worker process takes the result the same way.
    await worker.handleKnowledgeResult({
      id: "job-1",
      data: failedResult(second.data, "llm_invalid_output"),
    });

    // Two attempts, the default: it is not sent a third time.
    expect(await takeTriageRequests()).toEqual([]);
    expect(await sweep()).toMatchObject({ triage_started: 0, ai_timed_out: 0 });
    expect(await ai.startTriage(org)).toEqual({ started: false, reason: "nothing" });
    expect(await searchRow(search)).toMatchObject({
      status: "waiting",
      query_text: SEARCH,
      triage_attempts: 2,
    });
    expect((await requestRows(org)).map((r) => [r.state, r.error_code])).toEqual([
      ["failed", "llm_failed"],
      ["failed", "llm_invalid_output"],
    ]);

    // It waits for the expiry every search has: a day after it was stored.
    expect(await sweep(25 * 3600)).toMatchObject({ erased: 1, triage_started: 0 });
    expect(await searchRow(search)).toMatchObject({ status: "expired", query_text: null });
  });

  it("a done result that does not fit leaves the search waiting too", async () => {
    const org = await seedOrganization();
    const search = await seedSearch(org);
    const request = await sendNext(org);

    expect(
      await sync.applyIndexResult(doneResult(request.data, { outcome: "new", question: "" })),
    ).toBe("applied");

    const [closed] = await requestRows(org);
    expect(closed).toMatchObject({ state: "failed", error_code: "internal", result_json: null });
    expect(await searchRow(search)).toMatchObject({ status: "waiting", query_text: SEARCH });
    expect(await itemsOf(org)).toEqual([]);
  });

  it("with no result by the deadline: closed by the sweep, sent again in the same run, then no more", async () => {
    const org = await seedOrganization();
    const search = await seedSearch(org);
    const first = await sendNext(org);

    // Not due yet: five minutes after the request.
    expect(await sweep(300)).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    // A little more than the ten minutes it has.
    expect(await sweep(601)).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 1,
      triage_started: 1,
    });
    expect(await searchRow(search)).toMatchObject({
      status: "waiting",
      query_text: SEARCH,
      triage_attempts: 2,
    });
    const second = await takeTriageRequest();
    expect(second.data.request_id).not.toBe(first.data.request_id);

    // The second one gets no result either.
    expect(await sweep(700)).toMatchObject({ ai_timed_out: 1, triage_started: 0 });
    expect((await requestRows(org)).map((r) => [r.state, r.error_code])).toEqual([
      ["failed", "timeout"],
      ["failed", "timeout"],
    ]);
    expect(await takeTriageRequests()).toEqual([]);

    // A result that comes after the deadline changes nothing.
    expect(
      await sync.applyIndexResult(
        doneResult(first.data, { outcome: "discard", reason: "unclear" }),
      ),
    ).toBe("already_closed");
    expect(await searchRow(search)).toMatchObject({
      status: "waiting",
      query_text: SEARCH,
      triage_attempts: 2,
      discard_reason: null,
    });
  });

  it("a search that expired while its triage was on its way is left as it is", async () => {
    const org = await seedOrganization();
    const candidate = await seedItem(org, { question: "Do you accept cards?", asked: 2 });
    // Two hours to answer, and a search that has waited almost a day.
    configure("FAQ_AI_TRIAGE_TIMEOUT_SECONDS", "7200");
    const search = await seedSearch(org, SEARCH, { minutesAgo: 23 * 60 + 50 });
    const request = await sendNext(org);

    expect(await sweep(20 * 60)).toEqual({
      resent: 0,
      failed: 0,
      erased: 1,
      ai_timed_out: 0,
      triage_started: 0,
    });
    const expired = await searchRow(search);
    expect(expired).toMatchObject({ status: "expired", query_text: null });

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "match", item_id: candidate }),
      ),
    ).toBe("applied");

    expect(await searchRow(search)).toEqual(expired);
    expect((await itemRow(candidate)).asked_count).toBe(2);
    expect((await requestRows(org))[0]).toMatchObject({ state: "done" });
  });

  it("a queue that does not take the job: the request is failed with not_queued, and the search waits", async () => {
    const org = await seedOrganization();
    const search = await seedSearch(org);
    // Writes to Redis wait: the job cannot be put on the queue. The pause
    // ends by itself, in case the case does not get to lift it.
    await requestsConnection.call("CLIENT", "PAUSE", "20000", "WRITE");
    let start: AiRequests.TriageStart;
    try {
      start = await ai.startTriage(org);
    } finally {
      await requestsConnection.call("CLIENT", "UNPAUSE");
    }

    const [row] = await requestRows(org);
    expect(start).toEqual({ started: false, reason: "not_queued", request_id: row!.id });
    expect(row).toMatchObject({
      kind: "triage",
      state: "failed",
      error_code: "not_queued",
      result_json: null,
    });
    expect(await searchRow(search)).toMatchObject({
      status: "waiting",
      query_text: SEARCH,
      triage_attempts: 1,
    });

    // The next run sends it again.
    expect(await sweep()).toMatchObject({ triage_started: 1 });
    const rows = await requestRows(org);
    expect(rows.map((r) => r.state)).toEqual(["failed", "queued"]);
    expect((await searchRow(search)).triage_attempts).toBe(2);
    expect(logLines.join("\n")).not.toContain(SPOKEN);
  });
});

// ----- One at a time, and the next after a result -----

describe("one triage in flight per organization", () => {
  it("two starts at once open one request", async () => {
    const org = await seedOrganization();
    const older = await seedSearch(org, `first ${SPOKEN}`, { minutesAgo: 10 });
    const newer = await seedSearch(org, `second ${SPOKEN}`, { minutesAgo: 5 });

    const starts = await Promise.all([ai.startTriage(org), ai.startTriage(org)]);

    expect(starts.filter((start) => start.started)).toHaveLength(1);
    expect(starts.filter((start) => !start.started)).toEqual([
      { started: false, reason: "in_flight" },
    ]);
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeTriageRequests()).toHaveLength(1);
    expect((await searchRow(older)).triage_attempts).toBe(1);
    expect((await searchRow(newer)).triage_attempts).toBe(0);
    // And neither does the sweep while it is on its way.
    expect(await sweep()).toMatchObject({ triage_started: 0 });
    expect(await ai.startTriage(org)).toEqual({ started: false, reason: "in_flight" });
  });

  it("the next one starts right after a result, without waiting for the sweep", async () => {
    const org = await seedOrganization();
    const texts = [`first ${SPOKEN}`, `second ${SPOKEN}`, `third ${SPOKEN}`];
    const searches = [
      await seedSearch(org, texts[0], { minutesAgo: 30 }),
      await seedSearch(org, texts[1], { minutesAgo: 20 }),
      await seedSearch(org, texts[2], { minutesAgo: 10 }),
    ];
    const queued = async () =>
      (await requestRows(org)).filter((row) => row.state === "queued").length;

    // The sweep starts the first one only.
    expect(await sweep()).toMatchObject({ triage_started: 1 });
    expect(await queued()).toBe(1);

    for (const [index, text] of texts.entries()) {
      const request = await takeTriageRequest();
      expect(request.data.payload.text).toBe(text);
      expect(
        await sync.applyIndexResult(
          doneResult(request.data, { outcome: "discard", reason: "not_a_question" }),
        ),
      ).toBe("applied");
      expect((await searchRow(searches[index]!)).status).toBe("discarded");
      // The one after it is already on its way; after the last, none.
      expect(await queued()).toBe(index < 2 ? 1 : 0);
    }

    expect(await takeTriageRequests()).toEqual([]);
    expect(await requestRows(org)).toHaveLength(3);
    expect(await sweep()).toMatchObject({ triage_started: 0 });
  });

  it("the day's limit: past it the searches wait, whoever would start the next", async () => {
    const org = await seedOrganization();
    configure("FAQ_AI_TRIAGE_PER_DAY", "1");
    await seedSearch(org, `first ${SPOKEN}`, { minutesAgo: 10 });
    const second = await seedSearch(org, `second ${SPOKEN}`, { minutesAgo: 5 });

    expect(await sweep()).toMatchObject({ triage_started: 1 });
    const request = await takeTriageRequest();
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { outcome: "discard", reason: "unclear" }),
      ),
    ).toBe("applied");

    // Neither the result nor the sweep starts the second one.
    expect(await takeTriageRequests()).toEqual([]);
    expect(await sweep()).toMatchObject({ triage_started: 0 });
    expect(await ai.startTriage(org)).toEqual({ started: false, reason: "limit" });
    expect(await requestRows(org)).toHaveLength(1);
    expect(await searchRow(second)).toMatchObject({
      status: "waiting",
      query_text: `second ${SPOKEN}`,
      triage_attempts: 0,
    });

    // With room in the limit it goes out.
    configure("FAQ_AI_TRIAGE_PER_DAY", "2");
    expect(await sweep()).toMatchObject({ triage_started: 1 });
    expect((await takeTriageRequest()).data.payload.text).toBe(`second ${SPOKEN}`);
  });

  it("with FAQ_AI_ENABLED off nothing starts, and a search is left untouched", async () => {
    const org = await seedOrganization();
    const search = await seedSearch(org);
    configure("FAQ_AI_ENABLED", "false");

    expect(await sweep()).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    expect(await ai.startTriage(org)).toEqual({ started: false, reason: "disabled" });
    expect(await ai.startDueTriages()).toBe(0);

    expect(await requestRows(org)).toEqual([]);
    expect(await takeTriageRequests()).toEqual([]);
    expect(await searchRow(search)).toMatchObject({
      status: "waiting",
      query_text: SEARCH,
      triage_attempts: 0,
    });

    // Turned on again, the next run takes it.
    configure("FAQ_AI_ENABLED", "true");
    expect(await sweep()).toMatchObject({ triage_started: 1 });
  });

  it("two organizations do not see each other", async () => {
    const one = await seedOrganization();
    const two = await seedOrganization("en-GB");
    const oneCandidate = await seedItem(one, { question: "Do you accept cards?", asked: 3 });
    const twoCandidate = await seedItem(two, { question: "Is there parking?", asked: 5 });
    const oneSearch = await seedSearch(one, `first ${SPOKEN}`);
    const twoSearch = await seedSearch(two, `second ${SPOKEN}`);

    // One run starts one triage for each.
    expect(await sweep()).toMatchObject({ triage_started: 2 });
    const taken = await takeTriageRequests();
    const ofOne = taken.find((request) => request.data.organization_id === one)!;
    const ofTwo = taken.find((request) => request.data.organization_id === two)!;
    expect(taken).toHaveLength(2);
    expect(ofOne.data.payload).toEqual({
      text: `first ${SPOKEN}`,
      locale: "pt-BR",
      candidates: [{ item_id: oneCandidate, question: "Do you accept cards?" }],
    });
    expect(ofTwo.data.payload).toEqual({
      text: `second ${SPOKEN}`,
      locale: "en-GB",
      candidates: [{ item_id: twoCandidate, question: "Is there parking?" }],
    });

    // A match that names the other organization's candidate counts nothing there.
    expect(
      await sync.applyIndexResult(
        doneResult(ofOne.data, { outcome: "match", item_id: twoCandidate }),
      ),
    ).toBe("applied");
    expect(await searchRow(oneSearch)).toMatchObject({
      status: "discarded",
      discard_reason: "invalid_match",
    });
    expect((await itemRow(twoCandidate)).asked_count).toBe(5);
    // The other organization's search is untouched by it.
    expect(await searchRow(twoSearch)).toMatchObject({ status: "waiting", triage_attempts: 1 });

    expect(
      await sync.applyIndexResult(
        doneResult(ofTwo.data, { outcome: "match", item_id: twoCandidate }),
      ),
    ).toBe("applied");
    expect(await searchRow(twoSearch)).toMatchObject({ status: "matched", item_id: twoCandidate });
    expect((await itemRow(twoCandidate)).asked_count).toBe(6);
    expect((await itemRow(oneCandidate)).asked_count).toBe(3);

    // A result that names the wrong organization finds no request.
    const again = await seedSearch(one, `third ${SPOKEN}`);
    const request = await sendNext(one);
    expect(
      await sync.applyIndexResult({
        ...doneResult(request.data, { outcome: "discard", reason: "unclear" }),
        organization_id: two,
      }),
    ).toBe("unknown");
    expect(await searchRow(again)).toMatchObject({ status: "waiting", triage_attempts: 1 });
    expect((await requestRows(one)).map((row) => row.unanswered_id)).toEqual([oneSearch, again]);
    expect((await requestRows(two)).map((row) => row.unanswered_id)).toEqual([twoSearch]);
  });
});

// ----- What the list and the summary show -----

describe("what came from use, in the list and the summary", () => {
  it("the list sorted by asked: the most asked first, then the last asked, then the id", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const unasked = [
      await seedItem(org, { question: "Do you have wifi?", updatedMinutesAgo: 1 }),
      await seedItem(org, { question: "Can I bring my dog?", updatedMinutesAgo: 2 }),
    ].sort();
    const twice = await seedItem(org, {
      question: "Do you sell gift cards?",
      asked: 2,
      lastAskedMinutesAgo: 5,
      updatedMinutesAgo: 3,
    });
    const earlier = await seedItem(org, {
      question: "Do you accept cards?",
      asked: 5,
      lastAskedMinutesAgo: 60,
      updatedMinutesAgo: 4,
    });
    const later = await seedItem(org, {
      question: "Is there parking?",
      state: "draft",
      asked: 5,
      lastAskedMinutesAgo: 10,
      updatedMinutesAgo: 5,
    });
    // Asked more than any, but written by a person: `source` leaves it out.
    const written = await seedItem(org, {
      question: "Where are you?",
      source: "form",
      state: "published",
      asked: 40,
      lastAskedMinutesAgo: 1,
      updatedMinutesAgo: 6,
    });

    const byAsked = await listItems(org, "source=usage&sort=asked");
    expect(byAsked.map((line) => line.id)).toEqual([later, earlier, twice, ...unasked]);
    expect(byAsked.map((line) => line.asked_count)).toEqual([5, 5, 2, 0, 0]);
    expect(byAsked[0]).toMatchObject({
      status: "draft",
      source: "usage",
      question: "Is there parking?",
    });
    expect(byAsked[0]!.last_asked_at).not.toBeNull();
    expect(byAsked[3]!.last_asked_at).toBeNull();

    // Of every source: the one a person wrote comes first.
    expect((await listItems(org, "sort=asked")).map((line) => line.id)[0]).toBe(written);

    // Without `sort`, and with `sort=updated`, the order the list always had.
    const first = await listItems(org, "source=usage");
    expect(first.map((line) => line.question)).toEqual([
      "Do you have wifi?",
      "Can I bring my dog?",
      "Do you sell gift cards?",
      "Do you accept cards?",
      "Is there parking?",
    ]);
    expect(first.map((line) => line.id).sort()).toEqual([...unasked, twice, earlier, later].sort());
    expect(await listItems(org, "source=usage&sort=updated")).toEqual(first);

    // The page counts the same items in either order.
    const paged = await call(
      "GET",
      orgUrl(org, "/items?source=usage&sort=asked&per_page=2"),
      login(org),
    );
    expect((paged.json() as { pagination: unknown }).pagination).toEqual({
      page: 1,
      per_page: 2,
      total: 5,
      total_pages: 3,
    });

    const refused = await call("GET", orgUrl(org, "/items?sort=newest"), login(org));
    expect(refused.statusCode, refused.body).toBe(400);
  });

  it("the summary counts the candidates and the items validated as consistent", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    // Candidates: from use, never published, not archived.
    await seedItem(org, { question: "Do you accept cards?" });
    await seedItem(org, { question: "Is there parking?", state: "draft" });
    // Not candidates: discarded, published, published once, or written by a person.
    await seedItem(org, {
      question: "Do you sell gift cards?",
      state: "discarded",
      archived: true,
    });
    await seedItem(org, {
      question: "Where are you?",
      state: "published",
      validation: "consistent",
    });
    await seedItem(org, { question: "Can I bring my dog?", state: "superseded_then_draft" });
    await seedItem(org, { question: "Do you have wifi?", source: "form" });
    // Validated: a published version whose last validation found nothing.
    await seedItem(org, {
      question: "What are your opening hours?",
      source: "form",
      state: "published",
      validation: "consistent",
    });
    // Not validated: findings, never validated, or a draft that was.
    await seedItem(org, {
      question: "Do you deliver?",
      source: "form",
      state: "published",
      validation: "findings",
    });
    await seedItem(org, { question: "Do you take cash?", source: "form", state: "published" });
    await seedItem(org, {
      question: "Is there a waiting list?",
      source: "form",
      state: "draft",
      validation: "consistent",
    });
    await seedSearch(org);

    const res = await call("GET", orgUrl(org, "/summary"), login(org));

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      draft: 3,
      in_review: 2,
      published: 4,
      archived: 1,
      with_pending_change: 0,
      pending_in_review: 2,
      index_pending: 0,
      index_failed: 0,
      unanswered_waiting: 1,
      usage_candidates: 2,
      validated: 2,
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
  });

  it("a search that was triaged leaves the count of the ones that wait, and adds a candidate", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedSearch(org);
    const summary = async () =>
      (await call("GET", orgUrl(org, "/summary"), login(org))).json() as Record<string, number>;
    expect(await summary()).toMatchObject({ unanswered_waiting: 1, usage_candidates: 0 });

    await sync.applyIndexResult(
      doneResult((await sendNext(org)).data, { outcome: "new", question: CLEAN, category: null }),
    );

    expect(await summary()).toMatchObject({
      unanswered_waiting: 0,
      usage_candidates: 1,
      in_review: 1,
      validated: 0,
    });
  });
});

// ----- No text where it does not belong -----

describe("the customer's text", () => {
  it("is on the job only: not on a request, not in a log line, not in an audit event, not in an item", async () => {
    const org = await seedOrganization();
    const candidate = await seedItem(org, { question: "Do you accept cards?", asked: 1 });
    const results: Array<Record<string, unknown>> = [
      { outcome: "new", question: CLEAN, category: "Hours" },
      { outcome: "new", question: CLEAN, category: null },
      { outcome: "match", item_id: candidate },
      { outcome: "match", item_id: newId() },
      { outcome: "discard", reason: "personal_data" },
    ];
    for (let n = 0; n < results.length; n++) {
      await seedSearch(org, `search ${n} ${SPOKEN}`, { minutesAgo: 60 - n });
    }
    // One more gets no usable result, and one fails.
    await seedSearch(org, `search unfit ${SPOKEN}`, { minutesAgo: 20 });
    logLines.length = 0;

    expect(await sweep()).toMatchObject({ triage_started: 1 });
    const carried: string[] = [];
    for (const result of results) {
      const request = await takeTriageRequest();
      carried.push(JSON.stringify(request.data));
      expect(await sync.applyIndexResult(doneResult(request.data, result))).toBe("applied");
    }
    // The last search: a result outside the contract, a failure, then the deadline.
    const unfit = await takeTriageRequest();
    carried.push(JSON.stringify(unfit.data));
    await sync.applyIndexResult(
      doneResult(unfit.data, { outcome: "new", question: `${"q".repeat(500)}${SPOKEN}` }),
    );
    const retried = await takeTriageRequest();
    await sync.applyIndexResult(failedResult(retried.data, "llm_failed"));
    await sync.applyIndexResult(
      doneResult(retried.data, { outcome: "discard", reason: "unclear" }),
    );
    await sweep(601);

    // The job is where the text goes.
    for (const job of carried) expect(job).toContain(SPOKEN);

    // No request row carries it, nor the question the harness wrote.
    const requestsText = await tableText("faq_ai_requests");
    expect((await requestRows(org)).length).toBeGreaterThanOrEqual(7);
    expect(requestsText).not.toContain(SPOKEN);
    expect(requestsText).not.toContain(CLEANED);
    expect(requestsText).not.toContain("Sundays");

    // The searches that were triaged lost it; the one that still waits keeps it, there only.
    const waiting = await pool.query<{ status: string; query_text: string | null }>(
      `SELECT status, query_text FROM faq_unanswered WHERE organization_id = $1`,
      [org],
    );
    for (const row of waiting.rows) {
      expect(row.query_text === null, row.status).toBe(row.status !== "waiting");
    }
    expect(waiting.rows.filter((row) => row.status === "waiting")).toHaveLength(1);

    // The clean question is the organization's content: in the item and its audit event.
    const auditText = await tableText("audit_events");
    expect(auditText).toContain(CLEANED);
    expect(auditText).not.toContain(SPOKEN);
    const items = await pool.query<{ row: string }>(
      `SELECT row_to_json(v)::text AS row FROM faq_item_versions v WHERE v.organization_id = $1`,
      [org],
    );
    const itemsText = items.rows.map((r) => r.row).join("\n");
    expect(itemsText).toContain(CLEANED);
    expect(itemsText).not.toContain(SPOKEN);

    // And no log line carries either text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(SPOKEN);
    expect(logged).not.toContain(CLEANED);
    expect(logged).not.toContain("Sundays");
    // What the lines do say: ids, the outcome and what became of the search.
    const ended = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["msg"] === "faq ai: a request ended" && line["state"] === "done");
    expect(
      ended.map((line) => [line["outcome"], line["unanswered_status"], line["reason"]]),
    ).toEqual([
      ["new", "created", undefined],
      ["new", "matched", undefined],
      ["match", "matched", undefined],
      ["match", "discarded", "invalid_match"],
      ["discard", "discarded", "personal_data"],
    ]);
  });
});
