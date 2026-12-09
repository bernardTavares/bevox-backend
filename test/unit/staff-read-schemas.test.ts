import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ATTEMPT_OUTCOMES,
  EXECUTION_STATUSES,
  StaffExecutionSummarySchema,
  toAuditEvent,
  toExecutionDetail,
  toExecutionSummary,
  toHarnessHealth,
  toIso,
  toTrace,
  toWindowDetail,
  windowBuckets,
} from "@/modules/staff-ops/read.schemas.js";

const ORG = "0193e45a-c5e4-7000-b000-000000000a01";
const EXEC = "0193e45a-c5e4-7000-b000-000000000e01";
const CONV = "0193e45a-c5e4-7000-b000-000000000c01";

const executionRow = {
  id: EXEC,
  organization_id: ORG,
  organization_name: "Org Alpha",
  conversation_id: CONV,
  conversation_key: "channel:wa:acc:1",
  buffer_window_id: null,
  execution_mode: "autonomous_supervised",
  status: "done",
  processing_timeout_ms: 120000,
  original_execution_id: null,
  dispatched_at: new Date("2026-12-07T10:00:00.000Z"),
  timeout_at: null,
  completed_at: new Date("2026-12-07T10:00:02.500Z"),
  created_at: new Date("2026-12-07T09:59:59.000Z"),
  updated_at: new Date("2026-12-07T10:00:02.500Z"),
  attempt_count: 2,
  total_tokens: 8589934588,
  total_cost_usd_micros: 528,
  rejected_trace_count: 3,
  // Columns the contract does not declare:
  execution_token_hash: "must-not-leave",
  processing_endpoint_url: "http://internal.example",
  result_payload: { intents: [{ name: "question" }] },
};

describe("staff read wire format", () => {
  it("drops columns the contract does not declare", () => {
    const out = toExecutionSummary(executionRow);
    expect(out).not.toHaveProperty("execution_token_hash");
    expect(out).not.toHaveProperty("processing_endpoint_url");
    expect(out).not.toHaveProperty("result_payload");
    expect(out).not.toHaveProperty("rejected_trace_count");
    expect(out.organization_name).toBe("Org Alpha");
  });

  it("carries the attempt count and the totals of the traces, numbers only", () => {
    const out = toExecutionSummary(executionRow);
    expect(out.attempt_count).toBe(2);
    expect(out.total_tokens).toBe(8589934588);
    expect(out.total_cost_usd_micros).toBe(528);
    const keys = Object.keys(StaffExecutionSummarySchema.shape);
    for (const content of ["content", "input_json", "output_json", "error_summary", "attempts"]) {
      expect(keys).not.toContain(content);
    }
    expect(() => toExecutionSummary({ ...executionRow, total_tokens: "180" })).toThrow();
  });

  it("writes timestamps as ISO 8601 in UTC and computes the duration", () => {
    const out = toExecutionSummary(executionRow);
    expect(out.dispatched_at).toBe("2026-12-07T10:00:00.000Z");
    expect(out.completed_at).toBe("2026-12-07T10:00:02.500Z");
    expect(out.timeout_at).toBeNull();
    expect(out.duration_ms).toBe(2500);
    expect(toExecutionSummary({ ...executionRow, completed_at: null }).duration_ms).toBeNull();
  });

  it("converts a timestamp given as text and rejects what is not a date", () => {
    expect(toIso("2026-12-07T07:00:00-03:00")).toBe("2026-12-07T10:00:00.000Z");
    expect(toIso(null)).toBeNull();
    expect(toIso("not a date")).toBeNull();
  });

  it("fails as an internal error, not as invalid input, on an unexpected row", () => {
    let thrown: unknown;
    try {
      toExecutionSummary({ ...executionRow, status: "not-a-status" });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as { code?: string }).code).toBe("INTERNAL");
  });

  it("lists exactly the statuses the executions table accepts", () => {
    const schemaPath = resolve(
      fileURLToPath(new URL(".", import.meta.url)),
      "../../db/schema/executions.ts",
    );
    const source = readFileSync(schemaPath, "utf8");
    const check = /table\.status\} IN \(([^)]*)\)/.exec(source);
    expect(check, "status check constraint not found").not.toBeNull();
    const inDatabase = [...check![1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect([...EXECUTION_STATUSES].sort()).toEqual(inDatabase.sort());
  });

  it("builds the execution detail with payload, attempts and manual actions", () => {
    const out = toExecutionDetail(executionRow, [], []);
    expect(out.attempts).toEqual([]);
    expect(out.traces_rejected).toBe(3);
    expect(out).not.toHaveProperty("rejected_trace_count");
    const withActions = toExecutionDetail(
      executionRow,
      [
        {
          id: "0193e45a-c5e4-7000-b000-000000000f01",
          action_type: "replay",
          reason: "endpoint is back",
          actor_staff_id: "0193e45a-c5e4-7000-b000-00000000a001",
          buffer_window_id: null,
          request_payload_json: null,
          result_snapshot_json: { new_execution_id: EXEC },
          created_at: new Date("2026-12-07T11:00:00.000Z"),
          organization_id: ORG,
        },
      ],
      [],
    );
    expect(withActions.result_payload).toEqual({ intents: [{ name: "question" }] });
    expect(withActions.manual_actions).toHaveLength(1);
    expect(withActions.manual_actions[0]).not.toHaveProperty("organization_id");
    expect(withActions.manual_actions[0]!.created_at).toBe("2026-12-07T11:00:00.000Z");
  });

  it("builds the attempts of the detail, with their durations", () => {
    const out = toExecutionDetail(
      executionRow,
      [],
      [
        {
          attempt_number: 1,
          started_at: new Date("2026-12-07T10:00:00.000Z"),
          ended_at: new Date("2026-12-07T10:00:01.500Z"),
          outcome: "retried",
          error_summary: "harness_failed",
          duration_ms: 1500,
          id: "0193e45a-c5e4-7000-b000-0000000000c9",
          organization_id: ORG,
        },
        {
          attempt_number: 2,
          started_at: new Date("2026-12-07T10:00:02.000Z"),
          ended_at: null,
          outcome: "running",
          error_summary: null,
          duration_ms: null,
        },
      ],
    );
    expect(out.attempts).toEqual([
      {
        attempt_number: 1,
        started_at: "2026-12-07T10:00:00.000Z",
        ended_at: "2026-12-07T10:00:01.500Z",
        outcome: "retried",
        error_summary: "harness_failed",
        duration_ms: 1500,
      },
      {
        attempt_number: 2,
        started_at: "2026-12-07T10:00:02.000Z",
        ended_at: null,
        outcome: "running",
        error_summary: null,
        duration_ms: null,
      },
    ]);
  });

  it("lists the seven attempt outcomes and refuses another", () => {
    expect([...ATTEMPT_OUTCOMES].sort()).toEqual(
      ["cancelled", "completed", "dead_letter", "failed", "retried", "running", "timeout"].sort(),
    );
    let thrown: unknown;
    try {
      toExecutionDetail(
        executionRow,
        [],
        [
          {
            attempt_number: 1,
            started_at: new Date("2026-12-07T10:00:00.000Z"),
            ended_at: null,
            outcome: "exploded",
            error_summary: null,
            duration_ms: null,
          },
        ],
      );
    } catch (err) {
      thrown = err;
    }
    expect((thrown as { code?: string }).code).toBe("INTERNAL");
  });

  it("builds the window detail with its messages", () => {
    const out = toWindowDetail(
      {
        id: "0193e45a-c5e4-7000-b000-0000000000b1",
        organization_id: ORG,
        organization_name: "Org Alpha",
        channel_connection_id: null,
        conversation_id: CONV,
        conversation_key: "channel:wa:acc:1",
        window_sequence: 3,
        state: "closed",
        opened_at: new Date("2026-12-07T10:00:00.000Z"),
        cutoff_at: new Date("2026-12-07T10:00:08.000Z"),
        closed_at: new Date("2026-12-07T10:00:08.100Z"),
        message_count: 1,
        latest_execution_id: EXEC,
        latest_execution_status: "done",
      },
      [
        {
          id: "0193e45a-c5e4-7000-b000-0000000000d1",
          external_message_id: "wamid.1",
          direction: "incoming",
          content_text: "hello",
          message_created_at: new Date("2026-12-07T10:00:00.000Z"),
          has_media: false,
          sender_snapshot_json: { phone: "must-not-leave" },
        },
      ],
    );
    expect(out.opened_at).toBe("2026-12-07T10:00:00.000Z");
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]).not.toHaveProperty("sender_snapshot_json");
  });

  it("builds a trace and an audit event", () => {
    const trace = toTrace({
      id: "0193e45a-c5e4-7000-b000-000000000071",
      step_type: "tool_call",
      step_name: "search-faq",
      input_json: { query: "hours" },
      output_json: null,
      duration_ms: 88,
      created_at: new Date("2026-12-07T10:00:01.000Z"),
      step: 2,
      attempt: 1,
      content: "searched the FAQ",
      model: null,
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd_micros: null,
      is_error: false,
      step_at: new Date("2026-12-07T10:00:00.900Z"),
      is_critical: false,
      ingest_status: "ingested",
    });
    expect(trace).not.toHaveProperty("is_critical");
    expect(trace).not.toHaveProperty("ingest_status");
    expect(trace.duration_ms).toBe(88);
    expect(trace.step).toBe(2);
    expect(trace.attempt).toBe(1);
    expect(trace.content).toBe("searched the FAQ");
    expect(trace.step_at).toBe("2026-12-07T10:00:00.900Z");

    // A row written before contract 1.2.0: no step time, no content.
    const old = toTrace({
      id: "0193e45a-c5e4-7000-b000-000000000072",
      step_type: "tool_call",
      step_name: "search-faq",
      input_json: null,
      output_json: null,
      duration_ms: null,
      created_at: new Date("2026-12-07T10:00:01.000Z"),
      step: 0,
      attempt: 1,
      content: null,
      model: null,
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd_micros: null,
      is_error: false,
      step_at: null,
    });
    expect(old.step_at).toBeNull();
    expect(old.content).toBeNull();

    const audit = toAuditEvent({
      id: "0193e45a-c5e4-7000-b000-0000000000a9",
      organization_id: ORG,
      organization_name: "Org Alpha",
      entity_type: "execution",
      entity_id: EXEC,
      action: "replay",
      actor_type: "user",
      actor_id: null,
      reason_text: "endpoint is back",
      before_json: null,
      after_json: { actor_staff_id: "x" },
      execution_id: EXEC,
      created_at: new Date("2026-12-07T11:00:00.000Z"),
    });
    expect(audit.created_at).toBe("2026-12-07T11:00:00.000Z");
    expect(audit.organization_name).toBe("Org Alpha");
  });
});

describe("dashboard window buckets", () => {
  const now = new Date("2026-12-07T15:42:10.000Z");

  it("splits 24h into 24 hourly buckets that end at the current hour", () => {
    const w = windowBuckets("24h", now);
    expect(w.stepSeconds).toBe(3600);
    expect(w.starts).toHaveLength(24);
    expect(w.starts[0]!.toISOString()).toBe("2026-12-06T16:00:00.000Z");
    expect(w.starts[23]!.toISOString()).toBe("2026-12-07T15:00:00.000Z");
    expect(w.from).toEqual(w.starts[0]);
    expect(w.to).toEqual(now);
  });

  it("splits 7d into 7 daily buckets in UTC that end today", () => {
    const w = windowBuckets("7d", now);
    expect(w.stepSeconds).toBe(86400);
    expect(w.starts).toHaveLength(7);
    expect(w.starts[0]!.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(w.starts[6]!.toISOString()).toBe("2026-12-07T00:00:00.000Z");
  });
});

describe("harness health wire format", () => {
  const instance = {
    instance_id: "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11",
    version: "0.1.0",
    contract_version: "1.2.0",
    started_at: "2026-12-09T11:00:00.000-03:00",
    beat_at: "2026-12-09T14:05:15.000Z",
  };
  const input = {
    status: "ok" as const,
    checkedAt: new Date("2026-12-09T14:05:20.000Z"),
    expectedContractVersion: "1.2.0",
    queueWaitDegradedSeconds: 60,
    instances: [instance, { ...instance, instance_id: "other", contract_version: "1.1.0" }],
    queue: { waiting: 0, active: 1, delayed: 0, failed: 3, oldestWaitingAgeSeconds: null },
    lastCompletedAt: new Date("2026-12-09T14:04:58.000Z"),
  };

  it("builds every field, with contract_matches and last_beat_at, in UTC", () => {
    const out = toHarnessHealth(input);
    expect(out).toEqual({
      status: "ok",
      checked_at: "2026-12-09T14:05:20.000Z",
      expected_contract_version: "1.2.0",
      queue_wait_degraded_seconds: 60,
      instances: [
        {
          instance_id: instance.instance_id,
          version: "0.1.0",
          contract_version: "1.2.0",
          contract_matches: true,
          started_at: "2026-12-09T14:00:00.000Z",
          last_beat_at: "2026-12-09T14:05:15.000Z",
        },
        {
          instance_id: "other",
          version: "0.1.0",
          contract_version: "1.1.0",
          contract_matches: false,
          started_at: "2026-12-09T14:00:00.000Z",
          last_beat_at: "2026-12-09T14:05:15.000Z",
        },
      ],
      queue: { waiting: 0, active: 1, delayed: 0, failed: 3, oldest_waiting_age_seconds: null },
      last_completed_at: "2026-12-09T14:04:58.000Z",
    });
  });

  it("carries the age of the oldest waiting job and a null last completion", () => {
    const out = toHarnessHealth({
      ...input,
      status: "degraded",
      queue: { ...input.queue, waiting: 2, oldestWaitingAgeSeconds: 90 },
      lastCompletedAt: null,
    });
    expect(out.queue.oldest_waiting_age_seconds).toBe(90);
    expect(out.last_completed_at).toBeNull();
    expect(out.status).toBe("degraded");
  });

  it("drops what the format does not declare", () => {
    const out = toHarnessHealth({
      ...input,
      instances: [{ ...instance, extra: "must-not-leave" } as typeof instance],
      queue: { ...input.queue, paused: 4 } as typeof input.queue,
    });
    expect(out.instances[0]).not.toHaveProperty("extra");
    expect(out.instances[0]).not.toHaveProperty("beat_at");
    expect(out.queue).not.toHaveProperty("paused");
  });

  it("refuses a count that is not a whole non-negative number", () => {
    expect(() => toHarnessHealth({ ...input, queue: { ...input.queue, waiting: -1 } })).toThrow();
  });
});
