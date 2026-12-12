/**
 * The audit trail's author: one place that turns "who did it" into an
 * `audit_events` row, for any entity of an organization, written in the
 * caller's transaction.
 *
 * | Author         | actor_type | actor_id         | added to after_json   |
 * |----------------|------------|------------------|-----------------------|
 * | partner        | partner    | the partner's id | `credential_prefix`   |
 * | partner_person | partner    | the partner's id | `partner_person_id`   |
 * | user           | user       | the user's id    | nothing               |
 * | staff          | user (*)   | null             | `actor_staff_id`      |
 * | cli            | system     | null             | `via: "cli"`          |
 * | system         | system     | null             | nothing               |
 *
 * (*) with the action prefixed by `staff.`, as staff actions already are
 * (`staff-ops/actions.repository.ts`).
 *
 * The author's data is added to `after_json` next to the fields after the
 * change, and wins over a field of the same name; `after_json` is null only
 * when there is neither an `after` nor author data. Only a key's prefix is
 * ever recorded: never a key, a token or a secret.
 *
 * This file imports nothing from `src/modules/` or `src/plugins/`: the
 * authors are literal unions, and each module maps its own author type onto
 * them (`organizations/audit.ts`).
 */

import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

type Json = Record<string, unknown>;

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction: the event is written where the caller works. */
export type AuditDbOrTx = Db | Tx;

/** Who did something that the audit trail records, whatever the way in. */
export type AuditAuthor =
  | { kind: "staff"; staffId: string; role: "bevox_admin" | "bevox_support" | "bevox_observer" }
  | { kind: "partner"; partnerId: string; credentialPrefix: string }
  | { kind: "partner_person"; partnerId: string; personId: string }
  | { kind: "user"; userId: string | null }
  | { kind: "cli" }
  | { kind: "system" };

export interface AuditEventInput {
  organizationId: string;
  entityType: string;
  entityId: string | null;
  /** The action without the `staff.` prefix. */
  action: string;
  reason?: string | null;
  before?: Json | null;
  after?: Json | null;
}

/** An `audit_events` row, as written. */
export interface AuditRow {
  organization_id: string;
  entity_type: string;
  entity_id: string | null;
  action: string;
  actor_type: "user" | "system" | "partner";
  actor_id: string | null;
  reason_text: string | null;
  before_json: Json | null;
  after_json: Json | null;
}

function actorOf(author: AuditAuthor): {
  actor_type: AuditRow["actor_type"];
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
    case "partner_person":
      return {
        actor_type: "partner",
        actor_id: author.partnerId,
        actionPrefix: "",
        data: { partner_person_id: author.personId },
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
    case "system":
      return { actor_type: "system", actor_id: null, actionPrefix: "", data: {} };
  }
}

/** Pure: the `audit_events` row of this event by this author. */
export function toAuditRow(event: AuditEventInput, author: AuditAuthor): AuditRow {
  const actor = actorOf(author);
  const after =
    event.after || Object.keys(actor.data).length > 0 ? { ...event.after, ...actor.data } : null;
  return {
    organization_id: event.organizationId,
    entity_type: event.entityType,
    entity_id: event.entityId,
    action: `${actor.actionPrefix}${event.action}`,
    actor_type: actor.actor_type,
    actor_id: actor.actor_id,
    reason_text: event.reason ?? null,
    before_json: event.before ?? null,
    after_json: after,
  };
}

/** Writes the event in the given transaction or database handle. */
export async function writeAuditEvent(
  db: AuditDbOrTx,
  event: AuditEventInput,
  author: AuditAuthor,
): Promise<void> {
  const row = toAuditRow(event, author);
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
