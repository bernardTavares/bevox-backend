/**
 * Integration test — what the agenda of an organization does besides reading
 * itself, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/agenda/options                       GET
 *   /api/v1/organizations/{organization_id}/agenda/availability                  GET
 *   /api/v1/organizations/{organization_id}/agenda/appointments                  POST
 *   /api/v1/organizations/{organization_id}/agenda/appointments/{id}/confirm     POST
 *   /api/v1/organizations/{organization_id}/agenda/appointments/{id}/cancel      POST
 *   /api/v1/organizations/{organization_id}/agenda/appointments/{id}/reschedule  POST
 *
 * What it holds:
 *
 *  - who may call, for the six routes: by role and by module, for a Bevox
 *    login, a partner's person and a partner key, each refused before a body
 *    is checked or anything is read. A caller with the role
 *    `professional_viewer` reaches none of the six, the form's options and
 *    the free slots included, and writes nothing;
 *  - one organization never reaches another's: an id of another organization
 *    answers exactly as one that does not exist, in the path and in a body,
 *    and nothing of the other organization is written;
 *  - two people never get the same slot: two bookings, two reschedules, and a
 *    booking against a reschedule, sent at the same time;
 *  - a repeated request never books twice: the same POST sent again, sent
 *    again after Redis forgot it, and sent several times at once;
 *  - a change that changes nothing writes nothing: a confirm of a confirmed
 *    appointment, a cancel of a cancelled one;
 *  - the rule of statuses, over HTTP, status by status: the 409 says the
 *    current status;
 *  - the calendar is the server's to choose: the oldest active one, made by
 *    the first booking of an organization that has none, once, also when two
 *    first bookings arrive together; a read never makes it;
 *  - the free slots: in the business's time, without the ones that already
 *    started, a line a day;
 *  - a customer's card that is deleted is refused as one that does not exist;
 *  - the answer of a reschedule is the new appointment, naming the one it
 *    replaced;
 *  - every write is recorded with its author, in ids and codes only, and no
 *    log line, event, error or address carries a name, a phone, an e-mail or
 *    the reason of a cancellation.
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
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/agenda-write-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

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
const WRITERS: readonly Role[] = ["operator", "admin", "owner"];

// Synthetic content: what must never reach a log line, an error or an audit event.
// The phones have an area code that does not exist.
const SERVICE_NAME = "Synthetic Haircut Deluxe";
const OTHER_SERVICE_NAME = "synthetic beard trim";
const INACTIVE_SERVICE_NAME = "Synthetic Retired Service";
const PROFESSIONAL_NAME = "Test Professional Quartz";
const OTHER_PROFESSIONAL_NAME = "test professional basalt";
const PROFESSIONAL_EMAIL = "professional.quartz@example.com";
const PROFESSIONAL_PHONE = "+5500000000001";
const CUSTOMER_NAME = "Synthetic Customer Amber";
const CUSTOMER_PHONE = "+5500000000002";
const CUSTOMER_EMAIL = "customer.amber@example.com";
const CUSTOMER_NOTES = "Synthetic internal note about amber";
const TYPED_NAME = "Synthetic Walk-in Cobalt";
const TYPED_PHONE = "+5500000000003";
const CANCEL_REASON = "Synthetic reason the customer gave";
const OTHER_REASON = "Synthetic second reason nobody keeps";
const FOREIGN_CUSTOMER_NAME = "Synthetic Foreign Customer Ember";
const FOREIGN_SERVICE_NAME = "Synthetic Foreign Service Fjord";
const FOREIGN_PROFESSIONAL_NAME = "Test Foreign Professional Garnet";
const NEVER_LOGGED = [
  SERVICE_NAME,
  OTHER_SERVICE_NAME,
  INACTIVE_SERVICE_NAME,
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
  CANCEL_REASON,
  OTHER_REASON,
  FOREIGN_CUSTOMER_NAME,
  FOREIGN_SERVICE_NAME,
  FOREIGN_PROFESSIONAL_NAME,
];
/** What no answer of the agenda carries, for any caller. */
const NEVER_ANSWERED = [PROFESSIONAL_EMAIL, PROFESSIONAL_PHONE, CUSTOMER_EMAIL, CUSTOMER_NOTES];

const SAO_PAULO = "America/Sao_Paulo";
// The days the cases book on: a Tuesday and the days after it, all in the future.
const TUE = "2027-01-12";
const WED = "2027-01-13";
const THU = "2027-01-14";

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
interface OptionsBody {
  timezone: string;
  today: string;
  services: AppointmentBody["service"][];
  professionals: AppointmentBody["professional"][];
}
interface AvailabilityBody {
  days: Array<{
    date: string;
    slots: Array<{
      start_time: string;
      end_time: string;
      professionals: Array<{ id: string; name: string }>;
    }>;
  }>;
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
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  const table = await import("@/modules/agenda/route-table.js");
  // The six that are not a read of the agenda; the three reads have their own file.
  routes = table.AGENDA_ROUTES.filter((route) => labelOf(route) in MINIMUM);
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  vi.useRealTimers();
  await pool.query(`DELETE FROM google_sync_outbox`);
  await pool.query(`DELETE FROM waitlist_match_outbox`);
  await pool.query(`DELETE FROM appointments`);
  await pool.query(`DELETE FROM customer_channels`);
  await pool.query(`DELETE FROM customers`);
  await pool.query(`DELETE FROM professional_schedule_overrides`);
  await pool.query(`DELETE FROM professional_schedules`);
  await pool.query(`DELETE FROM professional_services`);
  await pool.query(`DELETE FROM professionals`);
  await pool.query(`DELETE FROM services`);
  await pool.query(`DELETE FROM calendars`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`UPDATE organizations SET partner_id = NULL, status = 'active'`);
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

/** A service of one hour. */
async function seedService(
  organizationId: string,
  over: { name?: string; price?: string | null; active?: boolean; room?: number } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services
       (id, organization_id, name, duration_minutes, price_amount, currency, is_active, max_concurrent)
     VALUES ($1,$2,$3,60,$4::numeric,'BRL',$5,$6)`,
    [
      id,
      organizationId,
      over.name ?? SERVICE_NAME,
      over.price === undefined ? "90.00" : over.price,
      over.active ?? true,
      over.room ?? 1,
    ],
  );
  return id;
}

/**
 * A professional that works every day from 08:00 to 22:00, with a contact no
 * answer of the agenda may carry.
 */
async function seedProfessional(
  organizationId: string,
  over: {
    name?: string;
    membershipId?: string | null;
    active?: boolean;
    bookable?: boolean;
    services?: string[];
  } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals
       (id, organization_id, name, email, phone, role_type, membership_id, is_active, is_bookable)
     VALUES ($1,$2,$3,$4,$5,'provider',$6,$7,$8)`,
    [
      id,
      organizationId,
      over.name ?? PROFESSIONAL_NAME,
      PROFESSIONAL_EMAIL,
      PROFESSIONAL_PHONE,
      over.membershipId ?? null,
      over.active ?? true,
      over.bookable ?? true,
    ],
  );
  for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,'08:00','22:00')`,
      [newId(), organizationId, id, dayOfWeek],
    );
  }
  for (const serviceId of over.services ?? []) {
    await pool.query(
      `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
       VALUES ($1,$2,$3,$4)`,
      [newId(), organizationId, id, serviceId],
    );
  }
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

type Status = "scheduled" | "confirmed" | "cancelled" | "completed" | "no_show";
const STATUSES: readonly Status[] = ["scheduled", "confirmed", "cancelled", "completed", "no_show"];

interface AppointmentSeed {
  organizationId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
  /** The instant it starts, as ISO text with its offset. */
  startAt: string;
  status?: Status;
  customerId?: string | null;
  reason?: string | null;
}

/** An appointment of one hour written straight to the table, as a booking leaves it. */
async function seedAppointment(seed: AppointmentSeed): Promise<string> {
  const id = newId();
  const status = seed.status ?? "scheduled";
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_id,
        customer_name, customer_phone, start_at, end_at, status, source,
        cancellation_reason, cancelled_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz, $9::timestamptz + interval '60 minutes',
             $10, 'manual', $11, CASE WHEN $10 = 'cancelled' THEN now() ELSE NULL END)`,
    [
      id,
      seed.organizationId,
      seed.calendarId,
      seed.serviceId,
      seed.professionalId,
      seed.customerId ?? null,
      seed.customerId ? null : TYPED_NAME,
      seed.customerId ? null : TYPED_PHONE,
      seed.startAt,
      status,
      seed.reason ?? (status === "cancelled" ? CANCEL_REASON : null),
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
  /** Null when the organization was made without a calendar. */
  calendar: string | null;
  service: string;
  /** Two professionals that take the service; by name, the second comes first. */
  one: string;
  two: string;
  customer: string;
}

/**
 * A business with a service of one hour, two professionals that take it and
 * work every day from 08:00 to 22:00, and a customer's card.
 */
async function seedWorld(
  over: { name?: string; timezone?: string; calendar?: boolean } = {},
): Promise<World> {
  const org = await seedOrganization(over.name ?? "Example Organization", over.timezone);
  const calendar =
    over.calendar === false
      ? null
      : await seedCalendar(org, over.timezone === undefined ? {} : { timezone: over.timezone });
  const service = await seedService(org);
  const one = await seedProfessional(org, { services: [service] });
  const two = await seedProfessional(org, { name: OTHER_PROFESSIONAL_NAME, services: [service] });
  const customer = await seedCustomer(org);
  return { org, calendar, service, one, two, customer };
}

interface AuditEvent {
  action: string;
  entity_type: string;
  entity_id: string | null;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

/**
 * The events of the agenda's writes in an organization, one transaction after
 * the other. The events of one transaction share their time: the action and
 * the appointment settle their order.
 */
async function auditOf(organizationId: string): Promise<AuditEvent[]> {
  const res = await pool.query<AuditEvent>(
    `SELECT action, entity_type, entity_id, actor_type, actor_id, reason_text,
            before_json, after_json
       FROM audit_events
      WHERE organization_id = $1 AND entity_type = 'appointment'
      ORDER BY created_at, action, entity_id`,
    [organizationId],
  );
  return res.rows;
}

interface StoredAppointment {
  id: string;
  organization_id: string;
  calendar_id: string;
  service_id: string;
  professional_id: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  status: string;
  source: string;
  cancellation_reason: string | null;
  idempotency_key: string | null;
  local_start: string;
}

/** The appointments of an organization as stored, by start; the start on São Paulo's clock. */
async function storedOf(organizationId: string): Promise<StoredAppointment[]> {
  const res = await pool.query<StoredAppointment>(
    `SELECT id, organization_id, calendar_id, service_id, professional_id, customer_id,
            customer_name, customer_phone, status, source, cancellation_reason, idempotency_key,
            to_char(start_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD HH24:MI') AS local_start
       FROM appointments
      WHERE organization_id = $1
      ORDER BY start_at, id`,
    [organizationId],
  );
  return res.rows;
}

/**
 * Everything a route of the agenda could have changed, in every organization:
 * the tables of the agenda, the two queues a booking feeds and the trail of
 * the appointments.
 */
async function written(): Promise<string> {
  const tables = [
    "appointments",
    "calendars",
    "customers",
    "professionals",
    "services",
    "google_sync_outbox",
    "waitlist_match_outbox",
  ];
  const out: unknown[] = [];
  for (const table of tables) {
    const res = await pool.query(`SELECT t::text AS row FROM ${table} t ORDER BY id`);
    out.push(res.rows);
  }
  out.push(
    (
      await pool.query(
        `SELECT count(*)::int AS n FROM audit_events WHERE entity_type = 'appointment'`,
      )
    ).rows,
  );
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

let keys = 0;
/** A new `Idempotency-Key`: every write of a case is its own request unless the case repeats one. */
const idem = () => ({ "idempotency-key": `test-agenda-${Date.now()}-${++keys}` });

type Headers = Record<string, string>;

function get(url: string, headers: Headers): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers });
}

/** A POST with a key of its own, unless the headers already carry one. */
function post(url: string, headers: Headers, payload?: unknown): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url,
    headers: { ...idem(), ...headers },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** A POST exactly as given: no key is added. */
function rawPost(
  url: string,
  headers: Headers,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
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

/** An answer with its ids taken out, so two refusals can be compared. */
const shapeOf = (res: LightMyRequestResponse, ...ids: string[]) =>
  ids.reduce(
    (text, id) => text.replaceAll(id, "<id>"),
    JSON.stringify({ status: res.statusCode, error: errorOf(res) }),
  );

const optionsOf = async (organizationId: string, headers: Headers) =>
  bodyOf<OptionsBody>(await get(agendaUrl(organizationId, "/options"), headers));
const availabilityUrl = (organizationId: string, serviceId: string, from: string, to = from) =>
  agendaUrl(organizationId, `/availability?service_id=${serviceId}&from=${from}&to=${to}`);
const availabilityOf = async (
  organizationId: string,
  headers: Headers,
  serviceId: string,
  from: string,
  to = from,
) =>
  bodyOf<AvailabilityBody>(
    await get(availabilityUrl(organizationId, serviceId, from, to), headers),
  );
const startsOf = (day: AvailabilityBody["days"][number] | undefined) =>
  (day?.slots ?? []).map((slot) => slot.start_time);

const book = (organizationId: string, headers: Headers, payload: unknown) =>
  post(agendaUrl(organizationId, "/appointments"), headers, payload);
const act = (
  organizationId: string,
  headers: Headers,
  id: string,
  verb: "confirm" | "cancel" | "reschedule",
  payload?: unknown,
) => post(agendaUrl(organizationId, `/appointments/${id}/${verb}`), headers, payload);
const oneOf = async (organizationId: string, headers: Headers, id: string) =>
  bodyOf<AppointmentBody>(await get(agendaUrl(organizationId, `/appointments/${id}`), headers));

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
  const grant = await rawPost("/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: externalId, name: "Test Person", role },
    modules,
    delivery: "direct",
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await rawPost("/api/v1/embed/grants/redeem", bearer(EMBED_SERVICE_SECRET), {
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
    membershipId: row.rows[0]!.membership_id,
  };
}

const labelOf = (route: Pick<Route, "method" | "path">) => `${route.method} /agenda${route.path}`;

/**
 * The minimum role of each of the six, written here and not read from the
 * table: a table that asked less of a route would otherwise be believed.
 */
const MINIMUM: Record<string, Role> = {
  "GET /agenda/options": "operator",
  "GET /agenda/availability": "operator",
  "POST /agenda/appointments": "operator",
  "POST /agenda/appointments/:id/confirm": "operator",
  "POST /agenda/appointments/:id/cancel": "operator",
  "POST /agenda/appointments/:id/reschedule": "operator",
};

interface Call {
  method: "GET" | "POST";
  url: string;
  payload?: unknown;
}

/** A request the route takes, for an appointment and a slot of the organization. */
function sample(route: Route, w: World, appointmentId: string, time = "15:00"): Call {
  const url = agendaUrl(w.org, route.path.replace(":id", appointmentId));
  switch (route.path) {
    case "/options":
      return { method: "GET", url };
    case "/availability":
      return { method: "GET", url: availabilityUrl(w.org, w.service, TUE, WED) };
    case "/appointments":
      return {
        method: "POST",
        url,
        payload: { service_id: w.service, date: WED, start_time: time, customer_id: w.customer },
      };
    case "/appointments/:id/reschedule":
      return { method: "POST", url, payload: { date: THU, start_time: time } };
    case "/appointments/:id/cancel":
      return { method: "POST", url, payload: { reason: CANCEL_REASON } };
    default:
      return { method: "POST", url };
  }
}

/**
 * The same route asked in a way no handler would take: a path id that is no
 * UUID, a body that is all wrong, no period. A caller the guards refuse must
 * get its refusal all the same: nothing of the request was looked at.
 */
function garbage(route: Route, w: World): Call {
  const url = agendaUrl(w.org, route.path.replace(":id", "not-a-uuid"));
  if (route.method === "GET") {
    return { method: "GET", url: `${url}?service_id=nobody&from=nonsense` };
  }
  return { method: "POST", url, payload: { nonsense: TYPED_NAME, customer_name: 3 } };
}

/** Sends a call: a POST gets a key of its own. */
function send(call: Call, headers: Headers): Promise<LightMyRequestResponse> {
  return call.method === "GET" ? get(call.url, headers) : post(call.url, headers, call.payload);
}

/** A scheduled appointment of the organization's first professional, on Tuesday at 09:00. */
async function seedOne(w: World, over: Partial<AppointmentSeed> = {}): Promise<string> {
  return seedAppointment({
    organizationId: w.org,
    calendarId: w.calendar!,
    serviceId: w.service,
    professionalId: w.one,
    startAt: sp(TUE, "09:00"),
    customerId: w.customer,
    ...over,
  });
}

// ----- The table -----

describe("the table these cases walk", () => {
  it("has the six routes that are not a read, and every one has its minimum written in this file", () => {
    expect(routes.map(labelOf)).toEqual(Object.keys(MINIMUM));
    for (const route of routes) {
      expect(route.minimum, labelOf(route)).toBe(MINIMUM[labelOf(route)]);
      expect(route.write, labelOf(route)).toBe(route.method === "POST");
    }
  });
});

// ----- A Bevox login -----

describe("a Bevox login, by its role", () => {
  for (const role of WRITERS) {
    it(`a ${role} books, confirms, reschedules and cancels, and reads what the form needs`, async () => {
      const w = await seedWorld();
      const membershipId = await seedLogin(w.org, role);
      const headers = asRole(w.org, role);

      expect((await optionsOf(w.org, headers)).services.map((s) => s.id)).toEqual([w.service]);
      const free = await availabilityOf(w.org, headers, w.service, TUE);
      expect(startsOf(free.days[0])).toContain("09:00");

      const booked = bodyOf<AppointmentBody>(
        await book(w.org, headers, {
          service_id: w.service,
          professional_id: w.one,
          date: TUE,
          start_time: "09:00",
          customer_id: w.customer,
        }),
        201,
      );
      expect(booked).toMatchObject({ status: "scheduled", source: "manual", replaces: null });
      const confirmed = bodyOf<AppointmentBody>(await act(w.org, headers, booked.id, "confirm"));
      expect(confirmed).toMatchObject({ id: booked.id, status: "confirmed" });
      const moved = bodyOf<AppointmentBody>(
        await act(w.org, headers, booked.id, "reschedule", { date: WED, start_time: "10:00" }),
      );
      expect(moved).toMatchObject({ status: "scheduled", date: WED, replaces: booked.id });
      const cancelled = bodyOf<AppointmentBody>(
        await act(w.org, headers, moved.id, "cancel", { reason: CANCEL_REASON }),
      );
      expect(cancelled).toMatchObject({
        id: moved.id,
        status: "cancelled",
        cancellation_reason: CANCEL_REASON,
      });

      // Every write by the login's own membership.
      const events = await auditOf(w.org);
      expect(events.map((e) => e.action)).toEqual([
        "appointment.created",
        "appointment.confirmed",
        "appointment.created",
        "appointment.rescheduled",
        "appointment.cancelled",
      ]);
      for (const event of events) {
        expect(event).toMatchObject({ actor_type: "user", actor_id: membershipId });
      }
    });
  }

  it("a professional_viewer reaches none of the six, whatever is asked, and nothing is written", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "professional_viewer");
    // Linked, and asking about an appointment that is its own professional's.
    await linkProfessional(w.one, membershipId);
    const own = await seedOne(w);
    const headers = asRole(w.org, "professional_viewer");
    const before = await written();

    for (const route of routes) {
      for (const call of [sample(route, w, own), sample(route, w, newId()), garbage(route, w)]) {
        const res = await send(call, headers);
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res), labelOf(route)).toMatchObject({
          code: "FORBIDDEN",
          details: { required_role: "operator" },
        });
        for (const value of [...NEVER_LOGGED]) expect(res.body, value).not.toContain(value);
      }
    }
    expect(await written()).toBe(before);
    // It still reads its own agenda.
    expect((await oneOf(w.org, headers, own)).customer.phone).toBeNull();
  });

  it("a professional_viewer is refused for its role before the missing key of a write is noticed", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "professional_viewer");
    await seedLogin(w.org, "operator");
    const id = await seedOne(w);
    for (const route of routes.filter((r) => r.write)) {
      const call = sample(route, w, id);
      const refused = await rawPost(call.url, asRole(w.org, "professional_viewer"), call.payload);
      expect(refused.statusCode, labelOf(route)).toBe(403);
      // Whoever may write is asked for the key, and nothing runs without it.
      const before = await written();
      const keyless = await rawPost(call.url, asRole(w.org, "operator"), call.payload);
      expect(keyless.statusCode, labelOf(route)).toBe(400);
      expect(errorOf(keyless)).toMatchObject({
        code: "INVALID_INPUT",
        details: { header: "Idempotency-Key" },
      });
      expect(await written()).toBe(before);
    }
  });

  it("a role lowered between two requests stops writing on the next one", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    expect((await act(w.org, headers, id, "confirm")).statusCode).toBe(200);

    await setMemberRole(pool, membershipId, "professional_viewer");
    const before = await written();
    for (const route of routes) {
      const res = await send(sample(route, w, id), headers);
      expect(res.statusCode, labelOf(route)).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: "operator" });
    }
    expect(await written()).toBe(before);
  });

  it("401 without credentials, on every route", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
    const before = await written();
    for (const route of routes) {
      for (const call of [sample(route, w, id), garbage(route, w)]) {
        const res = await send(call, {});
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(401);
      }
    }
    expect(await written()).toBe(before);
  });

  it("a login with no membership in the organization gets 403 on every route, whatever is asked", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
    const elsewhere = await seedOrganization("Example Organization B");
    // An owner, but of another organization.
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const before = await written();
    for (const route of routes) {
      for (const call of [sample(route, w, id), sample(route, w, newId()), garbage(route, w)]) {
        const res = await send(call, asLogin(w.org, OUTSIDER_LOGIN));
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
    const id = await seedOne(w);
    const membershipId = await seedLogin(w.org, "owner");
    const before = await written();
    for (const status of ["disabled", "invited"]) {
      await pool.query(`UPDATE memberships SET status = $1::user_status WHERE id = $2`, [
        status,
        membershipId,
      ]);
      for (const route of routes) {
        const res = await send(sample(route, w, id), asRole(w.org, "owner"));
        expect(res.statusCode, `${status} ${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toBeUndefined();
      }
    }
    expect(await written()).toBe(before);
  });

  it("a disabled organization takes no write and gives no read", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
    await seedLogin(w.org, "owner");
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [w.org]);
    const before = await written();
    for (const route of routes) {
      const res = await send(sample(route, w, id), asRole(w.org, "owner"));
      expect(res.statusCode, labelOf(route)).toBe(403);
      expect(errorOf(res).code, labelOf(route)).toBe("ORGANIZATION_DISABLED");
    }
    expect(await written()).toBe(before);
  });
});

describe("a Bevox login, by its modules", () => {
  for (const role of ["owner", "operator"] as const) {
    it(`a ${role} without the agenda module gets 403 on every route, before anything is looked at`, async () => {
      const w = await seedWorld();
      const id = await seedOne(w);
      const membershipId = await seedLogin(w.org, role);
      await setMemberAdjustments(pool, membershipId, { remove_modules: ["agenda"] });
      const before = await written();
      for (const route of routes) {
        for (const call of [sample(route, w, id), garbage(route, w)]) {
          const res = await send(call, asRole(w.org, role));
          expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
          expect(errorOf(res), labelOf(route)).toMatchObject({ code: "FORBIDDEN" });
          expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
        }
      }
      expect(await written()).toBe(before);
    });
  }

  it("the agenda alone is enough for the form: neither the services nor the professionals nor the customers module is asked", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "operator");
    await setMemberAdjustments(pool, membershipId, {
      remove_modules: ["services", "professionals", "customers"],
    });
    const headers = asRole(w.org, "operator");
    const options = await optionsOf(w.org, headers);
    expect(options.services).toHaveLength(1);
    expect(options.professionals).toHaveLength(2);
    expect(startsOf((await availabilityOf(w.org, headers, w.service, TUE)).days[0])).toHaveLength(
      14,
    );
    // Without the customers module the person types a name, and no card is made.
    const cards = await pool.query(`SELECT count(*)::int AS n FROM customers`);
    const booked = bodyOf<AppointmentBody>(
      await book(w.org, headers, {
        service_id: w.service,
        date: TUE,
        start_time: "09:00",
        customer_name: TYPED_NAME,
        customer_phone: TYPED_PHONE,
      }),
      201,
    );
    expect(booked.customer).toEqual({ id: null, name: TYPED_NAME, phone: TYPED_PHONE });
    expect((await pool.query(`SELECT count(*)::int AS n FROM customers`)).rows).toEqual(cards.rows);
  });

  it("an access profile the organization made gives the routes only once it holds the module", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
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
      const res = await send(sample(route, w, id), asRole(w.org, "operator"));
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
    expect((await act(w.org, asRole(w.org, "operator"), id, "confirm")).statusCode).toBe(200);
  });
});

// ----- A partner's person -----

describe("a partner's person", () => {
  it("without agenda among its modules gets 403 on every route", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "owner", ["services", "customers", "faq"]);
    const before = await written();
    for (const route of routes) {
      for (const call of [sample(route, w, id), garbage(route, w)]) {
        const res = await send(call, bearer(person.token));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
      }
    }
    expect(await written()).toBe(before);
  });

  it("an operator with agenda books, confirms, reschedules and cancels, recorded as the partner's person", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "operator", ["agenda"]);
    const token = bearer(person.token);

    expect((await optionsOf(w.org, token)).professionals).toHaveLength(2);
    expect(startsOf((await availabilityOf(w.org, token, w.service, TUE)).days[0])).toContain(
      "09:00",
    );
    const booked = bodyOf<AppointmentBody>(
      await book(w.org, token, {
        service_id: w.service,
        date: TUE,
        start_time: "09:00",
        customer_id: w.customer,
      }),
      201,
    );
    expect(booked.customer).toEqual({ id: w.customer, name: CUSTOMER_NAME, phone: CUSTOMER_PHONE });
    expect((await act(w.org, token, booked.id, "confirm")).statusCode).toBe(200);
    const moved = bodyOf<AppointmentBody>(
      await act(w.org, token, booked.id, "reschedule", { date: WED, start_time: "10:00" }),
    );
    expect(moved.replaces).toBe(booked.id);
    expect((await act(w.org, token, moved.id, "cancel")).statusCode).toBe(200);

    const events = await auditOf(w.org);
    expect(events).toHaveLength(5);
    for (const event of events) {
      expect(event).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
      expect(event.after_json).toMatchObject({ partner_person_id: person.personId });
    }
  });

  it("a professional_viewer reaches none of the six, and nothing is written", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const person = await personOf(p, w.org, "professional_viewer", ["agenda"]);
    await linkProfessional(w.one, person.membershipId);
    const own = await seedOne(w);
    const before = await written();
    for (const route of routes) {
      for (const call of [sample(route, w, own), garbage(route, w)]) {
        const res = await send(call, bearer(person.token));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: "operator" });
      }
    }
    expect(await written()).toBe(before);
  });

  it("a partner cannot ask for more than is stored, and what it asks for less counts", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const id = await seedOne(w);

    // Stored as a professional; the partner now presents the same person as an owner.
    const viewer = await personOf(p, w.org, "professional_viewer", ["agenda"], "person-a");
    const raised = await personOf(p, w.org, "owner", ["agenda"], "person-a");
    expect(raised.membershipId).toBe(viewer.membershipId);
    // Stored as an operator; the partner presents the person as a professional.
    await personOf(p, w.org, "operator", ["agenda"], "person-b");
    const lowered = await personOf(p, w.org, "professional_viewer", ["agenda"], "person-b");

    const before = await written();
    for (const token of [raised.token, lowered.token]) {
      for (const route of routes) {
        const res = await send(sample(route, w, id), bearer(token));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
        expect(errorOf(res).details, labelOf(route)).toEqual({ required_role: "operator" });
      }
    }
    expect(await written()).toBe(before);
  });

  it("is refused on the next request once its stored access loses the module, whatever its token says", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const id = await seedOne(w);
    const person = await personOf(p, w.org, "admin", ["agenda"]);
    expect((await act(w.org, bearer(person.token), id, "confirm")).statusCode).toBe(200);
    await setMemberAdjustments(pool, person.membershipId, { remove_modules: ["agenda"] });
    const before = await written();
    for (const route of routes) {
      const res = await send(sample(route, w, id), bearer(person.token));
      expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, labelOf(route)).toEqual({ module: "agenda" });
    }
    expect(await written()).toBe(before);
  });
});

// ----- A partner key -----

describe("a partner key", () => {
  it("reaches the six in an organization of its own, recorded with the key's prefix and never the key", async () => {
    const w = await seedWorld();
    const p = await partnerOwning(w.org);
    const key = bearer(p.key);

    expect((await optionsOf(w.org, key)).services).toHaveLength(1);
    expect((await availabilityOf(w.org, key, w.service, TUE)).days).toHaveLength(1);
    const booked = bodyOf<AppointmentBody>(
      await book(w.org, key, {
        service_id: w.service,
        date: TUE,
        start_time: "09:00",
        customer_name: TYPED_NAME,
      }),
      201,
    );
    expect(booked.customer).toEqual({ id: null, name: TYPED_NAME, phone: null });
    expect((await act(w.org, key, booked.id, "confirm")).statusCode).toBe(200);
    const moved = bodyOf<AppointmentBody>(
      await act(w.org, key, booked.id, "reschedule", { date: WED, start_time: "10:00" }),
    );
    expect((await act(w.org, key, moved.id, "cancel")).statusCode).toBe(200);

    const events = await auditOf(w.org);
    expect(events).toHaveLength(5);
    for (const event of events) {
      expect(event).toMatchObject({ actor_type: "partner", actor_id: p.partnerId });
      expect(event.after_json).toMatchObject({ credential_prefix: p.prefix });
    }
    expect(JSON.stringify(events)).not.toContain(p.key);
    expect(logLines.join("\n")).not.toContain(p.key);
  });

  it("another partner's key gets 404 on every route, and writes nothing", async () => {
    const w = await seedWorld();
    const id = await seedOne(w);
    await partnerOwning(w.org);
    const other = await partnerOwning(await seedOrganization("Example Organization B"));
    const before = await written();
    for (const route of routes) {
      for (const call of [sample(route, w, id), garbage(route, w)]) {
        const res = await send(call, bearer(other.key));
        expect(res.statusCode, `${labelOf(route)}: ${res.body}`).toBe(404);
        expect(errorOf(res).code).toBe("NOT_FOUND");
      }
    }
    expect(await written()).toBe(before);
  });
});

// ----- One organization never reaches another's -----

describe("an id of another organization answers as one that does not exist", () => {
  it("an appointment in the path: the same 404 on the three writes, and the other organization's is left untouched", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");
    for (const status of ["scheduled", "confirmed"] as const) {
      const foreign = await seedOne(theirs, { status, startAt: sp(TUE, "11:00") });
      const before = await written();
      for (const verb of ["confirm", "cancel", "reschedule"] as const) {
        const payload = verb === "reschedule" ? { date: WED, start_time: "10:00" } : undefined;
        const unknownId = newId();
        const other = await act(mine.org, headers, foreign, verb, payload);
        const unknown = await act(mine.org, headers, unknownId, verb, payload);
        expect(other.statusCode, `${verb}: ${other.body}`).toBe(404);
        expect(errorOf(other)).toMatchObject({
          code: "NOT_FOUND",
          details: { resource: "Appointment", id: foreign },
        });
        expect(shapeOf(other, foreign), verb).toBe(shapeOf(unknown, unknownId));
      }
      expect(await written()).toBe(before);
      await pool.query(`DELETE FROM appointments WHERE id = $1`, [foreign]);
    }
  });

  it("a service in a body or in the address: 404, the same as one that does not exist or is inactive", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    const retired = await seedService(mine.org, { name: INACTIVE_SERVICE_NAME, active: false });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");
    const unknownId = newId();
    const before = await written();

    const bookWith = (serviceId: string) =>
      book(mine.org, headers, {
        service_id: serviceId,
        date: TUE,
        start_time: "09:00",
        customer_id: mine.customer,
      });
    const unknown = await bookWith(unknownId);
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(errorOf(unknown)).toMatchObject({
      code: "NOT_FOUND",
      details: { resource: "Service", id: unknownId },
    });
    for (const serviceId of [theirs.service, retired]) {
      const res = await bookWith(serviceId);
      expect(shapeOf(res, serviceId)).toBe(shapeOf(unknown, unknownId));
    }

    const unknownSlots = await get(availabilityUrl(mine.org, unknownId, TUE), headers);
    expect(unknownSlots.statusCode, unknownSlots.body).toBe(404);
    for (const serviceId of [theirs.service, retired]) {
      const res = await get(availabilityUrl(mine.org, serviceId, TUE), headers);
      expect(shapeOf(res, serviceId)).toBe(shapeOf(unknownSlots, unknownId));
    }
    expect(await written()).toBe(before);
  });

  it("a customer's card in a body: 404 for another organization's, for a deleted one and for one that does not exist, all the same", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    const theirCustomer = await seedCustomer(theirs.org, { name: FOREIGN_CUSTOMER_NAME });
    const deleted = await seedCustomer(mine.org, { deleted: true });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");
    const before = await written();

    const bookFor = (customerId: string) =>
      book(mine.org, headers, {
        service_id: mine.service,
        date: TUE,
        start_time: "09:00",
        customer_id: customerId,
      });
    const unknownId = newId();
    const unknown = await bookFor(unknownId);
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(errorOf(unknown)).toMatchObject({
      code: "NOT_FOUND",
      details: { resource: "Customer", id: unknownId },
    });
    for (const customerId of [theirCustomer, deleted]) {
      const res = await bookFor(customerId);
      expect(shapeOf(res, customerId)).toBe(shapeOf(unknown, unknownId));
      expect(res.body).not.toContain(FOREIGN_CUSTOMER_NAME);
      expect(res.body).not.toContain(CUSTOMER_NAME);
    }
    expect(await written()).toBe(before);
    // The slot was never taken: the organization's own customer books it.
    expect((await bookFor(mine.customer)).statusCode).toBe(201);
  });

  it("a professional in a body: the slot conflict, the same as one that does not exist, for a booking and for a reschedule", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");
    const id = await seedOne(mine);
    const before = await written();
    const unknownId = newId();

    const bookWith = (professionalId: string) =>
      book(mine.org, headers, {
        service_id: mine.service,
        professional_id: professionalId,
        date: WED,
        start_time: "09:00",
        customer_id: mine.customer,
      });
    const unknown = await bookWith(unknownId);
    expect(unknown.statusCode, unknown.body).toBe(409);
    // Nobody took the slot: a professional nobody has offers nothing.
    expect(errorOf(unknown)).toMatchObject({
      code: "CONFLICT",
      details: { reason: "slot_not_offered" },
    });
    expect(shapeOf(await bookWith(theirs.one), theirs.one)).toBe(shapeOf(unknown, unknownId));

    const moveTo = (professionalId: string) =>
      act(mine.org, headers, id, "reschedule", {
        date: WED,
        start_time: "09:00",
        professional_id: professionalId,
      });
    const unknownMove = await moveTo(unknownId);
    expect(unknownMove.statusCode, unknownMove.body).toBe(409);
    expect(errorOf(unknownMove)).toMatchObject({
      code: "CONFLICT",
      details: { reason: "slot_not_offered", appointment_id: id },
    });
    expect(shapeOf(await moveTo(theirs.one), theirs.one)).toBe(shapeOf(unknownMove, unknownId));
    expect(await written()).toBe(before);
  });

  it("the form offers only the organization's own services and professionals, and its slots count only its own appointments", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    await pool.query(`UPDATE services SET name = $1 WHERE id = $2`, [
      FOREIGN_SERVICE_NAME,
      theirs.service,
    ]);
    await pool.query(`UPDATE professionals SET name = $1 WHERE organization_id = $2`, [
      FOREIGN_PROFESSIONAL_NAME,
      theirs.org,
    ]);
    // The other organization is full on Tuesday at 09:00.
    await seedOne(theirs);
    await seedOne(theirs, { professionalId: theirs.two });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");

    const options = await optionsOf(mine.org, headers);
    expect(options.services.map((s) => s.id)).toEqual([mine.service]);
    expect(options.professionals.map((p) => p.id).sort()).toEqual([mine.one, mine.two].sort());
    const free = await get(availabilityUrl(mine.org, mine.service, TUE), headers);
    expect(free.body).not.toContain(FOREIGN_PROFESSIONAL_NAME);
    const nine = bodyOf<AvailabilityBody>(free).days[0]!.slots.find(
      (s) => s.start_time === "09:00",
    );
    expect(nine?.professionals.map((p) => p.id).sort()).toEqual([mine.one, mine.two].sort());
  });

  it("an appointment that points at another organization's service is written by nobody", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    await seedLogin(mine.org, "owner");
    const headers = asRole(mine.org, "owner");
    const crossed = await seedOne(mine, { serviceId: theirs.service });
    const before = await written();
    for (const verb of ["confirm", "cancel", "reschedule"] as const) {
      const res = await act(
        mine.org,
        headers,
        crossed,
        verb,
        verb === "reschedule" ? { date: WED, start_time: "10:00" } : undefined,
      );
      expect(res.statusCode, `${verb}: ${res.body}`).toBe(404);
    }
    expect(await written()).toBe(before);
  });

  it("a key one organization used answers nothing in another", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld({ name: "Example Organization B" });
    await seedLogin(mine.org, "owner");
    await seedLogin(theirs.org, "owner", OUTSIDER_LOGIN);
    const key = idem();
    const payload = (w: World) => ({
      service_id: w.service,
      date: TUE,
      start_time: "09:00",
      customer_id: w.customer,
    });
    const first = bodyOf<AppointmentBody>(
      await book(theirs.org, { ...asLogin(theirs.org, OUTSIDER_LOGIN), ...key }, payload(theirs)),
      201,
    );
    for (const flush of [false, true]) {
      if (flush) await flushRedis();
      const res = await book(mine.org, { ...asRole(mine.org, "owner"), ...key }, payload(mine));
      const second = bodyOf<AppointmentBody>(res, 201);
      expect(second.id).not.toBe(first.id);
      expect(second.customer.id).toBe(mine.customer);
      expect(res.body).not.toContain(theirs.customer);
    }
    expect(await storedOf(mine.org)).toHaveLength(1);
    expect(await storedOf(theirs.org)).toHaveLength(1);
  });
});

// ----- What the form of a new appointment offers -----

describe("the form's options", () => {
  it("are the active services and the professionals that receive appointments, by name, with the price in cents", async () => {
    const w = await seedWorld();
    const free = await seedService(w.org, { name: OTHER_SERVICE_NAME, price: null });
    await seedService(w.org, { name: INACTIVE_SERVICE_NAME, active: false });
    await seedProfessional(w.org, { name: "Test Professional Inactive", active: false });
    await seedProfessional(w.org, { name: "Test Professional Not Bookable", bookable: false });
    await seedLogin(w.org, "operator");
    const before = await written();

    const res = await get(agendaUrl(w.org, "/options"), asRole(w.org, "operator"));
    const options = bodyOf<OptionsBody>(res);
    expect(Object.keys(options)).toEqual(["timezone", "today", "services", "professionals"]);
    expect(options.timezone).toBe(SAO_PAULO);
    // By name, ignoring case.
    expect(options.services).toEqual([
      {
        id: free,
        name: OTHER_SERVICE_NAME,
        duration_minutes: 60,
        price_cents: null,
        currency: "BRL",
      },
      {
        id: w.service,
        name: SERVICE_NAME,
        duration_minutes: 60,
        price_cents: 9000,
        currency: "BRL",
      },
    ]);
    expect(options.professionals).toEqual([
      { id: w.two, name: OTHER_PROFESSIONAL_NAME },
      { id: w.one, name: PROFESSIONAL_NAME },
    ]);
    for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);
    expect(res.body).not.toContain(INACTIVE_SERVICE_NAME);
    expect(await written()).toBe(before);
  });

  it("say the business's today at the turn of the day, and make no calendar for a business that has none", async () => {
    const west = await seedWorld({ calendar: false });
    const east = await seedWorld({
      name: "Example Organization East",
      timezone: "Asia/Tokyo",
      calendar: false,
    });
    await seedLogin(west.org, "operator");
    await seedLogin(east.org, "operator", OUTSIDER_LOGIN);
    // 01:30 UTC on Wednesday: still Tuesday evening in São Paulo, Wednesday morning in Tokyo.
    clockAt("2027-01-13T01:30:00.000Z");
    expect(await optionsOf(west.org, asRole(west.org, "operator"))).toMatchObject({
      timezone: SAO_PAULO,
      today: TUE,
    });
    expect(await optionsOf(east.org, asLogin(east.org, OUTSIDER_LOGIN))).toMatchObject({
      timezone: "Asia/Tokyo",
      today: WED,
    });
    expect((await pool.query(`SELECT count(*)::int AS n FROM calendars`)).rows[0]).toEqual({
      n: 0,
    });
  });
});

// ----- The free slots -----

describe("the free slots of a service", () => {
  it("are a line a day, in order, each slot with who is free in it, by name", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const before = await written();
    const res = await get(availabilityUrl(w.org, w.service, TUE, THU), asRole(w.org, "operator"));
    const body = bodyOf<AvailabilityBody>(res);
    expect(Object.keys(body)).toEqual(["days"]);
    expect(body.days.map((day) => day.date)).toEqual([TUE, WED, THU]);
    for (const day of body.days) {
      expect(Object.keys(day)).toEqual(["date", "slots"]);
      // An hour each, from 08:00 to the one that ends at 22:00.
      expect(startsOf(day)).toEqual(
        Array.from({ length: 14 }, (_, i) => `${String(8 + i).padStart(2, "0")}:00`),
      );
      for (const slot of day.slots) {
        expect(Object.keys(slot)).toEqual(["start_time", "end_time", "professionals"]);
        expect(slot.professionals).toEqual([
          { id: w.two, name: OTHER_PROFESSIONAL_NAME },
          { id: w.one, name: PROFESSIONAL_NAME },
        ]);
      }
    }
    expect(body.days[0]!.slots[0]).toMatchObject({ start_time: "08:00", end_time: "09:00" });
    for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);
    expect(await written()).toBe(before);
  });

  it("leave out whoever is taken, the slot nobody is free in, a day off and a blocked period; a cancelled appointment takes nothing", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    await seedOne(w, { startAt: sp(TUE, "09:00") });
    await seedOne(w, { startAt: sp(TUE, "10:00") });
    await seedOne(w, { startAt: sp(TUE, "10:00"), professionalId: w.two, status: "confirmed" });
    await seedOne(w, { startAt: sp(TUE, "11:00"), status: "cancelled" });
    await seedOne(w, { startAt: sp(TUE, "12:00"), status: "completed" });
    // Wednesday: the first professional is off, the second is blocked from 14:00 to 16:00.
    await pool.query(
      `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
       VALUES ($1,$2,$3,$4,'holiday')`,
      [newId(), w.org, w.one, WED],
    );
    await pool.query(
      `INSERT INTO professional_schedule_overrides
         (id, organization_id, professional_id, date, type, start_time, end_time)
       VALUES ($1,$2,$3,$4,'block','14:00','16:00')`,
      [newId(), w.org, w.two, WED],
    );

    const body = await availabilityOf(w.org, asRole(w.org, "operator"), w.service, TUE, WED);
    const tuesday = new Map(body.days[0]!.slots.map((slot) => [slot.start_time, slot]));
    expect(tuesday.get("09:00")?.professionals.map((p) => p.id)).toEqual([w.two]);
    expect(tuesday.has("10:00")).toBe(false);
    expect(tuesday.get("11:00")?.professionals).toHaveLength(2);
    expect(tuesday.get("12:00")?.professionals.map((p) => p.id)).toEqual([w.two]);
    const wednesday = body.days[1]!;
    expect(startsOf(wednesday)).not.toContain("14:00");
    expect(startsOf(wednesday)).not.toContain("15:00");
    expect(startsOf(wednesday)).toContain("16:00");
    for (const slot of wednesday.slots) {
      expect(slot.professionals.map((p) => p.id)).toEqual([w.two]);
    }
  });

  it("leave out the slots that already started, on the business's clock", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const monday = "2027-01-11";

    // 10:30 on Tuesday in São Paulo.
    clockAt("2027-01-12T13:30:00.000Z");
    const body = await availabilityOf(w.org, headers, w.service, monday, WED);
    expect(body.days.map((day) => day.date)).toEqual([monday, TUE, WED]);
    // Yesterday keeps its line, with nothing in it.
    expect(body.days[0]!.slots).toEqual([]);
    expect(startsOf(body.days[1])).toEqual(
      Array.from({ length: 11 }, (_, i) => `${String(11 + i).padStart(2, "0")}:00`),
    );
    expect(startsOf(body.days[2])).toHaveLength(14);

    // A slot that starts at this very instant has started.
    clockAt("2027-01-12T14:00:00.000Z");
    expect(startsOf((await availabilityOf(w.org, headers, w.service, TUE)).days[0])[0]).toBe(
      "12:00",
    );
    clockAt("2027-01-12T13:59:59.999Z");
    expect(startsOf((await availabilityOf(w.org, headers, w.service, TUE)).days[0])[0]).toBe(
      "11:00",
    );
    // After the last slot of the day started, the day is empty; the next one is whole.
    clockAt("2027-01-13T00:00:00.000Z");
    const late = await availabilityOf(w.org, headers, w.service, TUE, WED);
    expect(late.days[0]!.slots).toEqual([]);
    expect(startsOf(late.days[1])).toHaveLength(14);
  });

  it("the turn of the day is the business's: with the server in UTC, São Paulo and Tokyo disagree about what started", async () => {
    const west = await seedWorld();
    const east = await seedWorld({ name: "Example Organization East", timezone: "Asia/Tokyo" });
    await seedLogin(west.org, "operator");
    await seedLogin(east.org, "operator", OUTSIDER_LOGIN);
    // 00:30 UTC on Wednesday: 21:30 on Tuesday in São Paulo, 09:30 on Wednesday in Tokyo.
    clockAt("2027-01-13T00:30:00.000Z");

    const inTheWest = await availabilityOf(
      west.org,
      asRole(west.org, "operator"),
      west.service,
      TUE,
      WED,
    );
    // Tuesday is not over there: its last slot, at 21:00, has started; Wednesday is whole.
    expect(inTheWest.days[0]!.slots).toEqual([]);
    expect(startsOf(inTheWest.days[1])).toHaveLength(14);

    const inTheEast = await availabilityOf(
      east.org,
      asLogin(east.org, OUTSIDER_LOGIN),
      east.service,
      TUE,
      WED,
    );
    // There Tuesday is yesterday, and Wednesday has lost 08:00 and 09:00.
    expect(inTheEast.days[0]!.slots).toEqual([]);
    expect(startsOf(inTheEast.days[1])[0]).toBe("10:00");
    expect(startsOf(inTheEast.days[1])).toHaveLength(12);
  });

  it("are the same before and after the business has a calendar, and asking for them makes none", async () => {
    const w = await seedWorld({ calendar: false });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    clockAt("2027-01-12T13:30:00.000Z");

    const before = await written();
    const without = await availabilityOf(w.org, headers, w.service, TUE, WED);
    expect(startsOf(without.days[0])[0]).toBe("11:00");
    expect(await written()).toBe(before);
    expect((await pool.query(`SELECT count(*)::int AS n FROM calendars`)).rows[0]).toEqual({
      n: 0,
    });

    // The first booking makes the calendar; the slots are computed the same.
    const booked = await book(w.org, headers, {
      service_id: w.service,
      professional_id: w.one,
      date: WED,
      start_time: "09:00",
      customer_id: w.customer,
    });
    expect(booked.statusCode, booked.body).toBe(201);
    const after = await availabilityOf(w.org, headers, w.service, TUE, WED);
    expect(after.days[0]).toEqual(without.days[0]);
    expect(startsOf(after.days[1])).toEqual(startsOf(without.days[1]));
    expect(
      after.days[1]!.slots.find((s) => s.start_time === "09:00")?.professionals.map((p) => p.id),
    ).toEqual([w.two]);
  });

  it("refuse what is missing or out of its format, and write nothing", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const before = await written();
    for (const query of [
      "",
      `?service_id=${w.service}`,
      `?service_id=${w.service}&from=${TUE}`,
      `?from=${TUE}&to=${WED}`,
      `?service_id=nobody&from=${TUE}&to=${WED}`,
      `?service_id=${w.service}&from=${WED}&to=${TUE}`,
      `?service_id=${w.service}&from=${TUE}&to=2027-01-19`,
      `?service_id=${w.service}&from=2027-02-30&to=2027-03-01`,
      `?service_id=${w.service}&service_id=${w.service}&from=${TUE}&to=${WED}`,
    ]) {
      const res = await get(agendaUrl(w.org, `/availability${query}`), headers);
      expect(res.statusCode, `${query}: ${res.body}`).toBe(400);
      expect(errorOf(res).code, query).toBe("INVALID_INPUT");
    }
    expect(await written()).toBe(before);
  });
});

// ----- A booking -----

describe("a booking", () => {
  it("answers the appointment, in the business's time, for a customer's card", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const res = await book(w.org, asRole(w.org, "operator"), {
      service_id: w.service,
      professional_id: w.one,
      date: TUE,
      start_time: "21:00",
      customer_id: w.customer,
    });
    const booked = bodyOf<AppointmentBody>(res, 201);
    // 21:00 in São Paulo is the next day in UTC: the day is the business's.
    expect(booked).toEqual({
      id: booked.id,
      date: TUE,
      start_time: "21:00",
      end_time: "22:00",
      start_at: "2027-01-13T00:00:00.000Z",
      end_at: "2027-01-13T01:00:00.000Z",
      status: "scheduled",
      source: "manual",
      service: {
        id: w.service,
        name: SERVICE_NAME,
        duration_minutes: 60,
        price_cents: 9000,
        currency: "BRL",
      },
      professional: { id: w.one, name: PROFESSIONAL_NAME },
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: CUSTOMER_PHONE },
      cancellation_reason: null,
      replaces: null,
    });
    for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);
    expect(await storedOf(w.org)).toMatchObject([
      {
        id: booked.id,
        calendar_id: w.calendar,
        service_id: w.service,
        professional_id: w.one,
        customer_id: w.customer,
        status: "scheduled",
        source: "manual",
        local_start: `${TUE} 21:00`,
      },
    ]);
    // What a read of it answers is what the booking answered, and that nothing replaced it.
    expect(await oneOf(w.org, asRole(w.org, "operator"), booked.id)).toEqual({
      ...booked,
      replaced_by: null,
    });
  });

  it("without a professional, the server picks one that is free; a name typed makes no card", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    await seedOne(w, { startAt: sp(TUE, "09:00") });
    const cards = (await pool.query(`SELECT count(*)::int AS n FROM customers`)).rows;

    const booked = bodyOf<AppointmentBody>(
      await book(w.org, headers, {
        service_id: w.service,
        date: TUE,
        start_time: "09:00",
        customer_name: `  ${TYPED_NAME} `,
        customer_phone: ` ${TYPED_PHONE} `,
      }),
      201,
    );
    // The first professional is taken at 09:00: the second one gets it.
    expect(booked.professional.id).toBe(w.two);
    expect(booked.customer).toEqual({ id: null, name: TYPED_NAME, phone: TYPED_PHONE });
    expect((await pool.query(`SELECT count(*)::int AS n FROM customers`)).rows).toEqual(cards);
    const stored = (await storedOf(w.org)).find((row) => row.id === booked.id);
    expect(stored).toMatchObject({
      customer_id: null,
      customer_name: TYPED_NAME,
      customer_phone: TYPED_PHONE,
    });
  });

  it("a slot that cannot be booked is 409 with its reason, taken or not offered, and nothing is written", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    await seedOne(w, { startAt: sp(TUE, "09:00") });
    await seedOne(w, { startAt: sp(TUE, "10:00") });
    await seedOne(w, { startAt: sp(TUE, "10:00"), professionalId: w.two });
    const before = await written();

    const base = { service_id: w.service, date: TUE, customer_id: w.customer };
    for (const [reason, payload] of [
      // The professional asked for is taken.
      ["slot_conflict", { ...base, professional_id: w.one, start_time: "09:00" }],
      // Nobody is free.
      ["slot_conflict", { ...base, start_time: "10:00" }],
      // Not a slot of the service: it steps by the hour from 08:00.
      ["slot_not_offered", { ...base, start_time: "09:30" }],
      // Outside the working day.
      ["slot_not_offered", { ...base, start_time: "23:00" }],
    ] as const) {
      const res = await book(w.org, headers, payload);
      expect(res.statusCode, `${JSON.stringify(payload)}: ${res.body}`).toBe(409);
      expect(errorOf(res), JSON.stringify(payload)).toMatchObject({
        code: "CONFLICT",
        message: "slot_conflict",
        details: { reason },
      });
      expect(errorOf(res).details, JSON.stringify(payload)).toEqual({ reason });
    }
    expect(await written()).toBe(before);
  });

  it("does not refuse a slot that has already started, though the free slots no longer list it", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    clockAt("2027-01-12T18:00:00.000Z");
    expect(startsOf((await availabilityOf(w.org, headers, w.service, TUE)).days[0])).not.toContain(
      "09:00",
    );
    const res = await book(w.org, headers, {
      service_id: w.service,
      date: TUE,
      start_time: "09:00",
      customer_id: w.customer,
    });
    expect(bodyOf<AppointmentBody>(res, 201)).toMatchObject({ date: TUE, start_time: "09:00" });
  });

  it("refuses a body out of its format with 400, writes nothing and repeats nothing of what was typed", async () => {
    const w = await seedWorld({ calendar: false });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const before = await written();
    const base = { service_id: w.service, date: TUE, start_time: "09:00" };
    for (const payload of [
      { ...base },
      { ...base, customer_id: w.customer, customer_name: TYPED_NAME },
      { ...base, customer_id: w.customer, customer_phone: TYPED_PHONE },
      { ...base, customer_phone: TYPED_PHONE },
      { ...base, customer_name: "   ", customer_phone: TYPED_PHONE },
      { ...base, customer_name: TYPED_NAME, customer_email: CUSTOMER_EMAIL },
      { ...base, customer_name: TYPED_NAME, start_time: "25:00" },
      { ...base, customer_name: TYPED_NAME, date: "2027-02-30" },
      { ...base, customer_name: TYPED_NAME, [TYPED_PHONE]: true },
      { ...base, customer_name: `${TYPED_NAME}${"x".repeat(200)}` },
    ]) {
      const res = await book(w.org, headers, payload);
      expect(res.statusCode, `${JSON.stringify(payload)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      for (const value of [TYPED_NAME, TYPED_PHONE, CUSTOMER_EMAIL]) {
        expect(res.body, value).not.toContain(value);
      }
    }
    // Not even the calendar a first booking would make.
    expect(await written()).toBe(before);
  });
});

// ----- The phone of a customer that came in by a channel -----

describe("the answer of a write, for a customer whose card has no phone", () => {
  const CHANNEL_PHONE = "+5500000000011";
  const OLDER_CHANNEL_PHONE = "+5500000000012";

  async function seedChannel(
    organizationId: string,
    customerId: string,
    phone: string,
    over: { primary?: boolean; age?: number } = {},
  ): Promise<void> {
    await pool.query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary,
          created_at)
       VALUES ($1,$2,$3,'whatsapp',$4,$5,$6, now() - ($7 || ' days')::interval)`,
      [
        newId(),
        organizationId,
        customerId,
        `external-${newId()}`,
        phone,
        over.primary ?? false,
        String(over.age ?? 0),
      ],
    );
  }

  it("carries the phone of its channel, in the booking, the confirmation, the reschedule and the cancellation", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const viaChannel = await seedCustomer(w.org, {
      name: "Synthetic Channel Customer",
      phone: null,
    });
    // The primary channel's, not the older one's: the customers module's own choice.
    await seedChannel(w.org, viaChannel, OLDER_CHANNEL_PHONE, { age: 9 });
    await seedChannel(w.org, viaChannel, CHANNEL_PHONE, { primary: true });
    const customer = { id: viaChannel, name: "Synthetic Channel Customer", phone: CHANNEL_PHONE };
    logLines.length = 0;

    const booked = bodyOf<AppointmentBody>(
      await book(w.org, headers, {
        service_id: w.service,
        professional_id: w.one,
        date: TUE,
        start_time: "09:00",
        customer_id: viaChannel,
      }),
      201,
    );
    expect(booked.customer).toEqual(customer);
    const confirmed = bodyOf<AppointmentBody>(await act(w.org, headers, booked.id, "confirm"));
    expect(confirmed.customer).toEqual(customer);
    const moved = bodyOf<AppointmentBody>(
      await act(w.org, headers, booked.id, "reschedule", { date: WED, start_time: "10:00" }),
    );
    expect(moved.customer).toEqual(customer);
    const cancelled = bodyOf<AppointmentBody>(await act(w.org, headers, moved.id, "cancel"));
    expect(cancelled.customer).toEqual(customer);

    // The phone is in the answers and nowhere else: not the appointment, the trail or the log.
    for (const row of await storedOf(w.org)) expect(row.customer_phone).toBeNull();
    expect(JSON.stringify(await auditOf(w.org))).not.toContain(CHANNEL_PHONE);
    expect(logLines.join("\n")).not.toContain(CHANNEL_PHONE);
  });

  it("a card with a phone of its own answers that one, and a name typed answers what was typed", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    await seedChannel(w.org, w.customer, CHANNEL_PHONE, { primary: true });
    const base = { service_id: w.service, professional_id: w.one, date: TUE };

    const card = await book(w.org, headers, {
      ...base,
      start_time: "09:00",
      customer_id: w.customer,
    });
    expect(bodyOf<AppointmentBody>(card, 201).customer.phone).toBe(CUSTOMER_PHONE);
    const typed = await book(w.org, headers, {
      ...base,
      start_time: "10:00",
      customer_name: TYPED_NAME,
    });
    expect(bodyOf<AppointmentBody>(typed, 201).customer).toEqual({
      id: null,
      name: TYPED_NAME,
      phone: null,
    });
    for (const res of [card, typed]) expect(res.body).not.toContain(CHANNEL_PHONE);
  });
});

// ----- The calendar is the server's to choose -----

describe("the calendar of a booking", () => {
  it("is made by the first booking of a business that has none, in the business's time zone, and kept", async () => {
    const w = await seedWorld({ calendar: false, timezone: "America/Manaus" });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const payload = (time: string) => ({
      service_id: w.service,
      professional_id: w.one,
      date: TUE,
      start_time: time,
      customer_id: w.customer,
    });

    const first = bodyOf<AppointmentBody>(await book(w.org, headers, payload("09:00")), 201);
    // 09:00 in Manaus, four hours behind UTC.
    expect(first).toMatchObject({ date: TUE, start_time: "09:00" });
    expect(first.start_at).toBe("2027-01-12T13:00:00.000Z");
    const calendars = await pool.query<{ id: string; timezone: string; is_active: boolean }>(
      `SELECT id, timezone, is_active FROM calendars WHERE organization_id = $1`,
      [w.org],
    );
    expect(calendars.rows).toMatchObject([{ timezone: "America/Manaus", is_active: true }]);

    const second = bodyOf<AppointmentBody>(await book(w.org, headers, payload("10:00")), 201);
    const stored = await pool.query<{ calendar_id: string }>(
      `SELECT calendar_id FROM appointments WHERE id = ANY($1)`,
      [[first.id, second.id]],
    );
    expect(new Set(stored.rows.map((r) => r.calendar_id))).toEqual(
      new Set([calendars.rows[0]!.id]),
    );
    expect(
      (
        await pool.query(`SELECT count(*)::int AS n FROM calendars WHERE organization_id = $1`, [
          w.org,
        ])
      ).rows[0],
    ).toEqual({ n: 1 });
    // The answer of the list knows the time zone the same way.
    expect((await optionsOf(w.org, headers)).timezone).toBe("America/Manaus");
  });

  it("two first bookings at the same time make one calendar, and both book", async () => {
    const w = await seedWorld({ calendar: false });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const answers = await Promise.all(
      ["09:00", "10:00", "11:00", "12:00"].map((time) =>
        book(w.org, headers, {
          service_id: w.service,
          professional_id: w.one,
          date: TUE,
          start_time: time,
          customer_id: w.customer,
        }),
      ),
    );
    for (const res of answers) expect(res.statusCode, res.body).toBe(201);
    const calendars = await pool.query<{ id: string }>(
      `SELECT id FROM calendars WHERE organization_id = $1`,
      [w.org],
    );
    expect(calendars.rows).toHaveLength(1);
    const stored = await storedOf(w.org);
    expect(stored).toHaveLength(4);
    for (const row of stored) expect(row.calendar_id).toBe(calendars.rows[0]!.id);
  });

  it("is the oldest active one when the business has several, whatever the caller would like", async () => {
    const org = await seedOrganization();
    const retired = await seedCalendar(org, { age: 30, active: false });
    const oldest = await seedCalendar(org, { age: 20 });
    const newer = await seedCalendar(org, { age: 10 });
    const service = await seedService(org);
    const one = await seedProfessional(org, { services: [service] });
    await seedLogin(org, "operator");
    const headers = asRole(org, "operator");

    // A calendar is not a field of the body.
    const withCalendar = await book(org, headers, {
      service_id: service,
      date: TUE,
      start_time: "09:00",
      customer_name: TYPED_NAME,
      calendar_id: newer,
    });
    expect(withCalendar.statusCode).toBe(400);

    const booked = bodyOf<AppointmentBody>(
      await book(org, headers, {
        service_id: service,
        professional_id: one,
        date: TUE,
        start_time: "09:00",
        customer_name: TYPED_NAME,
      }),
      201,
    );
    const stored = await storedOf(org);
    expect(stored).toMatchObject([{ id: booked.id, calendar_id: oldest }]);
    expect(stored[0]!.calendar_id).not.toBe(retired);
    expect(
      (
        await pool.query(`SELECT count(*)::int AS n FROM calendars WHERE organization_id = $1`, [
          org,
        ])
      ).rows[0],
    ).toEqual({ n: 3 });
  });

  it("is not made by a first booking that names a service or a customer that is not the business's", async () => {
    const w = await seedWorld({ calendar: false });
    const theirs = await seedWorld({ name: "Example Organization B" });
    const deleted = await seedCustomer(w.org, { deleted: true });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const before = await written();
    const base = { service_id: w.service, date: TUE, start_time: "09:00" };
    for (const payload of [
      { ...base, service_id: newId(), customer_id: w.customer },
      { ...base, service_id: theirs.service, customer_id: w.customer },
      { ...base, customer_id: newId() },
      { ...base, customer_id: theirs.customer },
      { ...base, customer_id: deleted },
    ]) {
      const res = await book(w.org, headers, payload);
      expect(res.statusCode, `${JSON.stringify(payload)}: ${res.body}`).toBe(404);
    }
    expect(await written()).toBe(before);
  });

  it("a first booking refused for its slot leaves the calendar it made, and nothing else", async () => {
    const w = await seedWorld({ calendar: false });
    await seedLogin(w.org, "operator");
    // Whether a slot is free is the booking's to say, and the booking needs the calendar.
    const res = await book(w.org, asRole(w.org, "operator"), {
      service_id: w.service,
      date: TUE,
      start_time: "23:00",
      customer_id: w.customer,
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res).details).toEqual({ reason: "slot_not_offered" });
    expect(
      (
        await pool.query(`SELECT count(*)::int AS n FROM calendars WHERE organization_id = $1`, [
          w.org,
        ])
      ).rows[0],
    ).toEqual({ n: 1 });
    expect(await storedOf(w.org)).toEqual([]);
    expect(await auditOf(w.org)).toEqual([]);
    for (const table of ["google_sync_outbox", "waitlist_match_outbox"]) {
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0], table).toEqual({
        n: 0,
      });
    }
  });
});

// ----- Two people never get the same slot -----

describe("two people and one slot", () => {
  it("two bookings at the same time for one professional's slot: one books, the other is told the slot is taken", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    await seedLogin(w.org, "admin");
    for (let round = 0; round < 3; round++) {
      const time = `${String(9 + round).padStart(2, "0")}:00`;
      const payload = {
        service_id: w.service,
        professional_id: w.one,
        date: TUE,
        start_time: time,
        customer_name: TYPED_NAME,
      };
      const answers = await Promise.all([
        book(w.org, asRole(w.org, "operator"), payload),
        book(w.org, asRole(w.org, "admin"), payload),
        book(w.org, asRole(w.org, "operator"), {
          ...payload,
          customer_id: w.customer,
          customer_name: undefined,
        }),
      ]);
      expect(answers.map((a) => a.statusCode).sort(), time).toEqual([201, 409, 409]);
      for (const refused of answers.filter((a) => a.statusCode === 409)) {
        expect(errorOf(refused)).toMatchObject({
          code: "CONFLICT",
          details: { reason: "slot_conflict" },
        });
      }
      const inSlot = (await storedOf(w.org)).filter((row) => row.local_start === `${TUE} ${time}`);
      expect(inSlot, time).toHaveLength(1);
    }
    // One event a booking that happened.
    expect((await auditOf(w.org)).map((e) => e.action)).toEqual([
      "appointment.created",
      "appointment.created",
      "appointment.created",
    ]);
  });

  it("with no professional named, no professional ever gets two in one slot", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const answers = await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        book(w.org, headers, {
          service_id: w.service,
          date: TUE,
          start_time: "09:00",
          customer_name: TYPED_NAME,
        }),
      ),
    );
    for (const res of answers) expect([201, 409]).toContain(res.statusCode);
    const stored = await storedOf(w.org);
    expect(stored.length).toBe(answers.filter((a) => a.statusCode === 201).length);
    expect(stored.length).toBeGreaterThanOrEqual(1);
    expect(stored.length).toBeLessThanOrEqual(2);
    expect(new Set(stored.map((row) => row.professional_id)).size).toBe(stored.length);
  });

  it("two reschedules of one appointment at the same time: one 200 and one 409, and one new appointment", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    await seedLogin(w.org, "admin");
    for (const [first, second] of [
      // To two different slots, and to the same one.
      [
        { date: WED, start_time: "10:00" },
        { date: THU, start_time: "11:00" },
      ],
      [
        { date: WED, start_time: "15:00" },
        { date: WED, start_time: "15:00" },
      ],
    ] as const) {
      const id = await seedOne(w, { startAt: sp(TUE, first.start_time) });
      const before = (await storedOf(w.org)).length;
      const answers = await Promise.all([
        act(w.org, asRole(w.org, "operator"), id, "reschedule", first),
        act(w.org, asRole(w.org, "admin"), id, "reschedule", second),
      ]);
      expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 409]);
      const won = answers.find((a) => a.statusCode === 200)!.json() as AppointmentBody;
      const lost = answers.find((a) => a.statusCode === 409)!;
      expect(won.replaces).toBe(id);
      // Whoever came second finds the appointment already cancelled.
      expect(errorOf(lost)).toMatchObject({
        code: "APPOINTMENT_INVALID_STATE",
        details: { appointment_id: id, action: "reschedule", status: "cancelled" },
      });
      const stored = await storedOf(w.org);
      expect(stored).toHaveLength(before + 1);
      expect(stored.find((row) => row.id === id)).toMatchObject({
        status: "cancelled",
        cancellation_reason: "rescheduled",
      });
    }
  });

  it("a booking and a reschedule at the same time for one slot: one of them gets it", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const [booked, moved] = await Promise.all([
      book(w.org, headers, {
        service_id: w.service,
        professional_id: w.one,
        date: WED,
        start_time: "10:00",
        customer_name: TYPED_NAME,
      }),
      act(w.org, headers, id, "reschedule", { date: WED, start_time: "10:00" }),
    ]);
    // Exactly one of the two took the slot.
    expect([
      [201, 409],
      [409, 200],
    ]).toContainEqual([booked.statusCode, moved.statusCode]);
    const inSlot = (await storedOf(w.org)).filter(
      (row) => row.local_start === `${WED} 10:00` && row.status !== "cancelled",
    );
    expect(inSlot).toHaveLength(1);
    if (moved.statusCode === 409) {
      // The reschedule lost: the appointment stays where and as it was.
      expect(errorOf(moved)).toMatchObject({
        code: "CONFLICT",
        details: { reason: "slot_conflict", appointment_id: id },
      });
      expect((await storedOf(w.org)).find((row) => row.id === id)).toMatchObject({
        status: "scheduled",
        local_start: `${TUE} 09:00`,
      });
    }
  });

  it("a confirm and a cancel at the same time always end cancelled, with what happened recorded once", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    for (let round = 0; round < 4; round++) {
      const id = await seedOne(w, { startAt: sp(TUE, `${String(9 + round).padStart(2, "0")}:00`) });
      const [confirm, cancel] = await Promise.all([
        act(w.org, headers, id, "confirm"),
        act(w.org, headers, id, "cancel"),
      ]);
      expect(cancel.statusCode, cancel.body).toBe(200);
      expect([200, 409]).toContain(confirm.statusCode);
      if (confirm.statusCode === 409) {
        expect(errorOf(confirm).details).toEqual({
          appointment_id: id,
          action: "confirm",
          status: "cancelled",
        });
      }
      expect((await storedOf(w.org)).find((row) => row.id === id)?.status).toBe("cancelled");
      const actions = (await auditOf(w.org)).filter((e) => e.entity_id === id).map((e) => e.action);
      expect(actions.sort()).toEqual(
        confirm.statusCode === 200
          ? ["appointment.cancelled", "appointment.confirmed"]
          : ["appointment.cancelled"],
      );
    }
  });
});

// ----- A repeated request never books twice -----

describe("the same POST again writes once", () => {
  /** Sends a call twice with one key and holds that the second one wrote nothing. */
  async function twice(call: Call, headers: Headers): Promise<LightMyRequestResponse> {
    const key = idem();
    const first = await send(call, { ...headers, ...key });
    const afterFirst = await written();
    const second = await send(call, { ...headers, ...key });
    expect(second.statusCode, second.body).toBe(first.statusCode);
    expect(second.json()).toEqual(first.json());
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(await written()).toBe(afterFirst);
    return first;
  }

  it("a booking, a confirm, a reschedule and a cancel, each sent again with its key", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");

    const booked = bodyOf<AppointmentBody>(
      await twice(
        {
          method: "POST",
          url: agendaUrl(w.org, "/appointments"),
          payload: {
            service_id: w.service,
            date: TUE,
            start_time: "09:00",
            customer_id: w.customer,
          },
        },
        headers,
      ),
      201,
    );
    const url = (id: string, verb: string) => agendaUrl(w.org, `/appointments/${id}/${verb}`);
    expect(
      (await twice({ method: "POST", url: url(booked.id, "confirm") }, headers)).statusCode,
    ).toBe(200);
    const moved = bodyOf<AppointmentBody>(
      await twice(
        {
          method: "POST",
          url: url(booked.id, "reschedule"),
          payload: { date: WED, start_time: "10:00" },
        },
        headers,
      ),
    );
    expect(moved.replaces).toBe(booked.id);
    const cancelled = await twice(
      { method: "POST", url: url(moved.id, "cancel"), payload: { reason: CANCEL_REASON } },
      headers,
    );
    expect(cancelled.statusCode).toBe(200);

    expect(await storedOf(w.org)).toHaveLength(2);
    expect((await auditOf(w.org)).map((e) => e.action)).toEqual([
      "appointment.created",
      "appointment.confirmed",
      "appointment.created",
      "appointment.rescheduled",
      "appointment.cancelled",
    ]);
  });

  it("a booking sent again after Redis forgot it answers the same appointment and books nothing", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = { ...asRole(w.org, "operator"), ...idem() };
    const payload = {
      service_id: w.service,
      professional_id: w.one,
      date: TUE,
      start_time: "09:00",
      customer_id: w.customer,
    };
    const first = bodyOf<AppointmentBody>(await book(w.org, headers, payload), 201);
    const afterFirst = await written();

    await flushRedis();
    const again = await book(w.org, headers, payload);
    expect(bodyOf<AppointmentBody>(again, 201)).toEqual(first);
    // Not a stored answer played back: the booking itself knew its own appointment.
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(await written()).toBe(afterFirst);

    // Another key for that slot is somebody else's booking: the slot is taken.
    const other = await book(w.org, asRole(w.org, "operator"), payload);
    expect(other.statusCode).toBe(409);
    expect(await written()).toBe(afterFirst);
  });

  it("the same booking several times at once, with one key: one appointment, and every answer is it", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = { ...asRole(w.org, "operator"), ...idem() };
    const answers = await Promise.all(
      [1, 2, 3, 4].map(() =>
        book(w.org, headers, {
          service_id: w.service,
          date: TUE,
          start_time: "09:00",
          customer_id: w.customer,
        }),
      ),
    );
    const stored = await storedOf(w.org);
    expect(stored).toHaveLength(1);
    for (const res of answers) {
      expect(bodyOf<AppointmentBody>(res, 201).id).toBe(stored[0]!.id);
    }
    expect(await auditOf(w.org)).toHaveLength(1);
  });

  it("a reschedule sent again after Redis forgot it books no second appointment", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = { ...asRole(w.org, "operator"), ...idem() };
    const id = await seedOne(w);
    const slot = { date: WED, start_time: "10:00" };
    const moved = bodyOf<AppointmentBody>(await act(w.org, headers, id, "reschedule", slot));
    const afterFirst = await written();

    await flushRedis();
    const again = await act(w.org, headers, id, "reschedule", slot);
    // The old appointment is cancelled: it cannot be moved a second time.
    expect(again.statusCode).toBe(409);
    expect(errorOf(again).details).toEqual({
      appointment_id: id,
      action: "reschedule",
      status: "cancelled",
    });
    expect(await written()).toBe(afterFirst);
    expect((await storedOf(w.org)).filter((row) => row.status !== "cancelled")).toMatchObject([
      { id: moved.id },
    ]);
  });

  it("a stored answer is never given to a caller the role guard refuses", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    await seedLogin(w.org, "professional_viewer");
    const key = idem();
    const payload = {
      service_id: w.service,
      date: TUE,
      start_time: "09:00",
      customer_id: w.customer,
    };
    const booked = await book(w.org, { ...asRole(w.org, "operator"), ...key }, payload);
    expect(booked.statusCode).toBe(201);
    expect(booked.body).toContain(CUSTOMER_PHONE);
    const refused = await book(w.org, { ...asRole(w.org, "professional_viewer"), ...key }, payload);
    expect(refused.statusCode).toBe(403);
    expect(refused.body).not.toContain(CUSTOMER_PHONE);
    expect(refused.headers["idempotent-replay"]).toBeUndefined();
  });
});

// ----- The statuses -----

describe("a confirmation and a cancellation, status by status", () => {
  const EXPECTED: Record<"confirm" | "cancel", Record<Status, "apply" | "repeat" | "refuse">> = {
    confirm: {
      scheduled: "apply",
      confirmed: "repeat",
      cancelled: "refuse",
      completed: "refuse",
      no_show: "refuse",
    },
    cancel: {
      scheduled: "apply",
      confirmed: "apply",
      cancelled: "repeat",
      completed: "refuse",
      no_show: "refuse",
    },
  };
  const AFTER = { confirm: "confirmed", cancel: "cancelled" } as const;

  for (const verb of ["confirm", "cancel"] as const) {
    it(`${verb}: applies where the rule lets it, repeats without writing, and refuses with the current status`, async () => {
      const w = await seedWorld();
      const membershipId = await seedLogin(w.org, "operator");
      const headers = asRole(w.org, "operator");
      let hour = 8;
      for (const status of STATUSES) {
        const id = await seedOne(w, {
          status,
          startAt: sp(TUE, `${String(hour++).padStart(2, "0")}:00`),
        });
        const before = await written();
        const res = await act(w.org, headers, id, verb);
        const what = `${verb} on ${status}`;
        const outcome = EXPECTED[verb][status];
        if (outcome === "refuse") {
          expect(res.statusCode, what).toBe(409);
          expect(errorOf(res), what).toMatchObject({
            code: "APPOINTMENT_INVALID_STATE",
            details: { appointment_id: id, action: verb, status },
          });
          expect(await written(), what).toBe(before);
          continue;
        }
        const body = bodyOf<AppointmentBody>(res);
        expect(body, what).toMatchObject({ id, status: AFTER[verb], replaces: null });
        if (outcome === "repeat") {
          // Already there: the same answer, and nothing written, not even the event.
          expect(await written(), what).toBe(before);
          continue;
        }
        const events = (await auditOf(w.org)).filter((e) => e.entity_id === id);
        expect(events, what).toEqual([
          {
            action: `appointment.${AFTER[verb]}`,
            entity_type: "appointment",
            entity_id: id,
            actor_type: "user",
            actor_id: membershipId,
            reason_text: null,
            before_json: { status },
            after_json: { status: AFTER[verb] },
          },
        ]);
      }
    });
  }

  it("a confirm takes no field; a cancel takes a reason and nothing else", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const before = await written();
    for (const [verb, payload] of [
      ["confirm", { reason: CANCEL_REASON }],
      ["confirm", { status: "confirmed" }],
      ["cancel", { reason: "" }],
      ["cancel", { reason: "   " }],
      ["cancel", { reason: `${CANCEL_REASON}${"x".repeat(500)}` }],
      ["cancel", { reason: CANCEL_REASON, status: "cancelled" }],
      ["cancel", { [CANCEL_REASON]: true }],
    ] as const) {
      const res = await act(w.org, headers, id, verb, payload);
      expect(res.statusCode, `${verb} ${JSON.stringify(payload)}`).toBe(400);
      expect(res.body).not.toContain(CANCEL_REASON);
    }
    for (const verb of ["confirm", "cancel", "reschedule"] as const) {
      const res = await act(w.org, headers, "not-a-uuid", verb, { date: WED, start_time: "10:00" });
      expect(res.statusCode, verb).toBe(400);
    }
    expect(await written()).toBe(before);
    // An empty body, and none at all, are both a confirmation.
    expect((await act(w.org, headers, id, "confirm", {})).statusCode).toBe(200);
    expect((await act(w.org, headers, id, "confirm")).statusCode).toBe(200);
  });

  it("a cancel keeps its reason on the appointment, a second cancel keeps the first, and the slot is free again", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const taken = await availabilityOf(w.org, headers, w.service, TUE);
    expect(
      taken.days[0]!.slots.find((s) => s.start_time === "09:00")?.professionals.map((p) => p.id),
    ).toEqual([w.two]);

    const cancelled = bodyOf<AppointmentBody>(
      await act(w.org, headers, id, "cancel", { reason: ` ${CANCEL_REASON} ` }),
    );
    expect(cancelled).toMatchObject({ status: "cancelled", cancellation_reason: CANCEL_REASON });
    const before = await written();
    const again = bodyOf<AppointmentBody>(
      await act(w.org, headers, id, "cancel", { reason: OTHER_REASON }),
    );
    expect(again).toEqual(cancelled);
    expect(await written()).toBe(before);

    // The reason is on the appointment and nowhere in the trail.
    const events = await auditOf(w.org);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(CANCEL_REASON);
    expect(events[0]).toMatchObject({ reason_text: null });
    // Both professionals are free at 09:00 again, and the slot can be booked.
    const free = await availabilityOf(w.org, headers, w.service, TUE);
    expect(free.days[0]!.slots.find((s) => s.start_time === "09:00")?.professionals).toHaveLength(
      2,
    );
    const rebooked = await book(w.org, headers, {
      service_id: w.service,
      professional_id: w.one,
      date: TUE,
      start_time: "09:00",
      customer_id: w.customer,
    });
    expect(rebooked.statusCode, rebooked.body).toBe(201);
  });
});

// ----- A reschedule -----

describe("a reschedule", () => {
  it("answers the new appointment, scheduled, naming the one it replaced, which is cancelled", async () => {
    const w = await seedWorld();
    const membershipId = await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w, { status: "confirmed" });

    const res = await act(w.org, headers, id, "reschedule", { date: WED, start_time: "21:00" });
    const moved = bodyOf<AppointmentBody>(res);
    expect(moved).toEqual({
      id: moved.id,
      date: WED,
      start_time: "21:00",
      end_time: "22:00",
      start_at: "2027-01-14T00:00:00.000Z",
      end_at: "2027-01-14T01:00:00.000Z",
      // A new appointment starts scheduled, whatever the old one was.
      status: "scheduled",
      source: "manual",
      service: {
        id: w.service,
        name: SERVICE_NAME,
        duration_minutes: 60,
        price_cents: 9000,
        currency: "BRL",
      },
      // The same professional when none is sent, and the same customer.
      professional: { id: w.one, name: PROFESSIONAL_NAME },
      customer: { id: w.customer, name: CUSTOMER_NAME, phone: CUSTOMER_PHONE },
      cancellation_reason: null,
      replaces: id,
    });
    expect(moved.id).not.toBe(id);
    for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);

    // A read of the new one does not name what it replaced; the old one is cancelled.
    expect(await oneOf(w.org, headers, moved.id)).toEqual({
      ...moved,
      replaces: null,
      replaced_by: null,
    });
    expect(await oneOf(w.org, headers, id)).toMatchObject({
      id,
      status: "cancelled",
      cancellation_reason: "rescheduled",
      date: TUE,
      start_time: "09:00",
    });
    expect(await auditOf(w.org)).toMatchObject([
      {
        action: "appointment.created",
        entity_id: moved.id,
        actor_id: membershipId,
        after_json: { replaces: id, professional_id: w.one, customer_id: w.customer },
      },
      {
        action: "appointment.rescheduled",
        entity_id: id,
        actor_id: membershipId,
        before_json: { status: "confirmed" },
        after_json: { status: "cancelled", replaced_by: moved.id },
      },
    ]);
  });

  it("takes another professional of the business when one is sent", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const id = await seedOne(w);
    const moved = bodyOf<AppointmentBody>(
      await act(w.org, asRole(w.org, "operator"), id, "reschedule", {
        date: TUE,
        start_time: "09:00",
        professional_id: w.two,
      }),
    );
    expect(moved).toMatchObject({
      date: TUE,
      start_time: "09:00",
      professional: { id: w.two, name: OTHER_PROFESSIONAL_NAME },
      replaces: id,
    });
  });

  it("is refused with the current status on an appointment that is cancelled or over, and books nothing", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    let hour = 8;
    for (const status of ["cancelled", "completed", "no_show"] as const) {
      const id = await seedOne(w, {
        status,
        startAt: sp(TUE, `${String(hour++).padStart(2, "0")}:00`),
      });
      const before = await written();
      const res = await act(w.org, headers, id, "reschedule", { date: WED, start_time: "10:00" });
      expect(res.statusCode, status).toBe(409);
      expect(errorOf(res), status).toMatchObject({
        code: "APPOINTMENT_INVALID_STATE",
        details: { appointment_id: id, action: "reschedule", status },
      });
      expect(await written(), status).toBe(before);
    }
  });

  it("to a slot that is taken is the slot conflict, and the appointment stays as it was", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    await seedOne(w, { startAt: sp(WED, "10:00") });
    const before = await written();
    for (const [reason, slot] of [
      // Somebody has it.
      ["slot_conflict", { date: WED, start_time: "10:00" }],
      // Nobody offers it: off the service's grid, and outside the working day.
      ["slot_not_offered", { date: WED, start_time: "10:30" }],
      ["slot_not_offered", { date: WED, start_time: "23:00" }],
    ] as const) {
      const res = await act(w.org, headers, id, "reschedule", slot);
      expect(res.statusCode, JSON.stringify(slot)).toBe(409);
      expect(errorOf(res), JSON.stringify(slot)).toMatchObject({
        code: "CONFLICT",
        details: { reason, appointment_id: id },
      });
    }
    expect(await written()).toBe(before);
  });

  it("needs the day and the time, both, and takes nothing else", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const before = await written();
    for (const payload of [
      undefined,
      {},
      { date: WED },
      { start_time: "10:00" },
      { date: "2027-02-30", start_time: "10:00" },
      { date: WED, start_time: "10" },
      { date: WED, start_time: "10:00", professional_id: "nobody" },
      { date: WED, start_time: "10:00", customer_id: w.customer },
      { date: WED, start_time: "10:00", service_id: w.service },
    ]) {
      const res = await act(w.org, headers, id, "reschedule", payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await written()).toBe(before);
  });
});

// ----- Who wrote, and what is never said -----

describe("the trail and the personal data", () => {
  it("records each write with ids and codes only, and no log line, event, error or address carries a name, a phone, an e-mail or a reason", async () => {
    const w = await seedWorld();
    const stranger = await seedWorld({ name: "Example Organization B" });
    const theirCustomer = await seedCustomer(stranger.org, { name: FOREIGN_CUSTOMER_NAME });
    await seedService(w.org, { name: OTHER_SERVICE_NAME });
    const membershipId = await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    logLines.length = 0;
    const answers: LightMyRequestResponse[] = [];
    const keep = async (pending: Promise<LightMyRequestResponse>) => {
      const res = await pending;
      answers.push(res);
      return res;
    };

    await keep(get(agendaUrl(w.org, "/options"), headers));
    await keep(get(availabilityUrl(w.org, w.service, TUE, WED), headers));
    const base = { service_id: w.service, date: TUE };
    const card = bodyOf<AppointmentBody>(
      await keep(
        book(w.org, headers, {
          ...base,
          professional_id: w.one,
          start_time: "09:00",
          customer_id: w.customer,
        }),
      ),
      201,
    );
    const typed = bodyOf<AppointmentBody>(
      await keep(
        book(w.org, headers, {
          ...base,
          professional_id: w.one,
          start_time: "10:00",
          customer_name: TYPED_NAME,
          customer_phone: TYPED_PHONE,
        }),
      ),
      201,
    );
    // The refusals around them.
    const refusals = [
      await keep(
        book(w.org, headers, {
          ...base,
          professional_id: w.one,
          start_time: "09:00",
          customer_name: TYPED_NAME,
          customer_phone: TYPED_PHONE,
        }),
      ),
      await keep(
        book(w.org, headers, { ...base, start_time: "11:00", customer_id: theirCustomer }),
      ),
      await keep(
        book(w.org, headers, {
          ...base,
          start_time: "99:99",
          customer_name: TYPED_NAME,
          customer_phone: TYPED_PHONE,
          customer_email: CUSTOMER_EMAIL,
        }),
      ),
      await keep(act(w.org, headers, card.id, "cancel", { reason: "", note: CANCEL_REASON })),
    ];
    expect(refusals.map((r) => r.statusCode)).toEqual([409, 404, 400, 400]);

    // The life of the first one.
    await keep(act(w.org, headers, card.id, "confirm"));
    const moved = bodyOf<AppointmentBody>(
      await keep(act(w.org, headers, card.id, "reschedule", { date: WED, start_time: "15:00" })),
    );
    await keep(act(w.org, headers, moved.id, "cancel", { reason: CANCEL_REASON }));
    const late = await keep(act(w.org, headers, moved.id, "confirm"));
    expect(late.statusCode).toBe(409);

    // The trail: one event a write, by the login's membership, ids and codes only.
    const events = await auditOf(w.org);
    expect(events.map((e) => [e.action, e.entity_id])).toEqual([
      ["appointment.created", card.id],
      ["appointment.created", typed.id],
      ["appointment.confirmed", card.id],
      ["appointment.created", moved.id],
      ["appointment.rescheduled", card.id],
      ["appointment.cancelled", moved.id],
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
      calendar_id: w.calendar,
      service_id: w.service,
      professional_id: w.one,
      customer_id: w.customer,
      source: "manual",
    });
    expect(events[1]!.after_json).toMatchObject({ customer_id: null });
    expect(await auditOf(stranger.org)).toEqual([]);

    // What was typed is on the appointment, and nowhere else.
    const stored = await storedOf(w.org);
    expect(stored.some((row) => row.customer_name === TYPED_NAME)).toBe(true);
    expect(stored.some((row) => row.cancellation_reason === CANCEL_REASON)).toBe(true);

    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    // The log did see these requests: their addresses are in it, with ids and days only.
    expect(logged).toContain(`/agenda/appointments/${moved.id}/cancel`);
    expect(logged).toContain(`service_id=${w.service}&from=${TUE}&to=${WED}`);
    for (const value of NEVER_LOGGED) expect(logged, value).not.toContain(value);
    const trail = JSON.stringify(events);
    for (const value of NEVER_LOGGED) expect(trail, value).not.toContain(value);
    // An error says ids and codes; an address, ids and days.
    for (const res of answers) {
      if (res.statusCode >= 400) {
        for (const value of NEVER_LOGGED) expect(res.body, value).not.toContain(value);
      }
      for (const value of NEVER_LOGGED) {
        expect(JSON.stringify(res.headers), value).not.toContain(value);
      }
      // No answer of any status carries what the agenda never answers.
      for (const value of NEVER_ANSWERED) expect(res.body, value).not.toContain(value);
      expect(res.body).not.toContain(FOREIGN_CUSTOMER_NAME);
    }
  });
});

// ----- Where a rescheduled appointment went -----

describe("the appointment a reschedule replaced tells where it went", () => {
  /** The raw answer of one appointment: `replaced_by` is a key only this read has. */
  const read = async (organizationId: string, headers: Headers, id: string) =>
    bodyOf<Record<string, unknown>>(
      await get(agendaUrl(organizationId, `/appointments/${id}`), headers),
    );

  it("read by its id, it names the appointment that took its place; the new one names none", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);

    // Before the reschedule there is nothing to tell.
    expect(await read(w.org, headers, id)).toMatchObject({
      status: "scheduled",
      replaced_by: null,
    });

    const moved = await act(w.org, headers, id, "reschedule", { date: WED, start_time: "10:00" });
    const fresh = bodyOf<AppointmentBody>(moved);

    expect(await read(w.org, headers, id)).toMatchObject({
      id,
      status: "cancelled",
      cancellation_reason: "rescheduled",
      replaced_by: fresh.id,
    });
    expect(await read(w.org, headers, fresh.id)).toMatchObject({
      id: fresh.id,
      status: "scheduled",
      replaced_by: null,
    });
  });

  it("follows a second reschedule one step at a time", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const first = await seedOne(w);
    const second = bodyOf<AppointmentBody>(
      await act(w.org, headers, first, "reschedule", { date: WED, start_time: "10:00" }),
    ).id;
    const third = bodyOf<AppointmentBody>(
      await act(w.org, headers, second, "reschedule", { date: WED, start_time: "11:00" }),
    ).id;
    expect((await read(w.org, headers, first))["replaced_by"]).toBe(second);
    expect((await read(w.org, headers, second))["replaced_by"]).toBe(third);
    expect((await read(w.org, headers, third))["replaced_by"]).toBeNull();
  });

  it("an appointment that was only cancelled, whatever reason was typed, names none", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    await act(w.org, headers, id, "cancel", { reason: "rescheduled" });
    expect(await read(w.org, headers, id)).toMatchObject({
      status: "cancelled",
      cancellation_reason: "rescheduled",
      replaced_by: null,
    });
  });

  it("a reschedule that named no author left no record: null, never a guess", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const booking = await import("@/modules/calendar/booking.js");
    const moved = await booking.rescheduleAppointment(w.org, id, {
      date: WED,
      start_time: "10:00",
    });
    expect(moved.status).toBe("booked");
    expect(await read(w.org, headers, id)).toMatchObject({
      status: "cancelled",
      replaced_by: null,
    });
  });

  it("a professional is told only when the new appointment is its own", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const membershipId = await seedLogin(w.org, "professional_viewer");
    await linkProfessional(w.one, membershipId);
    const reception = asRole(w.org, "operator");
    const professional = asRole(w.org, "professional_viewer");

    // Moved within its own agenda: it is told.
    const mine = await seedOne(w);
    const stillMine = bodyOf<AppointmentBody>(
      await act(w.org, reception, mine, "reschedule", { date: WED, start_time: "10:00" }),
    ).id;
    expect((await read(w.org, professional, mine))["replaced_by"]).toBe(stillMine);

    // Moved to a colleague: the old one is still its own to read, the new one is not.
    const given = await seedOne(w, { startAt: sp(TUE, "11:00") });
    const theirs = bodyOf<AppointmentBody>(
      await act(w.org, reception, given, "reschedule", {
        date: WED,
        start_time: "11:00",
        professional_id: w.two,
      }),
    ).id;
    expect((await read(w.org, reception, given))["replaced_by"]).toBe(theirs);
    expect(await read(w.org, professional, given)).toMatchObject({
      status: "cancelled",
      replaced_by: null,
    });
    expect((await get(agendaUrl(w.org, `/appointments/${theirs}`), professional)).statusCode).toBe(
      404,
    );
  });

  it("only the read of one appointment has it: no list and no write's answer carries the key", async () => {
    const w = await seedWorld();
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w);
    const moved = await act(w.org, headers, id, "reschedule", { date: WED, start_time: "10:00" });
    expect(moved.json()).not.toHaveProperty("replaced_by");
    const list = bodyOf<{ items: Array<Record<string, unknown>> }>(
      await get(agendaUrl(w.org, `/appointments?from=${TUE}&to=${WED}`), headers),
    );
    expect(list.items.length).toBeGreaterThan(0);
    for (const item of list.items) expect(item).not.toHaveProperty("replaced_by");
    const repeat = await act(w.org, headers, bodyOf<AppointmentBody>(moved).id, "confirm");
    expect(repeat.json()).not.toHaveProperty("replaced_by");
  });

  it("a record of another organization, or one that names no appointment, is never followed", async () => {
    const w = await seedWorld();
    const other = await seedWorld({ name: "Another Organization" });
    await seedLogin(w.org, "operator");
    const headers = asRole(w.org, "operator");
    const id = await seedOne(w, { status: "cancelled", reason: "rescheduled" });
    const foreign = await seedOne(other);
    const record = (organizationId: string, replacedBy: unknown) =>
      pool.query(
        `INSERT INTO audit_events
           (id, organization_id, entity_type, entity_id, action, actor_type, after_json)
         VALUES ($1,$2,'appointment',$3,'appointment.rescheduled','user',$4::jsonb)`,
        [
          newId(),
          organizationId,
          id,
          JSON.stringify({ status: "cancelled", replaced_by: replacedBy }),
        ],
      );

    // Written in another organization's trail about this id: not read.
    await record(other.org, foreign);
    expect((await read(w.org, headers, id))["replaced_by"]).toBeNull();
    // Naming another organization's appointment, an id nobody has, and no id at all.
    for (const replacedBy of [foreign, newId(), "not-an-id", null, { id: foreign }]) {
      await record(w.org, replacedBy);
      expect((await read(w.org, headers, id))["replaced_by"], String(replacedBy)).toBeNull();
    }
  });
});
