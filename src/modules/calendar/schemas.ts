/**
 * Zod schemas — calendar module (PRD §10.1). organization_id-scoped.
 */

import { z } from "zod";

import { isTimeZone } from "@/shared/locale-data.js";

/** A day the calendar has, as `YYYY-MM-DD`: the pattern alone would take 2026-02-30. */
export function isCalendarDate(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, dayOfMonth] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === dayOfMonth
  );
}

/** A time the clock has, as `HH:MM`, from 00:00 to 23:59. */
export function isClockTime(text: unknown): text is string {
  return typeof text === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(text);
}

// A day or a time that is none reaches the database as a text it cannot read,
// and the request ends as a server error: refused here instead.
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
  .refine(isCalendarDate, { message: "date must be a day of the calendar" });
const hm = z
  .string()
  .regex(/^\d{2}:\d{2}$/, "time must be HH:MM")
  .refine(isClockTime, { message: "time must be between 00:00 and 23:59" });
const uuid = z.string().uuid();

export const orgParam = z.object({ organization_id: uuid });
export const idParam = z.object({ id: uuid });
export const calIdParam = z.object({
  organization_id: uuid,
  id: uuid,
});

export const availabilityQuery = z
  .object({
    service_id: uuid,
    date_from: ymd,
    date_to: ymd,
  })
  .superRefine((q, ctx) => {
    // UTC parsing: offset/DST-immune span computation.
    const from = Date.parse(`${q.date_from}T00:00:00Z`);
    const to = Date.parse(`${q.date_to}T00:00:00Z`);
    const spanDays = (to - from) / 86_400_000 + 1; // inclusive
    if (from > to || spanDays > 92) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "date range invalid: date_from must be <= date_to and span <= 92 days",
      });
    }
  });

export const createAppointmentBody = z
  .object({
    service_id: uuid,
    professional_id: uuid.optional(),
    customer_id: uuid.optional(),
    customer_name: z.string().min(1).optional(),
    customer_phone: z.string().optional(),
    customer_email: z.string().email().optional(),
    customer_package_id: uuid.optional(),
    date: ymd,
    start_time: hm,
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// The day and the time are both required: a reschedule without its day took
// the day from a text that was no date.
export const rescheduleBody = z
  .object({
    date: ymd,
    start_time: hm,
    professional_id: uuid.optional(),
  })
  .strict();

export const cancelBody = z.object({ reason: z.string().optional() }).strict();

// No default time zone: a calendar made without one takes the organization's
// (routes.ts), never a value hidden here.
export const calendarBody = z
  .object({
    name: z.string().min(1),
    timezone: z
      .string()
      .min(1)
      .refine(isTimeZone, { message: "must be an IANA time zone, such as America/Sao_Paulo" })
      .optional(),
  })
  .strict();

export const profParam = z.object({
  organization_id: uuid,
  professionalId: uuid,
});

// A period (`block`, `extra`) with no start and end is stored and changes
// nothing in the free slots: refused. A whole day off (`holiday`) needs none.
export const scheduleOverrideBody = z
  .object({
    date: ymd,
    type: z.enum(["block", "extra", "holiday"]),
    start_time: hm.optional(),
    end_time: hm.optional(),
    reason: z.string().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.type === "holiday") return;
    if (!b.start_time || !b.end_time) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `type=${b.type} requires start_time and end_time`,
        path: [b.start_time ? "end_time" : "start_time"],
      });
      return;
    }
    if (b.start_time >= b.end_time) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "end_time must be after start_time",
        path: ["end_time"],
      });
    }
  });

export type CreateAppointmentBody = z.infer<typeof createAppointmentBody>;
export type RescheduleBody = z.infer<typeof rescheduleBody>;
