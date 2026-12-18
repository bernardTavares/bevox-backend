import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  type EmbedAccess,
  type EmbedPartnerOrigins,
  embedGrantRequestSchema,
  embedRedeemRequestSchema,
  type PartnerEmbedGrant,
  toEmbedAccess,
  toEmbedPartnerOrigins,
  toPartnerEmbedGrant,
} from "@/modules/embed/schemas.js";
import type { components } from "@/types/api.js";

/**
 * The body of POST /api/v1/partner/embed-grants and its answer. People and
 * organizations here are made up.
 */

const ORG_ID = "01890000-0000-7000-8000-000000000001";

function valid(): Record<string, unknown> {
  return {
    organization_id: ORG_ID,
    person: {
      external_id: "u_123",
      name: "Test Person",
      email: "person@example.com",
      role: "admin",
    },
    modules: ["diagnostic"],
    delivery: "frame",
  };
}

function withPerson(changes: Record<string, unknown>): Record<string, unknown> {
  const body = valid();
  return { ...body, person: { ...(body.person as Record<string, unknown>), ...changes } };
}

function accepts(body: unknown): boolean {
  return embedGrantRequestSchema.safeParse(body).success;
}

describe("embedGrantRequestSchema", () => {
  it("accepts a complete body", () => {
    const parsed = embedGrantRequestSchema.parse(valid());
    expect(parsed).toEqual(valid());
  });

  it("defaults delivery to frame", () => {
    const body = valid();
    delete body.delivery;
    expect(embedGrantRequestSchema.parse(body).delivery).toBe("frame");
  });

  it("accepts direct delivery and refuses any other", () => {
    expect(embedGrantRequestSchema.parse({ ...valid(), delivery: "direct" }).delivery).toBe(
      "direct",
    );
    expect(accepts({ ...valid(), delivery: "popup" })).toBe(false);
    expect(accepts({ ...valid(), delivery: null })).toBe(false);
  });

  it("refuses an organization id that is not a UUID, or a missing one", () => {
    expect(accepts({ ...valid(), organization_id: "org-1" })).toBe(false);
    const body = valid();
    delete body.organization_id;
    expect(accepts(body)).toBe(false);
  });

  it("refuses an unknown key at the top and inside person", () => {
    expect(accepts({ ...valid(), extra: true })).toBe(false);
    expect(accepts(withPerson({ extra: true }))).toBe(false);
  });

  it("trims external_id and name, 1 to 200 characters", () => {
    const parsed = embedGrantRequestSchema.parse(
      withPerson({ external_id: "  u_9  ", name: "  Test Person  " }),
    );
    expect(parsed.person.external_id).toBe("u_9");
    expect(parsed.person.name).toBe("Test Person");
    for (const field of ["external_id", "name"]) {
      expect(accepts(withPerson({ [field]: "a".repeat(200) })), field).toBe(true);
      expect(accepts(withPerson({ [field]: "a".repeat(201) })), field).toBe(false);
      expect(accepts(withPerson({ [field]: "" })), field).toBe(false);
      expect(accepts(withPerson({ [field]: "   " })), field).toBe(false);
      expect(accepts(withPerson({ [field]: undefined })), field).toBe(false);
    }
  });

  it("makes email optional, an address, at most 320 characters", () => {
    const body = withPerson({});
    delete (body.person as Record<string, unknown>).email;
    expect(embedGrantRequestSchema.parse(body).person.email).toBeUndefined();
    expect(accepts(withPerson({ email: "not an address" }))).toBe(false);
    const domain = "@example.com";
    expect(accepts(withPerson({ email: `${"a".repeat(320 - domain.length)}${domain}` }))).toBe(
      true,
    );
    expect(accepts(withPerson({ email: `${"a".repeat(321 - domain.length)}${domain}` }))).toBe(
      false,
    );
  });

  it("accepts the four roles and refuses any other", () => {
    for (const role of ["owner", "admin", "operator", "professional_viewer"]) {
      expect(accepts(withPerson({ role })), role).toBe(true);
    }
    expect(accepts(withPerson({ role: "bevox_admin" }))).toBe(false);
    expect(accepts(withPerson({ role: "Admin" }))).toBe(false);
  });

  it("accepts 1 to 20 modules and refuses none or 21", () => {
    const names = Array.from({ length: 21 }, (_, i) => `module-${i}`);
    expect(accepts({ ...valid(), modules: names.slice(0, 20) })).toBe(true);
    expect(accepts({ ...valid(), modules: names })).toBe(false);
    expect(accepts({ ...valid(), modules: [] })).toBe(false);
  });

  it("checks the format of each module name", () => {
    for (const name of ["ab", "a1", "a-b", `a${"b".repeat(39)}`]) {
      expect(accepts({ ...valid(), modules: [name] }), name).toBe(true);
    }
    for (const name of ["a", "1ab", "-ab", "Ab", "a_b", "a b", `a${"b".repeat(40)}`, ""]) {
      expect(accepts({ ...valid(), modules: [name] }), name).toBe(false);
    }
  });

  it("refuses a repeated module", () => {
    expect(accepts({ ...valid(), modules: ["diagnostic", "agenda", "diagnostic"] })).toBe(false);
  });
});

describe("toPartnerEmbedGrant", () => {
  it("answers the code and the expiry in ISO 8601", () => {
    const out = toPartnerEmbedGrant({
      code: "test-code",
      expiresAt: new Date("2026-01-02T03:04:05.000Z"),
    });
    expect(out).toEqual({ code: "test-code", expires_at: "2026-01-02T03:04:05.000Z" });
  });

  it("is an internal error, not invalid input, when the value does not fit", () => {
    expect(() => toPartnerEmbedGrant({ code: "", expiresAt: new Date(Number.NaN) })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });
});

describe("embedRedeemRequestSchema", () => {
  const accepts = (body: unknown) => embedRedeemRequestSchema.safeParse(body).success;

  it("accepts a code with an origin, with null, or without one", () => {
    expect(accepts({ code: "c", origin: "https://app.example.com" })).toBe(true);
    expect(accepts({ code: "c", origin: null })).toBe(true);
    expect(accepts({ code: "c" })).toBe(true);
  });

  it("takes a code of 1 to 200 characters and an origin of at most 300", () => {
    expect(accepts({ code: "a".repeat(200) })).toBe(true);
    expect(accepts({ code: "a".repeat(201) })).toBe(false);
    expect(accepts({ code: "" })).toBe(false);
    expect(accepts({})).toBe(false);
    expect(accepts({ code: "c", origin: "a".repeat(300) })).toBe(true);
    expect(accepts({ code: "c", origin: "a".repeat(301) })).toBe(false);
    expect(accepts({ code: "c", origin: 1 })).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(accepts({ code: "c", extra: true })).toBe(false);
  });
});

describe("toEmbedAccess and toEmbedPartnerOrigins", () => {
  const value = {
    token: "test-access-token",
    expiresAt: new Date("2026-01-02T03:04:05.000Z"),
    organization: { id: ORG_ID, name: "Example Org" },
    person: { id: "p1", external_id: "u_1", name: "Test Person", role: "admin" as const },
    partner: { id: "pa1", public_id: `ptn_${"t".repeat(20)}` },
    modules: ["diagnostic", "faq"],
    hidden: ["faq.import"],
  };

  it("answers the declared keys only", () => {
    const extra = { ...value, organization: { ...value.organization, status: "active" } };
    expect(toEmbedAccess(extra)).toEqual({
      access_token: "test-access-token",
      expires_at: "2026-01-02T03:04:05.000Z",
      organization: { id: ORG_ID, name: "Example Org" },
      person: { id: "p1", external_id: "u_1", name: "Test Person", role: "admin" },
      partner: { id: "pa1", public_id: `ptn_${"t".repeat(20)}` },
      modules: ["diagnostic", "faq"],
      hidden: ["faq.import"],
    });
    expect(toEmbedPartnerOrigins(["https://app.example.com"])).toEqual({
      origins: ["https://app.example.com"],
    });
  });

  it("is an internal error when the value does not fit", () => {
    expect(() => toEmbedAccess({ ...value, expiresAt: new Date(Number.NaN) })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });

  it("always answers `hidden`, empty when nothing is hidden", () => {
    expect(toEmbedAccess({ ...value, hidden: [] }).hidden).toEqual([]);
  });
});

// ----- Compile time: `pnpm typecheck` fails when the formats drift from the contract. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type ContractGrant = components["schemas"]["PartnerEmbedGrant"];
type ContractRequest = components["schemas"]["PartnerEmbedGrantRequest"];
type RequestInput = z.input<typeof embedGrantRequestSchema>;

export type GrantMatchesContract = Expect<Equal<PartnerEmbedGrant, ContractGrant>>;
export type RequestMatchesContract = Expect<Equal<RequestInput, ContractRequest>>;

type ContractRedeemRequest = components["schemas"]["EmbedGrantRedeemRequest"];
type ContractAccess = components["schemas"]["EmbedAccess"];
type ContractOrigins = components["schemas"]["EmbedPartnerOrigins"];
type RedeemInput = z.input<typeof embedRedeemRequestSchema>;

export type RedeemRequestMatchesContract = Expect<Equal<RedeemInput, ContractRedeemRequest>>;
export type AccessMatchesContract = Expect<Equal<EmbedAccess, ContractAccess>>;
export type OriginsMatchContract = Expect<Equal<EmbedPartnerOrigins, ContractOrigins>>;
