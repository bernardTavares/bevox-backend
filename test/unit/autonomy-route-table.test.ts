/**
 * Unit — the route table of how an organization's AI works
 * (src/modules/autonomy/route-table.ts), its formats (schemas.ts) and its
 * mount (routes.ts):
 *
 *  - the two routes, each once, both asking `admin`; the read does not write
 *    and the change does;
 *  - the mount: both routes behind the actor guard, the scope guard and the
 *    role guard with `admin` and the module `autonomy`, in that order, the
 *    change behind the idempotency guard after them, and both logged without
 *    a query string; the caller of each kind of actor;
 *  - what each `handle` does: the body parsed with the module's schema (a bad
 *    one throws the Zod error the error handler turns into a 400, before the
 *    service runs), the service called with the caller, the answer built
 *    field by field;
 *  - the body: closed, its bounds, the revision and at least one thing to
 *    change, and no refusal that repeats what the caller wrote;
 *  - the answer: the declared fields and nothing else, whatever the row holds.
 *
 * The service is replaced here; the real one runs in the integration test.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  getAutonomy: vi.fn(),
  changeAutonomy: vi.fn(),
}));
vi.mock("@/modules/autonomy/service.js", () => svc);

import {
  AUTONOMY_MINIMUM,
  AUTONOMY_MODULE,
  type AutonomyCaller,
} from "@/modules/autonomy/policy.js";
import type { AutonomyProfileRow } from "@/modules/autonomy/repository.js";
import {
  AUTONOMY_ROUTES,
  type AutonomyRoute,
  type AutonomyRouteContext,
} from "@/modules/autonomy/route-table.js";
import {
  AUTONOMY_ORGANIZATION_PREFIX,
  autonomyRoutes,
  organizationAutonomyCaller,
  requestWithoutQuery,
} from "@/modules/autonomy/routes.js";
import {
  AUTONOMY_REASON_MAX,
  autonomyPatchSchema,
  toAutonomy,
} from "@/modules/autonomy/schemas.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const PROFILE = "00000000-0000-7000-8000-0000000000b1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const CHANNEL = "00000000-0000-7000-8000-0000000000f1";
const REASON = "Synthetic reason Quartz: the owner asked";

const CALLER: AutonomyCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
};

function row(over: Partial<AutonomyProfileRow> = {}): AutonomyProfileRow {
  return {
    id: PROFILE,
    organization_id: ORG,
    current_mode: "copilot",
    allowed_actions_json: null,
    required_approvals_json: { "create-refund": "staff" },
    confidence_thresholds_json: null,
    readiness_score: null,
    revision: 3,
    ...over,
  };
}

const ANSWER = {
  id: PROFILE,
  organization_id: ORG,
  current_mode: "copilot",
  revision: 3,
  channel_overrides: [{ channel_connection_id: CHANNEL, mode: "manual_assisted" }],
  allowed_actions_json: null,
  required_approvals_json: { "create-refund": "staff" },
  confidence_thresholds_json: null,
  readiness_score: null,
};
const OVERRIDES = [{ channel_connection_id: CHANNEL, mode: "manual_assisted" as const }];

const label = (r: AutonomyRoute) => `${r.method} ${r.path}`;
const route = (method: "GET" | "PATCH") => {
  const found = AUTONOMY_ROUTES.find((r) => r.method === method);
  if (!found) throw new Error(`no route ${method}`);
  return found;
};
const ctx = (over: Partial<AutonomyRouteContext> = {}): AutonomyRouteContext => ({
  organizationId: ORG,
  body: undefined,
  caller: CALLER,
  ...over,
});

/** The messages and paths of a body's refusal. */
function refusalOf(body: unknown): string {
  const result = autonomyPatchSchema.safeParse(body);
  if (result.success) throw new Error("expected a refusal");
  return JSON.stringify(result.error.issues.map((issue) => [issue.path, issue.message]));
}

beforeEach(() => {
  svc.getAutonomy.mockReset();
  svc.changeAutonomy.mockReset();
});

describe("the table", () => {
  it("has the two routes, each once, with the minimum the rules give", () => {
    expect(AUTONOMY_ROUTES.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["GET", "", "admin", false],
      ["PATCH", "", "admin", true],
    ]);
    expect(Object.isFrozen(AUTONOMY_ROUTES)).toBe(true);
    expect(AUTONOMY_MODULE).toBe("autonomy");
    expect(route("GET").minimum).toBe(AUTONOMY_MINIMUM.read);
    expect(route("PATCH").minimum).toBe(AUTONOMY_MINIMUM.change);
  });
});

describe("the mount", () => {
  interface Mounted {
    method: string;
    url: string;
    preHandler: unknown[];
    logSerializers?: { req?: unknown };
  }

  async function mount() {
    const actorGuard = () => undefined;
    const scopeGuard = () => undefined;
    const idempotencyGuard = () => undefined;
    const mounted: Mounted[] = [];
    const app = {
      requireOrganizationActor: vi.fn(() => actorGuard),
      requireOrganizationScope: vi.fn(() => scopeGuard),
      requireIdempotency: vi.fn(() => idempotencyGuard),
      // The older guard: no route of the module may ask for it.
      requireClerkAuth: vi.fn(() => () => undefined),
      // The role guard of a route, standing for what it was asked.
      requireOrganizationRole: vi.fn((requirement: unknown) => ({ role: requirement })),
      route: vi.fn((definition: Mounted) => void mounted.push(definition)),
      get: vi.fn(),
      patch: vi.fn(),
      post: vi.fn(),
    };
    await autonomyRoutes(app as unknown as FastifyInstance, {});
    return { app, mounted, actorGuard, scopeGuard, idempotencyGuard };
  }

  it("puts both routes behind the actor, the scope and the role guard, in that order", async () => {
    const { app, mounted, actorGuard, scopeGuard, idempotencyGuard } = await mount();
    expect(AUTONOMY_ORGANIZATION_PREFIX).toBe("/api/v1/organizations/:organization_id/autonomy");
    expect(mounted.map((m) => `${m.method} ${m.url}`)).toEqual([
      `GET ${AUTONOMY_ORGANIZATION_PREFIX}`,
      `PATCH ${AUTONOMY_ORGANIZATION_PREFIX}`,
    ]);
    // Every kind of caller is taken: the guard is asked for nothing narrower.
    expect(app.requireOrganizationActor).toHaveBeenCalledWith();
    mounted.forEach((m, index) => {
      const r = AUTONOMY_ROUTES[index]!;
      expect(m.preHandler[0], label(r)).toBe(actorGuard);
      expect(m.preHandler[1], label(r)).toBe(scopeGuard);
      expect(m.preHandler[2], label(r)).toEqual({ role: { minimum: "admin", module: "autonomy" } });
      // The change: the idempotency guard last, so a caller refused by its
      // role never gets a stored answer. The read: nothing after the role.
      expect(m.preHandler.slice(3), label(r)).toEqual(r.write ? [idempotencyGuard] : []);
    });
  });

  it("mounts nothing else, and never asks for the guard that takes any active member", async () => {
    const { app, mounted } = await mount();
    expect(mounted).toHaveLength(2);
    expect(app.requireClerkAuth).not.toHaveBeenCalled();
    for (const direct of [app.get, app.patch, app.post]) expect(direct).not.toHaveBeenCalled();
    expect(app.requireOrganizationRole).toHaveBeenCalledTimes(2);
  });

  it("logs neither route with its query string", async () => {
    const { mounted } = await mount();
    for (const m of mounted) expect(m.logSerializers?.req, m.url).toBe(requestWithoutQuery);
    const logged = requestWithoutQuery({
      method: "PATCH",
      url: `/api/v1/organizations/${ORG}/autonomy?reason=Quartz&x=1`,
      host: "api.example.com",
      ip: "192.0.2.1",
    } as unknown as FastifyRequest);
    expect(logged).toEqual({
      method: "PATCH",
      url: `/api/v1/organizations/${ORG}/autonomy`,
      host: "api.example.com",
      remoteAddress: "192.0.2.1",
    });
    expect(JSON.stringify(logged)).not.toContain("Quartz");
  });

  it("builds the caller of a login from the role the guard read, with its membership as author", () => {
    const login = (role: "professional_viewer" | "operator" | "admin" | "owner") =>
      organizationAutonomyCaller(
        // The token's own role says nothing here.
        { kind: "bevox_user", organization_id: ORG, role: "owner", actor_id: MEMBERSHIP },
        role,
      );
    expect(login("admin").author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(login("admin").atLeast("admin")).toBe(true);
    expect(login("owner").atLeast("admin")).toBe(true);
    expect(login("operator").atLeast("admin")).toBe(false);
    expect(login("professional_viewer").atLeast("admin")).toBe(false);
  });

  it("builds the caller of a partner's person and of a partner key", () => {
    const person = organizationAutonomyCaller(
      {
        kind: "partner_person",
        organization_id: ORG,
        role: "owner",
        actor_id: PARTNER_PERSON,
        partner_id: PARTNER,
        modules: ["autonomy"],
      },
      "operator",
    );
    expect(person.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PARTNER_PERSON,
    });
    // The role the guard crossed, not the one the token asks.
    expect(person.atLeast("admin")).toBe(false);

    const key = organizationAutonomyCaller(
      {
        kind: "partner",
        organization_id: ORG,
        role: "",
        actor_id: PARTNER,
        partner_id: PARTNER,
        credential_prefix: "bvxp_test",
      },
      "partner",
    );
    expect(key.author).toEqual({
      kind: "partner",
      partnerId: PARTNER,
      credentialPrefix: "bvxp_test",
    });
    expect(key.atLeast("admin")).toBe(true);
  });

  it("refuses to build a caller the guards did not establish", () => {
    const refused = (build: () => unknown) => {
      try {
        build();
      } catch (err) {
        return err as AppError;
      }
      throw new Error("expected a refusal");
    };
    expect(refused(() => organizationAutonomyCaller(undefined, "admin")).code).toBe(
      "UNAUTHENTICATED",
    );
    expect(
      refused(() =>
        organizationAutonomyCaller(
          { kind: "bevox_user", organization_id: ORG, role: "owner", actor_id: MEMBERSHIP },
          undefined,
        ),
      ).code,
    ).toBe("UNAUTHENTICATED");
    for (const actor of [
      { kind: "bevox_user", organization_id: ORG, role: "owner", actor_id: null },
      { kind: "partner", organization_id: ORG, role: "", actor_id: PARTNER, partner_id: PARTNER },
      { kind: "partner_person", organization_id: ORG, role: "admin", actor_id: null },
    ] as const) {
      expect(refused(() => organizationAutonomyCaller(actor, "admin")).code, actor.kind).toBe(
        "INTERNAL",
      );
    }
  });
});

describe("what each route does", () => {
  it("the read asks the service with the caller and answers field by field", async () => {
    svc.getAutonomy.mockResolvedValue({ profile: row(), channelOverrides: OVERRIDES });
    expect(await route("GET").handle(ctx())).toEqual({ status: 200, body: ANSWER });
    expect(svc.getAutonomy).toHaveBeenCalledExactlyOnceWith(ORG, CALLER);
  });

  it("the change parses the body, asks the service and answers the same format", async () => {
    svc.changeAutonomy.mockResolvedValue({
      profile: row({ current_mode: "autonomous_supervised", revision: 4 }),
      channelOverrides: [],
    });
    const body = {
      base_revision: 3,
      current_mode: "autonomous_supervised",
      reason: `  ${REASON} `,
    };
    expect(await route("PATCH").handle(ctx({ body }))).toEqual({
      status: 200,
      body: {
        ...ANSWER,
        current_mode: "autonomous_supervised",
        revision: 4,
        channel_overrides: [],
      },
    });
    // The reason reaches the service trimmed.
    expect(svc.changeAutonomy).toHaveBeenCalledExactlyOnceWith(
      ORG,
      { base_revision: 3, current_mode: "autonomous_supervised", reason: REASON },
      CALLER,
    );
  });

  it("a body out of its format throws before the service runs", async () => {
    for (const body of [
      undefined,
      null,
      {},
      { current_mode: "copilot", reason: REASON },
      { base_revision: 3 },
      { base_revision: 3, reason: REASON },
      { base_revision: 3, current_mode: "copilot", organization_id: ORG },
    ]) {
      await expect(
        route("PATCH").handle(ctx({ body })),
        JSON.stringify(body),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(svc.changeAutonomy).not.toHaveBeenCalled();
  });
});

describe("the body of a change", () => {
  it("takes the revision with the mode, with a stored object, or with both", () => {
    for (const body of [
      { base_revision: 1, current_mode: "manual_assisted" },
      { base_revision: 1, current_mode: "copilot", reason: REASON },
      { base_revision: 2, allowed_actions_json: {} },
      { base_revision: 2, required_approvals_json: { "create-refund": "staff" } },
      { base_revision: 2, confidence_thresholds_json: { nested: { deep: [1, "a", null] } } },
      {
        base_revision: 9,
        current_mode: "autonomous_supervised",
        reason: REASON,
        allowed_actions_json: { a: true },
      },
    ]) {
      expect(autonomyPatchSchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
    }
  });

  it("asks the revision the caller read, a whole number from 1", () => {
    for (const base_revision of [undefined, null, 0, -1, 1.5, "1", Number.NaN]) {
      expect(
        autonomyPatchSchema.safeParse({ base_revision, current_mode: "copilot" }).success,
        String(base_revision),
      ).toBe(false);
    }
  });

  it("refuses a body that sends nothing to change: the revision alone, or with only a reason", () => {
    expect(refusalOf({ base_revision: 1 })).toContain(
      "send current_mode or one of the stored objects",
    );
    expect(refusalOf({ base_revision: 1, reason: REASON })).toContain(
      "send current_mode or one of the stored objects",
    );
  });

  it("takes only the three modes", () => {
    for (const current_mode of ["autonomous", "COPILOT", "", null, 1, "fully_autonomous"]) {
      expect(
        autonomyPatchSchema.safeParse({ base_revision: 1, current_mode }).success,
        String(current_mode),
      ).toBe(false);
    }
  });

  it("trims a reason, refuses a blank one and one over its bound", () => {
    expect(AUTONOMY_REASON_MAX).toBe(500);
    const parsed = (reason: unknown) =>
      autonomyPatchSchema.safeParse({ base_revision: 1, current_mode: "copilot", reason });
    expect(parsed("  why  ").data?.reason).toBe("why");
    expect(parsed("x".repeat(500)).success).toBe(true);
    // Trimmed before its bound is counted.
    expect(parsed(`  ${"x".repeat(500)}  `).success).toBe(true);
    for (const reason of ["", "   ", "\n\t", "x".repeat(501), 5, null, ["why"]]) {
      expect(parsed(reason).success, JSON.stringify(reason)).toBe(false);
    }
  });

  it("takes a stored object only as an object", () => {
    for (const field of [
      "allowed_actions_json",
      "required_approvals_json",
      "confidence_thresholds_json",
    ]) {
      for (const value of [null, [], ["a"], "text", 3, true]) {
        expect(
          autonomyPatchSchema.safeParse({ base_revision: 1, [field]: value }).success,
          `${field} ${JSON.stringify(value)}`,
        ).toBe(false);
      }
    }
  });

  it("is closed, and no refusal repeats a key, a reason or a value the caller wrote", () => {
    const written = [
      "Quartz",
      "synthetic-key-onyx",
      "synthetic-value-jade",
      "fully_autonomous",
      "x".repeat(40),
    ];
    for (const body of [
      { base_revision: 1, current_mode: "copilot", "synthetic-key-onyx": "synthetic-value-jade" },
      { base_revision: 1, current_mode: "fully_autonomous", reason: REASON },
      { base_revision: 1, current_mode: "copilot", reason: `Quartz ${"x".repeat(600)}` },
      { base_revision: "synthetic-value-jade", current_mode: "copilot", reason: REASON },
      { base_revision: 1, allowed_actions_json: "synthetic-value-jade", reason: REASON },
      { base_revision: 1, allowed_actions_json: ["synthetic-value-jade"] },
      { base_revision: 1, reason: REASON },
    ]) {
      const refusal = refusalOf(body);
      for (const text of written) expect(refusal, JSON.stringify(body)).not.toContain(text);
    }
    expect(
      refusalOf({ base_revision: 1, current_mode: "copilot", "synthetic-key-onyx": 1 }),
    ).toContain("Unrecognized key");
  });
});

describe("the answer", () => {
  it("has the declared fields and nothing else, whatever the row and the channels hold", () => {
    const wideRow = { ...row(), created_at: "2026-01-02", clerk_user_id: "user_synthetic" };
    const wideOverrides = [{ ...OVERRIDES[0]!, routing_config_json: { webhook_secret_ref: "X" } }];
    const answer = toAutonomy(wideRow, wideOverrides);
    expect(answer).toEqual(ANSWER);
    expect(Object.keys(answer)).toEqual([
      "id",
      "organization_id",
      "current_mode",
      "revision",
      "channel_overrides",
      "allowed_actions_json",
      "required_approvals_json",
      "confidence_thresholds_json",
      "readiness_score",
    ]);
    expect(Object.keys(answer.channel_overrides[0]!)).toEqual(["channel_connection_id", "mode"]);
  });

  it("is a server fault for a row out of its shape, with nothing of the row in the error", () => {
    for (const bad of [
      row({ revision: 0 }),
      row({ current_mode: "fully_autonomous" as never }),
      row({ allowed_actions_json: ["synthetic-value-jade"] as never }),
    ]) {
      let thrown: unknown;
      try {
        toAutonomy(bad, OVERRIDES);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({ code: "INTERNAL" });
      expect((thrown as AppError).message).not.toContain("jade");
      expect((thrown as AppError).cause).toBeUndefined();
    }
    expect(() =>
      toAutonomy(row(), [{ channel_connection_id: CHANNEL, mode: "other" as never }]),
    ).toThrow(AppError);
  });
});
