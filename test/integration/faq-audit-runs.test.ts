/**
 * Integration test — the auditor of the FAQ (harness contract 1.6.0,
 * `ai.audit`): its reports, its findings and what makes one outdated,
 * against a real Postgres and a real Redis:
 *
 *   POST …/faq/audit/runs                          (organization and staff)  → 202 the report
 *   GET  …/faq/audit/runs                          (organization and staff)  → 200 a page of reports
 *   GET  …/faq/audit/findings                      (organization and staff)  → 200 a page of findings
 *   POST …/faq/audit/findings/{finding_id}/ignore  (organization and staff)  → 200 the finding
 *   GET  …/faq/items, …/faq/items/{id}             → `open_findings`
 *   GET  …/faq/summary                             → `audit`, and `validated`
 *   the harness's result                           → the findings that are new, and the counts
 *   every transition of an item                    → the findings about a text that is
 *                                                    no longer current become outdated
 *   the sweep                                      → `timeout` at the deadline
 *
 * There is no harness here. The test stands in its place: it reads the batch
 * queue itself (`takeReport`), and hands the results to `applyIndexResult` as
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
 * in every explanation and fix a result brings. The job carries the text of
 * the items in review; the rows of the findings keep the explanations and the
 * fixes. None of them may be in a log line, an error, the row of a report or
 * the row of its request.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-audit-runs.test.ts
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
const CONTENT = "CONTENT-audit-report-6e3b";

const EXPLANATION = `The two items give different opening hours. ${CONTENT}`;
const FIX_QUESTION = `What are your opening hours? ${CONTENT}`;
const FIX_ANSWER = `We open at nine, from Monday to Saturday. ${CONTENT}`;

const BATCH_QUEUE = "bevox.knowledge.batch";
const REQUESTS_QUEUE = "bevox.knowledge.requests";

/** Left unset between cases: everything runs with its defaults. */
const ENV_KEYS = [
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_INDEX_ENABLED",
  "FAQ_AI_ENABLED",
  "FAQ_AI_AUDIT_PER_DAY",
  "FAQ_AI_AUDIT_TIMEOUT_SECONDS",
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
const RUNS = "/audit/runs";
const FINDINGS = "/audit/findings";
const ignorePath = (findingId: string) => `${FINDINGS}/${findingId}/ignore`;

interface VersionBody {
  id: string;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}
interface FaqItemBody {
  id: string;
  status: string;
  revision: number;
  open_findings: number;
  published: VersionBody | null;
  pending: VersionBody | null;
}
interface ItemPageBody {
  data: Array<{ id: string; status: string; open_findings: number }>;
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface AuditRunBody {
  id: string;
  state: string;
  error_code: string | null;
  requested_at: string;
  deadline_at: string;
  finished_at: string | null;
  requested_by: { type: string; id: string | null };
  published_count: number;
  in_review_count: number;
  in_review_left_out: number;
  audited: number | null;
  skipped: number | null;
  groups: number | null;
  groups_left_out: number | null;
  findings_left_out: number | null;
  findings_new: number | null;
  findings_known: number | null;
  findings_stale: number | null;
}
interface AuditRunPageBody {
  data: AuditRunBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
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
interface AuditSummaryBody {
  open_findings: number;
  open_contradictions: number;
  last_run: AuditRunBody | null;
  queued_run_id: string | null;
}
interface SummaryBody {
  published: number;
  validated: number;
  audit: AuditSummaryBody;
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
/** A row of `faq_audit_runs`. */
interface ReportRow {
  id: string;
  organization_id: string;
  published_count: number;
  in_review_count: number;
  in_review_left_out: number;
  audited: number | null;
  skipped: number | null;
  groups: number | null;
  groups_left_out: number | null;
  findings_left_out: number | null;
  findings_new: number | null;
  findings_known: number | null;
  findings_stale: number | null;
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
  items_key: string;
  fix_kind: string | null;
  fix_item_id: string | null;
  fix_archive_item_ids: string[] | null;
  fix_question: string | null;
  fix_answer: string | null;
  state: string;
  state_changed_at: Date | null;
  state_changed_by_type: string | null;
  state_changed_by_id: string | null;
  applied_version_id: string | null;
  created_at: Date;
  updated_at: Date;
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
interface AuditPayload {
  locale: string;
  published: Array<{ item_id: string; version_id: string }>;
  in_review: Array<{
    item_id: string;
    version_id: string;
    question: string;
    answer: string | null;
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

function runOf(res: LightMyRequestResponse, status = 202): AuditRunBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as AuditRunBody;
}

function findingOf(res: LightMyRequestResponse, status = 200): FindingBody {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as FindingBody;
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

/** A transition of an item, as the login unless said otherwise. */
async function transition(
  organizationId: string,
  item: Pick<FaqItemBody, "id" | "revision">,
  action: string,
  headers: Record<string, string> = login(organizationId),
): Promise<FaqItemBody> {
  return itemOf(
    await write("POST", orgUrl(organizationId, `/items/${item.id}/${action}`), headers, {
      base_revision: item.revision,
    }),
  );
}

/** An item created and published by the login (an admin). */
async function publishItem(
  organizationId: string,
  body: Record<string, unknown> = texts(),
): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId, body), "publish");
}

/** An item that was never published, sent to review by the login. */
async function reviewItem(
  organizationId: string,
  body: Record<string, unknown> = texts(),
): Promise<FaqItemBody> {
  return transition(organizationId, await createItem(organizationId, body), "submit");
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

/** Asks for a report as the login, with no body. */
function askReport(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, RUNS), headers);
}

/** Asks for a report as a staff member: no reason, no body. */
function askReportAsStaff(
  organizationId: string,
  role: StaffRole = "admin",
): Promise<LightMyRequestResponse> {
  return call("POST", staffUrl(organizationId, RUNS), staff(role));
}

async function listRuns(
  organizationId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<AuditRunPageBody> {
  const res = await call("GET", orgUrl(organizationId, `${RUNS}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AuditRunPageBody;
}

async function listFindings(
  organizationId: string,
  query = "",
  headers: Record<string, string> = login(organizationId),
): Promise<FindingPageBody> {
  const res = await call("GET", orgUrl(organizationId, `${FINDINGS}${query}`), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as FindingPageBody;
}

/** Sets a finding aside as the login, with no body. */
function ignoreFinding(
  organizationId: string,
  findingId: string,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return write("POST", orgUrl(organizationId, ignorePath(findingId)), headers);
}

async function summaryOf(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
  url: (id: string, path?: string) => string = orgUrl,
): Promise<SummaryBody> {
  const res = await call("GET", url(organizationId, "/summary"), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as SummaryBody;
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

async function reportRows(organizationId: string): Promise<ReportRow[]> {
  const res = await pool.query<ReportRow>(
    `SELECT * FROM faq_audit_runs WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function reportRow(runId: string): Promise<ReportRow> {
  const res = await pool.query<ReportRow>(`SELECT * FROM faq_audit_runs WHERE id = $1`, [runId]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

/** The organization's findings, in the order they were written. */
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

/** The audit events of the organization about its auditor: a report, or a finding. */
async function auditEvents(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type, actor_id, reason_text, before_json,
            after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type IN ('faq_audit_run', 'faq_audit_finding')
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** Marks the published version of an item as validated with nothing to point out. */
async function seedConsistent(item: FaqItemBody): Promise<void> {
  await pool.query(
    `UPDATE faq_item_versions
        SET validation_state = 'consistent',
            validation_json = '{"compared":1,"findings":[]}'::jsonb,
            validated_at = now()
      WHERE id = $1`,
    [item.published!.id],
  );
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

/** The one report on the batch queue. */
async function takeReport(): Promise<QueuedRequest> {
  const taken = await takeBatch();
  expect(taken.map((r) => r.name)).toEqual(["ai.audit"]);
  return taken[0]!;
}

const payloadOf = (request: QueuedRequest) => request.data.payload as unknown as AuditPayload;

const USAGE = {
  input_tokens: 21_000,
  output_tokens: 1800,
  cost_usd_micros: 9100,
  model: "example/audit-model",
};

type Entry = Record<string, unknown>;

/** An item at its published version, as a finding names it. */
const published = (item: FaqItemBody) => ({ item_id: item.id, version_id: item.published!.id });
/** An item at its pending version, as a finding names it. */
const pending = (item: FaqItemBody) => ({ item_id: item.id, version_id: item.pending!.id });

/** What the harness says of one finding between the items given. */
function found(items: Array<{ item_id: string; version_id: string }>, over: Entry = {}): Entry {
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
 * The result the harness sends for a report it finished. `said` replaces what
 * the result says besides its findings; `over` replaces keys of the envelope.
 */
function doneResult(
  request: KnowledgeRequest,
  findings: Entry[],
  said: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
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

/** Asks for a report as the login and takes its job off the batch queue. */
async function askAndTake(
  organizationId: string,
): Promise<{ run: AuditRunBody; request: QueuedRequest }> {
  const run = runOf(await askReport(organizationId));
  const request = await takeReport();
  expect(request.data.request_id).toBe(run.id);
  return { run, request };
}

/** Asks for a report, applies a done result with these findings, and returns the report's id. */
async function reportWith(organizationId: string, findings: Entry[]): Promise<string> {
  const { run, request } = await askAndTake(organizationId);
  expect(await sync.applyIndexResult(doneResult(request.data, findings))).toBe("applied");
  return run.id;
}

/** Ends the report that is on the batch queue as failed, so that the organization is free again. */
async function failTheReportOnTheQueue(): Promise<void> {
  const request = await takeReport();
  expect(await sync.applyIndexResult(failedResult(request.data, "llm_failed"))).toBe("applied");
}

interface Catalog {
  org: string;
  userId: string;
  /** Two published items, and one that was never published and is in review. */
  a: FaqItemBody;
  b: FaqItemBody;
  c: FaqItemBody;
}

/** An organization of the login (an admin) with what a report compares. */
async function seedCatalog(): Promise<Catalog> {
  const org = await seedOrganization();
  const userId = await seedLogin(org, "admin");
  const a = await publishItem(org);
  const b = await publishItem(org);
  const c = await reviewItem(org);
  return { org, userId, a, b, c };
}

const byItemId = <T extends { item_id: string }>(rows: T[]): T[] =>
  [...rows].sort((x, y) => (x.item_id < y.item_id ? -1 : x.item_id > y.item_id ? 1 : 0));

const RUN_KEYS = [
  "id",
  "state",
  "error_code",
  "requested_at",
  "deadline_at",
  "finished_at",
  "requested_by",
  "published_count",
  "in_review_count",
  "in_review_left_out",
  "audited",
  "skipped",
  "groups",
  "groups_left_out",
  "findings_left_out",
  "findings_new",
  "findings_known",
  "findings_stale",
];

const FINDING_KEYS = [
  "id",
  "origin",
  "run_id",
  "type",
  "severity",
  "state",
  "explanation",
  "items",
  "fix",
  "created_at",
  "state_changed_at",
  "state_changed_by",
  "applied_version_id",
];

const NO_AUDIT: AuditSummaryBody = {
  open_findings: 0,
  open_contradictions: 0,
  last_run: null,
  queued_run_id: null,
};

// ----- Who may ask and read -----

describe("who may ask for a report and read what the auditor found", () => {
  it("a login with the role admin asks, and reads the report it asked for", async () => {
    const { org, userId } = await seedCatalog();

    const run = runOf(await askReport(org));

    expect(Object.keys(run).sort()).toEqual([...RUN_KEYS].sort());
    expect(run).toMatchObject({
      state: "queued",
      error_code: null,
      finished_at: null,
      requested_by: { type: "user", id: userId },
      published_count: 2,
      in_review_count: 1,
      in_review_left_out: 0,
      audited: null,
      skipped: null,
      groups: null,
      groups_left_out: null,
      findings_left_out: null,
      findings_new: null,
      findings_known: null,
      findings_stale: null,
    });
    // Who asked is on the request, which has fifteen minutes to be answered, by default.
    const request = await requestRow(run.id);
    expect(request).toMatchObject({
      kind: "audit",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: userId,
      item_id: null,
      version_id: null,
      result_json: null,
    });
    expect(request.deadline_at.getTime() - request.created_at.getTime()).toBe(900_000);
    expect(run.requested_at).toBe(request.created_at.toISOString());
    // The report shows the deadline of its request: until when to read it again.
    expect(run.deadline_at).toBe(request.deadline_at.toISOString());

    expect(await listRuns(org)).toEqual({
      data: [run],
      pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
    });
    expect((await summaryOf(org)).audit).toEqual({ ...NO_AUDIT, queued_run_id: run.id });
  });

  it("a login with the role operator reads the reports and the findings, and is refused the two writes", async () => {
    const { org, a, b } = await seedCatalog();
    const runId = await reportWith(org, [found([published(a), published(b)])]);
    const [finding] = await findingRows(org);
    await setLoginRole(org, "operator");

    expect((await listRuns(org)).data.map((r) => r.id)).toEqual([runId]);
    expect((await listFindings(org)).data.map((f) => f.id)).toEqual([finding!.id]);
    for (const refused of [await askReport(org), await ignoreFinding(org, finding!.id)]) {
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorOf(refused)).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "admin" },
      });
    }
    expect(await reportRows(org)).toHaveLength(1);
    expect((await findingRow(finding!.id)).state).toBe("open");
  });

  it("a role below operator, and a person without the faq module, are refused all four", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [finding] = await findingRows(org);
    const p = await partnerOwning(org);
    const outside = await personOf(p, org, "owner", ["agenda"]);
    await setLoginRole(org, "professional_viewer");

    for (const headers of [login(org), bearer(outside.token)]) {
      const responses = [
        await call("GET", orgUrl(org, RUNS), headers),
        await call("GET", orgUrl(org, FINDINGS), headers),
        await write("POST", orgUrl(org, RUNS), headers),
        await write("POST", orgUrl(org, ignorePath(finding!.id)), headers),
      ];
      for (const res of responses) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
      }
    }
    expect(await reportRows(org)).toHaveLength(1);
    expect((await findingRow(finding!.id)).state).toBe("open");
  });

  it("a partner key asks and reads; a partner's person by its role; each is recorded as who it is", async () => {
    const { org } = await seedCatalog();
    const p = await partnerOwning(org);
    const admin = await personOf(p, org, "admin", ["faq"]);
    const operator = await personOf(p, org, "operator", ["faq"]);

    const byKey = runOf(await askReport(org, bearer(p.key)));
    expect(byKey.requested_by).toEqual({ type: "partner", id: p.partnerId });
    expect(await requestRow(byKey.id)).toMatchObject({
      kind: "audit",
      requested_by_type: "partner",
      requested_by_id: p.partnerId,
    });
    await failTheReportOnTheQueue();

    const byPerson = runOf(await askReport(org, bearer(admin.token)));
    expect(byPerson.requested_by).toEqual({ type: "partner_person", id: admin.personId });
    expect(await requestRow(byPerson.id)).toMatchObject({
      requested_by_type: "partner_person",
      requested_by_id: admin.personId,
    });
    await failTheReportOnTheQueue();

    // The person with the role operator reads, and asks for nothing.
    expect((await listRuns(org, "", bearer(operator.token))).data.map((r) => r.id)).toEqual([
      byPerson.id,
      byKey.id,
    ]);
    expect((await listFindings(org, "", bearer(operator.token))).data).toEqual([]);
    const refused = await askReport(org, bearer(operator.token));
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused)).toMatchObject({ details: { required_role: "admin" } });
    expect((await listRuns(org, "", bearer(p.key))).pagination.total).toBe(2);
  });

  it("another tenant sees nothing of it, and is refused with 404 on a finding", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [finding] = await findingRows(org);
    const other = await seedOrganization();
    const p = await partnerOwning(other);
    const key = bearer(p.key);

    // In its own organization: no report, no finding, nothing in the summary.
    expect((await listRuns(other, "", key)).data).toEqual([]);
    expect((await listFindings(other, "", key)).data).toEqual([]);
    expect((await listFindings(other, `?item_id=${a.id}`, key)).data).toEqual([]);
    expect((await summaryOf(other, key)).audit).toEqual(NO_AUDIT);

    // The finding of the other tenant, under its own organization: the same
    // 404 as for a finding that does not exist.
    const foreign = await write("POST", orgUrl(other, ignorePath(finding!.id)), key);
    const missing = await write("POST", orgUrl(other, ignorePath(newId())), key);
    for (const res of [foreign, missing]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "FAQ audit finding" },
      });
    }
    // The staff is told the same under that organization.
    const asStaff = await call("POST", staffUrl(other, ignorePath(finding!.id)), staff("admin"), {
      reason: REASON,
    });
    expect(asStaff.statusCode, asStaff.body).toBe(404);

    // And the other tenant's organization itself is not reached with this key.
    const responses = [
      await call("GET", orgUrl(org, RUNS), key),
      await call("GET", orgUrl(org, FINDINGS), key),
      await write("POST", orgUrl(org, RUNS), key),
      await write("POST", orgUrl(org, ignorePath(finding!.id)), key),
    ];
    for (const res of responses) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
    }
    expect((await findingRow(finding!.id)).state).toBe("open");
    expect(await reportRows(other)).toHaveLength(0);
  });

  it("asking needs its Idempotency-Key, and a repeated key answers the same report", async () => {
    const { org } = await seedCatalog();

    const withoutKey = await call("POST", orgUrl(org, RUNS), login(org));
    expect(withoutKey.statusCode, withoutKey.body).toBe(400);
    expect(await reportRows(org)).toHaveLength(0);

    const headers = { ...login(org), "idempotency-key": `test-${newId()}` };
    const first = runOf(await call("POST", orgUrl(org, RUNS), headers));
    const again = runOf(await call("POST", orgUrl(org, RUNS), headers));
    expect(again).toEqual(first);
    expect(await reportRows(org)).toHaveLength(1);
    expect(await takeBatch()).toHaveLength(1);
  });

  describe("staff", () => {
    it("admin and support ask with no reason; the three roles read; the observer is refused the two writes", async () => {
      const org = await seedOrganization();
      const a = await publishItemAsStaff(org);
      const b = await publishItemAsStaff(org);

      const byAdmin = runOf(await askReportAsStaff(org, "admin"));
      expect(byAdmin.requested_by).toEqual({ type: "staff", id: staffIds.admin });
      expect(await requestRow(byAdmin.id)).toMatchObject({
        kind: "audit",
        state: "queued",
        requested_by_type: "staff",
        requested_by_id: staffIds.admin,
      });
      const request = await takeReport();
      expect(
        await sync.applyIndexResult(
          doneResult(request.data, [found([published(a), published(b)])]),
        ),
      ).toBe("applied");
      // With an empty body, as with none.
      const bySupport = runOf(await call("POST", staffUrl(org, RUNS), staff("support"), {}));
      expect(bySupport.requested_by).toEqual({ type: "staff", id: staffIds.support });
      const [finding] = await findingRows(org);

      for (const role of ["admin", "support", "observer"] as const) {
        const listed = await call("GET", staffUrl(org, RUNS), staff(role));
        expect(listed.statusCode, `${role}: ${listed.body}`).toBe(200);
        expect((listed.json() as AuditRunPageBody).data.map((r) => r.id)).toEqual([
          bySupport.id,
          byAdmin.id,
        ]);
        const read = await call("GET", staffUrl(org, FINDINGS), staff(role));
        expect(read.statusCode, `${role}: ${read.body}`).toBe(200);
        expect((read.json() as FindingPageBody).data.map((f) => f.id)).toEqual([finding!.id]);
      }

      for (const refused of [
        await askReportAsStaff(org, "observer"),
        await call("POST", staffUrl(org, ignorePath(finding!.id)), staff("observer"), {
          reason: REASON,
        }),
      ]) {
        expect(refused.statusCode, refused.body).toBe(403);
        expect(errorOf(refused).code).toBe("FORBIDDEN");
      }
      expect(await reportRows(org)).toHaveLength(2);
      expect((await findingRow(finding!.id)).state).toBe("open");
      // Asking is recorded in no audit event, by the staff or by anyone: only
      // the findings that were written are.
      expect((await auditEvents(org)).map((e) => e.action)).toEqual([
        "faq.audit_findings_reported",
      ]);
    });

    it("a reason is refused on a report as any unknown field, and required to set a finding aside", async () => {
      const org = await seedOrganization();
      const a = await publishItemAsStaff(org);
      const b = await publishItemAsStaff(org);

      for (const body of [{ reason: REASON }, { items: [a.id] }]) {
        const res = await call("POST", staffUrl(org, RUNS), staff("admin"), body);
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      expect(await reportRows(org)).toHaveLength(0);

      runOf(await askReportAsStaff(org));
      const request = await takeReport();
      await sync.applyIndexResult(doneResult(request.data, [found([published(a), published(b)])]));
      const [finding] = await findingRows(org);

      for (const body of [undefined, {}, { reason: "   " }]) {
        const res = await call(
          "POST",
          staffUrl(org, ignorePath(finding!.id)),
          staff("admin"),
          body,
        );
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
        expect(errorOf(res).code).toBe("INVALID_INPUT");
      }
      expect((await findingRow(finding!.id)).state).toBe("open");

      const ignored = findingOf(
        await call("POST", staffUrl(org, ignorePath(finding!.id)), staff("support"), {
          reason: REASON,
        }),
      );
      expect(ignored).toMatchObject({
        id: finding!.id,
        state: "ignored",
        state_changed_by: { type: "staff", id: staffIds.support },
      });
      // Recorded with the action prefixed `staff.`, the staff account and the reason.
      const events = await auditEvents(org);
      expect(events[1]).toMatchObject({
        entity_type: "faq_audit_finding",
        entity_id: finding!.id,
        action: "staff.faq.audit_finding_ignored",
        actor_type: "user",
        actor_id: null,
        reason_text: REASON,
        before_json: { state: "open" },
      });
      expect(events[1]!.after_json).toEqual({
        state: "ignored",
        actor_staff_id: staffIds.support,
      });
    });

    it("a disabled organization is read, and refused the two writes; one that does not exist answers 404", async () => {
      const org = await seedOrganization();
      const a = await publishItemAsStaff(org);
      const b = await publishItemAsStaff(org);
      runOf(await askReportAsStaff(org));
      const request = await takeReport();
      await sync.applyIndexResult(doneResult(request.data, [found([published(a), published(b)])]));
      const [finding] = await findingRows(org);
      await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

      for (const role of ["admin", "support", "observer"] as const) {
        for (const path of [RUNS, FINDINGS]) {
          const read = await call("GET", staffUrl(org, path), staff(role));
          expect(read.statusCode, read.body).toBe(200);
        }
      }
      for (const refused of [
        await askReportAsStaff(org),
        await call("POST", staffUrl(org, ignorePath(finding!.id)), staff("admin"), {
          reason: REASON,
        }),
      ]) {
        expect(refused.statusCode, refused.body).toBe(403);
        expect(errorOf(refused).code).toBe("ORGANIZATION_DISABLED");
      }

      const unknown = newId();
      const responses = [
        await call("GET", staffUrl(unknown, RUNS), staff("admin")),
        await call("GET", staffUrl(unknown, FINDINGS), staff("admin")),
        await askReportAsStaff(unknown),
      ];
      for (const res of responses) {
        expect(res.statusCode, res.body).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
      await pool.query(`UPDATE organizations SET status = 'active' WHERE id = $1`, [org]);
    });
  });
});

// ----- Asking for a report -----

describe("asking for a report", () => {
  it("writes the request and the report, and puts its job on the batch queue with exactly what is compared", async () => {
    const org = await seedOrganization("en-GB");
    const userId = await seedLogin(org, "admin");
    // Published, and nothing else.
    const plain = await publishItem(org);
    // Published, with a change in review: it enters as it is published.
    const changing = await publishItem(org);
    const changed = await transition(
      org,
      await saveItem(org, changing, { answer: `Another answer. ${CONTENT}` }),
      "submit",
    );
    // Never published, in review: with their text, the one submitted last first.
    const first = await reviewItem(
      org,
      texts({ answer: null, keywords: ["cards"], category: "Payment", sensitive: true }),
    );
    const second = await reviewItem(org, texts({ keywords: [], sensitive: false }));
    // A draft never published, and an archived item: not audited.
    const draft = await createItem(org);
    const archived = await transition(org, await publishItem(org), "archive");

    const run = runOf(await askReport(org));

    expect(run).toMatchObject({
      requested_by: { type: "user", id: userId },
      published_count: 2,
      in_review_count: 2,
      in_review_left_out: 0,
    });
    // The request and the report: the same id, and nothing of the items.
    expect(await requestRows(org)).toHaveLength(1);
    expect(await requestRow(run.id)).toMatchObject({
      id: run.id,
      organization_id: org,
      kind: "audit",
      state: "queued",
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      finished_at: null,
    });
    expect(await reportRow(run.id)).toMatchObject({
      id: run.id,
      organization_id: org,
      published_count: 2,
      in_review_count: 2,
      in_review_left_out: 0,
      audited: null,
      skipped: null,
      groups: null,
      groups_left_out: null,
      findings_left_out: null,
      findings_new: null,
      findings_known: null,
      findings_stale: null,
    });

    // The job: on the batch queue, the report's id as its id, tried once, kept one hour.
    const queued = await takeReport();
    expect(queued.jobId).toBe(run.id);
    expect(queued.opts).toMatchObject({
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    expect(queued.data).toMatchObject({
      request_id: run.id,
      organization_id: org,
      kind: "ai.audit",
    });
    // Not on the queue of the short requests.
    const short = await requests.getJobs(["waiting", "delayed", "prioritized"], 0, -1, true);
    expect(short.filter((job) => job.name.startsWith("ai."))).toEqual([]);

    const payload = payloadOf(queued);
    const inReview = (item: FaqItemBody) => ({
      item_id: item.id,
      version_id: item.pending!.id,
      question: item.pending!.question,
      answer: item.pending!.answer,
      keywords: item.pending!.keywords,
      category: item.pending!.category,
      sensitive: item.pending!.sensitive,
    });
    expect(payload).toEqual({
      locale: "en-GB",
      // By the item's id, each at its published version.
      published: byItemId([published(plain), published(changed)]),
      in_review: [inReview(second), inReview(first)],
    });
    // The whole text of a version in review: no answer yet, its keywords, its category, the mark.
    expect(payload.in_review[1]).toMatchObject({ answer: null, sensitive: true });
    expect(payload.in_review[1]!.keywords).toHaveLength(1);
    expect(payload.in_review[1]!.category).not.toBeNull();
    expect(payload.in_review[0]).toMatchObject({ keywords: [], category: null, sensitive: false });
    expect(payload.in_review[0]!.answer).toContain(CONTENT);
    // The change in review of the published item is not what is compared.
    expect(changed.pending).not.toBeNull();
    expect(JSON.stringify(payload)).not.toContain(changed.pending!.id);
    expect(JSON.stringify(payload)).not.toContain("Another answer.");
    for (const left of [draft, archived]) {
      expect(JSON.stringify(payload)).not.toContain(left.id);
    }

    // Asking is recorded in no audit event: the report is the record.
    expect(await auditEvents(org)).toEqual([]);
  });

  it("takes no field: not its items, not a reason", async () => {
    const { org, a } = await seedCatalog();
    for (const body of [{ items: [a.id] }, { published: [] }, { reason: REASON }]) {
      const res = await write("POST", orgUrl(org, RUNS), login(org), body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await reportRows(org)).toHaveLength(0);
    // With an empty body, as with none.
    runOf(await write("POST", orgUrl(org, RUNS), login(org), {}));
  });

  describe("the refusals", () => {
    it("with the requests turned off: 503 FAQ_AI_DISABLED on both sides, and nothing is written", async () => {
      const { org } = await seedCatalog();
      configure("FAQ_AI_ENABLED", "false");

      for (const res of [await askReport(org), await askReportAsStaff(org)]) {
        expect(res.statusCode, res.body).toBe(503);
        expect(errorOf(res).code).toBe("FAQ_AI_DISABLED");
      }
      expect(await requestRows(org)).toHaveLength(0);
      expect(await reportRows(org)).toHaveLength(0);
      expect(await takeBatch()).toEqual([]);
    });

    it("a second report while one is queued: 409 audit_running on both sides, and no row", async () => {
      const { org } = await seedCatalog();
      const first = runOf(await askReport(org));

      for (const res of [await askReport(org), await askReportAsStaff(org)]) {
        expect(res.statusCode, res.body).toBe(409);
        const error = errorOf(res);
        expect(error.code).toBe("FAQ_INVALID_STATE");
        expect(error.details).toEqual({ action: "audit", reason: "audit_running" });
      }
      expect((await reportRows(org)).map((r) => r.id)).toEqual([first.id]);
      expect(await requestRows(org)).toHaveLength(1);
      // One job on the queue: the first one's.
      const queued = await takeReport();
      expect(queued.jobId).toBe(first.id);

      // Once it ended, whatever became of it, the organization asks again.
      expect(await sync.applyIndexResult(failedResult(queued.data, "llm_failed"))).toBe("applied");
      runOf(await askReport(org));
    });

    it("fewer than two items to compare: 409 nothing_to_compare, and no row", async () => {
      const org = await seedOrganization();
      await seedLogin(org, "admin");
      // A draft never published and an archived item are not audited.
      await createItem(org);
      await transition(org, await publishItem(org), "archive");
      await publishItem(org);

      const refused = await askReport(org);

      expect(refused.statusCode, refused.body).toBe(409);
      const error = errorOf(refused);
      expect(error.code).toBe("FAQ_INVALID_STATE");
      expect(error.details).toEqual({ action: "audit", reason: "nothing_to_compare" });
      expect(await requestRows(org)).toHaveLength(0);
      expect(await reportRows(org)).toHaveLength(0);
      expect(await takeBatch()).toEqual([]);

      // One published and one in review are two.
      await reviewItem(org);
      expect(runOf(await askReport(org))).toMatchObject({
        published_count: 1,
        in_review_count: 1,
      });
    });

    it("the limit of the day: 429 with Retry-After past it, no row, and the next day through", async () => {
      configure("FAQ_AI_AUDIT_PER_DAY", "2");
      const { org } = await seedCatalog();
      const other = await seedOrganization();
      await publishItemAsStaff(other);
      await publishItemAsStaff(other);

      // Two reports, whatever became of them.
      await reportWith(org, []);
      runOf(await askReport(org));
      await failTheReportOnTheQueue();
      const refused = await askReport(org);

      expect(refused.statusCode, refused.body).toBe(429);
      const error = errorOf(refused);
      expect(error).toMatchObject({ code: "RATE_LIMITED", details: { scope: "faq-ai-audit" } });
      const seconds = error.details!["retry_after_seconds"] as number;
      expect(Number.isInteger(seconds)).toBe(true);
      // A little less than the 24 hours since the first of the two.
      expect(seconds).toBeGreaterThan(86_000);
      expect(seconds).toBeLessThanOrEqual(86_400);
      expect(refused.headers["retry-after"]).toBe(String(seconds));
      // A refused one is not counted, and nothing of it is written or queued.
      expect(await reportRows(org)).toHaveLength(2);
      expect(await requestRows(org)).toHaveLength(2);
      expect(await takeBatch()).toEqual([]);

      // The staff is under the organization's limit too; another organization has its own count.
      const asStaff = await askReportAsStaff(org);
      expect(asStaff.statusCode, asStaff.body).toBe(429);
      expect(asStaff.headers["retry-after"]).toBeDefined();
      runOf(await askReportAsStaff(other));
      await takeBatch();

      // A day later the two have left the window.
      await pool.query(
        `UPDATE faq_ai_requests SET created_at = created_at - interval '24 hours 1 second'
          WHERE organization_id = $1 AND kind = 'audit'`,
        [org],
      );
      runOf(await askReport(org));
      expect(await reportRows(org)).toHaveLength(3);
    });
  });
});

// ----- The result -----

describe("the result of a report", () => {
  it("done: the findings are written and read with the question of each item, and the report takes the counts", async () => {
    const { org, a, b, c } = await seedCatalog();
    const { run, request } = await askAndTake(org);

    expect(
      await sync.applyIndexResult(
        doneResult(
          request.data,
          [
            found([published(b), published(a)], {
              type: "contradiction",
              severity: "medium",
              fix: {
                kind: "rewrite",
                item_id: a.id,
                question: FIX_QUESTION,
                answer: FIX_ANSWER,
              },
            }),
            found([published(a), pending(c)], {
              type: "overlap",
              severity: "high",
              fix: {
                kind: "merge",
                keep_item_id: c.id,
                archive_item_ids: [a.id],
                question: FIX_QUESTION,
                answer: FIX_ANSWER,
              },
            }),
            found([published(b), pending(c)], { type: "ambiguity", severity: "low" }),
          ],
          { audited: 3, skipped: 1, groups: 2, groups_left_out: 4, findings_left_out: 5 },
        ),
      ),
    ).toBe("applied");

    const counts = {
      audited: 3,
      skipped: 1,
      groups: 2,
      groups_left_out: 4,
      findings_left_out: 5,
      findings_new: 3,
      findings_known: 0,
      findings_stale: 0,
    };
    expect(await reportRow(run.id)).toMatchObject(counts);
    // The request keeps the counts, and what the model consumed; never a text.
    const closed = await requestRow(run.id);
    expect(closed).toMatchObject({
      state: "done",
      error_code: null,
      result_json: counts,
      input_tokens: USAGE.input_tokens,
      model: USAGE.model,
    });
    expect(JSON.stringify(closed)).not.toContain(CONTENT);

    // The report as the list shows it, and as the summary shows the last one.
    const [shown] = (await listRuns(org)).data;
    expect(shown).toMatchObject({
      id: run.id,
      state: "done",
      error_code: null,
      deadline_at: closed.deadline_at.toISOString(),
      finished_at: closed.finished_at!.toISOString(),
      ...counts,
    });
    expect((await summaryOf(org)).audit).toEqual({
      open_findings: 3,
      open_contradictions: 1,
      last_run: shown,
      queued_run_id: null,
    });

    // The rows: open, of the report, the items in the order they came.
    const rows = await findingRows(org);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: org,
        origin: "report",
        run_id: run.id,
        message_id: null,
        state: "open",
        explanation: EXPLANATION,
        state_changed_at: null,
        state_changed_by_type: null,
        state_changed_by_id: null,
        applied_version_id: null,
      });
    }
    const contradiction = rows.find((row) => row.type === "contradiction")!;
    expect(contradiction).toMatchObject({
      severity: "medium",
      item_ids: [b.id, a.id],
      version_ids: [b.published!.id, a.published!.id],
      // The item of a rewrite takes the text; nothing is archived.
      fix_kind: "rewrite",
      fix_item_id: a.id,
      fix_archive_item_ids: null,
      fix_question: FIX_QUESTION,
      fix_answer: FIX_ANSWER,
    });
    // The pairs in a fixed order, whatever the order they came in.
    expect(contradiction.items_key).toBe(
      [`${a.id}:${a.published!.id}`, `${b.id}:${b.published!.id}`].sort().join(","),
    );
    expect(rows.find((row) => row.type === "overlap")).toMatchObject({
      // The item a merge keeps takes the text; the others are the ones to archive.
      fix_kind: "merge",
      fix_item_id: c.id,
      fix_archive_item_ids: [a.id],
    });
    expect(rows.find((row) => row.type === "ambiguity")).toMatchObject({
      fix_kind: null,
      fix_item_id: null,
      fix_archive_item_ids: null,
      fix_question: null,
      fix_answer: null,
    });

    // The read: the most severe first, each item with the question of the
    // version that was read and its status now.
    const page = await listFindings(org);
    expect(page.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
    expect(page.data.map((f) => [f.severity, f.type])).toEqual([
      ["high", "overlap"],
      ["medium", "contradiction"],
      ["low", "ambiguity"],
    ]);
    const [overlap, read] = page.data;
    expect(Object.keys(read!).sort()).toEqual([...FINDING_KEYS].sort());
    expect(read).toEqual({
      id: contradiction.id,
      origin: "report",
      run_id: run.id,
      type: "contradiction",
      severity: "medium",
      state: "open",
      explanation: EXPLANATION,
      items: [
        {
          item_id: b.id,
          version_id: b.published!.id,
          question: b.published!.question,
          status: "published",
        },
        {
          item_id: a.id,
          version_id: a.published!.id,
          question: a.published!.question,
          status: "published",
        },
      ],
      fix: {
        kind: "rewrite",
        item_id: a.id,
        archive_item_ids: [],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
      created_at: contradiction.created_at.toISOString(),
      state_changed_at: null,
      state_changed_by: null,
      applied_version_id: null,
    });
    expect(overlap!.items).toEqual([
      {
        item_id: a.id,
        version_id: a.published!.id,
        question: a.published!.question,
        status: "published",
      },
      {
        item_id: c.id,
        version_id: c.pending!.id,
        question: c.pending!.question,
        status: "in_review",
      },
    ]);
    expect(overlap!.fix).toMatchObject({ kind: "merge", item_id: c.id, archive_item_ids: [a.id] });

    // One audit event of the organization, by the system, with the three counts and no text.
    const events = await auditEvents(org);
    expect(events).toEqual([
      {
        entity_type: "faq_audit_run",
        entity_id: run.id,
        action: "faq.audit_findings_reported",
        actor_type: "system",
        actor_id: null,
        reason_text: null,
        before_json: null,
        after_json: { findings_new: 3, findings_known: 0, findings_stale: 0 },
      },
    ]);
  });

  it("a stale finding is counted and not written: its version is no longer the one a report reads", async () => {
    const { org, a, b, c } = await seedCatalog();
    const { run, request } = await askAndTake(org);
    // While the report runs: another version of `a` is published, and `c` goes back to draft.
    const changed = await transition(
      org,
      await saveItem(org, a, { answer: `We open at eight. ${CONTENT}` }),
      "publish",
    );
    await transition(org, c, "return-to-draft");

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          found([published(a), published(b)]),
          found([published(b), pending(c)], { type: "overlap" }),
        ]),
      ),
    ).toBe("applied");

    expect(changed.published!.id).not.toBe(a.published!.id);
    expect(await findingRows(org)).toEqual([]);
    expect(await reportRow(run.id)).toMatchObject({
      findings_new: 0,
      findings_known: 0,
      findings_stale: 2,
    });
    expect((await requestRow(run.id)).state).toBe("done");
    // Nothing was written: no audit event.
    expect(await auditEvents(org)).toEqual([]);
  });

  it("a known finding is counted and not written again: against an open one, and twice in one result", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [open] = await findingRows(org);

    const { run, request } = await askAndTake(org);
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          // The same problem, worded another way, with its items the other way round.
          found([published(b), published(a)], { severity: "low" }),
          // The same items under another type are another finding, sent twice.
          found([published(a), published(b)], { type: "overlap" }),
          found([published(b), published(a)], { type: "overlap" }),
        ]),
      ),
    ).toBe("applied");

    expect(await reportRow(run.id)).toMatchObject({
      findings_new: 1,
      findings_known: 2,
      findings_stale: 0,
    });
    const rows = await findingRows(org);
    expect(rows.map((row) => row.type)).toEqual(["contradiction", "overlap"]);
    // The one that was there is as it was.
    expect(rows[0]).toEqual(open);
  });

  it("an ignored finding is not brought back by the next report", async () => {
    const { org, userId, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [written] = await findingRows(org);
    const ignored = findingOf(await ignoreFinding(org, written!.id));
    expect(ignored).toMatchObject({
      state: "ignored",
      state_changed_by: { type: "user", id: userId },
    });

    const runId = await reportWith(org, [found([published(b), published(a)])]);

    expect(await reportRow(runId)).toMatchObject({
      findings_new: 0,
      findings_known: 1,
      findings_stale: 0,
    });
    const rows = await findingRows(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: written!.id, state: "ignored" });
    expect((await summaryOf(org)).audit).toMatchObject({
      open_findings: 0,
      open_contradictions: 0,
    });
  });

  it("a finding that names an item of another organization: failed, internal, and nothing of the result is kept", async () => {
    const { org, a, b } = await seedCatalog();
    const other = await seedOrganization();
    const foreign = await publishItemAsStaff(other);
    const { run, request } = await askAndTake(org);
    logLines.length = 0;

    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [
          found([published(a), published(b)]),
          found([published(a), published(foreign)], { type: "overlap" }),
        ]),
      ),
    ).toBe("applied");

    expect(await requestRow(run.id)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result_json: null,
    });
    expect(await findingRows(org)).toEqual([]);
    expect(await findingRows(other)).toEqual([]);
    expect(await reportRow(run.id)).toMatchObject({ audited: null, findings_new: null });
    expect((await listRuns(org)).data[0]).toMatchObject({
      state: "failed",
      error_code: "internal",
    });
    expect(await auditEvents(org)).toEqual([]);
    // Said by a short code and a path, never a value.
    const logged = logLines.join("\n");
    expect(logged).toContain("unknown_item");
    expect(logged).toContain("findings.1.items.1.item_id");
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain(foreign.id);
  });

  it("a result out of the contract: failed, internal, and nothing is written; a key a later harness adds is ignored", async () => {
    const { org, a, b } = await seedCatalog();
    const broken: Array<(request: KnowledgeRequest) => Record<string, unknown>> = [
      (r) => doneResult(r, [found([published(a), published(b)])], { skipped: -1 }),
      (r) => doneResult(r, [found([published(a)])]),
      (r) => doneResult(r, [found([published(a), published(b)], { type: "duplicate" })]),
      (r) =>
        doneResult(r, [
          found([published(a), published(b)], {
            fix: {
              kind: "merge",
              keep_item_id: a.id,
              archive_item_ids: [a.id],
              question: FIX_QUESTION,
              answer: FIX_ANSWER,
            },
          }),
        ]),
    ];
    for (const build of broken) {
      const { run, request } = await askAndTake(org);
      expect(await sync.applyIndexResult(build(request.data))).toBe("applied");
      expect(await requestRow(run.id)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
      });
      expect(await findingRows(org)).toEqual([]);
    }

    const { run, request } = await askAndTake(org);
    expect(
      await sync.applyIndexResult(
        doneResult(
          request.data,
          [
            found([published(a), published(b)], {
              confidence: 0.9,
              fix: {
                kind: "rewrite",
                item_id: a.id,
                question: FIX_QUESTION,
                answer: FIX_ANSWER,
                rationale: "A later field.",
              },
            }),
          ],
          { model_notes: "A later field." },
        ),
      ),
    ).toBe("applied");
    expect((await requestRow(run.id)).state).toBe("done");
    expect(await findingRows(org)).toHaveLength(1);
    expect(JSON.stringify(await findingRows(org))).not.toContain("A later field.");
  });

  it("failed: the report shows the code, and nothing of it is written", async () => {
    const { org } = await seedCatalog();
    const { run, request } = await askAndTake(org);

    expect(await sync.applyIndexResult(failedResult(request.data, "llm_invalid_output"))).toBe(
      "applied",
    );

    expect((await listRuns(org)).data[0]).toMatchObject({
      id: run.id,
      state: "failed",
      error_code: "llm_invalid_output",
      audited: null,
      findings_new: null,
    });
    expect(await findingRows(org)).toEqual([]);
    // A report that failed is not the last report done.
    expect((await summaryOf(org)).audit).toEqual(NO_AUDIT);
  });

  it("the sweep closes a report at its deadline as failed, timeout; a result that comes late changes nothing", async () => {
    const { org, a, b } = await seedCatalog();
    const { run, request } = await askAndTake(org);

    // Not due yet: ten minutes after it was asked for.
    expect(await sync.runFaqSweep(new Date(Date.now() + 600_000))).toMatchObject({
      ai_timed_out: 0,
    });
    expect((await listRuns(org)).data[0]!.state).toBe("queued");
    // A little more than its fifteen minutes.
    const now = new Date(Date.now() + 901_000);
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 1 });

    expect((await listRuns(org)).data[0]).toMatchObject({
      id: run.id,
      state: "failed",
      error_code: "timeout",
      finished_at: now.toISOString(),
    });
    // Once is enough.
    expect(await sync.runFaqSweep(now)).toMatchObject({ ai_timed_out: 0 });

    // The result that arrives afterwards finds the report closed.
    expect(
      await sync.applyIndexResult(doneResult(request.data, [found([published(a), published(b)])])),
    ).toBe("already_closed");
    expect(await findingRows(org)).toEqual([]);
    expect((await reportRow(run.id)).findings_new).toBeNull();
    expect(await auditEvents(org)).toEqual([]);
    // And the organization may ask again.
    runOf(await askReport(org));
  });

  it("the deadline is the configured one, apart from the deadline of a short request", async () => {
    configure("FAQ_AI_AUDIT_TIMEOUT_SECONDS", "120");
    configure("FAQ_AI_REQUEST_TIMEOUT_SECONDS", "3600");
    const { org } = await seedCatalog();

    const run = runOf(await askReport(org));

    const request = await requestRow(run.id);
    expect(request.deadline_at.getTime() - request.created_at.getTime()).toBe(120_000);
    expect(run.deadline_at).toBe(request.deadline_at.toISOString());
    expect(await sync.runFaqSweep(new Date(Date.now() + 121_000))).toMatchObject({
      ai_timed_out: 1,
    });
    expect((await listRuns(org)).data[0]!.error_code).toBe("timeout");
    // The deadline stays what it was once the report failed by it.
    expect((await listRuns(org)).data[0]!.deadline_at).toBe(request.deadline_at.toISOString());
  });

  it("repeated, unknown, of another organization: concluded without effect, and nothing is applied twice", async () => {
    const { org, a, b } = await seedCatalog();
    const other = await seedOrganization();
    const { run, request } = await askAndTake(org);
    const result = doneResult(request.data, [found([published(a), published(b)])]);

    expect(await sync.applyIndexResult({ ...result, request_id: newId() })).toBe("unknown");
    expect(await sync.applyIndexResult({ ...result, organization_id: other })).toBe("unknown");
    expect((await requestRow(run.id)).state).toBe("queued");
    expect(await findingRows(org)).toEqual([]);

    expect(await sync.applyIndexResult(result)).toBe("applied");
    const after = {
      request: await requestRow(run.id),
      report: await reportRow(run.id),
      findings: await findingRows(org),
      events: await auditEvents(org),
    };
    expect(after.findings).toHaveLength(1);
    // The same result again, a different one, and a failure after the fact, change nothing.
    expect(await sync.applyIndexResult(result)).toBe("already_closed");
    expect(
      await sync.applyIndexResult(
        doneResult(request.data, [found([published(a), published(b)], { type: "overlap" })]),
      ),
    ).toBe("already_closed");
    expect(await sync.applyIndexResult(failedResult(request.data, "internal"))).toBe(
      "already_closed",
    );
    expect({
      request: await requestRow(run.id),
      report: await reportRow(run.id),
      findings: await findingRows(org),
      events: await auditEvents(org),
    }).toEqual(after);
  });
});

// ----- What makes a finding outdated -----

describe("what makes a finding outdated", () => {
  /** The finding with this id, as the list of findings shows it. */
  async function shownFinding(org: string, findingId: string): Promise<FindingBody> {
    const page = await listFindings(org, "?per_page=100");
    const shown = page.data.find((finding) => finding.id === findingId);
    expect(shown, findingId).toBeDefined();
    return shown!;
  }

  it("the publication of another version of one of its items", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [
      found([published(a), published(b)]),
      found([published(b), pending(c)], { type: "overlap" }),
    ]);
    const rows = await findingRows(org);
    const about = rows.find((row) => row.type === "contradiction")!;
    const untouched = rows.find((row) => row.type === "overlap")!;

    // A save changes nothing of what a report reads: the finding stays open.
    const saved = await saveItem(org, a, { answer: `We open at eight. ${CONTENT}` });
    expect(saved.open_findings).toBe(1);
    expect((await findingRow(about.id)).state).toBe("open");
    // Neither does sending the change to review.
    const submitted = await transition(org, saved, "submit");
    expect((await findingRow(about.id)).state).toBe("open");

    const changed = await transition(org, submitted, "publish");

    // The item answered counts what is still open.
    expect(changed.open_findings).toBe(0);
    const outdated = await findingRow(about.id);
    expect(outdated).toMatchObject({
      state: "outdated",
      state_changed_by_type: "system",
      state_changed_by_id: null,
    });
    expect(outdated.state_changed_at).not.toBeNull();
    expect(await shownFinding(org, about.id)).toMatchObject({
      state: "outdated",
      state_changed_by: { type: "system", id: null },
      // Still about the version that was read, with its question.
      items: [
        { item_id: a.id, version_id: a.published!.id, status: "published" },
        { item_id: b.id, version_id: b.published!.id, status: "published" },
      ],
    });
    // A finding that does not name the item is as it was.
    expect(await findingRow(untouched.id)).toEqual(untouched);
    expect((await readItem(org, b.id)).open_findings).toBe(1);
    // No audit event of its own: the event of the transition is its cause.
    expect((await auditEvents(org)).map((e) => e.action)).toEqual(["faq.audit_findings_reported"]);
  });

  it("the archiving of one of its items", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [
      found([published(a), published(b)]),
      found([published(a), pending(c)], { type: "overlap" }),
      found([published(b), pending(c)], { type: "ambiguity" }),
    ]);

    const archived = await transition(org, a, "archive");

    expect(archived.open_findings).toBe(0);
    const rows = await findingRows(org);
    expect(rows.map((row) => [row.type, row.state]).sort()).toEqual([
      ["ambiguity", "open"],
      ["contradiction", "outdated"],
      ["overlap", "outdated"],
    ]);
    // The item is shown as it stands now.
    const contradiction = rows.find((row) => row.type === "contradiction")!;
    expect((await shownFinding(org, contradiction.id)).items[0]).toMatchObject({
      item_id: a.id,
      status: "archived",
    });
    expect((await summaryOf(org)).audit).toMatchObject({
      open_findings: 1,
      open_contradictions: 0,
    });
  });

  it("a return to draft of the version in review it named, with the ignored findings about that version", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [
      found([published(a), pending(c)]),
      found([published(b), pending(c)], { type: "overlap" }),
      found([published(a), published(b)], { type: "ambiguity" }),
    ]);
    const rows = await findingRows(org);
    const open = rows.find((row) => row.type === "contradiction")!;
    const setAside = rows.find((row) => row.type === "overlap")!;
    const elsewhere = rows.find((row) => row.type === "ambiguity")!;
    findingOf(await ignoreFinding(org, setAside.id));
    findingOf(await ignoreFinding(org, elsewhere.id));

    const back = await transition(org, c, "return-to-draft");

    expect(back.status).toBe("draft");
    expect(back.open_findings).toBe(0);
    // Its text can change under the same id now: the open finding and the
    // ignored one about that version are both outdated, by the system.
    for (const id of [open.id, setAside.id]) {
      expect(await findingRow(id)).toMatchObject({
        state: "outdated",
        state_changed_by_type: "system",
        state_changed_by_id: null,
      });
    }
    // An ignored finding that does not name it stays ignored.
    expect((await findingRow(elsewhere.id)).state).toBe("ignored");

    // So a new report about the new text is not held back by what was ignored.
    const again = await transition(org, back, "submit");
    expect(again.pending!.id).toBe(c.pending!.id);
    const runId = await reportWith(org, [
      found([published(b), pending(again)], { type: "overlap" }),
    ]);
    expect(await reportRow(runId)).toMatchObject({ findings_new: 1, findings_known: 0 });
  });

  it("a discarded change that archives an item that was never published", async () => {
    const { org, a, c } = await seedCatalog();
    await reportWith(org, [found([published(a), pending(c)])]);
    const [about] = await findingRows(org);

    const discarded = await transition(org, c, "discard-change");

    expect(discarded.status).toBe("archived");
    expect(await findingRow(about!.id)).toMatchObject({
      state: "outdated",
      state_changed_by_type: "system",
    });
    expect((await readItem(org, a.id)).open_findings).toBe(0);
  });

  it("not when a version in review is published as it is: it keeps its id and its text", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [found([published(a), pending(c)])]);
    const [about] = await findingRows(org);

    const publishedNow = await transition(org, c, "publish");

    expect(publishedNow.published!.id).toBe(c.pending!.id);
    expect(publishedNow.open_findings).toBe(1);
    expect(await findingRow(about!.id)).toEqual(about);
    expect((await shownFinding(org, about!.id)).items[1]).toMatchObject({
      item_id: c.id,
      version_id: c.pending!.id,
      status: "published",
    });
    // Nor when a pending change of a published item is discarded, or sent back to draft.
    const changing = await transition(
      org,
      await saveItem(org, b, { answer: `Another answer. ${CONTENT}` }),
      "submit",
    );
    await reportWith(org, [found([published(b), published(publishedNow)], { type: "overlap" })]);
    const backToDraft = await transition(org, changing, "return-to-draft");
    await transition(org, backToDraft, "discard-change");
    expect((await findingRows(org)).map((row) => row.state)).toEqual(["open", "open"]);
  });

  it("only the findings of that organization: the same transition elsewhere touches nothing", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [about] = await findingRows(org);
    const other = await seedOrganization();
    const theirs = await publishItemAsStaff(other);

    itemOf(
      await call("POST", staffUrl(other, `/items/${theirs.id}/archive`), staff("admin"), {
        base_revision: theirs.revision,
        reason: REASON,
      }),
    );

    expect(await findingRow(about!.id)).toEqual(about);
  });
});

// ----- Ignoring a finding -----

describe("ignoring a finding", () => {
  it("sets it aside, with who and when, and records the change in the audit trail", async () => {
    const { org, userId, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [open] = await findingRows(org);

    const ignored = findingOf(await ignoreFinding(org, open!.id));

    expect(Object.keys(ignored).sort()).toEqual([...FINDING_KEYS].sort());
    expect(ignored).toMatchObject({
      id: open!.id,
      state: "ignored",
      state_changed_by: { type: "user", id: userId },
      items: [
        { item_id: a.id, question: a.published!.question, status: "published" },
        { item_id: b.id, question: b.published!.question, status: "published" },
      ],
    });
    const row = await findingRow(open!.id);
    expect(row).toMatchObject({
      state: "ignored",
      state_changed_by_type: "user",
      state_changed_by_id: userId,
    });
    expect(ignored.state_changed_at).toBe(row.state_changed_at!.toISOString());
    // Nothing else of it changed.
    const rest = (finding: FindingRow) => ({
      ...finding,
      state: null,
      state_changed_at: null,
      state_changed_by_type: null,
      state_changed_by_id: null,
      updated_at: null,
    });
    expect(rest(row)).toEqual(rest(open!));
    expect(row.updated_at.getTime()).toBeGreaterThanOrEqual(open!.updated_at.getTime());
    expect((await auditEvents(org))[1]).toEqual({
      entity_type: "faq_audit_finding",
      entity_id: open!.id,
      action: "faq.audit_finding_ignored",
      actor_type: "user",
      actor_id: userId,
      reason_text: null,
      before_json: { state: "open" },
      after_json: { state: "ignored" },
    });
    // The items it named have one open finding fewer.
    expect((await readItem(org, a.id)).open_findings).toBe(0);
  });

  it("a finding that is not open: 409 finding_not_open, naming its state", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [
      found([published(a), published(b)]),
      found([published(a), pending(c)], { type: "overlap" }),
    ]);
    const rows = await findingRows(org);
    const first = rows.find((row) => row.type === "contradiction")!;
    const second = rows.find((row) => row.type === "overlap")!;
    findingOf(await ignoreFinding(org, first.id));
    await transition(org, c, "return-to-draft");

    for (const [id, state] of [
      [first.id, "ignored"],
      [second.id, "outdated"],
    ] as const) {
      const refused = await ignoreFinding(org, id);
      expect(refused.statusCode, refused.body).toBe(409);
      const error = errorOf(refused);
      expect(error.code).toBe("FAQ_INVALID_STATE");
      expect(error.details).toEqual({ action: "ignore", reason: "finding_not_open", state });
    }
    // One event for the report, one for the one that was ignored.
    expect((await auditEvents(org)).map((e) => e.action)).toEqual([
      "faq.audit_findings_reported",
      "faq.audit_finding_ignored",
    ]);
  });

  it("a finding id that is no UUID is refused as an input, and the body takes no field", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [open] = await findingRows(org);

    const badId = await ignoreFinding(org, "abc");
    expect(badId.statusCode, badId.body).toBe(400);
    for (const body of [{ base_revision: 1 }, { reason: REASON }]) {
      const res = await write("POST", orgUrl(org, ignorePath(open!.id)), login(org), body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect((await findingRow(open!.id)).state).toBe("open");
    // With an empty body, as with none.
    findingOf(await write("POST", orgUrl(org, ignorePath(open!.id)), login(org), {}));
  });

  it("two people ignoring the same finding at once: one wins, the other gets the 409", async () => {
    const { org, a, b } = await seedCatalog();
    await reportWith(org, [found([published(a), published(b)])]);
    const [open] = await findingRows(org);

    const responses = await Promise.all([
      ignoreFinding(org, open!.id),
      call("POST", staffUrl(org, ignorePath(open!.id)), staff("admin"), { reason: REASON }),
    ]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    const refused = responses.find((res) => res.statusCode === 409)!;
    expect(errorOf(refused).details).toEqual({
      action: "ignore",
      reason: "finding_not_open",
      state: "ignored",
    });
    expect((await findingRow(open!.id)).state).toBe("ignored");
    // Recorded once.
    expect(
      (await auditEvents(org)).filter((e) => e.action.endsWith("faq.audit_finding_ignored")),
    ).toHaveLength(1);
  });
});

// ----- Reading the findings -----

describe("reading the findings", () => {
  it("the filters, the order and the page", async () => {
    const { org, a, b, c } = await seedCatalog();
    await reportWith(org, [
      found([published(a), published(b)], { type: "contradiction", severity: "low" }),
      found([published(a), pending(c)], { type: "overlap", severity: "high" }),
      found([published(b), pending(c)], { type: "ambiguity", severity: "medium" }),
    ]);
    // A later report: its findings are the newest.
    await reportWith(org, [
      found([published(a), published(b)], { type: "ambiguity", severity: "high" }),
    ]);
    const rows = await findingRows(org);
    const idOf = (type: string, severity: string) =>
      rows.find((row) => row.type === type && row.severity === severity)!.id;
    const lowContradiction = idOf("contradiction", "low");
    const highOverlap = idOf("overlap", "high");
    const mediumAmbiguity = idOf("ambiguity", "medium");
    const highAmbiguity = idOf("ambiguity", "high");
    findingOf(await ignoreFinding(org, lowContradiction));
    const ids = async (query: string) =>
      (await listFindings(org, query)).data.map((finding) => finding.id);

    // The most severe first, then the newest.
    expect(await ids("")).toEqual([highAmbiguity, highOverlap, mediumAmbiguity, lowContradiction]);
    expect(await ids("?state=open")).toEqual([highAmbiguity, highOverlap, mediumAmbiguity]);
    expect(await ids("?state=ignored")).toEqual([lowContradiction]);
    expect(await ids("?state=outdated")).toEqual([]);
    expect(await ids("?type=ambiguity")).toEqual([highAmbiguity, mediumAmbiguity]);
    expect(await ids("?severity=high")).toEqual([highAmbiguity, highOverlap]);
    expect(await ids("?origin=report")).toHaveLength(4);
    expect(await ids("?origin=chat")).toEqual([]);
    // The findings that name an item, wherever the finding names it.
    expect(await ids(`?item_id=${c.id}`)).toEqual([highOverlap, mediumAmbiguity]);
    expect(await ids(`?item_id=${b.id}&state=open&severity=high`)).toEqual([highAmbiguity]);
    expect(await ids(`?item_id=${newId()}`)).toEqual([]);

    const page = await listFindings(org, "?page=2&per_page=3");
    expect(page.data.map((finding) => finding.id)).toEqual([lowContradiction]);
    expect(page.pagination).toEqual({ page: 2, per_page: 3, total: 4, total_pages: 2 });

    for (const query of [
      "?state=closed",
      "?type=duplicate",
      "?severity=critical",
      "?item_id=abc",
    ]) {
      const res = await call("GET", orgUrl(org, `${FINDINGS}${query}`), login(org));
      expect(res.statusCode, query).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
  });

  it("the list of reports: the newest first, by page", async () => {
    const { org } = await seedCatalog();
    const first = await reportWith(org, []);
    const second = await reportWith(org, []);
    const third = runOf(await askReport(org)).id;

    expect((await listRuns(org)).data.map((r) => r.id)).toEqual([third, second, first]);
    const page = await listRuns(org, "?page=2&per_page=2");
    expect(page.data.map((r) => r.id)).toEqual([first]);
    expect(page.pagination).toEqual({ page: 2, per_page: 2, total: 3, total_pages: 2 });
    // The last one done, and the one on its way.
    expect((await summaryOf(org)).audit).toMatchObject({
      last_run: { id: second, state: "done", findings_new: 0 },
      queued_run_id: third,
    });
  });

  it("a report is not read as a request: its id answers 404 there", async () => {
    const { org } = await seedCatalog();
    const run = runOf(await askReport(org));

    const res = await call("GET", orgUrl(org, `/ai/requests/${run.id}`), login(org));

    expect(res.statusCode, res.body).toBe(404);
    expect(errorOf(res).code).toBe("NOT_FOUND");
  });
});

// ----- Validated, the summary and the item -----

describe("validated, the summary and the item", () => {
  it("an item validated as consistent is not counted while an open contradiction names it", async () => {
    const { org, a, b, c } = await seedCatalog();
    await seedConsistent(a);
    await seedConsistent(b);
    const validated = async () => (await summaryOf(org)).validated;
    expect(await validated()).toBe(2);

    // An overlap, or an ambiguity, takes nothing out.
    await reportWith(org, [
      found([published(a), published(b)], { type: "overlap" }),
      found([published(a), published(b)], { type: "ambiguity" }),
    ]);
    expect(await validated()).toBe(2);

    // A contradiction takes out the validated items it names: `a`, and not `b`.
    await reportWith(org, [found([published(a), pending(c)])]);
    expect(await validated()).toBe(1);
    expect((await summaryOf(org)).audit).toMatchObject({
      open_findings: 3,
      open_contradictions: 1,
    });

    // Once the contradiction is not open any more, the item counts again.
    const contradiction = (await findingRows(org)).find((row) => row.type === "contradiction")!;
    findingOf(await ignoreFinding(org, contradiction.id));
    expect(await validated()).toBe(2);
    expect((await summaryOf(org)).audit).toMatchObject({
      open_findings: 2,
      open_contradictions: 0,
    });
  });

  it("two contradictions about one item do not count it out twice, and the staff reads the same summary", async () => {
    const { org, a, b, c } = await seedCatalog();
    await seedConsistent(a);
    await seedConsistent(b);
    await reportWith(org, [found([published(a), published(b)]), found([published(a), pending(c)])]);

    const summary = await summaryOf(org);

    expect(summary).toMatchObject({ published: 2, validated: 0 });
    expect(summary.audit).toMatchObject({ open_findings: 2, open_contradictions: 2 });
    expect(await summaryOf(org, staff("observer"), staffUrl)).toEqual(summary);
  });

  it("an item and its line of the list count the open findings that name them", async () => {
    const { org, a, b, c } = await seedCatalog();
    const lone = await publishItem(org);
    expect((await readItem(org, a.id)).open_findings).toBe(0);
    await reportWith(org, [
      found([published(a), published(b)]),
      found([published(a), pending(c)], { type: "overlap" }),
      found([published(b), published(a), pending(c)], { type: "ambiguity" }),
    ]);
    const revisionBefore = (await readItem(org, a.id)).revision;

    const counts = async () =>
      Object.fromEntries((await listItems(org)).data.map((row) => [row.id, row.open_findings]));
    expect(await counts()).toEqual({ [a.id]: 3, [b.id]: 2, [c.id]: 2, [lone.id]: 0 });
    for (const [item, expected] of [
      [a, 3],
      [b, 2],
      [c, 2],
      [lone, 0],
    ] as const) {
      expect((await readItem(org, item.id)).open_findings, item.id).toBe(expected);
    }
    // Counting them is not a write to the item.
    expect((await readItem(org, a.id)).revision).toBe(revisionBefore);

    // An ignored finding is not counted, on the item or on its line.
    const overlap = (await findingRows(org)).find((row) => row.type === "overlap")!;
    findingOf(await ignoreFinding(org, overlap.id));
    expect(await counts()).toEqual({ [a.id]: 2, [b.id]: 2, [c.id]: 1, [lone.id]: 0 });
    // The filters and the page of the list are as they were.
    const page = await listItems(org, "?status=in_review");
    expect(page.data).toEqual([expect.objectContaining({ id: c.id, open_findings: 1 })]);
    expect(page.pagination.total).toBe(1);
  });
});

// ----- No text where it does not belong -----

describe("the texts of a report", () => {
  it("go to the job and to the rows of the findings: never to a log line, an error, a report or a request row", async () => {
    const { org, a, b, c } = await seedCatalog();
    const other = await seedOrganization();
    const foreign = await publishItemAsStaff(other);
    logLines.length = 0;

    // Asked, refused while it runs, and applied.
    const first = await askAndTake(org);
    // The job is where the text of the items in review goes.
    expect(JSON.stringify(first.request.data)).toContain(c.pending!.question);
    const refused = await askReport(org);
    expect(refused.body).not.toContain(CONTENT);
    await sync.applyIndexResult(
      doneResult(first.request.data, [
        found([published(a), published(b)], {
          fix: { kind: "rewrite", item_id: a.id, question: FIX_QUESTION, answer: FIX_ANSWER },
        }),
        found([published(a), pending(c)], { type: "overlap" }),
      ]),
    );
    // Results without effect, one out of the contract, one of another
    // organization's item, one that failed, and the deadline.
    await sync.applyIndexResult(
      doneResult(first.request.data, [found([published(a), pending(c)])]),
    );
    const second = await askAndTake(org);
    await sync.applyIndexResult(doneResult(second.request.data, [found([published(a)])]));
    const third = await askAndTake(org);
    await sync.applyIndexResult(
      doneResult(third.request.data, [found([published(a), published(foreign)])]),
    );
    const fourth = await askAndTake(org);
    await sync.applyIndexResult(failedResult(fourth.request.data, "llm_failed"));
    runOf(await askReport(org));
    await sync.runFaqSweep(new Date(Date.now() + 901_000));
    // An ignore, a refused one, and what makes a finding outdated.
    const rows = await findingRows(org);
    findingOf(await ignoreFinding(org, rows[0]!.id));
    const again = await ignoreFinding(org, rows[0]!.id);
    expect(again.body).not.toContain(CONTENT);
    await transition(org, c, "return-to-draft");
    // The reads, with their texts.
    const read = await listFindings(org);
    expect(JSON.stringify(read)).toContain(EXPLANATION);
    expect(JSON.stringify(read)).toContain(FIX_ANSWER);
    await listRuns(org);
    await summaryOf(org);

    // The explanations and the fixes are the organization's content: on the rows of the findings.
    expect(JSON.stringify(await findingRows(org))).toContain(CONTENT);
    // No request row carries a text, whatever became of the report; nor does a report's own row.
    const requestsOf = await requestRows(org);
    expect(requestsOf.map((row) => row.state).sort()).toEqual([
      "done",
      "failed",
      "failed",
      "failed",
      "failed",
    ]);
    expect(requestsOf.every((row) => row.kind === "audit")).toBe(true);
    expect(JSON.stringify(requestsOf)).not.toContain(CONTENT);
    expect(JSON.stringify(await reportRows(org))).not.toContain(CONTENT);
    // The audit events of the auditor carry counts and states, never a text.
    expect(JSON.stringify(await auditEvents(org))).not.toContain(CONTENT);
    // No log line carries a text.
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(CONTENT);
    expect(logged).not.toContain("Example question");
    expect(logged).not.toContain("different opening hours");
    // What is logged of a report is ids, states, counts and tokens.
    expect(logged).toContain(first.run.id);
    expect(logged).toContain("findings_new");
  });
});
