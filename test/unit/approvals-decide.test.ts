/**
 * Unit — the steps of deciding an answer (src/modules/approvals/decide.ts),
 * with every collaborator replaced (test/unit/helpers/decide-doubles.ts): no
 * database, no gateway. The races are in the integration test; here, the
 * order of the steps and what each end writes.
 *
 * What must hold: nothing is booked when the message cannot go; nothing is
 * sent when an action was not made; a gateway that does not confirm leaves
 * the answer waiting; a channel that refuses ends it and hands the
 * conversation to the team, in the transaction that ends it; an answer
 * already with the channel is recorded and never sent again; the end is
 * written once, with who decided.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/modules/approvals/decide.repository.js", async () =>
  (await import("./helpers/decide-doubles.js")).decideRepositoryDouble(),
);
vi.mock("@/modules/approvals/repository.js", async () =>
  (await import("./helpers/decide-doubles.js")).approvalsRepositoryDouble(),
);
vi.mock("@/modules/conversations/thread.js", async () =>
  (await import("./helpers/decide-doubles.js")).threadDouble(),
);
vi.mock("@/modules/agenda/repository.js", async () =>
  (await import("./helpers/decide-doubles.js")).agendaRepositoryDouble(),
);
vi.mock("@/db/client.js", () => ({ getDb: () => "the pool" }));
vi.mock("@/modules/channels/metaapi/repository.js", async () =>
  (await import("./helpers/decide-doubles.js")).metaApiRepositoryDouble(),
);
vi.mock("@/modules/conversations/owner.js", async () =>
  (await import("./helpers/decide-doubles.js")).ownerDouble(),
);
vi.mock("@/modules/orchestration/guard.js", async () =>
  (await import("./helpers/decide-doubles.js")).guardDouble(),
);
vi.mock("@/modules/orchestration/repository.js", async () =>
  (await import("./helpers/decide-doubles.js")).orchestrationRepositoryDouble(),
);
vi.mock("@/modules/realtime/publish.js", async () =>
  (await import("./helpers/decide-doubles.js")).realtimeDouble(),
);
vi.mock("@/config/env.js", async () => (await import("./helpers/decide-doubles.js")).envDouble());
vi.mock("@/shared/logger.js", async () =>
  (await import("./helpers/decide-doubles.js")).loggerDouble(),
);
vi.mock("@/integration/harness-callbacks.repository.js", async () => {
  const { doubles } = await import("./helpers/decide-doubles.js");
  return { handoffAiConversationToQueue: doubles.handoffAiConversationToQueue };
});
vi.mock("@/modules/executions/seams.js", async () => {
  const { doubles } = await import("./helpers/decide-doubles.js");
  return { deliverToChannel: doubles.deliverToChannel, executeProposals: doubles.executeProposals };
});

import {
  rejectAnswer,
  sendAnswer,
  sendsInFlightNow,
  settleSentAnswer,
  settleSentAnswers,
} from "@/modules/approvals/decide.js";
import { MAX_SENDS_IN_FLIGHT } from "@/modules/approvals/decide-policy.js";
import { readDecision } from "@/modules/approvals/decision-record.js";
import type { DeliveryResult } from "@/modules/executions/seams.js";
import { errors } from "@/shared/errors.js";

import {
  ANSWER_ID,
  CONVERSATION,
  MEMBERSHIP,
  ORG,
  SENT,
  TX,
  calledInOrder,
  callerOf,
  doubles,
  eventOf,
  resetDecideDoubles,
  scene,
  waitingAnswer,
  wroteAgo,
} from "./helpers/decide-doubles.js";

const SEEN = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21";
const BOOKING = { action: "create-appointment", params: {}, idempotency_key: "k-book" };
const CANCEL = { action: "cancel-appointment", params: {}, idempotency_key: "k-cancel" };

const approve = (over: Partial<Parameters<typeof sendAnswer>[0]> = {}) =>
  sendAnswer({
    organizationId: ORG,
    approvalId: ANSWER_ID,
    caller: callerOf(),
    actions: "run",
    lastSeenMessageId: SEEN,
    ...over,
  });
const reject = (over: Partial<Parameters<typeof rejectAnswer>[0]> = {}) =>
  rejectAnswer({
    organizationId: ORG,
    approvalId: ANSWER_ID,
    caller: callerOf(),
    reasonCode: "wrong_tone",
    lastSeenMessageId: SEEN,
    ...over,
  });

/** The refusal a decision threw: its code and its details. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const e = err as { code?: string; httpStatus?: number; details?: Record<string, unknown> };
    return { code: e.code, status: e.httpStatus, details: e.details };
  }
  throw new Error("expected a refusal");
}

const withProposals = (...proposals: unknown[]) => {
  scene.answer = waitingAnswer({ resultPayload: { response_text: "ok", proposals } });
};
const finished = () =>
  doubles.finishAnswer.mock.calls[0]?.[1] as
    | { status: string; resultPayload: Record<string, unknown> }
    | undefined;

beforeEach(() => {
  resetDecideDoubles();
});

describe("an approval, step by step", () => {
  it("sends the AI's text and writes the end once, in the lock's transaction, with who decided", async () => {
    const answer = await approve();

    expect(answer).toEqual({
      id: ANSWER_ID,
      state: "sent",
      actions: [],
      conversation_owner: "ai",
      send_unconfirmed: false,
      decided_at: expect.any(String),
      // The same instant, on the business's clock.
      decided_day: answer.decided_at.slice(0, 10),
      decided_time: answer.decided_at.slice(11, 16),
    });
    expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(doubles.deliverToChannel).toHaveBeenCalledWith({
      organizationId: ORG,
      conversationId: CONVERSATION,
      responseText: "ok",
      executionId: ANSWER_ID,
      // A person can press again: the server does not repeat a try that may have delivered.
      retryOn: "not_sent_only",
    });
    expect(doubles.finishAnswer).toHaveBeenCalledTimes(1);
    expect(doubles.finishAnswer.mock.calls[0]![0]).toBe(TX);
    expect(finished()).toMatchObject({
      status: "done",
      organizationId: ORG,
      approvalId: ANSWER_ID,
    });
    expect(readDecision(finished()!.resultPayload)).toMatchObject({
      action: "approved",
      outcome: "sent",
      by: { kind: "user", id: MEMBERSHIP },
      actions: "run",
    });
    expect(finished()!.resultPayload).toMatchObject({
      response_text: "ok",
      delivery: { status: "sent", provider_message_id: "wamid.1" },
    });
    // The conversation is released in the same transaction as the end.
    expect(doubles.releaseConversationGuard).toHaveBeenCalledWith(ANSWER_ID, "done", TX);
    expect(eventOf("execution.approved")).toEqual({
      tx: TX,
      input: expect.objectContaining({
        organizationId: ORG,
        approvalId: ANSWER_ID,
        author: { kind: "user", userId: MEMBERSHIP },
        after: {
          final_status: "done",
          outcome: "sent",
          edited: false,
          actions: "run",
          delivery_status: "sent",
        },
      }),
    });
  });

  it("records the try before the gateway is called, outside the lock's transaction", async () => {
    await approve();
    expect(eventOf("execution.send_attempted")).toEqual({
      tx: null,
      input: expect.objectContaining({
        author: { kind: "user", userId: MEMBERSHIP },
        after: { edited: false, actions: "run" },
      }),
    });
    expect(calledInOrder("insertAnswerEvent", "deliverToChannel", "finishAnswer")).toEqual([
      "insertAnswerEvent",
      "deliverToChannel",
      "finishAnswer",
    ]);
  });

  it("after the commit, settles what arrived meanwhile and announces the new status", async () => {
    await approve();
    expect(doubles.settlePendingWindow).toHaveBeenCalledWith(ANSWER_ID);
    expect(doubles.publishExecutionUpdated).toHaveBeenCalledWith(ORG, ANSWER_ID, "done");
    expect(calledInOrder("finishAnswer", "settlePendingWindow", "publishExecutionUpdated")).toEqual(
      ["finishAnswer", "settlePendingWindow", "publishExecutionUpdated"],
    );
  });

  it("an edit sends the person's text and keeps it as the answer's", async () => {
    await approve({ text: "the person's own words" });
    expect(doubles.deliverToChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        responseText: "the person's own words",
        // Kept in the conversation as that person's message, not as the AI's.
        writtenBy: MEMBERSHIP,
      }),
    );
    expect(finished()!.resultPayload["response_text"]).toBe("the person's own words");
    expect(readDecision(finished()!.resultPayload)).toMatchObject({ action: "edited" });
    // The record says it was edited, never the text.
    const event = eventOf("execution.edited")!;
    expect(event.input["after"]).toMatchObject({ edited: true });
    expect(JSON.stringify(event.input)).not.toContain("own words");
  });

  it("names who approved as the author of what the actions write", async () => {
    withProposals(BOOKING);
    doubles.executeProposals.mockResolvedValue({
      status: "executed",
      results: [
        {
          action: "create-appointment",
          status: "success",
          appointment_id: "appointment-1",
          idempotency_key: "k-book",
        },
      ],
    });
    const answer = await approve();
    expect(doubles.executeProposals).toHaveBeenCalledWith({
      organizationId: ORG,
      executionId: ANSWER_ID,
      conversationId: CONVERSATION,
      proposals: [BOOKING],
      author: { kind: "user", userId: MEMBERSHIP },
    });
    expect(answer.actions).toEqual([
      { type: "book", outcome: "done", appointment_id: "appointment-1" },
    ]);
    expect(calledInOrder("executeProposals", "deliverToChannel")).toEqual([
      "executeProposals",
      "deliverToChannel",
    ]);
  });

  it("the login's id travels only for the refund of the older routes, and is never recorded", async () => {
    withProposals(BOOKING);
    await approve({ caller: callerOf("operator", { loginId: "login_of_the_approver" }) });
    expect(doubles.executeProposals).toHaveBeenCalledWith(
      expect.objectContaining({ approverClerkUserId: "login_of_the_approver" }),
    );
    const written = JSON.stringify([
      doubles.finishAnswer.mock.calls,
      doubles.insertAnswerEvent.mock.calls,
    ]);
    expect(written).not.toContain("login_of_the_approver");
  });

  it("leaving the actions out runs none of them", async () => {
    withProposals(BOOKING);
    const answer = await approve({ actions: "skip", text: "nothing was booked" });
    expect(doubles.executeProposals).not.toHaveBeenCalled();
    expect(answer.actions).toEqual([{ type: "book", outcome: "skipped", appointment_id: null }]);
    expect(readDecision(finished()!.resultPayload)).toMatchObject({ actions: "skip" });
  });
});

describe("where an answer stands, under its lock", () => {
  it("is read on the transaction that holds the lock, never through a second connection", async () => {
    for (const decide of [() => approve(), () => reject()]) {
      resetDecideDoubles();
      await decide();
      for (const name of [
        "findApproval",
        "readSendEvidence",
        "readSendAttempts",
        "lastCustomerMessages",
        "recordedAfter",
      ] as const) {
        expect(
          doubles[name].mock.calls.map((call: unknown[]) => call[0]),
          name,
        ).toEqual([TX]);
      }
      for (const name of ["findExecutionDeliveryContext", "findMetaApiTenant"] as const) {
        expect(
          doubles[name].mock.calls.map((call: unknown[]) => call[1]),
          name,
        ).toEqual([TX]);
      }
    }
  });
});

describe("what stops an approval, with nothing sent", () => {
  it.each([
    [
      "sent",
      "done",
      {
        decision: { action: "approved", outcome: "sent", at: "2027-01-05T17:44:02.000Z", by: null },
      },
    ],
    ["rejected", "rejected", {}],
    ["expired", "expired", {}],
  ] as const)("an answer already %s", async (state, status, payload) => {
    scene.answer = waitingAnswer({ status, resultPayload: payload });
    expect(await refusal(approve())).toEqual({
      code: "APPROVAL_NOT_WAITING",
      status: 409,
      details: { approval_id: ANSWER_ID, state },
    });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
  });

  it("an answer whose hour has passed, though no sweep wrote it yet", async () => {
    scene.answer = waitingAnswer({ completedAt: new Date(Date.now() - 24 * 3600_000) });
    expect((await refusal(approve())).details).toEqual({
      approval_id: ANSWER_ID,
      state: "expired",
    });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
  });

  it("an execution that never waited: none at all, and the older routes' 409", async () => {
    scene.answer = waitingAnswer({ status: "done" });
    expect(await refusal(approve())).toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(await refusal(approve({ olderRoute: true, lastSeenMessageId: undefined }))).toEqual({
      code: "APPROVAL_NOT_WAITING",
      status: 409,
      details: { approval_id: ANSWER_ID, state: null },
    });
  });

  it.each([
    ["queue", "queue"],
    ["user", "person"],
  ])("a conversation the team has (%s)", async (ownerType, owner) => {
    scene.conversation.owner = ownerType;
    expect(await refusal(approve())).toEqual({
      code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
      status: 409,
      details: { approval_id: ANSWER_ID, conversation_id: CONVERSATION, owner },
    });
    expect(doubles.executeProposals).not.toHaveBeenCalled();
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
  });

  it("the customer wrote after what the person saw", async () => {
    doubles.recordedAfter.mockResolvedValue({ known: true, fromCustomer: 2, fromAnyone: 3 });
    expect(await refusal(approve())).toEqual({
      code: "APPROVAL_CONVERSATION_MOVED",
      status: 409,
      details: { approval_id: ANSWER_ID, conversation_id: CONVERSATION, newer_messages: 2 },
    });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
  });

  describe("a try before it that the customer may have received", () => {
    const TRIED = {
      id: "attempt-1",
      // Long enough ago for the gateway not to be running it still.
      at: new Date(Date.now() - 600_000),
      author: null,
      edited: false,
      actions: "run" as const,
      again: null,
      end: null,
    };
    beforeEach(() => {
      withProposals(BOOKING);
      doubles.readSendAttempts.mockResolvedValue([TRIED]);
    });

    it.each([
      ["an approval", {}],
      ["an edit", { text: "another text" }],
      ["one that leaves the actions out", { actions: "skip" as const }],
      // They cannot say that the person was told.
      ["the older routes", { olderRoute: true, lastSeenMessageId: undefined }],
    ])("%s by who was not told is refused before anything is done", async (_name, over) => {
      expect(await refusal(approve(over))).toEqual({
        code: "APPROVAL_SEND_UNCONFIRMED",
        status: 409,
        details: { approval_id: ANSWER_ID },
      });
      expect(doubles.executeProposals).not.toHaveBeenCalled();
      expect(doubles.deliverToChannel).not.toHaveBeenCalled();
      expect(doubles.finishAnswer).not.toHaveBeenCalled();
      expect(doubles.saveWaitingPayload).not.toHaveBeenCalled();
      expect(doubles.insertAnswerEvent).not.toHaveBeenCalled();
    });

    it("goes for who was told", async () => {
      expect(await approve({ unconfirmedSeen: true })).toMatchObject({ state: "sent" });
      expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
    });

    it("is asked about last: what stops the message anyway is said first", async () => {
      doubles.findMetaApiTenant.mockResolvedValue(null);
      expect(await refusal(approve())).toMatchObject({ code: "MESSAGE_CANNOT_BE_SENT" });
    });

    it("being told lets nobody send while that try may still be running", async () => {
      doubles.readSendAttempts.mockResolvedValue([{ ...TRIED, at: new Date(Date.now() - 5_000) }]);
      expect(await refusal(approve({ unconfirmedSeen: true }))).toMatchObject({
        code: "APPROVAL_BEING_DECIDED",
      });
      expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    });

    it("one the gateway said it did not send is no doubt, and nobody is asked", async () => {
      scene.answer = waitingAnswer({
        resultPayload: {
          response_text: "ok",
          sending: { attempt_id: "attempt-1", in_doubt: false, unconfirmed: false },
        },
      });
      expect(await approve()).toMatchObject({ state: "sent" });
    });

    it("rejecting sends nothing, and is not refused for it", async () => {
      expect(await reject()).toMatchObject({ state: "rejected" });
    });
  });

  it("a message seen that is none of this conversation is a bad request", async () => {
    doubles.recordedAfter.mockResolvedValue({ known: false, fromCustomer: 0, fromAnyone: 0 });
    expect(await refusal(approve())).toMatchObject({ code: "INVALID_INPUT", status: 400 });
  });

  it("the older routes are not asked what was seen", async () => {
    await approve({ olderRoute: true, lastSeenMessageId: undefined });
    expect(doubles.recordedAfter).not.toHaveBeenCalled();
    expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "no text",
      (): void => {
        scene.answer = waitingAnswer({ resultPayload: { response_text: " " } });
      },
      "empty_text",
    ],
    [
      "no number",
      () =>
        doubles.findExecutionDeliveryContext.mockResolvedValue({
          channelConnectionId: "c",
          provider: "whatsapp",
          externalAccountId: null,
          customerPhone: null,
          customerId: "x",
          conversationKey: "key-1",
        }),
      "no_recipient",
    ],
    [
      "the channel not connected",
      () => doubles.findMetaApiTenant.mockResolvedValue(null),
      "channel_not_connected",
    ],
    [
      "the conversation's connection down",
      (): void => {
        scene.conversation.channelStatus = "error";
      },
      "channel_not_connected",
    ],
    [
      "the channel's window closed",
      () => doubles.lastCustomerMessages.mockResolvedValue(wroteAgo(24 * 3600_000)),
      "window_closed",
    ],
    [
      "no message of the customer to count the window from",
      () => doubles.lastCustomerMessages.mockResolvedValue(new Map()),
      "window_closed",
    ],
  ] as const)(
    "%s: nothing is booked, since the message cannot go",
    async (_name, arrange, reason) => {
      withProposals(BOOKING);
      arrange();
      expect(await refusal(approve())).toEqual({
        code: "MESSAGE_CANNOT_BE_SENT",
        status: 409,
        details: { reason, conversation_id: CONVERSATION },
      });
      expect(doubles.executeProposals).not.toHaveBeenCalled();
      expect(doubles.deliverToChannel).not.toHaveBeenCalled();
      expect(doubles.finishAnswer).not.toHaveBeenCalled();
    },
  );

  it("an action that was not made: what was made is kept on the answer, which goes on waiting", async () => {
    withProposals(CANCEL, BOOKING);
    const results = [
      { action: "cancel-appointment", status: "success" as const, idempotency_key: "k-cancel" },
      {
        action: "create-appointment",
        status: "slot_conflict" as const,
        reason: "slot_taken" as const,
        idempotency_key: "k-book",
      },
    ];
    doubles.executeProposals.mockResolvedValue({ status: "executed", results });

    expect(await refusal(approve())).toEqual({
      code: "APPROVAL_ACTION_FAILED",
      status: 409,
      // The action in words, and that half of the answer was made.
      details: { approval_id: ANSWER_ID, action: "book", reason: "slot_taken", partial: true },
    });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
    expect(doubles.saveWaitingPayload).toHaveBeenCalledWith(
      TX,
      ANSWER_ID,
      expect.objectContaining({ proposal_execution: { status: "executed", results } }),
    );
    // No try at sending was recorded: none was made.
    expect(eventOf("execution.send_attempted")).toBeNull();
  });

  it("an answer that charges or refunds, for anybody below an admin", async () => {
    withProposals({ action: "create-refund", params: {}, idempotency_key: "k-refund" });
    expect(await refusal(approve())).toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      details: { required_role: "admin" },
    });
    expect(doubles.executeProposals).not.toHaveBeenCalled();
    await approve({ caller: callerOf("admin") });
    expect(doubles.executeProposals).toHaveBeenCalledTimes(1);
  });

  it("a caller below the reception, whatever mounted the route", async () => {
    expect(await refusal(approve({ caller: callerOf("professional_viewer") }))).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "operator" },
    });
    expect(doubles.withAnswerLock).not.toHaveBeenCalled();
  });

  it("another request deciding it at this instant", async () => {
    doubles.withAnswerLock.mockRejectedValue(errors.approvalBeingDecided(ANSWER_ID));
    expect(await refusal(approve())).toMatchObject({ code: "APPROVAL_BEING_DECIDED", status: 409 });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    expect(sendsInFlightNow()).toBe(0);
  });
});

describe("how a sending may end", () => {
  const exhausted = (error_code: string): DeliveryResult => ({
    status: "failed_retryable_exhausted",
    channel: "whatsapp",
    error_code,
    last_error_message: "a sentence of the gateway",
    attempt_count: 1,
    // As the delivery says it: only the gateway's own limit sends nothing for sure.
    ...(error_code === "RATE_LIMITED" ? {} : { send_unconfirmed: true as const }),
  });

  it("no word from the gateway: 502, the answer waits, and the try stays in doubt", async () => {
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-9", at: new Date() });
    doubles.deliverToChannel.mockResolvedValue(exhausted("UNKNOWN"));

    const refused = await refusal(approve());
    expect(refused).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", status: 502 });
    // The person is told that it is not known whether the message left.
    expect(refused.details?.["send_unconfirmed"]).toBe(true);
    expect(refused.details?.["retry_after_seconds"]).toBeGreaterThan(30);
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
    expect(doubles.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(doubles.releaseConversationGuard).not.toHaveBeenCalled();
    expect(doubles.publishExecutionUpdated).not.toHaveBeenCalled();
    expect(doubles.saveWaitingPayload).toHaveBeenCalledWith(
      TX,
      ANSWER_ID,
      expect.objectContaining({
        // With the text that may have arrived, by the try that sent it.
        sending: {
          attempt_id: "attempt-9",
          in_doubt: true,
          unconfirmed: true,
          tries: { "attempt-9": "ok" },
        },
      }),
    );
    expect(eventOf("execution.approved")).toBeNull();
  });

  it.each([
    // The channel did not answer the gateway, or it failed after the channel took the message.
    ["META_UNAVAILABLE", true],
    ["INTERNAL", true],
    // Its own limit: the only end that says that nothing was sent.
    ["RATE_LIMITED", false],
  ])(
    "the gateway answered %s: 502, the answer waits, the try is over, and the message may have left: %s",
    async (code, unconfirmed) => {
      doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-9", at: new Date() });
      doubles.deliverToChannel.mockResolvedValue(exhausted(code));
      const refused = await refusal(approve());
      expect(refused).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", status: 502 });
      expect(refused.details).toEqual(unconfirmed ? { send_unconfirmed: true } : undefined);
      expect(doubles.finishAnswer).not.toHaveBeenCalled();
      expect(doubles.saveWaitingPayload).toHaveBeenCalledWith(
        TX,
        ANSWER_ID,
        expect.objectContaining({
          sending: {
            attempt_id: "attempt-9",
            in_doubt: false,
            unconfirmed,
            tries: unconfirmed ? { "attempt-9": "ok" } : {},
          },
        }),
      );
    },
  );

  it("what is not known of an earlier try is still not known after one that sent nothing", async () => {
    doubles.readSendAttempts.mockResolvedValue([
      {
        id: "attempt-1",
        at: new Date(Date.now() - 600_000),
        author: null,
        edited: false,
        actions: "run",
        again: null,
        end: null,
      },
    ]);
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-2", at: new Date() });
    doubles.deliverToChannel.mockResolvedValue(exhausted("RATE_LIMITED"));
    const told = { unconfirmedSeen: true };
    expect((await refusal(approve(told))).details).toEqual({ send_unconfirmed: true });
    doubles.deliverToChannel.mockResolvedValue({ status: "skipped_missing_recipient" });
    await refusal(approve(told));
    for (const [, , payload] of doubles.saveWaitingPayload.mock.calls) {
      expect(payload["sending"]).toEqual({
        attempt_id: "attempt-2",
        in_doubt: false,
        unconfirmed: true,
        tries: { "attempt-1": "ok" },
      });
    }
    expect(doubles.saveWaitingPayload).toHaveBeenCalledTimes(2);
  });

  it("the channel refused it: the answer is over, and the team takes the conversation in the same transaction", async () => {
    doubles.deliverToChannel.mockResolvedValue({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "a sentence of the gateway",
    });

    const answer = await approve();
    expect(answer).toMatchObject({ state: "not_delivered", conversation_owner: "queue" });
    expect(finished()).toMatchObject({ status: "error" });
    expect(readDecision(finished()!.resultPayload)).toMatchObject({
      action: "approved",
      outcome: "not_delivered",
      by: { kind: "user", id: MEMBERSHIP },
    });
    // Codes only: the gateway's sentence is not kept.
    expect(finished()!.resultPayload["delivery"]).toEqual({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
    });
    expect(doubles.handoffAiConversationToQueue).toHaveBeenCalledWith(
      {
        organizationId: ORG,
        conversationId: CONVERSATION,
        executionId: ANSWER_ID,
        action: "conversation.handoff_execution_failed",
        reason: "delivery_failed",
      },
      TX,
    );
    // Handed off before the release, so what the customer wrote meanwhile is not dispatched to the AI.
    expect(
      calledInOrder("finishAnswer", "handoffAiConversationToQueue", "releaseConversationGuard"),
    ).toEqual(["finishAnswer", "handoffAiConversationToQueue", "releaseConversationGuard"]);
    expect(doubles.releaseConversationGuard).toHaveBeenCalledWith(ANSWER_ID, "error", TX);
    expect(doubles.publishExecutionUpdated).toHaveBeenCalledWith(ORG, ANSWER_ID, "error");
    expect(eventOf("execution.approved")!.input["after"]).toMatchObject({
      final_status: "error",
      outcome: "not_delivered",
      delivery_status: "failed_rejected",
    });
  });

  it("refused after a try that may have arrived: the end goes on saying that nobody knows", async () => {
    const refuses = {
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "x",
    } as const;
    doubles.deliverToChannel.mockResolvedValue(refuses);
    // With no such try, the customer has nothing and that is what is said.
    expect(await approve()).toMatchObject({ state: "not_delivered", send_unconfirmed: false });
    expect(finished()!.resultPayload["sending"]).toMatchObject({ unconfirmed: false });
    expect(eventOf("execution.approved")!.input["after"]).not.toHaveProperty("send_unconfirmed");

    resetDecideDoubles();
    doubles.deliverToChannel.mockResolvedValue(refuses);
    doubles.readSendAttempts.mockResolvedValue([
      {
        id: "attempt-1",
        at: new Date(Date.now() - 600_000),
        author: null,
        edited: false,
        actions: "run",
        again: null,
        end: null,
      },
    ]);
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-2", at: new Date() });
    expect(await approve({ unconfirmedSeen: true })).toMatchObject({
      state: "not_delivered",
      send_unconfirmed: true,
    });
    expect(finished()!.resultPayload["sending"]).toEqual({
      attempt_id: "attempt-2",
      in_doubt: false,
      unconfirmed: true,
      tries: { "attempt-1": "ok" },
    });
    expect(eventOf("execution.approved")!.input["after"]).toMatchObject({
      outcome: "not_delivered",
      send_unconfirmed: true,
    });
    // And the team gets the conversation for that reason, not for a message that failed.
    expect(doubles.handoffAiConversationToQueue).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "delivery_unconfirmed" }),
      TX,
    );
  });

  it("a conversation a person took meanwhile stays with that person", async () => {
    doubles.deliverToChannel.mockResolvedValue({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "META_REJECTED",
      error_message: "x",
    });
    doubles.handoffAiConversationToQueue.mockResolvedValue(false);
    expect(await approve()).toMatchObject({ state: "not_delivered", conversation_owner: "ai" });
  });

  it.each([
    [{ status: "skipped_empty_text" }, "MESSAGE_CANNOT_BE_SENT", "empty_text"],
    [{ status: "skipped_missing_recipient" }, "MESSAGE_CANNOT_BE_SENT", "no_recipient"],
    [
      { status: "skipped_missing_tenant", organization_id: ORG },
      "MESSAGE_CANNOT_BE_SENT",
      "channel_not_connected",
    ],
  ] as const)(
    "a delivery that sent nothing ($status) is never an answer that was sent",
    async (delivery, code, reason) => {
      doubles.deliverToChannel.mockResolvedValue(delivery as DeliveryResult);
      expect(await refusal(approve())).toMatchObject({ code, details: { reason } });
      expect(doubles.finishAnswer).not.toHaveBeenCalled();
      expect(doubles.releaseConversationGuard).not.toHaveBeenCalled();
    },
  );

  it("the organization was disabled meanwhile: nothing sent, and its own refusal", async () => {
    doubles.deliverToChannel.mockResolvedValue({
      status: "skipped_organization_disabled",
      organization_id: ORG,
    });
    expect(await refusal(approve())).toMatchObject({ code: "ORGANIZATION_DISABLED", status: 403 });
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
  });
});

describe("an answer that is already with the channel is never sent again", () => {
  const earlier = {
    id: "attempt-1",
    // Long enough ago for the gateway not to be running it still.
    at: new Date(Date.now() - 600_000),
    author: { kind: "user" as const, userId: "membership-of-who-sent" },
    edited: true,
    actions: "skip" as const,
    again: null,
    end: null,
  };
  const evidence = { sentAt: new Date("2027-01-05T17:44:03.000Z"), text: "what was sent" };

  it.each([
    ["an approval", () => approve()],
    ["an edit", () => approve({ text: "another text" })],
    ["a rejection", () => reject()],
  ])(
    "%s finds it sent: the record is completed, by who had asked, and nothing leaves",
    async (_n, decide) => {
      doubles.readSendEvidence.mockResolvedValue(evidence);
      doubles.readSendAttempts.mockResolvedValue([earlier]);

      expect(await refusal(decide())).toEqual({
        code: "APPROVAL_NOT_WAITING",
        status: 409,
        details: { approval_id: ANSWER_ID, state: "sent" },
      });
      expect(doubles.deliverToChannel).not.toHaveBeenCalled();
      expect(doubles.executeProposals).not.toHaveBeenCalled();
      expect(finished()).toMatchObject({ status: "done" });
      expect(finished()!.resultPayload).toMatchObject({
        response_text: "what was sent",
        delivery: { status: "sent", recovered: true },
      });
      expect(readDecision(finished()!.resultPayload)).toEqual({
        action: "edited",
        outcome: "sent",
        at: "2027-01-05T17:44:03.000Z",
        by: { kind: "user", id: "membership-of-who-sent" },
        actions: "skip",
        recovered: true,
      });
      expect(doubles.releaseConversationGuard).toHaveBeenCalledWith(ANSWER_ID, "done", TX);
      expect(eventOf("execution.edited")).toEqual({
        tx: TX,
        input: expect.objectContaining({
          author: { kind: "user", userId: "membership-of-who-sent" },
          after: { final_status: "done", outcome: "sent", edited: true, recovered: true },
          // Dated when the message was sent, not when its record was completed.
          at: evidence.sentAt,
        }),
      });
      expect(eventOf("execution.rejected")).toBeNull();
      expect(doubles.publishExecutionUpdated).toHaveBeenCalledWith(ORG, ANSWER_ID, "done");
    },
  );

  it("with no try recorded, nobody is named", async () => {
    doubles.readSendEvidence.mockResolvedValue({ ...evidence, text: null });
    await refusal(approve());
    expect(readDecision(finished()!.resultPayload)).toMatchObject({ by: null, recovered: true });
    // The text stays the one on the answer when the conversation kept none.
    expect(finished()!.resultPayload["response_text"]).toBe("ok");
    expect(eventOf("execution.approved")!.input["author"]).toEqual({ kind: "system" });
  });

  /** An answer whose earlier try, an edit, was noted with its words. */
  const noted = () =>
    waitingAnswer({
      resultPayload: {
        response_text: "ok",
        sending: {
          attempt_id: "attempt-1",
          in_doubt: false,
          unconfirmed: true,
          tries: { "attempt-1": "the first edit" },
        },
      },
    });
  const later = { text: "a later edit", unconfirmedId: "attempt-1" };

  it("the gateway knows that an earlier text arrived: that is what is recorded, by who wrote it", async () => {
    scene.answer = noted();
    doubles.readSendAttempts.mockResolvedValue([earlier]);
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-2", at: new Date() });
    doubles.deliverToChannel.mockResolvedValue({ ...SENT, earlier_try_id: "attempt-1" } as never);

    expect(await refusal(approve(later))).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { state: "sent" },
    });
    // The delivery was told which other text may have gone, and whose it was.
    expect(doubles.deliverToChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        responseText: "a later edit",
        // No word came of how it ended, so the gateway is asked about it first.
        names: [null, "attempt-1"],
        earlier: [{ tryId: "attempt-1", text: "the first edit", writtenBy: MEMBERSHIP }],
      }),
    );
    expect(finished()).toMatchObject({ status: "done" });
    // The words the customer has: not the AI's, and not the ones that never left.
    expect(finished()!.resultPayload["response_text"]).toBe("the first edit");
    expect(finished()!.resultPayload).not.toHaveProperty("sending");
    expect(readDecision(finished()!.resultPayload)).toMatchObject({
      action: "edited",
      outcome: "sent",
      by: { kind: "user", id: "membership-of-who-sent" },
      recovered: true,
    });
    expect(doubles.handoffAiConversationToQueue).not.toHaveBeenCalled();
    expect(doubles.releaseConversationGuard).toHaveBeenCalledWith(ANSWER_ID, "done", TX);
  });

  it("another text goes while the first may have arrived: sent, and the first is still in doubt with its words", async () => {
    scene.answer = noted();
    doubles.readSendAttempts.mockResolvedValue([earlier]);
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-2", at: new Date() });
    expect(await approve(later)).toMatchObject({ state: "sent", send_unconfirmed: true });
    expect(finished()!.resultPayload).toMatchObject({
      response_text: "a later edit",
      sending: {
        attempt_id: "attempt-2",
        unconfirmed: true,
        tries: { "attempt-1": "the first edit" },
      },
    });
    // The same words again leave nothing in doubt: the customer has them.
    resetDecideDoubles();
    scene.answer = noted();
    doubles.readSendAttempts.mockResolvedValue([earlier]);
    expect(await approve({ ...later, text: "the first edit" })).toMatchObject({
      state: "sent",
      send_unconfirmed: false,
    });
  });

  it("every name held with a text nobody knows: nothing is recorded as sent, and the person is told", async () => {
    doubles.readSendAttempts.mockResolvedValue([earlier]);
    doubles.insertAnswerEvent.mockResolvedValue({ id: "attempt-2", at: new Date() });
    doubles.deliverToChannel.mockResolvedValue({
      status: "failed_rejected",
      channel: "whatsapp",
      error_code: "IDEMPOTENCY_CONFLICT",
      error_message: "x",
      send_unconfirmed: true,
    });
    expect(await refusal(approve(later))).toEqual({
      code: "UPSTREAM_UNAVAILABLE",
      status: 502,
      details: { send_unconfirmed: true },
    });
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
    // Of the text of a request that died, and of this one's name, nothing is made up.
    expect(doubles.saveWaitingPayload.mock.calls[0]![2]["sending"]).toEqual({
      attempt_id: "attempt-2",
      in_doubt: false,
      unconfirmed: true,
      tries: { "attempt-1": null, "attempt-2": null },
    });
  });

  it("an edit that was sent and whose words were not kept never shows the AI's in their place", async () => {
    doubles.readSendEvidence.mockResolvedValue({ ...evidence, text: null });
    doubles.readSendAttempts.mockResolvedValue([earlier]);
    await refusal(approve());
    expect(finished()!.resultPayload["response_text"]).toBeNull();
  });

  it("one choice is one sending: the doubt it named is no longer the doubt once it was tried", async () => {
    const second = { ...earlier, id: "attempt-2", again: "attempt-1" };
    doubles.readSendAttempts.mockResolvedValue([second, earlier]);
    for (const over of [{ unconfirmedId: "attempt-1" }, { unconfirmedId: "attempt-x" }]) {
      // The older way of saying it does not make up for the wrong name.
      expect(await refusal(approve({ ...over, unconfirmedSeen: true }))).toMatchObject({
        code: "APPROVAL_SEND_UNCONFIRMED",
      });
    }
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    // A new choice goes on from the names of the ones before.
    expect(await approve({ unconfirmedId: "attempt-2" })).toMatchObject({ state: "sent" });
    expect(doubles.deliverToChannel).toHaveBeenCalledWith(
      expect.objectContaining({ names: [null, "attempt-1", "attempt-2"] }),
    );
    expect(eventOf("execution.send_attempted")!.input["after"]).toEqual({
      edited: false,
      actions: "run",
      again: "attempt-2",
    });
  });

  it("a first sending has the answer's own name and no other", async () => {
    await approve();
    const [input] = doubles.deliverToChannel.mock.calls[0]!;
    expect(input).not.toHaveProperty("names");
    expect(input).not.toHaveProperty("earlier");
  });

  it("a try with no known end holds every decision until the gateway cannot still be running it", async () => {
    const running = { ...earlier, at: new Date(Date.now() - 5_000) };
    doubles.readSendAttempts.mockResolvedValue([running]);
    scene.answer = waitingAnswer({
      resultPayload: { response_text: "ok", sending: { attempt_id: "attempt-1", in_doubt: true } },
    });
    for (const decide of [() => approve(), () => reject()]) {
      const refused = await refusal(decide());
      expect(refused).toMatchObject({ code: "APPROVAL_BEING_DECIDED", status: 409 });
      expect(refused.details?.["retry_after_seconds"]).toBeGreaterThan(30);
    }
    // The same for a try whose request died before noting how it ended.
    scene.answer = waitingAnswer();
    expect(await refusal(approve())).toMatchObject({ code: "APPROVAL_BEING_DECIDED" });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    expect(doubles.finishAnswer).not.toHaveBeenCalled();

    // Later, it goes.
    doubles.readSendAttempts.mockResolvedValue([
      { ...earlier, at: new Date(Date.now() - 120_000) },
    ]);
    await approve({ unconfirmedSeen: true });
    expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
  });

  it("this process holds only so many sendings at once, and tells the next to come back", async () => {
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    doubles.deliverToChannel.mockImplementation(async () => {
      await held;
      return SENT;
    });
    const running = Array.from({ length: MAX_SENDS_IN_FLIGHT }, () => approve());
    await vi.waitFor(() =>
      expect(doubles.deliverToChannel).toHaveBeenCalledTimes(MAX_SENDS_IN_FLIGHT),
    );
    expect(sendsInFlightNow()).toBe(MAX_SENDS_IN_FLIGHT);
    expect(await refusal(approve())).toMatchObject({ code: "RATE_LIMITED", status: 429 });
    // A rejection sends nothing and is not counted.
    await reject();
    open();
    await Promise.all(running);
    expect(sendsInFlightNow()).toBe(0);
  });
});

describe("a rejection", () => {
  it("ends the answer and frees the conversation in one transaction, with who rejected and why", async () => {
    const answer = await reject({ reasonText: "the person's own detail" });
    expect(answer).toEqual({
      id: ANSWER_ID,
      state: "rejected",
      next: "none",
      conversation_owner: "ai",
    });
    expect(doubles.deliverToChannel).not.toHaveBeenCalled();
    expect(doubles.executeProposals).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "rejected" });
    expect(readDecision(finished()!.resultPayload)).toMatchObject({
      action: "rejected",
      outcome: "rejected",
      by: { kind: "user", id: MEMBERSHIP },
      reason_code: "wrong_tone",
    });
    // The free detail goes to the record's reason, never to the answer's payload.
    expect(JSON.stringify(finished())).not.toContain("own detail");
    expect(doubles.releaseConversationGuard).toHaveBeenCalledWith(ANSWER_ID, "rejected", TX);
    expect(eventOf("execution.rejected")).toEqual({
      tx: TX,
      input: expect.objectContaining({
        author: { kind: "user", userId: MEMBERSHIP },
        reason: "the person's own detail",
        after: { final_status: "rejected", reason_code: "wrong_tone" },
      }),
    });
    expect(doubles.publishExecutionUpdated).toHaveBeenCalledWith(ORG, ANSWER_ID, "rejected");
  });

  it("says a new answer is coming only when the AI was called for what the customer wrote meanwhile", async () => {
    doubles.settlePendingWindow.mockResolvedValue("dispatched");
    expect((await reject()).next).toBe("new_answer_coming");
    for (const outcome of ["none", "closed", "failed"]) {
      resetDecideDoubles();
      doubles.settlePendingWindow.mockResolvedValue(outcome);
      expect((await reject()).next).toBe("none");
    }
  });

  it("does not depend on who has the conversation nor on whether a message could go", async () => {
    scene.conversation.owner = "queue";
    doubles.findMetaApiTenant.mockResolvedValue(null);
    expect(await reject()).toMatchObject({ state: "rejected", conversation_owner: "queue" });
  });

  it("is refused when the customer wrote after what the person saw, and when the answer no longer waits", async () => {
    doubles.recordedAfter.mockResolvedValue({ known: true, fromCustomer: 1, fromAnyone: 1 });
    expect(await refusal(reject())).toMatchObject({ code: "APPROVAL_CONVERSATION_MOVED" });
    scene.answer = waitingAnswer({ status: "rejected" });
    expect(await refusal(reject())).toMatchObject({
      code: "APPROVAL_NOT_WAITING",
      details: { state: "rejected" },
    });
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
    expect(doubles.releaseConversationGuard).not.toHaveBeenCalled();
  });

  it("after a try at sending that was never cleared up, says so in its record", async () => {
    doubles.readSendAttempts.mockResolvedValue([
      {
        id: "attempt-1",
        at: new Date(Date.now() - 600_000),
        author: null,
        edited: false,
        actions: "run",
        again: null,
        end: null,
      },
    ]);
    scene.answer = waitingAnswer({
      resultPayload: { response_text: "ok", sending: { attempt_id: "attempt-1", in_doubt: true } },
    });
    await reject();
    expect(eventOf("execution.rejected")!.input["after"]).toEqual({
      final_status: "rejected",
      reason_code: "wrong_tone",
      send_unconfirmed: true,
    });
  });

  it("taking the conversation without its module is refused, and rejects nothing", async () => {
    expect(await refusal(reject({ then: "take" }))).toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      details: { module: "conversations" },
    });
    expect(doubles.withAnswerLock).not.toHaveBeenCalled();
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
    expect(doubles.takeConversation).not.toHaveBeenCalled();
  });

  describe("taking the conversation", () => {
    const caller = callerOf("operator", { hasModule: (module) => module === "conversations" });
    const take = () => reject({ then: "take", caller });

    it("puts it in the caller's name in the rejection's own transaction, before it is freed", async () => {
      doubles.settlePendingWindow.mockResolvedValue("closed");
      expect(await take()).toMatchObject({ next: "with_me", conversation_owner: "person" });
      expect(doubles.takeConversation).toHaveBeenCalledWith(TX, {
        organizationId: ORG,
        conversationId: CONVERSATION,
        author: { kind: "user", userId: MEMBERSHIP },
        membershipId: MEMBERSHIP,
        fromAi: true,
        executionId: ANSWER_ID,
      });
      expect(
        calledInOrder(
          "releaseConversationGuard",
          "takeConversation",
          "finishAnswer",
          "settlePendingWindow",
        ),
      ).toEqual([
        "finishAnswer",
        "takeConversation",
        "releaseConversationGuard",
        "settlePendingWindow",
      ]);
    });

    it("one in another person's name stays there: the answer is rejected and nothing is with me", async () => {
      doubles.takeConversation.mockResolvedValue({ owner: "person", mine: false });
      expect(await take()).toMatchObject({ next: "none", conversation_owner: "person" });
    });

    it("when it cannot be taken, the rejection fails with it", async () => {
      doubles.takeConversation.mockRejectedValue(new Error("gone"));
      await expect(take()).rejects.toThrow("gone");
      expect(doubles.settlePendingWindow).not.toHaveBeenCalled();
      expect(doubles.publishExecutionUpdated).not.toHaveBeenCalled();
    });

    it("is not asked of a plain rejection", async () => {
      expect(await reject()).toMatchObject({ conversation_owner: "ai" });
      expect(doubles.takeConversation).not.toHaveBeenCalled();
    });
  });
});

describe("the sweep completes the record of an answer that was sent", () => {
  const evidence = { sentAt: new Date("2027-01-05T17:44:03.000Z"), text: "what was sent" };

  it("an answer with the proof of a sending ends as sent", async () => {
    doubles.readSendEvidence.mockResolvedValue(evidence);
    expect(await settleSentAnswer(ORG, ANSWER_ID)).toBe(true);
    expect(finished()).toMatchObject({ status: "done" });
    expect(doubles.settlePendingWindow).toHaveBeenCalledWith(ANSWER_ID);
  });

  it("an answer with no proof, one that no longer waits and one being decided are left alone", async () => {
    expect(await settleSentAnswer(ORG, ANSWER_ID)).toBe(false);
    scene.answer = waitingAnswer({ status: "rejected" });
    doubles.readSendEvidence.mockResolvedValue(evidence);
    expect(await settleSentAnswer(ORG, ANSWER_ID)).toBe(false);
    doubles.withAnswerLock.mockRejectedValue(errors.approvalBeingDecided(ANSWER_ID));
    expect(await settleSentAnswer(ORG, ANSWER_ID)).toBe(false);
    expect(doubles.finishAnswer).not.toHaveBeenCalled();
  });

  it("one answer that fails does not stop the others", async () => {
    doubles.findSentNotRecorded.mockResolvedValue([
      { id: "ex-a", organizationId: ORG },
      { id: "ex-b", organizationId: ORG },
    ]);
    doubles.readSendEvidence.mockResolvedValue(evidence);
    doubles.withAnswerLock.mockRejectedValueOnce(new Error("the database is away"));
    expect(await settleSentAnswers()).toBe(1);
    expect(doubles.finishAnswer).toHaveBeenCalledTimes(1);
  });
});
