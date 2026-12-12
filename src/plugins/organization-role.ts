/**
 * Plugin Fastify — the organization role guard: whether the caller's role in
 * the organization is enough for a route.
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
 *   2. A person presented by a partner (`partner_person`): the role and the
 *      modules come from the embed access token, which the partner chose and
 *      the backend signed. The route's module must be among the token's
 *      modules (403, `details: { module }`), then the role must reach the
 *      minimum (403, `details: { required_role }`).
 *   3. A Bevox login (`bevox_user`): the role is read from the organization's
 *      own record of the login, the `users` row found by
 *      `req.auth.clerk_user_id`, never from the login token. The token's role
 *      is the identity provider's claim (it defaults to "member") and says
 *      nothing the organization decided. The row must exist, belong to the
 *      organization of the request and be `active`, and its role must reach
 *      the minimum; otherwise 403 (`details: { required_role }` only for the
 *      role). The row is read on every request, without a cache, so a role
 *      or status change counts at once. A failed read is not a refusal: its
 *      error goes through as it is (a server error, never a permission).
 *
 * Without `req.orgActor` (the actor guard did not run) the answer is 401.
 * Staff never comes through here: staff routes have their own guard.
 *
 * No route used a role check before this guard, and no older route uses it:
 * routes take it one by one. The login's lookup is an option so that unit
 * tests run without a database; the server registers the plugin with the
 * default (`findLoginAccessByClerkUserId`).
 */

import fp from "fastify-plugin";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { findLoginAccessByClerkUserId } from "@/modules/auth/repository.js";
import { errors } from "@/shared/errors.js";

/** The organization roles, from the least to the most. */
export const ORGANIZATION_ROLES = ["professional_viewer", "operator", "admin", "owner"] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

function isOrganizationRole(role: string): role is OrganizationRole {
  return (ORGANIZATION_ROLES as readonly string[]).includes(role);
}

/** Whether `role` is `minimum` or above. An unknown role is below every minimum. */
export function roleAtLeast(role: string, minimum: OrganizationRole): boolean {
  if (!isOrganizationRole(role)) return false;
  return ORGANIZATION_ROLES.indexOf(role) >= ORGANIZATION_ROLES.indexOf(minimum);
}

export interface OrganizationRoleRequirement {
  minimum: OrganizationRole;
  /** The module the route belongs to: a partner's person must have been given it. */
  module: string;
}

/** What the login path reads about the caller. */
export interface LoginAccess {
  organization_id: string;
  role: OrganizationRole;
  status: "active" | "invited" | "disabled";
}

export interface OrganizationRoleOptions {
  /** Reads a login's organization, role and status. Default: the auth repository. */
  readLoginAccess?: (clerkUserId: string) => Promise<LoginAccess | null>;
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

/** The caller's role when it is enough for the requirement; throws otherwise. */
async function checkRole(
  req: FastifyRequest,
  requirement: OrganizationRoleRequirement,
  readLoginAccess: (clerkUserId: string) => Promise<LoginAccess | null>,
): Promise<OrganizationRole | "partner"> {
  const actor = req.orgActor;
  if (!actor) throw errors.unauthenticated("Authentication required");

  switch (actor.kind) {
    case "partner":
      return "partner";

    case "partner_person": {
      if (!(actor.modules ?? []).includes(requirement.module)) {
        throw errors.forbidden("This module was not given to this person", {
          module: requirement.module,
        });
      }
      if (!isOrganizationRole(actor.role) || !roleAtLeast(actor.role, requirement.minimum)) {
        throw belowMinimum(requirement.minimum);
      }
      return actor.role;
    }

    case "bevox_user": {
      const clerkUserId = req.auth?.clerk_user_id;
      // The login path always sets `req.auth`; checked to keep the type honest.
      if (!clerkUserId) throw errors.unauthenticated("Authentication required");
      // A failed read throws here and goes through untouched.
      const access = await readLoginAccess(clerkUserId);
      if (
        !access ||
        access.organization_id !== actor.organization_id ||
        access.status !== "active"
      ) {
        throw errors.forbidden("The login has no active access to this organization");
      }
      if (!roleAtLeast(access.role, requirement.minimum)) {
        throw belowMinimum(requirement.minimum);
      }
      return access.role;
    }
  }
}

const plugin: FastifyPluginAsync<OrganizationRoleOptions> = async (
  app: FastifyInstance,
  opts: OrganizationRoleOptions,
) => {
  const readLoginAccess = opts.readLoginAccess ?? findLoginAccessByClerkUserId;

  app.decorateRequest("orgRole", undefined);

  app.decorate(
    "requireOrganizationRole",
    (requirement: OrganizationRoleRequirement): preHandlerHookHandler => {
      // A route declared with a minimum that is not a role is a programming
      // error: refused when the route is built, not on a request.
      if (!isOrganizationRole(requirement.minimum)) {
        throw errors.internal(`Unknown organization role: ${String(requirement.minimum)}`);
      }
      if (typeof requirement.module !== "string" || requirement.module.length === 0) {
        throw errors.internal("An organization role requirement needs a module");
      }
      return async (req) => {
        req.orgRole = await checkRole(req, requirement, readLoginAccess);
      };
    },
  );
};

export default fp(plugin, {
  name: "organization-role",
  fastify: "5.x",
  dependencies: ["clerk-auth", "organization-actor"],
});
