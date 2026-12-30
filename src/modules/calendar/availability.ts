/**
 * Engine de disponibilidade (getAvailableSlots).
 * Lê services/professionals/professional_services (org-scoped) +
 * professional_schedules/overrides (TIME) + system_holidays; conta
 * appointments por overlap timestamptz na tz do calendar. Funções de
 * tempo = port verbatim (unit-testadas).
 *
 * One calculation, three readers. `layServiceDay` lays the day of a service:
 * for each professional that attends it, the slots its working hours, its
 * break, its blocks and its extra hours leave, each with the places still
 * free in it. From that:
 *
 *  - `getServiceDaySlots` (and `getAvailableSlots`, which reads the time zone
 *    from a calendar) answers the free slots: those with a place left;
 *  - `judgeSlot` answers, for one professional and one slot, whether it is
 *    free, taken, or not offered at all. It is what a booking asks again
 *    under its locks, on the booking's own transaction, so that what was
 *    offered a moment ago is judged as it is now;
 *  - `readSlotOffers` answers one slot as each professional offers it, taken
 *    or not: what a booking plans with, and how it knows whether a slot it
 *    cannot book was taken by somebody or is offered by nobody.
 *
 * Every function takes the handle it reads with, a transaction included.
 *
 * The day a clock changes. A slot is a start and an end on the business's
 * clock, and the database turns each into an instant
 * (`timestamp AT TIME ZONE`). Twice a year, in a zone that changes its clock,
 * that is not the plain thing it is on the other days:
 *
 *  - the hour the clock skips does not exist. The database reads a time in
 *    it as the same time an hour later, so a slot that starts there would be
 *    another slot's instant under a start nobody can keep. It is not laid:
 *    a slot's start must be a time the clock shows that day;
 *  - a slot that starts before that hour and ends after it would last an
 *    hour less than the service. It is not laid either: a slot is never
 *    shorter, in real time, than the service;
 *  - the hour the clock repeats happens twice, and the database reads a time
 *    in it as the second one. So a slot in it is the second one's, and the
 *    slot that ends when it starts runs until then: it is longer than the
 *    service by that hour, takes the first one whole, and is laid as on any
 *    day. Nobody is ever booked inside the first one.
 *
 * A slot that is not laid is offered by nobody and judged `not_offered`.
 */
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type AvailabilityDbOrTx = Db | Tx;

export function parseMinutes(t: string): number {
  const p = t.split(":");
  return Number(p[0]) * 60 + Number(p[1]);
}
export function formatTime(minutes: number): string {
  const h = Math.floor(minutes / 60)
    .toString()
    .padStart(2, "0");
  const m = (minutes % 60).toString().padStart(2, "0");
  return `${h}:${m}`;
}
export function subtractInterval(
  intervals: Array<[number, number]>,
  blockStart: number,
  blockEnd: number,
): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  for (const [s, e] of intervals) {
    if (blockEnd <= s || blockStart >= e) result.push([s, e]);
    else {
      if (s < blockStart) result.push([s, blockStart]);
      if (blockEnd < e) result.push([blockEnd, e]);
    }
  }
  return result;
}

export interface SlotMember {
  professional_id: string;
  name: string;
  remaining_capacity: number;
}
export interface Slot {
  start_time: string;
  end_time: string;
  available_members: SlotMember[];
}

/** The service of a day's slots, as the answers name it. */
export interface SlotService {
  id: string;
  name: string;
  duration_minutes: number;
}

/** A slot of one professional's day, with a place left in it or not. */
interface LaidSlot {
  start_time: string;
  end_time: string;
  /** The service's places at the same time, less the appointments that overlap the slot. */
  remaining: number;
}

/** One professional that attends the service, and the slots its day offers. */
interface LaidMember {
  professional_id: string;
  name: string;
  slots: LaidSlot[];
}

interface LaidDay {
  service: SlotService;
  members: LaidMember[];
}

/** One day of a service, in a time zone. */
export interface ServiceDayInput {
  organizationId: string;
  serviceId: string;
  date: string;
  timezone: string;
}

/**
 * Narrows the laying of a day to one start and, when given, one
 * professional: the same rules, and only the reads that slot needs. Who
 * attends the service is still decided among all the professionals.
 */
interface Narrow {
  professionalId?: string;
  startTime: string;
}

/**
 * Disponibilidade de UM dia (date YYYY-MM-DD) p/ um serviço, na tz do
 * calendar. Elegíveis =
 * professional_services do service ∧ professionals.is_bookable∧is_active;
 * se nenhum vínculo, fallback = todos professionals org bookable∧active.
 */
export async function getAvailableSlots(input: {
  organizationId: string;
  calendarId: string;
  serviceId: string;
  date: string;
}): Promise<{
  date: string;
  calendar_id: string;
  service: SlotService;
  slots: Slot[];
}> {
  const { organizationId, calendarId, serviceId, date } = input;

  const calR = await getDb().execute(
    sql`SELECT timezone FROM calendars WHERE id = ${calendarId} AND organization_id = ${organizationId} AND is_active = true LIMIT 1`,
  );
  const cal = calR.rows[0] as { timezone: string } | undefined;
  if (!cal) throw errors.notFound("Calendar", calendarId);

  const day = await getServiceDaySlots({
    organizationId,
    serviceId,
    date,
    timezone: cal.timezone,
  });
  return { date, calendar_id: calendarId, service: day.service, slots: day.slots };
}

/**
 * The free slots of one day of a service, in the time zone given: the one
 * calculation of free slots. `getAvailableSlots` reads the time zone from a
 * calendar and comes here; the agenda comes here with the business's time
 * zone, which a business has before it has a calendar. No calendar is read:
 * a professional's appointments are counted whatever calendar they are in.
 */
export async function getServiceDaySlots(
  input: ServiceDayInput,
  db: AvailabilityDbOrTx = getDb(),
): Promise<{
  service: SlotService;
  slots: Slot[];
}> {
  const day = await layServiceDay(db, input);

  const slotMap = new Map<string, SlotMember[]>();
  for (const member of day.members) {
    for (const slot of member.slots) {
      if (slot.remaining <= 0) continue;
      const key = `${slot.start_time}-${slot.end_time}`;
      const entry: SlotMember = {
        professional_id: member.professional_id,
        name: member.name,
        remaining_capacity: slot.remaining,
      };
      const ex = slotMap.get(key);
      if (ex) ex.push(entry);
      else slotMap.set(key, [entry]);
    }
  }

  const slots: Slot[] = Array.from(slotMap.entries())
    .map(([k, am]) => {
      const [s, e] = k.split("-") as [string, string];
      return { start_time: s, end_time: e, available_members: am };
    })
    .sort((a, b) => a.start_time.localeCompare(b.start_time));
  return { service: day.service, slots };
}

/**
 * What one slot of one professional is right now:
 *  - `free`: the professional offers it and a place is left;
 *  - `taken`: the professional offers it and every place is taken;
 *  - `not_offered`: the professional does not offer it. It is not active or
 *    does not receive appointments, does not attend the service, does not
 *    work then, is off that day, or the service's slots no longer start and
 *    end there.
 */
export type SlotVerdict = "free" | "taken" | "not_offered";

/**
 * Judges one slot of one professional by the calculation of free slots,
 * reading with the handle given. A booking calls it on its own transaction,
 * after its locks, so that a day off, a change of hours or of services, or a
 * professional turned off since the free slots were read is seen. Throws 404
 * for a service that is not an active one of the organization.
 */
export async function judgeSlot(
  db: AvailabilityDbOrTx,
  input: ServiceDayInput & { professionalId: string; startTime: string; endTime: string },
): Promise<SlotVerdict> {
  const day = await layServiceDay(db, input, {
    professionalId: input.professionalId,
    startTime: input.startTime,
  });
  const slot = day.members[0]?.slots.find(
    (candidate) => candidate.start_time === input.startTime && candidate.end_time === input.endTime,
  );
  if (!slot) return "not_offered";
  return slot.remaining > 0 ? "free" : "taken";
}

/** One professional's offer of a slot: where the slot ends, and the places left in it. */
export interface SlotOffer {
  professional_id: string;
  end_time: string;
  /** Zero or less when every place is taken. */
  remaining: number;
}

/**
 * One slot of a service's day as each professional that attends the service
 * offers it, taken or not, in the order the free slots name them. Empty when
 * nobody offers a slot that starts then: no professional works then, or the
 * service's slots do not start there.
 */
export async function readSlotOffers(
  db: AvailabilityDbOrTx,
  input: ServiceDayInput & { startTime: string },
): Promise<SlotOffer[]> {
  const day = await layServiceDay(db, input, { startTime: input.startTime });
  return day.members.flatMap((member) =>
    member.slots
      .filter((slot) => slot.start_time === input.startTime)
      .map((slot) => ({
        professional_id: member.professional_id,
        end_time: slot.end_time,
        remaining: slot.remaining,
      })),
  );
}

/**
 * Lays one day of a service: who attends it, and for each of them the slots
 * the day offers, each with the places left. With `narrow`, only the slot
 * that starts then is laid, and only for that professional when one is
 * named (and attends the service).
 */
async function layServiceDay(
  db: AvailabilityDbOrTx,
  input: ServiceDayInput,
  narrow?: Narrow,
): Promise<LaidDay> {
  const { organizationId, serviceId, date } = input;
  const cal = { timezone: input.timezone };

  const svcR = await db.execute(
    sql`SELECT id, name, duration_minutes, max_concurrent FROM services WHERE id = ${serviceId} AND organization_id = ${organizationId} AND is_active = true LIMIT 1`,
  );
  const svc = svcR.rows[0] as
    | { id: string; name: string; duration_minutes: number; max_concurrent: number }
    | undefined;
  if (!svc) throw errors.notFound("Service", serviceId);
  const service: SlotService = {
    id: svc.id,
    name: svc.name,
    duration_minutes: svc.duration_minutes,
  };

  const linked = await db.execute(sql`
    SELECT p.id, p.name FROM professionals p
    JOIN professional_services ps ON ps.professional_id = p.id
    WHERE ps.service_id = ${serviceId} AND p.organization_id = ${organizationId}
      AND p.is_bookable = true AND p.is_active = true`);
  let members = linked.rows as Array<{ id: string; name: string }>;
  if (members.length === 0) {
    const all = await db.execute(
      sql`SELECT id, name FROM professionals WHERE organization_id = ${organizationId} AND is_bookable = true AND is_active = true`,
    );
    members = all.rows as Array<{ id: string; name: string }>;
  }
  // Narrowed only now: whether the service is everybody's or only of those
  // linked to it is a fact about all the professionals.
  if (narrow?.professionalId !== undefined) {
    members = members.filter((member) => member.id === narrow.professionalId);
  }
  if (members.length === 0) return { service, members: [] };

  const [, mo, d] = date.split("-").map(Number) as [number, number, number];
  const dayOfWeek = new Date(`${date}T00:00:00`).getDay();

  const holR = await db.execute(sql`
    SELECT 1 FROM system_holidays WHERE country_code = 'BR'
      AND (date = ${date} OR (is_recurring = true AND EXTRACT(MONTH FROM date) = ${mo} AND EXTRACT(DAY FROM date) = ${d})) LIMIT 1`);
  const isSystemHoliday = holR.rows.length > 0;

  const laid: LaidMember[] = [];
  for (const member of members) {
    const schR = await db.execute(
      sql`SELECT start_time, end_time, break_start, break_end FROM professional_schedules WHERE professional_id = ${member.id} AND day_of_week = ${dayOfWeek}`,
    );
    const sched = schR.rows[0] as
      | {
          start_time: string;
          end_time: string;
          break_start: string | null;
          break_end: string | null;
        }
      | undefined;
    if (!sched) continue;

    const ovR = await db.execute(
      sql`SELECT type, start_time, end_time FROM professional_schedule_overrides WHERE professional_id = ${member.id} AND date = ${date}`,
    );
    const overrides = ovR.rows as Array<{
      type: string;
      start_time: string | null;
      end_time: string | null;
    }>;
    if (isSystemHoliday || overrides.some((o) => o.type === "holiday")) continue;

    let intervals: Array<[number, number]> = [
      [parseMinutes(sched.start_time), parseMinutes(sched.end_time)],
    ];
    if (sched.break_start && sched.break_end)
      intervals = subtractInterval(
        intervals,
        parseMinutes(sched.break_start),
        parseMinutes(sched.break_end),
      );
    for (const o of overrides) {
      if (o.type === "block" && o.start_time && o.end_time)
        intervals = subtractInterval(
          intervals,
          parseMinutes(o.start_time),
          parseMinutes(o.end_time),
        );
      else if (o.type === "extra" && o.start_time && o.end_time) {
        intervals.push([parseMinutes(o.start_time), parseMinutes(o.end_time)]);
        intervals.sort((a, b) => a[0] - b[0]);
      }
    }

    const slots: LaidSlot[] = [];
    for (const [iStart, iEnd] of intervals) {
      let slotStart = iStart;
      while (slotStart + svc.duration_minutes <= iEnd) {
        const slotEnd = slotStart + svc.duration_minutes;
        const startFmt = formatTime(slotStart);
        const endFmt = formatTime(slotEnd);
        slotStart += svc.duration_minutes;
        if (narrow && startFmt !== narrow.startTime) continue;
        // The slot's two ends on the clock, and the instants the database makes of them.
        const startsOnClock = sql`(${date} || ' ' || ${startFmt})::timestamp`;
        const endsOnClock = sql`(${date} || ' ' || ${endFmt})::timestamp`;
        const startsAt = sql`(${startsOnClock} AT TIME ZONE ${cal.timezone})`;
        const endsAt = sql`(${endsOnClock} AT TIME ZONE ${cal.timezone})`;
        // overlap por timestamptz na tz do calendar (reconciliação)
        const cR = await db.execute(sql`
          SELECT (SELECT COUNT(*)::int FROM appointments
                   WHERE professional_id = ${member.id} AND status NOT IN ('cancelled')
                     AND start_at < ${endsAt}
                     AND end_at   > ${startsAt}) AS count,
                 ((${startsAt} AT TIME ZONE ${cal.timezone}) = ${startsOnClock}) AS starts_on_clock,
                 ((${endsAt} - ${startsAt}) >= make_interval(mins => ${svc.duration_minutes}::int))
                   AS lasts_the_service`);
        const read = cR.rows[0] as {
          count: number;
          starts_on_clock: boolean;
          lasts_the_service: boolean;
        };
        // The day a clock changes: a start the clock does not show, or a slot
        // shorter than the service, is no slot.
        if (read.starts_on_clock !== true || read.lasts_the_service !== true) continue;
        const booked = Number(read.count ?? 0);
        slots.push({
          start_time: startFmt,
          end_time: endFmt,
          remaining: svc.max_concurrent - booked,
        });
      }
    }
    laid.push({ professional_id: member.id, name: member.name, slots });
  }
  return { service, members: laid };
}
