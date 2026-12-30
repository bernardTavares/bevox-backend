/**
 * Integration test — the free slots and a booking on the two days a year a
 * clock changes, against Postgres and Redis
 * (src/modules/calendar/availability.ts, src/modules/calendar/booking.ts).
 *
 * In America/New_York, on 2027-03-14 the clock goes from 02:00 straight to
 * 03:00: the hour from 02:00 to 03:00 does not exist. On 2027-11-07 it goes
 * from 02:00 back to 01:00: the hour from 01:00 to 02:00 happens twice.
 *
 *  - a slot that starts in the hour that does not exist is not offered, and
 *    asked for by hand it is the refusal of a slot (never an error);
 *  - a slot that would run over the hour that does not exist, and so last
 *    less than the service, is not offered either;
 *  - a slot that ends when that hour starts is offered as on any day;
 *  - of the hour that happens twice, a booking is the second one (the clock's
 *    standard time), and the slot before it runs until then;
 *  - a zone that changes no clock offers the same hours on those days.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-clock-changes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Availability from "@/modules/calendar/availability.js";
import type * as Booking from "@/modules/calendar/booking.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const NEW_YORK = "America/New_York";
/** The clock skips 02:00 to 03:00. */
const SPRING = "2027-03-14";
/** The clock repeats 01:00 to 02:00. */
const AUTUMN = "2027-11-07";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let availability: typeof Availability;
let booking: typeof Booking;
let newId: () => string;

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
  process.env.LOG_LEVEL = "warn";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { initDb } = await import("@/db/client.js");
  await initDb();
  availability = await import("@/modules/calendar/availability.js");
  booking = await import("@/modules/calendar/booking.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

afterAll(async () => {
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

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

/**
 * An organization in the time zone, with one service of the duration and one
 * professional that works every day from `opens` to 08:00.
 */
async function newWorld(
  timezone: string,
  durationMinutes: number,
  opens = "00:00",
): Promise<World> {
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'USD','en-US')`,
    [orgId, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Test Service',$3,1,'USD',true)`,
    [serviceId, orgId, durationMinutes],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
    [calendarId, orgId, timezone],
  );
  const professionalId = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,'Test Professional','provider',true,true)`,
    [professionalId, orgId],
  );
  for (let dow = 0; dow <= 6; dow++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,$5,'08:00')`,
      [newId(), orgId, professionalId, dow, opens],
    );
  }
  return { orgId, calendarId, serviceId, professionalId };
}

const startsOf = async (w: World, date: string) =>
  (
    await availability.getAvailableSlots({
      organizationId: w.orgId,
      calendarId: w.calendarId,
      serviceId: w.serviceId,
      date,
    })
  ).slots.map((slot) => slot.start_time);

const book = (w: World, date: string, startTime: string) =>
  booking.createAppointment({
    organizationId: w.orgId,
    calendarId: w.calendarId,
    serviceId: w.serviceId,
    professionalId: w.professionalId,
    customerName: "Test Customer",
    date,
    startTime,
    source: "manual",
  });

const appointments = async (orgId: string) =>
  (
    await pool.query<{ start_at: string; end_at: string }>(
      `SELECT to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS start_at,
              to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS end_at
         FROM appointments WHERE organization_id = $1 ORDER BY start_at`,
      [orgId],
    )
  ).rows;

describe("the hour a clock change skips", () => {
  it("is not offered: no slot starts in it", async () => {
    const w = await newWorld(NEW_YORK, 30);
    const starts = await startsOf(w, SPRING);
    expect(starts).not.toContain("02:00");
    expect(starts).not.toContain("02:30");
    // The slots around it are the day's own: the one that ends when the hour
    // starts, and the first one after it.
    expect(starts.slice(0, 6)).toEqual(["00:00", "00:30", "01:00", "01:30", "03:00", "03:30"]);
    // An ordinary day of the same week offers all of them.
    expect((await startsOf(w, "2027-03-15")).slice(0, 6)).toEqual([
      "00:00",
      "00:30",
      "01:00",
      "01:30",
      "02:00",
      "02:30",
    ]);
  });

  it("asked for by hand is the refusal of a slot, and nothing is written", async () => {
    const w = await newWorld(NEW_YORK, 30);
    for (const startTime of ["02:00", "02:30"]) {
      expect((await book(w, SPRING, startTime)).status, startTime).toBe("slot_conflict");
    }
    expect(await appointments(w.orgId)).toEqual([]);
  });

  it("a slot before it and the first after it are booked at their own instants", async () => {
    const w = await newWorld(NEW_YORK, 30);
    expect((await book(w, SPRING, "01:30")).status).toBe("booked");
    expect((await book(w, SPRING, "03:00")).status).toBe("booked");
    // 01:30 in winter time is 06:30 UTC; 03:00 in summer time is 07:00 UTC, the instant after.
    expect(await appointments(w.orgId)).toEqual([
      { start_at: "2027-03-14T06:30Z", end_at: "2027-03-14T07:00Z" },
      { start_at: "2027-03-14T07:00Z", end_at: "2027-03-14T07:30Z" },
    ]);
  });

  it("a slot that would run over it, and last less than the service, is not offered", async () => {
    // Ninety minutes from 00:00: 00:00, 01:30, 03:00... The one at 01:30 would end at
    // 03:00 on the clock, thirty minutes later.
    const w = await newWorld(NEW_YORK, 90);
    const starts = await startsOf(w, SPRING);
    expect(starts.slice(0, 3)).toEqual(["00:00", "03:00", "04:30"]);
    expect((await book(w, SPRING, "01:30")).status).toBe("slot_conflict");
    expect(await appointments(w.orgId)).toEqual([]);
    expect((await startsOf(w, "2027-03-15")).slice(0, 3)).toEqual(["00:00", "01:30", "03:00"]);
  });

  it("with slots of an hour, the one of that hour is the only one missing", async () => {
    const w = await newWorld(NEW_YORK, 60);
    expect(await startsOf(w, SPRING)).toEqual([
      "00:00",
      "01:00",
      "03:00",
      "04:00",
      "05:00",
      "06:00",
      "07:00",
    ]);
  });
});

describe("the hour a clock change repeats", () => {
  it("is booked the second time it happens, in the clock's standard time", async () => {
    const w = await newWorld(NEW_YORK, 30);
    const starts = await startsOf(w, AUTUMN);
    expect(starts.slice(0, 5)).toEqual(["00:00", "00:30", "01:00", "01:30", "02:00"]);
    expect((await book(w, AUTUMN, "01:30")).status).toBe("booked");
    // 01:30 in summer time would be 05:30 UTC; the booking is 01:30 in winter time.
    expect(await appointments(w.orgId)).toEqual([
      { start_at: "2027-11-07T06:30Z", end_at: "2027-11-07T07:00Z" },
    ]);
  });

  it("the slot before it runs until the second time, so nobody is booked inside the first", async () => {
    const w = await newWorld(NEW_YORK, 30);
    expect((await book(w, AUTUMN, "00:30")).status).toBe("booked");
    expect((await book(w, AUTUMN, "01:00")).status).toBe("booked");
    // 00:30 in summer time is 04:30 UTC, and its end, 01:00, is the second one: 06:00 UTC.
    expect(await appointments(w.orgId)).toEqual([
      { start_at: "2027-11-07T04:30Z", end_at: "2027-11-07T06:00Z" },
      { start_at: "2027-11-07T06:00Z", end_at: "2027-11-07T06:30Z" },
    ]);
  });
});

describe("a zone that changes no clock", () => {
  it("offers the same hours on those two days as on any other", async () => {
    const w = await newWorld("America/Sao_Paulo", 30);
    const ordinary = await startsOf(w, "2027-03-15");
    expect(ordinary).toHaveLength(16);
    expect(await startsOf(w, SPRING)).toEqual(ordinary);
    expect(await startsOf(w, AUTUMN)).toEqual(ordinary);
  });
});
