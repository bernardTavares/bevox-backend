/**
 * Integration test — a partner asks for an embed grant:
 *
 *   POST /api/v1/partner/embed-grants
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`.
 * Partners, keys and organization links are made through the partners
 * service, with keys issued at run time: no partner key is written in this
 * file. The two embed secrets are obviously fake values. Five organizations
 * are seeded once (one suspended, one disabled); each case removes every partner row,
 * every link and every rate-limit counter, and restores the environment.
 *
 * Logs: the app's logger is pointed at an in-memory stream (pino's stream
 * symbol on the root logger, which every child logger inherits), so a case
 * can check that no line carries a key or a code.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/partner-embed-grants.test.ts
 */
import { createHash } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Keys from "@/modules/partners/keys.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const URL_GRANTS = "/api/v1/partner/embed-grants";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_CODE_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

interface GrantBody {
  code: string;
  expires_at: string;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let keys: typeof Keys;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

let orgActive = "";
let orgOther = "";
let orgFree = "";
let orgSuspended = "";
let orgDisabled = "";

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
  process.env.LOG_LEVEL = "info";
  setEmbedEnv();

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
  keys = await import("@/modules/partners/keys.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgActive = await seedOrganization("Org Alpha", "active");
  orgOther = await seedOrganization("Org Beta", "active");
  orgFree = await seedOrganization("Org Gamma", "active");
  orgSuspended = await seedOrganization("Org Delta", "suspended");
  orgDisabled = await seedOrganization("Org Epsilon", "disabled");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM embed_grants`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  setEmbedEnv();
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

function setEmbedEnv(): void {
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

async function seedOrganization(
  name: string,
  status: "active" | "suspended" | "disabled",
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR',$3)`,
    [id, name, status],
  );
  return id;
}

interface PartnerSetup {
  partnerId: string;
  key: string;
  prefix: string;
  credentialId: string;
}

/** A partner with one key, linked to the given organizations. */
async function partnerWith(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await svc.linkOrganization(partner.id, id, CLI);
  return {
    partnerId: partner.id,
    key: issued.key,
    prefix: issued.prefix,
    credentialId: issued.credential_id,
  };
}

function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organization_id: orgActive,
    person: {
      external_id: "u_123",
      name: "Test Person",
      email: "person@example.com",
      role: "admin",
    },
    modules: ["diagnostic", "billing"],
    ...over,
  };
}

function post(
  authorization: string | undefined,
  payload: unknown,
  remoteAddress?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: URL_GRANTS,
    headers: authorization === undefined ? {} : { authorization },
    payload: payload as Record<string, unknown>,
    ...(remoteAddress ? { remoteAddress } : {}),
  });
}

function bearer(key: string): string {
  return `Bearer ${key}`;
}

/** The error of a response, without its request id. */
function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function count(table: string): Promise<number> {
  const res = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return res.rows[0]!.n;
}

/** How many rows of any table of the public schema contain `text` in any column. */
async function rowsContainingAnywhere(text: string): Promise<number> {
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
  );
  let total = 0;
  for (const { table_name } of tables.rows) {
    const res = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${table_name}" t WHERE strpos(t::text, $1) > 0`,
      [text],
    );
    total += res.rows[0]!.n;
  }
  return total;
}

async function grantRows(): Promise<
  Array<{
    code_hash: string;
    delivery: string;
    modules: string[];
    redeemed_at: Date | null;
    redeemed_origin: string | null;
    expires_at: Date;
    partner_id: string;
    organization_id: string;
    person_id: string;
  }>
> {
  const res = await pool.query(
    `SELECT code_hash, delivery, modules, redeemed_at, redeemed_origin, expires_at,
            partner_id, organization_id, person_id
       FROM embed_grants ORDER BY created_at, id`,
  );
  return res.rows;
}

async function peopleRows(): Promise<
  Array<{
    id: string;
    external_id: string;
    name: string;
    email: string | null;
    role: string;
    first_seen_at: Date;
    last_seen_at: Date;
  }>
> {
  const res = await pool.query(
    `SELECT id, external_id, name, email, role, first_seen_at, last_seen_at
       FROM partner_people ORDER BY first_seen_at, id`,
  );
  return res.rows;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ----- Cases -----

describe("POST /api/v1/partner/embed-grants — grant", () => {
  it("answers 201 for a suspended organization of the partner: only its AI is quiet", async () => {
    const p = await partnerWith(orgSuspended);
    const res = await post(bearer(p.key), body({ organization_id: orgSuspended }));
    expect(res.statusCode, res.body).toBe(201);
    expect(await grantRows()).toHaveLength(1);
  });

  it("answers 201 with a code and an expiry about 60 s ahead, and stores only the hash", async () => {
    const p = await partnerWith(orgActive);
    const before = Date.now();
    const res = await post(bearer(p.key), body());
    expect(res.statusCode, res.body).toBe(201);

    const grant = res.json() as GrantBody;
    expect(Object.keys(grant).sort()).toEqual(["code", "expires_at"]);
    expect(grant.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ahead = Date.parse(grant.expires_at) - before;
    expect(ahead).toBeGreaterThanOrEqual(59_000);
    expect(ahead).toBeLessThanOrEqual(61_000);

    const grants = await grantRows();
    expect(grants).toHaveLength(1);
    expect(grants[0]!.code_hash).toBe(sha256(grant.code));
    expect(grants[0]!.delivery).toBe("frame");
    // `billing` is not in the catalog: dropped, not refused.
    expect(grants[0]!.modules).toEqual(["diagnostic"]);
    expect(grants[0]!.redeemed_at).toBeNull();
    expect(grants[0]!.redeemed_origin).toBeNull();
    expect(grants[0]!.expires_at.toISOString()).toBe(grant.expires_at);
    expect(grants[0]!.partner_id).toBe(p.partnerId);
    expect(grants[0]!.organization_id).toBe(orgActive);

    const people = await peopleRows();
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      id: grants[0]!.person_id,
      external_id: "u_123",
      name: "Test Person",
      email: "person@example.com",
      role: "admin",
    });

    expect(await rowsContainingAnywhere(grant.code)).toBe(0);
  });

  it("updates the person on a second grant and makes a second grant", async () => {
    const p = await partnerWith(orgActive);
    const first = await post(bearer(p.key), body());
    expect(first.statusCode, first.body).toBe(201);
    const [before] = await peopleRows();
    await sleep(20);

    const second = await post(
      bearer(p.key),
      body({
        person: { external_id: "u_123", name: "Renamed Person", role: "operator" },
      }),
    );
    expect(second.statusCode, second.body).toBe(201);
    expect((second.json() as GrantBody).code).not.toBe((first.json() as GrantBody).code);

    const people = await peopleRows();
    expect(people).toHaveLength(1);
    expect(people[0]!.id).toBe(before!.id);
    expect(people[0]!.name).toBe("Renamed Person");
    expect(people[0]!.role).toBe("operator");
    expect(people[0]!.email).toBeNull();
    expect(people[0]!.first_seen_at.getTime()).toBe(before!.first_seen_at.getTime());
    expect(people[0]!.last_seen_at.getTime()).toBeGreaterThan(before!.last_seen_at.getTime());

    const grants = await grantRows();
    expect(grants).toHaveLength(2);
    expect(grants.every((g) => g.person_id === before!.id)).toBe(true);
  });

  it("stores direct delivery as direct", async () => {
    const p = await partnerWith(orgActive);
    const res = await post(bearer(p.key), body({ delivery: "direct" }));
    expect(res.statusCode, res.body).toBe(201);
    const grants = await grantRows();
    expect(grants.map((g) => g.delivery)).toEqual(["direct"]);
  });

  it("sets last_used_at of the credential after a valid request", async () => {
    const p = await partnerWith(orgActive);
    const res = await post(bearer(p.key), body());
    expect(res.statusCode, res.body).toBe(201);

    let lastUsed: Date | null = null;
    for (let i = 0; i < 50 && lastUsed === null; i++) {
      const row = await pool.query<{ last_used_at: Date | null }>(
        `SELECT last_used_at FROM partner_credentials WHERE id = $1`,
        [p.credentialId],
      );
      lastUsed = row.rows[0]!.last_used_at;
      if (lastUsed === null) await sleep(20);
    }
    expect(lastUsed).not.toBeNull();
  });
});

describe("POST /api/v1/partner/embed-grants — refusals", () => {
  it("answers the same 401 for every key that is not a valid, active one", async () => {
    const p = await partnerWith(orgActive);
    const revoked = await partnerWith();
    await svc.revokeCredential(revoked.prefix, CLI);
    const disabled = await partnerWith();
    await svc.setPartnerStatus(disabled.partnerId, "disabled", CLI);
    const unknown = keys.issuePartnerKey();
    const wrongSecret = `bvxp_${p.prefix}_${unknown.key.slice(-43)}`;

    const cases: Array<[string, string | undefined]> = [
      ["no authorization", undefined],
      ["malformed key", "Bearer not-a-partner-key"],
      ["unknown prefix", bearer(unknown.key)],
      ["wrong secret", bearer(wrongSecret)],
      ["revoked key", bearer(revoked.key)],
      ["disabled partner", bearer(disabled.key)],
    ];
    const errors: Array<ReturnType<typeof errorOf>> = [];
    for (const [label, header] of cases) {
      const res = await post(header, body());
      expect(res.statusCode, label).toBe(401);
      errors.push(errorOf(res));
    }
    expect(errors[0]!.code).toBe("UNAUTHENTICATED");
    for (const e of errors) expect(e).toEqual(errors[0]);
    expect(await count("embed_grants")).toBe(0);
    expect(await count("partner_people")).toBe(0);
  });

  it("answers the same 404 for an organization that is not an open one of the partner", async () => {
    const p = await partnerWith(orgActive, orgDisabled);
    await partnerWith(orgOther);
    const missing = newId();

    for (const [label, id] of [
      ["another partner's", orgOther],
      ["no partner", orgFree],
      ["does not exist", missing],
      ["disabled", orgDisabled],
    ] as const) {
      const res = await post(bearer(p.key), body({ organization_id: id }));
      expect(res.statusCode, label).toBe(404);
      expect(errorOf(res), label).toEqual({
        code: "NOT_FOUND",
        message: `Organization "${id}" not found`,
        details: { resource: "Organization", id },
      });
    }
    expect(await count("embed_grants")).toBe(0);
    expect(await count("partner_people")).toBe(0);
  });

  it("answers 400 for an invalid body and writes nothing", async () => {
    const p = await partnerWith(orgActive);
    for (const payload of [
      body({ modules: [] }),
      body({ modules: ["agenda", "agenda"] }),
      body({ delivery: "popup" }),
      body({ extra: true }),
      body({ person: { external_id: "u_1", name: "Test Person", role: "superuser" } }),
    ]) {
      const res = await post(bearer(p.key), payload);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await count("embed_grants")).toBe(0);
    expect(await count("partner_people")).toBe(0);
  });

  it("answers 501 when the two embed secrets are absent, before checking the key", async () => {
    delete process.env.EMBED_JWT_SECRET;
    delete process.env.EMBED_SERVICE_SECRET;
    resetEnvCache();
    const p = await partnerWith(orgActive);

    for (const header of [undefined, bearer(p.key)]) {
      const res = await post(header, body());
      expect(res.statusCode, res.body).toBe(501);
      expect(errorOf(res).code).toBe("NOT_IMPLEMENTED");
    }
    expect(await count("embed_grants")).toBe(0);
  });
});

describe("POST /api/v1/partner/embed-grants — rate limits", () => {
  it("answers 429 past PARTNER_RATE_LIMIT_PER_MINUTE for one key", async () => {
    process.env.PARTNER_RATE_LIMIT_PER_MINUTE = "2";
    resetEnvCache();
    const p = await partnerWith(orgActive);

    expect((await post(bearer(p.key), body())).statusCode).toBe(201);
    expect((await post(bearer(p.key), body())).statusCode).toBe(201);
    const over = await post(bearer(p.key), body());
    expect(over.statusCode, over.body).toBe(429);
    expect(errorOf(over).code).toBe("RATE_LIMITED");
    expect(over.headers["retry-after"]).toBeDefined();
    expect(await count("embed_grants")).toBe(2);
  });

  it("answers 429 to a burst of invalid keys from one address once past 300 a minute", async () => {
    const address = "203.0.113.7";
    for (let i = 0; i < 300; i++) {
      const res = await post("Bearer not-a-partner-key", body(), address);
      expect(res.statusCode, `request ${i + 1}`).toBe(401);
    }
    const over = await post("Bearer not-a-partner-key", body(), address);
    expect(over.statusCode, over.body).toBe(429);
    expect(errorOf(over).code).toBe("RATE_LIMITED");

    // Another address is not affected.
    const p = await partnerWith(orgActive);
    const other = await post(bearer(p.key), body(), "203.0.113.8");
    expect(other.statusCode, other.body).toBe(201);
  }, 60_000);
});

describe("POST /api/v1/partner/embed-grants — secrets stay out", () => {
  it("puts no key and no other code in a response body, and none in the logs", async () => {
    const p = await partnerWith(orgActive);
    const revoked = await partnerWith();
    await svc.revokeCredential(revoked.prefix, CLI);

    const ok = await post(bearer(p.key), body());
    expect(ok.statusCode, ok.body).toBe(201);
    const code = (ok.json() as GrantBody).code;
    const responses = [
      ok,
      await post(bearer(revoked.key), body()),
      await post(bearer(`${p.key}x`), body()),
      await post(bearer(p.key), body({ modules: [] })),
      await post(bearer(p.key), body({ organization_id: orgFree })),
    ];

    const secrets = [p.key, revoked.key, p.key.slice(-43), revoked.key.slice(-43)];
    for (const res of responses) {
      for (const secret of secrets) expect(res.body).not.toContain(secret);
    }
    for (const res of responses.slice(1)) expect(res.body).not.toContain(code);
    // The grant answer carries its own code and nothing else.
    expect(ok.json()).toEqual({ code, expires_at: expect.any(String) });

    await sleep(50);
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of [...secrets, code, p.prefix, revoked.prefix]) {
      expect(logged).not.toContain(secret);
    }
  });
});
