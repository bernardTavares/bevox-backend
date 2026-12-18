/**
 * Integration test — the organization role guard (`requireOrganizationRole()`)
 * behind the actor and scope guards, on the real server.
 *
 * No route of the product uses the guard yet, so this file adds one test-only
 * route to the app that `buildServer()` returns, before it is ready:
 *
 *   GET /__test/organizations/{organization_id}/role-check
 *     preHandler: requireOrganizationActor(), requireOrganizationScope(),
 *                 requireOrganizationRole({ minimum: "operator", module: "faq" })
 *     200 { role: req.orgRole }
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Partners and
 * keys are made through the partners service, with keys issued at run time:
 * no partner key is written in this file. Embed access tokens are signed at
 * run time with an obviously fake secret, for a partner's person seeded with
 * its membership. Each case removes every person, membership, partner row,
 * audit event and Redis key it may have made and restores the environment.
 *
 * The Bevox login is reached through its test seam (`x-test-clerk-organization`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true), as `test_clerk_user`; the
 * membership a case seeds for that login decides its role. A partner's
 * person's access is its membership's, crossed with what its token asks.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/organization-role.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Service from "@/modules/partners/service.js";

import {
  clearTeam,
  type MemberStatus,
  seedMember,
  seedPartnerPerson,
  setMemberAdjustments,
} from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const LOGIN_CLERK_USER = "test_clerk_user";
const roleCheckUrl = (id: string) => `/__test/organizations/${id}/role-check`;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let accessToken: typeof AccessToken;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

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
  setEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  // The test-only route: the three guards in a route's order, then the role.
  app.get(
    "/__test/organizations/:organization_id/role-check",
    {
      preHandler: [
        app.requireOrganizationActor(),
        app.requireOrganizationScope(),
        app.requireOrganizationRole({ minimum: "operator", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole }),
  );
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  accessToken = await import("@/modules/embed/access-token.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgA = await seedOrganization("Example Organization A");
  orgB = await seedOrganization("Example Organization B");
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

/** The test login's membership: its organization, role and status. */
async function seedLogin(
  organizationId: string,
  role: string,
  status: MemberStatus = "active",
): Promise<void> {
  await seedMember(pool, { organizationId, role, status, clerkUserId: LOGIN_CLERK_USER });
}

interface PartnerSetup {
  partnerId: string;
  key: string;
}

/** A partner with one key, owning `organizationId`. */
async function partnerOwning(organizationId: string): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  await svc.linkOrganization(partner.id, organizationId, CLI);
  return { partnerId: partner.id, key: issued.key };
}

interface PersonOptions {
  /** The role of the person's membership. Default: the role the token asks. */
  stored?: string;
  status?: MemberStatus;
  adjustments?: Record<string, unknown>;
}

/**
 * An embed access token for a person of a partner in `orgA`, asking `role`
 * and `modules`, for a `partner_people` row linked to a membership.
 */
async function personToken(
  role: string,
  modules: string[],
  options: PersonOptions = {},
): Promise<string> {
  const p = await partnerOwning(orgA);
  const person = await seedPartnerPerson(pool, {
    partnerId: p.partnerId,
    organizationId: orgA,
    role: options.stored ?? role,
    status: options.status ?? "active",
  });
  if (options.adjustments) {
    await setMemberAdjustments(pool, person.membershipId, options.adjustments);
  }
  const { token } = await accessToken.signEmbedAccessToken({
    person_id: person.partnerPersonId,
    partner_id: p.partnerId,
    organization_id: orgA,
    role: role as AccessToken.EmbedAccessClaims["role"],
    modules,
  });
  return token;
}

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

function check(organizationId: string, headers: Record<string, string> = {}) {
  return app.inject({ method: "GET", url: roleCheckUrl(organizationId), headers });
}

function errorOf(res: LightMyRequestResponse): ErrorBody["error"] {
  return (res.json() as ErrorBody).error;
}

// ----- A Bevox login: the role of its membership decides -----

describe("a Bevox login", () => {
  for (const role of ["operator", "admin", "owner"] as const) {
    it(`passes with the role ${role}`, async () => {
      await seedLogin(orgA, role);
      const res = await check(orgA, login(orgA));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role });
    });
  }

  it("403 for professional_viewer, naming the role required", async () => {
    await seedLogin(orgA, "professional_viewer");
    const res = await check(orgA, login(orgA));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });

  it("403 without a membership", async () => {
    const res = await check(orgA, login(orgA));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  it("403 when the membership is in another organization", async () => {
    await seedLogin(orgB, "owner");
    const res = await check(orgA, login(orgA));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 when the membership's status is ${status}`, async () => {
      await seedLogin(orgA, "owner", status);
      const res = await check(orgA, login(orgA));
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
    });
  }
});

// ----- A partner's person: its membership, crossed with the token -----

describe("a partner's person", () => {
  it("passes with the module and the role operator", async () => {
    const token = await personToken("operator", ["faq", "agenda"]);
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "operator" });
  });

  it("403 naming the module for professional_viewer: the role does not reach the module", async () => {
    const token = await personToken("professional_viewer", ["faq"], { stored: "owner" });
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("403 without the module", async () => {
    const token = await personToken("owner", ["agenda"]);
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("a token asking a higher role than stored gets the stored one", async () => {
    const token = await personToken("owner", ["faq"], { stored: "operator" });
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "operator" });
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 when the membership is ${status}`, async () => {
      const token = await personToken("owner", ["faq"], { status });
      const res = await check(orgA, bearer(token));
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
      expect(errorOf(res).details).toBeUndefined();
    });
  }

  it("403 naming the module when the stored access lost it, though the token asks for it", async () => {
    const token = await personToken("owner", ["faq"], {
      adjustments: { remove_modules: ["faq"] },
    });
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("403 for a token whose person is not there", async () => {
    const p = await partnerOwning(orgA);
    const { token } = await accessToken.signEmbedAccessToken({
      person_id: newId(),
      partner_id: p.partnerId,
      organization_id: orgA,
      role: "owner",
      modules: ["faq"],
    });
    const res = await check(orgA, bearer(token));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });
});

// ----- A partner key: no role, only its own organizations -----

describe("a partner key", () => {
  it("passes on its own organization, with the role partner", async () => {
    const p = await partnerOwning(orgA);
    const res = await check(orgA, bearer(p.key));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "partner" });
  });

  it("404 on another partner's organization, from the actor guard", async () => {
    const mine = await partnerOwning(orgA);
    await partnerOwning(orgB);
    const res = await check(orgB, bearer(mine.key));
    expect(res.statusCode, res.body).toBe(404);
    expect(errorOf(res).code).toBe("NOT_FOUND");
  });
});

describe("no credentials", () => {
  it("401", async () => {
    const res = await check(orgA);
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });
});
