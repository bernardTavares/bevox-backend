/**
 * Integration test — a partner creates and manages its organizations with its
 * key, and the key acts on an organization's own routes:
 *
 *   POST /api/v1/partner/organizations
 *   GET  /api/v1/partner/organizations
 *   GET  /api/v1/partner/organizations/{organization_id}
 *   POST /api/v1/partner/organizations/{organization_id}/suspend
 *   POST /api/v1/partner/organizations/{organization_id}/reactivate
 *   GET/PATCH /api/v1/organizations/{organization_id}
 *   GET/PATCH /api/v1/organizations/{organization_id}/settings
 *   GET  /api/v1/organizations/{organization_id}/onboarding
 *   POST /api/v1/organizations/{organization_id}/onboarding/advance
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`.
 * Partners and keys are made through the partners service, with keys issued
 * at run time: no partner key is written in this file. Embed access tokens
 * are signed at run time with an obviously fake secret. Staff changes of
 * status go through `changeOrganizationStatus` with a staff author. Each case
 * makes its own organizations; afterwards every partner row, user, audit
 * event and Redis key is removed and the environment restored.
 *
 * The Bevox login is reached through its test seam (`x-test-clerk-organization`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true), as `test_clerk_user`.
 *
 * Logs: the app logs at trace level into an in-memory stream (pino's stream
 * symbol on the root logger, which every child logger inherits), so a case
 * can check that no line carries a key or a key's prefix.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/partner-organizations.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Lifecycle from "@/modules/organizations/lifecycle.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam, seedMember, seedPartnerPerson } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const URL_PARTNER_ORGS = "/api/v1/partner/organizations";
const partnerOrgUrl = (id: string) => `${URL_PARTNER_ORGS}/${id}`;
const orgUrl = (id: string) => `/api/v1/organizations/${id}`;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

/** What `GET /api/v1/organizations/{id}` answers, to every caller. */
const ORGANIZATION_VIEW_KEYS = [
  "ai_mode",
  "business_name",
  "currency",
  "id",
  "legal_name",
  "locale",
  "name",
  "niche",
  "onboarding_stage",
  "status",
  "timezone",
];

/** What the partner's routes answer for an organization. */
const PARTNER_ORGANIZATION_KEYS = [
  "ai_mode",
  "business_name",
  "created_at",
  "currency",
  "external_id",
  "id",
  "legal_name",
  "locale",
  "name",
  "niche",
  "onboarding_stage",
  "status",
  "status_changed_at",
  "status_changed_by",
  "status_reason",
  "timezone",
  "updated_at",
];

const PARTNER_FIELDS = [
  "partner_id",
  "external_id",
  "status_changed_by",
  "status_changed_at",
  "status_reason",
];

interface PartnerOrganizationBody {
  id: string;
  external_id: string | null;
  name: string;
  status: string;
  status_changed_by: string | null;
  status_changed_at: string | null;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}
interface CreatedBody {
  organization: PartnerOrganizationBody;
  created: boolean;
}
interface PageBody {
  data: PartnerOrganizationBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface AuditRow {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let lifecycle: typeof Lifecycle;
let accessToken: typeof AccessToken;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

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
  // Verbose, so the check that no line carries a key sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  setEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  svc = await import("@/modules/partners/service.js");
  lifecycle = await import("@/modules/organizations/lifecycle.js");
  accessToken = await import("@/modules/embed/access-token.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM audit_events`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  setEnv();
  resetEnvCache();
  logLines.length = 0;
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
}

/** Sends every line the app logs to `logLines` instead of stdout. */
function captureLogs(instance: FastifyInstance): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (instance.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

interface PartnerSetup {
  partnerId: string;
  key: string;
  prefix: string;
}

/** A partner with one key. */
async function newPartner(): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  return { partnerId: partner.id, key: issued.key, prefix: issued.prefix };
}

/** An organization with no partner, made directly in the database. */
async function seedPlatformOrganization(name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

const STAFF = {
  kind: "staff" as const,
  staffId: "01890000-0000-7000-8000-00000000f001",
  role: "bevox_admin" as const,
};

/** Leaves the five partner fields set: staff suspends, then reactivates. */
async function giveStatusHistory(organizationId: string): Promise<void> {
  await lifecycle.changeOrganizationStatus(organizationId, "suspended", "Test pause", STAFF);
  await lifecycle.changeOrganizationStatus(organizationId, "active", "Test resume", STAFF);
}

function bearer(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });

function idem(): Record<string, string> {
  return { "idempotency-key": `test-${newId()}` };
}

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

function createBody(externalId: string, over: Record<string, unknown> = {}) {
  return {
    external_id: externalId,
    name: `Org ${externalId}`,
    niche: "clinic",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
    ...over,
  };
}

/** Creates an organization through the partner route and returns it. */
async function createVia(p: PartnerSetup, externalId: string): Promise<PartnerOrganizationBody> {
  const res = await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody(externalId));
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as CreatedBody).organization;
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type = 'organization'
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function statusOf(organizationId: string): Promise<string> {
  const res = await pool.query<{ status: string }>(
    `SELECT status FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return res.rows[0]!.status;
}

/** Every route of the organization that takes the key, with a valid request. */
function organizationRoutes(
  id: string,
): Array<[string, "GET" | "POST" | "PATCH", string, unknown, boolean]> {
  return [
    ["read", "GET", orgUrl(id), undefined, false],
    ["edit", "PATCH", orgUrl(id), { name: "Renamed Org" }, true],
    ["settings read", "GET", `${orgUrl(id)}/settings`, undefined, false],
    ["settings edit", "PATCH", `${orgUrl(id)}/settings`, { default_reply_tone: "warm" }, true],
    ["onboarding read", "GET", `${orgUrl(id)}/onboarding`, undefined, false],
    [
      "onboarding advance",
      "POST",
      `${orgUrl(id)}/onboarding/advance`,
      { stage: "business_profile" },
      true,
    ],
  ];
}

/** Every partner route about one organization, with a valid request. */
function partnerOrganizationRoutes(id: string): Array<[string, "GET" | "POST", string, unknown]> {
  return [
    ["partner read", "GET", partnerOrgUrl(id), undefined],
    ["partner suspend", "POST", `${partnerOrgUrl(id)}/suspend`, { reason: "Test reason" }],
    ["partner reactivate", "POST", `${partnerOrgUrl(id)}/reactivate`, { reason: "Test reason" }],
  ];
}

// ----- Create -----

describe("POST /api/v1/partner/organizations", () => {
  it("creates an active organization of the partner, audited with the key's prefix", async () => {
    const p = await newPartner();
    const res = await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody("ext-001"));
    expect(res.statusCode, res.body).toBe(201);

    const body = res.json() as CreatedBody;
    expect(body.created).toBe(true);
    expect(Object.keys(body.organization).sort()).toEqual(PARTNER_ORGANIZATION_KEYS);
    expect(body.organization).toMatchObject({
      external_id: "ext-001",
      name: "Org ext-001",
      business_name: "Org ext-001",
      legal_name: null,
      status: "active",
      status_changed_by: null,
      status_changed_at: null,
      status_reason: null,
    });

    const row = await pool.query<{ partner_id: string; external_id: string }>(
      `SELECT partner_id, external_id FROM organizations WHERE id = $1`,
      [body.organization.id],
    );
    expect(row.rows[0]).toEqual({ partner_id: p.partnerId, external_id: "ext-001" });

    const audit = await auditOf(body.organization.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "organization.created",
      actor_type: "partner",
      actor_id: p.partnerId,
    });
    expect(audit[0]!.after_json).toMatchObject({
      external_id: "ext-001",
      partner_id: p.partnerId,
      credential_prefix: p.prefix,
    });
  });

  it("answers 200 with the same organization, unchanged, for a repeated external_id", async () => {
    const p = await newPartner();
    const first = await createVia(p, "ext-001");
    const again = await call(
      "POST",
      URL_PARTNER_ORGS,
      bearer(p.key),
      createBody("ext-001", { name: "Another Name", niche: "salon" }),
    );
    expect(again.statusCode, again.body).toBe(200);
    const body = again.json() as CreatedBody;
    expect(body.created).toBe(false);
    expect(body.organization).toEqual(first);

    const count = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM organizations WHERE partner_id = $1`,
      [p.partnerId],
    );
    expect(count.rows[0]!.n).toBe(1);
    expect(await auditOf(first.id)).toHaveLength(1);
  });

  it("answers 400 for an invalid body and creates nothing", async () => {
    const p = await newPartner();
    const other = await newPartner();
    const missingName: Record<string, unknown> = createBody("ext-002");
    delete missingName.name;
    for (const [label, payload] of [
      ["unknown key", createBody("ext-001", { extra: true })],
      ["another owner", createBody("ext-001", { partner_id: other.partnerId })],
      ["a status", createBody("ext-001", { status: "disabled" })],
      ["missing name", missingName],
      ["external_id too long", createBody("x".repeat(201))],
      ["blank external_id", createBody("   ")],
      ["bad time zone", createBody("ext-003", { timezone: "Mars/Olympus" })],
    ] as const) {
      const res = await call("POST", URL_PARTNER_ORGS, bearer(p.key), payload);
      expect(res.statusCode, label).toBe(400);
      expect(errorOf(res).code, label).toBe("INVALID_INPUT");
    }
    const count = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM organizations WHERE partner_id IN ($1, $2)`,
      [p.partnerId, other.partnerId],
    );
    expect(count.rows[0]!.n).toBe(0);
  });

  it("answers 409 PARTNER_ORGANIZATION_LIMIT at the ceiling; a repeat still answers 200", async () => {
    const p = await newPartner();
    await pool.query(`UPDATE partners SET max_organizations = 1 WHERE id = $1`, [p.partnerId]);
    const first = await createVia(p, "ext-001");

    const over = await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody("ext-002"));
    expect(over.statusCode, over.body).toBe(409);
    expect(errorOf(over).code).toBe("PARTNER_ORGANIZATION_LIMIT");

    const repeat = await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody("ext-001"));
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect((repeat.json() as CreatedBody).organization.id).toBe(first.id);
  });
});

// ----- List and read -----

describe("GET /api/v1/partner/organizations", () => {
  it("lists only the partner's organizations not deleted, newest first, with filters and pages", async () => {
    const p = await newPartner();
    const other = await newPartner();
    const a = await createVia(p, "ext-a");
    const b = await createVia(p, "ext-b");
    const c = await createVia(p, "ext-c");
    const gone = await createVia(p, "ext-gone");
    await createVia(other, "ext-a");
    await pool.query(`UPDATE organizations SET status = 'deleted' WHERE id = $1`, [gone.id]);
    const suspended = await call("POST", `${partnerOrgUrl(b.id)}/suspend`, bearer(p.key), {
      reason: "Test reason",
    });
    expect(suspended.statusCode, suspended.body).toBe(200);

    const list = async (query: string): Promise<PageBody> => {
      const res = await call("GET", `${URL_PARTNER_ORGS}${query}`, bearer(p.key));
      expect(res.statusCode, `${query}: ${res.body}`).toBe(200);
      return res.json() as PageBody;
    };

    const all = await list("");
    expect(all.data.map((o) => o.id)).toEqual([c.id, b.id, a.id]);
    expect(all.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
    for (const o of all.data) {
      expect(Object.keys(o).sort()).toEqual(PARTNER_ORGANIZATION_KEYS);
    }

    expect((await list("?status=suspended")).data.map((o) => o.id)).toEqual([b.id]);
    expect((await list("?status=active")).data.map((o) => o.id)).toEqual([c.id, a.id]);
    expect((await list("?status=disabled")).data).toEqual([]);
    expect((await list("?external_id=ext-a")).data.map((o) => o.id)).toEqual([a.id]);
    expect((await list("?external_id=ext-gone")).data).toEqual([]);

    const second = await list("?page=2&per_page=2");
    expect(second.data.map((o) => o.id)).toEqual([a.id]);
    expect(second.pagination).toEqual({ page: 2, per_page: 2, total: 3, total_pages: 2 });

    const bad = await call("GET", `${URL_PARTNER_ORGS}?status=deleted`, bearer(p.key));
    expect(bad.statusCode, bad.body).toBe(400);
  });

  it("reads one of its organizations; a deleted one is not found", async () => {
    const p = await newPartner();
    const created = await createVia(p, "ext-001");
    const res = await call("GET", partnerOrgUrl(created.id), bearer(p.key));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(created);

    await pool.query(`UPDATE organizations SET status = 'deleted' WHERE id = $1`, [created.id]);
    const gone = await call("GET", partnerOrgUrl(created.id), bearer(p.key));
    expect(gone.statusCode, gone.body).toBe(404);
  });
});

// ----- Suspend and reactivate -----

describe("suspend and reactivate", () => {
  it("suspends and reactivates with the key, recording who, when and why", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");

    const suspended = await call("POST", `${partnerOrgUrl(org.id)}/suspend`, bearer(p.key), {
      reason: "  Unpaid invoice  ",
    });
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect(suspended.json()).toMatchObject({
      id: org.id,
      status: "suspended",
      status_changed_by: "partner",
      status_reason: "Unpaid invoice",
    });
    expect((suspended.json() as PartnerOrganizationBody).status_changed_at).not.toBeNull();

    const reactivated = await call("POST", `${partnerOrgUrl(org.id)}/reactivate`, bearer(p.key), {
      reason: "Invoice paid",
    });
    expect(reactivated.statusCode, reactivated.body).toBe(200);
    expect(reactivated.json()).toMatchObject({
      status: "active",
      status_changed_by: "partner",
      status_reason: "Invoice paid",
    });

    const audit = await auditOf(org.id);
    expect(audit.map((r) => [r.action, r.actor_type, r.actor_id, r.reason_text])).toEqual([
      ["organization.created", "partner", p.partnerId, null],
      ["organization.suspended", "partner", p.partnerId, "Unpaid invoice"],
      ["organization.reactivated", "partner", p.partnerId, "Invoice paid"],
    ]);
    expect(audit[1]!.before_json).toEqual({ status: "active" });
    expect(audit[1]!.after_json).toEqual({ status: "suspended", credential_prefix: p.prefix });
  });

  it("answers 400 without a reason, or with another key in the body", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    for (const payload of [{}, { reason: "  " }, { reason: "Test reason", status: "disabled" }]) {
      const res = await call("POST", `${partnerOrgUrl(org.id)}/suspend`, bearer(p.key), payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await statusOf(org.id)).toBe("active");
  });

  it("cannot reactivate what staff suspended, and has no way to disable", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    await lifecycle.changeOrganizationStatus(org.id, "suspended", "Staff test reason", STAFF);

    const res = await call("POST", `${partnerOrgUrl(org.id)}/reactivate`, bearer(p.key), {
      reason: "Test reason",
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("ORGANIZATION_STATUS_FORBIDDEN");
    expect(await statusOf(org.id)).toBe("suspended");

    for (const action of ["disable", "delete"]) {
      const attempt = await call("POST", `${partnerOrgUrl(org.id)}/${action}`, bearer(p.key), {
        reason: "Test reason",
      });
      expect(attempt.statusCode, action).toBe(404);
    }
    expect(await statusOf(org.id)).toBe("suspended");
  });
});

// ----- A disabled organization -----

describe("a disabled organization", () => {
  it("is still read on the partner route; the organization's own routes answer 403 ORGANIZATION_DISABLED", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    await lifecycle.changeOrganizationStatus(org.id, "disabled", "Staff test reason", STAFF);

    const read = await call("GET", partnerOrgUrl(org.id), bearer(p.key));
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      status: "disabled",
      status_changed_by: "staff",
      status_reason: "Staff test reason",
    });

    for (const [label, method, url, payload, write] of organizationRoutes(org.id)) {
      const res = await call(method, url, { ...bearer(p.key), ...(write ? idem() : {}) }, payload);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(403);
      expect(errorOf(res).code, label).toBe("ORGANIZATION_DISABLED");
    }

    const suspend = await call("POST", `${partnerOrgUrl(org.id)}/suspend`, bearer(p.key), {
      reason: "Test reason",
    });
    expect(suspend.statusCode, suspend.body).toBe(403);
    expect(errorOf(suspend).code).toBe("ORGANIZATION_STATUS_FORBIDDEN");
    expect(await statusOf(org.id)).toBe("disabled");
  });
});

// ----- The organization's own routes, with the key -----

describe("the organization's own routes with the partner key", () => {
  it("reads and edits the organization, audited with the partner and the key's prefix", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");

    const read = await call("GET", orgUrl(org.id), bearer(p.key));
    expect(read.statusCode, read.body).toBe(200);
    expect(Object.keys(read.json() as object).sort()).toEqual(ORGANIZATION_VIEW_KEYS);

    const noKey = await call("PATCH", orgUrl(org.id), bearer(p.key), { name: "Renamed Org" });
    expect(noKey.statusCode, noKey.body).toBe(400);

    const edit = await call(
      "PATCH",
      orgUrl(org.id),
      { ...bearer(p.key), ...idem() },
      {
        name: "Renamed Org",
      },
    );
    expect(edit.statusCode, edit.body).toBe(200);
    expect(Object.keys(edit.json() as object).sort()).toEqual(ORGANIZATION_VIEW_KEYS);
    expect((edit.json() as { name: string }).name).toBe("Renamed Org");

    const audit = await auditOf(org.id);
    const updated = audit.find((r) => r.action === "organization.updated");
    expect(updated).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
    expect(updated!.before_json).toEqual({ name: "Org ext-001" });
    expect(updated!.after_json).toEqual({ name: "Renamed Org", credential_prefix: p.prefix });
  });

  it("reads and edits the settings, audited", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");

    const read = await call("GET", `${orgUrl(org.id)}/settings`, bearer(p.key));
    expect(read.statusCode, read.body).toBe(200);
    expect((read.json() as { organization_id: string }).organization_id).toBe(org.id);

    const noKey = await call("PATCH", `${orgUrl(org.id)}/settings`, bearer(p.key), {
      default_reply_tone: "warm",
    });
    expect(noKey.statusCode, noKey.body).toBe(400);

    const edit = await call(
      "PATCH",
      `${orgUrl(org.id)}/settings`,
      { ...bearer(p.key), ...idem() },
      { default_reply_tone: "warm" },
    );
    expect(edit.statusCode, edit.body).toBe(200);
    expect((edit.json() as { default_reply_tone: string }).default_reply_tone).toBe("warm");

    const audit = await auditOf(org.id);
    const updated = audit.find((r) => r.action === "organization.settings_updated");
    expect(updated).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
    expect(updated!.before_json).toEqual({ default_reply_tone: null });
    expect(updated!.after_json).toEqual({
      default_reply_tone: "warm",
      credential_prefix: p.prefix,
    });
  });

  it("reads and advances the onboarding, audited", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");

    const read = await call("GET", `${orgUrl(org.id)}/onboarding`, bearer(p.key));
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toEqual({ stage: "welcome" });

    const noKey = await call("POST", `${orgUrl(org.id)}/onboarding/advance`, bearer(p.key), {
      stage: "business_profile",
    });
    expect(noKey.statusCode, noKey.body).toBe(400);

    const advance = await call(
      "POST",
      `${orgUrl(org.id)}/onboarding/advance`,
      { ...bearer(p.key), ...idem() },
      { stage: "business_profile" },
    );
    expect(advance.statusCode, advance.body).toBe(200);
    expect(advance.json()).toEqual({ stage: "business_profile" });

    const audit = await auditOf(org.id);
    const advanced = audit.find((r) => r.action === "organization.onboarding_advanced");
    expect(advanced).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
    expect(advanced!.before_json).toEqual({ onboarding_stage: "welcome" });
    expect(advanced!.after_json).toEqual({
      onboarding_stage: "business_profile",
      credential_prefix: p.prefix,
    });
  });

  it("does not open the users list", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    const res = await call("GET", `${orgUrl(org.id)}/users`, bearer(p.key));
    expect(res.statusCode, res.body).toBe(401);
  });

  it("shares the per-key limit with the partner routes", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    await flushRedis();
    process.env.PARTNER_RATE_LIMIT_PER_MINUTE = "2";
    resetEnvCache();

    expect((await call("GET", partnerOrgUrl(org.id), bearer(p.key))).statusCode).toBe(200);
    expect((await call("GET", orgUrl(org.id), bearer(p.key))).statusCode).toBe(200);
    const over = await call("GET", orgUrl(org.id), bearer(p.key));
    expect(over.statusCode, over.body).toBe(429);
    expect(errorOf(over).code).toBe("RATE_LIMITED");
  });
});

// ----- Organizations that are not the partner's -----

describe("an organization that is not the partner's", () => {
  it("answers the same 404 on every route, for another partner's and a partnerless one", async () => {
    const p = await newPartner();
    const other = await newPartner();
    const othersOrg = await createVia(other, "ext-001");
    const platformOrg = await seedPlatformOrganization("Platform Org");

    for (const id of [othersOrg.id, platformOrg]) {
      for (const [label, method, url, payload, write] of organizationRoutes(id)) {
        const res = await call(
          method,
          url,
          { ...bearer(p.key), ...(write ? idem() : {}) },
          payload,
        );
        expect(res.statusCode, `${label} ${id}`).toBe(404);
        expect(errorOf(res), label).toEqual({
          code: "NOT_FOUND",
          message: `Organization "${id}" not found`,
          details: { resource: "Organization", id },
        });
      }
      for (const [label, method, url, payload] of partnerOrganizationRoutes(id)) {
        const res = await call(method, url, bearer(p.key), payload);
        expect(res.statusCode, `${label} ${id}`).toBe(404);
        expect(errorOf(res).code, label).toBe("NOT_FOUND");
      }
    }

    // Nothing changed on either.
    expect(await statusOf(othersOrg.id)).toBe("active");
    expect(await statusOf(platformOrg)).toBe("active");
    const names = await pool.query<{ name: string }>(
      `SELECT name FROM organizations WHERE id IN ($1, $2) ORDER BY name`,
      [othersOrg.id, platformOrg],
    );
    expect(names.rows.map((r) => r.name)).toEqual(["Org ext-001", "Platform Org"]);
  });
});

// ----- The other callers, as before -----

describe("a partner's person (embed access token)", () => {
  it("still reads the organization, without the partner fields, and gets 403 elsewhere", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    await giveStatusHistory(org.id);
    // The person the token names must have an active membership there: the
    // actor guard checks it on every route.
    const person = await seedPartnerPerson(pool, {
      partnerId: p.partnerId,
      organizationId: org.id,
      role: "operator",
    });
    const { token } = await accessToken.signEmbedAccessToken({
      person_id: person.partnerPersonId,
      partner_id: p.partnerId,
      organization_id: org.id,
      role: "operator",
      modules: ["agenda"],
    });

    const read = await call("GET", orgUrl(org.id), bearer(token));
    expect(read.statusCode, read.body).toBe(200);
    expect(Object.keys(read.json() as object).sort()).toEqual(ORGANIZATION_VIEW_KEYS);
    for (const field of PARTNER_FIELDS) expect(read.json(), field).not.toHaveProperty(field);

    for (const [label, method, url, payload, write] of organizationRoutes(org.id).slice(1)) {
      const res = await call(method, url, { ...bearer(token), ...(write ? idem() : {}) }, payload);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(403);
      expect(errorOf(res).code, label).toBe("FORBIDDEN");
    }
    const row = await pool.query<{ name: string; onboarding_stage: string }>(
      `SELECT name, onboarding_stage FROM organizations WHERE id = $1`,
      [org.id],
    );
    expect(row.rows[0]).toEqual({ name: "Org ext-001", onboarding_stage: "welcome" });
  });
});

describe("a Bevox login", () => {
  it("reads and edits as before; the edit is now in the audit trail as the user", async () => {
    const orgId = await seedPlatformOrganization("Login Org");
    await giveStatusHistory(orgId);
    // The login's membership: its id is the login's author id.
    const userId = (await seedMember(pool, { organizationId: orgId, role: "owner" })).membershipId;

    const read = await call("GET", orgUrl(orgId), login(orgId));
    expect(read.statusCode, read.body).toBe(200);
    expect(Object.keys(read.json() as object).sort()).toEqual(ORGANIZATION_VIEW_KEYS);
    for (const field of PARTNER_FIELDS) expect(read.json(), field).not.toHaveProperty(field);

    const edit = await call(
      "PATCH",
      orgUrl(orgId),
      { ...login(orgId), ...idem() },
      {
        name: "Login Org Renamed",
      },
    );
    expect(edit.statusCode, edit.body).toBe(200);
    expect((edit.json() as { name: string }).name).toBe("Login Org Renamed");
    for (const field of PARTNER_FIELDS) expect(edit.json(), field).not.toHaveProperty(field);

    const updated = (await auditOf(orgId)).find((r) => r.action === "organization.updated");
    expect(updated).toMatchObject({ actor_type: "user", actor_id: userId });
    expect(updated!.before_json).toEqual({ name: "Login Org" });
    expect(updated!.after_json).toEqual({ name: "Login Org Renamed" });

    for (const [label, method, url, payload, write] of organizationRoutes(orgId).slice(2)) {
      const res = await call(method, url, { ...login(orgId), ...(write ? idem() : {}) }, payload);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(200);
    }
  });
});

describe("the partner key reads the organization without the partner fields", () => {
  it("on the organization's own route, after a status history", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    await giveStatusHistory(org.id);
    const read = await call("GET", orgUrl(org.id), bearer(p.key));
    expect(read.statusCode, read.body).toBe(200);
    for (const field of PARTNER_FIELDS) expect(read.json(), field).not.toHaveProperty(field);
  });
});

// ----- Keys that do not open anything -----

describe("a revoked key and a disabled partner's key", () => {
  it("answer the same 401 on every route", async () => {
    const p = await newPartner();
    const org = await createVia(p, "ext-001");
    const revoked = await svc.issueCredential(p.partnerId, "revoked key", CLI);
    await svc.revokeCredential(revoked.prefix, CLI);
    const disabled = await newPartner();
    const disabledOrg = await createVia(disabled, "ext-001");
    await svc.setPartnerStatus(disabled.partnerId, "disabled", CLI);

    const errors: Array<ReturnType<typeof errorOf>> = [];
    for (const [key, id] of [
      [revoked.key, org.id],
      [disabled.key, disabledOrg.id],
    ] as const) {
      const routes: Array<[string, "GET" | "POST" | "PATCH", string, unknown, boolean]> = [
        ...organizationRoutes(id),
        ...partnerOrganizationRoutes(id).map(
          ([label, method, url, payload]) =>
            [label, method, url, payload, false] as [
              string,
              "GET" | "POST" | "PATCH",
              string,
              unknown,
              boolean,
            ],
        ),
        ["partner create", "POST", URL_PARTNER_ORGS, createBody("ext-new"), false],
        ["partner list", "GET", URL_PARTNER_ORGS, undefined, false],
      ];
      for (const [label, method, url, payload, write] of routes) {
        const res = await call(method, url, { ...bearer(key), ...(write ? idem() : {}) }, payload);
        expect(res.statusCode, label).toBe(401);
        errors.push(errorOf(res));
      }
    }
    expect(errors[0]!.code).toBe("UNAUTHENTICATED");
    for (const e of errors) expect(e).toEqual(errors[0]);
    expect(await statusOf(org.id)).toBe("active");
  });
});

// ----- Secrets stay out -----

describe("no key in a log line or a response", () => {
  it("logs no key and no key prefix, whatever the outcome", async () => {
    const p = await newPartner();
    const other = await newPartner();
    const revoked = await svc.issueCredential(p.partnerId, "revoked key", CLI);
    await svc.revokeCredential(revoked.prefix, CLI);
    const disabled = await newPartner();
    await svc.setPartnerStatus(disabled.partnerId, "disabled", CLI);

    const org = await createVia(p, "ext-001");
    const othersOrg = await createVia(other, "ext-001");
    const responses = [
      await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody("ext-001")),
      await call("POST", URL_PARTNER_ORGS, bearer(p.key), createBody("ext-002", { extra: 1 })),
      await call("GET", URL_PARTNER_ORGS, bearer(p.key)),
      await call("GET", partnerOrgUrl(othersOrg.id), bearer(p.key)),
      await call("POST", `${partnerOrgUrl(org.id)}/suspend`, bearer(p.key), {
        reason: "Test reason",
      }),
      await call("GET", orgUrl(org.id), bearer(p.key)),
      await call("PATCH", orgUrl(org.id), { ...bearer(p.key), ...idem() }, { name: "Renamed" }),
      await call("GET", orgUrl(othersOrg.id), bearer(p.key)),
      await call("GET", orgUrl(org.id), bearer(revoked.key)),
      await call("GET", URL_PARTNER_ORGS, bearer(disabled.key)),
      await call("GET", "/api/v1/realtime", bearer(p.key)),
    ];

    const keys = [p, other, disabled].map((x) => x.key).concat(revoked.key);
    const prefixes = [p, other, disabled].map((x) => x.prefix).concat(revoked.prefix);
    const secrets = keys.map((k) => k.slice(-43));
    for (const res of responses) {
      for (const value of [...keys, ...secrets, ...prefixes]) {
        expect(res.body).not.toContain(value);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of [...keys, ...secrets, ...prefixes]) {
      expect(logged).not.toContain(value);
    }
  });
});
