/**
 * Every route of an organization's professionals, once, mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/professionals`.
 *
 * | Method and path | `PROFESSIONALS_MINIMUM` of | Answer            |
 * |-----------------|----------------------------|-------------------|
 * | GET    (none)   | read                       | 200 `{ items }`   |
 * | POST   (none)   | create                     | 201 the card      |
 * | GET    /:id     | read                       | 200 the card      |
 * | PATCH  /:id     | update                     | 200 the card      |
 * | DELETE /:id     | deactivate                 | 200 `{ ok }`      |
 *
 * Every route belongs to the module `professionals`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * and the route's minimum role (the role guard); a partner key reaches every
 * one. Every minimum comes from `PROFESSIONALS_MINIMUM` (`policy.ts`).
 *
 * **A new route is one more entry of `PROFESSIONALS_ROUTES`**, with its line
 * in `PROFESSIONALS_MINIMUM`: the mount gives it the guards, and the contract
 * test (test/unit/openapi-professionals-contract.test.ts) compares the table
 * with the contract. A route with a body that is not a POST or a PATCH (a
 * PUT) is a write like the others; the mount asks an `Idempotency-Key` only
 * of the two methods the guard covers.
 *
 * Each `handle` parses the params, the query and the body with the schemas
 * of `schemas.ts` (a bad one throws the Zod error, which the error handler
 * answers with 400 `INVALID_INPUT` before the service runs), calls the
 * service and builds the answer with the `to*` builder. No rule lives here,
 * and no answer is a row of the database passed on: a professional's e-mail
 * and phone never leave.
 *
 * A deactivation takes no body: one that is sent is not read.
 */
import { PROFESSIONALS_MINIMUM, type ProfessionalsCaller } from "./policy.js";
import {
  professionalCreateSchema,
  professionalIdParamsSchema,
  professionalListQuerySchema,
  professionalPatchSchema,
  toProfessionalCard,
  toProfessionalDeactivated,
  toProfessionalList,
} from "./schemas.js";
import {
  createProfessional,
  deactivateProfessional,
  getProfessional,
  listProfessionals,
  updateProfessional,
} from "./service.js";

export interface ProfessionalsRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: ProfessionalsCaller;
}

export interface ProfessionalsRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** After `/professionals`, with Fastify params: `/:id`; empty for the collection itself. */
  path: string;
  minimum: "operator" | "admin";
  write: boolean;
  handle(ctx: ProfessionalsRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

function professionalIdOf(params: Record<string, string>): string {
  return professionalIdParamsSchema.parse(params).id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

export const PROFESSIONALS_ROUTES: readonly ProfessionalsRoute[] = Object.freeze([
  {
    method: "GET",
    path: "",
    minimum: PROFESSIONALS_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      // No page: an organization has few professionals.
      const filters = professionalListQuerySchema.parse(query ?? {});
      return ok(toProfessionalList(await listProfessionals(organizationId, filters, caller)));
    },
  },
  {
    method: "POST",
    path: "",
    minimum: PROFESSIONALS_MINIMUM.create,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = professionalCreateSchema.parse(body);
      const view = await createProfessional(organizationId, input, caller);
      return { status: 201, body: toProfessionalCard(view) };
    },
  },
  {
    method: "GET",
    path: "/:id",
    minimum: PROFESSIONALS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const view = await getProfessional(organizationId, professionalIdOf(params), caller);
      return ok(toProfessionalCard(view));
    },
  },
  {
    method: "PATCH",
    path: "/:id",
    minimum: PROFESSIONALS_MINIMUM.update,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const professionalId = professionalIdOf(params);
      const patch = professionalPatchSchema.parse(body);
      const view = await updateProfessional(organizationId, professionalId, patch, caller);
      return ok(toProfessionalCard(view));
    },
  },
  {
    method: "DELETE",
    path: "/:id",
    minimum: PROFESSIONALS_MINIMUM.deactivate,
    write: true,
    async handle({ organizationId, params, caller }) {
      await deactivateProfessional(organizationId, professionalIdOf(params), caller);
      return ok(toProfessionalDeactivated());
    },
  },
]);
