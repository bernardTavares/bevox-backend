/**
 * Unit — the rules of an organization's professionals that need no database
 * (src/modules/professionals/policy.ts):
 *
 *  - the lowest organization role for each thing the module does: reading
 *    asks `operator`, every write `admin`, and the refusal names the role;
 *  - the version conflict: its code, its status and ids only in its details;
 *  - which fields a change really changes: only the ones sent whose value
 *    differs from the stored one, named in a fixed order, never their values;
 *  - a stored time shown as `HH:MM`, and the seven days of a list's line;
 *  - a working week as it is written: each day once, times on the
 *    five-minute step, the start before the end, a break whole or absent and
 *    inside the period, and each problem named by its day and its field.
 */
import { describe, expect, it } from "vitest";

import {
  changedFields,
  clockTime,
  hoursSummary,
  PROFESSIONAL_FIELDS,
  PROFESSIONALS_MINIMUM,
  PROFESSIONALS_MODULE,
  type ProfessionalsCaller,
  type ProfessionalStored,
  professionalVersionConflict,
  requireProfessionalsMinimum,
  weekProblems,
  WORKING_TIME,
  type WorkingDayInput,
  workingWeek,
} from "@/modules/professionals/policy.js";
import { MODULE_CATALOG } from "@/shared/module-catalog.js";
import { ERROR_CODES, isAppError } from "@/shared/errors.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const PROFESSIONAL = "00000000-0000-7000-8000-0000000000e3";

function callerWith(role: "professional_viewer" | "operator" | "admin" | "owner") {
  const caller: ProfessionalsCaller = {
    author: { kind: "user", userId: "00000000-0000-7000-8000-0000000000b1" },
    atLeast: (minimum) => roleAtLeast(role, minimum),
  };
  return caller;
}

const STORED: ProfessionalStored = {
  name: "Test Professional",
  is_bookable: true,
  is_active: true,
  role_type: "provider",
  email: "stored@example.com",
  phone: "+10000000000",
  bio: null,
  can_take_handoffs: false,
};

describe("who may do what with the professionals", () => {
  it("is the module of the catalog, opened by the role that reads it", () => {
    const module = MODULE_CATALOG.find((m) => m.name === PROFESSIONALS_MODULE);
    expect(module).toBeDefined();
    expect(module!.minimumRole).toBe(PROFESSIONALS_MINIMUM.read);
  });

  it("reading asks operator, every write admin", () => {
    expect(PROFESSIONALS_MINIMUM).toEqual({
      read: "operator",
      create: "admin",
      update: "admin",
      deactivate: "admin",
      set_hours: "admin",
      set_services: "admin",
      add_time_off: "admin",
      delete_time_off: "admin",
    });
  });

  it("lets through the roles that reach the minimum and refuses the others with the role asked", () => {
    const actions = Object.keys(PROFESSIONALS_MINIMUM) as Array<keyof typeof PROFESSIONALS_MINIMUM>;
    const everything = [
      "read",
      "create",
      "update",
      "deactivate",
      "set_hours",
      "set_services",
      "add_time_off",
      "delete_time_off",
    ];
    const allowed: Record<string, string[]> = {
      professional_viewer: [],
      operator: ["read"],
      admin: everything,
      owner: everything,
    };
    for (const role of ["professional_viewer", "operator", "admin", "owner"] as const) {
      for (const action of actions) {
        const attempt = () => requireProfessionalsMinimum(callerWith(role), action);
        if (allowed[role]!.includes(action)) {
          expect(attempt, `${role} ${action}`).not.toThrow();
          continue;
        }
        let thrown: unknown;
        try {
          attempt();
        } catch (err) {
          thrown = err;
        }
        expect(isAppError(thrown), `${role} ${action}`).toBe(true);
        if (!isAppError(thrown)) continue;
        expect(thrown.code).toBe("FORBIDDEN");
        expect(thrown.httpStatus).toBe(403);
        expect(thrown.details).toEqual({ required_role: PROFESSIONALS_MINIMUM[action] });
      }
    }
  });
});

describe("the version conflict of a professional", () => {
  it("is a 409 of its own code, with the id and the current revision only", () => {
    const err = professionalVersionConflict(PROFESSIONAL, 7);
    expect(ERROR_CODES).toContain("PROFESSIONAL_VERSION_CONFLICT");
    expect(err.code).toBe("PROFESSIONAL_VERSION_CONFLICT");
    expect(err.httpStatus).toBe(409);
    expect(err.details).toEqual({ professional_id: PROFESSIONAL, current_revision: 7 });
    expect(err.message).not.toContain(PROFESSIONAL);
  });
});

describe("what a change changes", () => {
  it("names nothing when every field sent is the stored one", () => {
    expect(changedFields(STORED, {})).toEqual([]);
    expect(changedFields(STORED, { name: STORED.name, is_active: true, bio: null })).toEqual([]);
    expect(changedFields(STORED, { ...STORED })).toEqual([]);
  });

  it("names only the fields that differ, in the fixed order", () => {
    expect(
      changedFields(STORED, {
        can_take_handoffs: true,
        name: "Another Name",
        is_bookable: true,
        phone: null,
      }),
    ).toEqual(["name", "phone", "can_take_handoffs"]);
    expect(changedFields(STORED, { email: "other@example.com", is_active: false })).toEqual([
      "is_active",
      "email",
    ]);
  });

  it("reads a field that is not sent as not changed, and null as a value", () => {
    expect(changedFields(STORED, { email: undefined })).toEqual([]);
    expect(changedFields(STORED, { email: null })).toEqual(["email"]);
    expect(changedFields({ ...STORED, email: null }, { email: null })).toEqual([]);
  });

  it("knows the eight fields a change may write, the contact among them", () => {
    expect([...PROFESSIONAL_FIELDS]).toEqual([
      "name",
      "is_bookable",
      "is_active",
      "role_type",
      "email",
      "phone",
      "bio",
      "can_take_handoffs",
    ]);
  });
});

describe("hours as a screen shows them", () => {
  it("shows a stored time as HH:MM", () => {
    expect(clockTime("09:00:00")).toBe("09:00");
    expect(clockTime("18:30")).toBe("18:30");
    expect(clockTime("07:05:59.123")).toBe("07:05");
  });

  it("gives the seven days from Sunday to Saturday, null on a day off, without the break", () => {
    const summary = hoursSummary([
      { day_of_week: 5, start_time: "08:00:00", end_time: "12:00:00" },
      { day_of_week: 1, start_time: "09:00:00", end_time: "18:00:00" },
    ]);
    expect(summary).toEqual([
      { day_of_week: 0, start_time: null, end_time: null },
      { day_of_week: 1, start_time: "09:00", end_time: "18:00" },
      { day_of_week: 2, start_time: null, end_time: null },
      { day_of_week: 3, start_time: null, end_time: null },
      { day_of_week: 4, start_time: null, end_time: null },
      { day_of_week: 5, start_time: "08:00", end_time: "12:00" },
      { day_of_week: 6, start_time: null, end_time: null },
    ]);
  });

  it("gives seven days off for a professional with no hours, and ignores a day out of the week", () => {
    expect(hoursSummary([]).every((d) => d.start_time === null && d.end_time === null)).toBe(true);
    expect(hoursSummary([])).toHaveLength(7);
    expect(hoursSummary([{ day_of_week: 9, start_time: "09:00", end_time: "10:00" }])).toEqual(
      hoursSummary([]),
    );
  });
});

describe("a working week as it is written", () => {
  const day = (over: Partial<WorkingDayInput> = {}): WorkingDayInput => ({
    day_of_week: 1,
    start_time: "09:00",
    end_time: "18:00",
    ...over,
  });
  /** The problems of a week, as `index field`. */
  const named = (days: WorkingDayInput[]) => weekProblems(days).map((p) => `${p.index} ${p.field}`);

  it("accepts a week of none, of one day and of the seven, with and without a break", () => {
    expect(weekProblems([])).toEqual([]);
    expect(weekProblems([day()])).toEqual([]);
    expect(weekProblems([day({ break_start: "12:00", break_end: "13:00" })])).toEqual([]);
    expect(weekProblems([day({ break_start: null, break_end: null })])).toEqual([]);
    expect(
      weekProblems(
        [3, 0, 6, 1, 5, 2, 4].map((dayOfWeek) =>
          day({ day_of_week: dayOfWeek, start_time: "00:00", end_time: "23:55" }),
        ),
      ),
    ).toEqual([]);
  });

  it("takes each day of the week once, from Sunday (0) to Saturday (6)", () => {
    expect(named([day(), day({ day_of_week: 2 }), day()])).toEqual(["2 day_of_week"]);
    for (const dayOfWeek of [-1, 7, 1.5, Number.NaN]) {
      expect(named([day({ day_of_week: dayOfWeek })]), String(dayOfWeek)).toEqual([
        "0 day_of_week",
      ]);
    }
    // Eight days cannot all differ.
    expect(
      named([0, 1, 2, 3, 4, 5, 6, 0].map((dayOfWeek) => day({ day_of_week: dayOfWeek }))),
    ).toEqual(["7 day_of_week"]);
  });

  it("takes a time as HH:MM on the five-minute step, and nothing else", () => {
    for (const good of ["00:00", "09:05", "12:30", "23:55"]) {
      expect(WORKING_TIME.test(good), good).toBe(true);
    }
    for (const bad of [
      "9:00",
      "09:01",
      "09:59",
      "24:00",
      "23:60",
      "09:00:00",
      "0900",
      "",
      " 09:00",
    ]) {
      expect(WORKING_TIME.test(bad), bad).toBe(false);
      expect(named([day({ start_time: bad })]), bad).toEqual(["0 start_time"]);
      expect(named([day({ end_time: bad })]), bad).toEqual(["0 end_time"]);
      expect(named([day({ break_start: bad, break_end: "13:00" })]), bad).toEqual([
        "0 break_start",
      ]);
      expect(named([day({ break_start: "12:00", break_end: bad })]), bad).toEqual(["0 break_end"]);
    }
  });

  it("wants the start before the end", () => {
    expect(named([day({ start_time: "18:00", end_time: "09:00" })])).toEqual(["0 end_time"]);
    expect(named([day({ start_time: "09:00", end_time: "09:00" })])).toEqual(["0 end_time"]);
    expect(named([day({ start_time: "09:00", end_time: "09:05" })])).toEqual([]);
  });

  it("wants a break whole or absent: one end alone is refused, at the end that is missing", () => {
    expect(named([day({ break_start: "12:00" })])).toEqual(["0 break_end"]);
    expect(named([day({ break_start: "12:00", break_end: null })])).toEqual(["0 break_end"]);
    expect(named([day({ break_end: "13:00" })])).toEqual(["0 break_start"]);
    expect(named([day({ break_start: null, break_end: "13:00" })])).toEqual(["0 break_start"]);
  });

  it("wants the break inside the period: it may touch the ends, not pass them", () => {
    const withBreak = (breakStart: string, breakEnd: string) =>
      named([day({ break_start: breakStart, break_end: breakEnd })]);
    expect(withBreak("09:00", "10:00")).toEqual([]);
    expect(withBreak("17:00", "18:00")).toEqual([]);
    expect(withBreak("09:00", "18:00")).toEqual([]);
    expect(withBreak("08:55", "10:00")).toEqual(["0 break_start"]);
    expect(withBreak("17:00", "18:05")).toEqual(["0 break_end"]);
    expect(withBreak("08:00", "19:00")).toEqual(["0 break_start", "0 break_end"]);
    // A break that ends before it starts, or lasts nothing.
    expect(withBreak("13:00", "12:00")).toEqual(["0 break_end"]);
    expect(withBreak("12:00", "12:00")).toEqual(["0 break_end"]);
    // Wholly outside the period.
    expect(withBreak("07:00", "08:00")).toEqual(["0 break_start"]);
    expect(withBreak("19:00", "20:00")).toEqual(["0 break_end"]);
  });

  it("names every problem of every day, and never repeats what was sent", () => {
    const problems = weekProblems([
      day(),
      day({ day_of_week: 2, start_time: "10:00", end_time: "08:00", break_start: "09:00" }),
      day({ day_of_week: 2, end_time: "25:99" }),
    ]);
    expect(problems.map((p) => `${p.index} ${p.field}`)).toEqual([
      "1 end_time",
      "1 break_end",
      "2 day_of_week",
      "2 end_time",
    ]);
    for (const problem of problems) {
      expect(problem.message.length).toBeGreaterThan(0);
      expect(problem.message).not.toMatch(/\d\d:\d\d/);
    }
  });

  it("is written by day, with an absent break as null", () => {
    expect(
      workingWeek([
        day({ day_of_week: 4, break_start: "12:00", break_end: "13:00" }),
        day({ day_of_week: 0, start_time: "08:00", end_time: "12:00" }),
        day({ day_of_week: 2, break_start: null }),
      ]),
    ).toEqual([
      {
        day_of_week: 0,
        start_time: "08:00",
        end_time: "12:00",
        break_start: null,
        break_end: null,
      },
      {
        day_of_week: 2,
        start_time: "09:00",
        end_time: "18:00",
        break_start: null,
        break_end: null,
      },
      {
        day_of_week: 4,
        start_time: "09:00",
        end_time: "18:00",
        break_start: "12:00",
        break_end: "13:00",
      },
    ]);
    expect(workingWeek([])).toEqual([]);
  });
});
