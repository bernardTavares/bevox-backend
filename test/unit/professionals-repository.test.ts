/**
 * Unit — the statements of the professionals repository
 * (src/modules/professionals/repository.ts): what each one sends to the
 * database, as text and parameters. The database handle is a recorder; the
 * statements run against a real Postgres in
 * test/integration/professionals-routes.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization, as a parameter;
 *  - the reads an answer is built from never read a professional's e-mail or
 *    phone; only the lock of a write does, to compare a change against;
 *  - a write sets the fields given and nothing else, and raises the revision
 *    by one; a new professional starts active at revision 1;
 *  - the hours of a whole list are one statement, and hours and services are
 *    read through the organization of the professional and of the service
 *    as well as the row's;
 *  - the business's time zone is the oldest active calendar's, or the
 *    organization's own.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  findProfessional,
  insertProfessional,
  listOrganizationHours,
  listProfessionalHours,
  listProfessionalRows,
  listProfessionalServices,
  lockProfessional,
  type ProfessionalsDbOrTx,
  readBusinessTimezone,
  writeProfessional,
} from "@/modules/professionals/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const PROFESSIONAL = "01890a5d-ac96-774b-bcce-b302099f7005";
const NAME = "Test Professional";
const EMAIL = "professional@example.com";
const PHONE = "+00 0000 0000";

const execute = vi.fn();
const db = { execute } as unknown as ProfessionalsDbOrTx;

function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const ROW = {
  id: PROFESSIONAL,
  organization_id: ORG,
  name: NAME,
  role_type: "provider",
  bio: null,
  is_bookable: true,
  can_take_handoffs: false,
  is_active: true,
  revision: 3,
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("the reads an answer is built from", () => {
  it("the list: the organization's, by name ignoring case, without the e-mail or the phone", async () => {
    execute.mockResolvedValue({ rows: [{ ...ROW, email: EMAIL, phone: PHONE }] });
    const rows = await listProfessionalRows(ORG, {}, db);
    const { sql, params } = sent();
    expect(sql).toContain("FROM professionals WHERE organization_id = $1");
    expect(sql).toContain("ORDER BY lower(name) ASC, id ASC");
    expect(sql).not.toMatch(/email|phone/);
    expect(sql).not.toContain("is_active =");
    expect(params).toEqual([ORG]);
    // Whatever the database handed back, a row never carries the contact.
    expect(rows).toEqual([ROW]);
  });

  it("the list filters the active ones, or the inactive ones, as a parameter", async () => {
    await listProfessionalRows(ORG, { active: true }, db);
    expect(sent(0).sql).toContain("WHERE organization_id = $1 AND is_active = $2");
    expect(sent(0).params).toEqual([ORG, true]);
    await listProfessionalRows(ORG, { active: false }, db);
    expect(sent(1).params).toEqual([ORG, false]);
  });

  it("one professional: by the organization and the id, without the e-mail or the phone", async () => {
    execute.mockResolvedValue({ rows: [{ ...ROW, email: EMAIL, phone: PHONE }] });
    const row = await findProfessional(ORG, PROFESSIONAL, db);
    const { sql, params } = sent();
    expect(sql).toContain("FROM professionals WHERE organization_id = $1 AND id = $2");
    expect(sql).not.toMatch(/email|phone/);
    expect(sql).not.toContain("FOR UPDATE");
    expect(params).toEqual([ORG, PROFESSIONAL]);
    expect(row).toEqual(ROW);
    execute.mockResolvedValue({ rows: [] });
    expect(await findProfessional(ORG, PROFESSIONAL, db)).toBeNull();
  });
});

describe("the writes", () => {
  it("locks a professional of the organization, with the contact a change compares against", async () => {
    execute.mockResolvedValue({ rows: [{ ...ROW, email: EMAIL, phone: null }] });
    const locked = await lockProfessional(db, ORG, PROFESSIONAL);
    const { sql, params } = sent();
    expect(sql).toContain("FROM professionals WHERE organization_id = $1 AND id = $2 FOR UPDATE");
    expect(params).toEqual([ORG, PROFESSIONAL]);
    expect(locked).toEqual({ ...ROW, email: EMAIL, phone: null });
    execute.mockResolvedValue({ rows: [] });
    expect(await lockProfessional(db, ORG, PROFESSIONAL)).toBeNull();
  });

  it("stores a new professional in the organization, active, at revision 1", async () => {
    const id = await insertProfessional(db, ORG, {
      name: NAME,
      role_type: "provider",
      is_bookable: true,
      can_take_handoffs: false,
      email: EMAIL,
      phone: null,
      bio: null,
    });
    const { sql, params } = sent();
    expect(sql).toMatch(/^INSERT INTO professionals \(id, organization_id, name, email, phone,/);
    expect(sql).toMatch(/true, 1\)$/);
    expect(params).toEqual([id, ORG, NAME, EMAIL, null, "provider", null, true, false]);
    // A UUIDv7 of the server's own, never one a caller gave.
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("writes only the fields given, raises the revision by one, in the organization", async () => {
    await writeProfessional(db, ORG, PROFESSIONAL, { name: NAME, email: null, is_active: false });
    const { sql, params } = sent();
    expect(sql).toBe(
      'UPDATE professionals SET "name" = $1, "is_active" = $2, "email" = $3, ' +
        "revision = revision + 1, updated_at = now() WHERE organization_id = $4 AND id = $5",
    );
    expect(params).toEqual([NAME, false, null, ORG, PROFESSIONAL]);
  });

  it("a write of one field touches no other column", async () => {
    await writeProfessional(db, ORG, PROFESSIONAL, { is_active: false });
    expect(sent().sql).toBe(
      'UPDATE professionals SET "is_active" = $1, revision = revision + 1, updated_at = now() ' +
        "WHERE organization_id = $2 AND id = $3",
    );
    expect(sent().sql).not.toContain("membership_id");
  });
});

describe("what hangs on a professional", () => {
  it("the hours of the whole organization are one statement, through the professional's organization too", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          professional_id: PROFESSIONAL,
          day_of_week: 1,
          start_time: "09:00:00",
          end_time: "18:00:00",
          break_start: null,
          break_end: null,
        },
      ],
    });
    const hours = await listOrganizationHours(ORG, db);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain(
      "FROM professional_schedules s JOIN professionals p ON p.id = s.professional_id",
    );
    expect(sql).toContain("WHERE s.organization_id = $1 AND p.organization_id = $2");
    expect(sql).not.toContain("s.professional_id = $");
    expect(params).toEqual([ORG, ORG]);
    expect(hours).toEqual([
      {
        professional_id: PROFESSIONAL,
        day_of_week: 1,
        start_time: "09:00:00",
        end_time: "18:00:00",
        break_start: null,
        break_end: null,
      },
    ]);
  });

  it("the hours of one professional: the same statement, with the professional", async () => {
    await listProfessionalHours(ORG, PROFESSIONAL, db);
    const { sql, params } = sent();
    expect(sql).toContain(
      "WHERE s.organization_id = $1 AND p.organization_id = $2 AND s.professional_id = $3",
    );
    expect(params).toEqual([ORG, ORG, PROFESSIONAL]);
  });

  it("the services linked: the link's and the service's organization, by name ignoring case", async () => {
    await listProfessionalServices(ORG, PROFESSIONAL, db);
    const { sql, params } = sent();
    expect(sql).toContain("FROM professional_services ps JOIN services s ON s.id = ps.service_id");
    expect(sql).toContain(
      "WHERE ps.organization_id = $1 AND ps.professional_id = $2 AND s.organization_id = $3",
    );
    expect(sql).toContain("ORDER BY lower(s.name) ASC, s.id ASC");
    expect(params).toEqual([ORG, PROFESSIONAL, ORG]);
  });

  it("the business's time zone: the oldest active calendar's, or the organization's own", async () => {
    execute.mockResolvedValue({ rows: [{ timezone: "America/Sao_Paulo" }] });
    expect(await readBusinessTimezone(ORG, db)).toBe("America/Sao_Paulo");
    const { sql, params } = sent();
    expect(sql).toContain("FROM calendars c WHERE c.organization_id = o.id AND c.is_active = true");
    expect(sql).toContain("ORDER BY c.created_at ASC, c.id ASC LIMIT 1");
    expect(sql).toContain("FROM organizations o WHERE o.id = $1");
    expect(params).toEqual([ORG]);
  });

  it("an organization that cannot be read is a server fault, never a default time zone", async () => {
    execute.mockResolvedValue({ rows: [] });
    await expect(readBusinessTimezone(ORG, db)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
