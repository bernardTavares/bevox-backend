/**
 * The services' routes of an organization: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/services`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order, as the FAQ's
 * and the team's: `requireOrganizationActor()`, `requireOrganizationScope()`
 * (a disabled organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "services" })` with the route's
 * minimum, and on writes `requireIdempotency()` (the `Idempotency-Key` header
 * is required on a POST and a PATCH; the guard asks nothing of a DELETE,
 * which deactivates and may be repeated).
 *
 * The role guard runs before the idempotency guard and before the handler: a
 * caller its role or its modules refuse gets the 403 before a body is
 * checked, a service is read or a stored answer is given back.
 *
 * The caller the service receives:
 *
 * | Actor          | Author                                   | Reaches a minimum |
 * |----------------|------------------------------------------|-------------------|
 * | partner        | partner, with its key's prefix           | every one         |
 * | partner_person | partner_person (the person's `actor_id`) | by its role       |
 * | bevox_user     | user (the login's membership id)         | by its role       |
 *
 * The role is the one the role guard established (`req.orgRole`), never the
 * token's.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { OrgActor } from "@/plugins/organization-actor.js";
import { type OrganizationRole, roleAtLeast } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import type { ServicesCaller } from "./policy.js";
import { SERVICE_ROUTES, SERVICES_MODULE } from "./route-table.js";

export const SERVICES_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/services";

/** The caller of a route, from what the actor and role guards set. */
export function organizationServicesCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
): ServicesCaller {
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The role the guard established; a partner has none, and reaches every minimum.
  const byRole = (minimum: "operator" | "admin") =>
    role !== "partner" && roleAtLeast(role, minimum);

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("services: a partner caller without its partner or key prefix");
      }
      return {
        author: {
          kind: "partner",
          partnerId: actor.partner_id,
          credentialPrefix: actor.credential_prefix,
        },
        atLeast: () => true,
      };

    case "partner_person":
      if (!actor.partner_id || !actor.actor_id) {
        throw errors.internal("services: a partner's person without its partner or id");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: byRole,
      };

    case "bevox_user":
      if (!actor.actor_id) throw errors.internal("services: a login without its membership");
      return { author: { kind: "user", userId: actor.actor_id }, atLeast: byRole };
  }
}

function organizationIdOf(req: FastifyRequest): string {
  // Set by the scope guard, equal to the path's organization.
  if (!req.organizationId) throw errors.unauthenticated("No authenticated organization principal");
  return req.organizationId;
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const actor = app.requireOrganizationActor();
  const scope = app.requireOrganizationScope();
  const idempotency = app.requireIdempotency();

  for (const route of SERVICE_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: SERVICES_MODULE });
    app.route({
      method: route.method,
      url: `${SERVICES_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          caller: organizationServicesCaller(req.orgActor, req.orgRole),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const servicesRoutes = plugin;
