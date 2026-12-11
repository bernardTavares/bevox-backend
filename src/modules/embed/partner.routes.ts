/**
 * Partner routes of the embedded access, called by a partner's server with
 * its partner key.
 *
 *  - POST /api/v1/partner/embed-grants   a one-time grant for a person
 *
 * Guards, in this order:
 *   1. the feature is configured (`embedEnabled()`), else 501 before anything;
 *   2. at most PARTNER_IP_RATE_LIMIT_PER_MINUTE requests per minute per
 *      network address, before the key is checked, to slow down guessing;
 *   3. the partner key (`app.requirePartner()`);
 *   4. at most PARTNER_RATE_LIMIT_PER_MINUTE requests per minute per key.
 * Then the body is parsed (invalid: 400) and the grant created (201).
 *
 * Both limits are read on each request, so a change of the environment
 * applies without rebuilding the routes.
 */
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { embedEnabled, env } from "@/config/env.js";
import { errors } from "@/shared/errors.js";

import { createGrant } from "./grants.js";
import { embedGrantRequestSchema } from "./schemas.js";

/** Requests per minute per network address on the partner routes. */
export const PARTNER_IP_RATE_LIMIT_PER_MINUTE = 300;

const WINDOW_SECONDS = 60;

type Scope = (req: FastifyRequest) => { scope: string; id: string };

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
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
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

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const featureOn = async (): Promise<void> => {
    if (!embedEnabled()) {
      throw errors.notImplemented("Embedded access", { reason: "not configured" });
    }
  };
  const perAddress = rateLimitPerMinute(
    app,
    () => PARTNER_IP_RATE_LIMIT_PER_MINUTE,
    (req) => ({ scope: "partner-ip", id: req.ip }),
  );
  const perCredential = rateLimitPerMinute(
    app,
    () => env().PARTNER_RATE_LIMIT_PER_MINUTE,
    (req) => ({ scope: "partner", id: req.partner!.credential_id }),
  );

  app.post(
    "/api/v1/partner/embed-grants",
    { preHandler: [featureOn, perAddress, app.requirePartner(), perCredential] },
    async (req, reply) => {
      const body = embedGrantRequestSchema.parse(req.body);
      const grant = await createGrant(req.partner!, body, new Date());
      return reply.code(201).send(grant);
    },
  );
};

export const partnerEmbedRoutes = plugin;
