/**
 * The effective access of a person in an organization, without the database.
 *
 * A membership (a person in one organization) has an access profile (a role,
 * the modules the person sees and, per module, the parts hidden) and its own
 * adjustments over that profile. `effectiveAccess` computes what the person
 * ends up with, in this order:
 *
 *   1. The profile: its role and its modules. A module the catalog does not
 *      know, and a hidden part that is not of its module, are left out.
 *   2. The adjustments: `role` replaces the role; `remove_modules` takes
 *      modules out; `add_modules` puts modules in, with nothing hidden (a
 *      module already there keeps its hidden parts); `hide` hides parts and
 *      `show` shows them again. A part that is not of a module present at
 *      that point is ignored.
 *   3. Each module stays only if the role reaches the module's minimum role
 *      (`MODULE_CATALOG`): a profile cannot give a module its role does not
 *      allow.
 *   4. With a partner's request (a person presented by a partner): the role
 *      is the lower of the two, by the role guard's order (`roleAtLeast`); the
 *      modules are the ones both have, and a module the partner names that
 *      the catalog does not know is dropped; then rule 3 again with that
 *      role. The hidden parts stay as they are: the partner's host may hide
 *      more on its side, and that is not stored.
 *   5. The output lists the modules by name and the hidden parts of each in
 *      the catalog's order: the same input always gives the same output.
 *
 * `validateAdjustments` is the schema of a membership's `adjustments`, which
 * the application checks before writing them.
 */
import { z } from "zod";

import {
  ORGANIZATION_ROLES,
  roleAtLeast,
  type OrganizationRole,
} from "@/shared/organization-roles.js";
import {
  isModuleName,
  moduleDefinition,
  MODULE_NAMES,
  moduleOfPart,
  partBelongsTo,
  type ModuleName,
} from "@/shared/module-catalog.js";

/** The organization roles, from the least to the most: the role guard's own list. */
export { ORGANIZATION_ROLES as ROLE_ORDER };

export type Role = OrganizationRole;

/** One module a person sees, and the parts of it hidden from them. */
export interface ModuleAccess {
  module: ModuleName;
  hidden: string[];
}

/** What an access profile gives. */
export interface AccessProfile {
  role: Role;
  modules: ModuleAccess[];
}

/** A membership's adjustments over its profile. */
export interface AccessAdjustments {
  role?: Role;
  add_modules?: ModuleName[];
  remove_modules?: ModuleName[];
  hide?: string[];
  show?: string[];
}

/** What a partner asks for the person it presents. */
export interface PartnerAccessRequest {
  role: Role;
  /** Module names as the partner sent them; the unknown ones are dropped. */
  modules: string[];
}

/** What a person ends up with. */
export interface EffectiveAccess {
  role: Role;
  modules: ModuleAccess[];
}

export interface EffectiveAccessInput {
  profile: AccessProfile;
  adjustments: AccessAdjustments;
  partnerRequest?: PartnerAccessRequest;
}

/** The lower of two roles. */
function lowerRole(a: Role, b: Role): Role {
  return roleAtLeast(a, b) ? b : a;
}

/** Keeps only the modules whose minimum role `role` reaches. */
function withinRole(modules: Map<ModuleName, Set<string>>, role: Role): void {
  for (const module of [...modules.keys()]) {
    if (!roleAtLeast(role, moduleDefinition(module).minimumRole)) modules.delete(module);
  }
}

/** The modules sorted by name, the hidden parts in the catalog's order. */
function sorted(modules: Map<ModuleName, Set<string>>): ModuleAccess[] {
  return [...modules.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([module, hidden]) => ({
      module,
      hidden: moduleDefinition(module).hideable.filter((part) => hidden.has(part)),
    }));
}

export function effectiveAccess(input: EffectiveAccessInput): EffectiveAccess {
  const { profile, adjustments, partnerRequest } = input;

  // 1. The profile.
  let role: Role = profile.role;
  const modules = new Map<ModuleName, Set<string>>();
  for (const entry of profile.modules) {
    if (!isModuleName(entry.module)) continue;
    const hidden = modules.get(entry.module) ?? new Set<string>();
    for (const part of entry.hidden) {
      if (partBelongsTo(part, entry.module)) hidden.add(part);
    }
    modules.set(entry.module, hidden);
  }

  // 2. The adjustments.
  if (adjustments.role !== undefined) role = adjustments.role;
  for (const module of adjustments.remove_modules ?? []) modules.delete(module);
  for (const module of adjustments.add_modules ?? []) {
    if (isModuleName(module) && !modules.has(module)) modules.set(module, new Set());
  }
  for (const part of adjustments.hide ?? []) {
    const module = moduleOfPart(part);
    if (module !== null) modules.get(module)?.add(part);
  }
  for (const part of adjustments.show ?? []) {
    const module = moduleOfPart(part);
    if (module !== null) modules.get(module)?.delete(part);
  }

  // 3. The minimum role of each module.
  withinRole(modules, role);

  // 4. A partner's request.
  if (partnerRequest) {
    role = lowerRole(role, partnerRequest.role);
    const requested = new Set(partnerRequest.modules);
    for (const module of [...modules.keys()]) {
      if (!requested.has(module)) modules.delete(module);
    }
    withinRole(modules, role);
  }

  // 5. A fixed order.
  return { role, modules: sorted(modules) };
}

/** Adds an issue for each item of `list` already seen earlier in it. */
function refuseRepeated(list: readonly string[], key: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  list.forEach((item, index) => {
    if (seen.has(item)) {
      ctx.addIssue({ code: "custom", path: [key, index], message: `${item} appears twice` });
    }
    seen.add(item);
  });
}

/** Adds an issue for each item of `second` that is also in `first`. */
function refuseBoth(
  first: readonly string[],
  second: readonly string[],
  key: string,
  message: (item: string) => string,
  ctx: z.RefinementCtx,
): void {
  const inFirst = new Set(first);
  second.forEach((item, index) => {
    if (inFirst.has(item)) {
      ctx.addIssue({ code: "custom", path: [key, index], message: message(item) });
    }
  });
}

const partSchema = z.string().superRefine((part, ctx) => {
  if (moduleOfPart(part) === null) {
    ctx.addIssue({ code: "custom", message: `Unknown part: ${part}` });
  }
});

/** The schema of a membership's adjustments, checked against the catalog. */
export const validateAdjustments = z
  .object({
    role: z.enum(ORGANIZATION_ROLES).optional(),
    add_modules: z.array(z.enum(MODULE_NAMES)).optional(),
    remove_modules: z.array(z.enum(MODULE_NAMES)).optional(),
    hide: z.array(partSchema).optional(),
    show: z.array(partSchema).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    refuseRepeated(value.add_modules ?? [], "add_modules", ctx);
    refuseRepeated(value.remove_modules ?? [], "remove_modules", ctx);
    refuseRepeated(value.hide ?? [], "hide", ctx);
    refuseRepeated(value.show ?? [], "show", ctx);
    refuseBoth(
      value.add_modules ?? [],
      value.remove_modules ?? [],
      "remove_modules",
      (module) => `${module} is both added and removed`,
      ctx,
    );
    refuseBoth(
      value.hide ?? [],
      value.show ?? [],
      "show",
      (part) => `${part} is both hidden and shown`,
      ctx,
    );
  });
