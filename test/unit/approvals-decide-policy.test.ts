/**
 * Unit — the rules of deciding an answer that need no database
 * (src/modules/approvals/decide-policy.ts) and the bodies of the three
 * decisions (src/modules/approvals/decide.schemas.ts).
 *
 * What must hold: a message that cannot go is known before anything is
 * booked; the channel's 24 hours are refused from one minute before they
 * end; a sending with no known end holds the answer for as long as the
 * gateway may still be running it, also when the request that made it died;
 * what a decision keeps of a delivery is codes, never the gateway's
 * sentence; every decision names the message the person saw.
 */
import { describe, expect, it } from "vitest";

import {
  MAX_SENDS_IN_FLIGHT,
  REPLY_WINDOW_MARGIN_SECONDS,
  SEND_DOUBT_MARGIN_SECONDS,
  actionOutcomes,
  actionWord,
  answerKind,
  deliveryCodes,
  ownerWord,
  readSendingNote,
  replyUntil,
  sendInDoubtUntil,
  whyNotSendable,
  type SendFacts,
} from "@/modules/approvals/decide-policy.js";
import {
  approveBodySchema,
  editBodySchema,
  rejectBodySchema,
  REJECT_REASON_CODES,
} from "@/modules/approvals/decide.schemas.js";

const NOW = new Date("2027-01-05T17:44:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const SEEN = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21";

const facts = (over: Partial<SendFacts> = {}): SendFacts => ({
  text: "an answer",
  channel: "whatsapp",
  channelConnected: true,
  hasRecipient: true,
  lastCustomerMessageAt: ago(600),
  ...over,
});

describe("whether a message can go", () => {
  it("goes with a text, a number, the channel connected and its window open", () => {
    expect(whyNotSendable(facts(), NOW)).toBeNull();
  });

  it.each([
    ["no text", { text: "" }, "empty_text"],
    ["a text of only spaces", { text: " \n\t " }, "empty_text"],
    ["no channel on the conversation", { channel: null }, "channel_not_connected"],
    ["the business not connected", { channelConnected: false }, "channel_not_connected"],
    ["no number", { hasRecipient: false }, "no_recipient"],
  ] as const)("%s: %s", (_name, over, reason) => {
    expect(whyNotSendable(facts(over), NOW)).toBe(reason);
  });

  it("says the first thing that is wrong, in a fixed order: text, number, channel, window", () => {
    const all = facts({
      text: "",
      channel: null,
      hasRecipient: false,
      lastCustomerMessageAt: ago(90_000),
    });
    expect(whyNotSendable(all, NOW)).toBe("empty_text");
    expect(whyNotSendable({ ...all, text: "x" }, NOW)).toBe("no_recipient");
    expect(whyNotSendable({ ...all, text: "x", hasRecipient: true }, NOW)).toBe(
      "channel_not_connected",
    );
    expect(
      whyNotSendable({ ...all, text: "x", hasRecipient: true, channel: "whatsapp" }, NOW),
    ).toBe("window_closed");
  });

  it("the 24 hours of WhatsApp close one minute early for the server", () => {
    const day = 24 * 3600;
    expect(whyNotSendable(facts({ lastCustomerMessageAt: ago(day - 61) }), NOW)).toBeNull();
    expect(REPLY_WINDOW_MARGIN_SECONDS).toBe(60);
    for (const seconds of [day - 60, day - 1, day, day + 3600]) {
      expect(whyNotSendable(facts({ lastCustomerMessageAt: ago(seconds) }), NOW)).toBe(
        "window_closed",
      );
    }
  });

  it("on WhatsApp, with no message of the customer recorded there is nothing to count from: closed", () => {
    expect(replyUntil("whatsapp", null)).toBeNull();
    expect(whyNotSendable(facts({ lastCustomerMessageAt: null }), NOW)).toBe("window_closed");
    expect(replyUntil("whatsapp", ago(0))).toEqual(new Date(NOW.getTime() + 24 * 3600_000));
  });

  it("a channel with no such rule has no window", () => {
    expect(replyUntil("instagram", ago(90_000))).toBeNull();
    expect(replyUntil(null, ago(10))).toBeNull();
    for (const lastCustomerMessageAt of [null, ago(90_000)]) {
      expect(
        whyNotSendable(facts({ channel: "instagram", lastCustomerMessageAt }), NOW),
      ).toBeNull();
    }
  });
});

describe("a sending with no known end", () => {
  const attempt = { id: "attempt-2", at: ago(5) };
  const timeout = 12_000;
  const until = new Date(attempt.at.getTime() + timeout + SEND_DOUBT_MARGIN_SECONDS * 1000);

  it("no try, no doubt", () => {
    expect(
      sendInDoubtUntil({ lastAttempt: null, note: null, gatewayTimeoutMs: timeout }),
    ).toBeNull();
  });

  it("a try whose end the gateway said is out of doubt", () => {
    expect(
      sendInDoubtUntil({
        lastAttempt: attempt,
        note: { attempt_id: "attempt-2", in_doubt: false },
        gatewayTimeoutMs: timeout,
      }),
    ).toBeNull();
  });

  it("a try that ended with no word from the gateway is in doubt until it cannot still be running there", () => {
    expect(
      sendInDoubtUntil({
        lastAttempt: attempt,
        note: { attempt_id: "attempt-2", in_doubt: true },
        gatewayTimeoutMs: timeout,
      }),
    ).toEqual(until);
  });

  it("a try with no note is in doubt too: the request that made it died on the way", () => {
    expect(
      sendInDoubtUntil({ lastAttempt: attempt, note: null, gatewayTimeoutMs: timeout }),
    ).toEqual(until);
    // The note of an earlier try says nothing of this one.
    expect(
      sendInDoubtUntil({
        lastAttempt: attempt,
        note: { attempt_id: "attempt-1", in_doubt: false },
        gatewayTimeoutMs: timeout,
      }),
    ).toEqual(until);
  });

  it("the note is read from the payload, and anything else is no note", () => {
    expect(readSendingNote({ sending: { attempt_id: "a", in_doubt: true } })).toEqual({
      attempt_id: "a",
      in_doubt: true,
    });
    for (const payload of [{}, { sending: null }, { sending: "x" }, { sending: { in_doubt: 1 } }]) {
      expect(readSendingNote(payload)).toBeNull();
    }
  });

  it("a process holds fewer sendings than half the pool", () => {
    expect(MAX_SENDS_IN_FLIGHT * 2).toBeLessThan(20);
  });
});

describe("what a decision keeps and says", () => {
  it("keeps the codes of a delivery, never the gateway's sentence", () => {
    expect(
      deliveryCodes({
        status: "failed_rejected",
        channel: "whatsapp",
        error_code: "META_REJECTED",
        error_message: "a sentence of the gateway, with a number in it",
      }),
    ).toEqual({ status: "failed_rejected", channel: "whatsapp", error_code: "META_REJECTED" });
    expect(
      deliveryCodes({
        status: "failed_retryable_exhausted",
        channel: "whatsapp",
        error_code: "UNKNOWN",
        last_error_message: "another sentence",
        attempt_count: 1,
      }),
    ).toEqual({
      status: "failed_retryable_exhausted",
      channel: "whatsapp",
      error_code: "UNKNOWN",
      attempt_count: 1,
    });
    expect(
      deliveryCodes({
        status: "sent",
        channel: "whatsapp",
        message_id: "m",
        provider_message_id: "p",
        attempt_count: 1,
      }),
    ).toEqual({
      status: "sent",
      channel: "whatsapp",
      message_id: "m",
      provider_message_id: "p",
      attempt_count: 1,
    });
    expect(deliveryCodes({ status: "skipped_missing_tenant", organization_id: "o" })).toEqual({
      status: "skipped_missing_tenant",
    });
  });

  it("names an action in words, never by the name a model gave a tool", () => {
    expect(
      [
        "create-appointment",
        "reschedule-appointment",
        "cancel-appointment",
        "waitlist-add",
        "create-charge",
        "create-refund",
        "anything-else",
      ].map(actionWord),
    ).toEqual(["book", "move", "cancel", "waitlist", "charge", "refund", "unknown"]);
  });

  it("money wins over the agenda, and an action nobody knows is held like the agenda's", () => {
    expect(answerKind([])).toBe("reply");
    expect(answerKind([{ action: "send-message" }])).toBe("reply");
    expect(answerKind([{ action: "send-message" }, { action: "waitlist-add" }])).toBe("agenda");
    expect(answerKind([{ action: "create-appointment" }, { action: "create-refund" }])).toBe(
      "money",
    );
    expect(answerKind([{ action: "anything-else" }])).toBe("agenda");
  });

  it("who has a conversation, in the contract's words", () => {
    expect(["ai", "queue", "user"].map(ownerWord)).toEqual(["ai", "queue", "person"]);
  });

  it("an action that was made is done whichever request made it; one left out is skipped", () => {
    const proposals = [
      { action: "cancel-appointment", idempotency_key: "k-1" },
      { action: "create-appointment", idempotency_key: "k-2" },
      { action: "create-appointment", idempotency_key: "k-3" },
      { action: "send-message", idempotency_key: "k-4" },
      { action: "create-charge", idempotency_key: "k-5" },
    ];
    const payload = {
      proposal_execution: {
        results: [
          { action: "cancel-appointment", status: "success", idempotency_key: "k-1" },
          {
            action: "create-appointment",
            status: "success",
            appointment_id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09",
            idempotency_key: "k-2",
          },
        ],
      },
    };
    expect(actionOutcomes(proposals, payload)).toEqual([
      { type: "cancel", outcome: "done", appointment_id: null },
      { type: "book", outcome: "done", appointment_id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09" },
      { type: "book", outcome: "skipped", appointment_id: null },
    ]);
  });
});

describe("the bodies of the three decisions", () => {
  it("every decision names the last message the person saw", () => {
    for (const [schema, rest] of [
      [approveBodySchema, {}],
      [editBodySchema, { text: "x" }],
      [rejectBodySchema, { reason_code: "other" }],
    ] as const) {
      expect(schema.safeParse(rest).success).toBe(false);
      expect(schema.safeParse({ ...rest, last_seen_message_id: "not-an-id" }).success).toBe(false);
      expect(schema.safeParse({ ...rest, last_seen_message_id: SEEN }).success).toBe(true);
      expect(schema.safeParse({ ...rest, last_seen_message_id: SEEN, more: 1 }).success).toBe(
        false,
      );
    }
  });

  it("the actions run unless the person says to leave them out", () => {
    expect(approveBodySchema.parse({ last_seen_message_id: SEEN }).actions).toBe("run");
    expect(approveBodySchema.parse({ last_seen_message_id: SEEN, actions: "skip" }).actions).toBe(
      "skip",
    );
    expect(approveBodySchema.safeParse({ last_seen_message_id: SEEN, actions: "x" }).success).toBe(
      false,
    );
  });

  it("an edit's text is one message of the channel, kept as written, and never blank", () => {
    const body = (text: unknown) => editBodySchema.safeParse({ last_seen_message_id: SEEN, text });
    expect(body("  kept with its spaces  ").data?.text).toBe("  kept with its spaces  ");
    expect(body("x".repeat(4096)).success).toBe(true);
    for (const text of ["", "   ", "\n\t", "x".repeat(4097), 7, null]) {
      expect(body(text).success).toBe(false);
    }
  });

  it("a rejection takes a reason from the list, and a detail trimmed, never blank, up to 500", () => {
    const body = (over: Record<string, unknown>) =>
      rejectBodySchema.safeParse({ last_seen_message_id: SEEN, reason_code: "other", ...over });
    for (const reason_code of REJECT_REASON_CODES) expect(body({ reason_code }).success).toBe(true);
    expect(body({ reason_code: "because" }).success).toBe(false);
    expect(body({ reason_text: "  why  " }).data?.reason_text).toBe("why");
    expect(body({ reason_text: "x".repeat(500) }).success).toBe(true);
    for (const reason_text of ["", "   ", "x".repeat(501)]) {
      expect(body({ reason_text }).success).toBe(false);
    }
    expect(body({ then: "take" }).success).toBe(true);
    expect(body({ then: "keep" }).success).toBe(false);
  });
});
