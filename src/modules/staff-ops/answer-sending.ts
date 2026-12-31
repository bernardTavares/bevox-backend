/**
 * Whether the answer of an execution left for the customer, for the staff's
 * actions that would run it again: `sent`, when the delivery recorded that the
 * gateway took it; `unconfirmed`, when a try at sending it is running, died,
 * or ended with nobody knowing; `none`, when nothing of it can have left.
 *
 * Asked with no limit of time: an execution is replayed days later too.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { readSendEvidence } from "@/modules/approvals/decide.repository.js";
import { mayHaveArrived } from "@/modules/channels/metaapi/send-codes.js";

export type AnswerSending = "none" | "unconfirmed" | "sent";

export async function readAnswerSending(
  execution: { id: string; organization_id: string; conversation_key: string | null },
  // The caller's transaction, when it decides under a lock.
  db: Pick<ReturnType<typeof getDb>, "execute"> = getDb(),
): Promise<AnswerSending> {
  const evidence = await readSendEvidence(db, {
    organizationId: execution.organization_id,
    approvalId: execution.id,
    conversationKey: execution.conversation_key,
  });
  if (evidence) return "sent";
  const res = await db.execute(
    sql`SELECT action, after_json->>'error_code' AS error_code,
               (after_json->>'send_unconfirmed' = 'true') IS TRUE AS unconfirmed
          FROM audit_events
         WHERE organization_id = ${execution.organization_id} AND entity_id = ${execution.id}
           AND ((entity_type = 'execution' AND action = 'execution.send_attempted')
             OR (entity_type = 'metaapi_send'
                 AND action IN ('metaapi.send.error', 'metaapi.send.skipped')))`,
  );
  const events = res.rows as Array<{
    action: string;
    error_code: string | null;
    unconfirmed: boolean;
  }>;
  const tries = events.filter((event) => event.action === "execution.send_attempted").length;
  const maybe =
    // A try with no end of its own.
    tries > events.length - tries ||
    // The code says it alone for a delivery recorded before its record did.
    events.some((event) => event.unconfirmed || mayHaveArrived(event.error_code ?? ""));
  return maybe ? "unconfirmed" : "none";
}
