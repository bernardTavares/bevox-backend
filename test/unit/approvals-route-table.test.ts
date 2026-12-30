/**
 * Unit test — the approvals' table of routes, how the server mounts it, and
 * its formats against the contract.
 *
 * What it holds:
 *
 *  - the reads of the table: the queue, its count and one answer, each asking
 *    the role `operator`, none writing; and its three decisions, each writing;
 *  - how every route of the table is guarded on the real server: the actor,
 *    then a guard that refuses a partner key, then the scope, then the role
 *    with the `approvals` module and, on a write, the idempotency guard;
 *  - every route of the table is declared in the contract, and every read the
 *    contract declares under `/approvals` is served;
 *  - at compile time, every answer is the contract's own format, and a line of
 *    the queue has no field that could hold a text or a whole phone.
 *
 * Redis is mocked as in `server-route-table.test.ts`; nothing is requested,
 * so no database is reached. Text and regex only on the contract: the
 * repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { FastifyRequest, RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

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
import type { APPROVAL_ACTION_PROBLEMS } from "@/modules/approvals/actions.js";
import {
  APPROVALS_MODULE,
  type APPROVAL_KINDS,
  type APPROVAL_STATES,
  type PERMISSION_REASONS,
} from "@/modules/approvals/policy.js";
import { APPROVAL_ROUTES, type ApprovalRoute } from "@/modules/approvals/route-table.js";
import { APPROVALS_ORGANIZATION_PREFIX } from "@/modules/approvals/routes.js";
import {
  APPROVALS_PER_PAGE,
  APPROVALS_PER_PAGE_MAX,
  approvalListQuerySchema,
  approvalParamsSchema,
  type ApprovalActionSchema,
  type ApprovalCanSchema,
  type ApprovalConversationSchema,
  type ApprovalCountsSchema,
  type ApprovalDetailSchema,
  type ApprovalPageSchema,
  type ApprovalSummarySchema,
  type ConversationCustomerSchema,
  type ConversationMessageSchema,
} from "@/modules/approvals/schemas.js";
import type { MESSAGE_FROM, MESSAGE_MEDIA } from "@/modules/conversations/thread.js";
import type { CONVERSATION_OWNERS } from "@/modules/conversations/waiting.js";
import { AppError } from "@/shared/errors.js";
import { guardOf, type RouteGuard } from "@/shared/route-guards.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yamlLines = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8").split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/approvals";
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (route: ApprovalRoute) => `${PREFIX}${contractPath(route.path)}`;
const label = (route: Pick<ApprovalRoute, "method" | "path">) =>
  `${route.method} ${route.path || "(none)"}`;

/** The text of one operation of the contract, or null. */
function operationBlock(path: string, method: string): string | null {
  const start = yamlLines.findIndex((line) => line === `  ${path}:`);
  if (start === -1) return null;
  let end = yamlLines.length;
  for (let i = start + 1; i < yamlLines.length; i++) {
    if (/^ {2}\/\S/.test(yamlLines[i]!) || /^\S/.test(yamlLines[i]!)) {
      end = i;
      break;
    }
  }
  const lines = yamlLines.slice(start, end);
  const from = lines.findIndex((line) => line === `    ${method.toLowerCase()}:`);
  if (from === -1) return null;
  const to = lines.findIndex((line, i) => i > from && /^ {4}\S/.test(line));
  return lines.slice(from, to === -1 ? lines.length : to).join("\n");
}

interface Mounted {
  method: string;
  url: string;
  preHandler: unknown[];
}
const mounted: Mounted[] = [];

beforeAll(async () => {
  __resetEnvCacheForTests();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  const app = await buildServer({
    onRoute(route: RouteOptions) {
      if (!route.url.startsWith(APPROVALS_ORGANIZATION_PREFIX)) return;
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const list =
        route.preHandler === undefined
          ? []
          : Array.isArray(route.preHandler)
            ? route.preHandler
            : [route.preHandler];
      for (const method of methods) {
        if (method === "HEAD" || method === "OPTIONS") continue;
        mounted.push({ method, url: route.url, preHandler: list });
      }
    },
  });
  await app.close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

const reads = () => APPROVAL_ROUTES.filter((route) => route.method === "GET");

describe("the approvals' table of routes", () => {
  it("has the three reads, each for an operator, none writing", () => {
    expect(reads().map((route) => [label(route), route.minimum, route.write])).toEqual([
      ["GET (none)", "operator", false],
      ["GET /summary", "operator", false],
      ["GET /:id", "operator", false],
    ]);
  });

  it("has the three decisions, each for an operator, each writing", () => {
    const decisions = APPROVAL_ROUTES.filter((route) => route.method !== "GET");
    expect(decisions.map((route) => [label(route), route.minimum, route.write])).toEqual([
      ["POST /:id/approve", "operator", true],
      ["POST /:id/edit", "operator", true],
      ["POST /:id/reject", "operator", true],
    ]);
  });

  it("asks the role operator on every route, and names no route twice", () => {
    for (const route of APPROVAL_ROUTES) expect(route.minimum, label(route)).toBe("operator");
    expect(new Set(APPROVAL_ROUTES.map(label)).size).toBe(APPROVAL_ROUTES.length);
  });

  it("writes on every route that is not a read, and on no read", () => {
    for (const route of APPROVAL_ROUTES) {
      expect(route.write, label(route)).toBe(route.method !== "GET");
    }
  });
});

describe("how the server mounts the table", () => {
  it("mounts every route of the table under the organization, and no other", () => {
    expect(mounted.map((route) => `${route.method} ${route.url}`).sort()).toEqual(
      APPROVAL_ROUTES.map(
        (route) => `${route.method} ${APPROVALS_ORGANIZATION_PREFIX}${route.path}`,
      ).sort(),
    );
  });

  it("guards each: the actor, no partner key, the scope, the role with the module, then the key of a write", () => {
    expect(mounted.length).toBe(6);
    for (const route of mounted) {
      const guards = route.preHandler.map((fn) => guardOf(fn) ?? null);
      const expected: Array<RouteGuard | null> = [
        { kind: "organization_actor", loginOnly: false },
        null,
        { kind: "organization_scope" },
        { kind: "organization_role", minimum: "operator", module: APPROVALS_MODULE },
        ...(route.method === "GET" ? [] : [{ kind: "idempotency" } as const]),
      ];
      expect(guards, `${route.method} ${route.url}`).toEqual(expected);
    }
  });

  it("refuses a partner key in the second guard, before the scope and the role, and nobody else", async () => {
    const ask = async (route: Mounted, actor: unknown) => {
      const guard = route.preHandler[1] as (req: FastifyRequest) => Promise<void>;
      return guard({ orgActor: actor } as unknown as FastifyRequest).then(
        () => "passed",
        (err: unknown) =>
          err instanceof AppError ? { code: err.code, details: err.details } : err,
      );
    };
    for (const route of mounted) {
      expect(await ask(route, { kind: "partner" }), route.url).toEqual({
        code: "FORBIDDEN",
        details: { reason: "person_required" },
      });
      expect(await ask(route, { kind: "bevox_user" }), route.url).toBe("passed");
      expect(await ask(route, { kind: "partner_person" }), route.url).toBe("passed");
    }
  });
});

describe("what the reads take", () => {
  it("an id that is an id, and nothing else", () => {
    expect(approvalParamsSchema.safeParse({ id: "summary" }).success).toBe(false);
    expect(approvalParamsSchema.safeParse({ id: "not-an-id" }).success).toBe(false);
    expect(
      approvalParamsSchema.safeParse({ id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f30" }).success,
    ).toBe(true);
  });

  it("a page brought into range, never a refusal, and no filter", () => {
    expect([APPROVALS_PER_PAGE, APPROVALS_PER_PAGE_MAX]).toEqual([25, 100]);
    expect(approvalListQuerySchema.parse({})).toEqual({ page: 1, perPage: 25 });
    expect(approvalListQuerySchema.parse({ page: "3", per_page: "40" })).toEqual({
      page: 3,
      perPage: 40,
    });
    expect(approvalListQuerySchema.parse({ page: "-2", per_page: "1000" })).toEqual({
      page: 1,
      perPage: 100,
    });
    expect(approvalListQuerySchema.parse({ page: "x", per_page: ["a", "b"] })).toEqual({
      page: 1,
      perPage: 25,
    });
    // What the address may carry besides is not read: not a status, not a search term.
    expect(
      approvalListQuerySchema.parse({ status: "done", q: "anything", suggestion_type: "reply" }),
    ).toEqual({ page: 1, perPage: 25 });
  });
});

describe("the table against the contract", () => {
  it("is mounted under the prefix the contract declares", () => {
    expect(contractPath(APPROVALS_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("declares every route of the table, with its method", () => {
    const missing = APPROVAL_ROUTES.filter(
      (route) => operationBlock(pathOf(route), route.method) === null,
    ).map((route) => `${route.method} ${pathOf(route)}`);
    expect(missing).toEqual([]);
  });

  it("serves every read the contract declares under the prefix", () => {
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/approvals(\/\S*)?):$/.exec(
        line,
      )?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        if (yamlLines[i] === "    get:") declared.push(`GET ${path}`);
      }
    });
    expect(declared.sort()).toEqual(
      reads()
        .map((route) => `GET ${pathOf(route)}`)
        .sort(),
    );
  });

  it("answers each read with its own component, to a login, a partner's person and no key", () => {
    const component: Record<string, string> = {
      "GET (none)": "ApprovalPage",
      "GET /summary": "ApprovalCounts",
      "GET /:id": "ApprovalDetail",
    };
    for (const route of reads()) {
      const operation = (operationBlock(pathOf(route), "GET") ?? "").replace(/\s+/g, " ");
      expect(operation, label(route)).toContain(`"200": description:`);
      expect(operation, label(route)).toContain(
        `$ref: "#/components/schemas/${component[label(route)]}"`,
      );
      expect(operation, label(route)).toContain("the organization role `operator` or above");
      expect(operation, label(route)).toContain("the `approvals` module");
      expect(operation, label(route)).toContain(
        "- clerkBearer: [] - embedAccess: [] - partnerKey: []",
      );
      expect(operation, label(route)).toContain("`details.reason` `person_required`");
      expect(operation, label(route)).toContain("Writes nothing.");
    }
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format drifts. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
/** Resolves intersections, so two spellings of one shape compare equal. */
type Flat<T> = T extends readonly (infer U)[]
  ? Flat<U>[]
  : T extends object
    ? { [K in keyof T]: Flat<T[K]> }
    : T;
type Same<A, B> = Equal<Flat<A>, Flat<B>>;
type Api = components["schemas"];
type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
/** Whether a format has none of the keys. */
type Without<T, K extends string> = Extract<keyof T, K> extends never ? true : false;

type Queue = paths["/api/v1/organizations/{organization_id}/approvals"]["get"];
type Count = paths["/api/v1/organizations/{organization_id}/approvals/summary"]["get"];
type One = paths["/api/v1/organizations/{organization_id}/approvals/{id}"]["get"];

/** What a list of the two areas may never carry: a text, a whole phone, what the AI proposed. */
type NeverInAList =
  | "text"
  | "response_text"
  | "messages"
  | "conversation"
  | "actions"
  | "proposals"
  | "result_payload"
  | "phone"
  | "primary_phone"
  | "reason";

export type ApprovalsContractAssertions = [
  // The answers are the contract's own formats.
  Expect<Same<Api["ConversationCustomer"], z.infer<typeof ConversationCustomerSchema>>>,
  Expect<Same<Api["ConversationMessage"], z.infer<typeof ConversationMessageSchema>>>,
  Expect<Same<Api["ApprovalSummary"], z.infer<typeof ApprovalSummarySchema>>>,
  Expect<Same<Api["ApprovalPage"], z.infer<typeof ApprovalPageSchema>>>,
  Expect<Same<Api["ApprovalCounts"], z.infer<typeof ApprovalCountsSchema>>>,
  Expect<Same<Api["ApprovalAction"], z.infer<typeof ApprovalActionSchema>>>,
  Expect<Same<Api["ApprovalCan"], z.infer<typeof ApprovalCanSchema>>>,
  Expect<Same<Api["ApprovalConversation"], z.infer<typeof ApprovalConversationSchema>>>,
  Expect<Same<Api["ApprovalDetail"], z.infer<typeof ApprovalDetailSchema>>>,
  // Each read answers its own.
  Expect<Same<Json<Queue["responses"]["200"]>, Api["ApprovalPage"]>>,
  Expect<Same<Json<Count["responses"]["200"]>, Api["ApprovalCounts"]>>,
  Expect<Same<Json<One["responses"]["200"]>, Api["ApprovalDetail"]>>,
  // The fixed words are the rules' own.
  Expect<Equal<Api["ApprovalSummary"]["kind"], (typeof APPROVAL_KINDS)[number]>>,
  Expect<Equal<Api["ApprovalDetail"]["state"], (typeof APPROVAL_STATES)[number]>>,
  Expect<
    Equal<NonNullable<Api["ApprovalPermission"]["because"]>, (typeof PERMISSION_REASONS)[number]>
  >,
  Expect<
    Equal<NonNullable<Api["ApprovalAction"]["problem"]>, (typeof APPROVAL_ACTION_PROBLEMS)[number]>
  >,
  Expect<Equal<Api["ConversationMessage"]["from"], (typeof MESSAGE_FROM)[number]>>,
  Expect<Equal<NonNullable<Api["ConversationMessage"]["media"]>, (typeof MESSAGE_MEDIA)[number]>>,
  Expect<Equal<Api["ApprovalConversation"]["owner"], (typeof CONVERSATION_OWNERS)[number]>>,
  // A line of the queue, and the counts, have no field that could hold a text or a whole phone.
  Expect<Without<Api["ApprovalSummary"], NeverInAList>>,
  Expect<Without<z.infer<typeof ApprovalSummarySchema>, NeverInAList>>,
  Expect<Without<Api["ApprovalCounts"], NeverInAList | "customer" | "name">>,
  Expect<Without<Api["ConversationCustomer"], "phone" | "primary_phone" | "email" | "notes">>,
  // No answer carries a proposal as the AI wrote it.
  Expect<Without<Api["ApprovalDetail"], "proposals" | "result_payload" | "response_text">>,
  Expect<Without<Api["ApprovalAction"], "params" | "action" | "idempotency_key" | "customer">>,
  // The reads take no body.
  Expect<Equal<Queue["requestBody"], undefined>>,
  Expect<Equal<Count["requestBody"], undefined>>,
  Expect<Equal<One["requestBody"], undefined>>,
];
