/**
 * Zod schemas for the 4 harness → backend callback bodies (PRD §10.4).
 *
 * All callbacks authenticate via `X-Execution-Token` (execution-token
 * plugin). The harness is `organization_id`-native (ADR-019): callback
 * bodies carry `organization_id` directly. `.passthrough()` keeps it
 * available; the route reads it without any translation.
 */

import { z } from "zod";

// `dead_letter` (dispatch-contract amendment, PRD §10.4 + ADR-019 Amendment 1,
// aceito 2026-06-03): the harness emits it on BullMQ attempts-exhaustion. The
// transition is authoritative (see `markExecutionDeadLetter`).
//
// `attempt` (contract 1.2.0) is the number of the attempt that is starting,
// sent with `running`; a 1.1.0 harness does not send it. `failedReason` comes
// with `dead_letter` and has no length limit on purpose: a long reason must
// never make the authoritative dead-letter signal fail validation. Whoever
// stores it keeps a shortened copy.
export const StatusCallbackSchema = z.object({
  status: z.enum(["running", "paused", "cancelled", "dead_letter"]),
  attempt: z.number().int().min(1).optional(),
  failedReason: z.string().optional(),
});

export type StatusCallback = z.infer<typeof StatusCallbackSchema>;

export const TRACE_TYPES = [
  "thought",
  "action",
  "observation",
  "classification",
  "retrieval",
  "llm",
  "tool_call",
  "outcome",
] as const;

/**
 * One trace entry, as `TraceEntry` of the harness contract (1.2.0). The four
 * required fields are those of 1.1.0; the others are optional. An entry
 * without `attempt` belongs to attempt 1. A field the contract does not
 * declare is dropped, not refused, so a newer harness does not break.
 * test/unit/harness-contract-types.test.ts keeps it equal to the contract.
 */
export const TraceEntrySchema = z.object({
  step: z.number().int().min(0),
  type: z.enum(TRACE_TYPES),
  content: z.string().max(2000),
  timestamp: z.iso.datetime({ offset: true }),
  name: z.string().max(120).optional(),
  attempt: z.number().int().min(1).default(1),
  duration_ms: z.number().int().min(0).optional(),
  model: z.string().max(120).optional(),
  usage: z
    .object({
      prompt_tokens: z.number().int().min(0).optional(),
      completion_tokens: z.number().int().min(0).optional(),
    })
    .optional(),
  cost_usd_micros: z.number().int().min(0).optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  is_error: z.boolean().optional(),
});

/** One validated trace entry (`attempt` always present). */
export type TraceEntry = z.output<typeof TraceEntrySchema>;
/** One trace entry as the harness may send it (`attempt` optional). */
export type TraceEntryInput = z.input<typeof TraceEntrySchema>;

export const MAX_TRACES_PER_CALLBACK = 100;

/**
 * The `/traces` body. Only the list is checked here (at most 100 items).
 * Items are left `unknown` on purpose: each one is validated on its own with
 * `TraceEntrySchema`, so one bad entry can be refused while the others are
 * stored.
 */
export const TracesCallbackSchema = z.object({
  traces: z.array(z.unknown()).max(MAX_TRACES_PER_CALLBACK),
});

/**
 * The `/traces` answer (contract 1.2.0): `accepted` is how many entries of
 * this batch were stored by this call, `rejected` how many were refused (out
 * of format, too large, or past the cap of rows per execution). An entry that
 * was already stored is in neither.
 */
export type TracesCallbackAnswer = { accepted: number; rejected: number };

export const StreamCallbackSchema = z.object({
  chunk: z.string().max(4096),
  index: z.number().int().nonnegative(),
});

export const ProposalSchema = z.object({
  action: z.enum([
    "create-appointment",
    "cancel-appointment",
    "reschedule-appointment",
    "create-charge",
    "create-refund",
    "send-message",
    "waitlist-add",
  ]),
  params: z.record(z.string(), z.unknown()),
  idempotency_key: z.string().min(1),
});

/**
 * `/complete` body (PRD §10.4). The tenant field is `organization_id`
 * (ADR-019); `.passthrough()` keeps it available and the route reads it
 * directly — no translation.
 */
export const CompleteCallbackSchema = z
  .object({
    response_text: z.string(),
    sentiment: z.enum(["positive", "neutral", "negative", "frustrated", "angry", "confused"]),
    // The nine values of `CompletePayload.strategy` in the harness contract
    // (openapi/vendor/agent-harness-v1.yaml): the reasoning engines, the
    // declarative workflow, the human handoff and the three ways a run ends
    // with nothing for the customer. test/unit/harness-contract-types.test.ts
    // keeps this list equal to the contract at compile time.
    strategy: z.enum([
      "direct",
      "react",
      "plan-execute",
      "rewoo",
      "workflow",
      "request-human",
      "failed",
      "aborted_timeout",
      "aborted_cost",
    ]),
    // Reason the agent gave for a human handoff. Only with `request-human`.
    handoff_reason: z.string().max(500).optional(),
    usage: z.object({
      prompt_tokens: z.number().int().nonnegative(),
      completion_tokens: z.number().int().nonnegative(),
    }),
    proposals: z.array(ProposalSchema).optional(),
  })
  .passthrough();

export type CompleteCallback = z.infer<typeof CompleteCallbackSchema>;
