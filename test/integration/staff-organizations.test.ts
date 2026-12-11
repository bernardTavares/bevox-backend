/**
 * Integration test — the staff organization routes:
 *
 *   GET   /api/v1/staff/organizations
 *   GET   /api/v1/staff/organizations/{organization_id}
 *   POST  /api/v1/staff/organizations
 *   PATCH /api/v1/staff/organizations/{organization_id}
 *   POST  /api/v1/staff/organizations/{organization_id}/suspend
 *   POST  /api/v1/staff/organizations/{organization_id}/reactivate
 *   POST  /api/v1/staff/organizations/{organization_id}/disable
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. One
 * staff account per role logs in through the staff session route. Partners
 * are made through the partners service. Organizations are made through the
 * routes, or planted directly in the table when a case needs a given status
 * or creation time. Afterwards every organization, audit event and partner
 * row is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-organizations.test.ts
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
// The author of the partner changes these tests make outside the routes.
const CLI = { kind: "cli" } as const;
const REASON = "Test reason";

const URL_ORGS = "/api/v1/staff/organizations";
const orgUrl = (id: string) => `${URL_ORGS}/${id}`;

const STAFF_ORGANIZATION_KEYS = [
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
  "partner",
  "status",
  "status_changed_at",
  "status_changed_by",
  "status_reason",
  "timezone",
  "updated_at",
];

type Role = "admin" | "support" | "observer";

interface StaffOrganizationBody {
  id: string;
  external_id: string | null;
  name: string;
  business_name: string;
  legal_name: string | null;
  niche: string;
  timezone: string;
  currency: string;
  locale: string;
  status: string;
  status_changed_by: string | null;
  status_changed_at: string | null;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
  partner: { id: string; public_id: string; name: string } | null;
  [key: string]: unknown;
}
interface PageBody {
  data: StaffOrganizationBody[];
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
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const tokens: Record<Role, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<Role, string> = { admin: "", support: "", observer: "" };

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
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  svc = await import("@/modules/partners/service.js");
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
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM organization_settings`);
  await pool.query(`DELETE FROM organizations`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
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

function call(
  method: "GET" | "POST" | "PATCH",
  url: string,
  role?: Role,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: role ? { authorization: `Bearer ${tokens[role]}` } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

function createBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Example Clinic",
    niche: "clinic",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
    reason: REASON,
    ...over,
  };
}

async function createVia(over: Record<string, unknown> = {}): Promise<StaffOrganizationBody> {
  const res = await call("POST", URL_ORGS, "admin", createBody(over));
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as StaffOrganizationBody;
}

/** An organization planted in the table, with the status and creation time asked. */
async function seedOrganization(
  name: string,
  opts: { status?: string; partnerId?: string; externalId?: string; createdAt?: string } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations
       (id, name, business_name, niche, timezone, currency, locale, status, partner_id,
        external_id, created_at)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR',$3,$4,$5,
             COALESCE($6::timestamptz, now()))`,
    [
      id,
      name,
      opts.status ?? "active",
      opts.partnerId ?? null,
      opts.externalId ?? null,
      opts.createdAt ?? null,
    ],
  );
  return id;
}

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as ErrorBody).error.code;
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

// ----- Roles -----

describe("the roles", () => {
  it("answers 401 without a staff token", async () => {
    const id = await seedOrganization("Example Clinic");
    expect((await call("GET", URL_ORGS)).statusCode).toBe(401);
    expect((await call("GET", orgUrl(id))).statusCode).toBe(401);
    expect((await call("POST", URL_ORGS, undefined, createBody())).statusCode).toBe(401);
    expect(
      (await call("POST", `${orgUrl(id)}/suspend`, undefined, { reason: REASON })).statusCode,
    ).toBe(401);
  });

  it("the observer only reads", async () => {
    const id = await seedOrganization("Example Clinic");
    expect((await call("GET", URL_ORGS, "observer")).statusCode).toBe(200);
    expect((await call("GET", orgUrl(id), "observer")).statusCode).toBe(200);

    const writes = [
      await call("POST", URL_ORGS, "observer", createBody()),
      await call("PATCH", orgUrl(id), "observer", { name: "Renamed", reason: REASON }),
      await call("POST", `${orgUrl(id)}/suspend`, "observer", { reason: REASON }),
      await call("POST", `${orgUrl(id)}/reactivate`, "observer", { reason: REASON }),
      await call("POST", `${orgUrl(id)}/disable`, "observer", { reason: REASON }),
    ];
    for (const res of writes) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorCode(res)).toBe("FORBIDDEN");
    }
    expect(await statusOf(id)).toBe("active");
    expect(await auditOf(id)).toEqual([]);
    const count = await pool.query(`SELECT count(*)::int AS n FROM organizations`);
    expect(count.rows[0]).toEqual({ n: 1 });
  });

  it("support suspends and reactivates from suspended, and nothing else", async () => {
    const id = await seedOrganization("Example Clinic");
    expect((await call("GET", URL_ORGS, "support")).statusCode).toBe(200);
    expect((await call("GET", orgUrl(id), "support")).statusCode).toBe(200);

    const suspended = await call("POST", `${orgUrl(id)}/suspend`, "support", { reason: REASON });
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect((suspended.json() as StaffOrganizationBody).status).toBe("suspended");
    const reactivated = await call("POST", `${orgUrl(id)}/reactivate`, "support", {
      reason: REASON,
    });
    expect(reactivated.statusCode, reactivated.body).toBe(200);
    expect((reactivated.json() as StaffOrganizationBody).status).toBe("active");

    for (const res of [
      await call("POST", URL_ORGS, "support", createBody()),
      await call("PATCH", orgUrl(id), "support", { name: "Renamed", reason: REASON }),
      await call("POST", `${orgUrl(id)}/disable`, "support", { reason: REASON }),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorCode(res)).toBe("FORBIDDEN");
    }
    expect(await statusOf(id)).toBe("active");
  });

  it("support may not reactivate a disabled organization: the service refuses", async () => {
    const id = await seedOrganization("Example Clinic");
    const disabled = await call("POST", `${orgUrl(id)}/disable`, "admin", { reason: REASON });
    expect(disabled.statusCode, disabled.body).toBe(200);

    const res = await call("POST", `${orgUrl(id)}/reactivate`, "support", { reason: REASON });
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("ORGANIZATION_STATUS_FORBIDDEN");
    expect(await statusOf(id)).toBe("disabled");

    // Nor suspend it.
    const suspend = await call("POST", `${orgUrl(id)}/suspend`, "support", { reason: REASON });
    expect(suspend.statusCode, suspend.body).toBe(403);
    expect(errorCode(suspend)).toBe("ORGANIZATION_STATUS_FORBIDDEN");
  });

  it("the admin does everything, reactivating a disabled organization included", async () => {
    const created = await createVia();
    const id = created.id;
    const patched = await call("PATCH", orgUrl(id), "admin", { name: "Renamed", reason: REASON });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((patched.json() as StaffOrganizationBody).name).toBe("Renamed");

    for (const [action, status] of [
      ["suspend", "suspended"],
      ["reactivate", "active"],
      ["disable", "disabled"],
      ["reactivate", "active"],
    ] as const) {
      const res = await call("POST", `${orgUrl(id)}/${action}`, "admin", { reason: REASON });
      expect(res.statusCode, `${action}: ${res.body}`).toBe(200);
      const body = res.json() as StaffOrganizationBody;
      expect(body.status).toBe(status);
      expect(body.status_changed_by).toBe("staff");
      expect(body.status_reason).toBe(REASON);
      expect(body.status_changed_at).not.toBeNull();
    }
  });
});

// ----- Create -----

describe("creating", () => {
  it("creates an organization of the platform: 201, no partner", async () => {
    const res = await call("POST", URL_ORGS, "admin", createBody({ legal_name: "Example Ltd" }));
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as StaffOrganizationBody;
    expect(Object.keys(body).sort()).toEqual(STAFF_ORGANIZATION_KEYS);
    expect(body).toMatchObject({
      name: "Example Clinic",
      business_name: "Example Clinic",
      legal_name: "Example Ltd",
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      status: "active",
      external_id: null,
      partner: null,
      status_changed_by: null,
    });
  });

  it("creates one of a partner, and the same external id returns it with 200", async () => {
    const partner = await svc.createPartner("Example Partner", CLI);
    const first = await call(
      "POST",
      URL_ORGS,
      "admin",
      createBody({ partner_id: partner.id, external_id: " ext-001 " }),
    );
    expect(first.statusCode, first.body).toBe(201);
    const created = first.json() as StaffOrganizationBody;
    expect(created.external_id).toBe("ext-001");
    expect(created.partner).toEqual({
      id: partner.id,
      public_id: partner.public_id,
      name: "Example Partner",
    });

    const again = await call(
      "POST",
      URL_ORGS,
      "admin",
      createBody({ partner_id: partner.id, external_id: "ext-001", name: "Another Name" }),
    );
    expect(again.statusCode, again.body).toBe(200);
    const existing = again.json() as StaffOrganizationBody;
    expect(existing.id).toBe(created.id);
    expect(existing.name).toBe("Example Clinic");
    const count = await pool.query(
      `SELECT count(*)::int AS n FROM organizations WHERE partner_id = $1`,
      [partner.id],
    );
    expect(count.rows[0]).toEqual({ n: 1 });
  });

  it("is not limited by the partner's ceiling", async () => {
    const partner = await svc.createPartner("Example Partner", CLI);
    await svc.setPartnerLimit(partner.id, 0, CLI);
    const res = await call(
      "POST",
      URL_ORGS,
      "admin",
      createBody({ partner_id: partner.id, external_id: "ext-001" }),
    );
    expect(res.statusCode, res.body).toBe(201);
  });

  it("refuses an unknown partner (404) and an external id without a partner (400)", async () => {
    const unknown = await call("POST", URL_ORGS, "admin", createBody({ partner_id: newId() }));
    expect(unknown.statusCode, unknown.body).toBe(404);
    const lone = await call("POST", URL_ORGS, "admin", createBody({ external_id: "ext-001" }));
    expect(lone.statusCode, lone.body).toBe(400);
    const count = await pool.query(`SELECT count(*)::int AS n FROM organizations`);
    expect(count.rows[0]).toEqual({ n: 0 });
  });

  it("refuses an invalid time zone, currency or locale, an unknown key and no reason", async () => {
    for (const over of [
      { timezone: "Mars/Olympus" },
      { currency: "XXXX" },
      { locale: "not a locale" },
      { status: "active" },
      { reason: "   " },
    ]) {
      const res = await call("POST", URL_ORGS, "admin", createBody(over));
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(errorCode(res)).toBe("INVALID_INPUT");
    }
    const body = createBody();
    delete body["reason"];
    expect((await call("POST", URL_ORGS, "admin", body)).statusCode).toBe(400);
    const count = await pool.query(`SELECT count(*)::int AS n FROM organizations`);
    expect(count.rows[0]).toEqual({ n: 0 });
  });
});

// ----- Edit -----

describe("editing", () => {
  it("changes the fields sent, and refuses an invalid time zone, currency or locale", async () => {
    const { id } = await createVia();
    const res = await call("PATCH", orgUrl(id), "admin", {
      name: "Renamed Clinic",
      timezone: "Europe/Lisbon",
      currency: "EUR",
      locale: "pt-PT",
      reason: REASON,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      name: "Renamed Clinic",
      timezone: "Europe/Lisbon",
      currency: "EUR",
      locale: "pt-PT",
      niche: "clinic",
    });

    for (const over of [{ timezone: "Mars/Olympus" }, { currency: "XXXX" }, { locale: "x y" }]) {
      const bad = await call("PATCH", orgUrl(id), "admin", { ...over, reason: REASON });
      expect(bad.statusCode, JSON.stringify(over)).toBe(400);
    }
    for (const body of [{ name: "No Reason" }, { reason: REASON }, { name: "X", reason: "" }]) {
      const bad = await call("PATCH", orgUrl(id), "admin", body);
      expect(bad.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it("does not find a deleted or unknown organization", async () => {
    const deleted = await seedOrganization("Deleted Clinic", { status: "deleted" });
    for (const id of [deleted, newId()]) {
      const res = await call("PATCH", orgUrl(id), "admin", { name: "Renamed", reason: REASON });
      expect(res.statusCode, res.body).toBe(404);
    }
  });
});

// ----- Reads -----

describe("reading", () => {
  it("reads a disabled organization; a deleted or unknown one is 404, a bad id 400", async () => {
    const disabled = await seedOrganization("Disabled Clinic", { status: "disabled" });
    const deleted = await seedOrganization("Deleted Clinic", { status: "deleted" });

    for (const role of ["admin", "support", "observer"] as const) {
      const res = await call("GET", orgUrl(disabled), role);
      expect(res.statusCode, res.body).toBe(200);
      expect((res.json() as StaffOrganizationBody).status).toBe("disabled");
    }
    expect((await call("GET", orgUrl(deleted), "admin")).statusCode).toBe(404);
    expect((await call("GET", orgUrl(newId()), "admin")).statusCode).toBe(404);
    expect((await call("GET", orgUrl("not-a-uuid"), "admin")).statusCode).toBe(400);
  });

  describe("the list", () => {
    let alpha = "";
    let beta = "";
    let gamma = "";
    let partner: Awaited<ReturnType<typeof Service.createPartner>>;

    async function seedList(): Promise<void> {
      partner = await svc.createPartner("Example Partner", CLI);
      alpha = await seedOrganization("Alpha Clinic", { createdAt: "2026-01-01T00:00:00Z" });
      beta = await seedOrganization("Beta_Dental", {
        status: "suspended",
        partnerId: partner.id,
        externalId: "ext-b",
        createdAt: "2026-01-02T00:00:00Z",
      });
      gamma = await seedOrganization("Gamma 50% Spa", {
        status: "disabled",
        createdAt: "2026-01-03T00:00:00Z",
      });
      await seedOrganization("Delta Deleted", {
        status: "deleted",
        createdAt: "2026-01-04T00:00:00Z",
      });
    }

    async function list(query: string, role: Role = "observer"): Promise<PageBody> {
      const res = await call("GET", `${URL_ORGS}${query}`, role);
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as PageBody;
    }

    it("lists newest first, without the deleted ones, with the partner or null", async () => {
      await seedList();
      const page = await list("");
      expect(page.data.map((o) => o.id)).toEqual([gamma, beta, alpha]);
      expect(page.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
      for (const o of page.data) expect(Object.keys(o).sort()).toEqual(STAFF_ORGANIZATION_KEYS);
      const byId = new Map(page.data.map((o) => [o.id, o]));
      expect(byId.get(beta)!.partner).toEqual({
        id: partner.id,
        public_id: partner.public_id,
        name: "Example Partner",
      });
      expect(byId.get(beta)!.external_id).toBe("ext-b");
      expect(byId.get(alpha)!.partner).toBeNull();
      expect(byId.get(gamma)!.partner).toBeNull();
    });

    it("filters by status, by partner and by part of the name", async () => {
      await seedList();
      expect((await list("?status=suspended")).data.map((o) => o.id)).toEqual([beta]);
      expect((await list("?status=disabled")).data.map((o) => o.id)).toEqual([gamma]);
      expect((await list("?status=active")).data.map((o) => o.id)).toEqual([alpha]);
      expect((await list(`?partner_id=${partner.id}`)).data.map((o) => o.id)).toEqual([beta]);
      expect((await list(`?partner_id=${newId()}`)).data).toEqual([]);
      expect((await list("?q=ALPHA")).data.map((o) => o.id)).toEqual([alpha]);
      expect((await list("?q=clinic")).data.map((o) => o.id)).toEqual([alpha]);
      // `%` and `_` are taken literally.
      expect((await list("?q=%25")).data.map((o) => o.id)).toEqual([gamma]);
      expect((await list("?q=_")).data.map((o) => o.id)).toEqual([beta]);
      expect((await list("?q=Delta")).data).toEqual([]);
      const both = await list(`?status=suspended&partner_id=${partner.id}&q=beta`);
      expect(both.data.map((o) => o.id)).toEqual([beta]);
      expect(both.pagination.total).toBe(1);
    });

    it("pages", async () => {
      await seedList();
      const first = await list("?per_page=2&page=1");
      expect(first.data.map((o) => o.id)).toEqual([gamma, beta]);
      expect(first.pagination).toEqual({ page: 1, per_page: 2, total: 3, total_pages: 2 });
      const second = await list("?per_page=2&page=2");
      expect(second.data.map((o) => o.id)).toEqual([alpha]);
      expect((await list("?per_page=2&page=3")).data).toEqual([]);
    });

    it("refuses an invalid filter", async () => {
      for (const query of ["?status=deleted", "?partner_id=x", `?q=${"x".repeat(101)}`, "?q="]) {
        const res = await call("GET", `${URL_ORGS}${query}`, "observer");
        expect(res.statusCode, query).toBe(400);
      }
    });
  });
});

// ----- The audit trail -----

describe("the audit trail", () => {
  it("records every write with the staff account and the reason", async () => {
    const created = await call("POST", URL_ORGS, "admin", createBody({ reason: "create it" }));
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as StaffOrganizationBody).id;
    await call("PATCH", orgUrl(id), "admin", { name: "Renamed", reason: "rename it" });
    await call("POST", `${orgUrl(id)}/suspend`, "support", { reason: "pause it" });
    await call("POST", `${orgUrl(id)}/reactivate`, "support", { reason: "resume it" });
    await call("POST", `${orgUrl(id)}/disable`, "admin", { reason: "close it" });
    await call("POST", `${orgUrl(id)}/reactivate`, "admin", { reason: "reopen it" });

    const trail = await auditOf(id);
    expect(trail.map((row) => [row.action, row.reason_text])).toEqual([
      ["staff.organization.created", "create it"],
      ["staff.organization.updated", "rename it"],
      ["staff.organization.suspended", "pause it"],
      ["staff.organization.reactivated", "resume it"],
      ["staff.organization.disabled", "close it"],
      ["staff.organization.reactivated", "reopen it"],
    ]);
    const author = [
      staffIds.admin,
      staffIds.admin,
      staffIds.support,
      staffIds.support,
      staffIds.admin,
      staffIds.admin,
    ];
    trail.forEach((row, i) => {
      expect(row.actor_type).toBe("user");
      expect(row.actor_id).toBeNull();
      expect(row.after_json?.["actor_staff_id"]).toBe(author[i]);
    });
    expect(trail[1]!.before_json).toEqual({ name: "Example Clinic" });
    expect(trail[1]!.after_json).toEqual({ name: "Renamed", actor_staff_id: staffIds.admin });
    expect(trail[2]!.before_json).toEqual({ status: "active" });
  });

  it("a write without a reason is 400 and writes nothing", async () => {
    const id = await seedOrganization("Example Clinic");
    for (const [method, url, payload] of [
      ["PATCH", orgUrl(id), { name: "Renamed" }],
      ["POST", `${orgUrl(id)}/suspend`, {}],
      ["POST", `${orgUrl(id)}/reactivate`, { reason: "" }],
      ["POST", `${orgUrl(id)}/disable`, undefined],
      ["POST", `${orgUrl(id)}/suspend`, { reason: REASON, extra: 1 }],
    ] as const) {
      const res = await call(method, url, "admin", payload);
      expect(res.statusCode, `${method} ${url}`).toBe(400);
      expect(errorCode(res)).toBe("INVALID_INPUT");
    }
    expect(await auditOf(id)).toEqual([]);
    expect(await statusOf(id)).toBe("active");
  });

  it("an edit or a status change that changes nothing writes nothing", async () => {
    const { id } = await createVia();
    await call("PATCH", orgUrl(id), "admin", { name: "Example Clinic", reason: REASON });
    const again = await call("POST", `${orgUrl(id)}/reactivate`, "admin", { reason: REASON });
    expect(again.statusCode, again.body).toBe(200);
    expect((await auditOf(id)).map((row) => row.action)).toEqual(["staff.organization.created"]);
  });
});
