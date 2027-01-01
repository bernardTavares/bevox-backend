/**
 * BullMQ queues — fábricas centralizadas para evitar drift de configuração.
 *
 * Cada Worker/QueueScheduler precisa de conexão Redis dedicada com
 * `maxRetriesPerRequest: null` (createBullMQConnection já cuida disso).
 *
 * Convenções:
 *   - removeOnComplete TTL 7 dias.
 *   - attempts: 7 com backoff exponencial 5s base (5+10+20+40+80+160+320
 *     = ~635s total retry window — absorve RDS Multi-AZ failover ~60-120s
 *     sem storm). Bump de 5→7 em M5-P2a T9 (Agent #3-R3 LOW-1).
 *   - jobId = UUIDv7 → idempotência da inserção (produtor que tenta
 *     enfileirar 2x não duplica).
 *
 * Marco 1 define apenas `bevox.execution.dispatch` (PRD bevox-backend §7.4:
 * backend orchestration → harness). As demais filas §7.4
 * (cutoff.jobs, reminders, timeout-watcher, google.watch.renewal,
 * waitlist.match, suggestion.expiration) entram em Marco 2+.
 */

import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";

import { env } from "@/config/env.js";
import {
  GOOGLE_INCREMENTAL_SYNC_QUEUE,
  GOOGLE_PUSH_QUEUE,
} from "@/modules/calendar/google/constants.js";
import { WAITLIST_MATCH_QUEUE } from "@/modules/calendar/waitlist/constants.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { createBullMQConnection } from "./redis.js";

export const EXECUTION_DISPATCH_QUEUE = "bevox.execution.dispatch";
export const INGESTION_EVENT_QUEUE = "bevox.ingestion.event";
export const BUFFER_CUTOFF_QUEUE = "bevox.buffer.cutoff";

const SEVEN_DAYS_SECONDS = 7 * 24 * 3600;

// M5-P2a T9 (Agent #3-R3 LOW-1, spec §4.8): attempts cap 7 + exponential
// backoff 5s base → retry window 5+10+20+40+80+160+320 = ~635s.
// SEV-L-2 propagate-and-retry semantic em src/modules/executions/seams.ts
// (findExecutionDeliveryContext + findMetaApiTenant) só é safe COM cap
// definido — sem cap, DB-down dispara storm. Cap absorve RDS Multi-AZ
// failover (~60-120s) sem manual reconcile + DLQs após ~10min outage.
// Audit vocabulary action='retry_exhausted' (entity_type='execution')
// emitido quando BullMQ DLQs job após attempts exhausted.
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 7,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { age: SEVEN_DAYS_SECONDS, count: 10_000 },
  removeOnFail: { age: SEVEN_DAYS_SECONDS, count: 5_000 },
};

let executionDispatch: Queue | null = null;

export function getExecutionDispatchQueue(): Queue {
  if (!executionDispatch) {
    executionDispatch = new Queue(EXECUTION_DISPATCH_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return executionDispatch;
}

let executionDispatchReader: Queue | null = null;

/**
 * Read-only handle on `bevox.execution.dispatch`, for the staff harness health
 * read. A BullMQ Queue writes its meta hash when it opens unless
 * `skipMetasUpdate` is set; with it, opening this handle writes nothing.
 * Never add jobs through it: producers use getExecutionDispatchQueue().
 */
export function getExecutionDispatchQueueReader(): Queue {
  if (!executionDispatchReader) {
    executionDispatchReader = new Queue(EXECUTION_DISPATCH_QUEUE, {
      connection: createBullMQConnection(),
      skipMetasUpdate: true,
    });
  }
  return executionDispatchReader;
}

let ingestionEvent: Queue | null = null;

export function getIngestionEventQueue(): Queue {
  if (!ingestionEvent) {
    ingestionEvent = new Queue(INGESTION_EVENT_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return ingestionEvent;
}

/** One event is one intake, however often it is queued. */
export const ingestionJobId = (receivedEventId: string): string => `intake-${receivedEventId}`;

/**
 * How long a request waits for the queue: with what it did before, less than
 * the ten seconds the gateway waits for the request.
 */
const QUEUED_WITHIN_MS = 5_000;

/**
 * Waits until the queue has taken the job, or fails. A queue's connection
 * keeps a command for as long as Redis is away, and the request would wait
 * with it. A job that enters after the failure does no harm when its name is
 * the one the next try gives it.
 */
export async function whenQueued(adding: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, refuse) => {
    timer = setTimeout(() => refuse(errors.upstreamUnavailable()), QUEUED_WITHIN_MS);
  });
  // Nobody is listening any more when it fails after that.
  adding.catch(() => undefined);
  try {
    await Promise.race([adding, late]);
  } finally {
    clearTimeout(timer);
  }
}

let bufferCutoff: Queue | null = null;

export function getBufferCutoffQueue(): Queue {
  if (!bufferCutoff) {
    bufferCutoff = new Queue(BUFFER_CUTOFF_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return bufferCutoff;
}

let googlePush: Queue | null = null;

/** C2 Google — fila de drain do outbox (push backend→Google). */
export function getGooglePushQueue(): Queue {
  if (!googlePush) {
    googlePush = new Queue(GOOGLE_PUSH_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return googlePush;
}

let googleIncremental: Queue | null = null;

/** C2 Google — fila de incremental sync (pull Google→backend, por conexão). */
export function getGoogleIncrementalQueue(): Queue {
  if (!googleIncremental) {
    googleIncremental = new Queue(GOOGLE_INCREMENTAL_SYNC_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return googleIncremental;
}

let waitlistMatch: Queue | null = null;

/** C3 Waitlist — fila de match (drena waitlist_match_outbox). */
export function getWaitlistMatchQueue(): Queue {
  if (!waitlistMatch) {
    waitlistMatch = new Queue(WAITLIST_MATCH_QUEUE, {
      connection: createBullMQConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return waitlistMatch;
}

/**
 * Job options of a request on the knowledge requests queue, as the harness
 * contract recommends: 3 attempts, exponential backoff from 5 seconds, done
 * jobs kept one hour and failed ones one day.
 */
export const KNOWLEDGE_REQUEST_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 86_400 },
};

/** An `index.reconcile` is tried once: a repeated one could run after newer requests. */
export const KNOWLEDGE_RECONCILE_JOB_OPTIONS: JobsOptions = {
  ...KNOWLEDGE_REQUEST_JOB_OPTIONS,
  attempts: 1,
};

/**
 * A request that calls a language model for a person who waits for the
 * answer (`ai.suggest_answer`, `ai.validate`, harness contract 1.4.0): tried
 * twice, the second time soon, because the backend gives the request up at
 * its own deadline. The job carries the organization's text, so it is kept
 * one hour whether it was done or failed, not a day.
 */
export const KNOWLEDGE_AI_REQUEST_JOB_OPTIONS: JobsOptions = {
  attempts: 2,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 3600 },
};

/**
 * The triage of a search that found nothing (`ai.triage`). Nobody waits for
 * it, so it is tried as an index request is: three times, from 5 seconds.
 * The job carries customer speech and must not sit in Redis: it is removed
 * as soon as it is done, and one hour after it failed.
 */
export const KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: { age: 3600 },
};

/**
 * A long request, which travels on the knowledge batch queue
 * (`ai.generate_questions`, `ai.evaluate`, harness contract 1.5.0; `ai.audit`,
 * 1.6.0): tried once. Each attempt repeats the whole task, minutes of model
 * calls, and pays for all of it again, so a failure is reported and never
 * retried by the queue. The job carries what the organization wrote (answers,
 * references, the instructions of its agent, items in review): done or
 * failed, it is kept one hour, like the other requests that call a model.
 */
export const KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 3600 },
};

let knowledgeRequests: { queue: Queue; connection: Redis } | null = null;

/**
 * The queue the backend produces and the harness consumes (harness contract
 * 1.3.0): what the search copy of the published FAQ items should hold. Its
 * name is `KNOWLEDGE_REQUESTS_QUEUE_NAME`. The harness is the only consumer:
 * no worker of the backend reads it.
 */
export function getKnowledgeRequestsQueue(): Queue {
  if (!knowledgeRequests) {
    const connection = createBullMQConnection();
    const queue = new Queue(env().KNOWLEDGE_REQUESTS_QUEUE_NAME, {
      connection,
      defaultJobOptions: KNOWLEDGE_REQUEST_JOB_OPTIONS,
    });
    // Without a listener the queue prints every connection error to the
    // console. Whoever adds a job reports its own failure, with the request.
    queue.on("error", () => undefined);
    knowledgeRequests = { queue, connection };
  }
  return knowledgeRequests.queue;
}

/** Whether the knowledge requests queue is connected to Redis right now. */
export function knowledgeRequestsQueueReady(): boolean {
  return knowledgeRequests !== null && knowledgeRequests.connection.status === "ready";
}

let knowledgeBatch: { queue: Queue; connection: Redis } | null = null;

/**
 * The queue of the long requests (harness contract 1.5.0): generating test
 * questions for an organization's FAQ and running an evaluation round; since
 * 1.6.0, the report of the auditor too. A third queue, so that a task of
 * minutes never holds the short requests of the requests queue. Its name is
 * `KNOWLEDGE_BATCH_QUEUE_NAME`. The backend produces it and the harness is
 * the only consumer: no worker of the backend reads it. The results come back
 * on the results queue.
 */
export function getKnowledgeBatchQueue(): Queue {
  if (!knowledgeBatch) {
    const connection = createBullMQConnection();
    const queue = new Queue(env().KNOWLEDGE_BATCH_QUEUE_NAME, {
      connection,
      defaultJobOptions: KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
    });
    // As for the requests queue: without a listener every connection error
    // is printed to the console, and whoever adds a job reports its failure.
    queue.on("error", () => undefined);
    knowledgeBatch = { queue, connection };
  }
  return knowledgeBatch.queue;
}

/** Whether the knowledge batch queue is connected to Redis right now. */
export function knowledgeBatchQueueReady(): boolean {
  return knowledgeBatch !== null && knowledgeBatch.connection.status === "ready";
}

/**
 * Gera um jobId UUIDv7 para enfileiramento idempotente.
 */
export function newJobId(): string {
  return uuidv7();
}

export async function closeQueues(): Promise<void> {
  if (executionDispatch) {
    await executionDispatch.close();
    executionDispatch = null;
  }
  if (executionDispatchReader) {
    await executionDispatchReader.close();
    executionDispatchReader = null;
  }
  if (ingestionEvent) {
    await ingestionEvent.close();
    ingestionEvent = null;
  }
  if (bufferCutoff) {
    await bufferCutoff.close();
    bufferCutoff = null;
  }
  if (googlePush) {
    await googlePush.close();
    googlePush = null;
  }
  if (googleIncremental) {
    await googleIncremental.close();
    googleIncremental = null;
  }
  if (waitlistMatch) {
    await waitlistMatch.close();
    waitlistMatch = null;
  }
  if (knowledgeRequests) {
    const { queue, connection } = knowledgeRequests;
    knowledgeRequests = null;
    await queue.close();
    // The queue does not close a connection it was handed: a job that never
    // reached Redis is dropped here (the sweep sends its request again).
    connection.disconnect();
  }
  if (knowledgeBatch) {
    const { queue, connection } = knowledgeBatch;
    knowledgeBatch = null;
    await queue.close();
    // As for the requests queue: the queue does not close a connection it
    // was handed.
    connection.disconnect();
  }
}

export function __resetQueuesForTests(): void {
  executionDispatch = null;
  executionDispatchReader = null;
  ingestionEvent = null;
  bufferCutoff = null;
  googlePush = null;
  googleIncremental = null;
  waitlistMatch = null;
  knowledgeRequests = null;
  knowledgeBatch = null;
}
