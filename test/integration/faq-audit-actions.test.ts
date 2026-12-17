/**
 * Integration test — the two actions on the fix of a finding of the FAQ
 * auditor, and the publication of a merge, against a real Postgres and a
 * real Redis:
 *
 *   POST …/faq/audit/findings/{finding_id}/apply  (organization and staff)  → 200 the finding, the item
 *   POST …/faq/audit/findings/{finding_id}/merge  (organization and staff)  → 200 the finding, the item
 *   POST …/faq/items/{item_id}/publish            → the publication of a merge archives its items
 *   POST …/faq/items/bulk  (publish)              → the same, item by item
 *   POST …/faq/items/{item_id}/return-to-draft    → the merge stays on the version
 *   POST …/faq/items/{item_id}/discard-change     → the merge dies with the version
 *   GET  …/faq/items/{id}, …/versions             → `audit_finding_id`, `merge_archive`
 *
 * There is no harness here. The test stands in its place: it reads the batch
 * queue and the requests queue itself, and hands the result of a report to
 * `applyIndexResult` as the worker process would, which is how the findings
 * of a case are written.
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
 * organization's content: it is in every question and answer of an item, and
 * in every explanation and fix a result brings. A fix goes to the version it
 * creates and to the audit trail of the organization; never to a log line or
 * to an error.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-audit-actions.test.ts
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

/** In every text of the organization and of a result: never in a log line or an error. */
const CONTENT = "CONTENT-audit-action-3c8f";

const EXPLANATION = `The items say the same in different words. ${CONTENT}`;
const FIX_QUESTION = `What are your opening hours? ${CONTENT}`;
const FIX_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;
const PROMPT = `You are the assistant of an example clinic. ${CONTENT}`;

const BATCH_QUEUE = "bevox.knowledge.batch";
const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_AUDIT_PER_DAY",
  "FAQ_AI_EVALUATION_REVIEW_PER_DAY",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
  "KNOWLEDGE_BATCH_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";
type FixAction = "apply" | "merge";

const orgUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;
const RUNS = "/audit/runs";
const actionPath = (findingId: string, action: FixAction) =>
  `/audit/findings/${findingId}/${action}`;

/** What a version shows of its evaluation. */
interface EvaluationBody {
  state: string;
  skip: string | null;
  run_id: string | null;
}
interface VersionBody {
  id: string;
  number: number;
  state: string;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
  created_by: { type: string; id: string | null };
  submitted_at: string | null;
  evaluation: EvaluationBody | null;
  audit_finding_id: string | null;
  merge_archive: Array<{ item_id: string; question: string; status: string }>;
}
interface FaqItemBody {
  id: string;
  status: string;
  has_pending_change: boolean;
  pending_state: string | null;
  revision: number;
  open_findings: number;
  published: VersionBody | null;
  pending: VersionBody | null;
}
interface FindingBody {
  id: string;
  type: string;
  state: string;
  items: Array<{ item_id: string; version_id: string; question: string; status: string }>;
  fix: {
    kind: string;
    item_id: string;
    archive_item_ids: string[];
    question: string;
    answer: string;
  } | null;
  state_changed_at: string | null;
  state_changed_by: { type: string; id: string | null } | null;
  applied_version_id: string | null;
}
/** What the two actions answer. */
interface ActionBody {
  finding: FindingBody;
  item: FaqItemBody;
}
interface BulkBody {
  results: Array<{
    item_id: string;
    ok: boolean;
    error_code: string | null;
    revision: number | null;
  }>;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
/** A row of `faq_audit_findings`, as the driver of the test's own pool hands it. */
interface FindingRow {
  id: string;
  type: string;
  item_ids: string[];
  version_ids: string[];
  fix_kind: string | null;
  fix_item_id: string | null;
  fix_archive_item_ids: string[] | null;
  state: string;
  state_changed_at: Date | null;
  state_changed_by_type: string | null;
  state_changed_by_id: string | null;
  applied_version_id: string | null;
}
/** A row of `faq_item_versions`, as far as these cases read it. */
interface VersionRow {
  id: string;
  item_id: string;
  number: number;
  state: string;
  question: string;
  answer: string | null;
  created_by_type: string;
  created_by_id: string | null;
  submitted_at: Date | null;
  submitted_by_type: string | null;
  submitted_by_id: string | null;
  evaluation_run_id: string | null;
  evaluation_skip: string | null;
  audit_finding_id: string | null;
  merge_archive_item_ids: string[] | null;
}
/** A row of `faq_items`, as far as these cases read it. */
interface ItemRow {
  id: string;
  revision: number;
  archived_at: Date | null;
  archived_by_type: string | null;
  archived_by_id: string | null;
  index_state: string;
}
/** A row of `faq_evaluation_questions`, as far as these cases read it. */
interface QuestionRow {
  id: string;
  expectation: string;
  item_id: string | null;
  last_run_id: string | null;
  last_passed: boolean | null;
  last_outcome: string | null;
  last_evaluated_at: Date | null;
}
/** A row of `faq_ai_requests`, as far as these cases read it. */
interface RequestRow {
  id: string;
  kind: string;
  state: string;
  requested_by_type: string;
  requested_by_id: string | null;
  version_id: string | null;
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
/** The payload of a review round, as the job carries it. */
interface ReviewPayload {
  mode: string;
  questions: Array<{ question_id: string; item_id: string | null }>;
  changes?: Array<{ item_id: string; version_id: string; question: string; answer: string }>;
}
interface QueuedRequest {
  name: string;
  jobId: string | undefined;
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
  await pool.query(`DELETE FROM faq_audit_findings`);
  await pool.query(`DELETE FROM faq_audit_runs`);
  await pool.query(`DELETE FROM faq_evaluation_results`);
  await pool.query(`DELETE FROM faq_evaluation_runs`);
  await pool.query(`DELETE FROM faq_evaluation_questions`);
  await pool.query(`DELETE FROM faq_evaluation_state`);
  await pool.query(`DELETE FROM faq_ai_requests`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM audit_events`);
  // Opening a review round reads the organization's agent, and makes its row.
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

async function seedOrganization(): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo',
             'BRL','pt-BR','active')`,
    [id],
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

/** The organization's own text for its agent. Before any round: opening one makes the row. */
async function seedAgentText(organizationId: string): Promise<void> {
  await pool.query(`INSERT INTO agent_configs (organization_id, system_prompt) VALUES ($1,$2)`, [
    organizationId,
    PROMPT,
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

/** What an action answered: 200, with the finding and the item and nothing else. */
function actionOf(res: LightMyRequestResponse): ActionBody {
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as ActionBody;
  expect(Object.keys(body).sort()).toEqual(["finding", "item"]);
  return body;
}

/** A refusal of an action: 409 `FAQ_INVALID_STATE`, with no text of the organization; its details. */
function refusalOf(res: LightMyRequestResponse): Record<string, unknown> {
  expect(res.statusCode, res.body).toBe(409);
  const error = errorOf(res);
  expect(error.code).toBe("FAQ_INVALID_STATE");
  expect(res.body).not.toContain(CONTENT);
  return error.details ?? {};
}

let questionSeq = 0;

/** A question and an answer of their own, both with the content marker. */
function texts(over: Record<string, unknown> = {}): Record<string, unknown> {
  questionSeq += 1;
  return {
    question: `Example question number ${questionSeq}? ${CONTENT}`,
    answer: `Example answer number ${questionSeq}. ${CONTENT}`,
    category: `Category ${questionSeq} ${CONTENT}`,
    keywords: [`keyword ${questionSeq} ${CONTENT}`],
    ...over,
  };
}

type ItemRef = Pick<FaqItemBody, "id" | "revision">;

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

/** A transition of an item, as the login unless said otherwise; `extra` goes next to the revision. */
function move(
  organizationId: string,
  item: ItemRef,
  action: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, `/items/${item.id}/${action}`), headers, {
    base_revision: item.revision,
    ...extra,
  });
}

/** A transition that is expected to go through. */
async function transition(
  organizationId: string,
  item: ItemRef,
  action: string,
  extra: Record<string, unknown> = {},
): Promise<FaqItemBody> {
  return itemOf(await move(organizationId, item, action, extra));
}

/** An item created and published by the login (an admin). */
async function publishItem(
  organizationId: string,
  body: Record<string, unknown> = texts(),
): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId, body), "publish");
}

/** An item that was never published, sent to review by the login. */
async function reviewItem(organizationId: string): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId), "submit");
}

/** A change saved on an item by the login: the pending version takes the fields. */
async function saveItem(
  organizationId: string,
  item: ItemRef,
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

async function readVersions(organizationId: string, itemId: string): Promise<VersionBody[]> {
  const res = await call(
    "GET",
    orgUrl(organizationId, `/items/${itemId}/versions`),
    login(organizationId),
  );
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { versions: VersionBody[] }).versions;
}

/** Applies the rewrite of a finding, or takes its merge, as the login unless said otherwise. */
function act(
  organizationId: string,
  findingId: string,
  action: FixAction,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, actionPath(findingId, action)), headers);
}

/** The same as a staff member, with the reason. */
function actAsStaff(
  organizationId: string,
  findingId: string,
  action: FixAction,
  role: StaffRole = "admin",
): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, actionPath(findingId, action)), staff(role), {
    reason: REASON,
  });
}

async function findingRows(organizationId: string): Promise<FindingRow[]> {
  const res = await pool.query<FindingRow>(
    `SELECT * FROM faq_audit_findings WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function findingRow(findingId: string): Promise<FindingRow> {
  const res = await pool.query<FindingRow>(`SELECT * FROM faq_audit_findings WHERE id = $1`, [
    findingId,
  ]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/** The versions of an item, by number. */
async function versionRows(itemId: string): Promise<VersionRow[]> {
  const res = await pool.query<VersionRow>(
    `SELECT * FROM faq_item_versions WHERE item_id = $1 ORDER BY number`,
    [itemId],
  );
  return res.rows;
}

async function itemRow(itemId: string): Promise<ItemRow> {
  const res = await pool.query<ItemRow>(`SELECT * FROM faq_items WHERE id = $1`, [itemId]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function questionRow(questionId: string): Promise<QuestionRow> {
  const res = await pool.query<QuestionRow>(
    `SELECT * FROM faq_evaluation_questions WHERE id = $1`,
    [questionId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/** The requests of the organization that call a model, of one kind, oldest first. */
async function requestRows(organizationId: string, kind: string): Promise<RequestRow[]> {
  const res = await pool.query<RequestRow>(
    `SELECT * FROM faq_ai_requests WHERE organization_id = $1 AND kind = $2
      ORDER BY created_at, id`,
    [organizationId, kind],
  );
  return res.rows;
}

/** The questions a round still has a row for. */
async function roundQuestionIds(runId: string): Promise<string[]> {
  const res = await pool.query<{ question_id: string }>(
    `SELECT question_id FROM faq_evaluation_results WHERE run_id = $1 ORDER BY question_id`,
    [runId],
  );
  return res.rows.map((row) => row.question_id);
}

async function contentVersion(organizationId: string): Promise<number> {
  const res = await pool.query<{ content_version: number }>(
    `SELECT content_version FROM faq_evaluation_state WHERE organization_id = $1`,
    [organizationId],
  );
  return res.rows[0]?.content_version ?? 0;
}

/** The audit events of an action of the organization, by the organization or by the staff, oldest first. */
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
 * A test question written straight into the tables, by the system, in use:
 * held against the item's answer, or against a text of its own about the
 * item when one is given. `lastPassed` gives it a last result. Returns its id.
 */
async function seedQuestion(
  organizationId: string,
  v: { itemId: string; expectedText?: string; lastPassed?: boolean },
): Promise<string> {
  const id = newId();
  const text = `Seeded question ${id}? ${CONTENT}`;
  await pool.query(
    `INSERT INTO faq_evaluation_questions
       (id, organization_id, text, text_key, expectation, item_id, expected_text, origin, active,
        last_run_id, last_passed, last_outcome, last_evaluated_at, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'manual',true,$8,$9,$10,$11,'system')`,
    [
      id,
      organizationId,
      text,
      text.toLowerCase(),
      v.expectedText === undefined ? "item" : "text",
      v.itemId,
      v.expectedText ?? null,
      v.lastPassed === undefined ? null : newId(),
      v.lastPassed ?? null,
      v.lastPassed === undefined ? null : v.lastPassed ? "answered" : "handoff",
      v.lastPassed === undefined ? null : new Date(Date.now() - 86_400_000),
    ],
  );
  return id;
}

/** Everything on a queue, oldest first, each job checked against the contract and taken off it. */
async function take(queue: Queue): Promise<QueuedRequest[]> {
  const jobs = await queue.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
  const taken: QueuedRequest[] = [];
  for (const job of jobs) {
    taken.push({ name: job.name, jobId: job.id, data: checkRequest(job.data) });
    await job.remove();
  }
  return taken;
}

const takeBatch = () => take(batch);
const takeRequests = () => take(requests);

/** The item a request to the search copy is about. */
const requestItemId = (request: QueuedRequest) =>
  (request.data.payload as unknown as { item_id: string }).item_id;

type Entry = Record<string, unknown>;

/** An item at its published version, as a finding names it. */
const published = (item: FaqItemBody) => ({ item_id: item.id, version_id: item.published!.id });
/** An item at its pending version, as a finding names it. */
const pending = (item: FaqItemBody) => ({ item_id: item.id, version_id: item.pending!.id });

/** What the harness says of one finding between the items given. */
function found(items: Array<{ item_id: string; version_id: string }>, over: Entry = {}): Entry {
  return {
    type: "overlap",
    severity: "medium",
    items,
    explanation: EXPLANATION,
    fix: null,
    ...over,
  };
}

/** The rewrite of an item, as the harness proposes one. */
const rewriteOf = (item: FaqItemBody): Entry => ({
  kind: "rewrite",
  item_id: item.id,
  question: FIX_QUESTION,
  answer: FIX_ANSWER,
});

/** A merge, as the harness proposes one: the item that stays, and the items to archive. */
const mergeOf = (stays: FaqItemBody, archive: FaqItemBody[]): Entry => ({
  kind: "merge",
  keep_item_id: stays.id,
  archive_item_ids: archive.map((item) => item.id),
  question: FIX_QUESTION,
  answer: FIX_ANSWER,
});

/**
 * Writes findings the way a report does: the login asks for a report, the
 * test takes its job off the batch queue and hands the harness's result to
 * the backend. Returns the findings the organization has afterwards. The
 * batch queue must hold nothing else when it is called.
 */
async function plant(organizationId: string, findings: Entry[]): Promise<FindingRow[]> {
  const asked = await write("POST", orgUrl(organizationId, RUNS), login(organizationId));
  expect(asked.statusCode, asked.body).toBe(202);
  const jobs = await takeBatch();
  expect(jobs.map((job) => job.name)).toEqual(["ai.audit"]);
  const request = jobs[0]!.data;
  expect(
    await sync.applyIndexResult({
      request_id: request.request_id,
      organization_id: request.organization_id,
      kind: request.kind,
      status: "done",
      result: {
        audited: 3,
        skipped: 0,
        groups: 1,
        groups_left_out: 0,
        findings,
        findings_left_out: 0,
      },
      usage: {
        input_tokens: 21_000,
        output_tokens: 1800,
        cost_usd_micros: 9100,
        model: "example/audit-model",
      },
    }),
  ).toBe("applied");
  const rows = await findingRows(organizationId);
  expect(rows).toHaveLength(findings.length);
  return rows;
}

/** The finding whose fix is about this item: the one rewritten, or the one that stays. */
function findingFor(rows: FindingRow[], item: FaqItemBody): FindingRow {
  const row = rows.find((candidate) => candidate.fix_item_id === item.id);
  expect(row, item.id).toBeDefined();
  return row!;
}

const sorted = (ids: string[]) => [...ids].sort();

interface Trio {
  org: string;
  userId: string;
  /** Three published items. */
  a: FaqItemBody;
  b: FaqItemBody;
  c: FaqItemBody;
}

/** An organization of the login (an admin) with three published items and no test question. */
async function seedTrio(): Promise<Trio> {
  const org = await seedOrganization();
  const userId = await seedLogin(org, "admin");
  const a = await publishItem(org);
  const b = await publishItem(org);
  const c = await publishItem(org);
  return { org, userId, a, b, c };
}

/** The trio with one open finding that proposes to rewrite the first item. */
async function seedRewrite(): Promise<Trio & { finding: FindingRow }> {
  const trio = await seedTrio();
  const [finding] = await plant(trio.org, [
    found([published(trio.a), published(trio.b)], { fix: rewriteOf(trio.a) }),
  ]);
  return { ...trio, finding: finding! };
}

/** The trio with one open finding that proposes to merge the other two items into the first. */
async function seedMerge(): Promise<Trio & { finding: FindingRow }> {
  const trio = await seedTrio();
  const [finding] = await plant(trio.org, [
    found([published(trio.a), published(trio.b), published(trio.c)], {
      fix: mergeOf(trio.a, [trio.c, trio.b]),
    }),
  ]);
  return { ...trio, finding: finding! };
}

// ----- Who may -----

describe("who may apply a rewrite and take a merge", () => {
  /** Four pairs of published items, and one finding per pair, with the fix of the kind asked for. */
  async function seedFour(action: FixAction): Promise<{
    org: string;
    userId: string;
    pairs: Array<{ first: FaqItemBody; second: FaqItemBody; finding: FindingRow }>;
  }> {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "admin");
    const items: FaqItemBody[] = [];
    for (let n = 0; n < 8; n += 1) items.push(await publishItem(org));
    const couples = [0, 2, 4, 6].map((at) => ({ first: items[at]!, second: items[at + 1]! }));
    const rows = await plant(
      org,
      couples.map(({ first, second }) =>
        found([published(first), published(second)], {
          fix: action === "apply" ? rewriteOf(first) : mergeOf(first, [second]),
        }),
      ),
    );
    return {
      org,
      userId,
      pairs: couples.map((couple) => ({ ...couple, finding: findingFor(rows, couple.first) })),
    };
  }

  for (const action of ["apply", "merge"] as const) {
    it(`a login, a partner key, a partner's person with the role admin and a staff member ${action}; each is recorded as who it is`, async () => {
      const { org, userId, pairs } = await seedFour(action);
      const p = await partnerOwning(org);
      const person = await personOf(p, org, "admin", ["faq"]);
      const event = action === "apply" ? "faq.audit_finding_applied" : "faq.audit_finding_merged";

      const callers = [
        { send: (id: string) => act(org, id, action), by: { type: "user", id: userId } },
        {
          send: (id: string) => act(org, id, action, bearer(p.key)),
          by: { type: "partner", id: p.partnerId },
        },
        {
          send: (id: string) => act(org, id, action, bearer(person.token)),
          by: { type: "partner_person", id: person.personId },
        },
        {
          send: (id: string) => actAsStaff(org, id, action, "admin"),
          by: { type: "staff", id: staffIds.admin },
        },
      ];

      for (const [at, caller] of callers.entries()) {
        const { first, second, finding } = pairs[at]!;
        const { finding: shown, item } = actionOf(await caller.send(finding.id));

        // The change: a pending version of the item, already in review, by the caller.
        expect(item, caller.by.type).toMatchObject({
          id: first.id,
          status: "published",
          has_pending_change: true,
          pending_state: "in_review",
          revision: first.revision + 1,
        });
        expect(item.published!.id).toBe(first.published!.id);
        expect(item.pending, caller.by.type).toMatchObject({
          number: 2,
          state: "in_review",
          question: FIX_QUESTION,
          answer: FIX_ANSWER,
          created_by: caller.by,
          audit_finding_id: finding.id,
          merge_archive:
            action === "apply"
              ? []
              : [{ item_id: second.id, question: second.published!.question, status: "published" }],
        });
        expect(item.pending!.submitted_at).not.toBeNull();
        // The finding: applied, by the caller, with the version created.
        expect(shown, caller.by.type).toMatchObject({
          id: finding.id,
          state: "applied",
          state_changed_by: caller.by,
          applied_version_id: item.pending!.id,
        });
        expect(await findingRow(finding.id)).toMatchObject({
          state: "applied",
          state_changed_by_type: caller.by.type,
          state_changed_by_id: caller.by.id,
          applied_version_id: item.pending!.id,
        });
        // Nothing is published, and nothing is archived.
        expect((await readItem(org, second.id)).status).toBe("published");
      }

      // The two events of each, by who acted.
      const onFindings = await auditOf(org, event);
      const onItems = await auditOf(org, "faq.item_updated");
      expect(onFindings).toHaveLength(4);
      expect(onItems).toHaveLength(4);
      for (const events of [onFindings, onItems]) {
        expect(
          events.map((e) => [e.action.startsWith("staff."), e.actor_type, e.actor_id]),
        ).toEqual([
          [false, "user", userId],
          [false, "partner", p.partnerId],
          [false, "partner", p.partnerId],
          [true, "user", null],
        ]);
        expect(events.map((e) => e.reason_text)).toEqual([null, null, null, REASON]);
        expect(events[1]!.after_json).toMatchObject({ credential_prefix: p.prefix });
        expect(events[2]!.after_json).toMatchObject({ partner_person_id: person.personId });
        expect(events[3]!.after_json).toMatchObject({ actor_staff_id: staffIds.admin });
      }
      expect(onFindings[0]).toMatchObject({
        entity_type: "faq_audit_finding",
        entity_id: pairs[0]!.finding.id,
        before_json: { state: "open" },
        after_json: { state: "applied" },
      });
      expect(onItems[0]).toMatchObject({ entity_type: "faq_item", entity_id: pairs[0]!.first.id });
    });
  }

  it("the staff gives a reason: without one, with a blank one or with another field it is refused; support acts, the observer does not", async () => {
    const { org, a, finding } = await seedRewrite();

    for (const action of ["apply", "merge"] as const) {
      const url = staffUrl(org, actionPath(finding.id, action));
      // No body at all: there is no reason in it.
      const noBody = await call("POST", url, staff("admin"));
      expect(noBody.statusCode, `${action}: ${noBody.body}`).toBe(400);
      for (const body of [{}, { reason: "   " }, { reason: REASON, base_revision: 1 }]) {
        const res = await call("POST", url, staff("admin"), body);
        expect(res.statusCode, `${action} ${JSON.stringify(body)}`).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      const observer = await actAsStaff(org, finding.id, action, "observer");
      expect(observer.statusCode, observer.body).toBe(403);
      expect(errorOf(observer).code).toBe("FORBIDDEN");
    }
    expect((await findingRow(finding.id)).state).toBe("open");

    const { item } = actionOf(await actAsStaff(org, finding.id, "apply", "support"));
    expect(item.pending!.created_by).toEqual({ type: "staff", id: staffIds.support });
    expect(item.id).toBe(a.id);
    const [onFinding] = await auditOf(org, "faq.audit_finding_applied");
    expect(onFinding).toMatchObject({
      action: "staff.faq.audit_finding_applied",
      reason_text: REASON,
      after_json: { state: "applied", actor_staff_id: staffIds.support },
    });
  });

  it("a disabled organization is refused both, and one that does not exist answers 404", async () => {
    const { org, finding } = await seedRewrite();
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

    for (const action of ["apply", "merge"] as const) {
      const disabled = await actAsStaff(org, finding.id, action);
      expect(disabled.statusCode, disabled.body).toBe(403);
      expect(errorOf(disabled).code).toBe("ORGANIZATION_DISABLED");
      const refused = await act(org, finding.id, action);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorOf(refused).code).toBe("ORGANIZATION_DISABLED");
      const nowhere = await actAsStaff(newId(), finding.id, action);
      expect(nowhere.statusCode, nowhere.body).toBe(404);
    }
    expect((await findingRow(finding.id)).state).toBe("open");
  });

  it("an operator, a role below it and a person without the faq module are refused both, and nothing is written", async () => {
    const { org, a, finding } = await seedRewrite();
    const p = await partnerOwning(org);
    const operator = await personOf(p, org, "operator", ["faq"]);
    const outside = await personOf(p, org, "owner", ["agenda"]);

    for (const action of ["apply", "merge"] as const) {
      // Below the role that manages the auditor.
      await setLoginRole(org, "operator");
      for (const headers of [login(org), bearer(operator.token)]) {
        const res = await act(org, finding.id, action, headers);
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res)).toMatchObject({
          code: "FORBIDDEN",
          details: { required_role: "admin" },
        });
      }
      await setLoginRole(org, "professional_viewer");
      for (const headers of [login(org), bearer(outside.token)]) {
        const res = await act(org, finding.id, action, headers);
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }
    expect((await findingRow(finding.id)).state).toBe("open");
    expect(await versionRows(a.id)).toHaveLength(1);
    expect((await itemRow(a.id)).revision).toBe(a.revision);
    expect(await auditOf(org, "faq.audit_finding_applied")).toEqual([]);
  });

  it("the finding of another organization answers the same 404 as one that does not exist", async () => {
    const { org, a, finding } = await seedRewrite();
    const other = await seedOrganization();
    const p = await partnerOwning(other);
    const key = bearer(p.key);

    for (const action of ["apply", "merge"] as const) {
      // The finding of the other tenant, under its own organization.
      const foreign = await act(other, finding.id, action, key);
      const missing = await act(other, newId(), action, key);
      for (const res of [foreign, missing]) {
        expect(res.statusCode, res.body).toBe(404);
        expect(errorOf(res)).toMatchObject({
          code: "NOT_FOUND",
          details: { resource: "FAQ audit finding" },
        });
      }
      expect(errorOf(foreign).message.replace(finding.id, "x")).toBe(
        errorOf(missing).message.replace(String(errorOf(missing).details?.["id"]), "x"),
      );
      // The staff is told the same under that organization.
      const asStaff = await actAsStaff(other, finding.id, action);
      expect(asStaff.statusCode, asStaff.body).toBe(404);
      // And the other tenant's organization itself is not reached with this key.
      const reached = await act(org, finding.id, action, key);
      expect(reached.statusCode, reached.body).toBe(404);
    }
    expect((await findingRow(finding.id)).state).toBe("open");
    expect(await versionRows(a.id)).toHaveLength(1);
  });

  it("takes no field, a finding id that is no UUID is an input refused, and the organization's request needs its Idempotency-Key", async () => {
    const { org, a, finding } = await seedRewrite();

    for (const action of ["apply", "merge"] as const) {
      const badId = await act(org, "abc", action);
      expect(badId.statusCode, badId.body).toBe(400);
      for (const body of [{ base_revision: 1 }, { reason: REASON }, { question: FIX_QUESTION }]) {
        const res = await write(
          "POST",
          orgUrl(org, actionPath(finding.id, action)),
          login(org),
          body,
        );
        expect(res.statusCode, `${action} ${JSON.stringify(body)}`).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      const withoutKey = await call(
        "POST",
        orgUrl(org, actionPath(finding.id, action)),
        login(org),
      );
      expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    }
    expect((await findingRow(finding.id)).state).toBe("open");

    // With an empty body as with none, and a repeated key answers the same and acts once.
    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const url = orgUrl(org, actionPath(finding.id, "apply"));
    const first = actionOf(await call("POST", url, headers, {}));
    const again = actionOf(await call("POST", url, headers, {}));
    expect(again).toEqual(first);
    expect(await versionRows(a.id)).toHaveLength(2);
    expect(await auditOf(org, "faq.audit_finding_applied")).toHaveLength(1);
  });
});

// ----- Apply -----

describe("applying a rewrite", () => {
  it("creates the change: a version in review with the published fields and the text of the fix, the revision one step, the finding applied, two events", async () => {
    const { org, userId, a, b, finding } = await seedRewrite();
    // What the search copy was told so far is not this case's.
    await takeRequests();

    const { finding: shown, item } = actionOf(await act(org, finding.id, "apply"));

    const [was, created] = await versionRows(a.id);
    expect(was).toMatchObject({ id: a.published!.id, number: 1, state: "published" });
    expect(created).toMatchObject({
      number: 2,
      state: "in_review",
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
      created_by_type: "user",
      created_by_id: userId,
      submitted_by_type: "user",
      submitted_by_id: userId,
      audit_finding_id: finding.id,
      merge_archive_item_ids: null,
    });
    expect(created!.submitted_at).not.toBeNull();
    // The fields of the published version, as they are.
    expect(item.pending).toMatchObject({
      id: created!.id,
      category: a.published!.category,
      keywords: a.published!.keywords,
      sensitive: false,
      audit_finding_id: finding.id,
      merge_archive: [],
    });
    expect(item.published).toMatchObject({
      id: a.published!.id,
      question: a.published!.question,
      answer: a.published!.answer,
      audit_finding_id: null,
      merge_archive: [],
    });
    expect(item.revision).toBe(a.revision + 1);
    expect((await itemRow(a.id)).revision).toBe(a.revision + 1);
    // The other item of the finding is untouched.
    expect(await readItem(org, b.id)).toMatchObject({ revision: b.revision, pending: null });

    const row = await findingRow(finding.id);
    expect(row).toMatchObject({
      state: "applied",
      state_changed_by_type: "user",
      state_changed_by_id: userId,
      applied_version_id: created!.id,
    });
    expect(shown).toMatchObject({
      id: finding.id,
      state: "applied",
      state_changed_at: row.state_changed_at!.toISOString(),
      state_changed_by: { type: "user", id: userId },
      applied_version_id: created!.id,
      items: [
        { item_id: a.id, version_id: a.published!.id, status: "published" },
        { item_id: b.id, version_id: b.published!.id, status: "published" },
      ],
    });
    // It is what the read of the item and its versions show.
    expect(await readItem(org, a.id)).toEqual(item);
    const versions = await readVersions(org, a.id);
    expect(versions.map((v) => [v.number, v.state, v.audit_finding_id])).toEqual([
      [2, "in_review", finding.id],
      [1, "published", null],
    ]);

    expect(await auditOf(org, "faq.item_updated")).toEqual([
      {
        entity_type: "faq_item",
        entity_id: a.id,
        action: "faq.item_updated",
        actor_type: "user",
        actor_id: userId,
        reason_text: null,
        before_json: {
          question: a.published!.question,
          answer: a.published!.answer,
          version_id: a.published!.id,
          revision: a.revision,
        },
        after_json: {
          question: FIX_QUESTION,
          answer: FIX_ANSWER,
          version_id: created!.id,
          revision: a.revision + 1,
          state: "in_review",
          audit_finding_id: finding.id,
        },
      },
    ]);
    expect(await auditOf(org, "faq.audit_finding_applied")).toEqual([
      {
        entity_type: "faq_audit_finding",
        entity_id: finding.id,
        action: "faq.audit_finding_applied",
        actor_type: "user",
        actor_id: userId,
        reason_text: null,
        before_json: { state: "open" },
        after_json: { state: "applied", applied_version_id: created!.id },
      },
    ]);
    // Nothing is published: the search copy is told nothing.
    expect(await takeRequests()).toEqual([]);
    // With no test question in use there is no round, and nothing is recorded.
    expect(await takeBatch()).toEqual([]);
    expect(item.pending!.evaluation).toBeNull();
  });

  it("starts the review round of the change, as after a submit: its job is on the batch queue with the change on top", async () => {
    const { org, userId, a, b, finding } = await seedRewrite();
    await seedAgentText(org);
    const onA = await seedQuestion(org, { itemId: a.id, lastPassed: true });
    const onB = await seedQuestion(org, { itemId: b.id });

    const { item } = actionOf(await act(org, finding.id, "apply"));

    const jobs = await takeBatch();
    expect(jobs.map((job) => job.name)).toEqual(["ai.evaluate"]);
    const round = jobs[0]!;
    const payload = round.data.payload as unknown as ReviewPayload;
    expect(payload.mode).toBe("review");
    expect(payload.changes).toEqual([
      expect.objectContaining({
        item_id: a.id,
        version_id: item.pending!.id,
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      }),
    ]);
    expect(sorted(payload.questions.map((q) => q.question_id))).toEqual(sorted([onA, onB]));
    // The round is the caller's, about the version created, and the version records it.
    const [request] = await requestRows(org, "evaluation");
    expect(request).toMatchObject({
      id: round.data.request_id,
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      version_id: item.pending!.id,
    });
    const run = await pool.query<{ mode: string; trigger: string }>(
      `SELECT mode, "trigger" FROM faq_evaluation_runs WHERE id = $1`,
      [round.data.request_id],
    );
    expect(run.rows).toEqual([{ mode: "review", trigger: "submit" }]);
    expect(item.pending!.evaluation).toMatchObject({
      state: "running",
      skip: null,
      run_id: round.data.request_id,
    });
    expect((await versionRows(a.id))[1]).toMatchObject({
      evaluation_run_id: round.data.request_id,
      evaluation_skip: null,
    });
    // Recording the round is not a write of content: the revision is the action's own.
    expect((await itemRow(a.id)).revision).toBe(a.revision + 1);
  });

  it("with the requests that call a model turned off the two actions work, and there is no round", async () => {
    const { org, a, b, c } = await seedTrio();
    const rows = await plant(org, [
      found([published(a), published(b)], { fix: rewriteOf(a) }),
      found([published(b), published(c)], { fix: mergeOf(b, [c]), type: "contradiction" }),
    ]);
    await seedAgentText(org);
    await seedQuestion(org, { itemId: a.id });
    configure("FAQ_AI_ENABLED", "false");

    const applied = actionOf(await act(org, findingFor(rows, a).id, "apply"));
    const merged = actionOf(await act(org, findingFor(rows, b).id, "merge"));

    expect(applied.finding.state).toBe("applied");
    expect(applied.item.pending).toMatchObject({ state: "in_review", question: FIX_QUESTION });
    expect(merged.finding.state).toBe("applied");
    expect(merged.item.pending).toMatchObject({
      state: "in_review",
      merge_archive: [{ item_id: c.id, status: "published" }],
    });
    // Each version says why no round was made.
    for (const done of [applied, merged]) {
      expect(done.item.pending!.evaluation).toMatchObject({
        state: "skipped",
        skip: "ai_disabled",
        run_id: null,
      });
    }
    expect(await takeBatch()).toEqual([]);
    expect(await requestRows(org, "evaluation")).toEqual([]);
    expect((await versionRows(a.id))[1]).toMatchObject({
      evaluation_run_id: null,
      evaluation_skip: "ai_disabled",
    });
  });

  describe("the refusals, in their order", () => {
    it("a finding that is not open: finding_not_open, naming its state", async () => {
      const { org, a, b, c } = await seedTrio();
      const rows = await plant(org, [
        found([published(a), published(b)], { fix: rewriteOf(a) }),
        found([published(b), published(c)], { fix: rewriteOf(b), type: "contradiction" }),
        found([published(a), published(c)], { fix: rewriteOf(c), type: "ambiguity" }),
      ]);
      const applied = findingFor(rows, a);
      const ignored = findingFor(rows, b);
      const outdated = findingFor(rows, c);
      actionOf(await act(org, applied.id, "apply"));
      const set = await write(
        "POST",
        orgUrl(org, `/audit/findings/${ignored.id}/ignore`),
        login(org),
      );
      expect(set.statusCode, set.body).toBe(200);
      // The third names an item that is archived now.
      await transition(org, c, "archive");

      for (const [id, state] of [
        [applied.id, "applied"],
        [ignored.id, "ignored"],
        [outdated.id, "outdated"],
      ] as const) {
        for (const action of ["apply", "merge"] as const) {
          expect(refusalOf(await act(org, id, action)), `${state} ${action}`).toEqual({
            action,
            reason: "finding_not_open",
            state,
          });
        }
        expect(refusalOf(await actAsStaff(org, id, "apply"))).toEqual({
          action: "apply",
          reason: "finding_not_open",
          state,
        });
      }
      // One change was created, by the first action, and none since.
      expect(await versionRows(a.id)).toHaveLength(2);
      expect(await versionRows(b.id)).toHaveLength(1);
      expect(await auditOf(org, "faq.audit_finding_applied")).toHaveLength(1);
    });

    it("no fix, or a fix of the other kind: fix_unavailable, on both actions", async () => {
      const { org, a, b, c } = await seedTrio();
      const rows = await plant(org, [
        found([published(a), published(b)]),
        found([published(a), published(c)], { fix: rewriteOf(a), type: "contradiction" }),
        found([published(b), published(c)], { fix: mergeOf(b, [c]), type: "ambiguity" }),
      ]);
      const bare = rows.find((row) => row.fix_kind === null)!;
      const rewrite = rows.find((row) => row.fix_kind === "rewrite")!;
      const merge = rows.find((row) => row.fix_kind === "merge")!;
      // A pending change is not what is said: the fix comes first.
      await saveItem(org, a, { answer: `Another answer. ${CONTENT}` });
      await saveItem(org, b, { answer: `Another answer. ${CONTENT}` });

      for (const [id, action] of [
        [bare.id, "apply"],
        [bare.id, "merge"],
        [merge.id, "apply"],
        [rewrite.id, "merge"],
      ] as const) {
        expect(refusalOf(await act(org, id, action)), action).toEqual({
          action,
          reason: "fix_unavailable",
        });
      }
      for (const row of rows) expect((await findingRow(row.id)).state).toBe("open");
    });

    it("an item with a pending version, draft or in review: pending_change, naming the item", async () => {
      const { org, a, finding } = await seedRewrite();
      const draft = await saveItem(org, a, { answer: `Another answer. ${CONTENT}` });

      expect(refusalOf(await act(org, finding.id, "apply"))).toEqual({
        action: "apply",
        reason: "pending_change",
        item_id: a.id,
      });
      const inReview = await transition(org, draft, "submit");
      expect(refusalOf(await act(org, finding.id, "apply"))).toEqual({
        action: "apply",
        reason: "pending_change",
        item_id: a.id,
      });
      expect((await findingRow(finding.id)).state).toBe("open");
      expect(await versionRows(a.id)).toHaveLength(2);

      // The person resolves the pending change first: discarded, the fix applies.
      await transition(org, inReview, "discard-change");
      const { item } = actionOf(await act(org, finding.id, "apply"));
      expect(item.pending).toMatchObject({ number: 3, state: "in_review", question: FIX_QUESTION });
    });
  });

  it("two requests at once on the same finding: one 200, one 409, and one change", async () => {
    const { org, a, finding } = await seedRewrite();

    const responses = await Promise.all([
      act(org, finding.id, "apply"),
      actAsStaff(org, finding.id, "apply"),
    ]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(refusalOf(responses.find((res) => res.statusCode === 409)!)).toEqual({
      action: "apply",
      reason: "finding_not_open",
      state: "applied",
    });
    expect(await versionRows(a.id)).toHaveLength(2);
    expect((await itemRow(a.id)).revision).toBe(a.revision + 1);
    // Recorded once.
    expect(await auditOf(org, "faq.audit_finding_applied")).toHaveLength(1);
    expect(await auditOf(org, "faq.item_updated")).toHaveLength(1);
  });
});

// ----- Merge -----

describe("taking a merge", () => {
  it("creates the change on the item that stays, with the items to archive; nothing is archived", async () => {
    const { org, userId, a, b, c, finding } = await seedMerge();
    await takeRequests();

    const { finding: shown, item } = actionOf(await act(org, finding.id, "merge"));

    const archive = sorted([b.id, c.id]);
    const [, created] = await versionRows(a.id);
    expect(created).toMatchObject({
      number: 2,
      state: "in_review",
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
      created_by_type: "user",
      created_by_id: userId,
      audit_finding_id: finding.id,
    });
    // In the order of the ids, whatever the order the fix named them in.
    expect(created!.merge_archive_item_ids).toEqual(archive);
    expect(item).toMatchObject({
      id: a.id,
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
      revision: a.revision + 1,
    });
    expect(item.pending!.id).toBe(created!.id);
    expect(item.pending!.merge_archive).toEqual(
      [b, c]
        .sort((x, y) => (x.id < y.id ? -1 : 1))
        .map((other) => ({
          item_id: other.id,
          question: other.published!.question,
          status: "published",
        })),
    );
    expect(shown).toMatchObject({
      id: finding.id,
      state: "applied",
      state_changed_by: { type: "user", id: userId },
      applied_version_id: created!.id,
    });
    // The items to archive are as they were: published, not archived, with their revision.
    for (const other of [b, c]) {
      expect(await readItem(org, other.id)).toMatchObject({
        status: "published",
        revision: other.revision,
        pending: null,
      });
      expect((await itemRow(other.id)).archived_at).toBeNull();
    }
    expect(await takeRequests()).toEqual([]);

    const [onItem] = await auditOf(org, "faq.item_updated");
    expect(onItem).toMatchObject({
      entity_id: a.id,
      actor_type: "user",
      actor_id: userId,
      after_json: {
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
        version_id: created!.id,
        state: "in_review",
        audit_finding_id: finding.id,
        merge_archive_item_ids: archive,
      },
    });
    expect(await auditOf(org, "faq.audit_finding_merged")).toEqual([
      {
        entity_type: "faq_audit_finding",
        entity_id: finding.id,
        action: "faq.audit_finding_merged",
        actor_type: "user",
        actor_id: userId,
        reason_text: null,
        before_json: { state: "open" },
        after_json: { state: "applied", applied_version_id: created!.id },
      },
    ]);
    // No item was archived by it.
    expect(await auditOf(org, "faq.item_archived")).toEqual([]);
  });

  it("starts the review round of the change", async () => {
    const { org, a, b, finding } = await seedMerge();
    await seedAgentText(org);
    await seedQuestion(org, { itemId: b.id, lastPassed: true });

    const { item } = actionOf(await act(org, finding.id, "merge"));

    const jobs = await takeBatch();
    expect(jobs.map((job) => job.name)).toEqual(["ai.evaluate"]);
    const payload = jobs[0]!.data.payload as unknown as ReviewPayload;
    expect(payload.changes).toEqual([
      expect.objectContaining({ item_id: a.id, version_id: item.pending!.id }),
    ]);
    expect(item.pending!.evaluation).toMatchObject({
      state: "running",
      run_id: jobs[0]!.data.request_id,
    });
  });

  describe("the refusals, in their order", () => {
    it("the item that stays has a pending version, then a published item to archive has one: pending_change, naming it", async () => {
      const { org, a, b, c, finding } = await seedMerge();
      const stays = await saveItem(org, a, { answer: `Another answer. ${CONTENT}` });
      const first = sorted([b.id, c.id])[0]!;
      for (const other of [b, c]) {
        await saveItem(org, other, { answer: `Another answer. ${CONTENT}` });
      }

      // The item that stays is said first.
      expect(refusalOf(await act(org, finding.id, "merge"))).toEqual({
        action: "merge",
        reason: "pending_change",
        item_id: a.id,
      });
      // Then the first item to archive, in the order of the ids.
      await transition(org, stays, "discard-change");
      expect(refusalOf(await act(org, finding.id, "merge"))).toEqual({
        action: "merge",
        reason: "pending_change",
        item_id: first,
      });
      expect((await findingRow(finding.id)).state).toBe("open");
      expect(await auditOf(org, "faq.audit_finding_merged")).toEqual([]);
    });

    it("the items are not all sensitive or all not sensitive: fix_unavailable", async () => {
      const org = await seedOrganization();
      await seedLogin(org, "admin");
      const a = await publishItem(org);
      const b = await publishItem(org, texts({ sensitive: true }));
      const [finding] = await plant(org, [
        found([published(a), published(b)], { fix: mergeOf(a, [b]) }),
      ]);

      expect(refusalOf(await act(org, finding!.id, "merge"))).toEqual({
        action: "merge",
        reason: "fix_unavailable",
      });
      expect((await findingRow(finding!.id)).state).toBe("open");
      expect(await versionRows(a.id)).toHaveLength(1);
    });
  });

  it("two requests at once on the same finding: one 200, one 409, and one change", async () => {
    const { org, a, finding } = await seedMerge();

    const responses = await Promise.all([
      act(org, finding.id, "merge"),
      actAsStaff(org, finding.id, "merge"),
    ]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(refusalOf(responses.find((res) => res.statusCode === 409)!)).toEqual({
      action: "merge",
      reason: "finding_not_open",
      state: "applied",
    });
    expect(await versionRows(a.id)).toHaveLength(2);
    expect(await auditOf(org, "faq.audit_finding_merged")).toHaveLength(1);
  });
});

// ----- Publishing a merge -----

describe("publishing a merge", () => {
  it("archives the other items in the same step: their delete requests are queued, their findings outdated, and their test questions point at the item that stays", async () => {
    const { org, userId, a, b, c } = await seedTrio();
    const rows = await plant(org, [
      found([published(a), published(b), published(c)], { fix: mergeOf(a, [c, b]) }),
      // Another finding about one of the items to archive, and one about the item that stays.
      found([published(b), published(c)], { type: "contradiction" }),
      found([published(a), published(c)], { type: "ambiguity" }),
    ]);
    const finding = findingFor(rows, a);
    const aboutArchived = rows.find((row) => row.type === "contradiction")!;
    const aboutStays = rows.find((row) => row.type === "ambiguity")!;
    await seedAgentText(org);
    const onB = await seedQuestion(org, { itemId: b.id, lastPassed: true });
    const onC = await seedQuestion(org, { itemId: c.id, lastPassed: false });
    // Held against a text of its own, about an item to archive: it keeps its item and its result.
    const textOnC = await seedQuestion(org, {
      itemId: c.id,
      expectedText: `An expected text. ${CONTENT}`,
      lastPassed: true,
    });
    const onA = await seedQuestion(org, { itemId: a.id, lastPassed: true });
    const { item } = actionOf(await act(org, finding.id, "merge"));
    // The review round of the merge is on its way, with a row for each question.
    const [round] = await takeBatch();
    const runId = round!.data.request_id;
    expect(await roundQuestionIds(runId)).toEqual(sorted([onB, onC, textOnC, onA]));
    await takeRequests();
    const versionBefore = await contentVersion(org);

    // The round is still on its way: the publication is confirmed.
    const refused = await move(org, item, "publish");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused).code).toBe("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
    expect((await itemRow(b.id)).archived_at).toBeNull();
    const after = await transition(org, item, "publish", { confirm_evaluation: true });

    // The item that stays: the merge is what it has published.
    const archive = sorted([b.id, c.id]);
    expect(after).toMatchObject({
      id: a.id,
      status: "published",
      has_pending_change: false,
      pending: null,
      revision: item.revision + 1,
    });
    expect(after.published).toMatchObject({
      id: item.pending!.id,
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
      audit_finding_id: finding.id,
    });
    // What it archived, each with its status now.
    expect(after.published!.merge_archive.map((x) => [x.item_id, x.status])).toEqual(
      archive.map((id) => [id, "archived"]),
    );

    // Each of the others, as an archiving leaves an item.
    for (const other of [b, c]) {
      const read = await readItem(org, other.id);
      expect(read, other.id).toMatchObject({
        status: "archived",
        published: null,
        pending: null,
        revision: other.revision + 1,
      });
      const row = await itemRow(other.id);
      expect(row.archived_at).not.toBeNull();
      expect(row).toMatchObject({ archived_by_type: "user", archived_by_id: userId });
      expect((await versionRows(other.id)).map((v) => v.state)).toEqual(["superseded"]);
    }

    // The search copy: the item that stays is sent, and each archived item deleted.
    const sent = await takeRequests();
    expect(sent.map((r) => r.name).sort()).toEqual([
      "index.delete",
      "index.delete",
      "index.upsert",
    ]);
    expect(sent.find((r) => r.name === "index.upsert")!.data.payload).toMatchObject({
      item_id: a.id,
      version_id: item.pending!.id,
      revision: after.revision,
    });
    const deletes = sent.filter((r) => r.name === "index.delete");
    expect(sorted(deletes.map(requestItemId))).toEqual(archive);
    for (const request of deletes) {
      expect(request.data.payload).toEqual({
        item_id: requestItemId(request),
        revision: b.revision + 1,
      });
    }
    expect((await itemRow(b.id)).index_state).toBe("pending");

    // The findings that named an archived item, or the version that was published, are outdated.
    for (const row of [aboutArchived, aboutStays]) {
      expect(await findingRow(row.id)).toMatchObject({
        state: "outdated",
        state_changed_by_type: "system",
        state_changed_by_id: null,
      });
    }
    // The finding the merge came from stays applied.
    expect((await findingRow(finding.id)).state).toBe("applied");
    expect(after.open_findings).toBe(0);

    // The test questions go along, with no last result, and leave the round on its way.
    for (const moved of [onB, onC]) {
      expect(await questionRow(moved), moved).toMatchObject({
        expectation: "item",
        item_id: a.id,
        last_run_id: null,
        last_passed: null,
        last_outcome: null,
        last_evaluated_at: null,
      });
    }
    expect(await questionRow(textOnC)).toMatchObject({ item_id: c.id, last_passed: true });
    expect(await questionRow(onA)).toMatchObject({ item_id: a.id, last_passed: true });
    expect(await roundQuestionIds(runId)).toEqual(sorted([textOnC, onA]));
    // What is published changed three times: the publication, and two archived items.
    expect(await contentVersion(org)).toBe(versionBefore + 3);

    // The events: one archiving per item, by the caller, and the publication, which says what it did.
    // (Written in one transaction: they are told apart by their item, not by their order.)
    const archived = await auditOf(org, "faq.item_archived");
    expect(sorted(archived.map((e) => String(e.entity_id)))).toEqual(archive);
    for (const event of archived) {
      expect(event).toMatchObject({
        entity_type: "faq_item",
        action: "faq.item_archived",
        actor_type: "user",
        actor_id: userId,
        reason_text: null,
        before_json: { status: "published", revision: b.revision },
        after_json: {
          status: "archived",
          revision: b.revision + 1,
          published_version_id: null,
          pending_version_id: null,
          merged_into_item_id: a.id,
        },
      });
    }
    // The item that stays was published once before: the publication of the merge is its last.
    const publication = (await auditOf(org, "faq.item_published"))
      .filter((e) => e.entity_id === a.id)
      .at(-1);
    expect(publication).toMatchObject({
      entity_id: a.id,
      actor_type: "user",
      actor_id: userId,
      after_json: {
        status: "published",
        published_version_id: item.pending!.id,
        archived_item_ids: archive,
        moved_questions: 2,
        // Confirmed, with the round still on its way.
        evaluation: { confirmed: true, state: "running", run_id: runId },
      },
    });
    // Nothing of a text in a log line.
    expect(logLines.join("\n")).not.toContain(CONTENT);
  });

  it("in a bulk publication: the same, in the item's own transaction", async () => {
    const { org, a, b, c, finding } = await seedMerge();
    const onB = await seedQuestion(org, { itemId: b.id, lastPassed: true });
    // Turned off, so that no round is opened and nothing asks for a confirmation.
    configure("FAQ_AI_ENABLED", "false");
    const { item } = actionOf(await act(org, finding.id, "merge"));
    await takeRequests();
    // Another item of the same request, with nothing of a merge.
    const plain = await createItem(org);

    const res = await write("POST", orgUrl(org, "/items/bulk"), login(org), {
      action: "publish",
      items: [
        { item_id: plain.id, base_revision: plain.revision },
        { item_id: a.id, base_revision: item.revision },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as BulkBody).results).toEqual([
      expect.objectContaining({ item_id: plain.id, ok: true, error_code: null }),
      expect.objectContaining({
        item_id: a.id,
        ok: true,
        error_code: null,
        revision: item.revision + 1,
      }),
    ]);
    const archive = sorted([b.id, c.id]);
    for (const id of archive) {
      expect((await readItem(org, id)).status).toBe("archived");
    }
    expect((await readItem(org, plain.id)).status).toBe("published");
    const sent = await takeRequests();
    expect(sorted(sent.filter((r) => r.name === "index.delete").map(requestItemId))).toEqual(
      archive,
    );
    expect(sorted(sent.filter((r) => r.name === "index.upsert").map(requestItemId))).toEqual(
      sorted([plain.id, a.id]),
    );
    expect(await questionRow(onB)).toMatchObject({ item_id: a.id, last_passed: null });
    expect(
      sorted((await auditOf(org, "faq.item_archived")).map((e) => String(e.entity_id))),
    ).toEqual(archive);
    const published = await auditOf(org, "faq.item_published");
    // Each item was published once before: the publication of this request is its last.
    const ofMerge = published.filter((e) => e.entity_id === a.id).at(-1)!;
    expect(ofMerge.after_json).toMatchObject({ archived_item_ids: archive, moved_questions: 1 });
    // The publication of the other item says nothing of a merge.
    const ofPlain = published.filter((e) => e.entity_id === plain.id).at(-1)!;
    expect(ofPlain.after_json).not.toHaveProperty("archived_item_ids");
    expect(ofPlain.after_json).not.toHaveProperty("moved_questions");
  });

  it("an item to archive that was archived before the publication is skipped", async () => {
    const { org, userId, a, b, c, finding } = await seedMerge();
    const { item } = actionOf(await act(org, finding.id, "merge"));
    // Somebody archives one of them first; its own findings and requests are that action's.
    const archivedBefore = await transition(org, b, "archive");
    expect(archivedBefore.status).toBe("archived");
    await takeRequests();
    const versionBefore = await contentVersion(org);

    const after = await transition(org, item, "publish");

    // Left as that action left it: its revision, its events.
    expect(await readItem(org, b.id)).toMatchObject({
      status: "archived",
      revision: archivedBefore.revision,
    });
    expect(await readItem(org, c.id)).toMatchObject({
      status: "archived",
      revision: c.revision + 1,
    });
    expect(sorted(after.published!.merge_archive.map((x) => x.item_id))).toEqual(
      sorted([b.id, c.id]),
    );
    expect(after.published!.merge_archive.every((x) => x.status === "archived")).toBe(true);
    const archived = await auditOf(org, "faq.item_archived");
    expect(archived.map((e) => e.entity_id)).toEqual([b.id, c.id]);
    expect(archived[0]!.after_json).not.toHaveProperty("merged_into_item_id");
    expect(archived[1]).toMatchObject({
      actor_id: userId,
      after_json: { merged_into_item_id: a.id },
    });
    const publication = (await auditOf(org, "faq.item_published"))
      .filter((e) => e.entity_id === a.id)
      .at(-1);
    expect(publication!.after_json).toMatchObject({
      archived_item_ids: [c.id],
      moved_questions: 0,
    });
    // One request for the item that stays, and one for the item this publication archived.
    const sent = await takeRequests();
    expect(sent.filter((r) => r.name === "index.delete").map(requestItemId)).toEqual([c.id]);
    // The publication, and the one item it archived.
    expect(await contentVersion(org)).toBe(versionBefore + 2);
  });

  it("an item to archive that was in review and never published: its version is discarded, and the search copy is told nothing of it", async () => {
    const org = await seedOrganization();
    const userId = await seedLogin(org, "admin");
    const a = await publishItem(org);
    const b = await publishItem(org);
    const c = await reviewItem(org);
    const [finding] = await plant(org, [
      found([published(a), published(b), pending(c)], { fix: mergeOf(a, [b, c]) }),
    ]);

    // In review at the version the finding named: the merge is taken.
    const { item } = actionOf(await act(org, finding!.id, "merge"));
    expect(item.pending!.merge_archive.map((x) => [x.item_id, x.status])).toEqual(
      [
        [b.id, "published"],
        [c.id, "in_review"],
      ].sort((x, y) => (x[0]! < y[0]! ? -1 : 1)),
    );
    await takeRequests();
    const versionBefore = await contentVersion(org);

    await transition(org, item, "publish");

    expect(await readItem(org, c.id)).toMatchObject({
      status: "archived",
      published: null,
      pending: null,
      revision: c.revision + 1,
    });
    expect((await versionRows(c.id)).map((v) => v.state)).toEqual(["discarded"]);
    expect((await itemRow(c.id)).index_state).toBe("not_indexed");
    expect((await versionRows(b.id)).map((v) => v.state)).toEqual(["superseded"]);
    // Only the item that was published leaves the search copy.
    const sent = await takeRequests();
    expect(sent.filter((r) => r.name === "index.delete").map(requestItemId)).toEqual([b.id]);
    // The publication, and the one archived item that had something published.
    expect(await contentVersion(org)).toBe(versionBefore + 2);
    const archived = await auditOf(org, "faq.item_archived");
    expect(sorted(archived.map((e) => String(e.entity_id)))).toEqual(sorted([b.id, c.id]));
    for (const event of archived) {
      expect(event).toMatchObject({
        actor_id: userId,
        after_json: { status: "archived", merged_into_item_id: a.id },
      });
    }
  });

  it("back to draft, adjusted and published: the merge is still what the publication does", async () => {
    const { org, a, b, c, finding } = await seedMerge();
    const { item } = actionOf(await act(org, finding.id, "merge"));
    const archive = sorted([b.id, c.id]);

    const back = await transition(org, item, "return-to-draft");
    expect(back.pending).toMatchObject({
      id: item.pending!.id,
      state: "draft",
      audit_finding_id: finding.id,
    });
    expect(back.pending!.merge_archive.map((x) => x.item_id)).toEqual(archive);
    // The person adjusts the text: the draft keeps what it records.
    const adjusted = await saveItem(org, back, { answer: `An adjusted answer. ${CONTENT}` });
    expect(adjusted.pending).toMatchObject({
      id: item.pending!.id,
      answer: `An adjusted answer. ${CONTENT}`,
      audit_finding_id: finding.id,
    });
    expect(adjusted.pending!.merge_archive.map((x) => x.item_id)).toEqual(archive);
    expect((await versionRows(a.id))[1]).toMatchObject({
      state: "draft",
      audit_finding_id: finding.id,
      merge_archive_item_ids: archive,
    });
    // Nothing was archived by going back, and the finding stays applied.
    for (const id of archive) expect((await readItem(org, id)).status).toBe("published");
    expect((await findingRow(finding.id)).state).toBe("applied");

    const submitted = await transition(org, adjusted, "submit");
    const after = await transition(org, submitted, "publish");

    expect(after.published).toMatchObject({
      id: item.pending!.id,
      answer: `An adjusted answer. ${CONTENT}`,
    });
    for (const id of archive) expect((await readItem(org, id)).status).toBe("archived");
    expect((await auditOf(org, "faq.item_published")).at(-1)!.after_json).toMatchObject({
      archived_item_ids: archive,
    });
  });

  it("a discarded change archives nothing, and the finding stays applied", async () => {
    const { org, a, b, c, finding } = await seedMerge();
    const onB = await seedQuestion(org, { itemId: b.id, lastPassed: true });
    configure("FAQ_AI_ENABLED", "false");
    const { item } = actionOf(await act(org, finding.id, "merge"));
    await takeRequests();

    const after = await transition(org, item, "discard-change");

    expect(after).toMatchObject({ id: a.id, status: "published", pending: null });
    expect(after.published!.id).toBe(a.published!.id);
    // The version is gone from what is listed, and the merge with it.
    expect((await readVersions(org, a.id)).map((v) => v.state)).toEqual(["published"]);
    expect((await versionRows(a.id))[1]).toMatchObject({ state: "discarded" });
    for (const other of [b, c]) {
      expect(await readItem(org, other.id)).toMatchObject({
        status: "published",
        revision: other.revision,
      });
    }
    expect(await questionRow(onB)).toMatchObject({ item_id: b.id, last_passed: true });
    expect(await auditOf(org, "faq.item_archived")).toEqual([]);
    expect(await takeRequests()).toEqual([]);
    // A new report writes the problem again if it is still there.
    expect((await findingRow(finding.id)).state).toBe("applied");
    // And the item has nothing left to publish.
    const refused = await move(org, after, "publish");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused).code).toBe("FAQ_INVALID_STATE");
    for (const other of [b, c]) expect((await readItem(org, other.id)).status).toBe("published");
  });
});

// ----- The texts -----

describe("the texts of a fix", () => {
  it("go to the version and to the audit trail of the organization: never to a log line, and never to a refusal", async () => {
    const { org, a, finding } = await seedRewrite();
    await seedAgentText(org);
    await seedQuestion(org, { itemId: a.id });

    const applied = await act(org, finding.id, "apply");
    actionOf(applied);
    const again = await act(org, finding.id, "apply");

    // The answer shows the change: it is the organization's own.
    expect(applied.body).toContain(CONTENT);
    expect(refusalOf(again)).toMatchObject({ reason: "finding_not_open" });
    expect((await versionRows(a.id))[1]!.question).toBe(FIX_QUESTION);
    expect(JSON.stringify(await auditOf(org, "faq.item_updated"))).toContain(CONTENT);
    // The event of the finding carries ids and states only.
    expect(JSON.stringify(await auditOf(org, "faq.audit_finding_applied"))).not.toContain(CONTENT);
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join("\n")).not.toContain(CONTENT);
  });
});
