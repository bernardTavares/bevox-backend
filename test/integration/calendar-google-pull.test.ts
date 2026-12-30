/**
 * Integration test — what a change made in Google does to an appointment
 * (`applyExternalEvent`, src/modules/calendar/google/sync.ts), against a real
 * Postgres.
 *
 * What it holds: a change that comes from outside obeys the rule of statuses
 * the booking has, like every other caller.
 *
 *  - an event deleted in Google cancels the appointment only when it is
 *    `scheduled` or `confirmed`. One that is `completed` or `no_show` stays
 *    what it is, and one already `cancelled` keeps its own reason and time.
 *    The link to the event is removed in every case: the event is gone;
 *  - an event moved in Google moves the appointment only when it is
 *    `scheduled` or `confirmed`. One that is cancelled or over stays where it
 *    was. The link keeps up with the event in every case;
 *  - an event linked to an appointment of another organization than the
 *    connection's changes nothing;
 *  - an event with no link that is deleted changes nothing.
 *
 * Nothing here talks to Google: the events are given to the function as the
 * sync would. Starts Postgres (pg_uuidv7) with testcontainers on an ephemeral
 * port; Redis is not used and gets a placeholder address on a closed port.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/calendar-google-pull.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { GoogleEvent } from "@/modules/calendar/google/client.js";
import type { GoogleConnection } from "@/modules/calendar/google/repository.js";
import type * as GoogleSync from "@/modules/calendar/google/sync.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const STATUSES = ["scheduled", "confirmed", "cancelled", "completed", "no_show"] as const;
type Status = (typeof STATUSES)[number];
/** The statuses a change from outside may still change. */
const OPEN: readonly Status[] = ["scheduled", "confirmed"];

const OWN_REASON = "Synthetic reason of its own";
const START = "2027-01-12T12:00:00.000Z";
const END = "2027-01-12T13:00:00.000Z";
const MOVED_START = "2027-01-14T15:00:00.000Z";
const MOVED_END = "2027-01-14T16:30:00.000Z";

let pgContainer: StartedTestContainer;
let pool: pg.Pool;
let sync: typeof GoogleSync;
let newId: () => string;

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  // Never reached: nothing here uses Redis.
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  process.env.LOG_LEVEL = "warn";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { initDb } = await import("@/db/client.js");
  await initDb();
  sync = await import("@/modules/calendar/google/sync.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM appointment_google_events`);
  await pool.query(`DELETE FROM calendar_provider_connections`);
  await pool.query(`DELETE FROM appointments`);
  await pool.query(`DELETE FROM professionals`);
  await pool.query(`DELETE FROM services`);
  await pool.query(`DELETE FROM calendars`);
});

afterAll(async () => {
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await pool?.end();
  await pgContainer?.stop();
});

// ----- Fixtures -----

interface World {
  org: string;
  calendar: string;
  service: string;
  professional: string;
  connection: GoogleConnection;
}

/** An organization with a calendar connected to Google, a service and a professional. */
async function seedWorld(): Promise<World> {
  const org = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [org],
  );
  const calendar = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone)
     VALUES ($1,$2,'Main','America/Sao_Paulo')`,
    [calendar, org],
  );
  const service = newId();
  await pool.query(
    `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
     VALUES ($1,$2,'Test Service',60,'BRL',true)`,
    [service, org],
  );
  const professional = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,'Test Professional','provider',true,true)`,
    [professional, org],
  );
  const connectionId = newId();
  await pool.query(
    `INSERT INTO calendar_provider_connections
       (id, organization_id, calendar_id, provider, sync_mode, status, external_calendar_id)
     VALUES ($1,$2,$3,'google','two_way','connected','primary')`,
    [connectionId, org, calendar],
  );
  const found = await pool.query<GoogleConnection>(
    `SELECT * FROM calendar_provider_connections WHERE id = $1`,
    [connectionId],
  );
  return { org, calendar, service, professional, connection: found.rows[0]! };
}

let events = 0;

/**
 * An appointment in the status given, linked to a Google event of its own.
 * A cancelled one has a reason and a time of its own. Returns the two ids.
 */
async function seedLinked(
  w: World,
  status: Status,
  over: { organizationId?: string; calendarId?: string } = {},
): Promise<{ id: string; eventId: string }> {
  const id = newId();
  await pool.query(
    `INSERT INTO appointments
       (id, organization_id, calendar_id, service_id, professional_id, customer_name,
        start_at, end_at, status, source, cancellation_reason, cancelled_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,'Test Customer',$6::timestamptz,$7::timestamptz,$8,'manual',
             CASE WHEN $8 = 'cancelled' THEN $9 ELSE NULL END,
             CASE WHEN $8 = 'cancelled' THEN '2027-01-10T10:00:00Z'::timestamptz ELSE NULL END,
             '2027-01-10T10:00:00Z')`,
    [
      id,
      over.organizationId ?? w.org,
      over.calendarId ?? w.calendar,
      w.service,
      w.professional,
      START,
      END,
      status,
      OWN_REASON,
    ],
  );
  const eventId = `test-event-${++events}`;
  await pool.query(
    `INSERT INTO appointment_google_events
       (id, organization_id, appointment_id, google_connection_id, google_event_id, google_etag,
        last_direction, synced_at)
     VALUES ($1,$2,$3,$4,$5,'"etag-pushed"','push','2027-01-10T10:00:00Z')`,
    [newId(), w.org, id, w.connection.id, eventId],
  );
  return { id, eventId };
}

interface Stored {
  status: string;
  start_at: string;
  end_at: string;
  cancellation_reason: string | null;
  cancelled_at: string | null;
  updated_at: string;
}

async function storedOf(id: string): Promise<Stored> {
  const res = await pool.query<Stored>(
    `SELECT status, cancellation_reason,
            to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_at,
            to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end_at,
            to_char(cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cancelled_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
       FROM appointments WHERE id = $1`,
    [id],
  );
  return res.rows[0]!;
}

interface Link {
  google_event_id: string;
  google_etag: string | null;
  last_direction: string;
}

async function linkOf(id: string): Promise<Link | null> {
  const res = await pool.query<Link>(
    `SELECT google_event_id, google_etag, last_direction
       FROM appointment_google_events WHERE appointment_id = $1`,
    [id],
  );
  return res.rows[0] ?? null;
}

/** The event as Google sends it once it was deleted there. */
const deleted = (eventId: string): GoogleEvent => ({
  id: eventId,
  status: "cancelled",
  etag: '"etag-deleted"',
});

/** The event as Google sends it once somebody moved it there. */
const moved = (eventId: string): GoogleEvent => ({
  id: eventId,
  status: "confirmed",
  etag: '"etag-moved"',
  updated: "2027-01-11T09:00:00.000Z",
  start: { dateTime: MOVED_START },
  end: { dateTime: MOVED_END },
});

// ----- An event deleted in Google -----

describe("an event deleted in Google", () => {
  for (const status of STATUSES) {
    const open = OPEN.includes(status);
    it(`${status}: ${open ? "the appointment is cancelled" : "the appointment stays as it was"}, and the link is removed`, async () => {
      const w = await seedWorld();
      const { id, eventId } = await seedLinked(w, status);
      const before = await storedOf(id);

      await sync.applyExternalEvent(w.connection, deleted(eventId));

      const after = await storedOf(id);
      if (open) {
        expect(after).toMatchObject({
          status: "cancelled",
          cancellation_reason: "google_external_cancel",
          start_at: START,
          end_at: END,
        });
        expect(after.cancelled_at).not.toBeNull();
        expect(after.updated_at).not.toBe(before.updated_at);
      } else {
        // Not the status, not the reason, not a time: the row was not written.
        expect(after).toEqual(before);
        expect(after.status).toBe(status);
      }
      // The event no longer exists: its link goes, whatever the appointment is.
      expect(await linkOf(id)).toBeNull();
    });
  }

  it("a cancelled appointment keeps the reason and the time it was cancelled with", async () => {
    const w = await seedWorld();
    const { id, eventId } = await seedLinked(w, "cancelled");
    await sync.applyExternalEvent(w.connection, deleted(eventId));
    expect(await storedOf(id)).toMatchObject({
      status: "cancelled",
      cancellation_reason: OWN_REASON,
      cancelled_at: "2027-01-10T10:00:00.000Z",
    });
  });

  it("with no link to an appointment changes nothing", async () => {
    const w = await seedWorld();
    const { id } = await seedLinked(w, "scheduled");
    const before = await storedOf(id);
    await sync.applyExternalEvent(w.connection, deleted("test-event-nobody-knows"));
    expect(await storedOf(id)).toEqual(before);
    expect(await linkOf(id)).not.toBeNull();
  });
});

// ----- An event moved in Google -----

describe("an event moved in Google", () => {
  for (const status of STATUSES) {
    const open = OPEN.includes(status);
    it(`${status}: ${open ? "the appointment moves with it" : "the appointment stays where it was"}, and the link keeps up with the event`, async () => {
      const w = await seedWorld();
      const { id, eventId } = await seedLinked(w, status);
      const before = await storedOf(id);

      await sync.applyExternalEvent(w.connection, moved(eventId));

      const after = await storedOf(id);
      if (open) {
        expect(after).toMatchObject({ status, start_at: MOVED_START, end_at: MOVED_END });
      } else {
        expect(after).toEqual(before);
        expect(after).toMatchObject({ status, start_at: START, end_at: END });
      }
      // Never a change of status by a move.
      expect(after.status).toBe(status);
      expect(await linkOf(id)).toEqual({
        google_event_id: eventId,
        google_etag: '"etag-moved"',
        last_direction: "pull",
      });
    });
  }
});

// ----- What a change from outside never reaches -----

describe("a change from outside", () => {
  it("never touches an appointment of another organization than the connection's", async () => {
    const mine = await seedWorld();
    const theirs = await seedWorld();
    // A link of this connection that points at the other organization's appointment.
    const foreign = await seedLinked(mine, "scheduled", {
      organizationId: theirs.org,
      calendarId: theirs.calendar,
    });
    const before = await storedOf(foreign.id);

    await sync.applyExternalEvent(mine.connection, moved(foreign.eventId));
    expect(await storedOf(foreign.id)).toEqual(before);
    await sync.applyExternalEvent(mine.connection, deleted(foreign.eventId));
    expect(await storedOf(foreign.id)).toEqual(before);
  });

  it("the echo of the server's own push is not a change", async () => {
    const w = await seedWorld();
    const { id, eventId } = await seedLinked(w, "scheduled");
    const before = await storedOf(id);
    // The same etag the push left, and the event names the appointment.
    await sync.applyExternalEvent(w.connection, {
      ...moved(eventId),
      etag: '"etag-pushed"',
      extendedProperties: { private: { bevox_appointment_id: id } },
    });
    expect(await storedOf(id)).toEqual(before);
    expect(await linkOf(id)).toMatchObject({
      google_etag: '"etag-pushed"',
      last_direction: "push",
    });
  });
});
