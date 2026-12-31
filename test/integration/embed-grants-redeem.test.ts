/**
 * Integration test — Bevox's embed server redeems a grant and reads a
 * partner's origins:
 *
 *   POST /api/v1/embed/grants/redeem
 *   GET  /api/v1/embed/partners/{public_id}/origins
 *
 * The token and the answer carry the person's effective access (its stored
 * access crossed with what the partner asked); a person whose membership is
 * not active cannot redeem. The access rules themselves are covered by
 * team-partner-door.test.ts.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`.
 * Partners, keys, origins and organization links are made through the
 * partners service, and grants through `createGrant`, with keys and codes
 * made at run time: no key, code or token is written in this file. The two
 * embed secrets are obviously fake values. Each case removes every partner
 * row, every link and every rate-limit counter, sets every seeded
 * organization back to active, and restores the environment.
 *
 * Logs: the app's logger is pointed at an in-memory stream, as in
 * partner-embed-grants.test.ts, so a case can check that no line carries a
 * code, a token or a secret.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/embed-grants-redeem.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Grants from "@/modules/embed/grants.js";
import type * as Schemas from "@/modules/embed/schemas.js";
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

const URL_REDEEM = "/api/v1/embed/grants/redeem";
const URL_GRANTS = "/api/v1/partner/embed-grants";
const urlOrigins = (publicId: string) =>
  `/api/v1/embed/partners/${encodeURIComponent(publicId)}/origins`;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";
const SERVICE = `Bearer ${EMBED_SERVICE_SECRET}`;

const ORIGIN = "https://app.example.com";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_CODE_TTL_SECONDS",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

interface AccessBody {
  access_token: string;
  expires_at: string;
  organization: { id: string; name: string };
  person: { id: string; external_id: string; name: string; role: string };
  partner: { id: string; public_id: string };
  modules: string[];
  hidden: string[];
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
let grants: typeof Grants;
let schemas: typeof Schemas;
let accessToken: typeof AccessToken;
let invalidMessage = "";
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

let orgA = "";
let orgB = "";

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
  grants = await import("@/modules/embed/grants.js");
  schemas = await import("@/modules/embed/schemas.js");
  accessToken = await import("@/modules/embed/access-token.js");
  ({ EMBED_GRANT_INVALID_MESSAGE: invalidMessage } = await import("@/shared/errors.js"));
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgA = await seedOrganization("Org Alpha");
  orgB = await seedOrganization("Org Beta");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL, status = 'active'`);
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

async function seedOrganization(name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  return id;
}

interface PartnerSetup {
  partnerId: string;
  publicId: string;
  key: string;
  prefix: string;
}

/** A partner with one key and one origin (`https://app.example.com`), linked to the organizations. */
async function partnerWith(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  await svc.addOrigin(partner.id, ORIGIN, CLI);
  for (const id of organizationIds) await svc.linkOrganization(partner.id, id, CLI);
  return {
    partnerId: partner.id,
    publicId: partner.public_id,
    key: issued.key,
    prefix: issued.prefix,
  };
}

/** A grant of the partner for the test person, in `orgA` unless told otherwise. */
async function grantFor(
  p: PartnerSetup,
  opts: { delivery?: "frame" | "direct"; organizationId?: string; now?: Date } = {},
): Promise<string> {
  const body = schemas.embedGrantRequestSchema.parse({
    organization_id: opts.organizationId ?? orgA,
    person: { external_id: "u_123", name: "Test Person", role: "operator" },
    modules: ["diagnostic", "billing"],
    ...(opts.delivery ? { delivery: opts.delivery } : {}),
  });
  const grant = await grants.createGrant(
    { id: p.partnerId, credential_prefix: p.prefix },
    body,
    opts.now ?? new Date(),
  );
  return grant.code;
}

function redeem(
  payload: Record<string, unknown>,
  authorization: string | null = SERVICE,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: URL_REDEEM,
    headers: authorization === null ? {} : { authorization },
    payload,
  });
}

function origins(
  publicId: string,
  authorization: string | null = SERVICE,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: urlOrigins(publicId),
    headers: authorization === null ? {} : { authorization },
  });
}

/** The error of a response, without its request id. */
function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

/** Asserts the one refusal of a redeem: same status, code and message, no details. */
function expectInvalid(res: LightMyRequestResponse, label: string): void {
  expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
  expect(errorOf(res), label).toEqual({ code: "EMBED_GRANT_INVALID", message: invalidMessage });
}

async function grantRow(): Promise<{
  redeemed_at: Date | null;
  redeemed_origin: string | null;
  person_id: string;
}> {
  const res = await pool.query(
    `SELECT redeemed_at, redeemed_origin, person_id FROM embed_grants ORDER BY created_at, id`,
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0];
}

// ----- Redeem -----

describe("POST /api/v1/embed/grants/redeem — redeem", () => {
  it("answers 200 with a token for the person's effective access, the display data and the expiry", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    const before = Date.now();
    const res = await redeem({ code, origin: ORIGIN });
    expect(res.statusCode, res.body).toBe(200);

    const body = res.json() as AccessBody;
    const row = await grantRow();
    expect(body).toEqual({
      access_token: expect.any(String),
      expires_at: expect.any(String),
      organization: { id: orgA, name: "Org Alpha" },
      person: { id: row.person_id, external_id: "u_123", name: "Test Person", role: "operator" },
      partner: { id: p.partnerId, public_id: p.publicId },
      // `billing` is not in the catalog: dropped at the grant. The person's
      // new membership follows the reception profile, which does not hide a
      // part of `diagnostic`.
      modules: ["diagnostic"],
      hidden: [],
    });

    const claims = await accessToken.verifyEmbedAccessToken(body.access_token);
    expect(claims).toEqual({
      person_id: row.person_id,
      partner_id: p.partnerId,
      organization_id: orgA,
      role: "operator",
      modules: ["diagnostic"],
      hidden: [],
    });

    const ahead = Date.parse(body.expires_at) - before;
    expect(ahead).toBeGreaterThanOrEqual(898_000);
    expect(ahead).toBeLessThanOrEqual(901_000);

    expect(row.redeemed_at).toBeInstanceOf(Date);
    expect(row.redeemed_at!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.redeemed_origin).toBe(ORIGIN);
  });

  it("normalizes the origin before comparing it", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    const res = await redeem({ code, origin: "https://APP.example.com/" });
    expect(res.statusCode, res.body).toBe(200);
    expect((await grantRow()).redeemed_origin).toBe(ORIGIN);
  });

  it("redeems a direct code with no origin, and with a null origin", async () => {
    const p = await partnerWith(orgA);
    const first = await redeem({ code: await grantFor(p, { delivery: "direct" }) });
    expect(first.statusCode, first.body).toBe(200);
    const row = await grantRow();
    expect(row.redeemed_at).toBeInstanceOf(Date);
    expect(row.redeemed_origin).toBeNull();

    await pool.query(`DELETE FROM embed_grants`);
    const second = await redeem({ code: await grantFor(p, { delivery: "direct" }), origin: null });
    expect(second.statusCode, second.body).toBe(200);
  });

  it("refuses the same code a second time", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    expect((await redeem({ code, origin: ORIGIN })).statusCode).toBe(200);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "second redeem");
  });

  it("lets exactly one of ten concurrent redeems of one code through", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => redeem({ code, origin: ORIGIN })),
    );
    const ok = results.filter((r) => r.statusCode === 200);
    const refused = results.filter((r) => r.statusCode !== 200);
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(9);
    for (const res of refused) expectInvalid(res, "concurrent");
  });
});

describe("POST /api/v1/embed/grants/redeem — refusals", () => {
  it("refuses an expired code through redeemGrant, and leaves it unclaimed", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    const later = new Date(Date.now() + 61_000);
    await expect(grants.redeemGrant({ code, origin: ORIGIN }, later)).rejects.toMatchObject({
      code: "EMBED_GRANT_INVALID",
      message: invalidMessage,
    });
    expect((await grantRow()).redeemed_at).toBeNull();
  });

  it("refuses an expired code through the route", async () => {
    const p = await partnerWith(orgA);
    // Created two minutes ago: its 60 s are over.
    const code = await grantFor(p, { now: new Date(Date.now() - 120_000) });
    expectInvalid(await redeem({ code, origin: ORIGIN }), "expired");
    expect((await grantRow()).redeemed_at).toBeNull();
  });

  it("refuses an unknown code", async () => {
    await partnerWith(orgA);
    expectInvalid(await redeem({ code: "test-unknown-code", origin: ORIGIN }), "unknown");
  });

  it.each([
    ["an origin that is not registered", "https://other.example.com"],
    ["an origin with a path", "https://app.example.com/path"],
    ["an http origin of the same host", "http://app.example.com"],
  ])("refuses a frame code with %s, and the code is spent", async (label, origin) => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    expectInvalid(await redeem({ code, origin }), label);
    expect((await grantRow()).redeemed_at).toBeInstanceOf(Date);
    expectInvalid(await redeem({ code, origin: ORIGIN }), `${label}, then the right origin`);
  });

  it("refuses a frame code with no origin, and the code is spent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    expectInvalid(await redeem({ code }), "no origin");
    expectInvalid(await redeem({ code, origin: ORIGIN }), "then the right origin");
  });

  it("refuses a frame code with a null origin, and the code is spent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    expectInvalid(await redeem({ code, origin: null }), "null origin");
    expectInvalid(await redeem({ code, origin: ORIGIN }), "then the right origin");
  });

  it("refuses a direct code with an origin, and the code is spent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p, { delivery: "direct" });
    expectInvalid(await redeem({ code, origin: ORIGIN }), "direct with origin");
    expectInvalid(await redeem({ code }), "then no origin");
  });

  it("refuses a code of a partner disabled since, and the code is spent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    await svc.setPartnerStatus(p.partnerId, "disabled", CLI);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "disabled partner");
    await svc.setPartnerStatus(p.partnerId, "active", CLI);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "partner enabled again");
  });

  it("redeems a code of an organization suspended since: only its AI is quiet", async () => {
    const p = await partnerWith(orgB);
    const code = await grantFor(p, { organizationId: orgB });
    await pool.query(`UPDATE organizations SET status = 'suspended' WHERE id = $1`, [orgB]);
    const res = await redeem({ code, origin: ORIGIN });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as AccessBody).organization.id).toBe(orgB);
  });

  it("refuses a code of an organization disabled since, and the code is spent", async () => {
    const p = await partnerWith(orgB);
    const code = await grantFor(p, { organizationId: orgB });
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [orgB]);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "disabled organization");
    await pool.query(`UPDATE organizations SET status = 'active' WHERE id = $1`, [orgB]);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "organization active again");
  });

  it("refuses a code of an organization unlinked from the partner since", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    await svc.unlinkOrganization(orgA, CLI);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "unlinked organization");
  });

  it("refuses a code of a person whose membership was disabled since, and the code is spent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    await pool.query(
      `UPDATE memberships SET status = 'disabled'
        WHERE id = (SELECT membership_id FROM partner_people WHERE external_id = 'u_123')`,
    );
    expectInvalid(await redeem({ code, origin: ORIGIN }), "disabled membership");
    expect((await grantRow()).redeemed_at).toBeInstanceOf(Date);
    await pool.query(`UPDATE memberships SET status = 'active'`);
    expectInvalid(await redeem({ code, origin: ORIGIN }), "membership active again");
  });

  it("answers 400 INVALID_INPUT for an invalid body and spends nothing", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    for (const payload of [
      {},
      { code: "" },
      { code, origin: ORIGIN, extra: true },
      { code, origin: "a".repeat(301) },
    ]) {
      const res = await redeem(payload);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect((await grantRow()).redeemed_at).toBeNull();
  });
});

describe("POST /api/v1/embed/grants/redeem — service secret", () => {
  it("answers 401 to a wrong, missing or malformed secret and spends nothing", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    for (const [label, header] of [
      ["missing", null],
      ["wrong", "Bearer test-wrong-service-secret-not-real-000"],
      ["malformed", `Token ${EMBED_SERVICE_SECRET}`],
      ["empty", "Bearer "],
    ] as const) {
      const res = await redeem({ code, origin: ORIGIN }, header);
      expect(res.statusCode, label).toBe(401);
      expect(errorOf(res).code, label).toBe("UNAUTHENTICATED");
    }
    expect((await grantRow()).redeemed_at).toBeNull();
    const ok = await redeem({ code, origin: ORIGIN });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("does not take a partner key on the redeem route", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    const res = await redeem({ code, origin: ORIGIN }, `Bearer ${p.key}`);
    expect(res.statusCode, res.body).toBe(401);
    expect((await grantRow()).redeemed_at).toBeNull();
  });

  it("does not take the service secret on the partner route", async () => {
    await partnerWith(orgA);
    const res = await app.inject({
      method: "POST",
      url: URL_GRANTS,
      headers: { authorization: SERVICE },
      payload: {
        organization_id: orgA,
        person: { external_id: "u_123", name: "Test Person", role: "operator" },
        modules: ["diagnostic"],
      },
    });
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });
});

// ----- Origins -----

describe("GET /api/v1/embed/partners/{public_id}/origins", () => {
  it("lists the partner's origins in the order they were added", async () => {
    const p = await partnerWith();
    await svc.addOrigin(p.partnerId, "https://b.example.com", CLI);
    await svc.addOrigin(p.partnerId, "http://localhost:3000", CLI);
    const res = await origins(p.publicId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      origins: [ORIGIN, "https://b.example.com", "http://localhost:3000"],
    });
  });

  it("answers an empty list for an unknown, a malformed and a disabled partner", async () => {
    const disabled = await partnerWith();
    await svc.setPartnerStatus(disabled.partnerId, "disabled", CLI);
    for (const [label, publicId] of [
      ["unknown", keys.newPublicId()],
      ["malformed", "not-a-public-id"],
      ["a partner's uuid", disabled.partnerId],
      ["disabled", disabled.publicId],
    ] as const) {
      const res = await origins(publicId);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(200);
      expect(res.json(), label).toEqual({ origins: [] });
    }
  });

  it("answers 401 to a wrong or missing secret, and to a partner key", async () => {
    const p = await partnerWith();
    for (const header of [
      null,
      "Bearer test-wrong-service-secret-not-real-000",
      `Bearer ${p.key}`,
    ]) {
      const res = await origins(p.publicId, header);
      expect(res.statusCode, res.body).toBe(401);
      expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    }
  });
});

// ----- Feature off -----

describe("embed service routes — feature off", () => {
  it("answer 501 on both routes when the two embed secrets are absent", async () => {
    const p = await partnerWith(orgA);
    const code = await grantFor(p);
    delete process.env.EMBED_JWT_SECRET;
    delete process.env.EMBED_SERVICE_SECRET;
    resetEnvCache();

    for (const header of [null, SERVICE]) {
      const r = await redeem({ code, origin: ORIGIN }, header);
      expect(r.statusCode, r.body).toBe(501);
      expect(errorOf(r).code).toBe("NOT_IMPLEMENTED");
      const o = await origins(p.publicId, header);
      expect(o.statusCode, o.body).toBe(501);
      expect(errorOf(o).code).toBe("NOT_IMPLEMENTED");
    }
    expect((await grantRow()).redeemed_at).toBeNull();
  });
});

// ----- Secrets stay out -----

describe("embed service routes — nothing secret leaks", () => {
  it("puts no code, token or secret in an error body, and none in the logs", async () => {
    const p = await partnerWith(orgA, orgB);
    const okCode = await grantFor(p);
    const ok = await redeem({ code: okCode, origin: ORIGIN });
    expect(ok.statusCode, ok.body).toBe(200);
    const token = (ok.json() as AccessBody).access_token;

    const codes = [
      await grantFor(p),
      await grantFor(p),
      await grantFor(p, { delivery: "direct" }),
      await grantFor(p, { now: new Date(Date.now() - 120_000) }),
    ];
    const refusals = [
      await redeem({ code: okCode, origin: ORIGIN }),
      await redeem({ code: codes[0]!, origin: "https://other.example.com" }),
      await redeem({ code: codes[1]! }),
      await redeem({ code: codes[2]!, origin: ORIGIN }),
      await redeem({ code: codes[3]!, origin: ORIGIN }),
      await redeem({ code: "test-unknown-code", origin: ORIGIN }),
      await redeem(
        { code: okCode, origin: ORIGIN },
        "Bearer test-wrong-service-secret-not-real-000",
      ),
      await redeem({ code: okCode, origin: ORIGIN }, `Bearer ${p.key}`),
    ];

    const secrets = [okCode, ...codes, token, EMBED_SERVICE_SECRET, EMBED_JWT_SECRET, p.key];
    for (const res of refusals) {
      expect([400, 401]).toContain(res.statusCode);
      expect(errorOf(res).details).toBeUndefined();
      for (const secret of secrets) expect(res.body).not.toContain(secret);
    }
    // Every refusal of a code is the same, whatever the reason.
    const invalid = refusals.filter((r) => r.statusCode === 400).map(errorOf);
    expect(invalid).toHaveLength(6);
    for (const e of invalid) expect(e).toEqual(invalid[0]);

    await new Promise((resolve) => setTimeout(resolve, 50));
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of secrets) expect(logged).not.toContain(secret);
  });
});
