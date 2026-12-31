/**
 * What each member receives of an organization's live events.
 *
 * Every active member connects to the stream (`routes.ts`), and most events
 * carry ids, statuses, counts and times only. One does not:
 * `execution.stream` carries, piece by piece, the text the AI is writing to a
 * customer, which may hold the customer's name or anything said in the
 * conversation. That text is the conversation's: it is sent to the people who
 * attend the business, the role `operator` and above, and to nobody below it.
 * The professional's role, which sees only its own agenda, still learns that
 * an answer is being written, and of which execution.
 *
 * The rule is a list of what is known to carry no text, not a list of what
 * is known to carry some: an event of a type this file does not know reaches
 * a member below `operator` with its name and its time, and none of its
 * data. A new event type is closed until it is listed here.
 *
 * Pure functions: nothing here reads a request, a connection or a clock.
 */
import { type OrganizationRole, roleAtLeast } from "@/shared/organization-roles.js";

/** The least role that is sent the text of a conversation. */
export const CONVERSATION_TEXT_MINIMUM: OrganizationRole = "operator";

/** The events whose data is ids, statuses, counts and times: sent whole to every member. */
const WITHOUT_TEXT: ReadonlySet<string> = new Set([
  "execution.updated",
  "execution.traces",
  "waitlist.offered",
]);

/**
 * Whether a caller with this role is sent the text of a conversation. A
 * caller with no role in the organization (a partner key, or none) is not.
 */
export function readsConversationText(role: OrganizationRole | "partner" | undefined): boolean {
  return role !== undefined && role !== "partner" && roleAtLeast(role, CONVERSATION_TEXT_MINIMUM);
}

/**
 * An event as a member that does not read conversation text gets it, or null
 * when nothing of it may be sent. `message` is what was published: the JSON
 * of `{ type, data, ts }`.
 */
export function withoutConversationText(message: string): string | null {
  let event: unknown;
  try {
    event = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null || Array.isArray(event)) return null;
  const { type, data, ts } = event as { type?: unknown; data?: unknown; ts?: unknown };
  if (typeof type !== "string") return null;
  if (WITHOUT_TEXT.has(type)) return message;

  const kept: Record<string, unknown> = {};
  if (type === "execution.stream" && typeof data === "object" && data !== null) {
    // Which execution, and how far it got: never the piece of text itself.
    const { execution_id: executionId, index } = data as Record<string, unknown>;
    if (typeof executionId === "string") kept["execution_id"] = executionId;
    if (typeof index === "number") kept["index"] = index;
  }
  return JSON.stringify({ type, data: kept, ts });
}
