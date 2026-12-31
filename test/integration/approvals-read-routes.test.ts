/**
 * Integration test — reading the answers that wait for a person, over HTTP:
 *
 *   /api/v1/organizations/{organization_id}/approvals            GET
 *   /api/v1/organizations/{organization_id}/approvals/summary    GET
 *   /api/v1/organizations/{organization_id}/approvals/{id}       GET
 *
 * A conversation is the most personal data these routes hold. What this file
 * holds:
 *
 *  - who may read: by role and by module, for a Bevox login and a partner's
 *    person; the professional's role, a caller without the module, a member
 *    of another organization and a partner key read nothing, each refused
 *    before anything of an answer is read;
 *  - one organization never reads another's queue, count, answer or
 *    conversation, and an id of another organization answers as one that
 *    does not exist;
 *  - a line of the queue carries no text of a message, no text of the AI, no
 *    whole phone and nothing of what the AI proposed; no answer carries a
 *    proposal as the AI wrote it;
 *  - the queue is what waits, the oldest first, and an answer past its limit
 *    is expired by the clock, whatever its stored status;
 *  - one answer: its conversation, who spoke, what approving would do in
 *    words, what the caller may do now, and what happened to a decided one;
 *    an execution that never waited for a person is no answer;
 *  - nothing a customer wrote, no name and no phone reaches a log line;
 *  - the reads write nothing.
 *
 * Callers are made the real way: Bevox logins through their test seam
 * (`x-test-clerk-organization` and `x-test-clerk-user`, honored only with
 * TEST_AUTH_BYPASS_ENABLED=true), each with a membership a case seeds; a
 * partner's person, with an access token obtained by a grant and its redeem;
 * and a partner key, issued at run time. No key or token is written in this
 * file; the embed secrets are obviously fake, and every name, phone and
 * sentence is synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Each case makes
 * its own organizations. The app logs at trace level into an in-memory
 * stream, so a case can read every line.
 *
 * With APPROVALS_MEASURE=1 the last case also times the queue with 500
 * answers waiting and one answer with 5,000 messages behind it, and prints
 * what it measured; it asserts nothing about time.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/approvals-read-routes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as ThreadReader from "@/modules/conversations/thread.js";
import type * as PartnerService from "@/modules/partners/service.js";

import { seedMember, setMemberAdjustments, setMemberStatus } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const CLI = { kind: "cli" } as const;

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const LOGIN_BY_ROLE = {
  owner: "test_login_owner",
  admin: "test_login_admin",
  operator: "test_login_operator",
  professional_viewer: "test_login_professional",
} as const;
type Role = keyof typeof LOGIN_BY_ROLE;
const ROLES: readonly Role[] = ["professional_viewer", "operator", "admin", "owner"];
const OTHER_OPERATOR_LOGIN = "test_login_other_operator";

const SAO_PAULO = "America/Sao_Paulo";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ----- What a customer, the AI and a person wrote: synthetic, and never in a list or a log -----

const CUSTOMER_NAME = "Marina Synthetic Duarte";
/** The phone the team typed on the card; its digits end in 0042. */
const CARD_PHONE = "+55 (11) 90000-0042";
const CARD_PHONE_DIGITS = "5511900000042";
/** The number the customer wrote from; its digits end in 1234. */
const WROTE_FROM = "5511900001234";
const MSG_FIRST = "Quartzo: bom dia, voces abrem no sabado?";
const MSG_AFTER = "Granada: e no domingo tambem?";
const AI_TEXT = "Topazio: abrimos sim, das 9h as 18h.";
const PERSON_TEXT = "Ametista: aqui e a recepcao, ja respondo.";
const CAPTION = "Opala: segue a foto do comprovante";
const PROPOSAL_NAME = "Onix Proposal Name";
const PROPOSAL_PHONE = "+5511900005555";
const HANDOFF_REASON = "Rubi: the customer asked for a person";
const MEMBER_NAME = "Helena Synthetic Prado";

/** What no line of a list may carry: every text, and every phone but its last four digits. */
const NEVER_IN_A_LIST = [
  MSG_FIRST,
  MSG_AFTER,
  AI_TEXT,
  PERSON_TEXT,
  CAPTION,
  PROPOSAL_NAME,
  PROPOSAL_PHONE,
  HANDOFF_REASON,
  CARD_PHONE,
  CARD_PHONE_DIGITS,
  "90000-0042",
  WROTE_FROM,
  "Quartzo",
  "Granada",
  "Topazio",
  "Ametista",
  "Opala",
  "Onix",
  "Rubi",
  "response_text",
  "proposals",
  "params",
  "idempotency_key",
  "result_payload",
];
/** What no log line may carry: all of that, and every name. */
const NEVER_LOGGED = [
  ...NEVER_IN_A_LIST.filter((word) => !["proposals", "params"].includes(word)),
  CUSTOMER_NAME,
  "Marina",
  "Duarte",
  MEMBER_NAME,
  "Helena",
];

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}
interface CustomerView {
  id: string;
  name: string;
  phone_tail: string | null;
}
interface Line {
  id: string;
  kind: string;
  customer: CustomerView;
  conversation_id: string;
  waiting_since: string;
  expires_at: string;
  expires_day: string;
  expires_time: string;
  reply_until: string | null;
  reply_until_day: string | null;
  reply_until_time: string | null;
  customer_wrote_after: boolean;
  send_unconfirmed: boolean;
}
interface Page {
  data: Line[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
  now: string;
  today: string;
  timezone: string;
}
interface Counts {
  waiting: number;
  oldest_waiting_since: string | null;
  conversations_waiting_person: number;
  conversations_needs_reply: number;
  now: string;
  today: string;
  timezone: string;
}
interface Message {
  id: string;
  from: string;
  person_name: string | null;
  text: string | null;
  media: string | null;
  at: string;
  day: string;
  time: string;
}
interface Permission {
  allowed: boolean;
  because: string | null;
}
interface Detail extends Line {
  state: string;
  channel: string | null;
  text: string | null;
  actions: Array<Record<string, unknown>>;
  decided_at: string | null;
  decided_day: string | null;
  decided_time: string | null;
  decided_by_me: boolean;
  conversation: {
    id: string;
    owner: string;
    messages: Message[];
    has_more: boolean;
    prepared_through_message_id: string | null;
  };
  can: Record<"approve" | "edit" | "run_actions" | "reject" | "take", Permission>;
  now: string;
  today: string;
  timezone: string;
}

const LINE_KEYS = [
  "conversation_id",
  "customer",
  "customer_wrote_after",
  "expires_at",
  "expires_day",
  "expires_time",
  "id",
  "kind",
  "reply_until",
  "reply_until_day",
  "reply_until_time",
  "send_unconfirmed",
  "waiting_since",
];
const DETAIL_KEYS = [
  ...LINE_KEYS,
  "actions",
  "can",
  "channel",
  "conversation",
  "decided_at",
  "decided_by_me",
  "decided_day",
  "decided_time",
  "now",
  "state",
  "send_unconfirmed_id",
  "text",
  "unconfirmed_text",
  "timezone",
  "today",
].sort();

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let thread: typeof ThreadReader;
let database: () => Parameters<typeof ThreadReader.readThread>[0];
let newId: () => string;
let flushRedis: () => Promise<unknown>;

const logLines: string[] = [];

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
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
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

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  thread = await import("@/modules/conversations/thread.js");
  const { getDb } = await import("@/db/client.js");
  database = getDb;
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();
}, 180_000);

afterEach(async () => {
  await flushRedis();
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

/** Sends every line the app logs to `logLines` instead of stdout. */
function captureLogs(instance: FastifyInstance): void {
  const capture = {
    write(line: string) {
      logLines.push(line);
    },
  };
  (instance.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = capture;
}

/** An id whose time, as the server reads it from a UUIDv7, is `at`. */
function idAt(at: number): string {
  const time = Math.trunc(at).toString(16).padStart(12, "0");
  const rest = newId().replace(/-/g, "").slice(12);
  const hex = `${time}${rest}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ago = (ms: number) => new Date(Date.now() - ms);

async function seedOrganization(timezone = SAO_PAULO): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR','active')`,
    [id, timezone],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** A login's active membership in the organization, with the role; returns the membership id. */
async function seedLogin(
  organizationId: string,
  role: Role,
  clerkUserId: string = LOGIN_BY_ROLE[role],
  name?: string,
): Promise<string> {
  return (await seedMember(pool, { organizationId, role, clerkUserId, name })).membershipId;
}

interface Talk {
  organizationId: string;
  conversationId: string;
  customerId: string;
  key: string;
}

/**
 * A customer that wrote to the business, and its conversation: the card has
 * the name and a phone the team typed, the channel the number the messages
 * came from, and the business can send on that channel.
 */
async function seedTalk(
  organizationId: string,
  over: {
    name?: string;
    cardPhone?: string | null;
    wroteFrom?: string | null;
    provider?: "wa" | "ig" | null;
    owner?: "ai" | "queue" | "user";
    status?: string;
    connection?: string;
    tenant?: boolean;
  } = {},
): Promise<Talk> {
  const customerId = newId();
  await pool.query(
    `INSERT INTO customers (id, organization_id, full_name, primary_phone) VALUES ($1,$2,$3,$4)`,
    [
      customerId,
      organizationId,
      over.name ?? CUSTOMER_NAME,
      over.cardPhone === undefined ? CARD_PHONE : over.cardPhone,
    ],
  );
  const provider = over.provider === undefined ? "wa" : over.provider;
  const account = `account_${newId()}`;
  let channelConnectionId: string | null = null;
  let customerChannelId: string | null = null;
  if (provider !== null) {
    channelConnectionId = newId();
    await pool.query(
      `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
       VALUES ($1,$2,$3,$4,$5)`,
      [channelConnectionId, organizationId, provider, account, over.connection ?? "connected"],
    );
    const wroteFrom = over.wroteFrom === undefined ? WROTE_FROM : over.wroteFrom;
    customerChannelId = newId();
    await pool.query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
       VALUES ($1,$2,$3,$4,$5,$6,true)`,
      [customerChannelId, organizationId, customerId, provider, `contact_${newId()}`, wroteFrom],
    );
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
      organizationId,
      customerId,
      channelConnectionId,
      customerChannelId,
      over.status ?? (owner === "ai" ? "open" : "waiting_human"),
      owner,
    ],
  );
  const key = `channel:${provider ?? "none"}:${account}:${customerId}`;
  await pool.query(
    `INSERT INTO conversation_pipeline_state
       (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
     VALUES ($1,$2,$3,$4,'buffering','1')`,
    [newId(), organizationId, conversationId, key],
  );
  if (over.tenant !== false) {
    await pool.query(
      `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
       VALUES ($1,$2) ON CONFLICT (organization_id) DO NOTHING`,
      [organizationId, `tenant_${organizationId}`],
    );
  }
  return { organizationId, conversationId, customerId, key };
}

/** Another channel of the conversation's customer: by default a primary one. */
async function seedChannel(
  talk: Talk,
  channel: { provider: "wa" | "ig"; phone: string | null; primary?: boolean },
): Promise<void> {
  await pool.query(
    `INSERT INTO customer_channels
       (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      newId(),
      talk.organizationId,
      talk.customerId,
      channel.provider,
      `contact_${newId()}`,
      channel.phone,
      channel.primary ?? true,
    ],
  );
}

/** A message of the conversation, recorded `msAgo` ago; returns its id. */
async function say(
  talk: Talk,
  from: "customer" | "ai" | { membershipId: string },
  text: string | null,
  msAgo: number,
  over: { media?: Array<Record<string, unknown>>; stampedMsAgo?: number | null } = {},
): Promise<string> {
  const recorded = Date.now() - msAgo;
  const id = idAt(recorded);
  const stamped =
    over.stampedMsAgo === null
      ? null
      : new Date(over.stampedMsAgo === undefined ? recorded : Date.now() - over.stampedMsAgo);
  const sender =
    from === "customer"
      ? { wa_id: WROTE_FROM, profile: { name: CUSTOMER_NAME } }
      : from === "ai"
        ? { actor: "ai", execution_id: newId() }
        : { actor: "person", membership_id: from.membershipId };
  await pool.query(
    `INSERT INTO message_records
       (id, conversation_key, external_message_id, direction, content_text, message_created_at,
        sender_snapshot_json, media_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
    [
      id,
      talk.key,
      `external_${id}`,
      from === "customer" ? "incoming" : "outgoing",
      text,
      stamped,
      JSON.stringify(sender),
      over.media ? JSON.stringify(over.media) : null,
    ],
  );
  return id;
}

interface AnswerSeed {
  status?: string;
  text?: string | null;
  proposals?: Array<Record<string, unknown>>;
  /** How long ago it started to wait. Default ten minutes. */
  waitingMsAgo?: number;
  /** How long ago it left the wait; sets `completed_at` as an approval does. */
  decidedMsAgo?: number;
  delivery?: Record<string, unknown>;
  /** What a decision recorded of each action it ran. */
  results?: Array<Record<string, unknown>>;
  /** The mark a decision leaves in the answer's own payload. */
  decision?: Record<string, unknown>;
  /** Whether the event of when it started to wait is recorded. Default true. */
  mark?: boolean;
  /** Whether its run ended: false for one stopped while it worked. Default true. */
  completed?: boolean;
  mode?: string;
}

/**
 * An answer of the AI: by default one that waits, prepared for what the
 * customer had written twenty seconds before it started to wait.
 */
async function seedAnswer(talk: Talk, over: AnswerSeed = {}): Promise<string> {
  const id = newId();
  const waitingMsAgo = over.waitingMsAgo ?? 10 * MINUTE;
  const status = over.status ?? "waiting_approval";
  const payload: Record<string, unknown> = {
    response_text: over.text === undefined ? AI_TEXT : (over.text ?? ""),
    sentiment: "neutral",
    strategy: "direct",
    proposals: over.proposals ?? [],
    suggestion_type: "reply",
    handoff_reason: HANDOFF_REASON,
    ...(over.delivery ? { delivery: over.delivery } : {}),
    ...(over.results ? { proposal_execution: { status: "executed", results: over.results } } : {}),
    ...(over.decision ? { decision: over.decision } : {}),
  };
  const decided = over.decidedMsAgo === undefined ? null : ago(over.decidedMsAgo);
  await pool.query(
    `INSERT INTO executions
       (id, organization_id, conversation_id, execution_mode, status,
        execution_token_hash, processing_endpoint_url, processing_timeout_ms,
        result_payload, dispatched_at, completed_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'http://localhost',30000,$7::jsonb,$8,$9,$10)`,
    [
      id,
      talk.organizationId,
      talk.conversationId,
      over.mode ?? "manual_assisted",
      status,
      `hash-${id}`,
      JSON.stringify(payload),
      ago(waitingMsAgo + 20_000),
      over.completed === false ? null : (decided ?? ago(waitingMsAgo)),
      decided ?? ago(waitingMsAgo),
    ],
  );
  if (over.mark !== false) {
    await pool.query(
      `INSERT INTO audit_events
         (organization_id, entity_type, entity_id, action, actor_type, actor_id, execution_id,
          after_json, created_at)
       VALUES ($1,'execution',$2,'execution.complete.waiting_approval','ai',NULL,$2,
               '{"final_status":"waiting_approval"}'::jsonb,$3)`,
      [talk.organizationId, id, ago(waitingMsAgo)],
    );
  }
  return id;
}

/** The record of who decided an answer, as the audit trail writes an author. */
async function seedDecision(
  talk: Talk,
  executionId: string,
  action: "execution.approved" | "execution.edited" | "execution.rejected",
  author: { membershipId: string } | { partnerId: string; personId: string },
  msAgo: number,
): Promise<void> {
  const byMember = "membershipId" in author;
  await pool.query(
    `INSERT INTO audit_events
       (organization_id, entity_type, entity_id, action, actor_type, actor_id, after_json,
        created_at)
     VALUES ($1,'execution',$2,$3,$4,$5,$6::jsonb,$7)`,
    [
      talk.organizationId,
      executionId,
      action,
      byMember ? "user" : "partner",
      byMember ? author.membershipId : author.partnerId,
      JSON.stringify(byMember ? {} : { partner_person_id: author.personId }),
      ago(msAgo),
    ],
  );
}

/** A conversation with one message of the customer and an answer that waits for it. */
async function seedWaiting(
  organizationId: string,
  over: { talk?: Parameters<typeof seedTalk>[1]; answer?: AnswerSeed } = {},
): Promise<{ talk: Talk; id: string; firstMessageId: string }> {
  const talk = await seedTalk(organizationId, over.talk);
  const waitingMsAgo = over.answer?.waitingMsAgo ?? 10 * MINUTE;
  const firstMessageId = await say(talk, "customer", MSG_FIRST, waitingMsAgo + MINUTE);
  const id = await seedAnswer(talk, over.answer);
  return { talk, id, firstMessageId };
}

const base = (organizationId: string) => `/api/v1/organizations/${organizationId}/approvals`;
const queueUrl = base;
const summaryUrl = (organizationId: string) => `${base(organizationId)}/summary`;
const answerUrl = (organizationId: string, id: string) => `${base(organizationId)}/${id}`;

const asLogin = (organizationId: string, clerkUserId: string) => ({
  "x-test-clerk-organization": organizationId,
  "x-test-clerk-user": clerkUserId,
});
const asRole = (organizationId: string, role: Role) => asLogin(organizationId, LOGIN_BY_ROLE[role]);
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

const get = (url: string, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
  app.inject({ method: "GET", url, headers });

function bodyOf<T>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json() as T;
}

function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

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
  role: Role,
  modules: string[],
): Promise<{ token: string; personId: string }> {
  const grant = await app.inject({
    method: "POST",
    url: "/api/v1/partner/embed-grants",
    headers: bearer(p.key),
    payload: {
      organization_id: organizationId,
      person: { external_id: `person-${newId()}`, name: "Test Person", role },
      modules,
      delivery: "direct",
    },
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const { code } = grant.json() as { code: string };
  const redeem = await app.inject({
    method: "POST",
    url: "/api/v1/embed/grants/redeem",
    headers: bearer(EMBED_SERVICE_SECRET),
    payload: { code },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const body = redeem.json() as { access_token: string; person: { id: string } };
  return { token: body.access_token, personId: body.person.id };
}

/** The three reads of an organization, the last one of the answer given. */
const readsOf = (organizationId: string, answerId: string) => [
  ["GET /approvals", queueUrl(organizationId)],
  ["GET /approvals/summary", summaryUrl(organizationId)],
  ["GET /approvals/:id", answerUrl(organizationId, answerId)],
];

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

/** Refused on every read, with the tables of the answers away, and with nothing of an answer. */
async function expectRefused(
  organizationId: string,
  answerId: string,
  headers: Record<string, string>,
  status: number,
  details: Record<string, unknown> | undefined,
): Promise<void> {
  await withoutTables(ANSWER_TABLES, async () => {
    for (const [name, url] of readsOf(organizationId, answerId)) {
      const res = await get(url!, headers);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(status);
      if (status !== 401) expect(errorOf(res).details, name).toEqual(details);
      for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME, "0042", "1234"]) {
        expect(res.body, name).not.toContain(word);
      }
    }
  });
}

const sorted = (value: object) => Object.keys(value).sort();
const ms = (iso: string | null) => (iso === null ? Number.NaN : Date.parse(iso));
const near = (iso: string | null, expected: number, within = 5_000) =>
  expect(
    Math.abs(ms(iso) - expected),
    `${iso} is not near ${new Date(expected).toISOString()}`,
  ).toBeLessThanOrEqual(within);

async function detailOf(
  organizationId: string,
  id: string,
  headers: Record<string, string> = asRole(organizationId, "operator"),
): Promise<Detail> {
  return bodyOf<Detail>(await get(answerUrl(organizationId, id), headers));
}

// ---------------------------------------------------------------------------
// Who may read
// ---------------------------------------------------------------------------

describe("who may read the approvals", () => {
  it("nobody without a credential", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    await expectRefused(org, id, {}, 401, undefined);
  });

  it("a login by its role: the professional's reads nothing, an operator and above read", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    for (const role of ROLES) await seedLogin(org, role);

    await expectRefused(org, id, asRole(org, "professional_viewer"), 403, {
      required_role: "operator",
    });
    for (const role of ["operator", "admin", "owner"] as const) {
      for (const [name, url] of readsOf(org, id)) {
        expect((await get(url!, asRole(org, role))).statusCode, `${role} ${name}`).toBe(200);
      }
    }
  });

  it("a professional reads nothing even with the module added to it", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    const membership = await seedLogin(org, "professional_viewer");
    await setMemberAdjustments(pool, membership, { add_modules: ["approvals", "conversations"] });
    await expectRefused(org, id, asRole(org, "professional_viewer"), 403, {
      required_role: "operator",
    });
  });

  it("a login without the module reads nothing, whatever its role", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    for (const role of ["operator", "admin", "owner"] as const) {
      const membership = await seedLogin(org, role);
      await setMemberAdjustments(pool, membership, { remove_modules: ["approvals"] });
      await expectRefused(org, id, asRole(org, role), 403, { module: "approvals" });
    }
  });

  it("a login that is no active member of the organization reads nothing", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization();
    const { id } = await seedWaiting(org);
    // An operator of another organization only.
    await seedLogin(elsewhere, "operator");
    await expectRefused(org, id, asRole(org, "operator"), 403, undefined);

    // Invited, then disabled, in this one.
    const membership = await seedLogin(org, "admin");
    for (const status of ["invited", "disabled"] as const) {
      await setMemberStatus(pool, membership, status);
      await expectRefused(org, id, asRole(org, "admin"), 403, undefined);
    }
  });

  it("a partner key reads nothing: a person is required, before anything is read", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    const partner = await partnerOwning(org);
    await expectRefused(org, id, bearer(partner.key), 403, { reason: "person_required" });
  });

  it("another partner's key is told the organization does not exist", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    await partnerOwning(org);
    const stranger = await partnerOwning();
    for (const [name, url] of readsOf(org, id)) {
      const res = await get(url!, bearer(stranger.key));
      expect(res.statusCode, name).toBe(404);
      expect(res.body, name).not.toContain(CUSTOMER_NAME);
    }
  });

  it("a partner's person reads with the role and the module, stored and asked", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    const partner = await partnerOwning(org);

    const reader = await personOf(partner, org, "operator", ["approvals"]);
    for (const [name, url] of readsOf(org, id)) {
      expect((await get(url!, bearer(reader.token))).statusCode, name).toBe(200);
    }

    // The module is stored for the role, and the partner did not ask for it.
    const unasked = await personOf(partner, org, "operator", ["agenda"]);
    await expectRefused(org, id, bearer(unasked.token), 403, { module: "approvals" });

    // Asked as a professional: the module's minimum cuts it.
    const professional = await personOf(partner, org, "professional_viewer", ["approvals"]);
    await expectRefused(org, id, bearer(professional.token), 403, { module: "approvals" });
  });

  it("nobody reads in a disabled organization", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    await seedLogin(org, "owner");
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [org]);
    for (const [name, url] of readsOf(org, id)) {
      const res = await get(url!, asRole(org, "owner"));
      expect(res.statusCode, name).toBe(403);
      expect(errorOf(res).code, name).toBe("ORGANIZATION_DISABLED");
    }
  });
});

// ---------------------------------------------------------------------------
// One organization never reads another's
// ---------------------------------------------------------------------------

describe("one organization never reads another's", () => {
  it("its queue and its count hold only its own answers", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    await seedLogin(theirs, "operator", OTHER_OPERATOR_LOGIN);
    const own = await seedWaiting(mine);
    const other = await seedWaiting(theirs, { talk: { name: "Another Synthetic Customer" } });

    const page = bodyOf<Page>(await get(queueUrl(mine), asRole(mine, "operator")));
    expect(page.data.map((line) => line.id)).toEqual([own.id]);
    expect(page.pagination.total).toBe(1);
    expect(JSON.stringify(page)).not.toContain(other.id);
    expect(JSON.stringify(page)).not.toContain("Another Synthetic Customer");
    expect(bodyOf<Counts>(await get(summaryUrl(mine), asRole(mine, "operator"))).waiting).toBe(1);

    const theirPage = bodyOf<Page>(
      await get(queueUrl(theirs), asLogin(theirs, OTHER_OPERATOR_LOGIN)),
    );
    expect(theirPage.data.map((line) => line.id)).toEqual([other.id]);
  });

  it("an answer of another organization answers exactly as one that does not exist", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    const other = await seedWaiting(theirs);
    const unknown = newId();

    const asked = await get(answerUrl(mine, other.id), asRole(mine, "operator"));
    const missing = await get(answerUrl(mine, unknown), asRole(mine, "operator"));
    expect(asked.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(JSON.stringify(errorOf(asked)).replaceAll(other.id, "<id>")).toBe(
      JSON.stringify(errorOf(missing)).replaceAll(unknown, "<id>"),
    );
    for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME]) expect(asked.body).not.toContain(word);
  });

  it("a member of one organization is refused in the path of another", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "owner");
    const other = await seedWaiting(theirs);
    await expectRefused(theirs, other.id, asRole(theirs, "owner"), 403, undefined);
  });

  it("an answer whose conversation is another organization's is no answer", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    // A row that should not exist: an execution of mine on their conversation.
    const theirTalk = await seedTalk(theirs);
    await say(theirTalk, "customer", MSG_FIRST, 11 * MINUTE);
    const crossed = await seedAnswer({ ...theirTalk, organizationId: mine });

    const page = bodyOf<Page>(await get(queueUrl(mine), asRole(mine, "operator")));
    expect(page.data).toEqual([]);
    expect((await get(answerUrl(mine, crossed), asRole(mine, "operator"))).statusCode).toBe(404);
  });

  it("a conversation shows no message of another conversation or organization", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    const own = await seedWaiting(mine);
    const neighbour = await seedTalk(mine, { name: "Neighbour Synthetic" });
    await say(neighbour, "customer", "Safira: a message of another conversation", 5 * MINUTE);
    const other = await seedTalk(theirs);
    await say(other, "customer", "Esmeralda: a message of another organization", 5 * MINUTE);

    const detail = await detailOf(mine, own.id);
    expect(detail.conversation.messages.map((message) => message.text)).toEqual([MSG_FIRST]);
    expect(JSON.stringify(detail)).not.toMatch(/Safira|Esmeralda/);
  });
});

describe("the reader of a conversation, which both areas use", () => {
  it("reads nothing of a conversation for another organization", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    const talk = await seedTalk(mine);
    const first = await say(talk, "customer", MSG_FIRST, 5 * MINUTE);
    await say(talk, "ai", AI_TEXT, 4 * MINUTE);
    const at = (organizationId: string) => ({
      organizationId,
      conversationId: talk.conversationId,
    });

    const own = await thread.readThread(database(), at(mine));
    expect(own.messages.map((message) => message.text)).toEqual([MSG_FIRST, AI_TEXT]);
    expect(await thread.readThread(database(), at(theirs))).toMatchObject({
      messages: [],
      hasMore: false,
    });

    const lastOf = async (organizationId: string) => [
      ...(await thread.lastCustomerMessages(database(), organizationId, [talk.conversationId])),
    ];
    expect((await lastOf(mine)).map(([conversationId, last]) => [conversationId, last.id])).toEqual(
      [[talk.conversationId, first]],
    );
    expect(await lastOf(theirs)).toEqual([]);

    const after = (organizationId: string) =>
      thread.recordedAfter(database(), { ...at(organizationId), messageId: first });
    expect(await after(mine)).toEqual({ known: true, fromCustomer: 0, fromAnyone: 1 });
    expect(await after(theirs)).toEqual({ known: false, fromCustomer: 0, fromAnyone: 0 });
  });

  it("counts what was recorded after a message by the order it shows the messages in", async () => {
    const org = await seedOrganization();
    const talk = await seedTalk(org);
    const neighbour = await seedTalk(org);
    const first = await say(talk, "customer", MSG_FIRST, 9 * MINUTE);
    const answer = await say(talk, "ai", AI_TEXT, 8 * MINUTE);
    // Recorded after the answer, though the channel stamped it before.
    const late = await say(talk, "customer", MSG_AFTER, 7 * MINUTE, { stampedMsAgo: 20 * MINUTE });
    const elsewhere = await say(neighbour, "customer", "of another conversation", MINUTE);
    const after = (messageId: string) =>
      thread.recordedAfter(database(), {
        organizationId: org,
        conversationId: talk.conversationId,
        messageId,
      });

    const shown = (
      await thread.readThread(database(), {
        organizationId: org,
        conversationId: talk.conversationId,
      })
    ).messages.map((message) => message.id);
    expect(shown).toEqual([first, answer, late]);
    expect(await after(first)).toEqual({ known: true, fromCustomer: 1, fromAnyone: 2 });
    expect(await after(answer)).toEqual({ known: true, fromCustomer: 1, fromAnyone: 1 });
    // The last message shown is the newest: nothing was recorded after it.
    expect(await after(shown.at(-1)!)).toEqual({ known: true, fromCustomer: 0, fromAnyone: 0 });
    // A message of another conversation, and an id of no message, are not known.
    expect((await after(elsewhere)).known).toBe(false);
    expect((await after(newId())).known).toBe(false);
  });

  it("reads a page before a message, the oldest first, and says when there are older ones", async () => {
    const org = await seedOrganization();
    const talk = await seedTalk(org);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++)
      ids.push(await say(talk, "customer", `message ${i}`, (9 - i) * MINUTE));
    const page = async (limit: number, before?: string) => {
      const read = await thread.readThread(database(), {
        organizationId: org,
        conversationId: talk.conversationId,
        limit,
        ...(before ? { before } : {}),
      });
      return [read.messages.map((message) => message.id), read.hasMore];
    };
    expect(await page(3)).toEqual([ids.slice(4), true]);
    expect(await page(3, ids[4])).toEqual([ids.slice(1, 4), true]);
    expect(await page(3, ids[1])).toEqual([ids.slice(0, 1), false]);
    expect(await page(7)).toEqual([ids, false]);
  });
});

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

describe("the queue", () => {
  it("lists what waits, the one that waits longest first, and nothing else", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const second = await seedWaiting(org, { answer: { waitingMsAgo: 20 * MINUTE } });
    const first = await seedWaiting(org, { answer: { waitingMsAgo: 3 * HOUR } });
    const third = await seedWaiting(org, { answer: { waitingMsAgo: 2 * MINUTE } });
    for (const status of ["done", "error", "rejected", "expired", "cancelled", "processing"]) {
      await seedWaiting(org, { answer: { status } });
    }

    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data.map((line) => line.id)).toEqual([first.id, second.id, third.id]);
    expect(page.pagination).toEqual({ page: 1, per_page: 25, total: 3, total_pages: 1 });

    // No filter is taken: asking for another status changes nothing.
    const asked = bodyOf<Page>(
      await get(`${queueUrl(org)}?status=done&suggestion_type=reply`, asRole(org, "operator")),
    );
    expect(asked.data.map((line) => line.id)).toEqual([first.id, second.id, third.id]);
  });

  it("carries, in each line, the customer, the kind, the times and no text", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id } = await seedWaiting(org, {
      answer: {
        proposals: [
          {
            action: "create-appointment",
            params: {
              calendar_id: "anything",
              service_id: newId(),
              customer_name: PROPOSAL_NAME,
              customer_phone: PROPOSAL_PHONE,
              date: "2030-01-10",
              start_time: "10:00",
            },
            idempotency_key: "a".repeat(64),
          },
        ],
      },
    });
    await say(talk, "ai", AI_TEXT, 30 * MINUTE);
    await say(talk, { membershipId: await seedLogin(org, "admin") }, PERSON_TEXT, 25 * MINUTE);
    await say(talk, "customer", null, 20 * MINUTE, {
      media: [{ media_key: "key", mime_type: "image/jpeg", filename: null, caption: CAPTION }],
    });

    const res = await get(queueUrl(org), asRole(org, "operator"));
    const page = bodyOf<Page>(res);
    expect(sorted(page)).toEqual(["data", "now", "pagination", "timezone", "today"]);
    const [line] = page.data;
    expect(sorted(line!)).toEqual(LINE_KEYS);
    expect(line).toMatchObject({
      id,
      kind: "agenda",
      conversation_id: talk.conversationId,
      // The end of the number the customer wrote from, which is where the answer goes: not
      // the end of the phone somebody typed on the card.
      customer: { id: talk.customerId, name: CUSTOMER_NAME, phone_tail: "1234" },
      customer_wrote_after: false,
    });
    expect(sorted(line!.customer)).toEqual(["id", "name", "phone_tail"]);
    near(line!.waiting_since, Date.now() - 10 * MINUTE);
    expect(ms(line!.expires_at) - ms(line!.waiting_since)).toBe(24 * HOUR);
    // The customer's last message is the one of eleven minutes ago.
    near(line!.reply_until, Date.now() - 11 * MINUTE + 24 * HOUR);
    for (const word of NEVER_IN_A_LIST) expect(res.body, word).not.toContain(word);
  });

  it("says the business's clock: now, today, the time zone and each day and time", async () => {
    const org = await seedOrganization("Asia/Tokyo");
    await seedLogin(org, "operator");
    await seedWaiting(org);
    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    const tokyo = (iso: string) =>
      new Date(Date.parse(iso) + 9 * HOUR).toISOString().slice(0, 16).split("T");

    expect(page.timezone).toBe("Asia/Tokyo");
    near(page.now, Date.now());
    expect(page.today).toBe(tokyo(page.now)[0]);
    const [line] = page.data;
    expect([line!.expires_day, line!.expires_time]).toEqual(tokyo(line!.expires_at));
    expect([line!.reply_until_day, line!.reply_until_time]).toEqual(tokyo(line!.reply_until!));
  });

  it("shows the end of the number the answer goes to: written from first, the card's last", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    let waitingMsAgo = 60 * MINUTE;
    const waiting = async (talk: Parameters<typeof seedTalk>[1]) =>
      seedWaiting(org, { talk, answer: { waitingMsAgo: (waitingMsAgo -= MINUTE) } });

    // The card has a phone and the customer wrote from another number.
    const wroteFrom = await waiting({});
    // The conversation's own channel has no number: the customer's primary channel of the
    // same provider has, and one of another provider does not count.
    const primary = await waiting({ wroteFrom: null });
    await seedChannel(primary.talk, { provider: "ig", phone: "5511900009999" });
    await seedChannel(primary.talk, { provider: "wa", phone: "5511900007788" });
    await seedChannel(primary.talk, { provider: "wa", phone: "5511900006666", primary: false });
    // No number on any channel: the card's.
    const card = await waiting({ wroteFrom: " " });
    await seedChannel(card.talk, { provider: "ig", phone: "5511900009999" });
    // A blank card and a number written from.
    const blankCard = await waiting({ cardPhone: "  " });
    // Fewer than four digits, and no number at all.
    const short = await waiting({ cardPhone: "12", wroteFrom: null });
    const none = await waiting({ cardPhone: null, wroteFrom: null });
    // A row that should not exist: the conversation names another customer's channel.
    const crossed = await waiting({});
    const stranger = await seedTalk(org, { name: "Another Synthetic Customer" });
    await pool.query(
      `UPDATE conversations
          SET customer_channel_id = (SELECT customer_channel_id FROM conversations WHERE id = $2)
        WHERE id = $1`,
      [crossed.talk.conversationId, stranger.conversationId],
    );
    await pool.query(
      `UPDATE customer_channels SET phone_number = '5511900005511'
        WHERE id = (SELECT customer_channel_id FROM conversations WHERE id = $1)`,
      [stranger.conversationId],
    );

    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    const tails = page.data.map((line) => [line.id, line.customer.phone_tail]);
    expect(tails).toEqual([
      [wroteFrom.id, "1234"],
      [primary.id, "7788"],
      [card.id, "0042"],
      [blankCard.id, "1234"],
      [short.id, null],
      [none.id, null],
      // Its own customer's other channel: never the stranger's number.
      [crossed.id, "1234"],
    ]);
    // One answer says the same of each as its line.
    for (const [id, tail] of tails) {
      expect((await detailOf(org, id!)).customer.phone_tail, id!).toBe(tail);
    }
  });

  it("says the kind of each answer, money first", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const proposal = (action: string) => ({ action, params: {}, idempotency_key: newId() });
    const kinds: Array<[string, string[]]> = [
      ["reply", []],
      ["reply", ["send-message"]],
      ["agenda", ["cancel-appointment"]],
      ["agenda", ["send-message", "waitlist-add"]],
      ["money", ["create-charge"]],
      ["money", ["create-appointment", "create-refund"]],
    ];
    let waitingMsAgo = 60 * MINUTE;
    for (const [, actions] of kinds) {
      await seedWaiting(org, { answer: { proposals: actions.map(proposal), waitingMsAgo } });
      waitingMsAgo -= MINUTE;
    }
    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data.map((line) => line.kind)).toEqual(kinds.map(([kind]) => kind));
  });

  it("marks the answer whose sending nobody confirmed, by what its last try left", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization();
    const me = await seedLogin(org, "operator");
    /** A try at sending it, as a decision records it; with what was noted of its end, if anything was. */
    const tried = async (id: string, msAgo: number, note?: Record<string, unknown>, by = org) => {
      const attempt = newId();
      await pool.query(
        `INSERT INTO audit_events
           (id, organization_id, entity_type, entity_id, action, actor_type, actor_id, after_json,
            created_at)
         VALUES ($1,$2,'execution',$3,'execution.send_attempted','user',$4,'{}'::jsonb,$5)`,
        [attempt, by, id, me, ago(msAgo)],
      );
      if (note) {
        await pool.query(
          `UPDATE executions
              SET result_payload = result_payload || jsonb_build_object('sending', $2::jsonb)
            WHERE id = $1`,
          [id, JSON.stringify({ attempt_id: attempt, in_doubt: false, ...note })],
        );
      }
    };
    const answer = async () => (await seedWaiting(org)).id;
    const expected = new Map<string, boolean>();

    expected.set(await answer(), false); // never tried
    const notSent = await answer();
    await tried(notSent, 5 * MINUTE, { unconfirmed: false });
    expected.set(notSent, false);
    const unknown = await answer();
    await tried(unknown, 5 * MINUTE, { unconfirmed: true });
    expected.set(unknown, true);
    const died = await answer();
    await tried(died, 5 * MINUTE);
    expected.set(died, true);
    // Its last try has no note: the one of the try before says nothing of it.
    const diedLater = await answer();
    await tried(diedLater, 9 * MINUTE, { unconfirmed: false });
    await tried(diedLater, 5 * MINUTE);
    expected.set(diedLater, true);
    // What another organization's trail holds under the same id says nothing here.
    const foreign = await answer();
    await tried(foreign, 5 * MINUTE, undefined, elsewhere);
    expected.set(foreign, false);

    const res = await get(queueUrl(org), asRole(org, "operator"));
    const page = bodyOf<Page>(res);
    expect(page.data).toHaveLength(expected.size);
    for (const line of page.data) {
      expect(line.send_unconfirmed, line.id).toBe(expected.get(line.id));
      // The answer itself says the same.
      expect((await detailOf(org, line.id)).send_unconfirmed, line.id).toBe(line.send_unconfirmed);
    }
    for (const word of NEVER_IN_A_LIST) expect(res.body, word).not.toContain(word);
  });

  it("says when the customer wrote again after the answer was prepared", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const quiet = await seedWaiting(org, { answer: { waitingMsAgo: 30 * MINUTE } });
    const moved = await seedWaiting(org, { answer: { waitingMsAgo: 20 * MINUTE } });
    await say(moved.talk, "customer", MSG_AFTER, 4 * MINUTE);
    // The AI's own message after the dispatch is not the customer writing.
    await say(quiet.talk, "ai", AI_TEXT, 4 * MINUTE);

    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data.map((line) => [line.id, line.customer_wrote_after])).toEqual([
      [quiet.id, false],
      [moved.id, true],
    ]);
    // The channel counts from the customer's newest message.
    near(page.data[1]!.reply_until, Date.now() - 4 * MINUTE + 24 * HOUR);
  });

  it("has no limit to reply on a channel without the rule, or without a channel", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedWaiting(org, { talk: { provider: "ig" }, answer: { waitingMsAgo: 30 * MINUTE } });
    await seedWaiting(org, { talk: { provider: null }, answer: { waitingMsAgo: 20 * MINUTE } });
    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data).toHaveLength(2);
    for (const line of page.data) {
      expect([line.reply_until, line.reply_until_day, line.reply_until_time]).toEqual([
        null,
        null,
        null,
      ]);
    }
  });

  it("no longer lists an answer past its limit, whatever its stored status", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const live = await seedWaiting(org, { answer: { waitingMsAgo: 24 * HOUR - 5 * MINUTE } });
    // Still `waiting_approval` in the database: the sweep has not reached it.
    await seedWaiting(org, { answer: { waitingMsAgo: 24 * HOUR + MINUTE } });

    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data.map((line) => line.id)).toEqual([live.id]);
    expect(page.pagination.total).toBe(1);
    const counts = bodyOf<Counts>(await get(summaryUrl(org), asRole(org, "operator")));
    expect(counts.waiting).toBe(1);
    near(counts.oldest_waiting_since, Date.now() - 24 * HOUR + 5 * MINUTE);
  });

  it("is read a page at a time, and brings a page out of range into range", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      ids.push((await seedWaiting(org, { answer: { waitingMsAgo: (60 - i) * MINUTE } })).id);
    }
    const read = async (query: string) =>
      bodyOf<Page>(await get(`${queueUrl(org)}${query}`, asRole(org, "operator")));

    const second = await read("?per_page=3&page=2");
    expect(second.data.map((line) => line.id)).toEqual(ids.slice(3, 6));
    expect(second.pagination).toEqual({ page: 2, per_page: 3, total: 7, total_pages: 3 });
    expect((await read("?per_page=3&page=3")).data.map((line) => line.id)).toEqual(ids.slice(6));
    const past = await read("?per_page=3&page=9");
    expect(past.data).toEqual([]);
    expect(past.pagination.total).toBe(7);
    expect((await read("?per_page=1000")).pagination.per_page).toBe(100);
    expect((await read("?per_page=0&page=-4")).pagination).toMatchObject({ page: 1, per_page: 1 });
    expect((await read("?per_page=x&page=y")).pagination).toMatchObject({ page: 1, per_page: 25 });
  });

  it("is empty, with its clock, when nothing waits", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const page = bodyOf<Page>(await get(queueUrl(org), asRole(org, "operator")));
    expect(page.data).toEqual([]);
    expect(page.pagination).toEqual({ page: 1, per_page: 25, total: 0, total_pages: 1 });
    expect(page.timezone).toBe(SAO_PAULO);
  });
});

// ---------------------------------------------------------------------------
// The count
// ---------------------------------------------------------------------------

describe("the count", () => {
  it("counts what waits and since when, and the conversations that wait for a person", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedWaiting(org, { answer: { waitingMsAgo: 2 * HOUR } });
    await seedWaiting(org, { answer: { waitingMsAgo: 5 * MINUTE } });
    await seedWaiting(org, { answer: { status: "rejected" } });
    await seedTalk(org, { owner: "queue" });
    const asks = await seedTalk(org, { owner: "user" });
    await say(asks, "customer", MSG_FIRST, 9 * MINUTE);
    const answered = await seedTalk(org, { owner: "user" });
    await say(answered, "customer", MSG_FIRST, 9 * MINUTE);
    await say(answered, "ai", AI_TEXT, 8 * MINUTE);
    const closed = await seedTalk(org, { owner: "queue", status: "closed" });
    await say(closed, "customer", MSG_FIRST, 9 * MINUTE);

    const res = await get(summaryUrl(org), asRole(org, "operator"));
    const counts = bodyOf<Counts>(res);
    expect(sorted(counts)).toEqual([
      "conversations_needs_reply",
      "conversations_waiting_person",
      "now",
      "oldest_waiting_since",
      "timezone",
      "today",
      "waiting",
    ]);
    expect(counts.waiting).toBe(2);
    expect(counts.conversations_waiting_person).toBe(3);
    // Of those, the ones whose last message is the customer's: not the ones the AI has.
    expect(counts.conversations_needs_reply).toBe(1);
    near(counts.oldest_waiting_since, Date.now() - 2 * HOUR);
    expect(counts.timezone).toBe(SAO_PAULO);
    for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME, "0042"]) {
      expect(res.body).not.toContain(word);
    }
  });

  it("is zero, with no instant, when nothing waits", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    expect(bodyOf<Counts>(await get(summaryUrl(org), asRole(org, "operator")))).toMatchObject({
      waiting: 0,
      oldest_waiting_since: null,
      conversations_waiting_person: 0,
      conversations_needs_reply: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// One answer
// ---------------------------------------------------------------------------

describe("one answer, with its conversation", () => {
  it("answers the customer, the AI's text, the conversation and what may be done", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id, firstMessageId } = await seedWaiting(org);

    const detail = await detailOf(org, id);
    expect(sorted(detail)).toEqual(DETAIL_KEYS);
    expect(detail).toMatchObject({
      id,
      kind: "reply",
      state: "waiting",
      customer: { id: talk.customerId, name: CUSTOMER_NAME, phone_tail: "1234" },
      channel: "whatsapp",
      conversation_id: talk.conversationId,
      customer_wrote_after: false,
      text: AI_TEXT,
      actions: [],
      decided_at: null,
      decided_day: null,
      decided_time: null,
      decided_by_me: false,
      timezone: SAO_PAULO,
    });
    expect(sorted(detail.conversation)).toEqual([
      "has_more",
      "id",
      "messages",
      "owner",
      "prepared_through_message_id",
    ]);
    expect(detail.conversation).toMatchObject({
      id: talk.conversationId,
      owner: "ai",
      has_more: false,
      prepared_through_message_id: firstMessageId,
    });
    expect(detail.conversation.messages).toHaveLength(1);
    expect(sorted(detail.conversation.messages[0]!)).toEqual([
      "at",
      "by_me",
      "day",
      "from",
      "id",
      "media",
      "person_name",
      "text",
      "time",
    ]);
    expect(detail.conversation.messages[0]).toMatchObject({
      id: firstMessageId,
      from: "customer",
      person_name: null,
      text: MSG_FIRST,
      media: null,
    });
    expect(detail.can).toEqual({
      approve: { allowed: true, because: null },
      edit: { allowed: true, because: null },
      run_actions: { allowed: true, because: null },
      reject: { allowed: true, because: null },
      // Nothing takes a conversation yet.
      take: { allowed: true, because: null },
    });
    // The whole phone is in no answer, the one of an answer included.
    const body = JSON.stringify(detail);
    for (const phone of [CARD_PHONE, CARD_PHONE_DIGITS, WROTE_FROM, "90000-0042"]) {
      expect(body).not.toContain(phone);
    }
  });

  it("says who spoke in each message, with a person's first name and no other", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const gone = await seedLogin(org, "admin", "test_login_gone", "Deleted Synthetic Person");
    await pool.query(
      `UPDATE people SET name = 'account_deleted', deleted_at = now()
        WHERE id = (SELECT person_id FROM memberships WHERE id = $1)`,
      [gone],
    );
    const elsewhere = await seedOrganization();
    const stranger = await seedLogin(elsewhere, "admin", "test_login_stranger", "Stranger Name");

    const { talk, id } = await seedWaiting(org);
    await say(talk, "ai", AI_TEXT, 9 * MINUTE);
    await say(talk, { membershipId: writer }, PERSON_TEXT, 8 * MINUTE);
    await say(talk, { membershipId: gone }, "from a deleted account", 7 * MINUTE);
    // A membership of another organization is nobody's name here.
    await say(talk, { membershipId: stranger }, "from elsewhere", 6 * MINUTE);

    const { messages } = (await detailOf(org, id)).conversation;
    expect(messages.map((message) => [message.from, message.person_name, message.text])).toEqual([
      ["customer", null, MSG_FIRST],
      ["ai", null, AI_TEXT],
      ["person", "Helena", PERSON_TEXT],
      ["person", null, "from a deleted account"],
      ["person", null, "from elsewhere"],
    ]);
    expect(JSON.stringify(messages)).not.toMatch(/Prado|Stranger|account_deleted/);
  });

  it("says that a media exists, with its caption, and opens nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id } = await seedWaiting(org);
    const media = (mime: string, caption: string | null) => [
      { media_key: "synthetic-media-key", mime_type: mime, filename: "file.bin", caption },
    ];
    await say(talk, "customer", null, 9 * MINUTE, { media: media("image/jpeg", CAPTION) });
    await say(talk, "customer", null, 8 * MINUTE, { media: media("audio/ogg", null) });
    await say(talk, "customer", null, 7 * MINUTE, { media: media("application/pdf", null) });
    await say(talk, "customer", null, 6 * MINUTE, { media: media("video/mp4", null) });
    await say(talk, "customer", null, 5 * MINUTE, { media: media("image/webp", null) });

    const detail = await detailOf(org, id);
    expect(
      detail.conversation.messages.slice(1).map((message) => [message.media, message.text]),
    ).toEqual([
      ["image", CAPTION],
      ["audio", null],
      ["document", null],
      ["video", null],
      ["sticker", null],
    ]);
    expect(JSON.stringify(detail)).not.toMatch(/synthetic-media-key|file\.bin|mime_type/);
  });

  it("shows the last fifty messages, the oldest first, and says that there are more", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id } = await seedWaiting(org);
    const ids: string[] = [];
    for (let i = 0; i < 59; i++) {
      ids.push(
        await say(talk, i % 2 ? "ai" : "customer", `message ${i}`, (9 * MINUTE * (59 - i)) / 59),
      );
    }
    const { conversation } = await detailOf(org, id);
    expect(conversation.messages.map((message) => message.id)).toEqual(ids.slice(-50));
    expect(conversation.has_more).toBe(true);
    // The message the answer was prepared from is older than the fifty shown.
    expect(conversation.prepared_through_message_id).toBeNull();
  });

  it("orders by when the server recorded each message, and shows when it was sent", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id } = await seedWaiting(org);
    // Recorded later, though the channel stamped it earlier: a delivery that arrived late.
    const answer = await say(talk, "ai", AI_TEXT, 5 * MINUTE);
    const late = await say(talk, "customer", MSG_AFTER, 3 * MINUTE, { stampedMsAgo: 8 * MINUTE });
    const unstamped = await say(talk, "customer", "no stamp", 2 * MINUTE, { stampedMsAgo: null });

    const detail = await detailOf(org, id);
    const shown = detail.conversation.messages.slice(1);
    expect(shown.map((message) => message.id)).toEqual([answer, late, unstamped]);
    near(shown[1]!.at, Date.now() - 8 * MINUTE);
    near(shown[2]!.at, Date.now() - 2 * MINUTE);
    const saoPaulo = (iso: string) =>
      new Date(Date.parse(iso) - 3 * HOUR).toISOString().slice(0, 16).split("T");
    for (const message of detail.conversation.messages) {
      expect([message.day, message.time]).toEqual(saoPaulo(message.at));
    }
    // What the customer wrote after the answer was prepared is new to it.
    expect(detail.customer_wrote_after).toBe(true);
    expect(detail.conversation.prepared_through_message_id).toBe(
      detail.conversation.messages[0]!.id,
    );
  });

  it("puts what approving would do in words, and never what the AI proposed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const serviceId = newId();
    await pool.query(
      `INSERT INTO services
         (id, organization_id, name, duration_minutes, price_amount, max_concurrent, currency, is_active)
       VALUES ($1,$2,'Example Service',60,'120.50',1,'BRL',true)`,
      [serviceId, org],
    );
    const proposal = (serviceIdAsked: string, key: string) => ({
      action: "create-appointment",
      params: {
        calendar_id: "anything",
        service_id: serviceIdAsked,
        customer_name: PROPOSAL_NAME,
        customer_phone: PROPOSAL_PHONE,
        date: "2030-01-10",
        start_time: "10:00",
      },
      idempotency_key: key,
    });
    const known = await seedWaiting(org, {
      answer: { proposals: [proposal(serviceId, "b".repeat(64))] },
    });
    const unknown = await seedWaiting(org, {
      answer: { proposals: [proposal(newId(), "c".repeat(64))] },
    });

    const runnable = await detailOf(org, known.id);
    expect(runnable.kind).toBe("agenda");
    expect(runnable.actions).toEqual([
      {
        type: "book",
        service: {
          id: serviceId,
          name: "Example Service",
          duration_minutes: 60,
          price_cents: 12050,
          currency: "BRL",
        },
        professional: null,
        date: "2030-01-10",
        start_time: "10:00",
        appointment: null,
        runnable: true,
        problem: null,
        outcome: null,
        appointment_id: null,
      },
    ]);
    expect(runnable.can.run_actions).toEqual({ allowed: true, because: null });

    const refused = await detailOf(org, unknown.id);
    expect(refused.actions).toEqual([
      {
        type: "book",
        service: null,
        professional: null,
        date: null,
        start_time: null,
        appointment: null,
        runnable: false,
        problem: "service_unknown",
        outcome: null,
        appointment_id: null,
      },
    ]);
    expect(refused.can.run_actions).toEqual({ allowed: false, because: "action_not_runnable" });
    // The answer can still be sent without the action.
    expect(refused.can.approve.allowed).toBe(true);

    for (const detail of [runnable, refused]) {
      const body = JSON.stringify(detail);
      for (const word of [PROPOSAL_NAME, PROPOSAL_PHONE, "Onix", "customer_phone", "calendar_id"]) {
        expect(body).not.toContain(word);
      }
      expect(body).not.toMatch(/proposals|params|idempotency_key|b{64}|c{64}|handoff|Rubi/);
    }
  });

  it("says what became of each action: done, left out, or not run", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const booked = newId();
    const proposal = (key: string) => ({
      action: "create-appointment",
      params: { service_id: newId(), customer_name: PROPOSAL_NAME, date: "2030-01-10" },
      idempotency_key: key,
    });
    const outcomeOf = async (answer: AnswerSeed) => {
      const { id } = await seedWaiting(org, { answer: { waitingMsAgo: HOUR, ...answer } });
      return (await detailOf(org, id)).actions.map((action) => [
        action["outcome"],
        action["appointment_id"],
      ]);
    };
    const sent = { status: "done", decidedMsAgo: MINUTE, delivery: { status: "sent" } };

    // The decision recorded the action as made, with the appointment it made.
    expect(
      await outcomeOf({
        ...sent,
        proposals: [proposal("key-made"), proposal("key-other")],
        results: [
          {
            action: "create-appointment",
            status: "success",
            appointment_id: booked,
            idempotency_key: "key-made",
          },
        ],
      }),
    ).toEqual([
      ["done", booked],
      // Sent, with nothing recorded of this one: it was left out.
      ["skipped", null],
    ]);
    // Refused by the channel after the action was made: what it made stays.
    expect(
      await outcomeOf({
        status: "error",
        decidedMsAgo: MINUTE,
        proposals: [proposal("key-kept")],
        results: [
          {
            action: "create-appointment",
            status: "success",
            appointment_id: booked,
            idempotency_key: "key-kept",
          },
        ],
      }),
    ).toEqual([["done", booked]]);
    // A result that is no success is no action made.
    expect(
      await outcomeOf({
        proposals: [proposal("key-held")],
        results: [
          {
            action: "create-appointment",
            status: "slot_conflict",
            reason: "slot_taken",
            idempotency_key: "key-held",
          },
        ],
      }),
    ).toEqual([[null, null]]);
    // Rejected: nothing was run, and nothing was left out of a sending.
    expect(await outcomeOf({ status: "rejected", proposals: [proposal("key-none")] })).toEqual([
      [null, null],
    ]);
  });

  it("says what may be done now, and why not", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "admin");
    const allowed = { allowed: true, because: null };
    const no = (because: string) => ({ allowed: false, because });
    const canOf = async (
      over: Parameters<typeof seedWaiting>[1],
      headers: Record<string, string> = asRole(org, "operator"),
    ) => (await detailOf(org, (await seedWaiting(org, over)).id, headers)).can;

    // The conversation is in the team's hands: only a rejection is left.
    const withPeople = await canOf({ talk: { owner: "queue" } });
    expect(withPeople.approve).toEqual(no("conversation_with_people"));
    expect(withPeople.edit).toEqual(no("conversation_with_people"));
    expect(withPeople.reject).toEqual(allowed);

    // The customer's last message is 24 hours old, less the minute the server keeps.
    const closing = await canOf({ answer: { waitingMsAgo: 24 * HOUR - 90_000 } });
    expect(closing.approve).toEqual(no("window_closed"));
    expect(closing.edit).toEqual(no("window_closed"));
    expect(closing.reject).toEqual(allowed);
    const open = await canOf({ answer: { waitingMsAgo: 24 * HOUR - 5 * MINUTE } });
    expect(open.approve).toEqual(allowed);

    expect((await canOf({ talk: { cardPhone: null, wroteFrom: null } })).approve).toEqual(
      no("no_recipient"),
    );
    expect((await canOf({ talk: { cardPhone: " ", wroteFrom: "" } })).edit).toEqual(
      no("no_recipient"),
    );
    // A number on the card alone, or on the customer's primary channel alone, is one to send to.
    expect((await canOf({ talk: { wroteFrom: null } })).approve).toEqual(allowed);
    const onChannel = await seedWaiting(org, { talk: { cardPhone: null, wroteFrom: null } });
    await seedChannel(onChannel.talk, { provider: "wa", phone: "5511900007788" });
    expect((await detailOf(org, onChannel.id)).can.approve).toEqual(allowed);
    expect((await canOf({ talk: { connection: "revoked" } })).approve).toEqual(
      no("channel_not_connected"),
    );

    // No text of the AI: it cannot be approved as it is, and can be sent after an edit.
    const empty = await canOf({ answer: { text: "  " } });
    expect(empty.approve).toEqual(no("empty_text"));
    expect(empty.edit).toEqual(allowed);

    // An answer that charges is decided by an admin.
    const money = { proposals: [{ action: "create-charge", params: {}, idempotency_key: "k" }] };
    const below = await canOf({ answer: money });
    expect(below.approve).toEqual(no("needs_admin"));
    expect(below.edit).toEqual(no("needs_admin"));
    expect(below.reject).toEqual(allowed);
    expect((await canOf({ answer: money }, asRole(org, "admin"))).approve).toEqual(allowed);

    // An action this server does not know cannot be run.
    const strange = { proposals: [{ action: "do-something", params: {}, idempotency_key: "k" }] };
    expect((await canOf({ answer: strange })).run_actions).toEqual(no("action_not_runnable"));
  });

  it("says that the business cannot send when it has no channel account", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org, { talk: { tenant: false } });
    expect((await detailOf(org, id)).can.approve).toEqual({
      allowed: false,
      because: "channel_not_connected",
    });
  });

  it("reads a decided answer the same way, with what happened and nothing allowed", async () => {
    const org = await seedOrganization();
    const me = await seedLogin(org, "operator");
    const other = await seedLogin(org, "admin");
    const nothing = (because: string) => ({ allowed: false, because });
    const decided = async (
      answer: AnswerSeed,
      decision?: [Parameters<typeof seedDecision>[2], string],
    ) => {
      const { talk, id } = await seedWaiting(org, { answer: { waitingMsAgo: HOUR, ...answer } });
      if (decision) {
        await seedDecision(talk, id, decision[0], { membershipId: decision[1] }, 2 * MINUTE);
      }
      return detailOf(org, id);
    };

    const sent = await decided(
      { status: "done", decidedMsAgo: 2 * MINUTE, delivery: { status: "sent" }, text: "edited" },
      ["execution.edited", me],
    );
    expect(sent).toMatchObject({ state: "sent", text: "edited", decided_by_me: true });
    near(sent.decided_at, Date.now() - 2 * MINUTE);
    near(sent.waiting_since, Date.now() - HOUR);
    expect(ms(sent.expires_at) - ms(sent.waiting_since)).toBe(24 * HOUR);
    expect(sent.can).toEqual({
      approve: nothing("not_waiting"),
      edit: nothing("not_waiting"),
      run_actions: nothing("not_waiting"),
      reject: nothing("not_waiting"),
      take: nothing("not_waiting"),
    });

    const byAnother = await decided({ status: "done", decidedMsAgo: 2 * MINUTE }, [
      "execution.approved",
      other,
    ]);
    expect(byAnother).toMatchObject({ state: "sent", decided_by_me: false });

    const refused = await decided({ status: "error", decidedMsAgo: 2 * MINUTE }, [
      "execution.approved",
      me,
    ]);
    expect(refused).toMatchObject({ state: "not_delivered", decided_by_me: true });

    expect(refused.send_unconfirmed).toBe(false);

    // Ended as an error, before the approvals had their rules, by a gateway that did not say.
    for (const [error_code, unconfirmed] of [
      ["UNKNOWN", true],
      ["META_UNAVAILABLE", true],
      ["RATE_LIMITED", false],
    ] as const) {
      const older = await decided(
        {
          status: "error",
          decidedMsAgo: 2 * MINUTE,
          delivery: { status: "failed_retryable_exhausted", error_code },
        },
        ["execution.approved", me],
      );
      expect(older, error_code).toMatchObject({
        state: "not_delivered",
        send_unconfirmed: unconfirmed,
      });
    }

    // Recorded as done though nothing left: the customer received nothing.
    const skipped = await decided(
      {
        status: "done",
        decidedMsAgo: 2 * MINUTE,
        delivery: { status: "skipped_missing_recipient" },
      },
      ["execution.approved", me],
    );
    expect(skipped.state).toBe("not_delivered");

    const rejected = await decided({ status: "rejected" }, ["execution.rejected", other]);
    expect(rejected).toMatchObject({ state: "rejected", decided_by_me: false });
    near(rejected.decided_at, Date.now() - 2 * MINUTE);

    const cancelled = await decided({ status: "cancelled" });
    expect(cancelled).toMatchObject({ state: "cancelled", decided_by_me: false });
    expect(cancelled.decided_at).not.toBeNull();

    const expired = await decided({ status: "expired", waitingMsAgo: 30 * HOUR });
    expect(expired).toMatchObject({ state: "expired", decided_by_me: false });
    expect(expired.decided_at).toBe(expired.expires_at);
    expect([expired.decided_day, expired.decided_time]).toEqual([
      expired.expires_day,
      expired.expires_time,
    ]);
  });

  it("reads who decided, and when, from the mark the decision left on the answer", async () => {
    const org = await seedOrganization();
    const me = await seedLogin(org, "operator");
    const other = await seedLogin(org, "admin");
    const partner = await partnerOwning(org);
    const person = await personOf(partner, org, "operator", ["approvals"]);
    const at = ago(3 * MINUTE).toISOString();
    // As a decision leaves it: the mark in the payload, the instant it came to
    // wait untouched, and here no event of the audit trail at all.
    const marked = async (status: string, decision: Record<string, unknown>) =>
      (
        await seedWaiting(org, {
          answer: { status, waitingMsAgo: HOUR, mark: false, decision },
        })
      ).id;

    const sent = await marked("done", {
      action: "approved",
      outcome: "sent",
      at,
      by: { kind: "user", id: me },
      actions: "run",
    });
    const mine = await detailOf(org, sent);
    expect(mine).toMatchObject({ state: "sent", decided_at: at, decided_by_me: true });
    near(mine.waiting_since, Date.now() - HOUR);
    expect((await detailOf(org, sent, asRole(org, "admin"))).decided_by_me).toBe(false);
    expect((await detailOf(org, sent, bearer(person.token))).decided_by_me).toBe(false);

    const refused = await marked("error", {
      action: "edited",
      outcome: "not_delivered",
      at,
      by: { kind: "user", id: other },
    });
    expect(await detailOf(org, refused)).toMatchObject({
      state: "not_delivered",
      decided_at: at,
      decided_by_me: false,
    });

    const byPerson = await marked("rejected", {
      action: "rejected",
      outcome: "rejected",
      at,
      by: { kind: "partner_person", id: person.personId },
      reason_code: "wrong_tone",
    });
    expect(await detailOf(org, byPerson, bearer(person.token))).toMatchObject({
      state: "rejected",
      decided_at: at,
      decided_by_me: true,
    });
    // The same id under the other kind of author is not this caller.
    const otherKind = await marked("rejected", {
      action: "rejected",
      outcome: "rejected",
      at,
      by: { kind: "user", id: person.personId },
    });
    expect((await detailOf(org, otherKind, bearer(person.token))).decided_by_me).toBe(false);

    // Completed afterwards, with nobody to name: sent, and nobody's own.
    const recovered = await marked("done", {
      action: "approved",
      outcome: "sent",
      at,
      by: null,
      recovered: true,
    });
    expect(await detailOf(org, recovered)).toMatchObject({
      state: "sent",
      decided_at: at,
      decided_by_me: false,
    });
    // Nothing of the mark itself is answered.
    expect(JSON.stringify(mine)).not.toMatch(/reason_code|recovered|"by"/);
  });

  it("takes no payload for a decision unless it carries a whole mark", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    for (const decision of [
      { action: "approved", outcome: "sent" },
      { action: "approved", outcome: "sent", at: "not an instant", by: null },
      { action: "approved", outcome: "sent", at: new Date().toISOString(), by: { kind: "user" } },
    ]) {
      const { id } = await seedWaiting(org, {
        answer: { status: "done", mark: false, mode: "autonomous_supervised", decision },
      });
      expect(
        (await get(answerUrl(org, id), asRole(org, "operator"))).statusCode,
        JSON.stringify(decision),
      ).toBe(404);
    }
  });

  it("reads as cancelled an answer whose wait the staff ended, with nothing else recorded", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org, {
      answer: { status: "cancelled", mark: false, waitingMsAgo: HOUR },
    });
    const detail = await detailOf(org, id);
    expect(detail).toMatchObject({ state: "cancelled", decided_by_me: false });
    near(detail.waiting_since, Date.now() - HOUR);
    for (const permission of Object.values(detail.can)) {
      expect(permission).toEqual({ allowed: false, because: "not_waiting" });
    }
  });

  it("is expired by the clock from its limit on, whatever its stored status", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    // Still `waiting_approval` in the database.
    const { id } = await seedWaiting(org, { answer: { waitingMsAgo: 24 * HOUR + 30_000 } });
    const detail = await detailOf(org, id);
    expect(detail.state).toBe("expired");
    expect(detail.decided_at).toBe(detail.expires_at);
    for (const permission of Object.values(detail.can)) {
      expect(permission).toEqual({ allowed: false, because: "not_waiting" });
    }
  });

  it("tells a decision of a partner's person as that person's own", async () => {
    const org = await seedOrganization();
    const partner = await partnerOwning(org);
    const me = await personOf(partner, org, "operator", ["approvals"]);
    const colleague = await personOf(partner, org, "operator", ["approvals"]);
    const { talk, id } = await seedWaiting(org, {
      answer: { status: "rejected", waitingMsAgo: HOUR },
    });
    await seedDecision(
      talk,
      id,
      "execution.rejected",
      { partnerId: partner.partnerId, personId: me.personId },
      MINUTE,
    );
    expect((await detailOf(org, id, bearer(me.token))).decided_by_me).toBe(true);
    expect((await detailOf(org, id, bearer(colleague.token))).decided_by_me).toBe(false);
  });

  it("answers an execution that never waited for a person as one that does not exist", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const missing = await get(answerUrl(org, newId()), asRole(org, "operator"));
    expect(missing.statusCode).toBe(404);
    // The AI answered by itself or failed; or the run was stopped while it worked.
    const never: Array<[string, boolean]> = [
      ["done", true],
      ["error", true],
      ["cancelled", false],
      ["dead_letter", false],
      ["processing", false],
      ["timeout", false],
    ];
    for (const [status, completed] of never) {
      const { id } = await seedWaiting(org, {
        answer: { status, completed, mark: false, mode: "autonomous_supervised" },
      });
      const res = await get(answerUrl(org, id), asRole(org, "operator"));
      expect(res.statusCode, status).toBe(404);
      expect(errorOf(res).code, status).toBe("NOT_FOUND");
      for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME]) expect(res.body).not.toContain(word);
    }
  });

  it("refuses an id that is no id, before anything is read", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await withoutTables(ANSWER_TABLES, async () => {
      const res = await get(answerUrl(org, "not-an-id"), asRole(org, "operator"));
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
    });
  });
});

// ---------------------------------------------------------------------------
// The log, and what a read writes
// ---------------------------------------------------------------------------

describe("what a read leaves behind", () => {
  it("nothing a customer wrote, no name and no phone reaches a log line", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const partner = await partnerOwning(org);
    const { talk, id } = await seedWaiting(org, {
      answer: {
        proposals: [
          {
            action: "create-appointment",
            params: { customer_name: PROPOSAL_NAME, customer_phone: PROPOSAL_PHONE },
            idempotency_key: "d".repeat(64),
          },
        ],
      },
    });
    await say(talk, { membershipId: writer }, PERSON_TEXT, 5 * MINUTE);
    await say(talk, "customer", MSG_AFTER, 4 * MINUTE, {
      media: [{ media_key: "key", mime_type: "image/png", filename: null, caption: CAPTION }],
    });
    logLines.length = 0;

    const operator = asRole(org, "operator");
    // Every read, answered and refused, and what a caller should never put in an address.
    const said = encodeURIComponent(MSG_FIRST);
    expect((await get(queueUrl(org), operator)).statusCode).toBe(200);
    expect((await get(`${queueUrl(org)}?q=${said}&name=Marina`, operator)).statusCode).toBe(200);
    expect((await get(summaryUrl(org), operator)).statusCode).toBe(200);
    expect((await get(`${answerUrl(org, id)}?note=${said}`, operator)).statusCode).toBe(200);
    expect((await get(answerUrl(org, newId()), operator)).statusCode).toBe(404);
    expect((await get(answerUrl(org, "not-an-id"), operator)).statusCode).toBe(400);
    expect((await get(answerUrl(org, id), asRole(org, "professional_viewer"))).statusCode).toBe(
      403,
    );
    expect((await get(answerUrl(org, id), bearer(partner.key))).statusCode).toBe(403);
    // A read that fails in the database, with every table of an answer in turn.
    for (const table of ["message_records", "customers", "audit_events"]) {
      await withoutTables([table], async () => {
        expect((await get(answerUrl(org, id), operator)).statusCode, table).toBe(500);
        if (table !== "audit_events") {
          expect((await get(queueUrl(org), operator)).statusCode, table).toBe(500);
        }
      });
    }

    expect(logLines.length).toBeGreaterThan(20);
    const log = logLines.join("\n");
    for (const word of NEVER_LOGGED) expect(log, word).not.toContain(word);
    expect(log).not.toContain(said);
    // The lines are there, with the ids a line may carry.
    expect(log).toContain(`/approvals/${id}`);
  });

  it("writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org);
    const snapshot = async () =>
      JSON.stringify(
        (
          await pool.query(
            `SELECT (SELECT count(*) FROM audit_events) AS audits,
                    (SELECT count(*) FROM message_records) AS messages,
                    (SELECT count(*) FROM calendars) AS calendars,
                    (SELECT json_agg(e ORDER BY e.id) FROM executions e
                      WHERE e.organization_id = $1) AS executions,
                    (SELECT json_agg(c ORDER BY c.id) FROM conversations c
                      WHERE c.organization_id = $1) AS conversations`,
            [org],
          )
        ).rows,
      );
    const before = await snapshot();
    for (const [name, url] of readsOf(org, id)) {
      expect((await get(url!, asRole(org, "operator"))).statusCode, name).toBe(200);
    }
    expect(await snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Measured, on request
// ---------------------------------------------------------------------------

describe("measured", () => {
  it.skipIf(!process.env.APPROVALS_MEASURE)(
    "the queue with 500 answers waiting, and one answer with 5,000 messages behind it",
    async () => {
      const org = await seedOrganization();
      await seedLogin(org, "operator");
      const operator = asRole(org, "operator");

      // 500 answers, each on its own conversation of 12 messages.
      for (let i = 0; i < 500; i++) {
        const talk = await seedTalk(org, { name: `Synthetic Customer ${i}` });
        await pool.query(
          `INSERT INTO message_records
             (id, conversation_key, external_message_id, direction, content_text,
              message_created_at, sender_snapshot_json)
           SELECT gen_uuid_v7(), $1, 'bulk_' || n,
                  CASE WHEN n % 2 = 0 THEN 'incoming' ELSE 'outgoing' END, 'synthetic message',
                  now() - interval '2 hours', '{}'::jsonb
             FROM generate_series(1, 12) n`,
          [talk.key],
        );
        const answer = await seedAnswer(talk, { waitingMsAgo: (600 - i) * 1000 });
        // One in five was tried and not confirmed.
        if (i % 5 === 0) {
          await pool.query(
            `INSERT INTO audit_events
               (organization_id, entity_type, entity_id, action, actor_type, after_json)
             VALUES ($1,'execution',$2,'execution.send_attempted','user','{}'::jsonb)`,
            [org, answer],
          );
        }
      }
      // The trail of a business that has worked for a while.
      await pool.query(
        `INSERT INTO audit_events
           (organization_id, entity_type, entity_id, action, actor_type, after_json)
         SELECT $1, 'execution', gen_uuid_v7(), 'execution.send_attempted', 'user', '{}'::jsonb
           FROM generate_series(1, 50000)`,
        [org],
      );
      // One answer whose conversation has 5,000 messages.
      const long = await seedWaiting(org, { answer: { waitingMsAgo: 5 * MINUTE } });
      await pool.query(
        `INSERT INTO message_records
           (id, conversation_key, external_message_id, direction, content_text,
            message_created_at, sender_snapshot_json)
         SELECT gen_uuid_v7(), $1, 'bulk_' || n,
                CASE WHEN n % 2 = 0 THEN 'incoming' ELSE 'outgoing' END,
                'synthetic message ' || n, now() - interval '3 hours', '{}'::jsonb
           FROM generate_series(1, 5000) n`,
        [long.talk.key],
      );
      await pool.query(`ANALYZE`);

      const time = async (url: string) => {
        const samples: number[] = [];
        for (let i = 0; i < 15; i++) {
          const started = performance.now();
          expect((await get(url, operator)).statusCode).toBe(200);
          samples.push(performance.now() - started);
        }
        samples.sort((a, b) => a - b);
        return `median ${samples[7]!.toFixed(1)} ms, slowest ${samples[14]!.toFixed(1)} ms`;
      };
      const lines = [
        `queue, first page of 25 of 501: ${await time(queueUrl(org))}`,
        `queue, a page of 100: ${await time(`${queueUrl(org)}?per_page=100`)}`,
        `queue, the last page of 25: ${await time(`${queueUrl(org)}?page=21`)}`,
        `count: ${await time(summaryUrl(org))}`,
        `one answer, 5,001 messages behind it: ${await time(answerUrl(org, long.id))}`,
      ];
      const plan = await pool.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
         SELECT id FROM executions
          WHERE organization_id = $1 AND status = 'waiting_approval'
            AND completed_at > now() - interval '24 hours'
          ORDER BY completed_at ASC, id ASC LIMIT 25`,
        [org],
      );
      process.stdout.write(
        `\nAPPROVALS MEASURED\n${lines.join("\n")}\n` +
          `${plan.rows.map((row) => Object.values(row)[0]).join("\n")}\n`,
      );
      const page = bodyOf<Page>(await get(queueUrl(org), operator));
      expect(page.pagination.total).toBe(501);
    },
    600_000,
  );
});
