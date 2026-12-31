/**
 * Deciding an answer the AI prepared: approving (its text is sent as it is),
 * editing (another text is sent in its place) and rejecting (nothing is
 * sent). The older routes by execution and the routes of the approvals both
 * come here: one set of rules.
 *
 * What must hold, whatever happens to a request on the way:
 *
 *  - the customer never receives an answer twice, nor one nobody approved,
 *    nor one that says something was booked when it was not;
 *  - two people deciding at the same instant are one decision;
 *  - whoever decides has seen the customer's last message;
 *  - what is recorded is what happened.
 *
 * One decision at a time. A decision holds the answer's row from its first
 * statement to its last (`withAnswerLock`): the lock is taken without
 * waiting, so a second request at the same instant is told at once
 * (`APPROVAL_BEING_DECIDED`), and it is gone the moment its holder ends or
 * dies. The same lock keeps the expiry sweep and a staff action away from an
 * answer that is being sent.
 *
 * The steps of a sending, in this order, each stopping it with nothing sent:
 *
 *  1. the answer still waits, by its status and by the clock;
 *  2. nothing of it reached the channel already, and no earlier try at
 *     sending it may still be running at the gateway;
 *  3. its conversation is still the AI's;
 *  4. the customer did not write after the last message the person saw;
 *  5. the message can go: a text, a number, the channel connected, its
 *     window open. Asked before anything is booked. And, when an earlier try
 *     may have reached the customer, the person was told so: a second message
 *     is somebody's choice, never an accident, and one choice is one message
 *     however many times it is pressed;
 *  6. each action of the answer is made, unless the person left them out;
 *  7. the message is sent, once: a failure that may have delivered it is not
 *     tried again by the server;
 *  8. the status, the release of the conversation and the record of who
 *     decided are written together.
 *
 * Between 7 and 8 the message is with the customer and the answer still
 * says it waits. If the request dies there, what the delivery itself
 * recorded right after the gateway accepted the message tells the next
 * request (or the periodic sweep) that it was sent: the record is completed
 * and nothing is sent again (`settleSentAnswer`).
 *
 * The name of the message at the gateway is the answer's id. A choice to send
 * again over a doubt has a name of its own besides, since the gateway may
 * never send again under the first (`DeliveryInput.again`): the message
 * really goes, unless the gateway knows that one of before arrived. Then
 * nothing is sent, and what is recorded is the text the customer has, by who
 * wrote it.
 *
 * A try at sending is recorded before the gateway is called
 * (`execution.send_attempted`): it says who asked, and a try with no known
 * end holds every decision of the answer until the gateway cannot still be
 * running it.
 *
 * Where the answer stands is read once, under the lock, by the reading that
 * also tells a screen what may be done (`readAnswerStanding`), and judged by
 * the same rules: a decision refuses what the read said it would.
 *
 * No log line, audit event, error or answer of a write carries a text, a
 * name or a phone.
 */
import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import { mayStillRun } from "@/modules/channels/metaapi/send-codes.js";
import { clockAt } from "@/modules/conversations/clock.js";
import { requireMembership, takeConversation } from "@/modules/conversations/owner.js";
import {
  DELIVERY_FAILED_REASON,
  DELIVERY_UNCONFIRMED_REASON,
} from "@/modules/conversations/policy.js";
import { sendProblem } from "@/modules/conversations/reply-window.js";
import { recordedAfter } from "@/modules/conversations/thread.js";
import type { ConversationOwner } from "@/modules/conversations/waiting.js";
import {
  deliverToChannel,
  executeProposals,
  type EarlierText,
} from "@/modules/executions/seams.js";
import { settlePendingWindow } from "@/modules/orchestration/guard.js";
import { releaseConversationGuard } from "@/modules/orchestration/repository.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { localDayTime } from "@/shared/business-clock.js";
import { type AppError, errors, isAppError } from "@/shared/errors.js";
import { errorForLog } from "@/shared/error-log.js";
import { logger } from "@/shared/logger.js";

import { approvalHold } from "./actions.js";
import {
  MAX_SENDS_IN_FLIGHT,
  SENDING_KEY,
  actionOutcomes,
  actionWord,
  deliveryCodes,
  otherTexts,
  proposalsOf,
  sendInDoubtUntil,
  type ActionOutcome,
  type DecisionCaller,
  type SendingNote,
} from "./decide-policy.js";
import {
  finishAnswer,
  findSentNotRecorded,
  insertAnswerEvent,
  saveWaitingPayload,
  withAnswerLock,
  type DecideTx,
  type LockedAnswer,
  type SendAttempt,
  type SendEvidence,
} from "./decide.repository.js";
import { decisionMark, withDecision, type DecidingAuthor } from "./decision-record.js";
import { APPROVALS_MINIMUM, CONVERSATIONS_MODULE } from "./policy.js";
import { doubtOf, gatewayTimeoutMs, readAnswerStanding, type AnswerStanding } from "./standing.js";

// ---------------------------------------------------------------------------
// What a decision is asked and what it answers
// ---------------------------------------------------------------------------

export interface SendDecisionInput {
  organizationId: string;
  approvalId: string;
  caller: DecisionCaller;
  /** The text to send in the place of the AI's: an edit. */
  text?: string;
  /** Whether the answer's actions are made (`run`) or left out (`skip`). */
  actions: "run" | "skip";
  /**
   * The newest message the person had seen. Absent only on the older routes,
   * which never knew it: there the step is not asked.
   */
  lastSeenMessageId?: string;
  /**
   * The person was told that the customer may have this answer already, by a
   * try nobody confirmed. The older routes cannot say it, and so never send
   * over such a try.
   */
  unconfirmedSeen?: boolean;
  /**
   * The doubt the person was told of (`doubtOf`), when the screen names it:
   * any other is one they were not told of.
   */
  unconfirmedId?: string;
  /** The older routes by execution: an execution that never waited is their 409, not a 404. */
  olderRoute?: boolean;
}

export interface SendDecisionAnswer {
  id: string;
  /** `not_delivered`: the channel refused the message, and the conversation passed to the team. */
  state: "sent" | "not_delivered";
  actions: ActionOutcome[];
  conversation_owner: ConversationOwner;
  /**
   * Of `not_delivered`: a try before the one the channel refused may have
   * reached the customer. Of `sent`: another text of this answer may have.
   */
  send_unconfirmed: boolean;
  decided_at: string;
  decided_day: string;
  decided_time: string;
}

export interface RejectDecisionInput {
  organizationId: string;
  approvalId: string;
  caller: DecisionCaller;
  reasonCode: string;
  /** The person's own free detail: kept in the audit trail's reason, answered by no route. */
  reasonText?: string | null;
  lastSeenMessageId?: string;
  /** `take`: the person answers in the AI's place (see `rejectAnswer`). */
  then?: "take";
  olderRoute?: boolean;
}

export interface RejectDecisionAnswer {
  id: string;
  state: "rejected";
  next: "new_answer_coming" | "none" | "with_me";
  conversation_owner: ConversationOwner;
}

/** What the transaction of a decision ends with: an answer or a refusal, and what follows the commit. */
type Finish<A> = {
  /** The status written, to announce after the commit; absent when it did not change. */
  announce?: "done" | "error" | "rejected";
  /** Whether the conversation was released, so that what arrived meanwhile is settled. */
  released: boolean;
} & ({ answer: A; refusal?: undefined } | { refusal: AppError; answer?: undefined });

const refuse = (refusal: AppError): Finish<never> => ({ refusal, released: false });

// ---------------------------------------------------------------------------
// The sendings one process holds at once
// ---------------------------------------------------------------------------

let sendsInFlight = 0;

/** For tests: how many sendings this process holds now. */
export function sendsInFlightNow(): number {
  return sendsInFlight;
}

// ---------------------------------------------------------------------------
// Shared steps
// ---------------------------------------------------------------------------

function requireOperator(caller: DecisionCaller): void {
  if (!caller.atLeast("operator")) {
    throw errors.forbidden("This needs the organization role operator or above", {
      required_role: "operator",
    });
  }
}

/**
 * Completes the record of an answer whose message is already with the
 * channel and that still says it waits: the status, the release of the
 * conversation, the mark and the audit event, as the decision that sent it
 * would have written them. Who decided is who asked for the last try before
 * `before`; nobody is named when no try was recorded.
 */
async function recordSentEarlier(
  tx: DecideTx,
  answer: LockedAnswer,
  evidence: SendEvidence,
  attempt: SendAttempt | null,
  left: LeftInDoubt,
): Promise<Finish<never>> {
  const edited = attempt?.edited ?? false;
  const by: DecidingAuthor | null = attempt?.author ?? null;
  const { [SENDING_KEY]: _note, ...kept } = answer.resultPayload;
  const payload = withDecision(
    {
      ...kept,
      // The text that went, when it is known. Never the AI's for one that was edited.
      ...(evidence.text !== null
        ? { response_text: evidence.text }
        : edited
          ? { response_text: null }
          : {}),
      ...notedWith(left),
      delivery: { status: "sent", recovered: true },
    },
    decisionMark({
      action: edited ? "edited" : "approved",
      outcome: "sent",
      at: evidence.sentAt,
      by,
      actions: attempt?.actions ?? "run",
      recovered: true,
    }),
  );
  const ended = await finishAnswer(tx, {
    organizationId: answer.organizationId,
    approvalId: answer.id,
    status: "done",
    resultPayload: payload,
  });
  if (!ended) throw errors.internal("approval: an answer under its lock was not waiting");
  const released = await releaseConversationGuard(answer.id, "done", tx);
  await insertAnswerEvent(tx, {
    organizationId: answer.organizationId,
    approvalId: answer.id,
    action: edited ? "execution.edited" : "execution.approved",
    author: by ?? { kind: "system" },
    after: { final_status: "done", outcome: "sent", edited, recovered: true },
    // Dated when the message was sent, not when its record was completed.
    at: evidence.sentAt,
  });
  return {
    refusal: errors.approvalNotWaiting(answer.id, "sent"),
    announce: "done",
    released,
  };
}

/** What is still not known of an answer that was sent. */
interface LeftInDoubt {
  /** The newest try of all. */
  newest: { id: string } | null;
  /** The tries that may have delivered a text, the one that was sent aside. */
  tries: AnswerStanding["doubtful"];
}

/**
 * The note an answer that was sent keeps when more than one try may have
 * delivered it: a text the customer may have besides the one that was sent is
 * still told. Nothing when every try is accounted for.
 */
function notedWith({ newest, tries }: LeftInDoubt): Record<string, SendingNote> {
  if (tries.length === 0 || newest === null) return {};
  return {
    [SENDING_KEY]: {
      attempt_id: newest.id,
      in_doubt: false,
      unconfirmed: true,
      tries: Object.fromEntries(tries.map((one) => [one.id, one.text])),
    },
  };
}

/** Of an answer found sent: the try that left is proven, whatever was noted of it. */
const leftBesides = ({ attempts, doubtful, sentBy }: AnswerStanding): LeftInDoubt => ({
  newest: attempts[0] ?? null,
  tries: doubtful.filter((one) => one.id !== sentBy?.id),
});

/**
 * The first steps of every decision, under the lock: the execution is an
 * answer, nothing of it reached the channel already, and it still waits.
 * Answers the refusal, or where the answer stands for the later steps.
 */
async function openDecision(
  tx: DecideTx,
  answer: LockedAnswer,
  olderRoute: boolean,
): Promise<{ finish: Finish<never> } | { finish?: undefined; standing: AnswerStanding }> {
  const standing = await readAnswerStanding(tx, answer.organizationId, answer.id, answer.now);
  if (standing === null) {
    // An execution that never waited for a person is no answer at all.
    if (olderRoute) return { finish: refuse(errors.approvalNotWaiting(answer.id, null)) };
    throw errors.notFound("Approval", answer.id);
  }
  if (standing.sentUnrecorded) {
    // Its message is with the channel and its record still says it waits:
    // the record is completed, and nothing is sent again.
    return {
      finish: await recordSentEarlier(
        tx,
        answer,
        standing.sentUnrecorded,
        standing.sentBy,
        leftBesides(standing),
      ),
    };
  }
  if (standing.state !== "waiting") {
    return { finish: refuse(errors.approvalNotWaiting(answer.id, standing.state)) };
  }
  return { standing };
}

/** Step 2: no earlier try at sending the answer may still be running. Null when none may. */
function doubtRefusal(answer: LockedAnswer, standing: AnswerStanding): AppError | null {
  if (standing.sendInDoubtUntil === null) return null;
  const wait = Math.max(
    1,
    Math.ceil((standing.sendInDoubtUntil.getTime() - answer.now.getTime()) / 1000),
  );
  return errors.approvalBeingDecided(answer.id, wait);
}

/** Step 4: the person saw the customer's newest message. Null when they did. */
async function seenRefusal(
  tx: DecideTx,
  answer: LockedAnswer,
  lastSeenMessageId: string,
): Promise<AppError | null> {
  const seen = await recordedAfter(tx, {
    organizationId: answer.organizationId,
    conversationId: answer.conversationId,
    messageId: lastSeenMessageId,
  });
  if (!seen.known) {
    throw errors.invalidInput(
      "last_seen_message_id is not a message of this answer's conversation",
      { field: "last_seen_message_id" },
    );
  }
  if (seen.fromCustomer === 0) return null;
  return errors.approvalConversationMoved(answer.id, answer.conversationId, seen.fromCustomer);
}

/** After the commit: what arrived meanwhile is settled and the new status announced. */
async function afterCommit(
  organizationId: string,
  approvalId: string,
  finish: { announce?: string; released: boolean },
) {
  const pending = finish.released ? await settlePendingWindow(approvalId) : "none";
  if (finish.announce) void publishExecutionUpdated(organizationId, approvalId, finish.announce);
  return pending;
}

// ---------------------------------------------------------------------------
// Approve and edit
// ---------------------------------------------------------------------------

/**
 * Sends an answer: the AI's text, or the text given in its place. Refusals
 * are thrown as the errors the contract names; `not_delivered` is an answer,
 * not an error (the channel refused the message and the answer is over).
 */
export async function sendAnswer(input: SendDecisionInput): Promise<SendDecisionAnswer> {
  const { organizationId, approvalId, caller } = input;
  requireOperator(caller);
  if (sendsInFlight >= MAX_SENDS_IN_FLIGHT) {
    // The pool's connections are not all given to sendings: see `MAX_SENDS_IN_FLIGHT`.
    throw errors.rateLimited(2, "approval_sends");
  }
  sendsInFlight++;
  let finish: Finish<Omit<SendDecisionAnswer, "decided_day" | "decided_time">>;
  try {
    finish = await withAnswerLock({ organizationId, approvalId }, (tx, answer) =>
      sendUnderLock(tx, answer, input),
    );
  } finally {
    sendsInFlight--;
  }
  await afterCommit(organizationId, approvalId, finish);
  if (finish.refusal) throw finish.refusal;
  // The day and the time a read of the same answer shows: the business's
  // own zone, by the one conversion every answer of these routes uses.
  const decidedAt = new Date(finish.answer.decided_at);
  const local = localDayTime(decidedAt, (await clockAt(organizationId, decidedAt)).timezone);
  return { ...finish.answer, decided_day: local.day, decided_time: local.time };
}

/** The doubts over which this answer was already sent again by choice, the oldest first. */
const choicesOf = (attempts: readonly SendAttempt[]): string[] => [
  ...new Set(attempts.flatMap((one) => (one.again === null ? [] : [one.again])).reverse()),
];

/** The other texts of the answer that may have reached the customer, each with who wrote it. */
async function earlierTexts(
  tx: DecideTx,
  organizationId: string,
  { doubtful, attempts }: AnswerStanding,
  text: string,
): Promise<EarlierText[]> {
  const found: EarlierText[] = [];
  for (const one of otherTexts(doubtful, text)) {
    const tried = attempts.find((attempt) => attempt.id === one.tryId);
    found.push(
      tried?.edited && tried.author
        ? { ...one, writtenBy: await requireMembership(tx, organizationId, tried.author) }
        : one,
    );
  }
  return found;
}

async function sendUnderLock(
  tx: DecideTx,
  answer: LockedAnswer,
  input: SendDecisionInput,
): Promise<Finish<Omit<SendDecisionAnswer, "decided_day" | "decided_time">>> {
  const { organizationId, approvalId, caller } = input;
  const proposals = proposalsOf(answer.resultPayload);

  // Step 1, and the record of an answer already sent.
  const opened = await openDecision(tx, answer, input.olderRoute === true);
  if (opened.finish) return opened.finish;
  const { standing } = opened;
  const { attempts } = standing;

  // An answer that charges or refunds is decided by an admin.
  if (standing.kind === "money" && !caller.atLeast(APPROVALS_MINIMUM.decide_money)) {
    throw errors.forbidden("An answer that charges or refunds needs the organization role admin", {
      required_role: APPROVALS_MINIMUM.decide_money,
    });
  }

  // Step 2.
  const held = doubtRefusal(answer, standing);
  if (held) return refuse(held);

  // Step 3.
  if (standing.owner !== "ai") {
    return refuse(
      errors.approvalConversationNotWithAi(approvalId, answer.conversationId, standing.owner),
    );
  }

  // Step 4.
  if (input.lastSeenMessageId !== undefined) {
    const moved = await seenRefusal(tx, answer, input.lastSeenMessageId);
    if (moved) return refuse(moved);
  }

  // Step 5, by the rule that tells a screen whether the answer can be sent,
  // over the reading the delivery itself uses.
  const edited = input.text !== undefined;
  const text = input.text ?? standing.text ?? "";
  const notSendable = sendProblem({ ...standing.delivery, text });
  if (notSendable) return refuse(errors.messageCannotBeSent(notSendable, answer.conversationId));
  // Under the lock, so that a doubt that began after the person's screen was
  // read is asked about too. Last, so that who says yes is not then refused.
  const doubt = doubtOf(standing);
  const told =
    input.unconfirmedId === undefined
      ? input.unconfirmedSeen === true
      : input.unconfirmedId === doubt?.id;
  if (doubt && !told) return refuse(errors.approvalSendUnconfirmed(approvalId));
  // An edited text is its writer's, and the conversation keeps it as theirs.
  const writtenBy = edited ? await requireMembership(tx, organizationId, caller.author) : undefined;

  // Step 6. What was made is kept on the answer whatever comes next.
  let payload = answer.resultPayload;
  if (input.actions === "run" && proposals.length > 0) {
    const proposalExecution = await executeProposals({
      organizationId,
      executionId: approvalId,
      conversationId: answer.conversationId,
      proposals,
      author: caller.author,
      ...(caller.loginId ? { approverClerkUserId: caller.loginId } : {}),
    });
    payload = { ...payload, proposal_execution: proposalExecution };
    const hold = approvalHold(proposalExecution.results);
    if (hold) {
      await saveWaitingPayload(tx, approvalId, payload);
      return refuse(
        errors.approvalActionFailed({
          approvalId,
          action: actionWord(hold.action),
          reason: hold.reason,
          partial: hold.partial,
        }),
      );
    }
  }

  // Step 7. The try is recorded first, on its own: it outlives this request.
  const attempt = await insertAnswerEvent(null, {
    organizationId,
    approvalId,
    action: "execution.send_attempted",
    author: caller.author,
    after: { edited, actions: input.actions, ...(doubt?.id ? { again: doubt.id } : {}) },
  });
  const earlier = await earlierTexts(tx, organizationId, standing, text);
  const delivery = await deliverToChannel({
    organizationId,
    conversationId: answer.conversationId,
    responseText: text,
    executionId: approvalId,
    retryOn: "not_sent_only",
    ...(writtenBy === undefined ? {} : { writtenBy }),
    // The choices before this one, and this one: each has its own name.
    ...(doubt?.id ? { again: [...choicesOf(attempts), doubt.id] } : {}),
    ...(earlier.length > 0 ? { earlier } : {}),
  });
  // What is not known of an earlier try stays not known when this one sends
  // nothing. `left` is the text this try may have delivered; null for one
  // that is not known.
  const noteOf = (end: { in_doubt: boolean; left?: string | null }): SendingNote => ({
    attempt_id: attempt.id,
    in_doubt: end.in_doubt,
    unconfirmed: end.left !== undefined || standing.sendUnconfirmed,
    tries: Object.fromEntries([
      ...standing.doubtful.map((one) => [one.id, one.text] as const),
      ...(end.left === undefined ? [] : [[attempt.id, end.left] as const]),
    ]),
  });

  if (delivery.status === "sent" && delivery.earlier_try_id !== undefined) {
    // The gateway knows that an earlier try arrived, with another text: that
    // is what the customer has, and nothing was sent now. The answer is
    // recorded as sent, by who asked for that try.
    const left = attempts.find((one) => one.id === delivery.earlier_try_id) ?? null;
    const arrived = standing.doubtful.find((one) => one.id === left?.id)?.text ?? null;
    return recordSentEarlier(
      tx,
      { ...answer, resultPayload: payload },
      { sentAt: left?.at ?? answer.now, text: arrived },
      left,
      { newest: attempt, tries: standing.doubtful.filter((one) => one.text !== arrived) },
    );
  }

  // The gateway holds every name of this answer with a text that is not known
  // here: this one did not go, and whether the other did cannot be told.
  const nameHeld =
    delivery.status === "failed_rejected" && delivery.error_code === "IDEMPOTENCY_CONFLICT";
  if (
    delivery.status === "failed_retryable_exhausted" ||
    (delivery.status === "failed_rejected" && nameHeld)
  ) {
    // The gateway did not confirm the message. Nothing is recorded as sent
    // and the answer keeps waiting, with what is not known of it: whether the
    // request may still be running there, and whether the message left.
    const note = noteOf({
      in_doubt: delivery.send_unconfirmed === true && mayStillRun(delivery.error_code),
      ...(nameHeld ? { left: null } : delivery.send_unconfirmed ? { left: text } : {}),
    });
    await saveWaitingPayload(tx, approvalId, { ...payload, [SENDING_KEY]: note });
    const until = sendInDoubtUntil({
      lastAttempt: attempt,
      note,
      gatewayTimeoutMs: gatewayTimeoutMs(),
    });
    const wait = until === null ? 0 : Math.ceil((until.getTime() - Date.now()) / 1000);
    return refuse(
      errors.upstreamUnavailable(
        undefined,
        // The person is told when the message may have left all the same.
        note.unconfirmed
          ? { send_unconfirmed: true, ...(wait > 0 ? { retry_after_seconds: wait } : {}) }
          : undefined,
      ),
    );
  }

  if (delivery.status !== "sent" && delivery.status !== "failed_rejected") {
    // The delivery found, after step 5, that the message cannot go.
    await saveWaitingPayload(tx, approvalId, {
      ...payload,
      [SENDING_KEY]: noteOf({ in_doubt: false }),
    });
    if (delivery.status === "skipped_organization_disabled") {
      return refuse(errors.organizationDisabled(organizationId));
    }
    return refuse(
      errors.messageCannotBeSent(
        delivery.status === "skipped_empty_text"
          ? "empty_text"
          : delivery.status === "skipped_missing_recipient"
            ? "no_recipient"
            : "channel_not_connected",
        answer.conversationId,
      ),
    );
  }

  // Step 8: sent, or refused by the channel. Either way the answer is over.
  const sent = delivery.status === "sent";
  const decidedAt = new Date();
  // One before this may have arrived, and is not forgotten: when this one was
  // refused, any; when it was sent, one with another text.
  const besides = standing.doubtful.filter((one) => one.text !== text);
  const unconfirmed = sent ? besides.length > 0 : standing.sendUnconfirmed;
  const { [SENDING_KEY]: _note, ...kept } = payload;
  const finalPayload = withDecision(
    {
      ...kept,
      response_text: text,
      delivery: deliveryCodes(delivery),
      ...(sent
        ? notedWith({ newest: attempt, tries: standing.doubtful })
        : { [SENDING_KEY]: noteOf({ in_doubt: false }) }),
    },
    decisionMark({
      action: edited ? "edited" : "approved",
      outcome: sent ? "sent" : "not_delivered",
      at: decidedAt,
      by: caller.author,
      actions: input.actions,
    }),
  );
  const status = sent ? "done" : "error";
  const ended = await finishAnswer(tx, {
    organizationId,
    approvalId,
    status,
    resultPayload: finalPayload,
  });
  if (!ended) throw errors.internal("approval: an answer under its lock was not waiting");
  // The channel refused the message: a person takes the conversation, while
  // the AI still has it. Before the release, so that what the customer wrote
  // meanwhile is left for that person and not dispatched to the AI.
  let owner: ConversationOwner = standing.owner;
  if (!sent) {
    const handedOff = await handoffAiConversationToQueue(
      {
        organizationId,
        conversationId: answer.conversationId,
        executionId: approvalId,
        action: "conversation.handoff_execution_failed",
        // Why the team gets it: that it failed, or that nobody knows.
        reason: unconfirmed ? DELIVERY_UNCONFIRMED_REASON : DELIVERY_FAILED_REASON,
      },
      tx,
    );
    if (handedOff) owner = "queue";
  }
  const released = await releaseConversationGuard(approvalId, status, tx);
  await insertAnswerEvent(tx, {
    organizationId,
    approvalId,
    action: edited ? "execution.edited" : "execution.approved",
    author: caller.author,
    after: {
      final_status: status,
      outcome: sent ? "sent" : "not_delivered",
      edited,
      actions: input.actions,
      delivery_status: delivery.status,
      ...(unconfirmed ? { send_unconfirmed: true } : {}),
    },
  });
  return {
    answer: {
      id: approvalId,
      state: sent ? "sent" : "not_delivered",
      actions: actionOutcomes(proposals, finalPayload),
      conversation_owner: owner,
      send_unconfirmed: unconfirmed,
      decided_at: decidedAt.toISOString(),
    },
    announce: status,
    released,
  };
}

// ---------------------------------------------------------------------------
// Reject
// ---------------------------------------------------------------------------

/**
 * Discards an answer: nothing is sent and nothing is booked. Possible
 * whenever the answer waits, also with its conversation in the team's hands
 * and with the channel's window closed.
 *
 * `then: "take"` (the person answers in the AI's place) asks the
 * `conversations` module of the caller, and puts the conversation in the
 * caller's name in the same transaction: rejecting without taking would hand
 * the customer back to the AI while the person believes the conversation is
 * theirs. What the customer wrote meanwhile is then the person's to answer,
 * and the AI is not called. A conversation already in another person's name
 * stays there.
 */
export async function rejectAnswer(input: RejectDecisionInput): Promise<RejectDecisionAnswer> {
  const { organizationId, approvalId, caller } = input;
  requireOperator(caller);
  if (input.then === "take") {
    if (!caller.hasModule(CONVERSATIONS_MODULE)) {
      throw errors.forbidden("Taking a conversation needs the conversations module", {
        module: CONVERSATIONS_MODULE,
      });
    }
  }

  const finish = await withAnswerLock(
    { organizationId, approvalId },
    async (tx, answer): Promise<Finish<{ owner: ConversationOwner; mine: boolean }>> => {
      const opened = await openDecision(tx, answer, input.olderRoute === true);
      if (opened.finish) return opened.finish;
      const { standing } = opened;

      const held = doubtRefusal(answer, standing);
      if (held) return refuse(held);

      if (input.lastSeenMessageId !== undefined) {
        const moved = await seenRefusal(tx, answer, input.lastSeenMessageId);
        if (moved) return refuse(moved);
      }

      // A try at sending this answer has no known end and nothing cleared it
      // up: the customer may have the message. The rejection says so in its
      // record, and a read of the answer goes on saying it.
      const unconfirmed = standing.sendUnconfirmed;
      const ended = await finishAnswer(tx, {
        organizationId,
        approvalId,
        status: "rejected",
        resultPayload: withDecision(
          answer.resultPayload,
          decisionMark({
            action: "rejected",
            outcome: "rejected",
            at: new Date(),
            by: caller.author,
            reasonCode: input.reasonCode,
          }),
        ),
      });
      if (!ended) throw errors.internal("approval: an answer under its lock was not waiting");
      const taken =
        input.then === "take"
          ? await takeConversation(tx, {
              organizationId,
              conversationId: answer.conversationId,
              author: caller.author,
              membershipId: await requireMembership(tx, organizationId, caller.author),
              fromAi: true,
              executionId: approvalId,
            })
          : { owner: standing.owner, mine: false };
      // Rejected is terminal: the conversation is freed. Unless the person
      // took it, its owner does not change, so the AI answers what the
      // customer wrote meanwhile, or the customer's next message.
      const released = await releaseConversationGuard(approvalId, "rejected", tx);
      await insertAnswerEvent(tx, {
        organizationId,
        approvalId,
        action: "execution.rejected",
        author: caller.author,
        reason: input.reasonText ?? null,
        after: {
          final_status: "rejected",
          reason_code: input.reasonCode,
          ...(unconfirmed ? { send_unconfirmed: true } : {}),
        },
      });
      return {
        answer: taken,
        announce: "rejected",
        released,
      };
    },
  );
  const pending = await afterCommit(organizationId, approvalId, finish);
  if (finish.refusal) throw finish.refusal;
  return {
    id: approvalId,
    state: "rejected",
    next: finish.answer.mine ? "with_me" : pending === "dispatched" ? "new_answer_coming" : "none",
    conversation_owner: finish.answer.owner,
  };
}

// ---------------------------------------------------------------------------
// The sweep: an answer that was sent and still says it waits
// ---------------------------------------------------------------------------

/**
 * Completes the record of one answer whose message is with the channel. For
 * the periodic sweep: no person is asked. True when the record was
 * completed; false when the answer is being decided right now, no longer
 * waits, or has no proof of a sending after all.
 */
export async function settleSentAnswer(
  organizationId: string,
  approvalId: string,
): Promise<boolean> {
  let finish: Finish<never> | null;
  try {
    finish = await withAnswerLock({ organizationId, approvalId }, async (tx, answer) => {
      if (answer.status !== "waiting_approval") return null;
      const standing = await readAnswerStanding(tx, organizationId, approvalId, answer.now);
      if (!standing?.sentUnrecorded) return null;
      return recordSentEarlier(
        tx,
        answer,
        standing.sentUnrecorded,
        standing.sentBy,
        leftBesides(standing),
      );
    });
  } catch (err) {
    // Being decided at this instant: whoever decides it completes the record.
    if (isAppError(err) && err.code === "APPROVAL_BEING_DECIDED") return false;
    throw err;
  }
  if (finish === null) return false;
  await afterCommit(organizationId, approvalId, finish);
  return true;
}

/**
 * Completes the record of every answer that was sent and still says it
 * waits, before the sweep expires what nobody decided: an answer that was
 * sent must never end as expired. One answer that fails does not stop the
 * others; the failure is a log line with ids and the error's class.
 */
export async function settleSentAnswers(limit = 100): Promise<number> {
  let settled = 0;
  for (const answer of await findSentNotRecorded(limit)) {
    try {
      if (await settleSentAnswer(answer.organizationId, answer.id)) settled++;
    } catch (err) {
      logger().error(
        { err: errorForLog(err), execution_id: answer.id },
        "approval: a sent answer's record could not be completed",
      );
    }
  }
  return settled;
}
