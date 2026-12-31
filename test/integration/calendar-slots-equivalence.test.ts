/**
 * Integration test — the calculation of free slots reads a period in a
 * handful of statements and counts in memory
 * (src/modules/calendar/availability.ts), and answers, slot for slot, what the
 * calculation it replaced answered. The older one, a statement for each slot,
 * is kept word for word beside this file (helpers/slots-reference.ts) and
 * both are asked the same days of the same generated businesses:
 *
 *  - businesses in seven time zones, two of which change their clock by half
 *    an hour or at a quarter to the hour, with the days their clocks change
 *    and the days around them;
 *  - services of several durations, with one place at a time or several;
 *    professionals linked to the service or to none, turned off, or not
 *    receiving appointments; working weeks with and without a break, from
 *    midnight and until midnight; days off, blocks on and off the grid, extra
 *    hours, and blocks that say nothing; holidays of the calendar;
 *  - appointments of every status, of any length, at any minute, some of
 *    them days long;
 *  - the free slots of a day, of a period at once, one slot as every
 *    professional offers it, and the judgement of one slot of one
 *    professional: each equal to the older calculation's.
 *
 * And what the change is for: the statements of a laying do not grow with
 * the days nor with the professionals, and a week of ten professionals in
 * quarter-hour slots is answered many times faster.
 *
 * The generator is seeded: the same businesses every run. Every value is
 * synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-slots-equivalence.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { getDb as GetDb } from "@/db/client.js";
import type * as Availability from "@/modules/calendar/availability.js";

import type * as Reference from "./helpers/slots-reference.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

type Db = ReturnType<typeof GetDb>;

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let db: Db;
let availability: typeof Availability;
let reference: typeof Reference;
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
  const { initDb, getDb } = await import("@/db/client.js");
  await initDb();
  db = getDb();
  availability = await import("@/modules/calendar/availability.js");
  reference = await import("./helpers/slots-reference.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));

  // Two holidays of the calendar, for every business: one day, and one that comes back every year.
  await pool.query(
    `INSERT INTO system_holidays (id, country_code, date, name, is_recurring)
     VALUES ($1,'BR','2027-05-20','Test Holiday',false), ($2,'BR','2019-06-10','Test Yearly Holiday',true)`,
    [newId(), newId()],
  );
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

// ----- A seeded generator: the same businesses every run -----

/** A small deterministic generator (mulberry32). */
function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}
type Random = ReturnType<typeof seeded>;

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** The zones, each with the days of 2027 its clock changes, if it has any. */
const ZONES: Array<[zone: string, changes: string[]]> = [
  ["America/Sao_Paulo", []],
  ["Asia/Kolkata", []],
  ["America/New_York", ["2027-03-14", "2027-11-07"]],
  ["Europe/Lisbon", ["2027-03-28", "2027-10-31"]],
  // The clock moves by half an hour.
  ["Australia/Lord_Howe", ["2027-04-04", "2027-10-03"]],
  // The clock changes at a quarter to the hour.
  ["Pacific/Chatham", ["2027-04-04", "2027-09-26"]],
  ["America/St_Johns", ["2027-03-14", "2027-11-07"]],
];

const dayAfter = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

interface World {
  orgId: string;
  timezone: string;
  serviceId: string;
  professionalIds: string[];
  dates: string[];
}

/** A business as the generator makes it, written to the tables the calculation reads. */
async function generateWorld(random: Random, index: number): Promise<World> {
  const [timezone, changes] = ZONES[index % ZONES.length]!;
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR')`,
    [orgId, timezone],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
    [calendarId, orgId, timezone],
  );
  const serviceId = newId();
  const otherServiceId = newId();
  const duration = random.pick([15, 20, 30, 45, 50, 60, 90]);
  for (const [id, minutes, places] of [
    [serviceId, duration, random.pick([1, 1, 2, 3])],
    [otherServiceId, 40, 1],
  ] as const) {
    await pool.query(
      `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
       VALUES ($1,$2,'Test Service',$3,$4,'BRL',true)`,
      [id, orgId, minutes, places],
    );
  }

  // The days asked: those the clock changes on and the ones around them, the
  // two holidays, and some ordinary ones.
  const dates = new Set<string>(["2027-05-20", "2027-06-10"]);
  for (const change of changes) {
    for (const offset of [-1, 0, 1]) dates.add(dayAfter(change, offset));
  }
  while (dates.size < (changes.length > 0 ? 12 : 9)) {
    dates.add(dayAfter("2027-01-04", random.int(0, 330)));
  }

  // Sometimes nobody is linked to the service, and it is everybody's.
  const nobodyLinked = random.chance(0.25);
  const professionalIds: string[] = [];
  const count = random.int(1, 6);
  for (let n = 0; n < count; n++) {
    const id = newId();
    professionalIds.push(id);
    await pool.query(
      `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
       VALUES ($1,$2,$3,'provider',$4,$5)`,
      [id, orgId, `Test Professional ${n + 1}`, random.chance(0.9), random.chance(0.9)],
    );
    if (!nobodyLinked && random.chance(0.75)) {
      await pool.query(
        `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
         VALUES ($1,$2,$3,$4)`,
        [newId(), orgId, id, serviceId],
      );
    }
    for (let dow = 0; dow <= 6; dow++) {
      if (!random.chance(0.8)) continue;
      const start = random.pick([0, 30, 360, 435, 480, 540]);
      const end = random.pick([720, 1050, 1080, 1320, 1440]);
      const withBreak = random.chance(0.5);
      const breakStart = withBreak ? random.pick([660, 720, 735]) : null;
      // Sometimes a break with no end, which takes nothing out.
      const breakEnd =
        withBreak && random.chance(0.85) ? breakStart! + random.pick([30, 60, 75]) : null;
      await pool.query(
        `INSERT INTO professional_schedules
           (id, organization_id, professional_id, day_of_week, start_time, end_time, break_start, break_end)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          newId(),
          orgId,
          id,
          dow,
          clock(start),
          clock(end),
          breakStart === null ? null : clock(breakStart),
          breakEnd === null ? null : clock(breakEnd),
        ],
      );
    }

    for (const date of dates) {
      // Overrides, sometimes several a day, in an order that matters.
      const overrides = random.chance(0.45) ? random.int(1, 3) : 0;
      for (let k = 0; k < overrides; k++) {
        const type = random.pick(["holiday", "block", "block", "block", "extra", "extra"]);
        const from = random.pick([0, 420, 485, 540, 610, 720, 900, 1020, 1200]);
        const until = Math.min(1440, from + random.pick([10, 30, 45, 60, 120, 240]));
        // Sometimes a period that names no end: stored, and it changes nothing.
        const open = type !== "holiday" && random.chance(0.15);
        await pool.query(
          `INSERT INTO professional_schedule_overrides
             (id, organization_id, professional_id, date, type, start_time, end_time, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' seconds')::interval)`,
          [
            newId(),
            orgId,
            id,
            date,
            type,
            type === "holiday" ? null : clock(from),
            type === "holiday" || open ? null : clock(until),
            // Written one after the other, each a second later than the one before.
            String(written++),
          ],
        );
      }

      // Appointments at any minute, of any length and status, of either service.
      const appointments = random.int(0, 6);
      for (let k = 0; k < appointments; k++) {
        const at = random.int(0, 23) * 60 + random.pick([0, 0, 5, 10, 15, 20, 30, 45]);
        const minutes = random.pick([15, 30, 45, 60, 60, 90, 120, 600, 1500, 4000]);
        await pool.query(
          `INSERT INTO appointments
             (id, organization_id, calendar_id, service_id, professional_id, customer_name,
              start_at, end_at, status, source)
           VALUES ($1,$2,$3,$4,$5,'Test Customer',
                   (($6 || ' ' || $7)::timestamp AT TIME ZONE $8),
                   (($6 || ' ' || $7)::timestamp AT TIME ZONE $8) + ($9 || ' minutes')::interval,
                   $10,'manual')`,
          [
            newId(),
            orgId,
            calendarId,
            random.chance(0.8) ? serviceId : otherServiceId,
            id,
            date,
            clock(at),
            timezone,
            String(minutes),
            random.pick([
              "scheduled",
              "scheduled",
              "confirmed",
              "cancelled",
              "completed",
              "no_show",
            ]),
          ],
        );
      }
    }
  }
  return { orgId, timezone, serviceId, professionalIds, dates: [...dates].sort() };
}

/** How many overrides the generator wrote: each is stamped a second after the one before. */
let written = 0;

const inputOf = (w: World, date: string) => ({
  organizationId: w.orgId,
  serviceId: w.serviceId,
  date,
  timezone: w.timezone,
});

/** The handle, counting the statements sent through it. */
function counting(): { handle: Db; count: () => number } {
  let statements = 0;
  const handle = {
    execute: (query: Parameters<Db["execute"]>[0]) => {
      statements += 1;
      return db.execute(query);
    },
  } as unknown as Db;
  return { handle, count: () => statements };
}

const WORLDS = 35;
const worlds: World[] = [];

describe("the calculation that reads a period at once, against the one that asked slot by slot", () => {
  beforeAll(async () => {
    const random = seeded(20270104);
    for (let index = 0; index < WORLDS; index++) worlds.push(await generateWorld(random, index));
  }, 300_000);

  it("generated enough to mean something: zones, clock changes, and slots free, taken and missing", async () => {
    expect(worlds).toHaveLength(WORLDS);
    expect(new Set(worlds.map((w) => w.timezone)).size).toBe(ZONES.length);
    const days = worlds.reduce((sum, w) => sum + w.dates.length, 0);
    expect(days).toBeGreaterThan(350);
    const counts = await pool.query<{ appointments: number; overrides: number }>(
      `SELECT (SELECT count(*)::int FROM appointments) AS appointments,
              (SELECT count(*)::int FROM professional_schedule_overrides) AS overrides`,
    );
    expect(counts.rows[0]!.appointments).toBeGreaterThan(2000);
    expect(counts.rows[0]!.overrides).toBeGreaterThan(400);
  });

  it("the free slots of every day are the same, to the letter", async () => {
    let compared = 0;
    let withSlots = 0;
    let slots = 0;
    for (const w of worlds) {
      for (const date of w.dates) {
        const expected = await reference.referenceDaySlots(db, inputOf(w, date));
        const got = await availability.getServiceDaySlots(inputOf(w, date));
        expect(got, `${w.timezone} ${date}`).toEqual(expected);
        compared += 1;
        if (expected.slots.length > 0) withSlots += 1;
        slots += expected.slots.length;
      }
    }
    // Not a comparison of empty days.
    expect(compared).toBeGreaterThan(350);
    expect(withSlots).toBeGreaterThan(150);
    expect(slots).toBeGreaterThan(3000);
  }, 600_000);

  it("a period read at once is each of its days, in the order they were asked", async () => {
    for (const w of worlds) {
      const asked = [...w.dates].reverse();
      const period = await availability.getServicePeriodSlots({
        organizationId: w.orgId,
        serviceId: w.serviceId,
        dates: asked,
        timezone: w.timezone,
      });
      expect(period.days.map((day) => day.date)).toEqual(asked);
      for (const day of period.days) {
        const expected = await reference.referenceDaySlots(db, inputOf(w, day.date));
        expect(day.slots, `${w.timezone} ${day.date}`).toEqual(expected.slots);
        expect(period.service).toEqual(expected.service);
      }
    }
  }, 600_000);

  it("one slot as every professional offers it, and the judgement of one, taken ones included", async () => {
    const random = seeded(77);
    const verdicts = { free: 0, taken: 0, not_offered: 0 };
    for (const w of worlds) {
      for (const date of w.dates.filter((_date, i) => i % 3 === 0)) {
        const laid = await reference.referenceLaidDay(db, inputOf(w, date));
        const starts = [...new Set(laid.members.flatMap((m) => m.slots.map((s) => s.start_time)))];
        // Two starts somebody lays, one nobody does.
        const sample = [
          ...(starts.length > 0 ? [random.pick(starts), random.pick(starts)] : []),
          "10:07",
        ];
        for (const startTime of sample) {
          const expectedOffers = laid.members.flatMap((member) =>
            member.slots
              .filter((slot) => slot.start_time === startTime)
              .map((slot) => ({
                professional_id: member.professional_id,
                end_time: slot.end_time,
                remaining: slot.remaining,
              })),
          );
          expect(
            await availability.readSlotOffers(db, { ...inputOf(w, date), startTime }),
            `${w.timezone} ${date} ${startTime}`,
          ).toEqual(expectedOffers);

          // Every professional of the business, those the service is not of included.
          const professionalId = random.pick(w.professionalIds);
          const offer = expectedOffers.find((o) => o.professional_id === professionalId);
          const expected = !offer ? "not_offered" : offer.remaining > 0 ? "free" : "taken";
          const endTime = offer?.end_time ?? "10:22";
          const verdict = await availability.judgeSlot(db, {
            ...inputOf(w, date),
            professionalId,
            startTime,
            endTime,
          });
          expect(verdict, `${w.timezone} ${date} ${startTime} ${professionalId}`).toBe(expected);
          verdicts[verdict] += 1;
          if (offer) {
            // The same start with another end is a slot nobody lays.
            expect(
              await availability.judgeSlot(db, {
                ...inputOf(w, date),
                professionalId,
                startTime,
                endTime: "23:59",
              }),
            ).toBe("not_offered");
          }
        }
      }
    }
    // The three answers were all met.
    expect(verdicts.free).toBeGreaterThan(20);
    expect(verdicts.taken).toBeGreaterThan(20);
    expect(verdicts.not_offered).toBeGreaterThan(20);
  }, 600_000);

  it("a service that is not the organization's is the same 404, whatever the days", async () => {
    const [w, other] = [worlds[0]!, worlds[1]!];
    for (const dates of [[], w.dates]) {
      await expect(
        availability.getServicePeriodSlots({
          organizationId: w.orgId,
          serviceId: other.serviceId,
          dates,
          timezone: w.timezone,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });
});

describe("what reading once is for", () => {
  /** Ten professionals, quarter-hour slots from 08:00 to 18:00, a week with sixty appointments. */
  async function busyWeek(): Promise<World> {
    const orgId = newId();
    const timezone = "America/Sao_Paulo";
    await pool.query(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR')`,
      [orgId, timezone],
    );
    const calendarId = newId();
    await pool.query(
      `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
      [calendarId, orgId, timezone],
    );
    const serviceId = newId();
    await pool.query(
      `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
       VALUES ($1,$2,'Test Service',15,1,'BRL',true)`,
      [serviceId, orgId],
    );
    const dates = Array.from({ length: 7 }, (_unused, i) => dayAfter("2027-01-11", i));
    const professionalIds: string[] = [];
    const random = seeded(11);
    for (let n = 0; n < 10; n++) {
      const id = newId();
      professionalIds.push(id);
      await pool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
         VALUES ($1,$2,$3,'provider',true,true)`,
        [id, orgId, `Test Professional ${n + 1}`],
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
           VALUES ($1,$2,$3,$4,'08:00','18:00')`,
          [newId(), orgId, id, dow],
        );
      }
      for (let k = 0; k < 6; k++) {
        await pool.query(
          `INSERT INTO appointments
             (id, organization_id, calendar_id, service_id, professional_id, customer_name,
              start_at, end_at, status, source)
           VALUES ($1,$2,$3,$4,$5,'Test Customer',
                   (($6 || ' ' || $7)::timestamp AT TIME ZONE $8),
                   (($6 || ' ' || $7)::timestamp AT TIME ZONE $8) + interval '15 minutes',
                   'scheduled','manual')`,
          [
            newId(),
            orgId,
            calendarId,
            serviceId,
            id,
            random.pick(dates),
            clock(480 + 15 * random.int(0, 39)),
            timezone,
          ],
        );
      }
    }
    return { orgId, timezone, serviceId, professionalIds, dates };
  }

  it("the statements of a laying do not grow with the days nor with the professionals", async () => {
    const week = await busyWeek();
    const period = {
      organizationId: week.orgId,
      serviceId: week.serviceId,
      timezone: week.timezone,
    };

    const whole = counting();
    await availability.getServicePeriodSlots({ ...period, dates: week.dates }, whole.handle);
    const one = counting();
    await availability.getServiceDaySlots({ ...period, date: week.dates[0]! }, one.handle);
    // The service, who attends it, the holidays, the hours, the overrides, the
    // instants of the boundaries, and the appointments.
    expect(whole.count()).toBe(7);
    expect(one.count()).toBe(7);

    const narrowed = counting();
    await availability.judgeSlot(narrowed.handle, {
      ...period,
      date: week.dates[0]!,
      professionalId: week.professionalIds[0]!,
      startTime: "09:00",
      endTime: "09:15",
    });
    expect(narrowed.count()).toBe(7);
  });

  it("a week of ten professionals in quarter-hour slots: the same answer, many times faster", async () => {
    const week = await busyWeek();
    const period = {
      organizationId: week.orgId,
      serviceId: week.serviceId,
      timezone: week.timezone,
    };

    const startedOld = performance.now();
    const expected = [];
    for (const date of week.dates) {
      expected.push(await reference.referenceDaySlots(db, { ...period, date }));
    }
    const oldMs = performance.now() - startedOld;

    const runs: number[] = [];
    let got: Awaited<ReturnType<typeof availability.getServicePeriodSlots>> | undefined;
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      got = await availability.getServicePeriodSlots({ ...period, dates: week.dates });
      runs.push(performance.now() - started);
    }
    const newMs = [...runs].sort((a, b) => a - b)[2]!;

    expect(got!.days.map((day) => day.slots)).toEqual(expected.map((day) => day.slots));
    // Forty slots a day for ten people: nearly every one free.
    expect(got!.days.reduce((sum, day) => sum + day.slots.length, 0)).toBe(7 * 40);

    // What was measured, for whoever reads the run.
    console.info(
      `free slots, 7 days x 10 professionals x 15 minutes: slot by slot ${oldMs.toFixed(0)} ms, ` +
        `read once ${newMs.toFixed(1)} ms (median of 5: ${runs.map((ms) => ms.toFixed(1)).join(", ")})`,
    );
    expect(newMs).toBeLessThan(150);
    expect(newMs * 5).toBeLessThan(oldMs);
  }, 120_000);
});
