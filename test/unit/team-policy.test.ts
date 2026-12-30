/**
 * Unit — the rules of an organization's team (src/modules/team/team-policy.ts):
 * who may change a member (`mayChangeMember`: only an owner touches an owner,
 * an admin manages the rest, nobody disables themselves), whether a change
 * would leave the organization without an active owner
 * (`wouldLeaveNoOwner`), the check of an organization's access profile
 * (`checkOrganizationProfile`), the effective role of a membership
 * (`effectiveRoleOf`), who may create, change or delete an access profile
 * (`mayChangeProfile`), whether a profile's change would leave no active
 * owner (`wouldLeaveNoOwnerAfterAll`), whether an access is an owner's without
 * the team module (`ownerWithoutTeam`), the refusal reasons and the error of
 * each. No database here.
 */
import { describe, expect, it } from "vitest";

import { AppError } from "@/shared/errors.js";
import { MODULE_CATALOG, type ModuleDefinition } from "@/shared/module-catalog.js";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@/shared/organization-roles.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import {
  TEAM_ACTIONS,
  TEAM_REFUSAL_REASONS,
  checkOrganizationProfile,
  effectiveRoleOf,
  mayChangeMember,
  mayChangeProfile,
  ownerWithoutTeam,
  teamRefusalError,
  wouldLeaveNoOwner,
  wouldLeaveNoOwnerAfterAll,
  type TeamActor,
  type TeamChange,
  type TeamTarget,
} from "@/modules/team/team-policy.js";

const ACTOR_ID = "01a28651-0000-7000-8000-000000000001";
const OTHER_ID = "01a28651-0000-7000-8000-000000000002";
const THIRD_ID = "01a28651-0000-7000-8000-000000000003";

const member = (role: OrganizationRole) =>
  ({ kind: "member", role, membershipId: ACTOR_ID }) as const satisfies TeamActor;
const OWNER = member("owner");
const ADMIN = member("admin");
const OPERATOR = member("operator");
const VIEWER = member("professional_viewer");
const PARTNER: TeamActor = { kind: "partner" };
const SYSTEM: TeamActor = { kind: "system" };
const STAFF_ADMIN: TeamActor = { kind: "staff", staffRole: "bevox_admin" };
const STAFF_SUPPORT: TeamActor = { kind: "staff", staffRole: "bevox_support" };
const STAFF_OBSERVER: TeamActor = { kind: "staff", staffRole: "bevox_observer" };

const target = (fields: Partial<TeamTarget> = {}): TeamTarget => ({
  membershipId: OTHER_ID,
  role: "operator",
  status: "active",
  ...fields,
});

const ALLOWED = { allowed: true };
const refused = (reason: string) => ({ allowed: false, reason });

describe("the refusal reasons", () => {
  it("are exactly the eleven reasons of the team", () => {
    expect(TEAM_REFUSAL_REASONS).toEqual([
      "last_owner",
      "owner_only",
      "self",
      "already_member",
      "not_invited",
      "profile_in_use",
      "in_use",
      "name_taken",
      "platform_profile",
      "professional_linked",
      "owner_needs_team",
    ]);
  });

  it("each one is a 409 TEAM_INVALID_STATE with details.reason and the ids given", () => {
    for (const reason of TEAM_REFUSAL_REASONS) {
      const error = teamRefusalError(reason, { membership_id: OTHER_ID });
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({
        code: "TEAM_INVALID_STATE",
        httpStatus: 409,
        details: { reason, membership_id: OTHER_ID },
      });
    }
  });

  it("forbidden is a 403 FORBIDDEN, not a state of the membership", () => {
    expect(teamRefusalError("forbidden")).toMatchObject({ code: "FORBIDDEN", httpStatus: 403 });
  });

  it("the actions are the six the routes will use", () => {
    expect(TEAM_ACTIONS).toEqual(["update", "disable", "enable", "invite", "cancel", "resend"]);
  });
});

describe("mayChangeMember: who may manage the team at all", () => {
  it("a member with role admin or owner may", () => {
    for (const actor of [ADMIN, OWNER]) {
      for (const action of TEAM_ACTIONS) {
        expect(mayChangeMember(actor, target(), { action }), `${actor.role} ${action}`).toEqual(
          ALLOWED,
        );
      }
    }
  });

  it("a member below admin may not, whatever the action: forbidden", () => {
    for (const actor of [OPERATOR, VIEWER]) {
      for (const action of TEAM_ACTIONS) {
        expect(mayChangeMember(actor, target(), { action }), `${actor.role} ${action}`).toEqual(
          refused("forbidden"),
        );
      }
    }
  });

  it("a member below admin is forbidden before anything else, even on an owner or on itself", () => {
    expect(mayChangeMember(OPERATOR, target({ role: "owner" }), { action: "disable" })).toEqual(
      refused("forbidden"),
    );
    expect(
      mayChangeMember(OPERATOR, target({ membershipId: ACTOR_ID }), { action: "disable" }),
    ).toEqual(refused("forbidden"));
  });

  it("the partner key, the system, staff bevox_admin and bevox_support may", () => {
    for (const actor of [PARTNER, SYSTEM, STAFF_ADMIN, STAFF_SUPPORT]) {
      for (const action of TEAM_ACTIONS) {
        expect(mayChangeMember(actor, target(), { action }), `${actor.kind} ${action}`).toEqual(
          ALLOWED,
        );
      }
    }
  });

  it("staff bevox_observer only reads: forbidden", () => {
    for (const action of TEAM_ACTIONS) {
      expect(mayChangeMember(STAFF_OBSERVER, target(), { action }), action).toEqual(
        refused("forbidden"),
      );
      expect(mayChangeMember(STAFF_OBSERVER, target({ role: "owner" }), { action })).toEqual(
        refused("forbidden"),
      );
    }
  });
});

describe("mayChangeMember: only an owner touches an owner", () => {
  const ownerTarget = target({ role: "owner" });

  it("an admin may not act on an owner, whatever the action: owner_only", () => {
    for (const action of TEAM_ACTIONS) {
      expect(mayChangeMember(ADMIN, ownerTarget, { action }), action).toEqual(
        refused("owner_only"),
      );
    }
  });

  it("an admin may not change someone to owner, nor invite an owner: owner_only", () => {
    expect(mayChangeMember(ADMIN, target(), { action: "update", newRole: "owner" })).toEqual(
      refused("owner_only"),
    );
    expect(
      mayChangeMember(ADMIN, target({ status: "invited" }), { action: "invite", newRole: "owner" }),
    ).toEqual(refused("owner_only"));
    expect(
      mayChangeMember(ADMIN, target({ role: "owner", status: "invited" }), { action: "invite" }),
    ).toEqual(refused("owner_only"));
  });

  it("an admin may not change an owner to another role: owner_only", () => {
    expect(mayChangeMember(ADMIN, ownerTarget, { action: "update", newRole: "admin" })).toEqual(
      refused("owner_only"),
    );
  });

  it("staff bevox_support may not touch an owner either: owner_only", () => {
    for (const action of TEAM_ACTIONS) {
      expect(mayChangeMember(STAFF_SUPPORT, ownerTarget, { action }), action).toEqual(
        refused("owner_only"),
      );
    }
    expect(
      mayChangeMember(STAFF_SUPPORT, target(), { action: "update", newRole: "owner" }),
    ).toEqual(refused("owner_only"));
  });

  it("an owner, the partner key, the system and staff bevox_admin may", () => {
    for (const actor of [OWNER, PARTNER, SYSTEM, STAFF_ADMIN]) {
      for (const action of TEAM_ACTIONS) {
        expect(mayChangeMember(actor, ownerTarget, { action }), `${actor.kind} ${action}`).toEqual(
          ALLOWED,
        );
      }
      expect(mayChangeMember(actor, target(), { action: "update", newRole: "owner" })).toEqual(
        ALLOWED,
      );
      expect(mayChangeMember(actor, ownerTarget, { action: "update", newRole: "admin" })).toEqual(
        ALLOWED,
      );
    }
  });

  it("an admin manages every role below owner", () => {
    for (const role of ORGANIZATION_ROLES.filter((r) => r !== "owner")) {
      for (const newRole of ORGANIZATION_ROLES.filter((r) => r !== "owner")) {
        expect(
          mayChangeMember(ADMIN, target({ role }), { action: "update", newRole }),
          `${role} -> ${newRole}`,
        ).toEqual(ALLOWED);
      }
    }
  });
});

describe("mayChangeMember: nobody disables themselves", () => {
  it("a member disabling its own membership: self", () => {
    expect(
      mayChangeMember(ADMIN, target({ membershipId: ACTOR_ID, role: "admin" }), {
        action: "disable",
      }),
    ).toEqual(refused("self"));
    expect(
      mayChangeMember(OWNER, target({ membershipId: ACTOR_ID, role: "owner" }), {
        action: "disable",
      }),
    ).toEqual(refused("self"));
  });

  it("an admin disabling itself while being an owner target is owner_only first", () => {
    // Inconsistent on purpose: the owner rule is checked before the self rule.
    expect(
      mayChangeMember(ADMIN, target({ membershipId: ACTOR_ID, role: "owner" }), {
        action: "disable",
      }),
    ).toEqual(refused("owner_only"));
  });

  it("a member may still change its own membership otherwise", () => {
    expect(
      mayChangeMember(OWNER, target({ membershipId: ACTOR_ID, role: "owner" }), {
        action: "update",
        newRole: "admin",
      }),
    ).toEqual(ALLOWED);
    expect(
      mayChangeMember(ADMIN, target({ membershipId: ACTOR_ID, role: "admin" }), {
        action: "update",
      }),
    ).toEqual(ALLOWED);
  });

  it("disabling another member is allowed", () => {
    expect(mayChangeMember(ADMIN, target(), { action: "disable" })).toEqual(ALLOWED);
  });
});

describe("wouldLeaveNoOwner", () => {
  const lastOwner = target({ membershipId: OTHER_ID, role: "owner", status: "active" });

  it("disabling the last active owner: true", () => {
    expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action: "disable" })).toBe(true);
  });

  it("demoting the last active owner: true", () => {
    for (const newRole of ORGANIZATION_ROLES.filter((r) => r !== "owner")) {
      expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action: "update", newRole }), newRole).toBe(
        true,
      );
    }
  });

  it("cancelling the last active owner: true", () => {
    expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action: "cancel" })).toBe(true);
  });

  it("with another active owner left: false", () => {
    for (const change of [
      { action: "disable" },
      { action: "cancel" },
      { action: "update", newRole: "admin" },
    ] as TeamChange[]) {
      expect(wouldLeaveNoOwner([OTHER_ID, THIRD_ID], lastOwner, change), change.action).toBe(false);
    }
  });

  it("an update that keeps the role owner, or does not change the role: false", () => {
    expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action: "update", newRole: "owner" })).toBe(
      false,
    );
    expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action: "update" })).toBe(false);
  });

  it("enabling, inviting and resending never remove an owner: false", () => {
    for (const action of ["enable", "invite", "resend"] as const) {
      expect(wouldLeaveNoOwner([OTHER_ID], lastOwner, { action }), action).toBe(false);
    }
  });

  it("a target that is not an active owner: false", () => {
    expect(wouldLeaveNoOwner([THIRD_ID], target({ role: "admin" }), { action: "disable" })).toBe(
      false,
    );
    expect(
      wouldLeaveNoOwner([THIRD_ID], target({ role: "owner", status: "invited" }), {
        action: "cancel",
      }),
    ).toBe(false);
    expect(
      wouldLeaveNoOwner([THIRD_ID], target({ role: "owner", status: "disabled" }), {
        action: "update",
        newRole: "admin",
      }),
    ).toBe(false);
  });

  it("the target counts as an active owner when it is in the list, whatever its fields say", () => {
    expect(
      wouldLeaveNoOwner([OTHER_ID], target({ role: "admin", status: "active" }), {
        action: "disable",
      }),
    ).toBe(true);
  });

  it("an active owner target missing from the list is still counted, and an empty list too", () => {
    expect(wouldLeaveNoOwner([], lastOwner, { action: "disable" })).toBe(true);
    expect(wouldLeaveNoOwner([THIRD_ID], lastOwner, { action: "disable" })).toBe(false);
  });

  it("an id repeated in the list counts once", () => {
    expect(wouldLeaveNoOwner([OTHER_ID, OTHER_ID], lastOwner, { action: "disable" })).toBe(true);
  });
});

describe("checkOrganizationProfile", () => {
  const valid = {
    name: "Front desk",
    role: "operator",
    modules: [
      { module: "faq", hidden: ["faq.import"] },
      { module: "diagnostic", hidden: [] },
    ],
  };

  function issuesOf(input: unknown, catalog?: readonly ModuleDefinition[]) {
    const result = checkOrganizationProfile(input, catalog);
    expect(result.ok, JSON.stringify(input)).toBe(false);
    return result.ok ? [] : result.issues;
  }

  it("accepts a valid profile and gives it back, the name trimmed", () => {
    expect(checkOrganizationProfile({ ...valid, name: "  Front desk  " })).toEqual({
      ok: true,
      value: valid,
    });
  });

  it("accepts a name of 1 and of 80 characters, and no module", () => {
    for (const name of ["F", "f".repeat(80)]) {
      expect(checkOrganizationProfile({ ...valid, name }).ok, name).toBe(true);
    }
    expect(checkOrganizationProfile({ ...valid, modules: [] }).ok).toBe(true);
  });

  it("refuses an empty name, a blank one and one over 80 characters", () => {
    for (const name of ["", "   ", "f".repeat(81)]) {
      expect(
        issuesOf({ ...valid, name }).map((i) => i.path),
        JSON.stringify(name),
      ).toEqual([["name"]]);
    }
  });

  it("accepts every role, and refuses one that is not", () => {
    for (const role of ORGANIZATION_ROLES) {
      const modules = role === "professional_viewer" ? [] : valid.modules;
      expect(checkOrganizationProfile({ ...valid, role, modules }).ok, role).toBe(true);
    }
    expect(issuesOf({ ...valid, role: "member" }).map((i) => i.path)).toEqual([["role"]]);
  });

  it("refuses an unknown module, an unknown part and a part of another module", () => {
    expect(issuesOf({ ...valid, modules: [{ module: "billing", hidden: [] }] })[0]!.path).toEqual([
      "modules",
      0,
      "module",
    ]);
    expect(issuesOf({ ...valid, modules: [{ module: "faq", hidden: ["faq.unknown"] }] })).toEqual([
      { path: ["modules", 0, "hidden", 0], message: "Unknown part: faq.unknown" },
    ]);
    expect(
      issuesOf({ ...valid, role: "admin", modules: [{ module: "team", hidden: ["faq.audit"] }] }),
    ).toEqual([
      {
        path: ["modules", 0, "hidden", 0],
        message: "The part faq.audit belongs to the module faq, not team",
      },
    ]);
  });

  it("refuses a module whose minimum role the profile's role does not reach", () => {
    expect(
      issuesOf({ ...valid, role: "operator", modules: [{ module: "team", hidden: [] }] }),
    ).toEqual([
      {
        path: ["modules", 0, "module"],
        message: "The module team needs the role admin or above",
      },
    ]);
    expect(
      checkOrganizationProfile({
        ...valid,
        role: "admin",
        modules: [{ module: "team", hidden: ["team.agenda"] }],
      }).ok,
    ).toBe(true);
  });

  it("a business's own profile takes an area only with a role that reaches it", () => {
    const areas = [
      ["services", "operator"],
      ["professionals", "operator"],
      ["customers", "operator"],
      ["agenda", "professional_viewer"],
      ["autonomy", "admin"],
      ["approvals", "operator"],
      ["conversations", "operator"],
    ] as const;
    for (const [module, minimum] of areas) {
      for (const role of ORGANIZATION_ROLES) {
        const profile = { ...valid, role, modules: [{ module, hidden: [] }] };
        const reaches = ORGANIZATION_ROLES.indexOf(role) >= ORGANIZATION_ROLES.indexOf(minimum);
        if (reaches) {
          expect(checkOrganizationProfile(profile).ok, `${role}: ${module}`).toBe(true);
        } else {
          expect(issuesOf(profile), `${role}: ${module}`).toEqual([
            {
              path: ["modules", 0, "module"],
              message: `The module ${module} needs the role ${minimum} or above`,
            },
          ]);
        }
      }
    }
    // Said out loud, the refusals that matter most.
    expect(
      checkOrganizationProfile({
        ...valid,
        role: "operator",
        modules: [{ module: "autonomy", hidden: [] }],
      }).ok,
    ).toBe(false);
    expect(
      checkOrganizationProfile({
        ...valid,
        role: "professional_viewer",
        modules: [{ module: "customers", hidden: [] }],
      }).ok,
    ).toBe(false);
    // An area has no part: none can be hidden under one.
    expect(
      issuesOf({
        ...valid,
        role: "admin",
        modules: [{ module: "agenda", hidden: ["team.agenda"] }],
      }),
    ).toEqual([
      {
        path: ["modules", 0, "hidden", 0],
        message: "The part team.agenda belongs to the module team, not agenda",
      },
    ]);
  });

  it("a business's own profile for a professional cannot take the approvals or the conversations", () => {
    for (const module of ["approvals", "conversations"] as const) {
      expect(
        issuesOf({ ...valid, role: "professional_viewer", modules: [{ module, hidden: [] }] }),
        module,
      ).toEqual([
        {
          path: ["modules", 0, "module"],
          message: `The module ${module} needs the role operator or above`,
        },
      ]);
      for (const role of ["operator", "admin", "owner"] as const) {
        expect(
          checkOrganizationProfile({ ...valid, role, modules: [{ module, hidden: [] }] }).ok,
          `${role}: ${module}`,
        ).toBe(true);
      }
    }
    // Both refused at once, each at its place, beside a module the role does reach.
    expect(
      issuesOf({
        ...valid,
        role: "professional_viewer",
        modules: [
          { module: "agenda", hidden: [] },
          { module: "approvals", hidden: [] },
          { module: "conversations", hidden: [] },
        ],
      }),
    ).toEqual([
      {
        path: ["modules", 1, "module"],
        message: "The module approvals needs the role operator or above",
      },
      {
        path: ["modules", 2, "module"],
        message: "The module conversations needs the role operator or above",
      },
    ]);
    // A profile may hold one without the other.
    expect(
      checkOrganizationProfile({
        ...valid,
        role: "operator",
        modules: [{ module: "approvals", hidden: [] }],
      }).ok,
    ).toBe(true);
  });

  it("takes the minimum roles from the catalog it is given", () => {
    const lowered = MODULE_CATALOG.map((m) =>
      m.name === "team" ? { ...m, minimumRole: "operator" as const } : m,
    );
    expect(
      checkOrganizationProfile(
        { ...valid, role: "operator", modules: [{ module: "team", hidden: [] }] },
        lowered,
      ).ok,
    ).toBe(true);
  });

  it("refuses an unknown key and what is not a profile", () => {
    expect(issuesOf({ ...valid, key: "owner" }).length).toBeGreaterThan(0);
    for (const input of [null, "profile", [], { name: "x" }]) {
      expect(checkOrganizationProfile(input).ok, JSON.stringify(input)).toBe(false);
    }
  });

  it("every platform profile passes the same check", () => {
    for (const profile of PLATFORM_PROFILES) {
      expect(
        checkOrganizationProfile({
          name: profile.name,
          role: profile.role,
          modules: profile.modules,
        }).ok,
        profile.key,
      ).toBe(true);
    }
  });
});

describe("effectiveRoleOf", () => {
  it("is the profile's role without adjustments", () => {
    for (const profile of PLATFORM_PROFILES) {
      expect(effectiveRoleOf(profile, {}), profile.key).toBe(profile.role);
    }
  });

  it("is the adjusted role when the adjustments give one", () => {
    const reception = PLATFORM_PROFILES.find((p) => p.key === "reception")!;
    expect(effectiveRoleOf(reception, { role: "admin" })).toBe("admin");
    expect(effectiveRoleOf(reception, { role: "professional_viewer", add_modules: ["team"] })).toBe(
      "professional_viewer",
    );
  });

  it("does not change with modules added or removed", () => {
    const admin = PLATFORM_PROFILES.find((p) => p.key === "admin")!;
    expect(effectiveRoleOf(admin, { remove_modules: ["team", "faq"] })).toBe("admin");
  });
});

describe("mayChangeProfile", () => {
  it("forbidden for whoever does not manage the team", () => {
    for (const actor of [OPERATOR, VIEWER, STAFF_OBSERVER]) {
      expect(mayChangeProfile(actor, false)).toEqual(refused("forbidden"));
      expect(mayChangeProfile(actor, true)).toEqual(refused("forbidden"));
    }
  });

  it("an admin and staff support change a profile that touches no owner", () => {
    for (const actor of [ADMIN, STAFF_SUPPORT, OWNER, STAFF_ADMIN, PARTNER, SYSTEM]) {
      expect(mayChangeProfile(actor, false)).toEqual(ALLOWED);
    }
  });

  it("owner_only: a profile that touches an owner needs who touches owners", () => {
    for (const actor of [ADMIN, STAFF_SUPPORT]) {
      expect(mayChangeProfile(actor, true)).toEqual(refused("owner_only"));
    }
    for (const actor of [OWNER, STAFF_ADMIN, PARTNER, SYSTEM]) {
      expect(mayChangeProfile(actor, true)).toEqual(ALLOWED);
    }
  });
});

describe("wouldLeaveNoOwnerAfterAll", () => {
  const owner = (membershipId: string, status: TeamTarget["status"] = "active") =>
    target({ membershipId, role: "owner", status });

  it("demoting every active owner at once leaves none", () => {
    expect(
      wouldLeaveNoOwnerAfterAll(
        [ACTOR_ID, OTHER_ID],
        [
          { target: owner(ACTOR_ID), newRole: "admin" },
          { target: owner(OTHER_ID), newRole: "operator" },
        ],
      ),
    ).toBe(true);
  });

  it("an active owner the change does not touch remains", () => {
    expect(
      wouldLeaveNoOwnerAfterAll(
        [ACTOR_ID, OTHER_ID, THIRD_ID],
        [
          { target: owner(ACTOR_ID), newRole: "admin" },
          { target: owner(OTHER_ID), newRole: "admin" },
        ],
      ),
    ).toBe(false);
  });

  it("an owner kept as owner, or an invited or disabled owner demoted, takes nobody away", () => {
    expect(
      wouldLeaveNoOwnerAfterAll([ACTOR_ID], [{ target: owner(ACTOR_ID), newRole: "owner" }]),
    ).toBe(false);
    expect(
      wouldLeaveNoOwnerAfterAll(
        [ACTOR_ID],
        [
          { target: owner(OTHER_ID, "invited"), newRole: "admin" },
          { target: owner(THIRD_ID, "disabled"), newRole: "admin" },
        ],
      ),
    ).toBe(false);
  });

  it("no change, or changes of members that are no owner, leave the owners as they are", () => {
    expect(wouldLeaveNoOwnerAfterAll([], [])).toBe(false);
    expect(wouldLeaveNoOwnerAfterAll([ACTOR_ID], [{ target: target(), newRole: "admin" }])).toBe(
      false,
    );
  });

  it("agrees with wouldLeaveNoOwner for one membership", () => {
    for (const newRole of ORGANIZATION_ROLES) {
      for (const owners of [[OTHER_ID], [OTHER_ID, ACTOR_ID]]) {
        const one = owner(OTHER_ID);
        expect(wouldLeaveNoOwnerAfterAll(owners, [{ target: one, newRole }])).toBe(
          wouldLeaveNoOwner(owners, one, { action: "update", newRole }),
        );
      }
    }
  });
});

describe("ownerWithoutTeam", () => {
  const access = (
    role: OrganizationRole,
    modules: Array<"diagnostic" | "faq" | "team">,
    adjustments: Parameters<typeof effectiveRoleOf>[1] = {},
  ) =>
    ownerWithoutTeam({
      profile: { role, modules: modules.map((module) => ({ module, hidden: [] })) },
      adjustments,
    });

  it("an owner whose effective access has no team module", () => {
    expect(access("owner", ["diagnostic", "faq"])).toBe(true);
    expect(access("owner", [])).toBe(true);
    expect(access("owner", ["diagnostic", "faq", "team"], { remove_modules: ["team"] })).toBe(true);
    // The role comes from the adjustments too.
    expect(access("operator", ["diagnostic", "faq"], { role: "owner" })).toBe(true);
  });

  it("an owner with the module, from the profile or from its own adjustments", () => {
    expect(access("owner", ["team"])).toBe(false);
    expect(access("owner", ["faq"], { add_modules: ["team"] })).toBe(false);
    expect(access("admin", ["diagnostic", "faq", "team"], { role: "owner" })).toBe(false);
  });

  it("a hidden part of the module is not the module", () => {
    expect(access("owner", ["team"], { hide: ["team.profiles", "team.agenda"] })).toBe(false);
    expect(
      ownerWithoutTeam({
        profile: {
          role: "owner",
          modules: [{ module: "team", hidden: ["team.profiles", "team.agenda"] }],
        },
        adjustments: {},
      }),
    ).toBe(false);
  });

  it("whoever is not an owner may be without it", () => {
    for (const role of ORGANIZATION_ROLES.filter((r) => r !== "owner")) {
      expect(access(role, []), role).toBe(false);
      expect(access("owner", ["team"], { role, remove_modules: ["team"] }), role).toBe(false);
    }
  });

  it("the platform's owner profile has the module", () => {
    const owner = PLATFORM_PROFILES.find((p) => p.key === "owner")!;
    expect(ownerWithoutTeam({ profile: owner, adjustments: {} })).toBe(false);
  });

  it("asks only for the team: an owner may be without the approvals and the conversations", () => {
    const owner = PLATFORM_PROFILES.find((p) => p.key === "owner")!;
    // Taking the two out of an owner is no refusal.
    expect(
      ownerWithoutTeam({
        profile: owner,
        adjustments: { remove_modules: ["approvals", "conversations"] },
      }),
    ).toBe(false);
    // And holding the two does not stand in for the team.
    expect(
      ownerWithoutTeam({
        profile: {
          role: "owner",
          modules: [
            { module: "approvals", hidden: [] },
            { module: "conversations", hidden: [] },
          ],
        },
        adjustments: {},
      }),
    ).toBe(true);
  });

  it("its refusal is a 409 TEAM_INVALID_STATE with the reason owner_needs_team", () => {
    expect(TEAM_REFUSAL_REASONS).toContain("owner_needs_team");
    const e = teamRefusalError("owner_needs_team", { membership_id: OTHER_ID });
    expect(e).toMatchObject({
      code: "TEAM_INVALID_STATE",
      httpStatus: 409,
      details: { reason: "owner_needs_team", membership_id: OTHER_ID },
    });
  });
});
