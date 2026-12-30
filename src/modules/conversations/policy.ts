/**
 * The rules of the conversations that wait for a person that need no
 * database: who may call, and with which role.
 *
 * A conversation is the most personal data the product holds: what a
 * customer wrote, and what was answered.
 *
 * Who may call. A Bevox login and a person a partner presents, with the
 * organization role `operator` or above and the `conversations` module. Never
 * the professional's role, which the module's minimum already keeps out, and
 * never a partner key (`requirePerson`, the door's own guard).
 *
 * This file holds no SQL and logs nothing.
 */
import { errors } from "@/shared/errors.js";

import type { PersonCaller } from "./person-routes.js";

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
