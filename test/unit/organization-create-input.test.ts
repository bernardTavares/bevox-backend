/**
 * Unit — the check of an organization's creation input
 * (`checkCreateOrganizationInput`, src/modules/organizations/lifecycle.ts):
 * required fields, time zone, currency and locale through `Intl`, the
 * partner's identifier, and what a partner may create.
 */
import { describe, expect, it } from "vitest";

import {
  checkCreateOrganizationInput,
  type CreateOrganizationInput,
  type OrganizationAuthor,
} from "@/modules/organizations/lifecycle.js";

const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8002";
const OTHER_PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8004";

const STAFF: OrganizationAuthor = {
  kind: "staff",
  staffId: "01890a5d-ac96-774b-bcce-b302099a8001",
  role: "bevox_admin",
};
const PARTNER: OrganizationAuthor = {
  kind: "partner",
  partnerId: PARTNER_ID,
  credentialPrefix: "exampleprefix",
};

const VALID: CreateOrganizationInput = {
  name: "Example Organization",
  niche: "clinic",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

function refusal(input: unknown, author: OrganizationAuthor = STAFF) {
  try {
    checkCreateOrganizationInput(input as CreateOrganizationInput, author);
  } catch (err) {
    return err as { name: string; code: string; details?: Record<string, unknown> };
  }
  throw new Error("expected a refusal");
}

describe("checkCreateOrganizationInput", () => {
  it("keeps the data as given; the business name takes the name", () => {
    expect(checkCreateOrganizationInput(VALID, STAFF)).toEqual({
      name: "Example Organization",
      businessName: "Example Organization",
      legalName: null,
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      partnerId: null,
      externalId: null,
      owner: null,
    });
  });

  it("keeps an owner, trimmed; its e-mail is never in a refusal", () => {
    expect(
      checkCreateOrganizationInput(
        { ...VALID, owner: { name: " Test Owner ", email: " owner@example.com " } },
        STAFF,
      ),
    ).toMatchObject({ owner: { name: "Test Owner", email: "owner@example.com" } });

    for (const owner of [
      { name: "Test Owner", email: "not-an-address" },
      { name: "", email: "owner@example.com" },
      { name: "Test Owner" },
      { name: "Test Owner", email: "owner@example.com", role: "admin" },
    ]) {
      const err = refusal({ ...VALID, owner } as Record<string, unknown>);
      expect(err.code, JSON.stringify(owner)).toBe("INVALID_INPUT");
      expect(err.details?.field).toBe("owner");
      const message = (err as unknown as Error).message;
      expect(JSON.stringify({ ...err, message })).not.toContain("not-an-address");
    }
  });

  it("keeps a business name, a legal name, the partner and the trimmed identifier", () => {
    expect(
      checkCreateOrganizationInput(
        {
          ...VALID,
          businessName: "Example Business",
          legalName: "Example Legal Name",
          partnerId: PARTNER_ID,
          externalId: "  ext-001  ",
        },
        STAFF,
      ),
    ).toMatchObject({
      businessName: "Example Business",
      legalName: "Example Legal Name",
      partnerId: PARTNER_ID,
      externalId: "ext-001",
    });
  });

  it.each([
    ["name", { name: undefined }],
    ["name", { name: "" }],
    ["name", { name: "   " }],
    ["name", { name: "x".repeat(201) }],
    ["niche", { niche: undefined }],
    ["niche", { niche: "x".repeat(121) }],
    ["timezone", { timezone: undefined }],
    ["timezone", { timezone: "Mars/Phobos" }],
    ["currency", { currency: undefined }],
    ["currency", { currency: "brl" }],
    ["currency", { currency: "XXX1" }],
    ["locale", { locale: undefined }],
    ["locale", { locale: "not a locale" }],
    ["businessName", { businessName: "" }],
    ["legalName", { legalName: "x".repeat(201) }],
    ["partnerId", { partnerId: "not-a-uuid" }],
    ["externalId", { partnerId: PARTNER_ID, externalId: "   " }],
    ["externalId", { partnerId: PARTNER_ID, externalId: "x".repeat(201) }],
  ])("refuses an invalid %s", (field, change) => {
    const err = refusal({ ...VALID, ...change });
    expect(err.name).toBe("AppError");
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.details?.field).toBe(field);
  });

  it("refuses a field it does not know", () => {
    const err = refusal({ ...VALID, status: "suspended" });
    expect(err.code).toBe("INVALID_INPUT");
  });

  it("a partner creates for itself, with an identifier", () => {
    expect(
      checkCreateOrganizationInput(
        { ...VALID, partnerId: PARTNER_ID, externalId: "ext-001" },
        PARTNER,
      ),
    ).toMatchObject({ partnerId: PARTNER_ID, externalId: "ext-001" });
  });

  it("a partner without an identifier is refused", () => {
    const err = refusal({ ...VALID, partnerId: PARTNER_ID }, PARTNER);
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.details?.field).toBe("externalId");
  });

  it("a partner creating for another partner, or for nobody, is refused", () => {
    expect(refusal({ ...VALID, partnerId: OTHER_PARTNER_ID, externalId: "x" }, PARTNER).code).toBe(
      "FORBIDDEN",
    );
    expect(refusal({ ...VALID, externalId: "x" }, PARTNER).code).toBe("FORBIDDEN");
  });
});
