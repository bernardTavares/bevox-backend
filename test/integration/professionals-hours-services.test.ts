/**
 * Integration test — a professional's working week and the services it is
 * linked to, over HTTP:
 *
 *   PUT /api/v1/organizations/{organization_id}/professionals/{id}/hours
 *   PUT /api/v1/organizations/{organization_id}/professionals/{id}/services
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
 *  - the week a person saves is the week the calendar's free slots are
 *    calculated from: with a break, with a day off, after a change and after
 *    the week is emptied;
 *  - who attends a service is decided per service: a service nobody is
 *    linked to is offered with everybody, and removing its last link opens it
 *    to everybody again;
 *  - appointments already booked are never moved, and nothing is refused
 *    because of them;
 *  - who may do what, on both routes: by role, by module and by kind of
 *    caller, and that a refused caller gets the same refusal whatever it asks
 *    about, with nothing written;
 *  - one organization never reads, links or names anything of another: a
 *    professional of another organization answers as one that does not exist,
 *    and a service of another organization as an id nobody has;
 *  - the revision is one for the professional, its hours and its services: a
 *    stale one is refused, several writes sent at once with one revision
 *    write once, and a week or a set equal to the stored one writes nothing;
 *  - two professionals saved at once with the same services in crossed order
 *    both go through;
 *  - no error, audit event or log line carries a name, an e-mail or a phone.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/professionals-hours-services.test.ts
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

// A synthetic professional and the services of the cases. The e-mail and the
// phone may not leave in any answer; none of these, nor the name of a
// service, may leave in an error, an audit event or a log line.
const NAME = "Zelda Testprofessional";
const EMAIL = "zelda.testprofessional@example.com";
const PHONE = "+00 000 000 0001";
const OTHER_NAME = "Quentin Otherprofessional";
const OTHER_EMAIL = "quentin.otherprofessional@example.com";
const OTHER_PHONE = "+00 000 000 0002";
const MY_SERVICE = "Synthetic Haircut Of Mine";
const MY_OTHER_SERVICE = "Synthetic Massage Of Mine";
const THEIR_SERVICE = "Synthetic Secret Of Theirs";
const CONTACT = [EMAIL, PHONE, OTHER_EMAIL, OTHER_PHONE];
const PERSONAL = [NAME, OTHER_NAME, ...CONTACT, MY_SERVICE, MY_OTHER_SERVICE, THEIR_SERVICE];

/**
 * The week the cases ask the calendar about: Sunday 2027-03-07 to Saturday
 * 2027-03-13, which has no holiday. `dateOf(1)` is its Monday.
 */
const WEEK_SUNDAY = 7;
const dateOf = (dayOfWeek: number) => `2027-03-${String(WEEK_SUNDAY + dayOfWeek).padStart(2, "0")}`;

interface DayBody {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start?: string | null;
  break_end?: string | null;
}
interface HoursDay {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start: string | null;
  break_end: string | null;
}
interface CardBody {
  id: string;
  organization_id: string;
  name: string;
  role_type: string;
  bio: string | null;
  is_bookable: boolean;
  can_take_handoffs: boolean;
  is_active: boolean;
  revision: number;
  timezone: string;
  hours: HoursDay[];
  services: Array<{ id: string; name: string; is_active: boolean }>;
}
interface ListBody {
  items: Array<{
    id: string;
    revision: number;
    hours_summary: Array<{
      day_of_week: number;
      start_time: string | null;
      end_time: string | null;
    }>;
  }>;
}
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface StoredDay {
  organization_id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start: string | null;
  break_end: string | null;
}
interface StoredLink {
  id: string;
  organization_id: string;
  service_id: string;
  is_primary: boolean;
  custom_price_amount: string | null;
  custom_duration_minutes: number | null;
  created_at: Date;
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
  await pool.query(`DELETE FROM appointments`);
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

async function seedOrganization(status = "active"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR',$2)`,
    [id, status],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A login's membership in the organization, with the role; returns the membership id. */
async function seedLogin(organizationId: string, role: string, clerkUserId: string) {
  const member = await seedMember(pool, { organizationId, role, clerkUserId });
  return member.membershipId;
}

/** A professional written straight to the table, with a contact, at revision 1. */
async function seedProfessional(
  organizationId: string,
  over: { name?: string; email?: string; phone?: string; isBookable?: boolean } = {},
) {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals
       (id, organization_id, name, email, phone, role_type, is_bookable, is_active)
     VALUES ($1,$2,$3,$4,$5,'provider',$6,true)`,
    [
      id,
      organizationId,
      over.name ?? NAME,
      over.email ?? EMAIL,
      over.phone ?? PHONE,
      over.isBookable ?? true,
    ],
  );
  return id;
}

/** A row of working hours written straight to the table, under the organization named. */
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

/** A service of thirty minutes. */
async function seedService(organizationId: string, name: string, isActive = true) {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
     VALUES ($1,$2,$3,30,'BRL',$4)`,
    [id, organizationId, name, isActive],
  );
  return id;
}

/** A link written straight to the table, under the organization named, with what it carries. */
async function seedLink(
  organizationId: string,
  professionalId: string,
  serviceId: string,
  carries: { isPrimary?: boolean; price?: string | null; duration?: number | null } = {},
) {
  const id = newId();
  await pool.query(
    `INSERT INTO professional_services
       (id, organization_id, professional_id, service_id, is_primary, custom_price_amount,
        custom_duration_minutes, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'2026-01-01T00:00:00Z')`,
    [
      id,
      organizationId,
      professionalId,
      serviceId,
      carries.isPrimary ?? false,
      carries.price ?? null,
      carries.duration ?? null,
    ],
  );
  return id;
}

async function seedCalendar(organizationId: string) {
  const id = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone, is_active)
     VALUES ($1,$2,'Example Calendar','America/Sao_Paulo',true)`,
    [id, organizationId],
  );
  return id;
}

/** An appointment of thirty minutes, written straight to the table; returns its id. */
async function seedAppointment(
  organizationId: string,
  calendarId: string,
  serviceId: string,
  professionalId: string,
  startAt: string,
) {
  const id = newId();
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_name,
        start_at, end_at, status, source)
     VALUES ($1,$2,$3,$4,$5,'Synthetic Customer',$6::timestamptz,
             $6::timestamptz + interval '30 minutes','scheduled','manual')`,
    [id, organizationId, calendarId, serviceId, professionalId, startAt],
  );
  return id;
}

async function appointmentRow(id: string): Promise<Record<string, unknown>> {
  const res = await pool.query(`SELECT * FROM appointments WHERE id = $1`, [id]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0] as Record<string, unknown>;
}

async function revisionOf(professionalId: string): Promise<number> {
  const res = await pool.query<{ revision: number }>(
    `SELECT revision FROM professionals WHERE id = $1`,
    [professionalId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]!.revision;
}

/** Every row of working hours that names the professional, by day, whatever organization it names. */
async function storedWeek(professionalId: string): Promise<StoredDay[]> {
  const res = await pool.query<StoredDay>(
    `SELECT organization_id, day_of_week, start_time::text, end_time::text,
            break_start::text, break_end::text
       FROM professional_schedules WHERE professional_id = $1 ORDER BY day_of_week`,
    [professionalId],
  );
  return res.rows;
}

/** Every link that names the professional, by service, whatever organization it names. */
async function storedLinks(professionalId: string): Promise<StoredLink[]> {
  const res = await pool.query<StoredLink>(
    `SELECT id, organization_id, service_id, is_primary, custom_price_amount,
            custom_duration_minutes, created_at
       FROM professional_services WHERE professional_id = $1 ORDER BY service_id, organization_id`,
    [professionalId],
  );
  return res.rows;
}

const linkedServices = async (professionalId: string) =>
  (await storedLinks(professionalId)).map((link) => link.service_id);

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
const hoursUrl = (organizationId: string, professionalId: string) =>
  professionalsUrl(organizationId, `/${professionalId}/hours`);
const servicesUrl = (organizationId: string, professionalId: string) =>
  professionalsUrl(organizationId, `/${professionalId}/services`);

type Headers = Record<string, string>;
const asLogin = (organizationId: string, clerkUserId: string): Headers => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const bearer = (value: string): Headers => ({ authorization: `Bearer ${value}` });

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

/** Saves a professional's working week. No Idempotency-Key: a PUT takes none. */
const putHours = (org: string, id: string, headers: Headers, baseRevision: number, days: unknown) =>
  call("PUT", hoursUrl(org, id), headers, { base_revision: baseRevision, days });

/** Saves the services a professional is linked to. */
const putServices = (
  org: string,
  id: string,
  headers: Headers,
  baseRevision: number,
  serviceIds: unknown,
) =>
  call("PUT", servicesUrl(org, id), headers, {
    base_revision: baseRevision,
    service_ids: serviceIds,
  });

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

/** The paths of the fields a 400 names. */
function issuePaths(res: LightMyRequestResponse): string[] {
  expect(res.statusCode, res.body).toBe(400);
  expect(errorOf(res).code).toBe("INVALID_INPUT");
  const issues = (errorOf(res).details?.["issues"] ?? []) as Array<{ path: string }>;
  return issues.map((issue) => issue.path);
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

/** An organization with its owner, a calendar and a service of thirty minutes. */
async function withAgenda() {
  const base = await withOwner();
  const calendar = await seedCalendar(base.org);
  const service = await seedService(base.org, MY_SERVICE);
  return { ...base, calendar, service };
}

interface OfferedSlot {
  start: string;
  professionals: string[];
}

/**
 * The free slots the calendar calculates for the week of the cases and one
 * service, by day of the week: the start of each slot and who is free in it.
 */
async function offeredWeek(
  org: string,
  calendar: string,
  service: string,
  headers: Headers,
): Promise<OfferedSlot[][]> {
  const res = await call(
    "GET",
    `/api/v1/organizations/${org}/calendars/${calendar}/availability?service_id=${service}&date_from=${dateOf(0)}&date_to=${dateOf(6)}`,
    headers,
  );
  const body = bodyOf<{
    days: Array<{
      date: string;
      slots: Array<{ start_time: string; available_members: Array<{ professional_id: string }> }>;
    }>;
  }>(res);
  expect(body.days.map((day) => day.date)).toEqual([0, 1, 2, 3, 4, 5, 6].map(dateOf));
  return body.days.map((day) =>
    day.slots.map((slot) => ({
      start: slot.start_time,
      professionals: slot.available_members.map((member) => member.professional_id).sort(),
    })),
  );
}

/** The starts of the slots one professional is free in, by day of the week. */
async function startsOf(
  org: string,
  calendar: string,
  service: string,
  headers: Headers,
  professionalId: string,
): Promise<string[][]> {
  const week = await offeredWeek(org, calendar, service, headers);
  return week.map((day) =>
    day.filter((slot) => slot.professionals.includes(professionalId)).map((slot) => slot.start),
  );
}

/** Who is offered at all in the week, for a service. */
async function whoAttends(org: string, calendar: string, service: string, headers: Headers) {
  const week = await offeredWeek(org, calendar, service, headers);
  return [...new Set(week.flat().flatMap((slot) => slot.professionals))].sort();
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const clock = (total: number) =>
  `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

/**
 * The starts of the thirty-minute slots a saved week gives, by day of the
 * week, written from what the week says and not from how the server counts:
 * a slot fits between the start and the break, or between the break and the
 * end, and a day that was not saved has none.
 */
function slotsOfWeek(days: DayBody[]): string[][] {
  return [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => {
    const day = days.find((candidate) => candidate.day_of_week === dayOfWeek);
    if (!day) return [];
    const periods: Array<[number, number]> =
      day.break_start && day.break_end
        ? [
            [minutes(day.start_time), minutes(day.break_start)],
            [minutes(day.break_end), minutes(day.end_time)],
          ]
        : [[minutes(day.start_time), minutes(day.end_time)]];
    const starts: string[] = [];
    for (const [from, to] of periods) {
      for (let start = from; start + 30 <= to; start += 30) starts.push(clock(start));
    }
    return starts;
  });
}

/** A week as the card answers it: by day, with a null break when there is none. */
function asAnswered(days: DayBody[]): HoursDay[] {
  return [...days]
    .sort((a, b) => a.day_of_week - b.day_of_week)
    .map((day) => ({
      day_of_week: day.day_of_week,
      start_time: day.start_time,
      end_time: day.end_time,
      break_start: day.break_start ?? null,
      break_end: day.break_end ?? null,
    }));
}

/** A week as the table holds it, under one organization. */
function asStored(org: string, days: DayBody[]): StoredDay[] {
  const seconds = (time: string | null | undefined) => (time ? `${time}:00` : null);
  return asAnswered(days).map((day) => ({
    organization_id: org,
    day_of_week: day.day_of_week,
    start_time: `${day.start_time}:00`,
    end_time: `${day.end_time}:00`,
    break_start: seconds(day.break_start),
    break_end: seconds(day.break_end),
  }));
}

const MONDAY: DayBody = { day_of_week: 1, start_time: "09:00", end_time: "18:00" };

/** What a caller is expected to get on the two routes. */
type Outcome =
  | "allowed"
  | { status: 401 | 403 | 404; details?: Record<string, unknown> | null; code?: string };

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
  // A refusal never says anything of a professional or of a service.
  for (const personal of PERSONAL) expect(res.body, what).not.toContain(personal);
}

/**
 * Calls the two routes as one caller, each on a professional of its own, and
 * checks each answer and what was written.
 */
async function exerciseBothRoutes(
  org: string,
  who: string,
  headers: Headers,
  outcome: Outcome,
): Promise<void> {
  const forHours = await seedProfessional(org, { name: "For Hours" });
  const forServices = await seedProfessional(org, { name: "For Services" });
  const service = await seedService(org, "Service To Link");
  const events = (await auditOfProfessionals()).length;

  const hours = await putHours(org, forHours, headers, 1, [MONDAY]);
  const services = await putServices(org, forServices, headers, 1, [service]);

  if (outcome === "allowed") {
    expect(bodyOf<CardBody>(hours).hours, who).toEqual(asAnswered([MONDAY]));
    expect(bodyOf<CardBody>(services).services, who).toEqual([
      { id: service, name: "Service To Link", is_active: true },
    ]);
    expect(await storedWeek(forHours), who).toEqual(asStored(org, [MONDAY]));
    expect(await linkedServices(forServices), who).toEqual([service]);
    expect(await revisionOf(forHours), who).toBe(2);
    expect(await revisionOf(forServices), who).toBe(2);
    expect((await auditOfProfessionals()).length, who).toBe(events + 2);
    return;
  }
  expectRefused(hours, outcome, `${who} PUT hours`);
  expectRefused(services, outcome, `${who} PUT services`);
  // Nothing was written: no row, no revision, no event.
  expect(await storedWeek(forHours), who).toEqual([]);
  expect(await storedLinks(forServices), who).toEqual([]);
  expect(await revisionOf(forHours), who).toBe(1);
  expect(await revisionOf(forServices), who).toBe(1);
  expect((await auditOfProfessionals()).length, who).toBe(events);
}

// ----- What the calendar calculates is what was saved -----

describe("the week a person saves is the week the free slots are calculated from", () => {
  it("is a Sunday-to-Saturday week without a holiday that the cases ask about", async () => {
    expect(new Date(`${dateOf(0)}T12:00:00Z`).getUTCDay()).toBe(0);
    expect(new Date(`${dateOf(6)}T12:00:00Z`).getUTCDay()).toBe(6);
    const holidays = await pool.query(`SELECT 1 FROM system_holidays`);
    expect(holidays.rows).toEqual([]);
  });

  it("with a break, without one and with days off: every slot offered, and no other", async () => {
    const { org, owner, ownerH, calendar, service } = await withAgenda();
    const id = await seedProfessional(org);
    // Nothing saved yet: the calendar offers nothing with this professional.
    expect(await startsOf(org, calendar, service, ownerH, id)).toEqual([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
    ]);

    const week: DayBody[] = [
      { ...MONDAY, break_start: "12:00", break_end: "13:00" },
      { day_of_week: 2, start_time: "08:00", end_time: "12:00" },
      // The break touches the start of the period, and the end is off the half hour.
      {
        day_of_week: 6,
        start_time: "10:00",
        end_time: "12:15",
        break_start: "10:00",
        break_end: "10:30",
      },
    ];
    const card = bodyOf<CardBody>(await putHours(org, id, ownerH, 1, week));
    expect(card).toMatchObject({ id, revision: 2, timezone: "America/Sao_Paulo" });
    expect(card.hours).toEqual(asAnswered(week));
    expect(await storedWeek(id)).toEqual(asStored(org, week));

    const offered = await startsOf(org, calendar, service, ownerH, id);
    expect(offered).toEqual(slotsOfWeek(week));
    // The same, written out: Monday stops for the break, Sunday and Wednesday to Friday are off.
    expect(offered[0]).toEqual([]);
    expect(offered[1]).toEqual([
      "09:00",
      "09:30",
      "10:00",
      "10:30",
      "11:00",
      "11:30",
      "13:00",
      "13:30",
      "14:00",
      "14:30",
      "15:00",
      "15:30",
      "16:00",
      "16:30",
      "17:00",
      "17:30",
    ]);
    expect(offered[2]).toEqual([
      "08:00",
      "08:30",
      "09:00",
      "09:30",
      "10:00",
      "10:30",
      "11:00",
      "11:30",
    ]);
    expect(offered.slice(3, 6)).toEqual([[], [], []]);
    expect(offered[6]).toEqual(["10:30", "11:00", "11:30"]);

    // The card read again and the line of the list say the same week.
    expect(bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH))).toEqual(
      card,
    );
    const line = bodyOf<ListBody>(await call("GET", professionalsUrl(org), ownerH)).items[0]!;
    expect(line.revision).toBe(2);
    expect(line.hours_summary.filter((day) => day.start_time !== null)).toEqual([
      { day_of_week: 1, start_time: "09:00", end_time: "18:00" },
      { day_of_week: 2, start_time: "08:00", end_time: "12:00" },
      { day_of_week: 6, start_time: "10:00", end_time: "12:15" },
    ]);

    // The event names the days that changed and who did it: no time of day.
    expect(await auditOfProfessionals()).toEqual([
      {
        organization_id: org,
        action: "professional.hours_changed",
        entity_type: "professional",
        entity_id: id,
        actor_type: "user",
        actor_id: owner,
        reason_text: null,
        before_json: null,
        after_json: { days: [1, 2, 6] },
      },
    ]);
  });

  it("a later week replaces the whole of the earlier one: a day left out becomes a day off", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const id = await seedProfessional(org);
    const first: DayBody[] = [
      { ...MONDAY, break_start: "12:00", break_end: "13:00" },
      { day_of_week: 2, start_time: "08:00", end_time: "12:00" },
      { day_of_week: 5, start_time: "14:00", end_time: "16:00" },
    ];
    bodyOf(await putHours(org, id, ownerH, 1, first));
    expect(await startsOf(org, calendar, service, ownerH, id)).toEqual(slotsOfWeek(first));

    // Monday loses its break, Tuesday is left out, Wednesday enters, Friday stays as it is.
    const second: DayBody[] = [
      { day_of_week: 5, start_time: "14:00", end_time: "16:00" },
      {
        day_of_week: 3,
        start_time: "07:00",
        end_time: "08:00",
        break_start: null,
        break_end: null,
      },
      MONDAY,
    ];
    const card = bodyOf<CardBody>(await putHours(org, id, ownerH, 2, second));
    expect(card.revision).toBe(3);
    expect(card.hours).toEqual(asAnswered(second));
    expect(await storedWeek(id)).toEqual(asStored(org, second));
    const offered = await startsOf(org, calendar, service, ownerH, id);
    expect(offered).toEqual(slotsOfWeek(second));
    expect(offered[1]).toContain("12:00");
    expect(offered[1]).toContain("12:30");
    expect(offered[2]).toEqual([]);
    expect(offered[3]).toEqual(["07:00", "07:30"]);
    expect((await auditOfProfessionals()).map((event) => event.after_json)).toEqual([
      { days: [1, 2, 5] },
      // Friday was sent as it is stored: it is not a day that changed.
      { days: [1, 2, 3] },
    ]);

    // A week with no working day: the calendar offers nothing with this professional.
    const empty = bodyOf<CardBody>(await putHours(org, id, ownerH, 3, []));
    expect(empty).toMatchObject({ revision: 4, hours: [] });
    expect(await storedWeek(id)).toEqual([]);
    expect(await startsOf(org, calendar, service, ownerH, id)).toEqual([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
  });

  it("a break that fills the day, and the seven days at once", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const id = await seedProfessional(org);
    const week: DayBody[] = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      day_of_week: dayOfWeek,
      start_time: "00:00",
      end_time: "23:55",
    }));
    // The break may touch both ends: the day is saved, and nothing is offered in it.
    week[4] = {
      ...week[4]!,
      start_time: "09:00",
      end_time: "10:00",
      break_start: "09:00",
      break_end: "10:00",
    };
    const card = bodyOf<CardBody>(await putHours(org, id, ownerH, 1, week));
    expect(card.hours).toEqual(asAnswered(week));
    const offered = await startsOf(org, calendar, service, ownerH, id);
    expect(offered).toEqual(slotsOfWeek(week));
    expect(offered[4]).toEqual([]);
    expect(offered[0]).toHaveLength(47);
    expect(offered[0]![46]).toBe("23:00");
  });

  it("each professional has its own week: saving one leaves the other's as it is", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const first = await seedProfessional(org);
    const second = await seedProfessional(org, { name: OTHER_NAME });
    const hers: DayBody[] = [{ day_of_week: 1, start_time: "09:00", end_time: "10:00" }];
    const his: DayBody[] = [{ day_of_week: 1, start_time: "09:30", end_time: "11:00" }];
    bodyOf(await putHours(org, first, ownerH, 1, hers));
    bodyOf(await putHours(org, second, ownerH, 1, his));

    expect((await offeredWeek(org, calendar, service, ownerH))[1]).toEqual([
      { start: "09:00", professionals: [first] },
      { start: "09:30", professionals: [first, second].sort() },
      { start: "10:00", professionals: [second] },
      { start: "10:30", professionals: [second] },
    ]);
    bodyOf(await putHours(org, first, ownerH, 2, []));
    expect(await storedWeek(second)).toEqual(asStored(org, his));
    expect(await revisionOf(second)).toBe(2);
    expect((await offeredWeek(org, calendar, service, ownerH))[1]).toEqual([
      { start: "09:30", professionals: [second] },
      { start: "10:00", professionals: [second] },
      { start: "10:30", professionals: [second] },
    ]);
  });
});

// ----- The rules of a week -----

describe("the rules of a working week", () => {
  it("refuses a week against the rules, naming the day and the field, and writes nothing", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    await seedHours(org, id, 4, "10:00", "11:00");
    const before = await storedWeek(id);

    const cases: Array<[string, unknown, string[]]> = [
      ["a day twice", [MONDAY, MONDAY], ["days.1.day_of_week"]],
      ["a day out of the week", [{ ...MONDAY, day_of_week: 7 }], ["days.0.day_of_week"]],
      ["half a day", [{ ...MONDAY, day_of_week: 1.5 }], ["days.0.day_of_week"]],
      ["a time off the step", [{ ...MONDAY, start_time: "09:01" }], ["days.0.start_time"]],
      ["a time with seconds", [{ ...MONDAY, end_time: "18:00:00" }], ["days.0.end_time"]],
      ["midnight as 24:00", [{ ...MONDAY, end_time: "24:00" }], ["days.0.end_time"]],
      ["the end before the start", [{ ...MONDAY, end_time: "08:00" }], ["days.0.end_time"]],
      ["no time between them", [{ ...MONDAY, end_time: "09:00" }], ["days.0.end_time"]],
      ["a break without its end", [{ ...MONDAY, break_start: "12:00" }], ["days.0.break_end"]],
      [
        "a break without its start",
        [{ ...MONDAY, break_start: null, break_end: "13:00" }],
        ["days.0.break_start"],
      ],
      [
        "a break before the period",
        [{ ...MONDAY, break_start: "08:30", break_end: "09:30" }],
        ["days.0.break_start"],
      ],
      [
        "a break after the period",
        [{ ...MONDAY, break_start: "17:30", break_end: "18:30" }],
        ["days.0.break_end"],
      ],
      [
        "a break that ends before it starts",
        [{ ...MONDAY, break_start: "13:00", break_end: "12:00" }],
        ["days.0.break_end"],
      ],
      [
        "a good day beside a bad one",
        [MONDAY, { day_of_week: 2, start_time: "10:00", end_time: "09:00" }],
        ["days.1.end_time"],
      ],
    ];
    for (const [what, days, paths] of cases) {
      const res = await putHours(org, id, ownerH, 1, days);
      expect(issuePaths(res), what).toEqual(paths);
    }

    // Out of its format: the same refusal, before the rules are looked at.
    for (const body of [
      {},
      { days: [MONDAY] },
      { base_revision: 1 },
      { base_revision: 0, days: [] },
      { base_revision: 1, days: [{ day_of_week: 1 }] },
      { base_revision: 1, days: [{ ...MONDAY, start_time: 900 }] },
      { base_revision: 1, days: [{ ...MONDAY, note: "a word" }] },
      { base_revision: 1, days: [MONDAY], organization_id: newId() },
      { base_revision: 1, days: [MONDAY], revision: 9 },
      {
        base_revision: 1,
        days: [0, 1, 2, 3, 4, 5, 6, 0].map((day) => ({ ...MONDAY, day_of_week: day })),
      },
    ]) {
      const res = await call("PUT", hoursUrl(org, id), ownerH, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    const notUuid = await putHours(org, "not-a-uuid", ownerH, 1, [MONDAY]);
    expect(notUuid.statusCode).toBe(400);

    expect(await storedWeek(id)).toEqual(before);
    expect(await revisionOf(id)).toBe(1);
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("times already stored off the step are shown as they are, and a save replaces them", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const id = await seedProfessional(org);
    await seedHours(org, id, 1, "09:07", "18:00");
    const card = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH));
    expect(card.hours).toEqual(asAnswered([{ ...MONDAY, start_time: "09:07" }]));
    // What the card shows cannot be sent back: the step is asked of every write.
    expect(issuePaths(await putHours(org, id, ownerH, 1, card.hours))).toEqual([
      "days.0.start_time",
    ]);
    bodyOf(await putHours(org, id, ownerH, 1, [{ ...MONDAY, start_time: "09:05" }]));
    expect((await startsOf(org, calendar, service, ownerH, id))[1]![0]).toBe("09:05");
  });
});

// ----- Appointments already booked -----

describe("appointments already booked", () => {
  it("do not move, and nothing is refused because of them", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const other = await seedService(org, MY_OTHER_SERVICE);
    const id = await seedProfessional(org);
    bodyOf(await putHours(org, id, ownerH, 1, [MONDAY]));
    bodyOf(await putServices(org, id, ownerH, 2, [service]));
    // Monday at 10:00 in the business's time, and Thursday at 15:00, when it never worked.
    const monday = await seedAppointment(org, calendar, service, id, `${dateOf(1)}T13:00:00Z`);
    const thursday = await seedAppointment(org, calendar, service, id, `${dateOf(4)}T18:00:00Z`);
    const before = [await appointmentRow(monday), await appointmentRow(thursday)];
    // The slot booked is not offered again, and the ones around it are.
    const taken = (await startsOf(org, calendar, service, ownerH, id))[1]!;
    expect(taken).not.toContain("10:00");
    expect(taken).toContain("09:30");
    expect(taken).toContain("10:30");

    // Monday becomes a day off, then a day that ends before the appointment starts.
    bodyOf(
      await putHours(org, id, ownerH, 3, [
        { day_of_week: 2, start_time: "09:00", end_time: "12:00" },
      ]),
    );
    bodyOf(await putHours(org, id, ownerH, 4, [{ ...MONDAY, end_time: "09:30" }]));
    // The service of the appointments is taken from the professional, and another given.
    bodyOf(await putServices(org, id, ownerH, 5, []));
    bodyOf(await putServices(org, id, ownerH, 6, [other]));
    // And an empty week.
    bodyOf(await putHours(org, id, ownerH, 7, []));

    expect([await appointmentRow(monday), await appointmentRow(thursday)]).toEqual(before);

    // With the hours back, the appointment is still there and still holds its slot.
    bodyOf(await putHours(org, id, ownerH, 8, [MONDAY]));
    bodyOf(await putServices(org, id, ownerH, 9, [service]));
    const again = (await startsOf(org, calendar, service, ownerH, id))[1]!;
    expect(again).not.toContain("10:00");
    expect(again).toContain("10:30");
    expect([await appointmentRow(monday), await appointmentRow(thursday)]).toEqual(before);
  });
});

// ----- The services a professional attends -----

describe("the services a professional is linked to", () => {
  it("replaces the set: what leaves is removed, what enters is added, and the card says it by name", async () => {
    const { org, owner, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const zumba = await seedService(org, "zumba of the tests");
    const corte = await seedService(org, "Corte of the tests");
    const inactive = await seedService(org, "An inactive one of the tests", false);

    const first = bodyOf<CardBody>(await putServices(org, id, ownerH, 1, [zumba, corte]));
    expect(first.revision).toBe(2);
    expect(first.services).toEqual([
      { id: corte, name: "Corte of the tests", is_active: true },
      { id: zumba, name: "zumba of the tests", is_active: true },
    ]);
    expect(await linkedServices(id)).toEqual([zumba, corte].sort());
    for (const link of await storedLinks(id)) {
      expect(link).toMatchObject({
        organization_id: org,
        is_primary: false,
        custom_price_amount: null,
        custom_duration_minutes: null,
      });
    }

    // An inactive service may be linked: the card shows it as inactive.
    const second = bodyOf<CardBody>(await putServices(org, id, ownerH, 2, [inactive, zumba]));
    expect(second.revision).toBe(3);
    expect(second.services).toEqual([
      { id: inactive, name: "An inactive one of the tests", is_active: false },
      { id: zumba, name: "zumba of the tests", is_active: true },
    ]);
    expect(await linkedServices(id)).toEqual([inactive, zumba].sort());

    const none = bodyOf<CardBody>(await putServices(org, id, ownerH, 3, []));
    expect(none).toMatchObject({ revision: 4, services: [] });
    expect(await storedLinks(id)).toEqual([]);

    const events = await auditOfProfessionals();
    expect(events.map((event) => [event.action, event.after_json])).toEqual([
      ["professional.services_changed", { added: [zumba, corte].sort(), removed: [] }],
      ["professional.services_changed", { added: [inactive], removed: [corte] }],
      ["professional.services_changed", { added: [], removed: [inactive, zumba].sort() }],
    ]);
    for (const event of events) {
      expect(event).toMatchObject({
        organization_id: org,
        entity_type: "professional",
        entity_id: id,
        actor_type: "user",
        actor_id: owner,
        before_json: null,
      });
    }
    // The card read again says the same.
    expect(bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH))).toEqual(
      none,
    );
  });

  it("a link that stays keeps what it carries: its row, whether it is the primary, its own price and duration", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const kept = await seedService(org, "Kept");
    const left = await seedService(org, "Left");
    const entered = await seedService(org, "Entered");
    const keptLink = await seedLink(org, id, kept, {
      isPrimary: true,
      price: "123.45",
      duration: 50,
    });
    await seedLink(org, id, left, { isPrimary: false, price: "10.00", duration: 20 });
    const before = (await storedLinks(id)).find((link) => link.id === keptLink)!;

    bodyOf(await putServices(org, id, ownerH, 1, [entered, kept]));
    const after = await storedLinks(id);
    expect(after.map((link) => link.service_id)).toEqual([kept, entered].sort());
    // The same row, to the last column: it was not removed and written again.
    expect(after.find((link) => link.service_id === kept)).toEqual(before);
    expect(before).toMatchObject({
      is_primary: true,
      custom_price_amount: "123.45",
      custom_duration_minutes: 50,
    });
    // The one that entered starts with nothing of its own.
    expect(after.find((link) => link.service_id === entered)).toMatchObject({
      organization_id: org,
      is_primary: false,
      custom_price_amount: null,
      custom_duration_minutes: null,
    });

    // Sent back and forth, it is still that row.
    bodyOf(await putServices(org, id, ownerH, 2, [kept]));
    bodyOf(await putServices(org, id, ownerH, 3, [kept, left]));
    expect((await storedLinks(id)).find((link) => link.service_id === kept)).toEqual(before);
    // The one that left and came back is a new link: what it carried went with it.
    expect((await storedLinks(id)).find((link) => link.service_id === left)).toMatchObject({
      custom_price_amount: null,
      custom_duration_minutes: null,
    });
  });

  it("refuses a list out of its format, an id twice and more than 200 ids, and writes nothing", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const service = await seedService(org, MY_SERVICE);
    await seedLink(org, id, service);
    const before = await storedLinks(id);

    expect(issuePaths(await putServices(org, id, ownerH, 1, [service, service]))).toEqual([
      "service_ids.1",
    ]);
    expect(
      issuePaths(await putServices(org, id, ownerH, 1, [service, service.toUpperCase()])),
    ).toEqual(["service_ids.1"]);
    for (const body of [
      {},
      { service_ids: [service] },
      { base_revision: 1 },
      { base_revision: 0, service_ids: [service] },
      { base_revision: 1, service_ids: service },
      { base_revision: 1, service_ids: ["not-a-uuid"] },
      { base_revision: 1, service_ids: [null] },
      { base_revision: 1, service_ids: Array.from({ length: 201 }, () => newId()) },
      { base_revision: 1, service_ids: [service], organization_id: newId() },
      { base_revision: 1, service_ids: [service], is_primary: true },
    ]) {
      const res = await call("PUT", servicesUrl(org, id), ownerH, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 120)).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect((await putServices(org, "not-a-uuid", ownerH, 1, [service])).statusCode).toBe(400);

    expect(await storedLinks(id)).toEqual(before);
    expect(await revisionOf(id)).toBe(1);
    expect(await auditOfProfessionals()).toEqual([]);
  });
});

// ----- Who attends a service -----

describe("who attends a service is decided per service", () => {
  it("nobody linked: everybody; somebody linked: only those; the last link removed: everybody again", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const massage = await seedService(org, MY_OTHER_SERVICE);
    const ana = await seedProfessional(org, { name: "Ana Of The Tests" });
    const bia = await seedProfessional(org, { name: "Bia Of The Tests" });
    const everybody = [ana, bia].sort();
    bodyOf(await putHours(org, ana, ownerH, 1, [MONDAY]));
    bodyOf(await putHours(org, bia, ownerH, 1, [MONDAY]));
    const attends = (which: string) => whoAttends(org, calendar, which, ownerH);

    // Nobody is linked to anything: both attend both.
    expect(await attends(service)).toEqual(everybody);
    expect(await attends(massage)).toEqual(everybody);

    // Ana is linked to the haircut: only she attends it. The massage is as it was.
    const linked = bodyOf<CardBody>(await putServices(org, ana, ownerH, 2, [service]));
    expect(await attends(service)).toEqual([ana]);
    expect(await attends(massage)).toEqual(everybody);
    // Bia's card says she is linked to nothing, and she no longer attends the haircut.
    const bias = bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${bia}`), ownerH));
    expect(bias.services).toEqual([]);
    expect(bias.revision).toBe(2);

    // Bia linked too: both again, now because both are linked.
    bodyOf(await putServices(org, bia, ownerH, 2, [service, massage]));
    expect(await attends(service)).toEqual(everybody);
    expect(await attends(massage)).toEqual([bia]);

    // Bia leaves both: the haircut is Ana's alone, and the massage, with its
    // last link gone, is attended by everybody again.
    bodyOf(await putServices(org, bia, ownerH, 3, []));
    expect(await attends(service)).toEqual([ana]);
    expect(await attends(massage)).toEqual(everybody);

    // Ana's last link is removed: the server does what was asked, and the
    // haircut is open to everybody, Bia included, though nobody linked her.
    const unlinked = bodyOf<CardBody>(await putServices(org, ana, ownerH, linked.revision, []));
    expect(unlinked.services).toEqual([]);
    expect(await attends(service)).toEqual(everybody);

    // The answer is the card and nothing else: it says which services this
    // professional is linked to, not who else is linked to each of them.
    expect(Object.keys(unlinked).sort()).toEqual(
      [
        "bio",
        "can_take_handoffs",
        "hours",
        "id",
        "is_active",
        "is_bookable",
        "name",
        "organization_id",
        "revision",
        "role_type",
        "services",
        "timezone",
      ].sort(),
    );
    expect(Object.keys(linked.services[0]!).sort()).toEqual(["id", "is_active", "name"]);
  });

  it("a link of somebody out of the agenda does not close a service to the others", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const ana = await seedProfessional(org, { name: "Ana Of The Tests" });
    const out = await seedProfessional(org, { name: "Out Of The Agenda", isBookable: false });
    bodyOf(await putHours(org, ana, ownerH, 1, [MONDAY]));
    bodyOf(await putHours(org, out, ownerH, 1, [MONDAY]));
    bodyOf(await putServices(org, out, ownerH, 2, [service]));
    // The only one linked does not receive appointments: the service is everybody's.
    expect(await whoAttends(org, calendar, service, ownerH)).toEqual([ana]);
  });
});

// ----- Who may do what -----

describe("who may save the hours and the services of a professional", () => {
  it("a login: owner and admin save, reception and a professional do not", async () => {
    const { org, ownerH } = await withOwner();
    await seedLogin(org, "admin", ADMIN_LOGIN);
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    await seedLogin(org, "professional_viewer", VIEWER_LOGIN);

    await exerciseBothRoutes(org, "owner", ownerH, "allowed");
    await exerciseBothRoutes(org, "admin", asLogin(org, ADMIN_LOGIN), "allowed");
    await exerciseBothRoutes(org, "reception", asLogin(org, OPERATOR_LOGIN), REQUIRES_ADMIN);
    await exerciseBothRoutes(org, "professional", asLogin(org, VIEWER_LOGIN), REQUIRES_ADMIN);
  });

  it("a login without the module is refused, whatever its role", async () => {
    const { org } = await withOwner();
    const admin = await seedLogin(org, "admin", ADMIN_WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, admin, { remove_modules: ["professionals"] });
    const operator = await seedLogin(org, "operator", OPERATOR_WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, operator, { remove_modules: ["professionals"] });

    await exerciseBothRoutes(
      org,
      "admin without the module",
      asLogin(org, ADMIN_WITHOUT_MODULE_LOGIN),
      WITHOUT_MODULE,
    );
    // A login's role is judged first: below the minimum it is told the role, not the module.
    await exerciseBothRoutes(
      org,
      "operator without the module",
      asLogin(org, OPERATOR_WITHOUT_MODULE_LOGIN),
      REQUIRES_ADMIN,
    );
  });

  it("a partner's person: by the role and the modules of its access, never by what its token asks alone", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);

    const admin = await personToken(p, org, "admin", ["professionals"], "admin");
    await exerciseBothRoutes(org, "person admin", bearer(admin), "allowed");
    // The person is the author, under its partner.
    const events = await auditOfProfessionals();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.actor_type).toBe("partner");
      expect(event.actor_id).toBe(p.partnerId);
      expect(typeof event.after_json?.["partner_person_id"]).toBe("string");
    }

    const operator = await personToken(p, org, "operator", ["professionals"], "operator");
    await exerciseBothRoutes(org, "person operator", bearer(operator), REQUIRES_ADMIN);

    // An admin whose partner did not ask for the module does not have it.
    const elsewhere = await personToken(p, org, "admin", ["faq", "services"], "admin-elsewhere");
    await exerciseBothRoutes(
      org,
      "person admin without the module",
      bearer(elsewhere),
      WITHOUT_MODULE,
    );

    // The module is taken from the stored membership: the token that still asks for it is refused.
    await pool.query(
      `UPDATE memberships SET adjustments = $1::jsonb
        WHERE id IN (SELECT membership_id FROM partner_people
                      WHERE organization_id = $2 AND external_id = 'person-admin')`,
      [JSON.stringify({ remove_modules: ["professionals"] }), org],
    );
    await exerciseBothRoutes(org, "person whose module was removed", bearer(admin), WITHOUT_MODULE);
  });

  it("the partner key saves in its own organization, and reaches none of another's", async () => {
    const { org } = await withOwner();
    const p = await partnerOwning(org);
    await exerciseBothRoutes(org, "partner key", bearer(p.key), "allowed");
    // The key writes as the partner, with its prefix and never the key.
    const byKey = await auditOfProfessionals();
    expect(byKey).toHaveLength(2);
    for (const event of byKey) {
      expect(event.actor_type).toBe("partner");
      expect(event.actor_id).toBe(p.partnerId);
      expect(typeof event.after_json?.["credential_prefix"]).toBe("string");
      expect(JSON.stringify(event)).not.toContain(p.key);
    }

    // Another partner's organization answers as one that does not exist.
    const theirs = await seedOrganization();
    await seedLogin(theirs, "owner", OUTSIDER_LOGIN);
    await partnerOwning(theirs);
    await exerciseBothRoutes(theirs, "another partner's key", bearer(p.key), NOT_FOUND);
    const target = await seedProfessional(theirs);
    const nobodys = newId();
    const foreign = await putHours(theirs, target, bearer(p.key), 1, [MONDAY]);
    const unknown = await putHours(nobodys, target, bearer(p.key), 1, [MONDAY]);
    expect(foreign.statusCode).toBe(404);
    expect(withoutItsId(foreign, theirs)).toEqual(withoutItsId(unknown, nobodys));
  });

  it("no credential, a staff token, a login of another organization and a disabled membership save nothing", async () => {
    const { org } = await withOwner();
    const elsewhere = await seedOrganization();
    await seedLogin(elsewhere, "owner", OUTSIDER_LOGIN);
    const disabled = await seedLogin(org, "owner", DISABLED_LOGIN);
    await setMemberStatus(pool, disabled, "disabled");

    await exerciseBothRoutes(org, "nobody", {}, UNAUTHENTICATED);
    await exerciseBothRoutes(org, "a staff token", bearer(staffToken), UNAUTHENTICATED);
    await exerciseBothRoutes(
      org,
      "an owner of another organization",
      asLogin(org, OUTSIDER_LOGIN),
      NO_ACCESS,
    );
    await exerciseBothRoutes(org, "a disabled owner", asLogin(org, DISABLED_LOGIN), NO_ACCESS);
  });

  it("a disabled organization is closed to everyone, its owner and its partner included", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const id = await seedProfessional(org);
    const service = await seedService(org, MY_SERVICE);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);

    for (const headers of [ownerH, bearer(p.key)]) {
      for (const res of [
        await putHours(org, id, headers, 1, [MONDAY]),
        await putServices(org, id, headers, 1, [service]),
      ]) {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
      }
    }
    expect(await storedWeek(id)).toEqual([]);
    expect(await storedLinks(id)).toEqual([]);
    expect(await revisionOf(id)).toBe(1);
  });

  it("a refused caller gets the same refusal whatever it asks about, and nothing is read for it", async () => {
    const { org } = await withOwner();
    const other = await seedOrganization();
    const real = await seedProfessional(org);
    const foreign = await seedProfessional(other, { name: OTHER_NAME });
    const unknown = newId();
    const service = await seedService(org, MY_SERVICE);
    const theirService = await seedService(other, THEIR_SERVICE);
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
      const reference = refusalOf(await putHours(org, real, headers, 1, [MONDAY]));
      expect(reference.status, who).toBe(403);

      const attempts: Array<[string, Promise<LightMyRequestResponse>]> = [
        ["hours of an unknown id", putHours(org, unknown, headers, 1, [MONDAY])],
        ["hours of another organization's", putHours(org, foreign, headers, 1, [MONDAY])],
        ["hours of an id that is no UUID", putHours(org, "not-a-uuid", headers, 1, [MONDAY])],
        ["hours out of their format", call("PUT", hoursUrl(org, real), headers, { bogus: true })],
        ["a week against the rules", putHours(org, real, headers, 1, [MONDAY, MONDAY])],
        ["hours with a stale revision", putHours(org, real, headers, 99, [MONDAY])],
        ["the services of the real one", putServices(org, real, headers, 1, [service])],
        ["services of an unknown id", putServices(org, unknown, headers, 1, [service])],
        ["services of another organization's", putServices(org, foreign, headers, 1, [service])],
        ["a service of another organization", putServices(org, real, headers, 1, [theirService])],
        ["a service nobody has", putServices(org, real, headers, 1, [newId()])],
        ["services out of their format", call("PUT", servicesUrl(org, real), headers, {})],
        ["services with a stale revision", putServices(org, real, headers, 99, [service])],
      ];
      for (const [what, attempt] of attempts) {
        expect(refusalOf(await attempt), `${who}: ${what}`).toEqual(reference);
      }
    }

    for (const id of [real, foreign]) {
      expect(await storedWeek(id)).toEqual([]);
      expect(await storedLinks(id)).toEqual([]);
      expect(await revisionOf(id)).toBe(1);
    }
    expect(await auditOfProfessionals()).toEqual([]);
  });
});

// ----- One organization never reads, links or names another's -----

describe("one organization never reads, links or names anything of another", () => {
  it("another organization's professional answers exactly as one that does not exist, on both routes", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const service = await seedService(org, MY_SERVICE);
    const theirs = await seedProfessional(other, {
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: OTHER_PHONE,
    });
    const theirService = await seedService(other, THEIR_SERVICE);
    await seedHours(other, theirs, 2, "10:00", "16:00");
    await seedLink(other, theirs, theirService, { isPrimary: true, price: "50.00" });
    const unknown = newId();
    const p = await partnerOwning(org);
    const admin = await personToken(p, org, "admin", ["professionals"], "admin-isolation");
    const weekBefore = await storedWeek(theirs);
    const linksBefore = await storedLinks(theirs);

    for (const [who, headers] of [
      ["the owner", ownerH],
      ["the partner key", bearer(p.key)],
      ["a partner's person", bearer(admin)],
    ] as const) {
      const answers = async (id: string) => [
        await putHours(org, id, headers, 1, [MONDAY]),
        await putHours(org, id, headers, 1, []),
        // A revision that is not the other organization's either: still not a conflict.
        await putHours(org, id, headers, 42, [MONDAY]),
        await putServices(org, id, headers, 1, [service]),
        await putServices(org, id, headers, 1, []),
        await putServices(org, id, headers, 42, [service]),
        // Their own service, for their own professional, asked through this organization.
        await putServices(org, id, headers, 1, [theirService]),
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

    // The other organization's professional, hours and links are as they were.
    expect(await storedWeek(theirs)).toEqual(weekBefore);
    expect(await storedLinks(theirs)).toEqual(linksBefore);
    expect(await revisionOf(theirs)).toBe(1);
    expect(await auditOfProfessionals()).toEqual([]);
  });

  it("a service of another organization answers exactly as an id nobody has, and nothing is linked", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const id = await seedProfessional(org);
    const mine = await seedService(org, MY_SERVICE);
    const alsoMine = await seedService(org, MY_OTHER_SERVICE);
    const theirs = await seedService(other, THEIR_SERVICE);
    const theirInactive = await seedService(other, `${THEIR_SERVICE}, inactive`, false);
    await seedLink(org, id, mine, { isPrimary: true });
    const before = await storedLinks(id);
    const p = await partnerOwning(org);
    const admin = await personToken(p, org, "admin", ["professionals"], "admin-links");
    logLines.length = 0;

    for (const [who, headers] of [
      ["the owner", ownerH],
      ["the partner key", bearer(p.key)],
      ["a partner's person", bearer(admin)],
    ] as const) {
      for (const [what, theirId] of [
        ["their service", theirs],
        ["their inactive service", theirInactive],
      ] as const) {
        const nobodys = newId();
        // Alone, and between two of the organization's own.
        for (const list of [
          (strange: string) => [strange],
          (strange: string) => [alsoMine, strange, mine],
        ]) {
          const foreign = await putServices(org, id, headers, 1, list(theirId));
          const unknown = await putServices(org, id, headers, 1, list(nobodys));
          expect(foreign.statusCode, `${who}, ${what}: ${foreign.body}`).toBe(400);
          expect(errorOf(foreign).code).toBe("INVALID_INPUT");
          // The same refusal, to the letter: nothing says the id is somebody's.
          expect(refusalOf(foreign), `${who}, ${what}`).toEqual(refusalOf(unknown));
          expect(issuePaths(foreign)).toEqual([`service_ids.${list(theirId).indexOf(theirId)}`]);
          // Nothing of the service: not its name, and not even the id that was sent.
          expect(foreign.body).not.toContain(theirId);
          for (const personal of PERSONAL) expect(foreign.body).not.toContain(personal);
        }
      }
    }
    // Two strangers at once: each is named by its place, and the good one beside them is not written.
    expect(issuePaths(await putServices(org, id, ownerH, 1, [theirs, alsoMine, newId()]))).toEqual([
      "service_ids.0",
      "service_ids.2",
    ]);

    // Nothing was written here: the link that was there is the same row, and no other came.
    expect(await storedLinks(id)).toEqual(before);
    expect(await revisionOf(id)).toBe(1);
    expect(await auditOfProfessionals()).toEqual([]);
    // Nothing was written there: their services are linked to nobody.
    const theirLinks = await pool.query(
      `SELECT 1 FROM professional_services WHERE service_id = ANY($1::uuid[]) OR organization_id = $2`,
      [[theirs, theirInactive], other],
    );
    expect(theirLinks.rows).toEqual([]);
    // And no line the server wrote names their service, by its name or by its id.
    const logged = logLines.join("\n");
    expect(logged).toContain(id);
    for (const hidden of [THEIR_SERVICE, theirs, theirInactive])
      expect(logged).not.toContain(hidden);
  });

  it("saving here leaves the hours and the links of another organization as they are", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    await seedLogin(other, "owner", OUTSIDER_LOGIN);
    const mine = await seedProfessional(org);
    const theirs = await seedProfessional(other, { name: OTHER_NAME });
    const myService = await seedService(org, MY_SERVICE);
    const theirService = await seedService(other, THEIR_SERVICE);
    await seedHours(other, theirs, 1, "10:00", "16:00", ["12:00", "13:00"]);
    await seedLink(other, theirs, theirService, { isPrimary: true, duration: 45 });
    const weekBefore = await storedWeek(theirs);
    const linksBefore = await storedLinks(theirs);

    bodyOf(await putHours(org, mine, ownerH, 1, [MONDAY]));
    bodyOf(await putServices(org, mine, ownerH, 2, [myService]));
    bodyOf(await putHours(org, mine, ownerH, 3, []));
    bodyOf(await putServices(org, mine, ownerH, 4, []));

    expect(await storedWeek(theirs)).toEqual(weekBefore);
    expect(await storedLinks(theirs)).toEqual(linksBefore);
    expect(await revisionOf(theirs)).toBe(1);
    // And the other way: their owner saves, and this organization's is untouched.
    bodyOf(await putHours(org, mine, ownerH, 5, [MONDAY]));
    bodyOf(await putHours(other, theirs, asLogin(other, OUTSIDER_LOGIN), 1, []));
    expect(await storedWeek(mine)).toEqual(asStored(org, [MONDAY]));
    expect(await revisionOf(mine)).toBe(6);
    const events = await auditOfProfessionals();
    expect(events.map((event) => event.organization_id)).toEqual([org, org, org, org, org, other]);
  });

  it("a row of hours that names another organization is not kept: after a save the calendar reads the week saved", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const other = await seedOrganization();
    const id = await seedProfessional(org);
    // Written by hand under the other organization's name, for this organization's professional.
    await seedHours(other, id, 1, "07:00", "08:00");
    await seedHours(other, id, 3, "07:00", "08:00");
    // The card does not show them, and the calendar, which reads by the professional, does.
    expect(
      bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${id}`), ownerH)).hours,
    ).toEqual([]);
    expect((await startsOf(org, calendar, service, ownerH, id))[1]).toEqual(["07:00", "07:30"]);

    // Monday is saved over the hidden row, and Wednesday is left out.
    const week: DayBody[] = [{ day_of_week: 1, start_time: "09:00", end_time: "10:00" }];
    const card = bodyOf<CardBody>(await putHours(org, id, ownerH, 1, week));
    expect(card.hours).toEqual(asAnswered(week));
    expect(await storedWeek(id)).toEqual(asStored(org, week));
    expect(await startsOf(org, calendar, service, ownerH, id)).toEqual(slotsOfWeek(week));

    // The same times as a hidden row are still a change: the row is written again, as the organization's.
    const second = await seedProfessional(org, { name: OTHER_NAME });
    await seedHours(other, second, 1, "09:00", "18:00");
    const saved = bodyOf<CardBody>(await putHours(org, second, ownerH, 1, [MONDAY]));
    expect(saved.revision).toBe(2);
    expect(saved.hours).toEqual(asAnswered([MONDAY]));
    expect(await storedWeek(second)).toEqual(asStored(org, [MONDAY]));
  });

  it("a link that names another organization, or another organization's service, is removed by a save and named nowhere", async () => {
    const { org, ownerH, calendar, service } = await withAgenda();
    const other = await seedOrganization();
    const ana = await seedProfessional(org, { name: "Ana Of The Tests" });
    const bia = await seedProfessional(org, { name: "Bia Of The Tests" });
    const theirs = await seedProfessional(other, { name: OTHER_NAME });
    const theirService = await seedService(other, THEIR_SERVICE);
    bodyOf(await putHours(org, ana, ownerH, 1, [MONDAY]));
    bodyOf(await putHours(org, bia, ownerH, 1, [MONDAY]));
    // Written by hand: Ana linked to her own organization's service under the other's name,
    // and to the other organization's service under her own.
    await seedLink(other, ana, service);
    await seedLink(org, ana, theirService);
    // The other organization's own link, which is none of this one's business.
    const theirLink = await seedLink(other, theirs, theirService, { isPrimary: true });
    logLines.length = 0;

    // The card shows neither, and the calendar, which reads by the professional, sees the first.
    expect(
      bodyOf<CardBody>(await call("GET", professionalsUrl(org, `/${ana}`), ownerH)).services,
    ).toEqual([]);
    expect(await whoAttends(org, calendar, service, ownerH)).toEqual([ana]);

    // The set shown is sent back as it is: the hidden links leave, and the event names none.
    const card = bodyOf<CardBody>(await putServices(org, ana, ownerH, 2, []));
    expect(card).toMatchObject({ revision: 3, services: [] });
    expect(await storedLinks(ana)).toEqual([]);
    expect(await whoAttends(org, calendar, service, ownerH)).toEqual([ana, bia].sort());
    const events = (await auditOfProfessionals()).filter(
      (event) => event.action === "professional.services_changed",
    );
    expect(events.map((event) => event.after_json)).toEqual([{ added: [], removed: [] }]);

    // The other organization's own link is the row it was.
    expect((await storedLinks(theirs)).map((link) => link.id)).toEqual([theirLink]);
    const said = [card, events, logLines.join("\n")].map((part) => JSON.stringify(part)).join("\n");
    for (const hidden of [theirService, THEIR_SERVICE, other]) expect(said).not.toContain(hidden);
  });
});

// ----- The revision -----

describe("the revision is one for the professional, its hours and its services", () => {
  it("a stale revision is refused with the current one on both routes, and nothing is written", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const service = await seedService(org, MY_SERVICE);
    bodyOf(await putHours(org, id, ownerH, 1, [MONDAY]));
    const week = await storedWeek(id);

    for (const baseRevision of [1, 3, 99]) {
      for (const stale of [
        await putHours(org, id, ownerH, baseRevision, [{ ...MONDAY, end_time: "12:00" }]),
        // Refused even when the week sent is the stored one.
        await putHours(org, id, ownerH, baseRevision, [MONDAY]),
        await putServices(org, id, ownerH, baseRevision, [service]),
        await putServices(org, id, ownerH, baseRevision, []),
        // Refused before the services are looked at: the stale caller reads first.
        await putServices(org, id, ownerH, baseRevision, [newId()]),
      ]) {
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
    }
    expect(await storedWeek(id)).toEqual(week);
    expect(await storedLinks(id)).toEqual([]);
    expect(await revisionOf(id)).toBe(2);
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("a change of any of the three moves the one revision the other two must have read", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const service = await seedService(org, MY_SERVICE);
    const patch = (baseRevision: number, name: string) =>
      call(
        "PATCH",
        professionalsUrl(org, `/${id}`),
        { ...ownerH, "idempotency-key": `test-${newId()}` },
        { base_revision: baseRevision, name },
      );

    // The hours are saved: whoever read revision 1 cannot change the fields or the services.
    expect(bodyOf<CardBody>(await putHours(org, id, ownerH, 1, [MONDAY])).revision).toBe(2);
    expect((await patch(1, "Renamed By A Stale Reader")).statusCode).toBe(409);
    expect((await putServices(org, id, ownerH, 1, [service])).statusCode).toBe(409);
    // The services are saved with the revision the hours left: the hours need the new one.
    expect(bodyOf<CardBody>(await putServices(org, id, ownerH, 2, [service])).revision).toBe(3);
    expect((await putHours(org, id, ownerH, 2, [])).statusCode).toBe(409);
    expect((await patch(2, "Renamed By A Stale Reader")).statusCode).toBe(409);
    // A change of the fields moves it for the two PUTs.
    expect(bodyOf<CardBody>(await patch(3, "Renamed In Time")).revision).toBe(4);
    expect((await putHours(org, id, ownerH, 3, [])).statusCode).toBe(409);
    expect((await putServices(org, id, ownerH, 3, [])).statusCode).toBe(409);
    // A deactivation takes no revision and moves it too.
    bodyOf(await call("DELETE", professionalsUrl(org, `/${id}`), ownerH));
    expect((await putHours(org, id, ownerH, 4, [])).statusCode).toBe(409);
    // An inactive professional still has hours and services to save.
    expect(bodyOf<CardBody>(await putHours(org, id, ownerH, 5, [])).revision).toBe(6);
    expect(bodyOf<CardBody>(await putServices(org, id, ownerH, 6, [])).revision).toBe(7);

    expect(await storedWeek(id)).toEqual([]);
    expect(await storedLinks(id)).toEqual([]);
    expect((await auditOfProfessionals()).map((event) => event.action)).toEqual([
      "professional.hours_changed",
      "professional.services_changed",
      "professional.updated",
      "professional.updated",
      "professional.hours_changed",
      "professional.services_changed",
    ]);
  });

  it("a week and a set equal to the stored ones write nothing: no revision, no event, the same card", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const first = await seedService(org, MY_SERVICE);
    const second = await seedService(org, MY_OTHER_SERVICE);
    const week: DayBody[] = [
      { ...MONDAY, break_start: "12:00", break_end: "13:00" },
      { day_of_week: 4, start_time: "08:00", end_time: "12:00" },
    ];
    bodyOf(await putHours(org, id, ownerH, 1, week));
    const card = bodyOf<CardBody>(await putServices(org, id, ownerH, 2, [first, second]));
    expect(card.revision).toBe(3);
    const rows = [await storedWeek(id), await storedLinks(id)];
    const events = await auditOfProfessionals();
    expect(events).toHaveLength(2);

    // The same week: in another order, and with the absent break said as null.
    const sameWeek = await putHours(org, id, ownerH, 3, [
      {
        day_of_week: 4,
        start_time: "08:00",
        end_time: "12:00",
        break_start: null,
        break_end: null,
      },
      week[0],
    ]);
    expect(bodyOf<CardBody>(sameWeek)).toEqual(card);
    // The same set, in another order and in other letters.
    const sameSet = await putServices(org, id, ownerH, 3, [second.toUpperCase(), first]);
    expect(bodyOf<CardBody>(sameSet)).toEqual(card);
    // As often as it is sent.
    expect(bodyOf<CardBody>(await putHours(org, id, ownerH, 3, week))).toEqual(card);

    expect([await storedWeek(id), await storedLinks(id)]).toEqual(rows);
    expect(await revisionOf(id)).toBe(3);
    expect(await auditOfProfessionals()).toEqual(events);

    // Nothing saved yet, and nothing sent: nothing written either.
    const bare = await seedProfessional(org, { name: OTHER_NAME });
    expect(bodyOf<CardBody>(await putHours(org, bare, ownerH, 1, [])).revision).toBe(1);
    expect(bodyOf<CardBody>(await putServices(org, bare, ownerH, 1, [])).revision).toBe(1);
    expect(await auditOfProfessionals()).toEqual(events);
  });

  it("the same save sent twice writes once: the second meets the revision the first left", async () => {
    const { org, ownerH } = await withOwner();
    const id = await seedProfessional(org);
    const service = await seedService(org, MY_SERVICE);
    // A key is not asked of a PUT, and one that is sent repeats nothing.
    const withKey = { ...ownerH, "idempotency-key": `test-${newId()}` };

    const first = await putHours(org, id, withKey, 1, [MONDAY]);
    const second = await putHours(org, id, withKey, 1, [MONDAY]);
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(second).details).toEqual({ professional_id: id, current_revision: 2 });
    expect(await revisionOf(id)).toBe(2);

    const third = await putServices(org, id, withKey, 2, [service]);
    const fourth = await putServices(org, id, withKey, 2, [service]);
    expect(third.statusCode, third.body).toBe(200);
    expect(fourth.statusCode, fourth.body).toBe(409);
    expect(await revisionOf(id)).toBe(3);

    expect(await storedWeek(id)).toEqual(asStored(org, [MONDAY]));
    expect(await linkedServices(id)).toEqual([service]);
    expect((await auditOfProfessionals()).map((event) => event.action)).toEqual([
      "professional.hours_changed",
      "professional.services_changed",
    ]);
  });

  it("several weeks sent at once with one revision: one is stored whole, the others are refused", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const id = await seedProfessional(org);
    await seedHours(org, id, 0, "10:00", "11:00");
    // Each writer sends a week of its own, of different days.
    const weeks: DayBody[][] = [
      [{ day_of_week: 1, start_time: "08:00", end_time: "09:00" }],
      [
        { day_of_week: 2, start_time: "08:05", end_time: "09:05" },
        { day_of_week: 3, start_time: "08:05", end_time: "09:05" },
      ],
      [
        {
          day_of_week: 4,
          start_time: "08:10",
          end_time: "09:10",
          break_start: "08:30",
          break_end: "08:40",
        },
      ],
      [],
      [
        { day_of_week: 5, start_time: "08:15", end_time: "09:15" },
        { day_of_week: 6, start_time: "08:15", end_time: "09:15" },
        { day_of_week: 0, start_time: "08:15", end_time: "09:15" },
      ],
    ];
    const answers = await Promise.all(
      weeks.map((week, index) =>
        // Two kinds of caller race here, not one person with itself.
        putHours(org, id, index % 2 === 0 ? ownerH : bearer(p.key), 1, week),
      ),
    );
    const written = answers.filter((res) => res.statusCode === 200);
    const refused = answers.filter((res) => res.statusCode === 409);
    expect(written).toHaveLength(1);
    expect(refused).toHaveLength(weeks.length - 1);
    for (const res of refused) {
      expect(errorOf(res)).toMatchObject({
        code: "PROFESSIONAL_VERSION_CONFLICT",
        details: { professional_id: id, current_revision: 2 },
      });
    }
    // The week stored is one of the five, whole: never days of two of them.
    const winner = weeks[answers.findIndex((res) => res.statusCode === 200)]!;
    expect((written[0]!.json() as CardBody).hours).toEqual(asAnswered(winner));
    expect(await storedWeek(id)).toEqual(asStored(org, winner));
    expect(await revisionOf(id)).toBe(2);
    expect(await auditOfProfessionals()).toHaveLength(1);
  });

  it("the hours, the services and the fields saved at once with one revision: only one of the three is written", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const service = await seedService(org, MY_SERVICE);
    const winners: string[] = [];
    for (let round = 0; round < 4; round++) {
      const id = await seedProfessional(org, { name: `Raced ${round}` });
      const answers = await Promise.all([
        putHours(org, id, ownerH, 1, [MONDAY]),
        putServices(org, id, bearer(p.key), 1, [service]),
        call(
          "PATCH",
          professionalsUrl(org, `/${id}`),
          { ...ownerH, "idempotency-key": `test-${newId()}` },
          { base_revision: 1, is_bookable: false },
        ),
        putServices(org, id, ownerH, 1, []),
      ]);
      const statuses = answers.map((res) => res.statusCode);
      // The fourth changes nothing: it is answered 200 without writing when it
      // runs first, and refused when another one already moved the revision.
      const wrote = statuses.slice(0, 3).filter((status) => status === 200);
      expect(wrote, statuses.join()).toHaveLength(1);
      expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
      expect(await revisionOf(id)).toBe(2);

      const events = (await auditOfProfessionals()).filter((event) => event.entity_id === id);
      expect(events).toHaveLength(1);
      winners.push(events[0]!.action);
      // What was stored is the winner's alone.
      const hoursWon = events[0]!.action === "professional.hours_changed";
      const servicesWon = events[0]!.action === "professional.services_changed";
      expect(await storedWeek(id)).toEqual(hoursWon ? asStored(org, [MONDAY]) : []);
      expect(await linkedServices(id)).toEqual(servicesWon ? [service] : []);
      const bookable = await pool.query<{ is_bookable: boolean }>(
        `SELECT is_bookable FROM professionals WHERE id = $1`,
        [id],
      );
      expect(bookable.rows[0]!.is_bookable).toBe(hoursWon || servicesWon);
    }
    expect(winners).toHaveLength(4);
  });
});

// ----- Two professionals at once -----

describe("two professionals saved at once", () => {
  it("with the same services in crossed order, round after round: every save goes through", async () => {
    const { org, ownerH } = await withOwner();
    const p = await partnerOwning(org);
    const professionals = [
      await seedProfessional(org, { name: "First Of Four" }),
      await seedProfessional(org, { name: "Second Of Four" }),
      await seedProfessional(org, { name: "Third Of Four" }),
      await seedProfessional(org, { name: "Fourth Of Four" }),
    ];
    const services = [
      await seedService(org, "Crossed One"),
      await seedService(org, "Crossed Two"),
      await seedService(org, "Crossed Three"),
      await seedService(org, "Crossed Four"),
    ];
    const revisions = professionals.map(() => 1);
    const rounds = 6;
    for (let round = 0; round < rounds; round++) {
      // Each one sends all four services, each in an order of its own; then all are taken away.
      for (const wanted of [true, false]) {
        const answers = await Promise.all(
          professionals.map((id, index) => {
            const rotated = [...services.slice(index), ...services.slice(0, index)];
            const list = index % 2 === 0 ? rotated : [...rotated].reverse();
            return putServices(
              org,
              id,
              index % 2 === 0 ? ownerH : bearer(p.key),
              revisions[index]!,
              wanted ? list : [],
            );
          }),
        );
        for (const [index, res] of answers.entries()) {
          const card = bodyOf<CardBody>(res);
          expect(card.services).toHaveLength(wanted ? services.length : 0);
          revisions[index] = card.revision;
        }
      }
    }
    expect(revisions).toEqual(professionals.map(() => 1 + rounds * 2));
    for (const id of professionals) expect(await storedLinks(id)).toEqual([]);
    expect(await auditOfProfessionals()).toHaveLength(professionals.length * rounds * 2);
  });

  it("hours of one and services of another, and a service changed meanwhile: none waits for ever", async () => {
    const { org, ownerH } = await withOwner();
    const first = await seedProfessional(org, { name: "First Of Two" });
    const second = await seedProfessional(org, { name: "Second Of Two" });
    const one = await seedService(org, "Crossed One");
    const two = await seedService(org, "Crossed Two");
    for (let round = 0; round < 5; round++) {
      const base = 1 + round * 2;
      const answers = await Promise.all([
        putServices(org, first, ownerH, base, round % 2 === 0 ? [one, two] : []),
        putServices(org, second, ownerH, base, round % 2 === 0 ? [two, one] : []),
        // A service row written to while the links to it are made.
        pool.query(`UPDATE services SET updated_at = now() WHERE id = ANY($1::uuid[])`, [
          [two, one],
        ]),
      ]);
      bodyOf(answers[0]);
      bodyOf(answers[1]);
      const hours = await Promise.all([
        putHours(org, first, ownerH, base + 1, round % 2 === 0 ? [MONDAY] : []),
        putHours(org, second, ownerH, base + 1, round % 2 === 0 ? [MONDAY] : []),
      ]);
      for (const res of hours) bodyOf(res);
    }
    expect(await revisionOf(first)).toBe(11);
    expect(await revisionOf(second)).toBe(11);
  });
});

// ----- Personal data -----

describe("personal data", () => {
  it("no answer carries an e-mail or a phone, and no error, event or log line a name, an e-mail or a phone", async () => {
    const { org, ownerH } = await withOwner();
    const other = await seedOrganization();
    const id = await seedProfessional(org);
    const foreign = await seedProfessional(other, {
      name: OTHER_NAME,
      email: OTHER_EMAIL,
      phone: OTHER_PHONE,
    });
    const service = await seedService(org, MY_SERVICE);
    const second = await seedService(org, MY_OTHER_SERVICE);
    const theirService = await seedService(other, THEIR_SERVICE);
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    const p = await partnerOwning(org);
    const person = await personToken(p, org, "admin", ["professionals"], "admin-privacy");
    logLines.length = 0;

    const answers = [
      await putHours(org, id, ownerH, 1, [{ ...MONDAY, break_start: "12:00", break_end: "13:00" }]),
      await putServices(org, id, bearer(p.key), 2, [service, second]),
      await putHours(org, id, bearer(person), 3, []),
      await putServices(org, id, bearer(person), 4, [second]),
      await call("GET", professionalsUrl(org, `/${id}`), asLogin(org, OPERATOR_LOGIN)),
    ];
    for (const res of answers) expect(res.statusCode, res.body).toBe(200);

    // The refusals a screen meets: stale, unknown, another's, forbidden, against the rules.
    const errorsSeen = [
      await putHours(org, id, ownerH, 1, [MONDAY]),
      await putServices(org, id, ownerH, 1, [service]),
      await putHours(org, foreign, ownerH, 1, [MONDAY]),
      await putServices(org, foreign, ownerH, 1, [service]),
      await putHours(org, id, asLogin(org, OPERATOR_LOGIN), 5, [MONDAY]),
      await putServices(org, id, asLogin(org, OPERATOR_LOGIN), 5, [service]),
      await putHours(org, id, ownerH, 5, [MONDAY, MONDAY]),
      await putServices(org, id, ownerH, 5, [theirService]),
      await putServices(org, id, ownerH, 5, [service, service]),
    ];
    expect(errorsSeen.map((res) => res.statusCode)).toEqual([
      409, 409, 404, 404, 403, 403, 400, 400, 400,
    ]);

    // The card shows the professional and its services by name, to whoever may read it; never a contact.
    for (const res of answers) {
      for (const contact of CONTACT) expect(res.body).not.toContain(contact);
      expect(res.body).not.toMatch(/"(email|phone)"/);
      expect(res.body).not.toContain(THEIR_SERVICE);
    }
    for (const res of errorsSeen) {
      for (const personal of PERSONAL) expect(res.body, res.body).not.toContain(personal);
    }

    const events = await auditOfProfessionals();
    expect(events.map((event) => [event.action, event.after_json])).toEqual([
      ["professional.hours_changed", { days: [1] }],
      [
        "professional.services_changed",
        { added: [service, second].sort(), removed: [], credential_prefix: expect.any(String) },
      ],
      ["professional.hours_changed", { days: [1], partner_person_id: expect.any(String) }],
      [
        "professional.services_changed",
        { added: [], removed: [service], partner_person_id: expect.any(String) },
      ],
    ]);
    const recorded = JSON.stringify(events);
    for (const personal of PERSONAL) expect(recorded).not.toContain(personal);
    expect(recorded).not.toMatch(/\d\d:\d\d/);
    expect(recorded).not.toContain(p.key);

    // Every line the server wrote while all of this happened, at its most talkative level.
    expect(logLines.length).toBeGreaterThan(0);
    const logged = logLines.join("\n");
    expect(logged).toContain(id);
    for (const personal of PERSONAL) expect(logged).not.toContain(personal);
  });
});
