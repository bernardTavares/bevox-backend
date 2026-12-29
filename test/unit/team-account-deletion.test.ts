/**
 * Unit — the deletion of a person's account
 * (src/modules/team/account-deletion.ts).
 *
 * The plan (`planAccountDeletion`, pure), one case per kind of membership:
 *  - an owner that is the only active owner of an organization that has no
 *    partner and is active or suspended: the organization is disabled;
 *  - an owner next to another active owner, an admin, a receptionist, a
 *    professional: the membership ends and the organization stays;
 *  - a partner's organization is never disabled, nor one already disabled or
 *    deleted;
 *  - an invitation not accepted is cancelled, unless a partner's person
 *    points at its membership;
 *  - a membership already disabled is not part of it.
 *
 * The comparison with what the person confirmed (`confirmsPlan`): the same
 * organizations, whatever the order; one missing or one too many is a
 * mismatch.
 *
 * The deletion itself (`deleteAccount`), with the repositories mocked:
 *  - the order of the locks: the person, its memberships, the team's lock of
 *    each organization it is an active owner of by organization id, those
 *    organizations' rows, and only then the read the plan is made of;
 *  - a confirmation that does not match writes nothing (409
 *    `deletion_plan_changed`);
 *  - the writes, in order: invitations cancelled, memberships ended with
 *    their audit event, organizations disabled, the person erased;
 *  - the three origins and their authors; an account already deleted; no
 *    person; the identity provider's confirmation;
 *  - after the commit: the cancelled invitations revoked at the identity
 *    provider, the organizations' cache dropped, one log line with ids and
 *    counts, and none of it able to fail the deletion.
 *
 * And the statements of the members repository a deletion sends
 * (src/modules/team/members.repository.ts), with the database handle as a
 * recorder: the person's memberships locked in the order of their ids, the
 * read the plan is made of, a membership ended, and what the person did in
 * each organization erased; and the count of an organization's active owners
 * under the team's lock. In both counts a person whose account was deleted is
 * never an active owner.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as MembersRepository from "@/modules/team/members.repository.js";
import type { AccountDeletionFactRow } from "@/modules/team/members.repository.js";

const m = vi.hoisted(() => ({
  lockPersonForDeletion: vi.fn(),
  erasePerson: vi.fn(),
  confirmProviderDeletion: vi.fn(),
  lockPersonMemberships: vi.fn(),
  lockActiveOwners: vi.fn(),
  readAccountDeletionFacts: vi.fn(),
  endMembershipOfDeletedAccount: vi.fn(),
  clearBusinessFunctions: vi.fn(),
  lockOrganizationRows: vi.fn(),
  invalidateOrganizationCache: vi.fn(),
  disableOrganizationLeftWithoutOwner: vi.fn(),
  recordCancellation: vi.fn(),
  revokeCancelledAtClerk: vi.fn(),
  writeAuditEvent: vi.fn(),
  committed: { value: false },
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    transaction: async (fn: (tx: unknown) => unknown) => {
      m.committed.value = false;
      const result = await fn("tx");
      m.committed.value = true;
      return result;
    },
  }),
}));
vi.mock("@/modules/team/repository.js", () => ({
  lockPersonForDeletion: m.lockPersonForDeletion,
  erasePerson: m.erasePerson,
  confirmProviderDeletion: m.confirmProviderDeletion,
}));
vi.mock("@/modules/team/members.repository.js", () => ({
  lockPersonMemberships: m.lockPersonMemberships,
  lockActiveOwners: m.lockActiveOwners,
  readAccountDeletionFacts: m.readAccountDeletionFacts,
  endMembershipOfDeletedAccount: m.endMembershipOfDeletedAccount,
  clearBusinessFunctions: m.clearBusinessFunctions,
}));
vi.mock("@/modules/organizations/repository.js", () => ({
  lockOrganizationRows: m.lockOrganizationRows,
  invalidateOrganizationCache: m.invalidateOrganizationCache,
}));
vi.mock("@/modules/organizations/lifecycle.js", () => ({
  disableOrganizationLeftWithoutOwner: m.disableOrganizationLeftWithoutOwner,
}));
vi.mock("@/modules/team/invitations.js", () => ({
  recordCancellation: m.recordCancellation,
  revokeCancelledAtClerk: m.revokeCancelledAtClerk,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import {
  ACCOUNT_DELETED_REASON,
  type AccountDeletionDeps,
  confirmsPlan,
  deleteAccount,
  pendingInvitationCount,
  planAccountDeletion,
  readAccountDeletionPlan,
} from "@/modules/team/account-deletion.js";

const PERSON = "00000000-0000-7000-8000-0000000000a1";
const CLERK = "user_test_example";
// Organization ids in order: A < B < C < D.
const ORG_A = "00000000-0000-7000-8000-0000000000c1";
const ORG_B = "00000000-0000-7000-8000-0000000000c2";
const ORG_C = "00000000-0000-7000-8000-0000000000c3";
const ORG_D = "00000000-0000-7000-8000-0000000000c4";
const M_A = "00000000-0000-7000-8000-0000000000b1";
const M_B = "00000000-0000-7000-8000-0000000000b2";
const M_C = "00000000-0000-7000-8000-0000000000b3";
const M_D = "00000000-0000-7000-8000-0000000000b4";
const SECRET_NAME = "Private Testname";
const SECRET_EMAIL = "private.person@example.com";

function fact(over: Partial<AccountDeletionFactRow> = {}): AccountDeletionFactRow {
  return {
    membership_id: M_A,
    organization_id: ORG_A,
    organization_name: "Example A",
    organization_status: "active",
    partner_owned: false,
    role: "owner",
    status: "active",
    other_active_owners: 0,
    other_active_members: 0,
    open_invitation: false,
    partner_person: false,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

describe("planAccountDeletion", () => {
  it("the only active owner, with other active people: the organization is disabled", () => {
    const plan = planAccountDeletion([fact({ other_active_members: 3 })]);
    expect(plan.memberships).toEqual([
      {
        membership_id: M_A,
        organization: { id: ORG_A, name: "Example A", status: "active" },
        effect: "organization_disabled",
        other_active_members: 3,
      },
    ]);
    expect(plan.disabledOrganizationIds).toEqual([ORG_A]);
  });

  it("the only active owner, alone in the organization: the organization is disabled", () => {
    const plan = planAccountDeletion([fact()]);
    expect(plan.memberships[0]).toMatchObject({
      effect: "organization_disabled",
      other_active_members: 0,
    });
    expect(plan.disabledOrganizationIds).toEqual([ORG_A]);
  });

  it("an owner next to another active owner: only the membership ends", () => {
    const plan = planAccountDeletion([fact({ other_active_owners: 1, other_active_members: 1 })]);
    expect(plan.memberships[0]).toMatchObject({ effect: "membership_ends" });
    expect(plan.disabledOrganizationIds).toEqual([]);
  });

  it.each(["admin", "operator", "professional_viewer"] as const)(
    "a member with the role %s: only the membership ends, even with no owner there",
    (role) => {
      const plan = planAccountDeletion([fact({ role, other_active_owners: 0 })]);
      expect(plan.memberships[0]).toMatchObject({ effect: "membership_ends" });
      expect(plan.disabledOrganizationIds).toEqual([]);
    },
  );

  it("a partner's organization is never disabled, even with its only owner leaving", () => {
    const plan = planAccountDeletion([fact({ partner_owned: true })]);
    expect(plan.memberships[0]).toMatchObject({ effect: "membership_ends" });
    expect(plan.disabledOrganizationIds).toEqual([]);
  });

  it("a suspended organization whose only owner leaves is disabled", () => {
    const plan = planAccountDeletion([fact({ organization_status: "suspended" })]);
    expect(plan.memberships[0]).toMatchObject({
      effect: "organization_disabled",
      organization: { status: "suspended" },
    });
    expect(plan.disabledOrganizationIds).toEqual([ORG_A]);
  });

  it.each(["disabled", "deleted"])(
    "an organization already %s is not disabled again: the membership just ends",
    (organization_status) => {
      const plan = planAccountDeletion([fact({ organization_status })]);
      expect(plan.memberships[0]).toMatchObject({ effect: "membership_ends" });
      expect(plan.disabledOrganizationIds).toEqual([]);
    },
  );

  it("several organizations: each with its own effect, and the ids to disable sorted", () => {
    const plan = planAccountDeletion([
      fact({ membership_id: M_C, organization_id: ORG_C, organization_name: "Example C" }),
      fact({
        membership_id: M_B,
        organization_id: ORG_B,
        organization_name: "Example B",
        role: "admin",
      }),
      fact({ membership_id: M_A, organization_id: ORG_A, organization_name: "Example A" }),
      fact({
        membership_id: M_D,
        organization_id: ORG_D,
        organization_name: "Example D",
        other_active_owners: 2,
      }),
    ]);
    // In the order read.
    expect(plan.memberships.map((item) => [item.organization.id, item.effect])).toEqual([
      [ORG_C, "organization_disabled"],
      [ORG_B, "membership_ends"],
      [ORG_A, "organization_disabled"],
      [ORG_D, "membership_ends"],
    ]);
    expect(plan.disabledOrganizationIds).toEqual([ORG_A, ORG_C]);
  });

  it("an invitation not accepted is cancelled; it never makes the person an owner", () => {
    const plan = planAccountDeletion([
      fact({ status: "invited", role: "owner", open_invitation: true }),
      fact({
        membership_id: M_B,
        organization_id: ORG_B,
        status: "invited",
        role: "admin",
        open_invitation: false,
      }),
    ]);
    expect(plan.memberships).toEqual([]);
    expect(plan.disabledOrganizationIds).toEqual([]);
    expect(plan.invitations).toEqual([
      { membership_id: M_A, organization_id: ORG_A, organization_status: "active", open: true },
      { membership_id: M_B, organization_id: ORG_B, organization_status: "active", open: false },
    ]);
    expect(plan.keptInvitations).toEqual([]);
  });

  it("an invitation whose membership a partner's person points at is kept", () => {
    const plan = planAccountDeletion([
      fact({ status: "invited", role: "admin", open_invitation: true, partner_person: true }),
    ]);
    expect(plan.invitations).toEqual([]);
    expect(plan.keptInvitations).toEqual([{ membership_id: M_A, organization_id: ORG_A }]);
  });

  it("a membership already disabled is not part of the plan", () => {
    const plan = planAccountDeletion([fact({ status: "disabled" })]);
    expect(plan).toEqual({
      memberships: [],
      invitations: [],
      keptInvitations: [],
      disabledOrganizationIds: [],
    });
  });

  it("a person in no organization: an empty plan", () => {
    expect(planAccountDeletion([])).toEqual({
      memberships: [],
      invitations: [],
      keptInvitations: [],
      disabledOrganizationIds: [],
    });
  });
});

describe("pendingInvitationCount", () => {
  it("counts the open invitations that will be cancelled, in organizations not deleted", () => {
    const plan = planAccountDeletion([
      fact({ status: "invited", role: "admin", open_invitation: true }),
      fact({
        membership_id: M_B,
        organization_id: ORG_B,
        status: "invited",
        role: "admin",
        open_invitation: false,
      }),
      fact({
        membership_id: M_C,
        organization_id: ORG_C,
        status: "invited",
        role: "admin",
        open_invitation: true,
        partner_person: true,
      }),
      // Open, but in a deleted organization: the person never sees it.
      fact({
        membership_id: M_D,
        organization_id: ORG_D,
        organization_status: "deleted",
        status: "invited",
        role: "admin",
        open_invitation: true,
      }),
    ]);
    // Three are cancelled; one of them is what the person sees as pending.
    expect(plan.invitations).toHaveLength(3);
    expect(pendingInvitationCount(plan)).toBe(1);
  });
});

describe("confirmsPlan", () => {
  const plan = planAccountDeletion([
    fact(),
    fact({ membership_id: M_B, organization_id: ORG_B }),
    fact({ membership_id: M_C, organization_id: ORG_C, role: "admin" }),
  ]);

  it("the same organizations, in any order", () => {
    expect(confirmsPlan(plan, [ORG_A, ORG_B])).toBe(true);
    expect(confirmsPlan(plan, [ORG_B, ORG_A])).toBe(true);
  });

  it("ignores the letter case of an id, and a repeated one", () => {
    expect(confirmsPlan(plan, [ORG_A.toUpperCase(), ORG_B, ORG_B])).toBe(true);
  });

  it("one missing is a mismatch", () => {
    expect(confirmsPlan(plan, [ORG_A])).toBe(false);
    expect(confirmsPlan(plan, [])).toBe(false);
  });

  it("one too many is a mismatch, an organization the person just leaves included", () => {
    expect(confirmsPlan(plan, [ORG_A, ORG_B, ORG_C])).toBe(false);
    expect(confirmsPlan(plan, [ORG_A, ORG_B, ORG_D])).toBe(false);
  });

  it("nothing to disable is confirmed by an empty list only", () => {
    const empty = planAccountDeletion([fact({ role: "admin" })]);
    expect(confirmsPlan(empty, [])).toBe(true);
    expect(confirmsPlan(empty, [ORG_A])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The deletion
// ---------------------------------------------------------------------------

const steps: string[] = [];
const lines: Array<{ level: string; args: unknown[] }> = [];

function deps(): AccountDeletionDeps {
  return {
    clerk: null,
    log: {
      info: ((...args: unknown[]) => void lines.push({ level: "info", args })) as never,
      warn: ((...args: unknown[]) => void lines.push({ level: "warn", args })) as never,
    },
  };
}

function person(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: PERSON, has_login: true, deletion: null, ...over };
}

/** Each mocked step records its name (and what it was about) when it runs. */
function record<T>(name: string, result: T) {
  return async (...args: unknown[]): Promise<T> => {
    const about = args
      .slice(1)
      .map((arg) =>
        typeof arg === "string"
          ? arg
          : Array.isArray(arg)
            ? arg.join(",")
            : arg && typeof arg === "object" && "organizationId" in arg
              ? String((arg as { organizationId: unknown }).organizationId)
              : "",
      )
      .filter((text) => text.length > 0)
      .join(" ");
    steps.push(about.length > 0 ? `${name} ${about}` : name);
    return result;
  };
}

/** The memberships the person's rows are locked as: what the facts say, without the organization's. */
function lockedOf(facts: AccountDeletionFactRow[]): Array<Record<string, unknown>> {
  return facts.map((f) => ({
    membership_id: f.membership_id,
    organization_id: f.organization_id,
    role: f.role,
    status: f.status,
  }));
}

function arrange(facts: AccountDeletionFactRow[], who: Record<string, unknown> | null = person()) {
  m.lockPersonForDeletion.mockImplementation(record("lock person", who));
  m.lockPersonMemberships.mockImplementation(record("lock memberships", lockedOf(facts)));
  m.lockActiveOwners.mockImplementation(record("team lock", []));
  m.lockOrganizationRows.mockImplementation(record("lock organizations", undefined));
  m.readAccountDeletionFacts.mockImplementation(record("read facts", facts));
  m.recordCancellation.mockImplementation(async (_tx, organizationId, membership) => {
    steps.push(`cancel ${String(organizationId)}`);
    return {
      organizationId,
      membershipId: (membership as { id: string }).id,
      rows: [{ id: "row-1", clerk_invitation_id: "inv_test_1" }],
    };
  });
  m.endMembershipOfDeletedAccount.mockImplementation(record("end membership", true));
  m.writeAuditEvent.mockImplementation(async (_tx, event) => {
    steps.push(`audit ${(event as { action: string }).action}`);
  });
  m.disableOrganizationLeftWithoutOwner.mockImplementation(record("disable organization", true));
  m.clearBusinessFunctions.mockImplementation(record("clear functions", 0));
  m.erasePerson.mockImplementation(record("erase person", true));
  m.confirmProviderDeletion.mockImplementation(record("confirm provider", true));
  m.revokeCancelledAtClerk.mockImplementation(async () => {
    steps.push(m.committed.value ? "revoke at provider (after commit)" : "revoke at provider");
    return { membershipId: M_A, revoked: 1, failed: [] };
  });
  m.invalidateOrganizationCache.mockImplementation(async (id: string) => {
    steps.push(m.committed.value ? `drop cache ${id} (after commit)` : `drop cache ${id}`);
  });
}

beforeEach(() => {
  for (const mock of Object.values(m)) {
    if (typeof mock === "function") mock.mockReset();
  }
  m.committed.value = false;
  steps.length = 0;
  lines.length = 0;
});

describe("deleteAccount, the locks and the order of the writes", () => {
  const FACTS = [
    // Read by organization name, not by id: the locks must sort for themselves.
    fact({ membership_id: M_C, organization_id: ORG_C, organization_name: "Alpha" }),
    fact({
      membership_id: M_A,
      organization_id: ORG_A,
      organization_name: "Beta",
      other_active_owners: 1,
    }),
    // An owner here too, next to two others: the three organizations it owns
    // are read in an order that is neither that of their ids nor its reverse.
    fact({
      membership_id: M_B,
      organization_id: ORG_B,
      organization_name: "Gamma",
      other_active_owners: 2,
    }),
    fact({
      membership_id: M_D,
      organization_id: ORG_D,
      organization_name: "Omega",
      status: "invited",
      role: "admin",
      open_invitation: true,
    }),
  ];

  it("locks the person, its memberships, the team of each organization it owns by id, those rows, then reads and writes", async () => {
    arrange(FACTS);

    const result = await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_C] },
      deps(),
    );

    expect(steps).toEqual([
      "lock person",
      "lock memberships " + PERSON,
      // Only where the person is an active owner (not where it is invited),
      // by organization id.
      "team lock " + ORG_A,
      "team lock " + ORG_B,
      "team lock " + ORG_C,
      `lock organizations ${ORG_A},${ORG_B},${ORG_C}`,
      "read facts " + PERSON,
      "cancel " + ORG_D,
      // The memberships end by membership id.
      "end membership " + ORG_A,
      "audit team.member_account_deleted",
      "end membership " + ORG_B,
      "audit team.member_account_deleted",
      "end membership " + ORG_C,
      "audit team.member_account_deleted",
      "disable organization " + ORG_C,
      "clear functions " + PERSON,
      "erase person",
      "revoke at provider (after commit)",
      `drop cache ${ORG_C} (after commit)`,
    ]);
    expect(m.lockPersonForDeletion).toHaveBeenCalledWith("tx", { personId: PERSON });
    expect(result).toEqual({
      outcome: "deleted",
      personId: PERSON,
      state: "pending",
      origin: "self",
      membershipsEnded: 3,
      organizationsDisabled: [ORG_C],
      invitationsCancelled: 1,
      invitationsKept: 0,
      providerConfirmed: false,
    });
  });

  it("a confirmation that is not the plan writes nothing: 409 deletion_plan_changed", async () => {
    for (const confirmed of [[], [ORG_A], [ORG_A, ORG_C], [ORG_B]]) {
      steps.length = 0;
      arrange(FACTS);

      await expect(
        deleteAccount(
          { origin: "self", personId: PERSON, confirmedOrganizationIds: confirmed },
          deps(),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        httpStatus: 409,
        details: { reason: "deletion_plan_changed" },
      });

      // Compared under the locks, before any write.
      expect(steps.at(-1)).toBe("read facts " + PERSON);
      for (const write of [
        m.recordCancellation,
        m.endMembershipOfDeletedAccount,
        m.writeAuditEvent,
        m.disableOrganizationLeftWithoutOwner,
        m.clearBusinessFunctions,
        m.erasePerson,
        m.revokeCancelledAtClerk,
        m.invalidateOrganizationCache,
      ]) {
        expect(write).not.toHaveBeenCalled();
      }
    }
  });

  it("the refusal names no organization", async () => {
    arrange(FACTS);
    const err = (await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [] },
      deps(),
    ).catch((e: unknown) => e)) as { details: unknown; message: string };
    expect(err.details).toEqual({ reason: "deletion_plan_changed" });
    expect(err.message).not.toContain(ORG_C);
  });

  it("an owner of nothing takes no team lock and no organization row", async () => {
    arrange([fact({ role: "admin" })]);
    await deleteAccount({ origin: "self", personId: PERSON, confirmedOrganizationIds: [] }, deps());
    expect(m.lockActiveOwners).not.toHaveBeenCalled();
    expect(m.lockOrganizationRows).not.toHaveBeenCalled();
    expect(m.disableOrganizationLeftWithoutOwner).not.toHaveBeenCalled();
    expect(m.invalidateOrganizationCache).not.toHaveBeenCalled();
  });

  it("an organization the last guard does not disable is not reported as disabled", async () => {
    arrange([fact()]);
    m.disableOrganizationLeftWithoutOwner.mockResolvedValue(false);
    const result = await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_A] },
      deps(),
    );
    expect(result.organizationsDisabled).toEqual([]);
    expect(m.invalidateOrganizationCache).not.toHaveBeenCalled();
  });

  it("an invitation a partner's person holds is kept and counted", async () => {
    arrange([
      fact({ status: "invited", role: "admin", open_invitation: true, partner_person: true }),
      fact({
        membership_id: M_B,
        organization_id: ORG_B,
        status: "invited",
        role: "admin",
        open_invitation: true,
      }),
    ]);
    // The cancellation's own check says the same of one more.
    m.recordCancellation.mockResolvedValue(null);

    const result = await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [] },
      deps(),
    );

    expect(m.recordCancellation).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ invitationsCancelled: 0, invitationsKept: 2 });
    expect(m.revokeCancelledAtClerk).not.toHaveBeenCalled();
  });
});

describe("deleteAccount, the origins", () => {
  it("self: the author is the person's own membership in each organization", async () => {
    arrange([fact(), fact({ membership_id: M_B, organization_id: ORG_B, role: "admin" })]);

    await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_A] },
      deps(),
    );

    expect(m.endMembershipOfDeletedAccount).toHaveBeenCalledWith("tx", {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { type: "user", id: M_A },
    });
    expect(m.endMembershipOfDeletedAccount).toHaveBeenCalledWith("tx", {
      organizationId: ORG_B,
      membershipId: M_B,
      author: { type: "user", id: M_B },
    });
    expect(m.writeAuditEvent).toHaveBeenCalledWith(
      "tx",
      {
        organizationId: ORG_B,
        entityType: "membership",
        entityId: M_B,
        action: "team.member_account_deleted",
        before: { status: "active" },
        after: { status: "disabled", origin: "self" },
      },
      { kind: "user", userId: M_B },
    );
    expect(m.disableOrganizationLeftWithoutOwner).toHaveBeenCalledWith("tx", {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { kind: "user", userId: M_A },
    });
    expect(m.erasePerson).toHaveBeenCalledWith("tx", {
      personId: PERSON,
      origin: "self",
      providerConfirmed: false,
    });
  });

  it("self: a cancelled invitation is by the person, with the fixed reason", async () => {
    arrange([fact({ status: "invited", role: "admin", open_invitation: true })]);
    await deleteAccount({ origin: "self", personId: PERSON, confirmedOrganizationIds: [] }, deps());
    expect(m.recordCancellation).toHaveBeenCalledWith(
      "tx",
      ORG_A,
      { id: M_A, person_id: PERSON },
      { kind: "user", userId: M_A },
      ACCOUNT_DELETED_REASON,
    );
    expect(ACCOUNT_DELETED_REASON).toBe("account_deleted");
  });

  it("provider: found by the login, nothing to confirm, the author is the system, confirmed at once", async () => {
    arrange([fact()]);

    const result = await deleteAccount({ origin: "provider", clerkUserId: CLERK }, deps());

    expect(m.lockPersonForDeletion).toHaveBeenCalledWith("tx", { clerkUserId: CLERK });
    expect(m.endMembershipOfDeletedAccount).toHaveBeenCalledWith("tx", {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { type: "system", id: null },
    });
    expect(m.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      after: { status: "disabled", origin: "provider" },
    });
    expect(m.writeAuditEvent.mock.calls[0]![2]).toEqual({ kind: "system" });
    expect(m.disableOrganizationLeftWithoutOwner).toHaveBeenCalledWith("tx", {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { kind: "system" },
    });
    expect(m.erasePerson).toHaveBeenCalledWith("tx", {
      personId: PERSON,
      origin: "provider",
      providerConfirmed: true,
    });
    expect(result).toMatchObject({
      outcome: "deleted",
      state: "deleted",
      origin: "provider",
      organizationsDisabled: [ORG_A],
      providerConfirmed: true,
    });
  });

  it("operator: the author is the command line, and the login is left to be deleted", async () => {
    arrange([fact()]);

    const result = await deleteAccount({ origin: "operator", personId: PERSON }, deps());

    expect(m.writeAuditEvent.mock.calls[0]![2]).toEqual({ kind: "cli" });
    expect(m.disableOrganizationLeftWithoutOwner).toHaveBeenCalledWith("tx", {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { kind: "cli" },
    });
    expect(m.endMembershipOfDeletedAccount.mock.calls[0]![1]).toMatchObject({
      author: { type: "system", id: null },
    });
    expect(m.erasePerson).toHaveBeenCalledWith("tx", {
      personId: PERSON,
      origin: "operator",
      providerConfirmed: false,
    });
    expect(result).toMatchObject({ outcome: "deleted", state: "pending", origin: "operator" });
  });

  it("a person that never had a login has nothing left at the identity provider", async () => {
    arrange([], person({ has_login: false }));
    const result = await deleteAccount({ origin: "operator", personId: PERSON }, deps());
    expect(m.erasePerson).toHaveBeenCalledWith("tx", {
      personId: PERSON,
      origin: "operator",
      providerConfirmed: true,
    });
    expect(result).toMatchObject({ outcome: "deleted", state: "deleted" });
  });
});

describe("deleteAccount, a person that is not there or already deleted", () => {
  it("no person: nothing is locked further and nothing written", async () => {
    arrange([], null);
    const result = await deleteAccount({ origin: "provider", clerkUserId: CLERK }, deps());
    expect(result).toEqual({
      outcome: "no_person",
      personId: null,
      state: null,
      origin: "provider",
      membershipsEnded: 0,
      organizationsDisabled: [],
      invitationsCancelled: 0,
      invitationsKept: 0,
      providerConfirmed: false,
    });
    expect(steps).toEqual(["lock person"]);
  });

  it.each(["pending", "deleted"] as const)(
    "self on an account already deleted (%s): the state, nothing compared, nothing written",
    async (deletion) => {
      arrange([fact()], person({ deletion }));
      const result = await deleteAccount(
        // Whatever is confirmed: the first deletion stands.
        { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_D] },
        deps(),
      );
      expect(result).toMatchObject({
        outcome: "already_deleted",
        personId: PERSON,
        state: deletion,
        membershipsEnded: 0,
        providerConfirmed: false,
      });
      expect(steps).toEqual(["lock person"]);
    },
  );

  it("the provider's event after the deletion records the confirmation, and nothing else", async () => {
    arrange([fact()], person({ deletion: "pending" }));
    const result = await deleteAccount({ origin: "provider", clerkUserId: CLERK }, deps());
    expect(steps).toEqual(["lock person", "confirm provider " + PERSON]);
    expect(result).toMatchObject({
      outcome: "already_deleted",
      state: "deleted",
      providerConfirmed: true,
    });
  });

  it("the provider's event for a deletion already confirmed writes nothing", async () => {
    arrange([fact()], person({ deletion: "deleted" }));
    const result = await deleteAccount({ origin: "provider", clerkUserId: CLERK }, deps());
    expect(steps).toEqual(["lock person"]);
    expect(result).toMatchObject({
      outcome: "already_deleted",
      state: "deleted",
      providerConfirmed: false,
    });
  });
});

describe("deleteAccount, after the commit", () => {
  it("a failure to revoke or to drop the cache does not fail the deletion", async () => {
    arrange([fact(), fact({ membership_id: M_B, organization_id: ORG_B, status: "invited" })]);
    m.revokeCancelledAtClerk.mockRejectedValue(new Error(`boom ${SECRET_EMAIL}`));
    m.invalidateOrganizationCache.mockRejectedValue(new Error(`boom ${SECRET_NAME}`));

    const result = await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_A] },
      deps(),
    );

    expect(result).toMatchObject({ outcome: "deleted", organizationsDisabled: [ORG_A] });
    const warnings = lines.filter((line) => line.level === "warn");
    expect(warnings).toHaveLength(2);
    expect(JSON.stringify(lines)).not.toContain(SECRET_EMAIL);
    expect(JSON.stringify(lines)).not.toContain(SECRET_NAME);
  });

  it("one log line with ids and counts only", async () => {
    arrange([fact(), fact({ membership_id: M_B, organization_id: ORG_B, status: "invited" })]);
    await deleteAccount(
      { origin: "self", personId: PERSON, confirmedOrganizationIds: [ORG_A] },
      deps(),
    );
    const info = lines.filter((line) => line.level === "info");
    expect(info).toHaveLength(1);
    expect(info[0]!.args[0]).toEqual({
      person_id: PERSON,
      origin: "self",
      outcome: "deleted",
      state: "pending",
      memberships_ended: 1,
      organizations_disabled: [ORG_A],
      invitations_cancelled: 1,
      invitations_kept: 0,
    });
  });

  it("the cancelled invitations are revoked with the identity provider given", async () => {
    arrange([fact({ status: "invited", role: "admin", open_invitation: true })]);
    const given = deps();
    await deleteAccount({ origin: "self", personId: PERSON, confirmedOrganizationIds: [] }, given);
    expect(m.revokeCancelledAtClerk).toHaveBeenCalledWith(
      {
        organizationId: ORG_A,
        membershipId: M_A,
        rows: [{ id: "row-1", clerk_invitation_id: "inv_test_1" }],
      },
      given,
    );
  });
});

describe("readAccountDeletionPlan", () => {
  it("reads the facts of the person without a lock and plans them", async () => {
    arrange([fact({ other_active_members: 2 })]);
    const plan = await readAccountDeletionPlan(PERSON, "db" as never);
    expect(m.readAccountDeletionFacts).toHaveBeenCalledWith("db", PERSON);
    expect(plan.disabledOrganizationIds).toEqual([ORG_A]);
    expect(steps).toEqual(["read facts " + PERSON]);
  });
});

// ---------------------------------------------------------------------------
// The statements
// ---------------------------------------------------------------------------

describe("the statements of a deletion", () => {
  const execute = vi.fn();
  const handle = { execute } as never;

  function sent(call = 0): { sql: string; params: unknown[] } {
    const query = new PgDialect().sqlToQuery(execute.mock.calls[call]![0] as SQL);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  }

  /** The repository itself, not the mock the deletion is given above. */
  function repository(): Promise<typeof MembersRepository> {
    return vi.importActual<typeof MembersRepository>("@/modules/team/members.repository.js");
  }

  beforeEach(() => {
    execute.mockReset();
    execute.mockResolvedValue({ rows: [] });
  });

  it("lockPersonMemberships: every membership of the person, in the order of the ids, for update", async () => {
    execute.mockResolvedValue({
      rows: [{ membership_id: M_A, organization_id: ORG_A, role: "owner", status: "active" }],
    });

    const rows = await (await repository()).lockPersonMemberships(handle, PERSON);

    expect(rows).toEqual([
      { membership_id: M_A, organization_id: ORG_A, role: "owner", status: "active" },
    ]);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT id AS membership_id, organization_id, role, status FROM memberships WHERE person_id = \$1 ORDER BY id FOR UPDATE$/,
    );
    expect(params).toEqual([PERSON]);
  });

  it("readAccountDeletionFacts: one row per membership, by organization name, and no personal data", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          membership_id: M_A,
          organization_id: ORG_A,
          organization_name: "Example A",
          organization_status: "active",
          partner_owned: false,
          role: "owner",
          status: "active",
          other_active_owners: 0,
          other_active_members: 2,
          open_invitation: false,
          partner_person: false,
        },
      ],
    });

    const rows = await (await repository()).readAccountDeletionFacts(handle, PERSON);

    expect(rows).toEqual([fact({ other_active_members: 2 })]);
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    // The other active owners and the other active people of each organization.
    expect(sql).toMatch(/x.status = 'active' AND x.role = 'owner' AND x.id <> m.id/);
    // A person whose account was deleted is never one of the other owners,
    // whatever its membership says: only that is read of a person.
    expect(sql).toMatch(
      /FROM memberships x JOIN people xp ON xp.id = x.person_id WHERE x.organization_id = m.organization_id AND x.status = 'active' AND x.role = 'owner' AND x.id <> m.id AND xp.deleted_at IS NULL \) AS other_active_owners/,
    );
    expect(sql.match(/\bxp\.\w+/g)).toEqual(["xp.id", "xp.deleted_at"]);
    expect(sql.match(/\bpeople\b/g)).toHaveLength(1);
    expect(sql).toMatch(/\(o.partner_id IS NOT NULL\) AS partner_owned/);
    expect(sql).toMatch(/mi.status IN \('sent', ?'not_sent', ?'failed'\)/);
    expect(sql).toMatch(/FROM partner_people pp WHERE pp.membership_id = m.id/);
    expect(sql).toMatch(/WHERE m.person_id = \$1 ORDER BY lower\(o.name\) ASC, o.id ASC$/);
    // A read: nothing locked, and neither a name of a person, an e-mail nor a phone.
    expect(sql).not.toMatch(/FOR UPDATE|FOR SHARE/);
    expect(sql).not.toMatch(/xp\.name|p\.name|email|phone/);
    expect(params).toEqual([PERSON]);
  });

  it("lockActiveOwners: the team's lock, then the active owners whose person's account is not deleted", async () => {
    execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: M_A }] });

    expect(await (await repository()).lockActiveOwners(handle, ORG_A)).toEqual([M_A]);

    // The lock first, keyed by the organization as before: its meaning and its order stay.
    expect(execute).toHaveBeenCalledTimes(2);
    const lock = sent(0);
    expect(lock.sql).toBe("SELECT pg_advisory_xact_lock(hashtext($1))");
    expect(lock.params).toEqual([`team_owners|${ORG_A}`]);
    const read = sent(1);
    expect(read.sql).toMatch(
      /^SELECT m.id FROM memberships m JOIN people p ON p.id = m.person_id WHERE m.organization_id = \$1 AND m.status = 'active' AND m.role = 'owner' AND p.deleted_at IS NULL ORDER BY m.id$/,
    );
    expect(read.params).toEqual([ORG_A]);
    // Nothing of a person is read but whether its account was deleted.
    expect(read.sql).not.toMatch(/name|email|phone/);
  });

  it("endMembershipOfDeletedAccount: disabled by the author, its function erased, its revision up, only while active", async () => {
    execute.mockResolvedValue({ rows: [{ id: M_A }] });

    const ended = await (
      await repository()
    ).endMembershipOfDeletedAccount(handle, {
      organizationId: ORG_A,
      membershipId: M_A,
      author: { type: "user", id: M_A },
    });

    expect(ended).toBe(true);
    const { sql, params } = sent();
    expect(sql).toMatch(/^UPDATE memberships SET status = 'disabled'/);
    expect(sql).toContain("business_function = NULL");
    expect(sql).toContain("revision = revision + 1");
    expect(sql).toMatch(/status_changed_by_type = \$1, status_changed_by_id = \$2/);
    expect(sql).toMatch(
      /WHERE id = \$3 AND organization_id = \$4 AND status = 'active' RETURNING id$/,
    );
    expect(params).toEqual(["user", M_A, M_A, ORG_A]);
  });

  it("endMembershipOfDeletedAccount says when the membership was not active any more", async () => {
    expect(
      await (
        await repository()
      ).endMembershipOfDeletedAccount(handle, {
        organizationId: ORG_A,
        membershipId: M_A,
        author: { type: "system", id: null },
      }),
    ).toBe(false);
  });

  it("clearBusinessFunctions: what the person did, erased wherever a membership of it is left", async () => {
    execute.mockResolvedValue({ rows: [{ id: M_A }, { id: M_B }] });

    expect(await (await repository()).clearBusinessFunctions(handle, PERSON)).toBe(2);

    const { sql, params } = sent();
    expect(sql).toMatch(
      /^UPDATE memberships SET business_function = NULL, revision = revision \+ 1, updated_at = now\(\) WHERE person_id = \$1 AND business_function IS NOT NULL RETURNING id$/,
    );
    expect(params).toEqual([PERSON]);
  });
});
