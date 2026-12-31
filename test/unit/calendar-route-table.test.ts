/**
 * Unit — the calendar routes' table (src/modules/calendar/routes.ts,
 * `CALENDAR_ROUTES`) and its mount:
 *
 *  - the guards of every route, in their order: the actor (a login only),
 *    the scope, the role with the route's minimum and the module `agenda`,
 *    and on writes the idempotency guard; a refusal of any of them ends the
 *    request before the route's `handle` runs;
 *  - what each `handle` does: the params, the query and the body parsed
 *    first (a bad one throws before the booking is called), the booking
 *    called with the organization of the scope guard, the request's key and
 *    the author of the write, and the answer built field by field;
 *  - what a refused reschedule and a refused change of status answer.
 *
 * The booking, the repository and the free slots are replaced here; the real
 * ones run in the integration tests.
 */
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type preHandlerHookHandler,
} from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const booking = vi.hoisted(() => ({
  createAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
  transitionAppointment: vi.fn(),
}));
vi.mock("@/modules/calendar/booking.js", async () => {
  // The rule's own helpers stay real: the routes answer with them.
  const actual = await vi.importActual<typeof BookingModule>("@/modules/calendar/booking.js");
  return { ...actual, ...booking };
});
const repo = vi.hoisted(() => ({
  listCalendars: vi.fn(),
  createCalendar: vi.fn(),
  createScheduleOverride: vi.fn(),
  getServicePolicy: vi.fn(),
}));
vi.mock("@/modules/calendar/repository.js", () => repo);
const availability = vi.hoisted(() => ({ getAvailableSlots: vi.fn() }));
vi.mock("@/modules/calendar/availability.js", async () => {
  const actual = await vi.importActual<typeof AvailabilityModule>(
    "@/modules/calendar/availability.js",
  );
  return { ...actual, getAvailableSlots: availability.getAvailableSlots };
});
const organizations = vi.hoisted(() => ({ getOrganization: vi.fn() }));
vi.mock("@/modules/organizations/repository.js", () => organizations);

import type * as AvailabilityModule from "@/modules/calendar/availability.js";
import type * as BookingModule from "@/modules/calendar/booking.js";
import { CALENDAR_MODULE, CALENDAR_ROUTES, calendarRoutes } from "@/modules/calendar/routes.js";
import type { OrgActor } from "@/plugins/organization-actor.js";
import type { OrganizationRoleRequirement } from "@/plugins/organization-role.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import { errors } from "@/shared/errors.js";

const ORG = "0190d1a0-0000-7000-8000-0000000000a1";
const MEMBERSHIP = "0190d1a0-0000-7000-8000-0000000000a2";
const CALENDAR = "0190d1a0-0000-7000-8000-0000000000c1";
const SERVICE = "0190d1a0-0000-7000-8000-0000000000d1";
const PROFESSIONAL = "0190d1a0-0000-7000-8000-0000000000e1";
const APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b1";
const NEW_APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b2";
const AUTHOR = { kind: "user", userId: MEMBERSHIP };
const B = `/api/v1/organizations/${ORG}`;

let app: FastifyInstance;
let calls: string[] = [];
let actorRequirements: Array<{ loginOnly?: boolean } | undefined> = [];
let roleRequirements: OrganizationRoleRequirement[] = [];
let actor: OrgActor | undefined;
/** The guard that refuses, when a case wants one to. */
let refuseAt: "actor" | "scope" | "role" | "idempotency" | null = null;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(errorHandlerPlugin);
  actorRequirements = [];
  roleRequirements = [];
  /** A guard that records its turn, refuses when the case says so, and otherwise does its part. */
  const guard =
    (
      name: NonNullable<typeof refuseAt>,
      run: (req: FastifyRequest) => void = () => undefined,
    ): preHandlerHookHandler =>
    async (req) => {
      calls.push(name);
      if (refuseAt === name) throw errors.forbidden(`refused at ${name}`);
      run(req);
    };
  instance.decorate("requireOrganizationActor", (requirement?: { loginOnly?: boolean }) => {
    actorRequirements.push(requirement);
    return guard("actor", (req) => {
      req.orgActor = actor;
    });
  });
  instance.decorate("requireOrganizationScope", () =>
    guard("scope", (req) => {
      req.organizationId = (req.params as { organization_id: string }).organization_id;
    }),
  );
  instance.decorate("requireOrganizationRole", (requirement: OrganizationRoleRequirement) => {
    roleRequirements.push(requirement);
    return guard("role");
  });
  instance.decorate("requireIdempotency", () => guard("idempotency"));
  await instance.register(calendarRoutes);
  await instance.ready();
  return instance;
}

/** A well-formed request for each route of the table, by its method and path. */
const REQUESTS: Record<string, { url: string; payload?: unknown }> = {
  "GET /calendars": { url: `${B}/calendars` },
  "POST /calendars": { url: `${B}/calendars`, payload: { name: "Main" } },
  "POST /professionals/:professionalId/schedule-overrides": {
    url: `${B}/professionals/${PROFESSIONAL}/schedule-overrides`,
    payload: { date: "2026-06-10", type: "holiday" },
  },
  "GET /calendars/:id/availability": {
    url: `${B}/calendars/${CALENDAR}/availability?service_id=${SERVICE}&date_from=2026-06-10&date_to=2026-06-11`,
  },
  "POST /calendars/:id/appointments": {
    url: `${B}/calendars/${CALENDAR}/appointments`,
    payload: { service_id: SERVICE, date: "2026-06-10", start_time: "10:00" },
  },
  "PATCH /appointments/:id": {
    url: `${B}/appointments/${APPOINTMENT}`,
    payload: { date: "2026-06-11", start_time: "15:00" },
  },
  "POST /appointments/:id/cancel": { url: `${B}/appointments/${APPOINTMENT}/cancel`, payload: {} },
  "POST /appointments/:id/confirm": {
    url: `${B}/appointments/${APPOINTMENT}/confirm`,
    payload: {},
  },
  "POST /appointments/:id/complete": {
    url: `${B}/appointments/${APPOINTMENT}/complete`,
    payload: {},
  },
  "POST /appointments/:id/no-show": {
    url: `${B}/appointments/${APPOINTMENT}/no-show`,
    payload: {},
  },
};

function inject(name: string, headers: Record<string, string> = {}, payload?: unknown) {
  const request = REQUESTS[name]!;
  const method = name.split(" ")[0] as "GET" | "POST" | "PATCH";
  const body = payload ?? request.payload;
  return app.inject({
    method,
    url: request.url,
    headers,
    ...(method === "GET" ? {} : { payload: body as Record<string, unknown> }),
  });
}

const nothingCalled = () => {
  for (const fn of [
    ...Object.values(booking),
    ...Object.values(repo),
    ...Object.values(availability),
    ...Object.values(organizations),
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
};

beforeEach(async () => {
  vi.clearAllMocks();
  calls = [];
  refuseAt = null;
  actor = { kind: "bevox_user", organization_id: ORG, role: "operator", actor_id: MEMBERSHIP };
  repo.listCalendars.mockResolvedValue([]);
  repo.createCalendar.mockResolvedValue({
    id: CALENDAR,
    name: "Main",
    timezone: "America/Manaus",
    is_active: true,
  });
  repo.createScheduleOverride.mockResolvedValue({ id: NEW_APPOINTMENT });
  availability.getAvailableSlots.mockImplementation(async (input: { date: string }) => ({
    date: input.date,
    slots: [],
  }));
  organizations.getOrganization.mockResolvedValue({ id: ORG, timezone: "America/Manaus" });
  booking.createAppointment.mockResolvedValue({
    status: "booked",
    appointment_id: NEW_APPOINTMENT,
  });
  booking.rescheduleAppointment.mockResolvedValue({
    status: "booked",
    appointment_id: NEW_APPOINTMENT,
    replaces: APPOINTMENT,
  });
  booking.transitionAppointment.mockImplementation(async (_org, _id, status: string) => ({
    ok: true,
    status,
    changed: true,
  }));
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
});

describe("the table", () => {
  it("has a request here for every route, and no route twice", () => {
    const names = CALENDAR_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(names.sort()).toEqual(Object.keys(REQUESTS).sort());
    expect(new Set(names).size).toBe(10);
  });

  it("asks admin to make a calendar or a schedule override, and operator for everything else", () => {
    const admin = CALENDAR_ROUTES.filter((r) => r.minimum === "admin").map(
      (r) => `${r.method} ${r.path}`,
    );
    expect(admin.sort()).toEqual([
      "POST /calendars",
      "POST /professionals/:professionalId/schedule-overrides",
    ]);
    expect(
      CALENDAR_ROUTES.filter((r) => r.minimum !== "admin").every((r) => r.minimum === "operator"),
    ).toBe(true);
  });
});

describe("the mount", () => {
  it("takes a login only, and declares the agenda module and the minimum of every route", () => {
    expect(actorRequirements).toEqual([{ loginOnly: true }]);
    expect(roleRequirements).toHaveLength(CALENDAR_ROUTES.length);
    roleRequirements.forEach((requirement, i) => {
      expect(requirement).toEqual({
        minimum: CALENDAR_ROUTES[i]!.minimum,
        module: CALENDAR_MODULE,
      });
    });
    expect(CALENDAR_MODULE).toBe("agenda");
  });

  it("runs the guards in their order: actor, scope, role and, on a write, idempotency", async () => {
    for (const route of CALENDAR_ROUTES) {
      calls = [];
      const res = await inject(`${route.method} ${route.path}`);
      expect(res.statusCode, `${route.method} ${route.path}: ${res.body}`).toBeLessThan(300);
      expect(calls, `${route.method} ${route.path}`).toEqual(
        route.write ? ["actor", "scope", "role", "idempotency"] : ["actor", "scope", "role"],
      );
    }
  });

  it.each(["actor", "scope", "role", "idempotency"] as const)(
    "a refusal of the %s guard ends the request before the route reads or calls anything",
    async (at) => {
      for (const route of CALENDAR_ROUTES) {
        if (at === "idempotency" && !route.write) continue;
        vi.clearAllMocks();
        refuseAt = at;
        // A request that is all wrong: were it read, the answer would be 400.
        let url = REQUESTS[`${route.method} ${route.path}`]!.url;
        for (const id of [CALENDAR, SERVICE, PROFESSIONAL, APPOINTMENT]) {
          url = url.split(id).join("not-a-uuid");
        }
        const res = await app.inject({
          method: route.method,
          url,
          ...(route.method === "GET" ? {} : { payload: { nonsense: true } }),
        });
        expect(res.statusCode, `${route.method} ${route.path}`).toBe(403);
        nothingCalled();
      }
    },
  );

  it("a caller that is no login with a membership is a server fault, never a write without an author", async () => {
    actor = { kind: "partner", organization_id: ORG, role: "", actor_id: null };
    const res = await inject("POST /appointments/:id/cancel");
    expect(res.statusCode).toBe(500);
    nothingCalled();
  });
});

describe("what each route does with its request", () => {
  it("lists the calendars field by field", async () => {
    repo.listCalendars.mockResolvedValue([
      {
        id: CALENDAR,
        name: "Main",
        timezone: "America/Manaus",
        is_active: true,
        created_at: new Date("2026-06-01T12:00:00Z"),
        organization_id: ORG,
        secret_column: "never answered",
      },
    ]);
    const res = await inject("GET /calendars");
    expect(res.json()).toEqual({
      data: [
        {
          id: CALENDAR,
          name: "Main",
          timezone: "America/Manaus",
          is_active: true,
          created_at: "2026-06-01T12:00:00.000Z",
        },
      ],
    });
    expect(repo.listCalendars).toHaveBeenCalledWith(ORG);
  });

  it("makes a calendar with the organization's time zone when none is sent", async () => {
    const res = await inject("POST /calendars");
    expect(res.statusCode).toBe(201);
    expect(repo.createCalendar).toHaveBeenCalledWith(ORG, "Main", "America/Manaus");
    expect(res.json()).toEqual({
      calendar: { id: CALENDAR, timezone: "America/Manaus", name: "Main", is_active: true },
    });
  });

  it("makes a calendar with the time zone sent, without reading the organization's", async () => {
    await inject("POST /calendars", {}, { name: "Main", timezone: "Europe/Lisbon" });
    expect(repo.createCalendar).toHaveBeenCalledWith(ORG, "Main", "Europe/Lisbon");
    expect(organizations.getOrganization).not.toHaveBeenCalled();
  });

  it("walks the days of the free slots one by one, to the last", async () => {
    const res = await inject("GET /calendars/:id/availability");
    expect(res.statusCode).toBe(200);
    expect(availability.getAvailableSlots.mock.calls.map(([input]) => input)).toEqual([
      { organizationId: ORG, calendarId: CALENDAR, serviceId: SERVICE, date: "2026-06-10" },
      { organizationId: ORG, calendarId: CALENDAR, serviceId: SERVICE, date: "2026-06-11" },
    ]);
  });

  it("books with the request's key and the author", async () => {
    const res = await inject("POST /calendars/:id/appointments", { "idempotency-key": "key-1" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ appointment_id: NEW_APPOINTMENT });
    expect(booking.createAppointment).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        calendarId: CALENDAR,
        serviceId: SERVICE,
        date: "2026-06-10",
        startTime: "10:00",
        source: "manual",
        idempotencyKey: "key-1",
        author: AUTHOR,
      }),
    );
  });

  it("a booking that got no slot is 409 with the old message", async () => {
    booking.createAppointment.mockResolvedValue({ status: "slot_conflict" });
    const res = await inject("POST /calendars/:id/appointments");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "CONFLICT",
      message: "slot_conflict",
      details: { reason: "slot_conflict" },
    });
  });

  it("a slot nobody offers keeps the old message, and says so in the reason", async () => {
    booking.createAppointment.mockResolvedValue({
      status: "slot_conflict",
      reason: "slot_not_offered",
    });
    const res = await inject("POST /calendars/:id/appointments");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "CONFLICT",
      message: "slot_conflict",
      details: { reason: "slot_not_offered" },
    });
  });

  it("reschedules with the author, and answers the new appointment", async () => {
    const res = await inject("PATCH /appointments/:id");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ appointment_id: NEW_APPOINTMENT });
    expect(booking.rescheduleAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      { date: "2026-06-11", start_time: "15:00" },
      undefined,
      { author: AUTHOR },
    );
  });

  it.each([
    [{ status: "invalid_state", current_status: "cancelled" }, 409, "APPOINTMENT_INVALID_STATE"],
    [{ status: "slot_conflict" }, 409, "CONFLICT"],
    [{ status: "reschedule_notice" }, 409, "CONFLICT"],
    [{ status: "time_required" }, 400, "INVALID_INPUT"],
  ])("a reschedule that answered %j is %i %s", async (result, status, code) => {
    booking.rescheduleAppointment.mockResolvedValue(result);
    const res = await inject("PATCH /appointments/:id");
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
  });

  it("a reschedule without its day or its time never reaches the booking", async () => {
    for (const payload of [{ start_time: "15:00" }, { date: "2026-06-11" }, {}]) {
      const res = await inject("PATCH /appointments/:id", {}, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(booking.rescheduleAppointment).not.toHaveBeenCalled();
  });

  it.each([
    ["cancel", "cancelled"],
    ["confirm", "confirmed"],
    ["complete", "completed"],
    ["no-show", "no_show"],
  ])(
    "%s asks the booking for %s, with the author, and answers the status",
    async (verb, status) => {
      const res = await inject(
        `POST /appointments/:id/${verb}`,
        {},
        verb === "cancel" ? { reason: "r" } : {},
      );
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, status });
      expect(booking.transitionAppointment).toHaveBeenCalledWith(
        ORG,
        APPOINTMENT,
        status,
        verb === "cancel" ? "r" : null,
        { author: AUTHOR },
      );
    },
  );

  it("a change of status the rule refuses is 409 with the current status", async () => {
    booking.transitionAppointment.mockRejectedValue(
      errors.appointmentInvalidState(APPOINTMENT, "confirm", "cancelled"),
    );
    const res = await inject("POST /appointments/:id/confirm");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "APPOINTMENT_INVALID_STATE",
      details: { appointment_id: APPOINTMENT, action: "confirm", status: "cancelled" },
    });
  });

  it("a period with no start and end never reaches the repository", async () => {
    const res = await inject(
      "POST /professionals/:professionalId/schedule-overrides",
      {},
      { date: "2026-06-10", type: "block" },
    );
    expect(res.statusCode).toBe(400);
    expect(repo.createScheduleOverride).not.toHaveBeenCalled();
  });
});
