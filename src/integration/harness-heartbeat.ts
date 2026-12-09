/**
 * The heartbeat of the harness instances (harness contract 1.2.0).
 *
 * The harness has no HTTP API. Each live instance writes, in the queue's
 * Redis:
 *  - `harness:heartbeat:<instance_id>`: a JSON `HarnessHeartbeat`, rewritten
 *    every 15 seconds with a validity of 45 seconds;
 *  - `harness:heartbeat:index`: a sorted set of the instance ids, scored by
 *    the time of the last beat in milliseconds.
 *
 * An instance is alive when its key exists. The index only says where to
 * look: an id in the index without a key is a stopped instance.
 *
 * Read only: the index plus one MGET, never KEYS or SCAN. A value outside the
 * contract is ignored, and nothing of a value goes to the log.
 */
import { z } from "zod";

export const HEARTBEAT_KEY_PREFIX = "harness:heartbeat:";
export const HEARTBEAT_INDEX_KEY = "harness:heartbeat:index";

/** Most ids read from the index in one look. */
export const MAX_HEARTBEAT_INSTANCES = 100;

/** Mirror of `HarnessHeartbeat` in openapi/vendor/agent-harness-v1.yaml. */
export const HarnessHeartbeatSchema = z.object({
  instance_id: z.string().min(1).max(120),
  version: z.string().min(1).max(60),
  contract_version: z.string().min(1).max(20),
  started_at: z.iso.datetime({ offset: true }),
  beat_at: z.iso.datetime({ offset: true }),
});
export type HarnessHeartbeat = z.infer<typeof HarnessHeartbeatSchema>;

/** The two Redis commands the read needs (ioredis signatures). */
export interface HeartbeatRedis {
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  mget(...keys: string[]): Promise<Array<string | null>>;
}

function parseBeat(value: string | null): HarnessHeartbeat | null {
  if (value === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  const result = HarnessHeartbeatSchema.safeParse(json);
  return result.success ? result.data : null;
}

/**
 * The live instances, oldest first (by `started_at`, then `instance_id`).
 * Redis errors propagate to the caller.
 */
export async function readHarnessInstances(redis: HeartbeatRedis): Promise<HarnessHeartbeat[]> {
  const ids = await redis.zrevrange(HEARTBEAT_INDEX_KEY, 0, MAX_HEARTBEAT_INSTANCES - 1);
  if (ids.length === 0) return [];
  const values = await redis.mget(...ids.map((id) => `${HEARTBEAT_KEY_PREFIX}${id}`));
  const instances: HarnessHeartbeat[] = [];
  for (const value of values) {
    const beat = parseBeat(value);
    if (beat) instances.push(beat);
  }
  return instances.sort((a, b) => {
    const byStart = Date.parse(a.started_at) - Date.parse(b.started_at);
    if (byStart !== 0) return byStart;
    return a.instance_id < b.instance_id ? -1 : a.instance_id > b.instance_id ? 1 : 0;
  });
}
