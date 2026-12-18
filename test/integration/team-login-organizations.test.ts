/**
 * Integration test — a login reaches the organization of the path through its
 * membership there, on every organization route, against a real Postgres:
 *
 *  - one login with memberships in two organizations, with a different role
 *    in each, reaches both: a FAQ read and a route outside the FAQ (the
 *    organization's GET, the services list), and its role in each decides
 *    the FAQ's admin read;
 *  - disabled in one: refused there on the FAQ and outside it (the
 *    organization's GET and PATCH, the services list), still admitted in the
 *    other;
 *  - no membership: refused everywhere in that organization;
 *  - a partner's person whose membership is disabled: refused on the
 *    organization's GET and on realtime, routes without the role guard;
 *  - the five routes without an organization in the path (the customer's
 *    profile, facts read and write, export, and realtime): the token's claim
 *    names the organization and the membership there decides; without the
 *    claim, refused.
 *
 * Every refusal of a login is the same 403 with the same message.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The Bevox login
 * comes through its test seam (honored only with TEST_AUTH_BYPASS_ENABLED=true):
 * `x-test-clerk-user` names the login and `x-test-clerk-organization` stands
 * for its token's organization claim. Partners are made through the partners
 * service; embed tokens are signed at run time with an obviously fake secret:
 * none is written in this file. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-login-organizations.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam, seedMember, seedPartnerPerson, setMemberStatus } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

/** The login of these tests, a member of two organizations. */
const LOGIN = "test_two_organizations_login";
const LOGIN_REFUSAL = "The login has no active access to this organization";
const PERSON_REFUSAL = "The person has no active access to this organization";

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
let flushRedis: () => Promise<unknown>;

let orgA = "";
let orgB = "";
let orgC = "";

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
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  accessToken = await import("@/modules/embed/access-token.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgA = await seedOrganization("Example Organization A");
  orgB = await seedOrganization("Example Organization B");
  orgC = await seedOrganization("Example Organization C");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM customer_facts`);
  await pool.query(`DELETE FROM customers`);
  await pool.query(`DELETE FROM audit_events`);
  await clearTeam(pool);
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

/** The login, an admin of Organization A and an operator of Organization B. */
async function seedLoginInTwo(): Promise<void> {
  await seedMember(pool, { organizationId: orgA, role: "admin", clerkUserId: LOGIN });
  await seedMember(pool, { organizationId: orgB, role: "operator", clerkUserId: LOGIN });
}

/** The login's headers; `claim` stands for its token's organization claim. */
function login(claim?: string): Record<string, string> {
  return {
    "x-test-clerk-user": LOGIN,
    ...(claim === undefined ? {} : { "x-test-clerk-organization": claim }),
  };
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const idem = () => ({ "idempotency-key": `test-${newId()}` });

const organizationUrl = (id: string) => `/api/v1/organizations/${id}`;
const faqItemsUrl = (id: string) => `/api/v1/organizations/${id}/faq/items`;
const faqStarterSetsUrl = (id: string) => `/api/v1/organizations/${id}/faq/starter-sets`;
const servicesUrl = (id: string) => `/api/v1/organizations/${id}/services`;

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

function errorOf(res: LightMyRequestResponse): ErrorBody["error"] {
  return (res.json() as ErrorBody).error;
}

/** Expects the one refusal of a login: 403, the same message, no details. */
function expectLoginRefused(res: LightMyRequestResponse, label: string): void {
  expect(res.statusCode, `${label}: ${res.body}`).toBe(403);
  expect(errorOf(res), label).toMatchObject({ code: "FORBIDDEN", message: LOGIN_REFUSAL });
  expect(errorOf(res).details, label).toBeUndefined();
}

/** The organization's routes these tests read, inside and outside the FAQ. */
function reads(organizationId: string): Array<[string, string]> {
  return [
    ["FAQ items", faqItemsUrl(organizationId)],
    ["organization", organizationUrl(organizationId)],
    ["services", servicesUrl(organizationId)],
  ];
}

// ----- One login, two organizations -----

describe("one login with memberships in two organizations", () => {
  it("reaches both, inside and outside the FAQ, with its role in each", async () => {
    await seedLoginInTwo();
    for (const organizationId of [orgA, orgB]) {
      for (const [label, url] of reads(organizationId)) {
        // No claim at all: the path's organization decides.
        const res = await call("GET", url, login());
        expect(res.statusCode, `${label} in ${organizationId}: ${res.body}`).toBe(200);
      }
      const one = await call("GET", organizationUrl(organizationId), login());
      expect((one.json() as { id: string }).id).toBe(organizationId);
    }

    // The FAQ's admin read: an admin in A, an operator in B.
    const asAdmin = await call("GET", faqStarterSetsUrl(orgA), login());
    expect(asAdmin.statusCode, asAdmin.body).toBe(200);
    const asOperator = await call("GET", faqStarterSetsUrl(orgB), login());
    expect(asOperator.statusCode, asOperator.body).toBe(403);
    expect(errorOf(asOperator).details).toEqual({ required_role: "admin" });
  });

  it("a token claim for the other organization does not refuse: the path wins", async () => {
    await seedLoginInTwo();
    const res = await call("GET", organizationUrl(orgB), login(orgA));
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { id: string }).id).toBe(orgB);
  });

  it("disabled in one: refused there inside and outside the FAQ, still admitted in the other", async () => {
    await seedLoginInTwo();
    await setMemberStatus(pool, { organizationId: orgB, clerkUserId: LOGIN }, "disabled");

    for (const [label, url] of reads(orgB)) {
      expectLoginRefused(await call("GET", url, login(orgB)), `${label} in B`);
    }
    const patch = await call(
      "PATCH",
      organizationUrl(orgB),
      { ...login(orgB), ...idem() },
      { name: "Example Organization B Renamed" },
    );
    expectLoginRefused(patch, "PATCH of B");
    const row = await pool.query<{ name: string }>(`SELECT name FROM organizations WHERE id = $1`, [
      orgB,
    ]);
    expect(row.rows[0]!.name).toBe("Example Organization B");

    for (const [label, url] of reads(orgA)) {
      const res = await call("GET", url, login(orgB));
      expect(res.statusCode, `${label} in A: ${res.body}`).toBe(200);
    }
  });

  it("invited in one: refused there as well", async () => {
    await seedLoginInTwo();
    await setMemberStatus(pool, { organizationId: orgA, clerkUserId: LOGIN }, "invited");
    for (const [label, url] of reads(orgA)) {
      expectLoginRefused(await call("GET", url, login()), `${label} in A`);
    }
  });

  it("no membership: refused everywhere in that organization", async () => {
    await seedLoginInTwo();
    for (const [label, url] of reads(orgC)) {
      expectLoginRefused(await call("GET", url, login(orgC)), `${label} in C`);
    }
    const patch = await call(
      "PATCH",
      organizationUrl(orgC),
      { ...login(orgC), ...idem() },
      { name: "Example Organization C Renamed" },
    );
    expectLoginRefused(patch, "PATCH of C");
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  async function personToken(): Promise<{ token: string; membershipId: string }> {
    const partner = await svc.createPartner("Example Partner", CLI);
    await svc.linkOrganization(partner.id, orgA, CLI);
    const person = await seedPartnerPerson(pool, {
      partnerId: partner.id,
      organizationId: orgA,
      role: "operator",
    });
    const { token } = await accessToken.signEmbedAccessToken({
      person_id: person.partnerPersonId,
      partner_id: partner.id,
      organization_id: orgA,
      role: "operator",
      modules: ["diagnostic"],
    });
    return { token, membershipId: person.membershipId };
  }

  it("disabled: refused on the organization's GET and on realtime, routes without the role guard", async () => {
    const { token, membershipId } = await personToken();
    const before = await call("GET", organizationUrl(orgA), bearer(token));
    expect(before.statusCode, before.body).toBe(200);

    await setMemberStatus(pool, membershipId, "disabled");
    // Refused before the stream is hijacked, so an injected request ends.
    for (const url of [organizationUrl(orgA), "/api/v1/realtime"]) {
      const res = await call("GET", url, bearer(token));
      expect(res.statusCode, `${url}: ${res.body}`).toBe(403);
      expect(errorOf(res), url).toMatchObject({ code: "FORBIDDEN", message: PERSON_REFUSAL });
    }
  });
});

// ----- The five routes without an organization in the path -----

describe("the routes without an organization in the path", () => {
  async function seedCustomer(organizationId: string): Promise<string> {
    const id = newId();
    await pool.query(
      `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
      [id, organizationId],
    );
    return id;
  }

  const customerRoutes = (
    customerId: string,
  ): Array<[string, "GET" | "POST", string, unknown, boolean]> => [
    ["profile", "GET", `/api/v1/customers/${customerId}/profile`, undefined, false],
    ["facts read", "GET", `/api/v1/customers/${customerId}/facts`, undefined, false],
    [
      "facts write",
      "POST",
      `/api/v1/customers/${customerId}/facts`,
      { fact_key: "preferred_time", fact_value: "morning" },
      true,
    ],
    ["export", "GET", `/api/v1/customers/${customerId}/export`, undefined, false],
  ];

  it("the claim's organization, with an active membership there, is reached", async () => {
    await seedLoginInTwo();
    const customerId = await seedCustomer(orgA);
    for (const [label, method, url, payload, write] of customerRoutes(customerId)) {
      const res = await call(method, url, { ...login(orgA), ...(write ? idem() : {}) }, payload);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(write ? 201 : 200);
    }
  });

  it("without the claim, refused, realtime included", async () => {
    await seedLoginInTwo();
    const customerId = await seedCustomer(orgA);
    for (const [label, method, url, payload, write] of customerRoutes(customerId)) {
      const res = await call(method, url, { ...login(), ...(write ? idem() : {}) }, payload);
      expectLoginRefused(res, label);
    }
    expectLoginRefused(await call("GET", "/api/v1/realtime", login()), "realtime");
    const facts = await pool.query(`SELECT 1 FROM customer_facts WHERE customer_id = $1`, [
      customerId,
    ]);
    expect(facts.rowCount).toBe(0);
  });

  it("a claim for an organization without an active membership, refused, realtime included", async () => {
    await seedLoginInTwo();
    await setMemberStatus(pool, { organizationId: orgB, clerkUserId: LOGIN }, "disabled");
    const inB = await seedCustomer(orgB);
    const inC = await seedCustomer(orgC);
    for (const [claim, customerId] of [
      [orgB, inB],
      [orgC, inC],
    ] as const) {
      for (const [label, method, url, payload, write] of customerRoutes(customerId)) {
        const res = await call(method, url, { ...login(claim), ...(write ? idem() : {}) }, payload);
        expectLoginRefused(res, `${label} with the claim ${claim}`);
      }
      expectLoginRefused(
        await call("GET", "/api/v1/realtime", login(claim)),
        `realtime with the claim ${claim}`,
      );
    }
  });
});
