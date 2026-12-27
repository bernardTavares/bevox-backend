/**
 * The login's own routes: a Bevox login, without an organization in the
 * path.
 *
 *  - GET /api/v1/me                   "who am I": the person of the login,
 *                                     the memberships it sees with the
 *                                     access of each active one, and whether
 *                                     it may create its own organization
 *                                     (`Me`)
 *  - PATCH /api/v1/me                 the language of the login's own person
 *                                     (`MeLanguageUpdate`); answers the
 *                                     person (`MePerson`)
 *  - POST /api/v1/me/organizations    creates the login's own organization,
 *                                     with its person as the active owner
 *                                     (`MeOrganizationCreate`); 201
 *                                     (`MeOrganizationCreated`)
 *
 * Guard: `requireLogin()` (src/plugins/clerk-auth.ts): the login only (a
 * partner key, an embed access token and a staff token answer 401), then the
 * per-login rate limit (`ME_RATE_LIMIT`, scope `login`; the creation has a
 * tighter one of its own, `ME_CREATE_RATE_LIMIT`), then the person of
 * the login, made at its first call (403 `email_not_verified`, 409
 * `login_conflict`, 502 when Clerk cannot be asked). A write then takes
 * `requireIdempotency()` (the `Idempotency-Key` header is required), whose
 * record is the person's here. Declarations only: the rules are the
 * service's (`service.ts`).
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { LoginPersonRow } from "@/modules/team/repository.js";
import type { RateLimitConfig } from "@/plugins/rate-limit.js";
import { errors } from "@/shared/errors.js";

import {
  MeLanguageUpdateSchema,
  MeOrganizationCreateSchema,
  toMe,
  toMeOrganizationCreated,
  toMePerson,
} from "./schemas.js";
import { changeLanguage, createOwnOrganization, getMe } from "./service.js";

/** The per-login rate limit of the login's own routes. */
export const ME_RATE_LIMIT: RateLimitConfig = { max: 60, windowSeconds: 60 };

/** The per-login rate limit of the creation, counted apart from the other routes. */
export const ME_CREATE_RATE_LIMIT: RateLimitConfig = { max: 5, windowSeconds: 60 };
const ME_CREATE_RATE_LIMIT_SCOPE = "login_create_organization";

/** The routes of this module, as the contract test reads them. */
export const ME_ROUTES = [
  { method: "GET", path: "/api/v1/me" },
  { method: "PATCH", path: "/api/v1/me" },
  { method: "POST", path: "/api/v1/me/organizations" },
] as const;

/** The person the guard put on the request; a route without it is a server fault. */
function loginPersonOf(req: FastifyRequest): LoginPersonRow {
  if (!req.loginPerson) throw errors.internal("me: the login's person is not on the request");
  return req.loginPerson;
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const login = app.requireLogin({ limit: ME_RATE_LIMIT });
  // The idempotency record is the person's: the login guard comes first.
  const write = { preHandler: [login, app.requireIdempotency()] };
  const create = {
    preHandler: [
      app.requireLogin({ limit: ME_CREATE_RATE_LIMIT, limitScope: ME_CREATE_RATE_LIMIT_SCOPE }),
      app.requireIdempotency(),
    ],
  };

  app.get("/api/v1/me", { preHandler: [login] }, async (req, reply) => {
    return reply.send(toMe(await getMe(loginPersonOf(req))));
  });

  app.patch("/api/v1/me", write, async (req, reply) => {
    const { language } = MeLanguageUpdateSchema.parse(req.body);
    return reply.send(toMePerson(await changeLanguage(loginPersonOf(req), language)));
  });

  app.post("/api/v1/me/organizations", create, async (req, reply) => {
    const body = MeOrganizationCreateSchema.parse(req.body);
    const created = await createOwnOrganization(loginPersonOf(req), body);
    return reply.code(201).send(toMeOrganizationCreated(created));
  });
};

export const meRoutes = plugin;
