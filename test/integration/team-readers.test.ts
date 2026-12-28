/**
 * Integration test — every reader that read `users` reads the team (people
 * and memberships), against a real Postgres, with the same answers:
 *
 *  - the team repository's reads, scoped by organization;
 *  - `req.user` of a Bevox login: its membership in the path's organization,
 *    the membership's id as the login's id; no membership there is a 403;
 *  - `GET /api/v1/organizations/:organization_id/users`: one entry per
 *    membership, the oldest first;
 *  - the organization role guard, for a login (active, invited, disabled,
 *    another organization's, none) and for a partner's person (its
 *    membership crossed with its token);
 *  - the identity provider's webhook: an update changes the person and
 *    creates nothing; a deletion is the person's account deleted: its
 *    memberships end, what identifies the person is erased, and the rows
 *    and the authorship stay;
 *  - an embed grant links its person to a membership: a new person, an
 *    existing person by e-mail, an active membership already there left as
 *    it is, a disabled one refused with 404;
 *  - the payments bridge: the login's membership id;
 *  - FAQ authorship by a login: the membership's id.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The Bevox login
 * comes through its test seam (`x-test-clerk-organization`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true), as `test_clerk_user`. Partner keys are
 * issued at run time; embed tokens and webhook signatures are made at run
 * time with obviously fake secrets: none is written in this file. Every value
 * is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-readers.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { Webhook } from "svix";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as PaymentsRepository from "@/modules/payments/repository.js";
import type * as Service from "@/modules/partners/service.js";
import type * as TeamRepository from "@/modules/team/repository.js";

import {
  clearTeam,
  type MemberStatus,
  seedMember,
  seedPartnerPerson,
  setMemberAdjustments,
  TEST_LOGIN_CLERK_USER,
} from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake secrets, 32 characters or more. The webhook secret is built
// at run time in the identity provider's format (a prefix and base64).
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";
const WEBHOOK_SECRET = `whsec_${Buffer.from("test-webhook-secret-not-a-real-one-00").toString("base64")}`;

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
  "CLERK_WEBHOOK_SECRET",
] as const;

const whoamiUrl = (id: string) => `/__test/organizations/${id}/whoami`;
const roleCheckUrl = (id: string) => `/__test/organizations/${id}/role-check`;

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let accessToken: typeof AccessToken;
let team: typeof TeamRepository;
let payments: typeof PaymentsRepository;
let newId: () => string;
let resetEnvCache: () => void;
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
  setEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  // Test-only routes: what the login path leaves on the request, and the
  // three guards in a route's order, then the role.
  app.get(
    "/__test/organizations/:organization_id/whoami",
    { preHandler: [app.requireClerkAuth()] },
    async (req) => ({ user: req.user ?? null }),
  );
  app.get(
    "/__test/organizations/:organization_id/role-check",
    {
      preHandler: [
        app.requireOrganizationActor(),
        app.requireOrganizationScope(),
        app.requireOrganizationRole({ minimum: "operator", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole, actor_id: req.orgActor?.actor_id ?? null }),
  );
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  accessToken = await import("@/modules/embed/access-token.js");
  team = await import("@/modules/team/repository.js");
  payments = await import("@/modules/payments/repository.js");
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
  await pool.query(`DELETE FROM faq_item_versions`);
  await pool.query(`DELETE FROM faq_items`);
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
  process.env.CLERK_WEBHOOK_SECRET = WEBHOOK_SECRET;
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

const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const idem = () => ({ "idempotency-key": `test-${newId()}` });

function call(
  method: "GET" | "POST",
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

/** A webhook event of the identity provider, signed at run time with the fake secret. */
function webhook(type: string, data: Record<string, unknown>): Promise<LightMyRequestResponse> {
  const payload = JSON.stringify({ type, data });
  const messageId = `msg_${newId()}`;
  const timestamp = new Date();
  const signature = new Webhook(WEBHOOK_SECRET).sign(messageId, timestamp, payload);
  return app.inject({
    method: "POST",
    url: "/api/v1/webhooks/clerk",
    headers: {
      "content-type": "application/json",
      "svix-id": messageId,
      "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "svix-signature": signature,
    },
    payload,
  });
}

/** A Clerk user's e-mail fields: one address, the primary one, verified. */
function verifiedPrimary(address: string): Record<string, unknown> {
  return {
    primary_email_address_id: "idn_test_primary",
    email_addresses: [
      { id: "idn_test_primary", email_address: address, verification: { status: "verified" } },
    ],
  };
}

async function count(table: string): Promise<number> {
  const res = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return res.rows[0]!.n;
}

// ----- The team repository -----

describe("the team repository's reads", () => {
  it("find a login's membership per organization, by id, the person, and the organization's list", async () => {
    const a = await seedMember(pool, {
      organizationId: orgA,
      role: "owner",
      name: "Test Owner",
      email: "owner@example.com",
    });
    const b = await seedMember(pool, { organizationId: orgB, role: "operator" });
    expect(b.personId).toBe(a.personId);
    const other = await seedMember(pool, {
      organizationId: orgA,
      role: "operator",
      clerkUserId: null,
      name: "Test Operator",
    });

    expect(await team.findMembershipByClerkUser(orgA, TEST_LOGIN_CLERK_USER)).toMatchObject({
      membership_id: a.membershipId,
      person_id: a.personId,
      organization_id: orgA,
      role: "owner",
      status: "active",
      name: "Test Owner",
      email: "owner@example.com",
      adjustments: {},
    });
    expect(await team.findMembershipByClerkUser(orgB, TEST_LOGIN_CLERK_USER)).toMatchObject({
      membership_id: b.membershipId,
      role: "operator",
    });
    expect(await team.findMembershipByClerkUser(orgC, TEST_LOGIN_CLERK_USER)).toBeNull();

    expect(await team.findMembershipById(orgA, other.membershipId)).toMatchObject({
      membership_id: other.membershipId,
      name: "Test Operator",
      email: null,
    });
    expect(await team.findMembershipById(orgB, other.membershipId)).toBeNull();

    expect(await team.findPersonByClerkUser(TEST_LOGIN_CLERK_USER)).toMatchObject({
      id: a.personId,
      clerk_user_id: TEST_LOGIN_CLERK_USER,
    });
    expect(await team.findPersonByClerkUser("user_test_unknown")).toBeNull();

    const listed = await team.listMemberships(orgA);
    expect(listed.map((m) => m.membership_id)).toEqual([a.membershipId, other.membershipId]);
  });
});

// ----- req.user and the users list -----

describe("a login's local user", () => {
  it("is its membership in the path's organization, the membership's id as its id", async () => {
    const a = await seedMember(pool, {
      organizationId: orgA,
      role: "admin",
      name: "Test Admin",
      email: "admin@example.com",
    });
    const b = await seedMember(pool, { organizationId: orgB, role: "operator" });

    const inA = await call("GET", whoamiUrl(orgA), login(orgA));
    expect(inA.statusCode, inA.body).toBe(200);
    expect(inA.json()).toEqual({
      user: {
        id: a.membershipId,
        organization_id: orgA,
        role: "admin",
        email: "admin@example.com",
        name: "Test Admin",
      },
    });

    const inB = await call("GET", whoamiUrl(orgB), login(orgB));
    expect((inB.json() as { user: { id: string } }).user.id).toBe(b.membershipId);

    // No membership there: the login is refused, never let in without a user.
    const inC = await call("GET", whoamiUrl(orgC), login(orgC));
    expect(inC.statusCode, inC.body).toBe(403);
    expect(errorOf(inC).code).toBe("FORBIDDEN");
  });
});

describe("GET /api/v1/organizations/:organization_id/users", () => {
  it("answers one entry per membership, the oldest first, as before", async () => {
    const owner = await seedMember(pool, {
      organizationId: orgA,
      role: "owner",
      name: "Test Owner",
      email: "owner@example.com",
    });
    const disabled = await seedMember(pool, {
      organizationId: orgA,
      role: "operator",
      status: "disabled",
      clerkUserId: null,
      name: "Test Operator",
    });
    await seedMember(pool, { organizationId: orgB, role: "admin", clerkUserId: null });

    const res = await call("GET", `/api/v1/organizations/${orgA}/users`, login(orgA));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      items: [
        {
          id: owner.membershipId,
          name: "Test Owner",
          email: "owner@example.com",
          role: "owner",
          status: "active",
        },
        {
          id: disabled.membershipId,
          name: "Test Operator",
          email: null,
          role: "operator",
          status: "disabled",
        },
      ],
    });
  });
});

// ----- The role guard -----

describe("the role guard for a login", () => {
  it("passes with an active membership, its id as the actor", async () => {
    const a = await seedMember(pool, { organizationId: orgA, role: "admin" });
    const res = await call("GET", roleCheckUrl(orgA), login(orgA));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin", actor_id: a.membershipId });
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 with a membership ${status}`, async () => {
      await seedMember(pool, { organizationId: orgA, role: "owner", status });
      const res = await call("GET", roleCheckUrl(orgA), login(orgA));
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
    });
  }

  it("403 with a membership in another organization only, and without any", async () => {
    const none = await call("GET", roleCheckUrl(orgA), login(orgA));
    expect(none.statusCode, none.body).toBe(403);
    await seedMember(pool, { organizationId: orgB, role: "owner" });
    const other = await call("GET", roleCheckUrl(orgA), login(orgA));
    expect(other.statusCode, other.body).toBe(403);
  });
});

describe("the role guard for a partner's person", () => {
  async function token(
    asked: { role: string; modules: string[] },
    stored: { role: string; status?: MemberStatus; adjustments?: Record<string, unknown> },
  ): Promise<string> {
    const p = await partnerOwning(orgA);
    const person = await seedPartnerPerson(pool, {
      partnerId: p.partnerId,
      organizationId: orgA,
      role: stored.role,
      status: stored.status ?? "active",
    });
    if (stored.adjustments) {
      await setMemberAdjustments(pool, person.membershipId, stored.adjustments);
    }
    const signed = await accessToken.signEmbedAccessToken({
      person_id: person.partnerPersonId,
      partner_id: p.partnerId,
      organization_id: orgA,
      role: asked.role as AccessToken.EmbedAccessClaims["role"],
      modules: asked.modules,
    });
    return signed.token;
  }

  it("passes with an active membership that has the module", async () => {
    const res = await call(
      "GET",
      roleCheckUrl(orgA),
      bearer(await token({ role: "admin", modules: ["faq"] }, { role: "admin" })),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ role: "admin" });
  });

  it("403 with a disabled membership", async () => {
    const res = await call(
      "GET",
      roleCheckUrl(orgA),
      bearer(
        await token({ role: "admin", modules: ["faq"] }, { role: "admin", status: "disabled" }),
      ),
    );
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toBeUndefined();
  });

  it("403 naming the module when the stored access lost it, though the token asks for it", async () => {
    const res = await call(
      "GET",
      roleCheckUrl(orgA),
      bearer(
        await token(
          { role: "owner", modules: ["faq"] },
          { role: "owner", adjustments: { remove_modules: ["faq"] } },
        ),
      ),
    );
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("a token asking a higher role than stored gets the stored one", async () => {
    const res = await call(
      "GET",
      roleCheckUrl(orgA),
      bearer(await token({ role: "owner", modules: ["faq"] }, { role: "operator" })),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ role: "operator" });
  });
});

// ----- The identity provider's webhook -----

describe("the identity provider's webhook", () => {
  it("user.updated changes the person's name and e-mail, and creates nothing", async () => {
    const a = await seedMember(pool, {
      organizationId: orgA,
      role: "owner",
      name: "Old Name",
      email: "old@example.com",
    });
    const people = await count("people");
    const memberships = await count("memberships");

    const res = await webhook("user.updated", {
      id: TEST_LOGIN_CLERK_USER,
      first_name: "New",
      last_name: "Name",
      ...verifiedPrimary("new@example.com"),
    });
    expect(res.statusCode, res.body).toBe(200);

    const { rows } = await pool.query(`SELECT name, email FROM people WHERE id = $1`, [a.personId]);
    expect(rows).toEqual([{ name: "New Name", email: "new@example.com" }]);
    expect(await count("people")).toBe(people);
    expect(await count("memberships")).toBe(memberships);
  });

  it("user.created for a login with no person is ignored: nothing is created", async () => {
    const res = await webhook("user.created", {
      id: "user_test_unknown",
      first_name: "Nobody",
      last_name: "Known",
      ...verifiedPrimary("nobody@example.com"),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await count("people")).toBe(0);
    expect(await count("memberships")).toBe(0);
  });

  it("an e-mail another person has is not written", async () => {
    const a = await seedMember(pool, {
      organizationId: orgA,
      role: "owner",
      email: "mine@example.com",
    });
    await seedMember(pool, {
      organizationId: orgA,
      role: "operator",
      clerkUserId: null,
      email: "taken@example.com",
    });
    const res = await webhook("user.updated", {
      id: TEST_LOGIN_CLERK_USER,
      first_name: "Renamed",
      ...verifiedPrimary("TAKEN@example.com"),
    });
    expect(res.statusCode, res.body).toBe(200);
    const { rows } = await pool.query(`SELECT name, email FROM people WHERE id = $1`, [a.personId]);
    expect(rows).toEqual([{ name: "Renamed", email: "mine@example.com" }]);
  });

  it("user.deleted ends every membership, erases the person, and keeps the rows and the authorship", async () => {
    const a = await seedMember(pool, { organizationId: orgA, role: "operator" });
    const b = await seedMember(pool, { organizationId: orgB, role: "admin" });
    const created = await call(
      "POST",
      `/api/v1/organizations/${orgA}/faq/items`,
      { ...login(orgA), ...idem() },
      { question: "What are your opening hours?", answer: "We open at nine." },
    );
    expect(created.statusCode, created.body).toBe(201);

    const res = await webhook("user.deleted", { id: TEST_LOGIN_CLERK_USER });
    expect(res.statusCode, res.body).toBe(200);

    const { rows: memberships } = await pool.query(
      `SELECT id, status, status_changed_by_type, status_changed_by_id
         FROM memberships ORDER BY created_at, id`,
    );
    expect(memberships).toEqual([
      {
        id: a.membershipId,
        status: "disabled",
        status_changed_by_type: "system",
        status_changed_by_id: null,
      },
      {
        id: b.membershipId,
        status: "disabled",
        status_changed_by_type: "system",
        status_changed_by_id: null,
      },
    ]);
    // The account is deleted, with the provider as its origin and already
    // confirmed. The login's id stays on the row: it keeps the login from
    // being linked or made a person again.
    const { rows: people } = await pool.query(
      `SELECT name, email, phone, language, clerk_user_id, deletion_origin,
              deleted_at IS NOT NULL AS deleted, provider_deleted_at IS NOT NULL AS confirmed
         FROM people WHERE id = $1`,
      [a.personId],
    );
    expect(people).toEqual([
      {
        name: "account_deleted",
        email: null,
        phone: null,
        language: null,
        clerk_user_id: TEST_LOGIN_CLERK_USER,
        deletion_origin: "provider",
        deleted: true,
        confirmed: true,
      },
    ]);
    // Neither organization lost an owner to it: both are as they were.
    const { rows: organizations } = await pool.query(
      `SELECT status FROM organizations WHERE id = ANY($1::uuid[])`,
      [[orgA, orgB]],
    );
    expect(organizations).toEqual([{ status: "active" }, { status: "active" }]);
    // Each membership that ended has its event, by the system. The two
    // are of one transaction and may be of one millisecond, so neither their
    // time nor their id orders them.
    const { rows: events } = await pool.query(
      `SELECT organization_id, entity_id, actor_type, actor_id, after_json
         FROM audit_events WHERE action = 'team.member_account_deleted'
        ORDER BY entity_id`,
    );
    const ended = [
      { organization_id: orgA, entity_id: a.membershipId },
      { organization_id: orgB, entity_id: b.membershipId },
    ].sort((x, y) => (x.entity_id < y.entity_id ? -1 : 1));
    expect(events).toEqual(
      ended.map((membership) => ({
        ...membership,
        actor_type: "system",
        actor_id: null,
        after_json: { status: "disabled", origin: "provider" },
      })),
    );
    const { rows: items } = await pool.query(
      `SELECT created_by_type, created_by_id FROM faq_items WHERE organization_id = $1`,
      [orgA],
    );
    expect(items).toEqual([{ created_by_type: "user", created_by_id: a.membershipId }]);
  });
});

// ----- An embed grant -----

describe("an embed grant links its person to a membership", () => {
  async function grant(
    p: PartnerSetup,
    organizationId: string,
    person: { external_id: string; name: string; email?: string; role: string },
  ): Promise<void> {
    const res = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
      organization_id: organizationId,
      person,
      modules: ["faq"],
      delivery: "direct",
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json() as object).sort()).toEqual(["code", "expires_at"]);
  }

  async function linkOf(externalId: string) {
    const { rows } = await pool.query<{
      membership_id: string;
      person_id: string;
      role: string;
      status: string;
      profile_id: string;
      status_changed_by_type: string | null;
      email: string | null;
    }>(
      `SELECT pp.membership_id, m.person_id, m.role, m.status, m.profile_id,
              m.status_changed_by_type, p.email
         FROM partner_people pp
         JOIN memberships m ON m.id = pp.membership_id
         JOIN people p ON p.id = m.person_id
        WHERE pp.external_id = $1`,
      [externalId],
    );
    return rows[0]!;
  }

  it("a new person: a person with its e-mail and an active membership with the role asked", async () => {
    const p = await partnerOwning(orgA);
    await grant(p, orgA, {
      external_id: "ext-new",
      name: "Test Person",
      email: "person@example.com",
      role: "operator",
    });
    const link = await linkOf("ext-new");
    expect(link).toMatchObject({
      role: "operator",
      status: "active",
      status_changed_by_type: "partner",
      email: "person@example.com",
    });
    const { rows } = await pool.query(`SELECT key FROM access_profiles WHERE id = $1`, [
      link.profile_id,
    ]);
    expect(rows).toEqual([{ key: "reception" }]);
  });

  it("without an e-mail: a person of its own each time", async () => {
    const p = await partnerOwning(orgA);
    await grant(p, orgA, { external_id: "ext-one", name: "Test Person", role: "operator" });
    await grant(p, orgA, { external_id: "ext-two", name: "Test Person", role: "operator" });
    expect((await linkOf("ext-one")).person_id).not.toBe((await linkOf("ext-two")).person_id);
  });

  it("an existing person by e-mail, ignoring case: its membership there, left as it is", async () => {
    const member = await seedMember(pool, {
      organizationId: orgA,
      role: "admin",
      clerkUserId: null,
      email: "known@example.com",
    });
    const p = await partnerOwning(orgA);
    await grant(p, orgA, {
      external_id: "ext-known",
      name: "Another Name",
      email: "KNOWN@example.com",
      role: "owner",
    });
    const link = await linkOf("ext-known");
    expect(link.membership_id).toBe(member.membershipId);
    expect(link).toMatchObject({ role: "admin", status: "active", person_id: member.personId });
    // The partner's row keeps the role asked, for information.
    const { rows } = await pool.query(`SELECT role FROM partner_people WHERE external_id = $1`, [
      "ext-known",
    ]);
    expect(rows).toEqual([{ role: "owner" }]);
  });

  it("a person the partner sent before keeps its membership, whatever the next grant asks", async () => {
    const p = await partnerOwning(orgA);
    await grant(p, orgA, { external_id: "ext-again", name: "Test Person", role: "operator" });
    const first = await linkOf("ext-again");
    await grant(p, orgA, { external_id: "ext-again", name: "Test Person", role: "owner" });
    expect(await linkOf("ext-again")).toMatchObject({
      membership_id: first.membership_id,
      role: "operator",
      status: "active",
    });
  });

  it("a person the partner sent before, whose membership is disabled since: 404, no grant", async () => {
    const p = await partnerOwning(orgA);
    await grant(p, orgA, { external_id: "ext-cut", name: "Test Person", role: "operator" });
    const first = await linkOf("ext-cut");
    await pool.query(`UPDATE memberships SET status = 'disabled' WHERE id = $1`, [
      first.membership_id,
    ]);
    const res = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
      organization_id: orgA,
      person: { external_id: "ext-cut", name: "Test Person", role: "owner" },
      modules: ["faq"],
      delivery: "direct",
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(await count("embed_grants")).toBe(1);
    expect(await linkOf("ext-cut")).toMatchObject({ role: "operator", status: "disabled" });
  });
});

// ----- The payments bridge and FAQ authorship -----

describe("the payments bridge", () => {
  it("is the login's membership id in the organization, or null", async () => {
    const a = await seedMember(pool, { organizationId: orgA, role: "owner" });
    expect(await payments.getMembershipIdByClerkId(orgA, TEST_LOGIN_CLERK_USER)).toBe(
      a.membershipId,
    );
    expect(await payments.getMembershipIdByClerkId(orgB, TEST_LOGIN_CLERK_USER)).toBeNull();
  });
});

describe("FAQ authorship by a login", () => {
  it("is the login's membership id, with the type user", async () => {
    const a = await seedMember(pool, { organizationId: orgA, role: "operator" });
    const created = await call(
      "POST",
      `/api/v1/organizations/${orgA}/faq/items`,
      { ...login(orgA), ...idem() },
      { question: "Do you take cards?", answer: "Yes, every card." },
    );
    expect(created.statusCode, created.body).toBe(201);
    const item = created.json() as { pending: { created_by: { type: string; id: string } } };
    expect(item.pending.created_by).toEqual({ type: "user", id: a.membershipId });

    const { rows } = await pool.query(
      `SELECT actor_type, actor_id FROM audit_events
        WHERE organization_id = $1 AND action = 'faq.item_created'`,
      [orgA],
    );
    expect(rows).toEqual([{ actor_type: "user", actor_id: a.membershipId }]);
  });
});
