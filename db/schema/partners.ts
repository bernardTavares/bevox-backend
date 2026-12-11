/**
 * Schema of the integration partners: the companies whose own product embeds
 * Bevox screens for the organizations they serve. UUIDv7 PKs (ADR-001). None
 * of these tables points at an organization; an organization points at its
 * partner (`organizations.partner_id`, in `tenancy.ts`).
 *
 *  - `partners`: one row per partner, with the public identifier the
 *    application issues (`ptn_` followed by 20 characters), a display name,
 *    whether the partner is `active` or `disabled`, and how many organizations
 *    it may create with its key.
 *  - `partner_credentials`: the partner's API keys. A key is found by its
 *    public prefix; the row keeps only the SHA-256 of the whole key, plus an
 *    optional label, the last time it was used and when it was revoked.
 *  - `partner_origins`: the web origins (scheme, host and port, no path) from
 *    which the partner's pages may open an embedded screen.
 *  - `partner_changes`: the history of what was done to a partner: who, when,
 *    why, and the fields before and after. It never holds a key, only a key's
 *    prefix and label.
 *
 * No table holds a partner key in the clear (only its SHA-256), and none holds
 * customer text.
 *
 * This file must not import `tenancy.ts`: `tenancy.ts` imports it.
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
} from "drizzle-orm/pg-core";

import { staffAccounts } from "./staff.js";
import { createdAt, updatedAt, uuidFk, uuidv7PrimaryKey } from "./_shared.js";

export const partners = pgTable(
  "partners",
  {
    id: uuidv7PrimaryKey(),
    // Issued by the application: `ptn_` followed by 20 characters.
    publicId: text("public_id").notNull(),
    name: text("name").notNull(),
    // active | disabled
    status: text("status").notNull().default("active"),
    // How many organizations the partner may create with its key.
    maxOrganizations: integer("max_organizations").notNull().default(50),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    statusCk: check("partners_status_check", sql`${t.status} IN ('active','disabled')`),
    maxOrganizationsCk: check("partners_max_organizations_check", sql`${t.maxOrganizations} >= 0`),
    publicIdUniq: uniqueIndex("partners_public_id_uniq").on(t.publicId),
  }),
);

export const partnerCredentials = pgTable(
  "partner_credentials",
  {
    id: uuidv7PrimaryKey(),
    partnerId: uuidFk("partner_id")
      .notNull()
      .references(() => partners.id),
    // The public part of the key, used to find this row.
    keyPrefix: text("key_prefix").notNull(),
    // SHA-256 of the whole key. Never the key itself.
    keyHash: text("key_hash").notNull(),
    label: text("label"),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    keyPrefixUniq: uniqueIndex("partner_credentials_key_prefix_uniq").on(t.keyPrefix),
    partnerIdx: index("partner_credentials_partner_idx").on(t.partnerId),
  }),
);

export const partnerOrigins = pgTable(
  "partner_origins",
  {
    id: uuidv7PrimaryKey(),
    partnerId: uuidFk("partner_id")
      .notNull()
      .references(() => partners.id),
    // Scheme, host and port, without a path.
    origin: text("origin").notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    // Also serves as the index of the partner FK.
    partnerOriginUniq: uniqueIndex("partner_origins_partner_origin_uniq").on(t.partnerId, t.origin),
  }),
);

/**
 * The history of what was done to a partner: who, when, why, and the partner's
 * fields before and after. This table never holds a key, only a key's prefix
 * and label.
 */
export const partnerChanges = pgTable(
  "partner_changes",
  {
    id: uuidv7PrimaryKey(),
    partnerId: uuidFk("partner_id")
      .notNull()
      .references(() => partners.id),
    // created | renamed | limit_changed | disabled | enabled | key_issued |
    // key_revoked | origin_added | origin_removed | organization_linked |
    // organization_unlinked
    action: text("action").notNull(),
    // staff | cli
    actorType: text("actor_type").notNull(),
    // The staff account, when `actor_type` is `staff`.
    actorStaffId: uuidFk("actor_staff_id").references(() => staffAccounts.id),
    reason: text("reason"),
    // Never a key: at most its prefix and label.
    beforeJson: jsonb("before_json"),
    afterJson: jsonb("after_json"),
    createdAt: createdAt(),
  },
  (t) => ({
    actionCk: check(
      "partner_changes_action_check",
      sql`${t.action} IN ('created','renamed','limit_changed','disabled','enabled','key_issued','key_revoked','origin_added','origin_removed','organization_linked','organization_unlinked')`,
    ),
    actorTypeCk: check("partner_changes_actor_type_check", sql`${t.actorType} IN ('staff','cli')`),
    partnerCreatedIdx: index("partner_changes_partner_created_idx").on(t.partnerId, t.createdAt),
  }),
);

export type Partner = typeof partners.$inferSelect;
export type NewPartner = typeof partners.$inferInsert;
export type PartnerCredential = typeof partnerCredentials.$inferSelect;
export type NewPartnerCredential = typeof partnerCredentials.$inferInsert;
export type PartnerOrigin = typeof partnerOrigins.$inferSelect;
export type NewPartnerOrigin = typeof partnerOrigins.$inferInsert;
export type PartnerChange = typeof partnerChanges.$inferSelect;
export type NewPartnerChange = typeof partnerChanges.$inferInsert;
