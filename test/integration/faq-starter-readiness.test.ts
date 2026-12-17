/**
 * Integration test — an organization and the starter sets of the platform,
 * and the "FAQ ready" reading, over HTTP:
 *
 *   GET  …/faq/starter-sets                  (organization and staff)
 *   POST …/faq/starter-sets/{set_id}/apply   (organization and staff)
 *   GET  …/faq/readiness                     (organization and staff)
 *
 * The sets are created and changed through the staff routes of the sets
 * themselves (`/api/v1/staff/faq-starter-sets`).
 *
 * The list: the active sets only, the ones of the organization's niche
 * first (trimmed, ignoring case), then by name; an organization of no
 * listed niche gets them by name, none suggested; the staff role that only
 * reads reads it. Applying: by a login admin, a partner key, a partner's
 * person with the admin role and a staff admin (with a reason, required);
 * the operator, the person with the operator role and the staff observer
 * refused; any active set applies to any organization; an unknown or
 * inactive set is 404; the items become drafts of origin `preset` with the
 * set's fields, in position order; a question the organization already has
 * is skipped; applying twice creates nothing; the ceiling refuses it all;
 * one audit event; the set does not change, and changing it later changes
 * nothing of what was received. Readiness: from no to yes and back, criterion
 * by criterion; a reading writes nothing.
 *
 * With the three kinds of caller made the real way, as in
 * test/integration/faq-routes.test.ts: a Bevox login through its test seam
 * (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true), a partner's person with an access token
 * obtained by a grant and its redeem, and a partner key issued at run time.
 * Staff accounts log in through the staff session route. No key or token is
 * written in this file; the secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every FAQ row, starter set, audit event,
 * user and partner row is removed and the environment restored. A
 * publication puts a request on the knowledge queue of this Redis, which
 * nobody consumes: the item stays `pending` until the case marks it indexed,
 * as the result of the harness would. Test questions, their last results and
 * the findings of the auditor are planted in their tables.
 *
 * Fixtures are an invented bakery.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-starter-readiness.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Service from "@/modules/partners/service.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const LOGIN_CLERK_USER = "test_clerk_user";
const REASON = "Start the bakery's FAQ";
const UNKNOWN_SET = "01890a5d-ac96-774b-bcce-b302099abf00";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "FAQ_MAX_ITEMS_PER_ORGANIZATION",
  "FAQ_IMPORT_MAX_ITEMS",
  "FAQ_INDEX_ENABLED",
  "FAQ_EVALUATION_MIN_QUESTIONS",
  "FAQ_EVALUATION_MAX_QUESTIONS",
  "FAQ_READINESS_MIN_PASS_RATE",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
] as const;

type StaffRole = "admin" | "support" | "observer";

const SUNDAY = {
  question: "Do you open on Sundays?",
  answer: "Yes, from seven to noon.",
  category: "Hours",
  keywords: ["sunday", "hours"],
  sensitive: false,
};
const CROISSANT = { question: "Do you sell croissants?", answer: "Every morning." };
const GLUTEN = {
  question: "Do you have gluten-free bread?",
  answer: "On Fridays, by order.",
  sensitive: true,
};

interface SetEntry {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  item_count: number;
  suggested: boolean;
}
interface ApplyResult {
  created: number;
  skipped: number;
  lines: Array<{ position: number; outcome: string; item_id: string | null }>;
}
interface Criterion {
  key: string;
  passed: boolean;
  value: number | null;
  required: number;
}
interface Reading {
  ready: boolean;
  criteria: Criterion[];
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof Service;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

const tokens: Record<StaffRole, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<StaffRole, string> = { admin: "", support: "", observer: "" };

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
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  partners = await import("@/modules/partners/service.js");
  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  const hash = await hashStaffPassword(PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    staffIds[role] = uuidv7();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [staffIds[role], email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    tokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_evaluation_questions`);
  await pool.query(`DELETE FROM faq_evaluation_state`);
  await pool.query(`DELETE FROM faq_audit_findings`);
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
  await pool.query(`DELETE FROM faq_starter_set_changes`);
  await pool.query(`DELETE FROM faq_starter_set_items`);
  await pool.query(`DELETE FROM faq_starter_sets`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM users`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM embed_grants`);
  await pool.query(`DELETE FROM partner_people`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  setEnv();
  resetEnvCache();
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
  // A complete set of test questions is three here, so a case can plant one.
  process.env.FAQ_EVALUATION_MIN_QUESTIONS = "3";
}

/** Changes the environment for the rest of the case; `afterEach` puts it back. */
function useEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  resetEnvCache();
}

async function seedOrganization(niche = " Bakery "): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Bakery','Example Bakery',$2,'America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, niche],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** The `users` row of the test login, with the role under test. */
async function seedLogin(organizationId: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, organization_id, name, role, status, clerk_user_id)
     VALUES ($1,$2,'Test User',$3,'active',$4)`,
    [newId(), organizationId, role, LOGIN_CLERK_USER],
  );
}

interface PartnerSetup {
  partnerId: string;
  key: string;
}

async function partnerOwning(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await partners.linkOrganization(partner.id, id, CLI);
  return { partnerId: partner.id, key: issued.key };
}

/** A person of the partner, with an access token obtained by a grant and its redeem. */
async function personToken(p: PartnerSetup, organizationId: string, role: string): Promise<string> {
  const grant = await app.inject({
    method: "POST",
    url: "/api/v1/partner/embed-grants",
    headers: bearer(p.key),
    payload: {
      organization_id: organizationId,
      person: { external_id: `person-${role}`, name: "Test Person", role },
      modules: ["faq"],
      delivery: "direct",
    },
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await app.inject({
    method: "POST",
    url: "/api/v1/embed/grants/redeem",
    headers: bearer(EMBED_SERVICE_SECRET),
    payload: { code },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  return (redeem.json() as { access_token: string }).access_token;
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const staff = (role: StaffRole) => bearer(tokens[role]);
const idem = () => ({ "idempotency-key": `test-${newId()}` });

const orgUrl = (organizationId: string, path: string) =>
  `/api/v1/organizations/${organizationId}/faq${path}`;
const staffUrl = (organizationId: string, path: string) =>
  `/api/v1/staff/organizations/${organizationId}/faq${path}`;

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

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as ErrorBody).error.code;
}

/** Creates a starter set through the staff route; returns its id. */
async function createSet(
  name: string,
  niche: string,
  items: unknown[] = [SUNDAY, CROISSANT, GLUTEN],
): Promise<string> {
  const res = await call("POST", "/api/v1/staff/faq-starter-sets", staff("admin"), {
    reason: "A set for the tests",
    name,
    niche,
    language: "pt-BR",
    items,
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

/** Changes a starter set through the staff route. */
async function changeSet(id: string, patch: Record<string, unknown>): Promise<void> {
  const read = await call("GET", `/api/v1/staff/faq-starter-sets/${id}`, staff("admin"));
  const { revision } = read.json() as { revision: number };
  const res = await call("PATCH", `/api/v1/staff/faq-starter-sets/${id}`, staff("admin"), {
    reason: "Change the set",
    base_revision: revision,
    ...patch,
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** Applies a set as an organization caller (with an Idempotency-Key). */
function applyAs(
  organizationId: string,
  setId: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return call(
    "POST",
    orgUrl(organizationId, `/starter-sets/${setId}/apply`),
    { ...headers, ...idem() },
    payload,
  );
}

function applied(res: LightMyRequestResponse): ApplyResult {
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ApplyResult;
}

interface StoredItem {
  id: string;
  source: string;
  created_by_type: string;
  created_by_id: string | null;
  number: number;
  state: string;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

/** Every item of the organization with its versions, oldest first. */
async function storedItems(organizationId: string): Promise<StoredItem[]> {
  const res = await pool.query<StoredItem>(
    `SELECT i.id, i.source, i.created_by_type, i.created_by_id, v.number, v.state, v.question,
            v.answer, v.category, v.keywords, v.sensitive
       FROM faq_items i
       JOIN faq_item_versions v ON v.item_id = i.id
      WHERE i.organization_id = $1
      ORDER BY i.id, v.number`,
    [organizationId],
  );
  return res.rows;
}

interface AuditRow {
  entity_type: string;
  entity_id: string | null;
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  after_json: Record<string, unknown> | null;
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT entity_type, entity_id, action, actor_type, actor_id, reason_text, after_json
       FROM audit_events
      WHERE organization_id = $1
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function readiness(
  organizationId: string,
  headers: Record<string, string> = login(organizationId),
): Promise<Reading> {
  const res = await call("GET", orgUrl(organizationId, "/readiness"), headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Reading;
}

/** The criteria as `key: passed/value`, for short assertions. */
function summaryOf(reading: Reading): Record<string, [boolean, number | null]> {
  return Object.fromEntries(reading.criteria.map((c) => [c.key, [c.passed, c.value]]));
}

/** Marks every published item as held by the search copy at its published version. */
async function markIndexed(organizationId: string): Promise<void> {
  await pool.query(
    `UPDATE faq_items i
        SET index_state = 'indexed', index_request_id = NULL, index_error = NULL,
            indexed_at = now(),
            indexed_version_id = (SELECT v.id FROM faq_item_versions v
                                   WHERE v.item_id = i.id AND v.state = 'published')
      WHERE i.organization_id = $1 AND i.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM faq_item_versions v
                     WHERE v.item_id = i.id AND v.state = 'published')`,
    [organizationId],
  );
}

/** Plants test questions in use that expect a handoff, with no last result. */
async function plantQuestions(organizationId: string, texts: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const text of texts) {
    const id = newId();
    await pool.query(
      `INSERT INTO faq_evaluation_questions
         (id, organization_id, text, text_key, expectation, origin, active, created_by_type)
       VALUES ($1,$2,$3,lower($3),'handoff','manual',true,'system')`,
      [id, organizationId, text],
    );
    ids.push(id);
  }
  return ids;
}

/**
 * Stores the results of a full round over what is published now: each
 * question in use gets a last result, passed or not, and the organization's
 * state says the results are of its current content.
 */
async function storeFullRound(organizationId: string, failedIds: string[] = []): Promise<void> {
  const run = newId();
  await pool.query(
    `UPDATE faq_evaluation_questions
        SET last_run_id = $2, last_passed = NOT (id = ANY($3::uuid[])),
            last_outcome = 'handoff', last_evaluated_at = now()
      WHERE organization_id = $1 AND active`,
    [organizationId, run, failedIds],
  );
  await pool.query(
    `INSERT INTO faq_evaluation_state (organization_id, content_version, results_content_version,
                                       results_run_id)
     VALUES ($1, 0, 0, $2)
     ON CONFLICT (organization_id)
     DO UPDATE SET results_content_version = faq_evaluation_state.content_version,
                   results_run_id = EXCLUDED.results_run_id`,
    [organizationId, run],
  );
}

/** Plants an open finding of the auditor between the first two items. */
async function plantFinding(
  organizationId: string,
  type: string,
  severity: string,
): Promise<string> {
  const res = await pool.query<{ id: string; version_id: string }>(
    `SELECT i.id, v.id AS version_id
       FROM faq_items i JOIN faq_item_versions v ON v.item_id = i.id AND v.state = 'published'
      WHERE i.organization_id = $1
      ORDER BY i.id
      LIMIT 2`,
    [organizationId],
  );
  const [a, b] = res.rows;
  const id = newId();
  await pool.query(
    `INSERT INTO faq_audit_findings
       (id, organization_id, origin, type, severity, explanation, item_ids, version_ids, items_key)
     VALUES ($1,$2,'report',$3,$4,'Two items disagree.',$5::uuid[],$6::uuid[],$7)`,
    [
      id,
      organizationId,
      type,
      severity,
      [a!.id, b!.id],
      [a!.version_id, b!.version_id],
      `${severity}:${a!.id}:${b!.id}`,
    ],
  );
  return id;
}

// ----- The list -----

describe("the list of starter sets", () => {
  it("shows the active sets, the ones of the organization's niche first, then by name, without their items", async () => {
    const bakery = await createSet("Bakery basics", "bakery");
    const cafe = await createSet("Café basics", "cafe", [CROISSANT]);
    const extras = await createSet("Artisan extras", "  BAKERY", [GLUTEN]);
    const old = await createSet("Old bakery", "bakery");
    await changeSet(old, { active: false });

    const org = await seedOrganization(" Bakery ");
    await seedLogin(org, "admin");
    const res = await call("GET", orgUrl(org, "/starter-sets"), login(org));
    expect(res.statusCode, res.body).toBe(200);
    const { sets } = res.json() as { sets: SetEntry[] };
    expect(sets.map((s) => [s.id, s.suggested])).toEqual([
      [extras, true],
      [bakery, true],
      [cafe, false],
    ]);
    expect(sets[1]).toEqual({
      id: bakery,
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "",
      item_count: 3,
      suggested: true,
    });
    expect(Object.keys(sets[0]!).sort()).toEqual([
      "description",
      "id",
      "item_count",
      "language",
      "name",
      "niche",
      "suggested",
    ]);
  });

  it("an organization of no listed niche gets the sets by name, none suggested", async () => {
    await createSet("Bakery basics", "bakery");
    await createSet("Café basics", "cafe", [CROISSANT]);
    const org = await seedOrganization("dentist");
    await seedLogin(org, "admin");
    const res = await call("GET", orgUrl(org, "/starter-sets"), login(org));
    const { sets } = res.json() as { sets: SetEntry[] };
    expect(sets.map((s) => [s.name, s.suggested])).toEqual([
      ["Bakery basics", false],
      ["Café basics", false],
    ]);
  });

  it("asks an organization for its admin; every staff role reads it", async () => {
    await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const refused = await call("GET", orgUrl(org, "/starter-sets"), login(org));
    expect(refused.statusCode, refused.body).toBe(403);
    expect((refused.json() as ErrorBody).error.details).toEqual({ required_role: "admin" });

    for (const role of ["admin", "support", "observer"] as const) {
      const res = await call("GET", staffUrl(org, "/starter-sets"), staff(role));
      expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
      expect((res.json() as { sets: SetEntry[] }).sets).toHaveLength(1);
    }
  });
});

// ----- Applying -----

describe("applying a starter set", () => {
  it("a login admin copies the items as drafts of origin preset, in position order, with the set's fields", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "admin");

    const out = applied(await applyAs(org, setId, login(org)));
    expect(out.created).toBe(3);
    expect(out.skipped).toBe(0);
    expect(out.lines.map((l) => [l.position, l.outcome])).toEqual([
      [1, "created"],
      [2, "created"],
      [3, "created"],
    ]);

    const items = await storedItems(org);
    expect(items).toHaveLength(3);
    const byId = new Map(items.map((i) => [i.id, i]));
    const [first, second, third] = out.lines.map((l) => byId.get(l.item_id!)!);
    expect(first).toMatchObject({
      source: "preset",
      created_by_type: "user",
      number: 1,
      state: "draft",
      question: SUNDAY.question,
      answer: SUNDAY.answer,
      category: SUNDAY.category,
      keywords: SUNDAY.keywords,
      sensitive: false,
    });
    expect(second).toMatchObject({ question: CROISSANT.question, category: null, keywords: [] });
    expect(third).toMatchObject({ question: GLUTEN.question, sensitive: true });

    // The items read back through the FAQ as drafts.
    const item = await call("GET", orgUrl(org, `/items/${out.lines[0]!.item_id}`), login(org));
    expect(item.json()).toMatchObject({ source: "preset", status: "draft", revision: 1 });
  });

  it("records one event of the organization, by the caller, with the set's revision and the items", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    await changeSet(setId, { description: "Ready questions for a bakery" });
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const out = applied(await applyAs(org, setId, login(org)));

    const audit = await auditOf(org);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "faq_starter_set",
      entity_id: setId,
      action: "faq.starter_set_applied",
      actor_type: "user",
      reason_text: null,
    });
    expect(audit[0]!.after_json).toMatchObject({
      set_id: setId,
      revision: 2,
      created: 3,
      skipped: 0,
      item_ids: out.lines.map((l) => l.item_id),
    });
    expect(JSON.stringify(audit[0]!.after_json)).not.toContain("croissant");
  });

  it("a partner key applies, and so does a partner's person with the admin role; the operator is refused", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const viaKey = await seedOrganization();
    const viaPerson = await seedOrganization();
    const p = await partnerOwning(viaKey, viaPerson);

    expect(applied(await applyAs(viaKey, setId, bearer(p.key))).created).toBe(3);
    // Linking the organization to the partner wrote an event of its own first.
    const audit = (await auditOf(viaKey)).filter((e) => e.action === "faq.starter_set_applied");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "faq.starter_set_applied", actor_type: "partner" });

    const operator = await personToken(p, viaPerson, "operator");
    const refused = await applyAs(viaPerson, setId, bearer(operator));
    expect(refused.statusCode, refused.body).toBe(403);
    expect((refused.json() as ErrorBody).error.details).toEqual({ required_role: "admin" });

    const admin = await personToken(p, viaPerson, "admin");
    expect(applied(await applyAs(viaPerson, setId, bearer(admin))).created).toBe(3);
    const items = await storedItems(viaPerson);
    expect(
      items.every((i) => i.source === "preset" && i.created_by_type === "partner_person"),
    ).toBe(true);
  });

  it("a login operator is refused, and nothing is created", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const res = await applyAs(org, setId, login(org));
    expect(res.statusCode, res.body).toBe(403);
    expect(await storedItems(org)).toEqual([]);
  });

  it("a staff admin applies with a reason, which is required; the observer is refused", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    const url = staffUrl(org, `/starter-sets/${setId}/apply`);

    for (const payload of [undefined, {}, { reason: "  " }, { reason: REASON, extra: 1 }]) {
      const res = await call("POST", url, staff("admin"), payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const observer = await call("POST", url, staff("observer"), { reason: REASON });
    expect(observer.statusCode, observer.body).toBe(403);
    expect(await storedItems(org)).toEqual([]);

    const res = await call("POST", url, staff("admin"), { reason: REASON });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as ApplyResult).created).toBe(3);
    const audit = await auditOf(org);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "staff.faq.starter_set_applied",
      entity_id: setId,
      reason_text: REASON,
    });
    expect(audit[0]!.after_json).toMatchObject({ actor_staff_id: staffIds.admin, created: 3 });
    expect((await storedItems(org)).every((i) => i.created_by_type === "staff")).toBe(true);
  });

  it("any active set applies to any organization: the same set to two of them", async () => {
    const setId = await createSet("Café basics", "cafe");
    const bakery = await seedOrganization("bakery");
    const other = await seedOrganization("dentist");
    expect(
      applied(await applyAs(bakery, setId, bearer((await partnerOwning(bakery)).key))).created,
    ).toBe(3);
    await seedLogin(other, "admin");
    expect(applied(await applyAs(other, setId, login(other))).created).toBe(3);
    expect(await storedItems(bakery)).toHaveLength(3);
    expect(await storedItems(other)).toHaveLength(3);
  });

  it("an unknown set and an inactive one are the same 404; a set id that is no UUID is 400", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    await changeSet(setId, { active: false });
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    for (const id of [UNKNOWN_SET, setId]) {
      const res = await applyAs(org, id, login(org));
      expect(res.statusCode, res.body).toBe(404);
      expect(errorCode(res)).toBe("NOT_FOUND");
    }
    const staffRes = await call(
      "POST",
      staffUrl(org, `/starter-sets/${setId}/apply`),
      staff("admin"),
      {
        reason: REASON,
      },
    );
    expect(staffRes.statusCode, staffRes.body).toBe(404);
    const notAnId = await applyAs(org, "not-a-uuid", login(org));
    expect(notAnId.statusCode, notAnId.body).toBe(400);
    expect(await storedItems(org)).toEqual([]);
    expect(await auditOf(org)).toEqual([]);
  });

  it("skips a question the organization already has, and applying twice creates nothing", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const own = await call(
      "POST",
      orgUrl(org, "/items"),
      { ...login(org), ...idem() },
      {
        question: "  do you SELL croissants? ",
        answer: "Only on weekends.",
      },
    );
    expect(own.statusCode, own.body).toBe(201);

    const first = applied(await applyAs(org, setId, login(org)));
    expect(first).toMatchObject({ created: 2, skipped: 1 });
    expect(first.lines[1]).toEqual({ position: 2, outcome: "skipped_duplicate", item_id: null });

    const second = applied(await applyAs(org, setId, login(org)));
    expect(second.created).toBe(0);
    expect(second.skipped).toBe(3);
    expect(await storedItems(org)).toHaveLength(3);
    // One event for the item made by hand, one for the first application; none for the second.
    expect((await auditOf(org)).map((a) => a.action)).toEqual([
      "faq.item_created",
      "faq.starter_set_applied",
    ]);
  });

  it("the ceiling refuses the whole application with FAQ_ITEM_LIMIT, and nothing is created", async () => {
    useEnv({ FAQ_MAX_ITEMS_PER_ORGANIZATION: "2" });
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const res = await applyAs(org, setId, login(org));
    expect(res.statusCode, res.body).toBe(409);
    expect(errorCode(res)).toBe("FAQ_ITEM_LIMIT");
    expect(await storedItems(org)).toEqual([]);
    expect(await auditOf(org)).toEqual([]);
  });

  it("changes nothing of the set, and changing the set later changes nothing of what was received", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const before = (await call("GET", `/api/v1/staff/faq-starter-sets/${setId}`, staff("admin")))
      .body;
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    applied(await applyAs(org, setId, login(org)));
    const after = (await call("GET", `/api/v1/staff/faq-starter-sets/${setId}`, staff("admin")))
      .body;
    expect(after).toBe(before);

    await changeSet(setId, { items: [{ ...SUNDAY, answer: "Closed on Sundays now." }] });
    const items = await storedItems(org);
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.question === SUNDAY.question)?.answer).toBe(SUNDAY.answer);
  });
});

// ----- FAQ ready -----

describe("FAQ ready", () => {
  it("goes from no to yes, and back, criterion by criterion", async () => {
    const setId = await createSet("Bakery basics", "bakery");
    const org = await seedOrganization();
    await seedLogin(org, "admin");

    // An empty FAQ: no on every criterion that needs content.
    const empty = await readiness(org);
    expect(empty.ready).toBe(false);
    expect(empty.criteria.map((c) => c.key)).toEqual([
      "has_content",
      "synchronized",
      "no_high_contradiction",
      "question_set_complete",
      "evaluation_current",
      "pass_rate",
    ]);
    expect(empty.criteria).toEqual([
      { key: "has_content", passed: false, value: 0, required: 1 },
      { key: "synchronized", passed: true, value: 0, required: 0 },
      { key: "no_high_contradiction", passed: true, value: 0, required: 0 },
      { key: "question_set_complete", passed: false, value: 0, required: 3 },
      { key: "evaluation_current", passed: false, value: 0, required: 0 },
      { key: "pass_rate", passed: false, value: null, required: 80 },
    ]);

    // Drafts are not content.
    const out = applied(await applyAs(org, setId, login(org)));
    expect(summaryOf(await readiness(org)).has_content).toEqual([false, 0]);

    // Published: content, but not in the search copy yet (pending).
    for (const line of out.lines) {
      const res = await call(
        "POST",
        orgUrl(org, `/items/${line.item_id}/publish`),
        { ...login(org), ...idem() },
        { base_revision: 1 },
      );
      expect(res.statusCode, res.body).toBe(200);
    }
    let s = summaryOf(await readiness(org));
    expect(s.has_content).toEqual([true, 3]);
    expect(s.synchronized).toEqual([false, 3]);

    // Indexed at their published version.
    await markIndexed(org);
    expect(summaryOf(await readiness(org)).synchronized).toEqual([true, 0]);

    // Test questions up to the minimum, with no result yet.
    const questions = await plantQuestions(org, [
      "Are you open on holidays?",
      "Do you deliver?",
      "Can I pay by card?",
    ]);
    s = summaryOf(await readiness(org));
    expect(s.question_set_complete).toEqual([true, 3]);
    expect(s.evaluation_current).toEqual([false, 3]);
    expect(s.pass_rate).toEqual([false, null]);

    // The results of a full round, as current, every question passed: ready.
    await storeFullRound(org);
    const ready = await readiness(org);
    expect(ready.ready).toBe(true);
    expect(ready.criteria.find((c) => c.key === "pass_rate")).toEqual({
      key: "pass_rate",
      passed: true,
      value: 100,
      required: 80,
    });

    // One of three failed: 66, below the cut. Then all pass again.
    await storeFullRound(org, [questions[0]!]);
    let reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).pass_rate).toEqual([false, 66]);
    useEnv({ FAQ_READINESS_MIN_PASS_RATE: "60" });
    expect((await readiness(org)).ready).toBe(true);
    useEnv({ FAQ_READINESS_MIN_PASS_RATE: "80" });
    await storeFullRound(org);
    expect((await readiness(org)).ready).toBe(true);

    // An open contradiction of medium severity does not count; a high one does.
    await plantFinding(org, "contradiction", "medium");
    expect((await readiness(org)).ready).toBe(true);
    const high = await plantFinding(org, "contradiction", "high");
    reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).no_high_contradiction).toEqual([false, 1]);
    await pool.query(`UPDATE faq_audit_findings SET state = 'ignored' WHERE id = $1`, [high]);
    expect((await readiness(org)).ready).toBe(true);

    // A new question in use without a result.
    const [fresh] = await plantQuestions(org, ["Do you bake birthday cakes?"]);
    reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).evaluation_current).toEqual([false, 1]);
    await pool.query(`UPDATE faq_evaluation_questions SET active = false WHERE id = $1`, [fresh]);
    expect((await readiness(org)).ready).toBe(true);

    // An item pending in the search copy.
    await pool.query(`UPDATE faq_items SET index_state = 'pending' WHERE id = $1`, [
      out.lines[0]!.item_id,
    ]);
    reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).synchronized).toEqual([false, 1]);
    await markIndexed(org);
    expect((await readiness(org)).ready).toBe(true);

    // The synchronization of the search copy turned off.
    useEnv({ FAQ_INDEX_ENABLED: "false" });
    reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).synchronized).toEqual([false, 3]);
    useEnv({ FAQ_INDEX_ENABLED: "true" });
    expect((await readiness(org)).ready).toBe(true);

    // Publishing something new makes the results of other content.
    const extra = await call(
      "POST",
      orgUrl(org, "/items"),
      { ...login(org), ...idem() },
      {
        question: "Do you have vegan pastries?",
        answer: "Two kinds, every day.",
      },
    );
    expect(extra.statusCode, extra.body).toBe(201);
    const published = await call(
      "POST",
      orgUrl(org, `/items/${(extra.json() as { id: string }).id}/publish`),
      { ...login(org), ...idem() },
      { base_revision: 1, confirm_evaluation: true },
    );
    expect(published.statusCode, published.body).toBe(200);
    await markIndexed(org);
    reading = await readiness(org);
    expect(reading.ready).toBe(false);
    expect(summaryOf(reading).evaluation_current).toEqual([false, 0]);
    await storeFullRound(org);
    expect((await readiness(org)).ready).toBe(true);
  });

  it("is a reading: it writes nothing, for an operator, a partner key and every staff role", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const p = await partnerOwning(org);
    const before = await auditOf(org);
    await readiness(org);
    await readiness(org, bearer(p.key));
    for (const role of ["admin", "support", "observer"] as const) {
      const res = await call("GET", staffUrl(org, "/readiness"), staff(role));
      expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
      expect((res.json() as Reading).criteria).toHaveLength(6);
    }
    expect(await auditOf(org)).toEqual(before);
    const state = await pool.query(
      `SELECT 1 FROM faq_evaluation_state WHERE organization_id = $1`,
      [org],
    );
    expect(state.rows).toEqual([]);
  });

  it("a professional_viewer is refused", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "professional_viewer");
    const res = await call("GET", orgUrl(org, "/readiness"), login(org));
    expect(res.statusCode, res.body).toBe(403);
    expect((res.json() as ErrorBody).error.details).toEqual({ required_role: "operator" });
  });
});
