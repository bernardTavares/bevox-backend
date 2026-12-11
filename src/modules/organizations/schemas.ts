/**
 * Zod schemas — organizations module (PRD §10.1). Tenant = organization_id
 * (ADR-021). Validation on ALL inputs.
 */

import { z } from "zod";

import { isCurrencyCode, isLocaleTag, isTimeZone } from "@/shared/locale-data.js";

export const organizationIdParamSchema = z.object({
  organization_id: z.string().uuid(),
});

// One definition per field, shared by the creation and the edit.
const nameField = z.string().min(1).max(200);
const legalNameField = z.string().max(200);
const nicheField = z.string().min(1).max(120);
const timezoneField = z
  .string()
  .min(1)
  .max(64)
  .refine(isTimeZone, { message: "must be an IANA time zone, such as America/Sao_Paulo" });
const currencyField = z
  .string()
  .refine(isCurrencyCode, { message: "must be an ISO 4217 currency code, such as BRL" });
const localeField = z
  .string()
  .min(2)
  .max(12)
  .refine(isLocaleTag, { message: "must be a locale tag, such as pt-BR" });

export const organizationPatchSchema = z
  .object({
    name: nameField.optional(),
    business_name: nameField.optional(),
    legal_name: legalNameField.optional(),
    niche: nicheField.optional(),
    timezone: timezoneField.optional(),
    currency: currencyField.optional(),
    locale: localeField.optional(),
  })
  .strict();

const notBlank = (s: string) => s.trim().length > 0;

/**
 * The creation of an organization (`createOrganization`). Every field the
 * table needs is required: nothing has a hidden default. The business name
 * takes the name when it is not given; the partner's identifier is trimmed.
 */
export const organizationCreateSchema = z
  .object({
    name: nameField.refine(notBlank, { message: "must not be blank" }),
    niche: nicheField.refine(notBlank, { message: "must not be blank" }),
    timezone: timezoneField,
    currency: currencyField,
    locale: localeField,
    businessName: nameField.refine(notBlank, { message: "must not be blank" }).optional(),
    legalName: legalNameField.optional(),
    partnerId: z.string().uuid().optional(),
    externalId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const settingsPatchSchema = z
  .object({
    default_reply_tone: z.string().max(120).nullable().optional(),
    default_language: z.string().max(12).nullable().optional(),
    allow_same_day_booking: z.boolean().optional(),
    default_booking_notice_minutes: z.number().int().nonnegative().nullable().optional(),
    default_cancel_notice_minutes: z.number().int().nonnegative().nullable().optional(),
    default_reschedule_notice_minutes: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

export const onboardingAdvanceSchema = z
  .object({
    stage: z.enum([
      "welcome",
      "business_profile",
      "professionals",
      "services",
      "schedule",
      "calendar_sync",
      "channels",
      "payments",
      "knowledge",
      "manual_assisted",
      "copilot_active",
    ]),
  })
  .strict();

export type OrganizationPatch = z.infer<typeof organizationPatchSchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
