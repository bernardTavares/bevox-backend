/**
 * The conversation as dispatched to the harness: the text messages plus the
 * changes of who holds the conversation, in the order they happened.
 *
 * The harness shows the whole conversation to the model. Without the events
 * the model cannot tell that a request for a person was already handled: it
 * reads the old request next to the new question and asks for a person again.
 * In the harness contract a `system` message is a conversation event written
 * by the backend, one sentence the model reads as a fact.
 */

/** A text message of the conversation and when the backend recorded it. */
export interface RecordedMessage {
  role: "user" | "assistant";
  content: string;
  message_id: string;
  recordedAtMs: number;
}

/** A change of who holds the conversation, read from the audit trail. */
export interface OwnerEvent {
  action: string;
  atMs: number;
}

export type DispatchHistoryMessage =
  | { role: "user" | "assistant"; content: string; message_id: string }
  | { role: "system"; content: string };

const HANDED_TO_TEAM = "The AI assistant handed the conversation to the human team.";
const COULD_NOT_ANSWER =
  "The AI assistant could not answer and the conversation was handed to the human team.";
const RETURNED_TO_AI = "The human team returned the conversation to the AI assistant.";
// The organization was suspended or disabled: the AI did not take part.
const TO_TEAM = "The conversation was handed to the human team.";

const OWNER_EVENT_TEXT: Record<string, string> = {
  "conversation.handoff_request_human": HANDED_TO_TEAM,
  "conversation.handoff_execution_failed": COULD_NOT_ANSWER,
  "conversation.handoff_dispatch_failed": COULD_NOT_ANSWER,
  "conversation.handoff_timeout": COULD_NOT_ANSWER,
  "conversation.handoff_organization_suspended": TO_TEAM,
  "conversation.returned_to_ai": RETURNED_TO_AI,
};

/** The audit actions (entity `conversation`) that become events. */
export const OWNER_EVENT_ACTIONS: readonly string[] = Object.keys(OWNER_EVENT_TEXT);

export function ownerEventText(action: string): string | null {
  return OWNER_EVENT_TEXT[action] ?? null;
}

/**
 * Interleaves the events with the messages. The order of the messages is
 * kept; each event goes after the last message recorded before it, so an
 * event comes before a message recorded at the same instant. An event older
 * than the oldest message is outside the dispatched window and is dropped.
 */
export function withOwnerEvents(
  messages: readonly RecordedMessage[],
  events: readonly OwnerEvent[],
): DispatchHistoryMessage[] {
  // eventsAfter[i]: the sentences that follow messages[i].
  const eventsAfter = new Map<number, string[]>();
  for (const event of [...events].sort((a, b) => a.atMs - b.atMs)) {
    const text = ownerEventText(event.action);
    if (text === null) continue;
    let last = -1;
    messages.forEach((message, index) => {
      if (message.recordedAtMs < event.atMs) last = index;
    });
    if (last === -1) continue;
    eventsAfter.set(last, [...(eventsAfter.get(last) ?? []), text]);
  }

  const history: DispatchHistoryMessage[] = [];
  messages.forEach((message, index) => {
    history.push({ role: message.role, content: message.content, message_id: message.message_id });
    for (const content of eventsAfter.get(index) ?? []) {
      history.push({ role: "system", content });
    }
  });
  return history;
}
