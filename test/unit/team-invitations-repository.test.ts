/**
 * Unit — the activation statements of the invitations repository
 * (src/modules/team/invitations.repository.ts): what each one sends to the
 * database, as text and parameters. The database handle is a recorder; the
 * statements run against a real Postgres in
 * test/integration/team-invitations.test.ts and team-partner-door.test.ts.
 *
 * What matters here:
 *  - linking a login to its person accepts nothing: it writes the login,
 *    and the name the login has, on the person, and no other row;
 *  - a login's acceptance stays as it was: changed by `system` at the
 *    database's clock, the latest `sent` invitation accepted;
 *  - every acceptance bumps the membership's `revision`, whichever door;
 *  - a partner's presentation is changed by the partner at the time given,
 *    and accepts every open invitation (`sent`, `not_sent`, `failed`), only
 *    for an `invited` membership of the organization given;
 *  - the profile of an invitation comes with its modules: the platform's
 *    from the code, an organization's from its row.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  acceptInvitedMembership,
  acceptInvitedMembershipByPartner,
  linkLoginToPersonByEmail,
  resolveInviteProfile,
} from "@/modules/team/invitations.repository.js";
import type { TeamDbOrTx } from "@/modules/team/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f5000";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f5001";
const PARTNER = "01890a5d-ac96-774b-bcce-b302099f5002";
const INVITATION = "01890a5d-ac96-774b-bcce-b302099f5003";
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

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({
    rows: [{ membership_id: MEMBERSHIP, organization_id: ORG, invitation_id: INVITATION }],
  });
});

describe("acceptInvitedMembershipByPartner", () => {
  it("activates by the partner at the time given and accepts every open invitation", async () => {
    const activated = await acceptInvitedMembershipByPartner(handle, {
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      partnerId: PARTNER,
      at: NOW,
    });

    expect(activated).toEqual({
      membership_id: MEMBERSHIP,
      organization_id: ORG,
      invitation_id: INVITATION,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain("WHERE m.status = 'invited' AND m.id = $");
    expect(sql).toContain("AND m.organization_id = $");
    expect(sql).toContain("WHERE mi.status IN ('sent','not_sent','failed')");
    expect(sql).toContain("SET status = 'accepted'");
    // A status change is a write: the membership's revision goes up.
    expect(sql).toContain("SET status = 'active'");
    expect(sql).toContain("revision = m.revision + 1");
    expect(sql).not.toContain("now()");
    expect(params).toEqual(
      expect.arrayContaining(["partner", PARTNER, MEMBERSHIP, ORG, NOW.toISOString()]),
    );
  });

  it("null when nothing was invited", async () => {
    execute.mockResolvedValue({ rows: [] });
    await expect(
      acceptInvitedMembershipByPartner(handle, {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        partnerId: PARTNER,
        at: NOW,
      }),
    ).resolves.toBeNull();
  });
});

describe("linkLoginToPersonByEmail (the webhook and the two first uses)", () => {
  const LOGIN = "user_test_example";
  const EMAIL = "person@example.com";

  it("links the login and accepts nothing: no statement touches a membership or an invitation", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: "person-1", clerk_user_id: null }] })
      .mockResolvedValueOnce({ rows: [{ id: "person-1" }] });
    const result = await linkLoginToPersonByEmail(
      { clerkUserId: LOGIN, email: EMAIL },
      db as never,
    );
    expect(result).toEqual({ outcome: "linked", person_id: "person-1" });
    // The person found and locked, then the login written: nothing else.
    expect(execute).toHaveBeenCalledTimes(2);
    expect(sent(0).sql).toContain("FROM people WHERE lower(email) = lower($1)");
    expect(sent(0).sql).toContain("FOR UPDATE");
    expect(sent(1).sql).toContain("UPDATE people SET clerk_user_id = $1");
    for (const call of [0, 1]) {
      expect(sent(call).sql).not.toContain("memberships");
      expect(sent(call).sql).not.toContain("membership_invitations");
    }
  });

  it("gives the person the name its own login has, when there is one", async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ id: "person-1", clerk_user_id: null }] })
      .mockResolvedValueOnce({ rows: [{ id: "person-1" }] });
    await linkLoginToPersonByEmail(
      { clerkUserId: LOGIN, email: EMAIL, name: "Name At Login" },
      db as never,
    );
    const { sql, params } = sent(1);
    expect(sql).toContain("name = COALESCE($2::text, name)");
    expect(params).toEqual(expect.arrayContaining([LOGIN, "Name At Login", "person-1"]));
  });

  it("without a name the stored one stays: the statement is given null", async () => {
    for (const name of [undefined, null]) {
      execute.mockReset();
      execute
        .mockResolvedValueOnce({ rows: [{ id: "person-1", clerk_user_id: null }] })
        .mockResolvedValueOnce({ rows: [{ id: "person-1" }] });
      await linkLoginToPersonByEmail(
        { clerkUserId: LOGIN, email: EMAIL, ...(name === undefined ? {} : { name }) },
        db as never,
      );
      expect(sent(1).params[1]).toBeNull();
    }
  });

  it("a person that already has a login is not written: neither the login nor the name", async () => {
    for (const [stored, outcome] of [
      [LOGIN, "already_linked"],
      ["user_test_other", "person_has_other_login"],
    ] as const) {
      execute.mockReset();
      execute.mockResolvedValueOnce({ rows: [{ id: "person-1", clerk_user_id: stored }] });
      const result = await linkLoginToPersonByEmail(
        { clerkUserId: LOGIN, email: EMAIL, name: "Name At Login" },
        db as never,
      );
      expect(result).toEqual({ outcome, person_id: "person-1" });
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it("no person of that e-mail, and a login another person has: nothing linked", async () => {
    execute.mockResolvedValueOnce({ rows: [] });
    await expect(
      linkLoginToPersonByEmail({ clerkUserId: LOGIN, email: EMAIL }, db as never),
    ).resolves.toEqual({ outcome: "no_person", person_id: null });
    execute.mockReset();
    execute
      .mockResolvedValueOnce({ rows: [{ id: "person-1", clerk_user_id: null }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      linkLoginToPersonByEmail({ clerkUserId: LOGIN, email: EMAIL }, db as never),
    ).resolves.toEqual({ outcome: "login_taken", person_id: "person-1" });
  });
});

describe("acceptInvitedMembership (a login), unchanged", () => {
  it("activates by system at the database's clock and accepts the latest sent invitation", async () => {
    const activated = await acceptInvitedMembership(
      { organizationId: ORG, membershipId: MEMBERSHIP },
      undefined,
      db as never,
    );

    expect(activated).toEqual({
      membership_id: MEMBERSHIP,
      organization_id: ORG,
      invitation_id: INVITATION,
    });
    const { sql, params } = sent();
    expect(sql).toContain("status_changed_at = now()");
    expect(sql).toContain("revision = m.revision + 1");
    expect(sql).toContain("SELECT DISTINCT ON (mi.membership_id) mi.id");
    expect(sql).toContain("WHERE mi.status = 'sent'");
    expect(params).toEqual(expect.arrayContaining(["system", null]));
    expect(params).not.toContain(PARTNER);
  });
});

describe("resolveInviteProfile", () => {
  const PROFILE = "01890a5d-ac96-774b-bcce-b302099f5004";

  it("a platform key: its id, role and modules, without a read", async () => {
    const owner = await resolveInviteProfile(handle, ORG, "owner");
    expect(owner).toMatchObject({ role: "owner" });
    expect(owner!.modules.map((entry) => entry.module)).toEqual([
      "diagnostic",
      "faq",
      "team",
      "services",
      "professionals",
      "customers",
      "agenda",
      "autonomy",
      "approvals",
      "conversations",
    ]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("a profile of the organization: the stored role and the modules the catalog knows", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          id: PROFILE,
          role: "owner",
          modules: [
            { module: "faq", hidden: ["faq.import"] },
            { module: "gone", hidden: [] },
          ],
        },
      ],
    });
    await expect(resolveInviteProfile(handle, ORG, PROFILE, "share")).resolves.toEqual({
      id: PROFILE,
      role: "owner",
      modules: [{ module: "faq", hidden: ["faq.import"] }],
    });
    const { sql, params } = sent();
    expect(sql).toContain("SELECT id, role, modules FROM access_profiles");
    expect(sql).toContain("FOR SHARE");
    expect(params).toEqual(expect.arrayContaining([PROFILE, ORG]));
  });

  it("stored modules that cannot be read are a server fault, never a profile without modules", async () => {
    execute.mockResolvedValue({ rows: [{ id: PROFILE, role: "owner", modules: "team" }] });
    await expect(resolveInviteProfile(handle, ORG, PROFILE)).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });

  it("null for an unknown profile or a role that is none", async () => {
    execute.mockResolvedValue({ rows: [] });
    await expect(resolveInviteProfile(handle, ORG, PROFILE)).resolves.toBeNull();
    await expect(resolveInviteProfile(handle, ORG, "superuser")).resolves.toBeNull();
    execute.mockResolvedValue({ rows: [{ id: PROFILE, role: "root", modules: [] }] });
    await expect(resolveInviteProfile(handle, ORG, PROFILE)).resolves.toBeNull();
  });
});
