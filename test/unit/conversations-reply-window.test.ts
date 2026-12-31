/**
 * Unit test — until when a channel takes a free message, and what stops one
 * (`src/modules/conversations/reply-window.ts`). The rule is one for an
 * answer a person approves and for a message a person writes.
 *
 * What it holds: the window is 24 hours from the customer's last message, on
 * the channels that have the rule; the server refuses from one minute before
 * the limit; a channel with the rule and no message of the customer is
 * closed; and the reasons a message cannot go come in a fixed order.
 */
import { describe, expect, it } from "vitest";

import {
  REPLY_WINDOW_MARGIN_MS,
  REPLY_WINDOW_MS,
  SEND_PROBLEMS,
  channelCanSend,
  channelLimitsReplies,
  deliveryProblem,
  replyWindow,
  replyWindowClosed,
  sendProblem,
  type SendFacts,
} from "@/modules/conversations/reply-window.js";

const WROTE = new Date("2027-01-05T17:31:00.000Z");
const LIMIT = new Date("2027-01-06T17:31:00.000Z");
const before = (ms: number) => new Date(LIMIT.getTime() - ms);

describe("the window", () => {
  it("is 24 hours, refused from one minute before", () => {
    expect(REPLY_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(REPLY_WINDOW_MARGIN_MS).toBe(60 * 1000);
  });

  it("is of WhatsApp only", () => {
    expect(channelLimitsReplies("whatsapp")).toBe(true);
    expect(channelLimitsReplies("instagram")).toBe(false);
    expect(channelLimitsReplies(null)).toBe(false);
  });

  it("ends 24 hours after the customer's last message", () => {
    expect(replyWindow("whatsapp", WROTE)).toEqual({ limited: true, until: LIMIT });
  });

  it("has no limit on a channel without the rule, or with no channel", () => {
    expect(replyWindow("instagram", WROTE)).toEqual({ limited: false, until: null });
    expect(replyWindow(null, WROTE)).toEqual({ limited: false, until: null });
    expect(replyWindow(null, null)).toEqual({ limited: false, until: null });
  });

  it("has nothing to count from when no message of the customer is known", () => {
    expect(replyWindow("whatsapp", null)).toEqual({ limited: true, until: null });
  });
});

describe("whether the server refuses now", () => {
  const window = replyWindow("whatsapp", WROTE);

  it("not while more than a minute is left", () => {
    expect(replyWindowClosed(window, WROTE)).toBe(false);
    expect(replyWindowClosed(window, before(REPLY_WINDOW_MARGIN_MS + 1))).toBe(false);
  });

  it("from one minute before the limit on", () => {
    expect(replyWindowClosed(window, before(REPLY_WINDOW_MARGIN_MS))).toBe(true);
    expect(replyWindowClosed(window, before(1))).toBe(true);
    expect(replyWindowClosed(window, LIMIT)).toBe(true);
    expect(replyWindowClosed(window, new Date(LIMIT.getTime() + 1))).toBe(true);
  });

  it("never on a channel without the rule", () => {
    const free = replyWindow("instagram", WROTE);
    expect(replyWindowClosed(free, new Date(LIMIT.getTime() + 365 * REPLY_WINDOW_MS))).toBe(false);
  });

  it("always with the rule and nothing to count from", () => {
    expect(replyWindowClosed(replyWindow("whatsapp", null), WROTE)).toBe(true);
  });
});

describe("whether the business's channel can send", () => {
  const connected = { channel: "whatsapp", connectionStatus: "connected", hasGatewayAccount: true };

  it("with a known channel, a standing connection and an account at the gateway", () => {
    expect(channelCanSend({ ...connected, channel: "whatsapp" })).toBe(true);
    expect(channelCanSend({ ...connected, channel: "instagram" })).toBe(true);
  });

  it("not without one of the three", () => {
    expect(channelCanSend({ ...connected, channel: null })).toBe(false);
    expect(channelCanSend({ ...connected, channel: "whatsapp", hasGatewayAccount: false })).toBe(
      false,
    );
    for (const connectionStatus of ["pending", "error", "revoked", null]) {
      expect(channelCanSend({ ...connected, channel: "whatsapp", connectionStatus })).toBe(false);
    }
  });
});

describe("what stops a message", () => {
  const fine: SendFacts = {
    text: "a text",
    hasRecipient: true,
    channelConnected: true,
    window: replyWindow("whatsapp", WROTE),
    now: WROTE,
  };

  it("nothing, when it can go", () => {
    expect(sendProblem(fine)).toBeNull();
    expect(deliveryProblem(fine)).toBeNull();
  });

  it("each reason by its own name", () => {
    expect(sendProblem({ ...fine, text: null })).toBe("empty_text");
    expect(sendProblem({ ...fine, text: "" })).toBe("empty_text");
    expect(sendProblem({ ...fine, text: " \n\t " })).toBe("empty_text");
    expect(sendProblem({ ...fine, hasRecipient: false })).toBe("no_recipient");
    expect(sendProblem({ ...fine, channelConnected: false })).toBe("channel_not_connected");
    expect(sendProblem({ ...fine, now: LIMIT })).toBe("window_closed");
  });

  it("the first that applies, in the order a decision asks them", () => {
    const nothingRight: SendFacts = {
      text: null,
      hasRecipient: false,
      channelConnected: false,
      window: replyWindow("whatsapp", WROTE),
      now: LIMIT,
    };
    expect(SEND_PROBLEMS).toEqual([
      "empty_text",
      "no_recipient",
      "channel_not_connected",
      "window_closed",
    ]);
    expect(sendProblem(nothingRight)).toBe("empty_text");
    expect(sendProblem({ ...nothingRight, text: "x" })).toBe("no_recipient");
    expect(sendProblem({ ...nothingRight, text: "x", hasRecipient: true })).toBe(
      "channel_not_connected",
    );
    expect(
      sendProblem({ ...nothingRight, text: "x", hasRecipient: true, channelConnected: true }),
    ).toBe("window_closed");
  });

  it("a text still to be written is judged without the text", () => {
    expect(deliveryProblem({ ...fine, hasRecipient: false })).toBe("no_recipient");
    expect(deliveryProblem({ ...fine, channelConnected: false })).toBe("channel_not_connected");
    expect(deliveryProblem({ ...fine, now: LIMIT })).toBe("window_closed");
  });
});
