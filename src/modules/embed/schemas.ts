/**
 * Wire formats of the embedded access.
 *
 *  - `embedGrantRequestSchema`: the body a partner's server sends to
 *    POST /api/v1/partner/embed-grants, strict (an unknown key is refused).
 *  - `toPartnerEmbedGrant`: the answer, built by a function that ends in a
 *    parse, so only the declared keys leave and a value of the wrong shape
 *    is a server fault rather than invalid input.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components.schemas.PartnerEmbedGrantRequest and PartnerEmbedGrant);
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
