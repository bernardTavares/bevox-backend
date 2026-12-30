/**
 * The routes of the approvals: every route of the table (`route-table.ts`)
 * under `/api/v1/organizations/:organization_id/approvals`.
 *
 * Who may call: a Bevox login and a person presented by a partner (embed
 * access token). Guards, in this order:
 *
 *  1. `requireOrganizationActor()`: who the caller is. A partner key of
 *     another partner's organization gets its 404 here;
 *  2. the person guard (`requirePerson`): a partner key is refused, 403
 *     `FORBIDDEN` with `details.reason` `person_required`. It passes the role
 *     guard on every module, so it is stopped here, before the scope, the
 *     role and anything of an answer or of a conversation is read;
 *  3. `requireOrganizationScope()` (a disabled organization is 403
 *     `ORGANIZATION_DISABLED`);
 *  4. `requireOrganizationRole({ minimum, module: "approvals" })` with the
 *     route's minimum: the professional's role reaches no route, and neither
 *     does a caller without the module;
 *  5. on a decision, `requireIdempotency()` (the `Idempotency-Key` header is
 *     required).
 *
 * The role guard runs before the idempotency guard and before the handler: a
 * caller its role or its modules refuse gets the 403 before a body is
 * checked, an answer is read or a stored answer is given back.
 *
 * **No address of these routes is logged with its query string**
 * (`requestWithoutQuery`). They read nothing from one but the page of the
 * queue, and a caller that wrongly puts a customer's words there would have
 * left them in the log.
 *
 * The caller the service receives:
 *
 * | Actor          | Author                                   | Role and modules           |
 * |----------------|------------------------------------------|----------------------------|
 * | partner_person | partner_person (the person's `actor_id`) | stored, crossed with asked |
 * | bevox_user     | user (the login's membership id)         | stored in its membership   |
 *
 * The role is the one the role guard established (`req.orgRole`), never the
 * token's, and the modules are read from what the guards kept of the caller's
 * membership in this request (`req.loginAccess`, `req.partnerPersonAccess`):
 * no handler reads the login's id, and the author of a login is its
 * membership.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { effectiveAccess } from "@/modules/team/access.js";
import { readStoredAccess } from "@/modules/team/repository.js";
import { type OrganizationRole, roleAtLeast } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";
import { isOrganizationRole } from "@/shared/organization-roles.js";

import { APPROVALS_MODULE, requirePerson, type ApprovalsCaller } from "./policy.js";
import { APPROVAL_ROUTES } from "./route-table.js";

export const APPROVALS_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/approvals";

/** The request as these routes' log lines show it: the path, never the query string. */
export function requestWithoutQuery(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: (req.url ?? "").split("?")[0],
    host: req.host,
    remoteAddress: req.ip,
  };
}

/**
 * The modules of the caller's effective access, from what the guards kept of
 * its membership in this request: the same access the role guard judged.
 */
function modulesOf(req: FastifyRequest): ReadonlySet<string> {
  const actor = req.orgActor;
  if (actor?.kind === "bevox_user") {
    const kept = req.loginAccess;
    if (!kept || kept.organization_id !== actor.organization_id) {
      throw errors.internal("approvals: a login without the access its guard read");
    }
    return new Set(effectiveAccess(readStoredAccess(kept)).modules.map((entry) => entry.module));
  }
  if (actor?.kind === "partner_person") {
    const kept = req.partnerPersonAccess;
    if (
      !kept ||
      kept.organization_id !== actor.organization_id ||
      !isOrganizationRole(actor.role)
    ) {
      throw errors.internal("approvals: a partner's person without the access its guard read");
    }
    const access = effectiveAccess({
      profile: kept.access.profile,
      adjustments: kept.access.adjustments,
      partnerRequest: { role: actor.role, modules: actor.modules ?? [] },
    });
    return new Set(access.modules.map((entry) => entry.module));
  }
  return new Set();
}

/** The caller of a route, from what the actor and role guards set. */
export function organizationApprovalsCaller(req: FastifyRequest): ApprovalsCaller {
  const actor = req.orgActor;
  const role: OrganizationRole | "partner" | undefined = req.orgRole;
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The person guard already refused a key; asked again, so that no handler
  // ever runs for one, however the table is mounted.
  requirePerson(actor);
  if (role === "partner" || !actor.actor_id) {
    throw errors.internal("approvals: a caller without a role or an id of its own");
  }
  // Read once, and only when a rule asks for a module.
  let modules: ReadonlySet<string> | undefined;
  const caller = {
    atLeast: (minimum: "operator" | "admin") => roleAtLeast(role, minimum),
    hasModule: (module: string) => (modules ??= modulesOf(req)).has(module),
  };

  if (actor.kind === "partner_person") {
    if (!actor.partner_id) {
      throw errors.internal("approvals: a partner's person without its partner");
    }
    return {
      author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
      ...caller,
    };
  }
  return { author: { kind: "user", userId: actor.actor_id }, ...caller };
}

function organizationIdOf(req: FastifyRequest): string {
  // Set by the scope guard, equal to the path's organization.
  if (!req.organizationId) throw errors.unauthenticated("No authenticated organization principal");
  return req.organizationId;
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const actor = app.requireOrganizationActor();
  const person = async (req: FastifyRequest): Promise<void> => requirePerson(req.orgActor);
  const scope = app.requireOrganizationScope();
  const idempotency = app.requireIdempotency();

  for (const route of APPROVAL_ROUTES) {
    const role = app.requireOrganizationRole({
      minimum: route.minimum,
      module: APPROVALS_MODULE,
    });
    app.route({
      method: route.method,
      url: `${APPROVALS_ORGANIZATION_PREFIX}${route.path}`,
      preHandler: route.write
        ? [actor, person, scope, role, idempotency]
        : [actor, person, scope, role],
      logSerializers: { req: requestWithoutQuery },
      handler: async (req, reply) => {
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req),
          params: req.params,
          query: req.query,
          body: req.body,
          caller: organizationApprovalsCaller(req),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const approvalsRoutes = plugin;
