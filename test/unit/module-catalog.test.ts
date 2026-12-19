/**
 * Unit — the catalog of the console's modules (src/shared/module-catalog.ts):
 * the three modules with their hideable parts and minimum roles, which part
 * belongs to which module, and the schema of an access profile's `modules`
 * value, with each of its refusals. No database here.
 */
import { describe, expect, it } from "vitest";

import {
  MODULE_CATALOG,
  MODULE_NAMES,
  isModuleName,
  moduleDefinition,
  moduleOfPart,
  partBelongsTo,
  profileModulesSchema,
} from "@/shared/module-catalog.js";

function issuesOf(value: unknown) {
  const result = profileModulesSchema.safeParse(value);
  expect(result.success, JSON.stringify(value)).toBe(false);
  if (result.success) return [];
  return result.error.issues.map((i) => ({ path: i.path, message: i.message }));
}

describe("the module catalog", () => {
  it("has exactly the diagnostic, the FAQ and the team, with their parts and minimum roles", () => {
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
    ]);
    expect(MODULE_NAMES).toEqual(["diagnostic", "faq", "team"]);
  });

  it("knows its module names and nothing else", () => {
    expect(isModuleName("faq")).toBe(true);
    expect(isModuleName("diagnostic")).toBe(true);
    expect(isModuleName("team")).toBe(true);
    expect(isModuleName("agenda")).toBe(false);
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
  });

  it("finds the module of a part, or none", () => {
    expect(moduleOfPart("faq.starter")).toBe("faq");
    expect(moduleOfPart("diagnostic.details")).toBe("diagnostic");
    expect(moduleOfPart("team.profiles")).toBe("team");
    expect(moduleOfPart("team.agenda")).toBe("team");
    expect(moduleOfPart("faq.unknown")).toBeNull();
    expect(moduleOfPart("")).toBeNull();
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
    const issues = issuesOf([{ module: "agenda", hidden: [] }]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.path).toEqual([0, "module"]);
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
