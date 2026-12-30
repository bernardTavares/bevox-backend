/**
 * C2 Google — endpoints org-scoped do CLIENTE (Clerk + organization-scope):
 *   GET  .../calendars/:id/google/connect      → authorize_url
 *   GET  .../calendars/:id/google/connections   → lista de conexões
 *   POST .../google/connections/:cid/disconnect → revoga (tenant-checked)
 *
 * Lexicon ADR-021: organization/organizationId (zero workspace/account/tenant).
 *
 * Who may call: a Bevox login only, with the organization role `admin` or
 * above and the module `agenda` in its effective access. Linking a calendar
 * to an account outside the business, and cutting that link, is the
 * administration's; so is reading which accounts are linked, since no screen
 * of the reception reads it. Guards: `requireOrganizationActor({ loginOnly:
 * true })`, `requireOrganizationScope()`, `requireOrganizationRole()`.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { errors } from "@/shared/errors.js";

import { buildAuthorizeUrl, revokeConnection } from "./oauth.js";
import * as repo from "./repository.js";

const uuid = z.string().uuid();
const calIdParam = z.object({ organization_id: uuid, id: uuid });
const connectQuery = z.object({ professional_id: uuid.optional() });
const disconnectParam = z.object({
  organization_id: uuid,
  connection_id: uuid,
});

/** What every route of the link to Google asks of a login. */
export const GOOGLE_ACCESS = { minimum: "admin", module: "agenda" } as const;

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const scoped = {
    preHandler: [
      app.requireOrganizationActor({ loginOnly: true }),
      app.requireOrganizationScope(),
      app.requireOrganizationRole(GOOGLE_ACCESS),
    ],
  };
  const B = "/api/v1/organizations/:organization_id";

  app.get(`${B}/calendars/:id/google/connect`, scoped, async (req, reply) => {
    const { organization_id, id } = calIdParam.parse(req.params);
    const q = connectQuery.parse(req.query ?? {});
    // The login's own id: the actor guard of a route of the login alone goes
    // through the login guard's core, which always sets `req.auth`.
    const authorizeUrl = await buildAuthorizeUrl({
      organizationId: organization_id,
      calendarId: id,
      professionalId: q.professional_id ?? null,
      userId: req.auth!.clerk_user_id,
    });
    return reply.status(200).send({ authorize_url: authorizeUrl });
  });

  app.get(`${B}/calendars/:id/google/connections`, scoped, async (req, reply) => {
    const { organization_id, id } = calIdParam.parse(req.params);
    return reply.status(200).send({ data: await repo.listConnections(organization_id, id) });
  });

  app.post(`${B}/google/connections/:connection_id/disconnect`, scoped, async (req, reply) => {
    const { organization_id, connection_id } = disconnectParam.parse(req.params);
    // Tenant check: a conexão DEVE pertencer à organization do principal.
    // Sem isto, revoke cross-org seria possível (IDOR).
    const conn = await repo.findConnectionById(connection_id);
    if (!conn || conn.organization_id !== organization_id) {
      throw errors.notFound("CalendarProviderConnection", connection_id);
    }
    await revokeConnection(connection_id);
    return reply.status(200).send({ ok: true });
  });
};

export const googleRoutes = plugin;
