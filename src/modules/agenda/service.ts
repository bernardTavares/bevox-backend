/**
 * The agenda's reads, behind the route table (`route-table.ts`): the
 * appointments of a period, how many each day of a period has, and one
 * appointment.
 *
 * Every function asks the rules again what the role guard already checked
 * (`requireAgendaMinimum`), before it reads anything.
 *
 * What a caller reads is decided here, from `caller.reach` (`policy.ts`):
 *
 *  - the whole organization's agenda, or one professional's when the filter
 *    names it. A filter that names no professional of the organization
 *    matches nothing;
 *  - or only the appointments of the professional the caller's membership is
 *    linked to, whatever the filter says, without a customer's phone or the
 *    reason of a cancellation. While the membership is linked to no
 *    professional, no appointment is read at all: the list and the summary
 *    answer `linked: false` and nothing else, and one appointment answers the
 *    404 of an appointment that does not exist, as another professional's
 *    does. An inactive professional is still the caller's own.
 *
 * Every day and time is the business's: its time zone and its today come
 * with the answer, and the days of a period are counted in that zone by the
 * database (`repository.ts`). A list with no period takes the week of the
 * business's today, Monday to Sunday.
 *
 * Nothing here writes: no calendar is made by a read, and no audit event.
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { type AgendaCaller, agendaWeekOf, requireAgendaMinimum } from "./policy.js";
import {
  type AgendaDbOrTx,
  type AgendaReader,
  type AppointmentRow,
  countAppointmentDays,
  findAppointmentRow,
  findLinkedProfessional,
  findRecordedReplacement,
  listAppointmentRows,
  readBusinessFrame,
} from "./repository.js";
import type {
  AgendaListQuery,
  AgendaListView,
  AgendaSummaryQuery,
  AgendaSummaryView,
} from "./schemas.js";

/**
 * Who reads, for the repository: null for a restricted caller whose
 * membership is linked to no professional, which reads nothing. The filter
 * counts only for a caller that reaches the whole agenda.
 */
async function readerOf(
  db: AgendaDbOrTx,
  organizationId: string,
  caller: AgendaCaller,
  filter: string | null,
): Promise<AgendaReader | null> {
  if (caller.reach.kind === "organization") {
    return { kind: "organization", professionalId: filter };
  }
  const { membershipId } = caller.reach;
  const professionalId = await findLinkedProfessional(db, organizationId, membershipId);
  return professionalId === null ? null : { kind: "own", professionalId, membershipId };
}

/**
 * The appointments that start in the period, the cancelled ones left out, by
 * start. With no period, the week of the business's today.
 */
export async function listAppointments(
  organizationId: string,
  query: AgendaListQuery,
  caller: AgendaCaller,
): Promise<AgendaListView> {
  requireAgendaMinimum(caller, "read");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  const period =
    query.from !== undefined && query.to !== undefined
      ? { from: query.from, to: query.to }
      : agendaWeekOf(frame.today);
  const head = { timezone: frame.timezone, today: frame.today, from: period.from, to: period.to };

  const reader = await readerOf(db, organizationId, caller, query.professional_id ?? null);
  if (reader === null) return { ...head, linked: false, items: [] };
  const items = await listAppointmentRows(db, organizationId, frame, period, reader);
  return { ...head, linked: true, items };
}

/** How many appointments start on each day of the period, only the days that have some. */
export async function summarizeAppointments(
  organizationId: string,
  query: AgendaSummaryQuery,
  caller: AgendaCaller,
): Promise<AgendaSummaryView> {
  requireAgendaMinimum(caller, "read");
  const db = getDb();
  const frame = await readBusinessFrame(db, organizationId, new Date());
  const head = { timezone: frame.timezone, today: frame.today };

  const reader = await readerOf(db, organizationId, caller, query.professional_id ?? null);
  if (reader === null) return { ...head, linked: false, days: [] };
  const period = { from: query.from, to: query.to };
  const days = await countAppointmentDays(db, organizationId, frame, period, reader);
  return { ...head, linked: true, days };
}

/** One appointment as its own read answers it. */
export interface AppointmentRead {
  appointment: AppointmentRow;
  /**
   * The appointment that took this one's place in a reschedule, when that
   * was recorded and the caller may read it; null otherwise.
   */
  replacedBy: string | null;
}

/**
 * One appointment, cancelled or not. The same 404 for one that does not
 * exist, another organization's and, for a restricted caller, another
 * professional's or any at all while it is linked to none.
 *
 * With it, where a reschedule took it (`replacedBy`). Only a cancelled
 * appointment can have been replaced, so only then is the record looked for;
 * and the appointment the record names is read as any other is, through the
 * caller's own reader: one that is not there, is another organization's or,
 * for a restricted caller, another professional's, is not named. A
 * reschedule that left no record (one made with no author named, as the
 * AI's) answers null: unknown, never a guess.
 */
export async function readAppointment(
  organizationId: string,
  appointmentId: string,
  caller: AgendaCaller,
): Promise<AppointmentRead> {
  requireAgendaMinimum(caller, "read");
  const db = getDb();
  const reader = await readerOf(db, organizationId, caller, null);
  if (reader === null) throw errors.notFound("Appointment", appointmentId);
  const frame = await readBusinessFrame(db, organizationId, new Date());
  const row = await findAppointmentRow(db, organizationId, appointmentId, frame, reader);
  if (!row) throw errors.notFound("Appointment", appointmentId);
  if (row.status !== "cancelled") return { appointment: row, replacedBy: null };

  const recorded = await findRecordedReplacement(db, organizationId, appointmentId);
  const replacement =
    recorded === null
      ? null
      : await findAppointmentRow(db, organizationId, recorded, frame, reader);
  return { appointment: row, replacedBy: replacement?.id ?? null };
}
