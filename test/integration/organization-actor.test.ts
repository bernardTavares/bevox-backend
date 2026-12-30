/**
 * Integration test — the organization actor guard on routes that use it, a
 * route of a module the caller was not given, and a route that still takes
 * only a Bevox login:
 *
 *   GET   /api/v1/organizations/{organization_id}   (organization actor)
 *   GET   /api/v1/realtime                          (organization actor)
 *   PATCH /api/v1/organizations/{organization_id}   (organization actor; not a partner's person)
 *   GET   /api/v1/organizations/{organization_id}/customers (organization actor, module `customers`)
 *   GET   /api/v1/organizations/{organization_id}/users     (Bevox login only)
 *
 * The partner key on the organization routes is covered by
 * test/integration/partner-organizations.test.ts.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. The
 * event stream is read over a real listening port (127.0.0.1, port chosen by
 * the system) with `fetch` and an `AbortController`, because an injected
 * request to a hijacked stream never ends. Embed access tokens are obtained
 * by the real path (a grant through `createGrant`, redeemed through the
 * redeem route), with keys, codes and tokens made at run time: no key, code
 * or token is written in this file. The two embed secrets are obviously fake
 * values. Each case removes every partner row and every Redis key and
 * restores the environment.
 *
 * The Bevox login is reached through its test seam (`x-test-clerk-organization`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true). No login keys are
 * configured (CLERK_JWKS_URL is removed), as in every integration test.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/organization-actor.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Grants from "@/modules/embed/grants.js";
import type * as Schemas from "@/modules/embed/schemas.js";
import type * as Service from "@/modules/partners/service.js";
import type * as Publish from "@/modules/realtime/publish.js";

import { clearTeam, seedMember } from "./helpers/team.js";

/** A second login, a member of Org Alpha only. */
const ALPHA_ONLY_LOGIN = "test_alpha_only_login";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const URL_REDEEM = "/api/v1/embed/grants/redeem";
const URL_REALTIME = "/api/v1/realtime";
const urlOrganization = (id: string) => `/api/v1/organizations/${id}`;
const urlCustomers = (id: string) => `/api/v1/organizations/${id}/customers`;
const urlUsers = (id: string) => `/api/v1/organizations/${id}/users`;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ORIGIN = "https://app.example.com";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_CODE_TTL_SECONDS",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

interface ErrorBody {
  error: { code: string; message: string };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let grants: typeof Grants;
let schemas: typeof Schemas;
let accessToken: typeof AccessToken;
let publish: typeof Publish;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;
let baseUrl: string | null = null;

let orgA = "";
let orgB = "";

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
  process.env.LOG_LEVEL = "warn";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  setEmbedEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  grants = await import("@/modules/embed/grants.js");
  schemas = await import("@/modules/embed/schemas.js");
  accessToken = await import("@/modules/embed/access-token.js");
  publish = await import("@/modules/realtime/publish.js");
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

async function seedOrganization(name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/**
 * An embed access token for a person of a partner in `orgA`, by the real
 * path: a partner with a key and an origin, a grant, then the redeem route.
 */
async function embedTokenForOrgA(): Promise<string> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  await svc.addOrigin(partner.id, ORIGIN, CLI);
  await svc.linkOrganization(partner.id, orgA, CLI);
  const body = schemas.embedGrantRequestSchema.parse({
    organization_id: orgA,
    person: { external_id: "u_123", name: "Test Person", role: "operator" },
    modules: ["diagnostic", "agenda"],
  });
  const grant = await grants.createGrant(
    { id: partner.id, credential_prefix: issued.prefix },
    body,
    new Date(),
  );
  const res = await app.inject({
    method: "POST",
    url: URL_REDEEM,
    headers: { authorization: `Bearer ${EMBED_SERVICE_SECRET}` },
    payload: { code: grant.code, origin: ORIGIN },
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { access_token: string }).access_token;
}

/** An embed access token for `orgA` signed two hours ago: long expired. */
async function expiredEmbedToken(): Promise<string> {
  const { token } = await accessToken.signEmbedAccessToken(
    {
      person_id: newId(),
      partner_id: newId(),
      organization_id: orgA,
      role: "operator",
      modules: ["diagnostic"],
    },
    new Date(Date.now() - 2 * 3600_000),
  );
  return token;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });

function get(url: string, headers: Record<string, string>): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers });
}

function patchOrganization(
  organizationId: string,
  headers: Record<string, string>,
  name: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "PATCH",
    url: urlOrganization(organizationId),
    headers: { ...headers, "idempotency-key": `patch-org-${newId()}` },
    payload: { name },
  });
}

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as ErrorBody).error.code;
}

async function listen(): Promise<string> {
  baseUrl ??= await app.listen({ port: 0, host: "127.0.0.1" });
  return baseUrl;
}

interface Stream {
  status: number;
  contentType: string | null;
  /** Reads until `text` has arrived (true) or `ms` have passed (false). */
  waitFor: (text: string, ms: number) => Promise<boolean>;
  received: () => string;
  close: () => Promise<void>;
}

/** Opens the organization's event stream over the real port. */
async function openStream(headers: Record<string, string>): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(`${await listen()}${URL_REALTIME}`, {
    headers,
    signal: controller.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // One read at a time: a read left behind by a timeout is reused by the
  // next call, so no chunk is lost.
  let pending: ReturnType<typeof reader.read> | null = null;
  let ended = false;

  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    received: () => buffer,
    async waitFor(text, ms) {
      const deadline = Date.now() + ms;
      while (!buffer.includes(text)) {
        const left = deadline - Date.now();
        if (left <= 0 || ended) return false;
        pending ??= reader.read();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), left);
        });
        const result = await Promise.race([pending, timeout]);
        clearTimeout(timer);
        if (result === "timeout") return false;
        pending = null;
        if (result.done) {
          ended = true;
          return false;
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
      return true;
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

/**
 * Publishes a marker on the organization's channel until the stream shows
 * it: the route subscribes after it has answered, so the first events could
 * be published before the subscription exists.
 */
async function waitUntilSubscribed(stream: Stream, organizationId: string): Promise<void> {
  const marker = `ready-${newId()}`;
  for (let i = 0; i < 50; i += 1) {
    await publish.publishRealtime(organizationId, "execution.updated", { marker });
    if (await stream.waitFor(marker, 100)) return;
  }
  throw new Error("the event stream never received the organization's events");
}

// ----- A partner's person -----

describe("organization read — a partner's person with an embed token", () => {
  it("answers 200 with its organization", async () => {
    const token = await embedTokenForOrgA();
    const res = await get(urlOrganization(orgA), bearer(token));
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { id: string; name: string };
    expect(body.id).toBe(orgA);
    expect(body.name).toBe("Org Alpha");
  });

  it("answers 403 FORBIDDEN for another organization", async () => {
    const token = await embedTokenForOrgA();
    const res = await get(urlOrganization(orgB), bearer(token));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("FORBIDDEN");
  });
});

describe("organization event stream — a partner's person with an embed token", () => {
  it("opens, delivers its organization's events and not another's", async () => {
    const token = await embedTokenForOrgA();
    const stream = await openStream(bearer(token));
    try {
      expect(stream.status).toBe(200);
      expect(stream.contentType).toContain("text/event-stream");
      expect(await stream.waitFor(": connected", 5_000)).toBe(true);
      await waitUntilSubscribed(stream, orgA);

      const other = `other-${newId()}`;
      const own = `own-${newId()}`;
      // Same publisher connection, in this order: had the other
      // organization's event been delivered, it would arrive before ours.
      await publish.publishRealtime(orgB, "execution.updated", { marker: other });
      await publish.publishRealtime(orgA, "execution.updated", { marker: own });
      expect(await stream.waitFor(own, 5_000)).toBe(true);
      expect(stream.received()).not.toContain(other);
    } finally {
      await stream.close();
    }
  });
});

describe("routes not open to a partner's person — refuse an embed token", () => {
  // The edit takes the organization actor but not a partner's person: 403.
  it("PATCH of the organization", async () => {
    const token = await embedTokenForOrgA();
    const res = await patchOrganization(orgA, bearer(token), "Org Alpha Renamed");
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(300);
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("FORBIDDEN");
    const row = await pool.query<{ name: string }>(`SELECT name FROM organizations WHERE id = $1`, [
      orgA,
    ]);
    expect(row.rows[0]!.name).toBe("Org Alpha");
  });

  // The customers list takes a partner's person, by the module: this token
  // asks for other modules, and is refused by that one. Never a 2xx.
  it("the customers list, without the customers module", async () => {
    const token = await embedTokenForOrgA();
    const res = await get(urlCustomers(orgA), bearer(token));
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(300);
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("FORBIDDEN");
    const { details } = (res.json() as { error: { details?: unknown } }).error;
    expect(details).toEqual({ module: "customers" });
  });

  // In this environment the login guard answers 401 UNAUTHENTICATED to an
  // embed token: no login keys are configured, and the login path accepts
  // only RS256 anyway. Never a 2xx.
  it("the older list of users (Bevox login only)", async () => {
    const token = await embedTokenForOrgA();
    const res = await get(urlUsers(orgA), bearer(token));
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(300);
    expect(res.statusCode, res.body).toBe(401);
    expect(errorCode(res)).toBe("UNAUTHENTICATED");
  });
});

describe("an expired embed token", () => {
  it("is refused with 401 on the organization read", async () => {
    const res = await get(urlOrganization(orgA), bearer(await expiredEmbedToken()));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorCode(res)).toBe("UNAUTHENTICATED");
  });

  it("is refused with 401 on the event stream", async () => {
    // Refused before the stream is hijacked, so an injected request ends.
    const res = await get(URL_REALTIME, bearer(await expiredEmbedToken()));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorCode(res)).toBe("UNAUTHENTICATED");
  });
});

// ----- A Bevox login, as before -----

describe("the two switched routes and PATCH — a Bevox login, as before", () => {
  // A login is let in only with an active membership in the organization:
  // the test seam's login is a member of both, a second login of Org Alpha
  // only. `clearTeam` removes them after each case.
  beforeEach(async () => {
    await seedMember(pool, { organizationId: orgA, role: "owner" });
    await seedMember(pool, { organizationId: orgB, role: "owner" });
    await seedMember(pool, { organizationId: orgA, role: "owner", clerkUserId: ALPHA_ONLY_LOGIN });
  });

  it("organization read: 200 for its organization, 403 for another", async () => {
    const own = await get(urlOrganization(orgA), login(orgA));
    expect(own.statusCode, own.body).toBe(200);
    expect((own.json() as { id: string }).id).toBe(orgA);

    // A member of Org Alpha only: the path's organization decides, whatever
    // the token's claim says.
    const other = await get(urlOrganization(orgB), {
      ...login(orgA),
      "x-test-clerk-user": ALPHA_ONLY_LOGIN,
    });
    expect(other.statusCode, other.body).toBe(403);
    expect(errorCode(other)).toBe("FORBIDDEN");
  });

  it("event stream: opens and delivers its organization's events", async () => {
    const stream = await openStream(login(orgA));
    try {
      expect(stream.status).toBe(200);
      expect(stream.contentType).toContain("text/event-stream");
      await waitUntilSubscribed(stream, orgA);
    } finally {
      await stream.close();
    }
  });

  it("PATCH of the organization works", async () => {
    const res = await patchOrganization(orgB, login(orgB), "Org Beta Renamed");
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { name: string }).name).toBe("Org Beta Renamed");
  });
});
