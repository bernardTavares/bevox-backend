/**
 * The agenda's routes of an organization: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/agenda`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order, as the FAQ's
 * and the team's: `requireOrganizationActor()`, `requireOrganizationScope()`
 * (a disabled organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "agenda" })` with the route's
 * minimum, and on a route that writes `requireIdempotency()`.
 *
 * The role guard runs before the handler: a caller its modules refuse gets
 * the 403 before a period is checked or an appointment is read.
 *
 * The caller the service receives:
 *
 * | Actor          | Author                                   | Reaches                                |
 * |----------------|------------------------------------------|----------------------------------------|
 * | partner        | partner, with its key's prefix           | the whole agenda                       |
 * | partner_person | partner_person (the person's `actor_id`) | by its role, and its own membership    |
 * | bevox_user     | user (the login's membership id)         | by its role, and its own membership    |
 *
 * The role is the one the role guard established (`req.orgRole`), never the
 * token's: for a partner's person it is the stored role crossed with what the
 * partner asked, so a partner can only ask for less. The membership a
 * restricted caller is tied to is the caller's own in this organization: a
 * login's is the id the login guard read, a partner's person's the one its
 * `partner_people` row points at. Neither comes from the request.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { roleAtLeast } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import { type AgendaCaller, agendaReach } from "./policy.js";
import { AGENDA_MODULE, AGENDA_ROUTES } from "./route-table.js";

export const AGENDA_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/agenda";

/** The caller of a route, from what the actor and role guards set. */
export function organizationAgendaCaller(req: FastifyRequest): AgendaCaller {
  const actor = req.orgActor;
  const role = req.orgRole;
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix || role !== "partner") {
        throw errors.internal("agenda: a partner caller without its partner or key prefix");
      }
      return {
        author: {
          kind: "partner",
          partnerId: actor.partner_id,
          credentialPrefix: actor.credential_prefix,
        },
        atLeast: () => true,
        reach: agendaReach("partner", null),
      };

    case "partner_person": {
      const kept = req.partnerPersonAccess;
      if (
        !actor.partner_id ||
        !actor.actor_id ||
        role === "partner" ||
        !kept ||
        kept.organization_id !== actor.organization_id
      ) {
        throw errors.internal("agenda: a partner's person without its partner, id or membership");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: (minimum) => roleAtLeast(role, minimum),
        reach: agendaReach(role, kept.access.membership_id),
      };
    }

    case "bevox_user":
      if (!actor.actor_id || role === "partner") {
        throw errors.internal("agenda: a login without its membership");
      }
      return {
        author: { kind: "user", userId: actor.actor_id },
        atLeast: (minimum) => roleAtLeast(role, minimum),
        reach: agendaReach(role, actor.actor_id),
      };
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

  for (const route of AGENDA_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: AGENDA_MODULE });
    app.route({
      method: route.method,
      url: `${AGENDA_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const key = req.headers["idempotency-key"];
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          idempotencyKey: Array.isArray(key) ? key[0] : key,
          caller: organizationAgendaCaller(req),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const agendaRoutes = plugin;
