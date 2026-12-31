/**
 * Integration test — the alert evaluation (runAlertEvaluation).
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and applies the migrations. Two organizations, each with a
 * conversation, are seeded once; every case plants the executions and the
 * open windows it needs, with timestamps computed from an injected clock, and
 * removes them afterwards, along with every alert table (the rules are
 * created again by the next evaluation).
 *
 * The senders are test objects that record each notice and can be set to
 * fail; the harness health is injected (`ok` unless the case is about it);
 * the realtime publisher is a recorder, except in the realtime case, which
 * uses the real one and listens on Redis.
 *
 * The injected clock starts at the real time of each case and only moves
 * forward: the readings count rows from the window start on, with no upper
 * bound.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/alerts-evaluation.test.ts
 */
import { randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type {
  AlertEvaluationDeps,
  AlertEvaluationResult,
  runAlertEvaluation as RunAlertEvaluation,
} from "@/modules/alerts/evaluator.js";
import {
  type AlertNotice,
  type AlertNotifier,
  AlertSendError,
  type AlertSendOptions,
} from "@/modules/alerts/notifiers/types.js";
import type { AlertChannel } from "@/modules/alerts/rules.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const MINUTE = 60_000;

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let redisUrl = "";
let newId: () => string;
let runAlertEvaluation: typeof RunAlertEvaluation;
let harnessHealthUnavailable: () => Error;

interface SeededOrg {
  id: string;
  conversationId: string;
}
let orgA: SeededOrg;
let orgB: SeededOrg;

/** A sender that records every notice and fails on demand. */
class RecordingNotifier implements AlertNotifier {
  readonly calls: Array<{ notice: AlertNotice; deliveryId: string | undefined }> = [];
  /** When set, `send` rejects with an AlertSendError of this summary. */
  failWith: string | null = null;

  constructor(
    readonly channel: AlertChannel,
    readonly configured: boolean = true,
  ) {}

  async send(notice: AlertNotice, options?: AlertSendOptions): Promise<void> {
    this.calls.push({ notice, deliveryId: options?.deliveryId });
    if (this.failWith !== null) throw new AlertSendError(this.failWith);
  }

  kinds(): string[] {
    return this.calls.map((c) => c.notice.kind);
  }
}

let telegram: RecordingNotifier;
let webhook: RecordingNotifier;
let health: "ok" | "degraded" | "down";
let published: Array<{ type: string; data: Record<string, unknown> }>;
let clockMs = 0;

const now = (): Date => new Date(clockMs);
const minutesAgo = (minutes: number): Date => new Date(clockMs - minutes * MINUTE);
const advance = (minutes: number): void => {
  clockMs += minutes * MINUTE;
};

interface AlertRow {
  id: string;
  rule_id: string;
  scope_key: string;
  organization_id: string | null;
  status: string;
  breach_count: number;
  value: number;
  threshold: number;
  window_minutes: number | null;
  total_executions: number | null;
  error_executions: number | null;
  stuck_windows: number | null;
  resolved_value: number | null;
  resolution: string | null;
  opened_at: Date | null;
  resolved_at: Date | null;
}

interface DeliveryRow {
  id: string;
  kind: string;
  channel: string;
  attempt: number;
  status: string;
  error: string | null;
  created_at: Date;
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
  redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { initDb } = await import("@/db/client.js");
  await initDb();
  ({ runAlertEvaluation } = await import("@/modules/alerts/evaluator.js"));
  const { errors } = await import("@/shared/errors.js");
  harnessHealthUnavailable = () => errors.harnessHealthUnavailable();
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;

  orgA = await seedOrganization("Org Alpha");
  orgB = await seedOrganization("Org Beta");
}, 180_000);

beforeEach(() => {
  clockMs = Date.now();
  telegram = new RecordingNotifier("telegram");
  webhook = new RecordingNotifier("webhook");
  health = "ok";
  published = [];
});

afterEach(async () => {
  await pool.query(`DELETE FROM alert_deliveries`);
  await pool.query(`DELETE FROM alert_rule_changes`);
  await pool.query(`DELETE FROM alert_events`);
  await pool.query(`DELETE FROM alert_rules`);
  await pool.query(`DELETE FROM executions`);
  await pool.query(`DELETE FROM buffer_windows`);
  await pool.query(`DELETE FROM message_records`);
  await pool.query(`DELETE FROM conversation_pipeline_state`);
  await pool.query(`DELETE FROM conversations WHERE id NOT IN ($1::uuid, $2::uuid)`, [
    orgA.conversationId,
    orgB.conversationId,
  ]);
  await pool.query(`UPDATE organizations SET status = 'active'`);
});

afterAll(async () => {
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

async function seedOrganization(name: string): Promise<SeededOrg> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [id, name],
  );
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
    [customerId, id],
  );
  const conversationId = newId();
  await pool.query(
    `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
     VALUES ($1,$2,$3,'open','ai')`,
    [conversationId, id, customerId],
  );
  return { id, conversationId };
}

/** One evaluation with the test senders, the test health and the recording publisher. */
async function evaluate(
  overrides: Partial<AlertEvaluationDeps> = {},
): Promise<AlertEvaluationResult> {
  return runAlertEvaluation({
    now,
    notifiers: [telegram, webhook],
    readHarnessHealth: async () => ({ status: health }),
    publish: async (type, data) => {
      published.push({ type, data });
    },
    ...overrides,
  });
}

/** Inserts `count` executions of the organization, all with the same status and time. */
async function insertExecutions(
  org: SeededOrg,
  status: string,
  at: Date,
  count = 1,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = newId();
    ids.push(id);
    await pool.query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status, execution_token_hash,
          processing_endpoint_url, processing_timeout_ms, dispatched_at, created_at, updated_at)
       VALUES ($1,$2,$3,'autonomous_supervised',$4,$5,'http://h.local',120000,$6,$6,$6)`,
      [id, org.id, org.conversationId, status, randomBytes(32).toString("hex"), at.toISOString()],
    );
  }
  return ids;
}

/** Inserts an open window of organization A, opened at `openedAt`. */
async function insertOpenWindow(openedAt: Date): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO buffer_windows
       (id, organization_id, conversation_id, conversation_key, window_sequence, state,
        created_at, message_count)
     VALUES ($1,$2,$3,$4,1,'open',$5,1)`,
    [id, orgA.id, orgA.conversationId, `test-key-${id}`, openedAt.toISOString()],
  );
  return id;
}

async function closeWindow(id: string): Promise<void> {
  await pool.query(`UPDATE buffer_windows SET state = 'closed', closed_at = $2 WHERE id = $1`, [
    id,
    now().toISOString(),
  ]);
}

/** A conversation with the given owner and its messages, each with its own time. */
async function insertConversation(
  org: SeededOrg,
  owner: "ai" | "queue" | "user",
  messages: Array<{ direction: "incoming" | "outgoing"; at: Date }>,
  status = owner === "ai" ? "open" : "waiting_human",
): Promise<{ id: string; key: string }> {
  const id = newId();
  const key = `test-key-${id}`;
  await pool.query(
    `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
     SELECT $1, organization_id, customer_id, $3, $4 FROM conversations WHERE id = $2`,
    [id, org.conversationId, status, owner],
  );
  await pool.query(
    `INSERT INTO conversation_pipeline_state (id, organization_id, conversation_id, conversation_key)
     VALUES ($1,$2,$3,$4)`,
    [newId(), org.id, id, key],
  );
  for (const m of messages) await insertMessage(key, m.direction, m.at);
  return { id, key };
}

async function insertMessage(
  conversationKey: string,
  direction: "incoming" | "outgoing",
  at: Date,
): Promise<void> {
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at)
     VALUES ($1,$2,$3,$4,'test message',$5)`,
    [newId(), conversationKey, `test-msg-${newId()}`, direction, at.toISOString()],
  );
}

async function alertsOf(kind: string): Promise<AlertRow[]> {
  const res = await pool.query<AlertRow>(
    `SELECT e.id, e.rule_id, e.scope_key, e.organization_id, e.status, e.breach_count, e.value,
            e.threshold, e.window_minutes, e.total_executions, e.error_executions,
            e.stuck_windows, e.resolved_value, e.resolution, e.opened_at, e.resolved_at
       FROM alert_events e
       JOIN alert_rules r ON r.id = e.rule_id
      WHERE r.kind = $1
      ORDER BY e.created_at, e.id`,
    [kind],
  );
  return res.rows;
}

async function deliveriesOf(alertId: string): Promise<DeliveryRow[]> {
  const res = await pool.query<DeliveryRow>(
    `SELECT id, kind, channel, attempt, status, error, created_at
       FROM alert_deliveries
      WHERE alert_event_id = $1
      ORDER BY created_at, channel, attempt`,
    [alertId],
  );
  return res.rows;
}

async function countRows(table: "alert_events" | "alert_deliveries"): Promise<number> {
  const res = await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`);
  return Number(res.rows[0]?.n ?? 0);
}

async function ruleIdOf(kind: string): Promise<string> {
  const res = await pool.query<{ id: string }>(`SELECT id FROM alert_rules WHERE kind = $1`, [
    kind,
  ]);
  return res.rows[0]!.id;
}

/** Waits until `check` holds, up to `timeoutMs`. */
async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("alert evaluation", () => {
  it("creates the five rules on the first evaluation and does not duplicate them", async () => {
    await evaluate();
    const first = await pool.query<{ id: string; kind: string }>(
      `SELECT id, kind FROM alert_rules ORDER BY kind`,
    );
    expect(first.rows.map((r) => r.kind)).toEqual([
      "dead_letter_spike",
      "error_rate",
      "harness_down",
      "human_queue_age",
      "stuck_window",
    ]);

    advance(1);
    await evaluate();
    const second = await pool.query<{ id: string; kind: string }>(
      `SELECT id, kind FROM alert_rules ORDER BY kind`,
    );
    expect(second.rows).toEqual(first.rows);
  });

  it("opens a dead-letter spike above the threshold in the window, and resolves it once the window is empty", async () => {
    // Older than the 10-minute window: never counted.
    await insertExecutions(orgA, "dead_letter", minutesAgo(11));
    await insertExecutions(orgA, "dead_letter", minutesAgo(1), 5);

    const atFive = await evaluate();
    expect(atFive.opened).toEqual([]);
    expect(await alertsOf("dead_letter_spike")).toEqual([]);

    await insertExecutions(orgA, "dead_letter", minutesAgo(1));
    const atSix = await evaluate();
    expect(atSix.opened).toHaveLength(1);
    const [alert] = await alertsOf("dead_letter_spike");
    expect(alert).toMatchObject({
      id: atSix.opened[0],
      scope_key: "platform",
      organization_id: null,
      status: "open",
      value: 6,
      threshold: 5,
      window_minutes: 10,
    });
    expect(telegram.kinds()).toEqual(["fired"]);
    expect(webhook.kinds()).toEqual(["fired"]);

    advance(11);
    const cleared = await evaluate();
    expect(cleared.resolved).toEqual([alert!.id]);
    const [resolved] = await alertsOf("dead_letter_spike");
    expect(resolved).toMatchObject({
      status: "resolved",
      resolution: "condition_cleared",
      resolved_value: 0,
    });
    expect(resolved!.resolved_at?.getTime()).toBe(clockMs);
  });

  it("opens an error-rate alert per organization with the minimum sample, and resolves it below the minimum", async () => {
    await insertExecutions(orgA, "done", minutesAgo(5), 8);
    const aErrors = await insertExecutions(orgA, "error", minutesAgo(5), 2);
    // Organization B: every execution failed, but below the minimum sample.
    await insertExecutions(orgB, "error", minutesAgo(5), 9);

    const result = await evaluate();
    expect(result.opened).toHaveLength(1);
    const alerts = await alertsOf("error_rate");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      scope_key: `org:${orgA.id}`,
      organization_id: orgA.id,
      status: "open",
      value: 20,
      threshold: 8,
      window_minutes: 60,
      total_executions: 10,
      error_executions: 2,
    });
    expect(telegram.calls[0]?.notice.organization).toEqual({ id: orgA.id, name: "Org Alpha" });

    // A falls to 9 executions: below the minimum, so no reading for A.
    await pool.query(`DELETE FROM executions WHERE id = $1`, [aErrors[0]]);
    advance(1);
    const below = await evaluate();
    expect(below.resolved).toEqual([alerts[0]!.id]);
    const [resolved] = await alertsOf("error_rate");
    expect(resolved).toMatchObject({
      status: "resolved",
      resolution: "condition_cleared",
      resolved_value: null,
    });
    expect((await alertsOf("error_rate")).some((a) => a.organization_id === orgB.id)).toBe(false);
  });

  it("keeps harness down pending on the first evaluation, opens it on the second and resolves it when ok", async () => {
    health = "down";
    const first = await evaluate();
    expect(first.opened).toEqual([]);
    const [pending] = await alertsOf("harness_down");
    expect(pending).toMatchObject({ status: "pending", breach_count: 1, opened_at: null });
    expect(telegram.calls).toEqual([]);
    expect(webhook.calls).toEqual([]);
    expect(published).toEqual([]);
    expect(await countRows("alert_deliveries")).toBe(0);

    advance(1);
    const second = await evaluate();
    expect(second.opened).toEqual([pending!.id]);
    const [open] = await alertsOf("harness_down");
    expect(open).toMatchObject({ id: pending!.id, status: "open", value: 2, threshold: 2 });
    expect(telegram.kinds()).toEqual(["fired"]);
    expect(webhook.kinds()).toEqual(["fired"]);
    expect(telegram.calls[0]?.notice).toMatchObject({
      kind: "fired",
      alertId: pending!.id,
      ruleKind: "harness_down",
      scope: "platform",
      organization: null,
      value: 2,
      threshold: 2,
      thresholdUnit: "evaluations",
      windowMinutes: null,
    });

    health = "ok";
    advance(1);
    const third = await evaluate();
    expect(third.resolved).toEqual([pending!.id]);
    expect(telegram.kinds()).toEqual(["fired", "resolved"]);
    expect(webhook.kinds()).toEqual(["fired", "resolved"]);
    const rows = await deliveriesOf(pending!.id);
    expect(rows.map((r) => [r.kind, r.channel, r.status])).toEqual([
      ["fired", "telegram", "sent"],
      ["fired", "webhook", "sent"],
      ["resolved", "telegram", "sent"],
      ["resolved", "webhook", "sent"],
    ]);
  });

  it("never opens harness down for down, ok, down", async () => {
    for (const status of ["down", "ok", "down"] as const) {
      health = status;
      const result = await evaluate();
      expect(result.opened).toEqual([]);
      advance(1);
    }
    const alerts = await alertsOf("harness_down");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ status: "pending", breach_count: 1 });
    expect(telegram.calls).toEqual([]);
  });

  it("neither opens nor resolves anything when the harness health cannot be read", async () => {
    const unavailable = {
      readHarnessHealth: async (): Promise<never> => {
        throw harnessHealthUnavailable();
      },
    };

    health = "down";
    await evaluate();
    advance(1);
    const unread = await evaluate(unavailable);
    expect(unread.skippedRules).toEqual(["harness_down"]);
    const [stillPending] = await alertsOf("harness_down");
    expect(stillPending).toMatchObject({ status: "pending", breach_count: 1 });

    advance(1);
    const opened = await evaluate();
    expect(opened.opened).toEqual([stillPending!.id]);

    advance(1);
    const unreadAgain = await evaluate(unavailable);
    expect(unreadAgain.resolved).toEqual([]);
    expect(unreadAgain.opened).toEqual([]);
    const [stillOpen] = await alertsOf("harness_down");
    expect(stillOpen).toMatchObject({ status: "open" });
  });

  it("opens a stuck window older than the threshold, and resolves it once the window is closed", async () => {
    const windowId = await insertOpenWindow(minutesAgo(361));
    const result = await evaluate();
    expect(result.opened).toHaveLength(1);
    const [alert] = await alertsOf("stuck_window");
    expect(alert).toMatchObject({
      status: "open",
      scope_key: "platform",
      value: 361,
      threshold: 360,
      stuck_windows: 1,
    });

    await closeWindow(windowId);
    advance(1);
    const closed = await evaluate();
    expect(closed.resolved).toEqual([alert!.id]);
    const [resolved] = await alertsOf("stuck_window");
    expect(resolved).toMatchObject({ status: "resolved", resolved_value: 0 });
  });

  it("opens a human-queue alert per organization by the age of the oldest unanswered message, and resolves it once answered", async () => {
    // A suspended organization stores every message and answers none.
    await pool.query(`UPDATE organizations SET status = 'suspended' WHERE id = $1`, [orgA.id]);
    const waiting = await insertConversation(orgA, "queue", [
      // Answered: the reply came after it.
      { direction: "incoming", at: minutesAgo(3_000) },
      { direction: "outgoing", at: minutesAgo(2_999) },
      // The oldest with no reply, and a later one that does not count.
      { direction: "incoming", at: minutesAgo(720) },
      { direction: "incoming", at: minutesAgo(5) },
    ]);
    // Many messages, all recent: the depth of the queue is not the measure.
    for (let i = 0; i < 10; i++) {
      await insertConversation(orgB, "user", [{ direction: "incoming", at: minutesAgo(700) }]);
    }

    const atThreshold = await evaluate();
    expect(atThreshold.opened).toEqual([]);
    expect(await alertsOf("human_queue_age")).toEqual([]);

    advance(1);
    const above = await evaluate();
    expect(above.opened).toHaveLength(1);
    const alerts = await alertsOf("human_queue_age");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      scope_key: `org:${orgA.id}`,
      organization_id: orgA.id,
      status: "open",
      value: 721,
      threshold: 720,
      window_minutes: null,
    });
    expect(telegram.calls[0]?.notice.organization).toEqual({ id: orgA.id, name: "Org Alpha" });

    await insertMessage(waiting.key, "outgoing", now());
    advance(1);
    const answered = await evaluate();
    expect(answered.resolved).toEqual([alerts[0]!.id]);
    const [resolved] = await alertsOf("human_queue_age");
    expect(resolved).toMatchObject({ status: "resolved", resolution: "condition_cleared" });
  });

  it("does not count conversations the AI owns, closed ones, or those of a disabled organization", async () => {
    const old = [{ direction: "incoming" as const, at: minutesAgo(5_000) }];
    await insertConversation(orgA, "ai", old);
    await insertConversation(orgA, "user", old, "closed");
    await insertConversation(orgB, "queue", old);
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [orgB.id]);

    const disabled = await evaluate();
    expect(disabled.opened).toEqual([]);

    // Control: the same conversation counts once the organization is not disabled.
    await pool.query(`UPDATE organizations SET status = 'suspended' WHERE id = $1`, [orgB.id]);
    const suspended = await evaluate();
    expect(suspended.opened).toHaveLength(1);
    expect((await alertsOf("human_queue_age"))[0]?.organization_id).toBe(orgB.id);
  });

  it("keeps one open alert and one notice per channel while the condition stays true", async () => {
    await insertOpenWindow(minutesAgo(361));
    await evaluate();
    advance(1);
    const second = await evaluate();
    expect(second.opened).toEqual([]);

    const alerts = await alertsOf("stuck_window");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.status).toBe("open");
    expect(telegram.calls).toHaveLength(1);
    expect(webhook.calls).toHaveLength(1);
    expect(await countRows("alert_deliveries")).toBe(2);
  });

  it("suppresses a second firing within the minimum interval, skips its resolution, and sends after the interval", async () => {
    const w1 = await insertOpenWindow(minutesAgo(361));
    await evaluate();
    await closeWindow(w1);
    advance(1);
    await evaluate();
    expect(telegram.kinds()).toEqual(["fired", "resolved"]);

    // Opened again 2 minutes after the first firing.
    advance(1);
    const w2 = await insertOpenWindow(minutesAgo(361));
    const again = await evaluate();
    expect(again.opened).toHaveLength(1);
    const secondId = again.opened[0]!;
    expect((await deliveriesOf(secondId)).map((r) => [r.kind, r.channel, r.status])).toEqual([
      ["fired", "telegram", "suppressed"],
      ["fired", "webhook", "suppressed"],
    ]);
    expect(telegram.kinds()).toEqual(["fired", "resolved"]);
    expect(webhook.kinds()).toEqual(["fired", "resolved"]);

    await closeWindow(w2);
    advance(1);
    const resolvedAgain = await evaluate();
    expect(resolvedAgain.resolved).toEqual([secondId]);
    expect(await deliveriesOf(secondId)).toHaveLength(2);
    expect(telegram.kinds()).toEqual(["fired", "resolved"]);

    // 18 minutes after the first firing.
    advance(15);
    await insertOpenWindow(minutesAgo(361));
    const third = await evaluate();
    expect(third.opened).toHaveLength(1);
    expect((await deliveriesOf(third.opened[0]!)).map((r) => r.status)).toEqual(["sent", "sent"]);
    expect(telegram.kinds()).toEqual(["fired", "resolved", "fired"]);
    expect(webhook.kinds()).toEqual(["fired", "resolved", "fired"]);
  });

  it("writes not_configured for a channel without configuration, and never tries it again", async () => {
    webhook = new RecordingNotifier("webhook", false);
    await insertOpenWindow(minutesAgo(361));
    const result = await evaluate();
    const alertId = result.opened[0]!;

    for (let i = 0; i < 2; i++) {
      advance(1);
      await evaluate();
    }

    const rows = await deliveriesOf(alertId);
    expect(rows.map((r) => [r.channel, r.attempt, r.status])).toEqual([
      ["telegram", 1, "sent"],
      ["webhook", 1, "not_configured"],
    ]);
    expect(webhook.calls).toEqual([]);
  });

  it("records a failed send with its summary, tries it twice more and then stops", async () => {
    telegram.failWith = "HTTP 500";
    await insertOpenWindow(minutesAgo(361));
    const first = await evaluate();
    const alertId = first.opened[0]!;
    expect(first.failedSends).toEqual([
      { alertId, channel: "telegram", kind: "fired", error: "HTTP 500" },
    ]);

    for (let i = 0; i < 3; i++) {
      advance(1);
      await evaluate();
    }

    const rows = await deliveriesOf(alertId);
    expect(
      rows.filter((r) => r.channel === "telegram").map((r) => [r.attempt, r.status, r.error]),
    ).toEqual([
      [1, "failed", "HTTP 500"],
      [2, "failed", "HTTP 500"],
      [3, "failed", "HTTP 500"],
    ]);
    expect(rows.filter((r) => r.channel === "webhook").map((r) => [r.attempt, r.status])).toEqual([
      [1, "sent"],
    ]);
    expect(telegram.calls).toHaveLength(3);
    expect(webhook.calls).toHaveLength(1);
  });

  it("resolves the open alerts of a disabled rule without a notice, and publishes it", async () => {
    await insertOpenWindow(minutesAgo(361));
    const opened = await evaluate();
    const alertId = opened.opened[0]!;
    expect(telegram.calls).toHaveLength(1);

    await pool.query(`UPDATE alert_rules SET enabled = false WHERE kind = 'stuck_window'`);
    published = [];
    advance(1);
    const result = await evaluate();
    expect(result.resolved).toEqual([alertId]);

    const [alert] = await alertsOf("stuck_window");
    expect(alert).toMatchObject({
      status: "resolved",
      resolution: "rule_disabled",
      resolved_value: null,
    });
    expect(telegram.calls).toHaveLength(1);
    expect(webhook.calls).toHaveLength(1);
    expect((await deliveriesOf(alertId)).map((r) => r.kind)).toEqual(["fired", "fired"]);
    expect(published).toEqual([
      {
        type: "alert.resolved",
        data: {
          alert_id: alertId,
          rule_id: await ruleIdOf("stuck_window"),
          rule_kind: "stuck_window",
          scope: "platform",
          organization_id: null,
        },
      },
    ]);
  });

  it("publishes alert.opened and alert.resolved on the staff channel only", async () => {
    const staffMessages: Array<{ type: string; data: Record<string, unknown> }> = [];
    const orgMessages: string[] = [];
    const staffSub = new Redis(redisUrl);
    const orgSub = new Redis(redisUrl);
    try {
      staffSub.on("message", (_channel: string, message: string) => {
        staffMessages.push(JSON.parse(message) as { type: string; data: Record<string, unknown> });
      });
      orgSub.on("message", (_channel: string, message: string) => {
        orgMessages.push(message);
      });
      await staffSub.subscribe("realtime:staff");
      await orgSub.subscribe(`realtime:${orgA.id}`);

      // The real publisher: no `publish` override.
      const realPublish = async (overrides: Partial<AlertEvaluationDeps> = {}) =>
        runAlertEvaluation({
          now,
          notifiers: [telegram, webhook],
          readHarnessHealth: async () => ({ status: health }),
          ...overrides,
        });

      const errorIds = await insertExecutions(orgA, "error", minutesAgo(5), 2);
      await insertExecutions(orgA, "done", minutesAgo(5), 8);
      const opened = await realPublish();
      const alertId = opened.opened[0]!;

      await pool.query(`DELETE FROM executions WHERE id = ANY($1::uuid[])`, [errorIds]);
      advance(1);
      const resolved = await realPublish();
      expect(resolved.resolved).toEqual([alertId]);

      await waitFor(() => staffMessages.length >= 2);
      // Room for a stray message on the organization channel to arrive.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const data = {
        alert_id: alertId,
        rule_id: await ruleIdOf("error_rate"),
        rule_kind: "error_rate",
        scope: "organization",
        organization_id: orgA.id,
      };
      expect(staffMessages.map((m) => m.type)).toEqual(["alert.opened", "alert.resolved"]);
      expect(staffMessages[0]?.data).toEqual(data);
      expect(staffMessages[1]?.data).toEqual(data);
      expect(orgMessages).toEqual([]);
    } finally {
      await staffSub.quit();
      await orgSub.quit();
    }
  });

  it("skips and writes nothing while another connection holds the lock", async () => {
    // The rules exist before the lock is taken: the evaluation creates them
    // outside the locked transaction.
    await evaluate();
    await insertOpenWindow(minutesAgo(361));

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [0x4256, 0x0003]);

      advance(1);
      const result = await evaluate();
      expect(result.skipped).toBe(true);
      expect(result.opened).toEqual([]);
      expect(result.deliveries).toBe(0);
      expect(await countRows("alert_events")).toBe(0);
      expect(await countRows("alert_deliveries")).toBe(0);
      expect(telegram.calls).toEqual([]);
      expect(published).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
