import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type { StaffOrganizationRow } from "@/modules/organizations/repository.js";
import {
  type StaffOrganization,
  staffOrganizationCreateSchema,
  staffOrganizationListQuerySchema,
  type StaffOrganizationPage,
  staffOrganizationPatchSchema,
  staffReasonSchema,
  toStaffOrganization,
  toStaffOrganizationPage,
} from "@/modules/organizations/staff.schemas.js";
import { containsPattern } from "@/shared/like.js";
import type { components } from "@/types/api.js";

/**
 * The bodies, filters and answers of the staff organization routes. Every
 * organization and partner here is made up.
 */

const ORG_ID = "01890000-0000-7000-8000-000000000001";
const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const REASON = "Test reason";

function valid(): Record<string, unknown> {
  return {
    name: "Example Clinic",
    niche: "clinic",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
    reason: REASON,
  };
}

function creates(body: unknown): boolean {
  return staffOrganizationCreateSchema.safeParse(body).success;
}

function patches(body: unknown): boolean {
  return staffOrganizationPatchSchema.safeParse(body).success;
}

const ROW: StaffOrganizationRow = {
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
  status_changed_by: "staff",
  status_changed_at: new Date("2026-01-02T03:04:05.000Z"),
  status_reason: REASON,
  created_at: new Date("2026-01-01T00:00:00.000Z"),
  updated_at: new Date("2026-01-02T03:04:05.000Z"),
  partner: { id: PARTNER_ID, public_id: "ptn_example0001", name: "Example Partner" },
};

describe("staffReasonSchema", () => {
  it("requires a reason of 1 to 500 characters, trimmed", () => {
    expect(staffReasonSchema.parse({ reason: `  ${REASON}  ` })).toEqual({ reason: REASON });
    expect(staffReasonSchema.safeParse({}).success).toBe(false);
    expect(staffReasonSchema.safeParse({ reason: "" }).success).toBe(false);
    expect(staffReasonSchema.safeParse({ reason: "   " }).success).toBe(false);
    expect(staffReasonSchema.safeParse({ reason: 7 }).success).toBe(false);
    expect(staffReasonSchema.safeParse({ reason: "x".repeat(500) }).success).toBe(true);
    expect(staffReasonSchema.safeParse({ reason: "x".repeat(501) }).success).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(staffReasonSchema.safeParse({ reason: REASON, status: "disabled" }).success).toBe(false);
  });
});

describe("staffOrganizationCreateSchema", () => {
  it("accepts the required fields, and every optional one", () => {
    expect(staffOrganizationCreateSchema.parse(valid())).toEqual(valid());
    const full = {
      ...valid(),
      business_name: "Example Clinic Ltd",
      legal_name: "Example Ltd",
      partner_id: PARTNER_ID,
      external_id: "ext-001",
    };
    expect(staffOrganizationCreateSchema.parse(full)).toEqual(full);
  });

  it("requires every field but the optional ones, the reason included", () => {
    for (const field of ["name", "niche", "timezone", "currency", "locale", "reason"]) {
      const body = valid();
      delete body[field];
      expect(creates(body), field).toBe(false);
    }
  });

  it("refuses an unknown key", () => {
    expect(creates({ ...valid(), extra: true })).toBe(false);
    expect(creates({ ...valid(), status: "active" })).toBe(false);
    expect(creates({ ...valid(), partnerId: PARTNER_ID })).toBe(false);
  });

  it("accepts an owner (a name and an e-mail), trimmed, and refuses a malformed one", () => {
    const owner = { name: " Example Owner ", email: " owner@example.com " };
    expect(staffOrganizationCreateSchema.parse({ ...valid(), owner }).owner).toEqual({
      name: "Example Owner",
      email: "owner@example.com",
    });
    expect(creates({ ...valid(), owner: { name: "Example Owner" } })).toBe(false);
    expect(creates({ ...valid(), owner: { name: "Example Owner", email: "nope" } })).toBe(false);
    expect(creates({ ...valid(), owner: { name: "", email: "owner@example.com" } })).toBe(false);
    expect(
      creates({ ...valid(), owner: { name: "Example Owner", email: "owner@example.com", x: 1 } }),
    ).toBe(false);
  });

  it("refuses an external id without a partner, and a partner id that is not a UUID", () => {
    expect(creates({ ...valid(), external_id: "ext-001" })).toBe(false);
    expect(creates({ ...valid(), partner_id: "ptn_example0001" })).toBe(false);
    expect(creates({ ...valid(), partner_id: PARTNER_ID })).toBe(true);
  });

  it("checks the fields as the other ways in do", () => {
    expect(creates({ ...valid(), name: "   " })).toBe(false);
    expect(creates({ ...valid(), name: "x".repeat(201) })).toBe(false);
    expect(creates({ ...valid(), niche: "x".repeat(121) })).toBe(false);
    expect(creates({ ...valid(), timezone: "Mars/Olympus" })).toBe(false);
    expect(creates({ ...valid(), currency: "XXXX" })).toBe(false);
    expect(creates({ ...valid(), locale: "not a locale" })).toBe(false);
    expect(creates({ ...valid(), business_name: "" })).toBe(false);
    expect(creates({ ...valid(), legal_name: "x".repeat(201) })).toBe(false);
    expect(creates({ ...valid(), partner_id: PARTNER_ID, external_id: "x".repeat(201) })).toBe(
      false,
    );
    expect(creates({ ...valid(), reason: " " })).toBe(false);
  });
});

describe("staffOrganizationPatchSchema", () => {
  it("accepts any of the fields with the reason", () => {
    expect(staffOrganizationPatchSchema.parse({ name: "New Name", reason: REASON })).toEqual({
      name: "New Name",
      reason: REASON,
    });
    const all = {
      name: "New Name",
      business_name: "New Business",
      legal_name: "New Legal",
      niche: "dental",
      timezone: "Europe/Lisbon",
      currency: "EUR",
      locale: "pt-PT",
      reason: REASON,
    };
    expect(staffOrganizationPatchSchema.parse(all)).toEqual(all);
  });

  it("requires the reason and at least one field", () => {
    expect(patches({ name: "New Name" })).toBe(false);
    expect(patches({ reason: REASON })).toBe(false);
    expect(patches({ name: "New Name", reason: "  " })).toBe(false);
  });

  it("refuses an unknown key, a status or a partner included", () => {
    expect(patches({ name: "New Name", reason: REASON, status: "active" })).toBe(false);
    expect(patches({ name: "New Name", reason: REASON, partner_id: PARTNER_ID })).toBe(false);
    expect(patches({ name: "New Name", reason: REASON, external_id: "ext-1" })).toBe(false);
  });

  it("refuses an invalid time zone, currency or locale, and a blank name", () => {
    expect(patches({ timezone: "Mars/Olympus", reason: REASON })).toBe(false);
    expect(patches({ currency: "XXXX", reason: REASON })).toBe(false);
    expect(patches({ locale: "not a locale", reason: REASON })).toBe(false);
    expect(patches({ name: "   ", reason: REASON })).toBe(false);
    expect(patches({ niche: "", reason: REASON })).toBe(false);
  });
});

describe("staffOrganizationListQuerySchema", () => {
  it("accepts no filter and each filter", () => {
    expect(staffOrganizationListQuerySchema.parse({})).toEqual({});
    for (const status of ["active", "suspended", "disabled"]) {
      expect(staffOrganizationListQuerySchema.parse({ status })).toEqual({ status });
    }
    expect(staffOrganizationListQuerySchema.parse({ partner_id: PARTNER_ID })).toEqual({
      partner_id: PARTNER_ID,
    });
    expect(staffOrganizationListQuerySchema.parse({ q: "  clinic " })).toEqual({ q: "clinic" });
  });

  it("leaves the page parameters to the pagination schema", () => {
    expect(staffOrganizationListQuerySchema.parse({ page: "2", per_page: "5" })).toEqual({});
  });

  it("refuses a deleted status, a partner id that is not a UUID and a q out of bounds", () => {
    for (const status of ["deleted", "open", ""]) {
      expect(staffOrganizationListQuerySchema.safeParse({ status }).success, status).toBe(false);
    }
    expect(staffOrganizationListQuerySchema.safeParse({ partner_id: "x" }).success).toBe(false);
    expect(staffOrganizationListQuerySchema.safeParse({ q: "" }).success).toBe(false);
    expect(staffOrganizationListQuerySchema.safeParse({ q: "   " }).success).toBe(false);
    expect(staffOrganizationListQuerySchema.safeParse({ q: "x".repeat(100) }).success).toBe(true);
    expect(staffOrganizationListQuerySchema.safeParse({ q: "x".repeat(101) }).success).toBe(false);
  });
});

describe("containsPattern", () => {
  it("matches the text anywhere, with %, _ and the escape character taken literally", () => {
    expect(containsPattern("clinic")).toBe("%clinic%");
    expect(containsPattern("100%")).toBe("%100\\%%");
    expect(containsPattern("a_b")).toBe("%a\\_b%");
    expect(containsPattern("a\\b")).toBe("%a\\\\b%");
  });
});

describe("toStaffOrganization", () => {
  it("answers every declared field, dates in ISO 8601, with the partner", () => {
    expect(toStaffOrganization(ROW)).toEqual({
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
      status_changed_by: "staff",
      status_changed_at: "2026-01-02T03:04:05.000Z",
      status_reason: REASON,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T03:04:05.000Z",
      partner: { id: PARTNER_ID, public_id: "ptn_example0001", name: "Example Partner" },
    });
  });

  it("answers a null partner for an organization of the platform, and no partner_id", () => {
    const out = toStaffOrganization({ ...ROW, partner_id: null, external_id: null, partner: null });
    expect(out.partner).toBeNull();
    expect(out.external_id).toBeNull();
    expect(out).not.toHaveProperty("partner_id");
  });

  it.each(["staff", "partner", "user", "system"] as const)(
    "answers an organization whose status was changed by %s",
    (by) => {
      // `user` and `system`: disabled because the account of its only owner was
      // deleted, by the person's own request or not. Staff reads it to reopen it.
      const out = toStaffOrganization({
        ...ROW,
        partner_id: null,
        external_id: null,
        partner: null,
        status: "disabled",
        status_changed_by: by,
        status_reason: "owner_account_deleted",
      });
      expect(out.status).toBe("disabled");
      expect(out.status_changed_by).toBe(by);
      expect(out.status_reason).toBe("owner_account_deleted");
    },
  );

  it("is an internal error for a value of status_changed_by the column does not allow", () => {
    expect(() => toStaffOrganization({ ...ROW, status_changed_by: "cli" as never })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });

  it("is an internal error for a deleted organization or an invalid date", () => {
    expect(() => toStaffOrganization({ ...ROW, status: "deleted" })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
    expect(() => toStaffOrganization({ ...ROW, updated_at: new Date(Number.NaN) })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });

  it("wraps a page", () => {
    expect(toStaffOrganizationPage([ROW], 2, 1, 3)).toEqual({
      data: [toStaffOrganization(ROW)],
      pagination: { page: 2, per_page: 1, total: 3, total_pages: 3 },
    });
  });
});

// ----- Compile time: `pnpm typecheck` fails when the formats drift from the contract. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
/** Resolves nested references, so two spellings of one shape compare equal. */
type Flat<T> = T extends readonly (infer U)[]
  ? Flat<U>[]
  : T extends object
    ? { [K in keyof T]: Flat<T[K]> }
    : T;
type Same<A, B> = Equal<Flat<A>, Flat<B>>;
type Api = components["schemas"];

export type StaffOrganizationAssertions = [
  Expect<Same<StaffOrganization, Api["StaffOrganization"]>>,
  Expect<Same<StaffOrganizationPage, Api["StaffOrganizationPage"]>>,
  Expect<
    Same<z.input<typeof staffOrganizationCreateSchema>, Api["StaffOrganizationCreateRequest"]>
  >,
  Expect<Same<z.input<typeof staffOrganizationPatchSchema>, Api["StaffOrganizationPatchRequest"]>>,
  Expect<Same<z.input<typeof staffReasonSchema>, Api["StaffReasonRequest"]>>,
];
