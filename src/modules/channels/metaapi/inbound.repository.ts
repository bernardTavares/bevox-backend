/**
 * Keeps what the gateway delivers, once, and says what work it still needs.
 *
 * Everything of a delivery is one transaction, so it is there whole or not at
 * all. Postgres decides what was seen: of two equal deliveries at the same
 * instant, on any two processes, the second waits for the first at the unique
 * index of the events and then reads what it left. A delivery that failed
 * leaves nothing behind, and its repeat is a first one.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { upsertChannelConnection } from "@/modules/channels/repository.js";
import {
  intakeMarkOf,
  setIntakeMark,
  type IngestionEventJob,
  type IntakeMark,
  type OwedMark,
} from "@/modules/orchestration/intake-mark.js";
import { uuidv7, uuidv7Timestamp } from "@/shared/uuid.js";

import type { ExtractedInboundMessage, ExtractedMedia } from "./inbound-dispatch.js";
import type { NormalizedReceivedEvent } from "./normalize.js";
import { insertMessageRecord } from "./repository.js";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** A customer's message, of an event that carries one the conversation keeps. */
export interface InboundMessage {
  provider: string;
  extracted: ExtractedInboundMessage;
  media: ExtractedMedia[] | null;
}

export interface InboundEvent {
  normalized: NormalizedReceivedEvent;
  /** Null for an event of no business. */
  organizationId: string | null;
  subscriptionId: string;
  externalAccountId: string;
  message: InboundMessage | null;
}

export interface KeptEvent {
  /** False when it was all there already. */
  isNew: boolean;
  /** The intake to queue: this message was not taken into its conversation yet. */
  owed: IngestionEventJob | null;
  /** The channel's connection, when this delivery made or changed it. */
  connectionChanged: string | null;
}

export async function keepInboundEvent(event: InboundEvent): Promise<KeptEvent> {
  return getDb().transaction(async (tx) => {
    const { organizationId, message } = event;
    const row = await keepEventRow(tx, event);
    if (organizationId !== null) await keepAuditLine(tx, event, organizationId, row.isNew);
    if (organizationId === null || message === null) {
      return { isNew: row.isNew, owed: null, connectionChanged: null };
    }

    const connectionChanged = await connectChannel(
      tx,
      organizationId,
      message.provider,
      event.externalAccountId,
    );
    const kept = await keepMessage(tx, event, organizationId, message, row);
    return { isNew: row.isNew || kept.isNew, owed: kept.owed, connectionChanged };
  });
}

interface EventRow {
  id: string;
  isNew: boolean;
}

async function keepEventRow(tx: Tx, { normalized }: InboundEvent): Promise<EventRow> {
  const id = uuidv7();
  const inserted = await tx.execute(
    sql`INSERT INTO received_events
          (id, source, source_event_key, event_type, payload_json,
           normalized_payload_json, signature_valid)
        VALUES (${id}, ${normalized.source}, ${normalized.sourceEventKey},
                ${normalized.eventType},
                ${JSON.stringify(normalized.payloadJson)}::jsonb,
                ${JSON.stringify(normalized.normalizedPayloadJson)}::jsonb,
                TRUE)
        ON CONFLICT (source, source_event_key) DO NOTHING
        RETURNING id`,
  );
  if (inserted.rows.length > 0) return { id, isNew: true };
  // The row keeps its first id, and everything points at that one. Locked, so
  // that two repeats do not complete it at the same time.
  const found = await tx.execute(
    sql`SELECT id FROM received_events
         WHERE source = ${normalized.source} AND source_event_key = ${normalized.sourceEventKey}
           FOR UPDATE`,
  );
  return { id: (found.rows[0] as { id: string }).id, isNew: false };
}

/** One line for each event. The version before could keep an event without it. */
async function keepAuditLine(
  tx: Tx,
  { normalized, subscriptionId }: InboundEvent,
  organizationId: string,
  isNew: boolean,
): Promise<void> {
  const envelope = normalized.payloadJson;
  const line = sql`SELECT ${uuidv7()}::uuid, ${organizationId}::uuid, 'metaapi_event',
                          ${envelope.event_id}::uuid, 'metaapi.event.accepted',
                          'system'::audit_actor_type,
                          ${JSON.stringify({
                            event_type: envelope.event_type,
                            tenant_id: envelope.tenant_id,
                            organization_id: organizationId,
                            subscription_id: subscriptionId,
                          })}::jsonb`;
  const unlessThere = isNew
    ? sql``
    : sql` WHERE NOT EXISTS (SELECT 1 FROM audit_events
                              WHERE entity_type = 'metaapi_event'
                                AND entity_id = ${envelope.event_id}::uuid)`;
  await tx.execute(
    sql`INSERT INTO audit_events
          (id, organization_id, entity_type, entity_id, action, actor_type, after_json)
        ${line}${unlessThere}`,
  );
}

/**
 * A message says that its account is connected. Written only when that is
 * news: a row written at every message would make the messages of a channel
 * wait for each other. Says nothing of the channel's configuration, which
 * stays as it is.
 */
async function connectChannel(
  tx: Tx,
  organizationId: string,
  provider: string,
  externalAccountId: string,
): Promise<string | null> {
  const known = await tx.execute(
    sql`SELECT 1 FROM channel_connections
         WHERE organization_id = ${organizationId} AND provider = ${provider}
           AND external_account_id = ${externalAccountId} AND status = 'connected'`,
  );
  if (known.rows.length > 0) return null;
  return upsertChannelConnection(
    { organizationId, provider, externalAccountId, status: "connected" },
    tx,
  );
}

/**
 * The record of the message, and whether its intake is still owed.
 *
 * One message is one record, and its work belongs to the event it was first
 * kept with. The same message may come under another event id: that event is
 * kept too, and what it may still need is the first one's work.
 */
async function keepMessage(
  tx: Tx,
  { normalized, externalAccountId }: InboundEvent,
  organizationId: string,
  { extracted, media }: InboundMessage,
  event: EventRow,
): Promise<{ isNew: boolean; owed: IngestionEventJob | null }> {
  const conversationKey = normalized.normalizedPayloadJson.conversation_key;
  const owed: OwedMark = {
    state: "owed",
    organization_id: organizationId,
    external_account_id: externalAccountId,
  };
  const jobOf = (eventId: string): IngestionEventJob => ({
    received_event_id: eventId,
    conversation_key: conversationKey,
    event_type: normalized.eventType,
    organization_id: organizationId,
    external_account_id: externalAccountId,
  });

  const isNew = await insertMessageRecord(
    {
      receivedEventId: event.id,
      conversationKey,
      externalMessageId: extracted.externalMessageId,
      direction: extracted.direction,
      contentText: extracted.contentText, // null for a message of media only
      messageCreatedAt: extracted.messageCreatedAt,
      senderSnapshotJson: extracted.senderSnapshotJson,
      mediaJson: media,
    },
    tx,
  );
  if (isNew) {
    await setIntakeMark(event.id, owed, tx);
    return { isNew, owed: jobOf(event.id) };
  }

  const found = await tx.execute(
    sql`SELECT m.id, m.received_event_id, ${intakeMarkOf(sql`e`)} AS intake
          FROM message_records m
          LEFT JOIN received_events e ON e.id = m.received_event_id
         WHERE m.conversation_key = ${conversationKey}
           AND m.external_message_id = ${extracted.externalMessageId}`,
  );
  const record = found.rows[0] as {
    id: string;
    received_event_id: string | null;
    intake: IntakeMark | null;
  };
  const owner = record.received_event_id;
  if (owner === null || record.intake?.state === "taken") return { isNew, owed: null };
  if (record.intake === null) {
    // Kept by the version before, which left no mark.
    if (await hadAWindow(tx, conversationKey, record.id)) return { isNew, owed: null };
    await setIntakeMark(owner, owed, tx);
  }
  return { isNew, owed: jobOf(owner) };
}

/**
 * Whether a window of the conversation was open at any time since the message
 * was recorded: the AI was, or will be, given the conversation with it. Only
 * for a message of the version before; a mark says it exactly.
 */
async function hadAWindow(tx: Tx, conversationKey: string, recordId: string): Promise<boolean> {
  const recordedAt = new Date(uuidv7Timestamp(recordId)).toISOString();
  const res = await tx.execute(
    sql`SELECT 1 FROM buffer_windows
         WHERE conversation_key = ${conversationKey}
           AND (closed_at IS NULL OR closed_at >= ${recordedAt}::timestamptz)
         LIMIT 1`,
  );
  return res.rows.length > 0;
}
