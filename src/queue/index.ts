/**
 * Worker process entrypoint (pnpm worker → dist/queue/index.js).
 *
 * Separado do servidor HTTP (src/index.ts) — processo independente.
 * Roda os 4 workers + 2 repeat jobs — timeout scan (B2) e approval
 * expiry (E+B3 / bevox-backend/ADR-019 — supersedes hub ADR-025).
 * The FAQ adds two: the results of the harness about the search copy of the
 * published items, and the sweep that sends unanswered requests again.
 * The team adds one: the sweep that finishes the deletion of an account.
 * O harness consome bevox.execution.dispatch BullMQ-nativamente
 * (ADR-019) — NÃO aqui.
 *
 * Logging: usa o logger Pino raiz `logger()` de @/shared/logger.js, que
 * é o canal canônico para "bootstrap, workers e CLI" (ver docstring do
 * módulo). Erros fatais vão para o root logger estruturado via logger(),
 * com captureException() para paridade de Sentry com src/index.ts.
 */

import { Queue, Worker, type Job } from "bullmq";

import { env } from "@/config/env.js";
import { closeDb } from "@/db/client.js";
import { BUFFER_CUTOFF_QUEUE, INGESTION_EVENT_QUEUE, closeQueues } from "@/lib/queues.js";
import { createBullMQConnection } from "@/lib/redis.js";
import {
  ALERT_EVALUATION_JOB_NAME,
  ALERT_EVALUATION_QUEUE,
  ALERT_EVALUATION_SCHEDULER_ID,
} from "@/modules/alerts/constants.js";
import { handleAlertEvaluation } from "@/modules/alerts/evaluator.js";
import {
  GOOGLE_INCREMENTAL_SAFETY_CRON,
  GOOGLE_INCREMENTAL_SAFETY_JOB_NAME,
  GOOGLE_INCREMENTAL_SYNC_QUEUE,
  GOOGLE_PUSH_JOB_NAME,
  GOOGLE_PUSH_QUEUE,
  GOOGLE_PUSH_REPEAT_CRON,
  GOOGLE_WATCH_RENEWAL_CRON,
  GOOGLE_WATCH_RENEWAL_JOB_NAME,
  GOOGLE_WATCH_RENEWAL_QUEUE,
} from "@/modules/calendar/google/constants.js";
import {
  handleGoogleIncremental,
  handleGoogleIncrementalSafety,
  handleGooglePush,
  handleGoogleWatchRenewal,
} from "@/modules/calendar/google/workers.js";
// nudge jobs use WAITLIST_MATCH_JOB_NAME → else (drain) branch
import {
  WAITLIST_MATCH_QUEUE,
  WAITLIST_MATCH_SWEEP_JOB_NAME,
} from "@/modules/calendar/waitlist/constants.js";
import { drainWaitlistMatch, runWaitlistSweep } from "@/modules/calendar/waitlist/service.js";
import { handleExpiryScan } from "@/modules/executions/expiry.js";
import {
  FAQ_SWEEP_EVERY_MS,
  FAQ_SWEEP_JOB_NAME,
  FAQ_SWEEP_QUEUE,
  FAQ_SWEEP_SCHEDULER_ID,
  handleFaqSweep,
  handleKnowledgeResult,
} from "@/modules/faq/index-worker.js";
import {
  PACKAGE_EXPIRY_JOB_NAME,
  PACKAGE_EXPIRY_QUEUE,
  handlePackageExpirySweep,
} from "@/modules/payments/cron.js";
import { reconcileStuckIntents, reconcileStuckRefunds } from "@/modules/payments/reconcile.js";
import {
  ACCOUNT_SWEEP_EVERY_MS,
  ACCOUNT_SWEEP_JOB_NAME,
  ACCOUNT_SWEEP_QUEUE,
  ACCOUNT_SWEEP_SCHEDULER_ID,
  handleAccountSweep,
} from "@/modules/team/account-sweep.js";
import {
  EXPIRY_SCAN_JOB_NAME,
  EXPIRY_SCAN_REPEAT_CRON,
  TIMEOUT_SCAN_JOB_NAME,
  TIMEOUT_SCAN_REPEAT_CRON,
} from "@/modules/orchestration/constants.js";
import { handleCutoff, type CutoffJob } from "@/modules/orchestration/cutoff.js";
import { handleIngestionEvent, type IngestionEventJob } from "@/modules/orchestration/intake.js";
import { handleTimeoutScan } from "@/modules/orchestration/timeout.js";
import { logger } from "@/shared/logger.js";
import { captureException, shutdownTelemetry } from "@/shared/telemetry.js";
import { errorForLog } from "@/shared/error-log.js";

const TIMEOUT_QUEUE = "bevox.timeout.scan";
const EXPIRY_QUEUE = "bevox.approval.expiry";

// M5-P2a Item 5a — payment-intent reconcile cron (Risk-8 belt-and-suspenders:
// BullMQ repeatable garante single worker pickup, advisory_xact_lock dentro
// do handler defende contra horizontal scaling drift).
const PAYMENTS_RECONCILE_INTENT_QUEUE = "bevox.payments.reconcile.intent";
const PAYMENTS_RECONCILE_INTENT_JOB_NAME = "payments-reconcile-intent";

// M5-P2a Item 5b — refund.requested reconcile cron. Mirror do intent
// (Risk-8): BullMQ repeatable + advisory_xact_lock(0x4256, 0x0002) no
// handler defendem em duas camadas contra workers concorrentes.
const PAYMENTS_RECONCILE_REFUND_QUEUE = "bevox.payments.reconcile.refund";
const PAYMENTS_RECONCILE_REFUND_JOB_NAME = "payments-reconcile-refund";

/**
 * How many times a job with a customer's message may lose its worker (a
 * deploy, a crash) and be taken by another. BullMQ's default is one: a second
 * death gave the message up. Both handlers may run again at any point.
 */
const MAX_LOST_WORKERS = 10;

async function main(): Promise<void> {
  env(); // valida env cedo (igual a src/index.ts)

  const log = logger();
  const cfg = env();

  // concurrency:1 default (BullMQ) — V1 throughput; raise per-worker when ingestion volume warrants.
  const workers: Worker[] = [
    new Worker(
      INGESTION_EVENT_QUEUE,
      async (job: Job) => handleIngestionEvent(job as Job<IngestionEventJob>),
      { connection: createBullMQConnection(), maxStalledCount: MAX_LOST_WORKERS },
    ),
    new Worker(BUFFER_CUTOFF_QUEUE, async (job: Job) => handleCutoff(job as Job<CutoffJob>), {
      connection: createBullMQConnection(),
      maxStalledCount: MAX_LOST_WORKERS,
    }),
    new Worker(TIMEOUT_QUEUE, async () => handleTimeoutScan(), {
      connection: createBullMQConnection(),
    }),
    new Worker(EXPIRY_QUEUE, async () => handleExpiryScan(), {
      connection: createBullMQConnection(),
    }),
    // C2 Google — push-drain (cron drena outbox), incremental (job por
    // conexão, gatilho webhook OU cron de safety), watch-renewal (cron).
    new Worker(GOOGLE_PUSH_QUEUE, async () => handleGooglePush(), {
      connection: createBullMQConnection(),
    }),
    new Worker(
      GOOGLE_INCREMENTAL_SYNC_QUEUE,
      async (job: Job) => {
        // Job de webhook → { connectionId }. Job de safety-cron (sem
        // payload) → varre TODAS as conexões ativas (#1 + #5).
        const data = (job.data ?? {}) as { connectionId?: string };
        if (data.connectionId) {
          await handleGoogleIncremental(job as Job<{ connectionId: string }>);
        } else {
          await handleGoogleIncrementalSafety();
        }
      },
      { connection: createBullMQConnection() },
    ),
    new Worker(GOOGLE_WATCH_RENEWAL_QUEUE, async () => handleGoogleWatchRenewal(), {
      connection: createBullMQConnection(),
    }),
    // C3 Waitlist — sweep (repeatable, safety) + nudge/drain. Nudge jobs
    // carregam WAITLIST_MATCH_JOB_NAME e caem no else (drain).
    new Worker(
      WAITLIST_MATCH_QUEUE,
      async (job: Job) => {
        if (job.name === WAITLIST_MATCH_SWEEP_JOB_NAME) {
          await runWaitlistSweep(cfg.WAITLIST_MATCH_DEAD_LETTER_MAX);
        } else {
          await drainWaitlistMatch(cfg.WAITLIST_MATCH_DEAD_LETTER_MAX);
        }
      },
      { connection: createBullMQConnection() },
    ),
    // P4 Payments — package expiry sweep (noturno).
    new Worker(PACKAGE_EXPIRY_QUEUE, async () => handlePackageExpirySweep(), {
      connection: createBullMQConnection(),
    }),
    // M5-P2a Item 5a — payment-intent reconcile cron. Handler aplica
    // pg_try_advisory_xact_lock(0x4256, 0x0001) TX-scope dentro do
    // getDb().transaction (defesa contra horizontal scaling).
    new Worker(PAYMENTS_RECONCILE_INTENT_QUEUE, async () => reconcileStuckIntents(), {
      connection: createBullMQConnection(),
    }),
    // M5-P2a Item 5b — refund.requested reconcile cron. Mirror do intent;
    // pg_try_advisory_xact_lock(0x4256, 0x0002) — workerId distinto permite
    // intent + refund crons rodarem concorrentes (locks independentes).
    new Worker(PAYMENTS_RECONCILE_REFUND_QUEUE, async () => reconcileStuckRefunds(), {
      connection: createBullMQConnection(),
    }),
    // Alerts — evaluates the alert rules. The handler takes
    // pg_try_advisory_xact_lock(0x4256, 0x0003) before deciding and writing.
    new Worker(ALERT_EVALUATION_QUEUE, async () => handleAlertEvaluation(), {
      connection: createBullMQConnection(),
    }),
    // FAQ — the results of the harness about the search copy of the published
    // items (harness contract 1.3.0). The harness produces this queue; one
    // result at a time. A result carries ids and codes, never content; the
    // retention below applies when the job itself names none.
    new Worker(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME, async (job: Job) => handleKnowledgeResult(job), {
      connection: createBullMQConnection(),
      concurrency: 1,
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 86_400, count: 1000 },
    }),
    // FAQ — the sweep: sends again the requests that got no result, gives up
    // after the limit, erases the old text of the unanswered searches, closes
    // the requests that call a model at their deadline and starts the triage
    // of the searches that wait. Rows are taken with FOR UPDATE SKIP LOCKED,
    // so two worker processes never send the same item; a triage is started
    // under its organization's lock, so they never start two for one.
    new Worker(FAQ_SWEEP_QUEUE, async () => handleFaqSweep(), {
      connection: createBullMQConnection(),
    }),
    // Team — the sweep that finishes the deletion of an account: asks the
    // identity provider again to delete the logins still there, and, thirty
    // days after it confirmed, deletes for good the person no membership
    // points at and takes the login's id off the others. Rows are taken with
    // FOR UPDATE SKIP LOCKED, so two worker processes never take the same one.
    new Worker(ACCOUNT_SWEEP_QUEUE, async () => handleAccountSweep(), {
      connection: createBullMQConnection(),
    }),
  ];

  const timeoutQueue = new Queue(TIMEOUT_QUEUE, {
    connection: createBullMQConnection(),
  });
  // Idempotent across restarts: BullMQ keys the repeatable by
  // (name, pattern), not jobId — re-adding upserts the single scheduler.
  await timeoutQueue.add(
    TIMEOUT_SCAN_JOB_NAME,
    {},
    {
      repeat: { pattern: TIMEOUT_SCAN_REPEAT_CRON },
    },
  );

  const expiryQueue = new Queue(EXPIRY_QUEUE, {
    connection: createBullMQConnection(),
  });
  // Idempotent across restarts: BullMQ keys the repeatable by
  // (name, pattern), not jobId — re-adding upserts the single scheduler.
  await expiryQueue.add(
    EXPIRY_SCAN_JOB_NAME,
    {},
    {
      repeat: { pattern: EXPIRY_SCAN_REPEAT_CRON },
    },
  );

  // C2 Google — repeatables. Idempotente across restarts: BullMQ keia o
  // repeatable por (name, pattern). O incremental-safety enfileira SEM
  // connectionId → o worker varre todas as conexões (sweep).
  const googlePushQueue = new Queue(GOOGLE_PUSH_QUEUE, {
    connection: createBullMQConnection(),
  });
  await googlePushQueue.add(
    GOOGLE_PUSH_JOB_NAME,
    {},
    {
      repeat: { pattern: GOOGLE_PUSH_REPEAT_CRON },
    },
  );

  const googleWatchRenewalQueue = new Queue(GOOGLE_WATCH_RENEWAL_QUEUE, {
    connection: createBullMQConnection(),
  });
  await googleWatchRenewalQueue.add(
    GOOGLE_WATCH_RENEWAL_JOB_NAME,
    {},
    {
      repeat: { pattern: GOOGLE_WATCH_RENEWAL_CRON },
    },
  );

  const googleIncrementalQueue = new Queue(GOOGLE_INCREMENTAL_SYNC_QUEUE, {
    connection: createBullMQConnection(),
  });
  await googleIncrementalQueue.add(
    GOOGLE_INCREMENTAL_SAFETY_JOB_NAME,
    {},
    {
      repeat: { pattern: GOOGLE_INCREMENTAL_SAFETY_CRON },
    },
  );

  const waitlistMatchQueue = new Queue(WAITLIST_MATCH_QUEUE, {
    connection: createBullMQConnection(),
  });
  // Idempotente across restarts: BullMQ keia o repeatable por (name, pattern).
  await waitlistMatchQueue.add(
    WAITLIST_MATCH_SWEEP_JOB_NAME,
    {},
    {
      repeat: { pattern: cfg.WAITLIST_MATCH_CRON },
    },
  );

  // P4 Payments — repeatable cron de expiry de CustomerPackage.
  const packageExpiryQueue = new Queue(PACKAGE_EXPIRY_QUEUE, {
    connection: createBullMQConnection(),
  });
  await packageExpiryQueue.add(
    PACKAGE_EXPIRY_JOB_NAME,
    {},
    {
      repeat: { pattern: cfg.PACKAGE_EXPIRY_CRON },
    },
  );

  // M5-P2a Item 5a — repeatable payment-intent reconcile cron.
  // Idempotente across restarts: BullMQ keia o repeatable por (name, pattern).
  const paymentsReconcileIntentQueue = new Queue(PAYMENTS_RECONCILE_INTENT_QUEUE, {
    connection: createBullMQConnection(),
  });
  await paymentsReconcileIntentQueue.add(
    PAYMENTS_RECONCILE_INTENT_JOB_NAME,
    {},
    {
      repeat: { pattern: cfg.PAYMENTS_RECONCILE_INTENT_CRON },
    },
  );

  // M5-P2a Item 5b — repeatable refund.requested reconcile cron.
  // Idempotente across restarts: BullMQ keia o repeatable por (name, pattern).
  const paymentsReconcileRefundQueue = new Queue(PAYMENTS_RECONCILE_REFUND_QUEUE, {
    connection: createBullMQConnection(),
  });
  await paymentsReconcileRefundQueue.add(
    PAYMENTS_RECONCILE_REFUND_JOB_NAME,
    {},
    {
      repeat: { pattern: cfg.PAYMENTS_RECONCILE_REFUND_CRON },
    },
  );

  // Alerts — the evaluation schedule. This one uses the job scheduler API
  // with a fixed id instead of `add(..., { repeat })`: a repeatable is keyed
  // by (name, pattern), so changing ALERT_EVALUATION_CRON would leave the old
  // schedule running next to the new one; upserting the scheduler by id
  // replaces it.
  const alertEvaluationQueue = new Queue(ALERT_EVALUATION_QUEUE, {
    connection: createBullMQConnection(),
  });
  await alertEvaluationQueue.upsertJobScheduler(
    ALERT_EVALUATION_SCHEDULER_ID,
    { pattern: cfg.ALERT_EVALUATION_CRON },
    { name: ALERT_EVALUATION_JOB_NAME, data: {} },
  );

  // FAQ — the sweep's schedule, with a fixed id as the alert evaluation's:
  // one schedule, whatever its interval. Its jobs carry nothing, and only
  // the last ones are kept.
  const faqSweepQueue = new Queue(FAQ_SWEEP_QUEUE, {
    connection: createBullMQConnection(),
  });
  await faqSweepQueue.upsertJobScheduler(
    FAQ_SWEEP_SCHEDULER_ID,
    { every: FAQ_SWEEP_EVERY_MS },
    {
      name: FAQ_SWEEP_JOB_NAME,
      data: {},
      opts: { removeOnComplete: { count: 100 }, removeOnFail: { count: 100 } },
    },
  );

  // Team — the account sweep's schedule, with a fixed id as the FAQ sweep's.
  // Its jobs carry nothing, and only the last ones are kept.
  const accountSweepQueue = new Queue(ACCOUNT_SWEEP_QUEUE, {
    connection: createBullMQConnection(),
  });
  await accountSweepQueue.upsertJobScheduler(
    ACCOUNT_SWEEP_SCHEDULER_ID,
    { every: ACCOUNT_SWEEP_EVERY_MS },
    {
      name: ACCOUNT_SWEEP_JOB_NAME,
      data: {},
      opts: { removeOnComplete: { count: 100 }, removeOnFail: { count: 100 } },
    },
  );

  for (const w of workers) {
    w.on("failed", (job, err) => {
      log.error({ worker: w.name, jobId: job?.id, err: errorForLog(err) }, "worker job failed");
    });
    w.on("error", (err) => {
      log.error({ worker: w.name, err: errorForLog(err) }, "worker connection error");
      captureException(err, { kind: "worker_error", worker: w.name });
    });
  }
  log.info("B2 orchestration workers started");

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => {
      log.error("worker shutdown timeout — force exit");
      process.exit(1);
    }, 25_000).unref();
    await Promise.all(workers.map((w) => w.close()));
    await timeoutQueue.close();
    await expiryQueue.close();
    await googlePushQueue.close();
    await googleWatchRenewalQueue.close();
    await googleIncrementalQueue.close();
    await waitlistMatchQueue.close();
    await packageExpiryQueue.close();
    await paymentsReconcileIntentQueue.close();
    await paymentsReconcileRefundQueue.close();
    await alertEvaluationQueue.close();
    await faqSweepQueue.close();
    await accountSweepQueue.close();
    await closeQueues();
    try {
      await closeDb();
    } catch (e) {
      log.error({ err: errorForLog(e) }, "closeDb failed during shutdown");
    }
    try {
      await shutdownTelemetry();
    } catch (e) {
      log.error({ err: errorForLog(e) }, "shutdownTelemetry failed during shutdown");
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err: unknown) => {
  captureException(err, { kind: "worker_bootstrap" });
  logger().error({ err: errorForLog(err) }, "worker fatal");
  process.exit(1);
});
