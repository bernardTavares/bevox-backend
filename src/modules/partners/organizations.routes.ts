/**
 * The partner's own organizations, called by a partner's server with its
 * partner key.
 *
 *  - POST /api/v1/partner/organizations                                  create (201) or the existing one (200)
 *  - GET  /api/v1/partner/organizations                                  list, paged
 *  - GET  /api/v1/partner/organizations/:organization_id                 read, disabled included
 *  - POST /api/v1/partner/organizations/:organization_id/suspend         suspend
 *  - POST /api/v1/partner/organizations/:organization_id/reactivate      reactivate
 *
 * Guards, in this order, on every route:
 *   1. at most PARTNER_IP_RATE_LIMIT_PER_MINUTE requests per minute per
 *      network address, before the key is checked, to slow down guessing;
 *   2. the partner key (`app.requirePartner()`);
 *   3. at most PARTNER_RATE_LIMIT_PER_MINUTE requests per minute per key.
 * Then the path, the query and the body are parsed (invalid: 400), and the
 * service decides (`organizations.ts`). No rule lives here.
 *
 * These routes do not depend on the embedded access being configured, and
 * they do not go through `requireOrganizationScope()`: the partner reads a
 * disabled organization of its own here, and a status change follows
 * `changeOrganizationStatus`.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { organizationIdParamSchema } from "@/modules/organizations/schemas.js";
import { paginationSchema } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import {
  changeOwnOrganizationStatus,
  createOwnOrganization,
  getOwnOrganization,
  listOwnOrganizations,
  type PartnerCaller,
} from "./organizations.js";
import {
  organizationStatusChangeSchema,
  partnerOrganizationCreateSchema,
  partnerOrganizationListQuerySchema,
  toPartnerOrganization,
  toPartnerOrganizationCreated,
  toPartnerOrganizationPage,
} from "./organizations.schemas.js";
import { partnerRateLimits } from "./rate-limits.js";

const BASE = "/api/v1/partner/organizations";

/** The partner the key belongs to; set by `requirePartner()`. */
function callerOf(req: FastifyRequest): PartnerCaller {
  if (!req.partner) throw errors.internal("partner route without the partner key");
  return req.partner;
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const { perAddress, perCredential } = partnerRateLimits(app);
  const guard = { preHandler: [perAddress, app.requirePartner(), perCredential] };

  app.post(BASE, guard, async (req, reply) => {
    const partner = callerOf(req);
    const body = partnerOrganizationCreateSchema.parse(req.body);
    const { organization, created } = await createOwnOrganization(partner, body);
    return reply
      .code(created ? 201 : 200)
      .send(toPartnerOrganizationCreated(organization, created));
  });

  app.get(BASE, guard, async (req, reply) => {
    const partner = callerOf(req);
    const filters = partnerOrganizationListQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { rows, total } = await listOwnOrganizations(partner.id, filters, page, perPage);
    return reply.send(toPartnerOrganizationPage(rows, page, perPage, total));
  });

  app.get(`${BASE}/:organization_id`, guard, async (req, reply) => {
    const partner = callerOf(req);
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.send(toPartnerOrganization(await getOwnOrganization(partner.id, organization_id)));
  });

  for (const [action, target] of [
    ["suspend", "suspended"],
    ["reactivate", "active"],
  ] as const) {
    app.post(`${BASE}/:organization_id/${action}`, guard, async (req, reply) => {
      const partner = callerOf(req);
      const { organization_id } = organizationIdParamSchema.parse(req.params);
      const { reason } = organizationStatusChangeSchema.parse(req.body);
      const organization = await changeOwnOrganizationStatus(
        partner,
        organization_id,
        target,
        reason,
      );
      return reply.send(toPartnerOrganization(organization));
    });
  }
};

export const partnerOrganizationsRoutes = plugin;
