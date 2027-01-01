/**
 * Integration test — an answer the AI sends by itself is sent once, over
 * HTTP, on the real server with Postgres and Redis, a gateway that is a
 * server too and a stand-in for the AI service.
 *
 * What must hold:
 *
 *  - one answer of the AI is one message, however many times its /complete
 *    arrives: together, late, after the service gave up on it and ran its
 *    job again, with the same text or another;
 *  - the service is not made to ask the model again for nothing;
 *  - a process that dies in the middle, at any line, leaves nothing for
 *    ever: the sweep finishes the execution, by sending what was never sent,
 *    by believing the delivery's own record, or by giving the conversation
 *    to a person, and it never sends what may have been sent;
 *  - how many times the server itself insists on one completion is decided in
 *    one place (`alone-send.ts`), and both choices are here, over the same
 *    failures.
 *
 * The stand-in for the service (`serviceRuns`) does what its code was read to
 * do (commit 6c48dd1: `src/integration/bevox-callback.ts`,
 * `src/runtime/execution-handler.ts`, `src/integration/bullmq-consumer.ts`):
 * it says `running`, asks the model, sends /complete, gives up on it after
 * ten seconds, says it failed, and runs the job again, seven times in all,
 * each wait twice the one before; at the end it says `dead_letter`.
 *
 * The stand-in for the gateway behaves as the real one was read to: it keeps
 * the key of a message only when its request ends well, and after a sending
 * that failed the next one under the same key is delivered and answered 500,
 * since its record collides with the first's. As `newer` it keeps the key
 * before it calls the channel: it answers one that is running, or whose end
 * nobody knows, with a code of its own, the request it happens in included,
 * and frees the key of one that surely was not sent.
 *
 * The times are shortened. With ALONE_REAL_TIME=1 the table of the slow
 * gateway runs with the real ones (some six minutes) and prints its counts.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic; the gateway client's key is
 * generated at run time.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/alone-sends-once.test.ts
 */
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { vi } from "vitest";

/** The choice of `alone-send.ts`, which a case may turn. */
const choice = vi.hoisted(() => ({ retry: "not_sent_only" as "any" | "not_sent_only" }));
vi.mock("@/modules/executions/alone-send.js", () => ({
  get ALONE_SEND_RETRY() {
    return choice.retry;
  },
}));

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { talkSeeds, type Talk } from "./helpers/talks.js";
import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const REAL = process.env.ALONE_REAL_TIME === "1";
/** In milliseconds: the service's limit on a callback, the server's on the gateway, and the rest. */
const T = REAL
  ? { service: 10_000, gateway: 12_000, late: 14_000, lost: 10_000, wait: 5_000, model: 1_000 }
  : { service: 1_200, gateway: 1_500, late: 2_900, lost: 300, wait: 200, model: 20 };
const SERVICE_ATTEMPTS = 7;

const ALONE = "autonomous_supervised";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let api = "";
let newId: () => string;

const { seedOrganization, seedTalk, say } = talkSeeds(
  { pool: () => pool, newId: () => newId() },
  {
    customerName: "Synthetic Customer",
    cardPhone: "+5500000000077",
    wroteFrom: "+5500000000011",
    profileName: "Synthetic Profile",
  },
);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ===========================================================================
// The gateway stand-in
// ===========================================================================

type Mode =
  /** Never answers and delivers nothing. */
  | "silent"
  /** Not there for a moment: it says so, and delivers nothing. */
  | "down"
  /** Too many requests: it says so, and delivers nothing. */
  | "limit"
  /** Delivers at once and answers late: the key is kept when it answers. */
  | "late"
  /** Delivers, and the channel's answer to it is lost: 502, and no key kept. */
  | "lost"
  /** The channel refuses the message. */
  | "refuses"
  /** The business has no active account or number there: nothing is sent. */
  | "inactive"
  /** Holds the request until `open()`, then delivers. */
  | "held";

const gateway = {
  /** What each customer received, by the conversation in the text. */
  delivered: [] as string[],
  asked: [] as string[],
  kept: new Map<string, { text: string; answer: unknown }>(),
  /** The keys a failed sending was recorded under, by today's. */
  failed: new Set<string>(),
  newer: false,
  /** Of a newer one: the keys with a request running, or that ended with nobody knowing. */
  held: new Map<string, { text: string; running: boolean }>(),
  /** Conversation → what the gateway does with its next requests (`left`: how many; none for always). */
  modes: new Map<string, { mode: Mode; left: number | null }>(),
  open: () => undefined as void,
  opened: Promise.resolve() as Promise<void>,
  silenced: new Set<ServerResponse>(),
  server: null as Server | null,
};

async function gatewayHandles(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { content: { body: string } };
  const text = body.content.body;
  const key = String(req.headers["idempotency-key"]);
  const reply = (status: number, answer: unknown) => {
    if (res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  };
  const refuse = (status: number, code: string) =>
    reply(status, { error: { code, message: "synthetic refusal" } });
  gateway.asked.push(text);

  const marker = text.split(" ")[0]!;
  const asked = gateway.modes.get(marker);
  const mode = asked && asked.left !== 0 ? asked.mode : null;
  if (asked?.left) asked.left--;
  if (mode === "silent") return void gateway.silenced.add(res);
  if (mode === "limit") return refuse(429, "RATE_LIMITED");

  const known = gateway.kept.get(key);
  if (known) {
    return known.text === text ? reply(200, known.answer) : refuse(422, "IDEMPOTENCY_CONFLICT");
  }
  const held = gateway.held.get(key);
  if (held) {
    if (held.text !== text) return refuse(422, "IDEMPOTENCY_CONFLICT");
    return refuse(409, held.running ? "IDEMPOTENCY_IN_PROGRESS" : "SEND_OUTCOME_UNKNOWN");
  }
  if (!gateway.newer && gateway.failed.has(key)) {
    gateway.delivered.push(text);
    return refuse(500, "INTERNAL");
  }
  if (mode === "inactive") return refuse(409, "CONFLICT");
  if (mode === "down" || mode === "refuses") {
    gateway.failed.add(key);
    return mode === "down" ? refuse(502, "META_UNAVAILABLE") : refuse(422, "META_REJECTED");
  }
  if (gateway.newer) gateway.held.set(key, { text, running: true });
  if (mode === "held") await gateway.opened;

  gateway.delivered.push(text);
  const n = gateway.delivered.length;
  if (mode === "late") await sleep(T.late);
  if (mode === "lost") {
    await sleep(T.lost);
    if (gateway.newer) {
      gateway.held.set(key, { text, running: false });
      return refuse(409, "SEND_OUTCOME_UNKNOWN");
    }
    gateway.failed.add(key);
    return refuse(502, "META_UNAVAILABLE");
  }
  const answer = {
    status: "sent",
    channel: "whatsapp",
    message_id: `msg_test_${n}`,
    provider_message_id: `wamid.test.${n}`,
  };
  if (!gateway.kept.has(key)) gateway.kept.set(key, { text, answer });
  gateway.held.delete(key);
  reply(200, answer);
}

const markerOf = (talk: Talk) => `answer-${talk.conversationId}`;
const answerFor = (talk: Talk, more = "") => `${markerOf(talk)} synthetic${more}`;
const gatewayWill = (talk: Talk, mode: Mode, times: number | null = null) =>
  gateway.modes.set(markerOf(talk), { mode, left: times });
/** How many messages the customer of the conversation received. */
const copies = (talk: Talk) => gateway.delivered.filter((t) => t.startsWith(markerOf(talk))).length;
const requests = (talk: Talk) => gateway.asked.filter((t) => t.startsWith(markerOf(talk))).length;

function holdGateway(talk: Talk): void {
  gateway.opened = new Promise((resolve) => (gateway.open = resolve));
  gatewayWill(talk, "held");
}

// ===========================================================================
// Start and stop
// ===========================================================================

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
  gateway.server = createServer((req, res) => {
    gatewayHandles(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => gateway.server!.listen(0, "127.0.0.1", resolve));

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.META_API_BASE_URL = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).privateKey;
  process.env.META_API_TIMEOUT_MS = String(T.gateway);

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  api = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

afterAll(async () => {
  for (const res of gateway.silenced) res.destroy();
  gateway.server?.close();
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

afterEach(() => {
  choice.retry = "not_sent_only";
  gateway.newer = false;
  gateway.open();
});

// ===========================================================================
// An execution, the callbacks of the service, and what became of it
// ===========================================================================

interface Run {
  talk: Talk;
  executionId: string;
  token: string;
}

/** A customer who wrote and the run of the AI that answers, holding the conversation. */
async function aRun(over: { mode?: string; status?: string; talk?: Talk } = {}): Promise<Run> {
  const talk = over.talk ?? (await seedTalk(await seedOrganization()));
  if (!over.talk) await say(talk, "customer", "Synthetic question", 1_000);
  const executionId = newId();
  const token = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status, execution_token_hash,
        processing_endpoint_url, processing_timeout_ms, dispatched_at)
     VALUES ($1,$2,$3,$4,$5,$6,'http://service.invalid',120000, now())`,
    [
      executionId,
      talk.organizationId,
      talk.conversationId,
      over.mode ?? ALONE,
      over.status ?? "processing",
      sha256(token),
    ],
  );
  await pool.query(
    `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
    [executionId, talk.conversationId],
  );
  return { talk, executionId, token };
}

/** A callback of the service: its status, or null when the service gave up on it. */
async function callback(
  run: Run,
  what: "status" | "complete",
  body: unknown,
  limit = 60_000,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const res = await fetch(`${api}/api/v1/executions/${run.executionId}/${what}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-execution-token": run.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } catch {
    return null;
  }
}

const completion = (text: string, over: Record<string, unknown> = {}) => ({
  response_text: text,
  sentiment: "neutral",
  strategy: "react",
  usage: { prompt_tokens: 1, completion_tokens: 1 },
  ...over,
});
const failed = completion("", { strategy: "failed" });

/** A job of the service, from its first run to its last. */
async function serviceRuns(run: Run, text = (_n: number) => answerFor(run.talk)) {
  const seen = { askedTheModel: 0, runs: 0, closed: false };
  const ok = (answer: { status: number } | null) => answer !== null && answer.status < 300;
  for (let attempt = 1; attempt <= SERVICE_ATTEMPTS; attempt++) {
    seen.runs = attempt;
    if (ok(await callback(run, "status", { status: "running", attempt }, T.service))) {
      seen.askedTheModel++;
      await sleep(T.model);
      if (ok(await callback(run, "complete", completion(text(attempt)), T.service))) {
        seen.closed = true;
        return seen;
      }
    }
    await callback(run, "complete", failed, T.service);
    if (attempt < SERVICE_ATTEMPTS) await sleep(T.wait * 2 ** (attempt - 1));
  }
  await callback(run, "status", { status: "dead_letter", action: "retry_exhausted" }, T.service);
  return seen;
}

/** How the execution and its conversation are. */
async function stateOf(run: Run) {
  const { rows } = await pool.query<{
    status: string;
    owner: string;
    held: boolean;
    payload: Record<string, unknown> | null;
  }>(
    `SELECT e.status, c.current_owner_type AS owner, e.result_payload AS payload,
            p.active_execution_id IS NOT NULL AS held
       FROM executions e
       JOIN conversations c ON c.id = e.conversation_id
       JOIN conversation_pipeline_state p ON p.conversation_id = c.id
      WHERE e.id = $1`,
    [run.executionId],
  );
  const { status, owner, held, payload } = rows[0]!;
  return { status, owner, held, reason: payload?.["failure_reason"] ?? null, payload };
}
const shortState = async (run: Run) => {
  const { status, owner, held, reason } = await stateOf(run);
  return { status, owner, held, reason };
};

/** Until the execution is over and the gateway has nothing of it in hand. */
async function settled(run: Run): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(["processing", "completing"]).not.toContain((await stateOf(run)).status);
    },
    { timeout: 90_000, interval: 100 },
  );
}

async function eventsOf(run: Run, action: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await pool.query<{ after_json: Record<string, unknown> }>(
    `SELECT after_json FROM audit_events WHERE entity_id = $1 AND action = $2`,
    [run.executionId, action],
  );
  return rows.map((row) => row.after_json);
}

const SENT_BY_ITSELF = { status: "done", owner: "ai", held: false, reason: null };
const WITH_A_PERSON = { status: "error", owner: "queue", held: false, reason: "delivery_failed" };

/** The word the team's list says of why it has the conversation; null when it does not have it. */
async function whyOf(run: Run): Promise<string | null> {
  const { listWaiting } = await import("@/modules/conversations/repository.js");
  const { waitingReason } = await import("@/modules/conversations/policy.js");
  const { getDb } = await import("@/db/client.js");
  const rows = await listWaiting(getDb(), run.talk.organizationId, 1, 100);
  const row = rows.find((one) => one.id === run.talk.conversationId);
  return row ? waitingReason(row.left) : null;
}

// ===========================================================================
// The table of the slow gateway
// ===========================================================================

describe("a gateway that fails or is slow, and the service that runs its job again", () => {
  /** What the gateway does, for how many requests (null: always), and what must come of it. */
  const CASES: Array<{
    name: string;
    mode: Mode | null;
    times: number | null;
    any: [copies: number, left: "sent" | "person"];
    notSentOnly: [copies: number, left: "sent" | "person"];
  }> = [
    { name: "answers well", mode: null, times: null, any: [1, "sent"], notSentOnly: [1, "sent"] },
    { name: "silent once", mode: "silent", times: 1, any: [1, "sent"], notSentOnly: [0, "person"] },
    { name: "down once", mode: "down", times: 1, any: [3, "person"], notSentOnly: [0, "person"] },
    { name: "busy once", mode: "limit", times: 1, any: [1, "sent"], notSentOnly: [1, "sent"] },
    {
      name: "delivers, answers late, once",
      mode: "late",
      times: 1,
      any: [2, "sent"],
      notSentOnly: [1, "person"],
    },
    {
      name: "delivers, answers late, always",
      mode: "late",
      times: null,
      any: [2, "sent"],
      notSentOnly: [1, "person"],
    },
    {
      name: "delivers, the channel's answer is lost, once",
      mode: "lost",
      times: 1,
      any: [4, "person"],
      notSentOnly: [1, "person"],
    },
    {
      name: "delivers, the channel's answer is lost, always",
      mode: "lost",
      times: null,
      any: [4, "person"],
      notSentOnly: [1, "person"],
    },
  ];

  it.each([
    ["not_sent_only", "notSentOnly", "today's gateway", false],
    ["not_sent_only", "notSentOnly", "one that keeps the key before it sends", true],
    ["any", "any", "today's gateway", false],
  ] as const)(
    "with `%s` (%s), %s: what one run of tries sends, and the model is asked once",
    async (retry, column, _gateway, newer) => {
      choice.retry = retry;
      gateway.newer = newer;
      const seen = await Promise.all(
        CASES.map(async (c) => {
          const run = await aRun({ status: "dispatching" });
          if (c.mode) gatewayWill(run.talk, c.mode, c.times);
          const service = await serviceRuns(run);
          await settled(run);
          return {
            name: c.name,
            copies: copies(run.talk),
            askedTheModel: service.askedTheModel,
            ...(await shortState(run)),
            why: await whyOf(run),
          };
        }),
      );
      if (REAL) console.log(retry, JSON.stringify(seen, null, 1));
      expect(seen.map((s) => [s.name, s.copies, s.askedTheModel])).toEqual(
        CASES.map((c) => [c.name, c[column][0], 1]),
      );
      for (const [i, s] of seen.entries()) {
        const sent = CASES[i]![column][1] === "sent";
        // Also when the service that never heard the end said `dead_letter`.
        expect(s.status, s.name).toBe(sent ? "done" : "error");
        expect([s.owner, s.held], s.name).toEqual([sent ? "ai" : "queue", false]);
        // Every failure of the table may have delivered it: never "a message failed".
        expect(s.why, s.name).toBe(sent ? null : "send_unconfirmed");
      }
    },
    REAL ? 900_000 : 90_000,
  );

  it("the AI does not insist: the choice is `not_sent_only`", async () => {
    const real = await vi.importActual<{ ALONE_SEND_RETRY: string }>(
      "@/modules/executions/alone-send.js",
    );
    expect(real.ALONE_SEND_RETRY).toBe("not_sent_only");
  });

  it.each([
    ["200", null, 1, 1, "sent"],
    ["409 SEND_OUTCOME_UNKNOWN", "lost", 1, 1, "send_unconfirmed"],
    ["409 IDEMPOTENCY_IN_PROGRESS", "running", 0, 4, "send_unconfirmed"],
    ["409 CONFLICT", "inactive", 0, 1, "send_failed"],
    ["422 META_REJECTED", "refuses", 0, 1, "send_failed"],
    ["422 IDEMPOTENCY_CONFLICT", "other_text", 0, 1, "send_unconfirmed"],
    ["429 RATE_LIMITED, every time", "limit", 0, 4, "send_failed"],
    // Nothing was sent, but today's gateway says the same of what may have been.
    ["502 META_UNAVAILABLE", "down", 0, 1, "send_unconfirmed"],
  ] as const)(
    "the newer gateway's %s, to the AI: copies, requests under one key, and what the team is told",
    { timeout: 30_000 },
    async (_answer, what, delivered, asked, why) => {
      gateway.newer = true;
      const run = await aRun();
      const key = `delivery:${run.executionId}`;
      if (what === "running" || what === "other_text") {
        const text = what === "running" ? answerFor(run.talk) : "another text";
        gateway.held.set(key, { text, running: true });
      } else if (what) gatewayWill(run.talk, what);
      await callback(run, "complete", completion(answerFor(run.talk)));
      expect([copies(run.talk), requests(run.talk)]).toEqual([delivered, asked]);
      const { status, owner, reason } = await shortState(run);
      if (why === "sent") expect([status, owner, reason]).toEqual(["done", "ai", null]);
      else {
        expect([status, owner]).toEqual(["error", "queue"]);
        expect(await whyOf(run)).toBe(why);
      }
    },
  );

  it("a message still running at the gateway is asked for by its name, never sent twice", async () => {
    gateway.newer = true;
    const run = await aRun();
    const key = `delivery:${run.executionId}`;
    // As left by a request this server lost: it ends well while this one waits.
    gateway.held.set(key, { text: answerFor(run.talk), running: true });
    setTimeout(() => {
      gateway.held.delete(key);
      gateway.delivered.push(answerFor(run.talk));
      gateway.kept.set(key, {
        text: answerFor(run.talk),
        answer: {
          status: "sent",
          channel: "whatsapp",
          message_id: "msg_test_running",
          provider_message_id: `wamid.test.running.${run.executionId}`,
        },
      });
    }, 500);
    await callback(run, "complete", completion(answerFor(run.talk)));
    expect(await shortState(run)).toEqual(SENT_BY_ITSELF);
    expect(copies(run.talk)).toBe(1);
  });

  it("a sending that failed stays an `error`: the service's late `dead_letter` says nothing of it", async () => {
    for (const [mode, reason] of [
      ["lost", "delivery_unconfirmed"],
      ["refuses", "delivery_failed"],
    ] as const) {
      const run = await aRun();
      gatewayWill(run.talk, mode);
      await callback(run, "complete", completion(answerFor(run.talk)));
      const before = await stateOf(run);
      expect((await callback(run, "status", { status: "dead_letter" }))!.body).toEqual({
        ok: true,
        outcome: "noop_idempotent",
      });
      expect(await stateOf(run)).toEqual(before);
      expect(before).toMatchObject({ status: "error", reason });
      expect(await eventsOf(run, "retry_exhausted")).toEqual([]);
    }
    // A run that gave nothing is still the service's to declare lost.
    const run = await aRun();
    await callback(run, "complete", failed);
    await callback(run, "status", { status: "dead_letter" });
    expect((await stateOf(run)).status).toBe("dead_letter");
  });

  it("the staff's replay is refused where the customer may have the answer, and allowed where nothing left", async () => {
    const { replay } = await import("@/modules/staff-ops/actions.service.js");
    for (const [mode, sending] of [
      ["lost", "unconfirmed"],
      ["refuses", null],
    ] as const) {
      const run = await aRun();
      gatewayWill(run.talk, mode);
      await callback(run, "complete", completion(answerFor(run.talk)));
      const again = replay(run.executionId, "try again", newId());
      if (sending) {
        await expect(again).rejects.toMatchObject({
          code: "EXECUTION_ANSWER_SENT",
          details: { execution_id: run.executionId, sending },
        });
      } else await expect(again).resolves.toMatchObject({ ok: true });
    }
  });
});

// ===========================================================================
// Many completions of one execution
// ===========================================================================

describe("one completion of an execution at a time, and once", () => {
  it("ten at the same instant, each with its own text: one is sent, nine wait", async () => {
    const run = await aRun();
    holdGateway(run.talk);
    const all = Array.from({ length: 10 }, (_unused, n) =>
      callback(run, "complete", completion(answerFor(run.talk, ` ${n}`))),
    );
    await vi.waitFor(() => expect(requests(run.talk)).toBe(1));
    await sleep(100);
    gateway.open();
    const statuses = (await Promise.all(all)).map((answer) => answer!.status).sort();
    expect(statuses).toEqual([200, ...Array.from({ length: 9 }, () => 409)]);
    expect([copies(run.talk), requests(run.talk)]).toEqual([1, 1]);
    expect(await eventsOf(run, "execution.send_attempted")).toHaveLength(1);
    expect(await shortState(run)).toEqual(SENT_BY_ITSELF);
  });

  it("while one is being sent, the service cannot start the run again nor end it", async () => {
    const run = await aRun();
    holdGateway(run.talk);
    const first = callback(run, "complete", completion(answerFor(run.talk)));
    await vi.waitFor(() => expect(requests(run.talk)).toBe(1));
    expect((await callback(run, "complete", failed))!.status).toBe(409);
    for (const status of ["running", "paused", "cancelled"]) {
      expect((await callback(run, "status", { status, attempt: 2 }))!.status, status).toBe(409);
    }
    expect((await callback(run, "status", { status: "dead_letter" }))!.body).toEqual({
      ok: true,
      outcome: "noop_idempotent",
    });
    expect((await stateOf(run)).status).toBe("completing");
    gateway.open();
    expect((await first)!.body).toEqual({ ok: true, status: "done" });
    expect(copies(run.talk)).toBe(1);
  });

  it("after the end, a /complete is told how it ended and does nothing", async () => {
    const run = await aRun();
    await callback(run, "complete", completion(answerFor(run.talk)));
    const before = await stateOf(run);
    const again = await callback(run, "complete", completion(answerFor(run.talk, " another")));
    expect(again).toEqual({ status: 200, body: { ok: true, status: "done" } });
    expect(await stateOf(run)).toEqual(before);
    expect(requests(run.talk)).toBe(1);
    // The run is not started again: the token of an execution that is over is refused.
    expect((await callback(run, "status", { status: "running", attempt: 2 }))!.status).toBe(401);
  });

  it.each(["waiting_approval", "rejected", "expired"])(
    "an answer in `%s` is neither run again, nor replaced, nor lost to a dead letter",
    async (status) => {
      const run = await aRun({ mode: "manual_assisted" });
      const body = completion(answerFor(run.talk));
      expect((await callback(run, "complete", body))!.body["status"]).toBe("waiting_approval");
      await pool.query(`UPDATE executions SET status = $1 WHERE id = $2`, [
        status,
        run.executionId,
      ]);
      expect((await callback(run, "status", { status: "running", attempt: 2 }))!.status).toBe(409);
      expect(await callback(run, "complete", completion(answerFor(run.talk, " another")))).toEqual({
        status: 200,
        body: { ok: true, status },
      });
      await callback(run, "status", { status: "dead_letter" });
      const after = await stateOf(run);
      expect([after.status, after.owner]).toEqual([status, "ai"]);
      expect(after.payload!["response_text"]).toBe(answerFor(run.talk));
      expect(requests(run.talk)).toBe(0);
    },
  );

  it("a run started again while a person approves does not bring the answer back", async () => {
    const run = await aRun({ mode: "manual_assisted" });
    const login = `login_${run.executionId}`;
    await seedMember(pool, {
      organizationId: run.talk.organizationId,
      role: "owner",
      clerkUserId: login,
    });
    await callback(run, "complete", completion(answerFor(run.talk)));
    holdGateway(run.talk);
    const approval = fetch(
      `${api}/api/v1/organizations/${run.talk.organizationId}/executions/${run.executionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-clerk-user": login,
          "idempotency-key": newId(),
        },
        body: "{}",
      },
    );
    await vi.waitFor(() => expect(requests(run.talk)).toBe(1));
    const again = callback(run, "status", { status: "running", attempt: 2 });
    await sleep(100);
    gateway.open();
    expect((await approval).status).toBe(200);
    expect((await again)!.status).toBe(409);
    expect((await stateOf(run)).status).toBe("done");
    expect(copies(run.talk)).toBe(1);
  });

  it("the answer is of the execution's own organization, whatever the body names", async () => {
    const run = await aRun();
    const other = await seedOrganization();
    await callback(run, "complete", completion(answerFor(run.talk), { organization_id: other }));
    expect((await stateOf(run)).status).toBe("done");
    const { rows } = await pool.query(`SELECT 1 FROM audit_events WHERE organization_id = $1`, [
      other,
    ]);
    expect(rows).toHaveLength(0);
  });
});

// ===========================================================================
// A process that dies in the middle
// ===========================================================================

describe("a completion nobody finished", () => {
  const service = () => import("@/modules/executions/completion.js");
  const repository = () => import("@/modules/executions/completion.repository.js");

  /** As if nothing had touched the execution for five minutes. */
  const age = (run: Run) =>
    pool.query(`UPDATE executions SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [
      run.executionId,
    ]);

  /** The first statement of a completion, by a process that then does nothing more. */
  async function takenAndLeft(run: Run, over: Record<string, unknown> = {}) {
    const { takeCompletion } = await repository();
    const taken = await takeCompletion(run.executionId, newId(), {
      ...completion(answerFor(run.talk)),
      proposals: [],
      ...over,
    });
    await age(run);
    return taken!;
  }

  /** The same, dead after the try was recorded. */
  async function triedAndLeft(run: Run) {
    const taken = await takenAndLeft(run);
    const { recordSendTry } = await repository();
    expect(await recordSendTry(taken)).toBe(true);
    await age(run);
    return taken;
  }

  const deliveryRecorded = (run: Run, action: string, after: Record<string, unknown> = {}) =>
    pool.query(
      `INSERT INTO audit_events
         (id, organization_id, entity_type, entity_id, action, actor_type, after_json)
       VALUES ($1,$2,'metaapi_send',$3,$4,'system',$5::jsonb)`,
      [newId(), run.talk.organizationId, run.executionId, action, JSON.stringify(after)],
    );

  const sweep = async () => (await service()).finishInterruptedCompletions();

  it("dead before the try: the sweep sends it, once, though two run at the same time", async () => {
    const run = await aRun();
    await takenAndLeft(run);
    const finished = await Promise.all([sweep(), sweep(), sweep()]);
    expect(finished.reduce((a, b) => a + b, 0)).toBe(1);
    expect([copies(run.talk), requests(run.talk)]).toEqual([1, 1]);
    expect(await shortState(run)).toEqual(SENT_BY_ITSELF);
    expect(await eventsOf(run, "execution.complete.done")).toEqual([
      expect.objectContaining({ resumed: true, strategy: "react" }),
    ]);
  });

  it("whoever was only slow finds the completion taken, and sends and writes nothing", async () => {
    const run = await aRun();
    const slow = await takenAndLeft(run);
    await sweep();
    const { recordSendTry, finishCompletion } = await repository();
    expect(await recordSendTry(slow)).toBe(false);
    expect(
      await finishCompletion(slow, {
        status: "error",
        resultPayload: {},
        event: {},
        announce: {},
        errorSummary: null,
        release: true,
      }),
    ).toBeNull();
    expect(copies(run.talk)).toBe(1);
    expect(await shortState(run)).toEqual(SENT_BY_ITSELF);
  });

  it("of two that hold it one after the other only the last may send or write, and tries once", async () => {
    const run = await aRun();
    const slow = await takenAndLeft(run);
    const { retakeCompletion, recordSendTry, finishCompletion } = await repository();
    const last = (await retakeCompletion(run.executionId, newId(), 120))!;
    expect(last).toMatchObject({ taken: 2, replaced: false });
    const outcome = {
      status: "done" as const,
      resultPayload: {},
      event: {},
      announce: {},
      errorSummary: null,
      release: true,
    };
    expect(await recordSendTry(slow)).toBe(false);
    expect(await finishCompletion(slow, outcome)).toBeNull();
    const tries = await Promise.all([1, 2, 3, 4].map(() => recordSendTry(last)));
    expect(tries.filter(Boolean)).toHaveLength(1);
    expect(await finishCompletion(last, outcome)).toEqual({ released: true });
    expect(await eventsOf(run, "execution.send_attempted")).toHaveLength(1);
  });

  it("one that is being worked on now is left alone", async () => {
    const run = await aRun();
    holdGateway(run.talk);
    const first = callback(run, "complete", completion(answerFor(run.talk)));
    await vi.waitFor(() => expect(requests(run.talk)).toBe(1));
    expect(await sweep()).toBe(0);
    gateway.open();
    expect((await first)!.status).toBe(200);
    expect(copies(run.talk)).toBe(1);
  });

  it("dead before an answer began to wait: it waits for a person, with what was proposed", async () => {
    const run = await aRun({ mode: "manual_assisted" });
    const proposals = [
      { action: "create-appointment", params: { date: "2030-01-01" }, idempotency_key: "k1" },
    ];
    await takenAndLeft(run, { proposals });
    await sweep();
    const { status, owner, held, payload } = await stateOf(run);
    expect({ status, owner, held }).toEqual({
      status: "waiting_approval",
      owner: "ai",
      held: true,
    });
    expect(payload).toMatchObject({
      response_text: answerFor(run.talk),
      proposals,
      suggestion_type: "slot",
    });
    expect(payload).not.toHaveProperty("completion");
    expect(await eventsOf(run, "execution.complete.waiting_approval")).toHaveLength(1);
    expect(requests(run.talk)).toBe(0);
  });

  it("dead with a person asked for: the conversation goes to the queue", async () => {
    const run = await aRun();
    await takenAndLeft(run, {
      response_text: "",
      strategy: "request-human",
      handoff_reason: "asked",
    });
    await sweep();
    expect(await shortState(run)).toEqual({
      status: "done",
      owner: "queue",
      held: false,
      reason: null,
    });
  });

  it("dead after the gateway took it: the delivery's own record completes it, nothing is sent", async () => {
    const byEvent = await aRun();
    await triedAndLeft(byEvent);
    await deliveryRecorded(byEvent, "metaapi.send.success");
    const byMessage = await aRun();
    await triedAndLeft(byMessage);
    await pool.query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text, sender_snapshot_json)
       VALUES ($1,$2,$3,'outgoing','synthetic',$4::jsonb)`,
      [
        newId(),
        byMessage.talk.key,
        `external_${newId()}`,
        JSON.stringify({ actor: "ai", execution_id: byMessage.executionId }),
      ],
    );
    // By then a person has it: the message was sent all the same.
    await pool.query(
      `UPDATE conversations SET status = 'waiting_human', current_owner_type = 'user' WHERE id = $1`,
      [byMessage.talk.conversationId],
    );
    await sweep();
    expect(await shortState(byEvent)).toEqual(SENT_BY_ITSELF);
    expect(await shortState(byMessage)).toEqual({ ...SENT_BY_ITSELF, owner: "user" });
    expect((await stateOf(byEvent)).payload!["delivery"]).toMatchObject({
      status: "sent",
      recovered: true,
    });
    expect([requests(byEvent.talk), requests(byMessage.talk)]).toEqual([0, 0]);
  });

  it("dead with the message on its way: nobody can tell, so it is not sent again and a person takes over", async () => {
    const run = await aRun();
    await triedAndLeft(run);
    await sweep();
    expect(await shortState(run)).toEqual({ ...WITH_A_PERSON, reason: "delivery_unconfirmed" });
    expect(await whyOf(run)).toBe("send_unconfirmed");
    expect(requests(run.talk)).toBe(0);
  });

  it.each([
    ["metaapi.send.error", { error_code: "META_REJECTED" }, WITH_A_PERSON, "send_failed"],
    [
      "metaapi.send.error",
      { error_code: "META_UNAVAILABLE" },
      { ...WITH_A_PERSON, reason: "delivery_unconfirmed" },
      "send_unconfirmed",
    ],
    // The last of its tries was refused; one before it may have arrived.
    [
      "metaapi.send.error",
      { error_code: "META_REJECTED", send_unconfirmed: true },
      { ...WITH_A_PERSON, reason: "delivery_unconfirmed" },
      "send_unconfirmed",
    ],
    ["metaapi.send.skipped", { reason: "missing_recipient" }, SENT_BY_ITSELF, null],
  ])(
    "dead after the delivery ended without sending (%s, %j): as if it had lived",
    async (action, after, state, why) => {
      const run = await aRun();
      await triedAndLeft(run);
      await deliveryRecorded(run, action, after);
      await sweep();
      expect(await shortState(run)).toEqual(state);
      expect(await whyOf(run)).toBe(why);
      expect(requests(run.talk)).toBe(0);
    },
  );

  it("an execution left with nothing stored goes to a person", async () => {
    const run = await aRun({ status: "completing" });
    await age(run);
    await sweep();
    expect(await shortState(run)).toEqual({ ...WITH_A_PERSON, reason: "completion_interrupted" });
  });

  it("a person who took the conversation meanwhile keeps it, and the AI does not speak", async () => {
    const run = await aRun();
    await takenAndLeft(run);
    await pool.query(
      `UPDATE conversations SET status = 'waiting_human', current_owner_type = 'user' WHERE id = $1`,
      [run.talk.conversationId],
    );
    await sweep();
    expect(await shortState(run)).toEqual({
      status: "error",
      owner: "user",
      held: false,
      reason: "conversation_with_people",
    });
    expect(requests(run.talk)).toBe(0);
  });

  it.each(["before", "after"])(
    "replaced by another execution of the team, dead %s the try: silent, and the conversation is the other's",
    async (when) => {
      const run = await aRun();
      await (when === "before" ? takenAndLeft(run) : triedAndLeft(run));
      const other = await aRun({ talk: run.talk });
      await sweep();
      expect(requests(run.talk)).toBe(0);
      expect(await shortState(run)).toMatchObject({ status: "error", owner: "ai", held: true });
      expect(await shortState(other)).toMatchObject({ status: "processing" });
    },
  );

  it("one that fails each time it is taken up goes to a person in the end", async () => {
    const run = await aRun();
    await takenAndLeft(run);
    // The try can never be recorded, so nothing may be sent.
    await pool.query(
      `CREATE FUNCTION refuse_try() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER refuse_try BEFORE INSERT ON audit_events FOR EACH ROW
         WHEN (NEW.action = 'execution.send_attempted') EXECUTE FUNCTION refuse_try()`,
    );
    try {
      for (let sweeps = 1; sweeps <= 2; sweeps++) {
        expect(await sweep()).toBe(0);
        expect((await stateOf(run)).status).toBe("completing");
        await age(run);
      }
      expect(await sweep()).toBe(1);
    } finally {
      await pool.query(`DROP FUNCTION refuse_try() CASCADE`);
    }
    expect(await shortState(run)).toEqual({ ...WITH_A_PERSON, reason: "completion_interrupted" });
    expect(requests(run.talk)).toBe(0);
  });

  it("no text of the answer is in the trail", async () => {
    const { rows } = await pool.query(
      `SELECT 1 FROM audit_events WHERE after_json::text LIKE '%answer-%'`,
    );
    expect(rows).toHaveLength(0);
  });
});

// ===========================================================================
// A conversation left held
// ===========================================================================

describe("a conversation a dead process left behind", () => {
  const scan = async () => (await import("@/modules/orchestration/timeout.js")).handleTimeoutScan();

  /** An execution that ended `minutes` ago and whose conversation is still held. */
  async function endedAndHeld(status: string, minutes = 5): Promise<Run> {
    const run = await aRun({ status });
    await pool.query(
      `UPDATE executions SET updated_at = now() - make_interval(mins => $2) WHERE id = $1`,
      [run.executionId, minutes],
    );
    return run;
  }

  async function openWindow(run: Run): Promise<string> {
    const id = newId();
    await pool.query(
      `INSERT INTO buffer_windows
         (id, organization_id, conversation_id, conversation_key, window_sequence, state,
          cutoff_at, message_count)
       VALUES ($1,$2,$3,$4,1,'open', now() - interval '4 minutes', 1)`,
      [id, run.talk.organizationId, run.talk.conversationId, run.talk.key],
    );
    return id;
  }

  async function cutoffScheduled(run: Run, windowId: string): Promise<boolean> {
    const { getBufferCutoffQueue } = await import("@/lib/queues.js");
    const { cutoffReleaseJobId } = await import("@/modules/orchestration/constants.js");
    const id = cutoffReleaseJobId(windowId, run.executionId);
    return (await getBufferCutoffQueue().getJob(id)) !== undefined;
  }

  it.each([
    ["done", "ai"],
    ["error", "ai"],
    ["rejected", "ai"],
    ["timeout", "queue"],
    ["dead_letter", "queue"],
  ])("held by one that ended in `%s`: free, and with `%s`", async (status, owner) => {
    const run = await endedAndHeld(status);
    await scan();
    expect(await shortState(run)).toMatchObject({ status, owner, held: false });
  });

  it("one that ended just now, or waits for a person, is not touched", async () => {
    const justNow = await endedAndHeld("done", 0);
    const waits = await endedAndHeld("waiting_approval");
    await scan();
    expect((await stateOf(justNow)).held).toBe(true);
    expect((await stateOf(waits)).held).toBe(true);
  });

  it("a message that arrived meanwhile reaches the AI, unless it is of long ago", async () => {
    const recent = await endedAndHeld("done");
    const recentWindow = await openWindow(recent);
    const old = await endedAndHeld("done", 24 * 60);
    const oldWindow = await openWindow(old);
    await scan();
    expect(await cutoffScheduled(recent, recentWindow)).toBe(true);
    expect(await cutoffScheduled(old, oldWindow)).toBe(false);
    expect((await stateOf(old)).held).toBe(false);
  });

  it("the timeout job finishes an interrupted completion", async () => {
    const run = await aRun({ status: "completing" });
    await pool.query(
      `UPDATE executions SET updated_at = now() - interval '5 minutes' WHERE id = $1`,
      [run.executionId],
    );
    await scan();
    expect(await shortState(run)).toMatchObject({ status: "error", owner: "queue", held: false });
  });
});
