/**
 * The rules of how an organization's AI works, without a database: who may
 * read and change it, what a change changes, and when it needs a reason.
 *
 * Who may do what (`AUTONOMY_MINIMUM`): reading and changing both ask the
 * organization role `admin`. The mode decides whether the AI answers the
 * organization's customers by itself, so whoever works at the front desk and
 * a professional reach neither. The route table takes each route's minimum
 * from here, the role guard refuses below it before the route runs, and the
 * service asks again (`requireAutonomyMinimum`).
 *
 * A change changes the fields whose value differs from the stored one
 * (`planAutonomyChange`); with none, nothing is written. The mode is one of
 * the three the resolver decides with (`resolver.ts`); the three stored
 * objects are kept for whoever already sends them and are applied by
 * nothing, so two of them are the same when they hold the same keys and
 * values, whatever the order of the keys (`sameJson`): the database keeps
 * them in an order of its own.
 *
 * A change of the mode needs a reason, which is recorded with it. A reason
 * is what a person typed: it goes to the audit event and nowhere else, never
 * to an error or a log line.
 */
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { AppError, errors } from "@/shared/errors.js";

/** The module a login and a partner's person must have been given to reach these routes. */
export const AUTONOMY_MODULE = "autonomy";

/**
 * The lowest organization role for each thing the module does. A route that
 * enters the table names its line here.
 */
export const AUTONOMY_MINIMUM = Object.freeze({
  read: "admin",
  change: "admin",
} as const satisfies Record<string, "admin">);

export type AutonomyAction = keyof typeof AUTONOMY_MINIMUM;

/** Who calls a route of the module, as the mount builds it from the guards. */
export interface AutonomyCaller {
  /** The author the audit trail records. */
  author: AuditAuthor;
  /** Whether the caller reaches a minimum role; a partner key reaches every one. */
  atLeast(minimum: "admin"): boolean;
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. The role guard already refused such a caller;
 * the service asks again, so that a rule never depends on how it is mounted.
 */
export function requireAutonomyMinimum(caller: AutonomyCaller, what: AutonomyAction): void {
  const minimum = AUTONOMY_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

// ---------------------------------------------------------------------------
// A change
// ---------------------------------------------------------------------------

/** The modes, as the resolver reads them from the profile. */
export const AUTONOMY_MODES = Object.freeze([
  "manual_assisted",
  "copilot",
  "autonomous_supervised",
] as const);

export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

/** The three objects a profile stores and no decision reads. */
export const AUTONOMY_STORED_FIELDS = [
  "allowed_actions_json",
  "required_approvals_json",
  "confidence_thresholds_json",
] as const;

export type AutonomyStoredField = (typeof AUTONOMY_STORED_FIELDS)[number];

/** The fields a change may write, in the order an audit event lists them. */
export type AutonomyField = "current_mode" | AutonomyStoredField;

/** A stored object, as an answer shows it. */
export type StoredObject = Record<string, unknown>;

/** What the rules need to know about a profile: the fields a change may write. */
export interface AutonomyState {
  current_mode: AutonomyMode;
  allowed_actions_json: StoredObject | null;
  required_approvals_json: StoredObject | null;
  confidence_thresholds_json: StoredObject | null;
}

/** What a change asks: only the fields sent. A stored object is replaced whole, never cleared. */
export interface AutonomyChange {
  current_mode?: AutonomyMode;
  allowed_actions_json?: StoredObject;
  required_approvals_json?: StoredObject;
  confidence_thresholds_json?: StoredObject;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether two JSON values are the same: the same keys with the same values
 * at every depth, whatever the order of the keys; a list, in its order.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameJson(item, b[index]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return a === b;
}

/**
 * The profile after the change, the names of the fields whose value differs
 * from the stored one (the mode first, then the stored objects in their
 * order), and whether the mode is one of them. An empty list says the change
 * changes nothing.
 */
export function planAutonomyChange(
  current: AutonomyState,
  change: AutonomyChange,
): { next: AutonomyState; fields: AutonomyField[]; modeChanged: boolean } {
  const next: AutonomyState = { ...current };
  const fields: AutonomyField[] = [];
  const modeChanged =
    change.current_mode !== undefined && change.current_mode !== current.current_mode;
  if (change.current_mode !== undefined && modeChanged) {
    next.current_mode = change.current_mode;
    fields.push("current_mode");
  }
  for (const field of AUTONOMY_STORED_FIELDS) {
    const sent = change[field];
    if (sent === undefined || sameJson(sent, current[field])) continue;
    next[field] = sent;
    fields.push(field);
  }
  return { next, fields, modeChanged };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The profile changed since the caller read it: read it again. The shape of
 * the other version conflicts (`details.current_revision`), under a code of
 * the autonomy. An organization has one profile, so no id goes with it.
 */
export function autonomyVersionConflict(currentRevision: number): AppError {
  return new AppError({
    code: "AUTONOMY_VERSION_CONFLICT",
    message: "How the AI works changed since it was read",
    details: { current_revision: currentRevision },
  });
}

/** The mode would change and the request gives no reason. Names the field, never a value. */
export function reasonRequired(): AppError {
  return errors.invalidInput("reason is required when changing current_mode", {
    field: "reason",
  });
}
