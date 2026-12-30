/**
 * The rules of the conversations that wait for a person that need no
 * database: who may call, why a conversation waits, what happened to it and
 * what may be done with it now.
 *
 * A conversation is the most personal data the product holds: what a
 * customer wrote, and what was answered.
 *
 * Who may call. A Bevox login and a person a partner presents, with the
 * organization role `operator` or above and the `conversations` module. Never
 * the professional's role, which the module's minimum already keeps out, and
 * never a partner key (`requirePerson`, the door's own guard).
 *
 * Why a conversation waits (`waitingReason`) is a fixed word, for the last
 * time it left the AI. The audit trail records each time the AI hands a
 * conversation over, with a reason that may be the AI's own words about a
 * customer. That reason is never read: the word comes from the recorded
 * action and from whether the reason is one of three fixed codes of the
 * server's own, which the statement compares inside the database. A
 * conversation nothing records the AI handing over, or that went back to the
 * AI since, was taken by the team.
 *
 * What happened to a conversation (`conversationEvent`) is shown among its
 * messages: the AI handed it to the team, a person took it, it went back to
 * the AI. Never a name, never a reason somebody typed.
 *
 * What may be done now (`conversationCan`) is for a screen to show the right
 * field and the right sentence. A write is judged again when it arrives.
 *
 * This file holds no SQL and logs nothing.
 */
import type { QueueHandoffAction } from "@/integration/harness-callbacks.repository.js";
import { errors } from "@/shared/errors.js";

import type { PersonCaller } from "./person-routes.js";
import { deliveryProblem, type DeliveryFacts } from "./reply-window.js";
import type { ConversationOwner } from "./waiting.js";

/** The module a login and a partner's person must have been given to reach these routes. */
export const CONVERSATIONS_MODULE = "conversations";

/**
 * The lowest organization role for each thing the module does. A route that
 * enters the table names its line here.
 */
export const CONVERSATIONS_MINIMUM = Object.freeze({
  read: "operator",
  write: "operator",
} as const satisfies Record<string, "operator" | "admin">);

export type ConversationsAction = keyof typeof CONVERSATIONS_MINIMUM;

/** Who calls a route of the conversations: the caller of the door both areas share. */
export type ConversationsCaller = PersonCaller;

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. The role guard already refused such a caller;
 * the service asks again, so that a rule never depends on how it is mounted.
 */
export function requireConversationsMinimum(
  caller: ConversationsCaller,
  what: ConversationsAction,
): void {
  const minimum = CONVERSATIONS_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

// ---------------------------------------------------------------------------
// Why a conversation waits
// ---------------------------------------------------------------------------

export const WAITING_REASONS = [
  "asked_person",
  "ai_could_not_answer",
  "send_failed",
  "send_unconfirmed",
  "sensitive_topic",
  "business_suspended",
  "team_took",
] as const;
export type WaitingReason = (typeof WAITING_REASONS)[number];

/**
 * A recorded change of who has a conversation, as far as these rules read
 * it: the action, and whether its recorded reason is one of the three fixed
 * codes below. The reason itself never reaches this file.
 */
export interface OwnerChange {
  action: string;
  /** The recorded reason is `SENSITIVE_TOPIC_REASON`. */
  sensitive: boolean;
  /** The recorded reason is `DELIVERY_FAILED_REASON`. */
  deliveryFailed: boolean;
  /** The recorded reason is `DELIVERY_UNCONFIRMED_REASON`. */
  deliveryUnconfirmed: boolean;
}

/** The reason the AI's side records when a search found a subject marked as sensitive. */
export const SENSITIVE_TOPIC_REASON = "sensitive_topic";

/** The reason the server records when an answer could not be delivered. */
export const DELIVERY_FAILED_REASON = "delivery_failed";

/** The reason it records when nobody knows whether the answer reached the customer. */
export const DELIVERY_UNCONFIRMED_REASON = "delivery_unconfirmed";

/**
 * The word of each way the AI hands a conversation over. Keyed by every
 * action that does it: one added to the server without its word here does
 * not compile.
 */
const HANDOFF_WORD: Record<QueueHandoffAction, (change: OwnerChange) => WaitingReason> = {
  "conversation.handoff_request_human": (change) =>
    change.sensitive ? "sensitive_topic" : "asked_person",
  "conversation.handoff_execution_failed": (change) => {
    if (change.deliveryUnconfirmed) return "send_unconfirmed";
    return change.deliveryFailed ? "send_failed" : "ai_could_not_answer";
  },
  "conversation.handoff_dispatch_failed": () => "ai_could_not_answer",
  "conversation.handoff_timeout": () => "ai_could_not_answer",
  "conversation.handoff_organization_suspended": () => "business_suspended",
};

/** The recorded actions by which the AI hands a conversation to the team. */
export const HANDOFF_ACTIONS: readonly string[] = Object.freeze(Object.keys(HANDOFF_WORD));

/** The recorded action of a conversation going back to the AI. */
export const RETURNED_TO_AI = "conversation.returned_to_ai";

/** The recorded action of a person of the team taking a conversation. */
export const TAKEN_BY_PERSON = "conversation.taken_by_person";

/** What a read asks of the trail to say why a conversation waits: the newest of these. */
export const LEFT_OR_RETURNED_ACTIONS: readonly string[] = Object.freeze([
  ...HANDOFF_ACTIONS,
  RETURNED_TO_AI,
]);

/** What a read asks of the trail to say what happened to a conversation. */
export const OWNER_CHANGE_ACTIONS: readonly string[] = Object.freeze([
  ...HANDOFF_ACTIONS,
  TAKEN_BY_PERSON,
  RETURNED_TO_AI,
]);

const isHandoff = (action: string): action is QueueHandoffAction =>
  Object.prototype.hasOwnProperty.call(HANDOFF_WORD, action);

/**
 * Why a conversation the team has waits, from the newest record of it
 * leaving the AI or going back to it (`LEFT_OR_RETURNED_ACTIONS`); null for
 * none. When the newest is the AI handing it over, that is why. Otherwise
 * nothing records the AI handing it over since it last had it: the team took
 * it.
 */
export function waitingReason(newest: OwnerChange | null): WaitingReason {
  if (newest === null || !isHandoff(newest.action)) return "team_took";
  return HANDOFF_WORD[newest.action](newest);
}

// ---------------------------------------------------------------------------
// What happened to a conversation
// ---------------------------------------------------------------------------

export const CONVERSATION_EVENT_KINDS = [
  "handed_to_team",
  "taken_by_person",
  "returned_to_ai",
] as const;
export type ConversationEventKind = (typeof CONVERSATION_EVENT_KINDS)[number];

/**
 * What a recorded change is among a conversation's messages; null for an
 * action that is none of the three kinds. Only the AI handing the
 * conversation over has a why.
 */
export function conversationEvent(
  change: OwnerChange,
): { kind: ConversationEventKind; why: WaitingReason | null } | null {
  if (isHandoff(change.action)) {
    return { kind: "handed_to_team", why: HANDOFF_WORD[change.action](change) };
  }
  if (change.action === TAKEN_BY_PERSON) return { kind: "taken_by_person", why: null };
  if (change.action === RETURNED_TO_AI) return { kind: "returned_to_ai", why: null };
  return null;
}

/**
 * Which of what happened belongs beside a page of messages: from the oldest
 * message shown on, when the conversation has older ones (what came before
 * belongs to an older page), and before the message the page was asked
 * before. Null is no bound. A page starts at the instant the next older one
 * ends before, so nothing is left out and nothing comes twice.
 */
export function eventWindow(page: {
  /** When the server recorded the oldest message of the page; null for a page with none. */
  oldestShown: Date | null;
  hasMore: boolean;
  /** When the server recorded the message the page was asked before; null for the newest page. */
  before: Date | null;
}): { from: Date | null; until: Date | null } {
  return { from: page.hasMore ? page.oldestShown : null, until: page.before };
}

// ---------------------------------------------------------------------------
// What may be done with it now
// ---------------------------------------------------------------------------

export const CONVERSATION_PERMISSION_REASONS = [
  "with_ai",
  "window_closed",
  "no_recipient",
  "channel_not_connected",
  "organization_not_active",
] as const;
export type ConversationPermissionReason = (typeof CONVERSATION_PERMISSION_REASONS)[number];

export interface ConversationPermission {
  allowed: boolean;
  /** Why not; null when allowed. */
  because: ConversationPermissionReason | null;
}

export interface ConversationCan {
  reply: ConversationPermission;
  return_to_ai: ConversationPermission;
}

export interface ConversationFacts extends DeliveryFacts {
  /** Who has the conversation. */
  owner: ConversationOwner;
  /** The stored status of the organization. */
  organizationStatus: string;
}

const ALLOWED: ConversationPermission = Object.freeze({ allowed: true, because: null });
const no = (because: ConversationPermissionReason): ConversationPermission => ({
  allowed: false,
  because,
});

/**
 * What the caller may do with the conversation now, each with why not.
 *
 * Nothing, while the AI has it: it is read only. A person writes in one the
 * team has when a message can go (a number to send to, the business's
 * channel connected, the channel's window open). The team gives it back to
 * the AI unless the business is not active: the AI does not answer for a
 * suspended business, where a person still does.
 */
export function conversationCan(facts: ConversationFacts): ConversationCan {
  if (facts.owner === "ai") return { reply: no("with_ai"), return_to_ai: no("with_ai") };
  const problem = deliveryProblem(facts);
  return {
    reply: problem === null ? ALLOWED : no(problem),
    return_to_ai: facts.organizationStatus === "active" ? ALLOWED : no("organization_not_active"),
  };
}
