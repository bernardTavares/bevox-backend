/**
 * Module augmentation for Fastify request decoration + cross-cutting
 * plugin decorators (Task 3: clerk-auth, staff-auth, execution-token,
 * organization-scope, idempotency, rate-limit; later: partner-auth,
 * embed-service-auth).
 *
 * Tenant identity = organizationId (canon _shared/ADR-021, accepted,
 * supersedes hub-ADR-003). The harness is organization_id-native
 * (ADR-019); the resolveOrganizationId bridge was collapsed (SP-3 Phase
 * 2). The legacy tenant token is retired — it appears nowhere. Staff
 * roles are EXACTLY `bevox_admin | bevox_support | bevox_observer`
 * (ADR-013 canon).
 */

import "fastify";
import type { preHandlerHookHandler } from "fastify";

import type { LocalUserRow } from "@/modules/auth/repository.js";
import type { OrgActor } from "@/plugins/organization-actor.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Clerk-authenticated product user (clerk-auth plugin). */
    auth?: {
      clerk_user_id: string;
      organization_id: string;
      role: string;
    };
    /**
     * Local users-table row resolved from `auth.clerk_user_id`
     * (clerk-auth plugin). `null` when no row has been provisioned yet
     * (webhook lag), or when the resolution query failed (fail-open).
     * `undefined` when the route did not run `requireClerkAuth`.
     *
     * POC: additive metadata only — no route enforces RBAC against this
     * field yet. Follow-up will sanitize `role` to the `user_role` enum
     * and add `requireRole(roles)` middleware.
     */
    user?: LocalUserRow | null;
    /**
     * Who acts inside the organization (organization-actor plugin): a Bevox
     * login, a partner's person or a partner with its key. Set only on routes
     * that run `requireOrganizationActor`. For a partner's person and a
     * partner, `auth` and `user` stay unset.
     */
    orgActor?: OrgActor;
    /** Bevox staff principal (staff-auth plugin). */
    staff?: {
      staff_id: string;
      role: "bevox_admin" | "bevox_support" | "bevox_observer";
      impersonation_id?: string;
    };
    /**
     * Integration partner authenticated by its partner key (partner-auth
     * plugin, or the partner path of the organization actor). The prefix is
     * what an audit row records of the key; it is never logged.
     */
    partner?: {
      id: string;
      public_id: string;
      credential_id: string;
      credential_prefix: string;
    };
    /** Canonical tenant scope (organization-scope plugin). */
    organizationId?: string;
    /** Harness execution-token context (execution-token plugin). */
    executionContext?: {
      execution_id: string;
    };
  }

  interface FastifyInstance {
    /** Clerk client-final auth preHandler (401 if missing/invalid). */
    requireClerkAuth: () => preHandlerHookHandler;
    /**
     * A Bevox login, a partner's person with an embed access token, or a
     * partner key on a route with `:organization_id` of one of the partner's
     * organizations (401 if none; 404 for an organization not the
     * partner's); sets `req.orgActor`. Used route by route.
     */
    requireOrganizationActor: () => preHandlerHookHandler;
    /** Staff HS256 auth preHandler enforcing global roles. */
    requireStaff: (opts?: {
      roles?: Array<"bevox_admin" | "bevox_support" | "bevox_observer">;
    }) => preHandlerHookHandler;
    /**
     * X-Execution-Token validation preHandler (harness callbacks). `resolve`
     * defaults to the live-execution resolution; /traces passes its own.
     */
    requireExecutionToken: (
      resolve?: (token: string) => Promise<{ execution_id: string }>,
    ) => preHandlerHookHandler;
    /** Partner key preHandler (the same 401 for every refusal); sets `req.partner`. */
    requirePartner: () => preHandlerHookHandler;
    /**
     * Embed service secret preHandler, for Bevox's own embed server (the same
     * 401 for every refusal). Sets nothing on the request.
     */
    requireEmbedService: () => preHandlerHookHandler;
    /** Organization tenancy guard preHandler (403 on scope mismatch). */
    requireOrganizationScope: () => preHandlerHookHandler;
    /** Idempotency preHandler for POST/PATCH mutation routes (ADR-015). */
    requireIdempotency: () => preHandlerHookHandler;
    /** Rate limit preHandler (opt-in per route). */
    requireRateLimit: (opts?: {
      limit?: { max: number; windowSeconds: number };
      resolveScope?: (req: FastifyRequest) => { scope: string; id: string };
    }) => preHandlerHookHandler;
  }
}
