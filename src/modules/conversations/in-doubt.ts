/**
 * The messages of a conversation that the customer may have received and that
 * the conversation does not show: what a person of the team wrote, and what
 * the AI answered. One reading, for whoever must not write, or answer, as if
 * nothing had been sent: the read of a conversation, its line in the list, a
 * person's message before it leaves, and the AI's own history.
 *
 * A person's message is one of these from the moment it is on its way until
 * the conversation has it: tried, by a try that delivered it or that ended
 * with nobody knowing, and recorded nowhere. Who wrote it is who tried it
 * first. Its text is not known: it is kept nowhere until the gateway takes
 * it. An answer of the AI is the same (`answers-in-doubt.ts`), also after a
 * person rejected it to answer in its place; its text is known.
 *
 * Each has a name, `id`: its newest try that may have delivered it. It is
 * what a person says to have been told of. When a later try of the same
 * message ends in doubt too, it is another name: that they were not told of.
 *
 * The tries are read back for a day, as the writes read them: past it the
 * gateway forgot the message's name, and nothing more can be learned of it.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import { gatewayTimeoutMs } from "@/modules/approvals/standing.js";

import { readAnswersInDoubt } from "./answers-in-doubt.js";
import type { PersonAuthor } from "./person-routes.js";
import type { ConversationsDbOrTx } from "./repository.js";
import {
  inDoubtForMs,
  mayHaveDelivered,
  messagesThatMayHaveArrived,
  type TimedTry,
} from "./send-tries.js";
import { readSendTriesOf, recordedNames } from "./writes.repository.js";

export interface MessageInDoubt {
  /** Its newest try that may have delivered it. */
  id: string;
  /** Whose words they are: a person's of the team, or the AI's own. */
  from: "person" | "ai";
  /** Who wrote it; null for the AI, and when its record names nobody. */
  author: PersonAuthor | null;
  /** Its text; null for a person's message, for one not known, and when it was not asked for. */
  text: string | null;
  /** When it was first tried. */
  at: Date;
  /** Until when a try at it may still be running at the gateway; null when none can be. */
  runningUntil: Date | null;
  /** For how much longer one that did not end yet may be on its way, in milliseconds; 0 for none. */
  onItsWayMs: number;
}

/** What of its tries is told of a message. */
function timesOf(tries: readonly TimedTry[]): Pick<MessageInDoubt, "runningUntil" | "onItsWayMs"> {
  let until: number | null = null;
  let onItsWayMs = 0;
  for (const one of tries) {
    const left = inDoubtForMs(one, gatewayTimeoutMs());
    if (left <= 0) continue;
    until = Math.max(until ?? 0, one.at.getTime() + one.ageMs + left);
    if (one.end === null) onItsWayMs = Math.max(onItsWayMs, left);
  }
  return { runningUntil: until === null ? null : new Date(until), onItsWayMs };
}

/**
 * Those of each conversation given, the oldest first; one with none has no
 * entry. `since` reads the tries back to an instant instead of a day.
 * `withText` answers the text of an answer of the AI.
 */
export async function messagesInDoubt(
  db: ConversationsDbOrTx,
  organizationId: string,
  conversationIds: readonly string[],
  options: { since?: Date; withText?: boolean } = {},
): Promise<Map<string, MessageInDoubt[]>> {
  const tries = await readSendTriesOf(db, organizationId, conversationIds, options.since);
  const names = new Map([...tries].map(([id, of]) => [id, messagesThatMayHaveArrived(of)]));
  // Asked after the tries: a message recorded between the two is no longer in doubt.
  const recorded = await recordedNames(db, organizationId, names);
  const found = new Map<string, MessageInDoubt[]>();
  const add = (id: string, one: MessageInDoubt) => found.set(id, [...(found.get(id) ?? []), one]);
  for (const [id, of] of names) {
    for (const name of of) {
      if (recorded.has(`${id} ${name}`)) continue;
      const own = tries.get(id)!.filter((one) => one.clientMessageId === name);
      const first = own.at(-1)!;
      add(id, {
        id: own.find(mayHaveDelivered)!.id,
        from: "person",
        author: first.author,
        text: null,
        at: first.at,
        ...timesOf(own),
      });
    }
  }
  for (const answer of await readAnswersInDoubt(db, organizationId, conversationIds, options)) {
    add(answer.conversationId, {
      id: answer.tries[0]!.id,
      from: answer.edited ? "person" : "ai",
      author: answer.author,
      text: answer.text,
      at: answer.firstAt,
      ...timesOf(
        answer.tries.map(({ end, ...one }) => ({
          ...one,
          end:
            end === null
              ? null
              : end.code === null
                ? { kind: "sent" as const }
                : { kind: "not_sent" as const, code: end.code },
        })),
      ),
    });
  }
  for (const messages of found.values()) messages.sort((a, b) => a.at.getTime() - b.at.getTime());
  return found;
}
