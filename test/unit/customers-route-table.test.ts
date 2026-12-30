/**
 * Unit — the customers' route table (src/modules/customers/route-table.ts),
 * its formats (schemas.ts) and its mount (routes.ts):
 *
 *  - the six routes, each once, all asking `operator`; the search is a POST
 *    that is a read; and the three older reads, a login's, the export for an
 *    admin;
 *  - the mount: every route behind the actor guard, the scope guard and the
 *    role guard with its minimum and the module `customers`, in that order,
 *    every write behind the idempotency guard after them, and every route
 *    logged without its query string; the caller of each kind of actor; the
 *    three older reads and the older write of a fact behind the same guards
 *    for a login only, the write with the idempotency guard after them;
 *  - what each `handle` does with its params, query and body: parsed with the
 *    module's schemas (a bad one throws the Zod error the error handler turns
 *    into a 400, before the service runs), the service called with the
 *    caller, the answer built field by field by the `to*` builder;
 *  - the bodies: closed, their bounds, a change with its revision and at
 *    least one field, and no refusal that repeats what the caller wrote;
 *  - the answers: a line of a list has the id, the name and the end of the
 *    phone and nothing else, whatever the row holds; the card has the
 *    contact.
 *
 * The service is replaced here; the real one runs in the integration test.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listCustomers: vi.fn(),
  searchCustomers: vi.fn(),
  getCustomer: vi.fn(),
  createCustomer: vi.fn(),
  updateCustomer: vi.fn(),
  profile: vi.fn(),
  facts: vi.fn(),
  addFact: vi.fn(),
  exportData: vi.fn(),
}));
vi.mock("@/modules/customers/service.js", () => svc);
const history = vi.hoisted(() => ({ listCustomerAppointments: vi.fn() }));
vi.mock("@/modules/customers/appointments.js", () => history);

import {
  CUSTOMERS_MINIMUM,
  CUSTOMERS_MODULE,
  type CustomersCaller,
} from "@/modules/customers/policy.js";
import type { CustomerRow, CustomerSummaryRow, FactRow } from "@/modules/customers/repository.js";
import {
  CUSTOMER_LOGIN_READS,
  CUSTOMER_LOGIN_WRITES,
  CUSTOMER_ROUTES,
  type CustomerRoute,
  type CustomerRouteContext,
} from "@/modules/customers/route-table.js";
import {
  CUSTOMERS_LOGIN_PREFIX,
  CUSTOMERS_ORGANIZATION_PREFIX,
  customersRoutes,
  organizationCustomersCaller,
  requestWithoutQuery,
} from "@/modules/customers/routes.js";
import {
  customerCreateSchema,
  customerListQuerySchema,
  customerPatchSchema,
  customerSearchSchema,
  CUSTOMERS_PER_PAGE,
  CUSTOMERS_PER_PAGE_MAX,
  toCustomerAppointmentPage,
  toCustomerCard,
  toCustomerExport,
  toCustomerFactList,
  toCustomerPage,
  toCustomerProfile,
} from "@/modules/customers/schemas.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const CUSTOMER = "00000000-0000-7000-8000-0000000000b1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const NAME = "Test Customer Zircon";
const PHONE = "+00 (12) 3456-7890";
const EMAIL = "customer.zircon@example.com";
const NOTES = "Synthetic note about the customer";

const CALLER: CustomersCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
};

function row(over: Partial<CustomerRow> = {}): CustomerRow {
  return {
    id: CUSTOMER,
    organization_id: ORG,
    full_name: NAME,
    preferred_name: null,
    primary_phone: PHONE,
    channel_phone: null,
    primary_email: EMAIL,
    notes_internal: NOTES,
    ai_opt_out: false,
    status: "active",
    revision: 3,
    ...over,
  };
}

const LINE: CustomerSummaryRow = { id: CUSTOMER, full_name: NAME, phone_tail: "7890" };

const label = (r: CustomerRoute) => `${r.method} ${r.path}`;
const route = (name: string) => {
  const found = [...CUSTOMER_ROUTES, ...CUSTOMER_LOGIN_READS, ...CUSTOMER_LOGIN_WRITES].find(
    (r) => label(r) === name,
  );
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const ctx = (over: Partial<CustomerRouteContext> = {}): CustomerRouteContext => ({
  organizationId: ORG,
  params: {},
  query: {},
  body: undefined,
  caller: CALLER,
  ...over,
});

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
  history.listCustomerAppointments.mockReset();
});

describe("the table", () => {
  it("has the six routes, each once, with the minimum the rules give", () => {
    expect(CUSTOMER_ROUTES.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["GET", "", "operator", false],
      ["POST", "/search", "operator", false],
      ["POST", "", "operator", true],
      ["GET", "/:id", "operator", false],
      ["PATCH", "/:id", "operator", true],
      ["GET", "/:id/appointments", "operator", false],
    ]);
    expect(new Set(CUSTOMER_ROUTES.map(label)).size).toBe(6);
    expect(CUSTOMER_LOGIN_READS.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["GET", "/:id/profile", "operator", false],
      ["GET", "/:id/facts", "operator", false],
      ["GET", "/:id/export", "admin", false],
    ]);
    expect(Object.isFrozen(CUSTOMER_LOGIN_READS)).toBe(true);
    // The one older write beside them: a fact, by the front desk's role.
    expect(CUSTOMER_LOGIN_WRITES.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["POST", "/:id/facts", "operator", true],
    ]);
    expect(Object.isFrozen(CUSTOMER_LOGIN_WRITES)).toBe(true);
    expect(route("POST /:id/facts").minimum).toBe(CUSTOMERS_MINIMUM.add_fact);
    expect(CUSTOMERS_MINIMUM.export).toBe("admin");
    expect(route("GET /:id/appointments").minimum).toBe(CUSTOMERS_MINIMUM.appointments);
    expect(Object.isFrozen(CUSTOMER_ROUTES)).toBe(true);
    expect(CUSTOMERS_MODULE).toBe("customers");
    expect(route("GET ").minimum).toBe(CUSTOMERS_MINIMUM.read);
    expect(route("GET /:id").minimum).toBe(CUSTOMERS_MINIMUM.read);
    expect(route("POST /search").minimum).toBe(CUSTOMERS_MINIMUM.search);
    expect(route("POST ").minimum).toBe(CUSTOMERS_MINIMUM.create);
    expect(route("PATCH /:id").minimum).toBe(CUSTOMERS_MINIMUM.update);
  });

  it("the search is the one POST that does not write", () => {
    for (const r of CUSTOMER_ROUTES) {
      expect(r.write, label(r)).toBe(r.method !== "GET" && r.path !== "/search");
    }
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
    const loginGuard = () => undefined;
    const olderGuard = () => undefined;
    const scopeGuard = () => undefined;
    const idempotencyGuard = () => undefined;
    const mounted: Mounted[] = [];
    const older: Array<{ url: string; preHandler: unknown[] }> = [];
    const app = {
      requireOrganizationActor: vi.fn((requirement?: { loginOnly?: boolean }) =>
        requirement?.loginOnly === true ? loginGuard : actorGuard,
      ),
      requireOrganizationScope: vi.fn(() => scopeGuard),
      requireIdempotency: vi.fn(() => idempotencyGuard),
      requireClerkAuth: vi.fn(() => olderGuard),
      // The role guard of a route, standing for what it was asked.
      requireOrganizationRole: vi.fn((requirement: unknown) => ({ role: requirement })),
      route: vi.fn((definition: Mounted) => void mounted.push(definition)),
      post: vi.fn(
        (url: string, { preHandler }: { preHandler: unknown[] }) =>
          void older.push({ url, preHandler }),
      ),
    };
    await customersRoutes(app as unknown as FastifyInstance, {});
    return {
      app,
      // The routes of the table, then the older reads, then the older write.
      mounted: mounted.slice(0, CUSTOMER_ROUTES.length),
      reads: mounted.slice(
        CUSTOMER_ROUTES.length,
        CUSTOMER_ROUTES.length + CUSTOMER_LOGIN_READS.length,
      ),
      writes: mounted.slice(CUSTOMER_ROUTES.length + CUSTOMER_LOGIN_READS.length),
      older,
      actorGuard,
      loginGuard,
      olderGuard,
      scopeGuard,
      idempotencyGuard,
    };
  }

  it("puts every route behind the actor, the scope and the role guard, in that order", async () => {
    const { app, mounted, actorGuard, scopeGuard, idempotencyGuard } = await mount();
    expect(CUSTOMERS_ORGANIZATION_PREFIX).toBe("/api/v1/organizations/:organization_id/customers");
    expect(mounted.map((m) => `${m.method} ${m.url}`)).toEqual(
      CUSTOMER_ROUTES.map((r) => `${r.method} ${CUSTOMERS_ORGANIZATION_PREFIX}${r.path}`),
    );
    // Every kind of caller is taken: the guard is asked for nothing narrower.
    expect(app.requireOrganizationActor).toHaveBeenCalledWith();
    mounted.forEach((m, index) => {
      const r = CUSTOMER_ROUTES[index]!;
      expect(m.preHandler[0], label(r)).toBe(actorGuard);
      expect(m.preHandler[1], label(r)).toBe(scopeGuard);
      expect(m.preHandler[2], label(r)).toEqual({
        role: { minimum: "operator", module: "customers" },
      });
      // A write: the idempotency guard last, so a caller refused by its role
      // never gets a stored answer. A read, the search among them: nothing
      // after the role.
      expect(m.preHandler.slice(3), label(r)).toEqual(r.write ? [idempotencyGuard] : []);
    });
    expect(
      mounted.filter((m) => m.preHandler.includes(idempotencyGuard)).map((m) => m.method),
    ).toEqual(["POST", "PATCH"]);
  });

  it("logs no route of the table with its query string", async () => {
    const { mounted, reads, writes } = await mount();
    for (const m of [...mounted, ...reads, ...writes])
      expect(m.logSerializers?.req, m.url).toBe(requestWithoutQuery);
    const logged = requestWithoutQuery({
      method: "GET",
      url: `/api/v1/organizations/${ORG}/customers?q=Zircon&page=2&phone=34567890`,
      host: "api.example.com",
      ip: "192.0.2.1",
    } as unknown as FastifyRequest);
    expect(logged).toEqual({
      method: "GET",
      url: `/api/v1/organizations/${ORG}/customers`,
      host: "api.example.com",
      remoteAddress: "192.0.2.1",
    });
    expect(JSON.stringify(logged)).not.toMatch(/Zircon|3456/);
  });

  it("puts the three older reads behind a login, the scope and the role with the module", async () => {
    const { reads, loginGuard, scopeGuard } = await mount();
    expect(CUSTOMERS_LOGIN_PREFIX).toBe("/api/v1/customers");
    const guarded = (path: string, minimum: string) => ({
      route: `GET /api/v1/customers/:id/${path}`,
      preHandler: [loginGuard, scopeGuard, { role: { minimum, module: "customers" } }],
    });
    expect(reads.map((m) => ({ route: `${m.method} ${m.url}`, preHandler: m.preHandler }))).toEqual(
      [guarded("profile", "operator"), guarded("facts", "operator"), guarded("export", "admin")],
    );
  });

  it("puts the older write of a fact behind a login, the scope, the role with the module, then the idempotency", async () => {
    const { app, writes, older, loginGuard, scopeGuard, idempotencyGuard } = await mount();
    expect(
      writes.map((m) => ({ route: `${m.method} ${m.url}`, preHandler: m.preHandler })),
    ).toEqual([
      {
        route: "POST /api/v1/customers/:id/facts",
        preHandler: [
          loginGuard,
          scopeGuard,
          { role: { minimum: "operator", module: "customers" } },
          // Last: a caller its role refuses never gets a stored answer.
          idempotencyGuard,
        ],
      },
    ]);
    // Nothing is mounted beside the tables, and the guard that takes any
    // active member, whatever its role, is asked for by no route.
    expect(older).toEqual([]);
    expect(app.requireClerkAuth).not.toHaveBeenCalled();
    expect(app.requireOrganizationRole).toHaveBeenCalledTimes(
      CUSTOMER_ROUTES.length + CUSTOMER_LOGIN_READS.length + CUSTOMER_LOGIN_WRITES.length,
    );
  });

  it("builds the caller of a login from the role the guard read", () => {
    const login = (role: "professional_viewer" | "operator" | "admin" | "owner") =>
      organizationCustomersCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
        role,
      );
    expect(login("operator").author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(login("operator").atLeast("operator")).toBe(true);
    expect(login("operator").atLeast("admin")).toBe(false);
    expect(login("admin").atLeast("admin")).toBe(true);
    expect(login("owner").atLeast("operator")).toBe(true);
    expect(login("professional_viewer").atLeast("operator")).toBe(false);
  });

  it("builds the caller of a partner's person and of a partner key", () => {
    const person = organizationCustomersCaller(
      {
        kind: "partner_person",
        organization_id: ORG,
        role: "owner",
        actor_id: PARTNER_PERSON,
        partner_id: PARTNER,
        modules: ["customers"],
      },
      "professional_viewer",
    );
    expect(person.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PARTNER_PERSON,
    });
    // The role the guard crossed, not the one the token asks.
    expect(person.atLeast("operator")).toBe(false);

    const key = organizationCustomersCaller(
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
    expect(() => organizationCustomersCaller(undefined, "admin")).toThrow(AppError);
    expect(() =>
      organizationCustomersCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
        undefined,
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationCustomersCaller(
        { kind: "partner", organization_id: ORG, role: "", actor_id: PARTNER },
        "partner",
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationCustomersCaller(
        { kind: "partner_person", organization_id: ORG, role: "admin", actor_id: null },
        "admin",
      ),
    ).toThrow(AppError);
    expect(() =>
      organizationCustomersCaller(
        { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: null },
        "admin",
      ),
    ).toThrow(AppError);
  });

  it("the handler hands the request's parts to the route and sends its answer", async () => {
    const { mounted } = await mount();
    svc.getCustomer.mockResolvedValue(row());
    const definition = mounted[3] as unknown as {
      handler(req: FastifyRequest, reply: unknown): Promise<unknown>;
    };
    const sent: Array<{ status: number; body: unknown }> = [];
    const reply = {
      status: (status: number) => ({ send: (body: unknown) => sent.push({ status, body }) }),
    };
    const req = {
      organizationId: ORG,
      params: { organization_id: ORG, id: CUSTOMER },
      query: {},
      body: undefined,
      orgActor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
      orgRole: "operator",
    } as unknown as FastifyRequest;
    await definition.handler(req, reply);
    expect(sent).toEqual([{ status: 200, body: toCustomerCard(row()) }]);
    expect(svc.getCustomer).toHaveBeenCalledWith(ORG, CUSTOMER, expect.anything());
    // No organization on the request (the scope guard did not run): nothing is read.
    svc.getCustomer.mockClear();
    await expect(
      definition.handler({ ...req, organizationId: undefined } as unknown as FastifyRequest, reply),
    ).rejects.toBeInstanceOf(AppError);
    expect(svc.getCustomer).not.toHaveBeenCalled();
  });
});

describe("what each route does", () => {
  it("GET lists a page, read from the address and brought into range", async () => {
    svc.listCustomers.mockResolvedValue({ rows: [LINE], total: 51 });
    const first = await route("GET ").handle(ctx());
    expect(svc.listCustomers).toHaveBeenLastCalledWith(ORG, 1, 25, CALLER);
    expect(first).toEqual({ status: 200, body: toCustomerPage([LINE], 1, 25, 51) });
    expect(first.body).toEqual({
      data: [{ id: CUSTOMER, full_name: NAME, phone_tail: "7890" }],
      pagination: { page: 1, per_page: 25, total: 51, total_pages: 3 },
    });
    await route("GET ").handle(ctx({ query: { page: "3", per_page: "10" } }));
    expect(svc.listCustomers).toHaveBeenLastCalledWith(ORG, 3, 10, CALLER);
    await route("GET ").handle(ctx({ query: { page: "0", per_page: "1000" } }));
    expect(svc.listCustomers).toHaveBeenLastCalledWith(ORG, 1, 100, CALLER);
    // The address may carry anything else: the list reads none of it.
    await route("GET ").handle(ctx({ query: { q: "Zircon", name: NAME, page: "2" } }));
    expect(svc.listCustomers).toHaveBeenLastCalledWith(ORG, 2, 25, CALLER);
    expect(svc.searchCustomers).not.toHaveBeenCalled();
  });

  it("POST /search finds by the term of the body, trimmed, and answers the same page", async () => {
    svc.searchCustomers.mockResolvedValue({ rows: [LINE], total: 1 });
    const res = await route("POST /search").handle(ctx({ body: { q: "  Zircon  " } }));
    expect(svc.searchCustomers).toHaveBeenLastCalledWith(ORG, "Zircon", 1, 25, CALLER);
    expect(res).toEqual({ status: 200, body: toCustomerPage([LINE], 1, 25, 1) });
    await route("POST /search").handle(ctx({ body: { q: "3456", page: 2, per_page: 50 } }));
    expect(svc.searchCustomers).toHaveBeenLastCalledWith(ORG, "3456", 2, 50, CALLER);
    // The term is the body's: one in the address is not read.
    svc.searchCustomers.mockClear();
    await expect(
      route("POST /search").handle(ctx({ query: { q: "Zircon" }, body: {} })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(svc.searchCustomers).not.toHaveBeenCalled();
    expect(svc.listCustomers).not.toHaveBeenCalled();
  });

  it("POST creates and answers 201 with the card", async () => {
    svc.createCustomer.mockResolvedValue(row({ revision: 1 }));
    const res = await route("POST ").handle(
      ctx({ body: { full_name: `  ${NAME} `, primary_phone: ` ${PHONE} `, primary_email: EMAIL } }),
    );
    expect(svc.createCustomer).toHaveBeenCalledWith(
      ORG,
      { full_name: NAME, primary_phone: PHONE, primary_email: EMAIL },
      CALLER,
    );
    expect(res).toEqual({ status: 201, body: toCustomerCard(row({ revision: 1 })) });
  });

  it("GET one answers the card the service read", async () => {
    svc.getCustomer.mockResolvedValue(row());
    expect(await route("GET /:id").handle(ctx({ params: { id: CUSTOMER } }))).toEqual({
      status: 200,
      body: toCustomerCard(row()),
    });
    expect(svc.getCustomer).toHaveBeenCalledWith(ORG, CUSTOMER, CALLER);
  });

  it("PATCH changes and answers the card", async () => {
    svc.updateCustomer.mockResolvedValue(row({ revision: 4, notes_internal: null }));
    const body = { base_revision: 3, notes_internal: null };
    const res = await route("PATCH /:id").handle(ctx({ params: { id: CUSTOMER }, body }));
    expect(svc.updateCustomer).toHaveBeenCalledWith(ORG, CUSTOMER, body, CALLER);
    expect(res).toEqual({
      status: 200,
      body: toCustomerCard(row({ revision: 4, notes_internal: null })),
    });
  });

  it("GET the appointments answers a page of ten unless said, brought into range", async () => {
    const line = {
      id: ORG,
      date: "2027-01-05",
      start_time: "09:00",
      service_name: "Test Service",
      professional_name: "Test Professional",
      status: "cancelled",
    };
    // Whatever a row holds, a line never carries more.
    const wide = {
      ...line,
      customer_name: NAME,
      customer_phone: PHONE,
      cancellation_reason: NOTES,
    };
    history.listCustomerAppointments.mockResolvedValue({ rows: [wide], total: 11 });
    const params = { id: CUSTOMER };
    const res = await route("GET /:id/appointments").handle(ctx({ params }));
    expect(history.listCustomerAppointments).toHaveBeenLastCalledWith(ORG, CUSTOMER, 1, 10, CALLER);
    expect(res).toEqual({
      status: 200,
      body: {
        data: [line],
        pagination: { page: 1, per_page: 10, total: 11, total_pages: 2 },
      },
    });
    for (const [query, page, perPage] of [
      [{ page: "2", per_page: "5" }, 2, 5],
      [{ page: "0", per_page: "101" }, 1, 100],
      [{ page: "abc", per_page: "abc" }, 1, 10],
    ] as const) {
      await route("GET /:id/appointments").handle(ctx({ params, query }));
      expect(history.listCustomerAppointments).toHaveBeenLastCalledWith(
        ORG,
        CUSTOMER,
        page,
        perPage,
        CALLER,
      );
    }
  });

  it("the older reads answer the card and the facts, field by field", async () => {
    const fact: FactRow = {
      id: ORG,
      organization_id: ORG,
      customer_id: CUSTOMER,
      fact_key: "synthetic_key",
      fact_value: "synthetic value",
      category: null,
      confidence: "0.900",
      source_type: "manual",
      is_private: true,
    };
    const wideFact = { ...fact, source_execution_id: ORG } as FactRow;
    const wideRow = { ...row(), risk_flags_json: { flag: true } } as CustomerRow;
    const params = { id: CUSTOMER };
    svc.profile.mockResolvedValue({ customer: wideRow, facts: [wideFact] });
    svc.facts.mockResolvedValue([wideFact]);
    const exported = {
      schema_version: "1.0.0-poc",
      generated_at: "2027-01-05T12:00:00.000Z",
      organization_id: ORG,
      customer: wideRow,
      facts: [wideFact],
      messages: [],
      audit_events: [],
    };
    svc.exportData.mockResolvedValue(exported);

    expect(await route("GET /:id/profile").handle(ctx({ params }))).toEqual({
      status: 200,
      body: { customer: row(), facts: [fact] },
    });
    expect(await route("GET /:id/facts").handle(ctx({ params }))).toEqual({
      status: 200,
      body: { items: [fact] },
    });
    expect(await route("GET /:id/export").handle(ctx({ params }))).toEqual({
      status: 200,
      body: { ...exported, customer: row(), facts: [fact] },
    });
    for (const read of [svc.profile, svc.facts, svc.exportData]) {
      expect(read).toHaveBeenCalledWith(ORG, CUSTOMER, CALLER);
    }
  });

  it("the older write parses the id and the fact, asks the service with the caller and answers the fact", async () => {
    const stored: FactRow = {
      id: ORG,
      organization_id: ORG,
      customer_id: CUSTOMER,
      fact_key: "preferred_time",
      fact_value: "morning",
      category: null,
      confidence: null,
      source_type: "manual",
      is_private: false,
    };
    svc.addFact.mockResolvedValue({ ...stored, superseded_by: null, created_at: "x" } as FactRow);
    const answer = await route("POST /:id/facts").handle(
      ctx({
        params: { id: CUSTOMER },
        body: { fact_key: "preferred_time", fact_value: "morning" },
      }),
    );
    // Field by field: what the row holds beside its declared fields does not leave.
    expect(answer).toEqual({ status: 201, body: stored });
    expect(svc.addFact).toHaveBeenCalledExactlyOnceWith(
      ORG,
      CUSTOMER,
      { fact_key: "preferred_time", fact_value: "morning", source_type: "manual" },
      CALLER,
    );
  });

  it("the older write refuses a bad id or a bad body before the service runs", async () => {
    const write = route("POST /:id/facts");
    for (const [params, body] of [
      [{ id: "not-a-uuid" }, { fact_key: "k", fact_value: "v" }],
      [{ id: CUSTOMER }, undefined],
      [{ id: CUSTOMER }, { fact_key: "k" }],
      [{ id: CUSTOMER }, { fact_key: "", fact_value: "v" }],
      [{ id: CUSTOMER }, { fact_key: "k", fact_value: "v", organization_id: ORG }],
      [{ id: CUSTOMER }, { fact_key: "k", fact_value: "v", source_type: "harness" }],
    ] as const) {
      await expect(
        write.handle(ctx({ params, body })),
        JSON.stringify([params, body]),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(svc.addFact).not.toHaveBeenCalled();
  });

  it("refuses a path id that is no UUID before the service runs", async () => {
    for (const name of [
      "GET /:id",
      "PATCH /:id",
      "GET /:id/appointments",
      "GET /:id/profile",
      "GET /:id/facts",
      "GET /:id/export",
    ]) {
      await expect(
        route(name).handle(
          ctx({ params: { id: "not-a-uuid" }, body: { base_revision: 1, full_name: NAME } }),
        ),
        name,
      ).rejects.toBeInstanceOf(ZodError);
    }
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
    expect(history.listCustomerAppointments).not.toHaveBeenCalled();
  });

  it("refuses a body out of its format before the service runs", async () => {
    await expect(route("POST ").handle(ctx({ body: { primary_phone: PHONE } }))).rejects.toThrow(
      ZodError,
    );
    await expect(
      route("PATCH /:id").handle(ctx({ params: { id: CUSTOMER }, body: { full_name: NAME } })),
    ).rejects.toThrow(ZodError);
    await expect(route("POST ").handle(ctx({ body: undefined }))).rejects.toThrow(ZodError);
    await expect(route("POST /search").handle(ctx({ body: undefined }))).rejects.toThrow(ZodError);
    await expect(route("POST /search").handle(ctx({ body: { q: "Z" } }))).rejects.toThrow(ZodError);
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });
});

/** Everything a refusal says: the messages, the paths and the codes of its issues. */
function refusalText(
  schema: { safeParse(body: unknown): { success: boolean; error?: ZodError } },
  body: unknown,
): string {
  const result = schema.safeParse(body);
  expect(result.success, JSON.stringify(body).slice(0, 80)).toBe(false);
  return JSON.stringify(
    result.error!.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    })),
  );
}

describe("the body of a new customer", () => {
  const ok = (body: unknown) => customerCreateSchema.safeParse(body).success;

  it("takes a name, and a phone, an e-mail and notes when there are any", () => {
    expect(ok({ full_name: NAME })).toBe(true);
    expect(
      ok({ full_name: NAME, primary_phone: PHONE, primary_email: EMAIL, notes_internal: NOTES }),
    ).toBe(true);
    expect(ok({ full_name: "x".repeat(200), notes_internal: "n".repeat(8000) })).toBe(true);
    expect(customerCreateSchema.parse({ full_name: `  ${NAME}  ` }).full_name).toBe(NAME);
    // Kept for callers from before the revision.
    expect(ok({ full_name: NAME, preferred_name: "Tester" })).toBe(true);
  });

  it("refuses what is missing, out of its bounds or unknown", () => {
    for (const bad of [
      {},
      { primary_phone: PHONE },
      { full_name: "" },
      { full_name: "   " },
      { full_name: "x".repeat(201) },
      { full_name: 7 },
      { full_name: null },
      { full_name: NAME, primary_phone: "1".repeat(41) },
      { full_name: NAME, primary_phone: 5511 },
      { full_name: NAME, primary_phone: null },
      { full_name: NAME, primary_email: "not-an-address" },
      { full_name: NAME, primary_email: "" },
      { full_name: NAME, primary_email: `${"a".repeat(320)}@example.com` },
      { full_name: NAME, primary_email: null },
      { full_name: NAME, notes_internal: "n".repeat(8001) },
      { full_name: NAME, notes_internal: null },
      { full_name: NAME, preferred_name: "p".repeat(121) },
      { full_name: NAME, ai_opt_out: true },
      { full_name: NAME, channel_phone: PHONE },
      { full_name: NAME, status: "blocked" },
      { full_name: NAME, revision: 9 },
      { full_name: NAME, organization_id: ORG },
      { full_name: NAME, id: CUSTOMER },
      { full_name: NAME, deleted_at: null },
    ]) {
      expect(ok(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("a phone is stored trimmed; a phone or notes of spaces only are none", () => {
    expect(customerCreateSchema.parse({ full_name: NAME, primary_phone: ` ${PHONE}  ` })).toEqual({
      full_name: NAME,
      primary_phone: PHONE,
    });
    expect(
      customerCreateSchema.parse({ full_name: NAME, primary_phone: "   ", notes_internal: " \n " }),
    ).toEqual({ full_name: NAME, primary_phone: null, notes_internal: null });
    expect(customerCreateSchema.parse({ full_name: NAME, primary_phone: "" }).primary_phone).toBe(
      null,
    );
    // Notes that say something are kept as they were typed.
    expect(
      customerCreateSchema.parse({ full_name: NAME, notes_internal: "  two\n lines " })
        .notes_internal,
    ).toBe("  two\n lines ");
  });

  it("no refusal repeats what the caller wrote, not even an unknown key", () => {
    for (const bad of [
      { full_name: NAME, primary_email: `${NAME} <not an address>` },
      { full_name: `${NAME}${"x".repeat(200)}` },
      { full_name: NAME, primary_phone: `${PHONE}${"1".repeat(40)}` },
      { full_name: NAME, notes_internal: `${NOTES}${"n".repeat(8000)}` },
      { full_name: NAME, [EMAIL]: true },
      { full_name: NAME, [PHONE]: NOTES, [NOTES]: PHONE },
      { [NAME]: NAME },
    ]) {
      const text = refusalText(customerCreateSchema, bad);
      for (const personal of [NAME, PHONE, EMAIL, NOTES, "Zircon", "3456"]) {
        expect(text, personal).not.toContain(personal);
      }
    }
    // An unknown key is refused by a fixed sentence.
    expect(refusalText(customerCreateSchema, { full_name: NAME, [EMAIL]: true })).toBe(
      JSON.stringify([{ path: "", message: "Unrecognized key", code: "unrecognized_keys" }]),
    );
  });
});

describe("the body of a change", () => {
  const ok = (body: unknown) => customerPatchSchema.safeParse(body).success;

  it("takes the revision read and at least one field", () => {
    expect(ok({ base_revision: 1, full_name: NAME })).toBe(true);
    expect(ok({ base_revision: 1, primary_phone: PHONE })).toBe(true);
    expect(ok({ base_revision: 1, primary_email: EMAIL })).toBe(true);
    expect(ok({ base_revision: 1, notes_internal: NOTES })).toBe(true);
    expect(ok({ base_revision: 1 })).toBe(false);
    expect(ok({ full_name: NAME })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ base_revision: 0, full_name: NAME })).toBe(false);
    expect(ok({ base_revision: 1.5, full_name: NAME })).toBe(false);
    expect(ok({ base_revision: "1", full_name: NAME })).toBe(false);
    expect(ok({ base_revision: null, full_name: NAME })).toBe(false);
  });

  it("null clears a phone, an e-mail or the notes, and never the name", () => {
    expect(
      customerPatchSchema.parse({
        base_revision: 2,
        primary_phone: null,
        primary_email: null,
        notes_internal: null,
      }),
    ).toEqual({ base_revision: 2, primary_phone: null, primary_email: null, notes_internal: null });
    expect(ok({ base_revision: 2, full_name: null })).toBe(false);
    // Spaces only clear a phone and the notes too.
    expect(
      customerPatchSchema.parse({ base_revision: 2, primary_phone: "  ", notes_internal: "" }),
    ).toEqual({ base_revision: 2, primary_phone: null, notes_internal: null });
  });

  it("refuses what is out of its bounds or unknown", () => {
    for (const bad of [
      { full_name: "" },
      { full_name: "   " },
      { full_name: "x".repeat(201) },
      { primary_phone: "1".repeat(41) },
      { primary_email: "not-an-address" },
      { primary_email: "" },
      { notes_internal: "n".repeat(8001) },
      { preferred_name: "p".repeat(121) },
      { ai_opt_out: "true" },
      { ai_opt_out: null },
      { channel_phone: PHONE },
      { channel_phone: null },
      { status: "blocked" },
      { revision: 9 },
      { organization_id: ORG },
      { id: CUSTOMER },
      { deleted_at: "2026-01-01T00:00:00Z" },
    ]) {
      expect(ok({ base_revision: 1, ...bad }), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("still takes the older fields", () => {
    expect(
      customerPatchSchema.parse({ base_revision: 2, preferred_name: null, ai_opt_out: true }),
    ).toEqual({ base_revision: 2, preferred_name: null, ai_opt_out: true });
    expect(ok({ base_revision: 2, preferred_name: "Tester" })).toBe(true);
  });

  it("no refusal repeats what the caller wrote", () => {
    for (const bad of [
      { base_revision: 1, primary_email: `${NAME} ${PHONE}` },
      { base_revision: 1, full_name: `${NAME}${"x".repeat(200)}` },
      { base_revision: 1, [NAME]: PHONE },
      { [EMAIL]: NOTES },
    ]) {
      const text = refusalText(customerPatchSchema, bad);
      for (const personal of [NAME, PHONE, EMAIL, NOTES, "Zircon", "3456"]) {
        expect(text, personal).not.toContain(personal);
      }
    }
  });
});

describe("the body of a search", () => {
  const ok = (body: unknown) => customerSearchSchema.safeParse(body).success;

  it("takes a term of 2 to 80 characters, trimmed, and a page", () => {
    expect(customerSearchSchema.parse({ q: "ab" })).toEqual({ q: "ab", page: 1, per_page: 25 });
    expect(customerSearchSchema.parse({ q: "  Zircon 3456  ", page: 4, per_page: 100 })).toEqual({
      q: "Zircon 3456",
      page: 4,
      per_page: 100,
    });
    expect(ok({ q: "x".repeat(80) })).toBe(true);
    expect(ok({ q: ` ${"x".repeat(80)} ` })).toBe(true);
    expect(CUSTOMERS_PER_PAGE).toBe(25);
    expect(CUSTOMERS_PER_PAGE_MAX).toBe(100);
  });

  it("refuses what is missing, out of its bounds or unknown", () => {
    for (const bad of [
      {},
      { q: "" },
      { q: "a" },
      { q: " a " },
      { q: "  " },
      { q: "x".repeat(81) },
      { q: 3456 },
      { q: null },
      { q: ["Zircon"] },
      { q: "Zircon", page: 0 },
      { q: "Zircon", page: 1.5 },
      { q: "Zircon", page: "2" },
      { q: "Zircon", per_page: 0 },
      { q: "Zircon", per_page: 101 },
      { q: "Zircon", per_page: "25" },
      { q: "Zircon", name: NAME },
      { q: "Zircon", organization_id: ORG },
      { q: "Zircon", phone: PHONE },
    ]) {
      expect(ok(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    expect(ok(undefined)).toBe(false);
    expect(ok("Zircon")).toBe(false);
  });

  it("no refusal repeats the term, whatever is wrong with the request", () => {
    const term = "Zircon 3456-7890";
    for (const bad of [
      { q: `${term}${"x".repeat(80)}` },
      { q: term, per_page: 500 },
      { q: term, page: -1 },
      { q: term, [term]: true },
      { q: [term] },
      { q: { text: term } },
      { [term]: term },
      { q: "Z", name: term },
    ]) {
      const text = refusalText(customerSearchSchema, bad);
      for (const personal of [term, "Zircon", "3456", "7890"]) {
        expect(text, `${JSON.stringify(bad).slice(0, 60)}: ${text}`).not.toContain(personal);
      }
    }
  });
});

describe("the page of the list, from the address", () => {
  it("is 25 a page unless said, 100 at most, and never a refusal", () => {
    expect(customerListQuerySchema.parse({})).toEqual({ page: 1, perPage: 25 });
    expect(customerListQuerySchema.parse({ page: "2", per_page: "50" })).toEqual({
      page: 2,
      perPage: 50,
    });
    for (const [query, expected] of [
      [{ page: "0" }, { page: 1, perPage: 25 }],
      [{ page: "-3" }, { page: 1, perPage: 25 }],
      [{ page: "abc" }, { page: 1, perPage: 25 }],
      [{ page: "2.9" }, { page: 2, perPage: 25 }],
      [{ per_page: "101" }, { page: 1, perPage: 100 }],
      [{ per_page: "0" }, { page: 1, perPage: 1 }],
      [{ per_page: "abc" }, { page: 1, perPage: 25 }],
      [{ page: ["1", "2"] }, { page: 1, perPage: 25 }],
    ] as const) {
      expect(customerListQuerySchema.parse(query), JSON.stringify(query)).toEqual(expected);
    }
  });

  it("keeps the start of a page a number the database takes, however far the page", () => {
    for (const page of ["1e30", "9007199254740993", "Infinity", "1e400"]) {
      const read = customerListQuerySchema.parse({ page, per_page: "100" });
      expect(Number.isSafeInteger(read.page), page).toBe(true);
      // As the statement sends it: digits, never an exponent.
      expect(String((read.page - 1) * read.perPage), page).toMatch(/^\d+$/);
    }
  });
});

describe("the answers", () => {
  it("a line of a list: the id, the name and the end of the phone, whatever the row holds", () => {
    const wide = {
      ...LINE,
      primary_phone: PHONE,
      primary_email: EMAIL,
      notes_internal: NOTES,
      preferred_name: "Tester",
      organization_id: ORG,
      revision: 3,
    } as CustomerSummaryRow;
    const page = toCustomerPage(
      [wide, { id: ORG, full_name: "Other", phone_tail: null }],
      1,
      25,
      2,
    );
    expect(page).toEqual({
      data: [
        { id: CUSTOMER, full_name: NAME, phone_tail: "7890" },
        { id: ORG, full_name: "Other", phone_tail: null },
      ],
      pagination: { page: 1, per_page: 25, total: 2, total_pages: 1 },
    });
    for (const line of page.data) {
      expect(Object.keys(line).sort()).toEqual(["full_name", "id", "phone_tail"]);
    }
    const text = JSON.stringify(page);
    for (const personal of [PHONE, EMAIL, NOTES, "3456"]) expect(text).not.toContain(personal);
  });

  it("an end of the phone that is not four digits is a server fault, never an answer", () => {
    for (const tail of [PHONE, "34567890", "789", "78 90", "", "abcd"]) {
      let thrown: unknown;
      try {
        toCustomerPage([{ ...LINE, phone_tail: tail }], 1, 25, 1);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, tail).toMatchObject({ code: "INTERNAL" });
      // The fault says nothing of the value.
      expect(
        JSON.stringify({ ...(thrown as object), message: (thrown as Error).message }),
      ).not.toContain(tail || "never-empty");
    }
  });

  it("an empty page still has one page in all", () => {
    expect(toCustomerPage([], 1, 25, 0).pagination).toEqual({
      page: 1,
      per_page: 25,
      total: 0,
      total_pages: 1,
    });
    expect(toCustomerPage([], 9, 25, 51).pagination).toEqual({
      page: 9,
      per_page: 25,
      total: 51,
      total_pages: 3,
    });
  });

  it("the card: the contact, the notes and the revision", () => {
    expect(toCustomerCard(row({ channel_phone: "+00987" }))).toEqual({
      id: CUSTOMER,
      organization_id: ORG,
      full_name: NAME,
      preferred_name: null,
      primary_phone: PHONE,
      channel_phone: "+00987",
      primary_email: EMAIL,
      notes_internal: NOTES,
      ai_opt_out: false,
      status: "active",
      revision: 3,
    });
  });

  it("the card passes on nothing the row holds beyond the declared fields", () => {
    const wide = {
      ...row(),
      created_at: "2026-01-01",
      risk_flags_json: { flag: true },
      preferences_json: {},
      consent_granted_at: null,
    } as CustomerRow;
    expect(Object.keys(toCustomerCard(wide)).sort()).toEqual(
      [
        "ai_opt_out",
        "channel_phone",
        "full_name",
        "id",
        "notes_internal",
        "organization_id",
        "preferred_name",
        "primary_email",
        "primary_phone",
        "revision",
        "status",
      ].sort(),
    );
  });

  it("an appointment, a fact or an export out of its format is a server fault that says nothing of it", () => {
    const appointment = {
      id: ORG,
      date: "2027-01-05",
      start_time: "09:00",
      service_name: "Test Service Quartz",
      professional_name: "Test Professional",
      status: "scheduled",
    };
    const faults = [
      () => toCustomerAppointmentPage([{ ...appointment, date: "05/01/2027" }], 1, 10, 1),
      () => toCustomerAppointmentPage([{ ...appointment, start_time: "24:00" }], 1, 10, 1),
      () => toCustomerAppointmentPage([{ ...appointment, status: "Quartz" }], 1, 10, 1),
      () => toCustomerFactList([{ source_type: "Quartz" } as FactRow]),
      () => toCustomerProfile(row({ status: "Quartz" }), []),
      () =>
        toCustomerExport({
          schema_version: "1.0.0-poc",
          generated_at: "2027-01-05T12:00:00.000Z",
          organization_id: ORG,
          customer: row(),
          facts: [],
          messages: ["Quartz"] as never[],
          audit_events: [],
        }),
    ];
    for (const fault of faults) {
      let thrown: unknown;
      try {
        fault();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toMatchObject({ code: "INTERNAL" });
      expect((thrown as Error).message).not.toMatch(/Quartz|Zircon/);
    }
  });

  it("a stored status the contract does not know is a server fault", () => {
    let thrown: unknown;
    try {
      toCustomerCard(row({ status: "vip" }));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ code: "INTERNAL" });
    expect((thrown as Error).message).not.toContain(NAME);
  });
});
