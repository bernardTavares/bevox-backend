/**
 * Plugin Fastify — the organization role guard: whether the caller's role in
 * the organization is enough for a route, and whether the caller was given
 * the route's module.
 *
 * `app.requireOrganizationRole({ minimum, module })` is a preHandler that runs
 * after `requireOrganizationActor()` and `requireOrganizationScope()` in a
 * route's list. It reads `req.orgActor`, decides, and sets `req.orgRole` when
 * the caller passes. The roles are ordered professional_viewer < operator <
 * admin < owner (`ORGANIZATION_ROLES`); a role the guard does not know is
 * below every minimum. Where each kind's role comes from:
 *
 *   1. A partner's server, with its key (`partner`): it has no role in the
 *      organization, and the actor guard already checked that the
 *      organization is the partner's. It passes, with `req.orgRole` set to
 *      "partner"; a route that must refuse a partner checks that itself.
 *   2. A person presented by a partner (`partner_person`): the token says what
 *      the partner asks for the person (a role and modules), and the
 *      organization's own record says what the person may have: the
 *      `partner_people` row of the token's subject, of the token's partner and
 *      organization, and its membership. One read per request, without a
 *      cache. No row, no membership or a membership not `active`: 403, the
 *      same refusal a login gets. Otherwise the access is the membership's
 *      effective access crossed with the token's request (`effectiveAccess`
 *      with `partnerRequest`): the partner can only ask for less than what is
 *      stored. The route's module must be among that access's modules (403,
 *      `details: { module }`), then its role must reach the minimum (403,
 *      `details: { required_role }`). A route declared with `module: null`
 *      belongs to no module: only the role is checked (the team's `GET /me`).
 *   3. A Bevox login (`bevox_user`): the role is read from the organization's
 *      own record of the login, its membership in the organization of the
 *      request (the person whose login is `req.auth.clerk_user_id`), never
 *      from the login token. The token's role is the identity provider's
 *      claim (it defaults to "member") and says nothing the organization
 *      decided. The membership must exist, belong to the organization of the
 *      request and be `active` (403 without a reason otherwise). Then its
 *      role (the stored effective role) must reach the minimum (403,
 *      `details: { required_role }`), and then the route's module must be
 *      among the modules of the membership's effective access
 *      (`effectiveAccess` of its profile and adjustments, what the team's
 *      `GET /me` shows; 403, `details: { module }`). With `module: null` only
 *      the role is checked.
 *
 * The two orders, on purpose:
 *
 *   - a login: the role, then the module. Whoever the role refuses always
 *     gets `required_role`; `module` is only for a role that is enough;
 *   - a partner's person: the module, then the role.
 *
 * The membership's stored access is checked (`readStoredAccess`) where it is
 * used: for a login, here and only on a route of a module, after the role.
 * One that cannot be read is a server error there, never a pass and never a
 * 403; the guards of the login's other routes do not look at it.
 *
 * Both reads happen on every request, without a cache, so a change of role,
 * status, profile or adjustments counts at once. A failed read is not a
 * refusal: its error goes through as it is (a server error, never a
 * permission). They happen once per request: the login guard
 * (`authenticateClerkLogin`) and the actor guard already read the membership,
 * and keep what they read on the request (`req.loginAccess`,
 * `req.partnerPersonAccess`); this guard reuses it when it is for the actor's
 * organization, and reads only when it is not there.
 *
 * Without `req.orgActor` (the actor guard did not run) the answer is 401.
 * Staff never comes through here: staff routes have their own guard.
 *
 * No route used a role check before this guard, and no older route uses it:
 * routes take it one by one. Every organization route refuses a login or a
 * partner's person without an active membership, with or without this guard;
 * this guard adds the role and the module. Both lookups are options so that unit tests run
 * without a database; the server registers the plugin with the defaults
 * (`findMembershipWithProfileByClerkUser` and `findPartnerPersonAccess`, the
 * team repository).
 */

import fp from "fastify-plugin";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { effectiveAccess } from "@/modules/team/access.js";
import {
  findMembershipWithProfileByClerkUser,
  findPartnerPersonAccess,
  type PartnerPersonAccess,
  readStoredAccess,
  type StoredAccessValues,
} from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";
import {
  isOrganizationRole,
  ORGANIZATION_ROLES,
  type OrganizationRole,
  roleAtLeast,
} from "@/shared/organization-roles.js";
import { describeGuard } from "@/shared/route-guards.js";

export { ORGANIZATION_ROLES, roleAtLeast, type OrganizationRole };
export type { PartnerPersonAccess };

export interface OrganizationRoleRequirement {
  minimum: OrganizationRole;
  /**
   * The module the route belongs to: a login and a partner's person must have
   * been given it. `null` says, explicitly, that the route belongs to no
   * module, and no module is checked: only the role (the team's `GET /me`,
   * which every member reads about itself, whatever it was given).
   */
  module: string | null;
}

/**
 * What the login path reads about the caller: its membership in the
 * organization, with the stored access of that membership, not checked
 * (`readStoredAccess` does it, on a route of a module).
 */
export interface LoginAccess extends StoredAccessValues {
  organization_id: string;
  role: OrganizationRole;
  status: "active" | "invited" | "disabled";
}

/** Reads a login's membership in an organization. */
export type ReadLoginAccess = (
  organizationId: string,
  clerkUserId: string,
) => Promise<LoginAccess | null>;

/** Reads the stored access of a partner's person (`partner_people.id`) in an organization. */
export type ReadPartnerPersonAccess = (
  organizationId: string,
  partnerPersonId: string,
  partnerId: string,
) => Promise<PartnerPersonAccess | null>;

export interface OrganizationRoleOptions {
  /** Default: `findMembershipWithProfileByClerkUser` (the team repository). */
  readLoginAccess?: ReadLoginAccess;
  /** Default: `findPartnerPersonAccess` (the team repository). */
  readPartnerPersonAccess?: ReadPartnerPersonAccess;
}

interface Readers {
  readLoginAccess: ReadLoginAccess;
  readPartnerPersonAccess: ReadPartnerPersonAccess;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `requireOrganizationRole()`: the caller's role, or "partner" for a partner key. */
    orgRole?: OrganizationRole | "partner";
  }
  interface FastifyInstance {
    requireOrganizationRole(requirement: OrganizationRoleRequirement): preHandlerHookHandler;
  }
}

function belowMinimum(minimum: OrganizationRole) {
  return errors.forbidden(`This needs the organization role ${minimum} or above`, {
    required_role: minimum,
  });
}

function moduleNotGiven(module: string) {
  return errors.forbidden("This module was not given to this person", { module });
}

/** The caller's role when it is enough for the requirement; throws otherwise. */
async function checkRole(
  req: FastifyRequest,
  requirement: OrganizationRoleRequirement,
  readers: Readers,
): Promise<OrganizationRole | "partner"> {
  const actor = req.orgActor;
  if (!actor) throw errors.unauthenticated("Authentication required");

  switch (actor.kind) {
    case "partner":
      return "partner";

    case "partner_person": {
      // The embed token always names its person and partner; checked to keep
      // the type honest.
      if (!actor.actor_id || !actor.partner_id) throw errors.noActiveAccess("person");
      // The actor guard already read it for this request: reused, not read
      // twice. Otherwise read here; a failed read throws and goes through
      // untouched.
      const kept = req.partnerPersonAccess;
      const stored =
        kept && kept.organization_id === actor.organization_id
          ? kept.access
          : await readers.readPartnerPersonAccess(
              actor.organization_id,
              actor.actor_id,
              actor.partner_id,
            );
      if (!stored || stored.status !== "active") throw errors.noActiveAccess("person");
      const requested = actor.modules ?? [];
      // The token's role is checked when the token is verified; a role the
      // guard does not know is below every minimum, after the module.
      const routeModule = requirement.module;
      if (!isOrganizationRole(actor.role)) {
        if (routeModule !== null && !requested.includes(routeModule)) {
          throw moduleNotGiven(routeModule);
        }
        throw belowMinimum(requirement.minimum);
      }
      const access = effectiveAccess({
        profile: stored.profile,
        adjustments: stored.adjustments,
        partnerRequest: { role: actor.role, modules: requested },
      });
      if (routeModule !== null && !access.modules.some((entry) => entry.module === routeModule)) {
        throw moduleNotGiven(routeModule);
      }
      if (!roleAtLeast(access.role, requirement.minimum)) {
        throw belowMinimum(requirement.minimum);
      }
      return access.role;
    }

    case "bevox_user": {
      const clerkUserId = req.auth?.clerk_user_id;
      // The login path always sets `req.auth`; checked to keep the type honest.
      if (!clerkUserId) throw errors.unauthenticated("Authentication required");
      // The login guard already read the membership for this request: reused,
      // not read twice. Otherwise read here; a failed read throws and goes
      // through untouched.
      const kept = req.loginAccess;
      const access =
        kept && kept.organization_id === actor.organization_id
          ? kept
          : await readers.readLoginAccess(actor.organization_id, clerkUserId);
      if (
        !access ||
        access.organization_id !== actor.organization_id ||
        access.status !== "active"
      ) {
        throw errors.noActiveAccess("login");
      }
      if (!roleAtLeast(access.role, requirement.minimum)) {
        throw belowMinimum(requirement.minimum);
      }
      const routeModule = requirement.module;
      if (routeModule !== null) {
        // Checked here, and only here: a stored access that cannot be read
        // throws a server error.
        const { modules } = effectiveAccess(readStoredAccess(access));
        if (!modules.some((entry) => entry.module === routeModule)) {
          throw moduleNotGiven(routeModule);
        }
      }
      return access.role;
    }
  }
}

const plugin: FastifyPluginAsync<OrganizationRoleOptions> = async (
  app: FastifyInstance,
  opts: OrganizationRoleOptions,
) => {
  const readers: Readers = {
    readLoginAccess: opts.readLoginAccess ?? findMembershipWithProfileByClerkUser,
    readPartnerPersonAccess: opts.readPartnerPersonAccess ?? findPartnerPersonAccess,
  };

  app.decorateRequest("orgRole", undefined);

  app.decorate(
    "requireOrganizationRole",
    (requirement: OrganizationRoleRequirement): preHandlerHookHandler => {
      // A route declared with a minimum that is not a role is a programming
      // error: refused when the route is built, not on a request.
      if (!isOrganizationRole(requirement.minimum)) {
        throw errors.internal(`Unknown organization role: ${String(requirement.minimum)}`);
      }
      // A module, or `null` said on purpose; never a forgotten one.
      if (
        requirement.module !== null &&
        (typeof requirement.module !== "string" || requirement.module.length === 0)
      ) {
        throw errors.internal("An organization role requirement needs a module");
      }
      const guard: preHandlerHookHandler = async (req) => {
        req.orgRole = await checkRole(req, requirement, readers);
      };
      // What the route asks, readable from the route: the walk of the server's
      // table reads the minimum and the module here.
      return describeGuard(guard, {
        kind: "organization_role",
        minimum: requirement.minimum,
        module: requirement.module,
      });
    },
  );
};

export default fp(plugin, {
  name: "organization-role",
  fastify: "5.x",
  dependencies: ["clerk-auth", "organization-actor"],
});
