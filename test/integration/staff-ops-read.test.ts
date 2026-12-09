/**
 * Integration test — staff reads (Module 17): declared format, explicit
 * columns, organization name, filters.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-ops-read.test.ts
 */
import { randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let newId: () => string;

const tokens: Record<"admin" | "support" | "observer", string> = {
  admin: "",
  support: "",
  observer: "",
};
const ids = {
  orgA: "",
  orgB: "",
  conversationA: "",
  conversationB: "",
  windowDone: "",
  windowSkipped: "",
  windowOpen: "",
  execDone: "",
  execError: "",
  execDead: "",
  execOld: "",
  execProcessing: "",
  execB: "",
};
const KEY_A = "channel:wa:acc-a:conversation-a";
const KEY_B = "channel:wa:acc-b:conversation-b";

const EXECUTION_KEYS = [
  "buffer_window_id",
  "completed_at",
  "conversation_id",
  "conversation_key",
  "created_at",
  "dispatched_at",
  "duration_ms",
  "execution_mode",
  "id",
  "organization_id",
  "organization_name",
  "original_execution_id",
  "processing_timeout_ms",
  "status",
  "timeout_at",
  "updated_at",
];

async function seedExecution(opts: {
  id: string;
  orgId: string;
  conversationId: string;
  status: string;
  dispatchedAgo: string;
  completedAfterMs?: number;
  windowId?: string;
  resultPayload?: Record<string, unknown>;
}): Promise<void> {
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, buffer_window_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms,
        dispatched_at, completed_at, result_payload, created_at)
     VALUES ($1,$2,$3,$4,'autonomous_supervised',$5,$6,'http://h.local',120000,
             now() - $7::interval,
             CASE WHEN $8::int IS NULL THEN NULL
                  ELSE now() - $7::interval + make_interval(secs => $8::int / 1000.0) END,
             $9::jsonb, now() - $7::interval)`,
    [
      opts.id,
      opts.orgId,
      opts.conversationId,
      opts.windowId ?? null,
      opts.status,
      randomBytes(32).toString("hex"),
      opts.dispatchedAgo,
      opts.completedAfterMs ?? null,
      opts.resultPayload ? JSON.stringify(opts.resultPayload) : null,
    ],
  );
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
  process.env.NODE_ENV = "test";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  for (const key of Object.keys(ids) as Array<keyof typeof ids>) ids[key] = uuidv7();

  for (const [orgId, name] of [
    [ids.orgA, "Org Alpha"],
    [ids.orgB, "Org Beta"],
  ] as const) {
    await pool.query(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR')`,
      [orgId, name],
    );
  }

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

  for (const [orgId, conversationId, conversationKey] of [
    [ids.orgA, ids.conversationA, KEY_A],
    [ids.orgB, ids.conversationB, KEY_B],
  ] as const) {
    const customerId = uuidv7();
    await pool.query(
      `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
      [customerId, orgId],
    );
    await pool.query(
      `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
       VALUES ($1,$2,$3,'open','ai')`,
      [conversationId, orgId, customerId],
    );
    await pool.query(
      `INSERT INTO conversation_pipeline_state
         (id, organization_id, conversation_id, conversation_key, version)
       VALUES ($1,$2,$3,$4,'1')`,
      [uuidv7(), orgId, conversationId, conversationKey],
    );
  }

  await seedExecution({
    id: ids.execDone,
    orgId: ids.orgA,
    conversationId: ids.conversationA,
    status: "done",
    dispatchedAgo: "2 hours",
    completedAfterMs: 2500,
    resultPayload: { intents: [{ name: "question" }] },
  });
  await seedExecution({
    id: ids.execError,
    orgId: ids.orgA,
    conversationId: ids.conversationA,
    status: "error",
    dispatchedAgo: "3 hours",
  });
  await seedExecution({
    id: ids.execDead,
    orgId: ids.orgA,
    conversationId: ids.conversationA,
    status: "dead_letter",
    dispatchedAgo: "1 hour",
  });
  await seedExecution({
    id: ids.execOld,
    orgId: ids.orgA,
    conversationId: ids.conversationA,
    status: "error",
    dispatchedAgo: "10 days",
  });
  await seedExecution({
    id: ids.execProcessing,
    orgId: ids.orgA,
    conversationId: ids.conversationA,
    status: "processing",
    dispatchedAgo: "5 minutes",
  });
  await seedExecution({
    id: ids.execB,
    orgId: ids.orgB,
    conversationId: ids.conversationB,
    status: "done",
    dispatchedAgo: "30 minutes",
    completedAfterMs: 1000,
  });

  // Three windows of organization A: one that ran, one skipped, one open.
  await pool.query(
    `INSERT INTO buffer_windows
       (id, organization_id, conversation_id, conversation_key, window_sequence, state,
        cutoff_at, closed_at, message_count, latest_execution_id, latest_execution_status)
     VALUES ($1,$2,$3,$4,1,'closed', now(), now(), 2, $5, 'dispatching'),
            ($6,$2,$3,$4,2,'closed', now(), now(), 1, NULL, 'skipped_owner'),
            ($7,$2,$3,$4,3,'open', now() + interval '8 seconds', NULL, 1, NULL, NULL)`,
    [
      ids.windowDone,
      ids.orgA,
      ids.conversationA,
      KEY_A,
      ids.execDone,
      ids.windowSkipped,
      ids.windowOpen,
    ],
  );
  await pool.query(`UPDATE executions SET buffer_window_id = $1 WHERE id = $2`, [
    ids.windowDone,
    ids.execDone,
  ]);
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at,
        sender_snapshot_json, media_json)
     VALUES ($1,$3,'wamid.one','incoming','first message', now() - interval '2 hours 10 seconds',
             '{"phone":"must-not-leave"}'::jsonb, NULL),
            ($2,$3,'wamid.two','incoming',NULL, now() - interval '2 hours 5 seconds',
             NULL, '{"kind":"image"}'::jsonb)`,
    [uuidv7(), uuidv7(), KEY_A],
  );

  await pool.query(
    `INSERT INTO staff_manual_actions
       (id, organization_id, execution_id, action_type, reason, actor_staff_id)
     VALUES ($1,$2,$3,'replay','endpoint is back','staff-test')`,
    [uuidv7(), ids.orgA, ids.execDead],
  );
  await pool.query(
    `INSERT INTO execution_traces
       (id, execution_id, organization_id, step_type, step_name, input_json, output_json, duration_ms)
     VALUES ($1,$2,$3,'tool_call','search-faq','{"query":"hours"}'::jsonb,'{"hits":1}'::jsonb,88)`,
    [uuidv7(), ids.execDone, ids.orgA],
  );
  await pool.query(
    `INSERT INTO audit_events
       (id, organization_id, entity_type, entity_id, action, actor_type, reason_text, execution_id, after_json)
     VALUES ($1,$4,'execution',$6,'replay','user','endpoint is back',$6,'{"actor_staff_id":"staff-test"}'::jsonb),
            ($2,$4,'conversation',$7,'conversation.handoff','system','=SUM(1)',NULL,NULL),
            ($3,$5,'execution',$8,'cancel','user','test',$8,NULL)`,
    [uuidv7(), uuidv7(), uuidv7(), ids.orgA, ids.orgB, ids.execDead, ids.conversationA, ids.execB],
  );
}, 180_000);

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

function get(url: string, role: keyof typeof tokens = "admin") {
  return app.inject({ method: "GET", url, headers: { authorization: `Bearer ${tokens[role]}` } });
}

interface Page<T> {
  data: T[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
type Item = Record<string, unknown>;

describe("staff reads: executions", () => {
  it("lists executions in the declared format, without internal columns", async () => {
    const res = await get("/api/v1/staff/executions?per_page=50");
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as Page<Item>;
    expect(body.pagination.total).toBe(6);
    expect(body.data).toHaveLength(6);
    for (const item of body.data) {
      expect(Object.keys(item).sort()).toEqual(EXECUTION_KEYS);
    }
    expect(res.body).not.toContain("execution_token_hash");
    expect(res.body).not.toContain("h.local");
    const done = body.data.find((e) => e["id"] === ids.execDone)!;
    expect(done["organization_name"]).toBe("Org Alpha");
    expect(done["conversation_key"]).toBe(KEY_A);
    expect(done["duration_ms"]).toBe(2500);
    expect(body.data[0]!["id"]).toBe(ids.execProcessing); // most recent first
  });

  it("filters by organization, status and date", async () => {
    const byOrg = (
      await get(`/api/v1/staff/executions?organization_id=${ids.orgB}`)
    ).json() as Page<Item>;
    expect(byOrg.data.map((e) => e["id"])).toEqual([ids.execB]);

    const byStatus = (
      await get("/api/v1/staff/executions?status=dead_letter")
    ).json() as Page<Item>;
    expect(byStatus.data.map((e) => e["id"])).toEqual([ids.execDead]);

    const from = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const byDate = (
      await get(`/api/v1/staff/executions?date_from=${encodeURIComponent(from)}`)
    ).json() as Page<Item>;
    expect(byDate.data.map((e) => e["id"]).sort()).toEqual(
      [ids.execDead, ids.execProcessing, ids.execB].sort(),
    );
  });

  it("rejects a malformed filter as invalid input", async () => {
    const badOrg = await get("/api/v1/staff/executions?organization_id=not-a-uuid");
    expect(badOrg.statusCode).toBe(400);
    expect((badOrg.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
    const badDate = await get("/api/v1/staff/executions?date_from=yesterday");
    expect(badDate.statusCode).toBe(400);
  });

  it("returns the detail with payload, attempts and manual actions", async () => {
    const dead = (await get(`/api/v1/staff/executions/${ids.execDead}`)).json() as {
      execution: Item & { manual_actions: Item[] };
    };
    expect(dead.execution["attempts"]).toEqual([]);
    expect(dead.execution["result_payload"]).toBeNull();
    expect(dead.execution.manual_actions).toHaveLength(1);
    expect(Object.keys(dead.execution.manual_actions[0]!).sort()).toEqual([
      "action_type",
      "actor_staff_id",
      "buffer_window_id",
      "created_at",
      "id",
      "reason",
      "request_payload_json",
      "result_snapshot_json",
    ]);

    const done = (await get(`/api/v1/staff/executions/${ids.execDone}`)).json() as {
      execution: Item;
    };
    expect(done.execution["result_payload"]).toEqual({ intents: [{ name: "question" }] });
    expect(done.execution).not.toHaveProperty("execution_token_hash");

    expect((await get(`/api/v1/staff/executions/${newId()}`)).statusCode).toBe(404);
  });

  it("lets every staff role read", async () => {
    expect((await get("/api/v1/staff/executions", "observer")).statusCode).toBe(200);
    expect((await get("/api/v1/staff/executions", "support")).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/staff/executions" })).statusCode).toBe(
      401,
    );
  });

  it("lists dead letters and the executions of a conversation in the same format", async () => {
    const dead = (await get("/api/v1/staff/dead-letters")).json() as Page<Item>;
    expect(dead.data.map((e) => e["id"])).toEqual([ids.execDead]);
    expect(Object.keys(dead.data[0]!).sort()).toEqual(EXECUTION_KEYS);

    const ofConversation = (
      await get(`/api/v1/staff/conversations/${ids.conversationA}/executions`)
    ).json() as { data: Item[] };
    expect(ofConversation.data).toHaveLength(5);
    expect(Object.keys(ofConversation.data[0]!).sort()).toEqual(EXECUTION_KEYS);
  });

  it("reads the conversation key of an execution without a window from its conversation", async () => {
    const list = (await get("/api/v1/staff/executions?per_page=50")).json() as Page<Item>;
    const byId = new Map(list.data.map((e) => [e["id"], e]));
    expect(byId.get(ids.execB)!["buffer_window_id"]).toBeNull();
    expect(byId.get(ids.execB)!["conversation_key"]).toBe(KEY_B);
    expect(byId.get(ids.execError)!["conversation_key"]).toBe(KEY_A);
    // With a window, the key is still the one of the window.
    expect(byId.get(ids.execDone)!["buffer_window_id"]).toBe(ids.windowDone);
    expect(byId.get(ids.execDone)!["conversation_key"]).toBe(KEY_A);

    const detail = (await get(`/api/v1/staff/executions/${ids.execB}`)).json() as {
      execution: Item;
    };
    expect(detail.execution["conversation_key"]).toBe(KEY_B);
  });

  it("filters executions by conversation key, with or without a window", async () => {
    const ofA = (
      await get(
        `/api/v1/staff/executions?per_page=50&conversation_key=${encodeURIComponent(KEY_A)}`,
      )
    ).json() as Page<Item>;
    expect(ofA.data.map((e) => e["id"]).sort()).toEqual(
      [ids.execDone, ids.execError, ids.execDead, ids.execOld, ids.execProcessing].sort(),
    );
    expect(ofA.pagination.total).toBe(5);

    const ofB = (
      await get(`/api/v1/staff/executions?conversation_key=${encodeURIComponent(KEY_B)}`)
    ).json() as Page<Item>;
    expect(ofB.data.map((e) => e["id"])).toEqual([ids.execB]);

    const none = (
      await get("/api/v1/staff/executions?conversation_key=channel%3Awa%3Anone%3Anone")
    ).json() as Page<Item>;
    expect(none.data).toEqual([]);
  });

  it("filters dead letters by conversation key, without a window", async () => {
    const ofA = (
      await get(`/api/v1/staff/dead-letters?conversation_key=${encodeURIComponent(KEY_A)}`)
    ).json() as Page<Item>;
    expect(ofA.data.map((e) => e["id"])).toEqual([ids.execDead]);
    expect(ofA.data[0]!["conversation_key"]).toBe(KEY_A);
    expect(ofA.pagination.total).toBe(1);

    const ofB = (
      await get(`/api/v1/staff/dead-letters?conversation_key=${encodeURIComponent(KEY_B)}`)
    ).json() as Page<Item>;
    expect(ofB.data).toEqual([]);
  });

  it("returns traces, reasoning and intents", async () => {
    const traces = (await get(`/api/v1/staff/executions/${ids.execDone}/traces`)).json() as {
      data: Item[];
    };
    expect(traces.data).toHaveLength(1);
    expect(Object.keys(traces.data[0]!).sort()).toEqual([
      "created_at",
      "duration_ms",
      "id",
      "input_json",
      "output_json",
      "step_name",
      "step_type",
    ]);
    const reasoning = (await get(`/api/v1/staff/executions/${ids.execDone}/reasoning`)).json() as {
      data: Item[];
    };
    expect(reasoning.data).toEqual(traces.data);

    const intents = (await get(`/api/v1/staff/executions/${ids.execDone}/intents`)).json() as {
      data: unknown[];
      last_intent: string | null;
    };
    expect(intents.data).toEqual([{ name: "question" }]);
    expect(intents.last_intent).toBeNull();
  });
});

describe("staff reads: buffer windows", () => {
  it("lists windows with the organization name and one status rule", async () => {
    const body = (await get("/api/v1/staff/windows?per_page=50")).json() as Page<Item>;
    expect(body.pagination.total).toBe(3);
    const byId = new Map(body.data.map((w) => [w["id"], w]));
    expect(Object.keys(body.data[0]!).sort()).toEqual([
      "channel_connection_id",
      "closed_at",
      "conversation_id",
      "conversation_key",
      "cutoff_at",
      "id",
      "latest_execution_id",
      "latest_execution_status",
      "message_count",
      "opened_at",
      "organization_id",
      "organization_name",
      "state",
      "window_sequence",
    ]);
    // With a linked execution: the live status of that execution.
    expect(byId.get(ids.windowDone)!["latest_execution_status"]).toBe("done");
    // Without one: the outcome stored on the window.
    expect(byId.get(ids.windowSkipped)!["latest_execution_status"]).toBe("skipped_owner");
    expect(byId.get(ids.windowOpen)!["latest_execution_status"]).toBeNull();
    expect(byId.get(ids.windowOpen)!["organization_name"]).toBe("Org Alpha");
  });

  it("returns the window detail with its messages, oldest first", async () => {
    const res = await get(`/api/v1/staff/windows/${ids.windowDone}`);
    expect(res.statusCode, res.body).toBe(200);
    const { window } = res.json() as { window: Item & { messages: Item[] } };
    expect(window["latest_execution_status"]).toBe("done");
    expect(window.messages.map((m) => m["external_message_id"])).toEqual([
      "wamid.one",
      "wamid.two",
    ]);
    expect(window.messages.map((m) => m["has_media"])).toEqual([false, true]);
    expect(res.body).not.toContain("must-not-leave");
    expect((await get(`/api/v1/staff/windows/${newId()}`)).statusCode).toBe(404);
  });
});

describe("staff reads: audit events", () => {
  it("lists audit events with the organization name and validated filters", async () => {
    const all = (await get("/api/v1/staff/audit-events")).json() as Page<Item>;
    expect(all.pagination.total).toBe(3);
    expect(Object.keys(all.data[0]!).sort()).toEqual([
      "action",
      "actor_id",
      "actor_type",
      "after_json",
      "before_json",
      "created_at",
      "entity_id",
      "entity_type",
      "execution_id",
      "id",
      "organization_id",
      "organization_name",
      "reason_text",
    ]);
    const ofA = (
      await get(`/api/v1/staff/audit-events?organization_id=${ids.orgA}`)
    ).json() as Page<Item>;
    expect(ofA.pagination.total).toBe(2);
    expect(ofA.data.every((a) => a["organization_name"] === "Org Alpha")).toBe(true);

    const bySystem = (
      await get("/api/v1/staff/audit-events?actor_type=system")
    ).json() as Page<Item>;
    expect(bySystem.pagination.total).toBe(1);
    expect((await get("/api/v1/staff/audit-events?actor_type=robot")).statusCode).toBe(400);
  });
});

describe("staff reads: dashboard and organization health", () => {
  interface Overview {
    window: string;
    from: string;
    to: string;
    windows: Record<string, number>;
    open_windows: number;
    executions: Record<string, number>;
    total_executions: number;
    error_rate: number;
    dead_letters: number;
    series: Array<{ bucket_start: string; total: number; errors: number }>;
  }

  it("counts the last 24 hours by default and returns one point per hour", async () => {
    const res = await get("/api/v1/staff/dashboard/overview");
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json() as Overview;
    expect(o.window).toBe("24h");
    // The execution of 10 days ago is outside the window.
    expect(o.total_executions).toBe(5);
    expect(o.executions).toEqual({ done: 2, error: 1, dead_letter: 1, processing: 1 });
    expect(o.error_rate).toBeCloseTo(0.4, 5);
    expect(o.dead_letters).toBe(1);
    expect(o.windows).toEqual({ closed: 2, open: 1 });
    expect(o.open_windows).toBe(1);
    expect(o.series).toHaveLength(24);
    expect(o.series.reduce((sum, p) => sum + p.total, 0)).toBe(5);
    expect(o.series.reduce((sum, p) => sum + p.errors, 0)).toBe(2);
    expect(o.series[0]!.bucket_start).toBe(o.from);
  });

  it("accepts 7 days, one organization, and rejects another window", async () => {
    const week = (await get("/api/v1/staff/dashboard/overview?window=7d")).json() as Overview;
    expect(week.series).toHaveLength(7);
    expect(week.total_executions).toBe(5);

    const onlyB = (
      await get(`/api/v1/staff/dashboard/overview?organization_id=${ids.orgB}`)
    ).json() as Overview;
    expect(onlyB.total_executions).toBe(1);
    expect(onlyB.error_rate).toBe(0);
    expect(onlyB.open_windows).toBe(0);

    expect((await get("/api/v1/staff/dashboard/overview?window=1y")).statusCode).toBe(400);
  });

  it("reports the health of every organization, with its name", async () => {
    const res = await get("/api/v1/staff/organization-health");
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { window: string; data: Array<Record<string, unknown>> };
    expect(body.window).toBe("24h");
    expect(body.data.map((h) => h["organization_name"])).toEqual(["Org Alpha", "Org Beta"]);
    const alpha = body.data[0]!;
    expect(alpha["total_count"]).toBe(4);
    expect(alpha["error_count"]).toBe(1);
    expect(alpha["dead_letter_count"]).toBe(1);
    expect(alpha["in_flight_count"]).toBe(1);
    expect(alpha["open_windows"]).toBe(1);
    expect(typeof alpha["last_completed_at"]).toBe("string");
    const beta = body.data[1]!;
    expect(beta["total_count"]).toBe(1);
    expect(beta["error_count"]).toBe(0);

    const onlyB = (
      await get(`/api/v1/staff/organization-health?organization_id=${ids.orgB}`)
    ).json() as { data: unknown[] };
    expect(onlyB.data).toHaveLength(1);
  });
});

describe("staff reads: audit export", () => {
  const exportUrl = (query: string) => `/api/v1/staff/audit-events/export?${query}`;

  it("exports the audit of one organization as csv, for an admin", async () => {
    const res = await get(exportUrl(`organization_id=${ids.orgA}`));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toMatch(
      new RegExp(`^attachment; filename="audit-events-${ids.orgA}-\\d{4}-\\d{2}-\\d{2}\\.csv"$`),
    );
    const lines = res.body.split("\r\n");
    expect(lines[0]).toBe(
      "created_at,organization_id,organization_name,entity_type,entity_id,action,actor_type,actor_id,reason_text,execution_id,before_json,after_json",
    );
    expect(lines).toHaveLength(4); // header, two events, the empty tail
    expect(res.body).toContain(`"'=SUM(1)"`);
    expect(res.body).not.toContain("Org Beta");
  });

  it("records each export in the audit trail of that organization", async () => {
    const before = await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'audit.exported'`,
    );
    const res = await get(exportUrl(`organization_id=${ids.orgB}&format=json`));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    const body = res.json() as { count: number; data: Array<Record<string, unknown>> };
    expect(body.count).toBe(1);
    expect(body.data[0]!["action"]).toBe("cancel");

    const after = await pool.query(
      `SELECT organization_id, actor_type, after_json FROM audit_events
        WHERE action = 'audit.exported' ORDER BY created_at DESC LIMIT 1`,
    );
    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'audit.exported'`,
    );
    expect(total.rows[0].n).toBe(before.rows[0].n + 1);
    expect(after.rows[0].organization_id).toBe(ids.orgB);
    expect(after.rows[0].after_json).toMatchObject({ format: "json", row_count: 1 });
  });

  it("is refused to support and observer, and needs the organization", async () => {
    const query = `organization_id=${ids.orgA}`;
    expect((await get(exportUrl(query), "support")).statusCode).toBe(403);
    expect((await get(exportUrl(query), "observer")).statusCode).toBe(403);
    expect((await get(exportUrl("format=csv"))).statusCode).toBe(400);
    expect((await get(exportUrl(`${query}&format=xml`))).statusCode).toBe(400);
  });

  it("asks for narrower filters above the row limit", async () => {
    await pool.query(
      `INSERT INTO audit_events (id, organization_id, entity_type, action, actor_type)
       SELECT uuid_generate_v7(), $1, 'bulk', 'bulk.test', 'system'
         FROM generate_series(1, 10001)`,
      [ids.orgB],
    );
    try {
      const tooMany = await get(exportUrl(`organization_id=${ids.orgB}`));
      expect(tooMany.statusCode).toBe(400);
      const error = (tooMany.json() as { error: { code: string; details?: { max_rows?: number } } })
        .error;
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.details?.max_rows).toBe(10000);

      const narrowed = await get(exportUrl(`organization_id=${ids.orgB}&action=cancel`));
      expect(narrowed.statusCode).toBe(200);
    } finally {
      await pool.query(`DELETE FROM audit_events WHERE action = 'bulk.test'`);
    }
  });
});
