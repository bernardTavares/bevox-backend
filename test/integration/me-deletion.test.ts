/**
 * Integration test — the deletion of a person's account, its core
 * (`deleteAccount`, src/modules/team/account-deletion.ts), against a real
 * Postgres and Redis, with Clerk replaced by a local `node:http` server:
 *
 *  - what a deletion does, case by case: the only owner with and without
 *    other people, an owner next to another owner, the other roles, several
 *    organizations at once, a partner's organization, one suspended, one
 *    already disabled, one deleted, a pending invitation, a person in no
 *    organization; what is erased and what stays; the audit events, with
 *    their author and ids only; nothing of the person in an event or a log
 *    line;
 *  - what the other people of a disabled organization get, and staff
 *    bringing the organization back;
 *  - what is confirmed is not the plan: 409, and not one row changes;
 *  - a failure of the database in the middle: everything is undone;
 *  - asked again, and asked twice at once: the first deletion stands;
 *  - Clerk failing to revoke a cancelled invitation: the deletion stands;
 *  - at the same time as the team's own writes, many rounds each: two
 *    owners of one organization deleting together, a deletion against a
 *    hand-over, a role change, an invitation being accepted, the creation of
 *    the person's own organization, an invitation being sent to the same
 *    e-mail, and two people who own the same organizations (no deadlock);
 *  - the identity provider's event: before the person asked, after, twice,
 *    and a late event about the deleted login;
 *  - a deleted person does not come back: its login is refused on its own
 *    routes (401) and on an organization's (403), even with its membership
 *    enabled again; the same e-mail in a new account is a new person;
 *  - the operator's deletion, with and without a login.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The Bevox
 * login comes through its test seam (`x-test-clerk-user`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true). Every key and secret is obviously fake and
 * every value synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/me-deletion.test.ts
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { Webhook } from "svix";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Lifecycle from "@/modules/organizations/lifecycle.js";
import type * as AccountDeletion from "@/modules/team/account-deletion.js";
import type * as ClerkClientModule from "@/modules/team/clerk-client.js";
import type * as Invitations from "@/modules/team/invitations.js";
import {
  PLATFORM_PROFILE_IDS,
  PLATFORM_PROFILE_KEY_BY_ROLE,
} from "@/modules/team/platform-profiles.js";
import type { OrganizationRole } from "@/shared/organization-roles.js";

import { clearTeam } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake values.
const CLERK_KEY = "sk_test_fake_key_not_real";
const WEBHOOK_SECRET = `whsec_${Buffer.from("test-webhook-secret-not-a-real-one-00").toString("base64")}`;
const CLI = { kind: "cli" } as const;
const ADMIN = {
  kind: "staff",
  staffId: "00000000-0000-7000-8000-0000000000f1",
  role: "bevox_admin",
} as const;

const LOGIN = "user_test_leaving";
const NAME = "Leaving Testperson";
const EMAIL = "leaving.person@example.com";
const PHONE = "+5511900000001";
const FUNCTION = "Leaving Testfunction";
const OTHER_LOGIN = "user_test_staying";
const OTHER_EMAIL = "staying.person@example.com";
/** The reserved name a deleted person keeps. */
const DELETED_NAME = "account_deleted";

/** How many times each race is run. */
const ROUNDS = 6;

// ----- The fake Clerk -----

interface RecordedRequest {
  method: string;
  path: string;
}

let revokeMode: "ok" | "fail500" = "ok";
const recorded: RecordedRequest[] = [];
const clerkUsers = new Map<string, Record<string, unknown>>();
let invitationSeq = 0;
let clerkServer: Server;

function clerkUser(id: string, email: string, first = "Example"): Record<string, unknown> {
  return {
    object: "user",
    id,
    first_name: first,
    last_name: "Person",
    primary_email_address_id: `idn_${id}`,
    email_addresses: [
      {
        id: `idn_${id}`,
        object: "email_address",
        email_address: email,
        verification: { status: "verified", strategy: "ticket" },
      },
    ],
    public_metadata: {},
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handleClerk(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? "").split("?")[0]!;
  for await (const _chunk of req) {
    // The body is not needed.
  }
  recorded.push({ method: req.method ?? "", path });
  if (req.headers.authorization !== `Bearer ${CLERK_KEY}`) {
    send(res, 401, { errors: [{ code: "authentication_invalid" }] });
    return;
  }
  const user = /^\/v1\/users\/([^/]+)$/.exec(path);
  if (req.method === "GET" && user) {
    const found = clerkUsers.get(decodeURIComponent(user[1]!));
    if (found) send(res, 200, found);
    else send(res, 404, { errors: [{ code: "resource_not_found" }] });
    return;
  }
  if (req.method === "POST" && path === "/v1/invitations") {
    invitationSeq += 1;
    send(res, 200, { object: "invitation", id: `inv_test_${invitationSeq}`, status: "pending" });
    return;
  }
  const revoke = /^\/v1\/invitations\/([^/]+)\/revoke$/.exec(path);
  if (req.method === "POST" && revoke) {
    if (revokeMode === "fail500") send(res, 500, { errors: [{ code: "internal_clerk_error" }] });
    else send(res, 200, { object: "invitation", id: revoke[1], revoked: true, status: "revoked" });
    return;
  }
  send(res, 404, { errors: [{ code: "resource_not_found" }] });
}

const revokes = () => recorded.filter((r) => r.method === "POST" && r.path.endsWith("/revoke"));
const userGets = (login: string) =>
  recorded.filter((r) => r.method === "GET" && r.path === `/v1/users/${login}`);

// ----- The server -----

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let deletion: typeof AccountDeletion;
let lifecycle: typeof Lifecycle;
let invitations: typeof Invitations;
let clerkClient: typeof ClerkClientModule;
let flushRedis: () => Promise<unknown>;

/** Every log line a deletion called here wrote. */
const lines: unknown[][] = [];

function deps(): AccountDeletion.AccountDeletionDeps {
  return {
    clerk: clerkClient.clerkClientFromEnv(),
    log: {
      info: ((...args: unknown[]) => void lines.push(args)) as never,
      warn: ((...args: unknown[]) => void lines.push(args)) as never,
    },
  };
}

beforeAll(async () => {
  clerkServer = createServer((req, res) => {
    handleClerk(req, res).catch(() => send(res, 500, {}));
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
  process.env.CLERK_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.CLERK_SECRET_KEY = CLERK_KEY;
  process.env.CLERK_API_BASE_URL = `http://127.0.0.1:${(clerkServer.address() as AddressInfo).port}`;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  deletion = await import("@/modules/team/account-deletion.js");
  lifecycle = await import("@/modules/organizations/lifecycle.js");
  invitations = await import("@/modules/team/invitations.js");
  clerkClient = await import("@/modules/team/clerk-client.js");
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

beforeEach(() => {
  revokeMode = "ok";
  recorded.length = 0;
  clerkUsers.clear();
  lines.length = 0;
});

async function clearAll(): Promise<void> {
  await pool.query(`DROP TRIGGER IF EXISTS test_fail_erasure ON people`);
  await pool.query(`DROP FUNCTION IF EXISTS test_fail_erasure()`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM organization_settings`);
  await pool.query(`DELETE FROM organizations`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
}

afterEach(clearAll);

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

async function seedPartner(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO partners (id, public_id, name)
     VALUES (uuid_generate_v7(), 'ptn_' || substr(md5(random()::text), 1, 20), 'Example Partner')
     RETURNING id`,
  );
  return rows[0]!.id;
}

async function seedOrganization(
  name: string,
  over: { status?: string; partnerId?: string } = {},
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO organizations
       (id, name, business_name, niche, timezone, currency, locale, status, partner_id, external_id)
     VALUES (uuid_generate_v7(), $1, $1, 'clinic', 'America/Sao_Paulo', 'BRL', 'pt-BR',
             $2::organization_status, $3, $4)
     RETURNING id`,
    [
      name,
      over.status ?? "active",
      over.partnerId ?? null,
      over.partnerId ? `ext-${randomUUID()}` : null,
    ],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [
    rows[0]!.id,
  ]);
  return rows[0]!.id;
}

interface PersonSeed {
  login?: string | null;
  email?: string | null;
  name?: string;
  phone?: string | null;
  language?: string | null;
}

async function seedPerson(seed: PersonSeed = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO people (id, name, email, phone, clerk_user_id, language)
     VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5) RETURNING id`,
    [
      seed.name ?? "Example Person",
      seed.email ?? null,
      seed.phone ?? null,
      seed.login ?? null,
      seed.language ?? null,
    ],
  );
  return rows[0]!.id;
}

/** The person every case deletes: a login, a name, an e-mail, a phone and a language. */
function seedLeaving(): Promise<string> {
  return seedPerson({ login: LOGIN, email: EMAIL, name: NAME, phone: PHONE, language: "pt-BR" });
}

async function seedMembership(
  personId: string,
  organizationId: string,
  role: OrganizationRole,
  over: { status?: "invited" | "active" | "disabled"; businessFunction?: string | null } = {},
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO memberships
       (id, person_id, organization_id, profile_id, role, status, business_function)
     VALUES (uuid_generate_v7(), $1, $2, $3, $4::user_role, $5::user_status, $6)
     RETURNING id`,
    [
      personId,
      organizationId,
      PLATFORM_PROFILE_IDS[PLATFORM_PROFILE_KEY_BY_ROLE[role]],
      role,
      over.status ?? "active",
      over.businessFunction === undefined ? null : over.businessFunction,
    ],
  );
  return rows[0]!.id;
}

/** Another person, active in the organization with this role. */
async function seedOther(
  organizationId: string,
  role: OrganizationRole,
  seed: PersonSeed = {},
): Promise<{ personId: string; membershipId: string }> {
  const personId = await seedPerson({ name: "Staying Testperson", ...seed });
  return { personId, membershipId: await seedMembership(personId, organizationId, role) };
}

function self(
  personId: string,
  confirmed: readonly string[],
): Promise<AccountDeletion.AccountDeletionResult> {
  return deletion.deleteAccount(
    { origin: "self", personId, confirmedOrganizationIds: confirmed },
    deps(),
  );
}

interface Settled<T> {
  value?: T;
  error?: { code?: string; details?: Record<string, unknown>; message?: string };
}

/** Runs a deletion and says how it ended, without throwing. */
async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await promise };
  } catch (err) {
    return { error: err as Settled<T>["error"] };
  }
}

const planChanged = (s: Settled<unknown>) =>
  s.error?.code === "CONFLICT" && s.error.details?.["reason"] === "deletion_plan_changed";

interface PersonState {
  name: string;
  email: string | null;
  phone: string | null;
  language: string | null;
  clerk_user_id: string | null;
  deleted_at: Date | null;
  deletion_origin: string | null;
  provider_deleted_at: Date | null;
}

async function personOf(personId: string): Promise<PersonState> {
  const { rows } = await pool.query<PersonState>(
    `SELECT name, email, phone, language, clerk_user_id, deleted_at, deletion_origin,
            provider_deleted_at
       FROM people WHERE id = $1`,
    [personId],
  );
  return rows[0]!;
}

interface MembershipState {
  status: string;
  role: string;
  revision: number;
  business_function: string | null;
  status_changed_by_type: string | null;
  status_changed_by_id: string | null;
}

async function membershipOf(membershipId: string): Promise<MembershipState | null> {
  const { rows } = await pool.query<MembershipState>(
    `SELECT status, role, revision, business_function, status_changed_by_type,
            status_changed_by_id
       FROM memberships WHERE id = $1`,
    [membershipId],
  );
  return rows[0] ?? null;
}

interface OrganizationState {
  status: string;
  status_changed_by: string | null;
  status_reason: string | null;
}

async function organizationOf(organizationId: string): Promise<OrganizationState> {
  const { rows } = await pool.query<OrganizationState>(
    `SELECT status, status_changed_by, status_reason FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return rows[0]!;
}

async function activeOwners(organizationId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM memberships
      WHERE organization_id = $1 AND status = 'active' AND role = 'owner'`,
    [organizationId],
  );
  return rows[0]!.n;
}

interface AuditRow {
  organization_id: string;
  entity_type: string;
  entity_id: string | null;
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

async function auditOf(organizationId?: string): Promise<AuditRow[]> {
  const { rows } = await pool.query<AuditRow>(
    `SELECT organization_id, entity_type, entity_id, action, actor_type, actor_id, reason_text,
            before_json, after_json
       FROM audit_events
      WHERE ($1::uuid IS NULL OR organization_id = $1)
      ORDER BY created_at, id`,
    [organizationId ?? null],
  );
  return rows;
}

/** Everything a deletion could write, as it is now: to compare before and after. */
async function everything(): Promise<Record<string, unknown[]>> {
  const table = async (statement: string) => (await pool.query(statement)).rows;
  return {
    people: await table(`SELECT * FROM people ORDER BY id`),
    memberships: await table(`SELECT * FROM memberships ORDER BY id`),
    organizations: await table(`SELECT * FROM organizations ORDER BY id`),
    invitations: await table(`SELECT * FROM membership_invitations ORDER BY id`),
    audit: await table(`SELECT * FROM audit_events ORDER BY id`),
  };
}

/** Nothing of the person in any audit event or in a log line written here. */
async function expectNothingOfThePerson(): Promise<void> {
  const text = JSON.stringify([await auditOf(), lines]);
  for (const secret of [NAME, EMAIL, PHONE, FUNCTION, "Testperson", "@example.com"]) {
    expect(text, secret).not.toContain(secret);
  }
}

function asLogin(login: string, url: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers: { "x-test-clerk-user": login } });
}

function signedWebhook(
  svixId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
  const payload = JSON.stringify({ type, data });
  const timestamp = new Date();
  return app.inject({
    method: "POST",
    url: "/api/v1/webhooks/clerk",
    headers: {
      "content-type": "application/json",
      "svix-id": svixId,
      "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "svix-signature": new Webhook(WEBHOOK_SECRET).sign(svixId, timestamp, payload),
    },
    payload,
  });
}

// ---------------------------------------------------------------------------
// What a deletion does
// ---------------------------------------------------------------------------

describe("what a deletion does", () => {
  it("the only owner, with other people: the organization is disabled, the person erased, the others untouched", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner", { businessFunction: FUNCTION });
    const admin = await seedOther(org, "admin", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    const reception = await seedOther(org, "operator");
    const adminBefore = await membershipOf(admin.membershipId);
    const othersBefore = [await personOf(admin.personId), await personOf(reception.personId)];

    const result = await self(person, [org]);

    expect(result).toEqual({
      outcome: "deleted",
      personId: person,
      state: "pending",
      origin: "self",
      membershipsEnded: 1,
      organizationsDisabled: [org],
      invitationsCancelled: 0,
      invitationsKept: 0,
      providerConfirmed: false,
    });

    // The person: nothing that identifies it is left; the login's id stays.
    const erased = await personOf(person);
    expect(erased).toMatchObject({
      name: DELETED_NAME,
      email: null,
      phone: null,
      language: null,
      clerk_user_id: LOGIN,
      deletion_origin: "self",
      provider_deleted_at: null,
    });
    expect(erased.deleted_at).toBeInstanceOf(Date);

    // Its membership: disabled by itself, its function erased, its revision up.
    expect(await membershipOf(membership)).toEqual({
      status: "disabled",
      role: "owner",
      revision: 2,
      business_function: null,
      status_changed_by_type: "user",
      status_changed_by_id: membership,
    });

    // The organization: disabled, by the person, with the fixed reason.
    expect(await organizationOf(org)).toEqual({
      status: "disabled",
      status_changed_by: "user",
      status_reason: "owner_account_deleted",
    });

    // The other people are exactly as they were.
    expect(await membershipOf(admin.membershipId)).toEqual(adminBefore);
    expect((await membershipOf(reception.membershipId))?.status).toBe("active");
    expect([await personOf(admin.personId), await personOf(reception.personId)]).toEqual(
      othersBefore,
    );

    // The two events, by the person's own membership, with ids and codes only.
    expect(await auditOf(org)).toEqual([
      {
        organization_id: org,
        entity_type: "membership",
        entity_id: membership,
        action: "team.member_account_deleted",
        actor_type: "user",
        actor_id: membership,
        reason_text: null,
        before_json: { status: "active" },
        after_json: { status: "disabled", origin: "self" },
      },
      {
        organization_id: org,
        entity_type: "organization",
        entity_id: org,
        action: "organization.disabled",
        actor_type: "user",
        actor_id: membership,
        reason_text: "owner_account_deleted",
        before_json: { status: "active" },
        after_json: { status: "disabled", membership_id: membership },
      },
    ]);
    // One log line, with ids and counts.
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toMatchObject({ person_id: person, outcome: "deleted", state: "pending" });
    await expectNothingOfThePerson();
  });

  it("the other people of the disabled organization are shut out, and staff brings it back", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");
    const admin = await seedOther(org, "admin", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    const url = `/api/v1/organizations/${org}`;
    expect((await asLogin(OTHER_LOGIN, url)).statusCode).toBe(200);

    await self(person, [org]);

    const shut = await asLogin(OTHER_LOGIN, url);
    expect(shut.statusCode, shut.body).toBe(403);
    expect((shut.json() as { error: { code: string } }).error.code).toBe("ORGANIZATION_DISABLED");
    // Their memberships are still theirs.
    expect((await membershipOf(admin.membershipId))?.status).toBe("active");

    // A partner's key and the person itself cannot reopen it; an admin can.
    await expect(
      lifecycle.changeOrganizationStatus(org, "active", "Asked by the team", {
        kind: "user",
        userId: admin.membershipId,
      }),
    ).rejects.toMatchObject({ code: "ORGANIZATION_STATUS_FORBIDDEN" });
    const reopened = await lifecycle.changeOrganizationStatus(
      org,
      "active",
      "Asked by the team",
      ADMIN,
    );
    expect(reopened).toMatchObject({ status: "active", status_changed_by: "staff" });
    expect((await asLogin(OTHER_LOGIN, url)).statusCode).toBe(200);
    // The deleted person did not come back with it.
    expect((await asLogin(LOGIN, url)).statusCode).toBe(403);
  });

  it("the only owner, alone: the organization is disabled", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");

    expect(await self(person, [org])).toMatchObject({ organizationsDisabled: [org] });
    expect((await organizationOf(org)).status).toBe("disabled");
  });

  it("an owner next to another active owner: the organization is not touched", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner");
    const other = await seedOther(org, "owner");
    const before = await organizationOf(org);

    const result = await self(person, []);

    expect(result).toMatchObject({ membershipsEnded: 1, organizationsDisabled: [] });
    expect(await organizationOf(org)).toEqual(before);
    expect((await membershipOf(membership))?.status).toBe("disabled");
    expect((await membershipOf(other.membershipId))?.status).toBe("active");
    expect((await auditOf(org)).map((e) => e.action)).toEqual(["team.member_account_deleted"]);
  });

  it.each(["admin", "operator", "professional_viewer"] as const)(
    "a member with the role %s: the membership ends, the organization stays, even with no owner in it",
    async (role) => {
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();
      const membership = await seedMembership(person, org, role);

      const result = await self(person, []);

      expect(result).toMatchObject({ membershipsEnded: 1, organizationsDisabled: [] });
      expect((await organizationOf(org)).status).toBe("active");
      expect(await membershipOf(membership)).toMatchObject({ status: "disabled", role });
    },
  );

  it("several organizations at once: each gets its own effect, and the invitation is cancelled", async () => {
    const sole = await seedOrganization("Example Sole");
    const shared = await seedOrganization("Example Shared");
    const member = await seedOrganization("Example Member");
    const suspended = await seedOrganization("Example Suspended", { status: "suspended" });
    const closed = await seedOrganization("Example Closed", { status: "disabled" });
    const gone = await seedOrganization("Example Gone", { status: "deleted" });
    const inviting = await seedOrganization("Example Inviting");
    const person = await seedLeaving();
    const m = {
      sole: await seedMembership(person, sole, "owner"),
      shared: await seedMembership(person, shared, "owner"),
      member: await seedMembership(person, member, "admin"),
      suspended: await seedMembership(person, suspended, "owner"),
      closed: await seedMembership(person, closed, "owner"),
      gone: await seedMembership(person, gone, "owner"),
    };
    await seedOther(shared, "owner");
    await seedOther(sole, "operator");
    const invited = await invitations.invite(inviting, CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "owner",
    });
    expect(invited.personId).toBe(person);
    const closedBefore = await organizationOf(closed);
    const goneBefore = await organizationOf(gone);

    // The plan the person is shown, read without a lock.
    const plan = await deletion.readAccountDeletionPlan(person);
    expect(plan.disabledOrganizationIds).toEqual([sole, suspended].sort());
    expect(
      Object.fromEntries(plan.memberships.map((item) => [item.organization.name, item.effect])),
    ).toEqual({
      "Example Sole": "organization_disabled",
      "Example Shared": "membership_ends",
      "Example Member": "membership_ends",
      "Example Suspended": "organization_disabled",
      "Example Closed": "membership_ends",
      "Example Gone": "membership_ends",
    });
    expect(
      plan.memberships.find((item) => item.organization.id === sole)?.other_active_members,
    ).toBe(1);
    expect(deletion.pendingInvitationCount(plan)).toBe(1);

    const result = await self(person, [suspended, sole]);

    expect(result).toMatchObject({
      outcome: "deleted",
      membershipsEnded: 6,
      organizationsDisabled: [sole, suspended].sort(),
      invitationsCancelled: 1,
      invitationsKept: 0,
    });
    expect((await organizationOf(sole)).status).toBe("disabled");
    expect((await organizationOf(suspended)).status).toBe("disabled");
    expect((await organizationOf(shared)).status).toBe("active");
    expect((await organizationOf(member)).status).toBe("active");
    expect((await organizationOf(inviting)).status).toBe("active");
    // Already disabled, or deleted: not written at all.
    expect(await organizationOf(closed)).toEqual(closedBefore);
    expect(await organizationOf(gone)).toEqual(goneBefore);
    for (const membershipId of Object.values(m)) {
      expect((await membershipOf(membershipId))?.status).toBe("disabled");
    }

    // The invitation: the membership is gone, its row revoked, Clerk told.
    expect(await membershipOf(invited.membershipId)).toBeNull();
    const { rows: invitationRows } = await pool.query(
      `SELECT status FROM membership_invitations WHERE membership_id = $1`,
      [invited.membershipId],
    );
    expect(invitationRows).toEqual([{ status: "revoked" }]);
    expect(revokes()).toHaveLength(1);
    const cancelled = (await auditOf(inviting)).filter(
      (e) => e.action === "team.invitation_cancelled",
    );
    expect(cancelled).toEqual([
      expect.objectContaining({
        entity_id: invited.membershipId,
        actor_type: "user",
        actor_id: invited.membershipId,
        reason_text: "account_deleted",
        before_json: { person_id: person, status: "invited" },
      }),
    ]);
    // An organization disabled from suspended says so.
    expect(
      (await auditOf(suspended)).find((e) => e.action === "organization.disabled"),
    ).toMatchObject({ before_json: { status: "suspended" }, actor_id: m.suspended });
    // No organization disabled without its event, and no event without it.
    const disabledEvents = (await auditOf()).filter((e) => e.action === "organization.disabled");
    expect(disabledEvents.map((e) => e.organization_id).sort()).toEqual([sole, suspended].sort());
    await expectNothingOfThePerson();
  });

  it("a partner's organization is never disabled: its only owner leaves, and it goes on", async () => {
    const partner = await seedPartner();
    const org = await seedOrganization("Example Partner Clinic", { partnerId: partner });
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner");
    const other = await seedOther(org, "operator", { login: OTHER_LOGIN });
    const before = await organizationOf(org);

    // Confirming it would be confirming something that does not happen.
    expect(planChanged(await settle(self(person, [org])))).toBe(true);

    const result = await self(person, []);

    expect(result).toMatchObject({ membershipsEnded: 1, organizationsDisabled: [] });
    expect(await organizationOf(org)).toEqual(before);
    expect((await membershipOf(membership))?.status).toBe("disabled");
    expect((await membershipOf(other.membershipId))?.status).toBe("active");
    expect(await activeOwners(org)).toBe(0);
    expect((await auditOf(org)).map((e) => e.action)).toEqual(["team.member_account_deleted"]);
    // The people of the partner's organization still get in.
    expect((await asLogin(OTHER_LOGIN, `/api/v1/organizations/${org}/team/me`)).statusCode).toBe(
      200,
    );
  });

  it("a person in no organization: only the person is erased", async () => {
    const person = await seedLeaving();

    const result = await self(person, []);

    expect(result).toMatchObject({
      outcome: "deleted",
      membershipsEnded: 0,
      organizationsDisabled: [],
      invitationsCancelled: 0,
    });
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, email: null });
    expect(await auditOf()).toEqual([]);
  });

  it("a membership already disabled stays disabled, with what the person did there erased and no event", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner", {
      status: "disabled",
      businessFunction: FUNCTION,
    });
    await seedOther(org, "owner");

    const result = await self(person, []);

    expect(result).toMatchObject({ membershipsEnded: 0, organizationsDisabled: [] });
    expect(await membershipOf(membership)).toMatchObject({
      status: "disabled",
      business_function: null,
      revision: 2,
      // Nobody changed its status now.
      status_changed_by_type: null,
    });
    expect((await organizationOf(org)).status).toBe("active");
    expect(await auditOf(org)).toEqual([]);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM memberships WHERE business_function IS NOT NULL`,
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("an invitation whose membership a partner's person points at is left as it is, and counted", async () => {
    const partner = await seedPartner();
    const org = await seedOrganization("Example Partner Clinic", { partnerId: partner });
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "admin", { status: "invited" });
    await pool.query(
      `INSERT INTO partner_people
         (id, partner_id, organization_id, external_id, name, role, membership_id)
       VALUES (uuid_generate_v7(), $1, $2, 'ext-kept', 'Partner Row', 'admin'::user_role, $3)`,
      [partner, org, membership],
    );

    const result = await self(person, []);

    expect(result).toMatchObject({ invitationsCancelled: 0, invitationsKept: 1 });
    expect((await membershipOf(membership))?.status).toBe("invited");
    expect(lines[0]![0]).toMatchObject({ invitations_kept: 1 });
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, email: null });
  });

  it("Clerk failing to revoke a cancelled invitation: the deletion stands, and the row says why", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const invited = await invitations.invite(org, CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });
    revokeMode = "fail500";

    const result = await self(person, []);

    expect(result).toMatchObject({ outcome: "deleted", invitationsCancelled: 1 });
    expect(await membershipOf(invited.membershipId)).toBeNull();
    const { rows } = await pool.query(
      `SELECT status, error_code FROM membership_invitations WHERE membership_id = $1`,
      [invited.membershipId],
    );
    expect(rows).toEqual([{ status: "revoked", error_code: "http_5xx" }]);
    await expectNothingOfThePerson();
  });
});

// ---------------------------------------------------------------------------
// Refusals and failures: nothing half written
// ---------------------------------------------------------------------------

describe("nothing is half written", () => {
  /** A person that owns one organization alone and another with somebody else. */
  async function seedTwo(): Promise<{ person: string; sole: string; shared: string }> {
    const sole = await seedOrganization("Example Sole");
    const shared = await seedOrganization("Example Shared");
    const person = await seedLeaving();
    await seedMembership(person, sole, "owner", { businessFunction: FUNCTION });
    await seedMembership(person, shared, "owner");
    await seedOther(shared, "owner");
    await invitations.invite(await seedOrganization("Example Inviting"), CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });
    return { person, sole, shared };
  }

  it("what is confirmed is not the plan: 409, and not one row changes", async () => {
    const { person, sole, shared } = await seedTwo();
    const stranger = await seedOrganization("Example Stranger");
    const before = await everything();
    recorded.length = 0;

    for (const confirmed of [
      [], // one missing
      [sole, shared], // one too many: an organization the person only leaves
      [shared], // the wrong one
      [sole, stranger], // one the person is not even in
      [randomUUID()],
    ]) {
      const refused = await settle(self(person, confirmed));
      expect(refused.error, JSON.stringify(confirmed)).toMatchObject({
        code: "CONFLICT",
        httpStatus: 409,
        details: { reason: "deletion_plan_changed" },
      });
    }

    expect(await everything()).toEqual(before);
    // Nothing was asked of Clerk, and nothing logged as a deletion.
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    // And the right list is accepted afterwards.
    expect(await self(person, [sole])).toMatchObject({ outcome: "deleted" });
  });

  it("a failure of the database at the last write: everything before it is undone", async () => {
    const { person, sole } = await seedTwo();
    const before = await everything();
    // The erasure of the person is the last write of the transaction.
    await pool.query(
      `CREATE FUNCTION test_fail_erasure() RETURNS trigger AS $$
       BEGIN
         IF NEW.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'test: the erasure fails'; END IF;
         RETURN NEW;
       END $$ LANGUAGE plpgsql`,
    );
    await pool.query(
      `CREATE TRIGGER test_fail_erasure BEFORE UPDATE ON people
       FOR EACH ROW EXECUTE FUNCTION test_fail_erasure()`,
    );
    recorded.length = 0;

    const failed = await settle(self(person, [sole]));

    expect(failed.error).toBeDefined();
    expect(failed.error?.code).not.toBe("CONFLICT");
    // The invitation is still there, the memberships active, the organization open.
    expect(await everything()).toEqual(before);
    expect((await organizationOf(sole)).status).toBe("active");
    // Nothing is revoked at Clerk for a deletion that did not happen.
    expect(revokes()).toEqual([]);
    // No log line says an account was deleted.
    expect(lines).toEqual([]);

    await pool.query(`DROP TRIGGER test_fail_erasure ON people`);
    expect(await self(person, [sole])).toMatchObject({
      outcome: "deleted",
      organizationsDisabled: [sole],
    });
  });

  it("asked again: the first deletion stands, and nothing is written", async () => {
    const { person, sole } = await seedTwo();
    expect(await self(person, [sole])).toMatchObject({ outcome: "deleted", state: "pending" });
    const after = await everything();
    recorded.length = 0;

    // With the same list, with none, and with one that was never right.
    for (const confirmed of [[sole], [], [randomUUID()]]) {
      expect(await self(person, confirmed)).toEqual({
        outcome: "already_deleted",
        personId: person,
        state: "pending",
        origin: "self",
        membershipsEnded: 0,
        organizationsDisabled: [],
        invitationsCancelled: 0,
        invitationsKept: 0,
        providerConfirmed: false,
      });
    }
    // The operator's command line finds it deleted too.
    expect(
      await deletion.deleteAccount({ origin: "operator", personId: person }, deps()),
    ).toMatchObject({ outcome: "already_deleted", state: "pending" });

    expect(await everything()).toEqual(after);
    expect(recorded).toEqual([]);
  });

  it("asked twice at once: one deletes, the other finds it deleted", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { person, sole } = await seedTwo();

      const both = await Promise.all([self(person, [sole]), self(person, [sole])]);

      expect(both.map((r) => r.outcome).sort(), `round ${round}`).toEqual([
        "already_deleted",
        "deleted",
      ]);
      // Each event once.
      const actions = (await auditOf()).map((e) => e.action).sort();
      expect(actions.filter((a) => a === "organization.disabled")).toHaveLength(1);
      expect(actions.filter((a) => a === "team.member_account_deleted")).toHaveLength(2);
      expect(actions.filter((a) => a === "team.invitation_cancelled")).toHaveLength(1);
      expect((await personOf(person)).deletion_origin).toBe("self");
      await clearAll();
    }
  });

  it("an id that is not a person's, or not an id at all: no person, nothing written", async () => {
    const before = await everything();
    for (const personId of [randomUUID(), "not-a-uuid"]) {
      expect(await self(personId, [])).toMatchObject({ outcome: "no_person", personId: null });
    }
    expect(await everything()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// At the same time as the team's own writes
// ---------------------------------------------------------------------------

describe("at the same time", () => {
  const idem = () => ({ "idempotency-key": `test-${randomUUID()}` });

  /** An active organization of the platform never ends without an active owner here. */
  async function expectOwned(organizationId: string, context: string): Promise<void> {
    const state = await organizationOf(organizationId);
    if (state.status === "active") {
      expect(await activeOwners(organizationId), context).toBeGreaterThan(0);
    }
  }

  /** A deleted person holds no membership that is active or still an invitation. */
  async function expectGoneForGood(personId: string, context: string): Promise<void> {
    const { rows } = await pool.query(
      `SELECT status FROM memberships WHERE person_id = $1 AND status <> 'disabled'`,
      [personId],
    );
    expect(rows, context).toEqual([]);
  }

  it("two owners of one organization delete together, each having seen the other: one leaves, the other is told", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const org = await seedOrganization("Example Clinic");
      const first = await seedPerson({ login: LOGIN, email: EMAIL, name: NAME });
      const second = await seedPerson({ login: OTHER_LOGIN, email: OTHER_EMAIL, name: NAME });
      await seedMembership(first, org, "owner");
      await seedMembership(second, org, "owner");

      // Neither confirms the organization: each saw another owner in it.
      const [a, b] = await Promise.all([settle(self(first, [])), settle(self(second, []))]);

      const context = `round ${round}: ${JSON.stringify([a.error?.code, b.error?.code])}`;
      // Exactly one left; the other became the only owner without being told.
      expect(
        [a, b].filter((s) => s.value?.outcome === "deleted"),
        context,
      ).toHaveLength(1);
      expect([a, b].filter(planChanged), context).toHaveLength(1);
      // Nothing was disabled that nobody confirmed.
      expect((await organizationOf(org)).status, context).toBe("active");
      expect(await activeOwners(org), context).toBe(1);
      expect(
        (await auditOf()).filter((e) => e.action === "organization.disabled"),
        context,
      ).toEqual([]);
      // The one that stayed is whole: not erased, its membership active.
      const stayed = a.value ? second : first;
      expect(await personOf(stayed), context).toMatchObject({ name: NAME, deleted_at: null });

      // Told, it confirms and leaves: now the organization is disabled.
      expect(await self(stayed, [org])).toMatchObject({ organizationsDisabled: [org] });
      expect((await organizationOf(org)).status).toBe("disabled");
      await clearAll();
    }
  });

  it("two people who own the same organizations delete together: no deadlock, and the same rule", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const orgs = [
        await seedOrganization("Example One"),
        await seedOrganization("Example Two"),
        await seedOrganization("Example Three"),
      ];
      const first = await seedPerson({ login: LOGIN, email: EMAIL });
      const second = await seedPerson({ login: OTHER_LOGIN, email: OTHER_EMAIL });
      // The memberships are made in opposite orders, so their ids are too.
      for (const org of orgs) await seedMembership(first, org, "owner");
      for (const org of [...orgs].reverse()) await seedMembership(second, org, "owner");

      const [a, b] = await Promise.all([settle(self(first, [])), settle(self(second, []))]);

      const context = `round ${round}: ${JSON.stringify([a.error, b.error])}`;
      expect(
        [a, b].filter((s) => s.value?.outcome === "deleted"),
        context,
      ).toHaveLength(1);
      expect([a, b].filter(planChanged), context).toHaveLength(1);
      for (const org of orgs) {
        expect((await organizationOf(org)).status, context).toBe("active");
        expect(await activeOwners(org), context).toBe(1);
      }
      await clearAll();
    }
  });

  it("a deletion against a hand-over: the organization is disabled only when that is what was confirmed", async () => {
    for (let round = 0; round < ROUNDS * 2; round++) {
      // Half the rounds confirm the organization (the screen before the
      // hand-over), half confirm nothing (the screen after it).
      const confirms = round % 2 === 0;
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();
      const own = await seedMembership(person, org, "owner");
      const heir = await seedOther(org, "admin");

      const [deleted, handed] = await Promise.all([
        settle(self(person, confirms ? [org] : [])),
        app.inject({
          method: "PATCH",
          url: `/api/v1/organizations/${org}/team/members/${heir.membershipId}`,
          headers: { "x-test-clerk-user": LOGIN, ...idem() },
          payload: { base_revision: 1, profile: "owner" },
        }),
      ]);

      const context = `round ${round} (confirms ${confirms}): deletion ${JSON.stringify(
        deleted.error ?? deleted.value?.outcome,
      )}, hand-over ${handed.statusCode}`;
      const organization = await organizationOf(org);
      const heirIsOwner = (await membershipOf(heir.membershipId))?.role === "owner";
      // The hand-over is let in (200), or comes after the deletion and is
      // refused at the door (403); never a server error.
      expect([200, 403], context).toContain(handed.statusCode);
      expect(heirIsOwner, context).toBe(handed.statusCode === 200);

      if (deleted.value) {
        expect(deleted.value.outcome, context).toBe("deleted");
        expect((await membershipOf(own))?.status, context).toBe("disabled");
        if (confirms) {
          // The deletion read the person as the only owner: disabled, as confirmed.
          expect(organization.status, context).toBe("disabled");
          expect(deleted.value.organizationsDisabled, context).toEqual([org]);
        } else {
          // The deletion read the heir as an owner: the organization goes on with it.
          expect(organization.status, context).toBe("active");
          expect(heirIsOwner, context).toBe(true);
          expect(await activeOwners(org), context).toBe(1);
        }
      } else {
        // The plan was not what was confirmed: nothing of the deletion was written.
        expect(planChanged(deleted), context).toBe(true);
        expect(organization.status, context).toBe("active");
        expect((await membershipOf(own))?.status, context).toBe("active");
        expect(await personOf(person), context).toMatchObject({ name: NAME, deleted_at: null });
      }
      // Whatever the order: never an active organization with nobody owning it.
      await expectOwned(org, context);
      await clearAll();
    }
  });

  it("a deletion against a role change that takes the other owner away: one of the two is refused", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();
      const own = await seedMembership(person, org, "owner");
      const other = await seedOther(org, "owner");
      // A third owner asks for the change, so its own guard never depends on
      // the person that is leaving.
      const third = await seedOther(org, "owner", { login: OTHER_LOGIN });

      const [deleted, demoted, alsoDemoted] = await Promise.all([
        settle(self(person, [])),
        app.inject({
          method: "PATCH",
          url: `/api/v1/organizations/${org}/team/members/${other.membershipId}`,
          headers: { "x-test-clerk-user": OTHER_LOGIN, ...idem() },
          payload: { base_revision: 1, profile: "admin" },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/organizations/${org}/team/members/${third.membershipId}/disable`,
          headers: { "x-test-clerk-user": LOGIN, ...idem() },
          payload: { base_revision: 1 },
        }),
      ]);

      const context = `round ${round}: deletion ${JSON.stringify(
        deleted.error?.details ?? deleted.value?.outcome,
      )}, change ${demoted.statusCode}, disable ${alsoDemoted.statusCode}`;
      expect((await organizationOf(org)).status, context).toBe("active");
      // The three together would leave nobody: at least one was refused.
      expect(await activeOwners(org), context).toBeGreaterThan(0);
      if (deleted.value) {
        expect((await membershipOf(own))?.status, context).toBe("disabled");
      } else {
        // The person became the only owner while it waited: told, not deleted.
        expect(planChanged(deleted), context).toBe(true);
        expect((await membershipOf(own))?.status, context).toBe("active");
        expect(await activeOwners(org), context).toBe(1);
      }
      for (const res of [demoted, alsoDemoted]) {
        expect(res.statusCode, context).toBeLessThan(500);
      }
      await clearAll();
    }
  });

  it("a deletion against its own invitation being accepted: accepted and seen, or cancelled; never both", async () => {
    for (let round = 0; round < ROUNDS * 2; round++) {
      // An organization made with its owner invited: nobody owns it yet.
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();
      const invited = await invitations.invite(org, CLI, {
        name: "Typed By The Inviter",
        email: EMAIL,
        profileKeyOrId: "owner",
      });

      const [deleted, cameIn] = await Promise.all([
        settle(self(person, [])),
        asLogin(LOGIN, `/api/v1/organizations/${org}`),
      ]);

      const context = `round ${round}: deletion ${JSON.stringify(
        deleted.error?.details ?? deleted.value?.outcome,
      )}, coming in ${cameIn.statusCode}`;
      const membership = await membershipOf(invited.membershipId);
      if (deleted.value) {
        // The invitation was cancelled: accepting it did nothing, at any time.
        expect(membership, context).toBeNull();
        expect(cameIn.statusCode, context).toBe(403);
        expect(await personOf(person), context).toMatchObject({ name: DELETED_NAME });
        expect(
          (await auditOf(org)).filter((e) => e.action === "team.invitation_accepted"),
          context,
        ).toEqual([]);
        await expectGoneForGood(person, context);
      } else {
        // The person came in first and is now the only owner, which it did
        // not confirm: it is told, and nothing of the deletion is written.
        expect(planChanged(deleted), context).toBe(true);
        expect(cameIn.statusCode, context).toBe(200);
        expect(membership, context).toMatchObject({ status: "active", role: "owner" });
        expect(await personOf(person), context).toMatchObject({ name: NAME, deleted_at: null });
        expect((await organizationOf(org)).status, context).toBe("active");
      }
      await clearAll();
    }
  });

  it("a deletion against the creation of the person's own organization: created and seen, or refused; never an organization of a deleted person", async () => {
    for (let round = 0; round < ROUNDS * 2; round++) {
      const person = await seedLeaving();

      const [deleted, created] = await Promise.all([
        settle(self(person, [])),
        app.inject({
          method: "POST",
          url: "/api/v1/me/organizations",
          headers: { "x-test-clerk-user": LOGIN, ...idem() },
          payload: {
            name: "Example Own",
            timezone: "America/Sao_Paulo",
            currency: "BRL",
            locale: "pt-BR",
          },
        }),
      ]);

      const context = `round ${round}: deletion ${JSON.stringify(
        deleted.error?.details ?? deleted.value?.outcome,
      )}, creation ${created.statusCode}`;
      const { rows: organizations } = await pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM organizations`,
      );
      if (deleted.value) {
        // Deleted first: the creation is refused as a login signed out.
        expect(created.statusCode, context).toBe(401);
        expect(organizations, context).toEqual([]);
        await expectGoneForGood(person, context);
      } else {
        // Created first: the person now owns an organization it did not
        // confirm, so it is told, and the organization is whole.
        expect(planChanged(deleted), context).toBe(true);
        expect(created.statusCode, context).toBe(201);
        expect(organizations, context).toHaveLength(1);
        expect(organizations[0]!.status, context).toBe("active");
        expect(await activeOwners(organizations[0]!.id), context).toBe(1);
        expect(await personOf(person), context).toMatchObject({ name: NAME, deleted_at: null });
      }
      await clearAll();
    }
  });

  it("a deletion against an invitation being sent to the same e-mail: the deleted person is never invited", async () => {
    for (let round = 0; round < ROUNDS * 2; round++) {
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();

      const [deleted, invited] = await Promise.all([
        settle(deletion.deleteAccount({ origin: "operator", personId: person }, deps())),
        settle(
          invitations.invite(org, CLI, {
            name: "Typed By The Inviter",
            email: EMAIL,
            profileKeyOrId: "admin",
          }),
        ),
      ]);

      const context = `round ${round}: invited ${JSON.stringify(invited.error ?? invited.value?.personId)}`;
      expect(deleted.value?.outcome, context).toBe("deleted");
      expect(invited.error, context).toBeUndefined();
      // Either the invitation came first, and the deletion cancelled it; or
      // it came after, and it is a new person's.
      await expectGoneForGood(person, context);
      const { rows: holders } = await pool.query<{ id: string; deleted_at: Date | null }>(
        `SELECT id, deleted_at FROM people WHERE lower(email) = lower($1)`,
        [EMAIL],
      );
      const { rows: left } = await pool.query<{ person_id: string; status: string }>(
        `SELECT person_id, status FROM memberships WHERE organization_id = $1`,
        [org],
      );
      if (invited.value!.personId === person) {
        expect(left, context).toEqual([]);
        expect(holders, context).toEqual([]);
      } else {
        expect(holders, context).toEqual([{ id: invited.value!.personId, deleted_at: null }]);
        expect(left, context).toEqual([{ person_id: invited.value!.personId, status: "invited" }]);
      }
      expect(await personOf(person), context).toMatchObject({ name: DELETED_NAME, email: null });
      await clearAll();
    }
  });
});

// ---------------------------------------------------------------------------
// The identity provider's event
// ---------------------------------------------------------------------------

describe("the identity provider's event", () => {
  it("before the person asked here: the same deletion, by the system, confirmed at once", async () => {
    const sole = await seedOrganization("Example Sole");
    const shared = await seedOrganization("Example Shared");
    const partner = await seedPartner();
    const partnered = await seedOrganization("Example Partner Clinic", { partnerId: partner });
    const person = await seedLeaving();
    const own = await seedMembership(person, sole, "owner", { businessFunction: FUNCTION });
    const inShared = await seedMembership(person, shared, "admin");
    const inPartnered = await seedMembership(person, partnered, "owner");
    const invited = await invitations.invite(await seedOrganization("Example Inviting"), CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });

    const res = await signedWebhook("msg_test_before", "user.deleted", { id: LOGIN });

    expect(res.statusCode, res.body).toBe(200);
    const erased = await personOf(person);
    expect(erased).toMatchObject({
      name: DELETED_NAME,
      email: null,
      phone: null,
      language: null,
      clerk_user_id: LOGIN,
      deletion_origin: "provider",
    });
    // The login is already gone at the provider: nothing is left pending.
    expect(erased.provider_deleted_at).toBeInstanceOf(Date);
    expect(await organizationOf(sole)).toEqual({
      status: "disabled",
      status_changed_by: "system",
      status_reason: "owner_account_deleted",
    });
    expect((await organizationOf(shared)).status).toBe("active");
    // Never a partner's organization, whoever deletes.
    expect((await organizationOf(partnered)).status).toBe("active");
    for (const membershipId of [own, inShared, inPartnered]) {
      expect(await membershipOf(membershipId)).toMatchObject({
        status: "disabled",
        business_function: null,
        status_changed_by_type: "system",
        status_changed_by_id: null,
      });
    }
    expect(await membershipOf(invited.membershipId)).toBeNull();
    expect(revokes()).toHaveLength(1);
    // Every event is the system's.
    const events = (await auditOf()).filter((e) => e.action !== "team.member_invited");
    expect(events.map((e) => e.action).sort()).toEqual([
      "organization.disabled",
      "team.invitation_cancelled",
      "team.member_account_deleted",
      "team.member_account_deleted",
      "team.member_account_deleted",
    ]);
    for (const event of events) {
      expect(event).toMatchObject({ actor_type: "system", actor_id: null });
    }
    expect(events.find((e) => e.action === "organization.disabled")).toMatchObject({
      reason_text: "owner_account_deleted",
      after_json: { status: "disabled", membership_id: own },
    });
    expect(
      events.find(
        (e) => e.action === "team.member_account_deleted" && e.organization_id === shared,
      ),
    ).toMatchObject({ after_json: { status: "disabled", origin: "provider" } });
    await expectNothingOfThePerson();
  });

  it("after the person asked here: the confirmation is recorded, and nothing else changes", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");
    await self(person, [org]);
    const before = await everything();

    const res = await signedWebhook("msg_test_after", "user.deleted", { id: LOGIN });

    expect(res.statusCode, res.body).toBe(200);
    const confirmed = await personOf(person);
    expect(confirmed.provider_deleted_at).toBeInstanceOf(Date);
    // The origin stays the person's own.
    expect(confirmed.deletion_origin).toBe("self");
    const after = await everything();
    expect({ ...after, people: [] }).toEqual({ ...before, people: [] });
    expect(after["people"]).toHaveLength(1);
    expect((await organizationOf(org)).status_changed_by).toBe("user");

    // The same delivery again, and another delivery of the same event: nothing.
    const settledState = await everything();
    for (const svixId of ["msg_test_after", "msg_test_after_again"]) {
      expect((await signedWebhook(svixId, "user.deleted", { id: LOGIN })).statusCode).toBe(200);
    }
    expect(await everything()).toEqual(settledState);
  });

  it("the same delivery twice, before the person asked: applied once", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");

    const both = await Promise.all([
      signedWebhook("msg_test_twice", "user.deleted", { id: LOGIN }),
      signedWebhook("msg_test_twice", "user.deleted", { id: LOGIN }),
    ]);

    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME });
    const actions = (await auditOf()).map((e) => e.action);
    expect(actions.sort()).toEqual(["organization.disabled", "team.member_account_deleted"]);
  });

  it("a login no person has: nothing", async () => {
    const before = await everything();
    const res = await signedWebhook("msg_test_nobody", "user.deleted", { id: "user_test_nobody" });
    expect(res.statusCode).toBe(200);
    expect(await everything()).toEqual(before);
  });

  it("a late event about the deleted login gives nothing back, and links nothing", async () => {
    const person = await seedLeaving();
    await self(person, []);
    const before = await everything();

    for (const [svixId, type] of [
      ["msg_test_late_updated", "user.updated"],
      ["msg_test_late_created", "user.created"],
    ] as const) {
      const res = await signedWebhook(svixId, type, clerkUser(LOGIN, EMAIL, "Returning"));
      expect(res.statusCode, res.body).toBe(200);
    }

    expect(await everything()).toEqual(before);
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, email: null });
  });

  it("a late event of the old login does not take the e-mail's new person", async () => {
    const person = await seedLeaving();
    await self(person, []);
    // Somebody invites the same e-mail again: a new person, without a login.
    const org = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(org, CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });
    expect(invited.personId).not.toBe(person);

    const res = await signedWebhook(
      "msg_test_late_link",
      "user.updated",
      clerkUser(LOGIN, EMAIL, "Returning"),
    );

    expect(res.statusCode, res.body).toBe(200);
    // The old login is still the deleted person's, and nobody else's.
    expect((await personOf(invited.personId)).clerk_user_id).toBeNull();
    expect(await personOf(person)).toMatchObject({ clerk_user_id: LOGIN, name: DELETED_NAME });
  });
});

// ---------------------------------------------------------------------------
// A deleted person does not come back
// ---------------------------------------------------------------------------

describe("a deleted person does not come back", () => {
  it("its login is refused on its own routes (401) and on an organization's (403), and Clerk is not asked", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "admin");
    await seedOther(org, "owner");
    clerkUsers.set(LOGIN, clerkUser(LOGIN, EMAIL));
    expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(200);
    expect((await asLogin(LOGIN, `/api/v1/organizations/${org}`)).statusCode).toBe(200);
    await self(person, []);
    const { rows: peopleBefore } = await pool.query(`SELECT id FROM people ORDER BY id`);

    const own = await asLogin(LOGIN, "/api/v1/me");
    expect(own.statusCode, own.body).toBe(401);
    expect((own.json() as { error: { code: string } }).error.code).toBe("UNAUTHENTICATED");
    expect(own.body).not.toContain(person);
    for (const [method, url, payload] of [
      ["PATCH", "/api/v1/me", { language: "en" }],
      [
        "POST",
        "/api/v1/me/organizations",
        { name: "Example Own", timezone: "America/Sao_Paulo", currency: "BRL", locale: "pt-BR" },
      ],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { "x-test-clerk-user": LOGIN, "idempotency-key": `test-${randomUUID()}` },
        payload,
      });
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(401);
    }
    expect((await asLogin(LOGIN, `/api/v1/organizations/${org}`)).statusCode).toBe(403);
    expect((await asLogin(LOGIN, `/api/v1/organizations/${org}/team/me`)).statusCode).toBe(403);

    // The login is still at Clerk with its verified e-mail (it is deleted
    // there later): it was not looked up, and made no new person.
    expect(userGets(LOGIN)).toEqual([]);
    expect((await pool.query(`SELECT id FROM people ORDER BY id`)).rows).toEqual(peopleBefore);
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, language: null });
    const { rows: organizations } = await pool.query(
      `SELECT count(*)::int AS n FROM organizations`,
    );
    expect(organizations).toEqual([{ n: 1 }]);
  });

  it("a membership somebody enables again does not let the deleted login in", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "admin");
    await seedOther(org, "owner", { login: OTHER_LOGIN });
    await self(person, []);

    const enabled = await app.inject({
      method: "POST",
      url: `/api/v1/organizations/${org}/team/members/${membership}/enable`,
      headers: { "x-test-clerk-user": OTHER_LOGIN, "idempotency-key": `test-${randomUUID()}` },
      payload: { base_revision: 2 },
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect((await membershipOf(membership))?.status).toBe("active");

    expect((await asLogin(LOGIN, `/api/v1/organizations/${org}`)).statusCode).toBe(403);
    expect((await asLogin(LOGIN, `/api/v1/organizations/${org}/team/me`)).statusCode).toBe(403);
    expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(401);
    // The team sees the reserved name, and nothing of who it was.
    const card = await asLogin(
      OTHER_LOGIN,
      `/api/v1/organizations/${org}/team/members/${membership}`,
    );
    expect(card.statusCode, card.body).toBe(200);
    expect(card.body).toContain(DELETED_NAME);
    expect(card.body).not.toContain(NAME);
    expect(card.body).not.toContain(EMAIL);
    expect(card.body).not.toContain(PHONE);
  });

  it("the same e-mail in a new account is a new person, with nothing of the old one", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "admin");
    await seedOther(org, "owner");
    await self(person, []);
    await signedWebhook("msg_test_gone", "user.deleted", { id: LOGIN });

    // A new account at the identity provider: another login, the same e-mail.
    const again = "user_test_again";
    clerkUsers.set(again, clerkUser(again, EMAIL, "Again"));
    await signedWebhook("msg_test_again", "user.created", clerkUser(again, EMAIL, "Again"));
    // The event links nothing: nobody has that e-mail.
    expect(await personOf(person)).toMatchObject({ clerk_user_id: LOGIN, email: null });

    const me = await asLogin(again, "/api/v1/me");

    expect(me.statusCode, me.body).toBe(200);
    const body = me.json() as {
      person: { id: string; name: string; email: string };
      memberships: unknown[];
      can_create_organization: boolean;
    };
    expect(body.person.id).not.toBe(person);
    expect(body.person).toMatchObject({ name: "Again Person", email: EMAIL });
    // Not a member of anything, and free to create its own organization.
    expect(body.memberships).toEqual([]);
    expect(body.can_create_organization).toBe(true);
    expect((await asLogin(again, `/api/v1/organizations/${org}`)).statusCode).toBe(403);
    // The old person is as the deletion left it.
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, email: null });
    expect((await membershipOf(membership))?.status).toBe("disabled");
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM people`);
    expect(rows).toEqual([{ n: 3 }]);
  });
});

// ---------------------------------------------------------------------------
// The operator
// ---------------------------------------------------------------------------

describe("the operator's deletion", () => {
  it("a person with a login: the same deletion by the command line, the login left to be deleted", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner");

    const result = await deletion.deleteAccount({ origin: "operator", personId: person }, deps());

    expect(result).toMatchObject({
      outcome: "deleted",
      state: "pending",
      origin: "operator",
      organizationsDisabled: [org],
      providerConfirmed: false,
    });
    expect(await personOf(person)).toMatchObject({
      name: DELETED_NAME,
      clerk_user_id: LOGIN,
      deletion_origin: "operator",
      provider_deleted_at: null,
    });
    expect(await organizationOf(org)).toMatchObject({
      status: "disabled",
      status_changed_by: "system",
    });
    expect(await membershipOf(membership)).toMatchObject({
      status: "disabled",
      status_changed_by_type: "system",
      status_changed_by_id: null,
    });
    for (const event of await auditOf(org)) {
      expect(event).toMatchObject({ actor_type: "system", actor_id: null });
      expect(event.after_json).toMatchObject({ via: "cli" });
    }
    await expectNothingOfThePerson();
  });

  it("a person that never had a login: its invitation is cancelled, and nothing is left at the provider", async () => {
    const org = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(org, CLI, {
      name: NAME,
      email: EMAIL,
      profileKeyOrId: "admin",
    });

    const result = await deletion.deleteAccount(
      { origin: "operator", personId: invited.personId },
      deps(),
    );

    expect(result).toMatchObject({
      outcome: "deleted",
      state: "deleted",
      invitationsCancelled: 1,
      providerConfirmed: true,
    });
    const erased = await personOf(invited.personId);
    expect(erased).toMatchObject({ name: DELETED_NAME, email: null, clerk_user_id: null });
    expect(erased.provider_deleted_at).toBeInstanceOf(Date);
    expect(await membershipOf(invited.membershipId)).toBeNull();
    // With no membership left, the e-mail can be invited again: a new person.
    const again = await invitations.invite(org, CLI, {
      name: NAME,
      email: EMAIL,
      profileKeyOrId: "admin",
    });
    expect(again.personId).not.toBe(invited.personId);
  });
});
