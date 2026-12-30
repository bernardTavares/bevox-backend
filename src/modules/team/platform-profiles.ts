/**
 * The four access profiles of the platform, which every organization can use.
 *
 * Migration `0037_team_move_people` writes them with these exact ids, keys,
 * names, roles and modules, and gives every membership brought from `users`
 * the profile of its role (`PLATFORM_PROFILE_KEY_BY_ROLE`). Migration
 * `0042_team_module_in_profiles` then gives `owner` and `admin` the module
 * `team`, and migration `0046_areas_in_profiles` gives each profile the
 * areas of a business its role reaches: `owner` and `admin` the five,
 * `reception` four (not `autonomy`), `professional` only `agenda`. Migration
 * `0047_approvals_conversations_in_profiles` gives `owner`, `admin` and
 * `reception` the approvals and the conversations; `professional` gets
 * neither, and its id is not in that migration. The ids are fixed so that
 * code and tests can name a platform profile without reading the database.
 * A unit test pins this list to the four migrations and to the module
 * catalog.
 *
 * A person's access is computed from the stored profile (the role guard and
 * the reads of an access), so it is the migration that gives an area, and a
 * profile of an organization gains one only from whoever manages its team.
 * The modules of this list are read only where an invitation names a
 * platform profile by its key, to judge the invitation before it is written.
 *
 * The names are data in the product's default language (Portuguese).
 */
import type { OrganizationRole } from "@/plugins/organization-role.js";
import type { ProfileModules } from "@/shared/module-catalog.js";

/** The key of a platform profile. */
export type PlatformProfileKey = "owner" | "admin" | "reception" | "professional";

export interface PlatformProfile {
  readonly id: string;
  readonly key: PlatformProfileKey;
  readonly name: string;
  readonly role: OrganizationRole;
  readonly modules: ProfileModules;
}

/** The platform profiles, from the most to the least. */
export const PLATFORM_PROFILES: readonly PlatformProfile[] = [
  {
    id: "01a28651-b94f-7f5c-84ca-60fcfddfad8b",
    key: "owner",
    name: "Dono",
    role: "owner",
    modules: [
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
      { module: "team", hidden: [] },
      { module: "services", hidden: [] },
      { module: "professionals", hidden: [] },
      { module: "customers", hidden: [] },
      { module: "agenda", hidden: [] },
      { module: "autonomy", hidden: [] },
      { module: "approvals", hidden: [] },
      { module: "conversations", hidden: [] },
    ],
  },
  {
    id: "01a28651-b950-7b9f-952b-4428731dd7e8",
    key: "admin",
    name: "Admin",
    role: "admin",
    modules: [
      { module: "diagnostic", hidden: [] },
      { module: "faq", hidden: [] },
      { module: "team", hidden: [] },
      { module: "services", hidden: [] },
      { module: "professionals", hidden: [] },
      { module: "customers", hidden: [] },
      { module: "agenda", hidden: [] },
      { module: "autonomy", hidden: [] },
      { module: "approvals", hidden: [] },
      { module: "conversations", hidden: [] },
    ],
  },
  {
    id: "01a28651-b950-7aac-b424-72c0efb568b7",
    key: "reception",
    name: "Recepção",
    role: "operator",
    modules: [
      { module: "diagnostic", hidden: [] },
      {
        module: "faq",
        hidden: ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"],
      },
      { module: "services", hidden: [] },
      { module: "professionals", hidden: [] },
      { module: "customers", hidden: [] },
      { module: "agenda", hidden: [] },
      { module: "approvals", hidden: [] },
      { module: "conversations", hidden: [] },
    ],
  },
  {
    id: "01a28651-b950-7f63-82a3-d6f2ff9c3e4d",
    key: "professional",
    name: "Profissional",
    role: "professional_viewer",
    // No approvals and no conversations: a professional sees its own agenda
    // and nothing a customer wrote.
    modules: [
      { module: "diagnostic", hidden: [] },
      { module: "agenda", hidden: [] },
    ],
  },
];

/** The id of each platform profile, by key. */
export const PLATFORM_PROFILE_IDS: Readonly<Record<PlatformProfileKey, string>> = {
  owner: "01a28651-b94f-7f5c-84ca-60fcfddfad8b",
  admin: "01a28651-b950-7b9f-952b-4428731dd7e8",
  reception: "01a28651-b950-7aac-b424-72c0efb568b7",
  professional: "01a28651-b950-7f63-82a3-d6f2ff9c3e4d",
};

/** The platform profile a person with an organization role is given. */
export const PLATFORM_PROFILE_KEY_BY_ROLE: Readonly<Record<OrganizationRole, PlatformProfileKey>> =
  {
    owner: "owner",
    admin: "admin",
    operator: "reception",
    professional_viewer: "professional",
  };
