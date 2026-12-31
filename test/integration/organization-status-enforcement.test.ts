/**
 * Integration test — the status of an organization decides what runs.
 *
 *   suspended: the AI goes quiet (no dispatch, no AI reply sent, its
 *              conversations go to the human queue); people, the routes and
 *              embedded access keep working; staff actions that make the AI
 *              run are refused with 409 ORGANIZATION_NOT_ACTIVE.
 *   disabled:  nothing comes in or goes out; the organization's routes answer
 *              403 ORGANIZATION_DISABLED; embedded access is refused as for an
 *              organization that is not open; a staff impersonation cannot
 *              start.
 *   active:    exactly as before (one positive control per block).
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. The
 * ingestion and cutoff handlers are called directly with the job data the
 * route queued (no worker runs). The gateway's send is mocked
 * (`sendMessage`): nothing leaves the test. Each case seeds its own
 * organization and sets its status in the database. Every secret is an
 * obviously fake value; partner keys and grant codes are made at run time.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/organization-status-enforcement.test.ts
 */

import { createHash, createHmac, randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as MetaApiRepository from "@/modules/channels/metaapi/repository.js";
import type * as Seams from "@/modules/executions/seams.js";

import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const SUB_SECRET = "integration-test-signing-secret-000";
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";
const ORIGIN = "https://app.example.com";

const URL_WEBHOOK = "/api/v1/webhooks/metaapi/events";
const URL_GRANTS = "/api/v1/partner/embed-grants";
const URL_REDEEM = "/api/v1/embed/grants/redeem";
const URL_REALTIME = "/api/v1/realtime";

// The gateway send is mocked; everything else of the client is the real one.
const mockSendMessage = vi.hoisted(() => vi.fn());
vi.mock("@/modules/channels/metaapi/client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendMessage: mockSendMessage,
}));

// Runs once deliverToChannel has read the status and what it needs to send,
// just before its first attempt: the last point where a test can commit a
// change that the send has not seen. The lookup itself is the real one.
const beforeFirstAttempt = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));
vi.mock("@/modules/channels/metaapi/repository.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MetaApiRepository>();
  return {
    ...actual,
    findMetaApiTenant: async (organizationId: string) => {
      const tenantId = await actual.findMetaApiTenant(organizationId);
      await beforeFirstAttempt.run?.();
      return tenantId;
    },
  };
});

type Status = "active" | "suspended" | "disabled";

interface Org {
  id: string;
  tenantId: string;
  account: string;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let uuidv7: () => string;
let deliverToChannel: typeof Seams.deliverToChannel;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Stripe-style signature of the gateway (t=<unix>,v1=<hex>). */
function sign(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SUB_SECRET).update(`${t}.${rawBody}`).digest("hex");
  return `t=${t},v1=${v1}`;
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
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  ({ uuidv7 } = await import("@/shared/uuid.js"));
  ({ deliverToChannel } = await import("@/modules/executions/seams.js"));

  const { insertSubscription } = await import("@/modules/channels/metaapi/repository.js");
  await insertSubscription({
    appId: "test-app-id",
    subscriptionId: uuidv7(),
    url: "http://test.invalid/api/v1/webhooks/metaapi/events",
    signingSecretPlaintext: SUB_SECRET,
  });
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
  beforeFirstAttempt.run = null;
  mockSendMessage.mockReset();
  mockSendMessage.mockImplementation(async () => ({
    status: "sent",
    channel: "whatsapp",
    message_id: `msg-${uuidv7()}`,
    provider_message_id: `wamid.out.${uuidv7()}`,
  }));
});

// ----- Seeding -----

/** An organization with its settings row and its gateway tenant mapping. */
async function seedOrganization(status: Status = "active"): Promise<Org> {
  const id = uuidv7();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Status Org','Status Org LTDA','clinic','America/Sao_Paulo','BRL','pt-BR',$2)`,
    [id, status],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  const tenantId = uuidv7();
  const { insertTenantMapping } = await import("@/modules/channels/metaapi/repository.js");
  await insertTenantMapping({ organizationId: id, metaApiTenantId: tenantId });
  return { id, tenantId, account: `wa_acc_${id.slice(-12)}` };
}

async function setStatus(organizationId: string, status: Status): Promise<void> {
  await pool.query(`UPDATE organizations SET status = $2 WHERE id = $1`, [organizationId, status]);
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

// ----- Reads -----

async function count(sqlText: string, params: unknown[]): Promise<number> {
  const r = await pool.query<{ n: number }>(sqlText, params);
  return r.rows[0]!.n;
}

async function ownerOf(conversationId: string): Promise<{ status: string; owner: string }> {
  const r = await pool.query<{ status: string; owner: string }>(
    `SELECT status, current_owner_type AS owner FROM conversations WHERE id = $1`,
    [conversationId],
  );
  return r.rows[0]!;
}

async function handoffActions(
  conversationId: string,
): Promise<Array<{ action: string; reason: string | null }>> {
  const r = await pool.query<{ action: string; reason: string | null }>(
    `SELECT action, after_json->>'reason' AS reason FROM audit_events
      WHERE entity_type = 'conversation' AND entity_id = $1
      ORDER BY created_at`,
    [conversationId],
  );
  return r.rows;
}

function errorCode(res: LightMyRequestResponse): string {
  return (res.json() as { error: { code: string } }).error.code;
}

// ----- Arrival, ingestion and cutoff -----

async function arrive(
  org: Org,
  from: string,
): Promise<{ res: LightMyRequestResponse; eventId: string; conversationKey: string }> {
  const eventId = uuidv7();
  const raw = JSON.stringify({
    event_id: eventId,
    event_type: "message.received",
    tenant_id: org.tenantId,
    occurred_at: new Date().toISOString(),
    data: {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: org.account },
      messages: [
        {
          id: `wamid.${uuidv7()}`,
          from,
          timestamp: String(Math.floor(Date.now() / 1000)),
          type: "text",
          text: { body: "hello there" },
        },
      ],
      contacts: [{ wa_id: from, profile: { name: "Test Customer" } }],
    },
  });
  const res = await app.inject({
    method: "POST",
    url: URL_WEBHOOK,
    payload: raw,
    headers: { "content-type": "application/json", "x-bevox-signature": sign(raw) },
  });
  return { res, eventId, conversationKey: `channel:wa:${org.account}:${from}` };
}

async function queuedJobsOf(organizationId: string): Promise<Array<Record<string, unknown>>> {
  const { getIngestionEventQueue } = await import("@/lib/queues.js");
  const jobs = await getIngestionEventQueue().getJobs(["waiting", "delayed", "active"], 0, 1000);
  return jobs
    .map((j) => j.data as Record<string, unknown>)
    .filter((d) => d["organization_id"] === organizationId);
}

/** Runs the queued ingestion of the event, then the cutoff of its window. */
async function ingestAndCutoff(
  org: Org,
  eventId: string,
  conversationKey: string,
): Promise<{ windowId: string; conversationId: string }> {
  const rcvd = await pool.query<{ id: string }>(
    `SELECT id FROM received_events WHERE source = 'metaapi' AND source_event_key = $1`,
    [eventId],
  );
  const receivedEventId = rcvd.rows[0]!.id;
  const job = (await queuedJobsOf(org.id)).find((d) => d["received_event_id"] === receivedEventId);
  expect(job, "ingestion job").toBeDefined();

  const { handleIngestionEvent } = await import("@/modules/orchestration/intake.js");
  await handleIngestionEvent({ data: job } as never);

  const w = await pool.query<{ id: string; conversation_id: string }>(
    `SELECT id, conversation_id FROM buffer_windows
      WHERE organization_id = $1 AND conversation_key = $2 AND state = 'open'`,
    [org.id, conversationKey],
  );
  expect(w.rows, "open window").toHaveLength(1);
  const { id: windowId, conversation_id: conversationId } = w.rows[0]!;

  const { handleCutoff } = await import("@/modules/orchestration/cutoff.js");
  await handleCutoff({
    data: { buffer_window_id: windowId, conversation_id: conversationId },
  } as never);
  return { windowId, conversationId };
}

async function windowOf(windowId: string): Promise<{ state: string; outcome: string | null }> {
  const r = await pool.query<{ state: string; outcome: string | null }>(
    `SELECT state, latest_execution_status AS outcome FROM buffer_windows WHERE id = $1`,
    [windowId],
  );
  return r.rows[0]!;
}

async function executionsOf(conversationId: string): Promise<number> {
  return count(`SELECT count(*)::int AS n FROM executions WHERE conversation_id = $1`, [
    conversationId,
  ]);
}

describe("a message arrives — suspended: stored, the cutoff hands the conversation to the queue", () => {
  it("stores the message, dispatches nothing and closes the window as skipped_organization", async () => {
    const org = await seedOrganization("suspended");
    const { res, eventId, conversationKey } = await arrive(org, "5511000000010");

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "accepted", event_id: eventId });
    expect(
      await count(`SELECT count(*)::int AS n FROM message_records WHERE conversation_key = $1`, [
        conversationKey,
      ]),
    ).toBe(1);

    const { windowId, conversationId } = await ingestAndCutoff(org, eventId, conversationKey);

    expect(await executionsOf(conversationId)).toBe(0);
    expect(await ownerOf(conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
    expect(await handoffActions(conversationId)).toEqual([
      { action: "conversation.handoff_organization_suspended", reason: "organization_suspended" },
    ]);
    expect(await windowOf(windowId)).toEqual({ state: "closed", outcome: "skipped_organization" });
  });

  it("active (control): the message is dispatched to the AI", async () => {
    const org = await seedOrganization("active");
    const { eventId, conversationKey } = await arrive(org, "5511000000011");

    const { windowId, conversationId } = await ingestAndCutoff(org, eventId, conversationKey);

    expect(await executionsOf(conversationId)).toBe(1);
    expect(await ownerOf(conversationId)).toEqual({ status: "open", owner: "ai" });
    expect(await windowOf(windowId)).toEqual({ state: "closed", outcome: "dispatching" });
  });
});

describe("a message arrives — disabled: answered 200 and stored nowhere", () => {
  it("leaves no received event, message, conversation, audit event or queued job", async () => {
    const org = await seedOrganization("disabled");
    const { res, eventId, conversationKey } = await arrive(org, "5511000000020");

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: "discarded", event_id: eventId });
    expect(
      await count(
        `SELECT count(*)::int AS n FROM received_events
          WHERE source = 'metaapi' AND source_event_key = $1`,
        [eventId],
      ),
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::int AS n FROM message_records WHERE conversation_key = $1`, [
        conversationKey,
      ]),
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::int AS n FROM conversations WHERE organization_id = $1`, [
        org.id,
      ]),
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::int AS n FROM channel_connections WHERE organization_id = $1`, [
        org.id,
      ]),
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1`, [
        org.id,
      ]),
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1`, [eventId]),
    ).toBe(0);
    expect(await queuedJobsOf(org.id)).toEqual([]);
  });
});

describe("back to active", () => {
  it("a new conversation is dispatched; the one that went to the queue stays there", async () => {
    const org = await seedOrganization("suspended");
    const first = await arrive(org, "5511000000030");
    const queued = await ingestAndCutoff(org, first.eventId, first.conversationKey);
    expect(await ownerOf(queued.conversationId)).toEqual({
      status: "waiting_human",
      owner: "queue",
    });

    await setStatus(org.id, "active");

    const second = await arrive(org, "5511000000031");
    expect(second.res.json()).toMatchObject({ status: "accepted" });
    const dispatched = await ingestAndCutoff(org, second.eventId, second.conversationKey);
    expect(await executionsOf(dispatched.conversationId)).toBe(1);
    expect(await windowOf(dispatched.windowId)).toEqual({
      state: "closed",
      outcome: "dispatching",
    });

    // The queued conversation's next message is not dispatched: a person
    // returns it to the AI.
    const again = await arrive(org, "5511000000030");
    const stillQueued = await ingestAndCutoff(org, again.eventId, again.conversationKey);
    expect(stillQueued.conversationId).toBe(queued.conversationId);
    expect(await executionsOf(queued.conversationId)).toBe(0);
    expect(await ownerOf(queued.conversationId)).toEqual({
      status: "waiting_human",
      owner: "queue",
    });
    expect(await windowOf(stillQueued.windowId)).toEqual({
      state: "closed",
      outcome: "skipped_owner",
    });
  });
});

// ----- The harness's answer -----

describe("a completion callback after the organization stopped being active", () => {
  function complete(executionId: string, token: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${executionId}/complete`,
      headers: { "x-execution-token": token },
      payload: {
        strategy: "react",
        response_text: "We open at 10am.",
        sentiment: "neutral",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      },
    });
  }

  async function executionRow(
    executionId: string,
  ): Promise<{ status: string; failure_reason: string | null }> {
    const r = await pool.query<{ status: string; failure_reason: string | null }>(
      `SELECT status, result_payload->>'failure_reason' AS failure_reason
         FROM executions WHERE id = $1`,
      [executionId],
    );
    return r.rows[0]!;
  }

  it.each(["suspended", "disabled"] as const)(
    "%s: the reply is not sent and the conversation goes to the queue",
    async (status) => {
      const org = await seedOrganization("active");
      const e = await seedDeliverableExecution(org, { status: "processing" });
      await setStatus(org.id, status);

      const res = await complete(e.executionId, e.token);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ ok: true, status: "error" });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(await executionRow(e.executionId)).toEqual({
        status: "error",
        failure_reason: "organization_not_active",
      });
      expect(await ownerOf(e.conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
      expect(await handoffActions(e.conversationId)).toEqual([
        { action: "conversation.handoff_organization_suspended", reason: `organization_${status}` },
      ]);
    },
  );

  it("active (control): the reply is sent and the conversation stays with the AI", async () => {
    const org = await seedOrganization("active");
    const e = await seedDeliverableExecution(org, { status: "processing" });

    const res = await complete(e.executionId, e.token);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "done" });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(await ownerOf(e.conversationId)).toEqual({ status: "open", owner: "ai" });
    expect(await handoffActions(e.conversationId)).toEqual([]);
  });
});

// ----- Suspended between the check and the send -----

describe("the organization is suspended after /complete checked its status", () => {
  const RATE_LIMITED = { status: "error", code: "RATE_LIMITED", message: "slow down" };

  /** The real suspend route: it commits, and answers, while the reply is on its way. */
  async function suspend(organizationId: string): Promise<void> {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const token = await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/organizations/${organizationId}/suspend`,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: "billing" },
    });
    expect(res.statusCode, res.body).toBe(200);
  }

  function complete(e: { executionId: string; token: string }, proposals: unknown[] = []) {
    return app.inject({
      method: "POST",
      url: `/api/v1/executions/${e.executionId}/complete`,
      headers: { "x-execution-token": e.token },
      payload: {
        strategy: "react",
        response_text: "We open at 10am.",
        sentiment: "neutral",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        proposals,
      },
    });
  }

  async function executionRow(
    executionId: string,
  ): Promise<{ status: string; payload: Record<string, unknown> }> {
    const r = await pool.query<{ status: string; payload: Record<string, unknown> }>(
      `SELECT status, result_payload AS payload FROM executions WHERE id = $1`,
      [executionId],
    );
    return r.rows[0]!;
  }

  async function sendAudits(executionId: string): Promise<unknown[]> {
    const r = await pool.query(
      `SELECT action, after_json->>'reason' AS reason,
              (after_json->>'attempt_count')::int AS attempts
         FROM audit_events WHERE entity_type = 'metaapi_send' AND entity_id = $1`,
      [executionId],
    );
    return r.rows;
  }

  it("before the first attempt: nothing is sent and the conversation goes to the queue", async () => {
    const org = await seedOrganization("active");
    const e = await seedDeliverableExecution(org, { status: "processing" });
    beforeFirstAttempt.run = () => suspend(org.id);

    const res = await complete(e);

    expect(res.statusCode, res.body).toBe(200);
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(res.json()).toEqual({ ok: true, status: "error" });
    expect(await executionRow(e.executionId)).toMatchObject({
      status: "error",
      payload: {
        failure_reason: "organization_not_active",
        escalated: "organization_not_active",
        organization_status: "suspended",
        delivery: {
          status: "skipped_organization_suspended",
          attempt_count: 0,
          last_error_code: null,
        },
      },
    });
    expect(await ownerOf(e.conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
    expect(await handoffActions(e.conversationId)).toEqual([
      { action: "conversation.handoff_organization_suspended", reason: "organization_suspended" },
    ]);
    expect(await sendAudits(e.executionId)).toEqual([
      { action: "metaapi.send.skipped", reason: "organization_suspended", attempts: 0 },
    ]);
  });

  it("between two attempts: the reply is not tried again, and the record says one was made", async () => {
    const org = await seedOrganization("active");
    const e = await seedDeliverableExecution(org, { status: "processing" });
    mockSendMessage.mockImplementationOnce(async () => {
      await suspend(org.id);
      return RATE_LIMITED;
    });

    const res = await complete(e);

    expect(res.statusCode, res.body).toBe(200);
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(await executionRow(e.executionId)).toMatchObject({
      status: "error",
      payload: {
        failure_reason: "organization_not_active",
        delivery: {
          status: "skipped_organization_suspended",
          attempt_count: 1,
          last_error_code: "RATE_LIMITED",
        },
      },
    });
    expect(await ownerOf(e.conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
    expect(await sendAudits(e.executionId)).toEqual([
      { action: "metaapi.send.skipped", reason: "organization_suspended", attempts: 1 },
    ]);
  });

  it("what the proposals answered before the suspension is in the record for the person who takes over", async () => {
    const org = await seedOrganization("active");
    const e = await seedDeliverableExecution(org, { status: "processing" });
    beforeFirstAttempt.run = () => suspend(org.id);

    // Only replies run with no person; what touches the agenda or money waits.
    const res = await complete(e, [
      { action: "send-message", params: {}, idempotency_key: `p1-${e.executionId}` },
    ]);

    expect(res.statusCode, res.body).toBe(200);
    expect(mockSendMessage).not.toHaveBeenCalled();
    const { payload } = await executionRow(e.executionId);
    expect(payload).toMatchObject({
      failure_reason: "organization_not_active",
      proposal_execution: {
        results: [{ action: "send-message", status: "deferred" }],
      },
      delivery: { status: "skipped_organization_suspended", attempt_count: 0 },
    });
    expect(await ownerOf(e.conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
  });

  it("a reply a person wrote still goes out, its retries included", async () => {
    const org = await seedOrganization("active");
    await seedMember(pool, { organizationId: org.id, role: "admin" });
    const e = await seedDeliverableExecution(org, {
      status: "waiting_approval",
      mode: "manual_assisted",
    });
    beforeFirstAttempt.run = () => suspend(org.id);
    mockSendMessage.mockResolvedValueOnce(RATE_LIMITED);

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/organizations/${org.id}/executions/${e.executionId}/edit`,
      headers: {
        "x-test-clerk-organization": org.id,
        "idempotency-key": `edit-${e.executionId}`,
      },
      payload: { response_text: "A person answers." },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "done" });
    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    expect(mockSendMessage.mock.calls[1]![0]).toMatchObject({
      body: { content: { body: "A person answers." } },
    });
    expect(
      await count(
        `SELECT count(*)::int AS n FROM organizations WHERE id = $1 AND status = 'suspended'`,
        [org.id],
      ),
    ).toBe(1);
  });
});

// ----- Sending -----

describe("deliverToChannel", () => {
  async function deliver(org: Org) {
    const e = await seedDeliverableExecution(org, { status: "done" });
    return deliverToChannel({
      organizationId: org.id,
      conversationId: e.conversationId,
      responseText: "A person answers.",
      executionId: e.executionId,
    });
  }

  it("disabled: sends nothing", async () => {
    const org = await seedOrganization("disabled");
    const result = await deliver(org);
    expect(result).toEqual({ status: "skipped_organization_disabled", organization_id: org.id });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("suspended: sends (a person may still answer)", async () => {
    const org = await seedOrganization("suspended");
    const result = await deliver(org);
    expect(result.status).toBe("sent");
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it("active (control): sends", async () => {
    const org = await seedOrganization("active");
    const result = await deliver(org);
    expect(result.status).toBe("sent");
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });
});

// ----- The organization's routes -----

describe("the organization's routes", () => {
  const login = (organizationId: string) => ({ "x-test-clerk-organization": organizationId });
  const get = (url: string, headers: Record<string, string>) =>
    app.inject({ method: "GET", url, headers });
  // The login is let in only with an active membership in the organization.
  const member = (organizationId: string) => seedMember(pool, { organizationId, role: "admin" });

  it("disabled: 403 ORGANIZATION_DISABLED on the organization, its customers and the live stream", async () => {
    const org = await seedOrganization("disabled");
    await member(org.id);
    for (const url of [
      `/api/v1/organizations/${org.id}`,
      `/api/v1/organizations/${org.id}/customers`,
      // Refused before the stream is hijacked, so an injected request ends.
      URL_REALTIME,
    ]) {
      const res = await get(url, login(org.id));
      expect(res.statusCode, `${url}: ${res.body}`).toBe(403);
      expect(errorCode(res), url).toBe("ORGANIZATION_DISABLED");
    }
  });

  it.each(["suspended", "active"] as const)(
    "%s: the organization and its customers answer 200",
    async (status) => {
      const org = await seedOrganization(status);
      await member(org.id);
      const one = await get(`/api/v1/organizations/${org.id}`, login(org.id));
      expect(one.statusCode, one.body).toBe(200);
      expect((one.json() as { id: string }).id).toBe(org.id);
      const customers = await get(`/api/v1/organizations/${org.id}/customers`, login(org.id));
      expect(customers.statusCode, customers.body).toBe(200);
    },
  );

  it("another organization's caller still gets 403 FORBIDDEN, not the status", async () => {
    const disabled = await seedOrganization("disabled");
    const other = await seedOrganization("active");
    // A member of the other organization only: the path's organization decides.
    await member(other.id);
    const res = await get(`/api/v1/organizations/${disabled.id}`, login(other.id));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("FORBIDDEN");
  });
});

// ----- Embedded access -----

describe("embedded access", () => {
  async function partnerOf(organizationId: string): Promise<{ id: string; key: string }> {
    const svc = await import("@/modules/partners/service.js");
    const partner = await svc.createPartner("Example Partner", CLI);
    const issued = await svc.issueCredential(partner.id, "test key", CLI);
    await svc.addOrigin(partner.id, ORIGIN, CLI);
    await svc.linkOrganization(partner.id, organizationId, CLI);
    return { id: partner.id, key: issued.key };
  }

  function askGrant(key: string, organizationId: string) {
    return app.inject({
      method: "POST",
      url: URL_GRANTS,
      headers: { authorization: `Bearer ${key}` },
      payload: {
        organization_id: organizationId,
        person: { external_id: `u_${uuidv7()}`, name: "Test Person", role: "operator" },
        modules: ["diagnostic", "agenda"],
      },
    });
  }

  function redeem(code: string) {
    return app.inject({
      method: "POST",
      url: URL_REDEEM,
      headers: { authorization: `Bearer ${EMBED_SERVICE_SECRET}` },
      payload: { code, origin: ORIGIN },
    });
  }

  it.each(["suspended", "active"] as const)(
    "%s: a grant is given and redeemed, and the token opens the organization",
    async (status) => {
      const org = await seedOrganization(status);
      const p = await partnerOf(org.id);

      const asked = await askGrant(p.key, org.id);
      expect(asked.statusCode, asked.body).toBe(201);
      const redeemed = await redeem((asked.json() as { code: string }).code);
      expect(redeemed.statusCode, redeemed.body).toBe(200);
      const token = (redeemed.json() as { access_token: string }).access_token;

      const read = await app.inject({
        method: "GET",
        url: `/api/v1/organizations/${org.id}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(read.statusCode, read.body).toBe(200);
    },
  );

  it("disabled: the ask is the same 404 as today and the redeem the same EMBED_GRANT_INVALID", async () => {
    const org = await seedOrganization("active");
    const p = await partnerOf(org.id);
    // A code asked for while active, redeemed after the organization was disabled.
    const asked = await askGrant(p.key, org.id);
    expect(asked.statusCode, asked.body).toBe(201);
    await setStatus(org.id, "disabled");

    const refusedAsk = await askGrant(p.key, org.id);
    expect(refusedAsk.statusCode, refusedAsk.body).toBe(404);
    const { request_id: _a, ...askError } = (
      refusedAsk.json() as { error: Record<string, unknown> }
    ).error;
    expect(askError).toEqual({
      code: "NOT_FOUND",
      message: `Organization "${org.id}" not found`,
      details: { resource: "Organization", id: org.id },
    });

    const refusedRedeem = await redeem((asked.json() as { code: string }).code);
    expect(refusedRedeem.statusCode, refusedRedeem.body).toBe(400);
    const { EMBED_GRANT_INVALID_MESSAGE } = await import("@/shared/errors.js");
    const { request_id: _r, ...redeemError } = (
      refusedRedeem.json() as { error: Record<string, unknown> }
    ).error;
    expect(redeemError).toEqual({
      code: "EMBED_GRANT_INVALID",
      message: EMBED_GRANT_INVALID_MESSAGE,
    });
  });

  it("disabled: a token given before is refused on the organization's routes", async () => {
    const org = await seedOrganization("active");
    const p = await partnerOf(org.id);
    const asked = await askGrant(p.key, org.id);
    const redeemed = await redeem((asked.json() as { code: string }).code);
    const token = (redeemed.json() as { access_token: string }).access_token;
    await setStatus(org.id, "disabled");

    const read = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${org.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(read.statusCode, read.body).toBe(403);
    expect(errorCode(read)).toBe("ORGANIZATION_DISABLED");
  });
});

// ----- Staff -----

describe("staff actions that make the AI run", () => {
  async function staffToken(): Promise<string> {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    return signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" });
  }

  function staffPost(url: string, token: string) {
    return app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: "try again" },
    });
  }

  async function manualActionsOf(organizationId: string): Promise<number> {
    return count(`SELECT count(*)::int AS n FROM staff_manual_actions WHERE organization_id = $1`, [
      organizationId,
    ]);
  }

  it.each(["suspended", "disabled"] as const)(
    "%s: replay and return to the AI answer 409 ORGANIZATION_NOT_ACTIVE and record nothing",
    async (status) => {
      const org = await seedOrganization("active");
      const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });
      await setStatus(org.id, status);
      const token = await staffToken();

      const replay = await staffPost(`/api/v1/staff/executions/${e.executionId}/replay`, token);
      expect(replay.statusCode, replay.body).toBe(409);
      expect(errorCode(replay)).toBe("ORGANIZATION_NOT_ACTIVE");

      const back = await staffPost(
        `/api/v1/staff/conversations/${e.conversationId}/return-to-ai`,
        token,
      );
      expect(back.statusCode, back.body).toBe(409);
      expect(errorCode(back)).toBe("ORGANIZATION_NOT_ACTIVE");

      expect(await executionsOf(e.conversationId)).toBe(1);
      expect(await manualActionsOf(org.id)).toBe(0);
      expect(await ownerOf(e.conversationId)).toEqual({ status: "waiting_human", owner: "queue" });
      expect(
        (await handoffActions(e.conversationId)).filter(
          (a) => a.action === "conversation.returned_to_ai",
        ),
      ).toEqual([]);
    },
  );

  it("active (control): the replay dispatches a new execution and is recorded", async () => {
    const org = await seedOrganization("active");
    const e = await seedDeliverableExecution(org, { owner: "queue", status: "error" });

    const replay = await staffPost(
      `/api/v1/staff/executions/${e.executionId}/replay`,
      await staffToken(),
    );

    expect(replay.statusCode, replay.body).toBe(200);
    expect(await executionsOf(e.conversationId)).toBe(2);
    expect(await manualActionsOf(org.id)).toBe(1);
  });
});

describe("starting a staff impersonation", () => {
  let staffId = "";

  beforeAll(async () => {
    // The token is signed directly: the password is never used.
    staffId = uuidv7();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,'status-test@example.com','Status Test Staff','not-a-real-hash',
               'bevox_support','',true)`,
      [staffId],
    );
  });

  async function start(organizationId: string) {
    const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
    const token = await signStaffAccessToken({ staff_id: staffId, role: "bevox_support" });
    return app.inject({
      method: "POST",
      url: `/api/v1/staff/impersonation/${organizationId}/start`,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: "support ticket", category: "support" },
    });
  }

  async function impersonationsOf(organizationId: string): Promise<number> {
    return count(`SELECT count(*)::int AS n FROM staff_impersonations WHERE organization_id = $1`, [
      organizationId,
    ]);
  }

  it("disabled: 403 ORGANIZATION_DISABLED and nothing recorded", async () => {
    const org = await seedOrganization("disabled");
    const res = await start(org.id);
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("ORGANIZATION_DISABLED");
    expect(await impersonationsOf(org.id)).toBe(0);
  });

  it.each(["suspended", "active"] as const)("%s: the impersonation starts", async (status) => {
    const org = await seedOrganization(status);
    const res = await start(org.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(await impersonationsOf(org.id)).toBe(1);
  });
});
