/**
 * Integration test — what is read around a customer's card, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/customers/{id}/appointments   GET
 *   /api/v1/customers/{id}/profile, /facts, /export                       GET
 *   /api/v1/customers/{id}/facts                                          POST
 *
 * and the phone a customer has only in its channel, in the card, the list and
 * the search. (Who may call the appointments, by role, module and kind of
 * caller, is walked with the rest of the table in customers-routes.test.ts.)
 *
 * What it holds:
 *
 *  - the appointments: the newest first, the cancelled ones included, at the
 *    business's time, ten a page; names and no contact;
 *  - one organization never sees another's: not by the customer's id, nor
 *    through an appointment, its service or its professional, nor through a
 *    channel or a fact whose row names another organization;
 *  - the three reads without an organization in the path: a Bevox login only,
 *    with the role and the module, refused before anything is read; the
 *    export for an admin; the answers with their declared fields only;
 *  - the one write beside them, of a fact: a Bevox login only, with the role
 *    and the module, refused before anything is read or written; written in
 *    the login's organization and no other, and once for a request repeated;
 *  - the channel's phone: which channel's, only when the card has none, found
 *    by a search, never whole in a list, never taken by a write;
 *  - no name, phone, e-mail, note or fact in a log line or an error, even
 *    when the database fails.
 *
 * The callers are made the real way, as in customers-routes.test.ts; every
 * secret is obviously fake and every name, phone and note is synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Each case makes its own organizations.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/customers-card-reads.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as PartnerService from "@/modules/partners/service.js";

import { seedMember, setMemberAdjustments, setMemberRole } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const CLI = { kind: "cli" } as const;
// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

type Role = "professional_viewer" | "operator" | "admin" | "owner";
const ROLES: readonly Role[] = ["professional_viewer", "operator", "admin", "owner"];
const loginOf = (role: Role) => `test_login_${role}`;

const NAME = "Test Customer Zircon";
const OTHER_NAME = "Test Customer Beryl";
const PHONE = "+00 (12) 3456-7890";
const CHANNEL_PHONE = "+009876543210";
const EMAIL = "customer.zircon@example.com";
const NOTES = "Synthetic note: prefers mornings";
const FACT = "synthetic fact Obsidian";
const SERVICE = "Test Service Quartz";
const PROFESSIONAL = "Test Professional Opal";
const NEVER_LOGGED = [
  "Zircon",
  "Beryl",
  "3456-7890",
  "34567890",
  "9876543210",
  "customer.zircon",
  "prefers mornings",
  "Obsidian",
  "Quartz",
  "Opal",
];

interface Line {
  id: string;
  date: string;
  start_time: string;
  service_name: string;
  professional_name: string;
  status: string;
}
interface Page<T> {
  data: T[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface Summary {
  id: string;
  full_name: string;
  phone_tail: string | null;
}
type Card = Record<string, unknown> & {
  primary_phone: string | null;
  channel_phone: string | null;
};

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let newId: () => string;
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
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  // The most verbose level: the logger hides credentials only, nothing personal.
  process.env.LOG_LEVEL = "trace";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write: (line: string) => void logLines.push(line),
  };
  partners = await import("@/modules/partners/service.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

beforeEach(() => {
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

/** An organization with a login of each role. */
async function seedOrganization(timezone = "America/Sao_Paulo"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR','active')`,
    [id, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  for (const role of ROLES) {
    await seedMember(pool, { organizationId: id, role, clerkUserId: loginOf(role) });
  }
  return id;
}

const as = (organizationId: string, role: Role) => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": loginOf(role),
});
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

async function seedCustomer(
  organizationId: string,
  over: { name?: string; phone?: string | null; deleted?: boolean } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO customers
       (id, organization_id, full_name, primary_phone, primary_email, notes_internal, deleted_at)
     VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::boolean THEN now() END)`,
    [
      id,
      organizationId,
      over.name ?? NAME,
      over.phone === undefined ? PHONE : over.phone,
      EMAIL,
      NOTES,
      over.deleted ?? false,
    ],
  );
  return id;
}

async function seedChannel(
  organizationId: string,
  customerId: string,
  over: { phone?: string | null; primary?: boolean; provider?: string; createdAt?: string } = {},
): Promise<void> {
  const id = newId();
  await pool.query(
    `INSERT INTO customer_channels
       (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary,
        created_at)
     VALUES ($1::uuid,$2,$3,$4,$1::uuid::text,$5,$6,$7)`,
    [
      id,
      organizationId,
      customerId,
      over.provider ?? "wa",
      over.phone === undefined ? CHANNEL_PHONE : over.phone,
      over.primary ?? true,
      over.createdAt ?? "2026-05-01T00:00:00Z",
    ],
  );
}

async function seedCalendar(
  organizationId: string,
  timezone: string,
  createdAt: string,
  active = true,
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone, is_active, created_at)
     VALUES ($1,$2,'Example Calendar',$3,$4,$5)`,
    [id, organizationId, timezone, active, createdAt],
  );
  return id;
}

async function seedService(organizationId: string, name = SERVICE, active = true): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
     VALUES ($1,$2,$3,30,'BRL',$4)`,
    [id, organizationId, name, active],
  );
  return id;
}

async function seedProfessional(organizationId: string, name = PROFESSIONAL): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,$3,'provider',true,true)`,
    [id, organizationId, name],
  );
  return id;
}

interface Agenda {
  organizationId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

async function seedAgenda(organizationId: string, timezone = "America/Sao_Paulo"): Promise<Agenda> {
  return {
    organizationId,
    calendarId: await seedCalendar(organizationId, timezone, "2026-01-01T00:00:00Z"),
    serviceId: await seedService(organizationId),
    professionalId: await seedProfessional(organizationId),
  };
}

async function seedAppointment(
  agenda: Agenda,
  customerId: string | null,
  startAt: string,
  status = "scheduled",
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_id,
        customer_name, customer_phone, customer_email, start_at, end_at, status,
        cancellation_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$10::timestamptz + interval '30 minutes',
             $11,$12)`,
    [
      id,
      agenda.organizationId,
      agenda.calendarId,
      agenda.serviceId,
      agenda.professionalId,
      customerId,
      NAME,
      PHONE,
      EMAIL,
      startAt,
      status,
      status === "cancelled" ? NOTES : null,
    ],
  );
  return id;
}

async function seedFact(
  organizationId: string,
  customerId: string,
  key: string,
  over: { value?: string; private?: boolean; supersededBy?: string } = {},
): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO customer_facts
       (id, organization_id, customer_id, fact_key, fact_value, confidence, source_type,
        is_private, superseded_by)
     VALUES ($1,$2,$3,$4,$5,0.9,'ai_extracted',$6,$7)`,
    [
      id,
      organizationId,
      customerId,
      key,
      over.value ?? FACT,
      over.private ?? false,
      over.supersededBy ?? null,
    ],
  );
  return id;
}

function get(url: string, headers: Record<string, string>): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url, headers });
}

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): {
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  const { request_id: _ignored, ...rest } = (
    res.json() as { error: { code: string; message: string; request_id: string } }
  ).error;
  return rest;
}

const customersUrl = (organizationId: string, path = "") =>
  `/api/v1/organizations/${organizationId}/customers${path}`;
const appointmentsUrl = (organizationId: string, customerId: string, query = "") =>
  customersUrl(organizationId, `/${customerId}/appointments${query}`);

async function appointments(
  organizationId: string,
  customerId: string,
  query = "",
): Promise<Page<Line>> {
  return bodyOf(
    await get(appointmentsUrl(organizationId, customerId, query), as(organizationId, "operator")),
  );
}

async function list(organizationId: string): Promise<Page<Summary>> {
  return bodyOf(await get(customersUrl(organizationId), as(organizationId, "operator")));
}

async function search(organizationId: string, q: string): Promise<Page<Summary>> {
  return bodyOf(
    await app.inject({
      method: "POST",
      url: customersUrl(organizationId, "/search"),
      headers: as(organizationId, "operator"),
      payload: { q, per_page: 100 },
    }),
  );
}

async function card(organizationId: string, customerId: string): Promise<Card> {
  return bodyOf(
    await get(customersUrl(organizationId, `/${customerId}`), as(organizationId, "operator")),
  );
}

function expectNothingPersonalLogged(): void {
  const logged = logLines.join("\n");
  expect(logLines.length).toBeGreaterThan(0);
  for (const value of NEVER_LOGGED) expect(logged, value).not.toContain(value);
}

// ----- A customer's appointments -----

describe("a customer's appointments", () => {
  it("are the newest first, the cancelled ones included, with names and no contact", async () => {
    const org = await seedOrganization();
    const agenda = await seedAgenda(org);
    const customerId = await seedCustomer(org);
    const middle = await seedAppointment(agenda, customerId, "2027-01-05T12:00:00Z", "cancelled");
    const oldest = await seedAppointment(agenda, customerId, "2026-11-05T12:00:00Z", "completed");
    const newest = await seedAppointment(agenda, customerId, "2027-02-05T12:00:00Z", "confirmed");
    const missed = await seedAppointment(agenda, customerId, "2026-10-05T12:00:00Z", "no_show");
    // Another customer's, and one with a typed name only.
    await seedAppointment(agenda, await seedCustomer(org), "2027-01-06T12:00:00Z");
    await seedAppointment(agenda, null, "2027-01-07T12:00:00Z");
    // A service no longer offered keeps its name in the history.
    await pool.query(`UPDATE services SET is_active = false WHERE id = $1`, [agenda.serviceId]);

    const res = await get(appointmentsUrl(org, customerId), as(org, "operator"));
    const names = { service_name: SERVICE, professional_name: PROFESSIONAL };
    expect(bodyOf<Page<Line>>(res)).toEqual({
      data: [
        { id: newest, date: "2027-02-05", start_time: "09:00", ...names, status: "confirmed" },
        { id: middle, date: "2027-01-05", start_time: "09:00", ...names, status: "cancelled" },
        { id: oldest, date: "2026-11-05", start_time: "09:00", ...names, status: "completed" },
        { id: missed, date: "2026-10-05", start_time: "09:00", ...names, status: "no_show" },
      ],
      pagination: { page: 1, per_page: 10, total: 4, total_pages: 1 },
    });
    for (const value of ["Zircon", "3456", "example.com", "Synthetic note"]) {
      expect(res.body, value).not.toContain(value);
    }
    expectNothingPersonalLogged();
  });

  it("are at the business's time: the oldest active calendar's, or the organization's without one", async () => {
    const org = await seedOrganization("America/Sao_Paulo");
    const agenda = await seedAgenda(org, "Asia/Tokyo");
    await seedCalendar(org, "Europe/Lisbon", "2026-03-01T00:00:00Z");
    // Older, and not in use.
    await seedCalendar(org, "America/New_York", "2025-01-01T00:00:00Z", false);
    // Another organization's older calendar has no say.
    await seedCalendar(await seedOrganization(), "Asia/Kolkata", "2024-01-01T00:00:00Z");
    const customerId = await seedCustomer(org);
    await seedAppointment(agenda, customerId, "2027-01-04T20:30:00Z");

    // Already the next day there.
    const timeOf = async () => {
      const [line] = (await appointments(org, customerId)).data;
      return [line!.date, line!.start_time];
    };
    expect(await timeOf()).toEqual(["2027-01-05", "05:30"]);
    await pool.query(`UPDATE calendars SET is_active = false WHERE organization_id = $1`, [org]);
    expect(await timeOf()).toEqual(["2027-01-04", "17:30"]);
  });

  it("come ten a page, each once, and two with one start keep their places", async () => {
    const org = await seedOrganization();
    const agenda = await seedAgenda(org);
    const customerId = await seedCustomer(org);
    const seeded: string[] = [];
    // Twenty-three, in three groups of one same start.
    for (let i = 0; i < 23; i++) {
      seeded.push(await seedAppointment(agenda, customerId, `2027-01-0${1 + (i % 3)}T12:00:00Z`));
    }
    const first = await appointments(org, customerId);
    expect(first.pagination).toEqual({ page: 1, per_page: 10, total: 23, total_pages: 3 });
    const second = await appointments(org, customerId, "?page=2");
    const third = await appointments(org, customerId, "?page=3");
    expect([first, second, third].map((page) => page.data.length)).toEqual([10, 10, 3]);
    const all = [...first.data, ...second.data, ...third.data];
    expect(all.map((line) => line.id).sort()).toEqual([...seeded].sort());
    expect(all.map((line) => line.date)).toEqual(
      all
        .map((line) => line.date)
        .sort()
        .reverse(),
    );
    expect((await appointments(org, customerId, "?per_page=100")).data).toEqual(all);
    expect(await appointments(org, customerId, "?page=4")).toEqual({
      data: [],
      pagination: { page: 4, per_page: 10, total: 23, total_pages: 3 },
    });
    // Out of range is brought into range, never refused.
    const odd = await appointments(org, customerId, "?page=0&per_page=1000");
    expect(odd.pagination).toMatchObject({ page: 1, per_page: 100 });
    expect((await appointments(org, customerId, "?page=1e30")).data).toEqual([]);
    // A customer with none.
    expect(await appointments(org, await seedCustomer(org))).toEqual({
      data: [],
      pagination: { page: 1, per_page: 10, total: 0, total_pages: 1 },
    });
  });

  it("another organization's customer, a deleted one and an unknown one are the same 404", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const foreign = await seedCustomer(other);
    await seedAppointment(await seedAgenda(other), foreign, "2027-01-05T12:00:00Z");
    const deleted = await seedCustomer(org, { deleted: true });
    await seedAppointment(await seedAgenda(org), deleted, "2027-01-05T12:00:00Z");
    for (const id of [foreign, deleted, newId()]) {
      const res = await get(appointmentsUrl(org, id), as(org, "owner"));
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toEqual({
        code: "NOT_FOUND",
        message: `Customer "${id}" not found`,
        details: { resource: "Customer", id },
      });
    }
  });

  it("nothing of another organization comes through a row that crosses the two", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const agenda = await seedAgenda(org);
    const theirs = await seedAgenda(other);
    await pool.query(`UPDATE services SET name = 'Their Service' WHERE id = $1`, [
      theirs.serviceId,
    ]);
    await pool.query(`UPDATE professionals SET name = 'Their Professional' WHERE id = $1`, [
      theirs.professionalId,
    ]);
    const customerId = await seedCustomer(org);
    const own = await seedAppointment(agenda, customerId, "2027-01-05T12:00:00Z");
    // Their appointment that names our customer; ours that name their service or professional.
    await seedAppointment(theirs, customerId, "2027-01-06T12:00:00Z");
    // The same with our service and professional too: only the appointment's own row says it is theirs.
    await seedAppointment({ ...agenda, organizationId: other }, customerId, "2027-01-09T12:00:00Z");
    await seedAppointment(
      { ...agenda, serviceId: theirs.serviceId },
      customerId,
      "2027-01-07T12:00:00Z",
    );
    await seedAppointment(
      { ...agenda, professionalId: theirs.professionalId },
      customerId,
      "2027-01-08T12:00:00Z",
    );
    const page = await appointments(org, customerId);
    expect(page.data.map((line) => line.id)).toEqual([own]);
    // Not counted either.
    expect(page.pagination.total).toBe(1);
    expect(JSON.stringify(page)).not.toContain("Their");
  });
});

// ----- The three reads without an organization in the path -----

const READS = ["profile", "facts", "export"] as const;
type Read = (typeof READS)[number];
/** Written here and not read from the table. */
const MINIMUM: Record<Read, Role> = { profile: "operator", facts: "operator", export: "admin" };
const readUrl = (customerId: string, read: Read) => `/api/v1/customers/${customerId}/${read}`;

describe("the reads without an organization in the path", () => {
  for (const role of ROLES) {
    it(`a ${role} reads what its role reaches, and gets 403 on the rest`, async () => {
      const org = await seedOrganization();
      const customerId = await seedCustomer(org);
      await seedFact(org, customerId, "synthetic_key", { private: true });
      for (const read of READS) {
        const res = await get(readUrl(customerId, read), as(org, role));
        if (ROLES.indexOf(role) >= ROLES.indexOf(MINIMUM[read])) {
          expect(res.statusCode, `${read}: ${res.body}`).toBe(200);
          expect(res.body, read).toContain(FACT);
          continue;
        }
        expect(res.statusCode, `${read}: ${res.body}`).toBe(403);
        expect(errorOf(res).code).toBe("FORBIDDEN");
        expect(errorOf(res).details, read).toEqual({ required_role: MINIMUM[read] });
        for (const value of NEVER_LOGGED) expect(res.body, value).not.toContain(value);
        // Refused before the id is looked at: not a 400, not a 404.
        for (const id of ["not-a-uuid", newId()]) {
          const blind = await get(readUrl(id, read), as(org, role));
          expect(blind.statusCode, `${read} ${id}: ${blind.body}`).toBe(403);
        }
      }
      expectNothingPersonalLogged();
    });
  }

  it("a login without the customers module gets 403 on each, an owner included", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const owner = await pool.query<{ id: string }>(
      `SELECT id FROM memberships WHERE organization_id = $1 AND role = 'owner'`,
      [org],
    );
    await setMemberAdjustments(pool, owner.rows[0]!.id, { remove_modules: ["customers"] });
    for (const read of READS) {
      const res = await get(readUrl(customerId, read), as(org, "owner"));
      expect(res.statusCode, `${read}: ${res.body}`).toBe(403);
      expect(errorOf(res).details, read).toEqual({ module: "customers" });
    }
  });

  it("take a Bevox login only: a partner key and a partner's person get 401, as no credentials do", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const partner = await partners.createPartner("Example Partner", CLI);
    const { key } = await partners.issueCredential(partner.id, "test key", CLI);
    await partners.linkOrganization(partner.id, org, CLI);
    const grant = await app.inject({
      method: "POST",
      url: "/api/v1/partner/embed-grants",
      headers: bearer(key),
      payload: {
        organization_id: org,
        person: { external_id: "person-owner", name: "Test Person", role: "owner" },
        modules: ["customers"],
        delivery: "direct",
      },
    });
    const { code } = bodyOf<{ code: string }>(grant, 201);
    const redeemed = bodyOf<{ access_token: string }>(
      await app.inject({
        method: "POST",
        url: "/api/v1/embed/grants/redeem",
        headers: bearer(EMBED_SERVICE_SECRET),
        payload: { code },
      }),
    );
    // Both are good on the card of the same customer.
    for (const token of [key, redeemed.access_token]) {
      bodyOf(await get(customersUrl(org, `/${customerId}`), bearer(token)));
      bodyOf(await get(appointmentsUrl(org, customerId), bearer(token)));
      for (const read of READS) {
        const res = await get(readUrl(customerId, read), bearer(token));
        expect(res.statusCode, `${read}: ${res.body}`).toBe(401);
      }
    }
    for (const read of READS) {
      expect((await get(readUrl(customerId, read), {})).statusCode, read).toBe(401);
      // A login whose token names no organization.
      const noClaim = await get(readUrl(customerId, read), {
        "x-test-clerk-user": loginOf("owner"),
      });
      expect(noClaim.statusCode, `${read}: ${noClaim.body}`).toBe(403);
    }
  });

  it("another organization's customer, a deleted one and an unknown one are the same 404", async () => {
    const org = await seedOrganization();
    const foreign = await seedCustomer(await seedOrganization());
    const deleted = await seedCustomer(org, { deleted: true });
    for (const read of READS) {
      for (const id of [foreign, deleted, newId()]) {
        const res = await get(readUrl(id, read), as(org, "owner"));
        expect(res.statusCode, `${read}: ${res.body}`).toBe(404);
        expect(errorOf(res)).toEqual({
          code: "NOT_FOUND",
          message: `Customer "${id}" not found`,
          details: { resource: "Customer", id },
        });
      }
      const malformed = await get(readUrl("not-a-uuid", read), as(org, "owner"));
      expect(malformed.statusCode, read).toBe(400);
    }
  });

  it("answer the card and the facts in force of the organization, with their declared fields only", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const customerId = await seedCustomer(org);
    await seedChannel(org, customerId);
    const newer = await seedFact(org, customerId, "newer");
    await seedFact(org, customerId, "replaced", { supersededBy: newer });
    const hidden = await seedFact(org, customerId, "hidden", { private: true });
    // A row of another organization that names this customer.
    await seedFact(other, customerId, "foreign", { value: "Their fact" });

    const customer = {
      id: customerId,
      organization_id: org,
      full_name: NAME,
      preferred_name: null,
      primary_phone: PHONE,
      channel_phone: CHANNEL_PHONE,
      primary_email: EMAIL,
      notes_internal: NOTES,
      ai_opt_out: false,
      status: "active",
      revision: 1,
    };
    const fact = (id: string, key: string, isPrivate: boolean) => ({
      id,
      organization_id: org,
      customer_id: customerId,
      fact_key: key,
      fact_value: FACT,
      category: null,
      confidence: "0.900",
      source_type: "ai_extracted",
      is_private: isPrivate,
    });
    const facts = [fact(newer, "newer", false), fact(hidden, "hidden", true)];

    expect(bodyOf(await get(readUrl(customerId, "facts"), as(org, "operator")))).toEqual({
      items: facts,
    });
    expect(bodyOf(await get(readUrl(customerId, "profile"), as(org, "operator")))).toEqual({
      customer,
      facts,
    });
    const exported = bodyOf<{ generated_at: string }>(
      await get(readUrl(customerId, "export"), as(org, "admin")),
    );
    expect(exported).toEqual({
      schema_version: "1.0.0-poc",
      generated_at: exported.generated_at,
      organization_id: org,
      customer,
      facts,
      messages: [],
      audit_events: [],
    });
    expect(new Date(exported.generated_at).toISOString()).toBe(exported.generated_at);
    expectNothingPersonalLogged();
  });

  it("a disabled organization is closed on each", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const read of READS) {
      const res = await get(readUrl(customerId, read), as(org, "owner"));
      expect(res.statusCode, `${read}: ${res.body}`).toBe(403);
      expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    }
  });
});

// ----- The older write of a fact -----

const NEW_FACT = { fact_key: "preferred_time", fact_value: "synthetic value Amber" };
const factUrl = (customerId: string) => `/api/v1/customers/${customerId}/facts`;

/** Asks the write of a fact; with a fresh Idempotency-Key unless `key` says otherwise. */
function addFact(
  customerId: string,
  headers: Record<string, string>,
  payload: unknown = NEW_FACT,
  key: string | null = `test-${newId()}`,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: factUrl(customerId),
    headers: { ...headers, ...(key === null ? {} : { "idempotency-key": key }) },
    payload: payload as Record<string, unknown>,
  });
}

/** Every fact stored about the customer, whatever organization its row names. */
async function factsOf(customerId: string): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT organization_id, fact_key, fact_value, source_type::text AS source_type
       FROM customer_facts WHERE customer_id = $1 ORDER BY created_at, id`,
    [customerId],
  );
  return res.rows as Array<Record<string, unknown>>;
}

describe("the write of a fact without an organization in the path", () => {
  for (const role of ROLES) {
    const allowed = ROLES.indexOf(role) >= ROLES.indexOf("operator");
    it(`a ${role} ${allowed ? "adds a fact, answered with its declared fields" : "gets 403, and nothing is read or written"}`, async () => {
      const org = await seedOrganization();
      const customerId = await seedCustomer(org);
      const res = await addFact(customerId, as(org, role));
      if (allowed) {
        const fact = bodyOf<{ id: string }>(res, 201);
        expect(fact).toEqual({
          id: fact.id,
          organization_id: org,
          customer_id: customerId,
          fact_key: "preferred_time",
          fact_value: "synthetic value Amber",
          category: null,
          confidence: null,
          source_type: "manual",
          is_private: false,
        });
        // The fact, and nothing of the card.
        for (const value of ["Zircon", "3456", EMAIL]) expect(res.body).not.toContain(value);
        expect(await factsOf(customerId)).toEqual([
          { organization_id: org, ...NEW_FACT, source_type: "manual" },
        ]);
        return;
      }
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "operator" },
      });
      // Refused before anything of the request is looked at: an id that is no
      // UUID, an unknown one, a body out of its format, no Idempotency-Key.
      for (const blind of [
        await addFact("not-a-uuid", as(org, role)),
        await addFact(newId(), as(org, role)),
        await addFact(customerId, as(org, role), { nonsense: true }),
        await addFact(customerId, as(org, role), NEW_FACT, null),
      ]) {
        expect(blind.statusCode, blind.body).toBe(403);
        expect(errorOf(blind).details).toEqual({ required_role: "operator" });
      }
      expect(await factsOf(customerId)).toEqual([]);
    });
  }

  it("a login without the customers module gets 403, an owner included", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const owner = await pool.query<{ id: string }>(
      `SELECT id FROM memberships WHERE organization_id = $1 AND role = 'owner'`,
      [org],
    );
    await setMemberAdjustments(pool, owner.rows[0]!.id, { remove_modules: ["customers"] });
    for (const res of [
      await addFact(customerId, as(org, "owner")),
      await addFact("not-a-uuid", as(org, "owner"), { nonsense: true }, null),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).details).toEqual({ module: "customers" });
    }
    expect(await factsOf(customerId)).toEqual([]);
  });

  it("takes a Bevox login only: a partner key and a partner's person get 401, as no credentials do", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const partner = await partners.createPartner("Example Partner", CLI);
    const { key } = await partners.issueCredential(partner.id, "test key", CLI);
    await partners.linkOrganization(partner.id, org, CLI);
    const grant = await app.inject({
      method: "POST",
      url: "/api/v1/partner/embed-grants",
      headers: bearer(key),
      payload: {
        organization_id: org,
        person: { external_id: "person-owner", name: "Test Person", role: "owner" },
        modules: ["customers"],
        delivery: "direct",
      },
    });
    const { code } = bodyOf<{ code: string }>(grant, 201);
    const redeemed = bodyOf<{ access_token: string }>(
      await app.inject({
        method: "POST",
        url: "/api/v1/embed/grants/redeem",
        headers: bearer(EMBED_SERVICE_SECRET),
        payload: { code },
      }),
    );
    // Both are good on the card of the same customer, and neither adds a fact.
    for (const token of [key, redeemed.access_token]) {
      bodyOf(await get(customersUrl(org, `/${customerId}`), bearer(token)));
      const res = await addFact(customerId, bearer(token));
      expect(res.statusCode, res.body).toBe(401);
    }
    expect((await addFact(customerId, {})).statusCode).toBe(401);
    // A login whose token names no organization.
    const noClaim = await addFact(customerId, { "x-test-clerk-user": loginOf("owner") });
    expect(noClaim.statusCode, noClaim.body).toBe(403);
    expect(await factsOf(customerId)).toEqual([]);
  });

  it("another organization's customer, a deleted one and an unknown one are the same 404, and nothing is written", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const foreign = await seedCustomer(other);
    const deleted = await seedCustomer(org, { deleted: true });
    for (const id of [foreign, deleted, newId()]) {
      const res = await addFact(id, as(org, "owner"));
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res)).toEqual({
        code: "NOT_FOUND",
        message: `Customer "${id}" not found`,
        details: { resource: "Customer", id },
      });
    }
    expect(await factsOf(foreign)).toEqual([]);
    expect(await factsOf(deleted)).toEqual([]);
    const malformed = await addFact("not-a-uuid", as(org, "owner"));
    expect(malformed.statusCode, malformed.body).toBe(400);
    // Its own organization still writes it, and only there.
    bodyOf(await addFact(foreign, as(other, "operator")), 201);
    expect(await factsOf(foreign)).toEqual([
      { organization_id: other, ...NEW_FACT, source_type: "manual" },
    ]);
  });

  it("the organization of a fact is the login's: a body that names one, or anything else, is 400", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const customerId = await seedCustomer(org);
    for (const body of [
      { ...NEW_FACT, organization_id: other },
      { ...NEW_FACT, customer_id: await seedCustomer(other) },
      { fact_key: "preferred_time" },
      { ...NEW_FACT, source_type: "harness" },
    ]) {
      const res = await addFact(customerId, as(org, "operator"), body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    }
    expect(await factsOf(customerId)).toEqual([]);
  });

  it("asks an Idempotency-Key, and the same request twice adds one fact", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const operator = as(org, "operator");
    const without = await addFact(customerId, operator, NEW_FACT, null);
    expect(without.statusCode, without.body).toBe(400);
    expect(errorOf(without)).toMatchObject({
      code: "INVALID_INPUT",
      details: { header: "Idempotency-Key" },
    });
    expect(await factsOf(customerId)).toEqual([]);

    const key = `test-${newId()}`;
    const first = await addFact(customerId, operator, NEW_FACT, key);
    const second = await addFact(customerId, operator, NEW_FACT, key);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(bodyOf(second, 201)).toEqual(bodyOf(first, 201));
    expect(await factsOf(customerId)).toHaveLength(1);
  });

  it("a caller who lost the role never gets a stored answer back", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    const key = `test-${newId()}`;
    bodyOf(await addFact(customerId, as(org, "operator"), NEW_FACT, key), 201);
    await setMemberRole(
      pool,
      { organizationId: org, clerkUserId: loginOf("operator") },
      "professional_viewer",
    );
    const again = await addFact(customerId, as(org, "operator"), NEW_FACT, key);
    expect(again.statusCode, again.body).toBe(403);
    expect(again.headers["idempotent-replay"]).toBeUndefined();
    expect(errorOf(again).details).toEqual({ required_role: "operator" });
    expect(again.body).not.toContain("Amber");
    expect(await factsOf(customerId)).toHaveLength(1);
  });

  it("a disabled organization is closed, and a fact does not move the customer's revision", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    bodyOf(await addFact(customerId, as(org, "admin")), 201);
    expect((await card(org, customerId))["revision"]).toBe(1);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    const res = await addFact(customerId, as(org, "owner"));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
    expect(await factsOf(customerId)).toHaveLength(1);
  });
});

// ----- The phone of who came in by a channel -----

describe("a customer whose phone is only in its channel", () => {
  it("has it apart on the card, its end in the list, and is found by it", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org, { phone: null });
    await seedChannel(org, customerId);
    await seedCustomer(org, { name: OTHER_NAME });

    expect(await card(org, customerId)).toMatchObject({
      primary_phone: null,
      channel_phone: CHANNEL_PHONE,
    });
    const line = { id: customerId, full_name: NAME, phone_tail: "3210" };
    expect((await list(org)).data[1]).toEqual(line);
    for (const q of ["9876543210", "98 7654-3210", "+00 98", "3210"]) {
      const page = await search(org, q);
      expect(page, q).toEqual({
        data: [line],
        pagination: { page: 1, per_page: 100, total: 1, total_pages: 1 },
      });
      // Never the whole phone.
      expect(JSON.stringify(page)).not.toContain("7654");
    }
    expectNothingPersonalLogged();
  });

  it("the card's phone comes first in a list, and a search finds by either", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org);
    await seedChannel(org, customerId);
    expect(await card(org, customerId)).toMatchObject({
      primary_phone: PHONE,
      channel_phone: CHANNEL_PHONE,
    });
    const line = { id: customerId, full_name: NAME, phone_tail: "7890" };
    expect((await list(org)).data).toEqual([line]);
    // One line and a total of one, by the card's, by the channel's and by the name.
    for (const q of ["3456-7890", "7654-3210", "zircon"]) {
      const page = await search(org, q);
      expect(page.data, q).toEqual([line]);
      expect(page.pagination.total, q).toBe(1);
    }
    // Digits that are half of one phone and half of the other are neither.
    expect((await search(org, "78900098")).data).toEqual([]);
  });

  it("an empty phone on the card is no phone", async () => {
    const org = await seedOrganization();
    for (const phone of ["", "   "]) {
      const customerId = await seedCustomer(org, { phone });
      await seedChannel(org, customerId);
      const line = (await list(org)).data.find(({ id }) => id === customerId);
      expect(line?.phone_tail, JSON.stringify(phone)).toBe("3210");
    }
  });

  it("of several channels it is the primary one's, then the oldest one's, among those with a phone", async () => {
    const org = await seedOrganization();
    const expected: Record<string, string | null> = {};
    const seed = async (
      name: string,
      phone: string | null,
      channels: Parameters<typeof seedChannel>[2][],
    ) => {
      const id = await seedCustomer(org, { name, phone: null });
      for (const channel of channels) await seedChannel(org, id, channel);
      expected[id] = phone;
    };
    const oldest = "2026-01-01T00:00:00Z";
    await seed("Primary over older", "+00111", [
      { phone: "+00222", primary: false, createdAt: oldest },
      { phone: "+00111", primary: true },
    ]);
    await seed("Oldest without a primary", "+00333", [
      { phone: "+00444", primary: false },
      { phone: "+00333", primary: false, createdAt: oldest },
    ]);
    await seed("Oldest of two primaries", "+00555", [
      { phone: "+00666", primary: true },
      { phone: "+00555", primary: true, createdAt: oldest },
    ]);
    // An Instagram channel is primary and has no phone.
    await seed("Primary without a phone", "+00777", [
      { phone: null, primary: true, provider: "ig", createdAt: oldest },
      { phone: " ", primary: true, provider: "ig" },
      { phone: "+00777", primary: false },
    ]);
    await seed("No phone at all", null, [{ phone: null, provider: "ig" }]);
    await seed("No channel", null, []);

    const page = await list(org);
    // One line a customer, however many channels it has.
    expect(page.pagination.total).toBe(6);
    expect(page.data).toHaveLength(6);
    for (const line of page.data) {
      const phone = expected[line.id]!;
      expect((await card(org, line.id)).channel_phone, line.full_name).toBe(phone);
      const tail = phone === null ? null : phone.replace(/\D/g, "").slice(-4);
      expect(line.phone_tail, line.full_name).toBe(tail);
      if (phone !== null) {
        expect((await search(org, phone)).data.map(({ id }) => id)).toEqual([line.id]);
      }
    }
    // A search looks at the phone the card shows, not at one it does not.
    for (const q of ["00222", "00444", "00666"]) {
      expect((await search(org, q)).data, q).toEqual([]);
    }
  });

  it("never comes from a channel whose row is another organization's", async () => {
    const org = await seedOrganization();
    const other = await seedOrganization();
    const ours = await seedCustomer(org, { phone: null });
    const theirs = await seedCustomer(other, { name: OTHER_NAME, phone: null });
    // Their row that names our customer, and our row that names theirs.
    await seedChannel(other, ours, { phone: "+00111222333" });
    await seedChannel(org, theirs, { phone: "+00444555666" });
    // The same number with each of them, each in its own organization.
    const theirOwn = await seedCustomer(other, { phone: null });
    await seedChannel(other, theirOwn);

    for (const [organizationId, customerId] of [
      [org, ours],
      [other, theirs],
    ] as const) {
      expect((await card(organizationId, customerId)).channel_phone).toBeNull();
      const line = (await list(organizationId)).data.find(({ id }) => id === customerId);
      expect(line?.phone_tail).toBeNull();
      for (const q of ["111222333", "444555666"]) {
        const page = await search(organizationId, q);
        expect(page.data, q).toEqual([]);
        expect(page.pagination.total, q).toBe(0);
      }
    }
    expect((await search(org, CHANNEL_PHONE)).data).toEqual([]);
    expect((await search(other, CHANNEL_PHONE)).data.map(({ id }) => id)).toEqual([theirOwn]);
  });

  it("no write takes it: a body with it is 400, and a change of the card leaves it and shows it", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org, { phone: null });
    await seedChannel(org, customerId);
    const send = (method: "POST" | "PATCH", path: string, payload: Record<string, unknown>) =>
      app.inject({
        method,
        url: customersUrl(org, path),
        headers: { ...as(org, "operator"), "idempotency-key": `test-${newId()}` },
        payload,
      });
    const refused = [
      await send("POST", "", { full_name: OTHER_NAME, channel_phone: PHONE }),
      await send("PATCH", `/${customerId}`, { base_revision: 1, channel_phone: PHONE }),
      await send("PATCH", `/${customerId}`, { base_revision: 1, channel_phone: null }),
    ];
    for (const res of refused) {
      expect(res.statusCode, res.body).toBe(400);
      expect(res.body).not.toContain("3456");
    }
    expect((await list(org)).pagination.total).toBe(1);

    const changed = bodyOf<Card>(
      await send("PATCH", `/${customerId}`, { base_revision: 1, primary_phone: PHONE }),
    );
    expect(changed).toMatchObject({
      primary_phone: PHONE,
      channel_phone: CHANNEL_PHONE,
      revision: 2,
    });
    // A change that changes nothing answers it too.
    const same = bodyOf<Card>(
      await send("PATCH", `/${customerId}`, { base_revision: 2, primary_phone: PHONE }),
    );
    expect(same).toEqual(changed);
    const created = bodyOf<Card>(await send("POST", "", { full_name: OTHER_NAME }), 201);
    expect(created.channel_phone).toBeNull();
    const channel = await pool.query(
      `SELECT phone_number FROM customer_channels WHERE organization_id = $1`,
      [org],
    );
    expect(channel.rows).toEqual([{ phone_number: CHANNEL_PHONE }]);
    expectNothingPersonalLogged();
  });
});

// ----- A failure says nothing -----

describe("when the database fails", () => {
  it("the answer is a plain 500, and nothing personal is logged", async () => {
    const org = await seedOrganization();
    const customerId = await seedCustomer(org, { phone: null });
    await seedChannel(org, customerId);
    await seedAppointment(await seedAgenda(org), customerId, "2027-01-05T12:00:00Z");
    const admin = as(org, "admin");
    const broken = async (table: string, work: () => Promise<LightMyRequestResponse[]>) => {
      await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_moved`);
      try {
        return await work();
      } finally {
        await pool.query(`ALTER TABLE ${table}_moved RENAME TO ${table}`);
      }
    };
    const failed = [
      ...(await broken("appointments", async () => [
        await get(appointmentsUrl(org, customerId, "?note=Zircon"), admin),
      ])),
      ...(await broken("customer_channels", async () => [
        await get(customersUrl(org), admin),
        await get(readUrl(customerId, "export"), admin),
        await app.inject({
          method: "POST",
          url: customersUrl(org, "/search"),
          headers: admin,
          payload: { q: CHANNEL_PHONE },
        }),
      ])),
      ...(await broken("customer_facts", async () => [
        await get(`${readUrl(customerId, "profile")}?note=Zircon`, admin),
      ])),
    ];
    expect(failed).toHaveLength(5);
    for (const res of failed) {
      expect(res.statusCode, res.body).toBe(500);
      expect(errorOf(res)).toEqual({ code: "INTERNAL", message: "Internal server error" });
    }
    expectNothingPersonalLogged();
  });
});
