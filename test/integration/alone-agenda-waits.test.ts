/**
 * Integration test — the AI working alone (`autonomous_supervised`), from the
 * customer's message to what the customer receives, against Postgres and
 * Redis: the real cutoff, the job it leaves on the harness's queue, and the
 * harness's /complete over HTTP.
 *
 * What must hold:
 *
 *  - a request to book, move or cancel waits for a person, as in the two
 *    modes with approval, and nothing reaches the customer;
 *  - an ordinary answer goes by itself, in every form the harness gives one,
 *    and never waits; one with nothing in it goes to the team, it is neither
 *    left waiting nor called sent;
 *  - the execution, the audit trail and the staff's reads say the mode of the
 *    business (or of the channel, which wins), whatever the harness was told.
 *
 * The harness is replaced by `harnessWould`, which reads the mode from the
 * job, as the harness does, and answers as its code was read to (commit
 * 6c48dd1: `src/tools/_shared/mutation-tool.ts`, `src/reasoning/final-answer.ts`):
 * in `autonomous_supervised` a tool that writes runs there and nothing of it
 * comes back; in the other two its call comes back as a proposal, and so does
 * the sending of a message.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/alone-agenda-waits.test.ts
 */
import { vi } from "vitest";

/** What the customers received. */
const gateway = vi.hoisted(() => ({ delivered: [] as string[] }));
vi.mock("@/modules/channels/metaapi/client.js", () => ({
  sendMessage: async (input: { body: { content: { body: string } } }) => {
    gateway.delivered.push(input.body.content.body);
    return {
      status: "sent",
      channel: "whatsapp",
      message_id: `msg_test_${gateway.delivered.length}`,
      provider_message_id: `wamid.test.${gateway.delivered.length}`,
    };
  },
}));

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { DispatchPayload } from "@/integration/harness-dispatch.schema.js";
import type * as Cutoff from "@/modules/orchestration/cutoff.js";
import type * as Queues from "@/lib/queues.js";

import { harnessKey } from "../fixtures/harness-agenda-proposals.js";
import { talkSeeds, type Talk } from "./helpers/talks.js";
import { seedMember } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const ALONE = "autonomous_supervised";
const MODES = ["manual_assisted", "copilot", ALONE] as const;
type Mode = (typeof MODES)[number];

const TEXT = "Synthetic answer: open from nine to one.";
const EARLIER_TEXT = "Synthetic answer, the first of two.";

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let cutoff: typeof Cutoff;
let queues: typeof Queues;
let staffHeaders: Record<string, string>;
let newId: () => string;

const { seedOrganization, seedTalk, say } = talkSeeds(
  { pool: () => pool, newId: () => newId() },
  {
    customerName: "Synthetic Customer",
    cardPhone: "+5511900000042",
    wroteFrom: "+5511900001234",
    profileName: "Synthetic Profile",
  },
);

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
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  // What the outbound seam reads before it calls the gateway. Obviously fake.
  process.env.META_API_BASE_URL = "http://test-meta-api.invalid";
  process.env.META_API_APP_ID = "test-app";
  process.env.META_API_KEY_ID = "test-key-id";
  process.env.META_API_PRIVATE_KEY_PEM = "dummy-pem-not-used-in-test";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();
  cutoff = await import("@/modules/orchestration/cutoff.js");
  queues = await import("@/lib/queues.js");
  const { signStaffAccessToken } = await import("@/plugins/staff-auth.js");
  staffHeaders = {
    authorization: `Bearer ${await signStaffAccessToken({ staff_id: "staff-test-1", role: "bevox_support" })}`,
  };
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
}, 180_000);

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await queues?.closeQueues();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

beforeEach(() => {
  gateway.delivered.length = 0;
});

// ----- What the harness does with a dispatch -----

interface ToolCall {
  tool: string;
  params: Record<string, unknown>;
}

/** What the model decided in a run: the tools it called and the text it ended with, if any. */
interface Run {
  calls?: ToolCall[];
  text?: string;
  strategy?: string;
}

const message = (text: string): ToolCall => ({ tool: "send-message", params: { message: text } });

/** The /complete of a run, by the mode the job carries. */
function harnessWould(job: DispatchPayload, run: Run): Record<string, unknown> {
  const calls = run.calls ?? [];
  const lastMessage = calls.filter((call) => call.tool === "send-message").at(-1);
  const proposals =
    job.execution_mode === ALONE
      ? []
      : calls.map(({ tool, params }) => ({
          action: tool,
          params,
          idempotency_key: harnessKey(tool, params, job.execution_id),
        }));
  return {
    response_text: lastMessage ? lastMessage.params["message"] : (run.text ?? ""),
    sentiment: "neutral",
    strategy: run.strategy ?? "react",
    usage: { prompt_tokens: 1, completion_tokens: 1 },
    ...(proposals.length > 0 ? { proposals } : {}),
  };
}

// ----- A customer who wrote, and what became of it -----

/** A business in a mode of its own; null is one that never chose. */
async function businessIn(mode: Mode | null): Promise<string> {
  const org = await seedOrganization();
  if (mode !== null) {
    await pool.query(
      `INSERT INTO autonomy_profiles (id, organization_id, current_mode) VALUES ($1,$2,$3)`,
      [newId(), org, mode],
    );
  }
  return org;
}

/** A customer who wrote on a channel; the channel may have a mode of its own. */
async function customerWrote(org: string, channelMode: Mode | null = null): Promise<Talk> {
  const talk = await seedTalk(org);
  if (channelMode !== null) {
    await pool.query(
      `UPDATE channel_connections SET routing_config_json = $1::jsonb
        WHERE id = (SELECT channel_connection_id FROM conversations WHERE id = $2)`,
      [JSON.stringify({ ai_mode_override: channelMode }), talk.conversationId],
    );
  }
  await say(talk, "customer", "Synthetic question", 1_000);
  return talk;
}

/** The job the harness finds on its queue. */
async function jobOf(executionId: string): Promise<DispatchPayload> {
  const job = await queues.getExecutionDispatchQueue().getJob(executionId);
  return job!.data as DispatchPayload;
}

/** The cutoff of the customer's window: the job it left. */
async function dispatched(talk: Talk): Promise<DispatchPayload> {
  const window = newId();
  await pool.query(
    `INSERT INTO buffer_windows
       (id, organization_id, conversation_id, conversation_key, window_sequence,
        state, cutoff_at, message_count)
     VALUES ($1,$2,$3,$4,1,'open', now(), 1)`,
    [window, talk.organizationId, talk.conversationId, talk.key],
  );
  await cutoff.handleCutoff({
    data: { buffer_window_id: window, conversation_id: talk.conversationId },
  } as never);
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM executions WHERE buffer_window_id = $1`,
    [window],
  );
  expect(rows).toHaveLength(1);
  return jobOf(rows[0]!.id);
}

async function completed(job: DispatchPayload, run: Run): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/v1/executions/${job.execution_id}/complete`,
    headers: { "x-execution-token": job.execution_token },
    payload: harnessWould(job, run),
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { status: string }).status;
}

/** Everything that says how an execution went and in which mode. */
async function recordOf(executionId: string) {
  const execution = await pool.query<Record<string, unknown>>(
    `SELECT e.execution_mode, e.status, c.current_owner_type AS owner,
            p.active_execution_id IS NOT NULL AS held
       FROM executions e
       JOIN conversations c ON c.id = e.conversation_id
       JOIN conversation_pipeline_state p ON p.conversation_id = c.id
      WHERE e.id = $1`,
    [executionId],
  );
  const trail = await pool.query<{ mode: string }>(
    `SELECT after_json->>'execution_mode' AS mode FROM audit_events
      WHERE execution_id = $1 AND after_json ? 'execution_mode'`,
    [executionId],
  );
  const staff = await app.inject({
    method: "GET",
    url: `/api/v1/staff/executions/${executionId}`,
    headers: staffHeaders,
  });
  expect(staff.statusCode, staff.body).toBe(200);
  return {
    ...execution.rows[0]!,
    // Every mode the trail and the staff's screens tell, once each.
    told: [
      ...new Set([
        ...trail.rows.map((row) => row.mode),
        ...[...staff.body.matchAll(/"execution_mode":"([a-z_]+)"/g)].map((found) => found[1]!),
      ]),
    ],
    inTheTrail: trail.rows.length,
  };
}

const sentAlone = {
  execution_mode: ALONE,
  status: "done",
  owner: "ai",
  held: false,
  told: [ALONE],
  // The try, recorded before the message leaves, and how the run ended.
  inTheTrail: 2,
};
const waits = (mode: Mode) => ({
  execution_mode: mode,
  status: "waiting_approval",
  owner: "ai",
  held: true,
  told: [mode],
  inTheTrail: 1,
});

/** What the approvals queue of the business shows. */
async function waitingIn(org: string): Promise<Array<{ id: string; kind: string }>> {
  const login = `login_${newId()}`;
  await seedMember(pool, { organizationId: org, role: "operator", clerkUserId: login });
  const res = await app.inject({
    method: "GET",
    url: `/api/v1/organizations/${org}/approvals`,
    headers: { "x-test-clerk-user": login, "x-test-clerk-organization": org },
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { data: Array<{ id: string; kind: string }> }).data.map(({ id, kind }) => ({
    id,
    kind,
  }));
}

// ----- The cases -----

const AGENDA: ToolCall[] = [
  { tool: "create-appointment", params: { date: "2031-03-04", start_time: "10:00" } },
  {
    tool: "reschedule-appointment",
    params: { appointment_id: "a", new_date: "2031-03-04", new_start_time: "10:00" },
  },
  { tool: "cancel-appointment", params: { appointment_id: "a" } },
  { tool: "waitlist-add", params: { calendar_id: "c", customer_name: "n" } },
];

describe("alone, an ordinary answer goes by itself", () => {
  it.each<[string, Run]>([
    ["a final text", { text: TEXT }],
    ["a message sent with the tool", { calls: [message(TEXT)] }],
    [
      "two messages in one run: the last one, as always",
      { calls: [message(EARLIER_TEXT), message(TEXT)] },
    ],
    ...["direct", "plan-execute", "rewoo", "workflow"].map((strategy): [string, Run] => [
      `the engine ${strategy}, a text`,
      { text: TEXT, strategy },
    ]),
    ...["plan-execute", "rewoo"].map((strategy): [string, Run] => [
      `the engine ${strategy}, a message sent with the tool`,
      { calls: [message(TEXT)], strategy },
    ]),
  ])("%s", async (_name, run) => {
    const org = await businessIn(ALONE);
    const job = await dispatched(await customerWrote(org));

    expect(await completed(job, run)).toBe("done");

    expect(gateway.delivered).toEqual([TEXT]);
    expect(await recordOf(job.execution_id)).toEqual(sentAlone);
    expect(await waitingIn(org)).toEqual([]);
  });

  it.each<[string, Run]>([
    ["a blank text", { text: "  " }],
    ["a blank message sent with the tool", { calls: [message("  ")] }],
  ])(
    "%s is no answer: the team gets the conversation, and nothing is called sent",
    async (_n, run) => {
      const org = await businessIn(ALONE);
      const job = await dispatched(await customerWrote(org));

      expect(await completed(job, run)).toBe("error");

      expect(gateway.delivered).toEqual([]);
      expect(await recordOf(job.execution_id)).toMatchObject({ status: "error", owner: "queue" });
      expect(await waitingIn(org)).toEqual([]);
    },
  );

  it("a run that asks for a person goes to the team, as always", async () => {
    const org = await businessIn(ALONE);
    const job = await dispatched(await customerWrote(org));

    expect(await completed(job, { strategy: "request-human" })).toBe("done");

    expect(gateway.delivered).toEqual([]);
    expect(await recordOf(job.execution_id)).toMatchObject({ owner: "queue", told: [ALONE] });
  });
});

describe("alone, what touches the agenda waits for a person", () => {
  it.each(AGENDA.map((call) => [call.tool, call] as const))(
    "%s, with a text, before a message and after one",
    async (_tool, call) => {
      for (const run of [
        { calls: [call], text: TEXT },
        { calls: [call, message(TEXT)] },
        { calls: [message(EARLIER_TEXT), call, message(TEXT)] },
      ]) {
        const org = await businessIn(ALONE);
        const job = await dispatched(await customerWrote(org));

        expect(await completed(job, run)).toBe("waiting_approval");

        expect(gateway.delivered).toEqual([]);
        expect(await recordOf(job.execution_id)).toEqual(waits(ALONE));
        expect(await waitingIn(org)).toEqual([{ id: job.execution_id, kind: "agenda" }]);
      }
    },
  );

  it("a replay by the staff follows the same rule", async () => {
    const org = await businessIn(ALONE);
    const first = await dispatched(await customerWrote(org));
    expect(await completed(first, { strategy: "failed" })).toBe("error");
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/staff/executions/${first.execution_id}/replay`,
      headers: staffHeaders,
      payload: { reason: "synthetic reason" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const again = await jobOf((res.json() as { new_execution_id: string }).new_execution_id);

    expect(await completed(again, { calls: [AGENDA[0]!], text: TEXT })).toBe("waiting_approval");

    expect(gateway.delivered).toEqual([]);
    // The staff's read of a replay tells the first run's mode too.
    expect(await recordOf(again.execution_id)).toEqual(waits(ALONE));
  });
});

describe("every mode, of the business and of the channel", () => {
  const cases = [null, ...MODES].flatMap((business) =>
    [null, ...MODES].map((channel) => ({
      business,
      channel,
      mode: channel ?? business ?? ("manual_assisted" as const),
    })),
  );

  it.each(cases)(
    "business $business, channel $channel: $mode is what is kept, never what the harness books by",
    async ({ business, channel, mode }) => {
      const org = await businessIn(business);

      const booking = await dispatched(await customerWrote(org, channel));
      expect(booking.execution_mode).not.toBe(ALONE);
      expect(await completed(booking, { calls: [AGENDA[0]!], text: TEXT })).toBe(
        "waiting_approval",
      );
      expect(gateway.delivered).toEqual([]);
      expect(await recordOf(booking.execution_id)).toEqual(waits(mode));

      const ordinary = await dispatched(await customerWrote(org, channel));
      expect(await completed(ordinary, { calls: [message(TEXT)] })).toBe(
        mode === ALONE ? "done" : "waiting_approval",
      );
      expect(gateway.delivered).toEqual(mode === ALONE ? [TEXT] : []);
      expect(await recordOf(ordinary.execution_id)).toEqual(
        mode === ALONE ? sentAlone : waits(mode),
      );
    },
  );
});
