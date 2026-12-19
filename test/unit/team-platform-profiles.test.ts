/**
 * Unit — the four platform access profiles (src/modules/team/platform-profiles.ts):
 * their fixed ids and keys, their validity against the module catalog, the
 * profile of each role, and the same values in the two migrations that write
 * them, read as text: 0037_team_move_people.sql inserts the four profiles,
 * then 0042_team_module_in_profiles.sql gives owner and admin the module
 * `team`. The test applies the second to the rows of the first and compares
 * the final state with the code. No database here.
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
const MOVE_TAG = "0037_team_move_people";
const TEAM_MODULE_TAG = "0042_team_module_in_profiles";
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
      { module: "team", hidden: [] },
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

  it("only owner and admin have the module team, with nothing hidden", () => {
    const withTeam = PLATFORM_PROFILES.filter((p) => p.modules.some((m) => m.module === "team"));
    expect(withTeam.map((p) => p.key)).toEqual(["owner", "admin"]);
    for (const profile of withTeam) {
      expect(profile.modules.find((m) => m.module === "team")).toEqual({
        module: "team",
        hidden: [],
      });
    }
  });

  it("0037 then 0042 write the same ids, keys, names, roles and modules", () => {
    const first = readFileSync(resolve(root, `db/migrations/${MOVE_TAG}.sql`), "utf8");
    const second = readFileSync(resolve(root, `db/migrations/${TEAM_MODULE_TAG}.sql`), "utf8");

    // 0037: the VALUES rows of the profiles' INSERT: id, key, name, role,
    // then the modules as a JSON literal.
    const inserted = [
      ...first.matchAll(
        /\('([0-9a-f-]{36})', '([a-z_]+)', '([^']+)', '([a-z_]+)',\s*'([^']+)'::jsonb\)/g,
      ),
    ].map((m) => ({
      id: m[1]!,
      key: m[2],
      name: m[3],
      role: m[4],
      modules: JSON.parse(m[5]!) as unknown[],
    }));
    expect(inserted.map((r) => r.key)).toEqual(["owner", "admin", "reception", "professional"]);

    // 0042: one UPDATE that appends a JSON list to the modules of the
    // profiles it names by id, only when the module team is absent, and
    // bumps their revision.
    const appended = /"modules" = "modules" \|\| '([^']+)'::jsonb/.exec(second);
    expect(appended, "the modules appended by 0042").not.toBeNull();
    const added = JSON.parse(appended![1]!) as unknown[];
    expect(added).toEqual([{ module: "team", hidden: [] }]);
    const idList = /"id" IN \(([^)]+)\)/.exec(second);
    expect(idList, "the profiles updated by 0042").not.toBeNull();
    const updatedIds = [...idList![1]!.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]!);
    expect(updatedIds).toEqual([PLATFORM_PROFILE_IDS.owner, PLATFORM_PROFILE_IDS.admin]);
    expect(second).toContain(`NOT ("modules" @> '[{"module": "team"}]'::jsonb)`);
    expect(second).toContain(`"revision" = "revision" + 1`);
    expect(second.match(/\bUPDATE\b/g)).toHaveLength(1);
    expect(second).not.toMatch(/\b(INSERT|DELETE|ALTER|DROP|CREATE)\b/);

    // The final state, 0037 then 0042, is the code's.
    const final = inserted.map((row) =>
      updatedIds.includes(row.id) ? { ...row, modules: [...row.modules, ...added] } : row,
    );
    expect(final).toEqual(
      PLATFORM_PROFILES.map((p) => ({
        id: p.id,
        key: p.key,
        name: p.name,
        role: p.role,
        modules: p.modules,
      })),
    );
    // Each role's profile in the CASE of 0037 is the one of the map.
    for (const role of ORGANIZATION_ROLES) {
      expect(first, role).toContain(`WHEN '${role}' THEN '${PLATFORM_PROFILE_KEY_BY_ROLE[role]}'`);
    }
  });

  it("the journal applies 0042 after 0037", () => {
    const journal = JSON.parse(
      readFileSync(resolve(root, "db/migrations/meta/_journal.json"), "utf8"),
    ) as { entries: Array<{ tag: string }> };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf(MOVE_TAG)).toBeGreaterThanOrEqual(0);
    expect(tags.indexOf(TEAM_MODULE_TAG)).toBeGreaterThan(tags.indexOf(MOVE_TAG));
  });
});
