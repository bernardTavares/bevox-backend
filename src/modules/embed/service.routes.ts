/**
 * Service routes of the embedded access, called only by Bevox's own embed
 * server with the embed service secret. Never by a partner, never from a
 * browser.
 *
 *  - POST /api/v1/embed/grants/redeem                 a code, once, for an access token
 *  - GET  /api/v1/embed/partners/:public_id/origins   the origins of a partner
 *
 * Guards, in this order:
 *   1. the feature is configured (`embedEnabled()`), else 501 before anything;
 *   2. the embed service secret (`app.requireEmbedService()`), else 401.
 * Then the redeem parses its body (invalid: 400) and redeems the code (any
 * refusal: the same 400 `EMBED_GRANT_INVALID`). The origins read never says
 * whether a partner exists: an unknown, malformed or disabled public id
 * answers an empty list.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { embedEnabled } from "@/config/env.js";
import { errors } from "@/shared/errors.js";

import { listPartnerOrigins, redeemGrant } from "./grants.js";
import { embedRedeemRequestSchema, toEmbedPartnerOrigins } from "./schemas.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const featureOn = async (): Promise<void> => {
    if (!embedEnabled()) {
      throw errors.notImplemented("Embedded access", { reason: "not configured" });
    }
  };

  app.post(
    "/api/v1/embed/grants/redeem",
    { preHandler: [featureOn, app.requireEmbedService()] },
    async (req, reply) => {
      const body = embedRedeemRequestSchema.parse(req.body);
      const access = await redeemGrant(body, new Date());
      return reply.code(200).send(access);
    },
  );

  app.get<{ Params: { public_id: string } }>(
    "/api/v1/embed/partners/:public_id/origins",
    { preHandler: [featureOn, app.requireEmbedService()] },
    async (req, reply) => {
      const origins = await listPartnerOrigins(req.params.public_id);
      return reply.code(200).send(toEmbedPartnerOrigins(origins));
    },
  );
};

export const embedServiceRoutes = plugin;
