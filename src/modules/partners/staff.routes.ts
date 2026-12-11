/**
 * Partners, for the staff.
 *
 *  - GET   /api/v1/staff/partners                                                    any staff role
 *  - GET   /api/v1/staff/partners/:partner_id                                        any staff role
 *  - GET   /api/v1/staff/partners/:partner_id/changes                                any staff role
 *  - POST  /api/v1/staff/partners                                                    bevox_admin
 *  - PATCH /api/v1/staff/partners/:partner_id                                        bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/disable                                bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/enable                                 bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/credentials                            bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/credentials/:credential_id/revoke      bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/origins                                bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/origins/:origin_id/remove              bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/organizations/:organization_id/link    bevox_admin
 *  - POST  /api/v1/staff/partners/:partner_id/organizations/:organization_id/unlink  bevox_admin
 *
 * The role guard is the first gate. Then the path, the query and the body are
 * parsed (invalid: 400), and the service decides (`staff.ts`, `service.ts`).
 * Every write takes a reason, recorded in the partner's history, and its
 * author from the staff token, never from the body.
 *
 * `POST .../credentials` is the one answer of the backend that carries a
 * partner key, with `cache-control: no-store`. Nothing here logs a key.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { staffAuthor } from "@/modules/organizations/staff.js";
import { staffReasonSchema, toStaffOrganization } from "@/modules/organizations/staff.schemas.js";
import { paginationSchema } from "@/modules/staff-ops/schemas.js";
import { STAFF_ROLES } from "@/plugins/staff-auth.js";

import {
  addStaffOrigin,
  createStaffPartner,
  describeStaffPartner,
  issueStaffCredential,
  linkStaffOrganization,
  listStaffPartnerChanges,
  listStaffPartners,
  removeStaffOrigin,
  revokeStaffCredential,
  setStaffPartnerStatus,
  unlinkStaffOrganization,
  updateStaffPartner,
} from "./staff.js";
import {
  partnerCredentialParamSchema,
  partnerIdParamSchema,
  partnerOrganizationParamSchema,
  partnerOriginParamSchema,
  staffPartnerCreateSchema,
  staffPartnerCredentialIssueSchema,
  staffPartnerLinkSchema,
  staffPartnerListQuerySchema,
  staffPartnerOriginAddSchema,
  staffPartnerPatchSchema,
  toStaffPartner,
  toStaffPartnerChangePage,
  toStaffPartnerCredential,
  toStaffPartnerCredentialIssued,
  toStaffPartnerDetail,
  toStaffPartnerOrigin,
  toStaffPartnerPage,
} from "./staff.schemas.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const anyStaff = { preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })] };
  const adminOnly = { preHandler: [app.requireStaff({ roles: ["bevox_admin"] })] };
  const B = "/api/v1/staff";

  // ----- Reads -----

  app.get(`${B}/partners`, anyStaff, async (req, reply) => {
    const filters = staffPartnerListQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { rows, total } = await listStaffPartners(filters, page, perPage);
    return reply.send(toStaffPartnerPage(rows, page, perPage, total));
  });

  app.get(`${B}/partners/:partner_id`, anyStaff, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    return reply.send(toStaffPartnerDetail(await describeStaffPartner(partner_id)));
  });

  app.get(`${B}/partners/:partner_id/changes`, anyStaff, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { rows, total } = await listStaffPartnerChanges(partner_id, page, perPage);
    return reply.send(toStaffPartnerChangePage(rows, page, perPage, total));
  });

  // ----- The partner -----

  app.post(`${B}/partners`, adminOnly, async (req, reply) => {
    const { name, reason } = staffPartnerCreateSchema.parse(req.body);
    const partner = await createStaffPartner(name, staffAuthor(req.staff), reason);
    return reply.code(201).send(toStaffPartner(partner));
  });

  app.patch(`${B}/partners/:partner_id`, adminOnly, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { reason, ...changes } = staffPartnerPatchSchema.parse(req.body);
    const partner = await updateStaffPartner(partner_id, changes, staffAuthor(req.staff), reason);
    return reply.send(toStaffPartner(partner));
  });

  app.post(`${B}/partners/:partner_id/disable`, adminOnly, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const partner = await setStaffPartnerStatus(
      partner_id,
      "disabled",
      staffAuthor(req.staff),
      reason,
    );
    return reply.send(toStaffPartner(partner));
  });

  app.post(`${B}/partners/:partner_id/enable`, adminOnly, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const partner = await setStaffPartnerStatus(
      partner_id,
      "active",
      staffAuthor(req.staff),
      reason,
    );
    return reply.send(toStaffPartner(partner));
  });

  // ----- Keys -----

  app.post(`${B}/partners/:partner_id/credentials`, adminOnly, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { label, reason } = staffPartnerCredentialIssueSchema.parse(req.body);
    const issued = await issueStaffCredential(partner_id, label, staffAuthor(req.staff), reason);
    return reply
      .code(201)
      .header("cache-control", "no-store")
      .send(toStaffPartnerCredentialIssued(issued));
  });

  app.post(
    `${B}/partners/:partner_id/credentials/:credential_id/revoke`,
    adminOnly,
    async (req, reply) => {
      const { partner_id, credential_id } = partnerCredentialParamSchema.parse(req.params);
      const { reason } = staffReasonSchema.parse(req.body);
      const credential = await revokeStaffCredential(
        partner_id,
        credential_id,
        staffAuthor(req.staff),
        reason,
      );
      return reply.send(toStaffPartnerCredential(credential));
    },
  );

  // ----- Origins -----

  app.post(`${B}/partners/:partner_id/origins`, adminOnly, async (req, reply) => {
    const { partner_id } = partnerIdParamSchema.parse(req.params);
    const { origin, reason } = staffPartnerOriginAddSchema.parse(req.body);
    const added = await addStaffOrigin(partner_id, origin, staffAuthor(req.staff), reason);
    return reply.code(201).send(toStaffPartnerOrigin(added));
  });

  app.post(`${B}/partners/:partner_id/origins/:origin_id/remove`, adminOnly, async (req, reply) => {
    const { partner_id, origin_id } = partnerOriginParamSchema.parse(req.params);
    const { reason } = staffReasonSchema.parse(req.body);
    const removed = await removeStaffOrigin(partner_id, origin_id, staffAuthor(req.staff), reason);
    return reply.send(toStaffPartnerOrigin(removed));
  });

  // ----- Organizations -----

  app.post(
    `${B}/partners/:partner_id/organizations/:organization_id/link`,
    adminOnly,
    async (req, reply) => {
      const { partner_id, organization_id } = partnerOrganizationParamSchema.parse(req.params);
      const { external_id, reason } = staffPartnerLinkSchema.parse(req.body);
      const organization = await linkStaffOrganization(
        partner_id,
        organization_id,
        external_id,
        staffAuthor(req.staff),
        reason,
      );
      return reply.send(toStaffOrganization(organization));
    },
  );

  app.post(
    `${B}/partners/:partner_id/organizations/:organization_id/unlink`,
    adminOnly,
    async (req, reply) => {
      const { partner_id, organization_id } = partnerOrganizationParamSchema.parse(req.params);
      const { reason } = staffReasonSchema.parse(req.body);
      const organization = await unlinkStaffOrganization(
        partner_id,
        organization_id,
        staffAuthor(req.staff),
        reason,
      );
      return reply.send(toStaffOrganization(organization));
    },
  );
};

export const staffPartnersRoutes = plugin;
