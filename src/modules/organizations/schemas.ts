/**
 * Zod schemas — organizations module (PRD §10.1). Tenant = organization_id
 * (ADR-021). Validation on ALL inputs.
 */

import { z } from "zod";

import { organizationOwnerSchema } from "@/modules/team/invitation-schemas.js";
import { errors } from "@/shared/errors.js";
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
 * The fields of a creation, one definition for every way in (the creation
 * below and the partner's own body, `modules/partners/organizations.schemas.ts`).
 */
export const organizationCreateFields = {
  name: nameField.refine(notBlank, { message: "must not be blank" }),
  niche: nicheField.refine(notBlank, { message: "must not be blank" }),
  timezone: timezoneField,
  currency: currencyField,
  locale: localeField,
  businessName: nameField.refine(notBlank, { message: "must not be blank" }),
  legalName: legalNameField,
  // The partner's own identifier for the organization.
  externalId: z.string().trim().min(1).max(200),
  // The person invited as the organization's owner once it is created.
  owner: organizationOwnerSchema,
};

/**
 * The creation of an organization (`createOrganization`). Every field the
 * table needs is required: nothing has a hidden default. The business name
 * takes the name when it is not given; the partner's identifier is trimmed.
 * The optional owner (a name and an e-mail) is invited once the organization
 * is created.
 */
export const organizationCreateSchema = z
  .object({
    name: organizationCreateFields.name,
    niche: organizationCreateFields.niche,
    timezone: organizationCreateFields.timezone,
    currency: organizationCreateFields.currency,
    locale: organizationCreateFields.locale,
    businessName: organizationCreateFields.businessName.optional(),
    legalName: organizationCreateFields.legalName.optional(),
    partnerId: z.string().uuid().optional(),
    externalId: organizationCreateFields.externalId.optional(),
    owner: organizationCreateFields.owner.optional(),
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

/**
 * The organization as its own routes answer it (`GET` and `PATCH
 * /api/v1/organizations/{organization_id}`), to every caller: the shape it had
 * before partners. The partner's fields (`partner_id`, `external_id`) and the
 * status change's author, time and reason are not in it: a reason written by
 * staff is not for the organization's users. The partner reads them on its
 * own routes.
 */
export const organizationViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  business_name: z.string(),
  legal_name: z.string().nullable(),
  niche: z.string(),
  timezone: z.string(),
  currency: z.string(),
  locale: z.string(),
  onboarding_stage: z.string(),
  ai_mode: z.string(),
  status: z.string(),
});
export type OrganizationView = z.infer<typeof organizationViewSchema>;

/** Only the declared fields leave; anything else in the row is dropped. */
export function toOrganizationView(row: OrganizationView): OrganizationView {
  const result = organizationViewSchema.safeParse({
    id: row.id,
    name: row.name,
    business_name: row.business_name,
    legal_name: row.legal_name,
    niche: row.niche,
    timezone: row.timezone,
    currency: row.currency,
    locale: row.locale,
    onboarding_stage: row.onboarding_stage,
    ai_mode: row.ai_mode,
    status: row.status,
  });
  if (!result.success) throw errors.internal("organizations: unexpected organization shape");
  return result.data;
}
