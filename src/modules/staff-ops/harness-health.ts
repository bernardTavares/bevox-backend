/**
 * Harness health for the staff (GET /api/v1/staff/harness-health).
 *
 * The harness has no HTTP API, so its health is read where it leaves traces:
 *  - the heartbeat of its instances in the queue's Redis (harness contract
 *    1.2.0, src/integration/harness-heartbeat.ts);
 *  - the dispatch queue it consumes (`bevox.execution.dispatch`), through a
 *    handle that does not write the queue's meta hash when it opens;
 *  - the last completion of an execution in the database.
 *
 * Read only: nothing is written to Redis, to the queue or to the database.
 * When Redis or the queue fails, or does not answer within
 * HARNESS_HEALTH_TIMEOUT_MS, the read answers 503 HARNESS_HEALTH_UNAVAILABLE
 * and no partial answer.
 */
import { opsThresholds } from "@/config/ops-thresholds.js";
import { HARNESS_CONTRACT_VERSION } from "@/integration/harness-contract-version.js";
import { type HeartbeatRedis, readHarnessInstances } from "@/integration/harness-heartbeat.js";
import { getExecutionDispatchQueueReader } from "@/lib/queues.js";
import { getRedis } from "@/lib/redis.js";
import { errors } from "@/shared/errors.js";

import { lastCompletedAt } from "./read.repository.js";
import { type StaffHarnessHealth, toHarnessHealth } from "./read.schemas.js";

export type HarnessStatus = "ok" | "degraded" | "down";

export function harnessStatus(input: {
  liveInstances: number;
  oldestWaitingAgeSeconds: number | null;
  queueWaitDegradedSeconds: number;
}): HarnessStatus {
  if (input.liveInstances === 0) return "down";
  if (
    input.oldestWaitingAgeSeconds !== null &&
    input.oldestWaitingAgeSeconds > input.queueWaitDegradedSeconds
  ) {
    return "degraded";
  }
  return "ok";
}

/**
 * Longest wait for Redis and the queue. The BullMQ connection retries
 * forever while Redis is down (`maxRetriesPerRequest: null`), so without a
 * limit the read would hang instead of answering 503.
 */
export const HARNESS_HEALTH_TIMEOUT_MS = 5_000;

/** The two queue calls the read needs (BullMQ `Queue`). */
export interface DispatchQueueReader {
  getJobCounts(...types: Array<"waiting" | "active" | "delayed" | "failed">): Promise<{
    [index: string]: number;
  }>;
  getWaiting(start?: number, end?: number): Promise<Array<{ timestamp: number } | undefined>>;
}

export interface HarnessHealthSources {
  redis: HeartbeatRedis;
  queue: DispatchQueueReader;
  lastCompletedAt: () => Promise<unknown>;
  queueWaitDegradedSeconds: number;
  now: () => Date;
}

function defaultSources(): HarnessHealthSources {
  return {
    redis: getRedis(),
    queue: getExecutionDispatchQueueReader(),
    lastCompletedAt,
    queueWaitDegradedSeconds: opsThresholds().queueWaitDegradedSeconds,
    now: () => new Date(),
  };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The job at the head of the wait list, which is the one that has waited
 * longest: BullMQ pushes a new job on the left of the list (LPUSH) and a
 * worker takes from the right (RPOPLPUSH). `getWaiting(0, 0)` reads in
 * ascending order, so its first job is the rightmost one.
 */
async function oldestWaitingAgeSeconds(queue: DispatchQueueReader, now: Date) {
  const [job] = await queue.getWaiting(0, 0);
  if (!job || typeof job.timestamp !== "number") return null;
  return Math.max(0, Math.floor((now.getTime() - job.timestamp) / 1000));
}

async function readQueueAndHeartbeat(sources: HarnessHealthSources, now: Date) {
  const [instances, counts, oldestAge] = await Promise.all([
    readHarnessInstances(sources.redis),
    sources.queue.getJobCounts("waiting", "active", "delayed", "failed"),
    oldestWaitingAgeSeconds(sources.queue, now),
  ]);
  return {
    instances,
    queue: {
      waiting: counts["waiting"] ?? 0,
      active: counts["active"] ?? 0,
      delayed: counts["delayed"] ?? 0,
      failed: counts["failed"] ?? 0,
      // Null also when the job was taken between the two calls.
      oldestWaitingAgeSeconds: oldestAge,
    },
  };
}

export async function readHarnessHealth(
  sources: HarnessHealthSources = defaultSources(),
): Promise<StaffHarnessHealth> {
  const now = sources.now();
  const [live, completedAt] = await Promise.all([
    withTimeout(readQueueAndHeartbeat(sources, now), HARNESS_HEALTH_TIMEOUT_MS).catch(
      (err: unknown) => {
        // The cause is a Redis or BullMQ error; it carries no heartbeat value.
        throw errors.harnessHealthUnavailable(err);
      },
    ),
    sources.lastCompletedAt(),
  ]);
  return toHarnessHealth({
    status: harnessStatus({
      liveInstances: live.instances.length,
      oldestWaitingAgeSeconds: live.queue.oldestWaitingAgeSeconds,
      queueWaitDegradedSeconds: sources.queueWaitDegradedSeconds,
    }),
    checkedAt: now,
    expectedContractVersion: HARNESS_CONTRACT_VERSION,
    queueWaitDegradedSeconds: sources.queueWaitDegradedSeconds,
    instances: live.instances,
    queue: live.queue,
    lastCompletedAt: completedAt,
  });
}
