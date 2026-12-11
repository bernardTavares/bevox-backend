import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type {
  PartnerChangeRow,
  PartnerCredentialSummaryRow,
  StaffPartnerDetailRow,
  StaffPartnerRow,
} from "@/modules/partners/repository.js";
import {
  type StaffPartner,
  type StaffPartnerChange,
  type StaffPartnerChangePage,
  staffPartnerCreateSchema,
  type StaffPartnerCredential,
  type StaffPartnerCredentialIssued,
  staffPartnerCredentialIssueSchema,
  type StaffPartnerDetail,
  staffPartnerLinkSchema,
  staffPartnerListQuerySchema,
  staffPartnerOriginAddSchema,
  type StaffPartnerOrigin,
  type StaffPartnerPage,
  staffPartnerPatchSchema,
  toStaffPartner,
  toStaffPartnerChange,
  toStaffPartnerChangePage,
  toStaffPartnerCredential,
  toStaffPartnerCredentialIssued,
  toStaffPartnerDetail,
  toStaffPartnerOrigin,
  toStaffPartnerPage,
} from "@/modules/partners/staff.schemas.js";
import type { components } from "@/types/api.js";

/**
 * The bodies, filters and answers of the staff partner routes. Every partner,
 * key, origin and organization here is made up: the "key" below is not one.
 */

const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const CREDENTIAL_ID = "01890000-0000-7000-8000-0000000000c1";
const ORIGIN_ID = "01890000-0000-7000-8000-0000000000d1";
const ORG_ID = "01890000-0000-7000-8000-000000000001";
const STAFF_ID = "01890000-0000-7000-8000-00000000f001";
const CHANGE_ID = "01890000-0000-7000-8000-0000000000e1";
const REASON = "Test reason";
const FAKE_KEY = "test-not-a-real-partner-key";
const FAKE_HASH = "0".repeat(64);

const PARTNER: StaffPartnerRow = {
  id: PARTNER_ID,
  public_id: "ptn_example0001",
  name: "Example Partner",
  status: "active",
  max_organizations: 50,
  organization_count: 2,
  created_at: new Date("2026-01-01T00:00:00.000Z"),
  updated_at: new Date("2026-01-02T00:00:00.000Z"),
};

const CREDENTIAL: PartnerCredentialSummaryRow = {
  id: CREDENTIAL_ID,
  key_prefix: "test_prefix",
  label: "test key",
  created_at: new Date("2026-01-03T00:00:00.000Z"),
  last_used_at: null,
  revoked_at: new Date("2026-01-04T00:00:00.000Z"),
};

const DETAIL: StaffPartnerDetailRow = {
  ...PARTNER,
  credentials: [CREDENTIAL],
  origins: [
    {
      id: ORIGIN_ID,
      origin: "https://app.example.com",
      created_at: new Date("2026-01-05T00:00:00.000Z"),
    },
  ],
  organizations: [{ id: ORG_ID, name: "Example Clinic", status: "active", external_id: null }],
};

const CHANGE: PartnerChangeRow = {
  id: CHANGE_ID,
  action: "renamed",
  actor_type: "staff",
  actor_staff_id: STAFF_ID,
  actor_name: "Staff admin",
  reason: REASON,
  before_json: { name: "Old" },
  after_json: { name: "New" },
  created_at: new Date("2026-01-06T00:00:00.000Z"),
};

function accepts(schema: z.ZodType, body: unknown): boolean {
  return schema.safeParse(body).success;
}

describe("staffPartnerCreateSchema", () => {
  it("takes a name of 1 to 200 characters, trimmed, and the reason", () => {
    expect(staffPartnerCreateSchema.parse({ name: " Example ", reason: REASON })).toEqual({
      name: "Example",
      reason: REASON,
    });
    expect(accepts(staffPartnerCreateSchema, { name: "Example" })).toBe(false);
    expect(accepts(staffPartnerCreateSchema, { name: "  ", reason: REASON })).toBe(false);
    expect(accepts(staffPartnerCreateSchema, { name: "x".repeat(201), reason: REASON })).toBe(
      false,
    );
    expect(accepts(staffPartnerCreateSchema, { name: "x", reason: REASON, extra: 1 })).toBe(false);
  });
});

describe("staffPartnerPatchSchema", () => {
  it("takes a name, a ceiling or both, with the reason", () => {
    expect(staffPartnerPatchSchema.parse({ name: "New", reason: REASON })).toEqual({
      name: "New",
      reason: REASON,
    });
    expect(staffPartnerPatchSchema.parse({ max_organizations: 0, reason: REASON })).toEqual({
      max_organizations: 0,
      reason: REASON,
    });
    expect(
      accepts(staffPartnerPatchSchema, { name: "N", max_organizations: 9, reason: REASON }),
    ).toBe(true);
  });

  it("requires the reason and at least one of the two", () => {
    expect(accepts(staffPartnerPatchSchema, { reason: REASON })).toBe(false);
    expect(accepts(staffPartnerPatchSchema, { name: "New" })).toBe(false);
  });

  it("bounds the ceiling to an integer from 0 to 100000, and refuses an unknown key", () => {
    for (const max of [-1, 100_001, 1.5, "5"]) {
      expect(
        accepts(staffPartnerPatchSchema, { max_organizations: max, reason: REASON }),
        `${max}`,
      ).toBe(false);
    }
    expect(accepts(staffPartnerPatchSchema, { max_organizations: 100_000, reason: REASON })).toBe(
      true,
    );
    expect(accepts(staffPartnerPatchSchema, { status: "disabled", reason: REASON })).toBe(false);
  });
});

describe("the bodies of keys, origins and links", () => {
  it("a key takes an optional label of 1 to 200 characters, and the reason", () => {
    expect(staffPartnerCredentialIssueSchema.parse({ reason: REASON })).toEqual({ reason: REASON });
    expect(staffPartnerCredentialIssueSchema.parse({ label: " ci ", reason: REASON })).toEqual({
      label: "ci",
      reason: REASON,
    });
    expect(accepts(staffPartnerCredentialIssueSchema, { label: "", reason: REASON })).toBe(false);
    expect(
      accepts(staffPartnerCredentialIssueSchema, { label: "x".repeat(201), reason: REASON }),
    ).toBe(false);
    expect(accepts(staffPartnerCredentialIssueSchema, { label: "ci" })).toBe(false);
    expect(accepts(staffPartnerCredentialIssueSchema, { key: FAKE_KEY, reason: REASON })).toBe(
      false,
    );
  });

  it("an origin is required, with the reason", () => {
    expect(
      staffPartnerOriginAddSchema.parse({ origin: "https://app.example.com", reason: REASON }),
    ).toEqual({ origin: "https://app.example.com", reason: REASON });
    expect(accepts(staffPartnerOriginAddSchema, { reason: REASON })).toBe(false);
    expect(accepts(staffPartnerOriginAddSchema, { origin: "", reason: REASON })).toBe(false);
    expect(accepts(staffPartnerOriginAddSchema, { origin: "https://app.example.com" })).toBe(false);
    expect(
      accepts(staffPartnerOriginAddSchema, {
        origin: `https://${"x".repeat(300)}`,
        reason: REASON,
      }),
    ).toBe(false);
  });

  it("a link takes an optional external id of 1 to 200 characters, and the reason", () => {
    expect(staffPartnerLinkSchema.parse({ reason: REASON })).toEqual({ reason: REASON });
    expect(staffPartnerLinkSchema.parse({ external_id: " e-1 ", reason: REASON })).toEqual({
      external_id: "e-1",
      reason: REASON,
    });
    expect(accepts(staffPartnerLinkSchema, { external_id: "", reason: REASON })).toBe(false);
    expect(accepts(staffPartnerLinkSchema, { external_id: "x".repeat(201), reason: REASON })).toBe(
      false,
    );
    expect(accepts(staffPartnerLinkSchema, { external_id: "e-1" })).toBe(false);
  });
});

describe("staffPartnerListQuerySchema", () => {
  it("accepts no filter, each status and a part of the name", () => {
    expect(staffPartnerListQuerySchema.parse({ page: "1" })).toEqual({});
    expect(staffPartnerListQuerySchema.parse({ status: "active" })).toEqual({ status: "active" });
    expect(staffPartnerListQuerySchema.parse({ status: "disabled" })).toEqual({
      status: "disabled",
    });
    expect(staffPartnerListQuerySchema.parse({ q: " exa " })).toEqual({ q: "exa" });
  });

  it("refuses another status and a q out of bounds", () => {
    expect(accepts(staffPartnerListQuerySchema, { status: "suspended" })).toBe(false);
    expect(accepts(staffPartnerListQuerySchema, { q: "" })).toBe(false);
    expect(accepts(staffPartnerListQuerySchema, { q: "x".repeat(101) })).toBe(false);
  });
});

describe("the answers", () => {
  it("a partner, with its count of organizations", () => {
    expect(toStaffPartner(PARTNER)).toEqual({
      id: PARTNER_ID,
      public_id: "ptn_example0001",
      name: "Example Partner",
      status: "active",
      max_organizations: 50,
      organization_count: 2,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
    });
    expect(toStaffPartnerPage([PARTNER], 1, 20, 1)).toEqual({
      data: [toStaffPartner(PARTNER)],
      pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
    });
  });

  it("a credential never carries a key or a hash, even when the row does", () => {
    const leaky = { ...CREDENTIAL, key: FAKE_KEY, key_hash: FAKE_HASH, hash: FAKE_HASH };
    const out = toStaffPartnerCredential(leaky);
    expect(out).toEqual({
      id: CREDENTIAL_ID,
      prefix: "test_prefix",
      label: "test key",
      created_at: "2026-01-03T00:00:00.000Z",
      last_used_at: null,
      revoked_at: "2026-01-04T00:00:00.000Z",
    });
    expect(Object.keys(out).sort()).toEqual([
      "created_at",
      "id",
      "label",
      "last_used_at",
      "prefix",
      "revoked_at",
    ]);
    expect(JSON.stringify(out)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(out)).not.toContain(FAKE_HASH);
  });

  it("the detail: the partner, its credentials, origins and organizations, never a key or a hash", () => {
    const leaky: StaffPartnerDetailRow = {
      ...DETAIL,
      credentials: [{ ...CREDENTIAL, key_hash: FAKE_HASH } as PartnerCredentialSummaryRow],
    };
    const out = toStaffPartnerDetail(leaky);
    expect(out).toEqual({
      ...toStaffPartner(PARTNER),
      credentials: [toStaffPartnerCredential(CREDENTIAL)],
      origins: [
        {
          id: ORIGIN_ID,
          origin: "https://app.example.com",
          created_at: "2026-01-05T00:00:00.000Z",
        },
      ],
      organizations: [{ id: ORG_ID, name: "Example Clinic", status: "active", external_id: null }],
    });
    expect(JSON.stringify(out)).not.toContain(FAKE_HASH);
    expect(toStaffPartnerOrigin(DETAIL.origins[0]!)).toEqual(out.origins[0]);
  });

  it("the issued key: the one answer that carries the key", () => {
    expect(
      toStaffPartnerCredentialIssued({
        key: FAKE_KEY,
        prefix: "test_prefix",
        credential_id: CREDENTIAL_ID,
        label: null,
      }),
    ).toEqual({ key: FAKE_KEY, prefix: "test_prefix", credential_id: CREDENTIAL_ID, label: null });
  });

  it("a change, with the staff account's name; a change of the command line has none", () => {
    expect(toStaffPartnerChange(CHANGE)).toEqual({
      id: CHANGE_ID,
      action: "renamed",
      actor_type: "staff",
      actor_staff_id: STAFF_ID,
      actor_name: "Staff admin",
      reason: REASON,
      before: { name: "Old" },
      after: { name: "New" },
      created_at: "2026-01-06T00:00:00.000Z",
    });
    const cli = toStaffPartnerChange({
      ...CHANGE,
      actor_type: "cli",
      actor_staff_id: null,
      actor_name: null,
      reason: null,
      before_json: null,
    });
    expect(cli).toMatchObject({ actor_type: "cli", actor_staff_id: null, actor_name: null });
    expect(cli.before).toBeNull();
    expect(toStaffPartnerChangePage([CHANGE], 2, 1, 2)).toEqual({
      data: [toStaffPartnerChange(CHANGE)],
      pagination: { page: 2, per_page: 1, total: 2, total_pages: 2 },
    });
  });

  it("is an internal error for a row out of shape", () => {
    expect(() => toStaffPartner({ ...PARTNER, status: "paused" as "active" })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
    expect(() => toStaffPartnerChange({ ...CHANGE, action: "unknown" })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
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

export type StaffPartnerAssertions = [
  Expect<Same<StaffPartner, Api["StaffPartner"]>>,
  Expect<Same<StaffPartnerPage, Api["StaffPartnerPage"]>>,
  Expect<Same<StaffPartnerDetail, Api["StaffPartnerDetail"]>>,
  Expect<Same<StaffPartnerCredential, Api["StaffPartnerCredential"]>>,
  Expect<Same<StaffPartnerOrigin, Api["StaffPartnerOrigin"]>>,
  Expect<Same<StaffPartnerCredentialIssued, Api["StaffPartnerCredentialIssued"]>>,
  Expect<Same<StaffPartnerChange, Api["StaffPartnerChange"]>>,
  Expect<Same<StaffPartnerChangePage, Api["StaffPartnerChangePage"]>>,
  Expect<Same<z.input<typeof staffPartnerCreateSchema>, Api["StaffPartnerCreateRequest"]>>,
  Expect<Same<z.input<typeof staffPartnerPatchSchema>, Api["StaffPartnerPatchRequest"]>>,
  Expect<
    Same<z.input<typeof staffPartnerCredentialIssueSchema>, Api["StaffPartnerCredentialRequest"]>
  >,
  Expect<Same<z.input<typeof staffPartnerOriginAddSchema>, Api["StaffPartnerOriginRequest"]>>,
  Expect<Same<z.input<typeof staffPartnerLinkSchema>, Api["StaffPartnerLinkRequest"]>>,
];
