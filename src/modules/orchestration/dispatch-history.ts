/**
 * The conversation as dispatched to the harness: the text messages plus the
 * changes of who holds the conversation, in the order they happened.
 *
 * The harness shows the whole conversation to the model. Without the events
 * the model cannot tell that a request for a person was already handled: it
 * reads the old request next to the new question and asks for a person again.
 * In the harness contract a `system` message is a conversation event written
 * by the backend, one sentence the model reads as a fact.
 *
 * Who wrote a reply. The contract has one role for every reply sent to the
 * customer, `assistant`, and the model takes those as its own. A message a
 * person of the team wrote is therefore announced by an event right before
 * it: it is an answer already given, and not by the AI.
 *
 * What the history cannot show. A message a person sent, or an answer of the
 * AI, that nobody knows to have arrived is not among the messages. An event
 * says so where it was sent, whatever became of the answer since (a person
 * may have rejected it to answer in its place), so that the model neither
 * denies it nor takes the customer's words about it for a mistake.
 */

import { DISPATCH_MESSAGES_MAX } from "./constants.js";

/** A text message of the conversation and when the backend recorded it. */
export interface RecordedMessage {
  role: "user" | "assistant";
  content: string;
  message_id: string;
  recordedAtMs: number;
  /** Whether a person of the team wrote it; only of a reply. */
  byPerson?: boolean;
}

/** A change of who holds the conversation, read from the audit trail. */
export interface OwnerEvent {
  action: string;
  atMs: number;
  /** Of a handoff: the AI's answer may have reached the customer all the same. */
  unconfirmed?: boolean;
}

/** Not actions of the trail: what the customer may have and the history lacks, a person's or the AI's. */
export const MESSAGE_IN_DOUBT = "conversation.message_in_doubt";
export const ANSWER_IN_DOUBT = "conversation.answer_in_doubt";

export type DispatchHistoryMessage =
  | { role: "user" | "assistant"; content: string; message_id: string }
  | { role: "system"; content: string };

const HANDED_TO_TEAM = "The AI assistant handed the conversation to the human team.";
const COULD_NOT_ANSWER =
  "The AI assistant could not answer and the conversation was handed to the human team.";
const RETURNED_TO_AI = "The human team returned the conversation to the AI assistant.";
// The organization was suspended or disabled: the AI did not take part.
const TO_TEAM = "The conversation was handed to the human team.";

const TAKEN_BY_PERSON = "A person of the human team took the conversation.";
/** Said before each reply a person wrote. */
export const WRITTEN_BY_PERSON =
  "The next message was written by a person of the human team, not by the AI assistant.";

const PERSON_IN_DOUBT =
  "A person of the human team sent a message that does not appear here; " +
  "it is not known whether the customer received it.";
const AI_IN_DOUBT =
  "The AI assistant sent an answer that does not appear here; " +
  "it is not known whether the customer received it.";

const OWNER_EVENT_TEXT: Record<string, string> = {
  "conversation.handoff_request_human": HANDED_TO_TEAM,
  "conversation.handoff_execution_failed": COULD_NOT_ANSWER,
  "conversation.handoff_dispatch_failed": COULD_NOT_ANSWER,
  "conversation.handoff_timeout": COULD_NOT_ANSWER,
  "conversation.handoff_organization_suspended": TO_TEAM,
  "conversation.taken_by_person": TAKEN_BY_PERSON,
  "conversation.returned_to_ai": RETURNED_TO_AI,
};

/** The audit actions (entity `conversation`) that become events. */
export const OWNER_EVENT_ACTIONS: readonly string[] = Object.keys(OWNER_EVENT_TEXT);

export function ownerEventText(action: string): string | null {
  return OWNER_EVENT_TEXT[action] ?? null;
}

/** The sentence of one event; null for one the model is not told of. */
function eventText(event: OwnerEvent): string | null {
  if (event.action === MESSAGE_IN_DOUBT) return PERSON_IN_DOUBT;
  if (event.action === ANSWER_IN_DOUBT) return AI_IN_DOUBT;
  // Not "could not answer": the answer itself is told where it was sent.
  if (event.unconfirmed && event.action === "conversation.handoff_execution_failed") {
    return TO_TEAM;
  }
  return ownerEventText(event.action);
}

/**
 * Interleaves the events with the messages. The order of the messages is
 * kept; each event goes after the last message recorded before it, so an
 * event comes before a message recorded at the same instant. An event older
 * than the oldest message is outside the dispatched window and is dropped.
 *
 * At most `max` entries: the harness refuses a dispatch with more, and the
 * customer would get no answer. The oldest messages go first, each with what
 * is said around it, so that a person's reply is never left without the
 * sentence that says so.
 */
export function withOwnerEvents(
  messages: readonly RecordedMessage[],
  events: readonly OwnerEvent[],
  max: number = DISPATCH_MESSAGES_MAX,
): DispatchHistoryMessage[] {
  // eventsAfter[i]: the sentences that follow messages[i].
  const eventsAfter = new Map<number, string[]>();
  for (const event of [...events].sort((a, b) => a.atMs - b.atMs)) {
    const text = eventText(event);
    if (text === null) continue;
    let last = -1;
    messages.forEach((message, index) => {
      if (message.recordedAtMs < event.atMs) last = index;
    });
    if (last === -1) continue;
    eventsAfter.set(last, [...(eventsAfter.get(last) ?? []), text]);
  }

  const history: DispatchHistoryMessage[][] = messages.map((message, index) => [
    ...(message.byPerson ? [{ role: "system" as const, content: WRITTEN_BY_PERSON }] : []),
    { role: message.role, content: message.content, message_id: message.message_id },
    ...(eventsAfter.get(index) ?? []).map((content) => ({ role: "system" as const, content })),
  ]);
  let size = history.reduce((sum, entries) => sum + entries.length, 0);
  // The newest message is always sent, whatever happened after it.
  while (size > max && history.length > 1) size -= history.shift()!.length;
  return history.flat();
}
