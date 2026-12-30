/**
 * Unit — the rules of an organization's professionals that need no database
 * (src/modules/professionals/policy.ts):
 *
 *  - the lowest organization role for each thing the module does: reading
 *    asks `operator`, every write `admin`, and the refusal names the role;
 *  - the version conflict: its code, its status and ids only in its details;
 *  - which fields a change really changes: only the ones sent whose value
 *    differs from the stored one, named in a fixed order, never their values;
 *  - a stored time shown as `HH:MM`, and the seven days of a list's line.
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
    });
  });

  it("lets through the roles that reach the minimum and refuses the others with the role asked", () => {
    const actions = Object.keys(PROFESSIONALS_MINIMUM) as Array<keyof typeof PROFESSIONALS_MINIMUM>;
    const allowed: Record<string, string[]> = {
      professional_viewer: [],
      operator: ["read"],
      admin: ["read", "create", "update", "deactivate"],
      owner: ["read", "create", "update", "deactivate"],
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
