/**
 * What completing an execution reads and writes, as parameterized SQL
 * through `getDb()`. The rules are the service's (`completion.ts`).
 *
 * A completion is somebody's: whoever takes it (the request that brought the
 * answer or, when that one did not live to finish it, the sweep) writes a
 * claim of its own on the execution, and every later write asks for that
 * claim. One that lost it writes nothing and, above all, sends nothing.
 *
 * The claim is kept with the answer it is about in `result_payload`, from the
 * first statement on: what the harness sent is in the database before
 * anything is done with it, so that nobody needs the harness again to finish
 * it. The outcome replaces the two.
 *
 * This file logs nothing, and no error it throws carries a text.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { insertExecutionAudit } from "@/integration/harness-callbacks.repository.js";
import { readSendEvidence } from "@/modules/approvals/decide.repository.js";
import { mayHaveArrived } from "@/modules/channels/metaapi/send-codes.js";
import { releaseConversationGuard } from "@/modules/orchestration/repository.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";

import { closeAttempt } from "./attempts.js";
import type { Proposal } from "./seams.js";

type ExecutionMode = "manual_assisted" | "copilot" | "autonomous_supervised";

/** What the harness said its run gave: the body of /complete, but the searches that found nothing. */
export interface ReceivedCompletion {
  response_text: string;
  sentiment: string;
  strategy: string;
  usage: Record<string, unknown>;
  proposals: Proposal[];
  handoff_reason?: string;
}

/** A completion in the hands of whoever holds `claim`. */
export interface TakenCompletion {
  executionId: string;
  organizationId: string;
  executionMode: ExecutionMode;
  claim: string;
}

/** Where the claim is kept, next to the fields of the answer. */
const COMPLETION_KEY = "completion";

/** The statuses a completion may be taken from: a run that is working. */
const RUN_WORKING = sql`('processing','dispatching','waiting_input')`;

/**
 * Takes the first completion of an execution (ADR-011): atomically, from a
 * run that is working to `completing`, with what it said. Null when somebody
 * took it before, or the run is over.
 */
export async function takeCompletion(
  executionId: string,
  claim: string,
  received: ReceivedCompletion,
): Promise<TakenCompletion | null> {
  const payload = { ...received, [COMPLETION_KEY]: { claim, taken: 1 } };
  const res = await getDb().execute(
    sql`UPDATE executions
           SET status = 'completing', result_payload = ${JSON.stringify(payload)}::jsonb,
               updated_at = now()
         WHERE id = ${executionId} AND status IN ${RUN_WORKING}
         RETURNING organization_id, execution_mode`,
  );
  const row = res.rows[0] as { organization_id: string; execution_mode: ExecutionMode } | undefined;
  if (!row) return null;
  void publishExecutionUpdated(row.organization_id, executionId, "completing");
  return {
    executionId,
    organizationId: row.organization_id,
    executionMode: row.execution_mode,
    claim,
  };
}

/** The completions nobody has touched for `leaseSeconds`: whoever had each is gone. */
export async function findInterruptedCompletions(
  leaseSeconds: number,
  limit: number,
): Promise<string[]> {
  const res = await getDb().execute(
    sql`SELECT id FROM executions
         WHERE status = 'completing'
           AND updated_at < now() - make_interval(secs => ${leaseSeconds}::int)
         ORDER BY updated_at
         LIMIT ${limit}`,
  );
  return (res.rows as Array<{ id: string }>).map((row) => row.id);
}

export interface RetakenCompletion extends TakenCompletion {
  /** What the harness said; null for an execution that was left with none stored. */
  received: ReceivedCompletion | null;
  /** How many times it was taken, this one included. */
  taken: number;
  conversationId: string;
  conversationKey: string | null;
  /** Another execution has the conversation by now: the team started one in its place. */
  replaced: boolean;
}

/** Takes a completion that was left. Null when it is not left any more: finished, or taken by another. */
export async function retakeCompletion(
  executionId: string,
  claim: string,
  leaseSeconds: number,
): Promise<RetakenCompletion | null> {
  const res = await getDb().execute(
    sql`UPDATE executions e
           SET result_payload = COALESCE(e.result_payload, '{}'::jsonb)
                 || jsonb_build_object(${COMPLETION_KEY}::text, jsonb_build_object(
                      'claim', ${claim}::text,
                      'taken', COALESCE((e.result_payload->${COMPLETION_KEY}->>'taken')::int, 0) + 1)),
               updated_at = now()
          FROM executions was
          LEFT JOIN conversation_pipeline_state cps ON cps.conversation_id = was.conversation_id
         WHERE e.id = ${executionId} AND was.id = e.id AND e.status = 'completing'
           AND e.updated_at < now() - make_interval(secs => ${leaseSeconds}::int)
         RETURNING e.organization_id, e.execution_mode, e.conversation_id, e.result_payload,
                   cps.conversation_key,
                   (cps.active_execution_id IS NOT NULL
                    AND cps.active_execution_id <> e.id) AS replaced`,
  );
  const row = res.rows[0] as
    | {
        organization_id: string;
        execution_mode: ExecutionMode;
        conversation_id: string;
        result_payload: Record<string, unknown>;
        conversation_key: string | null;
        replaced: boolean | null;
      }
    | undefined;
  if (!row) return null;
  const { [COMPLETION_KEY]: note, ...received } = row.result_payload;
  return {
    executionId,
    organizationId: row.organization_id,
    executionMode: row.execution_mode,
    claim,
    received:
      typeof received["strategy"] === "string" && typeof received["response_text"] === "string"
        ? (received as unknown as ReceivedCompletion)
        : null,
    taken: Number((note as { taken: number }).taken),
    conversationId: row.conversation_id,
    conversationKey: row.conversation_key,
    replaced: row.replaced === true,
  };
}

/**
 * Records that the answer is about to be sent, before it is
 * (`execution.send_attempted`, as a person's approval does). True only for
 * whoever holds the claim, and only for the first try of the execution: the
 * execution's row is locked while both are asked, so of any number of
 * callers one hears true, once.
 */
export async function recordSendTry(taken: TakenCompletion): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const res = await tx.execute(
      sql`SELECT e.id
            FROM executions e
           WHERE e.id = ${taken.executionId} AND e.status = 'completing'
             AND e.result_payload->${COMPLETION_KEY}->>'claim' = ${taken.claim}
             FOR NO KEY UPDATE`,
    );
    if (res.rows.length === 0) return false;
    // Read after the lock is held: a try recorded by whoever had it is seen.
    const earlier = await tx.execute(
      sql`SELECT 1 FROM audit_events
           WHERE organization_id = ${taken.organizationId}
             AND entity_type = 'execution' AND entity_id = ${taken.executionId}
             AND action = 'execution.send_attempted'
           LIMIT 1`,
    );
    if (earlier.rows.length > 0) return false;
    await insertExecutionAudit(
      {
        organizationId: taken.organizationId,
        executionId: taken.executionId,
        action: "execution.send_attempted",
        afterJson: { execution_mode: taken.executionMode },
      },
      tx,
    );
    return true;
  });
}

/** What is known of a sending that was tried and whose end nobody wrote on the execution. */
export type EarlierSending =
  /** The gateway took the message: the record the delivery writes then is there. */
  | { end: "sent"; sentAt: Date }
  /** The delivery ended without sending, for a reason of its own (no number, no account). */
  | { end: "skipped"; reason: string }
  /**
   * The delivery ended without the gateway's word that it sent;
   * `unconfirmed` when one of its tries may have reached the customer.
   */
  | { end: "failed"; errorCode: string | null; unconfirmed: boolean }
  /** Nothing says how it ended: the customer may have the message. */
  | { end: "unknown" };

/** What became of the sending of an answer; null when it was never tried. */
export async function readEarlierSending(taken: RetakenCompletion): Promise<EarlierSending | null> {
  const db = getDb();
  const evidence = await readSendEvidence(db, {
    organizationId: taken.organizationId,
    approvalId: taken.executionId,
    conversationKey: taken.conversationKey,
  });
  if (evidence) return { end: "sent", sentAt: evidence.sentAt };
  const res = await db.execute(
    sql`SELECT action, after_json->>'reason' AS reason, after_json->>'error_code' AS error_code,
               (after_json->'send_unconfirmed' = 'true'::jsonb) IS TRUE AS send_unconfirmed
          FROM audit_events
         WHERE organization_id = ${taken.organizationId} AND entity_id = ${taken.executionId}
           AND ((entity_type = 'execution' AND action = 'execution.send_attempted')
             OR (entity_type = 'metaapi_send'
                 AND action IN ('metaapi.send.error', 'metaapi.send.skipped')))
         ORDER BY created_at DESC, id DESC`,
  );
  const events = res.rows as Array<{
    action: string;
    reason: string | null;
    error_code: string | null;
    send_unconfirmed: boolean;
  }>;
  const end = events.find((event) => event.action !== "execution.send_attempted");
  if (end?.action === "metaapi.send.skipped") {
    return { end: "skipped", reason: end.reason ?? "unknown" };
  }
  if (end) {
    return {
      end: "failed",
      errorCode: end.error_code,
      // The code says it alone for a delivery recorded before its record did.
      unconfirmed:
        end.send_unconfirmed || end.error_code === null || mayHaveArrived(end.error_code),
    };
  }
  return events.length > 0 ? { end: "unknown" } : null;
}

/**
 * Writes the outcome of a completion, in one transaction: the status, the
 * result, the event in the trail and, for an outcome that ends the
 * execution (`release`), the release of its conversation. All of it or nothing, so a
 * process that dies here leaves neither an answer that waits with no record
 * of it nor a conversation held by an execution that is over.
 *
 * Writes nothing, and answers null, for whoever lost the claim.
 *
 * After the commit it announces the status and closes the attempt:
 * `completed` for done and waiting_approval (the run ended when the answer
 * started waiting), `failed` for error, with `errorSummary`, a short code
 * saying where it failed (never the answer).
 */
export async function finishCompletion(
  taken: TakenCompletion,
  outcome: {
    status: "done" | "waiting_approval" | "error";
    resultPayload: Record<string, unknown>;
    /** What the event says beside the mode and the status. */
    event: Record<string, unknown>;
    /** Added to the announcement (the waiting_approval one carries its suggestion_type). */
    announce: Record<string, unknown>;
    errorSummary: string | null;
    release: boolean;
  },
): Promise<{ released: boolean } | null> {
  const { executionId, organizationId } = taken;
  const { status } = outcome;
  const finished = await getDb().transaction(async (tx) => {
    const res = await tx.execute(
      sql`UPDATE executions
             SET status = ${status},
                 result_payload = ${JSON.stringify(outcome.resultPayload)}::jsonb,
                 completed_at = now(),
                 updated_at = now()
           WHERE id = ${executionId} AND status = 'completing'
             AND result_payload->${COMPLETION_KEY}->>'claim' = ${taken.claim}
           RETURNING id`,
    );
    if (res.rows.length === 0) return null;
    await insertExecutionAudit(
      {
        organizationId,
        executionId,
        action: `execution.complete.${status}`,
        afterJson: {
          execution_mode: taken.executionMode,
          final_status: status,
          ...outcome.event,
        },
      },
      tx,
    );
    // An answer that waits for a person still holds its conversation.
    if (!outcome.release || status === "waiting_approval") return { released: false };
    return { released: await releaseConversationGuard(executionId, status, tx) };
  });
  if (finished === null) return null;
  void publishExecutionUpdated(organizationId, executionId, status, outcome.announce);
  if (status === "error") await closeAttempt(executionId, "failed", outcome.errorSummary);
  else await closeAttempt(executionId, "completed");
  return finished;
}
