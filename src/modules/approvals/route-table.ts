/**
 * Every route of the approvals, once. The table is mounted by `routes.ts`
 * under `/api/v1/organizations/:organization_id/approvals`, which adds the
 * guards and builds the caller.
 *
 * The table is two lists, joined at the end: the reads (the queue, its count
 * and one answer with its conversation) and the decisions (approve, edit,
 * reject). A route enters the list of what it does, never a mount.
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
import type { APPROVALS_MINIMUM, ApprovalsCaller } from "./policy.js";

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
const READS: readonly ApprovalRoute[] = [];

/** Approve, edit and reject. */
const DECISIONS: readonly ApprovalRoute[] = [];

export const APPROVAL_ROUTES: readonly ApprovalRoute[] = Object.freeze([...READS, ...DECISIONS]);
