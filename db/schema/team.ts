/**
 * Schema of an organization's team: the people of the platform, what each
 * one is in an organization, and what they see there. UUIDv7 PKs (ADR-001).
 *
 *  - `people`: one row per human on the platform, whatever the organizations
 *    they are in: a name (1 to 200 characters), an optional e-mail and phone,
 *    the identity provider's id of their login (`clerk_user_id`, ADR-013)
 *    once they have one, and the language they chose (`language`, null until
 *    they choose). No organization. One person per e-mail on the
 *    platform, ignoring case (`people_email_uniq`, on `lower(email)`), and one
 *    per login (`people_clerk_user_id_uniq`); both are partial unique indexes
 *    that leave the rows without one free. A person whose account was deleted
 *    (migration 0044) keeps its row while a membership points at it:
 *    `deleted_at` says when, `deletion_origin` who asked (`self`, `provider`,
 *    `operator`) and `provider_deleted_at` when the identity provider
 *    confirmed its login is gone. Its name is then a reserved value and its
 *    e-mail, phone and language are null; `clerk_user_id` stays for a time, so
 *    that the login can neither be linked nor made a person again.
 *  - `access_profiles`: a role (`user_role`), the modules a person sees and,
 *    per module, the parts hidden from them. `modules` is a list of
 *    `{ "module": string, "hidden": string[] }`, checked by the application
 *    against the module catalog (`src/shared/module-catalog.ts`); the
 *    database only checks that it is a list. A profile is either of the
 *    platform (`organization_id` null), with a stable `key` unique on the
 *    platform (`access_profiles_key_uniq`), or of one organization, with no
 *    key and a name unique in the organization, ignoring case
 *    (`access_profiles_org_name_uniq`, on `lower(name)`). The name has 1 to
 *    80 characters. `revision` starts at 1 and goes up by one on every write,
 *    the concurrency token, as `faq_items.revision`.
 *  - `memberships`: a person in one organization, with the profile they
 *    follow and their own `adjustments` over it: an object of
 *    `{ "role"?, "add_modules"?, "remove_modules"?, "hide"?, "show"? }`,
 *    checked by the application (`src/modules/team/access.ts`); the database
 *    only checks that it is an object, empty by default. `role` is the
 *    effective role, stored so that a guard reads one column; the
 *    application computes it again on every write. A membership's profile is
 *    a platform profile or one of its own organization: the application
 *    checks it. `business_function` is what the person does there, in free
 *    text (1 to 80 characters), when it is said. `status` is `invited` until
 *    the person is `active`, or `disabled`; `status_changed_*` say who changed
 *    it last and when, with the author convention of the FAQ (`user`,
 *    `partner`, `partner_person`, `staff`, `system`; the id has no foreign
 *    key, because it points at different tables by type, and at none for
 *    `system`). A person has at most one membership per organization
 *    (`memberships_person_org_uniq`). The id is never generated here: a row
 *    brought from `users` keeps that row's id. `revision` starts at 1 and goes
 *    up by one on every write, the concurrency token, as
 *    `access_profiles.revision` (migration 0041).
 *  - `membership_invitations`: the invitations sent for `invited`
 *    memberships (see the table below).
 *
 * Elsewhere, two columns point at a membership: `partner_people.membership_id`
 * (the membership of the person a partner presents, always there; a
 * membership with one cannot be deleted) and `professionals.membership_id`
 * (the membership of a professional, back to null when the membership goes;
 * at most one professional per membership, `professionals_membership_uniq`).
 *
 * These tables replaced `users` (dropped by migration 0039): a login is the
 * person with its `clerk_user_id`, its place in an organization is its
 * membership there, and the id of that membership is the login's author id
 * (`src/modules/team/repository.ts`).
 *
 * Deleting: an organization takes its memberships with it, but not its own
 * profiles; a person or a profile with a membership cannot be deleted.
 */

import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { organizations } from "./tenancy.js";
import {
  createdAt,
  organizationIdFk,
  updatedAt,
  userRoleEnum,
  userStatusEnum,
  uuidFk,
  uuidv7PrimaryKey,
} from "./_shared.js";

export const people = pgTable(
  "people",
  {
    id: uuidv7PrimaryKey(),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    // The identity provider's id of the person's login (ADR-013), once there
    // is one.
    clerkUserId: text("clerk_user_id"),
    // The language the person chose for the screens, a language tag such as
    // `pt-BR` or `en`, checked by the application as an organization's
    // locale is; null while the person has not chosen (migration 0043).
    language: text("language"),
    // When the person's account was deleted; null for every other person
    // (migration 0044). The name, e-mail, phone and language were erased then.
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    // Who asked for the deletion: self | provider | operator.
    deletionOrigin: text("deletion_origin"),
    // When the identity provider confirmed the login is gone; null while that
    // is still to be done.
    providerDeletedAt: timestamp("provider_deleted_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    nameCk: check("people_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 200`),
    deletionOriginCk: check(
      "people_deletion_origin_check",
      sql`${t.deletionOrigin} IS NULL OR ${t.deletionOrigin} IN ('self','provider','operator')`,
    ),
    // The deleted accounts, the oldest first: what is still to be finished.
    deletedIdx: index("people_deleted_idx")
      .on(t.deletedAt)
      .where(sql`deleted_at IS NOT NULL`),
    // One person per e-mail on the platform, ignoring case.
    emailUniq: uniqueIndex("people_email_uniq")
      .on(sql`lower(${t.email})`)
      .where(sql`email IS NOT NULL`),
    // One person per login.
    clerkUserIdUniq: uniqueIndex("people_clerk_user_id_uniq")
      .on(t.clerkUserId)
      .where(sql`clerk_user_id IS NOT NULL`),
  }),
);

export const accessProfiles = pgTable(
  "access_profiles",
  {
    id: uuidv7PrimaryKey(),
    // Null: a profile of the platform.
    organizationId: organizationIdFk().references(() => organizations.id, {
      onDelete: "restrict",
    }),
    // The stable key of a platform profile; an organization's profile has none.
    key: text("key"),
    name: text("name").notNull(),
    role: userRoleEnum("role").notNull(),
    // A list of { module, hidden }, checked by the application against the
    // module catalog.
    modules: jsonb("modules").notNull(),
    // Goes up by one on every write to the profile: the concurrency token.
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    // A platform profile has a key; an organization's profile has none.
    scopeCk: check(
      "access_profiles_scope_check",
      sql`(${t.organizationId} IS NULL) = (${t.key} IS NOT NULL)`,
    ),
    keyCk: check(
      "access_profiles_key_check",
      sql`${t.key} IS NULL OR char_length(${t.key}) BETWEEN 1 AND 80`,
    ),
    nameCk: check("access_profiles_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 80`),
    modulesCk: check("access_profiles_modules_check", sql`jsonb_typeof(${t.modules}) = 'array'`),
    revisionCk: check("access_profiles_revision_check", sql`${t.revision} >= 1`),
    // One platform profile per key.
    keyUniq: uniqueIndex("access_profiles_key_uniq")
      .on(t.key)
      .where(sql`key IS NOT NULL`),
    // One profile per name in an organization, ignoring case. Also serves as
    // the index of the organization FK.
    orgNameUniq: uniqueIndex("access_profiles_org_name_uniq")
      .on(t.organizationId, sql`lower(${t.name})`)
      .where(sql`organization_id IS NOT NULL`),
  }),
);

export const memberships = pgTable(
  "memberships",
  {
    // Never generated here: a membership brought from `users` keeps that
    // row's id.
    id: uuid("id").primaryKey(),
    personId: uuidFk("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "restrict" }),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    profileId: uuidFk("profile_id")
      .notNull()
      .references(() => accessProfiles.id, { onDelete: "restrict" }),
    // The membership's own changes over its profile, checked by the
    // application: { role?, add_modules?, remove_modules?, hide?, show? }
    adjustments: jsonb("adjustments")
      .notNull()
      .default(sql`'{}'::jsonb`),
    // The effective role, computed by the application on every write.
    role: userRoleEnum("role").notNull(),
    // What the person does in the organization, in free text.
    businessFunction: text("business_function"),
    status: userStatusEnum("status").notNull().default("invited"),
    // Who changed the status last, and when.
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true, mode: "date" }),
    // user | partner | partner_person | staff | system
    statusChangedByType: text("status_changed_by_type"),
    statusChangedById: uuidFk("status_changed_by_id"),
    // Goes up by one on every write to the membership: the concurrency token.
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    adjustmentsCk: check(
      "memberships_adjustments_check",
      sql`jsonb_typeof(${t.adjustments}) = 'object'`,
    ),
    businessFunctionCk: check(
      "memberships_business_function_check",
      sql`${t.businessFunction} IS NULL OR char_length(${t.businessFunction}) BETWEEN 1 AND 80`,
    ),
    statusChangedByCk: check(
      "memberships_status_changed_by_type_check",
      sql`${t.statusChangedByType} IS NULL OR ${t.statusChangedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    revisionCk: check("memberships_revision_check", sql`${t.revision} >= 1`),
    // One membership per person and organization. Also serves as the index
    // of the person FK.
    personOrgUniq: uniqueIndex("memberships_person_org_uniq").on(t.personId, t.organizationId),
    // The people of an organization in a status. Also serves as the index of
    // the organization FK.
    orgStatusIdx: index("memberships_org_status_idx").on(t.organizationId, t.status),
    // The index of the profile FK.
    profileIdx: index("memberships_profile_idx").on(t.profileId),
  }),
);

/**
 * `membership_invitations`: each invitation sent (or tried) for an `invited`
 * membership, through the identity provider (Clerk's application
 * invitations, ADR-013). One row per attempt: a resend adds a row.
 *
 *  - `status`: `sent` (Clerk took it; `clerk_invitation_id` is its id),
 *    `not_sent` (Clerk is not configured), `failed` (Clerk did not take it;
 *    `error_code` is a short code, never a message), `revoked` (cancelled or
 *    replaced by a resend), `accepted` (the membership became active when its
 *    person's login was linked).
 *  - `membership_id` has no foreign key on purpose: cancelling an invitation
 *    deletes its `invited` membership, and the row stays as the record of
 *    what was sent.
 *  - `invited_by_*`: who asked for it, with the author convention of the FAQ
 *    (`user`, `partner`, `partner_person`, `staff`, `system`; the id has no
 *    foreign key).
 *
 * No e-mail and no name here: the person is the membership's.
 */
export const membershipInvitations = pgTable(
  "membership_invitations",
  {
    id: uuidv7PrimaryKey(),
    membershipId: uuidFk("membership_id").notNull(),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // Clerk's id of the invitation, once Clerk took it.
    clerkInvitationId: text("clerk_invitation_id"),
    // sent | not_sent | revoked | accepted | failed
    status: text("status").notNull(),
    // A short code of what went wrong (timeout, http_5xx, rate_limited, ...).
    errorCode: text("error_code"),
    // user | partner | partner_person | staff | system
    invitedByType: text("invited_by_type").notNull(),
    invitedById: uuidFk("invited_by_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    statusCk: check(
      "membership_invitations_status_check",
      sql`${t.status} IN ('sent','not_sent','revoked','accepted','failed')`,
    ),
    errorCodeCk: check(
      "membership_invitations_error_code_check",
      sql`${t.errorCode} IS NULL OR char_length(${t.errorCode}) BETWEEN 1 AND 40`,
    ),
    invitedByCk: check(
      "membership_invitations_invited_by_type_check",
      sql`${t.invitedByType} IN ('user','partner','partner_person','staff','system')`,
    ),
    // The invitations of a membership, the latest first.
    membershipIdx: index("membership_invitations_membership_idx").on(t.membershipId, t.createdAt),
    // The index of the organization FK.
    orgIdx: index("membership_invitations_org_idx").on(t.organizationId),
  }),
);

export type Person = typeof people.$inferSelect;
export type NewPerson = typeof people.$inferInsert;
export type AccessProfile = typeof accessProfiles.$inferSelect;
export type NewAccessProfile = typeof accessProfiles.$inferInsert;
export type Membership = typeof memberships.$inferSelect;
export type NewMembership = typeof memberships.$inferInsert;
export type MembershipInvitation = typeof membershipInvitations.$inferSelect;
export type NewMembershipInvitation = typeof membershipInvitations.$inferInsert;
