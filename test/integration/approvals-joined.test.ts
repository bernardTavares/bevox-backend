/**
 * Integration test — the approvals as one, over HTTP: the reads and the
 * decisions on the real server, listening on a port of its own, with a
 * gateway that is a server too.
 *
 *   /api/v1/organizations/{organization_id}/approvals                 GET
 *   /api/v1/organizations/{organization_id}/approvals/summary         GET
 *   /api/v1/organizations/{organization_id}/approvals/{id}            GET
 *   /api/v1/organizations/{organization_id}/approvals/{id}/approve    POST
 *   /api/v1/organizations/{organization_id}/approvals/{id}/edit       POST
 *   /api/v1/organizations/{organization_id}/approvals/{id}/reject     POST
 *
 * What must hold, and is asked here of the whole:
 *
 *  - a customer never receives the same message twice from a second press,
 *    nor one nobody approved, nor one that says something was booked when it
 *    was not: two people at once, the same key twice, a gateway that is
 *    silent, slow, refusing, answering that the key was used, or that dies
 *    after it took the message;
 *  - a screen is never offered what the server then refuses for a reason it
 *    knew: over generated answers, what the read says may be done (`can`) is
 *    compared with what each decision really answers;
 *  - a professional, another business and a partner's key read and decide
 *    nothing; a partner's person does only with the area;
 *  - no text, name or phone of a conversation reaches a log line or an audit
 *    event.
 *
 * The gateway stand-in listens on 127.0.0.1 and behaves as the real one was
 * read to: it keeps the key of a message only once the message is accepted,
 * answers a repeat of the same key and text with what it answered first and
 * delivers nothing more, and refuses the same key with another text (422).
 * What it delivered is what the customer received. The server reaches it
 * through its own client, with its own time limit, shortened here.
 *
 * Callers are made the real way: Bevox logins through their test seam
 * (`x-test-clerk-user`, honored only with TEST_AUTH_BYPASS_ENABLED=true), a
 * partner key issued at run time, and a partner's person with an access
 * token obtained by a grant and its redeem. No key or token is written in
 * this file: the signing key of the gateway client is generated at run time,
 * the embed secrets are obviously fake, and every name, phone and sentence is
 * synthetic.
 *
 * With APPROVALS_MEASURE=1 two more cases run and print what they measured,
 * asserting nothing about it: when the AI answering by itself delivers a
 * message more than once to a slow gateway, and whether the runtime's time
 * zones and the database's give the same day and time.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/approvals-joined.test.ts
 */
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

import type * as Database from "@/db/client.js";
import type * as Seams from "@/modules/executions/seams.js";
import type * as PartnerService from "@/modules/partners/service.js";
import type * as BusinessClock from "@/shared/business-clock.js";

import {
  createAppointmentParams,
  harnessProposal,
  type HarnessProposal,
} from "../fixtures/harness-agenda-proposals.js";
import { seedMember, setMemberAdjustments } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const CLI = { kind: "cli" } as const;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

/** The server's own limit for one request to the gateway, shortened for the test. */
const GATEWAY_LIMIT_MS = 600;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ----- What a customer, the AI and a person wrote: synthetic, and never in a line, a log or a record -----

const CUSTOMER_NAME = "Marina Synthetic Duarte";
const CARD_PHONE = "+5500000000077";
const WROTE_FROM = "+5500000000011";
const PRIMARY_PHONE = "+5500000000033";
const CUSTOMER_SAID = "Quartzo: posso ir no sabado de manha?";
const CUSTOMER_SAID_AGAIN = "Granada: pensando bem, pode ser no domingo.";
const AI_TEXT = "Topazio: seu horario esta marcado para amanha.";
const AI_EARLIER = "Onix: ola, em que posso ajudar?";
const EDITED = "Ametista: abrimos as nove, ate la.";
const REJECT_DETAIL = "Opala: o tom nao combina com a casa";
const PRIVATE_WORDS = [
  CUSTOMER_NAME,
  "Marina",
  "Duarte",
  CARD_PHONE,
  WROTE_FROM,
  PRIMARY_PHONE,
  CUSTOMER_SAID,
  CUSTOMER_SAID_AGAIN,
  AI_TEXT,
  AI_EARLIER,
  EDITED,
  REJECT_DETAIL,
  "Quartzo",
  "Granada",
  "Topazio",
  "Onix",
  "Ametista",
  "Opala",
];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let api = "";
let partners: typeof PartnerService;
let seams: typeof Seams;
let clock: typeof BusinessClock;
let database: typeof Database;
let newId: () => string;
let flushRedis: () => Promise<unknown>;
const logLines: string[] = [];

// ===========================================================================
// The gateway stand-in
// ===========================================================================

interface Taken {
  to: string;
  text: string;
  key: string;
  tenant: string;
  at: number;
}

type Behaviour =
  /** Never answers: the server's own limit ends the request. Nothing is delivered. */
  | { kind: "silent" }
  /** Takes longer than the server waits, then delivers and keeps the key. */
  | { kind: "slow"; ms: number }
  /** Answers that the channel refused the message. Nothing is delivered. */
  | { kind: "refuses"; status: number; code: string }
  /** Delivers the message, keeps the key, and closes the connection with no answer. */
  | { kind: "dies_after_taking" }
  /** Holds the request until it is opened, then accepts it. */
  | { kind: "held"; entered: () => void; opened: Promise<void> };

const gateway = {
  /** Every request that reached the gateway. */
  calls: [] as Taken[],
  /** What the customer received. */
  delivered: [] as Taken[],
  /** The keys of the messages it accepted, with their text and its answer. */
  kept: new Map<string, { text: string; answer: Record<string, unknown> }>(),
  /** What it does with the next requests, in order; then it accepts. */
  script: [] as Behaviour[],
  /** The requests it has not finished with. */
  working: new Set<Promise<void>>(),
  /** The connections it holds with no answer. */
  silenced: new Set<ServerResponse>(),
  n: 0,
  server: null as Server | null,
  url: "",
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function accept(call: Taken): Record<string, unknown> {
  gateway.n++;
  const answer = {
    status: "sent",
    channel: "whatsapp",
    message_id: `msg_test_${gateway.n}`,
    provider_message_id: `wamid.test.${gateway.n}`,
  };
  gateway.kept.set(call.key, { text: call.text, answer });
  gateway.delivered.push(call);
  return answer;
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function gatewayHandles(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST" || req.url !== "/v1/messages") {
    return reply(res, 404, { error: { code: "NOT_FOUND", message: "no such route" } });
  }
  const body = await readJson(req);
  const key = String(req.headers["idempotency-key"] ?? "");
  const signed = /^Bearer \S+\.\S+\.\S+$/.test(String(req.headers["authorization"] ?? ""));
  if (!signed || key === "") {
    return reply(res, 401, { error: { code: "UNAUTHENTICATED", message: "no credential" } });
  }
  const call: Taken = {
    to: String(body["to"]),
    text: String((body["content"] as Record<string, unknown>)["body"]),
    key,
    tenant: String(req.headers["x-tenant-id"] ?? ""),
    at: Date.now(),
  };
  gateway.calls.push(call);

  const known = gateway.kept.get(key);
  if (known) {
    if (known.text === call.text) return reply(res, 200, known.answer);
    return reply(res, 422, {
      error: { code: "IDEMPOTENCY_CONFLICT", message: "the key was used with another body" },
    });
  }

  const step = gateway.script.shift();
  if (step === undefined) {
    // The key is kept only when the request ends.
    await sleep(15);
    return reply(res, 200, accept(call));
  }
  switch (step.kind) {
    case "silent":
      gateway.silenced.add(res);
      return;
    case "slow":
      await sleep(step.ms);
      return reply(res, 200, accept(call));
    case "refuses":
      return reply(res, step.status, {
        error: { code: step.code, message: "the channel refused this message" },
      });
    case "dies_after_taking":
      accept(call);
      req.socket.destroy();
      return;
    case "held":
      step.entered();
      await step.opened;
      return reply(res, 200, accept(call));
  }
}

async function startGateway(): Promise<void> {
  gateway.server = createServer((req, res) => {
    const work = gatewayHandles(req, res).catch(() => {
      if (!res.destroyed) res.destroy();
    });
    gateway.working.add(work);
    void work.finally(() => gateway.working.delete(work));
  });
  await new Promise<void>((resolve) => gateway.server!.listen(0, "127.0.0.1", resolve));
  gateway.url = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
}

const script = (...steps: Behaviour[]) => gateway.script.push(...steps);
const silent: Behaviour = { kind: "silent" };
const slow = (ms: number): Behaviour => ({ kind: "slow", ms });
const refuses = (code = "META_REJECTED", status = 400): Behaviour => ({
  kind: "refuses",
  status,
  code,
});
const diesAfterTaking: Behaviour = { kind: "dies_after_taking" };

/** A request the gateway holds until `open()`; `entered` resolves when it got there. */
function held(): { step: Behaviour; entered: Promise<void>; open: () => void } {
  let open!: () => void;
  let enter!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const entered = new Promise<void>((resolve) => (enter = resolve));
  return { step: { kind: "held", entered: enter, opened }, entered, open };
}

/** Until the gateway is done with every request it took. */
const gatewayAtRest = async () => {
  while (gateway.working.size > 0) await Promise.all([...gateway.working]);
};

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
  await startGateway();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  // The most verbose level: at it the logger hides credentials only, so
  // nothing a customer wrote would be masked if a line carried it.
  process.env.LOG_LEVEL = "trace";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
  delete process.env.EMBED_ACCESS_TTL_SECONDS;
  delete process.env.PARTNER_RATE_LIMIT_PER_MINUTE;
  delete process.env.AI_SUGGESTION_TTL_HOURS;
  // What the gateway client reads. The signing key is made now and kept nowhere.
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
  process.env.META_API_BASE_URL = gateway.url;
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
  process.env.META_API_TIMEOUT_MS = String(GATEWAY_LIMIT_MS);

  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  database = await import("@/db/client.js");
  await database.initDb();
  app = await buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  api = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write(line: string) {
      logLines.push(line);
    },
  };

  partners = await import("@/modules/partners/service.js");
  seams = await import("@/modules/executions/seams.js");
  clock = await import("@/shared/business-clock.js");
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 240_000);

afterAll(async () => {
  await app?.close();
  for (const res of gateway.silenced) res.destroy();
  await new Promise<void>((resolve) => {
    if (!gateway.server) return resolve();
    gateway.server.closeAllConnections();
    gateway.server.close(() => resolve());
  });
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
  gateway.calls.length = 0;
  gateway.delivered.length = 0;
  gateway.kept.clear();
  gateway.script.length = 0;
});

afterEach(async () => {
  await gatewayAtRest();
  for (const res of gateway.silenced) res.destroy();
  gateway.silenced.clear();
  await flushRedis();
});

// ===========================================================================
// Asking the server
// ===========================================================================

interface Answered {
  status: number;
  body: Record<string, unknown>;
  text: string;
  retryAfter: string | null;
}

async function ask(
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: Record<string, unknown>,
): Promise<Answered> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Left empty: a case that expects a body fails on what it reads.
  }
  return { status: res.status, body: parsed, text, retryAfter: res.headers.get("retry-after") };
}

interface Refusal {
  code: string;
  details: Record<string, unknown>;
}
const refusalOf = (res: Answered): Refusal => {
  const error = (res.body["error"] ?? {}) as { code?: string; details?: Record<string, unknown> };
  return { code: String(error.code), details: error.details ?? {} };
};

const base = (orgId: string) => `/api/v1/organizations/${orgId}/approvals`;

type Caller = Record<string, string>;
const asLogin = (orgId: string, login: string): Caller => ({
  "x-test-clerk-user": login,
  "x-test-clerk-organization": orgId,
});
const bearer = (value: string): Caller => ({ authorization: `Bearer ${value}` });

const readQueue = (orgId: string, caller: Caller) => ask("GET", base(orgId), caller);
const readCount = (orgId: string, caller: Caller) => ask("GET", `${base(orgId)}/summary`, caller);
const readAnswer = (orgId: string, id: string, caller: Caller) =>
  ask("GET", `${base(orgId)}/${id}`, caller);

type What = "approve" | "edit" | "reject";
function decide(
  orgId: string,
  id: string,
  what: What,
  caller: Caller,
  body: Record<string, unknown>,
  key: string | null = `key-${newId()}`,
) {
  return ask(
    "POST",
    `${base(orgId)}/${id}/${what}`,
    { ...caller, ...(key === null ? {} : { "idempotency-key": key }) },
    body,
  );
}

interface Permission {
  allowed: boolean;
  because: string | null;
}
interface Detail {
  id: string;
  state: string;
  kind: string;
  text: string | null;
  send_unconfirmed: boolean;
  customer_wrote_after: boolean;
  decided_at: string | null;
  decided_day: string | null;
  decided_time: string | null;
  decided_by_me: boolean;
  actions: Array<Record<string, unknown>>;
  conversation: {
    owner: string;
    messages: Array<{
      id: string;
      from: string;
      text: string;
      person_name: string | null;
      by_me: boolean;
    }>;
  };
  can: Record<"approve" | "edit" | "run_actions" | "reject" | "take", Permission>;
  timezone: string;
}

async function detailOf(orgId: string, id: string, caller: Caller): Promise<Detail> {
  const res = await readAnswer(orgId, id, caller);
  expect(res.status, res.text).toBe(200);
  return res.body as unknown as Detail;
}

/** The newest message the read showed: what a screen sends as the last one seen. */
const lastSeenOf = (detail: Detail): string => detail.conversation.messages.at(-1)!.id;

// ===========================================================================
// Fixtures
// ===========================================================================

function day(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface World {
  orgId: string;
  calendarId: string;
  serviceId: string;
  professionalId: string;
}

async function newWorld(
  over: { gatewayAccount?: boolean; timezone?: string } = {},
): Promise<World> {
  const orgId = newId();
  const timezone = over.timezone ?? "America/Sao_Paulo";
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR')`,
    [orgId, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [orgId]);
  const serviceId = newId();
  await pool.query(
    `INSERT INTO services
       (id, organization_id, name, duration_minutes, price_amount, max_concurrent, currency, is_active)
     VALUES ($1,$2,'Example Service',60,'120.50',1,'BRL',true)`,
    [serviceId, orgId],
  );
  const calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone) VALUES ($1,$2,'Main',$3)`,
    [calendarId, orgId, timezone],
  );
  const professionalId = newId();
  await pool.query(
    `INSERT INTO professionals (id, organization_id, name, role_type, is_bookable, is_active)
     VALUES ($1,$2,'First Professional','provider',true,true)`,
    [professionalId, orgId],
  );
  await pool.query(
    `INSERT INTO professional_services (id, organization_id, professional_id, service_id)
     VALUES ($1,$2,$3,$4)`,
    [newId(), orgId, professionalId, serviceId],
  );
  for (let dow = 0; dow <= 6; dow++) {
    await pool.query(
      `INSERT INTO professional_schedules
         (id, organization_id, professional_id, day_of_week, start_time, end_time)
       VALUES ($1,$2,$3,$4,'08:00','20:00')`,
      [newId(), orgId, professionalId, dow],
    );
  }
  if (over.gatewayAccount !== false) {
    await pool.query(
      `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
       VALUES ($1,$2)`,
      [orgId, `tenant_${orgId}`],
    );
  }
  return { orgId, calendarId, serviceId, professionalId };
}

interface Person {
  membershipId: string;
  login: string;
  role: string;
  caller: Caller;
}

async function seedPerson(w: World, role = "operator", name?: string): Promise<Person> {
  const login = `login_${newId()}`;
  const member = await seedMember(pool, {
    organizationId: w.orgId,
    role,
    clerkUserId: login,
    ...(name === undefined ? {} : { name }),
  });
  return { membershipId: member.membershipId, login, role, caller: asLogin(w.orgId, login) };
}

interface TalkSeed {
  owner?: "ai" | "queue" | "user";
  /** The business's channel: connected, not connected, or the conversation has none any more. */
  channel?: "connected" | "error" | "none";
  /** Where a number of the customer is known. */
  number?: "wrote_from" | "primary_channel_only" | "card_only" | "none";
}

interface Talk {
  conversationId: string;
  customerId: string;
  conversationKey: string;
  channelConnectionId: string | null;
}

/** A customer that wrote to the business on WhatsApp, and its conversation. */
async function seedTalk(w: World, over: TalkSeed = {}): Promise<Talk> {
  const number = over.number ?? "wrote_from";
  const channel = over.channel ?? "connected";
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone) VALUES ($1,$2,$3,$4)`,
    [
      customerId,
      w.orgId,
      CUSTOMER_NAME,
      number === "wrote_from" || number === "card_only" ? CARD_PHONE : null,
    ],
  );
  const account = `wa_account_${newId()}`;
  let channelConnectionId: string | null = null;
  if (channel !== "none") {
    channelConnectionId = newId();
    await pool.query(
      `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
       VALUES ($1,$2,'whatsapp',$3,$4)`,
      [channelConnectionId, w.orgId, account, channel],
    );
  }
  let customerChannelId: string | null = null;
  if (number === "wrote_from" || number === "primary_channel_only") {
    const id = newId();
    await pool.query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
       VALUES ($1,$2,$3,'whatsapp',$4,$5,true)`,
      [
        id,
        w.orgId,
        customerId,
        `contact_${newId()}`,
        number === "wrote_from" ? WROTE_FROM : PRIMARY_PHONE,
      ],
    );
    // The conversation names the channel it was written from; a customer's
    // primary channel is found without it.
    if (number === "wrote_from") customerChannelId = id;
  }
  const conversationId = newId();
  const owner = over.owner ?? "ai";
  await pool.query(
    `INSERT INTO conversations
       (id, organization_id, customer_id, channel_connection_id, customer_channel_id,
        status, current_owner_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      conversationId,
      w.orgId,
      customerId,
      channelConnectionId,
      customerChannelId,
      owner === "ai" ? "open" : "waiting_human",
      owner,
    ],
  );
  const conversationKey = `channel:wa:${account}:${customerId}`;
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
     VALUES ($1,$2,$3,$4,'processing','1')`,
    [newId(), w.orgId, conversationId, conversationKey],
  );
  return { conversationId, customerId, conversationKey, channelConnectionId };
}

/** An id made `msAgo` ago: the server reads when it recorded a message from the message's id. */
function idFrom(msAgo: number): string {
  const instant = (Date.now() - msAgo).toString(16).padStart(12, "0");
  return `${instant.slice(0, 8)}-${instant.slice(8)}${newId().slice(13)}`;
}

/**
 * A message of the conversation, recorded now unless `recordedMsAgo` says
 * otherwise; the channel's stamp is `stampedMsAgo` old.
 */
async function say(
  talk: Talk,
  from: "customer" | "ai",
  text: string,
  stampedMsAgo = MINUTE,
  recordedMsAgo = 0,
): Promise<string> {
  await sleep(3); // the next id is recorded after the one before
  const id = idFrom(recordedMsAgo);
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at,
        sender_snapshot_json)
     VALUES ($1,$2,$3,$4,$5, now() - make_interval(secs => $6), $7::jsonb)`,
    [
      id,
      talk.conversationKey,
      `wamid.${id}`,
      from === "customer" ? "incoming" : "outgoing",
      text,
      stampedMsAgo / 1000,
      JSON.stringify(from === "customer" ? {} : { actor: "ai", execution_id: newId() }),
    ],
  );
  return id;
}

interface AnswerSeed {
  status?: string;
  text?: string;
  proposals?: Array<HarnessProposal | Record<string, unknown>>;
  /** How long ago it came to wait. Default thirty seconds. */
  waitingMsAgo?: number;
  /** What its payload holds besides the text and the proposals. */
  payload?: Record<string, unknown>;
  /** Whether the event of when it started to wait is recorded. Default true. */
  marked?: boolean;
  /** Whether its run ended. Default true. */
  ranToTheEnd?: boolean;
}

/** An execution of the AI: by default an answer that waits, holding its conversation. */
async function seedAnswer(w: World, talk: Talk, over: AnswerSeed = {}): Promise<string> {
  const id = newId();
  const proposals = over.proposals ?? [];
  const status = over.status ?? "waiting_approval";
  const waitingSeconds = (over.waitingMsAgo ?? 30_000) / 1000;
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms,
        result_payload, dispatched_at, completed_at)
     VALUES ($1,$2,$3,'manual_assisted',$4,$5,'http://localhost',30000,$6::jsonb,
             now() - make_interval(secs => $7 + 5),
             CASE WHEN $8 THEN now() - make_interval(secs => $7) END)`,
    [
      id,
      w.orgId,
      talk.conversationId,
      status,
      `hash-${id}`,
      JSON.stringify({
        response_text: over.text ?? AI_TEXT,
        suggestion_type: proposals.length > 0 ? "slot" : "reply",
        proposals,
        ...over.payload,
      }),
      waitingSeconds,
      over.ranToTheEnd !== false,
    ],
  );
  if (over.marked !== false) {
    await pool.query(
      `INSERT INTO audit_events
         (organization_id, entity_type, entity_id, action, actor_type, execution_id, after_json,
          created_at)
       VALUES ($1,'execution',$2,'execution.complete.waiting_approval','ai',$2,
               '{"final_status":"waiting_approval"}'::jsonb, now() - make_interval(secs => $3))`,
      [w.orgId, id, waitingSeconds],
    );
  }
  if (status === "waiting_approval") {
    await pool.query(
      `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
      [id, talk.conversationId],
    );
  }
  return id;
}

/** A conversation with the AI's earlier answer, one message of the customer, and an answer waiting. */
async function seedCase(over: TalkSeed & AnswerSeed & { world?: World } = {}) {
  const w = over.world ?? (await newWorld());
  const talk = await seedTalk(w, over);
  // Both recorded before the AI was handed the conversation.
  const before = (over.waitingMsAgo ?? 30_000) + 10_000;
  await say(talk, "ai", AI_EARLIER, 5 * MINUTE, before);
  const seen = await say(talk, "customer", CUSTOMER_SAID, MINUTE, before);
  const id = await seedAnswer(w, talk, over);
  return { w, talk, id, seen };
}

/** A try at sending an answer, as a decision records it before it calls the gateway. */
async function seedTry(w: World, id: string, by: Person, msAgo: number): Promise<string> {
  const eventId = newId();
  await pool.query(
    `INSERT INTO audit_events
       (id, organization_id, entity_type, entity_id, action, actor_type, actor_id, execution_id,
        after_json, created_at)
     VALUES ($1,$2,'execution',$3,'execution.send_attempted','user',$4,$3,
             '{"edited":false,"actions":"run"}'::jsonb, now() - make_interval(secs => $5))`,
    [eventId, w.orgId, id, by.membershipId, msAgo / 1000],
  );
  return eventId;
}

/** Makes the tries at sending an answer old enough to be out of doubt. */
const ageTheTries = (id: string) =>
  pool.query(
    `UPDATE audit_events SET created_at = created_at - interval '5 minutes'
      WHERE entity_id = $1 AND action = 'execution.send_attempted'`,
    [id],
  );

const createFor = (w: World, date: string, startTime: string, serviceId = w.serviceId) =>
  harnessProposal(
    "create-appointment",
    createAppointmentParams({
      calendarId: newId(),
      serviceId,
      memberId: w.professionalId,
      date,
      startTime,
    }),
  );

// ----- Reading what was written -----

async function answerRow(id: string) {
  const r = await pool.query<{ status: string; result_payload: Record<string, unknown> }>(
    `SELECT status, result_payload FROM executions WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
}
const statusOf = async (id: string) => (await answerRow(id)).status;

async function auditOf(orgId: string, action?: string) {
  const r = await pool.query<{
    action: string;
    actor_type: string;
    actor_id: string | null;
    reason_text: string | null;
    after_json: Record<string, unknown> | null;
    entity_id: string | null;
  }>(
    `SELECT action, actor_type, actor_id, reason_text, after_json, entity_id
       FROM audit_events
      WHERE organization_id = $1 AND ($2::text IS NULL OR action = $2)
      ORDER BY created_at, id`,
    [orgId, action ?? null],
  );
  return r.rows;
}

const ownerOf = async (talk: Talk) =>
  (
    await pool.query<{ current_owner_type: string }>(
      `SELECT current_owner_type FROM conversations WHERE id = $1`,
      [talk.conversationId],
    )
  ).rows[0]!.current_owner_type;

const appointmentsOf = async (orgId: string) =>
  (
    await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM appointments WHERE organization_id = $1 ORDER BY id`,
      [orgId],
    )
  ).rows;

/** What the customer of a conversation received, by the number each message went to. */
const receivedAt = (to: string) => gateway.delivered.filter((m) => m.to === to).map((m) => m.text);

// ----- Partners -----

interface PartnerSetup {
  partnerId: string;
  key: string;
}

/** A partner with one key, issued now, owning the organizations. */
async function partnerOwning(...organizationIds: string[]): Promise<PartnerSetup> {
  const partner = await partners.createPartner(`Example Partner ${newId()}`, CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  for (const id of organizationIds) await partners.linkOrganization(partner.id, id, CLI);
  return { partnerId: partner.id, key: issued.key };
}

/** A person of the partner in the organization, with a token obtained by a grant and its redeem. */
async function personOf(
  p: PartnerSetup,
  organizationId: string,
  role: string,
  modules: string[],
): Promise<{ caller: Caller; personId: string }> {
  const grant = await ask("POST", "/api/v1/partner/embed-grants", bearer(p.key), {
    organization_id: organizationId,
    person: { external_id: `person-${newId()}`, name: "Test Person", role },
    modules,
    delivery: "direct",
  });
  expect(grant.status, grant.text).toBe(201);
  const redeem = await ask("POST", "/api/v1/embed/grants/redeem", bearer(EMBED_SERVICE_SECRET), {
    code: grant.body["code"],
  });
  expect(redeem.status, redeem.text).toBe(200);
  return {
    caller: bearer(String(redeem.body["access_token"])),
    personId: String((redeem.body["person"] as { id: string }).id),
  };
}

/** Runs `work` with tables of the throw-away database renamed, then puts them back. */
async function withoutTables<T>(tables: string[], work: () => Promise<T>): Promise<T> {
  for (const table of tables) await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  try {
    return await work();
  } finally {
    for (const table of tables) await pool.query(`ALTER TABLE ${table}_away RENAME TO ${table}`);
  }
}

/** Everything of an answer and of a conversation: a refusal must not need any of it. */
const ANSWER_TABLES = ["executions", "message_records", "conversations", "customers"];

/** The six routes, asked with a body a decision would take. */
function everyRoute(orgId: string, id: string, seen: string, caller: Caller) {
  return [
    ["GET /approvals", () => readQueue(orgId, caller)],
    ["GET /approvals/summary", () => readCount(orgId, caller)],
    ["GET /approvals/:id", () => readAnswer(orgId, id, caller)],
    ["POST approve", () => decide(orgId, id, "approve", caller, { last_seen_message_id: seen })],
    [
      "POST edit",
      () => decide(orgId, id, "edit", caller, { last_seen_message_id: seen, text: EDITED }),
    ],
    [
      "POST reject",
      () =>
        decide(orgId, id, "reject", caller, { last_seen_message_id: seen, reason_code: "other" }),
    ],
  ] as const;
}

/** Refused on every route, with the tables of the answers away, and with nothing of an answer. */
async function expectRefusedEverywhere(
  orgId: string,
  id: string,
  seen: string,
  caller: Caller,
  status: number,
  details: Record<string, unknown> | undefined,
): Promise<void> {
  await withoutTables(ANSWER_TABLES, async () => {
    for (const [name, call] of everyRoute(orgId, id, seen, caller)) {
      const res = await call();
      expect(res.status, `${name}: ${res.text}`).toBe(status);
      if (status !== 401) {
        expect((res.body["error"] as { details?: unknown }).details, name).toEqual(details);
      }
      for (const word of PRIVATE_WORDS) expect(res.text, name).not.toContain(word);
    }
  });
}

// ===========================================================================

describe("one answer, from the queue to the customer", () => {
  it("is read in the queue with no text, read whole, approved, and received once at the number written from", async () => {
    const { w, id } = await seedCase();
    const reception = await seedPerson(w);

    const queue = await readQueue(w.orgId, reception.caller);
    expect(queue.status, queue.text).toBe(200);
    const lines = queue.body["data"] as Array<Record<string, unknown>>;
    expect(lines.map((line) => line["id"])).toEqual([id]);
    expect(lines[0]).toMatchObject({ kind: "reply", customer: { name: CUSTOMER_NAME } });
    for (const word of [AI_TEXT, CUSTOMER_SAID, CARD_PHONE, WROTE_FROM, "Topazio", "Quartzo"]) {
      expect(queue.text).not.toContain(word);
    }
    expect((await readCount(w.orgId, reception.caller)).body).toMatchObject({ waiting: 1 });

    const before = await detailOf(w.orgId, id, reception.caller);
    expect(before).toMatchObject({ state: "waiting", text: AI_TEXT, send_unconfirmed: false });
    expect(before.conversation.messages.map((m) => [m.from, m.text])).toEqual([
      ["ai", AI_EARLIER],
      ["customer", CUSTOMER_SAID],
    ]);
    expect(before.can).toMatchObject({
      approve: { allowed: true, because: null },
      edit: { allowed: true, because: null },
      run_actions: { allowed: true, because: null },
      reject: { allowed: true, because: null },
    });

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: lastSeenOf(before),
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ id, state: "sent", actions: [], conversation_owner: "ai" });
    // The answer of a write has no text.
    for (const word of PRIVATE_WORDS) expect(res.text).not.toContain(word);

    expect(gateway.delivered.map((m) => [m.to, m.text, m.tenant])).toEqual([
      [WROTE_FROM, AI_TEXT, `tenant_${w.orgId}`],
    ]);
    expect(await statusOf(id)).toBe("done");

    const after = await detailOf(w.orgId, id, reception.caller);
    expect(after).toMatchObject({ state: "sent", decided_by_me: true, send_unconfirmed: false });
    // One clock for the two: the decision's own answer and the read say the same day and time.
    expect([after.decided_at, after.decided_day, after.decided_time]).toEqual([
      res.body["decided_at"],
      res.body["decided_day"],
      res.body["decided_time"],
    ]);
    for (const what of ["approve", "edit", "run_actions", "reject", "take"] as const) {
      expect(after.can[what], what).toEqual({ allowed: false, because: "not_waiting" });
    }
    expect((await readQueue(w.orgId, reception.caller)).body["data"]).toEqual([]);
    expect((await readCount(w.orgId, reception.caller)).body).toMatchObject({ waiting: 0 });

    // Recorded with who approved, by the membership, and with no text.
    const approved = await auditOf(w.orgId, "execution.approved");
    expect(approved.map((e) => [e.actor_type, e.actor_id])).toEqual([
      ["user", reception.membershipId],
    ]);
    const recorded = JSON.stringify(await auditOf(w.orgId));
    for (const word of [...PRIVATE_WORDS, reception.login]) expect(recorded).not.toContain(word);
  });

  it("edited: the customer receives the person's text, and the record says edited without it", async () => {
    const { w, id } = await seedCase();
    const reception = await seedPerson(w);
    const before = await detailOf(w.orgId, id, reception.caller);

    const res = await decide(w.orgId, id, "edit", reception.caller, {
      last_seen_message_id: lastSeenOf(before),
      text: EDITED,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ state: "sent" });
    expect(res.text).not.toContain("Ametista");
    expect(receivedAt(WROTE_FROM)).toEqual([EDITED]);

    const after = await detailOf(w.orgId, id, reception.caller);
    expect(after).toMatchObject({ state: "sent", text: EDITED, decided_by_me: true });
    const edited = await auditOf(w.orgId, "execution.edited");
    expect(edited).toHaveLength(1);
    expect(edited[0]!.after_json).toMatchObject({ edited: true, outcome: "sent" });
    expect(JSON.stringify(await auditOf(w.orgId))).not.toContain("Ametista");
  });

  it("edited, the message is its writer's in both areas and to the AI; approved as it was, the AI's", async () => {
    const w = await newWorld();
    const helena = await seedPerson(w, "operator", "Helena Synthetic Prado");
    const rui = await seedPerson(w, "operator", "Rui Synthetic Lemos");
    const one = await seedCase({ world: w });
    const partner = await partnerOwning(w.orgId);
    const theirs = await personOf(partner, w.orgId, "operator", ["approvals", "conversations"]);

    /** The last message of the conversation, as each area shows it to a reader. */
    const shownTo = async (id: string, conversationId: string, caller: Caller) => {
      const beside = (await detailOf(w.orgId, id, caller)).conversation.messages.at(-1)!;
      const res = await ask(
        "GET",
        `/api/v1/organizations/${w.orgId}/conversations/${conversationId}`,
        caller,
      );
      expect(res.status, res.text).toBe(200);
      expect((res.body["messages"] as unknown[]).at(-1)).toEqual(beside);
      return [beside.from, beside.person_name, beside.by_me, beside.text];
    };
    const { buildDispatchMessages } = await import("@/modules/orchestration/repository.js");
    const toTheAi = async (talk: Talk) =>
      (await buildDispatchMessages(talk.conversationKey, talk.conversationId))
        .slice(-2)
        .map((m) => [m.role, m.content]);

    const edited = await decide(w.orgId, one.id, "edit", helena.caller, {
      last_seen_message_id: one.seen,
      text: EDITED,
    });
    expect(edited.status, edited.text).toBe(200);
    const conversation = one.talk.conversationId;
    expect(await shownTo(one.id, conversation, helena.caller)).toEqual([
      "person",
      "Helena",
      true,
      EDITED,
    ]);
    expect(await shownTo(one.id, conversation, rui.caller)).toEqual([
      "person",
      "Helena",
      false,
      EDITED,
    ]);
    expect(await toTheAi(one.talk)).toEqual([
      [
        "system",
        "The next message was written by a person of the human team, not by the AI assistant.",
      ],
      ["assistant", EDITED],
    ]);

    const two = await seedCase({ world: w });
    const approved = await decide(w.orgId, two.id, "approve", helena.caller, {
      last_seen_message_id: two.seen,
    });
    expect(approved.status, approved.text).toBe(200);
    expect(await shownTo(two.id, two.talk.conversationId, helena.caller)).toEqual([
      "ai",
      null,
      false,
      AI_TEXT,
    ]);
    expect(await toTheAi(two.talk)).toEqual([
      ["user", CUSTOMER_SAID],
      ["assistant", AI_TEXT],
    ]);

    // A partner's person is a member like any other.
    const three = await seedCase({ world: w });
    const byTheirs = await decide(w.orgId, three.id, "edit", theirs.caller, {
      last_seen_message_id: three.seen,
      text: EDITED,
    });
    expect(byTheirs.status, byTheirs.text).toBe(200);
    expect(await shownTo(three.id, three.talk.conversationId, theirs.caller)).toEqual([
      "person",
      "Test",
      true,
      EDITED,
    ]);
  });

  it("rejected: nothing reaches the customer, and the detail goes to the record only", async () => {
    const { w, talk, id } = await seedCase();
    const reception = await seedPerson(w);
    const before = await detailOf(w.orgId, id, reception.caller);

    const res = await decide(w.orgId, id, "reject", reception.caller, {
      last_seen_message_id: lastSeenOf(before),
      reason_code: "wrong_tone",
      reason_text: REJECT_DETAIL,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ id, state: "rejected", next: "none", conversation_owner: "ai" });
    expect(res.text).not.toContain("Opala");
    expect(gateway.calls).toEqual([]);

    const after = await detailOf(w.orgId, id, reception.caller);
    expect(after).toMatchObject({ state: "rejected", decided_by_me: true });
    expect(JSON.stringify(after)).not.toContain("Opala");
    expect(await ownerOf(talk)).toBe("ai");
    const rejected = await auditOf(w.orgId, "execution.rejected");
    expect(rejected.map((e) => [e.actor_id, e.reason_text, e.after_json?.["reason_code"]])).toEqual(
      [[reception.membershipId, REJECT_DETAIL, "wrong_tone"]],
    );
  });

  it("an answer that books: the read says what approving does, and approving books and sends", async () => {
    const w = await newWorld();
    const reception = await seedPerson(w);
    const { id } = await seedCase({ world: w, proposals: [createFor(w, day(3), "10:00")] });

    const before = await detailOf(w.orgId, id, reception.caller);
    expect(before.kind).toBe("agenda");
    expect(before.actions).toMatchObject([
      { type: "book", runnable: true, date: day(3), start_time: "10:00", outcome: null },
    ]);
    // What the AI wrote in its proposal never leaves.
    expect(JSON.stringify(before)).not.toContain("params");

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: lastSeenOf(before),
    });
    expect(res.status, res.text).toBe(200);
    const booked = await appointmentsOf(w.orgId);
    expect(booked).toHaveLength(1);
    expect(res.body["actions"]).toEqual([
      { type: "book", outcome: "done", appointment_id: booked[0]!.id },
    ]);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
  });

  it("a slot somebody took: nothing is booked for this answer, nothing is sent, and it keeps waiting", async () => {
    const w = await newWorld();
    const reception = await seedPerson(w);
    const first = await seedCase({ world: w, proposals: [createFor(w, day(4), "11:00")] });
    const second = await seedCase({ world: w, proposals: [createFor(w, day(4), "11:00")] });

    const one = await detailOf(w.orgId, first.id, reception.caller);
    expect(
      (
        await decide(w.orgId, first.id, "approve", reception.caller, {
          last_seen_message_id: lastSeenOf(one),
        })
      ).status,
    ).toBe(200);

    const two = await detailOf(w.orgId, second.id, reception.caller);
    const res = await decide(w.orgId, second.id, "approve", reception.caller, {
      last_seen_message_id: lastSeenOf(two),
    });
    expect(res.status, res.text).toBe(409);
    expect(refusalOf(res)).toEqual({
      code: "APPROVAL_ACTION_FAILED",
      details: { approval_id: second.id, action: "book", reason: "slot_taken", partial: false },
    });
    expect(await appointmentsOf(w.orgId)).toHaveLength(1);
    expect(gateway.delivered).toHaveLength(1);
    expect(await statusOf(second.id)).toBe("waiting_approval");

    // Sent without booking, on purpose: nothing more is booked.
    const skipped = await decide(w.orgId, second.id, "edit", reception.caller, {
      last_seen_message_id: lastSeenOf(two),
      text: EDITED,
      actions: "skip",
    });
    expect(skipped.status, skipped.text).toBe(200);
    expect(skipped.body["actions"]).toEqual([
      { type: "book", outcome: "skipped", appointment_id: null },
    ]);
    expect(await appointmentsOf(w.orgId)).toHaveLength(1);
  });
});

describe("the number a person reads is the number that receives", () => {
  interface Known {
    /** The conversation's own channel: whose it is, and its number. */
    own?: { phone: string | null; of?: "another customer" };
    /** The customer's other channels, the oldest first. */
    others?: Array<{ provider: "whatsapp" | "instagram"; phone: string | null; primary: boolean }>;
    card: string | null;
  }
  const CASES: Array<[name: string, known: Known, receives: string | null]> = [
    [
      "the one written from, whatever the card says",
      { own: { phone: "+5500000001111" }, card: "+5500000009999" },
      "+5500000001111",
    ],
    [
      "a blank one is none: the primary channel's",
      {
        own: { phone: "  " },
        others: [{ provider: "whatsapp", phone: "+5500000002222", primary: true }],
        card: "+5500000009999",
      },
      "+5500000002222",
    ],
    [
      "of several primary ones, the oldest with a number",
      {
        others: [
          { provider: "whatsapp", phone: null, primary: true },
          { provider: "whatsapp", phone: "+5500000003333", primary: true },
          { provider: "whatsapp", phone: "+5500000004444", primary: true },
        ],
        card: "+5500000009999",
      },
      "+5500000003333",
    ],
    [
      "never another provider's, nor one that is not primary: the card's",
      {
        others: [
          { provider: "instagram", phone: "+5500000005555", primary: true },
          { provider: "whatsapp", phone: "+5500000006666", primary: false },
        ],
        card: "+5500000009999",
      },
      "+5500000009999",
    ],
    [
      "never another customer's, though the conversation names it",
      { own: { phone: "+5500000007777", of: "another customer" }, card: "+5500000009999" },
      "+5500000009999",
    ],
    ["none at all", { card: " " }, null],
  ];

  it.each(CASES)("%s", async (_name, known, receives) => {
    const w = await newWorld();
    const reception = await seedPerson(w);
    const { id, talk, seen } = await seedCase({ world: w, number: "none" });
    await pool.query(`UPDATE customers SET primary_phone = $2 WHERE id = $1`, [
      talk.customerId,
      known.card,
    ]);
    const addChannel = async (
      customerId: string,
      provider: string,
      phone: string | null,
      primary: boolean,
      age: number,
    ) => {
      const channelId = newId();
      await pool.query(
        `INSERT INTO customer_channels
           (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary,
            created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() - make_interval(hours => $8))`,
        [channelId, w.orgId, customerId, provider, `contact_${channelId}`, phone, primary, age],
      );
      return channelId;
    };
    for (const [n, other] of (known.others ?? []).entries()) {
      await addChannel(talk.customerId, other.provider, other.phone, other.primary, 100 - n);
    }
    if (known.own) {
      const whose = known.own.of
        ? (await seedTalk(w, { number: "none" })).customerId
        : talk.customerId;
      const own = await addChannel(whose, "whatsapp", known.own.phone, false, 1);
      await pool.query(`UPDATE conversations SET customer_channel_id = $2 WHERE id = $1`, [
        talk.conversationId,
        own,
      ]);
    }

    const tail = receives === null ? null : receives.slice(-4);
    const line = (
      (await readQueue(w.orgId, reception.caller)).body["data"] as Array<{
        customer: { phone_tail: string | null };
      }>
    )[0]!;
    const answer = await readAnswer(w.orgId, id, reception.caller);
    const conversation = await ask(
      "GET",
      `/api/v1/organizations/${w.orgId}/conversations/${talk.conversationId}`,
      reception.caller,
    );
    expect(conversation.status, conversation.text).toBe(200);
    expect(line.customer.phone_tail).toBe(tail);
    for (const read of [answer, conversation]) {
      expect((read.body["customer"] as { phone_tail: string | null }).phone_tail).toBe(tail);
    }

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    if (receives === null) {
      expect(refusalOf(res).details).toMatchObject({ reason: "no_recipient" });
      expect((answer.body as unknown as Detail).can.approve.because).toBe("no_recipient");
      expect(gateway.calls).toEqual([]);
    } else {
      expect(res.status, res.text).toBe(200);
      expect(gateway.delivered.map((m) => m.to)).toEqual([receives]);
    }
  });
});

describe("two people, and the same press twice", () => {
  it("two approvals at the same instant on the new lines are one decision: one message, one 409", async () => {
    const { w, id, seen } = await seedCase();
    const first = await seedPerson(w);
    const second = await seedPerson(w);
    const hold = held();
    script(hold.step);

    const a = decide(w.orgId, id, "approve", first.caller, { last_seen_message_id: seen });
    await hold.entered; // the first is inside the gateway, holding the answer
    const b = await decide(w.orgId, id, "approve", second.caller, { last_seen_message_id: seen });
    expect(b.status, b.text).toBe(409);
    expect(refusalOf(b)).toEqual({
      code: "APPROVAL_BEING_DECIDED",
      details: { approval_id: id },
    });
    // The reject of a third is told the same, and discards nothing.
    const c = await decide(w.orgId, id, "reject", second.caller, {
      last_seen_message_id: seen,
      reason_code: "other",
    });
    expect(refusalOf(c).code).toBe("APPROVAL_BEING_DECIDED");
    expect(gateway.calls).toHaveLength(1);

    hold.open();
    const done = await a;
    expect(done.status, done.text).toBe(200);
    expect(gateway.delivered).toHaveLength(1);

    // The one that lost reads what happened, and it was not theirs.
    const again = await decide(w.orgId, id, "approve", second.caller, {
      last_seen_message_id: seen,
    });
    expect(refusalOf(again)).toEqual({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: id, state: "sent" },
    });
    expect((await detailOf(w.orgId, id, second.caller)).decided_by_me).toBe(false);
    expect((await detailOf(w.orgId, id, first.caller)).decided_by_me).toBe(true);
    expect(gateway.calls).toHaveLength(1);
  });

  it("eight people pressing at once, approving, editing and rejecting, end in one decision", async () => {
    const { w, id, seen } = await seedCase();
    const people = await Promise.all(Array.from({ length: 8 }, () => seedPerson(w)));

    const results = await Promise.all(
      people.map((person, n) =>
        n % 4 === 3
          ? decide(w.orgId, id, "reject", person.caller, {
              last_seen_message_id: seen,
              reason_code: "other",
            })
          : n % 4 === 2
            ? decide(w.orgId, id, "edit", person.caller, {
                last_seen_message_id: seen,
                text: EDITED,
              })
            : decide(w.orgId, id, "approve", person.caller, { last_seen_message_id: seen }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((r) => r.status !== 200)) {
      // Told at once that another decides, that it is decided, or to try again in a moment.
      expect([409, 429], r.text).toContain(r.status);
      if (r.status === 409) {
        expect(["APPROVAL_BEING_DECIDED", "APPROVAL_NOT_WAITING"]).toContain(refusalOf(r).code);
      }
    }
    const status = await statusOf(id);
    expect(gateway.delivered).toHaveLength(status === "done" ? 1 : 0);
    expect(["done", "rejected"]).toContain(status);
    const decisions = (await auditOf(w.orgId)).filter((e) =>
      ["execution.approved", "execution.edited", "execution.rejected"].includes(e.action),
    );
    expect(decisions).toHaveLength(1);
  });

  it("the same Idempotency-Key twice answers the same and sends once", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    const key = `key-${newId()}`;

    const first = await decide(
      w.orgId,
      id,
      "approve",
      reception.caller,
      { last_seen_message_id: seen },
      key,
    );
    const second = await decide(
      w.orgId,
      id,
      "approve",
      reception.caller,
      { last_seen_message_id: seen },
      key,
    );
    expect(first.status, first.text).toBe(200);
    expect(second.status, second.text).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(gateway.calls).toHaveLength(1);
    expect(await auditOf(w.orgId, "execution.approved")).toHaveLength(1);

    // The key is of that answer's own line: on another answer it repeats nothing.
    const other = await seedCase({ world: w });
    const elsewhere = await decide(
      w.orgId,
      other.id,
      "approve",
      reception.caller,
      { last_seen_message_id: other.seen },
      key,
    );
    expect(elsewhere.status, elsewhere.text).toBe(200);
    expect(elsewhere.body["id"]).toBe(other.id);
    expect(gateway.delivered).toHaveLength(2);

    // And a decision without a key is not taken.
    const third = await seedCase({ world: w });
    const without = await decide(
      w.orgId,
      third.id,
      "approve",
      reception.caller,
      { last_seen_message_id: third.seen },
      null,
    );
    expect(without.status, without.text).toBe(400);
    expect(await statusOf(third.id)).toBe("waiting_approval");
    expect(gateway.delivered).toHaveLength(2);
  });

  it("the same key sent twice at the same instant still sends once", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    const key = `key-${newId()}`;
    const body = { last_seen_message_id: seen };

    const [a, b] = await Promise.all([
      decide(w.orgId, id, "approve", reception.caller, body, key),
      decide(w.orgId, id, "approve", reception.caller, body, key),
    ]);
    expect([a.status, b.status].filter((status) => status === 200).length).toBeGreaterThan(0);
    for (const r of [a, b]) expect([200, 409], r.text).toContain(r.status);
    expect(gateway.delivered).toHaveLength(1);
    expect(await auditOf(w.orgId, "execution.approved")).toHaveLength(1);
  });
});

describe("the connections a decision holds", () => {
  /** The most connections of the server's pool lent at once while `work` runs. */
  async function peakDuring<T>(work: () => Promise<T>): Promise<{ peak: number; result: T }> {
    const lent = database.getPool();
    let peak = 0;
    const count = () => (peak = Math.max(peak, lent.totalCount - lent.idleCount));
    lent.on("acquire", count);
    try {
      return { result: await work(), peak };
    } finally {
      lent.off("acquire", count);
    }
  }

  it("a rejection holds one, and a sending at most two, also when it books", async () => {
    const w = await newWorld();
    const reception = await seedPerson(w);
    const discarded = await seedCase({ world: w });
    const rejection = await peakDuring(() =>
      decide(w.orgId, discarded.id, "reject", reception.caller, {
        last_seen_message_id: discarded.seen,
        reason_code: "other",
      }),
    );
    expect(rejection.result.status, rejection.result.text).toBe(200);
    expect(rejection.peak).toBe(1);

    const booked = await seedCase({ world: w, proposals: [createFor(w, day(5), "09:00")] });
    const sending = await peakDuring(() =>
      decide(w.orgId, booked.id, "approve", reception.caller, {
        last_seen_message_id: booked.seen,
      }),
    );
    expect(sending.result.status, sending.result.text).toBe(200);
    expect(await appointmentsOf(w.orgId)).toHaveLength(1);
    expect(sending.peak).toBe(2);
  });

  it("with six answers held by a slow gateway, thirty more are rejected at once and the queue is read", async () => {
    const w = await newWorld();
    const reception = await seedPerson(w);
    const sending = [];
    for (let n = 0; n < 6; n++) sending.push(await seedCase({ world: w }));
    const discarded = [];
    for (let n = 0; n < 30; n++) discarded.push(await seedCase({ world: w }));

    const holds = sending.map(() => held());
    script(...holds.map((hold) => hold.step));
    const running = sending.map((answer) =>
      decide(w.orgId, answer.id, "approve", reception.caller, {
        last_seen_message_id: answer.seen,
      }),
    );
    await Promise.all(holds.map((hold) => hold.entered));

    const started = Date.now();
    const [queue, ...rejections] = await Promise.all([
      readQueue(w.orgId, reception.caller),
      ...discarded.map((answer) =>
        decide(w.orgId, answer.id, "reject", reception.caller, {
          last_seen_message_id: answer.seen,
          reason_code: "other",
        }),
      ),
    ]);
    const took = Date.now() - started;
    holds.forEach((hold) => hold.open());
    const sent = await Promise.all(running);

    expect(queue.status, queue.text).toBe(200);
    expect(rejections.map((r) => r.status)).toEqual(discarded.map(() => 200));
    // Nobody waited for a connection until the pool gave up (ten seconds).
    expect(took).toBeLessThan(8_000);
    expect(sent.map((r) => r.status)).toEqual(sending.map(() => 200));
    expect(gateway.delivered).toHaveLength(6);
  });
});

describe("what changed between the read and the press", () => {
  it("the customer wrote: the press is refused, the read shows it, and the person decides again", async () => {
    const { w, talk, id } = await seedCase();
    const reception = await seedPerson(w);
    const shown = await detailOf(w.orgId, id, reception.caller);
    expect(shown.customer_wrote_after).toBe(false);

    const newer = await say(talk, "customer", CUSTOMER_SAID_AGAIN);

    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["reject", { reason_code: "other" }],
    ] as const) {
      const res = await decide(w.orgId, id, what, reception.caller, {
        last_seen_message_id: lastSeenOf(shown),
        ...body,
      });
      expect(res.status, `${what}: ${res.text}`).toBe(409);
      expect(refusalOf(res), what).toEqual({
        code: "APPROVAL_CONVERSATION_MOVED",
        details: { approval_id: id, conversation_id: talk.conversationId, newer_messages: 1 },
      });
    }
    expect(gateway.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");

    const again = await detailOf(w.orgId, id, reception.caller);
    expect(again.customer_wrote_after).toBe(true);
    expect(lastSeenOf(again)).toBe(newer);
    expect(again.can.approve.allowed).toBe(true);

    // Sent anyway, by somebody who saw the new message.
    const sent = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: newer,
    });
    expect(sent.status, sent.text).toBe(200);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
  });

  it("a message that is not of this conversation is nobody's last seen", async () => {
    const { w, id } = await seedCase();
    const other = await seedCase({ world: w });
    const reception = await seedPerson(w);
    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: other.seen,
    });
    expect(res.status, res.text).toBe(400);
    expect(gateway.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("it expired with the screen open: nothing is sent, and the read says expired", async () => {
    const { w, id } = await seedCase();
    const reception = await seedPerson(w);
    const shown = await detailOf(w.orgId, id, reception.caller);
    expect(shown.state).toBe("waiting");

    // Its hour passes; the periodic sweep has not reached it.
    await pool.query(
      `UPDATE executions SET completed_at = now() - interval '24 hours 1 second' WHERE id = $1`,
      [id],
    );

    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["reject", { reason_code: "other" }],
    ] as const) {
      const res = await decide(w.orgId, id, what, reception.caller, {
        last_seen_message_id: lastSeenOf(shown),
        ...body,
      });
      expect(refusalOf(res), `${what}: ${res.text}`).toEqual({
        code: "APPROVAL_NOT_WAITING",
        details: { approval_id: id, state: "expired" },
      });
    }
    expect(gateway.calls).toEqual([]);
    const after = await detailOf(w.orgId, id, reception.caller);
    expect(after.state).toBe("expired");
    expect(after.can.reject).toEqual({ allowed: false, because: "not_waiting" });
    expect((await readQueue(w.orgId, reception.caller)).body["data"]).toEqual([]);
  });

  it("the team took the conversation: the answer can only be taken out of the queue", async () => {
    const { w, talk, id } = await seedCase();
    const reception = await seedPerson(w);
    const shown = await detailOf(w.orgId, id, reception.caller);
    await pool.query(
      `UPDATE conversations SET current_owner_type = 'queue', status = 'waiting_human' WHERE id = $1`,
      [talk.conversationId],
    );

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: lastSeenOf(shown),
    });
    expect(refusalOf(res)).toEqual({
      code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
      details: { approval_id: id, conversation_id: talk.conversationId, owner: "queue" },
    });
    const now = await detailOf(w.orgId, id, reception.caller);
    expect(now.can.approve).toEqual({ allowed: false, because: "conversation_with_people" });
    expect(now.can.reject).toEqual({ allowed: true, because: null });

    const out = await decide(w.orgId, id, "reject", reception.caller, {
      last_seen_message_id: lastSeenOf(now),
      reason_code: "conversation_with_people",
    });
    expect(out.status, out.text).toBe(200);
    expect(out.body).toMatchObject({ state: "rejected", conversation_owner: "queue" });
    expect(gateway.calls).toEqual([]);
  });
});

describe("a gateway that does not behave", () => {
  it("silent: nothing is recorded as sent, the person is told it is not known, and a press in the doubt sends nothing", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    script(silent);

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(res.status, res.text).toBe(502);
    const first = refusalOf(res);
    expect(first.code).toBe("UPSTREAM_UNAVAILABLE");
    // No word came from the gateway: the message may have left.
    expect(first.details).toMatchObject({ send_unconfirmed: true });
    expect(first.details["retry_after_seconds"]).toBeGreaterThan(0);
    expect(Number(res.retryAfter)).toBe(first.details["retry_after_seconds"]);
    expect(await statusOf(id)).toBe("waiting_approval");
    expect(gateway.calls).toHaveLength(1);

    // The read says so, and offers nothing while the try may still be running.
    const inDoubt = await detailOf(w.orgId, id, reception.caller);
    expect(inDoubt).toMatchObject({ state: "waiting", send_unconfirmed: true });
    for (const what of ["approve", "edit", "reject"] as const) {
      expect(inDoubt.can[what], what).toEqual({ allowed: false, because: "being_sent" });
    }
    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["reject", { reason_code: "other" }],
    ] as const) {
      const pressed = await decide(w.orgId, id, what, reception.caller, {
        last_seen_message_id: seen,
        ...body,
      });
      expect(pressed.status, `${what}: ${pressed.text}`).toBe(409);
      expect(refusalOf(pressed).code, what).toBe("APPROVAL_BEING_DECIDED");
      expect(refusalOf(pressed).details["retry_after_seconds"], what).toBeGreaterThan(0);
    }
    expect(gateway.calls).toHaveLength(1);

    // Once the gateway cannot still be running it, a press sends, with the same key.
    await ageTheTries(id);
    const later = await detailOf(w.orgId, id, reception.caller);
    expect(later).toMatchObject({ state: "waiting", send_unconfirmed: true });
    expect(later.can.approve).toEqual({ allowed: true, because: null });
    const sent = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(sent.status, sent.text).toBe(200);
    expect(gateway.calls.map((call) => call.key)).toEqual([`delivery:${id}`, `delivery:${id}`]);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect(await detailOf(w.orgId, id, reception.caller)).toMatchObject({
      state: "sent",
      send_unconfirmed: false,
    });
  });

  it("slow, longer than the server waits: the message leaves late, and the second press does not send it again", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    script(slow(GATEWAY_LIMIT_MS + 900));

    const started = Date.now();
    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(res.status, res.text).toBe(502);
    expect(refusalOf(res).details).toMatchObject({ send_unconfirmed: true });
    // One try a press: the server did not try again by itself after its own limit.
    expect(Date.now() - started).toBeLessThan(GATEWAY_LIMIT_MS + 800);
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.delivered).toHaveLength(0);

    // A press while the gateway still works is held, and reaches no gateway.
    const pressed = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(refusalOf(pressed).code).toBe("APPROVAL_BEING_DECIDED");
    expect(gateway.calls).toHaveLength(1);

    await gatewayAtRest(); // the gateway delivers it, late
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect(await statusOf(id)).toBe("waiting_approval");

    await ageTheTries(id);
    const again = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.status, again.text).toBe(200);
    expect(again.body).toMatchObject({ state: "sent" });
    // The gateway knew the key: it answered what it had answered, and delivered nothing more.
    expect(gateway.calls).toHaveLength(2);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
  });

  it("dies after it took the message: the second press finds it delivered and sends nothing", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    script(diesAfterTaking);

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(res.status, res.text).toBe(502);
    expect(refusalOf(res).details).toMatchObject({ send_unconfirmed: true });
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect(await statusOf(id)).toBe("waiting_approval");

    await ageTheTries(id);
    const again = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.status, again.text).toBe(200);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect(await auditOf(w.orgId, "execution.approved")).toHaveLength(1);
  });

  it("a second sending by who was not told is refused before anything is done, and goes once told", async () => {
    const w = await newWorld();
    const { id, seen, talk } = await seedCase({
      world: w,
      proposals: [createFor(w, day(3), "10:00")],
    });
    const helena = await seedPerson(w);
    const rui = await seedPerson(w);
    // Rui opens the answer before Helena sends it: his window knows of no doubt.
    expect((await detailOf(w.orgId, id, rui.caller)).send_unconfirmed).toBe(false);
    script(refuses("META_UNAVAILABLE", 503));
    const first = await decide(w.orgId, id, "edit", helena.caller, {
      last_seen_message_id: seen,
      text: EDITED,
      actions: "skip",
    });
    expect(first.status, first.text).toBe(502);
    expect(gateway.calls).toHaveLength(1);

    const before = JSON.stringify([await answerRow(id), await auditOf(w.orgId)]);
    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["edit", { text: EDITED, actions: "skip" }],
      ["approve", { send_unconfirmed_seen: false }],
    ] as const) {
      const blind = await decide(w.orgId, id, what, rui.caller, {
        last_seen_message_id: seen,
        ...body,
      });
      expect(blind.status, blind.text).toBe(409);
      expect(refusalOf(blind)).toEqual({
        code: "APPROVAL_SEND_UNCONFIRMED",
        details: { approval_id: id },
      });
    }
    // Nothing was booked, sent, tried or written.
    expect(gateway.calls).toHaveLength(1);
    expect(await appointmentsOf(w.orgId)).toEqual([]);
    expect(JSON.stringify([await answerRow(id), await auditOf(w.orgId)])).toBe(before);

    // Reading it again tells him, and then he may.
    expect((await detailOf(w.orgId, id, rui.caller)).send_unconfirmed).toBe(true);
    const told = await decide(w.orgId, id, "edit", rui.caller, {
      last_seen_message_id: seen,
      text: EDITED,
      actions: "skip",
      send_unconfirmed_seen: true,
    });
    expect(told.status, told.text).toBe(200);
    expect(told.body).toMatchObject({ state: "sent", send_unconfirmed: false });
    expect(await ownerOf(talk)).toBe("ai");
  });

  it("refused by the channel after a try nobody can tell: over, and still nobody says that nothing arrived", async () => {
    const { w, id, seen, talk } = await seedCase();
    const reception = await seedPerson(w, "operator");
    // The channel took it, and the gateway could not tell.
    script(refuses("META_UNAVAILABLE", 503));
    await decide(w.orgId, id, "approve", reception.caller, { last_seen_message_id: seen });
    // The queue marks it, for who has not opened it.
    const queued = (await readQueue(w.orgId, reception.caller)).body["data"];
    expect(queued).toMatchObject([{ id, send_unconfirmed: true }]);

    script(refuses());
    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ state: "not_delivered", send_unconfirmed: true });
    expect(await detailOf(w.orgId, id, reception.caller)).toMatchObject({
      state: "not_delivered",
      send_unconfirmed: true,
    });
    // The team has the conversation because nobody knows, which is what the list says.
    expect(await ownerOf(talk)).toBe("queue");
    const waiting = await ask(
      "GET",
      `/api/v1/organizations/${w.orgId}/conversations/waiting`,
      reception.caller,
    );
    expect(waiting.body["data"]).toMatchObject([
      { id: talk.conversationId, why: "send_unconfirmed" },
    ]);
  });

  it("answers 422, the key was used with another text: it was delivered before, and is recorded as sent", async () => {
    const { w, talk, id, seen } = await seedCase();
    const first = await seedPerson(w);
    const second = await seedPerson(w);
    script(diesAfterTaking);
    expect(
      (await decide(w.orgId, id, "approve", first.caller, { last_seen_message_id: seen })).status,
    ).toBe(502);
    await ageTheTries(id);

    // Somebody else edits it: the gateway holds the key with the text that left.
    const res = await decide(w.orgId, id, "edit", second.caller, {
      last_seen_message_id: seen,
      text: EDITED,
      send_unconfirmed_seen: true,
    });
    expect(res.status, res.text).toBe(409);
    expect(refusalOf(res)).toEqual({
      code: "APPROVAL_NOT_WAITING",
      details: { approval_id: id, state: "sent" },
    });
    // The customer has the first text, once; the edit never left.
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect(await statusOf(id)).toBe("done");
    expect(await ownerOf(talk)).toBe("ai");
    // Sent by who had asked for the try that left, not by who pressed last.
    expect((await detailOf(w.orgId, id, first.caller)).decided_by_me).toBe(true);
    expect((await detailOf(w.orgId, id, second.caller)).decided_by_me).toBe(false);
  });

  it("refusing: the answer ends as not delivered and the conversation waits for a person", async () => {
    const { w, talk, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    const before = (await readCount(w.orgId, reception.caller)).body;
    expect(before).toMatchObject({ waiting: 1, conversations_waiting_person: 0 });
    script(refuses());

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ state: "not_delivered", conversation_owner: "queue" });
    expect(gateway.delivered).toEqual([]);
    expect(await ownerOf(talk)).toBe("queue");
    expect((await readCount(w.orgId, reception.caller)).body).toMatchObject({
      waiting: 0,
      conversations_waiting_person: 1,
    });
    // One try, refused: the customer has nothing, and that is known.
    expect(res.body).toMatchObject({ send_unconfirmed: false });
    expect(await detailOf(w.orgId, id, reception.caller)).toMatchObject({
      state: "not_delivered",
      send_unconfirmed: false,
      decided_by_me: true,
    });
    // Over: another press sends nothing.
    const again = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(refusalOf(again).details).toMatchObject({ state: "not_delivered" });
    expect(gateway.calls).toHaveLength(1);
  });

  it("says that the channel did not answer it (503): it may have left, nothing is held, and the next press sends", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    script(refuses("META_UNAVAILABLE", 503));

    const res = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
    });
    expect(res.status, res.text).toBe(502);
    // The gateway is done with it, so there is nothing to wait for; the channel may have taken it.
    expect(refusalOf(res).details).toEqual({ send_unconfirmed: true });
    const now = await detailOf(w.orgId, id, reception.caller);
    expect(now).toMatchObject({ state: "waiting", send_unconfirmed: true });
    expect(now.can.approve).toEqual({ allowed: true, because: null });

    const again = await decide(w.orgId, id, "approve", reception.caller, {
      last_seen_message_id: seen,
      send_unconfirmed_seen: true,
    });
    expect(again.status, again.text).toBe(200);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    expect((await detailOf(w.orgId, id, reception.caller)).send_unconfirmed).toBe(false);
  });

  it(
    "says to come back later (429), every time: nothing was sent, and the person is told no doubt",
    { timeout: 60_000 },
    async () => {
      const { w, id, seen } = await seedCase();
      const reception = await seedPerson(w);
      const busy = refuses("RATE_LIMITED", 429);
      script(busy, busy, busy, busy);

      const res = await decide(w.orgId, id, "approve", reception.caller, {
        last_seen_message_id: seen,
      });
      expect(res.status, res.text).toBe(502);
      expect(refusalOf(res).details).toEqual({});
      // The one failure the server tries again by itself.
      expect(gateway.calls).toHaveLength(4);
      const now = await detailOf(w.orgId, id, reception.caller);
      expect(now).toMatchObject({ state: "waiting", send_unconfirmed: false });
      expect(now.can.approve).toEqual({ allowed: true, because: null });
      expect(gateway.delivered).toEqual([]);
    },
  );

  it("rejecting after a try with no known end says so in the record, and the read goes on saying it", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    script(diesAfterTaking);
    await decide(w.orgId, id, "approve", reception.caller, { last_seen_message_id: seen });
    await ageTheTries(id);

    const out = await decide(w.orgId, id, "reject", reception.caller, {
      last_seen_message_id: seen,
      reason_code: "other",
    });
    expect(out.status, out.text).toBe(200);
    const rejected = await auditOf(w.orgId, "execution.rejected");
    expect(rejected[0]!.after_json).toMatchObject({ send_unconfirmed: true });
    // The customer may have it: whoever opens the rejected answer is told.
    expect(await detailOf(w.orgId, id, reception.caller)).toMatchObject({
      state: "rejected",
      send_unconfirmed: true,
    });
  });
});

describe("who reads and decides nothing", () => {
  it("a professional: refused on every route, before anything of an answer is read", async () => {
    const { w, id, seen } = await seedCase();
    const professional = await seedPerson(w, "professional_viewer");
    await expectRefusedEverywhere(w.orgId, id, seen, professional.caller, 403, {
      required_role: "operator",
    });
    expect(gateway.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("another business: its people are refused, and its ids answer as ones that do not exist", async () => {
    const { w, id, seen } = await seedCase();
    const other = await newWorld();
    const stranger = await seedPerson(other, "owner");

    // In the path of the business that has the answer, the stranger is nobody.
    for (const [name, call] of everyRoute(w.orgId, id, seen, asLogin(w.orgId, stranger.login))) {
      const res = await call();
      expect(res.status, `${name}: ${res.text}`).toBe(403);
      for (const word of PRIVATE_WORDS) expect(res.text, name).not.toContain(word);
    }
    // In its own business, the answer's id is one that does not exist.
    const unknown = newId();
    for (const [what, body] of [
      ["approve", {}],
      ["edit", { text: EDITED }],
      ["reject", { reason_code: "other" }],
    ] as const) {
      const theirs = await decide(other.orgId, id, what, stranger.caller, {
        last_seen_message_id: seen,
        ...body,
      });
      const nobodys = await decide(other.orgId, unknown, what, stranger.caller, {
        last_seen_message_id: seen,
        ...body,
      });
      expect(theirs.status, `${what}: ${theirs.text}`).toBe(404);
      expect(nobodys.status, what).toBe(404);
      expect(theirs.text.replaceAll(id, "?").replace(/"request_id":"[^"]*"/, "")).toBe(
        nobodys.text.replaceAll(unknown, "?").replace(/"request_id":"[^"]*"/, ""),
      );
    }
    const read = await readAnswer(other.orgId, id, stranger.caller);
    expect(read.status).toBe(404);
    expect((await readQueue(other.orgId, stranger.caller)).body["data"]).toEqual([]);
    expect(gateway.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("a partner's key: refused on every route before anything is read, and another partner's finds no organization", async () => {
    const { w, id, seen } = await seedCase();
    const partner = await partnerOwning(w.orgId);
    await expectRefusedEverywhere(w.orgId, id, seen, bearer(partner.key), 403, {
      reason: "person_required",
    });

    const outsider = await partnerOwning();
    for (const [name, call] of everyRoute(w.orgId, id, seen, bearer(outsider.key))) {
      const res = await call();
      expect(res.status, `${name}: ${res.text}`).toBe(404);
    }
    expect(gateway.calls).toEqual([]);
    expect(await statusOf(id)).toBe("waiting_approval");
  });

  it("a partner's person: with the area reads and decides as a person; without it, or as a professional, nothing", async () => {
    const w = await newWorld();
    const partner = await partnerOwning(w.orgId);
    const { id, seen } = await seedCase({ world: w });

    const without = await personOf(partner, w.orgId, "operator", ["faq"]);
    await expectRefusedEverywhere(w.orgId, id, seen, without.caller, 403, { module: "approvals" });

    const professional = await personOf(partner, w.orgId, "professional_viewer", ["approvals"]);
    for (const [name, call] of everyRoute(w.orgId, id, seen, professional.caller)) {
      const res = await call();
      expect(res.status, `${name}: ${res.text}`).toBe(403);
      for (const word of PRIVATE_WORDS) expect(res.text, name).not.toContain(word);
    }
    expect(gateway.calls).toEqual([]);

    const withArea = await personOf(partner, w.orgId, "operator", ["approvals"]);
    const shown = await detailOf(w.orgId, id, withArea.caller);
    expect(shown.can.approve.allowed).toBe(true);
    // The person was given the approvals only: taking a conversation asks the other area.
    expect(shown.can.take).toEqual({ allowed: false, because: "module_missing" });
    const taken = await decide(w.orgId, id, "reject", withArea.caller, {
      last_seen_message_id: lastSeenOf(shown),
      reason_code: "answer_myself",
      then: "take",
    });
    expect(taken.status, taken.text).toBe(403);
    expect(refusalOf(taken).details).toEqual({ module: "conversations" });

    const res = await decide(w.orgId, id, "approve", withArea.caller, {
      last_seen_message_id: lastSeenOf(shown),
    });
    expect(res.status, res.text).toBe(200);
    expect(receivedAt(WROTE_FROM)).toEqual([AI_TEXT]);
    // Recorded as the partner's person, never as a key.
    const approved = await auditOf(w.orgId, "execution.approved");
    expect(
      approved.map((e) => [e.actor_type, e.actor_id, e.after_json?.["partner_person_id"]]),
    ).toEqual([["partner", partner.partnerId, withArea.personId]]);
    expect((await detailOf(w.orgId, id, withArea.caller)).decided_by_me).toBe(true);
  });

  it("taking the conversation asks the conversations: the read says so, and asking without them rejects nothing", async () => {
    const { w, id, seen } = await seedCase();
    const reception = await seedPerson(w);
    const shown = await detailOf(w.orgId, id, reception.caller);
    expect(shown.can.take).toEqual({ allowed: true, because: null });

    // Without the conversations among the person's areas, the read says that instead.
    await setMemberAdjustments(pool, reception.membershipId, {
      remove_modules: ["conversations"],
    });
    expect((await detailOf(w.orgId, id, reception.caller)).can.take).toEqual({
      allowed: false,
      because: "module_missing",
    });
    const res = await decide(w.orgId, id, "reject", reception.caller, {
      last_seen_message_id: seen,
      reason_code: "answer_myself",
      then: "take",
    });
    expect(res.status, res.text).toBe(403);
    expect(await statusOf(id)).toBe("waiting_approval");
  });
});

// ===========================================================================
// A screen is never offered what the server then refuses for a reason it knew
// ===========================================================================

const STANDINGS = [
  "waiting",
  "past_its_hour",
  "rejected",
  "expired",
  "sent",
  "not_delivered",
  "cancelled",
  "sent_before_the_mark",
  "dead_letter_after_waiting",
  "sent_and_not_recorded",
  "try_in_doubt",
  "try_out_of_doubt",
  "never_waited",
] as const;
const OWNERS = ["ai", "queue", "user"] as const;
const CHANNELS = ["connected", "error", "no_gateway_account", "none"] as const;
const NUMBERS = ["wrote_from", "primary_channel_only", "card_only", "none"] as const;
const WINDOWS = ["open", "closed", "last_minute", "no_customer_message"] as const;
const TEXTS = ["written", "blank"] as const;
const KINDS = [
  "reply",
  "agenda_runnable",
  "agenda_not_runnable",
  "agenda_past",
  "move",
  "cancel",
  "cancel_closed",
  "waitlist",
  "waitlist_not_ours",
  "waitlist_not_taken",
  "unknown_action",
  "money",
] as const;
/** The kind the read names for each. */
const kindNamed = (kind: (typeof KINDS)[number]): string =>
  kind === "reply" || kind === "money" ? kind : "agenda";
const ROLES = ["operator", "admin"] as const;

interface Generated {
  standing: (typeof STANDINGS)[number];
  owner: (typeof OWNERS)[number];
  channel: (typeof CHANNELS)[number];
  number: (typeof NUMBERS)[number];
  window: (typeof WINDOWS)[number];
  text: (typeof TEXTS)[number];
  kind: (typeof KINDS)[number];
  role: (typeof ROLES)[number];
}

const PLAIN: Generated = {
  standing: "waiting",
  owner: "ai",
  channel: "connected",
  number: "wrote_from",
  window: "open",
  text: "written",
  kind: "reply",
  role: "operator",
};

/** A generator with a fixed seed: the same answers on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generate(): Generated[] {
  const random = seeded(20261230);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const anything = (standing: Generated["standing"]): Generated => ({
    standing,
    owner: pick(OWNERS),
    channel: pick(CHANNELS),
    number: pick(NUMBERS),
    window: pick(WINDOWS),
    text: pick(TEXTS),
    kind: pick(KINDS),
    role: pick(ROLES),
  });
  const specs: Generated[] = [PLAIN];
  // One thing different from an answer that can be sent, each in turn.
  for (const standing of STANDINGS) specs.push({ ...PLAIN, standing });
  for (const owner of OWNERS) specs.push({ ...PLAIN, owner });
  for (const channel of CHANNELS) specs.push({ ...PLAIN, channel });
  for (const number of NUMBERS) specs.push({ ...PLAIN, number });
  for (const window of WINDOWS) specs.push({ ...PLAIN, window });
  for (const text of TEXTS) specs.push({ ...PLAIN, text });
  for (const kind of KINDS) for (const role of ROLES) specs.push({ ...PLAIN, kind, role });
  // Then everything at once, at random: most for an answer that waits.
  for (let n = 0; n < 60; n++) specs.push(anything("waiting"));
  for (const standing of STANDINGS) for (let n = 0; n < 4; n++) specs.push(anything(standing));
  return specs;
}

const DECISIONS = [
  "approve_run",
  "approve_skip",
  "edit_run",
  "edit_skip",
  "reject",
  "take",
] as const;

/** What a decision answers when the server refuses it for the reason the read gave. */
function refusalFor(because: string | null): { status: number; code: string; details: object } {
  switch (because) {
    case "not_waiting":
      return { status: 409, code: "APPROVAL_NOT_WAITING", details: {} };
    case "needs_admin":
      return { status: 403, code: "FORBIDDEN", details: { required_role: "admin" } };
    case "being_sent":
      return { status: 409, code: "APPROVAL_BEING_DECIDED", details: {} };
    case "conversation_with_people":
      return { status: 409, code: "APPROVAL_CONVERSATION_NOT_WITH_AI", details: {} };
    case "window_closed":
    case "no_recipient":
    case "channel_not_connected":
    case "empty_text":
      return { status: 409, code: "MESSAGE_CANNOT_BE_SENT", details: { reason: because } };
    case "action_not_runnable":
      return { status: 409, code: "APPROVAL_ACTION_FAILED", details: { reason: "not_possible" } };
    default:
      throw new Error(`a reason the test does not know: ${because}`);
  }
}

describe("a screen is never offered what the server then refuses for a reason it knew", () => {
  it(
    "over generated answers, what the read says may be done is what each decision answers",
    { timeout: 600_000 },
    async () => {
      const withAccount = await newWorld();
      const withoutAccount = await newWorld({ gatewayAccount: false });
      const people = new Map<string, Person>();
      for (const w of [withAccount, withoutAccount]) {
        for (const role of ROLES) people.set(`${w.orgId}:${role}`, await seedPerson(w, role));
      }
      /** Of each business, a service that takes no waiting list; the usual one does. */
      const noWaitlist = new Map<string, string>();
      for (const w of [withAccount, withoutAccount]) {
        await pool.query(`UPDATE services SET allow_waitlist = true WHERE id = $1`, [w.serviceId]);
        const id = newId();
        await pool.query(
          `INSERT INTO services
             (id, organization_id, name, duration_minutes, price_amount, max_concurrent, currency, is_active)
           VALUES ($1,$2,'Example Service With No List',60,'10.00',1,'BRL',true)`,
          [id, w.orgId],
        );
        noWaitlist.set(w.orgId, id);
      }
      let slot = 0;
      const nextSlot = () => {
        const n = slot++;
        return {
          date: day(3 + Math.floor(n / 10)),
          time: `${String(8 + (n % 10)).padStart(2, "0")}:00`,
        };
      };

      /** An appointment of the conversation's customer, at a slot of its own. */
      async function appointmentOf(w: World, talk: Talk, status: string): Promise<string> {
        const at = nextSlot();
        const id = newId();
        await pool.query(
          `INSERT INTO appointments
             (id, organization_id, calendar_id, service_id, professional_id, customer_id,
              customer_name, start_at, end_at, status, source)
           SELECT $1,$2,$3,$4,$5,$6,'Example Customer', t.at, t.at + interval '1 hour', $7, 'manual'
             FROM (SELECT ($8::text)::timestamp AT TIME ZONE 'America/Sao_Paulo' AS at) t`,
          [
            id,
            w.orgId,
            w.calendarId,
            w.serviceId,
            w.professionalId,
            talk.customerId,
            status,
            `${at.date} ${at.time}`,
          ],
        );
        return id;
      }

      async function proposalsFor(
        kind: Generated["kind"],
        w: World,
        talk: Talk,
      ): Promise<NonNullable<AnswerSeed["proposals"]>> {
        const at = nextSlot();
        const other = (action: string, params: Record<string, unknown>) => [
          { action, params, idempotency_key: `key-${newId()}` },
        ];
        const listed = (over: Record<string, unknown>) =>
          other("waitlist-add", { calendar_id: w.calendarId, service_id: w.serviceId, ...over });
        switch (kind) {
          case "reply":
            return [];
          case "agenda_runnable":
            return [createFor(w, at.date, at.time)];
          case "agenda_not_runnable":
            return [createFor(w, at.date, at.time, newId())];
          case "agenda_past":
            return [createFor(w, day(-2), at.time)];
          case "move":
            return other("reschedule-appointment", {
              appointment_id: await appointmentOf(w, talk, "scheduled"),
              new_date: at.date,
              new_start_time: at.time,
            });
          case "cancel":
          case "cancel_closed":
            return other("cancel-appointment", {
              appointment_id: await appointmentOf(
                w,
                talk,
                kind === "cancel" ? "scheduled" : "completed",
              ),
            });
          case "waitlist":
            return listed({});
          case "waitlist_not_ours":
            // A professional nobody has: read as another business's.
            return listed({ professional_id: newId() });
          case "waitlist_not_taken":
            return listed({ service_id: noWaitlist.get(w.orgId)! });
          case "unknown_action":
            return other("send-gift", {});
          case "money":
            return other("create-charge", { amount_cents: 1000 });
        }
      }

      async function seedGenerated(spec: Generated, by: Person): Promise<{ w: World; id: string }> {
        const w = spec.channel === "no_gateway_account" ? withoutAccount : withAccount;
        const talk = await seedTalk(w, {
          owner: spec.owner,
          channel:
            spec.channel === "no_gateway_account"
              ? "connected"
              : (spec.channel as "connected" | "error" | "none"),
          number: spec.number,
        });
        await say(talk, "ai", AI_EARLIER, 5 * MINUTE);
        if (spec.window !== "no_customer_message") {
          await say(
            talk,
            "customer",
            CUSTOMER_SAID,
            spec.window === "open"
              ? MINUTE
              : spec.window === "closed"
                ? 25 * HOUR
                : 24 * HOUR - 30_000,
          );
        }
        const proposals = await proposalsFor(spec.kind, w, talk);
        const text = spec.text === "blank" ? "   " : AI_TEXT;
        const mark = (action: string, outcome: string) => ({
          decision: {
            action,
            outcome,
            at: new Date().toISOString(),
            by: { kind: "user", id: by.membershipId },
          },
        });
        const seedOf: Record<Generated["standing"], AnswerSeed> = {
          waiting: {},
          past_its_hour: { waitingMsAgo: 25 * HOUR },
          rejected: { status: "rejected", payload: mark("rejected", "rejected") },
          expired: { status: "expired", waitingMsAgo: 25 * HOUR },
          sent: {
            status: "done",
            payload: { ...mark("approved", "sent"), delivery: { status: "sent" } },
          },
          not_delivered: {
            status: "error",
            payload: {
              ...mark("approved", "not_delivered"),
              delivery: { status: "failed_rejected" },
            },
          },
          cancelled: { status: "cancelled" },
          sent_before_the_mark: { status: "done", payload: { delivery: { status: "sent" } } },
          dead_letter_after_waiting: { status: "dead_letter" },
          sent_and_not_recorded: {},
          try_in_doubt: {},
          try_out_of_doubt: {},
          never_waited: { status: "done", marked: false },
        };
        const id = await seedAnswer(w, talk, { ...seedOf[spec.standing], text, proposals });
        if (spec.standing === "sent_before_the_mark") {
          await pool.query(
            `INSERT INTO audit_events
               (organization_id, entity_type, entity_id, action, actor_type, actor_id, after_json)
             VALUES ($1,'execution',$2,'execution.approved','user',$3,'{}'::jsonb)`,
            [w.orgId, id, by.membershipId],
          );
        }
        if (spec.standing === "sent_and_not_recorded") {
          await seedTry(w, id, by, 10_000);
          await pool.query(
            `INSERT INTO audit_events
               (organization_id, entity_type, entity_id, action, actor_type, after_json)
             VALUES ($1,'metaapi_send',$2,'metaapi.send.success','system','{}'::jsonb)`,
            [w.orgId, id],
          );
        }
        if (spec.standing === "try_in_doubt") await seedTry(w, id, by, 1_000);
        if (spec.standing === "try_out_of_doubt") {
          const attempt = await seedTry(w, id, by, 5 * MINUTE);
          await pool.query(
            `UPDATE executions
                SET result_payload = result_payload || $2::jsonb
              WHERE id = $1`,
            [id, JSON.stringify({ sending: { attempt_id: attempt, in_doubt: true } })],
          );
        }
        return { w, id };
      }

      const specs = generate();
      const disagreements: string[] = [];
      const seenReasons = new Set<string>();
      const tally = { answers: 0, decisions: 0, done: 0, refused: 0, notAnswers: 0 };

      for (const spec of specs) {
        tally.answers++;
        for (const decision of DECISIONS) {
          const where = `${JSON.stringify(spec)} ${decision}`;
          const w = spec.channel === "no_gateway_account" ? withoutAccount : withAccount;
          const person = people.get(`${w.orgId}:${spec.role}`)!;
          const { id } = await seedGenerated(spec, person);
          const read = await readAnswer(w.orgId, id, person.caller);
          const what: What =
            decision === "reject" || decision === "take"
              ? "reject"
              : decision.startsWith("edit")
                ? "edit"
                : "approve";
          const runs = decision.endsWith("_run");
          const last = (
            await pool.query<{ id: string }>(
              `SELECT m.id FROM message_records m
                 JOIN conversation_pipeline_state cps ON cps.conversation_key = m.conversation_key
                 JOIN executions e ON e.conversation_id = cps.conversation_id
                WHERE e.id = $1 ORDER BY m.id DESC LIMIT 1`,
              [id],
            )
          ).rows[0]!.id;
          const body = {
            last_seen_message_id: last,
            ...(what === "reject" ? { reason_code: "other" } : { actions: runs ? "run" : "skip" }),
            ...(decision === "take" ? { then: "take" } : {}),
            ...(what === "edit" ? { text: EDITED } : {}),
            // A screen that read the doubt tells the person, and says so.
            ...(what !== "reject" && read.body["send_unconfirmed"] === true
              ? { send_unconfirmed_seen: true }
              : {}),
          };
          const pressed = await decide(w.orgId, id, what, person.caller, body);
          tally.decisions++;

          if (spec.standing === "never_waited") {
            // No answer at all: the read and every decision say it does not exist.
            tally.notAnswers++;
            if (read.status !== 404 || pressed.status !== 404) {
              disagreements.push(`${where}: read ${read.status}, pressed ${pressed.status}`);
            }
            continue;
          }
          if (read.status !== 200) {
            disagreements.push(`${where}: the read answered ${read.status} ${read.text}`);
            continue;
          }
          const detail = read.body as unknown as Detail;
          const can = detail.can;
          for (const permission of Object.values(can)) {
            if (permission.because !== null) seenReasons.add(permission.because);
          }
          // What a person reads before pressing: an answer that asks for more than its text says so.
          if (detail.kind !== kindNamed(spec.kind)) {
            disagreements.push(`${where}: its kind reads ${detail.kind}`);
          }
          const unconfirmed =
            spec.standing === "try_in_doubt" || spec.standing === "try_out_of_doubt";
          if (detail.send_unconfirmed !== unconfirmed) {
            disagreements.push(`${where}: send_unconfirmed is ${detail.send_unconfirmed}`);
          }

          const permission =
            decision === "take"
              ? can.take
              : what === "reject"
                ? can.reject
                : what === "edit"
                  ? can.edit
                  : can.approve;
          const got = `${pressed.status} ${refusalOf(pressed).code} ${JSON.stringify(refusalOf(pressed).details)}`;
          if (!permission.allowed) {
            // Not offered: the server refuses it, and for the reason the read gave.
            const expected = refusalFor(permission.because);
            const refusal = refusalOf(pressed);
            const same =
              pressed.status === expected.status &&
              refusal.code === expected.code &&
              Object.entries(expected.details).every(([k, v]) => refusal.details[k] === v);
            if (!same) {
              disagreements.push(
                `${where}: the read said ${permission.because}, the server ${got}`,
              );
            }
            tally.refused++;
            continue;
          }
          if (runs && !can.run_actions.allowed) {
            // Offered only without the actions: with them, the server says the action was not made.
            const expected = refusalFor(can.run_actions.because);
            const refusal = refusalOf(pressed);
            if (pressed.status !== expected.status || refusal.code !== expected.code) {
              disagreements.push(
                `${where}: run_actions ${can.run_actions.because}, the server ${got}`,
              );
            }
            tally.refused++;
            continue;
          }
          // Offered. A charge is the one thing the read does not judge: whether
          // it can be made is known only when it is tried.
          const chargeNotMade =
            spec.kind === "money" &&
            runs &&
            pressed.status === 409 &&
            refusalOf(pressed).code === "APPROVAL_ACTION_FAILED" &&
            refusalOf(pressed).details["action"] === "charge";
          if (pressed.status !== 200 && !chargeNotMade) {
            disagreements.push(`${where}: offered by the read, and the server answered ${got}`);
          }
          if (pressed.status === 200) tally.done++;
          else tally.refused++;
        }
      }

      console.log(
        `approvals joined: ${tally.answers} generated answers, ${tally.decisions} decisions ` +
          `(${tally.done} done, ${tally.refused} refused, ${tally.notAnswers} of no answer), ` +
          `${disagreements.length} disagreements; reasons seen: ${[...seenReasons].sort().join(", ")}`,
      );
      expect(disagreements).toEqual([]);
      // Every reason a screen can be given for not sending or not rejecting was met.
      for (const reason of [
        "not_waiting",
        "needs_admin",
        "being_sent",
        "conversation_with_people",
        "window_closed",
        "no_recipient",
        "channel_not_connected",
        "empty_text",
        "action_not_runnable",
      ]) {
        expect([...seenReasons], reason).toContain(reason);
      }
    },
  );
});

describe("nothing of a conversation in a log line", () => {
  it("after a read, an edit, a rejection with its detail and a refusal, no line has a text, a name or a phone", async () => {
    logLines.length = 0;
    const { w, id } = await seedCase();
    const second = await seedCase({ world: w });
    const reception = await seedPerson(w);
    const shown = await detailOf(w.orgId, id, reception.caller);
    await decide(w.orgId, id, "edit", reception.caller, {
      last_seen_message_id: lastSeenOf(shown),
      text: EDITED,
    });
    script(refuses());
    const other = await detailOf(w.orgId, second.id, reception.caller);
    await decide(w.orgId, second.id, "approve", reception.caller, {
      last_seen_message_id: lastSeenOf(other),
    });
    const third = await seedCase({ world: w });
    await decide(w.orgId, third.id, "reject", reception.caller, {
      last_seen_message_id: third.seen,
      reason_code: "other",
      reason_text: REJECT_DETAIL,
    });
    // A body out of its format, with a customer's words where they do not belong.
    await decide(w.orgId, third.id, "edit", reception.caller, {
      last_seen_message_id: third.seen,
      text: EDITED,
      note: CUSTOMER_SAID,
    });
    await sleep(50);

    expect(logLines.length).toBeGreaterThan(5);
    const logged = logLines.join("\n");
    for (const word of PRIVATE_WORDS) expect(logged).not.toContain(word);
    // Nor the address with a query, nor the login of who decided in what was recorded.
    expect(JSON.stringify(await auditOf(w.orgId))).not.toContain(reception.login);
  });
});

// ===========================================================================
// Measured, not asserted
// ===========================================================================

const measured = process.env.APPROVALS_MEASURE === "1" ? describe : describe.skip;

measured("measured: the AI answering by itself, and a gateway slower than the server waits", () => {
  it(
    "delivers the message once for each try that started before the first one ended",
    { timeout: 300_000 },
    async () => {
      const rows: string[] = [];
      // The tries of the AI's own sending: at once, then 1, 2 and 4 seconds after each failure.
      for (const gatewayMs of [
        GATEWAY_LIMIT_MS - 300,
        GATEWAY_LIMIT_MS + 400,
        GATEWAY_LIMIT_MS + 1_400,
        2 * GATEWAY_LIMIT_MS + 3_400,
        3 * GATEWAY_LIMIT_MS + 7_400,
      ]) {
        gateway.calls.length = 0;
        gateway.delivered.length = 0;
        gateway.kept.clear();
        const { w, talk, id } = await seedCase({ status: "processing" });
        script(slow(gatewayMs), slow(gatewayMs), slow(gatewayMs), slow(gatewayMs));
        const started = Date.now();
        const delivery = await seams.deliverToChannel({
          organizationId: w.orgId,
          conversationId: talk.conversationId,
          responseText: AI_TEXT,
          executionId: id,
        });
        const took = Date.now() - started;
        await gatewayAtRest();
        gateway.script.length = 0;
        rows.push(
          `gateway ${gatewayMs} ms (limit ${GATEWAY_LIMIT_MS} ms): ${gateway.calls.length} requests, ` +
            `${gateway.delivered.length} delivered, the server says ${delivery.status} after ${took} ms`,
        );
      }
      console.log(`approvals joined, the AI by itself:\n${rows.join("\n")}`);
    },
  );
});

measured("measured: the runtime's time zones against the database's", () => {
  it("says for how many zones and instants the two give the same day and time", async () => {
    const zones = (
      await pool.query<{ name: string }>(`SELECT name FROM pg_timezone_names ORDER BY name`)
    ).rows.map((row) => row.name);
    const instants: Date[] = [];
    // Every eleven days and seven hours, from 2026 to the end of 2027: both sides of every clock change.
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += 11 * 24 * HOUR + 7 * HOUR) {
      instants.push(new Date(t));
    }
    let known = 0;
    let unknownToRuntime = 0;
    const differing: string[] = [];
    for (const zone of zones) {
      let local: Array<{ day: string; time: string }>;
      try {
        local = instants.map((instant) => clock.localDayTime(instant, zone));
      } catch {
        unknownToRuntime++;
        continue;
      }
      known++;
      const res = await pool.query<{ day: string; time: string }>(
        `SELECT to_char(i AT TIME ZONE $1, 'YYYY-MM-DD') AS day,
                to_char(i AT TIME ZONE $1, 'HH24:MI') AS time
           FROM unnest($2::timestamptz[]) WITH ORDINALITY AS t(i, n) ORDER BY n`,
        [zone, instants.map((instant) => instant.toISOString())],
      );
      const differs = res.rows.some(
        (row, n) => row.day !== local[n]!.day || row.time !== local[n]!.time,
      );
      if (differs) differing.push(zone);
    }
    console.log(
      `approvals joined, the clocks: ${zones.length} zones in the database, ${known} known to the runtime ` +
        `(${unknownToRuntime} not), ${instants.length} instants each; ` +
        `${differing.length} zones differ${differing.length ? `: ${differing.join(", ")}` : ""}`,
    );
  });
});
