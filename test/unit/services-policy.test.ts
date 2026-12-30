/**
 * Unit — the rules of an organization's services
 * (src/modules/services/policy.ts): the minimum role of each thing the module
 * does, money between an integer of cents and the decimal text the database's
 * numeric column holds (never through a floating-point product), what a
 * change changes (`planServiceChange`), and the errors of the module. No
 * database here.
 */
import { describe, expect, it } from "vitest";

import { AppError, ERROR_CODES } from "@/shared/errors.js";
import {
  amountToCents,
  centsToDecimalText,
  currencyNotTheOrganizations,
  decimalTextToCents,
  planServiceChange,
  PRICE_CENTS_MAX,
  requireServicesMinimum,
  SERVICE_FIELDS,
  SERVICES_MINIMUM,
  serviceVersionConflict,
  type ServicesCaller,
  type ServiceState,
} from "@/modules/services/policy.js";

const SERVICE_ID = "01a28651-0000-7000-8000-000000000001";

function caller(role: "professional_viewer" | "operator" | "admin" | "owner"): ServicesCaller {
  const order = ["professional_viewer", "operator", "admin", "owner"];
  return {
    author: { kind: "user", userId: "01a28651-0000-7000-8000-0000000000aa" },
    atLeast: (minimum) => order.indexOf(role) >= order.indexOf(minimum),
  };
}

function state(over: Partial<ServiceState> = {}): ServiceState {
  return {
    name: "Example service",
    category: null,
    description: null,
    duration_minutes: 45,
    price_cents: 9000,
    currency: "BRL",
    max_concurrent: 1,
    requires_prepayment: false,
    requires_human_approval: false,
    is_active: true,
    ...over,
  };
}

describe("who may do what", () => {
  it("reading asks operator; creating, changing and deactivating ask admin", () => {
    expect(SERVICES_MINIMUM).toEqual({
      read: "operator",
      create: "admin",
      update: "admin",
      deactivate: "admin",
    });
    expect(Object.isFrozen(SERVICES_MINIMUM)).toBe(true);
  });

  it("refuses a caller below the minimum with FORBIDDEN and the role it needs", () => {
    for (const what of ["create", "update", "deactivate"] as const) {
      for (const role of ["professional_viewer", "operator"] as const) {
        let thrown: unknown;
        try {
          requireServicesMinimum(caller(role), what);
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
      for (const role of ["admin", "owner"] as const) {
        expect(() => requireServicesMinimum(caller(role), what), `${role} ${what}`).not.toThrow();
      }
    }
    expect(() => requireServicesMinimum(caller("professional_viewer"), "read")).toThrow(AppError);
    for (const role of ["operator", "admin", "owner"] as const) {
      expect(() => requireServicesMinimum(caller(role), "read")).not.toThrow();
    }
  });
});

describe("money: an integer of cents and the decimal text of the column", () => {
  it("writes cents as a decimal text with two places", () => {
    expect(centsToDecimalText(0)).toBe("0.00");
    expect(centsToDecimalText(5)).toBe("0.05");
    expect(centsToDecimalText(10 + 20)).toBe("0.30");
    expect(centsToDecimalText(9000)).toBe("90.00");
    expect(centsToDecimalText(123456)).toBe("1234.56");
    expect(centsToDecimalText(PRICE_CENTS_MAX)).toBe("999999.99");
    expect(PRICE_CENTS_MAX).toBe(99_999_999);
  });

  it("refuses to write what is not a whole, non-negative number of cents", () => {
    for (const bad of [
      -1,
      0.5,
      30.000000000000004,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
    ]) {
      expect(() => centsToDecimalText(bad), String(bad)).toThrow(AppError);
    }
  });

  it("reads the column's text as cents", () => {
    expect(decimalTextToCents("0.00")).toBe(0);
    expect(decimalTextToCents("0.30")).toBe(30);
    expect(decimalTextToCents("90.00")).toBe(9000);
    expect(decimalTextToCents("1234.56")).toBe(123456);
    expect(decimalTextToCents("999999.99")).toBe(99_999_999);
    // The column holds more than a price may be: read exactly all the same.
    expect(decimalTextToCents("99999999.99")).toBe(9_999_999_999);
    // One decimal place and none are the same amounts.
    expect(decimalTextToCents("90.5")).toBe(9050);
    expect(decimalTextToCents("90")).toBe(9000);
  });

  it("reads nothing from a text that is not a plain decimal of at most two places", () => {
    for (const bad of [
      "",
      " ",
      "abc",
      "1.234",
      "-1.00",
      "+1.00",
      "1e3",
      " 1.00",
      "1.00 ",
      "1,50",
      ".5",
      "5.",
      "1.2.3",
      "NaN",
      "12345678901234.00",
    ]) {
      expect(decimalTextToCents(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("every amount comes back as the cents that went in", () => {
    const check = (cents: number) => {
      const text = centsToDecimalText(cents);
      expect(text).toMatch(/^\d+\.\d{2}$/);
      if (decimalTextToCents(text) !== cents) throw new Error(`lost a cent at ${cents}: ${text}`);
    };
    for (let cents = 0; cents <= 100_000; cents++) check(cents);
    for (let cents = 100_000; cents <= PRICE_CENTS_MAX; cents += 9_973) check(cents);
    check(PRICE_CENTS_MAX);
  });

  it("takes an older caller's decimal amount without a floating-point product", () => {
    // Each of these loses a cent when multiplied by 100 and cut:
    // 1234.56 * 100 = 123455.99999999999, 0.29 * 100 = 28.999999999999996.
    expect(amountToCents(1234.56)).toBe(123456);
    expect(amountToCents(0.29)).toBe(29);
    expect(amountToCents(0.57)).toBe(57);
    expect(amountToCents(1.15)).toBe(115);
    expect(amountToCents(0.3)).toBe(30);
    expect(amountToCents(90)).toBe(9000);
    expect(amountToCents(90.5)).toBe(9050);
    expect(amountToCents(0)).toBe(0);
    expect(amountToCents(999999.99)).toBe(99_999_999);
    for (let cents = 0; cents <= 100_000; cents++) {
      if (amountToCents(cents / 100) !== cents) throw new Error(`lost a cent at ${cents}`);
    }
  });

  it("takes no amount with more than two decimal places, nor one that is no amount", () => {
    // 0.1 + 0.2 is 0.30000000000000004: a sum made in floating point is not a price.
    expect(amountToCents(0.1 + 0.2)).toBeNull();
    for (const bad of [
      1.005,
      0.001,
      1e-7,
      1e21,
      -1,
      -0.01,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(amountToCents(bad), String(bad)).toBeNull();
    }
  });
});

describe("what a change changes", () => {
  it("nothing, when every field sent is the one stored", () => {
    const current = state();
    const plan = planServiceChange(
      current,
      { name: current.name, duration_minutes: 45, price_cents: 9000, is_active: true },
      "BRL",
    );
    expect(plan.fields).toEqual([]);
    expect(plan.next).toEqual(current);
  });

  it("only the fields whose value differs, in a fixed order", () => {
    const plan = planServiceChange(
      state(),
      { is_active: false, price_cents: 9500, name: "Example service", duration_minutes: 60 },
      "BRL",
    );
    expect(plan.fields).toEqual(["duration_minutes", "price_cents", "is_active"]);
    expect(plan.next).toEqual(state({ duration_minutes: 60, price_cents: 9500, is_active: false }));
    expect([...SERVICE_FIELDS]).toEqual([
      "name",
      "duration_minutes",
      "price_cents",
      "currency",
      "is_active",
      "category",
      "description",
      "max_concurrent",
      "requires_prepayment",
      "requires_human_approval",
    ]);
  });

  it("null takes the price away, and a price on a service without one sets it", () => {
    const removed = planServiceChange(state(), { price_cents: null }, "BRL");
    expect(removed.fields).toEqual(["price_cents"]);
    expect(removed.next.price_cents).toBeNull();
    const kept = planServiceChange(state({ price_cents: null }), { price_cents: null }, "BRL");
    expect(kept.fields).toEqual([]);
    const set = planServiceChange(state({ price_cents: null }), { price_cents: 0 }, "BRL");
    expect(set.fields).toEqual(["price_cents"]);
    expect(set.next.price_cents).toBe(0);
  });

  it("takes each of the older fields", () => {
    const plan = planServiceChange(
      state({ category: "Hair", description: "Text" }),
      {
        category: null,
        description: "Other text",
        max_concurrent: 3,
        requires_prepayment: true,
        requires_human_approval: true,
      },
      "BRL",
    );
    expect(plan.fields).toEqual([
      "category",
      "description",
      "max_concurrent",
      "requires_prepayment",
      "requires_human_approval",
    ]);
    expect(plan.next).toEqual(
      state({
        category: null,
        description: "Other text",
        max_concurrent: 3,
        requires_prepayment: true,
        requires_human_approval: true,
      }),
    );
  });

  it("a price written is in the organization's currency", () => {
    // A service from before, stored in another currency than the organization's.
    const older = state({ currency: "USD" });
    const priced = planServiceChange(older, { price_cents: 9500 }, "BRL");
    expect(priced.fields).toEqual(["price_cents", "currency"]);
    expect(priced.next).toMatchObject({ price_cents: 9500, currency: "BRL" });
    // The same number of cents is still another price once the currency is the organization's.
    const same = planServiceChange(older, { price_cents: 9000 }, "BRL");
    expect(same.fields).toEqual(["currency"]);
    expect(same.next).toMatchObject({ price_cents: 9000, currency: "BRL" });
    const named = planServiceChange(older, { currency: "BRL" }, "BRL");
    expect(named.fields).toEqual(["currency"]);
  });

  it("a change that does not write the price leaves its currency alone", () => {
    const older = state({ currency: "USD" });
    const plan = planServiceChange(older, { name: "Renamed", is_active: false }, "BRL");
    expect(plan.fields).toEqual(["name", "is_active"]);
    expect(plan.next).toMatchObject({ price_cents: 9000, currency: "USD" });
  });
});

describe("the module's errors", () => {
  it("a revision conflict carries the service's id and its current revision, nothing else", () => {
    const err = serviceVersionConflict(SERVICE_ID, 7);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({
      code: "SERVICE_VERSION_CONFLICT",
      httpStatus: 409,
      details: { service_id: SERVICE_ID, current_revision: 7 },
    });
    expect(Object.keys(err.details ?? {}).sort()).toEqual(["current_revision", "service_id"]);
    expect(ERROR_CODES).toContain("SERVICE_VERSION_CONFLICT");
  });

  it("a currency that is not the organization's is a 400 that repeats no value", () => {
    const err = currencyNotTheOrganizations();
    expect(err).toMatchObject({ code: "INVALID_INPUT", httpStatus: 400 });
    expect(err.details).toEqual({
      issues: [{ path: "currency", message: expect.any(String), code: "custom" }],
    });
    expect(JSON.stringify([err.message, err.details])).not.toMatch(/BRL|USD/);
  });
});
