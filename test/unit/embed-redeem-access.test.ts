/**
 * Unit — a redeem reads the person's membership and signs its effective
 * access (`redeemGrant`, src/modules/embed/grants.ts): a membership missing
 * or not active is the same `EMBED_GRANT_INVALID` as every other refusal,
 * after the code is spent; otherwise the token and the answer carry the
 * stored access crossed with the partner's request (the role last asked and
 * the grant's modules): the lower role, the modules both have, and the
 * parts the stored access hides, as a flat list of part names. The database
 * and the repositories are mocked; the access rules and the token are the
 * real ones. The statements run against a real Postgres in
 * test/integration/team-partner-door.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import { verifyEmbedAccessToken } from "@/modules/embed/access-token.js";
import type { AccessAdjustments, AccessProfile } from "@/modules/team/access.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { OrganizationRole } from "@/shared/organization-roles.js";

const mocks = vi.hoisted(() => ({
  claimEmbedGrant: vi.fn(),
  findEmbedRedeemContext: vi.fn(),
  findPartnerPersonAccess: vi.fn(),
}));

const db = { marker: "db" };

vi.mock("@/db/client.js", () => ({ getDb: () => db }));
vi.mock("@/modules/embed/repository.js", () => ({
  findActivePartnerOrganization: vi.fn(),
  findPartnerPersonMembership: vi.fn(),
  upsertPartnerPerson: vi.fn(),
  insertEmbedGrant: vi.fn(),
  claimEmbedGrant: mocks.claimEmbedGrant,
  findEmbedRedeemContext: mocks.findEmbedRedeemContext,
}));
vi.mock("@/modules/team/repository.js", () => ({
  findOrCreatePersonByEmail: vi.fn(),
  findOrCreateMembership: vi.fn(),
  findPartnerPersonAccess: mocks.findPartnerPersonAccess,
}));

const { redeemGrant } = await import("@/modules/embed/grants.js");
const { EMBED_GRANT_INVALID_MESSAGE } = await import("@/shared/errors.js");

const PARTNER = "01890a5d-ac96-774b-bcce-b302099f4100";
const ORG = "01890a5d-ac96-774b-bcce-b302099f4101";
const PARTNER_PERSON = "01890a5d-ac96-774b-bcce-b302099f4102";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f4103";
const GRANT = "01890a5d-ac96-774b-bcce-b302099f4104";
const NOW = new Date("2026-03-01T12:00:00.000Z");

function profileOf(key: string): AccessProfile {
  const profile = PLATFORM_PROFILES.find((p) => p.key === key)!;
  return {
    role: profile.role,
    modules: profile.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
  };
}

function arrange(input: {
  asked: { role: OrganizationRole; modules: string[] };
  stored: {
    profile: AccessProfile;
    adjustments?: AccessAdjustments;
    status?: "invited" | "active" | "disabled";
  } | null;
}): void {
  mocks.claimEmbedGrant.mockResolvedValue({
    id: GRANT,
    partner_id: PARTNER,
    organization_id: ORG,
    person_id: PARTNER_PERSON,
    modules: input.asked.modules,
    delivery: "direct",
  });
  mocks.findEmbedRedeemContext.mockResolvedValue({
    partner: { id: PARTNER, public_id: `ptn_${"t".repeat(20)}`, status: "active" },
    organization: { id: ORG, name: "Example Org", status: "active", partner_id: PARTNER },
    person: {
      id: PARTNER_PERSON,
      external_id: "ext-1",
      name: "Test Person",
      role: input.asked.role,
    },
  });
  mocks.findPartnerPersonAccess.mockResolvedValue(
    input.stored === null
      ? null
      : {
          membership_id: MEMBERSHIP,
          status: input.stored.status ?? "active",
          profile: input.stored.profile,
          adjustments: input.stored.adjustments ?? {},
        },
  );
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", "test-embed-jwt-secret-not-a-real-one-000");
  vi.stubEnv("EMBED_SERVICE_SECRET", "test-embed-service-secret-not-real-0000");
  __resetEnvCacheForTests();
  for (const fn of Object.values(mocks)) fn.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

const redeem = () => redeemGrant({ code: "test-code-not-real" }, NOW);

describe("redeemGrant — the person's membership", () => {
  it("reads the membership of the grant's person, in the grant's organization and partner", async () => {
    arrange({
      asked: { role: "operator", modules: ["faq"] },
      stored: { profile: profileOf("reception") },
    });
    await redeem();
    expect(mocks.findPartnerPersonAccess).toHaveBeenCalledWith(ORG, PARTNER_PERSON, PARTNER, db);
  });

  it.each([
    ["missing", null],
    ["disabled since the grant", { profile: profileOf("admin"), status: "disabled" as const }],
    ["invited", { profile: profileOf("admin"), status: "invited" as const }],
  ])("%s: the same EMBED_GRANT_INVALID, after the code was claimed", async (_label, stored) => {
    arrange({ asked: { role: "admin", modules: ["faq"] }, stored });
    await expect(redeem()).rejects.toMatchObject({
      code: "EMBED_GRANT_INVALID",
      message: EMBED_GRANT_INVALID_MESSAGE,
      details: undefined,
    });
    expect(mocks.claimEmbedGrant).toHaveBeenCalledTimes(1);
  });
});

describe("redeemGrant — the effective access", () => {
  it("an active membership asked for what it has: that, with the profile's hidden parts", async () => {
    arrange({
      asked: { role: "operator", modules: ["diagnostic", "faq"] },
      stored: { profile: profileOf("reception") },
    });
    const answer = await redeem();

    const hidden = ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"];
    expect(answer).toEqual({
      access_token: expect.any(String),
      expires_at: expect.any(String),
      organization: { id: ORG, name: "Example Org" },
      person: { id: PARTNER_PERSON, external_id: "ext-1", name: "Test Person", role: "operator" },
      partner: { id: PARTNER, public_id: `ptn_${"t".repeat(20)}` },
      modules: ["diagnostic", "faq"],
      hidden,
    });
    expect(await verifyEmbedAccessToken(answer.access_token, NOW)).toEqual({
      person_id: PARTNER_PERSON,
      partner_id: PARTNER,
      organization_id: ORG,
      role: "operator",
      modules: ["diagnostic", "faq"],
      hidden,
    });
  });

  it("asked a higher role than stored: the stored one, in the token and the answer", async () => {
    arrange({
      asked: { role: "owner", modules: ["faq"] },
      stored: { profile: profileOf("reception") },
    });
    const answer = await redeem();
    expect(answer.person.role).toBe("operator");
    expect((await verifyEmbedAccessToken(answer.access_token, NOW)).role).toBe("operator");
  });

  it("asked a lower role than stored: the asked one, and the modules it reaches", async () => {
    arrange({
      asked: { role: "professional_viewer", modules: ["diagnostic", "faq"] },
      stored: { profile: profileOf("admin") },
    });
    const answer = await redeem();
    expect(answer.person.role).toBe("professional_viewer");
    // `faq` needs operator.
    expect(answer.modules).toEqual(["diagnostic"]);
    expect(answer.hidden).toEqual([]);
  });

  it("the modules both have: one asked but not stored is absent, one stored but not asked too", async () => {
    arrange({
      asked: { role: "professional_viewer", modules: ["diagnostic", "faq"] },
      stored: { profile: profileOf("professional") },
    });
    expect((await redeem()).modules).toEqual(["diagnostic"]);

    arrange({
      asked: { role: "admin", modules: ["faq"] },
      stored: { profile: profileOf("admin") },
    });
    const answer = await redeem();
    expect(answer.modules).toEqual(["faq"]);
    expect((await verifyEmbedAccessToken(answer.access_token, NOW)).modules).toEqual(["faq"]);
  });

  it("a module removed by the adjustments is absent, even when asked", async () => {
    arrange({
      asked: { role: "admin", modules: ["diagnostic", "faq"] },
      stored: { profile: profileOf("admin"), adjustments: { remove_modules: ["faq"] } },
    });
    const answer = await redeem();
    expect(answer.modules).toEqual(["diagnostic"]);
    expect((await verifyEmbedAccessToken(answer.access_token, NOW)).modules).toEqual([
      "diagnostic",
    ]);
  });

  it("the adjustments' hidden and shown parts, in the catalog's order, module by module", async () => {
    arrange({
      asked: { role: "operator", modules: ["faq", "diagnostic"] },
      stored: {
        profile: profileOf("reception"),
        adjustments: { hide: ["diagnostic.notify", "faq.keywords"], show: ["faq.import"] },
      },
    });
    expect((await redeem()).hidden).toEqual([
      "diagnostic.notify",
      "faq.keywords",
      "faq.evaluation",
      "faq.audit",
      "faq.audit.chat",
      "faq.starter",
    ]);
  });

  it("modules the catalog does not know, from a grant made before they were dropped: not signed", async () => {
    arrange({
      asked: { role: "admin", modules: ["billing", "faq"] },
      stored: { profile: profileOf("admin") },
    });
    const answer = await redeem();
    expect(answer.modules).toEqual(["faq"]);
  });

  it("an area of a business is signed only when the partner asks for it and the stored access has it", async () => {
    // Asked and stored: reception has the agenda and the customers.
    arrange({
      asked: { role: "operator", modules: ["agenda", "customers", "faq"] },
      stored: { profile: profileOf("reception") },
    });
    expect((await redeem()).modules).toEqual(["agenda", "customers", "faq"]);

    // Stored and not asked: a partner that names only what it knew gets only that.
    arrange({
      asked: { role: "owner", modules: ["diagnostic", "faq", "team"] },
      stored: { profile: profileOf("owner") },
    });
    expect((await redeem()).modules).toEqual(["diagnostic", "faq", "team"]);

    // Asked and not stored: reception has no autonomy, a professional only the agenda.
    arrange({
      asked: { role: "owner", modules: ["autonomy", "agenda"] },
      stored: { profile: profileOf("reception") },
    });
    expect((await redeem()).modules).toEqual(["agenda"]);
    arrange({
      asked: { role: "owner", modules: ["services", "professionals", "customers", "autonomy"] },
      stored: { profile: profileOf("professional") },
    });
    expect((await redeem()).modules).toEqual([]);
  });

  it("an area the asked role does not reach is not signed, whatever is stored", async () => {
    // The owner's stored access has the five; the partner asks a professional's role.
    arrange({
      asked: {
        role: "professional_viewer",
        modules: ["services", "professionals", "customers", "agenda", "autonomy"],
      },
      stored: { profile: profileOf("owner") },
    });
    const answer = await redeem();
    expect(answer.person.role).toBe("professional_viewer");
    expect(answer.modules).toEqual(["agenda"]);

    arrange({
      asked: { role: "operator", modules: ["autonomy", "customers"] },
      stored: { profile: profileOf("owner") },
    });
    expect((await redeem()).modules).toEqual(["customers"]);
  });

  it("the token carries no name and no e-mail", async () => {
    arrange({
      asked: { role: "operator", modules: ["faq"] },
      stored: { profile: profileOf("reception") },
    });
    const answer = await redeem();
    const body = JSON.parse(
      Buffer.from(answer.access_token.split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "aud",
      "exp",
      "hidden",
      "iat",
      "modules",
      "organization_id",
      "partner_id",
      "role",
      "sub",
    ]);
  });
});
