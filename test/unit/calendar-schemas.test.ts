import { describe, expect, it } from "vitest";
import {
  availabilityQuery,
  calendarBody,
  createAppointmentBody,
  idParam,
  rescheduleBody,
  scheduleOverrideBody,
} from "@/modules/calendar/schemas.js";

describe("calendar schemas", () => {
  it("createAppointmentBody exige service_id uuid + date + start_time", () => {
    expect(createAppointmentBody.safeParse({}).success).toBe(false);
    expect(
      createAppointmentBody.safeParse({
        service_id: "0190d1a0-0000-7000-8000-000000000000",
        date: "2026-06-01",
        start_time: "09:00",
      }).success,
    ).toBe(true);
    expect(
      createAppointmentBody.safeParse({
        service_id: "x",
        date: "2026-06-01",
        start_time: "09:00",
      }).success,
    ).toBe(false);
  });
  it("date deve ser YYYY-MM-DD e start_time HH:MM", () => {
    expect(
      availabilityQuery.safeParse({
        service_id: "0190d1a0-0000-7000-8000-000000000000",
        date_from: "2026-6-1",
        date_to: "2026-06-02",
      }).success,
    ).toBe(false);
    expect(
      availabilityQuery.safeParse({
        service_id: "0190d1a0-0000-7000-8000-000000000000",
        date_from: "2026-06-01",
        date_to: "2026-06-02",
      }).success,
    ).toBe(true);
  });
  it("availabilityQuery rejeita range invertido e span > 92 dias, aceita span normal", () => {
    const sid = "0190d1a0-0000-7000-8000-000000000000";
    expect(
      availabilityQuery.safeParse({
        service_id: sid,
        date_from: "2026-06-10",
        date_to: "2026-06-01",
      }).success,
    ).toBe(false);
    expect(
      availabilityQuery.safeParse({
        service_id: sid,
        date_from: "2026-01-01",
        date_to: "2026-12-31",
      }).success,
    ).toBe(false);
    expect(
      availabilityQuery.safeParse({
        service_id: sid,
        date_from: "2026-06-01",
        date_to: "2026-06-30",
      }).success,
    ).toBe(true);
  });
  it("createAppointmentBody .strict() rejeita chaves desconhecidas", () => {
    expect(
      createAppointmentBody.safeParse({
        service_id: "0190d1a0-0000-7000-8000-000000000000",
        date: "2026-06-01",
        start_time: "09:00",
        unknown_key: 1,
      }).success,
    ).toBe(false);
  });
  it("idParam exige uuid", () => {
    expect(idParam.safeParse({ id: "nope" }).success).toBe(false);
  });
});

const SERVICE = "0190d1a0-0000-7000-8000-000000000000";

describe("calendar schemas — a day is a day and a time is a time", () => {
  const book = (date: string, start_time: string) =>
    createAppointmentBody.safeParse({ service_id: SERVICE, date, start_time }).success;

  it("refuses a day the calendar does not have", () => {
    expect(book("2026-06-30", "09:00")).toBe(true);
    expect(book("2028-02-29", "09:00")).toBe(true);
    for (const date of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-06-31", "2027-02-29"]) {
      expect(book(date, "09:00"), date).toBe(false);
    }
  });

  it("refuses a time the clock does not have", () => {
    expect(book("2026-06-30", "00:00")).toBe(true);
    expect(book("2026-06-30", "23:59")).toBe(true);
    for (const time of ["24:00", "09:60", "99:99", "9:00"]) {
      expect(book("2026-06-30", time), time).toBe(false);
    }
  });

  it("the free slots take real days only", () => {
    expect(
      availabilityQuery.safeParse({
        service_id: SERVICE,
        date_from: "2026-02-30",
        date_to: "2026-03-02",
      }).success,
    ).toBe(false);
  });
});

describe("calendar schemas — a reschedule takes the day and the time", () => {
  it("requires both", () => {
    expect(rescheduleBody.safeParse({ date: "2026-06-30", start_time: "10:00" }).success).toBe(
      true,
    );
    expect(rescheduleBody.safeParse({ start_time: "10:00" }).success).toBe(false);
    expect(rescheduleBody.safeParse({ date: "2026-06-30" }).success).toBe(false);
    expect(rescheduleBody.safeParse({}).success).toBe(false);
  });

  it("takes another professional, and no other field", () => {
    expect(
      rescheduleBody.safeParse({
        date: "2026-06-30",
        start_time: "10:00",
        professional_id: SERVICE,
      }).success,
    ).toBe(true);
    expect(
      rescheduleBody.safeParse({ date: "2026-06-30", start_time: "10:00", status: "confirmed" })
        .success,
    ).toBe(false);
  });

  it("refuses a day or a time that is none", () => {
    expect(rescheduleBody.safeParse({ date: "2026-02-30", start_time: "10:00" }).success).toBe(
      false,
    );
    expect(rescheduleBody.safeParse({ date: "2026-06-30", start_time: "25:00" }).success).toBe(
      false,
    );
  });
});

describe("calendar schemas — a calendar's time zone is never a hidden value", () => {
  it("leaves the time zone out when the caller sends none", () => {
    const parsed = calendarBody.parse({ name: "Main" });
    expect(parsed).toEqual({ name: "Main" });
    expect("timezone" in parsed).toBe(false);
  });

  it("takes an IANA time zone, and refuses anything else", () => {
    expect(calendarBody.safeParse({ name: "Main", timezone: "America/Manaus" }).success).toBe(true);
    expect(calendarBody.safeParse({ name: "Main", timezone: "UTC" }).success).toBe(true);
    for (const timezone of ["Sao Paulo", "GMT-3", "", "America/Nowhere"]) {
      expect(calendarBody.safeParse({ name: "Main", timezone }).success, timezone).toBe(false);
    }
  });
});

describe("calendar schemas — a schedule override that changes nothing is refused", () => {
  const override = (body: Record<string, unknown>) =>
    scheduleOverrideBody.safeParse({ date: "2026-06-10", ...body }).success;

  it("a block needs its start and its end", () => {
    expect(override({ type: "block", start_time: "14:00", end_time: "18:00" })).toBe(true);
    expect(override({ type: "block" })).toBe(false);
    expect(override({ type: "block", start_time: "14:00" })).toBe(false);
    expect(override({ type: "block", end_time: "18:00" })).toBe(false);
  });

  it("an extra period needs both too, as before", () => {
    expect(override({ type: "extra", start_time: "19:00", end_time: "21:00" })).toBe(true);
    expect(override({ type: "extra" })).toBe(false);
    expect(override({ type: "extra", start_time: "19:00" })).toBe(false);
  });

  it("a period ends after it starts", () => {
    for (const type of ["block", "extra"]) {
      expect(override({ type, start_time: "18:00", end_time: "14:00" }), type).toBe(false);
      expect(override({ type, start_time: "14:00", end_time: "14:00" }), type).toBe(false);
    }
  });

  it("a whole day off needs no time", () => {
    expect(override({ type: "holiday" })).toBe(true);
    expect(override({ type: "holiday", reason: "Day off" })).toBe(true);
  });
});
