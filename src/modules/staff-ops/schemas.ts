import { z } from "zod";

import { DASHBOARD_WINDOWS } from "./read.schemas.js";

/**
 * Zod schemas — staff-ops (B4, Módulo 17). Paginação clampa
 * page≥1 / perPage 1..100 (default 1/20).
 */

export const paginationSchema = z
  .object({ page: z.unknown().optional(), per_page: z.unknown().optional() })
  .transform(({ page, per_page }) => {
    const p = Number(page ?? 1);
    const pp = Number(per_page ?? 20);
    return {
      page: Math.max(Number.isFinite(p) ? Math.trunc(p) : 1, 1),
      perPage: Math.min(Math.max(Number.isFinite(pp) ? Math.trunc(pp) : 20, 1), 100),
    };
  });

/**
 * Envelope de listagem paginada — centraliza o cálculo de total_pages
 * (≥1) reutilizado pelos handlers de list (executions/windows/
 * dead-letters/audit-events). Shape/valores idênticos ao literal inline.
 */
export function paginated<T>(data: T[], page: number, perPage: number, total: number) {
  return {
    data,
    pagination: {
      page,
      per_page: perPage,
      total,
      total_pages: Math.max(1, Math.ceil(total / perPage)),
    },
  };
}

export const actionBodySchema = z
  // .trim() é proposital: o valor aparado é o que vai p/ o ledger/audit;
  // rejeita reason só-espaços (min(1) após trim).
  .object({ reason: z.string().trim().min(1) })
  .strict();

const uuidFilter = z.string().uuid().optional();
// ISO 8601 with a UTC offset or "Z".
const dateFilter = z.string().datetime({ offset: true }).optional();

/**
 * Every author the audit trail records (`audit_actor_type` in the database).
 * The build of `src` does not reach the schema, so the list is repeated here;
 * a test compares it with the schema's and with the contract's two enums, so a
 * new author cannot be recorded without being a filter too.
 */
export const AUDIT_ACTOR_TYPES = ["user", "ai", "system", "webhook", "partner"] as const;

export const auditQuerySchema = z.object({
  organization_id: uuidFilter,
  entity_type: z.string().max(80).optional(),
  entity_id: uuidFilter,
  actor_id: uuidFilter,
  actor_type: z.enum(AUDIT_ACTOR_TYPES).optional(),
  action: z.string().max(120).optional(),
  date_from: dateFilter,
  date_to: dateFilter,
});

export const auditExportQuerySchema = auditQuerySchema.extend({
  organization_id: z.string().uuid(),
  format: z.enum(["csv", "json"]).default("csv"),
});

export const listQuerySchema = z.object({
  organization_id: uuidFilter,
  status: z.string().max(40).optional(),
  conversation_key: z.string().max(300).optional(),
  date_from: dateFilter,
  date_to: dateFilter,
});

export const windowQuerySchema = z.object({
  organization_id: uuidFilter,
  window: z.enum(DASHBOARD_WINDOWS).default("24h"),
});

export const idParam = z.object({ id: z.string().uuid() });

export type ActionBody = z.infer<typeof actionBodySchema>;
