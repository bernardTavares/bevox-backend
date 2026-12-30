/**
 * Unit — what the AI's booking seam and an approval do when the calendar
 * refuses a reschedule or a cancel by the appointment's status
 * (src/modules/executions/seams.ts, src/modules/executions/service.ts).
 *
 * The real seam and the real approval run here; the calendar's functions, the
 * context of the conversation, the execution's rows and the delivery are
 * replaced. What must hold: a refused reschedule or cancel stops the approval
 * with 409 before anything is sent, so the customer never reads "done" for
 * something that was not done; a repeat of a cancel is a success.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
  transitionAppointment: vi.fn(),
  resolveConversationCalendarContext: vi.fn(),
  deliverToChannel: vi.fn(async () => ({ status: "skipped_empty_text" })),
  findApprovable: vi.fn(),
  insertApprovalAudit: vi.fn(async () => undefined),
  listPendingApprovals: vi.fn(),
  transitionApproved: vi.fn(async () => true),
  transitionError: vi.fn(async () => true),
  transitionRejected: vi.fn(async () => true),
  releaseGuardAndPromote: vi.fn(async () => true),
}));
vi.mock("@/modules/calendar/booking.js", () => ({
  createAppointment: mocks.createAppointment,
  rescheduleAppointment: mocks.rescheduleAppointment,
  transitionAppointment: mocks.transitionAppointment,
}));
vi.mock("@/modules/calendar/seam-context.js", () => ({
  resolveConversationCalendarContext: mocks.resolveConversationCalendarContext,
}));
vi.mock("@/modules/executions/seams.js", async () => {
  // The real seam of the proposals; only the delivery is replaced.
  const actual = await vi.importActual<typeof SeamsModule>("@/modules/executions/seams.js");
  return { ...actual, deliverToChannel: mocks.deliverToChannel };
});
vi.mock("@/modules/executions/repository.js", () => ({
  findApprovable: mocks.findApprovable,
  insertApprovalAudit: mocks.insertApprovalAudit,
  listPendingApprovals: mocks.listPendingApprovals,
  transitionApproved: mocks.transitionApproved,
  transitionError: mocks.transitionError,
  transitionRejected: mocks.transitionRejected,
}));
vi.mock("@/modules/orchestration/guard.js", () => ({
  releaseGuardAndPromote: mocks.releaseGuardAndPromote,
}));

import type * as SeamsModule from "@/modules/executions/seams.js";
import { executeProposals, type Proposal } from "@/modules/executions/seams.js";
import { approve } from "@/modules/executions/service.js";
import { errors } from "@/shared/errors.js";

const ORG = "0190d1a0-0000-7000-8000-0000000000a1";
const APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b1";
const NEW_APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b2";

const cancelProposal: Proposal = {
  action: "cancel-appointment",
  params: { appointment_id: APPOINTMENT },
  idempotency_key: "k-cancel",
};
const rescheduleProposal: Proposal = {
  action: "reschedule-appointment",
  params: { appointment_id: APPOINTMENT, start_at: "2026-06-30T13:00:00Z" },
  idempotency_key: "k-move",
};

function run(proposals: Proposal[]) {
  return executeProposals({
    organizationId: ORG,
    executionId: "ex-1",
    conversationId: "conv-1",
    proposals,
  });
}

/** An execution that waits for approval, with the AI's text and one proposal. */
function waiting(proposal: Proposal) {
  mocks.findApprovable.mockResolvedValue({
    id: "ex-1",
    organization_id: ORG,
    conversation_id: "conv-1",
    status: "waiting_approval",
    current_owner_type: "ai",
    result_payload: { response_text: "It is done.", proposals: [proposal] },
  });
}

function expectNothingSent() {
  expect(mocks.deliverToChannel).not.toHaveBeenCalled();
  expect(mocks.transitionApproved).not.toHaveBeenCalled();
  expect(mocks.transitionError).not.toHaveBeenCalled();
  expect(mocks.releaseGuardAndPromote).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveConversationCalendarContext.mockResolvedValue({
    calendarId: "0190d1a0-0000-7000-8000-0000000000c1",
    calendarTimezone: "America/Sao_Paulo",
    serviceId: "",
    date: "2026-06-30",
    startTime: "10:00",
    appointmentId: APPOINTMENT,
  });
});

describe("the seam: a cancel the appointment's status refuses", () => {
  it("is the conflict an approval stops on, never a success", async () => {
    mocks.transitionAppointment.mockRejectedValue(
      errors.appointmentInvalidState(APPOINTMENT, "cancel", "completed"),
    );
    const out = await run([cancelProposal]);
    expect(out.results).toEqual([
      { action: "cancel-appointment", status: "slot_conflict", idempotency_key: "k-cancel" },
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
    expect(mocks.transitionAppointment).toHaveBeenCalledWith(
      ORG,
      APPOINTMENT,
      "cancelled",
      "ai_cancelled",
    );
  });

  it("an appointment that does not exist stays an error", async () => {
    mocks.transitionAppointment.mockRejectedValue(errors.notFound("Appointment", APPOINTMENT));
    const out = await run([cancelProposal]);
    expect(out.results[0]!.status).toBe("error");
  });
});

describe("the seam: a reschedule that booked nothing", () => {
  it.each(["invalid_state", "reschedule_notice", "time_required", "slot_conflict"])(
    "%s is the conflict an approval stops on, with no appointment",
    async (status) => {
      mocks.rescheduleAppointment.mockResolvedValue({ status });
      const out = await run([rescheduleProposal]);
      expect(out.results).toEqual([
        {
          action: "reschedule-appointment",
          status: "slot_conflict",
          appointment_id: undefined,
          idempotency_key: "k-move",
        },
      ]);
    },
  );

  it("a booked one is a success with the new appointment", async () => {
    mocks.rescheduleAppointment.mockResolvedValue({
      status: "booked",
      appointment_id: NEW_APPOINTMENT,
      replaces: APPOINTMENT,
    });
    const out = await run([rescheduleProposal]);
    expect(out.results[0]).toMatchObject({ status: "success", appointment_id: NEW_APPOINTMENT });
  });
});

describe("an approval never tells the customer what the calendar refused", () => {
  const conflictOf = (action: string) => ({
    code: "CONFLICT",
    httpStatus: 409,
    message: "slot_conflict",
    details: { execution_id: "ex-1", action },
  });

  it("a cancel of a completed appointment: 409, nothing sent, the execution still waits", async () => {
    waiting(cancelProposal);
    mocks.transitionAppointment.mockRejectedValue(
      errors.appointmentInvalidState(APPOINTMENT, "cancel", "completed"),
    );
    await expect(approve(ORG, "ex-1", "clerk_approver")).rejects.toMatchObject(
      conflictOf("cancel-appointment"),
    );
    expectNothingSent();
  });

  it("a reschedule of an appointment somebody cancelled: 409, nothing sent", async () => {
    waiting(rescheduleProposal);
    mocks.rescheduleAppointment.mockResolvedValue({
      status: "invalid_state",
      current_status: "cancelled",
    });
    await expect(approve(ORG, "ex-1", "clerk_approver")).rejects.toMatchObject(
      conflictOf("reschedule-appointment"),
    );
    expectNothingSent();
  });

  it("a reschedule past the service's notice: 409, nothing sent", async () => {
    waiting(rescheduleProposal);
    mocks.rescheduleAppointment.mockResolvedValue({ status: "reschedule_notice" });
    await expect(approve(ORG, "ex-1", "clerk_approver")).rejects.toMatchObject(
      conflictOf("reschedule-appointment"),
    );
    expectNothingSent();
  });

  it("a cancel of an appointment already cancelled is approved and answered once", async () => {
    waiting(cancelProposal);
    mocks.transitionAppointment.mockResolvedValue({
      ok: true,
      status: "cancelled",
      changed: false,
    });
    await expect(approve(ORG, "ex-1", "clerk_approver")).resolves.toEqual({
      id: "ex-1",
      status: "done",
    });
    expect(mocks.deliverToChannel).toHaveBeenCalledTimes(1);
    expect(mocks.transitionApproved).toHaveBeenCalledTimes(1);
  });
});
