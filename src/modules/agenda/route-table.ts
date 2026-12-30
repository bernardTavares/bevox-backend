/**
 * Every route of an organization's agenda, once. The table is mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/agenda`, which
 * adds the guards and builds the caller.
 *
 * | Method and path        | Minimum             | Answer                                     |
 * |------------------------|---------------------|--------------------------------------------|
 * | GET /appointments      | professional_viewer | 200 the appointments of a period, by start |
 * | GET /summary           | professional_viewer | 200 how many each day of a period has      |
 * | GET /appointments/:id  | professional_viewer | 200 the appointment                        |
 *
 * Every route belongs to the module `agenda`: a Bevox login and a partner's
 * person reach it only with that module in their effective access (the role
 * guard). The minimum of each route comes from the rules (`AGENDA_MINIMUM`,
 * `policy.ts`). A caller below `operator` reads only its own professional's
 * appointments, without a customer's contact: that is the service's rule
 * (`service.ts`), not the route's.
 *
 * Each `handle` parses the params and the query with the schemas of
 * `schemas.ts` (a bad one throws the Zod error, which the error handler
 * answers with 400 `INVALID_INPUT` before the service runs), calls the
 * service and builds the answer with the `to*` builder.
 */
import { AGENDA_MINIMUM, type AgendaCaller } from "./policy.js";
import {
  agendaAppointmentParamsSchema,
  agendaListQuerySchema,
  agendaSummaryQuerySchema,
  toAgendaAppointment,
  toAgendaAppointmentList,
  toAgendaSummary,
} from "./schemas.js";
import { getAppointment, listAppointments, summarizeAppointments } from "./service.js";

export interface AgendaRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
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
      return ok(toAgendaAppointment(await getAppointment(organizationId, id, caller)));
    },
  },
]);
