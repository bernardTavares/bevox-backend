/**
 * Putting a request on its knowledge queue, for every kind of request the
 * FAQ sends the harness: the ones that keep the search copy in step
 * (`index-sync.ts`) and the ones that call a language model
 * (`ai-requests.ts`).
 *
 * The kind chooses the queue, never the caller: a request of one of the long
 * kinds (`KNOWLEDGE_BATCH_REQUEST_KINDS`: the two of harness contract 1.5.0
 * and, since 1.6.0, the report of the auditor) goes to the batch queue, so
 * that a task of minutes never holds the short requests; every other goes to
 * the requests queue.
 *
 * `enqueueKnowledgeRequest` never throws and never logs. It says whether the
 * request reached the queue, and whoever asked decides what a failure means:
 * an index request is left to the sweep, a request a person waits for fails.
 *
 * The wait is bounded (`INDEX_ENQUEUE_WAIT_MS`): the answer of a route must
 * not depend on Redis. After a failure, while the queue is still not
 * connected, the next requests are not even tried for
 * `INDEX_ENQUEUE_PAUSE_MS`, whatever their kind: a bulk action must not wait
 * once per item for a Redis that is down. Each of the two queues has its own
 * connection and so its own pause: the failure of one says nothing of
 * whether the other is connected. A job given up on may still reach the
 * queue when Redis comes back; the harness takes a repeated or late request
 * without harm, and the backend drops the result of a request it already
 * closed.
 *
 * What is said about a failure is the class of the error and its short code,
 * never its text: the text of a queue error can quote the job's data.
 */

import type { JobsOptions, Queue } from "bullmq";

import {
  isKnowledgeBatchKind,
  type KnowledgeRequest,
} from "@/integration/knowledge-messages.schema.js";
import {
  getKnowledgeBatchQueue,
  getKnowledgeRequestsQueue,
  knowledgeBatchQueueReady,
  knowledgeRequestsQueueReady,
} from "@/lib/queues.js";
import { sqlStateOf } from "@/shared/sqlstate.js";

/** How long a write waits for the queue to take its request. */
export const INDEX_ENQUEUE_WAIT_MS = 2_000;
/** After a failed enqueue, how long the next ones do not wait for a queue that is not connected. */
export const INDEX_ENQUEUE_PAUSE_MS = 30_000;

/** The queue did not answer within `INDEX_ENQUEUE_WAIT_MS`. */
export class EnqueueTimeout extends Error {}

/** The class of an error, for a log line that must not carry its text. */
function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

/** A short code of an error (`ECONNREFUSED`, a SQLSTATE), looked up along its causes. */
function errorCode(err: unknown): string | undefined {
  const sqlState = sqlStateOf(err);
  if (sqlState !== undefined) return sqlState;
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,39}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What a log line may say about an error: its class and, when it has one, its code. */
export function indexErrorFields(err: unknown): { error: string; code?: string } {
  const code = errorCode(err);
  return code === undefined ? { error: errorClass(err) } : { error: errorClass(err), code };
}

/** What a log line may say about why a request was not queued. */
export type EnqueueFailure = { error: string; code?: string };

export type EnqueueOutcome = { queued: true } | { queued: false; failure: EnqueueFailure };

/** One of the two queues a request can go to, and the pause after its last failure. */
interface EnqueueLane {
  queue(): Queue;
  /** Whether the queue is connected to Redis right now. */
  ready(): boolean;
  /** Until when the queue, while it is not connected, is not waited for. */
  pausedUntil: number;
}

// The queues are opened on their first request: the getters are called, not
// held, so that a process that never sends a long request never opens the
// batch queue.
const requestsLane: EnqueueLane = {
  queue: () => getKnowledgeRequestsQueue(),
  ready: () => knowledgeRequestsQueueReady(),
  pausedUntil: 0,
};
const batchLane: EnqueueLane = {
  queue: () => getKnowledgeBatchQueue(),
  ready: () => knowledgeBatchQueueReady(),
  pausedUntil: 0,
};

/** The queue of a request: the batch queue for the long kinds, the requests queue otherwise. */
function laneOf(request: KnowledgeRequest): EnqueueLane {
  return isKnowledgeBatchKind(request.kind) ? batchLane : requestsLane;
}

/**
 * Puts the request on the queue of its kind, the kind as the job's name,
 * with the job options given (the caller chooses them by kind, the request
 * id as `jobId`). Says whether the queue took it; never throws.
 *
 * `failure.error` is `queue_unreachable` when the request was not even tried
 * (the pause after an earlier failure of that queue), `timeout` when the
 * queue did not answer in time, and otherwise the class of the queue's
 * error.
 */
export async function enqueueKnowledgeRequest(
  request: KnowledgeRequest,
  jobOptions: JobsOptions,
): Promise<EnqueueOutcome> {
  const lane = laneOf(request);
  if (Date.now() < lane.pausedUntil && !lane.ready()) {
    return { queued: false, failure: { error: "queue_unreachable" } };
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const adding = lane.queue().add(request.kind, request, jobOptions);
    // Given up on after the wait: whatever it does later is nobody's to handle.
    adding.catch(() => undefined);
    await Promise.race([
      adding,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new EnqueueTimeout()), INDEX_ENQUEUE_WAIT_MS);
      }),
    ]);
    lane.pausedUntil = 0;
    return { queued: true };
  } catch (err) {
    lane.pausedUntil = Date.now() + INDEX_ENQUEUE_PAUSE_MS;
    return {
      queued: false,
      failure: err instanceof EnqueueTimeout ? { error: "timeout" } : indexErrorFields(err),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Forgets the pause after a failed enqueue, of both queues. Tests only. */
export function __resetIndexEnqueueForTests(): void {
  requestsLane.pausedUntil = 0;
  batchLane.pausedUntil = 0;
}
