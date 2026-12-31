import type { Queue } from "bullmq";

/**
 * Declares the cron schedule of a job of the worker process, under the job's
 * name: every start writes the same scheduler, and a changed pattern replaces
 * the old one.
 *
 * It is the only schedule its queue keeps. BullMQ 5 stored a repeatable job
 * under a key made from its name and pattern, and BullMQ 6 still runs what it
 * finds there: left in Redis, the job would run twice at every turn. Jobs
 * added to the queue by other means are not schedules, and stay.
 */
export async function scheduleCron(queue: Queue, name: string, pattern: string): Promise<void> {
  await queue.upsertJobScheduler(name, { pattern }, { name, data: {} });

  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key !== name) await queue.removeJobScheduler(scheduler.key);
  }
}
