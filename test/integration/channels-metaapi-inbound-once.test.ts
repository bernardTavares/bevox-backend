/**
 * Integration test: a customer's message that reaches the server is never
 * lost and never handled twice, whatever fails on the way.
 *
 * The way: the gateway's webhook keeps the event and queues its work; the
 * worker takes the message into its conversation and its window; the cutoff
 * gives the window to the AI. At each step something is made to fail (a table
 * that refuses, a Redis that is silent or away, a process killed), and then
 * what really happens afterwards happens: the gateway repeats, BullMQ runs the
 * job again, the sweep passes. What is counted in the end is what matters to
 * the customer: one event, one record, one turn of the AI.
 *
 * Postgres (pg_uuidv7) and Redis are real, from testcontainers, on their own
 * ephemeral ports. Redis is reached through a small proxy, so that it can stop
 * answering or go away. The cases about processes start the real server. Every
 * value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/channels-metaapi-inbound-once.test.ts
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import net from "node:net";

import { Queue } from "bullmq";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Queues from "@/lib/queues.js";
import type * as Cutoff from "@/modules/orchestration/cutoff.js";
import type * as Guard from "@/modules/orchestration/guard.js";
import type * as Intake from "@/modules/orchestration/intake.js";
import type * as Repository from "@/modules/orchestration/repository.js";
import type * as Timeout from "@/modules/orchestration/timeout.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const SECRET = "test-signing-secret";
const URL_EVENTS = "/api/v1/webhooks/metaapi/events";

/** How long the gateway waits for an answer before it gives up and repeats. */
const GATEWAY_WAITS_MS = 10_000;

/** Redis as the server sees it: it may be there, take and never answer, or be away. */
class RedisDoor {
  private readonly sockets = new Set<net.Socket>();
  private state: "open" | "silent" | "away" = "open";
  private readonly server = net.createServer((client) => {
    if (this.state === "away") return void client.destroy();
    const upstream = net.connect(this.target.port, this.target.host);
    this.sockets.add(client);
    if (this.state === "silent") client.pause();
    client.on("data", (bytes) => upstream.write(bytes));
    upstream.pipe(client);
    const end = () => {
      this.sockets.delete(client);
      client.destroy();
      upstream.destroy();
    };
    for (const side of [client, upstream]) side.on("error", end).on("close", end);
  });

  constructor(private readonly target: { host: string; port: number }) {}

  async listen(): Promise<number> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    return (this.server.address() as net.AddressInfo).port;
  }
  silent(): void {
    this.state = "silent";
    for (const socket of this.sockets) socket.pause();
  }
  away(): void {
    this.state = "away";
    for (const socket of this.sockets) socket.destroy();
  }
  open(): void {
    this.state = "open";
    for (const socket of this.sockets) socket.resume();
  }
  close(): void {
    this.away();
    this.server.close();
  }
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let redis: Redis;
let door: RedisDoor;
let app: FastifyInstance;
let queues: typeof Queues;
let intake: typeof Intake;
let cutoff: typeof Cutoff;
let guard: typeof Guard;
let timeout: typeof Timeout;
let repository: typeof Repository;
let newId: () => string;
/** The queues as somebody from outside sees them, past the proxy. */
let ingestion: Queue;
let cutoffs: Queue;
let dispatches: Queue;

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
  const redisAt = { host: redisContainer.getHost(), port: redisContainer.getMappedPort(6379) };
  door = new RedisDoor(redisAt);
  const doorPort = await door.listen();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "fatal";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://127.0.0.1:${doorPort}`;
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
  process.env.META_API_BASE_URL = "http://test-meta-api.invalid";
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = "dummy-pem-not-used-in-test";

  pool = new pg.Pool({ connectionString: dbUrl, max: 6 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });
  // What the cases plant: a table that refuses a row, or holds whoever writes it.
  await pool.query(`
    CREATE TABLE planted (at_table text PRIMARY KEY, refuses boolean NOT NULL, holds int NOT NULL);
    CREATE FUNCTION planted_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE p planted;
    BEGIN
      SELECT * INTO p FROM planted WHERE at_table = TG_TABLE_NAME || '.' || TG_OP;
      IF p.holds > 0 THEN PERFORM pg_sleep(p.holds); END IF;
      IF p.refuses THEN RAISE EXCEPTION 'planted failure'; END IF;
      RETURN NEW;
    END $$;`);
  for (const table of [
    "received_events",
    "audit_events",
    "channel_connections",
    "message_records",
    "customers",
    "customer_channels",
    "conversations",
    "conversation_pipeline_state",
    "buffer_windows",
    "executions",
  ]) {
    await pool.query(
      `CREATE TRIGGER planted_failure BEFORE INSERT OR UPDATE ON ${table}
         FOR EACH ROW EXECUTE FUNCTION planted_failure()`,
    );
  }

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  queues = await import("@/lib/queues.js");
  intake = await import("@/modules/orchestration/intake.js");
  cutoff = await import("@/modules/orchestration/cutoff.js");
  guard = await import("@/modules/orchestration/guard.js");
  timeout = await import("@/modules/orchestration/timeout.js");
  repository = await import("@/modules/orchestration/repository.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { insertSubscription } = await import("@/modules/channels/metaapi/repository.js");
  await insertSubscription({
    appId: "test-app-id",
    subscriptionId: newId(),
    url: `http://test${URL_EVENTS}`,
    signingSecretPlaintext: SECRET,
  });

  redis = new Redis({ ...redisAt, maxRetriesPerRequest: null });
  ingestion = new Queue(queues.INGESTION_EVENT_QUEUE, { connection: redis });
  cutoffs = new Queue(queues.BUFFER_CUTOFF_QUEUE, { connection: redis });
  dispatches = new Queue(queues.EXECUTION_DISPATCH_QUEUE, { connection: redis });
}, 180_000);

afterAll(async () => {
  door?.open();
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await queues?.closeQueues();
  const { closeRedis } = await import("@/lib/redis.js");
  await closeRedis();
  for (const queue of [ingestion, cutoffs, dispatches]) await queue?.close();
  await redis?.quit();
  door?.close();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

beforeEach(async () => {
  for (const queue of [ingestion, cutoffs, dispatches]) await queue.obliterate({ force: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  door.open();
  await pool.query(`DELETE FROM planted`);
});

// ---------------------------------------------------------------------------
// The gateway and the business
// ---------------------------------------------------------------------------

interface Business {
  org: string;
  tenant: string;
  account: string;
}

async function business(options: { mapped?: boolean } = {}): Promise<Business> {
  const b = { org: newId(), tenant: newId(), account: `acc${newId().slice(-12)}` };
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Synthetic','Synthetic Ltd','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [b.org],
  );
  if (options.mapped !== false) await mapTenant(b);
  return b;
}

async function mapTenant(b: Business): Promise<void> {
  const { insertTenantMapping } = await import("@/modules/channels/metaapi/repository.js");
  await insertTenantMapping({ organizationId: b.org, metaApiTenantId: b.tenant });
}

interface Said {
  eventId: string;
  wamid: string;
  key: string;
  body: string;
}

/** What the gateway delivers of one message of a customer. */
function message(
  b: Business,
  over: { from?: string; wamid?: string; text?: string; eventId?: string } = {},
): Said {
  const from = over.from ?? "5511900000001";
  const wamid = over.wamid ?? `wamid.${newId()}`;
  const eventId = over.eventId ?? newId();
  return {
    eventId,
    wamid,
    key: `channel:wa:${b.account}:${from}`,
    body: JSON.stringify({
      event_id: eventId,
      event_type: "message.received",
      tenant_id: b.tenant,
      occurred_at: new Date().toISOString(),
      data: {
        messaging_product: "whatsapp",
        metadata: { phone_number_id: b.account },
        messages: [
          {
            id: wamid,
            from,
            timestamp: String(Math.floor(Date.now() / 1000)),
            type: "text",
            text: { body: over.text ?? "synthetic question" },
          },
        ],
        contacts: [{ wa_id: from, profile: { name: "Synthetic Customer" } }],
      },
    }),
  };
}

function signed(body: string): Record<string, string> {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
  return { "content-type": "application/json", "x-bevox-signature": `t=${t},v1=${v1}` };
}

/** One delivery of the gateway: what it is answered, or 0 when it gave up waiting. */
async function deliver(said: { body: string }): Promise<{ code: number; status?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), GATEWAY_WAITS_MS);
  });
  const answer = app.inject({
    method: "POST",
    url: URL_EVENTS,
    payload: said.body,
    headers: signed(said.body),
  });
  const res = await Promise.race([answer, gaveUp]);
  clearTimeout(timer);
  if (res === null) return { code: 0 };
  return { code: res.statusCode, status: (res.json() as { status?: string }).status };
}

/** The table refuses every write of this kind until `repair`. */
async function refuse(table: string, op: "INSERT" | "UPDATE" = "INSERT"): Promise<void> {
  await pool.query(`INSERT INTO planted VALUES ($1, true, 0)`, [`${table}.${op}`]);
}
const repair = () => pool.query(`DELETE FROM planted`);

// ---------------------------------------------------------------------------
// The worker, one pass at a time
// ---------------------------------------------------------------------------

const PENDING = ["waiting", "delayed", "prioritized"] as const;

/** Runs the jobs that wait for the intake, as the worker would. */
async function runIntake(): Promise<number> {
  const jobs = (await ingestion.getJobs([...PENDING], 0, 1000, true)).filter(Boolean);
  for (const job of jobs) {
    await intake.handleIngestionEvent(job as never);
    await finished(ingestion, job.id!);
  }
  return jobs.length;
}

/** Runs the cutoffs that were scheduled, whatever their delay. */
async function runCutoffs(): Promise<number> {
  const jobs = (await cutoffs.getJobs([...PENDING], 0, 1000, true)).filter(Boolean);
  for (const job of jobs) {
    await cutoff.handleCutoff(job as never);
    await finished(cutoffs, job.id!);
  }
  return jobs.length;
}

/** A job that ran stays in Redis as completed for days: its name is taken. */
async function finished(queue: Queue, id: string): Promise<void> {
  const prefix = `bull:${queue.name}`;
  await redis
    .multi()
    .lrem(`${prefix}:wait`, 0, id)
    .zrem(`${prefix}:delayed`, id)
    .zrem(`${prefix}:prioritized`, id)
    .zadd(`${prefix}:completed`, Date.now(), id)
    .hset(`${prefix}:${id}`, "finishedOn", Date.now())
    .exec();
}

/** The AI ends the execution it has: what waited meanwhile goes on. */
async function theAiAnswers(key: string): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT active_execution_id AS id FROM conversation_pipeline_state
      WHERE conversation_key = $1 AND active_execution_id IS NOT NULL`,
    [key],
  );
  for (const { id } of rows) {
    await pool.query(`UPDATE executions SET status = 'done', completed_at = now() WHERE id = $1`, [
      id,
    ]);
    await guard.releaseGuardAndPromote(id, "done");
  }
}

/** Everything the worker and the AI have to do, until nothing moves. */
async function untilQuiet(key: string): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    const moved = (await runIntake()) + (await runCutoffs());
    await theAiAnswers(key);
    if (moved === 0) return;
  }
  throw new Error("the work never ends");
}

const count = async (query: string, values: unknown[]): Promise<number> =>
  Number((await pool.query<{ n: string }>(query, values)).rows[0]!.n);

/** How many writes a planted hold has stopped. */
const sleeping = () =>
  count(`SELECT count(*) n FROM pg_stat_activity WHERE wait_event = 'PgSleep'`, []);

/** What there is of a customer's message, counted. */
async function whatIsLeft(b: Business, said: Said) {
  const [events, audits, records, jobs] = [
    await count(`SELECT count(*) n FROM received_events WHERE source_event_key = $1`, [
      said.eventId,
    ]),
    await count(
      `SELECT count(*) n FROM audit_events WHERE entity_type = 'metaapi_event' AND entity_id = $1`,
      [said.eventId],
    ),
    await count(`SELECT count(*) n FROM message_records WHERE external_message_id = $1`, [
      said.wamid,
    ]),
    (await ingestion.getJobs([...PENDING], 0, 1000)).filter(
      (job) => (job.data as { organization_id: string }).organization_id === b.org,
    ).length,
  ];
  return { events, audits, records, jobs };
}
const ONCE = { events: 1, audits: 1, records: 1, jobs: 1 };

/** What the worker and the AI made of a customer of the business. */
async function whatWasMade(b: Business) {
  return {
    customers: await count(`SELECT count(*) n FROM customers WHERE organization_id = $1`, [b.org]),
    conversations: await count(`SELECT count(*) n FROM conversations WHERE organization_id = $1`, [
      b.org,
    ]),
    turns: await count(`SELECT count(*) n FROM executions WHERE organization_id = $1`, [b.org]),
  };
}
const ONE_TURN = { customers: 1, conversations: 1, turns: 1 };

/** The words of the customer that each turn of the AI was given, in order. */
async function turnsOf(b: Business): Promise<string[][]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM executions WHERE organization_id = $1 ORDER BY id`,
    [b.org],
  );
  const turns: string[][] = [];
  for (const { id } of rows) {
    const job = await dispatches.getJob(id);
    const data = job!.data as { messages: Array<{ role: string; content: string }> };
    turns.push(data.messages.filter((m) => m.role === "user").map((m) => m.content));
  }
  return turns;
}

const phoneOf = async (b: Business) =>
  (
    await pool.query<{ phone_number: string | null }>(
      `SELECT phone_number FROM customer_channels WHERE organization_id = $1`,
      [b.org],
    )
  ).rows;

/** Time passes for what was left behind, and the sweep comes by. */
async function theSweepPasses(b: Business, minutes = 10): Promise<void> {
  const ago = `${minutes} minutes`;
  await pool.query(
    `UPDATE buffer_windows SET cutoff_at = now() - $2::interval
      WHERE organization_id = $1 AND state = 'open'`,
    [b.org, ago],
  );
  await pool.query(
    `UPDATE received_events SET created_at = now() - $2::interval
      WHERE payload_json->>'tenant_id' = $1`,
    [b.tenant, ago],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state SET lease_expires_at = now() - interval '1 second'
      WHERE organization_id = $1 AND lease_expires_at IS NOT NULL`,
    [b.org],
  );
  await timeout.handleTimeoutScan();
}

// ---------------------------------------------------------------------------

describe("the webhook: 200 only when the event is kept and its work is queued", () => {
  it.each(["received_events", "audit_events", "channel_connections", "message_records"])(
    "%s refuses: an error, and the gateway's repeat does it all, once",
    async (table) => {
      const b = await business();
      const said = message(b);
      await refuse(table);
      expect((await deliver(said)).code).toBe(500);
      await repair();

      expect((await deliver(said)).code).toBe(200);
      expect(await whatIsLeft(b, said)).toEqual(ONCE);
      await untilQuiet(said.key);
      expect(await whatWasMade(b)).toEqual(ONE_TURN);
      expect(await phoneOf(b)).toEqual([{ phone_number: "+5511900000001" }]);
    },
  );

  it("a business that is mapped late gets the message on the next repeat", async () => {
    const b = await business({ mapped: false });
    const said = message(b);
    expect((await deliver(said)).code).toBe(404);
    expect((await deliver(said)).code).toBe(404);
    await mapTenant(b);

    expect(await deliver(said)).toEqual({ code: 200, status: "accepted" });
    expect(await whatIsLeft(b, said)).toEqual(ONCE);
  });

  it.each(["silent", "away"] as const)(
    "Redis is %s: an error in time, and the repeat queues it, once",
    async (how) => {
      const b = await business();
      const said = message(b);
      // The connection is made, as in a server that has been running.
      expect((await deliver(message(b, { from: "5511900000099" }))).code).toBe(200);
      door[how]();
      const first = await deliver(said);
      expect(first.code).toBeGreaterThanOrEqual(500);
      door.open();

      await vi.waitFor(async () => expect((await deliver(said)).code).toBe(200), {
        timeout: 60_000,
        interval: 500,
      });
      const left = await whatIsLeft(b, said);
      expect(left).toMatchObject({ events: 1, audits: 1, records: 1 });
      await untilQuiet(said.key);
      expect(await turnsOf(b)).toContainEqual(["synthetic question"]);
      expect(
        await count(
          `SELECT count(*) n FROM executions e
             JOIN conversation_pipeline_state p ON p.conversation_id = e.conversation_id
            WHERE p.conversation_key = $1`,
          [said.key],
        ),
      ).toBe(1);
    },
    120_000,
  );

  it("the repeat of a finished event is a 200 that does nothing, before and after the AI's turn", async () => {
    const b = await business();
    const said = message(b);
    expect(await deliver(said)).toEqual({ code: 200, status: "accepted" });
    expect(await deliver(said)).toEqual({ code: 200, status: "replayed" });
    expect(await whatIsLeft(b, said)).toEqual(ONCE);
    await untilQuiet(said.key);
    // Whatever Redis still remembers.
    await ingestion.obliterate({ force: true });
    await redis.del(`metaapi:event:${said.eventId}`);

    expect(await deliver(said)).toEqual({ code: 200, status: "replayed" });
    await untilQuiet(said.key);
    expect(await whatIsLeft(b, said)).toEqual({ ...ONCE, jobs: 0 });
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("one message under two event ids is one record and one turn", async () => {
    const b = await business();
    const said = message(b);
    const again = message(b, { wamid: said.wamid });
    expect((await deliver(said)).code).toBe(200);
    expect((await deliver(again)).code).toBe(200);
    await untilQuiet(said.key);
    expect((await deliver(message(b, { wamid: said.wamid }))).code).toBe(200);
    await untilQuiet(said.key);

    expect((await whatIsLeft(b, said)).records).toBe(1);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("a status, and an event without a business, are kept once and queue nothing", async () => {
    const b = await business();
    const event = (tenant: string | null) => {
      const eventId = newId();
      const body = JSON.stringify({
        event_id: eventId,
        event_type: "message.status_updated",
        tenant_id: tenant,
        occurred_at: new Date().toISOString(),
        data: { messaging_product: "whatsapp", statuses: [{ id: "wamid.x", status: "read" }] },
      });
      return { eventId, body };
    };
    for (const said of [event(b.tenant), event(null)]) {
      expect(await deliver(said)).toEqual({ code: 200, status: "accepted" });
      expect(await deliver(said)).toEqual({ code: 200, status: "replayed" });
      expect(
        await count(`SELECT count(*) n FROM received_events WHERE source_event_key = $1`, [
          said.eventId,
        ]),
      ).toBe(1);
    }
    expect(await ingestion.getJobCountByTypes("waiting", "delayed")).toBe(0);
  });

  it("a disabled business: every repeat is a 200 and nothing is kept", async () => {
    const b = await business();
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [b.org]);
    const said = message(b);
    expect(await deliver(said)).toEqual({ code: 200, status: "discarded" });
    expect(await deliver(said)).toEqual({ code: 200, status: "discarded" });
    expect(await whatIsLeft(b, said)).toEqual({ events: 0, audits: 0, records: 0, jobs: 0 });
  });
});

describe("what the version before left", () => {
  async function oldEvent(b: Business, said: Said): Promise<string> {
    const id = newId();
    await pool.query(
      `INSERT INTO received_events
         (id, source, source_event_key, event_type, payload_json, normalized_payload_json, signature_valid)
       VALUES ($1,'metaapi',$2,'message.received',$3::jsonb,$4::jsonb,true)`,
      [id, said.eventId, said.body, JSON.stringify({ conversation_key: said.key, provider: "wa" })],
    );
    await pool.query(
      `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action, actor_type)
       VALUES ($1,$2,'metaapi_event',$3,'metaapi.event.accepted','system')`,
      [newId(), b.org, said.eventId],
    );
    return id;
  }
  const oldRecord = (eventId: string, said: Said) =>
    pool.query(
      `INSERT INTO message_records
         (id, received_event_id, conversation_key, external_message_id, direction, content_text,
          message_created_at, sender_snapshot_json)
       VALUES ($1,$2,$3,$4,'incoming','synthetic question', now(), $5::jsonb)`,
      [newId(), eventId, said.key, said.wamid, JSON.stringify({ wa_id: "5511900000001" })],
    );

  it("an event kept without its message: the repeat completes it", async () => {
    const b = await business();
    const said = message(b);
    await oldEvent(b, said);
    expect((await deliver(said)).code).toBe(200);
    expect(await whatIsLeft(b, said)).toEqual(ONCE);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("a message kept and never queued: the repeat queues it, with the customer's number", async () => {
    const b = await business();
    const said = message(b);
    await oldRecord(await oldEvent(b, said), said);
    // The message before it connected the channel.
    expect((await deliver(message(b, { from: "5511900000077" }))).code).toBe(200);
    expect((await deliver(said)).code).toBe(200);
    await untilQuiet(said.key);
    expect(await phoneOf(b)).toContainEqual({ phone_number: "+5511900000001" });
    expect(await turnsOf(b)).toHaveLength(2);
  });

  it("a message the AI already had: the repeat does not give it again", async () => {
    const b = await business();
    const said = message(b);
    const eventId = await oldEvent(b, said);
    await oldRecord(eventId, said);
    expect((await deliver(message(b, { from: "5511900000077" }))).code).toBe(200);
    await runIntake();
    // The version before had taken it in and dispatched its window.
    const job = {
      received_event_id: eventId,
      conversation_key: said.key,
      event_type: "message.received",
      organization_id: b.org,
      external_account_id: b.account,
    };
    await intake.handleIngestionEvent({ data: job } as never);
    await pool.query(
      `UPDATE received_events SET normalized_payload_json = normalized_payload_json - 'intake' WHERE id = $1`,
      [eventId],
    );
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toHaveLength(2);

    expect((await deliver(said)).code).toBe(200);
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toHaveLength(2);
  });
});

describe("real processes", () => {
  const started: ChildProcess[] = [];
  const doors: RedisDoor[] = [];

  async function freePort(): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise((done) => probe.close(done));
    return port;
  }

  /** The server of this repository, in a process of its own, with a Redis door of its own. */
  async function server(): Promise<{ url: string; door: RedisDoor; kill: () => Promise<void> }> {
    const port = await freePort();
    const own = new RedisDoor({
      host: redisContainer.getHost(),
      port: redisContainer.getMappedPort(6379),
    });
    doors.push(own);
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      env: {
        ...process.env,
        PORT: String(port),
        REDIS_URL: `redis://127.0.0.1:${await own.listen()}`,
      },
      stdio: "ignore",
    });
    started.push(child);
    const url = `http://127.0.0.1:${port}`;
    await vi.waitFor(async () => expect((await fetch(`${url}/healthz`)).status).toBeLessThan(500), {
      timeout: 60_000,
      interval: 250,
    });
    return {
      url,
      door: own,
      kill: async () => {
        const gone = new Promise((done) => child.once("exit", done));
        child.kill("SIGKILL");
        await gone;
      },
    };
  }

  const post = async (url: string, said: Said): Promise<number> =>
    fetch(`${url}${URL_EVENTS}`, {
      method: "POST",
      body: said.body,
      headers: signed(said.body),
      signal: AbortSignal.timeout(GATEWAY_WAITS_MS),
    }).then(
      (res) => res.status,
      () => 0,
    );

  afterEach(async () => {
    for (const child of started.splice(0)) child.kill("SIGKILL");
    for (const own of doors.splice(0)) own.close();
  });

  it("20 equal deliveries at once, over two processes: one event, one record, one turn", async () => {
    const [one, two] = [await server(), await server()];
    const b = await business();
    const said = message(b);
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => post(i % 2 === 0 ? one.url : two.url, said)),
    );
    expect(answers).toEqual(Array.from({ length: 20 }, () => 200));
    expect(await whatIsLeft(b, said)).toEqual(ONCE);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  }, 120_000);

  it.each(["received_events", "audit_events", "message_records"])(
    "killed while it writes %s: the repeat, at another process, loses nothing",
    async (table) => {
      const dying = await server();
      const b = await business();
      const said = message(b);
      await pool.query(`INSERT INTO planted VALUES ($1, false, 60)`, [`${table}.INSERT`]);
      const first = post(dying.url, said);
      await vi.waitFor(async () => expect(await sleeping()).toBeGreaterThan(0));
      await dying.kill();
      expect(await first).toBe(0);
      await repair();
      // Postgres only notices the dead client when it writes to it.
      await pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event = 'PgSleep'`,
      );

      expect((await deliver(said)).code).toBe(200);
      expect(await whatIsLeft(b, said)).toEqual(ONCE);
      await untilQuiet(said.key);
      expect(await whatWasMade(b)).toEqual(ONE_TURN);
    },
    120_000,
  );

  it("killed with the event kept and its work not queued: the repeat queues it", async () => {
    const dying = await server();
    const b = await business();
    expect(await post(dying.url, message(b, { from: "5511900000099" }))).toBe(200);
    const said = message(b);
    dying.door.silent();
    const first = post(dying.url, said);
    await new Promise((done) => setTimeout(done, 1_500));
    await dying.kill();
    expect(await first).toBe(0);

    expect((await deliver(said)).code).toBe(200);
    expect((await whatIsLeft(b, said)).records).toBe(1);
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toHaveLength(2);
  }, 120_000);
});

describe("the intake: one message is taken into one window", () => {
  /** An arrived message and the job it left. */
  async function arrived(b: Business, over: Parameters<typeof message>[1] = {}) {
    const said = message(b, over);
    expect((await deliver(said)).code).toBe(200);
    const jobs = await ingestion.getJobs([...PENDING], 0, 1000);
    const job = jobs.at(0)!;
    await finished(ingestion, job.id!);
    return { said, job };
  }

  it.each([
    ["customers", "INSERT"],
    ["customer_channels", "INSERT"],
    ["conversations", "INSERT"],
    ["conversation_pipeline_state", "INSERT"],
    ["buffer_windows", "INSERT"],
  ] as const)("%s refuses: the job runs again, and nothing is there twice", async (table, op) => {
    const b = await business();
    const { said, job } = await arrived(b);
    await refuse(table, op);
    await expect(intake.handleIngestionEvent(job as never)).rejects.toThrow();
    await repair();
    await intake.handleIngestionEvent(job as never);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("the cutoff cannot be scheduled: the job runs again and schedules it", async () => {
    const b = await business();
    const { said, job } = await arrived(b);
    vi.spyOn(queues.getBufferCutoffQueue(), "add").mockRejectedValueOnce(new Error("planted"));
    await expect(intake.handleIngestionEvent(job as never)).rejects.toThrow();
    await intake.handleIngestionEvent(job as never);
    expect(
      (
        await pool.query(`SELECT message_count FROM buffer_windows WHERE organization_id = $1`, [
          b.org,
        ])
      ).rows,
    ).toEqual([{ message_count: 1 }]);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("a job that runs again after the AI's turn does not make another", async () => {
    const b = await business();
    const { said, job } = await arrived(b);
    await intake.handleIngestionEvent(job as never);
    await untilQuiet(said.key);
    await intake.handleIngestionEvent(job as never);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("one job on two workers, and two first messages of a customer at once", async () => {
    for (let round = 0; round < 5; round += 1) {
      const b = await business();
      const one = await arrived(b, { text: "first" });
      const two = await arrived(b, { text: "second" });
      await Promise.all(
        [one.job, one.job, two.job, two.job].map((job) =>
          intake.handleIngestionEvent(job as never),
        ),
      );
      await untilQuiet(one.said.key);
      expect(await whatWasMade(b)).toEqual(ONE_TURN);
      expect(await turnsOf(b)).toEqual([["first", "second"]]);

      // Two more at once, in a conversation there is, with no window open.
      const more = [await arrived(b, { text: "third" }), await arrived(b, { text: "fourth" })];
      await Promise.all(more.map(({ job }) => intake.handleIngestionEvent(job as never)));
      await untilQuiet(one.said.key);
      expect(await turnsOf(b)).toEqual([
        ["first", "second"],
        ["first", "second", "third", "fourth"],
      ]);
    }
  });

  it("a message the AI read before its own job ran is not given to it again", async () => {
    const b = await business();
    const one = await arrived(b, { text: "first" });
    await intake.handleIngestionEvent(one.job as never);
    const two = await arrived(b, { text: "second" });
    await runCutoffs();
    await intake.handleIngestionEvent(two.job as never);
    await untilQuiet(one.said.key);
    expect(await turnsOf(b)).toEqual([["first", "second"]]);
  });
});

describe("the cutoff: one window is one turn", () => {
  async function windowOpen(b: Business, text = "first") {
    const said = message(b, { text });
    expect((await deliver(said)).code).toBe(200);
    await runIntake();
    const [job] = await cutoffs.getJobs([...PENDING], 0, 10);
    return { said, job: job! };
  }

  it.each([
    ["executions", "INSERT"],
    ["buffer_windows", "UPDATE"],
  ] as const)(
    "%s refuses: the job runs again and the AI gets its turn, once",
    async (table, op) => {
      const b = await business();
      const { said, job } = await windowOpen(b);
      await refuse(table, op);
      await expect(cutoff.handleCutoff(job as never)).rejects.toThrow();
      await repair();
      await cutoff.handleCutoff(job as never);
      await finished(cutoffs, job.id!);
      await untilQuiet(said.key);
      expect(await whatWasMade(b)).toEqual(ONE_TURN);
      expect(await dispatches.getJobCountByTypes("waiting")).toBe(1);
    },
  );

  it("a message that arrives while the window is being dispatched gets a turn", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    const read = repository.buildDispatchMessages;
    vi.spyOn(repository, "buildDispatchMessages").mockImplementationOnce(async (...args) => {
      const messages = await read(...args);
      expect((await deliver(message(b, { text: "second" }))).code).toBe(200);
      await runIntake();
      return messages;
    });
    await cutoff.handleCutoff(job as never);
    await finished(cutoffs, job.id!);
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toEqual([["first"], ["first", "second"]]);
  });

  it("a message that is entering the window while it is being closed gets a turn", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    const read = repository.buildDispatchMessages;
    let entering: Promise<number> | undefined;
    vi.spyOn(repository, "buildDispatchMessages").mockImplementationOnce(async (...args) => {
      const messages = await read(...args);
      expect((await deliver(message(b, { text: "second" }))).code).toBe(200);
      // In the window already, and not committed for another second.
      await pool.query(`INSERT INTO planted VALUES ('received_events.UPDATE', false, 1)`);
      entering = runIntake();
      await vi.waitFor(async () => expect(await sleeping()).toBeGreaterThan(0));
      return messages;
    });
    await cutoff.handleCutoff(job as never);
    await entering;
    await repair();
    await finished(cutoffs, job.id!);
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toEqual([["first"], ["first", "second"]]);
  });

  it("a message that arrives just before the conversation is read is in that turn only", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    const read = repository.buildDispatchMessages;
    vi.spyOn(repository, "buildDispatchMessages").mockImplementationOnce(async (...args) => {
      expect((await deliver(message(b, { text: "second" }))).code).toBe(200);
      await runIntake();
      return read(...args);
    });
    await cutoff.handleCutoff(job as never);
    await finished(cutoffs, job.id!);
    await untilQuiet(said.key);
    expect(await turnsOf(b)).toEqual([["first", "second"]]);
  });

  it("a photo beside a text, and more texts than a turn is given: one turn", async () => {
    const b = await business();
    const { said } = await windowOpen(b);
    const photo = message(b);
    photo.body = photo.body.replace(
      '"type":"text","text":{"body":"synthetic question"}',
      '"type":"image","image":{"id":"synthetic-media","mime_type":"image/jpeg"}',
    );
    expect(photo.body).toContain("synthetic-media");
    expect((await deliver(photo)).code).toBe(200);
    for (let n = 1; n <= 55; n += 1) {
      expect((await deliver(message(b, { text: `text ${n}` }))).code).toBe(200);
    }
    await untilQuiet(said.key);
    const turns = await turnsOf(b);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toHaveLength(50);
    expect(turns[0]!.at(-1)).toBe("text 55");
  });
});

describe("the cutoff: its process dies", () => {
  async function windowOpen(b: Business) {
    const said = message(b);
    expect((await deliver(said)).code).toBe(200);
    await runIntake();
    const [job] = await cutoffs.getJobs([...PENDING], 0, 10);
    return { said, job: job! };
  }
  /** A cutoff that stopped just after it read the conversation, and may go on. */
  function stopped() {
    let goOn = () => {};
    const until = new Promise<void>((done) => (goOn = done));
    let arrivedThere = () => {};
    const there = new Promise<void>((done) => (arrivedThere = done));
    const read = repository.buildDispatchMessages;
    vi.spyOn(repository, "buildDispatchMessages").mockImplementationOnce(async (...args) => {
      const messages = await read(...args);
      arrivedThere();
      await until;
      return messages;
    });
    return { there, goOn };
  }

  it("before the turn is written: the job runs again at once, and the slow one that comes back adds none", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    const slow = stopped();
    const first = cutoff.handleCutoff(job as never);
    await slow.there;
    await cutoff.handleCutoff(job as never);
    expect((await whatWasMade(b)).turns).toBe(1);
    slow.goOn();
    await first;
    await finished(cutoffs, job.id!);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("the slow one comes back when the turn is over: none is added", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    const slow = stopped();
    const first = cutoff.handleCutoff(job as never);
    await slow.there;
    await cutoff.handleCutoff(job as never);
    await theAiAnswers(said.key);
    slow.goOn();
    await first;
    await finished(cutoffs, job.id!);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("the turn is written and never queued: a person gets the conversation, and no second turn", async () => {
    const b = await business();
    const { said, job } = await windowOpen(b);
    vi.spyOn(queues.getExecutionDispatchQueue(), "add").mockRejectedValueOnce(new Error("planted"));
    await expect(cutoff.handleCutoff(job as never)).rejects.toThrow();
    await cutoff.handleCutoff(job as never);
    await finished(cutoffs, job.id!);
    await pool.query(
      `UPDATE executions SET dispatched_at = now() - interval '10 minutes' WHERE organization_id = $1`,
      [b.org],
    );
    await theSweepPasses(b);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
    const { rows } = await pool.query(
      `SELECT current_owner_type AS owner, status FROM conversations WHERE organization_id = $1`,
      [b.org],
    );
    expect(rows).toEqual([{ owner: "queue", status: "waiting_human" }]);
  });
});

describe("the sweep: what Redis lost or gave up", () => {
  it("the intake's job is gone: it is queued again, and the AI gets its turn", async () => {
    const b = await business();
    const said = message(b);
    expect((await deliver(said)).code).toBe(200);
    await ingestion.obliterate({ force: true });

    await theSweepPasses(b);
    await untilQuiet(said.key);
    await theSweepPasses(b);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("the intake's job failed for good: it runs again", async () => {
    const b = await business();
    const said = message(b);
    expect((await deliver(said)).code).toBe(200);
    const [job] = await ingestion.getJobs([...PENDING], 0, 10);
    const prefix = `bull:${ingestion.name}`;
    await redis
      .multi()
      .lrem(`${prefix}:wait`, 0, job!.id!)
      .zadd(`${prefix}:failed`, Date.now(), job!.id!)
      .hset(`${prefix}:${job!.id}`, "finishedOn", Date.now(), "failedReason", "planted")
      .exec();

    await theSweepPasses(b);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });

  it("the cutoff is gone, of a customer the AI never answered: the window goes on", async () => {
    const b = await business();
    const said = message(b);
    expect((await deliver(said)).code).toBe(200);
    await runIntake();
    await cutoffs.obliterate({ force: true });

    await theSweepPasses(b);
    await untilQuiet(said.key);
    await theSweepPasses(b);
    await untilQuiet(said.key);
    expect(await whatWasMade(b)).toEqual(ONE_TURN);
  });
});
