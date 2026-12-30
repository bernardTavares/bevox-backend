/**
 * Unit test — the door of the two areas that show a conversation
 * (`src/modules/conversations/person-routes.ts`): how a table of routes is
 * mounted behind it, who it refuses, and what a handler receives.
 *
 * What it holds:
 *
 *  - every route of a table gets the same guards in the same order: the
 *    actor, the person guard, the scope, the role with the table's module
 *    and the route's minimum and, only on a write, the idempotency guard;
 *  - the person guard refuses a partner key, and only a key;
 *  - no route logs its address with the query string;
 *  - a handler receives the organization the scope guard set, what the
 *    request carried and a caller built from what the guards left, and is
 *    never run for a partner key, however the table is mounted;
 *  - the approvals and the conversations are mounted by this one door, each
 *    with its own module, and the conversations' rules ask the same roles.
 *
 * No server and no database: the application is a plain object that keeps
 * what is mounted on it, and a request is a plain object with what the guards
 * leave on one.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";

import { APPROVALS_MODULE, requirePerson as approvalsGuard } from "@/modules/approvals/policy.js";
import {
  organizationApprovalsCaller,
  requestWithoutQuery as approvalsSerializer,
} from "@/modules/approvals/routes.js";
import {
  mountPersonRoutes,
  personCaller,
  requestWithoutQuery,
  requirePerson,
  type PersonRoute,
  type PersonRouteContext,
} from "@/modules/conversations/person-routes.js";
import {
  CONVERSATIONS_MINIMUM,
  CONVERSATIONS_MODULE,
  requireConversationsMinimum,
} from "@/modules/conversations/policy.js";
import { AppError } from "@/shared/errors.js";

const ORG = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e00";
const MEMBERSHIP = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e01";
const PARTNER = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e02";
const PERSON = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e03";

type Role = "professional_viewer" | "operator" | "admin" | "owner";
const modulesOf = (...names: string[]) => names.map((module) => ({ module, hidden: [] }));

function loginRequest(role: Role, modules: string[]): FastifyRequest {
  return {
    organizationId: ORG,
    params: { id: "an-id" },
    query: { page: "2" },
    body: { any: "body" },
    orgActor: { kind: "bevox_user", organization_id: ORG, role, actor_id: MEMBERSHIP },
    orgRole: role,
    loginAccess: {
      organization_id: ORG,
      role,
      status: "active",
      profile_role: role,
      profile_modules: modulesOf(...modules),
      adjustments: {},
    },
  } as unknown as FastifyRequest;
}

function personRequest(role: Role, stored: string[], asked: string[]): FastifyRequest {
  return {
    organizationId: ORG,
    orgActor: {
      kind: "partner_person",
      organization_id: ORG,
      role,
      actor_id: PERSON,
      partner_id: PARTNER,
      modules: asked,
    },
    orgRole: role,
    partnerPersonAccess: {
      organization_id: ORG,
      access: {
        membership_id: MEMBERSHIP,
        status: "active",
        profile: { role, modules: modulesOf(...stored) },
        adjustments: {},
      },
    },
  } as unknown as FastifyRequest;
}

function keyRequest(): FastifyRequest {
  return {
    organizationId: ORG,
    orgActor: {
      kind: "partner",
      organization_id: ORG,
      role: "",
      actor_id: PARTNER,
      partner_id: PARTNER,
      credential_prefix: "bvx_test",
    },
    orgRole: "partner",
  } as unknown as FastifyRequest;
}

function refusal(work: () => unknown): { code: string; details: unknown } {
  try {
    work();
  } catch (err) {
    if (err instanceof AppError) return { code: err.code, details: err.details };
    throw err;
  }
  throw new Error("expected a refusal");
}

interface Mounted {
  method: string;
  url: string;
  preHandler: unknown[];
  logSerializers?: { req?: unknown };
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/** An application that keeps what is mounted on it, with guards that say what they are. */
function fakeApp() {
  const mounted: Mounted[] = [];
  const guard = (name: string, asks?: unknown) =>
    Object.assign(async () => undefined, { name_: name, asks });
  const app = {
    requireOrganizationActor: () => guard("actor"),
    requireOrganizationScope: () => guard("scope"),
    requireIdempotency: () => guard("idempotency"),
    requireOrganizationRole: (asks: unknown) => guard("role", asks),
    route: (options: Mounted) => {
      mounted.push(options);
    },
  };
  return { app: app as unknown as FastifyInstance, mounted };
}

const nameOf = (fn: unknown) => (fn as { name_?: string }).name_ ?? "person";
const asksOf = (fn: unknown) => (fn as { asks?: unknown }).asks;

/** A reply that keeps what was answered. */
function fakeReply() {
  const sent: { status?: number; body?: unknown } = {};
  const reply = {
    status(code: number) {
      sent.status = code;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, sent };
}

const TABLE: readonly PersonRoute[] = [
  {
    method: "GET",
    path: "/waiting",
    minimum: "operator",
    write: false,
    handle: async () => ({ status: 200, body: { read: true } }),
  },
  {
    method: "POST",
    path: "/:id/messages",
    minimum: "admin",
    write: true,
    handle: async () => ({ status: 201, body: { written: true } }),
  },
];

describe("how a table is mounted behind the door", () => {
  it("gives every route the same guards in the same order, and the key of a write last", () => {
    const { app, mounted } = fakeApp();
    mountPersonRoutes(app, { prefix: "/prefix", module: "any_module", routes: TABLE });

    expect(mounted.map((route) => [route.method, route.url])).toEqual([
      ["GET", "/prefix/waiting"],
      ["POST", "/prefix/:id/messages"],
    ]);
    expect(mounted[0]!.preHandler.map(nameOf)).toEqual(["actor", "person", "scope", "role"]);
    expect(mounted[1]!.preHandler.map(nameOf)).toEqual([
      "actor",
      "person",
      "scope",
      "role",
      "idempotency",
    ]);
  });

  it("asks the role guard for the table's module and each route's own minimum", () => {
    const { app, mounted } = fakeApp();
    mountPersonRoutes(app, { prefix: "/prefix", module: "any_module", routes: TABLE });
    expect(mounted.map((route) => asksOf(route.preHandler[3]))).toEqual([
      { minimum: "operator", module: "any_module" },
      { minimum: "admin", module: "any_module" },
    ]);
  });

  it("refuses a partner key in the second guard, and nobody else", async () => {
    const { app, mounted } = fakeApp();
    mountPersonRoutes(app, { prefix: "/prefix", module: "any_module", routes: TABLE });
    for (const route of mounted) {
      const person = route.preHandler[1] as (req: FastifyRequest) => Promise<void>;
      await expect(person(keyRequest())).rejects.toMatchObject({
        code: "FORBIDDEN",
        details: { reason: "person_required" },
      });
      await expect(person(loginRequest("operator", []))).resolves.toBeUndefined();
      await expect(person(personRequest("operator", [], []))).resolves.toBeUndefined();
    }
  });

  it("logs no address with its query string", () => {
    const { app, mounted } = fakeApp();
    mountPersonRoutes(app, { prefix: "/prefix", module: "any_module", routes: TABLE });
    for (const route of mounted) expect(route.logSerializers?.req).toBe(requestWithoutQuery);

    const logged = requestWithoutQuery({
      method: "GET",
      url: "/prefix/waiting?q=what%20a%20customer%20wrote&page=2",
      host: "localhost",
      ip: "127.0.0.1",
    } as unknown as FastifyRequest);
    expect(logged).toEqual({
      method: "GET",
      url: "/prefix/waiting",
      host: "localhost",
      remoteAddress: "127.0.0.1",
    });
    expect(JSON.stringify(logged)).not.toContain("customer");
  });

  it("hands a handler the organization of the scope, what the request carried and the caller", async () => {
    const { app, mounted } = fakeApp();
    const seen: PersonRouteContext[] = [];
    mountPersonRoutes(app, {
      prefix: "/prefix",
      module: CONVERSATIONS_MODULE,
      routes: [
        {
          ...TABLE[1]!,
          handle: async (ctx) => {
            seen.push(ctx);
            return { status: 201, body: { written: true } };
          },
        },
      ],
    });
    const { reply, sent } = fakeReply();
    await mounted[0]!.handler(loginRequest("admin", ["conversations"]), reply);

    expect(sent).toEqual({ status: 201, body: { written: true } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      organizationId: ORG,
      params: { id: "an-id" },
      query: { page: "2" },
      body: { any: "body" },
    });
    expect(seen[0]!.caller.author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(seen[0]!.caller.hasModule("conversations")).toBe(true);
    expect(seen[0]!.caller.hasModule("approvals")).toBe(false);
  });

  it("never runs a handler for a partner key, even with the person guard taken out", async () => {
    const { app, mounted } = fakeApp();
    let ran = 0;
    mountPersonRoutes(app, {
      prefix: "/prefix",
      module: CONVERSATIONS_MODULE,
      routes: [
        {
          ...TABLE[0]!,
          handle: async () => {
            ran += 1;
            return { status: 200, body: {} };
          },
        },
      ],
    });
    const { reply, sent } = fakeReply();
    await expect(mounted[0]!.handler(keyRequest(), reply)).rejects.toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "person_required" },
    });
    expect(ran).toBe(0);
    expect(sent).toEqual({});
  });

  it("runs no handler without the organization the scope guard sets", async () => {
    const { app, mounted } = fakeApp();
    mountPersonRoutes(app, { prefix: "/prefix", module: "any_module", routes: TABLE });
    const request = { ...loginRequest("operator", []), organizationId: undefined };
    const { reply } = fakeReply();
    await expect(
      mounted[0]!.handler(request as unknown as FastifyRequest, reply),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});

describe("the caller the door builds", () => {
  it("is a login's membership or a partner's person, never a key", () => {
    expect(personCaller(loginRequest("operator", []), "any").author).toEqual({
      kind: "user",
      userId: MEMBERSHIP,
    });
    expect(personCaller(personRequest("operator", [], []), "any").author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PERSON,
    });
    expect(refusal(() => personCaller(keyRequest(), "any"))).toEqual({
      code: "FORBIDDEN",
      details: { reason: "person_required" },
    });
  });

  it("has, for a partner's person, only the modules stored and asked", () => {
    const caller = personCaller(
      personRequest("operator", ["approvals", "conversations"], ["conversations", "agenda"]),
      "any",
    );
    expect([
      caller.hasModule("conversations"),
      caller.hasModule("approvals"),
      caller.hasModule("agenda"),
    ]).toEqual([true, false, false]);
  });

  it("refuses a request no guard has been through", () => {
    expect(refusal(() => personCaller({} as FastifyRequest, "any")).code).toBe("UNAUTHENTICATED");
  });
});

describe("one door for both areas", () => {
  it("is the approvals' own guard, serializer and caller", () => {
    expect(approvalsGuard).toBe(requirePerson);
    expect(approvalsSerializer).toBe(requestWithoutQuery);
    const request = loginRequest("admin", ["approvals"]);
    const mine = personCaller(request, CONVERSATIONS_MODULE);
    const theirs = organizationApprovalsCaller(request);
    expect(theirs.author).toEqual(mine.author);
    expect([theirs.atLeast("admin"), theirs.hasModule("approvals")]).toEqual([
      mine.atLeast("admin"),
      mine.hasModule("approvals"),
    ]);
  });

  it("gives each area its own module", () => {
    expect([APPROVALS_MODULE, CONVERSATIONS_MODULE]).toEqual(["approvals", "conversations"]);
  });
});

describe("the conversations' minimums", () => {
  it("are read and written by an operator", () => {
    expect(CONVERSATIONS_MINIMUM).toEqual({ read: "operator", write: "operator" });
  });

  it("are refused to the professional's role, with the role it needs", () => {
    const reach = (role: Role) => {
      const caller = personCaller(loginRequest(role, ["conversations"]), CONVERSATIONS_MODULE);
      return (["read", "write"] as const).map((what) => {
        try {
          requireConversationsMinimum(caller, what);
          return "allowed";
        } catch (err) {
          return err instanceof AppError ? err.details : err;
        }
      });
    };
    expect(reach("professional_viewer")).toEqual([
      { required_role: "operator" },
      { required_role: "operator" },
    ]);
    for (const role of ["operator", "admin", "owner"] as const) {
      expect(reach(role), role).toEqual(["allowed", "allowed"]);
    }
  });
});
