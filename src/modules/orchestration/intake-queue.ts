/**
 * Queues the intake of a customer's message: for the webhook that has just
 * kept it, and for the sweep that finds it was never taken in.
 */
import { INGESTION_EVENT_QUEUE, getIngestionEventQueue, ingestionJobId } from "@/lib/queues.js";

import type { IngestionEventJob } from "./intake-mark.js";

/**
 * One job for each event, however often it is asked for. One that the queue
 * had given up runs again: its name is taken while Redis remembers it.
 */
export async function queueIntake(data: IngestionEventJob): Promise<void> {
  const job = await getIngestionEventQueue().add(INGESTION_EVENT_QUEUE, data, {
    jobId: ingestionJobId(data.received_event_id),
  });
  if (await job.isFailed()) await job.retry("failed", { resetAttemptsMade: true });
}
