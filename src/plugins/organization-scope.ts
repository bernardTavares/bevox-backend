/**
 * Plugin Fastify — tenancy guard de organização (PRD §7.2 `organization-scope`).
 *
 * Tenant identity = organizationId (canon _shared/ADR-021, accepted,
 * supersedes hub-ADR-003). The harness is organization_id-native
 * (ADR-019); the resolveOrganizationId bridge was collapsed (SP-3 Phase
 * 2). The legacy tenant token is retired — it appears nowhere.
 *
 * `organization_id`/`organizations` é a identidade canônica de tenant.
 * O guard:
 *   1. Extrai o `organization_id` do principal autenticado:
 *      - Organization actor (a Bevox login, a partner's person or a
 *        partner key): `request.orgActor.organization_id`, when set.
 *      - Clerk: the organization the login guard admitted the login to
 *        (`request.user.organization_id`, an active membership there): the
 *        path's, or the token's claim on a route without one. The token's
 *        claim alone is never compared with the path any more.
 *      - Staff impersonando: `request.staff.impersonation_id`.
 *      - (test seam) header `x-test-claim-organization`, honrado APENAS
 *        quando a feature flag `TEST_AUTH_BYPASS_ENABLED=true` está
 *        explicitamente setada (defense-in-depth: o env schema REJEITA
 *        a flag quando `NODE_ENV=production`, então um deploy de prod
 *        nunca alcança esse ramo, mesmo se a var for setada por engano).
 *   2. Compara com o route param `:organization_id`; 403 em mismatch.
 *   3. Reads the organization's status (uncached): a disabled organization
 *      answers 403 `ORGANIZATION_DISABLED`, whoever the caller. Only after
 *      step 2, so the status never reaches a caller with no access to the
 *      organization. An organization that does not exist goes on as before.
 *   4. Decora `request.organizationId`.
 *
 * The status read is an option (default: `getOrganizationStatus`) so that
 * unit tests run without a database.
 *
 * NUNCA lê organization_id do body. Expõe `app.requireOrganizationScope()`.
 */

import fp from "fastify-plugin";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { AppError, errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

export interface OrganizationScopeOptions {
  /** Reads an organization's status (null: no such organization). */
  readStatus?: (organizationId: string) => Promise<string | null>;
}

/**
 * Reads the TEST_AUTH_BYPASS_ENABLED flag directly from process.env. This
 * intentionally bypasses the cached `env()` because the seam must work in
 * isolated unit tests that do not configure DATABASE_URL/REDIS_URL. The
 * env schema (src/config/env.ts) is still the source of truth: it parses
 * the same variable and REJECTS truthy values when NODE_ENV=production,
 * so a production deploy can never reach the seam branch.
 */
function isTestAuthBypassEnabled(): boolean {
  const raw = process.env.TEST_AUTH_BYPASS_ENABLED;
  if (typeof raw !== "string") return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function claimOrganizationId(req: FastifyRequest): string | undefined {
  // 0. Organization actor (organization-actor plugin): a Bevox login or a
  //    partner's person, on the routes that use requireOrganizationActor().
  if (req.orgActor?.organization_id) return req.orgActor.organization_id;

  // 1. A Bevox login on a route with `requireClerkAuth()`: the organization
  //    the login guard admitted it to, with an active membership there (the
  //    path's; the token's claim only on a route without one). The token's
  //    claim itself is no longer a gate: when it differs from the path, the
  //    path wins and the membership decides. No admitted membership: no
  //    organization (fail closed).
  if (req.auth) return req.user?.organization_id;

  // 2. Staff impersonation context (a staff principal acting inside a
  //    specific organization carries the org as impersonation_id).
  if (req.staff?.impersonation_id) return req.staff.impersonation_id;

  // 3. Test seam — honored ONLY when TEST_AUTH_BYPASS_ENABLED=true
  //    (explicit feature flag; defense-in-depth, prod env schema
  //    rejects). Read process.env directly (NOT env()) so the seam
  //    never depends on full config validation in isolated unit tests.
  if (isTestAuthBypassEnabled()) {
    const h = req.headers["x-test-claim-organization"];
    const v = Array.isArray(h) ? h[0] : h;
    if (typeof v === "string" && v.length > 0) return v;
  }

  return undefined;
}

function paramOrganizationId(req: FastifyRequest): string | undefined {
  const params = req.params as Record<string, unknown> | undefined;
  const v = params?.["organization_id"];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Envia o JSON canônico de erro diretamente. O guard NÃO depende de um
 * error handler global estar registrado (rotas isoladas / unit tests
 * registram só este plugin), mantendo o mesmo shape do error-handler.
 */
function denyWith(reply: FastifyReply, err: AppError, requestId: string): FastifyReply {
  return reply.status(err.httpStatus).send({
    error: {
      code: err.code,
      message: err.message,
      details: err.details,
      request_id: requestId,
    },
  });
}

const plugin: FastifyPluginAsync<OrganizationScopeOptions> = async (
  app: FastifyInstance,
  opts: OrganizationScopeOptions,
) => {
  const readStatus = opts.readStatus ?? getOrganizationStatus;

  app.decorateRequest("organizationId", undefined);

  app.decorate("requireOrganizationScope", (): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req, reply) => {
      const claim = claimOrganizationId(req);
      if (!claim) {
        return denyWith(
          reply,
          new AppError({
            code: "UNAUTHENTICATED",
            message: "No authenticated organization principal",
          }),
          req.id,
        );
      }

      const param = paramOrganizationId(req);
      if (param && param !== claim) {
        return denyWith(
          reply,
          new AppError({
            code: "FORBIDDEN",
            message: "Organization scope mismatch",
            // No PII; both are organization_id UUIDs.
            details: { path_organization_id: param, principal_organization_id: claim },
          }),
          req.id,
        );
      }

      // A disabled organization is closed on every route, to every caller.
      // Read here, once the caller is known to reach this organization.
      if ((await readStatus(claim)) === "disabled") {
        return denyWith(reply, errors.organizationDisabled(claim), req.id);
      }

      req.organizationId = claim;
      return undefined;
    };
    return describeGuard(guard, { kind: "organization_scope" });
  });
};

export default fp(plugin, {
  name: "organization-scope",
  fastify: "5.x",
});

export { claimOrganizationId };
