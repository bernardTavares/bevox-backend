/**
 * BullMQ producer — backend → bevox-harness dispatch (PRD §10.4, ADR-008).
 *
 * Responsibilities:
 *   1. Mint an execution token (64 hex), persist SHA-256(token) in
 *      `executions.execution_token_hash`.
 *   2. Build the wire `DispatchPayload` and validate it against
 *      `DispatchPayloadSchema` BEFORE any write (a rejected payload leaves
 *      no orphan row); the tenant field is `organization_id` carrying the
 *      org UUID directly (the harness is organization_id-native per
 *      ADR-019 — no translation). `execution_mode` is always one in which
 *      the harness proposes (`modeForHarness`); the row of step 3 keeps the
 *      mode of the business.
 *   3. Create the `executions` row (status pending → dispatching) and add
 *      the DB-clock `deadline_ms` to the payload.
 *   4. Enqueue to `EXECUTION_DISPATCH_QUEUE` with jobId = execution_id
 *      (idempotent enqueue; UUIDv7 from src/shared/uuid.ts).
 *
 * Runtime SQL via getDb() (no static @db import — preserves the flat-dist
 * alias gate, R3).
 */

import { createHash, randomBytes } from "node:crypto";

import { sql } from "drizzle-orm";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { EXECUTION_DISPATCH_QUEUE, getExecutionDispatchQueue } from "@/lib/queues.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { AgentConfigWire } from "./agent-profiles.schema.js";
import { DispatchPayloadSchema, type DispatchPayload } from "./harness-dispatch.schema.js";

const PROCESSING_TIMEOUT_MS = 120_000;

export interface DispatchInput {
  organizationId: string;
  /** The mode of the business, or of the channel. What the harness reads is `modeForHarness`. */
  executionMode: "manual_assisted" | "copilot" | "autonomous_supervised";
  conversation: { id: string; channel_account_id: string };
  messages: Array<{ role: "user" | "assistant" | "system"; content: string; message_id?: string }>;
  context: { timezone: string; locale: string };
  agentConfig: AgentConfigWire;
  skills?: string[];
  // Dispatch-contract amendment (PRD §10.4, aceito 2026-06-03): replay-only.
  // The ROOT of the replay lineage. When set, it is persisted on the new
  // executions row and sent on the wire so the harness can dedup external
  // mutations against the original execution.
  originalExecutionId?: string;
  // The buffer window this execution answers. Set by the cutoff that
  // dispatches a window, and inherited by a staff replay from the execution
  // it replays. Stored only; it is not part of the wire payload.
  bufferWindowId?: string;
}

export interface DispatchResult {
  execution_id: string;
  payload: DispatchPayload;
}

/**
 * The mode written for the harness. Told `autonomous_supervised`, its tools
 * book, move and cancel by themselves and /complete says nothing of it: the
 * request would never wait for a person. In the other two they propose, and
 * this server decides what waits and what goes by itself, from the mode of
 * the business kept on the execution (`resolveComplete`). The harness treats
 * the two alike.
 */
export function modeForHarness(
  mode: DispatchInput["executionMode"],
): Exclude<DispatchInput["executionMode"], "autonomous_supervised"> {
  return mode === "autonomous_supervised" ? "manual_assisted" : mode;
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/**
 * Creates an execution + enqueues its dispatch job. Returns the wire
 * payload (already schema-validated) and the execution_id. The plaintext
 * token leaves only on the wire payload; the DB stores only the hash.
 */
export async function dispatchExecution(input: DispatchInput): Promise<DispatchResult> {
  const cfg = env();
  const executionId = uuidv7();
  const token = randomBytes(32).toString("hex"); // 64 hex chars
  const tokenHash = sha256(token);

  const db = getDb();

  // 2. Validate the wire payload BEFORE persisting anything. A payload the
  //    contract rejects must not leave an executions row behind: a 'pending'
  //    row is never swept by the timeout scan, and callers (cutoff, staff
  //    replay) treat a throw from here as "no execution exists". The harness
  //    is organization_id-native (ADR-019): the org UUID is set directly, no
  //    translation. `deadline_ms` (optional in the schema) is attached after
  //    the INSERT because it derives from the DB clock.
  const wirePayload = DispatchPayloadSchema.parse({
    execution_id: executionId,
    execution_token: token,
    callback_base_url: cfg.HARNESS_CALLBACK_BASE_URL,
    organization_id: input.organizationId,
    execution_mode: modeForHarness(input.executionMode),
    conversation: input.conversation,
    messages: input.messages,
    context: input.context,
    agent_config: input.agentConfig,
    skills: input.skills ?? [],
    original_execution_id: input.originalExecutionId,
  });

  // 3. Create the executions row (pending) then mark dispatching.
  //    RETURNING dispatched_at so the absolute wall-clock deadline is
  //    derived from the DB clock (the same clock the timeout-scan compares
  //    against), avoiding app-vs-DB skew.
  const insRes = await db.execute(
    sql`INSERT INTO executions
          (id, organization_id, conversation_id, buffer_window_id, execution_mode, status,
           execution_token_hash, processing_endpoint_url, processing_timeout_ms,
           dispatched_at, original_execution_id)
        VALUES (${executionId}, ${input.organizationId}, ${input.conversation.id},
                ${input.bufferWindowId ?? null},
                ${input.executionMode}, 'pending', ${tokenHash},
                ${cfg.HARNESS_CALLBACK_BASE_URL}, ${PROCESSING_TIMEOUT_MS}, now(),
                ${input.originalExecutionId ?? null})
        RETURNING dispatched_at`,
  );
  const dispatchedAt = (insRes.rows[0] as { dispatched_at: Date | string }).dispatched_at;
  const deadlineMs = new Date(dispatchedAt).getTime() + PROCESSING_TIMEOUT_MS;

  //    Complete the (already validated) wire payload. deadline_ms (absolute
  //    epoch ms) + original_execution_id are the dispatch-contract
  //    amendment fields (PRD §10.4, aceito 2026-06-03). deadline_ms is a
  //    positive integer by construction (DB timestamptz + constant).
  const payload: DispatchPayload = { ...wirePayload, deadline_ms: deadlineMs };

  // 4. Enqueue (jobId = execution_id → idempotent enqueue).
  await getExecutionDispatchQueue().add(EXECUTION_DISPATCH_QUEUE, payload, {
    jobId: executionId,
  });

  const dispatching = await db.execute(
    sql`UPDATE executions SET status = 'dispatching', updated_at = now()
         WHERE id = ${executionId} AND status = 'pending'
         RETURNING id`,
  );
  // 'pending' lasts only for the enqueue above and is not announced; the
  // first event of an execution is 'dispatching'.
  if (dispatching.rows.length > 0) {
    void publishExecutionUpdated(input.organizationId, executionId, "dispatching");
  }

  return { execution_id: executionId, payload };
}
