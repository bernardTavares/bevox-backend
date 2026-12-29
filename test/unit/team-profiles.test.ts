/**
 * Unit — an organization's access profiles behind the route table
 * (src/modules/team/profiles.ts), rule by rule:
 *
 *  - the list: the platform's first, in their fixed order, then the
 *    organization's by name;
 *  - a creation: checked by `checkOrganizationProfile` (a module the role
 *    does not reach is a 400), `name_taken` (found first, or the unique
 *    index's refusal at the write), `owner_only` for the role `owner`,
 *    `forbidden` for the observer; the audit event;
 *  - a change: 404 for another organization's or an unknown profile,
 *    `platform_profile`, the lock order (the memberships, the profile, the
 *    memberships again, the team's lock), `owner_only` (a profile an owner
 *    follows, or to or from the role `owner`), a stale revision, a change that
 *    changes nothing, `name_taken`, the recompute of every membership that
 *    follows it (its role from the profile and its own adjustments, each
 *    revision bumped), `last_owner`, a rename that touches no membership, the
 *    audit event with the count;
 *  - a delete: `profile_in_use`, `platform_profile`, `owner_only`, the audit
 *    event.
 *
 * The database handle, the repositories and the audit trail are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type {
  AccessProfileListRow,
  AccessProfileRow,
  ProfileMemberRow,
} from "@/modules/team/profiles.repository.js";

const r = vi.hoisted(() => ({
  listProfiles: vi.fn(),
  findProfile: vi.fn(),
  lockProfile: vi.fn(),
  lockProfileMemberships: vi.fn(),
  profileNameTaken: vi.fn(),
  insertProfile: vi.fn(),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
  countProfileMemberships: vi.fn(),
  setMembershipRoles: vi.fn(),
  lockActiveOwners: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: async (fn: (tx: unknown) => unknown) => fn("tx") }),
}));
vi.mock("@/modules/team/profiles.repository.js", () => ({
  listProfiles: r.listProfiles,
  findProfile: r.findProfile,
  lockProfile: r.lockProfile,
  lockProfileMemberships: r.lockProfileMemberships,
  profileNameTaken: r.profileNameTaken,
  insertProfile: r.insertProfile,
  updateProfile: r.updateProfile,
  deleteProfile: r.deleteProfile,
  countProfileMemberships: r.countProfileMemberships,
  setMembershipRoles: r.setMembershipRoles,
}));
vi.mock("@/modules/team/members.repository.js", () => ({
  lockActiveOwners: r.lockActiveOwners,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: r.writeAuditEvent }));

import {
  createProfile,
  deleteProfile,
  listProfiles,
  updateProfile,
} from "@/modules/team/profiles.js";
import type { TeamCaller } from "@/modules/team/service.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const PROFILE = "00000000-0000-7000-8000-0000000000e1";
const M1 = "00000000-0000-7000-8000-0000000000b1";
const M2 = "00000000-0000-7000-8000-0000000000b2";
const ME = "00000000-0000-7000-8000-0000000000b9";
const STAFF_ID = "00000000-0000-7000-8000-0000000000f1";

const asOwner: TeamCaller = {
  actor: { kind: "member", role: "owner", membershipId: ME },
  author: { kind: "user", userId: ME },
  reason: null,
};
const asAdmin: TeamCaller = {
  actor: { kind: "member", role: "admin", membershipId: ME },
  author: { kind: "user", userId: ME },
  reason: null,
};
const asStaff = (role: "bevox_admin" | "bevox_support" | "bevox_observer"): TeamCaller => ({
  actor: { kind: "staff", staffRole: role },
  author: { kind: "staff", staffId: STAFF_ID, role },
  reason: "asked by the client",
});

function profile(over: Partial<AccessProfileRow> = {}): AccessProfileRow {
  return {
    id: PROFILE,
    organization_id: ORG,
    key: null,
    name: "Front desk",
    role: "operator",
    modules: [{ module: "faq", hidden: ["faq.import"] }],
    revision: 4,
    ...over,
  };
}

function listed(over: Partial<AccessProfileListRow> = {}): AccessProfileListRow {
  return { ...profile(), membership_count: 0, ...over };
}

function follower(over: Partial<ProfileMemberRow> = {}): ProfileMemberRow {
  return { membership_id: M1, role: "operator", status: "active", adjustments: {}, ...over };
}

async function refusal(promise: Promise<unknown>): Promise<{
  code: string;
  details?: Record<string, unknown>;
}> {
  try {
    await promise;
  } catch (err) {
    return err as { code: string; details?: Record<string, unknown> };
  }
  throw new Error("expected a refusal");
}

function expectNothingWritten(): void {
  expect(r.insertProfile).not.toHaveBeenCalled();
  expect(r.updateProfile).not.toHaveBeenCalled();
  expect(r.deleteProfile).not.toHaveBeenCalled();
  expect(r.setMembershipRoles).not.toHaveBeenCalled();
  expect(r.writeAuditEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(r)) fn.mockReset();
  r.findProfile.mockResolvedValue(profile());
  r.lockProfile.mockResolvedValue(profile());
  r.lockProfileMemberships.mockResolvedValue([]);
  r.profileNameTaken.mockResolvedValue(false);
  r.lockActiveOwners.mockResolvedValue([ME]);
  r.countProfileMemberships.mockResolvedValue(0);
  r.listProfiles.mockResolvedValue([listed()]);
});

describe("listProfiles", () => {
  it("the platform's first, in their fixed order, then the organization's by name", async () => {
    const platform = PLATFORM_PROFILES.map((p) =>
      listed({ id: p.id, organization_id: null, key: p.key, name: p.name, role: p.role }),
    );
    const zeta = listed({ id: "00000000-0000-7000-8000-0000000000e2", name: "zeta" });
    const alpha = listed({ id: "00000000-0000-7000-8000-0000000000e3", name: "Alpha" });
    r.listProfiles.mockResolvedValue([
      zeta,
      platform[3],
      alpha,
      platform[1],
      platform[0],
      platform[2],
    ]);
    const rows = await listProfiles(ORG);
    expect(r.listProfiles).toHaveBeenCalledWith(ORG);
    expect(rows.map((p) => p.key ?? p.name)).toEqual([
      "owner",
      "admin",
      "reception",
      "professional",
      "Alpha",
      "zeta",
    ]);
  });
});

describe("createProfile", () => {
  const BODY = {
    name: "Front desk",
    role: "operator" as const,
    modules: [{ module: "faq" as const, hidden: ["faq.import"] }],
  };

  it("creates the profile at revision 1, followed by nobody, with the audit event", async () => {
    const created = await createProfile(ORG, BODY, asAdmin);
    expect(r.profileNameTaken).toHaveBeenCalledWith("tx", ORG, "Front desk");
    const inserted = r.insertProfile.mock.calls[0]![1];
    expect(inserted).toEqual({ id: created.id, organizationId: ORG, ...BODY });
    expect(created).toMatchObject({
      organization_id: ORG,
      key: null,
      name: "Front desk",
      revision: 1,
      membership_count: 0,
    });
    expect(r.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "access_profile",
        entityId: created.id,
        action: "team.profile_created",
        reason: null,
        after: BODY,
      },
      asAdmin.author,
    );
  });

  it("a module the role does not reach is a 400, nothing written", async () => {
    const e = await refusal(
      createProfile(
        ORG,
        { ...BODY, role: "professional_viewer", modules: [{ module: "team", hidden: [] }] },
        asAdmin,
      ),
    );
    expect(e.code).toBe("INVALID_INPUT");
    expect(JSON.stringify(e.details)).toContain("modules.0.module");
    expectNothingWritten();
  });

  it("name_taken: found before the write, or refused by the unique index at the write", async () => {
    r.profileNameTaken.mockResolvedValue(true);
    let e = await refusal(createProfile(ORG, BODY, asAdmin));
    expect(e).toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "name_taken" } });
    expectNothingWritten();

    r.profileNameTaken.mockResolvedValue(false);
    r.insertProfile.mockRejectedValue(
      Object.assign(new Error("query failed"), {
        cause: { code: "23505", constraint: "access_profiles_org_name_uniq" },
      }),
    );
    e = await refusal(createProfile(ORG, BODY, asAdmin));
    expect(e.details?.["reason"]).toBe("name_taken");
  });

  it("another unique violation is not a name taken", async () => {
    r.insertProfile.mockRejectedValue(
      Object.assign(new Error("query failed"), { code: "23505", constraint: "other_uniq" }),
    );
    const e = await refusal(createProfile(ORG, BODY, asAdmin));
    expect(e.code).not.toBe("TEAM_INVALID_STATE");
  });

  it("owner_only: the role owner needs who touches owners; forbidden for the observer", async () => {
    const owner = { ...BODY, role: "owner" as const };
    for (const caller of [asAdmin, asStaff("bevox_support")]) {
      const e = await refusal(createProfile(ORG, owner, caller));
      expect(e.details?.["reason"]).toBe("owner_only");
    }
    const e = await refusal(createProfile(ORG, BODY, asStaff("bevox_observer")));
    expect(e.code).toBe("FORBIDDEN");
    expectNothingWritten();
    await createProfile(ORG, owner, asOwner);
    await createProfile(ORG, owner, asStaff("bevox_admin"));
    expect(r.insertProfile).toHaveBeenCalledTimes(2);
    expect(r.writeAuditEvent.mock.calls[1]![1]).toMatchObject({ reason: "asked by the client" });
  });
});

describe("updateProfile", () => {
  it("404 for another organization's or an unknown profile; platform_profile for the platform's", async () => {
    r.findProfile.mockResolvedValue(null);
    let e = await refusal(updateProfile(ORG, PROFILE, { base_revision: 4, name: "X" }, asOwner));
    expect(e.code).toBe("NOT_FOUND");
    const platform = PLATFORM_PROFILES[1]!;
    r.findProfile.mockResolvedValue(
      profile({ id: platform.id, organization_id: null, key: platform.key }),
    );
    e = await refusal(updateProfile(ORG, platform.id, { base_revision: 1, name: "X" }, asOwner));
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "platform_profile", profile_id: platform.id },
    });
    expect(r.lockProfile).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("locks the memberships, then the profile, then the memberships again, then the team's lock", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower()]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, role: "admin" }, asAdmin);
    const order = [
      r.lockProfileMemberships.mock.invocationCallOrder[0]!,
      r.lockProfile.mock.invocationCallOrder[0]!,
      r.lockProfileMemberships.mock.invocationCallOrder[1]!,
      r.lockActiveOwners.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(r.lockProfile).toHaveBeenCalledWith("tx", ORG, PROFILE);
  });

  it("recomputes every membership that follows it, each with its own adjustments; the audit event", async () => {
    r.lockProfileMemberships.mockResolvedValue([
      follower({ membership_id: M1 }),
      follower({ membership_id: M2, adjustments: { role: "operator" } }),
    ]);
    r.listProfiles.mockResolvedValue([listed({ role: "admin", revision: 5, membership_count: 2 })]);
    const after = await updateProfile(ORG, PROFILE, { base_revision: 4, role: "admin" }, asAdmin);

    expect(r.updateProfile).toHaveBeenCalledWith("tx", ORG, PROFILE, {
      name: "Front desk",
      role: "admin",
      modules: [{ module: "faq", hidden: ["faq.import"] }],
    });
    // Each membership written, its role from the new profile and its adjustments.
    expect(r.setMembershipRoles).toHaveBeenCalledWith("tx", ORG, [
      { membershipId: M1, role: "admin" },
      { membershipId: M2, role: "operator" },
    ]);
    expect(r.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "access_profile",
        entityId: PROFILE,
        action: "team.profile_updated",
        reason: null,
        before: {
          name: "Front desk",
          role: "operator",
          modules: [{ module: "faq", hidden: ["faq.import"] }],
        },
        after: {
          name: "Front desk",
          role: "admin",
          modules: [{ module: "faq", hidden: ["faq.import"] }],
          memberships_recomputed: 2,
        },
      },
      asAdmin.author,
    );
    expect(after).toMatchObject({ role: "admin", revision: 5, membership_count: 2 });
  });

  it("a change of the modules alone recomputes too (the access changed), without the team's lock", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower()]);
    await updateProfile(
      ORG,
      PROFILE,
      { base_revision: 4, modules: [{ module: "faq", hidden: [] }] },
      asAdmin,
    );
    expect(r.setMembershipRoles).toHaveBeenCalledWith("tx", ORG, [
      { membershipId: M1, role: "operator" },
    ]);
    expect(r.lockActiveOwners).not.toHaveBeenCalled();
  });

  it("a rename alone writes the profile and touches no membership", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower()]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, name: "Reception desk" }, asAdmin);
    expect(r.profileNameTaken).toHaveBeenCalledWith("tx", ORG, "Reception desk", PROFILE);
    expect(r.updateProfile).toHaveBeenCalledOnce();
    expect(r.setMembershipRoles).not.toHaveBeenCalled();
    expect(r.writeAuditEvent.mock.calls[0]![1].after).toMatchObject({ memberships_recomputed: 0 });
  });

  it("a change that changes nothing writes nothing", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower()]);
    await updateProfile(
      ORG,
      PROFILE,
      {
        base_revision: 4,
        name: "Front desk",
        role: "operator",
        modules: [{ module: "faq", hidden: ["faq.import"] }],
      },
      asAdmin,
    );
    expectNothingWritten();
    expect(r.profileNameTaken).not.toHaveBeenCalled();
  });

  it("a stale revision is 409 TEAM_VERSION_CONFLICT with the current one", async () => {
    const e = await refusal(updateProfile(ORG, PROFILE, { base_revision: 3, name: "X" }, asAdmin));
    expect(e).toMatchObject({
      code: "TEAM_VERSION_CONFLICT",
      details: { profile_id: PROFILE, current_revision: 4 },
    });
    expectNothingWritten();
  });

  it("name_taken: another profile of the organization has the name", async () => {
    r.profileNameTaken.mockResolvedValue(true);
    const e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, name: "Reception" }, asAdmin),
    );
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "name_taken", profile_id: PROFILE },
    });
    expectNothingWritten();
  });

  it("a module the new role does not reach is a 400", async () => {
    const e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, role: "professional_viewer" }, asAdmin),
    );
    expect(e.code).toBe("INVALID_INPUT");
    expectNothingWritten();
  });

  it("owner_only: a profile an owner follows, or to or from the role owner", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower({ role: "owner" })]);
    let e = await refusal(updateProfile(ORG, PROFILE, { base_revision: 4, name: "X" }, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");

    r.lockProfileMemberships.mockResolvedValue([]);
    e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, role: "owner" }, asStaff("bevox_support")),
    );
    expect(e.details?.["reason"]).toBe("owner_only");

    r.lockProfile.mockResolvedValue(profile({ role: "owner" }));
    e = await refusal(updateProfile(ORG, PROFILE, { base_revision: 4, name: "X" }, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");
    expectNothingWritten();
  });

  it("the rules come before the revision; forbidden for the observer", async () => {
    r.lockProfileMemberships.mockResolvedValue([follower({ role: "owner" })]);
    let e = await refusal(updateProfile(ORG, PROFILE, { base_revision: 1, name: "X" }, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");
    e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, name: "X" }, asStaff("bevox_observer")),
    );
    expect(e.code).toBe("FORBIDDEN");
  });

  it("last_owner: demoting every active owner that follows it is refused under the team's lock", async () => {
    r.lockProfile.mockResolvedValue(profile({ role: "owner", modules: [] }));
    r.lockProfileMemberships.mockResolvedValue([
      follower({ membership_id: M1, role: "owner" }),
      follower({ membership_id: M2, role: "owner" }),
    ]);
    r.lockActiveOwners.mockResolvedValue([M1, M2]);
    const e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, role: "admin" }, asOwner),
    );
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "last_owner", profile_id: PROFILE },
    });
    expect(r.lockActiveOwners).toHaveBeenCalledWith("tx", ORG);
    expectNothingWritten();

    // With another active owner that does not follow it, the change goes.
    r.lockActiveOwners.mockResolvedValue([M1, M2, ME]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, role: "admin" }, asOwner);
    expect(r.setMembershipRoles).toHaveBeenCalledWith("tx", ORG, [
      { membershipId: M1, role: "admin" },
      { membershipId: M2, role: "admin" },
    ]);
  });

  it("an owner kept as owner by its own adjustment is not demoted", async () => {
    // The profile gives the module `team`: an owner is never left without it.
    r.lockProfile.mockResolvedValue(
      profile({ role: "owner", modules: [{ module: "team", hidden: [] }] }),
    );
    r.lockProfileMemberships.mockResolvedValue([
      follower({ membership_id: M1, role: "owner", adjustments: { role: "owner" } }),
    ]);
    r.lockActiveOwners.mockResolvedValue([M1]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, role: "admin" }, asOwner);
    expect(r.lockActiveOwners).not.toHaveBeenCalled();
    expect(r.setMembershipRoles).toHaveBeenCalledWith("tx", ORG, [
      { membershipId: M1, role: "owner" },
    ]);
  });
});

describe("updateProfile: an owner always has the team module", () => {
  const WITH_TEAM = [
    { module: "faq" as const, hidden: [] },
    { module: "team" as const, hidden: [] },
  ];
  const founders = (over: Partial<AccessProfileRow> = {}) =>
    profile({ name: "Founders", role: "owner", modules: WITH_TEAM, ...over });

  it("owner_needs_team: the module is not taken from a profile an owner follows", async () => {
    r.lockProfile.mockResolvedValue(founders());
    r.lockProfileMemberships.mockResolvedValue([follower({ membership_id: M1, role: "owner" })]);
    for (const caller of [asOwner, asStaff("bevox_admin")]) {
      const e = await refusal(
        updateProfile(
          ORG,
          PROFILE,
          { base_revision: 4, modules: [{ module: "faq", hidden: [] }] },
          caller,
        ),
      );
      expect(e).toMatchObject({
        code: "TEAM_INVALID_STATE",
        details: { reason: "owner_needs_team", profile_id: PROFILE, membership_id: M1 },
      });
    }
    expectNothingWritten();
  });

  it("whatever the follower's status, and for each follower by its own adjustments", async () => {
    r.lockProfile.mockResolvedValue(founders());
    for (const status of ["invited", "disabled"] as const) {
      r.lockProfileMemberships.mockResolvedValue([
        follower({ membership_id: M1, role: "owner", status }),
      ]);
      const e = await refusal(
        updateProfile(ORG, PROFILE, { base_revision: 4, modules: [] }, asOwner),
      );
      expect(e.details?.["reason"], status).toBe("owner_needs_team");
    }
    // One keeps the module by its own adjustments, the other does not.
    r.lockProfileMemberships.mockResolvedValue([
      follower({ membership_id: M1, role: "owner", adjustments: { add_modules: ["team"] } }),
      follower({ membership_id: M2, role: "owner" }),
    ]);
    const e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, modules: [] }, asOwner),
    );
    expect(e.details).toMatchObject({ reason: "owner_needs_team", membership_id: M2 });
    expectNothingWritten();
  });

  it("a profile without the module does not become an owner's while somebody follows it", async () => {
    r.lockProfile.mockResolvedValue(profile({ role: "admin", modules: [] }));
    r.lockProfileMemberships.mockResolvedValue([follower({ membership_id: M1, role: "admin" })]);
    const e = await refusal(
      updateProfile(ORG, PROFILE, { base_revision: 4, role: "owner" }, asOwner),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    expectNothingWritten();
    // With the module in the same change it goes.
    await updateProfile(
      ORG,
      PROFILE,
      { base_revision: 4, role: "owner", modules: WITH_TEAM },
      asOwner,
    );
    expect(r.updateProfile).toHaveBeenCalledOnce();
  });

  it("goes when every owner that follows it keeps the module, or stops being an owner", async () => {
    r.lockProfile.mockResolvedValue(founders());
    r.lockProfileMemberships.mockResolvedValue([
      follower({ membership_id: M1, role: "owner", adjustments: { add_modules: ["team"] } }),
      follower({ membership_id: M2, role: "admin", adjustments: { role: "admin" } }),
    ]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, modules: [] }, asOwner);
    expect(r.updateProfile).toHaveBeenCalledOnce();
    // Hiding parts of the module is not taking it.
    r.updateProfile.mockClear();
    r.lockProfileMemberships.mockResolvedValue([follower({ membership_id: M1, role: "owner" })]);
    await updateProfile(
      ORG,
      PROFILE,
      {
        base_revision: 4,
        modules: [{ module: "team", hidden: ["team.profiles", "team.agenda"] }],
      },
      asOwner,
    );
    expect(r.updateProfile).toHaveBeenCalledOnce();
  });

  it("a profile nobody follows may be an owner's without the module", async () => {
    r.lockProfile.mockResolvedValue(founders());
    await updateProfile(ORG, PROFILE, { base_revision: 4, modules: [] }, asOwner);
    expect(r.updateProfile).toHaveBeenCalledOnce();
  });

  it("a rename does not look at the followers; the repair of a profile already in that state goes", async () => {
    r.lockProfile.mockResolvedValue(founders({ modules: [] }));
    r.lockProfileMemberships.mockResolvedValue([follower({ membership_id: M1, role: "owner" })]);
    await updateProfile(ORG, PROFILE, { base_revision: 4, name: "Partners" }, asOwner);
    expect(r.updateProfile).toHaveBeenCalledOnce();
    expect(r.setMembershipRoles).not.toHaveBeenCalled();

    r.updateProfile.mockClear();
    await updateProfile(
      ORG,
      PROFILE,
      { base_revision: 4, modules: WITH_TEAM },
      asStaff("bevox_admin"),
    );
    expect(r.updateProfile).toHaveBeenCalledOnce();
    // Another change of its access that leaves the owner without it does not.
    const e = await refusal(
      updateProfile(
        ORG,
        PROFILE,
        { base_revision: 4, modules: [{ module: "faq", hidden: [] }] },
        asStaff("bevox_admin"),
      ),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
  });
});

describe("deleteProfile", () => {
  it("deletes a profile nobody follows, with the audit event", async () => {
    await deleteProfile(ORG, PROFILE, asStaff("bevox_support"));
    expect(r.countProfileMemberships).toHaveBeenCalledWith("tx", PROFILE);
    expect(r.deleteProfile).toHaveBeenCalledWith("tx", ORG, PROFILE);
    expect(r.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "access_profile",
        entityId: PROFILE,
        action: "team.profile_deleted",
        reason: "asked by the client",
        before: {
          name: "Front desk",
          role: "operator",
          modules: [{ module: "faq", hidden: ["faq.import"] }],
        },
      },
      asStaff("bevox_support").author,
    );
  });

  it("profile_in_use while a membership follows it", async () => {
    r.countProfileMemberships.mockResolvedValue(2);
    const e = await refusal(deleteProfile(ORG, PROFILE, asAdmin));
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "profile_in_use", profile_id: PROFILE, membership_count: 2 },
    });
    expectNothingWritten();
  });

  it("platform_profile, 404, owner_only and forbidden", async () => {
    const platform = PLATFORM_PROFILES[0]!;
    r.findProfile.mockResolvedValue(
      profile({ id: platform.id, organization_id: null, key: platform.key }),
    );
    let e = await refusal(deleteProfile(ORG, platform.id, asOwner));
    expect(e.details?.["reason"]).toBe("platform_profile");
    r.findProfile.mockResolvedValue(null);
    e = await refusal(deleteProfile(ORG, PROFILE, asOwner));
    expect(e.code).toBe("NOT_FOUND");
    r.findProfile.mockResolvedValue(profile());
    r.lockProfile.mockResolvedValue(profile({ role: "owner", modules: [] }));
    e = await refusal(deleteProfile(ORG, PROFILE, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");
    r.lockProfile.mockResolvedValue(profile());
    e = await refusal(deleteProfile(ORG, PROFILE, asStaff("bevox_observer")));
    expect(e.code).toBe("FORBIDDEN");
    expectNothingWritten();
  });
});
