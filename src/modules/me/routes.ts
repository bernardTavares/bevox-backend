/**
 * The login's own routes: a Bevox login, without an organization in the
 * path.
 *
 *  - GET /api/v1/me   "who am I": the person of the login, the memberships
 *                     it sees with the access of each active one, and
 *                     whether it may create its own organization (`Me`)
 *
 * Guard: `requireLogin()` (src/plugins/clerk-auth.ts): the login only (a
 * partner key, an embed access token and a staff token answer 401), then the
 * per-login rate limit (`ME_RATE_LIMIT`, scope `login`), then the person of
 * the login, made at its first call (403 `email_not_verified`, 409
 * `login_conflict`, 502 when Clerk cannot be asked). Declarations only: the
 * rules are the service's (`service.ts`).
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import type { RateLimitConfig } from "@/plugins/rate-limit.js";
import { errors } from "@/shared/errors.js";

import { toMe } from "./schemas.js";
import { getMe } from "./service.js";

/** The per-login rate limit of the login's own routes. */
export const ME_RATE_LIMIT: RateLimitConfig = { max: 60, windowSeconds: 60 };

/** The routes of this module, as the contract test reads them. */
export const ME_ROUTES = [{ method: "GET", path: "/api/v1/me" }] as const;

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get(
    "/api/v1/me",
    { preHandler: [app.requireLogin({ limit: ME_RATE_LIMIT })] },
    async (req, reply) => {
      const person = req.loginPerson;
      // The guard always sets it; a route without it is a server fault.
      if (!person) throw errors.internal("me: the login's person is not on the request");
      return reply.send(toMe(await getMe(person)));
    },
  );
};

export const meRoutes = plugin;
