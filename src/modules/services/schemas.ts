/**
 * The wire formats of an organization's services.
 *
 * Bodies and the list's filter, checked before the service runs (a body with
 * an unknown key is a 400):
 *
 *  - `serviceCreateSchema`: a new service, its name (trimmed, 1 to 200
 *    characters) and its duration (1 to 1440 minutes), and its price when it
 *    has one, in cents (`price_cents`, 0 to 99999999).
 *  - `servicePatchSchema`: a change, `base_revision` and at least one field;
 *    `price_cents: null` takes the price away.
 *  - `serviceListQuerySchema`: the list's filter, `active` (`true` or
 *    `false`).
 *
 * Both bodies still take what callers from before the price in cents send:
 * `price_amount`, a decimal number of at most two places and never together
 * with `price_cents`; `currency`, which the service refuses when it is not
 * the organization's; `category`, `description`, `max_concurrent` and the two
 * `requires_*`. `priceCentsOf` reads the price of a checked body in cents,
 * whichever of the two fields carried it.
 *
 * Answers, built field by field by the `to*` functions, which end in a parse:
 * only the declared keys leave, and a value of the wrong shape is a server
 * fault. A service's price leaves as `price_cents`, read from the stored
 * decimal by its digits, and as `price_amount`, the older decimal text,
 * derived from those cents. A professional linked to a service leaves with
 * its id, its name and whether it is the primary one: never its e-mail or
 * phone.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Service*`); test/unit/openapi-services-contract.test.ts keeps the two in
 * step.
 */
import { z } from "zod";

import { errors } from "@/shared/errors.js";

import { amountToCents, centsToDecimalText, PRICE_CENTS_MAX, storedPriceCents } from "./policy.js";
import type { ServiceProfessionalRow, ServiceRow } from "./repository.js";

// ----- Bodies -----

/** What the integer columns of the table hold at most. */
const INTEGER_COLUMN_MAX = 2_147_483_647;

const nameField = z.string().trim().min(1).max(200);
const durationField = z.number().int().min(1).max(1440);
const priceCentsField = z.number().int().min(0).max(PRICE_CENTS_MAX);
const priceAmountField = z.number().min(0).max(999_999.99);
const currencyField = z.string().length(3);
const categoryField = z.string().max(120);
const descriptionField = z.string().max(4000);
const maxConcurrentField = z.number().int().min(1).max(INTEGER_COLUMN_MAX);

/** The two ways a body carries a price: never both, and the older one with two places at most. */
function checkPrice(
  body: { price_cents?: number | null; price_amount?: number | null },
  ctx: z.RefinementCtx,
): void {
  if (body.price_cents !== undefined && body.price_amount !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["price_amount"],
      message: "send price_cents or price_amount, never both",
    });
    return;
  }
  if (typeof body.price_amount === "number" && amountToCents(body.price_amount) === null) {
    ctx.addIssue({
      code: "custom",
      path: ["price_amount"],
      message: "must have at most two decimal places",
    });
  }
}

export const serviceCreateSchema = z
  .strictObject({
    name: nameField,
    duration_minutes: durationField,
    price_cents: priceCentsField.optional(),
    price_amount: priceAmountField.optional(),
    currency: currencyField.optional(),
    category: categoryField.optional(),
    description: descriptionField.optional(),
    max_concurrent: maxConcurrentField.optional(),
    requires_prepayment: z.boolean().optional(),
    requires_human_approval: z.boolean().optional(),
  })
  .superRefine(checkPrice);
export type ServiceCreateBody = z.output<typeof serviceCreateSchema>;

export const servicePatchSchema = z
  .strictObject({
    base_revision: z.number().int().min(1),
    name: nameField.optional(),
    duration_minutes: durationField.optional(),
    price_cents: priceCentsField.nullable().optional(),
    is_active: z.boolean().optional(),
    price_amount: priceAmountField.nullable().optional(),
    currency: currencyField.optional(),
    category: categoryField.nullable().optional(),
    description: descriptionField.nullable().optional(),
    max_concurrent: maxConcurrentField.optional(),
    requires_prepayment: z.boolean().optional(),
    requires_human_approval: z.boolean().optional(),
  })
  .superRefine((body, ctx) => {
    checkPrice(body, ctx);
    const sent = Object.values(body).filter((value) => value !== undefined).length;
    if (sent < 2) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "send at least one field besides base_revision",
      });
    }
  });
export type ServicePatchBody = z.output<typeof servicePatchSchema>;

/**
 * The price a checked body writes, in cents: undefined when the body names
 * none, null when it takes the price away.
 */
export function priceCentsOf(body: {
  price_cents?: number | null;
  price_amount?: number | null;
}): number | null | undefined {
  if (body.price_cents !== undefined) return body.price_cents;
  if (body.price_amount === undefined || body.price_amount === null) return body.price_amount;
  const cents = amountToCents(body.price_amount);
  // The body's check refuses such an amount: reaching here is a fault.
  if (cents === null) throw errors.internal("services: an amount the body's check let through");
  return cents;
}

/** The filter of the list: `active=true` keeps the active ones, `active=false` the inactive. */
export const serviceListQuerySchema = z.object({
  active: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type ServiceListFilters = z.output<typeof serviceListQuerySchema>;

// ----- Answers -----

export const ServiceSchema = z.strictObject({
  id: z.string(),
  organization_id: z.string(),
  name: z.string(),
  category: z.string().nullable(),
  description: z.string().nullable(),
  duration_minutes: z.number().int(),
  /** In cents of `currency`; null when the service has no price. */
  price_cents: z.number().int().min(0).nullable(),
  /** The same price as a decimal text, for callers from before the cents. */
  price_amount: z.string().nullable(),
  currency: z.string(),
  max_concurrent: z.number().int(),
  requires_prepayment: z.boolean(),
  requires_human_approval: z.boolean(),
  is_active: z.boolean(),
  revision: z.number().int(),
});
export type Service = z.infer<typeof ServiceSchema>;

export const ServiceListSchema = z.strictObject({
  /** The organization's: the one a new service's price is in. */
  currency: z.string(),
  items: z.array(ServiceSchema),
});
export type ServiceList = z.infer<typeof ServiceListSchema>;

export const ServiceDeactivatedSchema = z.strictObject({ ok: z.literal(true) });
export type ServiceDeactivated = z.infer<typeof ServiceDeactivatedSchema>;

export const ServiceProfessionalSchema = z.strictObject({
  professional_id: z.string(),
  name: z.string(),
  is_primary: z.boolean(),
});

export const ServiceProfessionalListSchema = z.strictObject({
  items: z.array(ServiceProfessionalSchema),
});
export type ServiceProfessionalList = z.infer<typeof ServiceProfessionalListSchema>;

// ----- Builders -----

/** What the list is built from (`service.ts`). */
export interface ServiceListView {
  /** The organization's currency. */
  currency: string;
  services: ServiceRow[];
}

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`services: unexpected ${what} shape`);
  return result.data;
}

function serviceFields(row: ServiceRow): Service {
  const cents = storedPriceCents(row.price_amount);
  return {
    id: row.id,
    organization_id: row.organization_id,
    name: row.name,
    category: row.category,
    description: row.description,
    duration_minutes: row.duration_minutes,
    price_cents: cents,
    price_amount: cents === null ? null : centsToDecimalText(cents),
    currency: row.currency,
    max_concurrent: row.max_concurrent,
    requires_prepayment: row.requires_prepayment,
    requires_human_approval: row.requires_human_approval,
    is_active: row.is_active,
    revision: row.revision,
  };
}

export function toService(row: ServiceRow): Service {
  return parseOrFault(ServiceSchema, serviceFields(row), "service");
}

export function toServiceList(view: ServiceListView): ServiceList {
  return parseOrFault(
    ServiceListSchema,
    { currency: view.currency, items: view.services.map(serviceFields) },
    "service list",
  );
}

export function toServiceDeactivated(): ServiceDeactivated {
  return parseOrFault(ServiceDeactivatedSchema, { ok: true }, "deactivation");
}

export function toServiceProfessionalList(
  rows: readonly ServiceProfessionalRow[],
): ServiceProfessionalList {
  return parseOrFault(
    ServiceProfessionalListSchema,
    {
      items: rows.map((row) => ({
        professional_id: row.professional_id,
        name: row.name,
        is_primary: row.is_primary,
      })),
    },
    "service professional list",
  );
}
