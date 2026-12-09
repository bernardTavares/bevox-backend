/**
 * Wire format of the staff read routes (Module 17).
 *
 * Every read is built by one of the `to*` functions below, which end in a
 * parse. Zod drops the keys a schema does not declare, so a column added to
 * a table never reaches a client by accident, and a value of the wrong type
 * fails here instead of in the client.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.Staff*). test/unit/openapi-staff-read-contract.test.ts
 * keeps the two in step.
 */
import { z } from "zod";

import { errors } from "@/shared/errors.js";

type Row = Record<string, unknown>;

export const EXECUTION_MODES = ["manual_assisted", "copilot", "autonomous_supervised"] as const;

/** The values of the `executions_status_check` constraint (db/schema/executions.ts). */
export const EXECUTION_STATUSES = [
  "pending",
  "dispatching",
  "processing",
  "waiting_input",
  "completing",
  "waiting_approval",
  "done",
  "error",
  "timeout",
  "cancelled",
  "dead_letter",
  "rejected",
  "expired",
] as const;

/**
 * How an attempt of an execution stands (table `execution_attempts`, written
 * by src/modules/executions/attempts.ts): `running` while it is open, then
 * the outcome that ended it.
 */
export const ATTEMPT_OUTCOMES = [
  "running",
  "completed",
  "failed",
  "retried",
  "dead_letter",
  "cancelled",
  "timeout",
] as const;

export const DASHBOARD_WINDOWS = ["24h", "7d"] as const;
export type DashboardWindow = (typeof DASHBOARD_WINDOWS)[number];

// Identifiers are uuid columns: the database guarantees the format.
const id = z.string();
// ISO 8601 in UTC, produced by toIso().
const isoDateTime = z.string();
const count = z.number().int().nonnegative();

/** A timestamptz column arrives as a Date; the wire carries ISO 8601 in UTC. */
export function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * A row that does not fit the declared format is a server fault. A bare
 * `parse` would raise a ZodError, which the error handler reports to the
 * client as invalid input.
 */
function build<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw errors.internal("staff read: unexpected row shape", result.error);
  }
  return result.data;
}

function durationMs(dispatchedAt: unknown, completedAt: unknown): number | null {
  const start = toIso(dispatchedAt);
  const end = toIso(completedAt);
  if (start === null || end === null) return null;
  return Math.max(0, new Date(end).getTime() - new Date(start).getTime());
}

// ----- Executions -----

export const StaffExecutionSummarySchema = z.object({
  id,
  organization_id: id,
  organization_name: z.string(),
  conversation_id: id,
  conversation_key: z.string().nullable(),
  buffer_window_id: id.nullable(),
  execution_mode: z.enum(EXECUTION_MODES),
  status: z.enum(EXECUTION_STATUSES),
  processing_timeout_ms: z.number().int(),
  original_execution_id: id.nullable(),
  dispatched_at: isoDateTime.nullable(),
  timeout_at: isoDateTime.nullable(),
  completed_at: isoDateTime.nullable(),
  created_at: isoDateTime,
  updated_at: isoDateTime,
  duration_ms: z.number().int().nullable(),
  // Numbers only: a list never carries the content of a step or an attempt.
  attempt_count: count,
  // Prompt plus completion tokens over the traces of the execution.
  total_tokens: count,
  // Estimated cost over the traces, in millionths of a US dollar.
  total_cost_usd_micros: count,
});
export type StaffExecutionSummary = z.infer<typeof StaffExecutionSummarySchema>;

export const StaffManualActionSchema = z.object({
  id,
  action_type: z.string(),
  reason: z.string(),
  actor_staff_id: z.string(),
  buffer_window_id: id.nullable(),
  request_payload_json: z.unknown(),
  result_snapshot_json: z.unknown(),
  created_at: isoDateTime,
});
export type StaffManualAction = z.infer<typeof StaffManualActionSchema>;

export const StaffExecutionAttemptSchema = z.object({
  attempt_number: z.number().int().positive(),
  started_at: isoDateTime,
  ended_at: isoDateTime.nullable(),
  outcome: z.enum(ATTEMPT_OUTCOMES),
  // A short code or the harness's failure reason, at most 500 characters.
  error_summary: z.string().nullable(),
  // ended_at - started_at, computed by the query; null while the attempt is open.
  duration_ms: z.number().int().nonnegative().nullable(),
});
export type StaffExecutionAttempt = z.infer<typeof StaffExecutionAttemptSchema>;

export const StaffExecutionDetailSchema = StaffExecutionSummarySchema.extend({
  result_payload: z.unknown(),
  // First attempt to last.
  attempts: z.array(StaffExecutionAttemptSchema),
  manual_actions: z.array(StaffManualActionSchema),
  // Trace entries the backend refused for this execution.
  traces_rejected: count,
});
export type StaffExecutionDetail = z.infer<typeof StaffExecutionDetailSchema>;

function executionFields(row: Row): Row {
  return {
    ...row,
    dispatched_at: toIso(row["dispatched_at"]),
    timeout_at: toIso(row["timeout_at"]),
    completed_at: toIso(row["completed_at"]),
    created_at: toIso(row["created_at"]),
    updated_at: toIso(row["updated_at"]),
    duration_ms: durationMs(row["dispatched_at"], row["completed_at"]),
  };
}

export function toExecutionSummary(row: Row): StaffExecutionSummary {
  return build(StaffExecutionSummarySchema, executionFields(row));
}

export function toManualAction(row: Row): StaffManualAction {
  return build(StaffManualActionSchema, { ...row, created_at: toIso(row["created_at"]) });
}

export function toExecutionAttempt(row: Row): StaffExecutionAttempt {
  return build(StaffExecutionAttemptSchema, {
    ...row,
    started_at: toIso(row["started_at"]),
    ended_at: toIso(row["ended_at"]),
  });
}

export function toExecutionDetail(
  row: Row,
  manualActions: Row[],
  attempts: Row[],
): StaffExecutionDetail {
  return build(StaffExecutionDetailSchema, {
    ...executionFields(row),
    result_payload: row["result_payload"] ?? null,
    attempts: attempts.map(toExecutionAttempt),
    manual_actions: manualActions.map(toManualAction),
    traces_rejected: row["rejected_trace_count"],
  });
}

// ----- Buffer windows -----

export const StaffWindowSummarySchema = z.object({
  id,
  organization_id: id,
  organization_name: z.string(),
  channel_connection_id: id.nullable(),
  conversation_id: id.nullable(),
  conversation_key: z.string(),
  window_sequence: z.number().int(),
  state: z.string(),
  opened_at: isoDateTime,
  cutoff_at: isoDateTime.nullable(),
  closed_at: isoDateTime.nullable(),
  message_count: count,
  latest_execution_id: id.nullable(),
  latest_execution_status: z.string().nullable(),
});
export type StaffWindowSummary = z.infer<typeof StaffWindowSummarySchema>;

export const StaffMessageSchema = z.object({
  id,
  external_message_id: z.string(),
  direction: z.string(),
  content_text: z.string().nullable(),
  message_created_at: isoDateTime.nullable(),
  has_media: z.boolean(),
});
export type StaffMessage = z.infer<typeof StaffMessageSchema>;

export const StaffWindowDetailSchema = StaffWindowSummarySchema.extend({
  messages: z.array(StaffMessageSchema),
});
export type StaffWindowDetail = z.infer<typeof StaffWindowDetailSchema>;

function windowFields(row: Row): Row {
  return {
    ...row,
    opened_at: toIso(row["opened_at"]),
    cutoff_at: toIso(row["cutoff_at"]),
    closed_at: toIso(row["closed_at"]),
  };
}

export function toWindowSummary(row: Row): StaffWindowSummary {
  return build(StaffWindowSummarySchema, windowFields(row));
}

export function toMessage(row: Row): StaffMessage {
  return build(StaffMessageSchema, {
    ...row,
    message_created_at: toIso(row["message_created_at"]),
    has_media: row["has_media"] === true,
  });
}

export function toWindowDetail(row: Row, messages: Row[]): StaffWindowDetail {
  return build(StaffWindowDetailSchema, {
    ...windowFields(row),
    messages: messages.map(toMessage),
  });
}

// ----- Traces and intents -----

export const StaffTraceSchema = z.object({
  id,
  step_type: z.string(),
  step_name: z.string(),
  input_json: z.unknown(),
  output_json: z.unknown(),
  duration_ms: z.number().int().nullable(),
  created_at: isoDateTime,
  // Harness contract 1.2.0. A row written before it is step 0 of attempt 1,
  // with no content, no usage and no step time.
  step: z.number().int().nonnegative(),
  attempt: z.number().int().positive(),
  content: z.string().nullable(),
  model: z.string().nullable(),
  prompt_tokens: z.number().int().nullable(),
  completion_tokens: z.number().int().nullable(),
  cost_usd_micros: z.number().int().nullable(),
  is_error: z.boolean(),
  step_at: isoDateTime.nullable(),
});
export type StaffTrace = z.infer<typeof StaffTraceSchema>;

export function toTrace(row: Row): StaffTrace {
  return build(StaffTraceSchema, {
    ...row,
    created_at: toIso(row["created_at"]),
    step_at: toIso(row["step_at"]),
  });
}

export const StaffIntentsSchema = z.object({
  data: z.array(z.unknown()),
  last_intent: z.string().nullable(),
});
export type StaffIntents = z.infer<typeof StaffIntentsSchema>;

export function toIntents(data: unknown[], lastIntent: string | null): StaffIntents {
  return build(StaffIntentsSchema, { data, last_intent: lastIntent });
}

// ----- Audit -----

export const StaffAuditEventSchema = z.object({
  id,
  organization_id: id,
  organization_name: z.string(),
  entity_type: z.string(),
  entity_id: id.nullable(),
  action: z.string(),
  actor_type: z.string(),
  actor_id: id.nullable(),
  reason_text: z.string().nullable(),
  before_json: z.unknown(),
  after_json: z.unknown(),
  execution_id: id.nullable(),
  created_at: isoDateTime,
});
export type StaffAuditEvent = z.infer<typeof StaffAuditEventSchema>;

export function toAuditEvent(row: Row): StaffAuditEvent {
  return build(StaffAuditEventSchema, { ...row, created_at: toIso(row["created_at"]) });
}

// ----- Dashboard and organization health -----

export interface WindowBuckets {
  from: Date;
  to: Date;
  stepSeconds: number;
  starts: Date[];
}

/**
 * The buckets of a dashboard window, aligned to the clock in UTC. The window
 * starts at its first bucket, so the totals and the series cover the same
 * period.
 */
export function windowBuckets(window: DashboardWindow, now: Date = new Date()): WindowBuckets {
  const stepSeconds = window === "24h" ? 3600 : 86400;
  const bucketCount = window === "24h" ? 24 : 7;
  const stepMs = stepSeconds * 1000;
  const last = Math.floor(now.getTime() / stepMs) * stepMs;
  const starts = Array.from(
    { length: bucketCount },
    (_, i) => new Date(last - (bucketCount - 1 - i) * stepMs),
  );
  return { from: starts[0]!, to: now, stepSeconds, starts };
}

export const StaffDashboardOverviewSchema = z.object({
  window: z.enum(DASHBOARD_WINDOWS),
  from: isoDateTime,
  to: isoDateTime,
  // Buffer windows by state, as they are now.
  windows: z.record(z.string(), count),
  open_windows: count,
  // Executions by status, inside the window.
  executions: z.record(z.string(), count),
  total_executions: count,
  error_rate: z.number(),
  // Executions in dead_letter, as they are now.
  dead_letters: count,
  series: z.array(z.object({ bucket_start: isoDateTime, total: count, errors: count })),
});
export type StaffDashboardOverview = z.infer<typeof StaffDashboardOverviewSchema>;

export function toDashboardOverview(value: unknown): StaffDashboardOverview {
  return build(StaffDashboardOverviewSchema, value);
}

export const StaffOrganizationHealthSchema = z.object({
  organization_id: id,
  organization_name: z.string(),
  // Inside the window:
  total_count: count,
  error_count: count,
  dead_letter_count: count,
  // As they are now:
  in_flight_count: count,
  open_windows: count,
  last_completed_at: isoDateTime.nullable(),
});
export type StaffOrganizationHealth = z.infer<typeof StaffOrganizationHealthSchema>;

export const StaffOrganizationHealthListSchema = z.object({
  window: z.enum(DASHBOARD_WINDOWS),
  from: isoDateTime,
  to: isoDateTime,
  data: z.array(StaffOrganizationHealthSchema),
});
export type StaffOrganizationHealthList = z.infer<typeof StaffOrganizationHealthListSchema>;

export function toOrganizationHealthList(value: unknown): StaffOrganizationHealthList {
  return build(StaffOrganizationHealthListSchema, value);
}

// ----- Harness health -----

/**
 * down: no live harness instance; degraded: instances are alive but the
 * oldest waiting dispatch job has waited longer than the limit; ok otherwise.
 */
export const HARNESS_STATUSES = ["ok", "degraded", "down"] as const;

export const StaffHarnessInstanceSchema = z.object({
  instance_id: z.string(),
  version: z.string(),
  contract_version: z.string(),
  // contract_version equals the version this backend implements.
  contract_matches: z.boolean(),
  started_at: isoDateTime,
  last_beat_at: isoDateTime,
});
export type StaffHarnessInstance = z.infer<typeof StaffHarnessInstanceSchema>;

export const StaffDispatchQueueSchema = z.object({
  waiting: count,
  active: count,
  delayed: count,
  failed: count,
  // Whole seconds since the job at the head of the wait list was created;
  // null when nothing waits.
  oldest_waiting_age_seconds: count.nullable(),
});
export type StaffDispatchQueue = z.infer<typeof StaffDispatchQueueSchema>;

export const StaffHarnessHealthSchema = z.object({
  status: z.enum(HARNESS_STATUSES),
  checked_at: isoDateTime,
  expected_contract_version: z.string(),
  queue_wait_degraded_seconds: z.number().int().positive(),
  // Oldest first.
  instances: z.array(StaffHarnessInstanceSchema),
  queue: StaffDispatchQueueSchema,
  last_completed_at: isoDateTime.nullable(),
});
export type StaffHarnessHealth = z.infer<typeof StaffHarnessHealthSchema>;

export interface HarnessHealthInput {
  status: (typeof HARNESS_STATUSES)[number];
  checkedAt: Date;
  expectedContractVersion: string;
  queueWaitDegradedSeconds: number;
  /** Heartbeat values (harness contract `HarnessHeartbeat`), already validated. */
  instances: Array<{
    instance_id: string;
    version: string;
    contract_version: string;
    started_at: string;
    beat_at: string;
  }>;
  queue: {
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
    oldestWaitingAgeSeconds: number | null;
  };
  lastCompletedAt: unknown;
}

export function toHarnessHealth(input: HarnessHealthInput): StaffHarnessHealth {
  return build(StaffHarnessHealthSchema, {
    status: input.status,
    checked_at: toIso(input.checkedAt),
    expected_contract_version: input.expectedContractVersion,
    queue_wait_degraded_seconds: input.queueWaitDegradedSeconds,
    instances: input.instances.map((instance) => ({
      instance_id: instance.instance_id,
      version: instance.version,
      contract_version: instance.contract_version,
      contract_matches: instance.contract_version === input.expectedContractVersion,
      started_at: toIso(instance.started_at),
      last_beat_at: toIso(instance.beat_at),
    })),
    queue: {
      waiting: input.queue.waiting,
      active: input.queue.active,
      delayed: input.queue.delayed,
      failed: input.queue.failed,
      oldest_waiting_age_seconds: input.queue.oldestWaitingAgeSeconds,
    },
    last_completed_at: toIso(input.lastCompletedAt),
  });
}
