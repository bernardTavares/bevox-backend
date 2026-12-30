/**
 * Unit — a professional's days off and blocked periods
 * (src/modules/professionals/time-off.ts):
 *
 *  - the minimum is asked again, before anything is read;
 *  - a professional that is not the organization's is a 404 before any row is
 *    looked at;
 *  - an addition stores the kind the free slots are calculated from, in one
 *    transaction with its event, and the same one again stores nothing;
 *  - no event carries the reason or a time, and the professional's row is not
 *    written to;
 *  - every statement names the organization, and none writes an appointment.
 *
 * The database handle is a recorder; the statements run against a real
 * Postgres in test/integration/professionals-time-off.test.ts.
 */
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfessionalsCaller } from "@/modules/professionals/policy.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const m = vi.hoisted(() => ({
  execute: vi.fn(),
  findProfessional: vi.fn(),
  lockProfessional: vi.fn(),
  readBusinessTimezone: vi.fn(),
  writeProfessional: vi.fn(),
  writeAuditEvent: vi.fn(),
}));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    execute: m.execute,
    transaction: async (fn: (tx: unknown) => unknown) => fn({ execute: m.execute }),
  }),
}));
vi.mock("@/modules/professionals/repository.js", () => ({
  findProfessional: m.findProfessional,
  lockProfessional: m.lockProfessional,
  readBusinessTimezone: m.readBusinessTimezone,
  writeProfessional: m.writeProfessional,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import { addTimeOff, deleteTimeOff, listTimeOff } from "@/modules/professionals/time-off.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const TIME_OFF = "00000000-0000-7000-8000-0000000000f1";
const REASON = "A private test reason";
const DATE = "2027-01-15";
const PERIOD = { date: DATE, start_time: "14:00", end_time: "18:00", reason: REASON };
const ROW = {
  id: TIME_OFF,
  date: DATE,
  all_day: false,
  start_time: "14:00:00",
  end_time: "18:00:00",
  reason: REASON,
};

const callerWith = (role: "professional_viewer" | "operator" | "admin"): ProfessionalsCaller => ({
  author: { kind: "user", userId: "00000000-0000-7000-8000-0000000000b2" },
  atLeast: (minimum) => roleAtLeast(role, minimum),
});
const asAdmin = callerWith("admin");

const statements = () =>
  m.execute.mock.calls.map((call) => {
    const query = new PgDialect().sqlToQuery(call[0] as SQL);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  });

/** What the database answers, by what each statement starts with. */
function answers(stored: unknown[]): void {
  m.execute.mockImplementation(async (statement: SQL) => {
    const text = new PgDialect().sqlToQuery(statement).sql.trim();
    if (text.startsWith("SELECT COUNT")) return { rows: [{ count: 2 }] };
    return { rows: text.startsWith("INSERT") ? [] : stored };
  });
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.findProfessional.mockResolvedValue({ id: ID });
  m.lockProfessional.mockResolvedValue({ id: ID, revision: 4 });
  m.readBusinessTimezone.mockResolvedValue("America/Sao_Paulo");
  answers([]);
});

describe("before anything is read", () => {
  it("the minimum is asked again: operator reads, admin writes", async () => {
    const viewer = callerWith("professional_viewer");
    const operator = callerWith("operator");
    for (const [attempt, role] of [
      [() => listTimeOff(ORG, ID, {}, viewer), "operator"],
      [() => addTimeOff(ORG, ID, PERIOD, operator), "admin"],
      [() => deleteTimeOff(ORG, ID, TIME_OFF, operator), "admin"],
    ] as const) {
      await expect(attempt()).rejects.toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: role },
      });
    }
    for (const fn of Object.values(m)) expect(fn).not.toHaveBeenCalled();
  });

  it("a professional that is not the organization's is a 404, and no row is looked at", async () => {
    m.findProfessional.mockResolvedValue(null);
    m.lockProfessional.mockResolvedValue(null);
    for (const attempt of [
      () => listTimeOff(ORG, ID, {}, asAdmin),
      () => addTimeOff(ORG, ID, PERIOD, asAdmin),
      () => deleteTimeOff(ORG, ID, TIME_OFF, asAdmin),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: "NOT_FOUND",
        details: { resource: "Professional", id: ID },
      });
    }
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });
});

describe("an addition", () => {
  it("stores the kind the calculation reads, counts, and records the id and the day only", async () => {
    for (const [body, kind, times] of [
      [PERIOD, "block", ["14:00", "18:00"]],
      [{ date: DATE, all_day: true, reason: REASON }, "holiday", [null, null]],
    ] as const) {
      m.execute.mockClear();
      m.writeAuditEvent.mockClear();
      const view = await addTimeOff(ORG, ID, body, asAdmin);
      expect(view.appointmentsInPeriod).toBe(2);

      const insert = statements().find((s) => s.sql.startsWith("INSERT"))!;
      expect(insert.sql).toContain("INTO professional_schedule_overrides");
      expect(insert.params).toEqual([view.timeOff.id, ORG, ID, DATE, kind, ...times, REASON]);
      expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
      expect(m.writeAuditEvent.mock.calls[0]![1]).toEqual({
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.time_off_added",
        after: { time_off_id: view.timeOff.id, date: DATE },
      });
    }
    expect(m.writeProfessional).not.toHaveBeenCalled();
  });

  it("the same one again answers the one stored, and writes nothing", async () => {
    answers([ROW]);
    const view = await addTimeOff(ORG, ID, PERIOD, asAdmin);
    expect(view).toEqual({ timeOff: ROW, appointmentsInPeriod: 2 });
    expect(statements().every((s) => s.sql.startsWith("SELECT"))).toBe(true);
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("a period without its times never reaches the table, whoever calls", async () => {
    for (const body of [
      { date: DATE },
      { date: DATE, start_time: "14:00" },
      { date: DATE, start_time: "18:00", end_time: "14:00" },
    ]) {
      await expect(addTimeOff(ORG, ID, body, asAdmin)).rejects.toMatchObject({ code: "INTERNAL" });
    }
    expect(m.execute).not.toHaveBeenCalled();
  });
});

describe("a deletion", () => {
  it("records the id and the day, and a row that is not there is a 404 with no event", async () => {
    answers([ROW]);
    await deleteTimeOff(ORG, ID, TIME_OFF, asAdmin);
    expect(m.writeAuditEvent.mock.calls.map((call) => call[1])).toEqual([
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.time_off_deleted",
        after: { time_off_id: TIME_OFF, date: DATE },
      },
    ]);
    m.writeAuditEvent.mockClear();
    answers([]);
    await expect(deleteTimeOff(ORG, ID, TIME_OFF, asAdmin)).rejects.toMatchObject({
      code: "NOT_FOUND",
      details: { id: TIME_OFF },
    });
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });
});

describe("every statement", () => {
  it("names the organization and the professional, and none writes an appointment", async () => {
    await listTimeOff(ORG, ID, { from: DATE }, asAdmin);
    await listTimeOff(ORG, ID, {}, asAdmin, new Date("2027-01-15T01:00:00Z"));
    await addTimeOff(ORG, ID, PERIOD, asAdmin);
    answers([ROW]);
    await deleteTimeOff(ORG, ID, TIME_OFF, asAdmin);
    const all = statements();
    expect(all).toHaveLength(6);
    for (const { sql, params } of all) {
      expect(sql).toContain("organization_id");
      expect(params).toEqual(expect.arrayContaining([ORG, ID]));
      expect(sql).not.toMatch(/(UPDATE|INTO|DELETE FROM) (appointments|professionals)\b/);
    }
    // Today is asked of the business's time zone, at the instant given.
    expect(all[1]!.params).toEqual(
      expect.arrayContaining(["2027-01-15T01:00:00.000Z", "America/Sao_Paulo"]),
    );
  });
});
