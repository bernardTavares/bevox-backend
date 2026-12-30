/**
 * Unit — the services a professional is linked to
 * (src/modules/professionals/links.ts), rule by rule:
 *
 *  - the minimum is asked again, before anything is read;
 *  - the order of a write: the professional's lock (404), the revision the
 *    caller read (409 with the current one), and only then the services;
 *  - every id must be a service of the organization: one that is another
 *    organization's and one that nobody has are the same 400, which names
 *    the place in the list and nothing of the service;
 *  - a set equal to the stored one writes nothing;
 *  - another set removes the links that leave and adds the new ones, and
 *    writes nothing to a link that stays: it keeps what it carries;
 *  - what each statement sends to the database: the links are read and
 *    removed through the professional's own organization, a link that is
 *    not the organization's on both ends is counted and never read, and the
 *    new links enter in the order of their ids;
 *  - the audit event names the services added and removed, by id, and never
 *    one that was not the organization's.
 *
 * The database handle is a recorder; the repository, the card's read and the
 * audit trail are mocked. The statements run against a real Postgres in
 * test/integration/professionals-hours-services.test.ts.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfessionalsCaller } from "@/modules/professionals/policy.js";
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

import { planLinks, setProfessionalServices } from "@/modules/professionals/links.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const ID = "00000000-0000-7000-8000-0000000000e3";
const ME = "00000000-0000-7000-8000-0000000000b2";
// Four services of the organization, named so that their ids sort as A < B < C < D.
const A = "00000000-0000-7000-8000-00000000a001";
const B = "00000000-0000-7000-8000-00000000a002";
const C = "00000000-0000-7000-8000-00000000a003";
const D = "00000000-0000-7000-8000-00000000a004";
// One that is another organization's, and one nobody has: the server cannot tell them apart.
const THEIRS = "00000000-0000-7000-8000-00000000f001";
const NOBODYS = "00000000-0000-7000-8000-00000000f002";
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

function statements(): Array<{ sql: string; params: unknown[] }> {
  return m.execute.mock.calls.map((call) => {
    const query = new PgDialect().sqlToQuery(call[0] as SQL);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  });
}

/** What the database is asked, as `VERB table`, in order. */
const asked = () =>
  statements().map((s) => {
    const table = /\b(?:FROM|INTO)\s+([a-z_]+)/.exec(s.sql)?.[1];
    return `${s.sql.split(" ")[0]} ${table}`;
  });

/**
 * What the database holds: the organization's services, and the links of the
 * professional (`null` for a link that is not the organization's on both
 * ends). The read of the services answers only the ones asked that the
 * organization has, as the statement would.
 */
function database(services: string[], links: Array<string | null>): void {
  m.execute.mockImplementation(async (statement: SQL) => {
    const query = new PgDialect().sqlToQuery(statement);
    const text = query.sql.replace(/\s+/g, " ").trim();
    if (text.startsWith("SELECT id FROM services")) {
      return {
        rows: services.filter((id) => query.params.includes(id)).map((id) => ({ id })),
      };
    }
    if (text.startsWith("SELECT")) return { rows: links.map((id) => ({ service_id: id })) };
    return { rows: [] };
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
  expect(asked().filter((statement) => !statement.startsWith("SELECT"))).toEqual([]);
  expect(m.writeProfessional).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.lockProfessional.mockResolvedValue(locked());
  m.getProfessional.mockResolvedValue(CARD);
  database([A, B, C, D], []);
});

describe("what a new set changes", () => {
  it("nothing when it is the stored one, whatever the order", () => {
    expect(planLinks([], [])).toEqual({ added: [], removed: [], strays: 0 });
    expect(planLinks([B, A], [A, B])).toEqual({ added: [], removed: [], strays: 0 });
  });

  it("the services that enter and the ones that leave, each by id", () => {
    expect(planLinks([B, A], [D, B, C])).toEqual({ added: [C, D], removed: [A], strays: 0 });
    expect(planLinks([C, A, B], [])).toEqual({ added: [], removed: [A, B, C], strays: 0 });
    expect(planLinks([], [B, A])).toEqual({ added: [A, B], removed: [], strays: 0 });
  });

  it("a link that is not the organization's is counted, and is no service of either list", () => {
    expect(planLinks([A, null, null], [A])).toEqual({ added: [], removed: [], strays: 2 });
    expect(planLinks([null], [A])).toEqual({ added: [A], removed: [], strays: 1 });
  });
});

describe("before anything is read", () => {
  it("a caller below admin is refused, and nothing is read or written for it", async () => {
    for (const role of ["professional_viewer", "operator"] as const) {
      const e = await refusal(
        setProfessionalServices(
          ORG,
          ID,
          { base_revision: 4, service_ids: [A, THEIRS] },
          callerWith(role),
        ),
      );
      expect(e.code).toBe("FORBIDDEN");
      expect(e.details).toEqual({ required_role: "admin" });
    }
    expect(m.lockProfessional).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.getProfessional).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});

describe("the order of a write", () => {
  it("404 for a professional that is not the organization's: no service is looked at", async () => {
    m.lockProfessional.mockResolvedValue(null);
    for (const serviceIds of [[A], [THEIRS], []]) {
      const e = await refusal(
        setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: serviceIds }, asAdmin),
      );
      expect(e.code).toBe("NOT_FOUND");
      expect(e.details).toEqual({ resource: "Professional", id: ID });
    }
    expect(m.lockProfessional).toHaveBeenCalledWith(expect.anything(), ORG, ID);
    expect(m.execute).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("a stale revision is 409 with the current one, before any service is looked at", async () => {
    database([A, B], [A]);
    for (const serviceIds of [[B], [A], [THEIRS], []]) {
      const e = await refusal(
        setProfessionalServices(ORG, ID, { base_revision: 3, service_ids: serviceIds }, asAdmin),
      );
      expect(e.code).toBe("PROFESSIONAL_VERSION_CONFLICT");
      expect(e.details).toEqual({ professional_id: ID, current_revision: 4 });
    }
    expect(m.execute).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("the lock, the services, the links, the rows, the revision, the event, and the card after the commit", async () => {
    database([A, B, C], [A]);
    const card = await setProfessionalServices(
      ORG,
      ID,
      { base_revision: 4, service_ids: [B, C] },
      asAdmin,
    );
    expect(card).toBe(CARD);
    expect(asked()).toEqual([
      "SELECT services",
      "SELECT professional_services",
      "DELETE professional_services",
      "INSERT professional_services",
    ]);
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

describe("every id must be a service of the organization", () => {
  it("reads only the organization's own services, among the ids sent", async () => {
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [B, A] }, asAdmin);
    const read = statements()[0]!;
    expect(read.sql).toBe(
      "SELECT id FROM services WHERE organization_id = $1 AND id = ANY(ARRAY[$2, $3]::uuid[])",
    );
    expect(read.params).toEqual([ORG, A, B]);
    // An inactive service is one of the organization's: the statement does not ask.
    expect(read.sql).not.toContain("is_active");
  });

  it("another organization's and one nobody has are the same 400, by their place in the list", async () => {
    database([A, B], [A]);
    const foreign = await refusal(
      setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A, THEIRS, B] }, asAdmin),
    );
    const unknown = await refusal(
      setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A, NOBODYS, B] }, asAdmin),
    );
    expect(foreign.code).toBe("INVALID_INPUT");
    expect(foreign.details).toEqual({
      issues: [{ path: "service_ids.1", message: expect.any(String), code: "custom" }],
    });
    expect({ ...unknown, message: unknown.message }).toEqual({
      ...foreign,
      message: foreign.message,
    });
    // Nothing of the service: not its id, not whose it is.
    for (const e of [foreign, unknown]) {
      const text = JSON.stringify({ ...e, message: e.message });
      expect(text).not.toContain(THEIRS);
      expect(text).not.toContain(NOBODYS);
    }
    // The links of the professional are not even read, and nothing is written.
    expect(asked()).toEqual(["SELECT services", "SELECT services"]);
    expectNothingWritten();
  });

  it("names every id that is no service of the organization, and writes none of the others", async () => {
    database([B], []);
    const e = await refusal(
      setProfessionalServices(
        ORG,
        ID,
        { base_revision: 4, service_ids: [THEIRS, B, NOBODYS] },
        asAdmin,
      ),
    );
    expect((e.details as { issues: Array<{ path: string }> }).issues.map((i) => i.path)).toEqual([
      "service_ids.0",
      "service_ids.2",
    ]);
    expectNothingWritten();
  });

  it("an empty list asks nothing of the services", async () => {
    database([A], [A]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [] }, asAdmin);
    expect(asked()).toEqual(["SELECT professional_services", "DELETE professional_services"]);
  });
});

describe("a set equal to the stored one", () => {
  it("writes nothing: no row, no revision, no event, and answers the card", async () => {
    database([A, B, C], [C, A]);
    const card = await setProfessionalServices(
      ORG,
      ID,
      { base_revision: 4, service_ids: [A, C] },
      asAdmin,
    );
    expect(card).toBe(CARD);
    expect(asked()).toEqual(["SELECT services", "SELECT professional_services"]);
    expectNothingWritten();
  });

  it("no service on a professional linked to none writes nothing either", async () => {
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [] }, asAdmin);
    expect(asked()).toEqual(["SELECT professional_services"]);
    expectNothingWritten();
  });
});

describe("another set", () => {
  it("reads the links by the professional alone, through its organization, and never one that is not the organization's", async () => {
    database([A], []);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A] }, asAdmin);
    const read = statements()[1]!;
    expect(read.sql).toContain(
      "FROM professional_services ps JOIN professionals p ON p.id = ps.professional_id " +
        "JOIN services s ON s.id = ps.service_id",
    );
    expect(read.sql).toContain("WHERE p.organization_id = $1 AND ps.professional_id = $2");
    // The id of a service is read only when the link and the service are the organization's.
    expect(read.sql).toContain(
      "CASE WHEN ps.organization_id = p.organization_id AND s.organization_id = p.organization_id " +
        "THEN ps.service_id END AS service_id",
    );
    expect(read.sql).not.toMatch(/s\.name|is_primary|custom_/);
    expect(read.params).toEqual([ORG, ID]);
  });

  it("removes what leaves and adds what enters, and writes nothing to a link that stays", async () => {
    database([A, B, C, D], [A, B]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [D, B, C] }, asAdmin);
    const [, , remove, insert] = statements();
    expect(remove!.sql).toBe(
      "DELETE FROM professional_services ps USING professionals p " +
        "WHERE p.id = ps.professional_id AND p.organization_id = $1 AND ps.professional_id = $2 " +
        "AND (ps.organization_id <> p.organization_id " +
        "OR ps.service_id <> ALL(ARRAY[$3, $4, $5]::uuid[]))",
    );
    // The link to B is among the ones kept: the statement cannot remove it.
    expect(remove!.params).toEqual([ORG, ID, B, C, D]);

    expect(insert!.sql).toMatch(
      /^INSERT INTO professional_services \(id, organization_id, professional_id, service_id\) VALUES \(/,
    );
    // Only the two that enter, in the order of their ids; B is not written again.
    expect(insert!.params).toHaveLength(8);
    expect(insert!.params.slice(1, 4)).toEqual([ORG, ID, C]);
    expect(insert!.params.slice(5, 8)).toEqual([ORG, ID, D]);
    expect(insert!.params).not.toContain(B);
    // What a link carries is never written here: a link that stays keeps it.
    for (const { sql } of statements()) {
      expect(sql).not.toMatch(/^UPDATE/);
      expect(sql).not.toMatch(/is_primary|custom_price_amount|custom_duration_minutes/);
    }
  });

  it("only removing: no INSERT; only adding: no DELETE", async () => {
    database([A, B], [A, B]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A] }, asAdmin);
    expect(asked().slice(2)).toEqual(["DELETE professional_services"]);

    m.execute.mockClear();
    database([A, B], [A]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A, B] }, asAdmin);
    expect(asked().slice(2)).toEqual(["INSERT professional_services"]);
  });

  it("no service at all removes every link of the professional", async () => {
    database([A, B], [A, B]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [] }, asAdmin);
    const remove = statements()[1]!;
    expect(remove.sql).toBe(
      "DELETE FROM professional_services ps USING professionals p " +
        "WHERE p.id = ps.professional_id AND p.organization_id = $1 AND ps.professional_id = $2 " +
        "AND (ps.organization_id <> p.organization_id " +
        "OR ps.service_id <> ALL('{}'::uuid[]))",
    );
    expect(remove.params).toEqual([ORG, ID]);
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      after: { added: [], removed: [A, B] },
    });
  });

  it("records the services added and removed, by id, by the caller", async () => {
    database([A, B, C, D], [B, A]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [D, B, C] }, asAdmin);
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      {
        organizationId: ORG,
        entityType: "professional",
        entityId: ID,
        action: "professional.services_changed",
        after: { added: [C, D], removed: [A] },
      },
      asAdmin.author,
    );
    const recorded = JSON.stringify(m.writeAuditEvent.mock.calls);
    for (const personal of [NAME, EMAIL, PHONE]) expect(recorded).not.toContain(personal);
  });

  it("a link that is not the organization's is removed, and named nowhere", async () => {
    // The set sent is the one shown; a link that names another organization hides beside it.
    database([A], [A, null]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [A] }, asAdmin);
    expect(asked()).toEqual([
      "SELECT services",
      "SELECT professional_services",
      "DELETE professional_services",
    ]);
    expect(m.writeProfessional).toHaveBeenCalledTimes(1);
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "professional.services_changed",
      after: { added: [], removed: [] },
    });
  });

  it("no statement names the appointments or the hours", async () => {
    database([A, B], [A]);
    await setProfessionalServices(ORG, ID, { base_revision: 4, service_ids: [B] }, asAdmin);
    for (const { sql } of statements()) {
      expect(sql).not.toMatch(/appointments|schedules|calendars/);
    }
  });
});
