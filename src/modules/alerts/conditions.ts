/**
 * The five alert conditions. Each has a reading (a query, or the harness
 * health) and a pure judgment of what was read; the judgments are what the
 * unit tests cover, the readings are covered by the alerts integration test.
 *
 * Every comparison with the threshold is strictly greater, except
 * `harness_down`, which is a state (the count of evaluations in a row is
 * kept by the evaluator, through the pending alert). The minimum sample of
 * the error rate is "at least".
 *
 * The clock is a parameter: a reading never asks for the current time. Raw
 * parameterized SQL via getDb(), explicit columns; nothing is written.
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import {
  type HarnessStatus,
  readHarnessHealth as readRealHarnessHealth,
} from "@/modules/staff-ops/harness-health.js";
import { errors, isAppError } from "@/shared/errors.js";

import type { AlertRuleRow } from "./repository.js";
import { ALERT_RULE_CATALOG, scopeKeyOf } from "./rules.js";

export interface Observation {
  scopeKey: string; // "platform" | "org:<uuid>"
  organizationId: string | null;
  breached: boolean;
  value: number;
  totalExecutions?: number;
  errorExecutions?: number;
  stuckWindows?: number;
}

/** null = the condition could not be read; the rule is skipped this time. */
export type Observed = Observation[] | null;

/** What a rule reading needs besides the database. */
export interface ConditionDeps {
  /** The time of this evaluation. */
  now: Date;
  readHarnessHealth: () => Promise<{ status: HarnessStatus }>;
}

export type HarnessDeps = Pick<ConditionDeps, "readHarnessHealth">;

const defaultHarnessDeps: HarnessDeps = {
  readHarnessHealth: () => readRealHarnessHealth(),
};

const PLATFORM = { scopeKey: scopeKeyOf(null), organizationId: null } as const;

// ---------------------------------------------------------------------------
// Judgments (pure)
// ---------------------------------------------------------------------------

export function judgeDeadLetterSpike(input: { count: number; threshold: number }): Observation {
  return { ...PLATFORM, breached: input.count > input.threshold, value: input.count };
}

/**
 * The error rate of one organization, in percent (not rounded). No
 * observation (null) below the minimum sample: too few executions say
 * nothing about the rate.
 */
export function judgeErrorRate(input: {
  organizationId: string;
  totalExecutions: number;
  errorExecutions: number;
  threshold: number;
  minSample: number;
}): Observation | null {
  const { organizationId, totalExecutions, errorExecutions } = input;
  if (totalExecutions <= 0 || totalExecutions < input.minSample) return null;
  const value = (errorExecutions / totalExecutions) * 100;
  return {
    scopeKey: scopeKeyOf(organizationId),
    organizationId,
    breached: value > input.threshold,
    value,
    totalExecutions,
    errorExecutions,
  };
}

/** A state: 1 while the harness is down, 0 otherwise. */
export function judgeHarnessDown(status: HarnessStatus): Observation {
  const down = status === "down";
  return { ...PLATFORM, breached: down, value: down ? 1 : 0 };
}

/**
 * The age in whole minutes of the oldest open window (null with none, read
 * as 0), and how many open windows are older than the threshold.
 */
export function judgeStuckWindow(input: {
  oldestAgeMinutes: number | null;
  stuckWindows: number;
  threshold: number;
}): Observation {
  const value = input.oldestAgeMinutes ?? 0;
  return {
    ...PLATFORM,
    breached: value > input.threshold,
    value,
    stuckWindows: input.stuckWindows,
  };
}

/** The age in whole minutes of the organization's oldest unanswered message. */
export function judgeHumanQueueAge(input: {
  organizationId: string;
  oldestAgeMinutes: number;
  threshold: number;
}): Observation {
  return {
    scopeKey: scopeKeyOf(input.organizationId),
    organizationId: input.organizationId,
    breached: input.oldestAgeMinutes > input.threshold,
    value: input.oldestAgeMinutes,
  };
}

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

/** The rule's counting window, or the catalog's default when the column is empty. */
function windowMinutesOf(rule: AlertRuleRow): number {
  const minutes = rule.window_minutes ?? ALERT_RULE_CATALOG[rule.kind].defaults.windowMinutes;
  if (minutes === null) throw errors.internal(`alert rule ${rule.kind} has no counting window`);
  return minutes;
}

/** The rule's minimum sample, or the catalog's default when the column is empty. */
function minSampleOf(rule: AlertRuleRow): number {
  const sample = rule.min_sample ?? ALERT_RULE_CATALOG[rule.kind].defaults.minSample;
  if (sample === null) throw errors.internal(`alert rule ${rule.kind} has no minimum sample`);
  return sample;
}

function windowStart(now: Date, minutes: number): string {
  return new Date(now.getTime() - minutes * 60_000).toISOString();
}

/**
 * Dead-letter executions in the window, counted by the time of the
 * transition (`updated_at`), the order of the staff dead-letter list.
 */
export async function readDeadLetterSpike(rule: AlertRuleRow, now: Date): Promise<Observed> {
  const from = windowStart(now, windowMinutesOf(rule));
  const res = await getDb().execute(
    sql`SELECT COUNT(*)::int AS count
          FROM executions
         WHERE status = 'dead_letter'
           AND updated_at >= ${from}::timestamptz`,
  );
  const count = Number((res.rows[0] as { count: number } | undefined)?.count ?? 0);
  return [judgeDeadLetterSpike({ count, threshold: rule.threshold })];
}

/**
 * One observation per organization with at least the minimum sample of
 * executions in the window. Same window and same definition of an error as
 * the staff dashboard: `COALESCE(dispatched_at, created_at)` in the window,
 * `status IN ('error','dead_letter')`.
 */
export async function readErrorRates(rule: AlertRuleRow, now: Date): Promise<Observed> {
  const from = windowStart(now, windowMinutesOf(rule));
  const minSample = minSampleOf(rule);
  const res = await getDb().execute(
    sql`SELECT organization_id,
               COUNT(*)::int AS total_executions,
               COUNT(*) FILTER (WHERE status IN ('error','dead_letter'))::int AS error_executions
          FROM executions
         WHERE COALESCE(dispatched_at, created_at) >= ${from}::timestamptz
         GROUP BY organization_id
        HAVING COUNT(*) >= ${minSample}
         ORDER BY organization_id`,
  );
  const rows = res.rows as Array<{
    organization_id: string;
    total_executions: number;
    error_executions: number;
  }>;
  const observations: Observation[] = [];
  for (const row of rows) {
    const o = judgeErrorRate({
      organizationId: row.organization_id,
      totalExecutions: Number(row.total_executions),
      errorExecutions: Number(row.error_executions),
      threshold: rule.threshold,
      minSample,
    });
    if (o) observations.push(o);
  }
  return observations;
}

/**
 * The harness health, read once. When it cannot be read
 * (HARNESS_HEALTH_UNAVAILABLE) there is no observation: the rule neither
 * opens nor resolves anything this time. Any other error propagates.
 */
export async function readHarnessDown(
  _rule: AlertRuleRow,
  deps: HarnessDeps = defaultHarnessDeps,
): Promise<Observed> {
  try {
    const health = await deps.readHarnessHealth();
    return [judgeHarnessDown(health.status)];
  } catch (err) {
    if (isAppError(err) && err.code === "HARNESS_HEALTH_UNAVAILABLE") return null;
    throw err;
  }
}

/**
 * The open windows: the age in whole minutes of the oldest one, and how many
 * are older than the threshold. A window's opening time is its `created_at`
 * column (the staff reads show it as `opened_at`).
 */
export async function readStuckWindows(rule: AlertRuleRow, now: Date): Promise<Observed> {
  const res = await getDb().execute(
    sql`SELECT MAX(age_minutes)::int AS oldest_age_minutes,
               COUNT(*) FILTER (WHERE age_minutes > ${rule.threshold})::int AS stuck_windows
          FROM (SELECT GREATEST(0, floor(extract(epoch FROM (${now.toISOString()}::timestamptz - created_at)) / 60))
                         AS age_minutes
                  FROM buffer_windows
                 WHERE state = 'open') AS open_windows`,
  );
  const row = res.rows[0] as
    | { oldest_age_minutes: number | null; stuck_windows: number }
    | undefined;
  const oldest = row?.oldest_age_minutes;
  return [
    judgeStuckWindow({
      oldestAgeMinutes: oldest === null || oldest === undefined ? null : Number(oldest),
      stuckWindows: Number(row?.stuck_windows ?? 0),
      threshold: rule.threshold,
    }),
  ];
}

/**
 * One observation per organization with a message waiting for a person: an
 * inbound message later than the conversation's last outbound one, in a
 * conversation the AI does not own. Closed conversations do not count, nor
 * does a disabled organization, where nobody can answer. Only a reply sent
 * through this backend is known here: a conversation answered elsewhere counts
 * until it is returned to the AI.
 */
export async function readHumanQueueAges(rule: AlertRuleRow, now: Date): Promise<Observed> {
  const res = await getDb().execute(
    sql`SELECT c.organization_id,
               GREATEST(0, floor(extract(epoch FROM
                 (${now.toISOString()}::timestamptz - MIN(waiting.since))) / 60))::int
                 AS oldest_age_minutes
          FROM conversations c
          JOIN organizations o ON o.id = c.organization_id
                              AND o.status IN ('active','suspended')
          JOIN conversation_pipeline_state cps ON cps.conversation_id = c.id
         CROSS JOIN LATERAL (
               SELECT MIN(m.message_created_at) AS since
                 FROM message_records m
                WHERE m.conversation_key = cps.conversation_key
                  AND m.direction = 'incoming'
                  AND m.message_created_at > COALESCE(
                        (SELECT MAX(r.message_created_at)
                           FROM message_records r
                          WHERE r.conversation_key = cps.conversation_key
                            AND r.direction = 'outgoing'), '-infinity')) AS waiting
         WHERE c.current_owner_type <> 'ai'
           AND c.status <> 'closed'
           AND waiting.since IS NOT NULL
         GROUP BY c.organization_id
         ORDER BY c.organization_id`,
  );
  const rows = res.rows as Array<{ organization_id: string; oldest_age_minutes: number }>;
  return rows.map((row) =>
    judgeHumanQueueAge({
      organizationId: row.organization_id,
      oldestAgeMinutes: Number(row.oldest_age_minutes),
      threshold: rule.threshold,
    }),
  );
}

/** The reading of the rule's kind. */
export async function observeRule(rule: AlertRuleRow, deps: ConditionDeps): Promise<Observed> {
  switch (rule.kind) {
    case "dead_letter_spike":
      return readDeadLetterSpike(rule, deps.now);
    case "error_rate":
      return readErrorRates(rule, deps.now);
    case "harness_down":
      return readHarnessDown(rule, deps);
    case "stuck_window":
      return readStuckWindows(rule, deps.now);
    case "human_queue_age":
      return readHumanQueueAges(rule, deps.now);
    default: {
      const unknownKind: never = rule.kind;
      throw errors.internal(`unknown alert rule kind: ${String(unknownKind)}`);
    }
  }
}
