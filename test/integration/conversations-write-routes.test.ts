/**
 * Integration test — what a person of the team writes in a conversation, over
 * HTTP, against Postgres and Redis:
 *
 *   /api/v1/organizations/{organization_id}/conversations/{id}/messages       POST
 *   /api/v1/organizations/{organization_id}/conversations/{id}/return-to-ai   POST
 *   /api/v1/organizations/{organization_id}/approvals/{id}/reject             `then: "take"`
 *
 * What is sent reaches a real person's phone. What must hold, and is raced
 * here against a real database:
 *
 *  - a message typed once reaches the customer once, or the person is told
 *    that nobody knows: the same press twice, a lost answer, a gateway that
 *    does not answer, a record that fails after the message left, a process
 *    that died;
 *  - a message whose `client_message_id` is already recorded is answered
 *    before anything else is judged: it is never refused as moved by itself;
 *  - two people writing at the same instant: the second has to see the first;
 *  - who has the conversation: the first to write, its owner and its status
 *    written together, and a colleague may still write;
 *  - given back, the AI answers the customer's next message and none of the
 *    ones already there, and reads who really wrote each message;
 *  - the AI never speaks in a conversation a person has;
 *  - a professional, another business, a partner key and a person without the
 *    module write nothing;
 *  - no text, name or phone in a log line, an audit event or the kept answer
 *    of a write.
 *
 * The gateway is replaced by one that behaves as the real one was read to:
 * it keeps the key of a message only once the message is accepted, answers a
 * repeat of the same key and text with what it answered first and delivers
 * nothing more, and refuses the same key with another text. After a sending
 * that failed, the next one under the same key is delivered and answered as a
 * failure. As `newer` it keeps the key before it sends, with the codes that
 * says it by. What it delivered is what the customer received.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/conversations-write-routes.test.ts
 */
import { vi } from "vitest";

type GatewayAnswer =
  | { status: "sent"; channel: string; message_id: string; provider_message_id: string }
  | { status: "error"; code: string; message: string };
/** What the gateway does with one request it would otherwise accept. */
type Step = (accept: () => GatewayAnswer) => Promise<GatewayAnswer> | GatewayAnswer;

const gateway = vi.hoisted(() => {
  const state = {
    /** Every request that reached the gateway. */
    calls: [] as Array<{ to: string; text: string; key: string; requestId?: string }>,
    /** What the customer received. */
    delivered: [] as Array<{ to: string; text: string; key: string; requestId?: string }>,
    /** The keys of the messages it accepted, with their text and its answer. */
    kept: new Map<string, { text: string; answer: unknown }>(),
    /** What it does with the next requests, in order; then it accepts. */
    script: [] as unknown[],
    /** Of today's gateway, the names a failed sending was recorded under: the next one collides. */
    failed: new Set<string>(),
    /** A newer gateway: it keeps a message's name before it calls the channel. */
    newer: false,
    /** Of a newer one, the names with a request running, or that ended with nobody knowing. */
    held: new Map<string, { text: string; running: boolean }>(),
    n: 0,
  };
  const send = async (input: {
    body: { to: string; content: { body: string } };
    idempotencyKey: string;
    requestId?: string;
  }) => {
    const call = {
      to: input.body.to,
      text: input.body.content.body,
      key: input.idempotencyKey,
      requestId: input.requestId,
    };
    state.calls.push(call);
    const known = state.kept.get(call.key);
    if (known) {
      if (known.text === call.text) return known.answer;
      return { status: "error", code: "IDEMPOTENCY_CONFLICT", message: "key reused" };
    }
    const held = state.held.get(call.key);
    if (held) {
      const code =
        held.text !== call.text
          ? "IDEMPOTENCY_CONFLICT"
          : held.running
            ? "IDEMPOTENCY_IN_PROGRESS"
            : "SEND_OUTCOME_UNKNOWN";
      return { status: "error", code, message: "held" };
    }
    const accept = () => {
      state.n++;
      const answer = {
        status: "sent",
        channel: "whatsapp",
        message_id: `msg_test_${state.n}`,
        provider_message_id: `wamid.test.${state.n}`,
      };
      state.kept.set(call.key, { text: call.text, answer });
      state.delivered.push(call);
      return answer;
    };
    const step = state.script.shift() as ((accept: () => unknown) => unknown) | undefined;
    if (state.newer) {
      state.held.set(call.key, { text: call.text, running: true });
      const answer = (await (step ? step(accept) : accept())) as { code?: string };
      if (state.kept.has(call.key) || /REJECTED|RATE_LIMITED/.test(answer.code ?? "")) {
        state.held.delete(call.key);
      } else state.held.set(call.key, { text: call.text, running: false });
      return answer;
    }
    if (state.failed.has(call.key)) {
      // Delivered, and its record collides with the one of the first: answered as a failure.
      accept();
      state.kept.delete(call.key);
      return { status: "error", code: "INTERNAL", message: "collided" };
    }
    if (step) {
      const answer = (await step(accept)) as { code?: string };
      if (/META_|INTERNAL/.test(answer.code ?? "") && !state.kept.has(call.key)) {
        state.failed.add(call.key);
      }
      return answer;
    }
    // The key is kept only when the request ends: two requests with the same
    // key that overlap are both delivered.
    await new Promise((resolve) => setTimeout(resolve, 15));
    return accept();
  };
  return { state, send };
});
vi.mock("@/modules/channels/metaapi/client.js", () => ({ sendMessage: gateway.send }));

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as Complete from "@/modules/executions/complete-service.js";
import type * as Cutoff from "@/modules/orchestration/cutoff.js";
import type * as Orchestration from "@/modules/orchestration/repository.js";
import type * as PartnerService from "@/modules/partners/service.js";
import type * as StaffActions from "@/modules/staff-ops/actions.service.js";
import type * as Redis from "@/lib/redis.js";

import { talkSeeds, type Talk, type TalkSeed } from "./helpers/talks.js";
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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const CUSTOMER_NAME = "Marina Synthetic Duarte";
const PROFILE_NAME = "Zircao Profile Name";
const CARD_PHONE = "+5511900000042";
const WROTE_FROM = "+5511900001234";
const CUSTOMER_SAID = "Quartzo: bom dia, voces abrem no sabado?";
const CUSTOMER_SAID_AGAIN = "Granada: e no domingo tambem?";
const ANSWER = "Ametista: abrimos sim, das nove as treze.";
const OTHER_ANSWER = "Berilo: pode vir quando quiser.";
const AI_TEXT = "Topazio: um momento, por favor.";
const HELENA = "Helena Synthetic Prado";
const RUI = "Rui Synthetic Campos";
/** What no log line, audit event or kept answer may carry. */
const PRIVATE_WORDS = [
  CUSTOMER_NAME,
  "Marina",
  PROFILE_NAME,
  CARD_PHONE,
  CARD_PHONE.slice(1),
  WROTE_FROM,
  WROTE_FROM.slice(1),
  "Quartzo",
  "Granada",
  "Ametista",
  "Berilo",
  "Topazio",
  "Helena",
  "Campos",
];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let cutoff: typeof Cutoff;
let orchestration: typeof Orchestration;
let complete: typeof Complete;
let staff: typeof StaffActions;
let redis: ReturnType<typeof Redis.getRedis>;
let newId: () => string;
const logLines: string[] = [];

const seeds = talkSeeds(
  { pool: () => pool, newId: () => newId() },
  {
    customerName: CUSTOMER_NAME,
    cardPhone: CARD_PHONE,
    wroteFrom: WROTE_FROM,
    profileName: PROFILE_NAME,
  },
);
const { idAt, seedOrganization, seedTalk, say, recordChange, seedExecution } = seeds;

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
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.LOG_LEVEL = "trace";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
  // What the outbound seam reads before it calls the gateway. Obviously fake.
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
  process.env.META_API_BASE_URL = "http://test-meta-api.invalid";
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = "dummy-pem-not-used-in-test";
  process.env.META_API_TIMEOUT_MS = "12000";
  delete process.env.AI_SUGGESTION_TTL_HOURS;

  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
    write(line: string) {
      logLines.push(line);
    },
  };
  partners = await import("@/modules/partners/service.js");
  cutoff = await import("@/modules/orchestration/cutoff.js");
  orchestration = await import("@/modules/orchestration/repository.js");
  complete = await import("@/modules/executions/complete-service.js");
  staff = await import("@/modules/staff-ops/actions.service.js");
  redis = (await import("@/lib/redis.js")).getRedis();
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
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
  gateway.state.calls.length = 0;
  gateway.state.delivered.length = 0;
  gateway.state.kept.clear();
  gateway.state.script.length = 0;
  gateway.state.held.clear();
  gateway.state.failed.clear();
  gateway.state.newer = false;
  logLines.length = 0;
});

// ----- The gateway's behaviours -----

const script = (...steps: Step[]) => gateway.state.script.push(...steps);
const failure = (code: string): GatewayAnswer => ({
  status: "error",
  code,
  // The gateway's own sentence, which may repeat what it was sent.
  message: `could not send "${ANSWER}" to ${WROTE_FROM}`,
});
/** The gateway never answers, and nothing was delivered. */
const silent: Step = () => failure("UNKNOWN");
/** The message is delivered, and the gateway's answer never arrives. */
const deliveredThenSilent: Step = (accept) => {
  accept();
  return failure("UNKNOWN");
};
/**
 * The channel takes the message and its answer to the gateway is lost:
 * delivered, and nobody knows. A newer gateway says so with a word of its own.
 */
const lost: Step = (accept) => {
  accept();
  gateway.state.kept.delete(gateway.state.delivered.at(-1)!.key);
  return failure(gateway.state.newer ? "SEND_OUTCOME_UNKNOWN" : "META_UNAVAILABLE");
};
const answers =
  (code: string): Step =>
  () =>
    failure(code);

/** Holds the request inside the gateway until `open()`; `entered` resolves when it got there. */
function gate(): { step: Step; entered: Promise<void>; open: () => void } {
  let open!: () => void;
  let enter!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const entered = new Promise<void>((resolve) => (enter = resolve));
  return {
    step: async (accept) => {
      enter();
      await opened;
      return accept();
    },
    entered,
    open,
  };
}

/** The message is delivered, and then a table is gone: what is written there after it fails. */
const deliveredThenWithout =
  (table: string): Step =>
  async (accept) => {
    const answer = accept();
    await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    return answer;
  };
const bringBack = (table: string) =>
  pool.query(`ALTER TABLE ${table}_away RENAME TO ${table}`).then(() => undefined);

// ----- People -----

interface Person {
  membershipId: string;
  headers: Record<string, string>;
}

async function seedPerson(org: string, role = "operator", name = HELENA): Promise<Person> {
  const login = `login_${newId()}`;
  const member = await seedMember(pool, { organizationId: org, role, clerkUserId: login, name });
  return {
    membershipId: member.membershipId,
    headers: { "x-test-clerk-user": login, "x-test-clerk-organization": org },
  };
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

/** A partner that owns the organization, and its key, issued now. */
async function partnerOwning(org: string): Promise<{ id: string; key: string }> {
  const partner = await partners.createPartner(`Example Partner ${newId()}`, CLI);
  const issued = await partners.issueCredential(partner.id, "test key", CLI);
  await partners.linkOrganization(partner.id, org, CLI);
  return { id: partner.id, key: issued.key };
}

/** A person of the partner, with a token obtained by a grant and its redeem. */
async function personOf(partner: { key: string }, org: string, modules: string[]) {
  const grant = await app.inject({
    method: "POST",
    url: "/api/v1/partner/embed-grants",
    headers: bearer(partner.key),
    payload: {
      organization_id: org,
      person: { external_id: `person-${newId()}`, name: RUI, role: "operator" },
      modules,
      delivery: "direct",
    },
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const redeem = await app.inject({
    method: "POST",
    url: "/api/v1/embed/grants/redeem",
    headers: bearer(EMBED_SERVICE_SECRET),
    payload: { code: (grant.json() as { code: string }).code },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const body = redeem.json() as { access_token: string; person: { id: string } };
  const { rows } = await pool.query<{ membership_id: string }>(
    `SELECT membership_id FROM partner_people WHERE id = $1`,
    [body.person.id],
  );
  return {
    personId: body.person.id,
    membershipId: rows[0]!.membership_id,
    headers: bearer(body.access_token),
  };
}

// ----- A conversation the team has -----

interface Case {
  org: string;
  talk: Talk;
  id: string;
  /** The customer's message, the newest one. */
  seen: string;
  helena: Person;
}

async function seedCase(
  over: TalkSeed & { wroteMsAgo?: number; organizationStatus?: string } = {},
): Promise<Case> {
  const { wroteMsAgo, organizationStatus, ...talkOver } = over;
  const org = await seedOrganization("America/Sao_Paulo", organizationStatus);
  const helena = await seedPerson(org);
  const talk = await seedTalk(org, { owner: "queue", ...talkOver });
  if ((over.owner ?? "queue") !== "ai") {
    await recordChange(talk, "conversation.handoff_request_human", 5 * MINUTE, {
      reason: "asked",
    });
  }
  const seen = await say(talk, "customer", CUSTOMER_SAID, wroteMsAgo ?? 10 * MINUTE);
  return { org, talk, id: talk.conversationId, seen, helena };
}

const base = (org: string) => `/api/v1/organizations/${org}/conversations`;

const post = (
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  key = `key-${newId()}`,
): Promise<LightMyRequestResponse> =>
  app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": key }, payload });

interface MessageBody extends Record<string, unknown> {
  text: string;
  client_message_id: string;
  last_seen_message_id: string;
}
const messageOf = (c: Pick<Case, "seen">, over: Partial<MessageBody> = {}): MessageBody => ({
  text: ANSWER,
  client_message_id: newId(),
  last_seen_message_id: c.seen,
  ...over,
});

const reply = (
  c: Pick<Case, "org" | "id" | "helena">,
  body: Record<string, unknown>,
  headers = c.helena.headers,
  key?: string,
) => post(`${base(c.org)}/${c.id}/messages`, headers, body, key);

const giveBack = (
  c: Pick<Case, "org" | "id" | "helena" | "seen">,
  seen = c.seen,
  headers = c.helena.headers,
  key?: string,
) => post(`${base(c.org)}/${c.id}/return-to-ai`, headers, { last_seen_message_id: seen }, key);

interface Sent {
  message: { id: string; at: string; day: string; time: string };
  owner: string;
}
function sentOf(res: LightMyRequestResponse): Sent {
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as Sent;
}
function refusalOf(res: LightMyRequestResponse) {
  const { code, details } = (
    res.json() as { error: { code: string; details?: Record<string, unknown> } }
  ).error;
  return { status: res.statusCode, code, details };
}

// ----- Reading what was written -----

async function ownerOf(id: string) {
  const { rows } = await pool.query<{ owner: string; owner_id: string | null; status: string }>(
    `SELECT current_owner_type AS owner, current_owner_id::text AS owner_id, status
       FROM conversations WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}

async function outgoingOf(talk: Talk) {
  const { rows } = await pool.query<{
    id: string;
    content_text: string;
    sender: Record<string, unknown>;
  }>(
    `SELECT id, content_text, sender_snapshot_json AS sender FROM message_records
      WHERE conversation_key = $1 AND direction = 'outgoing' ORDER BY id`,
    [talk.key],
  );
  return rows;
}

interface AuditLine {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  after_json: Record<string, unknown> | null;
}
async function auditOf(org: string, action?: string): Promise<AuditLine[]> {
  const { rows } = await pool.query<AuditLine>(
    `SELECT action, actor_type, actor_id, reason_text, after_json FROM audit_events
      WHERE organization_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY created_at, id`,
    [org, action ?? null],
  );
  return rows;
}

/** Makes the tries at sending in a conversation old enough to be out of doubt. */
const ageTheTries = (id: string) =>
  pool.query(
    `UPDATE audit_events SET created_at = created_at - interval '5 minutes'
      WHERE entity_id = $1 AND action = 'conversation.send_attempted'`,
    [id],
  );

interface Detail {
  owner: string;
  with: { person_name: string | null } | null;
  messages: Array<{
    id: string;
    from: string;
    person_name: string | null;
    by_me: boolean;
    text: string | null;
  }>;
  events: Array<{ kind: string }>;
  can: Record<string, { allowed: boolean; because: string | null }>;
  pending_approval_id: string | null;
  send_unconfirmed: boolean;
  unconfirmed_messages: Array<{
    id: string;
    from: string;
    text: string | null;
    by_me: boolean;
    person_name: string | null;
    at: string;
    day: string;
    time: string;
    running_until: string | null;
  }>;
  now: string;
}
async function detailOf(c: Pick<Case, "org" | "id" | "helena">): Promise<Detail> {
  const res = await app.inject({
    method: "GET",
    url: `${base(c.org)}/${c.id}`,
    headers: c.helena.headers,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Detail;
}

/** The messages in doubt a person reads in the conversation now, by their names. */
const doubtsOf = async (c: Pick<Case, "org" | "id" | "helena">) =>
  (await detailOf(c)).unconfirmed_messages.map((one) => one.id);

/** The same message, by a person who read what is in doubt and chose to send all the same. */
const replyTold = async (
  c: Pick<Case, "org" | "id" | "helena">,
  body: Record<string, unknown>,
  headers = c.helena.headers,
) => reply(c, { ...body, unconfirmed_seen: await doubtsOf(c) }, headers);

async function waitingOf(c: Pick<Case, "org" | "helena">) {
  const res = await app.inject({
    method: "GET",
    url: `${base(c.org)}/waiting`,
    headers: c.helena.headers,
  });
  expect(res.statusCode, res.body).toBe(200);
  return (
    res.json() as {
      data: Array<{
        id: string;
        needs_reply: boolean;
        send_unconfirmed: boolean;
        last_reply: { person_name: string | null } | null;
      }>;
    }
  ).data;
}

/** The customer's message in an open window of the pipeline, as the channel's intake leaves it. */
async function openWindow(talk: Talk): Promise<string> {
  const { bufferWindowId } = await orchestration.openOrExtendBufferWindow({
    conversationId: talk.conversationId,
    conversationKey: talk.key,
    organizationId: talk.organizationId,
    channelConnectionId: null,
    bufferSeconds: 1,
  });
  return bufferWindowId;
}
const runCutoff = (talk: Talk, windowId: string) =>
  cutoff.handleCutoff({
    data: { buffer_window_id: windowId, conversation_id: talk.conversationId },
  } as never);

const executionsOf = async (id: string) =>
  (
    await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM executions WHERE conversation_id = $1 ORDER BY id`,
      [id],
    )
  ).rows;

const windowOf = async (windowId: string) =>
  (
    await pool.query<{ state: string; latest_execution_status: string | null }>(
      `SELECT state, latest_execution_status FROM buffer_windows WHERE id = $1`,
      [windowId],
    )
  ).rows[0]!;

// ===========================================================================

describe("a message a person writes", () => {
  it("goes to the number the customer wrote from, is shown at once, and names its writer", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    const sent = sentOf(await reply(c, body));

    expect(Object.keys(sent).sort()).toEqual(["message", "owner"]);
    expect(Object.keys(sent.message).sort()).toEqual(["at", "day", "id", "time"]);
    expect(sent.owner).toBe("person");
    expect(gateway.state.delivered).toHaveLength(1);
    expect(gateway.state.delivered[0]).toMatchObject({ to: WROTE_FROM, text: ANSWER });
    // The gateway is told the message's own name, inside its conversation.
    expect(gateway.state.delivered[0]!.key).toContain(body.client_message_id);
    expect(gateway.state.delivered[0]!.key).toContain(c.id);

    const detail = await detailOf(c);
    expect(detail.messages.at(-1)).toMatchObject({
      id: sent.message.id,
      from: "person",
      person_name: "Helena",
      text: ANSWER,
      at: sent.message.at,
    });
    expect(detail.owner).toBe("person");
    expect(detail.with).toEqual({ person_name: "Helena" });
    expect(await waitingOf(c)).toMatchObject([
      { id: c.id, needs_reply: false, last_reply: { person_name: "Helena" } },
    ]);

    // Owner and status together, and the membership, never a name.
    expect(await ownerOf(c.id)).toEqual({
      owner: "user",
      owner_id: c.helena.membershipId,
      status: "waiting_human",
    });
    expect((await outgoingOf(c.talk))[0]!.sender).toEqual({
      actor: "person",
      membership_id: c.helena.membershipId,
      client_message_id: body.client_message_id,
    });
    expect(await auditOf(c.org, "conversation.person_replied")).toEqual([
      {
        action: "conversation.person_replied",
        actor_type: "user",
        actor_id: c.helena.membershipId,
        reason_text: null,
        after_json: { message_id: sent.message.id, client_message_id: body.client_message_id },
      },
    ]);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toMatchObject([
      { actor_type: "user", actor_id: c.helena.membershipId, after_json: { from: "queue" } },
    ]);
  });

  it("leaves the conversation with the first who wrote, and a colleague may still write", async () => {
    const c = await seedCase();
    const rui = await seedPerson(c.org, "admin", RUI);
    const first = sentOf(await reply(c, messageOf(c)));
    const second = sentOf(
      await reply(
        c,
        messageOf(c, { text: OTHER_ANSWER, last_seen_message_id: first.message.id }),
        rui.headers,
      ),
    );
    expect(second.owner).toBe("person");
    expect(await ownerOf(c.id)).toMatchObject({ owner: "user", owner_id: c.helena.membershipId });
    const detail = await detailOf(c);
    expect(detail.with).toEqual({ person_name: "Helena" });
    expect(detail.messages.map((m) => m.person_name)).toEqual([null, "Helena", "Rui"]);
    // Each reads her own as hers, and no other: in the conversation, and in its older messages.
    expect(detail.messages.map((m) => m.by_me)).toEqual([false, true, false]);
    const his = await app.inject({
      method: "GET",
      url: `${base(c.org)}/${c.id}/messages`,
      headers: rui.headers,
    });
    const older = his.json() as Pick<Detail, "messages">;
    expect(older.messages.map((m) => m.by_me)).toEqual([false, false, true]);
    for (const membershipId of [c.helena.membershipId, rui.membershipId]) {
      expect(his.body).not.toContain(membershipId);
      expect(JSON.stringify(detail)).not.toContain(membershipId);
    }
    expect(await auditOf(c.org, "conversation.taken_by_person")).toHaveLength(1);
    expect(await auditOf(c.org, "conversation.person_replied")).toHaveLength(2);
  });

  it("puts its writer's name on one in a person's hands with nobody named, and mends its status", async () => {
    const c = await seedCase({ owner: "user", ownerId: null, status: "open" });
    sentOf(await reply(c, messageOf(c)));
    expect(await ownerOf(c.id)).toEqual({
      owner: "user",
      owner_id: c.helena.membershipId,
      status: "waiting_human",
    });
  });

  it("still goes out for a suspended business, where the AI does not answer", async () => {
    const c = await seedCase({ organizationStatus: "suspended" });
    sentOf(await reply(c, messageOf(c)));
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("by a partner's person: its membership in the conversation, the person in the trail", async () => {
    const c = await seedCase();
    const partner = await partnerOwning(c.org);
    const person = await personOf(partner, c.org, ["conversations"]);
    sentOf(await reply(c, messageOf(c), person.headers as never));
    expect(await ownerOf(c.id)).toMatchObject({ owner: "user", owner_id: person.membershipId });
    expect((await outgoingOf(c.talk))[0]!.sender).toMatchObject({
      membership_id: person.membershipId,
    });
    expect(await auditOf(c.org, "conversation.person_replied")).toMatchObject([
      {
        actor_type: "partner",
        actor_id: partner.id,
        after_json: { partner_person_id: person.personId },
      },
    ]);
    expect((await detailOf(c)).messages.at(-1)).toMatchObject({
      from: "person",
      person_name: "Rui",
    });
    // Hers to nobody else, and his to him, in both areas.
    expect((await detailOf(c)).messages.at(-1)!.by_me).toBe(false);
    const asked = await detailOf({ ...c, helena: { ...c.helena, headers: person.headers } });
    expect(asked.messages.at(-1)!.by_me).toBe(true);
    const approval = await seedExecution(c.talk);
    const withApprovals = await personOf(partner, c.org, ["approvals", "conversations"]);
    const own = sentOf(
      await reply(
        c,
        messageOf(c, { last_seen_message_id: asked.messages.at(-1)!.id }),
        withApprovals.headers,
      ),
    );
    const answer = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${c.org}/approvals/${approval}`,
      headers: withApprovals.headers,
    });
    expect(answer.statusCode, answer.body).toBe(200);
    const beside = (answer.json() as { conversation: Pick<Detail, "messages"> }).conversation;
    expect(beside.messages.map((m) => [m.id === own.message.id, m.by_me])).toEqual([
      [false, false],
      [false, false],
      [true, true],
    ]);
  });
});

describe("a message typed once reaches the customer once", () => {
  it("the same request twice, one after the other: one message, the same answer", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    const key = `key-${newId()}`;
    const first = sentOf(await reply(c, body, undefined, key));
    const again = await reply(c, body, undefined, key);
    expect(sentOf(again)).toEqual(first);
    expect(gateway.state.calls).toHaveLength(1);
  });

  it("a retry of a message that arrived is answered with it, not refused by it", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    const first = sentOf(await reply(c, body));
    // The same words, seen up to the same message, under another key: the answer was lost.
    const again = sentOf(await reply(c, body));
    expect(again).toEqual(first);
    // Also after the customer wrote again, and after the conversation went back to the AI.
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    expect(sentOf(await reply(c, body))).toEqual(first);
    const last = await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    expect((await giveBack(c, last)).statusCode).toBe(200);
    expect(sentOf(await reply(c, body))).toEqual({ message: first.message, owner: "ai" });
    expect((await ownerOf(c.id)).owner).toBe("ai");

    expect(gateway.state.calls).toHaveLength(1);
    expect(await outgoingOf(c.talk)).toHaveLength(1);
    expect(await auditOf(c.org, "conversation.person_replied")).toHaveLength(1);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toHaveLength(1);
  });

  it("the same press six times at the same instant: one message, one answer", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await seedCase();
      const body = messageOf(c);
      gateway.state.delivered.length = 0;
      const all = await Promise.all(Array.from({ length: 6 }, () => reply(c, body)));
      const ids = new Set(all.map((res) => sentOf(res).message.id));
      expect(ids.size).toBe(1);
      expect(gateway.state.delivered).toHaveLength(1);
      expect(await outgoingOf(c.talk)).toHaveLength(1);
      expect(await auditOf(c.org, "conversation.person_replied")).toHaveLength(1);
      expect(await auditOf(c.org, "conversation.taken_by_person")).toHaveLength(1);
    }
  });

  it("the same name in another conversation is another message", async () => {
    const c = await seedCase();
    const other = await seedCase();
    const id = newId();
    sentOf(await reply(c, messageOf(c, { client_message_id: id })));
    sentOf(await reply(other, messageOf(other, { client_message_id: id })));
    expect(gateway.state.delivered).toHaveLength(2);
  });

  it("two people at the same instant: one is sent, the other has to see it first", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await seedCase();
      const rui = await seedPerson(c.org, "operator", RUI);
      gateway.state.delivered.length = 0;
      const both = await Promise.all([
        reply(c, messageOf(c)),
        reply(c, messageOf(c, { text: OTHER_ANSWER }), rui.headers),
      ]);
      expect(both.map((res) => res.statusCode).sort()).toEqual([201, 409]);
      expect(refusalOf(both.find((res) => res.statusCode === 409)!)).toEqual({
        status: 409,
        code: "CONVERSATION_MOVED",
        details: { conversation_id: c.id, newer_messages: 1 },
      });
      expect(gateway.state.delivered).toHaveLength(1);
      const [message] = await outgoingOf(c.talk);
      expect((await ownerOf(c.id)).owner_id).toBe(message!.sender["membership_id"]);
    }
  });
});

describe("the gateway does not confirm the message", () => {
  it("no answer at all: the person is told that nobody knows, and nothing is recorded as sent", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(silent);
    const res = refusalOf(await reply(c, body));
    expect(res).toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
    expect(res.details?.["send_unconfirmed"]).toBe(true);
    const wait = res.details?.["retry_after_seconds"] as number;
    expect(wait).toBeGreaterThan(30);
    expect(wait).toBeLessThanOrEqual(42);
    // One try only: another could deliver it twice.
    expect(gateway.state.calls).toHaveLength(1);
    expect(await outgoingOf(c.talk)).toEqual([]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "queue", owner_id: null });
    expect(await auditOf(c.org, "conversation.person_replied")).toEqual([]);
    expect(await auditOf(c.org, "conversation.send_attempted")).toMatchObject([
      {
        actor_id: c.helena.membershipId,
        after_json: { client_message_id: body.client_message_id },
      },
    ]);
  });

  it("while the first try may still be running, the same message is not handed over again", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(silent);
    await reply(c, body);
    expect(refusalOf(await reply(c, body))).toMatchObject({
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
      details: { send_unconfirmed: true, retry_after_seconds: expect.any(Number) as number },
    });
    expect(gateway.state.calls).toHaveLength(1);
    // Another message is not held, once the person was told: it is another message.
    sentOf(await replyTold(c, messageOf(c, { text: OTHER_ANSWER })));
  });

  it("the message had arrived and its answer was lost: the retry delivers nothing more and records it", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(deliveredThenSilent);
    expect((await reply(c, body)).statusCode).toBe(502);
    await ageTheTries(c.id);
    sentOf(await replyTold(c, body));
    expect(gateway.state.calls).toHaveLength(2);
    expect(new Set(gateway.state.calls.map((call) => call.key)).size).toBe(1);
    expect(gateway.state.delivered).toHaveLength(1);
    expect((await outgoingOf(c.talk)).map((m) => m.content_text)).toEqual([ANSWER]);
  });

  it("a colleague who opens the conversation is told, until that very message is known to have arrived", async () => {
    const c = await seedCase();
    const rui = await seedPerson(c.org, "operator", RUI);
    /** What the read of the conversation tells him; the list marks its line with the same. */
    const told = async () => {
      const detail = await detailOf({ ...c, helena: rui });
      const line = (await waitingOf(c)).find((one) => one.id === c.id);
      expect(line?.send_unconfirmed).toBe(detail.send_unconfirmed);
      expect(detail.unconfirmed_messages.length > 0).toBe(detail.send_unconfirmed);
      return detail.send_unconfirmed;
    };
    expect(await told()).toBe(false);

    const body = messageOf(c);
    script(deliveredThenSilent);
    const pressed = Date.now();
    expect((await reply(c, body)).statusCode).toBe(502);
    expect(await told()).toBe(true);
    // Whose, since when, and until when it may still be on its way.
    const [fresh] = (await detailOf({ ...c, helena: rui })).unconfirmed_messages;
    expect(fresh).toMatchObject({ by_me: false, person_name: "Helena" });
    expect(Math.abs(Date.parse(fresh!.at) - pressed)).toBeLessThan(5_000);
    expect(new Date(Date.parse(fresh!.at) - 3 * 3_600_000).toISOString().slice(0, 16)).toBe(
      `${fresh!.day}T${fresh!.time}`,
    );
    const runs = Date.parse(fresh!.running_until!) - Date.parse(fresh!.at);
    expect(Math.abs(runs - 42_000)).toBeLessThan(1_000);
    await ageTheTries(c.id);
    expect(await told()).toBe(true);
    // The same for who wrote it, as after a reload, and in no other conversation of the business.
    const mine = await detailOf(c);
    expect(mine.unconfirmed_messages).toMatchObject([
      { by_me: true, person_name: "Helena", running_until: null },
    ]);
    // Neither its text, which is kept nowhere, nor an id but its own.
    expect(JSON.stringify(mine)).not.toContain(ANSWER);
    for (const id of [body.client_message_id, c.helena.membershipId]) {
      expect(JSON.stringify(mine)).not.toContain(id);
    }
    const other = await seedTalk(c.org, { owner: "queue" });
    expect((await detailOf({ ...c, id: other.conversationId })).send_unconfirmed).toBe(false);

    // Another message that arrives says nothing of the first one.
    const another = sentOf(await replyTold(c, messageOf(c, { text: OTHER_ANSWER }), rui.headers));
    expect(await told()).toBe(true);

    // The message itself, sent again by its name: known.
    sentOf(await replyTold(c, { ...body, last_seen_message_id: another.message.id }));
    expect(await told()).toBe(false);
  });

  it("several in one conversation, each with who tried it first, a partner's person too", async () => {
    const c = await seedCase();
    const partner = await partnerOwning(c.org);
    const theirs = await personOf(partner, c.org, ["conversations"]);
    const first = messageOf(c);
    script(answers("META_UNAVAILABLE"), answers("META_UNAVAILABLE"), answers("INTERNAL"));
    await reply(c, first, theirs.headers);
    // Tried again by somebody else: still the message of who wrote it.
    await replyTold(c, first);
    await replyTold(c, messageOf(c, { text: OTHER_ANSWER }));
    const names = async (headers: Record<string, string>) =>
      (await detailOf({ ...c, helena: { ...c.helena, headers } })).unconfirmed_messages.map((m) => [
        m.person_name,
        m.by_me,
      ]);
    expect(await names(theirs.headers)).toEqual([
      ["Rui", true],
      ["Helena", false],
    ]);
    expect(await names(c.helena.headers)).toEqual([
      ["Rui", false],
      ["Helena", true],
    ]);
  });

  it("one that arrived and that the conversation could not keep is told too: it is nowhere to be read", async () => {
    const c = await seedCase();
    script(deliveredThenWithout("message_records"));
    await reply(c, messageOf(c));
    await bringBack("message_records");
    expect(await outgoingOf(c.talk)).toEqual([]);
    expect((await detailOf(c)).unconfirmed_messages).toMatchObject([
      { by_me: true, running_until: null },
    ]);
  });

  it("a message the gateway or the channel said it did not take is no doubt", async () => {
    const c = await seedCase();
    script(answers("META_REJECTED"));
    expect(refusalOf(await reply(c, messageOf(c)))).toEqual({
      status: 409,
      code: "MESSAGE_REFUSED_BY_CHANNEL",
      details: { conversation_id: c.id },
    });
    expect((await detailOf(c)).send_unconfirmed).toBe(false);
    // Tried again after one that may have arrived, and refused: still nobody knows.
    const body = messageOf(c);
    script(answers("META_UNAVAILABLE"), answers("META_REJECTED"));
    expect((await reply(c, body)).statusCode).toBe(502);
    expect(refusalOf(await replyTold(c, body))).toEqual({
      status: 409,
      code: "MESSAGE_REFUSED_BY_CHANNEL",
      details: { conversation_id: c.id, send_unconfirmed: true },
    });
    expect((await detailOf(c)).send_unconfirmed).toBe(true);
  });

  it("the same name with other words, after one that arrived: refused, and nothing more is sent", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(deliveredThenSilent);
    await reply(c, body);
    await ageTheTries(c.id);
    expect(refusalOf(await replyTold(c, { ...body, text: OTHER_ANSWER }))).toEqual({
      status: 400,
      code: "INVALID_INPUT",
      details: { field: "client_message_id" },
    });
    expect(gateway.state.delivered).toHaveLength(1);
    // The words that arrived, sent again, are found.
    sentOf(await replyTold(c, body));
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the gateway could not reach the channel: 502, one try, and a press again goes at once", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(answers("META_UNAVAILABLE"));
    const res = refusalOf(await reply(c, body));
    // It may have left all the same, and it is over there: no wait.
    expect(res).toEqual({
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
      details: { send_unconfirmed: true },
    });
    expect(gateway.state.calls).toHaveLength(1);
    sentOf(await replyTold(c, body));
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the gateway's own rate limit sent nothing, so the server tries again by itself", async () => {
    const c = await seedCase();
    script(answers("RATE_LIMITED"));
    sentOf(await reply(c, messageOf(c)));
    expect(gateway.state.calls).toHaveLength(2);
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it("the rate limit to the end sent nothing, unless a try before it may have", async () => {
    const limited = () => script(...Array.from({ length: 4 }, () => answers("RATE_LIMITED")));
    const c = await seedCase();
    limited();
    const nothing = refusalOf(await reply(c, messageOf(c)));
    expect(nothing).toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
    expect(nothing.details?.["send_unconfirmed"]).toBeUndefined();

    const body = messageOf(c);
    script(answers("META_UNAVAILABLE"));
    await reply(c, body);
    limited();
    expect(refusalOf(await replyTold(c, body)).details).toEqual({ send_unconfirmed: true });
    expect(gateway.state.delivered).toEqual([]);
  });

  it("the channel refuses the message: said so, nothing recorded, and it may be sent again", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(answers("META_REJECTED"));
    expect(refusalOf(await reply(c, body))).toEqual({
      status: 409,
      code: "MESSAGE_REFUSED_BY_CHANNEL",
      details: { conversation_id: c.id },
    });
    expect(await outgoingOf(c.talk)).toEqual([]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "queue" });
    sentOf(await reply(c, body));
    expect(gateway.state.delivered).toHaveLength(1);
  });

  it.each(["CONFLICT", "NOT_FOUND", "FORBIDDEN", "UNAUTHENTICATED"])(
    "the gateway answers %s: it is the business's channel, not the message",
    async (code) => {
      const c = await seedCase();
      script(answers(code));
      expect(refusalOf(await reply(c, messageOf(c)))).toEqual({
        status: 409,
        code: "MESSAGE_CANNOT_BE_SENT",
        details: { reason: "channel_not_connected", conversation_id: c.id },
      });
    },
  );

  it("slower than a press is patient: the same press is told nobody knows yet, a colleague to come back", async () => {
    const c = await seedCase();
    const rui = await seedPerson(c.org, "operator", RUI);
    const body = messageOf(c);
    const held = gate();
    script(held.step);
    const first = reply(c, body);
    await held.entered;
    const [same, colleague, back] = await Promise.all([
      reply(c, body),
      reply(c, messageOf(c, { text: OTHER_ANSWER }), rui.headers),
      giveBack(c),
    ]);
    expect(refusalOf(same)).toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
    for (const busy of [colleague, back]) {
      expect(refusalOf(busy)).toMatchObject({
        status: 429,
        code: "RATE_LIMITED",
        details: { retry_after_seconds: expect.any(Number) as number },
      });
    }
    // What the customer writes meanwhile is taken in: no lock is held while the gateway works.
    await orchestration.upsertConversationAndPipeline({
      conversationKey: c.talk.key,
      organizationId: c.org,
      channelConnectionId: null,
      externalConversationId: null,
      customerId: c.talk.customerId,
      customerChannelId: newId(),
    });
    expect(
      (
        await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'idle in transaction'`,
        )
      ).rows,
    ).toEqual([]);
    held.open();
    sentOf(await first);
    expect(gateway.state.delivered).toHaveLength(1);
    expect((await ownerOf(c.id)).owner_id).toBe(c.helena.membershipId);
  });
});

describe("many at once", () => {
  it("thirty messages on their way hold no connection: the others read and write meanwhile", async () => {
    const cases = await Promise.all(Array.from({ length: 30 }, () => seedCase()));
    const gates = cases.map(() => gate());
    script(...gates.map((one) => one.step));
    const sending = cases.map((c) => reply(c, messageOf(c)));
    await Promise.all(gates.map((one) => one.entered));
    // More than the pool has: with one held by each, nothing below would be answered.
    const other = await seedCase();
    expect((await detailOf(other)).owner).toBe("queue");
    sentOf(await reply(other, messageOf(other)));
    expect((await giveBack(other, (await detailOf(other)).messages.at(-1)!.id)).statusCode).toBe(
      200,
    );
    for (const one of gates) one.open();
    for (const res of await Promise.all(sending)) sentOf(res);
    expect(gateway.state.delivered).toHaveLength(31);
  });

  it("forty writes at the same instant on one conversation are all answered", async () => {
    const c = await seedCase();
    const all = await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? reply(c, messageOf(c)) : giveBack(c))),
    );
    for (const res of all) expect([200, 201, 409, 429], res.body).toContain(res.statusCode);
    expect(all.filter((res) => res.statusCode < 300)).toHaveLength(1);
    expect(gateway.state.delivered.length).toBeLessThanOrEqual(1);
  });
});

describe("sent, and the request dies before its record", () => {
  it("who has the conversation was not written: the retry finds the message and completes it", async () => {
    const c = await seedCase();
    const rui = await seedPerson(c.org, "operator", RUI);
    const body = messageOf(c);
    script(deliveredThenWithout("conversations"));
    const broken = await reply(c, body);
    await bringBack("conversations");
    expect(broken.statusCode).toBe(500);
    expect(broken.body).not.toContain("Ametista");
    expect((await ownerOf(c.id)).owner).toBe("queue");

    // Whoever asks again, it is hers: she sent it.
    const sent = sentOf(await reply(c, body, rui.headers));
    expect(gateway.state.calls).toHaveLength(1);
    expect((await outgoingOf(c.talk)).map((m) => m.id)).toEqual([sent.message.id]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "user", owner_id: c.helena.membershipId });
    expect(await auditOf(c.org, "conversation.person_replied")).toMatchObject([
      { actor_id: c.helena.membershipId, after_json: { message_id: sent.message.id } },
    ]);
  });

  describe("and nobody sends it again", () => {
    const sweep = async () =>
      (await import("@/modules/orchestration/timeout.js")).handleTimeoutScan();
    /** A message with the customer and in the conversation, whose last step was not done. */
    async function left(over: TalkSeed = {}): Promise<Case> {
      const c = await seedCase(over);
      script(deliveredThenWithout("conversations"));
      const broken = await reply(c, messageOf(c));
      await bringBack("conversations");
      expect(broken.statusCode).toBe(500);
      return c;
    }

    it("the sweep puts the conversation in the name of who sent it, once, and sends nothing", async () => {
      const c = await left();
      // A request that is still at it is left alone.
      await sweep();
      expect(await ownerOf(c.id)).toMatchObject({ owner: "queue" });
      await ageTheTries(c.id);
      await sweep();
      await sweep();
      expect(await ownerOf(c.id)).toEqual({
        owner: "user",
        owner_id: c.helena.membershipId,
        status: "waiting_human",
      });
      const [message] = await outgoingOf(c.talk);
      expect(await auditOf(c.org, "conversation.person_replied")).toMatchObject([
        {
          actor_type: "user",
          actor_id: c.helena.membershipId,
          after_json: { message_id: message!.id },
        },
      ]);
      expect(await auditOf(c.org, "conversation.taken_by_person")).toHaveLength(1);
      expect(gateway.state.calls).toHaveLength(1);
      expect((await detailOf(c)).with).toEqual({ person_name: "Helena" });
    });

    it("one a colleague has by then stays with the colleague, and the reply is recorded", async () => {
      const c = await left();
      const rui = await seedPerson(c.org, "operator", RUI);
      const last = (await outgoingOf(c.talk)).at(-1)!.id;
      sentOf(await reply(c, messageOf(c, { last_seen_message_id: last }), rui.headers));
      await ageTheTries(c.id);
      await sweep();
      expect(await ownerOf(c.id)).toMatchObject({ owner_id: rui.membershipId });
      const replied = await auditOf(c.org, "conversation.person_replied");
      expect(replied.map((e) => e.actor_id).sort()).toEqual(
        [rui.membershipId, c.helena.membershipId].sort(),
      );
    });

    it("one given back to the AI since is not taken from it, nor from the queue it came to after", async () => {
      const c = await left();
      const last = (await outgoingOf(c.talk)).at(-1)!.id;
      await ageTheTries(c.id);
      expect((await giveBack(c, last)).statusCode).toBe(200);
      await sweep();
      expect((await ownerOf(c.id)).owner).toBe("ai");
      await pool.query(
        `UPDATE conversations SET status = 'waiting_human', current_owner_type = 'queue' WHERE id = $1`,
        [c.id],
      );
      await sweep();
      expect((await ownerOf(c.id)).owner).toBe("queue");
    });
  });

  it("the message itself was not recorded: the retry records it and sends nothing", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(deliveredThenWithout("message_records"));
    const broken = await reply(c, body);
    await bringBack("message_records");
    expect(broken.statusCode).toBe(500);
    expect(await outgoingOf(c.talk)).toEqual([]);

    const sent = sentOf(await reply(c, body));
    expect(gateway.state.calls).toHaveLength(1);
    expect((await detailOf(c)).messages.at(-1)).toMatchObject({
      id: sent.message.id,
      from: "person",
      person_name: "Helena",
      text: ANSWER,
    });
    expect((await ownerOf(c.id)).owner).toBe("user");
  });

  it("nothing at all was recorded: held while it may run, then asked of the gateway by the same name", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(deliveredThenWithout("audit_events"));
    const broken = await reply(c, body);
    await bringBack("audit_events");
    expect(broken.statusCode).toBe(500);
    // The end of the try was not written, but the message is there for everybody to read.
    expect((await detailOf(c)).send_unconfirmed).toBe(false);
    // As a process that died with the message on its way: not even the message is recorded.
    await pool.query(
      `DELETE FROM message_records WHERE conversation_key = $1 AND direction = 'outgoing'`,
      [c.talk.key],
    );
    expect((await detailOf(c)).send_unconfirmed).toBe(true);
    expect(refusalOf(await reply(c, body))).toMatchObject({ status: 502 });
    expect(gateway.state.calls).toHaveLength(1);
    await ageTheTries(c.id);
    // A machine's repeat does not send over it; a person who was told does.
    expect(refusalOf(await reply(c, body)).code).toBe("CONVERSATION_SEND_UNCONFIRMED");
    expect(gateway.state.calls).toHaveLength(1);
    sentOf(await replyTold(c, body));
    expect(gateway.state.delivered).toHaveLength(1);
    expect(await outgoingOf(c.talk)).toHaveLength(1);
  });
});

describe("nothing is sent that cannot or must not be", () => {
  it("in a conversation the AI has", async () => {
    const c = await seedCase({ owner: "ai" });
    expect(refusalOf(await reply(c, messageOf(c)))).toEqual({
      status: 409,
      code: "CONVERSATION_NOT_WITH_PEOPLE",
      details: { conversation_id: c.id, owner: "ai" },
    });
    expect(gateway.state.calls).toEqual([]);
    expect(await auditOf(c.org, "conversation.send_attempted")).toEqual([]);
  });

  it("before the person saw what arrived: the customer's, a colleague's or the AI's", async () => {
    for (const from of ["customer", "ai", "colleague"] as const) {
      const c = await seedCase();
      const rui = await seedPerson(c.org, "operator", RUI);
      const newer = await say(
        c.talk,
        from === "colleague" ? { membershipId: rui.membershipId } : from,
        CUSTOMER_SAID_AGAIN,
        MINUTE,
      );
      const body = messageOf(c);
      expect(refusalOf(await reply(c, body)), from).toEqual({
        status: 409,
        code: "CONVERSATION_MOVED",
        details: { conversation_id: c.id, newer_messages: 1 },
      });
      expect(gateway.state.calls, from).toEqual([]);
      // Seen now, the same message goes, under the same name.
      sentOf(await reply(c, { ...body, last_seen_message_id: newer }));
      gateway.state.calls.length = 0;
    }
  });

  it("with a message seen that is not of this conversation, or a body out of its format", async () => {
    const c = await seedCase();
    const other = await seedCase();
    const wrong: Array<Record<string, unknown>> = [
      messageOf(c, { last_seen_message_id: other.seen }),
      messageOf(c, { last_seen_message_id: newId() }),
      messageOf(c, { last_seen_message_id: "not-an-id" }),
      messageOf(c, { client_message_id: "not-an-id" }),
      messageOf(c, { text: "" }),
      messageOf(c, { text: "  \n " }),
      messageOf(c, { text: `Ametista${"a".repeat(4096)}` }),
      { ...messageOf(c), sender: "somebody" },
      { text: ANSWER },
    ];
    for (const body of wrong) {
      const res = await reply(c, body);
      expect(refusalOf(res), JSON.stringify(body).slice(0, 120)).toMatchObject({
        status: 400,
        code: "INVALID_INPUT",
      });
      expect(res.body).not.toContain("Ametista");
    }
    expect(
      (await post(`${base(c.org)}/no-id/messages`, c.helena.headers, messageOf(c))).statusCode,
    ).toBe(400);
    expect(gateway.state.calls).toEqual([]);
    // The longest message a channel takes goes.
    sentOf(await reply(c, messageOf(c, { text: "a".repeat(4096) })));
  });

  it.each([
    ["the channel's 24 hours are over", { wroteMsAgo: 24 * HOUR - 30_000 }, "window_closed"],
    ["there is no number", { wroteFrom: null, cardPhone: null }, "no_recipient"],
    ["the channel is not connected", { connection: "revoked" }, "channel_not_connected"],
    ["the business has no gateway account", { tenant: false }, "channel_not_connected"],
  ] as const)("when %s", async (_name, over, reason) => {
    const c = await seedCase(over);
    expect((await detailOf(c)).can["reply"]).toEqual({ allowed: false, because: reason });
    expect(refusalOf(await reply(c, messageOf(c)))).toEqual({
      status: 409,
      code: "MESSAGE_CANNOT_BE_SENT",
      details: { reason, conversation_id: c.id },
    });
    expect(gateway.state.calls).toEqual([]);
    expect((await ownerOf(c.id)).owner).toBe("queue");
  });
});

describe("giving a conversation back to the AI", () => {
  it("puts it back with who did it, and calls nobody", async () => {
    const c = await seedCase();
    const sent = sentOf(await reply(c, messageOf(c)));
    const key = `key-${newId()}`;
    const res = await giveBack(c, sent.message.id, undefined, key);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id: c.id, owner: "ai" });
    expect(await ownerOf(c.id)).toEqual({ owner: "ai", owner_id: null, status: "open" });
    expect(await waitingOf(c)).toEqual([]);
    expect(await executionsOf(c.id)).toEqual([]);
    expect(await auditOf(c.org, "conversation.returned_to_ai")).toEqual([
      {
        action: "conversation.returned_to_ai",
        actor_type: "user",
        actor_id: c.helena.membershipId,
        reason_text: null,
        after_json: { last_seen_message_id: sent.message.id },
      },
    ]);
    // The same request again answers the same; another one is told the AI has it.
    expect((await giveBack(c, sent.message.id, undefined, key)).json()).toEqual(res.json());
    expect(refusalOf(await giveBack(c, sent.message.id))).toEqual({
      status: 409,
      code: "CONVERSATION_NOT_WITH_PEOPLE",
      details: { conversation_id: c.id, owner: "ai" },
    });
    expect(refusalOf(await reply(c, messageOf(c)))).toMatchObject({
      code: "CONVERSATION_NOT_WITH_PEOPLE",
    });
    expect(await auditOf(c.org, "conversation.returned_to_ai")).toHaveLength(1);
  });

  it("is refused while a message was not seen, and with one that is no message of it", async () => {
    const c = await seedCase();
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    expect(refusalOf(await giveBack(c))).toEqual({
      status: 409,
      code: "CONVERSATION_MOVED",
      details: { conversation_id: c.id, newer_messages: 1 },
    });
    expect(refusalOf(await giveBack(c, newId()))).toMatchObject({
      status: 400,
      details: { field: "last_seen_message_id" },
    });
    expect((await ownerOf(c.id)).owner).toBe("queue");
  });

  it("is refused for a suspended business", async () => {
    const c = await seedCase({ organizationStatus: "suspended" });
    expect(refusalOf(await giveBack(c))).toEqual({
      status: 409,
      code: "ORGANIZATION_NOT_ACTIVE",
      details: { organization_id: c.org, status: "suspended" },
    });
    expect((await ownerOf(c.id)).owner).toBe("queue");
  });

  it("twice at the same instant is done once", async () => {
    const c = await seedCase();
    const both = await Promise.all([giveBack(c), giveBack(c)]);
    expect(both.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(await auditOf(c.org, "conversation.returned_to_ai")).toHaveLength(1);
  });

  it("raced with a colleague's message, one of the two sees the other", async () => {
    for (let round = 0; round < 8; round++) {
      const c = await seedCase();
      gateway.state.delivered.length = 0;
      const [message, back] = await Promise.all([reply(c, messageOf(c)), giveBack(c)]);
      if (message.statusCode === 201) {
        expect(refusalOf(back).code).toBe("CONVERSATION_MOVED");
        expect(await ownerOf(c.id)).toMatchObject({ owner: "user", status: "waiting_human" });
        expect(gateway.state.delivered).toHaveLength(1);
      } else {
        expect(refusalOf(message).code).toBe("CONVERSATION_NOT_WITH_PEOPLE");
        expect(back.statusCode).toBe(200);
        expect(await ownerOf(c.id)).toMatchObject({ owner: "ai", status: "open" });
        expect(gateway.state.delivered).toEqual([]);
      }
    }
  });

  it("the AI answers the customer's next message, never one the person had seen", async () => {
    const c = await seedCase();
    // The window of the message the person saw is still open when it is given back.
    const seenWindow = await openWindow(c.talk);
    expect((await giveBack(c)).statusCode).toBe(200);
    await runCutoff(c.talk, seenWindow);
    expect(await executionsOf(c.id)).toEqual([]);
    expect(await windowOf(seenWindow)).toEqual({
      state: "closed",
      latest_execution_status: "skipped_returned",
    });

    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const next = await openWindow(c.talk);
    await runCutoff(c.talk, next);
    expect(await executionsOf(c.id)).toHaveLength(1);
    expect((await windowOf(next)).latest_execution_status).toBe("dispatching");
  });

  it("the window of a seen message opened only after it went back is not answered either", async () => {
    const c = await seedCase();
    expect((await giveBack(c)).statusCode).toBe(200);
    const late = await openWindow(c.talk);
    await runCutoff(c.talk, late);
    expect(await executionsOf(c.id)).toEqual([]);
  });

  it("the staff's own return is as it was: what is there is answered", async () => {
    const c = await seedCase();
    const window = await openWindow(c.talk);
    await staff.returnToAi(c.id, "asked by the business", newId());
    await runCutoff(c.talk, window);
    expect(await executionsOf(c.id)).toHaveLength(1);
  });

  it("with an answer of the AI still waiting: it stays, holds the next message, and can be approved", async () => {
    const c = await seedCase({ owner: "user" });
    const approval = await seedExecution(c.talk, { waitingMsAgo: 12 * MINUTE, text: AI_TEXT });
    await pool.query(
      `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
      [approval, c.id],
    );
    expect((await giveBack(c)).statusCode).toBe(200);
    expect((await detailOf(c)).pending_approval_id).toBe(approval);
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const window = await openWindow(c.talk);
    await runCutoff(c.talk, window);
    expect(await executionsOf(c.id)).toHaveLength(1);
    expect((await windowOf(window)).state).toBe("open");

    const approved = await post(
      `/api/v1/organizations/${c.org}/executions/${approval}/approve`,
      c.helena.headers,
      {},
    );
    expect(approved.statusCode, approved.body).toBe(200);
    expect(gateway.state.delivered.map((d) => d.text)).toEqual([AI_TEXT]);
    await runCutoff(c.talk, window);
    expect(await executionsOf(c.id)).toHaveLength(2);
  });

  it("with a message nobody knows the end of: given back, and the record says so", async () => {
    const c = await seedCase();
    script(silent);
    expect((await reply(c, messageOf(c))).statusCode).toBe(502);
    expect((await giveBack(c)).statusCode).toBe(200);
    expect(await auditOf(c.org, "conversation.returned_to_ai")).toMatchObject([
      { after_json: { last_seen_message_id: c.seen, send_unconfirmed: true } },
    ]);
  });

  it("the AI is told of a message nobody knows to have arrived, where it was sent and without its words", async () => {
    const c = await seedCase();
    script(silent);
    const body = messageOf(c);
    await reply(c, body);
    expect((await giveBack(c)).statusCode).toBe(200);
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const told = {
      role: "system",
      content:
        "A person of the human team sent a message that does not appear here; " +
        "it is not known whether the customer received it.",
    };
    const history = async () => orchestration.buildDispatchMessages(c.talk.key, c.id);
    const first = await history();
    expect(first.map((m) => m.content)).toEqual([
      CUSTOMER_SAID,
      "The AI assistant handed the conversation to the human team.",
      told.content,
      "The human team returned the conversation to the AI assistant.",
      CUSTOMER_SAID_AGAIN,
    ]);
    expect(first[2]).toEqual(told);
    expect(JSON.stringify(first)).not.toContain(ANSWER);

    // Days later the AI still reads it, as long as it reads the messages around it.
    await pool.query(`UPDATE message_records SET id = $2 WHERE id = $1`, [
      c.seen,
      idAt(Date.now() - 50 * HOUR),
    ]);
    await pool.query(
      `UPDATE audit_events SET created_at = created_at - interval '49 hours' WHERE entity_id = $1`,
      [c.id],
    );
    expect(await history()).toContainEqual(told);
  });

  it("a message whose doubt was cleared up is not said to be unconfirmed", async () => {
    const c = await seedCase();
    const body = messageOf(c);
    script(silent);
    await reply(c, body);
    await ageTheTries(c.id);
    const sent = sentOf(await replyTold(c, body));
    expect((await giveBack(c, sent.message.id)).statusCode).toBe(200);
    expect((await auditOf(c.org, "conversation.returned_to_ai"))[0]!.after_json).toEqual({
      last_seen_message_id: sent.message.id,
    });
  });

  it("the AI reads the messages in the order a person reads them, whatever second the channel stamped", async () => {
    const c = await seedCase();
    // The channel stamps the customer's in whole seconds: earlier than what it answers.
    await say(c.talk, { membershipId: c.helena.membershipId }, ANSWER, 5_000, {
      stampedMsAgo: 5_000,
    });
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 4_900, { stampedMsAgo: 5_800 });
    // And one the channel gave no time to.
    await say(c.talk, "customer", OTHER_ANSWER, 4_800, { stampedMsAgo: null });
    const read = (await orchestration.buildDispatchMessages(c.talk.key, c.id))
      .filter((m) => m.role !== "system")
      .map((m) => m.content);
    expect(read).toEqual([CUSTOMER_SAID, ANSWER, CUSTOMER_SAID_AGAIN, OTHER_ANSWER]);
    expect(read).toEqual((await detailOf(c)).messages.map((m) => m.text));
  });

  it("the AI then reads who really wrote each message", async () => {
    const c = await seedCase();
    const first = sentOf(await reply(c, messageOf(c)));
    expect((await giveBack(c, first.message.id)).statusCode).toBe(200);
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const history = await orchestration.buildDispatchMessages(c.talk.key, c.id);
    expect(history.map((m) => [m.role, m.content])).toEqual([
      ["user", CUSTOMER_SAID],
      ["system", "The AI assistant handed the conversation to the human team."],
      ["system", "A person of the human team took the conversation."],
      [
        "system",
        "The next message was written by a person of the human team, not by the AI assistant.",
      ],
      ["assistant", ANSWER],
      ["system", "The human team returned the conversation to the AI assistant."],
      ["user", CUSTOMER_SAID_AGAIN],
    ]);
  });
});

describe("the AI never speaks in a conversation a person has", () => {
  const finish = (c: Case, executionId: string) =>
    complete.resolveComplete({
      organizationId: c.org,
      executionId,
      executionMode: "autonomous_supervised",
      strategy: "react",
      responseText: AI_TEXT,
      proposals: [],
      recordTry: async () => true,
    });

  it("an answer it finished by itself after a person took the conversation is not sent", async () => {
    const c = await seedCase();
    sentOf(await reply(c, messageOf(c)));
    const running = await seedExecution(c.talk, { status: "completing" });
    const outcome = await finish(c, running);
    expect(outcome).toMatchObject({
      finalStatus: "error",
      releaseConversationGuard: true,
      resultPayloadExtra: {
        failure_reason: "conversation_with_people",
        escalated: "skipped_owner",
      },
    });
    expect(gateway.state.delivered.map((d) => d.text)).toEqual([ANSWER]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "user", owner_id: c.helena.membershipId });
  });

  it("a run that asks for a person after one took it leaves it with that person", async () => {
    const c = await seedCase();
    sentOf(await reply(c, messageOf(c)));
    const before = await ownerOf(c.id);
    const running = await seedExecution(c.talk, { status: "completing" });
    const outcome = await complete.resolveComplete({
      organizationId: c.org,
      executionId: running,
      executionMode: "autonomous_supervised",
      strategy: "request-human",
      responseText: "",
      proposals: [],
      handoffReason: "asked again",
      recordTry: async () => true,
    });
    expect(outcome).toMatchObject({
      finalStatus: "done",
      releaseConversationGuard: true,
      resultPayloadExtra: { escalated: "skipped_owner" },
    });
    expect(before).toMatchObject({ owner: "user", owner_id: c.helena.membershipId });
    expect(await ownerOf(c.id)).toEqual(before);
  });

  it("in one it has, it is sent as always", async () => {
    const c = await seedCase({ owner: "ai" });
    const running = await seedExecution(c.talk, { status: "completing" });
    expect(await finish(c, running)).toMatchObject({ finalStatus: "done" });
    expect(gateway.state.delivered.map((d) => d.text)).toEqual([AI_TEXT]);
  });

  it("a message that comes while a person has it calls nobody", async () => {
    const c = await seedCase();
    sentOf(await reply(c, messageOf(c)));
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const window = await openWindow(c.talk);
    await runCutoff(c.talk, window);
    expect(await executionsOf(c.id)).toEqual([]);
    expect((await windowOf(window)).latest_execution_status).toBe("skipped_owner");
    expect(await waitingOf(c)).toMatchObject([{ id: c.id, needs_reply: true }]);
  });
});

describe("the staff's own actions at the same time", () => {
  it("replayed to the AI while a person's message is on its way: the AI has it, and the answer says so", async () => {
    const c = await seedCase();
    const failed = await seedExecution(c.talk, { status: "error" });
    const held = gate();
    script(held.step);
    const sending = reply(c, messageOf(c));
    await held.entered;
    // It does not wait for the message.
    const replayed = await staff.replay(failed, "asked by the business", newId());
    expect(replayed.ok).toBe(true);
    held.open();
    const sent = sentOf(await sending);
    expect(sent.owner).toBe("ai");
    expect(await ownerOf(c.id)).toEqual({ owner: "ai", owner_id: null, status: "open" });
    // It reached the customer: it is in the conversation, by who wrote it.
    expect((await detailOf(c)).messages.at(-1)).toMatchObject({
      id: sent.message.id,
      from: "person",
    });
    expect(await auditOf(c.org, "conversation.person_replied")).toHaveLength(1);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toEqual([]);
  });

  it("returned to the AI by the staff meanwhile: the same", async () => {
    const c = await seedCase();
    const held = gate();
    script(held.step);
    const sending = reply(c, messageOf(c));
    await held.entered;
    await staff.returnToAi(c.id, "asked by the business", newId());
    held.open();
    expect(sentOf(await sending).owner).toBe("ai");
    expect(await ownerOf(c.id)).toMatchObject({ owner: "ai", status: "open" });
  });

  it("overridden to a person meanwhile: it is in the writer's name", async () => {
    const c = await seedCase();
    const failed = await seedExecution(c.talk, { status: "error" });
    const held = gate();
    script(held.step);
    const sending = reply(c, messageOf(c));
    await held.entered;
    await staff.overrideHuman(failed, "asked by the business", newId());
    held.open();
    expect(sentOf(await sending).owner).toBe("person");
    expect(await ownerOf(c.id)).toEqual({
      owner: "user",
      owner_id: c.helena.membershipId,
      status: "waiting_human",
    });
  });

  it("an execution cancelled or unlocked meanwhile changes nothing of who has it", async () => {
    const c = await seedCase();
    const running = await seedExecution(c.talk, { status: "processing" });
    const stuck = await seedExecution(c.talk, { status: "processing" });
    const [message] = await Promise.all([
      reply(c, messageOf(c)),
      staff.cancel(running, "asked by the business", newId()),
      staff.unlock(stuck, "asked by the business", newId()),
    ]);
    expect(sentOf(message).owner).toBe("person");
    expect(await ownerOf(c.id)).toMatchObject({ owner: "user", status: "waiting_human" });
  });

  it("given back by the team and by the staff at the same instant: owner and status agree", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await seedCase();
      const failed = await seedExecution(c.talk, { status: "error" });
      await Promise.all([giveBack(c), staff.overrideHuman(failed, "asked", newId())]);
      const now = await ownerOf(c.id);
      expect([now.owner, now.status]).toEqual(
        now.owner === "ai" ? ["ai", "open"] : ["user", "waiting_human"],
      );
    }
  });
});

describe("answering in the AI's place", () => {
  async function seedAnswer(over: Parameters<typeof seedCase>[0] = {}) {
    const c = await seedCase({ owner: "ai", ...over });
    const approval = await seedExecution(c.talk, { waitingMsAgo: 9 * MINUTE, text: AI_TEXT });
    await pool.query(
      `UPDATE conversation_pipeline_state SET active_execution_id = $1 WHERE conversation_id = $2`,
      [approval, c.id],
    );
    return { ...c, approval };
  }
  const takeBody = (c: Case) => ({
    last_seen_message_id: c.seen,
    reason_code: "answer_myself",
    then: "take",
  });
  const take = (c: Case & { approval: string }, headers = c.helena.headers) =>
    post(`/api/v1/organizations/${c.org}/approvals/${c.approval}/reject`, headers, takeBody(c));
  const statusOf = async (id: string) =>
    (await pool.query<{ status: string }>(`SELECT status FROM executions WHERE id = $1`, [id]))
      .rows[0]!.status;
  const canTake = async (c: Case & { approval: string }, headers = c.helena.headers) => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${c.org}/approvals/${c.approval}`,
      headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { can: { take: unknown } }).can.take;
  };

  it("rejects the answer and takes the conversation in one act", async () => {
    const c = await seedAnswer();
    expect(await canTake(c)).toEqual({ allowed: true, because: null });
    // The customer wrote meanwhile, and the person saw it: nobody else answers it.
    const window = await openWindow(c.talk);
    const res = await take(c);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      id: c.approval,
      state: "rejected",
      next: "with_me",
      conversation_owner: "person",
    });
    expect(await statusOf(c.approval)).toBe("rejected");
    expect(await ownerOf(c.id)).toEqual({
      owner: "user",
      owner_id: c.helena.membershipId,
      status: "waiting_human",
    });
    expect((await windowOf(window)).latest_execution_status).toBe("skipped_owner");
    expect(gateway.state.calls).toEqual([]);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toMatchObject([
      {
        actor_id: c.helena.membershipId,
        after_json: { from: "ai", execution_id: c.approval },
      },
    ]);
    // And the person answers.
    sentOf(await reply(c, messageOf(c)));
    expect(await auditOf(c.org, "conversation.taken_by_person")).toHaveLength(1);
  });

  it("neither happens when the other cannot: the taking fails and the answer still waits", async () => {
    const c = await seedAnswer();
    await pool.query(
      `ALTER TABLE conversations ADD CONSTRAINT nobody_takes CHECK (current_owner_type <> 'user') NOT VALID`,
    );
    try {
      expect((await take(c)).statusCode).toBe(500);
    } finally {
      await pool.query(`ALTER TABLE conversations DROP CONSTRAINT nobody_takes`);
    }
    expect(await statusOf(c.approval)).toBe("waiting_approval");
    expect((await ownerOf(c.id)).owner).toBe("ai");
    expect(await auditOf(c.org, "execution.rejected")).toEqual([]);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toEqual([]);
  });

  it("raced with an approval: the answer is sent, or the person has the conversation, never both", async () => {
    for (let round = 0; round < 6; round++) {
      const c = await seedAnswer();
      gateway.state.delivered.length = 0;
      const [approved, taken] = await Promise.all([
        post(`/api/v1/organizations/${c.org}/approvals/${c.approval}/approve`, c.helena.headers, {
          last_seen_message_id: c.seen,
        }),
        take(c),
      ]);
      expect([approved.statusCode, taken.statusCode].sort()).toEqual([200, 409]);
      const sent = approved.statusCode === 200;
      expect(gateway.state.delivered).toHaveLength(sent ? 1 : 0);
      expect((await ownerOf(c.id)).owner).toBe(sent ? "ai" : "user");
    }
  });

  it("one already in a colleague's name stays there", async () => {
    const c = await seedAnswer();
    const rui = await seedPerson(c.org, "operator", RUI);
    await pool.query(
      `UPDATE conversations SET current_owner_type = 'user', current_owner_id = $2,
              status = 'waiting_human' WHERE id = $1`,
      [c.id, rui.membershipId],
    );
    expect((await take(c)).json()).toMatchObject({ next: "none", conversation_owner: "person" });
    expect((await ownerOf(c.id)).owner_id).toBe(rui.membershipId);
    expect(await auditOf(c.org, "conversation.taken_by_person")).toEqual([]);
  });

  it("without the conversations module: refused, nothing rejected, and the read had said so", async () => {
    const c = await seedAnswer();
    const other = await seedPerson(c.org, "admin", RUI);
    await setMemberAdjustments(pool, other.membershipId, { remove_modules: ["conversations"] });
    expect(await canTake(c, other.headers)).toEqual({ allowed: false, because: "module_missing" });
    expect(refusalOf(await take(c, other.headers))).toEqual({
      status: 403,
      code: "FORBIDDEN",
      details: { module: "conversations" },
    });
    expect(await statusOf(c.approval)).toBe("waiting_approval");
    expect((await ownerOf(c.id)).owner).toBe("ai");
  });
});

describe("a message nobody confirmed, and whoever writes after it", () => {
  /** What the customer received, whichever name each went by. */
  const received = () => gateway.state.delivered.map((one) => one.text);

  it("a colleague's message that fell into doubt after the screen was read: refused before anything leaves", async () => {
    const c = await seedCase();
    const rui = await seedPerson(c.org, "operator", RUI);
    // Rui's screen was read here, with nothing in doubt.
    const before = await doubtsOf({ ...c, helena: rui });
    expect(before).toEqual([]);
    script(lost);
    expect((await reply(c, messageOf(c))).statusCode).toBe(502);

    const mine = messageOf(c, { text: OTHER_ANSWER });
    const asked = refusalOf(await reply(c, { ...mine, unconfirmed_seen: before }, rui.headers));
    expect(asked).toEqual({
      status: 409,
      code: "CONVERSATION_SEND_UNCONFIRMED",
      details: { conversation_id: c.id, untold_messages: 1 },
    });
    // A screen from before the field says nothing, and is refused the same way.
    expect(refusalOf(await reply(c, mine, rui.headers))).toEqual(asked);
    // An id that is no doubt of this conversation tells the person of none.
    expect(
      refusalOf(await reply(c, { ...mine, unconfirmed_seen: [newId()] }, rui.headers)).code,
    ).toBe("CONVERSATION_SEND_UNCONFIRMED");
    expect(gateway.state.calls).toHaveLength(1);
    expect(await auditOf(c.org, "conversation.send_attempted")).toHaveLength(1);

    // Told, and it goes, once.
    sentOf(await replyTold(c, mine, rui.headers));
    expect(received()).toEqual([ANSWER, OTHER_ANSWER]);
  });

  it("two messages in doubt: being told of one is not being told of both", async () => {
    const c = await seedCase();
    script(lost);
    await reply(c, messageOf(c));
    const [first] = await doubtsOf(c);
    script(lost);
    await reply(c, messageOf(c, { text: OTHER_ANSWER, unconfirmed_seen: [first] }));
    const both = await doubtsOf(c);
    expect(both).toHaveLength(2);
    expect(both[0]).toBe(first);
    const third = messageOf(c, { text: AI_TEXT });
    expect(refusalOf(await reply(c, { ...third, unconfirmed_seen: [first] })).details).toEqual({
      conversation_id: c.id,
      untold_messages: 1,
    });
    sentOf(await reply(c, { ...third, unconfirmed_seen: both }));
  });

  it("a doubt is asked about last: what stops the message anyway is said first", async () => {
    const c = await seedCase();
    script(lost);
    await reply(c, messageOf(c));
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    expect(refusalOf(await reply(c, messageOf(c))).code).toBe("CONVERSATION_MOVED");
  });

  describe.each([
    ["of today", false],
    ["that keeps the name before it calls the channel", true],
  ])("with a gateway %s", (_name, newer) => {
    it("a machine's repeat never sends again; a person's choice really does, once however often it is pressed", async () => {
      gateway.state.newer = newer;
      const c = await seedCase();
      const body = messageOf(c);
      script(lost);
      expect((await reply(c, body)).statusCode).toBe(502);
      for (let n = 0; n < 3; n++) {
        expect(refusalOf(await reply(c, body)).code).toBe("CONVERSATION_SEND_UNCONFIRMED");
      }
      expect(received()).toEqual([ANSWER]);

      // The person is told, and chooses to send it again: it goes, and is lost again.
      const told = await doubtsOf(c);
      const chosen = { ...body, unconfirmed_seen: told };
      script(lost);
      expect((await reply(c, chosen)).statusCode).toBe(502);
      expect(received()).toEqual([ANSWER, ANSWER]);
      // The same choice pressed again, by whoever: nothing.
      for (let n = 0; n < 3; n++) {
        expect(refusalOf(await reply(c, chosen)).code).toBe("CONVERSATION_SEND_UNCONFIRMED");
      }
      expect(received()).toEqual([ANSWER, ANSWER]);

      // Another choice, over the new doubt: sent, and nothing is in doubt any more.
      const again = await doubtsOf(c);
      expect(again).toHaveLength(1);
      expect(again).not.toEqual(told);
      sentOf(await reply(c, { ...body, unconfirmed_seen: again }));
      expect(received()).toEqual([ANSWER, ANSWER, ANSWER]);
      expect(await doubtsOf(c)).toEqual([]);

      const own = `person:${c.id}:${body.client_message_id}`;
      const names = [...new Set(gateway.state.delivered.map((one) => one.key))];
      // By either gateway: the first name is spent, and each choice has its own.
      expect(names).toEqual([own, `${own}:again:${told[0]}`, `${own}:again:${again[0]}`]);
      expect(gateway.state.calls).toHaveLength(3);
      for (const { key } of gateway.state.calls)
        expect(key).toMatch(/^[A-Za-z0-9._\-:/=+]{1,128}$/);
    });

    it("chosen again, when the gateway knows that it had arrived: found, and not sent", async () => {
      gateway.state.newer = newer;
      const c = await seedCase();
      const body = messageOf(c);
      script(deliveredThenSilent);
      await reply(c, body);
      await ageTheTries(c.id);
      sentOf(await replyTold(c, body));
      expect(received()).toEqual([ANSWER]);
      expect((await outgoingOf(c.talk)).map((m) => m.content_text)).toEqual([ANSWER]);
    });

    it("a request still running at the gateway is waited for, and never told as not sent", async () => {
      gateway.state.newer = newer;
      const c = await seedCase();
      const inside = gate();
      script(async (accept) => {
        void inside.step(accept);
        return failure("UNKNOWN");
      });
      const body = messageOf(c);
      const res = refusalOf(await reply(c, body));
      expect(res.details).toMatchObject({ send_unconfirmed: true });
      inside.open();
    });
  });

  it.each([
    // Code, status and code of the answer, whether anything stays in doubt, how many requests.
    ["SEND_OUTCOME_UNKNOWN", 502, "UPSTREAM_UNAVAILABLE", true, 1],
    ["IDEMPOTENCY_IN_PROGRESS", 502, "UPSTREAM_UNAVAILABLE", true, 4],
    ["META_UNAVAILABLE", 502, "UPSTREAM_UNAVAILABLE", true, 1],
    ["RATE_LIMITED", 502, "UPSTREAM_UNAVAILABLE", false, 4],
    ["META_REJECTED", 409, "MESSAGE_REFUSED_BY_CHANNEL", false, 1],
    ["CONFLICT", 409, "MESSAGE_CANNOT_BE_SENT", false, 1],
    ["IDEMPOTENCY_CONFLICT", 400, "INVALID_INPUT", false, 1],
  ])(
    "the newer gateway's %s, to a person's message: %s %s, in doubt %s, %s requests",
    async (code, status, said, doubt, requests) => {
      const c = await seedCase();
      script(...Array.from({ length: requests }, () => answers(code)));
      const res = refusalOf(await reply(c, messageOf(c)));
      expect([res.status, res.code]).toEqual([status, said]);
      expect(res.details?.["send_unconfirmed"] === true).toBe(doubt);
      expect((await detailOf(c)).send_unconfirmed).toBe(doubt);
      expect(gateway.state.calls).toHaveLength(requests);
      expect(new Set(gateway.state.calls.map((call) => call.key)).size).toBe(1);
      expect(gateway.state.delivered).toEqual([]);
    },
  );

  it("refused by the channel and sent again: under a name of its own, since the first is spent", async () => {
    for (const newer of [false, true]) {
      gateway.state.newer = newer;
      gateway.state.calls.length = 0;
      gateway.state.delivered.length = 0;
      const c = await seedCase();
      const body = messageOf(c);
      script(answers("META_REJECTED"));
      expect((await reply(c, body)).statusCode).toBe(409);
      sentOf(await reply(c, body));
      sentOf(await reply(c, body));
      expect(received()).toEqual([ANSWER]);
      expect(new Set(gateway.state.calls.map((call) => call.key)).size).toBe(2);
    }
  });

  it("the gateway says that the message is still running: the person is told that nobody knows", async () => {
    const c = await seedCase();
    script(...Array.from({ length: 4 }, () => answers("IDEMPOTENCY_IN_PROGRESS")));
    const res = refusalOf(await reply(c, messageOf(c)));
    expect(res).toMatchObject({
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
      details: { send_unconfirmed: true, retry_after_seconds: expect.any(Number) as number },
    });
    expect((await detailOf(c)).unconfirmed_messages).toHaveLength(1);
    expect(new Set(gateway.state.calls.map((call) => call.key)).size).toBe(1);
  });
});

describe("an answer of the AI nobody confirmed, given up to a person", () => {
  /** An answer that waits, tried once by an approval or an edit, whose message may have arrived. */
  async function seedDoubt(over: { text?: string; step?: Step } = {}) {
    const c = await seedCase({ owner: "ai" });
    const approval = await seeds.seedExecution(c.talk, { text: AI_TEXT });
    const decide = (what: string, body: Record<string, unknown>, headers = c.helena.headers) =>
      post(`/api/v1/organizations/${c.org}/approvals/${approval}/${what}`, headers, {
        last_seen_message_id: c.seen,
        ...body,
      });
    const read = async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/organizations/${c.org}/approvals/${approval}`,
        headers: c.helena.headers,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as {
        state: string;
        text: string | null;
        send_unconfirmed: boolean;
        send_unconfirmed_id: string | null;
        unconfirmed_text: string | null;
      };
    };
    script(over.step ?? lost);
    const first =
      over.text === undefined ? decide("approve", {}) : decide("edit", { text: over.text });
    expect((await first).statusCode).toBe(502);
    return { ...c, approval, decide, read };
  }
  const take = (c: Awaited<ReturnType<typeof seedDoubt>>) =>
    c.decide("reject", { reason_code: "answer_myself", then: "take" });

  it("is told to whoever opens the conversation, with its text, and in the list with none", async () => {
    const c = await seedDoubt();
    const rui = await seedPerson(c.org, "operator", RUI);
    expect((await take(c)).json()).toMatchObject({ next: "with_me" });
    for (const reader of [c.helena, rui]) {
      const detail = await detailOf({ ...c, helena: reader });
      expect(detail.send_unconfirmed).toBe(true);
      expect(detail.unconfirmed_messages).toMatchObject([
        { from: "ai", text: AI_TEXT, by_me: false, person_name: null, running_until: null },
      ]);
    }
    const line = (await waitingOf(c)).find((one) => one.id === c.id);
    expect(line?.send_unconfirmed).toBe(true);
    expect(JSON.stringify(line)).not.toContain(AI_TEXT);

    // Whoever writes has to have been told of it, the person who took it included.
    const mine = messageOf(c);
    expect(refusalOf(await reply(c, mine)).code).toBe("CONVERSATION_SEND_UNCONFIRMED");
    expect(gateway.state.delivered).toHaveLength(1);
    sentOf(await replyTold(c, mine, rui.headers));
    // A message that arrives says nothing of the answer: it is still not known.
    expect((await detailOf(c)).send_unconfirmed).toBe(true);
    // In no other conversation of the business.
    const other = await seedTalk(c.org, { owner: "queue" });
    expect((await detailOf({ ...c, id: other.conversationId })).send_unconfirmed).toBe(false);
    expect(logLines.join("\n")).not.toContain("Topazio");
  });

  it("an edited one is its writer's, with their words", async () => {
    const c = await seedDoubt({ text: OTHER_ANSWER });
    await take(c);
    const rui = await seedPerson(c.org, "operator", RUI);
    expect((await detailOf(c)).unconfirmed_messages).toMatchObject([
      { from: "person", text: OTHER_ANSWER, by_me: true, person_name: "Helena" },
    ]);
    expect((await detailOf({ ...c, helena: rui })).unconfirmed_messages).toMatchObject([
      { by_me: false, person_name: "Helena" },
    ]);
  });

  it("the AI reads it too, where it was sent, also days later and with none of its words", async () => {
    const c = await seedDoubt();
    await take(c);
    expect((await giveBack(c)).statusCode).toBe(200);
    await say(c.talk, "customer", CUSTOMER_SAID_AGAIN, 0);
    const history = async () =>
      (await orchestration.buildDispatchMessages(c.talk.key, c.id)).map((m) => m.content);
    const told =
      "The AI assistant sent an answer that does not appear here; " +
      "it is not known whether the customer received it.";
    expect(await history()).toEqual([
      CUSTOMER_SAID,
      told,
      "A person of the human team took the conversation.",
      "The human team returned the conversation to the AI assistant.",
      CUSTOMER_SAID_AGAIN,
    ]);
    await pool.query(`UPDATE message_records SET id = $2 WHERE id = $1`, [
      c.seen,
      idAt(Date.now() - 50 * HOUR),
    ]);
    await pool.query(
      `UPDATE audit_events SET created_at = created_at - interval '49 hours' WHERE organization_id = $1`,
      [c.org],
    );
    expect(await history()).toContain(told);
    // The screens say it for a day.
    expect((await detailOf(c)).send_unconfirmed).toBe(false);
  });

  it("one the AI sent by itself is told the same, and one that surely did not leave is not", async () => {
    for (const [step, unconfirmed] of [
      [lost, true],
      [answers("META_REJECTED"), false],
    ] as const) {
      const c = await seedCase({ owner: "ai" });
      const execution = await seeds.seedExecution(c.talk, { status: "processing", text: "" });
      await pool.query(
        `UPDATE executions SET execution_mode = 'autonomous_supervised' WHERE id = $1`,
        [execution],
      );
      const { completeExecution } = await import("@/modules/executions/completion.js");
      gateway.state.calls.length = 0;
      script(step);
      await completeExecution(execution, {
        response_text: AI_TEXT,
        sentiment: "neutral",
        strategy: "react",
        usage: {},
        proposals: [],
      });
      // One request: the AI does not insist.
      expect(gateway.state.calls).toHaveLength(1);
      expect((await ownerOf(c.id)).owner).toBe("queue");
      expect((await detailOf(c)).unconfirmed_messages.map((one) => [one.from, one.text])).toEqual(
        unconfirmed ? [["ai", AI_TEXT]] : [],
      );
    }
  });

  it("another text sent over it: both are told, what arrived and what may have", async () => {
    gateway.state.newer = true;
    const c = await seedDoubt({ text: OTHER_ANSWER });
    const doubt = await c.read();
    expect(doubt).toMatchObject({
      state: "waiting",
      text: AI_TEXT,
      send_unconfirmed: true,
      unconfirmed_text: OTHER_ANSWER,
    });
    // The same name the conversation gives it.
    expect(await doubtsOf(c)).toEqual([doubt.send_unconfirmed_id]);

    const sent = await c.decide("edit", {
      text: ANSWER,
      send_unconfirmed_id: doubt.send_unconfirmed_id,
    });
    expect(sent.json()).toMatchObject({ state: "sent", send_unconfirmed: true });
    expect(gateway.state.delivered.map((one) => one.text)).toEqual([OTHER_ANSWER, ANSWER]);
    expect(await c.read()).toMatchObject({
      state: "sent",
      text: ANSWER,
      send_unconfirmed: true,
      send_unconfirmed_id: doubt.send_unconfirmed_id,
      unconfirmed_text: OTHER_ANSWER,
    });
    const detail = await detailOf(c);
    expect(detail.messages.at(-1)).toMatchObject({ text: ANSWER, person_name: "Helena" });
    expect(detail.unconfirmed_messages).toMatchObject([{ text: OTHER_ANSWER, from: "person" }]);
  });

  it("the gateway knows that the first text arrived: it is what everybody reads, and the second never leaves", async () => {
    for (const newer of [false, true]) {
      gateway.state.newer = newer;
      const c = await seedDoubt({
        text: OTHER_ANSWER,
        // The gateway ended well and its answer was lost on the way here.
        step: (accept) => {
          accept();
          return failure("UNKNOWN");
        },
      });
      await pool.query(
        `UPDATE audit_events SET created_at = created_at - interval '5 minutes'
          WHERE entity_id = $1`,
        [c.approval],
      );
      gateway.state.delivered.length = 0;
      const rui = await seedPerson(c.org, "operator", RUI);
      const { send_unconfirmed_id } = await c.read();
      const second = await c.decide("edit", { text: ANSWER, send_unconfirmed_id }, rui.headers);
      expect(refusalOf(second)).toMatchObject({
        code: "APPROVAL_NOT_WAITING",
        details: { state: "sent" },
      });
      expect(gateway.state.delivered).toEqual([]);
      expect(await c.read()).toMatchObject({
        state: "sent",
        text: OTHER_ANSWER,
        send_unconfirmed: false,
        unconfirmed_text: null,
      });
      const detail = await detailOf(c);
      expect(detail.messages.at(-1)).toMatchObject({
        text: OTHER_ANSWER,
        from: "person",
        person_name: "Helena",
      });
      expect(detail.unconfirmed_messages).toEqual([]);
    }
  });

  it("the same text chosen again really goes, once a choice, and leaves nothing in doubt", async () => {
    gateway.state.newer = true;
    const c = await seedDoubt();
    const { send_unconfirmed_id: told } = await c.read();
    script(lost);
    expect((await c.decide("approve", { send_unconfirmed_id: told })).statusCode).toBe(502);
    for (let n = 0; n < 3; n++) {
      expect(refusalOf(await c.decide("approve", { send_unconfirmed_id: told })).code).toBe(
        "APPROVAL_SEND_UNCONFIRMED",
      );
    }
    expect(gateway.state.delivered).toHaveLength(2);
    const { send_unconfirmed_id: next } = await c.read();
    expect(next).not.toBe(told);
    const done = await c.decide("approve", { send_unconfirmed_id: next });
    expect(done.json()).toMatchObject({ state: "sent", send_unconfirmed: false });
    expect(gateway.state.delivered.map((one) => one.key)).toEqual([
      `delivery:${c.approval}`,
      `delivery:${c.approval}:again:${told}`,
      `delivery:${c.approval}:again:${next}`,
    ]);
    expect((await detailOf(c)).unconfirmed_messages).toEqual([]);
  });

  it("the staff does not run again an execution whose answer left, or may have", async () => {
    const c = await seedDoubt();
    await take(c);
    await pool.query(`UPDATE executions SET status = 'error' WHERE id = $1`, [c.approval]);
    for (const run of [staff.replay, staff.overrideAi]) {
      await expect(run(c.approval, "try again", newId())).rejects.toMatchObject({
        code: "EXECUTION_ANSWER_SENT",
        details: { sending: "unconfirmed" },
      });
    }
    await pool.query(`UPDATE executions SET status = 'dead_letter' WHERE id = $1`, [c.approval]);
    await expect(staff.deadLetterReplay(c.approval, "again", newId())).rejects.toMatchObject({
      code: "EXECUTION_ANSWER_SENT",
    });
    expect(await executionsOf(c.id)).toHaveLength(1);
    expect((await ownerOf(c.id)).owner).toBe("user");
  });
});

describe("who writes nothing", () => {
  const TABLES = [
    "conversations",
    "conversation_pipeline_state",
    "message_records",
    "customers",
    "audit_events",
    "executions",
  ];
  /** Refused on both writes with every table of a conversation away: nothing of one was read. */
  async function expectRefused(
    c: Case,
    headers: Record<string, string>,
    status: number,
    details: Record<string, unknown> | undefined,
  ): Promise<void> {
    for (const table of TABLES) await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    try {
      for (const res of [
        await reply(c, messageOf(c), headers),
        await giveBack(c, c.seen, headers),
      ]) {
        expect(res.statusCode, res.body).toBe(status);
        if (status !== 401) expect(refusalOf(res).details).toEqual(details);
      }
    } finally {
      for (const table of TABLES) await pool.query(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "queue" });
  }

  it("nobody, a professional, a login without the module, a stranger", async () => {
    const c = await seedCase();
    await expectRefused(c, {}, 401, undefined);
    const professional = await seedPerson(c.org, "professional_viewer", RUI);
    await setMemberAdjustments(pool, professional.membershipId, {
      add_modules: ["conversations"],
    });
    await expectRefused(c, professional.headers, 403, { required_role: "operator" });
    const without = await seedPerson(c.org, "owner", RUI);
    await setMemberAdjustments(pool, without.membershipId, { remove_modules: ["conversations"] });
    await expectRefused(c, without.headers, 403, { module: "conversations" });
    const stranger = await seedPerson(await seedOrganization(), "owner", RUI);
    await expectRefused(
      c,
      { ...stranger.headers, "x-test-clerk-organization": c.org },
      403,
      undefined,
    );
  });

  it("a partner key, and a partner's person without the module", async () => {
    const c = await seedCase();
    const partner = await partnerOwning(c.org);
    await expectRefused(c, bearer(partner.key), 403, { reason: "person_required" });
    const person = await personOf(partner, c.org, ["approvals"]);
    await expectRefused(c, person.headers, 403, { module: "conversations" });
  });

  it("another business: its conversation answers as one that does not exist", async () => {
    const c = await seedCase();
    const other = await seedCase();
    const unknown = newId();
    const mine = { org: other.org, helena: other.helena, seen: other.seen };
    const shape = (res: LightMyRequestResponse, id: string) =>
      JSON.stringify(refusalOf(res)).replaceAll(id, "ID");
    const replies = [
      shape(await reply({ ...mine, id: c.id }, messageOf(c)), c.id),
      shape(await reply({ ...mine, id: unknown }, messageOf(c)), unknown),
    ];
    const returns = [
      shape(await giveBack({ ...mine, id: c.id }, c.seen), c.id),
      shape(await giveBack({ ...mine, id: unknown }, c.seen), unknown),
    ];
    for (const [theirs, none] of [replies, returns]) {
      expect(theirs).toBe(none);
      expect(theirs).toContain('"status":404');
    }
    expect(gateway.state.calls).toEqual([]);
    expect(await ownerOf(c.id)).toMatchObject({ owner: "queue" });
  });

  it("a write without its key", async () => {
    const c = await seedCase();
    const res = await app.inject({
      method: "POST",
      url: `${base(c.org)}/${c.id}/messages`,
      headers: c.helena.headers,
      payload: messageOf(c),
    });
    expect(refusalOf(res)).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    expect(gateway.state.calls).toEqual([]);
  });
});

describe("what a write leaves behind", () => {
  it("no text, name or phone in a log line, an audit event, a kept answer or an error", async () => {
    const c = await seedCase();
    const answersOf: string[] = [];
    const keep = async (res: Promise<LightMyRequestResponse>) => {
      const done = await res;
      answersOf.push(done.body);
      return done;
    };
    script(silent, answers("META_REJECTED"), answers("META_UNAVAILABLE"));
    await keep(reply(c, messageOf(c)));
    // Refused over the one in doubt, and then told of it.
    await keep(reply(c, messageOf(c)));
    await keep(replyTold(c, messageOf(c)));
    await keep(replyTold(c, messageOf(c)));
    const sent = sentOf(await keep(replyTold(c, messageOf(c))));
    await keep(reply(c, messageOf(c)));
    await keep(reply(c, messageOf(c, { text: `Ametista${"a".repeat(4096)}` })));
    script(deliveredThenWithout("message_records"));
    await keep(replyTold(c, messageOf(c, { last_seen_message_id: sent.message.id })));
    await bringBack("message_records");
    await keep(giveBack(c));
    const last = (await detailOf(c)).messages.at(-1)!.id;
    await keep(giveBack(c, last));

    const trail = JSON.stringify(
      (
        await pool.query(
          `SELECT * FROM audit_events WHERE organization_id = $1
              AND action NOT LIKE 'conversation.handoff%'`,
          [c.org],
        )
      ).rows,
    );
    const kept: string[] = [];
    for (const key of await redis.keys("idempotency:*")) kept.push((await redis.get(key)) ?? "");
    expect(kept.length).toBeGreaterThanOrEqual(2);
    expect(logLines.length).toBeGreaterThan(0);
    for (const word of PRIVATE_WORDS) {
      expect(answersOf.join("\n"), `an answer: ${word}`).not.toContain(word);
      expect(trail, `the trail: ${word}`).not.toContain(word);
      expect(kept.join("\n"), `a kept answer: ${word}`).not.toContain(word);
      expect(logLines.join("\n"), `a log line: ${word}`).not.toContain(word);
    }
  });
});
