/**
 * The history of a partner (`partner_changes`): every change made to a
 * partner, with who made it, when, why, and the fields before and after.
 *
 * A change and its record are written in the same transaction
 * (`recordPartnerChange` takes the caller's transaction), so they land
 * together or not at all. The history never holds a key, nor its hash: an
 * issued or revoked key leaves its prefix and its label
 * (`credentialChangeFields`).
 *
 * The pure functions (`toPartnerChangeRow`, `toOrganizationAuthor`,
 * `credentialChangeFields`) are unit-tested on their own.
 */

import { getDb } from "@/db/client.js";
import type { OrganizationAuthor } from "@/modules/organizations/policy.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  findPartnerByRef,
  insertPartnerChange,
  listPartnerChangeRows,
  type PartnerChangeInsert,
  type PartnerDbOrTx,
} from "./repository.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PER_PAGE_MAX = 100;

/**
 * Who changed a partner. The command line has no account: it is its own
 * kind. The staff member carries its role, so the same author can write the
 * organization's own trail when a change touches an organization (a link or
 * an unlink): it is the organization's author type, narrowed to these two.
 */
export type PartnerChangeAuthor = Extract<OrganizationAuthor, { kind: "staff" } | { kind: "cli" }>;

export const PARTNER_CHANGE_ACTIONS = [
  "created",
  "renamed",
  "limit_changed",
  "disabled",
  "enabled",
  "key_issued",
  "key_revoked",
  "origin_added",
  "origin_removed",
  "organization_linked",
  "organization_unlinked",
] as const;

export type PartnerChangeAction = (typeof PARTNER_CHANGE_ACTIONS)[number];

export interface PartnerChange {
  partnerId: string;
  action: PartnerChangeAction;
  author: PartnerChangeAuthor;
  reason?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

export interface PartnerChangeView {
  id: string;
  action: PartnerChangeAction;
  actor_type: "staff" | "cli";
  actor_staff_id: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
  created_at: Date;
}

/** A reason as it is recorded: trimmed, or null when there is none. */
export function changeReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Pure: the `partner_changes` row of this change. Throws on an author or action outside the lists. */
export function toPartnerChangeRow(change: PartnerChange): PartnerChangeInsert {
  if (!(PARTNER_CHANGE_ACTIONS as readonly string[]).includes(change.action)) {
    throw errors.invalidInput("partner change: unknown action");
  }
  const author = change.author as { kind?: unknown; staffId?: unknown };
  let actor: Pick<PartnerChangeInsert, "actor_type" | "actor_staff_id">;
  if (author?.kind === "staff") {
    if (typeof author.staffId !== "string" || !UUID.test(author.staffId)) {
      throw errors.invalidInput("partner change: a staff author needs its staff account id");
    }
    actor = { actor_type: "staff", actor_staff_id: author.staffId };
  } else if (author?.kind === "cli") {
    actor = { actor_type: "cli", actor_staff_id: null };
  } else {
    throw errors.invalidInput("partner change: the author must be staff or the command line");
  }
  return {
    partner_id: change.partnerId,
    action: change.action,
    ...actor,
    reason: changeReason(change.reason),
    before_json: change.before ?? null,
    after_json: change.after ?? null,
  };
}

/** Pure: the author of the organization's own trail, for a change that touches an organization. */
export function toOrganizationAuthor(author: PartnerChangeAuthor): OrganizationAuthor {
  if (author.kind === "staff") {
    return { kind: "staff", staffId: author.staffId, role: author.role };
  }
  return { kind: "cli" };
}

/** Pure: what the history keeps of a key: its prefix and its label, nothing else. */
export function credentialChangeFields(credential: { prefix: string; label: string | null }): {
  prefix: string;
  label: string | null;
} {
  return { prefix: credential.prefix, label: credential.label ?? null };
}

/** Writes the change's record in the caller's transaction (or database handle). */
export async function recordPartnerChange(db: PartnerDbOrTx, change: PartnerChange): Promise<void> {
  await insertPartnerChange(db, uuidv7(), toPartnerChangeRow(change));
}

/**
 * A page of the partner's history, newest first, and how many records it has.
 * The page and its size follow the staff lists (`paginationSchema`): the page
 * is at least 1, the size from 1 to 100.
 */
export async function listPartnerChanges(
  partnerRef: string,
  page: number,
  perPage: number,
): Promise<{ data: PartnerChangeView[]; total: number }> {
  const db = getDb();
  const partner = await findPartnerByRef(db, partnerRef);
  if (!partner)
    throw errors.notFound("partner", typeof partnerRef === "string" ? partnerRef : undefined);
  const p = Math.max(Number.isFinite(page) ? Math.trunc(page) : 1, 1);
  const pp = Math.min(
    Math.max(Number.isFinite(perPage) ? Math.trunc(perPage) : 20, 1),
    PER_PAGE_MAX,
  );
  const { rows, total } = await listPartnerChangeRows(db, partner.id, {
    limit: pp,
    offset: (p - 1) * pp,
  });
  return {
    data: rows.map((row) => ({
      id: row.id,
      action: row.action as PartnerChangeAction,
      actor_type: row.actor_type,
      actor_staff_id: row.actor_staff_id,
      reason: row.reason,
      before: row.before_json,
      after: row.after_json,
      created_at: row.created_at,
    })),
    total,
  };
}
