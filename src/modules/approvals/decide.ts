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
 *     window open. Asked before anything is booked;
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
 * A try at sending is recorded before the gateway is called
 * (`execution.send_attempted`): it says who asked, and a try with no known
 * end holds every decision of the answer until the gateway cannot still be
 * running it.
 *
 * No log line, audit event, error or answer of a write carries a text, a
 * name or a phone.
 */
import { env } from "@/config/env.js";
import { handoffAiConversationToQueue } from "@/integration/harness-callbacks.repository.js";
import {
  findExecutionDeliveryContext,
  findMetaApiTenant,
} from "@/modules/channels/metaapi/repository.js";
import { deliverToChannel, executeProposals } from "@/modules/executions/seams.js";
import { settlePendingWindow } from "@/modules/orchestration/guard.js";
import { releaseConversationGuard } from "@/modules/orchestration/repository.js";
import { publishExecutionUpdated } from "@/modules/realtime/publish.js";
import { type AppError, errors, isAppError } from "@/shared/errors.js";
import { errorForLog } from "@/shared/error-log.js";
import { logger } from "@/shared/logger.js";

import { approvalHold } from "./actions.js";
import {
  CONVERSATIONS_MODULE,
  MAX_SENDS_IN_FLIGHT,
  SENDING_KEY,
  actionOutcomes,
  actionWord,
  answerKind,
  deliveryCodes,
  ownerWord,
  preparedTextOf,
  proposalsOf,
  readSendingNote,
  sendInDoubtUntil,
  whyNotSendable,
  type ActionOutcome,
  type ConversationOwnerWord,
  type DecisionCaller,
  type SendingNote,
} from "./decide-policy.js";
import {
  finishAnswer,
  findSentNotRecorded,
  insertAnswerEvent,
  readBusinessClock,
  readConversation,
  readLastCustomerMessageAt,
  readSeen,
  readSendAttempts,
  readSendEvidence,
  saveWaitingPayload,
  withAnswerLock,
  type AnswerConversation,
  type DecideTx,
  type LockedAnswer,
  type SendAttempt,
  type SendEvidence,
} from "./decide.repository.js";
import {
  approvalStateOf,
  decisionMark,
  withDecision,
  type ApprovalState,
  type DecidingAuthor,
} from "./decision-record.js";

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
  /** The older routes by execution: an execution that never waited is their 409, not a 404. */
  olderRoute?: boolean;
}

export interface SendDecisionAnswer {
  id: string;
  /** `not_delivered`: the channel refused the message, and the conversation passed to the team. */
  state: "sent" | "not_delivered";
  actions: ActionOutcome[];
  conversation_owner: ConversationOwnerWord;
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
  /** `take`: the person answers in the AI's place. Not made yet (see `rejectAnswer`). */
  then?: "take";
  olderRoute?: boolean;
}

export interface RejectDecisionAnswer {
  id: string;
  state: "rejected";
  next: "new_answer_coming" | "none" | "with_me";
  conversation_owner: ConversationOwnerWord;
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

function gatewayTimeoutMs(): number {
  const parsed = Number.parseInt(env().META_API_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 12_000;
}

function stateOf(answer: LockedAnswer): ApprovalState | null {
  return approvalStateOf({
    status: answer.status,
    completedAt: answer.completedAt,
    resultPayload: answer.resultPayload,
    expiredByClock: answer.expiredByClock,
  });
}

async function conversationOf(tx: DecideTx, answer: LockedAnswer): Promise<AnswerConversation> {
  const conversation = await readConversation(tx, answer.organizationId, answer.conversationId);
  if (!conversation) throw errors.internal("approval: the conversation of an answer was not found");
  return conversation;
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
): Promise<Finish<never>> {
  const edited = attempt?.edited ?? false;
  const by: DecidingAuthor | null = attempt?.author ?? null;
  const { [SENDING_KEY]: _note, ...kept } = answer.resultPayload;
  const payload = withDecision(
    {
      ...kept,
      // The text that went, when the conversation kept it.
      ...(evidence.text !== null ? { response_text: evidence.text } : {}),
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

/**
 * The steps every decision starts with, under the lock: the answer waits,
 * nothing of it reached the channel already, and no try at sending it may
 * still be running. Answers the refusal, or what the later steps need.
 */
async function openDecision(
  tx: DecideTx,
  answer: LockedAnswer,
  olderRoute: boolean,
): Promise<
  | { finish: Finish<never> }
  | { finish?: undefined; conversation: AnswerConversation; attempts: SendAttempt[] }
> {
  const state = stateOf(answer);
  if (state === null) {
    // An execution that never waited for a person is no answer at all.
    if (olderRoute) return { finish: refuse(errors.approvalNotWaiting(answer.id, null)) };
    throw errors.notFound("Approval", answer.id);
  }
  const conversation = await conversationOf(tx, answer);
  const attempts = await readSendAttempts(tx, answer.organizationId, answer.id);

  if (answer.status === "waiting_approval") {
    // Asked before the clock: an answer that was sent is sent, not expired.
    const evidence = await readSendEvidence(tx, {
      organizationId: answer.organizationId,
      approvalId: answer.id,
      conversationKey: conversation.conversationKey,
    });
    if (evidence) {
      return { finish: await recordSentEarlier(tx, answer, evidence, attempts[0] ?? null) };
    }
  }
  if (state !== "waiting") return { finish: refuse(errors.approvalNotWaiting(answer.id, state)) };

  const lastAttempt = attempts[0] ?? null;
  const doubtUntil = sendInDoubtUntil({
    lastAttempt,
    note: readSendingNote(answer.resultPayload),
    gatewayTimeoutMs: gatewayTimeoutMs(),
  });
  if (doubtUntil !== null && doubtUntil.getTime() > answer.now.getTime()) {
    const wait = Math.max(1, Math.ceil((doubtUntil.getTime() - answer.now.getTime()) / 1000));
    return { finish: refuse(errors.approvalBeingDecided(answer.id, wait)) };
  }
  return { conversation, attempts };
}

/** Step 4: the person saw the customer's newest message. Null when they did. */
async function seenRefusal(
  tx: DecideTx,
  answer: LockedAnswer,
  conversation: AnswerConversation,
  lastSeenMessageId: string,
): Promise<AppError | null> {
  const unknown = errors.invalidInput(
    "last_seen_message_id is not a message of this answer's conversation",
    { field: "last_seen_message_id" },
  );
  if (conversation.conversationKey === null) throw unknown;
  const seen = await readSeen(tx, conversation.conversationKey, lastSeenMessageId);
  if (!seen.known) throw unknown;
  if (seen.newerFromCustomer === 0) return null;
  return errors.approvalConversationMoved(answer.id, answer.conversationId, seen.newerFromCustomer);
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
    finish = await withAnswerLock(
      { organizationId, approvalId, ttlHours: env().AI_SUGGESTION_TTL_HOURS },
      (tx, answer) => sendUnderLock(tx, answer, input),
    );
  } finally {
    sendsInFlight--;
  }
  await afterCommit(organizationId, approvalId, finish);
  if (finish.refusal) throw finish.refusal;
  const clock = await readBusinessClock(organizationId, new Date(finish.answer.decided_at));
  return { ...finish.answer, decided_day: clock.day, decided_time: clock.time };
}

async function sendUnderLock(
  tx: DecideTx,
  answer: LockedAnswer,
  input: SendDecisionInput,
): Promise<Finish<Omit<SendDecisionAnswer, "decided_day" | "decided_time">>> {
  const { organizationId, approvalId, caller } = input;
  const proposals = proposalsOf(answer.resultPayload);

  // An answer that charges or refunds is decided by an admin. Asked of an
  // answer only: an execution that never waited is refused below as none.
  if (stateOf(answer) !== null && answerKind(proposals) === "money" && !caller.atLeast("admin")) {
    throw errors.forbidden("An answer that charges or refunds needs the organization role admin", {
      required_role: "admin",
    });
  }

  // Steps 1 and 2.
  const opened = await openDecision(tx, answer, input.olderRoute === true);
  if (opened.finish) return opened.finish;
  const { conversation, attempts } = opened;

  // Step 3.
  if (conversation.ownerType !== "ai") {
    return refuse(
      errors.approvalConversationNotWithAi(
        approvalId,
        answer.conversationId,
        ownerWord(conversation.ownerType) === "queue" ? "queue" : "person",
      ),
    );
  }

  // Step 4.
  if (input.lastSeenMessageId !== undefined) {
    const moved = await seenRefusal(tx, answer, conversation, input.lastSeenMessageId);
    if (moved) return refuse(moved);
  }

  // Step 5, by the same reading the delivery itself uses.
  const edited = input.text !== undefined;
  const text = input.text ?? preparedTextOf(answer.resultPayload);
  const context = await findExecutionDeliveryContext(approvalId);
  const tenant = await findMetaApiTenant(organizationId);
  const lastCustomerMessageAt =
    conversation.conversationKey === null
      ? null
      : await readLastCustomerMessageAt(tx, conversation.conversationKey);
  const notSendable = whyNotSendable(
    {
      text,
      channel: context?.provider ?? null,
      channelConnected: tenant !== null && conversation.channelStatus === "connected",
      hasRecipient: Boolean(context?.customerPhone),
      lastCustomerMessageAt,
    },
    answer.now,
  );
  if (notSendable) return refuse(errors.messageCannotBeSent(notSendable, answer.conversationId));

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
    after: { edited, actions: input.actions },
  });
  const delivery = await deliverToChannel({
    organizationId,
    conversationId: answer.conversationId,
    responseText: text,
    executionId: approvalId,
    retryOn: "not_sent_only",
  });
  const note = (inDoubt: boolean): SendingNote => ({ attempt_id: attempt.id, in_doubt: inDoubt });

  if (delivery.status === "failed_rejected" && delivery.error_code === "IDEMPOTENCY_CONFLICT") {
    // The gateway holds this answer's key with another text: an earlier try
    // was delivered, with that text. Nothing was sent now, and nothing more
    // will be: the answer is recorded as sent, by who asked for that try.
    return recordSentEarlier(
      tx,
      { ...answer, resultPayload: payload },
      { sentAt: attempts[0]?.at ?? answer.now, text: null },
      attempts[0] ?? null,
    );
  }

  if (delivery.status === "failed_retryable_exhausted") {
    // The gateway did not confirm the message. Nothing is recorded as sent
    // and the answer keeps waiting. With no word at all from the gateway the
    // request may still be running there: the try stays in doubt.
    const inDoubt = delivery.error_code === "UNKNOWN";
    await saveWaitingPayload(tx, approvalId, { ...payload, [SENDING_KEY]: note(inDoubt) });
    const wait = inDoubt
      ? Math.ceil(
          (sendInDoubtUntil({
            lastAttempt: attempt,
            note: note(true),
            gatewayTimeoutMs: gatewayTimeoutMs(),
          })!.getTime() -
            Date.now()) /
            1000,
        )
      : 0;
    return refuse(
      errors.upstreamUnavailable(undefined, wait > 0 ? { retry_after_seconds: wait } : undefined),
    );
  }

  if (delivery.status !== "sent" && delivery.status !== "failed_rejected") {
    // The delivery found, after step 5, that the message cannot go.
    await saveWaitingPayload(tx, approvalId, { ...payload, [SENDING_KEY]: note(false) });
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
  const { [SENDING_KEY]: _note, ...kept } = payload;
  const finalPayload = withDecision(
    { ...kept, response_text: text, delivery: deliveryCodes(delivery) },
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
  let owner = ownerWord(conversation.ownerType);
  if (!sent) {
    const handedOff = await handoffAiConversationToQueue(
      {
        organizationId,
        conversationId: answer.conversationId,
        executionId: approvalId,
        action: "conversation.handoff_execution_failed",
        reason: "delivery_failed",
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
    },
  });
  return {
    answer: {
      id: approvalId,
      state: sent ? "sent" : "not_delivered",
      actions: actionOutcomes(proposals, finalPayload),
      conversation_owner: owner,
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
 * `conversations` module of the caller, and is not made yet: putting a
 * conversation in a person's name belongs to the conversations' own writes.
 * Until those exist it is refused with 501 `NOT_IMPLEMENTED` and nothing is
 * rejected: rejecting without taking would hand the customer back to the AI
 * while the person believes the conversation is theirs.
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
    throw errors.notImplemented("Taking the conversation of a rejected answer", { then: "take" });
  }

  const finish = await withAnswerLock(
    { organizationId, approvalId, ttlHours: env().AI_SUGGESTION_TTL_HOURS },
    async (tx, answer): Promise<Finish<{ owner: ConversationOwnerWord }>> => {
      const opened = await openDecision(tx, answer, input.olderRoute === true);
      if (opened.finish) return opened.finish;
      const { conversation, attempts } = opened;

      if (input.lastSeenMessageId !== undefined) {
        const moved = await seenRefusal(tx, answer, conversation, input.lastSeenMessageId);
        if (moved) return refuse(moved);
      }

      // A try at sending this answer ended with no word from the gateway and
      // was never cleared up: the rejection says so in its record.
      const unconfirmed = attempts.length > 0 && readSendingNote(answer.resultPayload)?.in_doubt;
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
      // Rejected is terminal: the conversation is freed. Its owner does not
      // change, so the AI answers what the customer wrote meanwhile, or the
      // customer's next message.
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
        answer: { owner: ownerWord(conversation.ownerType) },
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
    next: pending === "dispatched" ? "new_answer_coming" : "none",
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
    finish = await withAnswerLock(
      { organizationId, approvalId, ttlHours: env().AI_SUGGESTION_TTL_HOURS },
      async (tx, answer) => {
        if (answer.status !== "waiting_approval") return null;
        const conversation = await conversationOf(tx, answer);
        const evidence = await readSendEvidence(tx, {
          organizationId,
          approvalId,
          conversationKey: conversation.conversationKey,
        });
        if (!evidence) return null;
        const attempts = await readSendAttempts(tx, organizationId, approvalId);
        return recordSentEarlier(tx, answer, evidence, attempts[0] ?? null);
      },
    );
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
