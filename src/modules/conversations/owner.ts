/**
 * Who has a conversation, as a person of the team changes it: taking it, by
 * writing in it or by answering in the AI's place, and giving it back to the
 * AI.
 *
 * Taking (`takeConversation`) puts a conversation in a person's name. One
 * already in a person's name stays there: a colleague may write in it, and
 * whoever wrote first is who has it. It is written in the transaction of what
 * caused it, so that neither is left without the other.
 *
 * Giving back (`returnConversation`) calls nobody. The AI answers the
 * customer's next message, never the ones already there: the last message the
 * person had seen is kept with the record of the return, and the pipeline
 * dispatches nothing for a window whose messages are all from before it
 * (`handleCutoff`, `src/modules/orchestration/cutoff.ts`). A message nobody
 * had seen refuses the return, so none is left with no answer.
 *
 * What may be true of the conversation at that moment:
 *
 *  - an answer of the AI still waits for approval in it: it stays as it is,
 *    can be decided again, and holds the customer's next message until then;
 *  - a person's message is on its way to the customer: the return waits for
 *    it a moment and is then told to come back, so that the AI is not given a
 *    conversation whose last message it cannot read;
 *  - a person's message has no known end: the return is made (waiting would
 *    tell nobody more), and its record says so (`send_unconfirmed`);
 *  - the business is not active: refused, the AI does not answer for it.
 *
 * No log line, audit event, error or answer carries a text, a name or a phone.
 */
import { getDb } from "@/db/client.js";
import { gatewayTimeoutMs } from "@/modules/approvals/standing.js";
import { errors } from "@/shared/errors.js";

import type { PersonAuthor } from "./person-routes.js";
import {
  requireConversationsMinimum,
  RETURNED_TO_AI,
  TAKEN_BY_PERSON,
  type ConversationsCaller,
} from "./policy.js";
import { membershipOf } from "./repository.js";
import { hasUnconfirmed, inDoubtForMs, secondsOf } from "./send-tries.js";
import { readConversationStanding } from "./standing.js";
import { conversationOwner, type ConversationOwner } from "./waiting.js";
import { patiently, requireSeen } from "./writing.js";
import {
  insertConversationEvent,
  lockConversation,
  readSendTries,
  setHeldByAi,
  setHeldByPerson,
  type WriteTx,
} from "./writes.repository.js";

/** The membership a caller writes under. Every person past the guards has one. */
export async function requireMembership(
  db: Parameters<typeof membershipOf>[0],
  organizationId: string,
  author: PersonAuthor,
): Promise<string> {
  const membershipId = await membershipOf(db, organizationId, author);
  if (membershipId === null) throw errors.internal("conversations: a person without a membership");
  return membershipId;
}

/** Who has a conversation after a person asked to have it. */
export interface Taken {
  owner: ConversationOwner;
  /** Whether it is in this person's own name. */
  mine: boolean;
}

/**
 * Puts a conversation in a person's name, inside the caller's transaction:
 * its owner, its status and the record of who took it. One already in a
 * person's name stays there, and with `fromAi` false one the AI has stays
 * with the AI; nothing is recorded then.
 */
export async function takeConversation(
  tx: WriteTx,
  input: {
    organizationId: string;
    conversationId: string;
    author: PersonAuthor;
    membershipId: string;
    /** Whether the conversation may be taken from the AI. */
    fromAi: boolean;
    /** The answer of the AI the person answers in the place of. */
    executionId?: string;
    /** When it was taken, for one recorded after the fact. Default: now. */
    at?: Date;
  },
): Promise<Taken> {
  const { organizationId, conversationId, author, membershipId } = input;
  const conversation = await lockConversation(tx, organizationId, conversationId);
  if (!conversation) throw errors.notFound("Conversation", conversationId);
  const owner = conversationOwner(conversation.ownerType);
  if (owner === "ai" && !input.fromAi) return { owner, mine: false };

  const holder = owner === "person" ? conversation.ownerId : null;
  // Written also when it stays with its holder: the status goes with the owner.
  await setHeldByPerson(tx, conversation, holder ?? membershipId);
  if (holder === null) {
    await insertConversationEvent(tx, {
      organizationId,
      conversationId,
      action: TAKEN_BY_PERSON,
      author,
      after: {
        from: owner,
        ...(input.executionId === undefined ? {} : { execution_id: input.executionId }),
      },
      ...(input.at === undefined ? {} : { at: input.at }),
    });
  }
  return { owner: "person", mine: (holder ?? membershipId) === membershipId };
}

export interface ReturnInput {
  organizationId: string;
  conversationId: string;
  /** The newest message the person had seen. */
  lastSeenMessageId: string;
  caller: ConversationsCaller;
}

/** Gives a conversation back to the AI. Every refusal is thrown as the error the contract names. */
export async function returnConversation(input: ReturnInput): Promise<void> {
  const { organizationId, conversationId, lastSeenMessageId, caller } = input;
  requireConversationsMinimum(caller, "write");
  await patiently(() =>
    getDb().transaction(async (tx) => {
      const conversation = await lockConversation(tx, organizationId, conversationId);
      const standing =
        conversation &&
        (await readConversationStanding(tx, organizationId, conversationId, new Date()));
      if (!conversation || !standing) throw errors.notFound("Conversation", conversationId);

      const { because } = standing.can.return_to_ai;
      if (because === "with_ai") throw errors.conversationNotWithPeople(conversationId, "ai");
      if (because !== null) {
        throw errors.organizationNotActive(organizationId, standing.row.organization_status);
      }

      const tries = await readSendTries(tx, organizationId, conversationId);
      const onItsWay = Math.max(
        0,
        ...tries
          .filter((one) => one.end === null)
          .map((one) => inDoubtForMs(one, gatewayTimeoutMs())),
      );
      if (onItsWay > 0) {
        return {
          busy: true,
          refusal: errors.rateLimited(secondsOf(onItsWay), "conversation_writes"),
        };
      }
      await requireSeen(tx, { organizationId, conversationId, lastSeenMessageId });

      await setHeldByAi(tx, conversation);
      await insertConversationEvent(tx, {
        organizationId,
        conversationId,
        action: RETURNED_TO_AI,
        author: caller.author,
        after: {
          last_seen_message_id: lastSeenMessageId,
          ...(hasUnconfirmed(tries) ? { send_unconfirmed: true } : {}),
        },
      });
      return { busy: false, result: undefined };
    }),
  );
}
