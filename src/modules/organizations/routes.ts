/**
 * HTTP routes — organizations module (PRD §10.1). The PRD prose module is
 * `workspaces`; built as `organizations` with `:organization_id` per
 * ADR-021. Mutations also requireIdempotency.
 *
 *  - GET/PATCH  /api/v1/organizations/:organization_id
 *  - GET/PATCH  /api/v1/organizations/:organization_id/settings
 *  - GET        /api/v1/organizations/:organization_id/users
 *  - GET        /api/v1/organizations/:organization_id/onboarding
 *  - POST       /api/v1/organizations/:organization_id/onboarding/advance
 *
 * Who may call (requireOrganizationActor, then requireOrganizationScope):
 *
 * | Route                              | Bevox login | partner's person | partner key |
 * |------------------------------------|-------------|------------------|-------------|
 * | GET the organization               | yes         | yes              | yes         |
 * | PATCH the organization             | yes         | no (403)         | yes         |
 * | GET/PATCH settings                 | yes         | no (403)         | yes         |
 * | GET onboarding, POST advance       | yes         | no (403)         | yes         |
 * | GET users                          | yes, `admin`| no (401)         | no (401)    |
 *
 * A Bevox login and a partner's person get in only with an active membership
 * in the organization (the login guard and the actor guard check it). The
 * users list answers the team's names and e-mails, so it also asks what the
 * team's list asks: the role `admin` and the module `team`
 * (requireOrganizationRole).
 *
 * Every write passes its author (the user or the partner with its key's
 * prefix) to the service, which records it in the audit trail. The
 * organization is answered without its partner fields (`toOrganizationView`).
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import { TEAM_MODULE } from "@/modules/team/route-table.js";
import { errors } from "@/shared/errors.js";

import type { OrganizationAuthor } from "./policy.js";
import {
  onboardingAdvanceSchema,
  organizationIdParamSchema,
  organizationPatchSchema,
  settingsPatchSchema,
  toOrganizationView,
} from "./schemas.js";
import {
  advanceOnboardingStage,
  fetchOnboarding,
  fetchOrganization,
  fetchSettings,
  fetchUsers,
  patchOrganization,
  patchSettings,
} from "./service.js";

/**
 * Only a Bevox login and a partner with its key: a partner's person reads the
 * organization and nothing else of this module.
 */
async function userOrPartnerOnly(req: FastifyRequest): Promise<void> {
  const kind = req.orgActor?.kind;
  if (kind !== "bevox_user" && kind !== "partner") {
    throw errors.forbidden("This route is not open to an embedded person");
  }
}

/** Who is writing, as the audit trail records it. */
function authorOf(req: FastifyRequest): OrganizationAuthor {
  const actor = req.orgActor;
  if (actor?.kind === "partner" && actor.partner_id && actor.credential_prefix) {
    return {
      kind: "partner",
      partnerId: actor.partner_id,
      credentialPrefix: actor.credential_prefix,
    };
  }
  if (actor?.kind === "bevox_user") return { kind: "user", userId: actor.actor_id };
  throw errors.forbidden("This route is not open to an embedded person");
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const actor = app.requireOrganizationActor();
  const scope = app.requireOrganizationScope();

  // The organization read: a Bevox login, a partner's person or a partner.
  const readByAnyActor = { preHandler: [actor, scope] };
  // A Bevox login or a partner; a partner's person gets 403.
  const read = { preHandler: [actor, userOrPartnerOnly, scope] };
  const write = { preHandler: [actor, userOrPartnerOnly, scope, app.requireIdempotency()] };
  // The users list: a Bevox login only, with what the team's list asks.
  const teamLoginRead = {
    preHandler: [
      app.requireOrganizationActor({ loginOnly: true }),
      scope,
      app.requireOrganizationRole({ minimum: "admin", module: TEAM_MODULE }),
    ],
  };

  app.get("/api/v1/organizations/:organization_id", readByAnyActor, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.status(200).send(toOrganizationView(await fetchOrganization(organization_id)));
  });

  app.patch("/api/v1/organizations/:organization_id", write, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const patch = organizationPatchSchema.parse(req.body);
    const updated = await patchOrganization(organization_id, patch, authorOf(req));
    return reply.status(200).send(toOrganizationView(updated));
  });

  app.get("/api/v1/organizations/:organization_id/settings", read, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.status(200).send(await fetchSettings(organization_id));
  });

  app.patch("/api/v1/organizations/:organization_id/settings", write, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    const patch = settingsPatchSchema.parse(req.body);
    return reply.status(200).send(await patchSettings(organization_id, patch, authorOf(req)));
  });

  app.get("/api/v1/organizations/:organization_id/users", teamLoginRead, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.status(200).send(await fetchUsers(organization_id));
  });

  app.get("/api/v1/organizations/:organization_id/onboarding", read, async (req, reply) => {
    const { organization_id } = organizationIdParamSchema.parse(req.params);
    return reply.status(200).send(await fetchOnboarding(organization_id));
  });

  app.post(
    "/api/v1/organizations/:organization_id/onboarding/advance",
    write,
    async (req, reply) => {
      const { organization_id } = organizationIdParamSchema.parse(req.params);
      const { stage } = onboardingAdvanceSchema.parse(req.body);
      return reply
        .status(200)
        .send(await advanceOnboardingStage(organization_id, stage, authorOf(req)));
    },
  );
};

export const organizationsRoutes = plugin;
