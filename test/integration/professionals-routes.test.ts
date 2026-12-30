/**
 * Integration test — an organization's professionals routes, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/professionals          GET, POST
 *   /api/v1/organizations/{organization_id}/professionals/{id}     GET, PATCH, DELETE
 *
 * With every kind of caller made the real way: Bevox logins through their
 * test seam (`x-test-clerk-organization`, and `x-test-clerk-user` to pick the
 * login, honored only with TEST_AUTH_BYPASS_ENABLED=true), each with a
 * membership a case seeds; a partner's person, with an access token obtained
 * by a grant (with the partner key) and its redeem (with the embed service
 * secret); a partner key, issued at run time; and a staff token, which these
 * routes do not take. No key or token is written in this file; the secrets
 * are obviously fake, and every person is synthetic.
 *
 * What it holds:
 *
 *  - who may do what, on every route: by role, by module and by kind of
 *    caller, and that a refused caller gets the same refusal whatever it
 *    asks about (an unknown id, another organization's, a body out of its
 *    format), with nothing written;
 *  - one organization never sees another's professionals, hours or services,
 *    and another organization's id answers exactly as one that does not
 *    exist;
 *  - the revision: a stale one is refused, several changes sent at once with
 *    one revision write once, a change that changes nothing writes nothing;
 *  - nothing is written twice: the same POST or PATCH repeated with its key;
 *  - a professional's e-mail and phone are stored and never answered, and no
 *    error, audit event or log line carries a name, an e-mail or a phone;
 *  - the others that read a professional keep working: the team's link
 *    (which does not move the revision) and the calendar's free slots.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/professionals-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as PartnerService from "@/modules/partners/service.js";

import { clearTeam, seedMember, setMemberAdjustments, setMemberStatus } from "./helpers/team.js";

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
const ADMIN_LOGIN = "test_login_admin";
const OPERATOR_LOGIN = "test_login_operator";
const VIEWER_LOGIN = "test_login_viewer";
const ADMIN_WITHOUT_MODULE_LOGIN = "test_login_admin_without_module";
const OPERATOR_WITHOUT_MODULE_LOGIN = "test_login_operator_without_module";
const DISABLED_LOGIN = "test_login_disabled";
const OUTSIDER_LOGIN = "test_login_outsider";

// A synthetic professional. None of these may leave in an error, an audit
// event or a log line; the two after the name may not leave in any answer.
const NAME = "Zelda Testprofessional";
const EMAIL = "zelda.testprofessional@example.com";
const PHONE = "+00 000 000 0001";
const BIO = "Synthetic biography of a test professional";
const OTHER_NAME = "Quentin Otherprofessional";
const OTHER_EMAIL = "quentin.otherprofessional@example.com";
const OTHER_PHONE = "+00 000 000 0002";
const PERSONAL = [NAME, EMAIL, PHONE, BIO, OTHER_NAME, OTHER_EMAIL, OTHER_PHONE];
const CONTACT = [EMAIL, PHONE, OTHER_EMAIL, OTHER_PHONE];

interface HoursDay {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start: string | null;
  break_end: string | null;
}
interface SummaryBody {
  id: string;
  organization_id: string;
  name: string;
  role_type: string;
  bio: string | null;
  is_bookable: boolean;
  can_take_handoffs: boolean;
  is_active: boolean;
  revision: number;
  hours_summary: Array<{ day_of_week: number; start_time: string | null; end_time: string | null }>;
}
interface CardBody extends Omit<SummaryBody, "hours_summary"> {
  timezone: string;
  hours: HoursDay[];
  services: Array<{ id: string; name: string; is_active: boolean }>;
}
interface ListBody {
  items: SummaryBody[];
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface StoredProfessional {
  id: string;
  organization_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role_type: string;
  bio: string | null;
  is_bookable: boolean;
  can_take_handoffs: boolean;
  is_active: boolean;
  revision: number;
  membership_id: string | null;
  updated_at: Date;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let newId: () => string;
let flushRedis: () => Promise<unknown>;
let staffToken: string;
const logLines: string[] = [];

/** Sends every line the logger writes to `logLines` instead of stdout. */
function captureLogs(log: unknown): void {
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write: (line: string) => void logLines.push(line),
  };
}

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
  // Everything the server would ever log, so that nothing personal hides at a lower level.
  process.env.LOG_LEVEL = "trace";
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
  const { __resetLoggerForTests, logger } = await import("@/shared/logger.js");
  __resetLoggerForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  // The routes log through the app's logger; the modules behind them through
  // the root logger. Both are captured.
  captureLogs(app.log);
  captureLogs(logger());

  partners = await import("@/modules/partners/service.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const email = "staff-admin@bevox.test";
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
  logLines.length = 0;
});

afterEach(async () => {
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM professional_schedules`);
  await pool.query(`DELETE FROM professional_services`);
  await pool.query(`DELETE FROM professionals`);
  await pool.query(`DELETE FROM services`);
  await pool.query(`DELETE FROM calendars`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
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

async function seedOrganization(
  timezone = "America/Sao_Paulo",
  status = "active",
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR',$3)`,
    [id, timezone, status],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A login's membership in the organization, with the role; returns the membership id. */
async function seedLogin(organizationId: string, role: string, clerkUserId: string) {
  const member = await seedMember(pool, { organizationId, role, clerkUserId });
  return member.membershipId;
}

interface SeedProfessional {
  name?: string;
  email?: string | null;
  phone?: string | null;
  bio?: string | null;
  isActive?: boolean;
  isBookable?: boolean;
}

/** A professional written straight to the table, with a contact unless told otherwise. */
async function seedProfessional(organizationId: string, over: SeedProfessional = {}) {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals
       (id, organization_id, name, email, phone, role_type, bio, is_bookable, is_active)
     VALUES ($1,$2,$3,$4,$5,'provider',$6,$7,$8)`,
    [
      id,
      organizationId,
      over.name ?? NAME,
      over.email === undefined ? EMAIL : over.email,
      over.phone === undefined ? PHONE : over.phone,
      over.bio === undefined ? null : over.bio,
      over.isBookable ?? true,
      over.isActive ?? true,
    ],
  );
  return id;
}

async function seedHours(
  organizationId: string,
  professionalId: string,
  day: number,
  start: string,
  end: string,
  pause: [string, string] | null = null,
): Promise<void> {
  await pool.query(
    `INSERT INTO professional_schedules
       (id, organization_id, professional_id, day_of_week, start_time, end_time,
        break_start, break_end)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      newId(),
      organizationId,
      professionalId,
      day,
      start,
      end,
      pause?.[0] ?? null,
      pause?.[1] ?? null,
    ],
  );
}

async function seedService(organizationId: string, name: string, isActive = true) {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
     VALUES ($1,$2,$3,30,'BRL',$4)`,
    [id, organizationId, name, isActive],
  );
  return id;
}

async function linkService(organizationId: string, professionalId: string, serviceId: string) {
  await pool.query(
    `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
     VALUES ($1,$2,$3,$4)`,
    [newId(), organizationId, professionalId, serviceId],
  );
}

async function seedCalendar(
  organizationId: string,
  timezone: string,
  createdAt: string,
  isActive = true,
) {
  const id = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone, is_active, created_at)
     VALUES ($1,$2,'Example Calendar',$3,$4,$5)`,
    [id, organizationId, timezone, isActive, createdAt],
  );
  return id;
}

async function stored(professionalId: string): Promise<StoredProfessional> {
  const res = await pool.query<StoredProfessional>(
    `SELECT id, organization_id, name, email, phone, role_type, bio, is_bookable,
            can_take_handoffs, is_active, revision, membership_id, updated_at
       FROM professionals WHERE id = $1`,
    [professionalId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!;
}

async function countProfessionals(organizationId: string): Promise<number> {
  const res = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM professionals WHERE organization_id = $1`,
    [organizationId],
  );
  return Number(res.rows[0]!.n);
}

/** The audit events about professionals, of every organization, the oldest first. */
async function auditOfProfessionals() {
  const res = await pool.query<{
    organization_id: string;
    action: string;
    entity_type: string;
    entity_id: string | null;
    actor_type: string;
    actor_id: string | null;
    reason_text: string | null;
    before_json: Record<string, unknown> | null;
    after_json: Record<string, unknown> | null;
  }>(
    `SELECT organization_id, action, entity_type, entity_id, actor_type, actor_id,
            reason_text, before_json, after_json
       FROM audit_events
      WHERE entity_type = 'professional' OR action LIKE 'professional.%'
      ORDER BY created_at, id`,
  );
  return res.rows;
}

const professionalsUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/professionals${path}`;
const teamUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/team${path}`;

type Headers = Record<string, string>;
const asLogin = (organizationId: string, clerkUserId: string): Headers => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const bearer = (value: string): Headers => ({ authorization: `Bearer ${value}` });
const idem = (): Headers => ({ "idempotency-key": `test-${newId()}` });

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

function call(
  method: Method,
  url: string,
  headers: Headers,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** A write with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  url: string,
  headers: Headers,
  payload: unknown,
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

/** An error without what differs between two requests: its request id. */
function refusalOf(res: LightMyRequestResponse) {
  const { code, message, details } = errorOf(res);
  return { status: res.statusCode, code, message, details: details ?? null };
}

/**
 * A refusal with the id its own request named taken out of it: what is left
 * must not tell an id of another organization from one nobody has.
 */
function withoutItsId(res: LightMyRequestResponse, id: string) {
  expect(res.body).toContain(id);
  return JSON.parse(JSON.stringify(refusalOf(res)).split(id).join("<the id asked>")) as unknown;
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
  tag: string,
): Promise<string> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: `person-${tag}`, name: "Test Partner Person", role },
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

/** An organization with its owner's login. */
async function withOwner(): Promise<{ org: string; owner: string; ownerH: Headers }> {
  const org = await seedOrganization();
  const owner = await seedLogin(org, "owner", OWNER_LOGIN);
  return { org, owner, ownerH: asLogin(org, OWNER_LOGIN) };
}

/** What a caller is expected to get on the reads and on the writes. */
type Outcome =
  | "allowed"
  | { status: 401 | 403 | 404; details?: Record<string, unknown> | null; code?: string };

const REQUIRES_OPERATOR: Outcome = { status: 403, details: { required_role: "operator" } };
const REQUIRES_ADMIN: Outcome = { status: 403, details: { required_role: "admin" } };
const WITHOUT_MODULE: Outcome = { status: 403, details: { module: "professionals" } };
const NO_ACCESS: Outcome = { status: 403, details: null };
const UNAUTHENTICATED: Outcome = { status: 401, code: "UNAUTHENTICATED" };
const NOT_FOUND: Outcome = { status: 404, code: "NOT_FOUND" };

function expectRefused(
  res: LightMyRequestResponse,
  outcome: Exclude<Outcome, "allowed">,
  what: string,
) {
  expect(res.statusCode, `${what}: ${res.body}`).toBe(outcome.status);
  const error = errorOf(res);
  const code = outcome.code ?? (outcome.status === 403 ? "FORBIDDEN" : undefined);
  if (code) expect(error.code, what).toBe(code);
  if (outcome.details !== undefined) expect(error.details ?? null, what).toEqual(outcome.details);
  // A refusal never says anything of a professional.
  for (const personal of PERSONAL) expect(res.body, what).not.toContain(personal);
}

/**
 * Calls the five routes as one caller and checks each answer. Every write
 * gets a professional of its own, so that what one caller did never decides
 * what the next one gets.
 */
async function exerciseEveryRoute(
  org: string,
  who: string,
  headers: Headers,
  reads: Outcome,
  writes: Outcome,
): Promise<void> {
  const target = await seedProfessional(org);
  const toPatch = await seedProfessional(org, { name: "To Change" });
  const toDeactivate = await seedProfessional(org, { name: "To Deactivate" });
  const before = await countProfessionals(org);
  const events = (await auditOfProfessionals()).length;

  const list = await call("GET", professionalsUrl(org), headers);
  const card = await call("GET", professionalsUrl(org, `/${target}`), headers);
  for (const [res, what] of [
    [list, `${who} GET list`],
    [card, `${who} GET card`],
  ] as const) {
    if (reads === "allowed") expect(res.statusCode, `${what}: ${res.body}`).toBe(200);
    else expectRefused(res, reads, what);
  }

  const created = await write("POST", professionalsUrl(org), headers, { name: "Created Here" });
  const patched = await write("PATCH", professionalsUrl(org, `/${toPatch}`), headers, {
    base_revision: 1,
    is_bookable: false,
  });
  const removed = await call("DELETE", professionalsUrl(org, `/${toDeactivate}`), headers);

  if (writes === "allowed") {
    expect(created.statusCode, `${who} POST: ${created.body}`).toBe(201);
    expect(patched.statusCode, `${who} PATCH: ${patched.body}`).toBe(200);
    expect(removed.statusCode, `${who} DELETE: ${removed.body}`).toBe(200);
    expect(await countProfessionals(org), who).toBe(before + 1);
    expect((await stored(toPatch)).is_bookable, who).toBe(false);
    expect((await stored(toDeactivate)).is_active, who).toBe(false);
    expect((await auditOfProfessionals()).length, who).toBe(events + 3);
    return;
  }
  expectRefused(created, writes, `${who} POST`);
  expectRefused(patched, writes, `${who} PATCH`);
  expectRefused(removed, writes, `${who} DELETE`);
  // Nothing was written: no row, no field, no revision, no event.
  expect(await countProfessionals(org), who).toBe(before);
  expect(await stored(toPatch), who).toMatchObject({ is_bookable: true, revision: 1 });
  expect(await stored(toDeactivate), who).toMatchObject({ is_active: true, revision: 1 });
  expect((await auditOfProfessionals()).length, who).toBe(events);
}

// ----- Who may do what -----

describe("who may do what with the professionals", () => {
  it("a login: owner and admin do everything, reception only reads, a professional reaches nothing", async () => {
    const { org, ownerH } = await withOwner();
    await seedLogin(org, "admin", ADMIN_LOGIN);
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    await seedLogin(org, "professional_viewer", VIEWER_LOGIN);

    await exerciseEveryRoute(org, "owner", ownerH, "allowed", "allowed");
    await exerciseEveryRoute(org, "admin", asLogin(org, ADMIN_LOGIN), "allowed", "allowed");
    await exerciseEveryRoute(
      org,
      "operator",
      asLogin(org, OPERATOR_LOGIN),
      "allowed",
      REQUIRES_ADMIN,
    );
    await exerciseEveryRoute(
      org,
      "professional",
      asLogin(org, VIEWER_LOGIN),
      REQUIRES_OPERATOR,
      REQUIRES_ADMIN,
    );
  });

  it("a login without the module is refused on every route, whatever its role", async () => {
    const { org } = await withOwner();
    const admin = await seedLogin(org, "admin", ADMIN_WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, admin, { remove_modules: ["professionals"] });
    const operator = await seedLogin(org, "operator", OPERATOR_WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, operator, { remove_modules: ["professionals"] });

    await exerciseEveryRoute(
      org,
      "admin without the module",
      asLogin(org, ADMIN_WITHOUT_MODULE_LOGIN),
      WITHOUT_MODULE,
      WITHOUT_MODULE,
    );
    // A login's role is judged first: below the minimum it is told the role, not the module.
    await exerciseEveryRoute(
      org,
      "operator without the module",
      asLogin(org, OPERATOR_WITHOUT_MODULE_LOGIN),
      WITHOUT_MODULE,
      REQUIRES_ADMIN,
    );
  });

  it("a partner's person: by the role and the modules of its access, never by what its token asks alone", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);

    const admin = await personToken(p, org, "admin", ["professionals"], "admin");
    await exerciseEveryRoute(org, "person admin", bearer(admin), "allowed", "allowed");

    const operator = await personToken(p, org, "operator", ["professionals"], "operator");
    await exerciseEveryRoute(org, "person operator", bearer(operator), "allowed", REQUIRES_ADMIN);

    // An admin whose partner did not ask for the module does not have it.
    const elsewhere = await personToken(p, org, "admin", ["faq", "services"], "admin-elsewhere");
    await exerciseEveryRoute(
      org,
      "person admin without the module",
      bearer(elsewhere),
      WITHOUT_MODULE,
      WITHOUT_MODULE,
    );

    // Asked for a professional: the module needs more than that role, so it is not given.
    const viewer = await personToken(
      p,
      org,
      "professional_viewer",
      ["professionals", "agenda"],
      "viewer",
    );
    await exerciseEveryRoute(org, "person viewer", bearer(viewer), WITHOUT_MODULE, WITHOUT_MODULE);
  });

  it("a partner's person loses the module at once when it is taken from its membership", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    const token = await personToken(p, org, "admin", ["professionals"], "admin-losing");
    expect((await call("GET", professionalsUrl(org), bearer(token))).statusCode).toBe(200);

    await pool.query(
      `UPDATE memberships SET adjustments = $1::jsonb
        WHERE id IN (SELECT membership_id FROM partner_people WHERE organization_id = $2)`,
      [JSON.stringify({ remove_modules: ["professionals"] }), org],
    );
    // The token still asks for the module; what is stored decides.
    await exerciseEveryRoute(
      org,
      "person whose module was removed",
      bearer(token),
      WITHOUT_MODULE,
      WITHOUT_MODULE,
    );
  });

  it("the partner key reaches every route of its own organization, and none of another's", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    await exerciseEveryRoute(org, "partner key", bearer(p.key), "allowed", "allowed");

    // Another partner's organization answers as one that does not exist.
    const theirs = await seedOrganization();
    await seedLogin(theirs, "owner", OUTSIDER_LOGIN);
    await partnerOwning(theirs);
    await exerciseEveryRoute(theirs, "another partner's key", bearer(p.key), NOT_FOUND, NOT_FOUND);
    const nobodys = newId();
    const unknown = await call("GET", professionalsUrl(nobodys), bearer(p.key));
    const foreign = await call("GET", professionalsUrl(theirs), bearer(p.key));
    expect(foreign.statusCode).toBe(404);
    expect(withoutItsId(foreign, theirs)).toEqual(withoutItsId(unknown, nobodys));

    // The key writes as the partner, with its prefix and never the key.
    const byKey = (await auditOfProfessionals()).filter((e) => e.organization_id === org);
    expect(byKey.length).toBeGreaterThan(0);
    for (const event of byKey) {
      expect(event.actor_type).toBe("partner");
      expect(event.actor_id).toBe(p.partnerId);
      expect(typeof event.after_json?.["credential_prefix"]).toBe("string");
      expect(JSON.stringify(event)).not.toContain(p.key);
    }
  });

  it("no credential, a staff token, a login of another organization and a disabled membership reach nothing", async () => {
    const { org } = await withOwner();
    const elsewhere = await seedOrganization();
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const disabled = await seedLogin(org, "owner", DISABLED_LOGIN);
    await setMemberStatus(pool, disabled, "disabled");

    await exerciseEveryRoute(org, "nobody", {}, UNAUTHENTICATED, UNAUTHENTICATED);
    await exerciseEveryRoute(
      org,
      "a staff token",
      bearer(staffToken),
      UNAUTHENTICATED,
      UNAUTHENTICATED,
    );
    await exerciseEveryRoute(
      org,
      "an owner of another organization",
      asLogin(org, OUTSIDER_LOGIN),
      NO_ACCESS,
      NO_ACCESS,
    );
    await exerciseEveryRoute(
      org,
      "a disabled owner",
      asLogin(org, DISABLED_LOGIN),
      NO_ACCESS,
      NO_ACCESS,
    );
  });

  it("a refused caller gets the same refusal whatever it asks about, and nothing is read for it", async () => {
    const { org } = await withOwner();
    const other = await seedOrganization();
    const real = await seedProfessional(org);
    const foreign = await seedProfessional(other, { name: OTHER_NAME });
    const unknown = newId();
    await seedLogin(org, "professional_viewer", VIEWER_LOGIN);
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    const admin = await seedLogin(org, "admin", ADMIN_WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, admin, { remove_modules: ["professionals"] });
    const p = await partnerOwning(org);
    const person = await personToken(p, org, "admin", ["faq"], "admin-refused");

    const refusedCallers: Array<[string, Headers]> = [
      ["a professional", asLogin(org, VIEWER_LOGIN)],
      ["reception", asLogin(org, OPERATOR_LOGIN)],
      ["an admin without the module", asLogin(org, ADMIN_WITHOUT_MODULE_LOGIN)],
      ["a partner's person without the module", bearer(person)],
    ];
    for (const [who, headers] of refusedCallers) {
      // The write of each, on the real professional and with a body in its format.
      const reference = refusalOf(
        await write("PATCH", professionalsUrl(org, `/${real}`), headers, {
          base_revision: 1,
          name: "Refused Change",
        }),
      );
      expect(reference.status, who).toBe(403);

      const attempts: Array<[string, Promise<LightMyRequestResponse>]> = [
        [
          "an unknown id",
          write("PATCH", professionalsUrl(org, `/${unknown}`), headers, {
            base_revision: 1,
            name: "Refused Change",
          }),
        ],
        [
          "another organization's id",
          write("PATCH", professionalsUrl(org, `/${foreign}`), headers, {
            base_revision: 1,
            name: "Refused Change",
          }),
        ],
        [
          "an id that is no UUID",
          write("PATCH", professionalsUrl(org, "/not-a-uuid"), headers, {
            base_revision: 1,
            name: "Refused Change",
          }),
        ],
        [
          "a body out of its format",
          write("PATCH", professionalsUrl(org, `/${real}`), headers, { bogus: true }),
        ],
        [
          "a stale revision",
          write("PATCH", professionalsUrl(org, `/${real}`), headers, {
            base_revision: 99,
            name: "Refused Change",
          }),
        ],
        [
          "no Idempotency-Key",
          call("PATCH", professionalsUrl(org, `/${real}`), headers, {
            base_revision: 1,
            name: "Refused Change",
          }),
        ],
        ["a creation out of its format", write("POST", professionalsUrl(org), headers, {})],
        ["a creation without a key", call("POST", professionalsUrl(org), headers, { name: "X" })],
        [
          "a deactivation of an unknown id",
          call("DELETE", professionalsUrl(org, `/${unknown}`), headers),
        ],
        [
          "a deactivation of another's",
          call("DELETE", professionalsUrl(org, `/${foreign}`), headers),
        ],
      ];
      for (const [what, attempt] of attempts) {
        expect(refusalOf(await attempt), `${who}: ${what}`).toEqual(reference);
      }
    }
    // The readers among them: the card of an unknown id is refused as the real one is.
    for (const [who, headers] of [refusedCallers[0]!, refusedCallers[2]!, refusedCallers[3]!]) {
      const reference = refusalOf(await call("GET", professionalsUrl(org, `/${real}`), headers));
      expect(reference.status, who).toBe(403);
      for (const id of [unknown, foreign, "not-a-uuid"]) {
        const res = await call("GET", professionalsUrl(org, `/${id}`), headers);
        expect(refusalOf(res), `${who}: ${id}`).toEqual(reference);
      }
      const filtered = await call("GET", professionalsUrl(org, "?active=perhaps"), headers);
      expect(refusalOf(filtered), who).toEqual(
        refusalOf(await call("GET", professionalsUrl(org), headers)),
      );
    }

    expect(await stored(real)).toMatchObject({ name: NAME, revision: 1, is_active: true });
    expect(await stored(foreign)).toMatchObject({ name: OTHER_NAME, revision: 1, is_active: true });
    expect(await countProfessionals(org)).toBe(1);
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("a disabled organization is closed to everyone, its owner and its partner included", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const target = await seedProfessional(org);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

    for (const headers of [ownerH, bearer(p.key)]) {
      for (const res of [
        await call("GET", professionalsUrl(org), headers),
        await call("GET", professionalsUrl(org, `/${target}`), headers),
        await write("POST", professionalsUrl(org), headers, { name: "Created Here" }),
        await write("PATCH", professionalsUrl(org, `/${target}`), headers, {
          base_revision: 1,
          is_bookable: false,
        }),
        await call("DELETE", professionalsUrl(org, `/${target}`), headers),
      ]) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
      }
    }
    expect(await stored(target)).toMatchObject({ revision: 1, is_active: true, is_bookable: true });
    expect(await countProfessionals(org)).toBe(1);
  });
});

// ----- One organization never sees another's -----

describe("one organization never sees another's professionals", () => {
  it("another organization's professional answers exactly as one that does not exist, on every route with an id", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const mine = await seedProfessional(org);
    const theirs = await seedProfessional(other, {
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: OTHER_PHONE,
    });
    const unknown = newId();
    const p = await partnerOwning(org);
    const admin = await personToken(p, org, "admin", ["professionals"], "admin-isolation");

    for (const [who, headers] of [
      ["the owner", ownerH],
      ["the partner key", bearer(p.key)],
      ["a partner's person", bearer(admin)],
    ] as const) {
      // The list holds the organization's own, and nothing of the other.
      const list = bodyOf<ListBody>(await call("GET", professionalsUrl(org), headers));
      expect(
        list.items.map((item) => item.id),
        who,
      ).toEqual([mine]);
      expect(JSON.stringify(list), who).not.toContain(OTHER_NAME);

      const answers = async (id: string) => [
        await call("GET", professionalsUrl(org, `/${id}`), headers),
        await write("PATCH", professionalsUrl(org, `/${id}`), headers, {
          base_revision: 1,
          name: "Taken Over",
          is_active: false,
        }),
        // A revision that is not the other organization's either: still not a conflict.
        await write("PATCH", professionalsUrl(org, `/${id}`), headers, {
          base_revision: 42,
          name: "Taken Over",
        }),
        await call("DELETE", professionalsUrl(org, `/${id}`), headers),
      ];
      const forTheirs = await answers(theirs);
      const forUnknown = await answers(unknown);
      for (const [index, res] of forTheirs.entries()) {
        expect(res.statusCode, `${who}: ${res.body}`).toBe(404);
        expect(errorOf(res), who).toMatchObject({
          code: "NOT_FOUND",
          details: { resource: "Professional", id: theirs },
        });
        // The same answer as for an id nobody has, but for the id each request named.
        expect(withoutItsId(res, theirs), who).toEqual(withoutItsId(forUnknown[index]!, unknown));
        for (const personal of PERSONAL) expect(res.body, who).not.toContain(personal);
      }
    }

    // The other organization's professional is as it was.
    expect(await stored(theirs)).toMatchObject({
      organization_id: other,
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: OTHER_PHONE,
      is_active: true,
      revision: 1,
    });
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("a login of two organizations gets each one's own, by the path", async () => {
    const first = await seedOrganization();
    const second = await seedOrganization();
    await seedLogin(first, "owner", OWNER_LOGIN);
    await seedLogin(second, "owner", OWNER_LOGIN);
    const inFirst = await seedProfessional(first);
    const inSecond = await seedProfessional(second, { name: OTHER_NAME });

    // The token's claim names the other organization: the path decides.
    const firstList = bodyOf<ListBody>(
      await call("GET", professionalsUrl(first), asLogin(second, OWNER_LOGIN)),
    );
    expect(firstList.items.map((item) => item.id)).toEqual([inFirst]);
    const secondList = bodyOf<ListBody>(
      await call("GET", professionalsUrl(second), asLogin(first, OWNER_LOGIN)),
    );
    expect(secondList.items.map((item) => item.id)).toEqual([inSecond]);
    const crossed = await call(
      "GET",
      professionalsUrl(first, `/${inSecond}`),
      asLogin(first, OWNER_LOGIN),
    );
    expect(crossed.statusCode).toBe(404);

    // A creation lands in the organization of the path, never in the claim's.
    const created = bodyOf<CardBody>(
      await write("POST", professionalsUrl(first), asLogin(second, OWNER_LOGIN), {
        name: "Created In First",
      }),
      201,
    );
    expect(created.organization_id).toBe(first);
    expect(await countProfessionals(first)).toBe(2);
    expect(await countProfessionals(second)).toBe(1);
  });

  it("a body cannot name an organization, a membership or a revision of its own", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const mine = await seedProfessional(org);
    for (const extra of [
      { organization_id: other },
      { membership_id: newId() },
      { revision: 7 },
      { id: newId() },
    ]) {
      const created = await write("POST", professionalsUrl(org), ownerH, { name: "X", ...extra });
      expect(created.statusCode, created.body).toBe(400);
      expect(errorOf(created).code).toBe("INVALID_INPUT");
      const patched = await write("PATCH", professionalsUrl(org, `/${mine}`), ownerH, {
        base_revision: 1,
        name: "X",
        ...extra,
      });
      expect(patched.statusCode, patched.body).toBe(400);
    }
    expect(await countProfessionals(org)).toBe(1);
    expect(await countProfessionals(other)).toBe(0);
    expect(await stored(mine)).toMatchObject({ name: NAME, organization_id: org, revision: 1 });
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("hours and services that belong to another organization are shown to nobody", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    await seedLogin(other, "owner", OUTSIDER_LOGIN);
    const otherH = asLogin(other, OUTSIDER_LOGIN);
    const mine = await seedProfessional(org);
    const theirs = await seedProfessional(other, { name: OTHER_NAME });
    const myService = await seedService(org, "Service Of Mine");
    const theirService = await seedService(other, "Service Of Theirs");

    await seedHours(org, mine, 1, "09:00", "18:00");
    await seedHours(other, theirs, 2, "10:00", "16:00");
    await linkService(org, mine, myService);
    await linkService(other, theirs, theirService);
    // Rows that name one organization and point at the other's: shown in neither.
    await seedHours(org, theirs, 5, "07:00", "08:00");
    await linkService(org, mine, theirService);
    await linkService(other, theirs, myService);

    const myCard = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${mine}`), ownerH));
    expect(myCard.hours.map((day) => day.day_of_week)).toEqual([1]);
    expect(myCard.services).toEqual([{ id: myService, name: "Service Of Mine", is_active: true }]);
    const myList = bodyOf<ListBody>(await call("GET", professionalsUrl(org), ownerH));
    expect(myList.items).toHaveLength(1);
    expect(myList.items[0]!.hours_summary.filter((day) => day.start_time !== null)).toEqual([
      { day_of_week: 1, start_time: "09:00", end_time: "18:00" },
    ]);
    expect(JSON.stringify([myCard, myList])).not.toContain("Service Of Theirs");

    const theirCard = bodyOf<CardBody>(
      await call("GET", professionalsUrl(other, `/${theirs}`), otherH),
    );
    expect(theirCard.hours.map((day) => day.day_of_week)).toEqual([2]);
    expect(theirCard.services).toEqual([
      { id: theirService, name: "Service Of Theirs", is_active: true },
    ]);
    const theirList = bodyOf<ListBody>(await call("GET", professionalsUrl(other), otherH));
    expect(theirList.items[0]!.hours_summary.filter((day) => day.start_time !== null)).toEqual([
      { day_of_week: 2, start_time: "10:00", end_time: "16:00" },
    ]);
    expect(JSON.stringify([theirCard, theirList])).not.toContain("Service Of Mine");
  });
});

// ----- The list and the card -----

describe("the list and the card", () => {
  it("lists by name ignoring case, filters by active, and gives each its seven days", async () => {
    const { org, ownerH } = await withOwner();
    const bruno = await seedProfessional(org, { name: "bruno lowercase" });
    const alice = await seedProfessional(org, { name: "Alice Uppercase" });
    const carla = await seedProfessional(org, { name: "Carla Inactive", isActive: false });
    await seedHours(org, alice, 1, "09:00", "18:00", ["12:00", "13:00"]);
    await seedHours(org, alice, 6, "08:00", "12:00");
    await seedHours(org, carla, 0, "10:00", "11:30");

    const all = bodyOf<ListBody>(await call("GET", professionalsUrl(org), ownerH));
    expect(all.items.map((item) => item.id)).toEqual([alice, bruno, carla]);
    expect(Object.keys(all.items[0]!).sort()).toEqual(
      [
        "bio",
        "can_take_handoffs",
        "hours_summary",
        "id",
        "is_active",
        "is_bookable",
        "name",
        "organization_id",
        "revision",
        "role_type",
      ].sort(),
    );
    expect(all.items[0]!.hours_summary).toEqual([
      { day_of_week: 0, start_time: null, end_time: null },
      { day_of_week: 1, start_time: "09:00", end_time: "18:00" },
      { day_of_week: 2, start_time: null, end_time: null },
      { day_of_week: 3, start_time: null, end_time: null },
      { day_of_week: 4, start_time: null, end_time: null },
      { day_of_week: 5, start_time: null, end_time: null },
      { day_of_week: 6, start_time: "08:00", end_time: "12:00" },
    ]);
    expect(all.items[1]!.hours_summary.every((day) => day.start_time === null)).toBe(true);
    expect(all.items[2]!.hours_summary[0]).toEqual({
      day_of_week: 0,
      start_time: "10:00",
      end_time: "11:30",
    });

    const active = bodyOf<ListBody>(
      await call("GET", professionalsUrl(org, "?active=true"), ownerH),
    );
    expect(active.items.map((item) => item.id)).toEqual([alice, bruno]);
    const inactive = bodyOf<ListBody>(
      await call("GET", professionalsUrl(org, "?active=false"), ownerH),
    );
    expect(inactive.items.map((item) => item.id)).toEqual([carla]);
    expect(inactive.items[0]!.hours_summary[0]!.start_time).toBe("10:00");

    const bad = await call("GET", professionalsUrl(org, "?active=yes"), ownerH);
    expect(bad.statusCode).toBe(400);
    expect(errorOf(bad).code).toBe("INVALID_INPUT");

    // An organization with no professional answers an empty list.
    const bare = await seedOrganizationWithOwner();
    const empty = bodyOf<ListBody>(
      await call("GET", professionalsUrl(bare), asLogin(bare, OWNER_LOGIN)),
    );
    expect(empty).toEqual({ items: [] });
  });

  it("the card: the fields, the hours by day with the break, and the services by name", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org, { bio: BIO });
    await seedHours(org, id, 3, "13:00", "19:00");
    await seedHours(org, id, 1, "09:00", "18:00", ["12:00", "13:00"]);
    const zumba = await seedService(org, "zumba");
    const corte = await seedService(org, "Corte", false);
    await linkService(org, id, zumba);
    await linkService(org, id, corte);

    const card = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));
    expect(card).toEqual({
      id,
      organization_id: org,
      name: NAME,
      role_type: "provider",
      bio: BIO,
      is_bookable: true,
      can_take_handoffs: false,
      is_active: true,
      revision: 1,
      timezone: "America/Sao_Paulo",
      hours: [
        {
          day_of_week: 1,
          start_time: "09:00",
          end_time: "18:00",
          break_start: "12:00",
          break_end: "13:00",
        },
        {
          day_of_week: 3,
          start_time: "13:00",
          end_time: "19:00",
          break_start: null,
          break_end: null,
        },
      ],
      services: [
        { id: corte, name: "Corte", is_active: false },
        { id: zumba, name: "zumba", is_active: true },
      ],
    });

    const notUuid = await call("GET", professionalsUrl(org, "/not-a-uuid"), ownerH);
    expect(notUuid.statusCode).toBe(400);
    expect(errorOf(notUuid).code).toBe("INVALID_INPUT");
  });

  it("the time zone is the oldest active calendar's, or the organization's while it has none", async () => {
    const org = await seedOrganization("America/Recife");
    await seedLogin(org, "owner", OWNER_LOGIN);
    const ownerH = asLogin(org, OWNER_LOGIN);
    const id = await seedProfessional(org);
    const timezone = async () =>
      bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH)).timezone;

    expect(await timezone()).toBe("America/Recife");
    // An inactive calendar is not the business's time.
    await seedCalendar(org, "Asia/Tokyo", "2026-01-01T00:00:00Z", false);
    expect(await timezone()).toBe("America/Recife");
    await seedCalendar(org, "Europe/Lisbon", "2026-03-01T00:00:00Z");
    expect(await timezone()).toBe("Europe/Lisbon");
    await seedCalendar(org, "America/Manaus", "2026-02-01T00:00:00Z");
    expect(await timezone()).toBe("America/Manaus");
    // Another organization's calendar, older than all, changes nothing here.
    await seedCalendar(await seedOrganization(), "Pacific/Auckland", "2025-01-01T00:00:00Z");
    expect(await timezone()).toBe("America/Manaus");
  });
});

/** An organization whose owner is the owner login; returns its id. */
async function seedOrganizationWithOwner(): Promise<string> {
  const org = await seedOrganization();
  await seedLogin(org, "owner", OWNER_LOGIN);
  return org;
}

// ----- Creating -----

describe("creating a professional", () => {
  it("asks only the name: a provider that receives appointments, active, at revision 1", async () => {
    const { org, owner, ownerH } = await withOwner();
    const card = bodyOf<CardBody>(
      await write("POST", professionalsUrl(org), ownerH, { name: `  ${NAME}  ` }),
      201,
    );
    expect(card).toEqual({
      id: card.id,
      organization_id: org,
      name: NAME,
      role_type: "provider",
      bio: null,
      is_bookable: true,
      can_take_handoffs: false,
      is_active: true,
      revision: 1,
      timezone: "America/Sao_Paulo",
      hours: [],
      services: [],
    });
    expect(await stored(card.id)).toMatchObject({
      organization_id: org,
      name: NAME,
      email: null,
      phone: null,
      role_type: "provider",
      revision: 1,
      membership_id: null,
    });
    // The event carries the id and who did it: nothing of the professional.
    expect(await auditOfProfessionals()).toEqual([
      {
        organization_id: org,
        action: "professional.created",
        entity_type: "professional",
        entity_id: card.id,
        actor_type: "user",
        actor_id: owner,
        reason_text: null,
        before_json: null,
        after_json: null,
      },
    ]);
    // The same card is read back.
    expect(
      bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${card.id}`), ownerH)),
    ).toEqual(card);
  });

  it("still takes what an older caller sends: the contact is stored, and answered nowhere", async () => {
    const { org, ownerH } = await withOwner();
    const res = await write("POST", professionalsUrl(org), ownerH, {
      name: NAME,
      role_type: "provider_operator",
      email: EMAIL,
      phone: PHONE,
      bio: BIO,
      is_bookable: false,
      can_take_handoffs: true,
    });
    const card = bodyOf<CardBody>(res, 201);
    expect(card).toMatchObject({
      role_type: "provider_operator",
      bio: BIO,
      is_bookable: false,
      can_take_handoffs: true,
    });
    expect(await stored(card.id)).toMatchObject({ email: EMAIL, phone: PHONE });
    for (const answer of [
      res.body,
      (await call("GET", professionalsUrl(org), ownerH)).body,
      (await call("GET", professionalsUrl(org, `/${card.id}`), ownerH)).body,
    ]) {
      for (const contact of CONTACT) expect(answer).not.toContain(contact);
      expect(answer).not.toMatch(/"(email|phone)"/);
    }
  });

  it("the same creation sent twice with its key creates one professional", async () => {
    const { org, ownerH } = await withOwner();
    const headers = { ...ownerH, ...idem() };
    const first = await call("POST", professionalsUrl(org), headers, { name: NAME, email: EMAIL });
    const second = await call("POST", professionalsUrl(org), headers, { name: NAME, email: EMAIL });
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    expect(first.headers["idempotent-replay"]).toBeUndefined();
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await countProfessionals(org)).toBe(1);
    expect(await auditOfProfessionals()).toHaveLength(1);

    // The same key in another organization is another request: it creates there.
    const other = await seedOrganizationWithOwner();
    const elsewhere = await call(
      "POST",
      professionalsUrl(other),
      { ...asLogin(other, OWNER_LOGIN), "idempotency-key": headers["idempotency-key"]! },
      { name: NAME },
    );
    expect(elsewhere.statusCode, elsewhere.body).toBe(201);
    expect(elsewhere.headers["idempotent-replay"]).toBeUndefined();
    expect((elsewhere.json() as CardBody).organization_id).toBe(other);
    expect(await countProfessionals(org)).toBe(1);
    expect(await countProfessionals(other)).toBe(1);
  });

  it("refuses a creation without its key or out of its format, and creates nothing", async () => {
    const { org, ownerH } = await withOwner();
    const withoutKey = await call("POST", professionalsUrl(org), ownerH, { name: NAME });
    expect(withoutKey.statusCode).toBe(400);
    expect(errorOf(withoutKey).code).toBe("INVALID_INPUT");
    for (const body of [
      {},
      { name: "   " },
      { name: "x".repeat(201) },
      { name: NAME, role_type: "owner" },
      { name: NAME, email: "zelda.testprofessional@" },
      { name: NAME, phone: "0".repeat(41) },
      { name: NAME, is_active: false },
      { name: NAME, unknown_field: 1 },
    ]) {
      const res = await write("POST", professionalsUrl(org), ownerH, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      // What was sent is not repeated in the refusal.
      expect(res.body).not.toContain("zelda.testprofessional@");
      expect(res.body).not.toContain(NAME);
    }
    expect(await countProfessionals(org)).toBe(0);
    expect(await auditOfProfessionals()).toEqual([]);
  });
});

// ----- Changing -----

describe("changing a professional", () => {
  it("writes the fields sent with the revision read, and names them in the event without a value", async () => {
    const { org, owner, ownerH } = await withOwner();
    const id = await seedProfessional(org, { bio: BIO });

    const res = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
      base_revision: 1,
      name: OTHER_NAME,
      is_bookable: false,
      role_type: "provider_operator",
      email: OTHER_EMAIL,
      phone: null,
      bio: null,
      can_take_handoffs: true,
      // Sent as it is stored: not a change.
      is_active: true,
    });
    const card = bodyOf<CardBody>(res);
    expect(card).toMatchObject({
      id,
      name: OTHER_NAME,
      is_bookable: false,
      is_active: true,
      role_type: "provider_operator",
      bio: null,
      can_take_handoffs: true,
      revision: 2,
    });
    for (const contact of CONTACT) expect(res.body).not.toContain(contact);
    expect(await stored(id)).toMatchObject({
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: null,
      role_type: "provider_operator",
      bio: null,
      is_bookable: false,
      can_take_handoffs: true,
      is_active: true,
      revision: 2,
    });
    expect(await auditOfProfessionals()).toEqual([
      {
        organization_id: org,
        action: "professional.updated",
        entity_type: "professional",
        entity_id: id,
        actor_type: "user",
        actor_id: owner,
        reason_text: null,
        before_json: null,
        after_json: {
          fields: [
            "name",
            "is_bookable",
            "role_type",
            "email",
            "phone",
            "bio",
            "can_take_handoffs",
          ],
        },
      },
    ]);
  });

  it("a stale revision is refused with the current one, and nothing is written", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    bodyOf(
      await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
        base_revision: 1,
        is_bookable: false,
      }),
    );
    const before = await stored(id);

    for (const baseRevision of [1, 3, 99]) {
      const stale = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
        base_revision: baseRevision,
        name: OTHER_NAME,
        email: OTHER_EMAIL,
      });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(errorOf(stale)).toMatchObject({
        code: "PROFESSIONAL_VERSION_CONFLICT",
        details: { professional_id: id, current_revision: 2 },
      });
      expect(Object.keys(errorOf(stale).details!).sort()).toEqual([
        "current_revision",
        "professional_id",
      ]);
      for (const personal of PERSONAL) expect(stale.body).not.toContain(personal);
    }
    // A stale revision is refused even when the change would change nothing.
    const staleSame = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
      base_revision: 1,
      name: NAME,
    });
    expect(staleSame.statusCode).toBe(409);

    expect(await stored(id)).toEqual(before);
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("a change that changes nothing writes nothing: no revision, no event, the same card", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org, { bio: BIO });
    const before = await stored(id);
    const card = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));

    const same = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
      base_revision: 1,
      name: `  ${NAME} `,
      email: EMAIL,
      phone: PHONE,
      bio: BIO,
      is_active: true,
      is_bookable: true,
      role_type: "provider",
      can_take_handoffs: false,
    });
    expect(bodyOf<CardBody>(same)).toEqual(card);
    expect(await stored(id)).toEqual(before);
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("the same change sent twice with its key writes once", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const headers = { ...ownerH, ...idem() };
    const body = { base_revision: 1, name: OTHER_NAME };

    const first = await call("PATCH", professionalsUrl(org, `/${id}`), headers, body);
    const second = await call("PATCH", professionalsUrl(org, `/${id}`), headers, body);
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await stored(id)).toMatchObject({ name: OTHER_NAME, revision: 2 });
    expect(await auditOfProfessionals()).toHaveLength(1);

    // Sent again as a new request, the revision it read is no longer the current one.
    const again = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, body);
    expect(again.statusCode).toBe(409);
    expect(await stored(id)).toMatchObject({ revision: 2 });
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("several changes sent at once with one revision: one is written, the others are refused", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const id = await seedProfessional(org);

    const names = [
      "First Writer",
      "Second Writer",
      "Third Writer",
      "Fourth Writer",
      "Fifth Writer",
    ];
    const answers = await Promise.all(
      names.map((name, index) =>
        write(
          "PATCH",
          professionalsUrl(org, `/${id}`),
          // Two kinds of caller race here, not one person with itself.
          index % 2 === 0 ? ownerH : bearer(p.key),
          { base_revision: 1, name },
        ),
      ),
    );
    const written = answers.filter((res) => res.statusCode === 200);
    const refused = answers.filter((res) => res.statusCode === 409);
    expect(written).toHaveLength(1);
    expect(refused).toHaveLength(names.length - 1);
    for (const res of refused) {
      expect(errorOf(res)).toMatchObject({
        code: "PROFESSIONAL_VERSION_CONFLICT",
        details: { professional_id: id, current_revision: 2 },
      });
    }
    const winner = (written[0]!.json() as CardBody).name;
    expect(names).toContain(winner);
    expect(await stored(id)).toMatchObject({ name: winner, revision: 2 });
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("the same change sent at once twice with one key still writes once", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const headers = { ...ownerH, ...idem() };
    const body = { base_revision: 1, is_bookable: false };

    const answers = await Promise.all([
      call("PATCH", professionalsUrl(org, `/${id}`), headers, body),
      call("PATCH", professionalsUrl(org, `/${id}`), headers, body),
    ]);
    // Whichever way the two met, the revision moved once and one event was written.
    expect(answers.map((res) => res.statusCode).sort()).not.toContain(500);
    expect(answers.some((res) => res.statusCode === 200)).toBe(true);
    expect(await stored(id)).toMatchObject({ is_bookable: false, revision: 2 });
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("refuses a change without its key, with nothing to change or out of its format", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const withoutKey = await call("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
      base_revision: 1,
      name: OTHER_NAME,
    });
    expect(withoutKey.statusCode).toBe(400);
    for (const body of [
      {},
      { base_revision: 1 },
      { name: OTHER_NAME },
      { base_revision: 0, name: OTHER_NAME },
      { base_revision: "1", name: OTHER_NAME },
      { base_revision: 1, name: "" },
      { base_revision: 1, name: null },
      { base_revision: 1, email: "quentin.otherprofessional@" },
      { base_revision: 1, role_type: "admin" },
      { base_revision: 1, unknown_field: true },
    ]) {
      const res = await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      expect(res.body).not.toContain("quentin.otherprofessional@");
      expect(res.body).not.toContain(OTHER_NAME);
    }
    expect(await stored(id)).toMatchObject({ name: NAME, revision: 1 });
    expect(await auditOfProfessionals()).toEqual([]);
  });
});

// ----- Deactivating -----

describe("deactivating a professional", () => {
  it("takes no revision, writes once, and nothing on one already inactive", async () => {
    const { org, owner, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    // Somebody else changed it meanwhile: a deactivation does not care.
    bodyOf(
      await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
        base_revision: 1,
        is_bookable: false,
      }),
    );

    const first = await call("DELETE", professionalsUrl(org, `/${id}`), ownerH);
    expect(bodyOf(first)).toEqual({ ok: true });
    const afterFirst = await stored(id);
    expect(afterFirst).toMatchObject({ is_active: false, revision: 3, is_bookable: false });

    const second = await call("DELETE", professionalsUrl(org, `/${id}`), ownerH);
    expect(bodyOf(second)).toEqual({ ok: true });
    expect(await stored(id)).toEqual(afterFirst);

    const events = await auditOfProfessionals();
    expect(events.map((e) => [e.action, e.after_json])).toEqual([
      ["professional.updated", { fields: ["is_bookable"] }],
      ["professional.updated", { fields: ["is_active"] }],
    ]);
    expect(events[1]).toMatchObject({ entity_id: id, actor_type: "user", actor_id: owner });

    // Nothing is deleted: it is still read, and comes back with a change.
    const card = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));
    expect(card).toMatchObject({ is_active: false, revision: 3 });
    const back = bodyOf<CardBody>(
      await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
        base_revision: 3,
        is_active: true,
      }),
    );
    expect(back).toMatchObject({ is_active: true, revision: 4 });
  });

  it("several deactivations sent at once write once", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => call("DELETE", professionalsUrl(org, `/${id}`), ownerH)),
    );
    for (const res of answers) expect(bodyOf(res)).toEqual({ ok: true });
    expect(await stored(id)).toMatchObject({ is_active: false, revision: 2 });
    expect(await auditOfProfessionals()).toHaveLength(1);
  });
});

// ----- The others that read a professional -----

describe("the others that read a professional keep working", () => {
  it("the team's link does not move the revision: an edit read before it still goes through", async () => {
    const { org, owner, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const read = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));
    expect(read.revision).toBe(1);

    // Somebody of the team links the professional to a person, then to nobody, then again.
    const link = () =>
      call("PUT", teamUrl(org, `/members/${owner}/professional`), ownerH, { professional_id: id });
    const linked = bodyOf<{ professional: { id: string; name: string } | null }>(await link());
    expect(linked.professional).toEqual({ id, name: NAME });
    expect(await stored(id)).toMatchObject({ membership_id: owner, revision: 1 });
    bodyOf(await call("DELETE", teamUrl(org, `/members/${owner}/professional`), ownerH, {}));
    expect(await stored(id)).toMatchObject({ membership_id: null, revision: 1 });
    bodyOf(await link());

    // The card shows nothing of the link, so the revision read before is still the one.
    const card = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));
    expect(card).toEqual(read);
    const changed = bodyOf<CardBody>(
      await write("PATCH", professionalsUrl(org, `/${id}`), ownerH, {
        base_revision: read.revision,
        name: OTHER_NAME,
      }),
    );
    expect(changed).toMatchObject({ name: OTHER_NAME, revision: 2 });

    // A change and a deactivation here leave the link as the team made it.
    bodyOf(await call("DELETE", professionalsUrl(org, `/${id}`), ownerH));
    expect(await stored(id)).toMatchObject({ membership_id: owner, is_active: false, revision: 3 });

    // The team still reads it: its card and its list, with the name as it is now.
    const member = bodyOf<{ professional: { id: string; name: string } | null }>(
      await call("GET", teamUrl(org, `/members/${owner}`), ownerH),
    );
    expect(member.professional).toEqual({ id, name: OTHER_NAME });
    const forLink = bodyOf<{
      professionals: Array<{ id: string; is_active: boolean; linked_membership_id: string | null }>;
    }>(await call("GET", teamUrl(org, "/professionals"), ownerH));
    expect(forLink.professionals).toEqual([
      expect.objectContaining({ id, is_active: false, linked_membership_id: owner }),
    ]);
  });

  it("the calendar offers a professional created here once it has hours, and not one deactivated or out of the agenda", async () => {
    const { org, ownerH } = await withOwner();
    const calendar = await seedCalendar(org, "America/Sao_Paulo", "2026-01-01T00:00:00Z");
    const service = await seedService(org, "Example Service");
    const created = bodyOf<CardBody>(
      await write("POST", professionalsUrl(org), ownerH, { name: NAME }),
      201,
    );
    const day = (offset: number) => {
      const date = new Date();
      date.setUTCDate(date.getUTCDate() + offset);
      return date.toISOString().slice(0, 10);
    };
    /** The professionals the free slots of the next days offer. */
    const offered = async () => {
      const res = await call(
        "GET",
        `/api/v1/organizations/${org}/calendars/${calendar}/availability?service_id=${service}&date_from=${day(2)}&date_to=${day(8)}`,
        ownerH,
      );
      const body = bodyOf<{
        days: Array<{ slots: Array<{ available_members: Array<{ professional_id: string }> }> }>;
      }>(res);
      return new Set(
        body.days.flatMap((d) =>
          d.slots.flatMap((slot) => slot.available_members.map((member) => member.professional_id)),
        ),
      );
    };

    // No hours yet: the agenda offers no slot with it.
    expect((await offered()).has(created.id)).toBe(false);
    for (let weekday = 0; weekday <= 6; weekday++) {
      await seedHours(org, created.id, weekday, "08:00", "20:00");
    }
    expect((await offered()).has(created.id)).toBe(true);
    // The list's line now shows the week the calendar reads.
    const line = bodyOf<ListBody>(await call("GET", professionalsUrl(org), ownerH)).items[0]!;
    expect(
      line.hours_summary.every((d) => d.start_time === "08:00" && d.end_time === "20:00"),
    ).toBe(true);

    const outOfAgenda = bodyOf<CardBody>(
      await write("PATCH", professionalsUrl(org, `/${created.id}`), ownerH, {
        base_revision: created.revision,
        is_bookable: false,
      }),
    );
    expect((await offered()).has(created.id)).toBe(false);
    bodyOf(
      await write("PATCH", professionalsUrl(org, `/${created.id}`), ownerH, {
        base_revision: outOfAgenda.revision,
        is_bookable: true,
      }),
    );
    expect((await offered()).has(created.id)).toBe(true);
    bodyOf(await call("DELETE", professionalsUrl(org, `/${created.id}`), ownerH));
    expect((await offered()).has(created.id)).toBe(false);
  });
});

// ----- Personal data -----

describe("a professional's personal data", () => {
  it("no answer carries the e-mail or the phone, and no error, event or log line a name, an e-mail or a phone", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const foreign = await seedProfessional(other, {
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: OTHER_PHONE,
    });
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    const p = await partnerOwning(org);
    const person = await personToken(p, org, "admin", ["professionals"], "admin-privacy");
    logLines.length = 0;

    const answers: LightMyRequestResponse[] = [];
    const errorsSeen: LightMyRequestResponse[] = [];
    const created = await write("POST", professionalsUrl(org), ownerH, {
      name: NAME,
      email: EMAIL,
      phone: PHONE,
      bio: BIO,
    });
    const card = bodyOf<CardBody>(created, 201);
    answers.push(created);
    for (const headers of [ownerH, asLogin(org, OPERATOR_LOGIN), bearer(p.key), bearer(person)]) {
      answers.push(await call("GET", professionalsUrl(org), headers));
      answers.push(await call("GET", professionalsUrl(org, "?active=true"), headers));
      answers.push(await call("GET", professionalsUrl(org, `/${card.id}`), headers));
    }
    answers.push(
      await write("PATCH", professionalsUrl(org, `/${card.id}`), bearer(person), {
        base_revision: 1,
        email: OTHER_EMAIL,
        phone: OTHER_PHONE,
      }),
    );
    answers.push(
      await write("PATCH", professionalsUrl(org, `/${card.id}`), bearer(p.key), {
        base_revision: 2,
        name: OTHER_NAME,
        email: null,
      }),
    );
    answers.push(await call("DELETE", professionalsUrl(org, `/${card.id}`), ownerH));
    for (const res of answers) expect(res.statusCode, res.body).toBeLessThan(300);

    // The refusals a screen meets: stale, unknown, another's, forbidden, out of format.
    errorsSeen.push(
      await write("PATCH", professionalsUrl(org, `/${card.id}`), ownerH, {
        base_revision: 1,
        name: NAME,
        email: EMAIL,
        phone: PHONE,
      }),
      await call("GET", professionalsUrl(org, `/${foreign}`), ownerH),
      await write("PATCH", professionalsUrl(org, `/${foreign}`), ownerH, {
        base_revision: 1,
        name: NAME,
        email: EMAIL,
      }),
      await write("POST", professionalsUrl(org), asLogin(org, OPERATOR_LOGIN), {
        name: NAME,
        email: EMAIL,
        phone: PHONE,
      }),
      await write("POST", professionalsUrl(org), ownerH, { name: NAME, email: `${EMAIL}@` }),
      await write("POST", professionalsUrl(org), ownerH, { name: NAME, phone: PHONE.repeat(4) }),
      await call("POST", professionalsUrl(org), ownerH, { name: NAME, email: EMAIL }),
    );
    expect(errorsSeen.map((res) => res.statusCode)).toEqual([409, 404, 404, 403, 400, 400, 400]);

    // The contact was stored all along.
    expect(await stored(card.id)).toMatchObject({
      email: null,
      phone: OTHER_PHONE,
      name: OTHER_NAME,
    });

    for (const res of answers) {
      for (const contact of CONTACT) expect(res.body).not.toContain(contact);
      expect(res.body).not.toMatch(/"(email|phone)"/);
    }
    for (const res of errorsSeen) {
      for (const personal of PERSONAL) expect(res.body, res.body).not.toContain(personal);
    }

    const events = await auditOfProfessionals();
    expect(events.map((e) => e.action)).toEqual([
      "professional.created",
      "professional.updated",
      "professional.updated",
      "professional.updated",
    ]);
    expect(events.map((e) => e.after_json?.["fields"] ?? null)).toEqual([
      null,
      ["email", "phone"],
      ["name", "email"],
      ["is_active"],
    ]);
    const recorded = JSON.stringify(events);
    for (const personal of PERSONAL) expect(recorded).not.toContain(personal);

    // Every line the server wrote while all of this happened, at its most talkative level.
    expect(logLines.length).toBeGreaterThan(0);
    const logged = logLines.join("\n");
    expect(logged).toContain(card.id);
    for (const personal of PERSONAL) expect(logged).not.toContain(personal);
  });
});
