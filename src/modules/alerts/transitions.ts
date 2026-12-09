/**
 * The transition of an alert, for one rule and one scope. Pure: no database,
 * no clock.
 *
 * An alert is pending while a condition that needs several true evaluations
 * in a row has not had them all yet (it sends nothing and is not listed),
 * open once it has, and resolved when the condition clears. A pending alert
 * whose condition clears is dropped. A scope that was not observed this time
 * counts as not breached. A rule whose condition could not be read at all is
 * skipped before this function is called.
 */

import type { Observation } from "./conditions.js";

/** The pending or open alert of the scope, if there is one. */
export type CurrentAlert = null | { status: "pending"; breachCount: number } | { status: "open" };

export type TransitionDecision =
  /** No alert and no breach: nothing to write. */
  | { action: "none" }
  /** Create or update the pending alert with this breach count. */
  | { action: "pending"; breachCount: number }
  /** Open the alert (insert, or promote the pending one) with this breach count; a `fired` notice follows. */
  | { action: "open"; breachCount: number }
  /** Delete the pending alert. */
  | { action: "drop" }
  /** The open alert stays open. */
  | { action: "keep" }
  /** Resolve the open alert; a `resolved` notice follows. */
  | { action: "resolve" };

export interface TransitionInput {
  /** How many true evaluations in a row open an alert (`confirmationsOf`). */
  confirmations: number;
  current: CurrentAlert;
  /** The scope's observation; null or absent when it was not observed this time. */
  observation?: Pick<Observation, "breached"> | null;
}

export function decideTransition(input: TransitionInput): TransitionDecision {
  const { confirmations, current } = input;
  const breached = input.observation?.breached === true;

  if (current === null) {
    if (!breached) return { action: "none" };
    return confirmations <= 1
      ? { action: "open", breachCount: 1 }
      : { action: "pending", breachCount: 1 };
  }

  if (current.status === "pending") {
    if (!breached) return { action: "drop" };
    const breachCount = current.breachCount + 1;
    // `>=`: a threshold lowered while the alert was pending opens it at once.
    return breachCount >= confirmations
      ? { action: "open", breachCount }
      : { action: "pending", breachCount };
  }

  return breached ? { action: "keep" } : { action: "resolve" };
}
