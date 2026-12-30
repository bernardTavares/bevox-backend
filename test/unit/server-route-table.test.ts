/**
 * The server's whole table of routes, walked: who gets into each route, and
 * with which role.
 *
 * `buildServer({ onRoute })` hands every route as it is registered, with its
 * `preHandler` list, and every guard the plugins make says what it is
 * (`src/shared/route-guards.ts`). So this file does not know the routes by
 * their paths: it reads, from the real server, how each one is guarded.
 *
 * What it holds:
 *
 *  - every route has exactly one way in: a Bevox login in an organization, a
 *    login's own routes, the staff, a partner key, the embed server's secret
 *    or an execution's token. The routes with none are the public ones, and
 *    that list is written here whole: a new route without a guard fails;
 *  - **a route a login reaches in an organization has a role**: the actor
 *    guard, then the scope, then `requireOrganizationRole()`, then (on a
 *    write) the idempotency guard, in that order. A new route that forgets
 *    the role fails here, whatever module it is in;
 *  - the plain login guard (`requireClerkAuth()`), which sets no actor for the
 *    role guard to judge, guards no route any more;
 *  - the routes outside the module tables (the waiting list, Google, the
 *    payments, the channels, the approvals, the live events and the
 *    organization's own) are listed one by one with their least role and
 *    their module, and the contract says the same of each;
 *  - the routes of no module (`module: null`) are those and the team's `me`,
 *    and no other.
 *
 * Redis is mocked as in `server-sentry.test.ts`; nothing is requested, so no
 * database is reached.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/node", () => ({
  setupFastifyErrorHandler: vi.fn(() => undefined),
  init: vi.fn(() => undefined),
  captureException: vi.fn(() => undefined),
  close: vi.fn(async () => true),
}));

vi.mock("@/lib/redis.js", () => ({
  getRedis: () => ({ defineCommand: () => undefined }),
  createBullMQConnection: () => ({}),
  closeRedis: async () => undefined,
  __resetRedisStateForTests: () => undefined,
}));

import { buildServer } from "@/bootstrap/server.js";
import { __resetEnvCacheForTests } from "@/config/env.js";
import { ME_ROUTES } from "@/modules/me/routes.js";
import { MODULE_CATALOG } from "@/shared/module-catalog.js";
import { ORGANIZATION_ROLES } from "@/shared/organization-roles.js";
import { guardOf, type RouteGuard } from "@/shared/route-guards.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yamlLines = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8").split("\n");

interface Walked {
  method: string;
  url: string;
  /** The guards of the route, in their order; `null` for a function no plugin made. */
  guards: Array<RouteGuard | null>;
}

const ORG = "/api/v1/organizations/:organization_id";
const label = (route: Pick<Walked, "method" | "url">) => `${route.method} ${route.url}`;

/** The kinds of guard that say who the caller is: a route has one, or is public. */
const WAYS_IN = [
  "login",
  "organization_actor",
  "own_login",
  "staff",
  "partner_key",
  "embed_service",
  "execution_token",
] as const;

const wayIn = (route: Walked) =>
  route.guards.filter(
    (guard): guard is RouteGuard =>
      guard !== null && (WAYS_IN as readonly string[]).includes(guard.kind),
  );

const walked: Walked[] = [];

beforeAll(async () => {
  __resetEnvCacheForTests();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  const app = await buildServer({
    onRoute(route: RouteOptions) {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const list =
        route.preHandler === undefined
          ? []
          : Array.isArray(route.preHandler)
            ? route.preHandler
            : [route.preHandler];
      for (const method of methods) {
        // A HEAD is the GET's own shadow, made by the framework with the same
        // guards; the one OPTIONS is the framework's answer to a preflight.
        if (method === "HEAD" || method === "OPTIONS") continue;
        walked.push({ method, url: route.url, guards: list.map((fn) => guardOf(fn) ?? null) });
      }
    },
  });
  await app.close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

/** The routes a login reaches inside an organization. */
const loginRoutes = () =>
  walked.filter((route) =>
    wayIn(route).some((guard) => guard.kind === "login" || guard.kind === "organization_actor"),
  );

const roleOf = (route: Walked) =>
  route.guards.find(
    (guard): guard is Extract<RouteGuard, { kind: "organization_role" }> =>
      guard?.kind === "organization_role",
  );

/** What a route asks, as one line: `<least role> <module or ->`. */
const asked = (route: Walked) => {
  const role = roleOf(route);
  return role ? `${role.minimum} ${role.module ?? "-"}` : "no role";
};

// ---------------------------------------------------------------------------
// The lists written here whole
// ---------------------------------------------------------------------------

/**
 * The routes nobody's credential guards in `preHandler`. Each proves its
 * caller in its own handler or needs none: health and metrics, the staff's
 * entry (the password and the refresh token are the body), the webhooks
 * (each checks its sender's signature or state on the raw body) and the two
 * redirects a payment provider sends a browser back to.
 */
const PUBLIC = [
  "GET /healthz",
  "GET /readyz",
  "GET /metrics",
  "POST /api/v1/staff/sessions",
  "POST /api/v1/staff/sessions/refresh",
  "POST /api/v1/staff/sessions/logout",
  "POST /api/v1/webhooks/clerk",
  "POST /api/v1/webhooks/metaapi/events",
  "GET /api/v1/webhooks/google/callback",
  "POST /api/v1/webhooks/google",
  "POST /api/v1/webhooks/stripe",
  "POST /api/v1/webhooks/stripe/platform",
  "GET /api/v1/webhooks/stripe/connect-return",
  "GET /api/v1/webhooks/stripe/connect-refresh",
];

/**
 * The organization routes outside the module tables, each with the least role
 * it asks and its module (`-` for none), and whether only a Bevox login opens
 * it. The module tables (`FAQ_ROUTES`, `TEAM_ROUTES`, `SERVICE_ROUTES`,
 * `PROFESSIONALS_ROUTES`, `CUSTOMER_ROUTES`, `AGENDA_ROUTES`,
 * `AUTONOMY_ROUTES`, `APPROVAL_ROUTES`, `CONVERSATION_ROUTES`,
 * `CALENDAR_ROUTES`) have their own tests, table by table.
 */
const LOOSE: Array<[route: string, asks: string, loginOnly: boolean]> = [
  // The organization's own data, settings and first steps.
  [`GET ${ORG}`, "professional_viewer -", false],
  [`PATCH ${ORG}`, "admin -", false],
  [`GET ${ORG}/settings`, "admin -", false],
  [`PATCH ${ORG}/settings`, "admin -", false],
  [`GET ${ORG}/onboarding`, "admin -", false],
  [`POST ${ORG}/onboarding/advance`, "admin -", false],
  [`GET ${ORG}/users`, "admin team", true],
  // The waiting list: customers' names and phones.
  [`POST ${ORG}/calendars/:calendarId/waitlist-entries`, "operator agenda", true],
  [`GET ${ORG}/calendars/:calendarId/waitlist-entries`, "operator agenda", true],
  [`GET ${ORG}/waitlist-entries/:id`, "operator agenda", true],
  [`PATCH ${ORG}/waitlist-entries/:id`, "operator agenda", true],
  [`POST ${ORG}/waitlist-entries/:id/accept`, "operator agenda", true],
  // The link to a Google calendar.
  [`GET ${ORG}/calendars/:id/google/connect`, "admin agenda", true],
  [`GET ${ORG}/calendars/:id/google/connections`, "admin agenda", true],
  [`POST ${ORG}/google/connections/:connection_id/disconnect`, "admin agenda", true],
  // Whatever moves or shows money.
  [`POST ${ORG}/payment-account/connect`, "admin -", true],
  [`GET ${ORG}/payment-account`, "admin -", true],
  [`GET ${ORG}/payment-account/policy`, "admin -", true],
  [`PATCH ${ORG}/payment-account/policy`, "admin -", true],
  [`POST ${ORG}/payment-account/connect-manual`, "admin -", true],
  [`POST ${ORG}/charges`, "admin -", true],
  [`POST ${ORG}/charges/manual`, "admin -", true],
  [`GET ${ORG}/charges/:charge_id`, "admin -", true],
  [`POST ${ORG}/charges/:charge_id/refund`, "admin -", true],
  [`POST ${ORG}/charges/:charge_id/refund-manual`, "admin -", true],
  [`POST ${ORG}/charges/:charge_id/mark-paid`, "admin -", true],
  [`POST ${ORG}/charges/:charge_id/expire`, "admin -", true],
  [`POST ${ORG}/service-packages`, "admin -", true],
  [`GET ${ORG}/service-packages`, "admin -", true],
  [`GET ${ORG}/customer-packages`, "admin -", true],
  // The channels a business is reached by.
  [`GET ${ORG}/channel-connections`, "admin -", true],
  // What the AI proposes, and a person approves, edits or rejects.
  [`GET ${ORG}/executions`, "operator approvals", true],
  [`POST ${ORG}/executions/:id/approve`, "operator approvals", true],
  [`POST ${ORG}/executions/:id/edit`, "operator approvals", true],
  [`POST ${ORG}/executions/:id/reject`, "operator approvals", true],
  // The live events: every member connects; what each receives is the route's.
  ["GET /api/v1/realtime", "professional_viewer -", false],
];

/** The prefixes of the module tables, under the organization. */
const TABLE_PREFIXES = [
  "/faq",
  "/team",
  "/services",
  "/professionals",
  "/customers",
  "/agenda",
  "/autonomy",
  "/approvals",
  "/conversations",
  "/calendars",
  "/appointments",
];

/** The customers' reads kept without an organization in the path: of the customers' table too. */
const isCustomersOwn = (url: string) => /^\/api\/v1\/customers\/:id\//.test(url);

const inAModuleTable = (route: Walked) =>
  isCustomersOwn(route.url) ||
  (TABLE_PREFIXES.some(
    (prefix) => route.url === `${ORG}${prefix}` || route.url.startsWith(`${ORG}${prefix}/`),
  ) &&
    !LOOSE.some(([name]) => name === label(route)));

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

/** The text of one operation of the contract, on one line, or an empty text. */
function operationOf(method: string, url: string): string {
  const path = url.replace(/:([A-Za-z_]+)/g, "{$1}");
  const start = yamlLines.findIndex((line) => line === `  ${path}:`);
  if (start === -1) return "";
  let end = yamlLines.length;
  for (let i = start + 1; i < yamlLines.length; i++) {
    if (/^ {2}\/\S/.test(yamlLines[i]!) || /^\S/.test(yamlLines[i]!)) {
      end = i;
      break;
    }
  }
  const lines = yamlLines.slice(start, end);
  const from = lines.findIndex((line) => line === `    ${method.toLowerCase()}:`);
  if (from === -1) return "";
  const to = lines.findIndex((line, i) => i > from && /^ {4}\S/.test(line));
  return lines
    .slice(from, to === -1 ? lines.length : to)
    .join("\n")
    .replace(/\s+/g, " ");
}

describe("the server's table of routes", () => {
  it("is walked whole: every route of every module is seen", () => {
    expect(walked.length).toBeGreaterThan(200);
    expect(new Set(walked.map(label)).size).toBe(walked.length);
  });

  it("gives every route one way in, and only the public ones none", () => {
    const none = walked.filter((route) => wayIn(route).length === 0).map(label);
    // The pages of the contract's viewer, outside production: no data of anybody.
    const withoutDocs = none.filter((name) => !/^GET \/docs(\/|$)/.test(name));
    expect(withoutDocs.sort()).toEqual([...PUBLIC].sort());
    expect(walked.filter((route) => wayIn(route).length > 1).map(label)).toEqual([]);
  });

  it("puts a route's way in first of its guards that know the caller", () => {
    for (const route of walked) {
      const first = route.guards.findIndex(
        (guard) => guard !== null && (WAYS_IN as readonly string[]).includes(guard.kind),
      );
      if (first === -1) continue;
      // Before it, only what needs no caller: a feature switch, a limit by address.
      expect(
        route.guards.slice(0, first).filter((guard) => guard !== null),
        label(route),
      ).toEqual([]);
    }
  });

  it("no route is guarded by the plain login guard, which sets no actor to judge", () => {
    expect(
      walked.filter((route) => route.guards.some((guard) => guard?.kind === "login")).map(label),
    ).toEqual([]);
  });

  it("a route a login reaches in an organization has a role: actor, scope, role, then idempotency", () => {
    const routes = loginRoutes();
    expect(routes.length).toBeGreaterThan(100);
    const wrong: string[] = [];
    for (const route of routes) {
      const kinds = route.guards.map((guard) => guard?.kind ?? "other");
      const actor = kinds.indexOf("organization_actor");
      const scope = kinds.indexOf("organization_scope");
      const role = kinds.indexOf("organization_role");
      const idempotency = kinds.indexOf("idempotency");
      const ordered =
        actor !== -1 &&
        scope > actor &&
        role > scope &&
        (idempotency === -1 || idempotency > role) &&
        kinds.filter((kind) => kind === "organization_role").length === 1;
      if (!ordered) wrong.push(`${label(route)} [${kinds.join(", ")}]`);
    }
    expect(wrong).toEqual([]);
  });

  it("asks a role the organization has, and a module of the catalog or none", () => {
    const modules: string[] = MODULE_CATALOG.map((entry) => entry.name);
    for (const route of loginRoutes()) {
      const role = roleOf(route);
      if (!role) continue;
      expect(ORGANIZATION_ROLES, label(route)).toContain(role.minimum);
      if (role.module !== null) expect(modules, label(route)).toContain(role.module);
    }
  });

  it("lists, one by one, the organization routes outside the module tables", () => {
    const outside = loginRoutes().filter((route) => !inAModuleTable(route));
    expect(
      outside
        .map((route) => [
          label(route),
          asked(route),
          wayIn(route).some((guard) => guard.kind === "organization_actor" && guard.loginOnly),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([...LOOSE].sort((a, b) => a[0].localeCompare(b[0])));
  });

  it("keeps the routes of no module to those listed and the team's own `me`", () => {
    const noModule = loginRoutes()
      .filter((route) => roleOf(route)?.module === null)
      .map(label)
      .sort();
    expect(noModule).toEqual(
      [
        `GET ${ORG}/team/me`,
        ...LOOSE.filter(([, asks]) => asks.endsWith(" -")).map(([name]) => name),
      ].sort(),
    );
  });

  it("a role guard is only ever on a route a login reaches in an organization", () => {
    expect(
      walked
        .filter((route) => roleOf(route) !== undefined && !loginRoutes().includes(route))
        .map(label),
    ).toEqual([]);
  });

  it("a login's own routes are the five of `ME_ROUTES`, and have no organization to ask a role of", () => {
    const own = walked.filter((route) => wayIn(route).some((guard) => guard.kind === "own_login"));
    expect(own.map(label).sort()).toEqual(
      ME_ROUTES.map((route) => `${route.method} ${route.path}`).sort(),
    );
    for (const route of own) expect(roleOf(route), label(route)).toBeUndefined();
  });

  it("the contract says, of each route outside the tables, who may call it", () => {
    const silent: string[] = [];
    for (const [name, asks, loginOnly] of LOOSE) {
      const [method, url] = name.split(" ") as [string, string];
      const [minimum, module] = asks.split(" ") as [string, string];
      const operation = operationOf(method, url);
      const role = `the organization role \`${minimum}\` or above`;
      const says =
        operation.includes(role) &&
        (module === "-"
          ? operation.includes("No module is asked")
          : operation.includes(`the \`${module}\` module`)) &&
        operation.includes('"403"') &&
        operation.includes("- clerkBearer: []") &&
        operation.includes("A partner key and an embed access token are not taken here: 401.") ===
          loginOnly;
      if (!says) silent.push(name);
    }
    expect(silent).toEqual([]);
  });
});
