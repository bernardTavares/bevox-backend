/**
 * Integration test — the staff partner routes:
 *
 *   GET   /api/v1/staff/partners
 *   GET   /api/v1/staff/partners/{partner_id}
 *   GET   /api/v1/staff/partners/{partner_id}/changes
 *   POST  /api/v1/staff/partners
 *   PATCH /api/v1/staff/partners/{partner_id}
 *   POST  /api/v1/staff/partners/{partner_id}/disable | /enable
 *   POST  /api/v1/staff/partners/{partner_id}/credentials
 *   POST  /api/v1/staff/partners/{partner_id}/credentials/{credential_id}/revoke
 *   POST  /api/v1/staff/partners/{partner_id}/origins
 *   POST  /api/v1/staff/partners/{partner_id}/origins/{origin_id}/remove
 *   POST  /api/v1/staff/partners/{partner_id}/organizations/{organization_id}/link | /unlink
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. One
 * staff account per role logs in through the staff session route. Keys are
 * issued at run time through the route under test: no partner key is written
 * in this file. An issued key is then used on `POST /api/v1/partner/organizations`.
 *
 * Logs: the app logs at trace level into an in-memory stream (pino's stream
 * symbol on the root logger, which every child logger inherits), so a case
 * can check that no line carries a key, its secret part, its hash or its
 * prefix.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-partners.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Keys from "@/modules/partners/keys.js";

import { clearTeam } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";
const REASON = "Test reason";

const URL_PARTNERS = "/api/v1/staff/partners";
const partnerUrl = (id: string) => `${URL_PARTNERS}/${id}`;
const URL_PARTNER_ORGS = "/api/v1/partner/organizations";

const PARTNER_KEYS = [
  "created_at",
  "id",
  "max_organizations",
  "name",
  "organization_count",
  "public_id",
  "status",
  "updated_at",
];
const CREDENTIAL_KEYS = ["created_at", "id", "label", "last_used_at", "prefix", "revoked_at"];
const CHANGE_KEYS = [
  "action",
  "actor_name",
  "actor_staff_id",
  "actor_type",
  "after",
  "before",
  "created_at",
  "id",
  "reason",
];
const PARTNER_TABLES = [
  "partners",
  "partner_credentials",
  "partner_origins",
  "partner_changes",
  "partner_people",
  "embed_grants",
];

type Role = "admin" | "support" | "observer";

interface PartnerBody {
  id: string;
  public_id: string;
  name: string;
  status: string;
  max_organizations: number;
  organization_count: number;
  created_at: string;
  updated_at: string;
}
interface CredentialBody {
  id: string;
  prefix: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
interface OriginBody {
  id: string;
  origin: string;
  created_at: string;
}
interface DetailBody extends PartnerBody {
  credentials: CredentialBody[];
  origins: OriginBody[];
  organizations: Array<{ id: string; name: string; status: string; external_id: string | null }>;
}
interface IssuedBody {
  key: string;
  prefix: string;
  credential_id: string;
  label: string | null;
}
interface ChangeBody {
  id: string;
  action: string;
  actor_type: string;
  actor_staff_id: string | null;
  actor_name: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
  created_at: string;
}
interface Page<T> {
  data: T[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface OrganizationBody {
  id: string;
  external_id: string | null;
  partner: { id: string; public_id: string; name: string } | null;
  [key: string]: unknown;
}
interface ErrorBody {
  error: { code: string; message: string; request_id: string };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let keys: typeof Keys;
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const tokens: Record<Role, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<Role, string> = { admin: "", support: "", observer: "" };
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
  captureLogs(app);

  keys = await import("@/modules/partners/keys.js");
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
  await pool.query(`DELETE FROM embed_grants`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM organization_settings`);
  await pool.query(`DELETE FROM organizations`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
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

/** Sends every line the app logs to `logLines` instead of stdout. */
function captureLogs(instance: FastifyInstance): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (instance.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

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

function ok<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as ErrorBody).error.code;
}

async function createPartner(name = "Example Partner"): Promise<PartnerBody> {
  return ok<PartnerBody>(await call("POST", URL_PARTNERS, "admin", { name, reason: REASON }), 201);
}

async function issueKey(partnerId: string, label?: string): Promise<IssuedBody> {
  const res = await call("POST", `${partnerUrl(partnerId)}/credentials`, "admin", {
    ...(label === undefined ? {} : { label }),
    reason: REASON,
  });
  return ok<IssuedBody>(res, 201);
}

async function seedOrganization(name: string, partnerId: string | null = null): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status,
                                partner_id)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active',$3)`,
    [id, name, partnerId],
  );
  return id;
}

function partnerOrgBody(externalId: string): Record<string, unknown> {
  return {
    external_id: externalId,
    name: `Org ${externalId}`,
    niche: "clinic",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
  };
}

function createWithKey(key: string, externalId: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: URL_PARTNER_ORGS,
    headers: { authorization: `Bearer ${key}` },
    payload: partnerOrgBody(externalId),
  });
}

async function changesOf(partnerId: string, query = ""): Promise<Page<ChangeBody>> {
  return ok<Page<ChangeBody>>(
    await call("GET", `${partnerUrl(partnerId)}/changes${query}`, "observer"),
  );
}

/** Every row of every partner table, as text. */
async function partnerTablesText(): Promise<string> {
  const parts: string[] = [];
  for (const table of PARTNER_TABLES) {
    const res = await pool.query<{ row: string }>(
      `SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY 1`,
    );
    parts.push(...res.rows.map((r) => r.row));
  }
  return parts.join("\n");
}

// ----- The partner -----

describe("the partner", () => {
  it("creates, renames, changes the ceiling, disables and enables", async () => {
    const created = await createPartner();
    expect(Object.keys(created).sort()).toEqual(PARTNER_KEYS);
    expect(created).toMatchObject({
      name: "Example Partner",
      status: "active",
      max_organizations: 50,
      organization_count: 0,
    });
    expect(created.public_id).toMatch(/^ptn_/);

    const renamed = ok<PartnerBody>(
      await call("PATCH", partnerUrl(created.id), "admin", { name: "Renamed", reason: REASON }),
    );
    expect(renamed.name).toBe("Renamed");
    const limited = ok<PartnerBody>(
      await call("PATCH", partnerUrl(created.id), "admin", {
        max_organizations: 3,
        reason: REASON,
      }),
    );
    expect(limited.max_organizations).toBe(3);
    const both = ok<PartnerBody>(
      await call("PATCH", partnerUrl(created.id), "admin", {
        name: "Renamed Again",
        max_organizations: 4,
        reason: REASON,
      }),
    );
    expect(both).toMatchObject({ name: "Renamed Again", max_organizations: 4 });

    const disabled = ok<PartnerBody>(
      await call("POST", `${partnerUrl(created.id)}/disable`, "admin", { reason: REASON }),
    );
    expect(disabled.status).toBe("disabled");
    const enabled = ok<PartnerBody>(
      await call("POST", `${partnerUrl(created.id)}/enable`, "admin", { reason: REASON }),
    );
    expect(enabled.status).toBe("active");

    const history = await changesOf(created.id);
    expect(history.data.map((c) => c.action)).toEqual([
      "enabled",
      "disabled",
      "limit_changed",
      "renamed",
      "limit_changed",
      "renamed",
      "created",
    ]);
  });

  it("refuses bodies out of shape and an unknown partner", async () => {
    const p = await createPartner();
    for (const body of [
      { name: "No Reason" },
      { name: "  ", reason: REASON },
      { name: "x".repeat(201), reason: REASON },
      { name: "Example", reason: REASON, extra: 1 },
    ]) {
      expect(
        (await call("POST", URL_PARTNERS, "admin", body)).statusCode,
        JSON.stringify(body),
      ).toBe(400);
    }
    for (const body of [
      { reason: REASON },
      { max_organizations: -1, reason: REASON },
      { max_organizations: 100_001, reason: REASON },
      { name: "Renamed" },
      { status: "disabled", reason: REASON },
    ]) {
      const res = await call("PATCH", partnerUrl(p.id), "admin", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const unknown = newId();
    expect((await call("GET", partnerUrl(unknown), "observer")).statusCode).toBe(404);
    expect((await call("GET", `${partnerUrl(unknown)}/changes`, "observer")).statusCode).toBe(404);
    expect(
      (await call("PATCH", partnerUrl(unknown), "admin", { name: "X", reason: REASON })).statusCode,
    ).toBe(404);
    expect(
      (await call("POST", `${partnerUrl(unknown)}/disable`, "admin", { reason: REASON }))
        .statusCode,
    ).toBe(404);
    expect((await call("GET", partnerUrl("ptn_not_a_uuid"), "observer")).statusCode).toBe(400);
  });

  it("lists newest first, filters by status and name, pages, and counts organizations", async () => {
    const a = await createPartner("Alpha Partner");
    const b = await createPartner("Beta_Partner");
    const c = await createPartner("Gamma Partner");
    await call("POST", `${partnerUrl(b.id)}/disable`, "admin", { reason: REASON });
    await seedOrganization("Org One", c.id);
    await seedOrganization("Org Two", c.id);
    const deleted = await seedOrganization("Org Deleted", c.id);
    await pool.query(`UPDATE organizations SET status = 'deleted' WHERE id = $1`, [deleted]);

    const all = ok<Page<PartnerBody>>(await call("GET", URL_PARTNERS, "observer"));
    expect(all.data.map((p) => p.id)).toEqual([c.id, b.id, a.id]);
    expect(all.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });
    for (const p of all.data) expect(Object.keys(p).sort()).toEqual(PARTNER_KEYS);
    expect(all.data[0]!.organization_count).toBe(2);

    const list = async (query: string) =>
      ok<Page<PartnerBody>>(await call("GET", `${URL_PARTNERS}${query}`, "observer")).data.map(
        (p) => p.id,
      );
    expect(await list("?status=disabled")).toEqual([b.id]);
    expect(await list("?status=active")).toEqual([c.id, a.id]);
    expect(await list("?q=alpha")).toEqual([a.id]);
    expect(await list("?q=_")).toEqual([b.id]);
    expect(await list("?per_page=2&page=2")).toEqual([a.id]);
    for (const query of ["?status=suspended", "?q=", `?q=${"x".repeat(101)}`]) {
      expect((await call("GET", `${URL_PARTNERS}${query}`, "observer")).statusCode, query).toBe(
        400,
      );
    }
  });
});

// ----- Keys -----

describe("keys", () => {
  it("issues a key once: no-store, it works, and it is in no other answer, row or log", async () => {
    const p = await createPartner();
    const res = await call("POST", `${partnerUrl(p.id)}/credentials`, "admin", {
      label: " ci key ",
      reason: REASON,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const issued = res.json() as IssuedBody;
    expect(Object.keys(issued).sort()).toEqual(["credential_id", "key", "label", "prefix"]);
    expect(issued.label).toBe("ci key");
    expect(keys.parsePartnerKey(issued.key)).toEqual({ prefix: issued.prefix });

    // The key works on the partner's own route.
    const created = await createWithKey(issued.key, "ext-001");
    expect(created.statusCode, created.body).toBe(201);

    const secret = issued.key.slice(-43);
    const hash = keys.hashPartnerKey(issued.key);
    const answers = [
      await call("GET", partnerUrl(p.id), "observer"),
      await call("GET", URL_PARTNERS, "observer"),
      await call("GET", `${partnerUrl(p.id)}/changes`, "observer"),
      await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
        origin: "https://app.example.com",
        reason: REASON,
      }),
      await call("PATCH", partnerUrl(p.id), "admin", { name: "Renamed", reason: REASON }),
    ];
    for (const answer of answers) {
      expect(answer.statusCode, answer.body).toBeLessThan(300);
      for (const value of [issued.key, secret, hash]) expect(answer.body).not.toContain(value);
    }

    const detail = answers[0]!.json() as DetailBody;
    expect(detail.credentials).toHaveLength(1);
    expect(Object.keys(detail.credentials[0]!).sort()).toEqual(CREDENTIAL_KEYS);
    expect(detail.credentials[0]).toMatchObject({
      id: issued.credential_id,
      prefix: issued.prefix,
      label: "ci key",
      revoked_at: null,
    });

    const rows = await partnerTablesText();
    expect(rows).not.toContain(issued.key);
    expect(rows).not.toContain(secret);
    // Only the credential's hash column holds the hash.
    const hashes = await pool.query(
      `SELECT count(*)::int AS n FROM partner_credentials WHERE key_hash = $1`,
      [hash],
    );
    expect(hashes.rows[0]).toEqual({ n: 1 });
    const changes = await pool.query<{ row: string }>(
      `SELECT row_to_json(t)::text AS row FROM partner_changes t`,
    );
    for (const { row } of changes.rows) expect(row).not.toContain(hash);

    await new Promise((resolve) => setTimeout(resolve, 50));
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of [issued.key, secret, hash, issued.prefix]) {
      expect(logged).not.toContain(value);
    }
  });

  it("revokes a key: it stops working; another partner's key is 404", async () => {
    const p = await createPartner();
    const other = await createPartner("Other Partner");
    const issued = await issueKey(p.id);
    const othersKey = await issueKey(other.id, "other");

    const wrong = await call(
      "POST",
      `${partnerUrl(p.id)}/credentials/${othersKey.credential_id}/revoke`,
      "admin",
      { reason: REASON },
    );
    expect(wrong.statusCode, wrong.body).toBe(404);
    expect((await createWithKey(othersKey.key, "ext-other")).statusCode).toBe(201);
    expect(
      (
        await call("POST", `${partnerUrl(p.id)}/credentials/${newId()}/revoke`, "admin", {
          reason: REASON,
        })
      ).statusCode,
    ).toBe(404);

    const revoked = ok<CredentialBody>(
      await call(
        "POST",
        `${partnerUrl(p.id)}/credentials/${issued.credential_id}/revoke`,
        "admin",
        {
          reason: REASON,
        },
      ),
    );
    expect(Object.keys(revoked).sort()).toEqual(CREDENTIAL_KEYS);
    expect(revoked.id).toBe(issued.credential_id);
    expect(revoked.revoked_at).not.toBeNull();
    expect((await createWithKey(issued.key, "ext-001")).statusCode).toBe(401);

    // Revoking again keeps the first revocation and records nothing.
    const again = ok<CredentialBody>(
      await call(
        "POST",
        `${partnerUrl(p.id)}/credentials/${issued.credential_id}/revoke`,
        "admin",
        {
          reason: REASON,
        },
      ),
    );
    expect(again.revoked_at).toBe(revoked.revoked_at);
    const history = await changesOf(p.id);
    expect(history.data.filter((c) => c.action === "key_revoked")).toHaveLength(1);
  });
});

// ----- Origins -----

describe("origins", () => {
  it("adds, refuses a duplicate, removes; another partner's origin is 404", async () => {
    const p = await createPartner();
    const other = await createPartner("Other Partner");
    const added = ok<OriginBody>(
      await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
        origin: "https://App.Example.com/",
        reason: REASON,
      }),
      201,
    );
    expect(Object.keys(added).sort()).toEqual(["created_at", "id", "origin"]);
    expect(added.origin).toBe("https://app.example.com");

    const duplicate = await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
      origin: "https://app.example.com",
      reason: REASON,
    });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(errorCode(duplicate)).toBe("CONFLICT");
    const invalid = await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
      origin: "https://app.example.com/embed",
      reason: REASON,
    });
    expect(invalid.statusCode, invalid.body).toBe(400);

    const othersOrigin = ok<OriginBody>(
      await call("POST", `${partnerUrl(other.id)}/origins`, "admin", {
        origin: "https://other.example.com",
        reason: REASON,
      }),
      201,
    );
    const wrong = await call(
      "POST",
      `${partnerUrl(p.id)}/origins/${othersOrigin.id}/remove`,
      "admin",
      { reason: REASON },
    );
    expect(wrong.statusCode, wrong.body).toBe(404);
    const otherDetail = ok<DetailBody>(await call("GET", partnerUrl(other.id), "observer"));
    expect(otherDetail.origins.map((o) => o.id)).toEqual([othersOrigin.id]);

    const removed = ok<OriginBody>(
      await call("POST", `${partnerUrl(p.id)}/origins/${added.id}/remove`, "admin", {
        reason: REASON,
      }),
    );
    expect(removed).toEqual(added);
    const detail = ok<DetailBody>(await call("GET", partnerUrl(p.id), "observer"));
    expect(detail.origins).toEqual([]);
    const again = await call("POST", `${partnerUrl(p.id)}/origins/${added.id}/remove`, "admin", {
      reason: REASON,
    });
    expect(again.statusCode, again.body).toBe(404);
  });
});

// ----- Organizations -----

describe("linking organizations", () => {
  it("links with and without an external id, refuses another partner's, unlinks", async () => {
    const p = await createPartner();
    const other = await createPartner("Other Partner");
    const plain = await seedOrganization("Org Plain");
    const withId = await seedOrganization("Org With Id");
    const othersOrg = await seedOrganization("Org Other", other.id);
    const link = (org: string, body: Record<string, unknown>) =>
      call("POST", `${partnerUrl(p.id)}/organizations/${org}/link`, "admin", body);
    const unlink = (partnerId: string, org: string) =>
      call("POST", `${partnerUrl(partnerId)}/organizations/${org}/unlink`, "admin", {
        reason: REASON,
      });

    const linked = ok<OrganizationBody>(await link(plain, { reason: REASON }));
    expect(linked.partner).toEqual({ id: p.id, public_id: p.public_id, name: p.name });
    expect(linked.external_id).toBeNull();

    const linkedWithId = ok<OrganizationBody>(
      await link(withId, { external_id: " ext-1 ", reason: REASON }),
    );
    expect(linkedWithId.external_id).toBe("ext-1");

    const taken = await link(othersOrg, { reason: REASON });
    expect(taken.statusCode, taken.body).toBe(409);
    expect(errorCode(taken)).toBe("CONFLICT");
    const sameId = await link(plain, { external_id: "ext-1", reason: REASON });
    expect(sameId.statusCode, sameId.body).toBe(409);
    expect((await link(newId(), { reason: REASON })).statusCode).toBe(404);

    const detail = ok<DetailBody>(await call("GET", partnerUrl(p.id), "observer"));
    expect(detail.organization_count).toBe(2);
    expect(detail.organizations).toEqual(
      expect.arrayContaining([
        { id: plain, name: "Org Plain", status: "active", external_id: null },
        { id: withId, name: "Org With Id", status: "active", external_id: "ext-1" },
      ]),
    );

    // Not linked to this partner: 404, and the other partner keeps it.
    expect((await unlink(p.id, othersOrg)).statusCode).toBe(404);
    const stillOthers = await pool.query(`SELECT partner_id FROM organizations WHERE id = $1`, [
      othersOrg,
    ]);
    expect(stillOthers.rows[0]).toEqual({ partner_id: other.id });
    const unlinkedOrg = await seedOrganization("Org Alone");
    expect((await unlink(p.id, unlinkedOrg)).statusCode).toBe(404);

    const unlinked = ok<OrganizationBody>(await unlink(p.id, withId));
    expect(unlinked.partner).toBeNull();
    expect(unlinked.external_id).toBeNull();
  });
});

// ----- The history -----

describe("the history", () => {
  it("lists every change with the staff account's name, the reason, before and after", async () => {
    const p = await createPartner();
    const org = await seedOrganization("Org One");
    const results: LightMyRequestResponse[] = [];
    results.push(await call("PATCH", partnerUrl(p.id), "admin", { name: "Renamed", reason: "r1" }));
    results.push(
      await call("PATCH", partnerUrl(p.id), "admin", { max_organizations: 9, reason: "r2" }),
    );
    results.push(
      await call("POST", `${partnerUrl(p.id)}/credentials`, "admin", { label: "k", reason: "r3" }),
    );
    const issued = results[2]!.json() as IssuedBody;
    results.push(
      await call(
        "POST",
        `${partnerUrl(p.id)}/credentials/${issued.credential_id}/revoke`,
        "admin",
        { reason: "r4" },
      ),
    );
    results.push(
      await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
        origin: "https://app.example.com",
        reason: "r5",
      }),
    );
    const origin = results[4]!.json() as OriginBody;
    results.push(
      await call("POST", `${partnerUrl(p.id)}/origins/${origin.id}/remove`, "admin", {
        reason: "r6",
      }),
    );
    results.push(
      await call("POST", `${partnerUrl(p.id)}/organizations/${org}/link`, "admin", {
        external_id: "ext-1",
        reason: "r7",
      }),
    );
    results.push(
      await call("POST", `${partnerUrl(p.id)}/organizations/${org}/unlink`, "admin", {
        reason: "r8",
      }),
    );
    results.push(await call("POST", `${partnerUrl(p.id)}/disable`, "admin", { reason: "r9" }));
    results.push(await call("POST", `${partnerUrl(p.id)}/enable`, "admin", { reason: "r10" }));
    for (const res of results) expect(res.statusCode, res.body).toBeLessThan(300);

    const all = await changesOf(p.id, "?per_page=100");
    expect(all.pagination.total).toBe(11);
    expect(all.data.map((c) => [c.action, c.reason])).toEqual([
      ["enabled", "r10"],
      ["disabled", "r9"],
      ["organization_unlinked", "r8"],
      ["organization_linked", "r7"],
      ["origin_removed", "r6"],
      ["origin_added", "r5"],
      ["key_revoked", "r4"],
      ["key_issued", "r3"],
      ["limit_changed", "r2"],
      ["renamed", "r1"],
      ["created", REASON],
    ]);
    for (const change of all.data) {
      expect(Object.keys(change).sort()).toEqual(CHANGE_KEYS);
      expect(change).toMatchObject({
        actor_type: "staff",
        actor_staff_id: staffIds.admin,
        actor_name: "Staff admin",
      });
    }
    const byAction = new Map(all.data.map((c) => [c.action, c]));
    expect(byAction.get("renamed")).toMatchObject({
      before: { name: "Example Partner" },
      after: { name: "Renamed" },
    });
    expect(byAction.get("limit_changed")).toMatchObject({
      before: { max_organizations: 50 },
      after: { max_organizations: 9 },
    });
    expect(byAction.get("key_issued")!.after).toEqual({ prefix: issued.prefix, label: "k" });
    expect(byAction.get("organization_linked")!.after).toEqual({
      organization_id: org,
      external_id: "ext-1",
    });
    expect(byAction.get("disabled")).toMatchObject({
      before: { status: "active" },
      after: { status: "disabled" },
    });
    expect(JSON.stringify(all)).not.toContain(issued.key);

    // The organization's own trail has the link and the unlink, by staff.
    const trail = await pool.query<{ action: string; reason_text: string }>(
      `SELECT action, reason_text FROM audit_events WHERE organization_id = $1 ORDER BY created_at, id`,
      [org],
    );
    expect(trail.rows).toEqual([
      { action: "staff.organization.partner_linked", reason_text: "r7" },
      { action: "staff.organization.partner_unlinked", reason_text: "r8" },
    ]);

    const first = await changesOf(p.id, "?per_page=4&page=1");
    expect(first.data.map((c) => c.reason)).toEqual(["r10", "r9", "r8", "r7"]);
    expect(first.pagination).toEqual({ page: 1, per_page: 4, total: 11, total_pages: 3 });
    const third = await changesOf(p.id, "?per_page=4&page=3");
    expect(third.data.map((c) => c.reason)).toEqual(["r2", "r1", REASON]);
  });

  it("a write without a reason is 400 and records nothing", async () => {
    const p = await createPartner();
    const org = await seedOrganization("Org One");
    for (const [method, url, payload] of [
      ["PATCH", partnerUrl(p.id), { name: "Renamed" }],
      ["POST", `${partnerUrl(p.id)}/disable`, {}],
      ["POST", `${partnerUrl(p.id)}/enable`, undefined],
      ["POST", `${partnerUrl(p.id)}/credentials`, { label: "k" }],
      ["POST", `${partnerUrl(p.id)}/origins`, { origin: "https://app.example.com" }],
      ["POST", `${partnerUrl(p.id)}/organizations/${org}/link`, { external_id: "e" }],
      ["POST", `${partnerUrl(p.id)}/organizations/${org}/unlink`, { reason: " " }],
    ] as const) {
      const res = await call(method, url, "admin", payload);
      expect(res.statusCode, `${method} ${url}`).toBe(400);
    }
    expect((await changesOf(p.id)).pagination.total).toBe(1);
  });
});

// ----- Roles -----

describe("the roles", () => {
  it("the observer and support only read: every write is 403 and changes nothing", async () => {
    const p = await createPartner();
    const issued = await issueKey(p.id);
    const origin = ok<OriginBody>(
      await call("POST", `${partnerUrl(p.id)}/origins`, "admin", {
        origin: "https://app.example.com",
        reason: REASON,
      }),
      201,
    );
    const org = await seedOrganization("Org One");
    const before = await partnerTablesText();

    for (const role of ["observer", "support"] as const) {
      expect((await call("GET", URL_PARTNERS, role)).statusCode).toBe(200);
      expect((await call("GET", partnerUrl(p.id), role)).statusCode).toBe(200);
      expect((await call("GET", `${partnerUrl(p.id)}/changes`, role)).statusCode).toBe(200);

      const writes: Array<["POST" | "PATCH", string, unknown]> = [
        ["POST", URL_PARTNERS, { name: "New Partner", reason: REASON }],
        ["PATCH", partnerUrl(p.id), { name: "Renamed", reason: REASON }],
        ["POST", `${partnerUrl(p.id)}/disable`, { reason: REASON }],
        ["POST", `${partnerUrl(p.id)}/enable`, { reason: REASON }],
        ["POST", `${partnerUrl(p.id)}/credentials`, { reason: REASON }],
        [
          "POST",
          `${partnerUrl(p.id)}/credentials/${issued.credential_id}/revoke`,
          { reason: REASON },
        ],
        [
          "POST",
          `${partnerUrl(p.id)}/origins`,
          { origin: "https://b.example.com", reason: REASON },
        ],
        ["POST", `${partnerUrl(p.id)}/origins/${origin.id}/remove`, { reason: REASON }],
        ["POST", `${partnerUrl(p.id)}/organizations/${org}/link`, { reason: REASON }],
        ["POST", `${partnerUrl(p.id)}/organizations/${org}/unlink`, { reason: REASON }],
      ];
      for (const [method, url, payload] of writes) {
        const res = await call(method, url, role, payload);
        expect(res.statusCode, `${role} ${method} ${url}`).toBe(403);
        expect(errorCode(res)).toBe("FORBIDDEN");
        expect(res.body).not.toContain('"key"');
      }
    }
    expect(await partnerTablesText()).toBe(before);
    expect((await createWithKey(issued.key, "ext-001")).statusCode).toBe(201);
  });

  it("answers 401 without a staff token", async () => {
    const p = await createPartner();
    expect((await call("GET", URL_PARTNERS)).statusCode).toBe(401);
    expect(
      (await call("POST", `${partnerUrl(p.id)}/credentials`, undefined, { reason: REASON }))
        .statusCode,
    ).toBe(401);
  });
});
