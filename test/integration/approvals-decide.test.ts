/**
 * Integration test — deciding an answer the AI prepared (approve, edit,
 * reject), against Postgres and Redis: the rules (src/modules/approvals/
 * decide.ts), over the older routes by execution through the real server and
 * through the three lines of the approvals' table.
 *
 * What must hold, and is raced here against a real database:
 *
 *  - a customer never receives the same answer twice: two approvals at the
 *    same instant, six at once, the same request repeated, a request that
 *    dies between the sending and its record, a gateway that does not answer
 *    and a second press, an edit after a sending with no known end;
 *  - a customer never receives an answer nobody approved: the roles, another
 *    business, an answer that expired, a conversation the team took;
 *  - a customer is never told that something was booked when it was not: a
 *    slot taken, half an answer made, a message that cannot go;
 *  - whoever decides saw the customer's last message;
 *  - what is recorded is what happened: who decided, by an id; no text, name,
 *    phone or login id in the audit trail, in an answer of a write or in a
 *    log line.
 *
 * The gateway is replaced by one that behaves as the real one was read to:
 * it keeps the key of a message only once the message is accepted, answers a
 * repeat of the same key and text with what it answered first and delivers
 * nothing more, and refuses the same key with another text. What it
 * delivered is what the customer received.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/approvals-decide.test.ts
 */
import { vi } from "vitest";

type GatewayAnswer =
  | { status: "sent"; channel: string; message_id: string; provider_message_id: string }
  | { status: "error"; code: string; message: string };
/** What the gateway does with one request it would otherwise accept. */
type Step = (accept: () => GatewayAnswer) => Promise<GatewayAnswer> | GatewayAnswer;

const gateway = vi.hoisted(() => {
  const state = {
    /** Every request that reached the gateway. */
    calls: [] as Array<{ to: string; text: string; key: string }>,
    /** What the customer received. */
    delivered: [] as Array<{ to: string; text: string; key: string }>,
    /** The keys of the messages it accepted, with their text and its answer. */
    kept: new Map<string, { text: string; answer: unknown }>(),
    /** What it does with the next requests, in order; then it accepts. */
    script: [] as unknown[],
    n: 0,
  };
  const send = async (input: {
    body: { to: string; content: { body: string } };
    idempotencyKey: string;
  }) => {
    const call = { to: input.body.to, text: input.body.content.body, key: input.idempotencyKey };
    state.calls.push(call);
    const known = state.kept.get(call.key);
    if (known) {
      if (known.text === call.text) return known.answer;
      return { status: "error", code: "IDEMPOTENCY_CONFLICT", message: "key reused" };
    }
    const accept = () => {
      state.n++;
      const answer = {
        status: "sent",
        channel: "whatsapp",
        message_id: `msg_test_${state.n}`,
        provider_message_id: `wamid.test.${state.n}`,
      };
      state.kept.set(call.key, { text: call.text, answer });
      state.delivered.push(call);
      return answer;
    };
    const step = state.script.shift() as ((accept: () => unknown) => unknown) | undefined;
    if (step) return step(accept);
    // The key is kept only when the request ends: two requests with the same
    // key that overlap are both delivered.
    await new Promise((resolve) => setTimeout(resolve, 15));
    return accept();
  };
  return { state, send };
});
vi.mock("@/modules/channels/metaapi/client.js", () => ({ sendMessage: gateway.send }));

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

import type * as Booking from "@/modules/calendar/booking.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

import {
  cancelAppointmentParams,
  createAppointmentParams,
  harnessProposal,
  type HarnessProposal,
} from "../fixtures/harness-agenda-proposals.js";
import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

/** Texts, names and numbers of the cases: none may reach a log line or an audit event. */
const CARD_NAME = "Customer Of The Card";
const CARD_PHONE = "+5500000000077";
const WROTE_FROM = "+5500000000011";
const ANSWER = "Your appointment is booked for tomorrow.";
const EDITED = "We open at nine. See you then.";
const CUSTOMER_SAID = "Can I come on saturday morning?";
const CUSTOMER_SAID_AGAIN = "Actually, make it sunday.";
const REJECT_DETAIL = "the tone is off for this place";
const PRIVATE_WORDS = [
  CARD_NAME,
  CARD_PHONE,
  WROTE_FROM,
  ANSWER,
  EDITED,
  CUSTOMER_SAID,
  CUSTOMER_SAID_AGAIN,
];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let booking: typeof Booking;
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
  process.env.LOG_LEVEL = "trace";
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
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write(line: string) {
      logLines.push(line);
    },
  };
  booking = await import("@/modules/calendar/booking.js");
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
  gateway.state.calls.length = 0;
  gateway.state.delivered.length = 0;
  gateway.state.kept.clear();
  gateway.state.script.length = 0;
});

// ----- The gateway's behaviours -----

const script = (...steps: Step[]) => gateway.state.script.push(...steps);
const failure = (code: string): GatewayAnswer => ({ status: "error", code, message: "test" });
/** The gateway never answers: the server's own time limit ends the request. Nothing was delivered. */
const silent: Step = () => failure("UNKNOWN");
/** The message is delivered, and the gateway's answer never arrives. */
const deliveredThenSilent: Step = (accept) => {
  accept();
  return failure("UNKNOWN");
};
const answers =
  (code: string): Step =>
  () =>
    failure(code);

/** Holds the request inside the gateway until `open()`; `entered` resolves when it got there. */
function gate(): { step: Step; entered: Promise<void>; open: () => void } {
  let open!: () => void;
  let enter!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const entered = new Promise<void>((resolve) => (enter = resolve));
  return {
    step: async (accept) => {
      enter();
      await opened;
      return accept();
    },
    entered,
    open,
  };
}

/**
 * The message is delivered, and then the connection that holds the answer's
 * lock is cut: the request dies between the sending and its record, as a
 * process that crashed there.
 */
const deliveredThenTheRequestDies: Step = async (accept) => {
  const answer = accept();
  await pool.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND state = 'idle in transaction'`,
  );
  return answer;
};

// ----- Fixtures -----

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function day(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

async function newWorld(): Promise<World> {
  const orgId = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [orgId],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services
       (id, organization_id, name, duration_minutes, price_amount, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Example Service',60,'120.50',1,'BRL',true)`,
    [serviceId, orgId],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone)
     VALUES ($1,$2,'Main','America/Sao_Paulo')`,
    [calendarId, orgId],
  );
  const professionalId = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,'First Professional','provider',true,true)`,
    [professionalId, orgId],
  );
  await pool.query(
    `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
     VALUES ($1,$2,$3,$4)`,
    [newId(), orgId, professionalId, serviceId],
  );
  for (let dow = 0; dow <= 6; dow++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,'08:00','20:00')`,
      [newId(), orgId, professionalId, dow],
    );
  }
  await pool.query(
    `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
     VALUES ($1,$2)`,
    [orgId, `tenant_${orgId}`],
  );
  return { orgId, calendarId, serviceId, professionalId };
}

interface Talk {
  conversationId: string;
  customerId: string;
  conversationKey: string;
  channelConnectionId: string;
}

/**
 * A customer that wrote to the business on WhatsApp and its conversation,
 * owned by the AI: the card has a name and a phone the team typed, the
 * channel the number the messages came from.
 */
async function seedTalk(
  w: World,
  over: { cardPhone?: string | null; wroteFrom?: string | null; owner?: string } = {},
): Promise<Talk> {
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone) VALUES ($1,$2,$3,$4)`,
    [customerId, w.orgId, CARD_NAME, over.cardPhone === undefined ? CARD_PHONE : over.cardPhone],
  );
  const account = `wa_account_${newId()}`;
  const channelConnectionId = newId();
  await pool.query(
    `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
     VALUES ($1,$2,'whatsapp',$3,'connected')`,
    [channelConnectionId, w.orgId, account],
  );
  const customerChannelId = newId();
  await pool.query(
    `INSERT INTO customer_channels
       (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
     VALUES ($1,$2,$3,'whatsapp',$4,$5,true)`,
    [
      customerChannelId,
      w.orgId,
      customerId,
      `contact_${newId()}`,
      over.wroteFrom === undefined ? WROTE_FROM : over.wroteFrom,
    ],
  );
  const conversationId = newId();
  const owner = over.owner ?? "ai";
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, channel_connection_id, customer_channel_id,
        status, current_owner_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      conversationId,
      w.orgId,
      customerId,
      channelConnectionId,
      customerChannelId,
      owner === "ai" ? "open" : "waiting_human",
      owner,
    ],
  );
  const conversationKey = `channel:wa:${account}:${customerId}`;
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
     VALUES ($1,$2,$3,$4,'processing','1')`,
    [newId(), w.orgId, conversationId, conversationKey],
  );
  return { conversationId, customerId, conversationKey, channelConnectionId };
}

/** A message of the customer, recorded now and stamped by the channel `agoSeconds` ago. */
async function customerWrote(talk: Talk, text = CUSTOMER_SAID, agoSeconds = 60): Promise<string> {
  await sleep(3); // the next id is recorded after the one before
  const id = newId();
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at,
        sender_snapshot_json)
     VALUES ($1,$2,$3,'incoming',$4, now() - make_interval(secs => $5), '{}'::jsonb)`,
    [id, talk.conversationKey, `wamid.in.${id}`, text, agoSeconds],
  );
  return id;
}

/** An answer that waits for approval, holding its conversation, since `waitingSeconds` ago. */
async function seedWaiting(
  w: World,
  talk: Talk,
  over: { proposals?: HarnessProposal[]; text?: string; waitingSeconds?: number } = {},
): Promise<string> {
  const id = newId();
  const proposals = over.proposals ?? [];
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms,
        result_payload, dispatched_at, completed_at)
     VALUES ($1,$2,$3,'manual_assisted','waiting_approval',$4,'http://localhost',30000,
             $5::jsonb, now() - make_interval(secs => $6 + 5), now() - make_interval(secs => $6))`,
    [
      id,
      w.orgId,
      talk.conversationId,
      `hash-${id}`,
      JSON.stringify({
        response_text: over.text ?? ANSWER,
        suggestion_type: proposals.length > 0 ? "slot" : "reply",
        proposals,
      }),
      over.waitingSeconds ?? 30,
    ],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
    [id, talk.conversationId],
  );
  return id;
}

/** A talk with one message of the customer and an answer waiting. */
async function seedCase(
  over: Parameters<typeof seedWaiting>[2] & Parameters<typeof seedTalk>[1] = {},
) {
  const w = await newWorld();
  const talk = await seedTalk(w, over);
  const seen = await customerWrote(talk);
  const id = await seedWaiting(w, talk, over);
  return { w, talk, id, seen };
}

interface Person {
  membershipId: string;
  login: string;
  role: string;
}

async function seedPerson(
  w: World,
  role = "operator",
  login = `login_${newId()}`,
): Promise<Person> {
  const member = await seedMember(pool, { organizationId: w.orgId, role, clerkUserId: login });
  return { membershipId: member.membershipId, login, role };
}

const createFor = (w: World, date: string, startTime: string) =>
  harnessProposal(
    "create-appointment",
    createAppointmentParams({
      calendarId: newId(),
      serviceId: w.serviceId,
      memberId: w.professionalId,
      date,
      startTime,
    }),
  );
const cancelOf = (appointmentId: string) =>
  harnessProposal("cancel-appointment", cancelAppointmentParams({ appointmentId }));

async function book(w: World, date: string, startTime: string, customerId: string | null) {
  const r = await booking.createAppointment({
    organizationId: w.orgId,
    calendarId: w.calendarId,
    serviceId: w.serviceId,
    professionalId: w.professionalId,
    customerId,
    customerName: "Typed By Hand",
    date,
    startTime,
    source: "manual",
  });
  expect(r.status).toBe("booked");
  return r.appointment_id!;
}

// ----- Reading what was written -----

async function answerRow(id: string) {
  const r = await pool.query<{
    status: string;
    result_payload: Record<string, unknown>;
    waited_seconds: number;
  }>(
    `SELECT status, result_payload,
            round(extract(epoch FROM (now() - completed_at)))::int AS waited_seconds
       FROM executions WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
}
const statusOf = async (id: string) => (await answerRow(id)).status;
const decisionOf = async (id: string) =>
  (await answerRow(id)).result_payload["decision"] as Record<string, unknown> | undefined;

async function auditOf(orgId: string, action?: string) {
  const r = await pool.query<{
    action: string;
    actor_type: string;
    actor_id: string | null;
    reason_text: string | null;
    after_json: Record<string, unknown> | null;
    entity_id: string | null;
  }>(
    `SELECT action, actor_type, actor_id, reason_text, after_json, entity_id
       FROM audit_events
      WHERE organization_id = $1 AND ($2::text IS NULL OR action = $2)
      ORDER BY created_at, id`,
    [orgId, action ?? null],
  );
  return r.rows;
}

async function sentMessagesOf(talk: Talk) {
  const r = await pool.query<{ content_text: string }>(
    `SELECT content_text FROM message_records
      WHERE conversation_key = $1 AND direction = 'outgoing' ORDER BY id`,
    [talk.conversationKey],
  );
  return r.rows.map((row) => row.content_text);
}

const ownerOf = async (talk: Talk) =>
  (
    await pool.query<{ current_owner_type: string }>(
      `SELECT current_owner_type FROM conversations WHERE id = $1`,
      [talk.conversationId],
    )
  ).rows[0]!.current_owner_type;

const guardOf = async (talk: Talk) =>
  (
    await pool.query<{ active_execution_id: string | null }>(
      `SELECT active_execution_id FROM conversation_pipeline_state WHERE conversation_id = $1`,
      [talk.conversationId],
    )
  ).rows[0]!.active_execution_id;

const appointmentsOf = async (orgId: string) =>
  (
    await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM appointments WHERE organization_id = $1 ORDER BY id`,
      [orgId],
    )
  ).rows;

/** Makes the last try at sending an answer old enough to be out of doubt. */
const ageTheTries = (id: string) =>
  pool.query(
    `UPDATE audit_events SET created_at = created_at - interval '5 minutes'
      WHERE entity_id = $1 AND action = 'execution.send_attempted'`,
    [id],
  );

// ----- The older routes, through the server -----

function older(
  w: World,
  id: string,
  what: "approve" | "edit" | "reject",
  person: Person,
  body?: Record<string, unknown>,
  key = `key-${newId()}`,
) {
  return app.inject({
    method: "POST",
    url: `/api/v1/organizations/${w.orgId}/executions/${id}/${what}`,
    headers: {
      "x-test-clerk-user": person.login,
      "x-test-clerk-organization": w.orgId,
      "idempotency-key": key,
    },
    ...(body ? { payload: body } : {}),
  });
}

const codeOf = (res: { json(): { error?: { code?: string } } }) => res.json().error?.code;

// ----- The three lines of the approvals' table -----

interface Line {
  method: string;
  path: string;
  handle(ctx: {
    organizationId: string;
    params: unknown;
    query: unknown;
    body: unknown;
    caller: unknown;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
}

async function line(
  w: World,
  id: string,
  what: "approve" | "edit" | "reject",
  person: Person,
  body: Record<string, unknown>,
  modules: string[] = ["approvals"],
) {
  const { DECISION_ROUTES } = (await import("@/modules/approvals/decide.route-lines.js")) as {
    DECISION_ROUTES: readonly Line[];
  };
  const route = DECISION_ROUTES.find((r) => r.path === `/:id/${what}`)!;
  return route.handle({
    organizationId: w.orgId,
    params: { organization_id: w.orgId, id },
    query: {},
    body,
    caller: {
      author: { kind: "user", userId: person.membershipId },
      atLeast: (minimum: "operator" | "admin") => roleAtLeast(person.role, minimum),
      hasModule: (module: string) => modules.includes(module),
    },
  });
}

/** The refusal a line threw: its status, its code and its details. */
async function refusalOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const e = err as {
      name?: string;
      code?: string;
      httpStatus?: number;
      details?: Record<string, unknown>;
    };
    // A body or a path out of its format: the server's error handler answers it 400.
    if (e.name === "ZodError") return { status: 400, code: "INVALID_INPUT", details: {} };
    return { status: e.httpStatus, code: e.code, details: e.details ?? {} };
  }
  throw new Error("expected a refusal");
}

// ===========================================================================

describe("an answer is sent once, whatever is raced", () => {
  it("two approvals at the same instant are one decision: one message, one 409", async () => {
    const { w, talk, id } = await seedCase();
    const first = await seedPerson(w);
    const second = await seedPerson(w);
    const held = gate();
    script(held.step);

    const a = older(w, id, "approve", first);
    await held.entered; // the first is inside the gateway, holding the answer
    const b = await older(w, id, "approve", second);
    expect(b.statusCode, b.body).toBe(409);
    expect(codeOf(b)).toBe("APPROVAL_BEING_DECIDED");
    expect(gateway.state.calls).toHaveLength(1);

    held.open();
    const done = await a;
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toEqual({ id, status: "done" });
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await statusOf(id)).toBe("done");
    expect(await sentMessagesOf(talk)).toEqual([ANSWER]);
    expect((await auditOf(w.orgId, "execution.approved")).map((e) => e.actor_id)).toEqual([
      first.membershipId,
    ]);

    // The one that lost reads what happened.
    const after = await older(w, id, "approve", second);
    expect(after.statusCode).toBe(409);
    expect(after.json().error).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: id, state: "sent" },
    });
    expect(gateway.state.calls).toHaveLength(1);
  });

  it("six approvals at once, with nothing holding them apart, send one message", async () => {
    const { w, talk, id } = await seedCase();
    const people = await Promise.all(Array.from({ length: 6 }, () => seedPerson(w)));

    const results = await Promise.all(people.map((p) => older(w, id, "approve", p)));
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409]);
    for (const r of results.filter((r) => r.statusCode === 409)) {
      expect(["APPROVAL_BEING_DECIDED", "APPROVAL_NOT_WAITING"]).toContain(codeOf(r));
    }
    expect(gateway.state.calls).toHaveLength(1);
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await sentMessagesOf(talk)).toEqual([ANSWER]);
    expect(await auditOf(w.orgId, "execution.approved")).toHaveLength(1);
  });

  it("an approval and a rejection at the same instant are one decision", async () => {
    const { w, id } = await seedCase();
    const approver = await seedPerson(w);
    const rejecter = await seedPerson(w);
    const held = gate();
    script(held.step);

    const a = older(w, id, "approve", approver);
    await held.entered;
    const r = await older(w, id, "reject", rejecter, { rejection_reason_code: "wrong_tone" });
    expect(r.statusCode, r.body).toBe(409);
    expect(codeOf(r)).toBe("APPROVAL_BEING_DECIDED");
    held.open();
    expect((await a).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("done");
    expect(await auditOf(w.orgId, "execution.rejected")).toEqual([]);
  });

  it("the same request sent twice sends one message and answers the same", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    const first = await older(w, id, "approve", person, undefined, "same-key-0001");
    const again = await older(w, id, "approve", person, undefined, "same-key-0001");
    expect(first.statusCode, first.body).toBe(200);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(gateway.state.calls).toHaveLength(1);
  });

  it("the same request twice at the same instant: one message", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    const results = await Promise.all([
      older(w, id, "approve", person, undefined, "same-key-0002"),
      older(w, id, "approve", person, undefined, "same-key-0002"),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(gateway.state.calls).toHaveLength(1);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the sweep never expires an answer that is being sent, and does not wait for it", async () => {
    // It expires two seconds from now: its hour passes while it is being sent.
    const { w, id } = await seedCase({ waitingSeconds: 24 * 3600 - 2 });
    const person = await seedPerson(w);
    const held = gate();
    script(held.step);
    const { handleExpiryScan } = await import("@/modules/executions/expiry.js");

    const a = older(w, id, "approve", person);
    await held.entered;
    await sleep(2_500);
    const started = Date.now();
    await handleExpiryScan();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await statusOf(id)).toBe("waiting_approval");

    held.open();
    expect((await a).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("done");
    await handleExpiryScan();
    expect(await statusOf(id)).toBe("done");
  });
});

describe("sent and not recorded: the request dies between the sending and its record", () => {
  it("the next press sends nothing, completes the record and says it was sent", async () => {
    const { w, talk, id } = await seedCase();
    const first = await seedPerson(w);
    const second = await seedPerson(w);
    script(deliveredThenTheRequestDies);

    const died = await older(w, id, "approve", first);
    expect(died.statusCode).toBeGreaterThanOrEqual(500);
    // The customer has the message; the answer still says it waits.
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await statusOf(id)).toBe("waiting_approval");

    const next = await older(w, id, "edit", second, { response_text: EDITED });
    expect(next.statusCode, next.body).toBe(409);
    expect(next.json().error).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: id, state: "sent" },
    });
    expect(gateway.state.calls).toHaveLength(1);
    expect(gateway.state.delivered).toEqual([
      { to: WROTE_FROM, text: ANSWER, key: `delivery:${id}` },
    ]);

    const row = await answerRow(id);
    expect(row.status).toBe("done");
    // What is recorded is what was sent, by who had asked for it.
    expect(row.result_payload["response_text"]).toBe(ANSWER);
    expect(row.result_payload["decision"]).toMatchObject({
      action: "approved",
      outcome: "sent",
      by: { kind: "user", id: first.membershipId },
      recovered: true,
    });
    expect(await guardOf(talk)).toBeNull();
    expect(await ownerOf(talk)).toBe("ai");
    expect((await auditOf(w.orgId, "execution.approved")).map((e) => e.actor_id)).toEqual([
      first.membershipId,
    ]);
    expect(await auditOf(w.orgId, "execution.edited")).toEqual([]);
  });

  it("a rejection after it is refused too: the answer was sent", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    script(deliveredThenTheRequestDies);
    await older(w, id, "approve", person);

    const r = await older(w, id, "reject", person, { rejection_reason_code: "other" });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.details).toMatchObject({ state: "sent" });
    expect(await statusOf(id)).toBe("done");
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("with nobody pressing again, the sweep completes the record: sent, never expired", async () => {
    const { w, talk, id } = await seedCase();
    const person = await seedPerson(w);
    script(deliveredThenTheRequestDies);
    await older(w, id, "approve", person);
    expect(await statusOf(id)).toBe("waiting_approval");
    // A day later nobody has touched it.
    await pool.query(
      `UPDATE executions SET completed_at = completed_at - interval '25 hours' WHERE id = $1`,
      [id],
    );

    const { handleExpiryScan } = await import("@/modules/executions/expiry.js");
    await handleExpiryScan();
    expect(await statusOf(id)).toBe("done");
    expect(await decisionOf(id)).toMatchObject({ outcome: "sent", recovered: true });
    expect(await guardOf(talk)).toBeNull();
    expect(await auditOf(w.orgId, "execution.expired")).toEqual([]);
    expect(gateway.state.delivered).toHaveLength(1);
  });
});

describe("the gateway does not confirm the message", () => {
  it("no answer at all: 502, one try only, the answer keeps waiting, nothing recorded as sent", async () => {
    const { w, talk, id } = await seedCase();
    const person = await seedPerson(w);
    script(silent);

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(502);
    expect(codeOf(res)).toBe("UPSTREAM_UNAVAILABLE");
    // The server did not try again by itself: the first request may still be running.
    expect(gateway.state.calls).toHaveLength(1);
    expect(await statusOf(id)).toBe("waiting_approval");
    expect(await ownerOf(talk)).toBe("ai");
    expect(await guardOf(talk)).toBe(id);
    expect(await sentMessagesOf(talk)).toEqual([]);
    expect(await decisionOf(id)).toBeUndefined();
  });

  it("a second press while the first request may still be running at the gateway sends nothing", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    script(silent);
    await older(w, id, "approve", person);

    for (const what of ["approve", "reject"] as const) {
      const body = what === "reject" ? { rejection_reason_code: "other" } : undefined;
      const again = await older(w, id, what, person, body);
      expect(again.statusCode, again.body).toBe(409);
      expect(again.json().error.code).toBe("APPROVAL_BEING_DECIDED");
      expect(again.json().error.details.retry_after_seconds).toBeGreaterThan(0);
    }
    expect(gateway.state.calls).toHaveLength(1);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("once the first request cannot still be running, the next press of who was told sends, with the same key", async () => {
    const { w, id, seen } = await seedCase();
    const person = await seedPerson(w);
    script(silent);
    await older(w, id, "approve", person);
    await ageTheTries(id);

    // The older routes cannot say that the person was told: refused, with nothing sent.
    for (const [what, body] of [
      ["approve", undefined],
      ["edit", { response_text: EDITED }],
    ] as const) {
      const blind = await older(w, id, what, person, body);
      expect(blind.statusCode, blind.body).toBe(409);
      expect(blind.json().error).toMatchObject({
        code: "APPROVAL_SEND_UNCONFIRMED",
        details: { approval_id: id },
      });
    }
    expect(gateway.state.calls).toHaveLength(1);

    const again = await line(w, id, "approve", person, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.body).toMatchObject({ state: "sent" });
    expect(gateway.state.calls.map((c) => c.key)).toEqual([`delivery:${id}`, `delivery:${id}`]);
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await statusOf(id)).toBe("done");
  });

  it("the message had arrived and its answer was lost: the next press delivers nothing more", async () => {
    const { w, talk, id, seen } = await seedCase();
    const person = await seedPerson(w);
    script(deliveredThenSilent);
    const lost = await older(w, id, "approve", person);
    expect(lost.statusCode).toBe(502);
    expect(gateway.state.delivered).toHaveLength(1);
    await ageTheTries(id);

    const again = await line(w, id, "approve", person, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.body).toMatchObject({ state: "sent" });
    // The gateway answered the repeat with what it had answered: one message.
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await sentMessagesOf(talk)).toEqual([ANSWER]);
    expect(await statusOf(id)).toBe("done");
  });

  it("an edit after a message that had arrived: nothing more is sent, and nobody is told it was refused", async () => {
    const { w, talk, id, seen } = await seedCase();
    const first = await seedPerson(w);
    const second = await seedPerson(w);
    script(deliveredThenSilent);
    await older(w, id, "approve", first);
    await ageTheTries(id);

    const edit = await refusalOf(
      line(w, id, "edit", second, {
        last_seen_message_id: seen,
        text: EDITED,
        send_unconfirmed_seen: true,
      }),
    );
    expect(edit).toMatchObject({
      status: 409,
      code: "APPROVAL_NOT_WAITING",
      details: { state: "sent" },
    });
    // The customer has the first text, once; the edit never left.
    expect(gateway.state.delivered).toEqual([
      { to: WROTE_FROM, text: ANSWER, key: `delivery:${id}` },
    ]);
    const row = await answerRow(id);
    expect(row.status).toBe("done");
    expect(row.result_payload["response_text"]).toBe(ANSWER);
    expect(row.result_payload["decision"]).toMatchObject({
      action: "approved",
      outcome: "sent",
      by: { kind: "user", id: first.membershipId },
      recovered: true,
    });
    // Not "the channel refused": the conversation stays with the AI.
    expect(await ownerOf(talk)).toBe("ai");
    expect(await guardOf(talk)).toBeNull();
  });

  it("the gateway answers that it could not reach the channel: 502, one try, and a press again goes at once", async () => {
    const { w, id, seen } = await seedCase();
    const person = await seedPerson(w);
    script(answers("META_UNAVAILABLE"));

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(502);
    expect(gateway.state.calls).toHaveLength(1);
    expect(await statusOf(id)).toBe("waiting_approval");

    const again = await line(w, id, "approve", person, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.body).toMatchObject({ state: "sent" });
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the gateway's own rate limit sent nothing, so the server tries again by itself", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    script(answers("RATE_LIMITED"));

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(200);
    expect(gateway.state.calls).toHaveLength(2);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the channel refuses the message: the answer is over, nothing arrived, the team takes the conversation", async () => {
    const { w, talk, id } = await seedCase();
    const person = await seedPerson(w);
    script(answers("META_REJECTED"));

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id, status: "error" });
    expect(gateway.state.delivered).toEqual([]);
    const row = await answerRow(id);
    expect(row.status).toBe("error");
    expect(row.result_payload["decision"]).toMatchObject({
      action: "approved",
      outcome: "not_delivered",
      by: { kind: "user", id: person.membershipId },
    });
    expect(await ownerOf(talk)).toBe("queue");
    expect(await guardOf(talk)).toBeNull();
    expect(await sentMessagesOf(talk)).toEqual([]);
  });
});

describe("nothing is sent that cannot or must not be", () => {
  it("an answer whose hour has passed is expired by the clock, swept or not", async () => {
    const { w, id } = await seedCase({ waitingSeconds: 24 * 3600 + 5 });
    const person = await seedPerson(w);
    for (const what of ["approve", "reject"] as const) {
      const body = what === "reject" ? { rejection_reason_code: "other" } : undefined;
      const res = await older(w, id, what, person, body);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toMatchObject({
        code: "APPROVAL_NOT_WAITING",
        details: { approval_id: id, state: "expired" },
      });
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it.each([
    ["queue", "queue"],
    ["user", "person"],
  ])(
    "a conversation the team has (%s): approving and editing are refused, rejecting is not",
    async (owner, word) => {
      const { w, talk, id } = await seedCase({ owner });
      const person = await seedPerson(w);
      for (const [what, body] of [
        ["approve", undefined],
        ["edit", { response_text: EDITED }],
      ] as const) {
        const res = await older(w, id, what, person, body);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error).toMatchObject({
          code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
          details: { approval_id: id, conversation_id: talk.conversationId, owner: word },
        });
      }
      expect(gateway.state.calls).toEqual([]);
      const rejected = await older(w, id, "reject", person, {
        rejection_reason_code: "conversation_with_people",
      });
      expect(rejected.statusCode, rejected.body).toBe(200);
      expect(await statusOf(id)).toBe("rejected");
    },
  );

  it("no number to send to: refused before anything is booked", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w, { cardPhone: null, wroteFrom: null });
    await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    const person = await seedPerson(w);

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "MESSAGE_CANNOT_BE_SENT",
      details: { reason: "no_recipient", conversation_id: talk.conversationId },
    });
    expect(await appointmentsOf(w.orgId)).toEqual([]);
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("the business's channel is not connected: refused, nothing booked", async () => {
    const w = await newWorld();
    await pool.query(`DELETE FROM organization_meta_api_tenant WHERE organization_id = $1`, [
      w.orgId,
    ]);
    const talk = await seedTalk(w);
    await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    const person = await seedPerson(w);

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.details).toMatchObject({ reason: "channel_not_connected" });
    expect(await appointmentsOf(w.orgId)).toEqual([]);
    expect(gateway.state.calls).toEqual([]);
  });

  it("the conversation's own connection is down, or the customer never wrote: refused", async () => {
    const down = await seedCase();
    const person = await seedPerson(down.w);
    await pool.query(`UPDATE channel_connections SET status = 'revoked' WHERE id = $1`, [
      down.talk.channelConnectionId,
    ]);
    const first = await older(down.w, down.id, "approve", person);
    expect(first.statusCode, first.body).toBe(409);
    expect(first.json().error.details).toMatchObject({ reason: "channel_not_connected" });

    // With no message of the customer there is nothing to count the window from.
    const talk = await seedTalk(down.w);
    const id = await seedWaiting(down.w, talk);
    const second = await older(down.w, id, "approve", person);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.details).toMatchObject({ reason: "window_closed" });
    expect(gateway.state.calls).toEqual([]);
  });

  it("the channel's 24 hours: refused from one minute before they end, sent until then", async () => {
    const w = await newWorld();
    const person = await seedPerson(w);
    const closing = await seedTalk(w);
    await customerWrote(closing, CUSTOMER_SAID, 24 * 3600 - 30);
    const late = await seedWaiting(w, closing, { proposals: [createFor(w, day(3), "10:00")] });

    const refused = await older(w, late, "approve", person);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.details).toMatchObject({ reason: "window_closed" });
    expect(await appointmentsOf(w.orgId)).toEqual([]);
    expect(gateway.state.calls).toEqual([]);
    // Rejecting takes it out of the queue.
    const out = await older(w, late, "reject", person, { rejection_reason_code: "window_closed" });
    expect(out.statusCode, out.body).toBe(200);

    const open = await seedTalk(w);
    await customerWrote(open, CUSTOMER_SAID, 24 * 3600 - 180);
    const inTime = await seedWaiting(w, open);
    expect((await older(w, inTime, "approve", person)).statusCode).toBe(200);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("an answer with no text is not approved; an edit of only spaces is not sent", async () => {
    const { w, id } = await seedCase({ text: "   " });
    const person = await seedPerson(w);
    for (const [what, body] of [
      ["approve", undefined],
      ["edit", { response_text: "  \n " }],
    ] as const) {
      const res = await older(w, id, what, person, body);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.details).toMatchObject({ reason: "empty_text" });
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("the answer goes to the number the customer wrote from, and to the card's only when there is none", async () => {
    const first = await seedCase();
    const person = await seedPerson(first.w);
    expect((await older(first.w, first.id, "approve", person)).statusCode).toBe(200);
    expect(gateway.state.delivered.map((d) => d.to)).toEqual([WROTE_FROM]);

    const w = await newWorld();
    const talk = await seedTalk(w, { wroteFrom: null });
    await customerWrote(talk);
    const id = await seedWaiting(w, talk);
    expect((await older(w, id, "approve", await seedPerson(w))).statusCode).toBe(200);
    expect(gateway.state.delivered.map((d) => d.to)).toEqual([WROTE_FROM, CARD_PHONE]);
  });
});

describe("who may decide", () => {
  it("a professional reaches no decision, and neither does another business's member", async () => {
    const { w, id } = await seedCase();
    const professional = await seedPerson(w, "professional_viewer");
    const elsewhere = await newWorld();
    const stranger = await seedPerson(elsewhere, "owner");

    for (const person of [professional, stranger]) {
      for (const [what, body] of [
        ["approve", undefined],
        ["edit", { response_text: EDITED }],
        ["reject", { rejection_reason_code: "other" }],
      ] as const) {
        const res = await older(w, id, what, person, body);
        expect(res.statusCode, res.body).toBe(403);
      }
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("an answer of another business answers exactly as one that does not exist", async () => {
    const mine = await seedCase();
    const person = await seedPerson(mine.w, "owner");
    const theirs = await seedCase();

    const other = await older(mine.w, theirs.id, "approve", person);
    const none = await older(mine.w, newId(), "approve", person);
    expect(other.statusCode).toBe(404);
    expect(none.statusCode).toBe(404);
    const shape = (res: typeof other) => {
      const { error } = res.json() as { error: { code: string; message: string } };
      return { code: error.code, message: error.message.replace(/"[^"]+"/, '"id"') };
    };
    expect(shape(other)).toEqual(shape(none));
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(theirs.id)).toBe("waiting_approval");
  });

  it("a member whose access does not have the approvals is refused by the module", async () => {
    const { w, id } = await seedCase();
    const person = await seedPerson(w);
    await pool.query(`UPDATE memberships SET adjustments = $2::jsonb WHERE id = $1`, [
      person.membershipId,
      JSON.stringify({ remove_modules: ["approvals"] }),
    ]);
    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.details).toEqual({ module: "approvals" });
    expect(gateway.state.calls).toEqual([]);
  });

  it("an answer that charges is decided by an admin, not by the reception", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await customerWrote(talk);
    const charge = {
      action: "create-charge",
      params: { amount: 100 },
      idempotency_key: `charge-${newId()}`,
    } as unknown as HarnessProposal;
    const id = await seedWaiting(w, talk, { proposals: [charge] });
    const reception = await seedPerson(w, "operator");
    const admin = await seedPerson(w, "admin");

    const refused = await older(w, id, "approve", reception);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.details).toEqual({ required_role: "admin" });
    // The admin passes the role, and is then held by the charge that cannot be made.
    const held = await older(w, id, "approve", admin);
    expect(held.statusCode, held.body).toBe(409);
    expect(held.json().error).toMatchObject({
      code: "APPROVAL_ACTION_FAILED",
      details: { approval_id: id, action: "charge", reason: "not_possible", partial: false },
    });
    expect(gateway.state.calls).toEqual([]);
    // The reception may still discard it.
    const out = await older(w, id, "reject", reception, { rejection_reason_code: "other" });
    expect(out.statusCode, out.body).toBe(200);
  });
});

describe("the customer is never told what was not done", () => {
  it("a slot somebody took: nothing booked, nothing sent, the answer waits", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    await book(w, day(3), "10:00", null);
    const person = await seedPerson(w);

    const res = await older(w, id, "approve", person);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "APPROVAL_ACTION_FAILED",
      details: { approval_id: id, action: "book", reason: "slot_taken", partial: false },
    });
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("half an answer made says so, keeps what was made, and never makes it twice", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const seen = await customerWrote(talk);
    const mine = await book(w, day(2), "09:00", talk.customerId);
    await book(w, day(3), "10:00", null); // the slot the AI wants is taken
    const cancel = cancelOf(mine);
    const create = createFor(w, day(3), "10:00");
    const id = await seedWaiting(w, talk, { proposals: [cancel, create] });
    const person = await seedPerson(w);

    const held = await older(w, id, "approve", person);
    expect(held.statusCode, held.body).toBe(409);
    expect(held.json().error.details).toEqual({
      approval_id: id,
      action: "book",
      reason: "slot_taken",
      partial: true,
    });
    expect(gateway.state.calls).toEqual([]);
    // What was made is on the answer, which still waits.
    const { madeActions } = await import("@/modules/approvals/decision-record.js");
    expect([...madeActions((await answerRow(id)).result_payload).keys()]).toEqual([
      cancel.idempotency_key,
    ]);
    const before = await appointmentsOf(w.orgId);
    expect(before.find((a) => a.id === mine)!.status).toBe("cancelled");

    // The person sends without the booking, after reading the text again.
    const sent = await line(w, id, "edit", person, {
      last_seen_message_id: seen,
      text: EDITED,
      actions: "skip",
    });
    expect(sent.body).toMatchObject({
      id,
      state: "sent",
      actions: [
        { type: "cancel", outcome: "done", appointment_id: null },
        { type: "book", outcome: "skipped", appointment_id: null },
      ],
    });
    expect(await appointmentsOf(w.orgId)).toEqual(before);
    expect(gateway.state.delivered.map((d) => d.text)).toEqual([EDITED]);
  });

  it("booked, and then the gateway does not answer: the next try books nothing more and sends once", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const seen = await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    const person = await seedPerson(w);
    script(answers("META_UNAVAILABLE"));

    expect((await older(w, id, "approve", person)).statusCode).toBe(502);
    const booked = await appointmentsOf(w.orgId);
    expect(booked).toHaveLength(1);
    expect(await statusOf(id)).toBe("waiting_approval");

    const again = await line(w, id, "approve", person, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.body).toMatchObject({ state: "sent" });
    expect(await appointmentsOf(w.orgId)).toEqual(booked);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("sending without booking books nothing", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const seen = await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    const person = await seedPerson(w);

    const sent = await line(w, id, "edit", person, {
      last_seen_message_id: seen,
      text: EDITED,
      actions: "skip",
    });
    expect(sent.body).toMatchObject({
      state: "sent",
      actions: [{ type: "book", outcome: "skipped", appointment_id: null }],
    });
    expect(await appointmentsOf(w.orgId)).toEqual([]);
    expect(await decisionOf(id)).toMatchObject({ action: "edited", actions: "skip" });
  });
});

describe("the waiting list of an approved answer", () => {
  const waitlistOf = async (orgId: string) =>
    (
      await pool.query<{
        calendar_id: string;
        service_id: string | null;
        professional_id: string | null;
        customer_id: string | null;
        customer_name: string | null;
        customer_phone: string | null;
        customer_email: string | null;
      }>(
        `SELECT calendar_id, service_id, professional_id, customer_id, customer_name,
                customer_phone, customer_email
           FROM waitlist_entries WHERE organization_id = $1`,
        [orgId],
      )
    ).rows;
  const waitlist = (params: Record<string, unknown>) =>
    ({
      action: "waitlist-add",
      params,
      idempotency_key: `waitlist-${newId()}`,
    }) as unknown as HarnessProposal;
  const takesWaitlist = (w: World) =>
    pool.query(`UPDATE services SET allow_waitlist = true WHERE id = $1`, [w.serviceId]);

  it("is for the conversation's customer, at the number written from: never who a model wrote", async () => {
    const w = await newWorld();
    await takesWaitlist(w);
    const talk = await seedTalk(w);
    await customerWrote(talk);
    const elsewhere = await newWorld();
    const stranger = await seedTalk(elsewhere);
    const id = await seedWaiting(w, talk, {
      proposals: [
        waitlist({
          calendar_id: w.calendarId,
          service_id: w.serviceId,
          professional_id: w.professionalId,
          // Another business's customer, and a name, a phone and an e-mail of a model's own.
          customer_id: stranger.customerId,
          customer_name: "Name Written By The Model",
          customer_phone: "+5500000000000",
          customer_email: "written@example.com",
          preferred_date_from: day(3),
        }),
      ],
    });

    const res = await older(w, id, "approve", await seedPerson(w));
    expect(res.statusCode, res.body).toBe(200);
    expect(await waitlistOf(w.orgId)).toEqual([
      {
        calendar_id: w.calendarId,
        service_id: w.serviceId,
        professional_id: w.professionalId,
        customer_id: talk.customerId,
        customer_name: CARD_NAME,
        customer_phone: WROTE_FROM,
        customer_email: null,
      },
    ]);
    expect(await waitlistOf(elsewhere.orgId)).toEqual([]);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it.each(["calendar_id", "service_id", "professional_id"] as const)(
    "another business's %s is as one that does not exist: nothing written, nothing sent",
    async (name) => {
      const w = await newWorld();
      await takesWaitlist(w);
      const elsewhere = await newWorld();
      await takesWaitlist(elsewhere);
      const theirs = {
        calendar_id: elsewhere.calendarId,
        service_id: elsewhere.serviceId,
        professional_id: elsewhere.professionalId,
      };
      const person = await seedPerson(w);

      const refusals: unknown[] = [];
      for (const value of [theirs[name], newId()]) {
        const talk = await seedTalk(w);
        await customerWrote(talk);
        const id = await seedWaiting(w, talk, {
          proposals: [
            waitlist({
              calendar_id: w.calendarId,
              service_id: w.serviceId,
              professional_id: w.professionalId,
              [name]: value,
            }),
          ],
        });
        const res = await older(w, id, "approve", person);
        expect(res.statusCode, res.body).toBe(409);
        refusals.push({
          ...res.json().error,
          request_id: null,
          details: { ...res.json().error.details, approval_id: null },
        });
        expect(await statusOf(id)).toBe("waiting_approval");
      }
      // The same refusal for another business's id and for one nobody has.
      expect(refusals[0]).toEqual(refusals[1]);
      expect(refusals[0]).toMatchObject({
        code: "APPROVAL_ACTION_FAILED",
        details: { action: "waitlist", reason: "not_possible", partial: false },
      });
      expect(await waitlistOf(w.orgId)).toEqual([]);
      expect(await waitlistOf(elsewhere.orgId)).toEqual([]);
      expect(gateway.state.calls).toEqual([]);
    },
  );
});

describe("whoever decides has seen the customer's last message", () => {
  it("the customer wrote again: approving, editing and rejecting are refused until it is seen", async () => {
    const { w, talk, id, seen } = await seedCase();
    const person = await seedPerson(w);
    const newer = await customerWrote(talk, CUSTOMER_SAID_AGAIN);

    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["reject", { reason_code: "wrong_tone" }],
    ] as const) {
      const refusal = await refusalOf(
        line(w, id, what, person, { last_seen_message_id: seen, ...body }),
      );
      expect(refusal).toEqual({
        status: 409,
        code: "APPROVAL_CONVERSATION_MOVED",
        details: { approval_id: id, conversation_id: talk.conversationId, newer_messages: 1 },
      });
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");

    const sent = await line(w, id, "approve", person, { last_seen_message_id: newer });
    expect(sent.body).toMatchObject({ id, state: "sent", conversation_owner: "ai" });
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("only the customer's messages count, and a message of another conversation is no message of this one", async () => {
    const { w, talk, id, seen } = await seedCase();
    const person = await seedPerson(w);
    const elsewhere = await seedCase();

    for (const unknown of [elsewhere.seen, newId()]) {
      const refusal = await refusalOf(
        line(w, id, "approve", person, { last_seen_message_id: unknown }),
      );
      expect(refusal).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    }
    // What the team or the AI sent after it is not the customer writing again.
    await sleep(3);
    await pool.query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text, message_created_at,
          sender_snapshot_json)
       VALUES ($1,$2,$3,'outgoing','an earlier answer', now(), '{"actor":"ai"}'::jsonb)`,
      [newId(), talk.conversationKey, `wamid.out.${newId()}`],
    );
    const sent = await line(w, id, "approve", person, { last_seen_message_id: seen });
    expect(sent.body).toMatchObject({ state: "sent" });
  });

  it("the older routes never knew what was seen and are never refused for it", async () => {
    const { w, talk, id } = await seedCase();
    const person = await seedPerson(w);
    await customerWrote(talk, CUSTOMER_SAID_AGAIN);
    expect((await older(w, id, "approve", person)).statusCode).toBe(200);
  });
});

describe("the three lines of the approvals", () => {
  it("approve answers what was done, with no text, on the business's clock", async () => {
    const w = await newWorld();
    const talk = await seedTalk(w);
    const seen = await customerWrote(talk);
    const id = await seedWaiting(w, talk, { proposals: [createFor(w, day(3), "10:00")] });
    const person = await seedPerson(w);

    const res = await line(w, id, "approve", person, { last_seen_message_id: seen });
    expect(res.status).toBe(200);
    const [appointment] = await appointmentsOf(w.orgId);
    expect(res.body).toEqual({
      id,
      state: "sent",
      actions: [{ type: "book", outcome: "done", appointment_id: appointment!.id }],
      conversation_owner: "ai",
      send_unconfirmed: false,
      decided_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      decided_day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      decided_time: expect.stringMatching(/^([01]\d|2[0-3]):[0-5]\d$/),
    });
    // The day and the time are the instant on the business's clock (UTC-3).
    const at = new Date(res.body["decided_at"] as string);
    const local = new Date(at.getTime() - 3 * 3600_000).toISOString();
    expect(res.body["decided_day"]).toBe(local.slice(0, 10));
    expect(res.body["decided_time"]).toBe(local.slice(11, 16));
    expect(JSON.stringify(res.body)).not.toContain(ANSWER);
  });

  it("edit sends the person's text exactly, and records that it was edited, never the text", async () => {
    const { w, talk, id, seen } = await seedCase();
    const person = await seedPerson(w);

    const res = await line(w, id, "edit", person, { last_seen_message_id: seen, text: EDITED });
    expect(res.body).toMatchObject({ id, state: "sent", actions: [] });
    expect(JSON.stringify(res.body)).not.toContain(EDITED);
    expect(gateway.state.delivered).toEqual([
      { to: WROTE_FROM, text: EDITED, key: `delivery:${id}` },
    ]);
    expect(await sentMessagesOf(talk)).toEqual([EDITED]);
    // Stored as that person's, and still as this answer's: by it the proof of the sending is found.
    const stored = await pool.query<{ sender: Record<string, unknown> }>(
      `SELECT sender_snapshot_json AS sender FROM message_records
        WHERE conversation_key = $1 AND direction = 'outgoing'`,
      [talk.conversationKey],
    );
    expect(stored.rows[0]!.sender).toEqual({
      actor: "person",
      membership_id: person.membershipId,
      execution_id: id,
    });
    const row = await answerRow(id);
    expect(row.result_payload["response_text"]).toBe(EDITED);
    expect(row.result_payload["decision"]).toMatchObject({
      action: "edited",
      outcome: "sent",
      by: { kind: "user", id: person.membershipId },
    });
    const [event] = await auditOf(w.orgId, "execution.edited");
    expect(event).toMatchObject({
      actor_type: "user",
      actor_id: person.membershipId,
      entity_id: id,
      after_json: { final_status: "done", outcome: "sent", edited: true, actions: "run" },
    });
  });

  it.each([
    ["an edit of only spaces", "edit", { text: "   " }],
    ["an edit longer than a message", "edit", { text: "x".repeat(4097) }],
    ["an unknown field", "approve", { note: "x" }],
    ["no message seen", "approve", { last_seen_message_id: undefined }],
    ["a reason nobody lists", "reject", { reason_code: "because" }],
    ["a blank detail", "reject", { reason_code: "other", reason_text: "   " }],
    ["a detail longer than 500", "reject", { reason_code: "other", reason_text: "x".repeat(501) }],
  ] as const)("%s is 400 before anything is read", async (_name, what, body) => {
    const { w, id, seen } = await seedCase();
    const person = await seedPerson(w);
    const refusal = await refusalOf(
      line(w, id, what, person, { last_seen_message_id: seen, ...body }),
    );
    expect(refusal.status).toBe(400);
    expect(gateway.state.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("reject discards the answer and frees the conversation; the detail goes to the record's reason only", async () => {
    const { w, talk, id, seen } = await seedCase();
    const person = await seedPerson(w);

    const res = await line(w, id, "reject", person, {
      last_seen_message_id: seen,
      reason_code: "wrong_tone",
      reason_text: `  ${REJECT_DETAIL}  `,
    });
    expect(res).toEqual({
      status: 200,
      body: { id, state: "rejected", next: "none", conversation_owner: "ai" },
    });
    expect(gateway.state.calls).toEqual([]);
    const row = await answerRow(id);
    expect(row.status).toBe("rejected");
    expect(row.result_payload["decision"]).toMatchObject({
      action: "rejected",
      outcome: "rejected",
      by: { kind: "user", id: person.membershipId },
      reason_code: "wrong_tone",
    });
    expect(await guardOf(talk)).toBeNull();
    const [event] = await auditOf(w.orgId, "execution.rejected");
    expect(event).toMatchObject({
      actor_type: "user",
      actor_id: person.membershipId,
      reason_text: REJECT_DETAIL,
      after_json: { final_status: "rejected", reason_code: "wrong_tone" },
    });
  });

  it("rejecting when the customer had written meanwhile calls the AI for those messages at once", async () => {
    const { w, talk, id } = await seedCase();
    const person = await seedPerson(w);
    const newer = await customerWrote(talk, CUSTOMER_SAID_AGAIN);
    await pool.query(
      `INSERT INTO buffer_windows
         (id, organization_id, channel_connection_id, conversation_id, conversation_key, state)
       VALUES ($1,$2,$3,$4,$5,'open')`,
      [newId(), w.orgId, talk.channelConnectionId, talk.conversationId, talk.conversationKey],
    );

    const res = await line(w, id, "reject", person, {
      last_seen_message_id: newer,
      reason_code: "customer_wrote_again",
    });
    expect(res.body).toEqual({
      id,
      state: "rejected",
      next: "new_answer_coming",
      conversation_owner: "ai",
    });
  });

  it("taking the conversation asks the conversations module, and without it rejects nothing", async () => {
    const { w, id, seen } = await seedCase();
    const person = await seedPerson(w);
    const body = { last_seen_message_id: seen, reason_code: "answer_myself", then: "take" };

    const without = await refusalOf(line(w, id, "reject", person, body, ["approvals"]));
    expect(without).toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      details: { module: "conversations" },
    });
    // Nothing was rejected: the customer is not handed back to the AI by a decision that was not made.
    expect(await statusOf(id)).toBe("waiting_approval");
    expect(await auditOf(w.orgId, "execution.rejected")).toEqual([]);

    const withIt = await line(w, id, "reject", person, body, ["approvals", "conversations"]);
    expect(withIt.body).toMatchObject({ next: "with_me", conversation_owner: "person" });
    expect(await statusOf(id)).toBe("rejected");
  });

  it("an execution that never waited for a person is no answer: 404, and the older routes keep their 409", async () => {
    const { w, id, seen } = await seedCase();
    const person = await seedPerson(w);
    // The AI sent this one by itself.
    await pool.query(`UPDATE executions SET status = 'done' WHERE id = $1`, [id]);

    const refusal = await refusalOf(line(w, id, "approve", person, { last_seen_message_id: seen }));
    expect(refusal).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const res = await older(w, id, "approve", person);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: id, state: null },
    });
    expect(gateway.state.calls).toEqual([]);
  });
});

describe("what is recorded is what happened", () => {
  it("an approval names who approved by the membership, leaves the waiting time alone, and frees the conversation", async () => {
    const { w, talk, id } = await seedCase({ waitingSeconds: 600 });
    const person = await seedPerson(w);

    expect((await older(w, id, "approve", person)).statusCode).toBe(200);
    const row = await answerRow(id);
    expect(row.status).toBe("done");
    // Since when it waited is still there: a decision does not write it.
    expect(row.waited_seconds).toBeGreaterThanOrEqual(600);
    expect(row.result_payload["decision"]).toMatchObject({
      action: "approved",
      outcome: "sent",
      by: { kind: "user", id: person.membershipId },
      actions: "run",
    });
    expect(row.result_payload["sending"]).toBeUndefined();
    expect(await guardOf(talk)).toBeNull();

    const events = await auditOf(w.orgId);
    expect(events.map((e) => e.action)).toEqual([
      "execution.send_attempted",
      "metaapi.send.success",
      "execution.approved",
    ]);
    expect(events[2]).toMatchObject({
      actor_type: "user",
      actor_id: person.membershipId,
      entity_id: id,
      after_json: {
        final_status: "done",
        outcome: "sent",
        edited: false,
        actions: "run",
        delivery_status: "sent",
      },
    });
  });

  it("ten sendings at once: this process holds six, and the others are told to come back", async () => {
    const w = await newWorld();
    const person = await seedPerson(w);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const talk = await seedTalk(w);
      await customerWrote(talk);
      ids.push(await seedWaiting(w, talk));
    }
    const gates = Array.from({ length: 6 }, () => gate());
    script(...gates.map((g) => g.step));

    const running = ids.map((id) => older(w, id, "approve", person));
    await Promise.all(gates.map((g) => g.entered));
    // Each sending holds one connection, idle inside its transaction, while the gateway works.
    const held = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    expect(held.rows[0]!.n).toBe(6);
    for (const g of gates) g.open();

    const results = await Promise.all(running);
    expect(results.map((r) => r.statusCode).sort()).toEqual([
      200, 200, 200, 200, 200, 200, 429, 429, 429, 429,
    ]);
    expect(gateway.state.delivered).toHaveLength(6);
    // Whoever was told to come back does, and every answer goes once.
    const waiting = ids.filter((_, i) => results[i]!.statusCode === 429);
    for (const id of waiting) expect((await older(w, id, "approve", person)).statusCode).toBe(200);
    expect(gateway.state.delivered).toHaveLength(10);
    expect(new Set(gateway.state.delivered.map((d) => d.key)).size).toBe(10);
  });

  it("no audit event, no answer of a write and no log line carries a text, a name, a phone or a login", async () => {
    const all = await pool.query<{ row: string }>(
      `SELECT concat_ws(' ', action, reason_text, before_json::text, after_json::text) AS row
         FROM audit_events WHERE action LIKE 'execution.%' OR action LIKE 'conversation.%'`,
    );
    expect(all.rows.length).toBeGreaterThan(20);
    const logins = await pool.query<{ clerk_user_id: string }>(
      `SELECT clerk_user_id FROM people WHERE clerk_user_id IS NOT NULL`,
    );
    const forbidden = [...PRIVATE_WORDS, ...logins.rows.map((r) => r.clerk_user_id)];
    for (const { row } of all.rows) {
      // The one free text a person types is a rejection's own detail, in the reason.
      const text = row.replace(REJECT_DETAIL, "");
      for (const word of forbidden) expect(text).not.toContain(word);
      expect(text).not.toContain("actor_clerk_id");
    }
    const logs = logLines.join("\n");
    for (const word of [...PRIVATE_WORDS, REJECT_DETAIL]) expect(logs).not.toContain(word);
  });
});
