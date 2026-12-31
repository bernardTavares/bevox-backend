/**
 * Integration test — how an organization's AI works, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/autonomy   GET, PATCH
 *
 * What it holds:
 *
 *  - who may read and change the mode: by role and by module, for a Bevox
 *    login, a partner's person and a partner key, each refused before a body
 *    is checked or the profile is read or made;
 *  - one organization never reads or changes another's, and a channel of
 *    another organization is in no answer;
 *  - the mode, the revision and the audit event are written together, or not
 *    at all;
 *  - the revision of a change: a stale one, and several sent at once;
 *  - nothing written twice: the same request repeated, a change that changes
 *    nothing;
 *  - a change of the mode asks a reason, which is recorded with it, with the
 *    caller's own author and no login id;
 *  - a reason and a stored value are in no log line, error or stored record;
 *  - the resolver, which was not changed, decides with the mode these routes
 *    write, and a channel's own mode is the one the answer lists;
 *  - who reads the audit events keeps reading them.
 *
 * With the three kinds of caller made the real way: Bevox logins through
 * their test seam (`x-test-clerk-organization` and `x-test-clerk-user`,
 * honored only with TEST_AUTH_BYPASS_ENABLED=true), each with a membership a
 * case seeds; a partner's person, with an access token obtained by a grant
 * (with the partner key) and its redeem (with the embed service secret); and
 * a partner key, issued at run time through the partners service. No key or
 * token is written in this file; the embed secrets are obviously fake, and
 * every reason is synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed. The app
 * logs at trace level into an in-memory stream, so a case can read every
 * line.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/autonomy-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Resolver from "@/modules/autonomy/resolver.js";
import type * as RouteTable from "@/modules/autonomy/route-table.js";
import type * as Seams from "@/modules/autonomy/seams.js";
import type * as Channels from "@/modules/channels/repository.js";
import type * as PartnerService from "@/modules/partners/service.js";
import type * as StaffRead from "@/modules/staff-ops/read.repository.js";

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

type Mode = "manual_assisted" | "copilot" | "autonomous_supervised";
const MODES: readonly Mode[] = ["manual_assisted", "copilot", "autonomous_supervised"];

// What a person typed, and what a caller stored: neither may reach a log line or an error.
const REASON = "Synthetic reason Quartz: the owner asked for it";
const OTHER_REASON = "Synthetic reason Garnet: back to approval";
const STORED_VALUE = "synthetic-stored-value-topaz";
/** Each long enough that no id or number of a log line holds it by chance. */
const NEVER_LOGGED = [
  REASON,
  OTHER_REASON,
  "Quartz",
  "Garnet",
  "the owner asked",
  "back to approval",
  STORED_VALUE,
  "topaz",
];

interface AutonomyBody {
  id: string;
  organization_id: string;
  current_mode: Mode;
  revision: number;
  channel_overrides: Array<{ channel_connection_id: string; mode: Mode }>;
  allowed_actions_json: Record<string, unknown> | null;
  required_approvals_json: Record<string, unknown> | null;
  confidence_thresholds_json: Record<string, unknown> | null;
  readiness_score: string | null;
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
interface StoredProfile {
  id: string;
  current_mode: Mode;
  revision: number;
  allowed_actions_json: unknown;
  required_approvals_json: unknown;
  confidence_thresholds_json: unknown;
  updated_at: string;
}

type Route = (typeof RouteTable.AUTONOMY_ROUTES)[number];
type Method = "GET" | "PATCH";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let routes: typeof RouteTable.AUTONOMY_ROUTES;
let channels: typeof Channels;
let resolver: typeof Resolver;
let seams: typeof Seams;
let staffRead: typeof StaffRead;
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
  // At both the logger hides credentials only: nothing a person typed is masked.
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
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  ({ AUTONOMY_ROUTES: routes } = await import("@/modules/autonomy/route-table.js"));
  channels = await import("@/modules/channels/repository.js");
  resolver = await import("@/modules/autonomy/resolver.js");
  seams = await import("@/modules/autonomy/seams.js");
  staffRead = await import("@/modules/staff-ops/read.repository.js");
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
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM autonomy_profiles`);
  await pool.query(`DELETE FROM channel_connections`);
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

/** A channel of the organization, with the configuration given; returns its id. */
function seedChannel(
  organizationId: string,
  account: string,
  routingConfigJson: Record<string, unknown>,
): Promise<string> {
  return channels.upsertChannelConnection({
    organizationId,
    provider: "meta_whatsapp",
    externalAccountId: account,
    status: "connected",
    routingConfigJson,
  });
}

const PROFILE_COLUMNS = `id, current_mode::text AS current_mode, revision, allowed_actions_json,
                         required_approvals_json, confidence_thresholds_json,
                         updated_at::text AS updated_at`;

/** The organization's stored profiles: none before a first read, one after. */
async function stored(organizationId: string): Promise<StoredProfile[]> {
  const res = await pool.query<StoredProfile>(
    `SELECT ${PROFILE_COLUMNS} FROM autonomy_profiles WHERE organization_id = $1`,
    [organizationId],
  );
  return res.rows;
}

async function storedOne(organizationId: string): Promise<StoredProfile> {
  const rows = await stored(organizationId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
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

/** The audit events about how the organization's AI works. */
async function auditOf(organizationId: string): Promise<AuditRow[]> {
  return (await allAuditOf(organizationId)).filter(
    (event) => event.entity_type === "autonomy_profile",
  );
}

/** Everything a request could have changed in the organization: its profile and its audit trail. */
async function written(organizationId: string): Promise<string> {
  return JSON.stringify([await stored(organizationId), await allAuditOf(organizationId)]);
}

const autonomyUrl = (organizationId: string) => `/api/v1/organizations/${organizationId}/autonomy`;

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

const read = (organizationId: string, headers: Record<string, string>) =>
  call("GET", autonomyUrl(organizationId), headers);

/** A change with a fresh Idempotency-Key. */
const change = (organizationId: string, headers: Record<string, string>, payload: unknown) =>
  call("PATCH", autonomyUrl(organizationId), { ...headers, ...idem() }, payload);

function bodyOf<T = AutonomyBody>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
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

const labelOf = (route: Route) => `${route.method} /autonomy${route.path}`;

/**
 * The minimum role of each route, written here and not read from the table:
 * a table that asked less of a route would otherwise be believed.
 */
const MINIMUM: Record<string, Role> = {
  "GET /autonomy": "admin",
  "PATCH /autonomy": "admin",
};
const minimumOf = (route: Route): Role => MINIMUM[labelOf(route)]!;
/** The route that writes, by what it is: never by what the table says of itself. */
const writes = (route: Route) => route.method === "PATCH";

/** A body the change takes, which would change the mode of a new profile. */
const SAMPLE_CHANGE = { base_revision: 1, current_mode: "autonomous_supervised", reason: REASON };

/** Calls a route as a caller would, with an Idempotency-Key on the change. */
function callSample(
  route: Route,
  organizationId: string,
  headers: Record<string, string>,
): Promise<LightMyRequestResponse> {
  return call(
    route.method,
    autonomyUrl(organizationId),
    { ...headers, ...(writes(route) ? idem() : {}) },
    writes(route) ? SAMPLE_CHANGE : undefined,
  );
}

/**
 * The same route asked in a way no handler would take: a body out of its
 * format and no Idempotency-Key. A caller the guards refuse must get its 403
 * all the same: nothing of the request was looked at.
 */
function callBlind(
  route: Route,
  organizationId: string,
  headers: Record<string, string>,
): Promise<LightMyRequestResponse> {
  return call(
    route.method,
    autonomyUrl(organizationId),
    headers,
    writes(route) ? { nonsense: true } : undefined,
  );
}

/** Runs `work` with a table of the throw-away database renamed, then puts it back. */
async function withBroken<T>(breakIt: string, mendIt: string, work: () => Promise<T>): Promise<T> {
  await pool.query(breakIt);
  try {
    return await work();
  } finally {
    await pool.query(mendIt);
  }
}

/** Refused, and nothing read, made or written: asserted on both ways of asking each route. */
async function expectRefusedEverywhere(
  organizationId: string,
  headers: Record<string, string>,
  status: number,
  details: Record<string, unknown> | undefined,
): Promise<void> {
  const before = await written(organizationId);
  for (const route of routes) {
    for (const ask of [callSample, callBlind]) {
      const res = await ask(route, organizationId, headers);
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(status);
      expect(errorOf(res).details, labelOf(route)).toEqual(details);
      expect(res.headers["idempotent-replay"], labelOf(route)).toBeUndefined();
      // Nothing of how the AI works is in a refusal.
      expect(res.body, labelOf(route)).not.toMatch(/current_mode|manual_assisted|revision/);
    }
  }
  expect(await written(organizationId)).toBe(before);
}

// ----- The table -----

describe("the table these cases walk", () => {
  it("has the two routes, and each has its minimum written in this file", () => {
    expect(routes.map(labelOf)).toEqual(["GET /autonomy", "PATCH /autonomy"]);
    expect(routes.map(labelOf).sort()).toEqual(Object.keys(MINIMUM).sort());
    expect(routes.filter(writes).map(labelOf)).toEqual(["PATCH /autonomy"]);
  });
});

// ----- A Bevox login -----

describe("a Bevox login, by its role", () => {
  for (const role of ROLES) {
    it(`a ${role} ${reaches(role, "admin") ? "reads and changes how the AI works" : "gets 403 on both routes, and nothing is read or made"}`, async () => {
      const org = await seedOrganization();
      await seedLogin(org, role);
      if (!reaches(role, "admin")) {
        await expectRefusedEverywhere(org, asRole(org, role), 403, { required_role: "admin" });
        // Not even the profile a first read makes.
        expect(await stored(org)).toEqual([]);
        return;
      }
      for (const route of routes) {
        expect(reaches(role, minimumOf(route)), labelOf(route)).toBe(true);
        const res = await callSample(route, org, asRole(org, role));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(200);
      }
      expect(await storedOne(org)).toMatchObject({
        current_mode: "autonomous_supervised",
        revision: 2,
      });
    });
  }

  it("the reception and the professional cannot change the mode of a profile that exists", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const made = bodyOf(await read(org, asRole(org, "owner")));
    expect(made).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    for (const role of ["operator", "professional_viewer"] as const) {
      await expectRefusedEverywhere(org, asRole(org, role), 403, { required_role: "admin" });
    }
    expect(await storedOne(org)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    expect(await auditOf(org)).toEqual([]);
  });

  it("401 without credentials, on both routes, and nothing is made", async () => {
    const org = await seedOrganization();
    await expectRefusedEverywhere(org, {}, 401, undefined);
    expect(await stored(org)).toEqual([]);
  });

  it("a login with no membership in the organization gets 403, whoever it is elsewhere", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization("Example Organization B");
    // An owner, but of another organization.
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    // The one refusal of a login without access: it names no role and no module.
    await expectRefusedEverywhere(org, asLogin(org, OUTSIDER_LOGIN), 403, undefined);
    expect(await stored(org)).toEqual([]);
  });

  it("a member who was disabled gets 403 on the next request", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    bodyOf(await read(org, asRole(org, "owner")));
    await pool.query(`UPDATE memberships SET status = 'disabled' WHERE id = $1`, [membershipId]);
    await expectRefusedEverywhere(org, asRole(org, "owner"), 403, undefined);
    expect(await storedOne(org)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
  });
});

describe("a Bevox login, by its modules", () => {
  it("an owner without the autonomy module gets 403 on both routes", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["autonomy"] });
    await expectRefusedEverywhere(org, asRole(org, "owner"), 403, { module: "autonomy" });
    expect(await stored(org)).toEqual([]);
  });

  it("another area does not open this one: an admin that kept the services does not reach the mode", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["autonomy"] });
    const services = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${org}/services`,
      headers: asRole(org, "admin"),
    });
    expect(services.statusCode, services.body).toBe(200);
    await expectRefusedEverywhere(org, asRole(org, "admin"), 403, { module: "autonomy" });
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
    await expectRefusedEverywhere(org, asRole(org, "admin"), 403, { module: "autonomy" });
    expect(await stored(org)).toEqual([]);

    // The module is marked in the profile: the next request passes.
    await pool.query(`UPDATE access_profiles SET modules = $1::jsonb WHERE id = $2`, [
      JSON.stringify([
        { module: "faq", hidden: [] },
        { module: "autonomy", hidden: [] },
      ]),
      profileId,
    ]);
    expect(bodyOf(await read(org, asRole(org, "admin"))).revision).toBe(1);
  });

  it("the role is told before the module, and the module cannot be given below admin", async () => {
    const org = await seedOrganization();
    for (const role of ["operator", "professional_viewer"] as const) {
      const membershipId = await seedLogin(org, role);
      // Even with the module forced into its adjustments, the role does not reach it.
      await setMemberAdjustments(pool, membershipId, { add_modules: ["autonomy"] });
      await expectRefusedEverywhere(org, asRole(org, role), 403, { required_role: "admin" });
    }
    expect(await stored(org)).toEqual([]);
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without autonomy among its modules gets 403 on both routes", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "owner", ["agenda", "faq", "customers"]);
    await expectRefusedEverywhere(org, bearer(person.token), 403, { module: "autonomy" });
    expect(await stored(org)).toEqual([]);
  });

  it("an admin with autonomy reads and changes, recorded as the partner's person", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["autonomy"]);
    expect(bodyOf(await read(org, bearer(person.token)))).toMatchObject({
      current_mode: "manual_assisted",
      revision: 1,
    });
    const changed = bodyOf(await change(org, bearer(person.token), SAMPLE_CHANGE));
    expect(changed).toMatchObject({ current_mode: "autonomous_supervised", revision: 2 });
    expect(await auditOf(org)).toEqual([
      {
        action: "autonomy.mode_changed",
        entity_type: "autonomy_profile",
        entity_id: changed.id,
        actor_type: "partner",
        actor_id: p.partnerId,
        reason_text: REASON,
        before_json: { current_mode: "manual_assisted" },
        after_json: { current_mode: "autonomous_supervised", partner_person_id: person.personId },
      },
    ]);
  });

  it("below admin gets 403 on both routes, even when the partner asks for the module", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    for (const role of ["operator", "professional_viewer"] as const) {
      const person = await personOf(p, org, role, ["autonomy", "agenda"]);
      const before = await written(org);
      for (const route of routes) {
        for (const ask of [callSample, callBlind]) {
          const res = await ask(route, org, bearer(person.token));
          expect(res.statusCode, `${role} ${labelOf(route)}: ${res.body}`).toBe(403);
          expect(errorOf(res).code).toBe("FORBIDDEN");
        }
      }
      expect(await written(org)).toBe(before);
    }
    expect(await stored(org)).toEqual([]);
  });

  it("the partner cannot ask more than is stored: an operator presented as an owner stays out", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    // The first grant stores the person as an operator.
    await personOf(p, org, "operator", ["autonomy"]);
    const grant = await app.inject({
      method: "POST",
      url: "/api/v1/partner/embed-grants",
      headers: bearer(p.key),
      payload: {
        organization_id: org,
        person: { external_id: "person-operator-autonomy", name: "Test Person", role: "owner" },
        modules: ["autonomy"],
        delivery: "direct",
      },
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const redeem = await app.inject({
      method: "POST",
      url: "/api/v1/embed/grants/redeem",
      headers: bearer(EMBED_SERVICE_SECRET),
      payload: { code: (grant.json() as { code: string }).code },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const token = (redeem.json() as { access_token: string }).access_token;
    for (const route of routes) {
      const res = await callSample(route, org, bearer(token));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
    }
    expect(await stored(org)).toEqual([]);
  });

  it("is refused on the next request once its stored access loses the module, whatever its token says", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["autonomy"]);
    bodyOf(await read(org, bearer(person.token)));

    const row = await pool.query<{ membership_id: string }>(
      `SELECT membership_id FROM partner_people WHERE id = $1`,
      [person.personId],
    );
    await setMemberAdjustments(pool, row.rows[0]!.membership_id, { remove_modules: ["autonomy"] });
    await expectRefusedEverywhere(org, bearer(person.token), 403, { module: "autonomy" });
    expect(await storedOne(org)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
  });

  it("a token of one organization does not open another of the same partner", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    const p = await partnerOwning(orgA, orgB);
    const person = await personOf(p, orgA, "owner", ["autonomy"]);
    const before = await written(orgB);
    for (const route of routes) {
      const res = await callSample(route, orgB, bearer(person.token));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
    }
    expect(await written(orgB)).toBe(before);
    expect(await stored(orgB)).toEqual([]);
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("reads and changes in an organization of its own, recorded with its key's prefix", async () => {
    const org = await seedOrganization();
    const p = await partnerOwning(org);
    const key = bearer(p.key);
    expect(bodyOf(await read(org, key))).toMatchObject({
      current_mode: "manual_assisted",
      revision: 1,
    });
    const changed = bodyOf(
      await change(org, key, { base_revision: 1, current_mode: "copilot", reason: REASON }),
    );
    expect(changed).toMatchObject({ current_mode: "copilot", revision: 2 });
    expect(bodyOf(await read(org, key))).toEqual(changed);
    expect(await auditOf(org)).toEqual([
      {
        action: "autonomy.mode_changed",
        entity_type: "autonomy_profile",
        entity_id: changed.id,
        actor_type: "partner",
        actor_id: p.partnerId,
        reason_text: REASON,
        before_json: { current_mode: "manual_assisted" },
        after_json: { current_mode: "copilot", credential_prefix: p.prefix },
      },
    ]);
    // The prefix is all of the key that is ever recorded.
    expect(JSON.stringify(await auditOf(org))).not.toContain(p.key);
  });

  it("another partner's key gets 404 on both routes, and nothing is read or made", async () => {
    const org = await seedOrganization();
    await partnerOwning(org);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    const before = await written(org);
    for (const route of routes) {
      for (const ask of [callSample, callBlind]) {
        const res = await ask(route, org, bearer(other.key));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
    }
    expect(await written(org)).toBe(before);
    expect(await stored(org)).toEqual([]);
  });

  it("a key answers an organization of no partner as one that does not exist", async () => {
    const mine = await seedOrganization("Example Organization A");
    const p = await partnerOwning(mine);
    const platformOwn = await seedOrganization("Example Organization B");
    const answers = [];
    for (const organizationId of [platformOwn, newId()]) {
      const res = await read(organizationId, bearer(p.key));
      expect(res.statusCode, res.body).toBe(404);
      answers.push(JSON.stringify(errorOf(res)).replaceAll(organizationId, "<id>"));
    }
    expect(answers[0]).toBe(answers[1]);
    expect(await stored(platformOwn)).toEqual([]);
  });
});

// ----- One organization never reaches another's -----

describe("another organization", () => {
  it("is never read or changed: an owner of one is nobody in the other", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    await seedLogin(orgB, "owner", OUTSIDER_LOGIN);
    const madeB = bodyOf(await read(orgB, asLogin(orgB, OUTSIDER_LOGIN)));
    const beforeB = await written(orgB);

    // The owner of A, with A in its token and B in the path.
    await expectRefusedEverywhere(orgB, asRole(orgA, "owner"), 403, undefined);
    expect(await written(orgB)).toBe(beforeB);

    // Its own change stays in its own organization.
    const changedA = bodyOf(await change(orgA, asRole(orgA, "owner"), SAMPLE_CHANGE));
    expect(changedA.organization_id).toBe(orgA);
    expect(changedA.id).not.toBe(madeB.id);
    expect(await storedOne(orgB)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    expect(await auditOf(orgB)).toEqual([]);
  });

  it("the body names no organization, profile or channel: an id sent there is refused, never used", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    await seedLogin(orgB, "owner", OUTSIDER_LOGIN);
    const madeB = bodyOf(await read(orgB, asLogin(orgB, OUTSIDER_LOGIN)));
    const channelB = await seedChannel(orgB, "account-b", {});
    const before = [await written(orgA), await written(orgB)];
    for (const extra of [
      { organization_id: orgB },
      { id: madeB.id },
      { channel_overrides: [{ channel_connection_id: channelB, mode: "autonomous_supervised" }] },
      { channel_connection_id: channelB },
    ]) {
      const res = await change(orgA, asRole(orgA, "owner"), { ...SAMPLE_CHANGE, ...extra });
      expect(res.statusCode, `${JSON.stringify(extra)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      // The refusal does not repeat the id.
      expect(res.body).not.toContain(orgB);
      expect(res.body).not.toContain(channelB);
    }
    expect([await written(orgA), await written(orgB)]).toEqual(before);
    const config = await pool.query<{ routing_config_json: unknown }>(
      `SELECT routing_config_json FROM channel_connections WHERE id = $1`,
      [channelB],
    );
    expect(config.rows[0]!.routing_config_json).toEqual({});
  });

  it("a channel of another organization is in no answer: channel_overrides are this business's", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    await seedLogin(orgB, "admin", OUTSIDER_LOGIN);
    const channelA = await seedChannel(orgA, "account-a", { ai_mode_override: "copilot" });
    const plainA = await seedChannel(orgA, "account-a-plain", { buffer_enabled: true });
    const channelB = await seedChannel(orgB, "account-b", {
      ai_mode_override: "autonomous_supervised",
    });

    const a = bodyOf(await read(orgA, asRole(orgA, "owner")));
    expect(a.channel_overrides).toEqual([{ channel_connection_id: channelA, mode: "copilot" }]);
    const b = bodyOf(await read(orgB, asLogin(orgB, OUTSIDER_LOGIN)));
    expect(b.channel_overrides).toEqual([
      { channel_connection_id: channelB, mode: "autonomous_supervised" },
    ]);
    expect(JSON.stringify(a)).not.toContain(channelB);
    expect(JSON.stringify(a)).not.toContain(plainA);
    expect(JSON.stringify(b)).not.toContain(channelA);

    // The answer of a change lists them too, and only its own.
    const changed = bodyOf(await change(orgA, asRole(orgA, "owner"), SAMPLE_CHANGE));
    expect(changed.channel_overrides).toEqual(a.channel_overrides);
    // A partner key of A's partner sees the same, and never B's.
    const p = await partnerOwning(orgA);
    expect(bodyOf(await read(orgA, bearer(p.key))).channel_overrides).toEqual(a.channel_overrides);
  });

  it("the same key in another organization is another request", async () => {
    const orgA = await seedOrganization("Example Organization A");
    const orgB = await seedOrganization("Example Organization B");
    await seedLogin(orgA, "owner");
    await seedLogin(orgB, "owner", OUTSIDER_LOGIN);
    const key = idem();
    const first = await call(
      "PATCH",
      autonomyUrl(orgA),
      { ...asRole(orgA, "owner"), ...key },
      SAMPLE_CHANGE,
    );
    expect(first.statusCode, first.body).toBe(200);
    const second = await call(
      "PATCH",
      autonomyUrl(orgB),
      { ...asLogin(orgB, OUTSIDER_LOGIN), ...key },
      { base_revision: 1, current_mode: "copilot", reason: OTHER_REASON },
    );
    expect(second.statusCode, second.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBeUndefined();
    expect(bodyOf(second)).toMatchObject({ organization_id: orgB, current_mode: "copilot" });
    expect(await storedOne(orgA)).toMatchObject({ current_mode: "autonomous_supervised" });
    expect(await storedOne(orgB)).toMatchObject({ current_mode: "copilot" });
  });
});

// ----- The read -----

describe("the read", () => {
  it("makes the profile at the first read, as manual_assisted at revision 1, and writes nothing else", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    expect(await stored(org)).toEqual([]);
    const first = bodyOf(await read(org, asRole(org, "admin")));
    expect(first).toEqual({
      id: first.id,
      organization_id: org,
      current_mode: "manual_assisted",
      revision: 1,
      channel_overrides: [],
      allowed_actions_json: null,
      required_approvals_json: null,
      confidence_thresholds_json: null,
      readiness_score: null,
    });
    const row = await storedOne(org);
    expect(row.id).toBe(first.id);
    // A second read is the same profile, untouched.
    expect(bodyOf(await read(org, asRole(org, "admin")))).toEqual(first);
    expect(await storedOne(org)).toEqual(row);
    expect(await auditOf(org)).toEqual([]);
  });

  it("several first reads at once make one profile", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => read(org, asRole(org, "admin"))),
    );
    const ids = new Set(answers.map((res) => bodyOf(res).id));
    expect(ids.size).toBe(1);
    expect(await stored(org)).toHaveLength(1);
  });

  it("takes no Idempotency-Key and reads nothing from the address", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const res = await call(
      "GET",
      `${autonomyUrl(org)}?current_mode=autonomous_supervised&reason=Quartz`,
      asRole(org, "admin"),
    );
    expect(bodyOf(res)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    expect(await auditOf(org)).toEqual([]);
    expect(logLines.join("\n")).not.toContain("Quartz");
  });

  it("a stored object written by hand as something else is read as none, and the mode is still read and changed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await pool.query(
      `INSERT INTO autonomy_profiles (id, organization_id, current_mode, allowed_actions_json)
       VALUES ($1, $2, 'copilot', $3::jsonb)`,
      [newId(), org, JSON.stringify(["create-appointment"])],
    );
    expect(bodyOf(await read(org, asRole(org, "owner")))).toMatchObject({
      current_mode: "copilot",
      revision: 1,
      allowed_actions_json: null,
    });
    const changed = bodyOf(
      await change(org, asRole(org, "owner"), {
        base_revision: 1,
        current_mode: "manual_assisted",
        reason: REASON,
      }),
    );
    expect(changed).toMatchObject({ current_mode: "manual_assisted", revision: 2 });
    // What the request did not send is as it was.
    expect((await storedOne(org)).allowed_actions_json).toEqual(["create-appointment"]);
  });
});

// ----- The change -----

describe("a change of the mode", () => {
  it("asks a reason, and records the mode before and after with it, by the login's membership", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    const made = bodyOf(await read(org, owner));

    const changed = bodyOf(
      await change(org, owner, {
        base_revision: 1,
        current_mode: "autonomous_supervised",
        reason: `  ${REASON}  `,
      }),
    );
    expect(changed).toEqual({ ...made, current_mode: "autonomous_supervised", revision: 2 });
    expect(await storedOne(org)).toMatchObject({
      id: made.id,
      current_mode: "autonomous_supervised",
      revision: 2,
    });
    const audit = await auditOf(org);
    expect(audit).toEqual([
      {
        action: "autonomy.mode_changed",
        entity_type: "autonomy_profile",
        entity_id: made.id,
        actor_type: "user",
        actor_id: membershipId,
        // Trimmed, as it was read.
        reason_text: REASON,
        before_json: { current_mode: "manual_assisted" },
        after_json: { current_mode: "autonomous_supervised" },
      },
    ]);
    // The author is in the event's own fields: no login id is in its JSON.
    const text = JSON.stringify(audit);
    expect(text).not.toContain(OWNER_LOGIN);
    expect(text).not.toMatch(/clerk/i);
  });

  it("without a reason is 400, and nothing is written", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const before = await written(org);
    for (const body of [
      { base_revision: 1, current_mode: "autonomous_supervised" },
      { base_revision: 1, current_mode: "copilot", allowed_actions_json: { a: true } },
    ]) {
      const res = await change(org, owner, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res)).toEqual({
        code: "INVALID_INPUT",
        message: "reason is required when changing current_mode",
        details: { field: "reason" },
      });
    }
    // A blank reason is no reason, whatever else comes.
    for (const reason of ["", "   ", "\n\t "]) {
      const res = await change(org, owner, {
        base_revision: 1,
        current_mode: "autonomous_supervised",
        reason,
      });
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await written(org)).toBe(before);
  });

  it("a reason is not asked when the mode stays", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const same = bodyOf(
      await change(org, owner, { base_revision: 1, current_mode: "manual_assisted" }),
    );
    expect(same).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    const stored = bodyOf(
      await change(org, owner, {
        base_revision: 1,
        allowed_actions_json: { "send-message": true },
      }),
    );
    expect(stored).toMatchObject({ revision: 2, allowed_actions_json: { "send-message": true } });
  });

  it("goes through the three modes and back, one event a change", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "admin");
    const admin = asRole(org, "admin");
    const path: Mode[] = ["copilot", "autonomous_supervised", "copilot", "manual_assisted"];
    let revision = 1;
    for (const current_mode of path) {
      const changed = bodyOf(
        await change(org, admin, { base_revision: revision, current_mode, reason: REASON }),
      );
      revision += 1;
      expect(changed).toMatchObject({ current_mode, revision });
    }
    const audit = await auditOf(org);
    expect(audit.map((event) => [event.before_json, event.after_json])).toEqual([
      [{ current_mode: "manual_assisted" }, { current_mode: "copilot" }],
      [{ current_mode: "copilot" }, { current_mode: "autonomous_supervised" }],
      [{ current_mode: "autonomous_supervised" }, { current_mode: "copilot" }],
      [{ current_mode: "copilot" }, { current_mode: "manual_assisted" }],
    ]);
  });

  it("works on an organization that was never read: its profile is made at revision 1 and changed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    expect(await stored(org)).toEqual([]);
    const changed = bodyOf(await change(org, asRole(org, "owner"), SAMPLE_CHANGE));
    expect(changed).toMatchObject({ current_mode: "autonomous_supervised", revision: 2 });
    expect(await auditOf(org)).toHaveLength(1);
  });

  it("a refused change of a profile that was never read leaves no profile behind", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const stale = await change(org, asRole(org, "owner"), { ...SAMPLE_CHANGE, base_revision: 4 });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale).details).toEqual({ current_revision: 1 });
    expect(await stored(org)).toEqual([]);
  });
});

describe("the revision of a change", () => {
  it("goes up by one on every write, and a stale one is 409 with the current one", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const second = bodyOf(
      await change(org, owner, { base_revision: 1, current_mode: "copilot", reason: REASON }),
    );
    expect(second.revision).toBe(2);

    const before = await written(org);
    const stale = await change(org, owner, {
      base_revision: 1,
      current_mode: "autonomous_supervised",
      reason: OTHER_REASON,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale)).toEqual({
      code: "AUTONOMY_VERSION_CONFLICT",
      message: "How the AI works changed since it was read",
      details: { current_revision: 2 },
    });
    // A revision that was never the profile's is the same conflict.
    const ahead = await change(org, owner, {
      base_revision: 7,
      current_mode: "autonomous_supervised",
      reason: OTHER_REASON,
    });
    expect(ahead.statusCode, ahead.body).toBe(409);
    expect(errorOf(ahead).details).toEqual({ current_revision: 2 });
    // The conflict is told even when the change would change nothing, and before a missing reason.
    for (const body of [
      { base_revision: 1, current_mode: "copilot" },
      { base_revision: 1, current_mode: "autonomous_supervised" },
    ]) {
      const res = await change(org, owner, body);
      expect(res.statusCode, res.body).toBe(409);
    }
    expect(await written(org)).toBe(before);

    const third = bodyOf(
      await change(org, owner, {
        base_revision: 2,
        current_mode: "autonomous_supervised",
        reason: OTHER_REASON,
      }),
    );
    expect(third).toMatchObject({ current_mode: "autonomous_supervised", revision: 3 });
    expect(bodyOf(await read(org, owner))).toEqual(third);
  });

  it("of several changes sent at once with the same revision, one is written, with one event", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));

    const asked: Mode[] = [
      "copilot",
      "autonomous_supervised",
      "copilot",
      "autonomous_supervised",
      "copilot",
      "autonomous_supervised",
    ];
    const answers = await Promise.all(
      asked.map((current_mode) =>
        change(org, owner, { base_revision: 1, current_mode, reason: `${REASON} ${current_mode}` }),
      ),
    );
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    const winner = bodyOf(answers.find((res) => res.statusCode === 200)!);
    expect(winner.revision).toBe(2);
    for (const res of answers.filter((answer) => answer.statusCode === 409)) {
      expect(errorOf(res)).toMatchObject({
        code: "AUTONOMY_VERSION_CONFLICT",
        details: { current_revision: 2 },
      });
    }
    // The mode stored, its revision and the one event tell the same change.
    const row = await storedOne(org);
    expect(row).toMatchObject({ current_mode: winner.current_mode, revision: 2 });
    const audit = await auditOf(org);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      before_json: { current_mode: "manual_assisted" },
      after_json: { current_mode: winner.current_mode },
      reason_text: `${REASON} ${winner.current_mode}`,
    });
  });

  it("two people each change another thing with the revision both read: the second is told", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await seedLogin(org, "admin");
    bodyOf(await read(org, asRole(org, "owner")));
    const first = await change(org, asRole(org, "owner"), {
      base_revision: 1,
      current_mode: "autonomous_supervised",
      reason: REASON,
    });
    expect(first.statusCode, first.body).toBe(200);
    const second = await change(org, asRole(org, "admin"), {
      base_revision: 1,
      allowed_actions_json: { "send-message": true },
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(await storedOne(org)).toMatchObject({
      current_mode: "autonomous_supervised",
      allowed_actions_json: null,
      revision: 2,
    });
  });
});

// ----- Nothing written twice -----

describe("the same request twice", () => {
  it("a change without Idempotency-Key is 400, and nothing is written or made", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const res = await call("PATCH", autonomyUrl(org), asRole(org, "owner"), SAMPLE_CHANGE);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res)).toMatchObject({
      code: "INVALID_INPUT",
      details: { header: "Idempotency-Key" },
    });
    expect(await stored(org)).toEqual([]);
    expect(await auditOf(org)).toEqual([]);
  });

  it("the same change with the same key is written once; with another key it is a conflict", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));

    const headers = { ...owner, ...idem() };
    const first = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(first.statusCode, first.body).toBe(200);
    const second = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect((await storedOne(org)).revision).toBe(2);
    expect(await auditOf(org)).toHaveLength(1);

    // Sent again as a new request: the revision it carries is no longer the profile's.
    const again = await change(org, owner, SAMPLE_CHANGE);
    expect(again.statusCode, again.body).toBe(409);
    expect(await storedOne(org)).toMatchObject({
      revision: 2,
      current_mode: "autonomous_supervised",
    });
    expect(await auditOf(org)).toHaveLength(1);
  });

  it("a caller who lost the role never gets a stored answer back", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "admin");
    const headers = { ...asRole(org, "admin"), ...idem() };
    const first = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(first.statusCode, first.body).toBe(200);

    await setMemberRole(pool, membershipId, "operator");
    const again = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).details).toEqual({ required_role: "admin" });
    expect(again.body).not.toContain("autonomous_supervised");
    expect((await storedOne(org)).revision).toBe(2);
  });

  it("a caller who lost the module never gets a stored answer back either", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    const headers = { ...asRole(org, "owner"), ...idem() };
    const first = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(first.statusCode, first.body).toBe(200);
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["autonomy"] });
    const again = await call("PATCH", autonomyUrl(org), headers, SAMPLE_CHANGE);
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).details).toEqual({ module: "autonomy" });
  });
});

describe("a change that changes nothing", () => {
  it("answers the profile as it is and writes nothing: no revision, no event", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    const changed = bodyOf(
      await change(org, owner, {
        base_revision: 1,
        current_mode: "copilot",
        reason: REASON,
        allowed_actions_json: { b: { y: 2, x: [1, 2] }, a: true },
      }),
    );
    expect(changed.revision).toBe(2);
    const before = await written(org);
    for (const body of [
      { base_revision: 2, current_mode: "copilot" },
      { base_revision: 2, current_mode: "copilot", reason: OTHER_REASON },
      // The same object, its keys in another order.
      { base_revision: 2, allowed_actions_json: { a: true, b: { x: [1, 2], y: 2 } } },
      {
        base_revision: 2,
        current_mode: "copilot",
        reason: OTHER_REASON,
        allowed_actions_json: { a: true, b: { x: [1, 2], y: 2 } },
      },
    ]) {
      expect(bodyOf(await change(org, owner, body)), JSON.stringify(body)).toEqual(changed);
    }
    expect(await written(org)).toBe(before);
  });

  it("a body that sends nothing to change is 400", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const before = await written(org);
    for (const body of [{}, { base_revision: 1 }, { base_revision: 1, reason: REASON }]) {
      const res = await change(org, owner, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await written(org)).toBe(before);
  });
});

// ----- What a write touches -----

describe("what a change takes and touches", () => {
  it("a body out of its format is 400 and writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const before = await written(org);
    for (const body of [
      { current_mode: "copilot", reason: REASON },
      { base_revision: 0, current_mode: "copilot", reason: REASON },
      { base_revision: "1", current_mode: "copilot", reason: REASON },
      { base_revision: 1, current_mode: "fully_autonomous", reason: REASON },
      { base_revision: 1, current_mode: "copilot", reason: "x".repeat(501) },
      { base_revision: 1, allowed_actions_json: ["create-appointment"] },
      { base_revision: 1, required_approvals_json: null },
      { base_revision: 1, current_mode: "copilot", reason: REASON, readiness_score: "0.9" },
      { base_revision: 1, current_mode: "copilot", reason: REASON, revision: 9 },
    ]) {
      const res = await change(org, owner, body);
      expect(res.statusCode, `${JSON.stringify(body).slice(0, 80)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      // No refusal repeats what the caller wrote.
      for (const value of NEVER_LOGGED) expect(res.body).not.toContain(value);
      expect(res.body).not.toContain("fully_autonomous");
    }
    expect(await written(org)).toBe(before);
  });

  it("the three stored objects are still taken and stored, read by who reads them, and recorded by name only", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    const made = bodyOf(await read(org, owner));
    const allowed = { "create-appointment": true, note: STORED_VALUE };
    const required = { "create-refund": "staff" };
    const thresholds = { "create-charge": 0.95 };

    const changed = bodyOf(
      await change(org, owner, {
        base_revision: 1,
        allowed_actions_json: allowed,
        required_approvals_json: required,
        confidence_thresholds_json: thresholds,
      }),
    );
    expect(changed).toEqual({
      ...made,
      revision: 2,
      allowed_actions_json: allowed,
      required_approvals_json: required,
      confidence_thresholds_json: thresholds,
    });
    // The read seam of the stored objects answers what was stored, as before.
    expect(await seams.fetchOrgAutonomyPolicies(org)).toEqual({
      organizationId: org,
      currentMode: "manual_assisted",
      allowedActions: allowed,
      requiredApprovals: required,
      confidenceThresholds: thresholds,
    });
    const audit = await auditOf(org);
    expect(audit).toEqual([
      {
        action: "autonomy.updated",
        entity_type: "autonomy_profile",
        entity_id: made.id,
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
        before_json: null,
        after_json: {
          fields: ["allowed_actions_json", "required_approvals_json", "confidence_thresholds_json"],
        },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(STORED_VALUE);

    // One of them changed again: only its column, only its name.
    const again = bodyOf(
      await change(org, owner, {
        base_revision: 2,
        required_approvals_json: { "create-refund": "none" },
        confidence_thresholds_json: thresholds,
      }),
    );
    expect(again).toMatchObject({ revision: 3, allowed_actions_json: allowed });
    expect((await auditOf(org))[1]).toMatchObject({
      action: "autonomy.updated",
      after_json: { fields: ["required_approvals_json"] },
    });
  });

  it("the mode and a stored object in one request: one revision, an event of each", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const changed = bodyOf(
      await change(org, asRole(org, "owner"), {
        base_revision: 1,
        current_mode: "copilot",
        reason: REASON,
        confidence_thresholds_json: { a: 0.5 },
      }),
    );
    expect(changed).toMatchObject({ current_mode: "copilot", revision: 2 });
    // Both of one transaction, at one time: told apart by their action.
    const events = (await auditOf(org)).map((event) => [event.action, event.reason_text]);
    expect(events.sort()).toEqual([
      ["autonomy.mode_changed", REASON],
      ["autonomy.updated", REASON],
    ]);
  });

  it("a disabled organization is refused with 403 ORGANIZATION_DISABLED, read and write", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    bodyOf(await read(org, asRole(org, "owner")));
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const route of routes) {
      const res = await callSample(route, org, asRole(org, "owner"));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
    expect(await storedOne(org)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
  });
});

// ----- The mode, the revision and the event, together -----

describe("the mode, its revision and its event", () => {
  it("are written together: a change whose event cannot be recorded changes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const before = await stored(org);

    const answers = await withBroken(
      `ALTER TABLE audit_events RENAME TO audit_events_moved`,
      `ALTER TABLE audit_events_moved RENAME TO audit_events`,
      async () => [
        await change(org, owner, SAMPLE_CHANGE),
        await change(org, owner, { base_revision: 1, allowed_actions_json: { a: true } }),
      ],
    );
    for (const res of answers) expect(res.statusCode, res.body).toBe(500);
    // Neither the mode, nor the stored object, nor the revision moved.
    expect(await stored(org)).toEqual(before);
    expect(await auditOf(org)).toEqual([]);
    // And the failure said nothing of the reason.
    for (const res of answers) {
      for (const value of NEVER_LOGGED) expect(res.body).not.toContain(value);
    }
    // The profile is as changeable as before.
    expect(bodyOf(await change(org, owner, SAMPLE_CHANGE)).revision).toBe(2);
  });

  it("and a change that cannot be committed leaves no event behind", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const before = await stored(org);

    // The throw-away database refuses the change at the very end of its
    // transaction, after the profile and the event were both written in it.
    const res = await withBroken(
      `CREATE FUNCTION test_refuse_at_commit() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'synthetic refusal at commit'; END $$;
       CREATE CONSTRAINT TRIGGER test_refuse_at_commit
         AFTER UPDATE ON autonomy_profiles
         DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW EXECUTE FUNCTION test_refuse_at_commit()`,
      `DROP TRIGGER test_refuse_at_commit ON autonomy_profiles;
       DROP FUNCTION test_refuse_at_commit()`,
      () => change(org, owner, SAMPLE_CHANGE),
    );
    expect(res.statusCode, res.body).toBe(500);
    // The mode did not change, and no event says that it did.
    expect(await stored(org)).toEqual(before);
    expect(await auditOf(org)).toEqual([]);
    expect(bodyOf(await change(org, owner, SAMPLE_CHANGE)).revision).toBe(2);
    expect(await auditOf(org)).toHaveLength(1);
  });

  it("a refused change leaves no event, and an event never tells a mode that was not stored", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await seedLogin(org, "operator");
    const owner = asRole(org, "owner");
    bodyOf(await read(org, owner));
    const refusals = [
      await change(org, owner, { ...SAMPLE_CHANGE, base_revision: 9 }),
      await change(org, owner, { base_revision: 1, current_mode: "copilot" }),
      await change(org, owner, { base_revision: 1, current_mode: "nonsense", reason: REASON }),
      await change(org, asRole(org, "operator"), SAMPLE_CHANGE),
      await call("PATCH", autonomyUrl(org), owner, SAMPLE_CHANGE),
    ];
    expect(refusals.map((res) => res.statusCode)).toEqual([409, 400, 400, 403, 400]);
    expect(await auditOf(org)).toEqual([]);
    expect(await storedOne(org)).toMatchObject({ current_mode: "manual_assisted", revision: 1 });

    bodyOf(await change(org, owner, SAMPLE_CHANGE));
    const row = await storedOne(org);
    const audit = await auditOf(org);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after_json).toEqual({ current_mode: row.current_mode });
    expect(row.revision).toBe(2);
  });

  it("who reads the audit trail keeps reading these events, by their entity and action", async () => {
    const org = await seedOrganization();
    const membershipId = await seedLogin(org, "owner");
    const changed = bodyOf(await change(org, asRole(org, "owner"), SAMPLE_CHANGE));
    const page = await staffRead.listAuditEvents(
      { organization_id: org, entity_type: "autonomy_profile", action: "autonomy.mode_changed" },
      1,
      25,
    );
    expect(page.total).toBe(1);
    expect(page.data[0]).toMatchObject({
      organization_id: org,
      entity_type: "autonomy_profile",
      entity_id: changed.id,
      action: "autonomy.mode_changed",
      actor_type: "user",
      actor_id: membershipId,
      reason_text: REASON,
      before_json: { current_mode: "manual_assisted" },
      after_json: { current_mode: "autonomous_supervised" },
    });
    // And by its author, which the event now has.
    const byAuthor = await staffRead.listAuditEvents({ actor_id: membershipId }, 1, 25);
    expect(byAuthor.data.map((event) => event.action)).toEqual(["autonomy.mode_changed"]);
  });
});

// ----- What a person typed -----

describe("a reason and a stored value", () => {
  it("are in no log line, error or stored record, accepted or refused, even when the database fails", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await seedLogin(org, "operator");
    const owner = asRole(org, "owner");
    const p = await partnerOwning(org);
    const person = await personOf(p, org, "admin", ["faq"]);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    bodyOf(await read(org, owner));
    logLines.length = 0;

    const stored = { note: STORED_VALUE };
    const accepted = [
      await change(org, owner, { base_revision: 1, current_mode: "copilot", reason: REASON }),
      await change(org, owner, { base_revision: 2, allowed_actions_json: stored, reason: REASON }),
      // Changes nothing.
      await change(org, owner, { base_revision: 3, current_mode: "copilot", reason: OTHER_REASON }),
    ];
    for (const res of accepted) expect(res.statusCode, res.body).toBe(200);

    const full = {
      base_revision: 3,
      current_mode: "autonomous_supervised",
      reason: OTHER_REASON,
      allowed_actions_json: stored,
    };
    const refused = [
      // Stale, out of its format, unknown key, no key.
      await change(org, owner, { ...full, base_revision: 1 }),
      await change(org, owner, { ...full, current_mode: "nonsense" }),
      await change(org, owner, { ...full, reason: `${OTHER_REASON} ${"x".repeat(500)}` }),
      await change(org, owner, { ...full, [OTHER_REASON]: STORED_VALUE }),
      await call("PATCH", autonomyUrl(org), owner, full),
      // By its role, its module, without credentials, another partner's key.
      await change(org, asRole(org, "operator"), full),
      await change(org, bearer(person.token), full),
      await change(org, {}, full),
      await change(org, bearer(other.key), full),
      // Not JSON at all.
      await app.inject({
        method: "PATCH",
        url: autonomyUrl(org),
        headers: { ...owner, ...idem(), "content-type": "application/json" },
        payload: `{"base_revision":3,"reason":"${OTHER_REASON}",`,
      }),
      // In the address, where nothing is read.
      await call(
        "PATCH",
        `${autonomyUrl(org)}?reason=${encodeURIComponent(OTHER_REASON)}&note=${STORED_VALUE}`,
        { ...owner, ...idem() },
        { base_revision: 9, current_mode: "copilot" },
      ),
    ];
    expect(refused.map((res) => res.statusCode)).toEqual([
      409, 400, 400, 400, 400, 403, 403, 401, 404, 400, 409,
    ]);
    // The database fails under a change and under a read.
    const failed = await withBroken(
      `ALTER TABLE autonomy_profiles RENAME COLUMN readiness_score TO readiness_score_moved`,
      `ALTER TABLE autonomy_profiles RENAME COLUMN readiness_score_moved TO readiness_score`,
      async () => [await change(org, owner, full), await read(org, owner)],
    );
    for (const res of failed) expect(res.statusCode, res.body).toBe(500);

    // No answer but the profile's own repeats a stored value, and none a reason.
    for (const res of [...accepted, ...refused, ...failed]) {
      for (const value of NEVER_LOGGED.filter((v) => !/topaz/.test(v))) {
        expect(res.body, `${res.statusCode} ${value}`).not.toContain(value);
      }
    }
    for (const res of [...refused, ...failed]) {
      expect(res.body, String(res.statusCode)).not.toContain("topaz");
    }

    // The log has the lines of these requests, the two failures among them,
    // and no reason and no stored value in any of them.
    const logged = logLines.join("\n");
    const requestLines = logLines.filter((line) => line.includes(`"url":"${autonomyUrl(org)}"`));
    expect(requestLines.length).toBeGreaterThanOrEqual(accepted.length + refused.length);
    expect(logLines.filter((line) => line.includes('"type":"DrizzleQueryError"'))).toHaveLength(2);
    expect(logged).not.toContain("Failed query");
    expect(logged).not.toContain("params:");
    for (const value of [...NEVER_LOGGED, encodeURIComponent(OTHER_REASON)]) {
      expect(logged, value).not.toContain(value);
    }
    // No address was logged with its query string.
    expect(logged).not.toContain("autonomy?");
    expect(logged).not.toContain("reason=");
    // Nor a key, a key's prefix, a code or a token.
    for (const value of [p.key, p.prefix, other.key, other.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }

    // A reason is in its audit event, and nowhere else that is kept.
    const audit = await auditOf(org);
    expect(audit.map((event) => [event.action, event.reason_text])).toEqual([
      ["autonomy.mode_changed", REASON],
      ["autonomy.updated", REASON],
    ]);
    expect(JSON.stringify(audit.map((event) => [event.before_json, event.after_json]))).not.toMatch(
      /Quartz|Garnet|topaz/,
    );
    const records = (await redisRecords()).join("\n");
    for (const value of NEVER_LOGGED.filter((v) => !/topaz/.test(v))) {
      expect(records, value).not.toContain(value);
    }
  });
});

// ----- What decides with the mode -----

describe("the resolver, which these routes do not change", () => {
  it("decides with the mode these routes write, for each of the three modes", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    // Before anything was read or written: the default, and what a first read then answers.
    expect(await resolver.resolveExecutionMode({ organizationId: org })).toBe("manual_assisted");
    let current = bodyOf(await read(org, owner));
    expect(current.current_mode).toBe("manual_assisted");

    for (const mode of [...MODES].reverse()) {
      const res = await change(org, owner, {
        base_revision: current.revision,
        current_mode: mode,
        reason: REASON,
      });
      current = bodyOf(res);
      expect(current.current_mode).toBe(mode);
      expect(await resolver.resolveExecutionMode({ organizationId: org })).toBe(mode);
      expect(
        await resolver.resolveExecutionMode({ organizationId: org, channelConnectionId: null }),
      ).toBe(mode);
    }
  });

  it("a refused change decides nothing: the resolver keeps the mode stored", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    await seedLogin(org, "operator");
    bodyOf(await change(org, asRole(org, "owner"), { ...SAMPLE_CHANGE, current_mode: "copilot" }));
    for (const res of [
      await change(org, asRole(org, "operator"), { ...SAMPLE_CHANGE, base_revision: 2 }),
      await change(org, asRole(org, "owner"), SAMPLE_CHANGE),
      await change(org, asRole(org, "owner"), {
        base_revision: 2,
        current_mode: "autonomous_supervised",
      }),
    ]) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(await resolver.resolveExecutionMode({ organizationId: org })).toBe("copilot");
  });

  it("a channel's own mode wins on that channel, and the answer lists exactly those channels", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "owner");
    const owner = asRole(org, "owner");
    const own = await seedChannel(org, "account-own", { ai_mode_override: "manual_assisted" });
    const plain = await seedChannel(org, "account-plain", { buffer_enabled: false });
    const unreadable = await seedChannel(org, "account-unreadable", {
      ai_mode_override: "autonomous_supervised",
      // The resolver cannot read this configuration: the profile's mode is used there.
      buffer_cutoff_seconds: -5,
    });

    const changed = bodyOf(await change(org, owner, SAMPLE_CHANGE));
    expect(changed.current_mode).toBe("autonomous_supervised");
    expect(changed.channel_overrides).toEqual([
      { channel_connection_id: own, mode: "manual_assisted" },
    ]);

    const decided = async (channelConnectionId: string) =>
      resolver.resolveExecutionMode({ organizationId: org, channelConnectionId });
    expect(await decided(own)).toBe("manual_assisted");
    expect(await decided(plain)).toBe("autonomous_supervised");
    expect(await decided(unreadable)).toBe("autonomous_supervised");
    // What the answer lists is what the resolver decides, channel by channel.
    const listed = new Map(
      changed.channel_overrides.map((entry) => [entry.channel_connection_id, entry.mode]),
    );
    for (const channel of [own, plain, unreadable]) {
      expect(await decided(channel), channel).toBe(listed.get(channel) ?? changed.current_mode);
    }
    // No request changed a channel's mode.
    const config = await pool.query<{ routing_config_json: unknown }>(
      `SELECT routing_config_json FROM channel_connections WHERE id = $1`,
      [own],
    );
    expect(config.rows[0]!.routing_config_json).toEqual({ ai_mode_override: "manual_assisted" });
  });
});
