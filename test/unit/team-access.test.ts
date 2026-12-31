/**
 * Unit — the effective access of a person in an organization
 * (src/modules/team/access.ts): the profile, the membership's adjustments
 * (role, modules added and removed, parts hidden and shown), the minimum role
 * of each module, a partner's request (the lower role, the intersection of
 * the modules), the order of the output, and the schema of the adjustments.
 * No database here.
 */
import { describe, expect, it } from "vitest";

import {
  ROLE_ORDER,
  effectiveAccess,
  validateAdjustments,
  type AccessAdjustments,
  type AccessProfile,
} from "@/modules/team/access.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import { ORGANIZATION_ROLES } from "@/plugins/organization-role.js";

const OPERATOR: AccessProfile = {
  role: "operator",
  modules: [
    { module: "faq", hidden: ["faq.audit"] },
    { module: "diagnostic", hidden: [] },
  ],
};

const VIEWER: AccessProfile = {
  role: "professional_viewer",
  modules: [
    { module: "diagnostic", hidden: ["diagnostic.notify"] },
    { module: "faq", hidden: [] },
  ],
};

function access(profile: AccessProfile, adjustments: AccessAdjustments = {}) {
  return effectiveAccess({ profile, adjustments });
}

describe("effectiveAccess: the profile", () => {
  it("without adjustments is the profile, sorted by module", () => {
    expect(access(OPERATOR)).toEqual({
      role: "operator",
      modules: [
        { module: "diagnostic", hidden: [] },
        { module: "faq", hidden: ["faq.audit"] },
      ],
    });
  });

  it("a profile with no module gives no module", () => {
    expect(access({ role: "owner", modules: [] })).toEqual({ role: "owner", modules: [] });
  });

  it("drops a module the catalog does not know, and a part that is not of its module", () => {
    const profile = {
      role: "admin",
      modules: [
        { module: "billing", hidden: [] },
        { module: "faq", hidden: ["diagnostic.notify", "faq.unknown", "faq.import"] },
      ],
    } as unknown as AccessProfile;
    expect(access(profile)).toEqual({
      role: "admin",
      modules: [{ module: "faq", hidden: ["faq.import"] }],
    });
  });

  it("does not change its input", () => {
    const profile: AccessProfile = {
      role: "operator",
      modules: [{ module: "faq", hidden: ["faq.audit"] }],
    };
    const adjustments: AccessAdjustments = {
      role: "admin",
      add_modules: ["diagnostic"],
      hide: ["faq.import"],
      show: ["faq.audit"],
    };
    const copy = structuredClone({ profile, adjustments });
    effectiveAccess({
      profile,
      adjustments,
      partnerRequest: { role: "operator", modules: ["faq"] },
    });
    expect({ profile, adjustments }).toEqual(copy);
  });
});

describe("effectiveAccess: the adjustments, one at a time", () => {
  it("role replaces the profile's role", () => {
    expect(access(OPERATOR, { role: "admin" }).role).toBe("admin");
    expect(access(OPERATOR, { role: "owner" }).role).toBe("owner");
  });

  it("remove_modules takes modules out", () => {
    expect(access(OPERATOR, { remove_modules: ["faq"] }).modules).toEqual([
      { module: "diagnostic", hidden: [] },
    ]);
    expect(access(OPERATOR, { remove_modules: ["faq", "diagnostic"] }).modules).toEqual([]);
  });

  it("removing a module the profile does not have changes nothing", () => {
    const profile: AccessProfile = { role: "operator", modules: [{ module: "faq", hidden: [] }] };
    expect(access(profile, { remove_modules: ["diagnostic"] })).toEqual(access(profile));
  });

  it("add_modules puts a module in, with nothing hidden", () => {
    const profile: AccessProfile = { role: "operator", modules: [] };
    expect(access(profile, { add_modules: ["faq"] }).modules).toEqual([
      { module: "faq", hidden: [] },
    ]);
  });

  it("adding a module the profile already has keeps its hidden parts", () => {
    expect(access(OPERATOR, { add_modules: ["faq"] }).modules).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: ["faq.audit"] },
    ]);
  });

  it("hide adds hidden parts to a present module", () => {
    expect(access(OPERATOR, { hide: ["faq.import", "diagnostic.details"] }).modules).toEqual([
      { module: "diagnostic", hidden: ["diagnostic.details"] },
      { module: "faq", hidden: ["faq.import", "faq.audit"] },
    ]);
  });

  it("hiding a part already hidden keeps it once", () => {
    expect(access(OPERATOR, { hide: ["faq.audit"] }).modules).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: ["faq.audit"] },
    ]);
  });

  it("show takes hidden parts out", () => {
    expect(access(OPERATOR, { show: ["faq.audit"] }).modules).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
    ]);
  });

  it("showing a part that is not hidden changes nothing", () => {
    expect(access(OPERATOR, { show: ["faq.import"] })).toEqual(access(OPERATOR));
  });

  it("a part of a module that is not present is ignored, by hide and by show", () => {
    const profile: AccessProfile = { role: "operator", modules: [{ module: "faq", hidden: [] }] };
    expect(access(profile, { hide: ["diagnostic.notify"] })).toEqual(access(profile));
    expect(access(profile, { show: ["diagnostic.notify"] })).toEqual(access(profile));
  });

  it("an unknown part is ignored", () => {
    expect(access(OPERATOR, { hide: ["faq.unknown"], show: ["faq.other"] })).toEqual(
      access(OPERATOR),
    );
  });
});

describe("effectiveAccess: the adjustments together", () => {
  it("removes, then adds, then hides, then shows", () => {
    expect(
      access(OPERATOR, {
        role: "admin",
        remove_modules: ["faq"],
        add_modules: ["faq"],
        hide: ["faq.import", "faq.starter"],
        show: ["faq.starter"],
      }),
    ).toEqual({
      role: "admin",
      modules: [
        { module: "diagnostic", hidden: [] },
        // Removed with its hidden part, then added back with nothing hidden.
        { module: "faq", hidden: ["faq.import"] },
      ],
    });
  });

  it("hides a part of a module the adjustments add", () => {
    const profile: AccessProfile = { role: "operator", modules: [] };
    expect(access(profile, { add_modules: ["faq"], hide: ["faq.audit.chat"] }).modules).toEqual([
      { module: "faq", hidden: ["faq.audit.chat"] },
    ]);
  });

  it("does not hide a part of a module the adjustments remove", () => {
    expect(
      access(OPERATOR, { remove_modules: ["diagnostic"], hide: ["diagnostic.notify"] }).modules,
    ).toEqual([{ module: "faq", hidden: ["faq.audit"] }]);
  });
});

describe("effectiveAccess: the minimum role of each module", () => {
  it("drops a module whose minimum the role does not reach", () => {
    expect(access(VIEWER)).toEqual({
      role: "professional_viewer",
      modules: [{ module: "diagnostic", hidden: ["diagnostic.notify"] }],
    });
  });

  it("a module the adjustments add is dropped too when the role does not reach it", () => {
    const profile: AccessProfile = { role: "professional_viewer", modules: [] };
    expect(access(profile, { add_modules: ["faq", "diagnostic"] }).modules).toEqual([
      { module: "diagnostic", hidden: [] },
    ]);
  });

  it("counts the role after the adjustments: raised, the module stays", () => {
    expect(access(VIEWER, { role: "operator" }).modules).toEqual([
      { module: "diagnostic", hidden: ["diagnostic.notify"] },
      { module: "faq", hidden: [] },
    ]);
  });

  it("counts the role after the adjustments: lowered, the module goes", () => {
    expect(access(OPERATOR, { role: "professional_viewer" })).toEqual({
      role: "professional_viewer",
      modules: [{ module: "diagnostic", hidden: [] }],
    });
  });

  it("every role from operator up keeps the FAQ", () => {
    for (const role of ["operator", "admin", "owner"] as const) {
      expect(access({ role, modules: [{ module: "faq", hidden: [] }] }).modules).toEqual([
        { module: "faq", hidden: [] },
      ]);
    }
  });
});

describe("effectiveAccess: the team module, from admin up", () => {
  const profileOf = (key: string): AccessProfile => {
    const profile = PLATFORM_PROFILES.find((p) => p.key === key)!;
    return { role: profile.role, modules: profile.modules };
  };
  // This block is about the team: the areas of a business that the platform
  // profiles also hold are left out of what it compares, and have their own
  // block below.
  const CONSOLE_MODULES = ["diagnostic", "faq", "team"];
  const consoleModules = (result: { modules: Array<{ module: string; hidden: string[] }> }) =>
    result.modules.filter((m) => CONSOLE_MODULES.includes(m.module));

  it("a reception membership given the team by its adjustments does not get it: operator does not reach admin", () => {
    const result = access(profileOf("reception"), { add_modules: ["team"] });
    expect(result.role).toBe("operator");
    expect(result.modules.map((m) => m.module)).not.toContain("team");
    expect(consoleModules(result)).toEqual([
      { module: "diagnostic", hidden: [] },
      {
        module: "faq",
        hidden: ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"],
      },
    ]);
  });

  it("a reception membership raised to admin by its adjustments keeps the team it adds", () => {
    expect(
      access(profileOf("reception"), { role: "admin", add_modules: ["team"] }).modules,
    ).toContainEqual({ module: "team", hidden: [] });
  });

  it("an admin membership keeps the team of its profile, with the parts it hides", () => {
    expect(access(profileOf("admin")).role).toBe("admin");
    expect(consoleModules(access(profileOf("admin")))).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
      { module: "team", hidden: [] },
    ]);
    expect(
      consoleModules(access(profileOf("admin"), { hide: ["team.agenda", "team.profiles"] })),
    ).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
      { module: "team", hidden: ["team.profiles", "team.agenda"] },
    ]);
  });

  it("an owner keeps it, and an admin lowered to operator loses it", () => {
    expect(consoleModules(access(profileOf("owner"))).map((m) => m.module)).toEqual([
      "diagnostic",
      "faq",
      "team",
    ]);
    expect(
      consoleModules(access(profileOf("admin"), { role: "operator" })).map((m) => m.module),
    ).toEqual(["diagnostic", "faq"]);
  });

  it("a partner asking for the team gets it only for an admin and up", () => {
    const partnerRequest = { role: "owner" as const, modules: ["team", "faq"] };
    expect(
      effectiveAccess({ profile: profileOf("admin"), adjustments: {}, partnerRequest }).modules,
    ).toEqual([
      { module: "faq", hidden: [] },
      { module: "team", hidden: [] },
    ]);
    expect(
      effectiveAccess({
        profile: profileOf("admin"),
        adjustments: {},
        partnerRequest: { role: "operator", modules: ["team", "faq"] },
      }).modules,
    ).toEqual([{ module: "faq", hidden: [] }]);
  });
});

describe("effectiveAccess: the five areas of a business, each from its lowest role up", () => {
  const AREAS = ["services", "professionals", "customers", "agenda", "autonomy"] as const;
  const everyArea = AREAS.map((module) => ({ module, hidden: [] as string[] }));
  const profileOf = (key: string): AccessProfile => {
    const profile = PLATFORM_PROFILES.find((p) => p.key === key)!;
    return { role: profile.role, modules: profile.modules };
  };
  const names = (result: { modules: Array<{ module: string }> }) =>
    result.modules.map((m) => m.module);

  it("a profile that lists the five gets only the ones its role reaches", () => {
    const reached = (role: AccessProfile["role"]) => names(access({ role, modules: everyArea }));
    expect(reached("professional_viewer")).toEqual(["agenda"]);
    expect(reached("operator")).toEqual(["agenda", "customers", "professionals", "services"]);
    expect(reached("admin")).toEqual([
      "agenda",
      "autonomy",
      "customers",
      "professionals",
      "services",
    ]);
    expect(reached("owner")).toEqual(reached("admin"));
  });

  it("each platform profile ends with its areas and no other", () => {
    const areasOf = (key: string) =>
      names(access(profileOf(key))).filter((name) => (AREAS as readonly string[]).includes(name));
    expect(areasOf("owner")).toEqual([
      "agenda",
      "autonomy",
      "customers",
      "professionals",
      "services",
    ]);
    expect(areasOf("admin")).toEqual(areasOf("owner"));
    expect(areasOf("reception")).toEqual(["agenda", "customers", "professionals", "services"]);
    expect(areasOf("professional")).toEqual(["agenda"]);
  });

  it("adjustments cannot add an area the role does not reach", () => {
    expect(names(access(profileOf("reception"), { add_modules: ["autonomy"] }))).not.toContain(
      "autonomy",
    );
    expect(
      names(
        access(profileOf("professional"), {
          add_modules: ["services", "professionals", "customers", "autonomy"],
        }),
      ),
    ).toEqual(["agenda", "diagnostic"]);
    // With the role raised by the same adjustments, the area is reached.
    expect(
      names(access(profileOf("professional"), { role: "operator", add_modules: ["customers"] })),
    ).toEqual(["agenda", "customers", "diagnostic"]);
    expect(
      names(access(profileOf("reception"), { role: "admin", add_modules: ["autonomy"] })),
    ).toContain("autonomy");
  });

  it("a role lowered by the adjustments loses the areas it no longer reaches", () => {
    expect(names(access(profileOf("admin"), { role: "operator" }))).toEqual([
      "agenda",
      "approvals",
      "conversations",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
    ]);
    expect(names(access(profileOf("owner"), { role: "professional_viewer" }))).toEqual([
      "agenda",
      "diagnostic",
    ]);
  });

  it("an area taken out by the adjustments is gone, and nothing can be hidden in one", () => {
    expect(
      names(access(profileOf("reception"), { remove_modules: ["customers", "agenda"] })),
    ).toEqual(["approvals", "conversations", "diagnostic", "faq", "professionals", "services"]);
    // The team's part `team.agenda` is the team's: hiding it changes nothing in the agenda.
    expect(
      access(profileOf("owner"), { hide: ["team.agenda"] }).modules.find(
        (m) => m.module === "agenda",
      ),
    ).toEqual({ module: "agenda", hidden: [] });
  });

  it("a partner gets an area only when it asks for it, the stored access has it and the lower role reaches it", () => {
    const crossed = (key: string, role: AccessProfile["role"], modules: string[]) =>
      names(
        effectiveAccess({
          profile: profileOf(key),
          adjustments: {},
          partnerRequest: { role, modules },
        }),
      );
    // A partner that names only the modules it knew gets none of the areas.
    expect(crossed("owner", "owner", ["diagnostic", "faq", "team"])).toEqual([
      "diagnostic",
      "faq",
      "team",
    ]);
    // Asked and stored.
    expect(crossed("owner", "owner", [...AREAS])).toEqual([
      "agenda",
      "autonomy",
      "customers",
      "professionals",
      "services",
    ]);
    // Asked, stored, and the partner's lower role does not reach it.
    expect(crossed("owner", "operator", [...AREAS])).toEqual([
      "agenda",
      "customers",
      "professionals",
      "services",
    ]);
    expect(crossed("owner", "professional_viewer", [...AREAS])).toEqual(["agenda"]);
    // Asked and not stored.
    expect(crossed("reception", "owner", ["autonomy"])).toEqual([]);
    expect(crossed("professional", "owner", [...AREAS])).toEqual(["agenda"]);
  });

  it("a profile that lists none of the areas gets none of them", () => {
    for (const role of ORGANIZATION_ROLES) {
      const result = access({ role, modules: [{ module: "diagnostic", hidden: [] }] });
      expect(names(result), role).toEqual(["diagnostic"]);
    }
  });
});

describe("effectiveAccess: the approvals and the conversations, from the reception up and never the professional", () => {
  const WAITING = ["approvals", "conversations"] as const;
  const both = WAITING.map((module) => ({ module, hidden: [] as string[] }));
  const profileOf = (key: string): AccessProfile => {
    const profile = PLATFORM_PROFILES.find((p) => p.key === key)!;
    return { role: profile.role, modules: profile.modules };
  };
  const names = (result: { modules: Array<{ module: string }> }) =>
    result.modules.map((m) => m.module);
  /** Which of the two the access ends with. */
  const waitingOf = (result: { modules: Array<{ module: string }> }) =>
    names(result).filter((name) => (WAITING as readonly string[]).includes(name));

  it("owner, admin and reception end with both; the professional with neither", () => {
    expect(waitingOf(access(profileOf("owner")))).toEqual(["approvals", "conversations"]);
    expect(waitingOf(access(profileOf("admin")))).toEqual(["approvals", "conversations"]);
    expect(waitingOf(access(profileOf("reception")))).toEqual(["approvals", "conversations"]);
    expect(waitingOf(access(profileOf("professional")))).toEqual([]);
    expect(names(access(profileOf("professional")))).toEqual(["agenda", "diagnostic"]);
  });

  it("a profile that lists both gets them only from the role operator up", () => {
    const reached = (role: AccessProfile["role"]) => names(access({ role, modules: both }));
    expect(reached("professional_viewer")).toEqual([]);
    expect(reached("operator")).toEqual(["approvals", "conversations"]);
    expect(reached("admin")).toEqual(["approvals", "conversations"]);
    expect(reached("owner")).toEqual(["approvals", "conversations"]);
  });

  it("no adjustment gives either to the professional's role", () => {
    const tries: AccessAdjustments[] = [
      { add_modules: ["approvals", "conversations"] },
      { add_modules: ["conversations"] },
      { add_modules: ["approvals"], show: ["faq.audit"] },
      { add_modules: ["approvals", "conversations", "faq", "customers", "team"] },
    ];
    for (const adjustments of tries) {
      expect(
        names(access(profileOf("professional"), adjustments)),
        JSON.stringify(adjustments),
      ).toEqual(["agenda", "diagnostic"]);
    }
    // Whatever profile the role comes from: a role lowered to the professional's loses both.
    for (const key of ["owner", "admin", "reception"]) {
      expect(waitingOf(access(profileOf(key), { role: "professional_viewer" })), key).toEqual([]);
      expect(
        waitingOf(
          access(profileOf(key), {
            role: "professional_viewer",
            add_modules: [],
            remove_modules: [],
          }),
        ),
        key,
      ).toEqual([]);
    }
    // A profile of an organization for a professional that lists both gets neither.
    expect(
      names(
        access(
          { role: "professional_viewer", modules: [{ module: "agenda", hidden: [] }, ...both] },
          { add_modules: ["approvals", "conversations"] },
        ),
      ),
    ).toEqual(["agenda"]);
  });

  it("the professional's profile gives neither even with the role raised: the profile does not list them", () => {
    expect(names(access(profileOf("professional"), { role: "operator" }))).toEqual([
      "agenda",
      "diagnostic",
    ]);
    expect(names(access(profileOf("professional"), { role: "owner" }))).toEqual([
      "agenda",
      "diagnostic",
    ]);
    // Only an adjustment that raises the role and adds the area gives it: a
    // choice of whoever manages the team, written in the membership.
    expect(
      names(
        access(profileOf("professional"), { role: "operator", add_modules: ["conversations"] }),
      ),
    ).toEqual(["agenda", "conversations", "diagnostic"]);
  });

  it("one can be taken out without the other", () => {
    expect(
      waitingOf(access(profileOf("reception"), { remove_modules: ["conversations"] })),
    ).toEqual(["approvals"]);
    expect(waitingOf(access(profileOf("reception"), { remove_modules: ["approvals"] }))).toEqual([
      "conversations",
    ]);
    expect(
      waitingOf(access(profileOf("owner"), { remove_modules: ["approvals", "conversations"] })),
    ).toEqual([]);
  });

  it("what a membership took out of its profile before stays out, and the two are gained beside it", () => {
    // A reception narrowed by its own adjustments keeps the narrowing; the
    // two areas come through the profile it follows.
    expect(names(access(profileOf("reception"), { remove_modules: ["faq", "customers"] }))).toEqual(
      ["agenda", "approvals", "conversations", "diagnostic", "professionals", "services"],
    );
  });

  it("a profile that lists neither gets neither, whatever its role", () => {
    for (const role of ORGANIZATION_ROLES) {
      const result = access({
        role,
        modules: [
          { module: "diagnostic", hidden: [] },
          { module: "faq", hidden: [] },
          { module: "team", hidden: [] },
          { module: "services", hidden: [] },
          { module: "professionals", hidden: [] },
          { module: "customers", hidden: [] },
          { module: "agenda", hidden: [] },
          { module: "autonomy", hidden: [] },
        ],
      });
      expect(waitingOf(result), role).toEqual([]);
    }
  });

  it("a partner's person gets one only when the partner asks for it, the stored access has it and the lower role reaches it", () => {
    const crossed = (key: string, role: AccessProfile["role"], modules: string[]) =>
      waitingOf(
        effectiveAccess({
          profile: profileOf(key),
          adjustments: {},
          partnerRequest: { role, modules },
        }),
      );
    // A partner that names only the modules it knew before gets neither.
    expect(
      crossed("owner", "owner", [
        "diagnostic",
        "faq",
        "team",
        "services",
        "professionals",
        "customers",
        "agenda",
        "autonomy",
      ]),
    ).toEqual([]);
    // Asked and stored.
    expect(crossed("reception", "operator", [...WAITING])).toEqual(["approvals", "conversations"]);
    expect(crossed("owner", "operator", ["conversations"])).toEqual(["conversations"]);
    // Asked, stored, and the partner asks the professional's role: neither.
    expect(crossed("owner", "professional_viewer", [...WAITING])).toEqual([]);
    expect(crossed("reception", "professional_viewer", [...WAITING])).toEqual([]);
    // Asked with the highest role over a professional's stored access: neither.
    expect(crossed("professional", "owner", [...WAITING])).toEqual([]);
    expect(crossed("professional", "operator", [...WAITING])).toEqual([]);
  });

  it("the adjustments' schema knows the two names", () => {
    expect(
      validateAdjustments.safeParse({
        add_modules: ["approvals"],
        remove_modules: ["conversations"],
      }).success,
    ).toBe(true);
    expect(validateAdjustments.safeParse({ add_modules: ["approval"] }).success).toBe(false);
    expect(validateAdjustments.safeParse({ hide: ["conversations.messages"] }).success).toBe(false);
  });
});

describe("effectiveAccess: a partner's request", () => {
  it("takes the partner's role when it is the lower one", () => {
    const result = effectiveAccess({
      profile: { role: "admin", modules: [{ module: "faq", hidden: [] }] },
      adjustments: {},
      partnerRequest: { role: "operator", modules: ["faq"] },
    });
    expect(result).toEqual({ role: "operator", modules: [{ module: "faq", hidden: [] }] });
  });

  it("keeps the person's role when it is the lower one", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "owner", modules: ["faq", "diagnostic"] },
    });
    expect(result.role).toBe("operator");
  });

  it("the same role on both sides stays", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "operator", modules: ["faq"] },
    });
    expect(result.role).toBe("operator");
  });

  it("keeps only the modules both have", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "owner", modules: ["faq"] },
    });
    expect(result.modules).toEqual([{ module: "faq", hidden: ["faq.audit"] }]);
  });

  it("drops a requested module the person does not have", () => {
    const result = effectiveAccess({
      profile: { role: "owner", modules: [{ module: "diagnostic", hidden: [] }] },
      adjustments: {},
      partnerRequest: { role: "owner", modules: ["faq", "diagnostic"] },
    });
    expect(result.modules).toEqual([{ module: "diagnostic", hidden: [] }]);
  });

  it("drops a requested module the catalog does not know", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "owner", modules: ["billing", "faq", "FAQ"] },
    });
    expect(result.modules).toEqual([{ module: "faq", hidden: ["faq.audit"] }]);
  });

  it("a request with no module gives no module", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "owner", modules: [] },
    });
    expect(result).toEqual({ role: "operator", modules: [] });
  });

  it("applies the minimum role again with the lower role", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: {},
      partnerRequest: { role: "professional_viewer", modules: ["faq", "diagnostic"] },
    });
    expect(result).toEqual({
      role: "professional_viewer",
      modules: [{ module: "diagnostic", hidden: [] }],
    });
  });

  it("keeps the hidden parts as they are", () => {
    const result = effectiveAccess({
      profile: {
        role: "owner",
        modules: [
          { module: "faq", hidden: ["faq.starter", "faq.keywords"] },
          { module: "diagnostic", hidden: ["diagnostic.notify"] },
        ],
      },
      adjustments: {},
      partnerRequest: { role: "admin", modules: ["diagnostic", "faq"] },
    });
    expect(result).toEqual({
      role: "admin",
      modules: [
        { module: "diagnostic", hidden: ["diagnostic.notify"] },
        { module: "faq", hidden: ["faq.keywords", "faq.starter"] },
      ],
    });
  });

  it("works on the access after the adjustments: an added module can be requested", () => {
    const result = effectiveAccess({
      profile: { role: "professional_viewer", modules: [{ module: "diagnostic", hidden: [] }] },
      adjustments: { role: "admin", add_modules: ["faq"], hide: ["faq.audit"] },
      partnerRequest: { role: "operator", modules: ["faq"] },
    });
    expect(result).toEqual({
      role: "operator",
      modules: [{ module: "faq", hidden: ["faq.audit"] }],
    });
  });

  it("works on the access after the adjustments: a removed module cannot be requested", () => {
    const result = effectiveAccess({
      profile: OPERATOR,
      adjustments: { remove_modules: ["faq"] },
      partnerRequest: { role: "owner", modules: ["faq"] },
    });
    expect(result).toEqual({ role: "operator", modules: [] });
  });

  it("the adjusted role is the one compared with the partner's", () => {
    const lowered = effectiveAccess({
      profile: OPERATOR,
      adjustments: { role: "professional_viewer" },
      partnerRequest: { role: "admin", modules: ["faq", "diagnostic"] },
    });
    expect(lowered).toEqual({
      role: "professional_viewer",
      modules: [{ module: "diagnostic", hidden: [] }],
    });
    const raised = effectiveAccess({
      profile: VIEWER,
      adjustments: { role: "owner" },
      partnerRequest: { role: "admin", modules: ["faq", "diagnostic"] },
    });
    expect(raised).toEqual({
      role: "admin",
      modules: [
        { module: "diagnostic", hidden: ["diagnostic.notify"] },
        { module: "faq", hidden: [] },
      ],
    });
  });
});

describe("effectiveAccess: the same input always gives the same output", () => {
  it("sorts the modules by name and the hidden parts in the catalog's order", () => {
    const result = access({
      role: "owner",
      modules: [
        { module: "faq", hidden: ["faq.starter", "faq.audit.chat", "faq.keywords", "faq.audit"] },
        { module: "diagnostic", hidden: ["diagnostic.notify", "diagnostic.details"] },
      ],
    });
    expect(result.modules).toEqual([
      { module: "diagnostic", hidden: ["diagnostic.details", "diagnostic.notify"] },
      { module: "faq", hidden: ["faq.keywords", "faq.audit", "faq.audit.chat", "faq.starter"] },
    ]);
  });

  it("gives the same output whatever the order of the input", () => {
    const one = effectiveAccess({
      profile: {
        role: "admin",
        modules: [
          { module: "faq", hidden: ["faq.import", "faq.audit"] },
          { module: "diagnostic", hidden: [] },
        ],
      },
      adjustments: { hide: ["faq.starter", "diagnostic.notify"], show: ["faq.import"] },
      partnerRequest: { role: "owner", modules: ["faq", "diagnostic"] },
    });
    const two = effectiveAccess({
      profile: {
        role: "admin",
        modules: [
          { module: "diagnostic", hidden: [] },
          { module: "faq", hidden: ["faq.audit", "faq.import"] },
        ],
      },
      adjustments: { show: ["faq.import"], hide: ["diagnostic.notify", "faq.starter"] },
      partnerRequest: { role: "owner", modules: ["diagnostic", "faq"] },
    });
    expect(one).toEqual(two);
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect(one.modules).toEqual([
      { module: "diagnostic", hidden: ["diagnostic.notify"] },
      { module: "faq", hidden: ["faq.audit", "faq.starter"] },
    ]);
  });
});

describe("ROLE_ORDER", () => {
  it("is the role order of the role guard, not a copy", () => {
    expect(ROLE_ORDER).toBe(ORGANIZATION_ROLES);
    expect(ROLE_ORDER).toEqual(["professional_viewer", "operator", "admin", "owner"]);
  });
});

describe("validateAdjustments", () => {
  function refusal(value: unknown) {
    const result = validateAdjustments.safeParse(value);
    expect(result.success, JSON.stringify(value)).toBe(false);
    if (result.success) return [];
    return result.error.issues.map((i) => ({ path: i.path, message: i.message }));
  }

  it("accepts no adjustment at all", () => {
    expect(validateAdjustments.parse({})).toEqual({});
  });

  it("accepts every kind of adjustment", () => {
    const value = {
      role: "admin",
      add_modules: ["faq"],
      remove_modules: ["diagnostic"],
      hide: ["faq.audit", "faq.import"],
      show: ["faq.keywords", "diagnostic.notify"],
    };
    expect(validateAdjustments.parse(value)).toEqual(value);
  });

  it("accepts every role", () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(validateAdjustments.parse({ role })).toEqual({ role });
    }
  });

  it("refuses a role that is not one", () => {
    for (const role of ["member", "partner", "OWNER", "", null]) {
      expect(validateAdjustments.safeParse({ role }).success, String(role)).toBe(false);
    }
  });

  it("refuses a module the catalog does not know", () => {
    expect(refusal({ add_modules: ["billing"] })[0]!.path).toEqual(["add_modules", 0]);
    expect(refusal({ remove_modules: ["faq", "billing"] })[0]!.path).toEqual(["remove_modules", 1]);
  });

  it("refuses a part the catalog does not know", () => {
    expect(refusal({ hide: ["faq.unknown"] })).toEqual([
      { path: ["hide", 0], message: "Unknown part: faq.unknown" },
    ]);
    expect(refusal({ show: ["faq.audit", "faq"] })).toEqual([
      { path: ["show", 1], message: "Unknown part: faq" },
    ]);
  });

  it("refuses an item twice in a list", () => {
    expect(refusal({ add_modules: ["faq", "faq"] })).toEqual([
      { path: ["add_modules", 1], message: "faq appears twice" },
    ]);
    expect(refusal({ remove_modules: ["diagnostic", "diagnostic"] })).toEqual([
      { path: ["remove_modules", 1], message: "diagnostic appears twice" },
    ]);
    expect(refusal({ hide: ["faq.audit", "faq.import", "faq.audit"] })).toEqual([
      { path: ["hide", 2], message: "faq.audit appears twice" },
    ]);
    expect(refusal({ show: ["diagnostic.notify", "diagnostic.notify"] })).toEqual([
      { path: ["show", 1], message: "diagnostic.notify appears twice" },
    ]);
  });

  it("refuses a part both hidden and shown", () => {
    expect(refusal({ hide: ["faq.audit", "faq.import"], show: ["faq.import"] })).toEqual([
      { path: ["show", 0], message: "faq.import is both hidden and shown" },
    ]);
  });

  it("refuses a module both added and removed", () => {
    expect(refusal({ add_modules: ["faq"], remove_modules: ["faq"] })).toEqual([
      { path: ["remove_modules", 0], message: "faq is both added and removed" },
    ]);
  });

  it("refuses an unknown key and what is not a list", () => {
    for (const value of [
      null,
      [],
      { modules: ["faq"] },
      { add_modules: "faq" },
      { hide: [1] },
      { show: null },
    ]) {
      expect(validateAdjustments.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });
});
