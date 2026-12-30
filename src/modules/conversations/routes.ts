/**
 * The routes of the conversations that wait for a person: every route of the
 * table (`route-table.ts`) under
 * `/api/v1/organizations/:organization_id/conversations`.
 *
 * The door is the one the approvals use (`mountPersonRoutes`,
 * `person-routes.ts`), with the `conversations` module. Who may call: a Bevox
 * login and a person presented by a partner (embed access token). Guards, in
 * this order:
 *
 *  1. `requireOrganizationActor()`;
 *  2. the person guard (`requirePerson`): a partner key is refused, 403
 *     `FORBIDDEN` with `details.reason` `person_required`, before the scope,
 *     the role and anything of a conversation is read;
 *  3. `requireOrganizationScope()`;
 *  4. `requireOrganizationRole({ minimum, module: "conversations" })` with
 *     the route's minimum: the professional's role reaches no route, and
 *     neither does a caller without the module;
 *  5. on a write, `requireIdempotency()`.
 *
 * No address of these routes is logged with its query string.
 *
 * The staff's own routes over a conversation
 * (`/api/v1/staff/conversations/...`) are another door and are not mounted
 * here.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { mountPersonRoutes } from "./person-routes.js";
import { CONVERSATIONS_MODULE } from "./policy.js";
import { CONVERSATION_ROUTES } from "./route-table.js";

export const CONVERSATIONS_ORGANIZATION_PREFIX =
  "/api/v1/organizations/:organization_id/conversations";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  mountPersonRoutes(app, {
    prefix: CONVERSATIONS_ORGANIZATION_PREFIX,
    module: CONVERSATIONS_MODULE,
    routes: CONVERSATION_ROUTES,
  });
};

export const conversationsRoutes = plugin;
