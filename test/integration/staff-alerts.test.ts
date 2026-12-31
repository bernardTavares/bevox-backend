/**
 * Integration test — the staff alert routes:
 *
 *   GET   /api/v1/staff/alerts
 *   GET   /api/v1/staff/alert-rules
 *   PATCH /api/v1/staff/alert-rules/{id}
 *   POST  /api/v1/staff/alert-rules/{id}/test
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`. Alert
 * rows are planted directly in the tables. The test notice goes to a
 * node:http receiver the test starts on port 0 of 127.0.0.1, so no request
 * leaves the machine; the channel configuration is set through the
 * environment (read again after `__resetEnvCacheForTests`) with obviously
 * fake values. Each case removes every alert row and every alert variable.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/staff-alerts.test.ts
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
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

const URL_ALERTS = "/api/v1/staff/alerts";
const URL_RULES = "/api/v1/staff/alert-rules";

// Obviously fake channel configuration.
const BOT_TOKEN = "test-bot-token";
const CHAT_ID = "-1000000000000";
const WEBHOOK_SECRET = "test-webhook-secret-0123456789abcdef";

const ALERT_ENV_KEYS = [
  "ALERT_TELEGRAM_BOT_TOKEN",
  "ALERT_TELEGRAM_CHAT_ID",
  "ALERT_TELEGRAM_API_BASE_URL",
  "ALERT_WEBHOOK_URL",
  "ALERT_WEBHOOK_SECRET",
  "ALERT_CONSOLE_BASE_URL",
  "ALERT_LANGUAGE",
] as const;

const MINUTE = 60_000;

const ALERT_KEYS = [
  "deliveries",
  "error_executions",
  "id",
  "opened_at",
  "organization_id",
  "organization_name",
  "resolution",
  "resolved_at",
  "resolved_value",
  "rule_id",
  "rule_kind",
  "scope",
  "status",
  "stuck_windows",
  "threshold",
  "threshold_unit",
  "total_executions",
  "value",
  "window_minutes",
];
const DELIVERY_KEYS = ["attempt", "channel", "created_at", "error", "id", "kind", "status"];
const RULE_KEYS = [
  "channels",
  "enabled",
  "id",
  "kind",
  "last_change",
  "min_interval_minutes",
  "min_sample",
  "scope",
  "threshold",
  "threshold_unit",
  "updated_at",
  "window_minutes",
];

type Role = "admin" | "support" | "observer";
type Kind =
  | "dead_letter_spike"
  | "error_rate"
  | "harness_down"
  | "stuck_window"
  | "human_queue_age";

interface Delivery {
  id: string;
  kind: string;
  channel: string;
  attempt: number;
  status: string;
  error: string | null;
  created_at: string;
}
interface Alert {
  id: string;
  rule_id: string;
  rule_kind: string;
  scope: string;
  organization_id: string | null;
  organization_name: string | null;
  status: string;
  value: number;
  threshold: number;
  threshold_unit: string;
  window_minutes: number | null;
  total_executions: number | null;
  error_executions: number | null;
  stuck_windows: number | null;
  opened_at: string;
  resolved_at: string | null;
  resolved_value: number | null;
  resolution: string | null;
  deliveries: Delivery[];
}
interface AlertPage {
  data: Alert[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface Rule {
  id: string;
  kind: Kind;
  scope: string;
  enabled: boolean;
  threshold: number;
  threshold_unit: string;
  window_minutes: number | null;
  min_sample: number | null;
  channels: string[];
  min_interval_minutes: number;
  updated_at: string;
  last_change: {
    action: string;
    actor_staff_id: string;
    reason: string;
    created_at: string;
  } | null;
}
interface RuleList {
  rules: Rule[];
  channels: Array<{ channel: string; configured: boolean }>;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let newId: () => string;
let resetEnvCache: () => void;

const tokens: Record<Role, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<Role, string> = { admin: "", support: "", observer: "" };
let orgId = "";

function clearAlertEnv(): void {
  for (const key of ALERT_ENV_KEYS) delete process.env[key];
  resetEnvCache();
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
  // No alert channel unless a case configures one.
  for (const key of ALERT_ENV_KEYS) delete process.env[key];

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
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

  const hash = await hashStaffPassword(PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    staffIds[role] = uuidv7();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [staffIds[role], email, `Staff ${role}`, hash, `bevox_${role}`],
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

const receivers: Server[] = [];

afterEach(async () => {
  await pool.query(`DELETE FROM alert_deliveries`);
  await pool.query(`DELETE FROM alert_rule_changes`);
  await pool.query(`DELETE FROM alert_events`);
  await pool.query(`DELETE FROM alert_rules`);
  clearAlertEnv();
  await Promise.all(
    receivers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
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

function auth(role?: Role): Record<string, string> {
  return role ? { authorization: `Bearer ${tokens[role]}` } : {};
}

function getAlerts(query = "", role: Role = "observer") {
  return app.inject({ method: "GET", url: `${URL_ALERTS}${query}`, headers: auth(role) });
}

async function readAlerts(query = ""): Promise<AlertPage> {
  const res = await getAlerts(query);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AlertPage;
}

function getRules(role?: Role) {
  return app.inject({ method: "GET", url: URL_RULES, headers: auth(role) });
}

async function readRules(): Promise<RuleList> {
  const res = await getRules("observer");
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as RuleList;
}

/** Creates the five rules (through the route) and returns their ids by kind. */
async function ruleIds(): Promise<Record<Kind, string>> {
  const list = await readRules();
  return Object.fromEntries(list.rules.map((r) => [r.kind, r.id])) as Record<Kind, string>;
}

function patchRule(id: string, payload: unknown, role?: Role) {
  return app.inject({
    method: "PATCH",
    url: `${URL_RULES}/${id}`,
    headers: auth(role),
    payload: payload as Record<string, unknown>,
  });
}

function testRule(id: string, role?: Role) {
  return app.inject({
    method: "POST",
    url: `${URL_RULES}/${id}/test`,
    headers: auth(role),
    payload: { reason: "check the channels" },
  });
}

async function plantAlert(input: {
  ruleId: string;
  organizationId?: string | null;
  status: "pending" | "open" | "resolved";
  value: number;
  threshold: number;
  windowMinutes?: number | null;
  totalExecutions?: number | null;
  errorExecutions?: number | null;
  stuckWindows?: number | null;
  openedAt: Date | null;
  resolvedAt?: Date | null;
  resolvedValue?: number | null;
  resolution?: string | null;
}): Promise<string> {
  const id = newId();
  const organizationId = input.organizationId ?? null;
  const firstSeen = input.openedAt ?? new Date();
  await pool.query(
    `INSERT INTO alert_events
       (id, rule_id, scope_key, organization_id, status, breach_count, value, threshold,
        window_minutes, total_executions, error_executions, stuck_windows, resolved_value,
        resolution, first_seen_at, opened_at, resolved_at, created_at)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$14)`,
    [
      id,
      input.ruleId,
      organizationId === null ? "platform" : `org:${organizationId}`,
      organizationId,
      input.status,
      input.value,
      input.threshold,
      input.windowMinutes ?? null,
      input.totalExecutions ?? null,
      input.errorExecutions ?? null,
      input.stuckWindows ?? null,
      input.resolvedValue ?? null,
      input.resolution ?? null,
      firstSeen,
      input.openedAt,
      input.resolvedAt ?? null,
    ],
  );
  return id;
}

async function plantDelivery(input: {
  ruleId: string;
  alertId: string;
  channel: "telegram" | "webhook";
  status: string;
  error?: string | null;
  at: Date;
}): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO alert_deliveries
       (id, rule_id, alert_event_id, kind, channel, attempt, status, error, created_at)
     VALUES ($1,$2,$3,'fired',$4,1,$5,$6,$7)`,
    [id, input.ruleId, input.alertId, input.channel, input.status, input.error ?? null, input.at],
  );
  return id;
}

interface Received {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A receiver on 127.0.0.1 that records every request and answers `status`. */
async function startReceiver(status = 200): Promise<{ baseUrl: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  receivers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, received };
}

/** Points both alert channels at the receiver. */
function configureChannels(baseUrl: string): void {
  process.env.ALERT_TELEGRAM_API_BASE_URL = `${baseUrl}/telegram`;
  process.env.ALERT_TELEGRAM_BOT_TOKEN = BOT_TOKEN;
  process.env.ALERT_TELEGRAM_CHAT_ID = CHAT_ID;
  process.env.ALERT_WEBHOOK_URL = `${baseUrl}/webhook`;
  process.env.ALERT_WEBHOOK_SECRET = WEBHOOK_SECRET;
  resetEnvCache();
}

async function changeCount(): Promise<number> {
  const res = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM alert_rule_changes`);
  return Number(res.rows[0]!.n);
}

async function storedText(): Promise<string> {
  const deliveries = await pool.query<{ error: string | null }>(
    `SELECT error FROM alert_deliveries`,
  );
  const changes = await pool.query<{ before: string | null; after: string | null; reason: string }>(
    `SELECT before_json::text AS before, after_json::text AS after, reason FROM alert_rule_changes`,
  );
  return JSON.stringify([deliveries.rows, changes.rows]);
}

// ----- GET /alert-rules -----

describe("GET /api/v1/staff/alert-rules", () => {
  it("lists the five rules with their defaults, scope and unit", async () => {
    const list = await readRules();
    expect(Object.keys(list).sort()).toEqual(["channels", "rules"]);
    expect(list.rules.map((r) => r.kind)).toEqual([
      "dead_letter_spike",
      "error_rate",
      "harness_down",
      "stuck_window",
      "human_queue_age",
    ]);
    for (const rule of list.rules) {
      expect(Object.keys(rule).sort(), rule.kind).toEqual(RULE_KEYS);
      expect(rule.enabled).toBe(true);
      expect(rule.channels).toEqual(["telegram", "webhook"]);
      expect(rule.min_interval_minutes).toBe(15);
      expect(rule.last_change).toBeNull();
    }
    const byKind = Object.fromEntries(list.rules.map((r) => [r.kind, r]));
    expect(byKind["dead_letter_spike"]).toMatchObject({
      scope: "platform",
      threshold: 5,
      threshold_unit: "count",
      window_minutes: 10,
      min_sample: null,
    });
    expect(byKind["error_rate"]).toMatchObject({
      scope: "organization",
      threshold: 8,
      threshold_unit: "percent",
      window_minutes: 60,
      min_sample: 10,
    });
    expect(byKind["harness_down"]).toMatchObject({
      scope: "platform",
      threshold: 2,
      threshold_unit: "evaluations",
      window_minutes: null,
      min_sample: null,
    });
    expect(byKind["stuck_window"]).toMatchObject({
      scope: "platform",
      threshold: 360,
      threshold_unit: "minutes",
      window_minutes: null,
      min_sample: null,
    });
    expect(byKind["human_queue_age"]).toMatchObject({
      scope: "organization",
      threshold: 720,
      threshold_unit: "minutes",
      window_minutes: null,
      min_sample: null,
    });
  });

  it("says no channel is configured without the alert variables", async () => {
    const list = await readRules();
    expect(list.channels).toEqual([
      { channel: "telegram", configured: false },
      { channel: "webhook", configured: false },
    ]);
  });

  it("says both channels are configured when the variables are set", async () => {
    configureChannels("http://127.0.0.1:9");
    const res = await getRules("observer");
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as RuleList).channels).toEqual([
      { channel: "telegram", configured: true },
      { channel: "webhook", configured: true },
    ]);
    expect(res.body).not.toContain(BOT_TOKEN);
    expect(res.body).not.toContain(WEBHOOK_SECRET);
    expect(res.body).not.toContain("127.0.0.1");
  });

  it("is read by the three staff roles and refused without a token", async () => {
    for (const role of ["admin", "support", "observer"] as const) {
      const res = await getRules(role);
      expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
    }
    expect((await getRules()).statusCode).toBe(401);
  });
});

// ----- GET /alerts -----

describe("GET /api/v1/staff/alerts", () => {
  it("is empty at first", async () => {
    const page = await readAlerts();
    expect(page).toEqual({
      data: [],
      pagination: { page: 1, per_page: 20, total: 0, total_pages: 1 },
    });
  });

  /** Two open platform alerts, one resolved organization alert and one pending. */
  async function plantAlerts() {
    const ids = await ruleIds();
    const now = Date.now();
    const spike = await plantAlert({
      ruleId: ids.dead_letter_spike,
      status: "open",
      value: 7,
      threshold: 5,
      windowMinutes: 10,
      openedAt: new Date(now - 10 * MINUTE),
    });
    const telegramDelivery = await plantDelivery({
      ruleId: ids.dead_letter_spike,
      alertId: spike,
      channel: "telegram",
      status: "sent",
      at: new Date(now - 10 * MINUTE),
    });
    const webhookDelivery = await plantDelivery({
      ruleId: ids.dead_letter_spike,
      alertId: spike,
      channel: "webhook",
      status: "failed",
      error: "HTTP 500",
      at: new Date(now - 9 * MINUTE),
    });
    const stuck = await plantAlert({
      ruleId: ids.stuck_window,
      status: "open",
      value: 400,
      threshold: 360,
      stuckWindows: 2,
      openedAt: new Date(now - 20 * MINUTE),
    });
    const rate = await plantAlert({
      ruleId: ids.error_rate,
      organizationId: orgId,
      status: "resolved",
      value: 20,
      threshold: 8,
      windowMinutes: 60,
      totalExecutions: 20,
      errorExecutions: 4,
      openedAt: new Date(now - 60 * MINUTE),
      resolvedAt: new Date(now - 30 * MINUTE),
      resolvedValue: 2.5,
      resolution: "condition_cleared",
    });
    const pending = await plantAlert({
      ruleId: ids.harness_down,
      status: "pending",
      value: 1,
      threshold: 2,
      openedAt: null,
    });
    return { ids, spike, stuck, rate, pending, telegramDelivery, webhookDelivery };
  }

  it("lists the open and the resolved alerts with their deliveries, never the pending", async () => {
    const planted = await plantAlerts();
    const page = await readAlerts();
    expect(page.data.map((a) => a.id)).toEqual([planted.spike, planted.stuck, planted.rate]);
    expect(page.data.map((a) => a.id)).not.toContain(planted.pending);
    expect(page.pagination.total).toBe(3);
    for (const alert of page.data) {
      expect(Object.keys(alert).sort(), alert.id).toEqual(ALERT_KEYS);
      for (const d of alert.deliveries) expect(Object.keys(d).sort()).toEqual(DELIVERY_KEYS);
    }

    const [spike, stuck, rate] = page.data;
    expect(spike).toMatchObject({
      rule_id: planted.ids.dead_letter_spike,
      rule_kind: "dead_letter_spike",
      scope: "platform",
      organization_id: null,
      organization_name: null,
      status: "open",
      value: 7,
      threshold: 5,
      threshold_unit: "count",
      window_minutes: 10,
      resolved_at: null,
      resolved_value: null,
      resolution: null,
    });
    // Oldest first.
    expect(spike!.deliveries.map((d) => [d.id, d.channel, d.status, d.error])).toEqual([
      [planted.telegramDelivery, "telegram", "sent", null],
      [planted.webhookDelivery, "webhook", "failed", "HTTP 500"],
    ]);
    expect(spike!.deliveries[0]).toMatchObject({ kind: "fired", attempt: 1 });

    expect(stuck).toMatchObject({
      rule_kind: "stuck_window",
      threshold_unit: "minutes",
      stuck_windows: 2,
      deliveries: [],
    });

    expect(rate).toMatchObject({
      rule_kind: "error_rate",
      scope: "organization",
      organization_id: orgId,
      organization_name: "Org Alpha",
      status: "resolved",
      threshold_unit: "percent",
      total_executions: 20,
      error_executions: 4,
      resolved_value: 2.5,
      resolution: "condition_cleared",
      deliveries: [],
    });
    expect(Number.isNaN(Date.parse(rate!.resolved_at!))).toBe(false);
  });

  it("filters by status, rule kind and organization", async () => {
    const planted = await plantAlerts();
    const ids = async (query: string) => (await readAlerts(query)).data.map((a) => a.id);

    expect(await ids("?status=open")).toEqual([planted.spike, planted.stuck]);
    expect(await ids("?status=resolved")).toEqual([planted.rate]);
    expect(await ids("?rule_kind=error_rate")).toEqual([planted.rate]);
    expect(await ids("?rule_kind=harness_down")).toEqual([]);
    expect(await ids(`?organization_id=${orgId}`)).toEqual([planted.rate]);
    expect(await ids(`?organization_id=${orgId}&status=open`)).toEqual([]);
  });

  it("counts the open alerts in pagination.total, one per page", async () => {
    const planted = await plantAlerts();
    const first = await readAlerts("?status=open&per_page=1");
    expect(first.data.map((a) => a.id)).toEqual([planted.spike]);
    expect(first.pagination).toEqual({ page: 1, per_page: 1, total: 2, total_pages: 2 });
    const second = await readAlerts("?status=open&per_page=1&page=2");
    expect(second.data.map((a) => a.id)).toEqual([planted.stuck]);
  });

  it("refuses a filter outside its values", async () => {
    for (const query of ["?status=pending", "?rule_kind=cpu", "?organization_id=not-a-uuid"]) {
      const res = await getAlerts(query);
      expect(res.statusCode, query).toBe(400);
    }
  });

  it("is read by the three staff roles and refused without a token", async () => {
    for (const role of ["admin", "support", "observer"] as const) {
      const res = await getAlerts("", role);
      expect(res.statusCode, `${role}: ${res.body}`).toBe(200);
    }
    const anonymous = await app.inject({ method: "GET", url: URL_ALERTS });
    expect(anonymous.statusCode).toBe(401);
  });
});

// ----- PATCH /alert-rules/{id} -----

describe("PATCH /api/v1/staff/alert-rules/{id}", () => {
  it("lets an admin change the threshold and drop a channel, and logs the change", async () => {
    const ids = await ruleIds();
    const res = await patchRule(
      ids.error_rate,
      { reason: "  too noisy  ", threshold: 12, channels: ["webhook"] },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    const { rule } = res.json() as { rule: Rule };
    expect(Object.keys(res.json() as object)).toEqual(["rule"]);
    expect(Object.keys(rule).sort()).toEqual(RULE_KEYS);
    expect(rule).toMatchObject({
      id: ids.error_rate,
      kind: "error_rate",
      scope: "organization",
      enabled: true,
      threshold: 12,
      threshold_unit: "percent",
      window_minutes: 60,
      min_sample: 10,
      channels: ["webhook"],
      min_interval_minutes: 15,
    });
    expect(rule.last_change).toMatchObject({
      action: "updated",
      actor_staff_id: staffIds.admin,
      reason: "too noisy",
    });

    const changes = await pool.query<{
      action: string;
      actor_staff_id: string;
      reason: string;
      before_json: unknown;
      after_json: unknown;
    }>(
      `SELECT action, actor_staff_id, reason, before_json, after_json
         FROM alert_rule_changes WHERE rule_id = $1`,
      [ids.error_rate],
    );
    expect(changes.rows).toEqual([
      {
        action: "updated",
        actor_staff_id: staffIds.admin,
        reason: "too noisy",
        before_json: {
          enabled: true,
          threshold: 8,
          window_minutes: 60,
          min_sample: 10,
          channels: ["telegram", "webhook"],
          min_interval_minutes: 15,
        },
        after_json: {
          enabled: true,
          threshold: 12,
          window_minutes: 60,
          min_sample: 10,
          channels: ["webhook"],
          min_interval_minutes: 15,
        },
      },
    ]);

    // The list shows the new values and the change.
    const list = await readRules();
    const listed = list.rules.find((r) => r.kind === "error_rate")!;
    expect(listed.threshold).toBe(12);
    expect(listed.channels).toEqual(["webhook"]);
    expect(listed.last_change?.action).toBe("updated");
    expect(list.rules.find((r) => r.kind === "harness_down")!.last_change).toBeNull();
  });

  it("is refused to bevox_support and bevox_observer, and without a token", async () => {
    const ids = await ruleIds();
    for (const role of ["support", "observer"] as const) {
      const res = await patchRule(ids.error_rate, { reason: "x", threshold: 12 }, role);
      expect(res.statusCode, role).toBe(403);
    }
    const anonymous = await patchRule(ids.error_rate, { reason: "x", threshold: 12 });
    expect(anonymous.statusCode).toBe(401);
    expect(await changeCount()).toBe(0);
  });

  it("answers 404 for an unknown rule", async () => {
    await ruleIds();
    const res = await patchRule(newId(), { reason: "x", threshold: 12 }, "admin");
    expect(res.statusCode, res.body).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  });

  it("refuses an invalid body with 400 and changes nothing", async () => {
    const ids = await ruleIds();
    const ruleRow = async (id: string) =>
      (
        await pool.query(
          `SELECT enabled, threshold, window_minutes, min_sample, channels, min_interval_minutes,
                  updated_at
             FROM alert_rules WHERE id = $1`,
          [id],
        )
      ).rows[0] as Record<string, unknown>;
    const before = {
      error_rate: await ruleRow(ids.error_rate),
      harness_down: await ruleRow(ids.harness_down),
    };

    for (const [kind, body] of [
      ["error_rate", { reason: "only a reason" }],
      ["error_rate", { reason: "", threshold: 12 }],
      ["error_rate", { reason: "   ", threshold: 12 }],
      ["error_rate", { reason: "x", threshold: 12, kind: "harness_down" }],
      ["error_rate", { reason: "x", threshold: 101 }],
      ["error_rate", { reason: "x", channels: ["telegram", "telegram"] }],
      ["error_rate", { reason: "x", channels: ["email"] }],
      ["harness_down", { reason: "x", threshold: 11 }],
      ["harness_down", { reason: "x", window_minutes: 30 }],
      ["harness_down", { reason: "x", min_sample: 20 }],
    ] as const) {
      const res = await patchRule(ids[kind], body, "admin");
      expect(res.statusCode, `${kind} ${JSON.stringify(body)}: ${res.body}`).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
    }

    expect(await ruleRow(ids.error_rate)).toEqual(before.error_rate);
    expect(await ruleRow(ids.harness_down)).toEqual(before.harness_down);
    expect(await changeCount()).toBe(0);
  });
});

// ----- POST /alert-rules/{id}/test -----

describe("POST /api/v1/staff/alert-rules/{id}/test", () => {
  it("sends a test notice to both channels and stores one row per channel", async () => {
    const ids = await ruleIds();
    const receiver = await startReceiver(200);
    configureChannels(receiver.baseUrl);

    const res = await testRule(ids.dead_letter_spike, "admin");
    expect(res.statusCode, res.body).toBe(200);
    const { deliveries } = res.json() as { deliveries: Delivery[] };
    expect(Object.keys(res.json() as object)).toEqual(["deliveries"]);
    expect(deliveries.map((d) => [d.kind, d.channel, d.attempt, d.status, d.error])).toEqual([
      ["test", "telegram", 1, "sent", null],
      ["test", "webhook", 1, "sent", null],
    ]);
    for (const d of deliveries) expect(Object.keys(d).sort()).toEqual(DELIVERY_KEYS);

    // The receiver got the Telegram text marked as a test and the webhook body.
    expect(receiver.received).toHaveLength(2);
    const telegram = receiver.received.find((r) => r.url?.startsWith("/telegram/"))!;
    expect(telegram.url).toBe(`/telegram/bot${BOT_TOKEN}/sendMessage`);
    const message = JSON.parse(telegram.body) as { chat_id: string; text: string };
    expect(message.chat_id).toBe(CHAT_ID);
    expect(message.text).toContain("[TEST]");
    const webhook = receiver.received.find((r) => r.url === "/webhook")!;
    const payload = JSON.parse(webhook.body) as {
      id: string;
      type: string;
      alert: { id: string | null; rule: string; value: number | null; threshold: number };
    };
    expect(payload.type).toBe("alert.test");
    expect(payload.id).toBe(deliveries[1]!.id);
    expect(payload.alert).toMatchObject({
      id: null,
      rule: "dead_letter_spike",
      value: null,
      threshold: 5,
    });
    expect(webhook.headers["x-bevox-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);

    const rows = await pool.query<{
      id: string;
      kind: string;
      channel: string;
      status: string;
      alert_event_id: string | null;
      actor_staff_id: string | null;
    }>(
      `SELECT id, kind, channel, status, alert_event_id, actor_staff_id
         FROM alert_deliveries WHERE rule_id = $1 ORDER BY created_at, id`,
      [ids.dead_letter_spike],
    );
    expect(rows.rows).toEqual([
      {
        id: deliveries[0]!.id,
        kind: "test",
        channel: "telegram",
        status: "sent",
        alert_event_id: null,
        actor_staff_id: staffIds.admin,
      },
      {
        id: deliveries[1]!.id,
        kind: "test",
        channel: "webhook",
        status: "sent",
        alert_event_id: null,
        actor_staff_id: staffIds.admin,
      },
    ]);

    const changes = await pool.query<{
      action: string;
      actor_staff_id: string;
      reason: string;
      before_json: unknown;
      after_json: unknown;
    }>(`SELECT action, actor_staff_id, reason, before_json, after_json FROM alert_rule_changes`);
    expect(changes.rows).toEqual([
      {
        action: "test_sent",
        actor_staff_id: staffIds.admin,
        reason: "check the channels",
        before_json: null,
        after_json: [
          { channel: "telegram", status: "sent", error: null },
          { channel: "webhook", status: "sent", error: null },
        ],
      },
    ]);

    const list = await readRules();
    expect(list.rules.find((r) => r.kind === "dead_letter_spike")!.last_change).toMatchObject({
      action: "test_sent",
      actor_staff_id: staffIds.admin,
    });
  });

  it("answers not_configured for both channels without a configuration", async () => {
    const ids = await ruleIds();
    const res = await testRule(ids.stuck_window, "admin");
    expect(res.statusCode, res.body).toBe(200);
    const { deliveries } = res.json() as { deliveries: Delivery[] };
    expect(deliveries.map((d) => [d.channel, d.status, d.error])).toEqual([
      ["telegram", "not_configured", null],
      ["webhook", "not_configured", null],
    ]);
    const stored = await pool.query<{ status: string }>(
      `SELECT status FROM alert_deliveries WHERE kind = 'test' ORDER BY created_at, id`,
    );
    expect(stored.rows.map((r) => r.status)).toEqual(["not_configured", "not_configured"]);
    expect(await changeCount()).toBe(1);
  });

  it("stores a failed send with its code and still answers 200", async () => {
    const ids = await ruleIds();
    const receiver = await startReceiver(500);
    configureChannels(receiver.baseUrl);

    const res = await testRule(ids.error_rate, "admin");
    expect(res.statusCode, res.body).toBe(200);
    const { deliveries } = res.json() as { deliveries: Delivery[] };
    expect(deliveries.map((d) => [d.channel, d.status, d.error])).toEqual([
      ["telegram", "failed", "HTTP 500"],
      ["webhook", "failed", "HTTP 500"],
    ]);
    expect(receiver.received).toHaveLength(2);
    const stored = await pool.query<{ status: string; error: string | null }>(
      `SELECT status, error FROM alert_deliveries WHERE kind = 'test' ORDER BY created_at, id`,
    );
    expect(stored.rows).toEqual([
      { status: "failed", error: "HTTP 500" },
      { status: "failed", error: "HTTP 500" },
    ]);
  });

  it("answers an empty list for a rule without channels, and still logs the test", async () => {
    const ids = await ruleIds();
    const patch = await patchRule(
      ids.harness_down,
      { reason: "console only", channels: [] },
      "admin",
    );
    expect(patch.statusCode, patch.body).toBe(200);
    expect((patch.json() as { rule: Rule }).rule.channels).toEqual([]);

    const res = await testRule(ids.harness_down, "admin");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ deliveries: [] });
    const actions = await pool.query<{ action: string }>(
      `SELECT action FROM alert_rule_changes ORDER BY created_at, id`,
    );
    expect(actions.rows.map((r) => r.action)).toEqual(["updated", "test_sent"]);
  });

  it("is refused to bevox_support and bevox_observer, and answers 404 for an unknown rule", async () => {
    const ids = await ruleIds();
    for (const role of ["support", "observer"] as const) {
      const res = await testRule(ids.dead_letter_spike, role);
      expect(res.statusCode, role).toBe(403);
    }
    expect((await testRule(ids.dead_letter_spike)).statusCode).toBe(401);
    const unknown = await testRule(newId(), "admin");
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(await changeCount()).toBe(0);
  });

  it("refuses a blank reason", async () => {
    const ids = await ruleIds();
    const res = await app.inject({
      method: "POST",
      url: `${URL_RULES}/${ids.dead_letter_spike}/test`,
      headers: auth("admin"),
      payload: { reason: "  " },
    });
    expect(res.statusCode).toBe(400);
    expect(await changeCount()).toBe(0);
  });
});

// ----- Secrets -----

describe("staff alert routes and secrets", () => {
  it("never answer or store the token, the secret or the receiver's address", async () => {
    const ids = await ruleIds();
    const bodies: string[] = [];

    const failing = await startReceiver(500);
    configureChannels(failing.baseUrl);
    bodies.push((await testRule(ids.dead_letter_spike, "admin")).body);

    const working = await startReceiver(200);
    configureChannels(working.baseUrl);
    bodies.push((await testRule(ids.error_rate, "admin")).body);

    bodies.push(
      (await patchRule(ids.stuck_window, { reason: "longer", threshold: 720 }, "admin")).body,
    );
    bodies.push((await getRules("admin")).body);
    bodies.push((await getAlerts("", "admin")).body);

    const stored = await storedText();
    for (const text of [...bodies, stored]) {
      expect(text).not.toContain(BOT_TOKEN);
      expect(text).not.toContain(WEBHOOK_SECRET);
      expect(text).not.toContain("127.0.0.1");
    }
    // The sends did happen: the check is not vacuous.
    expect(failing.received).toHaveLength(2);
    expect(working.received).toHaveLength(2);
  });
});
