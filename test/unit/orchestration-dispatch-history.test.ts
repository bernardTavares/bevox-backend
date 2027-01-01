import { describe, expect, it } from "vitest";

import {
  ANSWER_IN_DOUBT,
  MESSAGE_IN_DOUBT,
  OWNER_EVENT_ACTIONS,
  ownerEventText,
  withOwnerEvents,
  WRITTEN_BY_PERSON,
  type OwnerEvent,
  type RecordedMessage,
} from "@/modules/orchestration/dispatch-history.js";

const HANDED = "The AI assistant handed the conversation to the human team.";
const FAILED =
  "The AI assistant could not answer and the conversation was handed to the human team.";
const RETURNED = "The human team returned the conversation to the AI assistant.";
const TO_TEAM = "The conversation was handed to the human team.";
const TAKEN = "A person of the human team took the conversation.";
const BY_PERSON =
  "The next message was written by a person of the human team, not by the AI assistant.";

function message(
  content: string,
  recordedAtMs: number,
  role: "user" | "assistant" = "user",
): RecordedMessage {
  return { role, content, message_id: `wamid.${content}`, recordedAtMs };
}

function sent(content: string, role: "user" | "assistant" = "user") {
  return { role, content, message_id: `wamid.${content}` };
}

function event(action: string, atMs: number): OwnerEvent {
  return { action, atMs };
}

describe("ownerEventText", () => {
  it("has one sentence for each change of who holds the conversation", () => {
    expect(ownerEventText("conversation.handoff_request_human")).toBe(HANDED);
    expect(ownerEventText("conversation.handoff_execution_failed")).toBe(FAILED);
    expect(ownerEventText("conversation.handoff_dispatch_failed")).toBe(FAILED);
    expect(ownerEventText("conversation.handoff_timeout")).toBe(FAILED);
    expect(ownerEventText("conversation.returned_to_ai")).toBe(RETURNED);
    expect(ownerEventText("conversation.taken_by_person")).toBe(TAKEN);
    // The organization was suspended or disabled: the AI did not answer.
    expect(ownerEventText("conversation.handoff_organization_suspended")).toBe(TO_TEAM);
  });

  it("knows no other action", () => {
    expect(ownerEventText("conversation.something_else")).toBeNull();
    expect(ownerEventText("staff.replay")).toBeNull();
  });

  it("lists the audit actions to read, which are the seven above", () => {
    expect([...OWNER_EVENT_ACTIONS].sort()).toEqual([
      "conversation.handoff_dispatch_failed",
      "conversation.handoff_execution_failed",
      "conversation.handoff_organization_suspended",
      "conversation.handoff_request_human",
      "conversation.handoff_timeout",
      "conversation.returned_to_ai",
      "conversation.taken_by_person",
    ]);
  });

  it("says nothing of a try at sending, nor that a person replied: the reply itself says it", () => {
    expect(ownerEventText("conversation.send_attempted")).toBeNull();
    expect(ownerEventText("conversation.person_replied")).toBeNull();
  });
});

describe("what nobody knows to have arrived", () => {
  const messages = [message("oi", 1_000), message("e domingo?", 9_000)];

  it("a person's message is told where it was sent, with no word of what it said", () => {
    expect(withOwnerEvents(messages, [event(MESSAGE_IN_DOUBT, 4_000)])).toEqual([
      sent("oi"),
      {
        role: "system",
        content:
          "A person of the human team sent a message that does not appear here; " +
          "it is not known whether the customer received it.",
      },
      sent("e domingo?"),
    ]);
  });

  it("an answer of the AI is told where it was sent, and not as one it could not give", () => {
    const failed = event("conversation.handoff_execution_failed", 4_000);
    expect(
      withOwnerEvents(messages, [
        event(ANSWER_IN_DOUBT, 3_000),
        { ...failed, unconfirmed: true },
      ]).slice(1, 3),
    ).toEqual([
      {
        role: "system",
        content:
          "The AI assistant sent an answer that does not appear here; " +
          "it is not known whether the customer received it.",
      },
      { role: "system", content: "The conversation was handed to the human team." },
    ]);
    // The same when a person took the conversation to answer in its place.
    expect(
      withOwnerEvents(messages, [
        event(ANSWER_IN_DOUBT, 3_000),
        event("conversation.taken_by_person", 4_000),
      ]).map((entry) => entry.role),
    ).toEqual(["user", "system", "system", "user"]);
    expect(withOwnerEvents(messages, [failed])[1]).toEqual({ role: "system", content: FAILED });
  });
});

describe("withOwnerEvents", () => {
  it("returns the messages as they are when nothing happened to the conversation", () => {
    const messages = [message("oi", 1_000), message("olá", 2_000, "assistant")];
    expect(withOwnerEvents(messages, [])).toEqual([sent("oi"), sent("olá", "assistant")]);
  });

  it("places each event after the last message recorded before it", () => {
    const messages = [
      message("quero um atendente", 1_000),
      message("alguém aí?", 9_000),
      message("vocês abrem aos sábados?", 16_000),
    ];
    const events = [
      event("conversation.handoff_request_human", 4_000),
      event("conversation.returned_to_ai", 15_000),
    ];
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("quero um atendente"),
      { role: "system", content: HANDED },
      sent("alguém aí?"),
      { role: "system", content: RETURNED },
      sent("vocês abrem aos sábados?"),
    ]);
  });

  it("puts an event before a message recorded in the same millisecond", () => {
    const messages = [message("quero um atendente", 1_000), message("voltei", 15_000)];
    const events = [event("conversation.returned_to_ai", 15_000)];
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("quero um atendente"),
      { role: "system", content: RETURNED },
      sent("voltei"),
    ]);
  });

  it("keeps an event that came after every message at the end", () => {
    const messages = [message("oi", 1_000)];
    const events = [event("conversation.handoff_execution_failed", 5_000)];
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("oi"),
      { role: "system", content: FAILED },
    ]);
  });

  it("keeps events of the same moment in the order they happened", () => {
    const messages = [message("oi", 1_000)];
    const events = [
      event("conversation.returned_to_ai", 7_000),
      event("conversation.handoff_timeout", 3_000),
    ];
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("oi"),
      { role: "system", content: FAILED },
      { role: "system", content: RETURNED },
    ]);
  });

  it("drops an event older than the oldest message sent", () => {
    const messages = [message("mensagem recente", 50_000)];
    const events = [
      event("conversation.handoff_request_human", 10_000),
      event("conversation.returned_to_ai", 20_000),
    ];
    expect(withOwnerEvents(messages, events)).toEqual([sent("mensagem recente")]);
  });

  it("ignores an action it has no sentence for", () => {
    const messages = [message("oi", 1_000)];
    expect(withOwnerEvents(messages, [event("conversation.something_else", 2_000)])).toEqual([
      sent("oi"),
    ]);
  });

  it("does not let the recording order change the order of the messages", () => {
    // Ordered by channel time; the second one was recorded late.
    const messages = [message("a", 1_000), message("b", 9_000), message("c", 5_000)];
    const events = [event("conversation.returned_to_ai", 7_000)];
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("a"),
      sent("b"),
      sent("c"),
      { role: "system", content: RETURNED },
    ]);
  });
});

describe("who wrote each reply", () => {
  const byPerson = (content: string, recordedAtMs: number): RecordedMessage => ({
    ...message(content, recordedAtMs, "assistant"),
    byPerson: true,
  });

  it("announces each reply a person wrote, and never one of the AI", () => {
    const messages = [
      message("oi", 1_000),
      message("olá, sou o assistente", 2_000, "assistant"),
      message("quero uma pessoa", 3_000),
      byPerson("aqui é a recepção", 6_000),
      byPerson("em que posso ajudar?", 7_000),
    ];
    const events = [
      event("conversation.handoff_request_human", 4_000),
      event("conversation.taken_by_person", 5_000),
    ];
    expect(WRITTEN_BY_PERSON).toBe(BY_PERSON);
    expect(withOwnerEvents(messages, events)).toEqual([
      sent("oi"),
      sent("olá, sou o assistente", "assistant"),
      sent("quero uma pessoa"),
      { role: "system", content: HANDED },
      { role: "system", content: TAKEN },
      { role: "system", content: BY_PERSON },
      sent("aqui é a recepção", "assistant"),
      { role: "system", content: BY_PERSON },
      sent("em que posso ajudar?", "assistant"),
    ]);
  });

  it("never sends more than the harness takes, and drops the oldest, whole", () => {
    // Fifty replies of a person, each followed by an event: 150 entries.
    const messages = Array.from({ length: 50 }, (_, i) => byPerson(`r${i}`, (i + 1) * 1_000));
    const events = messages.map((m) => event("conversation.returned_to_ai", m.recordedAtMs + 500));
    const history = withOwnerEvents(messages, events);
    expect(history).toHaveLength(99);
    expect(history.slice(0, 3)).toEqual([
      { role: "system", content: BY_PERSON },
      sent("r17", "assistant"),
      { role: "system", content: RETURNED },
    ]);
    expect(history.at(-2)).toEqual(sent("r49", "assistant"));
  });

  it("keeps the newest message whatever the limit", () => {
    const messages = [message("a", 1_000), byPerson("b", 2_000)];
    expect(withOwnerEvents(messages, [], 1)).toEqual([
      { role: "system", content: BY_PERSON },
      sent("b", "assistant"),
    ]);
  });
});
