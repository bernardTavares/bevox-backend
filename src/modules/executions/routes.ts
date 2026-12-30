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
 * get the login's 401), with the organization role `operator` or above. The
 * list answers what the AI wrote to customers, in any status asked, and the
 * three writes send or discard it: the people who attend the business, never
 * the professional's role, which sees only its own agenda. No module is asked
 * today (`module: null`); a route that comes to belong to one says it in its
 * line of the table.
 *
 * Guards, in this order: `requireOrganizationActor({ loginOnly: true })`,
 * `requireOrganizationScope()`, `requireOrganizationRole()` and, on writes,
 * `requireIdempotency()`.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import type { OrganizationRole } from "@/shared/organization-roles.js";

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
  /** The login's id at the identity provider, as the approval's record keeps it. */
  clerkUserId: string | null;
}

export interface ExecutionRoute {
  method: "GET" | "POST";
  /** After `/api/v1/organizations/:organization_id`, with Fastify params. */
  path: string;
  /** The least organization role that may call. */
  minimum: OrganizationRole;
  /** The module the route belongs to, or `null` while it belongs to none. */
  module: string | null;
  write: boolean;
  handle(ctx: ExecutionRouteContext): Promise<unknown>;
}

export const EXECUTION_ROUTES: readonly ExecutionRoute[] = [
  {
    method: "GET",
    path: "/executions",
    minimum: "operator",
    module: null,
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
    module: null,
    write: true,
    async handle({ params, clerkUserId }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return approve(organization_id, id, clerkUserId);
    },
  },
  {
    method: "POST",
    path: "/executions/:id/edit",
    minimum: "operator",
    module: null,
    write: true,
    async handle({ params, body, clerkUserId }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return edit(organization_id, id, editBodySchema.parse(body), clerkUserId);
    },
  },
  {
    method: "POST",
    path: "/executions/:id/reject",
    minimum: "operator",
    module: null,
    write: true,
    async handle({ params, body, clerkUserId }) {
      const { organization_id, id } = idParamSchema.parse(params);
      return reject(organization_id, id, rejectBodySchema.parse(body), clerkUserId);
    },
  },
];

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
          clerkUserId: req.auth?.clerk_user_id ?? null,
        });
        return reply.status(200).send(answer);
      },
    });
  }
};

export const executionsRoutes = plugin;
