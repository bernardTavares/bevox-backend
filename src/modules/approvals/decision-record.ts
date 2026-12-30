/**
 * What a decision leaves on an answer, and how it is read back.
 *
 * An answer the AI prepared waits for a person (`executions.status`
 * `waiting_approval`). When a person approves, edits or rejects it, the
 * decision writes a mark in the execution's `result_payload`, under
 * `decision`, in the same statement that changes the status. The mark is what
 * tells, later:
 *
 *  - an answer a person approved (`done` with the mark) from one the AI sent
 *    by itself (`done` with none): only the first ever waited for a person;
 *  - an approved answer the channel refused (`error` with the mark) from a
 *    run that failed (`error` with none);
 *  - who decided, by the id the audit trail uses (a login's membership, or a
 *    partner's person): never a name, and never the login's id at the
 *    identity provider;
 *  - when it was decided. `executions.completed_at` is not written by a
 *    decision: it stays the instant the answer came to wait.
 *
 * The same decision is also an audit event (`execution.approved`,
 * `execution.edited`, `execution.rejected`, entity `execution`), written in
 * the same transaction, with the same author.
 *
 * The actions a decision made (a booking, a move, a cancel, the waiting list)
 * are kept in `result_payload.proposal_execution` whenever a decision ran
 * them, also when the message then did not go and the answer keeps waiting:
 * what was made stays made, and `madeActions` finds it again.
 *
 * This file holds no SQL and logs nothing.
 */

/** The states of an answer, as the contract names them. */
export const APPROVAL_STATES = [
  "waiting",
  "sent",
  "rejected",
  "expired",
  "not_delivered",
  "cancelled",
] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export type DecisionAction = "approved" | "edited" | "rejected";
export type DecisionOutcome = "sent" | "not_delivered" | "rejected";

/** Who decided: a login's membership in the organization, or a partner's person. */
export interface DecisionAuthor {
  kind: "user" | "partner_person";
  id: string;
}

/** The author of a decision as the audit trail names it (`AuditAuthor`, the two kinds that decide). */
export type DecidingAuthor =
  | { kind: "user"; userId: string | null }
  | { kind: "partner_person"; partnerId: string; personId: string };

export interface DecisionMark {
  action: DecisionAction;
  outcome: DecisionOutcome;
  /** When the answer left the queue: an instant in UTC, ISO 8601. */
  at: string;
  /**
   * Who decided. Null only on a record written after the fact with nobody to
   * name (`recovered`).
   */
  by: DecisionAuthor | null;
  /** Whether the answer's actions were asked to run or left out. Not on a rejection. */
  actions?: "run" | "skip";
  /** The fixed word of a rejection. Never the free detail, which goes to the audit trail. */
  reason_code?: string;
  /**
   * The message had reached the channel in an earlier request that did not
   * finish, and the record was completed afterwards: `at` is when it was
   * sent, `by` who had asked for it.
   */
  recovered?: true;
}

/** The key of the mark in `executions.result_payload`. */
export const DECISION_KEY = "decision";

const ACTIONS: readonly string[] = ["approved", "edited", "rejected"];
const OUTCOMES: readonly string[] = ["sent", "not_delivered", "rejected"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The author as the mark names it; null for a login with no membership. */
export function decisionAuthorOf(author: DecidingAuthor): DecisionAuthor | null {
  if (author.kind === "partner_person") return { kind: "partner_person", id: author.personId };
  return author.userId === null ? null : { kind: "user", id: author.userId };
}

/** The mark of one decision. */
export function decisionMark(input: {
  action: DecisionAction;
  outcome: DecisionOutcome;
  at: Date;
  by: DecidingAuthor | null;
  actions?: "run" | "skip";
  reasonCode?: string;
  recovered?: boolean;
}): DecisionMark {
  return {
    action: input.action,
    outcome: input.outcome,
    at: input.at.toISOString(),
    by: input.by === null ? null : decisionAuthorOf(input.by),
    ...(input.actions ? { actions: input.actions } : {}),
    ...(input.reasonCode !== undefined ? { reason_code: input.reasonCode } : {}),
    ...(input.recovered ? { recovered: true as const } : {}),
  };
}

/** The payload with the mark in it, beside what was there. */
export function withDecision(
  resultPayload: Record<string, unknown>,
  mark: DecisionMark,
): Record<string, unknown> {
  return { ...resultPayload, [DECISION_KEY]: mark };
}

function readAuthor(value: unknown): DecisionAuthor | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { kind, id } = value;
  if ((kind !== "user" && kind !== "partner_person") || typeof id !== "string" || id === "") {
    return undefined;
  }
  return { kind, id };
}

/**
 * The mark of an execution's payload, or null. Anything that is not a whole
 * mark reads as none: a payload is never taken for somebody's decision.
 */
export function readDecision(resultPayload: unknown): DecisionMark | null {
  if (!isRecord(resultPayload)) return null;
  const raw = resultPayload[DECISION_KEY];
  if (!isRecord(raw)) return null;
  const { action, outcome, at } = raw;
  if (typeof action !== "string" || !ACTIONS.includes(action)) return null;
  if (typeof outcome !== "string" || !OUTCOMES.includes(outcome)) return null;
  // A rejection is rejected and nothing else; an approval is never rejected.
  if ((action === "rejected") !== (outcome === "rejected")) return null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  const by = readAuthor(raw["by"]);
  if (by === undefined) return null;
  const actions = raw["actions"];
  const reasonCode = raw["reason_code"];
  return {
    action: action as DecisionAction,
    outcome: outcome as DecisionOutcome,
    at,
    by,
    ...(actions === "run" || actions === "skip" ? { actions } : {}),
    ...(typeof reasonCode === "string" ? { reason_code: reasonCode } : {}),
    ...(raw["recovered"] === true ? { recovered: true as const } : {}),
  };
}

/** Whether the decision was this caller's own: the same kind of author and the same id. */
export function decidedBy(mark: DecisionMark | null, author: DecidingAuthor): boolean {
  if (!mark || mark.by === null) return false;
  const caller = decisionAuthorOf(author);
  return caller !== null && caller.kind === mark.by.kind && caller.id === mark.by.id;
}

/**
 * The state of an answer, or null for an execution that never waited for a
 * person (an id of such an execution answers as one that does not exist).
 *
 * `expiredByClock` is whether its hour has passed: from that instant on a
 * waiting answer is `expired`, whether or not the periodic sweep has written
 * it yet. `completedAt` is the instant it came to wait, which a decision
 * leaves as it is.
 */
export function approvalStateOf(input: {
  status: string;
  completedAt: Date | string | null;
  resultPayload: unknown;
  expiredByClock: boolean;
}): ApprovalState | null {
  const mark = readDecision(input.resultPayload);
  switch (input.status) {
    case "waiting_approval":
      return input.expiredByClock ? "expired" : "waiting";
    case "done":
      return mark?.outcome === "sent" ? "sent" : null;
    case "error":
      return mark?.outcome === "not_delivered" ? "not_delivered" : null;
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    case "cancelled":
      // Cancelled by the Bevox staff. Only an execution that had ended its
      // run could be waiting when it was cancelled.
      return input.completedAt === null ? null : "cancelled";
    default:
      return null;
  }
}

/**
 * The actions of an answer that a decision made, by the key of the proposal
 * of each (`idempotency_key`), with the appointment a booking or a move made.
 * Read from what the last decision that ran them left in the payload.
 */
export function madeActions(
  resultPayload: unknown,
): ReadonlyMap<string, { appointment_id: string | null }> {
  const made = new Map<string, { appointment_id: string | null }>();
  if (!isRecord(resultPayload)) return made;
  const execution = resultPayload["proposal_execution"];
  if (!isRecord(execution) || !Array.isArray(execution["results"])) return made;
  for (const result of execution["results"]) {
    if (!isRecord(result) || result["status"] !== "success") continue;
    const key = result["idempotency_key"];
    if (typeof key !== "string" || key === "") continue;
    const appointmentId = result["appointment_id"];
    made.set(key, { appointment_id: typeof appointmentId === "string" ? appointmentId : null });
  }
  return made;
}
