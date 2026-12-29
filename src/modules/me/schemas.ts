/**
 * Wire formats of the login's own routes (`/api/v1/me`,
 * `/api/v1/me/organizations`).
 *
 *  - `MePersonSchema`: the person of the login, `{ id, name, email,
 *    language }`; `email` is null for a person without one (an older case:
 *    who signs up here always has one), `language` is null until the person
 *    chooses.
 *  - `MeMembershipSchema`: one membership the login sees: its id, status,
 *    effective role, profile and business function, its organization (id,
 *    name and status: `active`, `suspended` or `disabled`), and its effective
 *    access in the shape of `team/me` (`TeamAccess`), or null when the
 *    membership is not active.
 *  - `MeSchema`: the person, its memberships, and `can_create_organization`,
 *    whether creating its own organization would be accepted now.
 *  - `MeLanguageUpdateSchema`: the strict body of `PATCH /api/v1/me`, a
 *    language tag checked as an organization's locale is, or null to clear
 *    it. The answer is the person (`MePersonSchema`).
 *
 *  - `MeOrganizationCreateSchema`: the strict body of `POST
 *    /api/v1/me/organizations`: the name, the time zone, the currency and the
 *    locale, all required and checked as in every creation; the niche is not
 *    asked (`NICHE_TO_BE_DEFINED`).
 *  - `MeOrganizationCreatedSchema`: its answer, the organization as `GET
 *    /api/v1/organizations/{organization_id}` answers it, and the id of the
 *    owner's membership.
 *
 *  - `MeDeletionRequestSchema`: the strict body of `POST
 *    /api/v1/me/deletion`: `confirm_organization_ids`, the organizations the
 *    person was told would be disabled, at most `ME_DELETION_MAX_CONFIRMED`
 *    UUIDs; empty when none is to be disabled.
 *  - `MeDeletionPreviewSchema`: what the deletion would do (`GET
 *    /api/v1/me/deletion`): where it stands (`none`, `pending`, `deleted`),
 *    one `MeDeletionOrganizationSchema` per organization the person is active
 *    in (its id and name, the membership, the effect, and how many other
 *    people are active there), and how many pending invitations would be
 *    cancelled. Ids, codes, counts and the organization's name: never the
 *    name of another person.
 *  - `MeDeletionResultSchema`: the answer of the request, `deleted` or
 *    `pending`.
 *
 * The `to*` functions end in a parse: only the declared keys leave, and a
 * shape that does not pass is a server fault. The same shapes are the `Me*` components
 * of openapi/bevox-backend-v1.yaml; test/unit/openapi-me-contract.test.ts
 * keeps the two in step.
 */
import { z } from "zod";

import {
  organizationCreateFields,
  organizationViewSchema,
  toOrganizationView,
} from "@/modules/organizations/schemas.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";
import {
  TEAM_MEMBER_STATUSES,
  TeamAccessSchema,
  TeamProfileRefSchema,
  toTeamAccess,
} from "@/modules/team/schemas.js";
import { errors } from "@/shared/errors.js";
import { ORGANIZATION_ROLES } from "@/shared/organization-roles.js";

import type { MeDeletionPreviewView, MeOrganizationCreatedView, MeView } from "./service.js";

/** The statuses of an organization a login sees (a deleted one is never shown). */
export const ME_ORGANIZATION_STATUSES = ["active", "suspended", "disabled"] as const;

export const MePersonSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  /** The language the person chose for the screens; null until they choose. */
  language: z.string().nullable(),
});
export type MePerson = z.infer<typeof MePersonSchema>;

export const MeMembershipSchema = z.strictObject({
  membership_id: z.string(),
  status: z.enum(TEAM_MEMBER_STATUSES),
  /** The membership's effective role. */
  role: z.enum(ORGANIZATION_ROLES),
  profile: TeamProfileRefSchema,
  business_function: z.string().nullable(),
  organization: z.strictObject({
    id: z.string(),
    name: z.string(),
    status: z.enum(ME_ORGANIZATION_STATUSES),
  }),
  /** The effective access; null when the membership is not active. */
  access: TeamAccessSchema.nullable(),
});
export type MeMembership = z.infer<typeof MeMembershipSchema>;

export const MeSchema = z.strictObject({
  person: MePersonSchema,
  memberships: z.array(MeMembershipSchema),
  can_create_organization: z.boolean(),
});
export type Me = z.infer<typeof MeSchema>;

export const MeLanguageUpdateSchema = z.strictObject({
  language: organizationCreateFields.locale.nullable(),
});
export type MeLanguageUpdate = z.infer<typeof MeLanguageUpdateSchema>;

export const MeOrganizationCreateSchema = z.strictObject({
  name: organizationCreateFields.name,
  timezone: organizationCreateFields.timezone,
  currency: organizationCreateFields.currency,
  locale: organizationCreateFields.locale,
});
export type MeOrganizationCreate = z.infer<typeof MeOrganizationCreateSchema>;

export const MeOrganizationCreatedSchema = z.strictObject({
  organization: organizationViewSchema,
  /** The active membership of the login's person, as the owner. */
  membership_id: z.string(),
});
export type MeOrganizationCreated = z.infer<typeof MeOrganizationCreatedSchema>;

/** Where the deletion of the login's account stands; `none` while it was not asked. */
export const ME_DELETION_STATES = ["none", "pending", "deleted"] as const;

/** What the deletion does to an organization the person is active in. */
export const ME_DELETION_EFFECTS = ["organization_disabled", "membership_ends"] as const;

/** The most organizations a request may confirm. */
export const ME_DELETION_MAX_CONFIRMED = 50;

export const MeDeletionOrganizationSchema = z.strictObject({
  organization: z.strictObject({ id: z.string(), name: z.string() }),
  /** The person's own membership there. */
  membership_id: z.string(),
  effect: z.enum(ME_DELETION_EFFECTS),
  /** The organization's other active people. */
  other_active_members: z.number().int().min(0),
});
export type MeDeletionOrganization = z.infer<typeof MeDeletionOrganizationSchema>;

export const MeDeletionPreviewSchema = z.strictObject({
  state: z.enum(ME_DELETION_STATES),
  organizations: z.array(MeDeletionOrganizationSchema),
  /** The invitations the person has not accepted, which the deletion cancels. */
  pending_invitations: z.number().int().min(0),
});
export type MeDeletionPreview = z.infer<typeof MeDeletionPreviewSchema>;

export const MeDeletionRequestSchema = z.strictObject({
  confirm_organization_ids: z.array(z.string().uuid()).max(ME_DELETION_MAX_CONFIRMED),
});
export type MeDeletionRequest = z.infer<typeof MeDeletionRequestSchema>;

export const MeDeletionResultSchema = z.strictObject({
  state: z.enum(["deleted", "pending"]),
});
export type MeDeletionResult = z.infer<typeof MeDeletionResultSchema>;

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`me: unexpected ${what} shape`);
  return result.data;
}

/** The declared keys of the person, before the parse. */
function personFields(person: LoginPersonRow): MePerson {
  return { id: person.id, name: person.name, email: person.email, language: person.language };
}

export function toMePerson(person: LoginPersonRow): MePerson {
  return parseOrFault(MePersonSchema, personFields(person), "person");
}

export function toMe(view: MeView): Me {
  return parseOrFault(
    MeSchema,
    {
      person: personFields(view.person),
      memberships: view.memberships.map(({ membership, access }) => ({
        membership_id: membership.membership_id,
        status: membership.status,
        role: membership.role,
        profile: {
          id: membership.profile.id,
          key: membership.profile.key,
          name: membership.profile.name,
        },
        business_function: membership.business_function,
        organization: {
          id: membership.organization_id,
          name: membership.organization_name,
          status: membership.organization_status,
        },
        access: access === null ? null : toTeamAccess(access),
      })),
      can_create_organization: view.canCreateOrganization,
    },
    "me",
  );
}

export function toMeOrganizationCreated(view: MeOrganizationCreatedView): MeOrganizationCreated {
  return parseOrFault(
    MeOrganizationCreatedSchema,
    { organization: toOrganizationView(view.organization), membership_id: view.membershipId },
    "organization created",
  );
}

export function toMeDeletionPreview(view: MeDeletionPreviewView): MeDeletionPreview {
  return parseOrFault(
    MeDeletionPreviewSchema,
    {
      state: view.state,
      organizations: view.organizations.map((entry) => ({
        organization: { id: entry.organization.id, name: entry.organization.name },
        membership_id: entry.membership_id,
        effect: entry.effect,
        other_active_members: entry.other_active_members,
      })),
      pending_invitations: view.pendingInvitations,
    },
    "deletion preview",
  );
}

export function toMeDeletionResult(result: { state: unknown }): MeDeletionResult {
  return parseOrFault(MeDeletionResultSchema, { state: result.state }, "deletion result");
}
