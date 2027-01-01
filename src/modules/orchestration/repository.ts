/**
 * Repository — orchestration module. getDb() parameterized SQL (repo
 * convention; no static @db import). Pure DB ops driven by the 3
 * workers. Concurrency guard = conversation_pipeline_state `version`
 * (text optimistic lock) + lease_owner/lease_expires_at claim, then
 * active_execution_id (A's table; no new column), written by
 * `dispatchWindow` in `intake.repository.ts`.
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import { messagesInDoubt } from "@/modules/conversations/in-doubt.js";
import { DELIVERY_UNCONFIRMED_REASON } from "@/modules/conversations/policy.js";
import { editOfAnswer } from "@/modules/conversations/thread.js";
import { closeAttempts } from "@/modules/executions/attempts.js";
import { parseRoutingConfig } from "@/modules/channels/routing-config.schema.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { uuidv7, uuidv7Timestamp } from "@/shared/uuid.js";

import { DEFAULT_SYSTEM_PROMPT, DISPATCH_HISTORY_LIMIT } from "./constants.js";
import {
  ANSWER_IN_DOUBT,
  MESSAGE_IN_DOUBT,
  OWNER_EVENT_ACTIONS,
  withOwnerEvents,
  type DispatchHistoryMessage,
  type OwnerEvent,
  type RecordedMessage,
} from "./dispatch-history.js";
import type { IntakeDb } from "./intake-mark.js";

/** incoming → user; outgoing → assistant; anything else → user. */
export function directionToRole(direction: string): "user" | "assistant" {
  return direction === "outgoing" ? "assistant" : "user";
}

/** Buffer seconds: channel routing_config (if buffer_enabled !== false) > env default. */
export function resolveBufferSeconds(
  routingConfigJson: unknown,
  envDefaultSeconds: number,
): number {
  const cfg = parseRoutingConfig(routingConfigJson);
  if (cfg.buffer_enabled === false) return envDefaultSeconds;
  if (typeof cfg.buffer_cutoff_seconds === "number" && cfg.buffer_cutoff_seconds > 0) {
    return cfg.buffer_cutoff_seconds;
  }
  return envDefaultSeconds;
}

export interface ConversationContext {
  conversationId: string;
  pipelineVersion: string;
  organizationId: string;
  channelConnectionId: string | null;
  timezone: string;
  locale: string;
}

export async function upsertConversationAndPipeline(
  input: {
    conversationKey: string;
    organizationId: string;
    channelConnectionId: string | null;
    externalConversationId: string | null;
    customerId: string;
    customerChannelId: string;
  },
  // The intake's transaction, which holds the conversation.
  db: IntakeDb = getDb(),
): Promise<ConversationContext> {
  const existing = await db.execute(
    sql`SELECT cps.conversation_id, cps.version
        FROM conversation_pipeline_state cps
        WHERE cps.conversation_key = ${input.conversationKey} LIMIT 1`,
  );
  const hit = existing.rows[0] as { conversation_id: string; version: string } | undefined;

  let conversationId: string;
  let version: string;
  if (hit) {
    conversationId = hit.conversation_id;
    version = hit.version;
    await db.execute(
      sql`UPDATE conversations SET last_message_at = now(), updated_at = now()
          WHERE id = ${conversationId}`,
    );
  } else {
    conversationId = uuidv7();
    await db.execute(
      sql`INSERT INTO conversations
            (id, organization_id, customer_id, channel_connection_id,
             customer_channel_id, status, current_owner_type, last_message_at)
          VALUES (${conversationId}, ${input.organizationId}, ${input.customerId},
                  ${input.channelConnectionId}, ${input.customerChannelId},
                  'open', 'ai', now())
          ON CONFLICT DO NOTHING`,
    );
    const pipelineId = uuidv7();
    await db.execute(
      sql`INSERT INTO conversation_pipeline_state
            (id, organization_id, conversation_id, conversation_key,
             external_conversation_id, pipeline_status, version)
          VALUES (${pipelineId}, ${input.organizationId}, ${conversationId},
                  ${input.conversationKey}, ${input.externalConversationId},
                  'buffering', '1')
          ON CONFLICT (conversation_key) DO NOTHING`,
    );
    const reread = await db.execute(
      sql`SELECT conversation_id, version FROM conversation_pipeline_state
          WHERE conversation_key = ${input.conversationKey} LIMIT 1`,
    );
    const row = reread.rows[0] as { conversation_id: string; version: string } | undefined;
    if (!row) throw new Error("conversation_pipeline_state vanished after upsert");
    conversationId = row.conversation_id;
    version = row.version;
  }

  const orgRow = await db.execute(
    sql`SELECT timezone, locale FROM organizations WHERE id = ${input.organizationId} LIMIT 1`,
  );
  const org = orgRow.rows[0] as { timezone: string; locale: string };
  return {
    conversationId,
    pipelineVersion: version,
    organizationId: input.organizationId,
    channelConnectionId: input.channelConnectionId,
    timezone: org.timezone,
    locale: org.locale,
  };
}

export async function openOrExtendBufferWindow(
  input: {
    conversationId: string;
    conversationKey: string;
    organizationId: string;
    channelConnectionId: string | null;
    bufferSeconds: number;
  },
  // The intake's transaction, which holds the conversation: without it, two
  // messages at the same instant could open a window each.
  db: IntakeDb = getDb(),
): Promise<{ bufferWindowId: string; isNew: boolean; messageCount: number }> {
  // Still open when it is written: a window that closed meanwhile was read
  // already, and a message counted in it would never be answered.
  const extended = await db.execute(
    sql`UPDATE buffer_windows
        SET message_count = message_count + 1,
            cutoff_at = now() + (${input.bufferSeconds} * interval '1 second')
        WHERE state = 'open'
          AND id = (SELECT id FROM buffer_windows
                     WHERE conversation_id = ${input.conversationId} AND state = 'open'
                     ORDER BY window_sequence DESC LIMIT 1)
        RETURNING id, message_count`,
  );
  const open = extended.rows[0] as { id: string; message_count: number } | undefined;
  if (open) {
    return { bufferWindowId: open.id, isNew: false, messageCount: Number(open.message_count) };
  }
  const seqRow = await db.execute(
    sql`SELECT COALESCE(MAX(window_sequence), 0) + 1 AS next_seq
        FROM buffer_windows WHERE conversation_id = ${input.conversationId}`,
  );
  const nextSeq = Number((seqRow.rows[0] as { next_seq: number }).next_seq);
  const windowId = uuidv7();
  await db.execute(
    sql`INSERT INTO buffer_windows
          (id, organization_id, channel_connection_id, conversation_id,
           conversation_key, window_sequence, state, cutoff_at, message_count)
        VALUES (${windowId}, ${input.organizationId}, ${input.channelConnectionId},
                ${input.conversationId}, ${input.conversationKey}, ${nextSeq},
                'open', now() + (${input.bufferSeconds} * interval '1 second'), 1)`,
  );
  return { bufferWindowId: windowId, isNew: true, messageCount: 1 };
}

export async function getPromotableWindow(
  bufferWindowId: string,
): Promise<{ conversationId: string; conversationKey: string; organizationId: string } | null> {
  const res = await getDb().execute(
    sql`SELECT conversation_id, conversation_key, organization_id FROM buffer_windows
        WHERE id = ${bufferWindowId} AND state = 'open' LIMIT 1`,
  );
  const r = res.rows[0] as
    | { conversation_id: string; conversation_key: string; organization_id: string }
    | undefined;
  return r
    ? {
        conversationId: r.conversation_id,
        conversationKey: r.conversation_key,
        organizationId: r.organization_id,
      }
    : null;
}

/**
 * Who owns the conversation: 'ai', 'user' (a person) or 'queue' (waiting for
 * a person). Null when the row does not exist. Only a conversation owned by
 * the AI is dispatched; this is what keeps the AI quiet after a handoff.
 */
export async function getConversationOwner(conversationId: string): Promise<string | null> {
  const res = await getDb().execute(
    sql`SELECT current_owner_type FROM conversations WHERE id = ${conversationId} LIMIT 1`,
  );
  const row = res.rows[0] as { current_owner_type: string } | undefined;
  return row?.current_owner_type ?? null;
}

/**
 * Whether the customer wrote nothing since a person gave the conversation
 * back to the AI: every message there is one that person had seen, and the
 * AI answers the next one. False when nobody of the team ever gave it back,
 * and after a return that names no message (the staff's own).
 */
export async function nothingNewSinceReturn(
  conversationId: string,
  conversationKey: string,
): Promise<boolean> {
  const res = await getDb().execute(
    sql`SELECT (last.seen IS NOT NULL
                AND NOT EXISTS (
                      SELECT 1 FROM message_records m
                       WHERE m.conversation_key = ${conversationKey}
                         AND m.direction = 'incoming'
                         AND m.id::text > last.seen)) AS nothing_new
          FROM (SELECT a.after_json->>'last_seen_message_id' AS seen
                  FROM audit_events a
                 WHERE a.entity_type = 'conversation' AND a.entity_id = ${conversationId}
                   AND a.action = 'conversation.returned_to_ai'
                 ORDER BY a.created_at DESC, a.id DESC
                 LIMIT 1) last`,
  );
  return (res.rows[0] as { nothing_new: boolean } | undefined)?.nothing_new === true;
}

/**
 * Compare-and-swap claim of the pipeline for cutoff dispatch. The CAS is a
 * single atomic UPDATE (the prior SELECT only seeds the expected version);
 * it guarantees exactly one of two concurrent same-conversation cutoffs
 * wins. The lease-expiry predicate (lease_expires_at < now()) is intended
 * stuck-conversation recovery; the same window claims again at once, for a
 * job that runs again after its process died.
 *
 * A claim is not yet a turn of the AI: `dispatchWindow` checks that it is
 * still held when it writes one, so a slow claimant that was overtaken
 * dispatches nothing.
 */
export async function claimPipelineForCutoff(input: {
  conversationId: string;
  leaseOwner: string;
  leaseMs: number;
}): Promise<{ claimed: boolean; organizationId: string; channelConnectionId: string | null }> {
  const db = getDb();
  const cur = await db.execute(
    sql`SELECT version, organization_id FROM conversation_pipeline_state
        WHERE conversation_id = ${input.conversationId} LIMIT 1`,
  );
  const c = cur.rows[0] as { version: string; organization_id: string } | undefined;
  if (!c) return { claimed: false, organizationId: "", channelConnectionId: null };
  const upd = await db.execute(
    sql`UPDATE conversation_pipeline_state
        SET version = (CAST(version AS bigint) + 1)::text, lease_owner = ${input.leaseOwner},
            lease_expires_at = now() + (${input.leaseMs} / 1000.0 * interval '1 second'),
            pipeline_status = 'dispatching', updated_at = now()
        WHERE conversation_id = ${input.conversationId}
          AND version = ${c.version}
          AND active_execution_id IS NULL
          AND (lease_expires_at IS NULL OR lease_expires_at < now()
               OR lease_owner = ${input.leaseOwner})
          -- Ownership gate, inside the same atomic statement as the claim: a
          -- handoff that lands between the cutoff's owner read and this
          -- UPDATE still wins.
          AND NOT EXISTS (
            SELECT 1 FROM conversations conv
             WHERE conv.id = conversation_pipeline_state.conversation_id
               AND conv.current_owner_type <> 'ai'
          )
        RETURNING id`,
  );
  if (upd.rows.length === 0) {
    return { claimed: false, organizationId: c.organization_id, channelConnectionId: null };
  }
  const cc = await db.execute(
    sql`SELECT channel_connection_id FROM conversations WHERE id = ${input.conversationId} LIMIT 1`,
  );
  const ccRow = cc.rows[0] as { channel_connection_id: string | null } | undefined;
  return {
    claimed: true,
    organizationId: c.organization_id,
    channelConnectionId: ccRow?.channel_connection_id ?? null,
  };
}

/** Lets go of a claim that made no turn, if it is still the caller's. */
export async function releasePipelineClaim(
  conversationId: string,
  leaseOwner: string,
): Promise<void> {
  await getDb().execute(
    sql`UPDATE conversation_pipeline_state
        SET version = (CAST(version AS bigint) + 1)::text,
            lease_owner = NULL, lease_expires_at = NULL,
            pipeline_status = 'error', updated_at = now()
        WHERE conversation_id = ${conversationId} AND lease_owner = ${leaseOwner}
          AND active_execution_id IS NULL`,
  );
}

export type TerminalExecutionOutcome =
  | "done"
  | "error"
  | "cancelled"
  | "dead_letter"
  | "rejected"
  | "expired";

/**
 * Releases the per-conversation single-execution guard when the execution
 * holding it reaches a terminal outcome (done / error / cancelled /
 * dead_letter / rejected / expired). claimPipelineForCutoff requires `active_execution_id IS
 * NULL`, so without this the conversation stays locked after its first
 * conclusion and no later cutoff ever dispatches.
 *
 * CAS on ownership: only clears when the guard still points to THIS
 * execution (a staff replay/override may have repointed it to a newer one).
 * Bumps `version` (optimistic lock), like releasePipelineClaim and
 * handoffConversationOnTimeout. Returns true when the guard was released.
 *
 * Callers run this AFTER the execution's terminal write, as a separate
 * statement (no tx helper in the codebase). If it fails, the conversation
 * stays locked (the pre-fix behaviour); it never opens a double dispatch.
 *
 * NOT called for waiting_approval, which is not terminal. Every terminal
 * outcome releases the guard, human handoffs included: what keeps the AI
 * quiet after a handoff is the conversation owner (see getConversationOwner).
 */
export async function releaseConversationGuard(
  executionId: string,
  outcome: TerminalExecutionOutcome,
  // The transaction of the terminal write, when the caller has one: the
  // release is then part of it, and never left undone after it.
  db: Pick<ReturnType<typeof getDb>, "execute"> = getDb(),
): Promise<boolean> {
  const res = await db.execute(
    sql`UPDATE conversation_pipeline_state cps
        SET active_execution_id = NULL,
            version = (CAST(cps.version AS bigint) + 1)::text,
            lease_owner = NULL, lease_expires_at = NULL,
            pipeline_status = ${outcome}, updated_at = now()
        FROM executions e
        WHERE e.id = ${executionId}
          AND cps.conversation_id = e.conversation_id
          AND cps.active_execution_id = ${executionId}
        RETURNING cps.id`,
  );
  return res.rows.length > 0;
}

/**
 * The open buffer window of the conversation an execution belongs to, with
 * the conversation's current owner. Null when no window is open. Used after
 * a guard release to decide what to do with messages that arrived while the
 * execution was running.
 */
export async function findOpenWindowOfExecution(executionId: string): Promise<{
  bufferWindowId: string;
  conversationId: string;
  ownerType: string;
} | null> {
  const res = await getDb().execute(
    sql`SELECT bw.id AS buffer_window_id, e.conversation_id, conv.current_owner_type
          FROM executions e
          JOIN conversations conv ON conv.id = e.conversation_id
          JOIN buffer_windows bw
            ON bw.conversation_id = e.conversation_id AND bw.state = 'open'
         WHERE e.id = ${executionId}
         ORDER BY bw.window_sequence DESC
         LIMIT 1`,
  );
  const row = res.rows[0] as
    | { buffer_window_id: string; conversation_id: string; current_owner_type: string }
    | undefined;
  if (!row) return null;
  return {
    bufferWindowId: row.buffer_window_id,
    conversationId: row.conversation_id,
    ownerType: row.current_owner_type,
  };
}

/** A conversation still held by an execution that is over. */
export interface HeldByEnded extends TimedOutExecution {
  status: TerminalExecutionOutcome | "timeout";
}

/** The conversations held by an execution that ended more than `afterSeconds` ago. */
export async function findHeldByEnded(afterSeconds: number, limit: number): Promise<HeldByEnded[]> {
  const res = await getDb().execute(
    sql`SELECT e.id, e.organization_id, e.conversation_id, e.status
          FROM conversation_pipeline_state cps
          JOIN executions e ON e.id = cps.active_execution_id
         WHERE e.status IN ('done','error','cancelled','dead_letter','rejected','expired','timeout')
           AND e.conversation_id = cps.conversation_id
           AND e.updated_at < now() - make_interval(secs => ${afterSeconds}::int)
         ORDER BY e.updated_at
         LIMIT ${limit}`,
  );
  return (
    res.rows as unknown as Array<{
      id: string;
      organization_id: string;
      conversation_id: string;
      status: HeldByEnded["status"];
    }>
  ).map((row) => ({
    executionId: row.id,
    organizationId: row.organization_id,
    conversationId: row.conversation_id,
    status: row.status,
  }));
}

/**
 * The windows still open past their time in a conversation nobody holds, when
 * that time was recent: their cutoff was lost, or given up. The handler
 * decides what becomes of each, as at any cutoff.
 */
export async function findWindowsPastCutoff(input: {
  afterSeconds: number;
  withinSeconds: number;
  limit: number;
}): Promise<Array<{ buffer_window_id: string; conversation_id: string }>> {
  const res = await getDb().execute(
    sql`SELECT bw.id AS buffer_window_id, bw.conversation_id
          FROM buffer_windows bw
          JOIN conversation_pipeline_state cps ON cps.conversation_id = bw.conversation_id
         WHERE bw.state = 'open'
           AND bw.cutoff_at < now() - make_interval(secs => ${input.afterSeconds}::int)
           AND bw.cutoff_at > now() - make_interval(secs => ${input.withinSeconds}::int)
           AND cps.active_execution_id IS NULL
           AND (cps.lease_expires_at IS NULL OR cps.lease_expires_at < now())
         ORDER BY bw.cutoff_at
         LIMIT ${input.limit}`,
  );
  return res.rows as Array<{ buffer_window_id: string; conversation_id: string }>;
}

/**
 * The last execution of each conversation that nobody holds and whose window
 * is still open long past its time, when that execution ended recently: the
 * window was left under it.
 */
export async function findExecutionsWithForgottenWindow(input: {
  afterSeconds: number;
  withinSeconds: number;
  limit: number;
}): Promise<string[]> {
  const res = await getDb().execute(
    sql`SELECT last.id
          FROM buffer_windows bw
          JOIN conversation_pipeline_state cps ON cps.conversation_id = bw.conversation_id
          JOIN LATERAL (SELECT e.id, e.updated_at FROM executions e
                         WHERE e.conversation_id = bw.conversation_id
                         ORDER BY e.id DESC LIMIT 1) last ON true
         WHERE bw.state = 'open'
           AND bw.cutoff_at < now() - make_interval(secs => ${input.afterSeconds}::int)
           AND cps.active_execution_id IS NULL
           AND (cps.lease_expires_at IS NULL OR cps.lease_expires_at < now())
           AND last.updated_at < now() - make_interval(secs => ${input.afterSeconds}::int)
           AND last.updated_at > now() - make_interval(secs => ${input.withinSeconds}::int)
         LIMIT ${input.limit}`,
  );
  return (res.rows as Array<{ id: string }>).map((row) => row.id);
}

export async function closeBufferWindow(input: {
  bufferWindowId: string;
  executionId: string | null;
  status: string;
}): Promise<void> {
  await getDb().execute(
    sql`UPDATE buffer_windows
        SET state = 'closed', closed_at = now(),
            latest_execution_id = ${input.executionId},
            latest_execution_status = ${input.status}
        WHERE id = ${input.bufferWindowId}`,
  );
}

export async function getOrCreateAgentConfig(
  organizationId: string,
): Promise<{ system_prompt: string; default_model: string | null }> {
  const db = getDb();
  const found = await db.execute(
    sql`SELECT system_prompt, default_model FROM agent_configs
        WHERE organization_id = ${organizationId} LIMIT 1`,
  );
  const hit = found.rows[0] as { system_prompt: string; default_model: string | null } | undefined;
  if (hit) return hit;
  await db.execute(
    sql`INSERT INTO agent_configs (organization_id, system_prompt)
        VALUES (${organizationId}, ${DEFAULT_SYSTEM_PROMPT})
        ON CONFLICT (organization_id) DO NOTHING`,
  );
  const re = await db.execute(
    sql`SELECT system_prompt, default_model FROM agent_configs
        WHERE organization_id = ${organizationId} LIMIT 1`,
  );
  return re.rows[0] as { system_prompt: string; default_model: string | null };
}

/**
 * Stable per-CONTACT identity extraído do sender_snapshot_json persistido
 * pelo inbound handler. Cobre canon §8.2 (`customer_channels.external_user_id`
 * = o CONTATO, não a conversa) **e** o caminho de outbound: o `phoneNumber`
 * é o que o `deliverToChannel` (`executions/seams.ts`) usa para enviar a
 * resposta da IA via meta-api — sem isto, o outbound resolve `customerPhone`
 * como `NULL` e retorna `skipped_missing_recipient`, dropando a resposta
 * silenciosamente. Ver auditoria 2026-06-02 CRÍT #1.
 *
 * Shapes esperados (gravados por `metaapi/inbound-dispatch.ts`):
 * - WhatsApp: `contacts[0]` = `{wa_id: "5511999...", profile: {name?}}` — o
 *   `wa_id` é E.164 sem `+`. Prefixamos `+` para alinhar com o resto do
 *   sistema.
 * - Instagram: `sender` = `{id: "12345"}` — sem telefone, sem nome.
 *
 * Retorna null para eventos sem sender (status/assignment).
 */
export interface SenderSnapshot {
  contactId: string;
  /** E.164 com `+` (WA only — IG não tem telefone). */
  phoneNumber: string | null;
  displayName: string | null;
}

/**
 * Pura: extrai a identidade do contato do payload bruto do snapshot do
 * sender persistido em `message_records.sender_snapshot_json`. Separada
 * de `getSenderSnapshot` para teste unitário sem DB.
 *
 * Shapes esperados (gravados por `metaapi/inbound-dispatch.ts`):
 * - WhatsApp: `contacts[0]` = `{wa_id, profile?: {name?}}` — `wa_id` é
 *   E.164 sem `+`. Prefixamos `+` para alinhar com o resto do sistema.
 * - Instagram: `sender` = `{id}` — sem telefone, sem profile aqui.
 */
export function parseSenderSnapshot(
  snap: Record<string, unknown> | null | undefined,
): SenderSnapshot | null {
  if (!snap || typeof snap !== "object") return null;

  // WhatsApp first: `wa_id` é o identificador canônico do contato + telefone.
  const waId = typeof snap.wa_id === "string" ? snap.wa_id : null;
  if (waId) {
    const profile = (snap.profile as Record<string, unknown> | undefined) ?? undefined;
    const name = profile && typeof profile.name === "string" ? profile.name : null;
    return {
      contactId: waId,
      phoneNumber: waId.startsWith("+") ? waId : `+${waId}`,
      displayName: name,
    };
  }

  // Instagram fallback: `id` (PSID). Sem telefone, sem profile aqui.
  const igId = typeof snap.id === "string" ? snap.id : null;
  if (igId) {
    return { contactId: igId, phoneNumber: null, displayName: null };
  }

  return null;
}

export async function getSenderSnapshot(
  receivedEventId: string,
  db: IntakeDb = getDb(),
): Promise<SenderSnapshot | null> {
  const res = await db.execute(
    sql`SELECT sender_snapshot_json AS snapshot
        FROM message_records
        WHERE received_event_id = ${receivedEventId}
          AND sender_snapshot_json IS NOT NULL
        ORDER BY message_created_at DESC NULLS LAST
        LIMIT 1`,
  );
  const row = res.rows[0] as { snapshot: Record<string, unknown> | null } | undefined;
  return parseSenderSnapshot(row?.snapshot ?? null);
}

/** @deprecated Usar `getSenderSnapshot` (que também extrai phone+displayName). */
export async function getSenderContactId(receivedEventId: string): Promise<string | null> {
  const snap = await getSenderSnapshot(receivedEventId);
  return snap?.contactId ?? null;
}

export async function getOrgContext(
  organizationId: string,
): Promise<{ timezone: string; locale: string }> {
  const res = await getDb().execute(
    sql`SELECT timezone, locale FROM organizations WHERE id = ${organizationId} LIMIT 1`,
  );
  const row = res.rows[0] as { timezone: string; locale: string } | undefined;
  if (!row) throw new Error(`organization ${organizationId} not found`);
  return row;
}

/**
 * Thrown by `buildDispatchMessages` when the conversation has no text
 * messages to dispatch (e.g. a buffer window containing only media
 * inbounds — `content_text IS NOT NULL` filters them out). Callers
 * (cutoff handler, staff redispatch) must catch this and abort the
 * dispatch — invoking the harness with `messages: []` would trigger an
 * IA execution with no content (M5-P3c gap
 * `media-only-dispatch-empty-messages`). The wire schema also rejects
 * empty arrays as a last line of defense.
 *
 * V1 contract: surface a typed error rather than silently dropping the
 * dispatch; the multi-modal enrichment (media URL inclusion +
 * `buildDispatchMessages` rewrite) is a tracked follow-on.
 */
export class EmptyDispatchMessagesError extends Error {
  readonly conversationKey: string;
  constructor(conversationKey: string) {
    super(
      `no text content available to dispatch for conversation_key=${conversationKey} ` +
        `(all buffered messages are media-only); dispatch refused`,
    );
    this.name = "EmptyDispatchMessagesError";
    this.conversationKey = conversationKey;
  }
}

/**
 * The conversation as the harness receives it: the most recent text messages
 * and, between them, the changes of who held the conversation (handed to the
 * human team, taken by a person, returned to the AI), which replies a
 * person wrote and where one was sent that nobody knows to have arrived, as
 * `system` messages.
 */
export async function buildDispatchMessages(
  conversationKey: string,
  conversationId: string,
): Promise<DispatchHistoryMessage[]> {
  // The most recent DISPATCH_HISTORY_LIMIT text messages, returned oldest
  // first, in the order the backend recorded them (the time inside each row's
  // UUIDv7): the order the screens show, and the one events are placed by.
  // The channel stamps in whole seconds, which would swap two messages of one
  // second. The inner ORDER BY is the exact reverse of the outer one, so the
  // LIMIT keeps the tail of the conversation.
  const res = await getDb().execute(
    sql`SELECT recent.id, recent.external_message_id, recent.direction, recent.content_text,
               recent.actor, edit.edited,
               (SELECT organization_id FROM conversations WHERE id = ${conversationId})
                 AS organization_id
          FROM (
            SELECT id, external_message_id, direction, content_text,
                   sender_snapshot_json->>'actor' AS actor,
                   sender_snapshot_json->>'execution_id' AS execution_id
              FROM message_records
             WHERE conversation_key = ${conversationKey} AND content_text IS NOT NULL
             ORDER BY id DESC
             LIMIT ${DISPATCH_HISTORY_LIMIT}
          ) recent
          LEFT JOIN LATERAL ${editOfAnswer({
            organization: sql`(SELECT organization_id FROM conversations WHERE id = ${conversationId})`,
            actor: sql`recent.actor`,
            executionId: sql`recent.execution_id`,
          })} edit ON recent.direction = 'outgoing'
         ORDER BY recent.id ASC`,
  );
  const messages: RecordedMessage[] = (
    res.rows as unknown as Array<{
      id: string;
      external_message_id: string;
      direction: string;
      content_text: string;
      actor: string | null;
      edited: boolean | null;
      organization_id: string;
    }>
  ).map((m) => ({
    role: directionToRole(m.direction),
    content: m.content_text,
    message_id: m.external_message_id,
    recordedAtMs: uuidv7Timestamp(m.id),
    // Also an answer of the AI a person edited: the words are the person's.
    byPerson: m.direction === "outgoing" && (m.actor === "person" || m.edited === true),
  }));
  if (messages.length === 0) {
    throw new EmptyDispatchMessagesError(conversationKey);
  }
  const { organization_id: organizationId } = res.rows[0] as { organization_id: string };
  const events = await findOwnerEvents(conversationId);
  // From the oldest message shown on, however long ago: what is told of one
  // stays true for as long as the messages around it are read.
  const oldest = new Date(Math.min(...messages.map((message) => message.recordedAtMs)));
  const inDoubt = await messagesInDoubt(getDb(), organizationId, [conversationId], {
    since: oldest,
  });
  for (const { at, from } of inDoubt.get(conversationId) ?? []) {
    events.push({
      action: from === "ai" ? ANSWER_IN_DOUBT : MESSAGE_IN_DOUBT,
      atMs: at.getTime(),
    });
  }
  return withOwnerEvents(messages, events);
}

/**
 * The most recent changes of who held the conversation, from the audit trail.
 * The audit trail is where every handoff and every return is recorded with
 * its time; there is no other table of conversation events.
 */
async function findOwnerEvents(conversationId: string): Promise<OwnerEvent[]> {
  const res = await getDb().execute(
    sql`SELECT action, floor(extract(epoch FROM created_at) * 1000)::float8 AS at_ms,
               (after_json->>'reason' = ${DELIVERY_UNCONFIRMED_REASON}) IS TRUE AS unconfirmed
          FROM audit_events
         WHERE entity_type = 'conversation' AND entity_id = ${conversationId}
           AND action IN (${sql.join(
             OWNER_EVENT_ACTIONS.map((action) => sql`${action}`),
             sql`, `,
           )})
         ORDER BY created_at DESC
         LIMIT ${DISPATCH_HISTORY_LIMIT}`,
  );
  return (
    res.rows as unknown as Array<{ action: string; at_ms: number; unconfirmed: boolean }>
  ).map((row) => ({
    action: row.action,
    atMs: Number(row.at_ms),
    unconfirmed: row.unconfirmed,
  }));
}

export interface TimedOutExecution {
  executionId: string;
  conversationId: string;
  organizationId: string;
}

export async function claimTimedOutExecutions(): Promise<TimedOutExecution[]> {
  const res = await getDb().execute(
    sql`UPDATE executions SET status = 'timeout', updated_at = now()
        WHERE id IN (
          SELECT id FROM executions
          WHERE status IN ('dispatching','processing','waiting_input')
            AND dispatched_at IS NOT NULL
            AND dispatched_at + (processing_timeout_ms * interval '1 millisecond') < now()
          LIMIT 200
        )
        RETURNING id, organization_id, conversation_id`,
  );
  const claimed = res.rows as unknown as Array<{
    id: string;
    organization_id: string;
    conversation_id: string;
  }>;
  for (const r of claimed) void publishExecutionUpdated(r.organization_id, r.id, "timeout");
  // The attempts of every claimed execution, closed in one go (not one query
  // per execution).
  await closeAttempts(
    claimed.map((r) => r.id),
    "timeout",
  );
  return claimed.map((r) => ({
    executionId: r.id,
    organizationId: r.organization_id,
    conversationId: r.conversation_id,
  }));
}

/**
 * Ends what a run that passed its time held, in one transaction: the
 * pipeline's guard is always released, and the conversation goes to the human
 * queue, with its event, only while the AI still has it. One the team took
 * meanwhile stays with whoever has it, and the trail records no handoff that
 * did not happen.
 */
export async function handoffConversationOnTimeout(e: TimedOutExecution): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.execute(
      sql`UPDATE conversation_pipeline_state
          SET active_execution_id = NULL,
              version = (CAST(version AS bigint) + 1)::text,
              lease_owner = NULL, lease_expires_at = NULL,
              pipeline_status = 'timeout', updated_at = now()
          WHERE conversation_id = ${e.conversationId}`,
    );
    await handoffAiConversationToQueue(
      {
        organizationId: e.organizationId,
        conversationId: e.conversationId,
        executionId: e.executionId,
        action: "conversation.handoff_timeout",
        reason: "execution_timeout",
      },
      tx,
    );
  });
}
