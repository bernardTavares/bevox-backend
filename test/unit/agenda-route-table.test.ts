/**
 * Unit — the agenda's route table (src/modules/agenda/route-table.ts), its
 * formats (schemas.ts) and its mount (routes.ts):
 *
 *  - the three reads, each once, with the minimum the rules give them;
 *  - the mount: every route behind the actor guard, the scope guard and the
 *    role guard with its minimum and the module `agenda`, in that order, and
 *    a route that writes behind the idempotency guard after them; the caller
 *    of each kind of actor, with how much of the agenda it reaches: decided
 *    by the role the guard established and tied to the caller's own
 *    membership, never to anything of the request;
 *  - what each `handle` does with its params and query: parsed with the
 *    module's schemas (a bad one throws the Zod error the error handler turns
 *    into a 400, before the service runs), the service called with the
 *    caller, the answer built field by field by the `to*` builder;
 *  - the period of a list (both ends or neither, a week at most) and of a
 *    summary (both, six weeks at most);
 *  - the answers: days and times as strict texts, the price in cents, and
 *    never a key that was not declared.
 *
 * The service is replaced here; the real one runs in the integration test.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listAppointments: vi.fn(),
  summarizeAppointments: vi.fn(),
  readAppointment: vi.fn(),
}));
vi.mock("@/modules/agenda/service.js", () => svc);

import { AGENDA_MINIMUM, type AgendaCaller } from "@/modules/agenda/policy.js";
import type { AppointmentRow } from "@/modules/agenda/repository.js";
import {
  AGENDA_MODULE,
  AGENDA_ROUTES,
  type AgendaRoute,
  type AgendaRouteContext,
} from "@/modules/agenda/route-table.js";
import {
  AGENDA_ORGANIZATION_PREFIX,
  agendaRoutes,
  organizationAgendaCaller,
} from "@/modules/agenda/routes.js";
import {
  agendaAppointmentParamsSchema,
  agendaListQuerySchema,
  agendaSummaryQuerySchema,
  toAgendaAppointment,
  toAgendaAppointmentRead,
  toAgendaAppointmentList,
  toAgendaSummary,
} from "@/modules/agenda/schemas.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const OTHER_ORG = "00000000-0000-7000-8000-0000000000c2";
const APPOINTMENT = "00000000-0000-7000-8000-0000000000b1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PERSON_MEMBERSHIP = "00000000-0000-7000-8000-0000000000a2";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000f1";
const SERVICE = "00000000-0000-7000-8000-000000000091";
const CUSTOMER = "00000000-0000-7000-8000-000000000081";

const CALLER: AgendaCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
  reach: { kind: "organization" },
};

function row(over: Partial<AppointmentRow> = {}): AppointmentRow {
  return {
    id: APPOINTMENT,
    date: "2027-01-12",
    start_time: "21:30",
    end_time: "22:15",
    start_at: "2027-01-13T00:30:00.000Z",
    end_at: "2027-01-13T01:15:00.000Z",
    status: "scheduled",
    source: "manual",
    service_id: SERVICE,
    service_name: "Example service",
    service_duration_minutes: 45,
    service_price_amount: "90.00",
    service_currency: "BRL",
    professional_id: PROFESSIONAL,
    professional_name: "Example professional",
    customer_id: CUSTOMER,
    customer_name: "Example customer",
    customer_phone: "+00 0000 0000",
    cancellation_reason: null,
    ...over,
  };
}

const label = (r: AgendaRoute) => `${r.method} ${r.path}`;
const route = (name: string) => {
  const found = AGENDA_ROUTES.find((r) => label(r) === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const ctx = (over: Partial<AgendaRouteContext> = {}): AgendaRouteContext => ({
  organizationId: ORG,
  params: {},
  query: {},
  body: undefined,
  idempotencyKey: undefined,
  caller: CALLER,
  ...over,
});

/** The three reads of this file; the routes that write come with their own tests. */
const READS = ["GET /appointments", "GET /summary", "GET /appointments/:id"];

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
});

describe("the table", () => {
  it("has the three reads, each once, open to the lowest role", () => {
    const reads = AGENDA_ROUTES.filter((r) => READS.includes(label(r)));
    expect(reads.map((r) => [r.method, r.path, r.minimum, r.write])).toEqual([
      ["GET", "/appointments", "professional_viewer", false],
      ["GET", "/summary", "professional_viewer", false],
      ["GET", "/appointments/:id", "professional_viewer", false],
    ]);
    expect(new Set(AGENDA_ROUTES.map(label)).size).toBe(AGENDA_ROUTES.length);
    expect(Object.isFrozen(AGENDA_ROUTES)).toBe(true);
    expect(AGENDA_MODULE).toBe("agenda");
    expect(AGENDA_MINIMUM.read).toBe("professional_viewer");
    for (const r of AGENDA_ROUTES) {
      // A read never writes; whatever is not a GET goes behind the idempotency guard.
      expect(r.write, label(r)).toBe(r.method !== "GET");
    }
  });

  it("opens to a professional_viewer nothing but the three reads", () => {
    const open = AGENDA_ROUTES.filter((r) => r.minimum === "professional_viewer").map(label);
    expect(open).toEqual(READS);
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
    await agendaRoutes(app as unknown as FastifyInstance, {});
    return { app, mounted, actorGuard, scopeGuard, idempotencyGuard };
  }

  it("puts every route behind the actor, the scope and the role guard, in that order", async () => {
    const { app, mounted, actorGuard, scopeGuard, idempotencyGuard } = await mount();
    expect(AGENDA_ORGANIZATION_PREFIX).toBe("/api/v1/organizations/:organization_id/agenda");
    expect(mounted.map((m) => `${m.method} ${m.url}`)).toEqual(
      AGENDA_ROUTES.map((r) => `${r.method} ${AGENDA_ORGANIZATION_PREFIX}${r.path}`),
    );
    // Every kind of caller is taken: the guard is asked for nothing narrower.
    expect(app.requireOrganizationActor).toHaveBeenCalledWith();
    mounted.forEach((m, index) => {
      const r = AGENDA_ROUTES[index]!;
      expect(m.preHandler[0], label(r)).toBe(actorGuard);
      expect(m.preHandler[1], label(r)).toBe(scopeGuard);
      expect(m.preHandler[2], label(r)).toEqual({
        role: { minimum: r.minimum, module: "agenda" },
      });
      // A write: the idempotency guard last, so a caller refused by its role
      // never gets a stored answer. A read: nothing after the role.
      expect(m.preHandler.slice(3), label(r)).toEqual(r.write ? [idempotencyGuard] : []);
    });
  });

  const loginRequest = (role: unknown, over: Record<string, unknown> = {}) =>
    ({
      orgActor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP },
      orgRole: role,
      ...over,
    }) as unknown as FastifyRequest;

  const personRequest = (role: unknown, over: Record<string, unknown> = {}) =>
    ({
      orgActor: {
        kind: "partner_person",
        organization_id: ORG,
        // What the token asks: never what decides.
        role: "owner",
        actor_id: PARTNER_PERSON,
        partner_id: PARTNER,
        modules: ["agenda"],
      },
      orgRole: role,
      partnerPersonAccess: {
        organization_id: ORG,
        access: { membership_id: PERSON_MEMBERSHIP, status: "active" },
      },
      ...over,
    }) as unknown as FastifyRequest;

  it("a login reaches by the role the guard read, tied to its own membership", () => {
    const viewer = organizationAgendaCaller(loginRequest("professional_viewer"));
    expect(viewer.author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(viewer.reach).toEqual({ kind: "own", membershipId: MEMBERSHIP });
    expect(viewer.atLeast("professional_viewer")).toBe(true);
    expect(viewer.atLeast("operator")).toBe(false);
    for (const role of ["operator", "admin", "owner"]) {
      const caller = organizationAgendaCaller(loginRequest(role));
      expect(caller.reach, role).toEqual({ kind: "organization" });
      expect(caller.atLeast("operator"), role).toBe(true);
    }
  });

  it("the role of the login token decides nothing", () => {
    const req = loginRequest("professional_viewer");
    (req.orgActor as { role: string }).role = "owner";
    expect(organizationAgendaCaller(req).reach).toEqual({ kind: "own", membershipId: MEMBERSHIP });
  });

  it("a partner's person reaches by the role the guard crossed, tied to the membership its row points at", () => {
    // The token asks `owner`; the guard crossed it down to the stored role.
    const viewer = organizationAgendaCaller(personRequest("professional_viewer"));
    expect(viewer.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PARTNER_PERSON,
    });
    expect(viewer.reach).toEqual({ kind: "own", membershipId: PERSON_MEMBERSHIP });
    expect(viewer.atLeast("operator")).toBe(false);
    const operator = organizationAgendaCaller(personRequest("operator"));
    expect(operator.reach).toEqual({ kind: "organization" });
    expect(operator.atLeast("operator")).toBe(true);
  });

  it("a partner key reaches the whole agenda, and every minimum", () => {
    const key = organizationAgendaCaller({
      orgActor: {
        kind: "partner",
        organization_id: ORG,
        role: "",
        actor_id: PARTNER,
        partner_id: PARTNER,
        credential_prefix: "bvxp_test",
      },
      orgRole: "partner",
    } as unknown as FastifyRequest);
    expect(key.author).toEqual({
      kind: "partner",
      partnerId: PARTNER,
      credentialPrefix: "bvxp_test",
    });
    expect(key.reach).toEqual({ kind: "organization" });
    expect(key.atLeast("operator")).toBe(true);
  });

  it("builds no caller without what the guards set", () => {
    const refused: FastifyRequest[] = [
      // No actor, no role.
      {} as unknown as FastifyRequest,
      loginRequest(undefined),
      // A login without its membership, or with the role of a partner key.
      loginRequest("professional_viewer", {
        orgActor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: null },
      }),
      loginRequest("partner"),
      // A partner's person without the stored access the actor guard read, with
      // one read for another organization, or with the role of a partner key.
      personRequest("professional_viewer", { partnerPersonAccess: undefined }),
      personRequest("professional_viewer", {
        partnerPersonAccess: {
          organization_id: OTHER_ORG,
          access: { membership_id: PERSON_MEMBERSHIP, status: "active" },
        },
      }),
      personRequest("partner"),
      // A partner key without its prefix, or with a person's role.
      {
        orgActor: { kind: "partner", organization_id: ORG, role: "", actor_id: PARTNER },
        orgRole: "partner",
      } as unknown as FastifyRequest,
      {
        orgActor: {
          kind: "partner",
          organization_id: ORG,
          role: "",
          actor_id: PARTNER,
          partner_id: PARTNER,
          credential_prefix: "bvxp_test",
        },
        orgRole: "owner",
      } as unknown as FastifyRequest,
    ];
    refused.forEach((req, index) => {
      expect(() => organizationAgendaCaller(req), `case ${index}`).toThrow(AppError);
    });
  });

  it("a restricted partner's person whose row points at no membership is a fault, never the whole agenda", () => {
    const req = personRequest("professional_viewer", {
      partnerPersonAccess: {
        organization_id: ORG,
        access: { membership_id: "", status: "active" },
      },
    });
    expect(() => organizationAgendaCaller(req)).toThrow(AppError);
  });

  it("the handler hands the request's parts to the route and sends its answer", async () => {
    const { mounted } = await mount();
    svc.readAppointment.mockResolvedValue({ appointment: row(), replacedBy: null });
    const index = AGENDA_ROUTES.findIndex((r) => label(r) === "GET /appointments/:id");
    const definition = mounted[index] as unknown as {
      handler(req: FastifyRequest, reply: unknown): Promise<unknown>;
    };
    const sent: Array<{ status: number; body: unknown }> = [];
    const reply = {
      status: (status: number) => ({ send: (body: unknown) => sent.push({ status, body }) }),
    };
    const req = {
      ...loginRequest("professional_viewer"),
      organizationId: ORG,
      params: { organization_id: ORG, id: APPOINTMENT },
      query: {},
      headers: {},
      body: undefined,
    } as unknown as FastifyRequest;
    await definition.handler(req, reply);
    expect(sent).toEqual([{ status: 200, body: toAgendaAppointmentRead(row(), null) }]);
    const [organizationId, appointmentId, caller] = svc.readAppointment.mock.calls[0]!;
    expect([organizationId, appointmentId]).toEqual([ORG, APPOINTMENT]);
    expect((caller as AgendaCaller).reach).toEqual({ kind: "own", membershipId: MEMBERSHIP });
    // No organization on the request (the scope guard did not run): nothing is read.
    svc.readAppointment.mockClear();
    await expect(
      definition.handler({ ...req, organizationId: undefined } as unknown as FastifyRequest, reply),
    ).rejects.toBeInstanceOf(AppError);
    expect(svc.readAppointment).not.toHaveBeenCalled();
  });
});

describe("what each route does", () => {
  const LIST_VIEW = {
    timezone: "America/Sao_Paulo",
    today: "2027-01-12",
    from: "2027-01-11",
    to: "2027-01-17",
    linked: true,
    items: [row()],
  };

  it("GET /appointments lists the period, or the week when no period comes", async () => {
    svc.listAppointments.mockResolvedValue(LIST_VIEW);
    const res = await route("GET /appointments").handle(ctx());
    expect(svc.listAppointments).toHaveBeenLastCalledWith(ORG, {}, CALLER);
    expect(res).toEqual({ status: 200, body: toAgendaAppointmentList(LIST_VIEW) });

    const query = { from: "2027-01-11", to: "2027-01-17", professional_id: PROFESSIONAL };
    await route("GET /appointments").handle(ctx({ query }));
    expect(svc.listAppointments).toHaveBeenLastCalledWith(ORG, query, CALLER);
    // No query at all, as a request without one arrives.
    await route("GET /appointments").handle(ctx({ query: undefined }));
    expect(svc.listAppointments).toHaveBeenLastCalledWith(ORG, {}, CALLER);
  });

  it("GET /summary counts the period", async () => {
    const view = {
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      linked: true,
      days: [{ date: "2027-01-12", total: 2 }],
    };
    svc.summarizeAppointments.mockResolvedValue(view);
    const query = { from: "2026-12-28", to: "2027-02-07" };
    const res = await route("GET /summary").handle(ctx({ query }));
    expect(svc.summarizeAppointments).toHaveBeenCalledWith(ORG, query, CALLER);
    expect(res).toEqual({ status: 200, body: view });
  });

  it("GET /appointments/:id answers what the service read", async () => {
    const replacement = "00000000-0000-7000-8000-0000000000b9";
    svc.readAppointment.mockResolvedValue({ appointment: row(), replacedBy: replacement });
    const res = await route("GET /appointments/:id").handle(ctx({ params: { id: APPOINTMENT } }));
    expect(svc.readAppointment).toHaveBeenCalledWith(ORG, APPOINTMENT, CALLER);
    expect(res).toEqual({ status: 200, body: toAgendaAppointmentRead(row(), replacement) });
    // The one answer that says where a reschedule took the appointment, or that it took it nowhere.
    expect(res.body).toMatchObject({ replaced_by: replacement });
    expect(toAgendaAppointmentRead(row(), null)).toMatchObject({ replaced_by: null });
    expect(toAgendaAppointment(row())).not.toHaveProperty("replaced_by");
  });

  it("refuses a path id that is no UUID before the service runs", async () => {
    for (const id of ["not-a-uuid", "", "123", `${APPOINTMENT}x`]) {
      await expect(
        route("GET /appointments/:id").handle(ctx({ params: { id } })),
        id,
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(svc.readAppointment).not.toHaveBeenCalled();
  });

  it("refuses a period out of its format before the service runs", async () => {
    await expect(
      route("GET /appointments").handle(ctx({ query: { from: "2027-01-11" } })),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(route("GET /summary").handle(ctx({ query: {} }))).rejects.toBeInstanceOf(ZodError);
    await expect(route("GET /summary").handle(ctx({ query: undefined }))).rejects.toBeInstanceOf(
      ZodError,
    );
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("the period of a list", () => {
  const ok = (query: unknown) => agendaListQuerySchema.safeParse(query).success;

  it("takes both ends or neither, a week at most, and a professional", () => {
    expect(ok({})).toBe(true);
    expect(ok({ from: "2027-01-11", to: "2027-01-17" })).toBe(true);
    expect(ok({ from: "2027-01-12", to: "2027-01-12" })).toBe(true);
    expect(ok({ professional_id: PROFESSIONAL })).toBe(true);
    expect(ok({ from: "2027-01-11", to: "2027-01-17", professional_id: PROFESSIONAL })).toBe(true);
    // Any seven days, not only a week from Monday.
    expect(ok({ from: "2027-01-13", to: "2027-01-19" })).toBe(true);
    // Across a leap day.
    expect(ok({ from: "2028-02-26", to: "2028-03-03" })).toBe(true);
  });

  it("refuses one end alone, naming the one that is missing", () => {
    const onlyFrom = agendaListQuerySchema.safeParse({ from: "2027-01-11" });
    expect(onlyFrom.success).toBe(false);
    expect(onlyFrom.error?.issues.map((i) => i.path.join("."))).toEqual(["to"]);
    const onlyTo = agendaListQuerySchema.safeParse({ to: "2027-01-17" });
    expect(onlyTo.success).toBe(false);
    expect(onlyTo.error?.issues.map((i) => i.path.join("."))).toEqual(["from"]);
  });

  it("refuses what is no day, backwards, too long, repeated or no UUID", () => {
    for (const bad of [
      { from: "2027-01-11", to: "2027-01-18" },
      { from: "2027-01-12", to: "2027-01-11" },
      { from: "2027-02-29", to: "2027-03-01" },
      { from: "2027-02-27", to: "2027-02-30" },
      { from: "2027-1-11", to: "2027-01-17" },
      { from: "11/01/2027", to: "17/01/2027" },
      { from: "2027-01-11T00:00:00Z", to: "2027-01-17" },
      { from: "", to: "" },
      { from: "today", to: "today" },
      { from: ["2027-01-11", "2027-01-12"], to: "2027-01-17" },
      { from: "2027-01-11", to: "2027-01-17", professional_id: "not-a-uuid" },
      { from: "2027-01-11", to: "2027-01-17", professional_id: "" },
      { from: "2027-01-11", to: "2027-01-17", professional_id: [PROFESSIONAL, PROFESSIONAL] },
      { professional_id: "all" },
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("keeps only the keys it knows", () => {
    expect(agendaListQuerySchema.parse({ from: "2027-01-11", to: "2027-01-17", q: "x" })).toEqual({
      from: "2027-01-11",
      to: "2027-01-17",
    });
  });
});

describe("the period of a summary", () => {
  const ok = (query: unknown) => agendaSummaryQuerySchema.safeParse(query).success;

  it("takes both ends, six weeks at most", () => {
    expect(ok({ from: "2026-12-28", to: "2027-02-07" })).toBe(true);
    expect(ok({ from: "2027-01-12", to: "2027-01-12" })).toBe(true);
    expect(ok({ from: "2027-01-01", to: "2027-01-31", professional_id: PROFESSIONAL })).toBe(true);
  });

  it("refuses a missing end, what is no day, backwards, too long or no UUID", () => {
    for (const bad of [
      {},
      { from: "2027-01-01" },
      { to: "2027-01-31" },
      { from: "2026-12-28", to: "2027-02-08" },
      { from: "2027-01-31", to: "2027-01-01" },
      { from: "2027-02-29", to: "2027-03-01" },
      { from: "2027-01-01", to: "2027-01-32" },
      { from: "2027-01-01", to: "2027-01-31", professional_id: "not-a-uuid" },
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("the id of an appointment", () => {
  it("is a UUID", () => {
    expect(agendaAppointmentParamsSchema.parse({ organization_id: ORG, id: APPOINTMENT })).toEqual({
      id: APPOINTMENT,
    });
    expect(agendaAppointmentParamsSchema.safeParse({ id: "1" }).success).toBe(false);
    expect(agendaAppointmentParamsSchema.safeParse({}).success).toBe(false);
  });
});

describe("the answers", () => {
  it("an appointment leaves field by field, with the price in cents and replaces null", () => {
    expect(toAgendaAppointment(row())).toEqual({
      id: APPOINTMENT,
      date: "2027-01-12",
      start_time: "21:30",
      end_time: "22:15",
      start_at: "2027-01-13T00:30:00.000Z",
      end_at: "2027-01-13T01:15:00.000Z",
      status: "scheduled",
      source: "manual",
      service: {
        id: SERVICE,
        name: "Example service",
        duration_minutes: 45,
        price_cents: 9000,
        currency: "BRL",
      },
      professional: { id: PROFESSIONAL, name: "Example professional" },
      customer: { id: CUSTOMER, name: "Example customer", phone: "+00 0000 0000" },
      cancellation_reason: null,
      replaces: null,
    });
  });

  it("keeps the nulls of an appointment with no card, no name, no phone and no price", () => {
    const answer = toAgendaAppointment(
      row({
        customer_id: null,
        customer_name: null,
        customer_phone: null,
        service_price_amount: null,
        status: "cancelled",
        cancellation_reason: "Synthetic reason",
      }),
    );
    expect(answer.customer).toEqual({ id: null, name: null, phone: null });
    expect(answer.service.price_cents).toBeNull();
    expect(answer.cancellation_reason).toBe("Synthetic reason");
  });

  it("reads the price by its digits: never a cent lost", () => {
    for (const [stored, cents] of [
      ["1234.56", 123456],
      ["0.00", 0],
      ["0.10", 10],
      ["999999.99", 99999999],
      ["90", 9000],
    ] as const) {
      expect(toAgendaAppointment(row({ service_price_amount: stored })).service.price_cents).toBe(
        cents,
      );
    }
  });

  it("carries nothing that was not declared, whatever the row holds", () => {
    const loaded = {
      ...row(),
      customer_email: "customer@example.com",
      notes_internal: "Synthetic note",
      professional_email: "professional@example.com",
      professional_phone: "+00 1111 1111",
      organization_id: ORG,
      calendar_id: "00000000-0000-7000-8000-000000000071",
      metadata: { any: "thing" },
    } as AppointmentRow;
    const answer = toAgendaAppointment(loaded);
    expect(Object.keys(answer)).toEqual([
      "id",
      "date",
      "start_time",
      "end_time",
      "start_at",
      "end_at",
      "status",
      "source",
      "service",
      "professional",
      "customer",
      "cancellation_reason",
      "replaces",
    ]);
    expect(Object.keys(answer.professional)).toEqual(["id", "name"]);
    expect(Object.keys(answer.customer)).toEqual(["id", "name", "phone"]);
    expect(Object.keys(answer.service)).toEqual([
      "id",
      "name",
      "duration_minutes",
      "price_cents",
      "currency",
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/example\.com|Synthetic note|1111/);
  });

  it("a time that is not strictly HH:MM, a day that is none or an unknown status is a fault", () => {
    for (const bad of [
      row({ start_time: "21:30:00" }),
      row({ start_time: "9:30" }),
      row({ end_time: "24:00" }),
      row({ date: "12/01/2027" }),
      row({ start_at: "2027-01-13 00:30:00+00" }),
      row({ end_at: "2027-01-13T01:15:00Z" }),
      row({ status: "pending" }),
      row({ source: "import" }),
      row({ service_price_amount: "abc" }),
    ]) {
      expect(() => toAgendaAppointment(bad)).toThrow(AppError);
    }
  });

  it("a list says its time zone, its today and its period; a summary its days", () => {
    const list = toAgendaAppointmentList({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      from: "2027-01-11",
      to: "2027-01-17",
      linked: false,
      items: [],
    });
    expect(list).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      from: "2027-01-11",
      to: "2027-01-17",
      linked: false,
      items: [],
    });
    expect(() => toAgendaAppointmentList({ ...list, items: [], today: "tomorrow" })).toThrow(
      AppError,
    );
    expect(() => toAgendaAppointmentList({ ...list, items: [], from: "" })).toThrow(AppError);

    const summary = toAgendaSummary({
      timezone: "Asia/Tokyo",
      today: "2027-01-13",
      linked: true,
      days: [{ date: "2027-01-12", total: 3 }],
    });
    expect(summary).toEqual({
      timezone: "Asia/Tokyo",
      today: "2027-01-13",
      linked: true,
      days: [{ date: "2027-01-12", total: 3 }],
    });
    // Only the days that have some: a day with none is never answered.
    expect(() => toAgendaSummary({ ...summary, days: [{ date: "2027-01-12", total: 0 }] })).toThrow(
      AppError,
    );
  });
});
