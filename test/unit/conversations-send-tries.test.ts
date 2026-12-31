/**
 * What the tries at sending a person's message say: for how long one may
 * still be running at the gateway, and when nobody knows whether the customer
 * received a message. No database.
 */
import { describe, expect, it } from "vitest";

import {
  hasUnconfirmed,
  inDoubtForMs,
  messagesThatMayHaveArrived,
  secondsOf,
} from "@/modules/conversations/send-tries.js";
import type { SendTry, TryEnd } from "@/modules/conversations/writes.repository.js";

const TIMEOUT = 12_000;
/** The server's limit for a request, and the approvals' margin after it. */
const DOUBT = 42_000;

const sent: TryEnd = { kind: "sent", providerMessageId: "wamid.1", at: new Date(), name: null };
const failed = (code: string): TryEnd => ({ kind: "not_sent", code, name: null });

const tryOf = (end: TryEnd | null, over: Partial<SendTry> = {}): SendTry => ({
  id: "try-1",
  at: new Date("2027-01-05T12:00:00.000Z"),
  ageMs: 0,
  author: { kind: "user", userId: "m-1" },
  clientMessageId: "name-1",
  again: null,
  end,
  ...over,
});

describe("for how long a try may still be running", () => {
  it("one with no end, or that ended without a word, until the limit and the margin passed", () => {
    for (const end of [null, failed("UNKNOWN")]) {
      expect(inDoubtForMs(tryOf(end), TIMEOUT)).toBe(DOUBT);
      expect(inDoubtForMs(tryOf(end, { ageMs: 40_000 }), TIMEOUT)).toBe(2_000);
      expect(inDoubtForMs(tryOf(end, { ageMs: DOUBT }), TIMEOUT)).toBe(0);
      expect(inDoubtForMs(tryOf(end, { ageMs: 10 * DOUBT }), TIMEOUT)).toBe(0);
    }
  });

  it("one the gateway answered is over, whatever it answered", () => {
    for (const end of [
      sent,
      failed("META_UNAVAILABLE"),
      failed("RATE_LIMITED"),
      failed("SKIPPED"),
    ]) {
      expect(inDoubtForMs(tryOf(end), TIMEOUT)).toBe(0);
    }
  });

  it("is said in whole seconds, never none", () => {
    expect(secondsOf(1)).toBe(1);
    expect(secondsOf(1_001)).toBe(2);
  });
});

describe("whether nobody knows the end of a message", () => {
  it("one that died, or whose end the gateway could not say", () => {
    for (const end of [null, failed("UNKNOWN"), failed("META_UNAVAILABLE"), failed("INTERNAL")]) {
      expect(hasUnconfirmed([tryOf(end)])).toBe(true);
    }
  });

  it("not one that was sent, refused, or never left", () => {
    expect(hasUnconfirmed([])).toBe(false);
    for (const end of [sent, failed("META_REJECTED"), failed("RATE_LIMITED"), failed("SKIPPED")]) {
      expect(hasUnconfirmed([tryOf(end)])).toBe(false);
    }
  });

  it("a later try that delivered it clears it; a later refusal, or another message, does not", () => {
    expect(hasUnconfirmed([tryOf(sent), tryOf(failed("UNKNOWN"))])).toBe(false);
    expect(hasUnconfirmed([tryOf(failed("META_REJECTED")), tryOf(failed("UNKNOWN"))])).toBe(true);
    expect(hasUnconfirmed([tryOf(sent, { clientMessageId: "name-2" }), tryOf(null)])).toBe(true);
  });

  it("names once each message the customer may have, the ones known to have arrived included", () => {
    expect(
      messagesThatMayHaveArrived([
        tryOf(null),
        tryOf(failed("UNKNOWN")),
        tryOf(sent, { clientMessageId: "name-2" }),
        tryOf(failed("INTERNAL"), { clientMessageId: "name-2" }),
        tryOf(failed("INTERNAL"), { clientMessageId: "name-3" }),
        tryOf(failed("META_REJECTED"), { clientMessageId: "name-4" }),
        tryOf(failed("RATE_LIMITED"), { clientMessageId: "name-5" }),
      ]),
    ).toEqual(["name-1", "name-2", "name-3"]);
  });
});
