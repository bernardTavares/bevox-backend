/**
 * Every route of an organization's customers, once. The table is mounted by
 * `routes.ts` under `/api/v1/organizations/:organization_id/customers`, which
 * adds the guards and builds the caller.
 *
 * A second, small table (`CUSTOMER_LOGIN_READS`) holds the three older reads
 * without an organization in the path, mounted under `/api/v1/customers` for a
 * Bevox login only. They ask the same module, and the export asks `admin`.
 * The one older write beside them, of a fact, has a table of its own
 * (`CUSTOMER_LOGIN_WRITES`), mounted the same way.
 *
 * | Method and path          | Minimum  | Answer                               |
 * |--------------------------|----------|--------------------------------------|
 * | GET    (none)            | operator | 200 a page of lines, by name         |
 * | POST   /search           | operator | 200 a page of the lines a term finds |
 * | POST   (none)            | operator | 201 the card                         |
 * | GET    /:id              | operator | 200 the card                         |
 * | PATCH  /:id              | operator | 200 the card                         |
 * | GET    /:id/appointments | operator | 200 a page, the newest first         |
 *
 * | Login only, under `/api/v1/customers` | Minimum  | Answer             |
 * |---------------------------------------|----------|--------------------|
 * | GET    /:id/profile                   | operator | 200 card and facts |
 * | GET    /:id/facts                     | operator | 200 the facts      |
 * | GET    /:id/export                    | admin    | 200 everything     |
 * | POST   /:id/facts                     | operator | 201 the fact       |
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
import { listCustomerAppointments } from "./appointments.js";
import { CUSTOMERS_MINIMUM, type CustomersCaller } from "./policy.js";
import {
  customerAppointmentsQuerySchema,
  customerCreateSchema,
  customerIdParamSchema,
  customerListQuerySchema,
  customerPatchSchema,
  customerSearchSchema,
  factCreateSchema,
  toCustomerAppointmentPage,
  toCustomerCard,
  toCustomerExport,
  toCustomerFact,
  toCustomerFactList,
  toCustomerPage,
  toCustomerProfile,
} from "./schemas.js";
import {
  addFact,
  createCustomer,
  exportData,
  facts,
  getCustomer,
  listCustomers,
  profile,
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
  /** After the table's prefix, with Fastify params: `/:id`. Empty for the collection. */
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
  {
    method: "GET",
    path: "/:id/appointments",
    minimum: CUSTOMERS_MINIMUM.appointments,
    write: false,
    async handle({ organizationId, params, query, caller }) {
      const customerId = customerIdOf(params);
      const { page, perPage } = customerAppointmentsQuerySchema.parse(query ?? {});
      const { rows, total } = await listCustomerAppointments(
        organizationId,
        customerId,
        page,
        perPage,
        caller,
      );
      return ok(toCustomerAppointmentPage(rows, page, perPage, total));
    },
  },
]);

/**
 * The three older reads, without an organization in the path: the login's
 * own organization is the one read. Their answers are as they were, with the
 * card's fields.
 */
export const CUSTOMER_LOGIN_READS: readonly CustomerRoute[] = Object.freeze([
  {
    method: "GET",
    path: "/:id/profile",
    minimum: CUSTOMERS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const read = await profile(organizationId, customerIdOf(params), caller);
      return ok(toCustomerProfile(read.customer, read.facts));
    },
  },
  {
    method: "GET",
    path: "/:id/facts",
    minimum: CUSTOMERS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toCustomerFactList(await facts(organizationId, customerIdOf(params), caller)));
    },
  },
  {
    /**
     * DSR export (PRD §12.9, LGPD), a first form (`no-dsr-export-endpoint`):
     * `messages` and `audit_events` are always empty, nothing is signed and no
     * file is attached. To come: the messages, the audit events of the
     * customer, a signature with `Content-Disposition`, and CSV.
     */
    method: "GET",
    path: "/:id/export",
    minimum: CUSTOMERS_MINIMUM.export,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toCustomerExport(await exportData(organizationId, customerIdOf(params), caller)));
    },
  },
]);

/**
 * The one older write, without an organization in the path: a fact about a
 * customer, kept with what is known of that customer. It asks what the reads
 * beside it ask, and the mount puts the idempotency guard on it. Its body and
 * its answer are as they were.
 */
export const CUSTOMER_LOGIN_WRITES: readonly CustomerRoute[] = Object.freeze([
  {
    method: "POST",
    path: "/:id/facts",
    minimum: CUSTOMERS_MINIMUM.add_fact,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const customerId = customerIdOf(params);
      const input = factCreateSchema.parse(body);
      const fact = await addFact(organizationId, customerId, input, caller);
      return { status: 201, body: toCustomerFact(fact) };
    },
  },
]);
