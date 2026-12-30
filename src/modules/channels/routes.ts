/**
 * HTTP routes — channels module (PRD §10.1, minimal real read surface).
 *   GET /api/v1/organizations/:organization_id/channel-connections
 *
 * Who may call: a Bevox login only, with the organization role `admin` or
 * above. The connections are how the business is reached from outside, the
 * administration's to see. No module is asked: the catalog has none for the
 * channels.
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { orgParam } from "./schemas.js";
import { listConnections } from "./service.js";

/** What the channels route asks of a login. */
export const CHANNELS_ACCESS = { minimum: "admin", module: null } as const;

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const read = {
    preHandler: [
      app.requireOrganizationActor({ loginOnly: true }),
      app.requireOrganizationScope(),
      app.requireOrganizationRole(CHANNELS_ACCESS),
    ],
  };
  app.get(
    "/api/v1/organizations/:organization_id/channel-connections",
    read,
    async (req, reply) => {
      const { organization_id } = orgParam.parse(req.params);
      return reply.status(200).send(await listConnections(organization_id));
    },
  );
};

export const channelsRoutes = plugin;
