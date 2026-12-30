/**
 * The calendar routes from before the agenda's own, under
 * `/api/v1/organizations/:organization_id`. They keep their paths, bodies and
 * answers; the screens use the routes of the agenda, where the server
 * chooses the calendar.
 *
 * | Method and path                                      | Minimum  | Answer                     |
 * |------------------------------------------------------|----------|----------------------------|
 * | GET   /calendars                                     | operator | 200 `{ data }`             |
 * | POST  /calendars                                     | admin    | 201 `{ calendar }`         |
 * | POST  /professionals/:professionalId/schedule-overrides | admin | 201 `{ schedule_override }`|
 * | GET   /calendars/:id/availability                    | operator | 200 `{ days }`             |
 * | POST  /calendars/:id/appointments                    | operator | 201 `{ appointment_id }`   |
 * | PATCH /appointments/:id                              | operator | 200 `{ appointment_id }`   |
 * | POST  /appointments/:id/cancel                       | operator | 200 `{ ok, status }`       |
 * | POST  /appointments/:id/confirm                      | operator | 200 `{ ok, status }`       |
 * | POST  /appointments/:id/complete                     | operator | 200 `{ ok, status }`       |
 * | POST  /appointments/:id/no-show                      | operator | 200 `{ ok, status }`       |
 *
 * Who may call: a Bevox login only (a partner key and an embed access token
 * get the login's 401), with the module `agenda` in its effective access and
 * the route's minimum role. Guards, in this order, as the team's:
 * `requireOrganizationActor({ loginOnly: true })`, `requireOrganizationScope()`
 * (a disabled organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "agenda" })` and, on writes,
 * `requireIdempotency()`. A member with the role `professional_viewer`
 * reaches none of them. Every refusal of a guard comes before the route reads
 * its params, its query or its body.
 *
 * The rules are not here: the statuses, the lock of a reschedule and the
 * customer's organization are the booking's (`booking.ts`), the same for
 * every caller. Each `handle` parses with the schemas (a bad request throws
 * the Zod error the error handler answers with 400), calls the module and
 * builds its answer field by field. Every write names its author, the login's
 * membership, so the booking records the event in the write's transaction.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { getOrganization } from "@/modules/organizations/repository.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  availabilityQuery,
  calIdParam,
  calendarBody,
  cancelBody,
  createAppointmentBody,
  profParam,
  rescheduleBody,
  scheduleOverrideBody,
} from "./schemas.js";
import * as repo from "./repository.js";
import { getAvailableSlots } from "./availability.js";
import {
  createAppointment,
  rescheduleAppointment,
  rescheduleRefusal,
  transitionAppointment,
} from "./booking.js";

/** The module a login must have been given to reach these routes. */
export const CALENDAR_MODULE = "agenda";

export interface CalendarRouteContext {
  /** Set by the scope guard: the organization of the path. */
  organizationId: string;
  params: unknown;
  query: unknown;
  body: unknown;
  /** The request's `Idempotency-Key`, on a write. */
  idempotencyKey: string | undefined;
  /** Who writes: the login's membership. */
  author: AuditAuthor;
}

export interface CalendarRoute {
  method: "GET" | "POST" | "PATCH";
  /** After the organization's prefix, with Fastify params. */
  path: string;
  minimum: "operator" | "admin";
  write: boolean;
  handle(ctx: CalendarRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The four changes of status: the last piece of the path and the status it asks for. */
const TRANSITIONS = [
  ["cancel", "cancelled"],
  ["confirm", "confirmed"],
  ["complete", "completed"],
  ["no-show", "no_show"],
] as const;

/** The day after `date` (`YYYY-MM-DD`), computed in UTC so no offset can stop the walk. */
function nextDay(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

export const CALENDAR_ROUTES: readonly CalendarRoute[] = [
  {
    method: "GET",
    path: "/calendars",
    minimum: "operator",
    write: false,
    async handle({ organizationId }) {
      const rows = (await repo.listCalendars(organizationId)) as Array<Record<string, unknown>>;
      return {
        status: 200,
        body: {
          data: rows.map((row) => ({
            id: row["id"],
            name: row["name"],
            timezone: row["timezone"],
            is_active: row["is_active"],
            created_at: row["created_at"],
          })),
        },
      };
    },
  },
  {
    method: "POST",
    path: "/calendars",
    minimum: "admin",
    write: true,
    async handle({ organizationId, body }) {
      const b = calendarBody.parse(body);
      // A calendar made without a time zone takes the organization's: no
      // value is assumed for a business that never said where it is.
      let timezone = b.timezone;
      if (timezone === undefined) {
        const organization = await getOrganization(organizationId);
        if (!organization) throw errors.notFound("Organization", organizationId);
        timezone = organization.timezone;
      }
      const calendar = await repo.createCalendar(organizationId, b.name, timezone);
      if (!calendar) throw errors.internal("calendar: the calendar just created was not found");
      return {
        status: 201,
        body: {
          calendar: {
            id: calendar.id,
            timezone: calendar.timezone,
            name: calendar.name,
            is_active: calendar.is_active,
          },
        },
      };
    },
  },
  {
    method: "POST",
    path: "/professionals/:professionalId/schedule-overrides",
    minimum: "admin",
    write: true,
    async handle({ organizationId, params, body }) {
      const { professionalId } = profParam.parse(params);
      const b = scheduleOverrideBody.parse(body);
      const out = await repo.createScheduleOverride(organizationId, professionalId, b);
      return { status: 201, body: { schedule_override: { id: out.id } } };
    },
  },
  {
    method: "GET",
    path: "/calendars/:id/availability",
    minimum: "operator",
    write: false,
    async handle({ organizationId, params, query }) {
      const { id } = calIdParam.parse(params);
      const q = availabilityQuery.parse(query);
      const days: unknown[] = [];
      for (let date = q.date_from; date <= q.date_to; date = nextDay(date)) {
        days.push(
          await getAvailableSlots({
            organizationId,
            calendarId: id,
            serviceId: q.service_id,
            date,
          }),
        );
      }
      return { status: 200, body: { days } };
    },
  },
  {
    method: "POST",
    path: "/calendars/:id/appointments",
    minimum: "operator",
    write: true,
    async handle({ organizationId, params, body, idempotencyKey, author }) {
      const { id } = calIdParam.parse(params);
      const b = createAppointmentBody.parse(body);
      const r = await createAppointment({
        organizationId,
        calendarId: id,
        serviceId: b.service_id,
        professionalId: b.professional_id ?? null,
        customerId: b.customer_id ?? null,
        customerName: b.customer_name ?? null,
        customerPhone: b.customer_phone ?? null,
        customerEmail: b.customer_email ?? null,
        customerPackageId: b.customer_package_id ?? null,
        date: b.date,
        startTime: b.start_time,
        source: "manual",
        idempotencyKey,
        metadata: b.metadata ?? null,
        author,
      });
      if (r.status === "slot_conflict") {
        throw errors.conflict("slot_conflict", {
          // Somebody took it, or nobody offers it; the message stays the old one.
          reason: r.reason ?? "slot_conflict",
          hint: "request a new suggestion / pick another slot",
        });
      }
      return { status: 201, body: { appointment_id: r.appointment_id } };
    },
  },
  {
    method: "PATCH",
    path: "/appointments/:id",
    minimum: "operator",
    write: true,
    async handle({ organizationId, params, body, author }) {
      const { id } = calIdParam.parse(params);
      const b = rescheduleBody.parse(body);
      const r = await rescheduleAppointment(organizationId, id, b, undefined, { author });
      const refusal = rescheduleRefusal(id, r);
      if (refusal) throw refusal;
      return { status: 200, body: { appointment_id: r.appointment_id } };
    },
  },
  ...TRANSITIONS.map(
    ([verb, status]): CalendarRoute => ({
      method: "POST",
      path: `/appointments/:id/${verb}`,
      minimum: "operator",
      write: true,
      async handle({ organizationId, params, body, author }) {
        const { id } = calIdParam.parse(params);
        const reason =
          status === "cancelled" ? (cancelBody.parse(body ?? {}).reason ?? null) : null;
        const r = await transitionAppointment(organizationId, id, status, reason, { author });
        return { status: 200, body: { ok: r.ok, status: r.status } };
      },
    }),
  ),
];

function organizationIdOf(req: FastifyRequest): string {
  // Set by the scope guard, equal to the path's organization.
  if (!req.organizationId) throw errors.unauthenticated("No authenticated organization principal");
  return req.organizationId;
}

/** The author of a write: the login's membership, as the actor guard left it. */
function authorOf(req: FastifyRequest): AuditAuthor {
  const actor = req.orgActor;
  if (!actor || actor.kind !== "bevox_user" || !actor.actor_id) {
    throw errors.internal("calendar: a login without its membership");
  }
  return { kind: "user", userId: actor.actor_id };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const actor = app.requireOrganizationActor({ loginOnly: true });
  const scope = app.requireOrganizationScope();
  const idempotency = app.requireIdempotency();
  const B = "/api/v1/organizations/:organization_id";

  for (const route of CALENDAR_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: CALENDAR_MODULE });
    app.route({
      method: route.method,
      url: `${B}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const key = req.headers["idempotency-key"];
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params,
          query: req.query,
          body: req.body,
          idempotencyKey: Array.isArray(key) ? key[0] : key,
          author: authorOf(req),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const calendarRoutes = plugin;
