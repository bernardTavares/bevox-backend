/**
 * Organizations, for the staff (cross-organization).
 *
 *  - GET   /api/v1/staff/organizations                                 any staff role
 *  - GET   /api/v1/staff/organizations/:organization_id                any staff role
 *  - POST  /api/v1/staff/organizations                                 bevox_admin
 *  - PATCH /api/v1/staff/organizations/:organization_id                bevox_admin
 *  - POST  /api/v1/staff/organizations/:organization_id/suspend        bevox_admin, bevox_support
 *  - POST  /api/v1/staff/organizations/:organization_id/reactivate     bevox_admin, bevox_support
 *  - POST  /api/v1/staff/organizations/:organization_id/disable        bevox_admin
 *
 * The role guard is the first gate. Then the path, the query and the body are
 * parsed (invalid: 400), and the service decides (`staff.ts`): where the rule
 * depends on the organization's state (support reactivates only what is
 * suspended), its refusal is the answer. No rule lives here.
 *
 * Every write takes a reason and its author from the staff token, never from
 * the body. These routes do not go through `requireOrganizationScope()`: staff
 * reads a disabled organization here.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { STAFF_ROLES } from "@/plugins/staff-auth.js";
import { paginationSchema } from "@/modules/staff-ops/schemas.js";

import { organizationIdParamSchema } from "./schemas.js";
import {
  changeStaffOrganizationStatus,
  createStaffOrganization,
  getStaffOrganization,
  listStaffOrganizations,
  patchStaffOrganization,
  staffAuthor,
} from "./staff.js";
import {
  staffOrganizationCreateSchema,
  staffOrganizationListQuerySchema,
  staffOrganizationPatchSchema,
  staffReasonSchema,
  toStaffOrganization,
  toStaffOrganizationPage,
} from "./staff.schemas.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const anyStaff = { preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })] };
  const operators = {
    preHandler: [app.requireStaff({ roles: ["bevox_admin", "bevox_support"] })],
  };
  const adminOnly = { preHandler: [app.requireStaff({ roles: ["bevox_admin"] })] };
  const B = "/api/v1/staff";

  app.get(`${B}/organizations`, anyStaff, async (req, reply) => {
    const filters = staffOrganizationListQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { rows, total } = await listStaffOrganizations(filters, page, perPage);
    return reply.send(toStaffOrganizationPage(rows, page, perPage, total));
  });

  app.get(`${B}/organizations/:organization_id`, anyStaff, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.send(toStaffOrganization(await getStaffOrganization(organization_id)));
  });

  app.post(`${B}/organizations`, adminOnly, async (req, reply) => {
    const body = staffOrganizationCreateSchema.parse(req.body);
    const { organization, created } = await createStaffOrganization(body, staffAuthor(req.staff));
    return reply.code(created ? 201 : 200).send(toStaffOrganization(organization));
  });

  app.patch(`${B}/organizations/:organization_id`, adminOnly, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const body = staffOrganizationPatchSchema.parse(req.body);
    const organization = await patchStaffOrganization(
      organization_id,
      body,
      staffAuthor(req.staff),
    );
    return reply.send(toStaffOrganization(organization));
  });

  app.post(`${B}/organizations/:organization_id/suspend`, operators, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const organization = await changeStaffOrganizationStatus(
      organization_id,
      "suspended",
      reason,
      staffAuthor(req.staff),
    );
    return reply.send(toStaffOrganization(organization));
  });

  app.post(`${B}/organizations/:organization_id/reactivate`, operators, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const organization = await changeStaffOrganizationStatus(
      organization_id,
      "active",
      reason,
      staffAuthor(req.staff),
    );
    return reply.send(toStaffOrganization(organization));
  });

  app.post(`${B}/organizations/:organization_id/disable`, adminOnly, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const organization = await changeStaffOrganizationStatus(
      organization_id,
      "disabled",
      reason,
      staffAuthor(req.staff),
    );
    return reply.send(toStaffOrganization(organization));
  });
};

export const staffOrganizationsRoutes = plugin;
