/**
 * Unit — an embed grant makes sure its person has a membership
 * (`createGrant`, src/modules/embed/grants.ts): a person the partner sent
 * before keeps the membership it is linked to; a new one is linked to the
 * membership of the person with its e-mail, created when missing, with the
 * platform profile of the role asked. A membership already there, either
 * way, is checked: disabled is the same 404 as an organization that is not
 * the partner's; invited becomes active, by the partner, with its open
 * invitations accepted and an audit event; active is left as it is. A
 * membership the grant creates is an audit event of the partner
 * (`team.member_registered_by_partner`, ids and codes only). Modules
 * the catalog does not know are dropped. The body and the answer are the
 * same as before. The database and the repositories are mocked; the
 * statements run against a real Postgres in
 * test/integration/team-readers.test.ts and team-partner-door.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";

const mocks = vi.hoisted(() => ({
  findActivePartnerOrganization: vi.fn(),
  findPartnerPersonMembership: vi.fn(),
  upsertPartnerPerson: vi.fn(),
  insertEmbedGrant: vi.fn(),
  findOrCreatePersonByEmail: vi.fn(),
  findOrCreateMembership: vi.fn(),
  lockMembership: vi.fn(),
  acceptInvitedMembershipByPartner: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

const tx = { marker: "tx" };

vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) }),
}));
vi.mock("@/modules/embed/repository.js", () => ({
  findActivePartnerOrganization: mocks.findActivePartnerOrganization,
  findPartnerPersonMembership: mocks.findPartnerPersonMembership,
  upsertPartnerPerson: mocks.upsertPartnerPerson,
  insertEmbedGrant: mocks.insertEmbedGrant,
  claimEmbedGrant: vi.fn(),
  findEmbedRedeemContext: vi.fn(),
}));
vi.mock("@/modules/team/repository.js", () => ({
  findOrCreatePersonByEmail: mocks.findOrCreatePersonByEmail,
  findOrCreateMembership: mocks.findOrCreateMembership,
  findPartnerPersonAccess: vi.fn(),
}));
vi.mock("@/modules/team/invitations.repository.js", () => ({
  lockMembership: mocks.lockMembership,
  acceptInvitedMembershipByPartner: mocks.acceptInvitedMembershipByPartner,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: mocks.writeAuditEvent }));

const { createGrant } = await import("@/modules/embed/grants.js");
const { PLATFORM_PROFILE_IDS } = await import("@/modules/team/platform-profiles.js");

const PARTNER = "01890a5d-ac96-774b-bcce-b302099f4000";
const ORG = "01890a5d-ac96-774b-bcce-b302099f4001";
const PERSON = "01890a5d-ac96-774b-bcce-b302099f4002";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f4003";
const PARTNER_PERSON = "01890a5d-ac96-774b-bcce-b302099f4004";
const INVITATION = "01890a5d-ac96-774b-bcce-b302099f4005";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const CALLER = { id: PARTNER, credential_prefix: "bvxp_testprefix" };

function body(
  over: { email?: string; role?: "operator" | "admin" | "owner"; modules?: string[] } = {},
) {
  return {
    organization_id: ORG,
    person: {
      external_id: "ext-1",
      name: "Test Person",
      ...(over.email === undefined ? {} : { email: over.email }),
      role: over.role ?? "operator",
    },
    modules: over.modules ?? ["faq"],
    delivery: "frame" as const,
  };
}

function locked(status: "invited" | "active" | "disabled") {
  return { id: MEMBERSHIP, person_id: PERSON, status, email: null };
}

/** What a refused grant throws, to compare refusals with each other. */
async function refusalOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code: string; message: string; httpStatus: number; details?: unknown };
    return { code: e.code, message: e.message, httpStatus: e.httpStatus, details: e.details };
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", "test-embed-jwt-secret-not-a-real-one-000");
  vi.stubEnv("EMBED_SERVICE_SECRET", "test-embed-service-secret-not-real-0000");
  __resetEnvCacheForTests();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.findActivePartnerOrganization.mockResolvedValue({ id: ORG });
  mocks.findPartnerPersonMembership.mockResolvedValue(null);
  mocks.upsertPartnerPerson.mockResolvedValue({ id: PARTNER_PERSON });
  mocks.insertEmbedGrant.mockResolvedValue(undefined);
  mocks.findOrCreatePersonByEmail.mockResolvedValue(PERSON);
  mocks.findOrCreateMembership.mockResolvedValue({ id: MEMBERSHIP, created: true });
  mocks.lockMembership.mockResolvedValue(locked("active"));
  mocks.acceptInvitedMembershipByPartner.mockResolvedValue({
    membership_id: MEMBERSHIP,
    organization_id: ORG,
    invitation_id: INVITATION,
  });
  mocks.writeAuditEvent.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

describe("createGrant — the person's membership", () => {
  it("a new person: a person by e-mail, a membership with the role asked, by the partner, linked", async () => {
    const answer = await createGrant(CALLER, body({ email: "person@example.com" }), NOW);

    expect(answer.code).toEqual(expect.any(String));
    expect(mocks.findPartnerPersonMembership).toHaveBeenCalledWith(tx, {
      partnerId: PARTNER,
      organizationId: ORG,
      externalId: "ext-1",
    });
    expect(mocks.findOrCreatePersonByEmail).toHaveBeenCalledWith(tx, {
      id: expect.any(String),
      name: "Test Person",
      email: "person@example.com",
      createdAt: NOW,
    });
    expect(mocks.findOrCreateMembership).toHaveBeenCalledWith(tx, {
      id: expect.any(String),
      personId: PERSON,
      organizationId: ORG,
      role: "operator",
      author: { type: "partner", id: PARTNER },
      createdAt: NOW,
    });
    expect(mocks.upsertPartnerPerson).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ membershipId: MEMBERSHIP, role: "operator" }),
    );
    expect(mocks.insertEmbedGrant).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ personId: PARTNER_PERSON, modules: ["faq"] }),
    );
    // Created just now, active: nothing to check or to accept.
    expect(mocks.lockMembership).not.toHaveBeenCalled();
    expect(mocks.acceptInvitedMembershipByPartner).not.toHaveBeenCalled();
  });

  it("a new membership is an event of the partner: one audit event, ids and codes only", async () => {
    await createGrant(CALLER, body({ email: "person@example.com", role: "operator" }), NOW);

    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      tx,
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: MEMBERSHIP,
        action: "team.member_registered_by_partner",
        before: null,
        after: {
          person_id: PERSON,
          membership_id: MEMBERSHIP,
          profile_id: PLATFORM_PROFILE_IDS.reception,
          role: "operator",
          status: "active",
        },
      },
      { kind: "partner", partnerId: PARTNER, credentialPrefix: "bvxp_testprefix" },
    );
    // Never a name or an e-mail.
    const written = JSON.stringify(mocks.writeAuditEvent.mock.calls[0]);
    expect(written).not.toContain("person@example.com");
    expect(written).not.toContain("Test Person");
    // Written before the partner's person and the grant: the same transaction.
    expect(mocks.writeAuditEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.upsertPartnerPerson.mock.invocationCallOrder[0]!,
    );
  });

  it("the event records the platform profile of the role asked", async () => {
    await createGrant(CALLER, body({ role: "owner" }), NOW);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        after: expect.objectContaining({ profile_id: PLATFORM_PROFILE_IDS.owner, role: "owner" }),
      }),
      expect.anything(),
    );
  });

  it("without an e-mail: a person of its own", async () => {
    await createGrant(CALLER, body(), NOW);
    expect(mocks.findOrCreatePersonByEmail).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ email: null }),
    );
  });

  it("an existing person by e-mail with a membership already there: that membership, left as it is", async () => {
    mocks.findOrCreateMembership.mockResolvedValue({ id: MEMBERSHIP, created: false });

    await createGrant(CALLER, body({ email: "person@example.com", role: "owner" }), NOW);

    expect(mocks.upsertPartnerPerson).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ membershipId: MEMBERSHIP, role: "owner" }),
    );
    // Not created by this grant: no event of the partner.
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("a person the partner sent before keeps its membership: no person or membership is looked up", async () => {
    mocks.findPartnerPersonMembership.mockResolvedValue(MEMBERSHIP);

    await createGrant(CALLER, body({ email: "person@example.com", role: "admin" }), NOW);

    expect(mocks.findOrCreatePersonByEmail).not.toHaveBeenCalled();
    expect(mocks.findOrCreateMembership).not.toHaveBeenCalled();
    expect(mocks.lockMembership).toHaveBeenCalledWith(tx, ORG, MEMBERSHIP);
    expect(mocks.upsertPartnerPerson).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ membershipId: MEMBERSHIP, role: "admin" }),
    );
  });

  it("an organization that is not the partner's: 404, nothing written", async () => {
    mocks.findActivePartnerOrganization.mockResolvedValue(null);
    await expect(createGrant(CALLER, body(), NOW)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(mocks.findOrCreatePersonByEmail).not.toHaveBeenCalled();
    expect(mocks.upsertPartnerPerson).not.toHaveBeenCalled();
  });
});

describe("createGrant — the membership's status", () => {
  const ways = [
    [
      "a person the partner sent before",
      () => mocks.findPartnerPersonMembership.mockResolvedValue(MEMBERSHIP),
    ],
    [
      "a new person whose e-mail has a membership already",
      () => mocks.findOrCreateMembership.mockResolvedValue({ id: MEMBERSHIP, created: false }),
    ],
  ] as const;

  describe.each(ways)("%s", (_label, arrange) => {
    it("active: left as it is, the grant is made", async () => {
      arrange();
      mocks.lockMembership.mockResolvedValue(locked("active"));

      const answer = await createGrant(CALLER, body({ email: "person@example.com" }), NOW);

      expect(answer.code).toEqual(expect.any(String));
      expect(mocks.lockMembership).toHaveBeenCalledWith(tx, ORG, MEMBERSHIP);
      expect(mocks.acceptInvitedMembershipByPartner).not.toHaveBeenCalled();
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
      expect(mocks.insertEmbedGrant).toHaveBeenCalledTimes(1);
    });

    it("invited: active by the partner, its invitations accepted, one audit event", async () => {
      arrange();
      mocks.lockMembership.mockResolvedValue(locked("invited"));

      await createGrant(CALLER, body({ email: "person@example.com" }), NOW);

      expect(mocks.acceptInvitedMembershipByPartner).toHaveBeenCalledWith(tx, {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        partnerId: PARTNER,
        at: NOW,
      });
      expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
      expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
        tx,
        {
          organizationId: ORG,
          entityType: "membership",
          entityId: MEMBERSHIP,
          action: "team.invitation_accepted",
          before: { status: "invited" },
          after: { status: "active", person_id: PERSON, invitation_id: INVITATION },
        },
        { kind: "partner", partnerId: PARTNER, credentialPrefix: "bvxp_testprefix" },
      );
      expect(mocks.insertEmbedGrant).toHaveBeenCalledTimes(1);
    });

    it("invited, but activated by someone else first: no audit event, the grant is made", async () => {
      arrange();
      mocks.lockMembership.mockResolvedValue(locked("invited"));
      mocks.acceptInvitedMembershipByPartner.mockResolvedValue(null);

      await createGrant(CALLER, body(), NOW);

      expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
      expect(mocks.insertEmbedGrant).toHaveBeenCalledTimes(1);
    });

    it("disabled: the same 404 as an organization that is not the partner's, nothing written", async () => {
      arrange();
      mocks.lockMembership.mockResolvedValue(locked("disabled"));
      const disabled = await refusalOf(createGrant(CALLER, body(), NOW));

      expect(mocks.acceptInvitedMembershipByPartner).not.toHaveBeenCalled();
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
      expect(mocks.upsertPartnerPerson).not.toHaveBeenCalled();
      expect(mocks.insertEmbedGrant).not.toHaveBeenCalled();

      mocks.findActivePartnerOrganization.mockResolvedValue(null);
      const unknown = await refusalOf(createGrant(CALLER, body(), NOW));
      expect(disabled).toEqual(unknown);
      expect(disabled).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    });
  });

  it("a membership that cannot be found in the organization: the same 404", async () => {
    mocks.findPartnerPersonMembership.mockResolvedValue(MEMBERSHIP);
    mocks.lockMembership.mockResolvedValue(null);
    await expect(createGrant(CALLER, body(), NOW)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.insertEmbedGrant).not.toHaveBeenCalled();
  });
});

describe("createGrant — modules", () => {
  it("drops the modules the catalog does not know, keeping the order of the others", async () => {
    await createGrant(CALLER, body({ modules: ["reports", "faq", "billing", "diagnostic"] }), NOW);
    expect(mocks.insertEmbedGrant).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ modules: ["faq", "diagnostic"] }),
    );
  });

  it("keeps an area of a business the catalog knows, next to the others", async () => {
    await createGrant(
      CALLER,
      body({ modules: ["agenda", "billing", "customers", "faq", "autonomy"] }),
      NOW,
    );
    expect(mocks.insertEmbedGrant).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ modules: ["agenda", "customers", "faq", "autonomy"] }),
    );
  });

  it("grants with no module when none is known: not refused", async () => {
    const answer = await createGrant(CALLER, body({ modules: ["billing"] }), NOW);
    expect(answer.code).toEqual(expect.any(String));
    expect(mocks.insertEmbedGrant).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ modules: [] }),
    );
  });
});
