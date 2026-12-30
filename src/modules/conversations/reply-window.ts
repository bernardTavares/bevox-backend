/**
 * Until when a channel takes a free message to a customer, and whether a
 * message can be sent at all. One place for both areas that send: an answer
 * the AI prepared and a person approves, and a message a person writes.
 *
 * The window. On WhatsApp a business may write freely to a customer for 24
 * hours after the customer's last message; after that the channel refuses a
 * free message. The server refuses one minute before the limit
 * (`REPLY_WINDOW_MARGIN_MS`), so that a message is never handed to the
 * channel in the last instants and refused there. A channel with no such rule
 * has no limit; a conversation with no channel any more has none to count.
 *
 * What stops a message (`sendProblem`), in the order asked: no text, no
 * number of the customer, the business's channel not connected
 * (`channelCanSend`), the window closed. Whoever sends asks before doing
 * anything else, so that nothing is booked when it is already known that the
 * message cannot go. A text a person is still to write is judged without the
 * first (`deliveryProblem`).
 *
 * Pure: no database, no clock of its own.
 */
import type { MetaApiChannel } from "@/modules/channels/metaapi/provider-vocabulary.js";

/** How long a channel with the rule takes a free message after the customer's last one. */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How long before the limit the server already refuses. */
export const REPLY_WINDOW_MARGIN_MS = 60 * 1000;

/** The channels that take a free message only for a time after the customer wrote. */
const LIMITED_CHANNELS: ReadonlySet<MetaApiChannel> = new Set(["whatsapp"]);

/** Whether the channel has the rule. No channel has none. */
export function channelLimitsReplies(channel: MetaApiChannel | null): boolean {
  return channel !== null && LIMITED_CHANNELS.has(channel);
}

/** The window of one conversation. */
export interface ReplyWindow {
  /** Whether the conversation's channel has the rule. */
  limited: boolean;
  /**
   * Until when the channel takes a free message. Null without the rule, and
   * also with it when no message of the customer is known: there is then
   * nothing to count from, and the window is closed.
   */
  until: Date | null;
}

/**
 * The window of a conversation, from its channel and the instant of the
 * customer's last message.
 */
export function replyWindow(
  channel: MetaApiChannel | null,
  lastCustomerMessageAt: Date | null,
): ReplyWindow {
  if (!channelLimitsReplies(channel)) return { limited: false, until: null };
  return {
    limited: true,
    until:
      lastCustomerMessageAt === null
        ? null
        : new Date(lastCustomerMessageAt.getTime() + REPLY_WINDOW_MS),
  };
}

/** Whether the server refuses to send now: from one minute before the limit on. */
export function replyWindowClosed(window: ReplyWindow, now: Date): boolean {
  if (!window.limited) return false;
  if (window.until === null) return true;
  return now.getTime() >= window.until.getTime() - REPLY_WINDOW_MARGIN_MS;
}

/** Why a message cannot be sent, in fixed words. */
export const SEND_PROBLEMS = [
  "empty_text",
  "no_recipient",
  "channel_not_connected",
  "window_closed",
] as const;
export type SendProblem = (typeof SEND_PROBLEMS)[number];

export interface DeliveryFacts {
  /** Whether a number of the customer is known for the channel. */
  hasRecipient: boolean;
  /** Whether the business's channel can send. */
  channelConnected: boolean;
  window: ReplyWindow;
  now: Date;
}

export interface SendFacts extends DeliveryFacts {
  /** The text to send; null when there is none. */
  text: string | null;
}

/**
 * Whether the business's channel can send: the conversation has a channel
 * this server knows, its connection stands, and the business has an account
 * at the gateway.
 */
export function channelCanSend(facts: {
  channel: MetaApiChannel | null;
  connectionStatus: string | null;
  hasGatewayAccount: boolean;
}): boolean {
  return (
    facts.channel !== null && facts.connectionStatus === "connected" && facts.hasGatewayAccount
  );
}

/** What stops any message to the customer, whatever its text; null when one can go. */
export function deliveryProblem(facts: DeliveryFacts): Exclude<SendProblem, "empty_text"> | null {
  if (!facts.hasRecipient) return "no_recipient";
  if (!facts.channelConnected) return "channel_not_connected";
  if (replyWindowClosed(facts.window, facts.now)) return "window_closed";
  return null;
}

/** What stops the message, the first that applies; null when it can go. */
export function sendProblem(facts: SendFacts): SendProblem | null {
  if (facts.text === null || facts.text.trim().length === 0) return "empty_text";
  return deliveryProblem(facts);
}
