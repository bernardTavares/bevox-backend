/**
 * Unit — a login creates its own organization
 * (`createOrganizationForLogin`, src/modules/organizations/lifecycle.ts):
 *
 *  - in one transaction, in this order: the person's row locked, the sign-up
 *    gate, the memberships read, then the writes: the organization, its
 *    `organization.created`, the active membership with the role `owner`,
 *    its `team.member_registered_by_signup`;
 *  - the niche is the reserved value, the business name takes the name, and
 *    there is no partner;
 *  - the membership's id is made first and is the author of everything;
 *  - the member's event carries ids and codes only;
 *  - refused with nothing written: the gate (403 `signup_not_released`), any
 *    membership (409 `already_has_organization`), a field out of shape;
 *  - nobody is invited;
 *  - `mayLoginCreateOrganization`: the one-per-sign-up rule.
 *
 * The database handle, the repositories and the two audit writers are
 * mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_PROFILE_IDS } from "@/modules/team/platform-profiles.js";

const m = vi.hoisted(() => ({
  transaction: vi.fn(),
  insertOrganization: vi.fn(),
  writeOrganizationAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
  lockLoginPerson: vi.fn(),
  findOrCreateMembership: vi.fn(),
  listLoginMemberships: vi.fn(),
  recordInvitation: vi.fn(),
  deliverInvitation: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/db/client.js", () => ({ getDb: () => ({ transaction: m.transaction }) }));
vi.mock("@/modules/organizations/repository.js", () => ({
  lockPartnerForCreation: vi.fn(),
  findOrganizationByPartnerExternalId: vi.fn(),
  countPartnerOrganizations: vi.fn(),
  insertOrganization: m.insertOrganization,
  invalidateOrganizationCache: vi.fn(),
  readOrganization: vi.fn(),
  updateOrganizationStatus: vi.fn(),
  getOrganizationStatus: vi.fn(),
}));
vi.mock("@/modules/organizations/audit.js", () => ({
  writeOrganizationAudit: m.writeOrganizationAudit,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));
vi.mock("@/modules/team/repository.js", () => ({
  lockLoginPerson: m.lockLoginPerson,
  findOrCreateMembership: m.findOrCreateMembership,
}));
vi.mock("@/modules/team/members.repository.js", () => ({
  listLoginMemberships: m.listLoginMemberships,
}));
vi.mock("@/modules/team/invitations.js", () => ({
  recordInvitation: m.recordInvitation,
  deliverInvitation: m.deliverInvitation,
}));

import {
  createOrganizationForLogin,
  type OwnOrganizationInput,
} from "@/modules/organizations/lifecycle.js";
import { mayLoginCreateOrganization, NICHE_TO_BE_DEFINED } from "@/modules/organizations/policy.js";

const PERSON = {
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Example Person",
  email: "person@example.com",
  language: null,
};
const INPUT: OwnOrganizationInput = {
  name: "Example Organization",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

/** Records the step and answers `value`. */
function step<T>(name: string, value: T) {
  return async () => {
    m.order.push(name);
    return value;
  };
}

beforeEach(() => {
  for (const fn of Object.values(m)) if (typeof fn === "function") fn.mockReset();
  m.order.length = 0;
  m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
    const result = await fn("tx");
    m.order.push("commit");
    return result;
  });
  m.lockLoginPerson.mockImplementation(step("lock", PERSON));
  m.listLoginMemberships.mockImplementation(step("memberships", []));
  m.insertOrganization.mockImplementation(async (_tx: unknown, v: Record<string, unknown>) => {
    m.order.push("organization");
    return {
      id: v["id"],
      name: v["name"],
      business_name: v["businessName"],
      legal_name: v["legalName"],
      niche: v["niche"],
      timezone: v["timezone"],
      currency: v["currency"],
      locale: v["locale"],
      status: "active",
      ai_mode: "copilot",
      onboarding_stage: "welcome",
      partner_id: v["partnerId"],
      external_id: v["externalId"],
    };
  });
  m.writeOrganizationAudit.mockImplementation(step("organization.created", undefined));
  m.findOrCreateMembership.mockImplementation(async (_tx: unknown, v: { id: string }) => {
    m.order.push("membership");
    return { id: v.id, created: true };
  });
  m.writeAuditEvent.mockImplementation(step("member event", undefined));
});

/** Expects that nothing was written, and nobody invited. */
function nothingWritten() {
  for (const fn of [
    m.insertOrganization,
    m.writeOrganizationAudit,
    m.findOrCreateMembership,
    m.writeAuditEvent,
    m.recordInvitation,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

describe("createOrganizationForLogin", () => {
  it("locks the person, asks the gate, reads its memberships, then writes, in one transaction", async () => {
    const signupGate = vi.fn(step("gate", true));
    await createOrganizationForLogin(PERSON.id, INPUT, { signupGate });
    expect(m.order).toEqual([
      "lock",
      "gate",
      "memberships",
      "organization",
      "organization.created",
      "membership",
      "member event",
      "commit",
    ]);
    expect(m.transaction).toHaveBeenCalledOnce();
    expect(m.lockLoginPerson).toHaveBeenCalledExactlyOnceWith("tx", PERSON.id);
    // The gate gets the person as stored; the memberships are read under the lock.
    expect(signupGate).toHaveBeenCalledExactlyOnceWith("tx", PERSON);
    expect(m.listLoginMemberships).toHaveBeenCalledExactlyOnceWith(PERSON.id, "tx");
  });

  it("stores the fields given, the reserved niche, and no partner", async () => {
    const { organization } = await createOrganizationForLogin(PERSON.id, INPUT);
    expect(NICHE_TO_BE_DEFINED).toBe("to_be_defined");
    const [tx, values] = m.insertOrganization.mock.calls[0]!;
    expect(tx).toBe("tx");
    expect(values).toEqual({
      id: organization.id,
      name: "Example Organization",
      businessName: "Example Organization",
      legalName: null,
      niche: "to_be_defined",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      partnerId: null,
      externalId: null,
    });
  });

  it("the person is the active owner, and the membership is the author of both events", async () => {
    const { organization, membershipId } = await createOrganizationForLogin(PERSON.id, INPUT);
    const author = { kind: "user", userId: membershipId };

    expect(m.findOrCreateMembership).toHaveBeenCalledExactlyOnceWith("tx", {
      id: membershipId,
      personId: PERSON.id,
      organizationId: organization.id,
      role: "owner",
      author: { type: "user", id: membershipId },
      createdAt: expect.any(Date),
    });
    expect(m.writeOrganizationAudit).toHaveBeenCalledExactlyOnceWith(
      "tx",
      {
        organizationId: organization.id,
        action: "organization.created",
        reason: null,
        before: null,
        after: {
          name: "Example Organization",
          business_name: "Example Organization",
          legal_name: null,
          niche: "to_be_defined",
          timezone: "America/Sao_Paulo",
          currency: "BRL",
          locale: "pt-BR",
          status: "active",
          ai_mode: "copilot",
          onboarding_stage: "welcome",
          partner_id: null,
          external_id: null,
        },
      },
      author,
    );
    // Ids and codes only: never the person's name or e-mail.
    expect(m.writeAuditEvent).toHaveBeenCalledExactlyOnceWith(
      "tx",
      {
        organizationId: organization.id,
        entityType: "membership",
        entityId: membershipId,
        action: "team.member_registered_by_signup",
        before: null,
        after: {
          person_id: PERSON.id,
          membership_id: membershipId,
          profile_id: PLATFORM_PROFILE_IDS.owner,
          role: "owner",
          status: "active",
        },
      },
      author,
    );
    expect(m.recordInvitation).not.toHaveBeenCalled();
    expect(m.deliverInvitation).not.toHaveBeenCalled();
  });

  it("the gate refuses: 403 signup_not_released, with nothing written", async () => {
    await expect(
      createOrganizationForLogin(PERSON.id, INPUT, { signupGate: async () => false }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "signup_not_released" },
    });
    nothingWritten();
  });

  it("a gate that fails goes through, with nothing written", async () => {
    const signupGate = async () => {
      throw new Error("database down");
    };
    await expect(createOrganizationForLogin(PERSON.id, INPUT, { signupGate })).rejects.toThrow(
      "database down",
    );
    nothingWritten();
  });

  it("a person with a membership: 409 already_has_organization, with nothing written", async () => {
    m.listLoginMemberships.mockResolvedValue([{ status: "disabled", ever_active: true }]);
    await expect(createOrganizationForLogin(PERSON.id, INPUT)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "already_has_organization" },
    });
    nothingWritten();
  });

  it("checks the fields as every creation does, before any transaction", async () => {
    for (const [field, value] of [
      ["name", "   "],
      ["name", "n".repeat(201)],
      ["timezone", "Nowhere/City"],
      ["currency", "REAL"],
      ["locale", "pt_BR"],
    ] as const) {
      await expect(
        createOrganizationForLogin(PERSON.id, { ...INPUT, [field]: value }),
        `${field} ${value}`,
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it("a person that is no longer there, or an insert that does nothing, is a server fault", async () => {
    m.lockLoginPerson.mockResolvedValue(null);
    await expect(createOrganizationForLogin(PERSON.id, INPUT)).rejects.toMatchObject({
      code: "INTERNAL",
    });
    nothingWritten();

    m.lockLoginPerson.mockResolvedValue(PERSON);
    m.insertOrganization.mockResolvedValue(null);
    await expect(createOrganizationForLogin(PERSON.id, INPUT)).rejects.toMatchObject({
      code: "INTERNAL",
    });
    expect(m.findOrCreateMembership).not.toHaveBeenCalled();
  });

  it.each(["pending", "deleted"] as const)(
    "a person whose account was deleted meanwhile (%s) creates nothing: 401",
    async (deletion) => {
      // The guard let the request in, and the deletion committed before the
      // person's row was locked here.
      m.lockLoginPerson.mockResolvedValue({ id: PERSON.id, deletion });
      const signupGate = vi.fn(async () => true);
      await expect(
        createOrganizationForLogin(PERSON.id, INPUT, { signupGate }),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED", httpStatus: 401 });
      expect(signupGate).not.toHaveBeenCalled();
      nothingWritten();
    },
  );
});

describe("mayLoginCreateOrganization", () => {
  const active = { status: "active", ever_active: true } as const;
  const invited = { status: "invited", ever_active: false } as const;
  const left = { status: "disabled", ever_active: true } as const;
  const neverAccepted = { status: "disabled", ever_active: false } as const;

  it("a person with no membership may", () => {
    expect(mayLoginCreateOrganization([])).toBe(true);
  });

  it("an active membership counts, and so does a disabled one that was once active", () => {
    expect(mayLoginCreateOrganization([active])).toBe(false);
    expect(mayLoginCreateOrganization([left])).toBe(false);
  });

  it("an invitation the person has not accepted does not count, however many", () => {
    expect(mayLoginCreateOrganization([invited])).toBe(true);
    expect(mayLoginCreateOrganization([invited, invited, invited])).toBe(true);
  });

  it("nor an invitation disabled before it was ever accepted", () => {
    expect(mayLoginCreateOrganization([neverAccepted])).toBe(true);
    expect(mayLoginCreateOrganization([neverAccepted, invited])).toBe(true);
  });

  it("one membership that counts is enough, whatever the others", () => {
    expect(mayLoginCreateOrganization([invited, neverAccepted, active])).toBe(false);
    expect(mayLoginCreateOrganization([left, invited])).toBe(false);
  });

  it("an invited membership never counts, whatever the read says of it", () => {
    expect(mayLoginCreateOrganization([{ status: "invited", ever_active: true }])).toBe(true);
  });
});

describe("createOrganizationForLogin and the invitations of the person", () => {
  it("open invitations and one never accepted do not stop the creation", async () => {
    m.listLoginMemberships.mockResolvedValue([
      { status: "invited", ever_active: false },
      { status: "disabled", ever_active: false },
    ]);
    const { organization } = await createOrganizationForLogin(PERSON.id, INPUT);
    expect(organization.status).toBe("active");
    expect(m.findOrCreateMembership).toHaveBeenCalledOnce();
  });
});
