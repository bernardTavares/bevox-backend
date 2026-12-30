/**
 * Integration test — invitations to an organization's team through Clerk, and
 * linking a login to its person by its verified e-mail, against a real
 * Postgres and Redis, with Clerk replaced by a local `node:http` server:
 *
 *  - staff creates an organization with an owner: an `invited` membership
 *    with the platform profile `owner`, a `sent` row, and one request to
 *    Clerk with the redirect and only the membership id in the metadata;
 *  - the redirect carries the id of the invitation's own organization: the
 *    owner at creation, the team's route and its resend, in two
 *    organizations;
 *  - the owner's login, which the database does not know yet, calls a route
 *    of the organization that invited it: the backend asks Clerk for the
 *    user, finds the verified primary e-mail, links the login, and that
 *    entry accepts the invitation of that organization (the membership
 *    active, the invitation accepted, the audit event), and the route
 *    answers 200;
 *  - the same person invited in a second organization through the service
 *    (the command line's function) becomes active there at the next request
 *    in it, and not before;
 *  - a person invited through the team's route enters and is an active
 *    member with the invitation's profile and adjustments; whoever invited
 *    cannot make it one;
 *  - an unverified primary e-mail links nothing, and Clerk is asked once per
 *    login for a while (the lookup is remembered);
 *  - cancel and resend;
 *  - Clerk not configured: the row `not_sent`, the membership invited;
 *  - Clerk failing (500, and a timeout): the row `failed` with the code, the
 *    creation still succeeds, and a resend sends it;
 *  - the partner's repeated creation (same `external_id`) invites nobody;
 *  - the webhook links a login by its verified primary e-mail and accepts no
 *    invitation, drops a repeated delivery by `svix-id`; a deleted login is
 *    its person's account deleted: the memberships that were active end, an
 *    invitation not accepted yet is cancelled, and what identifies the
 *    person is erased; the same e-mail in a new account is a new person,
 *    which links to nothing of the old one and comes in only by a new
 *    invitation.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. The fake Clerk
 * listens on 127.0.0.1 on a port of its own and records every request; it
 * answers as Clerk's documentation says. The Bevox login comes through its
 * test seam (`x-test-clerk-user`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true). Every key and secret is obviously fake and
 * every value synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-invitations.test.ts
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { Webhook } from "svix";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as ClerkClientModule from "@/modules/team/clerk-client.js";
import type * as Invitations from "@/modules/team/invitations.js";
import type * as PartnersService from "@/modules/partners/service.js";

import { clearTeam } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake values.
const CLERK_KEY = "sk_test_fake_key_not_real";
const REDIRECT = "https://console.example.com/sign-up";
const STAFF_PASSWORD = "correct horse battery staple";
const WEBHOOK_SECRET = `whsec_${Buffer.from("test-webhook-secret-not-a-real-one-00").toString("base64")}`;
const CLI = { kind: "cli" } as const;

const OWNER_EMAIL = "owner.invited@example.com";
const OWNER_LOGIN = "user_test_owner_login";

const CREATE_BODY = {
  name: "Example Clinic",
  niche: "clinic",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

// ----- The fake Clerk -----

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

/** How the fake Clerk answers the invitation calls. */
let clerkMode: "ok" | "fail500" | "hang" = "ok";
const recorded: RecordedRequest[] = [];
/** The users the fake Clerk knows, by login id. */
const clerkUsers = new Map<string, Record<string, unknown>>();
const hanging = new Set<ServerResponse>();
let invitationSeq = 0;
let clerkServer: Server;
let clerkBaseUrl = "";

function clerkUser(id: string, email: string, status = "verified"): Record<string, unknown> {
  return {
    object: "user",
    id,
    first_name: "Example",
    last_name: "Person",
    primary_email_address_id: `idn_${id}`,
    email_addresses: [
      {
        id: `idn_${id}`,
        object: "email_address",
        email_address: email,
        verification: { status, strategy: "ticket" },
      },
    ],
    public_metadata: {},
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length === 0 ? null : (JSON.parse(raw) as Record<string, unknown>);
}

async function handleClerk(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? "").split("?")[0]!;
  const body = await readBody(req);
  recorded.push({
    method: req.method ?? "",
    path,
    authorization: req.headers.authorization,
    body,
  });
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

  if (clerkMode === "hang") {
    hanging.add(res);
    return;
  }
  if (clerkMode === "fail500") {
    send(res, 500, { errors: [{ code: "internal_clerk_error" }] });
    return;
  }

  if (req.method === "POST" && path === "/v1/invitations") {
    invitationSeq += 1;
    const id = `inv_test_${invitationSeq}`;
    send(res, 200, {
      object: "invitation",
      id,
      email_address: body?.["email_address"],
      public_metadata: body?.["public_metadata"] ?? {},
      revoked: false,
      status: "pending",
      url: `https://accounts.example.com/sign-up?__clerk_ticket=${id}`,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    return;
  }
  const revoke = /^\/v1\/invitations\/([^/]+)\/revoke$/.exec(path);
  if (req.method === "POST" && revoke) {
    send(res, 200, { object: "invitation", id: revoke[1], revoked: true, status: "revoked" });
    return;
  }
  send(res, 404, { errors: [{ code: "resource_not_found" }] });
}

/** The configured redirect with the organization's id, as Clerk must get it. */
const returnUrl = (organizationId: string) => `${REDIRECT}?organization_id=${organizationId}`;

const invitationPosts = () =>
  recorded.filter((r) => r.method === "POST" && r.path === "/v1/invitations");
const userGets = (login: string) =>
  recorded.filter((r) => r.method === "GET" && r.path === `/v1/users/${login}`);
const revokes = () => recorded.filter((r) => r.method === "POST" && r.path.endsWith("/revoke"));

// ----- The server -----

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let invitations: typeof Invitations;
let clerkClient: typeof ClerkClientModule;
let partners: typeof PartnersService;
let newId: () => string;
let flushRedis: () => Promise<unknown>;
let staffToken = "";

beforeAll(async () => {
  clerkServer = createServer((req, res) => {
    handleClerk(req, res).catch(() => send(res, 500, {}));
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
  process.env.CLERK_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.CLERK_SECRET_KEY = CLERK_KEY;
  process.env.CLERK_API_BASE_URL = clerkBaseUrl;
  process.env.CLERK_INVITE_REDIRECT_URL = REDIRECT;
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

  invitations = await import("@/modules/team/invitations.js");
  clerkClient = await import("@/modules/team/clerk-client.js");
  partners = await import("@/modules/partners/service.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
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
  recorded.length = 0;
  clerkUsers.clear();
});

afterEach(async () => {
  for (const res of hanging) res.destroy();
  hanging.clear();
  await clearTeam(pool);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM organization_settings`);
  await pool.query(`DELETE FROM organizations`);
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
  for (const res of hanging) res.destroy();
  await new Promise<void>((resolve) => clerkServer?.close(() => resolve()));
});

// ----- Helpers -----

function staffCreate(body: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/v1/staff/organizations",
    headers: { authorization: `Bearer ${staffToken}` },
    payload: { ...CREATE_BODY, reason: "Test creation", ...body },
  });
}

/** An organization route, as the login named. */
function asLogin(login: string, organizationId: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: `/api/v1/organizations/${organizationId}`,
    headers: { "x-test-clerk-user": login },
  });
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

interface MembershipState {
  id: string;
  status: string;
  role: string;
  profile_id: string;
  status_changed_by_type: string | null;
  clerk_user_id: string | null;
}

async function membershipsOf(organizationId: string): Promise<MembershipState[]> {
  const { rows } = await pool.query<MembershipState>(
    `SELECT m.id, m.status, m.role, m.profile_id, m.status_changed_by_type, p.clerk_user_id
       FROM memberships m JOIN people p ON p.id = m.person_id
      WHERE m.organization_id = $1
      ORDER BY m.created_at, m.id`,
    [organizationId],
  );
  return rows;
}

interface InvitationRow {
  id: string;
  membership_id: string;
  status: string;
  clerk_invitation_id: string | null;
  error_code: string | null;
  invited_by_type: string;
}

async function invitationsOf(membershipId: string): Promise<InvitationRow[]> {
  const { rows } = await pool.query<InvitationRow>(
    `SELECT id, membership_id, status, clerk_invitation_id, error_code, invited_by_type
       FROM membership_invitations WHERE membership_id = $1
      ORDER BY created_at, id`,
    [membershipId],
  );
  return rows;
}

async function auditActions(organizationId: string): Promise<string[]> {
  const { rows } = await pool.query<{ action: string; after_json: unknown }>(
    `SELECT action, after_json FROM audit_events
      WHERE organization_id = $1 ORDER BY created_at, id`,
    [organizationId],
  );
  // No e-mail in any audit event.
  expect(JSON.stringify(rows)).not.toContain("@example.com");
  return rows.map((r) => r.action);
}

/** The service's dependencies with another Clerk (or none). */
function depsWith(clerk: ClerkClientModule.ClerkClient | null): Invitations.InvitationDeps {
  return {
    clerk,
    redirectUrl: REDIRECT,
    now: () => new Date(),
    log: { info: () => undefined, warn: () => undefined },
  };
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

// ----- The owner at creation, and the first login -----

describe("the owner named at creation, and linking at first login", () => {
  it("staff creates with an owner: invited, sent, one request to Clerk with the redirect and the membership id", async () => {
    const res = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).not.toContain(OWNER_EMAIL);
    const organizationId = (res.json() as { id: string }).id;

    const [membership, ...others] = await membershipsOf(organizationId);
    expect(others).toEqual([]);
    expect(membership).toMatchObject({
      status: "invited",
      role: "owner",
      profile_id: "01a28651-b94f-7f5c-84ca-60fcfddfad8b",
      status_changed_by_type: "staff",
      clerk_user_id: null,
    });
    expect(await invitationsOf(membership!.id)).toEqual([
      expect.objectContaining({
        status: "sent",
        clerk_invitation_id: "inv_test_" + String(invitationSeq),
        error_code: null,
        invited_by_type: "staff",
      }),
    ]);
    expect(invitationPosts()).toHaveLength(1);
    expect(invitationPosts()[0]).toEqual({
      method: "POST",
      path: "/v1/invitations",
      authorization: `Bearer ${CLERK_KEY}`,
      body: {
        email_address: OWNER_EMAIL,
        public_metadata: { membership_id: membership!.id },
        notify: true,
        ignore_existing: true,
        redirect_url: returnUrl(organizationId),
      },
    });
    expect(await auditActions(organizationId)).toEqual([
      "staff.organization.created",
      "staff.team.member_invited",
    ]);
  });

  it("the owner's unknown login comes in: Clerk is asked, the login linked, the membership active, the route 200", async () => {
    const created = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    const organizationId = (created.json() as { id: string }).id;
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, "OWNER.Invited@example.com"));

    const res = await asLogin(OWNER_LOGIN, organizationId);
    expect(res.statusCode, res.body).toBe(200);
    expect(userGets(OWNER_LOGIN)).toHaveLength(1);
    expect(userGets(OWNER_LOGIN)[0]!.authorization).toBe(`Bearer ${CLERK_KEY}`);

    const [membership] = await membershipsOf(organizationId);
    expect(membership).toMatchObject({
      status: "active",
      status_changed_by_type: "system",
      clerk_user_id: OWNER_LOGIN,
    });
    expect((await invitationsOf(membership!.id)).map((r) => r.status)).toEqual(["accepted"]);
    expect(await auditActions(organizationId)).toContain("team.invitation_accepted");

    // The next request reads the active membership: Clerk is not asked again.
    expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(200);
    expect(userGets(OWNER_LOGIN)).toHaveLength(1);
  });

  it("the same person invited in a second organization becomes active there at the next request", async () => {
    const created = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    const first = (created.json() as { id: string }).id;
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, OWNER_EMAIL));
    expect((await asLogin(OWNER_LOGIN, first)).statusCode).toBe(200);

    const second = await seedOrganization("Example Second Clinic");
    // Before the invitation: no membership there.
    expect((await asLogin(OWNER_LOGIN, second)).statusCode).toBe(403);

    const result = await invitations.invite(
      second,
      CLI,
      { name: "Example Owner", email: OWNER_EMAIL, profileKeyOrId: "reception" },
      undefined,
      "Second clinic",
    );
    expect(result).toMatchObject({ status: "sent", resent: false });
    const [invited] = await membershipsOf(second);
    expect(invited).toMatchObject({
      id: result.membershipId,
      status: "invited",
      role: "operator",
      status_changed_by_type: "system",
      clerk_user_id: OWNER_LOGIN,
    });

    const res = await asLogin(OWNER_LOGIN, second);
    expect(res.statusCode, res.body).toBe(200);
    expect((await membershipsOf(second))[0]).toMatchObject({ status: "active" });
    expect((await invitationsOf(result.membershipId)).map((r) => r.status)).toEqual(["accepted"]);
    // The person was linked already: Clerk was asked for the user once only.
    expect(userGets(OWNER_LOGIN)).toHaveLength(1);
    expect(await auditActions(second)).toEqual(["team.member_invited", "team.invitation_accepted"]);
  });

  it("a person invited through the team's route enters: active, with the invitation's profile and adjustments", async () => {
    const created = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    const organizationId = (created.json() as { id: string }).id;
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, OWNER_EMAIL));
    expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(200);
    const team = (
      method: "GET" | "POST",
      login: string,
      path: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url: `/api/v1/organizations/${organizationId}/team${path}`,
        headers: {
          "x-test-clerk-user": login,
          ...(method === "POST" ? { "idempotency-key": `test-${newId()}` } : {}),
        },
        ...(payload === undefined ? {} : { payload }),
      });

    const invited = await team("POST", OWNER_LOGIN, "/members", {
      name: "Typed By The Owner",
      email: "invited.reception@example.com",
      profile: "reception",
      adjustments: { hide: ["faq.keywords"] },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const membershipId = (invited.json() as { id: string }).id;

    // Whoever invited cannot make the person a member: an invitation is not
    // enabled, and nothing but the person's own entry accepts it.
    const enabled = await team("POST", OWNER_LOGIN, `/members/${membershipId}/enable`, {
      base_revision: 1,
    });
    expect(enabled.statusCode, enabled.body).toBe(409);
    expect(enabled.json().error.details).toMatchObject({ reason: "not_invited" });

    const login = "user_test_reception";
    clerkUsers.set(login, clerkUser(login, "Invited.Reception@example.com"));
    const entered = await team("GET", login, "/me");
    expect(entered.statusCode, entered.body).toBe(200);
    expect(entered.json()).toMatchObject({
      member: {
        id: membershipId,
        role: "operator",
        status: "active",
        profile: { key: "reception" },
        login_linked: true,
        invitation_status: "accepted",
      },
      access: {
        role: "operator",
        modules: [
          "agenda",
          "approvals",
          "conversations",
          "customers",
          "diagnostic",
          "faq",
          "professionals",
          "services",
        ],
      },
    });
    expect((entered.json() as { access: { hidden: string[] } }).access.hidden).toContain(
      "faq.keywords",
    );
    const state = (await membershipsOf(organizationId)).find((m) => m.id === membershipId);
    expect(state).toMatchObject({
      status: "active",
      role: "operator",
      status_changed_by_type: "system",
      clerk_user_id: login,
    });
    expect((await invitationsOf(membershipId)).map((r) => r.status)).toEqual(["accepted"]);
    const actions = await auditActions(organizationId);
    expect(actions.filter((a) => a === "team.invitation_accepted")).toHaveLength(2);
    expect(actions).toContain("team.member_invited");
  });

  it("an unverified primary e-mail links nothing, and Clerk is asked once for a while", async () => {
    const created = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    const organizationId = (created.json() as { id: string }).id;
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, OWNER_EMAIL, "unverified"));

    expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(403);
    expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(403);
    expect(userGets(OWNER_LOGIN)).toHaveLength(1);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({
      status: "invited",
      clerk_user_id: null,
    });
  });

  it("a login Clerk does not know, or whose e-mail no person has, is refused", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    expect((await asLogin("user_test_unknown", organizationId)).statusCode).toBe(403);
    clerkUsers.set("user_test_stranger", clerkUser("user_test_stranger", "stranger@example.com"));
    expect((await asLogin("user_test_stranger", organizationId)).statusCode).toBe(403);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM people`);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

// ----- The return address -----

describe("the redirect carries the invitation's organization", () => {
  /** A write of the team's routes, as the login named. */
  function teamWrite(
    login: string,
    organizationId: string,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: `/api/v1/organizations/${organizationId}/team${path}`,
      headers: { "x-test-clerk-user": login, "idempotency-key": `test-${newId()}` },
      payload,
    });
  }
  const sent = () => invitationPosts().map((r) => r.body?.["redirect_url"]);

  it("the owner at creation, the route and the resend, each organization with its own id", async () => {
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, OWNER_EMAIL));
    const organizationIds: string[] = [];
    for (const name of ["Example Clinic", "Example Second Clinic"]) {
      const created = await staffCreate({
        name,
        owner: { name: "Example Owner", email: OWNER_EMAIL },
      });
      expect(created.statusCode, created.body).toBe(201);
      organizationIds.push((created.json() as { id: string }).id);
    }
    const [first, second] = organizationIds as [string, string];
    expect(first).not.toBe(second);
    expect(sent()).toEqual([returnUrl(first), returnUrl(second)]);

    for (const organizationId of [second, first]) {
      recorded.length = 0;
      expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(200);
      const invited = await teamWrite(OWNER_LOGIN, organizationId, "/members", {
        name: "Example Person",
        email: "route.person@example.com",
        profile: "reception",
      });
      expect(invited.statusCode, invited.body).toBe(201);
      expect(sent()).toEqual([returnUrl(organizationId)]);

      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM memberships WHERE organization_id = $1 AND status = 'invited'`,
        [organizationId],
      );
      expect(rows).toHaveLength(1);
      const again = await teamWrite(
        OWNER_LOGIN,
        organizationId,
        `/members/${rows[0]!.id}/resend`,
        {},
      );
      expect(again.statusCode, again.body).toBe(200);
      expect(sent()).toEqual([returnUrl(organizationId), returnUrl(organizationId)]);
    }
  });
});

// ----- Cancel and resend -----

describe("cancel and resend", () => {
  it("cancel: the membership goes, the row is revoked, Clerk revokes", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "cancel.me@example.com",
      profileKeyOrId: "admin",
    });
    const [row] = await invitationsOf(invited.membershipId);

    const result = await invitations.cancel(organizationId, invited.membershipId, CLI);
    expect(result).toEqual({ membershipId: invited.membershipId, revoked: 1, failed: [] });
    expect(await membershipsOf(organizationId)).toEqual([]);
    expect(await invitationsOf(invited.membershipId)).toEqual([
      expect.objectContaining({ status: "revoked", clerk_invitation_id: row!.clerk_invitation_id }),
    ]);
    expect(revokes().map((r) => r.path)).toEqual([
      `/v1/invitations/${row!.clerk_invitation_id}/revoke`,
    ]);
    expect(await auditActions(organizationId)).toEqual([
      "team.member_invited",
      "team.invitation_cancelled",
    ]);

    await expect(
      invitations.cancel(organizationId, invited.membershipId, CLI),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("cancel or resend of an active membership: 409 not_invited", async () => {
    const created = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    const organizationId = (created.json() as { id: string }).id;
    clerkUsers.set(OWNER_LOGIN, clerkUser(OWNER_LOGIN, OWNER_EMAIL));
    expect((await asLogin(OWNER_LOGIN, organizationId)).statusCode).toBe(200);
    const [membership] = await membershipsOf(organizationId);

    for (const action of [invitations.cancel, invitations.resend]) {
      await expect(action(organizationId, membership!.id, CLI)).rejects.toMatchObject({
        code: "TEAM_INVALID_STATE",
        details: { reason: "not_invited" },
      });
    }
    await expect(
      invitations.invite(organizationId, CLI, {
        name: "Example Owner",
        email: OWNER_EMAIL,
        profileKeyOrId: "owner",
      }),
    ).rejects.toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "already_member" } });
  });

  it("resend: the previous invitation revoked at Clerk, a new one sent on a new row", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "resend.me@example.com",
      profileKeyOrId: "professional",
    });
    const [first] = await invitationsOf(invited.membershipId);

    const again = await invitations.resend(organizationId, invited.membershipId, CLI);
    expect(again).toMatchObject({
      membershipId: invited.membershipId,
      status: "sent",
      resent: true,
    });

    const rows = await invitationsOf(invited.membershipId);
    expect(rows.map((r) => r.status)).toEqual(["revoked", "sent"]);
    expect(rows[1]!.clerk_invitation_id).not.toBe(first!.clerk_invitation_id);
    expect(revokes().map((r) => r.path)).toEqual([
      `/v1/invitations/${first!.clerk_invitation_id}/revoke`,
    ]);
    expect(invitationPosts()).toHaveLength(2);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({ status: "invited" });
  });
});

// ----- Clerk not configured, or failing -----

describe("Clerk not configured or failing", () => {
  it("not configured: the membership invited, the row not_sent, nothing sent", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    const result = await invitations.invite(
      organizationId,
      CLI,
      { name: "Example Person", email: "no.clerk@example.com", profileKeyOrId: "admin" },
      depsWith(null),
    );
    expect(result).toMatchObject({ status: "not_sent", errorCode: null });
    expect((await membershipsOf(organizationId))[0]).toMatchObject({ status: "invited" });
    expect((await invitationsOf(result.membershipId)).map((r) => r.status)).toEqual(["not_sent"]);
    expect(recorded).toEqual([]);
  });

  it("Clerk answers 500: the creation succeeds, the row failed http_5xx; a resend sends it", async () => {
    clerkMode = "fail500";
    const res = await staffCreate({ owner: { name: "Example Owner", email: OWNER_EMAIL } });
    expect(res.statusCode, res.body).toBe(201);
    const organizationId = (res.json() as { id: string }).id;
    const [membership] = await membershipsOf(organizationId);
    expect(membership).toMatchObject({ status: "invited" });
    expect(await invitationsOf(membership!.id)).toEqual([
      expect.objectContaining({
        status: "failed",
        error_code: "http_5xx",
        clerk_invitation_id: null,
      }),
    ]);

    clerkMode = "ok";
    const again = await invitations.resend(organizationId, membership!.id, CLI);
    expect(again.status).toBe("sent");
    expect((await invitationsOf(membership!.id)).map((r) => r.status)).toEqual(["failed", "sent"]);
  });

  it("Clerk does not answer: the row failed timeout, the invitation still succeeds", async () => {
    clerkMode = "hang";
    const organizationId = await seedOrganization("Example Clinic");
    const slowClerk = clerkClient.createClerkClient({
      secretKey: CLERK_KEY,
      baseUrl: clerkBaseUrl,
      timeoutMs: 300,
    });
    const result = await invitations.invite(
      organizationId,
      CLI,
      { name: "Example Person", email: "slow.clerk@example.com", profileKeyOrId: "admin" },
      depsWith(slowClerk),
    );
    expect(result).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(await invitationsOf(result.membershipId)).toEqual([
      expect.objectContaining({ status: "failed", error_code: "timeout" }),
    ]);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({ status: "invited" });
  });
});

// ----- The partner's repeated creation -----

describe("the partner's door", () => {
  it("a creation with an owner invites; the repeated creation invites nobody", async () => {
    const partner = await partners.createPartner("Example Partner", CLI);
    const { key } = await partners.issueCredential(partner.id, "test key", CLI);
    const create = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/partner/organizations",
        headers: { authorization: `Bearer ${key}` },
        payload: {
          ...CREATE_BODY,
          external_id: "ext-owner-1",
          owner: { name: "Example Owner", email: OWNER_EMAIL },
        },
      });

    const first = await create();
    expect(first.statusCode, first.body).toBe(201);
    const organizationId = (first.json() as { organization: { id: string } }).organization.id;
    expect(await membershipsOf(organizationId)).toHaveLength(1);
    expect(invitationPosts()).toHaveLength(1);

    const again = await create();
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { created: boolean }).created).toBe(false);
    expect(await membershipsOf(organizationId)).toHaveLength(1);
    expect(invitationPosts()).toHaveLength(1);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM membership_invitations`);
    expect(rows).toEqual([{ n: 1 }]);
  });
});

// ----- The webhook -----

describe("the webhook", () => {
  it("links a login by its verified primary e-mail, and drops a repeated delivery", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "webhook.person@example.com",
      profileKeyOrId: "admin",
    });

    const data = clerkUser("user_test_webhook", "webhook.person@example.com");
    const res = await signedWebhook("msg_test_link", "user.created", data);
    expect(res.statusCode, res.body).toBe(200);
    // Linked, and nothing accepted: an event of the identity provider is not
    // the person coming into the organization.
    expect((await membershipsOf(organizationId))[0]).toMatchObject({
      status: "invited",
      clerk_user_id: "user_test_webhook",
    });
    expect((await invitationsOf(invited.membershipId)).map((r) => r.status)).toEqual(["sent"]);
    expect(await auditActions(organizationId)).toEqual(["team.member_invited"]);

    // The same delivery again: 200, and nothing done.
    const again = await signedWebhook("msg_test_link", "user.created", data);
    expect(again.statusCode, again.body).toBe(200);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({ status: "invited" });

    // The person comes in: that is the acceptance, once.
    expect((await asLogin("user_test_webhook", organizationId)).statusCode).toBe(200);
    expect((await asLogin("user_test_webhook", organizationId)).statusCode).toBe(200);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({ status: "active" });
    expect((await invitationsOf(invited.membershipId)).map((r) => r.status)).toEqual(["accepted"]);
    expect(
      (await auditActions(organizationId)).filter((a) => a === "team.invitation_accepted"),
    ).toHaveLength(1);
    // The login had its person already: Clerk was never asked for it.
    expect(userGets("user_test_webhook")).toEqual([]);
  });

  it("links with the name of the event: the person's own, not the one typed with the invitation", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    await invitations.invite(organizationId, CLI, {
      name: "Typed By The Inviter",
      email: "named.person@example.com",
      profileKeyOrId: "admin",
    });
    const res = await signedWebhook("msg_test_named", "user.created", {
      ...clerkUser("user_test_named", "named.person@example.com"),
      first_name: "Real",
      last_name: "Name",
    });
    expect(res.statusCode, res.body).toBe(200);
    const { rows } = await pool.query(`SELECT name, clerk_user_id FROM people`);
    expect(rows).toEqual([{ name: "Real Name", clerk_user_id: "user_test_named" }]);
  });

  it("an unverified primary e-mail links nothing", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "unverified.person@example.com",
      profileKeyOrId: "admin",
    });
    const res = await signedWebhook(
      "msg_test_unverified",
      "user.created",
      clerkUser("user_test_unverified", "unverified.person@example.com", "unverified"),
    );
    expect(res.statusCode).toBe(200);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({
      status: "invited",
      clerk_user_id: null,
    });
  });

  it("a deleted and re-created account is not the same person: nothing links, and the old membership stays disabled", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "recreated.person@example.com",
      profileKeyOrId: "admin",
    });
    await signedWebhook(
      "msg_test_first",
      "user.created",
      clerkUser("user_test_first_account", "recreated.person@example.com"),
    );
    // The person comes in and is a member, before its account is deleted.
    expect((await asLogin("user_test_first_account", organizationId)).statusCode).toBe(200);
    await signedWebhook("msg_test_deleted", "user.deleted", { id: "user_test_first_account" });
    // The membership ended, and the deleted person keeps its login's id: it
    // is what keeps that login from being linked or made a person again.
    expect((await membershipsOf(organizationId))[0]).toMatchObject({
      status: "disabled",
      status_changed_by_type: "system",
      clerk_user_id: "user_test_first_account",
    });
    const { rows: erased } = await pool.query(
      `SELECT name, email, deletion_origin FROM people WHERE clerk_user_id = $1`,
      ["user_test_first_account"],
    );
    expect(erased).toEqual([{ name: "account_deleted", email: null, deletion_origin: "provider" }]);

    const res = await signedWebhook(
      "msg_test_recreated",
      "user.created",
      clerkUser("user_test_second_account", "recreated.person@example.com"),
    );
    expect(res.statusCode, res.body).toBe(200);
    // Nobody has that e-mail any more: the event links nothing and makes
    // nobody, and the old membership is not the new account's.
    const [membership] = await membershipsOf(organizationId);
    expect(membership).toMatchObject({
      status: "disabled",
      clerk_user_id: "user_test_first_account",
    });
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE clerk_user_id = 'user_test_second_account')::int AS linked
         FROM people`,
    );
    expect(rows).toEqual([{ n: 1, linked: 0 }]);
    expect((await asLogin("user_test_second_account", organizationId)).statusCode).toBe(403);
    expect((await asLogin("user_test_first_account", organizationId)).statusCode).toBe(403);
  });

  it("a login deleted before it accepted: the invitation is cancelled, and the same e-mail comes in only by a new one", async () => {
    const organizationId = await seedOrganization("Example Clinic");
    const invited = await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "pending.person@example.com",
      profileKeyOrId: "admin",
    });
    await signedWebhook(
      "msg_test_pending_first",
      "user.created",
      clerkUser("user_test_pending_first", "pending.person@example.com"),
    );
    recorded.length = 0;
    const deleted = await signedWebhook("msg_test_pending_deleted", "user.deleted", {
      id: "user_test_pending_first",
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    // The person never came in: its invitation is cancelled, as a cancel of
    // the team does it. The membership goes, the row stays as the record,
    // and Clerk is told.
    expect(await membershipsOf(organizationId)).toEqual([]);
    expect((await invitationsOf(invited.membershipId)).map((r) => r.status)).toEqual(["revoked"]);
    expect(revokes()).toHaveLength(1);
    const actions = await auditActions(organizationId);
    expect(actions.filter((a) => a === "team.invitation_cancelled")).toHaveLength(1);
    // Deleting an account never accepts an invitation.
    expect(actions.filter((a) => a === "team.invitation_accepted")).toEqual([]);

    // The same e-mail in a new account has no invitation waiting for it.
    clerkUsers.set(
      "user_test_pending_second",
      clerkUser("user_test_pending_second", "pending.person@example.com"),
    );
    await signedWebhook(
      "msg_test_pending_second",
      "user.created",
      clerkUser("user_test_pending_second", "pending.person@example.com"),
    );
    expect((await asLogin("user_test_pending_second", organizationId)).statusCode).toBe(403);
    expect(await membershipsOf(organizationId)).toEqual([]);

    // Whoever invited can invite the e-mail again: a new person, which the
    // new account accepts by coming in.
    await flushRedis();
    const again = await invitations.invite(organizationId, CLI, {
      name: "Example Person",
      email: "pending.person@example.com",
      profileKeyOrId: "admin",
    });
    expect(again.personId).not.toBe(invited.personId);
    expect((await asLogin("user_test_pending_second", organizationId)).statusCode).toBe(200);
    expect((await membershipsOf(organizationId))[0]).toMatchObject({
      status: "active",
      clerk_user_id: "user_test_pending_second",
    });
    expect(
      (await auditActions(organizationId)).filter((a) => a === "team.invitation_accepted"),
    ).toHaveLength(1);
  });
});
