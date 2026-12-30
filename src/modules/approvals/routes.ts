/**
 * The routes of the approvals: every route of the table (`route-table.ts`)
 * under `/api/v1/organizations/:organization_id/approvals`.
 *
 * The door is the one of the two areas that show a conversation
 * (`mountPersonRoutes`, `src/modules/conversations/person-routes.ts`), with
 * the `approvals` module. Who may call: a Bevox login and a person presented
 * by a partner (embed access token). Guards, in this order:
 *
 *  1. `requireOrganizationActor()`;
 *  2. the person guard (`requirePerson`): a partner key is refused, 403
 *     `FORBIDDEN` with `details.reason` `person_required`, before the scope,
 *     the role and anything of an answer or of a conversation is read;
 *  3. `requireOrganizationScope()`;
 *  4. `requireOrganizationRole({ minimum, module: "approvals" })` with the
 *     route's minimum: the professional's role reaches no route, and neither
 *     does a caller without the module;
 *  5. on a decision, `requireIdempotency()`.
 *
 * No address of these routes is logged with its query string, and the caller
 * a handler receives is the login's membership or the partner's person, with
 * the role the role guard established: all of it is that door's.
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";

import {
  mountPersonRoutes,
  personCaller,
  requestWithoutQuery,
} from "@/modules/conversations/person-routes.js";

import { APPROVALS_MODULE, type ApprovalsCaller } from "./policy.js";
import { APPROVAL_ROUTES } from "./route-table.js";

export const APPROVALS_ORGANIZATION_PREFIX = "/api/v1/organizations/:organization_id/approvals";

export { requestWithoutQuery };

/** The caller of a route, from what the actor and role guards set. */
export function organizationApprovalsCaller(req: FastifyRequest): ApprovalsCaller {
  return personCaller(req, APPROVALS_MODULE);
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  mountPersonRoutes(app, {
    prefix: APPROVALS_ORGANIZATION_PREFIX,
    module: APPROVALS_MODULE,
    routes: APPROVAL_ROUTES,
  });
};

export const approvalsRoutes = plugin;
