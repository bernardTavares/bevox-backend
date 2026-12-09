/**
 * Integration test — staff harness health (GET /api/v1/staff/harness-health).
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. The
 * heartbeat of the harness (contract 1.2.0) is planted in Redis by the test,
 * and dispatch jobs are added to the real `bevox.execution.dispatch` queue.
 * Each case cleans the heartbeat keys, the queue and the rows it used.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-harness-health.test.ts
 */
import { randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";

const URL_HEALTH = "/api/v1/staff/harness-health";
const DISPATCH_QUEUE = "bevox.execution.dispatch";
const HEARTBEAT_PREFIX = "harness:heartbeat:";
const HEARTBEAT_INDEX = "harness:heartbeat:index";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let redis: Redis;
let app: FastifyInstance;
let newId: () => string;

const tokens: Record<"admin" | "support" | "observer", string> = {
  admin: "",
  support: "",
  observer: "",
};
let orgId = "";
let conversationId = "";
/** Executions a case inserted; removed after it. */
const insertedExecutions: string[] = [];

const HEALTH_KEYS = [
  "checked_at",
  "expected_contract_version",
  "instances",
  "last_completed_at",
  "queue",
  "queue_wait_degraded_seconds",
  "status",
];
const INSTANCE_KEYS = [
  "contract_matches",
  "contract_version",
  "instance_id",
  "last_beat_at",
  "started_at",
  "version",
];
const QUEUE_KEYS = ["active", "delayed", "failed", "oldest_waiting_age_seconds", "waiting"];

interface Health {
  status: string;
  checked_at: string;
  expected_contract_version: string;
  queue_wait_degraded_seconds: number;
  instances: Array<Record<string, unknown>>;
  queue: {
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
    oldest_waiting_age_seconds: number | null;
  };
  last_completed_at: string | null;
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
  const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";
  // The default limit, set explicitly so the degraded case does not depend on it.
  process.env.HARNESS_QUEUE_WAIT_DEGRADED_SECONDS = "60";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });
  redis = new Redis(redisUrl);

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;

  orgId = uuidv7();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Org Alpha','Org Alpha','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [orgId],
  );
  const customerId = uuidv7();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
    [customerId, orgId],
  );
  conversationId = uuidv7();
  await pool.query(
    `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,'open','ai')`,
    [conversationId, orgId, customerId],
  );

  const hash = await hashStaffPassword(PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [uuidv7(), email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    tokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

afterEach(async () => {
  // Heartbeat keys and index, planted by the test.
  const keys = await redis.keys(`${HEARTBEAT_PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  // Every job and key of the dispatch queue.
  const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
  await getExecutionDispatchQueue().obliterate({ force: true });
  if (insertedExecutions.length > 0) {
    await pool.query(`DELETE FROM executions WHERE id = ANY($1::uuid[])`, [insertedExecutions]);
    insertedExecutions.length = 0;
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
  await redis?.quit();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

function get(role?: keyof typeof tokens) {
  return app.inject({
    method: "GET",
    url: URL_HEALTH,
    headers: role ? { authorization: `Bearer ${tokens[role]}` } : {},
  });
}

async function readHealth(role: keyof typeof tokens = "admin"): Promise<Health> {
  const res = await get(role);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Health;
}

/** Plants a live instance the way the harness does: its key (EX 45) and its index entry. */
async function plantInstance(opts: { instanceId?: string; contractVersion?: string } = {}) {
  const instanceId = opts.instanceId ?? newId();
  const now = new Date();
  const value = {
    instance_id: instanceId,
    version: "0.1.0",
    contract_version: opts.contractVersion ?? "1.2.0",
    started_at: new Date(now.getTime() - 300_000).toISOString(),
    beat_at: now.toISOString(),
  };
  await redis.set(`${HEARTBEAT_PREFIX}${instanceId}`, JSON.stringify(value), "EX", 45);
  await redis.zadd(HEARTBEAT_INDEX, now.getTime(), instanceId);
  return value;
}

/** Adds a dispatch job created `ageSeconds` ago. Nothing consumes the queue in this test. */
async function addWaitingJob(ageSeconds: number): Promise<void> {
  const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
  await getExecutionDispatchQueue().add(
    DISPATCH_QUEUE,
    { probe: true },
    { jobId: newId(), timestamp: Date.now() - ageSeconds * 1000 },
  );
}

describe("staff harness health", () => {
  it("is down with no heartbeat, an empty queue and no completion, and writes nothing", async () => {
    const before = (await redis.keys("bull:*")).sort();
    const body = await readHealth();
    expect(Object.keys(body).sort()).toEqual(HEALTH_KEYS);
    expect(Object.keys(body.queue).sort()).toEqual(QUEUE_KEYS);
    expect(body.status).toBe("down");
    expect(body.instances).toEqual([]);
    expect(body.queue).toEqual({
      waiting: 0,
      active: 0,
      delayed: 0,
      failed: 0,
      oldest_waiting_age_seconds: null,
    });
    expect(body.last_completed_at).toBeNull();
    expect(body.expected_contract_version).toBe("1.2.0");
    expect(body.queue_wait_degraded_seconds).toBe(60);
    expect(Number.isNaN(Date.parse(body.checked_at))).toBe(false);
    // The read opened the dispatch queue without writing its meta hash, and
    // left no heartbeat key behind.
    expect((await redis.keys("bull:*")).sort()).toEqual(before);
    expect(await redis.keys(`${HEARTBEAT_PREFIX}*`)).toEqual([]);
  });

  it("is ok with one live instance on the expected contract", async () => {
    const planted = await plantInstance();
    const body = await readHealth();
    expect(body.status).toBe("ok");
    expect(body.instances).toHaveLength(1);
    const [instance] = body.instances;
    expect(Object.keys(instance!).sort()).toEqual(INSTANCE_KEYS);
    expect(instance).toEqual({
      instance_id: planted.instance_id,
      version: "0.1.0",
      contract_version: "1.2.0",
      contract_matches: true,
      started_at: planted.started_at,
      last_beat_at: planted.beat_at,
    });
  });

  it("marks an instance on another contract version", async () => {
    await plantInstance({ contractVersion: "1.1.0" });
    const body = await readHealth();
    expect(body.status).toBe("ok");
    expect(body.expected_contract_version).toBe("1.2.0");
    expect(body.instances[0]?.contract_version).toBe("1.1.0");
    expect(body.instances[0]?.contract_matches).toBe(false);
  });

  it("ignores an index entry without a key and a key holding garbage", async () => {
    const live = await plantInstance();
    const stopped = newId();
    await redis.zadd(HEARTBEAT_INDEX, Date.now() - 120_000, stopped);
    const garbage = newId();
    await redis.set(`${HEARTBEAT_PREFIX}${garbage}`, "{not json", "EX", 45);
    await redis.zadd(HEARTBEAT_INDEX, Date.now(), garbage);
    const outsideSchema = newId();
    await redis.set(
      `${HEARTBEAT_PREFIX}${outsideSchema}`,
      JSON.stringify({ instance_id: outsideSchema, version: "0.1.0" }),
      "EX",
      45,
    );
    await redis.zadd(HEARTBEAT_INDEX, Date.now(), outsideSchema);

    const body = await readHealth();
    expect(body.instances.map((i) => i.instance_id)).toEqual([live.instance_id]);
    expect(body.status).toBe("ok");
  });

  it("is degraded when a job has waited longer than the limit", async () => {
    await plantInstance();
    await addWaitingJob(300);
    const body = await readHealth();
    expect(body.status).toBe("degraded");
    expect(body.queue.waiting).toBe(1);
    expect(body.queue.oldest_waiting_age_seconds).toBeGreaterThanOrEqual(300);
    expect(body.queue.oldest_waiting_age_seconds).toBeLessThan(330);
  });

  it("ages the queue by the older of two waiting jobs", async () => {
    await plantInstance();
    await addWaitingJob(600);
    await addWaitingJob(120);
    const body = await readHealth();
    expect(body.status).toBe("degraded");
    expect(body.queue.waiting).toBe(2);
    expect(body.queue.oldest_waiting_age_seconds).toBeGreaterThanOrEqual(600);
    expect(body.queue.oldest_waiting_age_seconds).toBeLessThan(630);
  });

  it("is ok when the only waiting job is younger than the limit", async () => {
    await plantInstance();
    await addWaitingJob(5);
    const body = await readHealth();
    expect(body.status).toBe("ok");
    expect(body.queue.waiting).toBe(1);
    expect(body.queue.oldest_waiting_age_seconds).toBeLessThanOrEqual(60);
  });

  it("reports the completion of a done execution", async () => {
    const id = newId();
    insertedExecutions.push(id);
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status, execution_token_hash,
          processing_endpoint_url, processing_timeout_ms, dispatched_at, completed_at)
       VALUES ($1,$2,$3,'autonomous_supervised','done',$4,'http://h.local',120000,
               '2026-12-09T14:04:55.000Z','2026-12-09T14:04:58.000Z')`,
      [id, orgId, conversationId, randomBytes(32).toString("hex")],
    );
    const body = await readHealth();
    expect(body.last_completed_at).toBe("2026-12-09T14:04:58.000Z");
  });

  it("is read by the three staff roles and refused without a token", async () => {
    for (const role of ["admin", "support", "observer"] as const) {
      const res = await get(role);
      expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
    }
    const anonymous = await get();
    expect(anonymous.statusCode).toBe(401);
  });
});
