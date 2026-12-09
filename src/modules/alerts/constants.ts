/**
 * Constants of the alert evaluation job.
 */

/** The BullMQ queue of the alert evaluation (one repeated job). */
export const ALERT_EVALUATION_QUEUE = "bevox.alerts.evaluate";

/** The name of each job the scheduler adds. */
export const ALERT_EVALUATION_JOB_NAME = "alerts.evaluate";

/** The fixed id of the job scheduler: one schedule, whatever its cron. */
export const ALERT_EVALUATION_SCHEDULER_ID = "alerts-evaluate";

/**
 * Advisory transaction lock of the evaluation: one worker decides and writes
 * at a time. Namespace 0x4256 ("BV") is the one the payment reconcile
 * workers use (0x0001 and 0x0002); 0x0003 is this worker.
 */
export const ALERT_EVALUATION_ADVISORY_LOCK_KEY = {
  namespace: 0x4256,
  workerId: 0x0003,
} as const;

/** Attempts per notice and channel, the first one included. */
export const ALERT_DELIVERY_MAX_ATTEMPTS = 3;

/** A failed notice is tried again only while its first attempt is this recent. */
export const ALERT_DELIVERY_RETRY_WINDOW_MINUTES = 30;

/** The longest error summary stored in a delivery row. */
export const ALERT_DELIVERY_ERROR_MAX_LENGTH = 200;
