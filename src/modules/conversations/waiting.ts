/**
 * The conversations that wait for a person: who has a conversation, and how
 * many of an organization's are in the team's hands.
 *
 * Who has a conversation is stored as `ai`, `queue` (nobody in particular of
 * the team) or `user` (a person of the team), and answered as `ai`, `queue`
 * or `person`. What keeps the AI quiet in a conversation is its owner, so the
 * owner is what says that a conversation waits for a person: every one that
 * is not the AI's and is not closed.
 *
 * Parameterized SQL; no static `@db` import. Nothing here logs.
 */
import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const CONVERSATION_OWNERS = ["ai", "queue", "person"] as const;
export type ConversationOwner = (typeof CONVERSATION_OWNERS)[number];

/**
 * Who has a conversation, as a route answers it, from the stored owner. An
 * owner this server does not know is not the AI: nobody in particular.
 */
export function conversationOwner(stored: string): ConversationOwner {
  if (stored === "ai") return "ai";
  return stored === "user" ? "person" : "queue";
}

/** How many conversations of the organization wait for a person. */
export async function countWaitingPerson(db: Db | Tx, organizationId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS waiting
          FROM conversations
         WHERE organization_id = ${organizationId}
           AND current_owner_type <> 'ai'
           AND status <> 'closed'`,
  );
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.["waiting"] ?? 0);
}
