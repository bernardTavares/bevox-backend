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
 *  - the identity provider updates a person and creates nothing, and never
 *    a person whose account was deleted;
 *  - an embed grant finds or creates a person by e-mail and a membership,
 *    leaving one already there as it is; the person found is held, so that a
 *    deletion running at the same time is waited for and seen;
 *  - a deleted account: its memberships are never a login's, the read of a
 *    login's person gives it in a shape of its own (its id and where its
 *    deletion stands), and the three statements of a deletion (the lock, the
 *    erasure, the provider's confirmation) carry no name, e-mail or phone
 *    out.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_PROFILE_IDS } from "@/modules/team/platform-profiles.js";
import {
  ACCOUNT_DELETED_PERSON_NAME,
  confirmProviderDeletion,
  erasePerson,
  findLocalUser,
  findLoginPersonByClerkUser,
  findMembershipByClerkUser,
  findMembershipById,
  findMembershipWithProfileByClerkUser,
  findOrCreateMembership,
  findOrCreatePersonByEmail,
  findPartnerPersonAccess,
  findPersonByClerkUser,
  isDeletedLoginPerson,
  listMemberships,
  lockLoginPerson,
  lockPersonForDeletion,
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

  it("never reads the membership of a person whose account was deleted", async () => {
    await findMembershipByClerkUser(ORG, CLERK, handle);
    expect(sent().sql).toMatch(/AND m.organization_id = \$2 AND p.deleted_at IS NULL LIMIT 1$/);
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

  it("never reads the membership of a person whose account was deleted", async () => {
    await findMembershipWithProfileByClerkUser(ORG, CLERK, handle);
    expect(sent().sql).toMatch(/AND m.organization_id = \$2 AND p.deleted_at IS NULL LIMIT 1$/);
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
      profile_modules: [{ module: "billing", hidden: [] }, ...stored.profile_modules],
    });
    expect(access.profile.modules).toEqual([{ module: "faq", hidden: ["faq.import"] }]);
  });

  it.each([
    ["adjustments that do not pass their schema", { adjustments: { unknown_key: true } }],
    ["adjustments naming an unknown module", { adjustments: { add_modules: ["billing"] } }],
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
      rows: [accessRow({ profile_modules: [{ module: "billing", hidden: [] }] })],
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

describe("updatePersonFromClerk, a deleted account", () => {
  it("writes nothing to it, and says so", async () => {
    execute.mockResolvedValue({ rows: [{ email_taken: null, account_deleted: true }] });
    expect(
      await updatePersonFromClerk(
        { clerkUserId: CLERK, name: "New Name", email: "a@example.com" },
        handle,
      ),
    ).toBe("account_deleted");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("the update itself leaves a deleted row out, so one deleted meanwhile is not written", async () => {
    await updatePersonFromClerk({ clerkUserId: CLERK, name: "N", email: null }, handle);
    const { sql } = sent();
    // On the row as it is when the update reaches it, not as it was read.
    expect(sql).toMatch(/FROM target t WHERE p.id = t.id AND p.deleted_at IS NULL RETURNING/);
    // A login with a person that was not updated is a deleted account.
    expect(sql).toMatch(/FROM target t WHERE NOT EXISTS \(SELECT 1 FROM updated\)/);
  });
});

describe("findLoginPersonByClerkUser and lockLoginPerson", () => {
  const stored = { id: PERSON, name: "Test Person", email: "person@example.com", language: "en" };

  it("the person of a login, as it always was when its account is not deleted", async () => {
    execute.mockResolvedValue({
      rows: [{ ...stored, deleted_at: null, provider_deleted_at: null }],
    });

    expect(await findLoginPersonByClerkUser(CLERK, handle)).toEqual(stored);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT id, name, email, language, deleted_at, provider_deleted_at FROM people WHERE clerk_user_id = \$1 LIMIT 1$/,
    );
    expect(params).toEqual([CLERK]);
  });

  it.each([
    ["its login still to be deleted", { deleted_at: NOW, provider_deleted_at: null }, "pending"],
    ["its login gone", { deleted_at: NOW, provider_deleted_at: NOW }, "deleted"],
  ] as const)(
    "a deleted account, %s: its id and where the deletion stands, nothing of what it was",
    async (_name, columns, deletion) => {
      execute.mockResolvedValue({
        rows: [{ ...stored, name: ACCOUNT_DELETED_PERSON_NAME, email: null, ...columns }],
      });
      const found = await findLoginPersonByClerkUser(CLERK, handle);
      expect(found).toEqual({ id: PERSON, deletion });
      expect(found !== null && isDeletedLoginPerson(found)).toBe(true);
    },
  );

  it("a person that is not deleted is never taken for a deleted one", async () => {
    execute.mockResolvedValue({
      rows: [{ ...stored, deleted_at: null, provider_deleted_at: null }],
    });
    const found = await findLoginPersonByClerkUser(CLERK, handle);
    expect(found !== null && isDeletedLoginPerson(found)).toBe(false);
  });

  it("a row that does not say whether it is deleted is not read as a person", async () => {
    execute.mockResolvedValue({ rows: [stored] });
    await expect(findLoginPersonByClerkUser(CLERK, handle)).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });

  it("the lock reads the same, by the person's id, for update", async () => {
    execute.mockResolvedValue({
      rows: [{ ...stored, deleted_at: NOW, provider_deleted_at: null }],
    });
    expect(await lockLoginPerson(handle, PERSON)).toEqual({ id: PERSON, deletion: "pending" });
    const { sql, params } = sent();
    expect(sql).toMatch(/FROM people WHERE id = \$1 FOR UPDATE$/);
    expect(params).toEqual([PERSON]);

    execute.mockResolvedValue({
      rows: [{ ...stored, deleted_at: null, provider_deleted_at: null }],
    });
    expect(await lockLoginPerson(handle, PERSON)).toEqual(stored);
  });
});

describe("lockPersonForDeletion", () => {
  const row = { id: PERSON, has_login: true, deleted_at: null, provider_deleted_at: null };

  it.each([
    ["its id", { personId: PERSON }, /WHERE id = \$1 FOR UPDATE$/, PERSON],
    ["its login", { clerkUserId: CLERK }, /WHERE clerk_user_id = \$1 FOR UPDATE$/, CLERK],
  ] as const)("locks the person's row by %s", async (_name, target, where, param) => {
    execute.mockResolvedValue({ rows: [row] });

    expect(await lockPersonForDeletion(handle, target)).toEqual({
      id: PERSON,
      has_login: true,
      deletion: null,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // Neither the name, the e-mail nor the phone leaves the database.
    expect(sql).toMatch(
      /^SELECT id, \(clerk_user_id IS NOT NULL\) AS has_login, deleted_at, provider_deleted_at FROM people/,
    );
    expect(sql).toMatch(where);
    expect(params).toEqual([param]);
  });

  it("says where a deletion already made stands", async () => {
    execute.mockResolvedValue({ rows: [{ ...row, deleted_at: NOW }] });
    expect(await lockPersonForDeletion(handle, { personId: PERSON })).toMatchObject({
      deletion: "pending",
    });
    execute.mockResolvedValue({ rows: [{ ...row, deleted_at: NOW, provider_deleted_at: NOW }] });
    expect(await lockPersonForDeletion(handle, { personId: PERSON })).toMatchObject({
      deletion: "deleted",
    });
  });

  it("is null for no person, and an id that is not a UUID asks nothing", async () => {
    expect(await lockPersonForDeletion(handle, { clerkUserId: CLERK })).toBeNull();
    execute.mockClear();
    expect(await lockPersonForDeletion(handle, { personId: "not-a-uuid" })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("erasePerson", () => {
  it.each([false, true])(
    "erases the name, e-mail, phone and language and marks the deletion (confirmed: %s)",
    async (providerConfirmed) => {
      execute.mockResolvedValue({ rows: [{ id: PERSON }] });

      expect(
        await erasePerson(handle, { personId: PERSON, origin: "self", providerConfirmed }),
      ).toBe(true);

      expect(execute).toHaveBeenCalledTimes(1);
      const { sql, params } = sent();
      expect(sql).toMatch(
        /^UPDATE people SET name = \$1, email = NULL, phone = NULL, language = NULL,/,
      );
      expect(sql).toContain("deleted_at = now()");
      expect(sql).toMatch(
        /provider_deleted_at = CASE WHEN \$\d+::boolean THEN now\(\) ELSE NULL END/,
      );
      // The login's id is not touched: it keeps the login from being linked
      // or made a person again.
      expect(sql).not.toContain("clerk_user_id");
      // Only once: a person already deleted is left as it is.
      expect(sql).toMatch(/WHERE id = \$\d+ AND deleted_at IS NULL RETURNING id$/);
      expect(sql).not.toMatch(/DELETE/);
      expect(params).toEqual([ACCOUNT_DELETED_PERSON_NAME, "self", providerConfirmed, PERSON]);
    },
  );

  it("the reserved name is a value a person's name may hold", () => {
    expect(ACCOUNT_DELETED_PERSON_NAME).toBe("account_deleted");
    expect(ACCOUNT_DELETED_PERSON_NAME.length).toBeGreaterThanOrEqual(1);
    expect(ACCOUNT_DELETED_PERSON_NAME.length).toBeLessThanOrEqual(200);
  });

  it("says when nothing was erased", async () => {
    expect(
      await erasePerson(handle, { personId: PERSON, origin: "operator", providerConfirmed: false }),
    ).toBe(false);
  });
});

describe("confirmProviderDeletion", () => {
  it("records it once, only on a deleted account that has no confirmation yet", async () => {
    execute.mockResolvedValue({ rows: [{ id: PERSON }] });
    expect(await confirmProviderDeletion(handle, PERSON)).toBe(true);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^UPDATE people SET provider_deleted_at = now\(\), updated_at = now\(\) WHERE id = \$1 AND deleted_at IS NOT NULL AND provider_deleted_at IS NULL RETURNING id$/,
    );
    expect(params).toEqual([PERSON]);
  });

  it("says when there was nothing to record", async () => {
    expect(await confirmProviderDeletion(handle, PERSON)).toBe(false);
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

  it("holds the person found until the commit, so a deletion at the same time is waited for", async () => {
    execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "01890a5d-ac96-774b-bcce-b302099f30ff" }] });
    await findOrCreatePersonByEmail(handle, {
      id: PERSON,
      name: "Test Person",
      email: "person@example.com",
      createdAt: NOW,
    });
    expect(sent(1).sql).toMatch(/WHERE lower\(email\) = lower\(\$1\) LIMIT 1 FOR KEY SHARE$/);
  });

  it("the person of the e-mail was deleted meanwhile: the e-mail is free, and a new person takes it", async () => {
    execute
      // The e-mail is taken: nothing inserted.
      .mockResolvedValueOnce({ rows: [] })
      // Its person lost the e-mail before it could be held.
      .mockResolvedValueOnce({ rows: [] })
      // The second insert takes it.
      .mockResolvedValueOnce({ rows: [{ id: PERSON }] });
    const id = await findOrCreatePersonByEmail(handle, {
      id: PERSON,
      name: "Test Person",
      email: "person@example.com",
      createdAt: NOW,
    });
    expect(id).toBe(PERSON);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(sent(2).sql).toMatch(/^INSERT INTO people/);
  });

  it("gives up as a server fault when the person can be neither made nor found", async () => {
    await expect(
      findOrCreatePersonByEmail(handle, {
        id: PERSON,
        name: "Test Person",
        email: "person@example.com",
        createdAt: NOW,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
    // Three tries, each an insert and a read.
    expect(execute).toHaveBeenCalledTimes(6);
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
      // Never on a deleted account: its language was erased with the rest.
      expect(sql).toMatch(
        /^UPDATE people SET language = \$1, updated_at = now\(\) WHERE id = \$2 AND deleted_at IS NULL RETURNING id, name, email, language$/,
      );
      expect(params).toEqual([language, PERSON]);
    },
  );

  it("is null when there is no such person", async () => {
    expect(await updatePersonLanguage(PERSON, "en", handle)).toBeNull();
  });
});
