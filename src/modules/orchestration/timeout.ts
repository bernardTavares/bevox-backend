/**
 * Timeout scan handler — repeat job. Atomically claims executions whose
 * processing deadline passed (status → timeout), releases the
 * per-conversation guard, and hands the conversation to the generic
 * human queue (status='waiting_human', owner='queue') + AuditEvent, when
 * the AI still has it.
 * Specific-attendant assignment (ConversationAssignment/HandoffEvent) is
 * Módulo 7 — out of scope (spec §5/§9).
 *
 * The same job then finishes what a process that died left in the middle:
 * the completions (`finishInterruptedCompletions`, the only step that may
 * call the gateway), the replies of a person that were sent and not recorded
 * (`completeLeftReplies`) and the conversations (`settleLeftConversations`).
 */

import { completeLeftReplies } from "@/modules/conversations/reply.js";
import { finishInterruptedCompletions } from "@/modules/executions/completion.js";

import { settleLeftConversations } from "./leftovers.js";
import { claimTimedOutExecutions, handoffConversationOnTimeout } from "./repository.js";

export async function handleTimeoutScan(): Promise<void> {
  const timedOut = await claimTimedOutExecutions();
  for (const e of timedOut) {
    await handoffConversationOnTimeout(e);
  }
  await finishInterruptedCompletions();
  await completeLeftReplies();
  await settleLeftConversations();
}
