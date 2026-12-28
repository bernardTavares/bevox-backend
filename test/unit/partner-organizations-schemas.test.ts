import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type { TimedOrganizationRow } from "@/modules/organizations/repository.js";
import { type OrganizationView, toOrganizationView } from "@/modules/organizations/schemas.js";
import {
  organizationStatusChangeSchema,
  type PartnerOrganization,
  partnerOrganizationCreateSchema,
  type PartnerOrganizationCreated,
  partnerOrganizationListQuerySchema,
  type PartnerOrganizationPage,
  toPartnerOrganization,
  toPartnerOrganizationCreated,
  toPartnerOrganizationPage,
} from "@/modules/partners/organizations.schemas.js";
import type { components } from "@/types/api.js";

/**
 * The bodies and answers of the partner's organization routes, and the
 * organization as its own routes answer it. Every organization here is made
 * up.
 */

const ORG_ID = "01890000-0000-7000-8000-000000000001";
const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";

function valid(): Record<string, unknown> {
  return {
    external_id: "ext-001",
    name: "Example Clinic",
    niche: "clinic",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
  };
}

function accepts(body: unknown): boolean {
  return partnerOrganizationCreateSchema.safeParse(body).success;
}

const ROW: TimedOrganizationRow = {
  id: ORG_ID,
  name: "Example Clinic",
  business_name: "Example Clinic",
  legal_name: null,
  niche: "clinic",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
  onboarding_stage: "welcome",
  ai_mode: "manual_assisted",
  status: "suspended",
  partner_id: PARTNER_ID,
  external_id: "ext-001",
  status_changed_by: "partner",
  status_changed_at: new Date("2026-01-02T03:04:05.000Z"),
  status_reason: "Test reason",
  created_at: new Date("2026-01-01T00:00:00.000Z"),
  updated_at: new Date("2026-01-02T03:04:05.000Z"),
};

describe("partnerOrganizationCreateSchema", () => {
  it("accepts the required fields, and the two optional names", () => {
    expect(partnerOrganizationCreateSchema.parse(valid())).toEqual(valid());
    const full = { ...valid(), business_name: "Example Clinic Ltd", legal_name: "Example Ltd" };
    expect(partnerOrganizationCreateSchema.parse(full)).toEqual(full);
  });

  it("accepts an owner (a name and an e-mail) and refuses a malformed one", () => {
    const owner = { name: "Example Owner", email: "owner@example.com" };
    expect(partnerOrganizationCreateSchema.parse({ ...valid(), owner }).owner).toEqual(owner);
    expect(accepts({ ...valid(), owner: { email: "owner@example.com" } })).toBe(false);
    expect(accepts({ ...valid(), owner: { name: "Example Owner", email: "nope" } })).toBe(false);
    expect(accepts({ ...valid(), owner: { ...owner, role: "admin" } })).toBe(false);
  });

  it("refuses an unknown key, the partner's id included", () => {
    expect(accepts({ ...valid(), extra: true })).toBe(false);
    expect(accepts({ ...valid(), partner_id: PARTNER_ID })).toBe(false);
    expect(accepts({ ...valid(), status: "active" })).toBe(false);
  });

  it("requires every field but the two optional names", () => {
    for (const field of ["external_id", "name", "niche", "timezone", "currency", "locale"]) {
      const body = valid();
      delete body[field];
      expect(accepts(body), field).toBe(false);
    }
  });

  it("bounds external_id to 1 to 200 characters, trimmed", () => {
    expect(accepts({ ...valid(), external_id: "" })).toBe(false);
    expect(accepts({ ...valid(), external_id: "   " })).toBe(false);
    expect(accepts({ ...valid(), external_id: "x" })).toBe(true);
    expect(accepts({ ...valid(), external_id: "x".repeat(200) })).toBe(true);
    expect(accepts({ ...valid(), external_id: "x".repeat(201) })).toBe(false);
    expect(
      partnerOrganizationCreateSchema.parse({ ...valid(), external_id: "  ext-002  " }).external_id,
    ).toBe("ext-002");
  });

  it("checks the other fields as the organization's own edit does", () => {
    expect(accepts({ ...valid(), name: "" })).toBe(false);
    expect(accepts({ ...valid(), name: "   " })).toBe(false);
    expect(accepts({ ...valid(), name: "x".repeat(201) })).toBe(false);
    expect(accepts({ ...valid(), niche: "x".repeat(121) })).toBe(false);
    expect(accepts({ ...valid(), timezone: "Mars/Olympus" })).toBe(false);
    expect(accepts({ ...valid(), currency: "XXXX" })).toBe(false);
    expect(accepts({ ...valid(), locale: "not a locale" })).toBe(false);
    expect(accepts({ ...valid(), legal_name: "x".repeat(201) })).toBe(false);
    expect(accepts({ ...valid(), business_name: "" })).toBe(false);
  });
});

describe("partnerOrganizationListQuerySchema", () => {
  it("accepts no filter, each status and an exact external id", () => {
    expect(partnerOrganizationListQuerySchema.parse({})).toEqual({});
    for (const status of ["active", "suspended", "disabled"]) {
      expect(partnerOrganizationListQuerySchema.parse({ status })).toEqual({ status });
    }
    expect(partnerOrganizationListQuerySchema.parse({ external_id: "ext-001" })).toEqual({
      external_id: "ext-001",
    });
  });

  it("leaves the page parameters to the pagination schema", () => {
    expect(partnerOrganizationListQuerySchema.parse({ page: "2", per_page: "5" })).toEqual({});
  });

  it("refuses a deleted status, another status and an external id out of bounds", () => {
    for (const status of ["deleted", "open", ""]) {
      expect(partnerOrganizationListQuerySchema.safeParse({ status }).success, status).toBe(false);
    }
    expect(partnerOrganizationListQuerySchema.safeParse({ external_id: "" }).success).toBe(false);
    expect(
      partnerOrganizationListQuerySchema.safeParse({ external_id: "x".repeat(201) }).success,
    ).toBe(false);
  });
});

describe("organizationStatusChangeSchema", () => {
  it("requires a reason of 1 to 500 characters, trimmed", () => {
    expect(organizationStatusChangeSchema.parse({ reason: "  Test reason  " })).toEqual({
      reason: "Test reason",
    });
    expect(organizationStatusChangeSchema.safeParse({}).success).toBe(false);
    expect(organizationStatusChangeSchema.safeParse({ reason: "" }).success).toBe(false);
    expect(organizationStatusChangeSchema.safeParse({ reason: "   " }).success).toBe(false);
    expect(organizationStatusChangeSchema.safeParse({ reason: "x".repeat(500) }).success).toBe(
      true,
    );
    expect(organizationStatusChangeSchema.safeParse({ reason: "x".repeat(501) }).success).toBe(
      false,
    );
  });

  it("refuses an unknown key, a target status included", () => {
    expect(
      organizationStatusChangeSchema.safeParse({ reason: "Test reason", status: "disabled" })
        .success,
    ).toBe(false);
  });
});

describe("toPartnerOrganization", () => {
  it("answers every declared field, dates in ISO 8601, and never the partner's id", () => {
    const out = toPartnerOrganization(ROW);
    expect(out).toEqual({
      id: ORG_ID,
      external_id: "ext-001",
      name: "Example Clinic",
      business_name: "Example Clinic",
      legal_name: null,
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      onboarding_stage: "welcome",
      ai_mode: "manual_assisted",
      status: "suspended",
      status_changed_by: "partner",
      status_changed_at: "2026-01-02T03:04:05.000Z",
      status_reason: "Test reason",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T03:04:05.000Z",
    });
    expect(out).not.toHaveProperty("partner_id");
  });

  it("keeps the status fields null when nobody changed the status", () => {
    const out = toPartnerOrganization({
      ...ROW,
      status: "active",
      status_changed_by: null,
      status_changed_at: null,
      status_reason: null,
    });
    expect(out.status_changed_by).toBeNull();
    expect(out.status_changed_at).toBeNull();
    expect(out.status_reason).toBeNull();
  });

  it.each(["staff", "partner", "user", "system"] as const)(
    "answers an organization whose status was changed by %s",
    (by) => {
      // `user` and `system`: disabled because the account of its only owner was
      // deleted. That never happens to a partner's organization, but the read
      // does not fail on a stored value the column allows.
      const out = toPartnerOrganization({
        ...ROW,
        status: "disabled",
        status_changed_by: by,
        status_reason: "owner_account_deleted",
      });
      expect(out.status).toBe("disabled");
      expect(out.status_changed_by).toBe(by);
    },
  );

  it("is an internal error for a value of status_changed_by the column does not allow", () => {
    expect(() => toPartnerOrganization({ ...ROW, status_changed_by: "cli" as never })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });

  it("is an internal error for a deleted organization or an invalid date", () => {
    expect(() => toPartnerOrganization({ ...ROW, status: "deleted" })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
    expect(() => toPartnerOrganization({ ...ROW, created_at: new Date(Number.NaN) })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });

  it("wraps a creation and a page", () => {
    expect(toPartnerOrganizationCreated(ROW, false)).toEqual({
      organization: toPartnerOrganization(ROW),
      created: false,
    });
    expect(toPartnerOrganizationPage([ROW], 2, 1, 3)).toEqual({
      data: [toPartnerOrganization(ROW)],
      pagination: { page: 2, per_page: 1, total: 3, total_pages: 3 },
    });
  });
});

describe("toOrganizationView", () => {
  it("answers the organization as before partners: none of the five partner fields", () => {
    const view = toOrganizationView(ROW);
    expect(view).toEqual({
      id: ORG_ID,
      name: "Example Clinic",
      business_name: "Example Clinic",
      legal_name: null,
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      onboarding_stage: "welcome",
      ai_mode: "manual_assisted",
      status: "suspended",
    });
    for (const field of [
      "partner_id",
      "external_id",
      "status_changed_by",
      "status_changed_at",
      "status_reason",
      "created_at",
      "updated_at",
    ]) {
      expect(view, field).not.toHaveProperty(field);
    }
  });
});

// ----- Compile time: `pnpm typecheck` fails when the formats drift from the contract. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type CreateInput = z.input<typeof partnerOrganizationCreateSchema>;
type StatusChangeInput = z.input<typeof organizationStatusChangeSchema>;

export type CreateRequestMatchesContract = Expect<
  Equal<CreateInput, components["schemas"]["PartnerOrganizationCreateRequest"]>
>;
export type OrganizationMatchesContract = Expect<
  Equal<PartnerOrganization, components["schemas"]["PartnerOrganization"]>
>;
export type CreatedMatchesContract = Expect<
  Equal<PartnerOrganizationCreated, components["schemas"]["PartnerOrganizationCreated"]>
>;
export type PageMatchesContract = Expect<
  Equal<PartnerOrganizationPage, components["schemas"]["PartnerOrganizationPage"]>
>;
export type StatusChangeMatchesContract = Expect<
  Equal<StatusChangeInput, components["schemas"]["OrganizationStatusChangeRequest"]>
>;
export type ViewIsNotGeneric = Expect<Equal<keyof OrganizationView, OrganizationViewKey>>;
type OrganizationViewKey =
  | "id"
  | "name"
  | "business_name"
  | "legal_name"
  | "niche"
  | "timezone"
  | "currency"
  | "locale"
  | "onboarding_stage"
  | "ai_mode"
  | "status";
