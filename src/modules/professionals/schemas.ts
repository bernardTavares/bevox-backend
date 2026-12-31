/**
 * Wire formats of an organization's professionals routes (`route-table.ts`).
 *
 * Inputs (strict: an unknown key is refused; a route parses with `.parse`,
 * and the error handler turns the Zod failure into `INVALID_INPUT`, before
 * the service runs):
 *
 *  - `professionalIdParamsSchema`: the professional of the path, a UUID.
 *  - `professionalListQuerySchema`: the filter of the list, `active` (`true`
 *    or `false`).
 *  - `professionalCreateSchema`: a new professional. Only `name` is asked (1
 *    to 200 characters, trimmed); `is_bookable`, `role_type`, `email`,
 *    `phone`, `bio` and `can_take_handoffs` are taken as before.
 *  - `professionalPatchSchema`: a change, `base_revision` and at least one
 *    field; `null` clears `email`, `phone` and `bio`.
 *  - `professionalHoursPutSchema`: a whole working week, `base_revision` and
 *    at most seven days. The format asks only the shape; every rule of a
 *    week (`weekProblems`, `policy.ts`) is asked after it, and each problem
 *    names its day and its field (`days.1.end_time`).
 *  - `professionalServicesPutSchema`: the whole set of services attended,
 *    `base_revision` and at most 200 ids, none twice. An id is read in lower
 *    case, as the database answers it.
 *  - `professionalTimeOffListQuerySchema`: the first day listed, `from`.
 *  - `professionalTimeOffCreateSchema`: a whole day off (`all_day: true` and
 *    no time) or a blocked period (both times, the first before the second),
 *    with an optional reason (1 to 500 characters, trimmed). Anything between
 *    the two is refused, so no period without its times is ever stored.
 *
 * Answers, built by the `to*` functions field by field, which end in a
 * parse: only the declared keys leave, and a value of the wrong shape is a
 * server fault. **No answer has a professional's e-mail or phone**: the
 * builders never read them, and the closed formats would not let them out.
 * Times of day leave as `HH:MM`, in the business's time zone, which the card
 * names.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Professional*`); test/unit/openapi-professionals-contract.test.ts keeps
 * the two in step.
 */
import { z } from "zod";

import { isCalendarDate, isClockTime } from "@/modules/calendar/schemas.js";
import { errors } from "@/shared/errors.js";

import {
  clockTime,
  hoursSummary,
  PROFESSIONAL_FIELDS,
  PROFESSIONAL_ROLE_TYPES,
  weekProblems,
} from "./policy.js";
import type {
  ProfessionalHoursRow,
  ProfessionalRow,
  ProfessionalServiceRow,
} from "./repository.js";
import type { TimeOffCreatedView, TimeOffRow } from "./time-off.js";

/** The longest name of a professional. */
export const PROFESSIONAL_NAME_MAX = 200;

const nameField = z.string().trim().min(1).max(PROFESSIONAL_NAME_MAX);
const emailField = z.string().email().max(320);
const phoneField = z.string().max(40);
const bioField = z.string().max(4000);
const roleTypeField = z.enum(PROFESSIONAL_ROLE_TYPES);
const baseRevisionField = z.number().int().min(1);

// ----- Inputs -----

export const professionalIdParamsSchema = z.object({ id: z.string().uuid() });

export const professionalListQuerySchema = z.object({
  active: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type ProfessionalListFilters = z.output<typeof professionalListQuerySchema>;

export const professionalCreateSchema = z.strictObject({
  name: nameField,
  is_bookable: z.boolean().optional(),
  role_type: roleTypeField.optional(),
  email: emailField.optional(),
  phone: phoneField.optional(),
  bio: bioField.optional(),
  can_take_handoffs: z.boolean().optional(),
});
export type ProfessionalCreateBody = z.output<typeof professionalCreateSchema>;

export const professionalPatchSchema = z
  .strictObject({
    base_revision: baseRevisionField,
    name: nameField.optional(),
    is_bookable: z.boolean().optional(),
    is_active: z.boolean().optional(),
    role_type: roleTypeField.optional(),
    email: emailField.nullable().optional(),
    phone: phoneField.nullable().optional(),
    bio: bioField.nullable().optional(),
    can_take_handoffs: z.boolean().optional(),
  })
  .refine((v) => PROFESSIONAL_FIELDS.some((field) => v[field] !== undefined), {
    message: "Nothing to change: send at least one field besides base_revision",
  });
export type ProfessionalPatchBody = z.output<typeof professionalPatchSchema>;

export const professionalHoursDayInputSchema = z.strictObject({
  day_of_week: z.number(),
  start_time: z.string(),
  end_time: z.string(),
  break_start: z.string().nullable().optional(),
  break_end: z.string().nullable().optional(),
});

export const professionalHoursPutSchema = z
  .strictObject({
    base_revision: baseRevisionField,
    days: z.array(professionalHoursDayInputSchema).max(7),
  })
  .superRefine((week, ctx) => {
    for (const problem of weekProblems(week.days)) {
      ctx.addIssue({
        code: "custom",
        path: ["days", problem.index, problem.field],
        message: problem.message,
      });
    }
  });
export type ProfessionalHoursPutBody = z.output<typeof professionalHoursPutSchema>;

/** The most services one professional may be linked to. */
export const PROFESSIONAL_SERVICES_MAX = 200;

export const professionalServicesPutSchema = z
  .strictObject({
    base_revision: baseRevisionField,
    service_ids: z.array(z.string().uuid().toLowerCase()).max(PROFESSIONAL_SERVICES_MAX),
  })
  .superRefine((set, ctx) => {
    const seen = new Set<string>();
    set.service_ids.forEach((id, index) => {
      if (seen.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["service_ids", index],
          message: "A service comes at most once",
        });
      }
      seen.add(id);
    });
  });
export type ProfessionalServicesPutBody = z.output<typeof professionalServicesPutSchema>;

/** The longest reason of a day off or of a blocked period. */
export const TIME_OFF_REASON_MAX = 500;

const dateField = z.string().refine(isCalendarDate, {
  message: "must be a day of the calendar, as YYYY-MM-DD",
});
const timeField = z.string().refine(isClockTime, {
  message: "must be a time of day, as HH:MM, from 00:00 to 23:59",
});

export const professionalTimeOffIdParamsSchema = professionalIdParamsSchema.extend({
  time_off_id: z.string().uuid(),
});

export const professionalTimeOffListQuerySchema = z.object({ from: dateField.optional() });
export type ProfessionalTimeOffListQuery = z.output<typeof professionalTimeOffListQuerySchema>;

export const professionalTimeOffCreateSchema = z
  .strictObject({
    date: dateField,
    all_day: z.boolean().optional(),
    start_time: timeField.optional(),
    end_time: timeField.optional(),
    reason: z.string().trim().min(1).max(TIME_OFF_REASON_MAX).optional(),
  })
  .superRefine((body, ctx) => {
    const refuse = (path: "all_day" | "start_time" | "end_time", message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    const { all_day: allDay, start_time: start, end_time: end } = body;
    if (allDay === true) {
      if (start !== undefined) refuse("start_time", "A whole day off has no time");
      if (end !== undefined) refuse("end_time", "A whole day off has no time");
      return;
    }
    if (start === undefined && end === undefined) {
      refuse("all_day", "Send all_day: true, or start_time and end_time");
      return;
    }
    if (start === undefined) refuse("start_time", "A period has both its times");
    if (end === undefined) refuse("end_time", "A period has both its times");
    // `HH:MM` of a fixed width: the order of the text is the order of the clock.
    if (start !== undefined && end !== undefined && !(start < end)) {
      refuse("end_time", "The end comes after the start");
    }
  });
export type ProfessionalTimeOffCreateBody = z.output<typeof professionalTimeOffCreateSchema>;

// ----- Answers -----

export const ProfessionalHoursDaySchema = z.strictObject({
  day_of_week: z.number().int().min(0).max(6),
  start_time: z.string(),
  end_time: z.string(),
  break_start: z.string().nullable(),
  break_end: z.string().nullable(),
});

export const ProfessionalHoursSummaryDaySchema = z.strictObject({
  day_of_week: z.number().int().min(0).max(6),
  start_time: z.string().nullable(),
  end_time: z.string().nullable(),
});

export const ProfessionalServiceRefSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  is_active: z.boolean(),
});

/** What the list and the card both show of a professional: never its e-mail or phone. */
const professionalFields = {
  id: z.string(),
  organization_id: z.string(),
  name: z.string(),
  role_type: roleTypeField,
  bio: z.string().nullable(),
  is_bookable: z.boolean(),
  can_take_handoffs: z.boolean(),
  is_active: z.boolean(),
  revision: z.number().int().min(1),
};

export const ProfessionalSummarySchema = z.strictObject({
  ...professionalFields,
  /** The seven days of the week, from Sunday (0) to Saturday (6). */
  hours_summary: z.array(ProfessionalHoursSummaryDaySchema).length(7),
});

export const ProfessionalListSchema = z.strictObject({
  items: z.array(ProfessionalSummarySchema),
});
export type ProfessionalList = z.infer<typeof ProfessionalListSchema>;

export const ProfessionalCardSchema = z.strictObject({
  ...professionalFields,
  timezone: z.string(),
  hours: z.array(ProfessionalHoursDaySchema).max(7),
  services: z.array(ProfessionalServiceRefSchema),
});
export type ProfessionalCard = z.infer<typeof ProfessionalCardSchema>;

export const ProfessionalDeactivatedSchema = z.strictObject({ ok: z.literal(true) });
export type ProfessionalDeactivated = z.infer<typeof ProfessionalDeactivatedSchema>;

export const ProfessionalTimeOffSchema = z.strictObject({
  id: z.string(),
  date: z.string(),
  all_day: z.boolean(),
  /** Both null on a whole day, both set on a period. */
  start_time: z.string().nullable(),
  end_time: z.string().nullable(),
  reason: z.string().nullable(),
});
export type ProfessionalTimeOff = z.infer<typeof ProfessionalTimeOffSchema>;

export const ProfessionalTimeOffListSchema = z.strictObject({
  items: z.array(ProfessionalTimeOffSchema),
});
export type ProfessionalTimeOffList = z.infer<typeof ProfessionalTimeOffListSchema>;

export const ProfessionalTimeOffCreatedSchema = ProfessionalTimeOffSchema.extend({
  appointments_in_period: z.number().int().min(0),
});
export type ProfessionalTimeOffCreated = z.infer<typeof ProfessionalTimeOffCreatedSchema>;

export const ProfessionalTimeOffDeletedSchema = z.strictObject({ deleted: z.literal(true) });
export type ProfessionalTimeOffDeleted = z.infer<typeof ProfessionalTimeOffDeletedSchema>;

// ----- Builders -----

/** What a line of the list is built from (`service.ts`). */
export interface ProfessionalSummaryView {
  professional: ProfessionalRow;
  hours: ProfessionalHoursRow[];
}

/** What a card is built from. */
export interface ProfessionalCardView {
  professional: ProfessionalRow;
  /** The business's time zone, in which the hours are read. */
  timezone: string;
  hours: ProfessionalHoursRow[];
  services: ProfessionalServiceRow[];
}

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`professionals: unexpected ${what} shape`);
  return result.data;
}

/** The fields of a professional that leave, one by one: the row is never passed on. */
function fieldsOf(row: ProfessionalRow) {
  return {
    id: row.id,
    organization_id: row.organization_id,
    name: row.name,
    role_type: row.role_type,
    bio: row.bio,
    is_bookable: row.is_bookable,
    can_take_handoffs: row.can_take_handoffs,
    is_active: row.is_active,
    revision: row.revision,
  };
}

export function toProfessionalList(views: readonly ProfessionalSummaryView[]): ProfessionalList {
  return parseOrFault(
    ProfessionalListSchema,
    {
      items: views.map((view) => ({
        ...fieldsOf(view.professional),
        hours_summary: hoursSummary(view.hours),
      })),
    },
    "professional list",
  );
}

export function toProfessionalCard(view: ProfessionalCardView): ProfessionalCard {
  return parseOrFault(
    ProfessionalCardSchema,
    {
      ...fieldsOf(view.professional),
      timezone: view.timezone,
      hours: [...view.hours]
        .sort((a, b) => a.day_of_week - b.day_of_week)
        .map((day) => ({
          day_of_week: day.day_of_week,
          start_time: clockTime(day.start_time),
          end_time: clockTime(day.end_time),
          break_start: day.break_start === null ? null : clockTime(day.break_start),
          break_end: day.break_end === null ? null : clockTime(day.break_end),
        })),
      services: view.services.map((service) => ({
        id: service.id,
        name: service.name,
        is_active: service.is_active,
      })),
    },
    "professional card",
  );
}

export function toProfessionalDeactivated(): ProfessionalDeactivated {
  return parseOrFault(ProfessionalDeactivatedSchema, { ok: true }, "professional deactivation");
}

function timeOffFields(row: TimeOffRow): ProfessionalTimeOff {
  return {
    id: row.id,
    date: row.date,
    all_day: row.all_day,
    start_time: row.start_time === null ? null : clockTime(row.start_time),
    end_time: row.end_time === null ? null : clockTime(row.end_time),
    reason: row.reason,
  };
}

export function toProfessionalTimeOffList(rows: readonly TimeOffRow[]): ProfessionalTimeOffList {
  return parseOrFault(
    ProfessionalTimeOffListSchema,
    { items: rows.map(timeOffFields) },
    "time off list",
  );
}

export function toProfessionalTimeOffCreated(view: TimeOffCreatedView): ProfessionalTimeOffCreated {
  return parseOrFault(
    ProfessionalTimeOffCreatedSchema,
    { ...timeOffFields(view.timeOff), appointments_in_period: view.appointmentsInPeriod },
    "time off",
  );
}

export function toProfessionalTimeOffDeleted(): ProfessionalTimeOffDeleted {
  return parseOrFault(ProfessionalTimeOffDeletedSchema, { deleted: true }, "time off deletion");
}
