/**
 * The organization's audit trail: one place that turns an author into an
 * `audit_events` row with `entity_type` `organization` and `entity_id` the
 * organization, written in the caller's transaction.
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

import { sql } from "drizzle-orm";

import { uuidv7 } from "@/shared/uuid.js";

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

function actorOf(author: OrganizationAuthor): {
  actor_type: OrganizationAuditRow["actor_type"];
  actor_id: string | null;
  actionPrefix: string;
  data: Json;
} {
  switch (author.kind) {
    case "partner":
      return {
        actor_type: "partner",
        actor_id: author.partnerId,
        actionPrefix: "",
        data: { credential_prefix: author.credentialPrefix },
      };
    case "user":
      return { actor_type: "user", actor_id: author.userId, actionPrefix: "", data: {} };
    case "staff":
      return {
        actor_type: "user",
        actor_id: null,
        actionPrefix: "staff.",
        data: { actor_staff_id: author.staffId },
      };
    case "cli":
      return { actor_type: "system", actor_id: null, actionPrefix: "", data: { via: "cli" } };
  }
}

/** Pure: the audit row of this event by this author. */
export function toOrganizationAuditRow(
  event: OrganizationAuditEvent,
  author: OrganizationAuthor,
): OrganizationAuditRow {
  const actor = actorOf(author);
  const after =
    event.after || Object.keys(actor.data).length > 0 ? { ...event.after, ...actor.data } : null;
  return {
    organization_id: event.organizationId,
    entity_type: "organization",
    entity_id: event.organizationId,
    action: `${actor.actionPrefix}${event.action}`,
    actor_type: actor.actor_type,
    actor_id: actor.actor_id,
    reason_text: event.reason ?? null,
    before_json: event.before ?? null,
    after_json: after,
  };
}

/** Writes the event in the given transaction (or database handle). */
export async function writeOrganizationAudit(
  db: OrganizationDbOrTx,
  event: OrganizationAuditEvent,
  author: OrganizationAuthor,
): Promise<void> {
  const row = toOrganizationAuditRow(event, author);
  const json = (value: Json | null) => (value === null ? null : JSON.stringify(value));
  await db.execute(
    sql`INSERT INTO audit_events
          (id, organization_id, entity_type, entity_id, action, actor_type,
           actor_id, reason_text, before_json, after_json)
        VALUES (${uuidv7()}, ${row.organization_id}, ${row.entity_type}, ${row.entity_id},
                ${row.action}, ${row.actor_type}, ${row.actor_id}, ${row.reason_text},
                ${json(row.before_json)}::jsonb, ${json(row.after_json)}::jsonb)`,
  );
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
