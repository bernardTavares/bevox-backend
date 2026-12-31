/**
 * Teste de integração — contrato backend ↔ bevox-harness (Task 6, PRD §10.4).
 *
 * SP-3 Phase 2 (ADR-019): o harness é `organization_id`-native; a ponte
 * resolveOrganizationId foi colapsada. O backend despacha/lê
 * `organization_id` diretamente, sem tradução.
 *
 * Cobre:
 *   - harness STUB faz POST /api/v1/executions/:id/complete (campo tenant
 *     `organization_id`) com X-Execution-Token válido → 200, a linha
 *     `executions` transita dispatching→completing→done/waiting_approval,
 *     uma linha `audit_events` é escrita;
 *   - token inválido → 401;
 *   - o dispatcher enfileira um job `bevox.execution.dispatch` cujo payload
 *     valida contra DispatchPayloadSchema E cujo `organization_id` é o UUID
 *     da organização diretamente (sem `workspace_id`, sem transformação).
 */

import { createHash, randomBytes } from "node:crypto";

import { vi } from "vitest";

// The gateway that sends an answer to the customer. It is the real client
// (which reaches nothing here) unless a case says what it answers.
const gateway = vi.hoisted(() => ({
  answer: null as null | (() => unknown),
}));
vi.mock("@/modules/channels/metaapi/client.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, (...args: unknown[]) => unknown>>();
  return {
    ...actual,
    sendMessage: (...args: unknown[]) =>
      gateway.answer ? gateway.answer() : actual["sendMessage"]!(...args),
  };
});

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";

import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;

let orgId: string;
let convId: string;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Seeds a customer, a conversation and its pipeline row (guard free). */
async function seedConversation(opts: {
  owner: "ai" | "queue" | "user";
}): Promise<{ conversationId: string; conversationKey: string }> {
  const { uuidv7 } = await import("@/shared/uuid.js");
  const customerId = uuidv7();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Cliente O')`,
    [customerId, orgId],
  );
  const conversationId = uuidv7();
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,$4,$5)`,
    [conversationId, orgId, customerId, opts.owner === "ai" ? "open" : "waiting_human", opts.owner],
  );
  const conversationKey = `channel:wa:acc-o:${conversationId}`;
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status,
        version, active_execution_id)
     VALUES ($1,$2,$3,$4,'idle','1',NULL)`,
    [uuidv7(), orgId, conversationId, conversationKey],
  );
  return { conversationId, conversationKey };
}

/** Inserts an execution of the conversation and points the guard at it. */
async function seedGuardedExecution(
  conversationId: string,
  opts: { mode: "manual_assisted" | "autonomous_supervised"; status: string },
): Promise<{ executionId: string; token: string }> {
  const { uuidv7 } = await import("@/shared/uuid.js");
  const executionId = uuidv7();
  const token = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms)
     VALUES ($1,$2,$3,$4,$5,$6,'http://h.local',120000)`,
    [executionId, orgId, conversationId, opts.mode, opts.status, sha256(token)],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state
        SET active_execution_id = $1, pipeline_status = 'processing'
      WHERE conversation_id = $2`,
    [executionId, conversationId],
  );
  return { executionId, token };
}

/** Opens a buffer window with one message already counted. */
async function seedOpenWindow(conversationId: string, conversationKey: string): Promise<string> {
  const { uuidv7 } = await import("@/shared/uuid.js");
  const id = uuidv7();
  await pool.query(
    `INSERT INTO buffer_windows
       (id, organization_id, conversation_id, conversation_key, window_sequence,
        state, cutoff_at, message_count)
     VALUES ($1,$2,$3,$4,1,'open', now(), 1)`,
    [id, orgId, conversationId, conversationKey],
  );
  return id;
}

/** A UUIDv7 whose timestamp is `atMs`: a message recorded at that instant. */
async function recordedAt(atMs: number): Promise<string> {
  const { uuidv7 } = await import("@/shared/uuid.js");
  const hex = atMs.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${uuidv7().slice(14)}`;
}

/**
 * Inserts `count` inbound text messages, oldest first ("message 1" … "message
 * N"), each recorded in a millisecond of its own: two ids of the same
 * millisecond have no order between them.
 */
async function seedMessages(conversationKey: string, count: number): Promise<void> {
  const { uuidv7 } = await import("@/shared/uuid.js");
  for (let i = 1; i <= count; i++) {
    const id = await recordedAt(Date.now() - (count - i));
    await pool.query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text,
          message_created_at)
       VALUES ($1,$2,$3,'incoming',$4, now() - make_interval(secs => $5))`,
      [id, conversationKey, `wamid.${uuidv7()}`, `message ${i}`, count - i],
    );
  }
}

/**
 * Gives the conversation the file shares back to the AI: a case before may
 * have left it with the team, and the AI does not speak in one it lost.
 */
async function theAiHasTheConversation(): Promise<void> {
  await pool.query(
    `UPDATE conversations
        SET status = 'open', current_owner_type = 'ai', current_owner_id = NULL WHERE id = $1`,
    [convId],
  );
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

async function windowOf(
  bufferWindowId: string,
): Promise<{ state: string; latest_execution_status: string | null }> {
  const r = await pool.query<{ state: string; latest_execution_status: string | null }>(
    `SELECT state, latest_execution_status FROM buffer_windows WHERE id = $1`,
    [bufferWindowId],
  );
  return r.rows[0]!;
}

async function activeExecutionOf(conversationId: string): Promise<string | null> {
  const r = await pool.query<{ active_execution_id: string | null }>(
    `SELECT active_execution_id FROM conversation_pipeline_state WHERE conversation_id = $1`,
    [conversationId],
  );
  return r.rows[0]!.active_execution_id;
}

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({
      POSTGRES_DB: PG_DB,
      POSTGRES_USER: PG_USER,
      POSTGRES_PASSWORD: PG_PASSWORD,
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();

  redisContainer = await new GenericContainer(REDIS_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .withStartupTimeout(60_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(
    5432,
  )}/${PG_DB}`;
  const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;

  process.env.NODE_ENV = "test";
  // This suite does not use the Clerk test-seam header (its auth is
  // X-Execution-Token, a different mechanism), so the flag is not
  // strictly required here. Set it for consistency with the rest of
  // the integration suite and to document that NODE_ENV=test alone
  // is no longer sufficient to enable any Clerk/org-scope test seam
  // (finding test-seam-auth-bypass-on-nodeenv-test).
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  const { uuidv7 } = await import("@/shared/uuid.js");
  orgId = uuidv7();
  await pool.query(
    `INSERT INTO organizations
       (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Org H','Org H LTDA','clinica','America/Sao_Paulo','BRL','pt-BR')`,
    [orgId],
  );
  // The approver (the test seam's login) is let in only with an active
  // membership in the organization.
  await seedMember(pool, { organizationId: orgId, role: "owner" });

  // executions.conversation_id is a NOT NULL FK to conversations (active since
  // Marco 2), and conversations.customer_id a NOT NULL FK to customers. Seed
  // the minimal chain once so executions inserts satisfy the FK.
  const customerId = uuidv7();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Cliente H')`,
    [customerId, orgId],
  );
  convId = uuidv7();
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,'open','ai')`,
    [convId, orgId, customerId],
  );
}, 180_000);

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

describe("backend → harness dispatch (BullMQ)", () => {
  it("enqueues a bevox.execution.dispatch job validating DispatchPayloadSchema with organization_id direct", async () => {
    const { dispatchExecution } = await import("@/integration/harness-dispatcher.js");
    const { DispatchPayloadSchema } = await import("@/integration/harness-dispatch.schema.js");
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");

    const { execution_id, payload } = await dispatchExecution({
      organizationId: orgId,
      executionMode: "manual_assisted",
      conversation: {
        id: convId,
        channel_account_id: (await import("@/shared/uuid.js")).uuidv7(),
      },
      messages: [{ role: "user", content: "Olá, quero agendar" }],
      context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
      agentConfig: { default_model: "openai/gpt-4o-mini", system_prompt: "You are helpful." },
      skills: ["scheduler"],
    });

    // Payload validates against the canonical schema. The tenant field is
    // `organization_id` and carries the org UUID directly (no translation).
    const parsed = DispatchPayloadSchema.parse(payload);
    expect(parsed.execution_id).toBe(execution_id);
    expect(parsed.organization_id).toBe(orgId);
    expect((parsed as Record<string, unknown>).workspace_id).toBeUndefined();

    // The executions row exists and carries the token hash.
    const row = await pool.query<{ status: string; execution_token_hash: string }>(
      `SELECT status, execution_token_hash FROM executions WHERE id = $1`,
      [execution_id],
    );
    expect(row.rowCount).toBe(1);
    expect(row.rows[0]!.status).toBe("dispatching");

    // Job is enqueued under the canonical queue with jobId = execution_id-derived.
    const queue = getExecutionDispatchQueue();
    const job = await queue.getJob(execution_id);
    expect(job).toBeTruthy();
    expect(DispatchPayloadSchema.parse(job!.data).organization_id).toBe(orgId);
  });

  // Contract: bevox-agent-harness `openapi/agent-harness-v1.yaml`,
  // `ConversationMessage` = `{role, content}`; the harness accepts extra keys
  // (passthrough). `message_id` is an opaque id: the backend fills it with the
  // native channel id (`message_records.external_message_id`), never a UUID.
  it("dispatches messages whose message_id is a native WhatsApp id (wamid…)", async () => {
    const { dispatchExecution } = await import("@/integration/harness-dispatcher.js");
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const wamid = "wamid.HBgNNTUxMTk4ODg4Nzc3NxUCABIYFjNFQjBGNDY4QzJBRTE5NkU5RDcwOEEA";

    const { execution_id, payload } = await dispatchExecution({
      organizationId: orgId,
      executionMode: "manual_assisted",
      conversation: { id: convId, channel_account_id: uuidv7() },
      messages: [{ role: "user", content: "Oi, tem horário amanhã?", message_id: wamid }],
      context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
      agentConfig: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
    });

    expect(payload.messages[0]?.message_id).toBe(wamid);
    const job = await getExecutionDispatchQueue().getJob(execution_id);
    expect(job?.data.messages[0]?.message_id).toBe(wamid);
  });

  it("a payload rejected by wire validation leaves no orphan 'pending' execution", async () => {
    const { dispatchExecution } = await import("@/integration/harness-dispatcher.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const countForConv = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM executions WHERE conversation_id = $1`,
            [convId],
          )
        ).rows[0]!.n,
      );

    const before = await countForConv();
    await expect(
      dispatchExecution({
        organizationId: orgId,
        executionMode: "manual_assisted",
        conversation: { id: convId, channel_account_id: uuidv7() },
        messages: [], // violates DispatchPayloadSchema.messages.min(1)
        context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
        agentConfig: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
      }),
    ).rejects.toThrow();
    expect(await countForConv()).toBe(before);
  });

  // Dispatch-contract amendment (PRD §10.4, aceito 2026-06-03).
  it("carries deadline_ms = dispatched_at(DB) + processing_timeout_ms and threads original_execution_id on replay", async () => {
    const { dispatchExecution } = await import("@/integration/harness-dispatcher.js");
    const { uuidv7 } = await import("@/shared/uuid.js");

    const baseInput = () => ({
      organizationId: orgId,
      executionMode: "manual_assisted" as const,
      conversation: { id: convId, channel_account_id: uuidv7() },
      messages: [{ role: "user" as const, content: "Oi" }],
      context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
      agentConfig: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
    });

    // Normal dispatch: absolute deadline aligned to the DB clock; no lineage.
    const normal = await dispatchExecution(baseInput());
    expect(typeof normal.payload.deadline_ms).toBe("number");
    const r1 = await pool.query<{
      dispatched_at: Date;
      processing_timeout_ms: number;
      original_execution_id: string | null;
    }>(
      `SELECT dispatched_at, processing_timeout_ms, original_execution_id
         FROM executions WHERE id = $1`,
      [normal.execution_id],
    );
    expect(normal.payload.deadline_ms).toBe(
      r1.rows[0]!.dispatched_at.getTime() + r1.rows[0]!.processing_timeout_ms,
    );
    expect(normal.payload.original_execution_id).toBeUndefined();
    expect(r1.rows[0]!.original_execution_id).toBeNull();

    // Replay dispatch: the lineage root flows to both payload and column.
    const root = uuidv7();
    const replay = await dispatchExecution({ ...baseInput(), originalExecutionId: root });
    expect(replay.payload.original_execution_id).toBe(root);
    const r2 = await pool.query<{ original_execution_id: string | null }>(
      `SELECT original_execution_id FROM executions WHERE id = $1`,
      [replay.execution_id],
    );
    expect(r2.rows[0]!.original_execution_id).toBe(root);
  });
});

describe("staff-ops lineage — findExecutionForAction surfaces original_execution_id", () => {
  it("returns the lineage root when set", async () => {
    const { findExecutionForAction } = await import("@/modules/staff-ops/actions.repository.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const root = uuidv7();
    const child = uuidv7();
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms,
          original_execution_id)
       VALUES ($1,$2,$3,'manual_assisted','dead_letter',$4,'http://h.local',120000,$5)`,
      [child, orgId, convId, sha256(randomBytes(32).toString("hex")), root],
    );
    const row = await findExecutionForAction(child);
    expect(row?.original_execution_id).toBe(root);
  });
});

// Dispatch-contract amendment (PRD §10.4 + ADR-019 Amendment 1, aceito
// 2026-06-03): /status='dead_letter' is the authoritative, idempotent
// terminal transition. It wins over `error` (and any non-`done` state), is a
// no-op over `done`/`cancelled`/`dead_letter`, and NEVER overwrites `done`.
// Its token auth resolves the execution regardless of status (Option 2 —
// dead-letter-aware lookup), so a terminal execution can still be dead-lettered.
describe("harness → backend /status dead_letter (authoritative transition)", () => {
  async function makeExecutionAt(status: string): Promise<{ id: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const id = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'manual_assisted',$4,$5,'http://h.local',120000)`,
      [id, orgId, convId, status, sha256(token)],
    );
    return { id, token };
  }
  // POST is the contract method (bevox-agent-harness openapi/agent-harness-v1.yaml
  // declares `post` on /status; the harness `updateStatus` sends POST).
  function postDeadLetter(id: string, token: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "dead_letter" },
    });
  }
  async function statusOf(id: string): Promise<string> {
    const r = await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
      id,
    ]);
    return r.rows[0]!.status;
  }
  async function retryExhaustedCount(id: string): Promise<number> {
    const r = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_events
        WHERE execution_id = $1 AND action = 'retry_exhausted'`,
      [id],
    );
    return Number(r.rows[0]!.n);
  }

  it("wins over 'error' → dead_letter (200) + one retry_exhausted audit", async () => {
    const { id, token } = await makeExecutionAt("error");
    const res = await postDeadLetter(id, token);
    expect(res.statusCode, res.body).toBe(200);
    expect(await statusOf(id)).toBe("dead_letter");
    expect(await retryExhaustedCount(id)).toBe(1);
  });

  it("wins over a live state ('processing') → dead_letter", async () => {
    const { id, token } = await makeExecutionAt("processing");
    expect((await postDeadLetter(id, token)).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("dead_letter");
  });

  it("NEVER overwrites 'done' (stays done, 200, no retry_exhausted)", async () => {
    const { id, token } = await makeExecutionAt("done");
    expect((await postDeadLetter(id, token)).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("done");
    expect(await retryExhaustedCount(id)).toBe(0);
  });

  it("is idempotent on re-POST (still dead_letter, exactly one retry_exhausted)", async () => {
    const { id, token } = await makeExecutionAt("error");
    await postDeadLetter(id, token);
    const res2 = await postDeadLetter(id, token);
    expect(res2.statusCode).toBe(200);
    expect(await statusOf(id)).toBe("dead_letter");
    expect(await retryExhaustedCount(id)).toBe(1);
  });

  it("no-ops on 'cancelled' (human decision prevails, 200)", async () => {
    const { id, token } = await makeExecutionAt("cancelled");
    expect((await postDeadLetter(id, token)).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("cancelled");
  });
});

// A dead letter is a failed execution, so it follows the rule of a failed
// /complete: the conversation goes to the human queue, an audit event records
// why, and nothing is sent to the customer. Only while the AI still owns the
// conversation, and before the guard is released, so that a message that
// arrived meanwhile is not dispatched to the AI.
describe("harness → backend /status dead_letter hands the conversation to the queue", () => {
  function postDeadLetter(executionId: string, token: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${executionId}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "dead_letter" },
    });
  }

  async function executionStatus(executionId: string): Promise<string> {
    const r = await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
      executionId,
    ]);
    return r.rows[0]!.status;
  }

  interface HandoffEvent {
    action: string;
    actor_type: string;
    reason: string | null;
    execution_id: string | null;
  }

  async function handoffEvents(conversationId: string): Promise<HandoffEvent[]> {
    const r = await pool.query<HandoffEvent>(
      `SELECT action, actor_type::text AS actor_type, after_json->>'reason' AS reason,
              execution_id
         FROM audit_events
        WHERE entity_type = 'conversation' AND entity_id = $1
        ORDER BY created_at`,
      [conversationId],
    );
    return r.rows;
  }

  it("moves an AI-owned conversation to the queue and audits the reason once", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });

    const res = await postDeadLetter(e.executionId, e.token);

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "transitioned" });
    expect(await executionStatus(e.executionId)).toBe("dead_letter");
    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffEvents(c.conversationId)).toEqual([
      {
        action: "conversation.handoff_execution_failed",
        actor_type: "system",
        reason: "dead_letter",
        execution_id: e.executionId,
      },
    ]);
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
  });

  it("closes a pending window instead of dispatching it to the AI", async () => {
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { cutoffReleaseJobId } = await import("@/modules/orchestration/constants.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    const res = await postDeadLetter(e.executionId, e.token);

    expect(res.statusCode, res.body).toBe(200);
    expect(await windowOf(windowId)).toEqual({
      state: "closed",
      latest_execution_status: "skipped_owner",
    });
    expect(
      await getBufferCutoffQueue().getJob(cutoffReleaseJobId(windowId, e.executionId)),
    ).toBeUndefined();
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
  });

  it("after a failed /complete the execution still becomes dead_letter, with no second handoff event", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const completed = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${e.executionId}/complete`,
      headers: { "x-execution-token": e.token },
      payload: {
        response_text: "",
        sentiment: "neutral",
        strategy: "failed",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
    expect(completed.statusCode, completed.body).toBe(200);
    expect(await executionStatus(e.executionId)).toBe("error");

    const res = await postDeadLetter(e.executionId, e.token);

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "transitioned" });
    expect(await executionStatus(e.executionId)).toBe("dead_letter");
    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffEvents(c.conversationId)).toEqual([
      {
        action: "conversation.handoff_execution_failed",
        actor_type: "system",
        reason: "failed",
        execution_id: e.executionId,
      },
    ]);
  });

  it("leaves a conversation a person took with that person", async () => {
    const c = await seedConversation({ owner: "user" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });

    const res = await postDeadLetter(e.executionId, e.token);

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "transitioned" });
    expect(await executionStatus(e.executionId)).toBe("dead_letter");
    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "user",
    });
    expect(await handoffEvents(c.conversationId)).toEqual([]);
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
  });

  it.each([
    ["dead_letter", "noop_idempotent"],
    ["cancelled", "noop_idempotent"],
    ["done", "noop_done_anomaly"],
  ])(
    "an execution already '%s' (%s) leaves the conversation with the AI",
    async (status, outcome) => {
      const c = await seedConversation({ owner: "ai" });
      const e = await seedGuardedExecution(c.conversationId, {
        mode: "autonomous_supervised",
        status,
      });

      const res = await postDeadLetter(e.executionId, e.token);

      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, outcome });
      expect(await executionStatus(e.executionId)).toBe(status);
      expect(await ownerOf(c.conversationId)).toEqual({ status: "open", current_owner_type: "ai" });
      expect(await handoffEvents(c.conversationId)).toEqual([]);
    },
  );
});

describe("harness → backend callbacks (X-Execution-Token)", () => {
  async function makeExecution(): Promise<{ id: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const id = uuidv7();
    const token = randomBytes(32).toString("hex"); // 64 hex
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'manual_assisted','dispatching',$4,'http://harness.local',120000)`,
      [id, orgId, convId, sha256(token)],
    );
    return { id, token };
  }

  it("POST /complete with valid token → 200, dispatching→completing→waiting_approval, audit_events written", async () => {
    const { id, token } = await makeExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        organization_id: orgId,
        response_text: "Posso te ajudar a agendar.",
        sentiment: "positive",
        strategy: "direct",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        proposals: [],
      },
    });
    expect(res.statusCode, res.body).toBe(200);

    const row = await pool.query<{ status: string; result_payload: unknown }>(
      `SELECT status, result_payload FROM executions WHERE id = $1`,
      [id],
    );
    // manual_assisted → waiting_approval
    expect(row.rows[0]!.status).toBe("waiting_approval");
    expect(JSON.stringify(row.rows[0]!.result_payload)).toContain("agendar");

    const audit = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_events
        WHERE execution_id = $1 AND entity_type = 'execution'`,
      [id],
    );
    expect(Number(audit.rows[0]!.n)).toBeGreaterThanOrEqual(1);
  });

  it("autonomous_supervised /complete → status done", async () => {
    const { uuidv7 } = await import("@/shared/uuid.js");
    await theAiHasTheConversation();
    const id = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'autonomous_supervised','processing',$4,'http://h.local',120000)`,
      [id, orgId, convId, sha256(token)],
    );
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        organization_id: orgId,
        response_text: "Agendado.",
        sentiment: "neutral",
        strategy: "direct",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM executions WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]!.status).toBe("done");
  });

  it("invalid token → 401", async () => {
    const { id } = await makeExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": "0".repeat(64) },
      payload: {
        organization_id: orgId,
        response_text: "x",
        sentiment: "neutral",
        strategy: "direct",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
    expect(res.statusCode).toBe(401);
  });

  // Contract: agent-harness-v1.yaml declares `post` on /status and the
  // harness sends POST (src/integration/bevox-callback.ts). Before the fix
  // the backend served only PATCH, so every harness status call was a 404.
  it("POST /status (contract method) running → 200, execution → processing", async () => {
    const { id, token } = await makeExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "running" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM executions WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]!.status).toBe("processing");
  });

  it("POST /status dead_letter with the harness's exact body + Idempotency-Key → 200", async () => {
    const { id, token } = await makeExecution();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: {
        "x-execution-token": token,
        "idempotency-key": `harness:${id}:0:dead-letter`,
      },
      payload: {
        status: "dead_letter",
        action: "retry_exhausted",
        failedReason: "boom",
        attemptsMade: 7,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM executions WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]!.status).toBe("dead_letter");
  });

  it("PATCH /status stays as a backward-compatible alias", async () => {
    const { id, token } = await makeExecution();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "running" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM executions WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]!.status).toBe("processing");
  });
});

// Per-conversation guard (conversation_pipeline_state.active_execution_id).
// claimPipelineForCutoff requires it to be NULL, so an execution that ends
// without releasing it locks the conversation: the next cutoff never fires.
// Terminal outcomes done / error / cancelled / dead_letter must release it
// (CAS on ownership + version bump). Not released, on purpose:
//   - waiting_approval (not terminal: a human still has to decide);
//   - request-human handoff (the held guard is what keeps the AI quiet while
//     a human attends; changing that is a product decision, not this fix).
describe("conversation guard release on terminal outcomes", () => {
  async function guardedConversation(opts: {
    mode: "manual_assisted" | "autonomous_supervised";
    status: string;
  }): Promise<{ conversationId: string; executionId: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const customerId = uuidv7();
    await pool.query(
      `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Cliente G')`,
      [customerId, orgId],
    );
    const conversationId = uuidv7();
    await pool.query(
      `INSERT INTO conversations
         (id, organization_id, customer_id, status, current_owner_type)
       VALUES ($1,$2,$3,'open','ai')`,
      [conversationId, orgId, customerId],
    );
    const executionId = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,$4,$5,$6,'http://h.local',120000)`,
      [executionId, orgId, conversationId, opts.mode, opts.status, sha256(token)],
    );
    await pool.query(
      `INSERT INTO conversation_pipeline_state
         (id, organization_id, conversation_id, conversation_key, pipeline_status,
          version, active_execution_id)
       VALUES ($1,$2,$3,$4,'processing','5',$5)`,
      [uuidv7(), orgId, conversationId, `channel:wa:acc-g:${conversationId}`, executionId],
    );
    return { conversationId, executionId, token };
  }

  async function guardOf(
    conversationId: string,
  ): Promise<{ active_execution_id: string | null; version: string }> {
    const r = await pool.query<{ active_execution_id: string | null; version: string }>(
      `SELECT active_execution_id, version FROM conversation_pipeline_state
        WHERE conversation_id = $1`,
      [conversationId],
    );
    return r.rows[0]!;
  }

  async function nextCutoffClaims(conversationId: string): Promise<boolean> {
    const { claimPipelineForCutoff } = await import("@/modules/orchestration/repository.js");
    const claim = await claimPipelineForCutoff({
      conversationId,
      leaseOwner: "cutoff:test",
      leaseMs: 60_000,
    });
    return claim.claimed;
  }

  function complete(id: string, token: string, strategy = "direct") {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        response_text: "Tenho às 14h.",
        sentiment: "neutral",
        strategy,
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
  }

  function postStatus(id: string, token: string, status: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status },
    });
  }

  it("autonomous /complete (done) releases the guard and the next cutoff can claim", async () => {
    const g = await guardedConversation({ mode: "autonomous_supervised", status: "processing" });
    const res = await complete(g.executionId, g.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).status).toBe("done");

    const guard = await guardOf(g.conversationId);
    expect(guard.active_execution_id).toBeNull();
    expect(Number(guard.version)).toBeGreaterThan(5);
    expect(await nextCutoffClaims(g.conversationId)).toBe(true);
  });

  it("POST /status cancelled releases the guard", async () => {
    const g = await guardedConversation({ mode: "autonomous_supervised", status: "processing" });
    expect((await postStatus(g.executionId, g.token, "cancelled")).statusCode).toBe(200);
    expect((await guardOf(g.conversationId)).active_execution_id).toBeNull();
    expect(await nextCutoffClaims(g.conversationId)).toBe(true);
  });

  it("POST /status dead_letter releases the guard; the owner (queue) is what blocks the next cutoff", async () => {
    const g = await guardedConversation({ mode: "autonomous_supervised", status: "processing" });
    expect((await postStatus(g.executionId, g.token, "dead_letter")).statusCode).toBe(200);
    expect((await guardOf(g.conversationId)).active_execution_id).toBeNull();
    expect(await nextCutoffClaims(g.conversationId)).toBe(false);
  });

  it("manual_assisted /complete → waiting_approval keeps the guard (not terminal)", async () => {
    const g = await guardedConversation({ mode: "manual_assisted", status: "processing" });
    const res = await complete(g.executionId, g.token);
    expect(JSON.parse(res.body).status).toBe("waiting_approval");
    expect((await guardOf(g.conversationId)).active_execution_id).toBe(g.executionId);
  });

  it("request-human /complete releases the guard; the owner (queue) is what blocks the next cutoff", async () => {
    const g = await guardedConversation({ mode: "autonomous_supervised", status: "processing" });
    const res = await complete(g.executionId, g.token, "request-human");
    expect(JSON.parse(res.body).status).toBe("done");
    expect((await guardOf(g.conversationId)).active_execution_id).toBeNull();
    expect(await nextCutoffClaims(g.conversationId)).toBe(false);
  });

  it("does not clear a guard that already points to a newer execution", async () => {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const g = await guardedConversation({ mode: "autonomous_supervised", status: "processing" });
    // A staff replay/override repointed the guard to a newer execution.
    const newer = uuidv7();
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'autonomous_supervised','dispatching',$4,'http://h.local',120000)`,
      [newer, orgId, g.conversationId, sha256(randomBytes(32).toString("hex"))],
    );
    await pool.query(
      `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
      [newer, g.conversationId],
    );
    expect((await complete(g.executionId, g.token)).statusCode).toBe(200);
    expect((await guardOf(g.conversationId)).active_execution_id).toBe(newer);
  });
});

describe("buffer cutoff job ids (BullMQ)", () => {
  it("BullMQ rejects the old 'cutoff:<window>' id and accepts the new format", async () => {
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { CUTOFF_JOB_NAME, cutoffJobId } = await import("@/modules/orchestration/constants.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const windowId = uuidv7();
    const data = { buffer_window_id: windowId, conversation_id: convId };

    await expect(
      getBufferCutoffQueue().add(CUTOFF_JOB_NAME, data, {
        delay: 60_000,
        jobId: `cutoff:${windowId}`,
      }),
    ).rejects.toThrow(/Custom Id cannot contain :/);

    const job = await getBufferCutoffQueue().add(CUTOFF_JOB_NAME, data, {
      delay: 60_000,
      jobId: cutoffJobId(windowId, 1),
    });
    expect(job.id).toBe(cutoffJobId(windowId, 1));
  });

  it("each message of a window gets its own job", async () => {
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { CUTOFF_JOB_NAME, cutoffJobId } = await import("@/modules/orchestration/constants.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const windowId = uuidv7();
    const data = { buffer_window_id: windowId, conversation_id: convId };
    const queue = getBufferCutoffQueue();

    await queue.add(CUTOFF_JOB_NAME, data, { delay: 60_000, jobId: cutoffJobId(windowId, 1) });
    await queue.add(CUTOFF_JOB_NAME, data, { delay: 60_000, jobId: cutoffJobId(windowId, 2) });

    expect(await queue.getJob(cutoffJobId(windowId, 1))).toBeDefined();
    expect(await queue.getJob(cutoffJobId(windowId, 2))).toBeDefined();
  });

  it("openOrExtendBufferWindow reports the message count of the window", async () => {
    const { openOrExtendBufferWindow } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "ai" });
    const input = {
      conversationId: c.conversationId,
      conversationKey: c.conversationKey,
      organizationId: orgId,
      channelConnectionId: null,
      bufferSeconds: 5,
    };

    const first = await openOrExtendBufferWindow(input);
    const second = await openOrExtendBufferWindow(input);

    expect(first.isNew).toBe(true);
    expect(first.messageCount).toBe(1);
    expect(second.isNew).toBe(false);
    expect(second.bufferWindowId).toBe(first.bufferWindowId);
    expect(second.messageCount).toBe(2);
  });
});

describe("conversation ownership gates the dispatch", () => {
  async function runCutoff(bufferWindowId: string, conversationId: string): Promise<void> {
    const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");
    await handleCutoff({
      data: { buffer_window_id: bufferWindowId, conversation_id: conversationId },
    } as never);
  }

  async function executionsOf(conversationId: string): Promise<number> {
    const r = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM executions WHERE conversation_id = $1`,
      [conversationId],
    );
    return Number(r.rows[0]!.n);
  }

  it.each(["queue", "user"] as const)(
    "does not dispatch a conversation owned by '%s' and closes its window",
    async (owner) => {
      const c = await seedConversation({ owner });
      await seedMessages(c.conversationKey, 1);
      const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

      await runCutoff(windowId, c.conversationId);

      expect(await executionsOf(c.conversationId)).toBe(0);
      expect(await windowOf(windowId)).toEqual({
        state: "closed",
        latest_execution_status: "skipped_owner",
      });
      expect(await activeExecutionOf(c.conversationId)).toBeNull();
    },
  );

  it("dispatches a conversation owned by the AI", async () => {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 2);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    await runCutoff(windowId, c.conversationId);

    expect(await executionsOf(c.conversationId)).toBe(1);
    expect(await activeExecutionOf(c.conversationId)).not.toBeNull();
    expect(await windowOf(windowId)).toEqual({
      state: "closed",
      latest_execution_status: "dispatching",
    });
  });

  it("links the execution it dispatches to the window it cut off", async () => {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    await runCutoff(windowId, c.conversationId);

    const r = await pool.query<{ id: string; buffer_window_id: string | null }>(
      `SELECT id, buffer_window_id FROM executions WHERE conversation_id = $1`,
      [c.conversationId],
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.buffer_window_id).toBe(windowId);
    expect(r.rows[0]!.id).toBe(await activeExecutionOf(c.conversationId));
  });

  it("claimPipelineForCutoff refuses a conversation the AI does not own, even with a free guard", async () => {
    const { claimPipelineForCutoff } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "queue" });

    const claim = await claimPipelineForCutoff({
      conversationId: c.conversationId,
      leaseOwner: "cutoff-test",
      leaseMs: 60_000,
    });

    expect(claim.claimed).toBe(false);
  });
});

describe("handoff only while the AI owns the conversation", () => {
  async function handoffEvents(conversationId: string): Promise<string[]> {
    const r = await pool.query<{ reason: string }>(
      `SELECT after_json->>'reason' AS reason FROM audit_events
        WHERE entity_type = 'conversation' AND entity_id = $1
          AND action = 'conversation.handoff_execution_failed'
        ORDER BY created_at`,
      [conversationId],
    );
    return r.rows.map((row) => row.reason);
  }

  async function handoff(conversationId: string, executionId: string, reason: string) {
    const { handoffAiConversationToQueue } =
      await import("@/integration/harness-callbacks.repository.js");
    return handoffAiConversationToQueue({
      organizationId: orgId,
      conversationId,
      executionId,
      action: "conversation.handoff_execution_failed",
      reason,
    });
  }

  it("hands an AI-owned conversation to the queue and audits it once", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "error",
    });

    expect(await handoff(c.conversationId, e.executionId, "dead_letter")).toBe(true);

    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffEvents(c.conversationId)).toEqual(["dead_letter"]);
  });

  it.each(["queue", "user"] as const)(
    "does nothing when the conversation is already owned by '%s'",
    async (owner) => {
      const c = await seedConversation({ owner });
      const before = await ownerOf(c.conversationId);
      const e = await seedGuardedExecution(c.conversationId, {
        mode: "autonomous_supervised",
        status: "error",
      });

      expect(await handoff(c.conversationId, e.executionId, "dead_letter")).toBe(false);

      expect(await ownerOf(c.conversationId)).toEqual(before);
      expect(await handoffEvents(c.conversationId)).toEqual([]);
    },
  );
});

describe("a run that passes its time hands over only what the AI still has", () => {
  it.each([
    ["ai", "queue", 1],
    ["queue", "queue", 0],
    ["user", "user", 0],
  ] as const)(
    "a conversation with '%s' ends with '%s', and is free",
    async (owner, after, events) => {
      const { handleTimeoutScan } = await import("@/modules/orchestration/timeout.js");
      const c = await seedConversation({ owner });
      // The person who took it, when somebody did: she keeps it in her name.
      const { uuidv7 } = await import("@/shared/uuid.js");
      const holder = owner === "user" ? uuidv7() : null;
      await pool.query(`UPDATE conversations SET current_owner_id = $1 WHERE id = $2`, [
        holder,
        c.conversationId,
      ]);
      const e = await seedGuardedExecution(c.conversationId, {
        mode: "manual_assisted",
        status: "processing",
      });
      await pool.query(
        `UPDATE executions SET dispatched_at = now() - interval '10 minutes' WHERE id = $1`,
        [e.executionId],
      );

      await handleTimeoutScan();

      expect(await ownerOf(c.conversationId)).toEqual({
        status: "waiting_human",
        current_owner_type: after,
      });
      const { rows } = await pool.query<{ current_owner_id: string | null }>(
        `SELECT current_owner_id FROM conversations WHERE id = $1`,
        [c.conversationId],
      );
      expect(rows[0]!.current_owner_id).toBe(holder);
      expect(await activeExecutionOf(c.conversationId)).toBeNull();
      const trail = await pool.query(
        `SELECT actor_type::text AS actor_type, execution_id, after_json FROM audit_events
        WHERE entity_type = 'conversation' AND entity_id = $1
          AND action = 'conversation.handoff_timeout'`,
        [c.conversationId],
      );
      expect(trail.rows).toEqual(
        Array.from({ length: events }, () => ({
          actor_type: "system",
          execution_id: e.executionId,
          after_json: { reason: "execution_timeout" },
        })),
      );
    },
  );
});

describe("releasing the guard never strands a pending window", () => {
  it("re-queues the open window when the AI still owns the conversation", async () => {
    const { releaseGuardAndPromote } = await import("@/modules/orchestration/guard.js");
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { cutoffReleaseJobId } = await import("@/modules/orchestration/constants.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "done",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    expect(await releaseGuardAndPromote(e.executionId, "done")).toBe(true);

    expect(await activeExecutionOf(c.conversationId)).toBeNull();
    const job = await getBufferCutoffQueue().getJob(cutoffReleaseJobId(windowId, e.executionId));
    expect(job?.data).toEqual({ buffer_window_id: windowId, conversation_id: c.conversationId });
    expect((await windowOf(windowId)).state).toBe("open");
  });

  it("closes the open window when the conversation no longer belongs to the AI", async () => {
    const { releaseGuardAndPromote } = await import("@/modules/orchestration/guard.js");
    const c = await seedConversation({ owner: "queue" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "done",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    expect(await releaseGuardAndPromote(e.executionId, "done")).toBe(true);

    expect(await windowOf(windowId)).toEqual({
      state: "closed",
      latest_execution_status: "skipped_owner",
    });
  });

  it("does nothing more when there is no open window", async () => {
    const { releaseGuardAndPromote } = await import("@/modules/orchestration/guard.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "done",
    });

    expect(await releaseGuardAndPromote(e.executionId, "done")).toBe(true);
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
  });

  it("leaves the window alone when the guard belongs to a newer execution", async () => {
    const { releaseGuardAndPromote } = await import("@/modules/orchestration/guard.js");
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { cutoffReleaseJobId } = await import("@/modules/orchestration/constants.js");
    const c = await seedConversation({ owner: "ai" });
    const older = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "done",
    });
    const newer = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    expect(await releaseGuardAndPromote(older.executionId, "done")).toBe(false);

    expect(await activeExecutionOf(c.conversationId)).toBe(newer.executionId);
    expect(
      await getBufferCutoffQueue().getJob(cutoffReleaseJobId(windowId, older.executionId)),
    ).toBeUndefined();
  });

  it("an autonomous /complete re-queues a message that arrived while the AI was busy", async () => {
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { cutoffReleaseJobId } = await import("@/modules/orchestration/constants.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${e.executionId}/complete`,
      headers: { "x-execution-token": e.token },
      payload: {
        response_text: "Tenho às 14h.",
        sentiment: "neutral",
        strategy: "react",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(
      await getBufferCutoffQueue().getJob(cutoffReleaseJobId(windowId, e.executionId)),
    ).toBeDefined();
  });
});

describe("/complete outcomes hand the conversation to the right owner", () => {
  function post(executionId: string, token: string, body: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${executionId}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        response_text: "",
        sentiment: "neutral",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        ...body,
      },
    });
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

  async function executionStatus(executionId: string): Promise<string> {
    const r = await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
      executionId,
    ]);
    return r.rows[0]!.status;
  }

  it("request-human with a reason → queue, reason audited, guard free", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });

    const res = await post(e.executionId, e.token, {
      strategy: "request-human",
      handoff_reason: "Customer asked for a person about a refund.",
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).status).toBe("done");
    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await handoffAudit(c.conversationId)).toEqual([
      {
        action: "conversation.handoff_request_human",
        actor_type: "ai",
        reason: "Customer asked for a person about a refund.",
      },
    ]);
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
  });

  it("request-human without a reason keeps the generic one", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });

    await post(e.executionId, e.token, { strategy: "request-human" });

    expect((await handoffAudit(c.conversationId))[0]?.reason).toBe("strategy_request_human");
  });

  it.each(["failed", "aborted_timeout", "aborted_cost"])(
    "%s → execution error, conversation to the queue, guard free",
    async (strategy) => {
      const c = await seedConversation({ owner: "ai" });
      const e = await seedGuardedExecution(c.conversationId, {
        mode: "autonomous_supervised",
        status: "processing",
      });

      const res = await post(e.executionId, e.token, { strategy });

      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body).status).toBe("error");
      expect(await executionStatus(e.executionId)).toBe("error");
      expect(await ownerOf(c.conversationId)).toEqual({
        status: "waiting_human",
        current_owner_type: "queue",
      });
      expect(await handoffAudit(c.conversationId)).toEqual([
        { action: "conversation.handoff_execution_failed", actor_type: "system", reason: strategy },
      ]);
      expect(await activeExecutionOf(c.conversationId)).toBeNull();
    },
  );

  it.each(["autonomous_supervised", "manual_assisted"] as const)(
    "an empty answer with no proposals in %s is a failure, never a silent 'done'",
    async (mode) => {
      const c = await seedConversation({ owner: "ai" });
      const e = await seedGuardedExecution(c.conversationId, { mode, status: "processing" });

      const res = await post(e.executionId, e.token, { strategy: "react", response_text: "   " });

      expect(JSON.parse(res.body).status).toBe("error");
      expect((await ownerOf(c.conversationId)).current_owner_type).toBe("queue");
      expect((await handoffAudit(c.conversationId))[0]?.reason).toBe("empty_response");
    },
  );

  // The run started when the AI had the conversation and ended after it left:
  // it stays with whoever has it, and what the run found out is kept with it.
  it.each([
    [
      "asks for a person",
      { strategy: "request-human", handoff_reason: "Customer asked about a refund." },
      { status: "done", handoff_reason: "Customer asked about a refund.", failure_reason: null },
    ],
    [
      "fails",
      { strategy: "aborted_timeout" },
      { status: "error", handoff_reason: null, failure_reason: "aborted_timeout" },
    ],
    [
      "has nothing to say",
      { strategy: "react", response_text: " " },
      { status: "error", handoff_reason: null, failure_reason: "empty_response" },
    ],
  ])("a run that %s takes the conversation from nobody of the team", async (_how, body, kept) => {
    const { uuidv7 } = await import("@/shared/uuid.js");
    for (const owner of ["user", "queue"] as const) {
      const c = await seedConversation({ owner });
      const holder = owner === "user" ? uuidv7() : null;
      await pool.query(`UPDATE conversations SET current_owner_id = $1 WHERE id = $2`, [
        holder,
        c.conversationId,
      ]);
      const e = await seedGuardedExecution(c.conversationId, {
        mode: "autonomous_supervised",
        status: "processing",
      });

      const res = await post(e.executionId, e.token, body);

      expect(res.statusCode, res.body).toBe(200);
      const { rows } = await pool.query(
        `SELECT c.current_owner_type, c.current_owner_id, c.status AS conversation, e.status,
                e.result_payload->>'handoff_reason' AS handoff_reason,
                e.result_payload->>'failure_reason' AS failure_reason,
                e.result_payload->>'escalated' AS escalated
           FROM executions e JOIN conversations c ON c.id = e.conversation_id
          WHERE e.id = $1`,
        [e.executionId],
      );
      expect(rows[0], owner).toEqual({
        current_owner_type: owner,
        current_owner_id: holder,
        conversation: "waiting_human",
        escalated: "skipped_owner",
        ...kept,
      });
      // The trail does not tell a handoff that did not happen.
      expect(await handoffAudit(c.conversationId), owner).toEqual([]);
      expect(await activeExecutionOf(c.conversationId), owner).toBeNull();
    }
  });

  it("an answer in manual_assisted waits for approval and stays with the AI", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "manual_assisted",
      status: "processing",
    });

    const res = await post(e.executionId, e.token, {
      strategy: "react",
      response_text: "We open at 10am.",
    });

    expect(JSON.parse(res.body).status).toBe("waiting_approval");
    expect(await ownerOf(c.conversationId)).toEqual({ status: "open", current_owner_type: "ai" });
    expect(await activeExecutionOf(c.conversationId)).toBe(e.executionId);
    expect(await handoffAudit(c.conversationId)).toEqual([]);
  });

  it("a handoff closes the window of a message that arrived meanwhile", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    await post(e.executionId, e.token, {
      strategy: "request-human",
      handoff_reason: "wants a person",
    });

    expect(await windowOf(windowId)).toEqual({
      state: "closed",
      latest_execution_status: "skipped_owner",
    });
  });
});

describe("staff: who owns the conversation", () => {
  async function staffToken(
    role: "bevox_admin" | "bevox_support" | "bevox_observer" = "bevox_support",
  ): Promise<string> {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    return signStaffAccessToken({ staff_id: "staff-test-1", role });
  }

  function returnToAi(
    conversationId: string,
    token: string,
    body: Record<string, unknown> = { reason: "customer is waiting for the bot" },
  ) {
    return app.inject({
      method: "POST",
      url: `/api/v1/staff/conversations/${conversationId}/return-to-ai`,
      headers: { authorization: `Bearer ${token}` },
      payload: body,
    });
  }

  it("returns a queued conversation to the AI, audits it, and the next cutoff can claim", async () => {
    const { claimPipelineForCutoff } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "queue" });

    const res = await returnToAi(c.conversationId, await staffToken());

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(await ownerOf(c.conversationId)).toEqual({ status: "open", current_owner_type: "ai" });

    const audit = await pool.query<{ action: string; reason_text: string; staff: string }>(
      `SELECT action, reason_text, after_json->>'actor_staff_id' AS staff
         FROM audit_events WHERE entity_type = 'conversation' AND entity_id = $1`,
      [c.conversationId],
    );
    expect(audit.rows).toEqual([
      {
        action: "conversation.returned_to_ai",
        reason_text: "customer is waiting for the bot",
        staff: "staff-test-1",
      },
    ]);

    const claim = await claimPipelineForCutoff({
      conversationId: c.conversationId,
      leaseOwner: "cutoff-test",
      leaseMs: 60_000,
    });
    expect(claim.claimed).toBe(true);
  });

  it("also returns a conversation a person had taken", async () => {
    const c = await seedConversation({ owner: "user" });
    const res = await returnToAi(c.conversationId, await staffToken("bevox_admin"));
    expect(res.statusCode, res.body).toBe(200);
    expect((await ownerOf(c.conversationId)).current_owner_type).toBe("ai");
  });

  it("409 when the AI already owns the conversation", async () => {
    const c = await seedConversation({ owner: "ai" });
    const res = await returnToAi(c.conversationId, await staffToken());
    expect(res.statusCode).toBe(409);
  });

  it("404 for a conversation that does not exist", async () => {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const res = await returnToAi(uuidv7(), await staffToken());
    expect(res.statusCode).toBe(404);
  });

  it("403 for an observer and 400 without a reason", async () => {
    const c = await seedConversation({ owner: "queue" });
    const asObserver = await returnToAi(c.conversationId, await staffToken("bevox_observer"));
    expect(asObserver.statusCode).toBe(403);
    const withoutReason = await returnToAi(c.conversationId, await staffToken(), {});
    expect(withoutReason.statusCode).toBe(400);
    expect((await ownerOf(c.conversationId)).current_owner_type).toBe("queue");
  });

  it("a staff replay hands the conversation back to the AI", async () => {
    const c = await seedConversation({ owner: "queue" });
    await seedMessages(c.conversationKey, 1);
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "error",
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${e.executionId}/replay`,
      headers: { authorization: `Bearer ${await staffToken()}` },
      payload: { reason: "transient LLM error" },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(await ownerOf(c.conversationId)).toEqual({ status: "open", current_owner_type: "ai" });
  });

  it("a staff replay answers the same window as the execution it replays", async () => {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "error",
    });
    await pool.query(`UPDATE executions SET buffer_window_id = $1 WHERE id = $2`, [
      windowId,
      e.executionId,
    ]);

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${e.executionId}/replay`,
      headers: { authorization: `Bearer ${await staffToken()}` },
      payload: { reason: "transient LLM error" },
    });

    expect(res.statusCode, res.body).toBe(200);
    const newId = (res.json() as { new_execution_id: string }).new_execution_id;
    const r = await pool.query<{
      buffer_window_id: string | null;
      original_execution_id: string | null;
    }>(`SELECT buffer_window_id, original_execution_id FROM executions WHERE id = $1`, [newId]);
    expect(r.rows[0]).toEqual({
      buffer_window_id: windowId,
      original_execution_id: e.executionId,
    });
  });
});

describe("a pending approval is only approved while the AI owns the conversation", () => {
  async function staffHeaders(): Promise<{ authorization: string }> {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const token = await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
    return { authorization: `Bearer ${token}` };
  }

  /**
   * An AI answer waiting for approval in a conversation that a staff member
   * then takes over: the owner becomes 'user', the execution stays pending.
   */
  async function seedApprovalTakenOverByStaff(): Promise<{
    conversationId: string;
    executionId: string;
  }> {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "manual_assisted",
      status: "waiting_approval",
    });
    await pool.query(`UPDATE executions SET result_payload = $1::jsonb WHERE id = $2`, [
      JSON.stringify({ response_text: "answer written by the AI", proposals: [] }),
      e.executionId,
    ]);

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${e.executionId}/override-human`,
      headers: await staffHeaders(),
      payload: { reason: "customer asked for a person" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await ownerOf(c.conversationId)).current_owner_type).toBe("user");
    expect(await statusOf(e.executionId)).toBe("waiting_approval");

    return { conversationId: c.conversationId, executionId: e.executionId };
  }

  /** The decision of the organization's approver (Clerk test seam). */
  async function decide(
    executionId: string,
    action: "approve" | "edit" | "reject",
    payload?: Record<string, unknown>,
  ) {
    const { uuidv7 } = await import("@/shared/uuid.js");
    return app.inject({
      method: "POST",
      url: `/api/v1/organizations/${orgId}/executions/${executionId}/${action}`,
      headers: {
        "x-test-clerk-organization": orgId,
        "idempotency-key": `${action}-${uuidv7()}`,
      },
      payload,
    });
  }

  async function statusOf(executionId: string): Promise<string> {
    const r = await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
      executionId,
    ]);
    return r.rows[0]!.status;
  }

  /** Audit actions written by the outbound delivery of this execution. */
  async function deliveryAuditsOf(executionId: string): Promise<string[]> {
    const r = await pool.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE entity_type = 'metaapi_send' AND entity_id = $1`,
      [executionId],
    );
    return r.rows.map((row) => row.action);
  }

  /** Audit actions of the approval cycle (approved / edited / rejected). */
  async function approvalAuditsOf(executionId: string): Promise<string[]> {
    const r = await pool.query<{ action: string }>(
      `SELECT action FROM audit_events
        WHERE entity_type = 'execution' AND entity_id = $1 AND action LIKE 'execution.%'`,
      [executionId],
    );
    return r.rows.map((row) => row.action);
  }

  it("approve is refused with 409 after staff took the conversation, and nothing is delivered", async () => {
    const s = await seedApprovalTakenOverByStaff();

    const res = await decide(s.executionId, "approve");

    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({
      code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
      details: { approval_id: s.executionId, conversation_id: s.conversationId, owner: "person" },
    });
    expect(await statusOf(s.executionId)).toBe("waiting_approval");
    expect(await deliveryAuditsOf(s.executionId)).toEqual([]);
    expect(await approvalAuditsOf(s.executionId)).toEqual([]);
    expect((await ownerOf(s.conversationId)).current_owner_type).toBe("user");
  });

  it("edit is refused with 409 after staff took the conversation", async () => {
    const s = await seedApprovalTakenOverByStaff();

    const res = await decide(s.executionId, "edit", { response_text: "answer edited by a person" });

    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({
      code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
      details: { approval_id: s.executionId, conversation_id: s.conversationId, owner: "person" },
    });
    expect(await statusOf(s.executionId)).toBe("waiting_approval");
    expect(await deliveryAuditsOf(s.executionId)).toEqual([]);
    expect(await approvalAuditsOf(s.executionId)).toEqual([]);
  });

  it("reject still works after staff took the conversation", async () => {
    const s = await seedApprovalTakenOverByStaff();

    const res = await decide(s.executionId, "reject", {
      rejection_reason_code: "handled_by_staff",
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ id: s.executionId, status: "rejected" });
    expect(await statusOf(s.executionId)).toBe("rejected");
    expect(await approvalAuditsOf(s.executionId)).toEqual(["execution.rejected"]);
    expect(await deliveryAuditsOf(s.executionId)).toEqual([]);
    expect((await ownerOf(s.conversationId)).current_owner_type).toBe("user");
  });

  it("approve is no longer refused for the owner once the conversation is returned to the AI", async () => {
    const s = await seedApprovalTakenOverByStaff();
    const refused = await decide(s.executionId, "approve");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(JSON.parse(refused.body).error.code).toBe("APPROVAL_CONVERSATION_NOT_WITH_AI");

    const returned = await app.inject({
      method: "POST",
      url: `/api/v1/staff/conversations/${s.conversationId}/return-to-ai`,
      headers: await staffHeaders(),
      payload: { reason: "the person is done, the AI answers again" },
    });
    expect(returned.statusCode, returned.body).toBe(200);
    expect((await ownerOf(s.conversationId)).current_owner_type).toBe("ai");

    const res = await decide(s.executionId, "approve");

    // The owner no longer stops it. The seeded conversation has no number and
    // no channel, so the next check does: an answer that cannot be sent is
    // never approved as if it had been, and goes on waiting.
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({
      code: "MESSAGE_CANNOT_BE_SENT",
      details: { reason: "no_recipient", conversation_id: s.conversationId },
    });
    expect(await statusOf(s.executionId)).toBe("waiting_approval");
    expect(await approvalAuditsOf(s.executionId)).toEqual([]);
    expect(await deliveryAuditsOf(s.executionId)).toEqual([]);
  });

  it("staff override-ai cancels the pending approval it replaces", async () => {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const pending = await seedGuardedExecution(c.conversationId, {
      mode: "manual_assisted",
      status: "waiting_approval",
    });
    await pool.query(`UPDATE executions SET result_payload = $1::jsonb WHERE id = $2`, [
      JSON.stringify({ response_text: "answer written by the AI", proposals: [] }),
      pending.executionId,
    ]);

    const overridden = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${pending.executionId}/override-ai`,
      headers: await staffHeaders(),
      payload: { reason: "the suggestion is wrong, have the AI try again" },
    });

    expect(overridden.statusCode, overridden.body).toBe(200);
    const newExecutionId = (JSON.parse(overridden.body) as { new_execution_id: string })
      .new_execution_id;
    expect(newExecutionId).not.toBe(pending.executionId);
    expect(await statusOf(pending.executionId)).toBe("cancelled");
    // The guard now belongs to the new attempt, and the AI owns the conversation.
    expect(await activeExecutionOf(c.conversationId)).toBe(newExecutionId);
    expect((await ownerOf(c.conversationId)).current_owner_type).toBe("ai");

    // The replaced reply can no longer be approved next to the new attempt.
    const res = await decide(pending.executionId, "approve");

    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: pending.executionId },
    });
    expect(await statusOf(pending.executionId)).toBe("cancelled");
    expect(await deliveryAuditsOf(pending.executionId)).toEqual([]);
    expect(await approvalAuditsOf(pending.executionId)).toEqual([]);
  });
});

describe("dispatch history is bounded", () => {
  it("sends the 50 most recent text messages, oldest first", async () => {
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const { DISPATCH_HISTORY_LIMIT } = await import("@/modules/orchestration/constants.js");
    const c = await seedConversation({ owner: "ai" });
    // Several rows can be written within one millisecond: hold the clock.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await seedMessages(c.conversationKey, 120);
    } finally {
      now.mockRestore();
    }

    const messages = await buildDispatchMessages(c.conversationKey, c.conversationId);

    expect(DISPATCH_HISTORY_LIMIT).toBe(50);
    expect(messages).toHaveLength(50);
    expect(messages[0]!.content).toBe("message 71");
    expect(messages[49]!.content).toBe("message 120");
    expect(messages.map((m) => m.content)).toEqual(
      Array.from({ length: 50 }, (_, i) => `message ${71 + i}`),
    );
  });

  it("sends everything when the conversation is shorter than the limit", async () => {
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 3);

    const messages = await buildDispatchMessages(c.conversationKey, c.conversationId);

    expect(messages.map((m) => m.content)).toEqual(["message 1", "message 2", "message 3"]);
  });

  it("a conversation with 120 messages still dispatches (the harness caps messages at 100)", async () => {
    const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 120);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    await handleCutoff({
      data: { buffer_window_id: windowId, conversation_id: c.conversationId },
    } as never);

    expect(await activeExecutionOf(c.conversationId)).not.toBeNull();
  });
});

// The harness shows the model the whole conversation. A request for a person
// that the team already handled must not look like a new one, so the dispatch
// says when the conversation went to the team and when it came back.
describe("dispatch history says who held the conversation", () => {
  const HANDED = "The AI assistant handed the conversation to the human team.";
  const RETURNED = "The human team returned the conversation to the AI assistant.";

  async function seedMessageAt(
    conversationKey: string,
    content: string,
    opts: { recordedAtMs: number; channelAtMs: number; direction?: "incoming" | "outgoing" },
  ): Promise<void> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    await pool.query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text,
          message_created_at)
       VALUES ($1,$2,$3,$4,$5, to_timestamp($6::double precision / 1000))`,
      [
        await recordedAt(opts.recordedAtMs),
        conversationKey,
        `wamid.${uuidv7()}`,
        opts.direction ?? "incoming",
        content,
        opts.channelAtMs,
      ],
    );
  }

  async function seedOwnerAudit(conversationId: string, action: string, atMs: number) {
    await pool.query(
      `INSERT INTO audit_events
         (organization_id, entity_type, entity_id, action, actor_type, created_at)
       VALUES ($1,'conversation',$2,$3,'system', to_timestamp($4::double precision / 1000))`,
      [orgId, conversationId, action, atMs],
    );
  }

  it("interleaves the handoff and the return with the messages, by when each was recorded", async () => {
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "ai" });
    const t0 = Math.floor((Date.now() - 60_000) / 1000) * 1000;

    await seedMessageAt(c.conversationKey, "quero um atendente", {
      recordedAtMs: t0 + 100,
      channelAtMs: t0,
    });
    await seedOwnerAudit(c.conversationId, "conversation.handoff_request_human", t0 + 3_000);
    await seedMessageAt(c.conversationKey, "alguém aí?", {
      recordedAtMs: t0 + 9_100,
      channelAtMs: t0 + 9_000,
    });
    await seedOwnerAudit(c.conversationId, "conversation.returned_to_ai", t0 + 15_200);
    // The channel stamps whole seconds: by its clock this message is older
    // than the return that came just before it.
    await seedMessageAt(c.conversationKey, "vocês abrem aos sábados?", {
      recordedAtMs: t0 + 15_600,
      channelAtMs: t0 + 15_000,
    });

    const messages = await buildDispatchMessages(c.conversationKey, c.conversationId);

    expect(messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "quero um atendente" },
      { role: "system", content: HANDED },
      { role: "user", content: "alguém aí?" },
      { role: "system", content: RETURNED },
      { role: "user", content: "vocês abrem aos sábados?" },
    ]);
    expect(messages.filter((m) => m.role === "system").every((m) => !("message_id" in m))).toBe(
      true,
    );
  });

  it("leaves out the events of another conversation and the audit of anything else", async () => {
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const c = await seedConversation({ owner: "ai" });
    const other = await seedConversation({ owner: "ai" });
    const t0 = Date.now() - 60_000;
    await seedMessageAt(c.conversationKey, "oi", { recordedAtMs: t0, channelAtMs: t0 });
    await seedOwnerAudit(other.conversationId, "conversation.returned_to_ai", t0 + 1_000);
    await seedOwnerAudit(c.conversationId, "conversation.something_else", t0 + 1_000);

    const messages = await buildDispatchMessages(c.conversationKey, c.conversationId);

    expect(messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "oi" },
    ]);
  });

  it("reads the events the real handoff and the real return write", async () => {
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const now = () => Date.now();

    await seedMessageAt(c.conversationKey, "quero um atendente", {
      recordedAtMs: now(),
      channelAtMs: now(),
    });
    const handoff = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${e.executionId}/complete`,
      headers: { "x-execution-token": e.token },
      payload: {
        response_text: "",
        sentiment: "neutral",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        strategy: "request-human",
        handoff_reason: "Customer asked for a person.",
      },
    });
    expect(handoff.statusCode, handoff.body).toBe(200);
    const back = await app.inject({
      method: "POST",
      url: `/api/v1/staff/conversations/${c.conversationId}/return-to-ai`,
      headers: {
        authorization: `Bearer ${await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" })}`,
      },
      payload: { reason: "handled by phone" },
    });
    expect(back.statusCode, back.body).toBe(200);
    await seedMessageAt(c.conversationKey, "vocês abrem aos sábados?", {
      recordedAtMs: now(),
      channelAtMs: now(),
    });

    const messages = await buildDispatchMessages(c.conversationKey, c.conversationId);

    expect(messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "quero um atendente" },
      { role: "system", content: HANDED },
      { role: "system", content: RETURNED },
      { role: "user", content: "vocês abrem aos sábados?" },
    ]);
  });
});

// An answer that exists but does not reach the customer is an execution
// failure: a person has to take the conversation. Skips (no recipient, no
// tenant, empty text) are not failures; the suites above cover them, since
// their conversations have no channel recipient.
describe("a delivery failure hands the conversation to the queue", () => {
  // Gateway settings that cannot work: every send attempt fails before any
  // request leaves the process.
  const GATEWAY_ENV: Record<string, string> = {
    META_API_BASE_URL: "http://test-meta-api.invalid",
    META_API_APP_ID: "test-app",
    META_API_KEY_ID: "test-key-id",
    META_API_PRIVATE_KEY_PEM: "dummy-pem-not-used-in-test",
  };
  const previousEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const [name, value] of Object.entries(GATEWAY_ENV)) {
      previousEnv[name] = process.env[name];
      process.env[name] = value;
    }
    await pool.query(
      `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
       VALUES ($1, 'metaapi_tenant_delivery_failure_test')`,
      [orgId],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM organization_meta_api_tenant WHERE organization_id = $1`, [
      orgId,
    ]);
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** An AI-owned conversation whose answer has somewhere to go: a channel and a customer phone. */
  async function seedDeliverableConversation(): Promise<{
    conversationId: string;
    conversationKey: string;
  }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const c = await seedConversation({ owner: "ai" });
    const channelConnectionId = uuidv7();
    await pool.query(
      `INSERT INTO channel_connections
         (id, organization_id, provider, external_account_id, status)
       VALUES ($1,$2,'wa',$3,'connected')`,
      [channelConnectionId, orgId, `acc-${channelConnectionId}`],
    );
    await pool.query(`UPDATE conversations SET channel_connection_id = $1 WHERE id = $2`, [
      channelConnectionId,
      c.conversationId,
    ]);
    await pool.query(
      `UPDATE customers SET primary_phone = '5500000000000'
        WHERE id = (SELECT customer_id FROM conversations WHERE id = $1)`,
      [c.conversationId],
    );
    return c;
  }

  // Takes about 7s: the delivery seam really retries (1s + 2s + 4s) before
  // it gives up.
  it("autonomous /complete whose delivery fails → execution error, conversation to the queue, guard free", async () => {
    const c = await seedDeliverableConversation();
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    // A message that arrived while the AI was busy.
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${e.executionId}/complete`,
      headers: { "x-execution-token": e.token },
      payload: {
        response_text: "We open at 10am.",
        sentiment: "neutral",
        strategy: "react",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).status).toBe("error");

    const execution = await pool.query<{
      status: string;
      delivery_status: string | null;
      failure_reason: string | null;
      escalated: string | null;
    }>(
      `SELECT status,
              result_payload->'delivery'->>'status' AS delivery_status,
              result_payload->>'failure_reason' AS failure_reason,
              result_payload->>'escalated' AS escalated
         FROM executions WHERE id = $1`,
      [e.executionId],
    );
    // A real delivery failure, not a skip.
    expect(execution.rows[0]).toMatchObject({
      status: "error",
      delivery_status: "failed_retryable_exhausted",
    });

    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    const audit = await pool.query<{ action: string; actor_type: string; reason: string | null }>(
      `SELECT action, actor_type::text AS actor_type, after_json->>'reason' AS reason
         FROM audit_events
        WHERE entity_type = 'conversation' AND entity_id = $1`,
      [c.conversationId],
    );
    expect(audit.rows).toEqual([
      {
        action: "conversation.handoff_execution_failed",
        actor_type: "system",
        // No word came from the gateway: nobody knows whether it arrived.
        reason: "delivery_unconfirmed",
      },
    ]);
    expect(execution.rows[0]).toMatchObject({
      failure_reason: "delivery_unconfirmed",
      escalated: "execution_failed",
    });

    expect(await activeExecutionOf(c.conversationId)).toBeNull();
    // Handed off before the guard was released: the pending message is not
    // dispatched to the AI.
    expect(await windowOf(windowId)).toEqual({
      state: "closed",
      latest_execution_status: "skipped_owner",
    });
  });
});

describe("agent profiles of an organization", () => {
  const PROFILES = {
    agents: {
      attendant: {
        system_prompt: "You are the assistant.",
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" },
      },
      booker: {
        system_prompt: "You book appointments.",
        model: "openai/gpt-4o",
        reasoning: { default: "react", escalation: { on_failure: "abort" } },
        tools: ["create-appointment"],
      },
    },
    routing: { default: "attendant", scheduling: "booker", complaint: "human" },
  };

  async function profilesModule() {
    return import("@/modules/orchestration/agent-profiles.js");
  }

  afterAll(async () => {
    const { clearAgentProfiles } = await profilesModule();
    await clearAgentProfiles(orgId);
  });

  it("an organization with no profiles has none, and its dispatch config is prompt and model", async () => {
    const { readAgentProfiles, getAgentDispatchConfig } = await profilesModule();
    expect(await readAgentProfiles(orgId)).toBeNull();
    const config = await getAgentDispatchConfig(orgId);
    expect(Object.keys(config).sort()).toEqual(["default_model", "system_prompt"]);
  });

  it("stores a valid set and reads it back as it was written", async () => {
    const { applyAgentProfiles, readAgentProfiles } = await profilesModule();
    await applyAgentProfiles(orgId, PROFILES);
    expect(await readAgentProfiles(orgId)).toEqual(PROFILES);
  });

  it("puts the stored set in the dispatch config", async () => {
    const { getAgentDispatchConfig } = await profilesModule();
    const config = await getAgentDispatchConfig(orgId);
    expect(config.agents).toEqual(PROFILES.agents);
    expect(config.routing).toEqual(PROFILES.routing);
    expect(typeof config.default_model).toBe("string");
  });

  it("applying again replaces the whole set", async () => {
    const { applyAgentProfiles, readAgentProfiles } = await profilesModule();
    const next = {
      agents: { attendant: { system_prompt: "Shorter.", tools: [] } },
      routing: { default: "attendant" },
    };
    await applyAgentProfiles(orgId, next);
    expect(await readAgentProfiles(orgId)).toEqual(next);
    const { rows } = await pool.query(
      `SELECT name FROM agent_profiles WHERE organization_id = $1`,
      [orgId],
    );
    expect(rows).toEqual([{ name: "attendant" }]);
  });

  it("refuses an invalid set and leaves what was stored untouched", async () => {
    const { applyAgentProfiles, readAgentProfiles, AgentProfilesError } = await profilesModule();
    const before = await readAgentProfiles(orgId);
    await expect(
      applyAgentProfiles(orgId, { agents: PROFILES.agents, routing: { default: "seller" } }),
    ).rejects.toBeInstanceOf(AgentProfilesError);
    expect(await readAgentProfiles(orgId)).toEqual(before);
  });

  it("clearing removes the profiles and the routing", async () => {
    const { clearAgentProfiles, readAgentProfiles } = await profilesModule();
    await clearAgentProfiles(orgId);
    expect(await readAgentProfiles(orgId)).toBeNull();
    const { rows } = await pool.query(
      `SELECT routing_json FROM agent_configs WHERE organization_id = $1`,
      [orgId],
    );
    expect(rows[0]?.routing_json ?? null).toBeNull();
  });

  it("refuses to read a stored set that is not valid", async () => {
    const { readAgentProfiles, clearAgentProfiles, AgentProfilesError } = await profilesModule();
    const { uuidv7 } = await import("@/shared/uuid.js");
    // A profile row with no routing: the state the script never writes.
    await pool.query(
      `INSERT INTO agent_profiles (id, organization_id, name, system_prompt, tools_json)
       VALUES ($1, $2, 'orphan', 'You are an orphan.', '[]'::jsonb)`,
      [uuidv7(), orgId],
    );
    await expect(readAgentProfiles(orgId)).rejects.toBeInstanceOf(AgentProfilesError);
    await clearAgentProfiles(orgId);
  });

  /** A profile row with no routing: the state the script never writes. */
  async function storeOrphanProfile() {
    const { uuidv7 } = await import("@/shared/uuid.js");
    await pool.query(
      `INSERT INTO agent_profiles (id, organization_id, name, system_prompt, tools_json)
       VALUES ($1, $2, 'orphan', 'You are an orphan.', '[]'::jsonb)`,
      [uuidv7(), orgId],
    );
  }

  it("inspecting an organization with nothing stored reports none", async () => {
    const { clearAgentProfiles, inspectAgentProfiles } = await profilesModule();
    await clearAgentProfiles(orgId);
    expect(await inspectAgentProfiles(orgId)).toEqual({ state: "none" });
  });

  it("inspecting a stored valid set reports it", async () => {
    const { applyAgentProfiles, clearAgentProfiles, inspectAgentProfiles } = await profilesModule();
    await applyAgentProfiles(orgId, PROFILES);
    expect(await inspectAgentProfiles(orgId)).toEqual({ state: "valid", profiles: PROFILES });
    await clearAgentProfiles(orgId);
  });

  it("inspecting a stored set that is not valid reports its issues instead of throwing", async () => {
    const { clearAgentProfiles, inspectAgentProfiles } = await profilesModule();
    await storeOrphanProfile();
    const stored = await inspectAgentProfiles(orgId);
    expect(stored.state).toBe("invalid");
    const issues = stored.state === "invalid" ? stored.issues : [];
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join("\n")).toMatch(/routing/);
    await clearAgentProfiles(orgId);
  });

  it("clearing repairs a stored set that is not valid", async () => {
    const { clearAgentProfiles, inspectAgentProfiles } = await profilesModule();
    await storeOrphanProfile();
    expect((await inspectAgentProfiles(orgId)).state).toBe("invalid");
    await clearAgentProfiles(orgId);
    expect(await inspectAgentProfiles(orgId)).toEqual({ state: "none" });
  });

  it("applying a valid set repairs a stored set that is not valid", async () => {
    const { applyAgentProfiles, clearAgentProfiles, inspectAgentProfiles, readAgentProfiles } =
      await profilesModule();
    await storeOrphanProfile();
    expect((await inspectAgentProfiles(orgId)).state).toBe("invalid");
    await applyAgentProfiles(orgId, PROFILES);
    expect(await inspectAgentProfiles(orgId)).toEqual({ state: "valid", profiles: PROFILES });
    expect(await readAgentProfiles(orgId)).toEqual(PROFILES);
    await clearAgentProfiles(orgId);
  });
});

describe("agent profiles travel in the dispatch", () => {
  const PROFILES = {
    agents: {
      attendant: {
        system_prompt: "You are the assistant.",
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" },
      },
    },
    routing: { default: "attendant", complaint: "human" },
  };

  /** Runs a cutoff for a fresh conversation and returns the agent_config that was queued. */
  async function dispatchedAgentConfig(): Promise<Record<string, unknown>> {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);
    const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");
    await handleCutoff({
      data: { buffer_window_id: windowId, conversation_id: c.conversationId },
    } as never);
    const executionId = await activeExecutionOf(c.conversationId);
    expect(executionId).not.toBeNull();
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const job = await getExecutionDispatchQueue().getJob(executionId as string);
    return (job?.data as { agent_config: Record<string, unknown> }).agent_config;
  }

  afterAll(async () => {
    const { clearAgentProfiles } = await import("@/modules/orchestration/agent-profiles.js");
    await clearAgentProfiles(orgId);
  });

  it("an organization without profiles is dispatched with prompt and model only", async () => {
    const agentConfig = await dispatchedAgentConfig();
    expect(Object.keys(agentConfig).sort()).toEqual(["default_model", "system_prompt"]);
  });

  it("an organization with profiles is dispatched with them", async () => {
    const { applyAgentProfiles } = await import("@/modules/orchestration/agent-profiles.js");
    await applyAgentProfiles(orgId, PROFILES);

    const agentConfig = await dispatchedAgentConfig();

    expect(agentConfig["agents"]).toEqual(PROFILES.agents);
    expect(agentConfig["routing"]).toEqual(PROFILES.routing);
    expect(typeof agentConfig["system_prompt"]).toBe("string");
  });

  it("hands the conversation to the queue when the stored profiles are not valid", async () => {
    const { clearAgentProfiles } = await import("@/modules/orchestration/agent-profiles.js");
    await clearAgentProfiles(orgId);
    const { uuidv7 } = await import("@/shared/uuid.js");
    await pool.query(
      `INSERT INTO agent_profiles (id, organization_id, name, system_prompt, tools_json)
       VALUES ($1, $2, 'orphan', 'You are an orphan.', '[]'::jsonb)`,
      [uuidv7(), orgId],
    );

    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);
    const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");

    await expect(
      handleCutoff({
        data: { buffer_window_id: windowId, conversation_id: c.conversationId },
      } as never),
    ).rejects.toThrow(/Invalid agent profiles/);

    expect(await ownerOf(c.conversationId)).toEqual({
      status: "waiting_human",
      current_owner_type: "queue",
    });
    expect(await activeExecutionOf(c.conversationId)).toBeNull();
    expect(await windowOf(windowId)).toEqual({ state: "closed", latest_execution_status: "error" });
    const { rows } = await pool.query(
      `SELECT action, after_json FROM audit_events
        WHERE entity_type = 'conversation' AND entity_id = $1`,
      [c.conversationId],
    );
    expect(rows).toEqual([
      {
        action: "conversation.handoff_dispatch_failed",
        after_json: { reason: "invalid_agent_profiles" },
      },
    ]);

    await clearAgentProfiles(orgId);
  });
});

// Every status change of an execution that was written publishes one
// `execution.updated` event on the organization channel; a guarded update that
// changed nothing publishes nothing. A second connection subscribes to the
// channel, the way the staff SSE stream does.
describe("realtime: execution.updated on every status change", () => {
  interface ExecutionEvent {
    execution_id: string;
    status?: string;
    [key: string]: unknown;
  }

  let subscriber: Redis;
  const received: Array<{ type: string; data: Record<string, unknown> }> = [];
  const flushed = new Set<string>();

  beforeAll(async () => {
    const ioredis = await import("ioredis");
    const { realtimeChannel } = await import("@/modules/realtime/publish.js");
    subscriber = new ioredis.Redis(process.env.REDIS_URL!);
    subscriber.on("message", (_channel: string, message: string) => {
      const event = JSON.parse(message) as { type: string; data: Record<string, unknown> };
      if (event.type === "test.flush") flushed.add(String(event.data["marker"]));
      else received.push(event);
    });
    await subscriber.subscribe(realtimeChannel(orgId));
  });

  afterAll(async () => {
    await subscriber?.quit();
  });

  /**
   * Publishes a marker on the backend's own Redis connection and waits for
   * it: Redis delivers the messages of one connection in order, so every
   * event the backend published before the marker has arrived.
   */
  async function flush(): Promise<void> {
    const { getRedis } = await import("@/lib/redis.js");
    const { realtimeChannel } = await import("@/modules/realtime/publish.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const marker = uuidv7();
    await getRedis().publish(
      realtimeChannel(orgId),
      JSON.stringify({ type: "test.flush", data: { marker } }),
    );
    const deadline = Date.now() + 5_000;
    while (!flushed.has(marker)) {
      if (Date.now() > deadline) throw new Error("realtime flush marker never arrived");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** The execution.updated events of one execution, in the order received. */
  async function eventsOf(executionId: string): Promise<ExecutionEvent[]> {
    await flush();
    return received
      .filter((e) => e.type === "execution.updated" && e.data["execution_id"] === executionId)
      .map((e) => e.data as ExecutionEvent);
  }

  async function statusesOf(executionId: string): Promise<Array<string | undefined>> {
    return (await eventsOf(executionId)).map((e) => e.status);
  }

  function complete(id: string, token: string, strategy = "direct") {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        response_text: "We open at 10am.",
        sentiment: "neutral",
        strategy,
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
  }

  function postStatus(id: string, token: string, status: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status },
    });
  }

  async function staffHeaders(): Promise<{ authorization: string }> {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const token = await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
    return { authorization: `Bearer ${token}` };
  }

  async function decide(executionId: string, action: "approve" | "reject") {
    const { uuidv7 } = await import("@/shared/uuid.js");
    return app.inject({
      method: "POST",
      url: `/api/v1/organizations/${orgId}/executions/${executionId}/${action}`,
      headers: {
        "x-test-clerk-organization": orgId,
        "idempotency-key": `${action}-${uuidv7()}`,
      },
      payload: action === "reject" ? { rejection_reason_code: "other" } : undefined,
    });
  }

  /** An AI answer waiting for approval, in a conversation the AI owns. */
  async function seedPendingApproval(): Promise<{ conversationId: string; executionId: string }> {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "manual_assisted",
      status: "waiting_approval",
    });
    await pool.query(`UPDATE executions SET result_payload = $1::jsonb WHERE id = $2`, [
      JSON.stringify({ response_text: "answer written by the AI", proposals: [] }),
      e.executionId,
    ]);
    return { conversationId: c.conversationId, executionId: e.executionId };
  }

  it("a whole path: cutoff → dispatching, running → processing, /complete → completing then done", async () => {
    const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");
    const { getExecutionDispatchQueue } = await import("@/lib/queues.js");
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const windowId = await seedOpenWindow(c.conversationId, c.conversationKey);

    await handleCutoff({
      data: { buffer_window_id: windowId, conversation_id: c.conversationId },
    } as never);
    const executionId = (await activeExecutionOf(c.conversationId))!;
    expect(executionId).toBeTruthy();
    expect(await eventsOf(executionId)).toEqual([
      { execution_id: executionId, status: "dispatching" },
    ]);

    const job = await getExecutionDispatchQueue().getJob(executionId);
    const token = (job!.data as { execution_token: string }).execution_token;

    expect((await postStatus(executionId, token, "running")).statusCode).toBe(200);
    expect(await statusesOf(executionId)).toEqual(["dispatching", "processing"]);

    // The conversation has no execution mode override: the organization
    // default decides. Whatever it is, the final status is what /complete
    // answered, and it is published once, after `completing`.
    const res = await complete(executionId, token);
    expect(res.statusCode, res.body).toBe(200);
    const finalStatus = (JSON.parse(res.body) as { status: string }).status;
    expect(await statusesOf(executionId)).toEqual([
      "dispatching",
      "processing",
      "completing",
      finalStatus,
    ]);
  });

  it("autonomous /complete → completing, done", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    expect((await complete(e.executionId, e.token)).statusCode).toBe(200);
    expect(await statusesOf(e.executionId)).toEqual(["completing", "done"]);
  });

  it("manual_assisted /complete → waiting_approval published once, with its suggestion_type", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "manual_assisted",
      status: "processing",
    });
    expect((await complete(e.executionId, e.token)).statusCode).toBe(200);
    expect(await eventsOf(e.executionId)).toEqual([
      { execution_id: e.executionId, status: "completing" },
      { execution_id: e.executionId, status: "waiting_approval", suggestion_type: "reply" },
    ]);
  });

  it("a failed run → completing, error", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    expect((await complete(e.executionId, e.token, "failed")).statusCode).toBe(200);
    expect(await statusesOf(e.executionId)).toEqual(["completing", "error"]);
  });

  it("a /complete of an execution that has its answer (200) publishes nothing", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "waiting_approval",
    });
    const res = await complete(e.executionId, e.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "waiting_approval" });
    expect(await eventsOf(e.executionId)).toEqual([]);
  });

  it("/status paused → waiting_input, cancelled → cancelled", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    expect((await postStatus(e.executionId, e.token, "paused")).statusCode).toBe(200);
    expect((await postStatus(e.executionId, e.token, "cancelled")).statusCode).toBe(200);
    expect(await statusesOf(e.executionId)).toEqual(["waiting_input", "cancelled"]);
  });

  it("/status dead_letter → dead_letter once; the idempotent re-POST and a done execution publish nothing", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "error",
    });
    expect((await postStatus(e.executionId, e.token, "dead_letter")).statusCode).toBe(200);
    expect((await postStatus(e.executionId, e.token, "dead_letter")).statusCode).toBe(200);
    expect(await statusesOf(e.executionId)).toEqual(["dead_letter"]);

    const done = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "done",
    });
    expect((await postStatus(done.executionId, done.token, "dead_letter")).statusCode).toBe(200);
    expect(await eventsOf(done.executionId)).toEqual([]);
  });

  it("the timeout scan → timeout", async () => {
    const { handleTimeoutScan } = await import("@/modules/orchestration/timeout.js");
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    await pool.query(
      `UPDATE executions SET dispatched_at = now() - interval '10 minutes' WHERE id = $1`,
      [e.executionId],
    );
    await handleTimeoutScan();
    expect(await statusesOf(e.executionId)).toEqual(["timeout"]);
  });

  /** Gives the conversation what a delivery needs, for as long as `fn` runs. */
  async function withAChannel<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const gatewayEnv: Record<string, string> = {
      META_API_BASE_URL: "http://test-meta-api.invalid",
      META_API_APP_ID: "test-app",
      META_API_KEY_ID: "test-key-id",
      META_API_PRIVATE_KEY_PEM: "dummy-pem-not-used-in-test",
    };
    const previousEnv: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(gatewayEnv)) {
      previousEnv[name] = process.env[name];
      process.env[name] = value;
    }
    await pool.query(
      `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
       VALUES ($1, 'metaapi_tenant_realtime_test')`,
      [orgId],
    );
    try {
      const channelConnectionId = uuidv7();
      await pool.query(
        `INSERT INTO channel_connections
           (id, organization_id, provider, external_account_id, status)
         VALUES ($1,$2,'wa',$3,'connected')`,
        [channelConnectionId, orgId, `acc-${channelConnectionId}`],
      );
      await pool.query(`UPDATE conversations SET channel_connection_id = $1 WHERE id = $2`, [
        channelConnectionId,
        conversationId,
      ]);
      await pool.query(
        `UPDATE customers SET primary_phone = '5500000000000'
          WHERE id = (SELECT customer_id FROM conversations WHERE id = $1)`,
        [conversationId],
      );
      // The customer wrote a minute ago: the channel's window to answer is open.
      const messageId = uuidv7();
      await pool.query(
        `INSERT INTO message_records
           (id, conversation_key, external_message_id, direction, content_text,
            message_created_at, sender_snapshot_json)
         SELECT $1, cps.conversation_key, $2, 'incoming', 'a question', now() - interval '1 minute',
                '{}'::jsonb
           FROM conversation_pipeline_state cps WHERE cps.conversation_id = $3`,
        [messageId, `wamid.in.${messageId}`, conversationId],
      );
      return await fn();
    } finally {
      gateway.answer = null;
      await pool.query(`DELETE FROM organization_meta_api_tenant WHERE organization_id = $1`, [
        orgId,
      ]);
      for (const [name, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  it("an approval → done, a rejection → rejected, a second decision publishes nothing", async () => {
    const approved = await seedPendingApproval();
    await withAChannel(approved.conversationId, async () => {
      gateway.answer = () => ({
        status: "sent",
        channel: "whatsapp",
        message_id: "msg_realtime_1",
        provider_message_id: "wamid.realtime.1",
      });
      expect((await decide(approved.executionId, "approve")).statusCode).toBe(200);
      expect((await decide(approved.executionId, "approve")).statusCode).toBe(409);
    });
    expect(await statusesOf(approved.executionId)).toEqual(["done"]);

    const rejected = await seedPendingApproval();
    expect((await decide(rejected.executionId, "reject")).statusCode).toBe(200);
    expect((await decide(rejected.executionId, "reject")).statusCode).toBe(409);
    expect(await statusesOf(rejected.executionId)).toEqual(["rejected"]);
  });

  it("an approval the channel refuses → error", async () => {
    const p = await seedPendingApproval();
    await withAChannel(p.conversationId, async () => {
      gateway.answer = () => ({ status: "error", code: "META_REJECTED", message: "refused" });
      const res = await decide(p.executionId, "approve");
      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ status: "error" });
    });
    expect(await statusesOf(p.executionId)).toEqual(["error"]);
  });

  it("an approval the gateway does not confirm changes no status: nothing is published", async () => {
    const p = await seedPendingApproval();
    await withAChannel(p.conversationId, async () => {
      // The real client, which reaches nothing here: no word from the gateway.
      const res = await decide(p.executionId, "approve");
      expect(res.statusCode, res.body).toBe(502);
      expect(JSON.parse(res.body).error.code).toBe("UPSTREAM_UNAVAILABLE");
    });
    const status = await pool.query<{ status: string }>(
      `SELECT status FROM executions WHERE id = $1`,
      [p.executionId],
    );
    expect(status.rows[0]!.status).toBe("waiting_approval");
    expect(await statusesOf(p.executionId)).toEqual([]);
  });

  it("the expiry scan → expired", async () => {
    const { handleExpiryScan } = await import("@/modules/executions/expiry.js");
    const p = await seedPendingApproval();
    await pool.query(
      `UPDATE executions SET completed_at = now() - interval '1000 hours' WHERE id = $1`,
      [p.executionId],
    );
    await handleExpiryScan();
    expect(await statusesOf(p.executionId)).toEqual(["expired"]);
  });

  it("a staff cancel → cancelled, then the action event; a refused cancel publishes nothing", async () => {
    const c = await seedConversation({ owner: "ai" });
    const e = await seedGuardedExecution(c.conversationId, {
      mode: "autonomous_supervised",
      status: "processing",
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${e.executionId}/cancel`,
      headers: await staffHeaders(),
      payload: { reason: "stuck run" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await eventsOf(e.executionId)).toEqual([
      { execution_id: e.executionId, status: "cancelled" },
      { execution_id: e.executionId, action: "cancel" },
    ]);

    const refused = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${e.executionId}/cancel`,
      headers: await staffHeaders(),
      payload: { reason: "stuck run" },
    });
    expect(refused.statusCode).toBe(409);
    expect(await eventsOf(e.executionId)).toHaveLength(2);
  });
});

// /traces (harness contract 1.2.0). Each entry of a batch is judged on its
// own; the valid ones are stored once per (execution, attempt, step), up to
// 500 rows per execution; what is refused is counted on the execution and in
// the answer. One `execution.traces` event per batch that stored something.
describe("harness → backend /traces (contract 1.2.0)", () => {
  interface TraceRow {
    step_type: string;
    step_name: string;
    step_index: number;
    attempt_number: number;
    content: string | null;
    model: string | null;
    prompt_tokens: number | null;
    completion_tokens: number | null;
    cost_usd_micros: number | null;
    is_error: boolean;
    duration_ms: number | null;
    step_at: Date | null;
    input_json: unknown;
    output_json: unknown;
    input_is_sql_null: boolean;
    output_is_sql_null: boolean;
  }

  let subscriber: Redis;
  const received: Array<{ type: string; data: Record<string, unknown> }> = [];
  const flushed = new Set<string>();

  beforeAll(async () => {
    const ioredis = await import("ioredis");
    const { realtimeChannel } = await import("@/modules/realtime/publish.js");
    subscriber = new ioredis.Redis(process.env.REDIS_URL!);
    subscriber.on("message", (_channel: string, message: string) => {
      const event = JSON.parse(message) as { type: string; data: Record<string, unknown> };
      if (event.type === "test.flush") flushed.add(String(event.data["marker"]));
      else received.push(event);
    });
    await subscriber.subscribe(realtimeChannel(orgId));
  });

  afterAll(async () => {
    await subscriber?.quit();
  });

  /** Waits until every event the backend published so far has arrived. */
  async function flush(): Promise<void> {
    const { getRedis } = await import("@/lib/redis.js");
    const { realtimeChannel } = await import("@/modules/realtime/publish.js");
    const { uuidv7 } = await import("@/shared/uuid.js");
    const marker = uuidv7();
    await getRedis().publish(
      realtimeChannel(orgId),
      JSON.stringify({ type: "test.flush", data: { marker } }),
    );
    const deadline = Date.now() + 5_000;
    while (!flushed.has(marker)) {
      if (Date.now() > deadline) throw new Error("realtime flush marker never arrived");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function traceEventsOf(executionId: string): Promise<Array<Record<string, unknown>>> {
    await flush();
    return received
      .filter((e) => e.type === "execution.traces" && e.data["execution_id"] === executionId)
      .map((e) => e.data);
  }

  async function makeExecution(): Promise<{ id: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const id = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'autonomous_supervised','processing',$4,'http://harness.local',120000)`,
      [id, orgId, convId, sha256(token)],
    );
    return { id, token };
  }

  function postTraces(id: string, token: string, traces: unknown) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/traces`,
      headers: { "x-execution-token": token },
      payload: { traces },
    });
  }

  function step(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      step: n,
      type: "observation",
      content: `step ${n}`,
      timestamp: "2026-04-05T10:30:00.000Z",
      ...extra,
    };
  }

  async function rowsOf(executionId: string): Promise<TraceRow[]> {
    const r = await pool.query<TraceRow>(
      `SELECT step_type, step_name, step_index, attempt_number, content, model,
              prompt_tokens, completion_tokens, cost_usd_micros, is_error,
              duration_ms, step_at, input_json, output_json,
              input_json IS NULL AS input_is_sql_null,
              output_json IS NULL AS output_is_sql_null
         FROM execution_traces
        WHERE execution_id = $1
        ORDER BY attempt_number, step_index`,
      [executionId],
    );
    return r.rows;
  }

  async function rowCountOf(executionId: string): Promise<number> {
    const r = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM execution_traces WHERE execution_id = $1`,
      [executionId],
    );
    return r.rows[0]!.n;
  }

  async function rejectedCountOf(executionId: string): Promise<number> {
    const r = await pool.query<{ rejected_trace_count: number }>(
      `SELECT rejected_trace_count FROM executions WHERE id = $1`,
      [executionId],
    );
    return r.rows[0]!.rejected_trace_count;
  }

  /** Stores `count` steps (attempt 1, steps 0..count-1) straight in the table. */
  async function seedStoredSteps(executionId: string, count: number): Promise<void> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const ids = Array.from({ length: count }, () => uuidv7());
    await pool.query(
      `INSERT INTO execution_traces
         (id, execution_id, organization_id, step_type, step_name, step_index,
          attempt_number, content, step_at)
       SELECT t.id, $2, $3, 'thought', 'thought', t.n - 1, 1, 'seeded step', now()
         FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, n)`,
      [ids, executionId, orgId],
    );
  }

  const fullStep = {
    step: 2,
    type: "llm",
    content: "The model asked for the calendar tool.",
    timestamp: "2026-04-05T10:30:01.250Z",
    name: "reason",
    attempt: 2,
    duration_ms: 840,
    model: "example/model-small",
    usage: { prompt_tokens: 1200, completion_tokens: 85 },
    cost_usd_micros: 231,
    input: { messages: 4 },
    output: { tool: "read-calendar" },
    is_error: true,
  };

  it("a mixed batch: the valid entries are stored, the malformed and the oversized refused", async () => {
    const { id, token } = await makeExecution();
    const res = await postTraces(id, token, [
      fullStep,
      { step: 3, type: "daydream", content: "x", timestamp: "2026-04-05T10:30:02Z" },
      step(4, { input: { summary: "x".repeat(17_000) } }),
      step(0),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, rejected: 2 });

    const rows = await rowsOf(id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      step_type: "observation",
      step_name: "observation",
      step_index: 0,
      attempt_number: 1,
      content: "step 0",
      model: null,
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd_micros: null,
      is_error: false,
      duration_ms: null,
      step_at: new Date("2026-04-05T10:30:00.000Z"),
      input_json: null,
      output_json: null,
      input_is_sql_null: true,
      output_is_sql_null: true,
    });
    expect(rows[1]).toEqual({
      step_type: "llm",
      step_name: "reason",
      step_index: 2,
      attempt_number: 2,
      content: "The model asked for the calendar tool.",
      model: "example/model-small",
      prompt_tokens: 1200,
      completion_tokens: 85,
      cost_usd_micros: 231,
      is_error: true,
      duration_ms: 840,
      step_at: new Date("2026-04-05T10:30:01.250Z"),
      input_json: { messages: 4 },
      output_json: { tool: "read-calendar" },
      input_is_sql_null: false,
      output_is_sql_null: false,
    });
    expect(await rejectedCountOf(id)).toBe(2);
  });

  it("an entry the database could not hold is refused alone; the batch is stored", async () => {
    const { id, token } = await makeExecution();
    const res = await postTraces(id, token, [
      step(0, { content: "nul \u0000 inside" }),
      step(2_147_483_648),
      step(1, { timestamp: "0000-01-01T00:00:00Z" }),
      step(2, { input: { q: "lone \ud800 surrogate" } }),
      step(3),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 1, rejected: 4 });
    expect((await rowsOf(id)).map((r) => r.step_index)).toEqual([3]);
  });

  it("a 1.1.0 entry (only step, type, content, timestamp) is stored as attempt 1", async () => {
    const { id, token } = await makeExecution();
    const res = await postTraces(id, token, [
      {
        step: 0,
        type: "thought",
        content: "Looking up the hours.",
        timestamp: "2026-04-05T10:30:00Z",
      },
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    const rows = await rowsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      step_type: "thought",
      step_name: "thought",
      step_index: 0,
      attempt_number: 1,
      content: "Looking up the hours.",
    });
  });

  it("the cap at the boundary: 498 stored and 5 new → 2 stored, 3 refused; a stored step is still ignored", async () => {
    const { id, token } = await makeExecution();
    await seedStoredSteps(id, 498);
    const res = await postTraces(
      id,
      token,
      [1000, 1001, 1002, 1003, 1004].map((n) => step(n)),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, rejected: 3 });
    expect(await rowCountOf(id)).toBe(500);
    expect((await rowsOf(id)).filter((r) => r.step_index >= 1000).map((r) => r.step_index)).toEqual(
      [1000, 1001],
    );
    expect(await rejectedCountOf(id)).toBe(3);

    // At the cap, an entry already stored neither counts as refused nor is stored again.
    const again = await postTraces(id, token, [step(0), step(1001)]);
    expect(again.json()).toEqual({ accepted: 0, rejected: 0 });
    expect(await rowCountOf(id)).toBe(500);
    expect(await rejectedCountOf(id)).toBe(3);
  });

  it("two batches at the same moment cannot pass the cap", async () => {
    const { id, token } = await makeExecution();
    await seedStoredSteps(id, 498);
    const [a, b] = await Promise.all([
      postTraces(
        id,
        token,
        [2000, 2001, 2002].map((n) => step(n)),
      ),
      postTraces(
        id,
        token,
        [3000, 3001, 3002].map((n) => step(n)),
      ),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    const answers = [a.json(), b.json()] as Array<{ accepted: number; rejected: number }>;
    expect(answers.reduce((s, x) => s + x.accepted, 0)).toBe(2);
    expect(answers.reduce((s, x) => s + x.rejected, 0)).toBe(4);
    expect(await rowCountOf(id)).toBe(500);
    expect(await rejectedCountOf(id)).toBe(4);
  });

  it("a resent batch does not duplicate and is not counted as refused", async () => {
    const { id, token } = await makeExecution();
    const batch = [step(0), step(1, { attempt: 1 }), step(0, { attempt: 2 })];
    const first = await postTraces(id, token, batch);
    expect(first.json()).toEqual({ accepted: 3, rejected: 0 });
    const resent = await postTraces(id, token, batch);
    expect(resent.statusCode, resent.body).toBe(200);
    expect(resent.json()).toEqual({ accepted: 0, rejected: 0 });
    expect(await rowCountOf(id)).toBe(3);
    expect(await rejectedCountOf(id)).toBe(0);
  });

  it("a step repeated inside one batch is stored once (the first), not refused", async () => {
    const { id, token } = await makeExecution();
    const res = await postTraces(id, token, [
      step(0, { content: "first" }),
      step(0, { content: "second" }),
      step(1),
    ]);
    expect(res.json()).toEqual({ accepted: 2, rejected: 0 });
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.step_index, r.content])).toEqual([
      [0, "first"],
      [1, "step 1"],
    ]);
  });

  it("the refused entries add up on the execution, batch after batch", async () => {
    const { id, token } = await makeExecution();
    await postTraces(id, token, [step(0), { step: 1 }, { nonsense: true }]);
    expect(await rejectedCountOf(id)).toBe(2);
    await postTraces(id, token, [step(2), step(3, { attempt: 0 })]);
    expect(await rejectedCountOf(id)).toBe(3);
    // A batch with nothing refused leaves the counter as it is.
    await postTraces(id, token, [step(4)]);
    expect(await rejectedCountOf(id)).toBe(3);
  });

  it("execution.traces carries the count stored, and does not go out when nothing is stored", async () => {
    const { id, token } = await makeExecution();
    const res = await postTraces(id, token, [step(0), step(1), { step: 2 }]);
    expect(res.json()).toEqual({ accepted: 2, rejected: 1 });
    expect(await traceEventsOf(id)).toEqual([{ execution_id: id, count: 2 }]);

    // Only refused entries, then a resend of what is stored: no event.
    const refused = await postTraces(id, token, [{ step: 3 }]);
    expect(refused.json()).toEqual({ accepted: 0, rejected: 1 });
    const resent = await postTraces(id, token, [step(0), step(1)]);
    expect(resent.json()).toEqual({ accepted: 0, rejected: 0 });
    expect(await traceEventsOf(id)).toHaveLength(1);
  });

  it("a body that is wrong as a whole is refused with 400 and nothing is stored", async () => {
    const { id, token } = await makeExecution();
    const tooMany = await postTraces(
      id,
      token,
      Array.from({ length: 101 }, (_, n) => step(n)),
    );
    expect(tooMany.statusCode).toBe(400);
    const notAList = await postTraces(id, token, step(0));
    expect(notAList.statusCode).toBe(400);
    expect(await rowCountOf(id)).toBe(0);
    expect(await rejectedCountOf(id)).toBe(0);
    expect(await traceEventsOf(id)).toEqual([]);
  });

  it("a database failure is a 500 and the batch is not half stored; the resend then stores it", async () => {
    const { id, token } = await makeExecution();
    // The counter update (the last statement of the batch) fails for this
    // execution only, after its rows were inserted.
    await pool.query(
      `ALTER TABLE executions ADD CONSTRAINT test_traces_counter_fails
         CHECK (id <> '${id}'::uuid OR rejected_trace_count = 0) NOT VALID`,
    );
    const batch = [step(0), { step: 1 }];
    try {
      const failed = await postTraces(id, token, batch);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({ error: { code: "INTERNAL" } });
      expect(failed.body).not.toContain("step 0");
      expect(await rowCountOf(id)).toBe(0);
      expect(await traceEventsOf(id)).toEqual([]);
    } finally {
      await pool.query(`ALTER TABLE executions DROP CONSTRAINT test_traces_counter_fails`);
    }

    const resent = await postTraces(id, token, batch);
    expect(resent.json()).toEqual({ accepted: 1, rejected: 1 });
    expect(await rowCountOf(id)).toBe(1);
    expect(await rejectedCountOf(id)).toBe(1);
  });
});

// The harness sends /complete first and its last trace batch right after it
// (contract 1.2.0): /traces still takes the token of an ended execution for a
// short grace time, measured from COALESCE(completed_at, updated_at). The
// other callbacks keep refusing it.
describe("harness → backend /traces after the execution ends", () => {
  let graceMinutes: number;

  beforeAll(async () => {
    const traces = await import("@/integration/harness-traces.js");
    graceMinutes = traces.TRACE_GRACE_AFTER_END_MINUTES;
  });

  /**
   * An execution already in `status`. `completedMinutesAgo` null leaves
   * completed_at NULL (dead letter, cancel and staff transitions write only
   * updated_at).
   */
  async function makeEnded(opts: {
    status: string;
    completedMinutesAgo: number | null;
    updatedMinutesAgo: number;
  }): Promise<{ id: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const id = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms,
          completed_at, updated_at)
       VALUES ($1,$2,$3,'autonomous_supervised',$4,$5,'http://harness.local',120000,
               now() - $6::float8 * interval '1 minute',
               now() - $7::float8 * interval '1 minute')`,
      [
        id,
        orgId,
        convId,
        opts.status,
        sha256(token),
        opts.completedMinutesAgo,
        opts.updatedMinutesAgo,
      ],
    );
    return { id, token };
  }

  async function makeLive(): Promise<{ id: string; token: string }> {
    const { uuidv7 } = await import("@/shared/uuid.js");
    const id = uuidv7();
    const token = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES ($1,$2,$3,'autonomous_supervised','processing',$4,'http://harness.local',120000)`,
      [id, orgId, convId, sha256(token)],
    );
    return { id, token };
  }

  /** Done `minutesAgo` minutes ago, through /complete (completed_at set). */
  function doneAgo(minutesAgo: number) {
    return makeEnded({
      status: "done",
      completedMinutesAgo: minutesAgo,
      updatedMinutesAgo: minutesAgo,
    });
  }

  function postTraces(id: string, token: string, traces: unknown) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/traces`,
      headers: { "x-execution-token": token },
      payload: { traces },
    });
  }

  function step(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      step: n,
      type: "observation",
      content: `step ${n}`,
      timestamp: "2026-04-05T10:30:00.000Z",
      ...extra,
    };
  }

  async function rowCountOf(executionId: string): Promise<number> {
    const r = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM execution_traces WHERE execution_id = $1`,
      [executionId],
    );
    return r.rows[0]!.n;
  }

  async function executionRowOf(executionId: string): Promise<{
    status: string;
    updated_at: Date;
    completed_at: Date | null;
    rejected_trace_count: number;
  }> {
    const r = await pool.query<{
      status: string;
      updated_at: Date;
      completed_at: Date | null;
      rejected_trace_count: number;
    }>(
      `SELECT status, updated_at, completed_at, rejected_trace_count
         FROM executions WHERE id = $1`,
      [executionId],
    );
    return r.rows[0]!;
  }

  const completeBody = {
    response_text: "Agendado.",
    sentiment: "neutral",
    strategy: "direct",
    usage: { prompt_tokens: 0, completion_tokens: 0 },
  };

  it("an execution done 1 minute ago: the batch is accepted and stored", async () => {
    const { id, token } = await doneAgo(1);
    const res = await postTraces(id, token, [step(0), step(1)]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, rejected: 0 });
    expect(await rowCountOf(id)).toBe(2);
  });

  it("an execution done 11 minutes ago: 401 and nothing is stored", async () => {
    const { id, token } = await doneAgo(graceMinutes + 1);
    const res = await postTraces(id, token, [step(0)]);
    expect(res.statusCode).toBe(401);
    expect(await rowCountOf(id)).toBe(0);
  });

  it("the last batch right after /complete is accepted", async () => {
    const { id, token } = await makeLive();
    await theAiHasTheConversation();
    const done = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: { ...completeBody, organization_id: orgId },
    });
    expect(done.statusCode, done.body).toBe(200);
    expect((await executionRowOf(id)).status).toBe("done");

    const res = await postTraces(id, token, [step(0)]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
  });

  it("the last batch right after a dead letter is accepted", async () => {
    const { id, token } = await makeLive();
    const dead = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "dead_letter" },
    });
    expect(dead.statusCode, dead.body).toBe(200);
    expect((await executionRowOf(id)).status).toBe("dead_letter");

    const res = await postTraces(id, token, [step(0)]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
  });

  it.each(["done", "error", "cancelled", "dead_letter"])(
    "%s with completed_at NULL is measured from updated_at: accepted inside, 401 outside",
    async (status) => {
      const inside = await makeEnded({ status, completedMinutesAgo: null, updatedMinutesAgo: 1 });
      const accepted = await postTraces(inside.id, inside.token, [step(0)]);
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toEqual({ accepted: 1, rejected: 0 });

      const outside = await makeEnded({
        status,
        completedMinutesAgo: null,
        updatedMinutesAgo: graceMinutes + 1,
      });
      const refused = await postTraces(outside.id, outside.token, [step(0)]);
      expect(refused.statusCode).toBe(401);
      expect(await rowCountOf(outside.id)).toBe(0);
    },
  );

  it("completed_at, when set, is the end even if updated_at is more recent", async () => {
    const { id, token } = await makeEnded({
      status: "error",
      completedMinutesAgo: graceMinutes + 1,
      updatedMinutesAgo: 1,
    });
    const res = await postTraces(id, token, [step(0)]);
    expect(res.statusCode).toBe(401);
  });

  it("/status running still refuses the token of an ended execution (401)", async () => {
    const { id, token } = await doneAgo(1);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload: { status: "running" },
    });
    expect(res.statusCode).toBe(401);
    expect((await executionRowOf(id)).status).toBe("done");
  });

  it("/stream still refuses the token of an ended execution (401)", async () => {
    const { id, token } = await doneAgo(1);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/stream`,
      headers: { "x-execution-token": token },
      payload: { index: 0, chunk: "late chunk" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("/complete of an ended execution is told how it ended (200) and changes nothing", async () => {
    const { id, token } = await doneAgo(1);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: { ...completeBody, organization_id: orgId },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect((await executionRowOf(id)).status).toBe("done");
  });

  it("the token of an ended execution on another execution's /traces is 403", async () => {
    const ended = await doneAgo(1);
    const other = await makeLive();
    const res = await postTraces(other.id, ended.token, [step(0)]);
    expect(res.statusCode).toBe(403);
    expect(await rowCountOf(other.id)).toBe(0);
    expect(await rowCountOf(ended.id)).toBe(0);
  });

  it("the caps hold after the end: 500 per execution, 16 KB per entry, 100 per batch", async () => {
    const { id, token } = await doneAgo(1);
    const { uuidv7 } = await import("@/shared/uuid.js");
    const ids = Array.from({ length: 498 }, () => uuidv7());
    await pool.query(
      `INSERT INTO execution_traces
         (id, execution_id, organization_id, step_type, step_name, step_index,
          attempt_number, content, step_at)
       SELECT t.id, $2, $3, 'thought', 'thought', t.n - 1, 1, 'seeded step', now()
         FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, n)`,
      [ids, id, orgId],
    );
    const res = await postTraces(id, token, [
      step(1000),
      step(1001, { input: { summary: "x".repeat(17_000) } }),
      step(1002),
      step(1003),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, rejected: 2 });
    expect(await rowCountOf(id)).toBe(500);

    const tooMany = await postTraces(
      id,
      token,
      Array.from({ length: 101 }, (_, n) => step(2000 + n)),
    );
    expect(tooMany.statusCode).toBe(400);
    expect(await rowCountOf(id)).toBe(500);
  });

  it("storing a batch does not move the end the grace time is measured from", async () => {
    // completed_at NULL: the end is updated_at, the column a write could bump.
    const { id, token } = await makeEnded({
      status: "dead_letter",
      completedMinutesAgo: null,
      updatedMinutesAgo: graceMinutes - 1,
    });
    const before = await executionRowOf(id);

    // A valid entry and a refused one, so the refused counter is updated too.
    const first = await postTraces(id, token, [step(0), { step: 1 }]);
    expect(first.json()).toEqual({ accepted: 1, rejected: 1 });
    const second = await postTraces(id, token, [step(2), { step: 3 }]);
    expect(second.json()).toEqual({ accepted: 1, rejected: 1 });

    const after = await executionRowOf(id);
    expect(after.rejected_trace_count).toBe(2);
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after.completed_at).toBeNull();
  });
});

// Attempts of an execution (harness contract 1.2.0 `attempt` on `running`).
// An attempt opens on `running` and is closed by the outcome that ends it;
// a harness that never sends `running` (1.1.0) still ends with attempt 1.
describe("execution attempts: each run of an execution and how it ended", () => {
  interface AttemptRow {
    attempt_number: number;
    outcome: string;
    error_summary: string | null;
    started_at: Date;
    ended_at: Date | null;
  }

  async function attemptsOf(executionId: string): Promise<AttemptRow[]> {
    const r = await pool.query<AttemptRow>(
      `SELECT attempt_number, outcome, error_summary, started_at, ended_at
         FROM execution_attempts WHERE execution_id = $1 ORDER BY attempt_number`,
      [executionId],
    );
    return r.rows;
  }

  /** Number, outcome and summary of each attempt, and whether it ended. */
  async function historyOf(
    executionId: string,
  ): Promise<Array<[number, string, string | null, boolean]>> {
    return (await attemptsOf(executionId)).map((a) => [
      a.attempt_number,
      a.outcome,
      a.error_summary,
      a.ended_at !== null,
    ]);
  }

  async function statusOf(executionId: string): Promise<string> {
    const r = await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [
      executionId,
    ]);
    return r.rows[0]!.status;
  }

  function postStatus(id: string, token: string, payload: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/status`,
      headers: { "x-execution-token": token },
      payload,
    });
  }

  function complete(id: string, token: string, strategy = "direct") {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${id}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        response_text: "We open at 10am.",
        sentiment: "neutral",
        strategy,
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
  }

  async function staffAction(executionId: string, action: string) {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const token = await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
    return app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${executionId}/${action}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: "test action" },
    });
  }

  async function seedExecution(
    opts: { mode?: "manual_assisted" | "autonomous_supervised"; status?: string } = {},
  ): Promise<{ executionId: string; token: string; conversationId: string }> {
    const c = await seedConversation({ owner: "ai" });
    await seedMessages(c.conversationKey, 1);
    const e = await seedGuardedExecution(c.conversationId, {
      mode: opts.mode ?? "autonomous_supervised",
      status: opts.status ?? "dispatching",
    });
    return { ...e, conversationId: c.conversationId };
  }

  /** dispatching → processing through the harness's `running`. */
  async function seedRunning(
    opts: { mode?: "manual_assisted" | "autonomous_supervised"; attempt?: number } = {},
  ): Promise<{ executionId: string; token: string; conversationId: string }> {
    const e = await seedExecution({ mode: opts.mode });
    const body = opts.attempt === undefined ? {} : { attempt: opts.attempt };
    const res = await postStatus(e.executionId, e.token, { status: "running", ...body });
    expect(res.statusCode, res.body).toBe(200);
    return e;
  }

  it("running opens attempt 1; running again in the same attempt changes nothing", async () => {
    const e = await seedRunning();
    const [first] = await attemptsOf(e.executionId);
    expect(await historyOf(e.executionId)).toEqual([[1, "running", null, false]]);

    expect((await postStatus(e.executionId, e.token, { status: "running" })).statusCode).toBe(200);
    expect(
      (await postStatus(e.executionId, e.token, { status: "running", attempt: 1 })).statusCode,
    ).toBe(200);
    const after = await attemptsOf(e.executionId);
    expect(after).toHaveLength(1);
    expect(after[0]!.started_at).toEqual(first!.started_at);
  });

  it("running with attempt 2 closes attempt 1 as retried at the moment 2 opens", async () => {
    const e = await seedRunning({ attempt: 1 });
    const res = await postStatus(e.executionId, e.token, { status: "running", attempt: 2 });
    expect(res.statusCode, res.body).toBe(200);

    expect(await historyOf(e.executionId)).toEqual([
      [1, "retried", null, true],
      [2, "running", null, false],
    ]);
    const [one, two] = await attemptsOf(e.executionId);
    expect(one!.ended_at).toEqual(two!.started_at);

    // A late `running` of attempt 1 does not reopen or change it.
    expect(
      (await postStatus(e.executionId, e.token, { status: "running", attempt: 1 })).statusCode,
    ).toBe(200);
    expect(await historyOf(e.executionId)).toEqual([
      [1, "retried", null, true],
      [2, "running", null, false],
    ]);
  });

  it("a running that arrives after a later attempt opened does not open its own", async () => {
    const e = await seedRunning({ attempt: 1 });
    await postStatus(e.executionId, e.token, { status: "running", attempt: 3 });
    // Attempt 2 was never reported in time: its `running` is late news.
    const late = await postStatus(e.executionId, e.token, { status: "running", attempt: 2 });
    expect(late.statusCode, late.body).toBe(200);

    expect(await historyOf(e.executionId)).toEqual([
      [1, "retried", null, true],
      [3, "running", null, false],
    ]);
  });

  it("paused leaves the attempt open", async () => {
    const e = await seedRunning();
    expect((await postStatus(e.executionId, e.token, { status: "paused" })).statusCode).toBe(200);
    expect(await historyOf(e.executionId)).toEqual([[1, "running", null, false]]);
  });

  it("/complete ending in done closes the attempt as completed", async () => {
    const e = await seedRunning({ mode: "autonomous_supervised" });
    const res = await complete(e.executionId, e.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, status: "done" });
    expect(await historyOf(e.executionId)).toEqual([[1, "completed", null, true]]);
  });

  it("/complete ending in waiting_approval closes the attempt as completed; the decision does not touch it", async () => {
    const e = await seedRunning({ mode: "manual_assisted" });
    const res = await complete(e.executionId, e.token);
    expect(JSON.parse(res.body)).toEqual({ ok: true, status: "waiting_approval" });
    expect(await historyOf(e.executionId)).toEqual([[1, "completed", null, true]]);
    const before = await attemptsOf(e.executionId);

    const { uuidv7 } = await import("@/shared/uuid.js");
    const rejected = await app.inject({
      method: "POST",
      url: `/api/v1/organizations/${orgId}/executions/${e.executionId}/reject`,
      headers: { "x-test-clerk-organization": orgId, "idempotency-key": `reject-${uuidv7()}` },
      payload: { rejection_reason_code: "other" },
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(await attemptsOf(e.executionId)).toEqual(before);
  });

  it("/complete ending in error closes the attempt as failed, with a code and never the answer", async () => {
    const e = await seedRunning();
    const res = await complete(e.executionId, e.token, "failed");
    expect(JSON.parse(res.body)).toEqual({ ok: true, status: "error" });
    expect(await historyOf(e.executionId)).toEqual([[1, "failed", "harness_failed", true]]);
  });

  it("an execution that never got running ends with attempt 1, started at its dispatch time", async () => {
    const e = await seedExecution({ status: "dispatching" });
    await pool.query(
      `UPDATE executions SET dispatched_at = now() - interval '30 seconds' WHERE id = $1`,
      [e.executionId],
    );
    const res = await complete(e.executionId, e.token);
    expect(res.statusCode, res.body).toBe(200);

    expect(await historyOf(e.executionId)).toEqual([[1, "completed", null, true]]);
    const dispatched = await pool.query<{ dispatched_at: Date }>(
      `SELECT dispatched_at FROM executions WHERE id = $1`,
      [e.executionId],
    );
    const [attempt] = await attemptsOf(e.executionId);
    expect(attempt!.started_at).toEqual(dispatched.rows[0]!.dispatched_at);
    expect(attempt!.ended_at!.getTime()).toBeGreaterThanOrEqual(attempt!.started_at.getTime());
  });

  it("dead_letter closes the open attempt with the harness's reason, cut to 500 characters", async () => {
    const e = await seedRunning({ attempt: 7 });
    const reason = "provider unavailable ".repeat(50);
    const res = await postStatus(e.executionId, e.token, {
      status: "dead_letter",
      failedReason: reason,
    });
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "transitioned" });

    const [attempt] = await attemptsOf(e.executionId);
    expect(attempt).toMatchObject({ attempt_number: 7, outcome: "dead_letter" });
    expect(attempt!.error_summary).toBe(reason.slice(0, 500));
    expect(attempt!.error_summary).toHaveLength(500);
    expect(attempt!.ended_at).not.toBeNull();
  });

  it("a repeated dead_letter does not change the attempt", async () => {
    const e = await seedRunning();
    await postStatus(e.executionId, e.token, { status: "dead_letter", failedReason: "first" });
    const before = await attemptsOf(e.executionId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ outcome: "dead_letter", error_summary: "first" });

    const again = await postStatus(e.executionId, e.token, {
      status: "dead_letter",
      failedReason: "second",
    });
    expect(JSON.parse(again.body)).toEqual({ ok: true, outcome: "noop_idempotent" });
    expect(await attemptsOf(e.executionId)).toEqual(before);
  });

  it("dead_letter after a failed /complete leaves the failed attempt as it was", async () => {
    const e = await seedRunning();
    await complete(e.executionId, e.token, "failed");
    const before = await attemptsOf(e.executionId);

    const res = await postStatus(e.executionId, e.token, {
      status: "dead_letter",
      failedReason: "attempts exhausted",
    });
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "transitioned" });
    expect(await attemptsOf(e.executionId)).toEqual(before);
  });

  it("a dead_letter ignored on a done execution changes nothing", async () => {
    const e = await seedRunning();
    await complete(e.executionId, e.token);
    const before = await attemptsOf(e.executionId);
    const res = await postStatus(e.executionId, e.token, { status: "dead_letter" });
    expect(JSON.parse(res.body)).toEqual({ ok: true, outcome: "noop_done_anomaly" });
    expect(await attemptsOf(e.executionId)).toEqual(before);
  });

  it("status cancelled closes the attempt as cancelled", async () => {
    const e = await seedRunning();
    expect((await postStatus(e.executionId, e.token, { status: "cancelled" })).statusCode).toBe(
      200,
    );
    expect(await historyOf(e.executionId)).toEqual([[1, "cancelled", null, true]]);
  });

  it("the staff cancel closes the attempt as cancelled; a refused cancel changes nothing", async () => {
    const e = await seedRunning();
    expect((await staffAction(e.executionId, "cancel")).statusCode).toBe(200);
    expect(await historyOf(e.executionId)).toEqual([[1, "cancelled", null, true]]);
    const before = await attemptsOf(e.executionId);

    expect((await staffAction(e.executionId, "cancel")).statusCode).toBe(409);
    expect(await attemptsOf(e.executionId)).toEqual(before);
  });

  it("the staff overrides that cancel a live execution close its attempt as cancelled", async () => {
    const toHuman = await seedRunning();
    const human = await staffAction(toHuman.executionId, "override-human");
    expect(human.statusCode, human.body).toBe(200);
    expect(await historyOf(toHuman.executionId)).toEqual([[1, "cancelled", null, true]]);

    const toAi = await seedRunning();
    const ai = await staffAction(toAi.executionId, "override-ai");
    expect(ai.statusCode, ai.body).toBe(200);
    expect(await historyOf(toAi.executionId)).toEqual([[1, "cancelled", null, true]]);
    // The execution that replaces it has no attempt until its own `running`.
    const newId = (JSON.parse(ai.body) as { new_execution_id: string }).new_execution_id;
    expect(await attemptsOf(newId)).toEqual([]);
  });

  it("the staff unlock closes the attempt as failed, with a code", async () => {
    const e = await seedRunning();
    const res = await staffAction(e.executionId, "unlock");
    expect(res.statusCode, res.body).toBe(200);
    expect(await statusOf(e.executionId)).toBe("error");
    expect(await historyOf(e.executionId)).toEqual([[1, "failed", "staff_unlock", true]]);
  });

  it("the timeout scan closes the attempts of every execution it claims", async () => {
    const { handleTimeoutScan } = await import("@/modules/orchestration/timeout.js");
    const running = await seedRunning({ attempt: 2 });
    const silent = await seedExecution({ status: "dispatching" });
    for (const id of [running.executionId, silent.executionId]) {
      await pool.query(
        `UPDATE executions SET dispatched_at = now() - interval '10 minutes' WHERE id = $1`,
        [id],
      );
    }

    await handleTimeoutScan();

    expect(await statusOf(running.executionId)).toBe("timeout");
    expect(await historyOf(running.executionId)).toEqual([[2, "timeout", null, true]]);
    expect(await historyOf(silent.executionId)).toEqual([[1, "timeout", null, true]]);
  });

  it("two running callbacks at the same moment record one attempt", async () => {
    const e = await seedExecution({ status: "dispatching" });
    const answers = await Promise.all([
      postStatus(e.executionId, e.token, { status: "running" }),
      postStatus(e.executionId, e.token, { status: "running" }),
      postStatus(e.executionId, e.token, { status: "running" }),
    ]);
    expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 200]);
    expect(await historyOf(e.executionId)).toEqual([[1, "running", null, false]]);

    const retried = await Promise.all([
      postStatus(e.executionId, e.token, { status: "running", attempt: 2 }),
      postStatus(e.executionId, e.token, { status: "running", attempt: 2 }),
    ]);
    expect(retried.map((a) => a.statusCode)).toEqual([200, 200]);
    expect(await historyOf(e.executionId)).toEqual([
      [1, "retried", null, true],
      [2, "running", null, false],
    ]);
  });

  it("a failure to record the attempt never changes the callback's answer", async () => {
    const e = await seedExecution({ status: "dispatching" });
    // Every write of attempts of this execution fails.
    await pool.query(
      `ALTER TABLE execution_attempts ADD CONSTRAINT test_attempts_write_fails
         CHECK (execution_id <> '${e.executionId}'::uuid) NOT VALID`,
    );
    try {
      const running = await postStatus(e.executionId, e.token, { status: "running", attempt: 1 });
      expect(running.statusCode, running.body).toBe(200);
      expect(JSON.parse(running.body)).toEqual({ ok: true });
      expect(await statusOf(e.executionId)).toBe("processing");

      const done = await complete(e.executionId, e.token);
      expect(done.statusCode, done.body).toBe(200);
      expect(JSON.parse(done.body)).toEqual({ ok: true, status: "done" });
      expect(await statusOf(e.executionId)).toBe("done");
      expect(await attemptsOf(e.executionId)).toEqual([]);
    } finally {
      await pool.query(`ALTER TABLE execution_attempts DROP CONSTRAINT test_attempts_write_fails`);
    }
  });
});
