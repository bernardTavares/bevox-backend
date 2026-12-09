/**
 * The limits the staff health reads judge by. One place, so the alert rules
 * can use the same numbers; each one can be set by environment.
 */
import { env } from "@/config/env.js";

export function opsThresholds(): { queueWaitDegradedSeconds: number } {
  return { queueWaitDegradedSeconds: env().HARNESS_QUEUE_WAIT_DEGRADED_SECONDS };
}
