/**
 * Unit — the rules of how an organization's AI works
 * (src/modules/autonomy/policy.ts): who may read and change it, what a change
 * changes (`planAutonomyChange`), when two stored objects are the same
 * (`sameJson`), when a change needs a reason, and the module's version
 * conflict. No database here.
 */
import { describe, expect, it } from "vitest";

import {
  AUTONOMY_MINIMUM,
  AUTONOMY_MODES,
  AUTONOMY_MODULE,
  AUTONOMY_STORED_FIELDS,
  type AutonomyCaller,
  type AutonomyMode,
  type AutonomyState,
  autonomyVersionConflict,
  planAutonomyChange,
  reasonRequired,
  requireAutonomyMinimum,
  sameJson,
} from "@/modules/autonomy/policy.js";
import type { AiMode } from "@/modules/autonomy/resolver.js";
import { AppError, ERROR_CODES } from "@/shared/errors.js";

type Role = "professional_viewer" | "operator" | "admin" | "owner";
const ORDER: Role[] = ["professional_viewer", "operator", "admin", "owner"];

function caller(role: Role): AutonomyCaller {
  return {
    author: { kind: "user", userId: "01a28651-0000-7000-8000-0000000000aa" },
    atLeast: (minimum) => ORDER.indexOf(role) >= ORDER.indexOf(minimum),
  };
}

function state(over: Partial<AutonomyState> = {}): AutonomyState {
  return {
    current_mode: "manual_assisted",
    allowed_actions_json: null,
    required_approvals_json: null,
    confidence_thresholds_json: null,
    ...over,
  };
}

describe("who may do what", () => {
  it("reading and changing how the AI works both ask an admin, under the module autonomy", () => {
    expect(AUTONOMY_MINIMUM).toEqual({ read: "admin", change: "admin" });
    expect(Object.isFrozen(AUTONOMY_MINIMUM)).toBe(true);
    expect(AUTONOMY_MODULE).toBe("autonomy");
  });

  it("an admin and an owner pass; the front desk and a professional are refused, with the role asked", () => {
    for (const what of ["read", "change"] as const) {
      for (const role of ["admin", "owner"] as const) {
        expect(() => requireAutonomyMinimum(caller(role), what), `${role} ${what}`).not.toThrow();
      }
      for (const role of ["professional_viewer", "operator"] as const) {
        let thrown: unknown;
        try {
          requireAutonomyMinimum(caller(role), what);
        } catch (err) {
          thrown = err;
        }
        expect(thrown, `${role} ${what}`).toBeInstanceOf(AppError);
        expect(thrown).toMatchObject({
          code: "FORBIDDEN",
          httpStatus: 403,
          details: { required_role: "admin" },
        });
      }
    }
  });
});

describe("the modes", () => {
  it("are the three the resolver decides with, in their order", () => {
    expect(AUTONOMY_MODES).toEqual(["manual_assisted", "copilot", "autonomous_supervised"]);
    expect(Object.isFrozen(AUTONOMY_MODES)).toBe(true);
    // Compile time: the rules' mode and the resolver's are one type.
    const same: [AutonomyMode] extends [AiMode] ? ([AiMode] extends [AutonomyMode] ? true : 0) : 0 =
      true;
    expect(same).toBe(true);
  });
});

describe("what a change changes", () => {
  it("the mode, when it is another one", () => {
    const plan = planAutonomyChange(state(), { current_mode: "copilot" });
    expect(plan.modeChanged).toBe(true);
    expect(plan.fields).toEqual(["current_mode"]);
    expect(plan.next).toEqual(state({ current_mode: "copilot" }));
  });

  it("nothing, when the mode sent is the mode stored", () => {
    const current = state({ current_mode: "autonomous_supervised" });
    const plan = planAutonomyChange(current, { current_mode: "autonomous_supervised" });
    expect(plan.modeChanged).toBe(false);
    expect(plan.fields).toEqual([]);
    expect(plan.next).toEqual(current);
  });

  it("each of the three stored objects, only when what is sent differs from what is stored", () => {
    expect(AUTONOMY_STORED_FIELDS).toEqual([
      "allowed_actions_json",
      "required_approvals_json",
      "confidence_thresholds_json",
    ]);
    const current = state({
      allowed_actions_json: { "send-message": true, nested: { a: 1, b: [1, 2] } },
      required_approvals_json: { "create-refund": "staff" },
    });
    const plan = planAutonomyChange(current, {
      // The same object, its keys in another order: not a change.
      allowed_actions_json: { nested: { b: [1, 2], a: 1 }, "send-message": true },
      required_approvals_json: { "create-refund": "none" },
      // Nothing was stored: an empty object is something.
      confidence_thresholds_json: {},
    });
    expect(plan.modeChanged).toBe(false);
    expect(plan.fields).toEqual(["required_approvals_json", "confidence_thresholds_json"]);
    expect(plan.next).toEqual({
      current_mode: "manual_assisted",
      allowed_actions_json: current.allowed_actions_json,
      required_approvals_json: { "create-refund": "none" },
      confidence_thresholds_json: {},
    });
  });

  it("names the fields in one fixed order, the mode first, whatever the order they were sent in", () => {
    const plan = planAutonomyChange(state(), {
      confidence_thresholds_json: { a: 0.5 },
      allowed_actions_json: { a: true },
      current_mode: "autonomous_supervised",
    });
    expect(plan.modeChanged).toBe(true);
    expect(plan.fields).toEqual([
      "current_mode",
      "allowed_actions_json",
      "confidence_thresholds_json",
    ]);
  });

  it("a field that was not sent is left as it is, and the stored state is not touched", () => {
    const current = state({ allowed_actions_json: { a: true } });
    const before = structuredClone(current);
    const plan = planAutonomyChange(current, {});
    expect(plan.fields).toEqual([]);
    expect(plan.next).toEqual(before);
    expect(current).toEqual(before);
    expect(plan.next).not.toBe(current);
  });
});

describe("two stored objects are the same", () => {
  it("whatever the order of their keys, at every depth", () => {
    expect(
      sameJson(
        { a: 1, b: { c: [1, { d: null }], e: "x" } },
        { b: { e: "x", c: [1, { d: null }] }, a: 1 },
      ),
    ).toBe(true);
    expect(sameJson({}, {})).toBe(true);
    expect(sameJson(null, null)).toBe(true);
  });

  it("and differ by a value, a key, the order of a list, or null against an object", () => {
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [1, 2, 3] })).toBe(false);
    expect(sameJson(null, {})).toBe(false);
    expect(sameJson({}, [])).toBe(false);
    expect(sameJson({ a: "1" }, { a: 1 })).toBe(false);
    expect(sameJson({ a: null }, { a: {} })).toBe(false);
    expect(sameJson({ a: true }, { a: false })).toBe(false);
  });
});

describe("errors", () => {
  it("the version conflict is of the autonomy, 409, with the current revision and nothing else", () => {
    expect(ERROR_CODES).toContain("AUTONOMY_VERSION_CONFLICT");
    // The newest code is the last line of the list.
    expect(ERROR_CODES.at(-1)).toBe("AUTONOMY_VERSION_CONFLICT");
    const conflict = autonomyVersionConflict(7);
    expect(conflict).toBeInstanceOf(AppError);
    expect(conflict).toMatchObject({
      code: "AUTONOMY_VERSION_CONFLICT",
      httpStatus: 409,
      details: { current_revision: 7 },
    });
    expect(Object.keys(conflict.details ?? {})).toEqual(["current_revision"]);
  });

  it("a change of the mode without a reason is a 400 that names the field and no value", () => {
    const refusal = reasonRequired();
    expect(refusal).toMatchObject({
      code: "INVALID_INPUT",
      httpStatus: 400,
      details: { field: "reason" },
    });
    expect(refusal.message).toBe("reason is required when changing current_mode");
  });
});
