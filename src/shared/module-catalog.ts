/**
 * The catalog of the console's modules: the screens an organization's people
 * can be given, the parts of each that can be hidden from a person, and the
 * lowest organization role that may see each one.
 *
 * These constants mirror the console's own module definitions: the console
 * knew them alone until now. A later task checks the two lists against each
 * other; until then, a module or a part added on one side is added here by
 * hand. The `team` module is here first: the console gains it later.
 *
 * The last seven are the areas of a business: its services, its
 * professionals, its customers, its agenda and how its AI works, and the two
 * where a customer waits for a person: the answers the AI prepared and
 * somebody approves, and the conversations the AI handed over. An area is
 * given whole or not at all (no part of it can be hidden), and what a person
 * may do inside one is decided by the role each route asks for.
 *
 * `approvals` and `conversations` show what a customer wrote. They open from
 * the reception's role (`operator`) up and never to the professional's: the
 * minimum role here is what keeps a profile or an adjustment from giving
 * either to that role (`effectiveAccess`). Each is a module of its own, given
 * or taken out alone.
 *
 *  - `MODULE_CATALOG`: the modules, in a fixed order, each with its hideable
 *    parts (in the order the output of an access lists them) and its minimum
 *    role.
 *  - `partBelongsTo` / `moduleOfPart`: which module a part is of. A part is
 *    named exactly; `faq.audit.chat` is a part of its own, not a child of
 *    `faq.audit`.
 *  - `profileModulesSchema`: the `modules` value of an access profile, a list
 *    of `{ module, hidden }`. It refuses an unknown module, an unknown part, a
 *    part of another module, and a module or a part twice.
 */
import { z } from "zod";

import type { OrganizationRole } from "@/plugins/organization-role.js";

/** One module of the console. */
export interface ModuleDefinition {
  readonly name: string;
  /** The parts of the module that can be hidden from a person. */
  readonly hideable: readonly string[];
  /** The lowest organization role that may see the module. */
  readonly minimumRole: OrganizationRole;
}

export const MODULE_CATALOG = [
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
    // The organization's team: its people, their profiles (`team.profiles`)
    // and their agenda (`team.agenda`).
    name: "team",
    hideable: ["team.profiles", "team.agenda"],
    minimumRole: "admin",
  },
  // The areas of a business. Reception (`operator`) reads the services and
  // the professionals and works with the customers and the agenda.
  { name: "services", hideable: [], minimumRole: "operator" },
  { name: "professionals", hideable: [], minimumRole: "operator" },
  { name: "customers", hideable: [], minimumRole: "operator" },
  // A professional sees their own agenda: the lowest role opens this one.
  { name: "agenda", hideable: [], minimumRole: "professional_viewer" },
  // How the AI works is changed only by whoever manages the business.
  { name: "autonomy", hideable: [], minimumRole: "admin" },
  // What a customer wrote and what the AI answers: whoever attends the
  // business reads it, never the professional's role.
  { name: "approvals", hideable: [], minimumRole: "operator" },
  { name: "conversations", hideable: [], minimumRole: "operator" },
] as const satisfies readonly ModuleDefinition[];

/** The name of a module of the catalog. */
export type ModuleName = (typeof MODULE_CATALOG)[number]["name"];

/** The module names, in the catalog's order. */
export const MODULE_NAMES = MODULE_CATALOG.map((m) => m.name) as [ModuleName, ...ModuleName[]];

const BY_NAME: ReadonlyMap<string, ModuleDefinition> = new Map(
  MODULE_CATALOG.map((m) => [m.name, m]),
);

const MODULE_OF_PART: ReadonlyMap<string, ModuleName> = new Map(
  MODULE_CATALOG.flatMap((m) => m.hideable.map((part): [string, ModuleName] => [part, m.name])),
);

/** Whether `value` is the name of a module of the catalog. */
export function isModuleName(value: string): value is ModuleName {
  return BY_NAME.has(value);
}

/** The definition of a module of the catalog. */
export function moduleDefinition(name: ModuleName): ModuleDefinition {
  // Every ModuleName is in the map: it is built from the same list.
  return BY_NAME.get(name)!;
}

/** The module a part belongs to, or null for a part the catalog does not know. */
export function moduleOfPart(part: string): ModuleName | null {
  return MODULE_OF_PART.get(part) ?? null;
}

/** Whether `part` is a hideable part of `module`. */
export function partBelongsTo(part: string, module: ModuleName): boolean {
  return MODULE_OF_PART.get(part) === module;
}

const moduleAccessSchema = z
  .object({
    module: z.enum(MODULE_NAMES),
    hidden: z.array(z.string()),
  })
  .strict();

/** The `modules` value of an access profile, checked against the catalog. */
export const profileModulesSchema = z.array(moduleAccessSchema).superRefine((modules, ctx) => {
  const seenModules = new Set<string>();
  modules.forEach((entry, index) => {
    if (seenModules.has(entry.module)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "module"],
        message: `The module ${entry.module} appears twice`,
      });
    }
    seenModules.add(entry.module);

    const seenParts = new Set<string>();
    entry.hidden.forEach((part, partIndex) => {
      const path = [index, "hidden", partIndex];
      const owner = moduleOfPart(part);
      if (owner === null) {
        ctx.addIssue({ code: "custom", path, message: `Unknown part: ${part}` });
      } else if (owner !== entry.module) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `The part ${part} belongs to the module ${owner}, not ${entry.module}`,
        });
      } else if (seenParts.has(part)) {
        ctx.addIssue({ code: "custom", path, message: `The part ${part} appears twice` });
      }
      seenParts.add(part);
    });
  });
});

/** The `modules` value of an access profile, once checked. */
export type ProfileModules = z.infer<typeof profileModulesSchema>;
