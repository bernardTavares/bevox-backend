/**
 * What the AI proposes for the agenda, read: a proposal that books, moves or
 * cancels an appointment (`create-appointment`, `reschedule-appointment`,
 * `cancel-appointment`) turned into what it would write in this business, or
 * into why it cannot be made. Two callers share the reading: the seam that
 * makes an approved action (`src/modules/executions/seams.ts`) and the words
 * a person reads before approving (`src/modules/approvals/actions.ts`). So
 * what a screen says can be made is what the seam then makes.
 *
 * Nothing is made up. A service, a professional, a day or a time that the
 * proposal does not say in a form read here, or that is not this business's,
 * is a problem (`AGENDA_PROBLEMS`), and the action is not made: never a
 * default, never the nearest value. A proposal's parameters are whatever a
 * model wrote; nothing checked them before they arrived.
 *
 * The names read. The agent harness sends its own tools' names; the names
 * this server took before them still count:
 *
 * | Asks for           | Harness                       | Before            |
 * |--------------------|-------------------------------|-------------------|
 * | the service        | `service_id`                  | `service_id`      |
 * | the professional   | `member_id`                   | `professional_id` |
 * | the slot, to book  | `date` and `start_time`       | `start_at`        |
 * | the slot, to move  | `new_date`, `new_start_time`  | `start_at`        |
 * | the appointment    | `appointment_id`              | `appointment_id`  |
 *
 * A day is `YYYY-MM-DD` of a day the calendar has and a time `HH:MM` of the
 * clock, both on the business's clock; `start_at` is an ISO 8601 instant with
 * its offset, on a whole minute. With both ways of saying the slot, the two
 * must say the same one. A professional named twice must be the same one; a
 * booking that names none is for anyone available, as every booking is.
 *
 * What is never read from a proposal: the calendar (`calendar_id`: the
 * business's own is used, `src/modules/agenda/calendar.ts`), the customer's
 * name and phone (`customer_name`, `customer_phone`) and the reason of a
 * cancel. The customer is the conversation's, and the phone the number that
 * conversation was written from (its channel's), never one typed by a model
 * or by the team.
 *
 * Whose appointment. A move or a cancel reaches only an appointment of the
 * organization that is the conversation's customer's. Any other id (another
 * organization's, another customer's, one booked for nobody, none) answers
 * the same: `appointment_unknown`.
 *
 * The same proposal twice. A booking and a move leave the proposal's key on
 * the appointment they make. Read again, the proposal is a repeat
 * (`repeatOf`): it can be made, and making it writes nothing.
 *
 * Reading writes nothing, and never makes a calendar: a business that has
 * none is read on the organization's own time zone.
 *
 * Parameterized SQL; no static `@db` import. Every statement is scoped by the
 * organization. Nothing here logs.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { decideAppointmentAction } from "./booking.js";
import { isCalendarDate, isClockTime } from "./schemas.js";

type Db = ReturnType<typeof getDb>;

// ---------------------------------------------------------------------------
// The actions and what may be wrong with one
// ---------------------------------------------------------------------------

/** The proposals that write an appointment, and what each does. */
export const AGENDA_PROPOSAL_ACTIONS = Object.freeze({
  "create-appointment": "book",
  "reschedule-appointment": "move",
  "cancel-appointment": "cancel",
} as const);

export type AgendaActionType = "book" | "move" | "cancel";

/** What the action does to an appointment; null for a name that does none of the three. */
export function agendaActionType(action: string): AgendaActionType | null {
  return Object.hasOwn(AGENDA_PROPOSAL_ACTIONS, action)
    ? AGENDA_PROPOSAL_ACTIONS[action as keyof typeof AGENDA_PROPOSAL_ACTIONS]
    : null;
}

/**
 * Why an action cannot be made, in fixed words:
 *
 *  - `conversation_unknown`: the conversation, or its customer, is not the
 *    organization's (any more);
 *  - `service_unknown`: no service, or not an active service of the business;
 *  - `professional_unknown`: a professional named that is not an active one
 *    of the business, or two that are not the same;
 *  - `time_unknown`: no day and time, a form not read here, or two that say
 *    different slots;
 *  - `time_past`: the slot has already started;
 *  - `appointment_unknown`: no appointment, or not one of this customer;
 *  - `appointment_closed`: the appointment is cancelled or over, or, for a
 *    cancel, was moved (the one that replaced it stands).
 */
export const AGENDA_PROBLEMS = [
  "conversation_unknown",
  "service_unknown",
  "professional_unknown",
  "time_unknown",
  "time_past",
  "appointment_unknown",
  "appointment_closed",
] as const;
export type AgendaProblem = (typeof AGENDA_PROBLEMS)[number];

/**
 * Whether the problem is the agenda refusing what was understood (the slot
 * has started, the appointment is closed) and not the proposal failing to
 * say something of this business.
 */
export function isAgendaRefusal(problem: AgendaProblem): boolean {
  return problem === "time_past" || problem === "appointment_closed";
}

// ---------------------------------------------------------------------------
// What a proposal asks, read with no database
// ---------------------------------------------------------------------------

/** What a proposal asks, as written: nothing looked up yet. */
export interface AgendaAsk {
  type: AgendaActionType;
  /** The service of a booking. */
  serviceId: string | null;
  /** The professional named; null when none was. */
  professionalId: string | null;
  /** The appointment of a move or a cancel. */
  appointmentId: string | null;
  /** The slot as a day and a time on the business's clock. */
  local: { date: string; startTime: string } | null;
  /** The slot as an instant, in UTC text. */
  instant: string | null;
}

export type AgendaAskReading =
  | { ask: AgendaAsk; problem: null }
  | { ask: null; problem: AgendaProblem };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A parameter as written: not there, a text, or something that is no text. */
type Written = { kind: "absent" } | { kind: "text"; text: string } | { kind: "unreadable" };

function written(params: Record<string, unknown>, name: string): Written {
  const value = Object.hasOwn(params, name) ? params[name] : undefined;
  if (value === undefined || value === null) return { kind: "absent" };
  if (typeof value !== "string") return { kind: "unreadable" };
  const text = value.trim();
  return text.length === 0 ? { kind: "absent" } : { kind: "text", text };
}

/** The id a parameter names: null when it names none, `false` when what it says is no id. */
function idOf(value: Written): string | null | false {
  if (value.kind === "absent") return null;
  if (value.kind === "unreadable" || !UUID.test(value.text)) return false;
  return value.text.toLowerCase();
}

const INSTANT =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-](\d{2}):(\d{2}))$/;

/**
 * An ISO 8601 instant with its offset, on a whole minute, as UTC text; null
 * for anything else. A text with no offset would be read on whatever clock
 * the database has, and words such as "tomorrow" are dates to a database:
 * neither is an instant somebody wrote.
 */
function instantOf(text: string): string | null {
  const match = INSTANT.exec(text);
  if (!match) return null;
  const [, day, hour, minute, second, fraction, zone, zoneHour, zoneMinute] = match;
  if (!isCalendarDate(day) || !isClockTime(`${hour}:${minute}`)) return null;
  if (second !== undefined && second !== "00") return null;
  if (fraction !== undefined && /[^0]/.test(fraction)) return null;
  if (zone !== "Z" && (Number(zoneHour) > 14 || Number(zoneMinute) > 59)) return null;
  const instant = new Date(text);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

/** The professional named, by either name; `false` when what is written names no one. */
function professionalOf(params: Record<string, unknown>): string | null | false {
  const harness = idOf(written(params, "member_id"));
  const before = idOf(written(params, "professional_id"));
  if (harness === false || before === false) return false;
  if (harness !== null && before !== null && harness !== before) return false;
  return harness ?? before;
}

/** The slot written under these names; `false` when it is not understood. */
function slotOf(
  params: Record<string, unknown>,
  dateName: string,
  timeName: string,
): Pick<AgendaAsk, "local" | "instant"> | false {
  const date = written(params, dateName);
  const time = written(params, timeName);
  const at = written(params, "start_at");
  if (date.kind === "unreadable" || time.kind === "unreadable" || at.kind === "unreadable") {
    return false;
  }

  let local: AgendaAsk["local"] = null;
  if (date.kind === "text" || time.kind === "text") {
    // A day with no time, or a time with no day, is no slot.
    if (date.kind !== "text" || time.kind !== "text") return false;
    if (!isCalendarDate(date.text) || !isClockTime(time.text)) return false;
    local = { date: date.text, startTime: time.text };
  }

  let instant: string | null = null;
  if (at.kind === "text") {
    instant = instantOf(at.text);
    if (instant === null) return false;
  }

  if (local === null && instant === null) return false;
  return { local, instant };
}

/**
 * What a proposal of the agenda asks, read from its parameters alone. The
 * first thing not understood is the answer, in this order: the service or the
 * appointment, the professional, the slot.
 */
export function readAgendaAsk(type: AgendaActionType, params: unknown): AgendaAskReading {
  const given: Record<string, unknown> =
    typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const ask: AgendaAsk = {
    type,
    serviceId: null,
    professionalId: null,
    appointmentId: null,
    local: null,
    instant: null,
  };
  const problem = (word: AgendaProblem): AgendaAskReading => ({ ask: null, problem: word });

  if (type === "book") {
    const service = idOf(written(given, "service_id"));
    if (service === null || service === false) return problem("service_unknown");
    ask.serviceId = service;
  } else {
    const appointment = idOf(written(given, "appointment_id"));
    if (appointment === null || appointment === false) return problem("appointment_unknown");
    ask.appointmentId = appointment;
  }
  if (type === "cancel") return { ask, problem: null };

  const professional = professionalOf(given);
  if (professional === false) return problem("professional_unknown");
  ask.professionalId = professional;

  const slot =
    type === "book"
      ? slotOf(given, "date", "start_time")
      : slotOf(given, "new_date", "new_start_time");
  if (slot === false) return problem("time_unknown");
  ask.local = slot.local;
  ask.instant = slot.instant;
  return { ask, problem: null };
}

// ---------------------------------------------------------------------------
// The proposal read against the business
// ---------------------------------------------------------------------------

export interface AgendaServiceRead {
  id: string;
  name: string;
  durationMinutes: number;
  /** The stored decimal, or null for a service with no price. */
  priceAmount: string | null;
  currency: string;
}

/** Of a professional, the id and the name: never its e-mail or phone. */
export interface AgendaProfessionalRead {
  id: string;
  name: string;
}

/** A day and a time on the clock of the calendar the appointment is, or will be, in. */
export interface AgendaSlotRead {
  date: string;
  startTime: string;
}

export interface AgendaAppointmentRead {
  id: string;
  status: string;
  slot: AgendaSlotRead;
  service: AgendaServiceRead;
  professional: AgendaProfessionalRead;
}

/** Who a booking is for: the conversation's customer, and the number it was written from. */
export interface AgendaCustomerRead {
  id: string;
  name: string | null;
  phone: string | null;
}

/**
 * A proposal of the agenda as the business reads it. When `runnable` is
 * false, `problem` says why and every other part is null.
 *
 *  - `service`: the service to book; the appointment's own in a move or a
 *    cancel;
 *  - `professional`: the one named, or null for anyone available, in a
 *    booking; the one named or else the appointment's own in a move; the
 *    appointment's own in a cancel;
 *  - `slot`: where a booking or a move puts the appointment; null in a cancel;
 *  - `appointment`: the one a move or a cancel changes, as it is now;
 *  - `calendarId`: the business's calendar, or null while it has none;
 *  - `repeatOf`: the appointment this same proposal already made. The parts
 *    are then that appointment's, and making the action again writes nothing.
 */
export interface AgendaAction {
  type: AgendaActionType;
  runnable: boolean;
  problem: AgendaProblem | null;
  repeatOf: string | null;
  calendarId: string | null;
  timezone: string | null;
  customer: AgendaCustomerRead | null;
  service: AgendaServiceRead | null;
  professional: AgendaProfessionalRead | null;
  slot: AgendaSlotRead | null;
  appointment: AgendaAppointmentRead | null;
}

/** The parts of an action that can be made, beyond the conversation's own. */
type AgendaParts = Partial<
  Pick<AgendaAction, "repeatOf" | "timezone" | "service" | "professional" | "slot" | "appointment">
>;

const NO_PARTS = {
  repeatOf: null,
  calendarId: null,
  timezone: null,
  customer: null,
  service: null,
  professional: null,
  slot: null,
  appointment: null,
} as const;

function refused(type: AgendaActionType, problem: AgendaProblem): AgendaAction {
  return { type, runnable: false, problem, ...NO_PARTS };
}

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** A text with something in it, or null: a phone or a name of spaces only is none. */
const filledOrNull = (value: unknown): string | null => {
  const text = textOrNull(value)?.trim() ?? "";
  return text.length === 0 ? null : text;
};

/** The conversation's customer and where the business books. */
interface Frame {
  customer: AgendaCustomerRead;
  calendarId: string | null;
  timezone: string;
}

/**
 * The conversation of the organization with its customer, the number the
 * conversation was written from, and the business's calendar: the oldest
 * active one, the one the agenda books in, or none, and then the
 * organization's own time zone. Null when the conversation is not the
 * organization's or its customer is deleted.
 */
async function readFrame(
  db: Db,
  organizationId: string,
  conversationId: string,
): Promise<Frame | null> {
  const res = await db.execute(
    sql`SELECT cu.id AS customer_id, cu.full_name, ch.phone_number AS wrote_from,
               cal.id AS calendar_id, COALESCE(cal.timezone, o.timezone) AS timezone
          FROM conversations c
          JOIN organizations o ON o.id = c.organization_id
          JOIN customers cu
            ON cu.id = c.customer_id AND cu.organization_id = c.organization_id
           AND cu.deleted_at IS NULL
          LEFT JOIN customer_channels ch
            ON ch.id = c.customer_channel_id AND ch.organization_id = c.organization_id
           AND ch.customer_id = c.customer_id
          LEFT JOIN LATERAL (
                 SELECT k.id, k.timezone
                   FROM calendars k
                  WHERE k.organization_id = c.organization_id AND k.is_active = true
                  ORDER BY k.created_at ASC, k.id ASC
                  LIMIT 1) cal ON true
         WHERE c.id = ${conversationId} AND c.organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  if (typeof row["timezone"] !== "string") {
    throw errors.internal("agenda action: the business has no time zone to read");
  }
  return {
    customer: {
      id: String(row["customer_id"]),
      name: filledOrNull(row["full_name"]),
      phone: filledOrNull(row["wrote_from"]),
    },
    calendarId: textOrNull(row["calendar_id"]),
    timezone: row["timezone"],
  };
}

function serviceOf(row: Raw): AgendaServiceRead {
  return {
    id: String(row["service_id"]),
    name: String(row["service_name"]),
    durationMinutes: Number(row["duration_minutes"]),
    priceAmount: textOrNull(row["price_amount"]),
    currency: String(row["currency"]),
  };
}

/** An active service of the organization; null for any other id. */
async function readService(
  db: Db,
  organizationId: string,
  serviceId: string,
): Promise<AgendaServiceRead | null> {
  const res = await db.execute(
    sql`SELECT id AS service_id, name AS service_name, duration_minutes, price_amount, currency
          FROM services
         WHERE id = ${serviceId} AND organization_id = ${organizationId} AND is_active = true
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? serviceOf(row) : null;
}

/** An active professional of the organization; null for any other id. */
async function readProfessional(
  db: Db,
  organizationId: string,
  professionalId: string,
): Promise<AgendaProfessionalRead | null> {
  const res = await db.execute(
    sql`SELECT id, name
          FROM professionals
         WHERE id = ${professionalId} AND organization_id = ${organizationId}
           AND is_active = true
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? { id: String(row["id"]), name: String(row["name"]) } : null;
}

interface AppointmentRow extends AgendaAppointmentRead {
  customerId: string | null;
  cancellationReason: string | null;
  /** The time zone of the calendar the appointment is in: a move books there. */
  timezone: string;
}

/**
 * An appointment of the organization, with its service and professional and
 * its day and time on its own calendar's clock; null for any other id.
 */
async function readAppointment(
  db: Db,
  organizationId: string,
  appointmentId: string,
): Promise<AppointmentRow | null> {
  const res = await db.execute(
    sql`SELECT a.id, a.status, a.cancellation_reason, a.customer_id, k.timezone,
               to_char(a.start_at AT TIME ZONE k.timezone, 'YYYY-MM-DD') AS date,
               to_char(a.start_at AT TIME ZONE k.timezone, 'HH24:MI') AS start_time,
               s.id AS service_id, s.name AS service_name, s.duration_minutes,
               s.price_amount, s.currency,
               p.id AS professional_id, p.name AS professional_name
          FROM appointments a
          JOIN calendars k ON k.id = a.calendar_id AND k.organization_id = a.organization_id
          JOIN services s ON s.id = a.service_id AND s.organization_id = a.organization_id
          JOIN professionals p
            ON p.id = a.professional_id AND p.organization_id = a.organization_id
         WHERE a.id = ${appointmentId} AND a.organization_id = ${organizationId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return {
    id: String(row["id"]),
    status: String(row["status"]),
    slot: { date: String(row["date"]), startTime: String(row["start_time"]) },
    service: serviceOf(row),
    professional: {
      id: String(row["professional_id"]),
      name: String(row["professional_name"]),
    },
    customerId: textOrNull(row["customer_id"]),
    cancellationReason: textOrNull(row["cancellation_reason"]),
    timezone: String(row["timezone"]),
  };
}

/** The appointment of the organization that holds this key; null when none does. */
async function findAppointmentByKey(
  db: Db,
  organizationId: string,
  key: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT id FROM appointments
         WHERE organization_id = ${organizationId} AND idempotency_key = ${key}
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

/**
 * The slot asked for, on the clock of `timezone`, and whether it has already
 * started by the database's own clock. Null when the proposal says the slot
 * both ways and the two are not the same one there.
 */
async function readSlot(
  db: Db,
  timezone: string,
  ask: AgendaAsk,
): Promise<(AgendaSlotRead & { past: boolean }) | null> {
  if (ask.instant !== null) {
    const res = await db.execute(
      sql`SELECT to_char(x.at AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS date,
                 to_char(x.at AT TIME ZONE ${timezone}, 'HH24:MI') AS start_time,
                 (x.at <= now()) AS past
            FROM (SELECT ${ask.instant}::timestamptz AS at) x`,
    );
    const row = res.rows[0] as Raw;
    const slot = { date: String(row["date"]), startTime: String(row["start_time"]) };
    if (
      ask.local !== null &&
      (ask.local.date !== slot.date || ask.local.startTime !== slot.startTime)
    ) {
      return null;
    }
    return { ...slot, past: row["past"] === true };
  }
  if (ask.local === null) return null;
  const res = await db.execute(
    sql`SELECT (((${ask.local.date} || ' ' || ${ask.local.startTime})::timestamp
                 AT TIME ZONE ${timezone}) <= now()) AS past`,
  );
  return { ...ask.local, past: (res.rows[0] as Raw)["past"] === true };
}

/** How a move marks the appointment it replaced (`booking.ts`). */
const REPLACED = "rescheduled";

export interface ReadAgendaActionInput {
  organizationId: string;
  conversationId: string;
  proposal: { action: string; params: unknown; idempotency_key: string };
}

/**
 * Reads a proposal that books, moves or cancels an appointment against the
 * business: what it would write, or why it cannot be made. Writes nothing.
 * Whether the slot is still free is not asked here: it is judged, under its
 * locks, when the action is made.
 */
export async function readAgendaAction(input: ReadAgendaActionInput): Promise<AgendaAction> {
  const { organizationId, conversationId, proposal } = input;
  const type = agendaActionType(proposal.action);
  if (type === null) throw errors.internal("agenda action: not an action of the agenda");

  const reading = readAgendaAsk(type, proposal.params);
  if (reading.problem !== null) return refused(type, reading.problem);
  const ask = reading.ask;

  // An id that is none is no conversation of anybody: asked of the database
  // it would be an error of the statement, not an answer.
  if (!UUID.test(organizationId) || !UUID.test(conversationId)) {
    return refused(type, "conversation_unknown");
  }
  const db = getDb();
  const frame = await readFrame(db, organizationId, conversationId);
  if (!frame) return refused(type, "conversation_unknown");

  const understood = (parts: AgendaParts): AgendaAction => ({
    type,
    runnable: true,
    problem: null,
    ...NO_PARTS,
    calendarId: frame.calendarId,
    timezone: frame.timezone,
    customer: frame.customer,
    ...parts,
  });

  // The appointment a move or a cancel is about: this customer's, or none.
  let appointment: AppointmentRow | null = null;
  if (ask.appointmentId !== null) {
    appointment = await readAppointment(db, organizationId, ask.appointmentId);
    if (!appointment || appointment.customerId !== frame.customer.id) {
      return refused(type, "appointment_unknown");
    }
  }
  const asItIs = (row: AppointmentRow): AgendaAppointmentRead => ({
    id: row.id,
    status: row.status,
    slot: row.slot,
    service: row.service,
    professional: row.professional,
  });

  if (type === "cancel") {
    if (!appointment) return refused(type, "appointment_unknown");
    // The rule of statuses is the booking's own: a cancel applies, repeats
    // (the appointment is cancelled already) or is refused (it is over).
    const decision = decideAppointmentAction(appointment.status, "cancel");
    if (decision === "refuse") return refused(type, "appointment_closed");
    // Cancelled already says what the answer says, unless it was moved: then
    // the appointment that replaced it stands, and nothing was cancelled.
    if (decision === "repeat" && appointment.cancellationReason === REPLACED) {
      return refused(type, "appointment_closed");
    }
    return understood({
      timezone: appointment.timezone,
      service: appointment.service,
      professional: appointment.professional,
      appointment: asItIs(appointment),
    });
  }

  // The same proposal made before: the appointment that holds its key.
  const madeId = await findAppointmentByKey(db, organizationId, proposal.idempotency_key);
  if (madeId !== null) {
    const made = await readAppointment(db, organizationId, madeId);
    if (!made || made.customerId !== frame.customer.id || made.id === appointment?.id) {
      return refused(type, "appointment_unknown");
    }
    return understood({
      repeatOf: made.id,
      timezone: made.timezone,
      service: made.service,
      professional: made.professional,
      slot: made.slot,
      appointment: appointment ? asItIs(appointment) : null,
    });
  }

  if (type === "move") {
    if (!appointment) return refused(type, "appointment_unknown");
    if (decideAppointmentAction(appointment.status, "reschedule") !== "apply") {
      return refused(type, "appointment_closed");
    }
    let professional = appointment.professional;
    if (ask.professionalId !== null) {
      const named = await readProfessional(db, organizationId, ask.professionalId);
      if (!named) return refused(type, "professional_unknown");
      professional = named;
    }
    // The appointment's own calendar is where the move books it again.
    const slot = await readSlot(db, appointment.timezone, ask);
    if (!slot) return refused(type, "time_unknown");
    if (slot.past) return refused(type, "time_past");
    return understood({
      timezone: appointment.timezone,
      service: appointment.service,
      professional,
      slot: { date: slot.date, startTime: slot.startTime },
      appointment: asItIs(appointment),
    });
  }

  // A booking.
  if (ask.serviceId === null) return refused(type, "service_unknown");
  const service = await readService(db, organizationId, ask.serviceId);
  if (!service) return refused(type, "service_unknown");
  let professional: AgendaProfessionalRead | null = null;
  if (ask.professionalId !== null) {
    professional = await readProfessional(db, organizationId, ask.professionalId);
    if (!professional) return refused(type, "professional_unknown");
  }
  const slot = await readSlot(db, frame.timezone, ask);
  if (!slot) return refused(type, "time_unknown");
  if (slot.past) return refused(type, "time_past");
  return understood({
    service,
    professional,
    slot: { date: slot.date, startTime: slot.startTime },
  });
}

/**
 * Whether the appointment of the organization was moved to another one: it
 * is cancelled with the mark a move leaves. For a cancel that found the
 * appointment already cancelled: when it was moved, the appointment that
 * replaced it still stands, and the customer's appointment is not cancelled.
 */
export async function appointmentWasReplaced(
  organizationId: string,
  appointmentId: string,
): Promise<boolean> {
  const res = await getDb().execute(
    sql`SELECT 1 FROM appointments
         WHERE id = ${appointmentId} AND organization_id = ${organizationId}
           AND status = 'cancelled' AND cancellation_reason = ${REPLACED}
         LIMIT 1`,
  );
  return res.rows.length > 0;
}
