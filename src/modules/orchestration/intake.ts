/**
 * Intake handler — consumes bevox.ingestion.event (B1). Takes the customer's
 * message into its conversation and its window (`takeMessageIn`, one
 * transaction), then schedules the window's cutoff. A job that runs again
 * finds the message where it was put and schedules the same cutoff.
 */

import type { Job } from "bullmq";

import { env } from "@/config/env.js";
import { getBufferCutoffQueue } from "@/lib/queues.js";
import { findChannelConnection } from "@/modules/channels/repository.js";

import { CUTOFF_JOB_NAME, cutoffJobId } from "./constants.js";
import type { IngestionEventJob } from "./intake-mark.js";
import { takeMessageIn } from "./intake.repository.js";
import { resolveBufferSeconds } from "./repository.js";

export type { IngestionEventJob } from "./intake-mark.js";

/**
 * conversation_key canonical format (Marco 4 P4+):
 *   "channel:{provider}:{external_account_id}:{external_conversation_id}" (4-segment).
 *
 * Defensive fallback returns parts[0] verbatim as provider quando key
 * malformado — preserves P3 regression test #5 (`'garbage'`) e #6 (`''`)
 * assertions sem mudar semantics observáveis.
 */
export function parseConversationKey(key: string): {
  provider: string;
  externalConversationId: string | null;
} {
  const parts = key.split(":");
  if (parts[0] === "channel" && parts.length >= 4) {
    return {
      provider: parts[1] ?? "unknown",
      externalConversationId: parts.slice(3).join(":"),
    };
  }
  // Defensive fallback (malformed key): provider verbatim, null convId.
  return {
    provider: parts[0] ?? "",
    externalConversationId: null,
  };
}

export async function handleIngestionEvent(job: Job<IngestionEventJob>): Promise<void> {
  const data = job.data;
  const { provider, externalConversationId } = parseConversationKey(data.conversation_key);

  const channel = await findChannelConnection(provider, data.external_account_id);
  if (!channel) return; // the webhook connects the channel before it queues; defensive no-op

  const bufferSeconds = resolveBufferSeconds(
    channel.routing_config_json,
    env().BUFFER_CUTOFF_SECONDS,
  );
  const taken = await takeMessageIn({
    eventId: data.received_event_id,
    organizationId: data.organization_id,
    conversationKey: data.conversation_key,
    provider,
    externalConversationId,
    channelConnectionId: channel.id,
    bufferSeconds,
  });

  await getBufferCutoffQueue().add(
    CUTOFF_JOB_NAME,
    { buffer_window_id: taken.buffer_window_id, conversation_id: taken.conversation_id },
    // One job per message, id without ":" (see cutoffJobId). The check is
    // idempotent: a job for a window already closed is a no-op.
    {
      delay: bufferSeconds * 1000,
      jobId: cutoffJobId(taken.buffer_window_id, taken.message_count),
    },
  );
}
