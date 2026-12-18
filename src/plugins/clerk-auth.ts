/**
 * Plugin Fastify — autenticação Clerk de usuários do produto (ADR-013).
 *
 * Verifica o JWT Clerk via JWKS remoto:
 *   - `jose` `createRemoteJWKSet(new URL(CLERK_JWKS_URL))`.
 *   - Algoritmo: APENAS RS256 (proteção contra `alg:none`/HS256 confusion).
 *   - Claims → `request.auth = { clerk_user_id, organization_id, role }`.
 *
 * Tenant identity = organizationId (canon _shared/ADR-021, accepted,
 * supersedes hub-ADR-003). The harness is organization_id-native
 * (ADR-019); the resolveOrganizationId bridge was collapsed (SP-3 Phase
 * 2). The legacy tenant token is retired — it appears nowhere.
 * `organization_id` é a identidade canônica de tenant — lido SEMPRE do
 * claim do principal autenticado, NUNCA do body.
 *
 * Local user: after the JWT is verified, the login's membership in the
 * organization of its token (`req.auth.organization_id`) is read from the
 * team (`findLocalUser`, the person whose `clerk_user_id` is the login's) and
 * set as `req.user` = `{ id, organization_id, role, email, name }`: `id` is
 * the membership's id, the login's author id in that organization; `role`
 * the membership's effective role; `name` and `email` the person's. Null
 * when the login has no membership there. `req.auth` is left as it is: it
 * is the principal's envelope. Nothing refuses a request for a missing
 * membership here; the organization role guard reads the membership itself.
 *
 * Decora `request.auth` e `request.user`. Expõe `app.requireClerkAuth()`
 * (preHandler 401). Its core, `authenticateClerkLogin`, is also the login
 * path of `requireOrganizationActor()` (organization-actor plugin).
 */

import fp from "fastify-plugin";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { env } from "@/config/env.js";
import { findLocalUser, type LocalUserRow } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";

interface ClerkAuth {
  clerk_user_id: string;
  organization_id: string;
  role: string;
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJwks(): ReturnType<typeof createRemoteJWKSet> {
  if (jwks === null) {
    const cfg = env();
    if (!cfg.CLERK_JWKS_URL) {
      throw errors.internal("CLERK_JWKS_URL is not configured");
    }
    jwks = createRemoteJWKSet(new URL(cfg.CLERK_JWKS_URL));
  }
  return jwks;
}

function claimAsString(payload: JWTPayload, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = payload[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

export async function verifyClerkJwt(token: string): Promise<ClerkAuth> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, getJwks(), {
      algorithms: ["RS256"],
      clockTolerance: "5s",
    });
    payload = verified.payload;
  } catch (err) {
    throw errors.unauthenticated(
      `Clerk JWT verification failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const clerkUserId = claimAsString(payload, "clerk_user_id", "sub");
  if (!clerkUserId) {
    throw errors.unauthenticated("Missing clerk_user_id/sub claim");
  }
  // Canonical tenant identity. Read from the principal claim, never the body.
  const organizationId = claimAsString(payload, "organization_id");
  if (!organizationId) {
    throw errors.unauthenticated("Missing organization_id claim");
  }
  const role = claimAsString(payload, "role") ?? "member";

  return { clerk_user_id: clerkUserId, organization_id: organizationId, role };
}

/**
 * The login's membership in the organization of its token, as `req.user`.
 *
 * Fail-open by design: a DB error MUST NOT 500 a request that already
 * carries a valid Clerk JWT. Logged via the request logger (the error's
 * message only, never a name or an e-mail) so a real outage is observable
 * but non-fatal.
 *
 * Returns null when:
 *   - the token's organization is not a UUID (no membership can match, and
 *     the database is not asked);
 *   - the login has no membership in that organization;
 *   - the DB query throws (treated as "not resolvable right now").
 */
async function resolveLocalUser(
  log: FastifyBaseLogger,
  organizationId: string,
  clerkUserId: string,
): Promise<LocalUserRow | null> {
  if (!UUID.test(organizationId)) return null;
  try {
    return await findLocalUser(organizationId, clerkUserId);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "clerk-auth: local user resolution failed; proceeding without req.user",
    );
    return null;
  }
}

/**
 * The login guard's core, shared by `requireClerkAuth()` and
 * `requireOrganizationActor()` (organization-actor plugin): authenticates a
 * Bevox login and sets `req.auth` and `req.user`, or throws a 401. On
 * success `req.auth` is always set.
 */
export async function authenticateClerkLogin(req: FastifyRequest): Promise<void> {
  // Test seam — honored ONLY when the explicit feature flag
  // TEST_AUTH_BYPASS_ENABLED=true is set (mirrors the
  // organization-scope test seam). Lets integration tests exercise
  // Clerk-guarded routes without a live JWKS endpoint. Read
  // process.env directly so it never depends on full config
  // validation. Defense-in-depth: the env schema additionally
  // REJECTS TEST_AUTH_BYPASS_ENABLED=true when NODE_ENV=production,
  // so a production deploy never reaches this branch even if the
  // env var is accidentally set.
  if (isTestAuthBypassEnabled()) {
    const h = req.headers["x-test-clerk-organization"];
    const v = Array.isArray(h) ? h[0] : h;
    if (typeof v === "string" && v.length > 0) {
      req.auth = {
        clerk_user_id: "test_clerk_user",
        organization_id: v,
        role: "member",
      };
      // The local user under the test seam too, so integration tests can
      // stage a person and a membership and assert `req.user` without
      // spinning up JWKS.
      req.user = await resolveLocalUser(req.log, v, req.auth.clerk_user_id);
      return;
    }
  }

  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    throw errors.unauthenticated("Missing Bearer token");
  }
  const token = header.slice("Bearer ".length).trim();
  if (token.length === 0) {
    throw errors.unauthenticated("Empty Bearer token");
  }
  req.auth = await verifyClerkJwt(token);
  // The login's membership in the token's organization (null if none).
  req.user = await resolveLocalUser(req.log, req.auth.organization_id, req.auth.clerk_user_id);
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.decorateRequest("auth", undefined);
  app.decorateRequest("user", undefined);

  app.decorate("requireClerkAuth", (): preHandlerHookHandler => {
    return async (req) => {
      await authenticateClerkLogin(req);
    };
  });
};

export default fp(plugin, {
  name: "clerk-auth",
  fastify: "5.x",
});

export { type ClerkAuth };
