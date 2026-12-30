/**
 * Unit — the professionals' routes behind the table
 * (src/modules/professionals/service.ts), rule by rule:
 *
 *  - every function asks the minimum of what it does again, before anything
 *    is read or written;
 *  - the list: the filter handed down, and the hours of every professional
 *    read in one statement, however many professionals there are;
 *  - the card: 404 for a professional that is not the organization's; the
 *    row read first, then the time zone, the hours and the services;
 *  - a creation: `provider` and bookable unless said otherwise, the contact
 *    stored, and an audit event with the id only;
 *  - a change: 404, then a stale revision (409 with the current one), then a
 *    change that changes nothing (nothing written), then only the fields
 *    that differ, with their names in the audit event and never a value;
 *  - a deactivation: written once, nothing written on one already inactive.
 *
 * The database handle, the repository and the audit trail are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfessionalsCaller } from "@/modules/professionals/policy.js";
import type {
  LockedProfessional,
  ProfessionalHoursRow,
  ProfessionalRow,
} from "@/modules/professionals/repository.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const m = vi.hoisted(() => ({
  listProfessionalRows: vi.fn(),
  findProfessional: vi.fn(),
  lockProfessional: vi.fn(),
  insertProfessional: vi.fn(),
  writeProfessional: vi.fn(),
  listOrganizationHours: vi.fn(),
  listProfessionalHours: vi.fn(),
  listProfessionalServices: vi.fn(),
  readBusinessTimezone: vi.fn(),
  writeAuditEvent: vi.fn(),
}));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: async (fn: (tx: unknown) => unknown) => fn("tx") }),
}));
vi.mock("@/modules/professionals/repository.js", () => ({
  listProfessionalRows: m.listProfessionalRows,
  findProfessional: m.findProfessional,
  lockProfessional: m.lockProfessional,
  insertProfessional: m.insertProfessional,
  writeProfessional: m.writeProfessional,
  listOrganizationHours: m.listOrganizationHours,
  listProfessionalHours: m.listProfessionalHours,
  listProfessionalServices: m.listProfessionalServices,
  readBusinessTimezone: m.readBusinessTimezone,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import {
  createProfessional,
  deactivateProfessional,
  getProfessional,
  listProfessionals,
  updateProfessional,
} from "@/modules/professionals/service.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const SECOND = "00000000-0000-7000-8000-0000000000e4";
const THIRD = "00000000-0000-7000-8000-0000000000e5";
const ME = "00000000-0000-7000-8000-0000000000b2";
const SERVICE = "00000000-0000-7000-8000-0000000000a7";
const NAME = "Test Professional";
const EMAIL = "professional@example.com";
const PHONE = "+00 0000 0000";

function callerWith(role: "professional_viewer" | "operator" | "admin" | "owner") {
  const caller: ProfessionalsCaller = {
    author: { kind: "user", userId: ME },
    atLeast: (minimum) => roleAtLeast(role, minimum),
  };
  return caller;
}
const asAdmin = callerWith("admin");
const asOperator = callerWith("operator");
const asViewer = callerWith("professional_viewer");

function row(over: Partial<ProfessionalRow> = {}): ProfessionalRow {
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
    ...over,
  };
}

function locked(over: Partial<LockedProfessional> = {}): LockedProfessional {
  return { ...row(), email: EMAIL, phone: PHONE, ...over };
}

function hours(professionalId: string, day: number): ProfessionalHoursRow {
  return {
    professional_id: professionalId,
    day_of_week: day,
    start_time: "09:00:00",
    end_time: "18:00:00",
    break_start: null,
    break_end: null,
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
    for (const personal of [NAME, EMAIL, PHONE]) expect(text).not.toContain(personal);
    return e;
  }
  throw new Error("expected a refusal");
}

function expectNothingRead(): void {
  expect(m.listProfessionalRows).not.toHaveBeenCalled();
  expect(m.findProfessional).not.toHaveBeenCalled();
  expect(m.lockProfessional).not.toHaveBeenCalled();
  expect(m.listOrganizationHours).not.toHaveBeenCalled();
  expect(m.listProfessionalHours).not.toHaveBeenCalled();
  expect(m.listProfessionalServices).not.toHaveBeenCalled();
  expect(m.readBusinessTimezone).not.toHaveBeenCalled();
}

function expectNothingWritten(): void {
  expect(m.insertProfessional).not.toHaveBeenCalled();
  expect(m.writeProfessional).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

/** No name, e-mail or phone in an audit event. */
function expectNoPersonalData(): void {
  const text = JSON.stringify(m.writeAuditEvent.mock.calls);
  for (const personal of [NAME, EMAIL, PHONE, "Another Name"]) expect(text).not.toContain(personal);
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.listProfessionalRows.mockResolvedValue([row()]);
  m.findProfessional.mockResolvedValue(row());
  m.lockProfessional.mockResolvedValue(locked());
  m.insertProfessional.mockResolvedValue(ID);
  m.listOrganizationHours.mockResolvedValue([]);
  m.listProfessionalHours.mockResolvedValue([]);
  m.listProfessionalServices.mockResolvedValue([]);
  m.readBusinessTimezone.mockResolvedValue("America/Sao_Paulo");
});

describe("the minimum is asked again, before anything is read", () => {
  it("a caller below operator reads nothing", async () => {
    expect((await refusal(listProfessionals(ORG, {}, asViewer))).code).toBe("FORBIDDEN");
    expect((await refusal(getProfessional(ORG, ID, asViewer))).code).toBe("FORBIDDEN");
    expectNothingRead();
  });

  it("a caller below admin writes nothing, and nothing is read for it", async () => {
    for (const attempt of [
      createProfessional(ORG, { name: NAME }, asOperator),
      updateProfessional(ORG, ID, { base_revision: 4, name: "Another Name" }, asOperator),
      deactivateProfessional(ORG, ID, asOperator),
    ]) {
      const e = await refusal(attempt);
      expect(e.code).toBe("FORBIDDEN");
      expect(e.details).toEqual({ required_role: "admin" });
    }
    expectNothingRead();
    expectNothingWritten();
  });
});

describe("listProfessionals", () => {
  it("hands the filter down and reads the hours of all in one statement", async () => {
    m.listProfessionalRows.mockResolvedValue([
      row(),
      row({ id: SECOND, name: "Second Professional" }),
      row({ id: THIRD, name: "Third Professional", is_active: false }),
    ]);
    m.listOrganizationHours.mockResolvedValue([hours(ID, 1), hours(ID, 2), hours(THIRD, 6)]);

    const views = await listProfessionals(ORG, { active: true }, asOperator);

    expect(m.listProfessionalRows).toHaveBeenCalledTimes(1);
    expect(m.listProfessionalRows).toHaveBeenCalledWith(ORG, { active: true });
    // One read of the hours for the three of them, and none per professional.
    expect(m.listOrganizationHours).toHaveBeenCalledTimes(1);
    expect(m.listOrganizationHours).toHaveBeenCalledWith(ORG);
    expect(m.listProfessionalHours).not.toHaveBeenCalled();
    expect(views.map((v) => [v.professional.id, v.hours.map((h) => h.day_of_week)])).toEqual([
      [ID, [1, 2]],
      [SECOND, []],
      [THIRD, [6]],
    ]);
    expectNothingWritten();
  });

  it("reads no hours when there is no professional", async () => {
    m.listProfessionalRows.mockResolvedValue([]);
    expect(await listProfessionals(ORG, {}, asOperator)).toEqual([]);
    expect(m.listOrganizationHours).not.toHaveBeenCalled();
  });

  it("never shows hours of a professional the list does not hold", async () => {
    m.listOrganizationHours.mockResolvedValue([hours(ID, 1), hours(SECOND, 3)]);
    const views = await listProfessionals(ORG, {}, asOperator);
    expect(views).toHaveLength(1);
    expect(views[0]!.hours.map((h) => h.professional_id)).toEqual([ID]);
  });
});

describe("getProfessional", () => {
  it("404 for a professional that is not the organization's, and nothing else is read", async () => {
    m.findProfessional.mockResolvedValue(null);
    const e = await refusal(getProfessional(ORG, ID, asOperator));
    expect(e.code).toBe("NOT_FOUND");
    expect(e.details).toEqual({ resource: "Professional", id: ID });
    expect(m.readBusinessTimezone).not.toHaveBeenCalled();
    expect(m.listProfessionalHours).not.toHaveBeenCalled();
    expect(m.listProfessionalServices).not.toHaveBeenCalled();
  });

  it("the card: the row, the business's time zone, the hours and the services", async () => {
    m.listProfessionalHours.mockResolvedValue([hours(ID, 1)]);
    m.listProfessionalServices.mockResolvedValue([
      { id: SERVICE, name: "Test Service", is_active: false },
    ]);
    const view = await getProfessional(ORG, ID, asOperator);
    expect(view).toEqual({
      professional: row(),
      timezone: "America/Sao_Paulo",
      hours: [hours(ID, 1)],
      services: [{ id: SERVICE, name: "Test Service", is_active: false }],
    });
    expect(m.findProfessional).toHaveBeenCalledWith(ORG, ID);
    expect(m.listProfessionalHours).toHaveBeenCalledWith(ORG, ID);
    expect(m.listProfessionalServices).toHaveBeenCalledWith(ORG, ID);
    expect(m.readBusinessTimezone).toHaveBeenCalledWith(ORG);
    // The row is read before what hangs on it: a revision is never newer than what it comes with.
    const first = m.findProfessional.mock.invocationCallOrder[0]!;
    for (const later of [
      m.readBusinessTimezone,
      m.listProfessionalHours,
      m.listProfessionalServices,
    ]) {
      expect(later.mock.invocationCallOrder[0]!).toBeGreaterThan(first);
    }
    expectNothingWritten();
  });
});

describe("createProfessional", () => {
  it("asks only the name: provider, bookable, no contact; the event carries the id only", async () => {
    const view = await createProfessional(ORG, { name: NAME }, asAdmin);
    expect(m.insertProfessional).toHaveBeenCalledTimes(1);
    expect(m.insertProfessional).toHaveBeenCalledWith("tx", ORG, {
      name: NAME,
      role_type: "provider",
      is_bookable: true,
      can_take_handoffs: false,
      email: null,
      phone: null,
      bio: null,
    });
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.created",
      },
      asAdmin.author,
    );
    expectNoPersonalData();
    expect(view.professional.id).toBe(ID);
    expect(m.findProfessional).toHaveBeenCalledWith(ORG, ID);
  });

  it("stores what an older caller sends, the contact included, and none of it reaches the event", async () => {
    await createProfessional(
      ORG,
      {
        name: NAME,
        role_type: "provider_operator",
        is_bookable: false,
        can_take_handoffs: true,
        email: EMAIL,
        phone: PHONE,
        bio: "A short text",
      },
      asAdmin,
    );
    expect(m.insertProfessional.mock.calls[0]![2]).toEqual({
      name: NAME,
      role_type: "provider_operator",
      is_bookable: false,
      can_take_handoffs: true,
      email: EMAIL,
      phone: PHONE,
      bio: "A short text",
    });
    expectNoPersonalData();
    expect(JSON.stringify(m.writeAuditEvent.mock.calls)).not.toContain("A short text");
  });
});

describe("updateProfessional", () => {
  it("404 for a professional that is not the organization's, nothing written", async () => {
    m.lockProfessional.mockResolvedValue(null);
    const e = await refusal(
      updateProfessional(ORG, ID, { base_revision: 4, name: "Another Name" }, asAdmin),
    );
    expect(e.code).toBe("NOT_FOUND");
    expect(m.lockProfessional).toHaveBeenCalledWith("tx", ORG, ID);
    expectNothingWritten();
  });

  it("a stale revision is 409 with the current one, nothing written", async () => {
    const e = await refusal(
      updateProfessional(ORG, ID, { base_revision: 3, name: "Another Name" }, asAdmin),
    );
    expect(e.code).toBe("PROFESSIONAL_VERSION_CONFLICT");
    expect(e.details).toEqual({ professional_id: ID, current_revision: 4 });
    expectNothingWritten();
  });

  it("a stale revision is refused even when the change would change nothing", async () => {
    const e = await refusal(updateProfessional(ORG, ID, { base_revision: 3, name: NAME }, asAdmin));
    expect(e.code).toBe("PROFESSIONAL_VERSION_CONFLICT");
    expectNothingWritten();
  });

  it("a change that changes nothing writes nothing: no revision, no event", async () => {
    const view = await updateProfessional(
      ORG,
      ID,
      { base_revision: 4, name: NAME, is_active: true, email: EMAIL, phone: PHONE, bio: null },
      asAdmin,
    );
    expectNothingWritten();
    expect(view.professional.revision).toBe(4);
  });

  it("writes only the fields that differ, and names them in the event without a value", async () => {
    await updateProfessional(
      ORG,
      ID,
      {
        base_revision: 4,
        name: "Another Name",
        is_bookable: true,
        is_active: false,
        email: null,
        phone: PHONE,
      },
      asAdmin,
    );
    expect(m.writeProfessional).toHaveBeenCalledTimes(1);
    expect(m.writeProfessional).toHaveBeenCalledWith("tx", ORG, ID, {
      name: "Another Name",
      is_active: false,
      email: null,
    });
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.updated",
        after: { fields: ["name", "is_active", "email"] },
      },
      asAdmin.author,
    );
    expectNoPersonalData();
  });

  it("answers the card read after the write", async () => {
    m.findProfessional.mockResolvedValue(row({ name: "Another Name", revision: 5 }));
    const view = await updateProfessional(
      ORG,
      ID,
      { base_revision: 4, name: "Another Name" },
      asAdmin,
    );
    expect(view.professional).toMatchObject({ name: "Another Name", revision: 5 });
    expect(m.findProfessional.mock.invocationCallOrder[0]!).toBeGreaterThan(
      m.writeAuditEvent.mock.invocationCallOrder[0]!,
    );
  });
});

describe("deactivateProfessional", () => {
  it("404 for a professional that is not the organization's", async () => {
    m.lockProfessional.mockResolvedValue(null);
    const e = await refusal(deactivateProfessional(ORG, ID, asAdmin));
    expect(e.code).toBe("NOT_FOUND");
    expectNothingWritten();
  });

  it("deactivates an active one: one write, one event naming the field", async () => {
    await deactivateProfessional(ORG, ID, asAdmin);
    expect(m.writeProfessional).toHaveBeenCalledTimes(1);
    expect(m.writeProfessional).toHaveBeenCalledWith("tx", ORG, ID, { is_active: false });
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.updated",
        after: { fields: ["is_active"] },
      },
      asAdmin.author,
    );
  });

  it("writes nothing on one already inactive", async () => {
    m.lockProfessional.mockResolvedValue(locked({ is_active: false }));
    await deactivateProfessional(ORG, ID, asAdmin);
    expectNothingWritten();
  });
});
