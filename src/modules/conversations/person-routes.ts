/**
 * The door of the two areas that show what a customer wrote: the answers that
 * wait for approval (`approvals`) and the conversations that wait for a
 * person (`conversations`). Each area has its own table of routes and its own
 * module; who gets in, and in which order it is asked, is said once, here,
 * and both tables are mounted by `mountPersonRoutes`.
 *
 * Who may call: a Bevox login and a person presented by a partner (embed
 * access token). Guards, in this order:
 *
 *  1. `requireOrganizationActor()`: who the caller is. A partner key of
 *     another partner's organization gets its 404 here;
 *  2. the person guard (`requirePerson`): a partner key is refused, 403
 *     `FORBIDDEN` with `details.reason` `person_required`. It passes the role
 *     guard on every module, so it is stopped here, before the scope, the
 *     role and anything of a conversation is read: a conversation is read by
 *     a person with a membership and an access profile, not by a server;
 *  3. `requireOrganizationScope()` (a disabled organization is 403
 *     `ORGANIZATION_DISABLED`);
 *  4. `requireOrganizationRole({ minimum, module })` with the route's minimum
 *     and the table's module: the professional's role reaches no route, and
 *     neither does a caller without the module;
 *  5. on a write, `requireIdempotency()` (the `Idempotency-Key` header is
 *     required).
 *
 * The role guard runs before the idempotency guard and before the handler: a
 * caller its role or its modules refuse gets the 403 before a body is
 * checked, anything is read or a stored answer is given back.
 *
 * **No address of these routes is logged with its query string**
 * (`requestWithoutQuery`). They read nothing from one but a page, and a
 * caller that wrongly puts a customer's words there would have left them in
 * the log.
 *
 * The caller a handler receives (`personCaller`):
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
import type { FastifyInstance, FastifyRequest } from "fastify";

import { effectiveAccess } from "@/modules/team/access.js";
import { readStoredAccess } from "@/modules/team/repository.js";
import type { OrgActor } from "@/plugins/organization-actor.js";
import { type OrganizationRole, roleAtLeast } from "@/plugins/organization-role.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { isOrganizationRole } from "@/shared/organization-roles.js";

/** Who such a route records as the author: a login's membership or a partner's person. Never a key. */
export type PersonAuthor = Extract<AuditAuthor, { kind: "user" | "partner_person" }>;

/** Who calls a route behind this door, as the mount builds it from the guards. */
export interface PersonCaller {
  /** The author the audit trail records, and the one "was it me" is asked of. */
  author: PersonAuthor;
  /** Whether the caller reaches a minimum role. */
  atLeast(minimum: "operator" | "admin"): boolean;
  /** Whether the caller's effective access has the module. */
  hasModule(module: string): boolean;
}

/**
 * Refuses a partner key: 403 `FORBIDDEN` with `details.reason`
 * `person_required`. The key passes the role guard on every module, so the
 * routes behind this door refuse it themselves, before the scope, the role
 * and anything of a conversation is read.
 */
export function requirePerson(actor: OrgActor | undefined): void {
  if (actor?.kind === "partner") {
    throw errors.forbidden("These routes take a person, not a partner key", {
      reason: "person_required",
    });
  }
}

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
function modulesOf(req: FastifyRequest, area: string): ReadonlySet<string> {
  const actor = req.orgActor;
  if (actor?.kind === "bevox_user") {
    const kept = req.loginAccess;
    if (!kept || kept.organization_id !== actor.organization_id) {
      throw errors.internal(`${area}: a login without the access its guard read`);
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
      throw errors.internal(`${area}: a partner's person without the access its guard read`);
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

/**
 * The caller of a route, from what the actor and role guards set. `area`
 * names the table in a server error, and nothing else.
 */
export function personCaller(req: FastifyRequest, area: string): PersonCaller {
  const actor = req.orgActor;
  const role: OrganizationRole | "partner" | undefined = req.orgRole;
  if (!actor || role === undefined) throw errors.unauthenticated("Authentication required");
  // The person guard already refused a key; asked again, so that no handler
  // ever runs for one, however the table is mounted.
  requirePerson(actor);
  if (role === "partner" || !actor.actor_id) {
    throw errors.internal(`${area}: a caller without a role or an id of its own`);
  }
  // Read once, and only when a rule asks for a module.
  let modules: ReadonlySet<string> | undefined;
  const caller = {
    atLeast: (minimum: "operator" | "admin") => roleAtLeast(role, minimum),
    hasModule: (module: string) => (modules ??= modulesOf(req, area)).has(module),
  };

  if (actor.kind === "partner_person") {
    if (!actor.partner_id) {
      throw errors.internal(`${area}: a partner's person without its partner`);
    }
    return {
      author: { kind: "partner_person", partnerId: actor.partner_id, personId: actor.actor_id },
      ...caller,
    };
  }
  return { author: { kind: "user", userId: actor.actor_id }, ...caller };
}

/** What a route behind this door receives. */
export interface PersonRouteContext {
  /** The organization of the path, as the scope guard set it. */
  organizationId: string;
  params: unknown;
  query: unknown;
  body: unknown;
  caller: PersonCaller;
}

/** One route of a table behind this door. */
export interface PersonRoute {
  method: "GET" | "POST";
  /** After the table's prefix, with Fastify params. Empty for the prefix itself. */
  path: string;
  /** The least organization role that may call. */
  minimum: "operator" | "admin";
  /** Whether the route writes; a write takes the idempotency guard. */
  write: boolean;
  handle(ctx: PersonRouteContext): Promise<{ status: number; body: unknown }>;
}

function organizationIdOf(req: FastifyRequest): string {
  // Set by the scope guard, equal to the path's organization.
  if (!req.organizationId) throw errors.unauthenticated("No authenticated organization principal");
  return req.organizationId;
}

/**
 * Mounts a table of routes under its prefix, behind the guards above, in
 * their order. `module` is the one the role guard asks for every route of the
 * table.
 */
export function mountPersonRoutes(
  app: FastifyInstance,
  table: { prefix: string; module: string; routes: readonly PersonRoute[] },
): void {
  const actor = app.requireOrganizationActor();
  const person = async (req: FastifyRequest): Promise<void> => requirePerson(req.orgActor);
  const scope = app.requireOrganizationScope();
  const idempotency = app.requireIdempotency();

  for (const route of table.routes) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: table.module });
    app.route({
      method: route.method,
      url: `${table.prefix}${route.path}`,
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
          caller: personCaller(req, table.module),
        });
        return reply.status(status).send(body);
      },
    });
  }
}
