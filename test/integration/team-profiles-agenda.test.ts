/**
 * Integration test — an organization's access profiles, the link of a member
 * to a professional of the calendar, and the staff's search for a person,
 * over HTTP, against Postgres and Redis:
 *
 *   /api/v1/organizations/{organization_id}/team/profiles                     GET, POST
 *   …/team/profiles/{profile_id}                                              PATCH, DELETE
 *   …/team/members/{membership_id}/professional                               PUT, DELETE
 *   …/team/professionals                                                      GET
 *   /api/v1/staff/organizations/{organization_id}/team/…                      the same, for the staff
 *   /api/v1/staff/people                                                      GET
 *
 * What it covers: an owner creates a profile of the organization, gives it to
 * two people, changes its role and sees both memberships' role and revision
 * change; cannot delete it while it is used, deletes it once unused; a
 * platform profile cannot be changed nor deleted; a name taken, ignoring case;
 * a stale revision; the last owner and `owner_only` through a profile; the
 * staff's writes with a reason; the link to a professional and its refusals
 * (another organization's, already linked, the relink, the unlink); the
 * list of the organization's professionals for the link (by name, with the
 * membership each is linked to, `unlinked=true`, never an e-mail or a phone,
 * never another organization's), for the owner, a partner's person with and
 * without the `team` module and the three staff roles; the staff's search
 * by e-mail and by id across two organizations, for the three staff roles;
 * and an invitation accepted through the partner's door bumping the
 * membership's revision.
 *
 * Bevox logins come in through their test seam (`x-test-clerk-organization`
 * and `x-test-clerk-user`, honored only with TEST_AUTH_BYPASS_ENABLED=true),
 * each with a membership a case seeds; the staff signs in through the staff
 * sessions route; the partner's key is issued at run time. Clerk is not
 * configured. No key or token is written in this file; the secrets are
 * obviously fake, the people synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every team row, profile of an
 * organization, professional, audit event and partner row is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-profiles-agenda.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as PartnerService from "@/modules/partners/service.js";

import { clearTeam, seedMember } from "./helpers/team.js";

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
const OWNER_LOGIN = "test_login_profiles_owner";
const ADMIN_LOGIN = "test_login_profiles_admin";
const FIRST_LOGIN = "test_login_profiles_first";
const SECOND_LOGIN = "test_login_profiles_second";

// Synthetic people.
const OWNER_EMAIL = "profiles-owner@example.com";
const FIRST_EMAIL = "profiles-first@example.com";
const SECOND_EMAIL = "profiles-second@example.com";
const SEARCHED_EMAIL = "profiles-searched@example.com";
const INVITEE_EMAIL = "profiles-invitee@example.com";
const PERSONAL = [
  OWNER_EMAIL,
  FIRST_EMAIL,
  SECOND_EMAIL,
  SEARCHED_EMAIL,
  INVITEE_EMAIL,
  "Test Searched Person",
  "Test Invitee",
];

type StaffRole = "admin" | "support" | "observer";

interface ProfileBody {
  id: string;
  key: string | null;
  name: string;
  role: string;
  modules: Array<{ module: string; hidden: string[] }>;
  revision: number;
  membership_count: number;
  platform: boolean;
}
interface CardBody {
  id: string;
  role: string;
  status: string;
  revision: number;
  profile: { id: string; key: string | null; name: string };
  access: { role: string; modules: string[]; hidden: string[] };
  professional: { id: string; name: string } | null;
}
interface PersonBody {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  login_linked: boolean;
  memberships: Array<{
    organization_id: string;
    organization_name: string;
    membership_id: string;
    role: string;
    status: string;
    profile: { id: string; key: string | null; name: string };
    business_function: string | null;
    access: { role: string; modules: string[]; hidden: string[] };
  }>;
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
  await pool.query(`DELETE FROM access_profiles WHERE organization_id IS NOT NULL`);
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

async function seedOrganization(name = "Example Organization"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

async function seedProfessional(
  organizationId: string,
  name: string,
  contact: { email?: string; phone?: string } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, email, phone)
     VALUES ($1,$2,$3,'provider',$4,$5)`,
    [id, organizationId, name, contact.email ?? null, contact.phone ?? null],
  );
  return id;
}

async function professionalLinkOf(professionalId: string): Promise<string | null> {
  const res = await pool.query<{ membership_id: string | null }>(
    `SELECT membership_id FROM professionals WHERE id = $1`,
    [professionalId],
  );
  return res.rows[0]!.membership_id;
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

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

function call(
  method: Method,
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

/** An organization write, with a fresh Idempotency-Key (only POST and PATCH need one). */
function write(
  method: Exclude<Method, "GET">,
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return call(method, url, { ...headers, ...idem() }, payload);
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
    reason_text: string | null;
    before_json: Record<string, unknown> | null;
    after_json: Record<string, unknown> | null;
  }>(
    `SELECT action, entity_type, entity_id, reason_text, before_json, after_json
       FROM audit_events
      WHERE organization_id = $1
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** An organization with its owner's login. */
async function withOwner(name?: string): Promise<{ org: string; owner: string }> {
  const org = await seedOrganization(name);
  const owner = await seedMember(pool, {
    organizationId: org,
    role: "owner",
    clerkUserId: OWNER_LOGIN,
    email: OWNER_EMAIL,
  });
  return { org, owner: owner.membershipId };
}

async function card(org: string, id: string, headers: Record<string, string>): Promise<CardBody> {
  return bodyOf<CardBody>(await call("GET", teamUrl(org, `/members/${id}`), headers));
}

async function profiles(org: string, headers: Record<string, string>): Promise<ProfileBody[]> {
  return bodyOf<{ profiles: ProfileBody[] }>(await call("GET", teamUrl(org, "/profiles"), headers))
    .profiles;
}

const FRONT_DESK = {
  name: "Front desk",
  role: "operator",
  modules: [{ module: "faq", hidden: ["faq.import"] }],
};

// ----- Profiles -----

describe("an organization's access profiles", () => {
  it("the owner creates one, gives it to two people, changes its role: both memberships follow", async () => {
    const { org } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const first = await seedMember(pool, {
      organizationId: org,
      role: "operator",
      clerkUserId: FIRST_LOGIN,
      email: FIRST_EMAIL,
    });
    const second = await seedMember(pool, {
      organizationId: org,
      role: "operator",
      clerkUserId: SECOND_LOGIN,
      email: SECOND_EMAIL,
    });

    // The list: the four platform profiles, read only.
    const initial = await profiles(org, ownerH);
    expect(initial.map((p) => p.key)).toEqual(["owner", "admin", "reception", "professional"]);
    expect(initial.every((p) => p.platform)).toBe(true);

    // Creates a profile of the organization.
    const created = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, FRONT_DESK),
      201,
    );
    expect(created).toMatchObject({
      key: null,
      name: "Front desk",
      role: "operator",
      revision: 1,
      membership_count: 0,
      platform: false,
    });

    // Gives it to the two people.
    for (const member of [first, second]) {
      const before = await card(org, member.membershipId, ownerH);
      const after = bodyOf<CardBody>(
        await write("PATCH", teamUrl(org, `/members/${member.membershipId}`), ownerH, {
          base_revision: before.revision,
          profile: created.id,
        }),
      );
      expect(after.profile).toEqual({ id: created.id, key: null, name: "Front desk" });
      expect(after.access.hidden).toEqual(["faq.import"]);
    }
    const listed = (await profiles(org, ownerH)).find((p) => p.id === created.id)!;
    expect(listed.membership_count).toBe(2);

    // An operator is below the team's minimum: refused by the role.
    const asOperator = await call("GET", teamUrl(org, "/members"), asLogin(org, FIRST_LOGIN));
    expect(asOperator.statusCode).toBe(403);
    expect(errorOf(asOperator).details).toEqual({ required_role: "admin" });

    // Changes its role: both memberships' role and revision change.
    const revisions = await Promise.all(
      [first, second].map(async (m) => (await card(org, m.membershipId, ownerH)).revision),
    );
    const changed = bodyOf<ProfileBody>(
      await write("PATCH", teamUrl(org, `/profiles/${created.id}`), ownerH, {
        base_revision: 1,
        role: "admin",
      }),
    );
    expect(changed).toMatchObject({ role: "admin", revision: 2, membership_count: 2 });
    for (const [index, member] of [first, second].entries()) {
      const now = await card(org, member.membershipId, ownerH);
      expect(now.role).toBe("admin");
      expect(now.revision).toBe(revisions[index]! + 1);
    }
    // The role guard reads the new role at once: the role is enough now, and
    // what is missing is the module, which the profile does not give.
    const promoted = await call("GET", teamUrl(org, "/members"), asLogin(org, FIRST_LOGIN));
    expect(promoted.statusCode).toBe(403);
    expect(errorOf(promoted).details).toEqual({ module: "team" });

    // A stale revision: 409 with the current one.
    const stale = await write("PATCH", teamUrl(org, `/profiles/${created.id}`), ownerH, {
      base_revision: 1,
      name: "Desk",
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale)).toMatchObject({
      code: "TEAM_VERSION_CONFLICT",
      details: { profile_id: created.id, current_revision: 2 },
    });

    // Cannot delete it while it is used.
    const inUse = await write("DELETE", teamUrl(org, `/profiles/${created.id}`), ownerH);
    expect(inUse.statusCode).toBe(409);
    expect(errorOf(inUse).details).toMatchObject({ reason: "profile_in_use" });

    // Unused, it goes.
    for (const member of [first, second]) {
      const now = await card(org, member.membershipId, ownerH);
      bodyOf(
        await write("PATCH", teamUrl(org, `/members/${member.membershipId}`), ownerH, {
          base_revision: now.revision,
          profile: "reception",
        }),
      );
    }
    expect(bodyOf(await write("DELETE", teamUrl(org, `/profiles/${created.id}`), ownerH))).toEqual({
      deleted: true,
    });
    expect((await profiles(org, ownerH)).map((p) => p.id)).not.toContain(created.id);

    // The audit trail of the profile: ids, its own fields and counts.
    const audit = (await auditOf(org)).filter((a) => a.entity_type === "access_profile");
    expect(audit.map((a) => a.action)).toEqual([
      "team.profile_created",
      "team.profile_updated",
      "team.profile_deleted",
    ]);
    expect(audit[1]!.before_json).toMatchObject({ role: "operator" });
    expect(audit[1]!.after_json).toMatchObject({ role: "admin", memberships_recomputed: 2 });
    const text = JSON.stringify(await auditOf(org));
    for (const personal of PERSONAL) expect(text).not.toContain(personal);
  });

  it("a platform profile cannot be changed nor deleted; another organization's is 404", async () => {
    const { org } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const reception = (await profiles(org, ownerH)).find((p) => p.key === "reception")!;
    const patched = await write("PATCH", teamUrl(org, `/profiles/${reception.id}`), ownerH, {
      base_revision: reception.revision,
      name: "Desk",
    });
    expect(patched.statusCode).toBe(409);
    expect(errorOf(patched).details).toMatchObject({ reason: "platform_profile" });
    const deleted = await write("DELETE", teamUrl(org, `/profiles/${reception.id}`), ownerH);
    expect(errorOf(deleted).details).toMatchObject({ reason: "platform_profile" });

    const other = await seedOrganization("Other Organization");
    await seedMember(pool, { organizationId: other, role: "owner", clerkUserId: OWNER_LOGIN });
    const theirs = bodyOf<ProfileBody>(
      await write("POST", teamUrl(other, "/profiles"), asLogin(other, OWNER_LOGIN), FRONT_DESK),
      201,
    );
    const foreign = await write("PATCH", teamUrl(org, `/profiles/${theirs.id}`), ownerH, {
      base_revision: 1,
      name: "Mine",
    });
    expect(foreign.statusCode).toBe(404);
    expect((await profiles(org, ownerH)).map((p) => p.id)).not.toContain(theirs.id);
  });

  it("a name taken, ignoring case, is 409 name_taken; a module the role does not reach is 400", async () => {
    const { org } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    bodyOf(await write("POST", teamUrl(org, "/profiles"), ownerH, FRONT_DESK), 201);
    const again = await write("POST", teamUrl(org, "/profiles"), ownerH, {
      ...FRONT_DESK,
      name: "FRONT DESK",
    });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again).details).toMatchObject({ reason: "name_taken" });

    const other = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, { ...FRONT_DESK, name: "Desk" }),
      201,
    );
    const renamed = await write("PATCH", teamUrl(org, `/profiles/${other.id}`), ownerH, {
      base_revision: 1,
      name: "front desk",
    });
    expect(errorOf(renamed).details).toMatchObject({ reason: "name_taken" });

    const unreachable = await write("POST", teamUrl(org, "/profiles"), ownerH, {
      name: "Viewer",
      role: "professional_viewer",
      modules: [{ module: "team", hidden: [] }],
    });
    expect(unreachable.statusCode).toBe(400);
  });

  it("the last owner is not demoted through a profile; an admin does not touch an owner's", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const owners = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, {
        name: "Founders",
        role: "owner",
        modules: [{ module: "team", hidden: [] }],
      }),
      201,
    );
    const now = await card(org, owner, ownerH);
    bodyOf(
      await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
        base_revision: now.revision,
        profile: owners.id,
      }),
    );

    const demote = await write("PATCH", teamUrl(org, `/profiles/${owners.id}`), ownerH, {
      base_revision: 1,
      role: "admin",
    });
    expect(demote.statusCode).toBe(409);
    expect(errorOf(demote).details).toMatchObject({ reason: "last_owner" });
    expect((await card(org, owner, ownerH)).role).toBe("owner");

    await seedMember(pool, { organizationId: org, role: "admin", clerkUserId: ADMIN_LOGIN });
    const byAdmin = await write(
      "PATCH",
      teamUrl(org, `/profiles/${owners.id}`),
      asLogin(org, ADMIN_LOGIN),
      { base_revision: 1, name: "Partners" },
    );
    expect(byAdmin.statusCode).toBe(409);
    expect(errorOf(byAdmin).details).toMatchObject({ reason: "owner_only" });
  });

  it("an owner is not left without the team module through a profile", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const founders = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, {
        name: "Founders",
        role: "owner",
        modules: [
          { module: "faq", hidden: [] },
          { module: "team", hidden: [] },
        ],
      }),
      201,
    );
    bodyOf(
      await write("PATCH", teamUrl(org, `/members/${owner}`), ownerH, {
        base_revision: 1,
        profile: founders.id,
      }),
    );

    // The module is not taken from the profile the owner follows: by the
    // owner, nor by the staff.
    const withoutTeam = { base_revision: 1, modules: [{ module: "faq", hidden: [] }] };
    const byOwner = await write("PATCH", teamUrl(org, `/profiles/${founders.id}`), ownerH, {
      ...withoutTeam,
    });
    const byStaff = await call(
      "PATCH",
      staffTeamUrl(org, `/profiles/${founders.id}`),
      asStaff("admin"),
      { ...withoutTeam, reason: "Asked by the client" },
    );
    for (const res of [byOwner, byStaff]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(errorOf(res)).toMatchObject({ code: "TEAM_INVALID_STATE" });
      expect(errorOf(res).details).toEqual({
        reason: "owner_needs_team",
        profile_id: founders.id,
        membership_id: owner,
      });
    }
    const still = (await profiles(org, ownerH)).find((p) => p.id === founders.id)!;
    expect(still).toMatchObject({ revision: 1 });
    expect(still.modules.map((m) => m.module)).toEqual(["faq", "team"]);
    expect((await card(org, owner, ownerH)).access.modules).toContain("team");

    // Hiding the module's parts in the profile is not taking the module.
    bodyOf(
      await write("PATCH", teamUrl(org, `/profiles/${founders.id}`), ownerH, {
        base_revision: 1,
        modules: [
          { module: "faq", hidden: [] },
          { module: "team", hidden: ["team.agenda"] },
        ],
      }),
    );
    expect((await call("GET", teamUrl(org, "/members"), ownerH)).statusCode).toBe(200);

    // A profile nobody follows may be an owner's without the module; giving it
    // to somebody is what is refused.
    const silent = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, {
        name: "Silent partners",
        role: "owner",
        modules: [{ module: "faq", hidden: [] }],
      }),
      201,
    );
    const admin = await seedMember(pool, {
      organizationId: org,
      role: "admin",
      clerkUserId: ADMIN_LOGIN,
    });
    const now = await card(org, owner, ownerH);
    for (const [membershipId, revision] of [
      [owner, now.revision],
      [admin.membershipId, 1],
    ] as const) {
      const given = await write("PATCH", teamUrl(org, `/members/${membershipId}`), ownerH, {
        base_revision: revision,
        profile: silent.id,
      });
      expect(given.statusCode, given.body).toBe(409);
      expect(errorOf(given).details).toMatchObject({ reason: "owner_needs_team" });
    }

    // A profile somebody follows does not become an owner's without it.
    const managers = bodyOf<ProfileBody>(
      await write("POST", teamUrl(org, "/profiles"), ownerH, {
        name: "Managers",
        role: "admin",
        modules: [{ module: "faq", hidden: [] }],
      }),
      201,
    );
    bodyOf(
      await write("PATCH", teamUrl(org, `/members/${admin.membershipId}`), ownerH, {
        base_revision: 1,
        profile: managers.id,
      }),
    );
    const raised = await write("PATCH", teamUrl(org, `/profiles/${managers.id}`), ownerH, {
      base_revision: 1,
      role: "owner",
    });
    expect(raised.statusCode, raised.body).toBe(409);
    expect(errorOf(raised).details).toEqual({
      reason: "owner_needs_team",
      profile_id: managers.id,
      membership_id: admin.membershipId,
    });
    bodyOf(
      await write("PATCH", teamUrl(org, `/profiles/${managers.id}`), ownerH, {
        base_revision: 1,
        role: "owner",
        modules: [
          { module: "faq", hidden: [] },
          { module: "team", hidden: [] },
        ],
      }),
    );
    const raisedCard = await card(org, admin.membershipId, ownerH);
    expect(raisedCard.role).toBe("owner");
    expect(raisedCard.access.modules).toContain("team");
  });

  it("the staff: the observer reads, support writes with a reason, the observer does not", async () => {
    const { org } = await withOwner();
    const list = bodyOf<{ profiles: ProfileBody[] }>(
      await call("GET", staffTeamUrl(org, "/profiles"), asStaff("observer")),
    );
    expect(list.profiles).toHaveLength(4);

    const refused = await call("POST", staffTeamUrl(org, "/profiles"), asStaff("observer"), {
      ...FRONT_DESK,
      reason: "Asked by the client",
    });
    expect(refused.statusCode).toBe(403);
    const noReason = await call(
      "POST",
      staffTeamUrl(org, "/profiles"),
      asStaff("support"),
      FRONT_DESK,
    );
    expect(noReason.statusCode).toBe(400);

    const created = bodyOf<ProfileBody>(
      await call("POST", staffTeamUrl(org, "/profiles"), asStaff("support"), {
        ...FRONT_DESK,
        reason: "Asked by the client",
      }),
      201,
    );
    expect(
      bodyOf(
        await call("DELETE", staffTeamUrl(org, `/profiles/${created.id}`), asStaff("support"), {
          reason: "Not needed",
        }),
      ),
    ).toEqual({ deleted: true });
    const audit = await auditOf(org);
    expect(audit.map((a) => [a.action, a.reason_text])).toEqual([
      ["staff.team.profile_created", "Asked by the client"],
      ["staff.team.profile_deleted", "Not needed"],
    ]);
  });
});

// ----- The link to the calendar -----

describe("the link of a member to a professional", () => {
  it("links, refuses another organization's and one already linked, relinks and unlinks", async () => {
    const { org, owner } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const member = await seedMember(pool, {
      organizationId: org,
      role: "operator",
      clerkUserId: FIRST_LOGIN,
    });
    const doctor = await seedProfessional(org, "Test Doctor");
    const nurse = await seedProfessional(org, "Test Nurse");
    const other = await seedOrganization("Other Organization");
    const foreign = await seedProfessional(other, "Test Foreign");
    const before = await card(org, member.membershipId, ownerH);

    // Links.
    const linked = bodyOf<CardBody>(
      await call("PUT", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH, {
        professional_id: doctor,
      }),
    );
    expect(linked.professional).toEqual({ id: doctor, name: "Test Doctor" });
    // The link is the professional's: the membership's revision does not move.
    expect(linked.revision).toBe(before.revision);
    expect(await professionalLinkOf(doctor)).toBe(member.membershipId);

    // The same again: nothing written.
    bodyOf(
      await call("PUT", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH, {
        professional_id: doctor,
      }),
    );

    // Another organization's professional: 404.
    const foreignLink = await call(
      "PUT",
      teamUrl(org, `/members/${member.membershipId}/professional`),
      ownerH,
      { professional_id: foreign },
    );
    expect(foreignLink.statusCode).toBe(404);

    // A professional linked to another membership: 409.
    const taken = await call("PUT", teamUrl(org, `/members/${owner}/professional`), ownerH, {
      professional_id: doctor,
    });
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken).details).toMatchObject({
      reason: "professional_linked",
      professional_id: doctor,
    });

    // Relinks: the previous one is unlinked.
    const relinked = bodyOf<CardBody>(
      await call("PUT", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH, {
        professional_id: nurse,
      }),
    );
    expect(relinked.professional).toEqual({ id: nurse, name: "Test Nurse" });
    expect(await professionalLinkOf(doctor)).toBeNull();
    expect(await professionalLinkOf(nurse)).toBe(member.membershipId);

    // Unlinks; again, nothing to unlink.
    const unlinked = bodyOf<CardBody>(
      await call("DELETE", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH),
    );
    expect(unlinked.professional).toBeNull();
    expect(await professionalLinkOf(nurse)).toBeNull();
    bodyOf(
      await call("DELETE", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH),
    );

    const audit = (await auditOf(org)).map((a) => [a.action, a.before_json, a.after_json]);
    expect(audit).toEqual([
      [
        "team.professional_linked",
        { professional_id: null },
        expect.objectContaining({ professional_id: doctor }),
      ],
      [
        "team.professional_linked",
        { professional_id: doctor },
        expect.objectContaining({ professional_id: nurse }),
      ],
      [
        "team.professional_unlinked",
        { professional_id: nurse },
        expect.objectContaining({ professional_id: null }),
      ],
    ]);
    expect(JSON.stringify(audit)).not.toContain("Test Doctor");
  });

  it("the staff links with a reason; an admin does not change an owner's link", async () => {
    const { org, owner } = await withOwner();
    const doctor = await seedProfessional(org, "Test Doctor");
    await seedMember(pool, { organizationId: org, role: "admin", clerkUserId: ADMIN_LOGIN });
    const byAdmin = await call(
      "PUT",
      teamUrl(org, `/members/${owner}/professional`),
      asLogin(org, ADMIN_LOGIN),
      { professional_id: doctor },
    );
    expect(byAdmin.statusCode).toBe(409);
    expect(errorOf(byAdmin).details).toMatchObject({ reason: "owner_only" });

    const byStaff = bodyOf<CardBody>(
      await call("PUT", staffTeamUrl(org, `/members/${owner}/professional`), asStaff("admin"), {
        professional_id: doctor,
        reason: "Asked by the client",
      }),
    );
    expect(byStaff.professional?.id).toBe(doctor);
    const observer = await call(
      "DELETE",
      staffTeamUrl(org, `/members/${owner}/professional`),
      asStaff("observer"),
      { reason: "Asked by the client" },
    );
    expect(observer.statusCode).toBe(403);
  });
});

// ----- The professionals, for the link -----

interface ProfessionalBody {
  id: string;
  name: string;
  role_type: string;
  is_active: boolean;
  is_bookable: boolean;
  linked_membership_id: string | null;
}

// Synthetic contact of a professional: it must never appear in the list.
const PROFESSIONAL_EMAIL = "profiles-professional@example.com";
const PROFESSIONAL_PHONE = "+00 0000 0001";

async function professionalsOf(
  url: string,
  headers: Record<string, string>,
): Promise<ProfessionalBody[]> {
  return bodyOf<{ professionals: ProfessionalBody[] }>(await call("GET", url, headers))
    .professionals;
}

/** A partner owning the organization; its key. */
async function partnerKeyOwning(organizationId: string): Promise<string> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  await partners.linkOrganization(partner.id, organizationId, CLI);
  return issued.key;
}

/** The partner's person, asked with these modules: an access token, by a grant and its redeem. */
async function partnerPersonToken(
  key: string,
  organizationId: string,
  modules: string[],
): Promise<string> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(key), {
    organization_id: organizationId,
    person: { external_id: "person-admin", name: "Test Partner Person", role: "admin" },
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

/** An organization with an owner, a member, three professionals (one linked) and a foreign one. */
async function withProfessionals() {
  const { org } = await withOwner();
  const ownerH = asLogin(org, OWNER_LOGIN);
  const member = await seedMember(pool, {
    organizationId: org,
    role: "operator",
    clerkUserId: FIRST_LOGIN,
  });
  const nurse = await seedProfessional(org, "Test Nurse");
  const doctor = await seedProfessional(org, "Test Doctor", {
    email: PROFESSIONAL_EMAIL,
    phone: PROFESSIONAL_PHONE,
  });
  const assistant = await seedProfessional(org, "test assistant");
  const other = await seedOrganization("Other Organization");
  const foreign = await seedProfessional(other, "Test Foreign");
  bodyOf(
    await call("PUT", teamUrl(org, `/members/${member.membershipId}/professional`), ownerH, {
      professional_id: doctor,
    }),
  );
  return { org, other, ownerH, member: member.membershipId, nurse, doctor, assistant, foreign };
}

describe("the organization's professionals, for the link", () => {
  it("the owner lists them by name with their link, filters the unlinked, sees no contact", async () => {
    const { org, ownerH, member, nurse, doctor, assistant, foreign } = await withProfessionals();

    const res = await call("GET", teamUrl(org, "/professionals"), ownerH);
    const all = bodyOf<{ professionals: ProfessionalBody[] }>(res).professionals;
    // By name, ignoring case; another organization's never appears.
    expect(all.map((p) => p.id)).toEqual([assistant, doctor, nurse]);
    expect(all.map((p) => p.id)).not.toContain(foreign);
    expect(all.find((p) => p.id === doctor)).toEqual({
      id: doctor,
      name: "Test Doctor",
      role_type: "provider",
      is_active: true,
      is_bookable: true,
      linked_membership_id: member,
    });
    expect(all.filter((p) => p.linked_membership_id === null).map((p) => p.id)).toEqual([
      assistant,
      nurse,
    ]);
    // Never a professional's e-mail or phone.
    for (const p of all) {
      expect(Object.keys(p).sort()).toEqual([
        "id",
        "is_active",
        "is_bookable",
        "linked_membership_id",
        "name",
        "role_type",
      ]);
    }
    expect(res.body).not.toContain(PROFESSIONAL_EMAIL);
    expect(res.body).not.toContain(PROFESSIONAL_PHONE);

    // Only the unlinked ones; `false` is the whole list; another value is a 400.
    const free = await professionalsOf(teamUrl(org, "/professionals?unlinked=true"), ownerH);
    expect(free.map((p) => p.id)).toEqual([assistant, nurse]);
    const every = await professionalsOf(teamUrl(org, "/professionals?unlinked=false"), ownerH);
    expect(every.map((p) => p.id)).toEqual([assistant, doctor, nurse]);
    const bad = await call("GET", teamUrl(org, "/professionals?unlinked=yes"), ownerH);
    expect(bad.statusCode).toBe(400);

    // After an unlink, the doctor is free again.
    bodyOf(await call("DELETE", teamUrl(org, `/members/${member}/professional`), ownerH));
    const after = await professionalsOf(teamUrl(org, "/professionals?unlinked=true"), ownerH);
    expect(after.map((p) => p.id)).toEqual([assistant, doctor, nurse]);

    // A member below admin does not read it; reading writes no audit event.
    const operator = await call("GET", teamUrl(org, "/professionals"), asLogin(org, FIRST_LOGIN));
    expect(operator.statusCode).toBe(403);
    expect((await auditOf(org)).map((a) => a.action)).toEqual([
      "team.professional_linked",
      "team.professional_unlinked",
    ]);
  });

  it("a partner's person reads it with the team module, and is refused, naming it, without", async () => {
    const { org, doctor, foreign } = await withProfessionals();
    const key = await partnerKeyOwning(org);
    const withoutTeam = await partnerPersonToken(key, org, ["faq"]);
    const refused = await call("GET", teamUrl(org, "/professionals"), bearer(withoutTeam));
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused).details).toEqual({ module: "team" });

    const withTeam = await partnerPersonToken(key, org, ["faq", "team"]);
    const res = await call("GET", teamUrl(org, "/professionals"), bearer(withTeam));
    const listed = bodyOf<{ professionals: ProfessionalBody[] }>(res).professionals;
    expect(listed.map((p) => p.name)).toEqual(["test assistant", "Test Doctor", "Test Nurse"]);
    expect(listed.map((p) => p.id)).toContain(doctor);
    expect(listed.map((p) => p.id)).not.toContain(foreign);
    expect(res.body).not.toContain(PROFESSIONAL_EMAIL);
    expect(res.body).not.toContain(PROFESSIONAL_PHONE);
  });

  it("the three staff roles read it, each organization its own", async () => {
    const { org, other, member, doctor, foreign } = await withProfessionals();
    for (const role of ["admin", "support", "observer"] as const) {
      const listed = await professionalsOf(staffTeamUrl(org, "/professionals"), asStaff(role));
      expect(
        listed.map((p) => p.name),
        role,
      ).toEqual(["test assistant", "Test Doctor", "Test Nurse"]);
      expect(listed.find((p) => p.id === doctor)?.linked_membership_id, role).toBe(member);
      const free = await professionalsOf(
        staffTeamUrl(org, "/professionals?unlinked=true"),
        asStaff(role),
      );
      expect(
        free.map((p) => p.id),
        role,
      ).not.toContain(doctor);
      const theirs = await professionalsOf(staffTeamUrl(other, "/professionals"), asStaff(role));
      expect(
        theirs.map((p) => p.id),
        role,
      ).toEqual([foreign]);
    }
  });
});

// ----- The staff's search for a person -----

describe("the staff's search for a person", () => {
  it("by e-mail and by id, across two organizations, for the three staff roles", async () => {
    const a = await seedOrganization("Alpha Clinic");
    const b = await seedOrganization("Beta Clinic");
    const inA = await seedMember(pool, {
      organizationId: a,
      role: "operator",
      clerkUserId: FIRST_LOGIN,
      email: SEARCHED_EMAIL,
      name: "Test Searched Person",
    });
    const inB = await seedMember(pool, {
      organizationId: b,
      role: "admin",
      status: "invited",
      clerkUserId: FIRST_LOGIN,
      email: SEARCHED_EMAIL,
    });
    expect(inB.personId).toBe(inA.personId);

    for (const role of ["admin", "support", "observer"] as const) {
      const byEmail = bodyOf<PersonBody>(
        await call(
          "GET",
          `/api/v1/staff/people?email=${encodeURIComponent(SEARCHED_EMAIL.toUpperCase())}`,
          asStaff(role),
        ),
      );
      expect(byEmail).toMatchObject({
        id: inA.personId,
        name: "Test Searched Person",
        email: SEARCHED_EMAIL,
        phone: null,
        login_linked: true,
      });
      expect(byEmail.memberships.map((m) => [m.organization_name, m.membership_id])).toEqual([
        ["Alpha Clinic", inA.membershipId],
        ["Beta Clinic", inB.membershipId],
      ]);
      expect(byEmail.memberships[0]).toMatchObject({
        organization_id: a,
        role: "operator",
        status: "active",
        profile: { key: "reception" },
        access: { role: "operator" },
      });
      expect(byEmail.memberships[1]).toMatchObject({ role: "admin", status: "invited" });

      const byId = bodyOf<PersonBody>(
        await call("GET", `/api/v1/staff/people?person_id=${inA.personId}`, asStaff(role)),
      );
      expect(byId).toEqual(byEmail);
    }

    // A part of the address is no match; nobody: 404; both or none: 400.
    const partial = await call(
      "GET",
      `/api/v1/staff/people?email=${encodeURIComponent("searched@example.com")}`,
      asStaff("admin"),
    );
    expect(partial.statusCode).toBe(404);
    const both = await call(
      "GET",
      `/api/v1/staff/people?email=${encodeURIComponent(SEARCHED_EMAIL)}&person_id=${inA.personId}`,
      asStaff("admin"),
    );
    expect(both.statusCode).toBe(400);
    expect((await call("GET", "/api/v1/staff/people", asStaff("admin"))).statusCode).toBe(400);
    expect((await call("GET", "/api/v1/staff/people?email=x%40example.com", {})).statusCode).toBe(
      401,
    );

    // The search writes nothing.
    const events = await pool.query(`SELECT count(*)::int AS n FROM audit_events`);
    expect(events.rows[0]!.n).toBe(0);
  });
});

// ----- An invitation accepted bumps the revision -----

describe("an invitation accepted", () => {
  it("through the partner's door: the membership becomes active and its revision goes up", async () => {
    const { org } = await withOwner();
    const ownerH = asLogin(org, OWNER_LOGIN);
    const invited = bodyOf<CardBody>(
      await write("POST", teamUrl(org, "/members"), ownerH, {
        name: "Test Invitee",
        email: INVITEE_EMAIL,
        profile: "reception",
      }),
      201,
    );
    expect(invited).toMatchObject({ status: "invited", revision: 1 });

    const partner = await partners.createPartner("Example Partner", CLI);
    const issued = await partners.issueCredential(partner.id, "test key", CLI);
    await partners.linkOrganization(partner.id, org, CLI);
    const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(issued.key), {
      organization_id: org,
      person: {
        external_id: "person-invitee",
        name: "Test Invitee",
        email: INVITEE_EMAIL,
        role: "operator",
      },
      modules: ["faq"],
      delivery: "direct",
    });
    expect(grant.statusCode, grant.body).toBe(201);

    const accepted = await card(org, invited.id, ownerH);
    expect(accepted).toMatchObject({ status: "active", revision: 2 });
  });
});
