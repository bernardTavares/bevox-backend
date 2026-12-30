/**
 * How an organization's AI works, behind the route table (`route-table.ts`):
 * reading it and changing it.
 *
 * Both functions ask the rules again what the role guard already checked
 * (`requireAutonomyMinimum`), before anything is read or made.
 *
 * A read makes the organization's profile when it has none yet
 * (`manual_assisted`, revision 1) and writes nothing else: no audit event.
 *
 * A change runs in one transaction, in this order:
 *
 *  1. the profile is made when the organization has none, and locked;
 *  2. `base_revision` must be the profile's revision, otherwise 409
 *     `AUTONOMY_VERSION_CONFLICT` with `details.current_revision`. With the
 *     row locked, of two changes sent at once with the same revision one is
 *     written and the other gets the conflict;
 *  3. a change that changes nothing (`planAutonomyChange` names no field)
 *     writes nothing: no revision, no audit event;
 *  4. a change of the mode needs a reason (400 `INVALID_INPUT` without one);
 *  5. the write, of the columns of the fields that changed and of no other,
 *     which raises the revision by one, and its audit events.
 *
 * The mode, the revision and the event are of one transaction: when the
 * event cannot be recorded the mode is not changed, and a mode never changes
 * without its event.
 *
 * Audit events, entity `autonomy_profile` with the profile's id, by the
 * caller's author (`writeAuditEvent`: a login's membership, or the partner
 * with its person's id or its key's prefix, in the event's own fields):
 *
 *  - `autonomy.mode_changed`, when the mode changes: the mode before and
 *    after, and the reason;
 *  - `autonomy.updated`, when a stored object changes: the names of the
 *    fields written, never their values, and the reason when one came.
 *
 * A reason is what a person typed: it is in the event, and in no error or
 * log line. Nothing here logs.
 */

import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  type AutonomyCaller,
  type AutonomyChange,
  type AutonomyField,
  type AutonomyState,
  autonomyVersionConflict,
  planAutonomyChange,
  reasonRequired,
  requireAutonomyMinimum,
} from "./policy.js";
import {
  type AutonomyProfileRow,
  type AutonomyValues,
  type ChannelOverrideRow,
  ensureProfile,
  findProfile,
  listChannelOverrides,
  lockProfile,
  writeProfile,
} from "./repository.js";
import type { AutonomyPatchBody } from "./schemas.js";

const ENTITY = "autonomy_profile";

/** The profile and the organization's channels that have a mode of their own. */
export interface AutonomyView {
  profile: AutonomyProfileRow;
  channelOverrides: ChannelOverrideRow[];
}

/** A stored profile as the rules see it. */
function stateOf(row: AutonomyProfileRow): AutonomyState {
  return {
    current_mode: row.current_mode,
    allowed_actions_json: row.allowed_actions_json,
    required_approvals_json: row.required_approvals_json,
    confidence_thresholds_json: row.confidence_thresholds_json,
  };
}

/** The columns a change writes: those of the fields that changed, and no other. */
function changedValues(next: AutonomyState, fields: readonly AutonomyField[]): AutonomyValues {
  const values: AutonomyValues = {};
  for (const field of fields) {
    if (field === "current_mode") {
      values.current_mode = next.current_mode;
      continue;
    }
    const stored = next[field];
    // A field is named only when an object was sent for it.
    if (stored === null) throw errors.internal("autonomy: a changed field has no value");
    values[field] = stored;
  }
  return values;
}

/**
 * How the organization's AI works. Makes the profile at the first read, as
 * `manual_assisted`, at revision 1.
 */
export async function getAutonomy(
  organizationId: string,
  caller: AutonomyCaller,
): Promise<AutonomyView> {
  requireAutonomyMinimum(caller, "read");
  const db = getDb();
  let profile = await findProfile(db, organizationId);
  if (!profile) {
    await ensureProfile(db, organizationId);
    profile = await findProfile(db, organizationId);
    if (!profile) throw errors.internal("autonomy: the profile was not made");
  }
  return { profile, channelOverrides: await listChannelOverrides(db, organizationId) };
}

/**
 * Writes what a change sends, with the revision the caller read. Answers how
 * the AI works afterwards; a change that changes nothing answers it as it
 * was, and writes nothing.
 */
export async function changeAutonomy(
  organizationId: string,
  body: AutonomyPatchBody,
  caller: AutonomyCaller,
): Promise<AutonomyView> {
  requireAutonomyMinimum(caller, "change");
  const change: AutonomyChange = {
    current_mode: body.current_mode,
    allowed_actions_json: body.allowed_actions_json,
    required_approvals_json: body.required_approvals_json,
    confidence_thresholds_json: body.confidence_thresholds_json,
  };
  const reason = body.reason ?? null;
  return getDb().transaction(async (tx) => {
    await ensureProfile(tx, organizationId);
    const current = await lockProfile(tx, organizationId);
    if (!current) throw errors.internal("autonomy: the profile was not made");
    if (body.base_revision !== current.revision) {
      throw autonomyVersionConflict(current.revision);
    }
    const { next, fields, modeChanged } = planAutonomyChange(stateOf(current), change);
    if (fields.length === 0) {
      return { profile: current, channelOverrides: await listChannelOverrides(tx, organizationId) };
    }
    if (modeChanged && reason === null) throw reasonRequired();

    // The statement itself asks the revision the caller sent, whatever was
    // checked above: nothing is ever written over a change the caller did
    // not see.
    const written = await writeProfile(
      tx,
      organizationId,
      body.base_revision,
      changedValues(next, fields),
    );
    // Locked above, at this revision: the row is still there.
    if (!written) throw errors.internal("autonomy: a locked profile was not written");

    if (modeChanged) {
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: ENTITY,
          entityId: current.id,
          action: "autonomy.mode_changed",
          reason,
          before: { current_mode: current.current_mode },
          after: { current_mode: next.current_mode },
        },
        caller.author,
      );
    }
    const stored = fields.filter((field) => field !== "current_mode");
    if (stored.length > 0) {
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: ENTITY,
          entityId: current.id,
          action: "autonomy.updated",
          reason,
          // The names of the fields written, never their values.
          after: { fields: stored },
        },
        caller.author,
      );
    }
    return { profile: written, channelOverrides: await listChannelOverrides(tx, organizationId) };
  });
}
