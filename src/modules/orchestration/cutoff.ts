/**
 * Cutoff handler — fires when a buffer window's delay elapses. Idempotent
 * (debounce: stale job sees non-open window → no-op). Claims the
 * per-conversation guard (CAS), resolves execution_mode (D) +
 * agent_config and builds the messages; then one transaction
 * (`dispatchWindow`) writes the execution, gives it the guard and closes the
 * window, and the harness's job is queued after it. Before that transaction
 * nothing exists, and the job may run again; after it the window is closed,
 * and running again does nothing.
 */

import type { Job } from "bullmq";
import { ZodError } from "zod";

import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import type { DispatchPayload } from "@/integration/harness-dispatch.schema.js";
import { enqueueDispatch, prepareDispatch } from "@/integration/harness-dispatcher.js";
import { resolveExecutionMode } from "@/modules/autonomy/resolver.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { errorForLog } from "@/shared/error-log.js";
import { logger } from "@/shared/logger.js";

import { AgentProfilesError, getAgentDispatchConfig } from "./agent-profiles.js";
import { CUTOFF_CLAIM_LEASE_MS } from "./constants.js";
import { dispatchWindow } from "./intake.repository.js";
import {
  EmptyDispatchMessagesError,
  buildDispatchMessages,
  claimPipelineForCutoff,
  closeBufferWindow,
  getConversationOwner,
  getOrgContext,
  getPromotableWindow,
  nothingNewSinceReturn,
  releasePipelineClaim,
} from "./repository.js";

export interface CutoffJob {
  buffer_window_id: string;
  conversation_id: string;
}

export async function handleCutoff(job: Job<CutoffJob>): Promise<void> {
  const { buffer_window_id, conversation_id } = job.data;

  const win = await getPromotableWindow(buffer_window_id);
  if (!win) return; // debounce: window extended/closed → newer job owns it

  // A suspended or disabled organization gets no AI reply, whoever owns the
  // conversation. One the AI owns goes to the human queue (one a person owns
  // stays with that person); the window is closed without an execution.
  const organizationStatus = await getOrganizationStatus(win.organizationId);
  if (organizationStatus === "suspended" || organizationStatus === "disabled") {
    await handoffAiConversationToQueue({
      organizationId: win.organizationId,
      conversationId: conversation_id,
      executionId: null,
      action: "conversation.handoff_organization_suspended",
      reason: `organization_${organizationStatus}`,
    });
    await closeBufferWindow({
      bufferWindowId: buffer_window_id,
      executionId: null,
      status: "skipped_organization",
    });
    return;
  }

  // Only a conversation owned by the AI is dispatched. When a person or the
  // human queue owns it, the messages stay in message_records and this
  // window is closed without an execution; after the conversation is
  // returned to the AI, the next inbound message opens a new window and is
  // dispatched with the history.
  const owner = await getConversationOwner(conversation_id);
  if (owner !== null && owner !== "ai") {
    await closeBufferWindow({
      bufferWindowId: buffer_window_id,
      executionId: null,
      status: "skipped_owner",
    });
    return;
  }

  // A person of the team gave the conversation back having seen everything in
  // it: the AI answers the customer's next message, not these. The window may
  // have been opened by one of them just before the return, or just after.
  if (await nothingNewSinceReturn(conversation_id, win.conversationKey)) {
    await closeBufferWindow({
      bufferWindowId: buffer_window_id,
      executionId: null,
      status: "skipped_returned",
    });
    return;
  }

  const leaseOwner = `cutoff:${buffer_window_id}`;
  const claim = await claimPipelineForCutoff({
    conversationId: conversation_id,
    leaseOwner,
    leaseMs: CUTOFF_CLAIM_LEASE_MS,
  });
  if (!claim.claimed) return; // active execution OR concurrent cutoff won

  let payload: DispatchPayload | null;
  try {
    const executionMode = await resolveExecutionMode({
      organizationId: claim.organizationId,
      channelConnectionId: claim.channelConnectionId,
    });
    const agentConfig = await getAgentDispatchConfig(claim.organizationId);
    const messages = await buildDispatchMessages(win.conversationKey, conversation_id);
    const orgCtx = await getOrgContext(claim.organizationId);

    const prepared = prepareDispatch({
      organizationId: claim.organizationId,
      executionMode,
      conversation: {
        id: conversation_id,
        // ADR-019: the harness is organization_id-native; channel_account_id
        // is contextual, not an auth/routing key. Falling back to
        // conversation_id when channelConnectionId is null satisfies the
        // non-null contract without inventing data (org boundary carried by
        // organization_id).
        channel_account_id: claim.channelConnectionId ?? conversation_id,
      },
      messages,
      context: { timezone: orgCtx.timezone, locale: orgCtx.locale },
      agentConfig,
      skills: [],
      bufferWindowId: buffer_window_id,
    });
    payload = await dispatchWindow(prepared, {
      bufferWindowId: buffer_window_id,
      conversationKey: win.conversationKey,
      leaseOwner,
      messageIds: messages.flatMap((m) => (m.role === "system" ? [] : [m.message_id])),
    });
  } catch (err) {
    await notDispatched(err, claim.organizationId, job.data, leaseOwner);
    throw err;
  }
  if (payload === null) return; // overtaken: another claimant has the conversation

  void publishExecutionUpdated(claim.organizationId, payload.execution_id, "dispatching");
  // Written before it is queued. If the queue never has it, the execution
  // passes its time and the timeout sweep gives the conversation to a person.
  await enqueueDispatch(payload);
}

/**
 * Nothing was written: no execution exists. What failed for a moment (the
 * database) leaves the window open, and the job's next run dispatches it. What
 * would fail the same way every time closes it: the customer's next message
 * opens another, with the history.
 */
async function notDispatched(
  err: unknown,
  organizationId: string,
  { buffer_window_id, conversation_id }: CutoffJob,
  leaseOwner: string,
): Promise<void> {
  const invalidProfiles = err instanceof AgentProfilesError;
  const forGood =
    invalidProfiles || err instanceof EmptyDispatchMessagesError || err instanceof ZodError;
  try {
    await releasePipelineClaim(conversation_id, leaseOwner);
    if (!forGood) return;
    await closeBufferWindow({
      bufferWindowId: buffer_window_id,
      executionId: null,
      status: "error",
    });
    // Stored agent profiles the contract does not accept fail every dispatch
    // of the organization the same way. A person takes the conversation
    // instead of the customer waiting for a reply that cannot come.
    if (invalidProfiles) {
      await handoffAiConversationToQueue({
        organizationId,
        conversationId: conversation_id,
        executionId: null,
        action: "conversation.handoff_dispatch_failed",
        reason: "invalid_agent_profiles",
      });
    }
  } catch (why) {
    // The job fails with what went wrong first, and runs again.
    logger().error(
      { err: errorForLog(why), conversation_id },
      "cutoff: a dispatch that failed could not be put away",
    );
  }
}
