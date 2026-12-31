/**
 * Fastify plugin — authentication of Bevox's own embed server by the embed
 * service secret (`Authorization: Bearer <EMBED_SERVICE_SECRET>`).
 *
 * `app.requireEmbedService()` returns a preHandler that compares the bearer
 * value with the configured secret in constant time: both sides are hashed
 * with SHA-256 and the hashes compared with `timingSafeEqual`, so neither the
 * length of the secret nor a matching prefix shows in the timing, and a value
 * of another length never throws.
 *
 * A missing, malformed or wrong header, and any call while no secret is
 * configured, answer the same 401 `UNAUTHENTICATED` with one fixed message.
 * Neither the secret nor what the caller sent is ever logged or put in an
 * error. A route that is off without the embed configuration checks that
 * first (501), before this guard.
 *
 * The secret is read on each request through an option, so that unit tests
 * run without an environment; the server registers the plugin with the
 * default, `env().EMBED_SERVICE_SECRET`.
 */

import { createHash, timingSafeEqual } from "node:crypto";

import fp from "fastify-plugin";
import type { FastifyInstance, FastifyPluginAsync, preHandlerHookHandler } from "fastify";

import { env } from "@/config/env.js";
import { errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

/** The one message of every refusal. */
export const EMBED_SERVICE_REFUSAL = "A valid embed service secret is required";

const BEARER = /^Bearer (\S+)$/;

export interface EmbedServiceAuthOptions {
  /** The configured secret, read on each request. Default: `EMBED_SERVICE_SECRET`. */
  secret?: () => string | undefined;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Whether `candidate` is `secret`, in constant time whatever their lengths. */
export function sameSecret(candidate: string, secret: string): boolean {
  return timingSafeEqual(digest(candidate), digest(secret));
}

const plugin: FastifyPluginAsync<EmbedServiceAuthOptions> = async (
  app: FastifyInstance,
  opts: EmbedServiceAuthOptions,
) => {
  const readSecret = opts.secret ?? (() => env().EMBED_SERVICE_SECRET);

  app.decorate("requireEmbedService", (): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req) => {
      const secret = readSecret();
      const header = req.headers.authorization;
      const match = typeof header === "string" ? BEARER.exec(header) : null;
      if (!secret || !match) throw errors.unauthenticated(EMBED_SERVICE_REFUSAL);
      if (!sameSecret(match[1]!, secret)) throw errors.unauthenticated(EMBED_SERVICE_REFUSAL);
    };
    return describeGuard(guard, { kind: "embed_service" });
  });
};

export default fp(plugin, {
  name: "embed-service-auth",
  fastify: "5.x",
});
