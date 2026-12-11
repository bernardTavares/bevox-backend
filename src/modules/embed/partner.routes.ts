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
 * Both limits come from `partnerRateLimits` (`modules/partners/rate-limits.ts`)
 * and are read on each request, so a change of the environment applies
 * without rebuilding the routes.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { embedEnabled } from "@/config/env.js";
import { partnerRateLimits } from "@/modules/partners/rate-limits.js";
import { errors } from "@/shared/errors.js";

import { createGrant } from "./grants.js";
import { embedGrantRequestSchema } from "./schemas.js";

export { PARTNER_IP_RATE_LIMIT_PER_MINUTE } from "@/modules/partners/rate-limits.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const featureOn = async (): Promise<void> => {
    if (!embedEnabled()) {
      throw errors.notImplemented("Embedded access", { reason: "not configured" });
    }
  };
  const { perAddress, perCredential } = partnerRateLimits(app);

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
