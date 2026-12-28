/**
 * The rules of an organization's lifecycle that need no database: who is
 * acting, the check of a creation's input, whether a login may create its
 * own organization, who may change a status to what, and which organizations
 * are disabled when the account of their last active owner is deleted. Pure
 * functions; `lifecycle.ts` applies them, and re-exports the ones its callers
 * need.
 */

import { errors } from "@/shared/errors.js";

import { organizationCreateSchema } from "./schemas.js";

/** Who is doing something to an organization, whatever the way in. */
export type OrganizationAuthor =
  | { kind: "staff"; staffId: string; role: "bevox_admin" | "bevox_support" | "bevox_observer" }
  | { kind: "partner"; partnerId: string; credentialPrefix: string }
  | { kind: "user"; userId: string | null }
  | { kind: "cli" };

/**
 * The reserved niche of an organization whose kind of business nobody has
 * said yet: a login that creates its own is not asked for it. The niche is
 * free text and required, so this is a value like any other in the table;
 * whoever reads a niche to decide something treats it as none, and a screen
 * shows words of its own for it. An edit of the organization replaces it.
 */
export const NICHE_TO_BE_DEFINED = "to_be_defined";

export interface CreateOrganizationInput {
  name: string;
  niche: string;
  timezone: string;
  currency: string;
  locale: string;
  businessName?: string;
  legalName?: string;
  /** The partner that owns it, if any. */
  partnerId?: string;
  /** The partner's own identifier for it. Required when a partner creates. */
  externalId?: string;
  /** A person to invite as its owner (the platform profile `owner`) once it is created. */
  owner?: { name: string; email: string };
}

/** A creation's input once checked: every column the insert writes. */
export interface CheckedCreateOrganizationInput {
  name: string;
  businessName: string;
  legalName: string | null;
  niche: string;
  timezone: string;
  currency: string;
  locale: string;
  partnerId: string | null;
  externalId: string | null;
}

/** A creation's input once checked, with the owner to invite (null when none). */
export interface CheckedCreation extends CheckedCreateOrganizationInput {
  owner: { name: string; email: string } | null;
}

export type OrganizationStatusTarget = "active" | "suspended" | "disabled";

/**
 * Who changed an organization's status last, as `status_changed_by` stores
 * it. `staff` and `partner` are a status change (`mayChangeStatus`); `user`
 * and `system` are an organization disabled because the account of its only
 * active owner was deleted, by the person or not (`disabledWhenLastOwnerLeaves`).
 * The staff's and the partner's reading of an organization answer these four.
 */
export const ORGANIZATION_STATUS_CHANGED_BY = ["staff", "partner", "user", "system"] as const;
export type OrganizationStatusChangedBy = (typeof ORGANIZATION_STATUS_CHANGED_BY)[number];

/** The fixed reason of an organization disabled because its only owner's account was deleted. */
export const OWNER_ACCOUNT_DELETED_REASON = "owner_account_deleted";

export const ORGANIZATION_STATUS_TARGETS: readonly OrganizationStatusTarget[] = [
  "active",
  "suspended",
  "disabled",
];

/**
 * Checks a creation's input and fills the business name from the name. Throws
 * `INVALID_INPUT` naming the first field at fault (`details.field`), and
 * `FORBIDDEN` when a partner creates for another partner or for none.
 */
export function checkCreateOrganizationInput(
  input: CreateOrganizationInput,
  author: OrganizationAuthor,
): CheckedCreation {
  const parsed = organizationCreateSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue && issue.path.length > 0 ? String(issue.path[0]) : "input";
    throw errors.invalidInput(`${field}: ${issue?.message ?? "invalid"}`, { field });
  }
  const v = parsed.data;
  if (author.kind === "partner") {
    if (v.partnerId !== author.partnerId) {
      throw errors.forbidden("A partner creates organizations only for itself", {
        field: "partnerId",
      });
    }
    if (v.externalId === undefined) {
      throw errors.invalidInput("externalId: required when a partner creates an organization", {
        field: "externalId",
      });
    }
  }
  return {
    name: v.name,
    businessName: v.businessName ?? v.name,
    legalName: v.legalName ?? null,
    niche: v.niche,
    timezone: v.timezone,
    currency: v.currency,
    locale: v.locale,
    partnerId: v.partnerId ?? null,
    externalId: v.externalId ?? null,
    owner: v.owner ?? null,
  };
}

/**
 * Pure: whether a login's person may create its own organization, by its
 * memberships in the organizations that are not deleted
 * (`listLoginMemberships`). One organization per sign-up for now: only a
 * person that is not, and never was, an active member of one.
 *
 *  - an `active` membership counts;
 *  - a `disabled` one counts when the person was once active there
 *    (`ever_active`): leaving, or being taken out, does not open a second
 *    sign-up;
 *  - an `invited` one never counts, with an open invitation or not: whoever
 *    knows an address can invite it, and an invitation the person has not
 *    accepted must not decide what the person may do. Nor does an invitation
 *    disabled before it was ever accepted.
 *
 * The creation and the `can_create_organization` of `GET /api/v1/me` both
 * ask here.
 */
export function mayLoginCreateOrganization(
  memberships: ReadonlyArray<{ status: string; ever_active: boolean }>,
): boolean {
  return !memberships.some(
    (m) => m.status === "active" || (m.status === "disabled" && m.ever_active),
  );
}

/** Whether the author is staff with one of these roles. */
function isStaff(author: OrganizationAuthor, ...roles: string[]): boolean {
  return author.kind === "staff" && roles.includes(author.role);
}

/**
 * Pure: whether this author may take an organization from where it is to
 * `target`. Asking for the status it already has is not a change, so it is
 * not allowed here; the caller treats it as nothing to do.
 *
 * | from -> to                          | admin | support | observer | cli | partner | user |
 * | active -> suspended                 | yes   | yes     | no       | yes | yes     | no   |
 * | suspended -> active                 | yes   | yes     | no       | yes | (1)     | no   |
 * | active, suspended -> disabled       | yes   | no      | no       | yes | no      | no   |
 * | disabled -> active                  | yes   | no      | no       | yes | no      | no   |
 * | anything else (deleted included)    | no    | no      | no       | no  | no      | no   |
 *
 * (1) only when the partner suspended it (`statusChangedBy` is `partner`).
 */
export function mayChangeStatus(
  current: { status: string; statusChangedBy: OrganizationStatusChangedBy | null },
  target: OrganizationStatusTarget,
  author: OrganizationAuthor,
): boolean {
  const adminOrCli = author.kind === "cli" || isStaff(author, "bevox_admin");
  const operator = adminOrCli || isStaff(author, "bevox_support");
  switch (`${current.status}->${target}`) {
    case "active->suspended":
      return operator || author.kind === "partner";
    case "suspended->active":
      return operator || (author.kind === "partner" && current.statusChangedBy === "partner");
    case "active->disabled":
    case "suspended->disabled":
    case "disabled->active":
      return adminOrCli;
    default:
      return false;
  }
}

/** What `status_changed_by` records for the author: the command line counts as staff. */
export function statusChangedByOf(author: OrganizationAuthor): "staff" | "partner" | null {
  if (author.kind === "staff" || author.kind === "cli") return "staff";
  if (author.kind === "partner") return "partner";
  return null;
}

/**
 * Pure: whether an organization is disabled when the account of its last
 * active owner is deleted. Only an organization of the platform itself that
 * is `active` or `suspended`:
 *
 *  - a partner's organization never is: it may exist without an owner, its
 *    partner manages its team with the partner's key, and a partner cannot
 *    reopen a disabled organization;
 *  - one already `disabled`, or `deleted`, is left as it is.
 *
 * This is not a status change of `mayChangeStatus`: no author asks for it,
 * and that rule gives a `user` nothing. Whether the owner is the last one is
 * the team's count, made under the team's lock.
 */
export function disabledWhenLastOwnerLeaves(organization: {
  status: string;
  partnerOwned: boolean;
}): boolean {
  if (organization.partnerOwned) return false;
  return organization.status === "active" || organization.status === "suspended";
}

/** The audit action of a status change, by the status reached. */
export function statusChangeAction(
  target: OrganizationStatusTarget,
): "organization.suspended" | "organization.reactivated" | "organization.disabled" {
  if (target === "suspended") return "organization.suspended";
  if (target === "disabled") return "organization.disabled";
  return "organization.reactivated";
}

/** A status change's reason: trimmed, at least one character. */
export function checkStatusReason(reason: string): string {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (trimmed.length < 1) {
    throw errors.invalidInput("reason: required", { field: "reason" });
  }
  return trimmed;
}
