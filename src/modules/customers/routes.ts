/**
 * The customers' routes of an organization: every route of the table
 * (`route-table.ts`) under `/api/v1/organizations/:organization_id/customers`,
 * and four older routes without an organization in the path.
 *
 * **The routes of the table.** Who may call: a Bevox login, a person
 * presented by a partner (embed access token) and the partner with its key.
 * Guards, in this order, as the FAQ's and the team's:
 * `requireOrganizationActor()`, `requireOrganizationScope()` (a disabled
 * organization is 403 `ORGANIZATION_DISABLED`),
 * `requireOrganizationRole({ minimum, module: "customers" })` with the
 * route's minimum, and on writes `requireIdempotency()` (the
 * `Idempotency-Key` header is required on the creation and on the change;
 * the search is a read and takes none).
 *
 * The role guard runs before the idempotency guard and before the handler: a
 * caller its role or its modules refuse gets the 403 before a body is
 * checked, a customer is read or a stored answer is given back.
 *
 * **No address of these routes is logged with its query string**
 * (`requestWithoutQuery`). The framework's request lines carry the request's
 * address, and a caller that wrongly puts what a person typed there (a name,
 * a phone) would have left it in the log. These routes read nothing from a
 * query string but the page of the list.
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
 *
 * **The four older routes** (`/api/v1/customers/:id/profile`, `/facts` read
 * and write, `/export`) take a Bevox login only, and are as they were: the
 * login's organization is its token's `organization_id` claim, never the
 * body, and the login guard requires an active membership there (403
 * without the claim).
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { OrgActor } from "@/plugins/organization-actor.js";
import { type OrganizationRole, roleAtLeast } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";

import { CUSTOMERS_MODULE, type CustomersCaller } from "./policy.js";
import { CUSTOMER_ROUTES } from "./route-table.js";
import { customerIdParamSchema, factCreateSchema } from "./schemas.js";
import { addFact, exportData, facts, profile } from "./service.js";

export const CUSTOMERS_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/customers";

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
export function organizationCustomersCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
): CustomersCaller {
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The role the guard established; a partner has none, and reaches every minimum.
  const byRole = (minimum: "operator" | "admin") =>
    role !== "partner" && roleAtLeast(role, minimum);

  switch (actor.kind) {
    case "partner":
      if (!actor.partner_id || !actor.credential_prefix) {
        throw errors.internal("customers: a partner caller without its partner or key prefix");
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
        throw errors.internal("customers: a partner's person without its partner or id");
      }
      return {
        author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
        atLeast: byRole,
      };

    case "bevox_user":
      if (!actor.actor_id) throw errors.internal("customers: a login without its membership");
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

  for (const route of CUSTOMER_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: CUSTOMERS_MODULE });
    app.route({
      method: route.method,
      url: `${CUSTOMERS_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      logSerializers: { req: requestWithoutQuery },
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params as Record<string, string>,
          query: req.query,
          body: req.body,
          caller: organizationCustomersCaller(req.orgActor, req.orgRole),
        });
        return reply.status(status).send(body);
      },
    });
  }

  // The four routes below have no organization in the path: the login's
  // organization is its token's `organization_id` claim, and the login guard
  // still requires an active membership there (403 without the claim).
  const read = { preHandler: [app.requireClerkAuth(), app.requireOrganizationScope()] };
  const write = {
    preHandler: [app.requireClerkAuth(), app.requireOrganizationScope(), app.requireIdempotency()],
  };

  app.get("/api/v1/customers/:id/profile", read, async (req, reply) => {
    const { id } = customerIdParamSchema.parse(req.params);
    return reply.status(200).send(await profile(organizationIdOf(req), id));
  });

  app.get("/api/v1/customers/:id/facts", read, async (req, reply) => {
    const { id } = customerIdParamSchema.parse(req.params);
    return reply.status(200).send(await facts(organizationIdOf(req), id));
  });

  app.post("/api/v1/customers/:id/facts", write, async (req, reply) => {
    const { id } = customerIdParamSchema.parse(req.params);
    const body = factCreateSchema.parse(req.body);
    return reply.status(201).send(await addFact(organizationIdOf(req), id, body));
  });

  /**
   * GET /api/v1/customers/:id/export — DSR export (PRD §12.9, LGPD).
   *
   * POC (`no-dsr-export-endpoint`): retorna estrutura canônica do export
   * com `customer` + `facts` reais e `messages`/`audit_events` como arrays
   * vazios (placeholder até Marco-3 hidratar). Auth idêntica às demais
   * rotas sem `:organization_id` na URL: the organization is the login
   * token's claim, with an active membership there (see above).
   *
   * Follow-ups (Marco-3):
   *   - query real de messages/conversations
   *   - query real de audit_events filtrado por customer_id
   *   - assinatura HMAC do payload + Content-Disposition: attachment
   *   - opcional CSV export
   */
  app.get("/api/v1/customers/:id/export", read, async (req, reply) => {
    const { id } = customerIdParamSchema.parse(req.params);
    return reply.status(200).send(await exportData(organizationIdOf(req), id));
  });
};

export const customersRoutes = plugin;
