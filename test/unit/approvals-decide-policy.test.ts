/**
 * Unit — the rules of deciding an answer that need no database
 * (src/modules/approvals/decide-policy.ts) and the bodies of the three
 * decisions (src/modules/approvals/decide.schemas.ts).
 *
 * What must hold: a sending with no known end holds the answer for as long as the
 * gateway may still be running it, also when the request that made it died;
 * what a decision keeps of a delivery is codes, never the gateway's
 * sentence; every decision names the message the person saw.
 */
import { describe, expect, it } from "vitest";

import {
  MAX_SENDS_IN_FLIGHT,
  SEND_DOUBT_MARGIN_SECONDS,
  actionOutcomes,
  actionWord,
  deliveryCodes,
  doubtfulTries,
  otherTexts,
  readSendingNote,
  sendInDoubtUntil,
  sendUnconfirmed,
  unconfirmedEnd,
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
        note: { attempt_id: "attempt-2", in_doubt: false, unconfirmed: true },
        gatewayTimeoutMs: timeout,
      }),
    ).toBeNull();
  });

  it("a try that ended with no word from the gateway is in doubt until it cannot still be running there", () => {
    expect(
      sendInDoubtUntil({
        lastAttempt: attempt,
        note: { attempt_id: "attempt-2", in_doubt: true, unconfirmed: true },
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
        note: { attempt_id: "attempt-1", in_doubt: false, unconfirmed: false },
        gatewayTimeoutMs: timeout,
      }),
    ).toEqual(until);
  });

  it("may have reached the customer unless the gateway said that it did not send it", () => {
    expect(unconfirmedEnd("RATE_LIMITED")).toEqual({ in_doubt: false, unconfirmed: false });
    for (const code of ["META_UNAVAILABLE", "INTERNAL"]) {
      expect(unconfirmedEnd(code), code).toEqual({ in_doubt: false, unconfirmed: true });
    }
    expect(unconfirmedEnd("UNKNOWN")).toEqual({ in_doubt: true, unconfirmed: true });
    // The two words of a gateway that keeps a message's name before it sends.
    expect(unconfirmedEnd("SEND_OUTCOME_UNKNOWN")).toEqual({ in_doubt: false, unconfirmed: true });
    expect(unconfirmedEnd("IDEMPOTENCY_IN_PROGRESS")).toEqual({
      in_doubt: true,
      unconfirmed: true,
    });
  });

  it("is told as unconfirmed by its own note, and with none", () => {
    expect(sendUnconfirmed({ lastAttempt: null, note: null })).toBe(false);
    expect(sendUnconfirmed({ lastAttempt: attempt, note: null })).toBe(true);
    for (const unconfirmed of [true, false]) {
      const note = { in_doubt: false, unconfirmed };
      expect(
        sendUnconfirmed({ lastAttempt: attempt, note: { attempt_id: "attempt-2", ...note } }),
      ).toBe(unconfirmed);
      // The note of an earlier try says nothing of this one.
      expect(
        sendUnconfirmed({ lastAttempt: attempt, note: { attempt_id: "attempt-1", ...note } }),
      ).toBe(true);
    }
  });

  it("the note is read from the payload, and anything else is no note", () => {
    const note = { attempt_id: "a", in_doubt: true, unconfirmed: true };
    expect(readSendingNote({ sending: note })).toEqual(note);
    // One that does not say whether the message may have left: it may.
    expect(readSendingNote({ sending: { attempt_id: "a", in_doubt: false } })).toEqual({
      attempt_id: "a",
      in_doubt: false,
      unconfirmed: true,
    });
    for (const payload of [{}, { sending: null }, { sending: "x" }, { sending: { in_doubt: 1 } }]) {
      expect(readSendingNote(payload)).toBeNull();
    }
  });

  it("which tries may have delivered what: the noted ones, and a newest one nobody noted", () => {
    const tries = [
      { id: "t-3", edited: true },
      { id: "t-2", edited: true },
      { id: "t-1", edited: false },
    ];
    const read = (note: Parameters<typeof doubtfulTries>[0]["note"], of = tries) =>
      doubtfulTries({ newest: of[0] ?? null, tries: of, note, aiText: "the AI's" });
    const note = { attempt_id: "t-3", in_doubt: false, unconfirmed: true };
    expect(read({ ...note, tries: { "t-1": "the AI's", "t-2": "words" } })).toEqual([
      { id: "t-2", text: "words" },
      { id: "t-1", text: "the AI's" },
    ]);
    // The request that made the newest died: an edit's words are not known, the AI's are.
    expect(read({ ...note, attempt_id: "t-2", tries: {} })).toEqual([{ id: "t-3", text: null }]);
    expect(read(null, tries.slice(2))).toEqual([{ id: "t-1", text: "the AI's" }]);
    // A note from before the texts were kept.
    expect(read(note)).toEqual([{ id: "t-3", text: null }]);
    expect(read({ ...note, unconfirmed: false })).toEqual([]);
    expect(read(null, [])).toEqual([]);
  });

  it("the other texts a gateway is asked about: each once, never the one being sent", () => {
    const tries = [
      { id: "t-4", text: "b" },
      { id: "t-3", text: null },
      { id: "t-2", text: "b" },
      { id: "t-1", text: "a" },
    ];
    expect(otherTexts(tries, "c")).toEqual([
      { tryId: "t-4", text: "b" },
      { tryId: "t-1", text: "a" },
    ]);
    expect(otherTexts(tries, "b")).toEqual([{ tryId: "t-1", text: "a" }]);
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

  it("a sending says that the person was told the customer may have the message, or that nobody said", () => {
    for (const [schema, rest] of [
      [approveBodySchema, {}],
      [editBodySchema, { text: "x" }],
    ] as const) {
      const parsed = (over: Record<string, unknown>) =>
        schema.safeParse({ last_seen_message_id: SEEN, ...rest, ...over });
      expect(parsed({}).data?.send_unconfirmed_seen).toBe(false);
      expect(parsed({ send_unconfirmed_seen: true }).data?.send_unconfirmed_seen).toBe(true);
      expect(parsed({ send_unconfirmed_id: SEEN.toUpperCase() }).data?.send_unconfirmed_id).toBe(
        SEEN.toLowerCase(),
      );
      expect(parsed({ send_unconfirmed_id: "one" }).success).toBe(false);
      // Only the word itself: nothing that looks like a yes.
      for (const other of ["true", 1, null]) {
        expect(parsed({ send_unconfirmed_seen: other }).success).toBe(false);
      }
    }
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
