/**
 * Integration test — the test questions of the FAQ evaluation and their
 * generator (harness contract 1.5.0), against a real Postgres and a real
 * Redis:
 *
 *   GET   …/faq/evaluation/questions                (organization and staff)  → 200
 *   POST  …/faq/evaluation/questions                (organization and staff)  → 201
 *   PATCH …/faq/evaluation/questions/{question_id}  (organization and staff)  → 200
 *   POST  …/faq/evaluation/questions/generate       (organization and staff)  → 202
 *   GET   …/faq/ai/requests/{request_id}            → the generation, with its counts
 *   GET   …/faq/summary                             → `evaluation`
 *   the harness's result                            → the questions enter the set
 *   the sweep                                       → `timeout` at the deadline
 *   the first publication of an item from use       → its question enters the set
 *
 * There is no harness here. The test stands in its place: it reads the batch
 * queue itself (`takeGeneration`), and hands the results to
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
 * The test login belongs to one organization at a time: what a case needs in
 * a second organization is done by the staff.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user, partner
 * row and Redis key is removed and the environment restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries a text. `CONTENT` stands for the
 * organization's content (a question, an answer, an expected text): it is in
 * the tables and in the audit event of a question, and must never be in a
 * log line, an error or the row of a generation's request.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-evaluation-questions.test.ts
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

/** In every question, answer and expected text: never in a log line, an error or a request row. */
const CONTENT = "CONTENT-opening-hours-3f7d";

const ITEM_QUESTION = `What are your opening hours? ${CONTENT}`;
const ITEM_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;
const TEXT = `Are you open on Sundays? ${CONTENT}`;
const EXPECTED = `No, we are closed on Sundays. ${CONTENT}`;

const BATCH_QUEUE = "bevox.knowledge.batch";
const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_GENERATE_PER_DAY",
  "FAQ_AI_GENERATE_TIMEOUT_SECONDS",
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
const QUESTIONS = "/evaluation/questions";
const GENERATE = "/evaluation/questions/generate";

interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  published: { id: string; question: string; answer: string | null } | null;
  pending: { id: string; question: string; answer: string | null } | null;
}
interface QuestionBody {
  id: string;
  text: string;
  expectation: string;
  item_id: string | null;
  item_question: string | null;
  expected_text: string | null;
  origin: string;
  active: boolean;
  expects_now: string;
  last_result: {
    passed: boolean;
    outcome: string;
    evaluated_at: string;
    run_id: string;
  } | null;
  created_at: string;
  updated_at: string;
}
interface QuestionPageBody {
  data: QuestionBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface AiRequestBody {
  id: string;
  kind: string;
  state: string;
  item_id: string | null;
  version_id: string | null;
  result: Record<string, unknown> | null;
  error_code: string | null;
  usage: Record<string, unknown> | null;
  created_at: string;
  deadline_at: string;
  finished_at: string | null;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
/** A row of `faq_evaluation_questions`, as the driver of the test's own pool hands it. */
interface QuestionRow {
  id: string;
  organization_id: string;
  text: string;
  text_key: string;
  expectation: string;
  item_id: string | null;
  expected_text: string | null;
  origin: string;
  active: boolean;
  last_run_id: string | null;
  last_passed: boolean | null;
  last_outcome: string | null;
  last_evaluated_at: Date | null;
  created_by_type: string;
  created_by_id: string | null;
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
  deadline_at: Date;
  created_at: Date;
  finished_at: Date | null;
}
/** A row of `audit_events`. */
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
interface GeneratePayload {
  locale: string;
  items: Array<{
    item_id: string;
    question: string;
    answer: string;
    sensitive: boolean;
    want: number;
    existing: string[];
  }>;
  off_base: { want: number; existing: string[] };
}
interface QueuedRequest {
  name: string;
  jobId: string | undefined;
  opts: Record<string, unknown>;
  data: KnowledgeRequest;
  payload: GeneratePayload;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let sync: typeof IndexSync;
let partners: typeof Partners;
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

/** The least and the most test questions of an evaluation, for the rest of the case. */
function configureSet(least: number, most: number): void {
  // Both before the configuration is read again: the most cannot be below the least.
  process.env.FAQ_EVALUATION_MIN_QUESTIONS = String(least);
  process.env.FAQ_EVALUATION_MAX_QUESTIONS = String(most);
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

function questionOf(res: LightMyRequestResponse, status = 201): QuestionBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as QuestionBody;
}

function requestOf(res: LightMyRequestResponse, status = 202): AiRequestBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as AiRequestBody;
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

/** Adds a test question as a staff admin, with a reason. */
function addQuestionAsStaff(
  organizationId: string,
  body: Record<string, unknown> = { text: TEXT, expectation: "handoff" },
): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, QUESTIONS), staff("admin"), {
    ...body,
    reason: REASON,
  });
}

/** Asks for a generation as a staff admin, with a reason. */
function generateAsStaff(organizationId: string): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, GENERATE), staff("admin"), { reason: REASON });
}

/**
 * An item that came from use, written straight into the tables as the triage
 * leaves one that a person then answered: source `usage`, by the system, one
 * version in review, with an answer. Its revision is 1.
 */
async function seedUsageItem(
  organizationId: string,
  question: string,
  answer: string | null = ITEM_ANSWER,
): Promise<{ id: string; revision: number }> {
  const itemId = newId();
  await pool.query(
    `INSERT INTO faq_items (id, organization_id, source, created_by_type, asked_count)
     VALUES ($1,$2,'usage','system',3)`,
    [itemId, organizationId],
  );
  await pool.query(
    `INSERT INTO faq_item_versions
       (id, item_id, organization_id, number, state, question, question_key, answer,
        created_by_type, submitted_at, submitted_by_type)
     VALUES ($1,$2,$3,1,'in_review',$4,$5,$6,'system',now(),'system')`,
    [
      newId(),
      itemId,
      organizationId,
      question,
      question.trim().replace(/\s+/g, " ").toLowerCase(),
      answer,
    ],
  );
  return { id: itemId, revision: 1 };
}

/** Adds a test question as the login. */
function addQuestion(
  organizationId: string,
  body: Record<string, unknown> = { text: TEXT, expectation: "handoff" },
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, QUESTIONS), headers, body);
}

/** Changes a test question as the login. */
function patchQuestion(
  organizationId: string,
  questionId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("PATCH", orgUrl(organizationId, `${QUESTIONS}/${questionId}`), headers, body);
}

async function listQuestions(
  organizationId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<QuestionPageBody> {
  const res = await call("GET", orgUrl(organizationId, `${QUESTIONS}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as QuestionPageBody;
}

/** Asks for a generation as the login, with no body. */
function generate(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, GENERATE), headers);
}

async function readRequest(organizationId: string, requestId: string): Promise<AiRequestBody> {
  return requestOf(
    await call("GET", orgUrl(organizationId, `/ai/requests/${requestId}`), login(organizationId)),
    200,
  );
}

async function questionRows(organizationId: string): Promise<QuestionRow[]> {
  const res = await pool.query<QuestionRow>(
    `SELECT * FROM faq_evaluation_questions WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function questionRow(questionId: string): Promise<QuestionRow> {
  const res = await pool.query<QuestionRow>(
    `SELECT * FROM faq_evaluation_questions WHERE id = $1`,
    [questionId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/**
 * Test questions written straight into the tables, in use unless said
 * otherwise, off base (no item, a handoff expected), each with its own text.
 */
async function seedQuestions(
  organizationId: string,
  count: number,
  v: { active?: boolean; prefix?: string } = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const id = newId();
    const text = `${v.prefix ?? "Seeded question"} ${id}?`;
    await pool.query(
      `INSERT INTO faq_evaluation_questions
         (id, organization_id, text, text_key, expectation, origin, active, created_by_type)
       VALUES ($1,$2,$3,$4,'handoff','manual',$5,'system')`,
      [id, organizationId, text, text.toLowerCase(), v.active ?? true],
    );
    ids.push(id);
  }
  return ids;
}

/** Gives a question a last result, as a round would. */
async function setLastResult(questionId: string, passed: boolean): Promise<string> {
  const runId = newId();
  await pool.query(
    `UPDATE faq_evaluation_questions
        SET last_run_id = $2, last_passed = $3, last_outcome = $4, last_evaluated_at = now()
      WHERE id = $1`,
    [questionId, runId, passed, passed ? "answered" : "handoff"],
  );
  return runId;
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

/** The organization's audit events with this action, staff ones included (`staff.` in front). */
async function auditOf(organizationId: string, action: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type::text AS actor_type, actor_id, reason_text,
            before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND action IN ($2, $3)
      ORDER BY created_at, id`,
    [organizationId, action, `staff.${action}`],
  );
  return res.rows;
}

/**
 * The generations the harness would find on the batch queue, oldest first,
 * each one checked against the contract. Every job is taken off the queue.
 *
 * A generation that added questions is followed by an evaluation round the
 * system starts by itself, whose job travels on the same queue: those jobs
 * are taken off too, checked against the contract, and left out of what is
 * returned. The rounds are in test/integration/faq-evaluation-runs.test.ts.
 */
async function takeGenerations(): Promise<QueuedRequest[]> {
  const jobs = await batch.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedRequest[] = [];
  for (const job of jobs) {
    const data = checkRequest(job.data);
    await job.remove();
    if (job.name === "ai.evaluate") continue;
    taken.push({
      name: job.name,
      jobId: job.id,
      opts: job.opts as Record<string, unknown>,
      data,
      payload: data.payload as unknown as GeneratePayload,
    });
  }
  return taken;
}

/** The one generation on the batch queue. */
async function takeGeneration(): Promise<QueuedRequest> {
  const taken = await takeGenerations();
  expect(taken.map((r) => r.name)).toEqual(["ai.generate_questions"]);
  return taken[0]!;
}

/**
 * What the summary says of the rounds of an organization that never ran one:
 * nothing measured, no results held, nothing on its way. The rounds
 * themselves are in test/integration/faq-evaluation-runs.test.ts.
 */
const NO_ROUNDS = {
  measured: 0,
  passed: 0,
  results_current: null,
  results_run_id: null,
  last_full_run: null,
  queued_full_run_id: null,
  queued_generation_id: null,
};

const USAGE = {
  input_tokens: 9000,
  output_tokens: 1800,
  cost_usd_micros: 4200,
  model: "example/model",
};

interface GeneratedQuestion {
  text: string;
  item_id: string | null;
}

/** The result the harness sends for a generation it finished. */
function doneResult(
  request: KnowledgeRequest,
  questions: GeneratedQuestion[],
  dropped = 0,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result: { questions, dropped },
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

/** Asks for a generation as the login and takes its job off the batch queue. */
async function askGeneration(
  organizationId: string,
): Promise<{ asked: AiRequestBody; request: QueuedRequest }> {
  const asked = requestOf(await generate(organizationId));
  const request = await takeGeneration();
  expect(request.data.request_id).toBe(asked.id);
  return { asked, request };
}

// ----- The set: who may do what -----

describe("who may read and change the test questions", () => {
  it("a login with the role admin adds, changes and lists; the question comes back as stored", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "admin");
    const item = await publishItem(org);

    const created = questionOf(
      await addQuestion(org, { text: `  ${TEXT}  `, expectation: "item", item_id: item.id }),
    );

    expect(created).toMatchObject({
      text: TEXT,
      expectation: "item",
      item_id: item.id,
      item_question: ITEM_QUESTION,
      expected_text: null,
      origin: "manual",
      active: true,
      // The item is published and not sensitive: a round would expect an answer.
      expects_now: "answer",
      last_result: null,
    });
    expect(Object.keys(created).sort()).toEqual(
      [
        "id",
        "text",
        "expectation",
        "item_id",
        "item_question",
        "expected_text",
        "origin",
        "active",
        "expects_now",
        "last_result",
        "created_at",
        "updated_at",
      ].sort(),
    );
    expect(await questionRow(created.id)).toMatchObject({
      organization_id: org,
      text: TEXT,
      text_key: TEXT.toLowerCase(),
      expectation: "item",
      item_id: item.id,
      expected_text: null,
      origin: "manual",
      active: true,
      last_run_id: null,
      last_passed: null,
      last_outcome: null,
      last_evaluated_at: null,
      created_by_type: "user",
      created_by_id: userId,
    });

    const changed = questionOf(await patchQuestion(org, created.id, { active: false }), 200);
    expect(changed).toMatchObject({ id: created.id, active: false, text: TEXT });

    const page = await listQuestions(org);
    expect(page.pagination).toEqual({ page: 1, per_page: 20, total: 1, total_pages: 1 });
    expect(page.data).toEqual([changed]);
  });

  it("a login with the role operator reads the questions and is refused the three writes", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const question = questionOf(await addQuestion(org));
    await setLoginRole(org, "operator");

    expect((await listQuestions(org)).data.map((q) => q.id)).toEqual([question.id]);
    const refused = [
      await addQuestion(org, { text: `${TEXT} again`, expectation: "handoff" }),
      await patchQuestion(org, question.id, { active: false }),
      await generate(org),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "admin" },
      });
    }
    expect(await questionRows(org)).toHaveLength(1);
    expect((await questionRow(question.id)).active).toBe(true);
    expect(await requestRows(org)).toHaveLength(0);
  });

  it("a role below operator, and a person without the faq module, are refused everything", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "professional_viewer");
    const p = await partnerOwning(org);
    const outsider = await personOf(p, org, "owner", ["agenda"]);
    const questionId = newId();

    for (const headers of [login(org), bearer(outsider.token)]) {
      const refused = [
        await call("GET", orgUrl(org, QUESTIONS), headers),
        await addQuestion(org, { text: TEXT, expectation: "handoff" }, headers),
        await patchQuestion(org, questionId, { active: false }, headers),
        await generate(org, headers),
      ];
      for (const res of refused) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }
    expect(await questionRows(org)).toHaveLength(0);
    expect(await takeGenerations()).toEqual([]);
  });

  it("a partner key does all four; a partner's person by its role; each is recorded as who it is", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const admin = await personOf(p, org, "admin", ["faq"]);
    const operator = await personOf(p, org, "operator", ["faq"]);

    const byKey = questionOf(
      await addQuestion(org, { text: TEXT, expectation: "handoff" }, bearer(p.key)),
    );
    const byPerson = questionOf(
      await addQuestion(
        org,
        { text: `${TEXT} again`, expectation: "text", expected_text: EXPECTED },
        bearer(admin.token),
      ),
    );
    questionOf(await patchQuestion(org, byKey.id, { active: false }, bearer(admin.token)), 200);
    questionOf(await patchQuestion(org, byPerson.id, { active: false }, bearer(p.key)), 200);

    expect(await questionRow(byKey.id)).toMatchObject({
      created_by_type: "partner",
      created_by_id: p.partnerId,
    });
    expect(await questionRow(byPerson.id)).toMatchObject({
      created_by_type: "partner_person",
      created_by_id: admin.personId,
      expectation: "text",
      expected_text: EXPECTED,
    });

    // The person with the role operator reads, and is refused the writes.
    expect((await listQuestions(org, "", bearer(operator.token))).pagination.total).toBe(2);
    expect((await listQuestions(org, "", bearer(p.key))).pagination.total).toBe(2);
    const refused = [
      await addQuestion(org, { text: `${TEXT} 3`, expectation: "handoff" }, bearer(operator.token)),
      await patchQuestion(org, byKey.id, { active: true }, bearer(operator.token)),
      await generate(org, bearer(operator.token)),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).details).toMatchObject({ required_role: "admin" });
    }

    // The key and the person with the role admin ask for a generation.
    const first = requestOf(await generate(org, bearer(p.key)));
    expect(await requestRow(first.id)).toMatchObject({
      kind: "generate_questions",
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });
    await sync.applyIndexResult(failedResult((await takeGeneration()).data, "llm_failed"));
    const second = requestOf(await generate(org, bearer(admin.token)));
    expect(await requestRow(second.id)).toMatchObject({
      requested_by_type: "partner_person",
      requested_by_id: admin.personId,
    });

    // Never a key or its prefix on a question or a request.
    const stored = JSON.stringify([await questionRows(org), await requestRows(org)]);
    expect(stored).not.toContain(p.key);
    expect(stored).not.toContain(p.prefix);
  });

  it("a partner key reaches only its own organizations", async () => {
    const org = await seedOrganization();
    const theirs = await seedOrganization();
    const p = await partnerOwning(org);
    const refused = [
      await call("GET", orgUrl(theirs, QUESTIONS), bearer(p.key)),
      await addQuestion(theirs, { text: TEXT, expectation: "handoff" }, bearer(p.key)),
      await generate(theirs, bearer(p.key)),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(404);
    }
    expect(await questionRows(theirs)).toHaveLength(0);
  });

  it("the three writes of the organization need their Idempotency-Key, and a repeated key answers the same", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const body = { text: TEXT, expectation: "handoff" };

    const withoutKey = await call("POST", orgUrl(org, QUESTIONS), login(org), body);
    expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    expect(
      (await call("POST", orgUrl(org, GENERATE), login(org))).statusCode,
      "generate without a key",
    ).toBe(400);
    expect(await questionRows(org)).toHaveLength(0);
    expect(await requestRows(org)).toHaveLength(0);

    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const first = questionOf(await call("POST", orgUrl(org, QUESTIONS), headers, body));
    const again = questionOf(await call("POST", orgUrl(org, QUESTIONS), headers, body));
    expect(again.id).toBe(first.id);
    expect(await questionRows(org)).toHaveLength(1);
    expect(
      (await call("PATCH", orgUrl(org, `${QUESTIONS}/${first.id}`), login(org), { active: false }))
        .statusCode,
      "patch without a key",
    ).toBe(400);
  });

  describe("staff", () => {
    it("admin and support write with a reason; the three roles read; the observer writes nothing", async () => {
      const org = await seedOrganization();
      const item = await publishItemAsStaff(org);

      const byAdmin = questionOf(
        await call("POST", staffUrl(org, QUESTIONS), staff("admin"), {
          text: TEXT,
          expectation: "item",
          item_id: item.id,
          reason: REASON,
        }),
      );
      const bySupport = questionOf(
        await call("PATCH", staffUrl(org, `${QUESTIONS}/${byAdmin.id}`), staff("support"), {
          active: false,
          reason: REASON,
        }),
        200,
      );
      expect(bySupport).toMatchObject({ id: byAdmin.id, active: false });
      expect(await questionRow(byAdmin.id)).toMatchObject({
        created_by_type: "staff",
        created_by_id: staffIds.admin,
        origin: "manual",
      });

      for (const role of ["admin", "support", "observer"] as const) {
        const res = await call("GET", staffUrl(org, QUESTIONS), staff(role));
        expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
        expect((res.json() as QuestionPageBody).data.map((q) => q.id)).toEqual([byAdmin.id]);
      }

      const refused = [
        await call("POST", staffUrl(org, QUESTIONS), staff("observer"), {
          text: `${TEXT} again`,
          expectation: "handoff",
          reason: REASON,
        }),
        await call("PATCH", staffUrl(org, `${QUESTIONS}/${byAdmin.id}`), staff("observer"), {
          active: true,
          reason: REASON,
        }),
        await call("POST", staffUrl(org, GENERATE), staff("observer"), { reason: REASON }),
      ];
      for (const res of refused) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
      expect(await questionRows(org)).toHaveLength(1);
      expect((await questionRow(byAdmin.id)).active).toBe(false);
      expect(await requestRows(org)).toHaveLength(0);
    });

    it("each of the three writes needs its reason, the generation included", async () => {
      const org = await seedOrganization();
      await seedLogin(org, "admin");
      await publishItem(org);
      const question = questionOf(await addQuestion(org));

      const withoutReason = [
        await call("POST", staffUrl(org, QUESTIONS), staff("admin"), {
          text: `${TEXT} again`,
          expectation: "handoff",
        }),
        await call("PATCH", staffUrl(org, `${QUESTIONS}/${question.id}`), staff("admin"), {
          active: false,
        }),
        await call("POST", staffUrl(org, GENERATE), staff("admin"), {}),
        await call("POST", staffUrl(org, GENERATE), staff("admin")),
        await call("POST", staffUrl(org, GENERATE), staff("admin"), { reason: "   " }),
      ];
      for (const res of withoutReason) {
        expect(res.statusCode, res.body).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      expect(await questionRows(org)).toHaveLength(1);
      expect(await requestRows(org)).toHaveLength(0);

      // With it, the generation is asked for, by the staff account, and recorded with the reason.
      const asked = requestOf(
        await call("POST", staffUrl(org, GENERATE), staff("support"), { reason: REASON }),
      );
      expect(await requestRow(asked.id)).toMatchObject({
        kind: "generate_questions",
        state: "queued",
        requested_by_type: "staff",
        requested_by_id: staffIds.support,
      });
      const [event] = await auditOf(org, "faq.evaluation_generation_requested");
      expect(event).toMatchObject({
        action: "staff.faq.evaluation_generation_requested",
        actor_type: "user",
        actor_id: null,
        reason_text: REASON,
        after_json: { request_id: asked.id, actor_staff_id: staffIds.support },
      });
      // The three roles read the request.
      for (const role of ["admin", "support", "observer"] as const) {
        const read = await call("GET", staffUrl(org, `/ai/requests/${asked.id}`), staff(role));
        expect(requestOf(read, 200).kind, role).toBe("generate_questions");
      }
    });

    it("an organization that does not exist answers 404 on every route", async () => {
      const unknown = newId();
      const responses = [
        await call("GET", staffUrl(unknown, QUESTIONS), staff("admin")),
        await call("POST", staffUrl(unknown, QUESTIONS), staff("admin"), {
          text: TEXT,
          expectation: "handoff",
          reason: REASON,
        }),
        await call("PATCH", staffUrl(unknown, `${QUESTIONS}/${newId()}`), staff("admin"), {
          active: false,
          reason: REASON,
        }),
        await call("POST", staffUrl(unknown, GENERATE), staff("admin"), { reason: REASON }),
      ];
      for (const res of responses) {
        expect(res.statusCode, res.body).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
    });
  });
});

// ----- The set: its rules -----

describe("adding a question", () => {
  it("the three expectations, each with what it demands", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);

    const held = questionOf(
      await addQuestion(org, { text: `Item? ${CONTENT}`, expectation: "item", item_id: item.id }),
    );
    const text = questionOf(
      await addQuestion(org, {
        text: `Text? ${CONTENT}`,
        expectation: "text",
        expected_text: `  ${EXPECTED}  `,
      }),
    );
    const about = questionOf(
      await addQuestion(org, {
        text: `About? ${CONTENT}`,
        expectation: "text",
        expected_text: EXPECTED,
        item_id: item.id,
      }),
    );
    const handoff = questionOf(
      await addQuestion(org, { text: `Handoff? ${CONTENT}`, expectation: "handoff" }),
    );

    expect(held).toMatchObject({ expectation: "item", item_id: item.id, expects_now: "answer" });
    expect(text).toMatchObject({
      expectation: "text",
      expected_text: EXPECTED,
      item_id: null,
      item_question: null,
      expects_now: "answer",
    });
    expect(about).toMatchObject({
      expectation: "text",
      item_id: item.id,
      item_question: ITEM_QUESTION,
      expects_now: "answer",
    });
    expect(handoff).toMatchObject({
      expectation: "handoff",
      item_id: null,
      expected_text: null,
      expects_now: "handoff",
    });
  });

  it("refuses a body that does not fit, and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    for (const body of [
      {},
      { text: TEXT },
      { text: "   ", expectation: "handoff" },
      { text: "q".repeat(501), expectation: "handoff" },
      { text: TEXT, expectation: "answer" },
      // What the expectation demands is missing.
      { text: TEXT, expectation: "item" },
      { text: TEXT, expectation: "text" },
      { text: TEXT, expectation: "text", expected_text: "e".repeat(4001) },
      // A field the expectation forbids.
      { text: TEXT, expectation: "handoff", item_id: item.id },
      { text: TEXT, expectation: "handoff", expected_text: EXPECTED },
      { text: TEXT, expectation: "item", item_id: item.id, expected_text: EXPECTED },
      // What a person does not choose.
      { text: TEXT, expectation: "handoff", origin: "generated" },
      { text: TEXT, expectation: "handoff", active: false },
      { text: TEXT, expectation: "item", item_id: "not-a-uuid" },
    ]) {
      const res = await addQuestion(org, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await questionRows(org)).toHaveLength(0);
  });

  it("another organization's item is not found, exactly as one that does not exist", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const theirs = await publishItemAsStaff(other);
    const unknown = newId();

    const forTheirs = await addQuestion(org, {
      text: TEXT,
      expectation: "item",
      item_id: theirs.id,
    });
    const forUnknown = await addQuestion(org, {
      text: TEXT,
      expectation: "item",
      item_id: unknown,
    });
    const asText = await addQuestion(org, {
      text: TEXT,
      expectation: "text",
      expected_text: EXPECTED,
      item_id: theirs.id,
    });

    for (const res of [forTheirs, forUnknown, asText]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
    }
    expect(errorOf(forTheirs).message.replace(theirs.id, "")).toBe(
      errorOf(forUnknown).message.replace(unknown, ""),
    );
    expect(await questionRows(org)).toHaveLength(0);
    // As staff too.
    const asStaff = await addQuestionAsStaff(org, {
      text: TEXT,
      expectation: "item",
      item_id: theirs.id,
    });
    expect(asStaff.statusCode, asStaff.body).toBe(404);
  });

  it("two questions of an organization cannot have the same text: 409 with the one that has it", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const first = questionOf(
      await addQuestion(org, { text: "Are you open on Sundays?", expectation: "handoff" }),
    );

    for (const text of [
      "Are you open on Sundays?",
      "  are you   open on SUNDAYS?  ",
      "Are you open on\tSundays?",
    ]) {
      const res = await addQuestion(org, { text, expectation: "text", expected_text: EXPECTED });
      expect(res.statusCode, JSON.stringify(text)).toBe(409);
      expect(errorOf(res)).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_EXISTS",
        details: { question_id: first.id },
      });
    }
    // Turned off, it still holds its text.
    questionOf(await patchQuestion(org, first.id, { active: false }), 200);
    const whileOff = await addQuestion(org, {
      text: "Are you open on Sundays?",
      expectation: "handoff",
    });
    expect(whileOff.statusCode, whileOff.body).toBe(409);
    expect(await questionRows(org)).toHaveLength(1);

    // As staff, the same refusal; another organization has its own texts.
    const asStaff = await addQuestionAsStaff(org, {
      text: "Are you open on Sundays?",
      expectation: "handoff",
    });
    expect(asStaff.statusCode, asStaff.body).toBe(409);
    expect(errorOf(asStaff).details).toMatchObject({ question_id: first.id });
    questionOf(
      await addQuestionAsStaff(other, {
        text: "Are you open on Sundays?",
        expectation: "handoff",
      }),
    );
  });
});

describe("the ceiling of questions in use", () => {
  it("at the ceiling a creation is 409 FAQ_EVALUATION_QUESTION_LIMIT; turned off, a question does not count", async () => {
    configureSet(1, 3);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const [first] = await seedQuestions(org, 3);
    await seedQuestions(org, 4, { active: false, prefix: "Turned off" });

    const refused = await addQuestion(org);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "FAQ_EVALUATION_QUESTION_LIMIT",
      details: { limit: 3 },
    });
    // As staff, the same ceiling.
    const asStaff = await addQuestionAsStaff(org);
    expect(asStaff.statusCode, asStaff.body).toBe(409);
    expect(errorOf(asStaff).code).toBe("FAQ_EVALUATION_QUESTION_LIMIT");

    // One turned off makes room for one.
    questionOf(await patchQuestion(org, first!, { active: false }), 200);
    const created = questionOf(await addQuestion(org));
    // And it cannot be turned on again while the set is full.
    const turnedOn = await patchQuestion(org, first!, { active: true });
    expect(turnedOn.statusCode, turnedOn.body).toBe(409);
    expect(errorOf(turnedOn)).toMatchObject({
      code: "FAQ_EVALUATION_QUESTION_LIMIT",
      details: { limit: 3 },
    });
    expect((await questionRow(first!)).active).toBe(false);
    // A question in use can still be changed at the ceiling.
    questionOf(await patchQuestion(org, created.id, { text: `${TEXT} changed` }), 200);
    // The summary counts the ones in use.
    const summary = await call("GET", orgUrl(org, "/summary"), login(org));
    expect((summary.json() as { evaluation: unknown }).evaluation).toEqual({
      ...NO_ROUNDS,
      active_questions: 3,
      min_questions: 1,
      max_questions: 3,
    });
  });

  it("holds under concurrency: of many creations at once, only the ones that fit go through", async () => {
    configureSet(1, 3);
    const org = await seedOrganization();
    await seedLogin(org, "admin");

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_unused, n) =>
        addQuestion(org, { text: `Question number ${n}? ${CONTENT}`, expectation: "handoff" }),
      ),
    );

    const statuses = responses.map((res) => res.statusCode).sort();
    expect(statuses).toEqual([201, 201, 201, 409, 409, 409, 409, 409]);
    for (const res of responses.filter((r) => r.statusCode === 409)) {
      expect(errorOf(res).code).toBe("FAQ_EVALUATION_QUESTION_LIMIT");
    }
    const rows = await questionRows(org);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.active)).toBe(true);
  });

  it("holds under concurrency when questions are turned on at once", async () => {
    configureSet(1, 3);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedQuestions(org, 2);
    const off = await seedQuestions(org, 5, { active: false, prefix: "Turned off" });

    const responses = await Promise.all(off.map((id) => patchQuestion(org, id, { active: true })));

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 409, 409, 409, 409]);
    expect((await questionRows(org)).filter((row) => row.active)).toHaveLength(3);
  });

  it("the same text added twice at once enters once", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");

    const responses = await Promise.all([
      addQuestion(org, { text: TEXT, expectation: "handoff" }),
      addQuestion(org, { text: TEXT.toUpperCase(), expectation: "handoff" }),
      addQuestion(org, { text: `  ${TEXT}`, expectation: "handoff" }),
    ]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([201, 409, 409]);
    const rows = await questionRows(org);
    expect(rows).toHaveLength(1);
    for (const res of responses.filter((r) => r.statusCode === 409)) {
      expect(errorOf(res)).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_EXISTS",
        details: { question_id: rows[0]!.id },
      });
    }
  });
});

describe("changing a question", () => {
  it("turning it off and on keeps its last result", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const question = questionOf(await addQuestion(org));
    const runId = await setLastResult(question.id, true);

    const off = questionOf(await patchQuestion(org, question.id, { active: false }), 200);
    expect(off.active).toBe(false);
    expect(off.last_result).toMatchObject({ passed: true, outcome: "answered", run_id: runId });
    const on = questionOf(await patchQuestion(org, question.id, { active: true }), 200);
    expect(on.last_result).toEqual(off.last_result);
    expect(await questionRow(question.id)).toMatchObject({
      active: true,
      last_run_id: runId,
      last_passed: true,
      last_outcome: "answered",
    });
  });

  it("a change to the text, the expectation, the item or the expected text erases its last result", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const second = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const changes: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ text: `${TEXT} changed` }, { text: `${TEXT} changed` }],
      [
        { expectation: "text", expected_text: EXPECTED },
        { expectation: "text", expected_text: EXPECTED, item_id: item.id },
      ],
      [{ item_id: second.id }, { item_id: second.id, item_question: `Do you deliver? ${CONTENT}` }],
    ];
    for (const [n, [patch, after]] of changes.entries()) {
      const question = questionOf(
        await addQuestion(org, {
          text: `Question ${n}? ${CONTENT}`,
          expectation: "item",
          item_id: item.id,
        }),
      );
      await setLastResult(question.id, false);
      expect((await listQuestions(org, `?item_id=${item.id}&result=failed`)).data).toHaveLength(1);

      const changed = questionOf(await patchQuestion(org, question.id, patch), 200);

      expect(changed, JSON.stringify(patch)).toMatchObject({ ...after, last_result: null });
      expect(await questionRow(question.id), JSON.stringify(patch)).toMatchObject({
        last_run_id: null,
        last_passed: null,
        last_outcome: null,
        last_evaluated_at: null,
      });
    }

    // The expected text of a question held against a text.
    const held = questionOf(
      await addQuestion(org, {
        text: `Held against a text? ${CONTENT}`,
        expectation: "text",
        expected_text: EXPECTED,
      }),
    );
    await setLastResult(held.id, true);
    const changed = questionOf(
      await patchQuestion(org, held.id, { expected_text: `${EXPECTED} Always.` }),
      200,
    );
    expect(changed).toMatchObject({ expected_text: `${EXPECTED} Always.`, last_result: null });
  });

  it("a change that changes nothing writes nothing: the last result and the time of change stay", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const question = questionOf(await addQuestion(org));
    await setLastResult(question.id, true);
    const before = await questionRow(question.id);
    const events = (await auditOf(org, "faq.evaluation_question_updated")).length;

    const same = questionOf(
      await patchQuestion(org, question.id, {
        text: TEXT,
        expectation: "handoff",
        item_id: null,
        expected_text: null,
        active: true,
      }),
      200,
    );

    expect(same.last_result).not.toBeNull();
    expect(await questionRow(question.id)).toEqual(before);
    expect(await auditOf(org, "faq.evaluation_question_updated")).toHaveLength(events);
  });

  it("the question that results must be a valid one as a whole: 400 naming the field", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const held = questionOf(
      await addQuestion(org, { text: `Item? ${CONTENT}`, expectation: "item", item_id: item.id }),
    );
    const handoff = questionOf(
      await addQuestion(org, { text: `Handoff? ${CONTENT}`, expectation: "handoff" }),
    );

    const cases: Array<[string, Record<string, unknown>, string]> = [
      [held.id, { expectation: "handoff" }, "item_id"],
      [held.id, { item_id: null }, "item_id"],
      [held.id, { expected_text: EXPECTED }, "expected_text"],
      [held.id, { expectation: "text" }, "expected_text"],
      [handoff.id, { expectation: "item" }, "item_id"],
      [handoff.id, { item_id: item.id }, "item_id"],
      [handoff.id, { expected_text: EXPECTED }, "expected_text"],
    ];
    for (const [id, patch, field] of cases) {
      const res = await patchQuestion(org, id, patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
      expect(errorOf(res)).toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    // With what the new expectation demands, the same change goes through.
    expect(
      questionOf(await patchQuestion(org, held.id, { expectation: "handoff", item_id: null }), 200),
    ).toMatchObject({ expectation: "handoff", item_id: null, expects_now: "handoff" });
    expect(
      questionOf(
        await patchQuestion(org, handoff.id, { expectation: "item", item_id: item.id }),
        200,
      ),
    ).toMatchObject({ expectation: "item", item_id: item.id, expects_now: "answer" });
    // A body with no field, an unknown key or a revision is refused before that.
    for (const body of [{}, { base_revision: 1, active: false }, { origin: "usage" }]) {
      const res = await patchQuestion(org, held.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it("a text another question has is 409 with that question; its own text written another way is not", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const first = questionOf(
      await addQuestion(org, { text: "Are you open on Sundays?", expectation: "handoff" }),
    );
    const second = questionOf(
      await addQuestion(org, { text: "Do you sell gift cards?", expectation: "handoff" }),
    );
    await setLastResult(second.id, true);

    const refused = await patchQuestion(org, second.id, { text: "ARE YOU OPEN   ON SUNDAYS?" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "FAQ_EVALUATION_QUESTION_EXISTS",
      details: { question_id: first.id },
    });
    // Nothing of the refused change stayed: not the text, not the erased result.
    expect(await questionRow(second.id)).toMatchObject({
      text: "Do you sell gift cards?",
      last_passed: true,
    });

    const own = questionOf(
      await patchQuestion(org, second.id, { text: "DO YOU SELL GIFT CARDS?" }),
      200,
    );
    expect(own.text).toBe("DO YOU SELL GIFT CARDS?");
    expect((await questionRow(second.id)).text_key).toBe("do you sell gift cards?");
  });

  it("another organization's question, and another organization's item, are not found, as unknown ones", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const theirItem = await publishItemAsStaff(other);
    const mine = questionOf(
      await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }),
    );
    const theirs = questionOf(await addQuestionAsStaff(other));
    const unknown = newId();

    const forTheirs = await patchQuestion(org, theirs.id, { active: false });
    const forUnknown = await patchQuestion(org, unknown, { active: false });
    for (const res of [forTheirs, forUnknown]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
    }
    expect(errorOf(forTheirs).message.replace(theirs.id, "")).toBe(
      errorOf(forUnknown).message.replace(unknown, ""),
    );
    expect((await questionRow(theirs.id)).active).toBe(true);
    // As staff of the wrong organization, the same.
    const asStaff = await call(
      "PATCH",
      staffUrl(org, `${QUESTIONS}/${theirs.id}`),
      staff("admin"),
      { active: false, reason: REASON },
    );
    expect(asStaff.statusCode, asStaff.body).toBe(404);

    // The item of a question cannot be made another organization's.
    for (const item_id of [theirItem.id, unknown]) {
      const res = await patchQuestion(org, mine.id, { item_id });
      expect(res.statusCode, res.body).toBe(404);
    }
    expect((await questionRow(mine.id)).item_id).toBe(item.id);
    // The list of one organization never shows another's.
    expect((await listQuestions(org)).data.map((q) => q.id)).toEqual([mine.id]);
    const theirList = await call("GET", staffUrl(other, QUESTIONS), staff("observer"));
    expect((theirList.json() as QuestionPageBody).data.map((q) => q.id)).toEqual([theirs.id]);
    expect((await listQuestions(org, `?item_id=${theirItem.id}`)).data).toEqual([]);
  });
});

// ----- The list -----

describe("the list of test questions", () => {
  it("the newest first, by page, with its filters", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const held = questionOf(
      await addQuestion(org, { text: `Hours? ${CONTENT}`, expectation: "item", item_id: item.id }),
    );
    const off = questionOf(
      await addQuestion(org, { text: `Gift cards? ${CONTENT}`, expectation: "handoff" }),
    );
    const text = questionOf(
      await addQuestion(org, {
        text: `Parking nearby? ${CONTENT}`,
        expectation: "text",
        expected_text: EXPECTED,
      }),
    );
    // The times of creation, a minute apart: the last one added is the newest.
    for (const [n, question] of [held, off, text].entries()) {
      await pool.query(
        `UPDATE faq_evaluation_questions SET created_at = now() - make_interval(mins => $2)
          WHERE id = $1`,
        [question.id, 10 - n],
      );
    }
    questionOf(await patchQuestion(org, off.id, { active: false }), 200);
    await setLastResult(held.id, true);
    await setLastResult(text.id, false);
    await pool.query(`UPDATE faq_evaluation_questions SET origin = 'generated' WHERE id = $1`, [
      off.id,
    ]);

    const ids = async (query: string) => (await listQuestions(org, query)).data.map((q) => q.id);
    expect(await ids("")).toEqual([text.id, off.id, held.id]);
    expect(await ids("?active=true")).toEqual([text.id, held.id]);
    expect(await ids("?active=false")).toEqual([off.id]);
    expect(await ids("?origin=manual")).toEqual([text.id, held.id]);
    expect(await ids("?origin=generated")).toEqual([off.id]);
    expect(await ids("?origin=usage")).toEqual([]);
    expect(await ids(`?item_id=${item.id}`)).toEqual([held.id]);
    expect(await ids("?result=passed")).toEqual([held.id]);
    expect(await ids("?result=failed")).toEqual([text.id]);
    expect(await ids("?result=unmeasured")).toEqual([off.id]);
    expect(await ids("?q=PARKING")).toEqual([text.id]);
    expect(await ids("?q=%25")).toEqual([]);
    expect(await ids("?active=true&result=failed&q=nearby")).toEqual([text.id]);

    const second = await listQuestions(org, "?per_page=2&page=2");
    expect(second.pagination).toEqual({ page: 2, per_page: 2, total: 3, total_pages: 2 });
    expect(second.data.map((q) => q.id)).toEqual([held.id]);
    // As staff, the same list.
    const asStaff = await call(
      "GET",
      staffUrl(org, `${QUESTIONS}?active=false`),
      staff("observer"),
    );
    expect((asStaff.json() as QuestionPageBody).data.map((q) => q.id)).toEqual([off.id]);

    for (const query of ["?active=yes", "?origin=imported", "?result=pending", "?item_id=abc"]) {
      const res = await call("GET", orgUrl(org, `${QUESTIONS}${query}`), login(org));
      expect(res.statusCode, query).toBe(400);
    }
  });

  it("what a question expects today follows its item, with nothing rewritten on the question", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const sensitive = await publishItem(org, {
      question: `Do you treat this condition? ${CONTENT}`,
      answer: `Please talk to the team. ${CONTENT}`,
      sensitive: true,
    });
    const draft = itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), {
        question: `Do you open on holidays? ${CONTENT}`,
        answer: `Not yet decided. ${CONTENT}`,
      }),
      201,
    );
    const add = async (label: string, body: Record<string, unknown>) =>
      questionOf(await addQuestion(org, { text: `${label}? ${CONTENT}`, ...body }));
    const onItem = await add("Published", { expectation: "item", item_id: item.id });
    const onSensitive = await add("Sensitive", { expectation: "item", item_id: sensitive.id });
    const onDraft = await add("Draft", { expectation: "item", item_id: draft.id });
    const onText = await add("Text", {
      expectation: "text",
      expected_text: EXPECTED,
      item_id: draft.id,
    });

    const expects = async () =>
      new Map((await listQuestions(org)).data.map((q) => [q.id, q.expects_now]));
    let now = await expects();
    expect(now.get(onItem.id)).toBe("answer");
    // Marked sensitive: the AI must hand over.
    expect(now.get(onSensitive.id)).toBe("handoff");
    // Nothing published yet: the AI has nothing to answer from.
    expect(now.get(onDraft.id)).toBe("handoff");
    // Held against a text: an answer, whatever the item it is about.
    expect(now.get(onText.id)).toBe("answer");

    const before = await questionRow(onItem.id);
    // The item is archived: the question now expects a handoff.
    const archived = await transition(org, item, "archive");
    // The draft is published: its question now expects an answer.
    await transition(org, draft, "publish");
    now = await expects();
    expect(now.get(onItem.id)).toBe("handoff");
    expect(now.get(onDraft.id)).toBe("answer");
    // Nothing was written on the question for it.
    expect(await questionRow(onItem.id)).toEqual(before);

    // Brought back and published again: an answer once more.
    const back = await transition(org, archived, "unarchive");
    await transition(org, back, "publish");
    expect((await expects()).get(onItem.id)).toBe("answer");
  });

  it("the question of the item it shows is the item's as it is now", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const question = questionOf(
      await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }),
    );
    expect(question.item_question).toBe(ITEM_QUESTION);

    itemOf(
      await write("PATCH", orgUrl(org, `/items/${item.id}`), login(org), {
        base_revision: item.revision,
        question: `When do you open? ${CONTENT}`,
      }),
    );

    const [shown] = (await listQuestions(org)).data;
    expect(shown!.item_question).toBe(`When do you open? ${CONTENT}`);
    // What is published did not change: an answer is still expected.
    expect(shown!.expects_now).toBe("answer");
  });

  it("a question goes with its item", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    questionOf(await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }));
    const kept = questionOf(
      await addQuestion(org, { text: `${TEXT} kept`, expectation: "handoff" }),
    );

    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [item.id]);

    expect((await listQuestions(org)).data.map((q) => q.id)).toEqual([kept.id]);
  });
});

describe("the summary", () => {
  it("says how many questions are in use, and the least and the most of an evaluation", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "operator");
    await seedQuestions(org, 4);
    await seedQuestions(org, 2, { active: false, prefix: "Turned off" });
    await seedQuestions(other, 7);

    const expected = {
      ...NO_ROUNDS,
      active_questions: 4,
      min_questions: 50,
      max_questions: 200,
    };
    const summary = await call("GET", orgUrl(org, "/summary"), login(org));
    expect(summary.statusCode, summary.body).toBe(200);
    expect((summary.json() as { evaluation: unknown }).evaluation).toEqual(expected);
    const asStaff = await call("GET", staffUrl(org, "/summary"), staff("observer"));
    expect((asStaff.json() as { evaluation: unknown }).evaluation).toEqual(expected);

    configureSet(20, 80);
    const configured = await call("GET", orgUrl(org, "/summary"), login(org));
    expect((configured.json() as { evaluation: unknown }).evaluation).toEqual({
      ...NO_ROUNDS,
      active_questions: 4,
      min_questions: 20,
      max_questions: 80,
    });
  });
});

// ----- The audit trail of the set -----

describe("the audit trail of a question", () => {
  it("records the creation and the change by each author, with before and after", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "admin");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["faq"]);

    const byUser = questionOf(
      await addQuestion(org, { text: `By a user? ${CONTENT}`, expectation: "handoff" }),
    );
    const byKey = questionOf(
      await addQuestion(
        org,
        { text: `By a key? ${CONTENT}`, expectation: "handoff" },
        bearer(p.key),
      ),
    );
    const byPerson = questionOf(
      await addQuestion(
        org,
        { text: `By a person? ${CONTENT}`, expectation: "text", expected_text: EXPECTED },
        bearer(person.token),
      ),
    );
    const byStaff = questionOf(
      await call("POST", staffUrl(org, QUESTIONS), staff("support"), {
        text: `By staff? ${CONTENT}`,
        expectation: "handoff",
        reason: REASON,
      }),
    );

    const created = await auditOf(org, "faq.evaluation_question_created");
    const of = (id: string) => created.find((event) => event.entity_id === id)!;
    expect(created).toHaveLength(4);
    expect(created.every((event) => event.entity_type === "faq_evaluation_question")).toBe(true);
    expect(created.every((event) => event.before_json === null)).toBe(true);
    expect(of(byUser.id)).toMatchObject({
      action: "faq.evaluation_question_created",
      actor_type: "user",
      actor_id: userId,
      reason_text: null,
      after_json: {
        text: `By a user? ${CONTENT}`,
        expectation: "handoff",
        item_id: null,
        expected_text: null,
        active: true,
        origin: "manual",
      },
    });
    expect(of(byKey.id)).toMatchObject({
      action: "faq.evaluation_question_created",
      actor_type: "partner",
      actor_id: p.partnerId,
      after_json: { credential_prefix: p.prefix },
    });
    expect(of(byPerson.id)).toMatchObject({
      actor_type: "partner",
      actor_id: p.partnerId,
      after_json: { partner_person_id: person.personId, expected_text: EXPECTED },
    });
    expect(of(byStaff.id)).toMatchObject({
      action: "staff.faq.evaluation_question_created",
      actor_type: "user",
      actor_id: null,
      reason_text: REASON,
      after_json: { actor_staff_id: staffIds.support, origin: "manual" },
    });
    // Never a key: only its prefix.
    expect(JSON.stringify(created)).not.toContain(p.key);

    // A change: what changed, before and after; with the result that went with it.
    const runId = await setLastResult(byUser.id, true);
    questionOf(await patchQuestion(org, byUser.id, { active: false }), 200);
    questionOf(
      await call("PATCH", staffUrl(org, `${QUESTIONS}/${byUser.id}`), staff("admin"), {
        text: `By a user, changed? ${CONTENT}`,
        reason: REASON,
      }),
      200,
    );
    const updated = await auditOf(org, "faq.evaluation_question_updated");
    expect(updated).toHaveLength(2);
    expect(updated[0]).toMatchObject({
      entity_type: "faq_evaluation_question",
      entity_id: byUser.id,
      action: "faq.evaluation_question_updated",
      actor_type: "user",
      actor_id: userId,
      before_json: { active: true },
      after_json: { active: false },
    });
    expect(updated[0]!.before_json).not.toHaveProperty("last_result");
    expect(updated[1]).toMatchObject({
      action: "staff.faq.evaluation_question_updated",
      actor_type: "user",
      actor_id: null,
      reason_text: REASON,
      before_json: {
        text: `By a user? ${CONTENT}`,
        last_result: { passed: true, outcome: "answered", run_id: runId },
      },
      after_json: {
        text: `By a user, changed? ${CONTENT}`,
        last_result: null,
        actor_staff_id: staffIds.admin,
      },
    });
    // A refused write records nothing.
    await addQuestion(org, { text: `By a user, changed? ${CONTENT}`, expectation: "handoff" });
    expect(await auditOf(org, "faq.evaluation_question_created")).toHaveLength(4);
  });
});

// ----- A question from use -----

describe("an item that came from use, published for the first time", () => {
  it("its question enters the set by the system, in the publication's transaction", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const question = `Do you take walk-ins? ${CONTENT}`;
    const item = await seedUsageItem(org, question);

    const published = await transition(org, item, "publish");

    expect(published.status).toBe("published");
    const rows = await questionRows(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: org,
      text: question,
      text_key: question.toLowerCase(),
      expectation: "item",
      item_id: item.id,
      expected_text: null,
      origin: "usage",
      active: true,
      created_by_type: "system",
      created_by_id: null,
      last_passed: null,
    });
    // Recorded by the system, next to the publication by the person.
    const [event] = await auditOf(org, "faq.evaluation_question_created");
    expect(event).toMatchObject({
      entity_type: "faq_evaluation_question",
      entity_id: rows[0]!.id,
      action: "faq.evaluation_question_created",
      actor_type: "system",
      actor_id: null,
      reason_text: null,
      before_json: null,
      after_json: {
        text: question,
        expectation: "item",
        item_id: item.id,
        expected_text: null,
        active: true,
        origin: "usage",
      },
    });
    expect(await auditOf(org, "faq.item_published")).toHaveLength(1);
    // The list shows it, expecting an answer from the item just published.
    expect((await listQuestions(org, "?origin=usage")).data).toEqual([
      expect.objectContaining({
        id: rows[0]!.id,
        item_question: question,
        expects_now: "answer",
        origin: "usage",
      }),
    ]);
  });

  it("the second publication adds nothing: a change published, or the item brought back", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);
    const published = await transition(org, item, "publish");
    expect(await questionRows(org)).toHaveLength(1);

    // A change to the question, published: the question of the set stays as it entered.
    const edited = itemOf(
      await write("PATCH", orgUrl(org, `/items/${item.id}`), login(org), {
        base_revision: published.revision,
        question: `Can I come without booking? ${CONTENT}`,
      }),
    );
    const again = await transition(org, edited, "publish");
    expect(await questionRows(org)).toHaveLength(1);

    // Archived, brought back and published once more.
    const archived = await transition(org, again, "archive");
    const back = await transition(org, archived, "unarchive");
    await transition(org, back, "publish");

    const rows = await questionRows(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toBe(`Do you take walk-ins? ${CONTENT}`);
    expect(await auditOf(org, "faq.evaluation_question_created")).toHaveLength(1);
  });

  it("is skipped silently when the text is already a test question; the item is published all the same", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const existing = questionOf(
      await addQuestion(org, { text: "do you take   WALK-INS?", expectation: "handoff" }),
    );
    const item = await seedUsageItem(org, "Do you take walk-ins?");

    const published = await transition(org, item, "publish");

    expect(published.status).toBe("published");
    const rows = await questionRows(org);
    expect(rows.map((row) => row.id)).toEqual([existing.id]);
    expect(rows[0]).toMatchObject({ origin: "manual", expectation: "handoff", item_id: null });
    expect(await auditOf(org, "faq.evaluation_question_created")).toHaveLength(1);
  });

  it("is skipped silently at the ceiling of questions in use", async () => {
    configureSet(1, 2);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedQuestions(org, 2);
    const item = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);

    const published = await transition(org, item, "publish");

    expect(published.status).toBe("published");
    expect(await questionRows(org)).toHaveLength(2);
    expect(await auditOf(org, "faq.evaluation_question_created")).toHaveLength(0);
  });

  it("an item of another source adds nothing; neither does any other transition of one from use", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const candidate = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);
    const returned = await transition(org, candidate, "return-to-draft");
    const submitted = await transition(org, returned, "submit");
    await transition(org, submitted, "archive");

    expect(await questionRows(org)).toHaveLength(0);
  });

  it("published by the staff, and in a bulk action, its question enters the same way", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const byStaff = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);
    const inBulk = await seedUsageItem(org, `Is there parking? ${CONTENT}`);

    const res = await call("POST", staffUrl(org, `/items/${byStaff.id}/publish`), staff("admin"), {
      base_revision: byStaff.revision,
      reason: REASON,
    });
    expect(res.statusCode, res.body).toBe(200);
    // The first publication put a test question in use: the second one, of a
    // change no review round evaluated, is confirmed.
    const bulk = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items: [{ item_id: inBulk.id, base_revision: inBulk.revision }],
      confirm_evaluation: true,
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect((bulk.json() as { results: Array<{ ok: boolean }> }).results.map((r) => r.ok)).toEqual([
      true,
    ]);

    const rows = await questionRows(org);
    expect(rows.map((row) => row.item_id).sort()).toEqual([byStaff.id, inBulk.id].sort());
    expect(rows.every((row) => row.origin === "usage" && row.created_by_type === "system")).toBe(
      true,
    );
    // The question is the system's, whoever published the item.
    const events = await auditOf(org, "faq.evaluation_question_created");
    expect(events.map((event) => [event.action, event.actor_type])).toEqual([
      ["faq.evaluation_question_created", "system"],
      ["faq.evaluation_question_created", "system"],
    ]);
  });

  it("two items from use published at once at the last place: one question enters", async () => {
    configureSet(1, 1);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const first = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);
    const second = await seedUsageItem(org, `Is there parking? ${CONTENT}`);

    const results = await Promise.all([
      transition(org, first, "publish"),
      transition(org, second, "publish"),
    ]);

    expect(results.map((item) => item.status)).toEqual(["published", "published"]);
    expect(await questionRows(org)).toHaveLength(1);
  });
});

// ----- The generator -----

describe("asking for a generation", () => {
  it("answers 202 with the request, writes a queued row and puts its job on the batch queue", async () => {
    const org = await seedOrganization("en-GB");
    const userId = await seedLogin(org, "admin");
    const item = await publishItem(org);
    const sensitive = await publishItem(org, {
      question: `Do you treat this condition? ${CONTENT}`,
      answer: `Please talk to the team. ${CONTENT}`,
      sensitive: true,
    });
    questionOf(await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }));
    questionOf(
      await addQuestion(org, { text: `Do you sell cars? ${CONTENT}`, expectation: "handoff" }),
    );

    const res = await generate(org);

    const body = requestOf(res);
    expect(body).toMatchObject({
      kind: "generate_questions",
      state: "queued",
      // About no item and no version.
      item_id: null,
      version_id: null,
      result: null,
      error_code: null,
      usage: null,
      finished_at: null,
    });
    // Fifteen minutes to answer, by default.
    expect(Date.parse(body.deadline_at) - Date.parse(body.created_at)).toBe(900_000);
    const [row] = await requestRows(org);
    expect(row).toMatchObject({
      id: body.id,
      organization_id: org,
      kind: "generate_questions",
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

    const request = await takeGeneration();
    expect(request.jobId).toBe(body.id);
    expect(request.data).toMatchObject({
      request_id: body.id,
      organization_id: org,
      kind: "ai.generate_questions",
    });
    // A long request: tried once, and kept one hour whether it was done or failed.
    expect(request.opts).toMatchObject({
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    // Not on the queue of the short requests.
    const short = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
    expect(short.filter((job) => job.name.startsWith("ai."))).toEqual([]);

    // Two items, a least of 50: eight questions each at most. The one with a
    // question in use wants seven, and goes after the one with none.
    const { payload } = request;
    expect(payload.locale).toBe("en-GB");
    expect(payload.items).toEqual([
      {
        item_id: sensitive.id,
        question: `Do you treat this condition? ${CONTENT}`,
        answer: `Please talk to the team. ${CONTENT}`,
        sensitive: true,
        want: 8,
        existing: [],
      },
      {
        item_id: item.id,
        question: ITEM_QUESTION,
        answer: ITEM_ANSWER,
        sensitive: false,
        want: 7,
        existing: [TEXT],
      },
    ]);
    // One off base in use of the ten; and what is missing for the least, up to thirty.
    expect(payload.off_base).toEqual({ want: 30, existing: [`Do you sell cars? ${CONTENT}`] });

    // Recorded once, by who asked: the request and the counts, never a text.
    const events = await auditOf(org, "faq.evaluation_generation_requested");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entity_type: "faq_evaluation",
      entity_id: org,
      action: "faq.evaluation_generation_requested",
      actor_type: "user",
      actor_id: userId,
      reason_text: null,
      before_json: null,
      after_json: {
        request_id: body.id,
        items: 2,
        item_questions: 15,
        off_base_questions: 30,
        questions: 45,
      },
    });
    expect(JSON.stringify(events)).not.toContain(CONTENT);
    // Whoever asked reads the request while it waits.
    expect(await readRequest(org, body.id)).toEqual(body);
  });

  it("writes about a change in review that has an answer, and ignores a draft and what is archived", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const reviewed = await publishItem(org);
    const edited = itemOf(
      await write("PATCH", orgUrl(org, `/items/${reviewed.id}`), login(org), {
        base_revision: reviewed.revision,
        answer: `We open at eight now. ${CONTENT}`,
      }),
    );
    await transition(org, edited, "submit");
    const drafted = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    itemOf(
      await write("PATCH", orgUrl(org, `/items/${drafted.id}`), login(org), {
        base_revision: drafted.revision,
        answer: `Only on weekdays. ${CONTENT}`,
      }),
    );
    const archived = await publishItem(org, {
      question: `Do you sell vouchers? ${CONTENT}`,
      answer: `Not any more. ${CONTENT}`,
    });
    await transition(org, archived, "archive");
    // Never published, and still a draft.
    itemOf(
      await write("POST", orgUrl(org, "/items"), login(org), {
        question: `Do you open on holidays? ${CONTENT}`,
        answer: `Not yet decided. ${CONTENT}`,
      }),
      201,
    );

    const { request } = await askGeneration(org);

    const byItem = new Map(request.payload.items.map((entry) => [entry.item_id, entry]));
    expect([...byItem.keys()].sort()).toEqual([reviewed.id, drafted.id].sort());
    // The change in review, with its answer; of the drafted one, what is published.
    expect(byItem.get(reviewed.id)!.answer).toBe(`We open at eight now. ${CONTENT}`);
    expect(byItem.get(drafted.id)!.answer).toBe(`Yes, in the city. ${CONTENT}`);
  });

  it("cuts a long answer to 1500 characters, and tells an item about a question that was turned off", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org, { question: ITEM_QUESTION, answer: "a".repeat(4000) });
    const off = questionOf(
      await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }),
    );
    questionOf(await patchQuestion(org, off.id, { active: false }), 200);

    const { request } = await askGeneration(org);

    expect(request.payload.items).toHaveLength(1);
    expect(request.payload.items[0]!.answer).toHaveLength(1500);
    // Turned off, it does not count for what the item wants, and is told all the same.
    expect(request.payload.items[0]).toMatchObject({ want: 8, existing: [TEXT] });
  });

  it("with nothing to ask for: 409 FAQ_INVALID_STATE, nothing_to_generate, and no row", async () => {
    configureSet(1, 4);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await seedQuestions(org, 4);

    const res = await generate(org);

    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { action: "generate_questions", reason: "nothing_to_generate" },
    });
    expect(await requestRows(org)).toHaveLength(0);
    expect(await takeGenerations()).toEqual([]);
    expect(await auditOf(org, "faq.evaluation_generation_requested")).toHaveLength(0);
    // One turned off makes room, and there is something to ask for again.
    const [first] = (await questionRows(org)).map((row) => row.id);
    questionOf(await patchQuestion(org, first!, { active: false }), 200);
    const { request } = await askGeneration(org);
    expect(request.payload.off_base.want + request.payload.items.length).toBeGreaterThan(0);
  });

  it("asks only for what fits the room: every want added up", async () => {
    configureSet(1, 6);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await seedQuestions(org, 3, { prefix: "Held against a text" });
    await pool.query(
      `UPDATE faq_evaluation_questions SET expectation = 'text', expected_text = 'Example.'
        WHERE organization_id = $1`,
      [org],
    );

    const { request } = await askGeneration(org);

    const wanted =
      request.payload.items.reduce((sum, entry) => sum + entry.want, 0) +
      request.payload.off_base.want;
    // Three in use of the six: room for three, all of it for off base, which is served first.
    expect(wanted).toBe(3);
    expect(request.payload.off_base.want).toBe(3);
  });

  it("with the requests turned off: 503 FAQ_AI_DISABLED on both sides, and nothing is written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    configure("FAQ_AI_ENABLED", "false");

    const refused = [await generate(org), await generateAsStaff(org)];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(503);
      expect(errorOf(res).code).toBe("FAQ_AI_DISABLED");
    }
    expect(await requestRows(org)).toHaveLength(0);
    expect(await takeGenerations()).toEqual([]);
    // The set itself does not depend on it.
    questionOf(await addQuestion(org));
  });

  it("takes no field: the server decides what to ask for", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    for (const body of [{ want: 10 }, { items: [] }, { reason: REASON }]) {
      const res = await write("POST", orgUrl(org, GENERATE), login(org), body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const asStaff = await call("POST", staffUrl(org, GENERATE), staff("admin"), {
      reason: REASON,
      want: 10,
    });
    expect(asStaff.statusCode, asStaff.body).toBe(400);
    expect(await requestRows(org)).toHaveLength(0);
  });
});

describe("one generation at a time per organization", () => {
  it("asked while another is queued: 409 FAQ_INVALID_STATE, generation_running; once it ended, another goes through", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await publishItemAsStaff(other);
    const { asked, request } = await askGeneration(org);

    const second = await generate(org);
    const asStaff = await generateAsStaff(org);
    for (const res of [second, asStaff]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { action: "generate_questions", reason: "generation_running" },
      });
    }
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeGenerations()).toEqual([]);
    expect(await auditOf(org, "faq.evaluation_generation_requested")).toHaveLength(1);
    // Another organization is not held back by it.
    requestOf(await generateAsStaff(other));
    await takeGenerations();

    expect(await sync.applyIndexResult(doneResult(request.data, []))).toBe("applied");
    expect((await readRequest(org, asked.id)).state).toBe("done");
    requestOf(await generate(org));
  });

  it("two asked at once: one is taken, the other refused", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);

    const responses = await Promise.all([generate(org), generate(org), generate(org)]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([202, 409, 409]);
    expect(await requestRows(org)).toHaveLength(1);
    expect(await takeGenerations()).toHaveLength(1);
  });
});

describe("the limit of the day", () => {
  it("answers 429 with Retry-After past it, writes no row, and lets the next day through", async () => {
    configure("FAQ_AI_GENERATE_PER_DAY", "2");
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await publishItemAsStaff(other);

    const first = await askGeneration(org);
    await sync.applyIndexResult(doneResult(first.request.data, []));
    const second = await askGeneration(org);
    await sync.applyIndexResult(failedResult(second.request.data, "llm_failed"));
    const refused = await generate(org);

    expect(refused.statusCode, refused.body).toBe(429);
    const error = errorOf(refused);
    expect(error).toMatchObject({
      code: "RATE_LIMITED",
      details: { scope: "faq-ai-generate-questions" },
    });
    const seconds = error.details!["retry_after_seconds"] as number;
    expect(Number.isInteger(seconds)).toBe(true);
    // A little less than the 24 hours since the first of the two.
    expect(seconds).toBeGreaterThan(86_000);
    expect(seconds).toBeLessThanOrEqual(86_400);
    expect(refused.headers["retry-after"]).toBe(String(seconds));
    // A refused request is not counted, and nothing of it is queued or recorded.
    expect(await requestRows(org)).toHaveLength(2);
    expect(await takeGenerations()).toEqual([]);
    expect(await auditOf(org, "faq.evaluation_generation_requested")).toHaveLength(2);

    // The staff is under the organization's limit too; another organization has its own count.
    const asStaff = await generateAsStaff(org);
    expect(asStaff.statusCode, asStaff.body).toBe(429);
    expect(asStaff.headers["retry-after"]).toBeDefined();
    requestOf(await generateAsStaff(other));
    // The limit of the suggestions is another one.
    const suggested = await write("POST", orgUrl(org, "/ai/suggest-answer"), login(org), {
      question: ITEM_QUESTION,
    });
    expect(suggested.statusCode, suggested.body).toBe(202);

    // A day later the two have left the window.
    await pool.query(
      `UPDATE faq_ai_requests SET created_at = created_at - interval '24 hours 1 second'
        WHERE organization_id = $1 AND kind = 'generate_questions'`,
      [org],
    );
    requestOf(await generate(org));
    expect((await requestRows(org)).filter((r) => r.kind === "generate_questions")).toHaveLength(3);
  });

  it("the limit is judged before the generation on its way: at the limit the answer is 429", async () => {
    configure("FAQ_AI_GENERATE_PER_DAY", "1");
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    requestOf(await generate(org));

    const refused = await generate(org);

    expect(refused.statusCode, refused.body).toBe(429);
    expect(errorOf(refused).code).toBe("RATE_LIMITED");
  });
});

describe("a batch queue that does not answer", () => {
  it("answers 502 naming the batch queue, leaves the row failed with not_queued, and holds nothing back", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    // Writes to Redis wait: the job cannot be put on the queue. The pause
    // ends by itself, in case the case does not get to lift it.
    await queueConnection.call("CLIENT", "PAUSE", "20000", "WRITE");
    let res: LightMyRequestResponse;
    const started = Date.now();
    try {
      // As staff: nothing on the way to the route writes to Redis.
      res = await generateAsStaff(org);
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
      kind: "generate_questions",
      state: "failed",
      error_code: "not_queued",
      result_json: null,
    });
    expect(row!.finished_at).not.toBeNull();
    expect(
      requestOf(
        await call("GET", staffUrl(org, `/ai/requests/${row!.id}`), staff("observer")),
        200,
      ),
    ).toMatchObject({ state: "failed", error_code: "not_queued", result: null });
    // It was asked for, and the trail says so; the request says what became of it.
    expect(await auditOf(org, "faq.evaluation_generation_requested")).toHaveLength(1);
    expect(logLines.join("\n")).not.toContain(CONTENT);

    // A failed one does not hold the organization back.
    sync.__resetIndexEnqueueForTests();
    await takeGenerations();
    requestOf(await generate(org));
  });
});

// ----- The harness's answer -----

describe("the result of a generation", () => {
  it("done: each question enters the set by the system, and the request shows the counts", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const { asked, request } = await askGeneration(org);
    const onItem = `Do you open early in the morning? ${CONTENT}`;
    const offBase = `Do you sell cars? ${CONTENT}`;

    expect(
      await sync.applyIndexResult(
        doneResult(
          request.data,
          [
            { text: `  ${onItem}  `, item_id: item.id },
            { text: offBase, item_id: null },
          ],
          3,
        ),
      ),
    ).toBe("applied");

    const rows = await questionRows(org);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: org,
        origin: "generated",
        active: true,
        created_by_type: "system",
        created_by_id: null,
        expected_text: null,
        last_passed: null,
      });
    }
    // With an item: held against its answer. Without: the AI must hand over.
    expect(rows.find((row) => row.item_id === item.id)).toMatchObject({
      text: onItem,
      text_key: onItem.toLowerCase(),
      expectation: "item",
    });
    expect(rows.find((row) => row.item_id === null)).toMatchObject({
      text: offBase,
      expectation: "handoff",
    });

    const read = await readRequest(org, asked.id);
    expect(read).toMatchObject({
      id: asked.id,
      kind: "generate_questions",
      state: "done",
      result: { written: 2, inserted: 2, skipped: 0, dropped: 3 },
      error_code: null,
      usage: USAGE,
    });
    expect(read.finished_at).not.toBeNull();
    // The row keeps the counts and nothing else of the result.
    const row = await requestRow(asked.id);
    expect(row.result_json).toEqual({ written: 2, inserted: 2, skipped: 0, dropped: 3 });
    expect(JSON.stringify(row)).not.toContain(CONTENT);

    // Recorded once by the system, with the counts: no event per question.
    const events = await auditOf(org, "faq.evaluation_questions_generated");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entity_type: "faq_evaluation",
      entity_id: org,
      action: "faq.evaluation_questions_generated",
      actor_type: "system",
      actor_id: null,
      reason_text: null,
      before_json: null,
      after_json: { request_id: asked.id, written: 2, inserted: 2, skipped: 0, dropped: 3 },
    });
    expect(JSON.stringify(events)).not.toContain(CONTENT);
    expect(await auditOf(org, "faq.evaluation_question_created")).toHaveLength(0);
    // The list shows them, each expecting what it should today.
    const shown = (await listQuestions(org, "?origin=generated")).data;
    expect(shown.map((q) => q.expects_now).sort()).toEqual(["answer", "handoff"]);
  });

  it("skips a text that already exists, in the set or twice in the result, and counts it", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const inUse = questionOf(
      await addQuestion(org, { text: "Do you sell cars?", expectation: "handoff" }),
    );
    const off = questionOf(
      await addQuestion(org, { text: "Do you open early?", expectation: "item", item_id: item.id }),
    );
    questionOf(await patchQuestion(org, off.id, { active: false }), 200);
    const { asked, request } = await askGeneration(org);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          { text: "do you sell   CARS?", item_id: null },
          // A question someone turned off is not written again, nor turned on.
          { text: "Do you open early?", item_id: item.id },
          { text: "Do you fix bikes?", item_id: null },
          { text: "DO YOU FIX BIKES?", item_id: null },
        ]),
      ),
    ).toBe("applied");

    expect((await readRequest(org, asked.id)).result).toEqual({
      written: 4,
      inserted: 1,
      skipped: 3,
      dropped: 0,
    });
    const rows = await questionRows(org);
    expect(rows.map((row) => row.text).sort()).toEqual([
      "Do you fix bikes?",
      "Do you open early?",
      "Do you sell cars?",
    ]);
    // What was there stays as it was.
    expect(await questionRow(inUse.id)).toMatchObject({ origin: "manual", active: true });
    expect(await questionRow(off.id)).toMatchObject({ origin: "manual", active: false });
  });

  it("stops at the ceiling of questions in use; what is left is skipped", async () => {
    configureSet(1, 5);
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    await seedQuestions(org, 2);
    await seedQuestions(org, 3, { active: false, prefix: "Turned off" });
    const { asked, request } = await askGeneration(org);
    // A person adds one while the generation is on its way: room for two is left.
    questionOf(await addQuestion(org));

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          { text: "First?", item_id: null },
          { text: "Second?", item_id: null },
          { text: "Third?", item_id: null },
          { text: "Fourth?", item_id: null },
        ]),
      ),
    ).toBe("applied");

    expect((await readRequest(org, asked.id)).result).toEqual({
      written: 4,
      inserted: 2,
      skipped: 2,
      dropped: 0,
    });
    const rows = await questionRows(org);
    expect(rows.filter((row) => row.active)).toHaveLength(5);
    // In the order of the result: the first two took the room.
    expect(
      rows
        .filter((row) => row.origin === "generated")
        .map((row) => row.text)
        .sort(),
    ).toEqual(["First?", "Second?"]);
  });

  it("skips a question for an item that left the organization meanwhile", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    const kept = await publishItem(org);
    const gone = await publishItem(org, {
      question: `Do you deliver? ${CONTENT}`,
      answer: `Yes, in the city. ${CONTENT}`,
    });
    const theirs = await publishItemAsStaff(other);
    const { asked, request } = await askGeneration(org);
    expect(request.payload.items.map((entry) => entry.item_id).sort()).toEqual(
      [kept.id, gone.id].sort(),
    );
    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [gone.id]);

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          { text: "Do you open early?", item_id: kept.id },
          { text: "Do you deliver far?", item_id: gone.id },
          // An item the request never named: another organization's.
          { text: "Do you open late?", item_id: theirs.id },
          { text: "Do you open at noon?", item_id: newId() },
        ]),
      ),
    ).toBe("applied");

    expect((await readRequest(org, asked.id)).result).toEqual({
      written: 4,
      inserted: 1,
      skipped: 3,
      dropped: 0,
    });
    expect((await questionRows(org)).map((row) => [row.text, row.item_id])).toEqual([
      ["Do you open early?", kept.id],
    ]);
    expect(await questionRows(other)).toHaveLength(0);
  });

  it("an item archived meanwhile is still the organization's: its question enters, and expects a handoff", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    const { request } = await askGeneration(org);
    await transition(org, item, "archive");

    await sync.applyIndexResult(
      doneResult(request.data, [{ text: "Do you open early?", item_id: item.id }]),
    );

    expect((await listQuestions(org)).data).toEqual([
      expect.objectContaining({
        text: "Do you open early?",
        expectation: "item",
        item_id: item.id,
        expects_now: "handoff",
      }),
    ]);
  });

  it("a result that brings no question closes the request as done, with its counts", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);

    expect(await sync.applyIndexResult(doneResult(request.data, [], 12))).toBe("applied");

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "done",
      result: { written: 0, inserted: 0, skipped: 0, dropped: 12 },
    });
    expect(await questionRows(org)).toHaveLength(0);
    expect(await auditOf(org, "faq.evaluation_questions_generated")).toHaveLength(1);
  });

  it("a key a later harness adds is ignored, in the result and in each question", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);

    expect(
      await sync.applyIndexResult({
        ...doneResult(request.data, []),
        result: {
          questions: [{ text: "Do you sell cars?", item_id: null, style: "informal" }],
          dropped: 0,
          notes: "extra",
        },
      }),
    ).toBe("applied");

    expect((await readRequest(org, asked.id)).result).toEqual({
      written: 1,
      inserted: 1,
      skipped: 0,
      dropped: 0,
    });
  });

  it("failed: the request shows the code, and nothing enters the set", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);

    expect(await sync.applyIndexResult(failedResult(request.data, "llm_invalid_output"))).toBe(
      "applied",
    );

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      result: null,
      error_code: "llm_invalid_output",
      usage: { ...USAGE, cost_usd_micros: null },
    });
    expect(await questionRows(org)).toHaveLength(0);
    expect(await auditOf(org, "faq.evaluation_questions_generated")).toHaveLength(0);
  });

  it("a done result out of the contract closes the request as failed, internal, and adds nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);

    // One question is fine; the other has no text.
    expect(
      await sync.applyIndexResult({
        ...doneResult(request.data, []),
        result: {
          questions: [{ text: "Do you sell cars?", item_id: null }, { item_id: null }],
          dropped: 0,
        },
      }),
    ).toBe("applied");

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result: null,
      usage: USAGE,
    });
    expect(await questionRows(org)).toHaveLength(0);
  });

  it("repeated, unknown, of another organization: concluded without effect, and nothing enters twice", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);
    const result = doneResult(request.data, [{ text: "Do you sell cars?", item_id: null }]);

    expect(await sync.applyIndexResult({ ...result, request_id: newId() })).toBe("unknown");
    expect(await sync.applyIndexResult({ ...result, organization_id: other })).toBe("unknown");
    expect((await readRequest(org, asked.id)).state).toBe("queued");
    expect(await questionRows(org)).toHaveLength(0);
    expect(await questionRows(other)).toHaveLength(0);

    expect(await sync.applyIndexResult(result)).toBe("applied");
    const after = await requestRow(asked.id);
    // The same result again, a different one, and a failure after the fact, change nothing.
    expect(await sync.applyIndexResult(result)).toBe("already_closed");
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [{ text: "Do you fix bikes?", item_id: null }]),
      ),
    ).toBe("already_closed");
    expect(await sync.applyIndexResult(failedResult(request.data, "internal"))).toBe(
      "already_closed",
    );
    expect(await requestRow(asked.id)).toEqual(after);
    expect((await questionRows(org)).map((row) => row.text)).toEqual(["Do you sell cars?"]);
    expect(await auditOf(org, "faq.evaluation_questions_generated")).toHaveLength(1);
  });
});

describe("the deadline of a generation", () => {
  it("the sweep closes it as failed, timeout; a result that comes late adds nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);
    const { asked, request } = await askGeneration(org);

    // Not due yet: ten minutes after the request.
    expect(await sync.runFaqSweep(new Date(Date.now() + 600_000))).toMatchObject({
      ai_timed_out: 0,
    });
    expect((await readRequest(org, asked.id)).state).toBe("queued");
    // A little more than its fifteen minutes.
    const now = new Date(Date.now() + 901_000);
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 1 });

    expect(await readRequest(org, asked.id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
      result: null,
      finished_at: now.toISOString(),
    });
    // Once is enough.
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 0 });

    // The result that arrives afterwards finds the request closed.
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [{ text: "Do you sell cars?", item_id: null }]),
      ),
    ).toBe("already_closed");
    expect(await questionRows(org)).toHaveLength(0);
    expect(await auditOf(org, "faq.evaluation_questions_generated")).toHaveLength(0);
    // And the organization may ask again.
    requestOf(await generate(org));
  });

  it("is the configured one, apart from the deadline of a short request", async () => {
    configure("FAQ_AI_GENERATE_TIMEOUT_SECONDS", "120");
    configure("FAQ_AI_REQUEST_TIMEOUT_SECONDS", "3600");
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await publishItem(org);

    const asked = requestOf(await generate(org));

    expect(Date.parse(asked.deadline_at) - Date.parse(asked.created_at)).toBe(120_000);
    expect(await sync.runFaqSweep(new Date(Date.now() + 121_000))).toMatchObject({
      ai_timed_out: 1,
    });
    expect((await readRequest(org, asked.id)).error_code).toBe("timeout");
  });
});

// ----- No text where it does not belong -----

describe("the texts of the questions", () => {
  it("are in the tables and in a question's audit event: never in a log line or on a request", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const item = await publishItem(org);
    logLines.length = 0;

    const question = questionOf(
      await addQuestion(org, { text: TEXT, expectation: "item", item_id: item.id }),
    );
    questionOf(await patchQuestion(org, question.id, { text: `${TEXT} changed` }), 200);
    // Refusals too.
    await addQuestion(org, { text: `${TEXT} changed`, expectation: "handoff" });
    await addQuestion(org, { text: `${TEXT} ${"q".repeat(500)}`, expectation: "handoff" });
    await patchQuestion(org, question.id, { expected_text: EXPECTED });
    const usage = await seedUsageItem(org, `Do you take walk-ins? ${CONTENT}`);
    await transition(org, usage, "publish");

    const { request } = await askGeneration(org);
    // The job is where the text of a generation goes.
    expect(JSON.stringify(request.data)).toContain(CONTENT);
    await generate(org);
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          { text: `Do you open early? ${CONTENT}`, item_id: item.id },
          { text: `${TEXT} changed`, item_id: null },
        ]),
      ),
    ).toBe("applied");
    // Results without effect, and one out of the contract.
    await sync.applyIndexResult(
      doneResult(request.data, [{ text: `Do you sell cars? ${CONTENT}`, item_id: null }]),
    );
    await sync.applyIndexResult(
      doneResult(request.data, [{ text: `Do you sell cars? ${CONTENT}`, item_id: null }], 0, {
        request_id: newId(),
      }),
    );
    const next = await askGeneration(org);
    await sync.applyIndexResult({
      ...doneResult(next.request.data, []),
      result: { questions: [{ text: `${"q".repeat(500)} ${CONTENT}`, item_id: null }], dropped: 0 },
    });
    requestOf(await generate(org));
    await sync.runFaqSweep(new Date(Date.now() + 901_000));

    // The questions are the organization's content: they are in its set.
    expect(JSON.stringify(await questionRows(org))).toContain(CONTENT);
    // No request row carries one, whatever became of the request: the three
    // generations, and the round the system started after the one that added
    // a question, which is still on its way.
    const rows = await requestRows(org);
    expect(
      rows
        .filter((row) => row.kind === "generate_questions")
        .map((row) => row.state)
        .sort(),
    ).toEqual(["done", "failed", "failed"]);
    expect(
      rows.filter((row) => row.kind !== "generate_questions").map((row) => [row.kind, row.state]),
    ).toEqual([["evaluation", "queued"]]);
    expect(JSON.stringify(rows)).not.toContain(CONTENT);
    // The audit events of the generations carry counts only.
    for (const action of [
      "faq.evaluation_generation_requested",
      "faq.evaluation_questions_generated",
    ]) {
      expect(JSON.stringify(await auditOf(org, action)), action).not.toContain(CONTENT);
    }
    // No log line carries a text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("walk-ins");
    expect(logged).not.toContain("open early");
  });
});
