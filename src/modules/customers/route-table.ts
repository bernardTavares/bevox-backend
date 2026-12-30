/**
 * Every route of an organization's customers, once. The table is mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/customers`, which
 * adds the guards and builds the caller.
 *
 * | Method and path | Minimum  | Answer                              |
 * |-----------------|----------|-------------------------------------|
 * | GET    (none)   | operator | 200 a page of lines, by name        |
 * | POST   /search  | operator | 200 a page of the lines a term finds|
 * | POST   (none)   | operator | 201 the card                        |
 * | GET    /:id     | operator | 200 the card                        |
 * | PATCH  /:id     | operator | 200 the card                        |
 *
 * Every route belongs to the module `customers`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * (the role guard). The minimum of each route comes from the rules
 * (`CUSTOMERS_MINIMUM`, `policy.ts`).
 *
 * `write` says that the route writes: the mount puts the idempotency guard
 * on it. The search is a POST only so that what the person typed travels in
 * the body and never in an address; it is a read, writes nothing and takes
 * no `Idempotency-Key`.
 *
 * The rules are the service's (`service.ts`); each `handle` parses the
 * params, the query and the body with the schemas of `schemas.ts` (a bad one
 * throws the Zod error, which the error handler answers with 400
 * `INVALID_INPUT` before the service runs), calls the service and builds the
 * answer with the `to*` builder. A line of a list never has more than the
 * builder gives it: the id, the name and the end of the phone.
 */
import { CUSTOMERS_MINIMUM, type CustomersCaller } from "./policy.js";
import {
  customerCreateSchema,
  customerIdParamSchema,
  customerListQuerySchema,
  customerPatchSchema,
  customerSearchSchema,
  toCustomerCard,
  toCustomerPage,
} from "./schemas.js";
import {
  createCustomer,
  getCustomer,
  listCustomers,
  searchCustomers,
  updateCustomer,
} from "./service.js";

export interface CustomerRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: CustomersCaller;
}

export interface CustomerRoute {
  method: "GET" | "POST" | "PATCH";
  /** After `/customers`, with Fastify params: `/:id`. Empty for the collection. */
  path: string;
  minimum: "operator" | "admin";
  /** Whether the route writes; a write takes the idempotency guard. */
  write: boolean;
  handle(ctx: CustomerRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

function customerIdOf(params: Record<string, string>): string {
  return customerIdParamSchema.parse(params).id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

export const CUSTOMER_ROUTES: readonly CustomerRoute[] = Object.freeze([
  {
    method: "GET",
    path: "",
    minimum: CUSTOMERS_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const { page, perPage } = customerListQuerySchema.parse(query ?? {});
      const { rows, total } = await listCustomers(organizationId, page, perPage, caller);
      return ok(toCustomerPage(rows, page, perPage, total));
    },
  },
  {
    method: "POST",
    path: "/search",
    minimum: CUSTOMERS_MINIMUM.search,
    write: false,
    async handle({ organizationId, body, caller }) {
      const { q, page, per_page } = customerSearchSchema.parse(body);
      const { rows, total } = await searchCustomers(organizationId, q, page, per_page, caller);
      return ok(toCustomerPage(rows, page, per_page, total));
    },
  },
  {
    method: "POST",
    path: "",
    minimum: CUSTOMERS_MINIMUM.create,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = customerCreateSchema.parse(body);
      const created = await createCustomer(organizationId, input, caller);
      return { status: 201, body: toCustomerCard(created) };
    },
  },
  {
    method: "GET",
    path: "/:id",
    minimum: CUSTOMERS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toCustomerCard(await getCustomer(organizationId, customerIdOf(params), caller)));
    },
  },
  {
    method: "PATCH",
    path: "/:id",
    minimum: CUSTOMERS_MINIMUM.update,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const customerId = customerIdOf(params);
      const patch = customerPatchSchema.parse(body);
      return ok(toCustomerCard(await updateCustomer(organizationId, customerId, patch, caller)));
    },
  },
]);
