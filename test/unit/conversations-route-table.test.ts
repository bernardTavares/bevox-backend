/**
 * Unit test — the conversations' table of routes, how the server mounts it,
 * and its formats against the contract.
 *
 * What it holds:
 *
 *  - the reads of the table: the list of the conversations that wait, its
 *    count, one conversation and its older messages, each asking the role
 *    `operator`, none writing; and the writes: a message a person writes, and
 *    giving a conversation back to the AI;
 *  - how every route of the table is guarded on the real server: the actor,
 *    then a guard that refuses a partner key, then the scope, then the role
 *    with the `conversations` module and, on a write, the idempotency guard;
 *  - every route of the table is declared in the contract, and every one the
 *    contract declares under `/conversations` is served;
 *  - the staff's own routes over a conversation are not of this table, and
 *    keep the staff's guard;
 *  - at compile time, every answer is the contract's own format, and a line
 *    of the list has no field that could hold a text or a whole phone.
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
import {
  CONVERSATIONS_MODULE,
  type CONVERSATION_EVENT_KINDS,
  type CONVERSATION_PERMISSION_REASONS,
  type WAITING_REASONS,
} from "@/modules/conversations/policy.js";
import {
  CONVERSATION_ROUTES,
  type ConversationRoute,
} from "@/modules/conversations/route-table.js";
import { CONVERSATIONS_ORGANIZATION_PREFIX } from "@/modules/conversations/routes.js";
import {
  CONVERSATIONS_PER_PAGE,
  CONVERSATIONS_PER_PAGE_MAX,
  MESSAGES_PER_PAGE,
  MESSAGES_PER_PAGE_MAX,
  conversationListQuerySchema,
  conversationMessagesQuerySchema,
  conversationParamsSchema,
  type ConversationCanSchema,
  type ConversationCountsSchema,
  type ConversationCustomerSchema,
  type ConversationDetailSchema,
  type ConversationEventSchema,
  type ConversationHolderSchema,
  type ConversationLastReplySchema,
  conversationMessageBodySchema,
  conversationReturnBodySchema,
  type ConversationMessagePageSchema,
  type ConversationMessageSentSchema,
  type ConversationReturnedSchema,
  type ConversationMessageSchema,
  type ConversationPageSchema,
  type ConversationMessageInDoubtSchema,
  type ConversationSummarySchema,
} from "@/modules/conversations/schemas.js";
import type { CONVERSATION_OWNERS } from "@/modules/conversations/waiting.js";
import { AppError } from "@/shared/errors.js";
import { guardOf, type RouteGuard } from "@/shared/route-guards.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yamlLines = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8").split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/conversations";
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (route: ConversationRoute) => `${PREFIX}${contractPath(route.path)}`;
const label = (route: Pick<ConversationRoute, "method" | "path">) =>
  `${route.method} ${route.path}`;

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
const staffOwn: Mounted[] = [];

beforeAll(async () => {
  __resetEnvCacheForTests();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  const app = await buildServer({
    onRoute(route: RouteOptions) {
      const mine = route.url.startsWith(CONVERSATIONS_ORGANIZATION_PREFIX);
      const staff = route.url.startsWith("/api/v1/staff/conversations/");
      if (!mine && !staff) return;
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const list =
        route.preHandler === undefined
          ? []
          : Array.isArray(route.preHandler)
            ? route.preHandler
            : [route.preHandler];
      for (const method of methods) {
        if (method === "HEAD" || method === "OPTIONS") continue;
        (mine ? mounted : staffOwn).push({ method, url: route.url, preHandler: list });
      }
    },
  });
  await app.close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

const reads = () => CONVERSATION_ROUTES.filter((route) => route.method === "GET");

describe("the conversations' table of routes", () => {
  it("has the four reads, each for an operator, none writing", () => {
    expect(reads().map((route) => [label(route), route.minimum, route.write])).toEqual([
      ["GET /waiting", "operator", false],
      ["GET /summary", "operator", false],
      ["GET /:id", "operator", false],
      ["GET /:id/messages", "operator", false],
    ]);
  });

  it("has the two writes, each for an operator", () => {
    const writes = CONVERSATION_ROUTES.filter((route) => route.write);
    expect(writes.map((route) => [label(route), route.minimum])).toEqual([
      ["POST /:id/messages", "operator"],
      ["POST /:id/return-to-ai", "operator"],
    ]);
  });

  it("asks the role operator on every route, and names no route twice", () => {
    for (const route of CONVERSATION_ROUTES) expect(route.minimum, label(route)).toBe("operator");
    expect(new Set(CONVERSATION_ROUTES.map(label)).size).toBe(CONVERSATION_ROUTES.length);
  });

  it("writes on every route that is not a read, and on no read", () => {
    for (const route of CONVERSATION_ROUTES) {
      expect(route.write, label(route)).toBe(route.method !== "GET");
    }
  });
});

describe("how the server mounts the table", () => {
  it("mounts every route of the table under the organization, and no other", () => {
    expect(mounted.map((route) => `${route.method} ${route.url}`).sort()).toEqual(
      CONVERSATION_ROUTES.map(
        (route) => `${route.method} ${CONVERSATIONS_ORGANIZATION_PREFIX}${route.path}`,
      ).sort(),
    );
  });

  it("guards each: the actor, no partner key, the scope, the role with the module, then the key of a write", () => {
    expect(mounted.length).toBeGreaterThanOrEqual(4);
    for (const route of mounted) {
      const guards = route.preHandler.map((fn) => guardOf(fn) ?? null);
      const expected: Array<RouteGuard | null> = [
        { kind: "organization_actor", loginOnly: false },
        null,
        { kind: "organization_scope" },
        { kind: "organization_role", minimum: "operator", module: CONVERSATIONS_MODULE },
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

  it("leaves the staff's own routes over a conversation as they are: the staff's guard alone", () => {
    expect(staffOwn.map((route) => `${route.method} ${route.url}`).sort()).toEqual([
      "GET /api/v1/staff/conversations/:id/executions",
      "POST /api/v1/staff/conversations/:id/return-to-ai",
    ]);
    for (const route of staffOwn) {
      expect(
        route.preHandler.map((fn) => guardOf(fn)?.kind ?? null),
        route.url,
      ).toEqual(["staff"]);
    }
  });
});

describe("what the reads take", () => {
  it("an id that is an id, and nothing else", () => {
    expect(conversationParamsSchema.safeParse({ id: "waiting" }).success).toBe(false);
    expect(conversationParamsSchema.safeParse({ id: "summary" }).success).toBe(false);
    expect(conversationParamsSchema.safeParse({ id: "not-an-id" }).success).toBe(false);
    expect(
      conversationParamsSchema.safeParse({ id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f10" }).success,
    ).toBe(true);
  });

  it("a page brought into range, never a refusal, and no filter", () => {
    expect([CONVERSATIONS_PER_PAGE, CONVERSATIONS_PER_PAGE_MAX]).toEqual([25, 100]);
    expect(conversationListQuerySchema.parse({})).toEqual({ page: 1, perPage: 25 });
    expect(conversationListQuerySchema.parse({ page: "3", per_page: "40" })).toEqual({
      page: 3,
      perPage: 40,
    });
    expect(conversationListQuerySchema.parse({ page: "-2", per_page: "1000" })).toEqual({
      page: 1,
      perPage: 100,
    });
    expect(conversationListQuerySchema.parse({ page: "x", per_page: ["a", "b"] })).toEqual({
      page: 1,
      perPage: 25,
    });
    // What the address may carry besides is not read: not an owner, not a search term.
    expect(conversationListQuerySchema.parse({ owner: "ai", q: "anything", why: "x" })).toEqual({
      page: 1,
      perPage: 25,
    });
  });

  it("a message to come before that is an id, and a count of messages brought into range", () => {
    const before = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21";
    expect([MESSAGES_PER_PAGE, MESSAGES_PER_PAGE_MAX]).toEqual([50, 100]);
    expect(conversationMessagesQuerySchema.parse({})).toEqual({ before: undefined, limit: 50 });
    expect(conversationMessagesQuerySchema.parse({ before, limit: "20" })).toEqual({
      before,
      limit: 20,
    });
    expect(conversationMessagesQuerySchema.parse({ limit: "0" }).limit).toBe(1);
    expect(conversationMessagesQuerySchema.parse({ limit: "5000" }).limit).toBe(100);
    expect(conversationMessagesQuerySchema.parse({ limit: "x" }).limit).toBe(50);
    expect(
      conversationMessagesQuerySchema.safeParse({ before: "what a customer wrote" }).success,
    ).toBe(false);
  });
});

describe("what the writes take", () => {
  const id = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21";
  const message = { text: "hello", client_message_id: id, last_seen_message_id: id };

  it("a message with its text as written, its name and what was seen, and nothing else", () => {
    const spaced = { ...message, text: " two\nlines " };
    // A screen that does not say what it told the person told them of nothing.
    expect(conversationMessageBodySchema.parse(spaced)).toEqual({
      ...spaced,
      unconfirmed_seen: [],
    });
    expect(
      conversationMessageBodySchema.parse({ ...message, unconfirmed_seen: [id.toUpperCase()] })
        .unconfirmed_seen,
    ).toEqual([id]);
    const takes = (body: object) => conversationMessageBodySchema.safeParse(body).success;
    expect(takes({ ...message, text: "a".repeat(4096) })).toBe(true);
    for (const wrong of [
      { ...message, text: "" },
      { ...message, text: " \n " },
      { ...message, text: "a".repeat(4097) },
      { ...message, client_message_id: "one" },
      { ...message, last_seen_message_id: undefined },
      { ...message, sender: id },
      { ...message, unconfirmed_seen: true },
      { ...message, unconfirmed_seen: ["one"] },
      { ...message, unconfirmed_seen: Array.from({ length: 201 }, () => id) },
    ]) {
      expect(takes(wrong)).toBe(false);
    }
  });

  it("one name is one name, however it was spelled", () => {
    expect(
      conversationMessageBodySchema.parse({ ...message, client_message_id: id.toUpperCase() })
        .client_message_id,
    ).toBe(id);
    expect(conversationReturnBodySchema.parse({ last_seen_message_id: id.toUpperCase() })).toEqual({
      last_seen_message_id: id,
    });
  });

  it("giving back says what was seen, and nothing else", () => {
    expect(conversationReturnBodySchema.safeParse({}).success).toBe(false);
    expect(
      conversationReturnBodySchema.safeParse({ last_seen_message_id: id, reason: "x" }).success,
    ).toBe(false);
  });
});

describe("the table against the contract", () => {
  it("is mounted under the prefix the contract declares", () => {
    expect(contractPath(CONVERSATIONS_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("declares every route of the table, with its method", () => {
    const missing = CONVERSATION_ROUTES.filter(
      (route) => operationBlock(pathOf(route), route.method) === null,
    ).map((route) => `${route.method} ${pathOf(route)}`);
    expect(missing).toEqual([]);
  });

  it("serves every route the contract declares under the prefix", () => {
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path =
        /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/conversations(\/\S*)?):$/.exec(
          line,
        )?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    expect(declared.sort()).toEqual(
      CONVERSATION_ROUTES.map((route) => `${route.method} ${pathOf(route)}`).sort(),
    );
  });

  it("answers each read with its own component, to a login, a partner's person and no key", () => {
    const component: Record<string, string> = {
      "GET /waiting": "ConversationPage",
      "GET /summary": "ConversationCounts",
      "GET /:id": "ConversationDetail",
      "GET /:id/messages": "ConversationMessagePage",
    };
    for (const route of reads()) {
      const operation = (operationBlock(pathOf(route), "GET") ?? "").replace(/\s+/g, " ");
      expect(operation, label(route)).toContain(`"200": description:`);
      expect(operation, label(route)).toContain(
        `$ref: "#/components/schemas/${component[label(route)]}"`,
      );
      expect(operation, label(route)).toContain("the organization role `operator` or above");
      expect(operation, label(route)).toContain("the `conversations` module");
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

type List = paths["/api/v1/organizations/{organization_id}/conversations/waiting"]["get"];
type Count = paths["/api/v1/organizations/{organization_id}/conversations/summary"]["get"];
type One = paths["/api/v1/organizations/{organization_id}/conversations/{id}"]["get"];
type Older = paths["/api/v1/organizations/{organization_id}/conversations/{id}/messages"]["get"];
type Send = paths["/api/v1/organizations/{organization_id}/conversations/{id}/messages"]["post"];
type Return =
  paths["/api/v1/organizations/{organization_id}/conversations/{id}/return-to-ai"]["post"];
type Body<T> = T extends { requestBody: { content: { "application/json": infer B } } } ? B : never;

/** What a list of the two areas may never carry: a text, a whole phone, anybody's own words. */
type NeverInAList =
  | "text"
  | "content_text"
  | "messages"
  | "events"
  | "phone"
  | "primary_phone"
  | "reason"
  | "handoff_reason"
  | "reason_text";

export type ConversationsContractAssertions = [
  // The answers are the contract's own formats.
  Expect<Same<Api["ConversationCustomer"], z.infer<typeof ConversationCustomerSchema>>>,
  Expect<Same<Api["ConversationMessage"], z.infer<typeof ConversationMessageSchema>>>,
  Expect<Same<Api["ConversationLastReply"], z.infer<typeof ConversationLastReplySchema>>>,
  Expect<Same<Api["ConversationSummary"], z.infer<typeof ConversationSummarySchema>>>,
  Expect<Same<Api["ConversationPage"], z.infer<typeof ConversationPageSchema>>>,
  Expect<Same<Api["ConversationCounts"], z.infer<typeof ConversationCountsSchema>>>,
  Expect<Same<Api["ConversationHolder"], z.infer<typeof ConversationHolderSchema>>>,
  Expect<Same<Api["ConversationCan"], z.infer<typeof ConversationCanSchema>>>,
  Expect<Same<Api["ConversationEvent"], z.infer<typeof ConversationEventSchema>>>,
  Expect<Same<Api["ConversationMessageInDoubt"], z.infer<typeof ConversationMessageInDoubtSchema>>>,
  Expect<Without<Api["ConversationMessageInDoubt"], "client_message_id" | "membership_id">>,
  Expect<Same<Api["ConversationDetail"], z.infer<typeof ConversationDetailSchema>>>,
  Expect<Same<Api["ConversationMessagePage"], z.infer<typeof ConversationMessagePageSchema>>>,
  // Each read answers its own.
  Expect<Same<Json<List["responses"]["200"]>, Api["ConversationPage"]>>,
  Expect<Same<Json<Count["responses"]["200"]>, Api["ConversationCounts"]>>,
  Expect<Same<Json<One["responses"]["200"]>, Api["ConversationDetail"]>>,
  Expect<Same<Json<Older["responses"]["200"]>, Api["ConversationMessagePage"]>>,
  // Each write takes and answers its own, and no answer has a text.
  Expect<Same<Body<Send>, z.input<typeof conversationMessageBodySchema>>>,
  Expect<Same<Body<Return>, z.input<typeof conversationReturnBodySchema>>>,
  Expect<Same<Json<Send["responses"]["201"]>, z.infer<typeof ConversationMessageSentSchema>>>,
  Expect<Same<Json<Return["responses"]["200"]>, z.infer<typeof ConversationReturnedSchema>>>,
  Expect<Without<z.infer<typeof ConversationMessageSentSchema>["message"], NeverInAList>>,
  // The fixed words are the rules' own.
  Expect<Equal<Api["ConversationSummary"]["why"], (typeof WAITING_REASONS)[number]>>,
  Expect<Equal<NonNullable<Api["ConversationEvent"]["why"]>, (typeof WAITING_REASONS)[number]>>,
  Expect<Equal<Api["ConversationEvent"]["kind"], (typeof CONVERSATION_EVENT_KINDS)[number]>>,
  Expect<
    Equal<
      NonNullable<Api["ConversationPermission"]["because"]>,
      (typeof CONVERSATION_PERMISSION_REASONS)[number]
    >
  >,
  Expect<Equal<Api["ConversationDetail"]["owner"], (typeof CONVERSATION_OWNERS)[number]>>,
  // A line of the list, and the counts, have no field that could hold a text or a whole phone.
  Expect<Without<Api["ConversationSummary"], NeverInAList>>,
  Expect<Without<z.infer<typeof ConversationSummarySchema>, NeverInAList>>,
  Expect<Without<Api["ConversationLastReply"], NeverInAList | "name" | "membership_id">>,
  Expect<Without<Api["ConversationCounts"], NeverInAList | "customer" | "name">>,
  Expect<Without<Api["ConversationCustomer"], "phone" | "primary_phone" | "email" | "notes">>,
  // What happened to a conversation names nobody and repeats nobody's words.
  Expect<Without<Api["ConversationEvent"], "reason" | "reason_text" | "person_name" | "actor">>,
  Expect<Without<Api["ConversationHolder"], "id" | "membership_id" | "email" | "phone">>,
  // The reads take no body.
  Expect<Equal<List["requestBody"], undefined>>,
  Expect<Equal<Count["requestBody"], undefined>>,
  Expect<Equal<One["requestBody"], undefined>>,
  Expect<Equal<Older["requestBody"], undefined>>,
];
