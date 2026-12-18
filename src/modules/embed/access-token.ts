/**
 * The embed access token: what a redeemed grant gives the embedded screens,
 * to act for one person of a partner in one organization.
 *
 * A JWT HS256 signed with `EMBED_JWT_SECRET` (its own secret, not the staff
 * one), audience `bevox-embed`, `sub` = the person (`partner_people.id`), and
 * the claims `partner_id`, `organization_id`, `role`, `modules` and `hidden`.
 * A redeem signs the person's effective access (`grants.ts`): the role,
 * the modules and the hidden parts (a flat list of part names, such as
 * `faq.import`: a part's name says its module). It lives
 * `EMBED_ACCESS_TTL_SECONDS` from the `now` it was signed at.
 *
 * Verification pins the algorithm (HS256) and the audience, requires `exp`
 * and `sub`, and checks the type of every claim and the value of `role`.
 * Every refusal is the same 401 with one fixed message: it never repeats the
 * token nor the library's reason.
 */

import { jwtVerify, SignJWT } from "jose";

import { env } from "@/config/env.js";
import { errors } from "@/shared/errors.js";

import { EMBED_ROLES, type EmbedRole } from "./schemas.js";

export const EMBED_AUDIENCE = "bevox-embed";

/** The one message of every refusal of an embed access token. */
export const EMBED_ACCESS_REFUSAL = "A valid embed access token is required";

// Allowed difference between the clocks of two servers.
const CLOCK_TOLERANCE_SECONDS = 5;

export interface EmbedAccessClaims {
  /** The token's `sub`: the id of the `partner_people` row. */
  person_id: string;
  partner_id: string;
  organization_id: string;
  role: EmbedRole;
  modules: string[];
  /**
   * The hidden parts of the modules, by name. Optional: a token signed
   * without it (before the claim existed) is still read, without it.
   */
  hidden?: string[];
}

function secretKey(): Uint8Array | null {
  const secret = env().EMBED_JWT_SECRET;
  return secret ? new TextEncoder().encode(secret) : null;
}

function refuse() {
  return errors.unauthenticated(EMBED_ACCESS_REFUSAL);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRole(value: unknown): value is EmbedRole {
  return typeof value === "string" && (EMBED_ROLES as readonly string[]).includes(value);
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Signs an access token for the claims, issued at `now` and expiring
 * `EMBED_ACCESS_TTL_SECONDS` later (whole seconds, as in the token).
 * Throws an internal error when the secret is not configured.
 */
export async function signEmbedAccessToken(
  claims: EmbedAccessClaims,
  now: Date = new Date(),
): Promise<{ token: string; expiresAt: Date }> {
  const key = secretKey();
  if (!key) throw errors.internal("embed: the access token secret is not configured");

  const issuedAt = Math.floor(now.getTime() / 1000);
  const expiresAtSeconds = issuedAt + env().EMBED_ACCESS_TTL_SECONDS;
  const token = await new SignJWT({
    partner_id: claims.partner_id,
    organization_id: claims.organization_id,
    role: claims.role,
    modules: [...claims.modules],
    ...(claims.hidden === undefined ? {} : { hidden: [...claims.hidden] }),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(claims.person_id)
    .setAudience(EMBED_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAtSeconds)
    .sign(key);
  return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
}

/**
 * Verifies an access token and returns its claims. `now`, when given, is the
 * current date for the expiry check. Throws the same 401 for every refusal,
 * including when the secret is not configured.
 */
export async function verifyEmbedAccessToken(
  token: string,
  now?: Date,
): Promise<EmbedAccessClaims> {
  const key = secretKey();
  if (!key || typeof token !== "string" || token.length === 0) throw refuse();

  let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
  try {
    const verified = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      audience: EMBED_AUDIENCE,
      requiredClaims: ["exp", "sub"],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      ...(now ? { currentDate: now } : {}),
    });
    payload = verified.payload;
  } catch {
    // The library's reason is not passed on: it would tell a caller which
    // part of a forged token was wrong.
    throw refuse();
  }

  const { sub, partner_id, organization_id, role, modules, hidden } = payload;
  if (!isText(sub) || !isText(partner_id) || !isText(organization_id)) throw refuse();
  if (!isRole(role) || !isTextList(modules)) throw refuse();
  if (hidden !== undefined && !isTextList(hidden)) throw refuse();
  return {
    person_id: sub,
    partner_id,
    organization_id,
    role,
    modules: [...modules],
    ...(hidden === undefined ? {} : { hidden: [...hidden] }),
  };
}
