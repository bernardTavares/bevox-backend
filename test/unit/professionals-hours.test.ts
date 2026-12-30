/**
 * Unit — a professional's working week (src/modules/professionals/hours.ts),
 * rule by rule:
 *
 *  - the minimum is asked again and the week is judged again, before anything
 *    is read;
 *  - the order of a write: the professional's lock (404), the revision the
 *    caller read (409 with the current one), and only then the week that is
 *    stored;
 *  - a week equal to the stored one writes nothing: no row, no revision, no
 *    event;
 *  - another week replaces the seven days whole, in one transaction with the
 *    revision and the audit event, which names the days that changed and
 *    never a time;
 *  - what each statement sends to the database: the hours are read and
 *    removed through the professional's own organization, by the professional
 *    alone, as the calculation of free slots reads them; the new rows carry
 *    the organization;
 *  - no statement names the appointments: the ones already booked stay as
 *    they are.
 *
 * The database handle is a recorder; the repository, the card's read and the
 * audit trail are mocked. The statements run against a real Postgres in
 * test/integration/professionals-hours-services.test.ts.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfessionalsCaller, WorkingDay } from "@/modules/professionals/policy.js";
import type { LockedProfessional } from "@/modules/professionals/repository.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const m = vi.hoisted(() => ({
  execute: vi.fn(),
  lockProfessional: vi.fn(),
  writeProfessional: vi.fn(),
  getProfessional: vi.fn(),
  writeAuditEvent: vi.fn(),
}));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    transaction: async (fn: (tx: unknown) => unknown) => fn({ execute: m.execute }),
  }),
}));
vi.mock("@/modules/professionals/repository.js", () => ({
  lockProfessional: m.lockProfessional,
  writeProfessional: m.writeProfessional,
}));
vi.mock("@/modules/professionals/service.js", () => ({ getProfessional: m.getProfessional }));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import {
  changedDays,
  setProfessionalHours,
  type StoredWorkingDay,
} from "@/modules/professionals/hours.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const ME = "00000000-0000-7000-8000-0000000000b2";
const NAME = "Test Professional";
const EMAIL = "professional@example.com";
const PHONE = "+00 0000 0000";
const CARD = { card: "as it is after the write" };

function callerWith(role: "professional_viewer" | "operator" | "admin" | "owner") {
  const caller: ProfessionalsCaller = {
    author: { kind: "user", userId: ME },
    atLeast: (minimum) => roleAtLeast(role, minimum),
  };
  return caller;
}
const asAdmin = callerWith("admin");

function locked(over: Partial<LockedProfessional> = {}): LockedProfessional {
  return {
    id: ID,
    organization_id: ORG,
    name: NAME,
    role_type: "provider",
    bio: null,
    is_bookable: true,
    can_take_handoffs: false,
    is_active: true,
    revision: 4,
    email: EMAIL,
    phone: PHONE,
    ...over,
  };
}

/** A day as the table stores it: times with their seconds. */
function storedDay(dayOfWeek: number, over: Partial<StoredWorkingDay> = {}): StoredWorkingDay {
  return {
    day_of_week: dayOfWeek,
    start_time: "09:00:00",
    end_time: "18:00:00",
    break_start: null,
    break_end: null,
    own: true,
    ...over,
  };
}

/** A day as it is sent. */
function sentDay(dayOfWeek: number, over: Partial<WorkingDay> = {}) {
  return { day_of_week: dayOfWeek, start_time: "09:00", end_time: "18:00", ...over };
}

function statements(): Array<{ sql: string; params: unknown[] }> {
  return m.execute.mock.calls.map((call) => {
    const query = new PgDialect().sqlToQuery(call[0] as SQL);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  });
}

/** What the database is asked, by the first word of each statement, in order. */
const verbs = () => statements().map((s) => s.sql.split(" ")[0]);

/** The week the table holds: what the one SELECT answers. */
function storedWeek(days: StoredWorkingDay[]): void {
  m.execute.mockImplementation(async (statement: SQL) => {
    const text = new PgDialect().sqlToQuery(statement).sql.trim();
    return { rows: text.startsWith("SELECT") ? days : [] };
  });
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
    for (const personal of [NAME, EMAIL, PHONE]) expect(text).not.toContain(personal);
    return e;
  }
  throw new Error("expected a refusal");
}

function expectNothingWritten(): void {
  expect(verbs().filter((verb) => verb !== "SELECT")).toEqual([]);
  expect(m.writeProfessional).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.lockProfessional.mockResolvedValue(locked());
  m.getProfessional.mockResolvedValue(CARD);
  storedWeek([]);
});

describe("which days of a week changed", () => {
  it("none when the week sent is the stored one, whatever the order", () => {
    expect(changedDays([], [])).toEqual([]);
    expect(
      changedDays(
        [storedDay(1, { break_start: "12:00:00", break_end: "13:00:00" }), storedDay(3)],
        [
          { ...sentDay(3), break_start: null, break_end: null },
          { ...sentDay(1), break_start: "12:00", break_end: "13:00" },
        ],
      ),
    ).toEqual([]);
  });

  it("a day added, a day left out and a day whose times differ, by day of the week", () => {
    const week = (days: Array<ReturnType<typeof sentDay>>): WorkingDay[] =>
      days.map((day) => ({ break_start: null, break_end: null, ...day }));
    expect(changedDays([storedDay(1)], week([sentDay(1), sentDay(5)]))).toEqual([5]);
    expect(changedDays([storedDay(1), storedDay(5)], week([sentDay(5)]))).toEqual([1]);
    expect(changedDays([storedDay(1), storedDay(2), storedDay(3), storedDay(4)], week([]))).toEqual(
      [1, 2, 3, 4],
    );
    expect(
      changedDays(
        [storedDay(0), storedDay(1), storedDay(2), storedDay(3)],
        week([
          sentDay(0, { start_time: "09:05" }),
          sentDay(1, { end_time: "17:55" }),
          sentDay(2, { break_start: "12:00", break_end: "13:00" }),
          sentDay(3),
        ]),
      ),
    ).toEqual([0, 1, 2]);
    expect(
      changedDays(
        [storedDay(6, { break_start: "12:00:00", break_end: "13:00:00" })],
        week([sentDay(6)]),
      ),
    ).toEqual([6]);
  });

  it("a stored time off the minute, and a row that names another organization, are never the week sent", () => {
    const sent: WorkingDay[] = [{ ...sentDay(1), break_start: null, break_end: null }];
    expect(changedDays([storedDay(1, { start_time: "09:00:30" })], sent)).toEqual([1]);
    expect(changedDays([storedDay(1, { end_time: "18:00:00.5" })], sent)).toEqual([1]);
    expect(changedDays([storedDay(1, { own: false })], sent)).toEqual([1]);
    expect(changedDays([storedDay(1, { own: false })], [])).toEqual([1]);
  });
});

describe("before anything is read", () => {
  it("a caller below admin is refused, and nothing is read or written for it", async () => {
    for (const role of ["professional_viewer", "operator"] as const) {
      const e = await refusal(
        setProfessionalHours(ORG, ID, { base_revision: 4, days: [sentDay(1)] }, callerWith(role)),
      );
      expect(e.code).toBe("FORBIDDEN");
      expect(e.details).toEqual({ required_role: "admin" });
    }
    expect(m.lockProfessional).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.getProfessional).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("a week against the rules is refused whoever hands it over, with the day and the field", async () => {
    const e = await refusal(
      setProfessionalHours(
        ORG,
        ID,
        {
          base_revision: 4,
          days: [sentDay(1), sentDay(2, { start_time: "18:00", end_time: "09:00" }), sentDay(1)],
        },
        asAdmin,
      ),
    );
    expect(e.code).toBe("INVALID_INPUT");
    expect(e.details).toEqual({
      issues: [
        { path: "days.1.end_time", message: expect.any(String), code: "custom" },
        { path: "days.2.day_of_week", message: expect.any(String), code: "custom" },
      ],
    });
    expect(m.lockProfessional).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});

describe("the order of a write", () => {
  it("404 for a professional that is not the organization's: its week is not read", async () => {
    m.lockProfessional.mockResolvedValue(null);
    const e = await refusal(
      setProfessionalHours(ORG, ID, { base_revision: 4, days: [sentDay(1)] }, asAdmin),
    );
    expect(e.code).toBe("NOT_FOUND");
    expect(e.details).toEqual({ resource: "Professional", id: ID });
    expect(m.lockProfessional).toHaveBeenCalledWith(expect.anything(), ORG, ID);
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.getProfessional).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("a stale revision is 409 with the current one, before the stored week is looked at", async () => {
    storedWeek([storedDay(1)]);
    for (const days of [[sentDay(2)], [sentDay(1)], []]) {
      const e = await refusal(setProfessionalHours(ORG, ID, { base_revision: 3, days }, asAdmin));
      expect(e.code).toBe("PROFESSIONAL_VERSION_CONFLICT");
      expect(e.details).toEqual({ professional_id: ID, current_revision: 4 });
    }
    expect(m.execute).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("the lock, the stored week, the rows, the revision, the event, and the card after the commit", async () => {
    storedWeek([storedDay(1)]);
    const card = await setProfessionalHours(
      ORG,
      ID,
      { base_revision: 4, days: [sentDay(2)] },
      asAdmin,
    );
    expect(card).toBe(CARD);
    expect(verbs()).toEqual(["SELECT", "DELETE", "INSERT"]);
    const order = [
      m.lockProfessional.mock.invocationCallOrder[0]!,
      ...m.execute.mock.invocationCallOrder,
      m.writeProfessional.mock.invocationCallOrder[0]!,
      m.writeAuditEvent.mock.invocationCallOrder[0]!,
      m.getProfessional.mock.invocationCallOrder[0]!,
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The revision alone goes up: no field of the professional is written.
    expect(m.writeProfessional).toHaveBeenCalledTimes(1);
    expect(m.writeProfessional).toHaveBeenCalledWith(expect.anything(), ORG, ID, {});
    expect(m.getProfessional).toHaveBeenCalledWith(ORG, ID, asAdmin);
  });
});

describe("a week equal to the stored one", () => {
  it("writes nothing: no row, no revision, no event, and answers the card", async () => {
    storedWeek([
      storedDay(1, { break_start: "12:00:00", break_end: "13:00:00" }),
      storedDay(3, { start_time: "13:00:00", end_time: "19:00:00" }),
    ]);
    const card = await setProfessionalHours(
      ORG,
      ID,
      {
        base_revision: 4,
        days: [
          // Another order, and a break said to be absent in both ways.
          sentDay(3, { start_time: "13:00", end_time: "19:00", break_start: null }),
          sentDay(1, { break_start: "12:00", break_end: "13:00" }),
        ],
      },
      asAdmin,
    );
    expect(card).toBe(CARD);
    expect(verbs()).toEqual(["SELECT"]);
    expectNothingWritten();
  });

  it("an empty week on a professional with no hours writes nothing either", async () => {
    await setProfessionalHours(ORG, ID, { base_revision: 4, days: [] }, asAdmin);
    expect(verbs()).toEqual(["SELECT"]);
    expectNothingWritten();
  });
});

describe("another week", () => {
  it("reads the stored week by the professional alone, through the professional's organization", async () => {
    await setProfessionalHours(ORG, ID, { base_revision: 4, days: [sentDay(1)] }, asAdmin);
    const read = statements()[0]!;
    expect(read.sql).toContain(
      "FROM professional_schedules s JOIN professionals p ON p.id = s.professional_id",
    );
    expect(read.sql).toContain("WHERE p.organization_id = $1 AND s.professional_id = $2");
    // A row is the professional's whatever it says of itself; whether it says the truth is read too.
    expect(read.sql).toContain("(s.organization_id = p.organization_id) AS own");
    expect(read.sql).not.toContain("s.organization_id = $");
    expect(read.params).toEqual([ORG, ID]);
  });

  it("replaces the seven days whole: every row of the professional leaves, the week sent enters", async () => {
    storedWeek([storedDay(1), storedDay(2), storedDay(6, { own: false })]);
    await setProfessionalHours(
      ORG,
      ID,
      {
        base_revision: 4,
        days: [
          sentDay(4, { start_time: "08:00", end_time: "12:00" }),
          sentDay(1, { break_start: "12:00", break_end: "13:00" }),
        ],
      },
      asAdmin,
    );
    const [, remove, insert] = statements();
    expect(remove!.sql).toBe(
      "DELETE FROM professional_schedules s USING professionals p " +
        "WHERE p.id = s.professional_id AND p.organization_id = $1 AND s.professional_id = $2",
    );
    expect(remove!.params).toEqual([ORG, ID]);

    expect(insert!.sql).toMatch(
      /^INSERT INTO professional_schedules \(id, organization_id, professional_id, day_of_week, start_time, end_time, break_start, break_end\) VALUES \(/,
    );
    // Two rows of eight values, by day, each with the organization and the professional.
    const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(insert!.params).toHaveLength(16);
    const [first, second] = [insert!.params.slice(0, 8), insert!.params.slice(8)];
    expect(first.slice(1)).toEqual([ORG, ID, 1, "09:00", "18:00", "12:00", "13:00"]);
    expect(second.slice(1)).toEqual([ORG, ID, 4, "08:00", "12:00", null, null]);
    expect(first[0]).toMatch(uuidV7);
    expect(second[0]).toMatch(uuidV7);
    expect(first[0]).not.toBe(second[0]);
  });

  it("a week with no working day removes the rows and inserts none", async () => {
    storedWeek([storedDay(1), storedDay(5)]);
    await setProfessionalHours(ORG, ID, { base_revision: 4, days: [] }, asAdmin);
    expect(verbs()).toEqual(["SELECT", "DELETE"]);
    expect(m.writeProfessional).toHaveBeenCalledWith(expect.anything(), ORG, ID, {});
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({ after: { days: [1, 5] } });
  });

  it("records the days that changed, by the caller, and never a time", async () => {
    storedWeek([storedDay(1), storedDay(2), storedDay(3)]);
    await setProfessionalHours(
      ORG,
      ID,
      {
        base_revision: 4,
        days: [sentDay(1), sentDay(2, { end_time: "17:00" }), sentDay(6)],
      },
      asAdmin,
    );
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.hours_changed",
        after: { days: [2, 3, 6] },
      },
      asAdmin.author,
    );
    const recorded = JSON.stringify(m.writeAuditEvent.mock.calls);
    expect(recorded).not.toMatch(/\d\d:\d\d/);
    for (const personal of [NAME, EMAIL, PHONE]) expect(recorded).not.toContain(personal);
  });

  it("a row that names another organization is replaced, even when its times are the ones sent", async () => {
    storedWeek([storedDay(1, { own: false })]);
    await setProfessionalHours(ORG, ID, { base_revision: 4, days: [sentDay(1)] }, asAdmin);
    expect(verbs()).toEqual(["SELECT", "DELETE", "INSERT"]);
    expect(statements()[2]!.params.slice(1, 3)).toEqual([ORG, ID]);
  });

  it("no statement names the appointments, a service or another table", async () => {
    storedWeek([storedDay(1)]);
    await setProfessionalHours(ORG, ID, { base_revision: 4, days: [sentDay(2)] }, asAdmin);
    for (const { sql } of statements()) {
      expect(sql).not.toMatch(/appointments|services|calendars|overrides/);
      const tables = [...sql.matchAll(/\b(?:FROM|JOIN|INTO|USING|UPDATE)\s+([a-z_]+)/g)].map(
        (match) => match[1],
      );
      for (const table of tables) {
        expect(["professional_schedules", "professionals"]).toContain(table);
      }
    }
  });
});
