/**
 * The two jobs the worker process runs for the FAQ's search copy
 * (`src/queue/index.ts` wires them; the logic is in `index-sync.ts`):
 *
 *  - the results queue (`KNOWLEDGE_RESULTS_QUEUE_NAME`): each job is one
 *    `KnowledgeResult` of the harness, handed to `applyIndexResult`. A result
 *    that is stale or does not fit the contract completes its job: trying it
 *    again would change nothing. The same queue carries the results of the
 *    requests that call a model (`ai.*`, contract 1.4.0), which
 *    `applyIndexResult` hands to `ai-requests.ts`: one for a request nobody
 *    awaits, or already closed, completes its job too.
 *  - the sweep (`bevox.faq.sweep`, one schedule with a fixed id, every 60
 *    seconds): `runFaqSweep`, which also closes the requests that call a
 *    model at their deadline and starts the triage of the searches that
 *    found nothing.
 *
 * An unexpected error (the database is down) fails the job, so the queue
 * tries it again. The error that leaves a handler is a new one that carries
 * the class and the code of the original and nothing else: a job's failure
 * is stored with the job and logged by the worker process, and the text of
 * a query error quotes the statement's parameters.
 */

import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";

import {
  applyIndexResult,
  indexErrorFields,
  runFaqSweep,
  type FaqSweepResult,
} from "./index-sync.js";

/** The BullMQ queue of the sweep (one repeated job). */
export const FAQ_SWEEP_QUEUE = "bevox.faq.sweep";

/** The name of each job the scheduler adds. */
export const FAQ_SWEEP_JOB_NAME = "faq.sweep";

/** The fixed id of the job scheduler: one schedule, whatever its interval. */
export const FAQ_SWEEP_SCHEDULER_ID = "faq-sweep";

/** How often the sweep runs. */
export const FAQ_SWEEP_EVERY_MS = 60_000;

/** `Error ECONNREFUSED`, or the class alone when the error has no code. */
function summary(fields: { error: string; code?: string }): string {
  return fields.code === undefined ? fields.error : `${fields.error} ${fields.code}`;
}

/** The handler of the results queue: one result of the harness. */
export async function handleKnowledgeResult(job: { id?: string; data: unknown }): Promise<void> {
  try {
    await applyIndexResult(job.data);
  } catch (err) {
    const fields = indexErrorFields(err);
    logger().error(
      { job_id: job.id ?? null, ...fields },
      "faq index: applying a result failed; the job is tried again",
    );
    throw errors.internal(`faq index: applying a result failed (${summary(fields)})`);
  }
}

/** The handler of the sweep: one run with the clock of now, and its log line. */
export async function handleFaqSweep(): Promise<void> {
  const log = logger();
  let result: FaqSweepResult;
  try {
    result = await runFaqSweep(new Date());
  } catch (err) {
    const fields = indexErrorFields(err);
    log.error(fields, "faq: the sweep failed; the next run tries again");
    throw errors.internal(`faq: the sweep failed (${summary(fields)})`);
  }
  if (
    result.resent > 0 ||
    result.failed > 0 ||
    result.erased > 0 ||
    result.ai_timed_out > 0 ||
    result.triage_started > 0
  ) {
    log.info(
      result,
      "faq: the sweep sent requests again, gave up on some, erased old text, closed requests at their deadline or started triages",
    );
    return;
  }
  log.debug(result, "faq: the sweep found nothing to do");
}
