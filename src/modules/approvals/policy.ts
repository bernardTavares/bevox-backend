/**
 * The rules of the approvals that need no database: who may call, what an
 * answer is and what may be done with it now.
 *
 * An approval is an answer the AI prepared for a customer and that waits for
 * a person of the business. What these routes show is what a customer wrote
 * and what the AI would answer: the most personal data the product holds.
 *
 * Who may call. A Bevox login and a person a partner presents, with the
 * organization role `operator` or above and the `approvals` module. Never
 * the professional's role, which the module's minimum already keeps out, and
 * never a partner key (`requirePerson`): a conversation is read by a person
 * with a membership and an access profile, not by a server.
 *
 * This file holds no SQL and logs nothing.
 */
import type { OrgActor } from "@/plugins/organization-actor.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

/** The module a login and a partner's person must have been given to reach these routes. */
export const APPROVALS_MODULE = "approvals";

/** The module of the conversations, which taking a conversation asks as well. */
export const CONVERSATIONS_MODULE = "conversations";

/**
 * The lowest organization role for each thing the module does. A route that
 * enters the table names its line here. An answer that charges or refunds is
 * decided by an admin, whatever the route's own minimum.
 */
export const APPROVALS_MINIMUM = Object.freeze({
  read: "operator",
  decide: "operator",
  decide_money: "admin",
} as const satisfies Record<string, "operator" | "admin">);

export type ApprovalsAction = keyof typeof APPROVALS_MINIMUM;

/** Who a decision is recorded as: a login's membership or a partner's person. Never a key. */
export type ApprovalsAuthor = Extract<AuditAuthor, { kind: "user" | "partner_person" }>;

/** Who calls a route of the approvals, as the mount builds it from the guards. */
export interface ApprovalsCaller {
  /** The author the audit trail records, and the one `decided_by_me` is asked of. */
  author: ApprovalsAuthor;
  /** Whether the caller reaches a minimum role. */
  atLeast(minimum: "operator" | "admin"): boolean;
  /** Whether the caller's effective access has the module. */
  hasModule(module: string): boolean;
}

/**
 * Refuses a partner key: 403 `FORBIDDEN` with `details.reason`
 * `person_required`. The key passes the role guard on every module, so the
 * routes of this module refuse it themselves, before the scope, the role and
 * anything of an answer is read.
 */
export function requirePerson(actor: OrgActor | undefined): void {
  if (actor?.kind === "partner") {
    throw errors.forbidden("These routes take a person, not a partner key", {
      reason: "person_required",
    });
  }
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. The role guard already refused such a caller;
 * the service asks again, so that a rule never depends on how it is mounted.
 */
export function requireApprovalsMinimum(caller: ApprovalsCaller, what: ApprovalsAction): void {
  const minimum = APPROVALS_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}
