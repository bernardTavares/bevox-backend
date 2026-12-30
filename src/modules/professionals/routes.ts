/**
 * The professionals routes of an organization: every route of the table
 * (`route-table.ts`) under
 * `/api/v1/organizations/:organization_id/professionals`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order, as the team's
 * and the FAQ's: `requireOrganizationActor()`, `requireOrganizationScope()`
 * (a disabled organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "professionals" })` with the
 * route's minimum, and on writes `requireIdempotency()` (the
 * `Idempotency-Key` header is required on a POST and a PATCH). A caller the
 * role guard refuses never reaches a handler: nothing is parsed, read or
 * written for it.
 *
 * The caller the service receives:
 *
 * | Actor          | Author                                   | Reaches a minimum |
 * |----------------|------------------------------------------|-------------------|
 * | partner        | partner, with its key's prefix           | every one         |
 * | partner_person | partner_person (the person's `actor_id`) | by `req.orgRole`  |
 * | bevox_user     | user (its membership's id)               | by `req.orgRole`  |
 *
 * The role is the one the guard established from what is stored, never the
 * one a token claims.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { OrgActor } from "@/plugins/organization-actor.js";
import { roleAtLeast, type OrganizationRole } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import { PROFESSIONALS_MODULE, type ProfessionalsCaller } from "./policy.js";
import { PROFESSIONALS_ROUTES } from "./route-table.js";

export const PROFESSIONALS_ORGANIZATION_PREFIX =
  "/api/v1/organizations/:organization_id/professionals";

/** The caller of an organization route, from what the actor and role guards set. */
export function organizationProfessionalsCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
): ProfessionalsCaller {
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The role the guard established; a partner has none, and reaches every minimum.
  const byRole = (minimum: "operator" | "admin") =>
    role !== "partner" && roleAtLeast(role, minimum);

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("professionals: a partner caller without its partner or key prefix");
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
        throw errors.internal("professionals: a partner's person without its partner or id");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: byRole,
      };

    case "bevox_user":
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

  for (const route of PROFESSIONALS_ROUTES) {
    const role = app.requireOrganizationRole({
      minimum: route.minimum,
      module: PROFESSIONALS_MODULE,
    });
    app.route({
      method: route.method,
      url: `${PROFESSIONALS_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          caller: organizationProfessionalsCaller(req.orgActor, req.orgRole),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const professionalsRoutes = plugin;
