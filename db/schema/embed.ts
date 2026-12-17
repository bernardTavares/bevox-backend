/**
 * Schema of the embedded access: how a person signed in to a partner's product
 * reaches an organization's screens inside that product. UUIDv7 PKs (ADR-001);
 * every row belongs to an organization (`organization_id`, ADR-021) and to the
 * partner that organization is attached to.
 *
 *  - `partner_people`: the people a partner has sent to an organization, known
 *    by the partner's own identifier for them (`external_id`), with a name, an
 *    optional email, the role they act with and when they were first and last
 *    seen. One row per partner, organization and external identifier.
 *    `membership_id` is the person's membership in the organization
 *    (`memberships`, `team.ts`), always present: the grant makes sure of it.
 *  - `embed_grants`: the one-time access codes a partner requests for a person:
 *    the modules the access opens, how the code is delivered (`frame`, inside
 *    a page of the partner, or `direct`, with no host page), when it expires,
 *    and when and from which origin it was redeemed.
 *
 * No table holds a grant code in the clear (only its SHA-256), and none holds
 * customer text.
 */

import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import { partners } from "./partners.js";
import { memberships } from "./team.js";
import { organizations } from "./tenancy.js";
import { createdAt, organizationIdFk, userRoleEnum, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const partnerPeople = pgTable(
  "partner_people",
  {
    id: uuidv7PrimaryKey(),
    partnerId: uuidFk("partner_id")
      .notNull()
      .references(() => partners.id),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // The partner's own identifier for this person.
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    email: text("email"),
    role: userRoleEnum("role").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`now()`),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`now()`),
    // The membership of the person in the organization. A membership with a
    // partner's person cannot be deleted.
    membershipId: uuidFk("membership_id")
      .notNull()
      .references(() => memberships.id, {
        onDelete: "restrict",
      }),
  },
  (t) => ({
    // Also serves as the index of the partner FK.
    partnerOrgExternalUniq: uniqueIndex("partner_people_partner_org_external_uniq").on(
      t.partnerId,
      t.organizationId,
      t.externalId,
    ),
    orgIdx: index("partner_people_organization_idx").on(t.organizationId),
    // The index of the membership FK.
    membershipIdx: index("partner_people_membership_idx").on(t.membershipId),
  }),
);

export const embedGrants = pgTable(
  "embed_grants",
  {
    id: uuidv7PrimaryKey(),
    partnerId: uuidFk("partner_id")
      .notNull()
      .references(() => partners.id),
    organizationId: organizationIdFk()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    personId: uuidFk("person_id")
      .notNull()
      .references(() => partnerPeople.id, { onDelete: "cascade" }),
    modules: text("modules").array().notNull(),
    // frame | direct
    delivery: text("delivery").notNull().default("frame"),
    // SHA-256 of the code. Never the code itself.
    codeHash: text("code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true, mode: "date" }),
    // The origin the code was redeemed from; null for `direct`.
    redeemedOrigin: text("redeemed_origin"),
    createdAt: createdAt(),
  },
  (t) => ({
    deliveryCk: check("embed_grants_delivery_check", sql`${t.delivery} IN ('frame','direct')`),
    codeHashUniq: uniqueIndex("embed_grants_code_hash_uniq").on(t.codeHash),
    partnerIdx: index("embed_grants_partner_idx").on(t.partnerId),
    orgIdx: index("embed_grants_organization_idx").on(t.organizationId),
    personIdx: index("embed_grants_person_idx").on(t.personId),
  }),
);

export type PartnerPerson = typeof partnerPeople.$inferSelect;
export type NewPartnerPerson = typeof partnerPeople.$inferInsert;
export type EmbedGrant = typeof embedGrants.$inferSelect;
export type NewEmbedGrant = typeof embedGrants.$inferInsert;
