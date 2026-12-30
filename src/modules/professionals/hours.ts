/**
 * A professional's working week (`PUT …/professionals/:id/hours`): the seven
 * days replaced whole. A day that is not sent is a day off.
 *
 * What is written here is what the calculation of free slots reads
 * (`calendar/availability.ts`): one row of `professional_schedules` for each
 * working day, found there by the professional and the day of the week, and
 * by nothing else. So the week is read and removed here the same way, by the
 * professional alone, once the professional is known to be the
 * organization's: every row the calculation would read leaves, and the week
 * sent enters. A row that names the professional under another organization
 * (none is ever written here) is not kept either: left where it is, it would
 * still be offered, and it would refuse the row that takes its day.
 *
 * A write, in one transaction and in this order: the professional's lock
 * (404 for one that is not the organization's); the revision the caller read
 * (409 `PROFESSIONAL_VERSION_CONFLICT` with the current one); the stored
 * week; then, only when the week sent differs from it, the rows, the
 * professional's revision (one for it, its hours and its services) and the
 * audit event. A week equal to the stored one writes nothing. Every write of
 * a professional's hours takes the professional's lock first, so two weeks
 * saved at once for one professional run one after the other and the second
 * is refused by the revision: days of two weeks are never mixed.
 *
 * The rules of a week (`weekProblems`, `policy.ts`) are asked again here,
 * before anything is read: nothing else stands between a caller and the
 * table.
 *
 * Appointments already booked are not looked at: none moves, and no week is
 * refused because of one.
 *
 * Audit event, entity `professional`: `professional.hours_changed`, with
 * `days`, the days of the week whose hours changed. Never a time of day.
 *
 * Nothing here logs.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  PROFESSIONAL_AUDIT_ENTITY,
  PROFESSIONAL_HOURS_CHANGED,
  type ProfessionalsCaller,
  professionalVersionConflict,
  requireProfessionalsMinimum,
  weekProblems,
  type WorkingDay,
  workingWeek,
} from "./policy.js";
import { lockProfessional, type ProfessionalsDbOrTx, writeProfessional } from "./repository.js";
import type { ProfessionalCardView, ProfessionalHoursPutBody } from "./schemas.js";
import { getProfessional } from "./service.js";

/**
 * A working day as the table holds it: times with their seconds
 * (`09:00:00`), and whether the row names the professional's own
 * organization.
 */
export interface StoredWorkingDay extends WorkingDay {
  own: boolean;
}

/** A time of day sent (`09:00`) as the table holds it. */
function storedTime(time: string | null): string | null {
  return time === null ? null : `${time}:00`;
}

/**
 * The days of the week whose hours the week sent changes, from Sunday (0) to
 * Saturday (6): a day that enters, a day that leaves, and a day whose stored
 * row is not exactly the day sent. A stored time off the minute, and a row
 * that names another organization, are never the day sent. An empty list is
 * a week equal to the stored one.
 */
export function changedDays(
  stored: readonly StoredWorkingDay[],
  week: readonly WorkingDay[],
): number[] {
  return [0, 1, 2, 3, 4, 5, 6].filter((dayOfWeek) => {
    const rows = stored.filter((row) => row.day_of_week === dayOfWeek);
    const sent = week.find((day) => day.day_of_week === dayOfWeek);
    if (rows.length === 0) return sent !== undefined;
    const row = rows[0]!;
    return !(
      sent !== undefined &&
      rows.length === 1 &&
      row.own &&
      row.start_time === storedTime(sent.start_time) &&
      row.end_time === storedTime(sent.end_time) &&
      row.break_start === storedTime(sent.break_start) &&
      row.break_end === storedTime(sent.break_end)
    );
  });
}

/**
 * Every row of working hours of a professional of the organization, by day:
 * read by the professional alone, as the calculation of free slots reads
 * them, through the professional's own organization. The caller holds the
 * professional's lock.
 */
async function readStoredWeek(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
): Promise<StoredWorkingDay[]> {
  const res = await tx.execute(
    sql`SELECT s.day_of_week, s.start_time, s.end_time, s.break_start, s.break_end,
               (s.organization_id = p.organization_id) AS own
          FROM professional_schedules s
          JOIN professionals p ON p.id = s.professional_id
         WHERE p.organization_id = ${organizationId} AND s.professional_id = ${professionalId}
         ORDER BY s.day_of_week ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    day_of_week: Number(r["day_of_week"]),
    start_time: String(r["start_time"]),
    end_time: String(r["end_time"]),
    break_start: r["break_start"] === null ? null : String(r["break_start"]),
    break_end: r["break_end"] === null ? null : String(r["break_end"]),
    own: r["own"] === true,
  }));
}

/**
 * Replaces the week whole: every row of the professional leaves, and one row
 * enters for each working day, under the organization. The caller holds the
 * professional's lock.
 */
async function replaceWeek(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  week: readonly WorkingDay[],
): Promise<void> {
  await tx.execute(
    sql`DELETE FROM professional_schedules s
         USING professionals p
         WHERE p.id = s.professional_id
           AND p.organization_id = ${organizationId}
           AND s.professional_id = ${professionalId}`,
  );
  if (week.length === 0) return;
  const rows = week.map(
    (day) =>
      sql`(${uuidv7()}, ${organizationId}, ${professionalId}, ${day.day_of_week},
           ${day.start_time}::time, ${day.end_time}::time,
           ${day.break_start}::time, ${day.break_end}::time)`,
  );
  await tx.execute(
    sql`INSERT INTO professional_schedules
          (id, organization_id, professional_id, day_of_week, start_time, end_time,
           break_start, break_end)
        VALUES ${sql.join(rows, sql`, `)}`,
  );
}

/**
 * Saves a professional's working week, with the revision the caller read.
 * Answers the card as it is after the write.
 */
export async function setProfessionalHours(
  organizationId: string,
  professionalId: string,
  body: ProfessionalHoursPutBody,
  caller: ProfessionalsCaller,
): Promise<ProfessionalCardView> {
  requireProfessionalsMinimum(caller, "set_hours");
  const problems = weekProblems(body.days);
  if (problems.length > 0) {
    throw errors.invalidInput("The working week cannot be written as it was sent", {
      issues: problems.map((problem) => ({
        path: `days.${problem.index}.${problem.field}`,
        message: problem.message,
        code: "custom",
      })),
    });
  }
  const week = workingWeek(body.days);

  await getDb().transaction(async (tx) => {
    const current = await lockProfessional(tx, organizationId, professionalId);
    if (!current) throw errors.notFound("Professional", professionalId);
    if (body.base_revision !== current.revision) {
      throw professionalVersionConflict(professionalId, current.revision);
    }
    const days = changedDays(await readStoredWeek(tx, organizationId, professionalId), week);
    if (days.length === 0) return;

    await replaceWeek(tx, organizationId, professionalId, week);
    // The revision alone: no field of the professional changes with its hours.
    await writeProfessional(tx, organizationId, professionalId, {});
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: PROFESSIONAL_AUDIT_ENTITY,
        entityId: professionalId,
        action: PROFESSIONAL_HOURS_CHANGED,
        after: { days },
      },
      caller.author,
    );
  });
  return getProfessional(organizationId, professionalId, caller);
}
