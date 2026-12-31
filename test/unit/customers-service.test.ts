/**
 * Unit — the customers' routes behind the table
 * (src/modules/customers/service.ts), rule by rule:
 *
 *  - every function asks the minimum of what it does again, before anything
 *    is read or written;
 *  - the list and the search: one read of a page, the search with the two
 *    patterns the rules make of the term, and nothing of the term kept;
 *  - the card: 404 for a customer that is not the organization's;
 *  - the reads without an organization in the path ask the rules too, the
 *    export for an admin;
 *  - a creation: what the body gave and none of the rest, at the revision the
 *    repository stores, and an audit event with the id only;
 *  - a change: 404, then a stale revision (409 with the current one), then a
 *    change that changes nothing (nothing written), then only the fields
 *    that differ, with their names in the audit event and never a value;
 *  - no error carries a name, a phone, an e-mail, a note or a search term.
 *
 * The database handle, the repository and the audit trail are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CustomersCaller } from "@/modules/customers/policy.js";
import type { CustomerRow } from "@/modules/customers/repository.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const m = vi.hoisted(() => ({
  listCustomerPage: vi.fn(),
  findCustomer: vi.fn(),
  lockCustomer: vi.fn(),
  insertCustomer: vi.fn(),
  writeCustomer: vi.fn(),
  listFacts: vi.fn(),
  createFact: vi.fn(),
  writeAuditEvent: vi.fn(),
}));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({ marker: "db", transaction: async (fn: (tx: unknown) => unknown) => fn("tx") }),
}));
vi.mock("@/modules/customers/repository.js", () => ({
  listCustomerPage: m.listCustomerPage,
  findCustomer: m.findCustomer,
  lockCustomer: m.lockCustomer,
  insertCustomer: m.insertCustomer,
  writeCustomer: m.writeCustomer,
  listFacts: m.listFacts,
  createFact: m.createFact,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import {
  addFact,
  createCustomer,
  exportData,
  facts,
  getCustomer,
  listCustomers,
  profile,
  searchCustomers,
  updateCustomer,
} from "@/modules/customers/service.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const ME = "00000000-0000-7000-8000-0000000000b2";
const NAME = "Test Customer Zircon";
const OTHER_NAME = "Test Customer Beryl";
const PHONE = "+00 (12) 3456-7890";
const EMAIL = "customer.zircon@example.com";
const NOTES = "Synthetic note about the customer";
const TERM = "Zircon 3456";
const FACT = {
  fact_key: "synthetic_key",
  fact_value: "synthetic value",
  source_type: "manual" as const,
};
const PERSONAL = [NAME, OTHER_NAME, PHONE, EMAIL, NOTES, TERM, "Zircon", "3456"];

function callerWith(role: "professional_viewer" | "operator" | "admin" | "owner") {
  const caller: CustomersCaller = {
    author: { kind: "user", userId: ME },
    atLeast: (minimum) => roleAtLeast(role, minimum),
  };
  return caller;
}
const asOperator = callerWith("operator");
const asViewer = callerWith("professional_viewer");

function row(over: Partial<CustomerRow> = {}): CustomerRow {
  return {
    id: ID,
    organization_id: ORG,
    full_name: NAME,
    preferred_name: null,
    primary_phone: PHONE,
    channel_phone: null,
    primary_email: EMAIL,
    notes_internal: NOTES,
    ai_opt_out: false,
    status: "active",
    revision: 4,
    ...over,
  };
}

async function refusal(promise: Promise<unknown>): Promise<{
  code: string;
  message: string;
  details?: Record<string, unknown>;
}> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code: string; message: string; details?: Record<string, unknown> };
    const text = JSON.stringify({ ...e, message: e.message });
    for (const personal of PERSONAL) expect(text).not.toContain(personal);
    return e;
  }
  throw new Error("expected a refusal");
}

function expectNothingRead(): void {
  expect(m.listCustomerPage).not.toHaveBeenCalled();
  expect(m.findCustomer).not.toHaveBeenCalled();
  expect(m.lockCustomer).not.toHaveBeenCalled();
  expect(m.listFacts).not.toHaveBeenCalled();
}

function expectNothingWritten(): void {
  expect(m.insertCustomer).not.toHaveBeenCalled();
  expect(m.writeCustomer).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.listCustomerPage.mockResolvedValue({ rows: [], total: 0 });
  m.findCustomer.mockResolvedValue(row());
  m.lockCustomer.mockResolvedValue(row());
  m.insertCustomer.mockResolvedValue(row({ revision: 1 }));
  m.writeCustomer.mockResolvedValue(row({ revision: 5 }));
});

describe("the minimum is asked again, before anything is read or written", () => {
  it("a caller below operator reads nothing, finds nothing and writes nothing", async () => {
    for (const attempt of [
      listCustomers(ORG, 1, 25, asViewer),
      searchCustomers(ORG, TERM, 1, 25, asViewer),
      getCustomer(ORG, ID, asViewer),
      createCustomer(ORG, { full_name: NAME, primary_phone: PHONE }, asViewer),
      updateCustomer(ORG, ID, { base_revision: 4, full_name: OTHER_NAME }, asViewer),
      profile(ORG, ID, asViewer),
      facts(ORG, ID, asViewer),
      addFact(ORG, ID, FACT, asViewer),
    ]) {
      const e = await refusal(attempt);
      expect(e.code).toBe("FORBIDDEN");
      expect(e.details).toEqual({ required_role: "operator" });
    }
    expectNothingRead();
    expectNothingWritten();
    expect(m.createFact).not.toHaveBeenCalled();
  });

  it("a fact is added by an operator or above, to a customer of the organization only", async () => {
    const stored = { id: ID, customer_id: ID, fact_key: FACT.fact_key };
    m.createFact.mockResolvedValue(stored);
    for (const role of ["operator", "admin", "owner"] as const) {
      expect(await addFact(ORG, ID, FACT, callerWith(role))).toBe(stored);
    }
    expect(m.createFact).toHaveBeenCalledTimes(3);
    expect(m.createFact).toHaveBeenLastCalledWith(ORG, ID, FACT);
    // The customer is looked up in the caller's organization before anything is written.
    expect(m.findCustomer).toHaveBeenLastCalledWith(expect.anything(), ORG, ID);

    m.createFact.mockClear();
    m.findCustomer.mockResolvedValue(null);
    const e = await refusal(addFact(ORG, ID, FACT, asOperator));
    expect(e).toMatchObject({ code: "NOT_FOUND", details: { resource: "Customer", id: ID } });
    expect(m.createFact).not.toHaveBeenCalled();
  });

  it("the export asks an admin: an operator reads nothing of it", async () => {
    for (const caller of [asViewer, asOperator]) {
      const e = await refusal(exportData(ORG, ID, caller));
      expect(e).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    }
    expectNothingRead();
    m.listFacts.mockResolvedValue([]);
    for (const role of ["admin", "owner"] as const) {
      expect((await exportData(ORG, ID, callerWith(role))).customer).toEqual(row());
    }
  });

  it("the facts of a customer that is not the organization's are not read", async () => {
    m.findCustomer.mockResolvedValue(null);
    for (const attempt of [
      profile(ORG, ID, asOperator),
      facts(ORG, ID, asOperator),
      exportData(ORG, ID, callerWith("admin")),
    ]) {
      expect((await refusal(attempt)).code).toBe("NOT_FOUND");
    }
    expect(m.listFacts).not.toHaveBeenCalled();
  });

  it("an operator, an admin and an owner do all of it", async () => {
    for (const role of ["operator", "admin", "owner"] as const) {
      const caller = callerWith(role);
      await listCustomers(ORG, 1, 25, caller);
      await searchCustomers(ORG, TERM, 1, 25, caller);
      await getCustomer(ORG, ID, caller);
      await createCustomer(ORG, { full_name: NAME }, caller);
      await updateCustomer(ORG, ID, { base_revision: 4, full_name: OTHER_NAME }, caller);
    }
    expect(m.writeCustomer).toHaveBeenCalledTimes(3);
  });
});

describe("the list and the search", () => {
  it("the list reads one page of every customer of the organization", async () => {
    const page = { rows: [{ id: ID, full_name: NAME, phone_tail: "7890" }], total: 31 };
    m.listCustomerPage.mockResolvedValue(page);
    expect(await listCustomers(ORG, 2, 25, asOperator)).toBe(page);
    expect(m.listCustomerPage).toHaveBeenCalledTimes(1);
    expect(m.listCustomerPage).toHaveBeenCalledWith(expect.anything(), ORG, null, 2, 25);
    expectNothingWritten();
  });

  it("the search reads one page by the two patterns of the term, and writes nothing", async () => {
    const page = { rows: [{ id: ID, full_name: NAME, phone_tail: "7890" }], total: 1 };
    m.listCustomerPage.mockResolvedValue(page);
    expect(await searchCustomers(ORG, TERM, 3, 10, asOperator)).toBe(page);
    expect(m.listCustomerPage).toHaveBeenCalledTimes(1);
    expect(m.listCustomerPage).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      { namePattern: "%Zircon 3456%", phonePattern: "%3456%" },
      3,
      10,
    );
    expectNothingWritten();
  });

  it("a search under three digits looks in the name only; wildcards typed are letters", async () => {
    await searchCustomers(ORG, "50%_", 1, 25, asOperator);
    expect(m.listCustomerPage).toHaveBeenLastCalledWith(
      expect.anything(),
      ORG,
      { namePattern: "%50\\%\\_%", phonePattern: null },
      1,
      25,
    );
  });

  it("a failed read goes up as it is: the service wraps the term in no error", async () => {
    const failure = new Error("driver failure");
    m.listCustomerPage.mockRejectedValue(failure);
    await expect(searchCustomers(ORG, TERM, 1, 25, asOperator)).rejects.toBe(failure);
  });
});

describe("the card", () => {
  it("is the customer of the organization, read once", async () => {
    expect(await getCustomer(ORG, ID, asOperator)).toEqual(row());
    expect(m.findCustomer).toHaveBeenCalledTimes(1);
    expect(m.findCustomer).toHaveBeenCalledWith(expect.anything(), ORG, ID);
  });

  it("404 for a customer that is not the organization's, with the id and no name", async () => {
    m.findCustomer.mockResolvedValue(null);
    const e = await refusal(getCustomer(ORG, ID, asOperator));
    expect(e).toMatchObject({
      code: "NOT_FOUND",
      message: `Customer "${ID}" not found`,
      details: { resource: "Customer", id: ID },
    });
  });
});

describe("a creation", () => {
  it("stores what the body gave, in the transaction, and records the id only", async () => {
    const created = await createCustomer(
      ORG,
      { full_name: NAME, primary_phone: PHONE, primary_email: EMAIL, notes_internal: NOTES },
      asOperator,
    );
    expect(created).toEqual(row({ revision: 1 }));
    expect(m.insertCustomer).toHaveBeenCalledWith("tx", ORG, {
      full_name: NAME,
      preferred_name: null,
      primary_phone: PHONE,
      primary_email: EMAIL,
      notes_internal: NOTES,
      ai_opt_out: false,
    });
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      { organizationId: ORG, entityType: "customer", entityId: ID, action: "customer.created" },
      { kind: "user", userId: ME },
    );
    const text = JSON.stringify(m.writeAuditEvent.mock.calls);
    for (const personal of PERSONAL) expect(text).not.toContain(personal);
  });

  it("a customer with a name only has no phone, e-mail, notes or preferred name", async () => {
    await createCustomer(ORG, { full_name: NAME }, asOperator);
    expect(m.insertCustomer).toHaveBeenCalledWith("tx", ORG, {
      full_name: NAME,
      preferred_name: null,
      primary_phone: null,
      primary_email: null,
      notes_internal: null,
      ai_opt_out: false,
    });
  });

  it("a phone or notes of spaces only arrive as none, and are stored as none", async () => {
    await createCustomer(
      ORG,
      { full_name: NAME, primary_phone: null, notes_internal: null, preferred_name: "Tester" },
      asOperator,
    );
    expect(m.insertCustomer.mock.calls[0]![2]).toMatchObject({
      primary_phone: null,
      notes_internal: null,
      preferred_name: "Tester",
    });
  });

  it("two customers may have the same phone: nothing is looked up before the write", async () => {
    await createCustomer(ORG, { full_name: OTHER_NAME, primary_phone: PHONE }, asOperator);
    expectNothingRead();
    expect(m.insertCustomer).toHaveBeenCalledTimes(1);
  });
});

describe("a change", () => {
  it("404 for a customer that is not the organization's, before the revision is looked at", async () => {
    m.lockCustomer.mockResolvedValue(null);
    const e = await refusal(
      updateCustomer(ORG, ID, { base_revision: 99, full_name: OTHER_NAME }, asOperator),
    );
    expect(e).toMatchObject({ code: "NOT_FOUND", details: { resource: "Customer", id: ID } });
    expect(m.lockCustomer).toHaveBeenCalledWith("tx", ORG, ID);
    expect(m.writeCustomer).not.toHaveBeenCalled();
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("a revision that is not the customer's is 409 with the current one, whatever the change", async () => {
    for (const body of [
      { base_revision: 3, full_name: OTHER_NAME },
      { base_revision: 5, full_name: OTHER_NAME },
      // Even when the change would change nothing.
      { base_revision: 3, full_name: NAME },
    ]) {
      const e = await refusal(updateCustomer(ORG, ID, body, asOperator));
      expect(e).toMatchObject({
        code: "CUSTOMER_VERSION_CONFLICT",
        details: { customer_id: ID, current_revision: 4 },
      });
    }
    expect(m.writeCustomer).not.toHaveBeenCalled();
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("a change that changes nothing answers the customer as it is and writes nothing", async () => {
    for (const body of [
      { base_revision: 4, full_name: NAME },
      { base_revision: 4, primary_phone: PHONE, primary_email: EMAIL },
      { base_revision: 4, notes_internal: NOTES, preferred_name: null, ai_opt_out: false },
    ]) {
      expect(await updateCustomer(ORG, ID, body, asOperator)).toEqual(row());
    }
    expect(m.writeCustomer).not.toHaveBeenCalled();
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("writes only the fields that differ, and records their names, never a value", async () => {
    const updated = await updateCustomer(
      ORG,
      ID,
      {
        base_revision: 4,
        full_name: OTHER_NAME,
        // The same phone: not a field changed.
        primary_phone: PHONE,
        notes_internal: null,
      },
      asOperator,
    );
    expect(updated).toEqual(row({ revision: 5 }));
    expect(m.writeCustomer).toHaveBeenCalledTimes(1);
    expect(m.writeCustomer).toHaveBeenCalledWith("tx", ORG, ID, {
      full_name: OTHER_NAME,
      notes_internal: null,
    });
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "customer",
        entityId: ID,
        action: "customer.updated",
        after: { fields: ["full_name", "notes_internal"] },
      },
      { kind: "user", userId: ME },
    );
    const text = JSON.stringify(m.writeAuditEvent.mock.calls);
    for (const personal of PERSONAL) expect(text).not.toContain(personal);
  });

  it("every field a change may write is named in the order of the rules", async () => {
    await updateCustomer(
      ORG,
      ID,
      {
        base_revision: 4,
        ai_opt_out: true,
        notes_internal: "Another synthetic note",
        primary_email: null,
        primary_phone: null,
        preferred_name: "Tester",
        full_name: OTHER_NAME,
      },
      asOperator,
    );
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      after: {
        fields: [
          "full_name",
          "preferred_name",
          "primary_phone",
          "primary_email",
          "notes_internal",
          "ai_opt_out",
        ],
      },
    });
    expect(m.writeCustomer.mock.calls[0]![3]).toEqual({
      full_name: OTHER_NAME,
      preferred_name: "Tester",
      primary_phone: null,
      primary_email: null,
      notes_internal: "Another synthetic note",
      ai_opt_out: true,
    });
  });

  it("the lock, the write and the event are of one transaction", async () => {
    await updateCustomer(ORG, ID, { base_revision: 4, full_name: OTHER_NAME }, asOperator);
    expect(m.lockCustomer.mock.calls[0]![0]).toBe("tx");
    expect(m.writeCustomer.mock.calls[0]![0]).toBe("tx");
    expect(m.writeAuditEvent.mock.calls[0]![0]).toBe("tx");
    // The plain read is not what a change compares against: the locked row is.
    expect(m.findCustomer).not.toHaveBeenCalled();
  });

  it("a locked customer that is not written is a server fault, with no event", async () => {
    m.writeCustomer.mockResolvedValue(null);
    const e = await refusal(
      updateCustomer(ORG, ID, { base_revision: 4, full_name: OTHER_NAME }, asOperator),
    );
    expect(e.code).toBe("INTERNAL");
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });
});
