/**
 * Integration test — the rounds of the FAQ evaluation (harness contract
 * 1.5.0, `ai.evaluate`), the content version of what is published and the
 * confidence of each item, against a real Postgres and a real Redis:
 *
 *   POST …/faq/evaluation/runs            (organization and staff)  → 202 the round
 *   GET  …/faq/evaluation/runs            (organization and staff)  → 200 a page of rounds
 *   GET  …/faq/evaluation/runs/{run_id}   (organization and staff)  → 200 the round, its results
 *   GET  …/faq/items, …/faq/items/{id}    → `confidence`, `confidence_below`
 *   GET  …/faq/summary                    → `evaluation`
 *   the harness's result                  → the rows of the round, its totals,
 *                                           the last result of each question
 *   a generation that added questions     → a round the system starts by itself
 *   the sweep                             → `timeout` at the deadline
 *
 * There is no harness here. The test stands in its place: it reads the batch
 * queue itself (`takeRound`), and hands the results to `applyIndexResult` as
 * the worker process would. The deadline runs through `runFaqSweep` with a
 * clock the test moves forward.
 *
 * Callers, made the real way: a Bevox login through its test seam
 * (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true, as `test_clerk_user`, whose `users` row a
 * case inserts with the role under test); a partner's person, with an access
 * token obtained by a grant and its redeem; a partner key, issued at run
 * time; and staff accounts that log in through the staff session route. No
 * key or token is written in this file; the secrets are obviously fake.
 * The test login belongs to one organization at a time: what a case needs in
 * a second organization is done by the staff.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user, partner
 * row, agent configuration and Redis key is removed and the environment
 * restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries a text. `CONTENT` stands for the
 * organization's content: it is in every question, answer, expected text and
 * agent prompt, and in every answer of the AI and sentence of the judge a
 * result brings. The job carries the first four; the rows of a round's
 * results keep the last two. None of them may be in a log line, an error or
 * the row of a round's request.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-evaluation-runs.test.ts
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
const CONTENT = "CONTENT-evaluation-round-9d2c";

const ITEM_QUESTION = `What are your opening hours? ${CONTENT}`;
const ITEM_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;
const EXPECTED = `No, we are closed on Sundays. ${CONTENT}`;
const PROMPT = `You are the assistant of an example clinic. ${CONTENT}`;
const AI_ANSWER = `We open at nine. ${CONTENT}`;
const JUDGE_SENTENCE = `The answer agrees with the reference. ${CONTENT}`;

const BATCH_QUEUE = "bevox.knowledge.batch";
const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_GENERATE_PER_DAY",
  "FAQ_AI_EVALUATION_FULL_PER_DAY",
  "FAQ_AI_EVALUATION_TIMEOUT_SECONDS",
  "FAQ_AI_REQUEST_TIMEOUT_SECONDS",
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
const GENERATE = "/evaluation/questions/generate";

interface ConfidenceBody {
  passed: number;
  measured: number;
  rate: number;
}
interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  updated_at: string;
  confidence: ConfidenceBody | null;
  published: { id: string; question: string; answer: string | null } | null;
  pending: { id: string; question: string; answer: string | null } | null;
}
interface ItemPageBody {
  data: Array<{ id: string; status: string; confidence: ConfidenceBody | null }>;
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface QuestionBody {
  id: string;
  text: string;
  expectation: string;
  item_id: string | null;
  active: boolean;
  last_result: {
    passed: boolean;
    outcome: string;
    evaluated_at: string;
    run_id: string;
  } | null;
  updated_at: string;
}
interface RunBody {
  id: string;
  organization_id: string;
  mode: string;
  trigger: string;
  state: string;
  error_code: string | null;
  requested_by: { type: string; id: string | null };
  content_version: number;
  content_current: boolean;
  question_count: number;
  evaluated_count: number | null;
  passed_before: number | null;
  measured_before: number | null;
  passed_after: number | null;
  measured_after: number | null;
  worsened_count: number | null;
  profile: string | null;
  answer_model: string | null;
  judge_model: string | null;
  usage: Record<string, unknown> | null;
  created_at: string;
  deadline_at: string;
  finished_at: string | null;
}
interface ResultBody {
  question_id: string;
  question: { text: string; expectation: string; item_id: string | null; active: boolean };
  expect: string;
  passed_before: boolean | null;
  evaluated: boolean;
  outcome: string | null;
  handoff_cause: string | null;
  passed: boolean | null;
  judged: boolean;
  reason: string | null;
  answer: string | null;
  retrieved_item_ids: string[];
  reference_retrieved: boolean | null;
  best_score: number | null;
}
interface RunDetailBody {
  run: RunBody;
  results: ResultBody[];
}
interface RunPageBody {
  data: RunBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface EvaluationSummaryBody {
  active_questions: number;
  min_questions: number;
  max_questions: number;
  measured: number;
  passed: number;
  results_current: boolean | null;
  results_run_id: string | null;
  last_full_run: { id: string; completed_at: string; passed: number; measured: number } | null;
  queued_full_run_id: string | null;
  queued_generation_id: string | null;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
/** A row of `faq_evaluation_questions`, as the driver of the test's own pool hands it. */
interface QuestionRow {
  id: string;
  organization_id: string;
  text: string;
  expectation: string;
  item_id: string | null;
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
  input_tokens: number | null;
  model: string | null;
  deadline_at: Date;
  created_at: Date;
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
  profile: string | null;
  answer_model: string | null;
  judge_model: string | null;
  created_at: Date;
}
/** A row of `faq_evaluation_results`. */
interface ResultRow {
  run_id: string;
  question_id: string;
  organization_id: string;
  expect: string;
  passed_before: boolean | null;
  evaluated: boolean | null;
  outcome: string | null;
  handoff_cause: string | null;
  passed: boolean | null;
  judged: boolean | null;
  reason: string | null;
  answer: string | null;
  retrieved_item_ids: string[];
  reference_retrieved: boolean | null;
  best_score: number | null;
}
/** A row of `faq_evaluation_state`. */
interface StateRow {
  organization_id: string;
  content_version: number;
  content_changed_at: Date | null;
  results_content_version: number | null;
  results_run_id: string | null;
}
interface EvaluatePayload {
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

/** Changes the role of the test login of the organization. */
async function setLoginRole(organizationId: string, role: string): Promise<void> {
  await pool.query(`UPDATE users SET role = $2 WHERE organization_id = $1 AND clerk_user_id = $3`, [
    organizationId,
    role,
    LOGIN_CLERK_USER,
  ]);
}

/** The organization's own text for its agent. */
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

function runOf(res: LightMyRequestResponse, status = 202): RunBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as RunBody;
}

/** An item created and published by the login (an admin), with the text given. */
async function publishItem(
  organizationId: string,
  body: Record<string, unknown> = { question: ITEM_QUESTION, answer: ITEM_ANSWER },
): Promise<FaqItemBody> {
  const created = itemOf(
    await write("POST", orgUrl(organizationId, "/items"), login(organizationId), body),
    201,
  );
  return transition(organizationId, created, "publish");
}

/**
 * A transition of an item, as the login unless said otherwise. A publication
 * carries `confirm_evaluation`: once the organization has a test question in
 * use, publishing a change that no review round evaluated asks for it. What
 * is asked and when is not this file's: it is checked in
 * test/integration/faq-evaluation-review.test.ts.
 */
async function transition(
  organizationId: string,
  item: Pick<FaqItemBody, "id" | "revision">,
  action: string,
  headers: Record<string, string> = login(organizationId),
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", orgUrl(organizationId, `/items/${item.id}/${action}`), headers, {
      base_revision: item.revision,
      ...(action === "publish" ? { confirm_evaluation: true } : {}),
    }),
  );
}

/** An item created and published by a staff admin: for an organization the login is not of. */
async function publishItemAsStaff(
  organizationId: string,
  body: Record<string, unknown> = { question: ITEM_QUESTION, answer: ITEM_ANSWER },
): Promise<FaqItemBody> {
  const created = itemOf(
    await call("POST", staffUrl(organizationId, "/items"), staff("admin"), {
      ...body,
      reason: REASON,
    }),
    201,
  );
  return itemOf(
    await call("POST", staffUrl(organizationId, `/items/${created.id}/publish`), staff("admin"), {
      base_revision: created.revision,
      // As `transition`: the organization may have a test question in use by now.
      confirm_evaluation: true,
      reason: REASON,
    }),
  );
}

async function readItem(organizationId: string, itemId: string): Promise<FaqItemBody> {
  return itemOf(
    await call("GET", orgUrl(organizationId, `/items/${itemId}`), login(organizationId)),
  );
}

async function listItems(organizationId: string, query = ""): Promise<ItemPageBody> {
  const res = await call("GET", orgUrl(organizationId, `/items${query}`), login(organizationId));
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ItemPageBody;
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
    text?: string;
    itemId?: string;
    expectedText?: string;
    active?: boolean;
    lastPassed?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  const text = v.text ?? `Seeded question ${id}? ${CONTENT}`;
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

/** Changes a test question as the login. */
async function patchQuestion(
  organizationId: string,
  questionId: string,
  body: Record<string, unknown>,
): Promise<QuestionBody> {
  const res = await write(
    "PATCH",
    orgUrl(organizationId, `${QUESTIONS}/${questionId}`),
    login(organizationId),
    body,
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as QuestionBody;
}

/** Asks for a full round as the login, with no body. */
function askRound(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, RUNS), headers);
}

/** Asks for a full round as a staff member: no reason, no body. */
function askRoundAsStaff(
  organizationId: string,
  role: StaffRole = "admin",
): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, RUNS), staff(role));
}

async function readRun(
  organizationId: string,
  runId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<RunDetailBody> {
  const res = await call("GET", orgUrl(organizationId, `${RUNS}/${runId}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as RunDetailBody;
}

async function listRuns(
  organizationId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<RunPageBody> {
  const res = await call("GET", orgUrl(organizationId, `${RUNS}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as RunPageBody;
}

async function summaryOf(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
  url: (id: string, path?: string) => string = orgUrl,
): Promise<EvaluationSummaryBody> {
  const res = await call("GET", url(organizationId, "/summary"), headers);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { evaluation: EvaluationSummaryBody }).evaluation;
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

async function contentVersion(organizationId: string): Promise<number> {
  return (await stateRow(organizationId))?.content_version ?? 0;
}

/**
 * How many audit events the organization has about its evaluation: the
 * questions, a generation, or a round if one were ever recorded.
 */
async function evaluationEvents(organizationId: string): Promise<number> {
  const res = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_events
      WHERE organization_id = $1 AND action LIKE '%evaluation%'`,
    [organizationId],
  );
  return res.rows[0]!.n;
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

const payloadOf = (request: QueuedRequest) => request.data.payload as unknown as EvaluatePayload;

const USAGE = {
  input_tokens: 42_000,
  output_tokens: 3100,
  cost_usd_micros: 18_500,
  model: "example/answer-model",
};

type Entry = Record<string, unknown>;

/** What the harness says of a question it answered and a model judged. */
function answered(questionId: string, passed: boolean, over: Entry = {}): Entry {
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
    ...over,
  };
}

/** What it says of a question it handed to a person. */
function handedOver(questionId: string, passed: boolean, over: Entry = {}): Entry {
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
    ...over,
  };
}

/**
 * The result the harness sends for a round it finished. `over` replaces keys
 * of the envelope; `said` replaces what the result says besides its entries.
 */
function doneResult(
  request: KnowledgeRequest,
  entries: Entry[],
  over: Record<string, unknown> = {},
  said: Record<string, unknown> = {},
): Record<string, unknown> {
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
      ...said,
    },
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

/** Asks for a round as the login and takes its job off the batch queue. */
async function askAndTake(
  organizationId: string,
): Promise<{ run: RunBody; request: QueuedRequest }> {
  const run = runOf(await askRound(organizationId));
  const request = await takeRound();
  expect(request.data.request_id).toBe(run.id);
  return { run, request };
}

/** Ends the round that is on the batch queue as failed, so that the organization is free again. */
async function failTheRoundOnTheQueue(): Promise<void> {
  const request = await takeRound();
  expect(await sync.applyIndexResult(failedResult(request.data, "llm_failed"))).toBe("applied");
}

/**
 * An organization of the login (an admin) with one published item and three
 * questions in use: one held against the item that passed in its last
 * result, one held against the item that failed, and one that expects a
 * handoff and was never measured. The agent has a text of its own.
 */
async function seedEvaluated(): Promise<{
  org: string;
  userId: string;
  item: FaqItemBody;
  passing: string;
  failing: string;
  fresh: string;
}> {
  const org = await seedOrganization();
  const userId = await seedLogin(org, "admin");
  await seedAgentText(org);
  const item = await publishItem(org);
  const passing = await seedQuestion(org, { itemId: item.id, lastPassed: true });
  const failing = await seedQuestion(org, { itemId: item.id, lastPassed: false });
  const fresh = await seedQuestion(org);
  return { org, userId, item, passing, failing, fresh };
}

const RUN_KEYS = [
  "id",
  "organization_id",
  "mode",
  "trigger",
  "state",
  "error_code",
  "requested_by",
  "content_version",
  "content_current",
  "question_count",
  "evaluated_count",
  "passed_before",
  "measured_before",
  "passed_after",
  "measured_after",
  "worsened_count",
  "profile",
  "answer_model",
  "judge_model",
  "usage",
  "created_at",
  "deadline_at",
  "finished_at",
];

const RESULT_KEYS = [
  "question_id",
  "question",
  "expect",
  "passed_before",
  "evaluated",
  "outcome",
  "handoff_cause",
  "passed",
  "judged",
  "reason",
  "answer",
  "retrieved_item_ids",
  "reference_retrieved",
  "best_score",
];

// ----- Who may ask and read -----

describe("who may ask for a round and read the rounds", () => {
  it("a login with the role admin asks, and reads the round it asked for", async () => {
    const { org, userId } = await seedEvaluated();

    const run = runOf(await askRound(org));

    expect(Object.keys(run).sort()).toEqual([...RUN_KEYS].sort());
    expect(run).toMatchObject({
      organization_id: org,
      mode: "full",
      trigger: "requested",
      state: "queued",
      error_code: null,
      requested_by: { type: "user", id: userId },
      // One publication so far, and nothing published changed since.
      content_version: 1,
      content_current: true,
      question_count: 3,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
      profile: null,
      answer_model: null,
      judge_model: null,
      usage: null,
      finished_at: null,
    });
    // Thirty minutes to answer, by default.
    expect(Date.parse(run.deadline_at) - Date.parse(run.created_at)).toBe(1_800_000);

    const read = await readRun(org, run.id);
    expect(read).toEqual({ run, results: [] });
    const page = await listRuns(org);
    expect(page).toEqual({
      data: [run],
      pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
    });
  });

  it("a login with the role operator reads the rounds and is refused asking for one", async () => {
    const { org } = await seedEvaluated();
    const run = runOf(await askRound(org));
    await setLoginRole(org, "operator");

    expect((await listRuns(org)).data.map((r) => r.id)).toEqual([run.id]);
    expect((await readRun(org, run.id)).run.id).toBe(run.id);
    const refused = await askRound(org);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused)).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "admin" },
    });
    expect(await runRows(org)).toHaveLength(1);
  });

  it("a role below operator, and a person without the faq module, are refused all three", async () => {
    const { org } = await seedEvaluated();
    const run = runOf(await askRound(org));
    const p = await partnerOwning(org);
    const outside = await personOf(p, org, "owner", ["agenda"]);
    await setLoginRole(org, "professional_viewer");

    for (const headers of [login(org), bearer(outside.token)]) {
      const responses = [
        await call("GET", orgUrl(org, RUNS), headers),
        await call("GET", orgUrl(org, `${RUNS}/${run.id}`), headers),
        await write("POST", orgUrl(org, RUNS), headers),
      ];
      for (const res of responses) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }
    expect(await runRows(org)).toHaveLength(1);
  });

  it("a partner key asks and reads; a partner's person by its role; each is recorded as who it is", async () => {
    const org = await seedOrganization();
    await seedQuestion(org);
    const p = await partnerOwning(org);
    const admin = await personOf(p, org, "admin", ["faq"]);
    const operator = await personOf(p, org, "operator", ["faq"]);

    const byKey = runOf(await askRound(org, bearer(p.key)));
    expect(byKey.requested_by).toEqual({ type: "partner", id: p.partnerId });
    expect(await requestRow(byKey.id)).toMatchObject({
      kind: "evaluation",
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });
    await failTheRoundOnTheQueue();

    const byPerson = runOf(await askRound(org, bearer(admin.token)));
    expect(byPerson.requested_by).toEqual({ type: "partner_person", id: admin.personId });
    expect(await requestRow(byPerson.id)).toMatchObject({
      requested_by_type: "partner_person",
      requested_by_id: admin.personId,
    });

    // The person with the role operator reads, and is refused asking.
    for (const headers of [bearer(operator.token), bearer(p.key), bearer(admin.token)]) {
      expect((await listRuns(org, "", headers)).pagination.total).toBe(2);
      expect((await readRun(org, byPerson.id, "", headers)).run.id).toBe(byPerson.id);
    }
    const refused = await askRound(org, bearer(operator.token));
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused).details).toMatchObject({ required_role: "admin" });

    // Never a key or its prefix on a round or its request.
    const stored = JSON.stringify([await runRows(org), await requestRows(org)]);
    expect(stored).not.toContain(p.key);
    expect(stored).not.toContain(p.prefix);
  });

  it("a partner key reaches only its own organizations", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedQuestion(theirs);
    const p = await partnerOwning(mine);
    await partnerOwning(theirs);
    const run = runOf(await askRoundAsStaff(theirs));

    const refused = [
      await call("GET", orgUrl(theirs, RUNS), bearer(p.key)),
      await call("GET", orgUrl(theirs, `${RUNS}/${run.id}`), bearer(p.key)),
      await askRound(theirs, bearer(p.key)),
      // And an organization that does not exist answers the same.
      await call("GET", orgUrl(newId(), RUNS), bearer(p.key)),
      await askRound(newId(), bearer(p.key)),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(404);
    }
    expect(await runRows(theirs)).toHaveLength(1);
    // Its own organization does not show another's round.
    expect((await listRuns(mine, "", bearer(p.key))).data).toEqual([]);
    const elsewhere = await call("GET", orgUrl(mine, `${RUNS}/${run.id}`), bearer(p.key));
    expect(elsewhere.statusCode, elsewhere.body).toBe(404);
  });

  it("asking needs its Idempotency-Key, and a repeated key answers the same round", async () => {
    const { org } = await seedEvaluated();

    const withoutKey = await call("POST", orgUrl(org, RUNS), login(org));
    expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    expect(await runRows(org)).toHaveLength(0);

    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const first = runOf(await call("POST", orgUrl(org, RUNS), headers));
    const again = runOf(await call("POST", orgUrl(org, RUNS), headers));
    expect(again).toEqual(first);
    expect(await runRows(org)).toHaveLength(1);
    expect(await takeBatch()).toHaveLength(1);
  });

  describe("staff", () => {
    it("admin and support ask with no reason; the three roles read; the observer asks for nothing", async () => {
      const org = await seedOrganization();
      await seedQuestion(org);

      const byAdmin = runOf(await askRoundAsStaff(org, "admin"));
      expect(byAdmin).toMatchObject({
        trigger: "requested",
        requested_by: { type: "staff", id: staffIds.admin },
      });
      expect(await requestRow(byAdmin.id)).toMatchObject({
        kind: "evaluation",
        state: "queued",
        requested_by_type: "staff",
        requested_by_id: staffIds.admin,
      });
      await failTheRoundOnTheQueue();
      // With an empty body, as with none.
      const bySupport = runOf(await call("POST", staffUrl(org, RUNS), staff("support"), {}));
      expect(bySupport.requested_by).toEqual({ type: "staff", id: staffIds.support });

      for (const role of ["admin", "support", "observer"] as const) {
        const listed = await call("GET", staffUrl(org, RUNS), staff(role));
        expect(listed.statusCode, `${role}: ${listed.body}`).toBe(200);
        expect((listed.json() as RunPageBody).data.map((r) => r.id)).toEqual([
          bySupport.id,
          byAdmin.id,
        ]);
        const read = await call("GET", staffUrl(org, `${RUNS}/${bySupport.id}`), staff(role));
        expect(read.statusCode, `${role}: ${read.body}`).toBe(200);
        expect((read.json() as RunDetailBody).run.id).toBe(bySupport.id);
      }

      const refused = await askRoundAsStaff(org, "observer");
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorOf(refused).code).toBe("FORBIDDEN");
      expect(await runRows(org)).toHaveLength(2);
      // The round is the record: no audit event, by the staff or by anyone.
      expect(await evaluationEvents(org)).toBe(0);
    });

    it("a reason is refused as any unknown field, and so is any other", async () => {
      const org = await seedOrganization();
      await seedQuestion(org);

      for (const body of [{ reason: REASON }, { mode: "review" }, { questions: [] }]) {
        const res = await call("POST", staffUrl(org, RUNS), staff("admin"), body);
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      expect(await runRows(org)).toHaveLength(0);
      expect(await requestRows(org)).toHaveLength(0);
    });

    it("a disabled organization is read, and refused a round; one that does not exist answers 404", async () => {
      const org = await seedOrganization();
      await seedQuestion(org);
      const run = runOf(await askRoundAsStaff(org));
      await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

      for (const role of ["admin", "support", "observer"] as const) {
        const read = await call("GET", staffUrl(org, `${RUNS}/${run.id}`), staff(role));
        expect(read.statusCode, read.body).toBe(200);
      }
      const refused = await askRoundAsStaff(org);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorOf(refused).code).toBe("ORGANIZATION_DISABLED");

      const unknown = newId();
      const responses = [
        await call("GET", staffUrl(unknown, RUNS), staff("admin")),
        await call("GET", staffUrl(unknown, `${RUNS}/${run.id}`), staff("admin")),
        await askRoundAsStaff(unknown),
      ];
      for (const res of responses) {
        expect(res.statusCode, res.body).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
      await pool.query(`UPDATE organizations SET status = 'active' WHERE id = $1`, [org]);
    });
  });
});

// ----- Asking for a full round -----

describe("asking for a full round", () => {
  it("writes the request, the round and a row per question, and puts its job on the batch queue", async () => {
    const { org, userId, item, passing, failing, fresh } = await seedEvaluated();
    const eventsBefore = await evaluationEvents(org);

    const run = runOf(await askRound(org));

    // The request: of the kind of a round, about no item, with nothing of the questions.
    const [request] = await requestRows(org);
    expect(await requestRows(org)).toHaveLength(1);
    expect(request).toMatchObject({
      id: run.id,
      organization_id: org,
      kind: "evaluation",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      finished_at: null,
    });
    // The round: the same id.
    expect(await runRow(run.id)).toMatchObject({
      id: run.id,
      organization_id: org,
      mode: "full",
      trigger: "requested",
      content_version: 1,
      question_count: 3,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
      profile: null,
      answer_model: null,
      judge_model: null,
    });
    // One row per question: what is expected of it and its last result; the rest waits.
    const empty = {
      evaluated: null,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: null,
      reason: null,
      answer: null,
      retrieved_item_ids: [],
      reference_retrieved: null,
      best_score: null,
    };
    expect(await resultRows(run.id)).toEqual([
      {
        run_id: run.id,
        question_id: passing,
        organization_id: org,
        expect: "answer",
        passed_before: true,
        ...empty,
      },
      {
        run_id: run.id,
        question_id: failing,
        organization_id: org,
        expect: "answer",
        passed_before: false,
        ...empty,
      },
      {
        run_id: run.id,
        question_id: fresh,
        organization_id: org,
        expect: "handoff",
        passed_before: null,
        ...empty,
      },
    ]);

    // The job: on the batch queue, the round's id as its id, tried once, kept one hour.
    const queued = await takeRound();
    expect(queued.jobId).toBe(run.id);
    expect(queued.opts).toMatchObject({
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    expect(queued.data).toMatchObject({
      request_id: run.id,
      organization_id: org,
      kind: "ai.evaluate",
    });
    // Not on the queue of the short requests.
    const short = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
    expect(short.filter((job) => job.name.startsWith("ai."))).toEqual([]);

    const questions = await Promise.all([passing, failing, fresh].map(questionRow));
    expect(payloadOf(queued)).toEqual({
      mode: "full",
      locale: "pt-BR",
      // Exactly what a dispatch of the organization carries.
      agent_config: await profiles.getAgentDispatchConfig(org),
      questions: [
        {
          question_id: passing,
          text: questions[0]!.text,
          expect: "answer",
          reference: ITEM_ANSWER,
          item_id: item.id,
        },
        {
          question_id: failing,
          text: questions[1]!.text,
          expect: "answer",
          reference: ITEM_ANSWER,
          item_id: item.id,
        },
        {
          question_id: fresh,
          text: questions[2]!.text,
          expect: "handoff",
          reference: null,
          item_id: null,
        },
      ],
    });
    expect(payloadOf(queued).agent_config).toMatchObject({ system_prompt: PROMPT });

    // No audit event: the round is the record.
    expect(await evaluationEvents(org)).toBe(eventsBefore);
  });

  it("asks each question in use what a round over what is published expects of it", async () => {
    const org = await seedOrganization("en-GB");
    await seedLogin(org, "admin");
    const answeredItem = await publishItem(org);
    const archivedItem = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const sensitiveItem = await publishItem(org, {
      question: `Do you treat this condition? ${CONTENT}`,
      answer: `Please talk to the team. ${CONTENT}`,
      sensitive: true,
    });
    const draftItem = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), {
        question: `Do you take cards? ${CONTENT}`,
        answer: `Yes. ${CONTENT}`,
      }),
      201,
    );
    await transition(org, archivedItem, "archive");

    const onAnswered = await seedQuestion(org, { itemId: answeredItem.id });
    const onArchived = await seedQuestion(org, { itemId: archivedItem.id });
    const onSensitive = await seedQuestion(org, { itemId: sensitiveItem.id });
    const onDraft = await seedQuestion(org, { itemId: draftItem.id });
    const onText = await seedQuestion(org, { itemId: answeredItem.id, expectedText: EXPECTED });
    const offBase = await seedQuestion(org);
    await seedQuestion(org, { active: false });

    const run = runOf(await askRound(org));
    const { locale, questions } = payloadOf(await takeRound());

    expect(locale).toBe("en-GB");
    expect(questions.map((q) => [q.question_id, q.expect, q.reference, q.item_id])).toEqual([
      [onAnswered, "answer", ITEM_ANSWER, answeredItem.id],
      // A handoff is expected of each of these three, and the item is still named.
      [onArchived, "handoff", null, archivedItem.id],
      [onSensitive, "handoff", null, sensitiveItem.id],
      [onDraft, "handoff", null, draftItem.id],
      // Held against a text: that text, and the item it is about.
      [onText, "answer", EXPECTED, answeredItem.id],
      [offBase, "handoff", null, null],
    ]);
    // The one turned off is not asked.
    expect(run.question_count).toBe(6);
    expect((await resultRows(run.id)).map((row) => row.expect)).toEqual([
      "answer",
      "handoff",
      "handoff",
      "handoff",
      "answer",
      "handoff",
    ]);
  });

  it("carries the agent profiles of the organization as a dispatch does", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedQuestion(org);
    await profiles.applyAgentProfiles(org, {
      agents: {
        reception: { system_prompt: `Greet the customer. ${CONTENT}`, tools: [] },
      },
      routing: { default: "reception" },
    });

    runOf(await askRound(org));
    const { agent_config } = payloadOf(await takeRound());

    expect(agent_config).toEqual(await profiles.getAgentDispatchConfig(org));
    expect(agent_config).toMatchObject({
      agents: { reception: { system_prompt: `Greet the customer. ${CONTENT}` } },
      routing: { default: "reception" },
    });
  });

  it("takes no field: not a mode, not its questions", async () => {
    const { org } = await seedEvaluated();
    for (const body of [{ mode: "review" }, { questions: [] }, { reason: REASON }]) {
      const res = await write("POST", orgUrl(org, RUNS), login(org), body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await runRows(org)).toHaveLength(0);
    // With an empty body, as with none.
    runOf(await write("POST", orgUrl(org, RUNS), login(org), {}));
  });

  describe("the refusals", () => {
    it("with the requests turned off: 503 FAQ_AI_DISABLED on both sides, and nothing is written", async () => {
      const { org } = await seedEvaluated();
      configure("FAQ_AI_ENABLED", "false");

      for (const res of [await askRound(org), await askRoundAsStaff(org)]) {
        expect(res.statusCode, res.body).toBe(503);
        expect(errorOf(res).code).toBe("FAQ_AI_DISABLED");
      }
      expect(await requestRows(org)).toHaveLength(0);
      expect(await runRows(org)).toHaveLength(0);
      expect(await takeBatch()).toEqual([]);
    });

    it("with no question in use: 409 FAQ_INVALID_STATE, no_questions, and no row", async () => {
      const org = await seedOrganization();
      await seedLogin(org, "admin");
      await publishItem(org);
      await seedQuestion(org, { active: false });

      const res = await askRound(org);

      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { action: "evaluate", reason: "no_questions" },
      });
      expect(await requestRows(org)).toHaveLength(0);
      expect(await runRows(org)).toHaveLength(0);
      expect(await takeBatch()).toEqual([]);
    });

    it("while a full round is on its way: 409 evaluation_running; once it ended, another goes through", async () => {
      const { org } = await seedEvaluated();
      const other = await seedOrganization();
      await seedQuestion(other);
      const { request } = await askAndTake(org);

      for (const res of [await askRound(org), await askRoundAsStaff(org)]) {
        expect(res.statusCode, res.body).toBe(409);
        expect(errorOf(res)).toMatchObject({
          code: "FAQ_INVALID_STATE",
          details: { action: "evaluate", reason: "evaluation_running" },
        });
      }
      expect(await runRows(org)).toHaveLength(1);
      expect(await requestRows(org)).toHaveLength(1);
      expect(await takeBatch()).toEqual([]);
      // Another organization is not held back by it.
      runOf(await askRoundAsStaff(other));
      await takeBatch();

      expect(await sync.applyIndexResult(failedResult(request.data, "llm_failed"))).toBe("applied");
      runOf(await askRound(org));
    });

    it("two asked at once: one is taken, the other refused", async () => {
      const { org } = await seedEvaluated();

      const responses = await Promise.all([askRound(org), askRound(org), askRound(org)]);

      expect(responses.map((res) => res.statusCode).sort()).toEqual([202, 409, 409]);
      expect(await runRows(org)).toHaveLength(1);
      expect(await requestRows(org)).toHaveLength(1);
      expect(await takeBatch()).toHaveLength(1);
    });

    it("with agent profiles that are not valid: 409 agent_config_invalid, and nothing of the profiles", async () => {
      const { org } = await seedEvaluated();
      await seedInvalidProfiles(org);
      logLines.length = 0;

      const res = await askRound(org);

      expect(res.statusCode, res.body).toBe(409);
      const error = errorOf(res);
      expect(error).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { action: "evaluate", reason: "agent_config_invalid" },
      });
      expect(Object.keys(error.details!).sort()).toEqual(["action", "reason"]);
      expect(res.body).not.toContain("orphan");
      expect(res.body).not.toContain(CONTENT);
      expect(logLines.join("\n")).not.toContain(CONTENT);
      expect(await requestRows(org)).toHaveLength(0);
      expect(await runRows(org)).toHaveLength(0);
      expect(await takeBatch()).toEqual([]);
    });

    it("judges them in this order: the limit, the round on its way, the questions, the agent configuration", async () => {
      configure("FAQ_AI_EVALUATION_FULL_PER_DAY", "1");
      const org = await seedOrganization();
      await seedLogin(org, "admin");
      await seedInvalidProfiles(org);
      const reasonOf = async () => {
        const res = await askRound(org);
        const error = errorOf(res);
        return error.code === "RATE_LIMITED" ? "limit" : error.details?.["reason"];
      };

      // No question, and profiles that are not valid.
      expect(await reasonOf()).toBe("no_questions");
      await seedQuestion(org);
      expect(await reasonOf()).toBe("agent_config_invalid");
      await pool.query(`DELETE FROM agent_profiles WHERE organization_id = $1`, [org]);
      runOf(await askRound(org));
      // On its way, and at the limit: the limit answers.
      expect(await reasonOf()).toBe("limit");
      // The limit lifted: the one on its way answers, whatever else is wrong.
      configure("FAQ_AI_EVALUATION_FULL_PER_DAY", "5");
      await seedInvalidProfiles(org);
      await pool.query(
        `UPDATE faq_evaluation_questions SET active = false WHERE organization_id = $1`,
        [org],
      );
      expect(await reasonOf()).toBe("evaluation_running");
      expect(await runRows(org)).toHaveLength(1);
    });

    it("a batch queue that does not answer: 502 naming the batch queue, and the round's request is failed with not_queued", async () => {
      const org = await seedOrganization();
      const question = await seedQuestion(org);
      await seedAgentText(org);
      // Writes to Redis wait: the job cannot be put on the queue. The pause
      // ends by itself, in case the case does not get to lift it.
      await queueConnection.call("CLIENT", "PAUSE", "20000", "WRITE");
      let res: LightMyRequestResponse;
      const started = Date.now();
      try {
        // As staff: nothing on the way to the route writes to Redis.
        res = await askRoundAsStaff(org);
      } finally {
        await queueConnection.call("CLIENT", "UNPAUSE");
      }

      // The route waited for the queue about two seconds, not for the pause.
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(res.statusCode, res.body).toBe(502);
      const [row] = await requestRows(org);
      expect(errorOf(res)).toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        details: { dependency: "knowledge_batch_queue", request_id: row!.id },
      });
      expect(row).toMatchObject({
        kind: "evaluation",
        state: "failed",
        error_code: "not_queued",
        result_json: null,
      });
      expect(row!.finished_at).not.toBeNull();
      // The round says what became of it, with nothing measured.
      const read = await call("GET", staffUrl(org, `${RUNS}/${row!.id}`), staff("observer"));
      expect((read.json() as RunDetailBody).run).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        evaluated_count: null,
      });
      expect((read.json() as RunDetailBody).results).toEqual([]);
      expect((await questionRow(question)).last_passed).toBeNull();
      expect(res.body).not.toContain(CONTENT);
      expect(logLines.join("\n")).not.toContain(CONTENT);

      // A failed one does not hold the organization back.
      sync.__resetIndexEnqueueForTests();
      await takeBatch();
      runOf(await askRoundAsStaff(org));
    });
  });
});

// ----- The limit of the day -----

describe("the limit of the day", () => {
  it("answers 429 with Retry-After past it, writes no row, and lets the next day through", async () => {
    configure("FAQ_AI_EVALUATION_FULL_PER_DAY", "2");
    const { org, passing, failing, fresh } = await seedEvaluated();
    const other = await seedOrganization();
    await seedQuestion(other);

    const first = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(first.request.data, [
        answered(passing, true),
        answered(failing, true),
        handedOver(fresh, true),
      ]),
    );
    const second = await askAndTake(org);
    await sync.applyIndexResult(failedResult(second.request.data, "llm_failed"));
    const refused = await askRound(org);

    expect(refused.statusCode, refused.body).toBe(429);
    const error = errorOf(refused);
    expect(error).toMatchObject({ code: "RATE_LIMITED", details: { scope: "faq-ai-evaluation" } });
    const seconds = error.details!["retry_after_seconds"] as number;
    expect(Number.isInteger(seconds)).toBe(true);
    // A little less than the 24 hours since the first of the two.
    expect(seconds).toBeGreaterThan(86_000);
    expect(seconds).toBeLessThanOrEqual(86_400);
    expect(refused.headers["retry-after"]).toBe(String(seconds));
    // A refused one is not counted, and nothing of it is written or queued.
    expect(await runRows(org)).toHaveLength(2);
    expect(await requestRows(org)).toHaveLength(2);
    expect(await takeBatch()).toEqual([]);

    // The staff is under the organization's limit too; another organization has its own count.
    const asStaff = await askRoundAsStaff(org);
    expect(asStaff.statusCode, asStaff.body).toBe(429);
    expect(asStaff.headers["retry-after"]).toBeDefined();
    runOf(await askRoundAsStaff(other));
    await takeBatch();

    // A day later the two have left the window.
    await pool.query(
      `UPDATE faq_evaluation_runs SET created_at = created_at - interval '24 hours 1 second'
        WHERE organization_id = $1`,
      [org],
    );
    runOf(await askRound(org));
    expect(await runRows(org)).toHaveLength(3);
  });

  it("a round the system started neither counts against it nor is stopped by it", async () => {
    configure("FAQ_AI_EVALUATION_FULL_PER_DAY", "1");
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await seedQuestion(org);

    // A generation adds a question: the system starts a round, at no one's expense.
    const generated = await write("POST", orgUrl(org, GENERATE), login(org));
    expect(generated.statusCode, generated.body).toBe(202);
    const [generation] = await takeBatch();
    expect(generation!.name).toBe("ai.generate_questions");
    expect(
      await sync.applyIndexResult({
        request_id: generation!.data.request_id,
        organization_id: org,
        kind: "ai.generate_questions",
        status: "done",
        result: { questions: [{ text: "Do you sell cars?", item_id: null }], dropped: 0 },
      }),
    ).toBe("applied");
    const bySystem = await takeRound();
    expect(await runRow(bySystem.data.request_id)).toMatchObject({ trigger: "generator" });
    await sync.applyIndexResult(failedResult(bySystem.data, "llm_failed"));

    // The person's round of the day is still there to ask for.
    const byPerson = await askAndTake(org);
    expect(byPerson.run.trigger).toBe("requested");
    await sync.applyIndexResult(failedResult(byPerson.request.data, "llm_failed"));
    expect((await askRound(org)).statusCode).toBe(429);

    // At the limit, a generation is still followed by its round.
    expect((await write("POST", orgUrl(org, GENERATE), login(org))).statusCode).toBe(202);
    const [again] = await takeBatch();
    await sync.applyIndexResult({
      request_id: again!.data.request_id,
      organization_id: org,
      kind: "ai.generate_questions",
      status: "done",
      result: { questions: [{ text: "Do you fix bikes?", item_id: null }], dropped: 0 },
    });
    const second = await takeRound();
    expect(await runRow(second.data.request_id)).toMatchObject({ trigger: "generator" });
    expect((await runRows(org)).map((row) => row.trigger)).toEqual([
      "generator",
      "requested",
      "generator",
    ]);
  });
});

// ----- The harness's answer -----

describe("the result of a round", () => {
  it("done: the rows, the totals, the last result of each question, the state, and what the reads show", async () => {
    const { org, item, passing, failing, fresh } = await seedEvaluated();
    const before = await Promise.all([passing, failing, fresh].map(questionRow));
    const { run, request } = await askAndTake(org);

    expect(
      await sync.applyIndexResult(
        doneResult(
          request.data,
          [
            // Passed before, fails now.
            answered(passing, false, {
              retrieved_item_ids: [item.id],
              reference_retrieved: true,
            }),
            // Failed before, passes now.
            answered(failing, true, { retrieved_item_ids: [item.id], reference_retrieved: true }),
            // Never measured: handed to a person, as expected.
            handedOver(fresh, true),
          ],
          {},
          { profile: "reception" },
        ),
      ),
    ).toBe("applied");

    // The rows of the round.
    const rows = await resultRows(run.id);
    expect(rows).toEqual([
      {
        run_id: run.id,
        question_id: passing,
        organization_id: org,
        expect: "answer",
        passed_before: true,
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: false,
        judged: true,
        reason: JUDGE_SENTENCE,
        answer: AI_ANSWER,
        retrieved_item_ids: [item.id],
        reference_retrieved: true,
        best_score: 0.87,
      },
      {
        run_id: run.id,
        question_id: failing,
        organization_id: org,
        expect: "answer",
        passed_before: false,
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: true,
        judged: true,
        reason: JUDGE_SENTENCE,
        answer: AI_ANSWER,
        retrieved_item_ids: [item.id],
        reference_retrieved: true,
        best_score: 0.87,
      },
      {
        run_id: run.id,
        question_id: fresh,
        organization_id: org,
        expect: "handoff",
        passed_before: null,
        evaluated: true,
        outcome: "handoff",
        handoff_cause: "no_match",
        passed: true,
        judged: false,
        reason: null,
        answer: null,
        retrieved_item_ids: [],
        reference_retrieved: null,
        best_score: null,
      },
    ]);
    // The totals, the profile and the models.
    expect(await runRow(run.id)).toMatchObject({
      question_count: 3,
      evaluated_count: 3,
      passed_before: 1,
      measured_before: 2,
      passed_after: 2,
      measured_after: 3,
      worsened_count: 1,
      profile: "reception",
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
    });
    // The request: done, with counts and nothing else of the result.
    const stored = await requestRow(run.id);
    expect(stored).toMatchObject({
      state: "done",
      error_code: null,
      result_json: { questions: 3, evaluated: 3, passed: 2, measured: 3, worsened: 1 },
      input_tokens: 42_000,
      model: "example/answer-model",
    });
    expect(stored.finished_at).not.toBeNull();
    expect(JSON.stringify(stored)).not.toContain(CONTENT);

    // Each question carries the round's result as its last one, and was not otherwise changed.
    const after = await Promise.all([passing, failing, fresh].map(questionRow));
    expect(after.map((q) => [q.last_run_id, q.last_passed, q.last_outcome])).toEqual([
      [run.id, false, "answered"],
      [run.id, true, "answered"],
      [run.id, true, "handoff"],
    ]);
    for (const [index, question] of after.entries()) {
      expect(question.last_evaluated_at).not.toBeNull();
      expect(question.updated_at.getTime(), question.id).toBe(before[index]!.updated_at.getTime());
    }
    // The state: the results are of this round, and of the content version it was asked at.
    expect(await stateRow(org)).toMatchObject({
      content_version: 1,
      results_content_version: 1,
      results_run_id: run.id,
    });

    // What the reads show.
    const read = await readRun(org, run.id);
    expect(read.run).toMatchObject({
      id: run.id,
      state: "done",
      error_code: null,
      content_version: 1,
      content_current: true,
      question_count: 3,
      evaluated_count: 3,
      passed_before: 1,
      measured_before: 2,
      passed_after: 2,
      measured_after: 3,
      worsened_count: 1,
      profile: "reception",
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
      usage: USAGE,
    });
    expect(read.run.finished_at).not.toBeNull();
    expect(read.results.map((r) => r.question_id)).toEqual([passing, failing, fresh]);
    expect(Object.keys(read.results[0]!).sort()).toEqual([...RESULT_KEYS].sort());
    expect(read.results[0]).toEqual({
      question_id: passing,
      question: { text: before[0]!.text, expectation: "item", item_id: item.id, active: true },
      expect: "answer",
      passed_before: true,
      evaluated: true,
      outcome: "answered",
      handoff_cause: null,
      passed: false,
      judged: true,
      reason: JUDGE_SENTENCE,
      answer: AI_ANSWER,
      retrieved_item_ids: [item.id],
      reference_retrieved: true,
      best_score: 0.87,
    });
    // The list of the questions shows the same last result.
    const listed = await call("GET", orgUrl(org, QUESTIONS), login(org));
    const byId = new Map(
      (listed.json() as { data: QuestionBody[] }).data.map((q) => [q.id, q.last_result]),
    );
    expect(byId.get(passing)).toMatchObject({ passed: false, outcome: "answered", run_id: run.id });
    expect(byId.get(fresh)).toMatchObject({ passed: true, outcome: "handoff", run_id: run.id });
    // And the summary says the results are of what is published now.
    expect(await summaryOf(org)).toMatchObject({
      measured: 3,
      passed: 2,
      results_current: true,
      results_run_id: run.id,
      last_full_run: { id: run.id, passed: 2, measured: 3 },
      queued_full_run_id: null,
    });
  });

  it("what was published changed while the round ran: its results are of the content it was asked at", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const { run, request } = await askAndTake(org);
    // Something else is published meanwhile.
    await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    expect((await readRun(org, run.id)).run).toMatchObject({
      content_version: 1,
      content_current: false,
    });

    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(passing, true),
        answered(failing, true),
        handedOver(fresh, true),
      ]),
    );

    expect(await stateRow(org)).toMatchObject({
      content_version: 2,
      results_content_version: 1,
      results_run_id: run.id,
    });
    expect(await summaryOf(org)).toMatchObject({
      results_current: false,
      results_run_id: run.id,
      last_full_run: { id: run.id },
    });
    expect((await readRun(org, run.id)).run.content_current).toBe(false);
  });

  it("a key a later harness adds is ignored, in the result and in each entry", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const { run, request } = await askAndTake(org);

    expect(
      await sync.applyIndexResult(
        doneResult(
          request.data,
          [
            { ...handedOver(passing, false), retrieval_ms: 12 },
            { ...handedOver(failing, false), notes: "extra" },
            handedOver(fresh, true),
          ],
          {},
          { judge_model: null, duration_ms: 91_000 },
        ),
      ),
    ).toBe("applied");

    expect((await readRun(org, run.id)).run).toMatchObject({
      state: "done",
      evaluated_count: 3,
      judge_model: null,
      passed_after: 1,
      worsened_count: 1,
    });
  });

  describe("a result out of the contract", () => {
    /** Applies the result a case builds to a fresh round, and checks that only the request changed. */
    async function refused(
      build: (ids: { passing: string; failing: string; fresh: string }) => Entry[],
      over: (entries: Entry[]) => Record<string, unknown> = () => ({}),
    ): Promise<void> {
      const { org, passing, failing, fresh } = await seedEvaluated();
      const before = await Promise.all([passing, failing, fresh].map(questionRow));
      const { run, request } = await askAndTake(org);
      const stateBefore = await stateRow(org);
      const entries = build({ passing, failing, fresh });

      // The job is concluded, not tried again.
      expect(
        await sync.applyIndexResult({ ...doneResult(request.data, entries), ...over(entries) }),
      ).toBe("applied");

      expect(await requestRow(run.id)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
        // What the models consumed is kept all the same.
        input_tokens: 42_000,
      });
      // Nothing else: no row filled, no total, no last result, the state as it was.
      for (const row of await resultRows(run.id)) {
        expect(row).toMatchObject({ evaluated: null, passed: null, answer: null, reason: null });
      }
      expect(await runRow(run.id)).toMatchObject({
        evaluated_count: null,
        passed_after: null,
        measured_after: null,
        worsened_count: null,
        answer_model: null,
      });
      expect(await Promise.all([passing, failing, fresh].map(questionRow))).toEqual(before);
      expect(await stateRow(org)).toEqual(stateBefore);
      const read = await readRun(org, run.id);
      expect(read.run).toMatchObject({ state: "failed", error_code: "internal", usage: USAGE });
      expect(read.results).toEqual([]);
      expect(await summaryOf(org)).toMatchObject({
        results_current: null,
        results_run_id: null,
        last_full_run: null,
      });
      expect(logLines.join("\n")).not.toContain(CONTENT);
    }

    it("the schema does not accept it: a judged answer without the sentence of the judge", async () => {
      await refused(({ passing, failing, fresh }) => [
        answered(passing, true, { reason: null }),
        answered(failing, true),
        handedOver(fresh, true),
      ]);
    });

    it("the schema does not accept it: no model named", async () => {
      await refused(
        ({ passing, failing, fresh }) => [
          answered(passing, true),
          answered(failing, true),
          handedOver(fresh, true),
        ],
        (entries) => ({ result: { profile: null, judge_model: null, results: entries } }),
      );
    });

    it("fewer entries than the round has questions", async () => {
      await refused(({ passing, failing }) => [answered(passing, true), answered(failing, true)]);
    });

    it("more entries than the round has questions", async () => {
      await refused(({ passing, failing, fresh }) => [
        answered(passing, true),
        answered(failing, true),
        handedOver(fresh, true),
        handedOver(newId(), true),
      ]);
    });

    it("a question twice", async () => {
      await refused(({ passing, failing }) => [
        answered(passing, true),
        answered(failing, true),
        answered(passing.toUpperCase(), false),
      ]);
    });

    it("in a full round, a question that was not evaluated", async () => {
      await refused(({ passing, failing, fresh }) => [
        answered(passing, true),
        {
          question_id: failing,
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
        },
        handedOver(fresh, true),
      ]);
    });
  });

  it("failed: the round shows the code, and nothing of it is written", async () => {
    const { org, passing } = await seedEvaluated();
    const before = await questionRow(passing);
    const { run, request } = await askAndTake(org);

    expect(await sync.applyIndexResult(failedResult(request.data, "llm_invalid_output"))).toBe(
      "applied",
    );

    const read = await readRun(org, run.id);
    expect(read.run).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
      evaluated_count: null,
      usage: { ...USAGE, cost_usd_micros: null },
    });
    expect(read.results).toEqual([]);
    expect(await questionRow(passing)).toEqual(before);
    expect((await stateRow(org))!.results_run_id).toBeNull();
    for (const row of await resultRows(run.id)) expect(row.evaluated).toBeNull();
  });

  it("the sweep closes a round at its deadline as failed, timeout; a result that comes late changes nothing", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const before = await Promise.all([passing, failing, fresh].map(questionRow));
    const { run, request } = await askAndTake(org);

    // Not due yet: twenty minutes after it was asked for.
    expect(await sync.runFaqSweep(new Date(Date.now() + 1_200_000))).toMatchObject({
      ai_timed_out: 0,
    });
    expect((await readRun(org, run.id)).run.state).toBe("queued");
    // A little more than its thirty minutes.
    const now = new Date(Date.now() + 1_801_000);
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 1 });

    expect((await readRun(org, run.id)).run).toMatchObject({
      state: "failed",
      error_code: "timeout",
      finished_at: now.toISOString(),
    });
    // Once is enough.
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 0 });

    // The result that arrives afterwards finds the round closed.
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          answered(passing, false),
          answered(failing, true),
          handedOver(fresh, true),
        ]),
      ),
    ).toBe("already_closed");
    expect(await Promise.all([passing, failing, fresh].map(questionRow))).toEqual(before);
    for (const row of await resultRows(run.id)) expect(row.evaluated).toBeNull();
    expect((await runRow(run.id)).evaluated_count).toBeNull();
    expect((await stateRow(org))!.results_run_id).toBeNull();
    // And the organization may ask again.
    runOf(await askRound(org));
  });

  it("the deadline is the configured one, apart from the deadline of a short request", async () => {
    configure("FAQ_AI_EVALUATION_TIMEOUT_SECONDS", "120");
    configure("FAQ_AI_REQUEST_TIMEOUT_SECONDS", "3600");
    const { org } = await seedEvaluated();

    const run = runOf(await askRound(org));

    expect(Date.parse(run.deadline_at) - Date.parse(run.created_at)).toBe(120_000);
    expect(await sync.runFaqSweep(new Date(Date.now() + 121_000))).toMatchObject({
      ai_timed_out: 1,
    });
    expect((await readRun(org, run.id)).run.error_code).toBe("timeout");
  });

  it("repeated, unknown, of another organization: concluded without effect, and nothing is applied twice", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const other = await seedOrganization();
    const { run, request } = await askAndTake(org);
    const result = doneResult(request.data, [
      answered(passing, false),
      answered(failing, true),
      handedOver(fresh, true),
    ]);

    expect(await sync.applyIndexResult({ ...result, request_id: newId() })).toBe("unknown");
    expect(await sync.applyIndexResult({ ...result, organization_id: other })).toBe("unknown");
    expect((await readRun(org, run.id)).run.state).toBe("queued");
    for (const row of await resultRows(run.id)) expect(row.evaluated).toBeNull();
    expect(await stateRow(other)).toBeNull();

    expect(await sync.applyIndexResult(result)).toBe("applied");
    const after = {
      request: await requestRow(run.id),
      run: await runRow(run.id),
      rows: await resultRows(run.id),
      questions: await Promise.all([passing, failing, fresh].map(questionRow)),
      state: await stateRow(org),
    };
    // The same result again, a different one, and a failure after the fact, change nothing.
    expect(await sync.applyIndexResult(result)).toBe("already_closed");
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          answered(passing, true),
          answered(failing, false),
          handedOver(fresh, false),
        ]),
      ),
    ).toBe("already_closed");
    expect(await sync.applyIndexResult(failedResult(request.data, "internal"))).toBe(
      "already_closed",
    );
    expect({
      request: await requestRow(run.id),
      run: await runRow(run.id),
      rows: await resultRows(run.id),
      questions: await Promise.all([passing, failing, fresh].map(questionRow)),
      state: await stateRow(org),
    }).toEqual(after);
  });
});

// ----- A question that changes while a round runs -----

describe("a question changed while a round runs", () => {
  it("a change to what it asks takes it out of the round: its result is skipped, the others are applied", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const { run, request } = await askAndTake(org);

    // It is another question now.
    const changed = await patchQuestion(org, passing, { text: `Do you open at noon? ${CONTENT}` });
    expect(changed.last_result).toBeNull();
    expect((await resultRows(run.id)).map((row) => row.question_id)).toEqual([failing, fresh]);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          // Measured on the question as it was.
          answered(passing, true),
          answered(failing, true),
          handedOver(fresh, true),
        ]),
      ),
    ).toBe("applied");

    // What was measured on the old question never becomes the result of the new one.
    expect(await questionRow(passing)).toMatchObject({
      last_run_id: null,
      last_passed: null,
      last_outcome: null,
      last_evaluated_at: null,
    });
    expect(await questionRow(failing)).toMatchObject({ last_run_id: run.id, last_passed: true });
    // The totals are of the rows that are left; the round was asked with three.
    const read = await readRun(org, run.id);
    expect(read.run).toMatchObject({
      state: "done",
      question_count: 3,
      evaluated_count: 2,
      passed_before: 0,
      measured_before: 1,
      passed_after: 2,
      measured_after: 2,
      worsened_count: 0,
    });
    expect(read.results.map((r) => r.question_id)).toEqual([failing, fresh]);
    expect((await requestRow(run.id)).result_json).toEqual({
      questions: 3,
      evaluated: 2,
      passed: 2,
      measured: 2,
      worsened: 0,
    });
  });

  it("each of what makes it another question takes it out; the rows of the rounds that ended stay", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const other = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const byText = await seedQuestion(org, { itemId: item.id });
    const byItem = await seedQuestion(org, { itemId: item.id });
    const byExpectation = await seedQuestion(org, { itemId: item.id });
    const byExpectedText = await seedQuestion(org, { itemId: item.id, expectedText: EXPECTED });
    const all = [byText, byItem, byExpectation, byExpectedText];
    // A round that ended, with all four.
    const ended = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(
        ended.request.data,
        all.map((id) => answered(id, true)),
      ),
    );
    const { run } = await askAndTake(org);

    await patchQuestion(org, byText, { text: `Do you open at noon? ${CONTENT}` });
    await patchQuestion(org, byItem, { item_id: other.id });
    await patchQuestion(org, byExpectation, { expectation: "text", expected_text: EXPECTED });
    await patchQuestion(org, byExpectedText, { expected_text: `${EXPECTED} Always.` });

    expect(await resultRows(run.id)).toEqual([]);
    // What a round that ended measured is history: it stays.
    expect((await resultRows(ended.run.id)).map((row) => row.question_id)).toEqual(all);
    expect((await readRun(org, ended.run.id)).results).toHaveLength(4);
  });

  it("turned off while the round runs, it keeps its place and takes its result; turned on, the same", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const { run, request } = await askAndTake(org);

    await patchQuestion(org, passing, { active: false });
    await patchQuestion(org, failing, { active: false });
    await patchQuestion(org, failing, { active: true });
    expect(await resultRows(run.id)).toHaveLength(3);

    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(passing, false),
        answered(failing, true),
        handedOver(fresh, true),
      ]),
    );

    expect(await questionRow(passing)).toMatchObject({
      active: false,
      last_run_id: run.id,
      last_passed: false,
    });
    expect(await questionRow(failing)).toMatchObject({ active: true, last_run_id: run.id });
    const read = await readRun(org, run.id);
    expect(read.run.evaluated_count).toBe(3);
    // The question as it is now.
    expect(read.results.find((r) => r.question_id === passing)!.question.active).toBe(false);
  });

  it("a question that went with its item is skipped the same way", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const kept = await publishItem(org);
    const gone = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const onKept = await seedQuestion(org, { itemId: kept.id });
    const onGone = await seedQuestion(org, { itemId: gone.id });
    const { run, request } = await askAndTake(org);
    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [gone.id]);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [answered(onKept, true), answered(onGone, true)]),
      ),
    ).toBe("applied");

    const read = await readRun(org, run.id);
    expect(read.run).toMatchObject({
      state: "done",
      question_count: 2,
      evaluated_count: 1,
      measured_after: 1,
    });
    expect(read.results.map((r) => r.question_id)).toEqual([onKept]);
  });
});

// ----- The content version of what is published -----

describe("the content version of what is published", () => {
  it("goes up by one on every publication and on every archiving of something published, and on nothing else", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    expect(await stateRow(org)).toBeNull();

    // A creation, a save and a submission: nothing is published yet.
    let item = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), {
        question: ITEM_QUESTION,
        answer: ITEM_ANSWER,
      }),
      201,
    );
    item = itemOf(
      await write("PATCH", orgUrl(org, `/items/${item.id}`), login(org), {
        base_revision: item.revision,
        answer: `${ITEM_ANSWER} Always.`,
      }),
    );
    item = await transition(org, item, "submit");
    item = await transition(org, item, "return-to-draft");
    expect(await contentVersion(org)).toBe(0);
    expect(await stateRow(org)).toBeNull();

    // The first publication.
    const revisionBefore = item.revision;
    item = await transition(org, item, "publish");
    expect(await contentVersion(org)).toBe(1);
    expect((await stateRow(org))!.content_changed_at).not.toBeNull();
    // The item's revision is the write's own, added once.
    expect(item.revision).toBe(revisionBefore + 1);

    // A change to what is published: saved, sent to review, sent back, discarded.
    item = itemOf(
      await write("PATCH", orgUrl(org, `/items/${item.id}`), login(org), {
        base_revision: item.revision,
        answer: `${ITEM_ANSWER} Changed.`,
      }),
    );
    item = await transition(org, item, "submit");
    item = await transition(org, item, "return-to-draft");
    item = await transition(org, item, "discard-change");
    expect(await contentVersion(org)).toBe(1);

    // A change that is published replaces what was.
    item = itemOf(
      await write("PATCH", orgUrl(org, `/items/${item.id}`), login(org), {
        base_revision: item.revision,
        answer: `${ITEM_ANSWER} Changed again.`,
      }),
    );
    item = await transition(org, item, "publish");
    expect(await contentVersion(org)).toBe(2);

    // A resync sends the item again, and changes nothing of it.
    itemOf(await write("POST", orgUrl(org, `/items/${item.id}/resync`), login(org), {}));
    expect(await contentVersion(org)).toBe(2);

    // An archiving of something published.
    item = await transition(org, item, "archive");
    expect(await contentVersion(org)).toBe(3);

    // An unarchiving gives a draft back: nothing is published by it.
    item = await transition(org, item, "unarchive");
    expect(item.status).toBe("draft");
    expect(await contentVersion(org)).toBe(3);

    // An archiving of something that has nothing published.
    item = await transition(org, item, "archive");
    expect(await contentVersion(org)).toBe(3);
    // And the results are whatever they were: this never touches them.
    expect(await stateRow(org)).toMatchObject({
      results_content_version: null,
      results_run_id: null,
    });
  });

  it("a discarded change that archives an item never published does not add to it", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const draft = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), { question: ITEM_QUESTION }),
      201,
    );
    const discarded = await transition(org, draft, "discard-change");
    expect(discarded.status).toBe("archived");
    expect(await contentVersion(org)).toBe(0);
  });

  it("a bulk action adds one per item written; the staff's writes add as the organization's", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const drafts: FaqItemBody[] = [];
    for (const n of [1, 2, 3]) {
      drafts.push(
        itemOf(
          await write("POST", orgUrl(org, "/items"), login(org), {
            question: `Question ${n}? ${CONTENT}`,
            answer: `Answer ${n}. ${CONTENT}`,
          }),
          201,
        ),
      );
    }
    const unanswered = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), { question: `No answer? ${CONTENT}` }),
      201,
    );
    const bulk = (action: string, items: Array<Pick<FaqItemBody, "id" | "revision">>) =>
      write("POST", orgUrl(org, "/items/bulk"), login(org), {
        action,
        items: items.map((item) => ({ item_id: item.id, base_revision: item.revision })),
      });

    // A submission in bulk publishes nothing.
    const submitted = await bulk("submit", drafts);
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(await contentVersion(org)).toBe(0);

    // A publication in bulk: one per item published; the one refused adds nothing.
    const afterSubmit = await Promise.all(drafts.map((item) => readItem(org, item.id)));
    const published = await bulk("publish", [...afterSubmit, unanswered]);
    expect(published.statusCode, published.body).toBe(200);
    expect(
      (published.json() as { results: Array<{ ok: boolean }> }).results.map((r) => r.ok),
    ).toEqual([true, true, true, false]);
    expect(await contentVersion(org)).toBe(3);

    // An archiving in bulk: one per published item archived, none for the draft.
    const afterPublish = await Promise.all(
      [...drafts.slice(0, 2), unanswered].map((item) => readItem(org, item.id)),
    );
    const archived = await bulk("archive", afterPublish);
    expect(
      (archived.json() as { results: Array<{ ok: boolean }> }).results.map((r) => r.ok),
    ).toEqual([true, true, true]);
    expect(await contentVersion(org)).toBe(5);

    // The staff publishes and archives in the same organization.
    const byStaff = await publishItemAsStaff(org, {
      question: `By the staff? ${CONTENT}`,
      answer: `Yes. ${CONTENT}`,
    });
    expect(await contentVersion(org)).toBe(6);
    itemOf(
      await call("POST", staffUrl(org, `/items/${byStaff.id}/archive`), staff("admin"), {
        base_revision: byStaff.revision,
        reason: REASON,
      }),
    );
    expect(await contentVersion(org)).toBe(7);
  });

  it("is each organization's own, and holds under publications at once", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const drafts: FaqItemBody[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      drafts.push(
        itemOf(
          await write("POST", orgUrl(org, "/items"), login(org), {
            question: `Question ${n}? ${CONTENT}`,
            answer: `Answer ${n}. ${CONTENT}`,
          }),
          201,
        ),
      );
    }
    await publishItemAsStaff(other);

    await Promise.all(drafts.map((item) => transition(org, item, "publish")));

    expect(await contentVersion(org)).toBe(5);
    expect(await contentVersion(other)).toBe(1);
  });
});

// ----- The round after a generation -----

describe("the round the system starts after a generation", () => {
  /** A generation asked for by the login, and its job taken off the batch queue. */
  async function askGeneration(organizationId: string): Promise<KnowledgeRequest> {
    const res = await write("POST", orgUrl(organizationId, GENERATE), login(organizationId));
    expect(res.statusCode, res.body).toBe(202);
    const taken = await takeBatch();
    expect(taken.map((r) => r.name)).toEqual(["ai.generate_questions"]);
    return taken[0]!.data;
  }

  const generated = (
    request: KnowledgeRequest,
    questions: Array<{ text: string; item_id: string | null }>,
  ) => ({
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result: { questions, dropped: 0 },
  });

  it("a generation that added a question is followed by a full round, by the system", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const generation = await askGeneration(org);

    expect(
      await sync.applyIndexResult(
        generated(generation, [
          { text: `Do you open early? ${CONTENT}`, item_id: item.id },
          { text: `Do you sell cars? ${CONTENT}`, item_id: null },
        ]),
      ),
    ).toBe("applied");

    const [round] = await runRows(org);
    expect(await runRows(org)).toHaveLength(1);
    expect(round).toMatchObject({
      mode: "full",
      trigger: "generator",
      content_version: 1,
      // The two questions the generation just added.
      question_count: 2,
    });
    expect(await requestRow(round!.id)).toMatchObject({
      kind: "evaluation",
      state: "queued",
      requested_by_type: "system",
      requested_by_id: null,
    });
    const queued = await takeRound();
    expect(queued.jobId).toBe(round!.id);
    expect(
      payloadOf(queued)
        .questions.map((q) => [q.expect, q.item_id])
        .sort(),
    ).toEqual(
      [
        ["answer", item.id],
        ["handoff", null],
      ].sort(),
    );
    // The reads show it as any round, asked for by no person.
    const read = await readRun(org, round!.id);
    expect(read.run).toMatchObject({
      trigger: "generator",
      state: "queued",
      requested_by: { type: "system", id: null },
    });
    expect(await summaryOf(org)).toMatchObject({ queued_full_run_id: round!.id });
    // Its result is applied as any round's.
    const ids = payloadOf(queued).questions.map((q) => q.question_id);
    await sync.applyIndexResult(
      doneResult(
        queued.data,
        ids.map((id) => handedOver(id, false)),
      ),
    );
    expect(await summaryOf(org)).toMatchObject({
      measured: 2,
      passed: 0,
      results_current: true,
      results_run_id: round!.id,
      queued_full_run_id: null,
    });
  });

  it("a generation that added nothing starts none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const existing = await write("POST", orgUrl(org, QUESTIONS), login(org), {
      text: "Do you sell cars?",
      expectation: "handoff",
    });
    expect(existing.statusCode, existing.body).toBe(201);
    const generation = await askGeneration(org);

    // The text already exists: nothing enters the set.
    expect(
      await sync.applyIndexResult(
        generated(generation, [{ text: "Do you sell cars?", item_id: null }]),
      ),
    ).toBe("applied");
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);

    // Nor does one that brought no question, nor one that failed.
    const empty = await askGeneration(org);
    await sync.applyIndexResult(generated(empty, []));
    const failed = await askGeneration(org);
    await sync.applyIndexResult(failedResult(failed, "llm_failed"));
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);
  });

  it("with the requests turned off when the result arrives, none is started; the generation stays applied", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const generation = await askGeneration(org);
    configure("FAQ_AI_ENABLED", "false");

    expect(
      await sync.applyIndexResult(
        generated(generation, [{ text: "Do you sell cars?", item_id: null }]),
      ),
    ).toBe("applied");

    expect((await requestRow(generation.request_id)).state).toBe("done");
    expect(await runRows(org)).toEqual([]);
    expect(await takeBatch()).toEqual([]);
  });

  it("with a full round already on its way, none is added", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await seedQuestion(org);
    const generation = await askGeneration(org);
    const byPerson = runOf(await askRound(org));
    await takeBatch();

    expect(
      await sync.applyIndexResult(
        generated(generation, [{ text: "Do you sell cars?", item_id: null }]),
      ),
    ).toBe("applied");

    expect((await requestRow(generation.request_id)).state).toBe("done");
    expect((await runRows(org)).map((row) => row.id)).toEqual([byPerson.id]);
    expect(await takeBatch()).toEqual([]);
  });

  it("with agent profiles that are not valid, none is started, and nothing of them is logged", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const generation = await askGeneration(org);
    await seedInvalidProfiles(org);
    logLines.length = 0;

    expect(
      await sync.applyIndexResult(
        generated(generation, [{ text: "Do you sell cars?", item_id: null }]),
      ),
    ).toBe("applied");

    expect((await requestRow(generation.request_id)).state).toBe("done");
    expect(await runRows(org)).toEqual([]);
    const logged = logLines.join("\n");
    expect(logged).toContain("agent_config_invalid");
    expect(logged).not.toContain("orphan");
    expect(logged).not.toContain(CONTENT);
  });
});

// ----- Reading rounds -----

describe("reading rounds", () => {
  it("the list: the newest first, by page, and by mode", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "operator");
    await seedQuestion(org);
    await seedQuestion(other);
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      ids.push(runOf(await askRoundAsStaff(org)).id);
      await failTheRoundOnTheQueue();
    }
    runOf(await askRoundAsStaff(other));

    const all = await listRuns(org);
    expect(all.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
    expect(all.data.map((r) => r.id)).toEqual([...ids].reverse());
    expect(all.data.every((r) => r.state === "failed" && r.error_code === "llm_failed")).toBe(true);

    const first = await listRuns(org, "?per_page=2");
    expect(first.pagination).toEqual({ page: 1, per_page: 2, total: 3, total_pages: 2 });
    expect(first.data.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    const second = await listRuns(org, "?per_page=2&page=2");
    expect(second.data.map((r) => r.id)).toEqual([ids[0]]);

    expect((await listRuns(org, "?mode=full")).pagination.total).toBe(3);
    expect(await listRuns(org, "?mode=review")).toEqual({
      data: [],
      pagination: { page: 1, per_page: 20, total: 0, total_pages: 1 },
    });
    const bad = await call("GET", orgUrl(org, `${RUNS}?mode=partial`), login(org));
    expect(bad.statusCode, bad.body).toBe(400);
  });

  it("one round: every question, or only the ones whose result changed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const worsened = await seedQuestion(org, { itemId: item.id, lastPassed: true });
    const improved = await seedQuestion(org, { itemId: item.id, lastPassed: false });
    const same = await seedQuestion(org, { itemId: item.id, lastPassed: true });
    const fresh = await seedQuestion(org);
    const { run, request } = await askAndTake(org);

    // Until the round is done there is nothing to show of it.
    expect((await readRun(org, run.id)).results).toEqual([]);
    expect((await readRun(org, run.id, "?changed=true")).results).toEqual([]);

    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(worsened, false),
        answered(improved, true),
        answered(same, true),
        handedOver(fresh, true),
      ]),
    );

    const every = await readRun(org, run.id);
    expect(every.results.map((r) => r.question_id)).toEqual([worsened, improved, same, fresh]);
    expect((await readRun(org, run.id, "?changed=false")).results).toHaveLength(4);
    // A question with no result before counts as changed.
    const changed = await readRun(org, run.id, "?changed=true");
    expect(changed.run).toEqual(every.run);
    expect(changed.results.map((r) => [r.question_id, r.passed_before, r.passed])).toEqual([
      [worsened, true, false],
      [improved, false, true],
      [fresh, null, true],
    ]);
    const bad = await call("GET", orgUrl(org, `${RUNS}/${run.id}?changed=maybe`), login(org));
    expect(bad.statusCode, bad.body).toBe(400);
  });

  it("a round of another organization, one that does not exist and an id that is no UUID answer the same 404", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "operator");
    await seedQuestion(other);
    const theirs = runOf(await askRoundAsStaff(other));

    const refused = [
      await call("GET", orgUrl(org, `${RUNS}/${theirs.id}`), login(org)),
      await call("GET", orgUrl(org, `${RUNS}/${newId()}`), login(org)),
      await call("GET", orgUrl(org, `${RUNS}/not-a-uuid`), login(org)),
      await call("GET", staffUrl(org, `${RUNS}/${theirs.id}`), staff("observer")),
      await call("GET", staffUrl(org, `${RUNS}/not-a-uuid`), staff("observer")),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "FAQ evaluation run" },
      });
    }
    // Where it belongs, it is read.
    const read = await call("GET", staffUrl(other, `${RUNS}/${theirs.id}`), staff("observer"));
    expect(read.statusCode, read.body).toBe(200);
  });

  it("a round is not read as a request: its id answers 404 there, as a triage's does", async () => {
    const { org } = await seedEvaluated();
    const run = runOf(await askRound(org));

    const asRequest = await call("GET", orgUrl(org, `/ai/requests/${run.id}`), login(org));
    const unknown = await call("GET", orgUrl(org, `/ai/requests/${newId()}`), login(org));
    const asStaff = await call("GET", staffUrl(org, `/ai/requests/${run.id}`), staff("admin"));

    for (const res of [asRequest, unknown, asStaff]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "FAQ AI request" },
      });
    }
  });
});

// ----- The confidence of an item -----

describe("the confidence of an item", () => {
  it("is how the questions in use that refer to it last fared, on the item and on its line of the list", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const unasked = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const first = await seedQuestion(org, { itemId: item.id });
    const second = await seedQuestion(org, { itemId: item.id });
    const third = await seedQuestion(org, { itemId: item.id });
    const off = await seedQuestion(org, { itemId: item.id });
    const aboutIt = await seedQuestion(org, { itemId: item.id, expectedText: EXPECTED });
    const offBase = await seedQuestion(org);

    // Never measured: no confidence to show.
    expect((await readItem(org, item.id)).confidence).toBeNull();
    expect((await listItems(org)).data.every((line) => line.confidence === null)).toBe(true);

    const { request } = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(first, true),
        answered(second, false),
        answered(third, true),
        answered(off, false),
        // Held against a text, about the item: it counts for the item too.
        answered(aboutIt, true),
        handedOver(offBase, false),
      ]),
    );

    expect((await readItem(org, item.id)).confidence).toEqual({
      passed: 3,
      measured: 5,
      rate: 0.6,
    });
    const lines = new Map((await listItems(org)).data.map((line) => [line.id, line.confidence]));
    expect(lines.get(item.id)).toEqual({ passed: 3, measured: 5, rate: 0.6 });
    // An item no question refers to has none.
    expect(lines.get(unasked.id)).toBeNull();
    expect((await readItem(org, unasked.id)).confidence).toBeNull();
    // The staff reads the same.
    const asStaff = await call("GET", staffUrl(org, `/items/${item.id}`), staff("observer"));
    expect((asStaff.json() as FaqItemBody).confidence).toEqual({
      passed: 3,
      measured: 5,
      rate: 0.6,
    });

    // A question turned off no longer counts; the rate is rounded to four places.
    await patchQuestion(org, off, { active: false });
    await patchQuestion(org, aboutIt, { active: false });
    expect((await readItem(org, item.id)).confidence).toEqual({
      passed: 2,
      measured: 3,
      rate: 0.6667,
    });
    // A question that was changed lost its result, and its place in the count.
    await patchQuestion(org, second, { text: `Do you open at noon? ${CONTENT}` });
    expect((await readItem(org, item.id)).confidence).toEqual({ passed: 2, measured: 2, rate: 1 });
  });

  it("is not a write to the item: its revision and its time of change stay", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const question = await seedQuestion(org, { itemId: item.id });
    const { request } = await askAndTake(org);

    await sync.applyIndexResult(doneResult(request.data, [answered(question, true)]));

    const after = await readItem(org, item.id);
    expect(after.confidence).toEqual({ passed: 1, measured: 1, rate: 1 });
    expect(after.revision).toBe(item.revision);
    expect(after.updated_at).toBe(item.updated_at);
  });

  it("an archived item, and one with nothing published, show none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    await seedQuestion(org, { itemId: item.id, lastPassed: true });
    const draft = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), {
        question: `Do you take cards? ${CONTENT}`,
        answer: `Yes. ${CONTENT}`,
      }),
      201,
    );
    await seedQuestion(org, { itemId: draft.id, lastPassed: true });

    expect((await readItem(org, item.id)).confidence).toEqual({ passed: 1, measured: 1, rate: 1 });
    // Nothing published: the AI answers nothing from it.
    expect((await readItem(org, draft.id)).confidence).toBeNull();

    const archived = await transition(org, item, "archive");
    expect(archived.confidence).toBeNull();
    const line = (await listItems(org, "?status=archived")).data.find((l) => l.id === item.id);
    expect(line).toMatchObject({ status: "archived", confidence: null });
    // Brought back, it is a draft: still none, until it is published again.
    const back = await transition(org, archived, "unarchive");
    expect(back.confidence).toBeNull();
    expect((await transition(org, back, "publish")).confidence).toEqual({
      passed: 1,
      measured: 1,
      rate: 1,
    });
  });

  it("confidence_below lists the items below a percentage, and leaves out the ones with no confidence", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const titles = ["Half", "Third", "All", "Unmeasured", "Archived"];
    const items: Record<string, FaqItemBody> = {};
    for (const title of titles) {
      items[title] = await publishItem(org, {
        question: `${title}? ${CONTENT}`,
        answer: `${title}. ${CONTENT}`,
        category: title === "Third" ? "Hours" : "Other",
      });
    }
    // 1 of 2, 1 of 3, 2 of 2; one never measured; one archived with a result that failed.
    await seedQuestion(org, { itemId: items["Half"]!.id, lastPassed: true });
    await seedQuestion(org, { itemId: items["Half"]!.id, lastPassed: false });
    await seedQuestion(org, { itemId: items["Third"]!.id, lastPassed: true });
    await seedQuestion(org, { itemId: items["Third"]!.id, lastPassed: false });
    await seedQuestion(org, { itemId: items["Third"]!.id, lastPassed: false });
    await seedQuestion(org, { itemId: items["All"]!.id, lastPassed: true });
    await seedQuestion(org, { itemId: items["All"]!.id, lastPassed: true });
    await seedQuestion(org, { itemId: items["Unmeasured"]!.id });
    await seedQuestion(org, { itemId: items["Archived"]!.id, lastPassed: false });
    await transition(org, items["Archived"]!, "archive");
    const idsOf = (page: ItemPageBody) => page.data.map((line) => line.id).sort();
    const ids = (...names: string[]) => names.map((name) => items[name]!.id).sort();

    // Below 50%: the third only; a half is not below a half.
    const below50 = await listItems(org, "?confidence_below=50");
    expect(idsOf(below50)).toEqual(ids("Third"));
    expect(below50.pagination.total).toBe(1);
    expect(below50.data[0]!.confidence).toEqual({ passed: 1, measured: 3, rate: 0.3333 });
    // Below 51%: the half too.
    expect(idsOf(await listItems(org, "?confidence_below=51"))).toEqual(ids("Half", "Third"));
    // Below 100%: everything measured that is not perfect; never the unmeasured one.
    const below100 = await listItems(org, "?confidence_below=100");
    expect(idsOf(below100)).toEqual(ids("Half", "Third"));
    expect(below100.pagination.total).toBe(2);
    // Below 1%: nothing here.
    expect((await listItems(org, "?confidence_below=1")).pagination.total).toBe(0);

    // It combines with the other filters, and the total counts the same set.
    const withCategory = await listItems(org, "?confidence_below=100&category=Hours");
    expect(idsOf(withCategory)).toEqual(ids("Third"));
    expect(withCategory.pagination.total).toBe(1);
    const paged = await listItems(org, "?confidence_below=100&per_page=1");
    expect(paged.data).toHaveLength(1);
    expect(paged.pagination).toEqual({ page: 1, per_page: 1, total: 2, total_pages: 2 });
    // An archived item has no confidence, also when the archived ones are asked for.
    expect((await listItems(org, "?confidence_below=100&status=archived")).pagination.total).toBe(
      0,
    );
    // The staff filters the same way.
    const asStaff = await call(
      "GET",
      staffUrl(org, "/items?confidence_below=50"),
      staff("observer"),
    );
    expect(idsOf(asStaff.json() as ItemPageBody)).toEqual(ids("Third"));

    for (const value of ["0", "101", "abc", "7.5"]) {
      const bad = await call("GET", orgUrl(org, `/items?confidence_below=${value}`), login(org));
      expect(bad.statusCode, value).toBe(400);
    }
  });
});

// ----- The summary -----

describe("the summary of the evaluation", () => {
  it("follows the questions, the rounds and what is published", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    await seedQuestion(org, { active: false, lastPassed: true });

    // Before any round: what the questions last did, and no results held.
    expect(await summaryOf(org)).toEqual({
      active_questions: 3,
      min_questions: 50,
      max_questions: 200,
      measured: 2,
      passed: 1,
      results_current: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: null,
      queued_generation_id: null,
    });

    // A round on its way.
    const { run, request } = await askAndTake(org);
    expect(await summaryOf(org)).toMatchObject({
      results_current: null,
      last_full_run: null,
      queued_full_run_id: run.id,
    });

    // Done.
    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(passing, true),
        answered(failing, true),
        handedOver(fresh, false),
      ]),
    );
    const done = await summaryOf(org);
    expect(done).toMatchObject({
      active_questions: 3,
      measured: 3,
      passed: 2,
      results_current: true,
      results_run_id: run.id,
      queued_full_run_id: null,
      queued_generation_id: null,
    });
    expect(done.last_full_run).toEqual({
      id: run.id,
      completed_at: (await readRun(org, run.id)).run.finished_at,
      passed: 2,
      measured: 3,
    });
    // The staff reads the same.
    expect(await summaryOf(org, staff("observer"), staffUrl)).toEqual(done);

    // Something is published: the results are of what was published before.
    await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    expect(await summaryOf(org)).toMatchObject({
      results_current: false,
      results_run_id: run.id,
      last_full_run: { id: run.id },
    });

    // A round that failed is not the last full round, and holds no results.
    const second = await askAndTake(org);
    await sync.applyIndexResult(failedResult(second.request.data, "llm_failed"));
    expect(await summaryOf(org)).toMatchObject({
      results_current: false,
      results_run_id: run.id,
      last_full_run: { id: run.id },
      queued_full_run_id: null,
    });

    // A new round over what is published now makes them current again.
    const third = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(third.request.data, [
        answered(passing, true),
        answered(failing, false),
        handedOver(fresh, true),
      ]),
    );
    expect(await summaryOf(org)).toMatchObject({
      measured: 3,
      passed: 2,
      results_current: true,
      results_run_id: third.run.id,
      last_full_run: { id: third.run.id, passed: 2, measured: 3 },
    });
  });

  it("says which generation of test questions is on its way", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);

    const asked = await write("POST", orgUrl(org, GENERATE), login(org));
    expect(asked.statusCode, asked.body).toBe(202);
    const generation = asked.json() as { id: string };

    expect(await summaryOf(org)).toMatchObject({
      queued_generation_id: generation.id,
      queued_full_run_id: null,
    });
    const [job] = await takeBatch();
    await sync.applyIndexResult(failedResult(job!.data, "llm_failed"));
    expect(await summaryOf(org)).toMatchObject({ queued_generation_id: null });
  });

  it("is each organization's own", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    const other = await seedOrganization();
    await seedQuestion(other);
    const { request } = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(request.data, [
        answered(passing, true),
        answered(failing, true),
        handedOver(fresh, true),
      ]),
    );

    expect(await summaryOf(other, staff("observer"), staffUrl)).toEqual({
      active_questions: 1,
      min_questions: 50,
      max_questions: 200,
      measured: 0,
      passed: 0,
      results_current: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: null,
      queued_generation_id: null,
    });
  });
});

// ----- No text where it does not belong -----

describe("the texts of a round", () => {
  it("go to the job and to the rows of its results: never to a log line, an error or a request row", async () => {
    const { org, passing, failing, fresh } = await seedEvaluated();
    await seedQuestion(org, { expectedText: EXPECTED });
    logLines.length = 0;

    // Asked, refused while it runs, and applied.
    const first = await askAndTake(org);
    // The job is where the questions, the references and the prompt go.
    const job = JSON.stringify(first.request.data);
    expect(job).toContain(ITEM_ANSWER);
    expect(job).toContain(EXPECTED);
    expect(job).toContain(PROMPT);
    const refused = await askRound(org);
    expect(refused.body).not.toContain(CONTENT);
    const ids = payloadOf(first.request).questions.map((q) => q.question_id);
    expect(
      await sync.applyIndexResult(
        doneResult(
          first.request.data,
          ids.map((id) => answered(id, id !== failing)),
        ),
      ),
    ).toBe("applied");
    // Results without effect, one out of the contract, one that failed, and the deadline.
    await sync.applyIndexResult(doneResult(first.request.data, [answered(passing, true)]));
    await sync.applyIndexResult(
      doneResult(first.request.data, [answered(passing, true)], { request_id: newId() }),
    );
    const second = await askAndTake(org);
    await sync.applyIndexResult(doneResult(second.request.data, [answered(fresh, true)]));
    const third = await askAndTake(org);
    await sync.applyIndexResult(failedResult(third.request.data, "llm_failed"));
    runOf(await askRound(org));
    await sync.runFaqSweep(new Date(Date.now() + 1_801_000));
    // The reads, with their texts.
    const read = await readRun(org, first.run.id);
    expect(JSON.stringify(read.results)).toContain(AI_ANSWER);
    expect(JSON.stringify(read.results)).toContain(JUDGE_SENTENCE);
    await listRuns(org);
    await summaryOf(org);

    // The answers and the judge's sentences are the organization's content: on the rows of the round.
    expect(JSON.stringify(await resultRows(first.run.id))).toContain(CONTENT);
    // No request row carries a text, whatever became of the round; nor does a round's own row.
    const rows = await requestRows(org);
    expect(rows.map((row) => row.state).sort()).toEqual(["done", "failed", "failed", "failed"]);
    expect(rows.every((row) => row.kind === "evaluation")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(CONTENT);
    expect(JSON.stringify(await runRows(org))).not.toContain(CONTENT);
    // A round is recorded in no audit event, asked for, applied, refused or timed out.
    expect(await evaluationEvents(org)).toBe(0);
    // No log line carries a text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("opening hours");
    expect(logged).not.toContain("example clinic");
    expect(logged).not.toContain("agrees with the reference");
    // What is logged of a round is ids, counts, the models and tokens.
    expect(logged).toContain(first.run.id);
    expect(logged).toContain("example/answer-model");
  });
});
