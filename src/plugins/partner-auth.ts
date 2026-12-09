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
 *   5. sets `req.partner = { id, public_id, credential_id }`;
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
 * The lookup and the touch are options so that unit tests run without a
 * database; the server registers the plugin with the defaults.
 */

import fp from "fastify-plugin";
import type { FastifyInstance, FastifyPluginAsync, preHandlerHookHandler } from "fastify";

import { getDb } from "@/db/client.js";
import { hashPartnerKey, parsePartnerKey, sameHash } from "@/modules/partners/keys.js";
import {
  findActiveCredentialByPrefix,
  type PartnerCredentialLookupRow,
  touchCredentialLastUsed,
} from "@/modules/partners/repository.js";
import { errors } from "@/shared/errors.js";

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
}

export interface PartnerAuthOptions {
  /** Finds the credential of a key prefix. Default: the partners repository. */
  lookup?: (prefix: string) => Promise<PartnerCredentialLookupRow | null>;
  /** Records that the credential was used. Default: the partners repository. */
  touch?: (credentialId: string) => Promise<void>;
}

function refuse() {
  return errors.unauthenticated(PARTNER_AUTH_REFUSAL);
}

const plugin: FastifyPluginAsync<PartnerAuthOptions> = async (
  app: FastifyInstance,
  opts: PartnerAuthOptions,
) => {
  const lookup = opts.lookup ?? ((prefix) => findActiveCredentialByPrefix(getDb(), prefix));
  const touch = opts.touch ?? ((credentialId) => touchCredentialLastUsed(getDb(), credentialId));

  app.decorateRequest("partner", undefined);

  app.decorate("requirePartner", (): preHandlerHookHandler => {
    return async (req) => {
      const header = req.headers.authorization;
      const match = typeof header === "string" ? BEARER.exec(header) : null;
      if (!match) throw refuse();
      const key = match[1]!;

      const parsed = parsePartnerKey(key);
      if (!parsed) throw refuse();

      const row = await lookup(parsed.prefix);
      const matches = sameHash(hashPartnerKey(key), row?.key_hash ?? DUMMY_HASH);
      if (!row || !matches) throw refuse();
      if (row.revoked_at !== null || row.partner_status !== "active") throw refuse();

      req.partner = {
        id: row.partner_id,
        public_id: row.partner_public_id,
        credential_id: row.credential_id,
      };

      const credentialId = row.credential_id;
      // Not awaited: the answer does not wait for this write, and a failure
      // (even a synchronous one) only logs.
      void Promise.resolve()
        .then(() => touch(credentialId))
        .catch(() => {
          req.log.warn(
            { credential_id: credentialId },
            "partner credential last_used_at update failed",
          );
        });
    };
  });
};

export default fp(plugin, {
  name: "partner-auth",
  fastify: "5.x",
});
