/**
 * Integration test — the calendar routes from before the agenda's own, over
 * HTTP (src/modules/calendar/routes.ts):
 *
 *   /api/v1/organizations/{organization_id}/calendars                       GET, POST
 *   …/professionals/{professionalId}/schedule-overrides                     POST
 *   …/calendars/{id}/availability                                           GET
 *   …/calendars/{id}/appointments                                           POST
 *   …/appointments/{id}                                                     PATCH
 *   …/appointments/{id}/cancel, /confirm, /complete, /no-show               POST
 *
 *  - who may call: every route by role, without the module, and by each kind
 *    of caller (a login, a partner's person, a partner key, nobody), each
 *    refused before the route reads anything of the request;
 *  - one organization never reaches another's: an id of another organization
 *    answers exactly as one that does not exist, in the path and in the body;
 *  - the statuses over HTTP: the repeat, the refusal with the current status;
 *  - a reschedule: the day and the time both required, one new appointment
 *    for two at once;
 *  - the same POST or PATCH twice writes once, and a change that changes
 *    nothing writes nothing;
 *  - a period with no start and end is refused; a calendar made without a
 *    time zone takes the organization's;
 *  - who wrote is recorded in the write's transaction, and no answer, event
 *    or log line carries a customer's name, phone or e-mail, or the reason of
 *    a cancel.
 *
 * Bevox logins come through their test seam (`x-test-clerk-user`, honored
 * only with TEST_AUTH_BYPASS_ENABLED=true); a partner's person through a
 * grant and its redeem; a partner key is issued at run time. No key or token
 * is written in this file; the secrets are obviously fake.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Booking from "@/modules/calendar/booking.js";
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

const ROLES = ["owner", "admin", "operator", "professional_viewer"] as const;
type Role = (typeof ROLES)[number];
const RANK: Record<Role, number> = { professional_viewer: 0, operator: 1, admin: 2, owner: 3 };
const loginOf = (role: string) => `test_login_${role}`;

// Synthetic personal data: none of it may reach an answer it does not belong to, an event or a log.
const CUSTOMER_NAME = "Zed Example Customer";
const CUSTOMER_PHONE = "+5500000000042";
const CUSTOMER_EMAIL = "zed.customer@example.com";
const CANCEL_REASON = "Zed called to say the dog is ill";
const PERSONAL = [
  CUSTOMER_NAME,
  "Zed Example",
  CUSTOMER_PHONE,
  "5500000000042",
  CUSTOMER_EMAIL,
  CANCEL_REASON,
];

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id?: string };
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let booking: typeof Booking;
let partners: typeof PartnerService;
let newId: () => string;
let flushRedis: () => Promise<unknown>;
const logLines: string[] = [];

/** Sends every line the logger writes to `logLines` instead of stdout. */
function captureLogs(log: unknown): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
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
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  // Every line the server would write, at its most talkative, is read below.
  process.env.LOG_LEVEL = "trace";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_API_BASE_URL;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
  delete process.env.PARTNER_RATE_LIMIT_PER_MINUTE;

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

  booking = await import("@/modules/calendar/booking.js");
  partners = await import("@/modules/partners/service.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await clearTeam(pool);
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

// ----- Fixtures -----

/** A day `n` days from today (UTC), `YYYY-MM-DD`: in the future in every time zone from 2 on. */
function day(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

async function seedProfessional(orgId: string, serviceId: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,'Test Professional','provider',true,true)`,
    [id, orgId],
  );
  await pool.query(
    `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
     VALUES ($1,$2,$3,$4)`,
    [newId(), orgId, id, serviceId],
  );
  for (let dow = 0; dow <= 6; dow++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,'08:00','20:00')`,
      [newId(), orgId, id, dow],
    );
  }
  return id;
}

/** An organization with a calendar, a one-hour service and a professional that works every day. */
async function newWorld(timezone = "America/Sao_Paulo"): Promise<World> {
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR','active')`,
    [orgId, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Test Service',60,1,'BRL',true)`,
    [serviceId, orgId],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
    [calendarId, orgId, timezone],
  );
  const professionalId = await seedProfessional(orgId, serviceId);
  return { orgId, calendarId, serviceId, professionalId };
}

async function seedCustomer(orgId: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone, primary_email)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, orgId, CUSTOMER_NAME, CUSTOMER_PHONE, CUSTOMER_EMAIL],
  );
  return id;
}

/** A package of sessions a customer of the organization holds; returns the customer's package id. */
async function seedPackage(orgId: string, customerId: string): Promise<string> {
  const servicePackageId = newId();
  await pool.query(
    `INSERT INTO service_packages (id, organization_id, name, sessions_included, price_amount)
     VALUES ($1,$2,'Test Package',5,100)`,
    [servicePackageId, orgId],
  );
  const id = newId();
  await pool.query(
    `INSERT INTO customer_packages
       (id, organization_id, customer_id, service_package_id, sessions_total, sessions_remaining)
     VALUES ($1,$2,$3,$4,5,5)`,
    [id, orgId, customerId, servicePackageId],
  );
  return id;
}

/** A login's active membership in the organization; returns the membership id. */
async function seedLogin(
  orgId: string,
  role: string,
  clerkUserId = loginOf(role),
): Promise<string> {
  const member = await seedMember(pool, { organizationId: orgId, role, clerkUserId });
  return member.membershipId;
}

/** Books an appointment through the module, with a customer typed in, and leaves it in the status. */
async function seedAppointment(
  w: World,
  date: string,
  startTime: string,
  status = "scheduled",
): Promise<string> {
  const r = await booking.createAppointment({
    organizationId: w.orgId,
    calendarId: w.calendarId,
    serviceId: w.serviceId,
    professionalId: w.professionalId,
    customerName: CUSTOMER_NAME,
    customerPhone: CUSTOMER_PHONE,
    customerEmail: CUSTOMER_EMAIL,
    date,
    startTime,
    source: "manual",
  });
  expect(r.status).toBe("booked");
  if (status !== "scheduled") {
    await pool.query(`UPDATE appointments SET status = $1 WHERE id = $2`, [
      status,
      r.appointment_id,
    ]);
  }
  return r.appointment_id!;
}

const statusOf = async (id: string) =>
  (await pool.query<{ status: string }>(`SELECT status FROM appointments WHERE id = $1`, [id]))
    .rows[0]!.status;

/** What the routes may write in an organization, to compare before and after. */
async function written(orgId: string) {
  const one = async (sql: string) => (await pool.query<{ n: number }>(sql, [orgId])).rows[0]!.n;
  const appointments = await pool.query<{ id: string; status: string; updated_at: Date }>(
    `SELECT id, status, updated_at FROM appointments WHERE organization_id = $1 ORDER BY id`,
    [orgId],
  );
  return {
    appointments: appointments.rows,
    calendars: await one(`SELECT count(*)::int AS n FROM calendars WHERE organization_id = $1`),
    overrides: await one(
      `SELECT count(*)::int AS n FROM professional_schedule_overrides WHERE organization_id = $1`,
    ),
    outbox: await one(
      `SELECT count(*)::int AS n FROM google_sync_outbox WHERE organization_id = $1`,
    ),
    intents: await one(
      `SELECT count(*)::int AS n FROM waitlist_match_outbox WHERE organization_id = $1`,
    ),
    audit: await one(`SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1`),
  };
}

async function auditOf(orgId: string) {
  const res = await pool.query<{
    action: string;
    entity_type: string;
    entity_id: string | null;
    actor_type: string;
    actor_id: string | null;
    reason_text: string | null;
    before_json: Record<string, unknown> | null;
    after_json: Record<string, unknown> | null;
  }>(
    `SELECT action, entity_type, entity_id, actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events WHERE organization_id = $1 ORDER BY created_at, action, entity_id`,
    [orgId],
  );
  return res.rows;
}

// ----- Calls -----

const base = (orgId: string) => `/api/v1/organizations/${orgId}`;
const asLogin = (orgId: string, role: string) => ({
  "x-test-clerk-organization": orgId,
  "x-test-clerk-user": loginOf(role),
});
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const idem = () => ({ "idempotency-key": `test-${newId()}` });

interface Call {
  method: "GET" | "POST" | "PATCH";
  url: string;
  payload?: unknown;
}

/** Sends the call; a write gets a fresh `Idempotency-Key` unless the headers carry one. */
function send(call: Call, headers: Record<string, string>): Promise<LightMyRequestResponse> {
  const write = call.method !== "GET";
  return app.inject({
    method: call.method,
    url: call.url,
    headers: { ...(write ? idem() : {}), ...headers },
    ...(write ? { payload: (call.payload ?? {}) as Record<string, unknown> } : {}),
  });
}

function errorOf(res: LightMyRequestResponse): ErrorBody["error"] {
  return (res.json() as ErrorBody).error;
}

/** An error answer without what differs from one request to another: its request id and the id asked for. */
function shapeOf(res: LightMyRequestResponse, id: string) {
  const error = { ...errorOf(res) };
  delete error.request_id;
  return {
    status: res.statusCode,
    error: JSON.parse(JSON.stringify(error).replaceAll(id, "<id>")) as unknown,
  };
}

interface Probe {
  name: string;
  minimum: "operator" | "admin";
  success: 200 | 201;
  call: Call;
  /** The same route with ids and a body that are none: 400 for whoever may call it. */
  garbage: Call;
}

/** One valid request for each of the ten routes, on fresh appointments of the world. */
async function probesOf(w: World): Promise<Probe[]> {
  const b = base(w.orgId);
  const toMove = await seedAppointment(w, day(3), "08:00");
  const toCancel = await seedAppointment(w, day(3), "09:00");
  const toConfirm = await seedAppointment(w, day(3), "10:00");
  const toComplete = await seedAppointment(w, day(3), "11:00");
  const toMiss = await seedAppointment(w, day(3), "12:00");
  const bad = "not-a-uuid";
  return [
    {
      name: "GET /calendars",
      minimum: "operator",
      success: 200,
      call: { method: "GET", url: `${b}/calendars` },
      // Nothing of this request can be wrong but its organization.
      garbage: { method: "GET", url: `/api/v1/organizations/${bad}/calendars` },
    },
    {
      name: "POST /calendars",
      minimum: "admin",
      success: 201,
      call: { method: "POST", url: `${b}/calendars`, payload: { name: "Second" } },
      garbage: { method: "POST", url: `${b}/calendars`, payload: { nonsense: true } },
    },
    {
      name: "POST /professionals/:professionalId/schedule-overrides",
      minimum: "admin",
      success: 201,
      call: {
        method: "POST",
        url: `${b}/professionals/${w.professionalId}/schedule-overrides`,
        payload: { date: day(30), type: "holiday" },
      },
      garbage: {
        method: "POST",
        url: `${b}/professionals/${bad}/schedule-overrides`,
        payload: { nonsense: true },
      },
    },
    {
      name: "GET /calendars/:id/availability",
      minimum: "operator",
      success: 200,
      call: {
        method: "GET",
        url: `${b}/calendars/${w.calendarId}/availability?service_id=${w.serviceId}&date_from=${day(5)}&date_to=${day(5)}`,
      },
      garbage: { method: "GET", url: `${b}/calendars/${bad}/availability?service_id=${bad}` },
    },
    {
      name: "POST /calendars/:id/appointments",
      minimum: "operator",
      success: 201,
      call: {
        method: "POST",
        url: `${b}/calendars/${w.calendarId}/appointments`,
        payload: {
          service_id: w.serviceId,
          date: day(5),
          start_time: "10:00",
          customer_name: CUSTOMER_NAME,
          customer_phone: CUSTOMER_PHONE,
        },
      },
      garbage: {
        method: "POST",
        url: `${b}/calendars/${bad}/appointments`,
        payload: { nonsense: true },
      },
    },
    {
      name: "PATCH /appointments/:id",
      minimum: "operator",
      success: 200,
      call: {
        method: "PATCH",
        url: `${b}/appointments/${toMove}`,
        payload: { date: day(6), start_time: "10:00" },
      },
      garbage: { method: "PATCH", url: `${b}/appointments/${bad}`, payload: { nonsense: true } },
    },
    ...(
      [
        ["cancel", toCancel],
        ["confirm", toConfirm],
        ["complete", toComplete],
        ["no-show", toMiss],
      ] as const
    ).map(
      ([verb, id]): Probe => ({
        name: `POST /appointments/:id/${verb}`,
        minimum: "operator",
        success: 200,
        call: { method: "POST", url: `${b}/appointments/${id}/${verb}` },
        garbage: { method: "POST", url: `${b}/appointments/${bad}/${verb}` },
      }),
    ),
  ];
}

interface PartnerSetup {
  partnerId: string;
  key: string;
}

async function partnerOwning(orgId: string): Promise<PartnerSetup> {
  const partner = await partners.createPartner("Example Partner", CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  await partners.linkOrganization(partner.id, orgId, CLI);
  return { partnerId: partner.id, key: issued.key };
}

/** A person of the partner, with an access token obtained by a grant and its redeem. */
async function personToken(p: PartnerSetup, orgId: string): Promise<string> {
  const grant = await app.inject({
    method: "POST",
    url: "/api/v1/partner/embed-grants",
    headers: bearer(p.key),
    payload: {
      organization_id: orgId,
      person: { external_id: "person-owner", name: "Test Partner Person", role: "owner" },
      modules: ["agenda"],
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
  return (redeem.json() as { access_token: string }).access_token;
}

// ----- Who may call -----

describe("who may call the calendar routes", () => {
  it.each(ROLES)("a login with the role %s: each route by its minimum", async (role) => {
    const w = await newWorld();
    await seedLogin(w.orgId, role);
    const probes = await probesOf(w);
    expect(probes).toHaveLength(10);

    for (const probe of probes) {
      const allowed = RANK[role] >= RANK[probe.minimum];
      if (!allowed) {
        const before = await written(w.orgId);
        // Refused by its role whatever it sends: a good request and one that is all wrong.
        for (const call of [probe.call, probe.garbage]) {
          if (call.url.includes("/organizations/not-a-uuid/")) continue;
          const res = await send(call, asLogin(w.orgId, role));
          expect(res.statusCode, `${probe.name}: ${res.body}`).toBe(403);
          expect(errorOf(res), probe.name).toMatchObject({
            code: "FORBIDDEN",
            details: { required_role: probe.minimum },
          });
        }
        expect(await written(w.orgId), probe.name).toEqual(before);
        continue;
      }
      const res = await send(probe.call, asLogin(w.orgId, role));
      expect(res.statusCode, `${probe.name}: ${res.body}`).toBe(probe.success);
    }
  });

  it("a member with the role professional_viewer reaches none of the ten", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "professional_viewer");
    const before = await written(w.orgId);
    for (const probe of await probesOf(w)) {
      const res = await send(probe.call, asLogin(w.orgId, "professional_viewer"));
      expect(res.statusCode, probe.name).toBe(403);
    }
    // The five appointments of the probes, and nothing the calls wrote.
    const after = await written(w.orgId);
    expect(after.appointments.map((a) => a.status)).toEqual(Array(5).fill("scheduled"));
    expect({ ...after, appointments: [], outbox: 0 }).toEqual({
      ...before,
      appointments: [],
      outbox: 0,
    });
  });

  it("without the agenda module, an owner is refused on every one, naming the module", async () => {
    const w = await newWorld();
    const membershipId = await seedLogin(w.orgId, "owner");
    await setMemberAdjustments(pool, membershipId, { remove_modules: ["agenda"] });
    const probes = await probesOf(w);
    const before = await written(w.orgId);
    for (const probe of probes) {
      for (const call of [probe.call, probe.garbage]) {
        if (call.url.includes("/organizations/not-a-uuid/")) continue;
        const res = await send(call, asLogin(w.orgId, "owner"));
        expect(res.statusCode, `${probe.name}: ${res.body}`).toBe(403);
        expect(errorOf(res), probe.name).toMatchObject({
          code: "FORBIDDEN",
          details: { module: "agenda" },
        });
      }
    }
    expect(await written(w.orgId)).toEqual(before);
  });

  it("a partner key and a partner's person are not taken: 401 on every one, before anything is read", async () => {
    const w = await newWorld();
    const partner = await partnerOwning(w.orgId);
    const token = await personToken(partner, w.orgId);
    const probes = await probesOf(w);
    const before = await written(w.orgId);
    const callers: Array<[string, Record<string, string>]> = [
      ["partner key", bearer(partner.key)],
      ["partner's person", bearer(token)],
      ["nobody", {}],
    ];
    for (const [who, headers] of callers) {
      for (const probe of probes) {
        for (const call of [probe.call, probe.garbage]) {
          const res = await send(call, headers);
          expect(res.statusCode, `${who} ${probe.name}: ${res.body}`).toBe(401);
          expect(errorOf(res).code, `${who} ${probe.name}`).toBe("UNAUTHENTICATED");
        }
      }
    }
    expect(await written(w.orgId)).toEqual(before);
  });

  it("a login of another organization is refused on every one, with nothing of the route", async () => {
    const w = await newWorld();
    const other = await newWorld();
    // An owner, but of the other organization.
    await seedLogin(other.orgId, "owner");
    const probes = await probesOf(w);
    const before = await written(w.orgId);
    for (const probe of probes) {
      for (const call of [probe.call, probe.garbage]) {
        if (call.url.includes("/organizations/not-a-uuid/")) continue;
        const res = await send(call, asLogin(w.orgId, "owner"));
        expect(res.statusCode, `${probe.name}: ${res.body}`).toBe(403);
        expect(errorOf(res).code, probe.name).toBe("FORBIDDEN");
        expect(errorOf(res).details, probe.name).toBeUndefined();
      }
    }
    expect(await written(w.orgId)).toEqual(before);
  });

  it("whoever may call gets 400 for a request that is all wrong, and writes nothing", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "owner");
    const probes = await probesOf(w);
    const before = await written(w.orgId);
    for (const probe of probes.filter((p) => p.name !== "GET /calendars")) {
      const res = await send(probe.garbage, asLogin(w.orgId, "owner"));
      expect(res.statusCode, `${probe.name}: ${res.body}`).toBe(400);
      expect(errorOf(res).code, probe.name).toBe("INVALID_INPUT");
    }
    expect(await written(w.orgId)).toEqual(before);
  });

  it("a write without Idempotency-Key is 400, after the role", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "owner");
    await seedLogin(w.orgId, "professional_viewer");
    const id = await seedAppointment(w, day(3), "10:00");
    const call = { method: "POST" as const, url: `${base(w.orgId)}/appointments/${id}/confirm` };
    const noKey = (role: string) =>
      app.inject({ method: "POST", url: call.url, headers: asLogin(w.orgId, role), payload: {} });

    const refused = await noKey("professional_viewer");
    expect(refused.statusCode).toBe(403);
    const missing = await noKey("owner");
    expect(missing.statusCode).toBe(400);
    expect(errorOf(missing).details).toEqual({ header: "Idempotency-Key" });
    expect(await statusOf(id)).toBe("scheduled");
  });
});

// ----- One organization never reaches another's -----

describe("an id of another organization answers as one that does not exist", () => {
  it("in the path and in the body, on every route that takes an id", async () => {
    const w = await newWorld();
    const other = await newWorld();
    await seedLogin(w.orgId, "owner");
    const headers = asLogin(w.orgId, "owner");
    const b = base(w.orgId);
    const theirCustomer = await seedCustomer(other.orgId);
    const theirPackage = await seedPackage(other.orgId, theirCustomer);
    const theirAppointment = await seedAppointment(other, day(3), "10:00");
    const mine = await seedAppointment(w, day(3), "10:00");
    const otherBefore = await written(other.orgId);
    const mineBefore = await written(w.orgId);

    const bookWith = (extra: Record<string, unknown>, calendarId = w.calendarId): Call => ({
      method: "POST",
      url: `${b}/calendars/${calendarId}/appointments`,
      payload: { service_id: w.serviceId, date: day(5), start_time: "10:00", ...extra },
    });
    /** For each id of theirs: the call with it, and the status both it and an unknown id must get. */
    const cases: Array<[name: string, theirs: string, status: number, call: (id: string) => Call]> =
      [
        [
          "availability of a calendar",
          other.calendarId,
          404,
          (id) => ({
            method: "GET",
            url: `${b}/calendars/${id}/availability?service_id=${w.serviceId}&date_from=${day(5)}&date_to=${day(5)}`,
          }),
        ],
        [
          "availability of a service",
          other.serviceId,
          404,
          (id) => ({
            method: "GET",
            url: `${b}/calendars/${w.calendarId}/availability?service_id=${id}&date_from=${day(5)}&date_to=${day(5)}`,
          }),
        ],
        ["booking in a calendar", other.calendarId, 404, (id) => bookWith({}, id)],
        ["booking a service", other.serviceId, 404, (id) => bookWith({ service_id: id })],
        ["booking for a customer", theirCustomer, 404, (id) => bookWith({ customer_id: id })],
        [
          "booking with a professional",
          other.professionalId,
          409,
          (id) => bookWith({ professional_id: id }),
        ],
        [
          "booking with a package",
          theirPackage,
          404,
          (id) => bookWith({ customer_package_id: id }),
        ],
        [
          "rescheduling an appointment",
          theirAppointment,
          404,
          (id) => ({
            method: "PATCH",
            url: `${b}/appointments/${id}`,
            payload: { date: day(6), start_time: "10:00" },
          }),
        ],
        [
          "rescheduling to a professional",
          other.professionalId,
          409,
          (id) => ({
            method: "PATCH",
            url: `${b}/appointments/${mine}`,
            payload: { date: day(6), start_time: "10:00", professional_id: id },
          }),
        ],
        ...(["cancel", "confirm", "complete", "no-show"] as const).map(
          (verb): [string, string, number, (id: string) => Call] => [
            `${verb} of an appointment`,
            theirAppointment,
            404,
            (id) => ({ method: "POST", url: `${b}/appointments/${id}/${verb}` }),
          ],
        ),
        [
          "an override of a professional",
          other.professionalId,
          404,
          (id) => ({
            method: "POST",
            url: `${b}/professionals/${id}/schedule-overrides`,
            payload: { date: day(30), type: "holiday" },
          }),
        ],
      ];

    for (const [name, theirs, status, call] of cases) {
      const unknown = newId();
      const forTheirs = await send(call(theirs), headers);
      const forUnknown = await send(call(unknown), headers);
      expect(forTheirs.statusCode, `${name}: ${forTheirs.body}`).toBe(status);
      // The same answer, word for word, but for the id itself.
      expect(shapeOf(forTheirs, theirs), name).toEqual(shapeOf(forUnknown, unknown));
    }

    expect(await written(other.orgId)).toEqual(otherBefore);
    expect(await written(w.orgId)).toEqual(mineBefore);
    expect(await statusOf(mine)).toBe("scheduled");
  });

  it("the list of calendars is the organization's own", async () => {
    const w = await newWorld();
    const other = await newWorld();
    await seedLogin(w.orgId, "operator");
    const res = await send(
      { method: "GET", url: `${base(w.orgId)}/calendars` },
      asLogin(w.orgId, "operator"),
    );
    expect(res.statusCode).toBe(200);
    const { data } = res.json() as { data: Array<Record<string, unknown>> };
    expect(data.map((c) => c["id"])).toEqual([w.calendarId]);
    expect(Object.keys(data[0]!).sort()).toEqual([
      "created_at",
      "id",
      "is_active",
      "name",
      "timezone",
    ]);
    expect(res.body).not.toContain(other.calendarId);
  });
});

// ----- The statuses, over HTTP -----

describe("a change of status over HTTP", () => {
  const post = (w: World, id: string, verb: string, payload?: unknown) =>
    send(
      { method: "POST", url: `${base(w.orgId)}/appointments/${id}/${verb}`, payload },
      asLogin(w.orgId, "operator"),
    );

  it("answers the status, a repeat the same, and a refusal the current status", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const id = await seedAppointment(w, day(3), "10:00");

    const confirmed = await post(w, id, "confirm");
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toEqual({ ok: true, status: "confirmed" });
    // The repeat: the same answer, with another key, and nothing written.
    const before = await written(w.orgId);
    const again = await post(w, id, "confirm");
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true, status: "confirmed" });
    expect(await written(w.orgId)).toEqual(before);

    const cancelled = await post(w, id, "cancel", { reason: CANCEL_REASON });
    expect(cancelled.json()).toEqual({ ok: true, status: "cancelled" });

    for (const [verb, action] of [
      ["confirm", "confirm"],
      ["complete", "complete"],
      ["no-show", "no_show"],
    ]) {
      const refused = await post(w, id, verb!);
      expect(refused.statusCode, verb).toBe(409);
      expect(errorOf(refused), verb).toMatchObject({
        code: "APPOINTMENT_INVALID_STATE",
        details: { appointment_id: id, action, status: "cancelled" },
      });
    }
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("completes and marks a no-show from scheduled or confirmed, and nothing after", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const done = await seedAppointment(w, day(3), "10:00", "confirmed");
    const missed = await seedAppointment(w, day(3), "11:00");

    expect((await post(w, done, "complete")).json()).toEqual({ ok: true, status: "completed" });
    expect((await post(w, missed, "no-show")).json()).toEqual({ ok: true, status: "no_show" });

    const cancelDone = await post(w, done, "cancel");
    expect(cancelDone.statusCode).toBe(409);
    expect(errorOf(cancelDone).details).toEqual({
      appointment_id: done,
      action: "cancel",
      status: "completed",
    });
    const completeMissed = await post(w, missed, "complete");
    expect(completeMissed.statusCode).toBe(409);
    expect(errorOf(completeMissed).details).toMatchObject({ status: "no_show" });
  });

  it("the body of a cancel takes a reason and no other field", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const id = await seedAppointment(w, day(3), "10:00");
    const res = await post(w, id, "cancel", { reason: "x", status: "confirmed" });
    expect(res.statusCode).toBe(400);
    expect(await statusOf(id)).toBe("scheduled");
  });
});

// ----- A reschedule, over HTTP -----

describe("a reschedule over HTTP", () => {
  const patch = (w: World, id: string, payload: unknown, headers: Record<string, string> = {}) =>
    send(
      { method: "PATCH", url: `${base(w.orgId)}/appointments/${id}`, payload },
      { ...asLogin(w.orgId, "operator"), ...headers },
    );

  it("needs the day and the time, both", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const id = await seedAppointment(w, day(3), "10:00");
    const before = await written(w.orgId);
    for (const payload of [
      { start_time: "15:00" },
      { date: day(4) },
      {},
      { date: "tomorrow", start_time: "15:00" },
      { date: "2026-02-30", start_time: "15:00" },
      { date: day(4), start_time: "24:30" },
    ]) {
      const res = await patch(w, id, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await written(w.orgId)).toEqual(before);
  });

  it("answers the new appointment; the old one is cancelled and cannot be moved again", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const id = await seedAppointment(w, day(3), "10:00");

    const moved = await patch(w, id, { date: day(4), start_time: "15:00" });
    expect(moved.statusCode, moved.body).toBe(200);
    const { appointment_id: fresh } = moved.json() as { appointment_id: string };
    expect(fresh).not.toBe(id);
    expect(await statusOf(fresh)).toBe("scheduled");
    expect(await statusOf(id)).toBe("cancelled");

    const again = await patch(w, id, { date: day(5), start_time: "15:00" });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again)).toMatchObject({
      code: "APPOINTMENT_INVALID_STATE",
      details: { appointment_id: id, action: "reschedule", status: "cancelled" },
    });
  });

  it("to a slot that is taken is the slot conflict, and the appointment stays", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const id = await seedAppointment(w, day(3), "10:00");
    await seedAppointment(w, day(4), "15:00");
    const before = await written(w.orgId);

    const res = await patch(w, id, { date: day(4), start_time: "15:00" });

    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "CONFLICT",
      message: "slot_conflict",
      details: { appointment_id: id, reason: "slot_conflict" },
    });
    expect(await written(w.orgId)).toEqual(before);
  });

  it("two at the same time: one 200 and one 409, and one new appointment", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    for (let round = 0; round < 4; round++) {
      const id = await seedAppointment(w, day(3 + round), "10:00");
      const before = await written(w.orgId);
      const answers = await Promise.all([
        patch(w, id, { date: day(3 + round), start_time: "14:00" }),
        patch(w, id, { date: day(3 + round), start_time: "16:00" }),
      ]);
      expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 409]);
      const refused = answers.find((a) => a.statusCode === 409)!;
      expect(errorOf(refused)).toMatchObject({
        code: "APPOINTMENT_INVALID_STATE",
        details: { appointment_id: id, action: "reschedule", status: "cancelled" },
      });
      const after = await written(w.orgId);
      expect(after.appointments.length).toBe(before.appointments.length + 1);
    }
  });
});

// ----- The same request twice -----

describe("the same POST or PATCH twice writes once", () => {
  it("a booking, a cancel and a reschedule, each sent again with its key", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const headers = asLogin(w.orgId, "operator");
    const b = base(w.orgId);
    const twice = async (call: Call) => {
      const key = idem();
      const first = await send(call, { ...headers, ...key });
      const afterFirst = await written(w.orgId);
      const second = await send(call, { ...headers, ...key });
      expect(second.statusCode, second.body).toBe(first.statusCode);
      expect(second.json()).toEqual(first.json());
      expect(second.headers["idempotent-replay"]).toBe("true");
      // The second one wrote nothing at all.
      expect(await written(w.orgId)).toEqual(afterFirst);
      return first;
    };

    const booked = await twice({
      method: "POST",
      url: `${b}/calendars/${w.calendarId}/appointments`,
      payload: { service_id: w.serviceId, date: day(3), start_time: "10:00" },
    });
    expect(booked.statusCode, booked.body).toBe(201);
    const { appointment_id: id } = booked.json() as { appointment_id: string };
    expect((await written(w.orgId)).appointments).toHaveLength(1);

    const moved = await twice({
      method: "PATCH",
      url: `${b}/appointments/${id}`,
      payload: { date: day(4), start_time: "15:00" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const { appointment_id: fresh } = moved.json() as { appointment_id: string };
    expect((await written(w.orgId)).appointments).toHaveLength(2);

    const cancelled = await twice({
      method: "POST",
      url: `${b}/appointments/${fresh}/cancel`,
      payload: { reason: CANCEL_REASON },
    });
    expect(cancelled.statusCode).toBe(200);

    // One event a write: the booking, the two of the reschedule, the cancel.
    expect((await auditOf(w.orgId)).map((e) => e.action)).toEqual([
      "appointment.created",
      "appointment.created",
      "appointment.rescheduled",
      "appointment.cancelled",
    ]);
  });

  it("the same booking at the same time, with one key: one appointment", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "operator");
    const key = idem();
    const call: Call = {
      method: "POST",
      url: `${base(w.orgId)}/calendars/${w.calendarId}/appointments`,
      payload: { service_id: w.serviceId, date: day(3), start_time: "10:00" },
    };
    const answers = await Promise.all(
      [1, 2, 3].map(() => send(call, { ...asLogin(w.orgId, "operator"), ...key })),
    );
    // Whoever lost the slot to its own twin is told so, or gets the same appointment: never a second one.
    const ids = new Set(
      answers
        .filter((a) => a.statusCode === 201)
        .map((a) => (a.json() as { appointment_id: string }).appointment_id),
    );
    expect(ids.size).toBe(1);
    for (const a of answers) expect([201, 409]).toContain(a.statusCode);
    expect((await written(w.orgId)).appointments).toHaveLength(1);
  });
});

// ----- Schedule overrides and calendars -----

describe("a schedule override", () => {
  it("a period with no start and end is refused and not stored; a whole day off needs none", async () => {
    const w = await newWorld();
    await seedLogin(w.orgId, "admin");
    const call = (payload: Record<string, unknown>): Call => ({
      method: "POST",
      url: `${base(w.orgId)}/professionals/${w.professionalId}/schedule-overrides`,
      payload: { date: day(10), ...payload },
    });
    const headers = asLogin(w.orgId, "admin");

    for (const payload of [
      { type: "block" },
      { type: "block", start_time: "14:00" },
      { type: "block", end_time: "18:00" },
      { type: "block", start_time: "18:00", end_time: "14:00" },
      { type: "extra" },
      { type: "extra", start_time: "21:00", end_time: "20:30" },
    ]) {
      const res = await send(call(payload), headers);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect((await written(w.orgId)).overrides).toBe(0);

    const block = await send(
      call({ type: "block", start_time: "14:00", end_time: "18:00" }),
      headers,
    );
    expect(block.statusCode, block.body).toBe(201);
    expect(Object.keys((block.json() as { schedule_override: object }).schedule_override)).toEqual([
      "id",
    ]);
    const holiday = await send(call({ type: "holiday", date: day(11) }), headers);
    expect(holiday.statusCode).toBe(201);
    expect((await written(w.orgId)).overrides).toBe(2);

    // The block that was stored takes its hours out of the free slots.
    const free = await send(
      {
        method: "GET",
        url: `${base(w.orgId)}/calendars/${w.calendarId}/availability?service_id=${w.serviceId}&date_from=${day(10)}&date_to=${day(11)}`,
      },
      headers,
    );
    const { days } = free.json() as { days: Array<{ slots: Array<{ start_time: string }> }> };
    const starts = days[0]!.slots.map((s) => s.start_time);
    expect(starts).toContain("13:00");
    expect(starts).toContain("18:00");
    for (const blocked of ["14:00", "15:00", "16:00", "17:00"]) {
      expect(starts).not.toContain(blocked);
    }
    expect(days[1]!.slots).toEqual([]);
  });
});

describe("a calendar's time zone", () => {
  it("is the organization's when the caller sends none, never a value of the server's", async () => {
    const w = await newWorld("America/Manaus");
    await seedLogin(w.orgId, "admin");
    const headers = asLogin(w.orgId, "admin");
    const create = (payload: Record<string, unknown>) =>
      send({ method: "POST", url: `${base(w.orgId)}/calendars`, payload }, headers);

    const plain = await create({ name: "Second" });
    expect(plain.statusCode, plain.body).toBe(201);
    const { calendar } = plain.json() as { calendar: Record<string, unknown> };
    expect(calendar).toMatchObject({ name: "Second", timezone: "America/Manaus", is_active: true });
    expect(Object.keys(calendar).sort()).toEqual(["id", "is_active", "name", "timezone"]);

    const chosen = await create({ name: "Third", timezone: "Europe/Lisbon" });
    expect((chosen.json() as { calendar: { timezone: string } }).calendar.timezone).toBe(
      "Europe/Lisbon",
    );

    for (const timezone of ["Manaus", "GMT-4", ""]) {
      const bad = await create({ name: "Fourth", timezone });
      expect(bad.statusCode, timezone).toBe(400);
    }
    const stored = await pool.query<{ timezone: string }>(
      `SELECT timezone FROM calendars WHERE organization_id = $1 ORDER BY created_at`,
      [w.orgId],
    );
    expect(stored.rows.map((r) => r.timezone)).toEqual([
      "America/Manaus",
      "America/Manaus",
      "Europe/Lisbon",
    ]);
  });
});

// ----- Who wrote, and what is never said -----

describe("the trail and the personal data", () => {
  it("records each write with its author, and no name, phone, e-mail or reason anywhere but the appointment", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const membershipId = await seedLogin(w.orgId, "operator");
    const headers = asLogin(w.orgId, "operator");
    const b = base(w.orgId);
    const customerId = await seedCustomer(w.orgId);
    const theirCustomer = await seedCustomer(stranger.orgId);
    logLines.length = 0;
    const answers: LightMyRequestResponse[] = [];
    const call = async (c: Call) => {
      const res = await send(c, headers);
      answers.push(res);
      return res;
    };
    const bookWith = (payload: Record<string, unknown>): Call => ({
      method: "POST",
      url: `${b}/calendars/${w.calendarId}/appointments`,
      payload: { service_id: w.serviceId, date: day(3), ...payload },
    });

    // A booking for a card, one for a name typed in, and the refusals around them.
    const first = await call(bookWith({ start_time: "10:00", customer_id: customerId }));
    expect(first.statusCode, first.body).toBe(201);
    const { appointment_id: id } = first.json() as { appointment_id: string };
    const typed = await call(
      bookWith({
        start_time: "11:00",
        customer_name: CUSTOMER_NAME,
        customer_phone: CUSTOMER_PHONE,
        customer_email: CUSTOMER_EMAIL,
      }),
    );
    expect(typed.statusCode, typed.body).toBe(201);
    const taken = await call(
      bookWith({
        start_time: "10:00",
        customer_name: CUSTOMER_NAME,
        customer_phone: CUSTOMER_PHONE,
      }),
    );
    expect(taken.statusCode).toBe(409);
    const foreign = await call(
      bookWith({ start_time: "12:00", customer_id: theirCustomer, customer_name: CUSTOMER_NAME }),
    );
    expect(foreign.statusCode).toBe(404);
    const malformed = await call(
      bookWith({
        start_time: "99:99",
        customer_name: CUSTOMER_NAME,
        customer_email: CUSTOMER_EMAIL,
      }),
    );
    expect(malformed.statusCode).toBe(400);

    // The life of the first one.
    expect(
      (await call({ method: "POST", url: `${b}/appointments/${id}/confirm` })).statusCode,
    ).toBe(200);
    const moved = await call({
      method: "PATCH",
      url: `${b}/appointments/${id}`,
      payload: { date: day(4), start_time: "15:00" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const { appointment_id: fresh } = moved.json() as { appointment_id: string };
    const cancelled = await call({
      method: "POST",
      url: `${b}/appointments/${fresh}/cancel`,
      payload: { reason: CANCEL_REASON },
    });
    expect(cancelled.statusCode).toBe(200);
    const refused = await call({
      method: "POST",
      url: `${b}/appointments/${fresh}/confirm`,
      payload: {},
    });
    expect(refused.statusCode).toBe(409);

    // The trail: one event a write, by the login's membership, ids and codes only.
    const events = await auditOf(w.orgId);
    expect(events.map((e) => [e.action, e.entity_id])).toEqual([
      ["appointment.created", id],
      ["appointment.created", (typed.json() as { appointment_id: string }).appointment_id],
      ["appointment.confirmed", id],
      ["appointment.created", fresh],
      ["appointment.rescheduled", id],
      ["appointment.cancelled", fresh],
    ]);
    for (const event of events) {
      expect(event).toMatchObject({
        entity_type: "appointment",
        actor_type: "user",
        actor_id: membershipId,
        reason_text: null,
      });
    }
    expect(events[0]!.after_json).toEqual({
      calendar_id: w.calendarId,
      service_id: w.serviceId,
      professional_id: w.professionalId,
      customer_id: customerId,
      source: "manual",
    });
    expect(events[5]).toMatchObject({
      before_json: { status: "scheduled" },
      after_json: { status: "cancelled" },
    });

    // What was typed is on the appointment, and nowhere else.
    const stored = await pool.query<{
      customer_name: string | null;
      cancellation_reason: string | null;
    }>(`SELECT customer_name, cancellation_reason FROM appointments WHERE organization_id = $1`, [
      w.orgId,
    ]);
    expect(stored.rows.some((r) => r.customer_name === CUSTOMER_NAME)).toBe(true);
    expect(stored.rows.some((r) => r.cancellation_reason === CANCEL_REASON)).toBe(true);

    const said = [
      JSON.stringify(events),
      ...answers.map((a) => a.body),
      ...answers.map((a) => JSON.stringify(a.headers)),
    ].join("\n");
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    // The log did see these requests: their paths are in it.
    expect(logged).toContain(`/appointments/${fresh}/cancel`);
    for (const personal of PERSONAL) {
      expect(said, personal).not.toContain(personal);
      expect(logged, personal).not.toContain(personal);
    }
  });
});
