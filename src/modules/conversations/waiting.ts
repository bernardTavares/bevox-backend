/**
 * The conversations that wait for a person: who has a conversation, which of
 * an organization's are in the team's hands, and how many they are.
 *
 * Who has a conversation is stored as `ai`, `queue` (nobody in particular of
 * the team) or `user` (a person of the team), and answered as `ai`, `queue`
 * or `person`. What keeps the AI quiet in a conversation is its owner, so the
 * owner is what says that a conversation waits for a person.
 *
 * Which wait (`waitingConversations`) is one rule, for the list, for its
 * count and for the number the approvals show of them: the conversations of
 * the organization whose owner is not the AI, stored with a status of a
 * conversation in the team's hands, and whose customer is the organization's
 * own.
 *
 * **The status is part of the rule so that the count is cheap.** Every writer
 * that takes a conversation from the AI stores `waiting_human` in the same
 * statement as the owner, and every one that gives it back stores `open`; a
 * person's answer may leave it `waiting_customer`. With the status named,
 * the index by organization and status finds the few that wait without
 * walking the organization's conversations, most of which are the AI's and
 * `open`. A writer that left a conversation of the team `open` would hide it
 * from the list: whoever writes an owner writes its status.
 *
 * Parameterized SQL; no static `@db` import. Nothing here logs.
 */
import { sql, type SQL } from "drizzle-orm";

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

/**
 * The conversations of the organization that wait for a person, as the FROM
 * of a statement with its WHERE: `c` is the conversation, `cu` its customer
 * and `cps` its pipeline row, where its messages' key is (none for a
 * conversation that never had a message).
 *
 * The statuses are written in the statement, not sent as parameters, so that
 * the planner sees them when it chooses the index.
 */
export function waitingConversations(organizationId: string): SQL {
  return sql`conversations c
             JOIN customers cu
               ON cu.id = c.customer_id AND cu.organization_id = c.organization_id
             LEFT JOIN conversation_pipeline_state cps
               ON cps.conversation_id = c.id AND cps.organization_id = c.organization_id
            WHERE c.organization_id = ${organizationId}
              AND c.status IN ('waiting_human', 'waiting_customer')
              AND c.current_owner_type <> 'ai'`;
}

/** How many conversations of the organization wait for a person. */
export async function countWaitingPerson(db: Db | Tx, organizationId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS waiting FROM ${waitingConversations(organizationId)}`,
  );
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.["waiting"] ?? 0);
}
