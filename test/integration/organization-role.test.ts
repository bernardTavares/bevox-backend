/**
 * Integration test — the organization role guard (`requireOrganizationRole()`)
 * behind the actor and scope guards, on the real server.
 *
 * Two kinds of route. The product's own that use the guard, every one of
 * `FAQ_ROUTES` and `TEAM_ROUTES`: a login without the route's module is
 * refused on each, naming the module. And one test-only route, added to the
 * app that `buildServer()` returns before it is ready, for each kind of
 * caller:
 *
 *   GET /__test/organizations/{organization_id}/role-check
 *     preHandler: requireOrganizationActor(), requireOrganizationScope(),
 *                 requireOrganizationRole({ minimum: "operator", module: "faq" })
 *     200 { role: req.orgRole }
 *
 * And five more test-only routes, one for each area of a business (services,
 * professionals, customers, agenda, autonomy), each asking only for the
 * lowest role and for its area: what refuses a caller there is the access,
 * as the migrations left it in the platform profiles, never the route.
 *
 *   GET /__test/organizations/{organization_id}/area-check/{area}
 *     preHandler: requireOrganizationActor(), requireOrganizationScope(),
 *                 requireOrganizationRole({ minimum: "professional_viewer", module: area })
 *     200 { role: req.orgRole }
 *
 * The same route for the approvals and for the conversations, and for each of
 * the two one more that asks what the catalog says of them, the role
 * `operator`, as a route of theirs will: a professional is refused there by
 * the role, and where only the access is asked, by the access.
 *
 *   GET /__test/organizations/{organization_id}/operator-check/{area}
 *     preHandler: requireOrganizationActor(), requireOrganizationScope(),
 *                 requireOrganizationRole({ minimum: "operator", module: area })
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
 * membership a case seeds for that login decides its role, and the
 * membership's profile and adjustments its modules. A partner's person's
 * access is its membership's, crossed with what its token asks.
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
import type * as FaqRouteTable from "@/modules/faq/route-table.js";
import type * as Service from "@/modules/partners/service.js";
import type * as TeamRouteTable from "@/modules/team/route-table.js";

import {
  clearTeam,
  type MemberStatus,
  seedMember,
  seedPartnerPerson,
  setMemberAdjustments,
  setMemberRole,
  setMemberStatus,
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

/** The areas of a business, in the catalog's order. */
const AREAS = ["services", "professionals", "customers", "agenda", "autonomy"] as const;
type Area = (typeof AREAS)[number];
const areaCheckUrl = (id: string, area: Area) => `/__test/organizations/${id}/area-check/${area}`;
/** The areas each platform profile holds, by the role of the profile. */
const AREAS_OF_ROLE: Record<string, readonly Area[]> = {
  owner: AREAS,
  admin: AREAS,
  operator: ["services", "professionals", "customers", "agenda"],
  professional_viewer: ["agenda"],
};

/** The two areas where a customer waits for a person: what the customer wrote and what the AI answers. */
const WAITING = ["approvals", "conversations"] as const;
type Waiting = (typeof WAITING)[number];
const waitingCheckUrl = (id: string, area: Waiting) =>
  `/__test/organizations/${id}/area-check/${area}`;
const operatorCheckUrl = (id: string, area: Waiting) =>
  `/__test/organizations/${id}/operator-check/${area}`;
/** The eight modules a partner or a profile could name before the two existed. */
const OLDER_MODULES = ["diagnostic", "faq", "team", ...AREAS];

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
let faqRoutes: typeof FaqRouteTable.FAQ_ROUTES;
let teamRoutes: typeof TeamRouteTable.TEAM_ROUTES;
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
  // One test-only route per area, asking only for the lowest role.
  for (const area of AREAS) {
    app.get(
      `/__test/organizations/:organization_id/area-check/${area}`,
      {
        preHandler: [
          app.requireOrganizationActor(),
          app.requireOrganizationScope(),
          app.requireOrganizationRole({ minimum: "professional_viewer", module: area }),
        ],
      },
      async (req) => ({ role: req.orgRole }),
    );
  }
  // The same for the approvals and the conversations, and one more each that
  // asks the role the catalog gives them.
  for (const area of WAITING) {
    app.get(
      `/__test/organizations/:organization_id/area-check/${area}`,
      {
        preHandler: [
          app.requireOrganizationActor(),
          app.requireOrganizationScope(),
          app.requireOrganizationRole({ minimum: "professional_viewer", module: area }),
        ],
      },
      async (req) => ({ role: req.orgRole }),
    );
    app.get(
      `/__test/organizations/:organization_id/operator-check/${area}`,
      {
        preHandler: [
          app.requireOrganizationActor(),
          app.requireOrganizationScope(),
          app.requireOrganizationRole({ minimum: "operator", module: area }),
        ],
      },
      async (req) => ({ role: req.orgRole }),
    );
  }
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  accessToken = await import("@/modules/embed/access-token.js");
  ({ FAQ_ROUTES: faqRoutes } = await import("@/modules/faq/route-table.js"));
  ({ TEAM_ROUTES: teamRoutes } = await import("@/modules/team/route-table.js"));
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgA = await seedOrganization("Example Organization A");
  orgB = await seedOrganization("Example Organization B");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL, status = 'active'`);
  await pool.query(`DELETE FROM audit_events`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM access_profiles WHERE organization_id IS NOT NULL`);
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
): Promise<string> {
  const member = await seedMember(pool, {
    organizationId,
    role,
    status,
    clerkUserId: LOGIN_CLERK_USER,
  });
  return member.membershipId;
}

/** The test login's membership with a profile of the organization's own: the role and these modules. */
async function seedLoginWithProfile(
  organizationId: string,
  role: string,
  modules: string[],
): Promise<string> {
  const membershipId = await seedLogin(organizationId, role);
  const profileId = newId();
  await pool.query(
    `INSERT INTO access_profiles (id, organization_id, name, role, modules)
     VALUES ($1, $2, 'Test Profile', $3::user_role, $4::jsonb)`,
    [
      profileId,
      organizationId,
      role,
      JSON.stringify(modules.map((module) => ({ module, hidden: [] }))),
    ],
  );
  await pool.query(`UPDATE memberships SET profile_id = $1 WHERE id = $2`, [
    profileId,
    membershipId,
  ]);
  return membershipId;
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

interface ModuleRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  write: boolean;
}

/** The routes of the module `team`: all of its table but `me`, which is of no module. */
const teamModuleRoutes = () => teamRoutes.filter((route) => !route.skipModule);

/**
 * One request to a route of a module: made-up ids in the path, and on a write
 * `{}` as the body and no Idempotency-Key, since a refusal of the guard comes
 * before both are looked at.
 */
function callRoute(
  organizationId: string,
  module: "faq" | "team",
  route: ModuleRoute,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  const path = route.path.replace(/:[a-z_]+/g, () => newId());
  return app.inject({
    method: route.method,
    url: `/api/v1/organizations/${organizationId}/${module}${path}`,
    headers,
    ...(route.write ? { payload: {} } : {}),
  });
}

function getOf(
  organizationId: string,
  path: string,
  headers: Record<string, string> = login(organizationId),
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: `/api/v1/organizations/${organizationId}${path}`,
    headers,
  });
}

/** The 403 of the guard with exactly these details (undefined: none). */
function expectRefused(
  res: LightMyRequestResponse,
  details: Record<string, unknown> | undefined,
  label = "",
): void {
  expect(res.statusCode, `${label} ${res.body}`).toBe(403);
  expect(errorOf(res).code, label).toBe("FORBIDDEN");
  expect(errorOf(res).details, label).toEqual(details);
}

async function modulesOfMe(organizationId: string): Promise<string[]> {
  const res = await getOf(organizationId, "/team/me");
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { access: { modules: string[] } }).access.modules;
}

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

// ----- A Bevox login: the module, on every route of a module -----

describe("a Bevox login on the routes of the modules", () => {
  it("an admin without either module is refused on the 52 routes, each naming its module", async () => {
    await seedLoginWithProfile(orgA, "admin", ["diagnostic"]);

    expect(faqRoutes).toHaveLength(37);
    for (const route of faqRoutes) {
      const res = await callRoute(orgA, "faq", route);
      expectRefused(res, { module: "faq" }, `${route.method} ${route.path}`);
    }

    expect(teamModuleRoutes()).toHaveLength(15);
    for (const route of teamModuleRoutes()) {
      const res = await callRoute(orgA, "team", route);
      expectRefused(res, { module: "team" }, `${route.method} ${route.path}`);
    }

    // Its own membership is of no module: it reads it, and sees what it has.
    expect(await modulesOfMe(orgA)).toEqual(["diagnostic"]);
  });

  it("the owner is refused on none of the 52", async () => {
    await seedLogin(orgA, "owner");
    const all = [
      ...faqRoutes.map((route) => ["faq", route] as const),
      ...teamModuleRoutes().map((route) => ["team", route] as const),
    ];
    expect(all).toHaveLength(52);
    for (const [module, route] of all) {
      const res = await callRoute(orgA, module, route);
      // Past the guard: an answer, or a refusal of the made-up request.
      expect([200, 400, 404], `${route.method} ${route.path}: ${res.body}`).toContain(
        res.statusCode,
      );
    }
  });

  it("a profile with team only: the FAQ is refused and the team answers", async () => {
    await seedLoginWithProfile(orgA, "admin", ["team"]);
    expectRefused(await getOf(orgA, "/faq/items"), { module: "faq" });
    const members = await getOf(orgA, "/team/members");
    expect(members.statusCode, members.body).toBe(200);
    expect(await modulesOfMe(orgA)).toEqual(["team"]);
  });

  it("an adjustment that takes the module out counts, and giving it back counts on the next request", async () => {
    const membershipId = await seedLogin(orgA, "admin");
    expect((await getOf(orgA, "/team/members")).statusCode).toBe(200);

    await setMemberAdjustments(pool, membershipId, { remove_modules: ["team"] });
    expectRefused(await getOf(orgA, "/team/members"), { module: "team" });
    expect(await modulesOfMe(orgA)).toEqual([
      "agenda",
      "approvals",
      "autonomy",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
    ]);
    expect((await getOf(orgA, "/faq/items")).statusCode).toBe(200);

    await setMemberAdjustments(pool, membershipId, {});
    expect((await getOf(orgA, "/team/members")).statusCode).toBe(200);
  });

  it("the role is refused first, as before: an operator on the team, a professional on the FAQ", async () => {
    await seedLogin(orgA, "operator");
    expectRefused(await getOf(orgA, "/team/members"), { required_role: "admin" });
    await setMemberRole(pool, { organizationId: orgA }, "professional_viewer");
    expectRefused(await getOf(orgA, "/faq/items"), { required_role: "operator" });
  });

  it("without a membership, or with a disabled one, the refusal says nothing of the route", async () => {
    expectRefused(await getOf(orgA, "/faq/items"), undefined);
    expectRefused(await getOf(orgA, "/team/members"), undefined);
    const membershipId = await seedLoginWithProfile(orgA, "admin", []);
    await setMemberStatus(pool, membershipId, "disabled");
    expectRefused(await getOf(orgA, "/faq/items"), undefined);
    expectRefused(await getOf(orgA, "/team/members"), undefined);
  });

  it("a disabled organization is refused as such, before the module", async () => {
    await seedLoginWithProfile(orgA, "admin", []);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [orgA]);
    const res = await getOf(orgA, "/faq/items");
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
  });

  it("a stored access that cannot be read is a server error on a module's route, and nowhere else", async () => {
    const membershipId = await seedLogin(orgA, "admin");
    await setMemberAdjustments(pool, membershipId, { unknown_key: true });

    // The calendars and the customers are routes of a module: they ask for the access.
    for (const path of ["/faq/items", "/team/members", "/calendars", "/customers"]) {
      const res = await getOf(orgA, path);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(500);
      expect(errorOf(res).code).toBe("INTERNAL");
    }
    // The routes that do not look at the access answer as before.
    for (const path of ["", "/settings"]) {
      const res = await getOf(orgA, path);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
    }
  });
});

// ----- The areas of a business: who holds which, as the migrations left the profiles -----

describe("the areas of a business", () => {
  function checkArea(area: Area, headers: Record<string, string> = login(orgA)) {
    return app.inject({ method: "GET", url: areaCheckUrl(orgA, area), headers });
  }

  /** Which of the five area routes let the caller in; the others must refuse naming their area. */
  async function areasOpenTo(headers?: Record<string, string>): Promise<Area[]> {
    const open: Area[] = [];
    for (const area of AREAS) {
      const res = await checkArea(area, headers);
      if (res.statusCode === 200) open.push(area);
      else expectRefused(res, { module: area }, area);
    }
    return open;
  }

  it("the stored platform profiles hold exactly the areas their role reaches", async () => {
    const { rows } = await pool.query<{ key: string; role: string; modules: unknown }>(
      `SELECT key, role, modules FROM access_profiles WHERE organization_id IS NULL ORDER BY key`,
    );
    expect(rows.map((r) => r.key)).toEqual(["admin", "owner", "professional", "reception"]);
    for (const row of rows) {
      const held = (row.modules as Array<{ module: string; hidden: string[] }>)
        .filter((m) => (AREAS as readonly string[]).includes(m.module))
        .map((m) => m.module);
      expect(held, row.key).toEqual(AREAS_OF_ROLE[row.role]);
    }
  });

  it.each(["owner", "admin", "operator", "professional_viewer"])(
    "the access answer of the platform profile of %s lists its areas, and the guard opens only those",
    async (role) => {
      await seedLogin(orgA, role);
      const expected = AREAS_OF_ROLE[role]!;
      const answered = await modulesOfMe(orgA);
      expect(
        answered.filter((name) => (AREAS as readonly string[]).includes(name)),
        role,
      ).toEqual([...expected].sort());
      expect(await areasOpenTo(), role).toEqual(expected);
    },
  );

  it("the whole answer of each platform profile, by name", async () => {
    await seedLogin(orgA, "owner");
    expect(await modulesOfMe(orgA)).toEqual([
      "agenda",
      "approvals",
      "autonomy",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
      "team",
    ]);
    await setMemberRole(pool, { organizationId: orgA }, "operator");
    expect(await modulesOfMe(orgA)).toEqual([
      "agenda",
      "approvals",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
    ]);
    await setMemberRole(pool, { organizationId: orgA }, "professional_viewer");
    expect(await modulesOfMe(orgA)).toEqual(["agenda", "diagnostic"]);
  });

  it("a profile of the organization gains no area by itself", async () => {
    await seedLoginWithProfile(orgA, "owner", ["diagnostic", "faq", "team"]);
    expect(await modulesOfMe(orgA)).toEqual(["diagnostic", "faq", "team"]);
    expect(await areasOpenTo()).toEqual([]);
  });

  it("a profile of the organization that lists an area its role does not reach does not get it", async () => {
    // Written straight to the table, past the check a route would make.
    await seedLoginWithProfile(orgA, "operator", [...AREAS]);
    expect(await modulesOfMe(orgA)).toEqual(["agenda", "customers", "professionals", "services"]);
    expect(await areasOpenTo()).toEqual(["services", "professionals", "customers", "agenda"]);

    await clearTeam(pool);
    await pool.query(`DELETE FROM access_profiles WHERE organization_id IS NOT NULL`);
    await seedLoginWithProfile(orgA, "professional_viewer", [...AREAS]);
    expect(await modulesOfMe(orgA)).toEqual(["agenda"]);
    expect(await areasOpenTo()).toEqual(["agenda"]);
  });

  it("adjustments cannot give an area the role does not reach, and can take one out", async () => {
    const reception = await seedLogin(orgA, "operator");
    await setMemberAdjustments(pool, reception, { add_modules: ["autonomy"] });
    expect(await areasOpenTo()).toEqual(["services", "professionals", "customers", "agenda"]);
    await setMemberAdjustments(pool, reception, { remove_modules: ["customers"] });
    expect(await areasOpenTo()).toEqual(["services", "professionals", "agenda"]);
  });

  it("a membership of another organization opens no area here", async () => {
    await seedLogin(orgB, "owner");
    for (const area of AREAS) expectRefused(await checkArea(area), undefined, area);
  });

  it("a partner's person gets an area only when the token asks for it and the stored access has it", async () => {
    // A token that names only what partners knew before: no area.
    const before = await personToken("owner", ["diagnostic", "faq", "team"]);
    expect(await areasOpenTo(bearer(before))).toEqual([]);
  });

  it("a partner's person asking for the five gets the ones of the lower of the two roles", async () => {
    const asOperator = await personToken("operator", [...AREAS], { stored: "owner" });
    expect(await areasOpenTo(bearer(asOperator))).toEqual([
      "services",
      "professionals",
      "customers",
      "agenda",
    ]);
  });

  it("a partner's person asking for the five over a professional's stored access gets the agenda only", async () => {
    const asked = await personToken("owner", [...AREAS], { stored: "professional_viewer" });
    expect(await areasOpenTo(bearer(asked))).toEqual(["agenda"]);
  });
});

// ----- The approvals and the conversations: the reception and above, never the professional -----

describe("the approvals and the conversations", () => {
  function checkWaiting(area: Waiting, headers: Record<string, string> = login(orgA)) {
    return app.inject({ method: "GET", url: waitingCheckUrl(orgA, area), headers });
  }

  function checkAsOperator(area: Waiting, headers: Record<string, string> = login(orgA)) {
    return app.inject({ method: "GET", url: operatorCheckUrl(orgA, area), headers });
  }

  /**
   * Which of the two let the caller in where only the access is asked; the
   * other must refuse naming its module.
   */
  async function waitingOpenTo(headers?: Record<string, string>): Promise<Waiting[]> {
    const open: Waiting[] = [];
    for (const area of WAITING) {
      const res = await checkWaiting(area, headers);
      if (res.statusCode === 200) open.push(area);
      else expectRefused(res, { module: area }, area);
    }
    return open;
  }

  /** The caller reaches neither, on the route that asks the access and on the one that asks the role. */
  async function expectNeither(
    byRole: Record<string, unknown> | "module",
    headers?: Record<string, string>,
  ): Promise<void> {
    expect(await waitingOpenTo(headers)).toEqual([]);
    for (const area of WAITING) {
      expectRefused(
        await checkAsOperator(area, headers),
        byRole === "module" ? { module: area } : byRole,
        area,
      );
    }
  }

  const waitingOf = (modules: string[]) =>
    modules.filter((name) => (WAITING as readonly string[]).includes(name));

  it("the stored platform profiles: owner, admin and reception hold both, the professional neither", async () => {
    const { rows } = await pool.query<{ key: string; role: string; modules: unknown }>(
      `SELECT key, role, modules FROM access_profiles WHERE organization_id IS NULL ORDER BY key`,
    );
    const held = Object.fromEntries(
      rows.map((row) => [
        row.key,
        waitingOf((row.modules as Array<{ module: string }>).map((m) => m.module)),
      ]),
    );
    expect(held).toEqual({
      admin: ["approvals", "conversations"],
      owner: ["approvals", "conversations"],
      professional: [],
      reception: ["approvals", "conversations"],
    });
    expect(rows.find((row) => row.key === "professional")!.role).toBe("professional_viewer");
  });

  it.each(["owner", "admin", "operator"] as const)(
    "the platform profile of %s lists both in its access answer and passes on both",
    async (role) => {
      await seedLogin(orgA, role);
      expect(waitingOf(await modulesOfMe(orgA)), role).toEqual(["approvals", "conversations"]);
      expect(await waitingOpenTo(), role).toEqual(["approvals", "conversations"]);
      for (const area of WAITING) {
        const res = await checkAsOperator(area);
        expect(res.statusCode, `${role} ${area}: ${res.body}`).toBe(200);
        expect(res.json()).toEqual({ role });
      }
    },
  );

  it("the platform's professional has neither: not in its answer, refused by the access, and by its role where the area's own role is asked", async () => {
    await seedLogin(orgA, "professional_viewer");
    expect(await modulesOfMe(orgA)).toEqual(["agenda", "diagnostic"]);
    await expectNeither({ required_role: "operator" });
  });

  it("a profile of the organization for a professional that lists both gives neither", async () => {
    // Written straight to the table, past the check a route would make.
    await seedLoginWithProfile(orgA, "professional_viewer", ["agenda", ...WAITING]);
    expect(await modulesOfMe(orgA)).toEqual(["agenda"]);
    await expectNeither({ required_role: "operator" });
  });

  it("no adjustment gives either to a professional", async () => {
    const professional = await seedLogin(orgA, "professional_viewer");
    await setMemberAdjustments(pool, professional, { add_modules: [...WAITING] });
    expect(await modulesOfMe(orgA)).toEqual(["agenda", "diagnostic"]);
    await expectNeither({ required_role: "operator" });
  });

  it("a member of the platform's reception or owner profile whose role was lowered to the professional's has neither", async () => {
    for (const profileRole of ["operator", "owner"] as const) {
      const membershipId = await seedLogin(orgA, profileRole);
      // The membership follows the higher profile; its own adjustments lower
      // the role, and the stored effective role is the lowered one.
      await setMemberAdjustments(pool, membershipId, { role: "professional_viewer" });
      await pool.query(`UPDATE memberships SET role = 'professional_viewer' WHERE id = $1`, [
        membershipId,
      ]);
      expect(await modulesOfMe(orgA), profileRole).toEqual(["agenda", "diagnostic"]);
      await expectNeither({ required_role: "operator" });
      await clearTeam(pool);
    }
  });

  it("a stored role above what the access gives opens neither: the access is computed again from the profile", async () => {
    // A membership whose stored role says operator while it follows the
    // professional's profile: the role passes, the access does not have them.
    const membershipId = await seedLogin(orgA, "professional_viewer");
    await pool.query(`UPDATE memberships SET role = 'operator' WHERE id = $1`, [membershipId]);
    await expectNeither("module");
    // And the other way: the reception's profile under a stored role of professional.
    await clearTeam(pool);
    const reception = await seedLogin(orgA, "operator");
    await pool.query(`UPDATE memberships SET role = 'professional_viewer' WHERE id = $1`, [
      reception,
    ]);
    for (const area of WAITING) {
      expectRefused(await checkAsOperator(area), { required_role: "operator" }, area);
    }
  });

  it("a profile of the organization gains neither by itself, whatever its role", async () => {
    await seedLoginWithProfile(orgA, "owner", OLDER_MODULES);
    expect(waitingOf(await modulesOfMe(orgA))).toEqual([]);
    await expectNeither("module");

    await clearTeam(pool);
    await pool.query(`DELETE FROM access_profiles WHERE organization_id IS NOT NULL`);
    await seedLoginWithProfile(orgA, "operator", ["diagnostic", "faq", "customers", "agenda"]);
    expect(waitingOf(await modulesOfMe(orgA))).toEqual([]);
    await expectNeither("module");
  });

  it("a profile of the organization holds one without the other, from the role operator up", async () => {
    await seedLoginWithProfile(orgA, "operator", ["approvals"]);
    expect(await modulesOfMe(orgA)).toEqual(["approvals"]);
    expect(await waitingOpenTo()).toEqual(["approvals"]);
    expect((await checkAsOperator("approvals")).statusCode).toBe(200);
    expectRefused(await checkAsOperator("conversations"), { module: "conversations" });
  });

  it("adjustments take one out without the other, and giving it back counts on the next request", async () => {
    const reception = await seedLogin(orgA, "operator");
    await setMemberAdjustments(pool, reception, { remove_modules: ["conversations"] });
    expect(await waitingOpenTo()).toEqual(["approvals"]);
    expectRefused(await checkAsOperator("conversations"), { module: "conversations" });
    await setMemberAdjustments(pool, reception, { remove_modules: ["approvals", "conversations"] });
    await expectNeither("module");
    await setMemberAdjustments(pool, reception, {});
    expect(await waitingOpenTo()).toEqual(["approvals", "conversations"]);
  });

  it("what a membership took out of the reception's profile stays out, and the two come beside it", async () => {
    const reception = await seedLogin(orgA, "operator");
    await setMemberAdjustments(pool, reception, { remove_modules: ["faq", "customers"] });
    expect(await modulesOfMe(orgA)).toEqual([
      "agenda",
      "approvals",
      "conversations",
      "diagnostic",
      "professionals",
      "services",
    ]);
  });

  it("a membership of another organization opens neither here, and says nothing of the route", async () => {
    await seedLogin(orgB, "owner");
    for (const area of WAITING) {
      expectRefused(await checkWaiting(area), undefined, area);
      expectRefused(await checkAsOperator(area), undefined, area);
    }
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`an owner whose membership is ${status} opens neither`, async () => {
      await seedLogin(orgA, "owner", status);
      for (const area of WAITING) {
        expectRefused(await checkWaiting(area), undefined, area);
        expectRefused(await checkAsOperator(area), undefined, area);
      }
    });
  }

  it("nobody without credentials reaches either", async () => {
    for (const area of WAITING) {
      const res = await checkAsOperator(area, {});
      expect(res.statusCode, res.body).toBe(401);
      expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    }
  });

  it("a partner's person that asks only for what partners knew before gets neither", async () => {
    const before = await personToken("owner", OLDER_MODULES);
    await expectNeither("module", bearer(before));
  });

  it("a partner's person gets both when the token asks for them and the stored access has them", async () => {
    const asked = await personToken("operator", [...WAITING]);
    expect(await waitingOpenTo(bearer(asked))).toEqual(["approvals", "conversations"]);
    for (const area of WAITING) {
      const res = await checkAsOperator(area, bearer(asked));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role: "operator" });
    }
  });

  it("a partner's person asking for one gets that one only", async () => {
    const asked = await personToken("admin", ["approvals", "faq"]);
    expect(await waitingOpenTo(bearer(asked))).toEqual(["approvals"]);
  });

  it("a partner's person presented as a professional gets neither, though the stored access is an owner's", async () => {
    const asked = await personToken("professional_viewer", [...WAITING], { stored: "owner" });
    await expectNeither("module", bearer(asked));
  });

  it("a partner's person asking for both, as an owner, over a professional's stored access gets neither", async () => {
    const asked = await personToken("owner", [...WAITING], { stored: "professional_viewer" });
    await expectNeither("module", bearer(asked));
  });

  it("a partner's person whose stored access lost one does not get it back from the token", async () => {
    const asked = await personToken("operator", [...WAITING], {
      adjustments: { remove_modules: ["conversations"] },
    });
    expect(await waitingOpenTo(bearer(asked))).toEqual(["approvals"]);
  });

  it("a partner key passes this guard on both, as on every module: a route of these areas has to refuse the key itself", async () => {
    const p = await partnerOwning(orgA);
    for (const area of WAITING) {
      const res = await checkAsOperator(area, bearer(p.key));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role: "partner" });
    }
    // Another partner's organization answers as one that does not exist.
    await partnerOwning(orgB);
    for (const area of WAITING) {
      const res = await app.inject({
        method: "GET",
        url: operatorCheckUrl(orgB, area),
        headers: bearer(p.key),
      });
      expect(res.statusCode, res.body).toBe(404);
    }
  });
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
