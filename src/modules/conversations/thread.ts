/**
 * The reader of a conversation: its messages as a person of the business
 * reads them, for both areas that show one (an answer that waits for
 * approval, and a conversation that waits for a person).
 *
 * What a message is. A row of `message_records`, found by the conversation's
 * key. The key is read from the conversation's own pipeline row, by the
 * conversation's id AND its organization: a conversation of another
 * organization has no key here, and so no message.
 *
 *  - who spoke (`messageFrom`): the customer wrote every incoming message; an
 *    outgoing one is the AI's, unless its sender says a person of the team
 *    wrote it (`personSender`), and then it carries that person's membership.
 *    An answer a person edited is that person's (`editedAnswerSender`); one
 *    stored before its sender said so is told by the audit trail
 *    (`editOfAnswer`). One approved as it was stays the AI's;
 *  - the text: the message's own, or the caption of its media;
 *  - the media: its kind only (`mediaKind`). The media itself, its key and its
 *    file name never leave the database;
 *  - `at`: when the customer sent it, as the channel stamped it, or when the
 *    server recorded it when the channel gave no time.
 *
 * The order is the one the server recorded the messages in: the time inside
 * each row's UUIDv7. It is the order a decision is judged by ("did the
 * customer write after what the person saw"), so the last message a screen
 * shows is the newest one by the same measure. The channel stamps a message
 * in whole seconds, and its stamp would sort two messages of one second the
 * wrong way round.
 *
 * A page is the newest `limit` messages, or the ones before a message
 * (`before`), answered the oldest first.
 *
 * What a person had seen (`recordedAfter`): a write carries the last message
 * its screen showed, and whoever judges the write counts what was recorded
 * after that message, by this same order.
 *
 * A person's name is the first name of the member who wrote, read from the
 * membership inside the organization. The member of a deleted account has
 * none.
 *
 * Whether a message is the reader's own (`by_me`) is told from the membership
 * kept with it and the reader's. It is answered as yes or no: a membership's
 * id never leaves.
 *
 * What is read here is what a customer wrote: nothing of it is logged, and
 * no error carries it. Parameterized SQL; no static `@db` import.
 */
import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { localDayTime } from "@/shared/business-clock.js";
import { uuidv7Timestamp } from "@/shared/uuid.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ThreadDbOrTx = Db | Tx;

/** How many messages a page of a conversation has. */
export const THREAD_PAGE_SIZE = 50;

export const MESSAGE_FROM = ["customer", "ai", "person"] as const;
export type MessageFrom = (typeof MESSAGE_FROM)[number];

export const MESSAGE_MEDIA = ["image", "audio", "document", "video", "sticker"] as const;
export type MessageMedia = (typeof MESSAGE_MEDIA)[number];

/** The name a deleted account's person is kept under: no name to show. */
const DELETED_ACCOUNT_NAME = "account_deleted";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// The rules of one message, without a database
// ---------------------------------------------------------------------------

/**
 * What the sender of a message written by a person of the team is stored as:
 * the membership, never the name. This reader recognizes such a message by
 * it.
 */
export function personSender(membershipId: string): { actor: "person"; membership_id: string } {
  return { actor: "person", membership_id: membershipId };
}

/**
 * The sender a person's message is recorded with: who wrote it, and the name
 * the screen gave the text (`client_message_id`), by which a retry of the
 * same message finds it. Whoever records such a message writes this and
 * nothing else.
 */
export function personMessageSender(
  membershipId: string,
  clientMessageId: string,
): ReturnType<typeof personSender> & { client_message_id: string } {
  return { ...personSender(membershipId), client_message_id: clientMessageId };
}

/**
 * The sender of an answer of the AI that a person edited: that person, since
 * the words are theirs, and the execution the answer is of, by which the
 * proof that it was sent is found.
 */
export function editedAnswerSender(
  membershipId: string,
  executionId: string,
): ReturnType<typeof personSender> & { execution_id: string } {
  return { ...personSender(membershipId), execution_id: executionId };
}

/**
 * Who spoke, from the message's direction, what its sender says and, for an
 * answer stored as the AI's, whether the trail says a person edited it. An
 * edit whose author nobody recorded is a person's with no name.
 */
export function messageFrom(
  direction: string,
  actor: string | null,
  membershipId: string | null,
  edited = false,
): { from: MessageFrom; membershipId: string | null } {
  if (direction !== "outgoing") return { from: "customer", membershipId: null };
  const known = membershipId !== null && UUID.test(membershipId) ? membershipId : null;
  if (edited || (actor === "person" && known !== null)) {
    return { from: "person", membershipId: known };
  }
  return { from: "ai", membershipId: null };
}

/**
 * The kind of a media, from its type as the channel declared it. A sticker
 * arrives as a WebP image; what is neither image, audio nor video is a
 * document.
 */
export function mediaKind(mimeType: string | null): MessageMedia {
  const type = (mimeType ?? "").trim().toLowerCase();
  if (type === "image/webp") return "sticker";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  return "document";
}

/** The first name of a member, as a conversation shows who wrote; null when there is none. */
export function firstName(name: string | null): string | null {
  if (name === null || name === DELETED_ACCOUNT_NAME) return null;
  const first = name.trim().split(/\s+/)[0] ?? "";
  return first.length > 0 ? first : null;
}

/** A text with something in it, or null. */
const filled = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * What the audit trail says of an answer stored as the AI's: a row, to be
 * joined LATERAL, when a person edited it before it was sent (`edited`, and
 * the `membership_id` of who did, null when the trail names nobody); none
 * otherwise. For the answers sent before the sender of an edited one was the
 * person: a later one says it itself, and nothing is looked up.
 *
 * The execution's id is compared as an id, so that the trail's index by
 * entity finds the event. Join it to the rows of a page, never to a whole
 * conversation.
 */
export const editOfAnswer = (of: { organization: SQL; actor: SQL; executionId: SQL }): SQL =>
  sql`(SELECT TRUE AS edited,
              CASE event.actor_type
                WHEN 'user' THEN event.actor_id::text
                WHEN 'partner' THEN (SELECT pp.membership_id::text
                                       FROM partner_people pp
                                      WHERE pp.id = (event.after_json->>'partner_person_id')::uuid
                                        AND pp.partner_id = event.actor_id
                                        AND pp.organization_id = event.organization_id)
              END AS membership_id
         FROM audit_events event
        WHERE event.entity_type = 'execution'
          AND event.entity_id = CASE WHEN ${of.actor} = 'ai'
                                      AND ${of.executionId} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                                     THEN (${of.executionId})::uuid END
          AND event.organization_id = ${of.organization}
          AND event.action = 'execution.edited'
        ORDER BY event.created_at DESC, event.id DESC
        LIMIT 1)`;

/** One message of a conversation, as read. */
export interface ThreadMessage {
  id: string;
  from: MessageFrom;
  /** For `person`, the membership that wrote; null otherwise. */
  membershipId: string | null;
  text: string | null;
  media: MessageMedia | null;
  /** When it was sent, as the channel stamped it; the recorded time without a stamp. */
  at: Date;
  /** When the server recorded it: the time inside its id. */
  recordedAt: Date;
}

export interface Thread {
  /** The oldest first. */
  messages: ThreadMessage[];
  /** Whether the conversation has messages older than these. */
  hasMore: boolean;
  /** The first name of each member that wrote one of these messages; null for none to show. */
  personNames: ReadonlyMap<string, string | null>;
}

export interface ThreadQuery {
  organizationId: string;
  conversationId: string;
  /** How many messages, at most. Default `THREAD_PAGE_SIZE`. */
  limit?: number;
  /** Only the messages recorded before this one. */
  before?: string;
}

type Raw = Record<string, unknown>;

const msOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

function toMessage(raw: Raw): ThreadMessage {
  const id = String(raw["id"]);
  const recordedAt = new Date(uuidv7Timestamp(id));
  const stamped = msOrNull(raw["created_ms"]);
  const who = messageFrom(
    String(raw["direction"]),
    typeof raw["actor"] === "string" ? raw["actor"] : null,
    typeof raw["membership_id"] === "string" ? raw["membership_id"] : null,
    raw["edited"] === true,
  );
  const hasMedia = raw["has_media"] === true;
  return {
    id,
    from: who.from,
    membershipId: who.membershipId,
    text: filled(raw["content_text"]) ?? (hasMedia ? filled(raw["media_caption"]) : null),
    media: hasMedia
      ? mediaKind(typeof raw["media_mime"] === "string" ? raw["media_mime"] : null)
      : null,
    at: stamped === null ? recordedAt : new Date(stamped),
    recordedAt,
  };
}

/**
 * The first names of the members given, inside the organization: a member of
 * another organization, or an id that is no member, has no entry.
 */
export async function readPersonNames(
  db: ThreadDbOrTx,
  organizationId: string,
  membershipIds: readonly string[],
): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>();
  if (membershipIds.length === 0) return names;
  const res = await db.execute(
    sql`SELECT mb.id, p.name, (p.deleted_at IS NOT NULL) AS deleted
          FROM memberships mb
          JOIN people p ON p.id = mb.person_id
         WHERE mb.organization_id = ${organizationId}
           AND mb.id IN (${sql.join(
             membershipIds.map((id) => sql`${id}`),
             sql`, `,
           )})`,
  );
  for (const row of res.rows as Raw[]) {
    names.set(
      String(row["id"]),
      row["deleted"] === true
        ? null
        : firstName(typeof row["name"] === "string" ? row["name"] : null),
    );
  }
  return names;
}

/**
 * A page of a conversation of the organization, the oldest message first. A
 * conversation that is another organization's, or that does not exist, reads
 * as one with no message.
 */
export async function readThread(db: ThreadDbOrTx, query: ThreadQuery): Promise<Thread> {
  const limit = query.limit ?? THREAD_PAGE_SIZE;
  const before = query.before === undefined ? sql`` : sql`AND m.id < ${query.before}`;
  // One more than asked says whether older messages exist.
  const res = await db.execute(
    sql`WITH page AS MATERIALIZED (
          SELECT m.id, m.direction, m.content_text,
                 floor(extract(epoch FROM m.message_created_at) * 1000)::float8 AS created_ms,
                 m.sender_snapshot_json->>'actor' AS actor,
                 m.sender_snapshot_json->>'membership_id' AS membership_id,
                 m.sender_snapshot_json->>'execution_id' AS execution_id,
                 (m.media_json->0 IS NOT NULL) AS has_media,
                 m.media_json->0->>'mime_type' AS media_mime,
                 m.media_json->0->>'caption' AS media_caption
            FROM conversations c
            JOIN conversation_pipeline_state cps
              ON cps.conversation_id = c.id AND cps.organization_id = c.organization_id
            JOIN message_records m ON m.conversation_key = cps.conversation_key
           WHERE c.id = ${query.conversationId} AND c.organization_id = ${query.organizationId}
             ${before}
           ORDER BY m.id DESC
           LIMIT ${limit + 1}
        )
        SELECT page.id, page.direction, page.content_text, page.created_ms, page.actor,
               COALESCE(page.membership_id, edit.membership_id) AS membership_id, edit.edited,
               page.has_media, page.media_mime, page.media_caption
          FROM page
          LEFT JOIN LATERAL ${editOfAnswer({
            organization: sql`${query.organizationId}`,
            actor: sql`page.actor`,
            executionId: sql`page.execution_id`,
          })} edit ON page.direction = 'outgoing'
         ORDER BY page.id DESC`,
  );
  const newestFirst = (res.rows as Raw[]).map(toMessage);
  const hasMore = newestFirst.length > limit;
  const messages = newestFirst.slice(0, limit).reverse();
  const writers = [
    ...new Set(messages.flatMap((message) => (message.membershipId ? [message.membershipId] : []))),
  ];
  return {
    messages,
    hasMore,
    personNames: await readPersonNames(db, query.organizationId, writers),
  };
}

/** The customer's newest message in a conversation. */
export interface LastCustomerMessage {
  id: string;
  /**
   * When the customer wrote it: the earlier of the channel's stamp and the
   * time the server recorded it, so that a window counted from it never
   * promises more time than the channel gives.
   */
  at: Date;
  /** When the server recorded it. */
  recordedAt: Date;
}

/**
 * The customer's newest message of each conversation given, inside the
 * organization. A conversation with none, or that is not the organization's,
 * has no entry.
 */
export async function lastCustomerMessages(
  db: ThreadDbOrTx,
  organizationId: string,
  conversationIds: readonly string[],
): Promise<Map<string, LastCustomerMessage>> {
  const found = new Map<string, LastCustomerMessage>();
  const ids = [...new Set(conversationIds)];
  if (ids.length === 0) return found;
  const res = await db.execute(
    sql`SELECT cps.conversation_id, newest.id,
               floor(extract(epoch FROM newest.message_created_at) * 1000)::float8 AS created_ms
          FROM conversation_pipeline_state cps
          JOIN LATERAL (
                 SELECT m.id, m.message_created_at
                   FROM message_records m
                  WHERE m.conversation_key = cps.conversation_key
                    AND m.direction = 'incoming'
                  ORDER BY m.id DESC
                  LIMIT 1
               ) newest ON TRUE
         WHERE cps.organization_id = ${organizationId}
           AND cps.conversation_id IN (${sql.join(
             ids.map((id) => sql`${id}`),
             sql`, `,
           )})`,
  );
  for (const row of res.rows as Raw[]) {
    const id = String(row["id"]);
    const recorded = uuidv7Timestamp(id);
    const stamped = msOrNull(row["created_ms"]);
    found.set(String(row["conversation_id"]), {
      id,
      at: new Date(stamped === null ? recorded : Math.min(stamped, recorded)),
      recordedAt: new Date(recorded),
    });
  }
  return found;
}

/** What the server recorded in a conversation after one of its messages. */
export interface RecordedAfter {
  /** Whether the message is one of this conversation of the organization. */
  known: boolean;
  /** How many messages of the customer were recorded after it. */
  fromCustomer: number;
  /** How many messages of anybody were recorded after it. */
  fromAnyone: number;
}

/**
 * What was recorded after a message of a conversation, by the same order the
 * reader shows the messages in: the last message a screen showed is the
 * newest one exactly when nothing is counted here. For whoever judges a
 * write by what the person had seen. A message of another conversation, or
 * a conversation of another organization, is not known.
 */
export async function recordedAfter(
  db: ThreadDbOrTx,
  query: { organizationId: string; conversationId: string; messageId: string },
): Promise<RecordedAfter> {
  const res = await db.execute(
    sql`SELECT EXISTS (SELECT 1 FROM message_records seen
                        WHERE seen.conversation_key = cps.conversation_key
                          AND seen.id = ${query.messageId}) AS known,
               (SELECT count(*)::int FROM message_records m
                 WHERE m.conversation_key = cps.conversation_key
                   AND m.id > ${query.messageId} AND m.direction = 'incoming') AS from_customer,
               (SELECT count(*)::int FROM message_records m
                 WHERE m.conversation_key = cps.conversation_key
                   AND m.id > ${query.messageId}) AS from_anyone
          FROM conversation_pipeline_state cps
          JOIN conversations c
            ON c.id = cps.conversation_id AND c.organization_id = cps.organization_id
         WHERE cps.conversation_id = ${query.conversationId}
           AND cps.organization_id = ${query.organizationId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  if (!row || row["known"] !== true) return { known: false, fromCustomer: 0, fromAnyone: 0 };
  return {
    known: true,
    fromCustomer: Number(row["from_customer"] ?? 0),
    fromAnyone: Number(row["from_anyone"] ?? 0),
  };
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** A message as a route answers it. */
export interface ConversationMessageView {
  id: string;
  from: MessageFrom;
  person_name: string | null;
  by_me: boolean;
  text: string | null;
  media: MessageMedia | null;
  at: string;
  day: string;
  time: string;
}

/**
 * Field by field: nothing of a message leaves but what is named here.
 * `reader` is the membership of whoever reads; null for one that has none.
 */
export function toConversationMessage(
  message: ThreadMessage,
  timezone: string,
  personNames: ReadonlyMap<string, string | null>,
  reader: string | null,
): ConversationMessageView {
  const local = localDayTime(message.at, timezone);
  return {
    id: message.id,
    from: message.from,
    person_name:
      message.from === "person" && message.membershipId !== null
        ? (personNames.get(message.membershipId) ?? null)
        : null,
    by_me: message.from === "person" && reader !== null && message.membershipId === reader,
    text: message.text,
    media: message.media,
    at: message.at.toISOString(),
    day: local.day,
    time: local.time,
  };
}
