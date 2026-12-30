/**
 * What each member receives of an organization's live events
 * (src/modules/realtime/audience.ts): the text the AI is writing to a customer
 * goes to the role `operator` and above, and to nobody below it.
 */
import { describe, expect, it } from "vitest";

import {
  CONVERSATION_TEXT_MINIMUM,
  readsConversationText,
  withoutConversationText,
} from "@/modules/realtime/audience.js";

const TS = "2027-01-04T12:00:00.000Z";
const EXECUTION = "0190d1a0-0000-7000-8000-00000000e001";
// Synthetic: what an answer being written to a customer could hold.
const TEXT = "Hello Zed Example, your phone +5500000000042 is confirmed";

const event = (type: string, data: Record<string, unknown>) =>
  JSON.stringify({ type, data, ts: TS });

describe("who reads the text of a conversation in the live events", () => {
  it("is the role operator and above, never the professional's role nor a caller with no role", () => {
    expect(CONVERSATION_TEXT_MINIMUM).toBe("operator");
    expect(readsConversationText("owner")).toBe(true);
    expect(readsConversationText("admin")).toBe(true);
    expect(readsConversationText("operator")).toBe(true);
    expect(readsConversationText("professional_viewer")).toBe(false);
    expect(readsConversationText("partner")).toBe(false);
    expect(readsConversationText(undefined)).toBe(false);
  });
});

describe("an event as a member that does not read conversation text gets it", () => {
  it("the text being written leaves without its text: the execution and the position only", () => {
    const sent = withoutConversationText(
      event("execution.stream", { execution_id: EXECUTION, index: 7, chunk: TEXT }),
    );
    expect(sent).not.toBeNull();
    expect(JSON.parse(sent!)).toEqual({
      type: "execution.stream",
      data: { execution_id: EXECUTION, index: 7 },
      ts: TS,
    });
    expect(sent).not.toContain("Zed");
    expect(sent).not.toContain("5500000000042");
  });

  it("keeps nothing else the event carried beside the text, whatever its name", () => {
    const sent = withoutConversationText(
      event("execution.stream", {
        execution_id: EXECUTION,
        index: 1,
        chunk: TEXT,
        text: TEXT,
        delta: { content: TEXT },
      }),
    );
    expect(JSON.parse(sent!).data).toEqual({ execution_id: EXECUTION, index: 1 });
  });

  it("an id or a position of the wrong kind is not passed on", () => {
    const sent = withoutConversationText(
      event("execution.stream", { execution_id: { text: TEXT }, index: TEXT, chunk: TEXT }),
    );
    expect(JSON.parse(sent!)).toEqual({ type: "execution.stream", data: {}, ts: TS });
  });

  for (const [type, data] of [
    ["execution.updated", { execution_id: EXECUTION, status: "waiting_approval" }],
    ["execution.updated", { execution_id: EXECUTION, action: "replay" }],
    ["execution.traces", { execution_id: EXECUTION, count: 3 }],
    ["waitlist.offered", { entry_id: EXECUTION, calendar_id: EXECUTION, slot_start_at: TS }],
  ] as const) {
    it(`${type} goes as it is: ids, statuses, counts and times`, () => {
      const message = event(type, data);
      expect(withoutConversationText(message)).toBe(message);
    });
  }

  it("an event of a type nobody listed leaves with its name and its time, and no data", () => {
    const sent = withoutConversationText(event("conversation.message", { text: TEXT }));
    expect(JSON.parse(sent!)).toEqual({ type: "conversation.message", data: {}, ts: TS });
  });

  it("what is not an event is not sent at all", () => {
    for (const message of [
      TEXT,
      "",
      "[]",
      "null",
      "42",
      JSON.stringify({ data: { text: TEXT } }),
    ]) {
      expect(withoutConversationText(message), message).toBeNull();
    }
  });
});
