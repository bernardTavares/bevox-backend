/**
 * Unit — the services' route table (src/modules/services/route-table.ts), its
 * formats (schemas.ts) and its mount (routes.ts):
 *
 *  - the six routes, each once, with the minimum the rules give it: the
 *    three reads ask `operator`, the three writes `admin`;
 *  - the mount: every route behind the actor guard, the scope guard and the
 *    role guard with its minimum and the module `services`, in that order,
 *    and every write behind the idempotency guard after them; the caller of
 *    each kind of actor;
 *  - what each `handle` does with its params, query and body: parsed with the
 *    module's schemas (a bad one throws the Zod error the error handler turns
 *    into a 400, before the service runs), the service called with the
 *    caller, the answer built field by field by the `to*` builder;
 *  - the bodies: closed, their bounds, the price in cents or as the older
 *    decimal and never both, a change with its revision and at least one
 *    field;
 *  - the answers: the price in cents and the decimal derived from it, and
 *    never a professional's e-mail or phone.
 *
 * The service is replaced here; the real one runs in the integration test.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listServices: vi.fn(),
  getService: vi.fn(),
  createService: vi.fn(),
  updateService: vi.fn(),
  deactivateService: vi.fn(),
  listServiceProfessionals: vi.fn(),
}));
vi.mock("@/modules/services/service.js", () => svc);

import { SERVICES_MINIMUM, type ServicesCaller } from "@/modules/services/policy.js";
import type { ServiceProfessionalRow, ServiceRow } from "@/modules/services/repository.js";
import {
  SERVICE_ROUTES,
  SERVICES_MODULE,
  type ServiceRoute,
  type ServiceRouteContext,
} from "@/modules/services/route-table.js";
import {
  organizationServicesCaller,
  SERVICES_ORGANIZATION_PREFIX,
  servicesRoutes,
} from "@/modules/services/routes.js";
import {
  priceCentsOf,
  serviceCreateSchema,
  serviceListQuerySchema,
  servicePatchSchema,
  toService,
  toServiceDeactivated,
  toServiceList,
  toServiceProfessionalList,
} from "@/modules/services/schemas.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const SERVICE = "00000000-0000-7000-8000-0000000000b1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000f1";

const CALLER: ServicesCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
};

function row(over: Partial<ServiceRow> = {}): ServiceRow {
  return {
    id: SERVICE,
    organization_id: ORG,
    name: "Example service",
    category: null,
    description: null,
    duration_minutes: 45,
    price_amount: "90.00",
    currency: "BRL",
    max_concurrent: 1,
    requires_prepayment: false,
    requires_human_approval: false,
    is_active: true,
    revision: 3,
    ...over,
  };
}

const label = (r: ServiceRoute) => `${r.method} ${r.path}`;
const route = (name: string) => {
  const found = SERVICE_ROUTES.find((r) => label(r) === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const ctx = (over: Partial<ServiceRouteContext> = {}): ServiceRouteContext => ({
  organizationId: ORG,
  params: {},
  query: {},
  body: undefined,
  caller: CALLER,
  ...over,
});

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
});

describe("the table", () => {
  it("has the six routes, each once, with the minimum the rules give", () => {
    expect(SERVICE_ROUTES.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["GET", "", "operator", false],
      ["POST", "", "admin", true],
      ["GET", "/:id", "operator", false],
      ["PATCH", "/:id", "admin", true],
      ["DELETE", "/:id", "admin", true],
      ["GET", "/:id/professionals", "operator", false],
    ]);
    expect(new Set(SERVICE_ROUTES.map(label)).size).toBe(6);
    expect(Object.isFrozen(SERVICE_ROUTES)).toBe(true);
    expect(SERVICES_MODULE).toBe("services");
    for (const r of SERVICE_ROUTES) {
      expect(r.write, label(r)).toBe(r.method !== "GET");
      expect(r.minimum, label(r)).toBe(
        r.method === "GET"
          ? SERVICES_MINIMUM.read
          : r.method === "POST"
            ? SERVICES_MINIMUM.create
            : r.method === "PATCH"
              ? SERVICES_MINIMUM.update
              : SERVICES_MINIMUM.deactivate,
      );
    }
  });
});

describe("the mount", () => {
  interface Mounted {
    method: string;
    url: string;
    preHandler: unknown[];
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
      // The role guard of a route, standing for what it was asked.
      requireOrganizationRole: vi.fn((requirement: unknown) => ({ role: requirement })),
      route: vi.fn((definition: Mounted) => void mounted.push(definition)),
    };
    await servicesRoutes(app as unknown as FastifyInstance, {});
    return { app, mounted, actorGuard, scopeGuard, idempotencyGuard };
  }

  it("puts every route behind the actor, the scope and the role guard, in that order", async () => {
    const { app, mounted, actorGuard, scopeGuard, idempotencyGuard } = await mount();
    expect(SERVICES_ORGANIZATION_PREFIX).toBe("/api/v1/organizations/:organization_id/services");
    expect(mounted.map((m) => `${m.method} ${m.url}`)).toEqual(
      SERVICE_ROUTES.map((r) => `${r.method} ${SERVICES_ORGANIZATION_PREFIX}${r.path}`),
    );
    // Every kind of caller is taken: the guard is asked for nothing narrower.
    expect(app.requireOrganizationActor).toHaveBeenCalledWith();
    mounted.forEach((m, index) => {
      const r = SERVICE_ROUTES[index]!;
      expect(m.preHandler[0], label(r)).toBe(actorGuard);
      expect(m.preHandler[1], label(r)).toBe(scopeGuard);
      expect(m.preHandler[2], label(r)).toEqual({
        role: { minimum: r.minimum, module: "services" },
      });
      // A write: the idempotency guard last, so a caller refused by its role
      // never gets a stored answer. A read: nothing after the role.
      expect(m.preHandler.slice(3), label(r)).toEqual(r.write ? [idempotencyGuard] : []);
    });
  });

  it("builds the caller of a login from the role the guard read", () => {
    const login = (role: "professional_viewer" | "operator" | "admin" | "owner") =>
      organizationServicesCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
        role,
      );
    expect(login("admin").author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(login("operator").atLeast("operator")).toBe(true);
    expect(login("operator").atLeast("admin")).toBe(false);
    expect(login("admin").atLeast("admin")).toBe(true);
    expect(login("owner").atLeast("admin")).toBe(true);
    expect(login("professional_viewer").atLeast("operator")).toBe(false);
  });

  it("builds the caller of a partner's person and of a partner key", () => {
    const person = organizationServicesCaller(
      {
        kind: "partner_person",
        organization_id: ORG,
        role: "owner",
        actor_id: PARTNER_PERSON,
        partner_id: PARTNER,
        modules: ["services"],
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

    const key = organizationServicesCaller(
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

  it("builds no caller without what the guards set", () => {
    expect(() => organizationServicesCaller(undefined, "admin")).toThrow(AppError);
    expect(() =>
      organizationServicesCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
        undefined,
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationServicesCaller(
        { kind: "partner", organization_id: ORG, role: "", actor_id: PARTNER },
        "partner",
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationServicesCaller(
        { kind: "partner_person", organization_id: ORG, role: "admin", actor_id: null },
        "admin",
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationServicesCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: null },
        "admin",
      ),
    ).toThrow(AppError);
  });

  it("the handler hands the request's parts to the route and sends its answer", async () => {
    const { mounted } = await mount();
    svc.getService.mockResolvedValue(row());
    const definition = mounted[2] as unknown as {
      handler(req: FastifyRequest, reply: unknown): Promise<unknown>;
    };
    const sent: Array<{ status: number; body: unknown }> = [];
    const reply = {
      status: (status: number) => ({ send: (body: unknown) => sent.push({ status, body }) }),
    };
    const req = {
      organizationId: ORG,
      params: { organization_id: ORG, id: SERVICE },
      query: {},
      body: undefined,
      orgActor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
      orgRole: "operator",
    } as unknown as FastifyRequest;
    await definition.handler(req, reply);
    expect(sent).toEqual([{ status: 200, body: toService(row()) }]);
    expect(svc.getService).toHaveBeenCalledWith(ORG, SERVICE, expect.anything());
    // No organization on the request (the scope guard did not run): nothing is read.
    svc.getService.mockClear();
    await expect(
      definition.handler({ ...req, organizationId: undefined } as unknown as FastifyRequest, reply),
    ).rejects.toBeInstanceOf(AppError);
    expect(svc.getService).not.toHaveBeenCalled();
  });
});

describe("what each route does", () => {
  it("GET lists, with the filter read from the address", async () => {
    const services = [row(), row({ id: PROFESSIONAL, is_active: false })];
    svc.listServices.mockResolvedValue({ currency: "EUR", services });
    const all = await route("GET ").handle(ctx());
    expect(svc.listServices).toHaveBeenLastCalledWith(ORG, {}, CALLER);
    expect(all).toEqual({
      status: 200,
      body: { currency: "EUR", items: services.map(toService) },
    });
    // A business with no service yet is told its currency all the same.
    expect(toServiceList({ currency: "EUR", services: [] })).toEqual({
      currency: "EUR",
      items: [],
    });
    await route("GET ").handle(ctx({ query: { active: "true" } }));
    expect(svc.listServices).toHaveBeenLastCalledWith(ORG, { active: true }, CALLER);
    await route("GET ").handle(ctx({ query: { active: "false" } }));
    expect(svc.listServices).toHaveBeenLastCalledWith(ORG, { active: false }, CALLER);
    svc.listServices.mockClear();
    for (const active of ["yes", "1", "", "TRUE"]) {
      await expect(route("GET ").handle(ctx({ query: { active } })), active).rejects.toBeInstanceOf(
        ZodError,
      );
    }
    expect(svc.listServices).not.toHaveBeenCalled();
  });

  it("POST creates and answers 201", async () => {
    svc.createService.mockResolvedValue(row({ revision: 1 }));
    const body = { name: "Example service", duration_minutes: 45, price_cents: 9000 };
    const res = await route("POST ").handle(ctx({ body }));
    expect(svc.createService).toHaveBeenCalledWith(ORG, body, CALLER);
    expect(res).toEqual({ status: 201, body: toService(row({ revision: 1 })) });
  });

  it("PATCH changes and answers the service", async () => {
    svc.updateService.mockResolvedValue(row({ revision: 4 }));
    const body = { base_revision: 3, price_cents: 9500 };
    const res = await route("PATCH /:id").handle(ctx({ params: { id: SERVICE }, body }));
    expect(svc.updateService).toHaveBeenCalledWith(ORG, SERVICE, body, CALLER);
    expect(res).toEqual({ status: 200, body: toService(row({ revision: 4 })) });
  });

  it("DELETE deactivates, whatever body comes, and answers ok", async () => {
    svc.deactivateService.mockResolvedValue(undefined);
    const res = await route("DELETE /:id").handle(
      ctx({ params: { id: SERVICE }, body: { anything: 1 } }),
    );
    expect(svc.deactivateService).toHaveBeenCalledWith(ORG, SERVICE, CALLER);
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(toServiceDeactivated()).toEqual({ ok: true });
  });

  it("GET one and GET its professionals answer what the service read", async () => {
    svc.getService.mockResolvedValue(row());
    expect(await route("GET /:id").handle(ctx({ params: { id: SERVICE } }))).toEqual({
      status: 200,
      body: toService(row()),
    });
    expect(svc.getService).toHaveBeenCalledWith(ORG, SERVICE, CALLER);
    const linked: ServiceProfessionalRow[] = [
      { professional_id: PROFESSIONAL, name: "Test Professional", is_primary: true },
    ];
    svc.listServiceProfessionals.mockResolvedValue(linked);
    expect(await route("GET /:id/professionals").handle(ctx({ params: { id: SERVICE } }))).toEqual({
      status: 200,
      body: { items: linked },
    });
    expect(svc.listServiceProfessionals).toHaveBeenCalledWith(ORG, SERVICE, CALLER);
  });

  it("refuses a path id that is no UUID before the service runs", async () => {
    for (const name of ["GET /:id", "PATCH /:id", "DELETE /:id", "GET /:id/professionals"]) {
      await expect(
        route(name).handle(
          ctx({ params: { id: "not-a-uuid" }, body: { base_revision: 1, name: "Other" } }),
        ),
        name,
      ).rejects.toBeInstanceOf(ZodError);
    }
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });

  it("refuses a body out of its format before the service runs", async () => {
    await expect(route("POST ").handle(ctx({ body: { name: "No duration" } }))).rejects.toThrow(
      ZodError,
    );
    await expect(
      route("PATCH /:id").handle(ctx({ params: { id: SERVICE }, body: { name: "No revision" } })),
    ).rejects.toThrow(ZodError);
    await expect(route("POST ").handle(ctx({ body: undefined }))).rejects.toThrow(ZodError);
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("the body of a new service", () => {
  const ok = (body: unknown) => serviceCreateSchema.safeParse(body).success;
  const base = { name: "Example service", duration_minutes: 45 };

  it("takes a name and a duration, and a price in cents when there is one", () => {
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, price_cents: 0 })).toBe(true);
    expect(ok({ ...base, price_cents: 99_999_999 })).toBe(true);
    expect(serviceCreateSchema.parse({ ...base, name: "  Example service  " }).name).toBe(
      "Example service",
    );
  });

  it("refuses what is missing, out of its bounds or unknown", () => {
    for (const bad of [
      {},
      { name: "Example service" },
      { duration_minutes: 45 },
      { ...base, name: "" },
      { ...base, name: "   " },
      { ...base, name: "x".repeat(201) },
      { ...base, name: 7 },
      { ...base, duration_minutes: 0 },
      { ...base, duration_minutes: 1441 },
      { ...base, duration_minutes: 45.5 },
      { ...base, duration_minutes: "45" },
      { ...base, price_cents: -1 },
      { ...base, price_cents: 100_000_000 },
      { ...base, price_cents: 90.5 },
      { ...base, price_cents: "9000" },
      { ...base, price_cents: null },
      { ...base, max_concurrent: 0 },
      { ...base, max_concurrent: 2_147_483_648 },
      { ...base, category: "x".repeat(121) },
      { ...base, description: "x".repeat(4001) },
      { ...base, currency: "BR" },
      { ...base, currency: "BRLX" },
      { ...base, is_active: false },
      { ...base, revision: 9 },
      { ...base, organization_id: ORG },
      { ...base, id: SERVICE },
    ]) {
      expect(ok(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    expect(ok({ ...base, name: "x".repeat(200), duration_minutes: 1440 })).toBe(true);
    expect(ok({ ...base, duration_minutes: 1 })).toBe(true);
  });

  it("still takes the older fields, the decimal amount among them", () => {
    const older = {
      ...base,
      price_amount: 90.5,
      currency: "BRL",
      category: "Hair",
      description: "Text",
      max_concurrent: 2,
      requires_prepayment: true,
      requires_human_approval: true,
    };
    expect(ok(older)).toBe(true);
    expect(priceCentsOf(serviceCreateSchema.parse(older))).toBe(9050);
    expect(priceCentsOf(serviceCreateSchema.parse({ ...base, price_amount: 1234.56 }))).toBe(
      123456,
    );
    expect(priceCentsOf(serviceCreateSchema.parse({ ...base, price_amount: 999999.99 }))).toBe(
      99_999_999,
    );
    expect(priceCentsOf(serviceCreateSchema.parse({ ...base, price_cents: 30 }))).toBe(30);
    expect(priceCentsOf(serviceCreateSchema.parse(base))).toBeUndefined();
  });

  it("never takes the two prices together, nor an amount of more than two places", () => {
    expect(ok({ ...base, price_cents: 9000, price_amount: 90 })).toBe(false);
    for (const amount of [0.1 + 0.2, 1.005, 90.123, -1, 1_000_000, 999999.991]) {
      expect(ok({ ...base, price_amount: amount }), String(amount)).toBe(false);
    }
    // The refusal names the field, and repeats no value.
    const issues = serviceCreateSchema.safeParse({ ...base, price_amount: 90.123 }).error?.issues;
    expect(issues?.map((issue) => issue.path.join("."))).toEqual(["price_amount"]);
    expect(JSON.stringify(issues)).not.toContain("90.123");
  });
});

describe("the body of a change", () => {
  const ok = (body: unknown) => servicePatchSchema.safeParse(body).success;

  it("takes the revision read and at least one field", () => {
    expect(ok({ base_revision: 1, name: "Other" })).toBe(true);
    expect(ok({ base_revision: 1, duration_minutes: 60 })).toBe(true);
    expect(ok({ base_revision: 1, price_cents: 9500 })).toBe(true);
    expect(ok({ base_revision: 1, price_cents: null })).toBe(true);
    expect(ok({ base_revision: 1, is_active: false })).toBe(true);
    expect(ok({ base_revision: 1 })).toBe(false);
    expect(ok({ name: "Other" })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ base_revision: 0, name: "Other" })).toBe(false);
    expect(ok({ base_revision: 1.5, name: "Other" })).toBe(false);
    expect(ok({ base_revision: "1", name: "Other" })).toBe(false);
  });

  it("refuses what is out of its bounds or unknown", () => {
    for (const bad of [
      { name: "" },
      { name: "x".repeat(201) },
      { name: null },
      { duration_minutes: 0 },
      { duration_minutes: 1441 },
      { duration_minutes: null },
      { price_cents: -1 },
      { price_cents: 100_000_000 },
      { price_cents: 0.5 },
      { is_active: "false" },
      { is_active: null },
      { max_concurrent: 0 },
      { revision: 9 },
      { organization_id: ORG },
      { id: SERVICE },
      { currency: "BR" },
    ]) {
      expect(ok({ base_revision: 1, ...bad }), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("still takes the older fields, and null where a field may be emptied", () => {
    const older = {
      base_revision: 2,
      price_amount: 120.5,
      currency: "BRL",
      category: null,
      description: null,
      max_concurrent: 2,
      requires_prepayment: true,
      requires_human_approval: false,
    };
    expect(ok(older)).toBe(true);
    expect(priceCentsOf(servicePatchSchema.parse(older))).toBe(12050);
    expect(priceCentsOf(servicePatchSchema.parse({ base_revision: 1, price_amount: null }))).toBe(
      null,
    );
    expect(priceCentsOf(servicePatchSchema.parse({ base_revision: 1, price_cents: null }))).toBe(
      null,
    );
    expect(
      priceCentsOf(servicePatchSchema.parse({ base_revision: 1, name: "Other" })),
    ).toBeUndefined();
  });

  it("never takes the two prices together, nor an amount of more than two places", () => {
    expect(ok({ base_revision: 1, price_cents: 9000, price_amount: 90 })).toBe(false);
    expect(ok({ base_revision: 1, price_cents: null, price_amount: null })).toBe(false);
    expect(ok({ base_revision: 1, price_cents: 9000, price_amount: null })).toBe(false);
    expect(ok({ base_revision: 1, price_amount: 0.1 + 0.2 })).toBe(false);
    expect(ok({ base_revision: 1, price_amount: 1.005 })).toBe(false);
  });
});

describe("the filter of the list", () => {
  it("reads true and false, and leaves the list whole without it", () => {
    expect(serviceListQuerySchema.parse({})).toEqual({});
    expect(serviceListQuerySchema.parse({ active: "true" })).toEqual({ active: true });
    expect(serviceListQuerySchema.parse({ active: "false" })).toEqual({ active: false });
    expect(serviceListQuerySchema.safeParse({ active: "maybe" }).success).toBe(false);
  });
});

describe("the answers", () => {
  it("a service: the price in cents, and the decimal derived from the cents", () => {
    expect(toService(row({ price_amount: "1234.56" }))).toEqual({
      id: SERVICE,
      organization_id: ORG,
      name: "Example service",
      category: null,
      description: null,
      duration_minutes: 45,
      price_cents: 123456,
      price_amount: "1234.56",
      currency: "BRL",
      max_concurrent: 1,
      requires_prepayment: false,
      requires_human_approval: false,
      is_active: true,
      revision: 3,
    });
    expect(toService(row({ price_amount: "0.30" }))).toMatchObject({
      price_cents: 30,
      price_amount: "0.30",
    });
    expect(toService(row({ price_amount: "999999.99" }))).toMatchObject({
      price_cents: 99_999_999,
      price_amount: "999999.99",
    });
    expect(toService(row({ price_amount: null }))).toMatchObject({
      price_cents: null,
      price_amount: null,
    });
  });

  it("a stored price that is no amount is a server fault, never a guess", () => {
    for (const stored of ["-1.00", "abc", "1.234", ""]) {
      let thrown: unknown;
      try {
        toService(row({ price_amount: stored }));
      } catch (err) {
        thrown = err;
      }
      expect(thrown, stored).toMatchObject({ code: "INTERNAL" });
    }
  });

  it("passes on nothing the row holds beyond the declared fields", () => {
    const wide = { ...row(), created_at: "2026-01-01", allow_waitlist: true } as ServiceRow;
    expect(Object.keys(toService(wide)).sort()).toEqual(
      [
        "category",
        "currency",
        "description",
        "duration_minutes",
        "id",
        "is_active",
        "max_concurrent",
        "name",
        "organization_id",
        "price_amount",
        "price_cents",
        "requires_human_approval",
        "requires_prepayment",
        "revision",
      ].sort(),
    );
  });

  it("the professionals of a service: never an e-mail or a phone", () => {
    const wide = {
      professional_id: PROFESSIONAL,
      name: "Test Professional",
      is_primary: false,
      email: "professional@example.com",
      phone: "+5511999999999",
    } as ServiceProfessionalRow;
    const answer = toServiceProfessionalList([wide]);
    expect(answer).toEqual({
      items: [{ professional_id: PROFESSIONAL, name: "Test Professional", is_primary: false }],
    });
    expect(JSON.stringify(answer)).not.toMatch(/example\.com|\+5511/);
  });
});
