/**
 * Unit — the four platform access profiles (src/modules/team/platform-profiles.ts):
 * their fixed ids and keys, their validity against the module catalog, the
 * profile of each role, and the same values in the migration that writes
 * them (0037_team_move_people.sql, read as text). No database here.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  PLATFORM_PROFILE_IDS,
  PLATFORM_PROFILE_KEY_BY_ROLE,
  PLATFORM_PROFILES,
} from "@/modules/team/platform-profiles.js";
import { ORGANIZATION_ROLES, roleAtLeast } from "@/plugins/organization-role.js";
import { moduleDefinition, profileModulesSchema } from "@/shared/module-catalog.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("the platform profiles", () => {
  it("are the four fixed ids and keys", () => {
    expect(PLATFORM_PROFILES.map((p) => [p.key, p.id])).toEqual([
      ["owner", "01a28651-b94f-7f5c-84ca-60fcfddfad8b"],
      ["admin", "01a28651-b950-7b9f-952b-4428731dd7e8"],
      ["reception", "01a28651-b950-7aac-b424-72c0efb568b7"],
      ["professional", "01a28651-b950-7f63-82a3-d6f2ff9c3e4d"],
    ]);
    expect(Object.fromEntries(PLATFORM_PROFILES.map((p) => [p.key, p.id]))).toEqual(
      PLATFORM_PROFILE_IDS,
    );
    for (const profile of PLATFORM_PROFILES) {
      expect(profile.id, profile.key).toMatch(UUID_V7);
    }
    expect(new Set(PLATFORM_PROFILES.map((p) => p.id)).size).toBe(4);
  });

  it("have their names, roles and modules", () => {
    expect(PLATFORM_PROFILES.map((p) => ({ key: p.key, name: p.name, role: p.role }))).toEqual([
      { key: "owner", name: "Dono", role: "owner" },
      { key: "admin", name: "Admin", role: "admin" },
      { key: "reception", name: "Recepção", role: "operator" },
      { key: "professional", name: "Profissional", role: "professional_viewer" },
    ]);
    const modulesOf = (key: string) => PLATFORM_PROFILES.find((p) => p.key === key)!.modules;
    expect(modulesOf("owner")).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
    ]);
    expect(modulesOf("admin")).toEqual(modulesOf("owner"));
    expect(modulesOf("reception")).toEqual([
      { module: "diagnostic", hidden: [] },
      {
        module: "faq",
        hidden: ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"],
      },
    ]);
    expect(modulesOf("professional")).toEqual([{ module: "diagnostic", hidden: [] }]);
  });

  it("each profile's modules and parts are valid in the module catalog", () => {
    for (const profile of PLATFORM_PROFILES) {
      expect(profileModulesSchema.safeParse(profile.modules).success, profile.key).toBe(true);
    }
  });

  it("each profile's role reaches the minimum role of every module it gives", () => {
    for (const profile of PLATFORM_PROFILES) {
      for (const { module } of profile.modules) {
        expect(
          roleAtLeast(profile.role, moduleDefinition(module).minimumRole),
          `${profile.key}: ${module}`,
        ).toBe(true);
      }
    }
  });

  it("each organization role has the platform profile with that role", () => {
    expect(Object.keys(PLATFORM_PROFILE_KEY_BY_ROLE).sort()).toEqual(
      [...ORGANIZATION_ROLES].sort(),
    );
    for (const role of ORGANIZATION_ROLES) {
      const profile = PLATFORM_PROFILES.find((p) => p.key === PLATFORM_PROFILE_KEY_BY_ROLE[role]);
      expect(profile?.role, role).toBe(role);
    }
  });

  it("the migration writes the same ids, keys, names, roles and modules", () => {
    const sql = readFileSync(resolve(root, "db/migrations/0037_team_move_people.sql"), "utf8");
    // The VALUES rows of the profiles' INSERT: id, key, name, role, then the
    // modules as a JSON literal.
    const rows = [
      ...sql.matchAll(
        /\('([0-9a-f-]{36})', '([a-z_]+)', '([^']+)', '([a-z_]+)',\s*'([^']+)'::jsonb\)/g,
      ),
    ].map((m) => ({
      id: m[1],
      key: m[2],
      name: m[3],
      role: m[4],
      modules: JSON.parse(m[5]!) as unknown,
    }));
    expect(rows).toEqual(
      PLATFORM_PROFILES.map((p) => ({
        id: p.id,
        key: p.key,
        name: p.name,
        role: p.role,
        modules: p.modules,
      })),
    );
    // Each role's profile in the CASE of the migration is the one of the map.
    for (const role of ORGANIZATION_ROLES) {
      expect(sql, role).toContain(`WHEN '${role}' THEN '${PLATFORM_PROFILE_KEY_BY_ROLE[role]}'`);
    }
  });
});
