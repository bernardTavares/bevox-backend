/**
 * Unit — the team's routes behind the table (src/modules/team/service.ts),
 * rule by rule:
 *
 *  - a card: 404 for a membership that is not the organization's; the
 *    effective access from the profile and the adjustments; the doors, the
 *    professional and the invitations;
 *  - an update: the profile by key or id (unknown: 404), the adjustments as
 *    a whole set, the effective role computed again; `forbidden`,
 *    `owner_only`, a stale revision (409 with the current one), a change that
 *    changes nothing (nothing written), the last owner (counted under the
 *    team's lock only when the role changes); the audit event with ids and
 *    the values of the access only;
 *  - a disable and an enable: `self`, `not_invited`, `owner_only`, the last
 *    owner, a stale revision, nothing written when the status is already
 *    the one asked; the status written by the author;
 *  - an invitation, a resend and a cancel: the input handed to
 *    `invitations.ts` with a check of the rules run in its transaction, and
 *    the staff's reason;
 *  - `me`: the access crossed with what a partner asked;
 *  - the link to a professional: another organization's (404), one linked to
 *    another membership (`professional_linked`), the relink (the previous
 *    one unlinked in the same transaction), the unlink, nothing written when
 *    nothing changes, `owner_only`, and the audit events with ids only;
 *  - the professionals' list: the repository's read, the `unlinked` filter
 *    handed down, nothing locked or written;
 *  - the staff's search: the person and its memberships with their access,
 *    404 without the e-mail in it.
 *
 * The database handle, the repository, the invitations and the audit trail
 * are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LockedTeamMember, TeamMemberRow } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";

const m = vi.hoisted(() => ({
  listMembers: vi.fn(),
  findMember: vi.fn(),
  readMemberDoors: vi.fn(),
  readMemberProfessional: vi.fn(),
  listMemberInvitations: vi.fn(),
  lockMember: vi.fn(),
  lockActiveOwners: vi.fn(),
  resolveProfile: vi.fn(),
  updateMember: vi.fn(),
  updateMemberStatus: vi.fn(),
  lockProfessional: vi.fn(),
  lockLinkedProfessional: vi.fn(),
  setProfessionalMembership: vi.fn(),
  listTeamProfessionals: vi.fn(),
  findPersonForStaff: vi.fn(),
  listPersonMemberships: vi.fn(),
  invite: vi.fn(),
  resend: vi.fn(),
  cancel: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: async (fn: (tx: unknown) => unknown) => fn("tx") }),
}));
vi.mock("@/modules/team/members.repository.js", () => ({
  listMembers: m.listMembers,
  findMember: m.findMember,
  readMemberDoors: m.readMemberDoors,
  readMemberProfessional: m.readMemberProfessional,
  listMemberInvitations: m.listMemberInvitations,
  lockMember: m.lockMember,
  lockActiveOwners: m.lockActiveOwners,
  resolveProfile: m.resolveProfile,
  updateMember: m.updateMember,
  updateMemberStatus: m.updateMemberStatus,
  lockProfessional: m.lockProfessional,
  lockLinkedProfessional: m.lockLinkedProfessional,
  setProfessionalMembership: m.setProfessionalMembership,
  listTeamProfessionals: m.listTeamProfessionals,
  findPersonForStaff: m.findPersonForStaff,
  listPersonMemberships: m.listPersonMemberships,
}));
vi.mock("@/modules/team/invitations.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invite: m.invite,
  resend: m.resend,
  cancel: m.cancel,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import {
  cancelInvitation,
  changeMemberStatus,
  getMe,
  getMember,
  inviteMember,
  linkProfessional,
  listProfessionals,
  resendInvitation,
  searchPerson,
  type TeamCaller,
  unlinkProfessional,
  updateMember,
} from "@/modules/team/service.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const TARGET = "00000000-0000-7000-8000-0000000000b1";
const ME = "00000000-0000-7000-8000-0000000000b2";
const OTHER_OWNER = "00000000-0000-7000-8000-0000000000b3";
const PERSON = "00000000-0000-7000-8000-0000000000a1";
const ORG_PROFILE = "00000000-0000-7000-8000-0000000000e1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const STAFF_ID = "00000000-0000-7000-8000-0000000000f1";
const NAME = "Team Testperson";
const EMAIL = "member@example.com";
const PHONE = "+00 0000 0000";

type Key = "owner" | "admin" | "reception" | "professional";
const platform = (key: Key) => {
  const p = PLATFORM_PROFILES.find((profile) => profile.key === key)!;
  return {
    id: p.id,
    key,
    name: p.name,
    role: p.role,
    modules: p.modules.map((entry) => ({ module: entry.module, hidden: [...entry.hidden] })),
  };
};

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
const asPartner: TeamCaller = {
  actor: { kind: "partner" },
  author: { kind: "partner", partnerId: PARTNER, credentialPrefix: "pk_test" },
  reason: null,
};
const asStaff = (role: "bevox_admin" | "bevox_support" | "bevox_observer"): TeamCaller => ({
  actor: { kind: "staff", staffRole: role },
  author: { kind: "staff", staffId: STAFF_ID, role },
  reason: "asked by the client",
});

function locked(over: Partial<LockedTeamMember> = {}): LockedTeamMember {
  return {
    membership_id: TARGET,
    person_id: PERSON,
    role: "operator",
    status: "active",
    profile_id: platform("reception").id,
    adjustments: {},
    business_function: "Desk",
    revision: 5,
    ...over,
  };
}

function row(over: Partial<TeamMemberRow> = {}): TeamMemberRow {
  return {
    membership_id: TARGET,
    person_id: PERSON,
    name: NAME,
    email: EMAIL,
    phone: PHONE,
    login_linked: true,
    role: "operator",
    status: "active",
    business_function: "Desk",
    revision: 5,
    created_at: new Date("2026-01-02T03:04:05.000Z"),
    adjustments: {},
    profile: platform("reception"),
    invitation_status: "accepted",
    ...over,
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

/** Nothing was written: no change, no status, no link, no audit event. */
function expectNothingWritten(): void {
  expect(m.updateMember).not.toHaveBeenCalled();
  expect(m.updateMemberStatus).not.toHaveBeenCalled();
  expect(m.setProfessionalMembership).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

/** No name, e-mail or phone in an audit event. */
function expectNoPersonalData(): void {
  const text = JSON.stringify(m.writeAuditEvent.mock.calls);
  for (const personal of [NAME, EMAIL, PHONE]) expect(text).not.toContain(personal);
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.findMember.mockResolvedValue(row());
  m.readMemberDoors.mockResolvedValue([]);
  m.readMemberProfessional.mockResolvedValue(null);
  m.listMemberInvitations.mockResolvedValue([]);
  m.lockMember.mockResolvedValue(locked());
  m.lockActiveOwners.mockResolvedValue([ME]);
  m.resolveProfile.mockImplementation(async (_db, _org, keyOrId: string) => {
    for (const key of ["owner", "admin", "reception", "professional"] as const) {
      const p = platform(key);
      if (keyOrId === key || keyOrId === p.id) return p;
    }
    if (keyOrId === ORG_PROFILE) {
      return { id: ORG_PROFILE, key: null, name: "Front desk", role: "operator", modules: [] };
    }
    return null;
  });
});

describe("getMember", () => {
  it("404 for a membership that is not the organization's", async () => {
    m.findMember.mockResolvedValue(null);
    const e = await refusal(getMember(ORG, TARGET));
    expect(e.code).toBe("NOT_FOUND");
  });

  it("the card: the effective access from the profile and the adjustments, and what it adds", async () => {
    m.findMember.mockResolvedValue(
      row({ adjustments: { hide: ["faq.audit"], remove_modules: ["diagnostic"] } }),
    );
    m.readMemberDoors.mockResolvedValue([{ partner_public_id: "pub_x", external_id: "e1" }]);
    m.readMemberProfessional.mockResolvedValue({ id: ORG_PROFILE, name: "Dr Test" });
    const view = await getMember(ORG, TARGET);
    expect(view.access.role).toBe("operator");
    expect(view.access.modules.map((x) => x.module)).toEqual([
      "agenda",
      "approvals",
      "conversations",
      "customers",
      "faq",
      "professionals",
      "services",
    ]);
    expect(view.access.modules.find((x) => x.module === "faq")!.hidden).toContain("faq.audit");
    expect(view.adjustments).toEqual({ hide: ["faq.audit"], remove_modules: ["diagnostic"] });
    expect(view.doors).toEqual([{ partner_public_id: "pub_x", external_id: "e1" }]);
    expect(view.professional).toEqual({ id: ORG_PROFILE, name: "Dr Test" });
    expect(m.readMemberDoors).toHaveBeenCalledWith(ORG, TARGET);
  });

  it("stored adjustments that cannot be read are a server fault", async () => {
    m.findMember.mockResolvedValue(row({ adjustments: { fly: true } }));
    const e = await refusal(getMember(ORG, TARGET));
    expect(e.code).toBe("INTERNAL");
  });
});

describe("updateMember", () => {
  it("changes the profile by key: the role computed again, the revision bumped by the write, the audit event", async () => {
    m.lockMember.mockResolvedValue(locked());
    await updateMember(ORG, TARGET, { base_revision: 5, profile: "admin" }, asOwner);
    // The profile is held against a change until the commit.
    expect(m.resolveProfile).toHaveBeenCalledWith("tx", ORG, "admin", "share");
    expect(m.updateMember).toHaveBeenCalledWith("tx", ORG, TARGET, {
      profileId: platform("admin").id,
      adjustments: {},
      role: "admin",
      businessFunction: "Desk",
    });
    // The role changed: the owners were counted under the team's lock.
    expect(m.lockActiveOwners).toHaveBeenCalledWith("tx", ORG);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: TARGET,
        action: "team.member_updated",
        reason: null,
        before: {
          profile_id: platform("reception").id,
          adjustments: {},
          role: "operator",
          business_function: "Desk",
        },
        after: {
          profile_id: platform("admin").id,
          adjustments: {},
          role: "admin",
          business_function: "Desk",
        },
      },
      asOwner.author,
    );
    expectNoPersonalData();
  });

  it("takes a profile of the organization by id; an unknown one is 404, nothing written", async () => {
    await updateMember(ORG, TARGET, { base_revision: 5, profile: ORG_PROFILE }, asAdmin);
    expect(m.updateMember.mock.calls[0]![3]).toMatchObject({ profileId: ORG_PROFILE });
    m.updateMember.mockReset();
    m.writeAuditEvent.mockReset();
    const e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, profile: "superuser" }, asAdmin),
    );
    expect(e.code).toBe("NOT_FOUND");
    expectNothingWritten();
  });

  it("adjustments replace the set and can change the role; the business function can be cleared", async () => {
    await updateMember(
      ORG,
      TARGET,
      { base_revision: 5, adjustments: { role: "admin" }, business_function: null },
      asOwner,
    );
    expect(m.updateMember.mock.calls[0]![3]).toEqual({
      profileId: platform("reception").id,
      adjustments: { role: "admin" },
      role: "admin",
      businessFunction: null,
    });
  });

  it("a business function alone does not count the owners", async () => {
    await updateMember(ORG, TARGET, { base_revision: 5, business_function: "Front" }, asAdmin);
    expect(m.lockActiveOwners).not.toHaveBeenCalled();
    expect(m.updateMember).toHaveBeenCalledOnce();
  });

  it("a stale revision is 409 TEAM_VERSION_CONFLICT with the current one", async () => {
    const e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 4, business_function: "Front" }, asAdmin),
    );
    expect(e).toMatchObject({
      code: "TEAM_VERSION_CONFLICT",
      details: { membership_id: TARGET, current_revision: 5 },
    });
    expectNothingWritten();
  });

  it("a change that changes nothing writes nothing", async () => {
    m.lockMember.mockResolvedValue(
      locked({ adjustments: { hide: ["faq.import"], role: "operator" } }),
    );
    await updateMember(
      ORG,
      TARGET,
      {
        base_revision: 5,
        profile: "reception",
        // The same set, its keys in another order.
        adjustments: { role: "operator", hide: ["faq.import"] },
        business_function: "Desk",
      },
      asAdmin,
    );
    expectNothingWritten();
    expect(m.lockActiveOwners).not.toHaveBeenCalled();
    expect(m.findMember).toHaveBeenCalledWith(ORG, TARGET);
  });

  it("owner_only: an admin touches no owner, and gives nobody the role owner", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner", profile_id: platform("owner").id }));
    let e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, business_function: "CEO" }, asAdmin),
    );
    expect(e).toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "owner_only" } });
    m.lockMember.mockResolvedValue(locked());
    e = await refusal(updateMember(ORG, TARGET, { base_revision: 5, profile: "owner" }, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");
    e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, adjustments: { role: "owner" } }, asAdmin),
    );
    expect(e.details?.["reason"]).toBe("owner_only");
    // Staff support neither.
    e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, profile: "owner" }, asStaff("bevox_support")),
    );
    expect(e.details?.["reason"]).toBe("owner_only");
    expectNothingWritten();
  });

  it("forbidden: the staff observer does not manage the team (403)", async () => {
    const e = await refusal(
      updateMember(
        ORG,
        TARGET,
        { base_revision: 5, business_function: "X" },
        asStaff("bevox_observer"),
      ),
    );
    expect(e.code).toBe("FORBIDDEN");
    expectNothingWritten();
  });

  it("the rules come before the revision: owner_only even with a stale revision", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner", profile_id: platform("owner").id }));
    const e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 1, business_function: "X" }, asAdmin),
    );
    expect(e.details?.["reason"]).toBe("owner_only");
  });

  it("last_owner: the last active owner is not demoted; with another owner it is", async () => {
    m.lockMember.mockResolvedValue(
      locked({ membership_id: ME, role: "owner", profile_id: platform("owner").id }),
    );
    m.lockActiveOwners.mockResolvedValue([ME]);
    const e = await refusal(updateMember(ORG, ME, { base_revision: 5, profile: "admin" }, asOwner));
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "last_owner", membership_id: ME },
    });
    expectNothingWritten();

    m.lockActiveOwners.mockResolvedValue([ME, OTHER_OWNER]);
    await updateMember(ORG, ME, { base_revision: 5, profile: "admin" }, asOwner);
    expect(m.updateMember).toHaveBeenCalledOnce();
  });

  it("staff admin and the partner key touch an owner; the staff's reason is recorded", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner", profile_id: platform("owner").id }));
    m.lockActiveOwners.mockResolvedValue([TARGET, OTHER_OWNER]);
    await updateMember(ORG, TARGET, { base_revision: 5, profile: "admin" }, asStaff("bevox_admin"));
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({ reason: "asked by the client" });
    await updateMember(ORG, TARGET, { base_revision: 5, business_function: "Owner" }, asPartner);
    expect(m.updateMember).toHaveBeenCalledTimes(2);
  });

  it("404 for a membership that is not the organization's", async () => {
    m.lockMember.mockResolvedValue(null);
    const e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, profile: "admin" }, asOwner),
    );
    expect(e.code).toBe("NOT_FOUND");
    expectNothingWritten();
  });
});

describe("updateMember: an owner always has the team module", () => {
  const OWNER_NO_TEAM = "00000000-0000-7000-8000-0000000000e2";
  const ownerCard = (over: Partial<LockedTeamMember> = {}) =>
    locked({ role: "owner", profile_id: platform("owner").id, ...over });

  beforeEach(() => {
    const known = m.resolveProfile.getMockImplementation()!;
    m.resolveProfile.mockImplementation(async (db, org, keyOrId: string, lock) => {
      if (keyOrId === OWNER_NO_TEAM) {
        return {
          id: OWNER_NO_TEAM,
          key: null,
          name: "Founders",
          role: "owner",
          modules: [{ module: "faq", hidden: [] }],
        };
      }
      return known(db, org, keyOrId, lock);
    });
    m.lockActiveOwners.mockResolvedValue([TARGET, OTHER_OWNER]);
  });

  it("owner_needs_team: an owner does not take the module out of its own access", async () => {
    m.lockMember.mockResolvedValue(ownerCard({ membership_id: ME }));
    const e = await refusal(
      updateMember(
        ORG,
        ME,
        { base_revision: 5, adjustments: { remove_modules: ["team"] } },
        asOwner,
      ),
    );
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "owner_needs_team", membership_id: ME },
    });
    expectNothingWritten();
  });

  it("by every author: another owner, the partner key and staff are refused the same", async () => {
    m.lockMember.mockResolvedValue(ownerCard());
    for (const caller of [asOwner, asPartner, asStaff("bevox_admin")]) {
      const e = await refusal(
        updateMember(
          ORG,
          TARGET,
          { base_revision: 5, adjustments: { remove_modules: ["team"] } },
          caller,
        ),
      );
      expect(e.details?.["reason"], caller.actor.kind).toBe("owner_needs_team");
    }
    expectNothingWritten();
  });

  it("a profile with the role owner and without the module is not given to anybody", async () => {
    // To an owner, and to somebody it would make an owner.
    for (const current of [ownerCard(), locked()]) {
      m.lockMember.mockResolvedValue(current);
      const e = await refusal(
        updateMember(ORG, TARGET, { base_revision: 5, profile: OWNER_NO_TEAM }, asOwner),
      );
      expect(e.details?.["reason"]).toBe("owner_needs_team");
    }
    expectNothingWritten();
  });

  it("the role owner by adjustment over a profile without the module is refused", async () => {
    m.lockMember.mockResolvedValue(locked());
    const e = await refusal(
      updateMember(ORG, TARGET, { base_revision: 5, adjustments: { role: "owner" } }, asOwner),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    // With the module added by the same adjustments it goes.
    await updateMember(
      ORG,
      TARGET,
      { base_revision: 5, adjustments: { role: "owner", add_modules: ["team"] } },
      asOwner,
    );
    expect(m.updateMember).toHaveBeenCalledOnce();
  });

  it("hiding parts of the module is not taking the module", async () => {
    m.lockMember.mockResolvedValue(ownerCard());
    await updateMember(
      ORG,
      TARGET,
      { base_revision: 5, adjustments: { hide: ["team.profiles", "team.agenda"] } },
      asOwner,
    );
    expect(m.updateMember).toHaveBeenCalledOnce();
  });

  it("the rules and the revision come first", async () => {
    m.lockMember.mockResolvedValue(ownerCard());
    let e = await refusal(
      updateMember(
        ORG,
        TARGET,
        { base_revision: 5, adjustments: { remove_modules: ["team"] } },
        asAdmin,
      ),
    );
    expect(e.details?.["reason"]).toBe("owner_only");
    e = await refusal(
      updateMember(
        ORG,
        TARGET,
        { base_revision: 4, adjustments: { remove_modules: ["team"] } },
        asOwner,
      ),
    );
    expect(e.code).toBe("TEAM_VERSION_CONFLICT");
  });

  it("a card already in that state: a write that leaves its access alone is not blocked", async () => {
    m.lockMember.mockResolvedValue(ownerCard({ adjustments: { remove_modules: ["team"] } }));
    await updateMember(
      ORG,
      TARGET,
      { base_revision: 5, business_function: "Founder" },
      asStaff("bevox_admin"),
    );
    expect(m.updateMember.mock.calls[0]![3]).toMatchObject({
      adjustments: { remove_modules: ["team"] },
      role: "owner",
      businessFunction: "Founder",
    });
    // Nor a patch that repeats the stored access with another business function.
    m.updateMember.mockClear();
    await updateMember(
      ORG,
      TARGET,
      {
        base_revision: 5,
        profile: "owner",
        adjustments: { remove_modules: ["team"] },
        business_function: "Partner",
      },
      asStaff("bevox_admin"),
    );
    expect(m.updateMember).toHaveBeenCalledOnce();
  });

  it("a card already in that state is repaired, and is not written into the state again", async () => {
    m.lockMember.mockResolvedValue(ownerCard({ adjustments: { remove_modules: ["team"] } }));
    const e = await refusal(
      updateMember(
        ORG,
        TARGET,
        { base_revision: 5, adjustments: { remove_modules: ["team", "faq"] } },
        asStaff("bevox_admin"),
      ),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    expectNothingWritten();

    await updateMember(ORG, TARGET, { base_revision: 5, adjustments: {} }, asStaff("bevox_admin"));
    expect(m.updateMember.mock.calls[0]![3]).toMatchObject({ adjustments: {}, role: "owner" });
    // Taking the role owner away is the other way out (another owner stays).
    m.updateMember.mockClear();
    await updateMember(ORG, TARGET, { base_revision: 5, profile: "admin" }, asStaff("bevox_admin"));
    expect(m.updateMember.mock.calls[0]![3]).toMatchObject({ role: "admin" });
  });

  it("an admin without the module stays possible", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "admin", profile_id: platform("admin").id }));
    await updateMember(
      ORG,
      TARGET,
      { base_revision: 5, adjustments: { remove_modules: ["team"] } },
      asOwner,
    );
    expect(m.updateMember).toHaveBeenCalledOnce();
  });
});

describe("changeMemberStatus", () => {
  it("disables an active member: the status by the author, the revision, the audit event", async () => {
    await changeMemberStatus(ORG, TARGET, "disable", 5, asAdmin);
    expect(m.lockActiveOwners).toHaveBeenCalledWith("tx", ORG);
    expect(m.updateMemberStatus).toHaveBeenCalledWith("tx", ORG, TARGET, "disabled", {
      type: "user",
      id: ME,
    });
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: TARGET,
        action: "team.member_disabled",
        reason: null,
        before: { person_id: PERSON, status: "active" },
        after: { status: "disabled" },
      },
      asAdmin.author,
    );
    expectNoPersonalData();
  });

  it("enables a disabled member, without counting the owners", async () => {
    m.lockMember.mockResolvedValue(locked({ status: "disabled" }));
    await changeMemberStatus(ORG, TARGET, "enable", 5, asStaff("bevox_support"));
    expect(m.lockActiveOwners).not.toHaveBeenCalled();
    expect(m.updateMemberStatus).toHaveBeenCalledWith("tx", ORG, TARGET, "active", {
      type: "staff",
      id: STAFF_ID,
    });
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.member_enabled",
      reason: "asked by the client",
    });
  });

  it("self: nobody disables themselves", async () => {
    m.lockMember.mockResolvedValue(locked({ membership_id: ME, role: "admin" }));
    const e = await refusal(changeMemberStatus(ORG, ME, "disable", 5, asAdmin));
    expect(e).toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "self" } });
    expectNothingWritten();
  });

  it("not_invited: an invited membership is cancelled, not disabled nor enabled", async () => {
    m.lockMember.mockResolvedValue(locked({ status: "invited" }));
    for (const action of ["disable", "enable"] as const) {
      const e = await refusal(changeMemberStatus(ORG, TARGET, action, 5, asAdmin));
      expect(e.details?.["reason"]).toBe("not_invited");
    }
    expectNothingWritten();
  });

  it("owner_only: an admin and staff support do not disable an owner", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner" }));
    for (const caller of [asAdmin, asStaff("bevox_support")]) {
      const e = await refusal(changeMemberStatus(ORG, TARGET, "disable", 5, caller));
      expect(e.details?.["reason"]).toBe("owner_only");
    }
    expectNothingWritten();
  });

  it("last_owner: the last active owner is not disabled; the partner key disables one of two", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner" }));
    m.lockActiveOwners.mockResolvedValue([TARGET]);
    const e = await refusal(changeMemberStatus(ORG, TARGET, "disable", 5, asOwner));
    expect(e.details?.["reason"]).toBe("last_owner");
    expectNothingWritten();
    m.lockActiveOwners.mockResolvedValue([TARGET, ME]);
    await changeMemberStatus(ORG, TARGET, "disable", 5, asPartner);
    expect(m.updateMemberStatus).toHaveBeenCalledWith("tx", ORG, TARGET, "disabled", {
      type: "partner",
      id: PARTNER,
    });
  });

  it("a stale revision is 409 with the current one", async () => {
    const e = await refusal(changeMemberStatus(ORG, TARGET, "disable", 2, asAdmin));
    expect(e).toMatchObject({
      code: "TEAM_VERSION_CONFLICT",
      details: { current_revision: 5 },
    });
    expectNothingWritten();
  });

  it("a status already the one asked writes nothing", async () => {
    await changeMemberStatus(ORG, TARGET, "enable", 5, asAdmin);
    m.lockMember.mockResolvedValue(locked({ status: "disabled" }));
    await changeMemberStatus(ORG, TARGET, "disable", 5, asAdmin);
    expectNothingWritten();
  });

  it("forbidden for the staff observer", async () => {
    const e = await refusal(
      changeMemberStatus(ORG, TARGET, "disable", 5, asStaff("bevox_observer")),
    );
    expect(e.code).toBe("FORBIDDEN");
  });
});

describe("invitations", () => {
  const RESULT = { membershipId: TARGET, personId: PERSON, invitationId: "i", status: "not_sent" };

  it("invites with the body's fields and the staff's reason, then answers the card", async () => {
    m.invite.mockResolvedValue(RESULT);
    const view = await inviteMember(
      ORG,
      {
        name: NAME,
        email: EMAIL,
        profile: "reception",
        business_function: "Desk",
        adjustments: { hide: ["faq.import"] },
      },
      asStaff("bevox_admin"),
    );
    const [org, author, input, deps, reason, authorize] = m.invite.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(author).toEqual(asStaff("bevox_admin").author);
    expect(input).toEqual({
      name: NAME,
      email: EMAIL,
      profileKeyOrId: "reception",
      businessFunction: "Desk",
      adjustments: { hide: ["faq.import"] },
    });
    expect(deps).toBeUndefined();
    expect(reason).toBe("asked by the client");
    expect(typeof authorize).toBe("function");
    expect(view.member.membership_id).toBe(TARGET);
  });

  it("the check of a new invitation: only an owner gives the role owner", async () => {
    m.invite.mockResolvedValue(RESULT);
    await inviteMember(ORG, { name: NAME, email: EMAIL, profile: "owner" }, asAdmin);
    const authorize = m.invite.mock.calls[0]![5] as (
      tx: unknown,
      existing: unknown,
      role: string,
    ) => Promise<void>;
    const e = await refusal(authorize("tx", null, "owner"));
    expect(e.details?.["reason"]).toBe("owner_only");
    await expect(authorize("tx", null, "operator")).resolves.toBeUndefined();
  });

  it("the check of an invitation again: judged on the stored membership, locked", async () => {
    m.invite.mockResolvedValue(RESULT);
    await inviteMember(ORG, { name: NAME, email: EMAIL, profile: "reception" }, asAdmin);
    const authorize = m.invite.mock.calls[0]![5] as (
      tx: unknown,
      existing: unknown,
      role: string,
    ) => Promise<void>;
    m.lockMember.mockResolvedValue(locked({ role: "owner", status: "invited" }));
    const e = await refusal(authorize("tx", { id: TARGET }, "operator"));
    expect(e.details?.["reason"]).toBe("owner_only");
    expect(m.lockMember).toHaveBeenCalledWith("tx", ORG, TARGET);
  });

  it("resend: the reason and the check (owner_only on an invited owner)", async () => {
    m.resend.mockResolvedValue(RESULT);
    await resendInvitation(ORG, TARGET, asStaff("bevox_support"));
    const [org, id, author, deps, options] = m.resend.mock.calls[0]!;
    expect([org, id, author, deps]).toEqual([
      ORG,
      TARGET,
      asStaff("bevox_support").author,
      undefined,
    ]);
    expect(options.reason).toBe("asked by the client");
    m.lockMember.mockResolvedValue(locked({ role: "owner", status: "invited" }));
    const e = await refusal(options.authorize("tx", { id: TARGET }));
    expect(e.details?.["reason"]).toBe("owner_only");
  });

  it("cancel: the check counts the owners under the team's lock", async () => {
    m.cancel.mockResolvedValue({ membershipId: TARGET, revoked: 0, failed: [] });
    await cancelInvitation(ORG, TARGET, asOwner);
    const options = m.cancel.mock.calls[0]![4];
    expect(options.reason).toBeNull();
    m.lockMember.mockResolvedValue(locked({ status: "invited" }));
    await options.authorize("tx", { id: TARGET });
    expect(m.lockActiveOwners).toHaveBeenCalledWith("tx", ORG);
  });

  it("cancel: the observer is refused in the check, before the owners are counted", async () => {
    m.cancel.mockResolvedValue({ membershipId: TARGET, revoked: 0, failed: [] });
    await cancelInvitation(ORG, TARGET, asStaff("bevox_observer"));
    const options = m.cancel.mock.calls[0]![4];
    m.lockMember.mockResolvedValue(locked({ status: "invited" }));
    const e = await refusal(options.authorize("tx", { id: TARGET }));
    expect(e.code).toBe("FORBIDDEN");
    expect(m.lockActiveOwners).not.toHaveBeenCalled();
  });
});

describe("getMe", () => {
  it("a login: its membership and the access stored", async () => {
    m.findMember.mockResolvedValue(
      row({ membership_id: ME, role: "admin", profile: platform("admin") }),
    );
    const view = await getMe(ORG, { membershipId: ME, partnerRequest: null });
    expect(m.findMember).toHaveBeenCalledWith(ORG, ME);
    expect(view.access.role).toBe("admin");
    expect(view.access.modules.map((x) => x.module)).toEqual([
      "agenda",
      "approvals",
      "autonomy",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
      "team",
    ]);
  });

  it("each platform profile: the areas of a business its role reaches, and no other", async () => {
    const answered = async (key: Key) => {
      const profile = platform(key);
      m.findMember.mockResolvedValue(
        row({ membership_id: ME, role: profile.role, profile, adjustments: {} }),
      );
      const view = await getMe(ORG, { membershipId: ME, partnerRequest: null });
      expect(view.access.role, key).toBe(profile.role);
      expect(
        view.access.modules.every((x) => x.hidden.length === 0 || x.module === "faq"),
        key,
      ).toBe(true);
      return view.access.modules.map((x) => x.module);
    };
    expect(await answered("owner")).toEqual([
      "agenda",
      "approvals",
      "autonomy",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
      "team",
    ]);
    expect(await answered("admin")).toEqual(await answered("owner"));
    expect(await answered("reception")).toEqual([
      "agenda",
      "approvals",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
    ]);
    expect(await answered("professional")).toEqual(["agenda", "diagnostic"]);
  });

  it("a profile of the organization that lists no area answers none, whatever its role", async () => {
    for (const role of ["owner", "admin", "operator", "professional_viewer"] as const) {
      m.findMember.mockResolvedValue(
        row({
          membership_id: ME,
          role,
          adjustments: {},
          profile: {
            id: ORG_PROFILE,
            key: null,
            name: "Own profile",
            role,
            modules: [{ module: "diagnostic", hidden: [] }],
          },
        }),
      );
      const view = await getMe(ORG, { membershipId: ME, partnerRequest: null });
      expect(
        view.access.modules.map((x) => x.module),
        role,
      ).toEqual(["diagnostic"]);
    }
  });

  it("a partner's person: the access crossed with what the partner asked", async () => {
    m.findMember.mockResolvedValue(
      row({ membership_id: ME, role: "admin", profile: platform("admin") }),
    );
    const view = await getMe(ORG, {
      membershipId: ME,
      partnerRequest: { role: "operator", modules: ["faq"] },
    });
    expect(view.access).toEqual({ role: "operator", modules: [{ module: "faq", hidden: [] }] });
  });
});

describe("linkProfessional", () => {
  const PROFESSIONAL = "00000000-0000-7000-8000-0000000000c7";
  const PREVIOUS = "00000000-0000-7000-8000-0000000000c8";

  it("links a free professional: the membership, then the professional, locked; the audit event", async () => {
    m.lockProfessional.mockResolvedValue({ id: PROFESSIONAL, membership_id: null });
    m.lockLinkedProfessional.mockResolvedValue(null);
    const view = await linkProfessional(ORG, TARGET, PROFESSIONAL, asAdmin);
    expect(m.lockMember).toHaveBeenCalledWith("tx", ORG, TARGET);
    expect(m.lockProfessional).toHaveBeenCalledWith("tx", ORG, PROFESSIONAL);
    expect(m.lockMember.mock.invocationCallOrder[0]).toBeLessThan(
      m.lockProfessional.mock.invocationCallOrder[0]!,
    );
    expect(m.setProfessionalMembership.mock.calls).toEqual([["tx", ORG, PROFESSIONAL, TARGET]]);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: TARGET,
        action: "team.professional_linked",
        reason: null,
        before: { professional_id: null },
        after: { professional_id: PROFESSIONAL },
      },
      asAdmin.author,
    );
    // The link is the professional's row: the membership is not written.
    expect(m.updateMember).not.toHaveBeenCalled();
    expect(m.updateMemberStatus).not.toHaveBeenCalled();
    expect(view.member.membership_id).toBe(TARGET);
    expectNoPersonalData();
  });

  it("relinks: the previous professional is unlinked first, in the same transaction", async () => {
    m.lockProfessional.mockResolvedValue({ id: PROFESSIONAL, membership_id: null });
    m.lockLinkedProfessional.mockResolvedValue(PREVIOUS);
    await linkProfessional(ORG, TARGET, PROFESSIONAL, asStaff("bevox_support"));
    expect(m.setProfessionalMembership.mock.calls).toEqual([
      ["tx", ORG, PREVIOUS, null],
      ["tx", ORG, PROFESSIONAL, TARGET],
    ]);
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.professional_linked",
      reason: "asked by the client",
      before: { professional_id: PREVIOUS },
      after: { professional_id: PROFESSIONAL },
    });
  });

  it("another organization's or an unknown professional is 404, nothing written", async () => {
    m.lockProfessional.mockResolvedValue(null);
    const e = await refusal(linkProfessional(ORG, TARGET, PROFESSIONAL, asAdmin));
    expect(e.code).toBe("NOT_FOUND");
    expectNothingWritten();
  });

  it("professional_linked: linked to another membership; nothing written", async () => {
    m.lockProfessional.mockResolvedValue({ id: PROFESSIONAL, membership_id: OTHER_OWNER });
    const e = await refusal(linkProfessional(ORG, TARGET, PROFESSIONAL, asAdmin));
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      details: { reason: "professional_linked", professional_id: PROFESSIONAL },
    });
    expectNothingWritten();
  });

  it("the professional already linked to this membership: nothing written", async () => {
    m.lockProfessional.mockResolvedValue({ id: PROFESSIONAL, membership_id: TARGET });
    await linkProfessional(ORG, TARGET, PROFESSIONAL, asAdmin);
    expectNothingWritten();
    expect(m.findMember).toHaveBeenCalledWith(ORG, TARGET);
  });

  it("owner_only on an owner's membership; forbidden for the observer; 404 for another's membership", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner" }));
    let e = await refusal(linkProfessional(ORG, TARGET, PROFESSIONAL, asAdmin));
    expect(e.details?.["reason"]).toBe("owner_only");
    e = await refusal(linkProfessional(ORG, TARGET, PROFESSIONAL, asStaff("bevox_observer")));
    expect(e.code).toBe("FORBIDDEN");
    m.lockMember.mockResolvedValue(null);
    e = await refusal(linkProfessional(ORG, TARGET, PROFESSIONAL, asOwner));
    expect(e.code).toBe("NOT_FOUND");
    expect(m.lockProfessional).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});

describe("unlinkProfessional", () => {
  const PROFESSIONAL = "00000000-0000-7000-8000-0000000000c7";

  it("unlinks the linked professional, with the audit event", async () => {
    m.lockLinkedProfessional.mockResolvedValue(PROFESSIONAL);
    await unlinkProfessional(ORG, TARGET, asOwner);
    expect(m.setProfessionalMembership.mock.calls).toEqual([["tx", ORG, PROFESSIONAL, null]]);
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: TARGET,
        action: "team.professional_unlinked",
        reason: null,
        before: { professional_id: PROFESSIONAL },
        after: { professional_id: null },
      },
      asOwner.author,
    );
  });

  it("nothing linked: nothing written, the card answered", async () => {
    m.lockLinkedProfessional.mockResolvedValue(null);
    const view = await unlinkProfessional(ORG, TARGET, asAdmin);
    expectNothingWritten();
    expect(view.member.membership_id).toBe(TARGET);
  });

  it("owner_only on an owner's membership", async () => {
    m.lockMember.mockResolvedValue(locked({ role: "owner" }));
    const e = await refusal(unlinkProfessional(ORG, TARGET, asStaff("bevox_support")));
    expect(e.details?.["reason"]).toBe("owner_only");
    expect(m.lockLinkedProfessional).not.toHaveBeenCalled();
  });
});

describe("listProfessionals", () => {
  const PROFESSIONAL = "00000000-0000-7000-8000-0000000000c7";
  const rows = [
    {
      id: PROFESSIONAL,
      name: "Test Doctor",
      role_type: "provider",
      is_active: true,
      is_bookable: true,
      membership_id: null,
    },
  ];

  it("reads the organization's professionals; unlinked=true asks only the unlinked ones", async () => {
    m.listTeamProfessionals.mockResolvedValue(rows);
    expect(await listProfessionals(ORG, {})).toEqual(rows);
    expect(m.listTeamProfessionals).toHaveBeenLastCalledWith(ORG, { unlinkedOnly: false });
    await listProfessionals(ORG, { unlinked: true });
    expect(m.listTeamProfessionals).toHaveBeenLastCalledWith(ORG, { unlinkedOnly: true });
    await listProfessionals(ORG, { unlinked: false });
    expect(m.listTeamProfessionals).toHaveBeenLastCalledWith(ORG, { unlinkedOnly: false });
    expect(m.lockMember).not.toHaveBeenCalled();
    expect(m.lockProfessional).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});

describe("searchPerson", () => {
  const OTHER_ORG = "00000000-0000-7000-8000-0000000000c2";

  it("the person and its memberships in every organization, each with its effective access", async () => {
    m.findPersonForStaff.mockResolvedValue({
      id: PERSON,
      name: NAME,
      email: EMAIL,
      phone: PHONE,
      login_linked: true,
    });
    m.listPersonMemberships.mockResolvedValue([
      {
        organization_id: ORG,
        organization_name: "Example A",
        membership_id: TARGET,
        role: "operator",
        status: "active",
        business_function: "Desk",
        adjustments: { hide: ["faq.audit"] },
        profile: platform("reception"),
      },
      {
        organization_id: OTHER_ORG,
        organization_name: "Example B",
        membership_id: ME,
        role: "admin",
        status: "invited",
        business_function: null,
        adjustments: {},
        profile: platform("admin"),
      },
    ]);
    const view = await searchPerson({ email: EMAIL });
    expect(m.findPersonForStaff).toHaveBeenCalledWith({ email: EMAIL });
    expect(m.listPersonMemberships).toHaveBeenCalledWith(PERSON);
    expect(view.person.id).toBe(PERSON);
    expect(view.memberships.map((x) => x.membership.organization_id)).toEqual([ORG, OTHER_ORG]);
    expect(view.memberships[0]!.access.role).toBe("operator");
    expect(view.memberships[0]!.access.modules.find((x) => x.module === "faq")!.hidden).toContain(
      "faq.audit",
    );
    expect(view.memberships[1]!.access.modules.map((x) => x.module)).toEqual([
      "agenda",
      "approvals",
      "autonomy",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
      "team",
    ]);
  });

  it("by id too; 404 when nobody matches, without the e-mail", async () => {
    m.findPersonForStaff.mockResolvedValue(null);
    const e = await refusal(searchPerson({ email: EMAIL }));
    expect(e.code).toBe("NOT_FOUND");
    await refusal(searchPerson({ personId: PERSON }));
    expect(m.findPersonForStaff).toHaveBeenLastCalledWith({ personId: PERSON });
    expect(m.listPersonMemberships).not.toHaveBeenCalled();
  });
});
