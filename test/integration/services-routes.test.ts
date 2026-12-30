/**
 * Integration test — an organization's services routes, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/services                     GET, POST
 *   /api/v1/organizations/{organization_id}/services/{id}                GET, PATCH, DELETE
 *   /api/v1/organizations/{organization_id}/services/{id}/professionals  GET
 *
 * What it holds:
 *
 *  - who may do what, for every route of the table: by role and by module,
 *    for a Bevox login, a partner's person and a partner key, each refused
 *    before a body is checked or a service is read;
 *  - one organization never reaches another's service: its id answers
 *    exactly as one that does not exist, on every route with an id;
 *  - the revision of a change, a stale one and several sent at once;
 *  - nothing written twice: the same request repeated, a change that changes
 *    nothing, a deactivation repeated;
 *  - money: whole cents on the wire, the exact decimal in the database;
 *  - the audit trail of each write, and that no answer, error, audit event or
 *    log line carries a name where only an id belongs, nor a professional's
 *    e-mail or phone;
 *  - who else reads the services table (the free slots of the calendar, the
 *    waiting list, the AI's suggested answers) still gets what it got.
 *
 * With the three kinds of caller made the real way: Bevox logins through
 * their test seam (`x-test-clerk-organization` and `x-test-clerk-user`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true), each with a membership a
 * case seeds; a partner's person, with an access token obtained by a grant
 * (with the partner key) and its redeem (with the embed service secret); and
 * a partner key, issued at run time through the partners service. No key or
 * token is written in this file; the embed secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed. The app
 * logs at trace level into an in-memory stream, so a case can read every line.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/services-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Availability from "@/modules/calendar/availability.js";
import type * as Waitlist from "@/modules/calendar/waitlist/repository.js";
import type * as FaqRepository from "@/modules/faq/repository.js";
import type * as PartnerService from "@/modules/partners/service.js";
import type * as RouteTable from "@/modules/services/route-table.js";

import { clearTeam, seedMember, setMemberAdjustments, setMemberRole } from "./helpers/team.js";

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

// The logins of the cases.
const OWNER_LOGIN = "test_login_owner";
const ADMIN_LOGIN = "test_login_admin";
const OPERATOR_LOGIN = "test_login_operator";
const PROFESSIONAL_LOGIN = "test_login_professional";
const OUTSIDER_LOGIN = "test_login_outsider";
const LOGIN_BY_ROLE = {
  owner: OWNER_LOGIN,
  admin: ADMIN_LOGIN,
  operator: OPERATOR_LOGIN,
  professional_viewer: PROFESSIONAL_LOGIN,
} as const;
type Role = keyof typeof LOGIN_BY_ROLE;
const ROLES: readonly Role[] = ["professional_viewer", "operator", "admin", "owner"];
const reaches = (role: Role, minimum: Role) => ROLES.indexOf(role) >= ROLES.indexOf(minimum);

// Synthetic content: what must never reach a log line, an error or an audit event.
const SERVICE_NAME = "Synthetic Haircut Deluxe";
const OTHER_SERVICE_NAME = "Synthetic Massage Ninety";
const SERVICE_DESCRIPTION = "Synthetic description of the haircut";
const SERVICE_CATEGORY = "Synthetic category";
const PROFESSIONAL_NAME = "Test Professional Quartz";
const PROFESSIONAL_EMAIL = "professional.quartz@example.com";
const PROFESSIONAL_PHONE = "+5511999999999";
const NEVER_LOGGED = [
  SERVICE_NAME,
  OTHER_SERVICE_NAME,
  SERVICE_DESCRIPTION,
  SERVICE_CATEGORY,
  PROFESSIONAL_NAME,
  PROFESSIONAL_EMAIL,
  PROFESSIONAL_PHONE,
];

interface ServiceBody {
  id: string;
  organization_id: string;
  name: string;
  category: string | null;
  description: string | null;
  duration_minutes: number;
  price_cents: number | null;
  price_amount: string | null;
  currency: string;
  max_concurrent: number;
  requires_prepayment: boolean;
  requires_human_approval: boolean;
  is_active: boolean;
  revision: number;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface AuditRow {
  action: string;
  entity_type: string;
  entity_id: string | null;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}
interface StoredService {
  id: string;
  name: string;
  price: string | null;
  currency: string;
  is_active: boolean;
  revision: number;
  allow_waitlist: boolean;
  buffer_before_minutes: number | null;
  updated_at: string;
}

type Route = (typeof RouteTable.SERVICE_ROUTES)[number];
type Method = "GET" | "POST" | "PATCH" | "DELETE";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let routes: typeof RouteTable.SERVICE_ROUTES;
let availability: typeof Availability;
let waitlist: typeof Waitlist;
let faq: typeof FaqRepository;
let database: () => Parameters<typeof FaqRepository.listFaqActiveServices>[0];
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const logLines: string[] = [];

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
  // Verbose, so the check of what a log line carries sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox logins are reached only through their test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
  delete process.env.EMBED_ACCESS_TTL_SECONDS;
  delete process.env.PARTNER_RATE_LIMIT_PER_MINUTE;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb, getDb } = await import("@/db/client.js");
  await initDb();
  database = getDb;
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  ({ SERVICE_ROUTES: routes } = await import("@/modules/services/route-table.js"));
  availability = await import("@/modules/calendar/availability.js");
  waitlist = await import("@/modules/calendar/waitlist/repository.js");
  faq = await import("@/modules/faq/repository.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM professional_services`);
  await pool.query(`DELETE FROM professionals`);
  await pool.query(`DELETE FROM services`);
  await pool.query(`DELETE FROM calendars`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM access_profiles WHERE organization_id IS NOT NULL`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  logLines.length = 0;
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

/** Sends every line the app logs to `logLines` instead of stdout. */
function captureLogs(instance: FastifyInstance): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (instance.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

async function seedOrganization(name = "Example Organization", currency = "BRL"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo',$3,'pt-BR','active')`,
    [id, name, currency],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A login's active membership in the organization, with the role; returns the membership id. */
async function seedLogin(
  organizationId: string,
  role: Role,
  clerkUserId?: string,
): Promise<string> {
  const member = await seedMember(pool, {
    organizationId,
    role,
    clerkUserId: clerkUserId ?? LOGIN_BY_ROLE[role],
  });
  return member.membershipId;
}

/** A service written straight to the table, as a row from before these routes. */
async function seedService(
  organizationId: string,
  over: {
    name?: string;
    price?: string | null;
    currency?: string;
    active?: boolean;
    allowWaitlist?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services
       (id, organization_id, name, duration_minutes, price_amount, currency, max_concurrent,
        is_active, allow_waitlist, buffer_before_minutes)
     VALUES ($1,$2,$3,45,$4::numeric,$5,1,$6,$7,10)`,
    [
      id,
      organizationId,
      over.name ?? SERVICE_NAME,
      over.price === undefined ? "90.00" : over.price,
      over.currency ?? "BRL",
      over.active ?? true,
      over.allowWaitlist ?? false,
    ],
  );
  return id;
}

async function seedProfessional(organizationId: string, name = PROFESSIONAL_NAME): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, email, phone, role_type)
     VALUES ($1,$2,$3,$4,$5,'provider')`,
    [id, organizationId, name, PROFESSIONAL_EMAIL, PROFESSIONAL_PHONE],
  );
  return id;
}

async function linkProfessional(
  organizationId: string,
  professionalId: string,
  serviceId: string,
  isPrimary = false,
): Promise<void> {
  await pool.query(
    `INSERT INTO professional_services (id, organization_id, professional_id, service_id, is_primary)
     VALUES ($1,$2,$3,$4,$5)`,
    [newId(), organizationId, professionalId, serviceId, isPrimary],
  );
}

async function stored(organizationId: string): Promise<StoredService[]> {
  const res = await pool.query<StoredService>(
    `SELECT id, name, price_amount::text AS price, currency, is_active, revision, allow_waitlist,
            buffer_before_minutes, updated_at::text AS updated_at
       FROM services
      WHERE organization_id = $1
      ORDER BY id`,
    [organizationId],
  );
  return res.rows;
}

async function storedOne(serviceId: string): Promise<StoredService> {
  const res = await pool.query<StoredService>(
    `SELECT id, name, price_amount::text AS price, currency, is_active, revision, allow_waitlist,
            buffer_before_minutes, updated_at::text AS updated_at
       FROM services
      WHERE id = $1`,
    [serviceId],
  );
  return res.rows[0]!;
}

/** Every audit event of the organization, whatever it is about. */
async function allAuditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, entity_type, entity_id, actor_type, actor_id, reason_text, before_json,
            after_json
       FROM audit_events
      WHERE organization_id = $1
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

/** The audit events about the organization's services. */
async function auditOf(organizationId: string): Promise<AuditRow[]> {
  return (await allAuditOf(organizationId)).filter((event) => event.entity_type === "service");
}

/** Everything a write could have changed in the organization: its services and its audit trail. */
async function written(organizationId: string): Promise<string> {
  return JSON.stringify([await stored(organizationId), await allAuditOf(organizationId)]);
}

const servicesUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/services${path}`;

const asLogin = (organizationId: string, clerkUserId: string) => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const asRole = (organizationId: string, role: Role) => asLogin(organizationId, LOGIN_BY_ROLE[role]);
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const idem = () => ({ "idempotency-key": `test-${newId()}` });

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

/** A write with a fresh Idempotency-Key. */
function write(
  method: "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<LightMyRequestResponse> {
  return call(method, url, { ...headers, ...idem() }, payload);
}

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

async function createService(
  organizationId: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = { name: SERVICE_NAME, duration_minutes: 45, price_cents: 9000 },
): Promise<ServiceBody> {
  return bodyOf<ServiceBody>(await write("POST", servicesUrl(organizationId), headers, body), 201);
}

interface PartnerSetup {
  partnerId: string;
  key: string;
  prefix: string;
}

/** A partner with one key, issued now, owning the organizations. */
async function partnerOwning(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await partners.linkOrganization(partner.id, id, CLI);
  return { partnerId: partner.id, key: issued.key, prefix: issued.prefix };
}

interface PersonSetup {
  token: string;
  personId: string;
  code: string;
}

/**
 * A person of the partner in the organization, with an access token obtained
 * the real way: the partner asks for a grant with its key, and the embed
 * server redeems the code with the service secret (direct delivery, no origin).
 */
async function personOf(
  p: PartnerSetup,
  organizationId: string,
  role: Role,
  modules: string[],
): Promise<PersonSetup> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: `person-${role}-${modules.join("-")}`, name: "Test Person", role },
    modules,
    delivery: "direct",
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await call("POST", "/api/v1/embed/grants/redeem", bearer(EMBED_SERVICE_SECRET), {
    code,
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const body = redeem.json() as { access_token: string; person: { id: string } };
  return { token: body.access_token, personId: body.person.id, code };
}

const successOf = (route: Route) => (route.method === "POST" ? 201 : 200);
const labelOf = (route: Route) => `${route.method} /services${route.path}`;

/**
 * The minimum role of each route, written here and not read from the table:
 * a table that asked less of a route would otherwise be believed.
 */
const MINIMUM: Record<string, Role> = {
  "GET /services": "operator",
  "POST /services": "admin",
  "GET /services/:id": "operator",
  "PATCH /services/:id": "admin",
  "DELETE /services/:id": "admin",
  "GET /services/:id/professionals": "operator",
};
const minimumOf = (route: Route): Role => MINIMUM[labelOf(route)]!;
/** The routes that write, by their method: never by what the table says of itself. */
const writes = (route: Route) => route.method !== "GET";

/** A concrete URL and a body the route takes, for a service of the organization. */
function sample(
  route: Route,
  organizationId: string,
  serviceId: string,
): { url: string; body: unknown } {
  const url = servicesUrl(organizationId, route.path.replace(":id", serviceId));
  if (route.method === "POST") {
    return { url, body: { name: OTHER_SERVICE_NAME, duration_minutes: 30, price_cents: 5000 } };
  }
  if (route.method === "PATCH") return { url, body: { base_revision: 1, duration_minutes: 50 } };
  return { url, body: undefined };
}

/**
 * The same route asked in a way no handler would take: a path id that is no
 * UUID, a body out of its format and no Idempotency-Key. A caller the guards
 * refuse must get its 403 all the same: nothing of the request was looked at.
 */
function garbage(route: Route, organizationId: string): { url: string; body: unknown } {
  const url = servicesUrl(organizationId, route.path.replace(":id", "not-a-uuid"));
  const takesBody = route.method === "POST" || route.method === "PATCH";
  return { url, body: takesBody ? { nonsense: true } : undefined };
}

/** Calls a route as its sample says, with an Idempotency-Key on a POST and a PATCH. */
function callSample(
  route: Route,
  headers: Record<string, string>,
  { url, body }: { url: string; body: unknown },
): Promise<LightMyRequestResponse> {
  const keyed = route.method === "POST" || route.method === "PATCH";
  return call(route.method, url, { ...headers, ...(keyed ? idem() : {}) }, body);
}

// ----- The table -----

describe("the table these cases walk", () => {
  it("has the six routes, and every one has its minimum written in this file", () => {
    expect(routes.map(labelOf)).toEqual([
      "GET /services",
      "POST /services",
      "GET /services/:id",
      "PATCH /services/:id",
      "DELETE /services/:id",
      "GET /services/:id/professionals",
    ]);
    expect(routes.map(labelOf).sort()).toEqual(Object.keys(MINIMUM).sort());
  });
});

// ----- A Bevox login -----

describe("a Bevox login, by its role", () => {
  for (const role of ROLES) {
    it(`a ${role} does what its role reaches, and gets 403 on the rest`, async () => {
      const org = await seedOrganization();
      await seedLogin(org, role);
      for (const route of routes) {
        const serviceId = await seedService(org);
        const allowed = reaches(role, minimumOf(route));
        const before = await written(org);
        const res = await callSample(route, asRole(org, role), sample(route, org, serviceId));
        if (allowed) {
          expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(successOf(route));
          continue;
        }
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res), labelOf(route)).toMatchObject({
          code: "FORBIDDEN",
          details: { required_role: minimumOf(route) },
        });
        expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: minimumOf(route) });
        expect(await written(org), labelOf(route)).toBe(before);

        // Refused before anything of the request is looked at: not a 400, not a 404.
        const blind = await call(
          route.method,
          garbage(route, org).url,
          asRole(org, role),
          garbage(route, org).body,
        );
        expect(blind.statusCode, `${labelOf(route)} blind: ${blind.body}`).toBe(403);
        expect(errorOf(blind).details, labelOf(route)).toEqual({ required_role: minimumOf(route) });
      }
    });
  }

  it("the reception reads and cannot write; the professional reaches nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const serviceId = await seedService(org);
    const refusedFor = async (role: Role) => {
      const refused: string[] = [];
      for (const route of routes) {
        const res = await callSample(route, asRole(org, role), sample(route, org, serviceId));
        if (res.statusCode === 403) refused.push(labelOf(route));
        else expect(res.statusCode, `${role} ${labelOf(route)}: ${res.body}`).toBe(200);
      }
      return refused;
    };
    expect(await refusedFor("operator")).toEqual([
      "POST /services",
      "PATCH /services/:id",
      "DELETE /services/:id",
    ]);
    expect(await refusedFor("professional_viewer")).toEqual(routes.map(labelOf));
    expect(await stored(org)).toHaveLength(1);
    expect((await storedOne(serviceId)).revision).toBe(1);
    expect(await auditOf(org)).toEqual([]);
  });

  it("401 without credentials, on every route", async () => {
    const org = await seedOrganization();
    const serviceId = await seedService(org);
    for (const route of routes) {
      const res = await callSample(route, {}, sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(401);
    }
    expect((await storedOne(serviceId)).revision).toBe(1);
  });

  it("a login with no membership in the organization gets 403 on every route, whatever the id", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization("Example Organization B");
    // An owner, but of another organization.
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const serviceId = await seedService(org);
    const before = await written(org);
    for (const route of routes) {
      for (const id of [serviceId, newId()]) {
        const res = await callSample(route, asLogin(org, OUTSIDER_LOGIN), sample(route, org, id));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
        // The one refusal of a login without access: it names no role and no module.
        expect(errorOf(res).details, labelOf(route)).toBeUndefined();
      }
    }
    expect(await written(org)).toBe(before);
  });
});

describe("a Bevox login, by its modules", () => {
  it("an owner without the services module gets 403 on every route", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["services"] });
    const serviceId = await seedService(org);
    const before = await written(org);
    for (const route of routes) {
      for (const asked of [sample(route, org, serviceId), garbage(route, org)]) {
        const res = await call(route.method, asked.url, asRole(org, "owner"), asked.body);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res), labelOf(route)).toMatchObject({ code: "FORBIDDEN" });
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "services" });
      }
    }
    expect(await written(org)).toBe(before);
  });

  it("an access profile the organization made gives the routes only once it holds the module", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    const profileId = newId();
    await pool.query(
      `INSERT INTO access_profiles (id, organization_id, key, name, role, modules)
       VALUES ($1,$2,NULL,'Managers','admin',$3::jsonb)`,
      [profileId, org, JSON.stringify([{ module: "faq", hidden: [] }])],
    );
    await pool.query(`UPDATE memberships SET profile_id = $1 WHERE id = $2`, [
      profileId,
      membershipId,
    ]);
    const serviceId = await seedService(org);
    for (const route of routes) {
      const res = await callSample(route, asRole(org, "admin"), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "services" });
    }
    expect((await storedOne(serviceId)).revision).toBe(1);

    // The module is marked in the profile: the next request passes.
    await pool.query(`UPDATE access_profiles SET modules = $1::jsonb WHERE id = $2`, [
      JSON.stringify([
        { module: "faq", hidden: [] },
        { module: "services", hidden: [] },
      ]),
      profileId,
    ]);
    const read = await call("GET", servicesUrl(org), asRole(org, "admin"));
    expect(read.statusCode, read.body).toBe(200);
  });

  it("the role is told before the module: an operator without the module still reads required_role on a write", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "operator");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["services"] });
    const res = await write("POST", servicesUrl(org), asRole(org, "operator"), {
      name: SERVICE_NAME,
      duration_minutes: 45,
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "admin" });
    const read = await call("GET", servicesUrl(org), asRole(org, "operator"));
    expect(read.statusCode, read.body).toBe(403);
    expect(errorOf(read).details).toEqual({ module: "services" });
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without services among its modules gets 403 on every route", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "owner", ["agenda", "faq"]);
    const serviceId = await seedService(org);
    const before = await written(org);
    for (const route of routes) {
      for (const asked of [sample(route, org, serviceId), garbage(route, org)]) {
        const res = await call(route.method, asked.url, bearer(person.token), asked.body);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "services" });
      }
    }
    expect(await written(org)).toBe(before);
  });

  it("an operator with services reads, and gets 403 on every write", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["services"]);
    const serviceId = await seedService(org);
    const before = await written(org);
    for (const route of routes) {
      const res = await callSample(route, bearer(person.token), sample(route, org, serviceId));
      if (!writes(route)) {
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(200);
        continue;
      }
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: "admin" });
      const blind = await call(
        route.method,
        garbage(route, org).url,
        bearer(person.token),
        garbage(route, org).body,
      );
      expect(blind.statusCode, `${labelOf(route)} blind: ${blind.body}`).toBe(403);
    }
    expect(await written(org)).toBe(before);
  });

  it("an admin with services does everything, recorded as the partner's person", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["services"]);
    for (const route of routes) {
      const serviceId = await seedService(org);
      const res = await callSample(route, bearer(person.token), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(successOf(route));
    }
    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "service.created",
      "service.updated",
      "service.updated",
    ]);
    for (const event of audit) {
      expect(event).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
      expect(event.after_json).toMatchObject({ partner_person_id: person.personId });
    }
  });

  it("a professional_viewer gets 403 on every route, even when the partner asks for the module", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "professional_viewer", ["services", "agenda"]);
    const serviceId = await seedService(org);
    for (const route of routes) {
      const res = await callSample(route, bearer(person.token), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
    }
    expect((await storedOne(serviceId)).revision).toBe(1);
  });

  it("is refused on the next request once its stored access loses the module, whatever its token says", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["services"]);
    const serviceId = await seedService(org);
    const first = await call("GET", servicesUrl(org, `/${serviceId}`), bearer(person.token));
    expect(first.statusCode, first.body).toBe(200);

    const row = await pool.query<{ membership_id: string }>(
      `SELECT membership_id FROM partner_people WHERE id = $1`,
      [person.personId],
    );
    await setMemberAdjustments(pool, row.rows[0]!.membership_id, {
      remove_modules: ["services"],
    });
    for (const route of routes) {
      const res = await callSample(route, bearer(person.token), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "services" });
    }
    expect((await storedOne(serviceId)).revision).toBe(1);
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("does everything in an organization of its own, recorded with its key's prefix", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const key = bearer(p.key);

    const created = await createService(org, key);
    expect(created).toMatchObject({ name: SERVICE_NAME, revision: 1, is_active: true });
    const changed = bodyOf<ServiceBody>(
      await write("PATCH", servicesUrl(org, `/${created.id}`), key, {
        base_revision: 1,
        price_cents: 9500,
      }),
    );
    expect(changed).toMatchObject({ price_cents: 9500, revision: 2 });
    expect(bodyOf<ServiceBody>(await call("GET", servicesUrl(org, `/${created.id}`), key))).toEqual(
      changed,
    );
    const list = bodyOf<{ items: ServiceBody[] }>(await call("GET", servicesUrl(org), key));
    expect(list.items).toEqual([changed]);
    expect(
      bodyOf(await call("GET", servicesUrl(org, `/${created.id}/professionals`), key)),
    ).toEqual({ items: [] });
    expect(bodyOf(await call("DELETE", servicesUrl(org, `/${created.id}`), key))).toEqual({
      ok: true,
    });

    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual([
      "service.created",
      "service.updated",
      "service.updated",
    ]);
    for (const event of audit) {
      expect(event).toMatchObject({
        entity_type: "service",
        entity_id: created.id,
        actor_type: "partner",
        actor_id: p.partnerId,
      });
      expect(event.after_json).toMatchObject({ credential_prefix: p.prefix });
    }
  });

  it("another partner's key gets 404 on every route, and writes nothing", async () => {
    const org = await seedOrganization();
    await partnerOwning(org);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    const serviceId = await seedService(org);
    const before = await written(org);
    for (const route of routes) {
      const res = await callSample(route, bearer(other.key), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
    }
    expect(await written(org)).toBe(before);
  });
});

// ----- One organization never reaches another's -----

describe("a service of another organization", () => {
  /** The answer with its ids taken out, so two refusals can be compared. */
  const shapeOf = (res: LightMyRequestResponse, id: string) =>
    JSON.stringify({
      status: res.statusCode,
      error: errorOf(res),
    }).replaceAll(id, "<id>");

  it("answers exactly as one that does not exist, on every route with an id, for each kind of caller", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    const p = await partnerOwning(orgA);
    const person = await personOf(p, orgA, "admin", ["services"]);
    const foreign = await seedService(orgB, { name: OTHER_SERVICE_NAME });
    const professional = await seedProfessional(orgB);
    await linkProfessional(orgB, professional, foreign);
    const beforeB = await written(orgB);

    const withId = routes.filter((route) => route.path.includes(":id"));
    expect(withId.map(labelOf)).toEqual([
      "GET /services/:id",
      "PATCH /services/:id",
      "DELETE /services/:id",
      "GET /services/:id/professionals",
    ]);
    const callers: Array<[string, Record<string, string>]> = [
      ["login", asRole(orgA, "owner")],
      ["partner key", bearer(p.key)],
      ["partner's person", bearer(person.token)],
    ];
    for (const [who, headers] of callers) {
      for (const route of withId) {
        const unknown = newId();
        const other = await callSample(route, headers, sample(route, orgA, foreign));
        const none = await callSample(route, headers, sample(route, orgA, unknown));
        expect(other.statusCode, `${who} ${labelOf(route)}: ${other.body}`).toBe(404);
        expect(none.statusCode, `${who} ${labelOf(route)}: ${none.body}`).toBe(404);
        expect(shapeOf(other, foreign), `${who} ${labelOf(route)}`).toBe(shapeOf(none, unknown));
        // Nothing of the other organization's service is said.
        expect(other.body).not.toContain(OTHER_SERVICE_NAME);
        expect(other.body).not.toContain(PROFESSIONAL_NAME);
      }
    }
    expect(await written(orgB)).toBe(beforeB);
    expect(await auditOf(orgA)).toEqual([]);
  });

  it("is not in the list, and its organization is closed to who is not of it", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    const own = await seedService(orgA);
    const foreign = await seedService(orgB, { name: OTHER_SERVICE_NAME });

    const list = bodyOf<{ items: ServiceBody[] }>(
      await call("GET", servicesUrl(orgA), asRole(orgA, "owner")),
    );
    expect(list.items.map((item) => item.id)).toEqual([own]);

    // The other organization in the path: the login is no member of it.
    for (const route of routes) {
      const res = await callSample(route, asRole(orgB, "owner"), sample(route, orgB, foreign));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(res.body).not.toContain(OTHER_SERVICE_NAME);
    }
    expect((await storedOne(foreign)).revision).toBe(1);
  });

  it("a link that points at another organization's professional is never listed", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    const service = await seedService(orgA);
    const own = await seedProfessional(orgA, "Test Professional Own");
    const foreign = await seedProfessional(orgB);
    await linkProfessional(orgA, own, service, true);
    // A row no route writes: the link is of A, the professional of B.
    await linkProfessional(orgA, foreign, service);

    const res = await call(
      "GET",
      servicesUrl(orgA, `/${service}/professionals`),
      asRole(orgA, "owner"),
    );
    expect(bodyOf(res)).toEqual({
      items: [{ professional_id: own, name: "Test Professional Own", is_primary: true }],
    });
    expect(res.body).not.toContain(PROFESSIONAL_NAME);
  });
});

// ----- The revision -----

describe("the revision of a change", () => {
  it("goes up by one on every write, and a stale one is 409 with the current one", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);
    expect(created.revision).toBe(1);

    const second = bodyOf<ServiceBody>(
      await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
        base_revision: 1,
        name: OTHER_SERVICE_NAME,
      }),
    );
    expect(second).toMatchObject({ name: OTHER_SERVICE_NAME, revision: 2 });

    const before = await written(org);
    const stale = await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
      base_revision: 1,
      duration_minutes: 60,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale)).toEqual({
      code: "SERVICE_VERSION_CONFLICT",
      message: "The service changed since it was read",
      details: { service_id: created.id, current_revision: 2 },
    });
    // A revision that was never the service's is the same conflict.
    const ahead = await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
      base_revision: 7,
      duration_minutes: 60,
    });
    expect(ahead.statusCode, ahead.body).toBe(409);
    expect(errorOf(ahead).details).toEqual({ service_id: created.id, current_revision: 2 });
    // The conflict is told even when the change would change nothing.
    const staleSame = await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
      base_revision: 1,
      name: OTHER_SERVICE_NAME,
    });
    expect(staleSame.statusCode, staleSame.body).toBe(409);
    expect(await written(org)).toBe(before);

    const third = bodyOf<ServiceBody>(
      await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
        base_revision: 2,
        duration_minutes: 60,
      }),
    );
    expect(third).toMatchObject({ duration_minutes: 60, revision: 3 });
  });

  it("of several changes sent at once with the same revision, one is written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);

    const durations = [50, 55, 60, 65, 70];
    const answers = await Promise.all(
      durations.map((duration_minutes) =>
        write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
          base_revision: 1,
          duration_minutes,
        }),
      ),
    );
    const statuses = answers.map((res) => res.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409]);
    const winner = answers.find((res) => res.statusCode === 200)!.json() as ServiceBody;
    expect(winner.revision).toBe(2);
    for (const res of answers.filter((answer) => answer.statusCode === 409)) {
      expect(errorOf(res)).toMatchObject({
        code: "SERVICE_VERSION_CONFLICT",
        details: { service_id: created.id, current_revision: 2 },
      });
    }
    const row = await storedOne(created.id);
    expect(row.revision).toBe(2);
    const read = bodyOf<ServiceBody>(await call("GET", servicesUrl(org, `/${created.id}`), admin));
    expect(read.duration_minutes).toBe(winner.duration_minutes);
    expect((await auditOf(org)).filter((a) => a.action === "service.updated")).toHaveLength(1);
  });

  it("a deactivation takes no revision, and raises it only when the service was active", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);

    expect(bodyOf(await call("DELETE", servicesUrl(org, `/${created.id}`), admin))).toEqual({
      ok: true,
    });
    expect(await storedOne(created.id)).toMatchObject({ is_active: false, revision: 2 });
    // Again: the same answer, nothing written.
    const before = await written(org);
    expect(bodyOf(await call("DELETE", servicesUrl(org, `/${created.id}`), admin))).toEqual({
      ok: true,
    });
    expect(await written(org)).toBe(before);
    expect(await auditOf(org)).toHaveLength(2);

    // Two at once on an active service: one write.
    const other = await createService(org, admin, {
      name: OTHER_SERVICE_NAME,
      duration_minutes: 30,
    });
    const both = await Promise.all([
      call("DELETE", servicesUrl(org, `/${other.id}`), admin),
      call("DELETE", servicesUrl(org, `/${other.id}`), admin),
    ]);
    expect(both.map((res) => res.statusCode)).toEqual([200, 200]);
    expect(await storedOne(other.id)).toMatchObject({ is_active: false, revision: 2 });
    const events = (await auditOf(org)).filter((a) => a.entity_id === other.id);
    expect(events.map((a) => a.action)).toEqual(["service.created", "service.updated"]);

    // A change brings it back, with the revision the deactivation left.
    const back = bodyOf<ServiceBody>(
      await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
        base_revision: 2,
        is_active: true,
      }),
    );
    expect(back).toMatchObject({ is_active: true, revision: 3 });
  });
});

// ----- Nothing written twice -----

describe("the same request twice", () => {
  it("a POST and a PATCH without Idempotency-Key are 400, and write nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const serviceId = await seedService(org);
    const before = await written(org);
    const post = await call("POST", servicesUrl(org), asRole(org, "admin"), {
      name: OTHER_SERVICE_NAME,
      duration_minutes: 30,
    });
    expect(post.statusCode, post.body).toBe(400);
    expect(errorOf(post).code).toBe("INVALID_INPUT");
    const patch = await call("PATCH", servicesUrl(org, `/${serviceId}`), asRole(org, "admin"), {
      base_revision: 1,
      duration_minutes: 30,
    });
    expect(patch.statusCode, patch.body).toBe(400);
    expect(await written(org)).toBe(before);
  });

  it("the same POST with the same key creates one service", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const headers = { ...asRole(org, "admin"), ...idem() };
    const body = { name: SERVICE_NAME, duration_minutes: 45, price_cents: 9000 };
    const first = await call("POST", servicesUrl(org), headers, body);
    expect(first.statusCode, first.body).toBe(201);
    const second = await call("POST", servicesUrl(org), headers, body);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await stored(org)).toHaveLength(1);
    expect((await auditOf(org)).map((a) => a.action)).toEqual(["service.created"]);
  });

  it("the same PATCH with the same key is written once; with another key it is a conflict", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);
    const url = servicesUrl(org, `/${created.id}`);
    const body = { base_revision: 1, price_cents: 9500 };

    const headers = { ...admin, ...idem() };
    const first = await call("PATCH", url, headers, body);
    expect(first.statusCode, first.body).toBe(200);
    const second = await call("PATCH", url, headers, body);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect((await storedOne(created.id)).revision).toBe(2);

    // Sent again as a new request: the revision it carries is no longer the service's.
    const again = await write("PATCH", url, admin, body);
    expect(again.statusCode, again.body).toBe(409);
    expect(await storedOne(created.id)).toMatchObject({ revision: 2, price: "95.00" });
    expect((await auditOf(org)).filter((a) => a.action === "service.updated")).toHaveLength(1);
  });

  it("a caller who lost the role never gets a stored answer back", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    const headers = { ...asRole(org, "admin"), ...idem() };
    const body = { name: SERVICE_NAME, duration_minutes: 45 };
    const first = await call("POST", servicesUrl(org), headers, body);
    expect(first.statusCode, first.body).toBe(201);

    await setMemberRole(pool, membershipId, "operator");
    const again = await call("POST", servicesUrl(org), headers, body);
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).details).toEqual({ required_role: "admin" });
    expect(await stored(org)).toHaveLength(1);
  });
});

describe("a change that changes nothing", () => {
  it("answers the service as it is and writes nothing: no revision, no event", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin, {
      name: SERVICE_NAME,
      duration_minutes: 45,
      price_cents: 9000,
      category: SERVICE_CATEGORY,
    });
    const url = servicesUrl(org, `/${created.id}`);
    const before = await written(org);

    for (const same of [
      { name: SERVICE_NAME },
      { name: `  ${SERVICE_NAME}  ` },
      { duration_minutes: 45 },
      { price_cents: 9000 },
      // The older decimal of the same price.
      { price_amount: 90 },
      { price_amount: 90.0 },
      { currency: "BRL" },
      { is_active: true },
      { category: SERVICE_CATEGORY },
      { description: null },
      { max_concurrent: 1, requires_prepayment: false, requires_human_approval: false },
      { name: SERVICE_NAME, duration_minutes: 45, price_cents: 9000, is_active: true },
    ]) {
      const res = await write("PATCH", url, admin, { base_revision: 1, ...same });
      expect(res.statusCode, `${JSON.stringify(same)}: ${res.body}`).toBe(200);
      expect(res.json(), JSON.stringify(same)).toEqual(created);
    }
    expect(await written(org)).toBe(before);
  });

  it("a service without a price keeps none, and no price is not a price of zero", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin, { name: SERVICE_NAME, duration_minutes: 45 });
    expect(created).toMatchObject({ price_cents: null, price_amount: null });
    const url = servicesUrl(org, `/${created.id}`);

    const same = bodyOf<ServiceBody>(
      await write("PATCH", url, admin, { base_revision: 1, price_cents: null }),
    );
    expect(same.revision).toBe(1);
    const free = bodyOf<ServiceBody>(
      await write("PATCH", url, admin, { base_revision: 1, price_cents: 0 }),
    );
    expect(free).toMatchObject({ price_cents: 0, price_amount: "0.00", revision: 2 });
    expect((await storedOne(created.id)).price).toBe("0.00");
    const none = bodyOf<ServiceBody>(
      await write("PATCH", url, admin, { base_revision: 2, price_cents: null }),
    );
    expect(none).toMatchObject({ price_cents: null, price_amount: null, revision: 3 });
    expect((await storedOne(created.id)).price).toBeNull();
  });
});

// ----- Money -----

describe("money", () => {
  it("is whole cents on the wire and the exact decimal in the database", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const cases: Array<[cents: number, text: string]> = [
      [10 + 20, "0.30"],
      [1, "0.01"],
      [29, "0.29"],
      [57, "0.57"],
      [123456, "1234.56"],
      [99_999_999, "999999.99"],
      [0, "0.00"],
    ];
    for (const [cents, text] of cases) {
      const created = await createService(org, admin, {
        name: `Priced ${cents}`,
        duration_minutes: 30,
        price_cents: cents,
      });
      expect(created, String(cents)).toMatchObject({ price_cents: cents, price_amount: text });
      expect((await storedOne(created.id)).price, String(cents)).toBe(text);
      const read = bodyOf<ServiceBody>(
        await call("GET", servicesUrl(org, `/${created.id}`), admin),
      );
      expect(read.price_cents, String(cents)).toBe(cents);
    }
  });

  it("ten cents and twenty cents are thirty cents, in the answers and in the database", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    await createService(org, admin, { name: "Ten", duration_minutes: 30, price_cents: 10 });
    await createService(org, admin, { name: "Twenty", duration_minutes: 30, price_cents: 20 });
    const list = bodyOf<{ items: ServiceBody[] }>(await call("GET", servicesUrl(org), admin));
    expect(list.items.map((item) => item.price_cents)).toEqual([10, 20]);
    expect(list.items.reduce((sum, item) => sum + (item.price_cents ?? 0), 0)).toBe(30);
    const sum = await pool.query<{ total: string }>(
      `SELECT sum(price_amount)::text AS total FROM services WHERE organization_id = $1`,
      [org],
    );
    expect(sum.rows[0]!.total).toBe("0.30");
  });

  it("refuses a price that is not a whole number of cents within the bounds", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const existing = await seedService(org);
    const before = await written(org);
    for (const price_cents of [-1, 100_000_000, 90.5, "9000", 0.1 + 0.2]) {
      const post = await write("POST", servicesUrl(org), admin, {
        name: OTHER_SERVICE_NAME,
        duration_minutes: 30,
        price_cents,
      });
      expect(post.statusCode, `${String(price_cents)}: ${post.body}`).toBe(400);
      expect(errorOf(post).code).toBe("INVALID_INPUT");
      const patch = await write("PATCH", servicesUrl(org, `/${existing}`), admin, {
        base_revision: 1,
        price_cents,
      });
      expect(patch.statusCode, `${String(price_cents)}: ${patch.body}`).toBe(400);
    }
    expect(await written(org)).toBe(before);
  });

  it("still takes the older decimal amount, exactly, and never with the cents", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const cases: Array<[amount: number, cents: number, text: string]> = [
      [1234.56, 123456, "1234.56"],
      [0.29, 29, "0.29"],
      [90.5, 9050, "90.50"],
      [90, 9000, "90.00"],
      [999999.99, 99_999_999, "999999.99"],
    ];
    for (const [amount, cents, text] of cases) {
      const created = await createService(org, admin, {
        name: `Amount ${text}`,
        duration_minutes: 30,
        price_amount: amount,
        currency: "BRL",
      });
      expect(created, text).toMatchObject({ price_cents: cents, price_amount: text });
      expect((await storedOne(created.id)).price, text).toBe(text);
    }

    const existing = await seedService(org);
    const before = await written(org);
    for (const body of [
      { price_cents: 9000, price_amount: 90 },
      { price_amount: 1.005 },
      { price_amount: 0.1 + 0.2 },
      { price_amount: -1 },
      { price_amount: 1_000_000 },
    ]) {
      const post = await write("POST", servicesUrl(org), admin, {
        name: OTHER_SERVICE_NAME,
        duration_minutes: 30,
        ...body,
      });
      expect(post.statusCode, `${JSON.stringify(body)}: ${post.body}`).toBe(400);
      const patch = await write("PATCH", servicesUrl(org, `/${existing}`), admin, {
        base_revision: 1,
        ...body,
      });
      expect(patch.statusCode, `${JSON.stringify(body)}: ${patch.body}`).toBe(400);
    }
    expect(await written(org)).toBe(before);
  });

  it("reads a price stored before these routes as its cents", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const one = await seedService(org, { name: "Stored A", price: "1234.56" });
    const none = await seedService(org, { name: "Stored B", price: null });
    // More than a price may be now, and read exactly all the same.
    const large = await seedService(org, { name: "Stored C", price: "99999999.99" });
    const operator = asRole(org, "operator");
    expect(
      bodyOf<ServiceBody>(await call("GET", servicesUrl(org, `/${one}`), operator)),
    ).toMatchObject({ price_cents: 123456, price_amount: "1234.56", revision: 1 });
    expect(
      bodyOf<ServiceBody>(await call("GET", servicesUrl(org, `/${none}`), operator)),
    ).toMatchObject({ price_cents: null, price_amount: null });
    expect(
      bodyOf<ServiceBody>(await call("GET", servicesUrl(org, `/${large}`), operator)),
    ).toMatchObject({ price_cents: 9_999_999_999, price_amount: "99999999.99" });
  });
});

describe("the currency", () => {
  it("is the organization's, and is not asked", async () => {
    const org = await seedOrganization("Example Organization EUR", "EUR");
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);
    expect(created.currency).toBe("EUR");
    expect((await storedOne(created.id)).currency).toBe("EUR");
    // Sent, and the organization's: taken.
    const named = await createService(org, admin, {
      name: OTHER_SERVICE_NAME,
      duration_minutes: 30,
      price_cents: 100,
      currency: "EUR",
    });
    expect(named.currency).toBe("EUR");
  });

  it("another one is 400, on a new service and on a change, and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const existing = await seedService(org);
    const before = await written(org);
    for (const currency of ["USD", "EUR", "brl", "XXX"]) {
      const post = await write("POST", servicesUrl(org), admin, {
        name: OTHER_SERVICE_NAME,
        duration_minutes: 30,
        price_cents: 100,
        currency,
      });
      expect(post.statusCode, `${currency}: ${post.body}`).toBe(400);
      expect(errorOf(post)).toMatchObject({
        code: "INVALID_INPUT",
        details: { issues: [{ path: "currency" }] },
      });
      const patch = await write("PATCH", servicesUrl(org, `/${existing}`), admin, {
        base_revision: 1,
        price_cents: 100,
        currency,
      });
      expect(patch.statusCode, `${currency}: ${patch.body}`).toBe(400);
    }
    // The refusal is the same for a service that is not there: nothing was looked up.
    const unknown = await write("PATCH", servicesUrl(org, `/${newId()}`), admin, {
      base_revision: 1,
      currency: "USD",
    });
    expect(unknown.statusCode, unknown.body).toBe(400);
    expect(await written(org)).toBe(before);
  });

  it("a price written is in the organization's currency; a price nobody touched keeps its own", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    // A service from before, stored in another currency than the organization's.
    const older = await seedService(org, { price: "100.00", currency: "USD" });
    const url = servicesUrl(org, `/${older}`);

    const renamed = bodyOf<ServiceBody>(
      await write("PATCH", url, admin, { base_revision: 1, name: OTHER_SERVICE_NAME }),
    );
    expect(renamed).toMatchObject({ price_cents: 10000, currency: "USD", revision: 2 });
    expect((await auditOf(org)).at(-1)!.after_json).toEqual({ fields: ["name"] });

    const priced = bodyOf<ServiceBody>(
      await write("PATCH", url, admin, { base_revision: 2, price_cents: 12000 }),
    );
    expect(priced).toMatchObject({ price_cents: 12000, currency: "BRL", revision: 3 });
    expect(await storedOne(older)).toMatchObject({ price: "120.00", currency: "BRL" });
    expect((await auditOf(org)).at(-1)!.after_json).toEqual({
      fields: ["price_cents", "currency"],
    });
  });
});

// ----- The reads -----

describe("the reads", () => {
  it("lists by name ignoring case, whole or by the active filter", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const names = ["beta", "Alpha", "delta", "Charlie"];
    const ids: Record<string, string> = {};
    for (const name of names) {
      ids[name] = await seedService(org, { name, active: name !== "delta" });
    }
    const namesOf = async (query: string) =>
      bodyOf<{ items: ServiceBody[] }>(
        await call("GET", servicesUrl(org, query), operator),
      ).items.map((item) => item.name);
    expect(await namesOf("")).toEqual(["Alpha", "beta", "Charlie", "delta"]);
    expect(await namesOf("?active=true")).toEqual(["Alpha", "beta", "Charlie"]);
    expect(await namesOf("?active=false")).toEqual(["delta"]);
    for (const bad of ["?active=yes", "?active=1", "?active="]) {
      const res = await call("GET", servicesUrl(org, bad), operator);
      expect(res.statusCode, `${bad}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
  });

  it("the list says the organization's currency, with no service and beside one in another", async () => {
    const org = await seedOrganization("Example Organization", "EUR");
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const read = async (query = "") =>
      bodyOf<{ currency: string; items: ServiceBody[] }>(
        await call("GET", servicesUrl(org, query), operator),
      );
    expect(await read()).toEqual({ currency: "EUR", items: [] });
    // A price stored before the currency changed keeps its own.
    await seedService(org, { currency: "BRL" });
    for (const query of ["", "?active=true"]) {
      const list = await read(query);
      expect(list.currency).toBe("EUR");
      expect(list.items.map((item) => item.currency)).toEqual(["BRL"]);
    }
    expect(await read("?active=false")).toEqual({ currency: "EUR", items: [] });
  });

  it("a path id that is no UUID is 400; an unknown one is 404", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    for (const route of routes.filter((r) => r.path.includes(":id"))) {
      const bad = await callSample(route, admin, sample(route, org, "not-a-uuid"));
      expect(bad.statusCode, `${labelOf(route)}: ${bad.body}`).toBe(400);
      expect(errorOf(bad).code).toBe("INVALID_INPUT");
      const unknown = newId();
      const none = await callSample(route, admin, sample(route, org, unknown));
      expect(none.statusCode, `${labelOf(route)}: ${none.body}`).toBe(404);
      expect(errorOf(none)).toEqual({
        code: "NOT_FOUND",
        message: `Service "${unknown}" not found`,
        details: { resource: "Service", id: unknown },
      });
    }
  });

  it("the professionals of a service come in the order they were linked, with no e-mail and no phone", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const service = await seedService(org);
    const first = await seedProfessional(org, PROFESSIONAL_NAME);
    const second = await seedProfessional(org, "Test Professional Second");
    await linkProfessional(org, first, service, true);
    await linkProfessional(org, second, service);
    const res = await call(
      "GET",
      servicesUrl(org, `/${service}/professionals`),
      asRole(org, "operator"),
    );
    expect(bodyOf(res)).toEqual({
      items: [
        { professional_id: first, name: PROFESSIONAL_NAME, is_primary: true },
        { professional_id: second, name: "Test Professional Second", is_primary: false },
      ],
    });
    expect(res.body).not.toContain(PROFESSIONAL_EMAIL);
    expect(res.body).not.toContain(PROFESSIONAL_PHONE);
    expect(res.body).not.toMatch(/mail|phone/i);
  });

  it("a body with an unknown key, or out of its bounds, is 400 and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const existing = await seedService(org);
    const before = await written(org);
    for (const body of [
      { name: SERVICE_NAME },
      { name: SERVICE_NAME, duration_minutes: 0 },
      { name: SERVICE_NAME, duration_minutes: 1441 },
      { name: "   ", duration_minutes: 30 },
      { name: SERVICE_NAME, duration_minutes: 30, organization_id: newId() },
      { name: SERVICE_NAME, duration_minutes: 30, revision: 5 },
      { name: SERVICE_NAME, duration_minutes: 30, is_active: false },
    ]) {
      const res = await write("POST", servicesUrl(org), admin, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      // The refusal names the field, never what was typed in it.
      expect(res.body).not.toContain(SERVICE_NAME);
    }
    for (const body of [
      { base_revision: 1 },
      { name: OTHER_SERVICE_NAME },
      { base_revision: 1, name: "" },
      { base_revision: 1, organization_id: newId() },
      { base_revision: 1, revision: 9 },
      { base_revision: 0, name: OTHER_SERVICE_NAME },
    ]) {
      const res = await write("PATCH", servicesUrl(org, `/${existing}`), admin, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect(res.body).not.toContain(OTHER_SERVICE_NAME);
    }
    expect(await written(org)).toBe(before);
  });

  it("a disabled organization is refused with 403 ORGANIZATION_DISABLED, read and write", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const serviceId = await seedService(org);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const route of routes) {
      const res = await callSample(route, asRole(org, "owner"), sample(route, org, serviceId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
    expect((await storedOne(serviceId)).revision).toBe(1);
  });
});

// ----- What a write touches -----

describe("what a write touches", () => {
  it("only the columns of the fields changed: the rest of the row stays", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const serviceId = await seedService(org, { price: "1234.56", allowWaitlist: true });
    const before = await storedOne(serviceId);

    const renamed = bodyOf<ServiceBody>(
      await write("PATCH", servicesUrl(org, `/${serviceId}`), admin, {
        base_revision: 1,
        name: OTHER_SERVICE_NAME,
      }),
    );
    expect(renamed).toMatchObject({ name: OTHER_SERVICE_NAME, price_cents: 123456, revision: 2 });
    const after = await storedOne(serviceId);
    expect(after).toMatchObject({
      name: OTHER_SERVICE_NAME,
      price: "1234.56",
      currency: "BRL",
      is_active: true,
      revision: 2,
      // What no route of these names is not written.
      allow_waitlist: true,
      buffer_before_minutes: 10,
    });
    expect(after.updated_at).not.toBe(before.updated_at);

    await call("DELETE", servicesUrl(org, `/${serviceId}`), admin);
    expect(await storedOne(serviceId)).toMatchObject({
      name: OTHER_SERVICE_NAME,
      price: "1234.56",
      is_active: false,
      revision: 3,
      allow_waitlist: true,
      buffer_before_minutes: 10,
    });
  });
});

// ----- The audit trail -----

describe("the audit trail", () => {
  it("records each write with the names of the fields, never their values", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin, {
      name: SERVICE_NAME,
      duration_minutes: 45,
      price_cents: 123456,
      description: SERVICE_DESCRIPTION,
      category: SERVICE_CATEGORY,
    });
    await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
      base_revision: 1,
      name: OTHER_SERVICE_NAME,
      price_cents: 654321,
      // The same duration: not a field changed.
      duration_minutes: 45,
    });
    await call("DELETE", servicesUrl(org, `/${created.id}`), admin);

    const audit = await auditOf(org);
    expect(audit).toEqual([
      {
        action: "service.created",
        entity_type: "service",
        entity_id: created.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: {
          fields: ["name", "duration_minutes", "price_cents", "category", "description"],
        },
      },
      {
        action: "service.updated",
        entity_type: "service",
        entity_id: created.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: { fields: ["name", "price_cents"] },
      },
      {
        action: "service.updated",
        entity_type: "service",
        entity_id: created.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: { fields: ["is_active"] },
      },
    ]);
    const text = JSON.stringify(audit);
    for (const value of [...NEVER_LOGGED, "123456", "1234.56", "654321", "6543.21"]) {
      expect(text).not.toContain(value);
    }
  });

  it("the event is of the same transaction as the write: a refused write leaves none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const created = await createService(org, admin);
    const refusals = [
      await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
        base_revision: 9,
        name: OTHER_SERVICE_NAME,
      }),
      await write("PATCH", servicesUrl(org, `/${created.id}`), admin, {
        base_revision: 1,
        currency: "USD",
      }),
      await write("PATCH", servicesUrl(org, `/${newId()}`), admin, {
        base_revision: 1,
        name: OTHER_SERVICE_NAME,
      }),
      await call("DELETE", servicesUrl(org, `/${newId()}`), admin),
    ];
    expect(refusals.map((res) => res.statusCode)).toEqual([409, 400, 404, 404]);
    expect((await auditOf(org)).map((a) => a.action)).toEqual(["service.created"]);
  });
});

// ----- Names, e-mails and phones stay where they belong -----

describe("no name where an id belongs", () => {
  it("no log line, error or audit event carries a name, a description, an e-mail or a phone", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    await seedLogin(org, "operator");
    const admin = asRole(org, "admin");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["services"]);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));

    const created = await createService(org, admin, {
      name: SERVICE_NAME,
      duration_minutes: 45,
      price_cents: 9000,
      description: SERVICE_DESCRIPTION,
      category: SERVICE_CATEGORY,
    });
    const professional = await seedProfessional(org);
    await linkProfessional(org, professional, created.id, true);
    const url = servicesUrl(org, `/${created.id}`);

    const answers: LightMyRequestResponse[] = [];
    const errorsSeen: LightMyRequestResponse[] = [];
    // What goes well, by each kind of caller.
    answers.push(await call("GET", servicesUrl(org), admin));
    answers.push(await call("GET", url, bearer(p.key)));
    answers.push(await call("GET", `${url}/professionals`, bearer(person.token)));
    answers.push(await write("PATCH", url, admin, { base_revision: 1, name: OTHER_SERVICE_NAME }));
    // What is refused: the role, a body out of its format with a name in it,
    // a stale revision, a currency, an unknown id, another partner's key.
    errorsSeen.push(
      await write("POST", servicesUrl(org), asRole(org, "operator"), {
        name: SERVICE_NAME,
        duration_minutes: 45,
      }),
      await write("POST", servicesUrl(org), admin, { name: SERVICE_NAME }),
      await write("POST", servicesUrl(org), admin, {
        name: SERVICE_NAME,
        duration_minutes: 45,
        [PROFESSIONAL_EMAIL]: true,
      }),
      await write("PATCH", url, admin, { base_revision: 1, name: SERVICE_NAME }),
      await write("PATCH", url, admin, {
        base_revision: 2,
        description: SERVICE_DESCRIPTION,
        currency: "USD",
      }),
      await write("PATCH", servicesUrl(org, `/${newId()}`), admin, {
        base_revision: 1,
        name: SERVICE_NAME,
      }),
      await call("GET", url, bearer(other.key)),
      await call("GET", servicesUrl(org, "?active=maybe"), admin),
    );
    answers.push(await call("DELETE", url, bearer(person.token)));
    expect(answers.map((res) => res.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(errorsSeen.map((res) => res.statusCode)).toEqual([
      403, 400, 400, 409, 400, 404, 404, 400,
    ]);

    // An answer carries the service's own fields and a professional's name: never its contact.
    for (const res of answers) {
      expect(res.body).not.toContain(PROFESSIONAL_EMAIL);
      expect(res.body).not.toContain(PROFESSIONAL_PHONE);
    }
    // An error carries ids and the names of fields.
    for (const res of errorsSeen) {
      for (const value of [
        SERVICE_NAME,
        OTHER_SERVICE_NAME,
        SERVICE_DESCRIPTION,
        SERVICE_CATEGORY,
        PROFESSIONAL_NAME,
        PROFESSIONAL_PHONE,
      ]) {
        expect(res.body, `${res.statusCode}: ${res.body}`).not.toContain(value);
      }
    }

    const audit = JSON.stringify(await allAuditOf(org));
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of NEVER_LOGGED) {
      expect(audit, value).not.toContain(value);
      expect(logged, value).not.toContain(value);
    }
    // Nor a key, a key's prefix, a code or a token.
    for (const value of [p.key, p.prefix, other.key, other.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }
    for (const value of [p.key, other.key, person.code, person.token]) {
      expect(audit).not.toContain(value);
    }
  });
});

// ----- Who else reads the services table -----

describe("who else reads a service keeps getting what it got", () => {
  it("the calendar's free slots, the waiting list and the AI's suggested answers", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const calendarId = newId();
    await pool.query(
      `INSERT INTO calendars (id, organization_id, name, timezone)
       VALUES ($1,$2,'Example Calendar','America/Sao_Paulo')`,
      [calendarId, org],
    );
    const priced = await createService(org, admin, {
      name: SERVICE_NAME,
      duration_minutes: 50,
      price_cents: 123456,
    });
    const free = await createService(org, admin, {
      name: OTHER_SERVICE_NAME,
      duration_minutes: 30,
    });

    // The free slots: the service by its id, its name and its duration.
    const slots = await availability.getAvailableSlots({
      organizationId: org,
      calendarId,
      serviceId: priced.id,
      date: "2027-01-04",
    });
    expect(slots.service).toEqual({ id: priced.id, name: SERVICE_NAME, duration_minutes: 50 });

    // The AI's suggested answers: the active services, the price as a number
    // of currency units, null without one.
    expect(await faq.listFaqActiveServices(database(), org, 50)).toEqual([
      { name: SERVICE_NAME, duration_minutes: 50, price_amount: 1234.56, currency: "BRL" },
      { name: OTHER_SERVICE_NAME, duration_minutes: 30, price_amount: null, currency: "BRL" },
    ]);

    // What a booking reads to charge in advance: the decimal text of the price.
    const booking = await pool.query<{
      duration_minutes: number;
      max_concurrent: number;
      requires_prepayment: boolean;
      price_amount: string | null;
    }>(
      `SELECT duration_minutes, max_concurrent, requires_prepayment, price_amount
         FROM services
        WHERE id = $1 AND organization_id = $2 AND is_active = true`,
      [priced.id, org],
    );
    expect(booking.rows).toEqual([
      {
        duration_minutes: 50,
        max_concurrent: 1,
        requires_prepayment: false,
        price_amount: "1234.56",
      },
    ]);
    expect(Number(booking.rows[0]!.price_amount)).toBe(1234.56);

    // The waiting list: a service these routes create does not allow it, as before.
    expect(await waitlist.serviceAllowsWaitlist(org, priced.id)).toBe(false);

    // Deactivated: out of all three, as an inactive service always was.
    await call("DELETE", servicesUrl(org, `/${priced.id}`), admin);
    await expect(
      availability.getAvailableSlots({
        organizationId: org,
        calendarId,
        serviceId: priced.id,
        date: "2027-01-04",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await faq.listFaqActiveServices(database(), org, 50)).toEqual([
      { name: OTHER_SERVICE_NAME, duration_minutes: 30, price_amount: null, currency: "BRL" },
    ]);
    expect(free.is_active).toBe(true);
  });
});
