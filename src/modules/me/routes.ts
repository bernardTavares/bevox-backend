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
 *  - GET /api/v1/me/deletion          what the deletion of the login's own
 *                                     account would do, or where it stands
 *                                     (`MeDeletionPreview`)
 *  - POST /api/v1/me/deletion         deletes the account
 *                                     (`MeDeletionRequest`); 200 `deleted`,
 *                                     or 202 `pending` while the login is
 *                                     still to be deleted at the identity
 *                                     provider (`MeDeletionResult`)
 *
 * Guard: `requireLogin()` (src/plugins/clerk-auth.ts): the login only (a
 * partner key, an embed access token and a staff token answer 401), then the
 * per-login rate limit (`ME_RATE_LIMIT`, scope `login`; the creation has a
 * tighter one of its own, `ME_CREATE_RATE_LIMIT`, and so has the deletion,
 * `ME_DELETE_RATE_LIMIT`), then the person of
 * the login, made at its first call (403 `email_not_verified`, 409
 * `login_conflict`, 502 when Clerk cannot be asked). A write then takes
 * `requireIdempotency()` (the `Idempotency-Key` header is required), whose
 * record is the person's here. Declarations only: the rules are the
 * service's (`service.ts`).
 *
 * A login whose account was deleted is 401 on every route here but the two
 * of the deletion, which let it through (`admitDeletedAccount`) and answer
 * where the deletion stands.
 *
 * The request of a deletion refuses in this order, and each guard is where
 * it is for that: the login guard (401, the 502 of the key set, 429); the
 * proof of a recent sign-in (403 `reverification_required`), before the
 * idempotency guard, so that neither a missing key nor a recorded answer
 * comes before it; the `Idempotency-Key` and the body (400); then the
 * service's own (502 when the login could not be deleted at the provider,
 * 409 `deletion_plan_changed`).
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import type { LoginPersonRow } from "@/modules/team/repository.js";
import type { RateLimitConfig } from "@/plugins/rate-limit.js";
import { errors } from "@/shared/errors.js";

import {
  MeDeletionRequestSchema,
  MeLanguageUpdateSchema,
  MeOrganizationCreateSchema,
  toMe,
  toMeDeletionPreview,
  toMeDeletionResult,
  toMeOrganizationCreated,
  toMePerson,
} from "./schemas.js";
import {
  changeLanguage,
  createOwnOrganization,
  getMe,
  type LoginSubject,
  previewDeletion,
  requestDeletion,
  requireRecentProof,
} from "./service.js";

/** The per-login rate limit of the login's own routes. */
export const ME_RATE_LIMIT: RateLimitConfig = { max: 60, windowSeconds: 60 };

/** The per-login rate limit of the creation, counted apart from the other routes. */
export const ME_CREATE_RATE_LIMIT: RateLimitConfig = { max: 5, windowSeconds: 60 };
const ME_CREATE_RATE_LIMIT_SCOPE = "login_create_organization";

/** The per-login rate limit of the deletion of the account, counted apart too. */
export const ME_DELETE_RATE_LIMIT: RateLimitConfig = { max: 3, windowSeconds: 60 };
const ME_DELETE_RATE_LIMIT_SCOPE = "login_delete_account";

/** The routes of this module, as the contract test reads them. */
export const ME_ROUTES = [
  { method: "GET", path: "/api/v1/me" },
  { method: "PATCH", path: "/api/v1/me" },
  { method: "POST", path: "/api/v1/me/organizations" },
  { method: "GET", path: "/api/v1/me/deletion" },
  { method: "POST", path: "/api/v1/me/deletion" },
] as const;

/** The person the guard put on the request; a route without it is a server fault. */
function loginPersonOf(req: FastifyRequest): LoginPersonRow {
  if (!req.loginPerson) throw errors.internal("me: the login's person is not on the request");
  return req.loginPerson;
}

/**
 * Who asks about a deletion: the person the guard put on the request, or, on
 * a route that admits it, the person whose account was deleted.
 */
function loginSubjectOf(req: FastifyRequest): LoginSubject {
  const clerkUserId = req.auth?.clerk_user_id;
  const person = req.loginPerson ?? req.deletedLoginPerson;
  if (!clerkUserId || !person) {
    throw errors.internal("me: the login's person is not on the request");
  }
  return {
    personId: person.id,
    clerkUserId,
    deletion: req.deletedLoginPerson ? req.deletedLoginPerson.deletion : null,
  };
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

  // The two routes of the deletion answer a deleted account too.
  const deletionRead = {
    preHandler: [app.requireLogin({ limit: ME_RATE_LIMIT, admitDeletedAccount: true })],
  };
  const deletionWrite = {
    preHandler: [
      app.requireLogin({
        limit: ME_DELETE_RATE_LIMIT,
        limitScope: ME_DELETE_RATE_LIMIT_SCOPE,
        admitDeletedAccount: true,
      }),
      // Before the idempotency guard: see the order in the file's comment.
      async (req: FastifyRequest) => requireRecentProof(req.auth),
      app.requireIdempotency(),
    ],
  };

  app.get("/api/v1/me/deletion", deletionRead, async (req, reply) => {
    return reply.send(toMeDeletionPreview(await previewDeletion(loginSubjectOf(req))));
  });

  app.post("/api/v1/me/deletion", deletionWrite, async (req, reply) => {
    const body = MeDeletionRequestSchema.parse(req.body);
    const result = await requestDeletion(loginSubjectOf(req), body.confirm_organization_ids);
    return reply.code(result.state === "deleted" ? 200 : 202).send(toMeDeletionResult(result));
  });
};

export const meRoutes = plugin;
