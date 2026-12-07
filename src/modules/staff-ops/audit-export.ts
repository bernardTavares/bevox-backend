/**
 * Audit export (Module 17): the audit events of one organization as CSV.
 */
import type { StaffAuditEvent } from "./read.schemas.js";

/** One export never carries more than this; beyond it the caller narrows the filters. */
export const AUDIT_EXPORT_MAX_ROWS = 10_000;

export const AUDIT_EXPORT_COLUMNS = [
  "created_at",
  "organization_id",
  "organization_name",
  "entity_type",
  "entity_id",
  "action",
  "actor_type",
  "actor_id",
  "reason_text",
  "execution_id",
  "before_json",
  "after_json",
] as const satisfies ReadonlyArray<keyof StaffAuditEvent>;

/** A spreadsheet runs a cell that starts with one of these as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function auditEventsToCsv(events: StaffAuditEvent[]): string {
  const lines = [AUDIT_EXPORT_COLUMNS.join(",")];
  for (const event of events) {
    lines.push(AUDIT_EXPORT_COLUMNS.map((column) => csvCell(event[column])).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
