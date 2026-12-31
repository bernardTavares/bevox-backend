/**
 * Integration test — reading the conversations that wait for a person, over
 * HTTP:
 *
 *   /api/v1/organizations/{organization_id}/conversations/waiting         GET
 *   /api/v1/organizations/{organization_id}/conversations/summary         GET
 *   /api/v1/organizations/{organization_id}/conversations/{id}            GET
 *   /api/v1/organizations/{organization_id}/conversations/{id}/messages   GET
 *
 * A conversation is the most personal data the product holds. What this file
 * holds:
 *
 *  - who may read: by role and by module, for a Bevox login and a partner's
 *    person; the professional's role, a caller without the module, a member
 *    of another organization and a partner key read nothing, each refused
 *    before anything of a conversation is read;
 *  - one organization never reads another's list, count, conversation or
 *    messages, and an id of another organization answers as one that does
 *    not exist;
 *  - a line of the list carries no text of a message, no whole phone, no name
 *    but the customer's and a first name, and never the reason the AI gave in
 *    its own words: why a conversation waits is a fixed word;
 *  - the list is what the team has, first what needs a reply, and the count
 *    says the same numbers by reading only the conversations that wait;
 *  - one conversation: its messages, what happened to it, the answer of the
 *    AI that waits in it and what the caller may do now; its older messages;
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
 * With CONVERSATIONS_MEASURE=1 the last case also times the list and the
 * count in a business of 5,000 conversations of which 40 wait, and prints
 * what it measured; it asserts nothing about time.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/conversations-read-routes.test.ts
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import pino from "pino";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as DbClient from "@/db/client.js";
import type * as Handoffs from "@/integration/harness-callbacks.repository.js";
import type * as ConversationsRepository from "@/modules/conversations/repository.js";
import type * as Orchestration from "@/modules/orchestration/repository.js";
import type * as PartnerService from "@/modules/partners/service.js";
import type * as StaffActions from "@/modules/staff-ops/actions.repository.js";

import { talkSeeds, type Talk, type TalkSeed } from "./helpers/talks.js";
import { seedMember, setMemberAdjustments, setMemberStatus } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const CLI = { kind: "cli" } as const;

/** A statement of the conversations' repository, given apart from its execution. */
type Statement = ReturnType<typeof ConversationsRepository.waitingCountStatement>;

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
/** The name the channel sent with the customer's messages: on no answer at all. */
const PROFILE_NAME = "Zircao Profile Name";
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
/** Why the AI handed the conversation over, in its own words. */
const HANDOFF_REASON = "Rubi: the customer is upset about a refund and asked for Helena";
/** What somebody typed when giving a conversation back to the AI. */
const TYPED_REASON = "Jade: Marina was answered by phone";
const MEMBER_NAME = "Helena Synthetic Prado";

/** What no line of a list may carry: every text, and every phone but its last four digits. */
const NEVER_IN_A_LIST = [
  MSG_FIRST,
  MSG_AFTER,
  AI_TEXT,
  PERSON_TEXT,
  CAPTION,
  HANDOFF_REASON,
  TYPED_REASON,
  PROFILE_NAME,
  CARD_PHONE,
  CARD_PHONE_DIGITS,
  "90000-0042",
  WROTE_FROM,
  "Quartzo",
  "Granada",
  "Topazio",
  "Ametista",
  "Opala",
  "Rubi",
  "Jade",
  "Zircao",
  // Of a member, a first name and nothing else.
  MEMBER_NAME,
  "Prado",
  "content_text",
  "sender_snapshot",
  "reason",
];
/** What no log line may carry: all of that, and every name. */
const NEVER_LOGGED = [
  ...NEVER_IN_A_LIST.filter((word) => word !== "reason"),
  CUSTOMER_NAME,
  "Marina",
  "Duarte",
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
  customer: CustomerView;
  why: string;
  needs_reply: boolean;
  waiting_since: string | null;
  reply_until: string | null;
  reply_until_day: string | null;
  reply_until_time: string | null;
  last_reply: { person_name: string | null; at: string; day: string; time: string } | null;
}
interface Clock {
  now: string;
  today: string;
  timezone: string;
}
interface Page extends Clock {
  data: Line[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface Counts extends Clock {
  waiting_person: number;
  needs_reply: number;
}
interface Message {
  id: string;
  from: string;
  person_name: string | null;
  by_me: boolean;
  text: string | null;
  media: string | null;
  at: string;
  day: string;
  time: string;
}
interface Happened {
  kind: string;
  why: string | null;
  at: string;
  day: string;
  time: string;
}
interface Permission {
  allowed: boolean;
  because: string | null;
}
interface Detail extends Clock {
  id: string;
  customer: CustomerView;
  channel: string | null;
  owner: string;
  with: { person_name: string | null } | null;
  reply_until: string | null;
  reply_until_day: string | null;
  reply_until_time: string | null;
  messages: Message[];
  has_more: boolean;
  events: Happened[];
  pending_approval_id: string | null;
  can: Record<"reply" | "return_to_ai", Permission>;
}
interface Older extends Clock {
  messages: Message[];
  has_more: boolean;
  events: Happened[];
}

const LINE_KEYS = [
  "customer",
  "id",
  "last_reply",
  "needs_reply",
  "reply_until",
  "reply_until_day",
  "reply_until_time",
  "send_unconfirmed",
  "waiting_since",
  "why",
];
const DETAIL_KEYS = [
  "can",
  "channel",
  "customer",
  "events",
  "has_more",
  "id",
  "messages",
  "now",
  "owner",
  "pending_approval_id",
  "reply_until",
  "reply_until_day",
  "reply_until_time",
  "send_unconfirmed",
  "timezone",
  "today",
  "unconfirmed_messages",
  "with",
];

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let partners: typeof PartnerService;
let repository: typeof ConversationsRepository;
let handoffs: typeof Handoffs;
let orchestration: typeof Orchestration;
let staffActions: typeof StaffActions;
let database: typeof DbClient.getDb;
let newId: () => string;
let flushRedis: () => Promise<unknown>;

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
const { seedOrganization, seedTalk, seedChannel, say, recordChange, seedExecution, seedMany } =
  seeds;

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
  const { initDb, getDb } = await import("@/db/client.js");
  await initDb();
  database = getDb;
  app = await buildServer();
  await app.ready();
  captureLogs(app);

  partners = await import("@/modules/partners/service.js");
  repository = await import("@/modules/conversations/repository.js");
  handoffs = await import("@/integration/harness-callbacks.repository.js");
  orchestration = await import("@/modules/orchestration/repository.js");
  staffActions = await import("@/modules/staff-ops/actions.repository.js");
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

/** A login's active membership in the organization, with the role; returns the membership id. */
async function seedLogin(
  organizationId: string,
  role: Role,
  clerkUserId: string = LOGIN_BY_ROLE[role],
  name?: string,
): Promise<string> {
  return (await seedMember(pool, { organizationId, role, clerkUserId, name })).membershipId;
}

/** A conversation the team has, with one message of the customer. */
async function seedWaiting(
  organizationId: string,
  over: TalkSeed & { wroteMsAgo?: number } = {},
): Promise<{ talk: Talk; id: string; firstMessageId: string }> {
  const { wroteMsAgo, ...talkOver } = over;
  const talk = await seedTalk(organizationId, { owner: "queue", ...talkOver });
  const firstMessageId = await say(talk, "customer", MSG_FIRST, wroteMsAgo ?? 10 * MINUTE);
  return { talk, id: talk.conversationId, firstMessageId };
}

const base = (organizationId: string) => `/api/v1/organizations/${organizationId}/conversations`;
const listUrl = (organizationId: string) => `${base(organizationId)}/waiting`;
const summaryUrl = (organizationId: string) => `${base(organizationId)}/summary`;
const oneUrl = (organizationId: string, id: string) => `${base(organizationId)}/${id}`;
const messagesUrl = (organizationId: string, id: string) =>
  `${oneUrl(organizationId, id)}/messages`;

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

/** The four reads of an organization, the last two of the conversation given. */
const readsOf = (organizationId: string, conversationId: string) => [
  ["GET /conversations/waiting", listUrl(organizationId)],
  ["GET /conversations/summary", summaryUrl(organizationId)],
  ["GET /conversations/:id", oneUrl(organizationId, conversationId)],
  ["GET /conversations/:id/messages", messagesUrl(organizationId, conversationId)],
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

/** Everything of a conversation: a refusal must not need any of it. */
const CONVERSATION_TABLES = [
  "conversations",
  "conversation_pipeline_state",
  "message_records",
  "customers",
  "customer_channels",
  "audit_events",
  "executions",
];

/** Refused on every read, with the tables of a conversation away, and with nothing of one. */
async function expectRefused(
  organizationId: string,
  conversationId: string,
  headers: Record<string, string>,
  status: number,
  details: Record<string, unknown> | undefined,
): Promise<void> {
  await withoutTables(CONVERSATION_TABLES, async () => {
    for (const [name, url] of readsOf(organizationId, conversationId)) {
      const res = await get(url!, headers);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(status);
      if (status !== 401) expect(errorOf(res).details, name).toEqual(details);
      for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME, "0042", "1234"]) {
        if (word === "reason" && details?.["reason"] !== undefined) continue;
        expect(res.body, `${name}: ${word}`).not.toContain(word);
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

const operatorOf = (organizationId: string) => asRole(organizationId, "operator");

async function pageOf(organizationId: string, query = ""): Promise<Page> {
  return bodyOf<Page>(await get(`${listUrl(organizationId)}${query}`, operatorOf(organizationId)));
}

async function countsOf(organizationId: string): Promise<Counts> {
  return bodyOf<Counts>(await get(summaryUrl(organizationId), operatorOf(organizationId)));
}

async function detailOf(
  organizationId: string,
  id: string,
  headers: Record<string, string> = operatorOf(organizationId),
): Promise<Detail> {
  return bodyOf<Detail>(await get(oneUrl(organizationId, id), headers));
}

async function olderOf(organizationId: string, id: string, query = ""): Promise<Older> {
  return bodyOf<Older>(
    await get(`${messagesUrl(organizationId, id)}${query}`, operatorOf(organizationId)),
  );
}

/** The line of a conversation in the first page of its organization's list. */
async function lineOf(organizationId: string, conversationId: string): Promise<Line> {
  const page = await pageOf(organizationId, "?per_page=100");
  const line = page.data.find((candidate) => candidate.id === conversationId);
  if (!line) throw new Error("the conversation is not on the list");
  return line;
}

// ---------------------------------------------------------------------------
// Who may read
// ---------------------------------------------------------------------------

describe("who may read the conversations", () => {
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
      await setMemberAdjustments(pool, membership, { remove_modules: ["conversations"] });
      await expectRefused(org, id, asRole(org, role), 403, { module: "conversations" });
    }
  });

  it("the approvals module does not open the conversations, nor the other way round", async () => {
    const org = await seedOrganization();
    const { id } = await seedWaiting(org);
    const approvalsUrl = `/api/v1/organizations/${org}/approvals`;

    const onlyApprovals = await seedLogin(org, "operator");
    await setMemberAdjustments(pool, onlyApprovals, { remove_modules: ["conversations"] });
    expect((await get(approvalsUrl, asRole(org, "operator"))).statusCode).toBe(200);
    await expectRefused(org, id, asRole(org, "operator"), 403, { module: "conversations" });

    const onlyConversations = await seedLogin(org, "admin");
    await setMemberAdjustments(pool, onlyConversations, { remove_modules: ["approvals"] });
    const refused = await get(approvalsUrl, asRole(org, "admin"));
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused).details).toEqual({ module: "approvals" });
    for (const [name, url] of readsOf(org, id)) {
      expect((await get(url!, asRole(org, "admin"))).statusCode, name).toBe(200);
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

    const reader = await personOf(partner, org, "operator", ["conversations"]);
    for (const [name, url] of readsOf(org, id)) {
      expect((await get(url!, bearer(reader.token))).statusCode, name).toBe(200);
    }

    // The module is stored for the role, and the partner did not ask for it.
    const unasked = await personOf(partner, org, "operator", ["approvals"]);
    await expectRefused(org, id, bearer(unasked.token), 403, { module: "conversations" });

    // Asked as a professional: the module's minimum cuts it.
    const professional = await personOf(partner, org, "professional_viewer", ["conversations"]);
    await expectRefused(org, id, bearer(professional.token), 403, { module: "conversations" });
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
  it("its list and its count hold only its own conversations", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    await seedLogin(theirs, "operator", OTHER_OPERATOR_LOGIN);
    const own = await seedWaiting(mine);
    const other = await seedWaiting(theirs, { name: "Another Synthetic Customer" });
    await seedWaiting(theirs, { name: "Another Synthetic Customer" });

    const page = await pageOf(mine);
    expect(page.data.map((line) => line.id)).toEqual([own.id]);
    expect(page.pagination.total).toBe(1);
    expect(JSON.stringify(page)).not.toContain(other.id);
    expect(JSON.stringify(page)).not.toContain("Another Synthetic Customer");
    expect(await countsOf(mine)).toMatchObject({ waiting_person: 1, needs_reply: 1 });

    const theirPage = bodyOf<Page>(
      await get(listUrl(theirs), asLogin(theirs, OTHER_OPERATOR_LOGIN)),
    );
    expect(theirPage.pagination.total).toBe(2);
    expect(theirPage.data.map((line) => line.id)).toContain(other.id);
  });

  it("a conversation of another organization answers exactly as one that does not exist", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    const other = await seedWaiting(theirs);
    const unknown = newId();

    for (const url of [oneUrl, messagesUrl]) {
      const asked = await get(url(mine, other.id), operatorOf(mine));
      const missing = await get(url(mine, unknown), operatorOf(mine));
      expect(asked.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(JSON.stringify(errorOf(asked)).replaceAll(other.id, "<id>")).toBe(
        JSON.stringify(errorOf(missing)).replaceAll(unknown, "<id>"),
      );
      for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME]) {
        if (word !== "reason") expect(asked.body).not.toContain(word);
      }
    }
  });

  it("a member of one organization is refused in the path of another", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "owner");
    const other = await seedWaiting(theirs);
    await expectRefused(theirs, other.id, asRole(theirs, "owner"), 403, undefined);
  });

  it("a conversation whose customer is another organization's is nobody's", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    // A row that should not exist: a conversation of mine on their customer.
    const crossed = await seedWaiting(theirs);
    await pool.query(`UPDATE conversations SET organization_id = $1 WHERE id = $2`, [
      mine,
      crossed.id,
    ]);
    await pool.query(
      `UPDATE conversation_pipeline_state SET organization_id = $1 WHERE conversation_id = $2`,
      [mine, crossed.id],
    );

    const page = await pageOf(mine);
    expect(page.data).toEqual([]);
    expect(page.pagination.total).toBe(0);
    expect(await countsOf(mine)).toMatchObject({ waiting_person: 0, needs_reply: 0 });
    expect((await get(oneUrl(mine, crossed.id), operatorOf(mine))).statusCode).toBe(404);
    expect((await get(messagesUrl(mine, crossed.id), operatorOf(mine))).statusCode).toBe(404);
  });

  it("a conversation shows no message and no event of another conversation or organization", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    const own = await seedWaiting(mine);
    const neighbour = await seedTalk(mine, { name: "Neighbour Synthetic", owner: "queue" });
    await say(neighbour, "customer", "Safira: a message of another conversation", 5 * MINUTE);
    await recordChange(neighbour, "conversation.handoff_organization_suspended", 5 * MINUTE);
    const other = await seedTalk(theirs, { owner: "queue" });
    await say(other, "customer", "Esmeralda: a message of another organization", 5 * MINUTE);
    // An event that names my conversation from inside another organization.
    await recordChange(own.talk, "conversation.handoff_timeout", 5 * MINUTE, {
      organizationId: theirs,
    });

    const detail = await detailOf(mine, own.id);
    expect(detail.messages.map((message) => message.text)).toEqual([MSG_FIRST]);
    expect(detail.events).toEqual([]);
    expect(JSON.stringify(detail)).not.toMatch(/Safira|Esmeralda/);
    // And its line says the team took it: nothing of its own records the AI handing it over.
    expect((await lineOf(mine, own.id)).why).toBe("team_took");
  });

  it("refuses, as no message of the conversation, one of another conversation or organization", async () => {
    const mine = await seedOrganization();
    const theirs = await seedOrganization();
    await seedLogin(mine, "operator");
    const own = await seedWaiting(mine);
    const neighbour = await seedWaiting(mine);
    const other = await seedWaiting(theirs);

    const refusals = [];
    for (const before of [neighbour.firstMessageId, other.firstMessageId, newId()]) {
      const res = await get(`${messagesUrl(mine, own.id)}?before=${before}`, operatorOf(mine));
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res).code).toBe("INVALID_INPUT");
      refusals.push(JSON.stringify(errorOf(res)));
    }
    // One that exists elsewhere is told nothing more than one that exists nowhere.
    expect(new Set(refusals).size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

describe("the list", () => {
  it("lists what the team has, in the queue or in a person's name, and nothing else", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const queued = await seedWaiting(org, { owner: "queue", wroteMsAgo: 30 * MINUTE });
    const named = await seedWaiting(org, { owner: "user", wroteMsAgo: 20 * MINUTE });
    const answered = await seedWaiting(org, {
      owner: "user",
      status: "waiting_customer",
      wroteMsAgo: 10 * MINUTE,
    });
    // The AI has it; it is closed.
    await seedWaiting(org, { owner: "ai" });
    await seedWaiting(org, { owner: "queue", status: "closed" });

    const page = await pageOf(org);
    expect(page.data.map((line) => line.id)).toEqual([queued.id, named.id, answered.id]);
    expect(page.pagination).toEqual({ page: 1, per_page: 25, total: 3, total_pages: 1 });

    // No filter is taken: asking for something else changes nothing.
    const asked = await pageOf(org, "?status=closed&owner=ai&q=Marina");
    expect(asked.data.map((line) => line.id)).toEqual([queued.id, named.id, answered.id]);
  });

  it("puts first what needs a reply, the customer that waits longest first, then the one answered longest ago", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const helena = await seedLogin(org, "admin", "test_login_helena", MEMBER_NAME);

    // The customer waits since 50 minutes ago.
    const waits = await seedTalk(org, { owner: "queue" });
    await say(waits, "customer", MSG_FIRST, 50 * MINUTE);
    // Answered once by the AI; the customer wrote twice since: it waits since the first of them.
    const again = await seedTalk(org, { owner: "queue" });
    await say(again, "customer", MSG_FIRST, 3 * HOUR);
    await say(again, "ai", AI_TEXT, 3 * HOUR - 10 * MINUTE);
    await say(again, "customer", MSG_AFTER, 20 * MINUTE);
    await say(again, "customer", MSG_AFTER, 10 * MINUTE);
    // A person answered 90 minutes ago, and another conversation 4 hours ago.
    const answered = await seedTalk(org, { owner: "user", ownerId: helena });
    await say(answered, "customer", MSG_FIRST, 2 * HOUR);
    await say(answered, { membershipId: helena }, PERSON_TEXT, 90 * MINUTE);
    const answeredLongAgo = await seedTalk(org, { owner: "user", ownerId: helena });
    await say(answeredLongAgo, "customer", MSG_FIRST, 5 * HOUR);
    await say(answeredLongAgo, { membershipId: helena }, PERSON_TEXT, 4 * HOUR);
    // The team took it after the AI answered.
    const afterTheAi = await seedTalk(org, { owner: "user" });
    await say(afterTheAi, "customer", MSG_FIRST, 30 * MINUTE);
    await say(afterTheAi, "ai", AI_TEXT, 25 * MINUTE);
    // Nothing was ever written in it.
    const silent = await seedTalk(org, { owner: "queue" });

    const res = await get(listUrl(org), operatorOf(org));
    const page = bodyOf<Page>(res);
    expect(page.data.map((line) => line.id)).toEqual([
      waits.conversationId,
      again.conversationId,
      answeredLongAgo.conversationId,
      answered.conversationId,
      afterTheAi.conversationId,
      silent.conversationId,
    ]);
    const [first, second, third, fourth, fifth, sixth] = page.data;

    // The customer's message is the last: since when it waits, and until when a reply can go.
    expect([first!.needs_reply, first!.last_reply]).toEqual([true, null]);
    near(first!.waiting_since, Date.now() - 50 * MINUTE);
    near(first!.reply_until, Date.now() - 50 * MINUTE + 24 * HOUR);
    expect(second!.needs_reply).toBe(true);
    near(second!.waiting_since, Date.now() - 20 * MINUTE);
    // The channel counts from the customer's newest message.
    near(second!.reply_until, Date.now() - 10 * MINUTE + 24 * HOUR);

    // A person's message is the last: who answered, by a first name, and when.
    expect([third!.needs_reply, third!.waiting_since]).toEqual([false, null]);
    expect(third!.last_reply?.person_name).toBe("Helena");
    near(third!.last_reply!.at, Date.now() - 4 * HOUR);
    expect(sorted(third!.last_reply!)).toEqual(["at", "day", "person_name", "time"]);
    near(fourth!.last_reply!.at, Date.now() - 90 * MINUTE);
    near(fourth!.reply_until, Date.now() - 2 * HOUR + 24 * HOUR);

    // The AI's message is the last, and no message at all: neither.
    for (const line of [fifth!, sixth!]) {
      expect([line.needs_reply, line.waiting_since, line.last_reply]).toEqual([false, null, null]);
    }
    // With no message of the customer there is nothing to count the channel's limit from.
    expect(sixth!.reply_until).toBeNull();

    expect(await countsOf(org)).toMatchObject({ waiting_person: 6, needs_reply: 2 });
    for (const word of NEVER_IN_A_LIST) expect(res.body, word).not.toContain(word);
  });

  it("carries, in each line, the customer, a fixed word, the times and no text", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const talk = await seedTalk(org, { owner: "queue" });
    await say(talk, "customer", MSG_FIRST, 40 * MINUTE);
    await say(talk, "ai", AI_TEXT, 35 * MINUTE);
    await recordChange(talk, "conversation.handoff_request_human", 34 * MINUTE, {
      reason: HANDOFF_REASON,
    });
    await say(talk, { membershipId: writer }, PERSON_TEXT, 30 * MINUTE);
    await recordChange(talk, "conversation.returned_to_ai", 28 * MINUTE, { typed: TYPED_REASON });
    await recordChange(talk, "conversation.handoff_request_human", 12 * MINUTE, {
      reason: HANDOFF_REASON,
    });
    await say(talk, "customer", null, 11 * MINUTE, {
      media: [{ media_key: "key", mime_type: "image/jpeg", filename: null, caption: CAPTION }],
    });
    // The newest message of all is a text of the customer's.
    await say(talk, "customer", MSG_AFTER, 10 * MINUTE);

    const res = await get(listUrl(org), operatorOf(org));
    const page = bodyOf<Page>(res);
    expect(sorted(page)).toEqual(["data", "now", "pagination", "timezone", "today"]);
    const [line] = page.data;
    expect(sorted(line!)).toEqual(LINE_KEYS);
    expect(line).toMatchObject({
      id: talk.conversationId,
      // The end of the number the customer wrote from: where a reply goes.
      customer: { id: talk.customerId, name: CUSTOMER_NAME, phone_tail: "1234" },
      why: "asked_person",
      needs_reply: true,
      last_reply: null,
    });
    expect(sorted(line!.customer)).toEqual(["id", "name", "phone_tail"]);
    // It waits since the first message nobody answered; the channel counts from the last.
    near(line!.waiting_since, Date.now() - 11 * MINUTE);
    near(line!.reply_until, Date.now() - 10 * MINUTE + 24 * HOUR);
    for (const word of NEVER_IN_A_LIST) expect(res.body, word).not.toContain(word);
  });

  it("counts a wait from the earlier of the channel's stamp and the time the server recorded", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const one = async (recordedMsAgo: number, stampedMsAgo: number | null) => {
      const talk = await seedTalk(org, { owner: "queue" });
      await say(talk, "customer", MSG_FIRST, recordedMsAgo, { stampedMsAgo });
      return talk.conversationId;
    };
    // The channel gave no time: the one the server recorded it at.
    const unstamped = await one(30 * MINUTE, null);
    // A stamp ahead of the server's clock: nobody waits since an instant that has not come.
    const ahead = await one(20 * MINUTE, -5 * MINUTE);
    // Delivered late: the customer waits since it wrote.
    const late = await one(10 * MINUTE, 3 * HOUR);
    // A person's answer the channel gave no time for.
    const answered = await seedTalk(org, { owner: "user", ownerId: writer });
    await say(answered, "customer", MSG_FIRST, 50 * MINUTE);
    await say(answered, { membershipId: writer }, PERSON_TEXT, 40 * MINUTE, { stampedMsAgo: null });

    const page = await pageOf(org);
    expect(page.data.map((line) => line.id)).toEqual([
      late,
      unstamped,
      ahead,
      answered.conversationId,
    ]);
    const [first, second, third, fourth] = page.data;
    near(first!.waiting_since, Date.now() - 3 * HOUR);
    near(second!.waiting_since, Date.now() - 30 * MINUTE);
    near(third!.waiting_since, Date.now() - 20 * MINUTE);
    near(fourth!.last_reply!.at, Date.now() - 40 * MINUTE);
    // The channel's limit is counted from the same instant.
    near(first!.reply_until, Date.now() - 3 * HOUR + 24 * HOUR);
    near(third!.reply_until, Date.now() - 20 * MINUTE + 24 * HOUR);
    // What a line says of a wait is what the conversation's own read says of that message.
    const detail = await detailOf(org, unstamped);
    expect(detail.messages[0]!.at).toBe(second!.waiting_since);
    expect(detail.reply_until).toBe(second!.reply_until);
  });

  it("says why each conversation waits in a fixed word, for the last time it left the AI", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization();
    await seedLogin(org, "operator");
    type Recorded = [action: string, msAgo: number, reason?: string];
    const cases: Array<[why: string, recorded: Recorded[]]> = [
      ["asked_person", [["conversation.handoff_request_human", 9 * MINUTE, HANDOFF_REASON]]],
      ["asked_person", [["conversation.handoff_request_human", 9 * MINUTE]]],
      ["sensitive_topic", [["conversation.handoff_request_human", 9 * MINUTE, "sensitive_topic"]]],
      [
        "ai_could_not_answer",
        [["conversation.handoff_execution_failed", 9 * MINUTE, "aborted_timeout"]],
      ],
      ["send_failed", [["conversation.handoff_execution_failed", 9 * MINUTE, "delivery_failed"]]],
      [
        "send_unconfirmed",
        [["conversation.handoff_execution_failed", 9 * MINUTE, "delivery_unconfirmed"]],
      ],
      [
        "ai_could_not_answer",
        [["conversation.handoff_dispatch_failed", 9 * MINUTE, "invalid_agent_profiles"]],
      ],
      ["ai_could_not_answer", [["conversation.handoff_timeout", 9 * MINUTE, "execution_timeout"]]],
      [
        "business_suspended",
        [["conversation.handoff_organization_suspended", 9 * MINUTE, "organization_suspended"]],
      ],
      // Nothing records the AI handing it over: somebody took it.
      ["team_took", []],
      // It went back to the AI after the AI handed it over, and the team has it again.
      [
        "team_took",
        [
          ["conversation.handoff_request_human", 9 * MINUTE, HANDOFF_REASON],
          ["conversation.returned_to_ai", 5 * MINUTE],
        ],
      ],
      // The last time it left the AI is the one that counts.
      [
        "asked_person",
        [
          ["conversation.handoff_execution_failed", 30 * MINUTE, "delivery_failed"],
          ["conversation.returned_to_ai", 20 * MINUTE],
          ["conversation.handoff_request_human", 9 * MINUTE, HANDOFF_REASON],
        ],
      ],
      // A person writing in it afterwards does not change why it left the AI.
      [
        "send_failed",
        [
          ["conversation.handoff_execution_failed", 9 * MINUTE, "delivery_failed"],
          ["conversation.taken_by_person", 5 * MINUTE],
        ],
      ],
      // A code of one action under another is not read.
      ["asked_person", [["conversation.handoff_request_human", 9 * MINUTE, "delivery_failed"]]],
    ];
    const expected = new Map<string, string>();
    for (const [why, recorded] of cases) {
      const talk = await seedTalk(org, { owner: "queue" });
      for (const [action, msAgo, reason] of recorded) {
        await recordChange(talk, action, msAgo, reason === undefined ? {} : { reason });
      }
      // The same conversation's id, recorded inside another organization, says nothing here.
      await recordChange(talk, "conversation.handoff_organization_suspended", MINUTE, {
        organizationId: elsewhere,
      });
      expected.set(talk.conversationId, why);
    }

    const res = await get(`${listUrl(org)}?per_page=100`, operatorOf(org));
    const page = bodyOf<Page>(res);
    expect(page.data).toHaveLength(cases.length);
    for (const line of page.data) expect(line.why, line.id).toBe(expected.get(line.id));
    expect(res.body).not.toContain("Rubi");
    expect(res.body).not.toContain("aborted_timeout");
    expect(res.body).not.toContain("invalid_agent_profiles");
  });

  it("says the business's clock: now, today, the time zone and each day and time", async () => {
    const org = await seedOrganization("Asia/Tokyo");
    await seedLogin(org, "operator");
    const helena = await seedLogin(org, "admin", "test_login_helena", MEMBER_NAME);
    await seedWaiting(org);
    const answered = await seedTalk(org, { owner: "user", ownerId: helena });
    await say(answered, "customer", MSG_FIRST, 2 * HOUR);
    await say(answered, { membershipId: helena }, PERSON_TEXT, 90 * MINUTE);

    const page = await pageOf(org);
    const tokyo = (iso: string) =>
      new Date(Date.parse(iso) + 9 * HOUR).toISOString().slice(0, 16).split("T");

    expect(page.timezone).toBe("Asia/Tokyo");
    near(page.now, Date.now());
    expect(page.today).toBe(tokyo(page.now)[0]);
    const [waiting, replied] = page.data;
    expect([waiting!.reply_until_day, waiting!.reply_until_time]).toEqual(
      tokyo(waiting!.reply_until!),
    );
    expect([replied!.last_reply!.day, replied!.last_reply!.time]).toEqual(
      tokyo(replied!.last_reply!.at),
    );
  });

  it("shows the end of the number a reply goes to: written from first, the card's last", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    let wroteMsAgo = 60 * MINUTE;
    const waiting = async (over: TalkSeed) =>
      seedWaiting(org, { ...over, wroteMsAgo: (wroteMsAgo -= MINUTE) });

    const wroteFrom = await waiting({});
    // No number on the conversation's own channel: the customer's primary channel of the
    // same provider has one, and one of another provider does not count.
    const primary = await waiting({ wroteFrom: null });
    await seedChannel(primary.talk, { provider: "ig", phone: "5511900009999" });
    await seedChannel(primary.talk, { provider: "wa", phone: "5511900007788" });
    await seedChannel(primary.talk, { provider: "wa", phone: "5511900006666", primary: false });
    // No number on any channel: the card's.
    const card = await waiting({ wroteFrom: " " });
    const short = await waiting({ cardPhone: "12", wroteFrom: null });
    const none = await waiting({ cardPhone: null, wroteFrom: null });

    const res = await get(listUrl(org), operatorOf(org));
    const page = bodyOf<Page>(res);
    const tails = page.data.map((line) => [line.id, line.customer.phone_tail]);
    expect(tails).toEqual([
      [wroteFrom.id, "1234"],
      [primary.id, "7788"],
      [card.id, "0042"],
      [short.id, null],
      [none.id, null],
    ]);
    // The whole of no number is in the list.
    for (const phone of [WROTE_FROM, CARD_PHONE_DIGITS, "5511900007788", "90000-0042"]) {
      expect(res.body).not.toContain(phone);
    }
    // One conversation says the same as its line.
    for (const [id, tail] of tails) {
      expect((await detailOf(org, id!)).customer.phone_tail, id!).toBe(tail);
    }
  });

  it("has no limit to reply on a channel without the rule, or without a channel", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedWaiting(org, { provider: "ig" });
    await seedWaiting(org, { provider: null });
    const page = await pageOf(org);
    expect(page.data).toHaveLength(2);
    for (const line of page.data) {
      expect(line.needs_reply).toBe(true);
      expect([line.reply_until, line.reply_until_day, line.reply_until_time]).toEqual([
        null,
        null,
        null,
      ]);
    }
  });

  it("is read a page at a time, and brings a page out of range into range", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      ids.push((await seedWaiting(org, { wroteMsAgo: (60 - i) * MINUTE })).id);
    }

    const second = await pageOf(org, "?per_page=3&page=2");
    expect(second.data.map((line) => line.id)).toEqual(ids.slice(3, 6));
    expect(second.pagination).toEqual({ page: 2, per_page: 3, total: 7, total_pages: 3 });
    expect((await pageOf(org, "?per_page=3&page=3")).data.map((line) => line.id)).toEqual(
      ids.slice(6),
    );
    const past = await pageOf(org, "?per_page=3&page=9");
    expect(past.data).toEqual([]);
    expect(past.pagination.total).toBe(7);
    expect((await pageOf(org, "?per_page=1000")).pagination.per_page).toBe(100);
    expect((await pageOf(org, "?per_page=0&page=-4")).pagination).toMatchObject({
      page: 1,
      per_page: 1,
    });
    expect((await pageOf(org, "?per_page=x&page=y")).pagination).toMatchObject({
      page: 1,
      per_page: 25,
    });
  });

  it("is empty, with its clock, when nothing waits", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedWaiting(org, { owner: "ai" });
    const page = await pageOf(org);
    expect(page.data).toEqual([]);
    expect(page.pagination).toEqual({ page: 1, per_page: 25, total: 0, total_pages: 1 });
    expect(page.timezone).toBe(SAO_PAULO);
  });

  it("holds every conversation that leaves the AI, however it leaves, until it goes back", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const listed = async () => (await pageOf(org, "?per_page=100")).data.map((line) => line.id);
    const leaves: Array<[why: string, leave: (talk: Talk) => Promise<unknown>]> = [
      [
        "asked_person",
        (talk) =>
          handoffs.handoffAiConversationToQueue({
            organizationId: org,
            conversationId: talk.conversationId,
            executionId: null,
            action: "conversation.handoff_request_human",
            reason: HANDOFF_REASON,
          }),
      ],
      [
        "send_failed",
        (talk) =>
          handoffs.handoffAiConversationToQueue({
            organizationId: org,
            conversationId: talk.conversationId,
            executionId: null,
            action: "conversation.handoff_execution_failed",
            reason: "delivery_failed",
          }),
      ],
      [
        "business_suspended",
        (talk) =>
          handoffs.handoffAiConversationToQueue({
            organizationId: org,
            conversationId: talk.conversationId,
            executionId: null,
            action: "conversation.handoff_organization_suspended",
            reason: "organization_suspended",
          }),
      ],
      [
        "ai_could_not_answer",
        async (talk) =>
          orchestration.handoffConversationOnTimeout({
            executionId: await seedExecution(talk, { status: "processing" }),
            organizationId: org,
            conversationId: talk.conversationId,
          }),
      ],
      // The Bevox staff puts it in a person's hands: nothing of the conversation records why.
      ["team_took", (talk) => staffActions.setConversationWaitingHuman(talk.conversationId)],
    ];

    for (const [why, leave] of leaves) {
      const talk = await seedTalk(org, { owner: "ai" });
      await say(talk, "customer", MSG_FIRST, 5 * MINUTE);
      expect(await listed(), why).not.toContain(talk.conversationId);
      const before = await countsOf(org);

      await leave(talk);
      expect((await lineOf(org, talk.conversationId)).why, why).toBe(why);
      expect(await countsOf(org), why).toMatchObject({
        waiting_person: before.waiting_person + 1,
        needs_reply: before.needs_reply + 1,
      });

      // Given back to the AI, it leaves the list and the count.
      expect(await staffActions.returnConversationToAi(talk.conversationId)).toBe(true);
      expect(await listed(), why).not.toContain(talk.conversationId);
      expect(await countsOf(org), why).toMatchObject({
        waiting_person: before.waiting_person,
        needs_reply: before.needs_reply,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// The count
// ---------------------------------------------------------------------------

describe("the count", () => {
  it("counts the conversations that wait, and those of them that need a reply", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    await seedWaiting(org, { owner: "queue" });
    await seedWaiting(org, { owner: "user" });
    const answered = await seedWaiting(org, { owner: "user" });
    await say(answered.talk, { membershipId: writer }, PERSON_TEXT, 5 * MINUTE);
    await seedTalk(org, { owner: "queue" });
    await seedWaiting(org, { owner: "ai" });
    await seedWaiting(org, { owner: "queue", status: "closed" });

    const res = await get(summaryUrl(org), operatorOf(org));
    const counts = bodyOf<Counts>(res);
    expect(sorted(counts)).toEqual(["needs_reply", "now", "timezone", "today", "waiting_person"]);
    expect(counts.waiting_person).toBe(4);
    expect(counts.needs_reply).toBe(2);
    near(counts.now, Date.now());
    expect(counts.timezone).toBe(SAO_PAULO);
    for (const word of [...NEVER_IN_A_LIST, CUSTOMER_NAME, "0042", "1234", "Helena"]) {
      expect(res.body, word).not.toContain(word);
    }

    // The list's total, and the number the approvals' count shows of the conversations.
    expect((await pageOf(org)).pagination.total).toBe(counts.waiting_person);
    const approvals = bodyOf<{
      conversations_waiting_person: number;
      conversations_needs_reply: number;
    }>(await get(`/api/v1/organizations/${org}/approvals/summary`, operatorOf(org)));
    expect(approvals.conversations_waiting_person).toBe(counts.waiting_person);
    expect(approvals.conversations_needs_reply).toBe(counts.needs_reply);
  });

  it("is zero when nothing waits", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    expect(await countsOf(org)).toMatchObject({ waiting_person: 0, needs_reply: 0 });
  });

  it("reads the conversations that wait and their messages, never the organization's", async () => {
    const org = await seedOrganization();
    // A business with many conversations the AI has, and three that wait.
    await seedMany(org, 400, { owner: "ai", messages: 6 });
    for (let i = 0; i < 3; i++) {
      const talk = await seedTalk(org, { owner: "queue" });
      for (let m = 0; m < 4; m++) await say(talk, "customer", MSG_FIRST, (10 - m) * MINUTE);
    }
    await pool.query(`ANALYZE`);

    interface PlanNode {
      "Relation Name"?: string;
      "Actual Rows": number;
      "Actual Loops": number;
      "Rows Removed by Filter"?: number;
      Plans?: PlanNode[];
    }
    /** How many rows of each table a statement read, as the database itself says. */
    const touchedBy = async (statement: Statement) => {
      const touched = new Map<string, number>();
      await database().transaction(async (tx) => {
        // Small tables are cheaper to read whole: the database is asked to use what an
        // index gives, so that what the statement needs is what is counted.
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const res = await tx.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`);
        const plan = (res.rows[0] as Record<string, Array<{ Plan: PlanNode }>>)["QUERY PLAN"]![0]!;
        const walk = (node: PlanNode): void => {
          const table = node["Relation Name"];
          if (table !== undefined) {
            const rows =
              (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
            touched.set(table, (touched.get(table) ?? 0) + rows);
          }
          for (const child of node.Plans ?? []) walk(child);
        };
        walk(plan.Plan);
      });
      return touched;
    };

    expect(await repository.countWaiting(database(), org)).toEqual({
      waitingPerson: 3,
      needsReply: 3,
    });
    const count = await touchedBy(repository.waitingCountStatement(org));
    // Three conversations of 403, and their twelve messages of 2,412.
    expect(count.get("conversations")).toBe(3);
    expect(count.get("message_records")).toBeLessThanOrEqual(12);

    // The list reads the same conversations, and no other.
    const list = await touchedBy(repository.waitingPageStatement(org, 1, 25));
    expect(list.get("conversations")).toBe(3);
    expect(list.get("message_records")).toBeLessThanOrEqual(3 * 12);
  });
});

// ---------------------------------------------------------------------------
// One conversation
// ---------------------------------------------------------------------------

describe("one conversation", () => {
  it("answers the customer, who has it, its messages and what may be done", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id, firstMessageId } = await seedWaiting(org);

    const detail = await detailOf(org, id);
    expect(sorted(detail)).toEqual(DETAIL_KEYS);
    expect(detail).toMatchObject({
      id,
      customer: { id: talk.customerId, name: CUSTOMER_NAME, phone_tail: "1234" },
      channel: "whatsapp",
      owner: "queue",
      with: null,
      has_more: false,
      events: [],
      pending_approval_id: null,
      can: {
        reply: { allowed: true, because: null },
        return_to_ai: { allowed: true, because: null },
      },
      timezone: SAO_PAULO,
    });
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({
      id: firstMessageId,
      from: "customer",
      person_name: null,
      text: MSG_FIRST,
      media: null,
    });
    near(detail.reply_until, Date.now() - 10 * MINUTE + 24 * HOUR);
    near(detail.now, Date.now());
    // The whole phone is in no answer, the one of a conversation included, and neither is
    // the name the channel sent.
    const body = JSON.stringify(detail);
    for (const word of [CARD_PHONE, CARD_PHONE_DIGITS, WROTE_FROM, "90000-0042", PROFILE_NAME]) {
      expect(body).not.toContain(word);
    }
  });

  it("says who spoke in each message, with a person's first name and no other", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const stranger = await seedLogin(elsewhere, "admin", "test_login_stranger", "Stranger Name");
    const { talk, id } = await seedWaiting(org);
    await say(talk, "ai", AI_TEXT, 8 * MINUTE);
    await say(talk, { membershipId: writer }, PERSON_TEXT, 7 * MINUTE);
    // A row that should not exist: a message that names a member of another organization.
    await say(talk, { membershipId: stranger }, "from elsewhere", 6 * MINUTE);
    await say(talk, "customer", null, 5 * MINUTE, {
      media: [{ media_key: "key", mime_type: "audio/ogg", filename: "voice.ogg", caption: null }],
    });
    await say(talk, "customer", null, 4 * MINUTE, {
      media: [{ media_key: "key", mime_type: "image/jpeg", filename: null, caption: CAPTION }],
    });

    const detail = await detailOf(org, id);
    expect(
      detail.messages.map((message) => [
        message.from,
        message.person_name,
        message.text,
        message.media,
      ]),
    ).toEqual([
      ["customer", null, MSG_FIRST, null],
      ["ai", null, AI_TEXT, null],
      ["person", "Helena", PERSON_TEXT, null],
      ["person", null, "from elsewhere", null],
      ["customer", null, null, "audio"],
      ["customer", null, CAPTION, "image"],
    ]);
    const body = JSON.stringify(detail);
    for (const word of ["Prado", "Stranger", "media_key", "voice.ogg", PROFILE_NAME]) {
      expect(body, word).not.toContain(word);
    }
  });

  it("says that a person wrote an answer the trail records as edited, though it is stored as the AI's", async () => {
    const org = await seedOrganization();
    const elsewhere = await seedOrganization();
    const reader = await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const { talk, id } = await seedWaiting(org, { owner: "user", ownerId: writer });
    let minute = 9;
    /** An answer sent before a sender said who wrote it, and what the trail records of its decision. */
    const sentAs = async (
      text: string,
      action: string | null,
      actorId: string | null,
      by = org,
    ): Promise<void> => {
      const message = await say(talk, "ai", text, minute-- * MINUTE);
      if (action === null) return;
      await pool.query(
        `INSERT INTO audit_events
           (organization_id, entity_type, entity_id, action, actor_type, actor_id, after_json)
         SELECT $1, 'execution', (sender_snapshot_json->>'execution_id')::uuid, $2, 'user', $3,
                '{}'::jsonb
           FROM message_records WHERE id = $4`,
        [by, action, actorId, message],
      );
    };
    await sentAs("by itself", null, null);
    await sentAs("approved", "execution.approved", writer);
    await sentAs("edited by her", "execution.edited", writer);
    // Recorded before the trail named who: a person, with no name to show.
    await sentAs("edited by somebody", "execution.edited", null);
    // Another organization's trail says nothing here.
    await sentAs("not edited here", "execution.edited", writer, elsewhere);
    await sentAs("edited by me", "execution.edited", reader);

    const shown = (messages: Detail["messages"]) =>
      messages.map((m) => [m.from, m.person_name, m.by_me, m.text]);
    const last = (await detailOf(org, id)).messages;
    expect(shown(last).slice(1)).toEqual([
      ["ai", null, false, "by itself"],
      ["ai", null, false, "approved"],
      ["person", "Helena", false, "edited by her"],
      ["person", null, false, "edited by somebody"],
      ["ai", null, false, "not edited here"],
      ["person", "Test", true, "edited by me"],
    ]);
    // The older messages, the line of the list and the AI's own history say the same.
    expect(shown((await olderOf(org, id)).messages)).toEqual(shown(last));
    expect((await lineOf(org, id)).last_reply).toMatchObject({ person_name: "Test" });
    const history = await orchestration.buildDispatchMessages(talk.key, id);
    const announced = history.flatMap((m, i) =>
      m.role === "system" && m.content.includes("written by a person")
        ? [history[i + 1]!.content]
        : [],
    );
    expect(announced).toEqual(["edited by her", "edited by somebody", "edited by me"]);
  });

  it("shows the last fifty messages, the oldest first, and says that there are more", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const talk = await seedTalk(org, { owner: "queue" });
    const ids: string[] = [];
    for (let i = 0; i < 53; i++) {
      ids.push(await say(talk, "customer", `message ${i}`, (60 - i) * MINUTE));
    }
    const detail = await detailOf(org, talk.conversationId);
    expect(detail.messages.map((message) => message.id)).toEqual(ids.slice(3));
    expect(detail.has_more).toBe(true);
  });

  it("says in whose name it is: a first name, or none to show", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const helena = await seedLogin(org, "admin", "test_login_helena", MEMBER_NAME);
    const gone = await seedLogin(org, "admin", "test_login_gone", "Gone Synthetic Person");
    await pool.query(
      `UPDATE people SET deleted_at = now()
        WHERE id = (SELECT person_id FROM memberships WHERE id = $1)`,
      [gone],
    );
    const withOf = async (over: TalkSeed) =>
      (await detailOf(org, (await seedWaiting(org, over)).id)).with;

    expect(await withOf({ owner: "user", ownerId: helena })).toEqual({ person_name: "Helena" });
    // A person whose account was deleted, and a person nobody named.
    expect(await withOf({ owner: "user", ownerId: gone })).toEqual({ person_name: null });
    expect(await withOf({ owner: "user" })).toEqual({ person_name: null });
    // An id that is no member of this organization names nobody.
    expect(await withOf({ owner: "user", ownerId: newId() })).toEqual({ person_name: null });
    expect(await withOf({ owner: "queue" })).toBeNull();
    expect(await withOf({ owner: "ai" })).toBeNull();
  });

  it("says what happened to it, in fixed words and with no name", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const talk = await seedTalk(org, { owner: "queue" });
    await say(talk, "customer", MSG_FIRST, 60 * MINUTE);
    await recordChange(talk, "conversation.handoff_request_human", 59 * MINUTE, {
      reason: HANDOFF_REASON,
    });
    await say(talk, { membershipId: writer }, PERSON_TEXT, 50 * MINUTE);
    await recordChange(talk, "conversation.taken_by_person", 50 * MINUTE - 1_000);
    await recordChange(talk, "conversation.person_replied", 50 * MINUTE - 1_000);
    await recordChange(talk, "conversation.returned_to_ai", 40 * MINUTE, { typed: TYPED_REASON });
    await say(talk, "customer", MSG_AFTER, 30 * MINUTE);
    await recordChange(talk, "conversation.handoff_execution_failed", 29 * MINUTE, {
      reason: "delivery_failed",
    });

    const res = await get(oneUrl(org, talk.conversationId), operatorOf(org));
    const detail = bodyOf<Detail>(res);
    expect(detail.events.map((event) => [event.kind, event.why])).toEqual([
      ["handed_to_team", "asked_person"],
      ["taken_by_person", null],
      ["returned_to_ai", null],
      ["handed_to_team", "send_failed"],
    ]);
    for (const event of detail.events) {
      expect(sorted(event)).toEqual(["at", "day", "kind", "time", "why"]);
    }
    near(detail.events[0]!.at, Date.now() - 59 * MINUTE);
    near(detail.events[3]!.at, Date.now() - 29 * MINUTE);
    const saoPaulo = (iso: string) =>
      new Date(Date.parse(iso) - 3 * HOUR).toISOString().slice(0, 16).split("T");
    expect([detail.events[0]!.day, detail.events[0]!.time]).toEqual(saoPaulo(detail.events[0]!.at));
    // Neither the AI's own words nor what somebody typed.
    for (const word of [HANDOFF_REASON, TYPED_REASON, "Rubi", "Jade", "delivery_failed"]) {
      expect(res.body, word).not.toContain(word);
    }
  });

  it("says the answer of the AI that waits for approval in it, and no other", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const pendingOf = async (id: string) => (await detailOf(org, id)).pending_approval_id;

    const waiting = await seedWaiting(org);
    await seedExecution(waiting.talk, { status: "done", waitingMsAgo: 30 * MINUTE });
    const answer = await seedExecution(waiting.talk, { waitingMsAgo: 5 * MINUTE, text: AI_TEXT });
    expect(await pendingOf(waiting.id)).toBe(answer);

    // Past its limit it no longer waits, whatever its stored status.
    const expired = await seedWaiting(org);
    await seedExecution(expired.talk, { waitingMsAgo: 24 * HOUR + MINUTE });
    expect(await pendingOf(expired.id)).toBeNull();

    // Rejected, sent, and none at all.
    const decided = await seedWaiting(org);
    for (const status of ["rejected", "done", "error", "cancelled"]) {
      await seedExecution(decided.talk, { status });
    }
    expect(await pendingOf(decided.id)).toBeNull();
    expect(await pendingOf((await seedWaiting(org)).id)).toBeNull();
    // And never the AI's text of it.
    expect(JSON.stringify(await detailOf(org, waiting.id))).not.toContain("Topazio");
  });

  it("says what may be done now, and why not", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const allowed = { allowed: true, because: null };
    const no = (because: string) => ({ allowed: false, because });
    const canOf = async (over: Parameters<typeof seedWaiting>[1]) =>
      (await detailOf(org, (await seedWaiting(org, over)).id)).can;

    expect(await canOf({ owner: "queue" })).toEqual({ reply: allowed, return_to_ai: allowed });
    expect(await canOf({ owner: "user" })).toEqual({ reply: allowed, return_to_ai: allowed });
    // The AI has it: read only.
    expect(await canOf({ owner: "ai" })).toEqual({
      reply: no("with_ai"),
      return_to_ai: no("with_ai"),
    });

    // The customer's last message is 24 hours old, less the minute the server keeps.
    expect(await canOf({ wroteMsAgo: 24 * HOUR - 30_000 })).toEqual({
      reply: no("window_closed"),
      return_to_ai: allowed,
    });
    expect((await canOf({ wroteMsAgo: 24 * HOUR - 5 * MINUTE })).reply).toEqual(allowed);
    // A channel without the rule.
    expect((await canOf({ provider: "ig", wroteMsAgo: 3 * 24 * HOUR })).reply).toEqual(allowed);

    expect((await canOf({ cardPhone: null, wroteFrom: null })).reply).toEqual(no("no_recipient"));
    expect((await canOf({ cardPhone: " ", wroteFrom: "" })).reply).toEqual(no("no_recipient"));
    // The card's number alone is one to send to.
    expect((await canOf({ wroteFrom: null })).reply).toEqual(allowed);
    expect((await canOf({ connection: "revoked" })).reply).toEqual(no("channel_not_connected"));
    // Nowhere to send comes before a closed window.
    expect(
      (await canOf({ cardPhone: null, wroteFrom: null, wroteMsAgo: 25 * HOUR })).reply,
    ).toEqual(no("no_recipient"));

    // With no message of the customer there is nothing to count the window from.
    const silent = await seedTalk(org, { owner: "queue" });
    expect((await detailOf(org, silent.conversationId)).can.reply).toEqual(no("window_closed"));
  });

  it("says that the business cannot send when it has no channel account", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org, { tenant: false });
    expect((await detailOf(org, id)).can.reply).toEqual({
      allowed: false,
      because: "channel_not_connected",
    });
  });

  it("gives nothing back to the AI of a suspended business, where a person still replies", async () => {
    const org = await seedOrganization(SAO_PAULO, "suspended");
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org);
    expect((await detailOf(org, id)).can).toEqual({
      reply: { allowed: true, because: null },
      return_to_ai: { allowed: false, because: "organization_not_active" },
    });
  });

  it("reads a conversation the AI has, with nothing allowed", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org, { owner: "ai" });
    const detail = await detailOf(org, id);
    expect(detail.owner).toBe("ai");
    expect(detail.messages.map((message) => message.text)).toEqual([MSG_FIRST]);
    expect(detail.can.reply.allowed).toBe(false);
  });

  it("reads a conversation with no message at all", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const talk = await seedTalk(org, { owner: "queue" });
    await recordChange(talk, "conversation.handoff_timeout", 5 * MINUTE);
    const detail = await detailOf(org, talk.conversationId);
    expect([detail.messages, detail.has_more, detail.reply_until]).toEqual([[], false, null]);
    expect(detail.events.map((event) => event.why)).toEqual(["ai_could_not_answer"]);
  });

  it("refuses an id that is no id, before anything is read", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await withoutTables(CONVERSATION_TABLES, async () => {
      for (const url of [oneUrl(org, "not-an-id"), messagesUrl(org, "not-an-id")]) {
        const res = await get(url, operatorOf(org));
        expect(res.statusCode, url).toBe(400);
        expect(errorOf(res).code, url).toBe("INVALID_INPUT");
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Its older messages
// ---------------------------------------------------------------------------

describe("the older messages of a conversation", () => {
  it("answers the messages before one, the oldest first, and says when there are older ones", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const talk = await seedTalk(org, { owner: "queue" });
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      ids.push(await say(talk, "customer", `message ${i}`, (60 - i) * MINUTE));
    }
    const read = async (query: string) => {
      const older = await olderOf(org, talk.conversationId, query);
      return [older.messages.map((message) => message.id), older.has_more];
    };

    const res = await get(
      `${messagesUrl(org, talk.conversationId)}?before=${ids[6]}&limit=4`,
      operatorOf(org),
    );
    const older = bodyOf<Older>(res);
    expect(sorted(older)).toEqual(["events", "has_more", "messages", "now", "timezone", "today"]);
    expect(older.messages.map((message) => message.id)).toEqual(ids.slice(2, 6));
    expect(older.has_more).toBe(true);
    expect(older.messages[0]).toMatchObject({ from: "customer", text: "message 2", media: null });
    expect(older.timezone).toBe(SAO_PAULO);

    expect(await read(`?before=${ids[2]}&limit=4`)).toEqual([ids.slice(0, 2), false]);
    expect(await read(`?before=${ids[0]}`)).toEqual([[], false]);
    // Without a message to come before, the newest ones: what the conversation itself answers.
    expect(await read("?limit=3")).toEqual([ids.slice(6), true]);
    expect(await read("")).toEqual([ids, false]);
    // A limit out of range is brought into range.
    expect(await read("?limit=0")).toEqual([ids.slice(8), true]);
    expect(await read("?limit=5000")).toEqual([ids, false]);
    expect(await read("?limit=x")).toEqual([ids, false]);
  });

  it("answers at most a hundred, fifty unless asked", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const talk = await seedTalk(org, { owner: "queue" });
    await pool.query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text,
          message_created_at, sender_snapshot_json)
       SELECT gen_uuid_v7(), $1, 'bulk_' || n, 'incoming', 'synthetic message ' || n,
              now() - interval '3 hours', '{}'::jsonb
         FROM generate_series(1, 130) n`,
      [talk.key],
    );
    expect((await olderOf(org, talk.conversationId)).messages).toHaveLength(50);
    const most = await olderOf(org, talk.conversationId, "?limit=1000");
    expect(most.messages).toHaveLength(100);
    expect(most.has_more).toBe(true);
  });

  it("puts beside each page what happened among its messages, once", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const talk = await seedTalk(org, { owner: "queue" });
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) {
      ids.push(await say(talk, "customer", `message ${i}`, (60 - i) * MINUTE));
    }
    // Between the third and the fourth message, and between the thirty-first and the next.
    await recordChange(talk, "conversation.handoff_timeout", (60 - 2.5) * MINUTE);
    await recordChange(talk, "conversation.returned_to_ai", (60 - 30.5) * MINUTE);
    const kinds = (events: Happened[]) => events.map((event) => event.kind);

    // The conversation shows its newest fifty: only what happened from the oldest of them on.
    const detail = await detailOf(org, talk.conversationId);
    expect(detail.messages[0]!.id).toBe(ids[5]);
    expect(kinds(detail.events)).toEqual(["returned_to_ai"]);

    // The page before them has the rest: nothing is left out, and nothing comes twice.
    const rest = await olderOf(org, talk.conversationId, `?before=${ids[5]}`);
    expect(rest.messages.map((message) => message.id)).toEqual(ids.slice(0, 5));
    expect(kinds(rest.events)).toEqual(["handed_to_team"]);
    expect(rest.events[0]!.why).toBe("ai_could_not_answer");

    // A page that starts after what happened does not have it; the one before it does.
    const later = await olderOf(org, talk.conversationId, `?before=${ids[5]}&limit=2`);
    expect(later.messages.map((message) => message.id)).toEqual(ids.slice(3, 5));
    expect(later.events).toEqual([]);
    const first = await olderOf(org, talk.conversationId, `?before=${ids[3]}`);
    expect(kinds(first.events)).toEqual(["handed_to_team"]);
  });

  it("refuses a message to come before that is no id", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { id } = await seedWaiting(org);
    const res = await get(`${messagesUrl(org, id)}?before=not-an-id`, operatorOf(org));
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe("INVALID_INPUT");
  });
});

// ---------------------------------------------------------------------------
// What a read leaves behind
// ---------------------------------------------------------------------------

describe("what a read leaves behind", () => {
  it("nothing a customer wrote, no name and no phone reaches a log line", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    await seedLogin(org, "professional_viewer");
    const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
    const partner = await partnerOwning(org);
    const { talk, id, firstMessageId } = await seedWaiting(org, { owner: "user", ownerId: writer });
    await recordChange(talk, "conversation.handoff_request_human", 9 * MINUTE, {
      reason: HANDOFF_REASON,
    });
    await say(talk, "ai", AI_TEXT, 8 * MINUTE);
    await say(talk, { membershipId: writer }, PERSON_TEXT, 5 * MINUTE);
    await recordChange(talk, "conversation.returned_to_ai", 4 * MINUTE, { typed: TYPED_REASON });
    const last = await say(talk, "customer", MSG_AFTER, 3 * MINUTE, {
      media: [{ media_key: "key", mime_type: "image/png", filename: null, caption: CAPTION }],
    });
    await seedExecution(talk, { text: AI_TEXT });
    logLines.length = 0;

    const operator = operatorOf(org);
    // Every read, answered and refused, and what a caller should never put in an address.
    const said = encodeURIComponent(MSG_FIRST);
    expect((await get(listUrl(org), operator)).statusCode).toBe(200);
    expect((await get(`${listUrl(org)}?q=${said}&name=Marina`, operator)).statusCode).toBe(200);
    expect((await get(summaryUrl(org), operator)).statusCode).toBe(200);
    expect((await get(`${oneUrl(org, id)}?note=${said}`, operator)).statusCode).toBe(200);
    expect((await get(`${messagesUrl(org, id)}?before=${last}`, operator)).statusCode).toBe(200);
    expect(
      (await get(`${messagesUrl(org, id)}?before=${last}&q=${said}`, operator)).statusCode,
    ).toBe(200);
    expect((await get(`${messagesUrl(org, id)}?before=${said}`, operator)).statusCode).toBe(400);
    expect((await get(`${messagesUrl(org, id)}?before=${newId()}`, operator)).statusCode).toBe(400);
    expect((await get(oneUrl(org, newId()), operator)).statusCode).toBe(404);
    expect((await get(oneUrl(org, "not-an-id"), operator)).statusCode).toBe(400);
    expect((await get(oneUrl(org, id), asRole(org, "professional_viewer"))).statusCode).toBe(403);
    expect((await get(oneUrl(org, id), bearer(partner.key))).statusCode).toBe(403);
    // A read that fails in the database, with every table of a conversation in turn.
    for (const table of ["message_records", "customers", "audit_events", "customer_channels"]) {
      await withoutTables([table], async () => {
        expect((await get(oneUrl(org, id), operator)).statusCode, table).toBe(500);
        expect((await get(listUrl(org), operator)).statusCode, table).toBe(500);
        if (table === "message_records") {
          expect((await get(summaryUrl(org), operator)).statusCode, table).toBe(500);
          expect(
            (await get(`${messagesUrl(org, id)}?before=${firstMessageId}`, operator)).statusCode,
            table,
          ).toBe(500);
        }
      });
    }

    expect(logLines.length).toBeGreaterThan(20);
    const log = logLines.join("\n");
    for (const word of NEVER_LOGGED) expect(log, word).not.toContain(word);
    expect(log).not.toContain(said);
    // The lines are there, with the ids a line may carry.
    expect(log).toContain(`/conversations/${id}`);
  });

  it("writes nothing", async () => {
    const org = await seedOrganization();
    await seedLogin(org, "operator");
    const { talk, id, firstMessageId } = await seedWaiting(org);
    await recordChange(talk, "conversation.handoff_timeout", 9 * MINUTE);
    const snapshot = async () =>
      JSON.stringify(
        (
          await pool.query(
            `SELECT (SELECT count(*) FROM audit_events) AS audits,
                    (SELECT count(*) FROM message_records) AS messages,
                    (SELECT count(*) FROM calendars) AS calendars,
                    (SELECT count(*) FROM executions) AS executions,
                    (SELECT json_agg(c ORDER BY c.id) FROM conversations c
                      WHERE c.organization_id = $1) AS conversations,
                    (SELECT json_agg(s ORDER BY s.id) FROM conversation_pipeline_state s
                      WHERE s.organization_id = $1) AS pipeline`,
            [org],
          )
        ).rows,
      );
    const before = await snapshot();
    for (const [name, url] of readsOf(org, id)) {
      expect((await get(url!, operatorOf(org))).statusCode, name).toBe(200);
    }
    expect(
      (await get(`${messagesUrl(org, id)}?before=${firstMessageId}`, operatorOf(org))).statusCode,
    ).toBe(200);
    expect(await snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Measured, on request
// ---------------------------------------------------------------------------

describe("measured", () => {
  it.skipIf(!process.env.CONVERSATIONS_MEASURE)(
    "the list and the count in a business of 5,000 conversations of which 40 wait",
    async () => {
      const org = await seedOrganization();
      await seedLogin(org, "operator");
      const writer = await seedLogin(org, "admin", "test_login_writer", MEMBER_NAME);
      const operator = operatorOf(org);

      // 4,960 conversations the AI has, of 12 messages each.
      await seedMany(org, 4_960, { owner: "ai", messages: 12 });
      // 40 that wait, of 12 messages each: 25 need a reply and 15 were answered by a person.
      let longest = "";
      for (let i = 0; i < 40; i++) {
        const talk = await seedTalk(org, {
          name: `Synthetic Customer ${i}`,
          owner: i % 8 < 5 ? "queue" : "user",
          ownerId: i % 8 < 5 ? null : writer,
        });
        if (i === 0) longest = talk.conversationId;
        for (let m = 0; m < 11; m++) {
          await say(
            talk,
            m % 2 === 0 ? "customer" : "ai",
            "synthetic message",
            (300 - i) * MINUTE - m * 1_000,
          );
        }
        if (i % 8 < 5) await say(talk, "customer", "synthetic message", (200 - i) * MINUTE);
        else await say(talk, { membershipId: writer }, "synthetic message", (200 - i) * MINUTE);
        await recordChange(talk, "conversation.handoff_request_human", (250 - i) * MINUTE, {
          reason: HANDOFF_REASON,
        });
      }
      // One of them with 5,000 messages behind it.
      await pool.query(
        `INSERT INTO message_records
           (id, conversation_key, external_message_id, direction, content_text,
            message_created_at, sender_snapshot_json)
         SELECT gen_uuid_v7(), cps.conversation_key, 'bulk_' || n,
                CASE WHEN n % 2 = 0 THEN 'incoming' ELSE 'outgoing' END,
                'synthetic message ' || n, now() - interval '30 hours', '{}'::jsonb
           FROM conversation_pipeline_state cps, generate_series(1, 5000) n
          WHERE cps.conversation_id = $1`,
        [longest],
      );
      // A busy day: 2,000 answers of the AI sent today all over the business, and one in
      // each conversation that waits whose sending nobody confirmed.
      await pool.query(
        `WITH made AS (
           INSERT INTO executions
             (id, organization_id, conversation_id, execution_mode, status, execution_token_hash,
              processing_endpoint_url, processing_timeout_ms, result_payload, completed_at)
           SELECT gen_uuid_v7(), $1, c.id, 'manual_assisted', 'done', 'measure_' || c.id,
                  'http://localhost', 30000, '{"response_text":"synthetic answer"}', now()
             FROM (SELECT id FROM conversations WHERE organization_id = $1
                    ORDER BY (current_owner_type <> 'ai') DESC, id LIMIT 2000) c
           RETURNING id, conversation_id
         )
         INSERT INTO audit_events
           (id, organization_id, entity_type, entity_id, action, actor_type, after_json, created_at)
         SELECT gen_uuid_v7(), $1, step.entity, made.id, step.action, 'system',
                CASE WHEN co.current_owner_type = 'ai' THEN '{}'::jsonb
                     ELSE '{"send_unconfirmed":true,"error_code":"META_UNAVAILABLE"}'::jsonb END,
                now() - interval '3 hours' + step.n * interval '1 second'
           FROM made
           JOIN conversations co ON co.id = made.conversation_id
           CROSS JOIN (VALUES (1, 'execution', 'execution.dispatched'),
                              (2, 'execution', 'execution.complete.waiting_approval'),
                              (3, 'execution', 'execution.send_attempted'),
                              (4, 'metaapi_send', 'metaapi.send.error'),
                              (5, 'execution', 'execution.approved')) AS step(n, entity, action)`,
        [org],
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
      const explain = async (statement: Statement) => {
        const res = await database().execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${statement}`,
        );
        return res.rows.map((row) => Object.values(row as object)[0]).join("\n");
      };
      const measure = async (label: string) => [
        `${label}`,
        `list, first page of 25 of 40: ${await time(listUrl(org))}`,
        `list, a page of 100: ${await time(`${listUrl(org)}?per_page=100`)}`,
        `count: ${await time(summaryUrl(org))}`,
        `one conversation, 12 messages: ${await time(oneUrl(org, (await pageOf(org)).data[1]!.id))}`,
        `one conversation, 5,012 messages: ${await time(oneUrl(org, longest))}`,
      ];

      const lines = await measure("with the indexes the tables have");
      const plan = await explain(repository.waitingCountStatement(org));
      const listPlan = await explain(repository.waitingPageStatement(org, 1, 25));

      // The two indexes these reads would use if they existed, in this throw-away database only.
      await pool.query(
        `CREATE INDEX measure_messages_key_id ON message_records (conversation_key, id)`,
      );
      await pool.query(
        `CREATE INDEX measure_channels_customer ON customer_channels (organization_id, customer_id)`,
      );
      await pool.query(`ANALYZE`);
      const sizes = await pool.query(
        `SELECT pg_size_pretty(pg_relation_size('measure_messages_key_id')) AS messages_index,
                pg_size_pretty(pg_relation_size('message_records')) AS messages_table,
                (SELECT count(*) FROM message_records) AS messages,
                pg_size_pretty(pg_relation_size('measure_channels_customer')) AS channels_index,
                (SELECT count(*) FROM customer_channels) AS channels`,
      );
      const withIndexes = await measure("with the two candidate indexes");
      const planWithIndexes = await explain(repository.waitingCountStatement(org));
      await pool.query(`DROP INDEX measure_messages_key_id`);
      await pool.query(`DROP INDEX measure_channels_customer`);

      process.stdout.write(
        `\nCONVERSATIONS MEASURED\n${lines.join("\n")}\n\n${withIndexes.join("\n")}\n` +
          `${JSON.stringify(sizes.rows[0])}\n\nCOUNT PLAN\n${plan}\n\nLIST PLAN\n${listPlan}\n\n` +
          `COUNT PLAN WITH THE INDEXES\n${planWithIndexes}\nEND MEASURED\n`,
      );
      const counts = await countsOf(org);
      expect([counts.waiting_person, counts.needs_reply]).toEqual([40, 25]);
    },
    900_000,
  );
});
