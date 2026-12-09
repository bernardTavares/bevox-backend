/**
 * Unit test: the transition of an alert for one rule and one scope
 * (src/modules/alerts/transitions.ts). Pure: no database, no clock.
 *
 * A scope that was not observed this time counts as not breached.
 */
import { describe, expect, it } from "vitest";

import { decideTransition } from "@/modules/alerts/transitions.js";

const breached = { breached: true };
const clear = { breached: false };

describe("decideTransition", () => {
  describe("with no alert", () => {
    it("opens on a breach when one confirmation is enough", () => {
      expect(decideTransition({ confirmations: 1, current: null, observation: breached })).toEqual({
        action: "open",
        breachCount: 1,
      });
    });

    it("starts a pending alert on a breach when two confirmations are needed", () => {
      expect(decideTransition({ confirmations: 2, current: null, observation: breached })).toEqual({
        action: "pending",
        breachCount: 1,
      });
    });

    it.each([
      ["not breached", clear],
      ["absent", null],
      ["undefined", undefined],
    ])("does nothing when the observation is %s", (_label, observation) => {
      for (const confirmations of [1, 2, 3]) {
        expect(decideTransition({ confirmations, current: null, observation })).toEqual({
          action: "none",
        });
      }
    });
  });

  describe("with a pending alert", () => {
    it("opens on the second breach when two confirmations are needed", () => {
      expect(
        decideTransition({
          confirmations: 2,
          current: { status: "pending", breachCount: 1 },
          observation: breached,
        }),
      ).toEqual({ action: "open", breachCount: 2 });
    });

    it("stays pending on the second breach when three confirmations are needed", () => {
      expect(
        decideTransition({
          confirmations: 3,
          current: { status: "pending", breachCount: 1 },
          observation: breached,
        }),
      ).toEqual({ action: "pending", breachCount: 2 });
    });

    it("opens on the third breach when three confirmations are needed", () => {
      expect(
        decideTransition({
          confirmations: 3,
          current: { status: "pending", breachCount: 2 },
          observation: breached,
        }),
      ).toEqual({ action: "open", breachCount: 3 });
    });

    it.each([
      ["not breached", clear],
      ["absent", null],
      ["undefined", undefined],
    ])("drops the pending alert when the observation is %s", (_label, observation) => {
      for (const confirmations of [2, 3]) {
        expect(
          decideTransition({
            confirmations,
            current: { status: "pending", breachCount: 1 },
            observation,
          }),
        ).toEqual({ action: "drop" });
      }
    });
  });

  describe("with an open alert", () => {
    it("keeps it on a breach", () => {
      for (const confirmations of [1, 2, 3]) {
        expect(
          decideTransition({ confirmations, current: { status: "open" }, observation: breached }),
        ).toEqual({ action: "keep" });
      }
    });

    it.each([
      ["not breached", clear],
      ["absent", null],
      ["undefined", undefined],
    ])("resolves it when the observation is %s", (_label, observation) => {
      for (const confirmations of [1, 2, 3]) {
        expect(
          decideTransition({ confirmations, current: { status: "open" }, observation }),
        ).toEqual({ action: "resolve" });
      }
    });
  });
});
