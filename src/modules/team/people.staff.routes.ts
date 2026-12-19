/**
 * The staff's search for a person, across the organizations: a platform
 * route, outside the two mounts of an organization's team.
 *
 *  - GET /api/v1/staff/people?email=…   any staff role
 *  - GET /api/v1/staff/people?person_id=…
 *
 * Exactly one of `email` (an exact address, matched ignoring case) and
 * `person_id`; another parameter, both or none is 400. No partial search.
 * Answers the person and its memberships in every organization
 * (`StaffPerson`, `people.staff.schemas.ts`); 404 when no person matches. It
 * writes nothing, no audit event either.
 *
 * **The e-mail searched is never logged.** It travels in the query string,
 * and the framework's request log lines carry the request's URL: this route
 * serializes its request without the query string (`logSerializers`), and
 * neither the route nor the service logs. The 404 does not carry it either.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { STAFF_ROLES } from "@/plugins/staff-auth.js";

import { staffPersonQuerySchema, toStaffPerson } from "./people.staff.schemas.js";
import { searchPerson } from "./service.js";

export const STAFF_PEOPLE_PATH = "/api/v1/staff/people";

/** The request as this route's log lines show it: the path, never the query string. */
export function requestWithoutQuery(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: (req.url ?? "").split("?")[0],
    host: req.host,
    remoteAddress: req.ip,
  };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get(
    "/api/v1/staff/people",
    {
      preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })],
      logSerializers: { req: requestWithoutQuery },
    },
    async (req, reply) => {
      const query = staffPersonQuerySchema.parse(req.query ?? {});
      const view = await searchPerson(
        query.email !== undefined ? { email: query.email } : { personId: query.person_id! },
      );
      return reply.send(toStaffPerson(view));
    },
  );
};

export const staffPeopleRoutes = plugin;
