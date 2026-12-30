/**
 * The wire formats of the agenda's reads.
 *
 * What a route takes, checked before the service runs:
 *
 *  - `agendaListQuerySchema`: the period of a list, `from` and `to`, both or
 *    neither (one alone is a 400). With neither, the service takes the week
 *    of the business's today. At most seven days, counting both.
 *  - `agendaSummaryQuerySchema`: the period of a summary, both required, at
 *    most forty-two days.
 *  - both take `professional_id`, a UUID.
 *  - `agendaAppointmentParamsSchema`: the id of one appointment.
 *
 * A day is `YYYY-MM-DD` of a day the calendar has (2027-02-30 is a 400). An
 * address carries only ids and days: never a name, a phone or a search term.
 *
 * Answers, built field by field by the `to*` functions, which end in a parse:
 * only the declared keys leave, and a value of the wrong shape is a server
 * fault. Days and times are texts already in the business's time zone
 * (`date`, `start_time` and `end_time`, strictly `HH:MM`); the instants are
 * UTC texts. A service's price leaves in cents, read from the stored decimal
 * by its digits. Of a professional, the id and the name: never its e-mail or
 * phone. Of a customer, the card's id, the name and the phone: never an
 * e-mail or the team's notes. `replaces` is null in every read.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Agenda*`); test/unit/openapi-agenda-contract.test.ts keeps the two in
 * step.
 */
import { z } from "zod";

import { storedPriceCents } from "@/modules/services/policy.js";
import { errors } from "@/shared/errors.js";

import {
  AGENDA_LIST_MAX_DAYS,
  AGENDA_SUMMARY_MAX_DAYS,
  agendaPeriodProblem,
  isAgendaDay,
} from "./policy.js";
import type { AppointmentDayRow, AppointmentRow } from "./repository.js";

// ----- What a route takes -----

const dayField = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine(isAgendaDay, { message: "must be a day of the calendar" });

const professionalField = z.string().uuid();

/** Refuses a period that ends before it begins or has more days than the route takes. */
function checkPeriod(from: string, to: string, maxDays: number, ctx: z.RefinementCtx): void {
  // A day out of its format already has its own issue.
  if (!isAgendaDay(from) || !isAgendaDay(to)) return;
  const problem = agendaPeriodProblem(from, to, maxDays);
  if (problem === "ends_before_it_begins") {
    ctx.addIssue({ code: "custom", path: ["to"], message: "must not be before from" });
  } else if (problem === "too_long") {
    ctx.addIssue({
      code: "custom",
      path: ["to"],
      message: `the period takes at most ${maxDays} days, counting both`,
    });
  }
}

export const agendaListQuerySchema = z
  .object({
    from: dayField.optional(),
    to: dayField.optional(),
    professional_id: professionalField.optional(),
  })
  .superRefine((query, ctx) => {
    if (query.from === undefined && query.to === undefined) return;
    if (query.from === undefined || query.to === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [query.from === undefined ? "from" : "to"],
        message: "send from and to together, or neither",
      });
      return;
    }
    checkPeriod(query.from, query.to, AGENDA_LIST_MAX_DAYS, ctx);
  });
export type AgendaListQuery = z.output<typeof agendaListQuerySchema>;

export const agendaSummaryQuerySchema = z
  .object({
    from: dayField,
    to: dayField,
    professional_id: professionalField.optional(),
  })
  .superRefine((query, ctx) => {
    checkPeriod(query.from, query.to, AGENDA_SUMMARY_MAX_DAYS, ctx);
  });
export type AgendaSummaryQuery = z.output<typeof agendaSummaryQuerySchema>;

export const agendaAppointmentParamsSchema = z.object({ id: z.string().uuid() });

// ----- Answers -----

const dayText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const clockText = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const instantText = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

export const AGENDA_STATUSES = [
  "scheduled",
  "confirmed",
  "cancelled",
  "completed",
  "no_show",
] as const;
export const AGENDA_SOURCES = ["ai", "manual", "external_sync", "waitlist"] as const;

export const AgendaServiceSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  duration_minutes: z.number().int(),
  /** In cents of `currency`; null when the service has no price. */
  price_cents: z.number().int().min(0).nullable(),
  currency: z.string(),
});

/** Never a professional's e-mail or phone. */
export const AgendaProfessionalSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
});

/** Never an e-mail or the team's notes. */
export const AgendaCustomerSchema = z.strictObject({
  id: z.string().nullable(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
});

export const AgendaAppointmentSchema = z.strictObject({
  id: z.string(),
  date: dayText,
  start_time: clockText,
  end_time: clockText,
  start_at: instantText,
  end_at: instantText,
  status: z.enum(AGENDA_STATUSES),
  source: z.enum(AGENDA_SOURCES),
  service: AgendaServiceSchema,
  professional: AgendaProfessionalSchema,
  customer: AgendaCustomerSchema,
  cancellation_reason: z.string().nullable(),
  replaces: z.string().nullable(),
});
export type AgendaAppointment = z.infer<typeof AgendaAppointmentSchema>;

export const AgendaAppointmentListSchema = z.strictObject({
  timezone: z.string(),
  today: dayText,
  from: dayText,
  to: dayText,
  linked: z.boolean(),
  items: z.array(AgendaAppointmentSchema),
});
export type AgendaAppointmentList = z.infer<typeof AgendaAppointmentListSchema>;

export const AgendaSummarySchema = z.strictObject({
  timezone: z.string(),
  today: dayText,
  linked: z.boolean(),
  days: z.array(z.strictObject({ date: dayText, total: z.number().int().min(1) })),
});
export type AgendaSummary = z.infer<typeof AgendaSummarySchema>;

// ----- Builders -----

/** What a period's list is built from (`service.ts`). */
export interface AgendaListView {
  timezone: string;
  today: string;
  from: string;
  to: string;
  /** False only for a restricted caller whose membership is linked to no professional. */
  linked: boolean;
  items: readonly AppointmentRow[];
}

/** What a period's summary is built from. */
export interface AgendaSummaryView {
  timezone: string;
  today: string;
  linked: boolean;
  days: readonly AppointmentDayRow[];
}

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`agenda: unexpected ${what} shape`);
  return result.data;
}

/** The fields of an appointment that leave, one by one: the row is never passed on. */
function appointmentFields(row: AppointmentRow) {
  return {
    id: row.id,
    date: row.date,
    start_time: row.start_time,
    end_time: row.end_time,
    start_at: row.start_at,
    end_at: row.end_at,
    status: row.status,
    source: row.source,
    service: {
      id: row.service_id,
      name: row.service_name,
      duration_minutes: row.service_duration_minutes,
      price_cents: storedPriceCents(row.service_price_amount),
      currency: row.service_currency,
    },
    professional: { id: row.professional_id, name: row.professional_name },
    customer: { id: row.customer_id, name: row.customer_name, phone: row.customer_phone },
    cancellation_reason: row.cancellation_reason,
    // Only the answer of a reschedule names what it replaced.
    replaces: null,
  };
}

export function toAgendaAppointment(row: AppointmentRow): AgendaAppointment {
  return parseOrFault(AgendaAppointmentSchema, appointmentFields(row), "appointment");
}

export function toAgendaAppointmentList(view: AgendaListView): AgendaAppointmentList {
  return parseOrFault(
    AgendaAppointmentListSchema,
    {
      timezone: view.timezone,
      today: view.today,
      from: view.from,
      to: view.to,
      linked: view.linked,
      items: view.items.map(appointmentFields),
    },
    "appointment list",
  );
}

export function toAgendaSummary(view: AgendaSummaryView): AgendaSummary {
  return parseOrFault(
    AgendaSummarySchema,
    {
      timezone: view.timezone,
      today: view.today,
      linked: view.linked,
      days: view.days.map((day) => ({ date: day.date, total: day.total })),
    },
    "summary",
  );
}
