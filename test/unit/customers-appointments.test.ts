/**
 * Unit — a customer's appointments (src/modules/customers/appointments.ts):
 * the minimum asked before anything is read, the customer looked for before
 * its appointments, and what each statement sends. The database handle is a
 * recorder; the statements run against a real Postgres in
 * test/integration/customers-card-reads.test.ts.
 */
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ execute: vi.fn(), readBusinessTimezone: vi.fn() }));
vi.mock("@/db/client.js", () => ({ getDb: () => ({ execute: m.execute }) }));
vi.mock("@/modules/professionals/repository.js", () => ({
  readBusinessTimezone: m.readBusinessTimezone,
}));

import { listCustomerAppointments } from "@/modules/customers/appointments.js";
import type { CustomersCaller } from "@/modules/customers/policy.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const CUSTOMER = "00000000-0000-7000-8000-0000000000e3";
const TIMEZONE = "Asia/Tokyo";
const callerWith = (role: "professional_viewer" | "operator"): CustomersCaller => ({
  author: { kind: "user", userId: "00000000-0000-7000-8000-0000000000b2" },
  atLeast: (minimum) => roleAtLeast(role, minimum),
});
const operator = callerWith("operator");

function sent(call: number): { sql: string; params: unknown[] } {
  const query = new PgDialect().sqlToQuery(m.execute.mock.calls[call]![0] as SQL);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const LINE = {
  id: CUSTOMER,
  date: "2027-01-05",
  start_time: "05:30",
  service_name: "Test Service",
  professional_name: "Test Professional",
  status: "cancelled",
};

/** The database's answers: the customer, the count, then the page. */
function answering(total: number, rows: unknown[] = []) {
  m.execute
    .mockResolvedValueOnce({ rows: [{ found: 1 }] })
    .mockResolvedValueOnce({ rows: [{ total }] })
    .mockResolvedValueOnce({ rows });
}

beforeEach(() => {
  m.execute.mockReset();
  m.readBusinessTimezone.mockReset();
  m.readBusinessTimezone.mockResolvedValue(TIMEZONE);
});

describe("a customer's appointments", () => {
  it("a caller below operator reads nothing", async () => {
    await expect(
      listCustomerAppointments(ORG, CUSTOMER, 1, 10, callerWith("professional_viewer")),
    ).rejects.toMatchObject({ code: "FORBIDDEN", details: { required_role: "operator" } });
    expect(m.execute).not.toHaveBeenCalled();
  });

  it("404 for a customer that is not the organization's, before any appointment is read", async () => {
    m.execute.mockResolvedValue({ rows: [] });
    await expect(listCustomerAppointments(ORG, CUSTOMER, 1, 10, operator)).rejects.toMatchObject({
      code: "NOT_FOUND",
      details: { resource: "Customer", id: CUSTOMER },
    });
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual({
      sql: "SELECT 1 AS found FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL",
      params: [CUSTOMER, ORG],
    });
  });

  it("counts and lists by one condition, every table held to the organization", async () => {
    answering(30, [{ ...LINE, customer_phone: "not passed on" }]);
    expect(await listCustomerAppointments(ORG, CUSTOMER, 2, 10, operator)).toEqual({
      rows: [LINE],
      total: 30,
    });
    const from = (n: number) =>
      `FROM appointments a JOIN services s ON s.id = a.service_id AND s.organization_id = $${n} JOIN professionals p ON p.id = a.professional_id AND p.organization_id = $${n + 1} WHERE a.organization_id = $${n + 2} AND a.customer_id = $${n + 3}`;
    expect(sent(1)).toEqual({
      sql: `SELECT count(*)::int AS total ${from(1)}`,
      params: [ORG, ORG, ORG, CUSTOMER],
    });
    const page = sent(2);
    expect(page.sql).toContain(from(3));
    expect(page.sql).toMatch(/ ORDER BY a\.start_at DESC, a\.id DESC LIMIT \$7 OFFSET \$8$/);
    expect(page.sql).not.toMatch(/customer_(name|phone|email)|cancellation_reason|\*/);
    expect(page.params).toEqual([TIMEZONE, TIMEZONE, ORG, ORG, ORG, CUSTOMER, 10, 10]);
    expect(m.readBusinessTimezone).toHaveBeenCalledWith(ORG, expect.anything());
  });

  it("a page past the last one is empty with the same total, and is not read", async () => {
    answering(10);
    expect(await listCustomerAppointments(ORG, CUSTOMER, 2, 10, operator)).toEqual({
      rows: [],
      total: 10,
    });
    expect(m.execute).toHaveBeenCalledTimes(2);
  });
});
