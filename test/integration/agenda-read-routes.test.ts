/**
 * Integration test — the agenda's reads of an organization, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/agenda/appointments       GET
 *   /api/v1/organizations/{organization_id}/agenda/summary            GET
 *   /api/v1/organizations/{organization_id}/agenda/appointments/{id}  GET
 *
 * What it holds:
 *
 *  - who may read, for the three routes: by role and by module, for a Bevox
 *    login, a partner's person and a partner key, each refused before a
 *    period is checked or an appointment is read;
 *  - a caller with the role `professional_viewer` reads only the appointments
 *    of the professional its own membership is linked to, whatever it asks,
 *    and never a customer's phone nor the reason of a cancellation: with a
 *    linked, an unlinked and an inactive professional, with the link and the
 *    role changed between two requests, and with one person that has
 *    different roles in two organizations;
 *  - one organization never reads another's: its appointment's id answers
 *    exactly as one that does not exist, its professional's id matches
 *    nothing, and a row that points across organizations is shown to nobody;
 *  - every day and time is the business's: the turn of the day with the
 *    process in UTC and the business in São Paulo, a business east of UTC,
 *    the far ends of the map, days with a clock change (in the small hours
 *    and at midnight), and the same answers whatever the time zone of the
 *    process or of the database session;
 *  - the period: both ends or neither (the week of the business's today),
 *    its bounds, and the same appointments in the list and in the count;
 *  - a read writes nothing: no calendar is made, no audit event;
 *  - no log line, error or address carries a name, a phone, an e-mail or a
 *    reason;
 *  - the plan of the period's statement on a few thousand rows;
 *  - the calendar of the business, for the first write: made once, also when
 *    asked several times at once.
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
 * logs at trace level into an in-memory stream, so a case can read every
 * line. Where a case needs the clock, only `Date` is replaced.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/agenda-read-routes.test.ts
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as BusinessCalendar from "@/modules/agenda/calendar.js";
import type * as AgendaRepository from "@/modules/agenda/repository.js";
import type * as RouteTable from "@/modules/agenda/route-table.js";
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

// Synthetic content: what must never reach a log line, an error or an audit event.
// The phones have an area code that does not exist.
const SERVICE_NAME = "Synthetic Haircut Deluxe";
const PROFESSIONAL_NAME = "Test Professional Quartz";
const OTHER_PROFESSIONAL_NAME = "Test Professional Basalt";
const PROFESSIONAL_EMAIL = "professional.quartz@example.com";
const PROFESSIONAL_PHONE = "+5500000000001";
const CUSTOMER_NAME = "Synthetic Customer Amber";
const CUSTOMER_PHONE = "+5500000000002";
const CUSTOMER_EMAIL = "customer.amber@example.com";
const CUSTOMER_NOTES = "Synthetic internal note about amber";
const TYPED_NAME = "Synthetic Walk-in Cobalt";
const TYPED_PHONE = "+5500000000003";
const TYPED_EMAIL = "walkin.cobalt@example.com";
// What an appointment kept of a customer that now has a card: the card wins.
const STALE_NAME = "Synthetic Stale Name Dune";
const STALE_PHONE = "+5500000000004";
const CANCEL_REASON = "Synthetic reason the customer gave";
const FOREIGN_CUSTOMER_NAME = "Synthetic Foreign Customer Ember";
const FOREIGN_CUSTOMER_PHONE = "+5500000000005";
const FOREIGN_SERVICE_NAME = "Synthetic Foreign Service Fjord";
const FOREIGN_PROFESSIONAL_NAME = "Test Foreign Professional Garnet";
const NEVER_LOGGED = [
  SERVICE_NAME,
  PROFESSIONAL_NAME,
  OTHER_PROFESSIONAL_NAME,
  PROFESSIONAL_EMAIL,
  PROFESSIONAL_PHONE,
  CUSTOMER_NAME,
  CUSTOMER_PHONE,
  CUSTOMER_EMAIL,
  CUSTOMER_NOTES,
  TYPED_NAME,
  TYPED_PHONE,
  TYPED_EMAIL,
  STALE_NAME,
  STALE_PHONE,
  CANCEL_REASON,
  FOREIGN_CUSTOMER_NAME,
  FOREIGN_CUSTOMER_PHONE,
  FOREIGN_SERVICE_NAME,
  FOREIGN_PROFESSIONAL_NAME,
];
/** What no answer of the agenda carries, for any caller. */
const NEVER_ANSWERED = [
  PROFESSIONAL_EMAIL,
  PROFESSIONAL_PHONE,
  CUSTOMER_EMAIL,
  CUSTOMER_NOTES,
  TYPED_EMAIL,
  STALE_NAME,
  STALE_PHONE,
];
/** What an answer to a caller with the role `professional_viewer` never carries. */
const NEVER_FOR_A_VIEWER = [
  ...NEVER_ANSWERED,
  CUSTOMER_PHONE,
  TYPED_PHONE,
  CANCEL_REASON,
  OTHER_PROFESSIONAL_NAME,
];

const SAO_PAULO = "America/Sao_Paulo";
// The week the cases look at: Monday 2027-01-11 to Sunday 2027-01-17.
const WEEK = { from: "2027-01-11", to: "2027-01-17" };
const WEEK_QUERY = `?from=${WEEK.from}&to=${WEEK.to}`;
const MONTH_QUERY = "?from=2026-12-28&to=2027-02-07";

interface AppointmentBody {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
  start_at: string;
  end_at: string;
  status: string;
  source: string;
  service: {
    id: string;
    name: string;
    duration_minutes: number;
    price_cents: number | null;
    currency: string;
  };
  professional: { id: string; name: string };
  customer: { id: string | null; name: string | null; phone: string | null };
  cancellation_reason: string | null;
  replaces: string | null;
}
interface ListBody {
  timezone: string;
  today: string;
  from: string;
  to: string;
  linked: boolean;
  items: AppointmentBody[];
}
interface SummaryBody {
  timezone: string;
  today: string;
  linked: boolean;
  days: Array<{ date: string; total: number }>;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

type Route = (typeof RouteTable.AGENDA_ROUTES)[number];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let routes: Route[];
let repository: typeof AgendaRepository;
let businessCalendar: typeof BusinessCalendar;
let database: () => AgendaRepository.AgendaDbOrTx & {
  transaction<T>(run: (tx: AgendaRepository.AgendaDbOrTx) => Promise<T>): Promise<T>;
};
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const logLines: string[] = [];
const realZone = process.env.TZ;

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
  database = getDb as unknown as typeof database;
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  repository = await import("@/modules/agenda/repository.js");
  businessCalendar = await import("@/modules/agenda/calendar.js");
  const table = await import("@/modules/agenda/route-table.js");
  // The three reads; the routes that write have their own file.
  routes = table.AGENDA_ROUTES.filter((route) => labelOf(route) in MINIMUM);
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  vi.useRealTimers();
  if (realZone === undefined) delete process.env.TZ;
  else process.env.TZ = realZone;
  await pool.query(`DELETE FROM appointments`);
  await pool.query(`DELETE FROM customers`);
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

/** Sets the clock of the process: only `Date` is replaced, timers and I/O run as usual. */
function clockAt(instant: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
}

async function seedOrganization(
  name = "Example Organization",
  timezone = SAO_PAULO,
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic',$3,'BRL','pt-BR','active')`,
    [id, name, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A calendar; `age` puts its creation that many days in the past. */
async function seedCalendar(
  organizationId: string,
  over: { timezone?: string; active?: boolean; age?: number } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone, is_active, created_at)
     VALUES ($1,$2,'Example calendar',$3,$4, now() - ($5 || ' days')::interval)`,
    [id, organizationId, over.timezone ?? SAO_PAULO, over.active ?? true, String(over.age ?? 0)],
  );
  return id;
}

async function seedService(
  organizationId: string,
  over: { name?: string; price?: string | null } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, price_amount, currency)
     VALUES ($1,$2,$3,45,$4::numeric,'BRL')`,
    [
      id,
      organizationId,
      over.name ?? SERVICE_NAME,
      over.price === undefined ? "90.00" : over.price,
    ],
  );
  return id;
}

/** A professional, with a contact no answer of the agenda may carry. */
async function seedProfessional(
  organizationId: string,
  over: { name?: string; membershipId?: string | null; active?: boolean } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals
       (id, organization_id, name, email, phone, role_type, membership_id, is_active)
     VALUES ($1,$2,$3,$4,$5,'provider',$6,$7)`,
    [
      id,
      organizationId,
      over.name ?? PROFESSIONAL_NAME,
      PROFESSIONAL_EMAIL,
      PROFESSIONAL_PHONE,
      over.membershipId ?? null,
      over.active ?? true,
    ],
  );
  return id;
}

async function linkProfessional(professionalId: string, membershipId: string | null) {
  await pool.query(`UPDATE professionals SET membership_id = $1 WHERE id = $2`, [
    membershipId,
    professionalId,
  ]);
}

/** A customer's card, with an e-mail and notes no answer of the agenda may carry. */
async function seedCustomer(
  organizationId: string,
  over: { name?: string; phone?: string | null; deleted?: boolean } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO customers
       (id, organization_id, full_name, primary_phone, primary_email, notes_internal, deleted_at)
     VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7 THEN now() ELSE NULL END)`,
    [
      id,
      organizationId,
      over.name ?? CUSTOMER_NAME,
      over.phone === undefined ? CUSTOMER_PHONE : over.phone,
      CUSTOMER_EMAIL,
      CUSTOMER_NOTES,
      over.deleted ?? false,
    ],
  );
  return id;
}

interface AppointmentSeed {
  organizationId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
  /** The instant it starts, as ISO text with its offset. */
  startAt: string;
  minutes?: number;
  status?: "scheduled" | "confirmed" | "cancelled" | "completed" | "no_show";
  source?: "ai" | "manual" | "external_sync" | "waitlist";
  customerId?: string | null;
  typedName?: string | null;
  typedPhone?: string | null;
  reason?: string | null;
}

/** An appointment written straight to the table, as a booking leaves it. */
async function seedAppointment(seed: AppointmentSeed): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_id,
        customer_name, customer_phone, customer_email, start_at, end_at, status, source,
        cancellation_reason, cancelled_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,
             $10::timestamptz + ($11 || ' minutes')::interval, $12, $13, $14,
             CASE WHEN $12 = 'cancelled' THEN now() ELSE NULL END)`,
    [
      id,
      seed.organizationId,
      seed.calendarId,
      seed.serviceId,
      seed.professionalId,
      seed.customerId ?? null,
      seed.typedName === undefined ? TYPED_NAME : seed.typedName,
      seed.typedPhone === undefined ? TYPED_PHONE : seed.typedPhone,
      TYPED_EMAIL,
      seed.startAt,
      String(seed.minutes ?? 45),
      seed.status ?? "scheduled",
      seed.source ?? "manual",
      seed.reason ?? null,
    ],
  );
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

/** A day and a time on São Paulo's clock (three hours behind UTC, all year), as an instant. */
const sp = (day: string, time: string) => `${day}T${time}:00-03:00`;

interface World {
  org: string;
  calendar: string;
  service: string;
  /** Two professionals; the cases link a membership to the first. */
  one: string;
  two: string;
  customer: string;
  /** The appointments, by a short name. */
  a: Record<
    | "monTwoCompleted"
    | "tueOneCard"
    | "tueOneTyped"
    | "wedTwoCard"
    | "wedTwoCancelled"
    | "thuOneCancelled"
    | "sunOneNoShow"
    | "nextWeekOne"
    | "lastWeekTwo",
    string
  >;
}

/**
 * A business in São Paulo with two professionals and a week of appointments:
 * five that the week's list shows (three of the first professional, two of
 * the second), two cancelled ones, one the week before and one the week
 * after.
 */
async function seedWorld(name = "Example Organization"): Promise<World> {
  const org = await seedOrganization(name);
  const calendar = await seedCalendar(org);
  const service = await seedService(org);
  const one = await seedProfessional(org);
  const two = await seedProfessional(org, { name: OTHER_PROFESSIONAL_NAME });
  const customer = await seedCustomer(org);
  const base = { organizationId: org, calendarId: calendar, serviceId: service };
  const card = { customerId: customer, typedName: STALE_NAME, typedPhone: STALE_PHONE };
  const a = {
    lastWeekTwo: await seedAppointment({
      ...base,
      professionalId: two,
      startAt: sp("2027-01-10", "22:00"),
    }),
    monTwoCompleted: await seedAppointment({
      ...base,
      professionalId: two,
      startAt: sp("2027-01-11", "08:00"),
      status: "completed",
      source: "ai",
    }),
    tueOneCard: await seedAppointment({
      ...base,
      ...card,
      professionalId: one,
      startAt: sp("2027-01-12", "09:00"),
    }),
    tueOneTyped: await seedAppointment({
      ...base,
      professionalId: one,
      startAt: sp("2027-01-12", "21:30"),
      status: "confirmed",
    }),
    wedTwoCard: await seedAppointment({
      ...base,
      ...card,
      professionalId: two,
      startAt: sp("2027-01-13", "10:00"),
    }),
    wedTwoCancelled: await seedAppointment({
      ...base,
      professionalId: two,
      startAt: sp("2027-01-13", "11:00"),
      status: "cancelled",
      reason: CANCEL_REASON,
    }),
    thuOneCancelled: await seedAppointment({
      ...base,
      ...card,
      professionalId: one,
      startAt: sp("2027-01-14", "15:00"),
      status: "cancelled",
      reason: CANCEL_REASON,
    }),
    sunOneNoShow: await seedAppointment({
      ...base,
      professionalId: one,
      startAt: sp("2027-01-17", "23:30"),
      status: "no_show",
    }),
    nextWeekOne: await seedAppointment({
      ...base,
      professionalId: one,
      startAt: sp("2027-01-18", "09:00"),
    }),
  };
  return { org, calendar, service, one, two, customer, a };
}

/** The week's list of the world, in order, for a caller that reads everything. */
const weekOf = (w: World) => [
  w.a.monTwoCompleted,
  w.a.tueOneCard,
  w.a.tueOneTyped,
  w.a.wedTwoCard,
  w.a.sunOneNoShow,
];
/** The same, for a caller that reads only the first professional's. */
const weekOfOne = (w: World) => [w.a.tueOneCard, w.a.tueOneTyped, w.a.sunOneNoShow];
const WEEK_DAYS = [
  { date: "2027-01-11", total: 1 },
  { date: "2027-01-12", total: 2 },
  { date: "2027-01-13", total: 1 },
  { date: "2027-01-17", total: 1 },
];
const WEEK_DAYS_OF_ONE = [
  { date: "2027-01-12", total: 2 },
  { date: "2027-01-17", total: 1 },
];

/** Everything a read could have changed: the tables of the agenda and the audit trail. */
async function written(): Promise<string> {
  const tables = ["appointments", "calendars", "customers", "professionals", "services"];
  const out: unknown[] = [];
  for (const table of tables) {
    const res = await pool.query(`SELECT t::text AS row FROM ${table} t ORDER BY id`);
    out.push(res.rows);
  }
  out.push((await pool.query(`SELECT count(*)::int AS n FROM audit_events`)).rows);
  return JSON.stringify(out);
}

const agendaUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/agenda${path}`;

const asLogin = (organizationId: string, clerkUserId: string) => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const asRole = (organizationId: string, role: Role) => asLogin(organizationId, LOGIN_BY_ROLE[role]);
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

function get(url: string, headers: Record<string, string>): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers });
}

function call(
  method: "GET" | "POST",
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

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

const listOf = async (
  organizationId: string,
  headers: Record<string, string>,
  query = WEEK_QUERY,
) => bodyOf<ListBody>(await get(agendaUrl(organizationId, `/appointments${query}`), headers));
const summaryOf = async (
  organizationId: string,
  headers: Record<string, string>,
  query = MONTH_QUERY,
) => bodyOf<SummaryBody>(await get(agendaUrl(organizationId, `/summary${query}`), headers));
const oneOf = (organizationId: string, headers: Record<string, string>, id: string) =>
  get(agendaUrl(organizationId, `/appointments/${id}`), headers);
const idsOf = (list: ListBody) => list.items.map((item) => item.id);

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
  membershipId: string;
}

/**
 * A person of the partner in the organization, with an access token obtained
 * the real way: the partner asks for a grant with its key, and the embed
 * server redeems the code with the service secret (direct delivery, no
 * origin). Asking again for the same `externalId` with another role is the
 * same person, presented with that role.
 */
async function personOf(
  p: PartnerSetup,
  organizationId: string,
  role: Role,
  modules: string[],
  externalId = `person-${role}-${modules.join("-")}`,
): Promise<PersonSetup> {
  const grant = await call("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: externalId, name: "Test Person", role },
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
  const row = await pool.query<{ membership_id: string }>(
    `SELECT membership_id FROM partner_people WHERE id = $1`,
    [body.person.id],
  );
  return {
    token: body.access_token,
    personId: body.person.id,
    code,
    membershipId: row.rows[0]!.membership_id,
  };
}

const labelOf = (route: Pick<Route, "method" | "path">) => `${route.method} /agenda${route.path}`;

/**
 * The minimum role of each read, written here and not read from the table: a
 * table that asked less, or more, of a route would otherwise be believed.
 */
const MINIMUM: Record<string, Role> = {
  "GET /agenda/appointments": "professional_viewer",
  "GET /agenda/summary": "professional_viewer",
  "GET /agenda/appointments/:id": "professional_viewer",
};

/** A concrete URL the route takes, for an appointment of the organization. */
function sample(route: Route, organizationId: string, appointmentId: string): string {
  if (route.path === "/appointments")
    return agendaUrl(organizationId, `/appointments${WEEK_QUERY}`);
  if (route.path === "/summary") return agendaUrl(organizationId, `/summary${MONTH_QUERY}`);
  return agendaUrl(organizationId, route.path.replace(":id", appointmentId));
}

/**
 * The same route asked in a way no handler would take: a period that is none,
 * a path id that is no UUID. A caller the guards refuse must get its 403 all
 * the same: nothing of the request was looked at.
 */
function garbage(route: Route, organizationId: string): string {
  if (route.path === "/appointments") {
    return agendaUrl(organizationId, "/appointments?from=nonsense&professional_id=nobody");
  }
  if (route.path === "/summary") return agendaUrl(organizationId, "/summary");
  return agendaUrl(organizationId, route.path.replace(":id", "not-a-uuid"));
}

/** An answer with its ids taken out, so two refusals can be compared. */
const shapeOf = (res: LightMyRequestResponse, id: string) =>
  JSON.stringify({ status: res.statusCode, error: errorOf(res) }).replaceAll(id, "<id>");

// ----- The table -----

describe("the table these cases walk", () => {
  it("has the three reads, and every one has its minimum written in this file", () => {
    expect(routes.map(labelOf)).toEqual([
      "GET /agenda/appointments",
      "GET /agenda/summary",
      "GET /agenda/appointments/:id",
    ]);
    for (const route of routes) {
      expect(route.minimum, labelOf(route)).toBe(MINIMUM[labelOf(route)]);
      expect(route.write, labelOf(route)).toBe(false);
    }
  });
});

// ----- A Bevox login -----

describe("a Bevox login, by its role", () => {
  for (const role of ROLES) {
    it(`a ${role} reaches the three reads`, async () => {
      const w = await seedWorld();
      const membershipId = await seedLogin(w.org, role);
      await linkProfessional(w.one, membershipId);
      for (const route of routes) {
        const res = await get(sample(route, w.org, w.a.tueOneCard), asRole(w.org, role));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(200);
      }
    });
  }

  it("the reception, the admin and the owner read the whole agenda; the professional only its own", async () => {
    const w = await seedWorld();
    for (const role of ROLES) await seedLogin(w.org, role);
    await linkProfessional(w.one, (await membershipOf(w.org, PROFESSIONAL_LOGIN))!);
    for (const role of ["operator", "admin", "owner"] as const) {
      const list = await listOf(w.org, asRole(w.org, role));
      expect(idsOf(list), role).toEqual(weekOf(w));
      expect(list.linked, role).toBe(true);
      expect((await summaryOf(w.org, asRole(w.org, role))).days.length, role).toBe(6);
    }
    const own = await listOf(w.org, asRole(w.org, "professional_viewer"));
    expect(idsOf(own)).toEqual(weekOfOne(w));
  });

  it("401 without credentials, on every route", async () => {
    const w = await seedWorld();
    for (const route of routes) {
      for (const url of [sample(route, w.org, w.a.tueOneCard), garbage(route, w.org)]) {
        const res = await get(url, {});
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(401);
      }
    }
  });

  it("a login with no membership in the organization gets 403 on every route, whatever is asked", async () => {
    const w = await seedWorld();
    const elsewhere = await seedOrganization("Example Organization B");
    // An owner, but of another organization.
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const before = await written();
    for (const route of routes) {
      for (const url of [
        sample(route, w.org, w.a.tueOneCard),
        sample(route, w.org, newId()),
        garbage(route, w.org),
      ]) {
        const res = await get(url, asLogin(w.org, OUTSIDER_LOGIN));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
        // The one refusal of a login without access: it names no role and no module.
        expect(errorOf(res).details, labelOf(route)).toBeUndefined();
      }
    }
    expect(await written()).toBe(before);
  });

  it("a membership that is disabled, or only invited, gets the same 403", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "owner");
    for (const status of ["disabled", "invited"]) {
      await pool.query(`UPDATE memberships SET status = $1::user_status WHERE id = $2`, [
        status,
        membershipId,
      ]);
      for (const route of routes) {
        const res = await get(sample(route, w.org, w.a.tueOneCard), asRole(w.org, "owner"));
        expect(res.statusCode, `${status} ${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toBeUndefined();
      }
    }
  });
});

async function membershipOf(organizationId: string, clerkUserId: string): Promise<string | null> {
  const res = await pool.query<{ id: string }>(
    `SELECT m.id FROM memberships m JOIN people p ON p.id = m.person_id
      WHERE m.organization_id = $1 AND p.clerk_user_id = $2`,
    [organizationId, clerkUserId],
  );
  return res.rows[0]?.id ?? null;
}

describe("a Bevox login, by its modules", () => {
  for (const role of ["owner", "professional_viewer"] as const) {
    it(`a ${role} without the agenda module gets 403 on every route, before anything is looked at`, async () => {
      const w = await seedWorld();
      const membershipId = await seedLogin(w.org, role);
      await linkProfessional(w.one, membershipId);
      await setMemberAdjustments(pool, membershipId, { remove_modules: ["agenda"] });
      const before = await written();
      for (const route of routes) {
        for (const url of [sample(route, w.org, w.a.tueOneCard), garbage(route, w.org)]) {
          const res = await get(url, asRole(w.org, role));
          expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
          expect(errorOf(res), labelOf(route)).toMatchObject({ code: "FORBIDDEN" });
          expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
        }
      }
      expect(await written()).toBe(before);
    });
  }

  it("an access profile the organization made gives the routes only once it holds the module", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "operator");
    const profileId = newId();
    await pool.query(
      `INSERT INTO access_profiles (id, organization_id, key, name, role, modules)
       VALUES ($1,$2,NULL,'Front desk','operator',$3::jsonb)`,
      [profileId, w.org, JSON.stringify([{ module: "faq", hidden: [] }])],
    );
    await pool.query(`UPDATE memberships SET profile_id = $1 WHERE id = $2`, [
      profileId,
      membershipId,
    ]);
    for (const route of routes) {
      const res = await get(sample(route, w.org, w.a.tueOneCard), asRole(w.org, "operator"));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
    }

    // The module is marked in the profile: the next request passes.
    await pool.query(`UPDATE access_profiles SET modules = $1::jsonb WHERE id = $2`, [
      JSON.stringify([
        { module: "faq", hidden: [] },
        { module: "agenda", hidden: [] },
      ]),
      profileId,
    ]);
    expect(idsOf(await listOf(w.org, asRole(w.org, "operator")))).toEqual(weekOf(w));
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without agenda among its modules gets 403 on every route", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "owner", ["services", "faq"]);
    const before = await written();
    for (const route of routes) {
      for (const url of [sample(route, w.org, w.a.tueOneCard), garbage(route, w.org)]) {
        const res = await get(url, bearer(person.token));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
      }
    }
    expect(await written()).toBe(before);
  });

  it("an operator with agenda reads the whole agenda, with the customers' contact", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "operator", ["agenda"]);
    const list = await listOf(w.org, bearer(person.token));
    expect(idsOf(list)).toEqual(weekOf(w));
    expect(list.linked).toBe(true);
    expect(list.items.find((item) => item.id === w.a.tueOneCard)!.customer).toEqual({
      id: w.customer,
      name: CUSTOMER_NAME,
      phone: CUSTOMER_PHONE,
    });
    expect((await summaryOf(w.org, bearer(person.token))).days).toHaveLength(6);
    const cancelled = bodyOf<AppointmentBody>(
      await oneOf(w.org, bearer(person.token), w.a.wedTwoCancelled),
    );
    expect(cancelled.cancellation_reason).toBe(CANCEL_REASON);
  });

  it("a professional_viewer reads only the appointments of the professional its membership is linked to", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "professional_viewer", ["agenda"]);
    const token = bearer(person.token);

    // Not linked yet: nothing, and never another's.
    const unlinked = await listOf(w.org, token);
    expect(unlinked).toMatchObject({ linked: false, items: [], ...WEEK });
    expect((await summaryOf(w.org, token)).days).toEqual([]);
    expect((await oneOf(w.org, token, w.a.tueOneCard)).statusCode).toBe(404);

    await linkProfessional(w.one, person.membershipId);
    const list = await listOf(w.org, token, `${WEEK_QUERY}&professional_id=${w.two}`);
    expect(list.linked).toBe(true);
    expect(idsOf(list)).toEqual(weekOfOne(w));
    for (const item of list.items) {
      expect(item.professional).toEqual({ id: w.one, name: PROFESSIONAL_NAME });
      expect(item.customer.phone).toBeNull();
      expect(item.cancellation_reason).toBeNull();
    }
    expect((await summaryOf(w.org, token)).days).toEqual([
      ...WEEK_DAYS_OF_ONE,
      { date: "2027-01-18", total: 1 },
    ]);
    const own = await oneOf(w.org, token, w.a.thuOneCancelled);
    expect(bodyOf<AppointmentBody>(own)).toMatchObject({
      status: "cancelled",
      cancellation_reason: null,
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: null },
    });
    const another = await oneOf(w.org, token, w.a.wedTwoCard);
    const unknownId = newId();
    const unknown = await oneOf(w.org, token, unknownId);
    expect(another.statusCode).toBe(404);
    expect(shapeOf(another, w.a.wedTwoCard)).toBe(shapeOf(unknown, unknownId));
    for (const res of [own, another]) {
      for (const value of NEVER_FOR_A_VIEWER) expect(res.body, value).not.toContain(value);
    }
    expect(JSON.stringify(list)).not.toContain(CUSTOMER_PHONE);
    expect(JSON.stringify(list)).not.toContain(TYPED_PHONE);
  });

  it("a partner cannot ask for more than is stored, and what it asks for less counts", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);

    // Stored as a professional; the partner now presents the same person as an owner.
    const viewer = await personOf(p, w.org, "professional_viewer", ["agenda"], "person-a");
    await linkProfessional(w.one, viewer.membershipId);
    const raised = await personOf(p, w.org, "owner", ["agenda"], "person-a");
    expect(raised.membershipId).toBe(viewer.membershipId);
    const stillOwn = await listOf(w.org, bearer(raised.token));
    expect(idsOf(stillOwn)).toEqual(weekOfOne(w));
    expect(stillOwn.items.every((item) => item.customer.phone === null)).toBe(true);

    // Stored as an operator; the partner presents the person as a professional.
    const operator = await personOf(p, w.org, "operator", ["agenda"], "person-b");
    expect(idsOf(await listOf(w.org, bearer(operator.token)))).toEqual(weekOf(w));
    const lowered = await personOf(p, w.org, "professional_viewer", ["agenda"], "person-b");
    expect(lowered.membershipId).toBe(operator.membershipId);
    // Its membership is linked to no professional: nothing, not the whole agenda.
    expect(await listOf(w.org, bearer(lowered.token))).toMatchObject({ linked: false, items: [] });
    await linkProfessional(w.two, lowered.membershipId);
    const ownTwo = await listOf(w.org, bearer(lowered.token));
    expect(idsOf(ownTwo)).toEqual([w.a.monTwoCompleted, w.a.wedTwoCard]);
    expect(ownTwo.items.every((item) => item.customer.phone === null)).toBe(true);
  });

  it("is refused on the next request once its stored access loses the module, whatever its token says", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "admin", ["agenda"]);
    expect((await oneOf(w.org, bearer(person.token), w.a.tueOneCard)).statusCode).toBe(200);
    await setMemberAdjustments(pool, person.membershipId, { remove_modules: ["agenda"] });
    for (const route of routes) {
      const res = await get(sample(route, w.org, w.a.tueOneCard), bearer(person.token));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
    }
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("reads the whole agenda of an organization of its own, with the customers' contact", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const key = bearer(p.key);
    const list = await listOf(w.org, key);
    expect(idsOf(list)).toEqual(weekOf(w));
    expect(list.linked).toBe(true);
    expect(list.items.find((item) => item.id === w.a.tueOneTyped)!.customer).toEqual({
      id: null,
      name: TYPED_NAME,
      phone: TYPED_PHONE,
    });
    expect((await summaryOf(w.org, key, WEEK_QUERY)).days).toEqual(WEEK_DAYS);
    const cancelled = bodyOf<AppointmentBody>(await oneOf(w.org, key, w.a.thuOneCancelled));
    expect(cancelled).toMatchObject({ status: "cancelled", cancellation_reason: CANCEL_REASON });
    // The filter counts for it as for the reception.
    const filtered = await listOf(w.org, key, `${WEEK_QUERY}&professional_id=${w.two}`);
    expect(idsOf(filtered)).toEqual([w.a.monTwoCompleted, w.a.wedTwoCard]);
  });

  it("another partner's key gets 404 on every route", async () => {
    const w = await seedWorld();
    await partnerOwning(w.org);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    for (const route of routes) {
      for (const url of [sample(route, w.org, w.a.tueOneCard), garbage(route, w.org)]) {
        const res = await get(url, bearer(other.key));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
    }
  });
});

// ----- A caller with the role professional_viewer -----

describe("a professional reads only its own agenda", () => {
  const viewer = (w: World) => asRole(w.org, "professional_viewer");

  it("linked: its professional's appointments, whatever the filter says", async () => {
    const w = await seedWorld();
    await linkProfessional(w.one, await seedLogin(w.org, "professional_viewer"));
    for (const filter of [
      "",
      `&professional_id=${w.two}`,
      `&professional_id=${w.one}`,
      `&professional_id=${newId()}`,
    ]) {
      const list = await listOf(w.org, viewer(w), `${WEEK_QUERY}${filter}`);
      expect(list.linked, filter).toBe(true);
      expect(idsOf(list), filter).toEqual(weekOfOne(w));
      for (const item of list.items) {
        expect(item.professional, filter).toEqual({ id: w.one, name: PROFESSIONAL_NAME });
      }
      const summary = await summaryOf(w.org, viewer(w), `${WEEK_QUERY}${filter}`);
      expect(summary.linked, filter).toBe(true);
      expect(summary.days, filter).toEqual(WEEK_DAYS_OF_ONE);
    }
  });

  it("the customer's name, and never the phone nor the reason of a cancellation", async () => {
    const w = await seedWorld();
    await linkProfessional(w.one, await seedLogin(w.org, "professional_viewer"));
    await seedLogin(w.org, "operator");

    const raw = await get(agendaUrl(w.org, `/appointments${WEEK_QUERY}`), viewer(w));
    const list = bodyOf<ListBody>(raw);
    expect(list.items.map((item) => item.customer)).toEqual([
      { id: w.customer, name: CUSTOMER_NAME, phone: null },
      { id: null, name: TYPED_NAME, phone: null },
      { id: null, name: TYPED_NAME, phone: null },
    ]);
    expect(list.items.every((item) => item.cancellation_reason === null)).toBe(true);
    for (const value of NEVER_FOR_A_VIEWER) expect(raw.body, value).not.toContain(value);

    // Its own cancelled appointment, read by id: the reason stays with the team.
    const own = await oneOf(w.org, viewer(w), w.a.thuOneCancelled);
    expect(bodyOf<AppointmentBody>(own)).toMatchObject({
      id: w.a.thuOneCancelled,
      status: "cancelled",
      cancellation_reason: null,
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: null },
    });
    for (const value of NEVER_FOR_A_VIEWER) expect(own.body, value).not.toContain(value);

    // The reception reads the same two appointments with the contact and the reason.
    const reception = asRole(w.org, "operator");
    expect(
      bodyOf<AppointmentBody>(await oneOf(w.org, reception, w.a.thuOneCancelled)),
    ).toMatchObject({
      cancellation_reason: CANCEL_REASON,
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: CUSTOMER_PHONE },
    });
    const whole = await listOf(w.org, reception);
    expect(whole.items.find((item) => item.id === w.a.tueOneTyped)!.customer.phone).toBe(
      TYPED_PHONE,
    );
  });

  it("another professional's appointment answers exactly as one that does not exist", async () => {
    const w = await seedWorld();
    await linkProfessional(w.one, await seedLogin(w.org, "professional_viewer"));
    const unknownId = newId();
    const unknown = await oneOf(w.org, viewer(w), unknownId);
    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown)).toEqual({
      code: "NOT_FOUND",
      message: `Appointment "${unknownId}" not found`,
      details: { resource: "Appointment", id: unknownId },
    });
    for (const id of [w.a.wedTwoCard, w.a.wedTwoCancelled, w.a.monTwoCompleted, w.a.lastWeekTwo]) {
      const res = await oneOf(w.org, viewer(w), id);
      expect(res.statusCode, id).toBe(404);
      expect(shapeOf(res, id)).toBe(shapeOf(unknown, unknownId));
    }
    expect((await oneOf(w.org, viewer(w), w.a.tueOneCard)).statusCode).toBe(200);
  });

  it("linked to no professional: linked false and nothing else, on the three reads", async () => {
    clockAt("2027-01-13T00:30:00.000Z");
    const w = await seedWorld();
    await seedLogin(w.org, "professional_viewer");
    for (const query of [WEEK_QUERY, "", `${WEEK_QUERY}&professional_id=${w.one}`]) {
      const list = await listOf(w.org, viewer(w), query);
      expect(list, query).toEqual({
        timezone: SAO_PAULO,
        today: "2027-01-12",
        from: WEEK.from,
        to: WEEK.to,
        linked: false,
        items: [],
      });
    }
    expect(await summaryOf(w.org, viewer(w), `${MONTH_QUERY}&professional_id=${w.one}`)).toEqual({
      timezone: SAO_PAULO,
      today: "2027-01-12",
      linked: false,
      days: [],
    });
    const unknownId = newId();
    const unknown = await oneOf(w.org, viewer(w), unknownId);
    expect(unknown.statusCode).toBe(404);
    for (const id of Object.values(w.a)) {
      const res = await oneOf(w.org, viewer(w), id);
      expect(res.statusCode, id).toBe(404);
      expect(shapeOf(res, id)).toBe(shapeOf(unknown, unknownId));
    }
  });

  it("linked to an inactive professional: still its own, and still only its own", async () => {
    const w = await seedWorld();
    await linkProfessional(w.one, await seedLogin(w.org, "professional_viewer"));
    await pool.query(
      `UPDATE professionals SET is_active = false, is_bookable = false WHERE id = $1`,
      [w.one],
    );
    const list = await listOf(w.org, viewer(w));
    expect(list.linked).toBe(true);
    expect(idsOf(list)).toEqual(weekOfOne(w));
    expect((await summaryOf(w.org, viewer(w), WEEK_QUERY)).days).toEqual(WEEK_DAYS_OF_ONE);
    expect((await oneOf(w.org, viewer(w), w.a.tueOneCard)).statusCode).toBe(200);
    expect((await oneOf(w.org, viewer(w), w.a.wedTwoCard)).statusCode).toBe(404);

    // The other professional inactive changes nothing for this one.
    await pool.query(`UPDATE professionals SET is_active = false WHERE id = $1`, [w.two]);
    expect(idsOf(await listOf(w.org, viewer(w)))).toEqual(weekOfOne(w));
  });

  it("the link is read on every request: moved, it shows the other professional's; taken away, nothing", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "professional_viewer");
    await linkProfessional(w.one, membershipId);
    expect(idsOf(await listOf(w.org, viewer(w)))).toEqual(weekOfOne(w));

    await linkProfessional(w.one, null);
    await linkProfessional(w.two, membershipId);
    const moved = await listOf(w.org, viewer(w));
    expect(idsOf(moved)).toEqual([w.a.monTwoCompleted, w.a.wedTwoCard]);
    expect((await oneOf(w.org, viewer(w), w.a.tueOneCard)).statusCode).toBe(404);
    expect((await oneOf(w.org, viewer(w), w.a.wedTwoCard)).statusCode).toBe(200);

    await linkProfessional(w.two, null);
    expect(await listOf(w.org, viewer(w))).toMatchObject({ linked: false, items: [] });
    expect((await oneOf(w.org, viewer(w), w.a.wedTwoCard)).statusCode).toBe(404);
  });

  it("the role is read on every request: raised, the whole agenda; lowered, its own again", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "professional_viewer");
    await linkProfessional(w.one, membershipId);
    expect(idsOf(await listOf(w.org, viewer(w)))).toEqual(weekOfOne(w));

    await setMemberRole(pool, membershipId, "operator");
    const raised = await listOf(w.org, viewer(w));
    expect(idsOf(raised)).toEqual(weekOf(w));
    expect(raised.items.find((item) => item.id === w.a.tueOneCard)!.customer.phone).toBe(
      CUSTOMER_PHONE,
    );
    expect((await oneOf(w.org, viewer(w), w.a.wedTwoCard)).statusCode).toBe(200);

    await setMemberRole(pool, membershipId, "professional_viewer");
    const lowered = await listOf(w.org, viewer(w));
    expect(idsOf(lowered)).toEqual(weekOfOne(w));
    expect(lowered.items.every((item) => item.customer.phone === null)).toBe(true);
    expect((await oneOf(w.org, viewer(w), w.a.wedTwoCard)).statusCode).toBe(404);
  });

  it("an access profile of the organization with the role professional_viewer is restricted the same", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "professional_viewer");
    await linkProfessional(w.one, membershipId);
    const profileId = newId();
    await pool.query(
      `INSERT INTO access_profiles (id, organization_id, key, name, role, modules)
       VALUES ($1,$2,NULL,'Stylists','professional_viewer',$3::jsonb)`,
      [profileId, w.org, JSON.stringify([{ module: "agenda", hidden: [] }])],
    );
    await pool.query(`UPDATE memberships SET profile_id = $1 WHERE id = $2`, [
      profileId,
      membershipId,
    ]);
    const list = await listOf(w.org, viewer(w), `${WEEK_QUERY}&professional_id=${w.two}`);
    expect(idsOf(list)).toEqual(weekOfOne(w));
    expect(list.items.every((item) => item.customer.phone === null)).toBe(true);
  });

  it("one person with different roles in two organizations is judged in each by its membership there", async () => {
    const a = await seedWorld("Example Organization A");
    const b = await seedWorld("Example Organization B");
    // The same login: a professional in A, linked there; the reception in B.
    const inA = await seedLogin(a.org, "professional_viewer", PROFESSIONAL_LOGIN);
    const inB = await seedLogin(b.org, "operator", PROFESSIONAL_LOGIN);
    expect(inA).not.toBe(inB);
    await linkProfessional(a.one, inA);

    const own = await listOf(a.org, asLogin(a.org, PROFESSIONAL_LOGIN));
    expect(idsOf(own)).toEqual(weekOfOne(a));
    expect(own.items.every((item) => item.customer.phone === null)).toBe(true);
    expect(
      (await oneOf(a.org, asLogin(a.org, PROFESSIONAL_LOGIN), a.a.wedTwoCard)).statusCode,
    ).toBe(404);

    const whole = await listOf(b.org, asLogin(b.org, PROFESSIONAL_LOGIN));
    expect(idsOf(whole)).toEqual(weekOf(b));
    expect(whole.items.find((item) => item.id === b.a.tueOneCard)!.customer.phone).toBe(
      CUSTOMER_PHONE,
    );

    // What it may do in B gives it nothing in A, whichever organization the token names.
    const crossed = await listOf(a.org, {
      "x-test-clerk-organization": b.org,
      "x-test-clerk-user": PROFESSIONAL_LOGIN,
    });
    expect(idsOf(crossed)).toEqual(weekOfOne(a));
    // And an appointment of A is not read through B.
    expect(
      (await oneOf(b.org, asLogin(b.org, PROFESSIONAL_LOGIN), a.a.tueOneCard)).statusCode,
    ).toBe(404);
  });

  it("a link in one organization links nothing in another", async () => {
    const a = await seedWorld("Example Organization A");
    const b = await seedWorld("Example Organization B");
    // A professional in both; linked only in A.
    const inA = await seedLogin(a.org, "professional_viewer", PROFESSIONAL_LOGIN);
    await seedLogin(b.org, "professional_viewer", PROFESSIONAL_LOGIN);
    await linkProfessional(a.one, inA);
    expect(await listOf(b.org, asLogin(b.org, PROFESSIONAL_LOGIN))).toMatchObject({
      linked: false,
      items: [],
    });
    expect((await summaryOf(b.org, asLogin(b.org, PROFESSIONAL_LOGIN))).days).toEqual([]);

    // A professional of B that names the membership of A: a row that should not exist.
    await linkProfessional(a.one, null);
    await linkProfessional(b.two, inA);
    // In A the membership is linked to no professional of A; in B it is not the caller's.
    for (const org of [a.org, b.org]) {
      expect(await listOf(org, asLogin(org, PROFESSIONAL_LOGIN)), org).toMatchObject({
        linked: false,
        items: [],
      });
      expect((await oneOf(org, asLogin(org, PROFESSIONAL_LOGIN), b.a.wedTwoCard)).statusCode).toBe(
        404,
      );
    }
  });
});

// ----- One organization never reads another's -----

describe("an appointment of another organization", () => {
  it("answers exactly as one that does not exist, for each kind of caller", async () => {
    const a = await seedWorld("Example Organization A");
    const b = await seedWorld("Example Organization B");
    await seedLogin(a.org, "owner");
    const p = await partnerOwning(a.org);
    const person = await personOf(p, a.org, "admin", ["agenda"]);
    const before = await written();

    const callers: Array<[string, Record<string, string>]> = [
      ["login", asRole(a.org, "owner")],
      ["partner's person", bearer(person.token)],
      ["partner key", bearer(p.key)],
    ];
    for (const [who, headers] of callers) {
      const unknownId = newId();
      const unknown = await oneOf(a.org, headers, unknownId);
      expect(unknown.statusCode, who).toBe(404);
      for (const foreign of [b.a.tueOneCard, b.a.thuOneCancelled, b.a.monTwoCompleted]) {
        const res = await oneOf(a.org, headers, foreign);
        expect(res.statusCode, `${who}: ${res.body}`).toBe(404);
        expect(shapeOf(res, foreign), who).toBe(shapeOf(unknown, unknownId));
        for (const value of NEVER_LOGGED) expect(res.body, value).not.toContain(value);
      }
      // Its own is still read.
      expect((await oneOf(a.org, headers, a.a.tueOneCard)).statusCode, who).toBe(200);
    }
    expect(await written()).toBe(before);
  });

  it("is in no list and no count, and its professional's id matches nothing", async () => {
    // Two answers are compared whole, and each says today: the clock stands still.
    clockAt("2027-01-13T00:30:00.000Z");
    const a = await seedWorld("Example Organization A");
    const b = await seedWorld("Example Organization B");
    await seedLogin(a.org, "owner");
    const owner = asRole(a.org, "owner");

    const list = await listOf(a.org, owner);
    expect(idsOf(list)).toEqual(weekOf(a));
    expect((await summaryOf(a.org, owner, WEEK_QUERY)).days).toEqual(WEEK_DAYS);

    // A filter that names B's professional answers as one that names nobody.
    const unknown = await get(
      agendaUrl(a.org, `/appointments${WEEK_QUERY}&professional_id=${newId()}`),
      owner,
    );
    const foreign = await get(
      agendaUrl(a.org, `/appointments${WEEK_QUERY}&professional_id=${b.one}`),
      owner,
    );
    expect(bodyOf<ListBody>(foreign).items).toEqual([]);
    expect(foreign.body).toBe(unknown.body);
    const countUnknown = await get(
      agendaUrl(a.org, `/summary${MONTH_QUERY}&professional_id=${newId()}`),
      owner,
    );
    const countForeign = await get(
      agendaUrl(a.org, `/summary${MONTH_QUERY}&professional_id=${b.two}`),
      owner,
    );
    expect(bodyOf<SummaryBody>(countForeign).days).toEqual([]);
    expect(countForeign.body).toBe(countUnknown.body);

    // B itself is closed to who is not of it.
    for (const route of routes) {
      const res = await get(sample(route, b.org, b.a.tueOneCard), owner);
      expect(res.statusCode, labelOf(route)).toBe(403);
    }
  });

  it("a row that points across organizations is shown to nobody", async () => {
    const a = await seedWorld("Example Organization A");
    const b = await seedOrganization("Example Organization B");
    const calendarB = await seedCalendar(b);
    const serviceB = await seedService(b, { name: FOREIGN_SERVICE_NAME });
    const professionalB = await seedProfessional(b, { name: FOREIGN_PROFESSIONAL_NAME });
    const customerB = await seedCustomer(b, {
      name: FOREIGN_CUSTOMER_NAME,
      phone: FOREIGN_CUSTOMER_PHONE,
    });
    await seedLogin(a.org, "owner");
    const owner = asRole(a.org, "owner");
    const base = { organizationId: a.org, calendarId: a.calendar, serviceId: a.service };
    const at = sp("2027-01-15", "10:00");

    // Rows of A that name a service, a professional or a calendar of B: never read.
    const hidden = [
      await seedAppointment({ ...base, serviceId: serviceB, professionalId: a.one, startAt: at }),
      await seedAppointment({ ...base, professionalId: professionalB, startAt: at }),
      await seedAppointment({ ...base, calendarId: calendarB, professionalId: a.one, startAt: at }),
    ];
    // A row of A that names a customer of B: read, but as one with no card.
    const foreignCustomer = await seedAppointment({
      ...base,
      professionalId: a.one,
      startAt: sp("2027-01-15", "11:00"),
      customerId: customerB,
    });

    const raw = await get(agendaUrl(a.org, `/appointments${WEEK_QUERY}`), owner);
    const list = bodyOf<ListBody>(raw);
    expect(idsOf(list)).toEqual([
      a.a.monTwoCompleted,
      a.a.tueOneCard,
      a.a.tueOneTyped,
      a.a.wedTwoCard,
      foreignCustomer,
      a.a.sunOneNoShow,
    ]);
    expect(list.items.find((item) => item.id === foreignCustomer)!.customer).toEqual({
      id: null,
      name: TYPED_NAME,
      phone: TYPED_PHONE,
    });
    expect((await summaryOf(a.org, owner, WEEK_QUERY)).days).toContainEqual({
      date: "2027-01-15",
      total: 1,
    });
    for (const id of hidden) {
      expect((await oneOf(a.org, owner, id)).statusCode, id).toBe(404);
    }
    const one = await oneOf(a.org, owner, foreignCustomer);
    for (const res of [raw, one]) {
      for (const value of [
        FOREIGN_CUSTOMER_NAME,
        FOREIGN_CUSTOMER_PHONE,
        FOREIGN_SERVICE_NAME,
        FOREIGN_PROFESSIONAL_NAME,
        customerB,
      ]) {
        expect(res.body, value).not.toContain(value);
      }
    }
  });
});

// ----- The business's time -----

describe("every day and time is the business's", () => {
  /** A business with one professional and nothing booked. */
  async function seedBusiness(timezone: string) {
    const org = await seedOrganization("Example Organization", timezone);
    const calendar = await seedCalendar(org, { timezone });
    const service = await seedService(org);
    const professional = await seedProfessional(org);
    await seedLogin(org, "operator");
    const book = (startAt: string, minutes = 45) =>
      seedAppointment({
        organizationId: org,
        calendarId: calendar,
        serviceId: service,
        professionalId: professional,
        startAt,
        minutes,
      });
    const reception = asRole(org, "operator");
    const day = (date: string) => listOf(org, reception, `?from=${date}&to=${date}`);
    return { org, calendar, book, reception, day };
  }
  const clock = (list: ListBody) => list.items.map((item) => `${item.date} ${item.start_time}`);

  it("at the turn of the day in São Paulo, 21:30 belongs to its own day in the three reads", async () => {
    process.env.TZ = "UTC";
    const b = await seedBusiness(SAO_PAULO);
    // 21:30 on the 12th in São Paulo is already the 13th in UTC.
    const late = await b.book("2027-01-13T00:30:00.000Z");

    const twelfth = await b.day("2027-01-12");
    expect(twelfth.timezone).toBe(SAO_PAULO);
    expect(twelfth.items).toHaveLength(1);
    expect(twelfth.items[0]).toMatchObject({
      id: late,
      date: "2027-01-12",
      start_time: "21:30",
      end_time: "22:15",
      start_at: "2027-01-13T00:30:00.000Z",
      end_at: "2027-01-13T01:15:00.000Z",
    });
    expect((await b.day("2027-01-13")).items).toEqual([]);
    expect((await summaryOf(b.org, b.reception)).days).toEqual([{ date: "2027-01-12", total: 1 }]);
    expect(bodyOf<AppointmentBody>(await oneOf(b.org, b.reception, late))).toMatchObject({
      date: "2027-01-12",
      start_time: "21:30",
      end_time: "22:15",
    });
  });

  it("a day goes from its midnight to the next, to the second", async () => {
    const b = await seedBusiness(SAO_PAULO);
    const ids = {
      eveBefore: await b.book("2027-01-12T02:59:59.000Z"), // the 11th, 23:59:59
      firstSecond: await b.book("2027-01-12T03:00:00.000Z"), // the 12th, 00:00:00
      lastSecond: await b.book("2027-01-13T02:59:59.000Z"), // the 12th, 23:59:59
      nextMidnight: await b.book("2027-01-13T03:00:00.000Z"), // the 13th, 00:00:00
    };
    const twelfth = await b.day("2027-01-12");
    expect(idsOf(twelfth)).toEqual([ids.firstSecond, ids.lastSecond]);
    expect(clock(twelfth)).toEqual(["2027-01-12 00:00", "2027-01-12 23:59"]);
    // The one that starts in the last minute ends on the next day's clock.
    expect(twelfth.items[1]!.end_time).toBe("00:44");
    expect(idsOf(await b.day("2027-01-11"))).toEqual([ids.eveBefore]);
    expect(idsOf(await b.day("2027-01-13"))).toEqual([ids.nextMidnight]);
    expect((await summaryOf(b.org, b.reception)).days).toEqual([
      { date: "2027-01-11", total: 1 },
      { date: "2027-01-12", total: 2 },
      { date: "2027-01-13", total: 1 },
    ]);
  });

  it("today is the business's: it turns at São Paulo's midnight, not at the server's", async () => {
    process.env.TZ = "UTC";
    const b = await seedBusiness(SAO_PAULO);
    const todayAt = async (instant: string) => {
      clockAt(instant);
      const list = await listOf(b.org, b.reception);
      const summary = await summaryOf(b.org, b.reception);
      expect(summary.today, instant).toBe(list.today);
      expect(summary.timezone).toBe(SAO_PAULO);
      return list.today;
    };
    // 21:30 in São Paulo: the server's date is already the next one.
    expect(await todayAt("2027-01-13T00:30:00.000Z")).toBe("2027-01-12");
    expect(await todayAt("2027-01-13T02:59:59.999Z")).toBe("2027-01-12");
    expect(await todayAt("2027-01-13T03:00:00.000Z")).toBe("2027-01-13");
    expect(await todayAt("2027-01-13T12:00:00.000Z")).toBe("2027-01-13");
  });

  it("with no period, the list is the week of the business's today, Monday to Sunday", async () => {
    process.env.TZ = "UTC";
    const b = await seedBusiness(SAO_PAULO);
    const ids = {
      sundayBefore: await b.book(sp("2027-01-10", "23:30")),
      monday: await b.book(sp("2027-01-11", "00:00")),
      sundayNight: await b.book(sp("2027-01-17", "23:30")),
      nextMonday: await b.book(sp("2027-01-18", "00:00")),
    };
    const bare = () => get(agendaUrl(b.org, "/appointments"), b.reception);

    // Sunday the 17th, 23:59:59 in São Paulo; in UTC it is already Monday.
    clockAt("2027-01-18T02:59:59.000Z");
    const sunday = bodyOf<ListBody>(await bare());
    expect(sunday).toMatchObject({ today: "2027-01-17", from: "2027-01-11", to: "2027-01-17" });
    expect(idsOf(sunday)).toEqual([ids.monday, ids.sundayNight]);
    // The same answer as the week asked by its days.
    expect(sunday).toEqual(await listOf(b.org, b.reception, "?from=2027-01-11&to=2027-01-17"));

    // A second later the business is in the next week.
    clockAt("2027-01-18T03:00:00.000Z");
    const monday = bodyOf<ListBody>(await bare());
    expect(monday).toMatchObject({ today: "2027-01-18", from: "2027-01-18", to: "2027-01-24" });
    expect(idsOf(monday)).toEqual([ids.nextMonday]);

    // A period asked is answered as asked, whatever today is.
    const asked = await listOf(b.org, b.reception, "?from=2027-01-10&to=2027-01-10");
    expect(asked).toMatchObject({ today: "2027-01-18", from: "2027-01-10", to: "2027-01-10" });
    expect(idsOf(asked)).toEqual([ids.sundayBefore]);

    // A filter alone still takes the week.
    const filtered = bodyOf<ListBody>(
      await get(agendaUrl(b.org, `/appointments?professional_id=${newId()}`), b.reception),
    );
    expect(filtered).toMatchObject({ from: "2027-01-18", to: "2027-01-24", items: [] });
  });

  it("east of UTC: a morning in Tokyo is still the day before in UTC", async () => {
    process.env.TZ = "UTC";
    const b = await seedBusiness("Asia/Tokyo");
    const ids = {
      lastNight: await b.book("2027-01-12T14:30:00.000Z"), // the 12th, 23:30
      midnight: await b.book("2027-01-12T15:00:00.000Z"), // the 13th, 00:00
      morning: await b.book("2027-01-12T23:30:00.000Z"), // the 13th, 08:30
      night: await b.book("2027-01-13T14:30:00.000Z"), // the 13th, 23:30
      nextDay: await b.book("2027-01-13T15:00:00.000Z"), // the 14th, 00:00
    };
    const thirteenth = await b.day("2027-01-13");
    expect(thirteenth.timezone).toBe("Asia/Tokyo");
    expect(idsOf(thirteenth)).toEqual([ids.midnight, ids.morning, ids.night]);
    expect(clock(thirteenth)).toEqual(["2027-01-13 00:00", "2027-01-13 08:30", "2027-01-13 23:30"]);
    expect(thirteenth.items[1]).toMatchObject({
      start_at: "2027-01-12T23:30:00.000Z",
      end_time: "09:15",
    });
    expect(idsOf(await b.day("2027-01-12"))).toEqual([ids.lastNight]);
    expect(idsOf(await b.day("2027-01-14"))).toEqual([ids.nextDay]);
    expect((await summaryOf(b.org, b.reception)).days).toEqual([
      { date: "2027-01-12", total: 1 },
      { date: "2027-01-13", total: 3 },
      { date: "2027-01-14", total: 1 },
    ]);

    // Today turns at Tokyo's midnight, nine hours before UTC's.
    clockAt("2027-01-12T14:59:59.000Z");
    expect((await b.day("2027-01-13")).today).toBe("2027-01-12");
    clockAt("2027-01-12T15:00:00.000Z");
    expect((await b.day("2027-01-13")).today).toBe("2027-01-13");
    // And the week with no period is Tokyo's: Monday the 11th there.
    const week = bodyOf<ListBody>(await get(agendaUrl(b.org, "/appointments"), b.reception));
    expect(week).toMatchObject({ from: "2027-01-11", to: "2027-01-17" });
    expect(idsOf(week)).toEqual(Object.values(ids));
  });

  it("at the far ends of the map, fourteen hours ahead and eleven behind", async () => {
    const ahead = await seedBusiness("Pacific/Kiritimati");
    const first = await ahead.book("2027-01-12T10:10:00.000Z"); // the 13th, 00:10
    const last = await ahead.book("2027-01-13T09:50:00.000Z"); // the 13th, 23:50
    await ahead.book("2027-01-12T09:50:00.000Z"); // the 12th, 23:50
    await ahead.book("2027-01-13T10:10:00.000Z"); // the 14th, 00:10
    const aheadDay = await ahead.day("2027-01-13");
    expect(idsOf(aheadDay)).toEqual([first, last]);
    expect(clock(aheadDay)).toEqual(["2027-01-13 00:10", "2027-01-13 23:50"]);

    const behind = await seedBusiness("Pacific/Pago_Pago");
    const early = await behind.book("2027-01-13T11:10:00.000Z"); // the 13th, 00:10
    const late = await behind.book("2027-01-14T10:50:00.000Z"); // the 13th, 23:50
    await behind.book("2027-01-13T10:50:00.000Z"); // the 12th, 23:50
    await behind.book("2027-01-14T11:10:00.000Z"); // the 14th, 00:10
    const behindDay = await behind.day("2027-01-13");
    expect(idsOf(behindDay)).toEqual([early, late]);
    expect(clock(behindDay)).toEqual(["2027-01-13 00:10", "2027-01-13 23:50"]);
    expect((await summaryOf(behind.org, behind.reception)).days).toEqual([
      { date: "2027-01-12", total: 1 },
      { date: "2027-01-13", total: 2 },
      { date: "2027-01-14", total: 1 },
    ]);
  });

  it("the day the clocks go forward in New York has twenty-three hours, and each appointment its own day", async () => {
    const b = await seedBusiness("America/New_York");
    // 2027-03-14: at 02:00 the clocks go to 03:00 (07:00 UTC).
    const ids = {
      eve: await b.book("2027-03-14T04:45:00.000Z"), // the 13th, 23:45
      afterMidnight: await b.book("2027-03-14T05:15:00.000Z"), // the 14th, 00:15
      beforeTheChange: await b.book("2027-03-14T06:30:00.000Z"), // the 14th, 01:30
      afterTheChange: await b.book("2027-03-14T07:30:00.000Z"), // the 14th, 03:30
      night: await b.book("2027-03-15T03:30:00.000Z"), // the 14th, 23:30
      nextDay: await b.book("2027-03-15T04:00:00.000Z"), // the 15th, 00:00
    };
    const changeDay = await b.day("2027-03-14");
    expect(idsOf(changeDay)).toEqual([
      ids.afterMidnight,
      ids.beforeTheChange,
      ids.afterTheChange,
      ids.night,
    ]);
    expect(clock(changeDay)).toEqual([
      "2027-03-14 00:15",
      "2027-03-14 01:30",
      "2027-03-14 03:30",
      "2027-03-14 23:30",
    ]);
    // Forty-five minutes from 01:30 end at 03:15 on that day's clock.
    expect(changeDay.items[1]).toMatchObject({ start_time: "01:30", end_time: "03:15" });
    expect(idsOf(await b.day("2027-03-13"))).toEqual([ids.eve]);
    expect(idsOf(await b.day("2027-03-15"))).toEqual([ids.nextDay]);
    expect((await summaryOf(b.org, b.reception, "?from=2027-03-13&to=2027-03-15")).days).toEqual([
      { date: "2027-03-13", total: 1 },
      { date: "2027-03-14", total: 4 },
      { date: "2027-03-15", total: 1 },
    ]);
  });

  it("the day the clocks go back in New York has twenty-five hours, and 01:30 comes twice", async () => {
    const b = await seedBusiness("America/New_York");
    // 2027-11-07: at 02:00 the clocks go back to 01:00 (06:00 UTC).
    const ids = {
      eve: await b.book("2027-11-07T03:59:00.000Z"), // the 6th, 23:59
      midnight: await b.book("2027-11-07T04:00:00.000Z"), // the 7th, 00:00
      firstHalfPastOne: await b.book("2027-11-07T05:30:00.000Z"), // the 7th, 01:30
      secondHalfPastOne: await b.book("2027-11-07T06:30:00.000Z"), // the 7th, 01:30 again
      night: await b.book("2027-11-08T04:30:00.000Z"), // the 7th, 23:30
      nextDay: await b.book("2027-11-08T05:00:00.000Z"), // the 8th, 00:00
    };
    const changeDay = await b.day("2027-11-07");
    expect(idsOf(changeDay)).toEqual([
      ids.midnight,
      ids.firstHalfPastOne,
      ids.secondHalfPastOne,
      ids.night,
    ]);
    expect(clock(changeDay)).toEqual([
      "2027-11-07 00:00",
      "2027-11-07 01:30",
      "2027-11-07 01:30",
      "2027-11-07 23:30",
    ]);
    // The same hour on the clock, an hour apart: the instants tell them apart.
    expect(changeDay.items.map((item) => item.start_at).slice(1, 3)).toEqual([
      "2027-11-07T05:30:00.000Z",
      "2027-11-07T06:30:00.000Z",
    ]);
    expect(idsOf(await b.day("2027-11-06"))).toEqual([ids.eve]);
    expect(idsOf(await b.day("2027-11-08"))).toEqual([ids.nextDay]);
    expect((await summaryOf(b.org, b.reception, "?from=2027-11-06&to=2027-11-08")).days).toEqual([
      { date: "2027-11-06", total: 1 },
      { date: "2027-11-07", total: 4 },
      { date: "2027-11-08", total: 1 },
    ]);
  });

  it("where the clocks change at midnight, a day starts at one o'clock, or has its last hour twice", async () => {
    const b = await seedBusiness("America/Santiago");
    // 2027-09-05: at midnight the clocks go to 01:00 (04:00 UTC).
    const spring = {
      eve: await b.book("2027-09-05T03:30:00.000Z"), // the 4th, 23:30
      firstInstant: await b.book("2027-09-05T04:00:00.000Z"), // the 5th, 01:00
      night: await b.book("2027-09-06T02:30:00.000Z"), // the 5th, 23:30
      nextDay: await b.book("2027-09-06T03:00:00.000Z"), // the 6th, 00:00
    };
    const short = await b.day("2027-09-05");
    expect(idsOf(short)).toEqual([spring.firstInstant, spring.night]);
    expect(clock(short)).toEqual(["2027-09-05 01:00", "2027-09-05 23:30"]);
    expect(idsOf(await b.day("2027-09-04"))).toEqual([spring.eve]);
    expect(idsOf(await b.day("2027-09-06"))).toEqual([spring.nextDay]);

    // 2027-04-03: at midnight the clocks go back to 23:00 (03:00 UTC on the 4th).
    const autumn = {
      firstHalfPastEleven: await b.book("2027-04-04T02:30:00.000Z"), // the 3rd, 23:30
      secondHalfPastEleven: await b.book("2027-04-04T03:30:00.000Z"), // the 3rd, 23:30 again
      nextDay: await b.book("2027-04-04T04:00:00.000Z"), // the 4th, 00:00
    };
    const long = await b.day("2027-04-03");
    expect(idsOf(long)).toEqual([autumn.firstHalfPastEleven, autumn.secondHalfPastEleven]);
    expect(clock(long)).toEqual(["2027-04-03 23:30", "2027-04-03 23:30"]);
    expect(idsOf(await b.day("2027-04-04"))).toEqual([autumn.nextDay]);
    expect((await summaryOf(b.org, b.reception, "?from=2027-04-03&to=2027-04-04")).days).toEqual([
      { date: "2027-04-03", total: 2 },
      { date: "2027-04-04", total: 1 },
    ]);
  });

  it("the answers are the same whatever the time zone of the process", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    clockAt("2027-01-13T00:30:00.000Z");
    const answers: string[] = [];
    for (const zone of ["UTC", SAO_PAULO, "Asia/Tokyo", "Pacific/Kiritimati", "America/New_York"]) {
      process.env.TZ = zone;
      // The process really is there: its own clock reads the instant differently.
      expect(new Date().getTimezoneOffset(), zone).toBe(
        { UTC: 0, [SAO_PAULO]: 180, "Asia/Tokyo": -540, "Pacific/Kiritimati": -840 }[zone] ?? 300,
      );
      const list = await get(agendaUrl(w.org, "/appointments"), reception);
      const summary = await get(agendaUrl(w.org, `/summary${MONTH_QUERY}`), reception);
      const one = await oneOf(w.org, reception, w.a.tueOneTyped);
      expect([list.statusCode, summary.statusCode, one.statusCode]).toEqual([200, 200, 200]);
      answers.push(JSON.stringify([list.json(), summary.json(), one.json()]));
    }
    expect(new Set(answers).size).toBe(1);
    const [list, , one] = JSON.parse(answers[0]!) as [ListBody, SummaryBody, AppointmentBody];
    expect(list).toMatchObject({ today: "2027-01-12", ...WEEK });
    expect(idsOf(list)).toEqual(weekOf(w));
    expect(one).toMatchObject({ date: "2027-01-12", start_time: "21:30", end_time: "22:15" });
  });

  it("and whatever the time zone of the database session", async () => {
    const w = await seedWorld();
    const now = new Date("2027-01-13T00:30:00.000Z");
    const reader = { kind: "organization", professionalId: null } as const;
    const read = (zone: string) =>
      database().transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
        const frame = await repository.readBusinessFrame(tx, w.org, now);
        return JSON.stringify([
          frame,
          await repository.listAppointmentRows(tx, w.org, frame, WEEK, reader),
          await repository.countAppointmentDays(tx, w.org, frame, WEEK, reader),
          await repository.findAppointmentRow(tx, w.org, w.a.sunOneNoShow, frame, reader),
        ]);
      });
    const inUtc = await read("UTC");
    for (const zone of ["Asia/Tokyo", "Pacific/Kiritimati", "America/Los_Angeles", SAO_PAULO]) {
      expect(await read(zone), zone).toBe(inUtc);
    }
    const [frame, rows, days] = JSON.parse(inUtc) as [
      AgendaRepository.BusinessFrame,
      AgendaRepository.AppointmentRow[],
      AgendaRepository.AppointmentDayRow[],
    ];
    expect(frame).toMatchObject({ timezone: SAO_PAULO, today: "2027-01-12" });
    expect(rows.map((row) => row.id)).toEqual(weekOf(w));
    expect(rows.at(-1)).toMatchObject({
      date: "2027-01-17",
      start_time: "23:30",
      end_time: "00:15",
      start_at: "2027-01-18T02:30:00.000Z",
    });
    expect(days).toEqual(WEEK_DAYS);
  });

  it("the time zone is the oldest active calendar's; the organization's own while it has none", async () => {
    clockAt("2027-01-12T15:30:00.000Z"); // the 12th in São Paulo, the 13th in Tokyo
    const org = await seedOrganization("Example Organization", SAO_PAULO);
    await seedLogin(org, "operator");
    const reception = asRole(org, "operator");
    const frame = async () => {
      const list = bodyOf<ListBody>(await get(agendaUrl(org, "/appointments"), reception));
      return [list.timezone, list.today];
    };

    // No calendar: the organization's zone, and no calendar is made by reading.
    expect(await frame()).toEqual([SAO_PAULO, "2027-01-12"]);
    expect((await summaryOf(org, reception)).timezone).toBe(SAO_PAULO);
    expect((await pool.query(`SELECT count(*)::int AS n FROM calendars`)).rows[0]).toEqual({
      n: 0,
    });

    // An inactive calendar does not count, however old.
    await seedCalendar(org, { timezone: "America/New_York", active: false, age: 30 });
    expect(await frame()).toEqual([SAO_PAULO, "2027-01-12"]);

    // The oldest active one decides, not the newest.
    await seedCalendar(org, { timezone: "Asia/Tokyo", age: 20 });
    await seedCalendar(org, { timezone: "Europe/Lisbon", age: 10 });
    expect(await frame()).toEqual(["Asia/Tokyo", "2027-01-13"]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM calendars`)).rows[0]).toEqual({
      n: 3,
    });
  });

  it("appointments of every calendar of the organization are read, each in the business's time", async () => {
    const org = await seedOrganization("Example Organization", SAO_PAULO);
    const first = await seedCalendar(org, { timezone: SAO_PAULO, age: 20 });
    const second = await seedCalendar(org, { timezone: "Asia/Tokyo", age: 10 });
    const closed = await seedCalendar(org, { timezone: SAO_PAULO, active: false, age: 5 });
    const service = await seedService(org);
    const professional = await seedProfessional(org);
    await seedLogin(org, "operator");
    const base = { organizationId: org, serviceId: service, professionalId: professional };
    const ids = [
      await seedAppointment({ ...base, calendarId: first, startAt: sp("2027-01-12", "09:00") }),
      await seedAppointment({ ...base, calendarId: second, startAt: sp("2027-01-12", "10:00") }),
      await seedAppointment({ ...base, calendarId: closed, startAt: sp("2027-01-12", "11:00") }),
    ];
    const list = await listOf(org, asRole(org, "operator"));
    expect(list.timezone).toBe(SAO_PAULO);
    expect(idsOf(list)).toEqual(ids);
    expect(list.items.map((item) => item.start_time)).toEqual(["09:00", "10:00", "11:00"]);
    expect((await summaryOf(org, asRole(org, "operator"), WEEK_QUERY)).days).toEqual([
      { date: "2027-01-12", total: 3 },
    ]);
  });
});

// ----- The reads -----

describe("the reads", () => {
  it("the list is by start, without the cancelled ones, with what the screen shows", async () => {
    clockAt("2027-01-13T00:30:00.000Z");
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const raw = await get(
      agendaUrl(w.org, `/appointments${WEEK_QUERY}`),
      asRole(w.org, "operator"),
    );
    const list = bodyOf<ListBody>(raw);
    expect(Object.keys(list)).toEqual(["timezone", "today", "from", "to", "linked", "items"]);
    expect(list).toMatchObject({
      timezone: SAO_PAULO,
      today: "2027-01-12",
      from: WEEK.from,
      to: WEEK.to,
      linked: true,
    });
    expect(idsOf(list)).toEqual(weekOf(w));
    expect(list.items.map((item) => item.status)).toEqual([
      "completed",
      "scheduled",
      "confirmed",
      "scheduled",
      "no_show",
    ]);
    const service = {
      id: w.service,
      name: SERVICE_NAME,
      duration_minutes: 45,
      price_cents: 9000,
      currency: "BRL",
    };
    expect(list.items[0]).toEqual({
      id: w.a.monTwoCompleted,
      date: "2027-01-11",
      start_time: "08:00",
      end_time: "08:45",
      start_at: "2027-01-11T11:00:00.000Z",
      end_at: "2027-01-11T11:45:00.000Z",
      status: "completed",
      source: "ai",
      service,
      professional: { id: w.two, name: OTHER_PROFESSIONAL_NAME },
      customer: { id: null, name: TYPED_NAME, phone: TYPED_PHONE },
      cancellation_reason: null,
      replaces: null,
    });
    // A card's name and phone, not what the appointment kept from before the card.
    expect(list.items[1]).toEqual({
      id: w.a.tueOneCard,
      date: "2027-01-12",
      start_time: "09:00",
      end_time: "09:45",
      start_at: "2027-01-12T12:00:00.000Z",
      end_at: "2027-01-12T12:45:00.000Z",
      status: "scheduled",
      source: "manual",
      service,
      professional: { id: w.one, name: PROFESSIONAL_NAME },
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: CUSTOMER_PHONE },
      cancellation_reason: null,
      replaces: null,
    });
    // The last one of Sunday ends after midnight: the day is the one it starts on.
    expect(list.items[4]).toMatchObject({
      date: "2027-01-17",
      start_time: "23:30",
      end_time: "00:15",
      end_at: "2027-01-18T03:15:00.000Z",
    });
    for (const value of NEVER_ANSWERED) expect(raw.body, value).not.toContain(value);
    expect(raw.body).not.toContain(CANCEL_REASON);
  });

  it("two that start together are told apart by their ids, always in the same order", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const base = { organizationId: w.org, calendarId: w.calendar, serviceId: w.service };
    const at = sp("2027-01-16", "14:00");
    const together = [
      await seedAppointment({ ...base, professionalId: w.two, startAt: at }),
      await seedAppointment({ ...base, professionalId: w.one, startAt: at }),
      await seedAppointment({ ...base, professionalId: w.two, startAt: at }),
    ];
    const day = "?from=2027-01-16&to=2027-01-16";
    for (let i = 0; i < 3; i++) {
      expect(idsOf(await listOf(w.org, asRole(w.org, "operator"), day))).toEqual(
        [...together].sort(),
      );
    }
  });

  it("the filter keeps one professional's, in the list and in the count", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    expect(idsOf(await listOf(w.org, reception, `${WEEK_QUERY}&professional_id=${w.one}`))).toEqual(
      weekOfOne(w),
    );
    expect(idsOf(await listOf(w.org, reception, `${WEEK_QUERY}&professional_id=${w.two}`))).toEqual(
      [w.a.monTwoCompleted, w.a.wedTwoCard],
    );
    expect(
      (await summaryOf(w.org, reception, `${WEEK_QUERY}&professional_id=${w.one}`)).days,
    ).toEqual(WEEK_DAYS_OF_ONE);
    const nobody = await listOf(w.org, reception, `${WEEK_QUERY}&professional_id=${newId()}`);
    expect(nobody).toMatchObject({ linked: true, items: [] });
  });

  it("the count has only the days that have some, and the same appointments the list shows", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    const summary = await summaryOf(w.org, reception);
    expect(Object.keys(summary)).toEqual(["timezone", "today", "linked", "days"]);
    expect(summary.days).toEqual([
      { date: "2027-01-10", total: 1 },
      ...WEEK_DAYS,
      { date: "2027-01-18", total: 1 },
    ]);
    // Day by day of the week, the count is the length of that day's list.
    for (let day = 10; day <= 18; day++) {
      const date = `2027-01-${day}`;
      const list = await listOf(w.org, reception, `?from=${date}&to=${date}`);
      const counted = summary.days.find((entry) => entry.date === date)?.total ?? 0;
      expect(list.items.length, date).toBe(counted);
      expect(list.items.every((item) => item.date === date)).toBe(true);
    }
    // The two cancelled days are not there at all.
    expect(summary.days.map((entry) => entry.date)).not.toContain("2027-01-14");
    // A period with nothing is an empty list of days, not an error.
    expect((await summaryOf(w.org, reception, "?from=2027-06-01&to=2027-06-30")).days).toEqual([]);
    expect((await listOf(w.org, reception, "?from=2027-06-01&to=2027-06-07")).items).toEqual([]);
  });

  it("one appointment is read cancelled or not, with its reason for who reads the whole agenda", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    const cancelled = await oneOf(w.org, reception, w.a.wedTwoCancelled);
    expect(bodyOf<AppointmentBody>(cancelled)).toEqual({
      id: w.a.wedTwoCancelled,
      date: "2027-01-13",
      start_time: "11:00",
      end_time: "11:45",
      start_at: "2027-01-13T14:00:00.000Z",
      end_at: "2027-01-13T14:45:00.000Z",
      status: "cancelled",
      source: "manual",
      service: {
        id: w.service,
        name: SERVICE_NAME,
        duration_minutes: 45,
        price_cents: 9000,
        currency: "BRL",
      },
      professional: { id: w.two, name: OTHER_PROFESSIONAL_NAME },
      customer: { id: null, name: TYPED_NAME, phone: TYPED_PHONE },
      cancellation_reason: CANCEL_REASON,
      replaces: null,
      // Cancelled, not rescheduled: nothing took its place.
      replaced_by: null,
    });
    for (const value of NEVER_ANSWERED) expect(cancelled.body, value).not.toContain(value);
    // It is the same appointment the list shows; only the read of one says what replaced it.
    const list = await listOf(w.org, reception);
    for (const item of list.items) {
      expect(item).not.toHaveProperty("replaced_by");
      expect(bodyOf<AppointmentBody>(await oneOf(w.org, reception, item.id))).toEqual({
        ...item,
        replaced_by: null,
      });
    }
  });

  it("the customer is its card, or what was typed when there is none to show", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    const base = {
      organizationId: w.org,
      calendarId: w.calendar,
      serviceId: w.service,
      professionalId: w.one,
    };
    const deleted = await seedCustomer(w.org, { name: "Synthetic Deleted Card", deleted: true });
    const noPhone = await seedCustomer(w.org, {
      name: "Synthetic Card Without Phone",
      phone: null,
    });
    const ids = {
      deletedCard: await seedAppointment({
        ...base,
        startAt: sp("2027-01-15", "09:00"),
        customerId: deleted,
      }),
      cardWithoutPhone: await seedAppointment({
        ...base,
        startAt: sp("2027-01-15", "10:00"),
        customerId: noPhone,
        typedPhone: STALE_PHONE,
      }),
      nothing: await seedAppointment({
        ...base,
        startAt: sp("2027-01-15", "11:00"),
        typedName: null,
        typedPhone: null,
      }),
    };
    const raw = await get(
      agendaUrl(w.org, "/appointments?from=2027-01-15&to=2027-01-15"),
      reception,
    );
    const list = bodyOf<ListBody>(raw);
    expect(idsOf(list)).toEqual(Object.values(ids));
    expect(list.items.map((item) => item.customer)).toEqual([
      // A deleted card is no card: no id, and what the appointment kept.
      { id: null, name: TYPED_NAME, phone: TYPED_PHONE },
      // A card without a phone has no phone: never the one typed before.
      { id: noPhone, name: "Synthetic Card Without Phone", phone: null },
      { id: null, name: null, phone: null },
    ]);
    expect(raw.body).not.toContain("Synthetic Deleted Card");
    expect(raw.body).not.toContain(deleted);
  });

  it("a service with no price answers null, and a price to the cent", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const free = await seedService(w.org, { name: "Example free service", price: null });
    const odd = await seedService(w.org, { name: "Example odd service", price: "1234.56" });
    const base = { organizationId: w.org, calendarId: w.calendar, professionalId: w.one };
    await seedAppointment({ ...base, serviceId: free, startAt: sp("2027-01-15", "09:00") });
    await seedAppointment({ ...base, serviceId: odd, startAt: sp("2027-01-15", "10:00") });
    const list = await listOf(w.org, asRole(w.org, "operator"), "?from=2027-01-15&to=2027-01-15");
    expect(list.items.map((item) => item.service.price_cents)).toEqual([null, 123456]);
  });

  it("a period out of its format is 400, and reads nothing", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const reception = asRole(w.org, "operator");
    const before = await written();
    const refused = [
      // One end alone.
      "/appointments?from=2027-01-11",
      "/appointments?to=2027-01-17",
      // No day of the calendar.
      "/appointments?from=2027-02-29&to=2027-03-01",
      "/appointments?from=2027-01-11&to=2027-01-32",
      "/appointments?from=11-01-2027&to=17-01-2027",
      "/appointments?from=&to=",
      // Backwards, and longer than a week.
      "/appointments?from=2027-01-17&to=2027-01-11",
      "/appointments?from=2027-01-11&to=2027-01-18",
      // The same end twice, and a filter that is no id.
      "/appointments?from=2027-01-11&from=2027-01-12&to=2027-01-17",
      `/appointments${WEEK_QUERY}&professional_id=everyone`,
      // The summary always takes its period, six weeks at most.
      "/summary",
      "/summary?from=2027-01-01",
      "/summary?to=2027-01-31",
      "/summary?from=2026-12-28&to=2027-02-08",
      "/summary?from=2027-01-31&to=2027-01-01",
      "/summary?from=2027-01-01&to=2027-01-31&professional_id=1",
      // An id that is none.
      "/appointments/not-a-uuid",
      "/appointments/123",
    ];
    for (const path of refused) {
      const res = await get(agendaUrl(w.org, path), reception);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(400);
      expect(errorOf(res).code, path).toBe("INVALID_INPUT");
    }
    // The bounds themselves are taken.
    for (const path of [
      "/appointments?from=2027-01-13&to=2027-01-19",
      "/appointments?from=2028-02-29&to=2028-02-29",
      "/summary?from=2026-12-28&to=2027-02-07",
      "/summary?from=2027-01-12&to=2027-01-12",
    ]) {
      expect((await get(agendaUrl(w.org, path), reception)).statusCode, path).toBe(200);
    }
    expect(await written()).toBe(before);
  });

  it("an unknown appointment is 404, with its id and nothing else", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const id = newId();
    const res = await oneOf(w.org, asRole(w.org, "operator"), id);
    expect(res.statusCode).toBe(404);
    expect(errorOf(res)).toEqual({
      code: "NOT_FOUND",
      message: `Appointment "${id}" not found`,
      details: { resource: "Appointment", id },
    });
  });

  it("a disabled organization is refused with 403 ORGANIZATION_DISABLED", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "owner");
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [w.org]);
    for (const route of routes) {
      const res = await get(sample(route, w.org, w.a.tueOneCard), asRole(w.org, "owner"));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
    await pool.query(`UPDATE organizations SET status = 'active' WHERE id = $1`, [w.org]);
  });

  it("a read writes nothing: no row changes, no calendar is made, no audit event", async () => {
    const w = await seedWorld();
    const empty = await seedOrganization("Example Organization B");
    for (const org of [w.org, empty]) {
      await seedLogin(org, "owner", org === w.org ? OWNER_LOGIN : OUTSIDER_LOGIN);
    }
    const p = await partnerOwning(w.org);
    const before = await written();
    for (const headers of [asRole(w.org, "owner"), bearer(p.key)]) {
      for (const route of routes) {
        for (let i = 0; i < 2; i++) {
          const res = await get(sample(route, w.org, w.a.tueOneCard), headers);
          expect(res.statusCode, labelOf(route)).toBe(200);
        }
      }
      expect((await get(agendaUrl(w.org, "/appointments"), headers)).statusCode).toBe(200);
    }
    // An organization with no calendar and no appointment: read, and left as it was.
    const outsider = asLogin(empty, OUTSIDER_LOGIN);
    expect(bodyOf<ListBody>(await get(agendaUrl(empty, "/appointments"), outsider))).toMatchObject({
      timezone: SAO_PAULO,
      linked: true,
      items: [],
    });
    expect((await summaryOf(empty, outsider)).days).toEqual([]);
    expect((await oneOf(empty, outsider, newId())).statusCode).toBe(404);
    expect(await written()).toBe(before);
    expect(
      (
        await pool.query(`SELECT count(*)::int AS n FROM calendars WHERE organization_id = $1`, [
          empty,
        ])
      ).rows[0],
    ).toEqual({ n: 0 });
  });
});

// ----- The phone of a customer that came in by a channel -----

describe("the phone of a customer whose card has none", () => {
  const CHANNEL_PHONE = "+5500000000011";
  const OLDER_CHANNEL_PHONE = "+5500000000012";
  const FOREIGN_CHANNEL_PHONE = "+5500000000013";
  const DAY = "2027-01-15";
  const DAY_QUERY = `?from=${DAY}&to=${DAY}`;

  /** A channel of the customer; `age` puts its creation that many days in the past. */
  async function seedChannel(
    organizationId: string,
    customerId: string,
    phone: string | null,
    over: { primary?: boolean; age?: number; provider?: string } = {},
  ): Promise<void> {
    await pool.query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary,
          created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() - ($8 || ' days')::interval)`,
      [
        newId(),
        organizationId,
        customerId,
        over.provider ?? "whatsapp",
        `external-${newId()}`,
        phone,
        over.primary ?? false,
        String(over.age ?? 0),
      ],
    );
  }

  /** An appointment of the first professional on the day, for the customer's card. */
  const appointmentFor = (w: World, customerId: string | null, time: string) =>
    seedAppointment({
      organizationId: w.org,
      calendarId: w.calendar,
      serviceId: w.service,
      professionalId: w.one,
      startAt: sp(DAY, time),
      customerId,
      // What was typed before the card existed is never what a card answers.
      typedPhone: customerId === null ? TYPED_PHONE : STALE_PHONE,
    });

  const phonesOf = async (organizationId: string, headers: Record<string, string>) =>
    (await listOf(organizationId, headers, DAY_QUERY)).items.map((item) => item.customer.phone);

  it("is the phone of its channel, in the list and in the appointment, for whoever reads the customers' contact", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const viaChannel = await seedCustomer(w.org, {
      name: "Synthetic Channel Customer",
      phone: null,
    });
    await seedChannel(w.org, viaChannel, CHANNEL_PHONE);
    const id = await appointmentFor(w, viaChannel, "09:00");
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "operator", ["agenda"]);

    for (const headers of [asRole(w.org, "operator"), bearer(p.key), bearer(person.token)]) {
      expect(await phonesOf(w.org, headers)).toEqual([CHANNEL_PHONE]);
      expect(bodyOf<AppointmentBody>(await oneOf(w.org, headers, id)).customer).toEqual({
        id: viaChannel,
        name: "Synthetic Channel Customer",
        phone: CHANNEL_PHONE,
      });
    }
    // The count of the day does not change, and nothing was written.
    expect((await summaryOf(w.org, asRole(w.org, "operator"), DAY_QUERY)).days).toEqual([
      { date: DAY, total: 1 },
    ]);
    const logged = logLines.join("\n");
    for (const value of [CHANNEL_PHONE, STALE_PHONE]) expect(logged, value).not.toContain(value);
  });

  it("is chosen as the customers module chooses it: the primary channel that has one, then the oldest", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const card = (name: string) => seedCustomer(w.org, { name, phone: null });

    // The oldest channel with a phone, when none is primary.
    const byAge = await card("Synthetic Customer By Age");
    await seedChannel(w.org, byAge, CHANNEL_PHONE, { age: 1 });
    await seedChannel(w.org, byAge, OLDER_CHANNEL_PHONE, { age: 9 });
    // The primary one, though it is the newest.
    const byPrimary = await card("Synthetic Customer By Primary");
    await seedChannel(w.org, byPrimary, OLDER_CHANNEL_PHONE, { age: 9 });
    await seedChannel(w.org, byPrimary, CHANNEL_PHONE, { age: 1, primary: true });
    // A primary channel with no phone, or one of spaces, is passed over.
    const pastEmpty = await card("Synthetic Customer Past Empty");
    await seedChannel(w.org, pastEmpty, null, { age: 9, primary: true, provider: "instagram" });
    await seedChannel(w.org, pastEmpty, "   ", { age: 8, primary: true });
    await seedChannel(w.org, pastEmpty, CHANNEL_PHONE, { age: 1 });
    // Channels with no phone at all: no phone.
    const none = await card("Synthetic Customer No Phone Anywhere");
    await seedChannel(w.org, none, null, { provider: "instagram" });

    await appointmentFor(w, byAge, "09:00");
    await appointmentFor(w, byPrimary, "10:00");
    await appointmentFor(w, pastEmpty, "11:00");
    await appointmentFor(w, none, "12:00");
    expect(await phonesOf(w.org, asRole(w.org, "operator"))).toEqual([
      OLDER_CHANNEL_PHONE,
      CHANNEL_PHONE,
      CHANNEL_PHONE,
      null,
    ]);
  });

  it("the card's own phone comes first; a card's phone of spaces only is none", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const withPhone = await seedCustomer(w.org, { name: "Synthetic Customer With Phone" });
    const blank = await seedCustomer(w.org, { name: "Synthetic Customer Blank", phone: "  " });
    const empty = await seedCustomer(w.org, { name: "Synthetic Customer Empty", phone: "" });
    for (const customerId of [withPhone, blank, empty]) {
      await seedChannel(w.org, customerId, CHANNEL_PHONE);
    }
    await appointmentFor(w, withPhone, "09:00");
    await appointmentFor(w, blank, "10:00");
    await appointmentFor(w, empty, "11:00");
    expect(await phonesOf(w.org, asRole(w.org, "operator"))).toEqual([
      CUSTOMER_PHONE,
      CHANNEL_PHONE,
      CHANNEL_PHONE,
    ]);
  });

  it("is only for a card: what was typed stays what was typed, and a deleted card has no channel to show", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const deleted = await seedCustomer(w.org, {
      name: "Synthetic Deleted Card",
      phone: null,
      deleted: true,
    });
    await seedChannel(w.org, deleted, CHANNEL_PHONE);
    const other = await seedCustomer(w.org, { name: "Synthetic Somebody Else", phone: null });
    await seedChannel(w.org, other, OLDER_CHANNEL_PHONE);

    await appointmentFor(w, null, "09:00");
    await seedAppointment({
      organizationId: w.org,
      calendarId: w.calendar,
      serviceId: w.service,
      professionalId: w.one,
      startAt: sp(DAY, "10:00"),
      customerId: null,
      typedPhone: null,
    });
    await appointmentFor(w, deleted, "11:00");
    const raw = await get(agendaUrl(w.org, `/appointments${DAY_QUERY}`), asRole(w.org, "operator"));
    expect(bodyOf<ListBody>(raw).items.map((item) => item.customer.phone)).toEqual([
      TYPED_PHONE,
      null,
      // A deleted card is no card: what the appointment kept, never its channel's.
      STALE_PHONE,
    ]);
    expect(raw.body).not.toContain(CHANNEL_PHONE);
    expect(raw.body).not.toContain(OLDER_CHANNEL_PHONE);
  });

  it("is never answered to a caller with the role professional_viewer", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "professional_viewer", ["agenda"]);
    await linkProfessional(w.one, person.membershipId);
    const membershipId = await seedLogin(w.org, "professional_viewer");
    const viaChannel = await seedCustomer(w.org, {
      name: "Synthetic Channel Customer",
      phone: null,
    });
    await seedChannel(w.org, viaChannel, CHANNEL_PHONE, { primary: true });
    const id = await appointmentFor(w, viaChannel, "09:00");

    const asPerson = bearer(person.token);
    const asViewer = asRole(w.org, "professional_viewer");
    for (const [headers, link] of [
      [asPerson, person.membershipId],
      [asViewer, membershipId],
    ] as const) {
      await linkProfessional(w.one, link);
      const list = await get(agendaUrl(w.org, `/appointments${DAY_QUERY}`), headers);
      expect(bodyOf<ListBody>(list).items.map((item) => item.customer)).toEqual([
        { id: viaChannel, name: "Synthetic Channel Customer", phone: null },
      ]);
      const one = await oneOf(w.org, headers, id);
      expect(bodyOf<AppointmentBody>(one).customer.phone).toBeNull();
      for (const res of [list, one]) {
        expect(res.body).not.toContain(CHANNEL_PHONE);
        expect(res.body).not.toContain(STALE_PHONE);
      }
    }
  });

  it("never crosses organizations: a channel that names another organization than its customer's is shown to nobody", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld("Example Organization B");
    await seedLogin(mine.org, "operator");
    await seedLogin(theirs.org, "operator", OUTSIDER_LOGIN);
    const myCustomer = await seedCustomer(mine.org, {
      name: "Synthetic Customer Mine",
      phone: null,
    });
    const theirCustomer = await seedCustomer(theirs.org, {
      name: FOREIGN_CUSTOMER_NAME,
      phone: null,
    });
    // A channel row of the other organization that points at this organization's customer.
    await seedChannel(theirs.org, myCustomer, FOREIGN_CHANNEL_PHONE, { primary: true });
    await seedChannel(theirs.org, theirCustomer, FOREIGN_CHANNEL_PHONE);
    await appointmentFor(mine, myCustomer, "09:00");
    await appointmentFor(theirs, theirCustomer, "09:00");

    const mineRaw = await get(
      agendaUrl(mine.org, `/appointments${DAY_QUERY}`),
      asRole(mine.org, "operator"),
    );
    expect(bodyOf<ListBody>(mineRaw).items.map((item) => item.customer.phone)).toEqual([null]);
    expect(mineRaw.body).not.toContain(FOREIGN_CHANNEL_PHONE);
    // Each organization's own channel is its own to read.
    expect(await phonesOf(theirs.org, asLogin(theirs.org, OUTSIDER_LOGIN))).toEqual([
      FOREIGN_CHANNEL_PHONE,
    ]);
    await seedChannel(mine.org, myCustomer, CHANNEL_PHONE);
    expect(await phonesOf(mine.org, asRole(mine.org, "operator"))).toEqual([CHANNEL_PHONE]);
  });

  it("leaves the list in its order, with channels for some of its customers and not for others", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    await seedChannel(w.org, w.customer, CHANNEL_PHONE);
    const viaChannel = await seedCustomer(w.org, {
      name: "Synthetic Channel Customer",
      phone: null,
    });
    await seedChannel(w.org, viaChannel, CHANNEL_PHONE);
    const extra = await seedAppointment({
      organizationId: w.org,
      calendarId: w.calendar,
      serviceId: w.service,
      professionalId: w.two,
      startAt: sp("2027-01-12", "15:00"),
      customerId: viaChannel,
    });
    const list = await listOf(w.org, asRole(w.org, "operator"));
    const expected = weekOf(w);
    expected.splice(2, 0, extra);
    expect(idsOf(list)).toEqual(expected);
    const starts = list.items.map((item) => item.start_at);
    expect(starts).toEqual([...starts].sort());
    // The card that has a phone keeps it; the one that has none gets its channel's.
    expect(list.items.find((item) => item.id === w.a.tueOneCard)!.customer.phone).toBe(
      CUSTOMER_PHONE,
    );
    expect(list.items.find((item) => item.id === extra)!.customer.phone).toBe(CHANNEL_PHONE);
  });
});

// ----- No name where an id belongs -----

describe("no name where an id belongs", () => {
  it("no log line, error, address or audit event carries a name, a phone, an e-mail or a reason", async () => {
    const w = await seedWorld();
    const foreign = await seedWorld("Example Organization B");
    await seedLogin(w.org, "operator");
    await linkProfessional(w.one, await seedLogin(w.org, "professional_viewer"));
    const reception = asRole(w.org, "operator");
    const viewer = asRole(w.org, "professional_viewer");
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "operator", ["agenda"]);
    const other = await partnerOwning(foreign.org);
    // What presenting a partner's person recorded, before any read.
    const auditCount = async () =>
      (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_events`)).rows[0]!.n;
    const recordedBefore = await auditCount();

    const answers: LightMyRequestResponse[] = [];
    const errorsSeen: LightMyRequestResponse[] = [];
    // What goes well, by each kind of caller.
    for (const headers of [reception, viewer, bearer(p.key), bearer(person.token)]) {
      answers.push(
        await get(agendaUrl(w.org, `/appointments${WEEK_QUERY}`), headers),
        await get(agendaUrl(w.org, "/appointments"), headers),
        await get(agendaUrl(w.org, `/summary${MONTH_QUERY}`), headers),
        await oneOf(w.org, headers, w.a.thuOneCancelled),
      );
    }
    // What is refused: another professional's, another organization's, an
    // unknown one, a period and an id out of their format with a name in
    // them, another partner's key, no credentials.
    errorsSeen.push(
      await oneOf(w.org, viewer, w.a.wedTwoCancelled),
      await oneOf(w.org, reception, foreign.a.tueOneCard),
      await oneOf(w.org, reception, newId()),
      await get(
        agendaUrl(w.org, `/appointments?from=${encodeURIComponent(CUSTOMER_NAME)}`),
        reception,
      ),
      await get(
        agendaUrl(w.org, `/summary?from=2027-01-01&to=${encodeURIComponent(TYPED_PHONE)}`),
        reception,
      ),
      await get(agendaUrl(w.org, `/appointments/${encodeURIComponent(TYPED_NAME)}`), reception),
      await get(agendaUrl(w.org, `/appointments${WEEK_QUERY}`), bearer(other.key)),
      await get(agendaUrl(w.org, `/appointments${WEEK_QUERY}`), {}),
    );
    expect(answers.map((res) => res.statusCode)).toEqual(answers.map(() => 200));
    expect(errorsSeen.map((res) => res.statusCode)).toEqual([
      404, 404, 404, 400, 400, 400, 404, 401,
    ]);

    // An answer never carries an e-mail, the team's notes or a professional's contact.
    for (const res of answers) {
      for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);
    }
    // An error carries ids and the names of fields: nothing of anybody.
    for (const res of errorsSeen) {
      for (const value of NEVER_LOGGED) {
        expect(res.body, `${res.statusCode}: ${res.body}`).not.toContain(value);
      }
    }

    // Nothing is recorded by a read, allowed or refused.
    expect(await auditCount()).toBe(recordedBefore);
    const audit = JSON.stringify((await pool.query(`SELECT * FROM audit_events`)).rows);
    for (const value of NEVER_LOGGED) expect(audit, value).not.toContain(value);

    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    // The requests were logged, with their addresses: ids and days.
    expect(logged).toContain(`/agenda/appointments/${w.a.thuOneCancelled}`);
    expect(logged).toContain(WEEK_QUERY);
    // No line carries a name, a phone, an e-mail or a reason: not what the
    // database holds, and not what a bad address was made of.
    for (const value of NEVER_LOGGED) expect(logged, value).not.toContain(value);
    // Nor a key, a key's prefix, a code or a token.
    for (const value of [p.key, p.prefix, other.key, other.prefix, person.code, person.token]) {
      expect(logged).not.toContain(value);
    }
  });
});

// ----- The plan of the period's statement -----

describe("the period's statement on a few thousand rows", () => {
  it("searches an index that ends in the start, never the whole table", async () => {
    // Three businesses, 3,000 appointments each, one every three hours for a year.
    const worlds: World[] = [];
    for (const name of ["A", "B", "C"])
      worlds.push(await seedWorld(`Example Organization ${name}`));
    for (const w of worlds) {
      await pool.query(
        `INSERT INTO appointments
           (id, organization_id, calendar_id, service_id, professional_id, customer_name,
            start_at, end_at, status, source)
         SELECT gen_uuid_v7(), $1::uuid, $2::uuid, $3::uuid,
                CASE WHEN g % 2 = 0 THEN $4::uuid ELSE $5::uuid END,
                'Example bulk customer', t.at, t.at + interval '45 minutes',
                CASE WHEN g % 10 = 0 THEN 'cancelled' ELSE 'scheduled' END, 'manual'
           FROM generate_series(1, 3000) g,
                LATERAL (SELECT timestamptz '2026-06-01 12:00:00+00' + g * interval '3 hours' AS at) t`,
        [w.org, w.calendar, w.service, w.one, w.two],
      );
    }
    for (const table of ["appointments", "calendars", "services", "professionals", "customers"]) {
      await pool.query(`ANALYZE ${table}`);
    }
    const total = (await pool.query(`SELECT count(*)::int AS n FROM appointments`)).rows[0] as {
      n: number;
    };
    expect(total.n).toBe(9000 + 3 * 9);

    const w = worlds[1]!;
    const membershipId = await seedLogin(w.org, "professional_viewer");
    await linkProfessional(w.one, membershipId);
    const frame = await repository.readBusinessFrame(database(), w.org, new Date());
    const planOf = async (statement: ReturnType<typeof repository.periodListStatement>) => {
      const res = await database().execute(sql`EXPLAIN ${statement}`);
      return (res.rows as Array<Record<string, string>>).map((row) => row["QUERY PLAN"]).join("\n");
    };
    const plans = {
      "the list of a week, the whole organization": await planOf(
        repository.periodListStatement(w.org, frame, WEEK, {
          kind: "organization",
          professionalId: null,
        }),
      ),
      "the list of a week, one professional": await planOf(
        repository.periodListStatement(w.org, frame, WEEK, {
          kind: "organization",
          professionalId: w.two,
        }),
      ),
      "the list of a week, a professional's own": await planOf(
        repository.periodListStatement(w.org, frame, WEEK, {
          kind: "own",
          professionalId: w.one,
          membershipId,
        }),
      ),
      "the count of six weeks, the whole organization": await planOf(
        repository.periodSummaryStatement(
          w.org,
          frame,
          { from: "2026-12-28", to: "2027-02-07" },
          { kind: "organization", professionalId: null },
        ),
      ),
    };
    for (const [what, plan] of Object.entries(plans)) {
      console.log(`--- plan: ${what}\n${plan}`);
      expect(plan, what).not.toMatch(/Seq Scan on appointments/);
      expect(plan, what).toMatch(
        /Index Scan using (appointments_calendar_start_idx|appointments_prof_start_idx) on appointments|Bitmap Index Scan on (appointments_calendar_start_idx|appointments_prof_start_idx)/,
      );
      // The search is on the start, not only on whose it is.
      expect(plan, what).toMatch(/Index Cond: .*start_at >= /);
    }

    // And the statement answers what it should: eight a day, one in ten cancelled.
    const list = await listOf(w.org, asRole(w.org, "professional_viewer"));
    expect(list.items.every((item) => item.professional.id === w.one)).toBe(true);
    const whole = await listOf(w.org, bearer((await partnerOwning(w.org)).key));
    const expected = (
      await pool.query(
        `SELECT count(*)::int AS n FROM appointments
          WHERE organization_id = $1 AND status <> 'cancelled'
            AND (start_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2::date AND $3::date`,
        [w.org, WEEK.from, WEEK.to],
      )
    ).rows[0] as { n: number };
    expect(whole.items.length).toBe(expected.n);
    expect(expected.n).toBeGreaterThan(50);
    expect(whole.items.every((item) => item.date >= WEEK.from && item.date <= WEEK.to)).toBe(true);
    const starts = whole.items.map((item) => item.start_at);
    expect(starts).toEqual([...starts].sort());
  });
});

// ----- The calendar of the business -----

describe("the calendar of the business, for the first write", () => {
  const calendarsOf = async (organizationId: string) =>
    (
      await pool.query<{ id: string; name: string; timezone: string; is_active: boolean }>(
        `SELECT id, name, timezone, is_active FROM calendars
          WHERE organization_id = $1 ORDER BY created_at, id`,
        [organizationId],
      )
    ).rows;

  it("is made once, in the organization's time zone, and found from then on", async () => {
    const org = await seedOrganization("Example Organization", "Asia/Tokyo");
    expect(await businessCalendar.findBusinessCalendar(org)).toBeNull();
    const made = await businessCalendar.ensureBusinessCalendar(org);
    expect(made.timezone).toBe("Asia/Tokyo");
    expect(await calendarsOf(org)).toEqual([
      { id: made.id, name: "Agenda", timezone: "Asia/Tokyo", is_active: true },
    ]);
    expect(await businessCalendar.ensureBusinessCalendar(org)).toEqual(made);
    expect(await businessCalendar.findBusinessCalendar(org)).toEqual(made);
    expect(await calendarsOf(org)).toHaveLength(1);
    // Making a calendar is not an event of the audit trail.
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_events`)).rows[0]).toEqual({
      n: 0,
    });
  });

  it("asked several times at once, makes one", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization("Example Organization B");
    const made = await Promise.all([
      ...Array.from({ length: 8 }, () => businessCalendar.ensureBusinessCalendar(org)),
      ...Array.from({ length: 4 }, () => businessCalendar.ensureBusinessCalendar(other)),
    ]);
    expect(new Set(made.slice(0, 8).map((calendar) => calendar.id)).size).toBe(1);
    expect(new Set(made.slice(8).map((calendar) => calendar.id)).size).toBe(1);
    expect(made[0]!.id).not.toBe(made[8]!.id);
    expect(await calendarsOf(org)).toHaveLength(1);
    expect(await calendarsOf(other)).toHaveLength(1);
  });

  it("is the oldest active one when the organization has calendars, and none is made", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization("Example Organization B");
    await seedCalendar(other, { timezone: "Europe/Lisbon", age: 90 });
    await seedCalendar(org, { timezone: "America/New_York", active: false, age: 30 });
    const oldest = await seedCalendar(org, { timezone: "Asia/Tokyo", age: 20 });
    await seedCalendar(org, { timezone: "Europe/Lisbon", age: 10 });
    expect(await businessCalendar.ensureBusinessCalendar(org)).toEqual({
      id: oldest,
      timezone: "Asia/Tokyo",
    });
    expect(await calendarsOf(org)).toHaveLength(3);
  });

  it("an organization with only an inactive calendar gets a new one, and never another organization's", async () => {
    const org = await seedOrganization("Example Organization", SAO_PAULO);
    const other = await seedOrganization("Example Organization B");
    const foreign = await seedCalendar(other, { timezone: "Europe/Lisbon", age: 90 });
    const closed = await seedCalendar(org, { timezone: "Asia/Tokyo", active: false, age: 30 });
    const made = await businessCalendar.ensureBusinessCalendar(org);
    expect(made.id).not.toBe(closed);
    expect(made.id).not.toBe(foreign);
    expect(made.timezone).toBe(SAO_PAULO);
    expect((await calendarsOf(org)).map((calendar) => calendar.is_active)).toEqual([false, true]);
    expect(await calendarsOf(other)).toHaveLength(1);
    // The read of the agenda now takes that calendar's zone: the organization's.
    await seedLogin(org, "operator");
    expect((await listOf(org, asRole(org, "operator"))).timezone).toBe(SAO_PAULO);
  });
});
