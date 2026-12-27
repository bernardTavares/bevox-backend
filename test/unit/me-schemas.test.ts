/**
 * Unit — the wire formats of the login's own routes
 * (src/modules/me/schemas.ts):
 *
 *  - `toMe`: the person (its id, name, e-mail and language), each membership (its id, status, effective role,
 *    profile, business function, organization with its status, and its
 *    access as `TeamAccess`, or null), and `can_create_organization`;
 *  - only the declared keys leave (a stored column such as the adjustments or
 *    whether an invitation is open never does), and a shape that does not
 *    pass is a server fault.
 */
import { describe, expect, it } from "vitest";

import { MeSchema, toMe } from "@/modules/me/schemas.js";
import type { MeView } from "@/modules/me/service.js";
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
