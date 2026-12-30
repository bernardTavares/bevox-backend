/**
 * Integration test — the role of every route a Bevox login reaches in an
 * organization, asked of the real server.
 *
 * The routes are not written here: the server hands each one as it registers
 * it (`buildServer({ onRoute })`) and each guard says what it is
 * (`src/shared/route-guards.ts`). For every route a login reaches, with ids
 * nobody has and no body, so that a refusal can only come from a guard:
 *
 *  - nobody (no credential) is a 401, and a partner key on a route of the
 *    login alone is a 401;
 *  - a login whose role is below the route's least role is a 403 with
 *    `details.required_role`, and the professional's role reaches only the
 *    routes that say so;
 *  - a member of another organization is a 403 without a reason;
 *  - an admin from whom the route's module was taken is a 403 with
 *    `details.module`;
 *  - the login with the least role gets past the guards: a write stops at the
 *    idempotency guard, the last one, and a read is answered by its handler.
 *
 * And the waiting list, where a professional read customers' names and
 * phones: read, changed and added to by the reception, by no professional,
 * and by nobody without the agenda.
 *
 * And the live events, which every member receives: the text the AI is
 * writing to a customer reaches the reception and nobody below it. The
 * stream is read over a real listening port (127.0.0.1, port chosen by the
 * system) with `fetch` and an `AbortController`, because an injected request
 * to a hijacked stream never ends.
 *
 * Bevox logins come through their test seam (`x-test-clerk-user`, honored
 * only with TEST_AUTH_BYPASS_ENABLED=true). Every value is synthetic.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/route-roles.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse, RouteOptions } from "fastify";

import type * as Publish from "@/modules/realtime/publish.js";
import type * as RouteGuards from "@/shared/route-guards.js";

import { seedMember, setMemberAdjustments } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const ROLES = ["professional_viewer", "operator", "admin", "owner"] as const;
type Role = (typeof ROLES)[number];
const loginOf = (name: string) => `test_login_${name}`;

// Synthetic personal data of somebody on the waiting list.
const WAITING_NAME = "Wanda Example Waiting";
const WAITING_PHONE = "+5500000000077";

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

interface Walked {
  method: string;
  url: string;
  minimum: Role;
  module: string | null;
  loginOnly: boolean;
  idempotent: boolean;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let newId: () => string;
let publish: typeof Publish;
let orgId: string;
let otherOrgId: string;
let calendarId: string;
const walked: Walked[] = [];
/** The routes a login reaches that have no role guard: none may be left. */
const withoutRole: string[] = [];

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
  process.env.LOG_LEVEL = "fatal";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  delete process.env.CLERK_JWKS_URL;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_API_BASE_URL;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  const guards: typeof RouteGuards = await import("@/shared/route-guards.js");

  app = await buildServer({
    onRoute(route: RouteOptions) {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const list =
        route.preHandler === undefined
          ? []
          : Array.isArray(route.preHandler)
            ? route.preHandler
            : [route.preHandler];
      const described = list.map((fn) => guards.guardOf(fn));
      const actor = described.find((guard) => guard?.kind === "organization_actor");
      const login = described.some((guard) => guard?.kind === "login");
      if (!actor && !login) return;
      const role = described.find((guard) => guard?.kind === "organization_role");
      for (const method of methods) {
        if (method === "HEAD" || method === "OPTIONS") continue;
        if (role?.kind !== "organization_role") {
          withoutRole.push(`${method} ${route.url}`);
          continue;
        }
        walked.push({
          method,
          url: route.url,
          minimum: role.minimum,
          module: role.module,
          loginOnly: actor?.kind === "organization_actor" ? actor.loginOnly : true,
          idempotent: described.some((guard) => guard?.kind === "idempotency"),
        });
      }
    },
  });
  await app.ready();
  ({ uuidv7: newId } = await import("@/shared/uuid.js"));
  publish = await import("@/modules/realtime/publish.js");

  // Two organizations, and in the first one a login for each role, by the
  // platform profile of the role.
  orgId = await seedOrganization();
  otherOrgId = await seedOrganization();
  for (const role of ROLES) {
    await seedMember(pool, { organizationId: orgId, role, clerkUserId: loginOf(role) });
  }
  await seedMember(pool, {
    organizationId: otherOrgId,
    role: "owner",
    clerkUserId: loginOf("stranger"),
  });
  calendarId = newId();
  await pool.query(
    `INSERT INTO calendars (id, organization_id, name, timezone)
     VALUES ($1,$2,'Main','America/Sao_Paulo')`,
    [calendarId, orgId],
  );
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

async function seedOrganization(): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,'Example Organization','Example Organization','clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

/** The route's address with the organization in it and, for every other id, one nobody has. */
const addressOf = (route: Walked) =>
  route.url.replace(/:([A-Za-z_]+)/g, (_match, name: string) =>
    name === "organization_id" ? orgId : newId(),
  );

const name = (route: Walked) => `${route.method} ${route.url}`;

/** A request as a login, with no body and no key: only a guard can refuse it by who it is. */
function as(login: string | null, route: Walked, headers: Record<string, string> = {}) {
  return app.inject({
    method: route.method as "GET",
    url: addressOf(route),
    headers: {
      ...(login === null
        ? {}
        : { "x-test-clerk-user": loginOf(login), "x-test-clerk-organization": orgId }),
      ...headers,
    },
  });
}

const errorOf = (res: LightMyRequestResponse) => (res.json() as ErrorBody).error;
const below = (role: Role): Role | null => ROLES[ROLES.indexOf(role) - 1] ?? null;

describe("every route a login reaches in an organization", () => {
  it("is walked whole, and none is left without a role", () => {
    expect(withoutRole).toEqual([]);
    expect(walked.length).toBeGreaterThan(100);
  });

  it("refuses nobody's request with 401, and a partner key on a route of the login alone", async () => {
    const wrong: string[] = [];
    for (const route of walked) {
      const res = await as(null, route);
      if (res.statusCode !== 401) wrong.push(`${name(route)} ${res.statusCode}`);
      if (route.loginOnly) {
        const key = await as(null, route, { authorization: "Bearer bvxp_not_a_real_key" });
        if (key.statusCode !== 401) wrong.push(`${name(route)} key ${key.statusCode}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("refuses the role just below the least one with 403 and `required_role`", async () => {
    const wrong: string[] = [];
    let asked = 0;
    for (const route of walked) {
      const lower = below(route.minimum);
      if (lower === null) continue;
      asked += 1;
      const res = await as(lower, route);
      const details = res.statusCode === 403 ? errorOf(res).details : undefined;
      if (details?.["required_role"] !== route.minimum) {
        wrong.push(`${name(route)} as ${lower}: ${res.statusCode} ${res.body.slice(0, 120)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(100);
  });

  it("lets the professional's role into the routes that say so, and into no other", async () => {
    const open: string[] = [];
    for (const route of walked) {
      if (route.url === "/api/v1/realtime") {
        // A stream that never ends: what it asks is read from its guard.
        if (route.minimum === "professional_viewer") open.push(name(route));
        continue;
      }
      const res = await as("professional_viewer", route);
      const refusedByRole =
        res.statusCode === 403 && errorOf(res).details?.["required_role"] !== undefined;
      if (!refusedByRole) open.push(name(route));
    }
    const ORG = "/api/v1/organizations/:organization_id";
    expect(open.sort()).toEqual(
      [
        "GET /api/v1/realtime",
        `GET ${ORG}`,
        `GET ${ORG}/agenda/appointments`,
        `GET ${ORG}/agenda/appointments/:id`,
        `GET ${ORG}/agenda/summary`,
        `GET ${ORG}/team/me`,
      ].sort(),
    );
  });

  it("refuses a member of another organization with the 403 of no access", async () => {
    const wrong: string[] = [];
    for (const route of walked) {
      const res = await as("stranger", route);
      const error = res.statusCode === 403 ? errorOf(res) : undefined;
      if (!error || error.details?.["required_role"] || error.details?.["module"]) {
        wrong.push(`${name(route)} ${res.statusCode}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("refuses an admin from whom the route's module was taken with 403 and `module`", async () => {
    const modules = [...new Set(walked.flatMap((route) => (route.module ? [route.module] : [])))];
    expect(modules.sort()).toEqual(
      [
        "agenda",
        "approvals",
        "autonomy",
        "conversations",
        "customers",
        "faq",
        "professionals",
        "services",
        "team",
      ].sort(),
    );
    const wrong: string[] = [];
    for (const module of modules) {
      const login = `admin_without_${module}`;
      const member = await seedMember(pool, {
        organizationId: orgId,
        role: "admin",
        clerkUserId: loginOf(login),
      });
      await setMemberAdjustments(pool, member.membershipId, { remove_modules: [module] });
      for (const route of walked.filter((candidate) => candidate.module === module)) {
        const res = await as(login, route);
        const details = res.statusCode === 403 ? errorOf(res).details : undefined;
        if (details?.["module"] !== module) wrong.push(`${name(route)} ${res.statusCode}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("lets the least role past the guards: a write stops at the idempotency guard, the last one", async () => {
    const wrong: string[] = [];
    for (const route of walked) {
      if (route.url === "/api/v1/realtime") continue;
      const res = await as(route.minimum, route);
      const error = res.statusCode >= 400 ? errorOf(res) : undefined;
      if (route.idempotent && (route.method === "POST" || route.method === "PATCH")) {
        // The handler never ran: the key is asked of a POST and a PATCH, after the role.
        if (res.statusCode !== 400 || error?.details?.["header"] !== "Idempotency-Key") {
          wrong.push(`${name(route)} as ${route.minimum}: ${res.statusCode}`);
        }
        continue;
      }
      const refusedByGuard =
        res.statusCode === 401 ||
        (res.statusCode === 403 &&
          (error?.details?.["required_role"] !== undefined ||
            error?.details?.["module"] !== undefined ||
            error?.code === "ORGANIZATION_DISABLED"));
      if (refusedByGuard) wrong.push(`${name(route)} as ${route.minimum}: ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the waiting list, where a professional read customers' names and phones", () => {
  const B = () => `/api/v1/organizations/${orgId}`;
  const headers = (login: string) => ({
    "x-test-clerk-user": loginOf(login),
    "x-test-clerk-organization": orgId,
  });
  let entryId: string;

  const entries = async () =>
    (
      await pool.query<{ id: string; customer_name: string | null; status: string }>(
        `SELECT id, customer_name, status FROM waitlist_entries
          WHERE organization_id = $1 ORDER BY id`,
        [orgId],
      )
    ).rows;

  beforeAll(async () => {
    entryId = newId();
    await pool.query(
      `INSERT INTO waitlist_entries (id, organization_id, calendar_id, customer_name, customer_phone)
       VALUES ($1,$2,$3,$4,$5)`,
      [entryId, orgId, calendarId, WAITING_NAME, WAITING_PHONE],
    );
  });

  it("a professional reads none of it, changes none of it and adds nothing", async () => {
    const before = await entries();
    const h = headers("professional_viewer");
    const key = { "idempotency-key": `route-roles-${newId()}` };
    const answers = [
      await app.inject({
        method: "GET",
        url: `${B()}/calendars/${calendarId}/waitlist-entries`,
        headers: h,
      }),
      await app.inject({ method: "GET", url: `${B()}/waitlist-entries/${entryId}`, headers: h }),
      await app.inject({
        method: "PATCH",
        url: `${B()}/waitlist-entries/${entryId}`,
        headers: { ...h, ...key },
        payload: { customer_name: "Changed By A Professional" },
      }),
      await app.inject({
        method: "POST",
        url: `${B()}/calendars/${calendarId}/waitlist-entries`,
        headers: { ...h, ...key },
        payload: { customer_name: "Added By A Professional" },
      }),
      await app.inject({
        method: "POST",
        url: `${B()}/waitlist-entries/${entryId}/accept`,
        headers: { ...h, ...key },
      }),
    ];
    for (const res of answers) {
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).details).toEqual({ required_role: "operator" });
      expect(res.body).not.toContain(WAITING_NAME);
      expect(res.body).not.toContain(WAITING_PHONE);
    }
    expect(await entries()).toEqual(before);
  });

  it("an admin without the agenda reads none of it", async () => {
    const member = await seedMember(pool, {
      organizationId: orgId,
      role: "admin",
      clerkUserId: loginOf("admin_no_agenda"),
    });
    await setMemberAdjustments(pool, member.membershipId, { remove_modules: ["agenda"] });
    for (const url of [
      `${B()}/calendars/${calendarId}/waitlist-entries`,
      `${B()}/waitlist-entries/${entryId}`,
      `${B()}/calendars/${calendarId}/google/connections`,
    ]) {
      const res = await app.inject({ method: "GET", url, headers: headers("admin_no_agenda") });
      expect(res.statusCode, url).toBe(403);
      expect(errorOf(res).details, url).toEqual({ module: "agenda" });
      expect(res.body).not.toContain(WAITING_NAME);
    }
  });

  it("the reception keeps reading and writing it, as before", async () => {
    const h = headers("operator");
    const list = await app.inject({
      method: "GET",
      url: `${B()}/calendars/${calendarId}/waitlist-entries`,
      headers: h,
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain(WAITING_NAME);

    const one = await app.inject({
      method: "GET",
      url: `${B()}/waitlist-entries/${entryId}`,
      headers: h,
    });
    expect(one.statusCode).toBe(200);

    const added = await app.inject({
      method: "POST",
      url: `${B()}/calendars/${calendarId}/waitlist-entries`,
      headers: { ...h, "idempotency-key": `route-roles-${newId()}` },
      payload: { customer_name: "Added By The Reception" },
    });
    expect(added.statusCode).toBe(201);
    const addedId = (added.json() as { waitlist_entry: { id: string } }).waitlist_entry.id;

    const changed = await app.inject({
      method: "PATCH",
      url: `${B()}/waitlist-entries/${addedId}`,
      headers: { ...h, "idempotency-key": `route-roles-${newId()}` },
      payload: { status: "cancelled" },
    });
    expect(changed.statusCode).toBe(200);
    expect((await entries()).find((entry) => entry.id === addedId)?.status).toBe("cancelled");
  });

  it("the link to Google is read and changed by an admin, by no reception and no professional", async () => {
    const url = `${B()}/calendars/${calendarId}/google/connections`;
    for (const login of ["professional_viewer", "operator"]) {
      const res = await app.inject({ method: "GET", url, headers: headers(login) });
      expect(res.statusCode, login).toBe(403);
      expect(errorOf(res).details, login).toEqual({ required_role: "admin" });
    }
    const admin = await app.inject({ method: "GET", url, headers: headers("admin") });
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toEqual({ data: [] });
  });
});

describe("the live events, which every member receives", () => {
  // Synthetic: what an answer being written to a customer could hold.
  const TEXT = "Hello Wanda Example, your phone +5500000000077 is confirmed";
  let baseUrl: string | undefined;

  /** Opens the stream as a login and collects what arrives until `text` has, or `ms` pass. */
  async function listenAs(login: string) {
    baseUrl ??= await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/v1/realtime`, {
      headers: { "x-test-clerk-user": loginOf(login), "x-test-clerk-organization": orgId },
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let pending: ReturnType<typeof reader.read> | null = null;
    return {
      status: res.status,
      received: () => buffer,
      async waitFor(text: string, ms: number): Promise<boolean> {
        const deadline = Date.now() + ms;
        while (!buffer.includes(text)) {
          const left = deadline - Date.now();
          if (left <= 0) return false;
          pending ??= reader.read();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), left);
          });
          const result = await Promise.race([pending, timeout]);
          clearTimeout(timer);
          if (result === "timeout") return false;
          pending = null;
          if (result.done) return false;
          buffer += decoder.decode(result.value, { stream: true });
        }
        return true;
      },
      async close() {
        controller.abort();
        await reader.cancel().catch(() => undefined);
      },
    };
  }

  /** The route subscribes after it answers: a marker is published until the stream shows it. */
  async function untilSubscribed(stream: Awaited<ReturnType<typeof listenAs>>) {
    const marker = `ready-${newId()}`;
    for (let i = 0; i < 50; i += 1) {
      await publish.publishRealtime(orgId, "execution.updated", { marker });
      if (await stream.waitFor(marker, 200)) return;
    }
    throw new Error("the stream never showed an event");
  }

  it("the text the AI is writing reaches the reception whole, and a professional without it", async () => {
    const reception = await listenAs("operator");
    const professional = await listenAs("professional_viewer");
    try {
      expect(reception.status).toBe(200);
      expect(professional.status).toBe(200);
      await untilSubscribed(reception);
      await untilSubscribed(professional);

      const executionId = newId();
      await publish.publishRealtime(orgId, "execution.stream", {
        execution_id: executionId,
        index: 3,
        chunk: TEXT,
      });
      // An event after it, which both receive whole: once it is there, the one before it was sent.
      const last = `last-${newId()}`;
      await publish.publishRealtime(orgId, "execution.updated", {
        execution_id: executionId,
        status: "done",
        marker: last,
      });
      expect(await reception.waitFor(last, 5_000)).toBe(true);
      expect(await professional.waitFor(last, 5_000)).toBe(true);

      expect(reception.received()).toContain(TEXT);
      expect(professional.received()).not.toContain("Wanda");
      expect(professional.received()).not.toContain("5500000000077");
      // The professional still learns that the answer is being written, and of which execution.
      const stream = professional
        .received()
        .split("\n")
        .filter((line) => line.startsWith("data: ") && line.includes("execution.stream"))
        .map((line) => JSON.parse(line.slice("data: ".length)) as { data: unknown });
      expect(stream.map((sent) => sent.data)).toEqual([{ execution_id: executionId, index: 3 }]);
    } finally {
      await reception.close();
      await professional.close();
    }
  });
});
