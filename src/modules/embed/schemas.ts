/**
 * Wire formats of the embedded access.
 *
 *  - `embedGrantRequestSchema`: the body a partner's server sends to
 *    POST /api/v1/partner/embed-grants, strict (an unknown key is refused).
 *  - `toPartnerEmbedGrant`: the answer, built by a function that ends in a
 *    parse, so only the declared keys leave and a value of the wrong shape
 *    is a server fault rather than invalid input.
 *  - `embedRedeemRequestSchema`: the body Bevox's embed server sends to
 *    POST /api/v1/embed/grants/redeem, strict; `toEmbedAccess` its answer.
 *  - `toEmbedPartnerOrigins`: the answer of
 *    GET /api/v1/embed/partners/{public_id}/origins.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.PartnerEmbedGrantRequest, PartnerEmbedGrant,
 * EmbedGrantRedeemRequest, EmbedAccess and EmbedPartnerOrigins);
 * test/unit/embed-schemas.test.ts keeps the two in step at compile time.
 */
import { z } from "zod";

import { errors } from "@/shared/errors.js";

/** The roles a partner may give a person: the `user_role` enum. */
export const EMBED_ROLES = ["owner", "admin", "operator", "professional_viewer"] as const;
export type EmbedRole = (typeof EMBED_ROLES)[number];

/** `frame`: inside a page of the partner. `direct`: with no host page. */
export const EMBED_DELIVERIES = ["frame", "direct"] as const;
export type EmbedDelivery = (typeof EMBED_DELIVERIES)[number];

export const EMBED_MODULE_NAME = /^[a-z][a-z0-9-]{1,39}$/;
export const EMBED_MODULES_MAX = 20;

const TEXT_MAX = 200;
const EMAIL_MAX = 320;

export const embedPersonSchema = z.strictObject({
  // The partner's own identifier for the person.
  external_id: z.string().trim().min(1).max(TEXT_MAX),
  name: z.string().trim().min(1).max(TEXT_MAX),
  email: z.email().max(EMAIL_MAX).optional(),
  role: z.enum(EMBED_ROLES),
});

export const embedGrantRequestSchema = z.strictObject({
  organization_id: z.uuid(),
  person: embedPersonSchema,
  modules: z
    .array(z.string().regex(EMBED_MODULE_NAME, "module name must match ^[a-z][a-z0-9-]{1,39}$"))
    .min(1)
    .max(EMBED_MODULES_MAX)
    .refine((names) => new Set(names).size === names.length, "modules must not repeat"),
  delivery: z.enum(EMBED_DELIVERIES).default("frame"),
});
export type EmbedGrantRequest = z.infer<typeof embedGrantRequestSchema>;

// ----- Answer -----

export const PartnerEmbedGrantSchema = z.object({
  // The one-time code, in the clear: this answer is the only place it appears.
  code: z.string().min(1),
  // ISO 8601 in UTC.
  expires_at: z.iso.datetime(),
});
export type PartnerEmbedGrant = z.infer<typeof PartnerEmbedGrantSchema>;

export function toPartnerEmbedGrant(value: { code: string; expiresAt: Date }): PartnerEmbedGrant {
  const expires = value.expiresAt;
  const result = PartnerEmbedGrantSchema.safeParse({
    code: value.code,
    expires_at:
      expires instanceof Date && !Number.isNaN(expires.getTime()) ? expires.toISOString() : null,
  });
  // The error carries no value: the code must not reach a log.
  if (!result.success) throw errors.internal("embed: unexpected grant shape");
  return result.data;
}

// ----- Redeem (Bevox's embed server) -----

const CODE_MAX = 200;
const ORIGIN_MAX = 300;

export const embedRedeemRequestSchema = z.strictObject({
  // The one-time code, as the partner handed it over.
  code: z.string().min(1).max(CODE_MAX),
  // The origin of the page that hosts the frame; absent or null for `direct`.
  origin: z.string().max(ORIGIN_MAX).nullable().optional(),
});
export type EmbedRedeemRequest = z.infer<typeof embedRedeemRequestSchema>;

export const EmbedAccessSchema = z.object({
  // The access token, in the clear: this answer is the only place it appears.
  access_token: z.string().min(1),
  // ISO 8601 in UTC.
  expires_at: z.iso.datetime(),
  organization: z.object({ id: z.string(), name: z.string() }),
  person: z.object({
    id: z.string(),
    external_id: z.string(),
    name: z.string(),
    role: z.enum(EMBED_ROLES),
  }),
  partner: z.object({ id: z.string(), public_id: z.string() }),
  // The person's effective access: its stored access crossed with what the
  // partner asked. `person.role` is the effective role.
  modules: z.array(z.string()),
  // The hidden parts of those modules, by name (`faq.import`, ...): a part's
  // name says its module. Modules by name, parts in the catalog's order.
  hidden: z.array(z.string()),
});
export type EmbedAccess = z.infer<typeof EmbedAccessSchema>;

export interface EmbedAccessValue {
  token: string;
  expiresAt: Date;
  organization: { id: string; name: string };
  person: { id: string; external_id: string; name: string; role: EmbedRole };
  partner: { id: string; public_id: string };
  modules: readonly string[];
  hidden: readonly string[];
}

export function toEmbedAccess(value: EmbedAccessValue): EmbedAccess {
  const expires = value.expiresAt;
  const result = EmbedAccessSchema.safeParse({
    access_token: value.token,
    expires_at:
      expires instanceof Date && !Number.isNaN(expires.getTime()) ? expires.toISOString() : null,
    organization: { id: value.organization.id, name: value.organization.name },
    person: {
      id: value.person.id,
      external_id: value.person.external_id,
      name: value.person.name,
      role: value.person.role,
    },
    partner: { id: value.partner.id, public_id: value.partner.public_id },
    modules: [...value.modules],
    hidden: [...value.hidden],
  });
  // The error carries no value: the token must not reach a log.
  if (!result.success) throw errors.internal("embed: unexpected access shape");
  return result.data;
}

export const EmbedPartnerOriginsSchema = z.object({
  origins: z.array(z.string()),
});
export type EmbedPartnerOrigins = z.infer<typeof EmbedPartnerOriginsSchema>;

export function toEmbedPartnerOrigins(origins: readonly string[]): EmbedPartnerOrigins {
  const result = EmbedPartnerOriginsSchema.safeParse({ origins: [...origins] });
  if (!result.success) throw errors.internal("embed: unexpected origins shape");
  return result.data;
}
