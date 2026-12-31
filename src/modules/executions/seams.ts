/**
 * Seams canon-shaped (bevox-backend/ADR-019 — supersedes hub ADR-025; padrão resolveInboundChannel B1→C/D).
 * Interface modelada na chamada FUTURA Calendar/Payments/outbound; a
 * impl transitória é HONESTA: registra estado-pendente durável, NUNCA
 * chama serviço externo, NUNCA retorna "success" falso. M3 troca a impl
 * de executeProposals (Calendar/Payments reais); M4 a de deliverToChannel
 * (outbound/sucessor próprio). Interface inalterada → zero retrabalho.
 */

import { env } from "@/config/env.js";
import { sendMessage, type MetaApiSendResult } from "@/modules/channels/metaapi/client.js";
import {
  findConversationDeliveryContext,
  findMetaApiTenant,
  findExecutionDeliveryContext,
  insertMessageAudit,
  insertMessageRecord,
} from "@/modules/channels/metaapi/repository.js";
import {
  endedOpen,
  mayHaveArrived,
  notConfirmed,
  safeToAskAgain,
} from "@/modules/channels/metaapi/send-codes.js";
import {
  buildAgainKey,
  validateAndBuild,
  type MetaApiSendBody,
} from "@/modules/channels/metaapi/send-message-intent.js";
import type { SendName } from "@/modules/channels/metaapi/send-names.js";
import { editedAnswerSender, personMessageSender } from "@/modules/conversations/thread.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { logger } from "@/shared/logger.js";
import {
  metaapiOutboundMessagesTotal,
  metaapiOutboundRetriesTotal,
  metaapiOutboundLatencySeconds,
} from "@/shared/metrics.js";
import { errorSummary } from "@/shared/error-log.js";
import { errors, isAppError } from "@/shared/errors.js";
import type { SlotRefusal } from "@/modules/calendar/booking.js";
import type { AgendaAction, AgendaProblem } from "@/modules/calendar/seam-context.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";

const RETRY_DELAYS_MS = [1000, 2000, 4000];
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * M5-P2a Item 9 — AbortError thrown by abortableSleep when the caller's
 * AbortSignal is triggered. Distinct name preserves observability vs
 * generic Error in BullMQ failure logs.
 *
 * Spec: docs/superpowers/specs/2026-05-21-backend-m5-p2-tech-debt-design.md §4.6
 */
export class AbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AbortError";
  }
}

/**
 * M5-P2a Item 9 — abortable variant of sleep(ms). When signal aborts,
 * clears pending timer + rejects with AbortError immediately (no leak).
 * Pre-aborted signal rejects synchronously before scheduling the timer.
 *
 * Wired em deliverToChannel via env flag RETRY_ABORTABLE (default false
 * em V1 → Marco 4 baseline preserved). Flip true em staging per spec
 * §4.6 cutover criteria.
 *
 * Spec: docs/superpowers/specs/2026-05-21-backend-m5-p2-tech-debt-design.md §4.6
 */
export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new AbortError("aborted before sleep");
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortError("aborted during sleep"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface Proposal {
  action: string;
  params: Record<string, unknown>;
  idempotency_key: string;
}

/**
 * Why a proposal's result is not a success, in fixed words: never a text of
 * the customer, of the proposal or of an error.
 *
 *  - an `AgendaProblem`: the action of the agenda was read against the
 *    business and cannot be made (`src/modules/calendar/seam-context.ts`);
 *  - `slot_taken`: somebody took the slot; `slot_not_offered`: nobody offers
 *    it (the professional, the hours, the services, a day off, the notice);
 *  - `reschedule_notice`: the service's notice to move has passed;
 *  - `failed`: the action ran and was not made;
 *  - `not_run`: another action of the same answer was not made, so this one
 *    was not tried.
 */
export type ProposalFailureReason =
  | AgendaProblem
  | "slot_taken"
  | "slot_not_offered"
  | "reschedule_notice"
  | "failed"
  | "not_run";

export interface ProposalExecutionResult {
  status: "executed" | "partial" | "deferred";
  results: Array<{
    action: string;
    status: "success" | "slot_conflict" | "deferred" | "error";
    /** Why, when the status is `slot_conflict` or `error`. */
    reason?: ProposalFailureReason;
    appointment_id?: string;
    idempotency_key: string;
  }>;
}

export type DeliveryResult =
  | {
      status: "sent";
      channel: string;
      message_id: string;
      provider_message_id: string;
      attempt_count: number;
      /**
       * There when the gateway said that the customer already has another text
       * of this answer, by an earlier try (its id): that is what was recorded,
       * and this delivery's own text was not sent.
       */
      earlier_try_id?: string;
    }
  | {
      status: "failed_retryable_exhausted";
      channel: string;
      error_code: string;
      last_error_message: string;
      attempt_count: number;
      /** There when this delivery's text may have reached the customer. */
      send_unconfirmed?: true;
    }
  | {
      status: "failed_rejected";
      channel: string;
      error_code: string;
      error_message: string;
      /**
       * There when one of the delivery's tries, the last or one before it,
       * may have reached the customer: the last code speaks of its own try.
       */
      send_unconfirmed?: true;
    }
  | { status: "skipped_empty_text" }
  | { status: "skipped_missing_recipient" }
  | { status: "skipped_missing_tenant"; organization_id: string }
  | { status: "skipped_organization_disabled"; organization_id: string };

/**
 * PRD §8.1: outbound delivery failure → execution.status='error'.
 *
 * Centraliza a regra: APENAS `failed_*` (META rejeitou / retries exauridos)
 * conta como falha de entrega; `skipped_*` é no-op intencional (texto vazio,
 * recipient ausente, tenant não conectado — auditados como `metaapi.send.
 * skipped`) e NÃO degrada a execução para `error`. `sent` é sucesso.
 *
 * Spec: prds/modulos/bevox-backend-prd-v1.md §8.1 — "entrega falha → status='error'"
 */
export function isDeliveryFailure(result: DeliveryResult): boolean {
  return result.status === "failed_retryable_exhausted" || result.status === "failed_rejected";
}

type ProposalResult = ProposalExecutionResult["results"][number];

/** Why the calendar refused a slot, in the seam's words; nothing when it did not say. */
function slotRefusal(reason: SlotRefusal | undefined): Pick<ProposalResult, "reason"> {
  if (reason === "slot_conflict") return { reason: "slot_taken" };
  if (reason === "slot_not_offered") return { reason: "slot_not_offered" };
  return {};
}

/**
 * Makes the actions an answer proposes: the agenda's (a booking, a move, a
 * cancel, the waiting list) and money's (a charge, a refund). A reply
 * (`send-message`) is not made here: the delivery sends the text, and its
 * result is `deferred`.
 *
 * Nothing is made up, and nothing is half understood:
 *
 *  - every action that books, moves or cancels is first read against the
 *    business (`readAgendaAction`), all of them before any action runs. When
 *    one cannot be made, none of the answer's actions runs: the one says why
 *    and the others are `not_run`;
 *  - after the first action that was not made, the ones after it are not
 *    tried either. What was made before it stays made, and its result says
 *    so: the actions of an answer are not one transaction;
 *  - a result that is not a success carries its `reason`. Whoever sends the
 *    answer asks `approvalHold` (`src/modules/approvals/actions.ts`) first.
 *
 * The booking is for the conversation's customer, at the number the
 * conversation was written from; the proposal's own name, phone and calendar
 * are not read. The same proposal made again answers the appointment it made
 * the first time and writes nothing.
 *
 * `author` is who approved, as the audit trail names them. With it, each
 * write of the agenda records its event in its own transaction, and the
 * event of a move is what later says which appointment replaced which. With
 * only the approver's login (`approverClerkUserId`), the author is that
 * login's membership in the organization.
 *
 * The calendar, payments and team modules are loaded on use: no static
 * dependency of this seam on what it calls.
 */
export async function executeProposals(input: {
  organizationId: string;
  executionId: string;
  conversationId: string;
  proposals: Proposal[];
  approverClerkUserId?: string;
  author?: AuditAuthor;
}): Promise<ProposalExecutionResult> {
  const { createAppointment, rescheduleAppointment, transitionAppointment } =
    await import("@/modules/calendar/booking.js");
  const { agendaActionType, appointmentWasReplaced, isAgendaRefusal, readAgendaAction } =
    await import("@/modules/calendar/seam-context.js");

  // What each action of the agenda would write, read before anything runs.
  const read: Array<AgendaAction | undefined> = [];
  for (const [index, p] of input.proposals.entries()) {
    if (agendaActionType(p.action) === null) continue;
    read[index] = await readAgendaAction({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      proposal: p,
    });
  }
  // True from the start when an action cannot be made; then, from the first
  // action that was not made on.
  let stopped = read.some((action) => action !== undefined && !action.runnable);

  const results: ProposalResult[] = [];
  const record = (
    p: Proposal,
    status: ProposalResult["status"],
    more: Pick<ProposalResult, "reason" | "appointment_id"> = {},
  ): void => {
    if (status === "slot_conflict" || status === "error") stopped = true;
    results.push({ action: p.action, status, ...more, idempotency_key: p.idempotency_key });
  };

  // Who approved, read once and only when an action of the agenda runs.
  let author = input.author;
  let authorRead = false;
  const asAuthor = async (): Promise<{ author?: AuditAuthor }> => {
    if (!authorRead) {
      authorRead = true;
      if (!author && input.approverClerkUserId) {
        const { findMembershipByClerkUser } = await import("@/modules/team/repository.js");
        const membership = await findMembershipByClerkUser(
          input.organizationId,
          input.approverClerkUserId,
        );
        if (membership) author = { kind: "user", userId: membership.membership_id };
      }
    }
    return author ? { author } : {};
  };

  for (const [index, p] of input.proposals.entries()) {
    const action = read[index];
    if (action && action.problem !== null) {
      record(p, isAgendaRefusal(action.problem) ? "slot_conflict" : "error", {
        reason: action.problem,
      });
      continue;
    }
    const made =
      action !== undefined ||
      p.action === "waitlist-add" ||
      p.action === "create-charge" ||
      p.action === "create-refund";
    if (!made) {
      record(p, "deferred");
      continue;
    }
    if (stopped) {
      record(p, "error", { reason: "not_run" });
      continue;
    }

    if (p.action === "waitlist-add") {
      try {
        const { handleWaitlistAdd } = await import("@/modules/calendar/waitlist/seam-tool.js");
        const out = await handleWaitlistAdd(
          input.organizationId,
          p.params,
          p.idempotency_key,
          input.conversationId,
        );
        if (out.status === "success") record(p, "success");
        else record(p, "error", { reason: "failed" });
      } catch {
        record(p, "error", { reason: "failed" });
      }
      continue;
    }
    if (p.action === "create-charge") {
      try {
        const { handleCreateCharge } = await import("@/modules/payments/seam-tool.js");
        const out = await handleCreateCharge(input.organizationId, p.params, p.idempotency_key);
        if (out.status === "success") record(p, "success");
        else record(p, "error", { reason: "failed" });
      } catch {
        record(p, "error", { reason: "failed" });
      }
      continue;
    }
    if (p.action === "create-refund") {
      try {
        const { handleCreateRefund } = await import("@/modules/payments/seam-tool.js");
        const out = await handleCreateRefund(
          input.organizationId,
          p.params,
          p.idempotency_key,
          input.approverClerkUserId,
        );
        if (out.status === "success") record(p, "success");
        else record(p, "error", { reason: "failed" });
      } catch {
        record(p, "error", { reason: "failed" });
      }
      continue;
    }
    if (!action) continue;

    // The same proposal made before: the appointment it made is the answer.
    if (action.repeatOf !== null) {
      record(p, "success", { appointment_id: action.repeatOf });
      continue;
    }

    // The calendar throws for what is not the organization's (a service, a
    // calendar, an appointment gone since it was read): an `error` of this
    // proposal. A slot or a status that refuses is an answer, not a throw.
    if (action.type === "book") {
      try {
        if (!action.service || !action.slot || !action.customer) {
          throw errors.internal("agenda action: a booking read with a part missing");
        }
        let calendarId = action.calendarId;
        if (calendarId === null) {
          // A business that never booked has no calendar yet: the one the
          // agenda's own writes make, in the organization's time zone.
          const { ensureBusinessCalendar } = await import("@/modules/agenda/calendar.js");
          calendarId = (await ensureBusinessCalendar(input.organizationId)).id;
        }
        const r = await createAppointment({
          organizationId: input.organizationId,
          calendarId,
          serviceId: action.service.id,
          professionalId: action.professional?.id ?? null,
          customerId: action.customer.id,
          customerName: action.customer.name,
          customerPhone: action.customer.phone,
          customerEmail: null,
          date: action.slot.date,
          startTime: action.slot.startTime,
          source: "ai",
          conversationId: input.conversationId,
          idempotencyKey: p.idempotency_key,
          ...(await asAuthor()),
        });
        if (r.status === "booked") record(p, "success", { appointment_id: r.appointment_id });
        else record(p, "slot_conflict", slotRefusal(r.reason));
      } catch {
        record(p, "error", { reason: "failed" });
      }
    } else if (action.type === "move") {
      // A move that books nothing answers why, and does not throw: a status
      // that refuses (cancelled, over, or already moved), the service's
      // notice passed, or a slot that cannot be booked. Each is the conflict
      // an approval stops on, so the customer is never told of a move that
      // was not made.
      try {
        if (!action.appointment || !action.slot) {
          throw errors.internal("agenda action: a move read with a part missing");
        }
        const r = await rescheduleAppointment(
          input.organizationId,
          action.appointment.id,
          {
            date: action.slot.date,
            start_time: action.slot.startTime,
            professional_id: action.professional?.id ?? null,
          },
          undefined,
          { ...(await asAuthor()), idempotencyKey: p.idempotency_key },
        );
        if (r.status === "booked") record(p, "success", { appointment_id: r.appointment_id });
        else if (r.status === "slot_conflict") record(p, "slot_conflict", slotRefusal(r.reason));
        else if (r.status === "invalid_state") {
          record(p, "slot_conflict", { reason: "appointment_closed" });
        } else if (r.status === "reschedule_notice") {
          record(p, "slot_conflict", { reason: "reschedule_notice" });
        } else record(p, "slot_conflict", { reason: "time_unknown" });
      } catch {
        record(p, "error", { reason: "failed" });
      }
    } else {
      try {
        if (!action.appointment) {
          throw errors.internal("agenda action: a cancel read with a part missing");
        }
        const r = await transitionAppointment(
          input.organizationId,
          action.appointment.id,
          "cancelled",
          "ai_cancelled",
          await asAuthor(),
        );
        // Found cancelled already. When that was a move, the appointment that
        // replaced it stands: the customer's appointment was not cancelled.
        const replaced =
          !r.changed && (await appointmentWasReplaced(input.organizationId, action.appointment.id));
        if (replaced) record(p, "slot_conflict", { reason: "appointment_closed" });
        else record(p, "success");
      } catch (err) {
        // A cancel the appointment's status refuses (it is completed, or a
        // no-show) is reported as the conflict an approval stops on, not as
        // an error: the AI's text says the appointment was cancelled, and it
        // must not reach the customer when it was not.
        const refused = isAppError(err) && err.code === "APPOINTMENT_INVALID_STATE";
        if (refused) record(p, "slot_conflict", { reason: "appointment_closed" });
        else record(p, "error", { reason: "failed" });
      }
    }
  }

  const anyExec = results.some((r) => r.status === "success" || r.status === "slot_conflict");
  const allDeferred = results.every((r) => r.status === "deferred");
  const hasDeferred = results.some((r) => r.status === "deferred");
  return {
    status: allDeferred ? "deferred" : anyExec ? (hasDeferred ? "partial" : "executed") : "partial",
    results,
  };
}

/** What is being sent: an answer of the AI, by its execution, or a message a person wrote. */
type Outgoing =
  | {
      kind: "answer";
      executionId: string;
      /** The membership of who wrote the text, for an answer a person edited. */
      writtenBy?: string;
    }
  | {
      kind: "person";
      /** The id of the try's own record, which the server made. */
      tryId: string;
      clientMessageId: string;
      membershipId: string;
    };

/** Which failed tries a delivery repeats: see `DeliveryInput.retryOn`. */
export type SendRetry = "any" | "not_sent_only";

/** Another text of the same answer, which an earlier try may have delivered. */
export interface EarlierText {
  tryId: string;
  text: string;
  /** The membership of who wrote it; absent for the AI's own. */
  writtenBy?: string;
}

interface DeliveryInput {
  organizationId: string;
  conversationId: string;
  responseText: string;
  // M5-P2a Item 9 — optional AbortSignal threaded por BullMQ worker.
  // Gated por env RETRY_ABORTABLE (default false em V1 — Marco 4 baseline
  // preserved). Quando true + signal provided, retry sleeps são abortable
  // (graceful shutdown vs. up to 7s hang per retry cycle).
  signal?: AbortSignal;
  /**
   * Which failed tries are tried again, always under the same name.
   * `not_sent_only` (the default): only what cannot deliver a second copy,
   * the gateway's rate limit and a request with this name still running
   * there. After any other failure the message may have reached the channel,
   * and an older gateway, which keeps a message's name only when its request
   * ends well, would deliver it again. `any`: every failure another try may
   * pass, at the price of those copies.
   */
  retryOn?: SendRetry;
  /**
   * The names to hand the message over under, in order, when a person chose
   * to send it again (`namesToSendAgain`): the choice's own is the last.
   * Absent for a message nobody chose to send again: it has one name, its own.
   *
   * The next name is asked only when the gateway says that it will never send
   * under the one before. So a message it knows to have arrived is found and
   * not sent again, and one nobody knows of really goes, once.
   */
  names?: readonly SendName[];
}

/**
 * Sends the answer of an execution to its customer. With `writtenBy` (a
 * membership) the text is that person's, who edited the AI's: the
 * conversation keeps it as a message that person wrote.
 *
 * `earlier` are the other texts of this answer that earlier tries may have
 * delivered, the newest first. A gateway that holds the answer's name with
 * another text is asked which of them it was: one that arrived is recorded as
 * what it is, by who wrote it, and nothing is sent (`earlier_try_id`).
 */
export async function deliverToChannel(
  input: DeliveryInput & {
    executionId: string;
    writtenBy?: string;
    earlier?: readonly EarlierText[];
  },
): Promise<DeliveryResult> {
  const { executionId, writtenBy, earlier, ...delivery } = input;
  return deliver(
    delivery,
    {
      kind: "answer",
      executionId,
      ...(writtenBy === undefined ? {} : { writtenBy }),
    },
    earlier,
  );
}

/**
 * Sends a message a person of the team wrote: the same delivery as an
 * answer's, under the message's own name, recorded in the conversation as
 * that person's, and tried again only when nothing was sent. Of what the
 * gateway says only the code is kept: its sentence may repeat the message.
 */
export async function deliverPersonMessage(input: {
  organizationId: string;
  conversationId: string;
  text: string;
  tryId: string;
  clientMessageId: string;
  membershipId: string;
  names?: readonly SendName[];
}): Promise<DeliveryResult> {
  const { organizationId, conversationId, tryId, clientMessageId, membershipId, names } = input;
  return deliver(
    {
      organizationId,
      conversationId,
      responseText: input.text,
      retryOn: "not_sent_only",
      ...(names === undefined ? {} : { names }),
    },
    { kind: "person", tryId, clientMessageId, membershipId },
  );
}

/** What asking the gateway for one message ended with, over the tries it took. */
interface Asked {
  result: MetaApiSendResult;
  requests: number;
  /** Whether one of the requests may have delivered it. */
  unconfirmed: boolean;
}

/** Hands a message to the gateway under one name, with the tries `retryOn` allows. */
async function askGateway(
  input: DeliveryInput,
  request: { tenantId: string; payload: MetaApiSendBody; key: string; requestId: string },
): Promise<Asked> {
  const { payload } = request;
  let requests = 0;
  let unconfirmed = false;
  while (true) {
    const start = Date.now();
    const result = await sendMessage({
      metaApiTenantId: request.tenantId,
      body: payload,
      idempotencyKey: request.key,
      requestId: request.requestId,
    });
    requests++;
    metaapiOutboundLatencySeconds.observe(
      { channel: payload.channel, status: result.status === "sent" ? "sent" : result.code },
      (Date.now() - start) / 1000,
    );
    if (result.status === "sent") return { result, requests, unconfirmed: false };
    unconfirmed ||= mayHaveArrived(result.code);
    // Never again under a name the gateway will not send under any more.
    const again =
      result.code !== "SEND_OUTCOME_UNKNOWN" &&
      (safeToAskAgain(result.code) || (input.retryOn === "any" && notConfirmed(result.code)));
    if (!again || requests > RETRY_DELAYS_MS.length) return { result, requests, unconfirmed };
    metaapiOutboundRetriesTotal.inc({ channel: payload.channel });
    const delayMs = RETRY_DELAYS_MS[requests - 1]!;
    // Short-circuit: input.signal undefined em todos callers V1 → branch
    // legado preservado, env() não é tocada (Marco 4 baseline gate).
    // Quando algum caller começa a passar signal, env().RETRY_ABORTABLE
    // governa o opt-in real (staging-first per spec §4.6 cutover).
    if (input.signal && env().RETRY_ABORTABLE) {
      await abortableSleep(delayMs, input.signal);
    } else {
      await sleep(delayMs);
    }
  }
}

async function deliver(
  input: DeliveryInput,
  outgoing: Outgoing,
  earlier: readonly EarlierText[] = [],
): Promise<DeliveryResult> {
  /** What the delivery is recorded under, and what the gateway's own log names it by. */
  const recordedAs = outgoing.kind === "answer" ? outgoing.executionId : outgoing.tryId;
  const sentence = (text: string): { reason?: string } =>
    outgoing.kind === "answer" ? { reason: text } : {};

  // Step 0: a disabled organization sends nothing, whoever asks (the AI, a
  // person, an approved suggestion). A suspended one still sends.
  if ((await getOrganizationStatus(input.organizationId)) === "disabled") {
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.skipped",
      channel: null,
      errorCode: "SKIPPED",
      reason: "organization_disabled",
      attemptCount: 0,
    });
    metaapiOutboundMessagesTotal.inc({
      channel: "unknown",
      status: "skipped_organization_disabled",
    });
    return { status: "skipped_organization_disabled", organization_id: input.organizationId };
  }

  // Step 1: empty text guard (cheapest check, no DB roundtrip)
  if (input.responseText.trim().length === 0) {
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.skipped",
      channel: null,
      // M5-P2a Item 10 — sentinel `'SKIPPED'` para forensic queries:
      // `WHERE error_code IS NOT NULL` agora captura skip paths.
      // `reason` mantém sub-kind (`empty_text|missing_recipient|missing_tenant`).
      // Cross-repo grep gate (spec §10 Risk-6) confirmou ausência de filters
      // que assumam `error_code = 'X'` estrito em consumidores externos.
      errorCode: "SKIPPED",
      reason: "empty_text",
      attemptCount: 0,
    });
    metaapiOutboundMessagesTotal.inc({ channel: "unknown", status: "skipped_empty_text" });
    return { status: "skipped_empty_text" };
  }

  // Step 2: context lookup
  //
  // SEV-L-2 fail-closed decision (M5-P2a Item 11 — spec §4.8 + Agent #3-R3
  // LOW-2): findExecutionDeliveryContext pode throw em DB-unavailable.
  // Decision V1: propagate exception, BullMQ retry com cap
  // (DEFAULT_JOB_OPTIONS em src/lib/queues.ts: attempts=7, backoff
  // exponential 5s base = ~635s total retry window absorve RDS Multi-AZ
  // failover ~60-120s). Rationale: BullMQ retry handles transient DB
  // blips; return failed_rejected aqui mask retryable error e adds
  // double-retry indirection. Após attempts exhausted, BullMQ DLQs job
  // → audit action='retry_exhausted' (entity_type='execution').
  const ctx =
    outgoing.kind === "answer"
      ? await findExecutionDeliveryContext(outgoing.executionId)
      : await findConversationDeliveryContext(input.organizationId, input.conversationId);
  if (!ctx || !ctx.provider || !ctx.customerPhone) {
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.skipped",
      channel: ctx?.provider ?? null,
      // M5-P2a Item 10 — SKIPPED sentinel (ver step 1 acima).
      errorCode: "SKIPPED",
      reason: "missing_recipient",
      attemptCount: 0,
    });
    metaapiOutboundMessagesTotal.inc({
      channel: ctx?.provider ?? "unknown",
      status: "skipped_missing_recipient",
    });
    return { status: "skipped_missing_recipient" };
  }

  // Step 3: tenant lookup
  //
  // SEV-L-2 fail-closed decision (M5-P2a Item 11 — spec §4.8 + Agent #3-R3
  // LOW-2): findMetaApiTenant pode throw em DB-unavailable. Mesma semantic
  // do step 2 acima: propagate, BullMQ retry com cap absorve transient.
  // Note: label `missing_tenant` retornado no skip path abaixo é distinto
  // de DB-throw — skip path é cleanly null result, throw path é exception
  // → BullMQ retry. Rename `missing_tenant` → `missing_organization` é
  // follow-on glossário cleanup (ver insertMessageAudit reason abaixo).
  const tenantId = await findMetaApiTenant(input.organizationId);
  if (!tenantId) {
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.skipped",
      channel: ctx.provider,
      // M5-P2a Item 10 — SKIPPED sentinel (ver step 1 acima).
      // Note: label `missing_tenant` é legado pré-canonical-tenancy;
      // rename → `missing_organization` é follow-on M6+ (backward compat
      // com forensic queries existentes pesa sobre glossário cleanup).
      errorCode: "SKIPPED",
      reason: "missing_tenant",
      attemptCount: 0,
    });
    metaapiOutboundMessagesTotal.inc({
      channel: ctx.provider,
      status: "skipped_missing_tenant",
    });
    return { status: "skipped_missing_tenant", organization_id: input.organizationId };
  }

  // Step 4: build payload (guarded by ctx + text checks above; should not return skip)
  const built = validateAndBuild({
    channel: ctx.provider,
    to: ctx.customerPhone,
    from: ctx.externalAccountId ?? undefined,
    responseText: input.responseText,
    ...(outgoing.kind === "answer"
      ? { executionId: outgoing.executionId }
      : { conversationId: input.conversationId, clientMessageId: outgoing.clientMessageId }),
  });
  if (built.kind !== "ok") {
    // Defensive — race condition or invariant violation
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.skipped",
      channel: ctx.provider,
      // M5-P2a Item 10 — SKIPPED sentinel (defensive race/invariant guard
      // mas retorna mesmo set de statuses → mesma forensic signature).
      errorCode: "SKIPPED",
      reason: built.reason,
      attemptCount: 0,
    });
    metaapiOutboundMessagesTotal.inc({
      channel: ctx.provider,
      status: `skipped_${built.reason}` as "skipped_empty_text" | "skipped_missing_recipient",
    });
    return built.reason === "empty_text"
      ? { status: "skipped_empty_text" }
      : { status: "skipped_missing_recipient" };
  }

  // Step 5: the gateway, under each name the message has (`DeliveryInput.names`).
  let attempt = 0;
  const ask = async (key: string, text?: string): Promise<Asked> => {
    const asked = await askGateway(input, {
      tenantId,
      payload:
        text === undefined ? built.payload : { ...built.payload, content: { body: text.trim() } },
      key,
      requestId: recordedAs,
    });
    attempt += asked.requests;
    return asked;
  };
  const names = input.names ?? [null];
  const keyOf = (name: SendName) =>
    name === null ? built.idempotencyKey : buildAgainKey(built.idempotencyKey, name);
  let lastName: SendName = null;
  let lastResult!: MetaApiSendResult;
  /** Whether this delivery's own text may have reached the customer. */
  let unconfirmed = false;
  /** The earlier text the gateway says the customer has, when it is that one. */
  let arrived: EarlierText | undefined;
  for (const [i, name] of names.entries()) {
    lastName = name;
    ({ result: lastResult, unconfirmed } = await ask(keyOf(name)));
    if (lastResult.status === "sent") break;
    // A person's name for a text is that text's only: another one is refused.
    if (lastResult.code === "IDEMPOTENCY_CONFLICT" && outgoing.kind === "answer") {
      // Held with another text. Asked for with each one that may have gone:
      // the gateway holds the name, so that delivers nothing.
      let end: MetaApiSendResult = lastResult;
      for (const one of earlier) {
        end = (await ask(keyOf(name), one.text)).result;
        if (end.status === "sent") arrived = one;
        if (end.status === "sent" || end.code !== "IDEMPOTENCY_CONFLICT") break;
      }
      if (
        end.status === "sent" ||
        (end.code !== "SEND_OUTCOME_UNKNOWN" && end.code !== "IDEMPOTENCY_CONFLICT")
      ) {
        // It arrived, or the gateway could not say now: this text did not go.
        lastResult = end;
        unconfirmed = false;
        break;
      }
    } else if (lastResult.code !== "SEND_OUTCOME_UNKNOWN") break;
    // Nothing goes under this name any more. What may have gone by it is the
    // earlier try's to say, unless this is the only name there is.
    if (i < names.length - 1) unconfirmed = false;
  }

  // Step 6: map outcome
  if (lastResult.status === "sent") {
    // POC fix (Finding HIGH outgoing-messages-not-persisted): persist outgoing
    // message_record para que a IA enxergue o próprio histórico assistant em
    // conversas multi-turno. Inbound path grava em routes.ts:255; outbound era
    // invisível, violando PRD §8.1 passo 9.
    //
    // Idempotency: ON CONFLICT (conversation_key, external_message_id) DO NOTHING
    // garante que retry de approve flow (BullMQ) não duplica linha.
    //
    // Failure mode é NON-FATAL: o envio para Meta já sucedeu (idempotency_key
    // construído cobre o hop externo). Falha em persistir history NÃO deve
    // mascarar o status `sent` nem disparar retry do approve flow (o que
    // reenviaria a mensagem). Erro é logado para observability; follow-on
    // consolidará com inbound path (ver PR body).
    //
    // ConversationKey null = conversa sem conversation_pipeline_state row
    // (synthetic test conversations ou conversa criada fora do inbound flow).
    // Skip honesto — não fabrica chave.
    const writer = arrived ?? outgoing;
    const writtenBy = "writtenBy" in writer ? writer.writtenBy : undefined;
    if (ctx.conversationKey) {
      try {
        await insertMessageRecord({
          // Outbound não tem received_events envelope; coluna FK é nullable
          // (ON DELETE SET NULL no schema). Inbound mantém non-null.
          receivedEventId: null,
          conversationKey: ctx.conversationKey,
          externalMessageId: lastResult.provider_message_id,
          direction: "outgoing",
          contentText: arrived?.text ?? input.responseText,
          messageCreatedAt: new Date().toISOString(),
          senderSnapshotJson:
            outgoing.kind === "person"
              ? personMessageSender(outgoing.membershipId, outgoing.clientMessageId)
              : writtenBy === undefined
                ? { actor: "ai", execution_id: outgoing.executionId }
                : editedAnswerSender(writtenBy, outgoing.executionId),
        });
      } catch (err) {
        logger().warn(
          {
            ...(outgoing.kind === "answer"
              ? { execution_id: outgoing.executionId }
              : { try_id: outgoing.tryId }),
            conversation_id: input.conversationId,
            organization_id: input.organizationId,
            provider_message_id: lastResult.provider_message_id,
            err: errorSummary(err),
          },
          "metaapi.outbound.message_record_persist_failed",
        );
      }
    }

    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.success",
      channel: ctx.provider,
      messageId: lastResult.message_id,
      providerMessageId: lastResult.provider_message_id,
      attemptCount: attempt,
      name: lastName,
    });
    metaapiOutboundMessagesTotal.inc({ channel: ctx.provider, status: "sent" });
    return {
      status: "sent",
      channel: ctx.provider,
      message_id: lastResult.message_id,
      provider_message_id: lastResult.provider_message_id,
      attempt_count: attempt,
      ...(arrived === undefined ? {} : { earlier_try_id: arrived.tryId }),
    };
  }

  // lastResult.status === "error"
  if (endedOpen(lastResult.code)) {
    await insertMessageAudit({
      organizationId: input.organizationId,
      executionId: recordedAs,
      conversationId: input.conversationId,
      action: "metaapi.send.error",
      channel: ctx.provider,
      errorCode: lastResult.code,
      ...sentence(lastResult.message),
      attemptCount: attempt,
      sendUnconfirmed: unconfirmed,
      name: lastName,
    });
    metaapiOutboundMessagesTotal.inc({
      channel: ctx.provider,
      status: "failed_retryable_exhausted",
    });
    return {
      status: "failed_retryable_exhausted",
      channel: ctx.provider,
      error_code: lastResult.code,
      last_error_message: lastResult.message,
      attempt_count: attempt,
      ...(unconfirmed ? { send_unconfirmed: true as const } : {}),
    };
  }

  // A refusal: META_REJECTED / IDEMPOTENCY_CONFLICT / INVALID_INPUT /
  // UNAUTHENTICATED / FORBIDDEN / NOT_FOUND / CONFLICT
  await insertMessageAudit({
    organizationId: input.organizationId,
    executionId: recordedAs,
    conversationId: input.conversationId,
    action: "metaapi.send.error",
    channel: ctx.provider,
    errorCode: lastResult.code,
    ...sentence(lastResult.message),
    attemptCount: attempt,
    sendUnconfirmed: unconfirmed,
    name: lastName,
  });
  metaapiOutboundMessagesTotal.inc({ channel: ctx.provider, status: "failed_rejected" });
  return {
    status: "failed_rejected",
    channel: ctx.provider,
    error_code: lastResult.code,
    error_message: lastResult.message,
    ...(unconfirmed ? { send_unconfirmed: true as const } : {}),
  };
}
