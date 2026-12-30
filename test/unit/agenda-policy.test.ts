/**
 * Unit — the rules of the agenda (src/modules/agenda/policy.ts): the minimum
 * role of each thing the module does, how much of the agenda a caller reaches
 * (the whole organization's, or only the appointments of the professional its
 * membership is linked to), that a caller tied to its own professional does
 * nothing but read, and the days of a period, counted without a clock and
 * without a time zone. No database here.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  type AgendaAction,
  AGENDA_AVAILABILITY_MAX_DAYS,
  AGENDA_LIST_MAX_DAYS,
  AGENDA_MINIMUM,
  AGENDA_SUMMARY_MAX_DAYS,
  AGENDA_WHOLE_MINIMUM,
  agendaDaysOf,
  agendaDaySpan,
  agendaPeriodProblem,
  agendaReach,
  agendaWeekOf,
  type AgendaCaller,
  isAgendaDay,
  requireAgendaMinimum,
} from "@/modules/agenda/policy.js";
import { AppError } from "@/shared/errors.js";

const MEMBERSHIP = "01a28651-0000-7000-8000-0000000000aa";

const ORDER = ["professional_viewer", "operator", "admin", "owner"] as const;
type Role = (typeof ORDER)[number];

function caller(role: Role | null): AgendaCaller {
  return {
    author: { kind: "user", userId: MEMBERSHIP },
    // `null` stands for a role the module does not know: below every minimum.
    atLeast: (minimum) => role !== null && ORDER.indexOf(role) >= ORDER.indexOf(minimum),
    reach: { kind: "organization" },
  };
}

/** Everything the module does besides reading the agenda. */
const BEYOND_READING: readonly AgendaAction[] = [
  "options",
  "availability",
  "book",
  "confirm",
  "cancel",
  "reschedule",
];

function refusalOf(run: () => void): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

const realZone = process.env.TZ;
afterEach(() => {
  if (realZone === undefined) delete process.env.TZ;
  else process.env.TZ = realZone;
});

describe("who may read", () => {
  it("reading asks the lowest role; the whole agenda, and everything that is not a read of it, asks operator", () => {
    expect(AGENDA_MINIMUM).toEqual({
      read: "professional_viewer",
      options: "operator",
      availability: "operator",
      book: "operator",
      confirm: "operator",
      cancel: "operator",
      reschedule: "operator",
    });
    expect(Object.isFrozen(AGENDA_MINIMUM)).toBe(true);
    expect(AGENDA_WHOLE_MINIMUM).toBe("operator");
    expect(Object.keys(AGENDA_MINIMUM).filter((what) => what !== "read")).toEqual(BEYOND_READING);
  });

  it("lets every role read, and refuses a role it does not know", () => {
    for (const role of ORDER) {
      expect(() => requireAgendaMinimum(caller(role), "read"), role).not.toThrow();
    }
    let thrown: unknown;
    try {
      requireAgendaMinimum(caller(null), "read");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({
      code: "FORBIDDEN",
      httpStatus: 403,
      details: { required_role: "professional_viewer" },
    });
  });
});

describe("who may do more than read", () => {
  for (const what of BEYOND_READING) {
    it(`${what}: the reception, the admin and the owner; never a professional_viewer`, () => {
      for (const role of ["operator", "admin", "owner"] as const) {
        expect(() => requireAgendaMinimum(caller(role), what), role).not.toThrow();
      }
      for (const role of ["professional_viewer", null] as const) {
        const thrown = refusalOf(() => requireAgendaMinimum(caller(role), what));
        expect(thrown, String(role)).toBeInstanceOf(AppError);
        expect(thrown, String(role)).toMatchObject({
          code: "FORBIDDEN",
          httpStatus: 403,
          details: { required_role: "operator" },
        });
      }
    });
  }

  it("a caller tied to its own professional does nothing but read, whatever it says it reaches", () => {
    // A caller built wrong: restricted to its own, and answering yes to every minimum.
    const tied: AgendaCaller = {
      author: { kind: "user", userId: MEMBERSHIP },
      atLeast: () => true,
      reach: { kind: "own", membershipId: MEMBERSHIP },
    };
    expect(() => requireAgendaMinimum(tied, "read")).not.toThrow();
    for (const what of BEYOND_READING) {
      const thrown = refusalOf(() => requireAgendaMinimum(tied, what));
      expect(thrown, what).toBeInstanceOf(AppError);
      expect(thrown, what).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "operator" },
      });
    }
  });
});

describe("how much of the agenda a caller reaches", () => {
  it("a professional_viewer reaches only what its own membership is linked to", () => {
    expect(agendaReach("professional_viewer", MEMBERSHIP)).toEqual({
      kind: "own",
      membershipId: MEMBERSHIP,
    });
  });

  it("an operator, an admin and an owner reach the whole organization's", () => {
    for (const role of ["operator", "admin", "owner"] as const) {
      expect(agendaReach(role, MEMBERSHIP), role).toEqual({ kind: "organization" });
    }
  });

  it("a partner key is never restricted, and needs no membership", () => {
    expect(agendaReach("partner", null)).toEqual({ kind: "organization" });
  });

  it("a role it does not know reaches no more than a professional_viewer", () => {
    expect(agendaReach("manager" as Role, MEMBERSHIP)).toEqual({
      kind: "own",
      membershipId: MEMBERSHIP,
    });
  });

  it("a restricted caller without a membership is a fault, never the whole agenda", () => {
    for (const missing of [null, ""]) {
      let thrown: unknown;
      try {
        agendaReach("professional_viewer", missing);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({ code: "INTERNAL", httpStatus: 500 });
    }
  });
});

describe("a day", () => {
  it("is YYYY-MM-DD of a day the calendar has", () => {
    for (const day of ["2027-01-12", "2024-02-29", "2000-02-29", "0001-01-01", "9999-12-31"]) {
      expect(isAgendaDay(day), day).toBe(true);
    }
  });

  it("is nothing else", () => {
    for (const text of [
      "2027-02-29",
      "2100-02-29",
      "2027-02-30",
      "2027-04-31",
      "2027-13-01",
      "2027-00-10",
      "2027-01-00",
      "2027-01-32",
      "0000-01-01",
      "2027-1-12",
      "27-01-12",
      "2027/01/12",
      "2027-01-12T00:00:00Z",
      " 2027-01-12",
      "2027-01-12 ",
      "",
      "today",
    ]) {
      expect(isAgendaDay(text), text).toBe(false);
    }
    for (const value of [undefined, null, 20270112, ["2027-01-12"], { day: "2027-01-12" }]) {
      expect(isAgendaDay(value)).toBe(false);
    }
  });
});

describe("a period", () => {
  it("counts its days with both ends", () => {
    expect(agendaDaySpan("2027-01-12", "2027-01-12")).toBe(1);
    expect(agendaDaySpan("2027-01-11", "2027-01-17")).toBe(7);
    expect(agendaDaySpan("2026-12-28", "2027-02-07")).toBe(42);
    // Across the end of February, in a leap year and in a common one.
    expect(agendaDaySpan("2028-02-28", "2028-03-01")).toBe(3);
    expect(agendaDaySpan("2027-02-28", "2027-03-01")).toBe(2);
    // A whole year, and one with a leap day.
    expect(agendaDaySpan("2027-01-01", "2027-12-31")).toBe(365);
    expect(agendaDaySpan("2028-01-01", "2028-12-31")).toBe(366);
    // Backwards: zero or less.
    expect(agendaDaySpan("2027-01-12", "2027-01-11")).toBe(0);
    expect(agendaDaySpan("2027-01-12", "2027-01-01")).toBe(-10);
  });

  it("is refused when it ends before it begins, or is longer than the route takes", () => {
    expect(AGENDA_LIST_MAX_DAYS).toBe(7);
    expect(AGENDA_SUMMARY_MAX_DAYS).toBe(42);
    expect(agendaPeriodProblem("2027-01-11", "2027-01-17", 7)).toBeNull();
    expect(agendaPeriodProblem("2027-01-11", "2027-01-11", 7)).toBeNull();
    expect(agendaPeriodProblem("2027-01-11", "2027-01-18", 7)).toBe("too_long");
    expect(agendaPeriodProblem("2027-01-12", "2027-01-11", 7)).toBe("ends_before_it_begins");
    expect(agendaPeriodProblem("2026-12-28", "2027-02-07", 42)).toBeNull();
    expect(agendaPeriodProblem("2026-12-28", "2027-02-08", 42)).toBe("too_long");
  });

  it("a text that is no day is a fault here: the formats refuse it first", () => {
    expect(() => agendaDaySpan("2027-02-30", "2027-03-01")).toThrow(AppError);
    expect(() => agendaWeekOf("yesterday")).toThrow(AppError);
  });
});

describe("the days of a period", () => {
  it("are every day from the first to the last, both counted", () => {
    expect(agendaDaysOf("2027-01-12", "2027-01-12")).toEqual(["2027-01-12"]);
    expect(agendaDaysOf("2027-01-30", "2027-02-02")).toEqual([
      "2027-01-30",
      "2027-01-31",
      "2027-02-01",
      "2027-02-02",
    ]);
    expect(agendaDaysOf("2028-02-28", "2028-03-01")).toEqual([
      "2028-02-28",
      "2028-02-29",
      "2028-03-01",
    ]);
    expect(agendaDaysOf("2026-12-31", "2027-01-01")).toEqual(["2026-12-31", "2027-01-01"]);
    expect(agendaDaysOf("2027-01-11", "2027-01-17")).toHaveLength(7);
  });

  it("are none for a period that ends before it begins", () => {
    expect(agendaDaysOf("2027-01-12", "2027-01-11")).toEqual([]);
  });

  it("are the same whatever the time zone of the process", () => {
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/Sao_Paulo"]) {
      process.env.TZ = zone;
      expect(agendaDaysOf("2027-03-27", "2027-03-29"), zone).toEqual([
        "2027-03-27",
        "2027-03-28",
        "2027-03-29",
      ]);
    }
  });

  it("a period of free slots takes a week at most", () => {
    expect(AGENDA_AVAILABILITY_MAX_DAYS).toBe(7);
    expect(
      agendaPeriodProblem("2027-01-11", "2027-01-17", AGENDA_AVAILABILITY_MAX_DAYS),
    ).toBeNull();
    expect(agendaPeriodProblem("2027-01-11", "2027-01-18", AGENDA_AVAILABILITY_MAX_DAYS)).toBe(
      "too_long",
    );
  });
});

describe("the week of a day", () => {
  it("goes from its Monday to its Sunday", () => {
    // 2027-01-11 is a Monday.
    const week = { from: "2027-01-11", to: "2027-01-17" };
    for (const day of [
      "2027-01-11",
      "2027-01-12",
      "2027-01-13",
      "2027-01-14",
      "2027-01-15",
      "2027-01-16",
      "2027-01-17",
    ]) {
      expect(agendaWeekOf(day), day).toEqual(week);
    }
    expect(agendaWeekOf("2027-01-10")).toEqual({ from: "2027-01-04", to: "2027-01-10" });
    expect(agendaWeekOf("2027-01-18")).toEqual({ from: "2027-01-18", to: "2027-01-24" });
  });

  it("crosses a month, a year and a leap day", () => {
    // 2026-12-31 is a Thursday; 2028-02-29 a Tuesday; 2027-03-01 a Monday.
    expect(agendaWeekOf("2026-12-31")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    expect(agendaWeekOf("2027-01-01")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    expect(agendaWeekOf("2028-02-29")).toEqual({ from: "2028-02-28", to: "2028-03-05" });
    expect(agendaWeekOf("2027-02-28")).toEqual({ from: "2027-02-22", to: "2027-02-28" });
    expect(agendaWeekOf("2027-03-01")).toEqual({ from: "2027-03-01", to: "2027-03-07" });
  });

  it("agrees with the calendar on every day of three years, and is always seven days", () => {
    // Walked with a clock in UTC, which has no time zone to get wrong.
    for (let at = Date.UTC(2026, 0, 1); at < Date.UTC(2029, 0, 1); at += 86_400_000) {
      const day = new Date(at).toISOString().slice(0, 10);
      const weekday = (new Date(at).getUTCDay() + 6) % 7; // 0 for Monday
      const monday = new Date(at - weekday * 86_400_000).toISOString().slice(0, 10);
      const sunday = new Date(at + (6 - weekday) * 86_400_000).toISOString().slice(0, 10);
      expect(agendaWeekOf(day), day).toEqual({ from: monday, to: sunday });
      expect(agendaDaySpan(monday, sunday), day).toBe(7);
    }
  });

  it("is the same whatever the time zone of the process", () => {
    for (const zone of ["UTC", "America/Sao_Paulo", "Asia/Tokyo", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      expect(agendaWeekOf("2027-01-17"), zone).toEqual({ from: "2027-01-11", to: "2027-01-17" });
      expect(agendaWeekOf("2027-01-18"), zone).toEqual({ from: "2027-01-18", to: "2027-01-24" });
      expect(agendaDaySpan("2027-03-13", "2027-03-15"), zone).toBe(3);
      expect(isAgendaDay("2027-03-14"), zone).toBe(true);
    }
  });
});
