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
 * What an answer is. Its kind says what approving does besides sending the
 * text (`approvalKind`); its state says where it stands (`approvalState`),
 * and an answer past its limit is expired by the clock, whatever its stored
 * status: the sweep that writes `expired` runs only now and then. An
 * execution of the AI that never waited for a person is no answer of this
 * module (`waitedForPerson`).
 *
 * What may be done now (`approvalCan`) is for a screen to show the right
 * buttons and the right sentence. A decision is judged again when it
 * arrives.
 *
 * This file holds no SQL and logs nothing.
 */
import {
  deliveryProblem,
  sendProblem,
  type DeliveryFacts,
  type SendProblem,
} from "@/modules/conversations/reply-window.js";
import type { ConversationOwner } from "@/modules/conversations/waiting.js";
import { proposalActionKind } from "@/modules/executions/complete-service.js";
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

// ---------------------------------------------------------------------------
// What an answer is
// ---------------------------------------------------------------------------

export const APPROVAL_KINDS = ["reply", "agenda", "money"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/**
 * What approving does besides sending the text, from the names of the
 * answer's actions: money wins over the agenda, wherever each is among them.
 * An action this server does not know is held like one of the agenda: the
 * answer asks for more than its text, which may say that it was done, and a
 * person who reads `reply` would not be warned.
 */
export function approvalKind(actions: readonly string[]): ApprovalKind {
  const kinds = actions.map(proposalActionKind);
  if (kinds.includes("money")) return "money";
  return kinds.every((kind) => kind === "reply") ? "reply" : "agenda";
}

/** Whether every action is one this server knows; one it does not know cannot be run. */
export function actionsKnown(actions: readonly string[]): boolean {
  return actions.every((action) => proposalActionKind(action) !== null);
}

/** The stored status of an answer that waits for a person. */
export const WAITING_STATUS = "waiting_approval";

/** The statuses only an answer that waited can have. */
const ONLY_AFTER_WAITING: ReadonlySet<string> = new Set([WAITING_STATUS, "rejected", "expired"]);

/**
 * Whether an execution ever waited for a person. Its status says so while it
 * waits and after a rejection or an expiry. A cancelled one waited when its
 * run had ended: a run cancelled while it worked has no end. After anything
 * else, only what was recorded when it started to wait, or when a person
 * decided it (the mark the decision left on it, or its audit event), tells
 * it from an execution the AI finished by itself.
 */
export function waitedForPerson(input: {
  status: string;
  /** Its run ended: the instant it came to wait, or finished, is stored. */
  ranToTheEnd: boolean;
  /** The event of when it started to wait is recorded. */
  markedWaiting: boolean;
  /** A person's decision is recorded. */
  decided: boolean;
}): boolean {
  return (
    ONLY_AFTER_WAITING.has(input.status) ||
    (input.status === "cancelled" && input.ranToTheEnd) ||
    input.markedWaiting ||
    input.decided
  );
}

/** When an answer that started to wait at `waitingSince` expires. */
export function approvalExpiresAt(waitingSince: Date, ttlHours: number): Date {
  return new Date(waitingSince.getTime() + ttlHours * 60 * 60 * 1000);
}

export const APPROVAL_STATES = [
  "waiting",
  "sent",
  "rejected",
  "expired",
  "not_delivered",
  "cancelled",
] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/**
 * Where an answer that waited stands.
 *
 *  - it waits until its limit and is expired from that instant on;
 *  - approved and delivered, it was sent. An older approval recorded as done
 *    although nothing left (no recipient, no text) was not delivered: the
 *    customer received nothing;
 *  - approved and refused by the channel, it was not delivered;
 *  - whatever else ended it (the staff took the conversation, the run was
 *    closed), nothing was sent: cancelled.
 */
export function approvalState(input: {
  status: string;
  /** The status of the delivery an approval recorded; null when it recorded none. */
  deliveryStatus: string | null;
  expiresAt: Date;
  now: Date;
}): ApprovalState {
  switch (input.status) {
    case WAITING_STATUS:
      return input.now.getTime() >= input.expiresAt.getTime() ? "expired" : "waiting";
    case "expired":
      return "expired";
    case "rejected":
      return "rejected";
    case "done":
      return input.deliveryStatus?.startsWith("skipped") ? "not_delivered" : "sent";
    case "error":
      return "not_delivered";
    default:
      return "cancelled";
  }
}

/** Who a recorded decision was made by, as the audit trail writes an author. */
export interface DecisionAuthor {
  actor_type: string;
  actor_id: string | null;
  partner_person_id: string | null;
}

/**
 * Whether a recorded decision is the caller's own: a login's by its
 * membership, a partner's person's by the partner and the person. A decision
 * recorded with no author is nobody's.
 */
export function decidedBy(decision: DecisionAuthor, author: ApprovalsAuthor): boolean {
  if (author.kind === "user") {
    return (
      decision.actor_type === "user" &&
      author.userId !== null &&
      decision.actor_id === author.userId
    );
  }
  return (
    decision.actor_type === "partner" &&
    decision.actor_id === author.partnerId &&
    decision.partner_person_id === author.personId
  );
}

/**
 * Whether the mark a decision left on an answer names the caller: the same
 * kind of author and the same id (a login's membership, a partner's person).
 */
export function markedBy(
  by: { kind: string; id: string } | null,
  author: ApprovalsAuthor,
): boolean {
  if (by === null) return false;
  if (author.kind === "user") {
    return by.kind === "user" && author.userId !== null && by.id === author.userId;
  }
  return by.kind === "partner_person" && by.id === author.personId;
}

// ---------------------------------------------------------------------------
// What may be done with it now
// ---------------------------------------------------------------------------

export const PERMISSION_REASONS = [
  "not_waiting",
  "conversation_with_people",
  "window_closed",
  "no_recipient",
  "channel_not_connected",
  "empty_text",
  "needs_admin",
  "action_not_runnable",
  "module_missing",
  "being_sent",
  "not_built",
] as const;
export type PermissionReason = (typeof PERMISSION_REASONS)[number];

export interface ApprovalPermission {
  allowed: boolean;
  /** Why not; null when allowed. */
  because: PermissionReason | null;
}

export interface ApprovalCan {
  approve: ApprovalPermission;
  edit: ApprovalPermission;
  run_actions: ApprovalPermission;
  reject: ApprovalPermission;
  take: ApprovalPermission;
}

/**
 * Whether a rejection can also put the conversation in the caller's name.
 * Nothing does that yet: until the conversations take it, no caller is told
 * that it may, and a caller that has the module is told why not in its own
 * word (`not_built`), which is also what asking for it answers (501).
 */
export const TAKING_IS_BUILT = false;

export interface ApprovalFacts extends DeliveryFacts {
  state: ApprovalState;
  kind: ApprovalKind;
  /** Who has the answer's conversation. */
  owner: ConversationOwner;
  /** The AI's text; null when it prepared none. */
  text: string | null;
  /** Whether every action of the answer is known here and can be made. */
  actionsRunnable: boolean;
  /**
   * Whether a try at sending the answer may still be running at the gateway:
   * until it cannot be, every decision of the answer is held.
   */
  sendInDoubt: boolean;
  caller: Pick<ApprovalsCaller, "atLeast" | "hasModule">;
  /** Default `TAKING_IS_BUILT`. */
  takingIsBuilt?: boolean;
}

const ALLOWED: ApprovalPermission = Object.freeze({ allowed: true, because: null });
const no = (because: PermissionReason): ApprovalPermission => ({ allowed: false, because });

/**
 * What the caller may do with the answer now, each with why not.
 *
 * It is what a decision is refused by, asked in the order a decision asks
 * (`decide.ts`), so that a screen is never offered what the server then
 * refuses for a reason it knew when it answered the read.
 *
 * Nothing, once it no longer waits. To send it (as it is, or after an edit):
 * an answer that charges or refunds asks an admin; no try at sending it may
 * still be running; the conversation must still be the AI's; and the message
 * must be able to go, where only the AI's own text can be empty. The actions
 * run only when each can be made. A rejection is left whenever no try may
 * still be running: it is how an answer that can no longer be sent leaves
 * the queue. Taking the conversation asks the `conversations` module, and is
 * not built yet.
 */
export function approvalCan(facts: ApprovalFacts): ApprovalCan {
  if (facts.state !== "waiting") {
    const over = no("not_waiting");
    return { approve: over, edit: over, run_actions: over, reject: over, take: over };
  }
  const held = facts.sendInDoubt ? no("being_sent") : null;
  const sending = (problem: SendProblem | null): ApprovalPermission => {
    if (facts.kind === "money" && !facts.caller.atLeast(APPROVALS_MINIMUM.decide_money)) {
      return no("needs_admin");
    }
    if (held) return held;
    if (facts.owner !== "ai") return no("conversation_with_people");
    return problem === null ? ALLOWED : no(problem);
  };
  const taking = (): ApprovalPermission => {
    if (!facts.caller.hasModule(CONVERSATIONS_MODULE)) return no("module_missing");
    if (!(facts.takingIsBuilt ?? TAKING_IS_BUILT)) return no("not_built");
    return held ?? ALLOWED;
  };
  return {
    approve: sending(sendProblem(facts)),
    edit: sending(deliveryProblem(facts)),
    run_actions: facts.actionsRunnable ? ALLOWED : no("action_not_runnable"),
    reject: held ?? ALLOWED,
    take: taking(),
  };
}
