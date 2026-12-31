/**
 * Integration test — a login creates its own organization
 * (`POST /api/v1/me/organizations`), against a real Postgres and Redis, with
 * Clerk replaced by a local `node:http` server:
 *
 *  - what is stored: the four fields given, the reserved niche, no partner,
 *    and one active membership with the platform profile Owner; as a login's
 *    first call it also makes the person;
 *  - the owner uses it at once with the same login: `team/me`, the FAQ's
 *    list, `GET /api/v1/me`; the starter sets suggest nothing;
 *  - the two audit events, by the new membership; the member's with ids and
 *    codes only;
 *  - the same `Idempotency-Key` repeats the answer and creates nothing;
 *  - one organization per sign-up: a membership in any status refuses, one
 *    in a deleted organization does not;
 *  - two requests at once, with two keys or with the same one, end with
 *    exactly one organization; a membership made while the creation waits
 *    for the person's row is seen;
 *  - two logins with the same key: each creates its own;
 *  - the sign-up gate that refuses: nothing written, and the person may
 *    create once the gate lets it;
 *  - a body out of shape, a missing key, a credential that is not a login,
 *    and the creation's own rate limit.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The Bevox
 * login comes through its test seam (`x-test-clerk-user`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true). Every key and secret is obviously fake and
 * every value synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/me-organizations.test.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { SignJWT } from "jose";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Lifecycle from "@/modules/organizations/lifecycle.js";
import { PLATFORM_PROFILE_IDS } from "@/modules/team/platform-profiles.js";

import { clearTeam, seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake values.
const CLERK_KEY = "sk_test_fake_key_not_real";

const LOGIN = "user_test_owner";
const OTHER = "user_test_other_owner";
const BODY = {
  name: "Example Organization",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

/** The users the fake Clerk knows, by login id. */
const clerkUsers = new Map<string, Record<string, unknown>>();
let clerkServer: Server;

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let lifecycle: typeof Lifecycle;
let flushRedis: () => Promise<unknown>;
let issuePartnerKey: () => { key: string };

beforeAll(async () => {
  clerkServer = createServer((req, res) => {
    const id = /^\/v1\/users\/([^/?]+)/.exec(req.url ?? "")?.[1];
    const user = id === undefined ? undefined : clerkUsers.get(decodeURIComponent(id));
    res.writeHead(user ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(user ?? { errors: [{ code: "resource_not_found" }] }));
  });
  await new Promise<void>((resolve) => clerkServer.listen(0, "127.0.0.1", resolve));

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
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.LOG_LEVEL = "warn";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.CLERK_SECRET_KEY = CLERK_KEY;
  process.env.CLERK_API_BASE_URL = `http://127.0.0.1:${(clerkServer.address() as AddressInfo).port}`;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  lifecycle = await import("@/modules/organizations/lifecycle.js");
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
  ({ issuePartnerKey } = await import("@/modules/partners/keys.js"));
}, 180_000);

beforeEach(() => {
  clerkUsers.clear();
});

afterEach(async () => {
  await pool.query(`DELETE FROM faq_starter_sets`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM organization_settings`);
  await pool.query(`DELETE FROM organizations`);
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
  await new Promise<void>((resolve) => clerkServer?.close(() => resolve()));
});

// ----- Helpers -----

interface Creation {
  login?: string;
  key?: string | null;
  payload?: unknown;
  headers?: Record<string, string>;
}

function create(creation: Creation = {}): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/v1/me/organizations",
    headers: {
      ...(creation.login === undefined ? {} : { "x-test-clerk-user": creation.login }),
      ...(creation.key === null ? {} : { "idempotency-key": creation.key ?? randomUUID() }),
      ...creation.headers,
    },
    payload: (creation.payload ?? BODY) as Record<string, unknown>,
  });
}

function read(login: string, url: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers: { "x-test-clerk-user": login } });
}

/** A person already linked to its login; returns its id. */
async function seedPerson(login: string, email: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO people (id, name, email, clerk_user_id)
     VALUES (gen_uuid_v7(), 'Seeded Person', $1, $2) RETURNING id`,
    [email, login],
  );
  return rows[0]!.id;
}

async function seedOrganization(name: string, status = "active"): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES (gen_uuid_v7(), $1, $1, 'clinic', 'America/Sao_Paulo', 'BRL', 'pt-BR',
             $2::organization_status)
     RETURNING id`,
    [name, status],
  );
  return rows[0]!.id;
}

/** How many organizations, memberships and audit events there are. */
async function counts(): Promise<{ organizations: number; memberships: number; events: number }> {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM organizations) AS organizations,
            (SELECT count(*)::int FROM memberships) AS memberships,
            (SELECT count(*)::int FROM audit_events) AS events`,
  );
  return rows[0];
}

const NOTHING = { organizations: 0, memberships: 0, events: 0 };
/** One creation: the organization, its owner and the two events. */
const ONE = { organizations: 1, memberships: 1, events: 2 };

function expectAlreadyHas(res: LightMyRequestResponse): void {
  expect(res.statusCode, res.body).toBe(409);
  expect(res.json().error).toMatchObject({
    code: "CONFLICT",
    details: { reason: "already_has_organization" },
  });
}

// ----- What a creation leaves -----

describe("POST /api/v1/me/organizations — what it creates", () => {
  it("stores the fields given, the reserved niche, and the person as its active owner", async () => {
    const personId = await seedPerson(LOGIN, "owner@example.com");
    const payload = {
      name: "Another Example",
      timezone: "Europe/Paris",
      currency: "EUR",
      locale: "fr-FR",
    };
    const res = await create({ login: LOGIN, payload });
    expect(res.statusCode, res.body).toBe(201);
    const { organization, membership_id: membershipId } = res.json();

    const { rows: organizations } = await pool.query(`SELECT * FROM organizations`);
    expect(organizations).toHaveLength(1);
    expect(organizations[0]).toMatchObject({
      id: organization.id,
      ...payload,
      business_name: payload.name,
      legal_name: null,
      niche: "to_be_defined",
      status: "active",
      partner_id: null,
      external_id: null,
      status_changed_by: null,
    });
    const { rows: memberships } = await pool.query(`SELECT * FROM memberships`);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      id: membershipId,
      person_id: personId,
      organization_id: organization.id,
      profile_id: PLATFORM_PROFILE_IDS.owner,
      adjustments: {},
      role: "owner",
      status: "active",
      status_changed_by_type: "user",
      status_changed_by_id: membershipId,
      revision: 1,
    });
    const { rows: invitations } = await pool.query(`SELECT id FROM membership_invitations`);
    expect(invitations).toEqual([]);

    // The organization is the one its own route answers.
    const own = await read(LOGIN, `/api/v1/organizations/${organization.id}`);
    expect(own.statusCode, own.body).toBe(200);
    expect(res.json()).toEqual({ organization: own.json(), membership_id: membershipId });
  });

  it("as a login's first call, it makes the person too", async () => {
    clerkUsers.set(LOGIN, {
      object: "user",
      id: LOGIN,
      first_name: "Example",
      last_name: "Person",
      primary_email_address_id: "idn_test",
      email_addresses: [
        {
          id: "idn_test",
          object: "email_address",
          email_address: "first.call@example.com",
          verification: { status: "verified", strategy: "email_code" },
        },
      ],
      public_metadata: {},
    });
    const res = await create({ login: LOGIN });
    expect(res.statusCode, res.body).toBe(201);
    const { rows } = await pool.query(
      `SELECT p.email, m.id FROM people p JOIN memberships m ON m.person_id = p.id`,
    );
    expect(rows).toEqual([{ email: "first.call@example.com", id: res.json().membership_id }]);
  });

  it("the owner uses it at once, with the same login", async () => {
    const personId = await seedPerson(LOGIN, "owner@example.com");
    expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(true);
    const created = (await create({ login: LOGIN })).json();
    const base = `/api/v1/organizations/${created.organization.id}`;

    const teamMe = await read(LOGIN, `${base}/team/me`);
    expect(teamMe.statusCode, teamMe.body).toBe(200);
    const access = {
      role: "owner",
      modules: [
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
      ],
      hidden: [],
    };
    expect(teamMe.json()).toMatchObject({
      member: { id: created.membership_id, role: "owner", status: "active" },
      access,
    });
    const faq = await read(LOGIN, `${base}/faq/items`);
    expect(faq.statusCode, faq.body).toBe(200);
    expect(faq.json().data).toEqual([]);

    const me = await read(LOGIN, "/api/v1/me");
    expect(me.json()).toMatchObject({
      person: { id: personId },
      memberships: [
        {
          membership_id: created.membership_id,
          status: "active",
          role: "owner",
          profile: { id: PLATFORM_PROFILE_IDS.owner, key: "owner" },
          organization: { id: created.organization.id, name: BODY.name, status: "active" },
          access,
        },
      ],
      can_create_organization: false,
    });
  });

  it("the starter sets suggest nothing while the niche is to be defined", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    for (const niche of ["bakery", "to_be_defined"]) {
      await pool.query(
        `INSERT INTO faq_starter_sets
                (id, name, niche, language, created_by_staff_id, updated_by_staff_id)
         VALUES (gen_uuid_v7(), $1, $1, 'pt-BR', 'staff-test', 'staff-test')`,
        [niche],
      );
    }
    const { organization } = (await create({ login: LOGIN })).json();
    const list = () => read(LOGIN, `/api/v1/organizations/${organization.id}/faq/starter-sets`);
    const suggested = (res: LightMyRequestResponse) =>
      (res.json().sets as Array<{ niche: string; suggested: boolean }>).map((s) => [
        s.niche,
        s.suggested,
      ]);
    const before = await list();
    expect(before.statusCode, before.body).toBe(200);
    expect(suggested(before)).toEqual([
      ["bakery", false],
      ["to_be_defined", false],
    ]);
    // Once defined, by the edit every organization has, it suggests again.
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${organization.id}`,
      headers: { "x-test-clerk-user": LOGIN, "idempotency-key": randomUUID() },
      payload: { niche: "Bakery" },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(suggested(await list())[0]).toEqual(["bakery", true]);
  });

  it("two audit events, by the new membership; the member's with ids and codes only", async () => {
    const personId = await seedPerson(LOGIN, "owner@example.com");
    const { organization, membership_id: membershipId } = (await create({ login: LOGIN })).json();
    const { rows } = await pool.query(
      `SELECT organization_id, entity_type, entity_id, action, actor_type, actor_id, reason_text,
              before_json, after_json
         FROM audit_events ORDER BY action`,
    );
    const author = { actor_type: "user", actor_id: membershipId, reason_text: null };
    expect(rows).toEqual([
      {
        ...author,
        organization_id: organization.id,
        entity_type: "organization",
        entity_id: organization.id,
        action: "organization.created",
        before_json: null,
        after_json: {
          name: BODY.name,
          business_name: BODY.name,
          legal_name: null,
          niche: "to_be_defined",
          timezone: BODY.timezone,
          currency: BODY.currency,
          locale: BODY.locale,
          status: "active",
          ai_mode: organization.ai_mode,
          onboarding_stage: organization.onboarding_stage,
          partner_id: null,
          external_id: null,
        },
      },
      {
        ...author,
        organization_id: organization.id,
        entity_type: "membership",
        entity_id: membershipId,
        action: "team.member_registered_by_signup",
        before_json: null,
        after_json: {
          person_id: personId,
          membership_id: membershipId,
          profile_id: PLATFORM_PROFILE_IDS.owner,
          role: "owner",
          status: "active",
        },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("Seeded Person");
    expect(JSON.stringify(rows)).not.toContain("owner@example.com");
  });
});

// ----- One organization per sign-up -----

describe("POST /api/v1/me/organizations — one per sign-up", () => {
  it("the same key repeats the answer and creates nothing", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    const key = "test-key-repeated";
    const first = await create({ login: LOGIN, key });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.headers["idempotent-replay"]).toBeUndefined();
    const again = await create({ login: LOGIN, key });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(again.json()).toEqual(first.json());
    expect(await counts()).toEqual(ONE);
  });

  it("a second organization, with a new key, is refused with nothing written", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    expect((await create({ login: LOGIN })).statusCode).toBe(201);
    expectAlreadyHas(await create({ login: LOGIN, payload: { ...BODY, name: "Second" } }));
    expect(await counts()).toEqual(ONE);
  });

  it.each(["active", "disabled"] as const)(
    "a person with an %s membership elsewhere is refused, as GET /api/v1/me says",
    async (status) => {
      const organizationId = await seedOrganization("Org Elsewhere");
      await seedMember(pool, {
        organizationId,
        role: "professional_viewer",
        status,
        email: "member@example.com",
        clerkUserId: LOGIN,
      });
      expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(false);
      expectAlreadyHas(await create({ login: LOGIN }));
      expect(await counts()).toEqual({ organizations: 1, memberships: 1, events: 0 });
    },
  );

  it("an invitation the person has not accepted does not stop it, and stays open", async () => {
    const withInvitation = await seedOrganization("Org That Invited");
    const withoutOne = await seedOrganization("Org With A Stale Invitation");
    const open = await seedMember(pool, {
      organizationId: withInvitation,
      role: "professional_viewer",
      status: "invited",
      email: "member@example.com",
      clerkUserId: LOGIN,
    });
    await pool.query(
      `INSERT INTO membership_invitations
              (id, membership_id, organization_id, clerk_invitation_id, status, invited_by_type)
       VALUES (gen_uuid_v7(), $1, $2, 'inv_test_seeded', 'sent', 'user')`,
      [open.membershipId, withInvitation],
    );
    const stale = await seedMember(pool, {
      organizationId: withoutOne,
      role: "admin",
      status: "invited",
      clerkUserId: LOGIN,
    });
    expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(true);

    const res = await create({ login: LOGIN });
    expect(res.statusCode, res.body).toBe(201);
    const own = res.json() as { organization: { id: string }; membership_id: string };
    expect(await counts()).toEqual({ organizations: 3, memberships: 3, events: 2 });

    // The two invitations are as they were: the person may still accept one.
    const { rows } = await pool.query(
      `SELECT id, status FROM memberships WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[open.membershipId, stale.membershipId]],
    );
    expect(rows.map((r) => r.status)).toEqual(["invited", "invited"]);
    const me = (await read(LOGIN, "/api/v1/me")).json() as {
      memberships: Array<{ membership_id: string; status: string }>;
      can_create_organization: boolean;
    };
    expect(me.memberships.map((m) => [m.membership_id, m.status]).sort()).toEqual(
      [
        [own.membership_id, "active"],
        [open.membershipId, "invited"],
      ].sort(),
    );
    expect(me.can_create_organization).toBe(false);
    const entered = await read(LOGIN, `/api/v1/organizations/${withInvitation}/team/me`);
    expect(entered.statusCode, entered.body).toBe(200);
  });

  it("an invitation disabled before it was ever accepted does not stop it either", async () => {
    const organizationId = await seedOrganization("Org Never Entered");
    const never = await seedMember(pool, {
      organizationId,
      role: "operator",
      status: "disabled",
      email: "member@example.com",
      clerkUserId: LOGIN,
    });
    await pool.query(
      `INSERT INTO membership_invitations
              (id, membership_id, organization_id, clerk_invitation_id, status, invited_by_type)
       VALUES (gen_uuid_v7(), $1, $2, 'inv_test_seeded', 'sent', 'user')`,
      [never.membershipId, organizationId],
    );
    expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(true);
    const res = await create({ login: LOGIN });
    expect(res.statusCode, res.body).toBe(201);

    // The same membership with its acceptance on record would have counted.
    await pool.query(
      `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action, actor_type)
       VALUES (gen_uuid_v7(), $1, 'membership', $2, 'team.invitation_accepted', 'system')`,
      [organizationId, never.membershipId],
    );
    await pool.query(`DELETE FROM memberships WHERE id = $1`, [
      (res.json() as { membership_id: string }).membership_id,
    ]);
    expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(false);
    expectAlreadyHas(await create({ login: LOGIN, payload: { ...BODY, name: "Second" } }));
  });

  it("a membership in a deleted organization does not count, as GET /api/v1/me says", async () => {
    const organizationId = await seedOrganization("Org Gone", "deleted");
    await seedMember(pool, {
      organizationId,
      role: "owner",
      email: "member@example.com",
      clerkUserId: LOGIN,
    });
    expect((await read(LOGIN, "/api/v1/me")).json().can_create_organization).toBe(true);
    const res = await create({ login: LOGIN });
    expect(res.statusCode, res.body).toBe(201);
    expect(await counts()).toEqual({ organizations: 2, memberships: 2, events: 2 });
  });

  it("requests at once, each with its own key: one organization, the others refused", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    const answers = await Promise.all([1, 2, 3, 4].map(() => create({ login: LOGIN })));
    expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
    for (const res of answers) if (res.statusCode === 409) expectAlreadyHas(res);
    expect(await counts()).toEqual(ONE);
  });

  it("two requests at once with the same key: exactly one organization", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    const key = "test-key-at-once";
    const answers = await Promise.all([
      create({ login: LOGIN, key }),
      create({ login: LOGIN, key }),
    ]);
    // The record is written after the answer: the second request either finds
    // it (the same 201) or runs and is refused.
    const created = answers.filter((r) => r.statusCode === 201);
    expect(created.length).toBeGreaterThanOrEqual(1);
    for (const res of answers) {
      if (res.statusCode === 201) expect(res.json()).toEqual(created[0]!.json());
      else expectAlreadyHas(res);
    }
    expect(await counts()).toEqual(ONE);
    // A later retry gets the answer of the creation, never the refusal.
    const later = await create({ login: LOGIN, key });
    expect(later.statusCode, later.body).toBe(201);
    expect(later.json()).toEqual(created[0]!.json());
  });

  it("waits for the person's row, and then sees the membership made meanwhile", async () => {
    const personId = await seedPerson(LOGIN, "owner@example.com");
    const organizationId = await seedOrganization("Org Meanwhile");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT id FROM people WHERE id = $1 FOR UPDATE`, [personId]);
      const pending = create({ login: LOGIN });
      // Until the creation is seen waiting for a lock.
      await expect
        .poll(
          async () => {
            const { rows } = await pool.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            return rows[0].n;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
      await client.query(
        `INSERT INTO memberships (id, person_id, organization_id, profile_id, role, status,
                                  status_changed_by_type)
         VALUES (gen_uuid_v7(), $1, $2, $3, 'owner', 'active', 'system')`,
        [personId, organizationId, PLATFORM_PROFILE_IDS.owner],
      );
      await client.query("COMMIT");
      expectAlreadyHas(await pending);
    } finally {
      client.release();
    }
    expect(await counts()).toEqual({ organizations: 1, memberships: 1, events: 0 });
  });

  it("two logins with the same key: each creates its own, and gets its own answer", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    await seedPerson(OTHER, "other.owner@example.com");
    const key = "same-key-for-everyone";
    const mine = await create({ login: LOGIN, key });
    const other = await create({ login: OTHER, key, payload: { ...BODY, name: "Other Example" } });
    expect(mine.statusCode, mine.body).toBe(201);
    expect(other.statusCode, other.body).toBe(201);
    expect(other.headers["idempotent-replay"]).toBeUndefined();
    expect(other.json().organization.name).toBe("Other Example");
    expect(other.json().organization.id).not.toBe(mine.json().organization.id);
    expect(await counts()).toEqual({ organizations: 2, memberships: 2, events: 4 });
    // Neither reaches the other's organization.
    const crossed = await read(OTHER, `/api/v1/organizations/${mine.json().organization.id}`);
    expect(crossed.statusCode).toBe(403);
  });
});

// ----- The sign-up gate -----

describe("the sign-up gate", () => {
  it("refuses with nothing written; once it lets the person, the creation passes", async () => {
    const personId = await seedPerson(LOGIN, "owner@example.com");
    const asked: unknown[] = [];
    await expect(
      lifecycle.createOrganizationForLogin(personId, BODY, {
        signupGate: async (_tx, person) => {
          asked.push(person);
          return false;
        },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", details: { reason: "signup_not_released" } });
    expect(asked).toEqual([
      { id: personId, name: "Seeded Person", email: "owner@example.com", language: null },
    ]);
    expect(await counts()).toEqual(NOTHING);

    const res = await create({ login: LOGIN });
    expect(res.statusCode, res.body).toBe(201);
    expect(await counts()).toEqual(ONE);
  });
});

// ----- Refusals before the creation -----

describe("POST /api/v1/me/organizations — who may call, and with what", () => {
  it("refuses a body out of shape and a missing key, with nothing written", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    const without = (field: keyof typeof BODY) => {
      const body: Partial<typeof BODY> = { ...BODY };
      delete body[field];
      return body;
    };
    for (const payload of [
      {},
      without("name"),
      without("timezone"),
      without("currency"),
      without("locale"),
      { ...BODY, name: "   " },
      { ...BODY, timezone: "Nowhere/City" },
      { ...BODY, currency: "REAL" },
      { ...BODY, locale: "pt_BR" },
      { ...BODY, niche: "clinic" },
      { ...BODY, owner: { name: "Another", email: "another@example.com" } },
    ]) {
      // The creation's rate limit is not what is under test here.
      await flushRedis();
      const res = await create({ login: LOGIN, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe("INVALID_INPUT");
    }
    await flushRedis();
    const noKey = await create({ login: LOGIN, key: null });
    expect(noKey.statusCode, noKey.body).toBe(400);
    expect(noKey.json().error.details).toEqual({ header: "Idempotency-Key" });
    expect(await counts()).toEqual(NOTHING);
  });

  it("a partner key, a token that is not a login's and no credential: 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    const embed = await new SignJWT({ aud: "bevox-embed", iat: now, exp: now + 300 })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(randomBytes(32));
    const staff = await new SignJWT({ role: "bevox_admin", iat: now, exp: now + 300 })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(randomBytes(32));
    for (const [name, headers] of [
      ["partner key", { authorization: `Bearer ${issuePartnerKey().key}` }],
      ["embed access token", { authorization: `Bearer ${embed}` }],
      ["staff token", { authorization: `Bearer ${staff}` }],
      ["nothing", {}],
    ] as Array<[string, Record<string, string>]>) {
      const res = await create({ headers });
      expect(res.statusCode, name).toBe(401);
      expect(res.json().error.code, name).toBe("UNAUTHENTICATED");
    }
    expect(await counts()).toEqual(NOTHING);
  });

  it("its own per-login limit: 429 for that login's creations only", async () => {
    await seedPerson(LOGIN, "owner@example.com");
    await seedPerson(OTHER, "other.owner@example.com");
    const { ME_CREATE_RATE_LIMIT } = await import("@/modules/me/routes.js");
    expect(ME_CREATE_RATE_LIMIT).toEqual({ max: 5, windowSeconds: 60 });
    // The reads are counted apart.
    for (let i = 0; i < 6; i++) expect((await read(LOGIN, "/api/v1/me")).statusCode).toBe(200);
    for (let i = 0; i < ME_CREATE_RATE_LIMIT.max; i++) {
      expect((await create({ login: LOGIN })).statusCode).toBe(i === 0 ? 201 : 409);
    }
    const limited = await create({ login: LOGIN });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect((await read(LOGIN, "/api/v1/me")).statusCode).toBe(200);
    expect((await create({ login: OTHER })).statusCode).toBe(201);
  });
});
