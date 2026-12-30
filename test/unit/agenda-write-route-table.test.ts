/**
 * Unit — the routes of the agenda that are not a read of it
 * (src/modules/agenda/route-table.ts) and their formats (schemas.ts):
 *
 *  - the six routes, each once, with the minimum the rules give them: none is
 *    open to a `professional_viewer`, the form's options and the free slots
 *    included;
 *  - what each `handle` does with its params, query and body: parsed with the
 *    module's schemas (a bad one throws the Zod error the error handler turns
 *    into a 400, before the module runs), the module called with the caller
 *    and, for a booking, the request's key, and the answer built field by
 *    field, with the status the contract gives the route;
 *  - the bodies: closed, with the customer of a booking as a card or as a
 *    name typed, never both and never neither;
 *  - the answers: the form's options and the free slots, with nothing that
 *    was not declared; the answer of a reschedule names what it replaced.
 *
 * The module is replaced here; the real one runs in the integration test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listAppointments: vi.fn(),
  summarizeAppointments: vi.fn(),
  readAppointment: vi.fn(),
}));
vi.mock("@/modules/agenda/service.js", () => svc);
const write = vi.hoisted(() => ({
  readOptions: vi.fn(),
  readAvailability: vi.fn(),
  bookAppointment: vi.fn(),
  confirmAppointment: vi.fn(),
  cancelAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
}));
vi.mock("@/modules/agenda/write.js", () => write);

import { AGENDA_MINIMUM, type AgendaCaller } from "@/modules/agenda/policy.js";
import type { AppointmentRow } from "@/modules/agenda/repository.js";
import {
  AGENDA_ROUTES,
  type AgendaRoute,
  type AgendaRouteContext,
} from "@/modules/agenda/route-table.js";
import {
  agendaAppointmentCreateSchema,
  agendaAvailabilityQuerySchema,
  agendaCancelSchema,
  agendaNoFieldSchema,
  agendaRescheduleSchema,
  toAgendaAppointment,
  toAgendaAvailability,
  toAgendaOptions,
} from "@/modules/agenda/schemas.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const APPOINTMENT = "00000000-0000-7000-8000-0000000000b1";
const NEW_APPOINTMENT = "00000000-0000-7000-8000-0000000000b2";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000f1";
const OTHER_PROFESSIONAL = "00000000-0000-7000-8000-0000000000f2";
const SERVICE = "00000000-0000-7000-8000-000000000091";
const CUSTOMER = "00000000-0000-7000-8000-000000000081";
const KEY = "test-key-0001";

const CALLER: AgendaCaller = {
  author: { kind: "user", userId: MEMBERSHIP },
  atLeast: () => true,
  reach: { kind: "organization" },
};

function row(over: Partial<AppointmentRow> = {}): AppointmentRow {
  return {
    id: APPOINTMENT,
    date: "2027-01-12",
    start_time: "09:00",
    end_time: "09:45",
    start_at: "2027-01-12T12:00:00.000Z",
    end_at: "2027-01-12T12:45:00.000Z",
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

/** The routes of this file, in the table's order, with what the rules ask of each. */
const BEYOND_READING = [
  ["GET", "/options", "operator", false],
  ["GET", "/availability", "operator", false],
  ["POST", "/appointments", "operator", true],
  ["POST", "/appointments/:id/confirm", "operator", true],
  ["POST", "/appointments/:id/cancel", "operator", true],
  ["POST", "/appointments/:id/reschedule", "operator", true],
] as const;

const BOOKING = { service_id: SERVICE, date: "2027-01-12", start_time: "09:00" };

/** What the error handler answers of a refused body: each issue's path, message and code. */
function saidOf(error: ZodError | undefined): string {
  expect(error).toBeInstanceOf(ZodError);
  return JSON.stringify(
    (error?.issues ?? []).map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    })),
  );
}

beforeEach(() => {
  for (const fn of [...Object.values(svc), ...Object.values(write)]) fn.mockReset();
});

describe("the table", () => {
  it("has the six routes that are not a read, each once, after the three reads", () => {
    expect(AGENDA_ROUTES.map((r) => [r.method, r.path, r.minimum, r.write]).slice(3)).toEqual(
      BEYOND_READING.map((r) => [...r]),
    );
    expect(AGENDA_ROUTES).toHaveLength(9);
    expect(new Set(AGENDA_ROUTES.map(label)).size).toBe(9);
  });

  it("takes each minimum from the rules, and opens none of the six to a professional_viewer", () => {
    expect(route("GET /options").minimum).toBe(AGENDA_MINIMUM.options);
    expect(route("GET /availability").minimum).toBe(AGENDA_MINIMUM.availability);
    expect(route("POST /appointments").minimum).toBe(AGENDA_MINIMUM.book);
    expect(route("POST /appointments/:id/confirm").minimum).toBe(AGENDA_MINIMUM.confirm);
    expect(route("POST /appointments/:id/cancel").minimum).toBe(AGENDA_MINIMUM.cancel);
    expect(route("POST /appointments/:id/reschedule").minimum).toBe(AGENDA_MINIMUM.reschedule);
    for (const [method, path] of BEYOND_READING) {
      expect(route(`${method} ${path}`).minimum, path).toBe("operator");
    }
    // Every write is a POST, and every POST goes behind the idempotency guard.
    for (const r of AGENDA_ROUTES) expect(r.write, label(r)).toBe(r.method === "POST");
  });
});

describe("what each route does", () => {
  it("GET /options answers what the form offers", async () => {
    const view = {
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      services: [
        {
          id: SERVICE,
          name: "Example service",
          duration_minutes: 45,
          price_amount: "90.00",
          currency: "BRL",
        },
      ],
      professionals: [{ id: PROFESSIONAL, name: "Example professional" }],
    };
    write.readOptions.mockResolvedValue(view);
    const res = await route("GET /options").handle(ctx({ query: { anything: "ignored" } }));
    expect(write.readOptions).toHaveBeenCalledWith(ORG, CALLER);
    expect(res).toEqual({ status: 200, body: toAgendaOptions(view) });
  });

  it("GET /availability asks the service and the period", async () => {
    const view = { days: [{ date: "2027-01-12", slots: [] }] };
    write.readAvailability.mockResolvedValue(view);
    const query = { service_id: SERVICE, from: "2027-01-12", to: "2027-01-12" };
    const res = await route("GET /availability").handle(ctx({ query }));
    expect(write.readAvailability).toHaveBeenCalledWith(ORG, query, CALLER);
    expect(res).toEqual({ status: 200, body: view });
  });

  it("GET /availability refuses what is missing or out of its format before the module runs", async () => {
    for (const query of [
      undefined,
      {},
      { from: "2027-01-12", to: "2027-01-12" },
      { service_id: SERVICE, from: "2027-01-12" },
      { service_id: SERVICE, to: "2027-01-12" },
      { service_id: "not-a-uuid", from: "2027-01-12", to: "2027-01-12" },
      { service_id: SERVICE, from: "2027-01-12", to: "2027-01-19" },
      { service_id: SERVICE, from: "2027-01-12", to: "2027-01-11" },
      { service_id: SERVICE, from: "2027-02-30", to: "2027-03-01" },
      { service_id: [SERVICE, SERVICE], from: "2027-01-12", to: "2027-01-12" },
    ]) {
      await expect(
        route("GET /availability").handle(ctx({ query })),
        JSON.stringify(query),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(write.readAvailability).not.toHaveBeenCalled();
  });

  it("POST /appointments books with the request's key and answers 201", async () => {
    write.bookAppointment.mockResolvedValue(row());
    const body = { ...BOOKING, professional_id: PROFESSIONAL, customer_id: CUSTOMER };
    const res = await route("POST /appointments").handle(ctx({ body, idempotencyKey: KEY }));
    expect(write.bookAppointment).toHaveBeenCalledWith(ORG, body, KEY, CALLER);
    expect(res).toEqual({ status: 201, body: toAgendaAppointment(row()) });
    expect((res.body as { replaces: unknown }).replaces).toBeNull();
  });

  it("POST /appointments hands on a name and a phone trimmed", async () => {
    write.bookAppointment.mockResolvedValue(row({ customer_id: null }));
    await route("POST /appointments").handle(
      ctx({
        body: { ...BOOKING, customer_name: "  Example walk-in ", customer_phone: " +00 1 " },
        idempotencyKey: KEY,
      }),
    );
    expect(write.bookAppointment).toHaveBeenCalledWith(
      ORG,
      { ...BOOKING, customer_name: "Example walk-in", customer_phone: "+00 1" },
      KEY,
      CALLER,
    );
  });

  it("POST /appointments refuses a body out of its format before the module runs", async () => {
    for (const body of [
      undefined,
      null,
      {},
      { ...BOOKING },
      { ...BOOKING, customer_id: CUSTOMER, customer_name: "Example" },
      { ...BOOKING, customer_id: CUSTOMER, customer_phone: "+00 1" },
      { ...BOOKING, customer_phone: "+00 1" },
      { ...BOOKING, customer_name: "" },
      { ...BOOKING, customer_name: "   " },
      { ...BOOKING, customer_name: "Example", customer_phone: "  " },
      { ...BOOKING, customer_name: "x".repeat(201) },
      { ...BOOKING, customer_name: "Example", customer_phone: "1".repeat(41) },
      { ...BOOKING, customer_id: "not-a-uuid" },
      { ...BOOKING, customer_id: CUSTOMER, professional_id: "nobody" },
      { ...BOOKING, customer_id: CUSTOMER, service_id: "" },
      { ...BOOKING, customer_id: CUSTOMER, date: "2027-02-30" },
      { ...BOOKING, customer_id: CUSTOMER, date: "12/01/2027" },
      { ...BOOKING, customer_id: CUSTOMER, start_time: "9:00" },
      { ...BOOKING, customer_id: CUSTOMER, start_time: "24:00" },
      { ...BOOKING, customer_id: CUSTOMER, start_time: "09:00:00" },
      { ...BOOKING, customer_id: CUSTOMER, customer_email: "customer@example.com" },
      { ...BOOKING, customer_id: CUSTOMER, calendar_id: ORG },
      { ...BOOKING, customer_id: CUSTOMER, status: "confirmed" },
      { ...BOOKING, customer_id: CUSTOMER, source: "ai" },
      { date: "2027-01-12", start_time: "09:00", customer_id: CUSTOMER },
    ]) {
      await expect(
        route("POST /appointments").handle(ctx({ body, idempotencyKey: KEY })),
        JSON.stringify(body),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(write.bookAppointment).not.toHaveBeenCalled();
  });

  it("POST /appointments/:id/confirm takes no field, and a body that is absent", async () => {
    write.confirmAppointment.mockResolvedValue(row({ status: "confirmed" }));
    for (const body of [undefined, null, {}]) {
      const res = await route("POST /appointments/:id/confirm").handle(
        ctx({ params: { id: APPOINTMENT }, body }),
      );
      expect(res).toEqual({ status: 200, body: toAgendaAppointment(row({ status: "confirmed" })) });
    }
    expect(write.confirmAppointment).toHaveBeenCalledTimes(3);
    expect(write.confirmAppointment).toHaveBeenLastCalledWith(ORG, APPOINTMENT, CALLER);

    write.confirmAppointment.mockClear();
    for (const body of [{ reason: "x" }, { status: "confirmed" }, { base_revision: 1 }]) {
      await expect(
        route("POST /appointments/:id/confirm").handle(ctx({ params: { id: APPOINTMENT }, body })),
        JSON.stringify(body),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(write.confirmAppointment).not.toHaveBeenCalled();
  });

  it("POST /appointments/:id/cancel takes a reason, or none", async () => {
    const cancelled = row({ status: "cancelled", cancellation_reason: "Synthetic reason" });
    write.cancelAppointment.mockResolvedValue(cancelled);
    const call = (body: unknown) =>
      route("POST /appointments/:id/cancel").handle(ctx({ params: { id: APPOINTMENT }, body }));

    expect(await call({ reason: " Synthetic reason " })).toEqual({
      status: 200,
      body: toAgendaAppointment(cancelled),
    });
    expect(write.cancelAppointment).toHaveBeenLastCalledWith(
      ORG,
      APPOINTMENT,
      { reason: "Synthetic reason" },
      CALLER,
    );
    for (const body of [undefined, null, {}]) {
      await call(body);
      expect(write.cancelAppointment).toHaveBeenLastCalledWith(ORG, APPOINTMENT, {}, CALLER);
    }

    write.cancelAppointment.mockClear();
    for (const body of [
      { reason: "" },
      { reason: "   " },
      { reason: "x".repeat(501) },
      { reason: 3 },
      { reason: "x", status: "cancelled" },
    ]) {
      await expect(call(body), JSON.stringify(body)).rejects.toBeInstanceOf(ZodError);
    }
    expect(write.cancelAppointment).not.toHaveBeenCalled();
  });

  it("POST /appointments/:id/reschedule answers the new appointment, naming the one it replaces", async () => {
    const fresh = row({ id: NEW_APPOINTMENT, date: "2027-01-13" });
    write.rescheduleAppointment.mockResolvedValue({ appointment: fresh, replaces: APPOINTMENT });
    const body = { date: "2027-01-13", start_time: "09:00", professional_id: OTHER_PROFESSIONAL };
    const res = await route("POST /appointments/:id/reschedule").handle(
      ctx({ params: { id: APPOINTMENT }, body }),
    );
    expect(write.rescheduleAppointment).toHaveBeenCalledWith(ORG, APPOINTMENT, body, CALLER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...toAgendaAppointment(fresh), replaces: APPOINTMENT });
    expect(res.body).toMatchObject({ id: NEW_APPOINTMENT, replaces: APPOINTMENT });
  });

  it("POST /appointments/:id/reschedule needs the day and the time, both", async () => {
    for (const body of [
      undefined,
      {},
      { date: "2027-01-13" },
      { start_time: "09:00" },
      { date: "2027-01-13", start_time: "25:00" },
      { date: "2027-13-01", start_time: "09:00" },
      { date: "2027-01-13", start_time: "09:00", professional_id: "nobody" },
      { date: "2027-01-13", start_time: "09:00", customer_id: CUSTOMER },
      { date: "2027-01-13", start_time: "09:00", service_id: SERVICE },
    ]) {
      await expect(
        route("POST /appointments/:id/reschedule").handle(
          ctx({ params: { id: APPOINTMENT }, body }),
        ),
        JSON.stringify(body),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(write.rescheduleAppointment).not.toHaveBeenCalled();
  });

  it("refuses a path id that is no UUID before the module runs, on the three routes that take one", async () => {
    for (const verb of ["confirm", "cancel", "reschedule"]) {
      for (const id of ["not-a-uuid", "", "123", `${APPOINTMENT}x`]) {
        await expect(
          route(`POST /appointments/:id/${verb}`).handle(
            ctx({ params: { id }, body: { date: "2027-01-13", start_time: "09:00" } }),
          ),
          `${verb} ${id}`,
        ).rejects.toBeInstanceOf(ZodError);
      }
    }
    for (const fn of Object.values(write)) expect(fn).not.toHaveBeenCalled();
  });

  it("passes on the refusal of the module as it came", async () => {
    const refusal = new AppError({ code: "CONFLICT", message: "slot_conflict" });
    write.bookAppointment.mockRejectedValue(refusal);
    await expect(
      route("POST /appointments").handle(
        ctx({ body: { ...BOOKING, customer_id: CUSTOMER }, idempotencyKey: KEY }),
      ),
    ).rejects.toBe(refusal);
  });
});

describe("the bodies", () => {
  it("a booking is a card or a name typed, with a phone only beside a name", () => {
    const ok = (body: unknown) => agendaAppointmentCreateSchema.safeParse(body).success;
    expect(ok({ ...BOOKING, customer_id: CUSTOMER })).toBe(true);
    expect(ok({ ...BOOKING, customer_name: "Example walk-in" })).toBe(true);
    expect(ok({ ...BOOKING, customer_name: "Example walk-in", customer_phone: "+00 1" })).toBe(
      true,
    );
    expect(ok({ ...BOOKING, customer_id: CUSTOMER, professional_id: PROFESSIONAL })).toBe(true);
    expect(ok({ ...BOOKING, customer_name: "x".repeat(200), customer_phone: "1".repeat(40) })).toBe(
      true,
    );

    const both = agendaAppointmentCreateSchema.safeParse({
      ...BOOKING,
      customer_id: CUSTOMER,
      customer_name: "Example",
    });
    expect(both.error?.issues.map((i) => i.path.join("."))).toEqual(["customer_name"]);
    const neither = agendaAppointmentCreateSchema.safeParse(BOOKING);
    expect(neither.error?.issues.map((i) => i.path.join("."))).toEqual(["customer_id"]);
    const phoneOnCard = agendaAppointmentCreateSchema.safeParse({
      ...BOOKING,
      customer_id: CUSTOMER,
      customer_phone: "+00 1",
    });
    expect(phoneOnCard.error?.issues.map((i) => i.path.join("."))).toEqual(["customer_phone"]);
  });

  it("an unknown key is refused without being repeated", () => {
    const typed = "Synthetic Person Typed As A Key";
    for (const [schema, body] of [
      [agendaAppointmentCreateSchema, { ...BOOKING, customer_id: CUSTOMER, [typed]: "x" }],
      [agendaNoFieldSchema, { [typed]: "x" }],
      [agendaCancelSchema, { [typed]: "x" }],
      [agendaRescheduleSchema, { date: "2027-01-13", start_time: "09:00", [typed]: "x" }],
    ] as const) {
      const result = schema.safeParse(body);
      expect(result.success).toBe(false);
      expect(saidOf(result.error)).toContain("Unrecognized key");
      expect(saidOf(result.error)).not.toContain(typed);
    }
  });

  it("no refusal of a body repeats what was typed in it", () => {
    const name = "Synthetic Walk-in Cobalt";
    const phone = "+5500000000003";
    for (const body of [
      { ...BOOKING, customer_id: CUSTOMER, customer_name: name, customer_phone: phone },
      { ...BOOKING, start_time: "99:99", customer_name: name, customer_phone: phone },
      { ...BOOKING, customer_name: `${name}${"x".repeat(200)}` },
      { ...BOOKING, customer_name: name, customer_phone: `${phone}${"0".repeat(40)}` },
      { service_id: name, date: phone, start_time: name, customer_name: name },
    ]) {
      const result = agendaAppointmentCreateSchema.safeParse(body);
      expect(result.success).toBe(false);
      const said = saidOf(result.error);
      expect(said).not.toContain(name);
      expect(said).not.toContain(phone);
    }
    const reason = "Synthetic reason the customer gave";
    const refused = agendaCancelSchema.safeParse({ reason: `${reason}${"x".repeat(500)}` });
    expect(refused.success).toBe(false);
    expect(saidOf(refused.error)).not.toContain(reason);
  });

  it("the period of the free slots: the service and both ends, a week at most", () => {
    const ok = (query: unknown) => agendaAvailabilityQuerySchema.safeParse(query).success;
    expect(ok({ service_id: SERVICE, from: "2027-01-11", to: "2027-01-17" })).toBe(true);
    expect(ok({ service_id: SERVICE, from: "2027-01-12", to: "2027-01-12" })).toBe(true);
    expect(ok({ service_id: SERVICE, from: "2028-02-26", to: "2028-03-03" })).toBe(true);
    expect(ok({ service_id: SERVICE, from: "2027-01-11", to: "2027-01-18" })).toBe(false);
    // Only the keys it knows are kept.
    expect(
      agendaAvailabilityQuerySchema.parse({
        service_id: SERVICE,
        from: "2027-01-11",
        to: "2027-01-17",
        professional_id: PROFESSIONAL,
      }),
    ).toEqual({ service_id: SERVICE, from: "2027-01-11", to: "2027-01-17" });
  });
});

describe("the answers", () => {
  it("the form's options leave field by field, with the price in cents and no contact", () => {
    const loaded = {
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      services: [
        {
          id: SERVICE,
          name: "Example service",
          duration_minutes: 45,
          price_amount: "90.00",
          currency: "BRL",
          max_concurrent: 3,
          organization_id: ORG,
        },
        {
          id: CUSTOMER,
          name: "Free one",
          duration_minutes: 30,
          price_amount: null,
          currency: "BRL",
        },
      ],
      professionals: [
        {
          id: PROFESSIONAL,
          name: "Example professional",
          email: "professional@example.com",
          phone: "+00 1111 1111",
          membership_id: MEMBERSHIP,
        },
      ],
    };
    const answer = toAgendaOptions(loaded);
    expect(answer).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      services: [
        {
          id: SERVICE,
          name: "Example service",
          duration_minutes: 45,
          price_cents: 9000,
          currency: "BRL",
        },
        {
          id: CUSTOMER,
          name: "Free one",
          duration_minutes: 30,
          price_cents: null,
          currency: "BRL",
        },
      ],
      professionals: [{ id: PROFESSIONAL, name: "Example professional" }],
    });
    expect(JSON.stringify(answer)).not.toMatch(/example\.com|1111|max_concurrent/);
    expect(() => toAgendaOptions({ ...loaded, today: "tomorrow" })).toThrow(AppError);
  });

  it("the free slots leave a line a day, with who is free and nothing of how many places", () => {
    const view = {
      days: [
        {
          date: "2027-01-12",
          slots: [
            {
              start_time: "09:00",
              end_time: "09:45",
              professionals: [
                {
                  id: PROFESSIONAL,
                  name: "Example professional",
                  remaining_capacity: 2,
                  email: "professional@example.com",
                },
              ],
            },
          ],
        },
        { date: "2027-01-13", slots: [] },
      ],
    };
    const answer = toAgendaAvailability(view);
    expect(answer).toEqual({
      days: [
        {
          date: "2027-01-12",
          slots: [
            {
              start_time: "09:00",
              end_time: "09:45",
              professionals: [{ id: PROFESSIONAL, name: "Example professional" }],
            },
          ],
        },
        { date: "2027-01-13", slots: [] },
      ],
    });
    expect(JSON.stringify(answer)).not.toMatch(/example\.com|remaining_capacity/);
  });

  it("a slot with nobody free in it, or a time that is none, is a fault", () => {
    const slot = { start_time: "09:00", end_time: "09:45", professionals: [] as never[] };
    expect(() => toAgendaAvailability({ days: [{ date: "2027-01-12", slots: [slot] }] })).toThrow(
      AppError,
    );
    const somebody = [{ id: PROFESSIONAL, name: "Example professional" }];
    for (const bad of [
      { start_time: "9:00", end_time: "09:45", professionals: somebody },
      { start_time: "23:30", end_time: "24:00", professionals: somebody },
    ]) {
      expect(() => toAgendaAvailability({ days: [{ date: "2027-01-12", slots: [bad] }] })).toThrow(
        AppError,
      );
    }
    expect(() => toAgendaAvailability({ days: [{ date: "12/01/2027", slots: [] }] })).toThrow(
      AppError,
    );
  });

  it("only the answer of a reschedule names what it replaced", () => {
    expect(toAgendaAppointment(row()).replaces).toBeNull();
    expect(toAgendaAppointment(row(), null).replaces).toBeNull();
    expect(toAgendaAppointment(row({ id: NEW_APPOINTMENT }), APPOINTMENT)).toMatchObject({
      id: NEW_APPOINTMENT,
      replaces: APPOINTMENT,
    });
  });
});
