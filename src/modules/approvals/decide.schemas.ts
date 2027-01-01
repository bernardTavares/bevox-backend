/**
 * What the three decisions of the approvals take and answer: the bodies of
 * `POST …/approvals/:id/approve`, `/edit` and `/reject`, strict (an unknown
 * field is 400), and their answers, built field by field.
 *
 * The answer of a decision carries no text and no name: it is kept for a day
 * to answer a repeat of the same `Idempotency-Key`.
 */
import { z } from "zod";

import type { components } from "@/types/api.js";

import type { RejectDecisionAnswer, SendDecisionAnswer } from "./decide.js";

/** The path of a decision: the answer's id, which is its execution's. */
export const decisionParamsSchema = z.object({ id: z.string().uuid() });

const lastSeenMessageId = z.string().uuid();
const actions = z.enum(["run", "skip"]).default("run");
/** Said by a screen that told the person the customer may have the answer already. */
const sendUnconfirmedSeen = z.boolean().default(false);
/** Which doubt the screen told the person of (`send_unconfirmed_id` of the read). */
const sendUnconfirmedId = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase())
  .optional();

/** The longest text of one message of the channel. */
export const MESSAGE_TEXT_MAX = 4096;

export const approveBodySchema = z
  .object({
    last_seen_message_id: lastSeenMessageId,
    actions,
    send_unconfirmed_seen: sendUnconfirmedSeen,
    send_unconfirmed_id: sendUnconfirmedId,
  })
  .strict();

export const editBodySchema = z
  .object({
    last_seen_message_id: lastSeenMessageId,
    // Sent as it is written; a text with nothing but white space is refused.
    text: z
      .string()
      .min(1)
      .max(MESSAGE_TEXT_MAX)
      .refine((text) => text.trim().length > 0, "text must not be blank"),
    actions,
    send_unconfirmed_seen: sendUnconfirmedSeen,
    send_unconfirmed_id: sendUnconfirmedId,
  })
  .strict();

/** Why an answer is rejected, in fixed words. */
export const REJECT_REASON_CODES = [
  "wrong_information",
  "wrong_tone",
  "missing_context",
  "customer_wrote_again",
  "window_closed",
  "conversation_with_people",
  "answer_myself",
  "other",
] as const;

export const REJECT_REASON_TEXT_MAX = 500;

export const rejectBodySchema = z
  .object({
    last_seen_message_id: lastSeenMessageId,
    reason_code: z.enum(REJECT_REASON_CODES),
    // Trimmed; blank is refused.
    reason_text: z.string().trim().min(1).max(REJECT_REASON_TEXT_MAX).optional(),
    then: z.enum(["take"]).optional(),
  })
  .strict();

export type ApproveBody = z.infer<typeof approveBodySchema>;
export type EditBody = z.infer<typeof editBodySchema>;
export type RejectBody = z.infer<typeof rejectBodySchema>;

type ApprovalDecision = components["schemas"]["ApprovalDecision"];
type ApprovalRejection = components["schemas"]["ApprovalRejection"];

/** The answer of an approval or an edit, field by field. */
export function toApprovalDecision(answer: SendDecisionAnswer): ApprovalDecision {
  return {
    id: answer.id,
    state: answer.state,
    actions: answer.actions.map((action) => ({
      type: action.type,
      outcome: action.outcome,
      appointment_id: action.appointment_id,
    })),
    conversation_owner: answer.conversation_owner,
    send_unconfirmed: answer.send_unconfirmed,
    decided_at: answer.decided_at,
    decided_day: answer.decided_day,
    decided_time: answer.decided_time,
  };
}

/** The answer of a rejection, field by field. */
export function toApprovalRejection(answer: RejectDecisionAnswer): ApprovalRejection {
  return {
    id: answer.id,
    state: answer.state,
    next: answer.next,
    conversation_owner: answer.conversation_owner,
  };
}
