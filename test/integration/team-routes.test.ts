/**
 * Integration test — an organization's team routes, over HTTP, for the
 * organization and for the staff:
 *
 *   /api/v1/organizations/{organization_id}/team/members                  GET, POST
 *   …/team/members/{membership_id}                                        GET, PATCH
 *   …/team/members/{membership_id}/resend, /cancel, /disable, /enable     POST
 *   …/team/me                                                             GET
 *   /api/v1/staff/organizations/{organization_id}/team/…                  (all but me)
 *
 * With every kind of caller made the real way: Bevox logins through their
 * test seam (`x-test-clerk-organization`, and `x-test-clerk-user` to pick the
 * login, honored only with TEST_AUTH_BYPASS_ENABLED=true), each with a
 * membership a case seeds; a partner's person, with an access token obtained
 * by a grant (with the partner key) and its redeem (with the embed service
 * secret); a partner key, issued at run time; and the three staff roles,
 * signed in through the staff sessions route. Clerk is not configured, so
 * every invitation is `not_sent` and nothing is linked on a first entry. No
 * key or token is written in this file; the secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organization; afterwards every team row, audit event and partner
 * row is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as PartnerService from "@/modules/partners/service.js";

import { clearTeam, seedMember, setMemberAdjustments } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// The author of the partner changes these tests make.
const CLI = { kind: "cli" } as const;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";
const STAFF_PASSWORD = "test-staff-password-not-real";

// The logins of the cases.
const OWNER_LOGIN = "test_login_owner";
const SECOND_OWNER_LOGIN = "test_login_second_owner";
const ADMIN_LOGIN = "test_login_admin";
const OPERATOR_LOGIN = "test_login_operator";
const PROFESSIONAL_LOGIN = "test_login_professional";

// Synthetic people.
const OWNER_EMAIL = "owner@example.com";
const RECEPTION_EMAIL = "reception@example.com";
const PROFESSIONAL_EMAIL = "professional@example.com";
const PARTNER_INVITEE_EMAIL = "partner-invitee@example.com";
const STAFF_INVITEE_EMAIL = "staff-invitee@example.com";
const PERSONAL = [
  OWNER_EMAIL,
  RECEPTION_EMAIL,
  PROFESSIONAL_EMAIL,
  PARTNER_INVITEE_EMAIL,
  STAFF_INVITEE_EMAIL,
  "Test Reception",
  "Test Professional",
];

type StaffRole = "admin" | "support" | "observer";

interface MemberBody {
  id: string;
  person_id: string;
  name: string;
  email: string | null;
  role: string;
  profile: { id: string; key: string | null; name: string };
  business_function: string | null;
  status: string;
  revision: number;
  login_linked: boolean;
  invitation_status: string | null;
  created_at: string;
}
interface CardBody extends MemberBody {
  phone: string | null;
  adjustments: Record<string, unknown>;
  access: { role: string; modules: string[]; hidden: string[] };
  doors: { login: boolean; partners: Array<{ partner_public_id: string; external_id: string }> };
  professional: { id: string; name: string } | null;
  invitations: Array<{ id: string; status: string; invited_by: { type: string } }>;
}
interface PageBody {
  data: MemberBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let newId: () => string;
let flushRedis: () => Promise<unknown>;
const staffTokens: Partial<Record<StaffRole, string>> = {};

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
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  // Clerk not configured: invitations are `not_sent`, nothing is linked.
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_API_BASE_URL;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
  delete process.env.PARTNER_RATE_LIMIT_PER_MINUTE;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  partners = await import("@/modules/partners/service.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const hash = await hashStaffPassword(STAFF_PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `staff-${role}@bevox.test`;
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [uuidv7(), email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: STAFF_PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    staffTokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await pool.query(`DELETE FROM professionals`);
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

async function seedOrganization(): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo',
             'BRL','pt-BR','active')`,
    [id],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A login's active membership in the organization, with the role; returns the membership id. */
async function seedLogin(
  organizationId: string,
  role: string,
  clerkUserId: string,
  email: string | null = null,
): Promise<string> {
  const member = await seedMember(pool, { organizationId, role, clerkUserId, email });
  return member.membershipId;
}

const teamUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/team${path}`;
const staffTeamUrl = (organizationId: string, path = "") =>
  `/api/v1/staff/organizations/${organizationId}/team${path}`;

const asLogin = (organizationId: string, clerkUserId: string) => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const asStaff = (role: StaffRole) => bearer(staffTokens[role]!);
const idem = () => ({ "idempotency-key": `test-${newId()}` });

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

/** An organization write, with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return call(method, url, { ...headers, ...idem() }, payload ?? {});
}

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): ErrorBody["error"] {
  return (res.json() as ErrorBody).error;
}

async function auditOf(organizationId: string) {
  const res = await pool.query<{
    action: string;
    entity_type: string;
    entity_id: string | null;
    actor_type: string;
    reason_text: string | null;
    before_json: Record<string, unknown> | null;
    after_json: Record<string, unknown> | null;
  }>(
    `SELECT action, entity_type, entity_id, actor_type, reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

interface PartnerSetup {
  partnerId: string;
  key: string;
}

async function partnerOwning(organizationId: string): Promise<PartnerSetup> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  await partners.linkOrganization(partner.id, organizationId, CLI);
  return { partnerId: partner.id, key: issued.key };
}

/** A person of the partner, with an access token obtained by a grant and its redeem. */
async function personToken(
  p: PartnerSetup,
  organizationId: string,
  role: string,
  modules: string[],
): Promise<string> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: `person-${role}`, name: "Test Partner Person", role },
    modules,
    delivery: "direct",
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await call("POST", "/api/v1/embed/grants/redeem", bearer(EMBED_SERVICE_SECRET), {
    code,
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  return (redeem.json() as { access_token: string }).access_token;
}

/** An organization with its owner's login; returns both ids. */
async function withOwner(): Promise<{ org: string; owner: string }> {
  const org = await seedOrganization();
  const owner = await seedLogin(org, "owner", OWNER_LOGIN, OWNER_EMAIL);
  return { org, owner };
}

async function card(org: string, id: string, headers: Record<string, string>): Promise<CardBody> {
  return bodyOf<CardBody>(await call("GET", teamUrl(org, `/members/${id}`), headers));
}

// ----- The owner's day -----

describe("the owner manages the team", () => {
  it("lists, opens a card, invites, changes, disables and enables", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);

    // The list: the owner alone.
    const first = bodyOf<PageBody>(await call("GET", teamUrl(org, "/members"), ownerH));
    expect(first.data.map((m) => m.id)).toEqual([owner]);
    expect(first.data[0]).toMatchObject({
      role: "owner",
      status: "active",
      login_linked: true,
      profile: { key: "owner" },
      revision: 1,
    });

    // The owner's card.
    const own = await card(org, owner, ownerH);
    expect(own.access.modules).toContain("team");
    expect(own.doors).toEqual({ login: true, partners: [] });
    expect(own.professional).toBeNull();

    // Invites a reception person and a professional: `invited`, `not_sent`.
    const reception = bodyOf<CardBody>(
      await write("POST", teamUrl(org, "/members"), ownerH, {
        name: "Test Reception",
        email: RECEPTION_EMAIL,
        profile: "reception",
        business_function: "Front desk",
      }),
      201,
    );
    expect(reception).toMatchObject({
      status: "invited",
      role: "operator",
      business_function: "Front desk",
      invitation_status: "not_sent",
      login_linked: false,
    });
    expect(reception.invitations).toHaveLength(1);
    expect(reception.invitations[0]!.invited_by).toEqual({ type: "user", id: owner });

    const professional = bodyOf<CardBody>(
      await write("POST", teamUrl(org, "/members"), ownerH, {
        name: "Test Professional",
        email: PROFESSIONAL_EMAIL,
        profile: "professional",
      }),
      201,
    );
    expect(professional.role).toBe("professional_viewer");

    // The filters: by status, by a prefix of the name, never by e-mail.
    const invited = bodyOf<PageBody>(
      await call("GET", teamUrl(org, "/members?status=invited"), ownerH),
    );
    expect(invited.data.map((m) => m.id).sort()).toEqual([reception.id, professional.id].sort());
    const byName = bodyOf<PageBody>(
      await call("GET", teamUrl(org, "/members?q=test%20rec"), ownerH),
    );
    expect(byName.data.map((m) => m.id)).toEqual([reception.id]);
    const byEmail = bodyOf<PageBody>(
      await call("GET", teamUrl(org, "/members?q=reception"), ownerH),
    );
    expect(byEmail.data).toEqual([]);

    // Changes a profile and a business function: the revision goes up.
    const patched = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${reception.id}`), ownerH, {
        base_revision: reception.revision,
        profile: "admin",
        business_function: "Manager",
      }),
    );
    expect(patched).toMatchObject({
      role: "admin",
      profile: { key: "admin" },
      business_function: "Manager",
      revision: reception.revision + 1,
    });
    // A stale revision: 409 with the current one, nothing written.
    const stale = await write("PATCH", teamUrl(org, `/members/${reception.id}`), ownerH, {
      base_revision: reception.revision,
      business_function: "Other",
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale)).toMatchObject({
      code: "TEAM_VERSION_CONFLICT",
      details: { current_revision: patched.revision },
    });
    // A change that changes nothing writes nothing.
    const same = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${reception.id}`), ownerH, {
        base_revision: patched.revision,
        business_function: "Manager",
      }),
    );
    expect(same.revision).toBe(patched.revision);

    // An invited membership is cancelled, not disabled.
    const notInvited = await write(
      "POST",
      teamUrl(org, `/members/${reception.id}/disable`),
      ownerH,
      {
        base_revision: patched.revision,
      },
    );
    expect(notInvited.statusCode).toBe(409);
    expect(errorOf(notInvited).details).toMatchObject({ reason: "not_invited" });

    // An active admin is disabled and enabled again.
    const adminId = await seedLogin(org, "admin", ADMIN_LOGIN);
    const disabled = bodyOf<CardBody>(
      await write("POST", teamUrl(org, `/members/${adminId}/disable`), ownerH, {
        base_revision: 1,
      }),
    );
    expect(disabled).toMatchObject({ status: "disabled", revision: 2 });
    // The disabled login is refused at once.
    const refused = await call("GET", teamUrl(org, "/me"), asLogin(org, ADMIN_LOGIN));
    expect(refused.statusCode).toBe(403);
    const enabled = bodyOf<CardBody>(
      await write("POST", teamUrl(org, `/members/${adminId}/enable`), ownerH, { base_revision: 2 }),
    );
    expect(enabled).toMatchObject({ status: "active", revision: 3 });

    // Resend and cancel an invitation.
    const resent = bodyOf<CardBody>(
      await write("POST", teamUrl(org, `/members/${professional.id}/resend`), ownerH),
    );
    expect(resent.invitations).toHaveLength(2);
    const cancelled = await write(
      "POST",
      teamUrl(org, `/members/${professional.id}/cancel`),
      ownerH,
    );
    expect(bodyOf(cancelled)).toEqual({ cancelled: true });
    expect(
      (await call("GET", teamUrl(org, `/members/${professional.id}`), ownerH)).statusCode,
    ).toBe(404);

    // The audit trail: ids and the values of the access only.
    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "team.member_invited",
      "team.member_invited",
      "team.member_updated",
      "team.member_disabled",
      "team.member_enabled",
      "team.invitation_resent",
      "team.invitation_cancelled",
    ]);
    for (const row of audit) {
      expect(row.entity_type).toBe("membership");
      expect(row.entity_id).not.toBeNull();
    }
    expect(audit[2]!.before_json).toMatchObject({
      role: "operator",
      business_function: "Front desk",
    });
    expect(audit[2]!.after_json).toMatchObject({ role: "admin", business_function: "Manager" });
    const text = JSON.stringify(audit);
    for (const personal of PERSONAL) expect(text).not.toContain(personal);
  });

  it("another organization's membership is 404, the same as one that does not exist", async () => {
    const { org } = await withOwner();
    const other = await seedOrganization();
    const stranger = await seedMember(pool, {
      organizationId: other,
      role: "operator",
      clerkUserId: null,
    });
    const ownerH = asLogin(org, OWNER_LOGIN);
    for (const id of [stranger.membershipId, newId()]) {
      const read = await call("GET", teamUrl(org, `/members/${id}`), ownerH);
      expect(read.statusCode).toBe(404);
      const disable = await write("POST", teamUrl(org, `/members/${id}/disable`), ownerH, {
        base_revision: 1,
      });
      expect(disable.statusCode).toBe(404);
    }
  });
});

// ----- The rules -----

describe("the rules of the team", () => {
  it("the last owner is neither disabled nor demoted; with a second owner it is", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const second = await seedLogin(org, "owner", SECOND_OWNER_LOGIN);
    await pool.query(`UPDATE memberships SET status = 'disabled' WHERE id = $1`, [second]);

    // The owner alone is active: not demoted by the second (disabled) one, and not disabled.
    const demote = await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
      base_revision: 1,
      profile: "admin",
    });
    expect(demote.statusCode).toBe(409);
    expect(errorOf(demote).details).toMatchObject({ reason: "last_owner" });

    // Enabling the second owner makes room: the first may now be demoted.
    bodyOf(
      await write("POST", teamUrl(org, `/members/${second}/enable`), ownerH, { base_revision: 1 }),
    );
    const demoted = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
        base_revision: 1,
        profile: "admin",
      }),
    );
    expect(demoted.role).toBe("admin");

    // The second is now the last: the partner key cannot disable it either.
    const p = await partnerOwning(org);
    const last = await write("POST", teamUrl(org, `/members/${second}/disable`), bearer(p.key), {
      base_revision: 2,
    });
    expect(last.statusCode).toBe(409);
    expect(errorOf(last).details).toMatchObject({ reason: "last_owner" });
  });

  it("an admin cannot touch the owner nor give the role owner (owner_only)", async () => {
    const { org, owner } = await withOwner();
    const operator = await seedLogin(org, "operator", OPERATOR_LOGIN);
    await seedLogin(org, "admin", ADMIN_LOGIN);
    const adminH = asLogin(org, ADMIN_LOGIN);
    for (const res of [
      await write("POST", teamUrl(org, `/members/${owner}/disable`), adminH, { base_revision: 1 }),
      await write("PATCH", teamUrl(org, `/members/${owner}`), adminH, {
        base_revision: 1,
        business_function: "Boss",
      }),
      await write("PATCH", teamUrl(org, `/members/${operator}`), adminH, {
        base_revision: 1,
        profile: "owner",
      }),
      await write("POST", teamUrl(org, "/members"), adminH, {
        name: "Test Reception",
        email: RECEPTION_EMAIL,
        profile: "owner",
      }),
    ]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject({
        code: "TEAM_INVALID_STATE",
        details: { reason: "owner_only" },
      });
    }
    // The rest it manages.
    const changed = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${operator}`), adminH, {
        base_revision: 1,
        business_function: "Desk",
      }),
    );
    expect(changed.business_function).toBe("Desk");
  });

  it("nobody disables themselves", async () => {
    const { org, owner } = await withOwner();
    await seedLogin(org, "owner", SECOND_OWNER_LOGIN);
    const res = await write(
      "POST",
      teamUrl(org, `/members/${owner}/disable`),
      asLogin(org, OWNER_LOGIN),
      {
        base_revision: 1,
      },
    );
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).details).toMatchObject({ reason: "self" });
  });
});

// ----- Roles, modules and me -----

describe("an owner always has the team module", () => {
  const OWNER_NEEDS_TEAM = { code: "TEAM_INVALID_STATE", details: { reason: "owner_needs_team" } };

  it("the sole owner cannot take the module from itself, and still manages the team", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);

    const refused = await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
      base_revision: 1,
      adjustments: { remove_modules: ["team"] },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused)).toMatchObject(OWNER_NEEDS_TEAM);
    expect(errorOf(refused).details).toEqual({ reason: "owner_needs_team", membership_id: owner });
    expect(refused.body).not.toContain(OWNER_EMAIL);

    // Nothing was written, and the team is still reached.
    expect((await call("GET", teamUrl(org, "/members"), ownerH)).statusCode).toBe(200);
    const after = await card(org, owner, ownerH);
    expect(after).toMatchObject({ revision: 1, adjustments: {}, role: "owner" });
    expect(after.access.modules).toContain("team");
    expect(await auditOf(org)).toEqual([]);

    // Hiding the module's parts is not taking the module.
    const hidden = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
        base_revision: 1,
        adjustments: { hide: ["team.profiles", "team.agenda"] },
      }),
    );
    expect(hidden.access.modules).toContain("team");
    expect(hidden.access.hidden).toEqual(["team.profiles", "team.agenda"]);
    expect((await call("GET", teamUrl(org, "/members"), ownerH)).statusCode).toBe(200);
  });

  it("no author does it to an owner: another owner, the partner key, staff", async () => {
    const { org, owner } = await withOwner();
    await seedLogin(org, "owner", SECOND_OWNER_LOGIN);
    const p = await partnerOwning(org);
    const body = { base_revision: 1, adjustments: { remove_modules: ["team"] } };

    const byOwner = await write(
      "PATCH",
      teamUrl(org, `/members/${owner}`),
      asLogin(org, SECOND_OWNER_LOGIN),
      body,
    );
    const byKey = await write("PATCH", teamUrl(org, `/members/${owner}`), bearer(p.key), body);
    const byStaff = await call("PATCH", staffTeamUrl(org, `/members/${owner}`), asStaff("admin"), {
      ...body,
      reason: "Asked by the client",
    });
    for (const res of [byOwner, byKey, byStaff]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject(OWNER_NEEDS_TEAM);
    }
    expect((await card(org, owner, asLogin(org, OWNER_LOGIN))).revision).toBe(1);
    // Linking the organization to the partner is the only event there is.
    expect((await auditOf(org)).filter((a) => a.action.includes("team."))).toEqual([]);
  });

  it("nobody becomes an owner without it: by adjustment, by invitation, or raised later", async () => {
    const { org } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const p = await partnerOwning(org);
    const reception = await seedLogin(org, "operator", OPERATOR_LOGIN);

    // The reception profile has no team module: the role owner alone is refused.
    const raised = await write("PATCH", teamUrl(org, `/members/${reception}`), ownerH, {
      base_revision: 1,
      adjustments: { role: "owner" },
    });
    expect(raised.statusCode, raised.body).toBe(409);
    expect(errorOf(raised)).toMatchObject(OWNER_NEEDS_TEAM);
    // With the module in the same adjustments it is an owner that reaches the team.
    const withTeam = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${reception}`), ownerH, {
        base_revision: 1,
        adjustments: { role: "owner", add_modules: ["team"] },
      }),
    );
    expect(withTeam.role).toBe("owner");
    expect(withTeam.access.modules).toContain("team");

    // An invitation as an owner whose adjustments take the module out.
    const invitation = {
      name: "Test Invitee",
      profile: "owner",
      adjustments: { remove_modules: ["team"] },
    };
    const byOwner = await write("POST", teamUrl(org, "/members"), ownerH, {
      ...invitation,
      email: RECEPTION_EMAIL,
    });
    const byKey = await write("POST", teamUrl(org, "/members"), bearer(p.key), {
      ...invitation,
      email: PARTNER_INVITEE_EMAIL,
    });
    const byStaff = await call("POST", staffTeamUrl(org, "/members"), asStaff("admin"), {
      ...invitation,
      email: STAFF_INVITEE_EMAIL,
      reason: "Asked by the client",
    });
    for (const res of [byOwner, byKey, byStaff]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject(OWNER_NEEDS_TEAM);
      for (const personal of PERSONAL) expect(res.body).not.toContain(personal);
    }
    const memberships = await pool.query(
      `SELECT 1 FROM memberships WHERE organization_id = $1 AND status = 'invited'`,
      [org],
    );
    expect(memberships.rows).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM membership_invitations`)).rows).toEqual([]);
  });

  it("a card stored that way before is not blocked in its other writes, and is repaired", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const second = await seedLogin(org, "owner", SECOND_OWNER_LOGIN);
    // As a write before this rule could leave it.
    await setMemberAdjustments(pool, owner, { remove_modules: ["team"] });
    const locked = await call("GET", teamUrl(org, "/members"), ownerH);
    expect(locked.statusCode).toBe(403);
    expect(errorOf(locked).details).toEqual({ module: "team" });

    // A write that leaves its access alone goes through.
    const renamed = bodyOf<CardBody>(
      await call("PATCH", staffTeamUrl(org, `/members/${owner}`), asStaff("admin"), {
        base_revision: 1,
        business_function: "Founder",
        reason: "Asked by the client",
      }),
    );
    expect(renamed).toMatchObject({ business_function: "Founder", revision: 2, role: "owner" });
    expect(renamed.access.modules).not.toContain("team");
    const secondH = asLogin(org, SECOND_OWNER_LOGIN);
    bodyOf(
      await write("POST", teamUrl(org, `/members/${owner}/disable`), secondH, { base_revision: 2 }),
    );
    bodyOf(
      await write("POST", teamUrl(org, `/members/${owner}/enable`), secondH, { base_revision: 3 }),
    );

    // Writing its access into the same state again is refused.
    const again = await write("PATCH", teamUrl(org, `/members/${owner}`), secondH, {
      base_revision: 4,
      adjustments: { remove_modules: ["team", "faq"] },
    });
    expect(again.statusCode, again.body).toBe(409);
    expect(errorOf(again)).toMatchObject(OWNER_NEEDS_TEAM);

    // The repair goes, and the owner manages the team again.
    const repaired = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${owner}`), secondH, {
        base_revision: 4,
        adjustments: {},
      }),
    );
    expect(repaired.access.modules).toContain("team");
    expect((await call("GET", teamUrl(org, "/members"), ownerH)).statusCode).toBe(200);
    expect(second).toBeTruthy();
  });
});

describe("who reaches the team", () => {
  it("an operator is refused the list and reads its own me", async () => {
    const { org } = await withOwner();
    const operator = await seedLogin(org, "operator", OPERATOR_LOGIN);
    const h = asLogin(org, OPERATOR_LOGIN);
    const list = await call("GET", teamUrl(org, "/members"), h);
    expect(list.statusCode).toBe(403);
    expect(errorOf(list).details).toEqual({ required_role: "admin" });
    const me = bodyOf<{ member: MemberBody; access: CardBody["access"] }>(
      await call("GET", teamUrl(org, "/me"), h),
    );
    expect(me.member.id).toBe(operator);
    expect(me.access.role).toBe("operator");
    expect(me.access.modules).not.toContain("team");
  });

  it("a professional reads its me without the team module", async () => {
    const { org } = await withOwner();
    const professional = await seedLogin(org, "professional_viewer", PROFESSIONAL_LOGIN);
    const me = bodyOf<{ member: MemberBody; access: CardBody["access"] }>(
      await call("GET", teamUrl(org, "/me"), asLogin(org, PROFESSIONAL_LOGIN)),
    );
    expect(me.member).toMatchObject({ id: professional, role: "professional_viewer" });
    expect(me.access.modules).toEqual(["agenda", "diagnostic"]);
  });

  it("an admin whose module the owner took out is refused, naming it, until it is given back", async () => {
    const { org } = await withOwner();
    const admin = await seedLogin(org, "admin", ADMIN_LOGIN);
    const ownerH = asLogin(org, OWNER_LOGIN);
    const adminH = asLogin(org, ADMIN_LOGIN);
    expect((await call("GET", teamUrl(org, "/members"), adminH)).statusCode).toBe(200);

    const without = bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${admin}`), ownerH, {
        base_revision: 1,
        adjustments: { remove_modules: ["team"] },
      }),
    );
    const list = await call("GET", teamUrl(org, "/members"), adminH);
    expect(list.statusCode, list.body).toBe(403);
    expect(errorOf(list)).toMatchObject({ code: "FORBIDDEN" });
    expect(errorOf(list).details).toEqual({ module: "team" });
    const invite = await write("POST", teamUrl(org, "/members"), adminH, {
      name: "Test Reception",
      email: RECEPTION_EMAIL,
      profile: "reception",
    });
    expect(invite.statusCode, invite.body).toBe(403);
    expect(errorOf(invite).details).toEqual({ module: "team" });
    // Its me needs no module, and shows the access the guard judged by.
    const me = bodyOf<{ access: CardBody["access"] }>(
      await call("GET", teamUrl(org, "/me"), adminH),
    );
    expect(me.access).toMatchObject({
      role: "admin",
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
      ],
    });

    bodyOf<CardBody>(
      await write("PATCH", teamUrl(org, `/members/${admin}`), ownerH, {
        base_revision: without.revision,
        adjustments: {},
      }),
    );
    expect((await call("GET", teamUrl(org, "/members"), adminH)).statusCode).toBe(200);
  });

  it("the partner key invites; it has no me", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    const invited = bodyOf<CardBody>(
      await write("POST", teamUrl(org, "/members"), bearer(p.key), {
        name: "Test Invitee",
        email: PARTNER_INVITEE_EMAIL,
        profile: "admin",
      }),
      201,
    );
    expect(invited.invitations[0]!.invited_by).toEqual({ type: "partner", id: p.partnerId });
    const me = await call("GET", teamUrl(org, "/me"), bearer(p.key));
    expect(me.statusCode).toBe(403);
  });

  it("a partner's person without the team module is refused, naming it; with it, it lists", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    const withoutTeam = await personToken(p, org, "admin", ["faq"]);
    const refused = await call("GET", teamUrl(org, "/members"), bearer(withoutTeam));
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused).details).toEqual({ module: "team" });
    // Its me needs no module, and shows the access crossed with the request.
    const me = bodyOf<{ access: CardBody["access"] }>(
      await call("GET", teamUrl(org, "/me"), bearer(withoutTeam)),
    );
    expect(me.access).toMatchObject({ role: "admin", modules: ["faq"] });

    const withTeam = await personToken(p, org, "admin", ["faq", "team"]);
    const list = bodyOf<PageBody>(await call("GET", teamUrl(org, "/members"), bearer(withTeam)));
    expect(list.pagination.total).toBeGreaterThanOrEqual(2);
    // The person's card shows the partner's door.
    const person = list.data.find((m) => m.name === "Test Partner Person")!;
    const personCard = await card(org, person.id, bearer(withTeam));
    expect(personCard.doors.login).toBe(false);
    expect(personCard.doors.partners).toHaveLength(1);
    expect(personCard.doors.partners[0]!.external_id).toBe("person-admin");
  });
});

// ----- The staff -----

describe("the staff mount", () => {
  it("staff admin invites and changes the owner, with its reason", async () => {
    const { org, owner } = await withOwner();
    await seedLogin(org, "owner", SECOND_OWNER_LOGIN);
    const invited = bodyOf<CardBody>(
      await call("POST", staffTeamUrl(org, "/members"), asStaff("admin"), {
        name: "Test Invitee",
        email: STAFF_INVITEE_EMAIL,
        profile: "reception",
        reason: "Asked by the client",
      }),
      201,
    );
    expect(invited.status).toBe("invited");
    const changed = bodyOf<CardBody>(
      await call("PATCH", staffTeamUrl(org, `/members/${owner}`), asStaff("admin"), {
        base_revision: 1,
        business_function: "Founder",
        reason: "Asked by the client",
      }),
    );
    expect(changed.business_function).toBe("Founder");
    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "staff.team.member_invited",
      "staff.team.member_updated",
    ]);
    expect(audit.every((a) => a.reason_text === "Asked by the client")).toBe(true);

    // Without a reason: 400.
    const noReason = await call("PATCH", staffTeamUrl(org, `/members/${owner}`), asStaff("admin"), {
      base_revision: 2,
      business_function: "X",
    });
    expect(noReason.statusCode).toBe(400);
  });

  it("staff support is refused on the owner, and manages the rest", async () => {
    const { org, owner } = await withOwner();
    const operator = await seedLogin(org, "operator", OPERATOR_LOGIN);
    const onOwner = await call(
      "POST",
      staffTeamUrl(org, `/members/${owner}/disable`),
      asStaff("support"),
      { base_revision: 1, reason: "Asked by the client" },
    );
    expect(onOwner.statusCode).toBe(409);
    expect(errorOf(onOwner).details).toMatchObject({ reason: "owner_only" });
    const onOperator = await call(
      "POST",
      staffTeamUrl(org, `/members/${operator}/disable`),
      asStaff("support"),
      { base_revision: 1, reason: "Asked by the client" },
    );
    expect(bodyOf<CardBody>(onOperator).status).toBe("disabled");
  });

  it("the observer reads the list and a card, and cannot write", async () => {
    const { org, owner } = await withOwner();
    const list = bodyOf<PageBody>(
      await call("GET", staffTeamUrl(org, "/members"), asStaff("observer")),
    );
    expect(list.data.map((m) => m.id)).toEqual([owner]);
    const read = await call("GET", staffTeamUrl(org, `/members/${owner}`), asStaff("observer"));
    expect(read.statusCode).toBe(200);
    const writeRes = await call(
      "PATCH",
      staffTeamUrl(org, `/members/${owner}`),
      asStaff("observer"),
      { base_revision: 1, business_function: "X", reason: "Asked by the client" },
    );
    expect(writeRes.statusCode).toBe(403);
  });

  it("me is not mounted for the staff; an unknown organization is 404", async () => {
    const { org } = await withOwner();
    expect((await call("GET", staffTeamUrl(org, "/me"), asStaff("admin"))).statusCode).toBe(404);
    expect(
      (await call("GET", staffTeamUrl(newId(), "/members"), asStaff("admin"))).statusCode,
    ).toBe(404);
  });
});

// ----- The legacy list -----

describe("GET …/users", () => {
  const usersUrl = (org: string) => `/api/v1/organizations/${org}/users`;

  it("answers as it did: one item per membership, the oldest first", async () => {
    const { org, owner } = await withOwner();
    const admin = await seedLogin(org, "admin", ADMIN_LOGIN);
    const res = await call("GET", usersUrl(org), asLogin(org, OWNER_LOGIN));
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { items: Array<Record<string, unknown>> };
    expect(body.items.map((u) => u["id"])).toEqual([owner, admin]);
    expect(Object.keys(body.items[0]!).sort()).toEqual(["email", "id", "name", "role", "status"]);
  });

  it("asks what the team's list asks: the role admin, then the module team", async () => {
    const { org } = await withOwner();
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    await seedLogin(org, "professional_viewer", PROFESSIONAL_LOGIN);
    const admin = await seedLogin(org, "admin", ADMIN_LOGIN);

    for (const login of [OPERATOR_LOGIN, PROFESSIONAL_LOGIN]) {
      const res = await call("GET", usersUrl(org), asLogin(org, login));
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN" });
      expect(errorOf(res).details).toEqual({ required_role: "admin" });
      expect(res.body).not.toContain("@example.com");
    }

    expect((await call("GET", usersUrl(org), asLogin(org, ADMIN_LOGIN))).statusCode).toBe(200);
    await setMemberAdjustments(pool, admin, { remove_modules: ["team"] });
    const refused = await call("GET", usersUrl(org), asLogin(org, ADMIN_LOGIN));
    expect(refused.statusCode, refused.body).toBe(403);
    expect(errorOf(refused).details).toEqual({ module: "team" });
  });

  it("stays a login's only: a partner's key and its person are not authenticated here", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    const person = await personToken(p, org, "admin", ["team"]);
    expect((await call("GET", teamUrl(org, "/members"), bearer(person))).statusCode).toBe(200);
    for (const token of [p.key, person]) {
      const res = await call("GET", usersUrl(org), bearer(token));
      expect(res.statusCode, res.body).toBe(401);
      expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    }
  });
});
