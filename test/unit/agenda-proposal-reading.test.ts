/**
 * Unit — what the AI's proposal for the agenda asks, read from its parameters
 * with no database (src/modules/calendar/seam-context.ts, `readAgendaAsk`).
 *
 * The proposals are built from a copy of the agent harness's own tool
 * parameters (test/fixtures/harness-agenda-proposals.ts): every name the
 * harness sends is read, with each optional name left out in turn, and each
 * name the harness requires left out to see what the backend then answers.
 *
 * What must hold: a service, a professional, a day or a time that is not
 * understood is a problem, never a value made up; the name and the phone the
 * model wrote are never read; the names the server took before the harness's
 * (`start_at`, `professional_id`) still count.
 */
import { describe, expect, it } from "vitest";

import {
  AGENDA_PROBLEMS,
  agendaActionType,
  readAgendaAsk,
  type AgendaAsk,
} from "@/modules/calendar/seam-context.js";

import {
  HARNESS_AGENDA_TOOLS,
  WRITTEN_BY_THE_MODEL,
  cancelAppointmentParams,
  createAppointmentParams,
  optionalSubsets,
  rescheduleAppointmentParams,
  without,
} from "../fixtures/harness-agenda-proposals.js";

const CALENDAR = "0190d1a0-0000-7000-8000-0000000000c1";
const SERVICE = "0190d1a0-0000-7000-8000-0000000000d1";
const MEMBER = "0190d1a0-0000-7000-8000-0000000000e1";
const OTHER_MEMBER = "0190d1a0-0000-7000-8000-0000000000e2";
const APPOINTMENT = "0190d1a0-0000-7000-8000-0000000000b1";

const create = () =>
  createAppointmentParams({
    calendarId: CALENDAR,
    serviceId: SERVICE,
    memberId: MEMBER,
    date: "2027-01-05",
    startTime: "14:00",
  });
const reschedule = () =>
  rescheduleAppointmentParams({
    appointmentId: APPOINTMENT,
    newDate: "2027-01-06",
    newStartTime: "09:30",
  });
const cancel = () => cancelAppointmentParams({ appointmentId: APPOINTMENT });

function askOf(type: "book" | "move" | "cancel", params: unknown): AgendaAsk {
  const reading = readAgendaAsk(type, params);
  expect(reading.problem, JSON.stringify(params)).toBeNull();
  return reading.ask!;
}

function problemOf(type: "book" | "move" | "cancel", params: unknown): string {
  const reading = readAgendaAsk(type, params);
  expect(reading.ask, JSON.stringify(params)).toBeNull();
  return reading.problem!;
}

describe("the three actions of the agenda", () => {
  it("are the harness's three tools that write an appointment, and nothing else", () => {
    expect(Object.keys(HARNESS_AGENDA_TOOLS).map(agendaActionType)).toEqual([
      "book",
      "move",
      "cancel",
    ]);
    for (const other of ["waitlist-add", "create-charge", "create-refund", "send-message", "x"]) {
      expect(agendaActionType(other), other).toBeNull();
    }
    // A name of `Object.prototype` is no action.
    expect(agendaActionType("constructor")).toBeNull();
  });
});

describe("create-appointment, with the harness's names", () => {
  it("reads the service, the professional (`member_id`), the day and the time", () => {
    expect(askOf("book", create())).toEqual({
      type: "book",
      serviceId: SERVICE,
      professionalId: MEMBER,
      appointmentId: null,
      local: { date: "2027-01-05", startTime: "14:00" },
      instant: null,
    });
  });

  it("is read with each optional name left out: no professional is anyone, never a guess", () => {
    for (const left of optionalSubsets("create-appointment")) {
      const ask = askOf("book", without(create(), left));
      expect(ask.serviceId, left.join()).toBe(SERVICE);
      expect(ask.local, left.join()).toEqual({ date: "2027-01-05", startTime: "14:00" });
      expect(ask.professionalId, left.join()).toBe(left.includes("member_id") ? null : MEMBER);
    }
  });

  it("without a name the harness requires: a problem for what a booking needs, nothing for what the server chooses", () => {
    const answers: Record<string, string | null> = {};
    for (const name of HARNESS_AGENDA_TOOLS["create-appointment"].required) {
      answers[name] = readAgendaAsk("book", without(create(), [name])).problem;
    }
    expect(answers).toEqual({
      // The calendar is the business's, and the customer the conversation's.
      calendar_id: null,
      customer_name: null,
      service_id: "service_unknown",
      date: "time_unknown",
      start_time: "time_unknown",
    });
  });

  it("never reads the name or the phone the model wrote", () => {
    const read = JSON.stringify(readAgendaAsk("book", create()));
    expect(read).not.toContain(WRITTEN_BY_THE_MODEL.customer_name);
    expect(read).not.toContain(WRITTEN_BY_THE_MODEL.customer_phone);
    expect(read).not.toContain(CALENDAR);
  });
});

describe("reschedule-appointment, with the harness's names", () => {
  it("reads the appointment, the new day and the new time", () => {
    expect(askOf("move", reschedule())).toEqual({
      type: "move",
      serviceId: null,
      professionalId: null,
      appointmentId: APPOINTMENT,
      local: { date: "2027-01-06", startTime: "09:30" },
      instant: null,
    });
  });

  it("without a name the harness requires is a problem, each one", () => {
    const answers: Record<string, string | null> = {};
    for (const name of HARNESS_AGENDA_TOOLS["reschedule-appointment"].required) {
      answers[name] = readAgendaAsk("move", without(reschedule(), [name])).problem;
    }
    expect(answers).toEqual({
      appointment_id: "appointment_unknown",
      new_date: "time_unknown",
      new_start_time: "time_unknown",
    });
  });

  it("does not take a booking's names for the new slot", () => {
    const params = { appointment_id: APPOINTMENT, date: "2027-01-06", start_time: "09:30" };
    expect(problemOf("move", params)).toBe("time_unknown");
  });
});

describe("cancel-appointment, with the harness's names", () => {
  it("reads the appointment, with and without the reason, and never the reason itself", () => {
    for (const left of optionalSubsets("cancel-appointment")) {
      const reading = readAgendaAsk("cancel", without(cancel(), left));
      expect(reading.ask, left.join()).toEqual({
        type: "cancel",
        serviceId: null,
        professionalId: null,
        appointmentId: APPOINTMENT,
        local: null,
        instant: null,
      });
      expect(JSON.stringify(reading)).not.toContain("the customer asked");
    }
  });

  it("without the appointment is a problem", () => {
    expect(problemOf("cancel", without(cancel(), ["appointment_id"]))).toBe("appointment_unknown");
    expect(problemOf("cancel", { appointment_id: "the one on tuesday" })).toBe(
      "appointment_unknown",
    );
  });
});

describe("the names the server took before the harness's still count", () => {
  it("an instant with its offset, and `professional_id`", () => {
    const ask = askOf("book", {
      service_id: SERVICE,
      professional_id: MEMBER,
      start_at: "2027-01-05T17:00:00Z",
    });
    expect(ask).toMatchObject({
      professionalId: MEMBER,
      local: null,
      instant: "2027-01-05T17:00:00.000Z",
    });
    expect(
      askOf("move", { appointment_id: APPOINTMENT, start_at: "2027-01-05T14:00:00-03:00" }).instant,
    ).toBe("2027-01-05T17:00:00.000Z");
  });

  it("both ways of saying the time are kept, to be compared where the time zone is known", () => {
    const ask = askOf("book", { ...create(), start_at: "2027-01-05T17:00:00Z" });
    expect(ask.local).toEqual({ date: "2027-01-05", startTime: "14:00" });
    expect(ask.instant).toBe("2027-01-05T17:00:00.000Z");
  });

  it("the professional named twice must be the same one", () => {
    expect(askOf("book", { ...create(), professional_id: MEMBER }).professionalId).toBe(MEMBER);
    expect(
      askOf("book", { ...create(), professional_id: MEMBER.toUpperCase() }).professionalId,
    ).toBe(MEMBER);
    expect(problemOf("book", { ...create(), professional_id: OTHER_MEMBER })).toBe(
      "professional_unknown",
    );
  });
});

describe("what is not understood is a problem, never a value made up", () => {
  it("a service that is no id", () => {
    for (const service of ["haircut", "", "   ", 7, null, { id: SERVICE }, [SERVICE]]) {
      expect(problemOf("book", { ...create(), service_id: service }), String(service)).toBe(
        "service_unknown",
      );
    }
  });

  it("a professional that is no id: never booked with anyone available instead", () => {
    for (const member of ["A Name", 3, { id: MEMBER }, true]) {
      expect(problemOf("book", { ...create(), member_id: member }), String(member)).toBe(
        "professional_unknown",
      );
    }
  });

  it("a professional left blank is no professional named", () => {
    for (const member of ["", "  ", null, undefined]) {
      expect(askOf("book", { ...create(), member_id: member }).professionalId).toBeNull();
    }
  });

  it("a day that is not `YYYY-MM-DD` of the calendar", () => {
    for (const date of [
      "05/01/2027",
      "2027-1-5",
      "2027-02-30",
      "tomorrow",
      "2027-01-05T14:00:00Z",
      "2027-01-05 14:00",
      20270105,
      { date: "2027-01-05" },
    ]) {
      expect(problemOf("book", { ...create(), date }), String(date)).toBe("time_unknown");
      expect(problemOf("move", { ...reschedule(), new_date: date }), String(date)).toBe(
        "time_unknown",
      );
    }
  });

  it("a time that is not `HH:MM` of the clock", () => {
    for (const time of ["9:00", "14h", "14:00:00", "24:00", "2pm", "14.00", 14, "morning"]) {
      expect(problemOf("book", { ...create(), start_time: time }), String(time)).toBe(
        "time_unknown",
      );
      expect(problemOf("move", { ...reschedule(), new_start_time: time }), String(time)).toBe(
        "time_unknown",
      );
    }
  });

  it("an instant with no offset, off the minute, or that is no instant", () => {
    for (const instant of [
      "2027-01-05T14:00:00",
      "2027-01-05 14:00:00Z",
      "2027-01-05",
      "tomorrow",
      "now",
      "next tuesday",
      "2027-01-05T14:00:30Z",
      "2027-01-05T14:00:00.500Z",
      "2027-02-30T14:00:00Z",
      "2027-01-05T25:00:00Z",
      "2027-01-05T14:00:00+99:00",
      1799157600,
    ]) {
      const params = { service_id: SERVICE, start_at: instant };
      expect(problemOf("book", params), String(instant)).toBe("time_unknown");
    }
  });

  it("an unreadable instant spoils a readable day and time: the proposal says two things", () => {
    expect(problemOf("book", { ...create(), start_at: "tomorrow" })).toBe("time_unknown");
  });

  it("parameters that are no object", () => {
    for (const params of [null, undefined, "create", 3, [create()]]) {
      expect(problemOf("book", params)).toBe("service_unknown");
      expect(problemOf("cancel", params)).toBe("appointment_unknown");
    }
  });

  it("every problem is one of the fixed words", () => {
    const seen = [
      problemOf("book", {}),
      problemOf("book", { ...create(), member_id: "x" }),
      problemOf("book", without(create(), ["date"])),
      problemOf("cancel", {}),
    ];
    for (const problem of seen) expect(AGENDA_PROBLEMS).toContain(problem);
  });
});
