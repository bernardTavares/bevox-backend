/**
 * Pure helpers — outbound message validate + build + idempotency key.
 *
 * Marco 4 P2. Mirrors meta-api sendMessageBodySchema shape (channel + to +
 * from? + type:'text' + content:{body}). V1 = text only; template/image
 * deferred per parent spec §12.
 *
 * Output:
 *  - kind:'ok' → { idempotencyKey, payload } ready para client.sendMessage
 *  - kind:'skip' → reason in {empty_text, missing_recipient}; caller decides DeliveryResult
 */

export interface SendMessageInput {
  channel: "whatsapp" | "instagram";
  to: string;
  from?: string;
  responseText: string;
  executionId: string;
}

/** A message a person of the team wrote, which no execution stands behind. */
export type PersonMessageInput = Omit<SendMessageInput, "executionId"> & {
  conversationId: string;
  /** The name the screen gave the text, the same on every try of it. */
  clientMessageId: string;
};

export interface MetaApiSendBody {
  channel: "whatsapp" | "instagram";
  to: string;
  from?: string;
  type: "text";
  content: { body: string };
}

export type ValidationOutcome =
  | { kind: "ok"; idempotencyKey: string; payload: MetaApiSendBody }
  | { kind: "skip"; reason: "empty_text" | "missing_recipient" };

export function buildIdempotencyKey(executionId: string): string {
  return `delivery:${executionId}`;
}

/**
 * The gateway's key of a person's message: the name its screen gave the text,
 * inside its conversation, so that the same name in two conversations is two
 * messages. A prefix of its own: a name chosen by a screen is never the key of
 * an AI's answer.
 */
export function buildPersonMessageKey(conversationId: string, clientMessageId: string): string {
  return `person:${conversationId}:${clientMessageId}`;
}

/**
 * The gateway's key of a message a person chose to send again over an earlier
 * try (`over`, the id of that try's own record). The message's own key is of
 * no use after a sending that did not end well (`send-names.ts`), and that
 * person must really send: so the choice has a name of its own. The same
 * choice, however many times it is pressed, is the same name.
 */
export function buildAgainKey(messageKey: string, over: string): string {
  return `${messageKey}:again:${over}`;
}

export function validateAndBuild(input: SendMessageInput | PersonMessageInput): ValidationOutcome {
  const trimmedText = input.responseText.trim();
  if (trimmedText.length === 0) {
    return { kind: "skip", reason: "empty_text" };
  }
  const trimmedTo = input.to.trim();
  if (trimmedTo.length === 0) {
    return { kind: "skip", reason: "missing_recipient" };
  }

  const payload: MetaApiSendBody = {
    channel: input.channel,
    to: trimmedTo,
    type: "text",
    content: { body: trimmedText },
  };
  if (input.from !== undefined) {
    payload.from = input.from;
  }

  return {
    kind: "ok",
    idempotencyKey:
      "executionId" in input
        ? buildIdempotencyKey(input.executionId)
        : buildPersonMessageKey(input.conversationId, input.clientMessageId),
    payload,
  };
}
