/**
 * The rules of an organization's professionals that need no database: the
 * module the routes belong to, the lowest organization role for each thing
 * the module does, who calls, the version conflict, which fields a change
 * really changes, how stored hours are shown, and what a working week must
 * be to be written. Pure functions; `service.ts`, `hours.ts`, `links.ts` and
 * `time-off.ts` apply them inside one transaction per write.
 *
 * A professional has one revision, for itself, its working hours and the
 * services it attends: it goes up by one on every write of any of them, and
 * every change carries the revision the caller read (`base_revision`). Any
 * other is a version conflict, checked before the change is looked at. Its
 * days off and blocked periods are added and deleted one by one, and neither
 * carry the revision nor move it.
 *
 * The link of a professional to a person of the team
 * (`professionals.membership_id`) is the team's: it is written by the team's
 * routes, shown by none of the routes here, and does not move the revision.
 * A person editing a professional would otherwise be refused for a change
 * these routes never show.
 *
 * A professional's e-mail and phone are still taken on a write and stored,
 * and no answer carries them: a change may name them as changed, never show
 * them.
 */
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { AppError, errors } from "@/shared/errors.js";

/** The module a login and a partner's person must have been given to reach these routes. */
export const PROFESSIONALS_MODULE = "professionals";

/** The kinds of professional (`professional_role_type`). */
export const PROFESSIONAL_ROLE_TYPES = ["provider", "operator", "provider_operator"] as const;
export type ProfessionalRoleType = (typeof PROFESSIONAL_ROLE_TYPES)[number];

/** What a professional is when a creation does not say: somebody who attends. */
export const DEFAULT_PROFESSIONAL_ROLE_TYPE: ProfessionalRoleType = "provider";

/**
 * The lowest organization role for each thing the module does. Whoever works
 * at the front desk reads the professionals; only whoever manages the
 * business changes them. A route that enters the table names its line here.
 */
export const PROFESSIONALS_MINIMUM = Object.freeze({
  read: "operator",
  create: "admin",
  update: "admin",
  deactivate: "admin",
  set_hours: "admin",
  set_services: "admin",
  add_time_off: "admin",
  delete_time_off: "admin",
} as const satisfies Record<string, "operator" | "admin">);
export type ProfessionalsAction = keyof typeof PROFESSIONALS_MINIMUM;

/** Who calls a route of the professionals, as the mount builds it. */
export interface ProfessionalsCaller {
  /** The author the audit trail records. */
  author: AuditAuthor;
  /** Whether the caller reaches this minimum. A partner key reaches every one. */
  atLeast(minimum: "operator" | "admin"): boolean;
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. The role guard already refused such a caller;
 * the service asks again, so that a rule never depends on how it is mounted.
 */
export function requireProfessionalsMinimum(
  caller: ProfessionalsCaller,
  what: ProfessionalsAction,
): void {
  const minimum = PROFESSIONALS_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

/**
 * The professional, its hours or its services changed since the caller read
 * it: read it again. The shape of the other version conflicts
 * (`details.current_revision`), under a code of its own, so that a client
 * that branches on the code never reads it as another module's.
 */
export function professionalVersionConflict(
  professionalId: string,
  currentRevision: number,
): AppError {
  return new AppError({
    code: "PROFESSIONAL_VERSION_CONFLICT",
    message: "The professional changed since it was read",
    details: { professional_id: professionalId, current_revision: currentRevision },
  });
}

/** The audit trail's entity of a professional, and the actions of its writes. */
export const PROFESSIONAL_AUDIT_ENTITY = "professional";
export const PROFESSIONAL_CREATED = "professional.created";
export const PROFESSIONAL_UPDATED = "professional.updated";
export const PROFESSIONAL_HOURS_CHANGED = "professional.hours_changed";
export const PROFESSIONAL_SERVICES_CHANGED = "professional.services_changed";
export const PROFESSIONAL_TIME_OFF_ADDED = "professional.time_off_added";
export const PROFESSIONAL_TIME_OFF_DELETED = "professional.time_off_deleted";

/**
 * The fields a change may write, in the order an audit event names them.
 * `is_active` is here and not in a creation: a professional is born active.
 */
export const PROFESSIONAL_FIELDS = [
  "name",
  "is_bookable",
  "is_active",
  "role_type",
  "email",
  "phone",
  "bio",
  "can_take_handoffs",
] as const;
export type ProfessionalField = (typeof PROFESSIONAL_FIELDS)[number];

/** A professional's fields as they are stored. */
export interface ProfessionalStored {
  name: string;
  is_bookable: boolean;
  is_active: boolean;
  role_type: ProfessionalRoleType;
  email: string | null;
  phone: string | null;
  bio: string | null;
  can_take_handoffs: boolean;
}

/** The fields a change sends; one that is not sent is `undefined`. */
export type ProfessionalChange = { [F in ProfessionalField]?: ProfessionalStored[F] | undefined };

/**
 * The names of the fields the change really changes: the ones sent whose
 * value is not the stored one, in the fixed order. An empty list is a change
 * that changes nothing, which writes nothing.
 */
export function changedFields(
  stored: ProfessionalStored,
  change: ProfessionalChange,
): ProfessionalField[] {
  return PROFESSIONAL_FIELDS.filter(
    (field) => change[field] !== undefined && change[field] !== stored[field],
  );
}

/** A stored time of day (`09:00:00`) as a screen shows it: `09:00`. */
export function clockTime(stored: string): string {
  return stored.slice(0, 5);
}

/** One day of the week in the line of a list: the period worked, or nulls on a day off. */
export interface HoursSummaryDay {
  day_of_week: number;
  start_time: string | null;
  end_time: string | null;
}

/**
 * The seven days of the week, from Sunday (0) to Saturday (6), for the line
 * of a list: the period of each day that has hours, without its break. A day
 * out of the week is left out; the table does not store one.
 */
export function hoursSummary(
  days: ReadonlyArray<{ day_of_week: number; start_time: string; end_time: string }>,
): HoursSummaryDay[] {
  const byDay = new Map(days.map((day) => [day.day_of_week, day]));
  return Array.from({ length: 7 }, (_unused, dayOfWeek) => {
    const day = byDay.get(dayOfWeek);
    return {
      day_of_week: dayOfWeek,
      start_time: day ? clockTime(day.start_time) : null,
      end_time: day ? clockTime(day.end_time) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// A working week as it is written
// ---------------------------------------------------------------------------

/**
 * A time of day as a working week is written: `HH:MM`, on the five-minute
 * step. The table stores a time of day and nothing else constrains it, so
 * this is what keeps a week readable by the screen that edits it.
 */
export const WORKING_TIME = /^([01]\d|2[0-3]):[0-5][05]$/;

/** One working day of the week as a caller sends it: an absent break is absent or null. */
export interface WorkingDayInput {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start?: string | null | undefined;
  break_end?: string | null | undefined;
}

/** One working day of the week as it is written: one period and at most one break. */
export interface WorkingDay {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start: string | null;
  break_end: string | null;
}

/** The fields of a working day. */
export type WorkingDayField = keyof WorkingDay;

/** What is wrong with a week: the place of the day in the list sent, the field, and why. */
export interface WeekProblem {
  index: number;
  field: WorkingDayField;
  message: string;
}

const WEEK_RULES = {
  day: "A day of the week is a whole number from 0 (Sunday) to 6 (Saturday)",
  once: "Each day of the week comes at most once",
  time: "A time of day is HH:MM, in steps of five minutes",
  order: "The end comes after the start",
  whole: "A break has both its ends or none",
  breakOrder: "The end of the break comes after its start",
  breakStart: "The break does not start before the period",
  breakEnd: "The break does not end after the period",
} as const;

/**
 * Everything that keeps a week from being written, in the order of the days
 * sent: each day of the week at most once, from Sunday (0) to Saturday (6);
 * every time on the five-minute step; the start before the end; a break
 * whole or absent, its start before its end, inside the period (it may touch
 * either end). An empty list is a week that may be written.
 *
 * Every rule of a week is here and nowhere else: the wire format asks this
 * function (a 400 that names the day and the field), and so does the write,
 * whoever calls it. A message never repeats what was sent.
 */
export function weekProblems(days: readonly WorkingDayInput[]): WeekProblem[] {
  const problems: WeekProblem[] = [];
  const seen = new Set<number>();

  days.forEach((day, index) => {
    const problem = (field: WorkingDayField, message: string) =>
      void problems.push({ index, field, message });
    /** The time of a field: null when absent, undefined when it is no time (and said so). */
    const timeOf = (field: Exclude<WorkingDayField, "day_of_week">) => {
      const value = day[field];
      if (value === null || value === undefined) return null;
      if (typeof value === "string" && WORKING_TIME.test(value)) return value;
      problem(field, WEEK_RULES.time);
      return undefined;
    };

    const dayOfWeek = day.day_of_week;
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      problem("day_of_week", WEEK_RULES.day);
    } else if (seen.has(dayOfWeek)) {
      problem("day_of_week", WEEK_RULES.once);
    } else {
      seen.add(dayOfWeek);
    }

    // `HH:MM` of a fixed width: the order of the text is the order of the clock.
    const start = timeOf("start_time");
    const end = timeOf("end_time");
    if (start === null) problem("start_time", WEEK_RULES.time);
    if (end === null) problem("end_time", WEEK_RULES.time);
    if (start && end && !(start < end)) problem("end_time", WEEK_RULES.order);

    const breakStart = timeOf("break_start");
    const breakEnd = timeOf("break_end");
    if (breakStart === null && breakEnd !== null) problem("break_start", WEEK_RULES.whole);
    if (breakEnd === null && breakStart !== null) problem("break_end", WEEK_RULES.whole);
    if (breakStart && breakEnd) {
      if (start && breakStart < start) problem("break_start", WEEK_RULES.breakStart);
      if (!(breakStart < breakEnd)) problem("break_end", WEEK_RULES.breakOrder);
      else if (end && breakEnd > end) problem("break_end", WEEK_RULES.breakEnd);
    }
  });
  return problems;
}

/** A week without a problem as it is written: by day, an absent break as null. */
export function workingWeek(days: readonly WorkingDayInput[]): WorkingDay[] {
  return days
    .map((day) => ({
      day_of_week: day.day_of_week,
      start_time: day.start_time,
      end_time: day.end_time,
      break_start: day.break_start ?? null,
      break_end: day.break_end ?? null,
    }))
    .sort((a, b) => a.day_of_week - b.day_of_week);
}
