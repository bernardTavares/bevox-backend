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
 *    it, and the owner's membership id;
 *  - `MeDeletionRequestSchema`: only `confirm_organization_ids`, required, a
 *    list of at most 50 UUIDs (empty when nothing is to be disabled);
 *  - `toMeDeletionPreview`: where the deletion stands, each organization with
 *    its id, its name, the membership, the effect and the count of the other
 *    active people, and the count of the invitations; never the
 *    organization's status nor anything of another person;
 *  - `toMeDeletionResult`: `deleted` or `pending`, and nothing else.
 */
import { describe, expect, it } from "vitest";

import {
  ME_DELETION_MAX_CONFIRMED,
  MeDeletionPreviewSchema,
  MeDeletionRequestSchema,
  MeDeletionResultSchema,
  MeLanguageUpdateSchema,
  MeOrganizationCreateSchema,
  MeSchema,
  toMe,
  toMeDeletionPreview,
  toMeDeletionResult,
  toMeOrganizationCreated,
  toMePerson,
} from "@/modules/me/schemas.js";
import type { MeDeletionPreviewView, MeView } from "@/modules/me/service.js";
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

describe("MeDeletionRequestSchema", () => {
  const A = "00000000-0000-7000-8000-0000000000c1";
  const B = "01890a5d-ac96-774b-bcce-b302099f3000";
  const accepts = (body: unknown) => MeDeletionRequestSchema.safeParse(body).success;

  it("takes the organizations confirmed, and an empty list when none is to be disabled", () => {
    expect(MeDeletionRequestSchema.parse({ confirm_organization_ids: [A, B] })).toEqual({
      confirm_organization_ids: [A, B],
    });
    expect(MeDeletionRequestSchema.parse({ confirm_organization_ids: [] })).toEqual({
      confirm_organization_ids: [],
    });
  });

  it("takes at most fifty", () => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`);
    expect(ME_DELETION_MAX_CONFIRMED).toBe(50);
    expect(accepts({ confirm_organization_ids: ids(50) })).toBe(true);
    expect(accepts({ confirm_organization_ids: ids(51) })).toBe(false);
  });

  it.each([[["not-an-id"]], [[A, ""]], [[5]], [[null]], [[{ id: A }]], [A], [null], [{}], [true]])(
    "refuses %j as the list",
    (value) => {
      expect(accepts({ confirm_organization_ids: value })).toBe(false);
    },
  );

  it("refuses a missing list, another field and a body that is not an object", () => {
    expect(accepts({})).toBe(false);
    expect(accepts({ confirm_organization_ids: [A], confirm: true })).toBe(false);
    expect(accepts({ confirm_organization_ids: [A], person_id: A })).toBe(false);
    expect(accepts({ confirm_organization_ids: [A], state: "deleted" })).toBe(false);
    expect(accepts(undefined)).toBe(false);
    expect(accepts(null)).toBe(false);
    expect(accepts([A])).toBe(false);
  });
});

describe("toMeDeletionPreview", () => {
  const VIEW: MeDeletionPreviewView = {
    state: "none",
    organizations: [
      {
        membership_id: "00000000-0000-7000-8000-0000000000b1",
        organization: {
          id: "00000000-0000-7000-8000-0000000000c1",
          name: "Example Clinic",
          status: "suspended",
        },
        effect: "organization_disabled",
        other_active_members: 2,
      },
      {
        membership_id: "00000000-0000-7000-8000-0000000000b2",
        organization: {
          id: "00000000-0000-7000-8000-0000000000c2",
          name: "Example Studio",
          status: "active",
        },
        effect: "membership_ends",
        other_active_members: 0,
      },
    ],
    pendingInvitations: 3,
  };

  it("the state, each organization with its effect, and how many invitations are cancelled", () => {
    expect(toMeDeletionPreview(VIEW)).toEqual({
      state: "none",
      organizations: [
        {
          organization: { id: "00000000-0000-7000-8000-0000000000c1", name: "Example Clinic" },
          membership_id: "00000000-0000-7000-8000-0000000000b1",
          effect: "organization_disabled",
          other_active_members: 2,
        },
        {
          organization: { id: "00000000-0000-7000-8000-0000000000c2", name: "Example Studio" },
          membership_id: "00000000-0000-7000-8000-0000000000b2",
          effect: "membership_ends",
          other_active_members: 0,
        },
      ],
      pending_invitations: 3,
    });
  });

  it.each(["pending", "deleted"] as const)(
    "an account already deleted: %s, and nothing else",
    (state) => {
      expect(toMeDeletionPreview({ state, organizations: [], pendingInvitations: 0 })).toEqual({
        state,
        organizations: [],
        pending_invitations: 0,
      });
    },
  );

  it("never lets out a key that is not declared: the organization's status, or anything read next to it", () => {
    const first = VIEW.organizations[0]!;
    const wide = {
      ...VIEW,
      person: { name: "Another Person", email: "another.person@example.com" },
      organizations: [
        {
          ...first,
          organization: { ...first.organization, partner_id: "p", owner_name: "Another Person" },
          other_active_owners: 1,
          names: ["Another Person"],
        },
      ],
    } as unknown as MeDeletionPreviewView;
    const out = toMeDeletionPreview(wide);
    expect(Object.keys(out).sort()).toEqual(["organizations", "pending_invitations", "state"]);
    expect(Object.keys(out.organizations[0]!).sort()).toEqual([
      "effect",
      "membership_id",
      "organization",
      "other_active_members",
    ]);
    expect(Object.keys(out.organizations[0]!.organization).sort()).toEqual(["id", "name"]);
    expect(JSON.stringify(out)).not.toContain("Another Person");
    expect(JSON.stringify(out)).not.toContain("suspended");
  });

  it("a shape that does not pass is a server fault", () => {
    for (const bad of [
      { ...VIEW, state: "gone" },
      { ...VIEW, pendingInvitations: -1 },
      { ...VIEW, pendingInvitations: 1.5 },
      {
        ...VIEW,
        organizations: [{ ...VIEW.organizations[0]!, effect: "organization_deleted" }],
      },
      {
        ...VIEW,
        organizations: [{ ...VIEW.organizations[0]!, other_active_members: -1 }],
      },
    ]) {
      expect(() => toMeDeletionPreview(bad as unknown as MeDeletionPreviewView)).toThrowError(
        expect.objectContaining({ code: "INTERNAL" }),
      );
    }
  });

  it("the schemas are closed", () => {
    const out = toMeDeletionPreview(VIEW);
    expect(MeDeletionPreviewSchema.safeParse({ ...out, extra: 1 }).success).toBe(false);
    expect(
      MeDeletionPreviewSchema.safeParse({
        ...out,
        organizations: [{ ...out.organizations[0]!, extra: 1 }],
      }).success,
    ).toBe(false);
    expect(MeDeletionResultSchema.safeParse({ state: "deleted", extra: 1 }).success).toBe(false);
  });
});

describe("toMeDeletionResult", () => {
  it.each(["deleted", "pending"] as const)("%s, and nothing else", (state) => {
    const wide = { state, personId: "00000000-0000-7000-8000-0000000000a1", membershipsEnded: 2 };
    expect(toMeDeletionResult(wide)).toEqual({ state });
  });

  it("a state that is not one of the two is a server fault", () => {
    for (const state of ["none", "gone", null, undefined]) {
      expect(() => toMeDeletionResult({ state } as never)).toThrowError(
        expect.objectContaining({ code: "INTERNAL" }),
      );
    }
  });
});
