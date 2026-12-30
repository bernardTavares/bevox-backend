/**
 * Integration test — a database connection that ends does not end the process
 * (src/db/client.ts).
 *
 *  - ended in the middle of a transaction, while a write waits for a lock: that
 *    request is a 500, nothing of it is written, the broken connection leaves
 *    the pool, the other requests and the ones after it are answered;
 *  - ended while it opens a transaction, before BEGIN is answered: it leaves the
 *    pool too, and holds none of its places;
 *  - ended under a query outside a transaction: that query is refused, once;
 *  - ended while idle in the pool: the next request is answered on another;
 *  - none of them reaches `uncaughtException`, which in a process that listens
 *    to nothing else ends it; each is one log line, by the error's class and
 *    codes, never with the statement or a parameter.
 *
 * The connections are ended by the database (`pg_terminate_backend`), as a
 * restart of it, a failover or an administrator would; the ones at the first
 * query, by their socket, as a network cut would. Starts Postgres (pg_uuidv7)
 * and Redis with testcontainers on their own ephemeral ports.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/db-connection-loss.test.ts
 */
import type { Socket } from "node:net";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { seedMember, TEST_LOGIN_CLERK_USER } from "./helpers/team.js";

const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
/** Tells the connections of the server's pool from the ones of the test. */
const APPLICATION = "test-connection-loss";
const QUESTION = "Does Zelda Testcustomer have a parking space?";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
/** The test's own connections: never the server's pool. */
let outside: pg.Pool;
let app: FastifyInstance;
let serverPool: () => pg.Pool;
let organizationId: string;
let newId: () => string;
const logLines: string[] = [];
const uncaught: unknown[] = [];
const onUncaught = (err: unknown) => void uncaught.push(err);

function captureLogs(log: unknown): void {
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write: (line: string) => void logLines.push(line),
  };
}

beforeAll(async () => {
  pgContainer = await new GenericContainer("ghcr.io/fboulnois/pg_uuidv7:1.6.0")
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();
  redisContainer = await new GenericContainer("redis:7-alpine")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .withStartupTimeout(60_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.LOG_LEVEL = "trace";
  process.env.OTEL_SERVICE_NAME = APPLICATION;
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";

  outside = new pg.Pool({ connectionString: dbUrl, max: 3, application_name: "test-outside" });
  await migrate(drizzle(outside), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { __resetLoggerForTests, logger } = await import("@/shared/logger.js");
  __resetLoggerForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { getPool, initDb } = await import("@/db/client.js");
  serverPool = getPool;
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app.log);
  captureLogs(logger());

  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  organizationId = uuidv7();
  await outside.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [organizationId],
  );
  await seedMember(outside, { organizationId, role: "owner" });
  process.on("uncaughtException", onUncaught);
}, 180_000);

beforeEach(async () => {
  await outside.query(`DELETE FROM audit_events`);
  await outside.query(`TRUNCATE faq_items CASCADE`);
  logLines.length = 0;
  uncaught.length = 0;
});

afterAll(async () => {
  process.off("uncaughtException", onUncaught);
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  const { closeRedis } = await import("@/lib/redis.js");
  await closeRedis();
  await outside?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

const headers = () => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": TEST_LOGIN_CLERK_USER,
});
const url = () => `/api/v1/organizations/${organizationId}/faq/items`;
const create = (key: string) =>
  app.inject({
    method: "POST",
    url: url(),
    headers: { ...headers(), "idempotency-key": key },
    payload: { question: QUESTION },
  });
const list = () => app.inject({ method: "GET", url: url(), headers: headers() });

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await holds()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never happened: ${what}`);
}

/** The backends of the server's pool in a state: `waiting` for a lock, or `idle`. */
async function backends(state: "waiting" | "idle"): Promise<number[]> {
  const res = await outside.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
      WHERE application_name = $1
        AND ${state === "idle" ? "state = 'idle'" : "wait_event_type = 'Lock'"}`,
    [APPLICATION],
  );
  return res.rows.map((row) => row.pid);
}

const end = (pids: number[]) =>
  outside.query(`SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid`, [pids]);

/** Closes the socket of the next connection lent, before its first query is answered. */
function cutNextConnection(): void {
  serverPool().once("acquire", (client) => {
    (client as unknown as { connection: { stream: Socket } }).connection.stream.destroy();
  });
}

/** The log lines about a lost connection, parsed. */
const lost = () =>
  logLines
    .filter((line) => line.includes("database connection lost"))
    .map((line) => JSON.parse(line) as { level: number; err: Record<string, unknown> });

async function stored(): Promise<[items: number, events: number]> {
  const count = async (table: string) =>
    Number((await outside.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
  return [await count("faq_items"), await count("audit_events")];
}

function expectNothingPersonalLogged(): void {
  const logged = logLines.join("\n");
  expect(logged).not.toContain(QUESTION);
  expect(logged).not.toMatch(/insert into|params:/i);
}

describe("a database connection that ends", () => {
  it("in the middle of a transaction: that request is a 500, nothing is half written, the rest go on", async () => {
    // The creation writes the FAQ item and then waits to write its event.
    const holder = await outside.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE audit_events IN EXCLUSIVE MODE");
    const key = newId();
    const broken = create(key);
    await until(
      "the creation waits for the lock",
      async () => (await backends("waiting")).length === 1,
    );
    const held = serverPool().totalCount;

    // Another request, sent before the connection ends, is not touched by it.
    await end(await backends("waiting"));
    const [refused, other] = await Promise.all([broken, list()]);
    await holder.query("ROLLBACK");
    holder.release();

    expect(refused.statusCode, refused.body).toBe(500);
    expect(refused.body).not.toContain(QUESTION);
    // The end of the connection is told apart from the refused query, a moment later.
    await until(
      "the broken connection is gone",
      async () => (await backends("waiting")).length === 0,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    // What ends a process that listens to nothing else.
    expect(uncaught).toEqual([]);
    expect(other.statusCode, other.body).toBe(200);
    expect(await stored()).toEqual([0, 0]);
    // The broken connection left the pool, and no slot of it is held for ever.
    await until("the pool lets the connection go", () => {
      const pool = serverPool();
      return pool.totalCount === pool.idleCount && pool.totalCount <= held;
    });
    await until("the connection's end is logged", () => lost().length > 0);
    expect(lost()).toHaveLength(1);
    expect(lost()[0]!.err).toHaveProperty("type");
    expect(lost()[0]!.err).not.toHaveProperty("message");
    expectNothingPersonalLogged();

    // The same process answers, and the same request sent again writes once.
    expect((await create(key)).statusCode).toBe(201);
    expect(await stored()).toEqual([1, 1]);
  });

  it("while idle: every idle connection leaves the pool, and the next requests get new ones", async () => {
    expect((await list()).statusCode).toBe(200);
    await until("the pool rests", () => serverPool().idleCount === serverPool().totalCount);
    const idle = await backends("idle");
    expect(idle.length).toBeGreaterThan(0);
    await end(idle);
    await until("the pool lets them go", () => serverPool().totalCount === 0);
    expect(uncaught).toEqual([]);

    for (const res of [await list(), await create(newId()), await list()]) {
      expect(res.statusCode, res.body).toBeLessThan(300);
    }
    expect(await stored()).toEqual([1, 1]);
    // One line for each, by its codes: the database's own word for it.
    expect(lost()).toHaveLength(idle.length);
    for (const line of lost()) expect(line.err).toMatchObject({ sqlstate: "57P01" });
    expectNothingPersonalLogged();
  });

  it("while it opens a transaction: it leaves the pool, however many times it happens", async () => {
    const { getDb } = await import("@/db/client.js");
    const pool = serverPool();
    let ran = false;
    // One more than the pool holds: with a place lost each time, the last one
    // would wait for a connection that never comes.
    for (let i = 0; i <= pool.options.max; i++) {
      cutNextConnection();
      await expect(getDb().transaction(async () => void (ran = true))).rejects.toThrow();
      await until(
        "the broken connection leaves the pool",
        () => pool.totalCount === pool.idleCount,
      );
    }
    expect(ran).toBe(false);
    expect(uncaught).toEqual([]);
    expect(lost()).toHaveLength(pool.options.max + 1);
    expectNothingPersonalLogged();
    expect((await create(newId())).statusCode).toBe(201);
  });

  it("while a query outside a transaction runs: that query is refused, the next one is answered", async () => {
    const { getDb } = await import("@/db/client.js");
    cutNextConnection();
    await expect(getDb().execute(sql`SELECT 1`)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(uncaught).toEqual([]);
    expect(lost()).toHaveLength(1);
    expect(serverPool().totalCount).toBe(serverPool().idleCount);
    expect((await list()).statusCode).toBe(200);
  });

  it("each connection has one listener of ours, however many times it is used", async () => {
    for (let i = 0; i < 5; i++) expect((await list()).statusCode).toBe(200);
    const client = await serverPool().connect();
    // Checked out: pg-pool takes its own listener off, and ours stays.
    const listeners = client.listenerCount("error");
    client.release();
    expect(listeners).toBe(1);
  });
});
