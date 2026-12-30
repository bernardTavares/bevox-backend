/**
 * The approval by execution, as the older routes ask it
 * (`…/executions/:id/approve`, `/edit`, `/reject`), kept for callers from
 * before the approvals had routes of their own, with their bodies and their
 * answers.
 *
 * The three decisions go through the rules of the approvals
 * (`src/modules/approvals/decide.ts`): the same lock, the same checks, the
 * same record. One thing these routes never knew is the last message the
 * person saw, so that step is not asked of them.
 *
 * What they answer is what they always did: `done` for an answer that was
 * sent, `error` when the channel refused it (the answer is over and the
 * conversation passed to the team), `rejected`. A refusal keeps its status
 * and names its reason in the code.
 */
import type { DecisionCaller } from "@/modules/approvals/decide-policy.js";
import { rejectAnswer, sendAnswer } from "@/modules/approvals/decide.js";

import { listPendingApprovals } from "./repository.js";
import type { EditBody, RejectBody } from "./schemas.js";

export async function list(
  orgId: string,
  status: string | undefined,
  suggestionType: string | undefined,
) {
  return { items: await listPendingApprovals(orgId, status, suggestionType) };
}

async function send(orgId: string, id: string, caller: DecisionCaller, text?: string) {
  const answer = await sendAnswer({
    organizationId: orgId,
    approvalId: id,
    caller,
    ...(text !== undefined ? { text } : {}),
    actions: "run",
    olderRoute: true,
  });
  return { id, status: answer.state === "sent" ? ("done" as const) : ("error" as const) };
}

export function approve(orgId: string, id: string, caller: DecisionCaller) {
  return send(orgId, id, caller);
}

export function edit(orgId: string, id: string, body: EditBody, caller: DecisionCaller) {
  return send(orgId, id, caller, body.response_text);
}

export async function reject(orgId: string, id: string, body: RejectBody, caller: DecisionCaller) {
  const detail = body.rejection_reason_text?.trim();
  await rejectAnswer({
    organizationId: orgId,
    approvalId: id,
    caller,
    reasonCode: body.rejection_reason_code,
    reasonText: detail ? detail : null,
    olderRoute: true,
  });
  return { id, status: "rejected" as const };
}
