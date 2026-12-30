/**
 * Ciclo de aprovação sobre a execução (bevox-backend/ADR-019 — supersedes hub ADR-025; PRD §5.6 Módulo 9).
 *   GET  /api/v1/organizations/:organization_id/executions?status=&suggestion_type=
 *   POST .../executions/:id/approve | /edit | /reject
 *
 * The routes are declared once, in `EXECUTION_ROUTES`: the method, the path,
 * what the route asks of a login (`minimum` and `module`) and what it does.
 * A route added here gets its guards from the mount below; none is mounted
 * beside the table.
 *
 * Who may call: a Bevox login only (a partner key and an embed access token
 * get the login's 401), with the organization role `operator` or above and
 * the `approvals` module in its effective access. The list answers what the
 * AI wrote to customers, in any status asked, and the three writes send or
 * discard it: the people who attend the business, never the professional's
 * role, which sees only its own agenda.
 *
 * Guards, in this order: `requireOrganizationActor({ loginOnly: true })`,
 * `requireOrganizationScope()`, `requireOrganizationRole()` and, on writes,
 * `requireIdempotency()`.
 *
 * The three writes are decided by the approvals' own rules
 * (`src/modules/approvals/decide.ts`), as the caller the guards established:
 * the login's membership is who decided, and the role is the one the role
 * guard read. An answer that charges or refunds asks `admin` there.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import type { DecisionCaller } from "@/modules/approvals/decide-policy.js";
import type { OrgActor } from "@/plugins/organization-actor.js";
import { errors } from "@/shared/errors.js";
import { type OrganizationRole, roleAtLeast } from "@/shared/organization-roles.js";

import {
  idParamSchema,
  orgParamSchema,
  listQuerySchema,
  editBodySchema,
  rejectBodySchema,
} from "./schemas.js";
import { approve, edit, list, reject } from "./service.js";

export interface ExecutionRouteContext {
  params: unknown;
  query: unknown;
  body: unknown;
  /** Who decides, as the guards established it. */
  caller: DecisionCaller;
}

/** The module these routes belong to. */
export const EXECUTIONS_MODULE = "approvals";

export interface ExecutionRoute {
  method: "GET" | "POST";
  /** After `/api/v1/organizations/:organization_id`, with Fastify params. */
  path: string;
  /** The least organization role that may call. */
  minimum: OrganizationRole;
  /** The module the route belongs to. */
  module: string;
  write: boolean;
  handle(ctx: ExecutionRouteContext): Promise<unknown>;
}

export const EXECUTION_ROUTES: readonly ExecutionRoute[] = [
  {
    method: "GET",
    path: "/executions",
    minimum: "operator",
    module: EXECUTIONS_MODULE,
    write: false,
    async handle({ params, query }) {
      const { organization_id } = orgParamSchema.parse(params);
      const q = listQuerySchema.parse(query);
      return list(organization_id, q.status, q.suggestion_type);
    },
  },
  {
    method: "POST",
    path: "/executions/:id/approve",
    minimum: "operator",
    module: EXECUTIONS_MODULE,
    write: true,
    async handle({ params, caller }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return approve(organization_id, id, caller);
    },
  },
  {
    method: "POST",
    path: "/executions/:id/edit",
    minimum: "operator",
    module: EXECUTIONS_MODULE,
    write: true,
    async handle({ params, body, caller }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return edit(organization_id, id, editBodySchema.parse(body), caller);
    },
  },
  {
    method: "POST",
    path: "/executions/:id/reject",
    minimum: "operator",
    module: EXECUTIONS_MODULE,
    write: true,
    async handle({ params, body, caller }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return reject(organization_id, id, rejectBodySchema.parse(body), caller);
    },
  },
];

/**
 * The caller of one of these routes, from what the guards set: the login's
 * membership is the author, and the role is the one the role guard read,
 * never the token's. `loginId` is kept only for the refund of an approved
 * answer, which still names its approver by it; no decision records it.
 */
export function executionsCaller(
  actor: OrgActor | undefined,
  role: OrganizationRole | "partner" | undefined,
  loginId: string | null,
): DecisionCaller {
  if (!actor || actor.kind !== "bevox_user" || !actor.actor_id || !role || role === "partner") {
    throw errors.unauthenticated("Authentication required");
  }
  return {
    author: { kind: "user", userId: actor.actor_id },
    atLeast: (minimum) => roleAtLeast(role, minimum),
    // Nothing these routes take asks a second module.
    hasModule: () => false,
    ...(loginId ? { loginId } : {}),
  };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const actor = app.requireOrganizationActor({ loginOnly: true });
  const scope = app.requireOrganizationScope();
  const idempotency = app.requireIdempotency();

  for (const route of EXECUTION_ROUTES) {
    const role = app.requireOrganizationRole({ minimum: route.minimum, module: route.module });
    app.route({
      method: route.method,
      url: `/api/v1/organizations/:organization_id${route.path}`,
      preHandler: route.write ? [actor, scope, role, idempotency] : [actor, scope, role],
      handler: async (req, reply) => {
        const answer = await route.handle({
          params: req.params,
          query: req.query,
          body: req.body,
          caller: executionsCaller(req.orgActor, req.orgRole, req.auth?.clerk_user_id ?? null),
        });
        return reply.status(200).send(answer);
      },
    });
  }
};

export const executionsRoutes = plugin;
