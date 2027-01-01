/**
 * The three decisions of the approvals, as lines of the module's table of
 * routes: approve, edit and reject, after
 * `/api/v1/organizations/:organization_id/approvals`.
 *
 * The table (`route-table.ts`) takes this list as its decisions, and its
 * mount adds the guards: the actor (a Bevox login or a partner's person,
 * never a partner key), the scope, the role with the `approvals` module and,
 * since the three write, the idempotency guard. The mount builds the caller.
 *
 * Each line parses what it takes (a bad path or body throws the Zod error,
 * answered 400 `INVALID_INPUT` before anything is read), calls the service
 * (`decide.ts`) and answers field by field, with no text.
 */
import type { DecisionCaller } from "./decide-policy.js";
import { rejectAnswer, sendAnswer } from "./decide.js";
import {
  approveBodySchema,
  decisionParamsSchema,
  editBodySchema,
  rejectBodySchema,
  toApprovalDecision,
  toApprovalRejection,
} from "./decide.schemas.js";

/** What a line receives: the shape of the context the approvals' table hands every route. */
export interface DecisionRouteContext {
  /** The organization of the path, as the scope guard set it. */
  organizationId: string;
  params: unknown;
  body: unknown;
  caller: DecisionCaller;
}

export interface DecisionRoute {
  method: "POST";
  /** After the table's prefix, with Fastify params. */
  path: string;
  /** The least organization role that may call. */
  minimum: "operator";
  /** A decision writes: the mount puts the idempotency guard on it. */
  write: true;
  handle(ctx: DecisionRouteContext): Promise<{ status: 200; body: unknown }>;
}

export const DECISION_ROUTES: readonly DecisionRoute[] = Object.freeze([
  {
    method: "POST",
    path: "/:id/approve",
    minimum: "operator",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = decisionParamsSchema.parse(params);
      const input = approveBodySchema.parse(body);
      const answer = await sendAnswer({
        organizationId,
        approvalId: id,
        caller,
        actions: input.actions,
        lastSeenMessageId: input.last_seen_message_id,
        unconfirmedSeen: input.send_unconfirmed_seen,
        ...(input.send_unconfirmed_id === undefined
          ? {}
          : { unconfirmedId: input.send_unconfirmed_id }),
      });
      return { status: 200, body: toApprovalDecision(answer) };
    },
  },
  {
    method: "POST",
    path: "/:id/edit",
    minimum: "operator",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = decisionParamsSchema.parse(params);
      const input = editBodySchema.parse(body);
      const answer = await sendAnswer({
        organizationId,
        approvalId: id,
        caller,
        text: input.text,
        actions: input.actions,
        lastSeenMessageId: input.last_seen_message_id,
        unconfirmedSeen: input.send_unconfirmed_seen,
        ...(input.send_unconfirmed_id === undefined
          ? {}
          : { unconfirmedId: input.send_unconfirmed_id }),
      });
      return { status: 200, body: toApprovalDecision(answer) };
    },
  },
  {
    method: "POST",
    path: "/:id/reject",
    minimum: "operator",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = decisionParamsSchema.parse(params);
      const input = rejectBodySchema.parse(body);
      const answer = await rejectAnswer({
        organizationId,
        approvalId: id,
        caller,
        reasonCode: input.reason_code,
        reasonText: input.reason_text ?? null,
        lastSeenMessageId: input.last_seen_message_id,
        ...(input.then ? { then: input.then } : {}),
      });
      return { status: 200, body: toApprovalRejection(answer) };
    },
  },
] satisfies DecisionRoute[]);
