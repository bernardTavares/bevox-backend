/**
 * What is still to be done of a customer's message, kept with its event
 * (`received_events.normalized_payload_json`, under `intake`).
 *
 * The queue moves the work; this says whether it was done. Redis may lose a
 * job, give it up, or run it twice, and a job of a name that Redis no longer
 * remembers is a new job to it. So:
 *
 *  - the message is `owed` from the same transaction that keeps it, and the
 *    sweep queues again what stays so (`queueOwedMessages`);
 *  - it is `taken` from the same transaction that puts it in a window, or
 *    that gives it to the AI, and nothing takes it a second time.
 *
 * An event without a mark has no work (a status), belongs to a message kept
 * with another event, or was kept by a version before the mark.
 */
import { sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/db/client.js";

type Db = ReturnType<typeof getDb>;
/** The database, or the caller's transaction. */
export type IntakeDb = Pick<Db, "execute">;

/** What the intake's job carries. */
export interface IngestionEventJob {
  received_event_id: string;
  conversation_key: string;
  event_type: string;
  organization_id: string;
  external_account_id: string;
}

export interface OwedMark {
  state: "owed";
  organization_id: string;
  external_account_id: string;
}

export interface TakenMark {
  state: "taken";
  conversation_id: string;
  buffer_window_id: string;
  /** Which message of the window it was; 0 for one the AI read before its intake ran. */
  message_count: number;
}

export type IntakeMark = OwedMark | TakenMark;

/** The mark of an event, as a column of a query that has the event at hand. */
export const intakeMarkOf = (event: SQL): SQL => sql`${event}.normalized_payload_json->'intake'`;

/** Writes the mark of an event, or takes it off. */
export async function setIntakeMark(
  eventId: string,
  mark: IntakeMark | null,
  db: IntakeDb,
): Promise<void> {
  const payload = sql`COALESCE(normalized_payload_json, '{}'::jsonb)`;
  await db.execute(
    sql`UPDATE received_events
           SET normalized_payload_json = ${
             mark === null
               ? sql`${payload} - 'intake'`
               : sql`${payload} || ${JSON.stringify({ intake: mark })}::jsonb`
           }
         WHERE id = ${eventId}`,
  );
}

/** One write at a time on a conversation, which may not exist yet. Held to the end of the transaction. */
export async function lockConversationKey(conversationKey: string, tx: IntakeDb): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`conversation_intake|${conversationKey}`}))`,
  );
}
