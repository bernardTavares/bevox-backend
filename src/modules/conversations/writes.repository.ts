/**
 * What the writes of a conversation read and write, as parameterized SQL: the
 * lock, who has the conversation, the tries at sending a person's message and
 * the message once recorded. The rules are the services' (`reply.ts`,
 * `owner.ts`); nothing here decides.
 *
 * The lock. A write that judges a conversation holds its row from its first
 * statement to its last (`lockConversation`), in a transaction that lasts a
 * few milliseconds and never waits on the channel's gateway. Whoever else
 * writes who has it (the staff's actions, the AI handing it over, another
 * person) waits for it, and it waits for them. It is `FOR NO KEY UPDATE`, the
 * lock an `UPDATE` of the row takes: the rows that only point at the
 * conversation are still written meanwhile.
 *
 * A try at sending. The channel's gateway may be slow, or never answer, so
 * no lock is held while it works. What says that a message is on its way is
 * a record written before it leaves (`conversation.send_attempted`), and
 * what the delivery records of it when it ends (`metaapi_send`, under the
 * try's own id). A try with no end is running, or its request died: after
 * the gateway's own time limit, and a margin, it is only of the second kind.
 *
 * Ids and codes only in what is recorded of a try: never the text, which is
 * kept nowhere until the gateway takes the message.
 *
 * Instants leave the database as milliseconds. This file logs nothing, and no
 * error it throws carries a text, a name or a phone.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import type { SendName } from "@/modules/channels/metaapi/send-names.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { toAuditRow } from "@/shared/audit-trail.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { PersonAuthor } from "./person-routes.js";
import { RETURNED_TO_AI } from "./policy.js";

type Db = ReturnType<typeof getDb>;
/** The transaction that holds a conversation's lock. */
export type WriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTx = Pick<Db, "execute">;

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** The recorded action of a try at sending a person's message. */
export const SEND_ATTEMPTED = "conversation.send_attempted";

/** The recorded action of a person's message that was sent. */
export const PERSON_REPLIED = "conversation.person_replied";

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------

/** Who has a conversation, as its lock found it. */
export interface LockedConversation {
  id: string;
  organizationId: string;
  /** The stored owner: `ai`, `queue` or `user`. */
  ownerType: string;
  /** The membership it is in the name of; null for none. */
  ownerId: string | null;
}

/**
 * Locks a conversation of the organization until the transaction ends; null
 * for one that does not exist or is another organization's.
 */
export async function lockConversation(
  tx: DbOrTx,
  organizationId: string,
  conversationId: string,
): Promise<LockedConversation | null> {
  const res = await tx.execute(
    sql`SELECT c.current_owner_type, c.current_owner_id::text AS current_owner_id
          FROM conversations c
         WHERE c.id = ${conversationId} AND c.organization_id = ${organizationId}
           FOR NO KEY UPDATE`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return {
    id: conversationId,
    organizationId,
    ownerType: String(row["current_owner_type"]),
    ownerId: textOrNull(row["current_owner_id"]),
  };
}

/**
 * Puts a locked conversation in a person's name. The owner and the status are
 * one statement, always: the list and its count find a conversation of the
 * team by both.
 */
export async function setHeldByPerson(
  tx: DbOrTx,
  conversation: LockedConversation,
  membershipId: string,
): Promise<void> {
  await tx.execute(
    sql`UPDATE conversations
           SET status = 'waiting_human', current_owner_type = 'user',
               current_owner_id = ${membershipId}, updated_at = now()
         WHERE id = ${conversation.id} AND organization_id = ${conversation.organizationId}`,
  );
}

/** Puts a locked conversation back in the AI's hands: owner and status in one statement. */
export async function setHeldByAi(tx: DbOrTx, conversation: LockedConversation): Promise<void> {
  await tx.execute(
    sql`UPDATE conversations
           SET status = 'open', current_owner_type = 'ai',
               current_owner_id = NULL, updated_at = now()
         WHERE id = ${conversation.id} AND organization_id = ${conversation.organizationId}`,
  );
}

/**
 * Writes what happened to a conversation in the audit trail (entity
 * `conversation`), by the author as the trail names authors. Ids and codes
 * only. Answers the event's id and instant.
 */
export async function insertConversationEvent(
  db: DbOrTx,
  event: {
    organizationId: string;
    conversationId: string;
    action: string;
    author: AuditAuthor;
    after: Record<string, unknown>;
    /** When it happened, for one recorded after the fact. Default: now. */
    at?: Date;
  },
): Promise<{ id: string; at: Date }> {
  const row = toAuditRow(
    {
      organizationId: event.organizationId,
      entityType: "conversation",
      entityId: event.conversationId,
      action: event.action,
      after: event.after,
    },
    event.author,
  );
  const id = uuidv7();
  const res = await db.execute(
    sql`INSERT INTO audit_events
          (id, organization_id, entity_type, entity_id, action, actor_type, actor_id,
           after_json, created_at)
        VALUES (${id}, ${row.organization_id}, ${row.entity_type}, ${row.entity_id},
                ${row.action}, ${row.actor_type}, ${row.actor_id},
                ${JSON.stringify(row.after_json ?? {})}::jsonb,
                COALESCE(${event.at ? event.at.toISOString() : null}::timestamptz,
                         clock_timestamp()))
        RETURNING (extract(epoch FROM created_at) * 1000)::float8 AS at_ms`,
  );
  return { id, at: new Date(Number((res.rows[0] as Raw)["at_ms"])) };
}

// ---------------------------------------------------------------------------
// The tries at sending a person's message
// ---------------------------------------------------------------------------

/** How a try ended, as the delivery recorded it, and the name it was asked under last. */
export type TryEnd =
  | { kind: "sent"; providerMessageId: string | null; at: Date; name: SendName }
  /** Not confirmed as sent: the gateway's code, never its sentence. */
  | { kind: "not_sent"; code: string; name: SendName };

/** One try at sending a person's message. */
export interface SendTry {
  id: string;
  at: Date;
  /** How long ago it was recorded, by the database's clock. */
  ageMs: number;
  author: PersonAuthor | null;
  clientMessageId: string;
  /** The try it went over, of the same message (`send-names.ts`); null for a first sending. */
  again: string | null;
  /** Null while it runs, and for one whose request died. */
  end: TryEnd | null;
}

function personAuthorOf(row: Raw): PersonAuthor | null {
  const actorId = textOrNull(row["actor_id"]);
  if (actorId === null) return null;
  if (row["actor_type"] === "user") return { kind: "user", userId: actorId };
  const personId = textOrNull(row["partner_person_id"]);
  if (row["actor_type"] === "partner" && personId !== null) {
    return { kind: "partner_person", partnerId: actorId, personId };
  }
  return null;
}

function toSendTry(row: Raw): SendTry {
  const ended = textOrNull(row["end_action"]);
  return {
    id: String(row["id"]),
    at: new Date(Number(row["at_ms"])),
    ageMs: Number(row["age_ms"]),
    author: personAuthorOf(row),
    clientMessageId: String(row["client_message_id"]),
    again: textOrNull(row["again"]),
    end:
      ended === null
        ? null
        : ended === "metaapi.send.success"
          ? {
              kind: "sent",
              providerMessageId: textOrNull(row["provider_message_id"]),
              at: new Date(Number(row["end_ms"])),
              name: textOrNull(row["end_name"]),
            }
          : {
              kind: "not_sent",
              code: textOrNull(row["error_code"]) ?? "UNKNOWN",
              name: textOrNull(row["end_name"]),
            },
  };
}

/** How far back a try still says something: past it, the gateway forgot the message's key. */
const TRIES_KEPT = sql`interval '24 hours'`;

/** The tries of a conversation in the last day, each with its end, the newest first. */
export async function readSendTries(
  db: DbOrTx,
  organizationId: string,
  conversationId: string,
): Promise<SendTry[]> {
  return (await readSendTriesOf(db, organizationId, [conversationId])).get(conversationId) ?? [];
}

/**
 * The same of several conversations of the organization, by conversation; one
 * with no try has no entry. `since` reads back to an instant instead of a day.
 */
export async function readSendTriesOf(
  db: DbOrTx,
  organizationId: string,
  conversationIds: readonly string[],
  since?: Date,
): Promise<Map<string, SendTry[]>> {
  const found = new Map<string, SendTry[]>();
  if (conversationIds.length === 0) return found;
  const from =
    since === undefined ? sql`now() - ${TRIES_KEPT}` : sql`${since.toISOString()}::timestamptz`;
  const res = await db.execute(
    sql`SELECT a.id, a.entity_id AS conversation_id, a.actor_type, a.actor_id::text AS actor_id,
               a.after_json->>'partner_person_id' AS partner_person_id,
               a.after_json->>'client_message_id' AS client_message_id,
               a.after_json->>'again' AS again,
               (extract(epoch FROM a.created_at) * 1000)::float8 AS at_ms,
               (extract(epoch FROM clock_timestamp() - a.created_at) * 1000)::float8 AS age_ms,
               ended.action AS end_action, ended.error_code, ended.provider_message_id,
               ended.end_ms, ended.name AS end_name
          FROM audit_events a
          LEFT JOIN LATERAL (
                 SELECT s.action, s.after_json->>'error_code' AS error_code,
                        s.after_json->>'provider_message_id' AS provider_message_id,
                        s.after_json->>'name' AS name,
                        (extract(epoch FROM s.created_at) * 1000)::float8 AS end_ms
                   FROM audit_events s
                  WHERE s.entity_type = 'metaapi_send' AND s.entity_id = a.id
                    AND s.organization_id = a.organization_id
                  ORDER BY s.created_at DESC
                  LIMIT 1
               ) ended ON TRUE
         WHERE a.organization_id = ${organizationId}
           AND a.entity_type = 'conversation' AND a.entity_id IN (${sql.join(
             conversationIds.map((id) => sql`${id}`),
             sql`, `,
           )})
           AND a.action = ${SEND_ATTEMPTED}
           AND a.created_at > ${from}
         ORDER BY a.created_at DESC, a.id DESC`,
  );
  for (const row of res.rows as Raw[]) {
    const id = String(row["conversation_id"]);
    found.set(id, [...(found.get(id) ?? []), toSendTry(row)]);
  }
  return found;
}

// ---------------------------------------------------------------------------
// The message, once recorded
// ---------------------------------------------------------------------------

/** A person's message as the conversation keeps it. */
export interface RecordedReply {
  id: string;
  at: Date;
  membershipId: string;
}

/**
 * The person's message recorded in the conversation under the name its
 * screen gave it (`client_message_id`); null when none is.
 */
export async function findPersonMessage(
  db: DbOrTx,
  organizationId: string,
  conversationId: string,
  clientMessageId: string,
): Promise<RecordedReply | null> {
  const res = await db.execute(
    sql`SELECT m.id, m.sender_snapshot_json->>'membership_id' AS membership_id,
               (extract(epoch FROM m.message_created_at) * 1000)::float8 AS at_ms
          FROM conversation_pipeline_state cps
          JOIN message_records m ON m.conversation_key = cps.conversation_key
         WHERE cps.conversation_id = ${conversationId}
           AND cps.organization_id = ${organizationId}
           AND m.direction = 'outgoing'
           AND m.sender_snapshot_json->>'actor' = 'person'
           AND m.sender_snapshot_json->>'client_message_id' = ${clientMessageId}
         ORDER BY m.id ASC
         LIMIT 1`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row) return null;
  return {
    id: String(row["id"]),
    at: new Date(Number(row["at_ms"])),
    membershipId: String(row["membership_id"]),
  };
}

/**
 * Which of the names given (`client_message_id`) are of a message recorded in
 * one of these conversations, as `<conversation> <name>`.
 */
export async function recordedNames(
  db: DbOrTx,
  organizationId: string,
  names: ReadonlyMap<string, readonly string[]>,
): Promise<Set<string>> {
  const pairs = [...names].flatMap(([id, of]) => of.map((name) => sql`(${id}::uuid, ${name})`));
  if (pairs.length === 0) return new Set();
  const res = await db.execute(
    sql`SELECT DISTINCT cps.conversation_id, tried.name
          FROM (VALUES ${sql.join(pairs, sql`, `)}) AS tried(conversation_id, name)
          JOIN conversation_pipeline_state cps
            ON cps.conversation_id = tried.conversation_id
           AND cps.organization_id = ${organizationId}
          JOIN message_records m ON m.conversation_key = cps.conversation_key
         WHERE m.direction = 'outgoing'
           AND m.sender_snapshot_json->>'actor' = 'person'
           AND m.sender_snapshot_json->>'client_message_id' = tried.name`,
  );
  return new Set(
    (res.rows as Raw[]).map((row) => `${String(row["conversation_id"])} ${String(row["name"])}`),
  );
}

/** The key the messages of a conversation are kept under; null for one that never had any. */
export async function conversationKeyOf(
  db: DbOrTx,
  organizationId: string,
  conversationId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT conversation_key FROM conversation_pipeline_state
         WHERE conversation_id = ${conversationId} AND organization_id = ${organizationId}
         LIMIT 1`,
  );
  return textOrNull((res.rows[0] as Raw | undefined)?.["conversation_key"]);
}

/**
 * The replies recorded in a conversation the team has whose sending was tried
 * at least `afterSeconds` ago, in the last day, and that the trail does not
 * say were sent. Not one from before the conversation was last given to the
 * AI: who has it since is not decided by an old message.
 */
export async function findLeftReplies(
  afterSeconds: number,
  limit: number,
): Promise<Array<{ organizationId: string; conversationId: string; clientMessageId: string }>> {
  const res = await getDb().execute(
    sql`SELECT DISTINCT a.organization_id, a.entity_id AS conversation_id,
               a.after_json->>'client_message_id' AS name
          FROM conversations c
          JOIN audit_events a
            ON a.entity_type = 'conversation' AND a.entity_id = c.id
           AND a.organization_id = c.organization_id AND a.action = ${SEND_ATTEMPTED}
           AND a.created_at < now() - make_interval(secs => ${afterSeconds}::int)
           AND a.created_at > now() - ${TRIES_KEPT}
          JOIN conversation_pipeline_state cps
            ON cps.conversation_id = c.id AND cps.organization_id = c.organization_id
         WHERE c.status IN ('waiting_human', 'waiting_customer') AND c.current_owner_type <> 'ai'
           AND NOT EXISTS (
                 SELECT 1 FROM audit_events later
                  WHERE later.entity_type = 'conversation' AND later.entity_id = c.id
                    AND ((later.action = ${PERSON_REPLIED}
                          AND later.after_json->>'client_message_id'
                              = a.after_json->>'client_message_id')
                      OR (later.action = ${RETURNED_TO_AI} AND later.created_at > a.created_at)))
           AND EXISTS (
                 SELECT 1 FROM message_records m
                  WHERE m.conversation_key = cps.conversation_key AND m.direction = 'outgoing'
                    AND m.sender_snapshot_json->>'actor' = 'person'
                    AND m.sender_snapshot_json->>'client_message_id'
                        = a.after_json->>'client_message_id')
         LIMIT ${limit}`,
  );
  return (res.rows as Raw[]).map((row) => ({
    organizationId: String(row["organization_id"]),
    conversationId: String(row["conversation_id"]),
    clientMessageId: String(row["name"]),
  }));
}

/** Whether the trail already says that this message was sent. */
export async function replyIsRecorded(
  db: DbOrTx,
  organizationId: string,
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT EXISTS (
               SELECT 1 FROM audit_events a
                WHERE a.organization_id = ${organizationId}
                  AND a.entity_type = 'conversation' AND a.entity_id = ${conversationId}
                  AND a.action = ${PERSON_REPLIED}
                  AND a.after_json->>'message_id' = ${messageId}
             ) AS recorded`,
  );
  return (res.rows[0] as Raw | undefined)?.["recorded"] === true;
}
