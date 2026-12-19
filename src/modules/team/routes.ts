/**
 * The team routes of an organization: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/team`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order, as the FAQ's:
 * `requireOrganizationActor()`, `requireOrganizationScope()` (a disabled
 * organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "team" })` with the route's
 * minimum (`module: null` for `me`, which belongs to no module), and on
 * writes `requireIdempotency()` (the `Idempotency-Key` header is required).
 *
 * The caller the service receives:
 *
 * | Actor          | Rules' actor                                  | Author                     |
 * |----------------|-----------------------------------------------|----------------------------|
 * | partner        | `partner` (may do what the rules let it)      | partner, its key's prefix  |
 * | partner_person | member: the guard's role, its membership      | partner_person             |
 * | bevox_user     | member: the guard's role, its membership      | user (the membership id)   |
 *
 * `me` reads the caller's own membership: a login's, or a partner's person's
 * with what the partner asked for it; a partner key has none (403).
 *
 * Staff never comes through here: `staff.routes.ts` mounts the same table
 * for it.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { isOrganizationRole } from "@/shared/organization-roles.js";
import { errors } from "@/shared/errors.js";

import { TEAM_MODULE, TEAM_ROUTES } from "./route-table.js";
import type { TeamCaller, TeamSelf } from "./service.js";

export const TEAM_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/team";

/** The caller of an organization route, and its own membership, from what the guards set. */
export function organizationTeamCaller(req: FastifyRequest): {
  caller: TeamCaller;
  self: TeamSelf | null;
} {
  const actor = req.orgActor;
  const role = req.orgRole;
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("team: a partner caller without its partner or key prefix");
      }
      return {
        caller: {
          actor: { kind: "partner" },
          author: {
            kind: "partner",
            partnerId: actor.partner_id,
            credentialPrefix: actor.credential_prefix,
          },
          reason: null,
        },
        self: null,
      };

    case "partner_person": {
      const kept = req.partnerPersonAccess;
      if (
        !actor.partner_id ||
        !actor.actor_id ||
        role === "partner" ||
        !kept ||
        kept.organization_id !== actor.organization_id ||
        !isOrganizationRole(actor.role)
      ) {
        throw errors.internal("team: a partner's person without its partner, id or membership");
      }
      const membershipId = kept.access.membership_id;
      return {
        caller: {
          actor: { kind: "member", role, membershipId },
          author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
          reason: null,
        },
        self: {
          membershipId,
          partnerRequest: { role: actor.role, modules: actor.modules ?? [] },
        },
      };
    }

    case "bevox_user": {
      if (!actor.actor_id || role === "partner") {
        throw errors.internal("team: a login without its membership");
      }
      return {
        caller: {
          actor: { kind: "member", role, membershipId: actor.actor_id },
          author: { kind: "user", userId: actor.actor_id },
          reason: null,
        },
        self: { membershipId: actor.actor_id, partnerRequest: null },
      };
    }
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

  for (const route of TEAM_ROUTES) {
    const role = app.requireOrganizationRole({
      minimum: route.minimum,
      module: route.skipModule ? null : TEAM_MODULE,
    });
    app.route({
      method: route.method,
      url: `${TEAM_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const { caller, self } = organizationTeamCaller(req);
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          caller,
          self,
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const teamRoutes = plugin;
