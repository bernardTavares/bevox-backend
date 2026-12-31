/**
 * Engine de disponibilidade (getAvailableSlots).
 * Lê services/professionals/professional_services (org-scoped) +
 * professional_schedules/overrides (TIME) + system_holidays; conta
 * appointments por overlap timestamptz na tz do calendar. Funções de
 * tempo = port verbatim (unit-testadas).
 *
 * One calculation, four readers. `layServiceDays` lays the days of a
 * service: for each day and each professional that attends the service, the
 * slots its working hours, its break, its blocks and its extra hours leave,
 * each with the places still free in it. From that:
 *
 *  - `getServiceDaySlots` (and `getAvailableSlots`, which reads the time zone
 *    from a calendar) answers the free slots of a day: those with a place
 *    left; `getServicePeriodSlots` answers them for several days at once;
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
 * Read once, counted in memory. Whatever the number of days, of
 * professionals and of slots, a laying reads with a fixed handful of
 * statements: the service; who attends it; the holidays, the working hours
 * and the overrides of all of them for the period; the instant of every
 * start and end a slot may have; and the appointments that can overlap any
 * of them. The slots are then laid and counted here. It used to ask the
 * database once for each slot of each professional. The results are the
 * same, slot for slot: `test/integration/calendar-slots-equivalence.test.ts`
 * holds this calculation against the older one, kept beside the test.
 *
 * Two things stay the database's, so that nothing here re-does its
 * arithmetic of time zones:
 *
 *  - the instant of a day and a time on the business's clock
 *    (`timestamp AT TIME ZONE`), asked once for every boundary and brought
 *    back as whole microseconds, the precision the instants are stored in;
 *  - whether the clock shows a time on a day (the round trip of that
 *    conversion).
 *
 * Overrides are applied in the order they were written (`created_at`, then
 * `id`): an extra period and a block of the same day give different slots in
 * the two orders, and the order the rows happened to be read in was nobody's
 * to rely on.
 *
 * The day a clock changes. A slot is a start and an end on the business's
 * clock, and the database turns each into an instant. Twice a year, in a
 * zone that changes its clock, that is not the plain thing it is on the
 * other days:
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

/** One day of a service, in a time zone. */
export interface ServiceDayInput {
  organizationId: string;
  serviceId: string;
  date: string;
  timezone: string;
}

/** Some days of a service, in a time zone. */
export interface ServicePeriodInput {
  organizationId: string;
  serviceId: string;
  /** Days of the business, `YYYY-MM-DD`, each one once. */
  dates: readonly string[];
  timezone: string;
}

/**
 * Narrows the laying of a day to one start and, when given, one
 * professional: the same rules, for that slot alone. Who attends the service
 * is still decided among all the professionals.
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
  const laid = await layServiceDays(db, { ...input, dates: [input.date] });
  return { service: laid.service, slots: freeSlotsOf(laid.days.get(input.date) ?? []) };
}

/**
 * The free slots of several days of a service, a line a day in the order the
 * days were given: `getServiceDaySlots` for each of them, read together.
 * Throws 404 for a service that is not an active one of the organization.
 */
export async function getServicePeriodSlots(
  input: ServicePeriodInput,
  db: AvailabilityDbOrTx = getDb(),
): Promise<{
  service: SlotService;
  days: Array<{ date: string; slots: Slot[] }>;
}> {
  const laid = await layServiceDays(db, input);
  return {
    service: laid.service,
    days: input.dates.map((date) => ({ date, slots: freeSlotsOf(laid.days.get(date) ?? []) })),
  };
}

/** The slots with a place left, each with who is free in it, by start. */
function freeSlotsOf(members: readonly LaidMember[]): Slot[] {
  const slotMap = new Map<string, SlotMember[]>();
  for (const member of members) {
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

  return Array.from(slotMap.entries())
    .map(([k, am]) => {
      const [s, e] = k.split("-") as [string, string];
      return { start_time: s, end_time: e, available_members: am };
    })
    .sort((a, b) => a.start_time.localeCompare(b.start_time));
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
  const laid = await layServiceDays(
    db,
    { ...input, dates: [input.date] },
    { professionalId: input.professionalId, startTime: input.startTime },
  );
  const slot = laid.days
    .get(input.date)?.[0]
    ?.slots.find(
      (candidate) =>
        candidate.start_time === input.startTime && candidate.end_time === input.endTime,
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
  const laid = await layServiceDays(
    db,
    { ...input, dates: [input.date] },
    { startTime: input.startTime },
  );
  return (laid.days.get(input.date) ?? []).flatMap((member) =>
    member.slots
      .filter((slot) => slot.start_time === input.startTime)
      .map((slot) => ({
        professional_id: member.professional_id,
        end_time: slot.end_time,
        remaining: slot.remaining,
      })),
  );
}

/** The days of a service as laid: for each day given, who offers slots on it, and which. */
interface LaidDays {
  service: SlotService;
  /** By day, the professionals that work it, in the order they were read. */
  days: Map<string, LaidMember[]>;
}

/** A slot before it is known whether the clock shows it and how many overlap it. */
interface DraftSlot {
  start_time: string;
  end_time: string;
}

type Raw = Record<string, unknown>;

/** Ids, days and times are checked texts with no comma, brace or quote: an array literal takes them as they are. */
const arrayOf = (values: readonly string[]) => `{${values.join(",")}}`;

/** The text a boundary of a slot is known by: its day and its time on the clock. */
const boundaryKey = (date: string, time: string) => `${date} ${time}`;

/**
 * Lays some days of a service: who attends it and, for each day and each of
 * them, the slots the day offers, each with the places left. With `narrow`,
 * only the slot that starts then is laid, and only for that professional
 * when one is named (and attends the service).
 *
 * The statements do not grow with the days, the professionals or the slots
 * (see the top of this file). Throws 404 for a service that is not an active
 * one of the organization, whatever the days.
 */
async function layServiceDays(
  db: AvailabilityDbOrTx,
  input: ServicePeriodInput,
  narrow?: Narrow,
): Promise<LaidDays> {
  const { organizationId, serviceId, timezone } = input;
  const dates = [...new Set(input.dates)];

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
  const days = new Map<string, LaidMember[]>(dates.map((date) => [date, []]));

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
  if (members.length === 0 || dates.length === 0) return { service, days };

  const memberIds = arrayOf(members.map((member) => member.id));
  const dayList = arrayOf(dates);

  // The holidays of the period: the days themselves, and those that come back every year.
  const holR = await db.execute(sql`
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day
      FROM unnest(${dayList}::date[]) AS d(day)
     WHERE EXISTS (
       SELECT 1 FROM system_holidays h
        WHERE h.country_code = 'BR'
          AND (h.date = d.day
               OR (h.is_recurring = true
                   AND EXTRACT(MONTH FROM h.date) = EXTRACT(MONTH FROM d.day)
                   AND EXTRACT(DAY FROM h.date) = EXTRACT(DAY FROM d.day))))`);
  const holidays = new Set(holR.rows.map((row) => String((row as Raw)["day"])));

  // The working hours of every one of them, by day of the week.
  const schR = await db.execute(
    sql`SELECT professional_id, day_of_week, start_time, end_time, break_start, break_end FROM professional_schedules WHERE professional_id = ANY(${memberIds}::uuid[])`,
  );
  type Schedule = {
    start_time: string;
    end_time: string;
    break_start: string | null;
    break_end: string | null;
  };
  const schedules = new Map<string, Schedule>();
  for (const row of schR.rows as Array<Raw & Schedule>) {
    const key = `${String(row["professional_id"])} ${Number(row["day_of_week"])}`;
    // One row for a professional and a day of the week: the first one read stands.
    if (!schedules.has(key)) schedules.set(key, row);
  }

  // The overrides of every one of them in the period, in the order they were written.
  const ovR = await db.execute(
    sql`SELECT professional_id, to_char(date, 'YYYY-MM-DD') AS day, type, start_time, end_time FROM professional_schedule_overrides WHERE professional_id = ANY(${memberIds}::uuid[]) AND date = ANY(${dayList}::date[]) ORDER BY created_at ASC, id ASC`,
  );
  type Override = { type: string; start_time: string | null; end_time: string | null };
  const overridesOf = new Map<string, Override[]>();
  for (const row of ovR.rows as Array<Raw & Override>) {
    const key = `${String(row["professional_id"])} ${String(row["day"])}`;
    const list = overridesOf.get(key);
    if (list) list.push(row);
    else overridesOf.set(key, [row]);
  }

  // The grid: for each day and each of them, the slots the hours leave.
  const drafts: Array<{ date: string; member: LaidMember; slots: DraftSlot[] }> = [];
  for (const date of dates) {
    const dayOfWeek = new Date(`${date}T00:00:00`).getDay();
    const isSystemHoliday = holidays.has(date);
    for (const member of members) {
      const sched = schedules.get(`${member.id} ${dayOfWeek}`);
      if (!sched) continue;
      const overrides = overridesOf.get(`${member.id} ${date}`) ?? [];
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

      const slots: DraftSlot[] = [];
      for (const [iStart, iEnd] of intervals) {
        let slotStart = iStart;
        while (slotStart + svc.duration_minutes <= iEnd) {
          const startFmt = formatTime(slotStart);
          const endFmt = formatTime(slotStart + svc.duration_minutes);
          slotStart += svc.duration_minutes;
          if (narrow && startFmt !== narrow.startTime) continue;
          slots.push({ start_time: startFmt, end_time: endFmt });
        }
      }
      const laid: LaidMember = { professional_id: member.id, name: member.name, slots: [] };
      days.get(date)?.push(laid);
      drafts.push({ date, member: laid, slots });
    }
  }
  if (drafts.every((draft) => draft.slots.length === 0)) return { service, days };

  // Every start and end a slot may have, turned into an instant by the
  // database, once each, with whether the clock shows it that day.
  const boundaries = new Map<string, { date: string; time: string }>();
  for (const draft of drafts) {
    for (const slot of draft.slots) {
      for (const time of [slot.start_time, slot.end_time]) {
        boundaries.set(boundaryKey(draft.date, time), { date: draft.date, time });
      }
    }
  }
  const asked = [...boundaries.values()];
  const onClock = sql`(s.day || ' ' || s.time)::timestamp`;
  const bR = await db.execute(sql`
    SELECT s.day, s.time,
           (EXTRACT(EPOCH FROM (${onClock} AT TIME ZONE ${timezone})) * 1000000)::bigint AS at,
           (((${onClock} AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}) = ${onClock}) AS on_clock
      FROM unnest(${arrayOf(asked.map((b) => b.date))}::text[],
                  ${arrayOf(asked.map((b) => b.time))}::text[]) AS s(day, time)`);
  /** By boundary: its instant in microseconds since the epoch, and whether the clock shows it. */
  const instants = new Map<string, { at: number; onClock: boolean }>();
  for (const row of bR.rows as Raw[]) {
    instants.set(boundaryKey(String(row["day"]), String(row["time"])), {
      at: Number(row["at"]),
      onClock: row["on_clock"] === true,
    });
  }
  const instantOf = (date: string, time: string) => {
    const found = instants.get(boundaryKey(date, time));
    if (!found || !Number.isSafeInteger(found.at)) {
      throw errors.internal("calendar: a slot's instant could not be read");
    }
    return found;
  };

  // The appointments that can overlap any of those slots, read once: those of
  // these professionals that start before the last end and end after the
  // first start. Which slot each one overlaps is counted below, exactly.
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const { at } of instants.values()) {
    if (at < first) first = at;
    if (at > last) last = at;
  }
  const instantSql = (micros: number) =>
    sql`('epoch'::timestamptz + ${String(micros)}::bigint * interval '1 microsecond')`;
  const apR = await db.execute(sql`
    SELECT professional_id,
           (EXTRACT(EPOCH FROM start_at) * 1000000)::bigint AS start_at,
           (EXTRACT(EPOCH FROM end_at) * 1000000)::bigint AS end_at
      FROM appointments
     WHERE professional_id = ANY(${memberIds}::uuid[]) AND status NOT IN ('cancelled')
       AND start_at < ${instantSql(last)}
       AND end_at   > ${instantSql(first)}`);
  const appointmentsOf = new Map<string, Array<[start: number, end: number]>>();
  for (const row of apR.rows as Raw[]) {
    const key = String(row["professional_id"]);
    const span: [number, number] = [Number(row["start_at"]), Number(row["end_at"])];
    const list = appointmentsOf.get(key);
    if (list) list.push(span);
    else appointmentsOf.set(key, [span]);
  }

  const serviceMicros = svc.duration_minutes * 60 * 1_000_000;
  for (const draft of drafts) {
    const taken = appointmentsOf.get(draft.member.professional_id) ?? [];
    for (const slot of draft.slots) {
      const start = instantOf(draft.date, slot.start_time);
      const end = instantOf(draft.date, slot.end_time);
      // The day a clock changes: a start the clock does not show, or a slot
      // shorter than the service, is no slot.
      if (!start.onClock || end.at - start.at < serviceMicros) continue;
      // overlap por timestamptz na tz do calendar (reconciliação)
      let booked = 0;
      for (const [startsAt, endsAt] of taken) {
        if (startsAt < end.at && endsAt > start.at) booked += 1;
      }
      draft.member.slots.push({
        start_time: slot.start_time,
        end_time: slot.end_time,
        remaining: svc.max_concurrent - booked,
      });
    }
  }
  return { service, days };
}
