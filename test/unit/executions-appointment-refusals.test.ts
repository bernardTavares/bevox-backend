/**
 * Unit — what the AI's booking seam and an approval do with an action of the
 * agenda that cannot be made, or that the calendar refuses
 * (src/modules/executions/seams.ts, src/modules/approvals/decide.ts through
 * the older routes' service, src/modules/executions/service.ts).
 *
 * The real seam and the real approval run here; the calendar's functions, the
 * reading of a proposal against the business, what the approval reads and
 * writes (test/unit/helpers/decide-doubles.ts) and the delivery are replaced.
 * What must hold:
 *
 *  - an action that was not understood books nothing, and no other action of
 *    the same answer runs;
 *  - after the first action that was not made, nothing else runs;
 *  - every result that is not a success says why (`reason`);
 *  - any action that was not made stops the approval with 409 before anything
 *    is sent, so the customer never reads "done" for something that was not
 *    done; a repeat is a success that writes nothing;
 *  - the booking's customer and phone are the conversation's, never the
 *    proposal's, and the approver is named as the author of what is written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
  transitionAppointment: vi.fn(),
  readAgendaAction: vi.fn(),
  appointmentWasReplaced: vi.fn(async () => false),
  ensureBusinessCalendar: vi.fn(),
  findMembershipByClerkUser: vi.fn(),
  handleCreateCharge: vi.fn(),
}));
vi.mock("@/modules/calendar/booking.js", () => ({
  createAppointment: mocks.createAppointment,
  rescheduleAppointment: mocks.rescheduleAppointment,
  transitionAppointment: mocks.transitionAppointment,
}));
vi.mock("@/modules/calendar/seam-context.js", async () => {
  // The real names of the actions; only what reads the database is replaced.
  const actual = await vi.importActual<typeof SeamContext>("@/modules/calendar/seam-context.js");
  return {
    ...actual,
    readAgendaAction: mocks.readAgendaAction,
    appointmentWasReplaced: mocks.appointmentWasReplaced,
  };
});
vi.mock("@/modules/agenda/calendar.js", () => ({
  ensureBusinessCalendar: mocks.ensureBusinessCalendar,
}));
vi.mock("@/modules/team/repository.js", () => ({
  findMembershipByClerkUser: mocks.findMembershipByClerkUser,
}));
vi.mock("@/modules/payments/seam-tool.js", () => ({
  handleCreateCharge: mocks.handleCreateCharge,
  handleCreateRefund: vi.fn(),
}));
vi.mock("@/modules/executions/seams.js", async () => {
  // The real seam of the proposals; only the delivery is replaced.
  const actual = await vi.importActual<typeof SeamsModule>("@/modules/executions/seams.js");
  const { doubles } = await import("./helpers/decide-doubles.js");
  return { ...actual, deliverToChannel: doubles.deliverToChannel };
});
// What an approval reads and writes, and what it tells the conversation.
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
vi.mock("@/integration/harness-callbacks.repository.js", async () => {
  const { doubles } = await import("./helpers/decide-doubles.js");
  return { handoffAiConversationToQueue: doubles.handoffAiConversationToQueue };
});

import type * as SeamContext from "@/modules/calendar/seam-context.js";
import type * as SeamsModule from "@/modules/executions/seams.js";
import { executeProposals, type Proposal } from "@/modules/executions/seams.js";
import { approve } from "@/modules/executions/service.js";
import { errors } from "@/shared/errors.js";

import {
  WRITTEN_BY_THE_MODEL,
  cancelAppointmentParams,
  createAppointmentParams,
  harnessProposal,
  rescheduleAppointmentParams,
} from "../fixtures/harness-agenda-proposals.js";
import {
  callerOf,
  doubles,
  eventOf,
  resetDecideDoubles,
  scene,
  waitingAnswer,
} from "./helpers/decide-doubles.js";

const ORG = "0190d1a0-0000-7000-8000-0000000000a1";
const CALENDAR = "0190d1a0-0000-7000-8000-0000000000c1";
const SERVICE = "0190d1a0-0000-7000-8000-0000000000d1";
const MEMBER = "0190d1a0-0000-7000-8000-0000000000e1";
const CUSTOMER = "0190d1a0-0000-7000-8000-0000000000f1";
const APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b1";
const NEW_APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b2";
const APPROVER = "0190d1a0-0000-7000-8000-00000000aa01";
const WROTE_FROM = "+5500000000001";

const createProposal: Proposal = harnessProposal(
  "create-appointment",
  createAppointmentParams({
    calendarId: "0190d1a0-0000-7000-8000-0000000000c9",
    serviceId: SERVICE,
    memberId: MEMBER,
    date: "2027-01-05",
    startTime: "14:00",
  }),
);
const rescheduleProposal: Proposal = harnessProposal(
  "reschedule-appointment",
  rescheduleAppointmentParams({
    appointmentId: APPOINTMENT,
    newDate: "2027-01-06",
    newStartTime: "09:30",
  }),
);
const cancelProposal: Proposal = harnessProposal(
  "cancel-appointment",
  cancelAppointmentParams({ appointmentId: APPOINTMENT }),
);

const service = {
  id: SERVICE,
  name: "Example Service",
  durationMinutes: 60,
  priceAmount: null,
  currency: "BRL",
};
const professional = { id: MEMBER, name: "Example Professional" };
const customer = { id: CUSTOMER, name: "Customer Of The Card", phone: WROTE_FROM };
const appointment = {
  id: APPOINTMENT,
  status: "scheduled",
  slot: { date: "2027-01-05", startTime: "14:00" },
  service,
  professional,
};

/** The proposals above as the business reads them: each one can be made. */
const READ: Record<string, SeamContext.AgendaAction> = {
  "create-appointment": {
    type: "book",
    runnable: true,
    problem: null,
    repeatOf: null,
    calendarId: CALENDAR,
    timezone: "America/Sao_Paulo",
    customer,
    service,
    professional,
    slot: { date: "2027-01-05", startTime: "14:00" },
    appointment: null,
  },
  "reschedule-appointment": {
    type: "move",
    runnable: true,
    problem: null,
    repeatOf: null,
    calendarId: CALENDAR,
    timezone: "America/Sao_Paulo",
    customer,
    service,
    professional,
    slot: { date: "2027-01-06", startTime: "09:30" },
    appointment,
  },
  "cancel-appointment": {
    type: "cancel",
    runnable: true,
    problem: null,
    repeatOf: null,
    calendarId: CALENDAR,
    timezone: "America/Sao_Paulo",
    customer,
    service,
    professional,
    slot: null,
    appointment,
  },
};

/** One proposal read otherwise, the others as above. */
function readAs(action: string, over: Partial<SeamContext.AgendaAction>): void {
  mocks.readAgendaAction.mockImplementation(async ({ proposal }: { proposal: Proposal }) =>
    proposal.action === action ? { ...READ[action]!, ...over } : READ[proposal.action]!,
  );
}

const notUnderstood = (
  type: SeamContext.AgendaActionType,
  problem: SeamContext.AgendaProblem,
): Partial<SeamContext.AgendaAction> => ({
  type,
  runnable: false,
  problem,
  customer: null,
  service: null,
  professional: null,
  slot: null,
  appointment: null,
});

function run(proposals: Proposal[], over: Partial<Parameters<typeof executeProposals>[0]> = {}) {
  return executeProposals({
    organizationId: ORG,
    executionId: "ex-1",
    conversationId: "conv-1",
    proposals,
    ...over,
  });
}

/** An execution that waits for approval, with the AI's text and its proposals. */
function waiting(...proposals: Proposal[]) {
  scene.answer = waitingAnswer({
    id: "ex-1",
    organizationId: ORG,
    resultPayload: { response_text: "It is done.", proposals },
  });
}

/** The reception approving through the older route; its membership is the author. */
const approver = callerOf("admin", { author: { kind: "user", userId: APPROVER } });
const approveIt = () => approve(ORG, "ex-1", approver);

function expectNothingBooked() {
  expect(mocks.createAppointment).not.toHaveBeenCalled();
  expect(mocks.rescheduleAppointment).not.toHaveBeenCalled();
  expect(mocks.transitionAppointment).not.toHaveBeenCalled();
}

function expectNothingSent() {
  expect(doubles.deliverToChannel).not.toHaveBeenCalled();
  // The answer goes on waiting: not ended, its conversation not released,
  // no try at sending and no decision recorded.
  expect(doubles.finishAnswer).not.toHaveBeenCalled();
  expect(doubles.releaseConversationGuard).not.toHaveBeenCalled();
  expect(doubles.insertAnswerEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDecideDoubles();
  mocks.readAgendaAction.mockImplementation(
    async ({ proposal }: { proposal: Proposal }) => READ[proposal.action]!,
  );
  mocks.appointmentWasReplaced.mockResolvedValue(false);
  mocks.findMembershipByClerkUser.mockResolvedValue({ membership_id: APPROVER });
  mocks.createAppointment.mockResolvedValue({ status: "booked", appointment_id: NEW_APPOINTMENT });
  mocks.rescheduleAppointment.mockResolvedValue({
    status: "booked",
    appointment_id: NEW_APPOINTMENT,
    replaces: APPOINTMENT,
  });
  mocks.transitionAppointment.mockResolvedValue({ ok: true, status: "cancelled", changed: true });
});

describe("the seam: a booking with the harness's names", () => {
  it("books what the business read, for the conversation's customer, at the number they wrote from", async () => {
    const out = await run([createProposal]);
    expect(out.results).toEqual([
      {
        action: "create-appointment",
        status: "success",
        appointment_id: NEW_APPOINTMENT,
        idempotency_key: createProposal.idempotency_key,
      },
    ]);
    expect(mocks.createAppointment).toHaveBeenCalledTimes(1);
    const booked = mocks.createAppointment.mock.calls[0]![0];
    expect(booked).toEqual({
      organizationId: ORG,
      calendarId: CALENDAR,
      serviceId: SERVICE,
      professionalId: MEMBER,
      customerId: CUSTOMER,
      customerName: "Customer Of The Card",
      customerPhone: WROTE_FROM,
      customerEmail: null,
      date: "2027-01-05",
      startTime: "14:00",
      source: "ai",
      conversationId: "conv-1",
      idempotencyKey: createProposal.idempotency_key,
    });
    // Nothing the model wrote about the customer, and not the calendar it named.
    const written = JSON.stringify(booked);
    expect(written).not.toContain(WRITTEN_BY_THE_MODEL.customer_name);
    expect(written).not.toContain(WRITTEN_BY_THE_MODEL.customer_phone);
    expect(written).not.toContain("0190d1a0-0000-7000-8000-0000000000c9");
  });

  it("with no professional named, books for anyone available", async () => {
    readAs("create-appointment", { professional: null });
    await run([createProposal]);
    expect(mocks.createAppointment.mock.calls[0]![0]).toMatchObject({ professionalId: null });
  });

  it("makes the business's calendar when it has none yet, as the agenda's own writes do", async () => {
    readAs("create-appointment", { calendarId: null });
    mocks.ensureBusinessCalendar.mockResolvedValue({ id: CALENDAR, timezone: "America/Sao_Paulo" });
    await run([createProposal]);
    expect(mocks.ensureBusinessCalendar).toHaveBeenCalledWith(ORG);
    expect(mocks.createAppointment.mock.calls[0]![0]).toMatchObject({ calendarId: CALENDAR });
  });

  it("a slot somebody took, and a slot nobody offers, are conflicts that say which", async () => {
    mocks.createAppointment.mockResolvedValueOnce({
      status: "slot_conflict",
      reason: "slot_conflict",
    });
    expect((await run([createProposal])).results[0]).toMatchObject({
      status: "slot_conflict",
      reason: "slot_taken",
    });
    mocks.createAppointment.mockResolvedValueOnce({
      status: "slot_conflict",
      reason: "slot_not_offered",
    });
    expect((await run([createProposal])).results[0]).toMatchObject({
      status: "slot_conflict",
      reason: "slot_not_offered",
    });
  });

  it("a booking that throws is an error of that proposal, with its reason", async () => {
    mocks.createAppointment.mockRejectedValue(errors.notFound("Service", SERVICE));
    expect((await run([createProposal])).results).toEqual([
      {
        action: "create-appointment",
        status: "error",
        reason: "failed",
        idempotency_key: createProposal.idempotency_key,
      },
    ]);
  });

  it("the same proposal again answers the appointment it made and books nothing", async () => {
    readAs("create-appointment", { repeatOf: NEW_APPOINTMENT });
    const out = await run([createProposal]);
    expect(out.results[0]).toMatchObject({ status: "success", appointment_id: NEW_APPOINTMENT });
    expectNothingBooked();
  });
});

describe("the seam: an action that was not understood", () => {
  const cases: Array<[Proposal, SeamContext.AgendaActionType, SeamContext.AgendaProblem]> = [
    [createProposal, "book", "service_unknown"],
    [createProposal, "book", "professional_unknown"],
    [createProposal, "book", "time_unknown"],
    [createProposal, "book", "conversation_unknown"],
    [rescheduleProposal, "move", "appointment_unknown"],
    [rescheduleProposal, "move", "time_unknown"],
    [cancelProposal, "cancel", "appointment_unknown"],
  ];

  it.each(cases)(
    "%o as %s with %s: an error with that reason, and nothing booked",
    async (...c) => {
      const [proposal, type, problem] = c;
      readAs(proposal.action, notUnderstood(type, problem));
      const out = await run([proposal]);
      expect(out.results).toEqual([
        {
          action: proposal.action,
          status: "error",
          reason: problem,
          idempotency_key: proposal.idempotency_key,
        },
      ]);
      expectNothingBooked();
    },
  );

  it.each([
    ["time_past", createProposal, "book"],
    ["appointment_closed", rescheduleProposal, "move"],
    ["appointment_closed", cancelProposal, "cancel"],
  ] as const)(
    "%s is a conflict of the agenda, with nothing booked",
    async (problem, proposal, type) => {
      readAs(proposal.action, notUnderstood(type, problem));
      const out = await run([proposal]);
      expect(out.results[0]).toMatchObject({ status: "slot_conflict", reason: problem });
      expectNothingBooked();
    },
  );

  it("stops every other action of the same answer, whatever the order", async () => {
    readAs("create-appointment", notUnderstood("book", "service_unknown"));
    for (const proposals of [
      [cancelProposal, createProposal],
      [createProposal, cancelProposal],
    ]) {
      const out = await run(proposals);
      const byAction = Object.fromEntries(out.results.map((r) => [r.action, r]));
      expect(byAction["create-appointment"]).toMatchObject({
        status: "error",
        reason: "service_unknown",
      });
      expect(byAction["cancel-appointment"]).toMatchObject({ status: "error", reason: "not_run" });
      expect(out.results.map((r) => r.action)).toEqual(proposals.map((p) => p.action));
    }
    expectNothingBooked();
  });

  it("stops a charge of the same answer too, and leaves a reply as it always was", async () => {
    readAs("create-appointment", notUnderstood("book", "time_unknown"));
    const out = await run([
      { action: "create-charge", params: { amount_total: 10 }, idempotency_key: "k-charge" },
      { action: "send-message", params: {}, idempotency_key: "k-message" },
      createProposal,
    ]);
    expect(out.results.map((r) => [r.action, r.status, r.reason])).toEqual([
      ["create-charge", "error", "not_run"],
      ["send-message", "deferred", undefined],
      ["create-appointment", "error", "time_unknown"],
    ]);
    expect(mocks.handleCreateCharge).not.toHaveBeenCalled();
  });
});

describe("the seam: after the first action that was not made, nothing else runs", () => {
  it("a booking whose slot was taken leaves the cancel after it not run", async () => {
    mocks.createAppointment.mockResolvedValue({ status: "slot_conflict", reason: "slot_conflict" });
    const out = await run([createProposal, cancelProposal]);
    expect(out.results.map((r) => [r.action, r.status, r.reason])).toEqual([
      ["create-appointment", "slot_conflict", "slot_taken"],
      ["cancel-appointment", "error", "not_run"],
    ]);
    expect(mocks.transitionAppointment).not.toHaveBeenCalled();
  });

  it("a charge that failed leaves the booking after it not run", async () => {
    mocks.handleCreateCharge.mockResolvedValue({ status: "error" });
    const out = await run([
      { action: "create-charge", params: {}, idempotency_key: "k-charge" },
      createProposal,
    ]);
    expect(out.results.map((r) => [r.action, r.status, r.reason])).toEqual([
      ["create-charge", "error", "failed"],
      ["create-appointment", "error", "not_run"],
    ]);
    expectNothingBooked();
  });

  it("actions that were made stay made, and say so", async () => {
    mocks.createAppointment.mockResolvedValue({ status: "slot_conflict", reason: "slot_conflict" });
    const out = await run([cancelProposal, createProposal]);
    expect(out.results.map((r) => [r.action, r.status])).toEqual([
      ["cancel-appointment", "success"],
      ["create-appointment", "slot_conflict"],
    ]);
  });
});

describe("the seam: a cancel", () => {
  it("cancels the appointment the business read, with the seam's own reason", async () => {
    const out = await run([cancelProposal]);
    expect(out.results).toEqual([
      {
        action: "cancel-appointment",
        status: "success",
        idempotency_key: cancelProposal.idempotency_key,
      },
    ]);
    expect(mocks.transitionAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      "cancelled",
      "ai_cancelled",
      {},
    );
  });

  it("the appointment's status refusing it is the conflict an approval stops on, never a success", async () => {
    mocks.transitionAppointment.mockRejectedValue(
      errors.appointmentInvalidState(APPOINTMENT, "cancel", "completed"),
    );
    const out = await run([cancelProposal]);
    expect(out.results).toEqual([
      {
        action: "cancel-appointment",
        status: "slot_conflict",
        reason: "appointment_closed",
        idempotency_key: cancelProposal.idempotency_key,
      },
    ]);
  });

  it("a repeat of a cancel is a success", async () => {
    mocks.transitionAppointment.mockResolvedValue({
      ok: true,
      status: "cancelled",
      changed: false,
    });
    const out = await run([cancelProposal]);
    expect(out.results[0]!.status).toBe("success");
    expect(mocks.appointmentWasReplaced).toHaveBeenCalledWith(ORG, APPOINTMENT);
  });

  it("an appointment that was moved meanwhile is not cancelled by a repeat: the one that replaced it stands", async () => {
    mocks.transitionAppointment.mockResolvedValue({
      ok: true,
      status: "cancelled",
      changed: false,
    });
    mocks.appointmentWasReplaced.mockResolvedValue(true);
    const out = await run([cancelProposal]);
    expect(out.results[0]).toMatchObject({ status: "slot_conflict", reason: "appointment_closed" });
  });

  it("an appointment that does not exist stays an error", async () => {
    mocks.transitionAppointment.mockRejectedValue(errors.notFound("Appointment", APPOINTMENT));
    const out = await run([cancelProposal]);
    expect(out.results[0]).toMatchObject({ status: "error", reason: "failed" });
  });
});

describe("the seam: a reschedule", () => {
  it("moves the appointment to the day and time read, under the proposal's key", async () => {
    const out = await run([rescheduleProposal]);
    expect(out.results[0]).toMatchObject({ status: "success", appointment_id: NEW_APPOINTMENT });
    expect(mocks.rescheduleAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      { date: "2027-01-06", start_time: "09:30", professional_id: MEMBER },
      undefined,
      { idempotencyKey: rescheduleProposal.idempotency_key },
    );
  });

  it.each([
    ["invalid_state", "appointment_closed"],
    ["reschedule_notice", "reschedule_notice"],
    ["time_required", "time_unknown"],
  ])("%s is the conflict an approval stops on, with no appointment", async (status, reason) => {
    mocks.rescheduleAppointment.mockResolvedValue({ status });
    const out = await run([rescheduleProposal]);
    expect(out.results).toEqual([
      {
        action: "reschedule-appointment",
        status: "slot_conflict",
        reason,
        idempotency_key: rescheduleProposal.idempotency_key,
      },
    ]);
  });

  it.each([
    ["slot_conflict", "slot_taken"],
    ["slot_not_offered", "slot_not_offered"],
  ])("a new slot refused as %s says %s", async (given, reason) => {
    mocks.rescheduleAppointment.mockResolvedValue({ status: "slot_conflict", reason: given });
    const out = await run([rescheduleProposal]);
    expect(out.results[0]).toMatchObject({ status: "slot_conflict", reason });
    expect(out.results[0]!.appointment_id).toBeUndefined();
  });

  it("a slot refused with no word of why is not said to be taken", async () => {
    mocks.rescheduleAppointment.mockResolvedValue({ status: "slot_conflict" });
    const out = await run([rescheduleProposal]);
    expect(out.results).toEqual([
      {
        action: "reschedule-appointment",
        status: "slot_conflict",
        idempotency_key: rescheduleProposal.idempotency_key,
      },
    ]);
  });

  it("the same proposal again answers the appointment it made and moves nothing", async () => {
    readAs("reschedule-appointment", { repeatOf: NEW_APPOINTMENT });
    const out = await run([rescheduleProposal]);
    expect(out.results[0]).toMatchObject({ status: "success", appointment_id: NEW_APPOINTMENT });
    expectNothingBooked();
  });
});

describe("the seam names who approved as the author of what is written", () => {
  const AUTHOR = { kind: "user", userId: APPROVER } as const;

  it("an author given is passed to the booking, the reschedule and the cancel", async () => {
    await run([createProposal, rescheduleProposal, cancelProposal], { author: AUTHOR });
    expect(mocks.createAppointment.mock.calls[0]![0]).toMatchObject({ author: AUTHOR });
    expect(mocks.rescheduleAppointment.mock.calls[0]![4]).toEqual({
      author: AUTHOR,
      idempotencyKey: rescheduleProposal.idempotency_key,
    });
    expect(mocks.transitionAppointment.mock.calls[0]![4]).toEqual({ author: AUTHOR });
    expect(mocks.findMembershipByClerkUser).not.toHaveBeenCalled();
  });

  it("the approver's login is turned into its membership, read once", async () => {
    await run([rescheduleProposal, cancelProposal], { approverClerkUserId: "clerk_approver" });
    expect(mocks.findMembershipByClerkUser).toHaveBeenCalledTimes(1);
    expect(mocks.findMembershipByClerkUser).toHaveBeenCalledWith(ORG, "clerk_approver");
    expect(mocks.rescheduleAppointment.mock.calls[0]![4]).toMatchObject({ author: AUTHOR });
    expect(mocks.transitionAppointment.mock.calls[0]![4]).toEqual({ author: AUTHOR });
  });

  it("with nobody approving, no author is named and none is looked for", async () => {
    await run([createProposal]);
    expect(mocks.createAppointment.mock.calls[0]![0]).not.toHaveProperty("author");
    expect(mocks.findMembershipByClerkUser).not.toHaveBeenCalled();
  });

  it("a login with no membership there names no author", async () => {
    mocks.findMembershipByClerkUser.mockResolvedValue(null);
    await run([cancelProposal], { approverClerkUserId: "clerk_stranger" });
    expect(mocks.transitionAppointment.mock.calls[0]![4]).toEqual({});
  });
});

describe("an approval never tells the customer what was not done", () => {
  /** The action is named in words; `partial` says whether another one had been made. */
  const refusal = (action: string, reason: string, partial = false) => ({
    code: "APPROVAL_ACTION_FAILED",
    httpStatus: 409,
    details: { approval_id: "ex-1", action, reason, partial },
  });

  it.each([
    ["service_unknown", createProposal, "book"],
    ["professional_unknown", createProposal, "book"],
    ["time_unknown", createProposal, "book"],
    ["time_past", createProposal, "book"],
    ["conversation_unknown", createProposal, "book"],
    ["appointment_unknown", rescheduleProposal, "move"],
    ["time_unknown", rescheduleProposal, "move"],
    ["appointment_closed", rescheduleProposal, "move"],
    ["appointment_unknown", cancelProposal, "cancel"],
    ["appointment_closed", cancelProposal, "cancel"],
  ] as const)(
    "%s: 409, nothing booked, nothing sent, the execution still waits",
    async (problem, proposal, type) => {
      waiting(proposal);
      readAs(proposal.action, notUnderstood(type, problem));
      await expect(approveIt()).rejects.toMatchObject(refusal(type, "not_possible"));
      expectNothingBooked();
      expectNothingSent();
    },
  );

  it("a slot somebody took: 409 by its own reason, nothing sent", async () => {
    waiting(createProposal);
    mocks.createAppointment.mockResolvedValue({ status: "slot_conflict", reason: "slot_conflict" });
    await expect(approveIt()).rejects.toMatchObject(refusal("book", "slot_taken"));
    expectNothingSent();
  });

  it("a booking that failed: 409, nothing sent", async () => {
    waiting(createProposal);
    mocks.createAppointment.mockRejectedValue(errors.notFound("Service", SERVICE));
    await expect(approveIt()).rejects.toMatchObject(refusal("book", "not_possible"));
    expectNothingSent();
  });

  it("a cancel of a completed appointment: 409, nothing sent, the execution still waits", async () => {
    waiting(cancelProposal);
    mocks.transitionAppointment.mockRejectedValue(
      errors.appointmentInvalidState(APPOINTMENT, "cancel", "completed"),
    );
    await expect(approveIt()).rejects.toMatchObject(refusal("cancel", "not_possible"));
    expectNothingSent();
  });

  it("a reschedule of an appointment somebody cancelled: 409, nothing sent", async () => {
    waiting(rescheduleProposal);
    mocks.rescheduleAppointment.mockResolvedValue({
      status: "invalid_state",
      current_status: "cancelled",
    });
    await expect(approveIt()).rejects.toMatchObject(refusal("move", "not_possible"));
    expectNothingSent();
  });

  it("a reschedule past the service's notice: 409, nothing sent", async () => {
    waiting(rescheduleProposal);
    mocks.rescheduleAppointment.mockResolvedValue({ status: "reschedule_notice" });
    await expect(approveIt()).rejects.toMatchObject(refusal("move", "not_possible"));
    expectNothingSent();
  });

  it("a charge that was not made: 409, nothing sent", async () => {
    waiting({ action: "create-charge", params: {}, idempotency_key: "k-charge" });
    mocks.handleCreateCharge.mockResolvedValue({ status: "error" });
    await expect(approveIt()).rejects.toMatchObject(refusal("charge", "not_possible"));
    expectNothingSent();
  });

  it("one action understood and one not: nothing is cancelled, nothing is sent", async () => {
    waiting(cancelProposal, createProposal);
    readAs("create-appointment", notUnderstood("book", "service_unknown"));
    await expect(approveIt()).rejects.toMatchObject(refusal("book", "not_possible"));
    expectNothingBooked();
    expectNothingSent();
  });

  it("one action made and the next not: 409 that says half was made, and nothing sent", async () => {
    waiting(cancelProposal, createProposal);
    mocks.createAppointment.mockResolvedValue({ status: "slot_conflict", reason: "slot_conflict" });
    await expect(approveIt()).rejects.toMatchObject(refusal("book", "slot_taken", true));
    expect(mocks.transitionAppointment).toHaveBeenCalledTimes(1);
    expectNothingSent();
    // What was made is kept on the answer, which goes on waiting.
    expect(doubles.saveWaitingPayload.mock.calls[0]![2]).toMatchObject({
      proposal_execution: {
        results: [
          { action: "cancel-appointment", status: "success" },
          { action: "create-appointment", status: "slot_conflict", reason: "slot_taken" },
        ],
      },
    });
  });

  it("a booking with the harness's names that was made is approved and answered once", async () => {
    waiting(createProposal);
    await expect(approveIt()).resolves.toEqual({ id: "ex-1", status: "done" });
    expect(mocks.createAppointment).toHaveBeenCalledTimes(1);
    expect(mocks.createAppointment.mock.calls[0]![0]).toMatchObject({
      author: { kind: "user", userId: APPROVER },
    });
    // The author is the caller's own: no login is looked up for it.
    expect(mocks.findMembershipByClerkUser).not.toHaveBeenCalled();
    expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(doubles.finishAnswer).toHaveBeenCalledTimes(1);
    expect(eventOf("execution.approved")).not.toBeNull();
  });

  it("a cancel of an appointment already cancelled is approved and answered once", async () => {
    waiting(cancelProposal);
    mocks.transitionAppointment.mockResolvedValue({
      ok: true,
      status: "cancelled",
      changed: false,
    });
    await expect(approveIt()).resolves.toEqual({ id: "ex-1", status: "done" });
    expect(doubles.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(doubles.finishAnswer).toHaveBeenCalledTimes(1);
  });
});
