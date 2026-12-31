/**
 * Unit — what holds an approval, and an action of the agenda in words
 * (src/modules/approvals/actions.ts), with no database: the reading of a
 * proposal against the business is replaced.
 *
 * What must hold: every action that was not made holds the approval, so the
 * AI's text never reaches the customer saying what did not happen; a reply
 * holds nothing; the words a screen gets carry the service, the professional,
 * the day and the time, and never what the model wrote in the proposal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ readAgendaAction: vi.fn(), waitlistAddProblem: vi.fn() }));
vi.mock("@/modules/calendar/waitlist/seam-tool.js", () => ({
  waitlistAddProblem: mocks.waitlistAddProblem,
}));
vi.mock("@/modules/calendar/seam-context.js", async () => {
  const actual = await vi.importActual<typeof SeamContext>("@/modules/calendar/seam-context.js");
  return { ...actual, readAgendaAction: mocks.readAgendaAction };
});

import type * as SeamContext from "@/modules/calendar/seam-context.js";
import {
  approvalActionType,
  approvalHold,
  describeAgendaActions,
} from "@/modules/approvals/actions.js";
import type { ProposalExecutionResult } from "@/modules/executions/seams.js";

import {
  WRITTEN_BY_THE_MODEL,
  createAppointmentParams,
  harnessProposal,
} from "../fixtures/harness-agenda-proposals.js";

type Result = ProposalExecutionResult["results"][number];

const result = (action: string, status: Result["status"], reason?: Result["reason"]): Result => ({
  action,
  status,
  idempotency_key: `k-${action}`,
  ...(reason ? { reason } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("what holds an approval", () => {
  it("nothing, when every action was made", () => {
    expect(approvalHold([])).toBeNull();
    expect(
      approvalHold([
        result("create-appointment", "success"),
        result("cancel-appointment", "success"),
        result("send-message", "deferred"),
      ]),
    ).toBeNull();
  });

  it("a slot somebody took, by its own name", () => {
    expect(approvalHold([result("create-appointment", "slot_conflict", "slot_taken")])).toEqual({
      action: "create-appointment",
      reason: "slot_taken",
      partial: false,
    });
  });

  it("every other action of the agenda that was not made is not possible, whatever its status", () => {
    const refused: Array<[Result["status"], Result["reason"]]> = [
      ["slot_conflict", "slot_not_offered"],
      ["slot_conflict", "time_past"],
      ["slot_conflict", "appointment_closed"],
      ["slot_conflict", "reschedule_notice"],
      ["slot_conflict", undefined],
      ["error", "service_unknown"],
      ["error", "professional_unknown"],
      ["error", "time_unknown"],
      ["error", "appointment_unknown"],
      ["error", "conversation_unknown"],
      ["error", "failed"],
      ["error", undefined],
      ["deferred", undefined],
    ];
    for (const action of ["create-appointment", "reschedule-appointment", "cancel-appointment"]) {
      for (const [status, reason] of refused) {
        expect(
          approvalHold([result(action, status, reason)]),
          `${action} ${status} ${reason}`,
        ).toEqual({ action, reason: "not_possible", partial: false });
      }
    }
  });

  it("the waiting list, a charge and a refund that were not made hold it too", () => {
    for (const action of ["waitlist-add", "create-charge", "create-refund"]) {
      expect(approvalHold([result(action, "error", "failed")]), action).toEqual({
        action,
        reason: "not_possible",
        partial: false,
      });
    }
  });

  it("a reply holds nothing: the text is the reply", () => {
    expect(approvalHold([result("send-message", "deferred")])).toBeNull();
    expect(approvalHold([result("send-message", "error", "failed")])).toBeNull();
  });

  it("an action this server does not know holds it: what it would do is not known here", () => {
    expect(approvalHold([result("open-the-door", "deferred")])).toEqual({
      action: "open-the-door",
      reason: "not_possible",
      partial: false,
    });
  });

  it("names the action that failed, not one that was only not run after it", () => {
    expect(
      approvalHold([
        result("cancel-appointment", "error", "not_run"),
        result("create-appointment", "error", "service_unknown"),
      ]),
    ).toEqual({ action: "create-appointment", reason: "not_possible", partial: false });
    // With nothing but actions that were not run, the first one.
    expect(
      approvalHold([
        result("cancel-appointment", "error", "not_run"),
        result("create-appointment", "error", "not_run"),
      ]),
    ).toEqual({ action: "cancel-appointment", reason: "not_possible", partial: false });
  });

  it("says when another action of the same answer was already made", () => {
    expect(
      approvalHold([
        result("cancel-appointment", "success"),
        result("create-appointment", "slot_conflict", "slot_taken"),
        result("send-message", "deferred"),
      ]),
    ).toEqual({ action: "create-appointment", reason: "slot_taken", partial: true });
  });
});

describe("the type of an action, as a screen names it", () => {
  it("book, move, cancel and the waiting list; nothing for money, a reply or an unknown name", () => {
    expect(
      [
        "create-appointment",
        "reschedule-appointment",
        "cancel-appointment",
        "waitlist-add",
        "create-charge",
        "create-refund",
        "send-message",
        "toString",
      ].map(approvalActionType),
    ).toEqual(["book", "move", "cancel", "waitlist", null, null, null, null]);
  });
});

describe("the actions of an answer, in words", () => {
  const ORG = "0190d1a0-0000-7000-8000-0000000000a1";
  const CONVERSATION = "0190d1a0-0000-7000-8000-0000000000a2";
  const service = {
    id: "0190d1a0-0000-7000-8000-0000000000d1",
    name: "Example Service",
    durationMinutes: 45,
    priceAmount: "120.50",
    currency: "BRL",
  };
  const professional = { id: "0190d1a0-0000-7000-8000-0000000000e1", name: "Example Professional" };
  const proposal = harnessProposal(
    "create-appointment",
    createAppointmentParams({
      calendarId: "0190d1a0-0000-7000-8000-0000000000c1",
      serviceId: service.id,
      memberId: professional.id,
      date: "2027-01-05",
      startTime: "14:00",
    }),
  );

  const describeOne = async (action: Partial<SeamContext.AgendaAction>) => {
    mocks.readAgendaAction.mockResolvedValue({
      type: "book",
      runnable: true,
      problem: null,
      repeatOf: null,
      calendarId: null,
      timezone: "America/Sao_Paulo",
      customer: { id: "c-1", name: "Customer Of The Card", phone: "+5500000000001" },
      service: null,
      professional: null,
      slot: null,
      appointment: null,
      ...action,
    });
    const words = await describeAgendaActions({
      organizationId: ORG,
      conversationId: CONVERSATION,
      proposals: [proposal],
    });
    expect(words).toHaveLength(1);
    return words[0]!;
  };

  it("a booking: the service with its length and price in cents, the professional, the day and the time", async () => {
    const words = await describeOne({
      service,
      professional,
      slot: { date: "2027-01-05", startTime: "14:00" },
    });
    expect(words).toEqual({
      type: "book",
      runnable: true,
      problem: null,
      service: {
        id: service.id,
        name: "Example Service",
        duration_minutes: 45,
        price_cents: 12050,
        currency: "BRL",
      },
      professional: { id: professional.id, name: "Example Professional" },
      date: "2027-01-05",
      start_time: "14:00",
      appointment: null,
    });
    expect(mocks.readAgendaAction).toHaveBeenCalledWith({
      organizationId: ORG,
      conversationId: CONVERSATION,
      proposal,
    });
  });

  it("a move: where the appointment is now, and where it goes", async () => {
    const words = await describeOne({
      type: "move",
      service,
      professional,
      slot: { date: "2027-01-06", startTime: "09:30" },
      appointment: {
        id: "0190d1a0-0000-7000-8000-0000000000b1",
        status: "scheduled",
        slot: { date: "2027-01-05", startTime: "14:00" },
        service,
        professional,
      },
    });
    expect(words).toMatchObject({
      type: "move",
      date: "2027-01-06",
      start_time: "09:30",
      appointment: {
        id: "0190d1a0-0000-7000-8000-0000000000b1",
        date: "2027-01-05",
        start_time: "14:00",
        professional: { id: professional.id, name: "Example Professional" },
      },
    });
  });

  it("an action that cannot be made says why, and nothing else", async () => {
    const words = await describeOne({ runnable: false, problem: "service_unknown" });
    expect(words).toEqual({
      type: "book",
      runnable: false,
      problem: "service_unknown",
      service: null,
      professional: null,
      date: null,
      start_time: null,
      appointment: null,
    });
  });

  it("never carries the proposal itself, the customer, or what the model wrote", async () => {
    const words = JSON.stringify(
      await describeOne({
        service,
        professional,
        slot: { date: "2027-01-05", startTime: "14:00" },
      }),
    );
    for (const text of [
      WRITTEN_BY_THE_MODEL.customer_name,
      WRITTEN_BY_THE_MODEL.customer_phone,
      "Customer Of The Card",
      "+5500000000001",
      proposal.idempotency_key,
      "calendar_id",
      "params",
    ]) {
      expect(words).not.toContain(text);
    }
  });

  it("a reply, a charge and a refund are no action of the agenda: nothing is read for them", async () => {
    const words = await describeAgendaActions({
      organizationId: ORG,
      conversationId: CONVERSATION,
      proposals: [
        { action: "send-message", params: { text: "hello" }, idempotency_key: "k1" },
        { action: "create-charge", params: {}, idempotency_key: "k2" },
        { action: "create-refund", params: {}, idempotency_key: "k3" },
      ],
    });
    expect(words).toEqual([]);
    expect(mocks.readAgendaAction).not.toHaveBeenCalled();
  });

  it("the waiting list: only whether its seam can make it, and the seam's own word for why not", async () => {
    mocks.waitlistAddProblem
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("professional_unknown");
    const understood = await describeAgendaActions({
      organizationId: ORG,
      conversationId: CONVERSATION,
      proposals: [
        {
          action: "waitlist-add",
          params: { calendar_id: "0190d1a0-0000-7000-8000-0000000000c1" },
          idempotency_key: "k1",
        },
        { action: "waitlist-add", params: { calendar_id: "main" }, idempotency_key: "k2" },
      ],
    });
    expect(understood.map((words) => [words.type, words.runnable, words.problem])).toEqual([
      ["waitlist", true, null],
      ["waitlist", false, "professional_unknown"],
    ]);
    expect(mocks.waitlistAddProblem).toHaveBeenCalledWith(
      ORG,
      { calendar_id: "main" },
      "k2",
      CONVERSATION,
    );
    expect(mocks.readAgendaAction).not.toHaveBeenCalled();
  });
});
