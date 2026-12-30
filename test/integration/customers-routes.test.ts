/**
 * Integration test — an organization's customers routes, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/customers          GET, POST
 *   /api/v1/organizations/{organization_id}/customers/search   POST
 *   /api/v1/organizations/{organization_id}/customers/{id}     GET, PATCH
 *   /api/v1/organizations/{organization_id}/customers/{id}/appointments   GET
 *
 * (What the appointments answer, the older reads without an organization in
 * the path and the channel's phone are in customers-card-reads.test.ts.)
 *
 * What it holds:
 *
 *  - who may do what, for every route of the table: by role and by module,
 *    for a Bevox login, a partner's person and a partner key, each refused
 *    before a body is checked or a customer is read;
 *  - one organization never reaches another's customer: its id answers
 *    exactly as one that does not exist, on every route with an id, and no
 *    list or search holds it;
 *  - personal data: a list and a search answer the id, the name and the end
 *    of the phone, never the whole phone, the e-mail or the notes;
 *  - the pages of a list: the total and the page come from one rule, and the
 *    order is stable when two customers have one name;
 *  - a search: by the name, by the digits of the phone, with what a person
 *    typed taken as letters;
 *  - what a person typed to search is in no log line, error, audit event,
 *    stored record or logged address, found or refused, even when the
 *    database fails;
 *  - the revision of a change, a stale one and several sent at once;
 *  - nothing written twice: the same request repeated, a change that changes
 *    nothing;
 *  - the audit trail of each write, with ids and names of fields only;
 *  - who else writes and reads the customers table (a channel's first
 *    message, the AI's booking tool) still gets what it got.
 *
 * With the three kinds of caller made the real way: Bevox logins through
 * their test seam (`x-test-clerk-organization` and `x-test-clerk-user`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true), each with a membership a
 * case seeds; a partner's person, with an access token obtained by a grant
 * (with the partner key) and its redeem (with the embed service secret); and
 * a partner key, issued at run time through the partners service. No key or
 * token is written in this file; the embed secrets are obviously fake, and
 * every name, phone, e-mail and note is synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed. The app
 * logs at trace level into an in-memory stream, so a case can read every
 * line: at that level, as at debug, the logger hides credentials only, so a
 * name or a phone handed to it would be there to see.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/customers-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as SeamContext from "@/modules/calendar/seam-context.js";
import type * as Channels from "@/modules/channels/repository.js";
import type * as CustomersPolicy from "@/modules/customers/policy.js";
import type * as CustomersRepository from "@/modules/customers/repository.js";
import type * as RouteTable from "@/modules/customers/route-table.js";
import type * as PartnerService from "@/modules/partners/service.js";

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

// Synthetic people: what must never reach a log line, an error or an audit event.
const CUSTOMER_NAME = "Test Customer Zircon";
const OTHER_CUSTOMER_NAME = "Test Customer Beryl";
const PHONE = "+00 (12) 3456-7890";
const PHONE_DIGITS = "001234567890";
const OTHER_PHONE = "+00 (98) 7654-3210";
const EMAIL = "customer.zircon@example.com";
const OTHER_EMAIL = "customer.beryl@example.com";
const NOTES = "Synthetic note: prefers mornings";
const OTHER_NOTES = "Synthetic note: changed by the test";
/** Each long enough that no id or number of a log line holds it by chance. */
const NEVER_LOGGED = [
  CUSTOMER_NAME,
  OTHER_CUSTOMER_NAME,
  "Zircon",
  "Beryl",
  PHONE,
  OTHER_PHONE,
  PHONE_DIGITS,
  "3456-7890",
  "34567890",
  "7654-3210",
  "76543210",
  EMAIL,
  OTHER_EMAIL,
  "customer.zircon",
  "customer.beryl",
  NOTES,
  OTHER_NOTES,
  "prefers mornings",
];

interface CardBody {
  id: string;
  organization_id: string;
  full_name: string;
  preferred_name: string | null;
  primary_phone: string | null;
  channel_phone: string | null;
  primary_email: string | null;
  notes_internal: string | null;
  ai_opt_out: boolean;
  status: string;
  revision: number;
}
interface LineBody {
  id: string;
  full_name: string;
  phone_tail: string | null;
}
interface PageBody {
  data: LineBody[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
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
interface StoredCustomer {
  id: string;
  full_name: string;
  preferred_name: string | null;
  primary_phone: string | null;
  primary_email: string | null;
  notes_internal: string | null;
  ai_opt_out: boolean;
  status: string;
  revision: number;
  deleted: boolean;
  consent_granted_at: string | null;
  updated_at: string;
}

type Route = (typeof RouteTable.CUSTOMER_ROUTES)[number];
type Method = "GET" | "POST" | "PATCH";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let routes: typeof RouteTable.CUSTOMER_ROUTES;
let channels: typeof Channels;
let seamContext: typeof SeamContext;
let customersRepository: typeof CustomersRepository;
let customersPolicy: typeof CustomersPolicy;
let database: () => Parameters<typeof CustomersRepository.listCustomerPage>[0];
let newId: () => string;
let flushRedis: () => Promise<unknown>;
let redisRecords: () => Promise<string[]>;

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
  // The most verbose level, which holds every line of the debug level too.
  // At both the logger hides credentials only: nothing personal is masked.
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
  ({ CUSTOMER_ROUTES: routes } = await import("@/modules/customers/route-table.js"));
  channels = await import("@/modules/channels/repository.js");
  seamContext = await import("@/modules/calendar/seam-context.js");
  customersRepository = await import("@/modules/customers/repository.js");
  customersPolicy = await import("@/modules/customers/policy.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
  redisRecords = async () => {
    const redis = getRedis();
    const records: string[] = [];
    for (const key of await redis.keys("*")) {
      const value = (await redis.type(key)) === "string" ? await redis.get(key) : null;
      records.push(`${key} ${value ?? ""}`);
    }
    return records;
  };
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM conversations`);
  await pool.query(`DELETE FROM customer_channels`);
  await pool.query(`DELETE FROM customer_facts`);
  await pool.query(`DELETE FROM customers`);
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

/** A customer written straight to the table, as a row from before these routes. */
async function seedCustomer(
  organizationId: string,
  over: {
    name?: string;
    phone?: string | null;
    email?: string | null;
    notes?: string | null;
    deleted?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO customers
       (id, organization_id, full_name, primary_phone, primary_email, notes_internal,
        consent_granted_at, deleted_at)
     VALUES ($1,$2,$3,$4,$5,$6,'2026-01-02T03:04:05Z', CASE WHEN $7::boolean THEN now() END)`,
    [
      id,
      organizationId,
      over.name ?? CUSTOMER_NAME,
      over.phone === undefined ? PHONE : over.phone,
      over.email === undefined ? EMAIL : over.email,
      over.notes === undefined ? NOTES : over.notes,
      over.deleted ?? false,
    ],
  );
  return id;
}

const STORED_COLUMNS = `id, full_name, preferred_name, primary_phone, primary_email, notes_internal,
                        ai_opt_out, status::text AS status, revision,
                        deleted_at IS NOT NULL AS deleted,
                        consent_granted_at::text AS consent_granted_at,
                        updated_at::text AS updated_at`;

async function stored(organizationId: string): Promise<StoredCustomer[]> {
  const res = await pool.query<StoredCustomer>(
    `SELECT ${STORED_COLUMNS} FROM customers WHERE organization_id = $1 ORDER BY id`,
    [organizationId],
  );
  return res.rows;
}

async function storedOne(customerId: string): Promise<StoredCustomer> {
  const res = await pool.query<StoredCustomer>(
    `SELECT ${STORED_COLUMNS} FROM customers WHERE id = $1`,
    [customerId],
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

/** The audit events about the organization's customers. */
async function auditOf(organizationId: string): Promise<AuditRow[]> {
  return (await allAuditOf(organizationId)).filter((event) => event.entity_type === "customer");
}

/** Everything a write could have changed in the organization: its customers and its audit trail. */
async function written(organizationId: string): Promise<string> {
  return JSON.stringify([await stored(organizationId), await allAuditOf(organizationId)]);
}

const customersUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/customers${path}`;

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

async function createCustomer(
  organizationId: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = {
    full_name: CUSTOMER_NAME,
    primary_phone: PHONE,
    primary_email: EMAIL,
    notes_internal: NOTES,
  },
): Promise<CardBody> {
  return bodyOf<CardBody>(await write("POST", customersUrl(organizationId), headers, body), 201);
}

function search(
  organizationId: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
  return call("POST", customersUrl(organizationId, "/search"), headers, body);
}

/** The names a search finds, in the order it answers them. */
async function found(
  organizationId: string,
  headers: Record<string, string>,
  q: string,
): Promise<string[]> {
  const page = bodyOf<PageBody>(await search(organizationId, headers, { q, per_page: 100 }));
  expect(page.pagination.total, q).toBe(page.data.length);
  return page.data.map((line) => line.full_name);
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
  const grant = await app.inject({
    method: "POST",
    url: "/api/v1/partner/embed-grants",
    headers: bearer(p.key),
    payload: {
      organization_id: organizationId,
      person: { external_id: `person-${role}-${modules.join("-")}`, name: "Test Person", role },
      modules,
      delivery: "direct",
    },
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await app.inject({
    method: "POST",
    url: "/api/v1/embed/grants/redeem",
    headers: bearer(EMBED_SERVICE_SECRET),
    payload: { code },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const body = redeem.json() as { access_token: string; person: { id: string } };
  return { token: body.access_token, personId: body.person.id, code };
}

const labelOf = (route: Route) => `${route.method} /customers${route.path}`;

/**
 * The minimum role of each route, written here and not read from the table:
 * a table that asked less of a route would otherwise be believed.
 */
const MINIMUM: Record<string, Role> = {
  "GET /customers": "operator",
  "POST /customers/search": "operator",
  "POST /customers": "operator",
  "GET /customers/:id": "operator",
  "PATCH /customers/:id": "operator",
  "GET /customers/:id/appointments": "operator",
};
const minimumOf = (route: Route): Role => MINIMUM[labelOf(route)]!;
/** The routes that write, by what they are: never by what the table says of itself. */
const writes = (route: Route) =>
  route.method === "PATCH" || (route.method === "POST" && route.path === "");
const successOf = (route: Route) => (route.method === "POST" && route.path === "" ? 201 : 200);

/** A concrete URL and a body the route takes, for a customer of the organization. */
function sample(
  route: Route,
  organizationId: string,
  customerId: string,
): { url: string; body: unknown } {
  const url = customersUrl(organizationId, route.path.replace(":id", customerId));
  if (route.path === "/search") return { url, body: { q: "Zircon" } };
  if (route.method === "POST") {
    return { url, body: { full_name: OTHER_CUSTOMER_NAME, primary_phone: OTHER_PHONE } };
  }
  if (route.method === "PATCH")
    return { url, body: { base_revision: 1, notes_internal: OTHER_NOTES } };
  return { url, body: undefined };
}

/**
 * The same route asked in a way no handler would take: a path id that is no
 * UUID, a body out of its format and no Idempotency-Key. A caller the guards
 * refuse must get its 403 all the same: nothing of the request was looked at.
 */
function garbage(route: Route, organizationId: string): { url: string; body: unknown } {
  const url = customersUrl(organizationId, route.path.replace(":id", "not-a-uuid"));
  const takesBody = route.method === "POST" || route.method === "PATCH";
  return { url, body: takesBody ? { nonsense: true } : undefined };
}

/** Calls a route as its sample says, with an Idempotency-Key on a write. */
function callSample(
  route: Route,
  headers: Record<string, string>,
  { url, body }: { url: string; body: unknown },
): Promise<LightMyRequestResponse> {
  return call(route.method, url, { ...headers, ...(writes(route) ? idem() : {}) }, body);
}

/** Runs `work` with a table or a column of the throw-away database renamed, then puts it back. */
async function withBroken<T>(breakIt: string, mendIt: string, work: () => Promise<T>): Promise<T> {
  await pool.query(breakIt);
  try {
    return await work();
  } finally {
    await pool.query(mendIt);
  }
}

// ----- The table -----

describe("the table these cases walk", () => {
  it("has the six routes, and every one has its minimum written in this file", () => {
    expect(routes.map(labelOf)).toEqual([
      "GET /customers",
      "POST /customers/search",
      "POST /customers",
      "GET /customers/:id",
      "PATCH /customers/:id",
      "GET /customers/:id/appointments",
    ]);
    expect(routes.map(labelOf).sort()).toEqual(Object.keys(MINIMUM).sort());
    expect(routes.filter(writes).map(labelOf)).toEqual(["POST /customers", "PATCH /customers/:id"]);
  });
});

// ----- A Bevox login -----

describe("a Bevox login, by its role", () => {
  for (const role of ROLES) {
    it(`a ${role} does what its role reaches, and gets 403 on the rest`, async () => {
      const org = await seedOrganization();
      await seedLogin(org, role);
      for (const route of routes) {
        const customerId = await seedCustomer(org);
        const allowed = reaches(role, minimumOf(route));
        const before = await written(org);
        const res = await callSample(route, asRole(org, role), sample(route, org, customerId));
        if (allowed) {
          expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(successOf(route));
          continue;
        }
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res), labelOf(route)).toMatchObject({ code: "FORBIDDEN" });
        expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: minimumOf(route) });
        // Nothing of a customer is in the refusal, and nothing was written.
        expect(res.body, labelOf(route)).not.toContain("Zircon");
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

  it("the reception does everything; the professional reaches nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const refusedFor = async (role: Role) => {
      const refused: string[] = [];
      for (const route of routes) {
        const customerId = await seedCustomer(org);
        const res = await callSample(route, asRole(org, role), sample(route, org, customerId));
        if (res.statusCode === 403) refused.push(labelOf(route));
        else
          expect(res.statusCode, `${role} ${labelOf(route)}: ${res.body}`).toBe(successOf(route));
      }
      return refused;
    };
    expect(await refusedFor("professional_viewer")).toEqual(routes.map(labelOf));
    expect(await auditOf(org)).toEqual([]);
    expect((await stored(org)).every((row) => row.revision === 1)).toBe(true);
    expect(await refusedFor("operator")).toEqual([]);
    expect((await auditOf(org)).map((event) => event.action)).toEqual([
      "customer.created",
      "customer.updated",
    ]);
  });

  it("401 without credentials, on every route", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      const res = await callSample(route, {}, sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(401);
      expect(res.body, labelOf(route)).not.toContain("Zircon");
    }
    expect(await written(org)).toBe(before);
  });

  it("a login with no membership in the organization gets 403 on every route, whatever the id", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization("Example Organization B");
    // An owner, but of another organization.
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      for (const id of [customerId, newId()]) {
        const res = await callSample(route, asLogin(org, OUTSIDER_LOGIN), sample(route, org, id));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
        // The one refusal of a login without access: it names no role and no module.
        expect(errorOf(res).details, labelOf(route)).toBeUndefined();
        expect(res.body, labelOf(route)).not.toContain("Zircon");
      }
    }
    expect(await written(org)).toBe(before);
  });
});

describe("a Bevox login, by its modules", () => {
  it("an owner without the customers module gets 403 on every route", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["customers"] });
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      for (const asked of [sample(route, org, customerId), garbage(route, org)]) {
        const res = await call(route.method, asked.url, asRole(org, "owner"), asked.body);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res), labelOf(route)).toMatchObject({ code: "FORBIDDEN" });
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "customers" });
        expect(res.body, labelOf(route)).not.toContain("Zircon");
      }
    }
    expect(await written(org)).toBe(before);
  });

  it("another area does not open this one: the services and the agenda are not the customers", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["customers"] });
    const customerId = await seedCustomer(org);
    // The same login still reaches the services, which it kept.
    const services = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${org}/services`,
      headers: asRole(org, "admin"),
    });
    expect(services.statusCode, services.body).toBe(200);
    const card = await call("GET", customersUrl(org, `/${customerId}`), asRole(org, "admin"));
    expect(card.statusCode, card.body).toBe(403);
    expect(errorOf(card).details).toEqual({ module: "customers" });
  });

  it("an access profile the organization made gives the routes only once it holds the module", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "operator");
    const profileId = newId();
    await pool.query(
      `INSERT INTO access_profiles (id, organization_id, key, name, role, modules)
       VALUES ($1,$2,NULL,'Front desk','operator',$3::jsonb)`,
      [profileId, org, JSON.stringify([{ module: "faq", hidden: [] }])],
    );
    await pool.query(`UPDATE memberships SET profile_id = $1 WHERE id = $2`, [
      profileId,
      membershipId,
    ]);
    const customerId = await seedCustomer(org);
    for (const route of routes) {
      const res = await callSample(route, asRole(org, "operator"), sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "customers" });
    }
    expect((await storedOne(customerId)).revision).toBe(1);

    // The module is marked in the profile: the next request passes.
    await pool.query(`UPDATE access_profiles SET modules = $1::jsonb WHERE id = $2`, [
      JSON.stringify([
        { module: "faq", hidden: [] },
        { module: "customers", hidden: [] },
      ]),
      profileId,
    ]);
    const read = await call("GET", customersUrl(org), asRole(org, "operator"));
    expect(read.statusCode, read.body).toBe(200);
  });

  it("the role is told before the module: a professional given the module still reads required_role", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "professional_viewer");
    // Even with the module forced into its adjustments, the role does not reach it.
    await setMemberAdjustments(pool, membershipId, { add_modules: ["customers"] });
    const customerId = await seedCustomer(org);
    for (const route of routes) {
      const res = await callSample(
        route,
        asRole(org, "professional_viewer"),
        sample(route, org, customerId),
      );
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: "operator" });
    }
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without customers among its modules gets 403 on every route", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "owner", ["agenda", "faq", "services"]);
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      for (const asked of [sample(route, org, customerId), garbage(route, org)]) {
        const res = await call(route.method, asked.url, bearer(person.token), asked.body);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "customers" });
        expect(res.body, labelOf(route)).not.toContain("Zircon");
      }
    }
    expect(await written(org)).toBe(before);
  });

  it("an operator with customers does everything, recorded as the partner's person", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["customers"]);
    for (const route of routes) {
      const customerId = await seedCustomer(org);
      const res = await callSample(route, bearer(person.token), sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(successOf(route));
    }
    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual(["customer.created", "customer.updated"]);
    for (const event of audit) {
      expect(event).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
      expect(event.after_json).toMatchObject({ partner_person_id: person.personId });
    }
  });

  it("a professional_viewer gets 403 on every route, even when the partner asks for the module", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "professional_viewer", ["customers", "agenda"]);
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      for (const asked of [sample(route, org, customerId), garbage(route, org)]) {
        const res = await call(route.method, asked.url, bearer(person.token), asked.body);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
        expect(res.body, labelOf(route)).not.toContain("Zircon");
      }
    }
    expect(await written(org)).toBe(before);
  });

  it("is refused on the next request once its stored access loses the module, whatever its token says", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["customers"]);
    const customerId = await seedCustomer(org);
    const first = await call("GET", customersUrl(org, `/${customerId}`), bearer(person.token));
    expect(first.statusCode, first.body).toBe(200);

    const row = await pool.query<{ membership_id: string }>(
      `SELECT membership_id FROM partner_people WHERE id = $1`,
      [person.personId],
    );
    await setMemberAdjustments(pool, row.rows[0]!.membership_id, {
      remove_modules: ["customers"],
    });
    for (const route of routes) {
      const res = await callSample(route, bearer(person.token), sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "customers" });
    }
    expect((await storedOne(customerId)).revision).toBe(1);
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("does everything in an organization of its own, recorded with its key's prefix", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const key = bearer(p.key);

    const created = await createCustomer(org, key);
    expect(created).toMatchObject({ full_name: CUSTOMER_NAME, primary_phone: PHONE, revision: 1 });
    const changed = bodyOf<CardBody>(
      await write("PATCH", customersUrl(org, `/${created.id}`), key, {
        base_revision: 1,
        notes_internal: OTHER_NOTES,
      }),
    );
    expect(changed).toMatchObject({ notes_internal: OTHER_NOTES, revision: 2 });
    expect(bodyOf<CardBody>(await call("GET", customersUrl(org, `/${created.id}`), key))).toEqual(
      changed,
    );
    const line = { id: created.id, full_name: CUSTOMER_NAME, phone_tail: "7890" };
    expect(bodyOf<PageBody>(await call("GET", customersUrl(org), key)).data).toEqual([line]);
    expect(bodyOf<PageBody>(await search(org, key, { q: "zircon" })).data).toEqual([line]);

    const audit = await auditOf(org);
    expect(audit.map((a) => a.action)).toEqual(["customer.created", "customer.updated"]);
    for (const event of audit) {
      expect(event).toMatchObject({
        entity_type: "customer",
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
    const customerId = await seedCustomer(org);
    const before = await written(org);
    for (const route of routes) {
      const res = await callSample(route, bearer(other.key), sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
      expect(res.body, labelOf(route)).not.toContain("Zircon");
    }
    expect(await written(org)).toBe(before);
  });
});

// ----- One organization never reaches another's -----

describe("a customer of another organization", () => {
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
    const person = await personOf(p, orgA, "admin", ["customers"]);
    const foreign = await seedCustomer(orgB, { name: OTHER_CUSTOMER_NAME, phone: OTHER_PHONE });
    const beforeB = await written(orgB);

    const withId = routes.filter((route) => route.path.includes(":id"));
    expect(withId.map(labelOf)).toEqual([
      "GET /customers/:id",
      "PATCH /customers/:id",
      "GET /customers/:id/appointments",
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
        // Nothing of the other organization's customer is said.
        for (const value of [OTHER_CUSTOMER_NAME, "Beryl", OTHER_PHONE, "7654-3210"]) {
          expect(other.body, `${who} ${labelOf(route)}`).not.toContain(value);
        }
      }
      // A change with the right revision of the other's customer is still a 404, not a write.
      const guessed = await write("PATCH", customersUrl(orgA, `/${foreign}`), headers, {
        base_revision: 1,
        full_name: "Taken Over",
      });
      expect(guessed.statusCode, `${who}: ${guessed.body}`).toBe(404);
      // And a wrong revision does not say that the customer exists.
      const probed = await write("PATCH", customersUrl(orgA, `/${foreign}`), headers, {
        base_revision: 9,
        full_name: "Taken Over",
      });
      expect(probed.statusCode, `${who}: ${probed.body}`).toBe(404);
    }
    expect(await written(orgB)).toBe(beforeB);
    expect(await auditOf(orgA)).toEqual([]);
  });

  it("is in no list and no search, by its name or by its phone, for each kind of caller", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "operator");
    const p = await partnerOwning(orgA);
    const person = await personOf(p, orgA, "operator", ["customers"]);
    const own = await seedCustomer(orgA);
    // The same name and the same phone in the other organization, and one only there.
    await seedCustomer(orgB);
    await seedCustomer(orgB, { name: OTHER_CUSTOMER_NAME, phone: OTHER_PHONE });

    const callers: Array<[string, Record<string, string>]> = [
      ["login", asRole(orgA, "operator")],
      ["partner key", bearer(p.key)],
      ["partner's person", bearer(person.token)],
    ];
    for (const [who, headers] of callers) {
      const list = bodyOf<PageBody>(await call("GET", customersUrl(orgA), headers));
      expect(
        list.data.map((line) => line.id),
        who,
      ).toEqual([own]);
      expect(list.pagination.total, who).toBe(1);
      for (const q of ["Zircon", "Test Customer", "3456-7890", "34567890", "customer", "st"]) {
        const page = bodyOf<PageBody>(await search(orgA, headers, { q }));
        expect(
          page.data.map((line) => line.id),
          `${who} ${q}`,
        ).toEqual([own]);
        expect(page.pagination.total, `${who} ${q}`).toBe(1);
      }
      // What only the other organization has is not found at all.
      for (const q of ["Beryl", "7654-3210", "76543210", "(98) 7654"]) {
        const page = bodyOf<PageBody>(await search(orgA, headers, { q }));
        expect(page, `${who} ${q}`).toEqual({
          data: [],
          pagination: { page: 1, per_page: 25, total: 0, total_pages: 1 },
        });
      }
    }
  });

  it("its organization is closed to who is not of it", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    const foreign = await seedCustomer(orgB, { name: OTHER_CUSTOMER_NAME });
    // The other organization in the path: the login is no member of it.
    for (const route of routes) {
      const res = await callSample(route, asRole(orgB, "owner"), sample(route, orgB, foreign));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(res.body).not.toContain("Beryl");
    }
    expect((await storedOne(foreign)).revision).toBe(1);
  });

  it("a deleted customer is one that does not exist: no card, no change, no list, no search", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const kept = await seedCustomer(org, { name: OTHER_CUSTOMER_NAME, phone: OTHER_PHONE });
    const deleted = await seedCustomer(org, { deleted: true });
    const before = await written(org);

    const unknown = newId();
    const card = await call("GET", customersUrl(org, `/${deleted}`), operator);
    const none = await call("GET", customersUrl(org, `/${unknown}`), operator);
    expect(card.statusCode, card.body).toBe(404);
    expect(shapeOf(card, deleted)).toBe(shapeOf(none, unknown));
    expect(errorOf(card).message).toBe(`Customer "${deleted}" not found`);
    const change = await write("PATCH", customersUrl(org, `/${deleted}`), operator, {
      base_revision: 1,
      full_name: "Back Again",
    });
    expect(change.statusCode, change.body).toBe(404);
    const list = bodyOf<PageBody>(await call("GET", customersUrl(org), operator));
    expect(list.data.map((line) => line.id)).toEqual([kept]);
    expect(list.pagination.total).toBe(1);
    expect(await found(org, operator, "Zircon")).toEqual([]);
    expect(await found(org, operator, "3456-7890")).toEqual([]);
    expect(await written(org)).toBe(before);
  });
});

// ----- Personal data -----

describe("a line of a list", () => {
  it("has the id, the name and the end of the phone, and never the phone, the e-mail or the notes", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const first = await seedCustomer(org);
    const second = await seedCustomer(org, {
      name: OTHER_CUSTOMER_NAME,
      phone: OTHER_PHONE,
      email: OTHER_EMAIL,
      notes: OTHER_NOTES,
    });

    const answers = [
      await call("GET", customersUrl(org), operator),
      await call("GET", customersUrl(org, "?page=1&per_page=100"), operator),
      await search(org, operator, { q: "Test Customer" }),
      await search(org, operator, { q: "3456-7890" }),
      await search(org, operator, { q: "customer", page: 1, per_page: 1 }),
    ];
    for (const res of answers) {
      const page = bodyOf<PageBody>(res);
      expect(Object.keys(page).sort()).toEqual(["data", "pagination"]);
      expect(page.data.length).toBeGreaterThan(0);
      for (const line of page.data) {
        expect(Object.keys(line).sort()).toEqual(["full_name", "id", "phone_tail"]);
        expect(line.phone_tail).toMatch(/^\d{4}$/);
      }
      for (const value of [
        PHONE,
        OTHER_PHONE,
        PHONE_DIGITS,
        "3456-7890",
        "34567890",
        "7654-3210",
        "(12)",
        "(98)",
        EMAIL,
        OTHER_EMAIL,
        "example.com",
        NOTES,
        OTHER_NOTES,
        "Synthetic note",
        "notes",
        "mail",
        "primary",
      ]) {
        expect(res.body, value).not.toContain(value);
      }
    }
    expect(bodyOf<PageBody>(answers[0]!).data).toEqual([
      { id: second, full_name: OTHER_CUSTOMER_NAME, phone_tail: "3210" },
      { id: first, full_name: CUSTOMER_NAME, phone_tail: "7890" },
    ]);

    // Only the card has them.
    const card = bodyOf<CardBody>(await call("GET", customersUrl(org, `/${first}`), operator));
    expect(card).toEqual({
      id: first,
      organization_id: org,
      full_name: CUSTOMER_NAME,
      preferred_name: null,
      primary_phone: PHONE,
      channel_phone: null,
      primary_email: EMAIL,
      notes_internal: NOTES,
      ai_opt_out: false,
      status: "active",
      revision: 1,
    });
  });

  it("ends a phone by its last four digits, however it was written, and has none under four", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const cases: Array<[name: string, phone: string | null, tail: string | null]> = [
      ["Tail A formatted", "+00 (12) 3456-7890", "7890"],
      ["Tail B plain", "5500900000042", "0042"],
      ["Tail C spaced", "00 1 2 3 4", "1234"],
      ["Tail D dashed", "12-34", "1234"],
      ["Tail E three digits", "123", null],
      ["Tail F no digit", "call the office", null],
      ["Tail G empty", "", null],
      ["Tail H none", null, null],
      ["Tail I letters around", "ext. 99-8877 (work)", "8877"],
    ];
    for (const [name, phone] of cases) await seedCustomer(org, { name, phone });
    const list = bodyOf<PageBody>(await call("GET", customersUrl(org), asRole(org, "operator")));
    expect(list.data.map((line) => [line.full_name, line.phone_tail])).toEqual(
      cases.map(([name, , tail]) => [name, tail]),
    );
  });
});

// ----- The pages of a list -----

describe("the pages of the list", () => {
  const NAMES = [
    "Page beta",
    "Page Alpha",
    "page alpha",
    "Page Same",
    "Page Same",
    "Page Same",
    "Page delta",
    "Page Charlie",
    "page echo",
    "Page Same",
    "PAGE FOXTROT",
  ];

  async function seedPages(org: string): Promise<Map<string, string>> {
    const nameOf = new Map<string, string>();
    for (const name of NAMES) nameOf.set(await seedCustomer(org, { name, phone: null }), name);
    return nameOf;
  }

  /** Every page of the list, walked to the end, with the total each page said. */
  async function walk(
    read: (page: number) => Promise<LightMyRequestResponse>,
  ): Promise<{ lines: LineBody[]; totals: number[]; sizes: number[] }> {
    const lines: LineBody[] = [];
    const totals: number[] = [];
    const sizes: number[] = [];
    for (let page = 1; page <= 50; page++) {
      const body = bodyOf<PageBody>(await read(page));
      totals.push(body.pagination.total);
      sizes.push(body.data.length);
      expect(body.pagination.page).toBe(page);
      if (page > body.pagination.total_pages) break;
      lines.push(...body.data);
    }
    return { lines, totals, sizes };
  }

  it("is by name ignoring case, and two customers with one name keep their places on every page", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const nameOf = await seedPages(org);

    const whole = bodyOf<PageBody>(await call("GET", customersUrl(org, "?per_page=100"), operator));
    expect(whole.pagination).toEqual({ page: 1, per_page: 100, total: 11, total_pages: 1 });
    expect(whole.data.map((line) => line.id).sort()).toEqual([...nameOf.keys()].sort());
    // By the name without its case.
    const lowered = whole.data.map((line) => line.full_name.toLowerCase());
    expect(lowered).toEqual([...lowered].sort());
    expect(lowered[0]).toBe("page alpha");
    expect(lowered.at(-1)).toBe("page same");
    // Those with one name come in the order of their ids, always.
    const same = whole.data.filter((line) => line.full_name === "Page Same").map((line) => line.id);
    expect(same).toHaveLength(4);
    expect(same).toEqual([...same].sort());

    // Page by page, in every size: the same customers in the same order, each once.
    for (const perPage of [1, 2, 3, 4, 5, 10, 11, 25]) {
      const walked = await walk((page) =>
        call("GET", customersUrl(org, `?page=${page}&per_page=${perPage}`), operator),
      );
      expect(walked.lines, `per_page ${perPage}`).toEqual(whole.data);
      // The total every page says is the number of customers the pages hold.
      expect(new Set(walked.totals), `per_page ${perPage}`).toEqual(new Set([11]));
      expect(walked.lines).toHaveLength(11);
    }
    // Asked twice, the same answer.
    const again = await call("GET", customersUrl(org, "?page=2&per_page=3"), operator);
    const once = await call("GET", customersUrl(org, "?page=2&per_page=3"), operator);
    expect(again.json()).toEqual(once.json());
  });

  it("says the total and the pages of what it lists, and a page past the last is empty", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedPages(org);
    // What the total must not count: a deleted customer and another organization's.
    await seedCustomer(org, { name: "Page Deleted", deleted: true });
    await seedCustomer(await seedOrganization("Example Organization B"), { name: "Page Foreign" });

    const pageOf = async (query: string) =>
      bodyOf<PageBody>(await call("GET", customersUrl(org, query), operator));
    const first = await pageOf("");
    expect(first.pagination).toEqual({ page: 1, per_page: 25, total: 11, total_pages: 1 });
    expect(first.data).toHaveLength(11);
    expect((await pageOf("?per_page=4")).pagination).toEqual({
      page: 1,
      per_page: 4,
      total: 11,
      total_pages: 3,
    });
    const last = await pageOf("?page=3&per_page=4");
    expect(last.data).toHaveLength(3);
    const past = await pageOf("?page=4&per_page=4");
    expect(past).toEqual({
      data: [],
      pagination: { page: 4, per_page: 4, total: 11, total_pages: 3 },
    });
    // What is out of range is brought into it, never refused.
    expect((await pageOf("?page=0&per_page=1000")).pagination).toMatchObject({
      page: 1,
      per_page: 100,
    });
    expect((await pageOf("?page=abc&per_page=abc")).pagination).toMatchObject({
      page: 1,
      per_page: 25,
    });
    expect((await pageOf("?page=1e30&per_page=100")).data).toEqual([]);
    // No customer at all: one empty page.
    const empty = await seedOrganization("Example Organization C");
    await seedLogin(empty, "operator", OUTSIDER_LOGIN);
    expect(
      bodyOf<PageBody>(await call("GET", customersUrl(empty), asLogin(empty, OUTSIDER_LOGIN))),
    ).toEqual({ data: [], pagination: { page: 1, per_page: 25, total: 0, total_pages: 1 } });
  });

  it("a search has the same pages: its total is of what it finds, in the list's order", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedPages(org);
    await seedCustomer(org, { name: "Someone Else", phone: null });
    await seedCustomer(org, { name: "Page Deleted", deleted: true });

    const whole = bodyOf<PageBody>(await call("GET", customersUrl(org, "?per_page=100"), operator));
    for (const [q, expected] of [
      ["page", whole.data.filter((line) => /page/i.test(line.full_name))],
      ["Same", whole.data.filter((line) => line.full_name === "Page Same")],
      ["alpha", whole.data.filter((line) => /alpha/i.test(line.full_name))],
      ["nobody here", []],
    ] as const) {
      const all = bodyOf<PageBody>(await search(org, operator, { q, per_page: 100 }));
      expect(all.data, q).toEqual(expected);
      expect(all.pagination, q).toEqual({
        page: 1,
        per_page: 100,
        total: expected.length,
        total_pages: 1,
      });
      for (const perPage of [1, 2, 3, 7]) {
        const walked = await walk((page) => search(org, operator, { q, page, per_page: perPage }));
        expect(walked.lines, `${q} per_page ${perPage}`).toEqual(expected);
        expect(new Set(walked.totals), `${q} per_page ${perPage}`).toEqual(
          new Set([expected.length]),
        );
      }
    }
    expect(bodyOf<PageBody>(await search(org, operator, { q: "page" })).pagination).toEqual({
      page: 1,
      per_page: 25,
      total: 11,
      total_pages: 1,
    });
  });
});

// ----- A search -----

describe("a search", () => {
  it("finds by a part of the name, whatever its case, and counts accents", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedCustomer(org, { name: "Marina Synthetic Duarte", phone: null });
    await seedCustomer(org, { name: "Mario Synthetic", phone: null });
    await seedCustomer(org, { name: "João Synthetic", phone: null });
    await seedCustomer(org, { name: "Joao Plain", phone: null });

    expect(await found(org, operator, "mar")).toEqual([
      "Marina Synthetic Duarte",
      "Mario Synthetic",
    ]);
    expect(await found(org, operator, "MARINA")).toEqual(["Marina Synthetic Duarte"]);
    expect(await found(org, operator, "duarte")).toEqual(["Marina Synthetic Duarte"]);
    expect(await found(org, operator, "ina Syn")).toEqual(["Marina Synthetic Duarte"]);
    expect(await found(org, operator, "  Mario  ")).toEqual(["Mario Synthetic"]);
    // An accent is a letter of its own.
    expect(await found(org, operator, "João")).toEqual(["João Synthetic"]);
    expect(await found(org, operator, "joão")).toEqual(["João Synthetic"]);
    expect(await found(org, operator, "Joao")).toEqual(["Joao Plain"]);
    expect(await found(org, operator, "Nobody")).toEqual([]);
    // Only the name: not the e-mail, not the notes.
    await seedCustomer(org, {
      name: "Hidden Fields",
      phone: null,
      email: "findme.quartz@example.com",
      notes: "the note says obsidian",
    });
    expect(await found(org, operator, "quartz")).toEqual([]);
    expect(await found(org, operator, "obsidian")).toEqual([]);
    expect(await found(org, operator, "example.com")).toEqual([]);
  });

  it("takes %, _ and \\ as letters a person typed, never as wildcards", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    for (const name of [
      "100% Cotton",
      "100 Percent",
      "under_score",
      "underXscore",
      "back\\slash",
      "backslash",
      "plain name",
    ]) {
      await seedCustomer(org, { name, phone: null });
    }
    expect(await found(org, operator, "100%")).toEqual(["100% Cotton"]);
    expect(await found(org, operator, "0% C")).toEqual(["100% Cotton"]);
    expect(await found(org, operator, "r_s")).toEqual(["under_score"]);
    expect(await found(org, operator, "k\\s")).toEqual(["back\\slash"]);
    // A wildcard alone finds what has that character, not everything.
    expect(await found(org, operator, "%%")).toEqual([]);
    expect(await found(org, operator, "__")).toEqual([]);
    expect(await found(org, operator, "%a%")).toEqual([]);
    expect(await found(org, operator, "_a")).toEqual([]);
    expect(await found(org, operator, "\\\\")).toEqual([]);
    expect(await found(org, operator, "% C")).toEqual(["100% Cotton"]);
    expect(await found(org, operator, "d_")).toEqual([]);
    // And what looks like SQL is letters too.
    expect(await found(org, operator, "' OR '1'='1")).toEqual([]);
    expect(await found(org, operator, "plain'; --")).toEqual([]);
    expect(await stored(org)).toHaveLength(7);
  });

  it("finds by the digits of the phone from three digits on, however the phone is stored or typed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedCustomer(org, { name: "Phone Formatted", phone: "+00 (12) 3456-7890" });
    await seedCustomer(org, { name: "Phone Plain", phone: "5500912340042" });
    await seedCustomer(org, { name: "Phone Dotted", phone: "00.98.7654.3210" });
    await seedCustomer(org, { name: "Phone None", phone: null });
    await seedCustomer(org, { name: "Phone Words", phone: "call the office" });

    // The same digits, typed in any way.
    for (const q of [
      "3456",
      "34567890",
      "3456-7890",
      "(12) 3456",
      "12 34 56 78 90",
      "345",
      "+00 12",
    ]) {
      expect(await found(org, operator, q), q).toEqual(["Phone Formatted"]);
    }
    expect(await found(org, operator, "+55 (00) 91234")).toEqual(["Phone Plain"]);
    expect(await found(org, operator, "912340042")).toEqual(["Phone Plain"]);
    expect(await found(org, operator, "98.7654")).toEqual(["Phone Dotted"]);
    expect(await found(org, operator, "9876543210")).toEqual(["Phone Dotted"]);
    // Digits of two phones.
    expect(await found(org, operator, "0042")).toEqual(["Phone Plain"]);
    expect(await found(org, operator, "000")).toEqual([]);
    expect(await found(org, operator, "009")).toEqual(["Phone Dotted", "Phone Plain"]);
    // Under three digits the phone is not looked at.
    expect(await found(org, operator, "34")).toEqual([]);
    expect(await found(org, operator, "4 2")).toEqual([]);
    expect(await found(org, operator, "(1)")).toEqual([]);
    // Digits in another order, or not all there, are not the phone.
    expect(await found(org, operator, "7890-3456")).toEqual([]);
    expect(await found(org, operator, "34567891")).toEqual([]);
    // A name is still found by a term that has no digit, phone or not.
    expect(await found(org, operator, "phone n")).toEqual(["Phone None"]);
  });

  it("a name with digits is still found by its name", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedCustomer(org, { name: "Annex 4711 Tenant", phone: null });
    await seedCustomer(org, { name: "Room 12", phone: "+00 (47) 1100-0000" });
    await seedCustomer(org, { name: "Plain Tenant", phone: "0047 11" });
    await seedCustomer(org, { name: "Suite 905 Guest", phone: null });

    // By the name, whole, and by the phones that hold the digits.
    expect(await found(org, operator, "4711")).toEqual([
      "Annex 4711 Tenant",
      "Plain Tenant",
      "Room 12",
    ]);
    expect(await found(org, operator, "Annex 4711")).toEqual([
      "Annex 4711 Tenant",
      "Plain Tenant",
      "Room 12",
    ]);
    // Two digits: by the name only.
    expect(await found(org, operator, "47")).toEqual(["Annex 4711 Tenant"]);
    expect(await found(org, operator, "Room 12")).toEqual(["Room 12"]);
    expect(await found(org, operator, "12")).toEqual(["Room 12"]);
    expect(await found(org, operator, "Annex 47")).toEqual(["Annex 4711 Tenant"]);
    // Three digits that are in a name and in no phone.
    expect(await found(org, operator, "905")).toEqual(["Suite 905 Guest"]);
    // Three digits of a name that two phones hold as well: all three.
    expect(await found(org, operator, "711 T")).toEqual([
      "Annex 4711 Tenant",
      "Plain Tenant",
      "Room 12",
    ]);
  });

  it("refuses a term out of its bounds and a body with anything else, repeating nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await seedCustomer(org);
    const term = "Zircon 3456-7890";
    for (const body of [
      {},
      { q: "" },
      { q: "Z" },
      { q: "  Z  " },
      { q: `${term} ${"x".repeat(80)}` },
      { q: 34567890 },
      { q: [term] },
      { q: term, page: 0 },
      { q: term, page: 1.5 },
      { q: term, per_page: 0 },
      { q: term, per_page: 101 },
      { q: term, per_page: "25" },
      { q: term, name: term },
      { q: term, [term]: true },
      { q: term, organization_id: org },
    ]) {
      const res = await search(org, operator, body);
      expect(res.statusCode, `${JSON.stringify(body).slice(0, 60)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      // Without the request's own id, which is random.
      const said = JSON.stringify(errorOf(res));
      for (const value of [term, "Zircon", "3456", "7890"]) {
        expect(said, `${JSON.stringify(body).slice(0, 60)}: ${said}`).not.toContain(value);
      }
    }
    // Eighty characters after the trim are taken.
    const long = await search(org, operator, { q: `  ${"x".repeat(80)}  ` });
    expect(long.statusCode, long.body).toBe(200);
    // No body at all.
    const none = await call("POST", customersUrl(org, "/search"), operator);
    expect(none.statusCode, none.body).toBe(400);
  });

  it("is a read: no Idempotency-Key, nothing written, and a term in the address is not read", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const id = await seedCustomer(org);
    await seedCustomer(org, { name: OTHER_CUSTOMER_NAME, phone: OTHER_PHONE });
    const before = await written(org);

    const line = { id, full_name: CUSTOMER_NAME, phone_tail: "7890" };
    for (let i = 0; i < 3; i++) {
      const res = await search(org, operator, { q: "Zircon" });
      expect(bodyOf<PageBody>(res).data).toEqual([line]);
      expect(res.headers["idempotent-replay"]).toBeUndefined();
    }
    // The same key on two different searches: each is answered for itself.
    const key = idem();
    const one = await search(org, { ...operator, ...key }, { q: "Zircon" });
    const two = await search(org, { ...operator, ...key }, { q: "Beryl" });
    expect(bodyOf<PageBody>(one).data.map((l) => l.full_name)).toEqual([CUSTOMER_NAME]);
    expect(bodyOf<PageBody>(two).data.map((l) => l.full_name)).toEqual([OTHER_CUSTOMER_NAME]);
    expect(two.headers["idempotent-replay"]).toBeUndefined();

    // A term in the address is not a search: the body's is, and the list reads none.
    const addressed = await call("POST", customersUrl(org, "/search?q=Beryl"), operator, {
      q: "Zircon",
    });
    expect(bodyOf<PageBody>(addressed).data).toEqual([line]);
    const missing = await call("POST", customersUrl(org, "/search?q=Zircon"), operator, {});
    expect(missing.statusCode, missing.body).toBe(400);
    const list = bodyOf<PageBody>(await call("GET", customersUrl(org, "?q=Zircon"), operator));
    expect(list.pagination.total).toBe(2);

    expect(await written(org)).toBe(before);
    // No answer of a search is kept for a repeat, and no record holds a term.
    for (const record of await redisRecords()) {
      expect(record.startsWith("idempotency:"), record.slice(0, 40)).toBe(false);
      expect(record).not.toMatch(/Zircon|Beryl/);
    }
  });
});

// ----- What a person typed never leaves the request -----

describe("what a person typed to search", () => {
  it("is in no log line, error, audit event, stored record or logged address, found or refused", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const ownerId = await seedLogin(org, "owner");
    await setMemberAdjustments(pool, ownerId, { remove_modules: ["customers"] });
    const operator = asRole(org, "operator");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["customers"]);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    await seedCustomer(org);
    await seedCustomer(org, { name: OTHER_CUSTOMER_NAME, phone: OTHER_PHONE, email: OTHER_EMAIL });

    // Each term is one word no log line has by itself.
    const terms = {
      foundByName: "Zircon",
      foundByPhone: "3456-7890",
      foundByDigits: "76543210",
      nothing: "Feldspar-Nobody",
      wildcard: "Feldspar%_\\Wild",
      tooLong: `Feldspar-Long ${"x".repeat(80)}`,
      unknownKey: "Feldspar-Key",
      wrongType: "Feldspar-Array",
      badPage: "Feldspar-Paged",
      byProfessional: "Feldspar-Professional",
      withoutModule: "Feldspar-Module",
      withoutCredentials: "Feldspar-Anonymous",
      otherPartner: "Feldspar-Partner",
      notJson: "Feldspar-NotJson",
      inTheAddress: "Feldspar-Address",
      nulCharacter: "Feldspar\u0000Nul",
      brokenStatement: "Feldspar-Broken 98765432",
    };
    const before = await written(org);
    logLines.length = 0;

    const answered: LightMyRequestResponse[] = [];
    const refused: LightMyRequestResponse[] = [];
    // Found and not found, by each kind of caller.
    answered.push(
      await search(org, operator, { q: terms.foundByName }),
      await search(org, bearer(p.key), { q: terms.foundByPhone }),
      await search(org, bearer(person.token), { q: terms.foundByDigits }),
      await search(org, operator, { q: terms.nothing }),
      await search(org, operator, { q: terms.wildcard }),
      // Put in the address by mistake, on the search and on the list.
      await call(
        "POST",
        customersUrl(org, `/search?q=${terms.inTheAddress}&name=${terms.inTheAddress}`),
        operator,
        { q: terms.foundByName },
      ),
      await call("GET", customersUrl(org, `?q=${terms.inTheAddress}&page=1`), operator),
    );
    expect(answered.map((res) => res.statusCode)).toEqual([200, 200, 200, 200, 200, 200, 200]);
    expect(answered.slice(0, 3).map((res) => (res.json() as PageBody).pagination.total)).toEqual([
      1, 1, 1,
    ]);

    // Refused by its format, by the caller's role, module, credentials or partner.
    refused.push(
      await search(org, operator, { q: terms.tooLong }),
      await search(org, operator, { q: terms.unknownKey, [terms.unknownKey]: true }),
      await search(org, operator, { q: [terms.wrongType] }),
      await search(org, operator, { q: terms.badPage, per_page: 500 }),
      await search(org, asRole(org, "professional_viewer"), { q: terms.byProfessional }),
      await search(org, asRole(org, "owner"), { q: terms.withoutModule }),
      await search(org, {}, { q: terms.withoutCredentials }),
      await search(org, bearer(other.key), { q: terms.otherPartner }),
    );
    expect(refused.map((res) => res.statusCode)).toEqual([400, 400, 400, 400, 403, 403, 401, 404]);

    // A body that is not JSON: the parser's own error quotes the start of what it read.
    const unread = await app.inject({
      method: "POST",
      url: customersUrl(org, "/search"),
      headers: { ...operator, "content-type": "application/json" },
      payload: `${terms.notJson} {"q":"${terms.notJson}"}`,
    });
    expect(unread.statusCode, unread.body).toBe(400);
    expect(errorOf(unread)).toEqual({
      code: "INVALID_INPUT",
      message: "Request body could not be read",
    });
    refused.push(unread);

    // The database refuses the statement: a character it does not store.
    const nul = await search(org, operator, { q: terms.nulCharacter });
    expect(nul.statusCode, nul.body).toBe(500);
    // The statement itself fails: a column the server expects is not there.
    const broken = await withBroken(
      `ALTER TABLE customers RENAME COLUMN full_name TO full_name_moved`,
      `ALTER TABLE customers RENAME COLUMN full_name_moved TO full_name`,
      async () => {
        const res = await search(org, operator, { q: terms.brokenStatement });
        // Why this matters: the driver's own error holds the statement and
        // every parameter, the term among them.
        let thrown: unknown;
        try {
          await customersRepository.listCustomerPage(
            database(),
            org,
            customersPolicy.planCustomerSearch(terms.brokenStatement),
            1,
            25,
          );
        } catch (err) {
          thrown = err;
        }
        expect(String((thrown as Error).message)).toContain("Feldspar-Broken");
        expect(String((thrown as Error).message)).toContain("98765432");
        return res;
      },
    );
    expect(broken.statusCode, broken.body).toBe(500);
    for (const res of [nul, broken]) {
      expect(errorOf(res)).toEqual({ code: "INTERNAL", message: "Internal server error" });
      refused.push(res);
    }

    // No error repeats a term, and none says anything of a customer.
    const typed = [...Object.values(terms), "Feldspar", "98765432"];
    for (const res of refused) {
      for (const value of [...typed, ...NEVER_LOGGED]) {
        expect(res.body, `${res.statusCode} ${value}: ${res.body}`).not.toContain(value);
      }
    }

    // The log has the lines of these requests, the two failures among them,
    // and no term, name, phone, e-mail or note in any of them.
    const logged = logLines.join("\n");
    const searchPath = customersUrl(org, "/search");
    const requestLines = logLines.filter((line) => line.includes(`"url":"${searchPath}"`));
    expect(requestLines.length).toBeGreaterThanOrEqual(answered.length + refused.length - 1);
    expect(logLines.filter((line) => line.includes('"type":"DrizzleQueryError"'))).toHaveLength(2);
    expect(logged).toContain('"sqlstate":"42703"');
    expect(logged).not.toContain("Failed query");
    expect(logged).not.toContain("params:");
    expect(logged).not.toContain("ILIKE");
    for (const value of [...typed, ...NEVER_LOGGED]) {
      expect(logged, value).not.toContain(value);
    }
    // No address was logged with its query string. (The framework does log one
    // where a route does not ask otherwise: the control below, on another module's list.)
    logLines.length = 0;
    const control = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${org}/services?control=Feldspar-Control`,
      headers: operator,
    });
    expect(control.statusCode, control.body).toBe(200);
    expect(logLines.join("\n")).toContain("services?control=Feldspar-Control");
    expect(logged).not.toContain("?q=");
    expect(logged).not.toContain("search?");
    expect(logged).not.toContain("customers?");
    // Nor a key, a key's prefix, a code or a token.
    for (const value of [p.key, p.prefix, other.key, other.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }

    // Nothing was written: no customer, no audit event of any kind.
    expect(await written(org)).toBe(before);
    const audit = JSON.stringify(await allAuditOf(org));
    for (const value of typed) expect(audit, value).not.toContain(value);
    // And nothing was kept of a search: no record holds a term.
    const records = (await redisRecords()).join("\n");
    for (const value of typed) expect(records, value).not.toContain(value);
  });

  it("the same holds for a name, a phone, an e-mail and a note written in a creation or a change", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const operator = asRole(org, "operator");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "operator", ["customers"]);
    logLines.length = 0;

    const created = await createCustomer(org, operator);
    const url = customersUrl(org, `/${created.id}`);
    const answers: LightMyRequestResponse[] = [];
    const errorsSeen: LightMyRequestResponse[] = [];
    // What goes well, by each kind of caller.
    answers.push(
      await call("GET", url, bearer(p.key)),
      await call("GET", customersUrl(org), bearer(person.token)),
      await write("PATCH", url, operator, {
        base_revision: 1,
        full_name: OTHER_CUSTOMER_NAME,
        primary_phone: OTHER_PHONE,
        primary_email: OTHER_EMAIL,
        notes_internal: OTHER_NOTES,
      }),
    );
    expect(answers.map((res) => res.statusCode)).toEqual([200, 200, 200]);
    // What is refused, each with personal data in the request.
    const full = {
      full_name: CUSTOMER_NAME,
      primary_phone: PHONE,
      primary_email: EMAIL,
      notes_internal: NOTES,
    };
    errorsSeen.push(
      // The role.
      await write("POST", customersUrl(org), asRole(org, "professional_viewer"), full),
      // A body out of its format: an e-mail that is none, a name too long, an unknown key.
      await write("POST", customersUrl(org), operator, { ...full, primary_email: CUSTOMER_NAME }),
      await write("POST", customersUrl(org), operator, {
        ...full,
        full_name: `${CUSTOMER_NAME} ${"x".repeat(200)}`,
      }),
      await write("POST", customersUrl(org), operator, { ...full, [EMAIL]: PHONE }),
      await write("POST", customersUrl(org), operator, {
        primary_phone: PHONE,
        notes_internal: NOTES,
      }),
      // No Idempotency-Key.
      await call("POST", customersUrl(org), operator, full),
      // A stale revision, an unknown customer, a field out of its bounds on a change.
      await write("PATCH", url, operator, { base_revision: 1, ...full }),
      await write("PATCH", customersUrl(org, `/${newId()}`), operator, {
        base_revision: 1,
        ...full,
      }),
      await write("PATCH", url, operator, { base_revision: 2, primary_phone: PHONE.repeat(3) }),
      await write("PATCH", url, operator, { base_revision: 2, [PHONE]: NOTES }),
    );
    expect(errorsSeen.map((res) => res.statusCode)).toEqual([
      403, 400, 400, 400, 400, 400, 409, 404, 400, 400,
    ]);
    // The database refuses the write: its error holds the statement's parameters
    // and the whole failing row, the customer's fields among them.
    const failed = await withBroken(
      `ALTER TABLE customers ADD CONSTRAINT customers_test_refusal CHECK (revision < 3) NOT VALID`,
      `ALTER TABLE customers DROP CONSTRAINT customers_test_refusal`,
      () =>
        write("PATCH", url, operator, {
          base_revision: 2,
          full_name: CUSTOMER_NAME,
          primary_phone: PHONE,
          primary_email: EMAIL,
          notes_internal: NOTES,
        }),
    );
    expect(failed.statusCode, failed.body).toBe(500);
    errorsSeen.push(failed);
    const nul = await write("POST", customersUrl(org), operator, {
      ...full,
      notes_internal: `${NOTES}\u0000`,
    });
    expect(nul.statusCode, nul.body).toBe(500);
    errorsSeen.push(nul);

    // An error carries ids and the names of fields.
    for (const res of errorsSeen) {
      for (const value of NEVER_LOGGED) {
        expect(res.body, `${res.statusCode} ${value}: ${res.body}`).not.toContain(value);
      }
    }
    // The failed change left the customer as it was, at its revision.
    expect(await storedOne(created.id)).toMatchObject({
      full_name: OTHER_CUSTOMER_NAME,
      primary_phone: OTHER_PHONE,
      revision: 2,
    });

    const audit = JSON.stringify(await allAuditOf(org));
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.filter((line) => line.includes('"type":"DrizzleQueryError"'))).toHaveLength(2);
    // The refused write is said by the database's own names, never by the row.
    expect(logged).toContain('"sqlstate":"23514"');
    expect(logged).toContain('"constraint":"customers_test_refusal"');
    expect(logged).not.toContain("Failing row");
    for (const value of NEVER_LOGGED) {
      expect(audit, value).not.toContain(value);
      expect(logged, value).not.toContain(value);
    }
    for (const value of [p.key, p.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }
    for (const value of [p.key, person.code, person.token]) expect(audit).not.toContain(value);
  });
});

// ----- The revision -----

describe("the revision of a change", () => {
  it("goes up by one on every write, and a stale one is 409 with the current one", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    expect(created.revision).toBe(1);
    const url = customersUrl(org, `/${created.id}`);

    const second = bodyOf<CardBody>(
      await write("PATCH", url, operator, { base_revision: 1, full_name: OTHER_CUSTOMER_NAME }),
    );
    expect(second).toMatchObject({ full_name: OTHER_CUSTOMER_NAME, revision: 2 });

    const before = await written(org);
    const stale = await write("PATCH", url, operator, {
      base_revision: 1,
      primary_phone: OTHER_PHONE,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale)).toEqual({
      code: "CUSTOMER_VERSION_CONFLICT",
      message: "The customer changed since it was read",
      details: { customer_id: created.id, current_revision: 2 },
    });
    // A revision that was never the customer's is the same conflict.
    const ahead = await write("PATCH", url, operator, {
      base_revision: 7,
      primary_phone: OTHER_PHONE,
    });
    expect(ahead.statusCode, ahead.body).toBe(409);
    expect(errorOf(ahead).details).toEqual({ customer_id: created.id, current_revision: 2 });
    // The conflict is told even when the change would change nothing.
    const staleSame = await write("PATCH", url, operator, {
      base_revision: 1,
      full_name: OTHER_CUSTOMER_NAME,
    });
    expect(staleSame.statusCode, staleSame.body).toBe(409);
    expect(await written(org)).toBe(before);

    const third = bodyOf<CardBody>(
      await write("PATCH", url, operator, { base_revision: 2, primary_phone: OTHER_PHONE }),
    );
    expect(third).toMatchObject({ primary_phone: OTHER_PHONE, revision: 3 });
    expect(bodyOf<CardBody>(await call("GET", url, operator))).toEqual(third);
  });

  it("of several changes sent at once with the same revision, one is written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    const url = customersUrl(org, `/${created.id}`);

    const notes = ["first", "second", "third", "fourth", "fifth"].map((n) => `Synthetic ${n}`);
    const answers = await Promise.all(
      notes.map((notes_internal) =>
        write("PATCH", url, operator, { base_revision: 1, notes_internal }),
      ),
    );
    const statuses = answers.map((res) => res.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409]);
    const winner = answers.find((res) => res.statusCode === 200)!.json() as CardBody;
    expect(winner.revision).toBe(2);
    for (const res of answers.filter((answer) => answer.statusCode === 409)) {
      expect(errorOf(res)).toMatchObject({
        code: "CUSTOMER_VERSION_CONFLICT",
        details: { customer_id: created.id, current_revision: 2 },
      });
    }
    const row = await storedOne(created.id);
    expect(row.revision).toBe(2);
    expect(row.notes_internal).toBe(winner.notes_internal);
    expect((await auditOf(org)).filter((a) => a.action === "customer.updated")).toHaveLength(1);
  });

  it("two people each change another field with the revision both read: the second is told", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "admin");
    const created = await createCustomer(org, asRole(org, "operator"));
    const url = customersUrl(org, `/${created.id}`);

    const first = await write("PATCH", url, asRole(org, "operator"), {
      base_revision: 1,
      primary_phone: OTHER_PHONE,
    });
    expect(first.statusCode, first.body).toBe(200);
    const second = await write("PATCH", url, asRole(org, "admin"), {
      base_revision: 1,
      notes_internal: OTHER_NOTES,
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(await storedOne(created.id)).toMatchObject({
      primary_phone: OTHER_PHONE,
      notes_internal: NOTES,
      revision: 2,
    });
  });
});

// ----- Nothing written twice -----

describe("the same request twice", () => {
  it("a creation and a change without Idempotency-Key are 400, and write nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const customerId = await seedCustomer(org);
    const before = await written(org);
    const post = await call("POST", customersUrl(org), asRole(org, "operator"), {
      full_name: OTHER_CUSTOMER_NAME,
    });
    expect(post.statusCode, post.body).toBe(400);
    expect(errorOf(post).code).toBe("INVALID_INPUT");
    const patch = await call(
      "PATCH",
      customersUrl(org, `/${customerId}`),
      asRole(org, "operator"),
      {
        base_revision: 1,
        notes_internal: OTHER_NOTES,
      },
    );
    expect(patch.statusCode, patch.body).toBe(400);
    expect(await written(org)).toBe(before);
  });

  it("the same creation with the same key creates one customer", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const headers = { ...asRole(org, "operator"), ...idem() };
    const body = { full_name: CUSTOMER_NAME, primary_phone: PHONE };
    const first = await call("POST", customersUrl(org), headers, body);
    expect(first.statusCode, first.body).toBe(201);
    const second = await call("POST", customersUrl(org), headers, body);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(await stored(org)).toHaveLength(1);
    expect((await auditOf(org)).map((a) => a.action)).toEqual(["customer.created"]);
  });

  it("a second customer with the same phone is created on purpose: with another key", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const first = await createCustomer(org, operator, {
      full_name: CUSTOMER_NAME,
      primary_phone: PHONE,
    });
    const second = await createCustomer(org, operator, {
      full_name: OTHER_CUSTOMER_NAME,
      primary_phone: PHONE,
    });
    expect(second.id).not.toBe(first.id);
    expect(await stored(org)).toHaveLength(2);
    // The screen that wants to warn searches the phone first, and finds both.
    expect(await found(org, operator, PHONE)).toEqual([OTHER_CUSTOMER_NAME, CUSTOMER_NAME]);
  });

  it("the same change with the same key is written once; with another key it is a conflict", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    const url = customersUrl(org, `/${created.id}`);
    const body = { base_revision: 1, notes_internal: OTHER_NOTES };

    const headers = { ...operator, ...idem() };
    const first = await call("PATCH", url, headers, body);
    expect(first.statusCode, first.body).toBe(200);
    const second = await call("PATCH", url, headers, body);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect((await storedOne(created.id)).revision).toBe(2);

    // Sent again as a new request: the revision it carries is no longer the customer's.
    const again = await write("PATCH", url, operator, body);
    expect(again.statusCode, again.body).toBe(409);
    expect(await storedOne(created.id)).toMatchObject({ revision: 2, notes_internal: OTHER_NOTES });
    expect((await auditOf(org)).filter((a) => a.action === "customer.updated")).toHaveLength(1);
  });

  it("a caller who lost the role never gets a stored answer back", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "operator");
    const headers = { ...asRole(org, "operator"), ...idem() };
    const body = { full_name: CUSTOMER_NAME, primary_phone: PHONE, primary_email: EMAIL };
    const first = await call("POST", customersUrl(org), headers, body);
    expect(first.statusCode, first.body).toBe(201);

    await setMemberRole(pool, membershipId, "professional_viewer");
    const again = await call("POST", customersUrl(org), headers, body);
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).details).toEqual({ required_role: "operator" });
    // The stored answer has the card: none of it comes back.
    for (const value of [CUSTOMER_NAME, PHONE, EMAIL]) expect(again.body).not.toContain(value);
    expect(await stored(org)).toHaveLength(1);
  });

  it("the same key in another organization is another request", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "operator");
    await seedLogin(orgB, "operator", OUTSIDER_LOGIN);
    const key = idem();
    const first = await call(
      "POST",
      customersUrl(orgA),
      { ...asRole(orgA, "operator"), ...key },
      {
        full_name: CUSTOMER_NAME,
        primary_phone: PHONE,
      },
    );
    expect(first.statusCode, first.body).toBe(201);
    const second = await call(
      "POST",
      customersUrl(orgB),
      { ...asLogin(orgB, OUTSIDER_LOGIN), ...key },
      {
        full_name: OTHER_CUSTOMER_NAME,
      },
    );
    expect(second.statusCode, second.body).toBe(201);
    expect(second.headers["idempotent-replay"]).toBeUndefined();
    expect((second.json() as CardBody).organization_id).toBe(orgB);
    expect(second.body).not.toContain("Zircon");
    expect(await stored(orgA)).toHaveLength(1);
    expect(await stored(orgB)).toHaveLength(1);
  });
});

describe("a change that changes nothing", () => {
  it("answers the customer as it is and writes nothing: no revision, no event", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    const url = customersUrl(org, `/${created.id}`);
    const before = await written(org);

    for (const same of [
      { full_name: CUSTOMER_NAME },
      { full_name: `  ${CUSTOMER_NAME}  ` },
      { primary_phone: PHONE },
      { primary_phone: ` ${PHONE} ` },
      { primary_email: EMAIL },
      { notes_internal: NOTES },
      { preferred_name: null },
      { ai_opt_out: false },
      {
        full_name: CUSTOMER_NAME,
        primary_phone: PHONE,
        primary_email: EMAIL,
        notes_internal: NOTES,
      },
    ]) {
      const res = await write("PATCH", url, operator, { base_revision: 1, ...same });
      expect(res.statusCode, `${JSON.stringify(same)}: ${res.body}`).toBe(200);
      expect(res.json(), JSON.stringify(same)).toEqual(created);
    }
    expect(await written(org)).toBe(before);
  });

  it("no phone is no phone, however it is said: null, nothing or spaces", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator, {
      full_name: CUSTOMER_NAME,
      primary_phone: "   ",
      notes_internal: "",
    });
    expect(created).toMatchObject({ primary_phone: null, notes_internal: null, revision: 1 });
    expect(await storedOne(created.id)).toMatchObject({
      primary_phone: null,
      notes_internal: null,
    });
    const url = customersUrl(org, `/${created.id}`);
    const before = await written(org);
    for (const same of [
      { primary_phone: null },
      { primary_phone: "" },
      { primary_phone: "  " },
      { notes_internal: null },
      { notes_internal: " \n " },
      { primary_email: null },
    ]) {
      const res = await write("PATCH", url, operator, { base_revision: 1, ...same });
      expect(res.statusCode, `${JSON.stringify(same)}: ${res.body}`).toBe(200);
      expect((res.json() as CardBody).revision, JSON.stringify(same)).toBe(1);
    }
    expect(await written(org)).toBe(before);

    // A phone given, then cleared: two writes.
    const given = bodyOf<CardBody>(
      await write("PATCH", url, operator, { base_revision: 1, primary_phone: PHONE }),
    );
    expect(given).toMatchObject({ primary_phone: PHONE, revision: 2 });
    const cleared = bodyOf<CardBody>(
      await write("PATCH", url, operator, { base_revision: 2, primary_phone: null }),
    );
    expect(cleared).toMatchObject({ primary_phone: null, revision: 3 });
  });
});

// ----- What a write touches -----

describe("what a write touches", () => {
  it("only the columns of the fields changed: the rest of the row stays", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const customerId = await seedCustomer(org);
    const before = await storedOne(customerId);

    const changed = bodyOf<CardBody>(
      await write("PATCH", customersUrl(org, `/${customerId}`), operator, {
        base_revision: 1,
        notes_internal: OTHER_NOTES,
      }),
    );
    expect(changed).toMatchObject({
      notes_internal: OTHER_NOTES,
      primary_phone: PHONE,
      revision: 2,
    });
    const after = await storedOne(customerId);
    expect(after).toMatchObject({
      full_name: CUSTOMER_NAME,
      primary_phone: PHONE,
      primary_email: EMAIL,
      notes_internal: OTHER_NOTES,
      status: "active",
      revision: 2,
      deleted: false,
      // What no route of these names is not written.
      consent_granted_at: before.consent_granted_at,
    });
    expect(after.consent_granted_at).not.toBeNull();
    expect(after.updated_at).not.toBe(before.updated_at);
  });

  it("a creation stores what was sent, trimmed where it is trimmed, and no more", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const created = await createCustomer(org, asRole(org, "operator"), {
      full_name: `  ${CUSTOMER_NAME} `,
      primary_phone: ` ${PHONE} `,
      preferred_name: "Tester",
    });
    expect(created).toEqual({
      id: created.id,
      organization_id: org,
      full_name: CUSTOMER_NAME,
      preferred_name: "Tester",
      primary_phone: PHONE,
      channel_phone: null,
      primary_email: null,
      notes_internal: null,
      ai_opt_out: false,
      status: "active",
      revision: 1,
    });
    expect(await storedOne(created.id)).toMatchObject({
      full_name: CUSTOMER_NAME,
      primary_phone: PHONE,
      revision: 1,
      deleted: false,
      consent_granted_at: null,
    });
  });

  it("a body with an unknown key, or out of its bounds, is 400 and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const existing = await seedCustomer(org);
    const before = await written(org);
    for (const body of [
      {},
      { primary_phone: PHONE },
      { full_name: "   " },
      { full_name: OTHER_CUSTOMER_NAME, primary_email: "not-an-address" },
      { full_name: OTHER_CUSTOMER_NAME, organization_id: newId() },
      { full_name: OTHER_CUSTOMER_NAME, revision: 5 },
      { full_name: OTHER_CUSTOMER_NAME, status: "blocked" },
      { full_name: OTHER_CUSTOMER_NAME, ai_opt_out: true },
      { full_name: OTHER_CUSTOMER_NAME, deleted_at: null },
    ]) {
      const res = await write("POST", customersUrl(org), operator, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect(res.body).not.toContain("Beryl");
    }
    for (const body of [
      { base_revision: 1 },
      { full_name: OTHER_CUSTOMER_NAME },
      { base_revision: 1, full_name: "" },
      { base_revision: 1, full_name: null },
      { base_revision: 1, organization_id: newId() },
      { base_revision: 1, revision: 9 },
      { base_revision: 1, status: "blocked" },
      { base_revision: 1, deleted_at: "2026-01-01T00:00:00Z" },
      { base_revision: 0, full_name: OTHER_CUSTOMER_NAME },
    ]) {
      const res = await write("PATCH", customersUrl(org, `/${existing}`), operator, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect(res.body).not.toContain("Beryl");
    }
    expect(await written(org)).toBe(before);
  });

  it("a path id that is no UUID is 400; an unknown one is 404", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    for (const route of routes.filter((r) => r.path.includes(":id"))) {
      const bad = await callSample(route, operator, sample(route, org, "not-a-uuid"));
      expect(bad.statusCode, `${labelOf(route)}: ${bad.body}`).toBe(400);
      expect(errorOf(bad).code).toBe("INVALID_INPUT");
      const unknown = newId();
      const none = await callSample(route, operator, sample(route, org, unknown));
      expect(none.statusCode, `${labelOf(route)}: ${none.body}`).toBe(404);
      expect(errorOf(none)).toEqual({
        code: "NOT_FOUND",
        message: `Customer "${unknown}" not found`,
        details: { resource: "Customer", id: unknown },
      });
    }
  });

  it("a disabled organization is refused with 403 ORGANIZATION_DISABLED, read and write", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const customerId = await seedCustomer(org);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const route of routes) {
      const res = await callSample(route, asRole(org, "owner"), sample(route, org, customerId));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
    expect((await storedOne(customerId)).revision).toBe(1);
  });
});

// ----- The audit trail -----

describe("the audit trail", () => {
  it("records a creation with the id only, and a change with the names of its fields", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    await write("PATCH", customersUrl(org, `/${created.id}`), operator, {
      base_revision: 1,
      full_name: OTHER_CUSTOMER_NAME,
      primary_email: null,
      // The same phone: not a field changed.
      primary_phone: PHONE,
    });
    // Reads and searches record nothing.
    await call("GET", customersUrl(org), operator);
    await call("GET", customersUrl(org, `/${created.id}`), operator);
    await search(org, operator, { q: "Beryl" });

    const audit = await allAuditOf(org);
    expect(audit).toEqual([
      {
        action: "customer.created",
        entity_type: "customer",
        entity_id: created.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: null,
      },
      {
        action: "customer.updated",
        entity_type: "customer",
        entity_id: created.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: { fields: ["full_name", "primary_email"] },
      },
    ]);
    const text = JSON.stringify(audit);
    for (const value of NEVER_LOGGED) expect(text, value).not.toContain(value);
  });

  it("the event is of the same transaction as the write: a refused write leaves none", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    const url = customersUrl(org, `/${created.id}`);
    const refusals = [
      await write("PATCH", url, operator, { base_revision: 9, full_name: OTHER_CUSTOMER_NAME }),
      await write("PATCH", url, operator, { base_revision: 1, primary_email: "not-an-address" }),
      await write("PATCH", customersUrl(org, `/${newId()}`), operator, {
        base_revision: 1,
        full_name: OTHER_CUSTOMER_NAME,
      }),
    ];
    expect(refusals.map((res) => res.statusCode)).toEqual([409, 400, 404]);
    expect((await auditOf(org)).map((a) => a.action)).toEqual(["customer.created"]);
  });

  it("a write whose event cannot be recorded is not written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    const before = await stored(org);

    const [post, patch] = await withBroken(
      `ALTER TABLE audit_events RENAME TO audit_events_moved`,
      `ALTER TABLE audit_events_moved RENAME TO audit_events`,
      async () => [
        await write("POST", customersUrl(org), operator, { full_name: OTHER_CUSTOMER_NAME }),
        await write("PATCH", customersUrl(org, `/${created.id}`), operator, {
          base_revision: 1,
          notes_internal: OTHER_NOTES,
        }),
      ],
    );
    expect(post!.statusCode, post!.body).toBe(500);
    expect(patch!.statusCode, patch!.body).toBe(500);
    // Neither the new customer nor the change is there.
    expect(await stored(org)).toEqual(before);
    expect((await auditOf(org)).map((a) => a.action)).toEqual(["customer.created"]);
  });
});

// ----- Who else writes and reads the customers table -----

describe("who else writes and reads a customer keeps getting what it got", () => {
  it("a channel's first message makes a customer these routes then show, at revision 1", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");

    const first = await channels.resolveOrCreateCustomerChannel({
      organizationId: org,
      provider: "whatsapp",
      externalUserId: "synthetic-external-user-1",
      displayName: CUSTOMER_NAME,
      phoneNumber: PHONE_DIGITS,
    });
    // The channel's write records no audit event of these routes, as before.
    expect(await auditOf(org)).toEqual([]);
    const card = bodyOf<CardBody>(
      await call("GET", customersUrl(org, `/${first.customerId}`), operator),
    );
    // The channel keeps its phone in its own table: the card shows it apart from its own.
    expect(card).toMatchObject({
      id: first.customerId,
      full_name: CUSTOMER_NAME,
      primary_phone: null,
      channel_phone: PHONE_DIGITS,
      primary_email: null,
      status: "active",
      revision: 1,
    });
    const line = { id: first.customerId, full_name: CUSTOMER_NAME, phone_tail: "7890" };
    expect(bodyOf<PageBody>(await call("GET", customersUrl(org), operator)).data).toEqual([line]);
    expect(bodyOf<PageBody>(await search(org, operator, { q: "3456-7890" })).data).toEqual([line]);

    // The front desk completes it, with the revision it read.
    const completed = bodyOf<CardBody>(
      await write("PATCH", customersUrl(org, `/${first.customerId}`), operator, {
        base_revision: 1,
        primary_phone: PHONE,
      }),
    );
    expect(completed).toMatchObject({ primary_phone: PHONE, revision: 2 });

    // The next message of the same person finds the same customer and writes nothing to it.
    const again = await channels.resolveOrCreateCustomerChannel({
      organizationId: org,
      provider: "whatsapp",
      externalUserId: "synthetic-external-user-1",
      displayName: OTHER_CUSTOMER_NAME,
      phoneNumber: PHONE_DIGITS,
    });
    expect(again).toEqual(first);
    expect(await storedOne(first.customerId)).toMatchObject({
      full_name: CUSTOMER_NAME,
      primary_phone: PHONE,
      revision: 2,
    });
    expect(await stored(org)).toHaveLength(1);
  });

  it("the AI's booking reads the name these routes wrote, and the number written from, never the card's phone", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    await pool.query(
      `INSERT INTO calendars (id, organization_id, name, timezone)
       VALUES ($1,$2,'Example Calendar','America/Sao_Paulo')`,
      [newId(), org],
    );
    const serviceId = newId();
    await pool.query(
      `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
       VALUES ($1,$2,'Example Service',60,'BRL',true)`,
      [serviceId, org],
    );
    const created = await createCustomer(org, operator);
    // The number the customer's messages came from, which no route writes.
    const wroteFrom = "+00 (98) 7654-3210";
    const channelId = newId();
    await pool.query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
       VALUES ($1,$2,$3,'whatsapp','synthetic-external-user-9',$4,true)`,
      [channelId, org, created.id, wroteFrom],
    );
    const conversationId = newId();
    await pool.query(
      `INSERT INTO conversations
         (id, organization_id, customer_id, customer_channel_id, status, current_owner_type)
       VALUES ($1,$2,$3,$4,'open','ai')`,
      [conversationId, org, created.id, channelId],
    );
    const read = () =>
      seamContext.readAgendaAction({
        organizationId: org,
        conversationId,
        proposal: {
          action: "create-appointment",
          // 15:00 UTC is 12:00 in Sao Paulo, far enough ahead to stay in the future.
          params: { service_id: serviceId, start_at: "2099-01-05T15:00:00Z" },
          idempotency_key: "synthetic-proposal-key",
        },
      });

    expect(await read()).toMatchObject({
      runnable: true,
      customer: { id: created.id, name: CUSTOMER_NAME, phone: wroteFrom },
      slot: { date: "2099-01-05", startTime: "12:00" },
    });

    // After a change by these routes, the booking reads the name as it is
    // now. The card's phone, there or gone, is never the booking's.
    await write("PATCH", customersUrl(org, `/${created.id}`), operator, {
      base_revision: 1,
      full_name: OTHER_CUSTOMER_NAME,
      primary_phone: null,
    });
    expect((await read()).customer).toEqual({
      id: created.id,
      name: OTHER_CUSTOMER_NAME,
      phone: wroteFrom,
    });
    // Reading for the booking moved nothing.
    expect((await storedOne(created.id)).revision).toBe(2);
    await pool.query(`DELETE FROM services WHERE id = $1`, [serviceId]);
  });

  it("a fact added to a customer does not move its revision", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const operator = asRole(org, "operator");
    const created = await createCustomer(org, operator);
    await pool.query(
      `INSERT INTO customer_facts
         (id, organization_id, customer_id, fact_key, fact_value, source_type)
       VALUES ($1,$2,$3,'synthetic_key','synthetic value','manual')`,
      [newId(), org, created.id],
    );
    // Whoever was editing the card is not refused for it.
    const changed = bodyOf<CardBody>(
      await write("PATCH", customersUrl(org, `/${created.id}`), operator, {
        base_revision: 1,
        notes_internal: OTHER_NOTES,
      }),
    );
    expect(changed.revision).toBe(2);
  });
});
