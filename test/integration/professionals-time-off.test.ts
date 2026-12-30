/**
 * Integration test — a professional's days off and blocked periods, over HTTP:
 *
 *   GET    /api/v1/organizations/{organization_id}/professionals/{id}/time-off
 *   POST   /api/v1/organizations/{organization_id}/professionals/{id}/time-off
 *   DELETE /api/v1/organizations/{organization_id}/professionals/{id}/time-off/{time_off_id}
 *
 * With every kind of caller made the real way: Bevox logins through their
 * test seam (`x-test-clerk-organization` and `x-test-clerk-user`, honored only
 * with TEST_AUTH_BYPASS_ENABLED=true), each with a membership a case seeds; a
 * partner's person, with an access token obtained by a grant and its redeem; a
 * partner key, issued at run time; and a staff token, which these routes do
 * not take. The secrets are obviously fake, and every person is synthetic.
 *
 * What it holds:
 *
 *  - what is saved is what the free slots are calculated from, asked through
 *    the agenda's availability and the calendar's: a whole day takes the day
 *    out, a block takes out the slots it touches and no other, and deleting
 *    it offers them again;
 *  - two that overlap, the same one twice and one in the past;
 *  - the appointments in the period are counted in the business's time zone,
 *    only the ones scheduled or confirmed, and no row of them is written to;
 *  - hours added to a day and blocks without times, which only the older
 *    route writes, are neither listed nor deleted;
 *  - the professional's revision does not move;
 *  - who may do what: reception reads, owner and admin write;
 *  - one organization never sees, adds to or deletes anything of another;
 *  - the same request twice, and two at the same moment, write once;
 *  - the reason, and any name or contact, is in no error, event or log line.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations; afterwards every row a case made is removed.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/professionals-time-off.test.ts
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

const OWNER_LOGIN = "test_login_owner";
const ADMIN_LOGIN = "test_login_admin";
const OPERATOR_LOGIN = "test_login_operator";
const VIEWER_LOGIN = "test_login_viewer";
const WITHOUT_MODULE_LOGIN = "test_login_without_module";
const DISABLED_LOGIN = "test_login_disabled";
const OUTSIDER_LOGIN = "test_login_outsider";

// None of these may leave in an error, an audit event or a log line; the
// reason leaves only in the answers of these routes to its own organization.
const NAME = "Zelda Testprofessional";
const EMAIL = "zelda.testprofessional@example.com";
const PHONE = "+00 000 000 0001";
const CUSTOMER = "Synthetic Customer";
const REASON = "Synthetic private surgery";
const THEIR_REASON = "Synthetic secret of theirs";
const PERSONAL = [NAME, EMAIL, PHONE, CUSTOMER, REASON, THEIR_REASON];

const DAY_MS = 86_400_000;
/** `YYYY-MM-DD`, that many days from a date. */
const plusDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/**
 * A Monday between two and three weeks from now: always in the future, so the
 * agenda's availability never leaves out a slot because it started.
 */
const MONDAY = (() => {
  const start = plusDays(new Date().toISOString().slice(0, 10), 14);
  const dayOfWeek = new Date(`${start}T00:00:00Z`).getUTCDay();
  return plusDays(start, (8 - dayOfWeek) % 7);
})();
const TUESDAY = plusDays(MONDAY, 1);
const SUNDAY = plusDays(MONDAY, -1);
/** Slots of thirty minutes from 09:00 to 12:00, the working day of the cases. */
const FULL_DAY = ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30"];

interface TimeOffBody {
  id: string;
  date: string;
  all_day: boolean;
  start_time: string | null;
  end_time: string | null;
  reason: string | null;
}
type CreatedBody = TimeOffBody & { appointments_in_period: number };
interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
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
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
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
  // Whatever a case did, no log line and no event has a reason, a name or a contact.
  const logged = logLines.join("\n");
  const events = JSON.stringify((await pool.query(`SELECT * FROM audit_events`)).rows);
  for (const table of [
    "audit_events",
    "appointments",
    "professional_schedule_overrides",
    "professional_schedules",
    "professional_services",
    "professionals",
    "services",
    "calendars",
  ]) {
    await pool.query(`DELETE FROM ${table}`);
  }
  await pool.query(`UPDATE organizations SET partner_id = NULL`);
  await clearTeam(pool);
  for (const table of ["partner_credentials", "partner_origins", "partner_changes", "partners"]) {
    await pool.query(`DELETE FROM ${table}`);
  }
  await flushRedis();
  for (const personal of PERSONAL) {
    expect(logged).not.toContain(personal);
    expect(events).not.toContain(personal);
  }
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
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

async function seedLogin(organizationId: string, role: string, clerkUserId: string) {
  return (await seedMember(pool, { organizationId, role, clerkUserId })).membershipId;
}

/** A professional who works from 09:00 to 12:00 on every day of the week, at revision 1. */
async function seedProfessional(organizationId: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals
       (id, organization_id, name, email, phone, role_type, is_bookable, is_active)
     VALUES ($1,$2,$3,$4,$5,'provider',true,true)`,
    [id, organizationId, NAME, EMAIL, PHONE],
  );
  for (let day = 0; day < 7; day++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,'09:00','12:00')`,
      [newId(), organizationId, id, day],
    );
  }
  return id;
}

/** A service of thirty minutes. */
async function seedService(organizationId: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
     VALUES ($1,$2,'Example Service',30,'BRL',true)`,
    [id, organizationId],
  );
  return id;
}

async function seedCalendar(organizationId: string, timezone = "America/Sao_Paulo") {
  const id = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone, is_active)
     VALUES ($1,$2,'Example Calendar',$3,true)`,
    [id, organizationId, timezone],
  );
  return id;
}

/** A row written straight to the table, as the older route (or nobody) would leave it. */
async function seedOverride(
  organizationId: string,
  professionalId: string,
  type: "holiday" | "block" | "extra",
  date: string,
  times: [string | null, string | null] = [null, null],
  reason: string | null = null,
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professional_schedule_overrides
       (id, organization_id, professional_id, date, type, start_time, end_time, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, organizationId, professionalId, date, type, times[0], times[1], reason],
  );
  return id;
}

interface Agenda {
  org: string;
  owner: string;
  ownerH: Headers;
  calendar: string;
  service: string;
  id: string;
}

/** An organization with its owner, a calendar, a service and a professional. */
async function withAgenda(timezone?: string): Promise<Agenda> {
  const org = await seedOrganization();
  const owner = await seedLogin(org, "owner", OWNER_LOGIN);
  return {
    org,
    owner,
    ownerH: asLogin(org, OWNER_LOGIN),
    calendar: await seedCalendar(org, timezone),
    service: await seedService(org),
    id: await seedProfessional(org),
  };
}

/** An appointment between two instants, written straight to the table. */
async function seedAppointment(
  a: Pick<Agenda, "org" | "calendar" | "service" | "id">,
  startAt: string,
  endAt: string,
  status = "scheduled",
): Promise<void> {
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_name,
        start_at, end_at, status, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual')`,
    [newId(), a.org, a.calendar, a.service, a.id, CUSTOMER, startAt, endAt, status],
  );
}

async function rowsOf(table: string): Promise<unknown[]> {
  return (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
}
const overrides = () => rowsOf("professional_schedule_overrides");

async function revisionOf(professionalId: string): Promise<number> {
  const res = await pool.query<{ revision: number }>(
    `SELECT revision FROM professionals WHERE id = $1`,
    [professionalId],
  );
  return res.rows[0]!.revision;
}

/** Every audit event of these cases, the oldest first. */
async function events() {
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
       FROM audit_events WHERE action LIKE 'professional.%' ORDER BY created_at, id`,
  );
  return res.rows;
}

type Headers = Record<string, string>;
const asLogin = (organizationId: string, clerkUserId: string): Headers => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const bearer = (value: string): Headers => ({ authorization: `Bearer ${value}` });

function call(
  method: "GET" | "POST" | "PATCH" | "DELETE",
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

const timeOffUrl = (org: string, id: string, rest = "") =>
  `/api/v1/organizations/${org}/professionals/${id}/time-off${rest}`;
const list = (org: string, id: string, headers: Headers, query = "") =>
  call("GET", timeOffUrl(org, id, query), headers);
/** Adds one, under a key of its own unless one is given. */
const add = (org: string, id: string, headers: Headers, body: unknown, key: string = newId()) =>
  call("POST", timeOffUrl(org, id), { ...headers, "idempotency-key": key }, body);
const remove = (org: string, id: string, headers: Headers, timeOffId: string) =>
  call("DELETE", timeOffUrl(org, id, `/${timeOffId}`), headers);

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}
const itemsOf = (res: LightMyRequestResponse) => bodyOf<{ items: TimeOffBody[] }>(res).items;

/** An error without its request id, and with the ids its own request named taken out. */
function refusalOf(res: LightMyRequestResponse, ...ids: string[]) {
  for (const personal of PERSONAL) expect(res.body).not.toContain(personal);
  const { code, message, details } = (res.json() as ErrorBody).error;
  let text = JSON.stringify({ status: res.statusCode, code, message, details: details ?? null });
  for (const id of ids) text = text.split(id).join("<the id asked>");
  return JSON.parse(text) as { status: number; code: string; message: string; details: unknown };
}

/** The starts of the slots one professional is free in on one day, as the agenda offers them. */
async function offered(a: Agenda, date: string): Promise<string[]> {
  const agenda = bodyOf<{
    days: Array<{
      date: string;
      slots: Array<{ start_time: string; professionals: Array<{ id: string }> }>;
    }>;
  }>(
    await call(
      "GET",
      `/api/v1/organizations/${a.org}/agenda/availability?service_id=${a.service}&from=${date}&to=${date}`,
      a.ownerH,
    ),
  );
  const starts = agenda.days
    .filter((day) => day.date === date)
    .flatMap((day) => day.slots)
    .filter((slot) => slot.professionals.some((p) => p.id === a.id))
    .map((slot) => slot.start_time);
  // The older availability route, which the AI's bookings share, says the same.
  const older = bodyOf<{
    days: Array<{
      slots: Array<{ start_time: string; available_members: Array<{ professional_id: string }> }>;
    }>;
  }>(
    await call(
      "GET",
      `/api/v1/organizations/${a.org}/calendars/${a.calendar}/availability?service_id=${a.service}&date_from=${date}&date_to=${date}`,
      a.ownerH,
    ),
  );
  expect(
    older.days[0]!.slots.filter((slot) =>
      slot.available_members.some((m) => m.professional_id === a.id),
    ).map((slot) => slot.start_time),
  ).toEqual(starts);
  return starts;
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
    person: { external_id: `person-${role}-${modules.join("-")}`, name: "Test Person", role },
    modules,
    delivery: "direct",
  });
  const { code } = bodyOf<{ code: string }>(grant, 201);
  const redeem = await call("POST", "/api/v1/embed/grants/redeem", bearer(EMBED_SERVICE_SECRET), {
    code,
  });
  return bodyOf<{ access_token: string }>(redeem).access_token;
}

// ----- What is saved is what the agenda offers -----

describe("what is saved is what the agenda offers", () => {
  it("a whole day off takes the day out and no other, and deleting it offers it again", async () => {
    const a = await withAgenda();
    expect(await offered(a, MONDAY)).toEqual(FULL_DAY);

    const created = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: MONDAY, all_day: true, reason: ` ${REASON} ` }),
      201,
    );
    expect(created).toEqual({
      id: expect.any(String) as string,
      date: MONDAY,
      all_day: true,
      start_time: null,
      end_time: null,
      reason: REASON,
      appointments_in_period: 0,
    });
    expect(await offered(a, MONDAY)).toEqual([]);
    expect(await offered(a, SUNDAY)).toEqual(FULL_DAY);
    expect(await offered(a, TUESDAY)).toEqual(FULL_DAY);

    expect(bodyOf(await remove(a.org, a.id, a.ownerH, created.id))).toEqual({ deleted: true });
    expect(await offered(a, MONDAY)).toEqual(FULL_DAY);
    expect(await overrides()).toEqual([]);
    // Deleted already: the same answer as an id nobody has.
    const nobodys = newId();
    expect(refusalOf(await remove(a.org, a.id, a.ownerH, created.id), created.id)).toEqual(
      refusalOf(await remove(a.org, a.id, a.ownerH, nobodys), nobodys),
    );
  });

  it("a block takes out the slots it touches: one that only meets its end or its start stays", async () => {
    const a = await withAgenda();
    // The start and the end of the block, and what is left of FULL_DAY.
    const cases: Array<[string, string, string[]]> = [
      // Ends when 10:30 starts, starts when 09:30 ends: both are offered.
      ["10:00", "10:30", ["09:00", "09:30", "10:30", "11:00", "11:30"]],
      // The first slot, and the last.
      ["09:00", "09:30", ["09:30", "10:00", "10:30", "11:00", "11:30"]],
      ["11:30", "12:00", ["09:00", "09:30", "10:00", "10:30", "11:00"]],
      // Before the working day, up to its start; and after it, from its end.
      ["07:00", "09:00", FULL_DAY],
      ["12:00", "23:59", FULL_DAY],
      // The whole working day and more.
      ["08:00", "13:00", []],
      // Off the grid: the slots it touches leave, and the calculation lays the
      // rest of the day from the end of the block.
      ["10:10", "10:20", ["09:00", "09:30", "10:20", "10:50", "11:20"]],
      ["09:59", "10:31", ["09:00", "10:31", "11:01"]],
    ];
    for (const [start, end, left] of cases) {
      const created = bodyOf<CreatedBody>(
        await add(a.org, a.id, a.ownerH, { date: MONDAY, start_time: start, end_time: end }),
        201,
      );
      expect(created).toMatchObject({
        all_day: false,
        start_time: start,
        end_time: end,
        reason: null,
      });
      expect(await offered(a, MONDAY), `${start}-${end}`).toEqual(left);
      expect(await offered(a, TUESDAY)).toEqual(FULL_DAY);
      bodyOf(await remove(a.org, a.id, a.ownerH, created.id));
      expect(await offered(a, MONDAY)).toEqual(FULL_DAY);
    }
  });

  it("two that overlap are two: the agenda offers neither, and deleting one leaves the other", async () => {
    const a = await withAgenda();
    const first = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: MONDAY, start_time: "09:30", end_time: "10:30" }),
      201,
    );
    const second = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: MONDAY, start_time: "10:00", end_time: "11:00" }),
      201,
    );
    expect(await offered(a, MONDAY)).toEqual(["09:00", "11:00", "11:30"]);
    bodyOf(await remove(a.org, a.id, a.ownerH, first.id));
    expect(await offered(a, MONDAY)).toEqual(["09:00", "09:30", "11:00", "11:30"]);
    // A whole day over a block, the same.
    const day = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: MONDAY, all_day: true }),
      201,
    );
    expect(await offered(a, MONDAY)).toEqual([]);
    bodyOf(await remove(a.org, a.id, a.ownerH, day.id));
    expect(await offered(a, MONDAY)).toEqual(["09:00", "09:30", "11:00", "11:30"]);
    bodyOf(await remove(a.org, a.id, a.ownerH, second.id));
    expect(await offered(a, MONDAY)).toEqual(FULL_DAY);
  });

  it("the same one twice is one, so deleting it is enough; another reason makes another", async () => {
    const a = await withAgenda();
    for (const period of [{ all_day: true }, { start_time: "10:00", end_time: "11:00" }] as const) {
      const body = { date: MONDAY, ...period, reason: REASON };
      const first = bodyOf<CreatedBody>(await add(a.org, a.id, a.ownerH, body), 201);
      expect(bodyOf<CreatedBody>(await add(a.org, a.id, a.ownerH, body), 201)).toEqual(first);
      expect(await overrides()).toHaveLength(1);

      const other = bodyOf<CreatedBody>(
        await add(a.org, a.id, a.ownerH, { date: MONDAY, ...period }),
        201,
      );
      expect(other.id).not.toBe(first.id);
      expect(
        itemsOf(await list(a.org, a.id, a.ownerH))
          .map((item) => item.id)
          .sort(),
      ).toEqual([first.id, other.id].sort());
      bodyOf(await remove(a.org, a.id, a.ownerH, other.id));
      bodyOf(await remove(a.org, a.id, a.ownerH, first.id));
      expect(await offered(a, MONDAY)).toEqual(FULL_DAY);
    }
    // Two periods, each with two added and two deleted: the repeats made no event.
    expect(await events()).toHaveLength(8);
  });

  it("one in the past is kept, and listed only when it is asked for", async () => {
    const a = await withAgenda();
    const past = plusDays(MONDAY, -60);
    const created = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: past, all_day: true }),
      201,
    );
    expect(itemsOf(await list(a.org, a.id, a.ownerH))).toEqual([]);
    const { appointments_in_period: _count, ...item } = created;
    expect(itemsOf(await list(a.org, a.id, a.ownerH, `?from=${past}`))).toEqual([item]);
  });
});

// ----- Appointments already made -----

describe("the appointments already made", () => {
  it("are counted when scheduled or confirmed and touching the period, and never written to", async () => {
    const a = await withAgenda();
    // Sao Paulo is three hours behind UTC, with no summer time: midnight of
    // Monday there is 03:00Z.
    await seedAppointment(a, `${MONDAY}T02:30:00Z`, `${MONDAY}T03:00:00Z`); // Sunday 23:30 to 24:00
    await seedAppointment(a, `${MONDAY}T02:45:00Z`, `${MONDAY}T03:15:00Z`); // over midnight, touches
    await seedAppointment(a, `${MONDAY}T13:00:00Z`, `${MONDAY}T13:30:00Z`); // Monday 10:00 to 10:30
    await seedAppointment(a, `${MONDAY}T13:30:00Z`, `${MONDAY}T14:00:00Z`, "confirmed"); // 10:30
    await seedAppointment(a, `${TUESDAY}T00:30:00Z`, `${TUESDAY}T01:00:00Z`); // Monday 21:30
    await seedAppointment(a, `${TUESDAY}T03:00:00Z`, `${TUESDAY}T03:30:00Z`); // Tuesday 00:00
    for (const status of ["cancelled", "completed", "no_show"]) {
      await seedAppointment(a, `${MONDAY}T13:00:00Z`, `${MONDAY}T13:30:00Z`, status);
    }
    // Another professional's, in the same day.
    await seedAppointment(
      { ...a, id: await seedProfessional(a.org) },
      `${MONDAY}T13:00:00Z`,
      `${MONDAY}T13:30:00Z`,
    );
    const before = await rowsOf("appointments");

    const count = async (body: Record<string, unknown>) =>
      bodyOf<CreatedBody>(await add(a.org, a.id, a.ownerH, { date: MONDAY, ...body }), 201)
        .appointments_in_period;
    expect(await count({ all_day: true })).toBe(4);
    expect(await count({ start_time: "10:00", end_time: "10:30" })).toBe(1);
    expect(await count({ start_time: "10:29", end_time: "10:31" })).toBe(2);
    // From the end of the last one, and up to the start of the first.
    expect(await count({ start_time: "11:00", end_time: "21:30" })).toBe(0);
    expect(await count({ start_time: "00:15", end_time: "10:00" })).toBe(0);
    expect(await count({ start_time: "00:14", end_time: "10:00" })).toBe(1);
    // The same one again counts what is there now.
    await seedAppointment(a, `${MONDAY}T15:00:00Z`, `${MONDAY}T15:30:00Z`);
    expect(await count({ all_day: true })).toBe(5);
    expect(await overrides()).toHaveLength(6);

    const after = await rowsOf("appointments");
    expect(after).toHaveLength(before.length + 1);
    expect(after).toEqual(expect.arrayContaining(before));
  });

  it("are counted in the time zone of the business's calendar", async () => {
    const a = await withAgenda("Asia/Tokyo");
    // Monday in Tokyo runs from Sunday 15:00Z to Monday 15:00Z.
    await seedAppointment(a, `${SUNDAY}T15:00:00Z`, `${SUNDAY}T15:30:00Z`);
    await seedAppointment(a, `${MONDAY}T14:30:00Z`, `${MONDAY}T15:00:00Z`);
    await seedAppointment(a, `${MONDAY}T15:00:00Z`, `${MONDAY}T15:30:00Z`);
    const day = await add(a.org, a.id, a.ownerH, { date: MONDAY, all_day: true });
    expect(bodyOf<CreatedBody>(day, 201).appointments_in_period).toBe(2);
    const block = { date: MONDAY, start_time: "00:00", end_time: "00:30" };
    expect(
      bodyOf<CreatedBody>(await add(a.org, a.id, a.ownerH, block), 201).appointments_in_period,
    ).toBe(1);
  });
});

// ----- The list -----

describe("the list", () => {
  it("comes by day, the whole day first and then by start, from the day asked", async () => {
    const a = await withAgenda();
    for (const body of [
      { date: TUESDAY, start_time: "08:00", end_time: "09:00" },
      { date: MONDAY, start_time: "14:00", end_time: "18:00" },
      { date: MONDAY, start_time: "09:00", end_time: "10:00" },
      { date: MONDAY, all_day: true, reason: REASON },
    ]) {
      bodyOf(await add(a.org, a.id, a.ownerH, body), 201);
    }
    const all = itemsOf(await list(a.org, a.id, a.ownerH));
    expect(all.map((item) => [item.date, item.all_day, item.start_time, item.end_time])).toEqual([
      [MONDAY, true, null, null],
      [MONDAY, false, "09:00", "10:00"],
      [MONDAY, false, "14:00", "18:00"],
      [TUESDAY, false, "08:00", "09:00"],
    ]);
    expect(Object.keys(all[0]!).sort()).toEqual(
      ["all_day", "date", "end_time", "id", "reason", "start_time"].sort(),
    );
    expect(itemsOf(await list(a.org, a.id, a.ownerH, `?from=${TUESDAY}`))).toEqual([all[3]]);
    expect(itemsOf(await list(a.org, a.id, a.ownerH, `?from=${plusDays(TUESDAY, 1)}`))).toEqual([]);
  });

  it("starts today, in the business's time zone, when `from` is absent", async () => {
    // Fourteen hours ahead of UTC and eleven behind: not the same day, whatever the hour.
    for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      const a = await withAgenda(timezone);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
      await seedOverride(a.org, a.id, "holiday", plusDays(today, -1));
      const kept = await seedOverride(a.org, a.id, "holiday", today);
      expect(itemsOf(await list(a.org, a.id, a.ownerH)).map((item) => item.id)).toEqual([kept]);
      await pool.query(`DELETE FROM professional_schedule_overrides`);
      await pool.query(`DELETE FROM professional_schedules`);
      await pool.query(`DELETE FROM professionals`);
      await clearTeam(pool);
    }
  });

  it("shows and deletes what the older route wrote, but not the hours added nor a block without times", async () => {
    const a = await withAgenda();
    const older = async (body: Record<string, unknown>) =>
      bodyOf<{ schedule_override: { id: string } }>(
        await call(
          "POST",
          `/api/v1/organizations/${a.org}/professionals/${a.id}/schedule-overrides`,
          { ...a.ownerH, "idempotency-key": newId() },
          { date: MONDAY, ...body },
        ),
        201,
      ).schedule_override.id;
    const day = await older({ type: "holiday" });
    const block = await older({ type: "block", start_time: "10:00", end_time: "11:00" });
    const extra = await older({ type: "extra", start_time: "14:00", end_time: "15:00" });
    const hidden = [
      extra,
      await seedOverride(a.org, a.id, "block", MONDAY),
      await seedOverride(a.org, a.id, "block", MONDAY, ["10:00", null]),
      await seedOverride(a.org, a.id, "block", MONDAY, [null, "11:00"]),
    ];
    // A whole day the older route took with times beside it is still a whole day.
    const timed = await seedOverride(a.org, a.id, "holiday", TUESDAY, ["10:00", "11:00"]);

    const items = itemsOf(await list(a.org, a.id, a.ownerH));
    expect(items.map((item) => item.id)).toEqual([day, block, timed]);
    expect(items[2]).toMatchObject({ all_day: true, start_time: null, end_time: null });

    const nobodys = newId();
    const unknown = refusalOf(await remove(a.org, a.id, a.ownerH, nobodys), nobodys);
    expect(unknown).toMatchObject({ status: 404, code: "NOT_FOUND" });
    for (const id of hidden) {
      expect(refusalOf(await remove(a.org, a.id, a.ownerH, id), id)).toEqual(unknown);
    }
    for (const id of [day, block, timed]) bodyOf(await remove(a.org, a.id, a.ownerH, id));
    expect((await overrides()).map((row) => (row as { id: string }).id)).toEqual(
      [...hidden].sort(),
    );
  });
});

// ----- What is refused -----

describe("what is refused", () => {
  it("a body or an address out of its format is a 400, and writes nothing", async () => {
    const a = await withAgenda();
    const times = { start_time: "10:00", end_time: "11:00" };
    for (const body of [
      {},
      { date: MONDAY },
      { date: MONDAY, all_day: false },
      { all_day: true },
      { date: MONDAY, start_time: "10:00" },
      { date: MONDAY, end_time: "11:00" },
      { date: MONDAY, all_day: true, ...times },
      { date: MONDAY, all_day: true, start_time: "10:00" },
      { date: MONDAY, start_time: "11:00", end_time: "10:00" },
      { date: MONDAY, start_time: "10:00", end_time: "10:00" },
      { date: MONDAY, start_time: "10:00", end_time: "24:00" },
      { date: "2027-02-30", all_day: true },
      { date: "tomorrow", all_day: true },
      { date: MONDAY, all_day: true, reason: "   " },
      { date: MONDAY, all_day: true, reason: `${REASON}${"x".repeat(500)}` },
      { date: MONDAY, all_day: true, type: "extra", reason: REASON },
      { date: MONDAY, all_day: true, professional_id: a.id },
    ]) {
      const refusal = refusalOf(await add(a.org, a.id, a.ownerH, body));
      expect(refusal, JSON.stringify(body)).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    }
    // Without its key.
    const keyless = await call("POST", timeOffUrl(a.org, a.id), a.ownerH, {
      date: MONDAY,
      all_day: true,
      reason: REASON,
    });
    expect(refusalOf(keyless)).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    for (const res of [
      await list(a.org, a.id, a.ownerH, "?from=2027-02-30"),
      await list(a.org, a.id, a.ownerH, "?from="),
      await list(a.org, "not-a-uuid", a.ownerH),
      await add(a.org, "not-a-uuid", a.ownerH, { date: MONDAY, all_day: true }),
      await remove(a.org, a.id, a.ownerH, "not-a-uuid"),
    ]) {
      expect(refusalOf(res)).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    }
    expect(await overrides()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("a write the database refuses logs its error without the reason", async () => {
    const a = await withAgenda();
    // A character no text column takes: the driver's error carries every parameter.
    const res = await add(a.org, a.id, a.ownerH, {
      date: MONDAY,
      all_day: true,
      reason: `${REASON}\u0000`,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    refusalOf(res);
    expect(await overrides()).toEqual([]);
    expect(await events()).toEqual([]);
    // The log lines are read after every case; here there are some to read.
    expect(logLines.length).toBeGreaterThan(0);
  });
});

// ----- Who may do what -----

type Outcome = "writes" | "reads" | { status: number; code: string; details?: unknown };

/** Calls the three routes as one caller and checks each answer and what was written. */
async function exercise(org: string, who: string, headers: Headers, outcome: Outcome) {
  const id = await seedProfessional(org);
  const there = await seedOverride(org, id, "holiday", MONDAY, [null, null], REASON);
  const before = await overrides();
  const written = (await events()).length;

  const read = await list(org, id, headers);
  const added = await add(org, id, headers, { date: TUESDAY, all_day: true, reason: REASON });
  const removed = await remove(org, id, headers, there);

  if (outcome === "writes" || outcome === "reads") {
    expect(
      itemsOf(read).map((item) => [item.id, item.reason]),
      who,
    ).toEqual([[there, REASON]]);
  } else {
    expect(refusalOf(read), `${who} GET`).toMatchObject(outcome);
  }
  if (outcome === "writes") {
    const created = bodyOf<CreatedBody>(added, 201);
    expect(bodyOf(removed), who).toEqual({ deleted: true });
    expect(itemsOf(await list(org, id, headers)).map((item) => item.id)).toEqual([created.id]);
    expect((await events()).length, who).toBe(written + 2);
    return;
  }
  const refused =
    outcome === "reads"
      ? { status: 403, code: "FORBIDDEN", details: { required_role: "admin" } }
      : outcome;
  // A login below both minimums is told the one of the route it called.
  const viewer = outcome !== "reads" && JSON.stringify(outcome.details)?.includes("operator");
  const expected = viewer ? { ...refused, details: { required_role: "admin" } } : refused;
  expect(refusalOf(added), `${who} POST`).toMatchObject(expected);
  expect(refusalOf(removed), `${who} DELETE`).toMatchObject(expected);
  expect(await overrides(), who).toEqual(before);
  expect((await events()).length, who).toBe(written);
}

const NEEDS_OPERATOR: Outcome = {
  status: 403,
  code: "FORBIDDEN",
  details: { required_role: "operator" },
};
const WITHOUT_MODULE: Outcome = {
  status: 403,
  code: "FORBIDDEN",
  details: { module: "professionals" },
};
const NO_ACCESS: Outcome = { status: 403, code: "FORBIDDEN", details: null };
const UNAUTHENTICATED: Outcome = { status: 401, code: "UNAUTHENTICATED" };

describe("who may do what", () => {
  it("a login: owner and admin write, reception reads, a professional does neither", async () => {
    const { org, ownerH } = await withAgenda();
    await seedLogin(org, "admin", ADMIN_LOGIN);
    await seedLogin(org, "operator", OPERATOR_LOGIN);
    await seedLogin(org, "professional_viewer", VIEWER_LOGIN);
    const without = await seedLogin(org, "admin", WITHOUT_MODULE_LOGIN);
    await setMemberAdjustments(pool, without, { remove_modules: ["professionals"] });

    await exercise(org, "owner", ownerH, "writes");
    await exercise(org, "admin", asLogin(org, ADMIN_LOGIN), "writes");
    await exercise(org, "reception", asLogin(org, OPERATOR_LOGIN), "reads");
    await exercise(org, "professional", asLogin(org, VIEWER_LOGIN), NEEDS_OPERATOR);
    await exercise(org, "without module", asLogin(org, WITHOUT_MODULE_LOGIN), WITHOUT_MODULE);
  });

  it("a partner's person by its role and modules, and the partner's key everything", async () => {
    const { org } = await withAgenda();
    const p = await partnerOwning(org);
    const admin = await personToken(p, org, "admin", ["professionals"]);
    await exercise(org, "person admin", bearer(admin), "writes");
    await exercise(org, "partner key", bearer(p.key), "writes");
    const operator = await personToken(p, org, "operator", ["professionals"]);
    await exercise(org, "person operator", bearer(operator), "reads");
    const elsewhere = await personToken(p, org, "admin", ["agenda", "services"]);
    await exercise(org, "person without module", bearer(elsewhere), WITHOUT_MODULE);

    // Each write is its author's: the person, then the key, never the key itself.
    const authors = (await events()).map((event) => {
      expect(event.actor_type).toBe("partner");
      expect(event.actor_id).toBe(p.partnerId);
      return Object.keys(event.after_json!).sort();
    });
    const what = ["date", "time_off_id"];
    expect(authors).toEqual([
      [...what, "partner_person_id"].sort(),
      [...what, "partner_person_id"].sort(),
      [...what, "credential_prefix"].sort(),
      [...what, "credential_prefix"].sort(),
    ]);
    expect(JSON.stringify(await events())).not.toContain(p.key);
  });

  it("nobody, a staff token, another organization's owner, a disabled member and a disabled organization", async () => {
    const { org, ownerH } = await withAgenda();
    await seedLogin(await seedOrganization(), "owner", OUTSIDER_LOGIN);
    const disabled = await seedLogin(org, "owner", DISABLED_LOGIN);
    await setMemberStatus(pool, disabled, "disabled");
    await exercise(org, "nobody", {}, UNAUTHENTICATED);
    await exercise(org, "staff", bearer(staffToken), UNAUTHENTICATED);
    await exercise(org, "outsider", asLogin(org, OUTSIDER_LOGIN), NO_ACCESS);
    await exercise(org, "disabled member", asLogin(org, DISABLED_LOGIN), NO_ACCESS);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    await exercise(org, "disabled organization", ownerH, {
      status: 403,
      code: "ORGANIZATION_DISABLED",
    });
  });
});

// ----- One organization never sees another's -----

describe("another organization", () => {
  it("its professional and its time off answer as ones that do not exist, on every route", async () => {
    const mine = await withAgenda();
    const theirs = await withAgendaOf(OUTSIDER_LOGIN);
    const secret = await seedOverride(
      theirs.org,
      theirs.id,
      "holiday",
      MONDAY,
      [null, null],
      THEIR_REASON,
    );
    await seedAppointment(theirs, `${MONDAY}T13:00:00Z`, `${MONDAY}T13:30:00Z`);
    const before = await overrides();
    const nobodys = newId();
    const body = { date: MONDAY, all_day: true, reason: REASON };
    const { org, ownerH } = mine;

    const p = await partnerOwning(org);
    for (const headers of [ownerH, bearer(p.key)]) {
      // Their professional, with their time off's id where a route takes one.
      for (const ask of [
        (id: string) => list(org, id, headers),
        (id: string) => add(org, id, headers, body),
        (id: string) => remove(org, id, headers, secret),
      ]) {
        const foreign = refusalOf(await ask(theirs.id), theirs.id);
        expect(foreign).toMatchObject({ status: 404, code: "NOT_FOUND" });
        expect(foreign).toEqual(refusalOf(await ask(nobodys), nobodys));
      }
      // Their time off through my professional.
      const foreign = refusalOf(await remove(org, mine.id, headers, secret), secret);
      expect(foreign).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(foreign).toEqual(refusalOf(await remove(org, mine.id, headers, nobodys), nobodys));
    }
    // Their organization in the path: my login has no access, my partner's key finds nothing.
    expect(refusalOf(await list(theirs.org, theirs.id, ownerH))).toMatchObject({ status: 403 });
    expect(refusalOf(await list(theirs.org, theirs.id, bearer(p.key)))).toMatchObject({
      status: 404,
    });
    expect(await overrides()).toEqual(before);
    expect(await events()).toEqual([]);
    expect(itemsOf(await list(org, mine.id, ownerH))).toEqual([]);
    expect(await offered(mine, MONDAY)).toEqual(FULL_DAY);
  });

  it("another professional's time off is not reached through one's own, in the same organization", async () => {
    const a = await withAgenda();
    const other = await seedProfessional(a.org);
    const hers = await seedOverride(a.org, other, "holiday", MONDAY);
    expect(refusalOf(await remove(a.org, a.id, a.ownerH, hers))).toMatchObject({ status: 404 });
    expect(itemsOf(await list(a.org, a.id, a.ownerH))).toEqual([]);
    expect(itemsOf(await list(a.org, other, a.ownerH)).map((item) => item.id)).toEqual([hers]);
    expect(await offered(a, MONDAY)).toEqual(FULL_DAY);
  });

  it("a row or an appointment that names another organization is not shown, counted nor deleted", async () => {
    const mine = await withAgenda();
    const theirs = await seedOrganization();
    const stray = await seedOverride(
      theirs,
      mine.id,
      "holiday",
      MONDAY,
      [null, null],
      THEIR_REASON,
    );
    await seedAppointment({ ...mine, org: theirs }, `${MONDAY}T13:00:00Z`, `${MONDAY}T13:30:00Z`);
    expect(itemsOf(await list(mine.org, mine.id, mine.ownerH))).toEqual([]);
    expect(refusalOf(await remove(mine.org, mine.id, mine.ownerH, stray))).toMatchObject({
      status: 404,
    });
    const day = await add(mine.org, mine.id, mine.ownerH, { date: MONDAY, all_day: true });
    expect(bodyOf<CreatedBody>(day, 201).appointments_in_period).toBe(0);
    expect(await overrides()).toHaveLength(2);
  });
});

/** Another organization with an agenda, under another login. */
async function withAgendaOf(login: string): Promise<Agenda> {
  const org = await seedOrganization();
  const owner = await seedLogin(org, "owner", login);
  return {
    org,
    owner,
    ownerH: asLogin(org, login),
    calendar: await seedCalendar(org),
    service: await seedService(org),
    id: await seedProfessional(org),
  };
}

// ----- Nothing written twice, the revision and the events -----

describe("what is written", () => {
  it("the same request twice adds one and answers the same, even after it was deleted", async () => {
    const a = await withAgenda();
    const key = newId();
    const body = { date: MONDAY, all_day: true, reason: REASON };
    const first = await add(a.org, a.id, a.ownerH, body, key);
    const { id } = bodyOf<CreatedBody>(first, 201);
    const again = await add(a.org, a.id, a.ownerH, body, key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await overrides()).toHaveLength(1);
    bodyOf(await remove(a.org, a.id, a.ownerH, id));
    bodyOf(await add(a.org, a.id, a.ownerH, body, key), 201);
    expect(await overrides()).toEqual([]);
    expect(await events()).toHaveLength(2);
  });

  it("the same one sent several times at once is one, with the same key or not, and is deleted once", async () => {
    const a = await withAgenda();
    const key = newId();
    const body = { date: MONDAY, start_time: "10:00", end_time: "11:00", reason: REASON };
    const answers = await Promise.all(
      [key, key, newId(), newId(), newId()].map((k) => add(a.org, a.id, a.ownerH, body, k)),
    );
    const ids = new Set(answers.map((res) => bodyOf<CreatedBody>(res, 201).id));
    expect(ids.size).toBe(1);
    expect(await overrides()).toHaveLength(1);
    expect(await events()).toHaveLength(1);

    const deletions = await Promise.all(
      [1, 2, 3, 4].map(() => remove(a.org, a.id, a.ownerH, [...ids][0]!)),
    );
    expect(deletions.map((res) => res.statusCode).sort()).toEqual([200, 404, 404, 404]);
    expect(await events()).toHaveLength(2);
  });

  it("the professional's revision does not move, and a change made with it before still goes through", async () => {
    const a = await withAgenda();
    const professional = await pool.query(`SELECT * FROM professionals WHERE id = $1`, [a.id]);
    const { id } = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, { date: MONDAY, all_day: true }),
      201,
    );
    bodyOf(await remove(a.org, a.id, a.ownerH, id));
    expect((await pool.query(`SELECT * FROM professionals WHERE id = $1`, [a.id])).rows).toEqual(
      professional.rows,
    );
    const patched = await call(
      "PATCH",
      `/api/v1/organizations/${a.org}/professionals/${a.id}`,
      { ...a.ownerH, "idempotency-key": newId() },
      { base_revision: 1, bio: "Example bio" },
    );
    expect(patched.statusCode, patched.body).toBe(200);
    expect(await revisionOf(a.id)).toBe(2);
  });

  it("one event for each write, with the ids and the day and nothing else", async () => {
    const a = await withAgenda();
    const { id } = bodyOf<CreatedBody>(
      await add(a.org, a.id, a.ownerH, {
        date: MONDAY,
        start_time: "10:00",
        end_time: "11:00",
        reason: REASON,
      }),
      201,
    );
    itemsOf(await list(a.org, a.id, a.ownerH));
    bodyOf(await remove(a.org, a.id, a.ownerH, id));
    const event = {
      organization_id: a.org,
      entity_type: "professional",
      entity_id: a.id,
      actor_type: "user",
      actor_id: a.owner,
      reason_text: null,
      before_json: null,
      after_json: { time_off_id: id, date: MONDAY },
    };
    expect(await events()).toEqual([
      { action: "professional.time_off_added", ...event },
      { action: "professional.time_off_deleted", ...event },
    ]);
  });
});
