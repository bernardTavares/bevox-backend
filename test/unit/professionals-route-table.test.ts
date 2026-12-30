/**
 * Unit — the professionals' route table
 * (src/modules/professionals/route-table.ts), its mount (routes.ts) and its
 * answers (schemas.ts):
 *
 *  - the ten routes, each once, with the minimum the policy gives it:
 *    reads ask `operator`, writes `admin`; a write is a POST, a PATCH, a PUT
 *    or a DELETE, a read a GET;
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
 *  - the two PUTs: the working week and the services attended, each with
 *    the revision the caller read; a week or a list out of its format, or
 *    against the rules of a week, is a 400 before the service runs;
 *  - the days off and blocked periods: a whole day or a period with both its
 *    times, and nothing between the two.
 *
 * The service is replaced here; the real one runs in
 * professionals-service.test.ts, professionals-hours.test.ts,
 * professionals-links.test.ts and in the integration tests.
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
  setProfessionalHours: vi.fn(),
  setProfessionalServices: vi.fn(),
  listTimeOff: vi.fn(),
  addTimeOff: vi.fn(),
  deleteTimeOff: vi.fn(),
}));
vi.mock("@/modules/professionals/service.js", () => svc);
vi.mock("@/modules/professionals/hours.js", () => ({
  setProfessionalHours: svc.setProfessionalHours,
}));
vi.mock("@/modules/professionals/links.js", () => ({
  setProfessionalServices: svc.setProfessionalServices,
}));
vi.mock("@/modules/professionals/time-off.js", () => ({
  listTimeOff: svc.listTimeOff,
  addTimeOff: svc.addTimeOff,
  deleteTimeOff: svc.deleteTimeOff,
}));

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
  svc.setProfessionalHours.mockResolvedValue(cardView());
  svc.setProfessionalServices.mockResolvedValue(cardView());
});

describe("the table", () => {
  it("has the ten routes, each once, with the minimum the policy gives it", () => {
    expect(
      PROFESSIONALS_ROUTES.map((r) => `${r.method} ${r.path} ${r.minimum} ${r.write}`),
    ).toEqual([
      "GET  operator false",
      "POST  admin true",
      "GET /:id operator false",
      "PATCH /:id admin true",
      "DELETE /:id admin true",
      "PUT /:id/hours admin true",
      "PUT /:id/services admin true",
      "GET /:id/time-off operator false",
      "POST /:id/time-off admin true",
      "DELETE /:id/time-off/:time_off_id admin true",
    ]);
    expect(route("GET", "").minimum).toBe(PROFESSIONALS_MINIMUM.read);
    expect(route("GET", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.read);
    expect(route("POST", "").minimum).toBe(PROFESSIONALS_MINIMUM.create);
    expect(route("PATCH", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.update);
    expect(route("DELETE", "/:id").minimum).toBe(PROFESSIONALS_MINIMUM.deactivate);
    expect(route("PUT", "/:id/hours").minimum).toBe(PROFESSIONALS_MINIMUM.set_hours);
    expect(route("PUT", "/:id/services").minimum).toBe(PROFESSIONALS_MINIMUM.set_services);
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
      await zodRefusal(
        route("PUT", "/:id/hours").handle(
          ctx({ params: { id }, body: { base_revision: 1, days: [] } }),
        ),
      );
      await zodRefusal(
        route("PUT", "/:id/services").handle(
          ctx({ params: { id }, body: { base_revision: 1, service_ids: [] } }),
        ),
      );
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

describe("PUT /:id/hours (the working week)", () => {
  const monday = { day_of_week: 1, start_time: "09:00", end_time: "18:00" };

  it("hands the revision and the week to the service, as it was sent, and answers the card", async () => {
    const body = {
      base_revision: 4,
      days: [
        { ...monday, break_start: "12:00", break_end: "13:00" },
        { day_of_week: 6, start_time: "08:00", end_time: "12:00", break_start: null },
      ],
    };
    const res = await route("PUT", "/:id/hours").handle(ctx({ params: { id: ID }, body }));
    expect(svc.setProfessionalHours).toHaveBeenCalledTimes(1);
    expect(svc.setProfessionalHours).toHaveBeenCalledWith(ORG, ID, body, CALLER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(toProfessionalCard(cardView()));
  });

  it("takes a week with no working day, and one of the seven", async () => {
    await route("PUT", "/:id/hours").handle(
      ctx({ params: { id: ID }, body: { base_revision: 1, days: [] } }),
    );
    expect(svc.setProfessionalHours).toHaveBeenLastCalledWith(
      ORG,
      ID,
      { base_revision: 1, days: [] },
      CALLER,
    );
    const seven = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ ...monday, day_of_week: day }));
    await route("PUT", "/:id/hours").handle(
      ctx({ params: { id: ID }, body: { base_revision: 1, days: seven } }),
    );
    expect(svc.setProfessionalHours).toHaveBeenCalledTimes(2);
  });

  it("refuses a body out of its format, before the service", async () => {
    const bad: unknown[] = [
      undefined,
      {},
      { days: [monday] },
      { base_revision: 4 },
      { base_revision: 0, days: [monday] },
      { base_revision: "4", days: [monday] },
      { base_revision: 4, days: null },
      { base_revision: 4, days: monday },
      { base_revision: 4, days: [null] },
      { base_revision: 4, days: [{ day_of_week: 1, start_time: "09:00" }] },
      { base_revision: 4, days: [{ start_time: "09:00", end_time: "18:00" }] },
      { base_revision: 4, days: [{ ...monday, day_of_week: "1" }] },
      { base_revision: 4, days: [{ ...monday, start_time: 900 }] },
      { base_revision: 4, days: [{ ...monday, start_time: null }] },
      { base_revision: 4, days: [{ ...monday, break_start: 12 }] },
      { base_revision: 4, days: [{ ...monday, note: "a word" }] },
      { base_revision: 4, days: [{ ...monday, professional_id: SERVICE }] },
      { base_revision: 4, days: [{ ...monday, organization_id: ORG }] },
      { base_revision: 4, days: [monday], organization_id: ORG },
      { base_revision: 4, days: [monday], timezone: "America/Sao_Paulo" },
      { base_revision: 4, days: [monday], name: NAME },
    ];
    for (const body of bad) {
      await zodRefusal(route("PUT", "/:id/hours").handle(ctx({ params: { id: ID }, body })));
    }
    expectServiceNotCalled();
  });

  it("refuses a week against its rules, naming the day and the field, before the service", async () => {
    const cases: Array<[unknown[], string[]]> = [
      [[monday, monday], ["days.1.day_of_week"]],
      [[{ ...monday, day_of_week: 7 }], ["days.0.day_of_week"]],
      [[{ ...monday, day_of_week: -1 }], ["days.0.day_of_week"]],
      [[{ ...monday, day_of_week: 1.5 }], ["days.0.day_of_week"]],
      [[{ ...monday, start_time: "09:01" }], ["days.0.start_time"]],
      [[{ ...monday, start_time: "9:00" }], ["days.0.start_time"]],
      [[{ ...monday, end_time: "24:00" }], ["days.0.end_time"]],
      [[{ ...monday, end_time: "18:00:00" }], ["days.0.end_time"]],
      [[{ ...monday, start_time: "18:00", end_time: "09:00" }], ["days.0.end_time"]],
      [[{ ...monday, end_time: "09:00" }], ["days.0.end_time"]],
      [[{ ...monday, break_start: "12:00" }], ["days.0.break_end"]],
      [[{ ...monday, break_end: "13:00" }], ["days.0.break_start"]],
      [[{ ...monday, break_start: "12:00", break_end: null }], ["days.0.break_end"]],
      [[{ ...monday, break_start: "13:00", break_end: "12:00" }], ["days.0.break_end"]],
      [[{ ...monday, break_start: "08:00", break_end: "10:00" }], ["days.0.break_start"]],
      [[{ ...monday, break_start: "17:00", break_end: "18:05" }], ["days.0.break_end"]],
      [[{ ...monday, break_start: "12:02", break_end: "13:00" }], ["days.0.break_start"]],
      [
        [monday, { ...monday, day_of_week: 2, end_time: "08:00" }, { ...monday, day_of_week: 2 }],
        ["days.1.end_time", "days.2.day_of_week"],
      ],
    ];
    for (const [days, paths] of cases) {
      const err = await zodRefusal(
        route("PUT", "/:id/hours").handle(
          ctx({ params: { id: ID }, body: { base_revision: 4, days } }),
        ),
      );
      expect(
        err.issues.map((issue) => issue.path.join(".")),
        JSON.stringify(days),
      ).toEqual(paths);
    }
    // Eight days: more than a week holds.
    await zodRefusal(
      route("PUT", "/:id/hours").handle(
        ctx({
          params: { id: ID },
          body: {
            base_revision: 4,
            days: [0, 1, 2, 3, 4, 5, 6, 0].map((day) => ({ ...monday, day_of_week: day })),
          },
        }),
      ),
    );
    expectServiceNotCalled();
  });

  it("takes a break that touches the ends of the period", async () => {
    for (const [breakStart, breakEnd] of [
      ["09:00", "10:00"],
      ["17:00", "18:00"],
      ["09:00", "18:00"],
    ]) {
      await route("PUT", "/:id/hours").handle(
        ctx({
          params: { id: ID },
          body: {
            base_revision: 4,
            days: [{ ...monday, break_start: breakStart, break_end: breakEnd }],
          },
        }),
      );
    }
    expect(svc.setProfessionalHours).toHaveBeenCalledTimes(3);
  });
});

describe("PUT /:id/services (what a professional attends)", () => {
  const OTHER_SERVICE = "00000000-0000-7000-8000-0000000000a8";

  it("hands the revision and the ids to the service, and answers the card", async () => {
    const body = { base_revision: 4, service_ids: [SERVICE, OTHER_SERVICE] };
    const res = await route("PUT", "/:id/services").handle(ctx({ params: { id: ID }, body }));
    expect(svc.setProfessionalServices).toHaveBeenCalledTimes(1);
    expect(svc.setProfessionalServices).toHaveBeenCalledWith(ORG, ID, body, CALLER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(toProfessionalCard(cardView()));
  });

  it("takes an empty list, and reads an id whatever its letters' case", async () => {
    await route("PUT", "/:id/services").handle(
      ctx({ params: { id: ID }, body: { base_revision: 1, service_ids: [] } }),
    );
    expect(svc.setProfessionalServices).toHaveBeenLastCalledWith(
      ORG,
      ID,
      { base_revision: 1, service_ids: [] },
      CALLER,
    );
    await route("PUT", "/:id/services").handle(
      ctx({ params: { id: ID }, body: { base_revision: 1, service_ids: [SERVICE.toUpperCase()] } }),
    );
    expect(svc.setProfessionalServices).toHaveBeenLastCalledWith(
      ORG,
      ID,
      { base_revision: 1, service_ids: [SERVICE] },
      CALLER,
    );
  });

  it("refuses a body out of its format, an id twice and more than 200 ids, before the service", async () => {
    const many = Array.from(
      { length: 201 },
      (_unused, index) => `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
    );
    const bad: unknown[] = [
      undefined,
      {},
      { service_ids: [SERVICE] },
      { base_revision: 4 },
      { base_revision: 0, service_ids: [SERVICE] },
      { base_revision: "4", service_ids: [SERVICE] },
      { base_revision: 4, service_ids: null },
      { base_revision: 4, service_ids: SERVICE },
      { base_revision: 4, service_ids: ["not-a-uuid"] },
      { base_revision: 4, service_ids: [7] },
      { base_revision: 4, service_ids: [null] },
      { base_revision: 4, service_ids: [{ id: SERVICE }] },
      { base_revision: 4, service_ids: [SERVICE, OTHER_SERVICE, SERVICE] },
      { base_revision: 4, service_ids: [SERVICE, SERVICE.toUpperCase()] },
      { base_revision: 4, service_ids: many },
      { base_revision: 4, service_ids: [SERVICE], organization_id: ORG },
      { base_revision: 4, service_ids: [SERVICE], is_primary: true },
      { base_revision: 4, service_ids: [SERVICE], professional_id: ID },
    ];
    for (const body of bad) {
      await zodRefusal(route("PUT", "/:id/services").handle(ctx({ params: { id: ID }, body })));
    }
    expectServiceNotCalled();
    // 200 are taken.
    await route("PUT", "/:id/services").handle(
      ctx({ params: { id: ID }, body: { base_revision: 4, service_ids: many.slice(0, 200) } }),
    );
    expect(svc.setProfessionalServices).toHaveBeenCalledTimes(1);
  });

  it("names the place of an id that comes twice", async () => {
    const err = await zodRefusal(
      route("PUT", "/:id/services").handle(
        ctx({
          params: { id: ID },
          body: { base_revision: 4, service_ids: [SERVICE, OTHER_SERVICE, SERVICE] },
        }),
      ),
    );
    expect(err.issues.map((issue) => issue.path.join("."))).toEqual(["service_ids.2"]);
    // The id itself is not repeated in the refusal.
    expect(JSON.stringify(err.issues.map((i) => i.message))).not.toContain(SERVICE);
  });
});

describe("the days off and blocked periods", () => {
  const TIME_OFF = "00000000-0000-7000-8000-0000000000f1";
  const day = { date: "2027-01-15", all_day: true };
  const period = { date: "2027-01-18", start_time: "14:00", end_time: "18:00" };
  const stored = {
    id: TIME_OFF,
    date: "2027-01-18",
    all_day: false,
    start_time: "14:00:00",
    end_time: "18:00:00",
    reason: "A test reason",
  };
  const answered = { ...stored, start_time: "14:00", end_time: "18:00" };

  it("GET lists from the day asked, or from none, and answers field by field", async () => {
    svc.listTimeOff.mockResolvedValue([{ ...stored, professional_id: ID, organization_id: ORG }]);
    const list = route("GET", "/:id/time-off");
    const res = await list.handle(ctx({ params: { id: ID }, query: { from: "2027-01-01" } }));
    expect(svc.listTimeOff).toHaveBeenLastCalledWith(ORG, ID, { from: "2027-01-01" }, CALLER);
    expect(res).toEqual({ status: 200, body: { items: [answered] } });
    await list.handle(ctx({ params: { id: ID }, query: undefined }));
    expect(svc.listTimeOff).toHaveBeenLastCalledWith(ORG, ID, {}, CALLER);
    svc.listTimeOff.mockClear();
    for (const from of ["", "2027-02-30", "2027-1-1", "today", "2027-01-01T00:00:00Z"]) {
      await zodRefusal(list.handle(ctx({ params: { id: ID }, query: { from } })));
    }
    expectServiceNotCalled();
  });

  it("POST hands over a whole day or a period, and answers 201 with the count", async () => {
    svc.addTimeOff.mockResolvedValue({ timeOff: stored, appointmentsInPeriod: 2 });
    const post = route("POST", "/:id/time-off");
    for (const [body, input] of [
      [day, day],
      [
        { ...day, reason: "  A test reason " },
        { ...day, reason: "A test reason" },
      ],
      [period, period],
      [
        { ...period, all_day: false },
        { ...period, all_day: false },
      ],
      [
        { ...period, start_time: "00:00", end_time: "23:59" },
        { ...period, start_time: "00:00", end_time: "23:59" },
      ],
    ]) {
      const res = await post.handle(ctx({ params: { id: ID }, body }));
      expect(svc.addTimeOff).toHaveBeenLastCalledWith(ORG, ID, input, CALLER);
      expect(res).toEqual({ status: 201, body: { ...answered, appointments_in_period: 2 } });
    }
  });

  it("POST refuses what is neither, naming the field and never repeating what was sent", async () => {
    const cases: Array<[unknown, string[]]> = [
      [{ date: day.date }, ["all_day"]],
      [{ date: day.date, all_day: false }, ["all_day"]],
      [{ ...period, end_time: undefined }, ["end_time"]],
      [{ ...period, start_time: undefined }, ["start_time"]],
      [{ ...period, all_day: true }, ["start_time", "end_time"]],
      [{ ...period, start_time: "18:00" }, ["end_time"]],
      [{ ...period, start_time: "18:30" }, ["end_time"]],
      [{ ...period, end_time: "24:00" }, ["end_time"]],
      [{ ...period, end_time: "18:00:00" }, ["end_time"]],
      [{ ...day, date: "2027-02-29" }, ["date"]],
      [{ all_day: true }, ["date"]],
      [{ ...day, reason: "  " }, ["reason"]],
      [{ ...day, reason: null }, ["reason"]],
      [{ ...day, reason: EMAIL.repeat(30) }, ["reason"]],
      [{ ...day, type: "extra" }, [""]],
      [{ ...day, professional_id: ID }, [""]],
    ];
    for (const [body, paths] of cases) {
      const err = await zodRefusal(
        route("POST", "/:id/time-off").handle(ctx({ params: { id: ID }, body })),
      );
      expect(
        err.issues.map((issue) => issue.path.join(".")),
        JSON.stringify(body),
      ).toEqual(paths);
    }
    expectServiceNotCalled();
  });

  it("DELETE takes the two ids and no body, and answers { deleted: true }", async () => {
    const del = route("DELETE", "/:id/time-off/:time_off_id");
    const res = await del.handle(
      ctx({ params: { id: ID, time_off_id: TIME_OFF }, body: { anything: 1 } }),
    );
    expect(svc.deleteTimeOff).toHaveBeenCalledWith(ORG, ID, TIME_OFF, CALLER);
    expect(res).toEqual({ status: 200, body: { deleted: true } });
    svc.deleteTimeOff.mockClear();
    for (const params of [
      { id: ID, time_off_id: "x" },
      { id: "x", time_off_id: TIME_OFF },
    ]) {
      await zodRefusal(del.handle(ctx({ params })));
    }
    expectServiceNotCalled();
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
