/**
 * The names a message is handed to the gateway under when a person chose to
 * send it again: the choice's own, always, and before it the ones under which
 * the gateway may still know that the message arrived. No database.
 */
import { describe, expect, it } from "vitest";

import {
  endedOpen,
  mayHaveArrived,
  mayStillRun,
  notConfirmed,
  safeToAskAgain,
} from "@/modules/channels/metaapi/send-codes.js";
import { namesToSendAgain, type NamedTry } from "@/modules/channels/metaapi/send-names.js";

const tryOf = (
  id: string,
  end: string | "sent" | null,
  over: { again?: string; name?: string } = {},
): NamedTry => ({
  id,
  again: over.again ?? null,
  end: end === null ? null : { code: end === "sent" ? null : end, name: over.name ?? null },
});

describe("the names of a message chosen again", () => {
  it.each(["SEND_OUTCOME_UNKNOWN", "META_UNAVAILABLE", "INTERNAL", "META_REJECTED"])(
    "after the gateway's word (%s) only the choice's own: the first name is spent",
    (code) => {
      expect(namesToSendAgain([tryOf("t1", code)], "t1")).toEqual(["t1"]);
    },
  );

  it.each(["UNKNOWN", "IDEMPOTENCY_IN_PROGRESS"])(
    "with no word of the end (%s), the name it was asked under first",
    (code) => {
      expect(namesToSendAgain([tryOf("t1", code)], "t1")).toEqual([null, "t1"]);
      const second = tryOf("t2", code, { again: "t1", name: "t1" });
      expect(namesToSendAgain([second, tryOf("t1", "INTERNAL")], "t2")).toEqual(["t1", "t2"]);
    },
  );

  it("of a try whose request died, every name it may have got to", () => {
    const died = tryOf("t2", null, { again: "t1" });
    expect(namesToSendAgain([tryOf("t1", null)], "t1")).toEqual([null, "t1"]);
    expect(namesToSendAgain([died, tryOf("t1", "UNKNOWN")], "t2")).toEqual([null, "t1", "t2"]);
    expect(namesToSendAgain([died, tryOf("t1", "SEND_OUTCOME_UNKNOWN")], "t2")).toEqual([
      "t1",
      "t2",
    ]);
  });

  it("a try that is not known, or a trail that goes round, still has the choice's own", () => {
    expect(namesToSendAgain([], "t1")).toEqual(["t1"]);
    const round = [tryOf("t1", null, { again: "t2" }), tryOf("t2", null, { again: "t1" })];
    expect(namesToSendAgain(round, "t1").at(-1)).toBe("t1");
  });
});

describe("what each answer of the gateway says of a message", () => {
  // Code, may have arrived, may still be running, ends with nothing decided, safe under the same name.
  it.each([
    ["SEND_OUTCOME_UNKNOWN", true, false, true, false],
    ["IDEMPOTENCY_IN_PROGRESS", true, true, true, true],
    ["UNKNOWN", true, true, true, false],
    // From today's gateway it may be a doubt, and nothing tells the two apart.
    ["META_UNAVAILABLE", true, false, true, false],
    ["INTERNAL", true, false, true, false],
    ["RATE_LIMITED", false, false, true, true],
    ["IDEMPOTENCY_CONFLICT", true, false, false, false],
    ["META_REJECTED", false, false, false, false],
    ["CONFLICT", false, false, false, false],
  ] as const)("%s", (code, arrived, running, open, safe) => {
    expect([
      mayHaveArrived(code),
      mayStillRun(code),
      endedOpen(code),
      safeToAskAgain(code),
    ]).toEqual([arrived, running, open, safe]);
    expect(notConfirmed(code)).toBe(arrived && code !== "IDEMPOTENCY_CONFLICT");
  });
});
