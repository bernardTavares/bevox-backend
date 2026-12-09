/**
 * Realtime fan-out (PRD §10.4). Eventos do pipeline IA são publicados num
 * canal Redis por organização; o endpoint SSE (routes.ts) faz o fan-out
 * ao cliente. Sem entidade nova — payload é JSON livre por tipo de evento.
 *
 * Platform alerts go to a staff-only channel (`realtime:staff`): the staff
 * stream subscribes to `realtime:*` and sees them; an organization's stream
 * subscribes only to its own channel and never does.
 */
import { getRedis } from "@/lib/redis.js";
import { logger } from "@/shared/logger.js";

export type RealtimeEventType =
  | "execution.updated"
  | "execution.traces"
  | "execution.stream"
  | "waitlist.offered"
  | "alert.opened"
  | "alert.resolved";

/** The channel of the events only staff may see (platform alerts). */
export const STAFF_REALTIME_CHANNEL = "realtime:staff";

export function realtimeChannel(orgId: string): string {
  return `realtime:${orgId}`;
}

export async function publishRealtime(
  orgId: string,
  type: RealtimeEventType,
  data: Record<string, unknown>,
): Promise<void> {
  await getRedis().publish(
    realtimeChannel(orgId),
    JSON.stringify({ type, data, ts: new Date().toISOString() }),
  );
}

/**
 * Publishes `execution.updated` for a status change that was just written
 * (the UPDATE returned the row). Every place that changes an execution's
 * status calls this, so a live reader sees each transition.
 *
 * Best effort: the promise never rejects. A publish that fails is logged at
 * warn level with the execution id and status (never the payload) and the
 * caller's flow carries on. Callers do not await it (`void
 * publishExecutionUpdated(...)`): the command is queued on the Redis
 * connection at call time, so events keep the order of the calls, and a
 * Redis outage cannot hold a dispatch, a harness callback or a scan.
 */
export async function publishExecutionUpdated(
  orgId: string,
  executionId: string,
  status: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  try {
    await publishRealtime(orgId, "execution.updated", {
      ...extra,
      execution_id: executionId,
      status,
    });
  } catch (err) {
    logger().warn(
      {
        execution_id: executionId,
        status,
        error: err instanceof Error ? err.message : String(err),
      },
      "realtime: execution.updated publish failed",
    );
  }
}

/**
 * Publishes a staff-only event on `realtime:staff`, as `{ type, data, ts }`.
 *
 * Best effort: the promise never rejects. A publish that fails is logged at
 * warn level with the type and the alert id (never the rest of the payload).
 */
export async function publishStaffRealtime(
  type: "alert.opened" | "alert.resolved",
  data: Record<string, unknown>,
): Promise<void> {
  try {
    await getRedis().publish(
      STAFF_REALTIME_CHANNEL,
      JSON.stringify({ type, data, ts: new Date().toISOString() }),
    );
  } catch (err) {
    const alertId = typeof data["alert_id"] === "string" ? data["alert_id"] : null;
    logger().warn(
      {
        type,
        alert_id: alertId,
        error: err instanceof Error ? err.message : String(err),
      },
      "realtime: staff event publish failed",
    );
  }
}
