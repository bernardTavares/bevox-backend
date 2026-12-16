/**
 * Integration test — the evaluation of a change sent to review (harness
 * contract 1.5.0, `ai.evaluate` in mode `review`) and the confirmation to
 * publish, against a real Postgres and a real Redis:
 *
 *   POST …/faq/items/{id}/submit           → a review round, after the commit
 *   POST …/faq/items/bulk  (submit)        → one round for every 50 changes
 *   POST …/faq/items/{id}/return-to-draft  → the version forgets its round
 *   POST …/faq/items/{id}/publish          → 409 FAQ_EVALUATION_CONFIRMATION_REQUIRED,
 *                                            or `confirm_evaluation`
 *   POST …/faq/items/bulk  (publish)       → the same, item by item
 *   a publication                          → the results of its round promoted
 *   GET  …/faq/items/{id}, …/versions      → `evaluation` on each version
 *   the harness's result                   → the rows of the round and its totals
 *
 * There is no harness here. The test stands in its place: it reads the batch
 * queue itself (`takeBatch`), and hands the results to `applyIndexResult` as
 * the worker process would.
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
 * row, agent configuration and Redis key is removed and the environment
 * restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries a text. `CONTENT` stands for the
 * organization's content: it is in every question, answer, keyword,
 * category, expected text and agent prompt, and in every answer of the AI and
 * sentence of the judge a result brings. The job carries the first ones; the
 * rows of a round's results keep the last two; the audit trail of the
 * organization holds the text of a question that got worse. None of them may
 * be in a log line, an error or the row of a round's request.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-evaluation-review.test.ts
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

/** In every text of the organization and of a result: never in a log line, an error or a request row. */
const CONTENT = "CONTENT-evaluation-review-4b7e";

const HOURS_QUESTION = `What are your opening hours? ${CONTENT}`;
const HOURS_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;
const HOURS_CHANGED = `We open at ten, from Monday to Friday. ${CONTENT}`;
const CARDS_QUESTION = `Do you take cards? ${CONTENT}`;
const CARDS_ANSWER = `Yes, every card. ${CONTENT}`;
const PROMPT = `You are the assistant of an example clinic. ${CONTENT}`;
const AI_ANSWER = `We open at ten. ${CONTENT}`;
const JUDGE_SENTENCE = `The answer agrees with the reference. ${CONTENT}`;

const BATCH_QUEUE = "bevox.knowledge.batch";
const REQUESTS_QUEUE = "bevox.knowledge.requests";
/** The changes one review round carries at most. */
const CHANGES_PER_ROUND = 50;

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_EVALUATION_FULL_PER_DAY",
  "FAQ_AI_EVALUATION_REVIEW_PER_DAY",
  "FAQ_AI_EVALUATION_TIMEOUT_SECONDS",
  "FAQ_EVALUATION_MIN_QUESTIONS",
  "FAQ_EVALUATION_MAX_QUESTIONS",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
  "KNOWLEDGE_BATCH_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;
const RUNS = "/evaluation/runs";
const QUESTIONS = "/evaluation/questions";

/** What a version shows of its evaluation. */
interface EvaluationBody {
  state: string;
  skip: string | null;
  run_id: string | null;
  error_code: string | null;
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
}
interface VersionBody {
  id: string;
  number: number;
  state: string;
  question: string;
  answer: string | null;
  updated_at: string;
  evaluation: EvaluationBody | null;
}
interface FaqItemBody {
  id: string;
  status: string;
  pending_state: string | null;
  revision: number;
  updated_at: string;
  published: VersionBody | null;
  pending: VersionBody | null;
}
/** What a refused publication asks to be confirmed. */
interface ConfirmationBody {
  state: string;
  run_id: string | null;
  worsened_count: number;
  question_ids: string[];
}
interface BulkBody {
  results: Array<{
    item_id: string;
    ok: boolean;
    error_code: string | null;
    revision: number | null;
    evaluation: ConfirmationBody | null;
  }>;
}
interface RunBody {
  id: string;
  mode: string;
  trigger: string;
  state: string;
  error_code: string | null;
  requested_by: { type: string; id: string | null };
  content_version: number;
  question_count: number;
  evaluated_count: number | null;
  worsened_count: number | null;
}
interface EvaluationSummaryBody {
  active_questions: number;
  measured: number;
  passed: number;
  results_current: boolean | null;
  results_run_id: string | null;
  last_full_run: { id: string } | null;
  queued_full_run_id: string | null;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
/** A row of `faq_evaluation_questions`, as the driver of the test's own pool hands it. */
interface QuestionRow {
  id: string;
  text: string;
  active: boolean;
  last_run_id: string | null;
  last_passed: boolean | null;
  last_outcome: string | null;
  last_evaluated_at: Date | null;
  updated_at: Date;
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
  finished_at: Date | null;
}
/** A row of `faq_evaluation_runs`. */
interface RunRow {
  id: string;
  organization_id: string;
  mode: string;
  trigger: string;
  content_version: number;
  question_count: number;
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
}
/** A row of `faq_evaluation_results`, as far as these cases read it. */
interface ResultRow {
  run_id: string;
  question_id: string;
  expect: string;
  passed_before: boolean | null;
  evaluated: boolean | null;
  passed: boolean | null;
  reason: string | null;
  answer: string | null;
}
/** A row of `faq_evaluation_state`. */
interface StateRow {
  organization_id: string;
  content_version: number;
  results_content_version: number | null;
  results_run_id: string | null;
}
/** A row of `faq_item_versions`, as far as these cases read it. */
interface VersionRow {
  id: string;
  item_id: string;
  state: string;
  answer: string | null;
  evaluation_run_id: string | null;
  evaluation_skip: string | null;
}
/** A row of `faq_items`, as far as these cases read it. */
interface ItemRow {
  id: string;
  revision: number;
}
/** A row of `audit_events`. */
interface AuditRow {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}
/** The payload of a review round, as the job carries it. */
interface ReviewPayload {
  mode: string;
  locale: string;
  agent_config: Record<string, unknown>;
  questions: Array<{
    question_id: string;
    text: string;
    expect: string;
    reference: string | null;
    item_id: string | null;
  }>;
  changes?: Array<{
    item_id: string;
    version_id: string;
    question: string;
    answer: string;
    keywords: string[];
    category: string | null;
    sensitive: boolean;
  }>;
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
let partners: typeof Partners;
let profiles: typeof AgentProfiles;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;
/** The test's own handles on the two queues the backend produces: it reads what was put there. */
let batch: Queue;
let requests: Queue;
let queueConnection: Redis;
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
  partners = await import("@/modules/partners/service.js");
  profiles = await import("@/modules/orchestration/agent-profiles.js");
  const { knowledgeRequestSchema } = await import("@/integration/knowledge-messages.schema.js");
  checkRequest = (value) => knowledgeRequestSchema.parse(value);
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  queueConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  batch = new Queue(BATCH_QUEUE, { connection: queueConnection });
  requests = new Queue(REQUESTS_QUEUE, { connection: queueConnection });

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
  await pool.query(`DELETE FROM faq_evaluation_results`);
  await pool.query(`DELETE FROM faq_evaluation_runs`);
  await pool.query(`DELETE FROM faq_evaluation_questions`);
  await pool.query(`DELETE FROM faq_evaluation_state`);
  await pool.query(`DELETE FROM faq_ai_requests`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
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
  await batch?.close();
  await requests?.close();
  queueConnection?.disconnect();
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

/** The organization's own text for its agent. Before any round: opening one makes the row. */
async function seedAgentText(organizationId: string, text = PROMPT): Promise<void> {
  await pool.query(`INSERT INTO agent_configs (organization_id, system_prompt) VALUES ($1,$2)`, [
    organizationId,
    text,
  ]);
}

/** A profile with no routing: a stored set the script never writes, and no dispatch accepts. */
async function seedInvalidProfiles(organizationId: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_profiles (id, organization_id, name, system_prompt, tools_json)
     VALUES ($1,$2,'orphan',$3,'[]'::jsonb)`,
    [newId(), organizationId, `You are an orphan. ${CONTENT}`],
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
    person: { external_id: `person-${role}-${modules.join("-")}`, name: "Test Person", role },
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

type ItemRef = Pick<FaqItemBody, "id" | "revision">;

/** A draft created by the login, or by whoever the headers say. */
async function createItem(
  organizationId: string,
  body: Record<string, unknown> = { question: HOURS_QUESTION, answer: HOURS_ANSWER },
  headers: Record<string, string> = login(organizationId),
): Promise<FaqItemBody> {
  return itemOf(await write("POST", orgUrl(organizationId, "/items"), headers, body), 201);
}

/** A save of the item: a published item gets a pending draft, the change. */
async function saveItem(
  organizationId: string,
  item: ItemRef,
  patch: Record<string, unknown>,
): Promise<FaqItemBody> {
  return itemOf(
    await write("PATCH", orgUrl(organizationId, `/items/${item.id}`), login(organizationId), {
      base_revision: item.revision,
      ...patch,
    }),
  );
}

/** Any transition but a publication, as the login unless said otherwise. */
async function transition(
  organizationId: string,
  item: ItemRef,
  action: "submit" | "return-to-draft" | "discard-change" | "archive" | "unarchive",
  headers: Record<string, string> = login(organizationId),
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", orgUrl(organizationId, `/items/${item.id}/${action}`), headers, {
      base_revision: item.revision,
    }),
  );
}

/** A publication as the login, with `confirm_evaluation` only when it is given. The answer as it came. */
function publish(
  organizationId: string,
  item: ItemRef,
  confirm?: boolean,
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, `/items/${item.id}/publish`), login(organizationId), {
    base_revision: item.revision,
    ...(confirm === undefined ? {} : { confirm_evaluation: confirm }),
  });
}

/**
 * An item created and published by the login, confirmed: for what a case
 * needs published before it starts, whatever the organization has by then.
 */
async function publishedItem(
  organizationId: string,
  body: Record<string, unknown> = { question: HOURS_QUESTION, answer: HOURS_ANSWER },
): Promise<FaqItemBody> {
  return itemOf(await publish(organizationId, await createItem(organizationId, body), true));
}

async function readItem(organizationId: string, itemId: string): Promise<FaqItemBody> {
  return itemOf(
    await call("GET", orgUrl(organizationId, `/items/${itemId}`), login(organizationId)),
  );
}

async function readVersions(organizationId: string, itemId: string): Promise<VersionBody[]> {
  const res = await call(
    "GET",
    orgUrl(organizationId, `/items/${itemId}/versions`),
    login(organizationId),
  );
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { versions: VersionBody[] }).versions;
}

/** What a refused publication says: 409, the code, and what to confirm. */
function confirmationOf(res: LightMyRequestResponse): ConfirmationBody {
  expect(res.statusCode, res.body).toBe(409);
  const error = errorOf(res);
  expect(error.code).toBe("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
  // Ids and counts, and nothing else.
  expect(Object.keys(error.details ?? {}).sort()).toEqual([
    "question_ids",
    "run_id",
    "state",
    "worsened_count",
  ]);
  expect(res.body).not.toContain(CONTENT);
  return error.details as unknown as ConfirmationBody;
}

/**
 * A test question written straight into the tables, by the system: in use
 * unless said otherwise, held against the item when one is given, against
 * the text when one is given, and expecting a handoff with neither. Each has
 * its own text. Returns its id.
 */
async function seedQuestion(
  organizationId: string,
  v: {
    itemId?: string;
    expectedText?: string;
    active?: boolean;
    lastPassed?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  const text = `Seeded question ${id}? ${CONTENT}`;
  const expectation =
    v.expectedText !== undefined ? "text" : v.itemId !== undefined ? "item" : "handoff";
  await pool.query(
    `INSERT INTO faq_evaluation_questions
       (id, organization_id, text, text_key, expectation, item_id, expected_text, origin, active,
        last_run_id, last_passed, last_outcome, last_evaluated_at, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'manual',$8,$9,$10,$11,$12,'system')`,
    [
      id,
      organizationId,
      text,
      text.toLowerCase(),
      expectation,
      v.itemId ?? null,
      v.expectedText ?? null,
      v.active ?? true,
      v.lastPassed === undefined ? null : newId(),
      v.lastPassed ?? null,
      v.lastPassed === undefined ? null : v.lastPassed ? "answered" : "handoff",
      v.lastPassed === undefined ? null : new Date(Date.now() - 86_400_000),
    ],
  );
  return id;
}

async function questionRow(questionId: string): Promise<QuestionRow> {
  const res = await pool.query<QuestionRow>(
    `SELECT * FROM faq_evaluation_questions WHERE id = $1`,
    [questionId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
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

async function runRows(organizationId: string): Promise<RunRow[]> {
  const res = await pool.query<RunRow>(
    `SELECT * FROM faq_evaluation_runs WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function runRow(runId: string): Promise<RunRow> {
  const res = await pool.query<RunRow>(`SELECT * FROM faq_evaluation_runs WHERE id = $1`, [runId]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/** The rows of a round, in the questions' own order. */
async function resultRows(runId: string): Promise<ResultRow[]> {
  const res = await pool.query<ResultRow>(
    `SELECT r.* FROM faq_evaluation_results r
       JOIN faq_evaluation_questions q ON q.id = r.question_id
      WHERE r.run_id = $1
      ORDER BY q.created_at, q.id`,
    [runId],
  );
  return res.rows;
}

/** The organization's row of `faq_evaluation_state`, or null when it has none yet. */
async function stateRow(organizationId: string): Promise<StateRow | null> {
  const res = await pool.query<StateRow>(
    `SELECT * FROM faq_evaluation_state WHERE organization_id = $1`,
    [organizationId],
  );
  return res.rows[0] ?? null;
}

async function versionRow(versionId: string): Promise<VersionRow> {
  const res = await pool.query<VersionRow>(
    `SELECT id, item_id, state, answer, evaluation_run_id, evaluation_skip
       FROM faq_item_versions WHERE id = $1`,
    [versionId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function itemRow(itemId: string): Promise<ItemRow> {
  const res = await pool.query<ItemRow>(`SELECT id, revision FROM faq_items WHERE id = $1`, [
    itemId,
  ]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/** The audit events of an action of the organization, by the organization or by the staff, oldest first. */
async function auditOf(organizationId: string, action: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type::text AS actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND action IN ($2, $3)
      ORDER BY created_at, id`,
    [organizationId, action, `staff.${action}`],
  );
  return res.rows;
}

async function summaryOf(organizationId: string): Promise<EvaluationSummaryBody> {
  const res = await call("GET", orgUrl(organizationId, "/summary"), login(organizationId));
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { evaluation: EvaluationSummaryBody }).evaluation;
}

async function readRun(organizationId: string, runId: string): Promise<RunBody> {
  const res = await call("GET", orgUrl(organizationId, `${RUNS}/${runId}`), login(organizationId));
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { run: RunBody }).run;
}

/**
 * Everything the harness would find on the batch queue, oldest first, each
 * job checked against the contract. Every job is taken off the queue.
 */
async function takeBatch(): Promise<QueuedRequest[]> {
  const jobs = await batch.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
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

/** The one round on the batch queue. */
async function takeRound(): Promise<QueuedRequest> {
  const taken = await takeBatch();
  expect(taken.map((r) => r.name)).toEqual(["ai.evaluate"]);
  return taken[0]!;
}

const payloadOf = (request: QueuedRequest) => request.data.payload as unknown as ReviewPayload;

type Entry = Record<string, unknown>;

/** What the harness says of a question it answered and a model judged. */
function answered(questionId: string, passed: boolean): Entry {
  return {
    question_id: questionId,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed,
    judged: true,
    reason: JUDGE_SENTENCE,
    answer: AI_ANSWER,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: 0.87,
  };
}

/** What it says of a question it handed to a person. */
function handedOver(questionId: string, passed: boolean): Entry {
  return {
    question_id: questionId,
    evaluated: true,
    outcome: "handoff",
    handoff_cause: "no_match",
    passed,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: null,
  };
}

/** What it says of a question a review round left as it was: no change touched it. */
function leftAlone(questionId: string): Entry {
  return {
    question_id: questionId,
    evaluated: false,
    outcome: null,
    handoff_cause: null,
    passed: null,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: null,
  };
}

/** The result the harness sends for a round it finished. */
function doneResult(request: KnowledgeRequest, entries: Entry[]): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result: {
      profile: null,
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
      results: entries,
    },
    usage: {
      input_tokens: 42_000,
      output_tokens: 3100,
      cost_usd_micros: 18_500,
      model: "example/answer-model",
    },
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

/** Hands a result to the backend as the worker process would. */
async function apply(result: Record<string, unknown>): Promise<void> {
  expect(await sync.applyIndexResult(result)).toBe("applied");
}

interface Seeded {
  org: string;
  userId: string;
  /** The item about the opening hours, published, with a change saved and not submitted. */
  hours: FaqItemBody;
  /** The version of that change. */
  changeId: string;
  /** The other item, published, with no change. */
  cards: FaqItemBody;
  /** Held against the hours item; it passed in its last result. */
  onHours: string;
  /** Held against the cards item; it failed in its last result. */
  onCards: string;
  /** Expects a handoff; never measured. */
  offBase: string;
}

/**
 * An organization of the login (an admin), with a text for its agent, two
 * published items (the organization's content version is 2), three questions
 * in use, and a change to the first item, saved as its pending draft.
 */
async function seedChange(): Promise<Seeded> {
  const org = await seedOrganization();
  const userId = await seedLogin(org, "admin");
  await seedAgentText(org);
  // Published while the organization has no test question: nothing is asked.
  const published = itemOf(await publish(org, await createItem(org)));
  const cards = itemOf(
    await publish(org, await createItem(org, { question: CARDS_QUESTION, answer: CARDS_ANSWER })),
  );
  const onHours = await seedQuestion(org, { itemId: published.id, lastPassed: true });
  const onCards = await seedQuestion(org, { itemId: cards.id, lastPassed: false });
  const offBase = await seedQuestion(org);
  const hours = await saveItem(org, published, {
    answer: HOURS_CHANGED,
    keywords: [`hours ${CONTENT}`],
    category: `Hours ${CONTENT}`,
  });
  return { org, userId, hours, changeId: hours.pending!.id, cards, onHours, onCards, offBase };
}

/** Sends the change to review as the login, and takes its round off the batch queue. */
async function submitAndTake(
  organizationId: string,
  item: ItemRef,
): Promise<{ submitted: FaqItemBody; request: QueuedRequest; runId: string }> {
  const submitted = await transition(organizationId, item, "submit");
  const request = await takeRound();
  return { submitted, request, runId: request.data.request_id };
}

/**
 * A change in review whose round ended with this result: by default the
 * question of the changed item was evaluated and passes, and the other two
 * were left as they were.
 */
async function seedReviewed(
  entries?: (s: Seeded) => Entry[],
): Promise<Seeded & { submitted: FaqItemBody; runId: string }> {
  const s = await seedChange();
  const { submitted, request, runId } = await submitAndTake(s.org, s.hours);
  await apply(
    doneResult(
      request.data,
      entries
        ? entries(s)
        : [answered(s.onHours, true), leftAlone(s.onCards), leftAlone(s.offBase)],
    ),
  );
  return { ...s, submitted, runId };
}

// ----- A submit starts a review round -----

describe("a submit starts a review round", () => {
  it("writes the request, the round and a row per question, records the round on the version, and puts its job on the batch queue", async () => {
    const s = await seedChange();
    const { org, userId, hours, changeId, cards, onHours, onCards, offBase } = s;

    const submitted = await transition(org, hours, "submit");

    // The answer: the item in review, its change being evaluated.
    expect(submitted).toMatchObject({ status: "published", pending_state: "in_review" });
    expect(submitted.revision).toBe(hours.revision + 1);
    const [request] = await requestRows(org);
    expect(await requestRows(org)).toHaveLength(1);
    expect(submitted.pending!.evaluation).toEqual({
      state: "running",
      skip: null,
      run_id: request!.id,
      error_code: null,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });
    // The published version was never sent to review as a change.
    expect(submitted.published!.evaluation).toBeNull();

    // The request: of the kind of a round, by who submitted, about the one change.
    expect(request).toMatchObject({
      organization_id: org,
      kind: "evaluation",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: hours.id,
      version_id: changeId,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      finished_at: null,
    });
    // The round: the same id, a review, started by a submit, of the content version of now.
    expect(await runRows(org)).toHaveLength(1);
    expect(await runRow(request!.id)).toMatchObject({
      id: request!.id,
      organization_id: org,
      mode: "review",
      trigger: "submit",
      content_version: 2,
      question_count: 3,
      evaluated_count: null,
      worsened_count: null,
    });
    // One row per question: what is expected of it and its last result.
    expect(
      (await resultRows(request!.id)).map((row) => [
        row.question_id,
        row.expect,
        row.passed_before,
        row.evaluated,
      ]),
    ).toEqual([
      [onHours, "answer", true, null],
      [onCards, "answer", false, null],
      [offBase, "handoff", null, null],
    ]);
    // The version: its round, and no reason.
    expect(await versionRow(changeId)).toMatchObject({
      state: "in_review",
      evaluation_run_id: request!.id,
      evaluation_skip: null,
    });

    // The job: on the batch queue, the round's id as its id, tried once.
    const queued = await takeRound();
    expect(queued.jobId).toBe(request!.id);
    expect(queued.opts).toMatchObject({
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    expect(queued.data).toMatchObject({
      request_id: request!.id,
      organization_id: org,
      kind: "ai.evaluate",
    });
    // Not on the queue of the short requests.
    const short = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
    expect(short.filter((job) => job.name.startsWith("ai."))).toEqual([]);

    const questions = await Promise.all([onHours, onCards, offBase].map(questionRow));
    expect(payloadOf(queued)).toEqual({
      mode: "review",
      locale: "pt-BR",
      // Exactly what a dispatch of the organization carries.
      agent_config: await profiles.getAgentDispatchConfig(org),
      questions: [
        {
          question_id: onHours,
          text: questions[0]!.text,
          expect: "answer",
          // Held against the version in review: the answer of the change, not the published one.
          reference: HOURS_CHANGED,
          item_id: hours.id,
        },
        {
          question_id: onCards,
          text: questions[1]!.text,
          expect: "answer",
          // Another item: against what is published.
          reference: CARDS_ANSWER,
          item_id: cards.id,
        },
        {
          question_id: offBase,
          text: questions[2]!.text,
          expect: "handoff",
          reference: null,
          item_id: null,
        },
      ],
      changes: [
        {
          item_id: hours.id,
          version_id: changeId,
          question: HOURS_QUESTION,
          answer: HOURS_CHANGED,
          keywords: [`hours ${CONTENT}`],
          category: `Hours ${CONTENT}`,
          sensitive: false,
        },
      ],
    });
    expect(payloadOf(queued).agent_config).toMatchObject({ system_prompt: PROMPT });

    // The only audit event is the submit's own: the round is its own record.
    expect(await auditOf(org, "faq.item_submitted")).toHaveLength(1);
    const events = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE organization_id = $1 AND action LIKE '%evaluation%'`,
      [org],
    );
    expect(events.rows[0]!.n).toBe(0);
    expect(logLines.join("\n")).not.toContain(CONTENT);
  });

  it("with the changes on top: an item never published answers, and a change marked sensitive expects a handoff", async () => {
    const org = await seedOrganization("en-GB");
    await seedLogin(org, "admin");
    // Never published: against what is published its question expects a handoff.
    const fresh = await createItem(org);
    const onFresh = await seedQuestion(org, { itemId: fresh.id });
    const guarded = await publishedItem(org, { question: CARDS_QUESTION, answer: CARDS_ANSWER });
    const onGuarded = await seedQuestion(org, { itemId: guarded.id });
    const marked = await saveItem(org, guarded, { sensitive: true });

    await transition(org, fresh, "submit");
    const first = payloadOf(await takeRound());
    expect(first.locale).toBe("en-GB");
    expect(first.questions.map((q) => [q.question_id, q.expect, q.reference])).toEqual([
      // With the change laid over, the item answers.
      [onFresh, "answer", HOURS_ANSWER],
      [onGuarded, "answer", CARDS_ANSWER],
    ]);

    await transition(org, marked, "submit");
    const second = payloadOf(await takeRound());
    expect(second.questions.map((q) => [q.question_id, q.expect, q.reference])).toEqual([
      // Only the changes of the round are laid over: the first one is not published, and not in it.
      [onFresh, "handoff", null],
      [onGuarded, "handoff", null],
    ]);
    expect(second.changes).toMatchObject([{ item_id: guarded.id, sensitive: true }]);
  });

  it("records who submitted on the request: a login, a partner key, a partner's person, the staff", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "operator");
    await seedQuestion(org);
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["faq"]);

    const submitAs = async (
      headers: Record<string, string>,
      n: number,
    ): Promise<{ requested_by_type: string; requested_by_id: string | null }> => {
      const item = await createItem(org, {
        question: `Question ${n}? ${CONTENT}`,
        answer: `Answer ${n}. ${CONTENT}`,
      });
      const submitted = await transition(org, item, "submit", headers);
      const row = await requestRow(submitted.pending!.evaluation!.run_id!);
      await takeBatch();
      return { requested_by_type: row.requested_by_type, requested_by_id: row.requested_by_id };
    };

    expect(await submitAs(login(org), 1)).toEqual({
      requested_by_type: "user",
      requested_by_id: userId,
    });
    expect(await submitAs(bearer(p.key), 2)).toEqual({
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });
    expect(await submitAs(bearer(person.token), 3)).toEqual({
      requested_by_type: "partner_person",
      requested_by_id: person.personId,
    });

    // The staff, with its reason: the request names the staff account.
    const created = itemOf(
      await call("POST", staffUrl(org, "/items"), staff("support"), {
        question: `Question 4? ${CONTENT}`,
        answer: `Answer 4. ${CONTENT}`,
        reason: REASON,
      }),
      201,
    );
    const byStaff = itemOf(
      await call("POST", staffUrl(org, `/items/${created.id}/submit`), staff("support"), {
        base_revision: created.revision,
        reason: REASON,
      }),
    );
    expect(await requestRow(byStaff.pending!.evaluation!.run_id!)).toMatchObject({
      kind: "evaluation",
      requested_by_type: "staff",
      requested_by_id: staffIds.support,
    });
    const shown = await readRun(org, byStaff.pending!.evaluation!.run_id!);
    expect(shown).toMatchObject({
      mode: "review",
      trigger: "submit",
      requested_by: { type: "staff", id: staffIds.support },
    });

    // Never a key or its prefix on a round or its request.
    const stored = JSON.stringify([await runRows(org), await requestRows(org)]);
    expect(stored).not.toContain(p.key);
    expect(stored).not.toContain(p.prefix);
  });

  it("recording the round is not a write of content: the item's revision and time of change are the submit's own", async () => {
    const { org, hours, changeId } = await seedChange();

    const submitted = await transition(org, hours, "submit");

    // One write: the submit. The round added nothing to the revision.
    expect((await itemRow(hours.id)).revision).toBe(hours.revision + 1);
    expect(submitted.revision).toBe(hours.revision + 1);
    const version = await versionRow(changeId);
    expect(version.evaluation_run_id).not.toBeNull();
    expect(version.answer).toBe(HOURS_CHANGED);
    // The submit wrote three times of its own, in one transaction: when the
    // version was submitted, when the version changed and when the item
    // changed. The round, written afterwards, moved none of them.
    const times = await pool.query<{ item_same: boolean; version_same: boolean }>(
      `SELECT (i.updated_at = v.submitted_at) AS item_same,
              (v.updated_at = v.submitted_at) AS version_same
         FROM faq_item_versions v
         JOIN faq_items i ON i.id = v.item_id
        WHERE v.id = $1`,
      [changeId],
    );
    expect(times.rows).toEqual([{ item_same: true, version_same: true }]);
    // A version in review cannot be saved: its round is always of the text in review.
    const saved = await write("PATCH", orgUrl(org, `/items/${hours.id}`), login(org), {
      base_revision: submitted.revision,
      answer: `Another answer. ${CONTENT}`,
    });
    expect(saved.statusCode, saved.body).toBe(409);
    expect(errorOf(saved).code).toBe("FAQ_INVALID_STATE");
  });
});

// ----- The result of a review round -----

describe("the result of a review round", () => {
  it("fills the rows and the totals, and leaves the questions' last results and the organization's state alone", async () => {
    const { org, hours, onHours, onCards, offBase } = await seedChange();
    const before = await Promise.all([onHours, onCards, offBase].map(questionRow));
    const stateBefore = await stateRow(org);
    const { request, runId } = await submitAndTake(org, hours);

    // The question of the change fails now; the other two were left as they were.
    await apply(
      doneResult(request.data, [answered(onHours, false), leftAlone(onCards), leftAlone(offBase)]),
    );

    expect(await requestRow(runId)).toMatchObject({
      state: "done",
      error_code: null,
      result_json: { questions: 3, evaluated: 1, passed: 0, measured: 2, worsened: 1 },
    });
    expect(await runRow(runId)).toMatchObject({
      mode: "review",
      evaluated_count: 1,
      passed_before: 1,
      measured_before: 2,
      // A question left alone counts as it was before: one failed, one never measured.
      passed_after: 0,
      measured_after: 2,
      worsened_count: 1,
    });
    expect(
      (await resultRows(runId)).map((row) => [row.question_id, row.evaluated, row.passed]),
    ).toEqual([
      [onHours, true, false],
      [onCards, false, null],
      [offBase, false, null],
    ]);
    // What the AI answered and what the judge said are on the row of the question.
    const [row] = await resultRows(runId);
    expect(row).toMatchObject({ reason: JUDGE_SENTENCE, answer: AI_ANSWER });

    // Only a full round writes these: what a review round measured is not what is published.
    expect(await Promise.all([onHours, onCards, offBase].map(questionRow))).toEqual(before);
    expect(await stateRow(org)).toEqual(stateBefore);
    expect(await stateRow(org)).toMatchObject({
      content_version: 2,
      results_content_version: null,
      results_run_id: null,
    });
    expect((await summaryOf(org)).last_full_run).toBeNull();

    // The version shows it, and so does the round.
    expect((await readItem(org, hours.id)).pending!.evaluation).toEqual({
      state: "done",
      skip: null,
      run_id: runId,
      error_code: null,
      evaluated_count: 1,
      passed_before: 1,
      measured_before: 2,
      passed_after: 0,
      measured_after: 2,
      worsened_count: 1,
    });
    expect(await readRun(org, runId)).toMatchObject({
      mode: "review",
      trigger: "submit",
      state: "done",
      evaluated_count: 1,
      worsened_count: 1,
    });
    expect(logLines.join("\n")).not.toContain(CONTENT);
  });

  it("a result that leaves every question as it was is a valid one for a review round", async () => {
    const { org, hours, onHours, onCards, offBase } = await seedChange();
    const { request, runId } = await submitAndTake(org, hours);

    await apply(
      doneResult(request.data, [leftAlone(onHours), leftAlone(onCards), leftAlone(offBase)]),
    );

    expect(await runRow(runId)).toMatchObject({
      evaluated_count: 0,
      passed_before: 1,
      measured_before: 2,
      passed_after: 1,
      measured_after: 2,
      worsened_count: 0,
    });
    expect((await readItem(org, hours.id)).pending!.evaluation).toMatchObject({
      state: "done",
      worsened_count: 0,
    });
  });
});

// ----- The confirmation to publish -----

describe("the confirmation to publish", () => {
  /** Nothing of a publication was written: the change is still pending, and the item as it was. */
  async function nothingPublished(s: Seeded, item: ItemRef, state: string): Promise<void> {
    expect(await versionRow(s.changeId)).toMatchObject({ state });
    expect((await itemRow(item.id)).revision).toBe(item.revision);
    // The two publications of the seeding, and no other.
    expect(await auditOf(s.org, "faq.item_published")).toHaveLength(2);
    expect((await stateRow(s.org))!.content_version).toBe(2);
    expect((await readItem(s.org, item.id)).published!.answer).toBe(HOURS_ANSWER);
  }

  /** The last publication recorded for the organization. */
  async function lastPublication(organizationId: string): Promise<AuditRow> {
    return (await auditOf(organizationId, "faq.item_published")).at(-1)!;
  }

  it("missing: a change that no round evaluated asks for it; confirmed, it is published and the audit trail says so", async () => {
    const s = await seedChange();
    const { org, hours } = s;

    // A draft published without ever going to review.
    const refused = await publish(org, hours);
    expect(confirmationOf(refused)).toEqual({
      state: "missing",
      run_id: null,
      worsened_count: 0,
      question_ids: [],
    });
    await nothingPublished(s, hours, "draft");
    // `false` is the same as leaving it out.
    expect(confirmationOf(await publish(org, hours, false)).state).toBe("missing");
    await nothingPublished(s, hours, "draft");

    const published = itemOf(await publish(org, hours, true));

    expect(published).toMatchObject({ status: "published", pending: null });
    expect(published.published!.answer).toBe(HOURS_CHANGED);
    expect(published.revision).toBe(hours.revision + 1);
    const event = await lastPublication(org);
    expect(event.after_json).toMatchObject({
      status: "published",
      revision: published.revision,
      published_version_id: s.changeId,
      pending_version_id: null,
      evaluation: {
        confirmed: true,
        state: "missing",
        run_id: null,
        worsened_count: 0,
        questions: [],
      },
    });
    // Nothing of it was promoted: there was no round.
    expect((await questionRow(s.onHours)).last_run_id).not.toBeNull();
    expect(await stateRow(org)).toMatchObject({ content_version: 3, results_run_id: null });
  });

  it("running: a round still on its way asks for it", async () => {
    const s = await seedChange();
    const { org } = s;
    const { submitted, runId } = await submitAndTake(org, s.hours);

    expect(confirmationOf(await publish(org, submitted))).toEqual({
      state: "running",
      run_id: runId,
      worsened_count: 0,
      question_ids: [],
    });
    await nothingPublished(s, submitted, "in_review");

    itemOf(await publish(org, submitted, true));

    expect((await lastPublication(org)).after_json!["evaluation"]).toEqual({
      confirmed: true,
      state: "running",
      run_id: runId,
      worsened_count: 0,
      questions: [],
    });
    // The published version keeps the round it was published with, still on its way.
    expect((await readItem(org, s.hours.id)).published!.evaluation).toMatchObject({
      state: "running",
      run_id: runId,
    });
  });

  it("failed: a round that ended with no result asks for it, by the harness's code or by its deadline", async () => {
    const s = await seedChange();
    const { org } = s;
    const { submitted, request, runId } = await submitAndTake(org, s.hours);
    await apply(failedResult(request.data, "llm_failed"));

    expect(confirmationOf(await publish(org, submitted))).toEqual({
      state: "failed",
      run_id: runId,
      worsened_count: 0,
      question_ids: [],
    });
    await nothingPublished(s, submitted, "in_review");
    expect((await readItem(org, s.hours.id)).pending!.evaluation).toMatchObject({
      state: "failed",
      error_code: "llm_failed",
    });

    itemOf(await publish(org, submitted, true));
    expect((await lastPublication(org)).after_json!["evaluation"]).toMatchObject({
      confirmed: true,
      state: "failed",
      run_id: runId,
    });

    // Another change, whose round gets no result by its deadline.
    const again = await saveItem(org, await readItem(org, s.hours.id), {
      answer: `We open at eleven. ${CONTENT}`,
    });
    const late = await submitAndTake(org, again);
    expect(await sync.runFaqSweep(new Date(Date.now() + 1_801_000))).toMatchObject({
      ai_timed_out: 1,
    });
    expect(confirmationOf(await publish(org, late.submitted))).toMatchObject({
      state: "failed",
      run_id: late.runId,
    });
    expect((await readItem(org, s.hours.id)).pending!.evaluation).toMatchObject({
      state: "failed",
      error_code: "timeout",
    });
  });

  it("worse: a round that shows a question got worse asks for it, naming the questions by id; confirmed, the audit trail holds their text", async () => {
    // Both item questions passed before; with the change, both fail.
    const s = await seedReviewed((seeded) => [
      answered(seeded.onHours, false),
      answered(seeded.onCards, false),
      handedOver(seeded.offBase, true),
    ]);
    const { org, submitted, runId, onHours, onCards } = s;
    // The cards question failed before the round: failing again is not worse.
    expect((await runRow(runId)).worsened_count).toBe(1);

    const refused = await publish(org, submitted);
    expect(confirmationOf(refused)).toEqual({
      state: "worse",
      run_id: runId,
      worsened_count: 1,
      question_ids: [onHours],
    });
    await nothingPublished(s, submitted, "in_review");
    // No text of a question, an answer or a sentence in what was answered or logged.
    expect(refused.body).not.toContain(CONTENT);
    expect(refused.body).not.toContain("Seeded question");
    expect(logLines.join("\n")).not.toContain(CONTENT);
    expect(logLines.join("\n")).not.toContain("Seeded question");

    itemOf(await publish(org, submitted, true));

    const question = await questionRow(onHours);
    expect((await lastPublication(org)).after_json!["evaluation"]).toEqual({
      confirmed: true,
      state: "worse",
      run_id: runId,
      worsened_count: 1,
      // The audit trail of the organization holds its texts.
      questions: [{ id: onHours, text: question.text }],
    });
    expect(question.text).toContain(CONTENT);
    expect((await questionRow(onCards)).text).toContain(CONTENT);
    // Still no text in a log line.
    expect(logLines.join("\n")).not.toContain(CONTENT);
  });

  it("nothing worse: a done round asks for nothing, the confirmation is ignored, and the event gains nothing", async () => {
    const s = await seedReviewed();
    const { org, submitted } = s;

    const published = itemOf(await publish(org, submitted));

    expect(published).toMatchObject({ status: "published", pending: null });
    const first = await lastPublication(org);
    expect(first.after_json).toEqual({
      status: "published",
      revision: published.revision,
      published_version_id: s.changeId,
      pending_version_id: null,
    });

    // Another change, reviewed with nothing worse, published with a confirmation nobody needed.
    const again = await saveItem(org, published, { answer: `We open at eleven. ${CONTENT}` });
    const next = await submitAndTake(org, again);
    await apply(
      doneResult(next.request.data, [
        answered(s.onHours, true),
        leftAlone(s.onCards),
        leftAlone(s.offBase),
      ]),
    );
    const confirmed = itemOf(await publish(org, next.submitted, true));
    expect((await lastPublication(org)).after_json).toEqual({
      status: "published",
      revision: confirmed.revision,
      published_version_id: again.pending!.id,
      pending_version_id: null,
    });
  });

  it("is asked after the refusals of the item's own: a stale revision and a missing answer come first", async () => {
    const s = await seedChange();
    const { org, hours } = s;

    const stale = await publish(org, { id: hours.id, revision: hours.revision + 5 });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale).code).toBe("FAQ_VERSION_CONFLICT");

    const unanswered = await createItem(org, { question: `No answer yet? ${CONTENT}` });
    const noAnswer = await publish(org, unanswered);
    expect(noAnswer.statusCode, noAnswer.body).toBe(409);
    expect(errorOf(noAnswer).code).toBe("FAQ_ANSWER_REQUIRED");

    // The role comes before everything: an operator is refused, confirmation or not.
    await pool.query(`UPDATE users SET role = 'operator' WHERE organization_id = $1`, [org]);
    const forbidden = await publish(org, hours, true);
    expect(forbidden.statusCode, forbidden.body).toBe(403);
    await nothingPublished(s, hours, "draft");
  });

  it("the other transitions refuse confirm_evaluation as any unknown field", async () => {
    const { org, hours } = await seedChange();
    for (const action of ["submit", "return-to-draft", "discard-change", "archive", "unarchive"]) {
      const res = await write("POST", orgUrl(org, `/items/${hours.id}/${action}`), login(org), {
        base_revision: hours.revision,
        confirm_evaluation: true,
      });
      expect(res.statusCode, `${action}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    // And a confirmation that is not a yes or a no is refused on a publication.
    const odd = await write("POST", orgUrl(org, `/items/${hours.id}/publish`), login(org), {
      base_revision: hours.revision,
      confirm_evaluation: "yes",
    });
    expect(odd.statusCode, odd.body).toBe(400);
    expect((await itemRow(hours.id)).revision).toBe(hours.revision);
  });

  it("the staff is asked the same, and confirms with its reason", async () => {
    const s = await seedChange();
    const { org, hours } = s;
    const url = staffUrl(org, `/items/${hours.id}/publish`);

    const refused = await call("POST", url, staff("support"), {
      base_revision: hours.revision,
      reason: REASON,
    });
    expect(confirmationOf(refused).state).toBe("missing");
    await nothingPublished(s, hours, "draft");

    const published = itemOf(
      await call("POST", url, staff("support"), {
        base_revision: hours.revision,
        confirm_evaluation: true,
        reason: REASON,
      }),
    );
    expect(published.status).toBe("published");
    const event = (await auditOf(org, "faq.item_published")).at(-1)!;
    expect(event).toMatchObject({
      action: "staff.faq.item_published",
      reason_text: REASON,
      after_json: {
        actor_staff_id: staffIds.support,
        evaluation: { confirmed: true, state: "missing", run_id: null },
      },
    });
  });
});

// ----- After a publication: promoting the results of its round -----

describe("a publication promotes the results of its round", () => {
  /**
   * The seeded organization after a full round over what is published: every
   * question has a last result of that round (the hours question passes, the
   * cards question fails, the off-base one is handed over), and those
   * results are of what is published now.
   */
  async function seedMeasured(): Promise<Seeded & { fullRunId: string }> {
    const s = await seedChange();
    const asked = await write("POST", orgUrl(s.org, RUNS), login(s.org));
    expect(asked.statusCode, asked.body).toBe(202);
    const full = await takeRound();
    await apply(
      doneResult(full.data, [
        answered(s.onHours, true),
        answered(s.onCards, false),
        handedOver(s.offBase, true),
      ]),
    );
    expect(await summaryOf(s.org)).toMatchObject({
      results_current: true,
      results_run_id: full.data.request_id,
    });
    return { ...s, fullRunId: full.data.request_id };
  }

  it("the round of the one change published, with nothing else published since: its results become the questions' last ones, and stay current", async () => {
    const s = await seedMeasured();
    const { org, hours, onHours, onCards, offBase, fullRunId } = s;
    const { submitted, request, runId } = await submitAndTake(org, hours);
    // With the change the hours question fails; the other two were left as they were.
    await apply(
      doneResult(request.data, [answered(onHours, false), leftAlone(onCards), leftAlone(offBase)]),
    );
    const before = await Promise.all([onHours, onCards, offBase].map(questionRow));
    expect(before.map((row) => row.last_run_id)).toEqual([fullRunId, fullRunId, fullRunId]);

    // It got worse, so it is confirmed: that changes nothing of the promotion.
    expect(confirmationOf(await publish(org, submitted)).state).toBe("worse");
    itemOf(await publish(org, submitted, true));

    const after = await Promise.all([onHours, onCards, offBase].map(questionRow));
    // The question the round evaluated carries the round's result: it shows as failed.
    expect(after[0]).toMatchObject({
      last_run_id: runId,
      last_passed: false,
      last_outcome: "answered",
    });
    expect(after[0]!.last_evaluated_at!.getTime()).toBeGreaterThan(
      before[0]!.last_evaluated_at!.getTime(),
    );
    // Not a change to the question.
    expect(after[0]!.updated_at).toEqual(before[0]!.updated_at);
    // What the round did not evaluate keeps the result it had.
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
    // The last results are of what is published now, and of this round.
    expect(await stateRow(org)).toMatchObject({
      content_version: 3,
      results_content_version: 3,
      results_run_id: runId,
    });
    expect(await summaryOf(org)).toMatchObject({
      results_current: true,
      results_run_id: runId,
      measured: 3,
      passed: 1,
    });
    // The last full round is still the full one.
    expect((await summaryOf(org)).last_full_run).toMatchObject({ id: fullRunId });
  });

  it("a round of two changes is not promoted: it measured both, and one is published", async () => {
    const s = await seedMeasured();
    const { org, hours, cards, onHours, onCards, offBase, fullRunId } = s;
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });
    const bulk = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "submit",
      items: [hours, cardsChange].map((item) => ({
        item_id: item.id,
        base_revision: item.revision,
      })),
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    const request = await takeRound();
    expect(payloadOf(request).changes).toHaveLength(2);
    await apply(
      doneResult(request.data, [
        answered(onHours, true),
        answered(onCards, true),
        leftAlone(offBase),
      ]),
    );
    const before = await Promise.all([onHours, onCards, offBase].map(questionRow));

    itemOf(await publish(org, await readItem(org, hours.id)));

    expect(await Promise.all([onHours, onCards, offBase].map(questionRow))).toEqual(before);
    // The publication alone leaves the results older than what is published.
    expect(await stateRow(org)).toMatchObject({
      content_version: 3,
      results_content_version: 2,
      results_run_id: fullRunId,
    });
    expect((await summaryOf(org)).results_current).toBe(false);
  });

  it("something published between the round and the publication: not promoted", async () => {
    const s = await seedMeasured();
    const { org, onHours, onCards, offBase, fullRunId } = s;
    const { submitted, request } = await submitAndTake(org, s.hours);
    await apply(
      doneResult(request.data, [answered(onHours, true), leftAlone(onCards), leftAlone(offBase)]),
    );
    // Another item is published meanwhile: the round is of an older content.
    await publishedItem(org, {
      question: `Is there parking? ${CONTENT}`,
      answer: `Yes. ${CONTENT}`,
    });
    expect((await stateRow(org))!.content_version).toBe(3);
    const before = await Promise.all([onHours, onCards, offBase].map(questionRow));

    itemOf(await publish(org, submitted));

    expect(await Promise.all([onHours, onCards, offBase].map(questionRow))).toEqual(before);
    expect(await stateRow(org)).toMatchObject({
      content_version: 4,
      results_content_version: 2,
      results_run_id: fullRunId,
    });
  });

  it("results that were already old: the questions take theirs, and the state is not touched", async () => {
    // No full round ever ran: the organization holds no results.
    const s = await seedReviewed();
    const { org, submitted, runId, onHours, onCards } = s;
    const cardsBefore = await questionRow(onCards);

    itemOf(await publish(org, submitted));

    expect(await questionRow(onHours)).toMatchObject({ last_run_id: runId, last_passed: true });
    expect(await questionRow(onCards)).toEqual(cardsBefore);
    expect(await stateRow(org)).toMatchObject({
      content_version: 3,
      results_content_version: null,
      results_run_id: null,
    });
    expect((await summaryOf(org)).results_current).toBeNull();
  });

  it("results older than what is published stay older: the round is promoted to the questions only", async () => {
    const s = await seedMeasured();
    const { org, onHours, onCards, offBase, fullRunId } = s;
    // Something is published after the full round: its results are of an older content.
    await publishedItem(org, {
      question: `Is there parking? ${CONTENT}`,
      answer: `Yes. ${CONTENT}`,
    });
    const { submitted, request, runId } = await submitAndTake(org, s.hours);
    expect((await runRow(runId)).content_version).toBe(3);
    await apply(
      doneResult(request.data, [answered(onHours, true), leftAlone(onCards), leftAlone(offBase)]),
    );

    itemOf(await publish(org, submitted));

    expect((await questionRow(onHours)).last_run_id).toBe(runId);
    expect(await stateRow(org)).toMatchObject({
      content_version: 4,
      results_content_version: 2,
      results_run_id: fullRunId,
    });
  });

  it("a question changed after the round finished keeps what it has: what was measured is no longer its", async () => {
    const s = await seedMeasured();
    const { org, onHours, onCards, offBase } = s;
    const { submitted, request, runId } = await submitAndTake(org, s.hours);
    await apply(
      doneResult(request.data, [
        answered(onHours, true),
        answered(onCards, true),
        leftAlone(offBase),
      ]),
    );
    // The cards question is rewritten once the round is done: its last result is erased.
    const patched = await write("PATCH", orgUrl(org, `${QUESTIONS}/${onCards}`), login(org), {
      text: `Do you take credit cards? ${CONTENT}`,
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((await questionRow(onCards)).last_run_id).toBeNull();

    itemOf(await publish(org, submitted));

    // The other question the round evaluated takes its result.
    expect(await questionRow(onHours)).toMatchObject({ last_run_id: runId, last_passed: true });
    // The rewritten one does not: the round measured the question it was.
    expect(await questionRow(onCards)).toMatchObject({
      last_run_id: null,
      last_passed: null,
      last_evaluated_at: null,
    });
    expect(await stateRow(org)).toMatchObject({
      results_content_version: 3,
      results_run_id: runId,
    });
  });

  it("a round that is not done is not promoted: still on its way, or failed", async () => {
    const s = await seedMeasured();
    const { org, onHours, fullRunId } = s;
    const running = await submitAndTake(org, s.hours);
    const before = await questionRow(onHours);

    itemOf(await publish(org, running.submitted, true));

    expect(await questionRow(onHours)).toEqual(before);
    expect(await stateRow(org)).toMatchObject({
      content_version: 3,
      results_content_version: 2,
      results_run_id: fullRunId,
    });
    // Its result arrives after the publication: applied to its rows, and promoted nowhere.
    await apply(
      doneResult(running.request.data, [
        answered(onHours, false),
        leftAlone(s.onCards),
        leftAlone(s.offBase),
      ]),
    );
    expect(await questionRow(onHours)).toEqual(before);
    expect((await stateRow(org))!.results_run_id).toBe(fullRunId);

    // And one that failed.
    const again = await saveItem(org, await readItem(org, s.hours.id), {
      answer: `We open at eleven. ${CONTENT}`,
    });
    const failed = await submitAndTake(org, again);
    await apply(failedResult(failed.request.data, "llm_failed"));
    itemOf(await publish(org, failed.submitted, true));
    expect(await questionRow(onHours)).toEqual(before);
    expect(await stateRow(org)).toMatchObject({
      content_version: 4,
      results_content_version: 2,
      results_run_id: fullRunId,
    });
  });
});

// ----- Bulk -----

describe("a bulk submit", () => {
  it("starts one round for the batch, with the changes that were submitted, in the order of the request; its request is about no item", async () => {
    const s = await seedChange();
    const { org, userId, hours, cards } = s;
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });
    const extra = await createItem(org, {
      question: `Is there parking? ${CONTENT}`,
      answer: `Yes. ${CONTENT}`,
    });

    const res = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "submit",
      items: [
        { item_id: cardsChange.id, base_revision: cardsChange.revision },
        // A stale revision: not submitted, so not in the round.
        { item_id: extra.id, base_revision: extra.revision + 3 },
        { item_id: hours.id, base_revision: hours.revision },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as BulkBody).results).toEqual([
      {
        item_id: cardsChange.id,
        ok: true,
        error_code: null,
        revision: cardsChange.revision + 1,
        evaluation: null,
      },
      {
        item_id: extra.id,
        ok: false,
        error_code: "FAQ_VERSION_CONFLICT",
        revision: null,
        evaluation: null,
      },
      {
        item_id: hours.id,
        ok: true,
        error_code: null,
        revision: hours.revision + 1,
        evaluation: null,
      },
    ]);
    // One round, of the two changes, in the order of the request.
    const request = await takeRound();
    expect(
      payloadOf(request).changes!.map((change) => [change.item_id, change.version_id]),
    ).toEqual([
      [cardsChange.id, cardsChange.pending!.id],
      [hours.id, s.changeId],
    ]);
    expect(await runRows(org)).toHaveLength(1);
    expect(await requestRow(request.data.request_id)).toMatchObject({
      kind: "evaluation",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      // Several changes: the request is about none of them.
      item_id: null,
      version_id: null,
    });
    for (const versionId of [cardsChange.pending!.id, s.changeId]) {
      expect((await versionRow(versionId)).evaluation_run_id).toBe(request.data.request_id);
    }
    // Both questions of the changed items are held against the versions in review.
    expect(payloadOf(request).questions.map((q) => q.reference)).toEqual([
      HOURS_CHANGED,
      `Cards and cash. ${CONTENT}`,
      null,
    ]);
    expect((await versionRow(extra.pending!.id)).evaluation_run_id).toBeNull();
  });

  it("fifty-one changes are two rounds: one of fifty, and one of the last change alone", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedQuestion(org);
    const drafts: FaqItemBody[] = [];
    for (let n = 1; n <= CHANGES_PER_ROUND + 1; n++) {
      drafts.push(
        await createItem(org, { question: `Question ${n}? ${CONTENT}`, answer: `Answer ${n}.` }),
      );
    }

    const res = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "submit",
      items: drafts.map((item) => ({ item_id: item.id, base_revision: item.revision })),
    });

    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as BulkBody).results.every((result) => result.ok)).toBe(true);
    const rounds = await takeBatch();
    expect(rounds.map((round) => payloadOf(round).changes!.length)).toEqual([CHANGES_PER_ROUND, 1]);
    expect(
      rounds.flatMap((round) => payloadOf(round).changes!.map((change) => change.item_id)),
    ).toEqual(drafts.map((item) => item.id));
    expect(await runRows(org)).toHaveLength(2);
    // The round of fifty is about no item; the round of one is about its change.
    expect(await requestRow(rounds[0]!.data.request_id)).toMatchObject({
      item_id: null,
      version_id: null,
    });
    const last = drafts.at(-1)!;
    expect(await requestRow(rounds[1]!.data.request_id)).toMatchObject({
      item_id: last.id,
      version_id: last.pending!.id,
    });
    expect((await versionRow(drafts[0]!.pending!.id)).evaluation_run_id).toBe(
      rounds[0]!.data.request_id,
    );
    expect((await versionRow(last.pending!.id)).evaluation_run_id).toBe(rounds[1]!.data.request_id);
  }, 120_000);
});

describe("a bulk publish", () => {
  it("without the confirmation each item that needs one is refused with what to confirm; with it, every item is published", async () => {
    // The hours change was reviewed, and its question got worse.
    const s = await seedReviewed((seeded) => [
      answered(seeded.onHours, false),
      leftAlone(seeded.onCards),
      leftAlone(seeded.offBase),
    ]);
    const { org, submitted, runId, onHours, cards } = s;
    // A change of the cards item that never went to review.
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });
    const items = [submitted, cardsChange].map((item) => ({
      item_id: item.id,
      base_revision: item.revision,
    }));

    const refused = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items,
    });

    expect(refused.statusCode, refused.body).toBe(200);
    expect((refused.json() as BulkBody).results).toEqual([
      {
        item_id: submitted.id,
        ok: false,
        error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
        revision: null,
        evaluation: { state: "worse", run_id: runId, worsened_count: 1, question_ids: [onHours] },
      },
      {
        item_id: cardsChange.id,
        ok: false,
        error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
        revision: null,
        evaluation: { state: "missing", run_id: null, worsened_count: 0, question_ids: [] },
      },
    ]);
    expect(refused.body).not.toContain(CONTENT);
    expect((await stateRow(org))!.content_version).toBe(2);
    expect((await itemRow(submitted.id)).revision).toBe(submitted.revision);

    const confirmed = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items,
      confirm_evaluation: true,
    });

    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect((confirmed.json() as BulkBody).results).toEqual([
      {
        item_id: submitted.id,
        ok: true,
        error_code: null,
        revision: submitted.revision + 1,
        evaluation: null,
      },
      {
        item_id: cardsChange.id,
        ok: true,
        error_code: null,
        revision: cardsChange.revision + 1,
        evaluation: null,
      },
    ]);
    expect((await stateRow(org))!.content_version).toBe(4);
    // Each publication recorded what it confirmed.
    const events = (await auditOf(org, "faq.item_published")).slice(-2);
    expect(
      events.map((event) => (event.after_json!["evaluation"] as ConfirmationBody).state),
    ).toEqual(["worse", "missing"]);
  });

  it("confirm_evaluation is refused with another action, naming the field, and nothing runs", async () => {
    const { org, hours } = await seedChange();
    for (const action of ["submit", "archive"]) {
      for (const confirm_evaluation of [true, false]) {
        const res = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
          action,
          items: [{ item_id: hours.id, base_revision: hours.revision }],
          confirm_evaluation,
        });
        expect(res.statusCode, `${action}: ${res.body}`).toBe(400);
        const error = errorOf(res);
        expect(error.code).toBe("INVALID_INPUT");
        expect(JSON.stringify(error.details)).toContain("confirm_evaluation");
      }
    }
    expect((await itemRow(hours.id)).revision).toBe(hours.revision);
    expect(await requestRows(org)).toEqual([]);
    // The staff's bulk takes it with the reason, as today.
    const byStaff = await call("POST", staffUrl(org, "/items/bulk"), staff("admin"), {
      action: "publish",
      items: [{ item_id: hours.id, base_revision: hours.revision }],
      confirm_evaluation: true,
      reason: REASON,
    });
    expect(byStaff.statusCode, byStaff.body).toBe(200);
    expect((byStaff.json() as BulkBody).results.map((result) => result.ok)).toEqual([true]);
  });
});

// ----- A return to draft -----

describe("a return to draft", () => {
  it("clears the round the version recorded; the round ends by itself, attached to no version; submitting again starts another", async () => {
    const { org, hours, changeId, onHours, onCards, offBase } = await seedChange();
    const first = await submitAndTake(org, hours);

    const returned = await transition(org, first.submitted, "return-to-draft");

    expect(returned.pending).toMatchObject({ state: "draft", evaluation: null });
    expect(await versionRow(changeId)).toMatchObject({
      state: "draft",
      evaluation_run_id: null,
      evaluation_skip: null,
    });
    // The round is still there, on its way, and no version names it.
    expect(await requestRow(first.runId)).toMatchObject({ state: "queued" });
    const naming = await pool.query(
      `SELECT 1 FROM faq_item_versions WHERE evaluation_run_id = $1`,
      [first.runId],
    );
    expect(naming.rows).toHaveLength(0);
    // A draft that no round evaluated asks for the confirmation.
    expect(confirmationOf(await publish(org, returned))).toMatchObject({
      state: "missing",
      run_id: null,
    });

    // The text is changed, and the change is sent to review again.
    const edited = await saveItem(org, returned, { answer: `We open at eleven. ${CONTENT}` });
    const second = await submitAndTake(org, edited);

    expect(second.runId).not.toBe(first.runId);
    expect(await runRows(org)).toHaveLength(2);
    expect((await versionRow(changeId)).evaluation_run_id).toBe(second.runId);
    expect(payloadOf(second.request).changes![0]!.answer).toBe(`We open at eleven. ${CONTENT}`);
    expect(second.submitted.pending!.evaluation).toMatchObject({
      state: "running",
      run_id: second.runId,
    });

    // The result of the round left behind is applied to its own rows, and shown on no version.
    await apply(
      doneResult(first.request.data, [
        answered(onHours, false),
        leftAlone(onCards),
        leftAlone(offBase),
      ]),
    );
    expect((await runRow(first.runId)).worsened_count).toBe(1);
    expect((await readItem(org, hours.id)).pending!.evaluation).toMatchObject({
      state: "running",
      run_id: second.runId,
    });
  });
});

// ----- When no round is made -----

describe("when no round is made", () => {
  it("at the day's limit of review rounds the version records it, and publishing asks as for a change no round evaluated", async () => {
    configure("FAQ_AI_EVALUATION_REVIEW_PER_DAY", "1");
    const { org, hours, changeId, cards } = await seedChange();
    // The one round of the day: it fails, and counts all the same.
    const first = await submitAndTake(org, hours);
    await apply(failedResult(first.request.data, "llm_failed"));
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });

    const submitted = await transition(org, cardsChange, "submit");

    expect(submitted.pending_state).toBe("in_review");
    expect(submitted.pending!.evaluation).toEqual({
      state: "skipped",
      skip: "limit",
      run_id: null,
      error_code: null,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });
    expect(await versionRow(cardsChange.pending!.id)).toMatchObject({
      evaluation_run_id: null,
      evaluation_skip: "limit",
    });
    // No second round: no row, no job.
    expect(await runRows(org)).toHaveLength(1);
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeBatch()).toEqual([]);
    // The first change keeps its round.
    expect((await versionRow(changeId)).evaluation_run_id).toBe(first.runId);
    // Recording the reason is not a write of content either.
    expect((await itemRow(cards.id)).revision).toBe(submitted.revision);

    expect(confirmationOf(await publish(org, submitted))).toEqual({
      state: "missing",
      run_id: null,
      worsened_count: 0,
      question_ids: [],
    });
    itemOf(await publish(org, submitted, true));

    // The limit of the full rounds a person asks for is another: one still goes through.
    const full = await write("POST", orgUrl(org, RUNS), login(org));
    expect(full.statusCode, full.body).toBe(202);
  });

  it("with the requests turned off the version records it; publishing asks for nothing while they are off, and asks once they are on", async () => {
    const { org, hours, changeId, cards } = await seedChange();
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });
    configure("FAQ_AI_ENABLED", "false");

    const submitted = await transition(org, hours, "submit");
    const other = await transition(org, cardsChange, "submit");

    expect(submitted.pending!.evaluation).toMatchObject({
      state: "skipped",
      skip: "ai_disabled",
      run_id: null,
    });
    for (const versionId of [changeId, cardsChange.pending!.id]) {
      expect(await versionRow(versionId)).toMatchObject({
        state: "in_review",
        evaluation_run_id: null,
        evaluation_skip: "ai_disabled",
      });
    }
    expect(await requestRows(org)).toEqual([]);
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);

    // Turned off, nothing is asked: the publication goes through.
    const published = itemOf(await publish(org, submitted));
    expect(published.status).toBe("published");
    expect((await auditOf(org, "faq.item_published")).at(-1)!.after_json).not.toHaveProperty(
      "evaluation",
    );
    // The version keeps saying why no round was made.
    expect(published.published!.evaluation).toMatchObject({
      state: "skipped",
      skip: "ai_disabled",
    });

    // Turned on again: the other change has no round, and that is asked.
    configure("FAQ_AI_ENABLED", "true");
    expect(confirmationOf(await publish(org, other))).toEqual({
      state: "missing",
      run_id: null,
      worsened_count: 0,
      question_ids: [],
    });
  });

  it("with no test question in use nothing is asked and nothing is recorded", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    // A question that is turned off, and another organization's, do not count.
    await seedQuestion(org, { active: false });
    await seedQuestion(await seedOrganization());
    const draft = await createItem(org);

    const submitted = await transition(org, draft, "submit");

    expect(submitted.pending!.evaluation).toBeNull();
    expect(await versionRow(draft.pending!.id)).toMatchObject({
      evaluation_run_id: null,
      evaluation_skip: null,
    });
    expect(await requestRows(org)).toEqual([]);
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);
    // Not even the agent's configuration was read: that read would have made its row.
    const configs = await pool.query(`SELECT 1 FROM agent_configs WHERE organization_id = $1`, [
      org,
    ]);
    expect(configs.rows).toHaveLength(0);

    // And the publication asks for nothing, confirmed or not.
    const published = itemOf(await publish(org, submitted));
    expect(published.status).toBe("published");
    expect((await auditOf(org, "faq.item_published"))[0]!.after_json).not.toHaveProperty(
      "evaluation",
    );
    const again = await saveItem(org, published, { answer: `We open at eleven. ${CONTENT}` });
    itemOf(await publish(org, again, true));
    expect((await auditOf(org, "faq.item_published"))[1]!.after_json).not.toHaveProperty(
      "evaluation",
    );
  });

  it("with agent profiles that are not valid nothing is recorded, nothing of them is said, and the submit stands", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedQuestion(org);
    await seedInvalidProfiles(org);
    const draft = await createItem(org);

    const submitted = await transition(org, draft, "submit");

    expect(submitted).toMatchObject({ status: "in_review" });
    expect(submitted.pending!.evaluation).toBeNull();
    expect(await versionRow(draft.pending!.id)).toMatchObject({
      state: "in_review",
      evaluation_run_id: null,
      evaluation_skip: null,
    });
    expect(await requestRows(org)).toEqual([]);
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);
    const logged = logLines.join("\n");
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("orphan");
    // The change has no round: publishing asks.
    expect(confirmationOf(await publish(org, submitted)).state).toBe("missing");
  });
});

// ----- Several at once -----

describe("submits at once", () => {
  it("two changes submitted at once get a round each: review rounds do not hold each other back", async () => {
    const { org, hours, changeId, cards } = await seedChange();
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });

    const [first, second] = await Promise.all([
      transition(org, hours, "submit"),
      transition(org, cardsChange, "submit"),
    ]);

    expect(first.pending!.evaluation).toMatchObject({ state: "running" });
    expect(second.pending!.evaluation).toMatchObject({ state: "running" });
    const rounds = await takeBatch();
    expect(rounds).toHaveLength(2);
    expect(await runRows(org)).toHaveLength(2);
    // Each round carries its own change, and each version its own round.
    const byVersion = new Map(
      rounds.map((round) => [payloadOf(round).changes![0]!.version_id, round.data.request_id]),
    );
    expect(rounds.every((round) => payloadOf(round).changes!.length === 1)).toBe(true);
    expect((await versionRow(changeId)).evaluation_run_id).toBe(byVersion.get(changeId));
    expect((await versionRow(cardsChange.pending!.id)).evaluation_run_id).toBe(
      byVersion.get(cardsChange.pending!.id),
    );
    expect(byVersion.size).toBe(2);
  });

  it("the same change submitted twice at once goes to review once, with one round", async () => {
    const { org, hours } = await seedChange();
    const send = () =>
      write("POST", orgUrl(org, `/items/${hours.id}/submit`), login(org), {
        base_revision: hours.revision,
      });

    const answers = await Promise.all([send(), send()]);

    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    const refused = answers.find((res) => res.statusCode === 409)!;
    expect(["FAQ_VERSION_CONFLICT", "FAQ_INVALID_STATE"]).toContain(errorOf(refused).code);
    expect(await takeBatch()).toHaveLength(1);
    expect(await runRows(org)).toHaveLength(1);
  });
});

// ----- A review round and a full round -----

describe("a review round and a full round", () => {
  it("do not hold each other back, and a review round is not the full round the summary shows", async () => {
    const { org, hours, cards } = await seedChange();
    const review = await submitAndTake(org, hours);

    // A review round on its way: a full round is taken all the same.
    const asked = await write("POST", orgUrl(org, RUNS), login(org));
    expect(asked.statusCode, asked.body).toBe(202);
    const full = await takeRound();
    expect(payloadOf(full)).toMatchObject({ mode: "full" });
    expect(payloadOf(full).changes).toBeUndefined();
    // The full round is of what is published: the change in review is not laid over it.
    expect(payloadOf(full).questions[0]!.reference).toBe(HOURS_ANSWER);
    expect(await summaryOf(org)).toMatchObject({ queued_full_run_id: full.data.request_id });

    // A full round on its way: another change still gets its review round.
    const cardsChange = await saveItem(org, cards, { answer: `Cards and cash. ${CONTENT}` });
    const second = await submitAndTake(org, cardsChange);
    expect(payloadOf(second.request)).toMatchObject({ mode: "review" });
    expect((await runRows(org)).map((row) => row.mode)).toEqual(["review", "full", "review"]);
    // A second full round is still refused while the first is on its way.
    const again = await write("POST", orgUrl(org, RUNS), login(org));
    expect(again.statusCode, again.body).toBe(409);
    expect(errorOf(again).details).toMatchObject({ reason: "evaluation_running" });
    // The list of rounds shows them by mode.
    const listed = await call("GET", orgUrl(org, `${RUNS}?mode=review`), login(org));
    expect((listed.json() as { data: RunBody[] }).data.map((run) => run.id)).toEqual([
      second.runId,
      review.runId,
    ]);
  });
});

// ----- A queue that does not answer -----

describe("a batch queue that does not answer", () => {
  it("the submit is answered all the same; the round's request is failed with not_queued, and publishing says it failed", async () => {
    const org = await seedOrganization();
    await seedQuestion(org);
    await seedAgentText(org);
    const created = itemOf(
      await call("POST", staffUrl(org, "/items"), staff("admin"), {
        question: HOURS_QUESTION,
        answer: HOURS_ANSWER,
        reason: REASON,
      }),
      201,
    );
    // Writes to Redis wait: the job cannot be put on the queue. The pause
    // ends by itself, in case the case does not get to lift it.
    await queueConnection.call("CLIENT", "PAUSE", "20000", "WRITE");
    let res: LightMyRequestResponse;
    const started = Date.now();
    try {
      // As staff: nothing on the way to the route writes to Redis.
      res = await call("POST", staffUrl(org, `/items/${created.id}/submit`), staff("admin"), {
        base_revision: created.revision,
        reason: REASON,
      });
    } finally {
      await queueConnection.call("CLIENT", "UNPAUSE");
    }

    // The route waited for the queue about two seconds, not for the pause.
    expect(Date.now() - started).toBeLessThan(15_000);
    const submitted = itemOf(res);
    expect(submitted.status).toBe("in_review");
    const [row] = await requestRows(org);
    expect(row).toMatchObject({
      kind: "evaluation",
      state: "failed",
      error_code: "not_queued",
      result_json: null,
    });
    // The version keeps the round, and shows what became of it.
    expect(await versionRow(created.pending!.id)).toMatchObject({
      evaluation_run_id: row!.id,
      evaluation_skip: null,
    });
    expect(submitted.pending!.evaluation).toMatchObject({
      state: "failed",
      run_id: row!.id,
      error_code: "not_queued",
    });
    expect(res.body).not.toContain("Redis");
    expect(logLines.join("\n")).not.toContain(CONTENT);

    const refused = await call(
      "POST",
      staffUrl(org, `/items/${created.id}/publish`),
      staff("admin"),
      { base_revision: submitted.revision, reason: REASON },
    );
    expect(confirmationOf(refused)).toEqual({
      state: "failed",
      run_id: row!.id,
      worsened_count: 0,
      question_ids: [],
    });
    // The job given up on may still have reached the queue: it is nobody's now.
    sync.__resetIndexEnqueueForTests();
    await takeBatch();
  });
});

// ----- What a version shows -----

describe("the evaluation of a change on the version", () => {
  it("the item shows it on its pending and on its published version, and the versions list on each", async () => {
    const s = await seedReviewed();
    const { org, submitted, runId, onHours, onCards, offBase } = s;
    const done = {
      state: "done",
      skip: null,
      run_id: runId,
      error_code: null,
      evaluated_count: 1,
      passed_before: 1,
      measured_before: 2,
      passed_after: 1,
      measured_after: 2,
      worsened_count: 0,
    };
    expect((await readItem(org, submitted.id)).pending!.evaluation).toEqual(done);

    // Published, the version keeps the evaluation it was published with.
    const published = itemOf(await publish(org, submitted));
    expect(published.published!.evaluation).toEqual(done);
    expect(published.pending).toBeNull();

    // A new change, sent to review: the item shows both.
    const again = await saveItem(org, published, { answer: `We open at eleven. ${CONTENT}` });
    const next = await submitAndTake(org, again);
    const shown = await readItem(org, submitted.id);
    expect(shown.published!.evaluation).toEqual(done);
    expect(shown.pending!.evaluation).toMatchObject({ state: "running", run_id: next.runId });

    // The versions, the newest first: in review, published, and the one that was replaced.
    const versions = await readVersions(org, submitted.id);
    expect(versions.map((version) => [version.state, version.evaluation?.state ?? null])).toEqual([
      ["in_review", "running"],
      ["published", "done"],
      ["superseded", null],
    ]);
    // The staff reads the same.
    const byStaff = await call("GET", staffUrl(org, `/items/${submitted.id}`), staff("observer"));
    expect((byStaff.json() as FaqItemBody).pending!.evaluation).toMatchObject({
      state: "running",
      run_id: next.runId,
    });
    // Reading it is no write: the round's result still applies.
    await apply(
      doneResult(next.request.data, [
        answered(onHours, true),
        leftAlone(onCards),
        leftAlone(offBase),
      ]),
    );
    expect((await readItem(org, submitted.id)).pending!.evaluation).toMatchObject({
      state: "done",
      run_id: next.runId,
    });
  });
});

// ----- No text where it does not belong -----

describe("the texts of a change and of its round", () => {
  it("go to the job, to the rows of the round's results and to the audit trail: never to a log line, an error or a request row", async () => {
    const s = await seedChange();
    const { org, hours, onHours, onCards, offBase } = s;

    // A submit, its round, a result that got worse, refusals and a confirmed publication.
    const { submitted, request, runId } = await submitAndTake(org, hours);
    expect(JSON.stringify(request.data)).toContain(CONTENT);
    const refusedRunning = await publish(org, submitted);
    await apply(
      doneResult(request.data, [answered(onHours, false), leftAlone(onCards), leftAlone(offBase)]),
    );
    const refusedWorse = await publish(org, submitted);
    const bulkRefused = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items: [{ item_id: submitted.id, base_revision: submitted.revision }],
    });
    itemOf(await publish(org, submitted, true));
    // A change with no round at all, and one whose round fails.
    const again = await saveItem(org, await readItem(org, hours.id), {
      answer: `We open at eleven. ${CONTENT}`,
    });
    const refusedMissing = await publish(org, again);
    const failed = await submitAndTake(org, again);
    await apply(failedResult(failed.request.data, "llm_invalid_output"));
    const refusedFailed = await publish(org, failed.submitted);

    // No refusal carries a text.
    for (const res of [refusedRunning, refusedWorse, bulkRefused, refusedMissing, refusedFailed]) {
      expect(res.body).not.toContain(CONTENT);
      expect(res.body).not.toContain("Seeded question");
    }
    expect(confirmationOf(refusedWorse).question_ids).toEqual([onHours]);
    // The rows of a round's results hold the answer and the judge's sentence.
    expect(JSON.stringify(await resultRows(runId))).toContain(CONTENT);
    // No request row and no round row carries a text, whatever became of the round.
    const rows = await requestRows(org);
    expect(rows.map((row) => [row.kind, row.state])).toEqual([
      ["evaluation", "done"],
      ["evaluation", "failed"],
    ]);
    expect(JSON.stringify(rows)).not.toContain(CONTENT);
    expect(JSON.stringify(await runRows(org))).not.toContain(CONTENT);
    // The audit trail of the organization holds the text of the question that got worse.
    const publication = (await auditOf(org, "faq.item_published")).at(-1)!;
    expect(JSON.stringify(publication.after_json)).toContain(CONTENT);
    // No log line carries a text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("Seeded question");
    expect(logged).not.toContain("opening hours");
  });
});
