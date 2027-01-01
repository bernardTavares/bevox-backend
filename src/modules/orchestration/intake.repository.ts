/**
 * The writes that take a customer's message from "kept" to "in the hands of
 * the AI", each one transaction, one at a time in a conversation:
 *
 *  - `takeMessageIn`: the message enters its conversation and its window;
 *  - `dispatchWindow`: the window becomes one turn of the AI.
 *
 * Both hold the conversation's key (`lockConversationKey`) and write the mark
 * of the events they deal with (`intake-mark.ts`). A job that runs twice finds
 * what the first run did; one that died in the middle did nothing.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { insertExecution, type PreparedDispatch } from "@/integration/harness-dispatcher.js";
import type { DispatchPayload } from "@/integration/harness-dispatch.schema.js";
import { resolveOrCreateCustomerChannel } from "@/modules/channels/repository.js";
import { uuidv7Floor } from "@/shared/uuid.js";

import {
  intakeMarkOf,
  lockConversationKey,
  setIntakeMark,
  type IngestionEventJob,
  type IntakeMark,
  type OwedMark,
  type TakenMark,
} from "./intake-mark.js";
import {
  getSenderSnapshot,
  openOrExtendBufferWindow,
  upsertConversationAndPipeline,
} from "./repository.js";

export interface MessageToTakeIn {
  eventId: string;
  organizationId: string;
  conversationKey: string;
  provider: string;
  externalConversationId: string | null;
  channelConnectionId: string;
  bufferSeconds: number;
}

/**
 * Puts the message of an event in its customer's conversation and in the
 * window that is open there, or opens one. Returns where it is; for a message
 * that was taken in before, where it was put then, and writes nothing.
 */
export async function takeMessageIn(message: MessageToTakeIn): Promise<TakenMark> {
  const { eventId, organizationId, conversationKey, provider, channelConnectionId } = message;
  return getDb().transaction(async (tx) => {
    await lockConversationKey(conversationKey, tx);
    const found = await tx.execute(
      sql`SELECT ${intakeMarkOf(sql`e`)} AS intake FROM received_events e
           WHERE e.id = ${eventId} FOR UPDATE`,
    );
    const mark = (found.rows[0] as { intake: IntakeMark | null } | undefined)?.intake;
    if (mark?.state === "taken") return mark;

    // The customer is found by contact, not by conversation. Without a sender
    // the conversation stands for the contact: degraded, and nothing is lost.
    // The number and the name taken here are what an answer is sent to
    // (`customer_channels.phone_number`, read by `deliverToChannel`).
    const sender = await getSenderSnapshot(eventId, tx);
    const customer = await resolveOrCreateCustomerChannel(
      {
        organizationId,
        provider,
        externalUserId: sender?.contactId ?? conversationKey,
        displayName: sender?.displayName ?? null,
        phoneNumber: sender?.phoneNumber ?? null,
      },
      tx,
    );
    const { conversationId } = await upsertConversationAndPipeline(
      {
        conversationKey,
        organizationId,
        channelConnectionId,
        externalConversationId: message.externalConversationId,
        ...customer,
      },
      tx,
    );
    const window = await openOrExtendBufferWindow(
      {
        conversationId,
        conversationKey,
        organizationId,
        channelConnectionId,
        bufferSeconds: message.bufferSeconds,
      },
      tx,
    );
    const taken: TakenMark = {
      state: "taken",
      conversation_id: conversationId,
      buffer_window_id: window.bufferWindowId,
      message_count: window.messageCount,
    };
    await setIntakeMark(eventId, taken, tx);
    return taken;
  });
}

export interface WindowToDispatch {
  bufferWindowId: string;
  conversationKey: string;
  /** The claim under which the conversation was read. */
  leaseOwner: string;
  /** The channel's ids of the messages the AI is given: the last ones of the conversation. */
  messageIds: string[];
}

/**
 * Makes the window one turn of the AI: the execution, the conversation held by
 * it and the window closed, all or nothing. Null, and nothing written, when
 * the claim is no longer the caller's: somebody else dispatched, or will.
 *
 * A message that entered the window after the conversation was read is not in
 * this turn: the window stays open for it, and its turn comes when this one
 * ends. A message that was read before its own intake ran is in this turn, and
 * its intake is done.
 */
export async function dispatchWindow(
  prepared: PreparedDispatch,
  window: WindowToDispatch,
): Promise<DispatchPayload | null> {
  const { executionId } = prepared;
  const read = sql`(${sql.join(
    window.messageIds.map((id) => sql`${id}`),
    sql`, `,
  )})`;
  const conversationId = prepared.input.conversation.id;
  return getDb().transaction(async (tx) => {
    await lockConversationKey(window.conversationKey, tx);
    const held = await tx.execute(
      sql`UPDATE conversation_pipeline_state
          SET active_execution_id = ${executionId},
              version = (CAST(version AS bigint) + 1)::text,
              lease_owner = NULL, lease_expires_at = NULL,
              pipeline_status = 'processing', updated_at = now()
          WHERE conversation_id = ${conversationId}
            AND lease_owner = ${window.leaseOwner}
            AND active_execution_id IS NULL
          RETURNING id`,
    );
    if (held.rows.length === 0) return null;
    // Written as `dispatching`, so that the timeout sweep gives the
    // conversation to a person when the process dies before the queue has it.
    const payload = await insertExecution(prepared, "dispatching", tx);
    await tx.execute(
      sql`UPDATE buffer_windows
          SET state = 'closed', closed_at = now(),
              latest_execution_id = ${executionId}, latest_execution_status = 'dispatching'
          WHERE id = ${window.bufferWindowId} AND state = 'open'
            -- Not while it has a text the AI was not given: one newer than the
            -- history that was read, which goes back only so far.
            AND NOT EXISTS (
              SELECT 1 FROM message_records m
                JOIN received_events e ON e.id = m.received_event_id
               WHERE m.conversation_key = ${window.conversationKey}
                 AND m.content_text IS NOT NULL
                 AND m.external_message_id NOT IN ${read}
                 AND m.id > (SELECT r.id FROM message_records r
                              WHERE r.conversation_key = ${window.conversationKey}
                                AND r.external_message_id IN ${read}
                              ORDER BY r.id LIMIT 1)
                 AND ${intakeMarkOf(sql`e`)}->>'buffer_window_id' = ${window.bufferWindowId})`,
    );
    const taken: TakenMark = {
      state: "taken",
      conversation_id: conversationId,
      buffer_window_id: window.bufferWindowId,
      message_count: 0,
    };
    await tx.execute(
      sql`UPDATE received_events e
            SET normalized_payload_json =
                  e.normalized_payload_json || ${JSON.stringify({ intake: taken })}::jsonb
            FROM message_records m
            WHERE m.conversation_key = ${window.conversationKey}
              AND m.external_message_id IN ${read}
              AND m.direction = 'incoming'
              AND e.id = m.received_event_id
              AND ${intakeMarkOf(sql`e`)}->>'state' = 'owed'`,
    );
    return payload;
  });
}

/** How far back the sweep looks for a message nobody took in: longer than the gateway repeats. */
const OWED_WITHIN_MS = 24 * 60 * 60 * 1000;

/**
 * The messages kept more than `afterSeconds` ago and not taken in, the oldest
 * first. Read by the time inside the id, which the primary key orders.
 */
export async function findOwedIntakes(
  afterSeconds: number,
  limit: number,
): Promise<IngestionEventJob[]> {
  const res = await getDb().execute(
    sql`SELECT e.id, e.event_type, e.normalized_payload_json->>'conversation_key' AS conversation_key,
               ${intakeMarkOf(sql`e`)} AS intake
          FROM received_events e
         WHERE e.id >= ${uuidv7Floor(Date.now() - OWED_WITHIN_MS)}
           AND e.created_at < now() - make_interval(secs => ${afterSeconds}::int)
           AND ${intakeMarkOf(sql`e`)}->>'state' = 'owed'
         ORDER BY e.id
         LIMIT ${limit}`,
  );
  return (
    res.rows as unknown as Array<{
      id: string;
      event_type: string;
      conversation_key: string;
      intake: OwedMark;
    }>
  ).map((row) => ({
    received_event_id: row.id,
    conversation_key: row.conversation_key,
    event_type: row.event_type,
    organization_id: row.intake.organization_id,
    external_account_id: row.intake.external_account_id,
  }));
}
