/**
 * Plugin Fastify — the organization actor: who is acting inside an
 * organization, whatever the way in.
 *
 * `app.requireOrganizationActor()` is a preHandler that accepts two kinds of
 * caller and sets `req.orgActor` for both:
 *
 *   1. A person presented by a partner, with an embed access token in
 *      `Authorization: Bearer`. The token's payload is decoded WITHOUT being
 *      trusted, only to choose the path: when its `aud` is exactly the embed
 *      audience, it goes to `verifyEmbedAccessToken`, which accepts only
 *      HS256 with the embed secret. Any failure there is a 401. `req.auth`
 *      and `req.user` are NOT set for this kind: other code reads
 *      `req.auth.clerk_user_id` as a real login id.
 *   2. A user with a Bevox login: exactly what `requireClerkAuth()` does
 *      (the shared core `authenticateClerkLogin`, test seam included), RS256
 *      only, plus `req.orgActor`.
 *
 * Neither path accepts the other's algorithm. A token that cannot be decoded
 * goes to the login path, which refuses it. When the embedded access is off
 * (`embedEnabled()` false), the embed path is never tried: an embed token
 * falls through to the login path and is refused there.
 *
 * Routes switch to this guard one by one; every other route keeps
 * `requireClerkAuth()`. `requireOrganizationScope()` reads the organization
 * from `req.orgActor` first.
 */

import fp from "fastify-plugin";
import { decodeJwt } from "jose";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { embedEnabled } from "@/config/env.js";
import { EMBED_AUDIENCE, verifyEmbedAccessToken } from "@/modules/embed/access-token.js";
import { authenticateClerkLogin } from "@/plugins/clerk-auth.js";
import { errors } from "@/shared/errors.js";

/** What a route may read after `requireOrganizationActor()`. */
export interface OrgActor {
  kind: "bevox_user" | "partner_person";
  organization_id: string;
  /** The organization role. */
  role: string;
  /** `users.id` or `partner_people.id`: what an audit row stores. Null for a login with no local user yet. */
  actor_id: string | null;
  /** partner_person only. */
  partner_id?: string;
  /** partner_person only. */
  modules?: string[];
}

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Whether the token claims the embed audience. Decoding only: nothing here
 * is trusted, it just picks the path whose verification decides.
 */
function claimsEmbedAudience(token: string): boolean {
  try {
    return decodeJwt(token).aud === EMBED_AUDIENCE;
  } catch {
    return false;
  }
}

async function authenticate(req: FastifyRequest): Promise<void> {
  const token = bearerToken(req);
  if (token !== null && claimsEmbedAudience(token) && embedEnabled()) {
    const claims = await verifyEmbedAccessToken(token);
    req.orgActor = {
      kind: "partner_person",
      organization_id: claims.organization_id,
      role: claims.role,
      actor_id: claims.person_id,
      partner_id: claims.partner_id,
      modules: claims.modules,
    };
    return;
  }

  await authenticateClerkLogin(req);
  const auth = req.auth;
  // The core sets `req.auth` whenever it returns; checked to keep the type honest.
  if (!auth) throw errors.unauthenticated("Authentication required");
  req.orgActor = {
    kind: "bevox_user",
    organization_id: auth.organization_id,
    role: auth.role,
    actor_id: req.user?.id ?? null,
  };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.decorateRequest("orgActor", undefined);

  app.decorate("requireOrganizationActor", (): preHandlerHookHandler => {
    return async (req) => {
      await authenticate(req);
    };
  });
};

export default fp(plugin, {
  name: "organization-actor",
  fastify: "5.x",
  dependencies: ["clerk-auth"],
});
