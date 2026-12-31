/**
 * Integration helper — the calculation of free slots as it was before it read
 * a period in a handful of statements: one statement for each professional's
 * hours and overrides, and one for each slot, asking the database how many
 * appointments overlap it and whether the clock shows it that day.
 *
 * Kept word for word, as the reference the calculation in
 * `src/modules/calendar/availability.ts` is held against, day by day, over
 * many generated businesses (test/integration/calendar-slots-equivalence.test.ts).
 * It is slow on purpose: nothing in it was made quicker, so that it stays the
 * thing the new one has to equal. It is not used by the server.
 */
import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import {
  formatTime,
  parseMinutes,
  type Slot,
  type SlotMember,
  type SlotService,
  subtractInterval,
} from "@/modules/calendar/availability.js";
import { errors } from "@/shared/errors.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AvailabilityDbOrTx = Db | Tx;

interface ServiceDayInput {
  organizationId: string;
  serviceId: string;
  date: string;
  timezone: string;
}

interface LaidSlot {
  start_time: string;
  end_time: string;
  remaining: number;
}

/** One professional that attends the service, and the slots its day offers, free or not. */
export interface ReferenceMember {
  professional_id: string;
  name: string;
  slots: LaidSlot[];
}
type LaidMember = ReferenceMember;

/** A day as the reference lays it: every professional's slots, with the places left. */
export interface ReferenceDay {
  service: SlotService;
  members: ReferenceMember[];
}
type LaidDay = ReferenceDay;

interface Narrow {
  professionalId?: string;
  startTime: string;
}

/** The free slots of one day, by the reference: the answer `getServiceDaySlots` gave. */
export async function referenceDaySlots(
  db: AvailabilityDbOrTx,
  input: ServiceDayInput,
): Promise<{ service: SlotService; slots: Slot[] }> {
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

/** The day as the reference lays it, every slot of every professional, taken or not. */
export function referenceLaidDay(
  db: AvailabilityDbOrTx,
  input: ServiceDayInput,
): Promise<ReferenceDay> {
  return layServiceDay(db, input);
}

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
