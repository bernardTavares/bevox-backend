/**
 * The two rate limits of a partner's server, shared by every way a partner
 * key comes in (the partner routes and the partner path of the organization
 * actor):
 *
 *  - `perAddress`: at most PARTNER_IP_RATE_LIMIT_PER_MINUTE requests per
 *    minute per network address, run before the key is checked, to slow
 *    down guessing;
 *  - `perCredential`: at most PARTNER_RATE_LIMIT_PER_MINUTE requests per
 *    minute per key, run once `req.partner` is set.
 *
 * Each limit counts in one Redis bucket per address (`partner-ip`) or per
 * credential (`partner`), whichever route the request went to: a key has one
 * budget across all of them. Both maxima are read on each request, so a
 * change of the environment applies without rebuilding the routes. The
 * limiter is built on first use, so `app.requireRateLimit` (rate-limit
 * plugin) need only exist by the first request.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";

import { env } from "@/config/env.js";
import { errors } from "@/shared/errors.js";

/** Requests per minute per network address on the partner routes. */
export const PARTNER_IP_RATE_LIMIT_PER_MINUTE = 300;

const WINDOW_SECONDS = 60;

type Scope = (req: FastifyRequest) => { scope: string; id: string };

export type PartnerRateLimit = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** Runs a preHandler, callback or async style, as a promise. */
function runPreHandler(
  app: FastifyInstance,
  handler: preHandlerHookHandler,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => (err ? reject(err) : resolve());
    const result: unknown = handler.call(app, req, reply, done);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      (result as Promise<unknown>).then(() => resolve(), reject);
    }
  });
}

/**
 * A rate limit whose maximum is read on each request. One limiter per
 * distinct maximum, built on first use.
 */
function rateLimitPerMinute(
  app: FastifyInstance,
  max: () => number,
  resolveScope: Scope,
): PartnerRateLimit {
  const limiters = new Map<number, preHandlerHookHandler>();
  return async (req, reply) => {
    const limit = max();
    let limiter = limiters.get(limit);
    if (!limiter) {
      limiter = app.requireRateLimit({
        limit: { max: limit, windowSeconds: WINDOW_SECONDS },
        resolveScope,
      });
      limiters.set(limit, limiter);
    }
    await runPreHandler(app, limiter, req, reply);
  };
}

/** The per-address and the per-key limits, as preHandlers. */
export function partnerRateLimits(app: FastifyInstance): {
  perAddress: PartnerRateLimit;
  perCredential: PartnerRateLimit;
} {
  return {
    perAddress: rateLimitPerMinute(
      app,
      () => PARTNER_IP_RATE_LIMIT_PER_MINUTE,
      (req) => ({ scope: "partner-ip", id: req.ip }),
    ),
    perCredential: rateLimitPerMinute(
      app,
      () => env().PARTNER_RATE_LIMIT_PER_MINUTE,
      (req) => {
        // Placed after the key check; without a partner it is a server fault.
        if (!req.partner) throw errors.internal("partner rate limit before the partner key");
        return { scope: "partner", id: req.partner.credential_id };
      },
    ),
  };
}
