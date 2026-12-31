/**
 * Unit — the rule of an appointment's statuses (src/modules/calendar/booking.ts),
 * without a database:
 *
 *  - the whole table, every status against every action: what is applied,
 *    what is a repeat (answered the same, nothing written) and what is
 *    refused;
 *  - the refusal: 409 `APPOINTMENT_INVALID_STATE` with the appointment, the
 *    action and the current status, and nothing else;
 *  - what a route answers for each outcome of a reschedule that booked
 *    nothing.
 *
 * The same rule under its lock, against Postgres, is in
 * test/integration/calendar-booking-rules.test.ts.
 */
import { describe, expect, it } from "vitest";

import {
  APPOINTMENT_ACTIONS,
  APPOINTMENT_STATUSES,
  type AppointmentAction,
  type AppointmentDecision,
  type AppointmentStatus,
  appointmentStatusAfter,
  appointmentStatusesAllowing,
  decideAppointmentAction,
  rescheduleRefusal,
} from "@/modules/calendar/booking.js";
import { ERROR_CODES, errors } from "@/shared/errors.js";

const APPOINTMENT = "0190d1a0-0000-7000-8000-00000000000a";

/** The table, written out: one line a status, one column an action. */
const TABLE: Record<AppointmentStatus, Record<AppointmentAction, AppointmentDecision>> = {
  scheduled: {
    confirm: "apply",
    cancel: "apply",
    complete: "apply",
    no_show: "apply",
    reschedule: "apply",
  },
  confirmed: {
    confirm: "repeat",
    cancel: "apply",
    complete: "apply",
    no_show: "apply",
    reschedule: "apply",
  },
  cancelled: {
    confirm: "refuse",
    cancel: "repeat",
    complete: "refuse",
    no_show: "refuse",
    reschedule: "refuse",
  },
  completed: {
    confirm: "refuse",
    cancel: "refuse",
    complete: "repeat",
    no_show: "refuse",
    reschedule: "refuse",
  },
  no_show: {
    confirm: "refuse",
    cancel: "refuse",
    complete: "refuse",
    no_show: "repeat",
    reschedule: "refuse",
  },
};

describe("the rule of an appointment's statuses", () => {
  it("knows the five statuses and the five actions", () => {
    expect([...APPOINTMENT_STATUSES]).toEqual([
      "scheduled",
      "confirmed",
      "cancelled",
      "completed",
      "no_show",
    ]);
    expect([...APPOINTMENT_ACTIONS]).toEqual([
      "confirm",
      "cancel",
      "complete",
      "no_show",
      "reschedule",
    ]);
  });

  for (const status of APPOINTMENT_STATUSES) {
    for (const action of APPOINTMENT_ACTIONS) {
      it(`${action} on ${status}: ${TABLE[status][action]}`, () => {
        expect(decideAppointmentAction(status, action)).toBe(TABLE[status][action]);
      });
    }
  }

  it("says where each action leaves the appointment", () => {
    expect(appointmentStatusAfter("confirm")).toBe("confirmed");
    expect(appointmentStatusAfter("cancel")).toBe("cancelled");
    expect(appointmentStatusAfter("complete")).toBe("completed");
    expect(appointmentStatusAfter("no_show")).toBe("no_show");
    // A reschedule cancels the old appointment.
    expect(appointmentStatusAfter("reschedule")).toBe("cancelled");
  });

  it("a cancelled appointment never comes back, whatever is asked", () => {
    for (const action of APPOINTMENT_ACTIONS) {
      expect(decideAppointmentAction("cancelled", action), action).not.toBe("apply");
    }
  });

  it("the three final statuses take no action but their own repeat", () => {
    for (const status of ["cancelled", "completed", "no_show"] as const) {
      const applied = APPOINTMENT_ACTIONS.filter(
        (action) => decideAppointmentAction(status, action) === "apply",
      );
      expect(applied, status).toEqual([]);
    }
  });

  it("a reschedule is never a repeat: the second one is refused", () => {
    for (const status of APPOINTMENT_STATUSES) {
      expect(decideAppointmentAction(status, "reschedule"), status).not.toBe("repeat");
    }
  });

  it("refuses a status it does not know", () => {
    for (const action of APPOINTMENT_ACTIONS) {
      expect(decideAppointmentAction("archived", action), action).toBe("refuse");
      expect(decideAppointmentAction("", action), action).toBe("refuse");
    }
  });

  it("names the statuses an action applies from, exactly the ones the rule applies it on", () => {
    for (const action of APPOINTMENT_ACTIONS) {
      expect([...appointmentStatusesAllowing(action)].sort(), action).toEqual(
        APPOINTMENT_STATUSES.filter(
          (status) => decideAppointmentAction(status, action) === "apply",
        ).sort(),
      );
    }
    // What a change from a synchronized calendar may still cancel or move.
    expect(appointmentStatusesAllowing("cancel")).toEqual(["scheduled", "confirmed"]);
    expect(appointmentStatusesAllowing("reschedule")).toEqual(["scheduled", "confirmed"]);
  });
});

describe("the refusal of an action by the appointment's status", () => {
  it("is 409 APPOINTMENT_INVALID_STATE with the appointment, the action and the status", () => {
    const err = errors.appointmentInvalidState(APPOINTMENT, "confirm", "cancelled");
    expect(err.code).toBe("APPOINTMENT_INVALID_STATE");
    expect(err.httpStatus).toBe(409);
    expect(err.details).toEqual({
      appointment_id: APPOINTMENT,
      action: "confirm",
      status: "cancelled",
    });
    // The message is logged: ids and codes only.
    expect(err.message).toBe(
      "The action confirm is not allowed on an appointment that is cancelled",
    );
  });

  it("is a code of the list, added at its end", () => {
    expect(ERROR_CODES).toContain("APPOINTMENT_INVALID_STATE");
    expect(ERROR_CODES.indexOf("APPOINTMENT_INVALID_STATE")).toBeGreaterThan(
      ERROR_CODES.indexOf("INTERNAL"),
    );
  });
});

describe("what a route answers for a reschedule that booked nothing", () => {
  it("nothing, when it booked", () => {
    expect(
      rescheduleRefusal(APPOINTMENT, {
        status: "booked",
        appointment_id: "0190d1a0-0000-7000-8000-00000000000b",
        replaces: APPOINTMENT,
      }),
    ).toBeNull();
  });

  it("the status refusal, with the current status", () => {
    const err = rescheduleRefusal(APPOINTMENT, {
      status: "invalid_state",
      current_status: "completed",
    });
    expect(err).toMatchObject({
      code: "APPOINTMENT_INVALID_STATE",
      httpStatus: 409,
      details: { appointment_id: APPOINTMENT, action: "reschedule", status: "completed" },
    });
  });

  it("the slot conflict, by its old message and by a reason", () => {
    expect(
      rescheduleRefusal(APPOINTMENT, { status: "slot_conflict", reason: "slot_not_offered" }),
    ).toMatchObject({
      code: "CONFLICT",
      message: "slot_conflict",
      details: { appointment_id: APPOINTMENT, reason: "slot_not_offered" },
    });
    const err = rescheduleRefusal(APPOINTMENT, { status: "slot_conflict" });
    expect(err).toMatchObject({
      code: "CONFLICT",
      httpStatus: 409,
      message: "slot_conflict",
      details: { appointment_id: APPOINTMENT, reason: "slot_conflict" },
    });
  });

  it("the notice to reschedule that has passed, by a reason", () => {
    const err = rescheduleRefusal(APPOINTMENT, { status: "reschedule_notice" });
    expect(err).toMatchObject({
      code: "CONFLICT",
      httpStatus: 409,
      details: { appointment_id: APPOINTMENT, reason: "reschedule_notice" },
    });
  });

  it("a missing day or time, as a bad request", () => {
    const err = rescheduleRefusal(APPOINTMENT, { status: "time_required" });
    expect(err).toMatchObject({
      code: "INVALID_INPUT",
      httpStatus: 400,
      details: { appointment_id: APPOINTMENT },
    });
  });
});
