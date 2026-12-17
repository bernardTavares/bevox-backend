/**
 * Unit — an embed grant makes sure its person has a membership
 * (`createGrant`, src/modules/embed/grants.ts): a person the partner sent
 * before keeps the membership it is linked to; a new one is linked to the
 * membership of the person with its e-mail, created when missing, with the
 * platform profile of the role asked; a membership already there is left as
 * it is. The body and the answer are the same as before. The database and
 * the repositories are mocked; the statements run against a real Postgres in
 * test/integration/team-readers.test.ts.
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
}));

const { createGrant } = await import("@/modules/embed/grants.js");

const PARTNER = "01890a5d-ac96-774b-bcce-b302099f4000";
const ORG = "01890a5d-ac96-774b-bcce-b302099f4001";
const PERSON = "01890a5d-ac96-774b-bcce-b302099f4002";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f4003";
const PARTNER_PERSON = "01890a5d-ac96-774b-bcce-b302099f4004";
const NOW = new Date("2026-03-01T12:00:00.000Z");

function body(over: { email?: string; role?: "operator" | "admin" | "owner" } = {}) {
  return {
    organization_id: ORG,
    person: {
      external_id: "ext-1",
      name: "Test Person",
      ...(over.email === undefined ? {} : { email: over.email }),
      role: over.role ?? "operator",
    },
    modules: ["faq"],
    delivery: "frame" as const,
  };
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
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

describe("createGrant — the person's membership", () => {
  it("a new person: a person by e-mail, a membership with the role asked, by the partner, linked", async () => {
    const answer = await createGrant({ id: PARTNER }, body({ email: "person@example.com" }), NOW);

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
  });

  it("without an e-mail: a person of its own", async () => {
    await createGrant({ id: PARTNER }, body(), NOW);
    expect(mocks.findOrCreatePersonByEmail).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ email: null }),
    );
  });

  it("an existing person by e-mail with a membership already there: that membership, left as it is", async () => {
    mocks.findOrCreateMembership.mockResolvedValue({ id: MEMBERSHIP, created: false });

    await createGrant({ id: PARTNER }, body({ email: "person@example.com", role: "owner" }), NOW);

    expect(mocks.upsertPartnerPerson).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ membershipId: MEMBERSHIP, role: "owner" }),
    );
  });

  it("a person the partner sent before keeps its membership: no person or membership is looked up", async () => {
    mocks.findPartnerPersonMembership.mockResolvedValue(MEMBERSHIP);

    await createGrant({ id: PARTNER }, body({ email: "person@example.com", role: "admin" }), NOW);

    expect(mocks.findOrCreatePersonByEmail).not.toHaveBeenCalled();
    expect(mocks.findOrCreateMembership).not.toHaveBeenCalled();
    expect(mocks.upsertPartnerPerson).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ membershipId: MEMBERSHIP, role: "admin" }),
    );
  });

  it("an organization that is not the partner's: 404, nothing written", async () => {
    mocks.findActivePartnerOrganization.mockResolvedValue(null);
    await expect(createGrant({ id: PARTNER }, body(), NOW)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(mocks.findOrCreatePersonByEmail).not.toHaveBeenCalled();
    expect(mocks.upsertPartnerPerson).not.toHaveBeenCalled();
  });
});
