/**
 * Unit — the catalog of the console's modules (src/shared/module-catalog.ts):
 * the ten modules with their hideable parts and minimum roles, which part
 * belongs to which module, and the schema of an access profile's `modules`
 * value, with each of its refusals. Seven of the ten are the areas of a
 * business (services, professionals, customers, agenda, autonomy, and the
 * two where a customer waits for a person: approvals and conversations):
 * they have no part to hide, and each has the lowest role that opens it. No
 * database here.
 */
import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES, roleAtLeast } from "@/shared/organization-roles.js";
import {
  MODULE_CATALOG,
  MODULE_NAMES,
  isModuleName,
  moduleDefinition,
  moduleOfPart,
  partBelongsTo,
  profileModulesSchema,
} from "@/shared/module-catalog.js";

/** The areas of a business, with the lowest role that opens each. */
const AREAS = [
  ["services", "operator"],
  ["professionals", "operator"],
  ["customers", "operator"],
  ["agenda", "professional_viewer"],
  ["autonomy", "admin"],
  ["approvals", "operator"],
  ["conversations", "operator"],
] as const;

/** The two areas that show what a customer wrote and what the AI answers. */
const WAITING = ["approvals", "conversations"] as const;

function issuesOf(value: unknown) {
  const result = profileModulesSchema.safeParse(value);
  expect(result.success, JSON.stringify(value)).toBe(false);
  if (result.success) return [];
  return result.error.issues.map((i) => ({ path: i.path, message: i.message }));
}

describe("the module catalog", () => {
  it("has exactly the diagnostic, the FAQ, the team and the seven areas, with their parts and minimum roles", () => {
    expect(MODULE_CATALOG).toEqual([
      {
        name: "diagnostic",
        hideable: ["diagnostic.details", "diagnostic.notify"],
        minimumRole: "professional_viewer",
      },
      {
        name: "faq",
        hideable: [
          "faq.keywords",
          "faq.import",
          "faq.suggest",
          "faq.validate",
          "faq.evaluation",
          "faq.audit",
          "faq.audit.chat",
          "faq.starter",
        ],
        minimumRole: "operator",
      },
      {
        name: "team",
        hideable: ["team.profiles", "team.agenda"],
        minimumRole: "admin",
      },
      { name: "services", hideable: [], minimumRole: "operator" },
      { name: "professionals", hideable: [], minimumRole: "operator" },
      { name: "customers", hideable: [], minimumRole: "operator" },
      { name: "agenda", hideable: [], minimumRole: "professional_viewer" },
      { name: "autonomy", hideable: [], minimumRole: "admin" },
      { name: "approvals", hideable: [], minimumRole: "operator" },
      { name: "conversations", hideable: [], minimumRole: "operator" },
    ]);
    expect(MODULE_NAMES).toEqual([
      "diagnostic",
      "faq",
      "team",
      "services",
      "professionals",
      "customers",
      "agenda",
      "autonomy",
      "approvals",
      "conversations",
    ]);
  });

  it("each area has no part to hide and opens from its lowest role up, never below it", () => {
    expect(AREAS.map(([name]) => name)).toEqual(MODULE_NAMES.slice(3));
    for (const [name, minimum] of AREAS) {
      const definition = moduleDefinition(name);
      expect(definition, name).toEqual({ name, hideable: [], minimumRole: minimum });
      const opens = ORGANIZATION_ROLES.filter((role) => roleAtLeast(role, definition.minimumRole));
      expect(opens, name).toEqual(ORGANIZATION_ROLES.slice(ORGANIZATION_ROLES.indexOf(minimum)));
    }
    // Who opens each, said out loud: the roles from the least to the most.
    const opening = (name: (typeof AREAS)[number][0]) =>
      ORGANIZATION_ROLES.filter((role) => roleAtLeast(role, moduleDefinition(name).minimumRole));
    expect(opening("services")).toEqual(["operator", "admin", "owner"]);
    expect(opening("professionals")).toEqual(["operator", "admin", "owner"]);
    expect(opening("customers")).toEqual(["operator", "admin", "owner"]);
    expect(opening("agenda")).toEqual(["professional_viewer", "operator", "admin", "owner"]);
    expect(opening("autonomy")).toEqual(["admin", "owner"]);
    expect(opening("approvals")).toEqual(["operator", "admin", "owner"]);
    expect(opening("conversations")).toEqual(["operator", "admin", "owner"]);
  });

  it("the approvals and the conversations never open to the professional's role", () => {
    for (const name of WAITING) {
      const definition = moduleDefinition(name);
      expect(definition, name).toEqual({ name, hideable: [], minimumRole: "operator" });
      expect(roleAtLeast("professional_viewer", definition.minimumRole), name).toBe(false);
      for (const role of ["operator", "admin", "owner"] as const) {
        expect(roleAtLeast(role, definition.minimumRole), `${name}: ${role}`).toBe(true);
      }
    }
    // Two modules, so that a profile can hold one without the other.
    expect(new Set(WAITING).size).toBe(2);
    // The only module the lowest role opens besides the diagnostic is the agenda.
    expect(
      MODULE_CATALOG.filter((m) => roleAtLeast("professional_viewer", m.minimumRole)).map(
        (m) => m.name,
      ),
    ).toEqual(["diagnostic", "agenda"]);
  });

  it("no name is listed twice, among the modules or among the parts", () => {
    expect(new Set(MODULE_NAMES).size).toBe(MODULE_NAMES.length);
    const parts = MODULE_CATALOG.flatMap((m) => [...m.hideable]);
    expect(new Set(parts).size).toBe(parts.length);
  });

  it("knows its module names and nothing else", () => {
    expect(isModuleName("faq")).toBe(true);
    expect(isModuleName("diagnostic")).toBe(true);
    expect(isModuleName("team")).toBe(true);
    for (const [name] of AREAS) expect(isModuleName(name), name).toBe(true);
    expect(isModuleName("billing")).toBe(false);
    // The exact names: neither the singular nor the older route's word.
    expect(isModuleName("approval")).toBe(false);
    expect(isModuleName("conversation")).toBe(false);
    expect(isModuleName("executions")).toBe(false);
    expect(isModuleName("Agenda")).toBe(false);
    expect(isModuleName("service")).toBe(false);
    expect(isModuleName("FAQ")).toBe(false);
    expect(isModuleName("")).toBe(false);
  });

  it("gives the definition of a module", () => {
    expect(moduleDefinition("faq").minimumRole).toBe("operator");
    expect(moduleDefinition("diagnostic").hideable).toEqual([
      "diagnostic.details",
      "diagnostic.notify",
    ]);
    expect(moduleDefinition("team")).toEqual({
      name: "team",
      hideable: ["team.profiles", "team.agenda"],
      minimumRole: "admin",
    });
  });

  it("says whether a part belongs to a module, by its exact name", () => {
    expect(partBelongsTo("faq.audit", "faq")).toBe(true);
    expect(partBelongsTo("faq.audit.chat", "faq")).toBe(true);
    expect(partBelongsTo("diagnostic.notify", "diagnostic")).toBe(true);
    expect(partBelongsTo("faq.import", "diagnostic")).toBe(false);
    expect(partBelongsTo("diagnostic.details", "faq")).toBe(false);
    expect(partBelongsTo("faq.audit.other", "faq")).toBe(false);
    expect(partBelongsTo("faq", "faq")).toBe(false);
    expect(partBelongsTo("team.profiles", "team")).toBe(true);
    expect(partBelongsTo("team.agenda", "team")).toBe(true);
    expect(partBelongsTo("team.agenda", "faq")).toBe(false);
    expect(partBelongsTo("team", "team")).toBe(false);
    // The team's part `team.agenda` is the team's: the area `agenda` has none.
    expect(partBelongsTo("team.agenda", "agenda")).toBe(false);
    expect(partBelongsTo("agenda", "agenda")).toBe(false);
  });

  it("finds the module of a part, or none", () => {
    expect(moduleOfPart("faq.starter")).toBe("faq");
    expect(moduleOfPart("diagnostic.details")).toBe("diagnostic");
    expect(moduleOfPart("team.profiles")).toBe("team");
    expect(moduleOfPart("team.agenda")).toBe("team");
    expect(moduleOfPart("faq.unknown")).toBeNull();
    expect(moduleOfPart("")).toBeNull();
    for (const [name] of AREAS) {
      expect(moduleOfPart(name), name).toBeNull();
      expect(moduleOfPart(`${name}.edit`), name).toBeNull();
    }
  });
});

describe("the modules of an access profile", () => {
  it("accepts an empty list, and modules with or without hidden parts", () => {
    expect(profileModulesSchema.parse([])).toEqual([]);
    const value = [
      { module: "faq", hidden: ["faq.audit", "faq.import"] },
      { module: "diagnostic", hidden: [] },
    ];
    expect(profileModulesSchema.parse(value)).toEqual(value);
  });

  it("accepts every hideable part of a module at once", () => {
    for (const definition of MODULE_CATALOG) {
      const value = [{ module: definition.name, hidden: [...definition.hideable] }];
      expect(profileModulesSchema.parse(value)).toEqual(value);
    }
  });

  it("refuses an unknown module", () => {
    const issues = issuesOf([{ module: "billing", hidden: [] }]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.path).toEqual([0, "module"]);
  });

  it("accepts the seven areas with nothing hidden, and refuses any part under one", () => {
    const value = AREAS.map(([module]) => ({ module, hidden: [] }));
    expect(profileModulesSchema.parse(value)).toEqual(value);
    expect(issuesOf([{ module: "agenda", hidden: ["team.agenda"] }])).toEqual([
      {
        path: [0, "hidden", 0],
        message: "The part team.agenda belongs to the module team, not agenda",
      },
    ]);
    expect(issuesOf([{ module: "customers", hidden: ["customers.notes"] }])).toEqual([
      { path: [0, "hidden", 0], message: "Unknown part: customers.notes" },
    ]);
    expect(issuesOf([{ module: "conversations", hidden: ["conversations.messages"] }])).toEqual([
      { path: [0, "hidden", 0], message: "Unknown part: conversations.messages" },
    ]);
    expect(issuesOf([{ module: "approvals", hidden: ["faq.audit"] }])).toEqual([
      {
        path: [0, "hidden", 0],
        message: "The part faq.audit belongs to the module faq, not approvals",
      },
    ]);
  });

  it("accepts the approvals without the conversations, and the other way round", () => {
    for (const name of WAITING) {
      const value = [{ module: name, hidden: [] }];
      expect(profileModulesSchema.parse(value), name).toEqual(value);
    }
  });

  it("refuses an unknown part", () => {
    expect(issuesOf([{ module: "faq", hidden: ["faq.unknown"] }])).toEqual([
      { path: [0, "hidden", 0], message: "Unknown part: faq.unknown" },
    ]);
  });

  it("accepts the team with its parts hidden, and refuses a part of the team under another module", () => {
    const value = [{ module: "team", hidden: ["team.agenda", "team.profiles"] }];
    expect(profileModulesSchema.parse(value)).toEqual(value);
    expect(issuesOf([{ module: "faq", hidden: ["team.profiles"] }])).toEqual([
      {
        path: [0, "hidden", 0],
        message: "The part team.profiles belongs to the module team, not faq",
      },
    ]);
  });

  it("refuses a part of another module", () => {
    expect(issuesOf([{ module: "diagnostic", hidden: ["faq.import"] }])).toEqual([
      {
        path: [0, "hidden", 0],
        message: "The part faq.import belongs to the module faq, not diagnostic",
      },
    ]);
  });

  it("refuses a module twice", () => {
    expect(
      issuesOf([
        { module: "faq", hidden: [] },
        { module: "diagnostic", hidden: [] },
        { module: "faq", hidden: ["faq.audit"] },
      ]),
    ).toEqual([{ path: [2, "module"], message: "The module faq appears twice" }]);
  });

  it("refuses a part twice in a module", () => {
    expect(issuesOf([{ module: "faq", hidden: ["faq.audit", "faq.import", "faq.audit"] }])).toEqual(
      [{ path: [0, "hidden", 2], message: "The part faq.audit appears twice" }],
    );
  });

  it("refuses what is not a list of modules", () => {
    for (const value of [
      null,
      {},
      "faq",
      [{ module: "faq" }],
      [{ hidden: [] }],
      [{ module: "faq", hidden: "faq.audit" }],
      [{ module: "faq", hidden: [], extra: true }],
    ]) {
      expect(profileModulesSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });
});
