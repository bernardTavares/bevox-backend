/**
 * Integration test — the action of the agenda of an approved answer, against
 * Postgres and Redis: the reading of the AI's proposal
 * (src/modules/calendar/seam-context.ts), the seam that makes it
 * (src/modules/executions/seams.ts), the words a person reads before
 * approving and what holds an approval (src/modules/approvals/actions.ts),
 * and the approval itself over HTTP (src/modules/executions/service.ts).
 *
 * The proposals carry the field names of the agent harness's own tools
 * (test/fixtures/harness-agenda-proposals.ts). What must hold:
 *
 *  - a booking, a move and a cancel written with those names are made, on
 *    the business's clock, for the conversation's customer, at the number the
 *    conversation was written from: never the name, the phone or the calendar
 *    a model wrote;
 *  - a service, a professional, a day or a time that is not understood, or
 *    is not this business's, books nothing and lets no message go: the
 *    approval answers 409 and the execution keeps waiting;
 *  - one business never reaches another's service, professional or
 *    appointment, and another's id answers exactly as one that does not
 *    exist; one customer's conversation never reaches another customer's
 *    appointment;
 *  - nothing is written twice: the same proposal made again answers what it
 *    made the first time;
 *  - with an approver, a move leaves its record, and the old appointment
 *    read by its id says which one replaced it;
 *  - no audit event and no log line carries a name, a phone or what the
 *    model wrote.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. The outbound gateway is replaced by a counter. Every value
 * is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/approvals-agenda-actions.test.ts
 */
import { vi } from "vitest";

// Hoisted before any application module: the gateway that would send the
// answer to the customer. What it was asked to send is what a case counts.
const mockSendMessage = vi.hoisted(() =>
  vi.fn(async () => ({
    status: "sent" as const,
    channel: "whatsapp",
    message_id: "msg_test_1",
    provider_message_id: `wamid.test.${Math.random().toString(36).slice(2)}`,
  })),
);
vi.mock("@/modules/channels/metaapi/client.js", () => ({ sendMessage: mockSendMessage }));

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

import type * as Actions from "@/modules/approvals/actions.js";
import type * as Booking from "@/modules/calendar/booking.js";
import type * as Seams from "@/modules/executions/seams.js";

import {
  WRITTEN_BY_THE_MODEL,
  cancelAppointmentParams,
  createAppointmentParams,
  harnessProposal,
  optionalSubsets,
  rescheduleAppointmentParams,
  without,
  type HarnessProposal,
} from "../fixtures/harness-agenda-proposals.js";
import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const SAO_PAULO = "America/Sao_Paulo";
/** The name on the customer's card, the phone the team typed there, and the number written from. */
const CARD_NAME = "Customer Of The Card";
const CARD_PHONE = "+5500000000077";
const WROTE_FROM = "+5500000000011";
const ANSWER = "Your appointment is booked.";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let booking: typeof Booking;
let seams: typeof Seams;
let actions: typeof Actions;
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
  // Verbose, so the check of what a log line carries sees as much as possible.
  process.env.LOG_LEVEL = "trace";
  // The Bevox login is reached only through its test seam; no login keys.
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  // What the outbound seam reads before it calls the gateway. Obviously fake.
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
  process.env.META_API_BASE_URL = "http://test-meta-api.invalid";
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = "dummy-pem-not-used-in-test";
  process.env.META_API_TIMEOUT_MS = "12000";

  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  // Every line the app logs goes to `logLines` instead of stdout.
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write(line: string) {
      logLines.push(line);
    },
  };

  booking = await import("@/modules/calendar/booking.js");
  seams = await import("@/modules/executions/seams.js");
  actions = await import("@/modules/approvals/actions.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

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

beforeEach(() => {
  mockSendMessage.mockClear();
});

// ----- Fixtures -----

/** A day `n` days from today (UTC), `YYYY-MM-DD`: in the future in every time zone from 2 on. */
function day(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface World {
  orgId: string;
  /** Null for a business that has no calendar yet. */
  calendarId: string | null;
  serviceId: string;
  professionalId: string;
  otherProfessionalId: string;
}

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

/** A business: a one-hour service with a price and two professionals that work every day. */
async function newWorld(opts: { timezone?: string; calendar?: boolean } = {}): Promise<World> {
  const timezone = opts.timezone ?? SAO_PAULO;
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR')`,
    [orgId, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services
       (id, organization_id, name, duration_minutes, price_amount, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Example Service',60,'120.50',1,'BRL',true)`,
    [serviceId, orgId],
  );
  let calendarId: string | null = null;
  if (opts.calendar !== false) {
    calendarId = newId();
    await pool.query(
      `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
      [calendarId, orgId, timezone],
    );
  }
  const professionalId = await seedProfessional(orgId, serviceId, "First Professional");
  const otherProfessionalId = await seedProfessional(orgId, serviceId, "Second Professional");
  return { orgId, calendarId, serviceId, professionalId, otherProfessionalId };
}

interface Talk {
  conversationId: string;
  customerId: string;
}

/**
 * A customer that wrote to the business on WhatsApp, and its conversation,
 * owned by the AI: the card has the name and a phone the team typed, the
 * channel the number the messages came from. Everything a delivery needs is
 * there, so an approved answer reaches the gateway.
 */
async function seedTalk(
  w: World,
  over: { name?: string; cardPhone?: string | null; wroteFrom?: string | null } = {},
): Promise<Talk> {
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone) VALUES ($1,$2,$3,$4)`,
    [
      customerId,
      w.orgId,
      over.name ?? CARD_NAME,
      over.cardPhone === undefined ? CARD_PHONE : over.cardPhone,
    ],
  );
  const account = `wa_account_${newId()}`;
  const channelConnectionId = newId();
  await pool.query(
    `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
     VALUES ($1,$2,'whatsapp',$3,'connected')`,
    [channelConnectionId, w.orgId, account],
  );
  const wroteFrom = over.wroteFrom === undefined ? WROTE_FROM : over.wroteFrom;
  const customerChannelId = newId();
  await pool.query(
    `INSERT INTO customer_channels
       (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
     VALUES ($1,$2,$3,'whatsapp',$4,$5,true)`,
    [customerChannelId, w.orgId, customerId, `contact_${newId()}`, wroteFrom],
  );
  const conversationId = newId();
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, channel_connection_id, customer_channel_id,
        status, current_owner_type)
     VALUES ($1,$2,$3,$4,$5,'open','ai')`,
    [conversationId, w.orgId, customerId, channelConnectionId, customerChannelId],
  );
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
     VALUES ($1,$2,$3,$4,'buffering','1')`,
    [newId(), w.orgId, conversationId, `channel:wa:${account}:${customerId}`],
  );
  await pool.query(
    `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
     VALUES ($1,$2) ON CONFLICT (organization_id) DO NOTHING`,
    [w.orgId, `tenant_${w.orgId}`],
  );
  // The customer wrote a minute ago: the channel's window to answer is open.
  const messageId = newId();
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at,
        sender_snapshot_json)
     VALUES ($1,$2,$3,'incoming','a question about a time', now() - interval '1 minute',
             '{}'::jsonb)`,
    [messageId, `channel:wa:${account}:${customerId}`, `wamid.in.${messageId}`],
  );
  return { conversationId, customerId };
}

/** An answer of the AI that waits for approval, with its text and its proposals. */
async function seedWaiting(w: World, talk: Talk, proposals: HarnessProposal[]): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms,
        result_payload, completed_at)
     VALUES ($1,$2,$3,'manual_assisted','waiting_approval',$4,'http://localhost',30000,
             $5::jsonb, now())`,
    [
      id,
      w.orgId,
      talk.conversationId,
      `hash-${id}`,
      JSON.stringify({ response_text: ANSWER, suggestion_type: "slot", proposals }),
    ],
  );
  return id;
}

/** The test seam's login as a member of the organization; its membership is the author. */
async function seedApprover(w: World, role = "operator"): Promise<string> {
  return (await seedMember(pool, { organizationId: w.orgId, role })).membershipId;
}

function approve(w: World, executionId: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/organizations/${w.orgId}/executions/${executionId}/approve`,
    headers: {
      "x-test-clerk-organization": w.orgId,
      "idempotency-key": `approve-${newId()}`,
    },
  });
}

/** Books an appointment through the module, for a customer of the business or for nobody. */
async function book(
  w: World,
  date: string,
  startTime: string,
  customerId: string | null,
  professionalId = w.professionalId,
): Promise<string> {
  const calendar = w.calendarId;
  if (calendar === null) throw new Error("this business has no calendar to book in by hand");
  const r = await booking.createAppointment({
    organizationId: w.orgId,
    calendarId: calendar,
    serviceId: w.serviceId,
    professionalId,
    customerId,
    customerName: "Typed By Hand",
    date,
    startTime,
    source: "manual",
  });
  expect(r.status).toBe("booked");
  return r.appointment_id!;
}

interface Row {
  id: string;
  status: string;
  cancellation_reason: string | null;
  calendar_id: string;
  service_id: string;
  professional_id: string;
  customer_id: string | null;
  conversation_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  source: string;
  idempotency_key: string | null;
  local_start: string;
  utc_start: string;
}

async function rowOf(id: string): Promise<Row> {
  const r = await pool.query<Row>(
    `SELECT a.id, a.status, a.cancellation_reason, a.calendar_id, a.service_id, a.professional_id,
            a.customer_id, a.conversation_id, a.customer_name, a.customer_phone, a.source,
            a.idempotency_key,
            to_char(a.start_at AT TIME ZONE c.timezone, 'YYYY-MM-DD HH24:MI') AS local_start,
            to_char(a.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS utc_start
       FROM appointments a JOIN calendars c ON c.id = a.calendar_id
      WHERE a.id = $1`,
    [id],
  );
  return r.rows[0]!;
}

/** Everything a write of the agenda may leave behind in an organization, to compare before and after. */
async function written(orgId: string): Promise<string> {
  const tables = [
    `SELECT id, status, start_at, updated_at, idempotency_key FROM appointments WHERE organization_id = $1 ORDER BY id`,
    `SELECT appointment_id, op FROM google_sync_outbox WHERE organization_id = $1 ORDER BY appointment_id, op`,
    `SELECT count(*)::int AS n FROM waitlist_match_outbox WHERE organization_id = $1`,
    `SELECT action, entity_id FROM audit_events WHERE organization_id = $1 ORDER BY id`,
    `SELECT id FROM calendars WHERE organization_id = $1 ORDER BY id`,
    `SELECT id FROM waitlist_entries WHERE organization_id = $1 ORDER BY id`,
  ];
  const out: unknown[] = [];
  for (const statement of tables) out.push((await pool.query(statement, [orgId])).rows);
  return JSON.stringify(out);
}

type Result = Seams.ProposalExecutionResult["results"][number];

async function run(
  w: World,
  talk: Talk,
  proposals: HarnessProposal[],
  over: { author?: Parameters<typeof seams.executeProposals>[0]["author"] } = {},
): Promise<Result[]> {
  const out = await seams.executeProposals({
    organizationId: w.orgId,
    executionId: newId(),
    conversationId: talk.conversationId,
    proposals,
    ...over,
  });
  return out.results;
}

const runOne = async (w: World, talk: Talk, proposal: HarnessProposal): Promise<Result> =>
  (await run(w, talk, [proposal]))[0]!;

/** A full `create-appointment` of this business, as the harness writes one. */
function createFor(
  w: World,
  date: string,
  startTime: string,
  over: Record<string, unknown> = {},
): HarnessProposal {
  return harnessProposal("create-appointment", {
    ...createAppointmentParams({
      // The calendar a model names is never the one booked in.
      calendarId: newId(),
      serviceId: w.serviceId,
      memberId: w.professionalId,
      date,
      startTime,
    }),
    ...over,
  });
}

const moveTo = (appointmentId: string, newDate: string, newStartTime: string) =>
  harnessProposal(
    "reschedule-appointment",
    rescheduleAppointmentParams({ appointmentId, newDate, newStartTime }),
  );

const cancelOf = (appointmentId: string) =>
  harnessProposal("cancel-appointment", cancelAppointmentParams({ appointmentId }));

// ----- A booking -----

describe("a booking with the harness's names", () => {
  it("is made on the business's clock, for the conversation's customer, at the number written from", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const proposal = createFor(w, day(3), "10:00");

    const result = await runOne(w, talk, proposal);
    expect(result).toEqual({
      action: "create-appointment",
      status: "success",
      appointment_id: result.appointment_id,
      idempotency_key: proposal.idempotency_key,
    });
    expect(await rowOf(result.appointment_id!)).toMatchObject({
      status: "scheduled",
      source: "ai",
      calendar_id: w.calendarId,
      service_id: w.serviceId,
      professional_id: w.professionalId,
      customer_id: talk.customerId,
      conversation_id: talk.conversationId,
      customer_name: CARD_NAME,
      customer_phone: WROTE_FROM,
      idempotency_key: proposal.idempotency_key,
      local_start: `${day(3)} 10:00`,
      // Sao Paulo is three hours behind UTC the whole year.
      utc_start: `${day(3)} 13:00`,
    });
  });

  it("never takes the name, the phone or the calendar the model wrote", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    // The model names another business's calendar.
    const result = await runOne(
      w,
      talk,
      createFor(w, day(3), "10:00", { calendar_id: stranger.calendarId }),
    );
    expect(result.status).toBe("success");
    const row = await rowOf(result.appointment_id!);
    expect(row.calendar_id).toBe(w.calendarId);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(WRITTEN_BY_THE_MODEL.customer_name);
    expect(stored).not.toContain(WRITTEN_BY_THE_MODEL.customer_phone);
    // Nor the phone the team typed on the card: the booking's is the one written from.
    expect(stored).not.toContain(CARD_PHONE);
    const theirs = await pool.query(`SELECT 1 FROM appointments WHERE organization_id = $1`, [
      stranger.orgId,
    ]);
    expect(theirs.rows).toEqual([]);
  });

  it("a conversation with no number written from books with no phone, never another one", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w, { wroteFrom: null });
    const result = await runOne(w, talk, createFor(w, day(3), "10:00"));
    expect(result.status).toBe("success");
    expect((await rowOf(result.appointment_id!)).customer_phone).toBeNull();
  });

  it("is made with each optional name left out; with no professional named, for anyone available", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    let hour = 9;
    for (const left of optionalSubsets("create-appointment")) {
      const time = `${String(hour++).padStart(2, "0")}:00`;
      const full = createFor(w, day(3), time);
      const result = await runOne(
        w,
        talk,
        harnessProposal("create-appointment", without(full.params, left)),
      );
      expect(result.status, left.join()).toBe("success");
      const row = await rowOf(result.appointment_id!);
      expect(row, left.join()).toMatchObject({
        customer_id: talk.customerId,
        customer_phone: WROTE_FROM,
        local_start: `${day(3)} ${time}`,
      });
      if (left.includes("member_id")) {
        expect([w.professionalId, w.otherProfessionalId]).toContain(row.professional_id);
      } else {
        expect(row.professional_id).toBe(w.professionalId);
      }
    }
  });

  it("reads the day and the time on the clock of a business in another time zone", async () => {
    // Manaus is four hours behind UTC the whole year.
    const w = await newWorld({ timezone: "America/Manaus" });
    const talk = await seedTalk(w);
    const result = await runOne(w, talk, createFor(w, day(3), "10:00"));
    expect(result.status).toBe("success");
    expect(await rowOf(result.appointment_id!)).toMatchObject({
      local_start: `${day(3)} 10:00`,
      utc_start: `${day(3)} 14:00`,
    });
  });

  it("the names taken before the harness's still book, and both ways of saying the slot must agree", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const before = harnessProposal("create-appointment", {
      service_id: w.serviceId,
      professional_id: w.professionalId,
      start_at: `${day(3)}T13:00:00Z`,
    });
    const booked = await runOne(w, talk, before);
    expect(booked.status).toBe("success");
    expect((await rowOf(booked.appointment_id!)).local_start).toBe(`${day(3)} 10:00`);

    // 14:00 UTC is 11:00 in Sao Paulo: the same slot said twice.
    const same = await runOne(
      w,
      talk,
      createFor(w, day(3), "11:00", { start_at: `${day(3)}T14:00:00Z` }),
    );
    expect(same.status).toBe("success");

    // 15:00 UTC is 12:00 there, and the proposal also says 14:00: two slots.
    const snapshot = await written(w.orgId);
    const two = await runOne(
      w,
      talk,
      createFor(w, day(3), "14:00", { start_at: `${day(3)}T15:00:00Z` }),
    );
    expect(two).toMatchObject({ status: "error", reason: "time_unknown" });
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("makes the calendar of a business that has none, on the organization's own clock", async () => {
    const w = await newWorld({ timezone: "America/Manaus", calendar: false });
    const talk = await seedTalk(w);
    const result = await runOne(w, talk, createFor(w, day(3), "10:00"));
    expect(result.status).toBe("success");
    const calendars = await pool.query<{ timezone: string }>(
      `SELECT timezone FROM calendars WHERE organization_id = $1`,
      [w.orgId],
    );
    expect(calendars.rows).toEqual([{ timezone: "America/Manaus" }]);
    expect((await rowOf(result.appointment_id!)).utc_start).toBe(`${day(3)} 14:00`);
  });

  it("a slot somebody took and a slot nobody offers are refused, each by its name", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await book(w, day(3), "10:00", null);
    const snapshot = await written(w.orgId);

    expect(await runOne(w, talk, createFor(w, day(3), "10:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "slot_taken",
    });
    // Nobody works at 06:00.
    expect(await runOne(w, talk, createFor(w, day(3), "06:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "slot_not_offered",
    });
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("the same proposal again answers the same appointment and writes nothing", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const proposal = createFor(w, day(3), "10:00");
    const first = await runOne(w, talk, proposal);
    expect(first.status).toBe("success");
    const snapshot = await written(w.orgId);

    const again = await runOne(w, talk, proposal);
    expect(again).toEqual(first);
    // Also when the first answer is no longer remembered beside the database.
    const { getRedis } = await import("@/lib/redis.js");
    await getRedis().flushdb();
    expect(await runOne(w, talk, proposal)).toEqual(first);
    expect(await written(w.orgId)).toBe(snapshot);
  });
});

// ----- What is not understood -----

describe("an action that is not understood books nothing", () => {
  it("a service that is no id, unknown, turned off or another business's: the same answer", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    const off = newId();
    await pool.query(
      `INSERT INTO services (id, organization_id, name, duration_minutes, currency, is_active)
       VALUES ($1,$2,'Turned Off',60,'BRL',false)`,
      [off, w.orgId],
    );
    const snapshot = [await written(w.orgId), await written(stranger.orgId)];

    const answers = [];
    for (const service of ["the usual one", newId(), off, stranger.serviceId]) {
      const result = await runOne(w, talk, createFor(w, day(3), "10:00", { service_id: service }));
      answers.push({ ...result, idempotency_key: "" });
    }
    expect(answers[0]).toEqual({
      action: "create-appointment",
      status: "error",
      reason: "service_unknown",
      idempotency_key: "",
    });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect([await written(w.orgId), await written(stranger.orgId)]).toEqual(snapshot);
  });

  it("a professional that is no id, unknown, turned off or another business's: never anyone available instead", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    const off = await seedProfessional(w.orgId, w.serviceId, "Turned Off");
    await pool.query(`UPDATE professionals SET is_active = false WHERE id = $1`, [off]);
    const snapshot = [await written(w.orgId), await written(stranger.orgId)];

    for (const member of ["A Name", newId(), off, stranger.professionalId]) {
      const result = await runOne(w, talk, createFor(w, day(3), "10:00", { member_id: member }));
      expect(result, String(member)).toMatchObject({
        status: "error",
        reason: "professional_unknown",
      });
    }
    expect([await written(w.orgId), await written(stranger.orgId)]).toEqual(snapshot);
  });

  it("a day or a time in a form not read here", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const snapshot = await written(w.orgId);
    const badly: Array<Record<string, unknown>> = [
      { date: "tomorrow" },
      { date: `${day(3)}T10:00:00Z` },
      { date: "2027-02-30" },
      { start_time: "10h" },
      { start_time: "10:00:00" },
      { start_time: "25:00" },
      { date: undefined },
      { start_time: undefined },
      { date: undefined, start_time: undefined, start_at: "tomorrow" },
      { date: undefined, start_time: undefined, start_at: `${day(3)} 13:00` },
    ];
    for (const over of badly) {
      const result = await runOne(w, talk, createFor(w, day(3), "10:00", over));
      expect(result, JSON.stringify(over)).toMatchObject({
        status: "error",
        reason: "time_unknown",
      });
    }
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("a slot that has already started is refused, to book and to move", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const snapshot = await written(w.orgId);

    expect(await runOne(w, talk, createFor(w, day(-2), "10:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "time_past",
    });
    expect(await runOne(w, talk, moveTo(mine, day(-2), "10:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "time_past",
    });
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("a conversation that is not the business's", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const theirs = await seedTalk(stranger);
    const snapshot = [await written(w.orgId), await written(stranger.orgId)];
    // This business's own service, asked for in another business's conversation.
    const result = await runOne(w, theirs, createFor(w, day(3), "10:00"));
    expect(result).toMatchObject({ status: "error", reason: "conversation_unknown" });
    expect([await written(w.orgId), await written(stranger.orgId)]).toEqual(snapshot);
  });

  it("stops every other action of the same answer: nothing is cancelled when the booking is not understood", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const snapshot = await written(w.orgId);

    const results = await run(w, talk, [
      cancelOf(mine),
      createFor(w, day(4), "10:00", { service_id: "another service" }),
    ]);
    expect(results.map((r) => [r.action, r.status, r.reason])).toEqual([
      ["cancel-appointment", "error", "not_run"],
      ["create-appointment", "error", "service_unknown"],
    ]);
    expect(actions.approvalHold(results)).toEqual({
      action: "create-appointment",
      reason: "not_possible",
      partial: false,
    });
    expect(await written(w.orgId)).toBe(snapshot);
    expect((await rowOf(mine)).status).toBe("scheduled");
  });
});

// ----- A move -----

describe("a move with the harness's names", () => {
  it("books the new day and time and cancels the old appointment, with the customer it had", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const first = await runOne(w, talk, createFor(w, day(3), "10:00"));
    const proposal = moveTo(first.appointment_id!, day(4), "15:00");

    const moved = await runOne(w, talk, proposal);
    expect(moved).toMatchObject({ action: "reschedule-appointment", status: "success" });
    expect(moved.appointment_id).not.toBe(first.appointment_id);
    expect(await rowOf(first.appointment_id!)).toMatchObject({
      status: "cancelled",
      cancellation_reason: "rescheduled",
    });
    expect(await rowOf(moved.appointment_id!)).toMatchObject({
      status: "scheduled",
      service_id: w.serviceId,
      professional_id: w.professionalId,
      customer_id: talk.customerId,
      customer_phone: WROTE_FROM,
      local_start: `${day(4)} 15:00`,
      idempotency_key: proposal.idempotency_key,
    });
  });

  it("the same proposal again answers the appointment it made and writes nothing", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const proposal = moveTo(mine, day(4), "15:00");
    const first = await runOne(w, talk, proposal);
    expect(first.status).toBe("success");
    const snapshot = await written(w.orgId);

    expect(await runOne(w, talk, proposal)).toEqual(first);
    expect(await written(w.orgId)).toBe(snapshot);
    const mineNow = await pool.query(
      `SELECT 1 FROM appointments WHERE organization_id = $1 AND status = 'scheduled'`,
      [w.orgId],
    );
    expect(mineNow.rows).toHaveLength(1);
  });

  it("two of the same proposal at the same instant move the appointment once", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const proposal = moveTo(mine, day(4), "15:00");

    const [a, b] = await Promise.all([runOne(w, talk, proposal), runOne(w, talk, proposal)]);
    expect([a.status, b.status]).toEqual(["success", "success"]);
    expect(a.appointment_id).toBe(b.appointment_id);
    const open = await pool.query(
      `SELECT id FROM appointments WHERE organization_id = $1 AND status = 'scheduled'`,
      [w.orgId],
    );
    expect(open.rows).toEqual([{ id: a.appointment_id }]);
  });

  it("another move of the appointment already moved is refused: it is closed", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    expect((await runOne(w, talk, moveTo(mine, day(4), "15:00"))).status).toBe("success");
    const snapshot = await written(w.orgId);
    expect(await runOne(w, talk, moveTo(mine, day(5), "09:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "appointment_closed",
    });
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("without a name the harness requires nothing moves", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const snapshot = await written(w.orgId);
    const full = moveTo(mine, day(4), "15:00");
    const answers: Record<string, string | undefined> = {};
    for (const name of ["appointment_id", "new_date", "new_start_time"]) {
      const result = await runOne(
        w,
        talk,
        harnessProposal("reschedule-appointment", without(full.params, [name])),
      );
      expect(result.status).toBe("error");
      answers[name] = result.reason;
    }
    expect(answers).toEqual({
      appointment_id: "appointment_unknown",
      new_date: "time_unknown",
      new_start_time: "time_unknown",
    });
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("a new slot somebody took leaves the appointment where it was", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    await book(w, day(4), "15:00", null);
    const snapshot = await written(w.orgId);
    expect(await runOne(w, talk, moveTo(mine, day(4), "15:00"))).toMatchObject({
      status: "slot_conflict",
      reason: "slot_taken",
    });
    expect(await written(w.orgId)).toBe(snapshot);
  });
});

// ----- The record of who approved -----

describe("with who approved named, a move leaves its record", () => {
  it("the trail says which appointment replaced which, with ids and codes only", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const approver = await seedApprover(w);
    const author = { kind: "user", userId: approver } as const;
    const mine = await book(w, day(3), "10:00", talk.customerId);

    const [moved] = await run(w, talk, [moveTo(mine, day(4), "15:00")], { author });
    expect(moved!.status).toBe("success");

    const events = await pool.query<{
      action: string;
      entity_id: string;
      actor_type: string;
      actor_id: string | null;
      after_json: Record<string, unknown>;
    }>(
      `SELECT action, entity_id, actor_type, actor_id, after_json FROM audit_events
        WHERE organization_id = $1 AND entity_type = 'appointment' ORDER BY action`,
      [w.orgId],
    );
    expect(events.rows).toEqual([
      {
        action: "appointment.created",
        entity_id: moved!.appointment_id,
        actor_type: "user",
        actor_id: approver,
        after_json: {
          calendar_id: w.calendarId,
          service_id: w.serviceId,
          professional_id: w.professionalId,
          customer_id: talk.customerId,
          source: "manual",
          replaces: mine,
        },
      },
      {
        action: "appointment.rescheduled",
        entity_id: mine,
        actor_type: "user",
        actor_id: approver,
        after_json: { status: "cancelled", replaced_by: moved!.appointment_id },
      },
    ]);

    const { findRecordedReplacement } = await import("@/modules/agenda/repository.js");
    const { getDb } = await import("@/db/client.js");
    expect(await findRecordedReplacement(getDb(), w.orgId, mine)).toBe(moved!.appointment_id);
  });

  it("a booking and a cancel are recorded too; with nobody named, nothing is", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const approver = await seedApprover(w);
    const author = { kind: "user", userId: approver } as const;
    const trail = async () =>
      (
        await pool.query<{ action: string; actor_id: string | null }>(
          `SELECT action, actor_id FROM audit_events
            WHERE organization_id = $1 AND entity_type = 'appointment' ORDER BY id`,
          [w.orgId],
        )
      ).rows;

    const silent = await runOne(w, talk, createFor(w, day(3), "09:00"));
    expect(silent.status).toBe("success");
    expect(await trail()).toEqual([]);

    const [booked] = await run(w, talk, [createFor(w, day(3), "10:00")], { author });
    await run(w, talk, [cancelOf(booked!.appointment_id!)], { author });
    expect(await trail()).toEqual([
      { action: "appointment.created", actor_id: approver },
      { action: "appointment.cancelled", actor_id: approver },
    ]);
  });
});

// ----- A cancel -----

describe("a cancel with the harness's names", () => {
  it("cancels the customer's appointment, with and without a reason, and never stores the reason", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    let n = 3;
    for (const left of optionalSubsets("cancel-appointment")) {
      const mine = await book(w, day(n++), "10:00", talk.customerId);
      const result = await runOne(
        w,
        talk,
        harnessProposal("cancel-appointment", without(cancelOf(mine).params, left)),
      );
      expect(result.status, left.join()).toBe("success");
      expect(await rowOf(mine), left.join()).toMatchObject({
        status: "cancelled",
        cancellation_reason: "ai_cancelled",
      });
    }
  });

  it("the same cancel again is a success that writes nothing", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const proposal = cancelOf(mine);
    expect((await runOne(w, talk, proposal)).status).toBe("success");
    const snapshot = await written(w.orgId);
    expect((await runOne(w, talk, proposal)).status).toBe("success");
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("an appointment that was moved is not cancelled by its old id: the one that replaced it stands", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const moved = await runOne(w, talk, moveTo(mine, day(4), "15:00"));
    const snapshot = await written(w.orgId);

    expect(await runOne(w, talk, cancelOf(mine))).toMatchObject({
      status: "slot_conflict",
      reason: "appointment_closed",
    });
    expect(await written(w.orgId)).toBe(snapshot);
    expect((await rowOf(moved.appointment_id!)).status).toBe("scheduled");
  });

  it("an appointment that is over is refused", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    for (const status of ["completed", "no_show"]) {
      const mine = await book(w, day(status === "completed" ? 3 : 4), "10:00", talk.customerId);
      await pool.query(`UPDATE appointments SET status = $1 WHERE id = $2`, [status, mine]);
      const snapshot = await written(w.orgId);
      expect(await runOne(w, talk, cancelOf(mine)), status).toMatchObject({
        status: "slot_conflict",
        reason: "appointment_closed",
      });
      expect(await written(w.orgId)).toBe(snapshot);
    }
  });
});

// ----- Whose appointment -----

describe("an appointment that is not this customer's is never reached", () => {
  it("another business's, another customer's, nobody's and none at all answer the same, and nothing is written", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    const neighbour = await seedTalk(w, { name: "Another Customer", wroteFrom: "+5500000000022" });
    const strangerTalk = await seedTalk(stranger);

    const ids = {
      anotherBusiness: await book(stranger, day(3), "10:00", strangerTalk.customerId),
      anotherCustomer: await book(w, day(3), "10:00", neighbour.customerId),
      nobody: await book(w, day(3), "11:00", null),
      none: newId(),
    };
    const snapshot = [await written(w.orgId), await written(stranger.orgId)];

    for (const make of [cancelOf, (id: string) => moveTo(id, day(5), "15:00")]) {
      const answers = [];
      for (const [whose, id] of Object.entries(ids)) {
        const result = await runOne(w, talk, make(id));
        expect(result, whose).toMatchObject({ status: "error", reason: "appointment_unknown" });
        answers.push({ ...result, idempotency_key: "" });
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
    }
    expect([await written(w.orgId), await written(stranger.orgId)]).toEqual(snapshot);
    for (const id of [ids.anotherBusiness, ids.anotherCustomer, ids.nobody]) {
      expect((await rowOf(id)).status).toBe("scheduled");
    }
  });
});

// ----- In words -----

describe("the actions of an answer in words", () => {
  it("a booking, a move and a cancel say the service, the professional, the day and the time", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const service = {
      id: w.serviceId,
      name: "Example Service",
      duration_minutes: 60,
      price_cents: 12050,
      currency: "BRL",
    };
    const first = { id: w.professionalId, name: "First Professional" };

    const words = await actions.describeAgendaActions({
      organizationId: w.orgId,
      conversationId: talk.conversationId,
      proposals: [
        createFor(w, day(4), "09:00", { member_id: w.otherProfessionalId }),
        harnessProposal(
          "create-appointment",
          without(createFor(w, day(4), "11:00").params, ["member_id"]),
        ),
        moveTo(mine, day(5), "15:00"),
        cancelOf(mine),
        { action: "send-message", params: { text: ANSWER }, idempotency_key: "k" },
      ],
    });
    expect(words).toEqual([
      {
        type: "book",
        runnable: true,
        problem: null,
        service,
        professional: { id: w.otherProfessionalId, name: "Second Professional" },
        date: day(4),
        start_time: "09:00",
        appointment: null,
      },
      {
        type: "book",
        runnable: true,
        problem: null,
        service,
        professional: null,
        date: day(4),
        start_time: "11:00",
        appointment: null,
      },
      {
        type: "move",
        runnable: true,
        problem: null,
        service,
        professional: first,
        date: day(5),
        start_time: "15:00",
        appointment: { id: mine, date: day(3), start_time: "10:00", professional: first },
      },
      {
        type: "cancel",
        runnable: true,
        problem: null,
        service,
        professional: first,
        date: null,
        start_time: null,
        appointment: { id: mine, date: day(3), start_time: "10:00", professional: first },
      },
    ]);
  });

  it("say why an action cannot be made, and that is what the seam then answers", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    const strangerTalk = await seedTalk(stranger);
    const theirs = await book(stranger, day(3), "10:00", strangerTalk.customerId);
    const proposals = [
      createFor(w, day(3), "10:00", { service_id: stranger.serviceId }),
      createFor(w, day(3), "10:00", { member_id: stranger.professionalId }),
      createFor(w, day(3), "ten"),
      createFor(w, day(-2), "10:00"),
      moveTo(theirs, day(4), "15:00"),
      cancelOf(theirs),
    ];
    const words = await actions.describeAgendaActions({
      organizationId: w.orgId,
      conversationId: talk.conversationId,
      proposals,
    });
    expect(words.map((action) => [action.type, action.runnable, action.problem])).toEqual([
      ["book", false, "service_unknown"],
      ["book", false, "professional_unknown"],
      ["book", false, "time_unknown"],
      ["book", false, "time_past"],
      ["move", false, "appointment_unknown"],
      ["cancel", false, "appointment_unknown"],
    ]);
    for (const action of words) {
      expect(action).toMatchObject({ service: null, professional: null, appointment: null });
    }
    for (const [index, proposal] of proposals.entries()) {
      expect((await runOne(w, talk, proposal)).reason).toBe(words[index]!.problem);
    }
  });

  it("never carry the customer, a phone or what the model wrote, and reading writes nothing", async () => {
    const w = await newWorld({ calendar: false });
    const talk = await seedTalk(w);
    const snapshot = await written(w.orgId);
    const words = JSON.stringify(
      await actions.describeAgendaActions({
        organizationId: w.orgId,
        conversationId: talk.conversationId,
        proposals: [createFor(w, day(3), "10:00")],
      }),
    );
    expect(JSON.parse(words)[0]).toMatchObject({ type: "book", runnable: true, date: day(3) });
    for (const text of [
      CARD_NAME,
      CARD_PHONE,
      WROTE_FROM,
      WRITTEN_BY_THE_MODEL.customer_name,
      WRITTEN_BY_THE_MODEL.customer_phone,
      talk.customerId,
    ]) {
      expect(words).not.toContain(text);
    }
    // Reading makes no calendar for a business that has none.
    expect(await written(w.orgId)).toBe(snapshot);
  });

  it("an action already made by this proposal can be made again: it is a repeat", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const proposal = moveTo(mine, day(4), "15:00");
    const moved = await runOne(w, talk, proposal);
    expect(moved.status).toBe("success");

    const [words] = await actions.describeAgendaActions({
      organizationId: w.orgId,
      conversationId: talk.conversationId,
      proposals: [proposal],
    });
    expect(words).toMatchObject({
      type: "move",
      runnable: true,
      problem: null,
      date: day(4),
      start_time: "15:00",
      appointment: { id: mine, date: day(3), start_time: "10:00" },
    });
  });
});

// ----- The approval, over HTTP -----

describe("POST …/executions/:id/approve with an action of the agenda", () => {
  const statusOf = async (executionId: string) =>
    (
      await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
        executionId,
      ])
    ).rows[0]!.status;
  const appointmentsOf = async (orgId: string) =>
    (
      await pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM appointments WHERE organization_id = $1 ORDER BY id`,
        [orgId],
      )
    ).rows;

  it("a booking with the harness's names is booked, by the approver, and the answer is sent once", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const approver = await seedApprover(w);
    const executionId = await seedWaiting(w, talk, [createFor(w, day(3), "10:00")]);

    const res = await approve(w, executionId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id: executionId, status: "done" });

    const booked = await appointmentsOf(w.orgId);
    expect(booked).toHaveLength(1);
    expect(await rowOf(booked[0]!.id)).toMatchObject({
      status: "scheduled",
      source: "ai",
      customer_id: talk.customerId,
      customer_phone: WROTE_FROM,
      local_start: `${day(3)} 10:00`,
    });
    const created = await pool.query<{ actor_type: string; actor_id: string | null }>(
      `SELECT actor_type, actor_id FROM audit_events
        WHERE organization_id = $1 AND action = 'appointment.created'`,
      [w.orgId],
    );
    expect(created.rows).toEqual([{ actor_type: "user", actor_id: approver }]);

    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(await statusOf(executionId)).toBe("done");
  });

  it.each([
    [
      "a service the business does not have",
      { service_id: "0190d1a0-0000-7000-8000-00000000dead" },
    ],
    ["a professional that is no id", { member_id: "whoever is free" }],
    ["a day that is no date", { date: "next tuesday" }],
    ["no time at all", { start_time: undefined }],
  ])("%s: 409, nothing booked, nothing sent, the answer still waits", async (_what, over) => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await seedApprover(w);
    const executionId = await seedWaiting(w, talk, [createFor(w, day(3), "10:00", over)]);
    const snapshot = await written(w.orgId);

    const res = await approve(w, executionId);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "APPROVAL_ACTION_FAILED",
      details: { approval_id: executionId, action: "book", reason: "not_possible", partial: false },
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(await written(w.orgId)).toBe(snapshot);
    expect(await statusOf(executionId)).toBe("waiting_approval");
    const sent = await pool.query(
      `SELECT 1 FROM message_records WHERE direction = 'outgoing' AND conversation_key LIKE $1`,
      [`%${talk.customerId}`],
    );
    expect(sent.rows).toEqual([]);
  });

  it("a slot taken between the proposal and the approval: 409 by its name, nothing sent", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await seedApprover(w);
    const executionId = await seedWaiting(w, talk, [createFor(w, day(3), "10:00")]);
    await book(w, day(3), "10:00", null);

    const res = await approve(w, executionId);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "APPROVAL_ACTION_FAILED",
      details: { action: "book", reason: "slot_taken", partial: false },
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(await statusOf(executionId)).toBe("waiting_approval");
    expect(await appointmentsOf(w.orgId)).toHaveLength(1);
  });

  it("another business's appointment: 409, and that business is untouched", async () => {
    const w = await newWorld();
    const stranger = await newWorld();
    const talk = await seedTalk(w);
    const strangerTalk = await seedTalk(stranger);
    await seedApprover(w);
    const theirs = await book(stranger, day(3), "10:00", strangerTalk.customerId);
    const snapshot = await written(stranger.orgId);

    for (const proposal of [cancelOf(theirs), moveTo(theirs, day(4), "15:00")]) {
      const executionId = await seedWaiting(w, talk, [proposal]);
      const res = await approve(w, executionId);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.details).toMatchObject({ reason: "not_possible" });
      expect(await statusOf(executionId)).toBe("waiting_approval");
    }
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(await written(stranger.orgId)).toBe(snapshot);
    expect((await rowOf(theirs)).status).toBe("scheduled");
  });

  it("an approved move is read back: the old appointment says which one replaced it", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await seedApprover(w, "owner");
    const mine = await book(w, day(3), "10:00", talk.customerId);
    const executionId = await seedWaiting(w, talk, [moveTo(mine, day(4), "15:00")]);

    const res = await approve(w, executionId);
    expect(res.statusCode, res.body).toBe(200);
    expect(mockSendMessage).toHaveBeenCalledTimes(1);

    const open = (await appointmentsOf(w.orgId)).filter((a) => a.status === "scheduled");
    expect(open).toHaveLength(1);
    const old = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${w.orgId}/agenda/appointments/${mine}`,
      headers: { "x-test-clerk-organization": w.orgId },
    });
    expect(old.statusCode, old.body).toBe(200);
    expect(old.json()).toMatchObject({ id: mine, status: "cancelled", replaced_by: open[0]!.id });
  });

  it("the same answer approved again books and sends nothing more", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await seedApprover(w);
    const executionId = await seedWaiting(w, talk, [createFor(w, day(3), "10:00")]);
    expect((await approve(w, executionId)).statusCode).toBe(200);
    const snapshot = await written(w.orgId);

    const again = await approve(w, executionId);
    expect(again.statusCode, again.body).toBe(409);
    expect(await written(w.orgId)).toBe(snapshot);
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it("no audit event and no log line carries a name, a phone or what the model wrote", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await seedApprover(w);
    logLines.length = 0;
    const made = await seedWaiting(w, talk, [createFor(w, day(3), "10:00")]);
    const refused = await seedWaiting(w, talk, [
      createFor(w, day(3), "11:00", { service_id: "a service written by the model" }),
    ]);
    expect((await approve(w, made)).statusCode).toBe(200);
    expect((await approve(w, refused)).statusCode).toBe(409);

    const trail = JSON.stringify(
      (await pool.query(`SELECT t::text FROM audit_events t WHERE organization_id = $1`, [w.orgId]))
        .rows,
    );
    expect(logLines.length).toBeGreaterThan(0);
    const logged = logLines.join("\n");
    for (const text of [
      CARD_NAME,
      CARD_PHONE,
      WROTE_FROM,
      WROTE_FROM.slice(1),
      WRITTEN_BY_THE_MODEL.customer_name,
      WRITTEN_BY_THE_MODEL.customer_phone,
      "a service written by the model",
      ANSWER,
    ]) {
      expect(trail, text).not.toContain(text);
      expect(logged, text).not.toContain(text);
    }
  });
});
