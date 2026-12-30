/**
 * A professional's days off and blocked periods (`…/professionals/:id/time-off`):
 * listed, added and deleted one by one.
 *
 * What is written here is what the calculation of free slots reads
 * (`calendar/availability.ts`), one row of `professional_schedule_overrides`
 * each: a whole day off is the kind `holiday`, which takes the day out, and a
 * period of a day is the kind `block`, which takes out the slots it touches.
 * A period is from its start up to its end, the end not counted: a slot that
 * starts when a block ends, or ends when it starts, is still offered. Both are
 * a day and times of the business's clock, as the working hours are, so the
 * rows hold them as they were sent, with no instant and no time zone.
 *
 * **What these routes do not show.** A row of the kind `extra` (hours added to
 * a day) and a block without both its times (which takes nothing out) are
 * written by the older route only. They are not listed here, and one of them
 * asked by its id is a 404, the same as an id nobody has. A row that names
 * another organization than its professional's (none is ever written) is
 * shown and deleted by nobody here: its reason is not this organization's.
 *
 * What an addition does with what is already there:
 *
 *  - **the same one again** (the same day, the same times and the same reason,
 *    under another `Idempotency-Key` or at the same moment) writes nothing and
 *    answers the one that is there: two equal rows would leave the day taken
 *    after the person deleted "it";
 *  - **one that overlaps another**, or the same period for another reason, is
 *    added: they are two facts, each with its reason, both are listed, and the
 *    agenda offers nothing in either. Deleting one leaves the other;
 *  - **one in the past** is added: it takes nothing from anybody, and the
 *    record of who was away is the business's to keep. The list starts today
 *    unless `from` says otherwise.
 *
 * Appointments already made are only counted, for the screen to tell the
 * person (`appointments_in_period`): the ones scheduled or confirmed that touch
 * the period in the business's time zone, whatever the calendar. None is
 * moved, cancelled or written to, and no time off is refused because of one.
 *
 * A write, in one transaction: the professional's lock (404 for one that is
 * not the organization's), the row, and the audit event. The lock is what
 * makes two equal additions sent at once write one. It is also what a booking
 * of this professional takes, shared, before it judges its slot
 * (`calendar/booking.ts`): a booking under way is committed before the count
 * below is made, so it is counted, and one that comes after this write sees
 * the time off and books nothing in it. The professional's
 * revision does not move: the card shows none of this, and a person editing
 * the card would be refused for a change it does not show.
 *
 * Audit events, entity `professional`: `professional.time_off_added` and
 * `professional.time_off_deleted`, with `time_off_id` and `date`. **Never the
 * reason**, which is free text about a person: it is in the row and in the
 * answers, and in no event, error or log line.
 *
 * Nothing here logs.
 */
import { type SQL, sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  PROFESSIONAL_AUDIT_ENTITY,
  PROFESSIONAL_TIME_OFF_ADDED,
  PROFESSIONAL_TIME_OFF_DELETED,
  type ProfessionalsCaller,
  requireProfessionalsMinimum,
} from "./policy.js";
import {
  findProfessional,
  lockProfessional,
  type ProfessionalsDbOrTx,
  readBusinessTimezone,
} from "./repository.js";
import type { ProfessionalTimeOffCreateBody, ProfessionalTimeOffListQuery } from "./schemas.js";

/** A day off (both times null) or a blocked period, as stored: times with their seconds. */
export interface TimeOffRow {
  id: string;
  /** `YYYY-MM-DD`, a day of the business. */
  date: string;
  all_day: boolean;
  start_time: string | null;
  end_time: string | null;
  reason: string | null;
}

/** A day off or a blocked period just added, with the appointments already in it. */
export interface TimeOffCreatedView {
  timeOff: TimeOffRow;
  appointmentsInPeriod: number;
}

/** The kinds of row these routes own: a whole day off, and a block with both its times. */
const SHOWN = sql`(o.type = 'holiday'
                   OR (o.type = 'block' AND o.start_time IS NOT NULL AND o.end_time IS NOT NULL))`;

/** A whole day has no times, whatever the older route stored beside it. */
const COLUMNS = sql`o.id, to_char(o.date, 'YYYY-MM-DD') AS date, (o.type = 'holiday') AS all_day,
                    CASE WHEN o.type = 'holiday' THEN NULL ELSE o.start_time END AS start_time,
                    CASE WHEN o.type = 'holiday' THEN NULL ELSE o.end_time END AS end_time,
                    o.reason`;

function rowOf(r: Record<string, unknown>): TimeOffRow {
  const textOrNull = (value: unknown) =>
    value === null || value === undefined ? null : String(value);
  return {
    id: String(r["id"]),
    date: String(r["date"]),
    all_day: r["all_day"] === true,
    start_time: textOrNull(r["start_time"]),
    end_time: textOrNull(r["end_time"]),
    reason: textOrNull(r["reason"]),
  };
}

/**
 * The rows of one professional these routes own, by day, the whole days first
 * and then by start. `which` narrows them.
 */
async function readTimeOff(
  db: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  which: SQL,
): Promise<TimeOffRow[]> {
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM professional_schedule_overrides o
          JOIN professionals p ON p.id = o.professional_id
         WHERE p.organization_id = ${organizationId}
           AND o.organization_id = ${organizationId}
           AND o.professional_id = ${professionalId}
           AND ${SHOWN} AND ${which}
         ORDER BY o.date ASC, (o.type = 'holiday') DESC, o.start_time ASC, o.end_time ASC, o.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map(rowOf);
}

/**
 * How many appointments of the professional, scheduled or confirmed, touch the
 * period: they start before it ends and end after it starts. The ends of the
 * period are read on the business's clock; a whole day ends when the next one
 * starts, which is not always twenty-four hours later.
 */
async function countAppointmentsIn(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  timeOff: TimeOffRow,
  timezone: string,
): Promise<number> {
  const start = timeOff.all_day
    ? sql`${timeOff.date}::date::timestamp`
    : sql`(${timeOff.date}::date + ${timeOff.start_time}::time)`;
  const end = timeOff.all_day
    ? sql`(${timeOff.date}::date + 1)::timestamp`
    : sql`(${timeOff.date}::date + ${timeOff.end_time}::time)`;
  const res = await tx.execute(
    sql`SELECT COUNT(*)::int AS count
          FROM appointments a
         WHERE a.organization_id = ${organizationId}
           AND a.professional_id = ${professionalId}
           AND a.status IN ('scheduled', 'confirmed')
           AND a.start_at < (${end} AT TIME ZONE ${timezone})
           AND a.end_at > (${start} AT TIME ZONE ${timezone})`,
  );
  return Number((res.rows[0] as { count: unknown }).count);
}

/**
 * The professional's days off and blocked periods from `from` on, or from
 * today in the business's time zone (at the instant `now`).
 */
export async function listTimeOff(
  organizationId: string,
  professionalId: string,
  query: ProfessionalTimeOffListQuery,
  caller: ProfessionalsCaller,
  now: Date = new Date(),
): Promise<TimeOffRow[]> {
  requireProfessionalsMinimum(caller, "read");
  const db = getDb();
  const professional = await findProfessional(organizationId, professionalId);
  if (!professional) throw errors.notFound("Professional", professionalId);
  const from =
    query.from === undefined
      ? sql`(${now.toISOString()}::timestamptz AT TIME ZONE ${await readBusinessTimezone(organizationId)})::date`
      : sql`${query.from}::date`;
  return readTimeOff(db, organizationId, professionalId, sql`o.date >= ${from}`);
}

/**
 * Adds a whole day off or a blocked period. The same one again answers the
 * one already there and writes nothing. Answers it with how many appointments
 * are already in its period.
 */
export async function addTimeOff(
  organizationId: string,
  professionalId: string,
  body: ProfessionalTimeOffCreateBody,
  caller: ProfessionalsCaller,
): Promise<TimeOffCreatedView> {
  requireProfessionalsMinimum(caller, "add_time_off");
  const allDay = body.all_day === true;
  const start = allDay ? null : (body.start_time ?? null);
  const end = allDay ? null : (body.end_time ?? null);
  const reason = body.reason ?? null;
  // The body's check refuses these: what reaches the table is a period the
  // calculation takes out, never a block that takes nothing.
  if (!allDay && (start === null || end === null || !(start < end))) {
    throw errors.internal("professionals: a time off the body's check let through");
  }

  return getDb().transaction(async (tx) => {
    const professional = await lockProfessional(tx, organizationId, professionalId);
    if (!professional) throw errors.notFound("Professional", professionalId);

    const same = await readTimeOff(
      tx,
      organizationId,
      professionalId,
      sql`o.date = ${body.date}::date
          AND o.reason IS NOT DISTINCT FROM ${reason}::text
          AND ${
            allDay
              ? sql`o.type = 'holiday'`
              : sql`o.type = 'block' AND o.start_time = ${start}::time AND o.end_time = ${end}::time`
          }`,
    );
    let timeOff = same[0];
    if (!timeOff) {
      const id = uuidv7();
      await tx.execute(
        sql`INSERT INTO professional_schedule_overrides
              (id, organization_id, professional_id, date, type, start_time, end_time, reason)
            VALUES (${id}, ${organizationId}, ${professionalId}, ${body.date}::date,
                    ${allDay ? "holiday" : "block"}, ${start}::time, ${end}::time, ${reason})`,
      );
      timeOff = { id, date: body.date, all_day: allDay, start_time: start, end_time: end, reason };
      await record(
        tx,
        organizationId,
        professionalId,
        PROFESSIONAL_TIME_OFF_ADDED,
        timeOff,
        caller,
      );
    }
    const timezone = await readBusinessTimezone(organizationId, tx);
    return {
      timeOff,
      appointmentsInPeriod: await countAppointmentsIn(
        tx,
        organizationId,
        professionalId,
        timeOff,
        timezone,
      ),
    };
  });
}

/**
 * Deletes one day off or blocked period of the professional: the agenda offers
 * its slots again, unless another one still takes them. One that is another
 * professional's, another organization's, already deleted or of a kind these
 * routes do not show is a 404, the same as an id nobody has.
 */
export async function deleteTimeOff(
  organizationId: string,
  professionalId: string,
  timeOffId: string,
  caller: ProfessionalsCaller,
): Promise<void> {
  requireProfessionalsMinimum(caller, "delete_time_off");
  await getDb().transaction(async (tx) => {
    const professional = await lockProfessional(tx, organizationId, professionalId);
    if (!professional) throw errors.notFound("Professional", professionalId);
    const res = await tx.execute(
      sql`DELETE FROM professional_schedule_overrides o
           WHERE o.id = ${timeOffId}
             AND o.organization_id = ${organizationId}
             AND o.professional_id = ${professionalId}
             AND ${SHOWN}
          RETURNING ${COLUMNS}`,
    );
    const deleted = res.rows[0] as Record<string, unknown> | undefined;
    if (!deleted) throw errors.notFound("Time off", timeOffId);
    await record(
      tx,
      organizationId,
      professionalId,
      PROFESSIONAL_TIME_OFF_DELETED,
      rowOf(deleted),
      caller,
    );
  });
}

/** The event of a write: which time off and its day. Never its reason, nor its times. */
async function record(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  action: typeof PROFESSIONAL_TIME_OFF_ADDED | typeof PROFESSIONAL_TIME_OFF_DELETED,
  timeOff: TimeOffRow,
  caller: ProfessionalsCaller,
): Promise<void> {
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: PROFESSIONAL_AUDIT_ENTITY,
      entityId: professionalId,
      action,
      after: { time_off_id: timeOff.id, date: timeOff.date },
    },
    caller.author,
  );
}
