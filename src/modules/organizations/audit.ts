/**
 * The organization's audit trail: an `audit_events` row with `entity_type`
 * `organization` and `entity_id` the organization, written in the caller's
 * transaction. How each author is recorded is the shared audit author's rule
 * (`src/shared/audit-trail.ts`):
 *
 * | Author  | actor_type | actor_id         | added to after_json   |
 * |---------|------------|------------------|-----------------------|
 * | partner | partner    | the partner's id | `credential_prefix`   |
 * | user    | user       | the user's id    | nothing               |
 * | staff   | user (*)   | null             | `actor_staff_id`      |
 * | cli     | system     | null             | `via: "cli"`          |
 *
 * (*) with the action prefixed by `staff.`, as staff actions already are
 * here (`staff-ops/actions.repository.ts`).
 *
 * The author's data is added to `after_json` next to the fields after the
 * change, the same place staff actions keep `actor_staff_id`. Only a key's
 * prefix is ever recorded: never a key, a token or a secret.
 */

import { toAuditRow, writeAuditEvent, type AuditEventInput } from "@/shared/audit-trail.js";

import type { OrganizationAuthor } from "./policy.js";
import type { OrganizationDbOrTx } from "./repository.js";

type Json = Record<string, unknown>;

export interface OrganizationAuditEvent {
  organizationId: string;
  /** The action without the `staff.` prefix, such as `organization.updated`. */
  action: string;
  reason?: string | null;
  before?: Json | null;
  after?: Json | null;
}

export interface OrganizationAuditRow {
  organization_id: string;
  entity_type: "organization";
  entity_id: string;
  action: string;
  actor_type: "user" | "system" | "partner";
  actor_id: string | null;
  reason_text: string | null;
  before_json: Json | null;
  after_json: Json | null;
}

/** The shared event of an organization's own change. */
function organizationEvent(event: OrganizationAuditEvent): AuditEventInput {
  return {
    organizationId: event.organizationId,
    entityType: "organization",
    entityId: event.organizationId,
    action: event.action,
    reason: event.reason,
    before: event.before,
    after: event.after,
  };
}

/** Pure: the audit row of this event by this author. */
export function toOrganizationAuditRow(
  event: OrganizationAuditEvent,
  author: OrganizationAuthor,
): OrganizationAuditRow {
  const row = toAuditRow(organizationEvent(event), author);
  return { ...row, entity_type: "organization", entity_id: event.organizationId };
}

/** Writes the event in the given transaction (or database handle). */
export async function writeOrganizationAudit(
  db: OrganizationDbOrTx,
  event: OrganizationAuditEvent,
  author: OrganizationAuthor,
): Promise<void> {
  await writeAuditEvent(db, organizationEvent(event), author);
}

/**
 * Pure: the fields of `patch` whose value differs from `current`, before and
 * after. Fields left out of the patch (undefined) are not compared.
 */
export function changedFields(
  current: Json,
  patch: Json,
): { before: Json; after: Json; changed: boolean } {
  const before: Json = {};
  const after: Json = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const was = current[key] === undefined ? null : current[key];
    if (was === value) continue;
    before[key] = was;
    after[key] = value;
  }
  return { before, after, changed: Object.keys(after).length > 0 };
}
