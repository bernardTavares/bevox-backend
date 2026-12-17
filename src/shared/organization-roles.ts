/**
 * The organization roles and their order, in a module of their own so that
 * the role guard (`src/plugins/organization-role.ts`, which re-exports them)
 * and the team's access rules (`src/modules/team/access.ts`, which the guard
 * uses) can both import them without importing each other.
 */

/** The organization roles, from the least to the most. */
export const ORGANIZATION_ROLES = ["professional_viewer", "operator", "admin", "owner"] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

/** Whether `role` is one of the organization roles. */
export function isOrganizationRole(role: string): role is OrganizationRole {
  return (ORGANIZATION_ROLES as readonly string[]).includes(role);
}

/** Whether `role` is `minimum` or above. An unknown role is below every minimum. */
export function roleAtLeast(role: string, minimum: OrganizationRole): boolean {
  if (!isOrganizationRole(role)) return false;
  return ORGANIZATION_ROLES.indexOf(role) >= ORGANIZATION_ROLES.indexOf(minimum);
}
