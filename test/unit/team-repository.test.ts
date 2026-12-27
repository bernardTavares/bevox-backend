/**
 * Unit — the statements of the team repository (src/modules/team/repository.ts):
 * what each one sends to the database, as text and parameters, and what it
 * makes of the rows that come back. The database handle is a recorder; the
 * statements run against a real Postgres in
 * test/integration/team-readers.test.ts.
 *
 * What matters here:
 *  - every read of a membership is scoped by its organization;
 *  - a login is found by its person's `clerk_user_id`, and its author id is
 *    the membership's id;
 *  - the login guard's read brings the profile's role and modules in the same
 *    statement, as they are stored: nothing in them is checked there;
 *  - a partner's person's stored access is read in one statement, scoped by
 *    the person, its partner and its organization, and a stored access that
 *    cannot be read is a server error;
 *  - the identity provider updates a person and creates nothing; a deleted
 *    login disables memberships and deletes nothing;
 *  - an embed grant finds or creates a person by e-mail and a membership,
 *    leaving one already there as it is.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_PROFILE_IDS } from "@/modules/team/platform-profiles.js";
import {
  disablePersonByClerkUser,
  findLocalUser,
  findMembershipByClerkUser,
  findMembershipById,
  findMembershipWithProfileByClerkUser,
  findOrCreateMembership,
  findOrCreatePersonByEmail,
  findPartnerPersonAccess,
  findPersonByClerkUser,
  listMemberships,
  readStoredAccess,
  type TeamDbOrTx,
  updatePersonFromClerk,
  updatePersonLanguage,
} from "@/modules/team/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f3000";
const MEMBERSHIP_ID = "01890a5d-ac96-774b-bcce-b302099f3001";
const PERSON = "01890a5d-ac96-774b-bcce-b302099f3002";
const PARTNER = "01890a5d-ac96-774b-bcce-b302099f3003";
const PARTNER_PERSON = "01890a5d-ac96-774b-bcce-b302099f3004";
const CLERK = "user_test_example";
const NOW = new Date("2026-03-01T12:00:00.000Z");

const execute = vi.fn();
const db = {
  execute,
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
};
const handle = db as unknown as TeamDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

function membershipRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    membership_id: MEMBERSHIP_ID,
    person_id: PERSON,
    organization_id: ORG,
    role: "admin",
    status: "active",
    profile_id: PLATFORM_PROFILE_IDS.admin,
    adjustments: {},
    name: "Test Person",
    email: "person@example.com",
    ...over,
  };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("findMembershipByClerkUser", () => {
  it("joins the person by its login and scopes the membership by the organization", async () => {
    execute.mockResolvedValue({ rows: [membershipRow()] });

    const row = await findMembershipByClerkUser(ORG, CLERK, handle);

    const { sql, params } = sent();
    expect(sql).toMatch(/FROM people p JOIN memberships m ON m.person_id = p.id/);
    expect(sql).toMatch(/WHERE p.clerk_user_id = \$1 AND m.organization_id = \$2/);
    expect(params).toEqual([CLERK, ORG]);
    expect(row).toEqual(membershipRow());
  });

  it("is null when the login has no membership there", async () => {
    expect(await findMembershipByClerkUser(ORG, CLERK, handle)).toBeNull();
  });
});

describe("findMembershipWithProfileByClerkUser", () => {
  const stored = {
    profile_role: "admin",
    profile_modules: [{ module: "faq", hidden: ["faq.import"] }],
  };

  it("reads the membership and its profile in one statement, scoped by login and organization", async () => {
    execute.mockResolvedValue({ rows: [membershipRow(stored)] });

    const row = await findMembershipWithProfileByClerkUser(ORG, CLERK, handle);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /ap.role AS profile_role, ap.modules AS profile_modules FROM people p JOIN memberships m ON m.person_id = p.id JOIN access_profiles ap ON ap.id = m.profile_id/,
    );
    expect(sql).toMatch(/WHERE p.clerk_user_id = \$1 AND m.organization_id = \$2/);
    expect(params).toEqual([CLERK, ORG]);
    expect(row).toEqual(membershipRow(stored));
  });

  it("gives back a stored access that cannot be read as it is, without an error", async () => {
    const unreadable = {
      profile_role: "not_a_role",
      profile_modules: { faq: true },
      adjustments: { unknown_key: true },
    };
    execute.mockResolvedValue({ rows: [membershipRow(unreadable)] });
    expect(await findMembershipWithProfileByClerkUser(ORG, CLERK, handle)).toMatchObject(
      unreadable,
    );
  });

  it("is null when the login has no membership there", async () => {
    expect(await findMembershipWithProfileByClerkUser(ORG, CLERK, handle)).toBeNull();
  });
});

describe("readStoredAccess", () => {
  const stored = {
    profile_role: "operator",
    profile_modules: [{ module: "faq", hidden: ["faq.import"] }],
    adjustments: { remove_modules: ["faq"] },
  };

  it("gives the profile and the adjustments of a stored access", () => {
    expect(readStoredAccess(stored)).toEqual({
      profile: { role: "operator", modules: [{ module: "faq", hidden: ["faq.import"] }] },
      adjustments: { remove_modules: ["faq"] },
    });
  });

  it("leaves out a stored module the catalog does not know", () => {
    const access = readStoredAccess({
      ...stored,
      profile_modules: [{ module: "agenda", hidden: [] }, ...stored.profile_modules],
    });
    expect(access.profile.modules).toEqual([{ module: "faq", hidden: ["faq.import"] }]);
  });

  it.each([
    ["adjustments that do not pass their schema", { adjustments: { unknown_key: true } }],
    ["adjustments naming an unknown module", { adjustments: { add_modules: ["agenda"] } }],
    ["no adjustments", { adjustments: null }],
    ["modules that are not a list", { profile_modules: { faq: true } }],
    ["a profile role that is not a role", { profile_role: "member" }],
  ])("%s: a server error", (_label, over) => {
    expect(() => readStoredAccess({ ...stored, ...over })).toThrowError(
      expect.objectContaining({ code: "INTERNAL" }) as Error,
    );
  });
});

describe("findMembershipById", () => {
  it("reads one membership by id, scoped by the organization, with its person's name and e-mail", async () => {
    execute.mockResolvedValue({ rows: [membershipRow({ email: null })] });

    const row = await findMembershipById(ORG, MEMBERSHIP_ID, handle);

    const { sql, params } = sent();
    expect(sql).toMatch(/FROM memberships m JOIN people p ON p.id = m.person_id/);
    expect(sql).toMatch(/WHERE m.id = \$1 AND m.organization_id = \$2/);
    expect(params).toEqual([MEMBERSHIP_ID, ORG]);
    expect(row).toMatchObject({ membership_id: MEMBERSHIP_ID, email: null, name: "Test Person" });
  });

  it("is null for another organization's or an unknown membership", async () => {
    expect(await findMembershipById(ORG, MEMBERSHIP_ID, handle)).toBeNull();
  });
});

describe("findPersonByClerkUser", () => {
  it("reads the person by its login", async () => {
    const person = {
      id: PERSON,
      name: "Test Person",
      email: null,
      phone: null,
      clerk_user_id: CLERK,
    };
    execute.mockResolvedValue({ rows: [person] });

    expect(await findPersonByClerkUser(CLERK, handle)).toEqual(person);
    const { sql, params } = sent();
    expect(sql).toMatch(/FROM people WHERE clerk_user_id = \$1/);
    expect(params).toEqual([CLERK]);
  });
});

describe("listMemberships", () => {
  it("lists the organization's memberships, the oldest first", async () => {
    execute.mockResolvedValue({
      rows: [membershipRow(), membershipRow({ membership_id: PERSON, role: "operator" })],
    });

    const rows = await listMemberships(ORG, handle);

    const { sql, params } = sent();
    expect(sql).toMatch(/WHERE m.organization_id = \$1 ORDER BY m.created_at ASC, m.id ASC$/);
    expect(params).toEqual([ORG]);
    expect(rows.map((r) => r.role)).toEqual(["admin", "operator"]);
  });
});

describe("findLocalUser", () => {
  it("is the membership in the request's shape: the membership's id as the login's id", async () => {
    execute.mockResolvedValue({ rows: [membershipRow({ role: "operator" })] });

    expect(await findLocalUser(ORG, CLERK, handle)).toEqual({
      id: MEMBERSHIP_ID,
      organization_id: ORG,
      role: "operator",
      email: "person@example.com",
      name: "Test Person",
    });
    expect(sent().params).toEqual([CLERK, ORG]);
  });

  it("is null without a membership in the organization", async () => {
    expect(await findLocalUser(ORG, CLERK, handle)).toBeNull();
  });
});

describe("findPartnerPersonAccess", () => {
  function accessRow(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      membership_id: MEMBERSHIP_ID,
      status: "active",
      adjustments: {},
      profile_role: "operator",
      profile_modules: [
        { module: "diagnostic", hidden: [] },
        { module: "faq", hidden: ["faq.import"] },
      ],
      ...over,
    };
  }

  it("reads the row, its membership and its profile in one statement, scoped by person, partner and organization", async () => {
    execute.mockResolvedValue({ rows: [accessRow()] });

    const access = await findPartnerPersonAccess(ORG, PARTNER_PERSON, PARTNER, handle);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /FROM partner_people pp JOIN memberships m ON m.id = pp.membership_id AND m.organization_id = pp.organization_id JOIN access_profiles ap ON ap.id = m.profile_id/,
    );
    expect(sql).toMatch(/WHERE pp.id = \$1 AND pp.partner_id = \$2 AND pp.organization_id = \$3/);
    expect(params).toEqual([PARTNER_PERSON, PARTNER, ORG]);
    expect(access).toEqual({
      membership_id: MEMBERSHIP_ID,
      status: "active",
      profile: {
        role: "operator",
        modules: [
          { module: "diagnostic", hidden: [] },
          { module: "faq", hidden: ["faq.import"] },
        ],
      },
      adjustments: {},
    });
  });

  it("is null without the row or its membership", async () => {
    expect(await findPartnerPersonAccess(ORG, PARTNER_PERSON, PARTNER, handle)).toBeNull();
  });

  it("leaves out a stored module the catalog does not know", async () => {
    execute.mockResolvedValue({
      rows: [accessRow({ profile_modules: [{ module: "agenda", hidden: [] }] })],
    });
    const access = await findPartnerPersonAccess(ORG, PARTNER_PERSON, PARTNER, handle);
    expect(access?.profile.modules).toEqual([]);
  });

  it("keeps the stored adjustments", async () => {
    execute.mockResolvedValue({
      rows: [accessRow({ adjustments: { remove_modules: ["faq"] }, status: "disabled" })],
    });
    const access = await findPartnerPersonAccess(ORG, PARTNER_PERSON, PARTNER, handle);
    expect(access).toMatchObject({ status: "disabled", adjustments: { remove_modules: ["faq"] } });
  });

  it.each([
    ["adjustments that do not pass their schema", { adjustments: { unknown_key: true } }],
    ["modules that are not a list", { profile_modules: { faq: true } }],
    ["a profile role that is not a role", { profile_role: "member" }],
  ])("a stored access with %s is a server error", async (_label, over) => {
    execute.mockResolvedValue({ rows: [accessRow(over)] });
    await expect(
      findPartnerPersonAccess(ORG, PARTNER_PERSON, PARTNER, handle),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("updatePersonFromClerk", () => {
  it("updates the person of the login, keeping what is not given, and creates nothing", async () => {
    execute.mockResolvedValue({ rows: [{ email_taken: false }] });

    const outcome = await updatePersonFromClerk(
      { clerkUserId: CLERK, name: "New Name", email: null },
      handle,
    );

    expect(outcome).toBe("updated");
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(/^WITH target AS \(/);
    expect(sql).toMatch(/UPDATE people p SET name = COALESCE\(\$\d+::text, p.name\)/);
    expect(sql).not.toMatch(/INSERT/);
    expect(params).toEqual(expect.arrayContaining([CLERK, "New Name", null]));
  });

  it("says when no person has the login", async () => {
    expect(
      await updatePersonFromClerk(
        { clerkUserId: CLERK, name: "N", email: "a@example.com" },
        handle,
      ),
    ).toBe("no_person");
  });

  it("says when the e-mail is another person's (the stored one is kept)", async () => {
    execute.mockResolvedValue({ rows: [{ email_taken: true }] });
    expect(
      await updatePersonFromClerk(
        { clerkUserId: CLERK, name: null, email: "a@example.com" },
        handle,
      ),
    ).toBe("email_taken");
    expect(sent().sql).toMatch(/lower\(o.email\) = lower\(\$\d+::text\) AND o.id <> people.id/);
  });
});

describe("disablePersonByClerkUser", () => {
  it("disables every active membership, by system, and clears the login; deletes nothing", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: PERSON }] })
      .mockResolvedValueOnce({ rows: [{ id: MEMBERSHIP_ID }, { id: PERSON }] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await disablePersonByClerkUser(CLERK, db as never);

    expect(result).toEqual({ person: true, disabled: 2 });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(sent(0).sql).toMatch(/SELECT id FROM people WHERE clerk_user_id = \$1 FOR UPDATE/);
    const disable = sent(1);
    expect(disable.sql).toMatch(/^UPDATE memberships SET status = 'disabled'/);
    expect(disable.sql).toContain("status_changed_by_type = 'system'");
    expect(disable.sql).toContain("status_changed_by_id = NULL");
    // A status change is a write: the revision goes up.
    expect(disable.sql).toContain("revision = revision + 1");
    // Only an active membership: an invitation not accepted yet is left alone.
    expect(disable.sql).toMatch(/WHERE person_id = \$1 AND status = 'active'/);
    expect(disable.params).toEqual([PERSON]);
    expect(sent(2).sql).toMatch(/^UPDATE people SET clerk_user_id = NULL/);
    for (let call = 0; call < 3; call++) expect(sent(call).sql).not.toMatch(/DELETE/);
  });

  it("does nothing more when no person has the login", async () => {
    expect(await disablePersonByClerkUser(CLERK, db as never)).toEqual({
      person: false,
      disabled: 0,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("findOrCreatePersonByEmail", () => {
  it("without an e-mail, always a new person of its own", async () => {
    const id = await findOrCreatePersonByEmail(handle, {
      id: PERSON,
      name: "Test Person",
      email: null,
      createdAt: NOW,
    });
    expect(id).toBe(PERSON);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(/^INSERT INTO people \(id, name, created_at, updated_at\)/);
    expect(sql).not.toMatch(/ON CONFLICT/);
    expect(params).toEqual([PERSON, "Test Person", NOW.toISOString(), NOW.toISOString()]);
  });

  it("with an e-mail nobody has, a new person", async () => {
    execute.mockResolvedValue({ rows: [{ id: PERSON }] });
    const id = await findOrCreatePersonByEmail(handle, {
      id: PERSON,
      name: "Test Person",
      email: "person@example.com",
      createdAt: NOW,
    });
    expect(id).toBe(PERSON);
    expect(sent().sql).toMatch(
      /ON CONFLICT \(\(lower\(email\)\)\) WHERE email IS NOT NULL DO NOTHING RETURNING id$/,
    );
  });

  it("with an e-mail a person has (ignoring case), that person", async () => {
    const existing = "01890a5d-ac96-774b-bcce-b302099f30ff";
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: existing }] });
    const id = await findOrCreatePersonByEmail(handle, {
      id: PERSON,
      name: "Test Person",
      email: "Person@Example.com",
      createdAt: NOW,
    });
    expect(id).toBe(existing);
    const { sql, params } = sent(1);
    expect(sql).toMatch(/SELECT id FROM people WHERE lower\(email\) = lower\(\$1\)/);
    expect(params).toEqual(["Person@Example.com"]);
  });
});

describe("findOrCreateMembership", () => {
  const input = {
    id: MEMBERSHIP_ID,
    personId: PERSON,
    organizationId: ORG,
    role: "operator",
    author: { type: "partner", id: PARTNER },
    createdAt: NOW,
  } as const;

  it("creates an active membership with the platform profile of the role, changed by the author", async () => {
    execute.mockResolvedValue({ rows: [{ id: MEMBERSHIP_ID }] });

    expect(await findOrCreateMembership(handle, input)).toEqual({
      id: MEMBERSHIP_ID,
      created: true,
    });
    const { sql, params } = sent();
    expect(sql).toMatch(/^INSERT INTO memberships/);
    expect(sql).toContain("'active'::user_status");
    expect(sql).toMatch(/ON CONFLICT \(person_id, organization_id\) DO NOTHING RETURNING id$/);
    expect(params).toEqual(
      expect.arrayContaining([
        MEMBERSHIP_ID,
        PERSON,
        ORG,
        PLATFORM_PROFILE_IDS.reception,
        "operator",
        "partner",
        PARTNER,
      ]),
    );
  });

  it("leaves a membership already there as it is: no update, its id", async () => {
    const existing = "01890a5d-ac96-774b-bcce-b302099f30ee";
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: existing }] });

    expect(await findOrCreateMembership(handle, input)).toEqual({ id: existing, created: false });
    expect(execute).toHaveBeenCalledTimes(2);
    const { sql, params } = sent(1);
    expect(sql).toMatch(
      /^SELECT id FROM memberships WHERE person_id = \$1 AND organization_id = \$2/,
    );
    expect(params).toEqual([PERSON, ORG]);
    for (let call = 0; call < 2; call++) expect(sent(call).sql).not.toMatch(/^UPDATE/);
  });
});

describe("updatePersonLanguage", () => {
  it.each(["pt-BR", null])(
    "sets %j on that person only, and returns the person",
    async (language) => {
      const row = { id: PERSON, name: "Test Person", email: null, language };
      execute.mockResolvedValue({ rows: [row] });

      expect(await updatePersonLanguage(PERSON, language, handle)).toEqual(row);

      const { sql, params } = sent();
      expect(sql).toMatch(
        /^UPDATE people SET language = \$1, updated_at = now\(\) WHERE id = \$2 RETURNING id, name, email, language$/,
      );
      expect(params).toEqual([language, PERSON]);
    },
  );

  it("is null when there is no such person", async () => {
    expect(await updatePersonLanguage(PERSON, "en", handle)).toBeNull();
  });
});
