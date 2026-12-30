/**
 * Integration test — a booking at the same instant as a change of what the
 * professional offers, against Postgres and Redis
 * (src/modules/calendar/booking.ts, src/modules/calendar/availability.ts):
 *
 *  - a day off, a blocked period, a change of the working hours, of the
 *    services attended, and a professional turned off, each committed after
 *    the booking read the free slots and before it wrote: the booking judges
 *    its slot again under its locks and books nothing;
 *  - the locks of a booking and their order, shown by holding each from
 *    outside: the professional's row (shared), then the professional's day;
 *    and of a reschedule: the appointment, the row, the day;
 *  - the professional's writers wait for a booking under way, so the count a
 *    day off answers tells the truth, in both orders and in a real race;
 *  - many bookings, days off and changes of hours of one professional at
 *    once: every one ends, none is a deadlock, and nobody is booked on a day
 *    off that did not count them;
 *  - a booking for anyone available: when the professional chosen was taken
 *    or stopped offering the slot meanwhile, the next free one is booked,
 *    one professional held at a time, and the slot is refused only when
 *    nobody is left.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-booking-races.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Availability from "@/modules/calendar/availability.js";
import type * as Booking from "@/modules/calendar/booking.js";
import type * as CalendarRepository from "@/modules/calendar/repository.js";
import type * as Hours from "@/modules/professionals/hours.js";
import type * as Links from "@/modules/professionals/links.js";
import type * as Professionals from "@/modules/professionals/service.js";
import type * as TimeOff from "@/modules/professionals/time-off.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

/** A member of the organization, as the audit trail names it. Not a row: the column has no key. */
const AUTHOR = { kind: "user", userId: "0190d1a0-0000-7000-8000-00000000a001" } as const;
/** Whoever administers the professionals. */
const ADMIN = { author: AUTHOR, atLeast: () => true };

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let availability: typeof Availability;
let booking: typeof Booking;
let calendarRepository: typeof CalendarRepository;
let hours: typeof Hours;
let links: typeof Links;
let professionals: typeof Professionals;
let timeOff: typeof TimeOff;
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

  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { initDb } = await import("@/db/client.js");
  await initDb();
  availability = await import("@/modules/calendar/availability.js");
  booking = await import("@/modules/calendar/booking.js");
  calendarRepository = await import("@/modules/calendar/repository.js");
  hours = await import("@/modules/professionals/hours.js");
  links = await import("@/modules/professionals/links.js");
  professionals = await import("@/modules/professionals/service.js");
  timeOff = await import("@/modules/professionals/time-off.js");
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

// ----- Fixtures -----

/** A day `n` days from today (UTC), `YYYY-MM-DD`: in the future in every time zone from 2 on. */
function day(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The day of the week of a `YYYY-MM-DD`, 0 for Sunday, as the working hours are stored. */
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

async function seedService(orgId: string, maxConcurrent = 1): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Test Service',60,$3,'BRL',true)`,
    [id, orgId, maxConcurrent],
  );
  return id;
}

/** A professional that attends the service and works every day, 08:00 to 20:00. */
async function seedProfessional(orgId: string, serviceId: string, name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,$3,'provider',true,true)`,
    [id, orgId, name],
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

/** An organization with a calendar, a one-hour service and one professional. */
async function newWorld(): Promise<World> {
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [orgId],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = await seedService(orgId);
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main','America/Sao_Paulo')`,
    [calendarId, orgId],
  );
  const professionalId = await seedProfessional(orgId, serviceId, "Test Professional");
  return { orgId, calendarId, serviceId, professionalId };
}

const request = (
  w: World,
  date: string,
  startTime: string,
  professionalId: string | null = w.professionalId,
): Booking.CreateAppointmentInput => ({
  organizationId: w.orgId,
  calendarId: w.calendarId,
  serviceId: w.serviceId,
  professionalId,
  customerName: "Test Customer",
  date,
  startTime,
  source: "manual",
  author: AUTHOR,
});

/** Everything a booking may leave behind in an organization. */
async function written(orgId: string) {
  const one = async (table: string) =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`,
        [orgId],
      )
    ).rows[0]!.n;
  return {
    appointments: await one("appointments"),
    outbox: await one("google_sync_outbox"),
    events: await one("audit_events"),
  };
}

const NOTHING = { appointments: 0, outbox: 0, events: 0 };

/** Waits until some backend waits for a lock of the kind; fails when none ever does. */
async function untilSomebodyWaitsFor(kind: "advisory" | "row"): Promise<void> {
  const types = kind === "advisory" ? ["advisory"] : ["transactionid", "tuple"];
  for (let i = 0; i < 400; i++) {
    const r = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = ANY($1)`,
      [types],
    );
    if (r.rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no backend ever waited for a lock of the kind ${kind}`);
}

/**
 * Runs `work` inside a transaction on a connection of its own. Whatever
 * happens, the transaction is ended and the connection given back: a case
 * that fails must not leave a lock behind for the cases after it.
 */
async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    // A no-op when `work` already committed.
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** The key of the lock of a professional's day, as the booking takes it. */
const dayKey = (professionalId: string, date: string) => `${professionalId}|${date}`;

/**
 * A change of the professional as its writers make it: the row locked for
 * the write, the change, and nothing committed until the caller commits.
 */
type Change = (holder: pg.PoolClient, w: World, date: string) => Promise<void>;

const CHANGES: Array<[name: string, change: Change]> = [
  [
    "a day off",
    async (holder, w, date) => {
      await holder.query(
        `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
         VALUES ($1,$2,$3,$4,'holiday')`,
        [newId(), w.orgId, w.professionalId, date],
      );
    },
  ],
  [
    "a blocked period over the slot",
    async (holder, w, date) => {
      await holder.query(
        `INSERT INTO professional_schedule_overrides
           (id, organization_id, professional_id, date, type, start_time, end_time)
         VALUES ($1,$2,$3,$4,'block','09:30','10:30')`,
        [newId(), w.orgId, w.professionalId, date],
      );
    },
  ],
  [
    "working hours that no longer hold the slot",
    async (holder, w, date) => {
      await holder.query(
        `UPDATE professional_schedules SET start_time = '13:00'
          WHERE professional_id = $1 AND day_of_week = $2`,
        [w.professionalId, weekdayOf(date)],
      );
    },
  ],
  [
    "a day of the week no longer worked",
    async (holder, w, date) => {
      await holder.query(
        `DELETE FROM professional_schedules WHERE professional_id = $1 AND day_of_week = $2`,
        [w.professionalId, weekdayOf(date)],
      );
    },
  ],
  [
    "the service no longer attended, while another professional attends it",
    async (holder, w) => {
      await seedProfessional(w.orgId, w.serviceId, "Another Professional");
      await holder.query(
        `DELETE FROM professional_services WHERE professional_id = $1 AND service_id = $2`,
        [w.professionalId, w.serviceId],
      );
    },
  ],
  [
    "the professional turned off",
    async (holder, w) => {
      await holder.query(`UPDATE professionals SET is_active = false WHERE id = $1`, [
        w.professionalId,
      ]);
    },
  ],
  [
    "the professional no longer receiving appointments",
    async (holder, w) => {
      await holder.query(`UPDATE professionals SET is_bookable = false WHERE id = $1`, [
        w.professionalId,
      ]);
    },
  ],
];

// ----- What changed between the read of the free slots and the write -----

describe("a booking whose professional changed after the free slots were read", () => {
  for (const [name, change] of CHANGES) {
    it(`${name}, committed while the booking waits for the professional: nothing is booked`, async () => {
      const w = await newWorld();
      const date = day(3);
      const pending: { book?: Promise<Booking.BookResult> } = {};
      try {
        await inTransaction(async (holder) => {
          // The writer's own lock, then its change, not committed yet.
          await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [
            w.professionalId,
          ]);
          await change(holder, w, date);

          // The booking reads the free slots as they were, and then waits.
          pending.book = booking.createAppointment(request(w, date, "10:00"));
          pending.book.catch(() => undefined);
          await untilSomebodyWaitsFor("row");
          await holder.query("COMMIT");
        });
        // Nobody took the slot: the professional does not offer it any more.
        expect(await pending.book).toEqual({ status: "slot_conflict", reason: "slot_not_offered" });
      } finally {
        await pending.book?.catch(() => undefined);
      }
      expect(await written(w.orgId)).toEqual(NOTHING);
    });
  }

  it("a day off written while the booking waits for the day: nothing is booked", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          dayKey(w.professionalId, date),
        ]);
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");
        // By a path that takes no lock at all: the booking still sees it.
        await pool.query(
          `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
           VALUES ($1,$2,$3,$4,'holiday')`,
          [newId(), w.orgId, w.professionalId, date],
        );
        await holder.query("COMMIT");
      });
      expect(await pending.book).toEqual({ status: "slot_conflict", reason: "slot_not_offered" });
    } finally {
      await pending.book?.catch(() => undefined);
    }
    expect(await written(w.orgId)).toEqual(NOTHING);
  });

  it("a reschedule into a day that became a day off books nothing and leaves the old appointment", async () => {
    const w = await newWorld();
    const first = await booking.createAppointment(request(w, day(3), "10:00"));
    expect(first.status).toBe("booked");
    const before = await written(w.orgId);

    const pending: { move?: Promise<Booking.RescheduleResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [
          w.professionalId,
        ]);
        await CHANGES[0]![1](holder, w, day(4));
        pending.move = booking.rescheduleAppointment(
          w.orgId,
          first.appointment_id!,
          { date: day(4), start_time: "15:00" },
          undefined,
          { author: AUTHOR },
        );
        pending.move.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await holder.query("COMMIT");
      });
      expect(await pending.move).toEqual({ status: "slot_conflict", reason: "slot_not_offered" });
    } finally {
      await pending.move?.catch(() => undefined);
    }
    expect(await written(w.orgId)).toEqual(before);
    const old = await pool.query<{ status: string }>(
      `SELECT status FROM appointments WHERE id = $1`,
      [first.appointment_id],
    );
    expect(old.rows[0]!.status).toBe("scheduled");
  });

  it("a change that leaves the slot offered does not refuse the booking", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [
          w.professionalId,
        ]);
        // A block that ends when the slot starts takes nothing of it.
        await holder.query(
          `INSERT INTO professional_schedule_overrides
             (id, organization_id, professional_id, date, type, start_time, end_time)
           VALUES ($1,$2,$3,$4,'block','08:00','10:00')`,
          [newId(), w.orgId, w.professionalId, date],
        );
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
  });
});

// ----- The locks of a booking, and their order -----

describe("the locks of a booking: the professional's row, then the professional's day", () => {
  it("while it waits for the day, it already holds the professional's row against a writer", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          dayKey(w.professionalId, date),
        ]);
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");

        // A writer of the professional cannot take the row now...
        await inTransaction(async (probe) => {
          await expect(
            probe.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE NOWAIT`, [
              w.professionalId,
            ]),
          ).rejects.toMatchObject({ code: "55P03" });
        });
        // ...and another booking can: the lock is shared.
        await inTransaction(async (probe) => {
          await probe.query(`SELECT 1 FROM professionals WHERE id = $1 FOR SHARE NOWAIT`, [
            w.professionalId,
          ]);
        });
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
  });

  it("while it waits for the professional's row, it holds no day", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [
          w.professionalId,
        ]);
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("row");

        await inTransaction(async (probe) => {
          const free = await probe.query<{ free: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS free`,
            [dayKey(w.professionalId, date)],
          );
          expect(free.rows[0]!.free).toBe(true);
        });
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
  });

  it("a reschedule that waits for the professional's row holds its appointment and no day", async () => {
    const w = await newWorld();
    const first = await booking.createAppointment(request(w, day(3), "10:00"));
    const id = first.appointment_id!;
    const pending: { move?: Promise<Booking.RescheduleResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [
          w.professionalId,
        ]);
        pending.move = booking.rescheduleAppointment(w.orgId, id, {
          date: day(4),
          start_time: "15:00",
        });
        pending.move.catch(() => undefined);
        await untilSomebodyWaitsFor("row");

        await inTransaction(async (probe) => {
          await expect(
            probe.query(`SELECT 1 FROM appointments WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [id]),
          ).rejects.toMatchObject({ code: "55P03" });
        });
        await inTransaction(async (probe) => {
          const free = await probe.query<{ free: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS free`,
            [dayKey(w.professionalId, day(4))],
          );
          expect(free.rows[0]!.free).toBe(true);
        });
        await holder.query("COMMIT");
      });
      expect((await pending.move)?.status).toBe("booked");
    } finally {
      await pending.move?.catch(() => undefined);
    }
  });
});

// ----- The count of a day off -----

describe("the count a day off answers", () => {
  it("waits for a booking under way, and then counts it", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: {
      book?: Promise<Booking.BookResult>;
      off?: Promise<TimeOff.TimeOffCreatedView>;
    } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          dayKey(w.professionalId, date),
        ]);
        // The booking holds the professional's row and waits for the day...
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");
        // ...so the day off waits for the booking.
        pending.off = timeOff.addTimeOff(w.orgId, w.professionalId, { date, all_day: true }, ADMIN);
        pending.off.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
      expect((await pending.off)?.appointmentsInPeriod).toBe(1);
    } finally {
      await pending.book?.catch(() => undefined);
      await pending.off?.catch(() => undefined);
    }
  });

  it("in a real race, never says zero for a day somebody was just booked on", async () => {
    const w = await newWorld();
    const wrong: string[] = [];
    for (let round = 0; round < 20; round++) {
      const date = day(10 + round);
      const [booked, off] = await Promise.all([
        booking.createAppointment(request(w, date, "10:00")),
        timeOff.addTimeOff(w.orgId, w.professionalId, { date, all_day: true }, ADMIN),
      ]);
      // Either the booking came first and is counted, or the day off came first and refused it.
      const count = off.appointmentsInPeriod;
      if (booked.status === "booked" ? count !== 1 : count !== 0) {
        wrong.push(`${date}: ${booked.status}, counted ${count}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("the older route's day off waits for a booking under way too", async () => {
    const w = await newWorld();
    const date = day(3);
    const pending: { book?: Promise<Booking.BookResult>; off?: Promise<{ id: string }> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          dayKey(w.professionalId, date),
        ]);
        pending.book = booking.createAppointment(request(w, date, "10:00"));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");
        pending.off = calendarRepository.createScheduleOverride(w.orgId, w.professionalId, {
          date,
          type: "holiday",
        });
        pending.off.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
      expect((await pending.off)?.id).toBeTypeOf("string");
    } finally {
      await pending.book?.catch(() => undefined);
      await pending.off?.catch(() => undefined);
    }
  });
});

// ----- Everything at once -----

describe("bookings and the professional's writers, all at once", () => {
  it("every one ends, none is a deadlock, and nobody is booked where the professional does not work", async () => {
    const w = await newWorld();
    const card = await professionals.getProfessional(w.orgId, w.professionalId, ADMIN);
    const dates = Array.from({ length: 6 }, (_unused, i) => day(40 + i));

    const settled = await Promise.allSettled([
      ...dates.flatMap((date) => [
        booking.createAppointment(request(w, date, "10:00")),
        booking.createAppointment(request(w, date, "11:00")),
        timeOff.addTimeOff(w.orgId, w.professionalId, { date, all_day: true }, ADMIN),
        timeOff.addTimeOff(
          w.orgId,
          w.professionalId,
          { date, start_time: "09:00", end_time: "12:00" },
          ADMIN,
        ),
      ]),
      // The same week again: a write that changes nothing still takes the lock.
      hours.setProfessionalHours(
        w.orgId,
        w.professionalId,
        {
          base_revision: card.professional.revision,
          days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            day_of_week: weekday,
            start_time: "08:00",
            end_time: "20:00",
          })),
        },
        ADMIN,
      ),
      links.setProfessionalServices(
        w.orgId,
        w.professionalId,
        { base_revision: card.professional.revision, service_ids: [w.serviceId] },
        ADMIN,
      ),
    ]);
    const failed = settled.flatMap((result) =>
      result.status === "rejected"
        ? [String((result.reason as { code?: string }).code ?? result.reason)]
        : [],
    );
    // A revision that moved under a writer is that writer's own 409, never a deadlock.
    expect(failed.filter((code) => code !== "PROFESSIONAL_VERSION_CONFLICT")).toEqual([]);

    // Every day got its day off; whoever was booked there was booked before it, and counted.
    for (const date of dates) {
      const offs = settled.filter(
        (result): result is PromiseFulfilledResult<TimeOff.TimeOffCreatedView> =>
          result.status === "fulfilled" &&
          typeof result.value === "object" &&
          result.value !== null &&
          "timeOff" in result.value &&
          (result.value as TimeOff.TimeOffCreatedView).timeOff.date === date,
      );
      const booked = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM appointments
          WHERE organization_id = $1 AND status = 'scheduled'
            AND (start_at AT TIME ZONE 'America/Sao_Paulo')::date = $2::date`,
        [w.orgId, date],
      );
      // The last of the two time offs to be written saw every booking of the day.
      const most = Math.max(...offs.map((result) => result.value.appointmentsInPeriod));
      expect(most, date).toBe(booked.rows[0]!.n);
    }
  });
});

// ----- Anyone available -----

describe("a booking for anyone available", () => {
  /** A world whose service is attended by `n` professionals. */
  async function crowd(n: number): Promise<World> {
    const w = await newWorld();
    for (let i = 1; i < n; i++) {
      await seedProfessional(w.orgId, w.serviceId, `Test Professional ${i + 1}`);
    }
    return w;
  }

  /** The professionals free in the slot, in the order a booking for anyone tries them. */
  async function freeIn(w: World, date: string, startTime: string): Promise<string[]> {
    const day = await availability.getAvailableSlots({
      organizationId: w.orgId,
      calendarId: w.calendarId,
      serviceId: w.serviceId,
      date,
    });
    const slot = day.slots.find((candidate) => candidate.start_time === startTime);
    return (slot?.available_members ?? []).map((member) => member.professional_id);
  }

  const bookedWith = async (orgId: string, date: string) =>
    (
      await pool.query<{ professional_id: string }>(
        `SELECT professional_id FROM appointments
          WHERE organization_id = $1 AND status = 'scheduled'
            AND (start_at AT TIME ZONE 'America/Sao_Paulo')::date = $2::date
          ORDER BY professional_id`,
        [orgId, date],
      )
    ).rows.map((row) => row.professional_id);

  /** An appointment of the professional in the slot, written beside the booking: it was taken. */
  async function take(w: World, professionalId: string, date: string): Promise<void> {
    await pool.query(
      `INSERT INTO appointments
         (id, organization_id, calendar_id, service_id, professional_id, customer_name,
          start_at, end_at, status, source)
       VALUES ($1,$2,$3,$4,$5,'Test Customer',
               (($6 || ' 10:00')::timestamp AT TIME ZONE 'America/Sao_Paulo'),
               (($6 || ' 11:00')::timestamp AT TIME ZONE 'America/Sao_Paulo'),
               'scheduled','manual')`,
      [newId(), w.orgId, w.calendarId, w.serviceId, professionalId, date],
    );
  }

  it("three requests at the same instant, three people free: each is booked, each with another", async () => {
    const w = await crowd(3);
    for (let round = 0; round < 5; round++) {
      const date = day(3 + round);
      const answers = await Promise.all(
        [1, 2, 3].map(() => booking.createAppointment(request(w, date, "10:00", null))),
      );
      expect(
        answers.map((answer) => answer.status),
        date,
      ).toEqual(["booked", "booked", "booked"]);
      expect(new Set(await bookedWith(w.orgId, date)).size, date).toBe(3);
    }
  });

  it("five requests for three people: three are booked, two are told the slot was taken, nobody twice", async () => {
    const w = await crowd(3);
    for (let round = 0; round < 5; round++) {
      const date = day(3 + round);
      const answers = await Promise.all(
        [1, 2, 3, 4, 5].map(() => booking.createAppointment(request(w, date, "10:00", null))),
      );
      expect(answers.map((answer) => answer.status).sort(), date).toEqual([
        "booked",
        "booked",
        "booked",
        "slot_conflict",
        "slot_conflict",
      ]);
      const with_ = await bookedWith(w.orgId, date);
      expect(with_).toHaveLength(3);
      expect(new Set(with_).size, date).toBe(3);
    }
  });

  it("the one chosen was taken meanwhile: the next free one is booked", async () => {
    const w = await crowd(2);
    const date = day(3);
    const [first, second] = await freeIn(w, date, "10:00");
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [dayKey(first!, date)]);
        pending.book = booking.createAppointment(request(w, date, "10:00", null));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");
        await take(w, first!, date);
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
    // One appointment each: the one written beside it, and the booking's with the other.
    expect(await bookedWith(w.orgId, date)).toEqual([first, second].sort());
  });

  it("the one chosen went on a day off meanwhile: the next free one is booked", async () => {
    const w = await crowd(2);
    const date = day(3);
    const [first, second] = await freeIn(w, date, "10:00");
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE`, [first]);
        await holder.query(
          `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
           VALUES ($1,$2,$3,$4,'holiday')`,
          [newId(), w.orgId, first, date],
        );
        pending.book = booking.createAppointment(request(w, date, "10:00", null));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await holder.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
    expect(await bookedWith(w.orgId, date)).toEqual([second]);
  });

  it("while it waits for the second professional, it holds nothing of the first", async () => {
    const w = await crowd(2);
    const date = day(3);
    const [first, second] = await freeIn(w, date, "10:00");
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (second_) => {
        await second_.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [dayKey(second!, date)]);
        await inTransaction(async (first_) => {
          await first_.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [dayKey(first!, date)]);
          pending.book = booking.createAppointment(request(w, date, "10:00", null));
          pending.book.catch(() => undefined);
          await untilSomebodyWaitsFor("advisory");
          await take(w, first!, date);
          await first_.query("COMMIT");
        });
        // The booking found the first one taken and now waits for the second one's day.
        await untilSomebodyWaitsFor("advisory");
        await inTransaction(async (probe) => {
          await probe.query(`SELECT 1 FROM professionals WHERE id = $1 FOR UPDATE NOWAIT`, [first]);
          const free = await probe.query<{ free: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS free`,
            [dayKey(first!, date)],
          );
          expect(free.rows[0]!.free).toBe(true);
        });
        await second_.query("COMMIT");
      });
      expect((await pending.book)?.status).toBe("booked");
    } finally {
      await pending.book?.catch(() => undefined);
    }
    expect(await bookedWith(w.orgId, date)).toEqual([first, second].sort());
  });

  it("nobody is left: the slot was taken, and nothing is written", async () => {
    const w = await crowd(2);
    const date = day(3);
    const [first, second] = await freeIn(w, date, "10:00");
    const pending: { book?: Promise<Booking.BookResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [dayKey(first!, date)]);
        pending.book = booking.createAppointment(request(w, date, "10:00", null));
        pending.book.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");
        await take(w, first!, date);
        await take(w, second!, date);
        await holder.query("COMMIT");
      });
      // Somebody took it: both of them were taken.
      expect(await pending.book).toEqual({ status: "slot_conflict", reason: "slot_conflict" });
    } finally {
      await pending.book?.catch(() => undefined);
    }
    // The two written beside it, and nothing of the booking's: no event, no intent.
    expect(await written(w.orgId)).toEqual({ appointments: 2, outbox: 0, events: 0 });
  });

  it("a booking that asks for one professional is never given another", async () => {
    const w = await crowd(2);
    const date = day(3);
    const [first] = await freeIn(w, date, "10:00");
    await take(w, first!, date);
    const answer = await booking.createAppointment(request(w, date, "10:00", first!));
    expect(answer).toEqual({ status: "slot_conflict", reason: "slot_conflict" });
    expect(await bookedWith(w.orgId, date)).toEqual([first]);
  });

  it("twelve requests for four people, all at once: four are booked and nothing waits for ever", async () => {
    const w = await crowd(4);
    const date = day(3);
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => booking.createAppointment(request(w, date, "10:00", null))),
    );
    expect(answers.filter((answer) => answer.status === "booked")).toHaveLength(4);
    expect(answers.filter((answer) => answer.reason === "slot_conflict")).toHaveLength(8);
    expect(new Set(await bookedWith(w.orgId, date)).size).toBe(4);
  });

  it("the same request for anyone, sent again with its key, is its first appointment", async () => {
    const w = await crowd(3);
    const date = day(3);
    const keyed = { ...request(w, date, "10:00", null), idempotencyKey: `races-${newId()}` };
    const answers = await Promise.all([1, 2, 3].map(() => booking.createAppointment(keyed)));
    expect(new Set(answers.map((answer) => answer.appointment_id)).size).toBe(1);
    expect(answers.map((answer) => answer.status)).toEqual(["booked", "booked", "booked"]);
    expect(await bookedWith(w.orgId, date)).toHaveLength(1);
  });
});

// ----- Why a slot is refused -----

describe("the refusal of a slot says why", () => {
  const book = (w: World, date: string, startTime: string, professionalId: string | null) =>
    booking.createAppointment(request(w, date, startTime, professionalId));
  const TAKEN = { status: "slot_conflict", reason: "slot_conflict" };
  const NOT_OFFERED = { status: "slot_conflict", reason: "slot_not_offered" };

  it("somebody took it: `slot_conflict`, for the professional asked for and for anyone", async () => {
    const w = await newWorld();
    const date = day(3);
    expect((await book(w, date, "10:00", w.professionalId)).status).toBe("booked");
    expect(await book(w, date, "10:00", w.professionalId)).toEqual(TAKEN);
    expect(await book(w, date, "10:00", null)).toEqual(TAKEN);
  });

  it("nobody offers it: `slot_not_offered`, whatever the cause", async () => {
    const w = await newWorld();
    const other = await newWorld();
    const date = day(3);
    // Off the service's grid, outside the working hours, a professional nobody has, another organization's.
    expect(await book(w, date, "10:30", w.professionalId)).toEqual(NOT_OFFERED);
    expect(await book(w, date, "10:30", null)).toEqual(NOT_OFFERED);
    expect(await book(w, date, "23:00", null)).toEqual(NOT_OFFERED);
    expect(await book(w, date, "10:00", newId())).toEqual(NOT_OFFERED);
    expect(await book(w, date, "10:00", other.professionalId)).toEqual(NOT_OFFERED);

    // A day off, then a professional that no longer receives appointments.
    await pool.query(
      `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
       VALUES ($1,$2,$3,$4,'holiday')`,
      [newId(), w.orgId, w.professionalId, date],
    );
    expect(await book(w, date, "10:00", w.professionalId)).toEqual(NOT_OFFERED);
    expect(await book(w, date, "10:00", null)).toEqual(NOT_OFFERED);
    await pool.query(`UPDATE professionals SET is_bookable = false WHERE id = $1`, [
      w.professionalId,
    ]);
    expect(await book(w, day(4), "10:00", w.professionalId)).toEqual(NOT_OFFERED);
    expect(await written(w.orgId)).toEqual(NOTHING);
  });

  it("a slot sooner than the service's booking notice is not offered", async () => {
    const w = await newWorld();
    await pool.query(
      `INSERT INTO service_policies (service_id, booking_notice_minutes) VALUES ($1,$2)`,
      [w.serviceId, 60 * 24 * 30],
    );
    expect(await book(w, day(3), "10:00", w.professionalId)).toEqual(NOT_OFFERED);
  });

  it("one professional taken and another on a day off: asked for anyone, it was taken", async () => {
    const w = await newWorld();
    const date = day(3);
    const colleague = await seedProfessional(w.orgId, w.serviceId, "Test Professional 2");
    expect((await book(w, date, "10:00", w.professionalId)).status).toBe("booked");
    await pool.query(
      `INSERT INTO professional_schedule_overrides (id, organization_id, professional_id, date, type)
       VALUES ($1,$2,$3,$4,'holiday')`,
      [newId(), w.orgId, colleague, date],
    );
    expect(await book(w, date, "10:00", null)).toEqual(TAKEN);
    expect(await book(w, date, "10:00", colleague)).toEqual(NOT_OFFERED);
  });

  it("a reschedule says the same two things, and leaves the appointment where it was", async () => {
    const w = await newWorld();
    const first = await book(w, day(3), "10:00", w.professionalId);
    const second = await book(w, day(3), "11:00", w.professionalId);
    const id = first.appointment_id!;
    const before = await written(w.orgId);
    expect(
      await booking.rescheduleAppointment(w.orgId, id, { date: day(3), start_time: "11:00" }),
    ).toEqual(TAKEN);
    expect(
      await booking.rescheduleAppointment(w.orgId, id, { date: day(3), start_time: "23:00" }),
    ).toEqual(NOT_OFFERED);
    expect(second.status).toBe("booked");
    expect(await written(w.orgId)).toEqual(before);
  });
});
