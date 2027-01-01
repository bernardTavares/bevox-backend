/**
 * AppError + códigos canônicos — PRD bevox-backend §9.4.
 *
 * Toda falha intencional do servidor lança `AppError`. O error handler
 * (src/bootstrap/error-handler.ts) converte para o JSON padronizado:
 *
 *   { "error": { "code", "message", "details?", "request_id" } }
 *
 * Nada de `throw new Error("string")` — sem `code`, fica "INTERNAL".
 */

export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "INVALID_INPUT",
  "NOT_FOUND",
  "CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "NOT_IMPLEMENTED",
  "HARNESS_HEALTH_UNAVAILABLE",
  "EMBED_GRANT_INVALID",
  "ORGANIZATION_STATUS_FORBIDDEN",
  "PARTNER_ORGANIZATION_LIMIT",
  "ORGANIZATION_DISABLED",
  "ORGANIZATION_NOT_ACTIVE",
  "FAQ_VERSION_CONFLICT",
  "FAQ_INVALID_STATE",
  "FAQ_ANSWER_REQUIRED",
  "FAQ_ITEM_LIMIT",
  "FAQ_AI_DISABLED",
  "FAQ_EVALUATION_QUESTION_EXISTS",
  "FAQ_EVALUATION_QUESTION_LIMIT",
  "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
  "TEAM_INVALID_STATE",
  "TEAM_VERSION_CONFLICT",
  "INTERNAL",
  "PROFESSIONAL_VERSION_CONFLICT",
  "SERVICE_VERSION_CONFLICT",
  "APPOINTMENT_INVALID_STATE",
  "CUSTOMER_VERSION_CONFLICT",
  "AUTONOMY_VERSION_CONFLICT",
  "APPROVAL_NOT_WAITING",
  "APPROVAL_BEING_DECIDED",
  "APPROVAL_CONVERSATION_NOT_WITH_AI",
  "APPROVAL_CONVERSATION_MOVED",
  "APPROVAL_ACTION_FAILED",
  "MESSAGE_CANNOT_BE_SENT",
  "CONVERSATION_NOT_WITH_PEOPLE",
  "CONVERSATION_MOVED",
  "MESSAGE_REFUSED_BY_CHANNEL",
  "APPROVAL_SEND_UNCONFIRMED",
  // The same of a person's message: the customer may have one the person was not told of.
  "CONVERSATION_SEND_UNCONFIRMED",
  // Staff asked to run again an execution whose answer was, or may have been, sent.
  "EXECUTION_ANSWER_SENT",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The one message of `EMBED_GRANT_INVALID`. */
export const EMBED_GRANT_INVALID_MESSAGE = "The embed grant cannot be redeemed";

const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 502,
  NOT_IMPLEMENTED: 501,
  HARNESS_HEALTH_UNAVAILABLE: 503,
  EMBED_GRANT_INVALID: 400,
  ORGANIZATION_STATUS_FORBIDDEN: 403,
  PARTNER_ORGANIZATION_LIMIT: 409,
  ORGANIZATION_DISABLED: 403,
  ORGANIZATION_NOT_ACTIVE: 409,
  FAQ_VERSION_CONFLICT: 409,
  FAQ_INVALID_STATE: 409,
  FAQ_ANSWER_REQUIRED: 409,
  FAQ_ITEM_LIMIT: 409,
  FAQ_AI_DISABLED: 503,
  FAQ_EVALUATION_QUESTION_EXISTS: 409,
  FAQ_EVALUATION_QUESTION_LIMIT: 409,
  FAQ_EVALUATION_CONFIRMATION_REQUIRED: 409,
  TEAM_INVALID_STATE: 409,
  TEAM_VERSION_CONFLICT: 409,
  INTERNAL: 500,
  PROFESSIONAL_VERSION_CONFLICT: 409,
  SERVICE_VERSION_CONFLICT: 409,
  APPOINTMENT_INVALID_STATE: 409,
  CUSTOMER_VERSION_CONFLICT: 409,
  AUTONOMY_VERSION_CONFLICT: 409,
  APPROVAL_NOT_WAITING: 409,
  APPROVAL_BEING_DECIDED: 409,
  APPROVAL_CONVERSATION_NOT_WITH_AI: 409,
  APPROVAL_CONVERSATION_MOVED: 409,
  APPROVAL_SEND_UNCONFIRMED: 409,
  CONVERSATION_SEND_UNCONFIRMED: 409,
  EXECUTION_ANSWER_SENT: 409,
  APPROVAL_ACTION_FAILED: 409,
  MESSAGE_CANNOT_BE_SENT: 409,
  CONVERSATION_NOT_WITH_PEOPLE: 409,
  CONVERSATION_MOVED: 409,
  MESSAGE_REFUSED_BY_CHANNEL: 409,
};

export interface AppErrorOptions {
  code: ErrorCode;
  message: string;
  httpStatus?: number;
  details?: Record<string, unknown>;
  cause?: unknown;
  /**
   * Se `true`, error handler logará em nível `error` mesmo para 4xx.
   * Padrão: 5xx → error, 4xx → warn.
   */
  forceLogError?: boolean;
}

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;
  public readonly forceLogError: boolean;

  constructor(opts: AppErrorOptions) {
    super(opts.message, { cause: opts.cause });
    this.name = "AppError";
    this.code = opts.code;
    this.httpStatus = opts.httpStatus ?? HTTP_STATUS_BY_CODE[opts.code];
    this.details = opts.details;
    this.forceLogError = opts.forceLogError ?? false;
  }
}

// ---------------------------------------------------------------------------
// Atalhos de uso comum
// ---------------------------------------------------------------------------

export const errors = {
  unauthenticated: (message = "Authentication required", details?: Record<string, unknown>) =>
    new AppError({ code: "UNAUTHENTICATED", message, details }),

  forbidden: (message = "Permission denied", details?: Record<string, unknown>) =>
    new AppError({ code: "FORBIDDEN", message, details }),

  /**
   * The one refusal of a caller without an active membership in the
   * organization of the request: no membership, one of another organization,
   * `invited` or `disabled`. It never says which, on purpose.
   */
  noActiveAccess: (who: "login" | "person") =>
    new AppError({
      code: "FORBIDDEN",
      message: `The ${who} has no active access to this organization`,
    }),

  invalidInput: (message: string, details?: Record<string, unknown>) =>
    new AppError({ code: "INVALID_INPUT", message, details }),

  notFound: (resource: string, id?: string) =>
    new AppError({
      code: "NOT_FOUND",
      message: `${resource}${id ? ` "${id}"` : ""} not found`,
      details: id ? { resource, id } : { resource },
    }),

  conflict: (message: string, details?: Record<string, unknown>) =>
    new AppError({ code: "CONFLICT", message, details }),

  idempotencyConflict: (key: string, details?: Record<string, unknown>) =>
    new AppError({
      code: "IDEMPOTENCY_CONFLICT",
      message: `Idempotency key "${key}" reused with different payload`,
      details: { key, ...details },
    }),

  rateLimited: (retryAfterSec: number, scope: string) =>
    new AppError({
      code: "RATE_LIMITED",
      message: `Rate limit exceeded for ${scope}`,
      details: { retry_after_seconds: retryAfterSec, scope },
    }),

  upstreamUnavailable: (cause?: unknown, details?: Record<string, unknown>) =>
    new AppError({
      code: "UPSTREAM_UNAVAILABLE",
      message: "Upstream dependency unavailable",
      details,
      cause,
    }),

  /**
   * Endpoint/feature reconhecido pelo contrato (schema aceita) mas ainda não
   * implementado. Distingue NOT_IMPLEMENTED (501, futuro com plano) de
   * INVALID_INPUT (400, payload errado) e NOT_FOUND (404, rota inexistente).
   * Uso canônico V1: payment_method='checkout' (Stripe Checkout) — schema da
   * charge aceita o enum, mas a sessão ainda não é provisionada (M5-P5).
   */
  notImplemented: (feature: string, details?: Record<string, unknown>) =>
    new AppError({
      code: "NOT_IMPLEMENTED",
      message: `${feature} is not yet implemented`,
      details: { feature, ...details },
    }),

  /**
   * The staff harness health read could not reach Redis or the dispatch
   * queue. No partial answer is sent.
   */
  harnessHealthUnavailable: (cause?: unknown) =>
    new AppError({
      code: "HARNESS_HEALTH_UNAVAILABLE",
      message: "Harness health is unavailable: Redis or the dispatch queue did not answer",
      cause,
    }),

  /**
   * An embed grant code that cannot be redeemed. One fixed message and no
   * details, whatever the reason (unknown, expired or used code, wrong or
   * missing origin, disabled partner or organization), so a caller learns
   * nothing about which check failed.
   */
  embedGrantInvalid: () =>
    new AppError({
      code: "EMBED_GRANT_INVALID",
      message: EMBED_GRANT_INVALID_MESSAGE,
    }),

  /** The author may not take the organization from `from` to `to`. */
  organizationStatusForbidden: (from: string, to: string) =>
    new AppError({
      code: "ORGANIZATION_STATUS_FORBIDDEN",
      message: `The organization cannot be changed from ${from} to ${to} by this author`,
      details: { from, to },
    }),

  /** The partner already has as many organizations as it may create. */
  partnerOrganizationLimit: (limit: number) =>
    new AppError({
      code: "PARTNER_ORGANIZATION_LIMIT",
      message: `The partner has reached its limit of ${limit} organizations`,
      details: { limit },
    }),

  /** The organization is disabled: nothing is done for it. */
  organizationDisabled: (organizationId: string) =>
    new AppError({
      code: "ORGANIZATION_DISABLED",
      message: "The organization is disabled",
      details: { organization_id: organizationId },
    }),

  /** The organization is not active, so this cannot be done now. */
  organizationNotActive: (organizationId: string, status: string) =>
    new AppError({
      code: "ORGANIZATION_NOT_ACTIVE",
      message: `The organization is ${status}, not active`,
      details: { organization_id: organizationId, status },
    }),

  /** The FAQ item changed since the caller read it: read it again. */
  faqVersionConflict: (itemId: string, currentRevision: number) =>
    new AppError({
      code: "FAQ_VERSION_CONFLICT",
      message: "The item changed since it was read",
      details: { item_id: itemId, current_revision: currentRevision },
    }),

  /** The FAQ starter set changed since the caller read it: read it again. */
  faqStarterSetVersionConflict: (setId: string, currentRevision: number) =>
    new AppError({
      code: "FAQ_VERSION_CONFLICT",
      message: "The starter set changed since it was read",
      details: { set_id: setId, current_revision: currentRevision },
    }),

  /** The FAQ item's status does not allow this action. */
  /**
   * A membership is not in the state the team action needs: `already_member`
   * (an invitation for a person who is already active or disabled there),
   * `not_invited` (a resend or a cancel of a membership that is not
   * `invited`), `no_email` (a resend for a person without an e-mail),
   * `in_use` (a cancel of a membership a partner's person points at), and
   * the rules of the team (`src/modules/team/team-policy.ts`): `last_owner`
   * (the change would leave the organization without an active owner),
   * `owner_only` (only an owner touches an owner), `self` (nobody disables
   * themselves), `profile_in_use` (a profile some membership follows),
   * `name_taken` (another profile of the organization has the name, ignoring
   * case), `platform_profile` (a platform profile is not changed nor deleted
   * by an organization), `professional_linked` (the professional is linked
   * to another membership) and `owner_needs_team` (the write would leave a
   * membership with the role `owner` without the module `team`). Ids only in
   * the details: never a name or an e-mail.
   */
  teamInvalidState: (
    reason:
      | "already_member"
      | "not_invited"
      | "no_email"
      | "in_use"
      | "last_owner"
      | "owner_only"
      | "self"
      | "profile_in_use"
      | "name_taken"
      | "platform_profile"
      | "professional_linked"
      | "owner_needs_team",
    details: Record<string, unknown> = {},
  ) =>
    new AppError({
      code: "TEAM_INVALID_STATE",
      message: `The membership's state does not allow this (${reason})`,
      details: { reason, ...details },
    }),

  /**
   * The membership changed since the caller read it: read it again. The
   * shape of the FAQ's version conflict (`details.current_revision`), under a
   * code of the team: `FAQ_VERSION_CONFLICT` names the FAQ, and a client
   * that branches on the code would read a team conflict as a FAQ one.
   */
  teamVersionConflict: (membershipId: string, currentRevision: number) =>
    new AppError({
      code: "TEAM_VERSION_CONFLICT",
      message: "The membership changed since it was read",
      details: { membership_id: membershipId, current_revision: currentRevision },
    }),

  /**
   * An organization's access profile changed since the caller read it: the
   * same code and shape as a membership's conflict, with the profile's id.
   */
  teamProfileVersionConflict: (profileId: string, currentRevision: number) =>
    new AppError({
      code: "TEAM_VERSION_CONFLICT",
      message: "The access profile changed since it was read",
      details: { profile_id: profileId, current_revision: currentRevision },
    }),

  faqInvalidState: (itemId: string, action: string, status: string) =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: `The action ${action} is not allowed on an item that is ${status}`,
      details: { item_id: itemId, action, status },
    }),

  /**
   * Nothing to send to the search copy for this item: it has no published
   * version and the copy holds nothing of it.
   */
  faqNothingToIndex: (itemId: string) =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message:
        "The item has nothing to send to the search index: it has no published version and the index holds nothing of it",
      details: { item_id: itemId, action: "resync", reason: "nothing_to_send" },
    }),

  /** The synchronization of the search copy is turned off on this server. */
  faqIndexDisabled: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "The search index synchronization is turned off (FAQ_INDEX_ENABLED=false)",
      details: { action: "resync", reason: "index_disabled" },
    }),

  /** The FAQ item has no answer, and this action needs one. */
  faqAnswerRequired: (itemId: string) =>
    new AppError({
      code: "FAQ_ANSWER_REQUIRED",
      message: "The item needs an answer first",
      details: { item_id: itemId },
    }),

  /** The organization already holds as many FAQ items as it may. */
  faqItemLimit: (limit: number) =>
    new AppError({
      code: "FAQ_ITEM_LIMIT",
      message: `The organization has reached its limit of ${limit} FAQ items`,
      details: { limit },
    }),

  /**
   * The FAQ requests that call a language model (a suggested answer, a
   * validation) are turned off on this server.
   */
  faqAiDisabled: () =>
    new AppError({
      code: "FAQ_AI_DISABLED",
      message: "The FAQ requests that call a language model are turned off (FAQ_AI_ENABLED=false)",
    }),

  /**
   * The organization already has a test question of its FAQ evaluation with
   * this text (trimmed, inner whitespace collapsed, lower-cased): that one.
   */
  faqEvaluationQuestionExists: (questionId: string) =>
    new AppError({
      code: "FAQ_EVALUATION_QUESTION_EXISTS",
      message: "The organization already has a test question with this text",
      details: { question_id: questionId },
    }),

  /** The organization already has as many active test questions as it may. */
  faqEvaluationQuestionLimit: (limit: number) =>
    new AppError({
      code: "FAQ_EVALUATION_QUESTION_LIMIT",
      message: `The organization has reached its limit of ${limit} active test questions`,
      details: { limit },
    }),

  /** A generation of test questions of the organization is still on its way. */
  faqGenerationRunning: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "A generation of test questions is already on its way for this organization",
      details: { action: "generate_questions", reason: "generation_running" },
    }),

  /**
   * There is nothing to ask a generation for: no room for one more active
   * test question, or nothing to write about.
   */
  faqNothingToGenerate: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "There is no test question to generate for this organization now",
      details: { action: "generate_questions", reason: "nothing_to_generate" },
    }),

  /** A full evaluation round of the organization is still on its way. */
  faqEvaluationRunning: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "An evaluation round is already on its way for this organization",
      details: { action: "evaluate", reason: "evaluation_running" },
    }),

  /** There is nothing to ask an evaluation round: the organization has no test question in use. */
  faqEvaluationNoQuestions: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "The organization has no test question in use to evaluate",
      details: { action: "evaluate", reason: "no_questions" },
    }),

  /**
   * The agent profiles stored for the organization are not valid, so a round
   * cannot answer as its agent would. Nothing of the profiles is said here.
   */
  faqEvaluationAgentConfigInvalid: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "The agent configuration stored for this organization is not valid",
      details: { action: "evaluate", reason: "agent_config_invalid" },
    }),

  /** A report of the auditor of the organization's FAQ is still on its way. */
  faqAuditRunning: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "A report of the auditor is already on its way for this organization",
      details: { action: "audit", reason: "audit_running" },
    }),

  /**
   * There is nothing for the auditor to compare: the organization has fewer
   * than two items that are published or in review.
   */
  faqAuditNothingToCompare: () =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "The organization has fewer than two items to compare",
      details: { action: "audit", reason: "nothing_to_compare" },
    }),

  /** The organization has more published items than one report of the auditor takes. */
  faqAuditTooManyItems: (limit: number) =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: `The organization has more than the ${limit} published items one report takes`,
      details: { action: "audit", reason: "too_many_items", limit },
    }),

  /**
   * The finding of the auditor is not open any more: there is nothing to set
   * aside, and no fix of it to apply or to merge. `action` is what was asked
   * of it.
   */
  faqAuditFindingNotOpen: (state: string, action: "ignore" | "apply" | "merge" = "ignore") =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: `The finding is ${state}, not open`,
      details: { action, reason: "finding_not_open", state },
    }),

  /**
   * The finding of the auditor has no fix this action takes: it proposes
   * nothing, it proposes a fix of the other kind (`apply` takes a rewrite,
   * `merge` a merge), or its fix is one the server does not take. Nothing of
   * the fix is said here.
   */
  faqAuditFixUnavailable: (action: "apply" | "merge") =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: `The finding has no fix to ${action}`,
      details: { action, reason: "fix_unavailable" },
    }),

  /**
   * An item the fix of a finding is about has a pending change, a draft or
   * one in review: it is resolved first (published, or discarded).
   */
  faqAuditPendingChange: (action: "apply" | "merge", itemId: string) =>
    new AppError({
      code: "FAQ_INVALID_STATE",
      message: "An item of the fix has a pending change: publish or discard it first",
      details: { action, reason: "pending_change", item_id: itemId },
    }),

  /**
   * The evaluation of the change being published asks for a confirmation:
   * its round is still on its way, ended with no result, shows a question
   * that got worse, or never ran. The publication goes on once the caller
   * confirms it. One fixed message, and ids and counts only: an error is
   * logged, so it never carries the text of a question, of an answer or of a
   * judge's sentence.
   */
  faqEvaluationConfirmationRequired: (details: {
    state: "running" | "failed" | "worse" | "missing";
    /** The round of the change; null when it has none. */
    run_id: string | null;
    /** The questions that passed before the round and fail in it; 0 unless `worse`. */
    worsened_count: number;
    /** Those questions, at most fifty; empty unless `worse`. */
    question_ids: string[];
  }) =>
    new AppError({
      code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
      message: "The evaluation of this change asks for a confirmation before it is published",
      details: {
        state: details.state,
        run_id: details.run_id,
        worsened_count: details.worsened_count,
        question_ids: [...details.question_ids],
      },
    }),

  internal: (message: string, cause?: unknown) =>
    new AppError({ code: "INTERNAL", message, cause, forceLogError: true }),

  /**
   * The appointment's status does not allow this action: a confirm of one
   * that is cancelled, a reschedule of one that is over. `status` is the
   * current one, read under the lock that decided. Ids and codes only.
   */
  appointmentInvalidState: (appointmentId: string, action: string, status: string) =>
    new AppError({
      code: "APPOINTMENT_INVALID_STATE",
      message: `The action ${action} is not allowed on an appointment that is ${status}`,
      details: { appointment_id: appointmentId, action, status },
    }),

  /**
   * The answer no longer waits for a person: it was sent, rejected, expired,
   * not delivered or cancelled. `state` is which, in the contract's words;
   * null for an execution that never waited (only the older routes say so).
   */
  approvalNotWaiting: (approvalId: string, state: string | null) =>
    new AppError({
      code: "APPROVAL_NOT_WAITING",
      message: "The answer is not waiting for approval",
      details: { approval_id: approvalId, state },
    }),

  /**
   * Another request is deciding this answer at this instant, or a sending of
   * it has no known end yet. Nothing was done for this request.
   * `retry_after_seconds` is said when the wait is known.
   */
  approvalBeingDecided: (approvalId: string, retryAfterSeconds?: number) =>
    new AppError({
      code: "APPROVAL_BEING_DECIDED",
      message: "The answer is being decided by another request",
      details: {
        approval_id: approvalId,
        ...(retryAfterSeconds !== undefined ? { retry_after_seconds: retryAfterSeconds } : {}),
      },
    }),

  /** The answer's conversation is in the team's hands: the AI's answer is not sent into it. */
  approvalConversationNotWithAi: (
    approvalId: string,
    conversationId: string,
    owner: "queue" | "person",
  ) =>
    new AppError({
      code: "APPROVAL_CONVERSATION_NOT_WITH_AI",
      message: "The conversation of this answer is no longer the AI's",
      details: { approval_id: approvalId, conversation_id: conversationId, owner },
    }),

  /** The customer wrote after the last message the person had seen. A count, never a text. */
  approvalConversationMoved: (approvalId: string, conversationId: string, newerMessages: number) =>
    new AppError({
      code: "APPROVAL_CONVERSATION_MOVED",
      message: "The customer wrote after the last message seen",
      details: {
        approval_id: approvalId,
        conversation_id: conversationId,
        newer_messages: newerMessages,
      },
    }),

  /**
   * The customer may have this answer already, by a try nobody confirmed, and
   * the request does not say that the person was told so. Nothing was booked
   * and nothing was sent.
   */
  approvalSendUnconfirmed: (approvalId: string) =>
    new AppError({
      code: "APPROVAL_SEND_UNCONFIRMED",
      message: "An earlier sending of this answer was not confirmed, and the person was not told",
      details: { approval_id: approvalId },
    }),

  /**
   * An action of the answer was not made, so nothing was sent and the answer
   * keeps waiting. `action` is the action in words (`book`, `move`, `cancel`,
   * `waitlist`, `charge`, `refund`, or `unknown`). `partial` says that another
   * action of the same answer had been made before this one was not: what
   * was made stays made.
   */
  approvalActionFailed: (details: {
    approvalId: string;
    action: string;
    reason: "slot_taken" | "not_possible";
    partial: boolean;
  }) =>
    new AppError({
      code: "APPROVAL_ACTION_FAILED",
      message: "An action of this answer was not made, so nothing was sent",
      details: {
        approval_id: details.approvalId,
        action: details.action,
        reason: details.reason,
        partial: details.partial,
      },
    }),

  /** The message cannot go: nothing was booked and nothing was sent. */
  messageCannotBeSent: (
    reason: "window_closed" | "no_recipient" | "channel_not_connected" | "empty_text",
    conversationId: string,
  ) =>
    new AppError({
      code: "MESSAGE_CANNOT_BE_SENT",
      message: "The message cannot be sent",
      details: { reason, conversation_id: conversationId },
    }),

  /** The conversation is not the team's: no person writes in it or gives it back. */
  conversationNotWithPeople: (conversationId: string, owner: "ai") =>
    new AppError({
      code: "CONVERSATION_NOT_WITH_PEOPLE",
      message: "The conversation is with the AI",
      details: { conversation_id: conversationId, owner },
    }),

  /** A message arrived after the last one the person had seen. A count, never a text. */
  conversationMoved: (conversationId: string, newerMessages: number) =>
    new AppError({
      code: "CONVERSATION_MOVED",
      message: "A message arrived after the last one seen",
      details: { conversation_id: conversationId, newer_messages: newerMessages },
    }),

  /**
   * The customer may have messages the conversation does not show, and the
   * request does not name every one of them as told to the person. How many it
   * leaves out; nothing was sent.
   */
  conversationSendUnconfirmed: (conversationId: string, untold: number) =>
    new AppError({
      code: "CONVERSATION_SEND_UNCONFIRMED",
      message: "The customer may have a message the person was not told of",
      details: { conversation_id: conversationId, untold_messages: untold },
    }),

  /**
   * The answer of the execution was sent, or may have been: running it again
   * would send another message as if nothing had left.
   */
  executionAnswerSent: (executionId: string, sending: "sent" | "unconfirmed") =>
    new AppError({
      code: "EXECUTION_ANSWER_SENT",
      message:
        sending === "sent"
          ? "The answer of this execution was already sent to the customer"
          : "The answer of this execution may have reached the customer",
      details: { execution_id: executionId, sending },
    }),

  /**
   * The channel refused the message a person wrote: nothing reached the
   * customer, unless a try of the same message before this one may have.
   */
  messageRefusedByChannel: (conversationId: string, sendUnconfirmed = false) =>
    new AppError({
      code: "MESSAGE_REFUSED_BY_CHANNEL",
      message: "The channel refused the message",
      details: {
        conversation_id: conversationId,
        ...(sendUnconfirmed ? { send_unconfirmed: true } : {}),
      },
    }),
};

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
