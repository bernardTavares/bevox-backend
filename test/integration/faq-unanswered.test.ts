/**
 * Integration test — the FAQ's waiting line fed by the harness callback
 * POST /api/v1/executions/:id/complete (harness contract 1.3.0).
 *
 *   - `knowledge_gaps` (searches of the knowledge base that found nothing)
 *     become `waiting` rows of `faq_unanswered`, with the text, the mode and
 *     the conversation of the execution;
 *   - the text of a search goes nowhere else: not to the execution's
 *     `result_payload`, not to the audit trail, not to a log line;
 *   - a human handoff (`no_knowledge_match`, `sensitive_topic`) sends the
 *     conversation to the human queue as before;
 *   - a malformed `knowledge_gaps` never fails the callback, and what is
 *     valid in it is stored.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`, with a real
 * execution and its real token hash. Every text is invented; the token is
 * random bytes made at run time.
 *
 * Logs: the app and the root logger write at trace level into an in-memory
 * list (pino's stream symbol, which every child logger inherits), so a case
 * can check that no line carries the text of a search.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-unanswered.test.ts
 */
import { createHash, randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

/** Part of every search text of this file: what must never leave the waiting line. */
const MARKER = "MARKER-unanswered-7f3a";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let newId: () => string;
let orgId: string;

const logLines: string[] = [];

interface UnansweredRow {
  organization_id: string;
  execution_id: string;
  conversation_id: string | null;
  mode: string;
  query_text: string | null;
  best_score: number | null;
  status: string;
  text_erased_at: Date | null;
}

type Mode = "manual_assisted" | "autonomous_supervised";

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
  // Verbose, so the check that no line carries a search sees as much as possible.
  process.env.LOG_LEVEL = "trace";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { __resetLoggerForTests, logger } = await import("@/shared/logger.js");
  __resetLoggerForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  // The routes log through the app's logger; the modules behind them through
  // the root logger. Both are captured.
  captureLogs(app.log);
  captureLogs(logger());

  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  orgId = newId();
  await pool.query(
    `INSERT INTO organizations
       (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [orgId],
  );
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_unanswered`);
  logLines.length = 0;
});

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

// ----- Helpers -----

/** Sends every line the logger writes to `logLines` instead of stdout. */
function captureLogs(log: unknown): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (log as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * A customer, a conversation owned by the AI with its pipeline row, and an
 * execution in `processing` that holds the conversation guard. The token is
 * made here; only its hash is stored, as in production.
 */
async function seedExecution(
  mode: Mode,
): Promise<{ executionId: string; token: string; conversationId: string }> {
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Example Customer')`,
    [customerId, orgId],
  );
  const conversationId = newId();
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,'open','ai')`,
    [conversationId, orgId, customerId],
  );
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status,
        version, active_execution_id)
     VALUES ($1,$2,$3,$4,'idle','1',NULL)`,
    [newId(), orgId, conversationId, `channel:wa:example:${conversationId}`],
  );
  const executionId = newId();
  const token = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms)
     VALUES ($1,$2,$3,$4,'processing',$5,'http://harness.invalid',120000)`,
    [executionId, orgId, conversationId, mode, sha256(token)],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state
        SET active_execution_id = $1, pipeline_status = 'processing'
      WHERE conversation_id = $2`,
    [executionId, conversationId],
  );
  return { executionId, token, conversationId };
}

/** POST /complete with an answer; `body` overrides or adds fields. */
function complete(
  execution: { executionId: string; token: string },
  body: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: `/api/v1/executions/${execution.executionId}/complete`,
    headers: { "x-execution-token": execution.token },
    payload: {
      response_text: "I will check that with the team.",
      sentiment: "neutral",
      strategy: "react",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      ...body,
    },
  });
}

/** The waiting-line rows of an execution, by their text. */
async function unansweredOf(executionId: string): Promise<UnansweredRow[]> {
  const r = await pool.query<UnansweredRow>(
    `SELECT organization_id, execution_id, conversation_id, mode, query_text, best_score,
            status, text_erased_at
       FROM faq_unanswered
      WHERE execution_id = $1
      ORDER BY query_text`,
    [executionId],
  );
  return r.rows;
}

async function executionOf(
  executionId: string,
): Promise<{ status: string; result: Record<string, unknown>; result_text: string }> {
  const r = await pool.query<{
    status: string;
    result: Record<string, unknown>;
    result_text: string;
  }>(
    `SELECT status, result_payload AS result, result_payload::text AS result_text
       FROM executions WHERE id = $1`,
    [executionId],
  );
  return r.rows[0]!;
}

async function ownerOf(
  conversationId: string,
): Promise<{ status: string; current_owner_type: string }> {
  const r = await pool.query<{ status: string; current_owner_type: string }>(
    `SELECT status, current_owner_type FROM conversations WHERE id = $1`,
    [conversationId],
  );
  return r.rows[0]!;
}

async function handoffAudit(
  conversationId: string,
): Promise<Array<{ action: string; actor_type: string; reason: string | null }>> {
  const r = await pool.query<{ action: string; actor_type: string; reason: string | null }>(
    `SELECT action, actor_type::text AS actor_type, after_json->>'reason' AS reason
       FROM audit_events
      WHERE entity_type = 'conversation' AND entity_id = $1
      ORDER BY created_at`,
    [conversationId],
  );
  return r.rows;
}

/** Every audit event about the execution or its conversation, as one text. */
async function auditTextOf(executionId: string, conversationId: string): Promise<string> {
  const r = await pool.query<{ event: string }>(
    `SELECT row_to_json(a)::text AS event
       FROM audit_events a
      WHERE a.execution_id = $1 OR a.entity_id IN ($1, $2)`,
    [executionId, conversationId],
  );
  return r.rows.map((row) => row.event).join("\n");
}

// ----- Cases -----

describe("/complete stores the searches that found nothing", () => {
  it("two gaps become two waiting rows, and their text goes nowhere else", async () => {
    const e = await seedExecution("manual_assisted");
    const cards = `Do you accept credit cards? ${MARKER}`;
    const parking = `Is there parking nearby? ${MARKER}`;

    const res = await complete(e, {
      knowledge_gaps: [
        { mode: "tool", query: cards, best_score: 0.41 },
        { mode: "auto", query: parking, best_score: null },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    expect(res.body).not.toContain(MARKER);

    expect(await unansweredOf(e.executionId)).toEqual([
      {
        organization_id: orgId,
        execution_id: e.executionId,
        conversation_id: e.conversationId,
        mode: "tool",
        query_text: cards,
        best_score: 0.41,
        status: "waiting",
        text_erased_at: null,
      },
      {
        organization_id: orgId,
        execution_id: e.executionId,
        conversation_id: e.conversationId,
        mode: "auto",
        query_text: parking,
        best_score: null,
        status: "waiting",
        text_erased_at: null,
      },
    ]);

    // The stored result is what it was before 1.3.0: no key, no text.
    const execution = await executionOf(e.executionId);
    expect(execution.status).toBe("waiting_approval");
    expect(execution.result).not.toHaveProperty("knowledge_gaps");
    expect(execution.result).toMatchObject({
      response_text: "I will check that with the team.",
      strategy: "react",
    });
    expect(execution.result_text).not.toContain(MARKER);
    expect(execution.result_text).not.toContain("knowledge_gaps");

    // Nor the audit trail, nor any log line.
    const audit = await auditTextOf(e.executionId, e.conversationId);
    expect(audit).toContain("execution.complete.waiting_approval");
    expect(audit).not.toContain(MARKER);
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("a body without knowledge_gaps stores nothing", async () => {
    const e = await seedExecution("manual_assisted");

    const res = await complete(e, {});

    expect(res.statusCode, res.body).toBe(200);
    expect(await unansweredOf(e.executionId)).toEqual([]);
  });

  it("the row is stored under the organization of the execution, whatever the body names", async () => {
    const e = await seedExecution("manual_assisted");
    const otherOrgId = newId();
    await pool.query(
      `INSERT INTO organizations
         (id, name, business_name, niche, timezone, currency, locale)
       VALUES ($1,'Other Organization','Other Organization','clinic','America/Sao_Paulo','BRL','pt-BR')`,
      [otherOrgId],
    );

    const res = await complete(e, {
      organization_id: otherOrgId,
      knowledge_gaps: [{ mode: "tool", query: `Do you open on Sundays? ${MARKER}`, best_score: 0 }],
    });

    expect(res.statusCode, res.body).toBe(200);
    const rows = await pool.query<{ organization_id: string; execution_id: string }>(
      `SELECT organization_id, execution_id FROM faq_unanswered`,
    );
    expect(rows.rows).toEqual([{ organization_id: orgId, execution_id: e.executionId }]);
  });
});

describe("/complete with a human handoff (contract 1.3.0)", () => {
  it("no_knowledge_match with one gap: the row is stored and the conversation goes to the queue", async () => {
    const e = await seedExecution("autonomous_supervised");
    const query = `Do you sell gift cards? ${MARKER}`;

    const res = await complete(e, {
      response_text: "",
      strategy: "request-human",
      handoff_reason: "no_knowledge_match",
      knowledge_gaps: [{ mode: "auto", query, best_score: 0.18 }],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(await unansweredOf(e.executionId)).toEqual([
      {
        organization_id: orgId,
        execution_id: e.executionId,
        conversation_id: e.conversationId,
        mode: "auto",
        query_text: query,
        best_score: 0.18,
        status: "waiting",
        text_erased_at: null,
      },
    ]);
    expect(await ownerOf(e.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffAudit(e.conversationId)).toEqual([
      {
        action: "conversation.handoff_request_human",
        actor_type: "ai",
        reason: "no_knowledge_match",
      },
    ]);
    const execution = await executionOf(e.executionId);
    expect(execution.status).toBe("done");
    expect(execution.result).toMatchObject({
      handoff_reason: "no_knowledge_match",
      escalated: "request_human",
    });
    expect(execution.result_text).not.toContain(MARKER);
    expect(await auditTextOf(e.executionId, e.conversationId)).not.toContain(MARKER);
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("sensitive_topic with an empty answer is accepted: queue, and the stored result carries the reason", async () => {
    const e = await seedExecution("autonomous_supervised");

    const res = await complete(e, {
      response_text: "",
      strategy: "request-human",
      handoff_reason: "sensitive_topic",
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(await ownerOf(e.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffAudit(e.conversationId)).toEqual([
      {
        action: "conversation.handoff_request_human",
        actor_type: "ai",
        reason: "sensitive_topic",
      },
    ]);
    const execution = await executionOf(e.executionId);
    expect(execution.status).toBe("done");
    expect(execution.result).toMatchObject({
      response_text: "",
      strategy: "request-human",
      handoff_reason: "sensitive_topic",
      escalated: "request_human",
    });
    expect(await unansweredOf(e.executionId)).toEqual([]);
  });
});

describe("a malformed knowledge_gaps never fails the callback", () => {
  const gap = (n: number) => ({
    mode: "tool",
    query: `Example question ${n} ${MARKER}`,
    best_score: n / 10,
  });

  it("a string stores nothing", async () => {
    const e = await seedExecution("manual_assisted");

    const res = await complete(e, { knowledge_gaps: `Do you accept credit cards? ${MARKER}` });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    expect(await unansweredOf(e.executionId)).toEqual([]);
    expect((await executionOf(e.executionId)).result_text).not.toContain(MARKER);
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("one valid and one invalid item store the valid one", async () => {
    const e = await seedExecution("manual_assisted");

    const res = await complete(e, {
      knowledge_gaps: [
        { mode: "manual", query: `Not a known mode ${MARKER}`, best_score: 1 },
        gap(1),
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    const rows = await unansweredOf(e.executionId);
    expect(rows.map((row) => row.query_text)).toEqual([gap(1).query]);
    expect(rows[0]).toMatchObject({ mode: "tool", status: "waiting", best_score: 0.1 });
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("a query over 1000 characters is dropped, not cut", async () => {
    const e = await seedExecution("manual_assisted");

    const res = await complete(e, {
      knowledge_gaps: [{ ...gap(1), query: `${MARKER} ${"q".repeat(1000)}` }, gap(2)],
    });

    expect(res.statusCode, res.body).toBe(200);
    expect((await unansweredOf(e.executionId)).map((row) => row.query_text)).toEqual([
      gap(2).query,
    ]);
  });

  it("six valid items store the first five", async () => {
    const e = await seedExecution("manual_assisted");

    const res = await complete(e, { knowledge_gaps: [1, 2, 3, 4, 5, 6].map(gap) });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    expect((await unansweredOf(e.executionId)).map((row) => row.query_text)).toEqual(
      [1, 2, 3, 4, 5].map((n) => gap(n).query),
    );
    expect(logLines.join("\n")).not.toContain(MARKER);
  });

  it("a write that fails does not change the answer, and its log line has no text", async () => {
    const e = await seedExecution("manual_assisted");
    // The waiting line is out of reach for this one callback.
    await pool.query(`ALTER TABLE faq_unanswered RENAME TO faq_unanswered_away`);
    let res: LightMyRequestResponse;
    try {
      res = await complete(e, { knowledge_gaps: [gap(1), gap(2)] });
    } finally {
      await pool.query(`ALTER TABLE faq_unanswered_away RENAME TO faq_unanswered`);
    }

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    expect((await executionOf(e.executionId)).status).toBe("waiting_approval");
    expect(await unansweredOf(e.executionId)).toEqual([]);

    const failures = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["msg"] === "faq: storing the unanswered searches failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      organization_id: orgId,
      execution_id: e.executionId,
      count: 2,
      // undefined_table
      sqlstate: "42P01",
    });
    expect(logLines.join("\n")).not.toContain(MARKER);
  });
});
