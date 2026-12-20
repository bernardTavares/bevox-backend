/**
 * Unit — the statements of the profiles repository
 * (src/modules/team/profiles.repository.ts) and of the link and the staff's
 * search in the members repository (src/modules/team/members.repository.ts):
 * what each one sends to the database, as text and parameters. The database
 * handle is a recorder; the statements run against a real Postgres in
 * test/integration/team-profiles-agenda.test.ts.
 *
 * What matters here:
 *  - an organization reads the platform's profiles and its own, never
 *    another organization's, and changes only its own;
 *  - the memberships that follow a profile are locked by id, scoped by the
 *    organization; their recomputed roles are written one statement per role,
 *    each membership's revision up by one;
 *  - a name is compared ignoring case;
 *  - the professional of a link is the organization's, locked;
 *  - the professionals' list is the organization's, by name, with the
 *    membership each is linked to, filtered to the unlinked ones on demand,
 *    and never reads a professional's e-mail or phone;
 *  - the staff's search is an exact e-mail (ignoring case) or an id, never a
 *    partial match.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  findPersonForStaff,
  listPersonMemberships,
  listTeamProfessionals,
  lockLinkedProfessional,
  lockProfessional,
  resolveProfile,
  setProfessionalMembership,
} from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import {
  countProfileMemberships,
  deleteProfile,
  findProfile,
  insertProfile,
  listProfiles,
  lockProfile,
  lockProfileMemberships,
  profileNameTaken,
  setMembershipRoles,
  updateProfile,
} from "@/modules/team/profiles.repository.js";
import type { TeamDbOrTx } from "@/modules/team/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const PROFILE = "01890a5d-ac96-774b-bcce-b302099f7001";
const M1 = "01890a5d-ac96-774b-bcce-b302099f7002";
const M2 = "01890a5d-ac96-774b-bcce-b302099f7003";
const M3 = "01890a5d-ac96-774b-bcce-b302099f7004";
const PROFESSIONAL = "01890a5d-ac96-774b-bcce-b302099f7005";
const PERSON = "01890a5d-ac96-774b-bcce-b302099f7006";

const execute = vi.fn();
const db = { execute } as unknown as TeamDbOrTx;

function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const PROFILE_ROW = {
  id: PROFILE,
  organization_id: ORG,
  key: null,
  name: "Front desk",
  role: "operator",
  modules: [{ module: "faq", hidden: [] }],
  revision: 2,
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("profiles", () => {
  it("listProfiles: the platform's and the organization's, with the organization's count", async () => {
    execute.mockResolvedValue({ rows: [{ ...PROFILE_ROW, membership_count: 3 }] });
    const rows = await listProfiles(ORG, db);
    expect(rows).toEqual([{ ...PROFILE_ROW, membership_count: 3 }]);
    const { sql, params } = sent();
    expect(sql).toContain("WHERE ap.organization_id IS NULL OR ap.organization_id = $");
    expect(sql).toContain("m.profile_id = ap.id AND m.organization_id = $");
    expect(params).toEqual([ORG, ORG]);
  });

  it("a stored profile the catalog cannot read is a server fault; unknown modules are left out", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          ...PROFILE_ROW,
          modules: [
            { module: "gone", hidden: [] },
            { module: "faq", hidden: [] },
          ],
        },
      ],
    });
    expect((await findProfile(db, ORG, PROFILE))!.modules).toEqual([{ module: "faq", hidden: [] }]);
    execute.mockResolvedValue({ rows: [{ ...PROFILE_ROW, role: "boss" }] });
    await expect(findProfile(db, ORG, PROFILE)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("findProfile reads the platform's or the organization's; lockProfile only the organization's, FOR UPDATE", async () => {
    await findProfile(db, ORG, PROFILE);
    expect(sent(0).sql).toContain("AND (ap.organization_id IS NULL OR ap.organization_id = $");
    expect(sent(0).sql).not.toContain("FOR UPDATE");
    await lockProfile(db, ORG, PROFILE);
    expect(sent(1).sql).toMatch(/WHERE ap.id = \$1 AND ap.organization_id = \$2 FOR UPDATE$/);
    // Not a UUID: nothing is asked.
    expect(await findProfile(db, ORG, "nope")).toBeNull();
    expect(await lockProfile(db, ORG, "nope")).toBeNull();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("lockProfileMemberships: the organization's followers, by id, FOR UPDATE", async () => {
    execute.mockResolvedValue({
      rows: [{ id: M1, role: "owner", status: "active", adjustments: {} }],
    });
    expect(await lockProfileMemberships(db, ORG, PROFILE)).toEqual([
      { membership_id: M1, role: "owner", status: "active", adjustments: {} },
    ]);
    expect(sent().sql).toMatch(
      /WHERE profile_id = \$1 AND organization_id = \$2 ORDER BY id FOR UPDATE$/,
    );
  });

  it("profileNameTaken: ignoring case, in the organization, but the profile itself", async () => {
    await profileNameTaken(db, ORG, "Front Desk");
    expect(sent(0).sql).toContain("AND lower(name) = lower($2)");
    expect(sent(0).sql).not.toContain("id <>");
    await profileNameTaken(db, ORG, "Front Desk", PROFILE);
    expect(sent(1).sql).toContain("AND id <> $3");
    expect(sent(1).params).toEqual([ORG, "Front Desk", PROFILE]);
  });

  it("insertProfile, updateProfile and deleteProfile write only the organization's own", async () => {
    const fields = { name: "Desk", role: "operator" as const, modules: [] };
    await insertProfile(db, { id: PROFILE, organizationId: ORG, ...fields });
    expect(sent(0).sql).toContain("VALUES ($1, $2, NULL, $3, $4::user_role, $5::jsonb)");
    await updateProfile(db, ORG, PROFILE, fields);
    expect(sent(1).sql).toContain("revision = revision + 1");
    expect(sent(1).sql).toMatch(/WHERE id = \$\d+ AND organization_id = \$\d+$/);
    await deleteProfile(db, ORG, PROFILE);
    expect(sent(2).sql).toBe("DELETE FROM access_profiles WHERE id = $1 AND organization_id = $2");
  });

  it("countProfileMemberships counts every membership that follows it", async () => {
    execute.mockResolvedValue({ rows: [{ total: 2 }] });
    expect(await countProfileMemberships(db, PROFILE)).toBe(2);
    expect(sent().sql).toContain("FROM memberships WHERE profile_id = $1");
  });

  it("setMembershipRoles: one statement per role, scoped, each revision up by one", async () => {
    await setMembershipRoles(db, ORG, [
      { membershipId: M1, role: "admin" },
      { membershipId: M2, role: "operator" },
      { membershipId: M3, role: "admin" },
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
    const first = sent(0);
    expect(first.sql).toContain("SET role = $1::user_role, revision = revision + 1");
    expect(first.sql).toContain("WHERE organization_id = $2 AND id = ANY(ARRAY[$3, $4]::uuid[])");
    expect(first.params).toEqual(["admin", ORG, M1, M3]);
    expect(sent(1).params).toEqual(["operator", ORG, M2]);
    await setMembershipRoles(db, ORG, []);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("resolveProfile holds the profile FOR SHARE only when asked", async () => {
    const platform = PLATFORM_PROFILES[0]!;
    await resolveProfile(db, ORG, platform.key);
    expect(sent(0).sql).not.toContain("FOR SHARE");
    await resolveProfile(db, ORG, PROFILE, "share");
    expect(sent(1).sql).toMatch(/LIMIT 1 FOR SHARE$/);
  });
});

describe("the link to a professional", () => {
  it("lockProfessional: the organization's, FOR UPDATE; not a UUID asks nothing", async () => {
    execute.mockResolvedValue({ rows: [{ id: PROFESSIONAL, membership_id: M1 }] });
    expect(await lockProfessional(db, ORG, PROFESSIONAL)).toEqual({
      id: PROFESSIONAL,
      membership_id: M1,
    });
    expect(sent().sql).toMatch(/WHERE id = \$1 AND organization_id = \$2 FOR UPDATE$/);
    expect(await lockProfessional(db, ORG, "nope")).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("lockLinkedProfessional and setProfessionalMembership are scoped by the organization", async () => {
    await lockLinkedProfessional(db, ORG, M1);
    expect(sent(0).sql).toMatch(/WHERE membership_id = \$1 AND organization_id = \$2 FOR UPDATE$/);
    await setProfessionalMembership(db, ORG, PROFESSIONAL, null);
    expect(sent(1).sql).toContain("SET membership_id = $1, updated_at = now()");
    expect(sent(1).params).toEqual([null, PROFESSIONAL, ORG]);
  });
});

describe("the professionals' list", () => {
  it("the organization's, by name, with the link; no e-mail and no phone", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          id: PROFESSIONAL,
          name: "Test Doctor",
          role_type: "provider",
          is_active: true,
          is_bookable: false,
          membership_id: M1,
        },
        {
          id: M2,
          name: "Test Nurse",
          role_type: "operator",
          is_active: false,
          is_bookable: true,
          membership_id: null,
        },
      ],
    });
    expect(await listTeamProfessionals(ORG, {}, db)).toEqual([
      {
        id: PROFESSIONAL,
        name: "Test Doctor",
        role_type: "provider",
        is_active: true,
        is_bookable: false,
        membership_id: M1,
      },
      {
        id: M2,
        name: "Test Nurse",
        role_type: "operator",
        is_active: false,
        is_bookable: true,
        membership_id: null,
      },
    ]);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id, name, role_type, is_active, is_bookable, membership_id FROM professionals " +
        "WHERE organization_id = $1 ORDER BY lower(name) ASC, id ASC",
    );
    expect(sql).not.toMatch(/email|phone/);
    expect(params).toEqual([ORG]);
  });

  it("only the unlinked ones, when asked", async () => {
    await listTeamProfessionals(ORG, { unlinkedOnly: true }, db);
    expect(sent().sql).toContain(
      "WHERE organization_id = $1 AND membership_id IS NULL ORDER BY lower(name) ASC, id ASC",
    );
    await listTeamProfessionals(ORG, { unlinkedOnly: false }, db);
    expect(sent(1).sql).not.toContain("IS NULL");
  });
});

describe("the staff's search", () => {
  it("by e-mail: exact, ignoring case, never a pattern", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          id: PERSON,
          name: "Test Person",
          email: "p@example.com",
          phone: null,
          login_linked: false,
        },
      ],
    });
    const person = await findPersonForStaff({ email: "P@example.com" }, db);
    expect(person).toEqual({
      id: PERSON,
      name: "Test Person",
      email: "p@example.com",
      phone: null,
      login_linked: false,
    });
    const { sql, params } = sent();
    expect(sql).toContain("WHERE lower(email) = lower($1)");
    expect(sql).not.toMatch(/LIKE/i);
    expect(params).toEqual(["P@example.com"]);
  });

  it("by id; not a UUID asks nothing", async () => {
    await findPersonForStaff({ personId: PERSON }, db);
    expect(sent().sql).toContain("WHERE id = $1");
    expect(await findPersonForStaff({ personId: "nope" }, db)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("listPersonMemberships: every organization's, with its name and the profile", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          organization_id: ORG,
          organization_name: "Example A",
          membership_id: M1,
          role: "operator",
          status: "active",
          business_function: null,
          adjustments: {},
          profile_id: PROFILE,
          profile_key: null,
          profile_name: "Front desk",
          profile_role: "operator",
          profile_modules: [],
        },
      ],
    });
    const rows = await listPersonMemberships(PERSON, db);
    expect(rows[0]).toMatchObject({
      organization_name: "Example A",
      profile: { id: PROFILE, key: null, name: "Front desk" },
    });
    const { sql, params } = sent();
    expect(sql).toContain("JOIN organizations o ON o.id = m.organization_id");
    expect(sql).toContain("WHERE m.person_id = $1");
    expect(params).toEqual([PERSON]);
  });
});
