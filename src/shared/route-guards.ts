/**
 * What each guard of a route is, readable from the route itself.
 *
 * A guard is a function in a route's `preHandler` list, and a function says
 * nothing of what it checks. Every guard the plugins hand out is described
 * here when it is made (`describeGuard`), so that the server's whole table of
 * routes can be walked and asked, route by route, who gets in and with which
 * role (`guardOf`). `test/unit/server-route-table.test.ts` does that walk and
 * fails when a route a login reaches has no role guard: a new route cannot
 * forget it.
 *
 * Nothing here decides anything on a request: a description is a note about
 * a guard, never the guard.
 */
import type { OrganizationRole } from "@/shared/organization-roles.js";

export type RouteGuard =
  /** `requireClerkAuth()`: a Bevox login with an active membership in the organization. */
  | { kind: "login" }
  /** `requireOrganizationActor()`: that login and, unless `loginOnly`, a partner's person or key. */
  | { kind: "organization_actor"; loginOnly: boolean }
  /** `requireLogin()`: a login's own routes, which have no organization. */
  | { kind: "own_login" }
  /** `requireOrganizationScope()`. */
  | { kind: "organization_scope" }
  /** `requireOrganizationRole()`: the least role, and the module or `null` for none. */
  | { kind: "organization_role"; minimum: OrganizationRole; module: string | null }
  /** `requireIdempotency()`. */
  | { kind: "idempotency" }
  /** `requireStaff()`. */
  | { kind: "staff" }
  /** `requirePartner()`: a partner's server with its key. */
  | { kind: "partner_key" }
  /** `requireEmbedService()`: the platform's own embed server. */
  | { kind: "embed_service" }
  /** The harness, with the token of one execution. */
  | { kind: "execution_token" };

const described = new WeakMap<object, RouteGuard>();

/** Notes what a guard is and hands the same guard back. */
export function describeGuard<T extends object>(guard: T, description: RouteGuard): T {
  described.set(guard, description);
  return guard;
}

/** What a function of a `preHandler` list is, when a plugin made it; undefined otherwise. */
export function guardOf(candidate: unknown): RouteGuard | undefined {
  if ((typeof candidate !== "function" && typeof candidate !== "object") || candidate === null) {
    return undefined;
  }
  return described.get(candidate);
}
