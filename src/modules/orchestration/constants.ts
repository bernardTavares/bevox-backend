/**
 * Orchestration constants. DEFAULT_SYSTEM_PROMPT is the safe canonical
 * fallback persona used when an org has no agent_configs row yet — the
 * harness consumes system_prompt verbatim (PRD harness §5.11), so it
 * must never be empty. Per-org customization replaces it via the
 * agent_configs row (canon §5.5 Módulo 8).
 */

export const DEFAULT_SYSTEM_PROMPT =
  "Você é o assistente virtual de atendimento desta empresa. " +
  "Responda de forma cordial, objetiva e em português do Brasil. " +
  "Use apenas informações confirmadas; quando não souber, ofereça " +
  "encaminhar a um atendente humano. Nunca invente dados de agenda, " +
  "preços ou políticas.";

export const CUTOFF_JOB_NAME = "buffer.cutoff";
export const TIMEOUT_SCAN_JOB_NAME = "timeout.scan";
export const TIMEOUT_SCAN_REPEAT_CRON = "*/2 * * * *";
/** Lease TTL for the cutoff claim (ms). */
export const CUTOFF_CLAIM_LEASE_MS = 60_000;
export const EXPIRY_SCAN_JOB_NAME = "approval.expiry.scan";
/** A cada 10 min — TTL é horas (env), varredura barata. */
export const EXPIRY_SCAN_REPEAT_CRON = "*/10 * * * *";

/**
 * BullMQ job id of a buffer-window cutoff check. One id per inbound message
 * (the window's message count), so a later message always schedules a real
 * job: BullMQ ignores an add whose id still exists, and completed jobs are
 * kept for 7 days (removeOnComplete), so a single id per window would make
 * every message after the first check a no-op.
 *
 * No ":" in the id. BullMQ rejects a custom id that contains ":" unless it
 * splits into exactly three parts ("Custom Id cannot contain :").
 */
export function cutoffJobId(bufferWindowId: string, messageCount: number): string {
  return `cutoff-${bufferWindowId}-m${messageCount}`;
}

/** Job id of the cutoff re-check scheduled when an execution releases the guard. */
export function cutoffReleaseJobId(bufferWindowId: string, executionId: string): string {
  return `cutoff-${bufferWindowId}-r-${executionId}`;
}

/**
 * The most messages a dispatch may carry, the events of the conversation
 * included: the harness rejects a payload with more (MAX_MESSAGES /
 * `messages.maxItems` in the contract).
 */
export const DISPATCH_MESSAGES_MAX = 100;

/**
 * How many of the most recent text messages of a conversation go into a
 * dispatch: 50 leaves room for the events between them and keeps the prompt
 * small.
 */
export const DISPATCH_HISTORY_LIMIT = 50;
