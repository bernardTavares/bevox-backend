/**
 * Integration test — one press of a staff replay makes one new execution.
 *
 * Two presses of the replay, of the dead-letter replay or of override-ai on
 * one execution, at the same instant or one after the other, make one new
 * execution: the customer could otherwise receive two answers. The database
 * decides, under a lock, so the same holds for two processes. The second press
 * is refused with 409 CONFLICT and names the execution that took the first's
 * place. A replay whose new execution itself failed may be replayed, from the
 * new one.
 *
 * Many presses at once do not hold the server either: the pool has 20
 * connections, and no press keeps one while it waits for another press or
 * needs a second one.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. Every
 * value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-ops-replay-once.test.ts
 */

import { createHash, randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

interface Org {
  id: string;
  account: string;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let uuidv7: () => string;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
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

  // env() is a lazy singleton: set before any import that reads the config.
  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "warn";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
  process.env.META_API_BASE_URL = "http://test-meta-api.invalid";
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = "dummy-pem-not-used-in-test";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  ({ uuidv7 } = await import("@/shared/uuid.js"));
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

async function seedOrganization(): Promise<Org> {
  const id = uuidv7();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Once Org','Once Org LTDA','clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return { id, account: `wa_acc_${id.slice(-12)}` };
}

/**
 * A conversation the gateway can reach (customer with a phone, a connected
 * channel), its pipeline row, and an execution that holds the guard. With the
 * organization active, an autonomous answer to it is sent.
 */
async function seedDeliverableExecution(
  org: Org,
  opts: { owner?: "ai" | "queue" | "user"; mode?: string; status: string },
): Promise<{
  conversationId: string;
  conversationKey: string;
  executionId: string;
  token: string;
}> {
  const customerId = uuidv7();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone)
     VALUES ($1,$2,'Test Customer','5511000000001')`,
    [customerId, org.id],
  );
  const channelId = uuidv7();
  await pool.query(
    `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
     VALUES ($1,$2,'wa',$3,'connected')`,
    [channelId, org.id, `${org.account}_${channelId.slice(-6)}`],
  );
  const conversationId = uuidv7();
  const owner = opts.owner ?? "ai";
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, channel_connection_id, status, current_owner_type)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      conversationId,
      org.id,
      customerId,
      channelId,
      owner === "ai" ? "open" : "waiting_human",
      owner,
    ],
  );
  const conversationKey = `channel:wa:${org.account}:${conversationId}`;
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status, version,
        active_execution_id)
     VALUES ($1,$2,$3,$4,'idle','1',NULL)`,
    [uuidv7(), org.id, conversationId, conversationKey],
  );
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at)
     VALUES ($1,$2,$3,'incoming','hello', now())`,
    [uuidv7(), conversationKey, `wamid.${uuidv7()}`],
  );
  const executionId = uuidv7();
  const token = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms)
     VALUES ($1,$2,$3,$4,$5,$6,'http://h.local',120000)`,
    [
      executionId,
      org.id,
      conversationId,
      opts.mode ?? "autonomous_supervised",
      opts.status,
      sha256(token),
    ],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state
        SET active_execution_id = $1, pipeline_status = 'processing'
      WHERE conversation_id = $2`,
    [executionId, conversationId],
  );
  return { conversationId, conversationKey, executionId, token };
}

async function staffToken(): Promise<string> {
  const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
  return signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
}

async function press(url: string, reason = "try again"): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${await staffToken()}` },
    payload: { reason },
  });
}

async function executionsOf(conversationId: string): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM executions WHERE conversation_id = $1`,
    [conversationId],
  );
  return r.rows[0]!.n;
}

async function ledgerOf(executionId: string): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM staff_manual_actions WHERE execution_id = $1`,
    [executionId],
  );
  return r.rows[0]!.n;
}

async function setStatus(executionId: string, status: string): Promise<void> {
  await pool.query(`UPDATE executions SET status = $2 WHERE id = $1`, [executionId, status]);
}

interface Won {
  new_execution_id: string;
}
interface Refused {
  error: { code: string; details?: Record<string, unknown> };
}

const ROUTES = [
  ["replay", "error", (id: string) => `/api/v1/staff/executions/${id}/replay`],
  ["dead-letter replay", "dead_letter", (id: string) => `/api/v1/staff/dead-letters/${id}/replay`],
  ["override-ai", "error", (id: string) => `/api/v1/staff/executions/${id}/override-ai`],
  ["override-ai", "waiting_approval", (id: string) => `/api/v1/staff/executions/${id}/override-ai`],
] as const;

describe.each(ROUTES)("%s of one execution in %s", (_name, status, url) => {
  it("two presses at the same instant make one new execution; the loser says which", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status });

    const answers = await Promise.all([press(url(e.executionId)), press(url(e.executionId))]);

    const won = answers.filter((a) => a.statusCode === 200);
    const lost = answers.filter((a) => a.statusCode !== 200);
    expect(
      answers.map((a) => a.statusCode),
      answers.map((a) => a.body).join(" | "),
    ).toEqual(expect.arrayContaining([200, 409]));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const created = (won[0]!.json() as Won).new_execution_id;
    const refusal = lost[0]!.json() as Refused;
    expect(refusal.error.code).toBe("CONFLICT");
    expect(refusal.error.details).toMatchObject({
      execution_id: e.executionId,
      replaced_by_execution_id: created,
    });
    expect(await executionsOf(e.conversationId)).toBe(2);
    expect(await ledgerOf(e.executionId)).toBe(1);
  });

  it("a second press after the first is refused the same way and changes nothing", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status });

    const first = await press(url(e.executionId));
    expect(first.statusCode, first.body).toBe(200);
    const created = (first.json() as Won).new_execution_id;
    const second = await press(url(e.executionId), "pressed again");

    expect(second.statusCode, second.body).toBe(409);
    expect((second.json() as Refused).error.details).toMatchObject({
      replaced_by_execution_id: created,
    });
    expect(await executionsOf(e.conversationId)).toBe(2);
    expect(await ledgerOf(e.executionId)).toBe(1);
  });
});

describe("the three ways share one place", () => {
  it("a replay and then an override-ai of the same execution make one new execution", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "dead_letter" });

    const answers = await Promise.all([
      press(`/api/v1/staff/executions/${e.executionId}/replay`),
      press(`/api/v1/staff/dead-letters/${e.executionId}/replay`),
      press(`/api/v1/staff/executions/${e.executionId}/override-ai`),
    ]);

    expect(answers.filter((a) => a.statusCode === 200)).toHaveLength(1);
    expect(answers.filter((a) => a.statusCode === 409)).toHaveLength(2);
    expect(await executionsOf(e.conversationId)).toBe(2);
  });

  it("many presses at once make one", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });

    const answers = await Promise.all(
      Array.from({ length: 6 }, () => press(`/api/v1/staff/executions/${e.executionId}/replay`)),
    );

    expect(answers.filter((a) => a.statusCode === 200)).toHaveLength(1);
    expect(await executionsOf(e.conversationId)).toBe(2);
  });

  it("two different executions are not held up by each other", async () => {
    const org = await seedOrganization();
    const a = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
    const b = await seedDeliverableExecution(org, { owner: "queue", status: "error" });

    const answers = await Promise.all([
      press(`/api/v1/staff/executions/${a.executionId}/replay`),
      press(`/api/v1/staff/executions/${b.executionId}/replay`),
    ]);

    expect(answers.map((r) => r.statusCode)).toEqual([200, 200]);
  });

  it("a replay whose new execution failed may be replayed, from the new one", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
    const first = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(first.statusCode, first.body).toBe(200);
    const created = (first.json() as Won).new_execution_id;
    await setStatus(created, "error");

    const fromOld = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(fromOld.statusCode, fromOld.body).toBe(409);
    expect((fromOld.json() as Refused).error.details).toMatchObject({
      replaced_by_execution_id: created,
    });

    const fromNew = await press(`/api/v1/staff/executions/${created}/replay`);
    expect(fromNew.statusCode, fromNew.body).toBe(200);
    expect(await executionsOf(e.conversationId)).toBe(3);
  });

  it("a press that was refused for another reason does not take the place", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "done" });

    const refused = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(refused.statusCode, refused.body).toBe(409);
    expect((refused.json() as Refused).error.details).not.toHaveProperty(
      "replaced_by_execution_id",
    );

    await setStatus(e.executionId, "error");
    const next = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(next.statusCode, next.body).toBe(200);
  });
});

describe("more presses at once than the pool has connections (30, and 20)", () => {
  const PRESSES = 30;
  /** Far under the 10 s a request waits for a connection of the pool, and above a slow machine. */
  const QUICK_MS = 2_500;

  const many = (url: (n: number) => string) =>
    Promise.all(Array.from({ length: PRESSES }, (_, n) => press(url(n))));

  /** Another person's read, asked while the presses run: how long it took. */
  async function readMeanwhile(executionId: string): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    const read = await app.inject({
      method: "GET",
      url: `/api/v1/staff/executions/${executionId}`,
      headers: { authorization: `Bearer ${await staffToken()}` },
    });
    expect(read.statusCode, read.body).toBe(200);
    return Date.now() - startedAt;
  }

  async function jobsOf(executionIds: string[]): Promise<number> {
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const jobs = await Promise.all(
      executionIds.map((id) => getExecutionDispatchQueue().getJob(id)),
    );
    return jobs.filter(Boolean).length;
  }

  async function newExecutionsOf(conversationId: string, old: string): Promise<string[]> {
    const r = await pool.query<{ id: string }>(
      `SELECT id FROM executions WHERE conversation_id = $1 AND id <> $2`,
      [conversationId, old],
    );
    return r.rows.map((row) => row.id);
  }

  it.each(ROUTES)(
    "%s of one execution in %s: one new execution, the others name it, a read is quick",
    async (_name, status, url) => {
      const org = await seedOrganization();
      const e = await seedDeliverableExecution(org, { owner: "queue", status });

      const [answers, readMs] = await Promise.all([
        many(() => url(e.executionId)),
        readMeanwhile(e.executionId),
      ]);

      const won = answers.filter((a) => a.statusCode === 200);
      const lost = answers.filter((a) => a.statusCode === 409);
      expect([won.length, lost.length], answers.map((a) => a.statusCode).join(" ")).toEqual([
        1,
        PRESSES - 1,
      ]);
      const created = (won[0]!.json() as Won).new_execution_id;
      for (const refusal of lost) {
        expect((refusal.json() as Refused).error).toMatchObject({
          code: "CONFLICT",
          details: { execution_id: e.executionId, replaced_by_execution_id: created },
        });
      }
      expect(await newExecutionsOf(e.conversationId, e.executionId)).toEqual([created]);
      expect(await jobsOf([created])).toBe(1);
      expect(await ledgerOf(e.executionId)).toBe(1);
      expect(readMs).toBeLessThan(QUICK_MS);
    },
  );

  it("of as many different executions: each makes its own, and a read is quick", async () => {
    const org = await seedOrganization();
    const seeded: Array<{ conversationId: string; executionId: string }> = [];
    for (let n = 0; n < PRESSES; n++) {
      seeded.push(await seedDeliverableExecution(org, { owner: "queue", status: "error" }));
    }

    const [answers, readMs] = await Promise.all([
      many((n) => `/api/v1/staff/executions/${seeded[n]!.executionId}/replay`),
      readMeanwhile(seeded[0]!.executionId),
    ]);

    expect(answers.map((a) => a.statusCode)).toEqual(Array(PRESSES).fill(200));
    expect(await jobsOf(answers.map((a) => (a.json() as Won).new_execution_id))).toBe(PRESSES);
    expect(readMs).toBeLessThan(QUICK_MS);
  });

  it("while another process holds the execution: refused after a moment, holding nothing", async () => {
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `staff_replace|${e.executionId}`,
      ]);

      const [answers, readMs] = await Promise.all([
        many(() => `/api/v1/staff/executions/${e.executionId}/replay`),
        readMeanwhile(e.executionId),
      ]);

      expect(answers.map((a) => a.statusCode)).toEqual(Array(PRESSES).fill(409));
      const { error } = answers[0]!.json() as Refused;
      expect(error).toMatchObject({ code: "CONFLICT", details: { execution_id: e.executionId } });
      expect(error.details).not.toHaveProperty("replaced_by_execution_id");
      expect(readMs).toBeLessThan(QUICK_MS);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect(await executionsOf(e.conversationId)).toBe(1);
    const next = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(next.statusCode, next.body).toBe(200);
  });
});

describe("the new execution is handed to the AI service once all of it is written", () => {
  interface Written {
    status: string;
    guard: string | null;
    ledger: number;
  }

  async function writtenOf(executionId: string, replaced: string): Promise<Written> {
    const r = await pool.query<Written>(
      `SELECT e.status, ps.active_execution_id AS guard,
              (SELECT count(*)::int FROM staff_manual_actions
                WHERE execution_id = $2
                  AND result_snapshot_json->>'new_execution_id' = $1::text) AS ledger
         FROM executions e
         LEFT JOIN conversation_pipeline_state ps ON ps.conversation_id = e.conversation_id
        WHERE e.id = $1::uuid`,
      [executionId, replaced],
    );
    return r.rows[0]!;
  }

  it("the queue is asked after the commit, with the timeout already able to end it", async () => {
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
    const queue = getExecutionDispatchQueue();
    const add = queue.add.bind(queue);
    const seen: Written[] = [];
    const spy = vi.spyOn(queue, "add").mockImplementation(async (name, payload, options) => {
      seen.push(await writtenOf(payload.execution_id, e.executionId));
      return add(name, payload, options);
    });
    try {
      const answer = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
      expect(answer.statusCode, answer.body).toBe(200);
      const created = (answer.json() as Won).new_execution_id;
      expect(seen).toEqual([{ status: "dispatching", guard: created, ledger: 1 }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("when the queue refuses it, it ends in error, frees the conversation and may be replayed", async () => {
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const org = await seedOrganization();
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
    const spy = vi
      .spyOn(getExecutionDispatchQueue(), "add")
      .mockRejectedValueOnce(new Error("queue unavailable"));
    let failed: LightMyRequestResponse;
    try {
      failed = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    } finally {
      spy.mockRestore();
    }
    expect(failed.statusCode, failed.body).toBe(500);

    const again = await press(`/api/v1/staff/executions/${e.executionId}/replay`);
    expect(again.statusCode, again.body).toBe(409);
    const created = (again.json() as Refused).error.details!["replaced_by_execution_id"] as string;
    expect(await writtenOf(created, e.executionId)).toEqual({
      status: "error",
      guard: null,
      ledger: 1,
    });
    const owner = await pool.query<{ current_owner_type: string }>(
      `SELECT current_owner_type FROM conversations WHERE id = $1`,
      [e.conversationId],
    );
    expect(owner.rows[0]!.current_owner_type).toBe("queue");

    const fromNew = await press(`/api/v1/staff/executions/${created}/replay`);
    expect(fromNew.statusCode, fromNew.body).toBe(200);
  });
});
