/**
 * Every route of an organization's agenda, once. The table is mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/agenda`, which
 * adds the guards and builds the caller.
 *
 * | Method and path                   | Minimum             | Answer                                     |
 * |-----------------------------------|---------------------|--------------------------------------------|
 * | GET  /appointments                | professional_viewer | 200 the appointments of a period, by start |
 * | GET  /summary                     | professional_viewer | 200 how many each day of a period has      |
 * | GET  /appointments/:id            | professional_viewer | 200 the appointment, with `replaced_by`    |
 * | GET  /options                     | operator            | 200 what the form of a new one offers      |
 * | GET  /availability                | operator            | 200 the free slots of a service, by day    |
 * | POST /appointments                | operator            | 201 the appointment booked                 |
 * | POST /appointments/:id/confirm    | operator            | 200 the appointment                        |
 * | POST /appointments/:id/cancel     | operator            | 200 the appointment                        |
 * | POST /appointments/:id/reschedule | operator            | 200 the new appointment, with `replaces`   |
 *
 * Every route belongs to the module `agenda`: a Bevox login and a partner's
 * person reach it only with that module in their effective access (the role
 * guard). The minimum of each route comes from the rules (`AGENDA_MINIMUM`,
 * `policy.ts`). A caller below `operator` reads only its own professional's
 * appointments, without a customer's contact, and reaches nothing else: not
 * the form's options, not the free slots, not a write. That is the rule of
 * the service (`service.ts`) and of the writes (`write.ts`), asked again
 * there, not only the route's.
 *
 * Each `handle` parses the params, the query and the body with the schemas
 * of `schemas.ts` (a bad one throws the Zod error, which the error handler
 * answers with 400 `INVALID_INPUT` before the module runs), calls the module
 * and builds the answer with the `to*` builder. A route that writes is given
 * the request's `Idempotency-Key`, which the idempotency guard has checked.
 */
import { AGENDA_MINIMUM, type AgendaCaller } from "./policy.js";
import {
  agendaAppointmentCreateSchema,
  agendaAppointmentParamsSchema,
  agendaAvailabilityQuerySchema,
  agendaCancelSchema,
  agendaListQuerySchema,
  agendaNoFieldSchema,
  agendaRescheduleSchema,
  agendaSummaryQuerySchema,
  toAgendaAppointment,
  toAgendaAppointmentList,
  toAgendaAppointmentRead,
  toAgendaAvailability,
  toAgendaOptions,
  toAgendaSummary,
} from "./schemas.js";
import { listAppointments, readAppointment, summarizeAppointments } from "./service.js";
import {
  bookAppointment,
  cancelAppointment,
  confirmAppointment,
  readAvailability,
  readOptions,
  rescheduleAppointment,
} from "./write.js";

export interface AgendaRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  /** The request's `Idempotency-Key`, on a route that writes. */
  idempotencyKey: string | undefined;
  caller: AgendaCaller;
}

export interface AgendaRoute {
  method: "GET" | "POST";
  /** After `/agenda`, with Fastify params: `/appointments/:id`. */
  path: string;
  minimum: "professional_viewer" | "operator";
  /** A route that writes goes behind the idempotency guard as well. */
  write: boolean;
  handle(ctx: AgendaRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The module a login and a partner's person must have been given to reach these routes. */
export const AGENDA_MODULE = "agenda";

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

function created(body: unknown): { status: 201; body: unknown } {
  return { status: 201, body };
}

export const AGENDA_ROUTES: readonly AgendaRoute[] = Object.freeze([
  {
    method: "GET",
    path: "/appointments",
    minimum: AGENDA_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      // No page: a period is a week at most.
      const period = agendaListQuerySchema.parse(query ?? {});
      return ok(toAgendaAppointmentList(await listAppointments(organizationId, period, caller)));
    },
  },
  {
    method: "GET",
    path: "/summary",
    minimum: AGENDA_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const period = agendaSummaryQuerySchema.parse(query ?? {});
      return ok(toAgendaSummary(await summarizeAppointments(organizationId, period, caller)));
    },
  },
  {
    method: "GET",
    path: "/appointments/:id",
    minimum: AGENDA_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const { id } = agendaAppointmentParamsSchema.parse(params);
      const read = await readAppointment(organizationId, id, caller);
      return ok(toAgendaAppointmentRead(read.appointment, read.replacedBy));
    },
  },
  {
    method: "GET",
    path: "/options",
    minimum: AGENDA_MINIMUM.options,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toAgendaOptions(await readOptions(organizationId, caller)));
    },
  },
  {
    method: "GET",
    path: "/availability",
    minimum: AGENDA_MINIMUM.availability,
    write: false,
    async handle({ organizationId, query, caller }) {
      const asked = agendaAvailabilityQuerySchema.parse(query ?? {});
      return ok(toAgendaAvailability(await readAvailability(organizationId, asked, caller)));
    },
  },
  {
    method: "POST",
    path: "/appointments",
    minimum: AGENDA_MINIMUM.book,
    write: true,
    async handle({ organizationId, body, idempotencyKey, caller }) {
      const booking = agendaAppointmentCreateSchema.parse(body);
      return created(
        toAgendaAppointment(await bookAppointment(organizationId, booking, idempotencyKey, caller)),
      );
    },
  },
  {
    method: "POST",
    path: "/appointments/:id/confirm",
    minimum: AGENDA_MINIMUM.confirm,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = agendaAppointmentParamsSchema.parse(params);
      // No field; the body may be absent.
      agendaNoFieldSchema.parse(body ?? {});
      return ok(toAgendaAppointment(await confirmAppointment(organizationId, id, caller)));
    },
  },
  {
    method: "POST",
    path: "/appointments/:id/cancel",
    minimum: AGENDA_MINIMUM.cancel,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = agendaAppointmentParamsSchema.parse(params);
      const cancellation = agendaCancelSchema.parse(body ?? {});
      return ok(
        toAgendaAppointment(await cancelAppointment(organizationId, id, cancellation, caller)),
      );
    },
  },
  {
    method: "POST",
    path: "/appointments/:id/reschedule",
    minimum: AGENDA_MINIMUM.reschedule,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = agendaAppointmentParamsSchema.parse(params);
      const slot = agendaRescheduleSchema.parse(body);
      const moved = await rescheduleAppointment(organizationId, id, slot, caller);
      // The new appointment, naming the one it took the place of.
      return ok(toAgendaAppointment(moved.appointment, moved.replaces));
    },
  },
]);
