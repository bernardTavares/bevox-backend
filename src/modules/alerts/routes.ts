/**
 * Staff routes of the platform alerts.
 *
 *  - GET  /api/v1/staff/alerts                 any staff role
 *  - GET  /api/v1/staff/alert-rules            any staff role
 *  - PATCH /api/v1/staff/alert-rules/:id       bevox_admin
 *  - POST /api/v1/staff/alert-rules/:id/test   bevox_admin
 *
 * Every answer has a declared format (schemas.ts and the `StaffAlert*`
 * components of openapi/bevox-backend-v1.yaml).
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { idParam, actionBodySchema, paginationSchema } from "@/modules/staff-ops/schemas.js";
import { STAFF_ROLES } from "@/plugins/staff-auth.js";

import { alertListQuerySchema, alertRuleUpdateBodySchema } from "./schemas.js";
import * as svc from "./service.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const anyStaff = { preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })] };
  const adminOnly = { preHandler: [app.requireStaff({ roles: ["bevox_admin"] })] };
  const B = "/api/v1/staff";

  app.get(`${B}/alerts`, anyStaff, async (req, reply) => {
    const q = alertListQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    return reply.send(await svc.listAlerts(q, page, perPage));
  });

  app.get(`${B}/alert-rules`, anyStaff, async (_req, reply) => {
    return reply.send(await svc.listRules());
  });

  app.patch(`${B}/alert-rules/:id`, adminOnly, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = alertRuleUpdateBodySchema.parse(req.body);
    return reply.send(await svc.updateRule(id, body, req.staff!.staff_id));
  });

  app.post(`${B}/alert-rules/:id/test`, adminOnly, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { reason } = actionBodySchema.parse(req.body);
    return reply.send(await svc.sendTestNotice(id, reason, req.staff!.staff_id));
  });
};

export const alertRoutes = plugin;
