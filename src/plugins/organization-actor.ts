/**
 * Plugin Fastify — the organization actor: who is acting inside an
 * organization, whatever the way in.
 *
 * `app.requireOrganizationActor()` is a preHandler that accepts three kinds
 * of caller and sets `req.orgActor` for each. The path is chosen by the
 * shape of the bearer value, before anything is trusted:
 *
 *   1. A partner's server, with its partner key (a value that starts with
 *      the key's head, `bvxp_`). Never tried as a JWT. The key goes through
 *      the partner guard's own core (`authenticatePartner`: any failure is
 *      its one 401), then the per-key rate limit the partner routes use
 *      (`partnerRateLimits`), then the organization in the path
 *      (`:organization_id`): it must be a UUID, belong to this partner and
 *      not be deleted. Otherwise the same 404 "not found", whether it is
 *      another partner's, has no partner or does not exist. A route without
 *      `:organization_id` refuses the key with the same 401, before any
 *      lookup. Sets `req.partner` too; `req.auth` and `req.user` are NOT set.
 *   2. A person presented by a partner, with an embed access token. The
 *      token's payload is decoded WITHOUT being trusted, only to choose the
 *      path: when its `aud` is exactly the embed audience, it goes to
 *      `verifyEmbedAccessToken`, which accepts only HS256 with the embed
 *      secret. Any failure there is a 401. Then the person's membership (the
 *      `partner_people` row of the token's subject, partner and organization,
 *      and its membership) must be `active`, on every route, so a person
 *      disabled in the organization is refused on the next request even
 *      where no role guard runs: otherwise the same 403 the role guard gives.
 *      One read, kept as `req.partnerPersonAccess` for the role guard.
 *      `req.auth` and `req.user` are NOT set for this kind: other code reads
 *      `req.auth.clerk_user_id` as a real login id.
 *   3. A user with a Bevox login: exactly what `requireClerkAuth()` does
 *      (the shared core `authenticateClerkLogin`, test seam included), RS256
 *      only, which admits the login only with an active membership in the
 *      organization of the request (the path's), plus `req.orgActor`, whose
 *      organization is that same one (the path's, as for a partner key).
 *
 * No path accepts another's credential. A token that cannot be decoded goes
 * to the login path, which refuses it. When the embedded access is off
 * (`embedEnabled()` false), the embed path is never tried: an embed token
 * falls through to the login path and is refused there. The partner path
 * does not depend on the embedded access.
 *
 * Routes switch to this guard one by one; every other route keeps
 * `requireClerkAuth()`. `requireOrganizationScope()` reads the organization
 * from `req.orgActor` first. Which kinds a route serves is the route's own
 * check, after this guard; a route of the login alone asks for
 * `{ loginOnly: true }`, and the other two credentials are not even tried.
 *
 * The credential lookup, its touch, the organization's owner and a partner's
 * person's stored access are options so that unit tests run without a
 * database; the server registers the plugin with the defaults.
 */

import fp from "fastify-plugin";
import { decodeJwt } from "jose";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { embedEnabled } from "@/config/env.js";
import { EMBED_AUDIENCE, verifyEmbedAccessToken } from "@/modules/embed/access-token.js";
import { getOrganizationOwner } from "@/modules/organizations/repository.js";
import { looksLikePartnerKey } from "@/modules/partners/keys.js";
import { findPartnerPersonAccess } from "@/modules/team/repository.js";
import { partnerRateLimits, type PartnerRateLimit } from "@/modules/partners/rate-limits.js";
import { authenticateClerkLogin } from "@/plugins/clerk-auth.js";
import {
  authenticatePartner,
  partnerAuthDeps,
  type PartnerAuthDeps,
  type PartnerAuthOptions,
  refusePartnerKey,
} from "@/plugins/partner-auth.js";
import type { ReadPartnerPersonAccess } from "@/plugins/organization-role.js";
import { errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

/** What a route may read after `requireOrganizationActor()`. */
export interface OrgActor {
  kind: "bevox_user" | "partner_person" | "partner";
  organization_id: string;
  /** The organization role. Empty for a partner: it is not a person of the organization. */
  role: string;
  /**
   * The login's membership id in the organization, `partner_people.id` or
   * `partners.id`: what an audit row stores. Never null since a login is let
   * through only with an active membership; kept nullable for older readers.
   */
  actor_id: string | null;
  /** partner_person and partner only. */
  partner_id?: string;
  /** partner_person only. */
  modules?: string[];
  /** partner only: the prefix of the key the request came with. */
  credential_prefix?: string;
}

/** An organization's partner and status (`getOrganizationOwner`). */
export interface OrganizationOwner {
  partner_id: string | null;
  status: string;
}

/** What a route asks of the guard. */
export interface OrganizationActorRequirement {
  /**
   * Only a Bevox login: a partner key and an embed access token are not
   * tried, and get the 401 the login path gives whatever is not a login.
   * Default: every kind.
   */
  loginOnly?: boolean;
}

export interface OrganizationActorOptions {
  /** The partner key's lookup and touch. Default: the partners repository. */
  partnerAuth?: PartnerAuthOptions;
  /** Reads an organization's partner and status. Default: the organizations repository. */
  readOrganizationOwner?: (organizationId: string) => Promise<OrganizationOwner | null>;
  /**
   * Reads the stored access of a partner's person (its membership). Default:
   * `findPartnerPersonAccess` (the team repository).
   */
  readPartnerPersonAccess?: ReadPartnerPersonAccess;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function pathOrganizationId(req: FastifyRequest): string | undefined {
  const params = req.params as Record<string, unknown> | undefined;
  const value = params?.["organization_id"];
  return typeof value === "string" ? value : undefined;
}

interface PartnerPath {
  deps: PartnerAuthDeps;
  perCredential: PartnerRateLimit;
  readOwner: (organizationId: string) => Promise<OrganizationOwner | null>;
}

/** The partner path: the key, its rate limit, then an organization of its own. */
async function authenticatePartnerActor(
  req: FastifyRequest,
  reply: FastifyReply,
  path: PartnerPath,
): Promise<void> {
  const organizationId = pathOrganizationId(req);
  // The key opens only routes that name the organization.
  if (organizationId === undefined) throw refusePartnerKey();

  const partner = await authenticatePartner(req, path.deps);
  await path.perCredential(req, reply);

  const owner = UUID.test(organizationId) ? await path.readOwner(organizationId) : null;
  if (!owner || owner.partner_id !== partner.id || owner.status === "deleted") {
    throw errors.notFound("Organization", organizationId);
  }
  req.orgActor = {
    kind: "partner",
    organization_id: organizationId,
    role: "",
    actor_id: partner.id,
    partner_id: partner.id,
    credential_prefix: partner.credential_prefix,
  };
}

/**
 * The login path: the core admits the login only with an active membership in
 * the organization of the request (the path's; the token's claim only on a
 * route without one) and sets `req.user` to that membership.
 */
async function authenticateLoginActor(req: FastifyRequest): Promise<void> {
  await authenticateClerkLogin(req);
  const auth = req.auth;
  const user = req.user;
  // The core sets both whenever it returns; checked to keep the type honest.
  if (!auth || !user) throw errors.unauthenticated("Authentication required");
  req.orgActor = {
    kind: "bevox_user",
    organization_id: user.organization_id,
    role: auth.role,
    actor_id: user.id,
  };
}

async function authenticate(
  req: FastifyRequest,
  reply: FastifyReply,
  partnerPath: PartnerPath,
  readPartnerPersonAccess: ReadPartnerPersonAccess,
): Promise<void> {
  const token = bearerToken(req);
  if (token !== null && looksLikePartnerKey(token)) {
    await authenticatePartnerActor(req, reply, partnerPath);
    return;
  }

  if (token !== null && claimsEmbedAudience(token) && embedEnabled()) {
    const claims = await verifyEmbedAccessToken(token);
    // The person's membership must be active on every route, with or without
    // the role guard: one read, kept for the role guard. A failed read
    // throws and goes through untouched (a server error, never a pass).
    const stored = await readPartnerPersonAccess(
      claims.organization_id,
      claims.person_id,
      claims.partner_id,
    );
    if (!stored || stored.status !== "active") throw errors.noActiveAccess("person");
    req.partnerPersonAccess = { organization_id: claims.organization_id, access: stored };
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

  await authenticateLoginActor(req);
}

const plugin: FastifyPluginAsync<OrganizationActorOptions> = async (
  app: FastifyInstance,
  opts: OrganizationActorOptions,
) => {
  const partnerPath: PartnerPath = {
    deps: partnerAuthDeps(opts.partnerAuth),
    perCredential: partnerRateLimits(app).perCredential,
    readOwner: opts.readOrganizationOwner ?? getOrganizationOwner,
  };
  const readPartnerPersonAccess = opts.readPartnerPersonAccess ?? findPartnerPersonAccess;

  app.decorateRequest("orgActor", undefined);
  app.decorateRequest("partnerPersonAccess", undefined);

  app.decorate(
    "requireOrganizationActor",
    (requirement: OrganizationActorRequirement = {}): preHandlerHookHandler => {
      if (requirement.loginOnly === true) {
        // One function for every route of the login alone: a guard of its own
        // each time, so each is described as what its route asked.
        const loginOnly: preHandlerHookHandler = async (req) => {
          await authenticateLoginActor(req);
        };
        return describeGuard(loginOnly, { kind: "organization_actor", loginOnly: true });
      }
      const guard: preHandlerHookHandler = async (req, reply) => {
        await authenticate(req, reply, partnerPath, readPartnerPersonAccess);
      };
      return describeGuard(guard, { kind: "organization_actor", loginOnly: false });
    },
  );
};

export default fp(plugin, {
  name: "organization-actor",
  fastify: "5.x",
  dependencies: ["clerk-auth"],
});
