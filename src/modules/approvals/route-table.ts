/**
 * Every route of the approvals, once. The table is mounted by `routes.ts`
 * under `/api/v1/organizations/:organization_id/approvals`, which adds the
 * guards and builds the caller.
 *
 * | Method and path   | Minimum  | Answer                                  |
 * |-------------------|----------|-----------------------------------------|
 * | GET (none)        | operator | 200 a page of the answers that wait     |
 * | GET /summary      | operator | 200 the counts                          |
 * | GET /:id          | operator | 200 one answer, with its conversation   |
 * | POST /:id/approve | operator | 200 what the approval did               |
 * | POST /:id/edit    | operator | 200 what the edit did                   |
 * | POST /:id/reject  | operator | 200 what the rejection did              |
 *
 * The table is two lists, joined at the end: the reads, written here, and
 * the decisions (`DECISION_ROUTES`, `decide.route-lines.ts`). A route enters
 * the list of what it does, never a mount.
 *
 * Every route belongs to the module `approvals`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * (the role guard). A partner key reaches none (`requirePerson`, in the
 * mount). The minimum of each route comes from the rules
 * (`APPROVALS_MINIMUM`, `policy.ts`).
 *
 * `write` says that the route writes: the mount puts the idempotency guard
 * on it.
 *
 * Each `handle` parses what it takes with the schemas of `schemas.ts` (a bad
 * one throws the Zod error, which the error handler answers with 400
 * `INVALID_INPUT` before anything is read), calls its service and answers
 * with a function that builds the answer field by field.
 */
import { DECISION_ROUTES } from "./decide.route-lines.js";
import { APPROVALS_MINIMUM, type ApprovalsCaller } from "./policy.js";
import { countApprovals, listApprovals, readApproval } from "./queue.js";
import { approvalListQuerySchema, approvalParamsSchema } from "./schemas.js";

export interface ApprovalRouteContext {
  /** The organization of the path, as the scope guard set it. */
  organizationId: string;
  params: unknown;
  query: unknown;
  body: unknown;
  caller: ApprovalsCaller;
}

export interface ApprovalRoute {
  method: "GET" | "POST";
  /** After the table's prefix, with Fastify params. Empty for the queue itself. */
  path: string;
  minimum: (typeof APPROVALS_MINIMUM)["read" | "decide"];
  /** Whether the route writes; a write takes the idempotency guard. */
  write: boolean;
  handle(ctx: ApprovalRouteContext): Promise<{ status: 200; body: unknown }>;
}

/** The queue, its count and one answer: they write nothing. */
const READS: readonly ApprovalRoute[] = [
  {
    method: "GET",
    path: "",
    minimum: APPROVALS_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const page = approvalListQuerySchema.parse(query);
      return { status: 200, body: await listApprovals(organizationId, page, caller) };
    },
  },
  {
    method: "GET",
    path: "/summary",
    minimum: APPROVALS_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return { status: 200, body: await countApprovals(organizationId, caller) };
    },
  },
  {
    method: "GET",
    path: "/:id",
    minimum: APPROVALS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const { id } = approvalParamsSchema.parse(params);
      return { status: 200, body: await readApproval(organizationId, id, caller) };
    },
  },
];

/** Approve, edit and reject: each writes, and is decided under the answer's lock. */
const DECISIONS: readonly ApprovalRoute[] = DECISION_ROUTES;

export const APPROVAL_ROUTES: readonly ApprovalRoute[] = Object.freeze([...READS, ...DECISIONS]);
