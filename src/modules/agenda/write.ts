/**
 * What the agenda does besides reading itself, behind the route table
 * (`route-table.ts`): what the form of a new appointment offers, the free
 * slots of a service, and the four writes: book, confirm, cancel and
 * reschedule.
 *
 * Nothing here decides a status or computes a slot. The statuses, the lock of
 * a reschedule, the capacity of a slot and the audit event of each write are
 * the booking's (`src/modules/calendar/booking.ts`), the same for every
 * caller; the free slots are the one calculation of them
 * (`getServiceDaySlots`, `src/modules/calendar/availability.ts`). This file
 * names the author of each write, so the booking records the event in the
 * write's own transaction, with ids and codes only.
 *
 * Every function asks the rules again what the role guard already checked
 * (`requireAgendaMinimum`), before it reads anything: `operator` or above,
 * and never a caller tied to its own professional.
 *
 * The calendar is the server's to choose: the organization's oldest active
 * one, made by the first booking when the organization has none
 * (`ensureBusinessCalendar`, `calendar.ts`). What is known to refuse a
 * booking before that (a service or a customer that is not the
 * organization's) is asked first, so that such a request does not leave a
 * calendar behind. Whether a slot is free only the booking can say, and it
 * needs the calendar: a first booking refused for its slot leaves the
 * calendar made, and nothing else. The free slots are read without a
 * calendar: in the business's time zone, which is the calendar's once there
 * is one.
 *
 * A customer's card is taken only when it is the organization's and not
 * deleted; anything else is the 404 of a customer that does not exist.
 *
 * An appointment is written only when the agenda shows it (`requireShown`):
 * one that is unknown, another organization's, or that points at another
 * organization's service, professional or calendar is the same 404, and
 * nothing is written.
 *
 * Every answer is the appointment as it is after the write, read the way the
 * reads read it. Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { getServiceDaySlots, type Slot } from "@/modules/calendar/availability.js";
import {
  createAppointment,
  rescheduleAppointment as moveAppointment,
  rescheduleRefusal,
  type SlotRefusal,
  transitionAppointment,
} from "@/modules/calendar/booking.js";
import { errors } from "@/shared/errors.js";

import { ensureBusinessCalendar } from "./calendar.js";
import { type AgendaCaller, agendaDaysOf, requireAgendaMinimum } from "./policy.js";
import {
  type AgendaDbOrTx,
  type AgendaReader,
  type AppointmentRow,
  type BusinessFrame,
  findAppointmentRow,
  hasActiveService,
  hasCustomerCard,
  listActiveServiceRows,
  listBookableProfessionalRows,
  listSlotsNotStarted,
  readBusinessFrame,
  slotKey,
} from "./repository.js";
import type {
  AgendaAppointmentCreateBody,
  AgendaAvailabilityQuery,
  AgendaAvailabilityView,
  AgendaCancelBody,
  AgendaOptionsView,
  AgendaRescheduleBody,
  AgendaSlotView,
} from "./schemas.js";

/** Who writes reads the whole agenda: `requireAgendaMinimum` let nobody else in. */
const WHOLE: AgendaReader = { kind: "organization", professionalId: null };

/**
 * The refusal of a slot that cannot be booked, with why for the screen:
 * `slot_conflict` when somebody took it, `slot_not_offered` when nobody
 * offers it. Either way: read the free slots again.
 */
function slotRefusal(reason: SlotRefusal = "slot_conflict") {
  return errors.conflict("slot_conflict", { reason });
}

/**
 * The appointment as the agenda shows it, or the 404 of one that does not
 * exist: asked before a write, so that nothing is written to an appointment
 * the agenda shows to nobody.
 */
async function requireShown(
  db: AgendaDbOrTx,
  organizationId: string,
  appointmentId: string,
  frame: BusinessFrame,
): Promise<void> {
  const row = await findAppointmentRow(db, organizationId, appointmentId, frame, WHOLE);
  if (!row) throw errors.notFound("Appointment", appointmentId);
}

/** The appointment a write just left, for the answer. */
async function readWritten(
  db: AgendaDbOrTx,
  organizationId: string,
  appointmentId: string,
  frame: BusinessFrame,
): Promise<AppointmentRow> {
  const row = await findAppointmentRow(db, organizationId, appointmentId, frame, WHOLE);
  if (!row) throw errors.internal("agenda: the appointment just written cannot be read");
  return row;
}

// ---------------------------------------------------------------------------
// The form of a new appointment
// ---------------------------------------------------------------------------

/**
 * What the form offers: the active services and the professionals that are
 * active and receive appointments, both by name, with the business's time
 * zone and its today. Writes nothing.
 */
export async function readOptions(
  organizationId: string,
  caller: AgendaCaller,
): Promise<AgendaOptionsView> {
  requireAgendaMinimum(caller, "options");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  const services = await listActiveServiceRows(db, organizationId);
  const professionals = await listBookableProfessionalRows(db, organizationId);
  return { timezone: frame.timezone, today: frame.today, services, professionals };
}

/** A time past the last minute of the day is the first of the next, on the clock. */
const onTheClock = (time: string): string => (time === "24:00" ? "00:00" : time);

/** By name ignoring case, then by name, then by id: the same order whatever the database's. */
function byName(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const [left, right] = [a.name.toLowerCase(), b.name.toLowerCase()];
  if (left !== right) return left < right ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A slot as the answer shows it: who is free in it, and nothing of how many places are left. */
function slotView(slot: Slot): AgendaSlotView {
  return {
    start_time: slot.start_time,
    end_time: onTheClock(slot.end_time),
    professionals: slot.available_members
      .map((member) => ({ id: member.professional_id, name: member.name }))
      .sort(byName),
  };
}

/**
 * The free slots of a service, a line a day of the period, in the business's
 * time zone: the calculation of free slots as it is, with the slots that have
 * already started taken out. Writes nothing: an organization with no calendar
 * yet is answered in its own time zone, the one its calendar will be made in.
 * Throws 404 for a service that is not an active one of the organization.
 */
export async function readAvailability(
  organizationId: string,
  query: AgendaAvailabilityQuery,
  caller: AgendaCaller,
): Promise<AgendaAvailabilityView> {
  requireAgendaMinimum(caller, "availability");
  const db = getDb();
  const now = new Date();
  const frame = await readBusinessFrame(db, organizationId, now);

  const days: Array<{ date: string; slots: Slot[] }> = [];
  for (const date of agendaDaysOf(query.from, query.to)) {
    const day = await getServiceDaySlots({
      organizationId,
      serviceId: query.service_id,
      date,
      timezone: frame.timezone,
    });
    days.push({ date, slots: day.slots });
  }

  const notStarted = await listSlotsNotStarted(
    db,
    frame.timezone,
    now,
    days.flatMap((day) =>
      day.slots.map((slot) => ({ date: day.date, start_time: slot.start_time })),
    ),
  );
  return {
    days: days.map((day) => ({
      date: day.date,
      slots: day.slots
        .filter((slot) => notStarted.has(slotKey({ date: day.date, start_time: slot.start_time })))
        .map(slotView),
    })),
  };
}

// ---------------------------------------------------------------------------
// The writes
// ---------------------------------------------------------------------------

/**
 * Books an appointment as `scheduled`, in the business's calendar, by the
 * booking's own rules. `idempotencyKey` is the request's: the same booking
 * sent again answers the first appointment and books nothing.
 *
 * Throws 404 for a service that is not an active one of the organization and
 * for a customer's card that is not the organization's or is deleted, and 409
 * `CONFLICT` when the slot cannot be booked, with `details.reason`
 * `slot_conflict` (somebody took it) or `slot_not_offered` (nobody offers
 * it).
 */
export async function bookAppointment(
  organizationId: string,
  body: AgendaAppointmentCreateBody,
  idempotencyKey: string | undefined,
  caller: AgendaCaller,
): Promise<AppointmentRow> {
  requireAgendaMinimum(caller, "book");
  const db = getDb();

  // Asked before the calendar is made, in the order the booking asks them.
  if (!(await hasActiveService(db, organizationId, body.service_id))) {
    throw errors.notFound("Service", body.service_id);
  }
  if (
    body.customer_id !== undefined &&
    !(await hasCustomerCard(db, organizationId, body.customer_id))
  ) {
    throw errors.notFound("Customer", body.customer_id);
  }

  const calendar = await ensureBusinessCalendar(organizationId);
  const result = await createAppointment({
    organizationId,
    calendarId: calendar.id,
    serviceId: body.service_id,
    professionalId: body.professional_id ?? null,
    customerId: body.customer_id ?? null,
    customerName: body.customer_name ?? null,
    customerPhone: body.customer_phone ?? null,
    date: body.date,
    startTime: body.start_time,
    source: "manual",
    idempotencyKey,
    author: caller.author,
  });
  if (result.status !== "booked" || !result.appointment_id) throw slotRefusal(result.reason);

  // Read after the booking: the calendar may be minutes old.
  const frame = await readBusinessFrame(db, organizationId, new Date());
  return readWritten(db, organizationId, result.appointment_id, frame);
}

/**
 * Takes an appointment from `scheduled` to `confirmed`. On one already
 * confirmed, the same answer and nothing written. Throws 404 for an
 * appointment the agenda does not show and 409 `APPOINTMENT_INVALID_STATE`,
 * with the current status, when the status does not allow it.
 */
export async function confirmAppointment(
  organizationId: string,
  appointmentId: string,
  caller: AgendaCaller,
): Promise<AppointmentRow> {
  requireAgendaMinimum(caller, "confirm");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  await requireShown(db, organizationId, appointmentId, frame);
  await transitionAppointment(organizationId, appointmentId, "confirmed", null, {
    author: caller.author,
  });
  return readWritten(db, organizationId, appointmentId, frame);
}

/**
 * Takes an appointment from `scheduled` or `confirmed` to `cancelled`, with
 * the reason when one is given. On one already cancelled, the same answer and
 * nothing written: the reason stored stays. The same 404 and 409 as a
 * confirmation.
 */
export async function cancelAppointment(
  organizationId: string,
  appointmentId: string,
  body: AgendaCancelBody,
  caller: AgendaCaller,
): Promise<AppointmentRow> {
  requireAgendaMinimum(caller, "cancel");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  await requireShown(db, organizationId, appointmentId, frame);
  await transitionAppointment(organizationId, appointmentId, "cancelled", body.reason ?? null, {
    author: caller.author,
  });
  return readWritten(db, organizationId, appointmentId, frame);
}

/** What a reschedule leaves: the new appointment, and the one it took the place of. */
export interface RescheduledAppointment {
  appointment: AppointmentRow;
  replaces: string;
}

/**
 * Moves an appointment to another slot: the booking books a new one and
 * cancels the old one, as one write under a lock on the old one. Answers the
 * new appointment. Throws 404 for an appointment the agenda does not show,
 * 409 `APPOINTMENT_INVALID_STATE` with the current status when it is not
 * `scheduled` nor `confirmed` (also when another reschedule got there first),
 * and 409 `CONFLICT` with `details.reason` `slot_conflict`,
 * `slot_not_offered` or `reschedule_notice`. Nothing is written in any of
 * them.
 */
export async function rescheduleAppointment(
  organizationId: string,
  appointmentId: string,
  body: AgendaRescheduleBody,
  caller: AgendaCaller,
): Promise<RescheduledAppointment> {
  requireAgendaMinimum(caller, "reschedule");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  await requireShown(db, organizationId, appointmentId, frame);

  const result = await moveAppointment(
    organizationId,
    appointmentId,
    {
      date: body.date,
      start_time: body.start_time,
      professional_id: body.professional_id ?? null,
    },
    undefined,
    { author: caller.author },
  );
  const refusal = rescheduleRefusal(appointmentId, result);
  if (refusal) throw refusal;
  if (!result.appointment_id) {
    throw errors.internal("agenda: a reschedule that booked names no appointment");
  }
  // The new appointment is in the old one's calendar, which the frame holds.
  return {
    appointment: await readWritten(db, organizationId, result.appointment_id, frame),
    replaces: appointmentId,
  };
}
