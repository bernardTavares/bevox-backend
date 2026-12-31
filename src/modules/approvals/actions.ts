/**
 * The actions of an answer that waits for approval: what each one would do,
 * in words a screen can show, and what stops the answer from being sent.
 *
 * An answer the AI prepared may carry actions beside its text: book, move or
 * cancel an appointment, put the customer on the waiting list. A person reads
 * what would be done before approving, and the text is sent only when every
 * action was made. The text says "it is booked": it must never reach the
 * customer when it is not.
 *
 * In words (`describeAgendaActions`). One entry for each action of the agenda
 * the answer proposes, in the order proposed:
 *
 *  - `type`: `book`, `move`, `cancel` or `waitlist`;
 *  - `runnable`: whether it can be made, by the same reading the seam that
 *    makes it uses (`src/modules/calendar/seam-context.ts`). Whether the slot
 *    is still free is not part of it: that is judged when the action is made;
 *  - `problem`: why not, in fixed words (`APPROVAL_ACTION_PROBLEMS`);
 *  - the service with its length and its price in cents, the professional
 *    (null in a booking for anyone available), the day and the time on the
 *    business's clock, and, for a move or a cancel, the appointment as it is
 *    now.
 *
 * An action that cannot be made carries its type and its problem and nothing
 * else. The proposal itself never leaves: not its parameters, which are
 * whatever a model wrote (a name and a phone among them), nor its key, nor
 * the customer. A reply, a charge and a refund are no action of the agenda
 * and have no entry.
 *
 * The waiting list is described by its type and by whether its seam can make
 * it, by the seam's own reading (`waitlistAddProblem`); nothing more of it is
 * answered here.
 *
 * What holds an approval (`approvalHold`). Every action that was not made,
 * but a reply: the answer is not sent, and the execution keeps waiting. The
 * reason is `slot_taken` when somebody took the slot, and `not_possible` for
 * everything else. Whoever sends an approved answer asks this first.
 *
 * This file holds no SQL and logs nothing.
 */
import {
  AGENDA_PROBLEMS,
  agendaActionType,
  readAgendaAction,
  type AgendaAction,
  type AgendaProfessionalRead,
  type AgendaServiceRead,
} from "@/modules/calendar/seam-context.js";
import { waitlistAddProblem } from "@/modules/calendar/waitlist/seam-tool.js";
import { proposalActionKind } from "@/modules/executions/complete-service.js";
import type { ProposalExecutionResult } from "@/modules/executions/seams.js";
import { storedPriceCents } from "@/modules/services/policy.js";

// ---------------------------------------------------------------------------
// The actions, in words
// ---------------------------------------------------------------------------

export type ApprovalActionType = "book" | "move" | "cancel" | "waitlist";

/** What the action does, as a screen names it; null for what is no action of the agenda. */
export function approvalActionType(action: string): ApprovalActionType | null {
  return action === "waitlist-add" ? "waitlist" : agendaActionType(action);
}

/**
 * Why an action cannot be made: the problems of the agenda's reading, and
 * `not_understood` for what the waiting list's seam cannot make of its
 * parameters.
 */
export const APPROVAL_ACTION_PROBLEMS = [...AGENDA_PROBLEMS, "not_understood"] as const;
export type ApprovalActionProblem = (typeof APPROVAL_ACTION_PROBLEMS)[number];

export interface ApprovalActionService {
  id: string;
  name: string;
  duration_minutes: number;
  /** In cents; null for a service with no price. */
  price_cents: number | null;
  currency: string;
}

export interface ApprovalActionProfessional {
  id: string;
  name: string;
}

/** An action of the agenda as a screen shows it. */
export interface ApprovalAction {
  type: ApprovalActionType;
  runnable: boolean;
  problem: ApprovalActionProblem | null;
  service: ApprovalActionService | null;
  /** Null in a booking for anyone available. */
  professional: ApprovalActionProfessional | null;
  /** The day the action books or moves to, `YYYY-MM-DD` on the business's clock. */
  date: string | null;
  /** Its time, `HH:MM`. */
  start_time: string | null;
  /** The appointment a move or a cancel changes, as it is now. */
  appointment: {
    id: string;
    date: string;
    start_time: string;
    professional: ApprovalActionProfessional;
  } | null;
}

const NOTHING = {
  service: null,
  professional: null,
  date: null,
  start_time: null,
  appointment: null,
} as const;

function serviceWords(service: AgendaServiceRead): ApprovalActionService {
  return {
    id: service.id,
    name: service.name,
    duration_minutes: service.durationMinutes,
    price_cents: storedPriceCents(service.priceAmount),
    currency: service.currency,
  };
}

function professionalWords(professional: AgendaProfessionalRead): ApprovalActionProfessional {
  return { id: professional.id, name: professional.name };
}

/** Field by field: nothing of the reading leaves but what is named here. */
function toApprovalAction(action: AgendaAction): ApprovalAction {
  if (!action.runnable) {
    return { type: action.type, runnable: false, problem: action.problem, ...NOTHING };
  }
  return {
    type: action.type,
    runnable: true,
    problem: null,
    service: action.service ? serviceWords(action.service) : null,
    professional: action.professional ? professionalWords(action.professional) : null,
    date: action.slot?.date ?? null,
    start_time: action.slot?.startTime ?? null,
    appointment: action.appointment
      ? {
          id: action.appointment.id,
          date: action.appointment.slot.date,
          start_time: action.appointment.slot.startTime,
          professional: professionalWords(action.appointment.professional),
        }
      : null,
  };
}

/**
 * What is already true of an action that can be made: the appointment this
 * same proposal made before (a booking, or the new one of a move), or, for a
 * cancel, that the appointment is cancelled already. Making it again writes
 * nothing. Null for an action not made yet, and for the waiting list.
 */
export interface ActionMade {
  /** The appointment the proposal made; null for a cancel. */
  appointmentId: string | null;
}

/** An action in words, and whether it was made already. */
export interface AnswerAction {
  words: ApprovalAction;
  made: ActionMade | null;
  /** The key of its proposal, to find what a decision recorded of it. Never answered. */
  key: string;
}

function madeOf(action: AgendaAction): ActionMade | null {
  if (!action.runnable) return null;
  if (action.repeatOf !== null) return { appointmentId: action.repeatOf };
  if (action.type === "cancel" && action.appointment?.status === "cancelled") {
    return { appointmentId: null };
  }
  return null;
}

export interface DescribeAgendaActionsInput {
  organizationId: string;
  /** The conversation of the execution: the customer of every booking is its customer. */
  conversationId: string;
  /** The proposals as the execution stores them. */
  proposals: ReadonlyArray<{ action: string; params: unknown; idempotency_key: string }>;
}

/**
 * The actions of the agenda an answer proposes, each in words and with
 * whether it was made already, in the order proposed. Reads only; writes
 * nothing.
 */
export async function readAnswerActions(
  input: DescribeAgendaActionsInput,
): Promise<AnswerAction[]> {
  const read: AnswerAction[] = [];
  for (const proposal of input.proposals) {
    const type = approvalActionType(proposal.action);
    if (type === null) continue;
    if (type === "waitlist") {
      const problem = await waitlistAddProblem(
        input.organizationId,
        proposal.params,
        proposal.idempotency_key,
        input.conversationId,
      );
      read.push({
        words: { type, runnable: problem === null, problem, ...NOTHING },
        made: null,
        key: proposal.idempotency_key,
      });
      continue;
    }
    const action = await readAgendaAction({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      proposal,
    });
    read.push({
      words: toApprovalAction(action),
      made: madeOf(action),
      key: proposal.idempotency_key,
    });
  }
  return read;
}

/**
 * The actions of the agenda an answer proposes, each in words, in the order
 * proposed. Reads only; writes nothing.
 */
export async function describeAgendaActions(
  input: DescribeAgendaActionsInput,
): Promise<ApprovalAction[]> {
  return (await readAnswerActions(input)).map((action) => action.words);
}

// ---------------------------------------------------------------------------
// What holds an approval
// ---------------------------------------------------------------------------

/** Why an approval is held: somebody took the slot, or the action cannot be made. */
export type ApprovalHoldReason = "slot_taken" | "not_possible";

export interface ApprovalHold {
  /** The action that was not made, by the name its proposal gave it. */
  action: string;
  reason: ApprovalHoldReason;
  /**
   * Whether another action of the same answer was made before this one was
   * not: the actions of an answer are not one transaction, and what was made
   * stays made.
   */
  partial: boolean;
}

/**
 * The action that holds the approval, or null when the answer can be sent.
 *
 * Every result that is not a success holds it, whatever its status, unless
 * the action is a reply (the text itself is the reply). An action this server
 * does not know holds it too: what it would have done is not known here. The
 * action named is the one that failed, not one that was only left out after
 * it (`not_run`).
 */
export function approvalHold(results: ProposalExecutionResult["results"]): ApprovalHold | null {
  const notMade = results.filter(
    (result) => result.status !== "success" && proposalActionKind(result.action) !== "reply",
  );
  const held = notMade.find((result) => result.reason !== "not_run") ?? notMade[0];
  if (!held) return null;
  return {
    action: held.action,
    reason: held.reason === "slot_taken" ? "slot_taken" : "not_possible",
    partial: results.some(
      (result) => result.status === "success" && proposalActionKind(result.action) !== "reply",
    ),
  };
}
