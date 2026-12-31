/**
 * What the older routes by execution read, and what the expiry sweep writes
 * (bevox-backend/ADR-019: the approval is over the execution). Parameterized
 * SQL through getDb().
 *
 * A decision (approve, edit, reject) is written by the approvals
 * (`src/modules/approvals/decide.repository.ts`), under the answer's lock.
 */
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";

export interface PendingExecutionRow {
  id: string;
  organization_id: string;
  conversation_id: string;
  status: string;
  result_payload: Record<string, unknown> | null;
}

export async function listPendingApprovals(
  orgId: string,
  status: string | undefined,
  suggestionType: string | undefined,
): Promise<PendingExecutionRow[]> {
  const st = status ?? "waiting_approval";
  // LIMIT 200: seguro contra fila descontrolada; paginação real = follow-on.
  const res = suggestionType
    ? await getDb().execute(
        sql`SELECT id, organization_id, conversation_id, status, result_payload
              FROM executions
             WHERE organization_id = ${orgId} AND status = ${st}
               AND result_payload->>'suggestion_type' = ${suggestionType}
             ORDER BY created_at DESC
             LIMIT 200`,
      )
    : await getDb().execute(
        sql`SELECT id, organization_id, conversation_id, status, result_payload
              FROM executions
             WHERE organization_id = ${orgId} AND status = ${st}
             ORDER BY created_at DESC
             LIMIT 200`,
      );
  return res.rows as unknown as PendingExecutionRow[];
}

/**
 * Expires the answers nobody decided by their hour, and answers them.
 *
 * An answer that is being decided at this instant is left alone, and the
 * sweep does not wait for it (`SKIP LOCKED`): a decision holds the answer's
 * row while its message is sent, and whoever decides it ends it.
 */
export async function expireStaleApprovals(
  ttlHours: number,
): Promise<Array<{ id: string; organization_id: string; conversation_id: string }>> {
  const res = await getDb().execute(
    sql`UPDATE executions
          SET status = 'expired', updated_at = now()
        WHERE id IN (
                SELECT id FROM executions
                 WHERE status = 'waiting_approval'
                   AND completed_at <= now() - (${ttlHours} || ' hours')::interval
                   FOR NO KEY UPDATE SKIP LOCKED)
          AND status = 'waiting_approval'
        RETURNING id, organization_id, conversation_id`,
  );
  const expired = res.rows as unknown as Array<{
    id: string;
    organization_id: string;
    conversation_id: string;
  }>;
  for (const e of expired) void publishExecutionUpdated(e.organization_id, e.id, "expired");
  return expired;
}

export async function insertApprovalAudit(input: {
  organizationId: string;
  executionId: string;
  action: string;
  actorType: "user" | "system";
  reasonText?: string | null;
  afterJson: Record<string, unknown>;
}): Promise<void> {
  await getDb().execute(
    sql`INSERT INTO audit_events
          (organization_id, entity_type, entity_id, action,
           actor_type, actor_id, reason_text, execution_id, after_json)
        VALUES (${input.organizationId}, 'execution', ${input.executionId},
                ${input.action}, ${input.actorType}, NULL,
                ${input.reasonText ?? null}, ${input.executionId},
                ${JSON.stringify(input.afterJson)}::jsonb)`,
  );
}
