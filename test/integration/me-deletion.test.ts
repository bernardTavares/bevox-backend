/**
 * Integration test — the deletion of a person's account: its core
 * (`deleteAccount`, src/modules/team/account-deletion.ts), the two routes of
 * a login's own request (`GET` and `POST /api/v1/me/deletion`) and the sweep
 * that finishes it (src/modules/team/account-sweep.ts), against a real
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
 *  - the operator's deletion, with and without a login;
 *  - the routes: the preview, case by case, with nothing written; the proof
 *    of a recent sign-in, and its window; every refusal in its order with not
 *    one row changed; the deletion written here before the identity provider
 *    is asked; the provider failing (500, 429, the connection dropped, the
 *    answer lost) leaving `pending`, and the sweep finishing it; the repeat,
 *    with the same key and another; two requests at once; two owners at
 *    once; the limit of its own;
 *  - the sweep: the logins still to be deleted, with the locked rows skipped
 *    and the refused one sent to the back; thirty days after the provider
 *    confirmed, the person without a membership deleted for good and every
 *    row that must stay left exactly as it is;
 *  - staff reading and reopening an organization disabled this way, and
 *    giving it an owner;
 *  - a deleted person never counts as an active owner, even with its
 *    membership enabled again;
 *  - a change of the language against a person deleted meanwhile.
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

import type * as MeService from "@/modules/me/service.js";
import type * as Lifecycle from "@/modules/organizations/lifecycle.js";
import type * as AccountDeletion from "@/modules/team/account-deletion.js";
import type * as AccountSweep from "@/modules/team/account-sweep.js";
import type * as ClerkClientModule from "@/modules/team/clerk-client.js";
import type * as LookupMemory from "@/modules/team/clerk-lookup-memory.js";
import type * as Invitations from "@/modules/team/invitations.js";
import type * as MembersRepository from "@/modules/team/members.repository.js";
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
/**
 * What the fake Clerk does with `DELETE /v1/users/{id}`: deletes the user
 * (200; 404 once it is gone), fails (500), asks to wait (429), drops the
 * connection, or deletes the user and then drops the connection (the answer
 * that is lost).
 */
let deleteMode: "ok" | "fail500" | "rate429" | "drop" | "delete_then_drop" = "ok";
/** The logins the fake Clerk has deleted. */
const goneAtClerk = new Set<string>();
/** Each deletion asked of the fake Clerk, and what the backend had written by then. */
const deletionsAsked: Array<{ login: string; erasedHere: boolean }> = [];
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
  if (req.method === "DELETE" && user) {
    const login = decodeURIComponent(user[1]!);
    // What is in the database at the moment the provider is asked: the
    // person of this login must already be erased, in a committed row.
    const { rows } = await pool.query<{ erased: boolean }>(
      `SELECT (deleted_at IS NOT NULL AND email IS NULL AND name = 'account_deleted') AS erased
         FROM people WHERE clerk_user_id = $1`,
      [login],
    );
    deletionsAsked.push({ login, erasedHere: rows[0]?.erased === true });
    const remove = () => {
      goneAtClerk.add(login);
      clerkUsers.delete(login);
    };
    if (deleteMode === "fail500") {
      send(res, 500, { errors: [{ code: "internal_clerk_error" }] });
    } else if (deleteMode === "rate429") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
      res.end(JSON.stringify({ errors: [{ code: "too_many_requests" }] }));
    } else if (deleteMode === "drop") {
      req.socket.destroy();
    } else if (deleteMode === "delete_then_drop") {
      remove();
      req.socket.destroy();
    } else if (goneAtClerk.has(login)) {
      send(res, 404, { errors: [{ code: "resource_not_found" }] });
    } else {
      remove();
      send(res, 200, { object: "user", id: login, deleted: true });
    }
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
const deletesAsked = (login?: string) =>
  deletionsAsked.filter((d) => login === undefined || d.login === login);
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
let sweep: typeof AccountSweep;
let meService: typeof MeService;
let membersRepository: typeof MembersRepository;
let lookupMemory: LookupMemory.ClerkLookupMemory;
let resetEnv: () => void;
let transaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T>;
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
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { getDb, initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  transaction = (fn) => getDb().transaction((tx) => fn(tx as never));
  resetEnv = (await import("@/config/env.js")).__resetEnvCacheForTests;

  sweep = await import("@/modules/team/account-sweep.js");
  meService = await import("@/modules/me/service.js");
  membersRepository = await import("@/modules/team/members.repository.js");
  lookupMemory = (await import("@/modules/team/clerk-lookup-memory.js")).clerkLookupMemory;
  deletion = await import("@/modules/team/account-deletion.js");
  lifecycle = await import("@/modules/organizations/lifecycle.js");
  invitations = await import("@/modules/team/invitations.js");
  clerkClient = await import("@/modules/team/clerk-client.js");
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

beforeEach(() => {
  revokeMode = "ok";
  deleteMode = "ok";
  goneAtClerk.clear();
  deletionsAsked.length = 0;
  recorded.length = 0;
  clerkUsers.clear();
  lines.length = 0;
  lookupMemory.clear();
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

// ---------------------------------------------------------------------------
// The routes of a login's own request
// ---------------------------------------------------------------------------

/** A first factor verified two minutes ago, as the test seam tells it. */
const RECENT = "2,-1";

interface DeletionAsk {
  /** `x-test-clerk-fva`; null for no proof at all. */
  fva?: string | null;
  /** The `Idempotency-Key`; null for none. */
  key?: string | null;
  confirm?: readonly string[];
  /** The whole body, when it is not `{ confirm_organization_ids }`. */
  body?: unknown;
}

function askDeletion(login: string, ask: DeletionAsk = {}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { "x-test-clerk-user": login };
  if (ask.fva !== null) headers["x-test-clerk-fva"] = ask.fva ?? RECENT;
  if (ask.key !== null) headers["idempotency-key"] = ask.key ?? `test-${randomUUID()}`;
  return app.inject({
    method: "POST",
    url: "/api/v1/me/deletion",
    headers,
    payload: (ask.body ?? { confirm_organization_ids: ask.confirm ?? [] }) as never,
  });
}

const previewOf = (login: string) => asLogin(login, "/api/v1/me/deletion");

interface ErrorBody {
  error: { code: string; details?: Record<string, unknown> };
}
const errorOf = (res: LightMyRequestResponse) => (res.json() as ErrorBody).error;

/** The sweep's dependencies, with the configured Clerk and the log lines kept. */
function sweepDeps(
  over: Partial<AccountSweep.AccountSweepDeps> = {},
): AccountSweep.AccountSweepDeps {
  return {
    clerk: clerkClient.clerkClientFromEnv(),
    memory: lookupMemory,
    log: {
      info: ((...args: unknown[]) => void lines.push(args)) as never,
      warn: ((...args: unknown[]) => void lines.push(args)) as never,
    },
    ...over,
  };
}

/** Nothing of the person, of a login or of a key in the lines the sweep wrote. */
function expectSweepLinesClean(): void {
  const text = JSON.stringify(lines);
  for (const secret of [NAME, EMAIL, PHONE, LOGIN, OTHER_LOGIN, CLERK_KEY, "@example.com"]) {
    expect(text, secret).not.toContain(secret);
  }
}

describe("the routes: the preview", () => {
  it("each organization with what would happen there, by name, and nothing written", async () => {
    const partnerId = await seedPartner();
    const org = {
      sole: await seedOrganization("Alpha Sole"),
      shared: await seedOrganization("Bravo Shared"),
      member: await seedOrganization("Charlie Member"),
      inviting: await seedOrganization("Delta Inviting"),
      closed: await seedOrganization("Echo Closed", { status: "disabled" }),
      suspended: await seedOrganization("Foxtrot Suspended", { status: "suspended" }),
      partners: await seedOrganization("Golf Partners", { partnerId }),
    };
    const person = await seedLeaving();
    const m = {
      sole: await seedMembership(person, org.sole, "owner"),
      shared: await seedMembership(person, org.shared, "owner"),
      member: await seedMembership(person, org.member, "admin"),
      closed: await seedMembership(person, org.closed, "owner"),
      suspended: await seedMembership(person, org.suspended, "owner"),
      partners: await seedMembership(person, org.partners, "owner"),
    };
    await seedOther(org.sole, "admin", { name: "Another Testperson" });
    await seedOther(org.sole, "operator", { name: "Third Testperson" });
    await seedOther(org.shared, "owner");
    await seedOther(org.member, "owner");
    await seedOther(org.partners, "operator");
    await invitations.invite(org.inviting, CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });
    const before = await everything();

    const res = await previewOf(LOGIN);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      state: "none",
      organizations: [
        {
          organization: { id: org.sole, name: "Alpha Sole" },
          membership_id: m.sole,
          effect: "organization_disabled",
          other_active_members: 2,
        },
        {
          organization: { id: org.shared, name: "Bravo Shared" },
          membership_id: m.shared,
          effect: "membership_ends",
          other_active_members: 1,
        },
        {
          organization: { id: org.member, name: "Charlie Member" },
          membership_id: m.member,
          effect: "membership_ends",
          other_active_members: 1,
        },
        // A suspended organization is disabled too; one already disabled is not listed.
        {
          organization: { id: org.suspended, name: "Foxtrot Suspended" },
          membership_id: m.suspended,
          effect: "organization_disabled",
          other_active_members: 0,
        },
        // A partner's organization goes on without its only owner.
        {
          organization: { id: org.partners, name: "Golf Partners" },
          membership_id: m.partners,
          effect: "membership_ends",
          other_active_members: 1,
        },
      ],
      pending_invitations: 1,
    });
    expect(res.body).not.toContain(m.closed);
    // Never the name of another person, nor anything of the person itself.
    for (const secret of ["Testperson", NAME, EMAIL, PHONE, "Typed By"]) {
      expect(res.body, secret).not.toContain(secret);
    }
    // A read: no proof was asked, and not one row changed.
    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);
  });

  it("a person in no organization, and no login at all", async () => {
    await seedLeaving();
    const res = await previewOf(LOGIN);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "none", organizations: [], pending_invitations: 0 });

    const none = await app.inject({ method: "GET", url: "/api/v1/me/deletion" });
    expect(none.statusCode).toBe(401);
  });
});

describe("the routes: nothing is written by a refusal", () => {
  /** The person as the only owner of one organization, with another person in it. */
  async function soleOwner(): Promise<{ org: string; person: string; membership: string }> {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner", { businessFunction: FUNCTION });
    await seedOther(org, "admin", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    return { org, person, membership };
  }

  it("without a proof of a recent sign-in: 403 with the reason and the window", async () => {
    const { org } = await soleOwner();
    const before = await everything();

    for (const fva of [null, "11,-1", "-1,-1", "600,600", "soon"]) {
      const res = await askDeletion(LOGIN, { fva, confirm: [org] });
      expect(res.statusCode, `${String(fva)}: ${res.body}`).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: "FORBIDDEN",
        details: { reason: "reverification_required", max_age_minutes: 10 },
      });
      // The limit of the deletion is three a minute.
      await flushRedis();
    }

    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);
  });

  it("the proof comes before the key and the body; then the key; then the body", async () => {
    const { org } = await soleOwner();
    const before = await everything();

    // Everything wrong at once: the proof is what is answered.
    const proof = await askDeletion(LOGIN, { fva: null, key: null, body: { nope: true } });
    expect(proof.statusCode).toBe(403);
    const key = await askDeletion(LOGIN, { key: null, body: { nope: true } });
    expect(key.statusCode).toBe(400);
    expect(errorOf(key).details).toMatchObject({ header: "Idempotency-Key" });
    const body = await askDeletion(LOGIN, { body: { confirm_organization_ids: [org], x: 1 } });
    expect(body.statusCode).toBe(400);
    expect(errorOf(body).code).toBe("INVALID_INPUT");
    await flushRedis();
    for (const bad of [
      {},
      { confirm_organization_ids: ["not-an-id"] },
      { confirm_organization_ids: org },
    ]) {
      const res = await askDeletion(LOGIN, { body: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }

    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);
  });

  it("the identity provider not configured: 502, and nothing begins", async () => {
    const { org } = await soleOwner();
    const before = await everything();
    delete process.env.CLERK_SECRET_KEY;
    resetEnv();
    try {
      const res = await askDeletion(LOGIN, { confirm: [org] });
      expect(res.statusCode, res.body).toBe(502);
      expect(errorOf(res).code).toBe("UPSTREAM_UNAVAILABLE");
      expect(res.headers["retry-after"]).toBeUndefined();
      // The body is still looked at first.
      const body = await askDeletion(LOGIN, { body: {} });
      expect(body.statusCode).toBe(400);
    } finally {
      process.env.CLERK_SECRET_KEY = CLERK_KEY;
      resetEnv();
    }
    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);
  });

  it("the identity provider asking to wait: 502 with the wait, and nothing begins", async () => {
    const { org } = await soleOwner();
    const before = await everything();
    lookupMemory.pause(30);

    const res = await askDeletion(LOGIN, { confirm: [org] });

    expect(res.statusCode, res.body).toBe(502);
    expect(errorOf(res)).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { retry_after_seconds: 30 },
    });
    expect(res.headers["retry-after"]).toBe("30");
    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);

    // Once the wait is over the same request goes through.
    lookupMemory.clear();
    expect((await askDeletion(LOGIN, { confirm: [org] })).statusCode).toBe(200);
  });

  it("what was confirmed is not the plan, one too few and one too many: 409, and the provider is not asked", async () => {
    const { org, person } = await soleOwner();
    const other = await seedOrganization("Example Other");
    await seedMembership(person, other, "admin");
    await seedOther(other, "owner");
    const before = await everything();

    for (const confirm of [[], [org, other], [other]]) {
      const res = await askDeletion(LOGIN, { confirm });
      expect(res.statusCode, `${JSON.stringify(confirm)}: ${res.body}`).toBe(409);
      expect(errorOf(res)).toMatchObject({
        code: "CONFLICT",
        details: { reason: "deletion_plan_changed" },
      });
    }

    expect(await everything()).toEqual(before);
    expect(deletesAsked()).toEqual([]);
  });

  it("the limit is the deletion's own: three a minute by login, apart from the other routes", async () => {
    await soleOwner();
    await seedPerson({ login: "user_test_third", email: "third.person@example.com" });
    for (let i = 0; i < 3; i++) {
      expect((await askDeletion(LOGIN, { fva: null })).statusCode).toBe(403);
    }
    const fourth = await askDeletion(LOGIN, { fva: null });
    expect(fourth.statusCode).toBe(429);
    expect(fourth.headers["retry-after"]).toBeDefined();
    // The other routes of the same login are counted apart, and so is another login.
    expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(200);
    expect((await previewOf(LOGIN)).statusCode).toBe(200);
    expect((await askDeletion("user_test_third", { fva: null })).statusCode).toBe(403);
  });
});

describe("the routes: the deletion", () => {
  it("deletes here first, then the login at the identity provider: 200, and what each person gets after", async () => {
    const org = await seedOrganization("Example Clinic");
    const kept = await seedOrganization("Example Kept");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner", { businessFunction: FUNCTION });
    const keptMembership = await seedMembership(person, kept, "admin");
    await seedOther(kept, "owner");
    const admin = await seedOther(org, "admin", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    const invited = await invitations.invite(await seedOrganization("Example Inviting"), CLI, {
      name: "Typed By The Inviter",
      email: EMAIL,
      profileKeyOrId: "admin",
    });

    const res = await askDeletion(LOGIN, { confirm: [org], fva: "10,-1" });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "deleted" });
    // The provider was asked once, for this login, after the commit here.
    expect(deletesAsked()).toEqual([{ login: LOGIN, erasedHere: true }]);

    const erased = await personOf(person);
    expect(erased).toMatchObject({
      name: DELETED_NAME,
      email: null,
      phone: null,
      language: null,
      // The login's id stays as a lock, the provider's confirmation is recorded.
      clerk_user_id: LOGIN,
      deletion_origin: "self",
    });
    expect(erased.deleted_at).toBeInstanceOf(Date);
    expect(erased.provider_deleted_at).toBeInstanceOf(Date);
    expect(await membershipOf(membership)).toMatchObject({
      status: "disabled",
      business_function: null,
      status_changed_by_type: "user",
      status_changed_by_id: membership,
    });
    expect((await membershipOf(keptMembership))?.status).toBe("disabled");
    expect(await membershipOf(invited.membershipId)).toBeNull();
    expect(revokes()).toHaveLength(1);
    expect(await organizationOf(org)).toEqual({
      status: "disabled",
      status_changed_by: "user",
      status_reason: "owner_account_deleted",
    });
    expect((await organizationOf(kept)).status).toBe("active");

    // The events: by the person's own membership in each organization, ids only
    // (the invitation's own event, by whoever invited, is not the deletion's).
    const actions = (await auditOf())
      .filter((e) => e.action !== "team.member_invited")
      .map((e) => [e.action, e.actor_type, e.actor_id]);
    expect(actions).toEqual(
      expect.arrayContaining([
        ["team.member_account_deleted", "user", membership],
        ["team.member_account_deleted", "user", keptMembership],
        ["organization.disabled", "user", membership],
        ["team.invitation_cancelled", "user", invited.membershipId],
      ]),
    );
    expect(actions).toHaveLength(4);
    await expectNothingOfThePerson();

    // After: the old token reaches nothing but where its deletion stands.
    expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(401);
    expect((await asLogin(LOGIN, `/api/v1/organizations/${kept}/team/me`)).statusCode).toBe(403);
    const stands = await previewOf(LOGIN);
    expect(stands.statusCode, stands.body).toBe(200);
    expect(stands.json()).toEqual({ state: "deleted", organizations: [], pending_invitations: 0 });
    // The others of the disabled organization are shut out; nothing of theirs changed.
    const shut = await asLogin(OTHER_LOGIN, `/api/v1/organizations/${org}`);
    expect(errorOf(shut).code).toBe("ORGANIZATION_DISABLED");
    expect((await membershipOf(admin.membershipId))?.status).toBe("active");
    expect((await personOf(admin.personId)).email).toBe(OTHER_EMAIL);
  });

  it.each(["fail500", "rate429", "drop"] as const)(
    "the provider failing after the commit (%s): 202 pending, the deletion stands, and the sweep finishes it",
    async (mode) => {
      const org = await seedOrganization("Example Clinic");
      const person = await seedLeaving();
      await seedMembership(person, org, "owner");
      deleteMode = mode;

      const res = await askDeletion(LOGIN, { confirm: [org] });

      expect(res.statusCode, res.body).toBe(202);
      expect(res.json()).toEqual({ state: "pending" });
      expect(deletesAsked()).toEqual([{ login: LOGIN, erasedHere: true }]);
      const pending = await personOf(person);
      expect(pending).toMatchObject({ name: DELETED_NAME, email: null, clerk_user_id: LOGIN });
      expect(pending.provider_deleted_at).toBeNull();
      expect((await organizationOf(org)).status).toBe("disabled");
      expect((await previewOf(LOGIN)).json()).toMatchObject({ state: "pending" });
      expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(401);

      // A "too many requests" also holds the next deletion back, before it writes.
      if (mode === "rate429") {
        const other = await seedPerson({ login: OTHER_LOGIN, email: OTHER_EMAIL });
        const held = await askDeletion(OTHER_LOGIN);
        expect(held.statusCode, held.body).toBe(502);
        expect(Number(held.headers["retry-after"])).toBeGreaterThan(0);
        expect((await personOf(other)).deleted_at).toBeNull();
        // And the sweep asks nobody while the wait lasts.
        const waiting = await sweep.runAccountSweep(new Date(), sweepDeps());
        expect(waiting).toMatchObject({ provider_confirmed: 0, provider_failed: 0 });
        expect(deletesAsked()).toHaveLength(1);
        lookupMemory.clear();
      }

      // The provider is back: the sweep closes it, and writes nothing else.
      deleteMode = "ok";
      const audit = await auditOf();
      const swept = await sweep.runAccountSweep(new Date(), sweepDeps());

      expect(swept).toMatchObject({ provider_confirmed: 1, provider_failed: 0, people_purged: 0 });
      expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);
      expect((await personOf(person)).clerk_user_id).toBe(LOGIN);
      expect((await previewOf(LOGIN)).json()).toMatchObject({ state: "deleted" });
      expect(await auditOf()).toEqual(audit);
      expect(deletesAsked(LOGIN)).toHaveLength(2);
      // Nothing left to do on the next run.
      const idle = await sweep.runAccountSweep(new Date(), sweepDeps());
      expect(idle).toMatchObject({ provider_confirmed: 0, provider_failed: 0 });
      expect(deletesAsked(LOGIN)).toHaveLength(2);
      expectSweepLinesClean();
    },
  );

  it("the provider deleted the login and its answer was lost: pending, and the sweep finds it gone", async () => {
    const person = await seedLeaving();
    deleteMode = "delete_then_drop";

    const res = await askDeletion(LOGIN);

    expect(res.statusCode, res.body).toBe(202);
    expect(goneAtClerk.has(LOGIN)).toBe(true);
    expect((await personOf(person)).provider_deleted_at).toBeNull();

    deleteMode = "ok";
    const swept = await sweep.runAccountSweep(new Date(), sweepDeps());
    expect(swept.provider_confirmed).toBe(1);
    expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);
  });

  it("a login the provider no longer has: deleted at once", async () => {
    const person = await seedLeaving();
    goneAtClerk.add(LOGIN);

    const res = await askDeletion(LOGIN);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "deleted" });
    expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);
  });

  it("the process dying between the commit and the provider: the sweep asks, once", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");
    // The deletion committed, and nothing after it ran.
    await self(person, [org]);
    expect(deletesAsked()).toEqual([]);

    const swept = await sweep.runAccountSweep(new Date(), sweepDeps());

    expect(swept).toMatchObject({ provider_confirmed: 1, provider_failed: 0 });
    expect(deletesAsked()).toEqual([{ login: LOGIN, erasedHere: true }]);
    expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);
  });

  it("asked again with the same key: the first answer, and nothing is asked or written again", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    await seedMembership(person, org, "owner");
    deleteMode = "fail500";
    const first = await askDeletion(LOGIN, { confirm: [org], key: "same-key" });
    expect(first.statusCode).toBe(202);
    const after = await everything();

    deleteMode = "ok";
    const again = await askDeletion(LOGIN, { confirm: [org], key: "same-key" });

    expect(again.statusCode).toBe(202);
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(again.json()).toEqual(first.json());
    expect(await everything()).toEqual(after);
    expect(deletesAsked()).toHaveLength(1);
    expect((await personOf(person)).provider_deleted_at).toBeNull();
  });

  it("asked again with another key, as another device does: where it stands, the login tried again, nothing else written", async () => {
    const org = await seedOrganization("Example Clinic");
    const person = await seedLeaving();
    const membership = await seedMembership(person, org, "owner");
    deleteMode = "fail500";
    expect((await askDeletion(LOGIN, { confirm: [org] })).statusCode).toBe(202);
    const audit = await auditOf();
    const revision = (await membershipOf(membership))?.revision;

    // Still failing: still pending, whatever is confirmed this time.
    const still = await askDeletion(LOGIN, { confirm: [] });
    expect(still.statusCode, still.body).toBe(202);
    expect(still.headers["idempotent-replay"]).toBeUndefined();

    // The provider is back: the repeat itself finishes it.
    deleteMode = "ok";
    const done = await askDeletion(LOGIN, { confirm: [org] });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toEqual({ state: "deleted" });
    expect(deletesAsked()).toHaveLength(3);
    expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);

    // The first deletion stands: no event, no revision, nothing of the person back.
    expect(await auditOf()).toEqual(audit);
    expect((await membershipOf(membership))?.revision).toBe(revision);
    expect(await personOf(person)).toMatchObject({ name: DELETED_NAME, email: null });
  });

  it("a deleted account without a recent proof gets the 403 like any other; with the provider off it gets its state, not a 502", async () => {
    const person = await seedLeaving();
    deleteMode = "fail500";
    expect((await askDeletion(LOGIN)).statusCode).toBe(202);

    expect((await askDeletion(LOGIN, { fva: null })).statusCode).toBe(403);

    delete process.env.CLERK_SECRET_KEY;
    resetEnv();
    try {
      const res = await askDeletion(LOGIN);
      expect(res.statusCode, res.body).toBe(202);
      expect(res.json()).toEqual({ state: "pending" });
    } finally {
      process.env.CLERK_SECRET_KEY = CLERK_KEY;
      resetEnv();
    }
    expect((await personOf(person)).provider_deleted_at).toBeNull();
  });

  it("asked twice at once: one deletion, and both are answered where it stands", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const org = await seedOrganization(`Example Clinic ${round}`);
      const person = await seedLeaving();
      const membership = await seedMembership(person, org, "owner");

      const [a, b] = await Promise.all([
        askDeletion(LOGIN, { confirm: [org] }),
        askDeletion(LOGIN, { confirm: [org] }),
      ]);

      for (const res of [a, b]) {
        expect([200, 202], res.body).toContain(res.statusCode);
      }
      const events = (await auditOf(org)).map((e) => e.action);
      expect(events.sort()).toEqual(["organization.disabled", "team.member_account_deleted"]);
      expect((await membershipOf(membership))?.revision).toBe(2);
      expect((await personOf(person)).provider_deleted_at).toBeInstanceOf(Date);
      // Never before the row was erased.
      expect(deletesAsked().every((d) => d.erasedHere)).toBe(true);
      await clearAll();
      goneAtClerk.clear();
      deletionsAsked.length = 0;
    }
  });

  it("two owners of one organization delete at once, each having seen the other: one leaves, the other is told (409)", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const org = await seedOrganization(`Example Clinic ${round}`);
      const first = await seedLeaving();
      const second = await seedPerson({ login: OTHER_LOGIN, email: OTHER_EMAIL });
      await seedMembership(first, org, "owner");
      await seedMembership(second, org, "owner");

      const answers = await Promise.all([askDeletion(LOGIN), askDeletion(OTHER_LOGIN)]);

      const statuses = answers.map((res) => res.statusCode).sort();
      expect(statuses, answers.map((res) => res.body).join(" | ")).toEqual([200, 409]);
      const refused = answers.find((res) => res.statusCode === 409)!;
      expect(errorOf(refused).details).toMatchObject({ reason: "deletion_plan_changed" });
      // The organization still has its owner, and was never disabled unseen.
      expect((await organizationOf(org)).status).toBe("active");
      expect(await activeOwners(org)).toBe(1);
      const deleted = [await personOf(first), await personOf(second)].filter(
        (p) => p.deleted_at !== null,
      );
      expect(deleted).toHaveLength(1);
      expect(deletesAsked()).toHaveLength(1);
      await clearAll();
      goneAtClerk.clear();
      deletionsAsked.length = 0;
    }
  });
});

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

describe("the sweep", () => {
  const NOW = new Date("2027-03-01T12:00:00.000Z");
  const daysBefore = (days: number, seconds = 0) =>
    new Date(NOW.getTime() - days * 86_400_000 - seconds * 1000);

  /** A person whose account was deleted, written as the deletion leaves it. */
  async function seedDeleted(seed: {
    login: string | null;
    deletedAt: Date;
    confirmedAt: Date | null;
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO people (id, name, clerk_user_id, deleted_at, deletion_origin, provider_deleted_at)
       VALUES (uuid_generate_v7(), 'account_deleted', $1, $2, 'self', $3) RETURNING id`,
      [seed.login, seed.deletedAt, seed.confirmedAt],
    );
    return rows[0]!.id;
  }

  const rowOf = async (personId: string) =>
    (await pool.query(`SELECT * FROM people WHERE id = $1`, [personId])).rows[0] as
      | Record<string, unknown>
      | undefined;

  it("thirty days after the provider confirmed: only the person no membership points at is deleted for good, and every other row stays", async () => {
    const org = await seedOrganization("Example Clinic");
    // Not deleted at all, with and without a membership: never touched.
    const live = await seedPerson({ login: "user_test_live", email: "live.person@example.com" });
    const liveAlone = await seedPerson({ name: "Alone Testperson" });
    await seedMembership(live, org, "owner");
    // Deleted long ago, but the provider has not confirmed: stays, as it is.
    const pending = await seedDeleted({
      login: "user_test_pending",
      deletedAt: daysBefore(90),
      confirmedAt: null,
    });
    // Confirmed one second less than thirty days ago: stays.
    const recent = await seedDeleted({
      login: "user_test_recent",
      deletedAt: daysBefore(40),
      confirmedAt: daysBefore(30, -1),
    });
    // Confirmed long ago, with a membership (disabled): the row stays, the login's id goes.
    const author = await seedDeleted({
      login: "user_test_author",
      deletedAt: daysBefore(60),
      confirmedAt: daysBefore(45),
    });
    const authorMembership = await seedMembership(author, org, "admin", { status: "disabled" });
    // The same, with an invitation that could not be cancelled: stays too.
    const invited = await seedDeleted({
      login: null,
      deletedAt: daysBefore(60),
      confirmedAt: daysBefore(45),
    });
    await seedMembership(invited, org, "operator", { status: "invited" });
    // Confirmed exactly thirty days ago, and long ago, with no membership: deleted for good.
    const edge = await seedDeleted({
      login: "user_test_edge",
      deletedAt: daysBefore(31),
      confirmedAt: daysBefore(30),
    });
    const old = await seedDeleted({
      login: null,
      deletedAt: daysBefore(400),
      confirmedAt: daysBefore(400),
    });
    const kept = [live, liveAlone, pending, recent, invited];
    const before = new Map<string, unknown>();
    for (const id of kept) before.set(id, await rowOf(id));
    const authorBefore = await rowOf(author);
    const others = await everything();

    // Without the provider's key: this run is about the thirty days only.
    const result = await sweep.runAccountSweep(NOW, sweepDeps({ clerk: null }));

    expect(result).toMatchObject({ people_purged: 2, logins_released: 1, provider_confirmed: 0 });
    expect(await rowOf(edge)).toBeUndefined();
    expect(await rowOf(old)).toBeUndefined();
    for (const id of kept) expect(await rowOf(id), id).toEqual(before.get(id));
    // The one with a membership: only its login's id (and the time of the change) moved.
    const authorAfter = (await rowOf(author))!;
    expect(authorAfter["clerk_user_id"]).toBeNull();
    expect({ ...authorAfter, clerk_user_id: null, updated_at: null }).toEqual({
      ...authorBefore,
      clerk_user_id: null,
      updated_at: null,
    });
    expect((await membershipOf(authorMembership))?.status).toBe("disabled");
    // Nothing else of the database moved.
    const after = await everything();
    expect(after["memberships"]).toEqual(others["memberships"]);
    expect(after["organizations"]).toEqual(others["organizations"]);
    expect(after["audit"]).toEqual(others["audit"]);
    expect(after["people"]).toHaveLength(others["people"]!.length - 2);
    // The recent one keeps its login's id: it is still the lock.
    expect((await rowOf(recent))!["clerk_user_id"]).toBe("user_test_recent");

    // Again: nothing more.
    const again = await sweep.runAccountSweep(NOW, sweepDeps({ clerk: null }));
    expect(again).toMatchObject({ people_purged: 0, logins_released: 0 });
    // One second later, the one that was a second short goes.
    const later = await sweep.runAccountSweep(
      new Date(NOW.getTime() + 1000),
      sweepDeps({ clerk: null }),
    );
    expect(later).toMatchObject({ people_purged: 1, logins_released: 0 });
    expect(await rowOf(recent)).toBeUndefined();
    // 90 days pending is a warning, with a count only.
    expect(again.pending_overdue).toBe(1);
    expect(JSON.stringify(lines)).toContain('"pending_overdue":1');
    expectSweepLinesClean();
  });

  it("a deletion from the request to the purge: pending, confirmed, and thirty days later gone or kept without its login", async () => {
    const org = await seedOrganization("Example Clinic");
    const member = await seedLeaving();
    const membership = await seedMembership(member, org, "admin");
    await seedOther(org, "owner");
    const alone = await seedPerson({ login: OTHER_LOGIN, email: OTHER_EMAIL });
    expect((await askDeletion(LOGIN)).statusCode).toBe(200);
    expect((await askDeletion(OTHER_LOGIN)).statusCode).toBe(200);

    // Twenty-nine days on: both rows are still there, with their login's id.
    const day = 86_400_000;
    await sweep.runAccountSweep(new Date(Date.now() + 29 * day), sweepDeps());
    expect((await personOf(member)).clerk_user_id).toBe(LOGIN);
    expect((await personOf(alone)).clerk_user_id).toBe(OTHER_LOGIN);

    // Thirty-one days on: the person in no organization is gone; the other stays, nameless.
    const swept = await sweep.runAccountSweep(new Date(Date.now() + 31 * day), sweepDeps());
    expect(swept).toMatchObject({ people_purged: 1, logins_released: 1 });
    expect(await personOf(alone)).toBeUndefined();
    expect(await personOf(member)).toMatchObject({ name: DELETED_NAME, clerk_user_id: null });
    expect((await membershipOf(membership))?.status).toBe("disabled");
    // The provider was asked once per login, at the request: never again by the sweep.
    expect(deletesAsked()).toHaveLength(2);
  });

  // The two cases below are about the provider: the clock is the real one,
  // so that what a run confirms is not also thirty days old in the same run.
  const yesterday = () => new Date(Date.now() - 86_400_000);

  it("a row another worker holds is skipped, and taken by the next run", async () => {
    const held = await seedDeleted({
      login: "user_test_held",
      deletedAt: yesterday(),
      confirmedAt: null,
    });
    const free = await seedDeleted({
      login: "user_test_free",
      deletedAt: yesterday(),
      confirmedAt: null,
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT id FROM people WHERE id = $1 FOR UPDATE`, [held]);

      const first = await sweep.runAccountSweep(new Date(), sweepDeps());

      expect(first).toMatchObject({ provider_confirmed: 1, provider_failed: 0 });
      expect(deletesAsked().map((d) => d.login)).toEqual(["user_test_free"]);
      expect((await rowOf(free))!["provider_deleted_at"]).toBeInstanceOf(Date);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect((await rowOf(held))!["provider_deleted_at"]).toBeNull();

    const second = await sweep.runAccountSweep(new Date(), sweepDeps());
    expect(second.provider_confirmed).toBe(1);
    expect((await rowOf(held))!["provider_deleted_at"]).toBeInstanceOf(Date);
  });

  it("the provider down: the batch stops at the first failure, and the one that failed goes to the back of the line", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(
        await seedDeleted({
          login: `user_test_line_${i}`,
          deletedAt: yesterday(),
          confirmedAt: null,
        }),
      );
      // The line is by the time of the last change: each a little later.
      await pool.query(
        `UPDATE people SET updated_at = now() - make_interval(secs => $2) WHERE id = $1`,
        [ids[i], 100 - i],
      );
    }
    deleteMode = "fail500";

    const down = await sweep.runAccountSweep(new Date(), sweepDeps());

    expect(down).toMatchObject({ provider_confirmed: 0, provider_failed: 1 });
    expect(deletesAsked().map((d) => d.login)).toEqual(["user_test_line_0"]);
    for (const id of ids) expect((await rowOf(id))!["provider_deleted_at"]).toBeNull();

    // Back: the two not tried come first, the one that failed last.
    deleteMode = "ok";
    deletionsAsked.length = 0;
    const back = await sweep.runAccountSweep(new Date(), sweepDeps());
    expect(back).toMatchObject({ provider_confirmed: 3, provider_failed: 0 });
    expect(deletesAsked().map((d) => d.login)).toEqual([
      "user_test_line_1",
      "user_test_line_2",
      "user_test_line_0",
    ]);
    expectSweepLinesClean();
  });
});

// ---------------------------------------------------------------------------
// Staff: reading and reopening an organization left without an owner
// ---------------------------------------------------------------------------

describe("staff and the organization left without an owner", () => {
  const STAFF_PASSWORD = "test-staff-password-not-real";
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
    const hash = await hashStaffPassword(STAFF_PASSWORD);
    for (const role of ["admin", "support"] as const) {
      const email = `staff-deletion-${role}@bevox.test`;
      await pool.query(
        `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
         VALUES (uuid_generate_v7(), $1, $2, $3, $4, '', true)`,
        [email, `Staff ${role}`, hash, `bevox_${role}`],
      );
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/staff/sessions",
        payload: { email, password: STAFF_PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      tokens[role] = (res.json() as { access_token: string }).access_token;
    }
  });

  const asStaff = (role: "admin" | "support") => ({ authorization: `Bearer ${tokens[role]!}` });

  it("the list and the card answer an organization disabled by its owner's deletion, by the person and by the provider's event; an admin reopens it and gives it an owner", async () => {
    const byPerson = await seedOrganization("Example By Person");
    const byEvent = await seedOrganization("Example By Event");
    const leaving = await seedLeaving();
    await seedMembership(leaving, byPerson, "owner");
    const staying = await seedOther(byPerson, "admin", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    const gone = await seedPerson({ login: "user_test_gone", email: "gone.person@example.com" });
    await seedMembership(gone, byEvent, "owner");

    expect((await askDeletion(LOGIN, { confirm: [byPerson] })).statusCode).toBe(200);
    expect(
      (await signedWebhook("msg_test_staff", "user.deleted", { id: "user_test_gone" })).statusCode,
    ).toBe(200);

    // The list, filtered and not, and each card: 200, with who is behind the status.
    for (const url of [
      "/api/v1/staff/organizations",
      "/api/v1/staff/organizations?status=disabled",
    ]) {
      const list = await app.inject({ method: "GET", url, headers: asStaff("support") });
      expect(list.statusCode, list.body).toBe(200);
      const data = (list.json() as { data: Array<Record<string, unknown>> }).data;
      expect(data.find((o) => o["id"] === byPerson)).toMatchObject({
        status: "disabled",
        status_changed_by: "user",
        status_reason: "owner_account_deleted",
      });
      expect(data.find((o) => o["id"] === byEvent)).toMatchObject({
        status: "disabled",
        status_changed_by: "system",
        status_reason: "owner_account_deleted",
      });
    }
    for (const [id, by] of [
      [byPerson, "user"],
      [byEvent, "system"],
    ] as const) {
      const card = await app.inject({
        method: "GET",
        url: `/api/v1/staff/organizations/${id}`,
        headers: asStaff("support"),
      });
      expect(card.statusCode, card.body).toBe(200);
      expect(card.json()).toMatchObject({ id, status: "disabled", status_changed_by: by });
    }

    // Support does not reopen a disabled organization; an admin does.
    const reactivate = (role: "admin" | "support") =>
      app.inject({
        method: "POST",
        url: `/api/v1/staff/organizations/${byPerson}/reactivate`,
        headers: asStaff(role),
        payload: { reason: "Asked by the team" },
      });
    const refused = await reactivate("support");
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused).code).toBe("ORGANIZATION_STATUS_FORBIDDEN");
    const reopened = await reactivate("admin");
    expect(reopened.statusCode, reopened.body).toBe(200);
    expect(reopened.json()).toMatchObject({ status: "active", status_changed_by: "staff" });

    // Then the admin makes an active member of the team its owner, who manages it from there.
    const promoted = await app.inject({
      method: "PATCH",
      url: `/api/v1/staff/organizations/${byPerson}/team/members/${staying.membershipId}`,
      headers: asStaff("admin"),
      payload: { base_revision: 1, profile: "owner", reason: "Asked by the team" },
    });
    expect(promoted.statusCode, promoted.body).toBe(200);
    expect((await membershipOf(staying.membershipId))?.role).toBe("owner");
    const team = await asLogin(OTHER_LOGIN, `/api/v1/organizations/${byPerson}/team/members`);
    expect(team.statusCode, team.body).toBe(200);
    // The deleted person did not come back with the organization.
    expect((await asLogin(LOGIN, `/api/v1/organizations/${byPerson}`)).statusCode).toBe(403);
    expect((await asLogin(LOGIN, "/api/v1/me")).statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// A deleted person never counts as an active owner
// ---------------------------------------------------------------------------

describe("a deleted person never counts as an active owner", () => {
  /**
   * An organization with a real owner and a deleted person whose owner's
   * membership somebody enabled again: active, with the role `owner`.
   */
  async function withDeletedOwner(over: { partnerId?: string } = {}) {
    const org = await seedOrganization("Example Clinic", over);
    const deleted = await seedLeaving();
    const deletedMembership = await seedMembership(deleted, org, "owner");
    const real = await seedOther(org, "owner", { login: OTHER_LOGIN, email: OTHER_EMAIL });
    await self(deleted, []);
    const enabled = await app.inject({
      method: "POST",
      url: `/api/v1/organizations/${org}/team/members/${deletedMembership}/enable`,
      headers: { "x-test-clerk-user": OTHER_LOGIN, "idempotency-key": `test-${randomUUID()}` },
      payload: { base_revision: 2 },
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(await membershipOf(deletedMembership)).toMatchObject({
      status: "active",
      role: "owner",
    });
    return { org, deleted, deletedMembership, real };
  }

  it("enabling its membership again stays allowed, and it is not counted under the team's lock", async () => {
    const { org, real } = await withDeletedOwner();
    // Two memberships are active with the role owner; one owner is counted.
    expect(await activeOwners(org)).toBe(2);
    const counted = await transaction((tx) => membersRepository.lockActiveOwners(tx, org));
    expect(counted).toEqual([real.membershipId]);
  });

  it("the last real owner cannot give the role up, nor be disabled, while the only other owner is a deleted person", async () => {
    const { org, real } = await withDeletedOwner();
    const before = await membershipOf(real.membershipId);

    // It leaves the role: refused.
    const demoted = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${org}/team/members/${real.membershipId}`,
      headers: { "x-test-clerk-user": OTHER_LOGIN, "idempotency-key": `test-${randomUUID()}` },
      payload: { base_revision: 1, profile: "admin" },
    });
    expect(demoted.statusCode, demoted.body).toBe(409);
    expect(errorOf(demoted)).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "last_owner" },
    });

    // It is removed by somebody who may touch an owner (the command line's author): refused.
    const teamService = await import("@/modules/team/service.js");
    await expect(
      teamService.changeMemberStatus(org, real.membershipId, "disable", 1, {
        actor: { kind: "system" },
        author: CLI,
        reason: null,
      }),
    ).rejects.toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "last_owner" } });

    expect(await membershipOf(real.membershipId)).toEqual(before);
    expect((await organizationOf(org)).status).toBe("active");
  });

  it("the deletion of the last real owner disables the organization, and says so before", async () => {
    const { org, real, deletedMembership } = await withDeletedOwner();

    const preview = await previewOf(OTHER_LOGIN);
    expect(preview.json()).toMatchObject({
      organizations: [
        {
          organization: { id: org },
          membership_id: real.membershipId,
          effect: "organization_disabled",
        },
      ],
    });
    // Not told about it: nothing is written.
    const unseen = await askDeletion(OTHER_LOGIN, { confirm: [] });
    expect(unseen.statusCode, unseen.body).toBe(409);
    expect((await organizationOf(org)).status).toBe("active");

    const res = await askDeletion(OTHER_LOGIN, { confirm: [org] });
    expect(res.statusCode, res.body).toBe(200);
    expect(await organizationOf(org)).toMatchObject({
      status: "disabled",
      status_changed_by: "user",
      status_reason: "owner_account_deleted",
    });
    // The deleted person's membership is as it was: nobody ended it again.
    expect((await membershipOf(deletedMembership))?.status).toBe("active");
  });

  it("with another real owner next to it, nothing of this applies", async () => {
    const { org, real } = await withDeletedOwner();
    const second = await seedOther(org, "owner");
    const res = await askDeletion(OTHER_LOGIN, { confirm: [] });
    expect(res.statusCode, res.body).toBe(200);
    expect((await organizationOf(org)).status).toBe("active");
    expect((await membershipOf(real.membershipId))?.status).toBe("disabled");
    expect((await membershipOf(second.membershipId))?.status).toBe("active");
  });
});

// ---------------------------------------------------------------------------
// The language of a person deleted meanwhile
// ---------------------------------------------------------------------------

describe("a change of the language against a person deleted meanwhile", () => {
  it("answers as the guard answers a deleted account (401), and writes nothing", async () => {
    const person = await seedLeaving();
    // What the guard read before the deletion committed.
    const read = { id: person, name: NAME, email: EMAIL, language: "pt-BR" };
    await self(person, []);
    const after = await personOf(person);

    const refusal = await meService.changeLanguage(read, "en").catch((err: unknown) => err);

    expect(refusal).toMatchObject({ code: "UNAUTHENTICATED", httpStatus: 401 });
    expect(await personOf(person)).toEqual(after);
    expect((await personOf(person)).language).toBeNull();
  });
});
