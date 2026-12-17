/**
 * Staff routes of the FAQ starter sets, the platform's lists of ready
 * questions and answers.
 *
 *  - GET   /api/v1/staff/faq-starter-sets           any staff role
 *  - GET   /api/v1/staff/faq-starter-sets/:set_id   any staff role
 *  - POST  /api/v1/staff/faq-starter-sets           bevox_admin (201)
 *  - PATCH /api/v1/staff/faq-starter-sets/:set_id   bevox_admin
 *
 * A write carries `reason` next to the fields of its strict body (an unknown
 * field is 400), and its author is the staff member from the token, never
 * from the body. The two writes take the FAQ import's body limit (4 MiB),
 * so a set of 500 items at their limits fits. A `set_id` that is not a UUID
 * is 400; an unknown one, 404. No idempotency guard, as the other staff
 * routes.
 *
 * Every answer has a declared format (starter-sets.schemas.ts and the
 * `StaffFaqStarterSet*` components of openapi/bevox-backend-v1.yaml).
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { paginationSchema } from "@/modules/staff-ops/schemas.js";
import { STAFF_ROLES } from "@/plugins/staff-auth.js";

import { FAQ_IMPORT_BODY_LIMIT } from "./route-table.js";
import * as svc from "./starter-sets.js";
import {
  faqStarterSetCreateSchema,
  faqStarterSetListQuerySchema,
  faqStarterSetParamsSchema,
  faqStarterSetUpdateSchema,
} from "./starter-sets.schemas.js";

/** The body limit of the two writes: the FAQ import's (the server's default is 1 MiB). */
export const FAQ_STARTER_SET_BODY_LIMIT = FAQ_IMPORT_BODY_LIMIT;

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const anyStaff = { preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })] };
  const adminWrite = {
    preHandler: [app.requireStaff({ roles: ["bevox_admin"] })],
    bodyLimit: FAQ_STARTER_SET_BODY_LIMIT,
  };
  const B = "/api/v1/staff";

  app.get(`${B}/faq-starter-sets`, anyStaff, async (req, reply) => {
    const q = faqStarterSetListQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    return reply.send(await svc.listStarterSets(q, page, perPage));
  });

  app.get(`${B}/faq-starter-sets/:set_id`, anyStaff, async (req, reply) => {
    const { set_id } = faqStarterSetParamsSchema.parse(req.params);
    return reply.send(await svc.getStarterSet(set_id));
  });

  app.post(`${B}/faq-starter-sets`, adminWrite, async (req, reply) => {
    const body = faqStarterSetCreateSchema.parse(req.body);
    return reply.status(201).send(await svc.createStarterSet(body, req.staff!.staff_id));
  });

  app.patch(`${B}/faq-starter-sets/:set_id`, adminWrite, async (req, reply) => {
    const { set_id } = faqStarterSetParamsSchema.parse(req.params);
    const body = faqStarterSetUpdateSchema.parse(req.body);
    return reply.send(await svc.updateStarterSet(set_id, body, req.staff!.staff_id));
  });
};

export const staffFaqStarterSetRoutes = plugin;
