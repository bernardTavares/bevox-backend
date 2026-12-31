/**
 * What the conversations that wait for a person read from the database: the
 * list of those that wait, its count, one conversation, what happened to it,
 * and the answer of the AI that waits in it.
 *
 * Every read is by the organization, and a conversation's customer is joined
 * by the same organization: a conversation whose customer is another
 * organization's is not read at all.
 *
 * **The count reads only the conversations that wait** (`waitingConversations`,
 * `waiting.ts`): the index by organization and status finds them, and of each
 * one only its newest message is asked whose it is. It is asked by every open
 * screen twice a minute, so it never walks the organization's conversations.
 *
 * **The list reads no text.** Of a message it selects whose it is, who of the
 * team wrote it and when, never what it says and never the customer's contact
 * as the channel sent it. Of why a conversation left the AI it selects the
 * recorded action and whether the recorded reason is one of three fixed codes
 * of the server's own: the reason itself, which may be the AI's own words,
 * never leaves the database. Of a phone only its last four digits do
 * (`phoneTail`), and the phone is the number a message goes to
 * (`recipientPhone`, `recipient.ts`). What is not selected cannot leak from a
 * line.
 *
 * The list is ordered in the database and only its page leaves it: first the
 * conversations whose newest message is the customer's, the one that waits
 * longest first; then the others, the one answered longest ago first.
 *
 * Instants leave the database as milliseconds since the epoch, so that no
 * read depends on how the driver spells a timestamp. When the server recorded
 * a message is the time inside its UUIDv7, read here in the database's own
 * words (`recordedMs`) and by the reader of a conversation in the server's
 * (`uuidv7Timestamp`): the two say the same.
 *
 * Parameterized SQL; no static `@db` import. Nothing here logs, and no error
 * of this file carries a value read.
 */
import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { phoneTail } from "@/modules/customers/repository.js";

import type { PersonAuthor } from "./person-routes.js";
import {
  DELIVERY_FAILED_REASON,
  DELIVERY_UNCONFIRMED_REASON,
  LEFT_OR_RETURNED_ACTIONS,
  OWNER_CHANGE_ACTIONS,
  SENSITIVE_TOPIC_REASON,
  type OwnerChange,
} from "./policy.js";
import { ownChannel, primaryChannelPhones, recipientPhone } from "./recipient.js";
import { editOfAnswer } from "./thread.js";
import { waitingConversations } from "./waiting.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ConversationsDbOrTx = Db | Tx;

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const dateOrNull = (value: unknown): Date | null =>
  value === null || value === undefined ? null : new Date(Number(value));

/** An instant as milliseconds since the epoch. */
const ms = (column: SQL): SQL => sql`floor(extract(epoch FROM ${column}) * 1000)::float8`;

/** When the server recorded a row, in milliseconds: the time inside its UUIDv7. */
const recordedMs = (id: SQL): SQL =>
  sql`('x' || substr(replace(${id}::text, '-', ''), 1, 12))::bit(48)::bigint::float8`;

/** A list of texts as the values of an `IN (...)`. */
const anyOf = (values: readonly string[]): SQL =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/**
 * The number a message of the conversation goes to, in a statement that joins
 * the conversation's own channel as `own`, its customers' primary channels as
 * `main` and the customer as `cu`.
 */
const RECIPIENT = recipientPhone({
  own: sql`own.phone_number`,
  primary: sql`main.phone_number`,
  card: sql`cu.primary_phone`,
});

/**
 * What a recorded change of who has a conversation says, without its reason:
 * the action, and whether the reason is one of the three fixed codes. `event`
 * is the alias of `audit_events`.
 */
const changeColumns = (event: SQL): SQL =>
  sql`${event}.action,
      (${event}.after_json->>'reason' = ${SENSITIVE_TOPIC_REASON}) IS TRUE AS sensitive,
      (${event}.after_json->>'reason' = ${DELIVERY_FAILED_REASON}) IS TRUE AS delivery_failed,
      (${event}.after_json->>'reason' = ${DELIVERY_UNCONFIRMED_REASON}) IS TRUE
        AS delivery_unconfirmed`;

function toOwnerChange(raw: Raw): OwnerChange {
  return {
    action: String(raw["action"]),
    sensitive: raw["sensitive"] === true,
    deliveryFailed: raw["delivery_failed"] === true,
    deliveryUnconfirmed: raw["delivery_unconfirmed"] === true,
  };
}

// ---------------------------------------------------------------------------
// The count
// ---------------------------------------------------------------------------

/**
 * The statement of the count: how many conversations wait for a person, and
 * of how many the newest message is the customer's. Given apart from its
 * execution so that what it reads can be asked of the database itself.
 */
export function waitingCountStatement(organizationId: string): SQL {
  return sql`SELECT count(*)::int AS waiting_person,
                    (count(*) FILTER (WHERE last.direction = 'incoming'))::int AS needs_reply
               FROM (SELECT c.id, cps.conversation_key
                       FROM ${waitingConversations(organizationId)}) w
               LEFT JOIN LATERAL (
                      SELECT m.direction
                        FROM message_records m
                       WHERE m.conversation_key = w.conversation_key
                       ORDER BY m.id DESC
                       LIMIT 1
                    ) last ON TRUE`;
}

/** How many conversations wait for a person, and how many of them need a reply. */
export async function countWaiting(
  db: ConversationsDbOrTx,
  organizationId: string,
): Promise<{ waitingPerson: number; needsReply: number }> {
  const res = await db.execute(waitingCountStatement(organizationId));
  const row = (res.rows[0] as Raw | undefined) ?? {};
  return {
    waitingPerson: Number(row["waiting_person"] ?? 0),
    needsReply: Number(row["needs_reply"] ?? 0),
  };
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/** One conversation that waits, as a line of the list reads it. */
export interface WaitingConversationRow {
  id: string;
  customer_id: string;
  customer_name: string;
  phone_tail: string | null;
  /** The stored provider of the conversation's channel; null without a channel. */
  channel_provider: string | null;
  /** Whether the conversation's newest message is the customer's. */
  needs_reply: boolean;
  /** Of the newest message: its direction, and what its sender says of who wrote it. */
  last_direction: string | null;
  last_actor: string | null;
  last_membership_id: string | null;
  /** Whether it is an answer of the AI the trail says a person edited. */
  last_edited: boolean;
  /** When the newest message was sent: the channel's stamp, or the recorded time without one. */
  last_at: Date | null;
  /** Since when the customer waits: its oldest message nobody answered. Null unless it waits. */
  waiting_since: Date | null;
  /** The newest record of the conversation leaving the AI or going back to it; null without one. */
  left: OwnerChange | null;
}

function toWaitingRow(raw: Raw): WaitingConversationRow {
  return {
    id: String(raw["id"]),
    customer_id: String(raw["customer_id"]),
    customer_name: String(raw["customer_name"]),
    phone_tail: textOrNull(raw["phone_tail"]),
    channel_provider: textOrNull(raw["channel_provider"]),
    needs_reply: raw["needs_reply"] === true,
    last_direction: textOrNull(raw["last_direction"]),
    last_actor: textOrNull(raw["last_actor"]),
    last_membership_id: textOrNull(raw["last_membership_id"]),
    last_edited: raw["last_edited"] === true,
    last_at: dateOrNull(raw["last_at_ms"]),
    waiting_since: dateOrNull(raw["waiting_ms"]),
    left: typeof raw["action"] === "string" ? toOwnerChange(raw) : null,
  };
}

/**
 * The statement of a page of the list. Three steps inside it: the
 * conversations that wait; of each one, whose its newest message is and since
 * when the customer waits; and then, for the page alone, its customers, their
 * phones and why each left the AI.
 *
 * Since when the customer waits is its oldest message after the newest one
 * that is not its own, counted from the earlier of the channel's stamp and
 * the time the server recorded it, so that nobody is shown as waiting since
 * an instant that has not come.
 */
export function waitingPageStatement(organizationId: string, page: number, perPage: number): SQL {
  const offset = (page - 1) * perPage;
  return sql`WITH waiting AS MATERIALIZED (
               SELECT c.id, c.customer_id, c.channel_connection_id, c.customer_channel_id,
                      c.updated_at, cps.conversation_key
                 FROM ${waitingConversations(organizationId)}
             ),
             ends AS MATERIALIZED (
               SELECT w.id, w.customer_id, w.channel_connection_id, w.customer_channel_id,
                      COALESCE(last.direction = 'incoming', FALSE) AS needs_reply,
                      last.direction AS last_direction, last.actor AS last_actor,
                      last.membership_id AS last_membership_id,
                      last.execution_id AS last_execution_id, last.at_ms AS last_at_ms,
                      unanswered.since_ms AS waiting_ms,
                      COALESCE(unanswered.since_ms, last.at_ms, ${ms(sql`w.updated_at`)}) AS order_ms
                 FROM waiting w
                 LEFT JOIN LATERAL (
                        SELECT m.direction,
                               m.sender_snapshot_json->>'actor' AS actor,
                               m.sender_snapshot_json->>'membership_id' AS membership_id,
                               m.sender_snapshot_json->>'execution_id' AS execution_id,
                               COALESCE(${ms(sql`m.message_created_at`)}, ${recordedMs(sql`m.id`)})
                                 AS at_ms
                          FROM message_records m
                         WHERE m.conversation_key = w.conversation_key
                         ORDER BY m.id DESC
                         LIMIT 1
                      ) last ON TRUE
                 LEFT JOIN LATERAL (
                        SELECT LEAST(${ms(sql`m.message_created_at`)}, ${recordedMs(sql`m.id`)})
                                 AS since_ms
                          FROM message_records m
                         WHERE m.conversation_key = w.conversation_key
                           AND m.direction = 'incoming'
                           AND m.id > COALESCE(
                                 (SELECT answer.id
                                    FROM message_records answer
                                   WHERE answer.conversation_key = w.conversation_key
                                     AND answer.direction <> 'incoming'
                                   ORDER BY answer.id DESC
                                   LIMIT 1),
                                 '00000000-0000-0000-0000-000000000000'::uuid)
                         ORDER BY m.id ASC
                         LIMIT 1
                      ) unanswered ON last.direction = 'incoming'
             ),
             page AS MATERIALIZED (
               SELECT * FROM ends
                ORDER BY needs_reply DESC, order_ms ASC, id ASC
                LIMIT ${perPage} OFFSET ${offset}
             )
             SELECT page.id, page.needs_reply, page.last_direction, page.last_actor,
                    COALESCE(page.last_membership_id, edit.membership_id) AS last_membership_id,
                    edit.edited AS last_edited, page.last_at_ms, page.waiting_ms,
                    cu.id AS customer_id, cu.full_name AS customer_name,
                    ${phoneTail(RECIPIENT)} AS phone_tail,
                    cc.provider AS channel_provider,
                    left_ai.action, left_ai.sensitive, left_ai.delivery_failed,
                    left_ai.delivery_unconfirmed
               FROM page
               JOIN customers cu
                 ON cu.id = page.customer_id AND cu.organization_id = ${organizationId}
               LEFT JOIN channel_connections cc
                 ON cc.id = page.channel_connection_id AND cc.organization_id = ${organizationId}
               LEFT JOIN customer_channels own ON ${ownChannel(sql`own`, sql`page`, organizationId)}
               LEFT JOIN (${primaryChannelPhones(
                 organizationId,
                 sql` AND customer_id IN (SELECT customer_id FROM page)`,
               )}) main ON main.customer_id = cu.id AND main.provider = cc.provider
               LEFT JOIN LATERAL (
                      SELECT ${changeColumns(sql`a`)}
                        FROM audit_events a
                       WHERE a.organization_id = ${organizationId}
                         AND a.entity_type = 'conversation' AND a.entity_id = page.id
                         AND a.action IN (${anyOf(LEFT_OR_RETURNED_ACTIONS)})
                       ORDER BY a.created_at DESC, a.id DESC
                       LIMIT 1
                    ) left_ai ON TRUE
               LEFT JOIN LATERAL ${editOfAnswer({
                 organization: sql`${organizationId}`,
                 actor: sql`page.last_actor`,
                 executionId: sql`page.last_execution_id`,
               })} edit ON TRUE
              ORDER BY page.needs_reply DESC, page.order_ms ASC, page.id ASC`;
}

/** A page of the conversations that wait. A page past the last one is empty. */
export async function listWaiting(
  db: ConversationsDbOrTx,
  organizationId: string,
  page: number,
  perPage: number,
): Promise<WaitingConversationRow[]> {
  const res = await db.execute(waitingPageStatement(organizationId, page, perPage));
  return (res.rows as Raw[]).map(toWaitingRow);
}

// ---------------------------------------------------------------------------
// One conversation
// ---------------------------------------------------------------------------

/** One conversation of the organization, with what says whether a message can go. */
export interface ConversationRow {
  id: string;
  /** The stored owner: `ai`, `queue` or `user`. */
  owner: string;
  /** The membership the conversation is in the name of; null for none. */
  owner_id: string | null;
  customer_id: string;
  customer_name: string;
  phone_tail: string | null;
  /** Whether a message has a number to go to. */
  has_recipient: boolean;
  channel_provider: string | null;
  channel_status: string | null;
  /** Whether the business has an account at the gateway. */
  has_gateway_account: boolean;
  /** The stored status of the organization. */
  organization_status: string;
}

/**
 * One conversation of the organization, by its id; null when it does not
 * exist, is another organization's, or its customer is.
 */
export async function findConversation(
  db: ConversationsDbOrTx,
  organizationId: string,
  id: string,
): Promise<ConversationRow | null> {
  const res = await db.execute(
    sql`SELECT c.id, c.current_owner_type AS owner, c.current_owner_id::text AS owner_id,
               cu.id AS customer_id, cu.full_name AS customer_name,
               ${phoneTail(RECIPIENT)} AS phone_tail,
               (${RECIPIENT} IS NOT NULL) AS has_recipient,
               cc.provider AS channel_provider, cc.status AS channel_status,
               EXISTS (SELECT 1 FROM organization_meta_api_tenant gateway
                        WHERE gateway.organization_id = c.organization_id) AS has_gateway_account,
               o.status AS organization_status
          FROM conversations c
          JOIN customers cu
            ON cu.id = c.customer_id AND cu.organization_id = c.organization_id
          JOIN organizations o ON o.id = c.organization_id
          LEFT JOIN channel_connections cc
            ON cc.id = c.channel_connection_id AND cc.organization_id = c.organization_id
          LEFT JOIN customer_channels own ON ${ownChannel(sql`own`, sql`c`, organizationId)}
          LEFT JOIN (${primaryChannelPhones(
            organizationId,
            sql` AND customer_id IN (SELECT c2.customer_id
                                       FROM conversations c2
                                      WHERE c2.id = ${id}
                                        AND c2.organization_id = ${organizationId})`,
          )}) main ON main.customer_id = cu.id AND main.provider = cc.provider
         WHERE c.organization_id = ${organizationId} AND c.id = ${id}
         LIMIT 1`,
  );
  const raw = res.rows[0] as Raw | undefined;
  if (!raw) return null;
  return {
    id: String(raw["id"]),
    owner: String(raw["owner"]),
    owner_id: textOrNull(raw["owner_id"]),
    customer_id: String(raw["customer_id"]),
    customer_name: String(raw["customer_name"]),
    phone_tail: textOrNull(raw["phone_tail"]),
    has_recipient: raw["has_recipient"] === true,
    channel_provider: textOrNull(raw["channel_provider"]),
    channel_status: textOrNull(raw["channel_status"]),
    has_gateway_account: raw["has_gateway_account"] === true,
    organization_status: String(raw["organization_status"]),
  };
}

/**
 * Whether the id is a conversation of the organization, with a customer of
 * the organization: what `findConversation` would find, asked without reading
 * it.
 */
export async function conversationExists(
  db: ConversationsDbOrTx,
  organizationId: string,
  id: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT EXISTS (
               SELECT 1
                 FROM conversations c
                 JOIN customers cu
                   ON cu.id = c.customer_id AND cu.organization_id = c.organization_id
                WHERE c.organization_id = ${organizationId} AND c.id = ${id}
             ) AS known`,
  );
  return (res.rows[0] as Raw | undefined)?.["known"] === true;
}

/** Whether the id is a message of this conversation of the organization. */
export async function isMessageOf(
  db: ConversationsDbOrTx,
  query: { organizationId: string; conversationId: string; messageId: string },
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT EXISTS (
               SELECT 1
                 FROM conversation_pipeline_state cps
                 JOIN conversations c
                   ON c.id = cps.conversation_id AND c.organization_id = cps.organization_id
                 JOIN message_records m ON m.conversation_key = cps.conversation_key
                WHERE cps.conversation_id = ${query.conversationId}
                  AND cps.organization_id = ${query.organizationId}
                  AND m.id = ${query.messageId}
             ) AS known`,
  );
  return (res.rows[0] as Raw | undefined)?.["known"] === true;
}

/** A recorded change of who has a conversation, and when. */
export interface RecordedOwnerChange extends OwnerChange {
  at: Date;
}

/** How many changes one read answers at most: the newest ones of what was asked. */
export const OWNER_CHANGES_LIMIT = 100;

/**
 * What the audit trail records of a conversation leaving the AI, being taken
 * by a person and going back to the AI, the oldest first: from `from` on
 * (all, when null) and before `until` (to the end, when null). At most
 * `OWNER_CHANGES_LIMIT`, the newest of them.
 */
export async function readOwnerChanges(
  db: ConversationsDbOrTx,
  query: { organizationId: string; conversationId: string; from: Date | null; until: Date | null },
): Promise<RecordedOwnerChange[]> {
  const from =
    query.from === null ? sql`` : sql`AND a.created_at >= ${query.from.toISOString()}::timestamptz`;
  const until =
    query.until === null
      ? sql``
      : sql`AND a.created_at < ${query.until.toISOString()}::timestamptz`;
  const res = await db.execute(
    sql`SELECT ${ms(sql`a.created_at`)} AS at_ms, ${changeColumns(sql`a`)}
          FROM audit_events a
         WHERE a.organization_id = ${query.organizationId}
           AND a.entity_type = 'conversation' AND a.entity_id = ${query.conversationId}
           AND a.action IN (${anyOf(OWNER_CHANGE_ACTIONS)})
           ${from}
           ${until}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ${OWNER_CHANGES_LIMIT}`,
  );
  return (res.rows as Raw[])
    .map((raw) => ({ ...toOwnerChange(raw), at: new Date(Number(raw["at_ms"])) }))
    .reverse();
}

/**
 * The answer of the AI that waits for approval in the conversation, started
 * to wait after `expiredBefore` (one past its limit no longer waits); null
 * when there is none. The newest, should there be more than one.
 */
export async function findPendingApproval(
  db: ConversationsDbOrTx,
  query: { organizationId: string; conversationId: string; expiredBefore: Date },
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT e.id
          FROM executions e
         WHERE e.organization_id = ${query.organizationId}
           AND e.status = 'waiting_approval'
           AND e.completed_at > ${query.expiredBefore.toISOString()}::timestamptz
           AND e.conversation_id = ${query.conversationId}
         ORDER BY e.completed_at DESC, e.id DESC
         LIMIT 1`,
  );
  return textOrNull((res.rows[0] as Raw | undefined)?.["id"]);
}

/**
 * The membership a person writes and reads under: a login's own, or the one a partner's
 * person has in the organization. Null for one that has none.
 */
export async function membershipOf(
  db: Pick<Db, "execute">,
  organizationId: string,
  author: PersonAuthor,
): Promise<string | null> {
  if (author.kind === "user") return author.userId;
  const res = await db.execute(
    sql`SELECT membership_id FROM partner_people
         WHERE id = ${author.personId} AND organization_id = ${organizationId}
           AND partner_id = ${author.partnerId}
         LIMIT 1`,
  );
  return textOrNull((res.rows[0] as Raw | undefined)?.["membership_id"]);
}
