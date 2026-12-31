/**
 * Unit — the four platform access profiles (src/modules/team/platform-profiles.ts):
 * their fixed ids and keys, their validity against the module catalog, the
 * profile of each role, and the same values in the three migrations that
 * write them, read as text: 0037_team_move_people.sql inserts the four
 * profiles, 0042_team_module_in_profiles.sql gives owner and admin the module
 * `team`, and 0046_areas_in_profiles.sql gives each profile the areas of a
 * business its role reaches. The test applies the second and the third to
 * the rows of the first and compares the final state with the code. No
 * database here.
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
import { effectiveAccess } from "@/modules/team/access.js";
import { ORGANIZATION_ROLES, roleAtLeast } from "@/plugins/organization-role.js";
import { MODULE_CATALOG, moduleDefinition, profileModulesSchema } from "@/shared/module-catalog.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const MOVE_TAG = "0037_team_move_people";
const TEAM_MODULE_TAG = "0042_team_module_in_profiles";
const AREAS_SCHEMA_TAG = "0045_areas_revision_and_indexes";
const AREAS_TAG = "0046_areas_in_profiles";
const HUMAN_QUEUE_ALERT_TAG = "0047_human_queue_age_alert";
/** The areas of a business, in the catalog's order. */
const AREAS = ["services", "professionals", "customers", "agenda", "autonomy"] as const;
/** Which platform profiles hold each area: no other profile does. */
const AREA_HOLDERS: Record<(typeof AREAS)[number], string[]> = {
  services: ["owner", "admin", "reception"],
  professionals: ["owner", "admin", "reception"],
  customers: ["owner", "admin", "reception"],
  agenda: ["owner", "admin", "reception", "professional"],
  autonomy: ["owner", "admin"],
};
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
      { module: "services", hidden: [] },
      { module: "professionals", hidden: [] },
      { module: "customers", hidden: [] },
      { module: "agenda", hidden: [] },
      { module: "autonomy", hidden: [] },
    ]);
    expect(modulesOf("admin")).toEqual(modulesOf("owner"));
    expect(modulesOf("reception")).toEqual([
      { module: "diagnostic", hidden: [] },
      {
        module: "faq",
        hidden: ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"],
      },
      { module: "services", hidden: [] },
      { module: "professionals", hidden: [] },
      { module: "customers", hidden: [] },
      { module: "agenda", hidden: [] },
    ]);
    expect(modulesOf("professional")).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "agenda", hidden: [] },
    ]);
  });

  it("each area is held by exactly the profiles whose role reaches it, with nothing hidden", () => {
    for (const area of AREAS) {
      const holders = PLATFORM_PROFILES.filter((p) => p.modules.some((m) => m.module === area));
      expect(
        holders.map((p) => p.key),
        area,
      ).toEqual(AREA_HOLDERS[area]);
      for (const profile of holders) {
        expect(
          profile.modules.find((m) => m.module === area),
          `${profile.key}: ${area}`,
        ).toEqual({ module: area, hidden: [] });
      }
    }
    // The other way round: an area a profile's role does not reach is not in it.
    for (const profile of PLATFORM_PROFILES) {
      for (const area of AREAS) {
        const reaches = roleAtLeast(profile.role, moduleDefinition(area).minimumRole);
        const holds = profile.modules.some((m) => m.module === area);
        if (!reaches) expect(holds, `${profile.key}: ${area}`).toBe(false);
      }
    }
    // Reception reaches the autonomy by no role, and holds every other area.
    expect(AREA_HOLDERS.autonomy).not.toContain("reception");
    expect(AREA_HOLDERS.autonomy).not.toContain("professional");
  });

  it("the access a profile ends with is every module it lists: the role cuts none", () => {
    const listed = (key: string) =>
      effectiveAccess({
        profile: PLATFORM_PROFILES.find((p) => p.key === key)!,
        adjustments: {},
      }).modules.map((m) => m.module);
    expect(listed("owner")).toEqual([
      "agenda",
      "autonomy",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
      "team",
    ]);
    expect(listed("admin")).toEqual(listed("owner"));
    expect(listed("reception")).toEqual([
      "agenda",
      "customers",
      "diagnostic",
      "faq",
      "professionals",
      "services",
    ]);
    expect(listed("professional")).toEqual(["agenda", "diagnostic"]);
    for (const profile of PLATFORM_PROFILES) {
      expect(listed(profile.key).sort(), profile.key).toEqual(
        profile.modules.map((m) => m.module).sort(),
      );
    }
  });

  it("the modules of a profile are in the catalog's order", () => {
    const order = MODULE_CATALOG.map((m) => m.name as string);
    for (const profile of PLATFORM_PROFILES) {
      const positions = profile.modules.map((m) => order.indexOf(m.module));
      expect(positions, profile.key).toEqual([...positions].sort((a, b) => a - b));
    }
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

  it("0037, 0042 and then 0046 write the same ids, keys, names, roles and modules", () => {
    const first = readFileSync(resolve(root, `db/migrations/${MOVE_TAG}.sql`), "utf8");
    const second = readFileSync(resolve(root, `db/migrations/${TEAM_MODULE_TAG}.sql`), "utf8");
    const third = readFileSync(resolve(root, `db/migrations/${AREAS_TAG}.sql`), "utf8");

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

    // 0046: one UPDATE that appends, to each profile it names by id, the
    // areas of its list that the profile does not hold yet, in the order of
    // their positions, and bumps the revision of the profiles it changes.
    const sqlOnly = third
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    const areaRows = [
      ...sqlOnly.matchAll(/\('([0-9a-f-]{36})'(?:::uuid)?, (\d+), '([a-z_]+)'\)/g),
    ].map((m) => ({ id: m[1]!, position: Number(m[2]), module: m[3]! }));
    const keyOfId = Object.fromEntries(
      Object.entries(PLATFORM_PROFILE_IDS).map(([key, id]) => [id, key]),
    );
    // Every id the SQL names is one of the four platform profiles.
    const namedIds = [...sqlOnly.matchAll(/'([0-9a-f]{8}-[0-9a-f-]{27})'/g)].map((m) => m[1]!);
    expect(namedIds.length).toBeGreaterThan(0);
    for (const id of namedIds) expect(Object.values(PLATFORM_PROFILE_IDS), id).toContain(id);
    expect(new Set(areaRows.map((r) => r.id))).toEqual(
      new Set(Object.values(PLATFORM_PROFILE_IDS)),
    );
    // No area twice for a profile, and no position twice.
    expect(new Set(areaRows.map((r) => `${r.id} ${r.module}`)).size).toBe(areaRows.length);
    expect(new Set(areaRows.map((r) => `${r.id} ${r.position}`)).size).toBe(areaRows.length);
    // What it gives each profile is what the table of holders says.
    for (const area of AREAS) {
      expect(
        areaRows
          .filter((r) => r.module === area)
          .map((r) => keyOfId[r.id]!)
          .sort(),
        area,
      ).toEqual([...AREA_HOLDERS[area]].sort());
    }
    expect(areaRows.every((r) => (AREAS as readonly string[]).includes(r.module))).toBe(true);
    // Each area goes only to a profile whose role reaches it.
    for (const row of areaRows) {
      const profile = PLATFORM_PROFILES.find((p) => p.id === row.id)!;
      expect(
        roleAtLeast(
          profile.role,
          moduleDefinition(row.module as (typeof AREAS)[number]).minimumRole,
        ),
        `${profile.key}: ${row.module}`,
      ).toBe(true);
    }
    expect(sqlOnly).toContain(`jsonb_build_object('module', area."module", 'hidden', '[]'::jsonb)`);
    expect(sqlOnly).toContain(
      `NOT (held."modules" @> jsonb_build_array(jsonb_build_object('module', area."module")))`,
    );
    expect(sqlOnly).toContain(`"revision" = profile."revision" + 1`);
    expect(sqlOnly).toContain(`profile."organization_id" IS NULL`);
    expect(sqlOnly.match(/\bUPDATE\b/g)).toHaveLength(1);
    expect(sqlOnly).not.toMatch(/\b(INSERT|DELETE|ALTER|DROP|CREATE|TRUNCATE)\b/);
    expect(sqlOnly).not.toContain("statement-breakpoint");

    // The final state, 0037, 0042 and then 0046, is the code's.
    const final = inserted
      .map((row) =>
        updatedIds.includes(row.id) ? { ...row, modules: [...row.modules, ...added] } : row,
      )
      .map((row) => ({
        ...row,
        modules: [
          ...row.modules,
          ...areaRows
            .filter((r) => r.id === row.id)
            .sort((a, b) => a.position - b.position)
            .map((r) => ({ module: r.module, hidden: [] })),
        ],
      }));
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

  it("the journal applies 0042 after 0037, and 0045 to 0047 last, each later than the one before", () => {
    const journal = JSON.parse(
      readFileSync(resolve(root, "db/migrations/meta/_journal.json"), "utf8"),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf(MOVE_TAG)).toBeGreaterThanOrEqual(0);
    expect(tags.indexOf(TEAM_MODULE_TAG)).toBeGreaterThan(tags.indexOf(MOVE_TAG));
    expect(tags.slice(-3)).toEqual([AREAS_SCHEMA_TAG, AREAS_TAG, HUMAN_QUEUE_ALERT_TAG]);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, index) => index));
    // The migrator applies an entry only when it is later than the last one
    // it applied: a time out of order would be skipped in silence.
    const last = journal.entries.slice(-3).map((e) => e.when);
    expect(last[1]).toBeGreaterThan(last[0]!);
    expect(last[2]).toBeGreaterThan(last[1]!);
  });
});
