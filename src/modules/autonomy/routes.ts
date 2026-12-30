/**
 * The routes of how an organization's AI works: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/autonomy`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order, as the FAQ's
 * and the team's: `requireOrganizationActor()`, `requireOrganizationScope()`
 * (a disabled organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "autonomy" })` with the route's
 * minimum, and on the change `requireIdempotency()` (the `Idempotency-Key`
 * header is required).
 *
 * The role guard runs before the idempotency guard and before the handler: a
 * caller its role or its modules refuse gets the 403 before a body is
 * checked, the profile is read or made, or a stored answer is given back.
 *
 * **No address of these routes is logged with its query string**
 * (`requestWithoutQuery`). They read nothing from one, and a caller that
 * wrongly puts a reason there would have left a person's words in the log.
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
 * token's. No handler reads the login's id: the author of a login is its
 * membership.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { OrgActor } from "@/plugins/organization-actor.js";
import { type OrganizationRole, roleAtLeast } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import { AUTONOMY_MODULE, type AutonomyCaller } from "./policy.js";
import { AUTONOMY_ROUTES } from "./route-table.js";

export const AUTONOMY_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/autonomy";

/** The request as these routes' log lines show it: the path, never the query string. */
export function requestWithoutQuery(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: (req.url ?? "").split("?")[0],
    host: req.host,
    remoteAddress: req.ip,
  };
}

/** The caller of a route, from what the actor and role guards set. */
export function organizationAutonomyCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
): AutonomyCaller {
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The role the guard established; a partner has none, and reaches every minimum.
  const byRole = (minimum: "admin") => role !== "partner" && roleAtLeast(role, minimum);

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("autonomy: a partner caller without its partner or key prefix");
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
        throw errors.internal("autonomy: a partner's person without its partner or id");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: byRole,
      };

    case "bevox_user":
      if (!actor.actor_id) throw errors.internal("autonomy: a login without its membership");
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

  for (const route of AUTONOMY_ROUTES) {
    const role = app.requireOrganizationRole({
      minimum: route.minimum,
      module: AUTONOMY_MODULE,
    });
    app.route({
      method: route.method,
      url: `${AUTONOMY_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      logSerializers: { req: requestWithoutQuery },
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          body: req.body,
          caller: organizationAutonomyCaller(req.orgActor, req.orgRole),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const autonomyRoutes = plugin;
