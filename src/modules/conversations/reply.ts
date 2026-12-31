/**
 * A message a person of the team writes to a customer, through the business's
 * channel. It reaches a real person's phone. What must hold, whatever happens
 * to a request on the way:
 *
 *  - a message typed once reaches the customer once, or the person is told
 *    that nobody knows;
 *  - nobody writes without having seen the conversation's last message;
 *  - what is recorded is what happened, and by whom.
 *
 * The screen names each text once (`client_message_id`) and sends the same
 * name on every try of it. The name goes to the channel's gateway, inside the
 * conversation's own, and is kept with the message.
 *
 * What the customer may have without the conversation showing it
 * (`in-doubt.ts`), whoever sent it, is something the person has to be told of
 * before anything of theirs leaves: the request names each one they were told
 * of (`unconfirmed_seen`), and one it does not name refuses it. That is so of
 * this very message too. A repeat of it that a machine made names no doubt
 * and sends nothing; a person who was told that the customer may have it, and
 * sends it again, names that doubt, and the message really goes: under a name
 * of that choice at the gateway (`send-names.ts`), once however many times the
 * choice is pressed.
 *
 * The steps, in this order:
 *
 *  1. under the conversation's lock (`open`), in a few milliseconds:
 *     a. a message already recorded under this name is the answer, before
 *        anything else is judged: a retry of a message that arrived would
 *        otherwise be refused as "a message arrived" by that very message;
 *     b. a try at this message that may still be running at the gateway:
 *        nothing is sent, and the person is told that it is not known yet;
 *     c. the conversation is the team's; no other message of it is on its
 *        way; the person saw its last message; the message can go; the
 *        person was told of every message in doubt;
 *     d. the try is recorded, by who asks. It outlives the request;
 *  2. with no lock and no connection held, the message is handed to the
 *     gateway, once: a failure that may have delivered it is not tried again
 *     by the server. The delivery records the message in the conversation as
 *     soon as the gateway accepts it, and how the try ended;
 *  3. under the lock again (`record`): who has the conversation, and what
 *     happened, written together.
 *
 * Where a request may die, and what the next try of the same message finds:
 *
 * | Dies                              | Customer has it  | Next try                                        |
 * |-----------------------------------|------------------|-------------------------------------------------|
 * | before the try is recorded        | no               | starts over                                     |
 * | with the message on its way       | nobody knows     | held until the gateway cannot be running it, then refused until the person is told. Who chooses to send again asks the gateway by the name of before first, which delivers nothing if it knows that it arrived |
 * | taken, the message not recorded   | yes              | the end of the try says so: it is recorded now, and nothing is sent |
 * | taken, step 3 not done            | yes              | the message is found: step 3 is done, and nothing is sent |
 * | after step 3                      | yes              | the message is found and answered               |
 *
 * A request that finds a message sent by an earlier one completes its record
 * in the name of who sent it, never of who asks now. When nobody asks again,
 * since the conversation shows the message, the sweep does it
 * (`completeLeftReplies`).
 *
 * No log line, audit event, error or answer carries a text, a name or a phone.
 */
import { getDb } from "@/db/client.js";
import { unconfirmedEnd } from "@/modules/approvals/decide-policy.js";
import { gatewayTimeoutMs } from "@/modules/approvals/standing.js";
import { insertMessageRecord } from "@/modules/channels/metaapi/repository.js";
import { namesToSendAgain, type SendName } from "@/modules/channels/metaapi/send-names.js";
import { deliverPersonMessage, type DeliveryResult } from "@/modules/executions/seams.js";
import { localDayTime } from "@/shared/business-clock.js";
import { errorForLog } from "@/shared/error-log.js";
import { errors, type AppError } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";

import { clockAt } from "./clock.js";
import { messagesInDoubt } from "./in-doubt.js";
import { requireMembership, takeConversation } from "./owner.js";
import type { PersonAuthor } from "./person-routes.js";
import { requireConversationsMinimum, type ConversationsCaller } from "./policy.js";
import { toConversationMessageSent, type ConversationMessageSent } from "./schemas.js";
import {
  inDoubtForMs,
  namedTries,
  newestRefused,
  newestUnconfirmed,
  secondsOf,
} from "./send-tries.js";
import { readConversationStanding } from "./standing.js";
import { personMessageSender } from "./thread.js";
import { conversationOwner, type ConversationOwner } from "./waiting.js";
import { patiently, requireSeen, type Look } from "./writing.js";
import {
  conversationKeyOf,
  findLeftReplies,
  findPersonMessage,
  insertConversationEvent,
  lockConversation,
  PERSON_REPLIED,
  readSendTries,
  replyIsRecorded,
  SEND_ATTEMPTED,
  type RecordedReply,
  type SendTry,
  type WriteTx,
} from "./writes.repository.js";

export interface PersonMessageInput {
  organizationId: string;
  conversationId: string;
  text: string;
  /** The name the screen gave this text. */
  clientMessageId: string;
  /** The newest message the person had seen. */
  lastSeenMessageId: string;
  /** The messages in doubt the person was told of (`MessageInDoubt.id`). */
  unconfirmedSeen: readonly string[];
  caller: ConversationsCaller;
}

/** A message that is with the customer, and who has its conversation now. */
interface Done {
  message: RecordedReply;
  owner: ConversationOwner;
}

/** What the first step ends with: a message sent before, or a try to make. */
type Opened =
  | { sent: Done }
  | {
      sent?: undefined;
      tried: { id: string; at: Date };
      /** Whether a try before it, at this same message, may have delivered it. */
      unsure: boolean;
      /** The names it goes under at the gateway. */
      names: readonly SendName[];
    };

/** A message a person sent, by the name its screen gave it. */
type MessageName = Pick<
  PersonMessageInput,
  "organizationId" | "conversationId" | "clientMessageId"
>;

/** What a message the gateway took is recorded from, when the conversation does not have it. */
interface Accepted {
  text: string;
  providerMessageId: string;
  at: Date;
  membershipId: string;
}

/**
 * Sends the message and answers what was recorded, without its text. Every
 * refusal is thrown as the error the contract names.
 */
export async function sendPersonMessage(
  input: PersonMessageInput,
): Promise<ConversationMessageSent> {
  const { organizationId, conversationId, clientMessageId, caller } = input;
  requireConversationsMinimum(caller, "write");
  const membershipId = await requireMembership(getDb(), organizationId, caller.author);

  const opened = await patiently(() => getDb().transaction((tx) => open(tx, input, membershipId)));
  if (opened.sent) return answerOf(organizationId, opened.sent);

  const { tried, unsure, names } = opened;
  const startedAt = Date.now();
  const delivery = await deliverPersonMessage({
    organizationId,
    conversationId,
    text: input.text,
    tryId: tried.id,
    clientMessageId,
    membershipId,
    names,
  });
  if (delivery.status !== "sent") {
    throw notSent(delivery, input, { ...tried, ageMs: Date.now() - startedAt, unsure });
  }
  const done = await getDb().transaction((tx) =>
    record(tx, input, {
      author: caller.author,
      triedAt: tried.at,
      accepted: {
        text: input.text,
        providerMessageId: delivery.provider_message_id,
        at: new Date(),
        membershipId,
      },
    }),
  );
  return answerOf(organizationId, done);
}

/** Step 1: under the lock, whether the message is already sent, may be sent, and the try's record. */
async function open(
  tx: WriteTx,
  input: PersonMessageInput,
  membershipId: string,
): Promise<Look<Opened>> {
  const { organizationId, conversationId, clientMessageId, caller } = input;
  const conversation = await lockConversation(tx, organizationId, conversationId);
  const standing =
    conversation &&
    (await readConversationStanding(tx, organizationId, conversationId, new Date()));
  if (!conversation || !standing) throw errors.notFound("Conversation", conversationId);

  const tries = await readSendTries(tx, organizationId, conversationId);
  const own = tries.filter((one) => one.clientMessageId === clientMessageId);

  // a. Sent before, whatever became of the conversation since.
  const before = await sentBefore(tx, input, own, membershipId);
  if (before) return { busy: false, result: { sent: before } };

  // b. This message may still be on its way. One whose try ended without a
  // word is not waited for: nothing more will be heard of it.
  const doubt = longest(own);
  if (doubt.ms > 0) {
    const refusal = unconfirmed(doubt.ms);
    if (doubt.running) return { busy: true, refusal };
    throw refusal;
  }

  // c.
  const { because } = standing.can.reply;
  if (because === "with_ai") throw errors.conversationNotWithPeople(conversationId, "ai");
  // Also an answer of the AI: one that was being sent when the team took the conversation.
  const inDoubt =
    (await messagesInDoubt(tx, organizationId, [conversationId])).get(conversationId) ?? [];
  const others = Math.max(
    longest(tries.filter((one) => one.end === null)).ms,
    ...inDoubt.map((one) => one.onItsWayMs),
  );
  if (others > 0) {
    // The person has to see it before writing, and it cannot be shown yet.
    return {
      busy: true,
      refusal: errors.rateLimited(secondsOf(others), "conversation_writes"),
    };
  }
  await requireSeen(tx, input);
  if (because === "organization_not_active") {
    throw errors.internal("conversations: a reply refused for the business's status");
  }
  if (because !== null) throw errors.messageCannotBeSent(because, conversationId);
  // Under the lock, so that one that fell into doubt after the person's screen
  // was read is asked about too. Last, so that who says yes is not then refused.
  const told = new Set(input.unconfirmedSeen);
  const untold = inDoubt.filter((one) => !told.has(one.id)).length;
  if (untold > 0) throw errors.conversationSendUnconfirmed(conversationId, untold);

  // d.
  const unsure = newestUnconfirmed(own);
  const over = unsure ?? newestRefused(own);
  const tried = await insertConversationEvent(tx, {
    organizationId,
    conversationId,
    action: SEND_ATTEMPTED,
    author: caller.author,
    after: { client_message_id: clientMessageId, ...(over ? { again: over.id } : {}) },
  });
  return {
    busy: false,
    result: {
      tried,
      unsure: unsure !== null,
      names: over ? namesToSendAgain(namedTries(own), over.id) : [null],
    },
  };
}

/** For how long the tries given may still be running, and whether one of them has no end yet. */
function longest(tries: readonly SendTry[]): { ms: number; running: boolean } {
  let ms = 0;
  let running = false;
  for (const one of tries) {
    const left = inDoubtForMs(one, gatewayTimeoutMs());
    if (left <= 0) continue;
    ms = Math.max(ms, left);
    running ||= one.end === null;
  }
  return { ms, running };
}

/** The message sent by an earlier request under this name, with its record completed; null when none was. */
async function sentBefore(
  tx: WriteTx,
  input: PersonMessageInput,
  own: readonly SendTry[],
  membershipId: string,
): Promise<Done | null> {
  const accepted = own.find((one) => one.end?.kind === "sent");
  const kept = await findPersonMessage(
    tx,
    input.organizationId,
    input.conversationId,
    input.clientMessageId,
  );
  if (!accepted && !kept) return null;
  // Who asked for the try that was accepted; the oldest one, when none says so.
  const by = accepted ?? own.at(-1);
  const author = by?.author ?? input.caller.author;
  const end = accepted?.end;
  return record(tx, input, {
    author,
    triedAt: by?.at ?? new Date(),
    accepted:
      end?.kind === "sent" && end.providerMessageId !== null
        ? {
            text: input.text,
            providerMessageId: end.providerMessageId,
            at: end.at,
            membershipId: by?.author
              ? await requireMembership(tx, input.organizationId, by.author)
              : membershipId,
          }
        : null,
  });
}

/**
 * Step 3: the message in the conversation (kept by the delivery, or kept now
 * when that failed), the conversation in its writer's name when nobody had
 * it, and the record of the reply. Done once, however many requests get here.
 */
async function record(
  tx: WriteTx,
  input: MessageName,
  sent: { author: PersonAuthor; triedAt: Date; accepted: Accepted | null },
): Promise<Done> {
  const { organizationId, conversationId, clientMessageId } = input;
  const conversation = await lockConversation(tx, organizationId, conversationId);
  if (!conversation) throw errors.notFound("Conversation", conversationId);

  const find = () => findPersonMessage(tx, organizationId, conversationId, clientMessageId);
  let message = await find();
  if (!message && sent.accepted) {
    const conversationKey = await conversationKeyOf(tx, organizationId, conversationId);
    if (conversationKey !== null) {
      await insertMessageRecord(
        {
          receivedEventId: null,
          conversationKey,
          externalMessageId: sent.accepted.providerMessageId,
          direction: "outgoing",
          contentText: sent.accepted.text,
          messageCreatedAt: sent.accepted.at.toISOString(),
          senderSnapshotJson: personMessageSender(sent.accepted.membershipId, clientMessageId),
        },
        tx,
      );
      message = await find();
    }
  }
  if (!message) throw errors.internal("conversations: a message that was sent was not recorded");

  if (await replyIsRecorded(tx, organizationId, conversationId, message.id)) {
    return { message, owner: conversationOwner(conversation.ownerType) };
  }
  // The staff may have given it to the AI meanwhile: it then stays with the AI.
  const { owner } = await takeConversation(tx, {
    organizationId,
    conversationId,
    author: sent.author,
    membershipId: message.membershipId,
    fromAi: false,
    // Before the message it was taken by, for whoever reads what happened.
    at: sent.triedAt,
  });
  await insertConversationEvent(tx, {
    organizationId,
    conversationId,
    action: PERSON_REPLIED,
    author: sent.author,
    after: { message_id: message.id, client_message_id: clientMessageId },
  });
  return { message, owner };
}

/**
 * How long a reply may stay without its record before whoever sent it is
 * taken as gone: a live request writes it right after the gateway answers.
 */
const LEFT_AFTER_SECONDS = 120;
const LEFT_PER_SWEEP = 100;

/**
 * Completes the replies that reached the customer, are in their conversation
 * and whose step 3 was never done, in the name of who sent each: the
 * conversation shows the message, so nobody would send it again. For the
 * periodic sweep; it sends nothing. One that fails does not stop the others.
 */
export async function completeLeftReplies(): Promise<void> {
  for (const left of await findLeftReplies(LEFT_AFTER_SECONDS, LEFT_PER_SWEEP)) {
    try {
      await getDb().transaction(async (tx) => {
        const own = (await readSendTries(tx, left.organizationId, left.conversationId)).filter(
          (one) => one.clientMessageId === left.clientMessageId,
        );
        // Who asked for the try that was accepted; the oldest one, when none says so.
        const by = own.find((one) => one.end?.kind === "sent") ?? own.at(-1);
        if (!by?.author) return;
        await record(tx, left, { author: by.author, triedAt: by.at, accepted: null });
      });
    } catch (err) {
      logger().error(
        { err: errorForLog(err), conversation_id: left.conversationId },
        "conversations: a reply left without its record could not be completed",
      );
    }
  }
}

/**
 * Nobody knows whether the customer has the message, and the gateway may
 * still be at it for `ms`: the details an answer's unconfirmed sending has.
 */
const unconfirmed = (ms: number): AppError =>
  errors.upstreamUnavailable(undefined, {
    send_unconfirmed: true,
    ...(ms > 0 ? { retry_after_seconds: secondsOf(ms) } : {}),
  });

/** What to tell the person of a message the delivery did not confirm. */
function notSent(
  delivery: Exclude<DeliveryResult, { status: "sent" }>,
  input: PersonMessageInput,
  tried: { id: string; at: Date; ageMs: number; unsure: boolean },
): AppError {
  const { conversationId, organizationId } = input;
  switch (delivery.status) {
    case "failed_retryable_exhausted": {
      // Only the gateway's own rate limit says that nothing left, by this try.
      if (!tried.unsure && !unconfirmedEnd(delivery.error_code).unconfirmed) {
        return errors.upstreamUnavailable();
      }
      const ms = inDoubtForMs(
        { ...tried, end: { kind: "not_sent", code: delivery.error_code } },
        gatewayTimeoutMs(),
      );
      return unconfirmed(ms);
    }
    case "failed_rejected":
      switch (delivery.error_code) {
        case "IDEMPOTENCY_CONFLICT":
          // The gateway delivered this name before, with other words: a
          // changed text needs a name of its own.
          return errors.invalidInput("client_message_id already names another message", {
            field: "client_message_id",
          });
        case "CONFLICT":
        case "NOT_FOUND":
        case "FORBIDDEN":
        case "UNAUTHENTICATED":
          // Of the business's account at the gateway, not of the message.
          return errors.messageCannotBeSent("channel_not_connected", conversationId);
        default:
          return errors.messageRefusedByChannel(conversationId, tried.unsure);
      }
    case "skipped_organization_disabled":
      return errors.organizationDisabled(organizationId);
    case "skipped_empty_text":
      return errors.messageCannotBeSent("empty_text", conversationId);
    case "skipped_missing_recipient":
      return errors.messageCannotBeSent("no_recipient", conversationId);
    case "skipped_missing_tenant":
      return errors.messageCannotBeSent("channel_not_connected", conversationId);
  }
}

/** The answer of the write: what was recorded, on the business's clock, and no text. */
async function answerOf(organizationId: string, done: Done): Promise<ConversationMessageSent> {
  const { timezone } = await clockAt(organizationId, done.message.at);
  return toConversationMessageSent({
    message: {
      id: done.message.id,
      at: done.message.at.toISOString(),
      ...localDayTime(done.message.at, timezone),
    },
    owner: done.owner,
  });
}
