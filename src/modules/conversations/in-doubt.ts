/**
 * The messages a person of the team wrote that the customer may have received
 * and that their conversation does not show. One reading, for whoever must
 * not write, or answer, as if nothing had been sent: the read of a
 * conversation, its line in the list, and the AI's own history.
 *
 * A message is one of these from the moment it is on its way until the
 * conversation has it: tried, by a try that delivered it or that ended with
 * nobody knowing, and recorded nowhere. Who wrote it is who tried it first.
 * Its text is not known: it is kept nowhere until the gateway takes it.
 *
 * The tries are read back for a day, as the writes read them: past it the
 * gateway forgot the message's name, and nothing more can be learned of it.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import { gatewayTimeoutMs } from "@/modules/approvals/standing.js";

import type { PersonAuthor } from "./person-routes.js";
import type { ConversationsDbOrTx } from "./repository.js";
import { inDoubtForMs, messagesThatMayHaveArrived } from "./send-tries.js";
import { readSendTriesOf, recordedNames } from "./writes.repository.js";

export interface MessageInDoubt {
  /** Who wrote it; null when its record names nobody. */
  author: PersonAuthor | null;
  /** When it was first tried. */
  at: Date;
  /** Until when a try at it may still be running at the gateway; null when none can be. */
  runningUntil: Date | null;
}

/**
 * Those of each conversation given, the oldest first; one with none has no
 * entry. `since` reads the tries back to an instant instead of a day.
 */
export async function messagesInDoubt(
  db: ConversationsDbOrTx,
  organizationId: string,
  conversationIds: readonly string[],
  since?: Date,
): Promise<Map<string, MessageInDoubt[]>> {
  const tries = await readSendTriesOf(db, organizationId, conversationIds, since);
  const names = new Map([...tries].map(([id, of]) => [id, messagesThatMayHaveArrived(of)]));
  // Asked after the tries: a message recorded between the two is no longer in doubt.
  const recorded = await recordedNames(db, organizationId, names);
  const found = new Map<string, MessageInDoubt[]>();
  for (const [id, of] of names) {
    const messages = of
      .filter((name) => !recorded.has(`${id} ${name}`))
      .map((name): MessageInDoubt => {
        const own = tries.get(id)!.filter((one) => one.clientMessageId === name);
        const first = own.at(-1)!;
        const until = own.flatMap((one) => {
          const left = inDoubtForMs(one, gatewayTimeoutMs());
          return left > 0 ? [one.at.getTime() + one.ageMs + left] : [];
        });
        return {
          author: first.author,
          at: first.at,
          runningUntil: until.length > 0 ? new Date(Math.max(...until)) : null,
        };
      })
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    if (messages.length > 0) found.set(id, messages);
  }
  return found;
}
