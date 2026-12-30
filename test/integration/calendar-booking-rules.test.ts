/**
 * Integration test — the rules of booking, against Postgres and Redis
 * (src/modules/calendar/booking.ts):
 *
 *  - the rule of statuses, the whole table: what each action writes on each
 *    status, what a repeat leaves untouched and what is refused;
 *  - the status is decided under a lock on the appointment: a change that is
 *    not committed yet is waited for, never overtaken; two changes at the same
 *    time leave one result;
 *  - a reschedule: only from `scheduled` or `confirmed`, the day and the time
 *    both required, one new appointment for two reschedules at once, and the
 *    old appointment untouched whenever nothing is booked;
 *  - the order of the locks of a reschedule (the appointment first, then the
 *    slot), shown by holding each lock from outside, and two crossed
 *    reschedules that end without a deadlock;
 *  - a booking refuses a customer that is not the organization's; an
 *    appointment of another organization answers as one that does not exist;
 *  - the audit event of a write, made in the write's own transaction, with
 *    ids and codes only;
 *  - who else calls these functions: the AI's booking seam, the waiting
 *    list's own booking and the Google queue, each with the answer it gets
 *    when the status refuses.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-booking-rules.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Booking from "@/modules/calendar/booking.js";
import type * as GoogleWorkers from "@/modules/calendar/google/workers.js";
import type * as WaitlistService from "@/modules/calendar/waitlist/service.js";
import type * as Seams from "@/modules/executions/seams.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

/** A member of the organization, as the audit trail names it. Not a row: the column has no key. */
const AUTHOR_ID = "0190d1a0-0000-7000-8000-00000000a001";
const AUTHOR = { kind: "user", userId: AUTHOR_ID } as const;

const STATUSES = ["scheduled", "confirmed", "cancelled", "completed", "no_show"] as const;
type Status = (typeof STATUSES)[number];
const TARGETS = ["confirmed", "cancelled", "completed", "no_show"] as const;
type Target = (typeof TARGETS)[number];
const ACTION_OF: Record<Target, string> = {
  confirmed: "confirm",
  cancelled: "cancel",
  completed: "complete",
  no_show: "no_show",
};
/** What each change of status does on each status. */
const EXPECTED: Record<Status, Record<Target, "apply" | "repeat" | "refuse">> = {
  scheduled: { confirmed: "apply", cancelled: "apply", completed: "apply", no_show: "apply" },
  confirmed: { confirmed: "repeat", cancelled: "apply", completed: "apply", no_show: "apply" },
  cancelled: { confirmed: "refuse", cancelled: "repeat", completed: "refuse", no_show: "refuse" },
  completed: { confirmed: "refuse", cancelled: "refuse", completed: "repeat", no_show: "refuse" },
  no_show: { confirmed: "refuse", cancelled: "refuse", completed: "refuse", no_show: "repeat" },
};

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let booking: typeof Booking;
let seams: typeof Seams;
let waitlist: typeof WaitlistService;
let google: typeof GoogleWorkers;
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
  booking = await import("@/modules/calendar/booking.js");
  seams = await import("@/modules/executions/seams.js");
  waitlist = await import("@/modules/calendar/waitlist/service.js");
  google = await import("@/modules/calendar/google/workers.js");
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

async function seedOrganization(): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [id],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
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
  // Every day of the week, 08:00 to 20:00, no break.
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

async function seedCustomer(orgId: string, name = "Test Customer"): Promise<string> {
  const id = newId();
  await pool.query(`INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,$3)`, [
    id,
    orgId,
    name,
  ]);
  return id;
}

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

/** An organization with a calendar, a one-hour service and a professional that works every day. */
async function newWorld(opts: { maxConcurrent?: number } = {}): Promise<World> {
  const orgId = await seedOrganization();
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Test Service',60,$3,'BRL',true)`,
    [serviceId, orgId, opts.maxConcurrent ?? 1],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main','America/Sao_Paulo')`,
    [calendarId, orgId],
  );
  const professionalId = await seedProfessional(orgId, serviceId);
  return { orgId, calendarId, serviceId, professionalId };
}

/** Books an appointment through the module and leaves it in the given status. */
async function book(
  w: World,
  date: string,
  startTime: string,
  status: Status = "scheduled",
  extra: { customerId?: string; customerName?: string; customerPhone?: string } = {},
): Promise<string> {
  const r = await booking.createAppointment({
    organizationId: w.orgId,
    calendarId: w.calendarId,
    serviceId: w.serviceId,
    professionalId: w.professionalId,
    customerId: extra.customerId ?? null,
    customerName: extra.customerName ?? "Test Customer",
    customerPhone: extra.customerPhone ?? null,
    date,
    startTime,
    source: "manual",
  });
  expect(r.status).toBe("booked");
  const id = r.appointment_id!;
  if (status !== "scheduled") {
    await pool.query(`UPDATE appointments SET status = $1 WHERE id = $2`, [status, id]);
  }
  return id;
}

interface Row {
  id: string;
  status: string;
  updated_at: Date;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
  professional_id: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  service_id: string;
  source: string;
  local_start: string;
}

async function rowOf(id: string): Promise<Row> {
  const r = await pool.query<Row>(
    `SELECT a.id, a.status, a.updated_at, a.cancelled_at, a.cancellation_reason, a.professional_id,
            a.customer_id, a.customer_name, a.customer_phone, a.service_id, a.source,
            to_char(a.start_at AT TIME ZONE c.timezone, 'YYYY-MM-DD HH24:MI') AS local_start
       FROM appointments a JOIN calendars c ON c.id = a.calendar_id
      WHERE a.id = $1`,
    [id],
  );
  return r.rows[0]!;
}

/** Everything a write of booking may leave behind in an organization, to compare before and after. */
async function written(orgId: string) {
  const [appointments, outbox, intents, audit] = await Promise.all([
    pool.query<{ id: string; status: string; updated_at: Date }>(
      `SELECT id, status, updated_at FROM appointments WHERE organization_id = $1 ORDER BY id`,
      [orgId],
    ),
    pool.query<{ appointment_id: string; op: string }>(
      // Rows of one transaction share their time: the operation and the id settle their order.
      `SELECT appointment_id, op FROM google_sync_outbox
        WHERE organization_id = $1 ORDER BY created_at, op, appointment_id`,
      [orgId],
    ),
    pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM waitlist_match_outbox WHERE organization_id = $1`,
      [orgId],
    ),
    pool.query<{
      action: string;
      entity_type: string;
      entity_id: string | null;
      actor_type: string;
      actor_id: string | null;
      before_json: Record<string, unknown> | null;
      after_json: Record<string, unknown> | null;
    }>(
      `SELECT action, entity_type, entity_id, actor_type, actor_id, before_json, after_json
         FROM audit_events WHERE organization_id = $1 ORDER BY created_at, action, entity_id`,
      [orgId],
    ),
  ]);
  return {
    appointments: appointments.rows,
    outbox: outbox.rows,
    intents: intents.rows[0]!.n,
    audit: audit.rows,
  };
}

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
const slotKey = (professionalId: string, date: string) => `${professionalId}|${date}`;

const invalidState = (appointmentId: string, action: string, status: string) => ({
  code: "APPOINTMENT_INVALID_STATE",
  httpStatus: 409,
  details: { appointment_id: appointmentId, action, status },
});

// ----- The rule of statuses, the whole table -----

describe("a change of status, on every status", () => {
  for (const from of STATUSES) {
    for (const to of TARGETS) {
      const expected = EXPECTED[from][to];
      it(`${ACTION_OF[to]} on ${from}: ${expected}`, async () => {
        const w = await newWorld();
        const id = await book(w, day(3), "10:00", from);
        if (from === "cancelled") {
          await pool.query(
            `UPDATE appointments SET cancelled_at = now(), cancellation_reason = 'the first reason' WHERE id = $1`,
            [id],
          );
        }
        const before = await written(w.orgId);
        const rowBefore = await rowOf(id);

        const call = booking.transitionAppointment(w.orgId, id, to, "a new reason", {
          author: AUTHOR,
        });

        if (expected === "refuse") {
          await expect(call).rejects.toMatchObject(invalidState(id, ACTION_OF[to], from));
          expect(await rowOf(id)).toEqual(rowBefore);
          expect(await written(w.orgId)).toEqual(before);
          return;
        }

        const result = await call;
        const after = await written(w.orgId);
        const row = await rowOf(id);

        if (expected === "repeat") {
          // The same answer, and nothing written: not the row, not the queues, not the trail.
          expect(result).toEqual({ ok: true, status: to, changed: false });
          expect(row).toEqual(rowBefore);
          expect(after).toEqual(before);
          return;
        }

        expect(result).toEqual({ ok: true, status: to, changed: true });
        expect(row.status).toBe(to);
        expect(row.updated_at.getTime()).toBeGreaterThanOrEqual(rowBefore.updated_at.getTime());
        if (to === "cancelled") {
          expect(row.cancelled_at).not.toBeNull();
          expect(row.cancellation_reason).toBe("a new reason");
          // The Google queue and the waiting list hear of the freed slot, once.
          expect(after.outbox.slice(before.outbox.length)).toEqual([
            { appointment_id: id, op: "delete" },
          ]);
          expect(after.intents).toBe(before.intents + 1);
        } else {
          expect(row.cancelled_at).toBeNull();
          expect(row.cancellation_reason).toBeNull();
          expect(after.outbox).toEqual(before.outbox);
          expect(after.intents).toBe(before.intents);
        }
        // One event, by the author, with the statuses and nothing else.
        expect(after.audit.slice(before.audit.length)).toEqual([
          {
            action: `appointment.${to}`,
            entity_type: "appointment",
            entity_id: id,
            actor_type: "user",
            actor_id: AUTHOR_ID,
            before_json: { status: from },
            after_json: { status: to },
          },
        ]);
      });
    }
  }

  it("a cancelled appointment never becomes confirmed again, in a slot that may be somebody else's", async () => {
    const w = await newWorld();
    const first = await book(w, day(3), "10:00");
    await booking.transitionAppointment(w.orgId, first, "cancelled");
    // Somebody else takes the freed slot.
    const second = await book(w, day(3), "10:00");

    await expect(booking.transitionAppointment(w.orgId, first, "confirmed")).rejects.toMatchObject(
      invalidState(first, "confirm", "cancelled"),
    );
    expect((await rowOf(first)).status).toBe("cancelled");
    expect((await rowOf(second)).status).toBe("scheduled");
  });

  it("writes no event when nobody is named as the author", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    await booking.transitionAppointment(w.orgId, id, "cancelled", "ai_cancelled");
    expect((await written(w.orgId)).audit).toEqual([]);
    expect((await rowOf(id)).cancellation_reason).toBe("ai_cancelled");
  });

  it("the event is in the write's transaction: when it cannot be written, nothing is", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    const before = await written(w.orgId);
    // An author id that is no UUID: the event's insert fails.
    await expect(
      booking.transitionAppointment(w.orgId, id, "cancelled", null, {
        author: { kind: "user", userId: "not-a-uuid" },
      }),
    ).rejects.toBeDefined();
    expect((await rowOf(id)).status).toBe("scheduled");
    expect(await written(w.orgId)).toEqual(before);
  });

  it("the trail never carries the reason of a cancel", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    const reason = "The customer Zed Example asked on the phone";
    await booking.transitionAppointment(w.orgId, id, "cancelled", reason, { author: AUTHOR });
    const { audit } = await written(w.orgId);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("Zed");
    expect((await rowOf(id)).cancellation_reason).toBe(reason);
  });
});

// ----- Decided under a lock on the appointment -----

describe("the status is decided under a lock on the appointment", () => {
  it("a confirm waits for a cancel that is not committed yet, and is then refused", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");

    // Set inside the callback below: kept on an object, so the compiler does not take it for unset.
    const pending: { confirm?: Promise<unknown> } = {};
    try {
      await inTransaction(async (other) => {
        await other.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [id]);

        // What a reader sees now is still `scheduled`: a decision made on a read would confirm.
        let settled = false;
        pending.confirm = booking
          .transitionAppointment(w.orgId, id, "confirmed")
          .finally(() => (settled = true));
        pending.confirm.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        expect(settled).toBe(false);

        await other.query("COMMIT");
      });
      await expect(pending.confirm).rejects.toMatchObject(invalidState(id, "confirm", "cancelled"));
    } finally {
      await pending.confirm?.catch(() => undefined);
    }
    expect((await rowOf(id)).status).toBe("cancelled");
  });

  it("a reschedule waits for a cancel that is not committed yet, and books nothing", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    const before = await written(w.orgId);

    const pending: { move?: Promise<Booking.RescheduleResult> } = {};
    try {
      await inTransaction(async (other) => {
        await other.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [id]);
        pending.move = booking.rescheduleAppointment(w.orgId, id, {
          date: day(4),
          start_time: "11:00",
        });
        pending.move.catch(() => undefined);
        await untilSomebodyWaitsFor("row");
        await other.query("COMMIT");
      });
      expect(await pending.move).toEqual({ status: "invalid_state", current_status: "cancelled" });
    } finally {
      await pending.move?.catch(() => undefined);
    }
    const after = await written(w.orgId);
    expect(after.appointments.map((a) => a.id)).toEqual(before.appointments.map((a) => a.id));
    expect(after.outbox).toEqual(before.outbox);
  });

  it("a confirm and a cancel at the same time always end cancelled, with one freed slot", async () => {
    const w = await newWorld();
    for (let round = 0; round < 6; round++) {
      const id = await book(w, day(3 + round), "10:00");
      const before = await written(w.orgId);
      const [confirm, cancel] = await Promise.allSettled([
        booking.transitionAppointment(w.orgId, id, "confirmed"),
        booking.transitionAppointment(w.orgId, id, "cancelled"),
      ]);
      // The cancel always goes through; the confirm either came first or is refused.
      expect(cancel.status).toBe("fulfilled");
      if (confirm.status === "rejected") {
        expect(confirm.reason).toMatchObject(invalidState(id, "confirm", "cancelled"));
      }
      expect((await rowOf(id)).status).toBe("cancelled");
      const after = await written(w.orgId);
      expect(after.outbox.slice(before.outbox.length)).toEqual([
        { appointment_id: id, op: "delete" },
      ]);
      expect(after.intents).toBe(before.intents + 1);
    }
  });

  it("two cancels at the same time write once", async () => {
    const w = await newWorld();
    for (let round = 0; round < 6; round++) {
      const id = await book(w, day(3 + round), "10:00");
      const before = await written(w.orgId);
      const results = await Promise.all([
        booking.transitionAppointment(w.orgId, id, "cancelled", "one", { author: AUTHOR }),
        booking.transitionAppointment(w.orgId, id, "cancelled", "two", { author: AUTHOR }),
      ]);
      expect(results.map((r) => r.changed).sort()).toEqual([false, true]);
      expect(results.every((r) => r.ok && r.status === "cancelled")).toBe(true);
      const after = await written(w.orgId);
      expect(after.outbox.slice(before.outbox.length)).toEqual([
        { appointment_id: id, op: "delete" },
      ]);
      expect(after.intents).toBe(before.intents + 1);
      expect(after.audit.length).toBe(before.audit.length + 1);
    }
  });
});

// ----- A reschedule -----

describe("a reschedule", () => {
  it.each(["scheduled", "confirmed"] as const)(
    "of a %s appointment books a new one and cancels the old, as one write",
    async (from) => {
      const w = await newWorld();
      const customerId = await seedCustomer(w.orgId);
      const id = await book(w, day(3), "10:00", from, {
        customerId,
        customerName: "Test Customer",
        customerPhone: "+5500000000001",
      });
      const before = await written(w.orgId);

      const result = await booking.rescheduleAppointment(
        w.orgId,
        id,
        { date: day(4), start_time: "15:00" },
        undefined,
        { author: AUTHOR },
      );

      expect(result.status).toBe("booked");
      expect(result.replaces).toBe(id);
      const fresh = await rowOf(result.appointment_id!);
      const old = await rowOf(id);
      expect(fresh).toMatchObject({
        status: "scheduled",
        local_start: `${day(4)} 15:00`,
        professional_id: w.professionalId,
        service_id: w.serviceId,
        customer_id: customerId,
        customer_name: "Test Customer",
        customer_phone: "+5500000000001",
        source: "manual",
      });
      expect(old).toMatchObject({ status: "cancelled", cancellation_reason: "rescheduled" });
      expect(old.cancelled_at).not.toBeNull();

      const after = await written(w.orgId);
      // The Google queue: the new one to create, the old one to delete. The waiting list: the freed slot.
      expect(after.outbox.slice(before.outbox.length)).toEqual([
        { appointment_id: result.appointment_id, op: "create" },
        { appointment_id: id, op: "delete" },
      ]);
      expect(after.intents).toBe(before.intents + 1);
      // Two events, ids and codes only.
      expect(after.audit.slice(before.audit.length)).toEqual([
        {
          action: "appointment.created",
          entity_type: "appointment",
          entity_id: result.appointment_id,
          actor_type: "user",
          actor_id: AUTHOR_ID,
          before_json: null,
          after_json: {
            calendar_id: w.calendarId,
            service_id: w.serviceId,
            professional_id: w.professionalId,
            customer_id: customerId,
            source: "manual",
            replaces: id,
          },
        },
        {
          action: "appointment.rescheduled",
          entity_type: "appointment",
          entity_id: id,
          actor_type: "user",
          actor_id: AUTHOR_ID,
          before_json: { status: from },
          after_json: { status: "cancelled", replaced_by: result.appointment_id },
        },
      ]);
    },
  );

  it.each(["cancelled", "completed", "no_show"] as const)(
    "of a %s appointment is refused with its status, and books nothing",
    async (from) => {
      const w = await newWorld();
      const id = await book(w, day(3), "10:00", from);
      const before = await written(w.orgId);
      const rowBefore = await rowOf(id);

      const result = await booking.rescheduleAppointment(w.orgId, id, {
        date: day(4),
        start_time: "15:00",
      });

      expect(result).toEqual({ status: "invalid_state", current_status: from });
      expect(await rowOf(id)).toEqual(rowBefore);
      expect(await written(w.orgId)).toEqual(before);
      expect(booking.rescheduleRefusal(id, result)).toMatchObject(
        invalidState(id, "reschedule", from),
      );
    },
  );

  it("needs the day and the time: without one of them nothing is read as a date and nothing is written", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    const before = await written(w.orgId);
    const bodies: Array<{ date?: string; start_time?: string }> = [
      { start_time: "15:00" },
      { date: day(4) },
      {},
      { date: "Tue Dec 29", start_time: "15:00" },
      { date: "2026-02-30", start_time: "15:00" },
      { date: day(4), start_time: "25:00" },
    ];
    for (const body of bodies) {
      const result = await booking.rescheduleAppointment(w.orgId, id, body);
      expect(result, JSON.stringify(body)).toEqual({ status: "time_required" });
    }
    expect(await written(w.orgId)).toEqual(before);
    expect((await rowOf(id)).status).toBe("scheduled");
  });

  it("to a slot that is taken leaves the old appointment as it was", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00", "confirmed");
    await book(w, day(4), "15:00");
    const before = await written(w.orgId);
    const rowBefore = await rowOf(id);

    const result = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(4),
      start_time: "15:00",
    });

    expect(result).toEqual({ status: "slot_conflict", reason: "slot_conflict" });
    expect(await rowOf(id)).toEqual(rowBefore);
    expect(await written(w.orgId)).toEqual(before);
  });

  it("past the service's notice to reschedule is refused, and books nothing", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    // Five days of notice: an appointment three days away is too close.
    await pool.query(
      `INSERT INTO service_policies (service_id, reschedule_notice_minutes) VALUES ($1, $2)`,
      [w.serviceId, 5 * 24 * 60],
    );
    const before = await written(w.orgId);

    const result = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(9),
      start_time: "15:00",
    });

    expect(result).toEqual({ status: "reschedule_notice" });
    expect(await written(w.orgId)).toEqual(before);
    expect((await rowOf(id)).status).toBe("scheduled");
  });

  it("takes another professional of the organization, and never one of another", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const colleague = await seedProfessional(w.orgId, w.serviceId);
    const id = await book(w, day(3), "10:00");

    const refused = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(4),
      start_time: "15:00",
      professional_id: stranger.professionalId,
    });
    // Nobody took it: a professional of another organization offers nothing here.
    expect(refused).toEqual({ status: "slot_conflict", reason: "slot_not_offered" });
    expect((await rowOf(id)).status).toBe("scheduled");

    const moved = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(4),
      start_time: "15:00",
      professional_id: colleague,
    });
    expect(moved.status).toBe("booked");
    expect((await rowOf(moved.appointment_id!)).professional_id).toBe(colleague);
  });

  it("does not carry a customer of another organization to the new appointment", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const foreign = await seedCustomer(stranger.orgId, "Foreign Customer");
    const id = await book(w, day(3), "10:00");
    // A row from before the booking checked the customer's organization.
    await pool.query(`UPDATE appointments SET customer_id = $1 WHERE id = $2`, [foreign, id]);

    const moved = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(4),
      start_time: "15:00",
    });
    expect(moved.status).toBe("booked");
    expect((await rowOf(moved.appointment_id!)).customer_id).toBeNull();
  });

  it("two at the same time, to two different slots: one new appointment and one refusal", async () => {
    const w = await newWorld();
    for (let round = 0; round < 8; round++) {
      const id = await book(w, day(3 + round), "10:00");
      const before = await written(w.orgId);

      const results = await Promise.all([
        booking.rescheduleAppointment(w.orgId, id, { date: day(3 + round), start_time: "14:00" }),
        booking.rescheduleAppointment(w.orgId, id, { date: day(3 + round), start_time: "16:00" }),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual(["booked", "invalid_state"]);
      expect(results.find((r) => r.status === "invalid_state")).toEqual({
        status: "invalid_state",
        current_status: "cancelled",
      });
      const after = await written(w.orgId);
      expect(after.appointments.length).toBe(before.appointments.length + 1);
      const winner = results.find((r) => r.status === "booked")!;
      expect(after.outbox.slice(before.outbox.length)).toEqual([
        { appointment_id: winner.appointment_id, op: "create" },
        { appointment_id: id, op: "delete" },
      ]);
      expect((await rowOf(id)).status).toBe("cancelled");
    }
  });

  it("two at the same time, to one slot with room for both: still one new appointment", async () => {
    const w = await newWorld({ maxConcurrent: 2 });
    for (let round = 0; round < 6; round++) {
      const id = await book(w, day(3 + round), "10:00");
      const before = await written(w.orgId);

      const results = await Promise.all([
        booking.rescheduleAppointment(w.orgId, id, { date: day(3 + round), start_time: "14:00" }),
        booking.rescheduleAppointment(w.orgId, id, { date: day(3 + round), start_time: "14:00" }),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual(["booked", "invalid_state"]);
      const after = await written(w.orgId);
      expect(after.appointments.length).toBe(before.appointments.length + 1);
    }
  });

  it("and a booking at the same time for the same slot: one of them gets it", async () => {
    const w = await newWorld();
    for (let round = 0; round < 6; round++) {
      const id = await book(w, day(3 + round), "10:00");
      const [move, fresh] = await Promise.all([
        booking.rescheduleAppointment(w.orgId, id, { date: day(3 + round), start_time: "14:00" }),
        booking.createAppointment({
          organizationId: w.orgId,
          calendarId: w.calendarId,
          serviceId: w.serviceId,
          professionalId: w.professionalId,
          customerName: "Test Customer",
          date: day(3 + round),
          startTime: "14:00",
          source: "manual",
        }),
      ]);
      expect([move.status, fresh.status].sort()).toEqual(["booked", "slot_conflict"]);
      // Whoever lost wrote nothing: a reschedule that lost left its appointment as it was.
      expect((await rowOf(id)).status).toBe(move.status === "booked" ? "cancelled" : "scheduled");
      const taken = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM appointments a JOIN calendars c ON c.id = a.calendar_id
          WHERE a.organization_id = $1 AND a.status <> 'cancelled'
            AND to_char(a.start_at AT TIME ZONE c.timezone, 'YYYY-MM-DD HH24:MI') = $2`,
        [w.orgId, `${day(3 + round)} 14:00`],
      );
      expect(taken.rows[0]!.n).toBe(1);
    }
  });
});

// ----- The order of the locks -----

describe("the locks of a reschedule: the appointment first, then the slot", () => {
  it("while it waits for the slot, it already holds the appointment", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");

    const pending: { move?: Promise<Booking.RescheduleResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          slotKey(w.professionalId, day(4)),
        ]);

        pending.move = booking.rescheduleAppointment(w.orgId, id, {
          date: day(4),
          start_time: "15:00",
        });
        pending.move.catch(() => undefined);
        await untilSomebodyWaitsFor("advisory");

        // The appointment is locked by the reschedule that waits: nobody else gets it now.
        await inTransaction(async (probe) => {
          await expect(
            probe.query(`SELECT 1 FROM appointments WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [id]),
          ).rejects.toMatchObject({ code: "55P03" });
        });

        await holder.query("COMMIT");
      });
      expect((await pending.move)?.status).toBe("booked");
    } finally {
      await pending.move?.catch(() => undefined);
    }
    expect((await rowOf(id)).status).toBe("cancelled");
  });

  it("while it waits for the appointment, it holds no slot", async () => {
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");

    const pending: { move?: Promise<Booking.RescheduleResult> } = {};
    try {
      await inTransaction(async (holder) => {
        await holder.query(`SELECT 1 FROM appointments WHERE id = $1 FOR UPDATE`, [id]);

        pending.move = booking.rescheduleAppointment(w.orgId, id, {
          date: day(4),
          start_time: "15:00",
        });
        pending.move.catch(() => undefined);
        await untilSomebodyWaitsFor("row");

        // The slot's lock is free: the reschedule has not asked for it yet.
        await inTransaction(async (probe) => {
          const free = await probe.query<{ free: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS free`,
            [slotKey(w.professionalId, day(4))],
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

  it("two crossed reschedules, each into the other's day, both end and neither is a deadlock", async () => {
    // Room for two in a slot, so that each reschedule reaches the lock of the other's day.
    const worlds = await Promise.all(
      Array.from({ length: 6 }, () => newWorld({ maxConcurrent: 2 })),
    );
    const pairs = await Promise.all(
      worlds.map(async (w) => ({
        w,
        a: await book(w, day(3), "10:00"),
        b: await book(w, day(4), "10:00"),
      })),
    );

    const results = await Promise.all(
      pairs.flatMap(({ w, a, b }) => [
        // A goes to B's day and hour, B to A's: the two lock sets cross.
        booking.rescheduleAppointment(w.orgId, a, { date: day(4), start_time: "10:00" }),
        booking.rescheduleAppointment(w.orgId, b, { date: day(3), start_time: "10:00" }),
      ]),
    );

    expect(results.map((r) => r.status)).toEqual(results.map(() => "booked"));
    for (const { a, b } of pairs) {
      expect((await rowOf(a)).status).toBe("cancelled");
      expect((await rowOf(b)).status).toBe("cancelled");
    }
  });

  it("two crossed reschedules into each other's only place: both are refused, nothing changes", async () => {
    const worlds = await Promise.all(Array.from({ length: 4 }, () => newWorld()));
    const pairs = await Promise.all(
      worlds.map(async (w) => ({
        w,
        a: await book(w, day(3), "10:00"),
        b: await book(w, day(4), "10:00"),
      })),
    );
    const before = await Promise.all(pairs.map(({ w }) => written(w.orgId)));

    const results = await Promise.all(
      pairs.flatMap(({ w, a, b }) => [
        booking.rescheduleAppointment(w.orgId, a, { date: day(4), start_time: "10:00" }),
        booking.rescheduleAppointment(w.orgId, b, { date: day(3), start_time: "10:00" }),
      ]),
    );

    expect(results.map((r) => r.status)).toEqual(results.map(() => "slot_conflict"));
    expect(await Promise.all(pairs.map(({ w }) => written(w.orgId)))).toEqual(before);
  });
});

// ----- A booking and its customer -----

describe("a booking", () => {
  const bookFor = (w: World, customerId: string, startTime = "10:00") =>
    booking.createAppointment({
      organizationId: w.orgId,
      calendarId: w.calendarId,
      serviceId: w.serviceId,
      customerId,
      date: day(3),
      startTime,
      source: "manual",
      author: AUTHOR,
    });

  it("refuses a customer of another organization exactly as one that does not exist", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const foreign = await seedCustomer(stranger.orgId, "Foreign Customer");
    const unknown = newId();
    const before = await written(w.orgId);

    const answers = [];
    for (const customerId of [foreign, unknown]) {
      const err = await bookFor(w, customerId).catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: "NOT_FOUND",
        httpStatus: 404,
        details: { resource: "Customer", id: customerId },
      });
      answers.push((err as Error).message.replace(customerId, "<id>"));
    }
    expect(answers[0]).toBe(answers[1]);
    expect(await written(w.orgId)).toEqual(before);
  });

  it("takes a customer of the organization, and records who booked, with ids only", async () => {
    const w = await newWorld();
    const customerId = await seedCustomer(w.orgId, "Zed Example");

    const r = await bookFor(w, customerId);

    expect(r.status).toBe("booked");
    expect((await rowOf(r.appointment_id!)).customer_id).toBe(customerId);
    const { audit } = await written(w.orgId);
    expect(audit).toEqual([
      {
        action: "appointment.created",
        entity_type: "appointment",
        entity_id: r.appointment_id,
        actor_type: "user",
        actor_id: AUTHOR_ID,
        before_json: null,
        after_json: {
          calendar_id: w.calendarId,
          service_id: w.serviceId,
          professional_id: w.professionalId,
          customer_id: customerId,
          source: "manual",
        },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain("Zed");
  });

  it("the same booking twice, by its key, writes one appointment and one event", async () => {
    const w = await newWorld();
    const customerId = await seedCustomer(w.orgId);
    const input = {
      organizationId: w.orgId,
      calendarId: w.calendarId,
      serviceId: w.serviceId,
      customerId,
      date: day(3),
      startTime: "10:00",
      source: "manual" as const,
      idempotencyKey: `test-${newId()}`,
      author: AUTHOR,
    };
    const first = await booking.createAppointment(input);
    const second = await booking.createAppointment(input);
    expect(second).toEqual(first);
    const after = await written(w.orgId);
    expect(after.appointments).toHaveLength(1);
    expect(after.audit).toHaveLength(1);
    expect(after.outbox).toEqual([{ appointment_id: first.appointment_id, op: "create" }]);
  });

  it("a slot that is taken writes nothing, not even the event", async () => {
    const w = await newWorld();
    const customerId = await seedCustomer(w.orgId);
    await book(w, day(3), "10:00");
    const before = await written(w.orgId);
    expect((await bookFor(w, customerId)).status).toBe("slot_conflict");
    expect(await written(w.orgId)).toEqual(before);
  });

  const keyed = (w: World, customerId: string, key: string) => ({
    organizationId: w.orgId,
    calendarId: w.calendarId,
    serviceId: w.serviceId,
    customerId,
    date: day(3),
    startTime: "10:00",
    source: "manual" as const,
    idempotencyKey: key,
    author: AUTHOR,
  });

  it("the same booking again, once Redis forgot its key, is its own appointment and not a taken slot", async () => {
    const w = await newWorld();
    const customerId = await seedCustomer(w.orgId);
    const input = keyed(w, customerId, `test-${newId()}`);
    const first = await booking.createAppointment(input);
    expect(first.status).toBe("booked");
    const before = await written(w.orgId);

    // The slot holds one appointment, and it is this booking's own.
    const { getRedis } = await import("@/lib/redis.js");
    await getRedis().flushdb();
    expect(await booking.createAppointment(input)).toEqual(first);
    expect(await written(w.orgId)).toEqual(before);

    // Another key for the same slot is another booking: the slot is taken.
    const other = await booking.createAppointment({ ...input, idempotencyKey: `test-${newId()}` });
    expect(other).toEqual({ status: "slot_conflict", reason: "slot_conflict" });
    expect(await written(w.orgId)).toEqual(before);
  });

  it("the same booking several times at once, by its key: one appointment, and every answer is it", async () => {
    for (const maxConcurrent of [1, 3]) {
      const w = await newWorld({ maxConcurrent });
      const customerId = await seedCustomer(w.orgId);
      const input = keyed(w, customerId, `test-${newId()}`);
      const answers = await Promise.all([1, 2, 3, 4].map(() => booking.createAppointment(input)));
      const after = await written(w.orgId);
      expect(after.appointments, `room for ${maxConcurrent}`).toHaveLength(1);
      expect(after.audit, `room for ${maxConcurrent}`).toHaveLength(1);
      for (const answer of answers) {
        expect(answer, `room for ${maxConcurrent}`).toEqual({
          status: "booked",
          appointment_id: after.appointments[0]!.id,
        });
      }
    }
  });

  it("a key of one organization answers nothing in another", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const key = `test-${newId()}`;
    const theirs = await booking.createAppointment(
      keyed(stranger, await seedCustomer(stranger.orgId), key),
    );
    expect(theirs.status).toBe("booked");
    const { getRedis } = await import("@/lib/redis.js");
    await getRedis().flushdb();

    const mine = await booking.createAppointment(keyed(w, await seedCustomer(w.orgId), key));
    expect(mine.status).toBe("booked");
    expect(mine.appointment_id).not.toBe(theirs.appointment_id);
    expect((await written(w.orgId)).appointments).toHaveLength(1);
    expect((await written(stranger.orgId)).appointments).toHaveLength(1);
  });
});

// ----- One organization never reaches another's -----

describe("an appointment of another organization", () => {
  it("answers every change as one that does not exist, and is left untouched", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const theirs = await book(stranger, day(3), "10:00");
    const unknown = newId();
    const before = await written(stranger.orgId);

    for (const to of TARGETS) {
      const answers = [];
      for (const id of [theirs, unknown]) {
        const err = await booking
          .transitionAppointment(w.orgId, id, to, null, { author: AUTHOR })
          .catch((e: unknown) => e);
        expect(err, `${to} ${id}`).toMatchObject({
          code: "NOT_FOUND",
          httpStatus: 404,
          details: { resource: "Appointment", id },
        });
        answers.push((err as Error).message.replace(id, "<id>"));
      }
      expect(answers[0], to).toBe(answers[1]);
    }

    const answers = [];
    for (const id of [theirs, unknown]) {
      const err = await booking
        .rescheduleAppointment(w.orgId, id, { date: day(4), start_time: "15:00" })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "NOT_FOUND", details: { resource: "Appointment", id } });
      answers.push((err as Error).message.replace(id, "<id>"));
    }
    expect(answers[0]).toBe(answers[1]);

    expect(await written(stranger.orgId)).toEqual(before);
    expect((await written(w.orgId)).appointments).toEqual([]);
  });
});

// ----- Who else calls these functions -----

describe("the AI's booking seam", () => {
  /** A conversation of a customer of the organization, owned by the AI. */
  async function seedConversation(
    w: World,
  ): Promise<{ conversationId: string; customerId: string }> {
    const customerId = await seedCustomer(w.orgId);
    const conversationId = newId();
    await pool.query(
      `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
       VALUES ($1,$2,$3,'open','ai')`,
      [conversationId, w.orgId, customerId],
    );
    return { conversationId, customerId };
  }

  /** 13:00 UTC is 10:00 in Sao Paulo: the instant the AI sends for a 10:00 slot. */
  const at = (date: string, utcHour: string) => `${date}T${utcHour}:00:00Z`;

  async function run(w: World, conversationId: string, proposal: Seams.Proposal) {
    const out = await seams.executeProposals({
      organizationId: w.orgId,
      executionId: newId(),
      conversationId,
      proposals: [proposal],
    });
    return out.results[0]!;
  }

  it("books, reschedules and cancels an appointment in its usual statuses", async () => {
    const w = await newWorld();
    const { conversationId, customerId } = await seedConversation(w);

    const booked = await run(w, conversationId, {
      action: "create-appointment",
      params: { service_id: w.serviceId, start_at: at(day(3), "13") },
      idempotency_key: `test-${newId()}`,
    });
    expect(booked.status).toBe("success");
    expect(await rowOf(booked.appointment_id!)).toMatchObject({
      status: "scheduled",
      source: "ai",
      customer_id: customerId,
      local_start: `${day(3)} 10:00`,
    });

    const moved = await run(w, conversationId, {
      action: "reschedule-appointment",
      params: { appointment_id: booked.appointment_id, start_at: at(day(4), "18") },
      idempotency_key: `test-${newId()}`,
    });
    expect(moved.status).toBe("success");
    expect(await rowOf(moved.appointment_id!)).toMatchObject({
      status: "scheduled",
      local_start: `${day(4)} 15:00`,
    });
    expect((await rowOf(booked.appointment_id!)).status).toBe("cancelled");

    const cancelled = await run(w, conversationId, {
      action: "cancel-appointment",
      params: { appointment_id: moved.appointment_id },
      idempotency_key: `test-${newId()}`,
    });
    expect(cancelled.status).toBe("success");
    expect(await rowOf(moved.appointment_id!)).toMatchObject({
      status: "cancelled",
      cancellation_reason: "ai_cancelled",
    });
  });

  it("a cancel of an appointment that is over is a conflict, never a success, and changes nothing", async () => {
    const w = await newWorld();
    const { conversationId, customerId } = await seedConversation(w);
    for (const status of ["completed", "no_show"] as const) {
      const id = await book(w, day(status === "completed" ? 3 : 4), "10:00", status, {
        customerId,
      });
      const before = await written(w.orgId);
      const result = await run(w, conversationId, {
        action: "cancel-appointment",
        params: { appointment_id: id },
        idempotency_key: `test-${newId()}`,
      });
      expect(result.status, status).toBe("slot_conflict");
      expect((await rowOf(id)).status).toBe(status);
      expect(await written(w.orgId)).toEqual(before);
    }
  });

  it("the same cancel again is a success that writes nothing", async () => {
    const w = await newWorld();
    const { conversationId, customerId } = await seedConversation(w);
    const id = await book(w, day(3), "10:00", "scheduled", { customerId });
    const proposal = {
      action: "cancel-appointment",
      params: { appointment_id: id },
      idempotency_key: `test-${newId()}`,
    };
    expect((await run(w, conversationId, proposal)).status).toBe("success");
    const before = await written(w.orgId);
    const rowBefore = await rowOf(id);
    expect((await run(w, conversationId, proposal)).status).toBe("success");
    expect(await written(w.orgId)).toEqual(before);
    expect(await rowOf(id)).toEqual(rowBefore);
  });

  it("a reschedule of an appointment that is cancelled or over is a conflict, and books nothing", async () => {
    const w = await newWorld();
    const { conversationId, customerId } = await seedConversation(w);
    let n = 3;
    for (const status of ["cancelled", "completed", "no_show"] as const) {
      const id = await book(w, day(n++), "10:00", status, { customerId });
      const before = await written(w.orgId);
      const result = await run(w, conversationId, {
        action: "reschedule-appointment",
        params: { appointment_id: id, start_at: at(day(9), "18") },
        idempotency_key: `test-${newId()}`,
      });
      expect(result.status, status).toBe("slot_conflict");
      expect(result.appointment_id, status).toBeUndefined();
      expect(await written(w.orgId)).toEqual(before);
    }
  });

  it("the same reschedule again, with its key, answers the appointment it booked and books no second one", async () => {
    const w = await newWorld({ maxConcurrent: 2 });
    const { conversationId, customerId } = await seedConversation(w);
    const id = await book(w, day(3), "10:00", "scheduled", { customerId });
    const proposal = {
      action: "reschedule-appointment",
      params: { appointment_id: id, start_at: at(day(4), "18") },
      idempotency_key: `test-${newId()}`,
    };
    const first = await run(w, conversationId, proposal);
    expect(first.status).toBe("success");
    const before = await written(w.orgId);
    // The proposal's key is on the appointment it booked: sent again, the
    // same proposal is that appointment, and nothing is written.
    expect(await run(w, conversationId, proposal)).toEqual(first);
    expect(await written(w.orgId)).toEqual(before);
    // Another proposal for the appointment already moved is still refused.
    const other = await run(w, conversationId, {
      ...proposal,
      idempotency_key: `test-${newId()}`,
    });
    expect(other.status).toBe("slot_conflict");
    expect(await written(w.orgId)).toEqual(before);
  });

  it("a reschedule with no key is never a repeat, and one with a key is, straight at the module", async () => {
    const w = await newWorld({ maxConcurrent: 2 });
    const id = await book(w, day(3), "10:00");
    const key = `test-${newId()}`;
    const to = { date: day(4), start_time: "15:00" };
    const first = await booking.rescheduleAppointment(w.orgId, id, to, undefined, {
      idempotencyKey: key,
    });
    expect(first.status).toBe("booked");
    const before = await written(w.orgId);

    expect(
      await booking.rescheduleAppointment(w.orgId, id, to, undefined, { idempotencyKey: key }),
    ).toEqual({ status: "booked", appointment_id: first.appointment_id, replaces: id });
    // With no key, or with another one, the status refuses as it always did.
    expect((await booking.rescheduleAppointment(w.orgId, id, to)).status).toBe("invalid_state");
    expect(
      (
        await booking.rescheduleAppointment(w.orgId, id, to, undefined, {
          idempotencyKey: `test-${newId()}`,
        })
      ).status,
    ).toBe("invalid_state");
    // The appointment a move booked can itself be moved, under a key of its own.
    const again = await booking.rescheduleAppointment(
      w.orgId,
      first.appointment_id!,
      { date: day(5), start_time: "09:00" },
      undefined,
      { idempotencyKey: `test-${newId()}` },
    );
    expect(again.status).toBe("booked");
    expect(await written(w.orgId)).not.toEqual(before);
  });

  it("a reschedule with no instant is not understood, and reads no date out of anything", async () => {
    const w = await newWorld();
    const { conversationId, customerId } = await seedConversation(w);
    const id = await book(w, day(3), "10:00", "scheduled", { customerId });
    const before = await written(w.orgId);
    for (const params of [
      { appointment_id: id },
      { appointment_id: id, start_at: "next tuesday" },
    ]) {
      const result = await run(w, conversationId, {
        action: "reschedule-appointment",
        params,
        idempotency_key: `test-${newId()}`,
      });
      expect(result, JSON.stringify(params)).toMatchObject({
        status: "error",
        reason: "time_unknown",
      });
    }
    expect(await written(w.orgId)).toEqual(before);
    expect((await rowOf(id)).status).toBe("scheduled");
  });

  it("never reaches an appointment of another organization", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const { conversationId } = await seedConversation(w);
    const theirs = await book(stranger, day(3), "10:00");
    const before = await written(stranger.orgId);
    for (const action of ["cancel-appointment", "reschedule-appointment"]) {
      const result = await run(w, conversationId, {
        action,
        params: { appointment_id: theirs, start_at: at(day(4), "18") },
        idempotency_key: `test-${newId()}`,
      });
      expect(result.status, action).toBe("error");
    }
    expect(await written(stranger.orgId)).toEqual(before);
  });
});

describe("the waiting list's own booking", () => {
  it("an entry whose customer is another organization's books nothing, and the match ends", async () => {
    // The match takes a batch of the oldest intents of every organization:
    // the ones the cases above left are put away, so this one is in the batch.
    await pool.query(`DELETE FROM waitlist_match_outbox`);
    const w = await newWorld();
    const stranger = await newWorld();
    const foreign = await seedCustomer(stranger.orgId, "Foreign Customer");
    const entryId = newId();
    await pool.query(
      `INSERT INTO waitlist_entries (id, organization_id, calendar_id, service_id, customer_id, status)
       VALUES ($1,$2,$3,$4,$5,'waiting')`,
      [entryId, w.orgId, w.calendarId, w.serviceId, foreign],
    );
    const intentId = newId();
    await pool.query(
      `INSERT INTO waitlist_match_outbox
         (id, organization_id, calendar_id, slot_start_at, service_id, professional_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
      [intentId, w.orgId, w.calendarId, `${day(3)}T13:00:00Z`, w.serviceId, w.professionalId],
    );
    const intent = async () =>
      (
        await pool.query<{ status: string; attempts: number }>(
          `SELECT status, attempts FROM waitlist_match_outbox WHERE id = $1`,
          [intentId],
        )
      ).rows[0]!;

    // The first pass fails on the customer and gives the intent back; the second ends it.
    await waitlist.drainWaitlistMatch(5);
    expect(await intent()).toEqual({ status: "pending", attempts: 1 });
    await waitlist.drainWaitlistMatch(5);
    expect(await intent()).toEqual({ status: "done", attempts: 2 });
    // Nothing more to do: a third pass claims nothing.
    await waitlist.drainWaitlistMatch(5);
    expect(await intent()).toEqual({ status: "done", attempts: 2 });

    expect((await written(w.orgId)).appointments).toEqual([]);
    const linked = await pool.query(`SELECT 1 FROM appointments WHERE customer_id = $1`, [foreign]);
    expect(linked.rows).toEqual([]);
  });
});

describe("the Google queue", () => {
  it("ends every intent the booking wrote, with no connection to send it to", async () => {
    // The worker takes a batch of the oldest intents of every organization:
    // the ones the cases above left are put away, so these are in the batch.
    await pool.query(`DELETE FROM google_sync_outbox`);
    const w = await newWorld();
    const id = await book(w, day(3), "10:00");
    const moved = await booking.rescheduleAppointment(w.orgId, id, {
      date: day(4),
      start_time: "15:00",
    });
    await booking.transitionAppointment(w.orgId, moved.appointment_id!, "cancelled");
    // A repeat and a refusal add nothing to the queue.
    await booking.transitionAppointment(w.orgId, moved.appointment_id!, "cancelled");
    await booking
      .transitionAppointment(w.orgId, moved.appointment_id!, "confirmed")
      .catch(() => undefined);

    expect((await written(w.orgId)).outbox).toEqual([
      { appointment_id: id, op: "create" },
      { appointment_id: moved.appointment_id, op: "create" },
      { appointment_id: id, op: "delete" },
      { appointment_id: moved.appointment_id, op: "delete" },
    ]);

    await google.handleGooglePush();

    const left = await pool.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM google_sync_outbox
        WHERE organization_id = $1 GROUP BY status`,
      [w.orgId],
    );
    expect(left.rows).toEqual([{ status: "skipped", n: 4 }]);
  });
});
