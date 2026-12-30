/**
 * Unit — the professionals' route table
 * (src/modules/professionals/route-table.ts), its mount (routes.ts) and its
 * answers (schemas.ts):
 *
 *  - the five routes, each once, with the minimum the policy gives it:
 *    reads ask `operator`, writes `admin`; a write is a POST, a PATCH or a
 *    DELETE, a read a GET;
 *  - what each `handle` does with its params, query and body: parsed with
 *    the module's schemas (a bad one throws the Zod error the error handler
 *    turns into a 400, before the service runs), the service called with the
 *    caller, the answer built by the `to*` builder;
 *  - the answers: built field by field, so a professional's e-mail and phone
 *    never leave, whatever the service hands over; times as `HH:MM`; the
 *    seven days of a list's line;
 *  - the mount: every route gets the guards in their order (the actor of
 *    every kind, the scope, the role with the module `professionals`), and
 *    every write the idempotency guard after them;
 *  - the caller of each kind of actor: a partner key reaches every minimum,
 *    a partner's person and a login are judged by the role the guard set.
 *
 * The service is replaced here; the real one runs in
 * professionals-service.test.ts and in the integration tests.
 */
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listProfessionals: vi.fn(),
  getProfessional: vi.fn(),
  createProfessional: vi.fn(),
  updateProfessional: vi.fn(),
  deactivateProfessional: vi.fn(),
}));
vi.mock("@/modules/professionals/service.js", () => svc);

import {
  PROFESSIONALS_MINIMUM,
  PROFESSIONALS_MODULE,
  type ProfessionalsCaller,
} from "@/modules/professionals/policy.js";
import type { ProfessionalRow } from "@/modules/professionals/repository.js";
import {
  PROFESSIONALS_ROUTES,
  type ProfessionalsRoute,
  type ProfessionalsRouteContext,
} from "@/modules/professionals/route-table.js";
import {
  organizationProfessionalsCaller,
  PROFESSIONALS_ORGANIZATION_PREFIX,
  professionalsRoutes,
} from "@/modules/professionals/routes.js";
import {
  type ProfessionalCardView,
  type ProfessionalSummaryView,
  toProfessionalCard,
  toProfessionalList,
} from "@/modules/professionals/schemas.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const SERVICE = "00000000-0000-7000-8000-0000000000a7";
const NAME = "Test Professional";
const EMAIL = "professional@example.com";
const PHONE = "+00 0000 0000";

const CALLER: ProfessionalsCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
};

function row(over: Partial<ProfessionalRow> = {}): ProfessionalRow {
  return {
    id: ID,
    organization_id: ORG,
    name: NAME,
    role_type: "provider",
    bio: null,
    is_bookable: true,
    can_take_handoffs: false,
    is_active: true,
    revision: 4,
    ...over,
  };
}

/** A row as a careless read would hand it over: with the contact on it. */
function rowWithContact(): ProfessionalRow {
  return { ...row(), email: EMAIL, phone: PHONE } as ProfessionalRow;
}

function cardView(over: Partial<ProfessionalCardView> = {}): ProfessionalCardView {
  return {
    professional: row(),
    timezone: "America/Sao_Paulo",
    hours: [
      {
        professional_id: ID,
        day_of_week: 2,
        start_time: "09:00:00",
        end_time: "18:00:00",
        break_start: null,
        break_end: null,
      },
      {
        professional_id: ID,
        day_of_week: 1,
        start_time: "08:30:00",
        end_time: "17:00:00",
        break_start: "12:00:00",
        break_end: "13:00:00",
      },
    ],
    services: [{ id: SERVICE, name: "Test Service", is_active: true }],
    ...over,
  };
}

function summaryView(over: Partial<ProfessionalSummaryView> = {}): ProfessionalSummaryView {
  return { professional: row(), hours: cardView().hours, ...over };
}

function route(method: ProfessionalsRoute["method"], path: string): ProfessionalsRoute {
  const found = PROFESSIONALS_ROUTES.find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found;
}

function ctx(over: Partial<ProfessionalsRouteContext> = {}): ProfessionalsRouteContext {
  return { organizationId: ORG, params: {}, query: {}, body: undefined, caller: CALLER, ...over };
}

async function zodRefusal(promise: Promise<unknown>): Promise<ZodError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ZodError);
    // What was sent is never repeated in what the error handler answers.
    const answered = JSON.stringify((err as ZodError).issues.map((i) => [i.path, i.message]));
    for (const personal of [EMAIL, PHONE, "not-an-email@"])
      expect(answered).not.toContain(personal);
    return err as ZodError;
  }
  throw new Error("expected a Zod error");
}

function expectServiceNotCalled(): void {
  for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
  svc.listProfessionals.mockResolvedValue([summaryView()]);
  svc.getProfessional.mockResolvedValue(cardView());
  svc.createProfessional.mockResolvedValue(cardView());
  svc.updateProfessional.mockResolvedValue(cardView());
  svc.deactivateProfessional.mockResolvedValue(undefined);
});

describe("the table", () => {
  it("has the five routes, each once, with the minimum the policy gives it", () => {
    expect(
      PROFESSIONALS_ROUTES.map((r) => `${r.method} ${r.path} ${r.minimum} ${r.write}`),
    ).toEqual([
      "GET  operator false",
      "POST  admin true",
      "GET /:id operator false",
      "PATCH /:id admin true",
      "DELETE /:id admin true",
    ]);
    expect(route("GET", "").minimum).toBe(PROFESSIONALS_MINIMUM.read);
    expect(route("GET", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.read);
    expect(route("POST", "").minimum).toBe(PROFESSIONALS_MINIMUM.create);
    expect(route("PATCH", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.update);
    expect(route("DELETE", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.deactivate);
  });

  it("a read is a GET and writes nothing; every other method is a write", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      expect(r.write, `${r.method} ${r.path}`).toBe(r.method !== "GET");
      // No write is open to the role that only reads.
      if (r.write) expect(r.minimum, `${r.method} ${r.path}`).toBe("admin");
    }
  });

  it("is frozen, and mounted under the organization's professionals", () => {
    expect(Object.isFrozen(PROFESSIONALS_ROUTES)).toBe(true);
    expect(PROFESSIONALS_ORGANIZATION_PREFIX).toBe(
      "/api/v1/organizations/:organization_id/professionals",
    );
    expect(PROFESSIONALS_MODULE).toBe("professionals");
  });
});

describe("the mount", () => {
  it("gives every route the guards in their order, with the module, and the writes the idempotency guard", async () => {
    const registered: Array<{ method: string; url: string; preHandler: unknown[] }> = [];
    const actorGuard = vi.fn(() => "actor");
    const scopeGuard = vi.fn(() => "scope");
    const idempotencyGuard = vi.fn(() => "idempotency");
    const app = {
      requireOrganizationActor: actorGuard,
      requireOrganizationScope: scopeGuard,
      requireIdempotency: idempotencyGuard,
      // The guard a route gets says what it was asked.
      requireOrganizationRole: (requirement: unknown) => ({ role: requirement }),
      route: (options: { method: string; url: string; preHandler: unknown[] }) => {
        registered.push(options);
      },
    };
    await professionalsRoutes(app as unknown as FastifyInstance, {});

    expect(registered.map((r) => [r.method, r.url, r.preHandler])).toEqual(
      PROFESSIONALS_ROUTES.map((r) => [
        r.method,
        `/api/v1/organizations/:organization_id/professionals${r.path}`,
        [
          "actor",
          "scope",
          { role: { minimum: r.minimum, module: "professionals" } },
          ...(r.write ? ["idempotency"] : []),
        ],
      ]),
    );
    // Every kind of actor: the guard is not narrowed to a login.
    expect(actorGuard).toHaveBeenCalledWith();
    // No route is mounted without the role guard, and none skips the module.
    for (const r of registered) {
      expect(r.preHandler.slice(0, 2), r.url).toEqual(["actor", "scope"]);
      expect(r.preHandler[2], r.url).toMatchObject({ role: { module: PROFESSIONALS_MODULE } });
    }
  });
});

describe("GET (the list)", () => {
  it("reads active=true and active=false, and no filter when it is absent", async () => {
    const list = route("GET", "");
    await list.handle(ctx({ query: { active: "true" } }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, { active: true }, CALLER);
    await list.handle(ctx({ query: { active: "false" } }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, { active: false }, CALLER);
    await list.handle(ctx({ query: {} }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, {}, CALLER);
    await list.handle(ctx({ query: undefined }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, {}, CALLER);
  });

  it("another value of active is a 400, before the service", async () => {
    for (const active of ["yes", "1", "", "TRUE"]) {
      await zodRefusal(route("GET", "").handle(ctx({ query: { active } })));
    }
    expectServiceNotCalled();
  });

  it("answers each professional with its seven days, and never its e-mail or phone", async () => {
    svc.listProfessionals.mockResolvedValue([
      summaryView({ professional: rowWithContact() }),
      summaryView({ professional: row({ id: SERVICE, name: "No Hours" }), hours: [] }),
    ]);
    const res = await route("GET", "").handle(ctx());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        {
          id: ID,
          organization_id: ORG,
          name: NAME,
          role_type: "provider",
          bio: null,
          is_bookable: true,
          can_take_handoffs: false,
          is_active: true,
          revision: 4,
          hours_summary: [
            { day_of_week: 0, start_time: null, end_time: null },
            { day_of_week: 1, start_time: "08:30", end_time: "17:00" },
            { day_of_week: 2, start_time: "09:00", end_time: "18:00" },
            { day_of_week: 3, start_time: null, end_time: null },
            { day_of_week: 4, start_time: null, end_time: null },
            { day_of_week: 5, start_time: null, end_time: null },
            { day_of_week: 6, start_time: null, end_time: null },
          ],
        },
        expect.objectContaining({
          id: SERVICE,
          hours_summary: Array.from({ length: 7 }, (_, day) => ({
            day_of_week: day,
            start_time: null,
            end_time: null,
          })),
        }),
      ],
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain(PHONE);
    expect(text).not.toMatch(/"(email|phone)"/);
  });
});

describe("POST (a creation)", () => {
  it("takes only a name, trimmed, and answers 201 with the card", async () => {
    const res = await route("POST", "").handle(ctx({ body: { name: `  ${NAME} ` } }));
    expect(svc.createProfessional).toHaveBeenCalledWith(ORG, { name: NAME }, CALLER);
    expect(res.status).toBe(201);
    expect(res.body).toEqual(toProfessionalCard(cardView()));
  });

  it("still takes what an older caller sends, the contact included", async () => {
    const body = {
      name: NAME,
      is_bookable: false,
      role_type: "operator",
      email: EMAIL,
      phone: PHONE,
      bio: "A short text",
      can_take_handoffs: true,
    };
    const res = await route("POST", "").handle(ctx({ body }));
    expect(svc.createProfessional).toHaveBeenCalledWith(ORG, body, CALLER);
    expect(JSON.stringify(res.body)).not.toContain(EMAIL);
  });

  it("refuses a body out of its format, before the service", async () => {
    const bad: unknown[] = [
      undefined,
      {},
      { name: "" },
      { name: "   " },
      { name: "x".repeat(201) },
      { name: 7 },
      { name: NAME, role_type: "owner" },
      { name: NAME, email: "not-an-email@" },
      { name: NAME, email: null },
      { name: NAME, phone: "0".repeat(41) },
      { name: NAME, bio: "x".repeat(4001) },
      { name: NAME, is_bookable: "yes" },
      { name: NAME, is_active: false },
      { name: NAME, revision: 9 },
      { name: NAME, organization_id: ORG },
      { name: NAME, membership_id: MEMBERSHIP },
    ];
    for (const body of bad) await zodRefusal(route("POST", "").handle(ctx({ body })));
    expectServiceNotCalled();
  });
});

describe("GET /:id (the card)", () => {
  it("answers the card: the fields, the time zone, the hours by day and the services", async () => {
    svc.getProfessional.mockResolvedValue(cardView({ professional: rowWithContact() }));
    const res = await route("GET", "/:id").handle(ctx({ params: { id: ID } }));
    expect(svc.getProfessional).toHaveBeenCalledWith(ORG, ID, CALLER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: ID,
      organization_id: ORG,
      name: NAME,
      role_type: "provider",
      bio: null,
      is_bookable: true,
      can_take_handoffs: false,
      is_active: true,
      revision: 4,
      timezone: "America/Sao_Paulo",
      hours: [
        {
          day_of_week: 1,
          start_time: "08:30",
          end_time: "17:00",
          break_start: "12:00",
          break_end: "13:00",
        },
        {
          day_of_week: 2,
          start_time: "09:00",
          end_time: "18:00",
          break_start: null,
          break_end: null,
        },
      ],
      services: [{ id: SERVICE, name: "Test Service", is_active: true }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/email|phone/);
  });

  it("an id that is no UUID is a 400, before the service", async () => {
    for (const id of ["1", "not-a-uuid", `${ID}0`]) {
      await zodRefusal(route("GET", "/:id").handle(ctx({ params: { id } })));
      await zodRefusal(
        route("PATCH", "/:id").handle(
          ctx({ params: { id }, body: { base_revision: 1, name: "x" } }),
        ),
      );
      await zodRefusal(route("DELETE", "/:id").handle(ctx({ params: { id } })));
    }
    expectServiceNotCalled();
  });
});

describe("PATCH /:id (a change)", () => {
  it("hands the revision and the fields sent to the service, and answers the card", async () => {
    const body = { base_revision: 4, name: ` ${NAME} `, is_bookable: false, email: null };
    const res = await route("PATCH", "/:id").handle(ctx({ params: { id: ID }, body }));
    expect(svc.updateProfessional).toHaveBeenCalledWith(
      ORG,
      ID,
      { base_revision: 4, name: NAME, is_bookable: false, email: null },
      CALLER,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual(toProfessionalCard(cardView()));
  });

  it("refuses a body without the revision, with nothing to change or out of its format", async () => {
    const bad: unknown[] = [
      undefined,
      {},
      { name: NAME },
      { base_revision: 4 },
      { base_revision: 0, name: NAME },
      { base_revision: 1.5, name: NAME },
      { base_revision: "4", name: NAME },
      { base_revision: 4, name: "" },
      { base_revision: 4, name: "  " },
      { base_revision: 4, name: null },
      { base_revision: 4, email: "not-an-email@" },
      { base_revision: 4, role_type: "admin" },
      { base_revision: 4, is_active: "no" },
      { base_revision: 4, revision: 9 },
      { base_revision: 4, name: NAME, organization_id: ORG },
      { base_revision: 4, membership_id: MEMBERSHIP },
    ];
    for (const body of bad) {
      await zodRefusal(route("PATCH", "/:id").handle(ctx({ params: { id: ID }, body })));
    }
    expectServiceNotCalled();
  });
});

describe("DELETE /:id (a deactivation)", () => {
  it("takes no body and no revision, and answers { ok: true }", async () => {
    const res = await route("DELETE", "/:id").handle(ctx({ params: { id: ID } }));
    expect(svc.deactivateProfessional).toHaveBeenCalledWith(ORG, ID, CALLER);
    expect(res).toEqual({ status: 200, body: { ok: true } });
  });
});

describe("the answers", () => {
  it("a list of none is an empty list", () => {
    expect(toProfessionalList([])).toEqual({ items: [] });
  });

  it("a value of the wrong shape is a server fault, never an answer", () => {
    const broken = cardView({ professional: row({ revision: 0 }) });
    expect(() => toProfessionalCard(broken)).toThrowError(/unexpected/);
    const strange = cardView({
      professional: row({ role_type: "boss" as ProfessionalRow["role_type"] }),
    });
    expect(() => toProfessionalCard(strange)).toThrowError(/unexpected/);
  });
});

describe("the caller of each kind of actor", () => {
  it("a partner key: the partner as author, with its key's prefix, reaching every minimum", () => {
    const caller = organizationProfessionalsCaller(
      {
        kind: "partner",
        organization_id: ORG,
        role: "",
        actor_id: PARTNER,
        partner_id: PARTNER,
        credential_prefix: "pk_test",
      },
      "partner",
    );
    expect(caller.author).toEqual({
      kind: "partner",
      partnerId: PARTNER,
      credentialPrefix: "pk_test",
    });
    expect(caller.atLeast("operator")).toBe(true);
    expect(caller.atLeast("admin")).toBe(true);
  });

  it("a partner's person: judged by the role the guard set, never by its token's", () => {
    const actor = {
      kind: "partner_person" as const,
      organization_id: ORG,
      role: "owner",
      actor_id: PARTNER_PERSON,
      partner_id: PARTNER,
      modules: ["professionals"],
    };
    const operator = organizationProfessionalsCaller(actor, "operator");
    expect(operator.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PARTNER_PERSON,
    });
    expect(operator.atLeast("operator")).toBe(true);
    expect(operator.atLeast("admin")).toBe(false);
    expect(organizationProfessionalsCaller(actor, "admin").atLeast("admin")).toBe(true);
    expect(organizationProfessionalsCaller(actor, "professional_viewer").atLeast("operator")).toBe(
      false,
    );
  });

  it("a login: its membership as author, judged by the role the guard set", () => {
    const actor = {
      kind: "bevox_user" as const,
      organization_id: ORG,
      role: "owner",
      actor_id: MEMBERSHIP,
    };
    const caller = organizationProfessionalsCaller(actor, "operator");
    expect(caller.author).toEqual({ kind: "user", userId: MEMBERSHIP });
    expect(caller.atLeast("operator")).toBe(true);
    expect(caller.atLeast("admin")).toBe(false);
    expect(organizationProfessionalsCaller(actor, "owner").atLeast("admin")).toBe(true);
  });

  it("refuses a request the guards did not go through, and a partner without its key's prefix", () => {
    expect(() => organizationProfessionalsCaller(undefined, undefined)).toThrowError(
      /Authentication required/,
    );
    expect(() =>
      organizationProfessionalsCaller(
        { kind: "bevox_user", organization_id: ORG, role: "owner", actor_id: MEMBERSHIP },
        undefined,
      ),
    ).toThrowError(/Authentication required/);
    expect(() =>
      organizationProfessionalsCaller(
        { kind: "partner", organization_id: ORG, role: "", actor_id: PARTNER, partner_id: PARTNER },
        "partner",
      ),
    ).toThrowError(/partner/);
  });
});
