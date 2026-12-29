/**
 * Schema de tenancy — PRD §11 (Modelo de Dados §5).
 *
 * `organizations` é a unidade de isolamento de cliente Bevox (workspace
 * tenant; identificador canônico `organization_id` per ADR-021). Staff
 * Bevox NÃO é uma organization (ver `staff.ts`).
 */

import { sql } from "drizzle-orm";
import {
  boolean,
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

import { partners } from "./partners.js";
import {
  aiModeEnum,
  createdAt,
  onboardingStageEnum,
  organizationStatusEnum,
  updatedAt,
  uuidv7PrimaryKey,
} from "./_shared.js";

export const organizations = pgTable(
  "organizations",
  {
    id: uuidv7PrimaryKey(),
    name: text("name").notNull(),
    businessName: text("business_name").notNull(),
    legalName: text("legal_name"),
    niche: text("niche").notNull(),
    timezone: text("timezone").notNull(),
    currency: text("currency").notNull(),
    locale: text("locale").notNull(),
    onboardingStage: onboardingStageEnum("onboarding_stage").notNull().default("welcome"),
    aiMode: aiModeEnum("ai_mode").notNull().default("manual_assisted"),
    status: organizationStatusEnum("status").notNull().default("active"),
    // The integration partner this organization is reached through, if any.
    // `partners.ts` must not import this file.
    partnerId: uuid("partner_id").references(() => partners.id),
    // The organization's identifier in its partner's own system.
    externalId: text("external_id"),
    // Who changed `status` last (staff | partner | user | system); null while
    // nobody has. `user` and `system` are an organization disabled because its
    // only owner's account was deleted (migration 0044).
    statusChangedBy: text("status_changed_by"),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true, mode: "date" }),
    statusReason: text("status_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    statusChangedByCk: check(
      "organizations_status_changed_by_check",
      sql`${t.statusChangedBy} IN ('staff','partner','user','system')`,
    ),
    partnerIdx: index("organizations_partner_idx").on(t.partnerId),
    // A partner's identifier names at most one of its organizations.
    partnerExternalUniq: uniqueIndex("organizations_partner_external_uniq")
      .on(t.partnerId, t.externalId)
      .where(sql`partner_id IS NOT NULL AND external_id IS NOT NULL`),
  }),
);

export const organizationSettings = pgTable("organization_settings", {
  // 1:1 com organizations — organization_id é a própria PK e FK.
  organizationId: uuid("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  defaultReplyTone: text("default_reply_tone"),
  defaultLanguage: text("default_language"),
  allowSameDayBooking: boolean("allow_same_day_booking").notNull().default(true),
  defaultBookingNoticeMinutes: integer("default_booking_notice_minutes"),
  defaultCancelNoticeMinutes: integer("default_cancel_notice_minutes"),
  defaultRescheduleNoticeMinutes: integer("default_reschedule_notice_minutes"),
  reminderPolicyJson: jsonb("reminder_policy_json"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type OrganizationSettings = typeof organizationSettings.$inferSelect;
export type NewOrganizationSettings = typeof organizationSettings.$inferInsert;
