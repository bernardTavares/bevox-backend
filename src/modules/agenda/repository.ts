/**
 * Repository of the agenda's reads. Parameterized SQL with explicit columns;
 * no static `@db` import (the flat-dist gate). Nothing here writes, and
 * nothing here logs.
 *
 * One organization never reads another's. Every statement is scoped by the
 * organization, and an appointment is read only through a calendar, a service
 * and a professional that are all the organization's: a row that names
 * another organization's is shown to nobody. The customer's card is read only
 * when it is the organization's and not deleted; otherwise the appointment
 * answers what was typed when it was booked, and no card id.
 *
 * The customer's phone. A card answers its own phone. A customer that came in
 * by a channel may have its phone only there: when the card has none, the
 * phone of its channel is answered, chosen by the customers module's own rule
 * (`channelPhones`, `cardOrChannelPhone`), never by one written here. The
 * appointments are chosen first, and only then are the channels of their
 * customers read, once for the statement: there is no index of channels by
 * customer. An appointment with no card to show answers what was typed, as it
 * is, and never a channel's phone.
 *
 * Who reads (`AgendaReader`):
 *
 *  - `organization`: every appointment of the organization, or one
 *    professional's when a filter names it, with the customer's phone and the
 *    reason of a cancellation;
 *  - `own`: only the appointments of one professional, which must still be
 *    linked to the reader's membership when the statement runs (the join asks
 *    it again, so a link changed in between answers nothing rather than
 *    another professional's agenda). The statement of this reader does not
 *    read a customer's phone nor a cancellation's reason, and reads no
 *    channel: no answer can carry what was never read.
 *
 * The business's time. Which day an appointment falls on, and its start and
 * end on the clock, are computed by the database in the business's time zone
 * (`start_at AT TIME ZONE <zone>`), never from the time zone of the session
 * or of the process. A period is asked as days of the business:
 *
 *  - the index is searched on a range of instants that is wider than the
 *    period by a whole day on each side, in UTC. A time zone is at most
 *    fourteen hours from UTC, so every instant whose business day is in the
 *    period is inside that range, whatever the zone and its clock changes;
 *  - the rows found are then kept by their business day, exactly.
 *
 * The instants themselves (`start_at`, `end_at`) leave as UTC text.
 *
 * The index. `appointments` has no index by organization and start. The
 * period is searched by the organization's calendars
 * (`appointments_calendar_start_idx`) and, with a professional, by it
 * (`appointments_prof_start_idx`); both end in `start_at`.
 *
 * Where a reschedule took an appointment. The row of the old appointment
 * does not say which one replaced it. The audit trail does: the reschedule
 * writes, in its own transaction, the event `appointment.rescheduled` of the
 * old appointment, with the new one's id (`findRecordedReplacement`). It is
 * read only for the answer of one appointment, by the index of an entity's
 * events, and what it names is trusted only as an id to look for: the
 * appointment it names is then read like any other, through the reader.
 *
 * What the form of a new appointment reads is here too, and reads only: the
 * active services and the professionals that receive appointments (never a
 * professional's e-mail or phone), whether a service or a customer's card is
 * the organization's to book with, and which slots have not started yet. The
 * writes of the agenda are the booking's (`src/modules/calendar/booking.ts`).
 */
import { type SQL, sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { cardOrChannelPhone, channelPhones } from "@/modules/customers/repository.js";
import { errors } from "@/shared/errors.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type AgendaDbOrTx = Db | Tx;

/** The business as a read needs it: its time zone, its today and its calendars. */
export interface BusinessFrame {
  /** An IANA name: the oldest active calendar's, or the organization's while it has none. */
  timezone: string;
  /** Today's date in that time zone, `YYYY-MM-DD`. */
  today: string;
  /** Every calendar of the organization, active or not. */
  calendarIds: string[];
}

/** Who reads, and so what is read. */
export type AgendaReader =
  | { kind: "organization"; professionalId: string | null }
  | { kind: "own"; professionalId: string; membershipId: string };

/** A period of whole days of the business, both ends counted. */
export interface AgendaPeriod {
  from: string;
  to: string;
}

/** An appointment as an answer is built from it. */
export interface AppointmentRow {
  id: string;
  /** In the business's time zone. */
  date: string;
  start_time: string;
  end_time: string;
  /** The same instants, as UTC text. */
  start_at: string;
  end_at: string;
  status: string;
  source: string;
  service_id: string;
  service_name: string;
  service_duration_minutes: number;
  /** The decimal text of the numeric column; null for a service with no price. */
  service_price_amount: string | null;
  service_currency: string;
  professional_id: string;
  professional_name: string;
  /** The customer's card; null when the appointment has none to show. */
  customer_id: string | null;
  customer_name: string | null;
  /** Always null for the reader `own`. */
  customer_phone: string | null;
  /** Always null for the reader `own`. */
  cancellation_reason: string | null;
}

type Raw = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/**
 * The business's time zone, its today at the instant `now`, and its
 * calendars. The time zone is the one of the organization's oldest active
 * calendar, the one the AI's bookings use, or the organization's own while it
 * has no calendar. Reading never creates a calendar.
 */
export async function readBusinessFrame(
  db: AgendaDbOrTx,
  organizationId: string,
  now: Date,
): Promise<BusinessFrame> {
  const res = await db.execute(
    sql`SELECT b.timezone,
               to_char(${now.toISOString()}::timestamptz AT TIME ZONE b.timezone,
                       'YYYY-MM-DD') AS today,
               b.calendar_ids
          FROM (SELECT COALESCE(
                         (SELECT c.timezone
                            FROM calendars c
                           WHERE c.organization_id = o.id AND c.is_active = true
                           ORDER BY c.created_at ASC, c.id ASC
                           LIMIT 1),
                         o.timezone) AS timezone,
                       ARRAY(SELECT c.id::text
                               FROM calendars c
                              WHERE c.organization_id = o.id
                              ORDER BY c.id ASC) AS calendar_ids
                  FROM organizations o
                 WHERE o.id = ${organizationId}) b`,
  );
  const row = res.rows[0] as Raw | undefined;
  // The scope guard let the request in: the organization exists.
  if (!row || typeof row["timezone"] !== "string" || typeof row["today"] !== "string") {
    throw errors.internal("agenda: the organization has no time zone to read");
  }
  const ids = row["calendar_ids"];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !UUID.test(id))) {
    throw errors.internal("agenda: the organization's calendars cannot be read");
  }
  return { timezone: row["timezone"], today: row["today"], calendarIds: ids as string[] };
}

/**
 * The professional of the organization a membership is linked to, active or
 * not; null when it is linked to none. A professional of another organization
 * is never found, whatever membership it names.
 */
export async function findLinkedProfessional(
  db: AgendaDbOrTx,
  organizationId: string,
  membershipId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT id
          FROM professionals
         WHERE organization_id = ${organizationId} AND membership_id = ${membershipId}
         ORDER BY id ASC
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["id"]) : null;
}

// ---------------------------------------------------------------------------
// The statements
// ---------------------------------------------------------------------------

/** The organization's calendars as one array parameter; an empty one matches nothing. */
function calendarsOf(frame: BusinessFrame): SQL {
  return sql`${`{${frame.calendarIds.join(",")}}`}::uuid[]`;
}

/**
 * What an answer shows of an appointment. The reader `own` gets no phone and
 * no reason: its statement names neither column. For the other reader the
 * phone read here is the card's own, or what was typed when there is no card;
 * the channel's, for a card without one, is added by `withChannelPhone`.
 */
function columnsFor(timezone: string, reader: AgendaReader): SQL {
  const contact =
    reader.kind === "organization"
      ? sql`CASE WHEN cu.id IS NULL THEN a.customer_phone ELSE cu.primary_phone END
              AS customer_phone,
            a.cancellation_reason`
      : sql`NULL::text AS customer_phone, NULL::text AS cancellation_reason`;
  return sql`a.id,
             to_char(a.start_at AT TIME ZONE ${timezone}::text, 'YYYY-MM-DD') AS date,
             to_char(a.start_at AT TIME ZONE ${timezone}::text, 'HH24:MI') AS start_time,
             to_char(a.end_at AT TIME ZONE ${timezone}::text, 'HH24:MI') AS end_time,
             to_char(a.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_at,
             to_char(a.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end_at,
             a.status, a.source,
             s.id AS service_id, s.name AS service_name,
             s.duration_minutes AS service_duration_minutes,
             s.price_amount::text AS service_price_amount, s.currency AS service_currency,
             p.id AS professional_id, p.name AS professional_name,
             cu.id AS customer_id,
             CASE WHEN cu.id IS NULL THEN a.customer_name ELSE cu.full_name END AS customer_name,
             ${contact}`;
}

/**
 * An appointment with its service and its professional, both the
 * organization's: one that names another organization's is not read. The
 * reader `own` is tied to its professional by the link to its membership,
 * asked here again.
 */
function appointmentsOf(organizationId: string, reader: AgendaReader): SQL {
  const link = reader.kind === "own" ? sql` AND p.membership_id = ${reader.membershipId}` : sql``;
  return sql`FROM appointments a
             JOIN services s
               ON s.id = a.service_id AND s.organization_id = ${organizationId}
             JOIN professionals p
               ON p.id = a.professional_id AND p.organization_id = ${organizationId}${link}`;
}

/** The customer's card: the organization's own, and not a deleted one. */
function customerOf(organizationId: string): SQL {
  return sql`LEFT JOIN customers cu
               ON cu.id = a.customer_id AND cu.organization_id = ${organizationId}
              AND cu.deleted_at IS NULL`;
}

/**
 * The appointments of the organization, in one of its calendars, and of the
 * reader's professional when it has one.
 */
function withinOrganization(
  organizationId: string,
  frame: BusinessFrame,
  reader: AgendaReader,
): SQL {
  const professional =
    reader.professionalId === null ? sql`` : sql` AND a.professional_id = ${reader.professionalId}`;
  return sql`WHERE a.organization_id = ${organizationId}
               AND a.calendar_id = ANY(${calendarsOf(frame)})${professional}`;
}

/**
 * The appointments that start in the period and are not cancelled: a range of
 * instants the index can search, a day wider than the period on each side,
 * and then exactly the business days of the period.
 */
function withinPeriod(timezone: string, period: AgendaPeriod): SQL {
  return sql`AND a.status <> 'cancelled'
             AND a.start_at >= ((${period.from}::date - 1)::timestamp AT TIME ZONE 'UTC')
             AND a.start_at < ((${period.to}::date + 2)::timestamp AT TIME ZONE 'UTC')
             AND (a.start_at AT TIME ZONE ${timezone}::text)::date
                 BETWEEN ${period.from}::date AND ${period.to}::date`;
}

/** The columns of an appointment's row, in the order they are read, but the customer's phone. */
const SHOWN_COLUMNS = [
  "id",
  "date",
  "start_time",
  "end_time",
  "start_at",
  "end_at",
  "status",
  "source",
  "service_id",
  "service_name",
  "service_duration_minutes",
  "service_price_amount",
  "service_currency",
  "professional_id",
  "professional_name",
  "customer_id",
  "customer_name",
  "cancellation_reason",
] as const;

/**
 * The appointments a statement chose (`rows`), each with the phone its
 * customer is reached at: the card's own or, when the card has none, the one
 * of the customer's channel, by the customers module's rule. An appointment
 * with no card keeps the phone typed when it was booked, as it is.
 *
 * The appointments are chosen first and kept (`MATERIALIZED`), so the
 * channels read are only those of the customers shown. Only for the reader
 * that reads a phone: the reader `own` never comes here.
 */
function withChannelPhone(organizationId: string, rows: SQL): SQL {
  const columns = sql.join(
    SHOWN_COLUMNS.map((name) => sql`shown.${sql.identifier(name)}`),
    sql`, `,
  );
  const ofThoseShown = sql` AND customer_id IN (SELECT customer_id FROM shown)`;
  return sql`WITH shown AS MATERIALIZED (${rows})
             SELECT ${columns},
                    CASE WHEN shown.customer_id IS NULL THEN shown.customer_phone
                         ELSE ${cardOrChannelPhone(sql`shown.customer_phone`, sql`channel.phone_number`)}
                    END AS customer_phone
               FROM shown
               LEFT JOIN (${channelPhones(organizationId, ofThoseShown)}) channel
                 ON channel.customer_id = shown.customer_id`;
}

/**
 * The statement of a period's list: by start, the earliest first. Exported so
 * that its plan can be read against a real database.
 */
export function periodListStatement(
  organizationId: string,
  frame: BusinessFrame,
  period: AgendaPeriod,
  reader: AgendaReader,
): SQL {
  const chosen = sql`${appointmentsOf(organizationId, reader)}
               ${customerOf(organizationId)}
              ${withinOrganization(organizationId, frame, reader)}
               ${withinPeriod(frame.timezone, period)}`;
  if (reader.kind !== "organization") {
    return sql`SELECT ${columnsFor(frame.timezone, reader)}
               ${chosen}
              ORDER BY a.start_at ASC, a.id ASC`;
  }
  // The instant goes along only to order the list once the channels are read.
  const rows = sql`SELECT ${columnsFor(frame.timezone, reader)}, a.start_at AS instant
               ${chosen}`;
  return sql`${withChannelPhone(organizationId, rows)}
              ORDER BY shown.instant ASC, shown.id ASC`;
}

/**
 * The statement of a period's summary: how many appointments start on each
 * business day, by day, only the days that have some. The same appointments
 * the list of that period shows, counted.
 */
export function periodSummaryStatement(
  organizationId: string,
  frame: BusinessFrame,
  period: AgendaPeriod,
  reader: AgendaReader,
): SQL {
  return sql`SELECT to_char(d.day, 'YYYY-MM-DD') AS date, d.total
               FROM (SELECT (a.start_at AT TIME ZONE ${frame.timezone}::text)::date AS day,
                            count(*)::int AS total
                       ${appointmentsOf(organizationId, reader)}
                      ${withinOrganization(organizationId, frame, reader)}
                       ${withinPeriod(frame.timezone, period)}
                      GROUP BY 1) d
              ORDER BY d.day ASC`;
}

function rowOf(raw: Raw, reader: AgendaReader): AppointmentRow {
  // Whatever the database handed back, the reader `own` never carries the
  // customer's phone nor the reason of a cancellation.
  const contact = reader.kind === "organization";
  return {
    id: String(raw["id"]),
    date: String(raw["date"]),
    start_time: String(raw["start_time"]),
    end_time: String(raw["end_time"]),
    start_at: String(raw["start_at"]),
    end_at: String(raw["end_at"]),
    status: String(raw["status"]),
    source: String(raw["source"]),
    service_id: String(raw["service_id"]),
    service_name: String(raw["service_name"]),
    service_duration_minutes: Number(raw["service_duration_minutes"]),
    service_price_amount: textOrNull(raw["service_price_amount"]),
    service_currency: String(raw["service_currency"]),
    professional_id: String(raw["professional_id"]),
    professional_name: String(raw["professional_name"]),
    customer_id: textOrNull(raw["customer_id"]),
    customer_name: textOrNull(raw["customer_name"]),
    customer_phone: contact ? textOrNull(raw["customer_phone"]) : null,
    cancellation_reason: contact ? textOrNull(raw["cancellation_reason"]) : null,
  };
}

/** The appointments that start in the period, the cancelled ones left out, by start. */
export async function listAppointmentRows(
  db: AgendaDbOrTx,
  organizationId: string,
  frame: BusinessFrame,
  period: AgendaPeriod,
  reader: AgendaReader,
): Promise<AppointmentRow[]> {
  const res = await db.execute(periodListStatement(organizationId, frame, period, reader));
  return res.rows.map((row) => rowOf(row as Raw, reader));
}

/** A business day of a period and how many appointments start on it. */
export interface AppointmentDayRow {
  date: string;
  total: number;
}

/** How many appointments start on each business day of the period, by day. */
export async function countAppointmentDays(
  db: AgendaDbOrTx,
  organizationId: string,
  frame: BusinessFrame,
  period: AgendaPeriod,
  reader: AgendaReader,
): Promise<AppointmentDayRow[]> {
  const res = await db.execute(periodSummaryStatement(organizationId, frame, period, reader));
  return res.rows.map((row) => {
    const raw = row as Raw;
    return { date: String(raw["date"]), total: Number(raw["total"]) };
  });
}

/**
 * One appointment the reader may see, cancelled or not; null when it is
 * unknown, another organization's or, for the reader `own`, another
 * professional's. The three are one answer: nothing tells them apart.
 */
export async function findAppointmentRow(
  db: AgendaDbOrTx,
  organizationId: string,
  appointmentId: string,
  frame: BusinessFrame,
  reader: AgendaReader,
): Promise<AppointmentRow | null> {
  const rows = sql`SELECT ${columnsFor(frame.timezone, reader)}
          ${appointmentsOf(organizationId, reader)}
          ${customerOf(organizationId)}
         ${withinOrganization(organizationId, frame, reader)}
           AND a.id = ${appointmentId}
         LIMIT 1`;
  const res = await db.execute(
    reader.kind === "organization" ? withChannelPhone(organizationId, rows) : rows,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? rowOf(row, reader) : null;
}

/**
 * The id of the appointment that took this one's place in a reschedule, as
 * the reschedule recorded it in the organization's audit trail; null when no
 * reschedule of it was recorded. A reschedule is recorded when its caller
 * names its author: the routes do, the AI's booking seam does not.
 *
 * Only an id comes back, and only when the record holds one: whether such an
 * appointment exists, is the organization's, and may be read by whoever asks,
 * is for the caller to ask next (`findAppointmentRow`).
 */
export async function findRecordedReplacement(
  db: AgendaDbOrTx,
  organizationId: string,
  appointmentId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT e.after_json->>'replaced_by' AS replaced_by
          FROM audit_events e
         WHERE e.entity_type = 'appointment'
           AND e.entity_id = ${appointmentId}
           AND e.organization_id = ${organizationId}
           AND e.action = 'appointment.rescheduled'
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT 1`,
  );
  const value = (res.rows[0] as Raw | undefined)?.["replaced_by"];
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// What the form of a new appointment reads
// ---------------------------------------------------------------------------

/** A service the form offers, with its duration and price as they are now. */
export interface ServiceOptionRow {
  id: string;
  name: string;
  duration_minutes: number;
  /** The decimal text of the numeric column; null for a service with no price. */
  price_amount: string | null;
  currency: string;
}

/** A professional the form offers: the id and the name, nothing else. */
export interface ProfessionalOptionRow {
  id: string;
  name: string;
}

/** The organization's active services, by name (ignoring case). */
export async function listActiveServiceRows(
  db: AgendaDbOrTx,
  organizationId: string,
): Promise<ServiceOptionRow[]> {
  const res = await db.execute(
    sql`SELECT id, name, duration_minutes, price_amount::text AS price_amount, currency
          FROM services
         WHERE organization_id = ${organizationId} AND is_active = true
         ORDER BY lower(name) ASC, name ASC, id ASC`,
  );
  return res.rows.map((row) => {
    const raw = row as Raw;
    return {
      id: String(raw["id"]),
      name: String(raw["name"]),
      duration_minutes: Number(raw["duration_minutes"]),
      price_amount: textOrNull(raw["price_amount"]),
      currency: String(raw["currency"]),
    };
  });
}

/**
 * The organization's professionals that are active and receive appointments,
 * by name (ignoring case). The statement reads neither the e-mail nor the
 * phone: no answer can carry them.
 */
export async function listBookableProfessionalRows(
  db: AgendaDbOrTx,
  organizationId: string,
): Promise<ProfessionalOptionRow[]> {
  const res = await db.execute(
    sql`SELECT id, name
          FROM professionals
         WHERE organization_id = ${organizationId}
           AND is_active = true AND is_bookable = true
         ORDER BY lower(name) ASC, name ASC, id ASC`,
  );
  return res.rows.map((row) => {
    const raw = row as Raw;
    return { id: String(raw["id"]), name: String(raw["name"]) };
  });
}

/** Whether the organization has the service, and it is active. */
export async function hasActiveService(
  db: AgendaDbOrTx,
  organizationId: string,
  serviceId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS found
          FROM services
         WHERE id = ${serviceId} AND organization_id = ${organizationId} AND is_active = true
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/**
 * Whether the organization has the customer's card, and it is not deleted.
 * Another organization's, a deleted one and one that does not exist are one
 * answer.
 */
export async function hasCustomerCard(
  db: AgendaDbOrTx,
  organizationId: string,
  customerId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS found
          FROM customers
         WHERE id = ${customerId} AND organization_id = ${organizationId}
           AND deleted_at IS NULL
         LIMIT 1`,
  );
  return res.rows.length > 0;
}

/** A slot by the day and the time it starts, on the business's clock. */
export interface SlotStart {
  date: string;
  start_time: string;
}

/** The text one slot is known by in the set `listSlotsNotStarted` answers. */
export const slotKey = (slot: SlotStart): string => `${slot.date} ${slot.start_time}`;

/**
 * Of the slots given, those that have not started at the instant `now`, as a
 * set of `slotKey`. A slot's instant is its day and time on the business's
 * clock, turned into an instant by the database the way a booking stores it
 * (`timestamp AT TIME ZONE`): the same slot is never past for one and bookable
 * for the other by a difference of arithmetic. A slot that starts exactly at
 * `now` has started.
 */
export async function listSlotsNotStarted(
  db: AgendaDbOrTx,
  timezone: string,
  now: Date,
  slots: readonly SlotStart[],
): Promise<Set<string>> {
  if (slots.length === 0) return new Set();
  // Days and times are checked texts of digits, `-` and `:`: an array literal takes them as they are.
  const days = `{${slots.map((slot) => slot.date).join(",")}}`;
  const times = `{${slots.map((slot) => slot.start_time).join(",")}}`;
  const res = await db.execute(
    sql`SELECT s.day, s.start_time
          FROM unnest(${days}::text[], ${times}::text[]) AS s(day, start_time)
         WHERE ((s.day || ' ' || s.start_time)::timestamp AT TIME ZONE ${timezone}::text)
               > ${now.toISOString()}::timestamptz`,
  );
  return new Set(
    res.rows.map((row) => {
      const raw = row as Raw;
      return slotKey({ date: String(raw["day"]), start_time: String(raw["start_time"]) });
    }),
  );
}
