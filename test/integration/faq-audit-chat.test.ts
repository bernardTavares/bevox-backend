/**
 * Integration test — the conversation with the auditor of the FAQ (harness
 * contract 1.6.0, `ai.audit_chat`), against a real Postgres and a real Redis:
 *
 *   POST …/faq/audit/messages   (organization and staff)  → 202 the message
 *   GET  …/faq/audit/messages   (organization and staff)  → 200 a page of messages
 *   the harness's result        → the answer, and the finding it proposes
 *   GET  …/faq/audit/findings   → the finding of origin `chat`
 *   POST …/faq/audit/findings/{finding_id}/apply → the fix of that finding
 *   the sweep                   → `timeout` at the deadline
 *
 * There is no harness here. The test stands in its place: it reads the
 * requests queue itself (`takeMessage`), and hands the results to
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
 * a second organization is done by the staff or by a partner key.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, audit event, user, partner
 * row and Redis key is removed and the environment restored.
 *
 * Logs: the app and the root logger write at trace level into memory, so a
 * case can check that no line carries a text. `CONTENT` stands for the
 * organization's content: it is in every question and answer of an item, in
 * every message and every answer of the auditor, and in every explanation
 * and fix a result brings. The job carries the message and the earlier
 * turns; the rows of the messages and of the findings keep the texts. None
 * of them may be in a log line, an error or the row of a request.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-audit-chat.test.ts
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

/** In every text of the organization and of a result: never in a log line, an error or a request row. */
const CONTENT = "CONTENT-audit-chat-3f8a";

const TEXT = `What do we have about cancelling? ${CONTENT}`;
const ANSWER = `Two items talk about cancelling, and they agree. ${CONTENT}`;
const EXPLANATION = `The two items give different opening hours. ${CONTENT}`;
const FIX_QUESTION = `What are your opening hours? ${CONTENT}`;
const FIX_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;

const REQUESTS_QUEUE = "bevox.knowledge.requests";
const BATCH_QUEUE = "bevox.knowledge.batch";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_AUDIT_CHAT_PER_DAY",
  "FAQ_AI_REQUEST_TIMEOUT_SECONDS",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
  "KNOWLEDGE_BATCH_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;
const MESSAGES = "/audit/messages";
const FINDINGS = "/audit/findings";

interface VersionBody {
  id: string;
  question: string;
  answer: string | null;
  audit_finding_id: string | null;
}
interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  published: VersionBody | null;
  pending: VersionBody | null;
}
interface FindingBody {
  id: string;
  origin: string;
  run_id: string | null;
  type: string;
  severity: string;
  state: string;
  explanation: string;
  items: Array<{ item_id: string; version_id: string; question: string; status: string }>;
  fix: {
    kind: string;
    item_id: string;
    archive_item_ids: string[];
    question: string;
    answer: string;
  } | null;
  created_at: string;
  state_changed_at: string | null;
  state_changed_by: { type: string; id: string | null } | null;
  applied_version_id: string | null;
}
interface FindingPageBody {
  data: FindingBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface MessageBody {
  id: string;
  role: string;
  text: string;
  created_at: string;
  request_id: string;
  state: string;
  error_code: string | null;
  deadline_at: string | null;
  author: { type: string; id: string | null } | null;
  items: Array<{ item_id: string; question: string; status: string }>;
  finding: FindingBody | null;
}
interface MessagePageBody {
  data: MessageBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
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
  unanswered_id: string | null;
  result_json: Record<string, unknown> | null;
  error_code: string | null;
  input_tokens: number | null;
  model: string | null;
  deadline_at: Date;
  created_at: Date;
  finished_at: Date | null;
}
/** A row of `faq_audit_messages`. */
interface MessageRow {
  id: string;
  organization_id: string;
  role: string;
  text: string;
  request_id: string;
  author_type: string | null;
  author_id: string | null;
  item_ids: string[];
  finding_id: string | null;
  created_at: Date;
}
/** A row of `faq_audit_findings`. */
interface FindingRow {
  id: string;
  organization_id: string;
  origin: string;
  run_id: string | null;
  message_id: string | null;
  type: string;
  severity: string;
  explanation: string;
  item_ids: string[];
  version_ids: string[];
  fix_kind: string | null;
  fix_item_id: string | null;
  fix_question: string | null;
  fix_answer: string | null;
  state: string;
  applied_version_id: string | null;
}
interface ChatPayload {
  locale: string;
  message: string;
  history: Array<{ role: string; text: string }>;
  item_ids: string[];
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
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;
/** The test's own handles on the two queues the backend produces: it reads what was put there. */
let requests: Queue;
let batch: Queue;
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
  requests = new Queue(REQUESTS_QUEUE, { connection: queueConnection });
  batch = new Queue(BATCH_QUEUE, { connection: queueConnection });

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
  await pool.query(`DELETE FROM faq_audit_messages`);
  await pool.query(`DELETE FROM faq_audit_findings`);
  await pool.query(`DELETE FROM faq_audit_runs`);
  // A publication counts the organization's content version there.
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
  await requests?.close();
  await batch?.close();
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

function messageOf(res: LightMyRequestResponse, status = 202): MessageBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as MessageBody;
}

let questionSeq = 0;

/** A question and an answer of their own, both with the content marker. */
function texts(over: Record<string, unknown> = {}): Record<string, unknown> {
  questionSeq += 1;
  return {
    question: `Example question number ${questionSeq}? ${CONTENT}`,
    answer: `Example answer number ${questionSeq}. ${CONTENT}`,
    ...over,
  };
}

/** A draft created by the login. */
async function createItem(
  organizationId: string,
  body: Record<string, unknown> = texts(),
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", orgUrl(organizationId, "/items"), login(organizationId), body),
    201,
  );
}

/** A transition of an item, as the login. */
async function transition(
  organizationId: string,
  item: Pick<FaqItemBody, "id" | "revision">,
  action: string,
): Promise<FaqItemBody> {
  return itemOf(
    await write(
      "POST",
      orgUrl(organizationId, `/items/${item.id}/${action}`),
      login(organizationId),
      { base_revision: item.revision },
    ),
  );
}

/** An item created and published by the login (an admin). */
async function publishItem(organizationId: string): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId), "publish");
}

/** An item that was never published, sent to review by the login. */
async function reviewItem(organizationId: string): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId), "submit");
}

/** A change saved on an item by the login: the pending version takes the fields. */
async function saveItem(
  organizationId: string,
  item: Pick<FaqItemBody, "id" | "revision">,
  fields: Record<string, unknown>,
): Promise<FaqItemBody> {
  return itemOf(
    await write("PATCH", orgUrl(organizationId, `/items/${item.id}`), login(organizationId), {
      base_revision: item.revision,
      ...fields,
    }),
  );
}

/** An item created and published by a staff admin: for an organization the login is not of. */
async function publishItemAsStaff(organizationId: string): Promise<FaqItemBody> {
  const created = itemOf(
    await call("POST", staffUrl(organizationId, "/items"), staff("admin"), {
      ...texts(),
      reason: REASON,
    }),
    201,
  );
  return itemOf(
    await call("POST", staffUrl(organizationId, `/items/${created.id}/publish`), staff("admin"), {
      base_revision: created.revision,
      reason: REASON,
    }),
  );
}

/** Sends a message as the login unless said otherwise. */
function sendMessage(
  organizationId: string,
  body: Record<string, unknown> = { text: TEXT },
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, MESSAGES), headers, body);
}

/** Sends a message as a staff member: no reason. */
function sendAsStaff(
  organizationId: string,
  body: Record<string, unknown> = { text: TEXT },
  role: StaffRole = "admin",
): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, MESSAGES), staff(role), body);
}

async function listMessages(
  organizationId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<MessagePageBody> {
  const res = await call("GET", orgUrl(organizationId, `${MESSAGES}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as MessagePageBody;
}

async function listFindings(organizationId: string, query = ""): Promise<FindingPageBody> {
  const res = await call(
    "GET",
    orgUrl(organizationId, `${FINDINGS}${query}`),
    login(organizationId),
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as FindingPageBody;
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

/** The organization's messages, in the order they were written. */
async function messageRows(organizationId: string): Promise<MessageRow[]> {
  const res = await pool.query<MessageRow>(
    `SELECT * FROM faq_audit_messages WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** The two rows of a turn: the message of the person, and the answer to it when there is one. */
async function turnRows(
  requestId: string,
): Promise<{ question: MessageRow; answer: MessageRow | null }> {
  const res = await pool.query<MessageRow>(
    `SELECT * FROM faq_audit_messages WHERE request_id = $1`,
    [requestId],
  );
  const question = res.rows.find((row) => row.role === "user");
  expect(question).toBeDefined();
  return { question: question!, answer: res.rows.find((row) => row.role === "assistant") ?? null };
}

/** The organization's findings, in the order they were written. */
async function findingRows(organizationId: string): Promise<FindingRow[]> {
  const res = await pool.query<FindingRow>(
    `SELECT * FROM faq_audit_findings WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** The actions of the organization's audit events about its auditor, in order. */
async function auditorActions(organizationId: string): Promise<string[]> {
  const res = await pool.query<{ action: string }>(
    `SELECT action FROM audit_events
      WHERE organization_id = $1
        AND entity_type IN ('faq_audit_run', 'faq_audit_finding', 'faq_audit_message')
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows.map((row) => row.action);
}

/**
 * The messages the harness would find on the requests queue, oldest first,
 * each job checked against the contract. Every job is taken off the queue,
 * the ones of the search copy included.
 */
async function takeMessages(): Promise<QueuedRequest[]> {
  const jobs = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedRequest[] = [];
  for (const job of jobs) {
    if (job.name === "ai.audit_chat") {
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

/** The one message on the requests queue. */
async function takeMessage(): Promise<QueuedRequest> {
  const taken = await takeMessages();
  expect(taken.map((r) => r.name)).toEqual(["ai.audit_chat"]);
  return taken[0]!;
}

const payloadOf = (request: QueuedRequest) => request.data.payload as unknown as ChatPayload;

const USAGE = {
  input_tokens: 5200,
  output_tokens: 640,
  cost_usd_micros: 2300,
  model: "example/audit-chat-model",
};

type Entry = Record<string, unknown>;

/** An item at its published version, as a finding names it. */
const published = (item: FaqItemBody) => ({ item_id: item.id, version_id: item.published!.id });

/** What the harness says of the finding an answer proposes between the items given. */
function proposed(items: Array<{ item_id: string; version_id: string }>, over: Entry = {}): Entry {
  return {
    type: "contradiction",
    severity: "high",
    items,
    explanation: EXPLANATION,
    fix: null,
    ...over,
  };
}

/**
 * The result the harness sends for a message it answered. `said` replaces
 * what the result says; `over` replaces keys of the envelope.
 */
function answeredResult(
  request: KnowledgeRequest,
  said: Entry = {},
  over: Entry = {},
): Record<string, unknown> {
  return {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
    status: "done",
    result: { answer: ANSWER, cited_item_ids: [], proposal: null, ...said },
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

/** Sends a message as the login and takes its job off the requests queue. */
async function sendAndTake(
  organizationId: string,
  body: Record<string, unknown> = { text: TEXT },
): Promise<{ message: MessageBody; request: QueuedRequest }> {
  const message = messageOf(await sendMessage(organizationId, body));
  const request = await takeMessage();
  expect(request.data.request_id).toBe(message.request_id);
  return { message, request };
}

/** Sends a message, applies a done result that says this, and returns the message sent. */
async function turnWith(
  organizationId: string,
  said: Entry = {},
  body: Record<string, unknown> = { text: TEXT },
): Promise<MessageBody> {
  const { message, request } = await sendAndTake(organizationId, body);
  expect(await sync.applyIndexResult(answeredResult(request.data, said))).toBe("applied");
  return message;
}

interface Catalog {
  org: string;
  userId: string;
  /** Two published items, and one that was never published and is in review. */
  a: FaqItemBody;
  b: FaqItemBody;
  c: FaqItemBody;
}

/** An organization of the login (an admin) with what the auditor can be asked about. */
async function seedCatalog(): Promise<Catalog> {
  const org = await seedOrganization();
  const userId = await seedLogin(org, "admin");
  const a = await publishItem(org);
  const b = await publishItem(org);
  const c = await reviewItem(org);
  // The publications put the items on the requests queue, for the search copy.
  await takeMessages();
  return { org, userId, a, b, c };
}

const MESSAGE_KEYS = [
  "id",
  "role",
  "text",
  "created_at",
  "request_id",
  "state",
  "error_code",
  "deadline_at",
  "author",
  "items",
  "finding",
];

const EMPTY_PAGE = { page: 1, per_page: 20, total: 0, total_pages: 1 };

// ----- Who may write and read -----

describe("who may write to the auditor and read the conversation", () => {
  it("a login with the role admin writes a message, and reads it in the conversation", async () => {
    const { org, userId, a } = await seedCatalog();

    const message = messageOf(await sendMessage(org, { text: `  ${TEXT}  `, item_ids: [a.id] }));

    expect(Object.keys(message).sort()).toEqual([...MESSAGE_KEYS].sort());
    expect(message).toMatchObject({
      role: "user",
      // Trimmed before it is kept.
      text: TEXT,
      state: "queued",
      error_code: null,
      author: { type: "user", id: userId },
      items: [{ item_id: a.id, question: a.published!.question, status: "published" }],
      finding: null,
    });
    // The request of the turn: of the kind `audit_chat`, by who wrote, about
    // no item, with the two minutes of a short request, by default.
    const request = await requestRow(message.request_id);
    expect(request).toMatchObject({
      kind: "audit_chat",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
    });
    expect(request.deadline_at.getTime() - request.created_at.getTime()).toBe(120_000);
    // The message shows the deadline of its request: until when to wait for the answer.
    expect(message.deadline_at).toBe(request.deadline_at.toISOString());
    const { question, answer } = await turnRows(message.request_id);
    expect(question).toMatchObject({
      id: message.id,
      organization_id: org,
      role: "user",
      text: TEXT,
      author_type: "user",
      author_id: userId,
      item_ids: [a.id],
      finding_id: null,
    });
    expect(answer).toBeNull();
    expect(message.created_at).toBe(question.created_at.toISOString());

    expect(await listMessages(org)).toEqual({
      data: [message],
      pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
    });
    // Writing to the auditor is recorded in no audit event.
    expect(await auditorActions(org)).toEqual([]);
  });

  it("a partner key and a partner's person with the role admin write, each recorded as who it is", async () => {
    const { org } = await seedCatalog();
    const p = await partnerOwning(org);
    const admin = await personOf(p, org, "admin", ["faq"]);

    const byKey = messageOf(await sendMessage(org, { text: TEXT }, bearer(p.key)));
    expect(byKey.author).toEqual({ type: "partner", id: p.partnerId });
    expect(await requestRow(byKey.request_id)).toMatchObject({
      kind: "audit_chat",
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });

    const byPerson = messageOf(await sendMessage(org, { text: TEXT }, bearer(admin.token)));
    expect(byPerson.author).toEqual({ type: "partner_person", id: admin.personId });
    expect((await turnRows(byPerson.request_id)).question).toMatchObject({
      author_type: "partner_person",
      author_id: admin.personId,
    });

    // Two messages on their way at once: each is its own request, and the
    // conversation is one, shared by whoever manages the auditor.
    expect((await takeMessages()).map((r) => r.jobId)).toEqual([
      byKey.request_id,
      byPerson.request_id,
    ]);
    for (const headers of [login(org), bearer(p.key), bearer(admin.token)]) {
      expect((await listMessages(org, "", headers)).data.map((m) => m.id)).toEqual([
        byPerson.id,
        byKey.id,
      ]);
    }
  });

  it("a staff member writes with no reason, and a reason is refused as any unknown field", async () => {
    const org = await seedOrganization();
    const a = await publishItemAsStaff(org);
    await takeMessages();

    const byAdmin = messageOf(await sendAsStaff(org, { text: TEXT, item_ids: [a.id] }));
    expect(byAdmin).toMatchObject({
      role: "user",
      state: "queued",
      author: { type: "staff", id: staffIds.admin },
      items: [{ item_id: a.id, status: "published" }],
    });
    expect(await requestRow(byAdmin.request_id)).toMatchObject({
      kind: "audit_chat",
      requested_by_type: "staff",
      requested_by_id: staffIds.admin,
    });
    const bySupport = messageOf(await sendAsStaff(org, { text: TEXT }, "support"));
    expect(bySupport.author).toEqual({ type: "staff", id: staffIds.support });
    expect(await takeMessages()).toHaveLength(2);

    for (const body of [
      { text: TEXT, reason: REASON },
      { reason: REASON },
      { text: TEXT, organization_id: org },
    ]) {
      const res = await sendAsStaff(org, body);
      expect(res.statusCode, JSON.stringify(Object.keys(body))).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      expect(res.body).not.toContain(CONTENT);
    }
    expect(await messageRows(org)).toHaveLength(2);
    expect(await takeMessages()).toEqual([]);

    // Admin and support read what they wrote, the newest first.
    for (const role of ["admin", "support"] as const) {
      const read = await call("GET", staffUrl(org, MESSAGES), staff(role));
      expect(read.statusCode, `${role}: ${read.body}`).toBe(200);
      expect((read.json() as MessagePageBody).data.map((m) => m.id)).toEqual([
        bySupport.id,
        byAdmin.id,
      ]);
    }
    // No audit event, by the staff or by anyone.
    expect(await auditorActions(org)).toEqual([]);
  });

  it("the operator is refused both routes, and so are a role below it and a person without the faq module", async () => {
    const { org } = await seedCatalog();
    const sent = await turnWith(org);
    const p = await partnerOwning(org);
    const operator = await personOf(p, org, "operator", ["faq"]);
    const outside = await personOf(p, org, "owner", ["agenda"]);

    // Whoever reads the FAQ and its findings does not read the conversation:
    // it holds what the people who manage the auditor wrote.
    await setLoginRole(org, "operator");
    for (const headers of [login(org), bearer(operator.token)]) {
      const refused = [
        await call("GET", orgUrl(org, MESSAGES), headers),
        await sendMessage(org, { text: TEXT }, headers),
      ];
      for (const res of refused) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res)).toMatchObject({
          code: "FORBIDDEN",
          details: { required_role: "admin" },
        });
        expect(res.body).not.toContain(CONTENT);
      }
      // The same people still read the findings.
      const findings = await call("GET", orgUrl(org, FINDINGS), headers);
      expect(findings.statusCode, findings.body).toBe(200);
    }

    await setLoginRole(org, "professional_viewer");
    for (const headers of [login(org), bearer(outside.token)]) {
      const refused = [
        await call("GET", orgUrl(org, MESSAGES), headers),
        await sendMessage(org, { text: TEXT }, headers),
      ];
      for (const res of refused) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }

    // Nothing was written, and nothing queued, by any of them.
    expect((await messageRows(org)).map((row) => row.request_id)).toEqual([
      sent.request_id,
      sent.request_id,
    ]);
    expect(await takeMessages()).toEqual([]);
  });

  it("the staff observer is refused both routes, where it reads the findings", async () => {
    const org = await seedOrganization();
    await publishItemAsStaff(org);
    messageOf(await sendAsStaff(org));
    await takeMessages();

    for (const refused of [
      await call("GET", staffUrl(org, MESSAGES), staff("observer")),
      await sendAsStaff(org, { text: TEXT }, "observer"),
    ]) {
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorOf(refused).code).toBe("FORBIDDEN");
      expect(refused.body).not.toContain(CONTENT);
    }
    // What the observer reads of the auditor is its reports and its findings.
    const findings = await call("GET", staffUrl(org, FINDINGS), staff("observer"));
    expect(findings.statusCode, findings.body).toBe(200);
    expect(await messageRows(org)).toHaveLength(1);
    expect(await takeMessages()).toEqual([]);
  });

  it("another organization sees nothing of it, and cannot name its items", async () => {
    const { org, a } = await seedCatalog();
    await turnWith(org, { cited_item_ids: [a.id] }, { text: TEXT, item_ids: [a.id] });
    const other = await seedOrganization();
    const p = await partnerOwning(other);
    const key = bearer(p.key);

    // In its own organization: an empty conversation, for its key and for the staff.
    expect(await listMessages(other, "", key)).toEqual({ data: [], pagination: EMPTY_PAGE });
    const asStaff = await call("GET", staffUrl(other, MESSAGES), staff("admin"));
    expect(asStaff.statusCode, asStaff.body).toBe(200);
    expect(asStaff.json()).toEqual({ data: [], pagination: EMPTY_PAGE });

    // An item of the other tenant, named under its own organization: the same
    // 404 as for an item that does not exist, and nothing is written.
    for (const itemId of [a.id, newId()]) {
      const res = await sendMessage(other, { text: TEXT, item_ids: [itemId] }, key);
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "FAQ item", id: itemId },
      });
    }
    expect(await messageRows(other)).toEqual([]);
    expect(await requestRows(other)).toEqual([]);

    // And the other tenant's organization itself is not reached with this key.
    for (const res of [
      await call("GET", orgUrl(org, MESSAGES), key),
      await sendMessage(org, { text: TEXT }, key),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
      expect(res.body).not.toContain(CONTENT);
    }
    expect(await messageRows(org)).toHaveLength(2);
    expect(await takeMessages()).toEqual([]);

    // Its own conversation is its own: a message there is not seen here.
    const theirs = messageOf(await sendMessage(other, { text: TEXT }, key));
    expect((await listMessages(other, "", key)).data.map((m) => m.id)).toEqual([theirs.id]);
    expect((await listMessages(org)).data.map((m) => m.id)).not.toContain(theirs.id);
  });

  it("writing needs its Idempotency-Key, and a repeated key answers the same message", async () => {
    const { org } = await seedCatalog();

    const withoutKey = await call("POST", orgUrl(org, MESSAGES), login(org), { text: TEXT });
    expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    expect(await messageRows(org)).toHaveLength(0);

    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const first = messageOf(await call("POST", orgUrl(org, MESSAGES), headers, { text: TEXT }));
    const again = messageOf(await call("POST", orgUrl(org, MESSAGES), headers, { text: TEXT }));
    expect(again).toEqual(first);
    expect(await messageRows(org)).toHaveLength(1);
    expect(await takeMessages()).toHaveLength(1);
  });
});

// ----- What the job carries -----

describe("the job of a message", () => {
  it("goes on the requests queue with the message, the language, the items that are published now and the turns that have an answer", async () => {
    const { org, a, b, c } = await seedCatalog();
    const draft = await createItem(org);
    // A published item with a change in review is still published.
    const changed = await transition(
      org,
      await saveItem(org, b, { answer: `Another answer. ${CONTENT}` }),
      "submit",
    );
    await takeMessages();

    // An answered turn, a failed one, and one still on its way.
    const first = await sendAndTake(org, { text: `First message? ${CONTENT}` });
    expect(payloadOf(first.request)).toEqual({
      locale: "pt-BR",
      message: `First message? ${CONTENT}`,
      history: [],
      item_ids: [],
    });
    expect(
      await sync.applyIndexResult(
        answeredResult(first.request.data, { answer: `First answer. ${CONTENT}` }),
      ),
    ).toBe("applied");
    const second = await sendAndTake(org, { text: `Second message? ${CONTENT}` });
    expect(await sync.applyIndexResult(failedResult(second.request.data, "llm_failed"))).toBe(
      "applied",
    );
    await sendAndTake(org, { text: `Third message? ${CONTENT}` });

    // The items named: a draft, a published one, one in review, and the one with a change.
    const named = [draft.id, a.id, c.id, changed.id];
    const message = messageOf(
      await sendMessage(org, { text: `Fourth message? ${CONTENT}`, item_ids: named }),
    );

    const request = await takeMessage();
    expect(request.name).toBe("ai.audit_chat");
    expect(request.jobId).toBe(message.request_id);
    expect(request.data).toEqual({
      request_id: message.request_id,
      organization_id: org,
      kind: "ai.audit_chat",
      payload: {
        locale: "pt-BR",
        message: `Fourth message? ${CONTENT}`,
        // Only the turn that has an answer: neither the failed one nor the one on its way.
        history: [
          { role: "user", text: `First message? ${CONTENT}` },
          { role: "assistant", text: `First answer. ${CONTENT}` },
        ],
        // The ones the search copy holds: not the draft, not the one in review.
        item_ids: [a.id, changed.id],
      },
    });
    // Tried twice, soon; the job carries the organization's text and is kept one hour.
    expect(request.opts).toMatchObject({
      attempts: 2,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    // Nothing of it travels on the batch queue.
    expect(await batch.getJobs(["waiting", "delayed", "prioritized"])).toEqual([]);

    // The row keeps every id the person named, in the order given.
    expect((await turnRows(message.request_id)).question.item_ids).toEqual(named);
    expect(message.items).toEqual([
      { item_id: draft.id, question: draft.pending!.question, status: "draft" },
      { item_id: a.id, question: a.published!.question, status: "published" },
      { item_id: c.id, question: c.pending!.question, status: "in_review" },
      { item_id: changed.id, question: b.published!.question, status: "published" },
    ]);
  });

  it("is written in the organization's language", async () => {
    const org = await seedOrganization("en-GB");
    messageOf(await sendAsStaff(org));
    expect(payloadOf(await takeMessage()).locale).toBe("en-GB");
  });

  it("is not read as a request: its id answers as one that does not exist", async () => {
    const { org } = await seedCatalog();
    const message = await turnWith(org);

    for (const res of [
      await call("GET", orgUrl(org, `/ai/requests/${message.request_id}`), login(org)),
      await call("GET", staffUrl(org, `/ai/requests/${message.request_id}`), staff("admin")),
      await call("GET", orgUrl(org, `/ai/requests/${newId()}`), login(org)),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "FAQ AI request" },
      });
    }
  });
});

// ----- The refusals -----

describe("the refusals of a message", () => {
  it("with the requests turned off: 503 FAQ_AI_DISABLED on both sides, and nothing is written", async () => {
    const { org } = await seedCatalog();
    configure("FAQ_AI_ENABLED", "false");

    for (const res of [await sendMessage(org), await sendAsStaff(org)]) {
      expect(res.statusCode, res.body).toBe(503);
      expect(errorOf(res).code).toBe("FAQ_AI_DISABLED");
    }
    expect(await requestRows(org)).toHaveLength(0);
    expect(await messageRows(org)).toHaveLength(0);
    expect(await takeMessages()).toEqual([]);
    // The conversation is still read.
    expect((await listMessages(org)).data).toEqual([]);
  });

  it("past the limit of the day: 429 with Retry-After on both sides, no row, and the next day through", async () => {
    configure("FAQ_AI_AUDIT_CHAT_PER_DAY", "2");
    const { org } = await seedCatalog();
    const other = await seedOrganization();

    // Whatever becomes of them: one is answered, one stays on its way.
    await turnWith(org);
    messageOf(await sendMessage(org));
    const refused = await sendMessage(org);

    expect(refused.statusCode, refused.body).toBe(429);
    const error = errorOf(refused);
    expect(error).toMatchObject({
      code: "RATE_LIMITED",
      details: { scope: "faq-ai-audit-chat" },
    });
    const seconds = error.details!["retry_after_seconds"] as number;
    expect(Number.isInteger(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(86_400);
    expect(refused.headers["retry-after"]).toBe(String(seconds));
    expect(refused.body).not.toContain(CONTENT);
    // A refused message is not counted, and nothing of it is queued.
    expect(await requestRows(org)).toHaveLength(2);
    expect(await messageRows(org)).toHaveLength(3);
    expect(await takeMessages()).toHaveLength(1);

    // The staff is under the organization's limit too; another organization has its own count.
    const asStaff = await sendAsStaff(org);
    expect(asStaff.statusCode, asStaff.body).toBe(429);
    expect(asStaff.headers["retry-after"]).toBeDefined();
    messageOf(await sendAsStaff(other));

    // A day later the two have left the window.
    await pool.query(
      `UPDATE faq_ai_requests SET created_at = created_at - interval '86401 seconds'
        WHERE organization_id = $1 AND kind = 'audit_chat'`,
      [org],
    );
    messageOf(await sendMessage(org));
    expect(await requestRows(org)).toHaveLength(3);
  });

  it("a body that does not fit is 400 on both sides, and writes nothing", async () => {
    const { org, a } = await seedCatalog();
    const bodies: Array<Record<string, unknown>> = [
      {},
      { text: "   " },
      { text: `${CONTENT}${"t".repeat(1000)}` },
      { text: TEXT, item_ids: [a.id, a.id.toUpperCase()] },
      { text: TEXT, item_ids: Array.from({ length: 11 }, () => newId()) },
      { text: TEXT, item_ids: ["abc"] },
      { text: TEXT, history: [] },
    ];
    for (const body of bodies) {
      for (const res of [await sendMessage(org, body), await sendAsStaff(org, body)]) {
        expect(res.statusCode, JSON.stringify(Object.keys(body))).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
        // The refusal names the field, never what was written.
        expect(res.body).not.toContain(CONTENT);
      }
    }
    expect(await requestRows(org)).toHaveLength(0);
    expect(await messageRows(org)).toHaveLength(0);
    expect(await takeMessages()).toEqual([]);

    // A text at the limit is taken, and so are ten items.
    const longest = messageOf(await sendMessage(org, { text: "t".repeat(1000) }));
    expect(longest.text).toHaveLength(1000);
    const ten: string[] = [];
    for (let n = 0; n < 10; n += 1) ten.push((await createItem(org)).id);
    const named = messageOf(await sendMessage(org, { text: TEXT, item_ids: ten }));
    expect(named.items.map((item) => item.item_id)).toEqual(ten);
    expect(named.items.every((item) => item.status === "draft")).toBe(true);
    // Ten drafts: the row keeps them all, and the job carries none.
    const jobs = await takeMessages();
    expect(payloadOf(jobs[jobs.length - 1]!).item_ids).toEqual([]);
  });
});

// ----- The answer -----

describe("the answer to a message", () => {
  it("is written in the conversation, after its question, with the items it cites and their questions", async () => {
    const { org, userId, a, b, c } = await seedCatalog();
    const other = await seedOrganization();
    const foreign = await publishItemAsStaff(other);
    await takeMessages();
    const { message, request } = await sendAndTake(org, { text: TEXT, item_ids: [b.id] });

    // An id of another organization and one of nobody are dropped; nothing fails for them.
    expect(
      await sync.applyIndexResult(
        answeredResult(request.data, {
          cited_item_ids: [c.id, foreign.id, a.id, newId()],
        }),
      ),
    ).toBe("applied");

    const { question, answer } = await turnRows(message.request_id);
    expect(answer).toMatchObject({
      organization_id: org,
      role: "assistant",
      text: ANSWER,
      request_id: message.request_id,
      author_type: null,
      author_id: null,
      // The ones of the organization, in the order they came.
      item_ids: [c.id, a.id],
      finding_id: null,
    });
    expect(answer!.created_at.getTime()).toBeGreaterThanOrEqual(question.created_at.getTime());
    // The request keeps counts and codes, and what the model consumed: never a text.
    const row = await requestRow(message.request_id);
    expect(row).toMatchObject({
      state: "done",
      error_code: null,
      result_json: {
        cited_items: 2,
        cited_dropped: 2,
        proposal: false,
        proposal_kept: false,
        proposal_outcome: null,
      },
      input_tokens: USAGE.input_tokens,
      model: USAGE.model,
    });
    expect(JSON.stringify(row)).not.toContain(CONTENT);

    // The newest first: the answer, then the message of the person, now done.
    const page = await listMessages(org);
    expect(page.pagination).toEqual({ page: 1, per_page: 20, total: 2, total_pages: 1 });
    const [shownAnswer, shownQuestion] = page.data;
    expect(Object.keys(shownAnswer!).sort()).toEqual([...MESSAGE_KEYS].sort());
    expect(shownAnswer).toEqual({
      id: answer!.id,
      role: "assistant",
      text: ANSWER,
      created_at: answer!.created_at.toISOString(),
      request_id: message.request_id,
      state: "done",
      error_code: null,
      // An answer waits for nothing.
      deadline_at: null,
      author: null,
      items: [
        { item_id: c.id, question: c.pending!.question, status: "in_review" },
        { item_id: a.id, question: a.published!.question, status: "published" },
      ],
      finding: null,
    });
    expect(shownQuestion).toEqual({
      ...message,
      state: "done",
      author: { type: "user", id: userId },
      items: [{ item_id: b.id, question: b.published!.question, status: "published" }],
    });
    // By page: one message at a time, the answer on the first.
    const second = await listMessages(org, "?page=2&per_page=1");
    expect(second.data.map((m) => m.id)).toEqual([message.id]);
    expect(second.pagination).toEqual({ page: 2, per_page: 1, total: 2, total_pages: 2 });
    // The staff reads the same conversation.
    const asStaff = await call("GET", staffUrl(org, MESSAGES), staff("support"));
    expect(asStaff.statusCode, asStaff.body).toBe(200);
    expect(asStaff.json()).toEqual(page);
    // No audit event: the rows are the record.
    expect(await auditorActions(org)).toEqual([]);
  });

  it("a proposal becomes an open finding of origin chat, which the list of findings shows and the apply route applies", async () => {
    const { org, userId, a, b } = await seedCatalog();
    const fix = { kind: "rewrite", item_id: a.id, question: FIX_QUESTION, answer: FIX_ANSWER };

    const message = await turnWith(org, {
      cited_item_ids: [a.id, b.id],
      proposal: proposed([published(b), published(a)], { severity: "medium", fix }),
    });

    const { answer } = await turnRows(message.request_id);
    const rows = await findingRows(org);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      organization_id: org,
      origin: "chat",
      run_id: null,
      // The message that proposed it: the answer.
      message_id: answer!.id,
      type: "contradiction",
      severity: "medium",
      explanation: EXPLANATION,
      // In the order they came, each at the version that was read.
      item_ids: [b.id, a.id],
      version_ids: [b.published!.id, a.published!.id],
      fix_kind: "rewrite",
      fix_item_id: a.id,
      fix_question: FIX_QUESTION,
      fix_answer: FIX_ANSWER,
      state: "open",
      applied_version_id: null,
    });
    // And the answer points at it.
    expect(answer!.finding_id).toBe(row!.id);
    expect((await requestRow(message.request_id)).result_json).toEqual({
      cited_items: 2,
      cited_dropped: 0,
      proposal: true,
      proposal_kept: true,
      proposal_outcome: "written",
    });

    // The list of findings shows it, and by its origin.
    const listed = await listFindings(org, "?origin=chat");
    expect(listed.data.map((f) => f.id)).toEqual([row!.id]);
    expect((await listFindings(org, "?origin=report")).data).toEqual([]);
    const [finding] = listed.data;
    expect(finding).toMatchObject({
      origin: "chat",
      run_id: null,
      state: "open",
      explanation: EXPLANATION,
      items: [
        { item_id: b.id, version_id: b.published!.id, status: "published" },
        { item_id: a.id, version_id: a.published!.id, status: "published" },
      ],
      fix: { kind: "rewrite", item_id: a.id, archive_item_ids: [], question: FIX_QUESTION },
    });
    // The answer shows the same finding, as the list shows it.
    const [shownAnswer] = (await listMessages(org)).data;
    expect(shownAnswer!.finding).toEqual(finding);
    // Nothing was recorded in the audit trail for the proposal.
    expect(await auditorActions(org)).toEqual([]);

    // The person applies it through the route of the findings: a change in review of the item.
    const applied = await write("POST", orgUrl(org, `${FINDINGS}/${row!.id}/apply`), login(org));
    expect(applied.statusCode, applied.body).toBe(200);
    const done = applied.json() as { finding: FindingBody; item: FaqItemBody };
    expect(done.finding).toMatchObject({
      id: row!.id,
      origin: "chat",
      state: "applied",
      state_changed_by: { type: "user", id: userId },
      applied_version_id: done.item.pending!.id,
    });
    expect(done.item).toMatchObject({ id: a.id, status: "published" });
    expect(done.item.pending).toMatchObject({
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
      audit_finding_id: row!.id,
    });
    // The action writes the event it always writes; the conversation none.
    expect(await auditorActions(org)).toEqual(["faq.audit_finding_applied"]);
    // And the answer shows the finding with its state now.
    const [afterwards] = (await listMessages(org)).data;
    expect(afterwards!.finding).toMatchObject({
      id: row!.id,
      state: "applied",
      applied_version_id: done.item.pending!.id,
    });
  });

  it("a proposal equal to an open finding writes nothing, and the answer points at that one", async () => {
    const { org, a, b } = await seedCatalog();
    await turnWith(org, { proposal: proposed([published(a), published(b)]) });
    const [open] = await findingRows(org);

    // The same type about the same versions of the same items, in another
    // order and with other words.
    const message = await turnWith(org, {
      proposal: proposed([published(b), published(a)], {
        severity: "low",
        explanation: `Said another way. ${CONTENT}`,
      }),
    });

    expect((await findingRows(org)).map((row) => row.id)).toEqual([open!.id]);
    const { answer } = await turnRows(message.request_id);
    expect(answer!.finding_id).toBe(open!.id);
    expect((await requestRow(message.request_id)).result_json).toMatchObject({
      proposal: true,
      proposal_kept: true,
      proposal_outcome: "known",
    });
    // Both answers show the one finding, as it was first written.
    const answers = (await listMessages(org)).data.filter((m) => m.role === "assistant");
    expect(answers.map((m) => m.finding?.id)).toEqual([open!.id, open!.id]);
    expect(answers[0]!.finding).toMatchObject({ severity: "high", explanation: EXPLANATION });
  });

  it("an ignored finding of the same identity does not stop a proposal: the person asked for this one", async () => {
    const { org, a, b } = await seedCatalog();
    await turnWith(org, { proposal: proposed([published(a), published(b)]) });
    const [first] = await findingRows(org);
    const ignored = await write("POST", orgUrl(org, `${FINDINGS}/${first!.id}/ignore`), login(org));
    expect(ignored.statusCode, ignored.body).toBe(200);

    const message = await turnWith(org, { proposal: proposed([published(a), published(b)]) });

    const rows = await findingRows(org);
    expect(rows.map((row) => row.state)).toEqual(["ignored", "open"]);
    const { answer } = await turnRows(message.request_id);
    // The one written now, of this answer: not the one that was set aside.
    expect(rows[1]).toMatchObject({ origin: "chat", message_id: answer!.id });
    expect(answer!.finding_id).toBe(rows[1]!.id);
    expect((await requestRow(message.request_id)).result_json).toMatchObject({
      proposal_outcome: "written",
    });
  });

  it("a stale proposal, and one that names an item of another organization, are dropped, and the answer stays", async () => {
    const { org, a, b } = await seedCatalog();
    const other = await seedOrganization();
    const foreign = await publishItemAsStaff(other);
    await takeMessages();

    // While the first message was on its way, one of the items was archived.
    const first = await sendAndTake(org);
    await transition(org, b, "archive");
    await takeMessages();
    expect(
      await sync.applyIndexResult(
        answeredResult(first.request.data, {
          cited_item_ids: [a.id, b.id],
          proposal: proposed([published(a), published(b)]),
        }),
      ),
    ).toBe("applied");
    // The second answer proposes a finding about an item that is not the organization's.
    const second = await turnWith(org, {
      cited_item_ids: [a.id],
      proposal: proposed([published(a), published(foreign)]),
    });

    expect(await findingRows(org)).toEqual([]);
    expect(await findingRows(other)).toEqual([]);
    const outcomes: Array<[string, string, string[]]> = [
      [first.message.request_id, "stale", [a.id, b.id]],
      [second.request_id, "unknown_item", [a.id]],
    ];
    for (const [requestId, outcome, cited] of outcomes) {
      const { answer } = await turnRows(requestId);
      expect(answer, outcome).toMatchObject({
        role: "assistant",
        text: ANSWER,
        item_ids: cited,
        finding_id: null,
      });
      expect(await requestRow(requestId), outcome).toMatchObject({
        state: "done",
        error_code: null,
        result_json: { proposal: true, proposal_kept: false, proposal_outcome: outcome },
      });
    }
    // Both turns are done, each with its answer and no finding.
    const page = await listMessages(org);
    expect(page.data.map((m) => [m.role, m.state, m.finding])).toEqual([
      ["assistant", "done", null],
      ["user", "done", null],
      ["assistant", "done", null],
      ["user", "done", null],
    ]);
    // An archived item an answer cites is still shown, as it stands now.
    expect(page.data[2]!.items.map((item) => [item.item_id, item.status])).toEqual([
      [a.id, "published"],
      [b.id, "archived"],
    ]);
  });

  it("a result out of the contract closes the request as failed, internal, with no answer; a key a later harness adds is ignored", async () => {
    const { org, a, b } = await seedCatalog();
    const first = await sendAndTake(org);

    expect(await sync.applyIndexResult(answeredResult(first.request.data, { answer: "" }))).toBe(
      "applied",
    );
    expect(await requestRow(first.message.request_id)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result_json: null,
    });
    expect((await turnRows(first.message.request_id)).answer).toBeNull();

    const second = await sendAndTake(org);
    expect(
      await sync.applyIndexResult(
        answeredResult(second.request.data, {
          confidence: 0.4,
          proposal: proposed([published(a), published(b)], { note: "later" }),
        }),
      ),
    ).toBe("applied");
    expect((await requestRow(second.message.request_id)).state).toBe("done");
    expect(await findingRows(org)).toHaveLength(1);
  });

  it("a failed result leaves the message failed, with its code and no answer; a late and a repeated result change nothing", async () => {
    const { org, a, b } = await seedCatalog();
    const other = await seedOrganization();
    const { message, request } = await sendAndTake(org);
    const result = answeredResult(request.data, {
      cited_item_ids: [a.id],
      proposal: proposed([published(a), published(b)]),
    });

    // For nobody, and for another organization: nothing changes.
    expect(await sync.applyIndexResult({ ...result, request_id: newId() })).toBe("unknown");
    expect(await sync.applyIndexResult({ ...result, organization_id: other })).toBe("unknown");
    expect((await requestRow(message.request_id)).state).toBe("queued");

    expect(await sync.applyIndexResult(failedResult(request.data, "llm_invalid_output"))).toBe(
      "applied",
    );
    expect(await requestRow(message.request_id)).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
      result_json: null,
      input_tokens: USAGE.input_tokens,
    });
    // The answer that arrives late finds the request closed; so does a second failure.
    expect(await sync.applyIndexResult(result)).toBe("already_closed");
    expect(await sync.applyIndexResult(failedResult(request.data, "internal"))).toBe(
      "already_closed",
    );
    expect((await turnRows(message.request_id)).answer).toBeNull();
    expect(await findingRows(org)).toEqual([]);
    expect((await listMessages(org)).data).toEqual([
      { ...message, state: "failed", error_code: "llm_invalid_output" },
    ]);

    // The person sends it again, as a new message; its answer applied twice is written once.
    const again = await sendAndTake(org);
    const answered = answeredResult(again.request.data, {
      cited_item_ids: [a.id],
      proposal: proposed([published(a), published(b)]),
    });
    expect(await sync.applyIndexResult(answered)).toBe("applied");
    expect(await sync.applyIndexResult(answered)).toBe("already_closed");
    expect(
      await sync.applyIndexResult(answeredResult(again.request.data, { answer: "Another one." })),
    ).toBe("already_closed");
    expect(await messageRows(org)).toHaveLength(3);
    expect(await findingRows(org)).toHaveLength(1);
    expect((await turnRows(again.message.request_id)).answer).toMatchObject({ text: ANSWER });
  });

  it("the sweep closes a message at its deadline as failed, timeout; an answer that comes late changes nothing", async () => {
    const { org } = await seedCatalog();
    const { message, request } = await sendAndTake(org);

    // Not due yet: a hundred seconds after it was sent.
    expect(await sync.runFaqSweep(new Date(Date.now() + 100_000))).toMatchObject({
      ai_timed_out: 0,
    });
    expect((await listMessages(org)).data[0]!.state).toBe("queued");
    // A little more than its two minutes.
    const now = new Date(Date.now() + 121_000);
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 1 });

    expect(await requestRow(message.request_id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
      finished_at: now,
    });
    expect((await listMessages(org)).data).toEqual([
      { ...message, state: "failed", error_code: "timeout" },
    ]);
    // Once is enough.
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 0 });

    // The answer that arrives afterwards finds the request closed.
    expect(await sync.applyIndexResult(answeredResult(request.data))).toBe("already_closed");
    expect(await messageRows(org)).toHaveLength(1);
    // And the person may write again.
    messageOf(await sendMessage(org));
  });

  it("the deadline is the configured one of the short requests", async () => {
    configure("FAQ_AI_REQUEST_TIMEOUT_SECONDS", "600");
    const { org } = await seedCatalog();

    const message = messageOf(await sendMessage(org));

    const request = await requestRow(message.request_id);
    expect(request.deadline_at.getTime() - request.created_at.getTime()).toBe(600_000);
    expect(message.deadline_at).toBe(request.deadline_at.toISOString());
    expect(await sync.runFaqSweep(new Date(Date.now() + 590_000))).toMatchObject({
      ai_timed_out: 0,
    });
    expect(await sync.runFaqSweep(new Date(Date.now() + 601_000))).toMatchObject({
      ai_timed_out: 1,
    });
  });
});

// ----- No text where it does not belong -----

describe("the texts of a conversation", () => {
  it("go to the job and to the rows of the messages and of the findings: never to a log line, an error or a request row", async () => {
    const { org, a, b } = await seedCatalog();
    const other = await seedOrganization();
    const foreign = await publishItemAsStaff(other);
    await takeMessages();
    logLines.length = 0;

    // Sent, answered with a proposal, and the same result once more.
    const first = await sendAndTake(org, { text: TEXT, item_ids: [a.id] });
    expect(JSON.stringify(first.request.data)).toContain(TEXT);
    const result = answeredResult(first.request.data, {
      cited_item_ids: [a.id, foreign.id],
      proposal: proposed([published(a), published(b)], {
        fix: { kind: "rewrite", item_id: a.id, question: FIX_QUESTION, answer: FIX_ANSWER },
      }),
    });
    await sync.applyIndexResult(result);
    await sync.applyIndexResult(result);
    // The next job carries the turn: the texts travel there, and nowhere else.
    const second = await sendAndTake(org);
    expect(JSON.stringify(second.request.data)).toContain(ANSWER);
    // A proposal that is dropped, a result out of the contract, a failure and the deadline.
    await sync.applyIndexResult(
      answeredResult(second.request.data, {
        proposal: proposed([published(a), published(foreign)]),
      }),
    );
    const third = await sendAndTake(org);
    await sync.applyIndexResult(
      answeredResult(third.request.data, { answer: `${CONTENT}${"a".repeat(2000)}` }),
    );
    const fourth = await sendAndTake(org);
    await sync.applyIndexResult(failedResult(fourth.request.data, "llm_failed"));
    messageOf(await sendMessage(org));
    await sync.runFaqSweep(new Date(Date.now() + 121_000));
    // Refusals: a body that does not fit, an item of another organization, a role below admin.
    const tooLong = await sendMessage(org, { text: `${CONTENT}${"t".repeat(1000)}` });
    expect(tooLong.statusCode, tooLong.body).toBe(400);
    expect(tooLong.body).not.toContain(CONTENT);
    const missing = await sendMessage(org, { text: TEXT, item_ids: [foreign.id] });
    expect(missing.statusCode, missing.body).toBe(404);
    expect(missing.body).not.toContain(CONTENT);
    await setLoginRole(org, "operator");
    const refused = await sendMessage(org);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).not.toContain(CONTENT);
    await setLoginRole(org, "admin");
    // The reads, with their texts.
    const read = await listMessages(org);
    expect(JSON.stringify(read)).toContain(TEXT);
    expect(JSON.stringify(read)).toContain(ANSWER);
    expect(JSON.stringify(read)).toContain(FIX_ANSWER);

    // The texts are the organization's content: on the rows of the messages and of the finding.
    expect(JSON.stringify(await messageRows(org))).toContain(CONTENT);
    expect(JSON.stringify(await findingRows(org))).toContain(CONTENT);
    // No request row carries a text, whatever became of the message.
    const requestsOf = await requestRows(org);
    expect(requestsOf.map((row) => row.state).sort()).toEqual([
      "done",
      "done",
      "failed",
      "failed",
      "failed",
    ]);
    expect(requestsOf.every((row) => row.kind === "audit_chat")).toBe(true);
    expect(JSON.stringify(requestsOf)).not.toContain(CONTENT);
    // No log line carries a text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("about cancelling");
    expect(logged).not.toContain("different opening hours");
    // What is logged of a message is ids, states, counts and tokens.
    expect(logged).toContain(first.message.request_id);
    expect(logged).toContain("proposal_outcome");
  });
});
