/**
 * The FAQ routes of an organization: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/faq`.
 *
 * Who may call: a Bevox login, a person presented by a partner (embed access
 * token) and the partner with its key. Guards, in this order:
 * `requireOrganizationActor()`, `requireOrganizationScope()` (a disabled
 * organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "faq" })` with the route's
 * minimum, and on writes `requireIdempotency()` (the `Idempotency-Key`
 * header is required), the two requests that call a language model included.
 *
 * The caller the service receives:
 *
 * | Actor          | Author                                     | Reaches a minimum   |
 * |----------------|--------------------------------------------|---------------------|
 * | partner        | partner, with its key's prefix             | every one           |
 * | partner_person | partner_person (the person's `actor_id`)   | by its role         |
 * | bevox_user     | user (`actor_id`, null without a local one)| by `req.orgRole`    |
 *
 * Staff never comes through here: `staff.routes.ts` mounts the same table
 * for it.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { OrgActor } from "@/plugins/organization-actor.js";
import { roleAtLeast, type OrganizationRole } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import type { FaqCaller } from "./policy.js";
import { FAQ_MODULE, FAQ_ROUTES } from "./route-table.js";

export const FAQ_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/faq";

/** The caller of an organization route, from what the actor and role guards set. */
export function organizationFaqCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
): FaqCaller {
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The role the guard established; a partner has none, and reaches every minimum.
  const byRole = (minimum: "operator" | "admin") =>
    role !== "partner" && roleAtLeast(role, minimum);

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("faq: a partner caller without its partner or key prefix");
      }
      return {
        author: {
          kind: "partner",
          partnerId: actor.partner_id,
          credentialPrefix: actor.credential_prefix,
        },
        atLeast: () => true,
        reason: null,
      };

    case "partner_person":
      if (!actor.partner_id || !actor.actor_id) {
        throw errors.internal("faq: a partner's person without its partner or id");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: byRole,
        reason: null,
      };

    case "bevox_user":
      return { author: { kind: "user", userId: actor.actor_id }, atLeast: byRole, reason: null };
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

  for (const route of FAQ_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: FAQ_MODULE });
    app.route({
      method: route.method,
      url: `${FAQ_ORGANIZATION_PREFIX}${route.path}`,
      ...(route.bodyLimit !== undefined ? { bodyLimit: route.bodyLimit } : {}),
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          caller: organizationFaqCaller(req.orgActor, req.orgRole),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const faqRoutes = plugin;
