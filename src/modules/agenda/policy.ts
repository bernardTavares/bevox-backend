/**
 * The rules of the agenda, without a database: who may do what, how much of
 * the agenda a caller reaches, and the days of a period.
 *
 * Who may do what (`AGENDA_MINIMUM`). Reading the agenda: every organization
 * role, down to `professional_viewer`. Everything else (what the form of a
 * new appointment offers, the free slots, booking, confirming, cancelling
 * and rescheduling): `operator` or above. The route table takes each route's
 * minimum from here, the role guard refuses below it before the route runs,
 * and the module asks again (`requireAgendaMinimum`).
 *
 * How much a caller reaches (`agendaReach`), decided by the server from the
 * role the role guard established, never by the screen:
 *
 *  - the whole agenda of the organization, with the customers' contact: the
 *    role `operator` or above, and a partner with its key;
 *  - only the appointments of the professional the caller's own membership is
 *    linked to, without a customer's phone or the reason of a cancellation:
 *    everything below `operator`, which today is `professional_viewer`. The
 *    rule is written as "does not reach `operator`", so that a role added
 *    below it later starts restricted.
 *
 * A caller tied to its own professional does nothing but read: whatever it
 * answers about the roles it reaches, `requireAgendaMinimum` refuses it
 * everything else.
 *
 * Days. A day is `YYYY-MM-DD` and is counted here as a whole number, with
 * integer arithmetic on the calendar: no clock and no time zone, so the
 * answer is the same wherever the process runs. Which day an instant falls on
 * in the business's time zone is the database's to say (`repository.ts`).
 */
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { type OrganizationRole, roleAtLeast } from "@/shared/organization-roles.js";

/** What the module does: reading the agenda, and everything that is not a read of it. */
export type AgendaAction =
  | "read"
  | "options"
  | "availability"
  | "book"
  | "confirm"
  | "cancel"
  | "reschedule";

/** The lowest organization role for each thing the module does. */
export const AGENDA_MINIMUM: Readonly<Record<AgendaAction, "professional_viewer" | "operator">> =
  Object.freeze({
    read: "professional_viewer",
    options: "operator",
    availability: "operator",
    book: "operator",
    confirm: "operator",
    cancel: "operator",
    reschedule: "operator",
  });

/** The lowest role that reads every professional's appointments, and a customer's contact. */
export const AGENDA_WHOLE_MINIMUM = "operator" satisfies OrganizationRole;

/** How much of the agenda a caller reaches. */
export type AgendaReach =
  /** Every appointment of the organization, with the customers' contact. */
  | { kind: "organization" }
  /** Only the appointments of the professional this membership is linked to, without contact. */
  | { kind: "own"; membershipId: string };

/** Who calls a route of the agenda, as the mount builds it from the guards. */
export interface AgendaCaller {
  /** The author the audit trail records, for the routes that write. */
  author: AuditAuthor;
  /** Whether the caller reaches a minimum role; a partner key reaches every one. */
  atLeast(minimum: "professional_viewer" | "operator"): boolean;
  /** How much of the agenda the caller reads. */
  reach: AgendaReach;
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. A caller tied to its own professional is
 * refused everything but the reads, whatever it answers about its role: the
 * two are decided from the same role, and a caller in which they disagree
 * must not write.
 */
export function requireAgendaMinimum(caller: AgendaCaller, what: AgendaAction): void {
  const minimum = AGENDA_MINIMUM[what];
  const tiedToItsOwn = what !== "read" && caller.reach.kind !== "organization";
  if (!caller.atLeast(minimum) || tiedToItsOwn) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

/**
 * How much of the agenda a caller reaches, from the role the role guard
 * established ("partner" for a partner key) and the caller's own membership
 * in the organization.
 *
 * A caller that is restricted and has no membership to be restricted to is a
 * fault of the server: it never falls back to the whole agenda.
 */
export function agendaReach(
  role: OrganizationRole | "partner",
  membershipId: string | null,
): AgendaReach {
  if (role === "partner") return { kind: "organization" };
  if (roleAtLeast(role, AGENDA_WHOLE_MINIMUM)) return { kind: "organization" };
  if (!membershipId) {
    throw errors.internal("agenda: a restricted caller without its membership");
  }
  return { kind: "own", membershipId };
}

// ---------------------------------------------------------------------------
// Days
// ---------------------------------------------------------------------------

/** The most days a list of appointments takes, counting both ends: a week. */
export const AGENDA_LIST_MAX_DAYS = 7;

/** The most days a summary takes, counting both ends: the six weeks of a month's grid. */
export const AGENDA_SUMMARY_MAX_DAYS = 42;

/** The most days the free slots of a service are asked for, counting both ends: a week. */
export const AGENDA_AVAILABILITY_MAX_DAYS = 7;

const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/;

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** The parts of a day's text; null when it is not a day the calendar has. */
function partsOf(text: string): { year: number; month: number; day: number } | null {
  const match = DAY_TEXT.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // The database's calendar has no year zero.
  if (year < 1 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** A day as the count of days since 1970-01-01, by integer arithmetic on the calendar. */
function dayNumber(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/** The day a count of days since 1970-01-01 is, as `YYYY-MM-DD`. */
function dayText(count: number): string {
  const z = count + 719_468;
  const era = Math.floor(z / 146_097);
  const dayOfEra = z - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shifted = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shifted + 2) / 5) + 1;
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const pad = (value: number, size: number) => String(value).padStart(size, "0");
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** The count of a day the formats already checked; anything else is a fault. */
function countOf(day: string): number {
  const parts = partsOf(day);
  if (!parts) throw errors.internal("agenda: a text that is not a day");
  return dayNumber(parts.year, parts.month, parts.day);
}

/** Whether a value is `YYYY-MM-DD` of a day the calendar has: 2027-02-30 is none. */
export function isAgendaDay(value: unknown): value is string {
  return typeof value === "string" && partsOf(value) !== null;
}

/** How many days a period has, counting both ends; zero or less when it ends before it begins. */
export function agendaDaySpan(from: string, to: string): number {
  return countOf(to) - countOf(from) + 1;
}

/** Why a period is not taken, or null: it ends before it begins, or has more days than `maxDays`. */
export function agendaPeriodProblem(
  from: string,
  to: string,
  maxDays: number,
): "ends_before_it_begins" | "too_long" | null {
  const span = agendaDaySpan(from, to);
  if (span < 1) return "ends_before_it_begins";
  return span > maxDays ? "too_long" : null;
}

/** Every day of a period, in order, both ends counted; none when it ends before it begins. */
export function agendaDaysOf(from: string, to: string): string[] {
  const first = countOf(from);
  const days: string[] = [];
  for (let count = first; count <= countOf(to); count++) days.push(dayText(count));
  return days;
}

/** The week of a day, from its Monday to its Sunday. */
export function agendaWeekOf(day: string): { from: string; to: string } {
  const count = countOf(day);
  // 1970-01-01 was a Thursday: three days after a Monday.
  const sinceMonday = (((count + 3) % 7) + 7) % 7;
  return { from: dayText(count - sinceMonday), to: dayText(count - sinceMonday + 6) };
}
