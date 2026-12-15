/**
 * Integration test — the FAQ requests that call a language model on the
 * harness (harness contract 1.4.0), against a real Postgres and a real Redis:
 *
 *   POST …/faq/ai/suggest-answer            (organization and staff)  → 202
 *   POST …/faq/items/{item_id}/validate     (organization and staff)  → 202
 *   GET  …/faq/ai/requests/{request_id}     (organization and staff)  → 200
 *   the harness's result                    → the request, and the version
 *   the sweep                               → `timeout` at the deadline
 *
 * There is no harness here. The test stands in its place: it reads the
 * requests queue itself (`takeAiRequests`), and hands the results to
 * `applyIndexResult` as the worker process would. The deadline runs through
 * `runFaqSweep` with a clock the test moves forward.
 *
 * Callers, made the real way: a Bevox login through its test seam
 * (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true, as `test_clerk_user`, whose `users` row a
 * case inserts with the role under test); a partner's person, with an access
 * token obtained by a grant and its redeem; a partner key, issued at run
 * time; and staff accounts that log in through the staff session route. No
 * key or token is written in this file; the secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user, partner
 * row and Redis key is removed and the environment restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries a text. `ASKED` stands for what a
 * request is about (a question, an answer, instructions, a service): it must
 * never be in a request row, a log line or an audit event. `ANSWERED` stands
 * for what a result says: it is kept on the request and the version, and must
 * never be in a log line.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-ai-requests.test.ts
 */
import { Queue } from "bullmq";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type { KnowledgeRequest } from "@/integration/knowledge-messages.schema.js";
import type * as IndexSync from "@/modules/faq/index-sync.js";
import type * as IndexWorker from "@/modules/faq/index-worker.js";
import type * as AgentProfiles from "@/modules/orchestration/agent-profiles.js";
import type * as Partners from "@/modules/partners/service.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const LOGIN_CLERK_USER = "test_clerk_user";
const STAFF_PASSWORD = "correct horse battery staple";
const REASON = "Example reason";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

/** In everything a request is about: never in a request row, a log line or an audit event. */
const ASKED = "ASKED-delivery-area-4c1b";
/** In everything a result says: kept on the request and the version, never in a log line. */
const ANSWERED = "ANSWERED-saturdays-8e2f";

const QUESTION = `Do you deliver on weekends? ${ASKED}`;
const ANSWER = `We deliver on Saturdays. ${ASKED}`;
const INSTRUCTIONS = `Be brief and kind. ${ASKED}`;
const SUGGESTION = `Yes, on Saturdays until noon. ${ANSWERED}`;
const EXPLANATION = `The published item says there is no delivery. ${ANSWERED}`;

const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_INDEX_RETRY_SECONDS",
  "FAQ_INDEX_MAX_ATTEMPTS",
  "FAQ_UNANSWERED_TEXT_HOURS",
  "FAQ_AI_ENABLED",
  "FAQ_AI_SUGGEST_PER_MINUTE",
  "FAQ_AI_VALIDATE_PER_MINUTE",
  "FAQ_AI_REQUEST_TIMEOUT_SECONDS",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;

interface ValidationBody {
  state: string;
  compared: number;
  findings: Array<{ type: string; item_id: string; explanation: string }>;
  validated_at: string;
}
interface FaqVersionBody {
  id: string;
  state: string;
  question: string;
  answer: string | null;
  updated_at: string;
  validation: ValidationBody | null;
}
interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  updated_at: string;
  published: FaqVersionBody | null;
  pending: FaqVersionBody | null;
}
interface AiRequestBody {
  id: string;
  kind: string;
  state: string;
  item_id: string | null;
  version_id: string | null;
  result: Record<string, unknown> | null;
  error_code: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cost_usd_micros: number | null;
    model: string;
  } | null;
  created_at: string;
  deadline_at: string;
  finished_at: string | null;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
/** A row of `faq_ai_requests`, as the driver of the test's own pool hands it. */
interface RequestRow {
  id: string;
  organization_id: string;
  kind: string;
  state: string;
  requested_by_type: string;
  requested_by_id: string | null;
  item_id: string | null;
  version_id: string | null;
  version_updated_at: Date | null;
  unanswered_id: string | null;
  result_json: Record<string, unknown> | null;
  error_code: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd_micros: string | null;
  model: string | null;
  deadline_at: Date;
  created_at: Date;
  finished_at: Date | null;
}
interface VersionRow {
  state: string;
  validation_state: string | null;
  validation_json: Record<string, unknown> | null;
  validated_at: Date | null;
  validation_request_id: string | null;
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
let pool: pg.Pool;
let app: FastifyInstance;
let sync: typeof IndexSync;
let worker: typeof IndexWorker;
let partners: typeof Partners;
let profiles: typeof AgentProfiles;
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
  // Verbose, so the check that no line carries a text sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";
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

  sync = await import("@/modules/faq/index-sync.js");
  worker = await import("@/modules/faq/index-worker.js");
  partners = await import("@/modules/partners/service.js");
  profiles = await import("@/modules/orchestration/agent-profiles.js");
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

afterEach(async () => {
  await pool.query(`DELETE FROM faq_ai_requests`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM services`);
  await pool.query(`DELETE FROM agent_profiles`);
  await pool.query(`DELETE FROM agent_configs`);
  await pool.query(`DELETE FROM users`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM embed_grants`);
  await pool.query(`DELETE FROM partner_people`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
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
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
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

/** The organization's own text for its agent. */
async function seedAgentText(organizationId: string, text: string): Promise<void> {
  await pool.query(`INSERT INTO agent_configs (organization_id, system_prompt) VALUES ($1,$2)`, [
    organizationId,
    text,
  ]);
}

async function seedService(
  organizationId: string,
  v: { name: string; minutes: number; price: string | null; active?: boolean },
): Promise<void> {
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, price_amount, currency,
                           is_active)
     VALUES ($1,$2,$3,$4,$5,'BRL',$6)`,
    [newId(), organizationId, v.name, v.minutes, v.price, v.active ?? true],
  );
}

interface PartnerSetup {
  partnerId: string;
  key: string;
  prefix: string;
}

/** A partner with one key, issued now, owning the organizations. */
async function partnerOwning(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await partners.linkOrganization(partner.id, id, CLI);
  return { partnerId: partner.id, key: issued.key, prefix: issued.prefix };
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
): Promise<{ token: string; personId: string }> {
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
  return { token: body.access_token, personId: body.person.id };
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const staff = (role: StaffRole) => bearer(tokens[role]);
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

/** An organization write, with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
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

function requestOf(res: LightMyRequestResponse, status = 202): AiRequestBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as AiRequestBody;
}

/** An item created by the login, a draft. */
async function createItem(
  organizationId: string,
  body: Record<string, unknown> = { question: QUESTION, answer: ANSWER },
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", orgUrl(organizationId, "/items"), login(organizationId), body),
    201,
  );
}

async function transition(
  organizationId: string,
  item: FaqItemBody,
  action: string,
): Promise<FaqItemBody> {
  return itemOf(
    await write(
      "POST",
      orgUrl(organizationId, `/items/${item.id}/${action}`),
      login(organizationId),
      {
        base_revision: item.revision,
      },
    ),
  );
}

async function save(
  organizationId: string,
  item: FaqItemBody,
  fields: Record<string, unknown>,
): Promise<FaqItemBody> {
  return itemOf(
    await write("PATCH", orgUrl(organizationId, `/items/${item.id}`), login(organizationId), {
      base_revision: item.revision,
      ...fields,
    }),
  );
}

async function readItem(organizationId: string, itemId: string): Promise<FaqItemBody> {
  return itemOf(
    await call("GET", orgUrl(organizationId, `/items/${itemId}`), login(organizationId)),
  );
}

/** Asks for a suggestion as the login. */
function suggest(
  organizationId: string,
  body: Record<string, unknown> = { question: QUESTION },
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, "/ai/suggest-answer"), login(organizationId), body);
}

/** Asks for the validation of an item as the login, with no body. */
function validate(organizationId: string, itemId: string): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, `/items/${itemId}/validate`), login(organizationId));
}

async function readRequest(organizationId: string, requestId: string): Promise<AiRequestBody> {
  return requestOf(
    await call("GET", orgUrl(organizationId, `/ai/requests/${requestId}`), login(organizationId)),
    200,
  );
}

async function requestRows(organizationId: string): Promise<RequestRow[]> {
  const res = await pool.query<RequestRow>(
    `SELECT * FROM faq_ai_requests WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function requestRow(requestId: string): Promise<RequestRow> {
  const res = await pool.query<RequestRow>(`SELECT * FROM faq_ai_requests WHERE id = $1`, [
    requestId,
  ]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function versionRow(versionId: string): Promise<VersionRow> {
  const res = await pool.query<VersionRow>(
    `SELECT state, validation_state, validation_json, validated_at, validation_request_id,
            updated_at
       FROM faq_item_versions WHERE id = $1`,
    [versionId],
  );
  return res.rows[0]!;
}

async function auditCount(organizationId: string): Promise<number> {
  const res = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM audit_events WHERE organization_id = $1`,
    [organizationId],
  );
  return Number(res.rows[0]!.n);
}

/**
 * The requests that call a model the harness would find on the queue, oldest
 * first, each one checked against the contract. Every job is taken off the
 * queue, the ones of the search copy included.
 */
async function takeAiRequests(): Promise<QueuedRequest[]> {
  const jobs = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedRequest[] = [];
  for (const job of jobs) {
    if (job.name.startsWith("ai.")) {
      taken.push({
        name: job.name,
        jobId: job.id,
        opts: job.opts as Record<string, unknown>,
        data: checkRequest(job.data),
      });
    }
    await job.remove();
  }
  return taken;
}

/** The one request that calls a model on the queue. */
async function takeAiRequest(): Promise<QueuedRequest> {
  const taken = await takeAiRequests();
  expect(taken.map((r) => r.name)).toHaveLength(1);
  return taken[0]!;
}

const USAGE = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "example/model",
};

/** The result the harness sends for a request it finished. */
function doneResult(
  request: KnowledgeRequest,
  result: Record<string, unknown>,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result,
    usage: USAGE,
    ...over,
  };
}

function failedResult(request: KnowledgeRequest, code: string): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "failed",
    error: { code, message: "The request could not be carried out." },
    usage: { ...USAGE, cost_usd_micros: null },
  };
}

function suggestionResult(usedItemId: string): Record<string, unknown> {
  return {
    suggestion: SUGGESTION,
    missing: [`The delivery fee ${ANSWERED}`],
    used_item_ids: [usedItemId],
    compared: 4,
  };
}

function findingsResult(aboutItemId: string): Record<string, unknown> {
  return {
    verdict: "findings",
    compared: 3,
    findings: [{ type: "contradiction", item_id: aboutItemId, explanation: EXPLANATION }],
  };
}

const CONSISTENT = { verdict: "consistent", compared: 2, findings: [] };

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ----- Asking for a suggestion -----

describe("asking for a suggestion", () => {
  it("a login with the role operator: 202 with the request, a queued row and its job", async () => {
    const org = await seedOrganization("en-GB");
    const userId = await seedLogin(org, "operator");
    await seedAgentText(org, INSTRUCTIONS);
    await seedService(org, { name: `Cut ${ASKED}`, minutes: 30, price: "45.50" });
    await seedService(org, { name: "Evaluation", minutes: 15, price: null });
    await seedService(org, { name: "Retired service", minutes: 60, price: "10.00", active: false });

    const res = await suggest(org, { question: `  ${QUESTION}  `, category: "Delivery" });

    const body = requestOf(res);
    expect(body).toMatchObject({
      kind: "suggest_answer",
      state: "queued",
      item_id: null,
      version_id: null,
      result: null,
      error_code: null,
      usage: null,
      finished_at: null,
    });
    // Two minutes to answer, by default.
    expect(Date.parse(body.deadline_at) - Date.parse(body.created_at)).toBe(120_000);

    const [row] = await requestRows(org);
    expect(row).toMatchObject({
      id: body.id,
      organization_id: org,
      kind: "suggest_answer",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: null,
      version_id: null,
      version_updated_at: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      finished_at: null,
    });

    const request = await takeAiRequest();
    expect(request.name).toBe("ai.suggest_answer");
    expect(request.jobId).toBe(body.id);
    expect(request.data).toEqual({
      request_id: body.id,
      organization_id: org,
      kind: "ai.suggest_answer",
      payload: {
        question: QUESTION,
        category: "Delivery",
        locale: "en-GB",
        instructions: INSTRUCTIONS,
        // The active ones, by name; a price as a number, or null.
        services: [
          { name: `Cut ${ASKED}`, duration_minutes: 30, price_amount: 45.5, currency: "BRL" },
          { name: "Evaluation", duration_minutes: 15, price_amount: null, currency: "BRL" },
        ],
      },
    });
    // Tried twice, soon; the job carries the organization's text and is kept one hour.
    expect(request.opts).toMatchObject({
      attempts: 2,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });

    // Whoever asked reads the request while it waits.
    expect(await readRequest(org, body.id)).toEqual(body);
  });

  it("carries the profile of the default route when the organization has profiles", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedAgentText(org, "The organization's own text, not used here.");
    await profiles.applyAgentProfiles(org, {
      agents: {
        reception: { system_prompt: INSTRUCTIONS, tools: ["search-faq"] },
        booking: { system_prompt: "You book appointments.", tools: ["search-faq"] },
      },
      routing: { default: "reception", scheduling: "booking" },
    });

    requestOf(await suggest(org));

    expect((await takeAiRequest()).data.payload).toMatchObject({
      instructions: INSTRUCTIONS,
      locale: "pt-BR",
      category: null,
      services: [],
    });
  });

  it("an organization with no text for its agent sends empty instructions, and creates none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");

    requestOf(await suggest(org));

    expect((await takeAiRequest()).data.payload).toMatchObject({ instructions: "" });
    const configs = await pool.query(`SELECT 1 FROM agent_configs WHERE organization_id = $1`, [
      org,
    ]);
    expect(configs.rows).toHaveLength(0);
  });

  it("a partner key and a partner's person ask; each is recorded as who it is", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["faq"]);

    const byKey = requestOf(
      await write("POST", orgUrl(org, "/ai/suggest-answer"), bearer(p.key), { question: QUESTION }),
    );
    const byPerson = requestOf(
      await write("POST", orgUrl(org, "/ai/suggest-answer"), bearer(person.token), {
        question: QUESTION,
      }),
    );

    expect(await requestRow(byKey.id)).toMatchObject({
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });
    expect(await requestRow(byPerson.id)).toMatchObject({
      requested_by_type: "partner_person",
      requested_by_id: person.personId,
    });
    // Each reads the request of the other: it is the organization's.
    expect(
      requestOf(
        await call("GET", orgUrl(org, `/ai/requests/${byKey.id}`), bearer(person.token)),
        200,
      ).id,
    ).toBe(byKey.id);
    expect(
      requestOf(await call("GET", orgUrl(org, `/ai/requests/${byPerson.id}`), bearer(p.key)), 200)
        .id,
    ).toBe(byPerson.id);
    // Never a key or its prefix on a row.
    const storedRows = JSON.stringify(await requestRows(org));
    expect(storedRows).not.toContain(p.key);
    expect(storedRows).not.toContain(p.prefix);
  });

  it("staff admin and support ask without a reason; the row records the staff account", async () => {
    const org = await seedOrganization();

    for (const role of ["admin", "support"] as const) {
      const body = requestOf(
        await call("POST", staffUrl(org, "/ai/suggest-answer"), staff(role), {
          question: QUESTION,
        }),
      );
      expect(await requestRow(body.id)).toMatchObject({
        kind: "suggest_answer",
        state: "queued",
        requested_by_type: "staff",
        requested_by_id: staffIds[role],
      });
    }
    expect(await takeAiRequests()).toHaveLength(2);

    // A reason is an unknown field here, refused as any other.
    const withReason = await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("admin"), {
      question: QUESTION,
      reason: REASON,
    });
    expect(withReason.statusCode, withReason.body).toBe(400);
    expect(errorOf(withReason).code).toBe("INVALID_INPUT");
    expect(await requestRows(org)).toHaveLength(2);
    // Asking changes nothing of the organization's content: nothing is in its audit trail.
    expect(await auditCount(org)).toBe(0);
  });

  it("the observer is refused both requests, and reads a request", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await createItem(org);
    const asked = requestOf(
      await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("admin"), {
        question: QUESTION,
      }),
    );

    const suggested = await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("observer"), {
      question: QUESTION,
    });
    const validated = await call(
      "POST",
      staffUrl(org, `/items/${item.id}/validate`),
      staff("observer"),
    );
    for (const res of [suggested, validated]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
    }
    expect(await requestRows(org)).toHaveLength(1);

    for (const role of ["admin", "support", "observer"] as const) {
      const read = await call("GET", staffUrl(org, `/ai/requests/${asked.id}`), staff(role));
      expect(requestOf(read, 200).id, role).toBe(asked.id);
    }
  });

  it("a role below operator, and a person without the faq module, are refused", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "professional_viewer");
    const p = await partnerOwning(org);
    const outsider = await personOf(p, org, "owner", ["agenda"]);
    const itemId = newId();
    const requestId = newId();

    for (const headers of [login(org), bearer(outsider.token)]) {
      const refused = [
        await write("POST", orgUrl(org, "/ai/suggest-answer"), headers, { question: QUESTION }),
        await write("POST", orgUrl(org, `/items/${itemId}/validate`), headers),
        await call("GET", orgUrl(org, `/ai/requests/${requestId}`), headers),
      ];
      for (const res of refused) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }
    expect(errorOf(await suggest(org)).details).toMatchObject({ required_role: "operator" });
    expect(await requestRows(org)).toHaveLength(0);
    expect(await takeAiRequests()).toEqual([]);
  });

  it("is a write of the organization: it needs its Idempotency-Key, and a repeated key answers the same request", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");

    const withoutKey = await call("POST", orgUrl(org, "/ai/suggest-answer"), login(org), {
      question: QUESTION,
    });
    expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    expect(await requestRows(org)).toHaveLength(0);

    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const first = requestOf(
      await call("POST", orgUrl(org, "/ai/suggest-answer"), headers, { question: QUESTION }),
    );
    const again = requestOf(
      await call("POST", orgUrl(org, "/ai/suggest-answer"), headers, { question: QUESTION }),
    );
    expect(again.id).toBe(first.id);
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeAiRequests()).toHaveLength(1);
  });

  it("refuses a body that does not fit, and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    for (const body of [
      {},
      { question: "   " },
      { question: "q".repeat(501) },
      { question: QUESTION, category: "c".repeat(81) },
      { question: QUESTION, item_id: "not-a-uuid" },
      { question: QUESTION, answer: ANSWER },
    ]) {
      const res = await suggest(org, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await requestRows(org)).toHaveLength(0);
  });
});

// ----- Asking for a validation -----

describe("asking for a validation", () => {
  it("validates the pending version, and keeps the time it was last changed", async () => {
    const org = await seedOrganization("en-GB");
    const userId = await seedLogin(org, "admin");
    const published = await transition(
      org,
      await createItem(org, {
        question: QUESTION,
        answer: ANSWER,
        category: "Delivery",
        keywords: ["delivery", "weekend"],
        sensitive: true,
      }),
      "publish",
    );
    const edited = await save(org, published, { answer: `We deliver every day. ${ASKED}` });
    await takeAiRequests();

    const body = requestOf(await validate(org, edited.id));

    expect(body).toMatchObject({
      kind: "validate",
      state: "queued",
      item_id: edited.id,
      // The change being edited, not what is published.
      version_id: edited.pending!.id,
      result: null,
    });
    const request = await takeAiRequest();
    expect(request.name).toBe("ai.validate");
    expect(request.jobId).toBe(body.id);
    expect(request.data).toEqual({
      request_id: body.id,
      organization_id: org,
      kind: "ai.validate",
      payload: {
        item_id: edited.id,
        version_id: edited.pending!.id,
        question: QUESTION,
        answer: `We deliver every day. ${ASKED}`,
        category: "Delivery",
        keywords: ["delivery", "weekend"],
        sensitive: true,
        locale: "en-GB",
      },
    });
    expect(request.opts).toMatchObject({ attempts: 2, removeOnFail: { age: 3600 } });

    expect(await requestRow(body.id)).toMatchObject({
      kind: "validate",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: edited.id,
      version_id: edited.pending!.id,
    });
    // To the microsecond: the two are compared inside the database.
    const same = await pool.query<{ same: boolean }>(
      `SELECT r.version_updated_at = v.updated_at AS same
         FROM faq_ai_requests r JOIN faq_item_versions v ON v.id = r.version_id
        WHERE r.id = $1`,
      [body.id],
    );
    expect(same.rows).toEqual([{ same: true }]);

    // Asking is not a write to the item.
    const after = await readItem(org, edited.id);
    expect(after.revision).toBe(edited.revision);
    expect(after.updated_at).toBe(edited.updated_at);
  });

  it("with no pending version, validates the published one; a draft never published, its draft", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await transition(org, await createItem(org), "publish");
    const draft = await createItem(org, { question: `Do you take cards? ${ASKED}` });
    await takeAiRequests();

    const ofPublished = requestOf(await validate(org, published.id));
    const ofDraft = requestOf(await validate(org, draft.id));

    expect(ofPublished.version_id).toBe(published.published!.id);
    expect(ofDraft.version_id).toBe(draft.pending!.id);
    const [first, second] = await takeAiRequests();
    expect(first!.data.payload).toMatchObject({ version_id: published.published!.id });
    // A draft without an answer travels with none.
    expect(second!.data.payload).toMatchObject({
      version_id: draft.pending!.id,
      answer: null,
      category: null,
      keywords: [],
      locale: "pt-BR",
    });
  });

  it("an archived item is refused: 409 FAQ_INVALID_STATE, and nothing is written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const archived = await transition(org, await createItem(org), "archive");

    const res = await validate(org, archived.id);

    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { item_id: archived.id, action: "validate", status: "archived" },
    });
    expect(await requestRows(org)).toHaveLength(0);
  });

  it("takes no field, and as staff no reason either", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org);

    for (const body of [{ base_revision: item.revision }, { reason: REASON }]) {
      const asLogin = await write(
        "POST",
        orgUrl(org, `/items/${item.id}/validate`),
        login(org),
        body,
      );
      expect(asLogin.statusCode, asLogin.body).toBe(400);
      const asStaff = await call(
        "POST",
        staffUrl(org, `/items/${item.id}/validate`),
        staff("admin"),
        body,
      );
      expect(asStaff.statusCode, asStaff.body).toBe(400);
    }
    expect(await requestRows(org)).toHaveLength(0);

    // An empty body and no body at all are both accepted.
    requestOf(await write("POST", orgUrl(org, `/items/${item.id}/validate`), login(org), {}));
    const byStaff = requestOf(
      await call("POST", staffUrl(org, `/items/${item.id}/validate`), staff("support")),
    );
    expect(await requestRow(byStaff.id)).toMatchObject({
      kind: "validate",
      requested_by_type: "staff",
      requested_by_id: staffIds.support,
      item_id: item.id,
    });
  });
});

// ----- Another organization's -----

describe("another organization's item and request", () => {
  it("are not found, exactly as ones that do not exist", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const theirItem = itemOf(
      await call("POST", staffUrl(other, "/items"), staff("admin"), {
        question: QUESTION,
        reason: REASON,
      }),
      201,
    );
    const theirRequest = requestOf(
      await call("POST", staffUrl(other, "/ai/suggest-answer"), staff("admin"), {
        question: QUESTION,
      }),
    );
    const unknown = newId();

    for (const itemId of [theirItem.id, unknown]) {
      const suggested = await suggest(org, { question: QUESTION, item_id: itemId });
      expect(suggested.statusCode, suggested.body).toBe(404);
      expect(errorOf(suggested).code).toBe("NOT_FOUND");
      const validated = await validate(org, itemId);
      expect(validated.statusCode, validated.body).toBe(404);
      expect(errorOf(validated).code).toBe("NOT_FOUND");
    }
    expect(await requestRows(org)).toHaveLength(0);

    const theirs = await call("GET", orgUrl(org, `/ai/requests/${theirRequest.id}`), login(org));
    const none = await call("GET", orgUrl(org, `/ai/requests/${unknown}`), login(org));
    expect(theirs.statusCode, theirs.body).toBe(404);
    expect(none.statusCode, none.body).toBe(404);
    expect(errorOf(theirs).message.replace(theirRequest.id, "")).toBe(
      errorOf(none).message.replace(unknown, ""),
    );
    // The staff reads it under its own organization only.
    const wrongOrganization = await call(
      "GET",
      staffUrl(org, `/ai/requests/${theirRequest.id}`),
      staff("admin"),
    );
    expect(wrongOrganization.statusCode).toBe(404);
    const notAnId = await call("GET", orgUrl(org, "/ai/requests/not-a-uuid"), login(org));
    expect(notAnId.statusCode).toBe(400);
  });

  it("an item of the organization goes on the suggestion's row", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org);

    const body = requestOf(await suggest(org, { question: QUESTION, item_id: item.id }));

    expect(body).toMatchObject({ item_id: item.id, version_id: null });
    expect(await requestRow(body.id)).toMatchObject({ item_id: item.id, version_id: null });
  });
});

// ----- The limit -----

describe("the limit of a kind", () => {
  it("answers 429 with Retry-After past it, writes no row, and lets the next minute through", async () => {
    configure("FAQ_AI_SUGGEST_PER_MINUTE", "2");
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await createItem(org);

    requestOf(await suggest(org));
    requestOf(await suggest(org));
    const refused = await suggest(org);

    expect(refused.statusCode, refused.body).toBe(429);
    const error = errorOf(refused);
    expect(error).toMatchObject({
      code: "RATE_LIMITED",
      details: { scope: "faq-ai-suggest-answer" },
    });
    const seconds = error.details!["retry_after_seconds"] as number;
    expect(Number.isInteger(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(60);
    expect(refused.headers["retry-after"]).toBe(String(seconds));
    // A refused request is not counted, and nothing of it is queued.
    expect(await requestRows(org)).toHaveLength(2);
    expect(await takeAiRequests()).toHaveLength(2);

    // The staff is under the organization's limit too.
    const asStaff = await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("admin"), {
      question: QUESTION,
    });
    expect(asStaff.statusCode, asStaff.body).toBe(429);
    expect(asStaff.headers["retry-after"]).toBeDefined();

    // Validations have their own limit, and another organization its own count.
    requestOf(await validate(org, item.id));
    requestOf(
      await call("POST", staffUrl(other, "/ai/suggest-answer"), staff("admin"), {
        question: QUESTION,
      }),
    );

    // A minute later the two have left the window.
    await pool.query(
      `UPDATE faq_ai_requests SET created_at = created_at - interval '61 seconds'
        WHERE organization_id = $1 AND kind = 'suggest_answer'`,
      [org],
    );
    requestOf(await suggest(org));
    expect((await requestRows(org)).filter((r) => r.kind === "suggest_answer")).toHaveLength(3);
  });

  it("says how long until the oldest request leaves the window", async () => {
    configure("FAQ_AI_VALIDATE_PER_MINUTE", "1");
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org);
    const first = requestOf(await validate(org, item.id));
    await pool.query(
      `UPDATE faq_ai_requests SET created_at = created_at - interval '40 seconds' WHERE id = $1`,
      [first.id],
    );

    const refused = await validate(org, item.id);

    expect(refused.statusCode, refused.body).toBe(429);
    const seconds = errorOf(refused).details!["retry_after_seconds"] as number;
    // Twenty seconds are left, give or take the time the test itself took.
    expect(seconds).toBeGreaterThanOrEqual(15);
    expect(seconds).toBeLessThanOrEqual(20);
    expect(errorOf(refused).details).toMatchObject({ scope: "faq-ai-validate" });
  });
});

// ----- Turned off, and the queue down -----

describe("the requests turned off", () => {
  it("answers 503 FAQ_AI_DISABLED to both, writes nothing, and still reads an older request", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org);
    const older = requestOf(await suggest(org));
    await takeAiRequests();
    configure("FAQ_AI_ENABLED", "false");

    const refused = [
      await suggest(org),
      await validate(org, item.id),
      await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("admin"), {
        question: QUESTION,
      }),
      await call("POST", staffUrl(org, `/items/${item.id}/validate`), staff("admin")),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(503);
      expect(errorOf(res).code).toBe("FAQ_AI_DISABLED");
    }
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeAiRequests()).toEqual([]);
    expect((await readRequest(org, older.id)).state).toBe("queued");
  });

  it("does not depend on the synchronization of the search copy", async () => {
    configure("FAQ_INDEX_ENABLED", "false");
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    requestOf(await suggest(org));
    expect(await takeAiRequests()).toHaveLength(1);
  });
});

describe("a queue that does not answer", () => {
  it("answers 502, leaves the row failed with not_queued, and a job that arrives late changes nothing", async () => {
    const org = await seedOrganization();
    // Writes to Redis wait: the job cannot be put on the queue. The pause
    // ends by itself, in case the case does not get to lift it.
    await requestsConnection.call("CLIENT", "PAUSE", "20000", "WRITE");
    let res: LightMyRequestResponse;
    const started = Date.now();
    try {
      // As staff: nothing on the way to the route writes to Redis.
      res = await call("POST", staffUrl(org, "/ai/suggest-answer"), staff("admin"), {
        question: QUESTION,
      });
    } finally {
      await requestsConnection.call("CLIENT", "UNPAUSE");
    }

    // The route waited for the queue about two seconds, not for the pause.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(res.statusCode, res.body).toBe(502);
    const [row] = await requestRows(org);
    expect(errorOf(res)).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { dependency: "knowledge_requests_queue", request_id: row!.id },
    });
    expect(row).toMatchObject({
      kind: "suggest_answer",
      state: "failed",
      error_code: "not_queued",
      result_json: null,
    });
    expect(row!.finished_at).not.toBeNull();
    const read = requestOf(
      await call("GET", staffUrl(org, `/ai/requests/${row!.id}`), staff("observer")),
      200,
    );
    expect(read).toMatchObject({ state: "failed", error_code: "not_queued", result: null });

    // The job given up on reaches the queue once Redis answers again; its
    // result finds the request closed.
    let late: QueuedRequest[] = [];
    await waitFor(async () => {
      late = await takeAiRequests();
      return late.length > 0;
    }, "the job given up on to reach the queue");
    expect(late.map((r) => r.data.request_id)).toEqual([row!.id]);
    expect(await sync.applyIndexResult(doneResult(late[0]!.data, suggestionResult(newId())))).toBe(
      "already_closed",
    );
    expect(await requestRow(row!.id)).toMatchObject({
      state: "failed",
      error_code: "not_queued",
      result_json: null,
    });
    expect(logLines.join("\n")).not.toContain(ASKED);
  });
});

// ----- The harness's answer -----

describe("the result of a suggestion", () => {
  it("done: the request shows the suggestion and what the model consumed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    const request = await takeAiRequest();
    const used = newId();

    // A key a later harness adds is ignored, not refused.
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { ...suggestionResult(used), confidence: 0.9 }),
      ),
    ).toBe("applied");

    const read = await readRequest(org, asked.id);
    expect(read).toMatchObject({
      id: asked.id,
      kind: "suggest_answer",
      state: "done",
      result: suggestionResult(used),
      error_code: null,
      usage: USAGE,
    });
    expect(read.finished_at).not.toBeNull();
    expect(await requestRow(asked.id)).toMatchObject({
      state: "done",
      result_json: suggestionResult(used),
      error_code: null,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: "231",
      model: "example/model",
    });
    // Nothing was saved anywhere else: a suggestion is for a person to read.
    expect(await auditCount(org)).toBe(0);
  });

  it("failed: the request shows the code, and what the model consumed all the same", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    const request = await takeAiRequest();

    expect(await sync.applyIndexResult(failedResult(request.data, "llm_failed"))).toBe("applied");

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      result: null,
      error_code: "llm_failed",
      usage: { ...USAGE, cost_usd_micros: null },
    });
  });

  it("repeated, unknown, of another organization: concluded without effect", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    const request = await takeAiRequest();
    const result = doneResult(request.data, suggestionResult(newId()));

    expect(await sync.applyIndexResult({ ...result, request_id: newId() })).toBe("unknown");
    expect(await sync.applyIndexResult({ ...result, organization_id: other })).toBe("unknown");
    expect(
      await sync.applyIndexResult({ ...result, kind: "ai.validate", result: CONSISTENT }),
    ).toBe("unknown");
    expect((await readRequest(org, asked.id)).state).toBe("queued");

    expect(await sync.applyIndexResult(result)).toBe("applied");
    const after = await requestRow(asked.id);
    // The same result again, and a failure after the fact, change nothing.
    expect(await sync.applyIndexResult(result)).toBe("already_closed");
    expect(await sync.applyIndexResult(failedResult(request.data, "internal"))).toBe(
      "already_closed",
    );
    expect(await requestRow(asked.id)).toEqual(after);
  });

  it("a done result that does not fit closes the request as failed, internal", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    const request = await takeAiRequest();

    // No suggestion at all: a required field is missing.
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, { missing: [], used_item_ids: [], compared: 0 }),
      ),
    ).toBe("applied");

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result: null,
      usage: USAGE,
    });
    // One outside the contract of the envelope is dropped before it reaches the request.
    const second = requestOf(await suggest(org));
    const next = await takeAiRequest();
    expect(
      await sync.applyIndexResult({
        ...doneResult(next.data, suggestionResult(newId())),
        note: "extra",
      }),
    ).toBe("invalid");
    expect((await readRequest(org, second.id)).state).toBe("queued");
  });

  it("the worker's handler completes the job of each of them", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    const request = await takeAiRequest();
    const result = doneResult(request.data, suggestionResult(newId()));

    await expect(worker.handleKnowledgeResult({ id: "1", data: result })).resolves.toBeUndefined();
    await expect(worker.handleKnowledgeResult({ id: "2", data: result })).resolves.toBeUndefined();
    await expect(
      worker.handleKnowledgeResult({ id: "3", data: { ...result, request_id: newId() } }),
    ).resolves.toBeUndefined();

    expect((await readRequest(org, asked.id)).state).toBe("done");
  });
});

// ----- The validation on the version -----

describe("the result of a validation", () => {
  it("is written on the version, without touching the item's revision or time of change", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const other = await transition(
      org,
      await createItem(org, { question: `Is there delivery? ${ASKED}`, answer: `No. ${ASKED}` }),
      "publish",
    );
    const draft = await createItem(org);
    await takeAiRequests();
    const asked = requestOf(await validate(org, draft.id));
    const request = await takeAiRequest();
    const versionBefore = await versionRow(draft.pending!.id);
    const auditBefore = await auditCount(org);

    expect(await sync.applyIndexResult(doneResult(request.data, findingsResult(other.id)))).toBe(
      "applied",
    );

    expect(await readRequest(org, asked.id)).toMatchObject({
      kind: "validate",
      state: "done",
      item_id: draft.id,
      version_id: draft.pending!.id,
      result: findingsResult(other.id),
      usage: USAGE,
    });
    const versionAfter = await versionRow(draft.pending!.id);
    expect(versionAfter).toMatchObject({
      validation_state: "findings",
      validation_json: {
        compared: 3,
        findings: [{ type: "contradiction", item_id: other.id, explanation: EXPLANATION }],
      },
      validation_request_id: asked.id,
    });
    expect(versionAfter.validated_at).not.toBeNull();
    // Not a content write: the version's own time of change stays too.
    expect(versionAfter.updated_at).toEqual(versionBefore.updated_at);

    const item = await readItem(org, draft.id);
    expect(item.revision).toBe(draft.revision);
    expect(item.updated_at).toBe(draft.updated_at);
    expect(item.pending!.validation).toMatchObject({
      state: "findings",
      compared: 3,
      findings: [{ type: "contradiction", item_id: other.id, explanation: EXPLANATION }],
    });
    // The same instant, whichever way each side cut the microseconds.
    expect(
      Math.abs(
        Date.parse(item.pending!.validation!.validated_at) - versionAfter.validated_at!.getTime(),
      ),
    ).toBeLessThanOrEqual(1);
    // Nothing of it is in the organization's audit trail.
    expect(await auditCount(org)).toBe(auditBefore);
    const versions = await call("GET", orgUrl(org, `/items/${draft.id}/versions`), login(org));
    expect(
      (versions.json() as { versions: FaqVersionBody[] }).versions.map((v) => v.validation?.state),
    ).toEqual(["findings"]);
  });

  it("is cleared by a save of the version's text", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const draft = await createItem(org);
    requestOf(await validate(org, draft.id));
    const request = await takeAiRequest();
    expect(await sync.applyIndexResult(doneResult(request.data, CONSISTENT))).toBe("applied");
    expect((await readItem(org, draft.id)).pending!.validation).toMatchObject({
      state: "consistent",
      compared: 2,
      findings: [],
    });

    // The revision read before the validation is still the item's.
    const saved = await save(org, draft, { answer: `We deliver every day. ${ASKED}` });

    expect(saved.pending!.validation).toBeNull();
    expect(await versionRow(draft.pending!.id)).toMatchObject({
      validation_state: null,
      validation_json: null,
      validated_at: null,
      validation_request_id: null,
    });
  });

  it("is not written when the text changed between the request and its result", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const draft = await createItem(org);
    const asked = requestOf(await validate(org, draft.id));
    const request = await takeAiRequest();

    await save(org, draft, { answer: `We deliver every day. ${ASKED}` });

    expect(await sync.applyIndexResult(doneResult(request.data, findingsResult(newId())))).toBe(
      "applied",
    );
    // The request is done all the same; the version is left alone.
    expect((await readRequest(org, asked.id)).state).toBe("done");
    expect((await readItem(org, draft.id)).pending!.validation).toBeNull();
    expect(await versionRow(draft.pending!.id)).toMatchObject({
      validation_state: null,
      validation_request_id: null,
    });
  });

  it("of a published version stays on it; the change that follows starts with none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const published = await transition(org, await createItem(org), "publish");
    await takeAiRequests();
    const asked = requestOf(await validate(org, published.id));
    const request = await takeAiRequest();
    expect(asked.version_id).toBe(published.published!.id);

    expect(await sync.applyIndexResult(doneResult(request.data, CONSISTENT))).toBe("applied");
    const validated = await readItem(org, published.id);
    expect(validated.published!.validation).toMatchObject({ state: "consistent" });
    expect(validated.revision).toBe(published.revision);

    const edited = await save(org, validated, { answer: `We deliver every day. ${ASKED}` });

    // The published text did not change, and neither did what was said about it.
    expect(edited.published!.validation).toMatchObject({ state: "consistent" });
    expect(edited.pending!.validation).toBeNull();
  });

  it("failed, or late: nothing is written on the version", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const draft = await createItem(org);

    const failed = requestOf(await validate(org, draft.id));
    expect(
      await sync.applyIndexResult(failedResult((await takeAiRequest()).data, "llm_invalid_output")),
    ).toBe("applied");
    expect(await readRequest(org, failed.id)).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
    });

    const late = requestOf(await validate(org, draft.id));
    const request = await takeAiRequest();
    expect(await sync.runFaqSweep(new Date(Date.now() + 121_000))).toMatchObject({
      ai_timed_out: 1,
    });
    expect(await sync.applyIndexResult(doneResult(request.data, CONSISTENT))).toBe(
      "already_closed",
    );
    expect(await readRequest(org, late.id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
      result: null,
      usage: null,
    });

    expect((await readItem(org, draft.id)).pending!.validation).toBeNull();
  });
});

// ----- The deadline -----

describe("the deadline", () => {
  it("the sweep closes what got no result in time as failed, timeout, and nothing else", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const item = await createItem(org);
    // An hour to answer for the first one, the default two minutes for the others.
    configure("FAQ_AI_REQUEST_TIMEOUT_SECONDS", "3600");
    const patient = requestOf(await suggest(org));
    setEnv();
    resetEnvCache();
    const suggestion = requestOf(await suggest(org));
    const validation = requestOf(await validate(org, item.id));
    const answered = requestOf(await suggest(org));
    const [, , , last] = await takeAiRequests();
    expect(await sync.applyIndexResult(doneResult(last!.data, suggestionResult(newId())))).toBe(
      "applied",
    );

    // Not due yet: one minute after the requests.
    expect(await sync.runFaqSweep(new Date(Date.now() + 60_000))).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 0,
      triage_started: 0,
    });
    // A little more than two minutes after them.
    const now = new Date(Date.now() + 121_000);
    expect(await sync.runFaqSweep(now)).toEqual({
      resent: 0,
      failed: 0,
      erased: 0,
      ai_timed_out: 2,
      triage_started: 0,
    });

    for (const request of [suggestion, validation]) {
      expect(await readRequest(org, request.id)).toMatchObject({
        state: "failed",
        error_code: "timeout",
        result: null,
        finished_at: now.toISOString(),
      });
    }
    expect((await readRequest(org, patient.id)).state).toBe("queued");
    expect((await readRequest(org, answered.id)).state).toBe("done");
    // Once is enough.
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 0 });
  });

  it("runs whatever the synchronization of the search copy and the requests themselves say", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const asked = requestOf(await suggest(org));
    configure("FAQ_INDEX_ENABLED", "false");
    configure("FAQ_AI_ENABLED", "false");

    expect(await sync.runFaqSweep(new Date(Date.now() + 121_000))).toMatchObject({
      ai_timed_out: 1,
    });

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
    });
  });
});

// ----- No text where it does not belong -----

describe("the texts of a request", () => {
  it("are on the job only: not on a row, not in a log line, not in an audit event", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedAgentText(org, INSTRUCTIONS);
    await seedService(org, { name: `Cut ${ASKED}`, minutes: 30, price: "45.50" });
    const item = await createItem(org, {
      question: QUESTION,
      answer: ANSWER,
      category: `Delivery ${ASKED}`,
      keywords: [`weekend ${ASKED}`],
    });
    // What the item's own creation logged and recorded is not this test's matter.
    const auditBefore = await auditCount(org);
    logLines.length = 0;

    requestOf(await suggest(org, { question: QUESTION, category: `Delivery ${ASKED}` }));
    requestOf(await validate(org, item.id));
    const [suggestion, validation] = await takeAiRequests();
    // The job is where the text goes.
    expect(JSON.stringify(suggestion!.data)).toContain(ASKED);
    expect(JSON.stringify(validation!.data)).toContain(ASKED);

    expect(
      await sync.applyIndexResult(doneResult(suggestion!.data, suggestionResult(newId()))),
    ).toBe("applied");
    expect(await sync.applyIndexResult(doneResult(validation!.data, findingsResult(newId())))).toBe(
      "applied",
    );
    // Refusals and results without effect too.
    await suggest(org, { question: QUESTION, item_id: newId() });
    await suggest(org, { question: `${QUESTION} ${"q".repeat(500)}` });
    await sync.applyIndexResult(doneResult(suggestion!.data, suggestionResult(newId())));
    await sync.applyIndexResult(
      doneResult(validation!.data, findingsResult(newId()), { request_id: newId() }),
    );
    await sync.applyIndexResult(
      doneResult(suggestion!.data, { suggestion: SUGGESTION }, { request_id: newId() }),
    );
    await sync.runFaqSweep(new Date(Date.now() + 121_000));

    const rows = await requestRows(org);
    expect(rows).toHaveLength(2);
    // What was asked is on no row; what was answered is the row's result.
    expect(JSON.stringify(rows)).not.toContain(ASKED);
    expect(JSON.stringify(rows)).toContain(ANSWERED);
    // No audit event was written, and no log line carries either text.
    expect(await auditCount(org)).toBe(auditBefore);
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(ASKED);
    expect(logged).not.toContain(ANSWERED);
  });
});
