/**
 * Plugin Fastify — autenticação Clerk de usuários do produto (ADR-013).
 *
 * Verifica o JWT Clerk via JWKS remoto:
 *   - `jose` `createRemoteJWKSet(new URL(CLERK_JWKS_URL))`.
 *   - A token that does not verify (signature, expiry, claims, a key id the
 *     set read does not have) is 401 `UNAUTHENTICATED`. A token whose
 *     signature could not be checked because the key set could not be read
 *     (the fetch failed or timed out, the answer was not a key set) is 502
 *     `UPSTREAM_UNAVAILABLE`, on every login guard: nothing is known about
 *     the token, and a 401 would sign everybody out during an outage. Neither
 *     answer nor its log line carries anything of the token: the log names
 *     the library's class and code only.
 *   - Algoritmo: APENAS RS256 (proteção contra `alg:none`/HS256 confusion).
 *   - `iss` checked against CLERK_ISSUER when it is set; `azp` required and
 *     checked against CLERK_AUTHORIZED_PARTIES when it is set. Neither set:
 *     neither is checked. With CLERK_ACCEPT_TOKENS_WITHOUT_AZP (off by
 *     default; it needs the issuer, the key set and the parties), a token
 *     with no `azp` at all is accepted when it has `exp` and `sid`; an `azp`
 *     that is in the token is always held to the parties.
 *   - Claims → `request.auth = { clerk_user_id, organization_id?, role }`.
 *     `organization_id` is an optional custom claim: Clerk's default session
 *     token has none.
 *
 * Tenant identity = organizationId (canon _shared/ADR-021, accepted,
 * supersedes hub-ADR-003). The harness is organization_id-native
 * (ADR-019); the resolveOrganizationId bridge was collapsed (SP-3 Phase
 * 2). The legacy tenant token is retired — it appears nowhere. Nunca do body.
 *
 * The organization of a login's request, and its membership there: once the
 * login is known, the organization of the request is the path's
 * (`:organization_id`); on a route without one, the token's
 * `organization_id` claim. A token claim that differs from the path is not a
 * refusal: the path wins and the membership decides. The login is let
 * through only with an `active` membership in that organization (the
 * membership of the person whose `clerk_user_id` is the login's). No
 * organization, no membership, one of another organization, `invited` or
 * `disabled`: the same 403 (`errors.noActiveAccess("login")`, the one the
 * role guard gives), never saying which. A failed read is a server error,
 * never a pass and never a 403. One read per request for an active member;
 * what it read is kept as `req.loginAccess` for the role guard, with the
 * membership's stored access (the profile's role and modules, the
 * adjustments) as it is stored: this guard does not check it, so an access
 * that cannot be read stops no route that does not look at it.
 *
 * Before refusing, two things can give the login its membership
 * (`src/modules/team/login-link.ts`): a login with no person yet is linked
 * to the person of its verified primary e-mail at Clerk, which changes no
 * membership (then the membership is read again, whatever came of the
 * linking: another request of the login may have done it); and a login whose
 * own membership here is `invited` with an open invitation accepts it by
 * coming in. That is the only way a login accepts an invitation, and it accepts the
 * one of the organization of the request only: the person's invitations to
 * other organizations stay open until it comes into each. An `invited`
 * membership without an open invitation, and a `disabled` one, are refused
 * as before. Of several requests of the login at once only one activates
 * the membership; the others read it again and are let in too.
 *
 * `req.user` is then that membership, `{ id, organization_id, role, email,
 * name }`: `id` is the membership's id, the login's author id in that
 * organization; `role` the membership's effective role; `name` and `email`
 * the person's. `req.auth` is left as it is: it is the principal's envelope.
 *
 * Decora `request.auth` e `request.user`. Expõe `app.requireClerkAuth()`.
 * Its core, `authenticateClerkLogin`, is also the login path of
 * `requireOrganizationActor()` (organization-actor plugin), so every
 * organization route checks a login's membership in this one place.
 *
 * The login's own routes (`/api/v1/me`), which have no organization, use
 * `app.requireLogin()` instead, in this order:
 *
 *   1. the login: the token verified exactly as above (RS256 only, through
 *      the JWKS, issuer and authorized parties when configured), or the test
 *      seam with `x-test-clerk-user`. No organization is asked and no
 *      membership is read: a token's organization claim is ignored. A partner
 *      key, an embed access token and a staff token are refused with the same
 *      401 before anything is verified (this door is the login's only);
 *   2. the per-login rate limit, when the route gives one (scope `login`, by
 *      the login's id), before anything is asked of Clerk;
 *   3. the person of the login (`ensureLoginPerson`,
 *      `src/modules/team/login-link.ts`): found, linked to the person of its
 *      verified e-mail (no invitation of that person is accepted by it), or
 *      created. No verified primary e-mail: 403
 *      `FORBIDDEN` with `details.reason` `email_not_verified`; the person of
 *      that e-mail has another login: 409 `CONFLICT` with `details.reason`
 *      `login_conflict`; Clerk not configured or failing: 502
 *      `UPSTREAM_UNAVAILABLE`, with `details.retry_after_seconds` and the
 *      `Retry-After` header when Clerk is to be asked again later (its 429
 *      pauses every login's lookup; a failed lookup is remembered for a few
 *      seconds). A refused or failed lookup is answered again from the
 *      process's memory for a short time, without Clerk. Nothing is written
 *      on a refusal;
 *   4. a person whose account was deleted (the refusal `account_deleted`
 *      of step 3, found before Clerk is asked anything): 401
 *      `UNAUTHENTICATED`, as a login that is signed out, on every route of
 *      this guard, with nothing of the person in the answer. Its token may
 *      still verify for a moment, or for as long as the identity provider
 *      has not deleted the login. Only a route that asks for it
 *      (`admitDeletedAccount`: the two routes of the deletion itself, which
 *      answer where it stands) lets such a login through, and then as
 *      `req.deletedLoginPerson` (`{ id, deletion }`), never as
 *      `req.loginPerson`: nothing of what the person was is there to read.
 *
 * On an organization route the same person is refused too: the membership
 * read leaves a deleted person out, so it gets the one 403, even when
 * somebody enabled its membership again.
 *
 * It sets `req.auth` and `req.loginPerson` (`{ id, name, email, language }`);
 * `req.user` stays unset.
 *
 * **The proof of a recent sign-in** (the last section of this file). Clerk's
 * session token says how many minutes ago the session's first factor was
 * verified (the `fva` claim: two numbers, the first and the second factor,
 * `-1` for one that was not). `firstFactorAgeMinutes` reads it, and only from
 * a token that verified: `verifyClerkJwt` gives it as
 * `auth.first_factor_age_minutes`, left out when the claim is absent,
 * malformed or negative. Nothing here decides how old is too old: the one
 * route that asks for a recent sign-in does (`src/modules/me/service.ts`).
 * In the test seam of the login's own routes, `x-test-clerk-fva` (`3,-1`)
 * stands for the claim, and only there: it is read in the branch that
 * `TEST_AUTH_BYPASS_ENABLED` opens, which the configuration refuses to load
 * in production, and never next to a real token.
 */

import fp from "fastify-plugin";
import {
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
} from "jose";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { env } from "@/config/env.js";
import { EMBED_AUDIENCE } from "@/modules/embed/access-token.js";
import { looksLikePartnerKey } from "@/modules/partners/keys.js";
import {
  acceptInvitationAtLogin,
  ensureLoginPerson,
  type LoginPersonRefusal,
  linkLoginAtFirstUse,
} from "@/modules/team/login-link.js";
import { findMembershipWithProfileByClerkUser } from "@/modules/team/repository.js";
import { enforceRateLimit, type RateLimitConfig } from "@/plugins/rate-limit.js";
import { AppError, errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

interface ClerkAuth {
  clerk_user_id: string;
  /** The token's optional claim; never the organization of a route with one in its path. */
  organization_id?: string;
  role: string;
  /**
   * Minutes since the session's first factor was verified, as the verified
   * token told it (`firstFactorAgeMinutes`); absent when it told nothing that
   * can be read.
   */
  first_factor_age_minutes?: number;
}

/** The login id of the test seam when `x-test-clerk-user` does not name one. */
const TEST_SEAM_CLERK_USER = "test_clerk_user";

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

/**
 * The identity provider's key set could not be read, so the token's
 * signature could not be checked: nothing is known about the token. Thrown
 * by the key resolver only (`getJwks`), with the library's or the network's
 * error as its cause.
 */
class KeySetUnavailable extends Error {
  constructor(cause: unknown) {
    super("The identity provider's key set could not be read", { cause });
    this.name = "KeySetUnavailable";
  }
}

let jwks: JWTVerifyGetKey | null = null;

/**
 * The key of a token, from Clerk's key set (fetched and kept by the
 * library). Two failures leave here, and they are not the same thing:
 *
 *  - the set was read and has no key for the token (`JWKSNoMatchingKey`: an
 *    unknown key id; `JWKSMultipleMatchingKeys`): the token's fault, and the
 *    library's own error goes on, to be a 401 like any token that does not
 *    verify;
 *  - anything else: the set itself could not be had. The fetch failed or
 *    timed out, the answer was not 200, was not JSON or was not a key set,
 *    or a key of the set cannot be used. `KeySetUnavailable`, to be a 502.
 *
 * Telling them apart here, where the key is resolved, does not depend on
 * which error the library or the network happens to throw for an outage.
 */
function getJwks(): JWTVerifyGetKey {
  if (jwks === null) {
    const cfg = env();
    if (!cfg.CLERK_JWKS_URL) {
      throw errors.internal("CLERK_JWKS_URL is not configured");
    }
    const set = createRemoteJWKSet(new URL(cfg.CLERK_JWKS_URL));
    jwks = async (protectedHeader, token) => {
      try {
        return await set(protectedHeader, token);
      } catch (err) {
        if (
          err instanceof joseErrors.JWKSNoMatchingKey ||
          err instanceof joseErrors.JWKSMultipleMatchingKeys
        ) {
          throw err;
        }
        throw new KeySetUnavailable(err);
      }
    };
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
  const cfg = env();
  const options: JWTVerifyOptions = { algorithms: ["RS256"], clockTolerance: "5s" };
  if (cfg.CLERK_ISSUER) options.issuer = cfg.CLERK_ISSUER;

  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, getJwks(), options);
    payload = verified.payload;
  } catch (err) {
    // The key set out of reach is not a token that does not verify: a 401
    // tells the client the person is signed out, and sends everybody to the
    // sign-in screen for an outage. 502: try again.
    if (err instanceof KeySetUnavailable) throw errors.upstreamUnavailable(err.cause);
    // The library's error is kept as the cause, for the log to name its class
    // and code; its message is not repeated to the caller.
    throw new AppError({
      code: "UNAUTHENTICATED",
      message: "Clerk JWT verification failed",
      cause: err,
    });
  }

  // The authorized party: when the parties are configured, the token must
  // name one of them. The value is never echoed back.
  //
  // One exception, only with CLERK_ACCEPT_TOKENS_WITHOUT_AZP (off by default;
  // the configuration does not load with it on and no issuer or no parties):
  // a token with no `azp` key at all, as a native app's, is let through when
  // it is a session token, with `exp` and `sid`. An `azp` that is in the
  // token, whatever its value or type, is held to the list as before.
  const parties = cfg.CLERK_AUTHORIZED_PARTIES;
  if (parties && cfg.CLERK_ACCEPT_TOKENS_WITHOUT_AZP && !("azp" in payload)) {
    if (typeof payload.exp !== "number" || !claimAsString(payload, "sid")) {
      throw errors.unauthenticated("Clerk JWT verification failed: not a session token");
    }
  } else if (parties) {
    const azp = claimAsString(payload, "azp");
    if (!azp || !parties.includes(azp)) {
      throw errors.unauthenticated("Clerk JWT verification failed: unexpected authorized party");
    }
  }

  const clerkUserId = claimAsString(payload, "clerk_user_id", "sub");
  if (!clerkUserId) {
    throw errors.unauthenticated("Missing clerk_user_id/sub claim");
  }
  // Optional: the organization of a request is the path's. Only the routes
  // without an organization in the path read this claim.
  const organizationId = claimAsString(payload, "organization_id");
  const role = claimAsString(payload, "role") ?? "member";

  return {
    clerk_user_id: clerkUserId,
    ...(organizationId === undefined ? {} : { organization_id: organizationId }),
    role,
    // The payload has verified: only here is the claim read.
    ...firstFactorAge(firstFactorAgeMinutes(payload["fva"])),
  };
}

/** The first value of a request header, when it is a non-empty string. */
function headerValue(req: FastifyRequest, name: string): string | undefined {
  const h = req.headers[name];
  const v = Array.isArray(h) ? h[0] : h;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function pathOrganizationId(req: FastifyRequest): string | undefined {
  const params = req.params as Record<string, unknown> | undefined;
  const value = params?.["organization_id"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Lets the login into the organization of the request only with an active
 * membership there, and sets `req.user` and `req.loginAccess`; throws the
 * one 403 otherwise. The organization is the path's; on a route without one
 * (the customer profile, facts and export routes, and realtime), the token's
 * claim. When a token's claim differs from the path, the path wins and the
 * membership decides: the claim is no longer a gate.
 */
async function admitToOrganization(req: FastifyRequest, auth: ClerkAuth): Promise<void> {
  const organizationId = pathOrganizationId(req) ?? auth.organization_id;
  // No organization, or one that is not a UUID (no membership can match it):
  // refused without asking the database.
  if (organizationId === undefined || !UUID.test(organizationId)) {
    throw errors.noActiveAccess("login");
  }
  // A failed read throws here and goes through untouched: a server error,
  // never a pass and never a 403.
  let membership = await findMembershipWithProfileByClerkUser(organizationId, auth.clerk_user_id);
  // No membership: maybe the login has no person yet. Linking by the login's
  // verified e-mail at Clerk (team/login-link.ts) may give it one. Linking
  // changes no membership: the one read again is still `invited` when the
  // person was invited here.
  //
  // Read again whatever the linking says it did: another request of the same
  // login, or the webhook, may have linked it since the first read, and then
  // this one finds that it has a person, or that its own lookup failed or was
  // remembered. Only the membership read decides; nothing is waited for.
  if (!membership) {
    await linkLoginAtFirstUse(auth.clerk_user_id, req.log);
    membership = await findMembershipWithProfileByClerkUser(organizationId, auth.clerk_user_id);
  }
  // The login's own person invited here, with an open invitation: coming in
  // accepts it, and only it. Nothing else accepts an invitation for a login.
  if (
    membership &&
    membership.organization_id === organizationId &&
    membership.status === "invited"
  ) {
    if (
      await acceptInvitationAtLogin(organizationId, membership.membership_id, membership.person_id)
    ) {
      membership = { ...membership, status: "active" };
    } else {
      // Not accepted by this request. Another request of the same login may
      // have accepted it a moment ago: the page that follows an invitation
      // sends several at once, and only one of them activates. Read again
      // before refusing; without an open invitation it is still `invited`.
      membership = await findMembershipWithProfileByClerkUser(organizationId, auth.clerk_user_id);
    }
  }
  if (
    !membership ||
    membership.organization_id !== organizationId ||
    membership.status !== "active"
  ) {
    throw errors.noActiveAccess("login");
  }
  req.user = {
    id: membership.membership_id,
    organization_id: membership.organization_id,
    role: membership.role,
    email: membership.email,
    name: membership.name,
  };
  req.loginAccess = {
    organization_id: membership.organization_id,
    role: membership.role,
    status: membership.status,
    // As stored, not checked: the role guard checks them on a module's route.
    profile_role: membership.profile_role,
    profile_modules: membership.profile_modules,
    adjustments: membership.adjustments,
  };
}

/**
 * The login guard's core, shared by `requireClerkAuth()` and
 * `requireOrganizationActor()` (organization-actor plugin): authenticates a
 * Bevox login (401 otherwise), sets `req.auth`, then admits it to the
 * organization of the request (403 without an active membership there) and
 * sets `req.user` and `req.loginAccess`. On success all three are set.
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
  //
  // `x-test-clerk-user` names the login (default `test_clerk_user`), so a
  // test can act as two logins; `x-test-clerk-organization` stands for the
  // token's organization claim, which only the routes without an
  // organization in the path read. Either header opens the seam. The
  // membership is checked as for a real token.
  if (isTestAuthBypassEnabled()) {
    const user = headerValue(req, "x-test-clerk-user");
    const organization = headerValue(req, "x-test-clerk-organization");
    if (user !== undefined || organization !== undefined) {
      req.auth = {
        clerk_user_id: user ?? TEST_SEAM_CLERK_USER,
        ...(organization === undefined ? {} : { organization_id: organization }),
        role: "member",
      };
      await admitToOrganization(req, req.auth);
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
  await admitToOrganization(req, req.auth);
}

// ---------------------------------------------------------------------------
// The login's own routes: no organization
// ---------------------------------------------------------------------------

/** The one refusal of a credential that is not a Bevox login, on the login's own routes. */
const NOT_A_LOGIN = "This route takes a Bevox login only";

/** The scope of the per-login rate limit of the login's own routes. */
const LOGIN_RATE_LIMIT_SCOPE = "login";

export interface RequireLoginOptions {
  /** The per-login rate limit, consumed after the token and before the person. */
  limit?: RateLimitConfig;
  /** The limit's own scope, when a route needs a tighter one apart (default `login`). */
  limitScope?: string;
  /**
   * Lets a login whose person's account was deleted through, as
   * `req.deletedLoginPerson`, instead of the 401. Only the routes that answer
   * where a deletion stands ask for it.
   */
  admitDeletedAccount?: boolean;
}

/**
 * Whether the bearer value can be a Bevox login token: an RS256 JWT that does
 * not claim the embed audience. Decoding only, nothing trusted: it only
 * keeps a partner key, an embed access token (HS256) and a staff token
 * (HS256) away from the verifier. A value that cannot be decoded is no login.
 */
function looksLikeLoginToken(token: string): boolean {
  if (looksLikePartnerKey(token)) return false;
  try {
    if (decodeProtectedHeader(token).alg !== "RS256") return false;
    const aud = decodeJwt(token).aud;
    return !(aud === EMBED_AUDIENCE || (Array.isArray(aud) && aud.includes(EMBED_AUDIENCE)));
  } catch {
    return false;
  }
}

/** The login of a request to the login's own routes (step 1 above), or the 401. */
async function authenticateLoginToken(req: FastifyRequest): Promise<ClerkAuth> {
  // The test seam, only with TEST_AUTH_BYPASS_ENABLED (see
  // `authenticateClerkLogin`): here `x-test-clerk-user` alone opens it, since
  // these routes read no organization.
  if (isTestAuthBypassEnabled()) {
    const user = headerValue(req, "x-test-clerk-user");
    if (user !== undefined) {
      return {
        clerk_user_id: user,
        role: "member",
        // The seam's stand-in for the `fva` claim; without it, no proof.
        ...firstFactorAge(testSeamFirstFactorAge(headerValue(req, "x-test-clerk-fva"))),
      };
    }
  }
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    throw errors.unauthenticated("Missing Bearer token");
  }
  const token = header.slice("Bearer ".length).trim();
  if (token.length === 0) throw errors.unauthenticated("Empty Bearer token");
  if (!looksLikeLoginToken(token)) throw errors.unauthenticated(NOT_A_LOGIN);
  const auth = await verifyClerkJwt(token);
  // The organization claim means nothing here.
  return {
    clerk_user_id: auth.clerk_user_id,
    role: auth.role,
    ...firstFactorAge(auth.first_factor_age_minutes ?? null),
  };
}

/**
 * The answer to a login that gets no person. `details` carries a code only;
 * and, when the identity provider is to be asked again later, the whole
 * seconds until then (`retry_after_seconds`).
 */
function loginPersonRefusal(refusal: LoginPersonRefusal, retryAfterSeconds?: number): AppError {
  switch (refusal) {
    case "email_not_verified":
      return errors.forbidden("The login's e-mail is not verified", { reason: refusal });
    case "login_conflict":
      return errors.conflict("The person of the login's e-mail has another login", {
        reason: refusal,
      });
    case "clerk_unavailable":
      return errors.upstreamUnavailable(
        undefined,
        retryAfterSeconds === undefined ? undefined : { retry_after_seconds: retryAfterSeconds },
      );
  }
}

/**
 * The guard of the login's own routes (see the file's comment): the login,
 * the per-login rate limit, then the person of the login. Sets `req.auth`
 * and `req.loginPerson`.
 */
export async function authenticateLogin(
  req: FastifyRequest,
  reply: FastifyReply,
  options: RequireLoginOptions = {},
): Promise<void> {
  req.auth = await authenticateLoginToken(req);
  if (options.limit) {
    await enforceRateLimit(
      reply,
      { scope: options.limitScope ?? LOGIN_RATE_LIMIT_SCOPE, id: req.auth.clerk_user_id },
      options.limit,
    );
  }
  // A failed read throws here and goes through untouched: a server error.
  const result = await ensureLoginPerson(req.auth.clerk_user_id, req.log);
  // A deleted account is signed out for good, whatever its token still says;
  // but for a route that answers where its deletion stands.
  if (!result.ok && result.refusal === "account_deleted") {
    if (options.admitDeletedAccount !== true) {
      throw errors.unauthenticated("The account of this login was deleted");
    }
    req.deletedLoginPerson = result.person;
    return;
  }
  if (!result.ok) {
    // Only an unavailable provider tells a wait: until then it is not asked
    // again, for this login or (after its 429) for any.
    const wait =
      result.refusal === "clerk_unavailable" && result.retryAfterSeconds !== undefined
        ? Math.max(1, Math.ceil(result.retryAfterSeconds))
        : undefined;
    if (wait !== undefined) void reply.header("retry-after", String(wait));
    throw loginPersonRefusal(result.refusal, wait);
  }
  req.loginPerson = result.person;
}

// ---------------------------------------------------------------------------
// The proof of a recent sign-in: the session token's `fva` claim
// ---------------------------------------------------------------------------

/**
 * Pure: the minutes since the session's first factor was verified, from the
 * `fva` claim of a session token: a list of exactly two whole numbers, the
 * age of the first factor and of the second, `-1` for a factor that was not
 * verified. Null for anything else: no claim, not such a list, a first factor
 * that was not verified. Only ever given the claim of a payload that
 * verified, or the test seam's stand-in for it.
 */
export function firstFactorAgeMinutes(claim: unknown): number | null {
  if (!Array.isArray(claim) || claim.length !== 2) return null;
  const [first, second] = claim as unknown[];
  if (typeof first !== "number" || !Number.isSafeInteger(first) || first < 0) return null;
  if (typeof second !== "number" || !Number.isSafeInteger(second) || second < -1) return null;
  return first;
}

/** The age as `ClerkAuth` carries it: the field, or nothing at all. */
function firstFactorAge(minutes: number | null): { first_factor_age_minutes?: number } {
  return minutes === null ? {} : { first_factor_age_minutes: minutes };
}

/** `x-test-clerk-fva`, written as the claim's two numbers (`3,-1`): read as the claim is. */
function testSeamFirstFactorAge(header: string | undefined): number | null {
  if (header === undefined) return null;
  const parts = header.split(",").map((part) => part.trim());
  if (!parts.every((part) => /^-?\d+$/.test(part))) return null;
  return firstFactorAgeMinutes(parts.map(Number));
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.decorateRequest("auth", undefined);
  app.decorateRequest("user", undefined);
  app.decorateRequest("loginAccess", undefined);
  app.decorateRequest("loginPerson", undefined);
  app.decorateRequest("deletedLoginPerson", undefined);

  app.decorate("requireClerkAuth", (): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req) => {
      await authenticateClerkLogin(req);
    };
    return describeGuard(guard, { kind: "login" });
  });

  app.decorate("requireLogin", (options: RequireLoginOptions = {}): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req, reply) => {
      await authenticateLogin(req, reply, options);
    };
    return describeGuard(guard, { kind: "own_login" });
  });
};

export default fp(plugin, {
  name: "clerk-auth",
  fastify: "5.x",
});

export { type ClerkAuth };
