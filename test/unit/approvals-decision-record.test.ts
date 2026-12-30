/**
 * Unit — what a decision leaves on an answer and how it is read back
 * (src/modules/approvals/decision-record.ts), with no database.
 *
 * What must hold: an answer a person approved is told from one the AI sent
 * by itself, and a refused delivery from a run that failed; the mark names
 * who decided by an id and never by a name; whoever reads it learns whether
 * the decision was their own; a payload that is not a mark reads as none,
 * never as somebody's decision; an action that was made is found again by
 * the key of its proposal.
 */
import { describe, expect, it } from "vitest";

import {
  APPROVAL_STATES,
  approvalStateOf,
  decidedBy,
  decisionAuthorOf,
  decisionMark,
  madeActions,
  readDecision,
  withDecision,
  type DecisionMark,
} from "@/modules/approvals/decision-record.js";

const MEMBERSHIP = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e01";
const OTHER_MEMBERSHIP = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e02";
const PARTNER = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e03";
const PARTNER_PERSON = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e04";
const AT = new Date("2027-01-05T17:44:02.000Z");

const login = { kind: "user", userId: MEMBERSHIP } as const;
const person = { kind: "partner_person", partnerId: PARTNER, personId: PARTNER_PERSON } as const;

const sent = (over: Partial<DecisionMark> = {}): DecisionMark => ({
  action: "approved",
  outcome: "sent",
  at: AT.toISOString(),
  by: { kind: "user", id: MEMBERSHIP },
  actions: "run",
  ...over,
});

describe("the mark of a decision", () => {
  it("names who decided by the id the audit trail uses, never by a name", () => {
    expect(decisionAuthorOf(login)).toEqual({ kind: "user", id: MEMBERSHIP });
    expect(decisionAuthorOf(person)).toEqual({ kind: "partner_person", id: PARTNER_PERSON });
    // A login with no membership is nobody that can be named.
    expect(decisionAuthorOf({ kind: "user", userId: null })).toBeNull();
  });

  it("is built with the instant in UTC and only the fields of its decision", () => {
    expect(
      decisionMark({ action: "edited", outcome: "sent", at: AT, by: login, actions: "skip" }),
    ).toEqual({
      action: "edited",
      outcome: "sent",
      at: "2027-01-05T17:44:02.000Z",
      by: { kind: "user", id: MEMBERSHIP },
      actions: "skip",
    });
    expect(
      decisionMark({
        action: "rejected",
        outcome: "rejected",
        at: AT,
        by: person,
        reasonCode: "wrong_tone",
      }),
    ).toEqual({
      action: "rejected",
      outcome: "rejected",
      at: "2027-01-05T17:44:02.000Z",
      by: { kind: "partner_person", id: PARTNER_PERSON },
      reason_code: "wrong_tone",
    });
    expect(
      decisionMark({ action: "approved", outcome: "sent", at: AT, by: null, recovered: true }),
    ).toEqual({
      action: "approved",
      outcome: "sent",
      at: AT.toISOString(),
      by: null,
      recovered: true,
    });
  });

  it("is put in the payload beside what was there, and read back as written", () => {
    const payload = withDecision({ response_text: "kept", suggestion_type: "reply" }, sent());
    expect(payload).toEqual({
      response_text: "kept",
      suggestion_type: "reply",
      decision: sent(),
    });
    expect(readDecision(payload)).toEqual(sent());
  });

  it.each([
    ["no payload", null],
    ["a payload with no mark", { response_text: "x" }],
    ["a mark that is no object", { decision: "approved" }],
    ["an action nobody takes", { decision: { ...sent(), action: "liked" } }],
    ["an outcome nobody reaches", { decision: { ...sent(), outcome: "maybe" } }],
    ["an instant that is none", { decision: { ...sent(), at: "yesterday" } }],
    ["an author with no id", { decision: { ...sent(), by: { kind: "user" } } }],
    [
      "an author of a kind that decides nothing",
      { decision: { ...sent(), by: { kind: "partner", id: PARTNER } } },
    ],
    ["an approval that says it was rejected", { decision: { ...sent(), outcome: "rejected" } }],
    ["a rejection that says it was sent", { decision: { ...sent(), action: "rejected" } }],
  ])("%s reads as no decision", (_name, payload) => {
    expect(readDecision(payload)).toBeNull();
  });
});

describe("whose decision it was", () => {
  it("the caller's own, by the same kind and the same id", () => {
    expect(decidedBy(sent(), login)).toBe(true);
    expect(decidedBy(sent({ by: { kind: "partner_person", id: PARTNER_PERSON } }), person)).toBe(
      true,
    );
  });

  it("never somebody else's, and never when nobody is named", () => {
    expect(decidedBy(sent(), { kind: "user", userId: OTHER_MEMBERSHIP })).toBe(false);
    // The same id under the other kind is another author.
    expect(
      decidedBy(sent(), { kind: "partner_person", partnerId: PARTNER, personId: MEMBERSHIP }),
    ).toBe(false);
    expect(decidedBy(sent({ by: null }), login)).toBe(false);
    expect(decidedBy(null, login)).toBe(false);
    expect(decidedBy(sent(), { kind: "user", userId: null })).toBe(false);
  });
});

describe("the state of an answer", () => {
  const completedAt = new Date("2027-01-05T17:31:20.000Z");
  const state = (
    status: string,
    over: { resultPayload?: unknown; expiredByClock?: boolean; completedAt?: Date | null } = {},
  ) =>
    approvalStateOf({
      status,
      completedAt: over.completedAt === undefined ? completedAt : over.completedAt,
      resultPayload: over.resultPayload ?? { response_text: "x" },
      expiredByClock: over.expiredByClock ?? false,
    });

  it("waits until its hour, and is expired from that instant on, swept or not", () => {
    expect(state("waiting_approval")).toBe("waiting");
    expect(state("waiting_approval", { expiredByClock: true })).toBe("expired");
    expect(state("expired")).toBe("expired");
  });

  it("was sent only when a person approved it: what the AI sent by itself never waited", () => {
    expect(state("done", { resultPayload: withDecision({}, sent()) })).toBe("sent");
    expect(state("done", { resultPayload: { delivery: { status: "sent" } } })).toBeNull();
  });

  it("was not delivered only when an approved answer was refused: a failed run never waited", () => {
    const refused = withDecision({}, sent({ outcome: "not_delivered" }));
    expect(state("error", { resultPayload: refused })).toBe("not_delivered");
    expect(state("error", { resultPayload: { failure_reason: "delivery_failed" } })).toBeNull();
  });

  it("was rejected, with the mark or with none (a rejection from before the mark)", () => {
    expect(
      state("rejected", {
        resultPayload: withDecision({}, sent({ action: "rejected", outcome: "rejected" })),
      }),
    ).toBe("rejected");
    expect(state("rejected")).toBe("rejected");
  });

  it("was cancelled only when it had come to wait: one cancelled while it ran never did", () => {
    expect(state("cancelled")).toBe("cancelled");
    expect(state("cancelled", { completedAt: null })).toBeNull();
  });

  it.each(["pending", "dispatching", "processing", "completing", "timeout", "dead_letter", "?"])(
    "%s never waited for a person",
    (status) => {
      expect(state(status)).toBeNull();
    },
  );

  it("is one of the states the contract names", () => {
    expect([...APPROVAL_STATES]).toEqual([
      "waiting",
      "sent",
      "rejected",
      "expired",
      "not_delivered",
      "cancelled",
    ]);
  });
});

describe("the actions a decision made", () => {
  it("are found by the key of their proposal, with the appointment each made", () => {
    const made = madeActions({
      proposal_execution: {
        status: "partial",
        results: [
          { action: "cancel-appointment", status: "success", idempotency_key: "k-1" },
          {
            action: "create-appointment",
            status: "success",
            appointment_id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09",
            idempotency_key: "k-2",
          },
          { action: "create-appointment", status: "slot_conflict", idempotency_key: "k-3" },
          { action: "send-message", status: "deferred", idempotency_key: "k-4" },
        ],
      },
    });
    expect([...made.entries()]).toEqual([
      ["k-1", { appointment_id: null }],
      ["k-2", { appointment_id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09" }],
    ]);
  });

  it.each([
    ["no payload", null],
    ["no results", { proposal_execution: {} }],
    ["results that are no list", { proposal_execution: { results: "all" } }],
    ["an entry with no key", { proposal_execution: { results: [{ status: "success" }] } }],
  ])("none with %s", (_name, payload) => {
    expect(madeActions(payload).size).toBe(0);
  });
});
