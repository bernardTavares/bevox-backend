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

import type {
  DeletedLoginPersonRow,
  LocalUserRow,
  LoginPersonRow,
  PartnerPersonAccess,
} from "@/modules/team/repository.js";
import type { OrgActor } from "@/plugins/organization-actor.js";
import type { LoginAccess } from "@/plugins/organization-role.js";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Clerk-authenticated product user (clerk-auth plugin): the token's
     * claims. `organization_id` is the token's optional claim; it is not the
     * organization of the request (the path's is), and only the routes
     * without an organization in the path read it.
     */
    auth?: {
      clerk_user_id: string;
      organization_id?: string;
      role: string;
      /**
       * Minutes since the session's first factor was verified, as the
       * verified token told it; absent when it told nothing that can be read.
       */
      first_factor_age_minutes?: number;
    };
    /**
     * The login's `active` membership in the organization of the request
     * (clerk-auth plugin): `id` is the membership's id (the login's author id
     * there), `role` its effective role, `name` and `email` the person's.
     * Always set once the login guard lets a request through: a login
     * without an active membership there is refused. `undefined` when the
     * route did not run the login path.
     */
    user?: LocalUserRow | null;
    /**
     * The person of the login, on the login's own routes (`requireLogin()`,
     * no organization): `{ id, name, email, language }`. Always set once that
     * guard lets a request through; `undefined` elsewhere.
     */
    loginPerson?: LoginPersonRow;
    /**
     * The person of the login when its account was deleted, on a route of
     * `requireLogin({ admitDeletedAccount: true })`: its id and where the
     * deletion stands, and nothing of what it was. Never set together with
     * `loginPerson`; `undefined` on every other route, which refuses such a
     * login.
     */
    deletedLoginPerson?: DeletedLoginPersonRow;
    /**
     * What the login guard read of the login's membership, kept so that the
     * organization role guard does not read it again in the same request. The
     * profile's role and modules and the adjustments are as stored, not
     * checked: that guard checks them (`readStoredAccess`) when it needs them.
     */
    loginAccess?: LoginAccess;
    /**
     * What the actor guard read of a partner's person's membership (in the
     * organization of its token), kept for the organization role guard.
     */
    partnerPersonAccess?: { organization_id: string; access: PartnerPersonAccess };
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
    /**
     * Clerk client-final auth preHandler (401 if missing/invalid; 403 without
     * an active membership in the organization of the request).
     */
    requireClerkAuth: () => preHandlerHookHandler;
    /**
     * The guard of the login's own routes (`/api/v1/me`), which have no
     * organization: a Bevox login only (401 for anything else, a partner
     * key, an embed access token and a staff token included), then the
     * per-login rate limit when given, then the person of the login (403
     * `email_not_verified`, 409 `login_conflict`, 502 when Clerk cannot be
     * asked); sets `req.auth` and `req.loginPerson`. A login whose account
     * was deleted is 401, unless `admitDeletedAccount` lets it through as
     * `req.deletedLoginPerson`.
     */
    requireLogin: (opts?: {
      limit?: { max: number; windowSeconds: number };
      limitScope?: string;
      admitDeletedAccount?: boolean;
    }) => preHandlerHookHandler;
    /**
     * A Bevox login, a partner's person with an embed access token, or a
     * partner key on a route with `:organization_id` of one of the partner's
     * organizations (401 if none; 404 for an organization not the
     * partner's); sets `req.orgActor`. Used route by route. With
     * `loginOnly`, a Bevox login only (401 for the other two).
     */
    requireOrganizationActor: (requirement?: { loginOnly?: boolean }) => preHandlerHookHandler;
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
