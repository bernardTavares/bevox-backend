/**
 * Unit — the rules of an organization's customers
 * (src/modules/customers/policy.ts): the minimum role of each thing the
 * module does, how what a person typed is read as a search (the name with
 * its `%`, `_` and `\` as letters, and the phone's digits from three digits
 * on), what a change changes (`planCustomerChange`), and the module's
 * version conflict. No database here.
 */
import { describe, expect, it } from "vitest";

import {
  CUSTOMER_FIELDS,
  CUSTOMERS_MINIMUM,
  CUSTOMERS_MODULE,
  type CustomersCaller,
  type CustomerState,
  customerVersionConflict,
  digitsOf,
  planCustomerChange,
  planCustomerSearch,
  requireCustomersMinimum,
  SEARCH_PHONE_MIN_DIGITS,
} from "@/modules/customers/policy.js";
import { AppError, ERROR_CODES } from "@/shared/errors.js";

const CUSTOMER_ID = "01a28651-0000-7000-8000-000000000001";

function caller(role: "professional_viewer" | "operator" | "admin" | "owner"): CustomersCaller {
  const order = ["professional_viewer", "operator", "admin", "owner"];
  return {
    author: { kind: "user", userId: "01a28651-0000-7000-8000-0000000000aa" },
    atLeast: (minimum) => order.indexOf(role) >= order.indexOf(minimum),
  };
}

function state(over: Partial<CustomerState> = {}): CustomerState {
  return {
    full_name: "Test Customer",
    preferred_name: null,
    primary_phone: "+00 (00) 0000-0000",
    primary_email: "customer@example.com",
    notes_internal: null,
    ai_opt_out: false,
    ...over,
  };
}

describe("who may do what", () => {
  it("everything the front desk does with a customer asks operator, and the export an admin", () => {
    expect(CUSTOMERS_MINIMUM).toEqual({
      read: "operator",
      search: "operator",
      create: "operator",
      update: "operator",
      appointments: "operator",
      add_fact: "operator",
      export: "admin",
    });
    expect(Object.isFrozen(CUSTOMERS_MINIMUM)).toBe(true);
    expect(CUSTOMERS_MODULE).toBe("customers");
  });

  it("refuses a caller below the minimum with FORBIDDEN and the role it needs", () => {
    for (const what of ["read", "search", "create", "update", "appointments"] as const) {
      let thrown: unknown;
      try {
        requireCustomersMinimum(caller("professional_viewer"), what);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, what).toBeInstanceOf(AppError);
      expect(thrown, what).toMatchObject({
        code: "FORBIDDEN",
        httpStatus: 403,
        details: { required_role: "operator" },
      });
      for (const role of ["operator", "admin", "owner"] as const) {
        expect(() => requireCustomersMinimum(caller(role), what), `${role} ${what}`).not.toThrow();
      }
    }
  });

  it("refuses the export to a caller below admin", () => {
    for (const role of ["professional_viewer", "operator"] as const) {
      expect(() => requireCustomersMinimum(caller(role), "export"), role).toThrow(
        expect.objectContaining({ code: "FORBIDDEN", details: { required_role: "admin" } }),
      );
    }
    for (const role of ["admin", "owner"] as const) {
      expect(() => requireCustomersMinimum(caller(role), "export"), role).not.toThrow();
    }
  });
});

describe("what a person typed, read as a search", () => {
  it("looks for the term anywhere in the name", () => {
    expect(planCustomerSearch("mar")).toEqual({ namePattern: "%mar%", phonePattern: null });
    expect(planCustomerSearch("Ana Paula").namePattern).toBe("%Ana Paula%");
  });

  it("takes %, _ and \\ as letters, never as wildcards", () => {
    expect(planCustomerSearch("100%").namePattern).toBe("%100\\%%");
    expect(planCustomerSearch("a_b").namePattern).toBe("%a\\_b%");
    expect(planCustomerSearch("a\\b").namePattern).toBe("%a\\\\b%");
    expect(planCustomerSearch("%%").namePattern).toBe("%\\%\\%%");
    expect(planCustomerSearch("__").namePattern).toBe("%\\_\\_%");
    expect(planCustomerSearch("\\%_").namePattern).toBe("%\\\\\\%\\_%");
  });

  it("reads the phone only from three digits on", () => {
    expect(SEARCH_PHONE_MIN_DIGITS).toBe(3);
    expect(planCustomerSearch("42").phonePattern).toBeNull();
    expect(planCustomerSearch("4 2").phonePattern).toBeNull();
    expect(planCustomerSearch("Ana 42").phonePattern).toBeNull();
    expect(planCustomerSearch("042").phonePattern).toBe("%042%");
    expect(planCustomerSearch("0042").phonePattern).toBe("%0042%");
  });

  it("compares digits with digits, however the phone was typed", () => {
    expect(planCustomerSearch("(12) 3456-7890").phonePattern).toBe("%1234567890%");
    expect(planCustomerSearch("+12 34 56789").phonePattern).toBe("%123456789%");
    expect(planCustomerSearch("3.456-78").phonePattern).toBe("%345678%");
    expect(digitsOf("+00 (12) 3456-7890")).toBe("001234567890");
    expect(digitsOf("no digit")).toBe("");
    // Only the ten digits of a phone: no other script's numerals.
    expect(digitsOf("١٢٣ 45")).toBe("45");
  });

  it("a term with digits still looks in the name, whole", () => {
    expect(planCustomerSearch("Ana 123")).toEqual({
      namePattern: "%Ana 123%",
      phonePattern: "%123%",
    });
    expect(planCustomerSearch("123")).toEqual({ namePattern: "%123%", phonePattern: "%123%" });
    // The digits of a pattern are digits only: nothing to escape there.
    expect(planCustomerSearch("1%2_3").phonePattern).toBe("%123%");
    expect(planCustomerSearch("1%2_3").namePattern).toBe("%1\\%2\\_3%");
  });
});

describe("what a change changes", () => {
  it("names the fields whose value differs from the stored one, in their order", () => {
    expect(CUSTOMER_FIELDS).toEqual([
      "full_name",
      "preferred_name",
      "primary_phone",
      "primary_email",
      "notes_internal",
      "ai_opt_out",
    ]);
    const { next, fields } = planCustomerChange(state(), {
      notes_internal: "A note",
      full_name: "Another Customer",
      ai_opt_out: true,
    });
    expect(fields).toEqual(["full_name", "notes_internal", "ai_opt_out"]);
    expect(next).toEqual(
      state({ full_name: "Another Customer", notes_internal: "A note", ai_opt_out: true }),
    );
  });

  it("a field sent with the stored value is not a change", () => {
    const current = state();
    for (const same of [
      { full_name: current.full_name },
      { primary_phone: current.primary_phone },
      { primary_email: current.primary_email },
      { notes_internal: null },
      { preferred_name: null },
      { ai_opt_out: false },
      { ...current },
      {},
    ]) {
      const { next, fields } = planCustomerChange(current, same);
      expect(fields, JSON.stringify(same)).toEqual([]);
      expect(next).toEqual(current);
    }
  });

  it("null clears a phone, an e-mail, the notes and the preferred name", () => {
    const current = state({ notes_internal: "A note", preferred_name: "Tester" });
    const { next, fields } = planCustomerChange(current, {
      primary_phone: null,
      primary_email: null,
      notes_internal: null,
      preferred_name: null,
    });
    expect(fields).toEqual(["preferred_name", "primary_phone", "primary_email", "notes_internal"]);
    expect(next).toEqual(
      state({
        primary_phone: null,
        primary_email: null,
        notes_internal: null,
        preferred_name: null,
      }),
    );
  });

  it("leaves alone what the change does not name, and never touches its arguments", () => {
    const current = Object.freeze(state({ notes_internal: "A note" }));
    const change = Object.freeze({ primary_phone: "+00 1111" });
    const { next, fields } = planCustomerChange(current, change);
    expect(fields).toEqual(["primary_phone"]);
    expect(next).toEqual({ ...current, primary_phone: "+00 1111" });
    expect(next).not.toBe(current);
  });
});

describe("the version conflict", () => {
  it("is a 409 of the customers' own code, with the id and the current revision", () => {
    const err = customerVersionConflict(CUSTOMER_ID, 7);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({
      code: "CUSTOMER_VERSION_CONFLICT",
      httpStatus: 409,
      message: "The customer changed since it was read",
      details: { customer_id: CUSTOMER_ID, current_revision: 7 },
    });
    expect(ERROR_CODES).toContain("CUSTOMER_VERSION_CONFLICT");
  });
});
