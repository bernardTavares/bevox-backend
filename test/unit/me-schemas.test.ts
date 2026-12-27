/**
 * Unit — the wire formats of the login's own routes
 * (src/modules/me/schemas.ts):
 *
 *  - `toMe`: the person (its id, name, e-mail and language), each membership (its id, status, effective role,
 *    profile, business function, organization with its status, and its
 *    access as `TeamAccess`, or null), and `can_create_organization`;
 *  - only the declared keys leave (a stored column such as the adjustments or
 *    whether an invitation is open never does), and a shape that does not
 *    pass is a server fault;
 *  - `toMePerson`: the person alone, as the language change answers it;
 *  - `MeLanguageUpdateSchema`: only `language`, required, a language tag of 2
 *    to 12 characters or null;
 *  - `MeOrganizationCreateSchema`: the name, the time zone, the currency and
 *    the locale, all required, and nothing else;
 *  - `toMeOrganizationCreated`: the organization as its own routes answer
 *    it, and the owner's membership id.
 */
import { describe, expect, it } from "vitest";

import {
  MeLanguageUpdateSchema,
  MeOrganizationCreateSchema,
  MeSchema,
  toMe,
  toMeOrganizationCreated,
  toMePerson,
} from "@/modules/me/schemas.js";
import type { MeView } from "@/modules/me/service.js";
import type { OrganizationRow } from "@/modules/organizations/repository.js";
import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";

const PERSON: LoginPersonRow = {
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Example Person",
  email: "person@example.com",
  language: null,
};

const ROW: LoginMembershipRow = {
  membership_id: "00000000-0000-7000-8000-0000000000b1",
  role: "owner",
  status: "active",
  business_function: "Reception",
  adjustments: { hide: ["faq.import"] },
  profile: {
    id: "00000000-0000-7000-8000-0000000000d1",
    key: "owner",
    name: "Owner",
    role: "owner",
    modules: [{ module: "faq", hidden: [] }],
  },
  organization_id: "00000000-0000-7000-8000-0000000000c1",
  organization_name: "Example Clinic",
  organization_status: "suspended",
  open_invitation: true,
  ever_active: true,
};

describe("toMe", () => {
  it("the person, each membership with its organization and access, and whether it may create", () => {
    const view: MeView = {
      person: PERSON,
      memberships: [
        {
          membership: ROW,
          access: {
            role: "owner",
            modules: [
              { module: "diagnostic", hidden: [] },
              { module: "faq", hidden: ["faq.import", "faq.audit"] },
            ],
          },
        },
        {
          membership: {
            ...ROW,
            membership_id: "00000000-0000-7000-8000-0000000000b2",
            status: "disabled",
            business_function: null,
            organization_status: "active",
          },
          access: null,
        },
      ],
      canCreateOrganization: false,
    };
    expect(toMe(view)).toEqual({
      person: { id: PERSON.id, name: PERSON.name, email: PERSON.email, language: null },
      memberships: [
        {
          membership_id: ROW.membership_id,
          status: "active",
          role: "owner",
          profile: { id: ROW.profile.id, key: "owner", name: "Owner" },
          business_function: "Reception",
          organization: { id: ROW.organization_id, name: "Example Clinic", status: "suspended" },
          access: {
            role: "owner",
            modules: ["diagnostic", "faq"],
            hidden: ["faq.import", "faq.audit"],
          },
        },
        {
          membership_id: "00000000-0000-7000-8000-0000000000b2",
          status: "disabled",
          role: "owner",
          profile: { id: ROW.profile.id, key: "owner", name: "Owner" },
          business_function: null,
          organization: { id: ROW.organization_id, name: "Example Clinic", status: "active" },
          access: null,
        },
      ],
      can_create_organization: false,
    });
  });

  it("no memberships: an empty list", () => {
    expect(toMe({ person: PERSON, memberships: [], canCreateOrganization: true })).toEqual({
      person: { id: PERSON.id, name: PERSON.name, email: PERSON.email, language: null },
      memberships: [],
      can_create_organization: true,
    });
  });

  it("the person's language when chosen, and a null e-mail when it has none", () => {
    const answer = toMe({
      person: { ...PERSON, email: null, language: "en" },
      memberships: [],
      canCreateOrganization: true,
    });
    expect(answer.person).toEqual({
      id: PERSON.id,
      name: PERSON.name,
      email: null,
      language: "en",
    });
  });

  it("never lets out a stored column that is not declared", () => {
    const answer = toMe({
      person: PERSON,
      memberships: [{ membership: ROW, access: null }],
      canCreateOrganization: false,
    });
    const text = JSON.stringify(answer);
    for (const key of ["adjustments", "open_invitation", "organization_name", 'modules":[{']) {
      expect(text, key).not.toContain(key);
    }
  });

  it("a shape that does not pass is a server fault", () => {
    expect(() =>
      toMe({
        person: PERSON,
        memberships: [
          {
            membership: { ...ROW, organization_status: "deleted" as never },
            access: null,
          },
        ],
        canCreateOrganization: false,
      }),
    ).toThrow(expect.objectContaining({ code: "INTERNAL" }));
  });

  it("the schema is closed", () => {
    expect(
      MeSchema.safeParse({
        person: { ...PERSON, phone: null },
        memberships: [],
        can_create_organization: true,
      }).success,
    ).toBe(false);
  });
});

describe("toMePerson", () => {
  it("the person alone, with its language", () => {
    expect(toMePerson({ ...PERSON, language: "pt-BR" })).toEqual({
      id: PERSON.id,
      name: PERSON.name,
      email: PERSON.email,
      language: "pt-BR",
    });
  });

  it("never lets out a column that is not declared", () => {
    const row = { ...PERSON, phone: "000", clerk_user_id: "user_test_example" };
    expect(Object.keys(toMePerson(row))).toEqual(["id", "name", "email", "language"]);
  });

  it("a shape that does not pass is a server fault", () => {
    expect(() => toMePerson({ ...PERSON, name: null as never })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
  });
});

describe("MeLanguageUpdateSchema", () => {
  const accepts = (body: unknown) => MeLanguageUpdateSchema.safeParse(body).success;

  it.each(["pt-BR", "en", "en-GB", "zh-Hant-TW"])("takes %s", (language) => {
    expect(MeLanguageUpdateSchema.parse({ language })).toEqual({ language });
  });

  it("takes null, which clears it", () => {
    expect(MeLanguageUpdateSchema.parse({ language: null })).toEqual({ language: null });
  });

  it.each(["", "x", "pt_BR", "not a tag", "en-GB-oxendict", 5, true, ["en"]])(
    "refuses %j",
    (language) => {
      expect(accepts({ language })).toBe(false);
    },
  );

  it("refuses a missing language, another field and a body that is not an object", () => {
    expect(accepts({})).toBe(false);
    expect(accepts({ language: "en", name: "Another Name" })).toBe(false);
    expect(accepts({ language: "en", id: PERSON.id })).toBe(false);
    expect(accepts(undefined)).toBe(false);
    expect(accepts(null)).toBe(false);
    expect(accepts("en")).toBe(false);
  });
});

describe("MeOrganizationCreateSchema", () => {
  const BODY = {
    name: "Example Organization",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
  };
  const accepts = (body: unknown) => MeOrganizationCreateSchema.safeParse(body).success;

  it("takes the four fields as given", () => {
    expect(MeOrganizationCreateSchema.parse(BODY)).toEqual(BODY);
  });

  it.each(["name", "timezone", "currency", "locale"] as const)(
    "%s is required: nothing has a hidden default",
    (field) => {
      expect(accepts({ ...BODY, [field]: undefined })).toBe(false);
      expect(accepts({ ...BODY, [field]: null })).toBe(false);
      expect(accepts({ ...BODY, [field]: "" })).toBe(false);
    },
  );

  it.each([
    ["name", "   "],
    ["name", "n".repeat(201)],
    ["timezone", "Nowhere/City"],
    ["currency", "REAL"],
    ["locale", "pt_BR"],
  ])("refuses %s %j", (field, value) => {
    expect(accepts({ ...BODY, [field]: value })).toBe(false);
  });

  it.each(["niche", "owner", "partner_id", "external_id", "person_id", "status"])(
    "refuses %s: the body is strict",
    (field) => {
      expect(accepts({ ...BODY, [field]: "to_be_defined" })).toBe(false);
    },
  );
});

describe("toMeOrganizationCreated", () => {
  const ORGANIZATION: OrganizationRow = {
    id: "00000000-0000-7000-8000-0000000000c1",
    name: "Example Organization",
    business_name: "Example Organization",
    legal_name: null,
    niche: "to_be_defined",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
    onboarding_stage: "welcome",
    ai_mode: "copilot",
    status: "active",
    partner_id: null,
    external_id: null,
    status_changed_by: null,
    status_changed_at: null,
    status_reason: null,
  };
  const membershipId = "00000000-0000-7000-8000-0000000000b1";

  it("the organization as its own routes answer it, and the owner's membership", () => {
    expect(toMeOrganizationCreated({ organization: ORGANIZATION, membershipId })).toEqual({
      organization: {
        id: ORGANIZATION.id,
        name: "Example Organization",
        business_name: "Example Organization",
        legal_name: null,
        niche: "to_be_defined",
        timezone: "America/Sao_Paulo",
        currency: "BRL",
        locale: "pt-BR",
        onboarding_stage: "welcome",
        ai_mode: "copilot",
        status: "active",
      },
      membership_id: membershipId,
    });
  });

  it("a shape that does not pass is a server fault", () => {
    const organization = { ...ORGANIZATION, name: null as never };
    expect(() => toMeOrganizationCreated({ organization, membershipId })).toThrow(
      expect.objectContaining({ code: "INTERNAL" }),
    );
    expect(() =>
      toMeOrganizationCreated({ organization: ORGANIZATION, membershipId: null as never }),
    ).toThrow(expect.objectContaining({ code: "INTERNAL" }));
  });
});
