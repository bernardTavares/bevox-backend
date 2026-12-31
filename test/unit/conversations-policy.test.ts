/**
 * Unit test — the rules of the conversations that wait for a person
 * (`src/modules/conversations/policy.ts`): why a conversation waits, what
 * happened to it, and what may be done with it now.
 *
 * What it holds:
 *
 *  - why a conversation waits is one of seven fixed words, read from the
 *    recorded action and from three fixed codes: there is no way for a reason
 *    in anybody's own words to become the word;
 *  - the word is the one of the last time the conversation left the AI: a
 *    return to the AI wipes what came before it;
 *  - every way the AI's own history knows a conversation to change hands has
 *    a word here;
 *  - what happened to a conversation is three kinds of event, and an action
 *    these rules do not know is no event;
 *  - what may be done now: nothing while the AI has the conversation; a reply
 *    when a message can go; a return to the AI unless the business is not
 *    active;
 *  - which of what happened belongs beside a page of messages.
 *
 * No server, no database.
 */
import { describe, expect, it } from "vitest";

import {
  CONVERSATION_EVENT_KINDS,
  CONVERSATION_PERMISSION_REASONS,
  DELIVERY_FAILED_REASON,
  DELIVERY_UNCONFIRMED_REASON,
  HANDOFF_ACTIONS,
  LEFT_OR_RETURNED_ACTIONS,
  OWNER_CHANGE_ACTIONS,
  RETURNED_TO_AI,
  SENSITIVE_TOPIC_REASON,
  TAKEN_BY_PERSON,
  WAITING_REASONS,
  conversationCan,
  conversationEvent,
  eventWindow,
  waitingReason,
  type ConversationFacts,
  type OwnerChange,
} from "@/modules/conversations/policy.js";
import { replyWindow } from "@/modules/conversations/reply-window.js";
import { OWNER_EVENT_ACTIONS } from "@/modules/orchestration/dispatch-history.js";

const change = (action: string, flags: Partial<OwnerChange> = {}): OwnerChange => ({
  action,
  sensitive: false,
  deliveryFailed: false,
  deliveryUnconfirmed: false,
  ...flags,
});

const REQUEST_HUMAN = "conversation.handoff_request_human";
const EXECUTION_FAILED = "conversation.handoff_execution_failed";
const DISPATCH_FAILED = "conversation.handoff_dispatch_failed";
const TIMEOUT = "conversation.handoff_timeout";
const SUSPENDED = "conversation.handoff_organization_suspended";

describe("why a conversation waits", () => {
  it("is one of seven fixed words", () => {
    expect(WAITING_REASONS).toEqual([
      "asked_person",
      "ai_could_not_answer",
      "send_failed",
      "send_unconfirmed",
      "sensitive_topic",
      "business_suspended",
      "team_took",
    ]);
  });

  it("says, for each way the AI hands a conversation over, its own word", () => {
    expect(waitingReason(change(REQUEST_HUMAN))).toBe("asked_person");
    expect(waitingReason(change(EXECUTION_FAILED))).toBe("ai_could_not_answer");
    expect(waitingReason(change(DISPATCH_FAILED))).toBe("ai_could_not_answer");
    expect(waitingReason(change(TIMEOUT))).toBe("ai_could_not_answer");
    expect(waitingReason(change(SUSPENDED))).toBe("business_suspended");
  });

  it("reads the three fixed codes, each only under its own action", () => {
    expect(waitingReason(change(REQUEST_HUMAN, { sensitive: true }))).toBe("sensitive_topic");
    expect(waitingReason(change(EXECUTION_FAILED, { deliveryFailed: true }))).toBe("send_failed");
    // A code under another action changes nothing.
    expect(waitingReason(change(REQUEST_HUMAN, { deliveryFailed: true }))).toBe("asked_person");
    expect(waitingReason(change(EXECUTION_FAILED, { sensitive: true }))).toBe(
      "ai_could_not_answer",
    );
    expect(waitingReason(change(SUSPENDED, { sensitive: true, deliveryFailed: true }))).toBe(
      "business_suspended",
    );
    expect(waitingReason(change(REQUEST_HUMAN, { deliveryUnconfirmed: true }))).toBe(
      "asked_person",
    );
    expect([SENSITIVE_TOPIC_REASON, DELIVERY_FAILED_REASON, DELIVERY_UNCONFIRMED_REASON]).toEqual([
      "sensitive_topic",
      "delivery_failed",
      "delivery_unconfirmed",
    ]);
  });

  it("never says that a message failed when nobody knows whether it arrived", () => {
    const unknown = change(EXECUTION_FAILED, { deliveryUnconfirmed: true });
    expect(waitingReason(unknown)).toBe("send_unconfirmed");
    expect(conversationEvent(unknown)).toEqual({
      kind: "handed_to_team",
      why: "send_unconfirmed",
    });
  });

  it("is that the team took it when nothing records the AI handing it over", () => {
    expect(waitingReason(null)).toBe("team_took");
    // It went back to the AI after the last time the AI handed it over.
    expect(waitingReason(change(RETURNED_TO_AI))).toBe("team_took");
    // A person taking it, or an action nobody knows, is no handing over by the AI.
    expect(waitingReason(change(TAKEN_BY_PERSON))).toBe("team_took");
    expect(waitingReason(change("conversation.something_new"))).toBe("team_took");
  });

  it("has a word for every change of hands the AI's own history knows", () => {
    // The AI is told of a person taking the conversation too, which is not why it waits.
    expect([...LEFT_OR_RETURNED_ACTIONS, TAKEN_BY_PERSON].sort()).toEqual(
      [...OWNER_EVENT_ACTIONS].sort(),
    );
    expect([...HANDOFF_ACTIONS, RETURNED_TO_AI].sort()).toEqual(
      [...LEFT_OR_RETURNED_ACTIONS].sort(),
    );
    for (const action of HANDOFF_ACTIONS) {
      expect(waitingReason(change(action)), action).not.toBe("team_took");
    }
  });
});

describe("what happened to a conversation", () => {
  it("is one of three kinds", () => {
    expect(CONVERSATION_EVENT_KINDS).toEqual([
      "handed_to_team",
      "taken_by_person",
      "returned_to_ai",
    ]);
    expect([...OWNER_CHANGE_ACTIONS].sort()).toEqual(
      [...HANDOFF_ACTIONS, RETURNED_TO_AI, TAKEN_BY_PERSON].sort(),
    );
  });

  it("says why only when the AI handed it over", () => {
    expect(conversationEvent(change(REQUEST_HUMAN))).toEqual({
      kind: "handed_to_team",
      why: "asked_person",
    });
    expect(conversationEvent(change(REQUEST_HUMAN, { sensitive: true }))).toEqual({
      kind: "handed_to_team",
      why: "sensitive_topic",
    });
    expect(conversationEvent(change(EXECUTION_FAILED, { deliveryFailed: true }))).toEqual({
      kind: "handed_to_team",
      why: "send_failed",
    });
    expect(conversationEvent(change(TIMEOUT))).toEqual({
      kind: "handed_to_team",
      why: "ai_could_not_answer",
    });
    expect(conversationEvent(change(SUSPENDED))).toEqual({
      kind: "handed_to_team",
      why: "business_suspended",
    });
    expect(conversationEvent(change(TAKEN_BY_PERSON))).toEqual({
      kind: "taken_by_person",
      why: null,
    });
    expect(conversationEvent(change(RETURNED_TO_AI))).toEqual({
      kind: "returned_to_ai",
      why: null,
    });
  });

  it("is nothing for an action these rules do not know", () => {
    expect(conversationEvent(change("conversation.person_replied"))).toBeNull();
    expect(conversationEvent(change("execution.approved"))).toBeNull();
  });
});

describe("what may be done with a conversation now", () => {
  const NOW = new Date("2027-01-05T15:00:00.000Z");
  const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
  const facts = (over: Partial<ConversationFacts> = {}): ConversationFacts => ({
    owner: "queue",
    organizationStatus: "active",
    hasRecipient: true,
    channelConnected: true,
    window: replyWindow("whatsapp", minutesAgo(5)),
    now: NOW,
    ...over,
  });
  const allowed = { allowed: true, because: null };
  const no = (because: string) => ({ allowed: false, because });

  it("has five reasons to say no", () => {
    expect(CONVERSATION_PERMISSION_REASONS).toEqual([
      "with_ai",
      "window_closed",
      "no_recipient",
      "channel_not_connected",
      "organization_not_active",
    ]);
  });

  it("is everything, in the queue or in a person's name, when a message can go", () => {
    expect(conversationCan(facts())).toEqual({ reply: allowed, return_to_ai: allowed });
    expect(conversationCan(facts({ owner: "person" }))).toEqual({
      reply: allowed,
      return_to_ai: allowed,
    });
  });

  it("is nothing while the AI has the conversation, whatever else is true", () => {
    expect(
      conversationCan(facts({ owner: "ai", hasRecipient: false, organizationStatus: "suspended" })),
    ).toEqual({ reply: no("with_ai"), return_to_ai: no("with_ai") });
  });

  it("refuses a reply for the first thing that stops a message, and still lets it go back", () => {
    const closed = replyWindow("whatsapp", minutesAgo(24 * 60 - 0.5));
    expect(conversationCan(facts({ window: closed }))).toEqual({
      reply: no("window_closed"),
      return_to_ai: allowed,
    });
    // No message of the customer is known: nothing to count the window from.
    expect(conversationCan(facts({ window: replyWindow("whatsapp", null) })).reply).toEqual(
      no("window_closed"),
    );
    expect(conversationCan(facts({ channelConnected: false, window: closed })).reply).toEqual(
      no("channel_not_connected"),
    );
    expect(
      conversationCan(facts({ hasRecipient: false, channelConnected: false, window: closed }))
        .reply,
    ).toEqual(no("no_recipient"));
    // A channel without the rule has no window to close.
    expect(conversationCan(facts({ window: replyWindow("instagram", null) })).reply).toEqual(
      allowed,
    );
  });

  it("keeps the window open until one minute before its limit", () => {
    const at = (minutes: number) =>
      conversationCan(facts({ window: replyWindow("whatsapp", minutesAgo(minutes)) })).reply;
    expect(at(24 * 60 - 2)).toEqual(allowed);
    expect(at(24 * 60 - 1)).toEqual(no("window_closed"));
  });

  it("gives nothing back to the AI of a business that is not active, and still lets a person reply", () => {
    for (const organizationStatus of ["suspended", "disabled"]) {
      expect(conversationCan(facts({ organizationStatus })), organizationStatus).toEqual({
        reply: allowed,
        return_to_ai: no("organization_not_active"),
      });
    }
  });
});

describe("which of what happened belongs beside a page of messages", () => {
  const at = (minute: number) => new Date(Date.UTC(2027, 0, 5, 12, minute));

  it("is everything, beside the newest messages of a conversation with no older ones", () => {
    expect(eventWindow({ oldestShown: at(10), hasMore: false, before: null })).toEqual({
      from: null,
      until: null,
    });
    // Nothing to show is the same: a conversation with no message has its events.
    expect(eventWindow({ oldestShown: null, hasMore: false, before: null })).toEqual({
      from: null,
      until: null,
    });
  });

  it("starts at the oldest message shown when there are older ones", () => {
    expect(eventWindow({ oldestShown: at(10), hasMore: true, before: null })).toEqual({
      from: at(10),
      until: null,
    });
  });

  it("ends before the message a page was asked before", () => {
    expect(eventWindow({ oldestShown: at(10), hasMore: true, before: at(20) })).toEqual({
      from: at(10),
      until: at(20),
    });
    // The oldest page of all: everything before that message.
    expect(eventWindow({ oldestShown: at(10), hasMore: false, before: at(20) })).toEqual({
      from: null,
      until: at(20),
    });
    expect(eventWindow({ oldestShown: null, hasMore: false, before: at(20) })).toEqual({
      from: null,
      until: at(20),
    });
  });

  it("leaves no event out and shows none twice, from a page to the next", () => {
    // The newest page starts at the message the next one ends before.
    const newest = eventWindow({ oldestShown: at(30), hasMore: true, before: null });
    const older = eventWindow({ oldestShown: at(10), hasMore: false, before: at(30) });
    expect(newest.from).toEqual(older.until);
  });
});
