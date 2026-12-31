/**
 * Fastify plugin — authentication of an integration partner's server by its
 * partner key (`Authorization: Bearer bvxp_<prefix>_<secret>`).
 *
 * `app.requirePartner()` returns a preHandler that:
 *   1. reads the bearer key;
 *   2. checks its format (a malformed key never reaches the database);
 *   3. finds the credential by the key's public prefix and compares the
 *      SHA-256 of the whole key with the stored one, in constant time;
 *   4. refuses a revoked credential and a disabled partner;
 *   5. sets `req.partner = { id, public_id, credential_id, credential_prefix }`;
 *   6. records the credential's `last_used_at`, at most once a minute,
 *      without holding the response; a failure there is logged at warn level
 *      with the credential id only.
 *
 * Every refusal is the same 401 `UNAUTHENTICATED` with the same message,
 * whatever the reason, so a caller learns nothing about which part was
 * wrong. When the prefix is unknown the hash is still compared, against a
 * fixed value, so the two cases cost about the same. Nothing about the key
 * (not even its prefix) is ever logged or put in an error.
 *
 * The steps are `authenticatePartner`, shared with the partner path of
 * `requireOrganizationActor()` (organization-actor plugin), so both refuse
 * and accept exactly alike. The lookup and the touch are options so that unit
 * tests run without a database; the server registers the plugin with the
 * defaults.
 */

import fp from "fastify-plugin";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { getDb } from "@/db/client.js";
import { hashPartnerKey, parsePartnerKey, sameHash } from "@/modules/partners/keys.js";
import {
  findActiveCredentialByPrefix,
  type PartnerCredentialLookupRow,
  touchCredentialLastUsed,
} from "@/modules/partners/repository.js";
import { errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

/** The one message of every refusal. */
export const PARTNER_AUTH_REFUSAL = "A valid partner key is required";

// Compared against when the prefix is unknown: the SHA-256 of no real key.
const DUMMY_HASH = hashPartnerKey("bvxp_unknown-prefix-placeholder");

const BEARER = /^Bearer (\S+)$/;

export interface PartnerPrincipal {
  /** The partner's id (UUID). */
  id: string;
  /** The partner's public id (`ptn_...`). */
  public_id: string;
  /** The credential (key) the request was made with. */
  credential_id: string;
  /**
   * The key's public prefix: what an audit row records of the key. Never
   * logged, never in an error.
   */
  credential_prefix: string;
}

export interface PartnerAuthOptions {
  /** Finds the credential of a key prefix. Default: the partners repository. */
  lookup?: (prefix: string) => Promise<PartnerCredentialLookupRow | null>;
  /** Records that the credential was used. Default: the partners repository. */
  touch?: (credentialId: string) => Promise<void>;
}

/** The one refusal of a partner key. */
export function refusePartnerKey() {
  return errors.unauthenticated(PARTNER_AUTH_REFUSAL);
}

/** The lookup and the touch, with their defaults. */
export interface PartnerAuthDeps {
  lookup: (prefix: string) => Promise<PartnerCredentialLookupRow | null>;
  touch: (credentialId: string) => Promise<void>;
}

/** The options with their defaults (the partners repository). */
export function partnerAuthDeps(opts: PartnerAuthOptions = {}): PartnerAuthDeps {
  return {
    lookup: opts.lookup ?? ((prefix) => findActiveCredentialByPrefix(getDb(), prefix)),
    touch: opts.touch ?? ((credentialId) => touchCredentialLastUsed(getDb(), credentialId)),
  };
}

/**
 * The core of the partner guard, shared by `requirePartner()` and the
 * partner path of `requireOrganizationActor()`: steps 1 to 6 above. Sets
 * `req.partner` and returns it; throws the one refusal on any failure.
 */
export async function authenticatePartner(
  req: FastifyRequest,
  deps: PartnerAuthDeps,
): Promise<PartnerPrincipal> {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? BEARER.exec(header) : null;
  if (!match) throw refusePartnerKey();
  const key = match[1]!;

  const parsed = parsePartnerKey(key);
  if (!parsed) throw refusePartnerKey();

  const row = await deps.lookup(parsed.prefix);
  const matches = sameHash(hashPartnerKey(key), row?.key_hash ?? DUMMY_HASH);
  if (!row || !matches) throw refusePartnerKey();
  if (row.revoked_at !== null || row.partner_status !== "active") throw refusePartnerKey();

  const principal: PartnerPrincipal = {
    id: row.partner_id,
    public_id: row.partner_public_id,
    credential_id: row.credential_id,
    credential_prefix: parsed.prefix,
  };
  req.partner = principal;

  const credentialId = row.credential_id;
  // Not awaited: the answer does not wait for this write, and a failure
  // (even a synchronous one) only logs.
  void Promise.resolve()
    .then(() => deps.touch(credentialId))
    .catch(() => {
      req.log.warn(
        { credential_id: credentialId },
        "partner credential last_used_at update failed",
      );
    });
  return principal;
}

const plugin: FastifyPluginAsync<PartnerAuthOptions> = async (
  app: FastifyInstance,
  opts: PartnerAuthOptions,
) => {
  const deps = partnerAuthDeps(opts);

  app.decorateRequest("partner", undefined);

  app.decorate("requirePartner", (): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req) => {
      await authenticatePartner(req, deps);
    };
    return describeGuard(guard, { kind: "partner_key" });
  });
};

export default fp(plugin, {
  name: "partner-auth",
  fastify: "5.x",
});
