/**
 * Integration test — a login's own routes (`GET` and `PATCH /api/v1/me`) and
 * the person of a first login, against a real Postgres and Redis, with Clerk
 * replaced by a local `node:http` server:
 *
 *  - a new login with a verified e-mail: its person is created (Clerk's name,
 *    the e-mail, the login; no membership), `can_create_organization` is
 *    true, and a second read neither asks Clerk nor creates another person;
 *    without a name at Clerk, the part of the e-mail before the `@`;
 *  - two first requests at once make one person; an invited person's two
 *    first requests accept the invitation once; two logins with one e-mail
 *    at once make one person, and the other login is refused;
 *  - a first request into an organization that finds nobody, while another
 *    of the same login links it (each outcome of its own lookup, the order
 *    forced): let in; without a membership there, with a disabled one or
 *    with no open invitation, refused as ever; and the whole first page at
 *    once, many times: everything answered 200, one acceptance;
 *  - the invited person of that e-mail (no login yet): linked, its
 *    invitation accepted, its membership active with its access, the audit
 *    event of the acceptance, and no new person;
 *  - an unverified primary e-mail (whatever other address is verified): 403 `email_not_verified`, nothing written; once
 *    Clerk says verified, the next request passes at once (no remembered
 *    lookup on this door);
 *  - the person of that e-mail with another login: 409 `login_conflict`,
 *    nothing written;
 *  - Clerk failing, and Clerk not configured: 502, nothing written; the next
 *    attempt passes;
 *  - the memberships a login sees: active (with the effective access, its
 *    adjustments included), invited with an open invitation, disabled; not an
 *    invited one without an open invitation, nor one in a deleted
 *    organization; by organization name, each with its organization's
 *    status; reading changes no membership;
 *  - one login never reads another's person or memberships, whatever the
 *    request carries;
 *  - with no active membership, only the declared fields of the
 *    organization (id, name, status) and no access;
 *  - the language: set, read back, cleared; only the login's own person,
 *    with no audit event; a body out of shape and a missing key refused; two
 *    logins with the same `Idempotency-Key` never share an answer;
 *  - a partner key, an embed access token, a staff token and no credential:
 *    401;
 *  - the per-login rate limit: 429 for that login only.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The fake Clerk
 * listens on 127.0.0.1 on a port of its own and records every request. The
 * Bevox login comes through its test seam (`x-test-clerk-user`, honored only
 * with TEST_AUTH_BYPASS_ENABLED=true). Every key and secret is obviously
 * fake and every value synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/me-routes.test.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout } from "node:timers/promises";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Redis } from "ioredis";
import { SignJWT } from "jose";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import { clerkLookupMemory } from "@/modules/team/clerk-lookup-memory.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";

import { clearTeam, seedMember, setMemberAdjustments } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake values.
const CLERK_KEY = "sk_test_fake_key_not_real";
const STAFF_PASSWORD = "correct horse battery staple";

// ----- The fake Clerk -----

interface RecordedRequest {
  method: string;
  path: string;
}

/** How the fake Clerk answers a user read. */
let clerkMode: "ok" | "fail500" | "rate429" = "ok";
/** What the fake Clerk's 429 says in `Retry-After`; null for no header. */
let clerkRetryAfter: string | null = "30";
const recorded: RecordedRequest[] = [];
/** The users the fake Clerk knows, by login id. */
const clerkUsers = new Map<string, Record<string, unknown>>();
let clerkServer: Server;
let clerkBaseUrl = "";

function clerkUser(
  id: string,
  email: string,
  options: { status?: string; firstName?: string | null; lastName?: string | null } = {},
): Record<string, unknown> {
  return {
    object: "user",
    id,
    first_name: options.firstName === undefined ? "Example" : options.firstName,
    last_name: options.lastName === undefined ? "Person" : options.lastName,
    primary_email_address_id: `idn_${id}`,
    email_addresses: [
      {
        id: `idn_${id}`,
        object: "email_address",
        email_address: email,
        verification: { status: options.status ?? "verified", strategy: "email_code" },
      },
    ],
    public_metadata: {},
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function handleClerk(req: IncomingMessage, res: ServerResponse): void {
  const path = (req.url ?? "").split("?")[0]!;
  recorded.push({ method: req.method ?? "", path });
  if (req.headers.authorization !== `Bearer ${CLERK_KEY}`) {
    send(res, 401, { errors: [{ code: "authentication_invalid" }] });
    return;
  }
  const held = heldReads.findIndex((h) => path === `/v1/users/${h.login}`);
  if (held >= 0) {
    const [read] = heldReads.splice(held, 1);
    read!.arrive();
    void read!.answer.then(({ status, body }) => send(res, status, body));
    return;
  }
  if (clerkMode === "fail500") {
    send(res, 500, { errors: [{ code: "internal_clerk_error" }] });
    return;
  }
  if (clerkMode === "rate429") {
    res.writeHead(429, {
      "content-type": "application/json",
      ...(clerkRetryAfter === null ? {} : { "retry-after": clerkRetryAfter }),
    });
    res.end(JSON.stringify({ errors: [{ code: "too_many_requests" }] }));
    return;
  }
  const user = /^\/v1\/users\/([^/]+)$/.exec(path);
  if (req.method === "GET" && user) {
    const found = clerkUsers.get(decodeURIComponent(user[1]!));
    if (found) send(res, 200, found);
    else send(res, 404, { errors: [{ code: "resource_not_found" }] });
    return;
  }
  send(res, 404, { errors: [{ code: "resource_not_found" }] });
}

/** One user read at the fake Clerk that waits, and is then answered with what the case says. */
interface HeldRead {
  login: string;
  arrive: () => void;
  answer: Promise<{ status: number; body: unknown }>;
}
const heldReads: HeldRead[] = [];

/** The next read of this login at the fake Clerk waits: `arrived` when it is there, `answer` lets it go. */
function holdUserRead(login: string): {
  arrived: Promise<void>;
  answer: (status: number, body: unknown) => void;
} {
  let arrive!: () => void;
  let answer!: (given: { status: number; body: unknown }) => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  heldReads.push({ login, arrive, answer: new Promise((resolve) => (answer = resolve)) });
  return { arrived, answer: (status, body) => answer({ status, body }) };
}

const userGets = (login: string) =>
  recorded.filter((r) => r.method === "GET" && r.path === `/v1/users/${login}`);

// ----- The server -----

/** The lines the app logged in the case (level `warn` and above). */
const logLines: string[] = [];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let flushRedis: () => Promise<unknown>;
let redis: () => Redis;
let resetEnv: () => void;
let issuePartnerKey: () => { key: string };
let staffToken = "";

beforeAll(async () => {
  clerkServer = createServer((req, res) => {
    try {
      handleClerk(req, res);
    } catch {
      send(res, 500, {});
    }
  });
  await new Promise<void>((resolve) => clerkServer.listen(0, "127.0.0.1", resolve));
  clerkBaseUrl = `http://127.0.0.1:${(clerkServer.address() as AddressInfo).port}`;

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
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.CLERK_SECRET_KEY = CLERK_KEY;
  process.env.CLERK_API_BASE_URL = clerkBaseUrl;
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
  // Every line the app logs goes to `logLines` instead of stdout.
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write: (line: string) => void logLines.push(line),
  };

  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
  redis = getRedis;
  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  resetEnv = __resetEnvCacheForTests;
  ({ issuePartnerKey } = await import("@/modules/partners/keys.js"));

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  const email = "admin@bevox.test";
  await pool.query(
    `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
     VALUES ($1,$2,'Staff admin',$3,'bevox_admin','',true)`,
    [uuidv7(), email, await hashStaffPassword(STAFF_PASSWORD)],
  );
  const session = await app.inject({
    method: "POST",
    url: "/api/v1/staff/sessions",
    payload: { email, password: STAFF_PASSWORD },
  });
  expect(session.statusCode, session.body).toBe(200);
  staffToken = (session.json() as { access_token: string }).access_token;
}, 180_000);

beforeEach(() => {
  clerkMode = "ok";
  clerkRetryAfter = "30";
  recorded.length = 0;
  heldReads.length = 0;
  clerkUsers.clear();
  logLines.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // What the process remembers of its lookups at Clerk is the process's: a
  // case must not leave a refusal, or a pause, to the next one.
  clerkLookupMemory.clear();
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

function me(login: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-test-clerk-user": login } });
}

interface LanguageChange {
  login?: string;
  key?: string | null;
  payload: unknown;
  headers?: Record<string, string>;
  query?: string;
}

function changeLanguage(change: LanguageChange): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "PATCH",
    url: `/api/v1/me${change.query ?? ""}`,
    headers: {
      ...(change.login === undefined ? {} : { "x-test-clerk-user": change.login }),
      ...(change.key === null ? {} : { "idempotency-key": change.key ?? randomUUID() }),
      ...change.headers,
    },
    payload: change.payload as Record<string, unknown>,
  });
}

/** A person already linked to its login; returns its id. */
async function seedPerson(login: string, email: string, name = "Seeded Person"): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO people (id, name, email, clerk_user_id) VALUES (gen_uuid_v7(), $1, $2, $3)
     RETURNING id`,
    [name, email, login],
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

async function seedInvitation(
  membershipId: string,
  organizationId: string,
  status: string,
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO membership_invitations
            (id, membership_id, organization_id, clerk_invitation_id, status, invited_by_type)
     VALUES (gen_uuid_v7(), $1, $2, 'inv_test_seeded', $3, 'system')
     RETURNING id`,
    [membershipId, organizationId, status],
  );
  return rows[0]!.id;
}

/**
 * Lets `seconds` pass for the process: only the clock is replaced (timers
 * and I/O run as usual), and `afterEach` gives the real one back.
 */
function passTime(seconds: number): void {
  const at = Date.now() + seconds * 1000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
}

/** The membership's team route of its own: a request that comes into the organization. */
function enter(login: string, organizationId: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: `/api/v1/organizations/${organizationId}/team/me`,
    headers: { "x-test-clerk-user": login },
  });
}

/**
 * The next request of this login that found no membership waits before its
 * lookup looks at anything: `arrived` when it is there, `go` lets it go on.
 * What it read is by then from before whatever the case does meanwhile.
 */
function holdLookup(login: string): { arrived: Promise<void>; go: () => void } {
  let arrive!: () => void;
  let go!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const gone = new Promise<void>((resolve) => (go = resolve));
  const client = redis();
  const exists = client.exists.bind(client) as (key: string) => Promise<number>;
  let held = false;
  vi.spyOn(client, "exists").mockImplementation((async (key: string) => {
    if (!held && key === `team:clerk-lookup:${login}`) {
      held = true;
      arrive();
      await gone;
    }
    return exists(key);
  }) as unknown as typeof client.exists);
  return { arrived, go };
}

/** A membership's status and the statuses of its invitation rows, the oldest first. */
async function membershipState(
  membershipId: string,
): Promise<{ status: string | null; invitations: string[] }> {
  const { rows: membership } = await pool.query<{ status: string }>(
    `SELECT status FROM memberships WHERE id = $1`,
    [membershipId],
  );
  const { rows: invitations } = await pool.query<{ status: string }>(
    `SELECT status FROM membership_invitations WHERE membership_id = $1 ORDER BY created_at, id`,
    [membershipId],
  );
  return {
    status: membership[0]?.status ?? null,
    invitations: invitations.map((r) => r.status),
  };
}

async function peopleWith(where: string, value: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT id, name, email, clerk_user_id, language FROM people WHERE ${where}`,
    [value],
  );
  return rows;
}

const ownerProfile = PLATFORM_PROFILES.find((p) => p.key === "owner")!;
/** What the access of the platform profile of an owner lists, by name. */
const OWNER_MODULES = [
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
];

/** How many first pages are opened, each of a login never seen before. */
const FIRST_PAGE_ROUNDS = 60;

// ----- The person of a first login -----

describe("GET /api/v1/me — the person of a first login", () => {
  it("a new login with a verified e-mail: its person is created, with no membership, once", async () => {
    const login = "user_test_new_login";
    clerkUsers.set(login, clerkUser(login, "new.person@example.com", { firstName: "Ana" }));

    const first = await me(login);
    expect(first.statusCode, first.body).toBe(200);
    const created = await peopleWith("clerk_user_id = $1", login);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      name: "Ana Person",
      email: "new.person@example.com",
      language: null,
    });
    expect(first.json()).toEqual({
      person: {
        id: created[0]!["id"],
        name: "Ana Person",
        email: "new.person@example.com",
        language: null,
      },
      memberships: [],
      can_create_organization: true,
    });
    expect(userGets(login)).toHaveLength(1);
    const { rows: memberships } = await pool.query(`SELECT id FROM memberships`);
    expect(memberships).toEqual([]);
    // The person of a login without an organization has no audit event.
    const { rows: events } = await pool.query(`SELECT id FROM audit_events`);
    expect(events).toEqual([]);

    // The second read: the same person, Clerk not asked again.
    const second = await me(login);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(userGets(login)).toHaveLength(1);
    expect(await peopleWith("lower(email) = lower($1)", "new.person@example.com")).toHaveLength(1);
  });

  it("without a name at Clerk: the part of the e-mail before the @", async () => {
    const login = "user_test_no_name";
    clerkUsers.set(
      login,
      clerkUser(login, "first.last@example.com", { firstName: null, lastName: null }),
    );
    const res = await me(login);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().person.name).toBe("first.last");
  });

  it("two first requests at once make one person", async () => {
    const login = "user_test_concurrent";
    clerkUsers.set(login, clerkUser(login, "concurrent@example.com"));
    const [a, b] = await Promise.all([me(login), me(login)]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(a.json().person.id).toBe(b.json().person.id);
    expect(await peopleWith("clerk_user_id = $1", login)).toHaveLength(1);
    expect(await peopleWith("lower(email) = lower($1)", "concurrent@example.com")).toHaveLength(1);
  });

  it("an invited person's two first requests at once: linked once, and nothing accepted", async () => {
    const login = "user_test_invited_twice";
    const organizationId = await seedOrganization("Org Invited Twice");
    const invited = await seedMember(pool, {
      organizationId,
      role: "operator",
      status: "invited",
      email: "invited.twice@example.com",
      clerkUserId: null,
    });
    await seedInvitation(invited.membershipId, organizationId, "sent");
    clerkUsers.set(login, clerkUser(login, "invited.twice@example.com"));

    const answers = await Promise.all([me(login), me(login)]);
    for (const res of answers) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().person.id).toBe(invited.personId);
      // Reading links the login; the invitation waits for the person to come in.
      expect(res.json().memberships).toMatchObject([
        { membership_id: invited.membershipId, status: "invited", access: null },
      ]);
      expect(res.json().can_create_organization).toBe(true);
    }
    expect(await peopleWith("clerk_user_id = $1", login)).toHaveLength(1);
    expect(await membershipState(invited.membershipId)).toEqual({
      status: "invited",
      invitations: ["sent"],
    });
    const { rows: events } = await pool.query(`SELECT action FROM audit_events`);
    expect(events).toEqual([]);
  });

  it("two logins with one e-mail at once: one person, and the other login is refused", async () => {
    const logins = ["user_test_same_email_a", "user_test_same_email_b"];
    for (const login of logins) clerkUsers.set(login, clerkUser(login, "same@example.com"));
    const answers = await Promise.all(logins.map((login) => me(login)));
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const winner = logins[answers.findIndex((r) => r.statusCode === 200)];
    expect(answers.find((r) => r.statusCode === 409)!.json().error.details).toEqual({
      reason: "login_conflict",
    });
    expect(await peopleWith("lower(email) = lower($1)", "same@example.com")).toMatchObject([
      { clerk_user_id: winner },
    ]);
  });

  it("the invited person of that e-mail: linked, with its own name, and the invitation still to accept", async () => {
    const login = "user_test_invited";
    const organizationId = await seedOrganization("Org Invited");
    const invited = await seedMember(pool, {
      organizationId,
      role: "owner",
      status: "invited",
      email: "invited.owner@example.com",
      // What whoever invited typed.
      name: "Typed By The Inviter",
      clerkUserId: null,
    });
    await seedInvitation(invited.membershipId, organizationId, "sent");
    // Clerk spells the address in capitals: the person is found ignoring case.
    clerkUsers.set(
      login,
      clerkUser(login, "Invited.Owner@Example.com", { firstName: "Real", lastName: "Name" }),
    );

    const first = await me(login);
    expect(first.statusCode, first.body).toBe(200);
    const invitedMembership = {
      membership_id: invited.membershipId,
      role: "owner",
      profile: { id: ownerProfile.id, key: "owner", name: ownerProfile.name },
      business_function: null,
      organization: { id: organizationId, name: "Org Invited", status: "active" },
    };
    expect(first.json()).toEqual({
      // The name is the person's own, from its login: not the inviter's guess.
      person: {
        id: invited.personId,
        name: "Real Name",
        email: "invited.owner@example.com",
        language: null,
      },
      // Linked, and not a member yet: the invitation is shown, to be accepted.
      memberships: [{ ...invitedMembership, status: "invited", access: null }],
      can_create_organization: true,
    });
    expect(await peopleWith("lower(email) = lower($1)", "invited.owner@example.com")).toEqual([
      {
        id: invited.personId,
        name: "Real Name",
        email: "invited.owner@example.com",
        clerk_user_id: login,
        language: null,
      },
    ]);
    expect(await membershipState(invited.membershipId)).toEqual({
      status: "invited",
      invitations: ["sent"],
    });
    expect((await pool.query(`SELECT action FROM audit_events`)).rows).toEqual([]);
    // Reading again changes nothing either.
    expect((await me(login)).json()).toEqual(first.json());
    expect(await membershipState(invited.membershipId)).toMatchObject({ status: "invited" });

    // Coming into the organization is what accepts it.
    const entered = await enter(login, organizationId);
    expect(entered.statusCode, entered.body).toBe(200);
    expect(entered.json().access).toEqual({
      role: "owner",
      modules: OWNER_MODULES,
      hidden: [],
    });
    const { rows: membership } = await pool.query(
      `SELECT status, status_changed_by_type, profile_id, role FROM memberships WHERE id = $1`,
      [invited.membershipId],
    );
    expect(membership).toEqual([
      {
        status: "active",
        status_changed_by_type: "system",
        profile_id: ownerProfile.id,
        role: "owner",
      },
    ]);
    expect(await membershipState(invited.membershipId)).toEqual({
      status: "active",
      invitations: ["accepted"],
    });
    const { rows: events } = await pool.query(
      `SELECT organization_id, entity_id, action, actor_type FROM audit_events`,
    );
    expect(events).toEqual([
      {
        organization_id: organizationId,
        entity_id: invited.membershipId,
        action: "team.invitation_accepted",
        actor_type: "system",
      },
    ]);
    expect((await me(login)).json()).toMatchObject({
      person: { name: "Real Name" },
      memberships: [
        {
          ...invitedMembership,
          status: "active",
          access: { role: "owner", modules: OWNER_MODULES, hidden: [] },
        },
      ],
      can_create_organization: false,
    });
  });

  it("a login without a name at Clerk keeps the name the person had; a linked person is never renamed here", async () => {
    const login = "user_test_invited_unnamed";
    const organizationId = await seedOrganization("Org Unnamed");
    const invited = await seedMember(pool, {
      organizationId,
      role: "operator",
      status: "invited",
      email: "invited.unnamed@example.com",
      name: "Typed By The Inviter",
      clerkUserId: null,
    });
    await seedInvitation(invited.membershipId, organizationId, "sent");
    clerkUsers.set(
      login,
      clerkUser(login, "invited.unnamed@example.com", { firstName: null, lastName: null }),
    );
    expect((await me(login)).json().person.name).toBe("Typed By The Inviter");

    // The login has a person now: Clerk is not asked again, whatever it would say.
    clerkUsers.set(
      login,
      clerkUser(login, "invited.unnamed@example.com", { firstName: "Later", lastName: "Name" }),
    );
    expect((await me(login)).json().person.name).toBe("Typed By The Inviter");
    expect(await enter(login, organizationId)).toMatchObject({ statusCode: 200 });
    expect((await me(login)).json().person.name).toBe("Typed By The Inviter");
  });

  it("several invitations: the person enters one, and the others stay open", async () => {
    const login = "user_test_invited_thrice";
    const email = "invited.thrice@example.com";
    const [alpha, bravo, charlie] = [
      await seedOrganization("Org Three Alpha"),
      await seedOrganization("Org Three Bravo"),
      await seedOrganization("Org Three Charlie"),
    ];
    const invitedTo = async (organizationId: string, role: string, invitation: string) => {
      const member = await seedMember(pool, {
        organizationId,
        role,
        status: "invited",
        email,
        clerkUserId: null,
      });
      await seedInvitation(member.membershipId, organizationId, invitation);
      return member.membershipId;
    };
    const inAlpha = await invitedTo(alpha, "admin", "sent");
    const inBravo = await invitedTo(bravo, "operator", "sent");
    // An invitation the identity provider never took is open too.
    const inCharlie = await invitedTo(charlie, "professional_viewer", "not_sent");
    clerkUsers.set(login, clerkUser(login, email));

    const before = (await me(login)).json();
    expect(before.memberships.map((m: { status: string }) => m.status)).toEqual([
      "invited",
      "invited",
      "invited",
    ]);
    expect(before.can_create_organization).toBe(true);

    // It enters Bravo: an active member there, with the invitation's profile.
    const entered = await enter(login, bravo);
    expect(entered.statusCode, entered.body).toBe(200);
    expect(entered.json().member).toMatchObject({
      id: inBravo,
      role: "operator",
      status: "active",
      profile: { key: "reception" },
    });
    expect(await membershipState(inBravo)).toEqual({ status: "active", invitations: ["accepted"] });
    // The other two were not touched.
    expect(await membershipState(inAlpha)).toEqual({ status: "invited", invitations: ["sent"] });
    expect(await membershipState(inCharlie)).toEqual({
      status: "invited",
      invitations: ["not_sent"],
    });
    const { rows: events } = await pool.query(
      `SELECT organization_id, entity_id, action FROM audit_events`,
    );
    expect(events).toEqual([
      { organization_id: bravo, entity_id: inBravo, action: "team.invitation_accepted" },
    ]);
    const after = (await me(login)).json();
    expect(
      after.memberships.map((m: { membership_id: string; status: string }) => [
        m.membership_id,
        m.status,
      ]),
    ).toEqual([
      [inAlpha, "invited"],
      [inBravo, "active"],
      [inCharlie, "invited"],
    ]);
    expect(after.can_create_organization).toBe(false);

    // Later it enters Charlie, whose invitation was never sent: accepted too.
    expect((await enter(login, charlie)).statusCode).toBe(200);
    expect(await membershipState(inCharlie)).toMatchObject({ status: "active" });
    expect(await membershipState(inAlpha)).toMatchObject({ status: "invited" });
  });

  it("several requests at once into the organization, as the page after an invitation sends: all let in, one acceptance", async () => {
    for (let round = 0; round < 6; round++) {
      const login = `user_test_invited_at_once_${round}`;
      const email = `invited.at.once.${round}@example.com`;
      const organizationId = await seedOrganization(`Org At Once ${round}`);
      const invited = await seedMember(pool, {
        organizationId,
        role: "operator",
        status: "invited",
        email,
        clerkUserId: null,
      });
      await seedInvitation(invited.membershipId, organizationId, "sent");
      clerkUsers.set(login, clerkUser(login, email));
      // An odd round starts with the login already linked (the page read
      // GET /api/v1/me first); an even one links in the same requests.
      if (round % 2 === 1) expect((await me(login)).statusCode).toBe(200);

      const answers = await Promise.all([
        enter(login, organizationId),
        enter(login, organizationId),
        enter(login, organizationId),
        enter(login, organizationId),
      ]);
      expect(
        answers.map((r) => r.statusCode),
        `round ${round}`,
      ).toEqual([200, 200, 200, 200]);
      expect(await membershipState(invited.membershipId)).toEqual({
        status: "active",
        invitations: ["accepted"],
      });
      const { rows: events } = await pool.query(
        `SELECT action FROM audit_events WHERE organization_id = $1`,
        [organizationId],
      );
      expect(events, `round ${round}`).toEqual([{ action: "team.invitation_accepted" }]);
      expect(await peopleWith("lower(email) = lower($1)", email)).toHaveLength(1);
    }
  });

  // The order is forced in each: the late request has read "no membership"
  // and stands still while another of the same login links it.
  describe("a request whose login another one links meanwhile", () => {
    interface Invited {
      login: string;
      email: string;
      organizationId: string;
      membershipId: string;
    }

    async function invite(
      label: string,
      options: { status?: "invited" | "disabled"; invitation?: string } = {},
    ): Promise<Invited> {
      const login = `user_test_race_${label}`;
      const email = `race.${label}@example.com`;
      const organizationId = await seedOrganization(`Org Race ${label}`);
      const { membershipId } = await seedMember(pool, {
        organizationId,
        role: "operator",
        status: options.status ?? "invited",
        email,
        clerkUserId: null,
      });
      await seedInvitation(membershipId, organizationId, options.invitation ?? "sent");
      clerkUsers.set(login, clerkUser(login, email));
      return { login, email, organizationId, membershipId };
    }

    async function expectAcceptedOnce(invited: Invited): Promise<void> {
      expect(await membershipState(invited.membershipId)).toEqual({
        status: "active",
        invitations: ["accepted"],
      });
      const { rows } = await pool.query(`SELECT action FROM audit_events`);
      expect(rows).toEqual([{ action: "team.invitation_accepted" }]);
      expect(await peopleWith("clerk_user_id = $1", invited.login)).toHaveLength(1);
    }

    it("the login has its person by then: let in, Clerk asked once in all", async () => {
      const invited = await invite("has_person");
      const hold = holdLookup(invited.login);
      const late = enter(invited.login, invited.organizationId);
      await hold.arrived;
      const first = await enter(invited.login, invited.organizationId);
      expect(first.statusCode, first.body).toBe(200);
      hold.go();
      const res = await late;
      expect(res.statusCode, res.body).toBe(200);
      expect(userGets(invited.login)).toHaveLength(1);
      await expectAcceptedOnce(invited);
    });

    it("linked by GET /api/v1/me, which accepts nothing: the late request accepts, and is let in", async () => {
      const invited = await invite("me_first");
      const hold = holdLookup(invited.login);
      const late = enter(invited.login, invited.organizationId);
      await hold.arrived;
      expect((await me(invited.login)).statusCode).toBe(200);
      expect(await membershipState(invited.membershipId)).toMatchObject({ status: "invited" });
      hold.go();
      const res = await late;
      expect(res.statusCode, res.body).toBe(200);
      expect(userGets(invited.login)).toHaveLength(1);
      await expectAcceptedOnce(invited);
    });

    it("a failed lookup of the login is remembered by then, and it was linked after: let in", async () => {
      const invited = await invite("cached");
      const hold = holdLookup(invited.login);
      const late = enter(invited.login, invited.organizationId);
      await hold.arrived;
      clerkMode = "fail500";
      expect((await enter(invited.login, invited.organizationId)).statusCode).toBe(403);
      clerkMode = "ok";
      expect((await me(invited.login)).statusCode).toBe(200);
      hold.go();
      const res = await late;
      expect(res.statusCode, res.body).toBe(200);
      expect(userGets(invited.login)).toHaveLength(2);
      await expectAcceptedOnce(invited);
    });

    it("its own read at Clerk fails (500, or 429) after another linked the login: let in", async () => {
      for (const status of [500, 429]) {
        const invited = await invite(`clerk_${status}`);
        const read = holdUserRead(invited.login);
        const late = enter(invited.login, invited.organizationId);
        await read.arrived;
        expect((await enter(invited.login, invited.organizationId)).statusCode).toBe(200);
        read.answer(status, { errors: [{ code: "example" }] });
        const res = await late;
        expect(res.statusCode, `${status} ${res.body}`).toBe(200);
        await expectAcceptedOnce(invited);
        await pool.query(`DELETE FROM audit_events`);
        // What the late one remembered refuses nobody: the login has its person.
        expect((await enter(invited.login, invited.organizationId)).statusCode).toBe(200);
      }
    });

    it("Clerk told it an older e-mail, of somebody else: let in as itself, and that person gets no login", async () => {
      const invited = await invite("not_linked");
      const other = await seedMember(pool, {
        organizationId: invited.organizationId,
        role: "admin",
        status: "invited",
        email: "race.older@example.com",
        clerkUserId: null,
      });
      await seedInvitation(other.membershipId, invited.organizationId, "sent");
      const read = holdUserRead(invited.login);
      const late = enter(invited.login, invited.organizationId);
      await read.arrived;
      expect((await enter(invited.login, invited.organizationId)).statusCode).toBe(200);
      read.answer(200, clerkUser(invited.login, "race.older@example.com"));
      const res = await late;
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().member).toMatchObject({ id: invited.membershipId, role: "operator" });
      expect(await membershipState(other.membershipId)).toEqual({
        status: "invited",
        invitations: ["sent"],
      });
      expect(await peopleWith("lower(email) = lower($1)", "race.older@example.com")).toMatchObject([
        { clerk_user_id: null },
      ]);
      await expectAcceptedOnce(invited);
    });

    it("no membership there, a disabled one, or an invitation not open: still refused, nothing written, Clerk not asked again", async () => {
      const elsewhere = await invite("no_membership");
      const refusals: Array<[string, Invited, string]> = [
        ["no membership", elsewhere, await seedOrganization("Org Race Not Theirs")],
      ];
      for (const [label, invited] of [
        ["disabled", await invite("disabled", { status: "disabled" })],
        ["not open", await invite("not_open", { invitation: "revoked" })],
      ] as const) {
        refusals.push([label, invited, invited.organizationId]);
      }
      for (const [label, invited, organizationId] of refusals) {
        const before = await membershipState(invited.membershipId);
        const hold = holdLookup(invited.login);
        const late = enter(invited.login, organizationId);
        await hold.arrived;
        expect((await me(invited.login)).statusCode).toBe(200);
        hold.go();
        const res = await late;
        expect(res.statusCode, `${label} ${res.body}`).toBe(403);
        expect(res.json().error.message, label).toBe(
          "The login has no active access to this organization",
        );
        expect(res.json().error.details, label).toBeUndefined();
        expect(await membershipState(invited.membershipId), label).toEqual(before);
        expect(userGets(invited.login), label).toHaveLength(1);
      }
      expect((await pool.query(`SELECT action FROM audit_events`)).rows).toEqual([]);
    });
  });

  it("the whole first page at once, many times: everything answered, one person, one acceptance", async () => {
    const codes = new Map<number, number>();
    for (let round = 0; round < FIRST_PAGE_ROUNDS; round++) {
      const login = `user_test_first_page_${round}`;
      const email = `first.page.${round}@example.com`;
      const organizationId = await seedOrganization(`Org First Page ${round}`);
      const invited = await seedMember(pool, {
        organizationId,
        role: "admin",
        status: "invited",
        email,
        clerkUserId: null,
      });
      await seedInvitation(invited.membershipId, organizationId, "sent");
      clerkUsers.set(login, clerkUser(login, email));
      const inOrganization = `/api/v1/organizations/${organizationId}`;
      const page = [
        "/api/v1/me",
        `${inOrganization}/team/me`,
        `${inOrganization}/faq/summary`,
        `${inOrganization}/faq/readiness`,
        `${inOrganization}/team/members?status=active&per_page=1`,
        `${inOrganization}/team/members?status=invited&per_page=1`,
      ];
      // Each round starts with another of them, and they arrive together or a
      // few milliseconds apart: some while the login is being linked.
      const first = round % page.length;
      const apart = Math.floor(round / page.length) % 5;
      const answers = await Promise.all(
        [...page.slice(first), ...page.slice(0, first)].map(async (url, i) => {
          await setTimeout(i * apart);
          return app.inject({ method: "GET", url, headers: { "x-test-clerk-user": login } });
        }),
      );
      for (const res of answers) codes.set(res.statusCode, (codes.get(res.statusCode) ?? 0) + 1);
      expect(await membershipState(invited.membershipId)).toEqual({
        status: "active",
        invitations: ["accepted"],
      });
      const { rows: events } = await pool.query(
        `SELECT action FROM audit_events WHERE organization_id = $1`,
        [organizationId],
      );
      expect(events, `round ${round}`).toEqual([{ action: "team.invitation_accepted" }]);
      expect(await peopleWith("lower(email) = lower($1)", email)).toHaveLength(1);
    }
    expect(Object.fromEntries(codes)).toEqual({ 200: FIRST_PAGE_ROUNDS * 6 });
  });

  it("an invitation cancelled, or no longer open, gives nothing", async () => {
    const login = "user_test_invited_closed";
    const email = "invited.closed@example.com";
    const cancelled = await seedOrganization("Org Cancelled");
    const closed = await seedOrganization("Org Closed");
    // Cancelled: the membership went with it, and the row stays as revoked.
    const gone = await seedMember(pool, {
      organizationId: cancelled,
      role: "admin",
      status: "invited",
      email,
      clerkUserId: null,
    });
    await seedInvitation(gone.membershipId, cancelled, "revoked");
    await pool.query(`DELETE FROM memberships WHERE id = $1`, [gone.membershipId]);
    // Invited, with no invitation open any more.
    const stale = await seedMember(pool, {
      organizationId: closed,
      role: "admin",
      status: "invited",
      email,
      clerkUserId: null,
    });
    await seedInvitation(stale.membershipId, closed, "revoked");
    clerkUsers.set(login, clerkUser(login, email));

    expect((await me(login)).json()).toMatchObject({
      person: { id: stale.personId },
      memberships: [],
      can_create_organization: true,
    });
    for (const organizationId of [cancelled, closed]) {
      const res = await enter(login, organizationId);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error.details).toBeUndefined();
    }
    expect(await membershipState(stale.membershipId)).toEqual({
      status: "invited",
      invitations: ["revoked"],
    });
    expect((await pool.query(`SELECT action FROM audit_events`)).rows).toEqual([]);
  });

  it("an unverified e-mail: 403 email_not_verified, nothing written; verified, it passes ten seconds after", async () => {
    const login = "user_test_unverified";
    clerkUsers.set(login, clerkUser(login, "unverified@example.com", { status: "unverified" }));

    const refused = await me(login);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error).toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "email_not_verified" },
    });
    expect(refused.body).not.toContain("unverified@example.com");
    expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
    expect(await peopleWith("lower(email) = lower($1)", "unverified@example.com")).toEqual([]);

    // The person confirms the e-mail. The refusal is remembered for ten
    // seconds: until then the answer is the same and Clerk is not asked.
    clerkUsers.set(login, clerkUser(login, "unverified@example.com"));
    const tooSoon = await me(login);
    expect(tooSoon.statusCode, tooSoon.body).toBe(403);
    expect(tooSoon.json().error.details).toEqual({ reason: "email_not_verified" });
    expect(userGets(login)).toHaveLength(1);

    // Ten seconds after the refusal it passes.
    passTime(10);
    const passed = await me(login);
    expect(passed.statusCode, passed.body).toBe(200);
    expect(userGets(login)).toHaveLength(2);
  });

  it("a login that gets no person asks Clerk once, not on every request", async () => {
    const login = "user_test_unverified_often";
    clerkUsers.set(login, clerkUser(login, "often@example.com", { status: "unverified" }));
    const other = "user_test_unverified_other";
    clerkUsers.set(other, clerkUser(other, "other.often@example.com", { status: "unverified" }));

    for (let i = 0; i < 12; i++) {
      const res = await me(login);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details).toEqual({ reason: "email_not_verified" });
      expect(res.headers["retry-after"]).toBeUndefined();
    }
    // The language and the creation ask through the same guard.
    expect((await changeLanguage({ login, payload: { language: "en" } })).statusCode).toBe(403);
    expect(userGets(login)).toHaveLength(1);
    // What is remembered is that login's: another one is asked for.
    expect((await me(other)).statusCode).toBe(403);
    expect(userGets(other)).toHaveLength(1);

    // Asked again once the ten seconds have passed, and once only.
    passTime(10);
    expect((await me(login)).statusCode).toBe(403);
    expect((await me(login)).statusCode).toBe(403);
    expect(userGets(login)).toHaveLength(2);
    expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
  });

  it("Clerk rate limiting: every login waits its Retry-After, and the answer says how long", async () => {
    const login = "user_test_limited_by_clerk";
    const other = "user_test_limited_other";
    clerkUsers.set(login, clerkUser(login, "limited.by.clerk@example.com"));
    clerkUsers.set(other, clerkUser(other, "limited.other@example.com"));
    clerkMode = "rate429";

    const first = await me(login);
    expect(first.statusCode, first.body).toBe(502);
    expect(first.json().error).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { retry_after_seconds: 30 },
    });
    expect(first.headers["retry-after"]).toBe("30");
    expect(first.body).not.toContain(login);

    // Clerk is not asked again: not for this login, not for another one, on
    // none of the three routes, and each answer says how long is left.
    for (let i = 0; i < 12; i++) {
      for (const who of [login, other]) {
        const res = await me(who);
        expect(res.statusCode).toBe(502);
        expect(res.json().error.details.retry_after_seconds).toBeGreaterThan(0);
        expect(res.json().error.details.retry_after_seconds).toBeLessThanOrEqual(30);
        expect(Number(res.headers["retry-after"])).toBe(
          res.json().error.details.retry_after_seconds,
        );
      }
    }
    expect((await changeLanguage({ login: other, payload: { language: "en" } })).statusCode).toBe(
      502,
    );
    expect(recorded).toHaveLength(1);
    // A login that has its person does not wait: Clerk is not needed for it.
    await seedPerson("user_test_known", "known@example.com");
    expect((await me("user_test_known")).statusCode).toBe(200);

    // Still paused just before the time, asked again after it.
    clerkMode = "ok";
    passTime(29);
    expect((await me(other)).statusCode).toBe(502);
    expect(recorded).toHaveLength(1);
    passTime(1);
    expect((await me(other)).statusCode).toBe(200);
    expect((await me(login)).statusCode).toBe(200);
    expect(recorded).toHaveLength(3);
    expect(logLines.join("")).not.toContain("example.com");
  });

  it("the pause is bounded: at most a minute, and ten seconds without Retry-After", async () => {
    const login = "user_test_limited_long";
    clerkUsers.set(login, clerkUser(login, "limited.long@example.com"));
    clerkMode = "rate429";
    clerkRetryAfter = "3600";
    const long = await me(login);
    expect(long.json().error.details).toEqual({ retry_after_seconds: 60 });
    expect(long.headers["retry-after"]).toBe("60");

    clerkLookupMemory.clear();
    clerkRetryAfter = null;
    const none = await me(login);
    expect(none.json().error.details).toEqual({ retry_after_seconds: 10 });
    expect(none.headers["retry-after"]).toBe("10");
  });

  it("the first use of an organization's route obeys the same pause, and starts it", async () => {
    const organizationId = await seedOrganization("Org Paused");
    const invited = await seedMember(pool, {
      organizationId,
      role: "operator",
      status: "invited",
      email: "paused.invited@example.com",
      clerkUserId: null,
    });
    await seedInvitation(invited.membershipId, organizationId, "sent");
    const login = "user_test_paused_invited";
    clerkUsers.set(login, clerkUser(login, "paused.invited@example.com"));
    const stranger = "user_test_paused_stranger";
    clerkUsers.set(stranger, clerkUser(stranger, "paused.stranger@example.com"));

    // An organization's route gets the 429: the pause starts there too.
    clerkMode = "rate429";
    expect((await enter(stranger, organizationId)).statusCode).toBe(403);
    expect(recorded).toHaveLength(1);
    clerkMode = "ok";
    // While it lasts, neither door asks Clerk for anybody.
    expect((await enter(login, organizationId)).statusCode).toBe(403);
    const paused = await me(login);
    expect(paused.statusCode).toBe(502);
    expect(paused.json().error.details).toEqual({ retry_after_seconds: 30 });
    expect(recorded).toHaveLength(1);
    expect(await membershipState(invited.membershipId)).toMatchObject({ status: "invited" });

    // After it, the invited person comes in, as if nothing had happened.
    passTime(30);
    expect((await enter(login, organizationId)).statusCode).toBe(200);
    expect(await membershipState(invited.membershipId)).toMatchObject({ status: "active" });
  });

  it("an unverified primary e-mail with a verified second one: 403, and the second one's person is not reached", async () => {
    const login = "user_test_secondary";
    const organizationId = await seedOrganization("Org Secondary");
    const invited = await seedMember(pool, {
      organizationId,
      role: "owner",
      status: "invited",
      email: "secondary@example.com",
      clerkUserId: null,
    });
    await seedInvitation(invited.membershipId, organizationId, "sent");
    const user = clerkUser(login, "primary@example.com", { status: "unverified" });
    (user["email_addresses"] as unknown[]).push({
      id: `idn_${login}_2`,
      object: "email_address",
      email_address: "secondary@example.com",
      verification: { status: "verified", strategy: "email_code" },
    });
    clerkUsers.set(login, user);

    const res = await me(login);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.details).toEqual({ reason: "email_not_verified" });
    expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
    const { rows } = await pool.query(`SELECT status FROM memberships WHERE id = $1`, [
      invited.membershipId,
    ]);
    expect(rows).toEqual([{ status: "invited" }]);
  });

  it("the person of that e-mail has another login: 409 login_conflict, nothing written", async () => {
    const login = "user_test_conflict";
    await pool.query(
      `INSERT INTO people (id, name, email, clerk_user_id)
       VALUES (gen_uuid_v7(), 'Other Login', 'taken@example.com', 'user_test_other_login')`,
    );
    clerkUsers.set(login, clerkUser(login, "taken@example.com"));

    const res = await me(login);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "CONFLICT",
      details: { reason: "login_conflict" },
    });
    expect(res.body).not.toContain("taken@example.com");
    expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
    expect(await peopleWith("lower(email) = lower($1)", "taken@example.com")).toMatchObject([
      { clerk_user_id: "user_test_other_login" },
    ]);
  });

  it("a query that fails logs the database's code and names, and nothing of the person", async () => {
    // A name the database refuses (a NUL character), on the two writes of a
    // first login that carry the person: the creation, and the link.
    const created = "user_test_query_fails_created";
    clerkUsers.set(
      created,
      clerkUser(created, "query.fails.created@example.com", { firstName: "Secret\u0000Name" }),
    );
    const linked = "user_test_query_fails_linked";
    const organizationId = await seedOrganization("Org Query Fails");
    await seedMember(pool, {
      organizationId,
      role: "operator",
      status: "invited",
      email: "query.fails.linked@example.com",
      name: "Typed By The Inviter",
      clerkUserId: null,
    });
    clerkUsers.set(
      linked,
      clerkUser(linked, "query.fails.linked@example.com", { lastName: "Secret\u0000Surname" }),
    );

    for (const [login, email] of [
      [created, "query.fails.created@example.com"],
      [linked, "query.fails.linked@example.com"],
    ] as const) {
      logLines.length = 0;
      const res = await me(login);
      expect(res.statusCode, res.body).toBe(500);
      expect(res.json().error).toMatchObject({
        code: "INTERNAL",
        message: "Internal server error",
      });

      const logged = logLines.join("");
      for (const personal of [email, login, "Secret", "Surname", "Typed By", "Example"]) {
        expect(logged, personal).not.toContain(personal);
      }
      // Neither the statement nor its parameters.
      expect(logged).not.toContain("Failed query");
      expect(logged).not.toContain("params");
      expect(logged.toLowerCase()).not.toContain("people (id");

      // What an operator needs: the class, the SQLSTATE, where it was thrown.
      const line = logLines
        .map((l) => JSON.parse(l))
        .find((l) => l.msg?.startsWith("request failed"));
      expect(line).toMatchObject({
        level: 50,
        code: "INTERNAL",
        status: 500,
        err: {
          type: "DrizzleQueryError",
          // invalid byte sequence for the encoding
          sqlstate: "22021",
          cause: { type: "DatabaseError", code: "22021" },
        },
      });
      expect(line.err.message).toBeUndefined();
      expect(line.err.stack).toMatch(/^DrizzleQueryError\n\s+at /);
      // Nothing was written.
      expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
    }
  });

  it("Clerk failing: 502 with the wait, nothing written; it passes once the failure is no longer remembered", async () => {
    const login = "user_test_clerk_down";
    clerkUsers.set(login, clerkUser(login, "clerk.down@example.com"));
    clerkMode = "fail500";
    const refused = await me(login);
    expect(refused.statusCode, refused.body).toBe(502);
    expect(refused.json().error.code).toBe("UPSTREAM_UNAVAILABLE");
    // The failed lookup is remembered for ten seconds, and the answer says so.
    expect(refused.json().error.details).toEqual({ retry_after_seconds: 10 });
    expect(refused.headers["retry-after"]).toBe("10");
    expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);

    // Clerk is back, but until then this login is answered from memory.
    clerkMode = "ok";
    const tooSoon = await me(login);
    expect(tooSoon.statusCode).toBe(502);
    expect(userGets(login)).toHaveLength(1);
    // A failure pauses nobody else: another login is asked for at once.
    const other = "user_test_clerk_back";
    clerkUsers.set(other, clerkUser(other, "clerk.back@example.com"));
    expect((await me(other)).statusCode).toBe(200);

    passTime(10);
    const passed = await me(login);
    expect(passed.statusCode, passed.body).toBe(200);
    expect(userGets(login)).toHaveLength(2);
  });

  it("Clerk not configured: 502, nothing asked and nothing written", async () => {
    const login = "user_test_no_clerk";
    clerkUsers.set(login, clerkUser(login, "no.clerk@example.com"));
    delete process.env.CLERK_SECRET_KEY;
    resetEnv();
    try {
      const res = await me(login);
      expect(res.statusCode, res.body).toBe(502);
      expect(res.json().error.code).toBe("UPSTREAM_UNAVAILABLE");
      // No wait to tell: nothing was asked, and a retry asks nothing either.
      expect(res.json().error.details).toBeUndefined();
      expect(res.headers["retry-after"]).toBeUndefined();
      expect(recorded).toEqual([]);
      expect(await peopleWith("clerk_user_id = $1", login)).toEqual([]);
    } finally {
      process.env.CLERK_SECRET_KEY = CLERK_KEY;
      resetEnv();
    }
  });
});

// ----- The memberships a login sees -----

describe("GET /api/v1/me — the memberships", () => {
  it("active, invited with an open invitation and disabled, by organization name; nothing changes", async () => {
    const login = "user_test_member";
    const alpha = await seedOrganization("Org Alpha");
    const bravo = await seedOrganization("org bravo", "suspended");
    const charlie = await seedOrganization("Org Charlie");
    const delta = await seedOrganization("Org Delta", "disabled");
    const echo = await seedOrganization("Org Echo", "deleted");

    const active = await seedMember(pool, {
      organizationId: alpha,
      role: "owner",
      email: "member@example.com",
      name: "Member Person",
      clerkUserId: login,
    });
    await setMemberAdjustments(pool, active.membershipId, {
      remove_modules: ["diagnostic"],
      hide: ["faq.import"],
    });
    const invitedOpen = await seedMember(pool, {
      organizationId: bravo,
      role: "operator",
      status: "invited",
      clerkUserId: login,
    });
    await seedInvitation(invitedOpen.membershipId, bravo, "failed");
    const invitedClosed = await seedMember(pool, {
      organizationId: charlie,
      role: "admin",
      status: "invited",
      clerkUserId: login,
    });
    await seedInvitation(invitedClosed.membershipId, charlie, "revoked");
    const disabled = await seedMember(pool, {
      organizationId: delta,
      role: "admin",
      status: "disabled",
      clerkUserId: login,
    });
    await seedMember(pool, { organizationId: echo, role: "owner", clerkUserId: login });
    const before = (await pool.query(`SELECT * FROM memberships ORDER BY id`)).rows;
    const invitationsBefore = (await pool.query(`SELECT * FROM membership_invitations ORDER BY id`))
      .rows;

    const res = await me(login);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      person: Record<string, unknown>;
      memberships: Array<Record<string, unknown>>;
      can_create_organization: boolean;
    };
    expect(body.person).toEqual({
      id: active.personId,
      name: "Member Person",
      email: "member@example.com",
      language: null,
    });
    expect(body.can_create_organization).toBe(false);
    expect(body.memberships.map((m) => m["membership_id"])).toEqual([
      active.membershipId,
      invitedOpen.membershipId,
      disabled.membershipId,
    ]);
    expect(body.memberships[0]).toMatchObject({
      status: "active",
      role: "owner",
      organization: { id: alpha, name: "Org Alpha", status: "active" },
      access: {
        role: "owner",
        modules: OWNER_MODULES.filter((name) => name !== "diagnostic"),
        hidden: ["faq.import"],
      },
    });
    expect(body.memberships[1]).toMatchObject({
      status: "invited",
      role: "operator",
      profile: { key: "reception" },
      organization: { id: bravo, name: "org bravo", status: "suspended" },
      access: null,
    });
    expect(body.memberships[2]).toMatchObject({
      status: "disabled",
      organization: { id: delta, name: "Org Delta", status: "disabled" },
      access: null,
    });
    // The person was already linked: Clerk was not asked.
    expect(recorded).toEqual([]);
    // Reading changes no membership and no invitation.
    expect((await pool.query(`SELECT * FROM memberships ORDER BY id`)).rows).toEqual(before);
    expect((await pool.query(`SELECT * FROM membership_invitations ORDER BY id`)).rows).toEqual(
      invitationsBefore,
    );
  });

  it("one login never reads another's person or memberships, whatever the request carries", async () => {
    const shared = await seedOrganization("Org Shared");
    const onlyB = await seedOrganization("Org Only B");
    const a = await seedMember(pool, {
      organizationId: shared,
      role: "operator",
      email: "login.a@example.com",
      name: "Login A",
      clerkUserId: "user_test_a",
    });
    const b = await seedMember(pool, {
      organizationId: shared,
      role: "owner",
      email: "login.b@example.com",
      name: "Login B",
      clerkUserId: "user_test_b",
    });
    const bElsewhere = await seedMember(pool, {
      organizationId: onlyB,
      role: "owner",
      clerkUserId: "user_test_b",
    });

    const plain = await me("user_test_a");
    expect(plain.statusCode, plain.body).toBe(200);
    expect(plain.json().person.id).toBe(a.personId);
    expect(plain.json().memberships.map((m: { membership_id: string }) => m.membership_id)).toEqual(
      [a.membershipId],
    );
    // Naming the other person or organization changes nothing.
    const pointed = await app.inject({
      method: "GET",
      url: `/api/v1/me?person_id=${b.personId}&organization_id=${onlyB}&email=login.b@example.com`,
      headers: { "x-test-clerk-user": "user_test_a", "x-test-clerk-organization": onlyB },
    });
    expect(pointed.statusCode, pointed.body).toBe(200);
    expect(pointed.json()).toEqual(plain.json());
    for (const other of [b.personId, b.membershipId, bElsewhere.membershipId, onlyB, "login.b@"]) {
      expect(pointed.body).not.toContain(other);
    }

    const second = await me("user_test_b");
    expect(second.json().person.id).toBe(b.personId);
    expect(
      second.json().memberships.map((m: { membership_id: string }) => m.membership_id),
    ).toEqual([bElsewhere.membershipId, b.membershipId]);
  });

  it("no active membership: the organization's id, name and status only, and no access", async () => {
    const login = "user_test_disabled_only";
    const org = await seedOrganization("Org Without Access");
    const member = await seedMember(pool, {
      organizationId: org,
      role: "admin",
      status: "disabled",
      email: "disabled.only@example.com",
      clerkUserId: login,
    });
    const res = await me(login);
    expect(res.statusCode, res.body).toBe(200);
    const adminProfile = PLATFORM_PROFILES.find((p) => p.key === "admin")!;
    expect(res.json().can_create_organization).toBe(false);
    expect(res.json().memberships).toEqual([
      {
        membership_id: member.membershipId,
        status: "disabled",
        role: "admin",
        profile: { id: adminProfile.id, key: "admin", name: adminProfile.name },
        business_function: null,
        organization: { id: org, name: "Org Without Access", status: "active" },
        access: null,
      },
    ]);
  });

  it("only a membership in a deleted organization: none shown, and the person may create", async () => {
    const login = "user_test_deleted_only";
    const gone = await seedOrganization("Org Gone", "deleted");
    await seedMember(pool, { organizationId: gone, role: "owner", clerkUserId: login });
    const res = await me(login);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ memberships: [], can_create_organization: true });
  });

  it("an invited membership without an open invitation is not shown, and does not count", async () => {
    const login = "user_test_closed_only";
    const org = await seedOrganization("Org Closed");
    await seedMember(pool, {
      organizationId: org,
      role: "admin",
      status: "invited",
      clerkUserId: login,
    });
    const res = await me(login);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ memberships: [], can_create_organization: true });
  });

  it("an open invitation is shown as invited and does not count: whoever invites decides nothing", async () => {
    const login = "user_test_open_only";
    const org = await seedOrganization("Org Open");
    const invited = await seedMember(pool, {
      organizationId: org,
      role: "admin",
      status: "invited",
      clerkUserId: login,
    });
    await seedInvitation(invited.membershipId, org, "sent");
    const res = await me(login);
    expect(res.json()).toMatchObject({
      memberships: [{ membership_id: invited.membershipId, status: "invited", access: null }],
      can_create_organization: true,
    });
  });

  it("a disabled membership counts, and is shown, only when the person was once active there", async () => {
    const seeded = async (login: string, organization: string, invitation: string | null) => {
      const org = await seedOrganization(organization);
      const member = await seedMember(pool, {
        organizationId: org,
        role: "operator",
        status: "disabled",
        clerkUserId: login,
      });
      if (invitation !== null) await seedInvitation(member.membershipId, org, invitation);
      return { org, membershipId: member.membershipId };
    };
    const shown = async (login: string) => {
      const body = (await me(login)).json() as {
        memberships: Array<{ status: string }>;
        can_create_organization: boolean;
      };
      return [body.memberships.map((m) => m.status), body.can_create_organization];
    };

    // Never an invitation (the partner's door, a sign-up, an old user): it was active.
    await seeded("user_test_left_plain", "Org Left Plain", null);
    expect(await shown("user_test_left_plain")).toEqual([["disabled"], false]);

    // Its invitation was accepted: the row says so.
    await seeded("user_test_left_accepted", "Org Left Accepted", "accepted");
    expect(await shown("user_test_left_accepted")).toEqual([["disabled"], false]);

    // Accepted through an invitation that was never sent: only the audit event says so.
    const unsent = await seeded("user_test_left_unsent", "Org Left Unsent", "not_sent");
    await pool.query(
      `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action, actor_type)
       VALUES (gen_uuid_v7(), $1, 'membership', $2, 'team.invitation_accepted', 'system')`,
      [unsent.org, unsent.membershipId],
    );
    expect(await shown("user_test_left_unsent")).toEqual([["disabled"], false]);

    // Disabled while still an invitation: the person was never there.
    for (const [login, invitation] of [
      ["user_test_never_sent", "sent"],
      ["user_test_never_failed", "failed"],
      ["user_test_never_revoked", "revoked"],
    ] as const) {
      const never = await seeded(login, `Org ${login}`, invitation);
      expect(await shown(login), invitation).toEqual([[], true]);
      // Another membership's acceptance, or another event of this one, proves nothing.
      await pool.query(
        `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action, actor_type)
         VALUES (gen_uuid_v7(), $1, 'membership', $2, 'team.member_invited', 'system'),
                (gen_uuid_v7(), $1, 'membership', $3, 'team.invitation_accepted', 'system')`,
        [never.org, never.membershipId, unsent.membershipId],
      );
      expect(await shown(login), invitation).toEqual([[], true]);
    }
  });
});

// ----- The language of the person -----

describe("PATCH /api/v1/me — the person's language", () => {
  const LOGIN = "user_test_language";
  const OTHER = "user_test_language_other";

  it("sets it, reads it back, clears it with null, and writes no audit event", async () => {
    const id = await seedPerson(LOGIN, "language@example.com", "Language Person");
    const person = { id, name: "Language Person", email: "language@example.com" };

    const set = await changeLanguage({ login: LOGIN, payload: { language: "pt-BR" } });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toEqual({ ...person, language: "pt-BR" });
    expect((await me(LOGIN)).json().person).toEqual({ ...person, language: "pt-BR" });

    const cleared = await changeLanguage({ login: LOGIN, payload: { language: null } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toEqual({ ...person, language: null });
    expect((await me(LOGIN)).json().person.language).toBeNull();

    const { rows: events } = await pool.query(`SELECT id FROM audit_events`);
    expect(events).toEqual([]);
  });

  it("changes the login's own person only, whatever the request carries", async () => {
    const mine = await seedPerson(LOGIN, "language@example.com");
    const other = await seedPerson(OTHER, "language.other@example.com");
    const org = await seedOrganization("Org Of The Other");

    const pointed = await changeLanguage({
      login: LOGIN,
      payload: { language: "en" },
      query: `?id=${other}&person_id=${other}&organization_id=${org}`,
      headers: { "x-test-clerk-organization": org },
    });
    expect(pointed.statusCode, pointed.body).toBe(200);
    expect(pointed.json().id).toBe(mine);
    // Naming a person in the body is refused.
    const named = await changeLanguage({ login: LOGIN, payload: { language: "en", id: other } });
    expect(named.statusCode, named.body).toBe(400);

    expect(await peopleWith("clerk_user_id = $1", LOGIN)).toMatchObject([{ language: "en" }]);
    expect(await peopleWith("clerk_user_id = $1", OTHER)).toMatchObject([{ language: null }]);
  });

  it("refuses a body out of shape and a missing key, with nothing written", async () => {
    await seedPerson(LOGIN, "language@example.com");
    for (const payload of [
      {},
      { language: "pt_BR" },
      { language: "x" },
      { language: "" },
      { language: "en-GB-oxendict" },
      { language: 5 },
      { language: "en", name: "Another Name" },
    ]) {
      const res = await changeLanguage({ login: LOGIN, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe("INVALID_INPUT");
    }
    const noKey = await changeLanguage({ login: LOGIN, key: null, payload: { language: "en" } });
    expect(noKey.statusCode, noKey.body).toBe(400);
    expect(noKey.json().error.details).toEqual({ header: "Idempotency-Key" });
    expect(await peopleWith("clerk_user_id = $1", LOGIN)).toMatchObject([
      { name: "Seeded Person", language: null },
    ]);
  });

  it("two logins with the same key: each its own change, and each retry its own answer", async () => {
    const mine = await seedPerson(LOGIN, "language@example.com");
    const other = await seedPerson(OTHER, "language.other@example.com");
    const key = "same-key-for-everyone";

    const a = await changeLanguage({ login: LOGIN, key, payload: { language: "pt-BR" } });
    const b = await changeLanguage({ login: OTHER, key, payload: { language: "en" } });
    expect(a.json()).toMatchObject({ id: mine, language: "pt-BR" });
    expect(b.headers["idempotent-replay"]).toBeUndefined();
    expect(b.json()).toMatchObject({ id: other, language: "en" });
    expect(await peopleWith("clerk_user_id = $1", OTHER)).toMatchObject([{ language: "en" }]);

    // A retry repeats the login's own answer and does not run again.
    await pool.query(`UPDATE people SET language = 'fr'`);
    for (const [login, first] of [
      [LOGIN, a],
      [OTHER, b],
    ] as const) {
      const again = await changeLanguage({ login, key, payload: { language: "es" } });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.headers["idempotent-replay"]).toBe("true");
      expect(again.json()).toEqual(first.json());
      expect(await peopleWith("clerk_user_id = $1", login)).toMatchObject([{ language: "fr" }]);
    }
  });

  it("as a first call it makes the person, with the language", async () => {
    clerkUsers.set(LOGIN, clerkUser(LOGIN, "language.first@example.com"));
    const res = await changeLanguage({ login: LOGIN, payload: { language: "en" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(await peopleWith("clerk_user_id = $1", LOGIN)).toMatchObject([
      { id: res.json().id, email: "language.first@example.com", language: "en" },
    ]);
  });
});

// ----- Who may call -----

describe("GET and PATCH /api/v1/me — who may call", () => {
  async function hs256(payload: Record<string, unknown>): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iat: now, exp: now + 300, ...payload })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(randomBytes(32));
  }

  it("a partner key, an embed access token, a staff token and no credential: 401", async () => {
    const credentials: Array<[string, Record<string, string>]> = [
      ["partner key", { authorization: `Bearer ${issuePartnerKey().key}` }],
      [
        "embed access token",
        {
          authorization: `Bearer ${await hs256({ aud: "bevox-embed", sub: "00000000-0000-7000-8000-0000000000b1" })}`,
        },
      ],
      ["staff token", { authorization: `Bearer ${staffToken}` }],
      ["nothing", {}],
      ["not a token", { authorization: "Bearer not-a-token" }],
    ];
    for (const [name, headers] of credentials) {
      const res = await app.inject({ method: "GET", url: "/api/v1/me", headers });
      expect(res.statusCode, name).toBe(401);
      expect(res.json().error.code, name).toBe("UNAUTHENTICATED");
      const write = await changeLanguage({ headers, payload: { language: "en" } });
      expect(write.statusCode, name).toBe(401);
      expect(write.json().error.code, name).toBe("UNAUTHENTICATED");
    }
    expect(recorded).toEqual([]);
    const { rows } = await pool.query(`SELECT id FROM people`);
    expect(rows).toEqual([]);
  });

  it("the per-login rate limit: 429 for that login only", async () => {
    const login = "user_test_limited";
    const other = "user_test_not_limited";
    await pool.query(
      `INSERT INTO people (id, name, email, clerk_user_id)
       VALUES (gen_uuid_v7(), 'Limited', 'limited@example.com', $1),
              (gen_uuid_v7(), 'Not Limited', 'not.limited@example.com', $2)`,
      [login, other],
    );
    const { ME_RATE_LIMIT } = await import("@/modules/me/routes.js");
    for (let i = 0; i < ME_RATE_LIMIT.max; i++) {
      const res = await me(login);
      expect(res.statusCode, `request ${i + 1}`).toBe(200);
    }
    const limited = await me(login);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["x-ratelimit-scope"]).toBe("login");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // One counter for the login's reads and writes.
    const write = await changeLanguage({ login, payload: { language: "en" } });
    expect(write.statusCode).toBe(429);
    const fine = await me(other);
    expect(fine.statusCode, fine.body).toBe(200);
  });
});
