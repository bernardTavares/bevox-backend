/**
 * Every FAQ route, once. The table is mounted twice: for the organization
 * (`routes.ts`, `/api/v1/organizations/:organization_id/faq`) and for the
 * staff (`staff.routes.ts`, `/api/v1/staff/organizations/:organization_id/faq`).
 * Each mount adds its own guards and builds the caller; the routes here are
 * the same on both sides.
 *
 * | Method and path                       | `FAQ_MINIMUM` of | Answer                  |
 * |---------------------------------------|------------------|-------------------------|
 * | GET   /items                          | read             | 200 page of summaries   |
 * | POST  /items                          | create           | 201 the item (`form`)   |
 * | GET   /items/:item_id                 | read             | 200 the item            |
 * | PATCH /items/:item_id                 | save             | 200 the item            |
 * | POST  /items/:item_id/submit          | submit           | 200 the item            |
 * | POST  /items/:item_id/return-to-draft | return_to_draft  | 200 the item            |
 * | POST  /items/:item_id/discard-change  | discard_change   | 200 the item            |
 * | POST  /items/:item_id/publish         | publish          | 200 the item            |
 * | POST  /items/:item_id/archive         | archive          | 200 the item            |
 * | POST  /items/:item_id/unarchive       | unarchive        | 200 the item            |
 * | POST  /items/:item_id/resync          | resync           | 200 the item            |
 * | GET   /items/:item_id/versions        | read             | 200 the versions        |
 * | POST  /items/import                   | import           | 200 the import's result |
 * | POST  /items/bulk                     | (see below)      | 200 each item's result  |
 * | GET   /categories                     | read             | 200 the categories      |
 * | GET   /summary                        | read             | 200 the counts          |
 *
 * Every minimum comes from `FAQ_MINIMUM` (`policy.ts`). The bulk route takes
 * the lowest minimum of the actions it may apply; the service then checks the
 * action's own (`publish` and `archive` need admin). Only the import has its
 * own body limit (`FAQ_IMPORT_BODY_LIMIT`).
 *
 * `FAQ_STAFF_ROUTES` holds what only the staff mount has, in the same form:
 *
 * | Method and path                       | Answer                              |
 * |---------------------------------------|-------------------------------------|
 * | POST  /resync-all                     | 200 `{ requested, reconciled }`     |
 *
 * Each `handle` parses the params, the query and the body with the schemas
 * of `schemas.ts` (a bad one throws the Zod error, which the error handler
 * answers with 400 `INVALID_INPUT` before the service runs), calls the
 * service and builds the answer with the `to*` builder. No rule lives here.
 */
import { z } from "zod";

import { paginationSchema } from "@/modules/staff-ops/schemas.js";

import { bulkTransition } from "./bulk.js";
import { importItems } from "./import.js";
import { resyncAll, resyncItem } from "./index-sync.js";
import { FAQ_MINIMUM, type FaqAction, type FaqCaller } from "./policy.js";
import {
  FAQ_BULK_ACTIONS,
  faqBaseRevisionSchema,
  faqBulkSchema,
  faqImportSchema,
  faqItemCreateSchema,
  faqItemPatchSchema,
  faqListQuerySchema,
  faqResyncSchema,
  toFaqBulkResult,
  toFaqCategories,
  toFaqImportResult,
  toFaqItem,
  toFaqItemPage,
  toFaqResyncAllResult,
  toFaqSummary,
  toFaqVersionList,
} from "./schemas.js";
import {
  createItem,
  getItem,
  listCategories,
  listItems,
  listVersions,
  saveItem,
  summarize,
  transitionItem,
} from "./service.js";

export interface FaqRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: FaqCaller;
}

export interface FaqRoute {
  method: "GET" | "POST" | "PATCH";
  /** After `/faq`, with Fastify params: `/items/:item_id/publish`. */
  path: string;
  minimum: "operator" | "admin";
  write: boolean;
  /** Only where the default body limit is too small. */
  bodyLimit?: number;
  handle(ctx: FaqRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The module a partner's person must have been given to reach these routes. */
export const FAQ_MODULE = "faq";

/** The import's body limit: 4 MiB (the server's default is 1 MiB). */
export const FAQ_IMPORT_BODY_LIMIT = 4 * 1024 * 1024;

type Transition = Exclude<FaqAction, "save">;

const itemParamsSchema = z.object({ item_id: z.string().uuid() });

function itemIdOf(params: Record<string, string>): string {
  return itemParamsSchema.parse(params).item_id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

/** The lowest minimum among the bulk actions: what the bulk route asks before the service. */
const BULK_MINIMUM: "operator" | "admin" = FAQ_BULK_ACTIONS.some(
  (action) => FAQ_MINIMUM[action] === "operator",
)
  ? "operator"
  : "admin";

function transitionRoute(segment: string, action: Transition): FaqRoute {
  return {
    method: "POST",
    path: `/items/:item_id/${segment}`,
    minimum: FAQ_MINIMUM[action],
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      const { base_revision } = faqBaseRevisionSchema.parse(body);
      const view = await transitionItem(organizationId, itemId, action, base_revision, caller);
      return ok(toFaqItem(view));
    },
  };
}

export const FAQ_ROUTES: readonly FaqRoute[] = Object.freeze([
  {
    method: "GET",
    path: "/items",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const filters = faqListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listItems(organizationId, filters, page, perPage, caller);
      return ok(toFaqItemPage(rows, page, perPage, total));
    },
  },
  {
    method: "POST",
    path: "/items",
    minimum: FAQ_MINIMUM.create,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = faqItemCreateSchema.parse(body);
      const view = await createItem(organizationId, input, "form", caller);
      return { status: 201, body: toFaqItem(view) };
    },
  },
  {
    method: "GET",
    path: "/items/:item_id",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toFaqItem(await getItem(organizationId, itemIdOf(params), caller)));
    },
  },
  {
    method: "PATCH",
    path: "/items/:item_id",
    minimum: FAQ_MINIMUM.save,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      const { base_revision, ...patch } = faqItemPatchSchema.parse(body);
      const view = await saveItem(organizationId, itemId, base_revision, patch, caller);
      return ok(toFaqItem(view));
    },
  },
  transitionRoute("submit", "submit"),
  transitionRoute("return-to-draft", "return_to_draft"),
  transitionRoute("discard-change", "discard_change"),
  transitionRoute("publish", "publish"),
  transitionRoute("archive", "archive"),
  transitionRoute("unarchive", "unarchive"),
  {
    // Sends the item to the search copy again. Not a write to the item: no
    // `base_revision`, and the body has no field (it may be absent).
    method: "POST",
    path: "/items/:item_id/resync",
    minimum: FAQ_MINIMUM.resync,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      faqResyncSchema.parse(body ?? {});
      return ok(toFaqItem(await resyncItem(organizationId, itemId, caller)));
    },
  },
  {
    method: "GET",
    path: "/items/:item_id/versions",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toFaqVersionList(await listVersions(organizationId, itemIdOf(params), caller)));
    },
  },
  {
    method: "POST",
    path: "/items/import",
    minimum: FAQ_MINIMUM.import,
    write: true,
    bodyLimit: FAQ_IMPORT_BODY_LIMIT,
    async handle({ organizationId, body, caller }) {
      const input = faqImportSchema.parse(body);
      return ok(toFaqImportResult(await importItems(organizationId, input, caller)));
    },
  },
  {
    method: "POST",
    path: "/items/bulk",
    minimum: BULK_MINIMUM,
    write: true,
    async handle({ organizationId, body, caller }) {
      const { action, items } = faqBulkSchema.parse(body);
      return ok(toFaqBulkResult(await bulkTransition(organizationId, action, items, caller)));
    },
  },
  {
    method: "GET",
    path: "/categories",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toFaqCategories(await listCategories(organizationId, caller)));
    },
  },
  {
    method: "GET",
    path: "/summary",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toFaqSummary(await summarize(organizationId, caller)));
    },
  },
] satisfies FaqRoute[]);

/**
 * The routes only the staff mount has. The organization mount never reads
 * this list.
 */
export const FAQ_STAFF_ROUTES: readonly FaqRoute[] = Object.freeze([
  {
    // Sends the whole organization to the search copy again.
    method: "POST",
    path: "/resync-all",
    minimum: FAQ_MINIMUM.resync,
    write: true,
    async handle({ organizationId, body, caller }) {
      faqResyncSchema.parse(body ?? {});
      return ok(toFaqResyncAllResult(await resyncAll(organizationId, caller)));
    },
  },
] satisfies FaqRoute[]);
