/**
 * Unit — what the agenda does besides reading itself
 * (src/modules/agenda/write.ts), with the booking, the calculation of free
 * slots, the business's calendar and the repository replaced: what each
 * function asks of them, and in which order.
 *
 *  - a caller below `operator`, or tied to its own professional, is refused
 *    before anything is read, made or written;
 *  - a booking: the service and the customer's card asked first, the calendar
 *    made only after both, the booking called with the server's calendar, the
 *    request's key and the author, as `manual`; a slot that cannot be booked
 *    is 409 `CONFLICT` with `details.reason` `slot_conflict`;
 *  - a confirm, a cancel and a reschedule: the appointment must be one the
 *    agenda shows before the booking is asked anything; the status and the
 *    slot are the booking's to judge, and its refusals pass as they come;
 *  - the answer of every write is the appointment read after it, as the
 *    whole organization reads it; a reschedule names what it replaced;
 *  - the free slots: one calculation a day, in the business's time zone, with
 *    no calendar asked for or made; the slots that started are taken out by
 *    the database's answer; who is free comes by name;
 *  - the form's options write nothing.
 *
 * The real ones run in test/integration/agenda-write-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  readBusinessFrame: vi.fn(),
  findAppointmentRow: vi.fn(),
  hasActiveService: vi.fn(),
  hasCustomerCard: vi.fn(),
  listActiveServiceRows: vi.fn(),
  listBookableProfessionalRows: vi.fn(),
  listSlotsNotStarted: vi.fn(),
}));
vi.mock("@/modules/agenda/repository.js", () => ({
  ...repo,
  slotKey: (slot: { date: string; start_time: string }) => `${slot.date} ${slot.start_time}`,
}));
const calendar = vi.hoisted(() => ({
  ensureBusinessCalendar: vi.fn(),
  findBusinessCalendar: vi.fn(),
}));
vi.mock("@/modules/agenda/calendar.js", () => calendar);
const booking = vi.hoisted(() => ({
  createAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
  transitionAppointment: vi.fn(),
}));
vi.mock("@/modules/calendar/booking.js", async () => {
  // The refusal of a reschedule stays the booking's own.
  const actual = await vi.importActual<typeof BookingModule>("@/modules/calendar/booking.js");
  return { ...actual, ...booking };
});
const availability = vi.hoisted(() => ({
  getServicePeriodSlots: vi.fn(),
  getAvailableSlots: vi.fn(),
}));
vi.mock("@/modules/calendar/availability.js", () => availability);

const DB = vi.hoisted(() => ({ handle: "db" }));
vi.mock("@/db/client.js", () => ({ getDb: () => DB }));

import type { AgendaAction, AgendaCaller, AgendaReach } from "@/modules/agenda/policy.js";
import {
  bookAppointment,
  cancelAppointment,
  confirmAppointment,
  readAvailability,
  readOptions,
  rescheduleAppointment,
} from "@/modules/agenda/write.js";
import type * as BookingModule from "@/modules/calendar/booking.js";
import { AppError, errors } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const CALENDAR = "00000000-0000-7000-8000-000000000071";
const SERVICE = "00000000-0000-7000-8000-000000000091";
const CUSTOMER = "00000000-0000-7000-8000-000000000081";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000f1";
const OTHER_PROFESSIONAL = "00000000-0000-7000-8000-0000000000f2";
const APPOINTMENT = "00000000-0000-7000-8000-0000000000b1";
const NEW_APPOINTMENT = "00000000-0000-7000-8000-0000000000b2";
const KEY = "test-key-0001";

const AUTHOR = { kind: "user", userId: MEMBERSHIP } as const;
const FRAME = { timezone: "America/Sao_Paulo", today: "2027-01-12", calendarIds: [CALENDAR] };
const ROW = { id: APPOINTMENT };
const NEW_ROW = { id: NEW_APPOINTMENT };
/** How every write reads: the whole organization's agenda, no filter. */
const WHOLE_READER = { kind: "organization", professionalId: null };

function caller(reach: AgendaReach, reaches = true): AgendaCaller {
  return { author: AUTHOR, atLeast: () => reaches, reach };
}
const WHOLE = caller({ kind: "organization" });
const BELOW = caller({ kind: "own", membershipId: MEMBERSHIP }, false);
const TIED = caller({ kind: "own", membershipId: MEMBERSHIP }, true);

const BOOKING = { service_id: SERVICE, date: "2027-01-12", start_time: "09:00" };

const everything = () => [
  ...Object.values(repo),
  ...Object.values(calendar),
  ...Object.values(booking),
  ...Object.values(availability),
];

beforeEach(() => {
  for (const fn of everything()) fn.mockReset();
  repo.readBusinessFrame.mockResolvedValue(FRAME);
  repo.findAppointmentRow.mockResolvedValue(ROW);
  repo.hasActiveService.mockResolvedValue(true);
  repo.hasCustomerCard.mockResolvedValue(true);
  repo.listActiveServiceRows.mockResolvedValue([]);
  repo.listBookableProfessionalRows.mockResolvedValue([]);
  repo.listSlotsNotStarted.mockResolvedValue(new Set());
  calendar.ensureBusinessCalendar.mockResolvedValue({ id: CALENDAR, timezone: FRAME.timezone });
  booking.createAppointment.mockResolvedValue({ status: "booked", appointment_id: APPOINTMENT });
  booking.transitionAppointment.mockResolvedValue({ ok: true, status: "confirmed", changed: true });
  booking.rescheduleAppointment.mockResolvedValue({
    status: "booked",
    appointment_id: NEW_APPOINTMENT,
    replaces: APPOINTMENT,
  });
  availability.getServicePeriodSlots.mockImplementation(async (input: { dates: string[] }) => ({
    service: { id: SERVICE },
    days: input.dates.map((date) => ({ date, slots: [] })),
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

async function refusal(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error("expected a refusal");
}

/** The order the replaced functions were called in, by name. */
function orderOf(...fns: Array<[string, { mock: { invocationCallOrder: number[] } }]>): string[] {
  return fns
    .flatMap(([name, fn]) => fn.mock.invocationCallOrder.map((at) => ({ name, at })))
    .sort((a, b) => a.at - b.at)
    .map((call) => call.name);
}

describe("who may do more than read", () => {
  const ACTIONS: Array<[AgendaAction, (who: AgendaCaller) => Promise<unknown>]> = [
    ["options", (who) => readOptions(ORG, who)],
    [
      "availability",
      (who) =>
        readAvailability(ORG, { service_id: SERVICE, from: "2027-01-12", to: "2027-01-12" }, who),
    ],
    ["book", (who) => bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, who)],
    ["confirm", (who) => confirmAppointment(ORG, APPOINTMENT, who)],
    ["cancel", (who) => cancelAppointment(ORG, APPOINTMENT, {}, who)],
    [
      "reschedule",
      (who) =>
        rescheduleAppointment(ORG, APPOINTMENT, { date: "2027-01-13", start_time: "09:00" }, who),
    ],
  ];

  for (const [what, run] of ACTIONS) {
    it(`${what}: a caller below operator, or tied to its own professional, is refused before anything is read`, async () => {
      for (const who of [BELOW, TIED]) {
        const err = await refusal(() => run(who));
        expect(err.code).toBe("FORBIDDEN");
        expect(err.details).toEqual({ required_role: "operator" });
        for (const fn of everything()) expect(fn).not.toHaveBeenCalled();
      }
    });
  }
});

describe("the form's options", () => {
  it("are the active services and the professionals that receive appointments, with the business's today", async () => {
    const services = [{ id: SERVICE, name: "Example service" }];
    const professionals = [{ id: PROFESSIONAL, name: "Example professional" }];
    repo.listActiveServiceRows.mockResolvedValue(services);
    repo.listBookableProfessionalRows.mockResolvedValue(professionals);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-12T15:00:00.000Z"));

    expect(await readOptions(ORG, WHOLE)).toEqual({
      timezone: FRAME.timezone,
      today: FRAME.today,
      services,
      professionals,
    });
    expect(repo.readBusinessFrame).toHaveBeenCalledWith(
      DB,
      ORG,
      new Date("2027-01-12T15:00:00.000Z"),
    );
    expect(repo.listActiveServiceRows).toHaveBeenCalledWith(DB, ORG);
    expect(repo.listBookableProfessionalRows).toHaveBeenCalledWith(DB, ORG);
    // A read: no calendar is made, nothing is booked.
    expect(calendar.ensureBusinessCalendar).not.toHaveBeenCalled();
    for (const fn of Object.values(booking)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("the free slots", () => {
  const member = (id: string, name: string, remaining = 1) => ({
    professional_id: id,
    name,
    remaining_capacity: remaining,
  });
  const slot = (start: string, end: string, members = [member(PROFESSIONAL, "Example")]) => ({
    start_time: start,
    end_time: end,
    available_members: members,
  });
  const QUERY = { service_id: SERVICE, from: "2027-01-12", to: "2027-01-14" };

  /** The period's days as the calculation answers them: the slots given, in the order of the days. */
  const periodOf =
    (...slotsByDay: unknown[][]) =>
    async (input: { dates: string[] }) => ({
      service: { id: SERVICE },
      days: input.dates.map((date, index) => ({
        date,
        slots: slotsByDay[Math.min(index, slotsByDay.length - 1)] ?? [],
      })),
    });

  it("are one calculation for the whole period, in the business's time zone, with no calendar", async () => {
    await readAvailability(ORG, QUERY, WHOLE);
    expect(availability.getServicePeriodSlots.mock.calls.map((call) => call[0])).toEqual([
      {
        organizationId: ORG,
        serviceId: SERVICE,
        dates: ["2027-01-12", "2027-01-13", "2027-01-14"],
        timezone: FRAME.timezone,
      },
    ]);
    // The calculation that asks for a calendar is not the one used, and none is made.
    expect(availability.getAvailableSlots).not.toHaveBeenCalled();
    expect(calendar.ensureBusinessCalendar).not.toHaveBeenCalled();
    expect(calendar.findBusinessCalendar).not.toHaveBeenCalled();
    for (const fn of Object.values(booking)) expect(fn).not.toHaveBeenCalled();
  });

  it("leave out the slots the database says have started, at the instant of the clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2027-01-12T13:10:00.000Z");
    vi.setSystemTime(now);
    availability.getServicePeriodSlots.mockImplementation(
      periodOf([slot("09:00", "09:45"), slot("10:30", "11:15")], [slot("09:00", "09:45")], []),
    );
    repo.listSlotsNotStarted.mockResolvedValue(new Set(["2027-01-12 10:30", "2027-01-13 09:00"]));

    const view = await readAvailability(ORG, QUERY, WHOLE);

    // Every slot computed is asked about, with its own day, in the business's zone.
    expect(repo.listSlotsNotStarted).toHaveBeenCalledTimes(1);
    expect(repo.listSlotsNotStarted).toHaveBeenCalledWith(DB, FRAME.timezone, now, [
      { date: "2027-01-12", start_time: "09:00" },
      { date: "2027-01-12", start_time: "10:30" },
      { date: "2027-01-13", start_time: "09:00" },
    ]);
    expect(repo.readBusinessFrame).toHaveBeenCalledWith(DB, ORG, now);
    expect(view).toEqual({
      days: [
        {
          date: "2027-01-12",
          slots: [
            {
              start_time: "10:30",
              end_time: "11:15",
              professionals: [{ id: PROFESSIONAL, name: "Example" }],
            },
          ],
        },
        {
          date: "2027-01-13",
          slots: [
            {
              start_time: "09:00",
              end_time: "09:45",
              professionals: [{ id: PROFESSIONAL, name: "Example" }],
            },
          ],
        },
        // A day with no free slot keeps its line.
        { date: "2027-01-14", slots: [] },
      ],
    });
  });

  it("a slot of the same time on another day is not taken for the one that started", async () => {
    availability.getServicePeriodSlots.mockImplementation(periodOf([slot("09:00", "09:45")]));
    repo.listSlotsNotStarted.mockResolvedValue(new Set(["2027-01-13 09:00", "2027-01-14 09:00"]));
    const view = await readAvailability(ORG, QUERY, WHOLE);
    expect(view.days.map((day) => day.slots.length)).toEqual([0, 1, 1]);
  });

  it("name who is free, by name whatever the order they came in, and nothing of how many places", async () => {
    availability.getServicePeriodSlots.mockImplementation(
      periodOf([
        slot("09:00", "09:45", [
          member(OTHER_PROFESSIONAL, "zoe", 3),
          member(PROFESSIONAL, "Bruno", 1),
          member(SERVICE, "ana", 2),
          member(CUSTOMER, "Ana", 2),
        ]),
      ]),
    );
    repo.listSlotsNotStarted.mockResolvedValue(new Set(["2027-01-12 09:00"]));
    const view = await readAvailability(
      ORG,
      { service_id: SERVICE, from: "2027-01-12", to: "2027-01-12" },
      WHOLE,
    );
    expect(view.days[0]!.slots[0]!.professionals).toEqual([
      { id: CUSTOMER, name: "Ana" },
      { id: SERVICE, name: "ana" },
      { id: PROFESSIONAL, name: "Bruno" },
      { id: OTHER_PROFESSIONAL, name: "zoe" },
    ]);
  });

  it("a slot that ends with the day ends at 00:00 on the clock", async () => {
    availability.getServicePeriodSlots.mockImplementation(periodOf([slot("23:00", "24:00")]));
    repo.listSlotsNotStarted.mockResolvedValue(new Set(["2027-01-12 23:00"]));
    const view = await readAvailability(
      ORG,
      { service_id: SERVICE, from: "2027-01-12", to: "2027-01-12" },
      WHOLE,
    );
    expect(view.days[0]!.slots[0]).toMatchObject({ start_time: "23:00", end_time: "00:00" });
  });

  it("the 404 of a service that is not the organization's passes as it came", async () => {
    const notFound = errors.notFound("Service", SERVICE);
    availability.getServicePeriodSlots.mockRejectedValue(notFound);
    await expect(readAvailability(ORG, QUERY, WHOLE)).rejects.toBe(notFound);
    expect(repo.listSlotsNotStarted).not.toHaveBeenCalled();
  });
});

describe("a booking", () => {
  it("books in the server's calendar, as manual, with the request's key and the author", async () => {
    const row = await bookAppointment(
      ORG,
      { ...BOOKING, customer_id: CUSTOMER, professional_id: PROFESSIONAL },
      KEY,
      WHOLE,
    );
    expect(booking.createAppointment).toHaveBeenCalledTimes(1);
    expect(booking.createAppointment).toHaveBeenCalledWith({
      organizationId: ORG,
      calendarId: CALENDAR,
      serviceId: SERVICE,
      professionalId: PROFESSIONAL,
      customerId: CUSTOMER,
      customerName: null,
      customerPhone: null,
      date: "2027-01-12",
      startTime: "09:00",
      source: "manual",
      idempotencyKey: KEY,
      author: AUTHOR,
    });
    expect(calendar.ensureBusinessCalendar).toHaveBeenCalledWith(ORG);
    // The answer is read after the booking, as the whole organization reads.
    expect(row).toBe(ROW);
    expect(repo.findAppointmentRow).toHaveBeenCalledWith(DB, ORG, APPOINTMENT, FRAME, WHOLE_READER);
    expect(
      orderOf(
        ["service", repo.hasActiveService],
        ["customer", repo.hasCustomerCard],
        ["calendar", calendar.ensureBusinessCalendar],
        ["book", booking.createAppointment],
        ["frame", repo.readBusinessFrame],
        ["read", repo.findAppointmentRow],
      ),
    ).toEqual(["service", "customer", "calendar", "book", "frame", "read"]);
  });

  it("a name typed is booked with no card, and no card is asked about", async () => {
    await bookAppointment(
      ORG,
      { ...BOOKING, customer_name: "Example walk-in", customer_phone: "+00 1" },
      KEY,
      WHOLE,
    );
    expect(repo.hasCustomerCard).not.toHaveBeenCalled();
    expect(booking.createAppointment.mock.calls[0]![0]).toMatchObject({
      customerId: null,
      customerName: "Example walk-in",
      customerPhone: "+00 1",
      professionalId: null,
    });
  });

  it("a service that is not an active one of the organization is 404, and no calendar is made", async () => {
    repo.hasActiveService.mockResolvedValue(false);
    const err = await refusal(() =>
      bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
    );
    expect(err).toMatchObject({
      code: "NOT_FOUND",
      httpStatus: 404,
      details: { resource: "Service", id: SERVICE },
    });
    expect(repo.hasActiveService).toHaveBeenCalledWith(DB, ORG, SERVICE);
    expect(calendar.ensureBusinessCalendar).not.toHaveBeenCalled();
    expect(booking.createAppointment).not.toHaveBeenCalled();
  });

  it("a card that is not the organization's, or is deleted, is the 404 of one that does not exist, and no calendar is made", async () => {
    repo.hasCustomerCard.mockResolvedValue(false);
    const err = await refusal(() =>
      bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
    );
    // Word for word what the booking answers for a customer it does not know.
    expect(err).toMatchObject({
      code: "NOT_FOUND",
      httpStatus: 404,
      message: errors.notFound("Customer", CUSTOMER).message,
      details: { resource: "Customer", id: CUSTOMER },
    });
    expect(repo.hasCustomerCard).toHaveBeenCalledWith(DB, ORG, CUSTOMER);
    expect(calendar.ensureBusinessCalendar).not.toHaveBeenCalled();
    expect(booking.createAppointment).not.toHaveBeenCalled();
  });

  it("a slot that cannot be booked is 409 CONFLICT with the reason slot_conflict, and nothing is read back", async () => {
    booking.createAppointment.mockResolvedValue({ status: "slot_conflict" });
    const err = await refusal(() =>
      bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      httpStatus: 409,
      details: { reason: "slot_conflict" },
    });
    expect(repo.findAppointmentRow).not.toHaveBeenCalled();
  });

  it("the refusal says which of the two it is: taken by somebody, or offered by nobody", async () => {
    for (const reason of ["slot_conflict", "slot_not_offered"] as const) {
      booking.createAppointment.mockResolvedValue({ status: "slot_conflict", reason });
      const err = await refusal(() =>
        bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
      );
      expect(err, reason).toMatchObject({
        code: "CONFLICT",
        httpStatus: 409,
        message: "slot_conflict",
        details: { reason },
      });
    }
  });

  it("the booking's own refusal passes as it came", async () => {
    const notFound = errors.notFound("Customer", CUSTOMER);
    booking.createAppointment.mockRejectedValue(notFound);
    await expect(
      bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
    ).rejects.toBe(notFound);
  });

  it("an appointment that cannot be read after it was booked is a fault, never an empty answer", async () => {
    repo.findAppointmentRow.mockResolvedValue(null);
    const err = await refusal(() =>
      bookAppointment(ORG, { ...BOOKING, customer_id: CUSTOMER }, KEY, WHOLE),
    );
    expect(err.code).toBe("INTERNAL");
  });
});

describe("a confirmation and a cancellation", () => {
  it("confirm: the appointment must be shown, then the booking judges, then it is read again", async () => {
    const row = await confirmAppointment(ORG, APPOINTMENT, WHOLE);
    expect(booking.transitionAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      "confirmed",
      null,
      {
        author: AUTHOR,
      },
    );
    expect(row).toBe(ROW);
    expect(repo.findAppointmentRow).toHaveBeenCalledTimes(2);
    for (const call of repo.findAppointmentRow.mock.calls) {
      expect(call).toEqual([DB, ORG, APPOINTMENT, FRAME, WHOLE_READER]);
    }
    expect(
      orderOf(["read", repo.findAppointmentRow], ["write", booking.transitionAppointment]),
    ).toEqual(["read", "write", "read"]);
  });

  it("cancel: hands the reason to the booking, or none", async () => {
    await cancelAppointment(ORG, APPOINTMENT, { reason: "Synthetic reason" }, WHOLE);
    expect(booking.transitionAppointment).toHaveBeenLastCalledWith(
      ORG,
      APPOINTMENT,
      "cancelled",
      "Synthetic reason",
      { author: AUTHOR },
    );
    await cancelAppointment(ORG, APPOINTMENT, {}, WHOLE);
    expect(booking.transitionAppointment).toHaveBeenLastCalledWith(
      ORG,
      APPOINTMENT,
      "cancelled",
      null,
      { author: AUTHOR },
    );
  });

  for (const [name, run] of [
    ["confirm", () => confirmAppointment(ORG, APPOINTMENT, WHOLE)],
    ["cancel", () => cancelAppointment(ORG, APPOINTMENT, {}, WHOLE)],
  ] as const) {
    it(`${name}: an appointment the agenda does not show is 404, and the booking is asked nothing`, async () => {
      repo.findAppointmentRow.mockResolvedValue(null);
      const err = await refusal(run);
      expect(err).toMatchObject({
        code: "NOT_FOUND",
        httpStatus: 404,
        message: errors.notFound("Appointment", APPOINTMENT).message,
        details: { resource: "Appointment", id: APPOINTMENT },
      });
      for (const fn of Object.values(booking)) expect(fn).not.toHaveBeenCalled();
    });

    it(`${name}: the refusal of the status passes as the booking gave it, and nothing is read after`, async () => {
      const refused = errors.appointmentInvalidState(APPOINTMENT, name, "completed");
      booking.transitionAppointment.mockRejectedValue(refused);
      await expect(run()).rejects.toBe(refused);
      expect(repo.findAppointmentRow).toHaveBeenCalledTimes(1);
    });
  }
});

describe("a reschedule", () => {
  const SLOT = { date: "2027-01-13", start_time: "09:00" };

  it("asks the booking to move it, by the author, and answers the new appointment and what it replaces", async () => {
    repo.findAppointmentRow.mockResolvedValueOnce(ROW).mockResolvedValueOnce(NEW_ROW);
    const moved = await rescheduleAppointment(
      ORG,
      APPOINTMENT,
      { ...SLOT, professional_id: OTHER_PROFESSIONAL },
      WHOLE,
    );
    expect(booking.rescheduleAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      { date: "2027-01-13", start_time: "09:00", professional_id: OTHER_PROFESSIONAL },
      undefined,
      { author: AUTHOR },
    );
    expect(moved).toEqual({ appointment: NEW_ROW, replaces: APPOINTMENT });
    expect(repo.findAppointmentRow.mock.calls.map((call) => call[2])).toEqual([
      APPOINTMENT,
      NEW_APPOINTMENT,
    ]);
  });

  it("without a professional, leaves the choice to the booking: the same one", async () => {
    await rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE);
    expect(booking.rescheduleAppointment.mock.calls[0]![2]).toEqual({
      ...SLOT,
      professional_id: null,
    });
  });

  it("an appointment the agenda does not show is 404, and the booking is asked nothing", async () => {
    repo.findAppointmentRow.mockResolvedValue(null);
    const err = await refusal(() => rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE));
    expect(err).toMatchObject({
      code: "NOT_FOUND",
      details: { resource: "Appointment", id: APPOINTMENT },
    });
    for (const fn of Object.values(booking)) expect(fn).not.toHaveBeenCalled();
  });

  it("what the booking refuses is answered by the booking's own refusal", async () => {
    booking.rescheduleAppointment.mockResolvedValue({
      status: "invalid_state",
      current_status: "cancelled",
    });
    expect(await refusal(() => rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE))).toMatchObject(
      {
        code: "APPOINTMENT_INVALID_STATE",
        httpStatus: 409,
        details: { appointment_id: APPOINTMENT, action: "reschedule", status: "cancelled" },
      },
    );

    booking.rescheduleAppointment.mockResolvedValue({ status: "slot_conflict" });
    expect(await refusal(() => rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE))).toMatchObject(
      {
        code: "CONFLICT",
        httpStatus: 409,
        details: { appointment_id: APPOINTMENT, reason: "slot_conflict" },
      },
    );

    booking.rescheduleAppointment.mockResolvedValue({ status: "reschedule_notice" });
    expect(await refusal(() => rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE))).toMatchObject(
      {
        code: "CONFLICT",
        httpStatus: 409,
        details: { appointment_id: APPOINTMENT, reason: "reschedule_notice" },
      },
    );
    // Nothing was read after any of the three: only the first look at the appointment.
    expect(repo.findAppointmentRow).toHaveBeenCalledTimes(3);
  });

  it("a reschedule that booked and names no appointment is a fault", async () => {
    booking.rescheduleAppointment.mockResolvedValue({ status: "booked" });
    const err = await refusal(() => rescheduleAppointment(ORG, APPOINTMENT, SLOT, WHOLE));
    expect(err.code).toBe("INTERNAL");
  });
});
