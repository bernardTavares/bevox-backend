/**
 * Every route of an organization's services, once. The table is mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/services`, which
 * adds the guards and builds the caller.
 *
 * | Method and path          | Minimum  | Answer                         |
 * |--------------------------|----------|--------------------------------|
 * | GET    (none)            | operator | 200 `{ items }`, by name       |
 * | POST   (none)            | admin    | 201 the service                |
 * | GET    /:id              | operator | 200 the service                |
 * | PATCH  /:id              | admin    | 200 the service                |
 * | DELETE /:id              | admin    | 200 `{ ok }` (deactivates)     |
 * | GET    /:id/professionals| operator | 200 `{ items }`, as linked     |
 *
 * Every route belongs to the module `services`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * (the role guard). The minimum of each route comes from the rules
 * (`SERVICES_MINIMUM`, `policy.ts`).
 *
 * The rules are the service's (`service.ts`); each `handle` parses the
 * params, the query and the body with the schemas of `schemas.ts` (a bad one
 * throws the Zod error, which the error handler answers with 400
 * `INVALID_INPUT` before the service runs), calls the service and builds the
 * answer with the `to*` builder. A deactivation takes no body: whatever comes
 * with it is not read.
 */
import { z } from "zod";

import { SERVICES_MINIMUM, type ServicesCaller } from "./policy.js";
import {
  serviceCreateSchema,
  serviceListQuerySchema,
  servicePatchSchema,
  toService,
  toServiceDeactivated,
  toServiceList,
  toServiceProfessionalList,
} from "./schemas.js";
import {
  createService,
  deactivateService,
  getService,
  listServiceProfessionals,
  listServices,
  updateService,
} from "./service.js";

export interface ServiceRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: ServicesCaller;
}

export interface ServiceRoute {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** After `/services`, with Fastify params: `/:id/professionals`. Empty for the collection. */
  path: string;
  minimum: "operator" | "admin";
  write: boolean;
  handle(ctx: ServiceRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The module a login and a partner's person must have been given to reach these routes. */
export const SERVICES_MODULE = "services";

const serviceParamsSchema = z.object({ id: z.string().uuid() });

function serviceIdOf(params: Record<string, string>): string {
  return serviceParamsSchema.parse(params).id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

export const SERVICE_ROUTES: readonly ServiceRoute[] = Object.freeze([
  {
    method: "GET",
    path: "",
    minimum: SERVICES_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      // No page: an organization has few services.
      const filters = serviceListQuerySchema.parse(query ?? {});
      return ok(toServiceList(await listServices(organizationId, filters, caller)));
    },
  },
  {
    method: "POST",
    path: "",
    minimum: SERVICES_MINIMUM.create,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = serviceCreateSchema.parse(body);
      const created = await createService(organizationId, input, caller);
      return { status: 201, body: toService(created) };
    },
  },
  {
    method: "GET",
    path: "/:id",
    minimum: SERVICES_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toService(await getService(organizationId, serviceIdOf(params), caller)));
    },
  },
  {
    method: "PATCH",
    path: "/:id",
    minimum: SERVICES_MINIMUM.update,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const serviceId = serviceIdOf(params);
      const patch = servicePatchSchema.parse(body);
      return ok(toService(await updateService(organizationId, serviceId, patch, caller)));
    },
  },
  {
    method: "DELETE",
    path: "/:id",
    minimum: SERVICES_MINIMUM.deactivate,
    write: true,
    async handle({ organizationId, params, caller }) {
      await deactivateService(organizationId, serviceIdOf(params), caller);
      return ok(toServiceDeactivated());
    },
  },
  {
    method: "GET",
    path: "/:id/professionals",
    minimum: SERVICES_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const rows = await listServiceProfessionals(organizationId, serviceIdOf(params), caller);
      return ok(toServiceProfessionalList(rows));
    },
  },
]);
