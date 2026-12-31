/**
 * Booking: an appointment is created, moved to another slot and taken from
 * one status to another here, for every caller: the calendar routes, the
 * AI's booking seam, the waiting list's own booking.
 *
 * Capacity. A service takes `max_concurrent` appointments of one professional
 * at the same time. That is not something a constraint can say, so it is kept
 * by serializing: `pg_advisory_xact_lock(hashtext(professional_id || date))`,
 * then the slot judged under that lock, then the insert. The lock is by
 * professional and day, not by slot: the judgement counts any appointment
 * that overlaps in time, so two different starts that overlap must not run
 * side by side. The count is by professional, whatever the calendar, as the
 * free slots are computed (`availability.ts`).
 *
 * The slot is judged twice. Before the transaction, with no lock, to choose
 * the professional and to refuse early. And again inside it, under the
 * locks, by the same calculation (`judgeSlot`): what the first reading saw
 * may be minutes old, and a day off, a change of the working hours or of the
 * services attended, or a professional turned off, committed in between, is
 * seen by the second. Only the second one decides.
 *
 * Anyone available. A booking that names no professional is planned for the
 * first one free in the slot, and remembers the others free in it. When the
 * judgement under the locks finds the one chosen taken, or no longer
 * offering the slot, the next one is tried, each in a transaction of its
 * own, and the slot is refused only when nobody is left. So of several
 * requests for anyone sent at the same instant, as many are booked as there
 * are people free. A booking that names its professional is never given
 * another.
 *
 * Why a slot is refused. The answer `slot_conflict` carries a `reason`:
 * `slot_conflict` when somebody took the slot (the professional asked for
 * has no place left in it, or, asked for anyone, some professional that
 * offers it has none), and `slot_not_offered` when nobody took it and it
 * still cannot be booked: the professional is not active, does not receive
 * appointments, does not attend the service, does not work then or is off
 * that day, the service's slots do not start there, or the slot is sooner
 * than the service's booking notice. The status stays `slot_conflict` in
 * both, so whoever reads only the status decides as before.
 *
 * The same booking twice. A caller's `idempotencyKey` answers the first
 * appointment again: from Redis for a day, and from the appointment that
 * holds the key when Redis has lost it, or has not been told yet because the
 * two were sent at the same time. The second one then finds its slot taken,
 * by the first, or meets the unique index
 * `appointments_org_idempotency_uniq`: either way it is answered the first
 * appointment, never a taken slot.
 *
 * Statuses. `decideAppointmentAction` is the whole rule: from which statuses
 * an action applies, when it is a repeat (answered the same, nothing
 * written), and when it is refused (409 `APPOINTMENT_INVALID_STATE` with the
 * current status). The status it judges is read under a row lock on the
 * appointment, in the transaction that writes, so two changes at the same
 * time are judged one after the other and never by what was read before.
 *
 * Locks, and their order. Always this one, each path taking the part of it
 * that it needs:
 *
 *  1. the appointment's row (`FOR NO KEY UPDATE`): a change of status, and a
 *     reschedule, of the appointment it moves;
 *  2. the professional's row, shared (`FOR SHARE`): a booking and a
 *     reschedule, of the professional of the new slot;
 *  3. the professional's day (the advisory lock): a booking and a reschedule,
 *     of the day of the new slot, never of the old one.
 *
 * The professional's row is what its writers take first and exclusively
 * (`lockProfessional`, `FOR UPDATE`): a change of the professional, of its
 * working hours, of the services it attends, a day off or a blocked period.
 * So a writer and a booking of the same professional run one after the
 * other: the booking that came first is committed when the writer reads (a
 * day off counts it), and the writer that came first is committed when the
 * booking judges its slot. Bookings share the row among themselves and are
 * put in a line by the day.
 *
 * Why it cannot deadlock. A writer of a professional holds that row and waits
 * for nothing a booking holds: it takes no day and no appointment. A booking
 * asks for the row before the day, so the booking that holds a day already
 * has the row and waits for nothing. No path asks for an appointment's row
 * while it holds a professional's row or a day, so two reschedules that
 * cross (each into the other's day) cannot wait for each other. A booking
 * holds one professional's row and one day at a time.
 *
 * The audit trail. A caller that names the author of a write (`author`) gets
 * the event of that write in the write's own transaction, with ids and codes
 * only: never a name, a phone or the reason of a cancel.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { getGooglePushQueue, getWaitlistMatchQueue } from "@/lib/queues.js";
import { getRedis } from "@/lib/redis.js";
import { type AuditAuthor, writeAuditEvent } from "@/shared/audit-trail.js";
import { type AppError, errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { GOOGLE_PUSH_JOB_NAME } from "./google/constants.js";
import { WAITLIST_MATCH_JOB_NAME } from "./waitlist/constants.js";
import { enqueueMatchIntentTx } from "./waitlist/repository.js";

import { formatTime, judgeSlot, parseMinutes, readSlotOffers } from "./availability.js";
import { getServicePolicy } from "./repository.js";
import { isCalendarDate, isClockTime } from "./schemas.js";
import { errorForLog, errorSummary } from "@/shared/error-log.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// ---------------------------------------------------------------------------
// The rule of statuses
// ---------------------------------------------------------------------------

export const APPOINTMENT_STATUSES = [
  "scheduled",
  "confirmed",
  "cancelled",
  "completed",
  "no_show",
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** What can be asked of an appointment that exists. */
export const APPOINTMENT_ACTIONS = [
  "confirm",
  "cancel",
  "complete",
  "no_show",
  "reschedule",
] as const;
export type AppointmentAction = (typeof APPOINTMENT_ACTIONS)[number];

/**
 * `apply`: the action is written. `repeat`: the appointment is already where
 * the action leaves it; the caller gets the same answer and nothing is
 * written. `refuse`: the status does not allow the action.
 */
export type AppointmentDecision = "apply" | "repeat" | "refuse";

const STATUS_RULE: Record<
  AppointmentAction,
  { from: readonly AppointmentStatus[]; to: AppointmentStatus; repeatable: boolean }
> = {
  confirm: { from: ["scheduled"], to: "confirmed", repeatable: true },
  cancel: { from: ["scheduled", "confirmed"], to: "cancelled", repeatable: true },
  complete: { from: ["scheduled", "confirmed"], to: "completed", repeatable: true },
  no_show: { from: ["scheduled", "confirmed"], to: "no_show", repeatable: true },
  // A reschedule cancels the old appointment and books another: asked again
  // it would book a second one, so it is never a repeat.
  reschedule: { from: ["scheduled", "confirmed"], to: "cancelled", repeatable: false },
};

/** The status an action leaves the appointment in. */
export function appointmentStatusAfter(action: AppointmentAction): AppointmentStatus {
  return STATUS_RULE[action].to;
}

/**
 * The rule, for every caller: whether `action` applies to an appointment that
 * is `current`. `cancelled`, `completed` and `no_show` are final. A status
 * this file does not know is refused.
 */
export function decideAppointmentAction(
  current: string,
  action: AppointmentAction,
): AppointmentDecision {
  const rule = STATUS_RULE[action];
  if ((rule.from as readonly string[]).includes(current)) return "apply";
  if (rule.repeatable && current === rule.to) return "repeat";
  return "refuse";
}

/**
 * The statuses from which an action applies. For a change that is one
 * statement and cannot read the status first (what a synchronized calendar
 * does to an appointment): the statement names these in its condition, and so
 * holds this rule and no other.
 */
export function appointmentStatusesAllowing(
  action: AppointmentAction,
): readonly AppointmentStatus[] {
  return STATUS_RULE[action].from;
}

type TransitionTarget = "cancelled" | "confirmed" | "completed" | "no_show";

const ACTION_TO: Record<TransitionTarget, Exclude<AppointmentAction, "reschedule">> = {
  confirmed: "confirm",
  cancelled: "cancel",
  completed: "complete",
  no_show: "no_show",
};

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/**
 * Why a slot was refused: `slot_conflict`, somebody took it; `slot_not_offered`,
 * nobody offers it (the professional, the hours, the services or a day off).
 */
export type SlotRefusal = "slot_conflict" | "slot_not_offered";

export interface BookResult {
  status: "booked" | "slot_conflict";
  appointment_id?: string;
  /** Why, when the status is `slot_conflict`. */
  reason?: SlotRefusal;
}

/**
 * What a reschedule did. Everything but `booked` wrote nothing and left the
 * old appointment as it was:
 *  - `invalid_state`: the appointment is not `scheduled` nor `confirmed`
 *    (`current_status`), also when another reschedule got there first;
 *  - `reschedule_notice`: the service's notice to reschedule has passed;
 *  - `slot_conflict`: the new slot cannot be booked, and `reason` says why,
 *    as in a booking;
 *  - `time_required`: the day or the time is missing, or is none.
 *
 * These are answers, not errors thrown, on purpose: the AI's booking seam
 * reads anything that is not `booked` as a conflict, which stops an approval
 * before the customer is told the appointment was moved. A route turns the
 * answer into its refusal with `rescheduleRefusal`.
 */
export interface RescheduleResult {
  status: "booked" | "slot_conflict" | "invalid_state" | "reschedule_notice" | "time_required";
  /** The new appointment, when booked. */
  appointment_id?: string;
  /** The appointment the new one replaces, when booked. */
  replaces?: string;
  /** The status that refused, when `invalid_state`. */
  current_status?: AppointmentStatus;
  /** Why, when the status is `slot_conflict`. */
  reason?: SlotRefusal;
}

export interface TransitionResult {
  ok: true;
  /** The status the appointment is in now. */
  status: AppointmentStatus;
  /** False for a repeat: the appointment was already there and nothing was written. */
  changed: boolean;
}

/** What a caller may add to a write. */
export interface BookingWriteOptions {
  /**
   * Who writes. With it, the audit event of the write is made in the write's
   * own transaction; without it (the AI's seam, the waiting list) none is.
   */
  author?: AuditAuthor;
}

/** What a caller may add to a reschedule. */
export interface RescheduleWriteOptions extends BookingWriteOptions {
  /**
   * The caller's key for this reschedule. The new appointment holds it, and
   * the same reschedule sent again, when it finds the old appointment
   * cancelled, is answered that appointment and writes nothing.
   */
  idempotencyKey?: string;
}

/**
 * The refusal a route answers for a reschedule that booked nothing, or null
 * when it booked. The refusal of a slot keeps the message the calendar routes
 * always gave it; `details.reason` says why: `slot_conflict`,
 * `slot_not_offered` or, for the notice, `reschedule_notice`.
 */
export function rescheduleRefusal(
  appointmentId: string,
  result: RescheduleResult,
): AppError | null {
  switch (result.status) {
    case "booked":
      return null;
    case "invalid_state":
      return errors.appointmentInvalidState(
        appointmentId,
        "reschedule",
        result.current_status ?? "unknown",
      );
    case "reschedule_notice":
      return errors.conflict("Reschedule notice window violated", {
        appointment_id: appointmentId,
        reason: "reschedule_notice",
      });
    case "time_required":
      return errors.invalidInput("date and start_time are both required to reschedule", {
        appointment_id: appointmentId,
      });
    case "slot_conflict":
      return errors.conflict("slot_conflict", {
        appointment_id: appointmentId,
        reason: result.reason ?? "slot_conflict",
      });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Whether the error is a unique violation (SQLSTATE 23505) of
 * `appointments_org_idempotency_uniq`: the same booking sent again after
 * Redis lost its key. Drizzle wraps the driver's error, so the code and the
 * constraint are looked for on the error and on its cause.
 */
function isIdempotencyUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; constraint?: unknown; cause?: unknown };
  const target =
    e.code !== undefined ? e : ((e.cause as { code?: unknown; constraint?: unknown } | null) ?? e);
  const t = target as { code?: unknown; constraint?: unknown };
  if (t.code !== "23505") return false;
  // The constraint does not always come filled in; when it does, it must be
  // the idempotency index, the only unique one over `idempotency_key`.
  return t.constraint === undefined || t.constraint === "appointments_org_idempotency_uniq";
}

/**
 * Wakes the worker that sends the Google queue, instead of waiting for its
 * minute. Always after the commit, never inside the transaction: an intent
 * that may still roll back must not be sent. A failure to wake is nothing:
 * the worker's own schedule picks the intent up.
 */
function nudgeGooglePush(): void {
  void getGooglePushQueue()
    .add(GOOGLE_PUSH_JOB_NAME, {})
    .catch(() => undefined);
}

/** Wakes the waiting list's match for a freed slot. After the commit, as above. */
function nudgeWaitlistMatch(): void {
  void getWaitlistMatchQueue()
    .add(WAITLIST_MATCH_JOB_NAME, {})
    .catch(() => undefined);
}

async function idemHit(orgId: string, key: string | undefined): Promise<string | null> {
  if (!key) return null;
  const v = await getRedis().get(`booking:idem:${orgId}:${key}`);
  return v ?? null;
}

async function idemStore(orgId: string, key: string | undefined, apptId: string): Promise<void> {
  if (!key) return;
  await getRedis().set(`booking:idem:${orgId}:${key}`, apptId, "EX", 86400);
}

async function findByIdempotencyKey(orgId: string, key: string): Promise<string | null> {
  const r = await getDb().execute(
    sql`SELECT id FROM appointments WHERE organization_id = ${orgId} AND idempotency_key = ${key} LIMIT 1`,
  );
  const row = r.rows[0] as { id: string } | undefined;
  return row?.id ?? null;
}

// ---------------------------------------------------------------------------
// A booking: what is checked before the transaction, and the insert in it
// ---------------------------------------------------------------------------

export interface CreateAppointmentInput extends BookingWriteOptions {
  organizationId: string;
  calendarId: string;
  serviceId: string;
  professionalId?: string | null;
  customerId?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  customerPackageId?: string | null;
  date: string;
  startTime: string;
  source: "ai" | "manual";
  conversationId?: string | null;
  idempotencyKey?: string;
  metadata?: Record<string, unknown> | null;
}

/** A booking that passed every check made outside the transaction. */
interface BookingPlan {
  id: string;
  input: CreateAppointmentInput;
  /** The professional asked for, or the first one free in the slot. */
  professionalId: string;
  /**
   * When no professional was asked for: the others free in the slot, in the
   * order they are tried if the first one cannot be booked. Empty otherwise.
   */
  others: string[];
  startTime: string;
  endTime: string;
  timezone: string;
  requiresPrepayment: boolean;
  priceAmount: string | null;
  /** The appointment this one replaces, in a reschedule. */
  replaces?: string;
}

/**
 * Checks a booking and picks its professional, with no lock held: the
 * service and the calendar are the organization's and active, the customer is
 * the organization's, the package can be used, the slot is not sooner than
 * the service's notice, and the slot is free for the professional by the
 * computation of the free slots. When the slot cannot be booked, the answer
 * is why (`refused`).
 *
 * `checkCustomer` is false only for a reschedule, whose customer was read
 * from the old appointment with its organization, not sent by a caller.
 */
async function planBooking(
  input: CreateAppointmentInput,
  checkCustomer: boolean,
): Promise<BookingPlan | { refused: SlotRefusal }> {
  const db = getDb();

  const svcR = await db.execute(
    sql`SELECT duration_minutes, requires_prepayment, price_amount FROM services WHERE id = ${input.serviceId} AND organization_id = ${input.organizationId} AND is_active = true LIMIT 1`,
  );
  const svc = svcR.rows[0] as
    | {
        duration_minutes: number;
        requires_prepayment: boolean | null;
        price_amount: string | null;
      }
    | undefined;
  if (!svc) throw errors.notFound("Service", input.serviceId);
  const calR = await db.execute(
    sql`SELECT timezone FROM calendars WHERE id = ${input.calendarId} AND organization_id = ${input.organizationId} AND is_active = true LIMIT 1`,
  );
  const cal = calR.rows[0] as { timezone: string } | undefined;
  if (!cal) throw errors.notFound("Calendar", input.calendarId);

  // A customer of another organization answers as one that does not exist.
  // Without this check its id was stored, and every later read that joins the
  // customer by id alone would show one organization the other's customer.
  if (checkCustomer && input.customerId) {
    const cuR = await db.execute(
      sql`SELECT 1 FROM customers WHERE id = ${input.customerId} AND organization_id = ${input.organizationId} LIMIT 1`,
    );
    if (cuR.rows.length === 0) throw errors.notFound("Customer", input.customerId);
  }

  // The package is checked before the transaction and fails closed. The
  // payments module is loaded on use, to keep the calendar from depending on
  // it at load time.
  if (input.customerPackageId) {
    const repo = await import("@/modules/payments/repository.js");
    const pkgIntent = await import("@/modules/payments/package-intent.js");
    const cp = await repo.getCustomerPackageById(input.organizationId, input.customerPackageId);
    if (!cp) throw errors.notFound("CustomerPackage", input.customerPackageId);
    // A package always has a customer: an appointment without one, or of
    // another customer, must not use up somebody's package.
    if (cp.customer_id !== input.customerId) {
      throw errors.invalidInput("customer_package customer mismatch", {
        customer_package_id: input.customerPackageId,
      });
    }
    const nowIso = new Date().toISOString().slice(0, 10);
    const check = pkgIntent.canDecrement(cp, nowIso);
    if (!check.ok) {
      throw errors.invalidInput("customer_package not usable", {
        customer_package_id: input.customerPackageId,
        reason: check.reason,
      });
    }
    // A package of no service in particular fits any; otherwise it must be
    // the appointment's service.
    const sp = await repo.getServicePackageById(input.organizationId, cp.service_package_id);
    if (sp && sp.service_id !== null && sp.service_id !== input.serviceId) {
      throw errors.invalidInput("customer_package service mismatch", {
        customer_package_id: input.customerPackageId,
        expected_service_id: sp.service_id,
      });
    }
  }

  const startTime = formatTime(parseMinutes(input.startTime));
  const endTime = formatTime(parseMinutes(input.startTime) + svc.duration_minutes);

  // A slot sooner than the service's booking notice is a slot that cannot be
  // booked, and nobody took it: it is not offered.
  const policy = await getServicePolicy(input.organizationId, input.serviceId);
  const bookingNotice = Number(policy?.booking_notice_minutes ?? 0);
  if (bookingNotice > 0) {
    const startTs = sql`((${input.date} || ' ' || ${startTime})::timestamp AT TIME ZONE ${cal.timezone})`;
    const tooSoonR = await db.execute(
      sql`SELECT (${startTs} < now() + (${bookingNotice} || ' minutes')::interval) AS too_soon`,
    );
    if ((tooSoonR.rows[0] as { too_soon: boolean }).too_soon) {
      return { refused: "slot_not_offered" };
    }
  }

  // The slot as each professional that attends the service offers it, taken
  // or not, by the calculation of the free slots.
  const offers = (
    await readSlotOffers(db, {
      organizationId: input.organizationId,
      serviceId: input.serviceId,
      date: input.date,
      timezone: cal.timezone,
      startTime,
    })
  ).filter((offer) => offer.end_time === endTime);
  let professionalId: string;
  let others: string[] = [];
  if (input.professionalId) {
    // Those who offer it are the organization's professionals: one of another
    // organization, like one that does not exist, is not among them.
    const offer = offers.find((candidate) => candidate.professional_id === input.professionalId);
    if (!offer) return { refused: "slot_not_offered" };
    if (offer.remaining <= 0) return { refused: "slot_conflict" };
    professionalId = input.professionalId;
  } else {
    if (offers.length === 0) return { refused: "slot_not_offered" };
    // Somebody offers it: with no place left in any, it was taken.
    const [first, ...rest] = offers.filter((offer) => offer.remaining > 0);
    if (!first) return { refused: "slot_conflict" };
    professionalId = first.professional_id;
    others = rest.map((offer) => offer.professional_id);
  }

  return {
    id: uuidv7(),
    input,
    professionalId,
    others,
    startTime,
    endTime,
    timezone: cal.timezone,
    requiresPrepayment: svc.requires_prepayment === true,
    priceAmount: svc.price_amount,
  };
}

/** What became of a planned appointment under its locks; only `booked` wrote anything. */
type Planted = "booked" | "taken" | "not_offered";

/**
 * Inserts the planned appointment, with its intent for the Google queue,
 * under the professional's row (shared) and then the professional's day, and
 * only if the slot is still free when judged there, by the calculation of
 * free slots, on this transaction. Otherwise nothing is written: `taken` when
 * the slot filled up since the plan was made, `not_offered` when the
 * professional no longer offers it.
 */
async function insertPlanned(tx: Tx, plan: BookingPlan): Promise<Planted> {
  const { input } = plan;
  const startTs = sql`((${input.date} || ' ' || ${plan.startTime})::timestamp AT TIME ZONE ${plan.timezone})`;
  const endTs = sql`((${input.date} || ' ' || ${plan.endTime})::timestamp AT TIME ZONE ${plan.timezone})`;

  // First the professional's row, shared: a writer of the professional that
  // holds it is waited for here, and one that comes later waits for this
  // booking. Then the day, which puts the professional's bookings in a line.
  const held = await tx.execute(
    sql`SELECT id FROM professionals WHERE id = ${plan.professionalId} AND organization_id = ${input.organizationId} FOR SHARE`,
  );
  if (held.rows.length === 0) return "not_offered";
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${plan.professionalId + "|" + input.date}))`,
  );

  // The slot as it is now, whatever the plan read.
  const verdict = await judgeSlot(tx, {
    organizationId: input.organizationId,
    serviceId: input.serviceId,
    date: input.date,
    timezone: plan.timezone,
    professionalId: plan.professionalId,
    startTime: plan.startTime,
    endTime: plan.endTime,
  });
  if (verdict !== "free") return verdict;

  await tx.execute(sql`
    INSERT INTO appointments
      (id, organization_id, calendar_id, service_id, professional_id, customer_id,
       customer_package_id, conversation_id, customer_name, customer_phone, customer_email,
       start_at, end_at, status, source, idempotency_key, metadata)
    VALUES (${plan.id}, ${input.organizationId}, ${input.calendarId}, ${input.serviceId},
            ${plan.professionalId}, ${input.customerId ?? null}, ${input.customerPackageId ?? null},
            ${input.conversationId ?? null}, ${input.customerName ?? null},
            ${input.customerPhone ?? null}, ${input.customerEmail ?? null},
            ${startTs}, ${endTs}, 'scheduled', ${input.source}, ${input.idempotencyKey ?? null},
            ${input.metadata ? JSON.stringify(input.metadata) : null}::jsonb)`);
  await tx.execute(sql`
    INSERT INTO google_sync_outbox (id, organization_id, appointment_id, op, status)
    VALUES (${uuidv7()}, ${input.organizationId}, ${plan.id}, 'create', 'pending')`);
  return "booked";
}

/** The event of a booked appointment: ids and the source, nothing of the customer but its id. */
async function writeCreatedEvent(tx: Tx, plan: BookingPlan, author: AuditAuthor): Promise<void> {
  const { input } = plan;
  await writeAuditEvent(
    tx,
    {
      organizationId: input.organizationId,
      entityType: "appointment",
      entityId: plan.id,
      action: "appointment.created",
      after: {
        calendar_id: input.calendarId,
        service_id: input.serviceId,
        professional_id: plan.professionalId,
        customer_id: input.customerId ?? null,
        source: input.source,
        ...(plan.replaces ? { replaces: plan.replaces } : {}),
      },
    },
    author,
  );
}

/**
 * What follows a committed booking: the key remembered, the Google queue
 * woken, and the charge of a service that asks to be paid first. Never
 * throws: the appointment is committed, whatever happens here.
 */
async function afterBooked(plan: BookingPlan): Promise<void> {
  const { input, id } = plan;
  await idemStore(input.organizationId, input.idempotencyKey, id);
  nudgeGooglePush();

  // The charge of a service paid in advance: best effort, outside the
  // appointment's transaction. A failure here never undoes nor blocks the
  // appointment; its confirmation waits for the payment.
  if (!plan.requiresPrepayment) return;
  try {
    const { createCharge } = await import("@/modules/payments/service.js");
    const repo = await import("@/modules/payments/repository.js");
    // Checked here, before the charge: this call does not go through the
    // validation of the charge routes, and an amount of zero or no customer
    // would leave a pending charge tied to a real appointment. Skipped with
    // its reason recorded instead.
    const amt = plan.priceAmount === null ? NaN : Number(plan.priceAmount);
    let skipReason: string | null = null;
    if (plan.priceAmount === null) skipReason = "service_price_amount_null";
    else if (!Number.isFinite(amt) || amt <= 0) skipReason = "service_price_amount_invalid";
    else if (!input.customerId) skipReason = "service_requires_customer";
    if (skipReason) {
      await repo.insertChargeAudit({
        organizationId: input.organizationId,
        chargeId: id,
        action: "charge.hook_skipped",
        actorType: "system",
        afterJson: { reason: skipReason, appointment_id: id },
      });
    } else {
      await createCharge(
        input.organizationId,
        {
          customer_id: input.customerId as string,
          appointment_id: id,
          service_id: input.serviceId,
          professional_id: input.professionalId ?? undefined,
          amount_total: amt,
          charge_type: "full",
          currency: "BRL",
          payment_method: "pix",
        },
        `prepay:${id}`,
        "system",
      );
    }
  } catch (err) {
    // Nothing of this hook may reach the caller: the log and the record of
    // the failure are themselves inside a catch.
    try {
      const { logger } = await import("@/shared/logger.js");
      logger().warn(
        { appointmentId: id, err: errorForLog(err) },
        "requires_prepayment charge hook failed (non-fatal; appointment kept)",
      );
      const repo = await import("@/modules/payments/repository.js");
      await repo.insertChargeAudit({
        organizationId: input.organizationId,
        chargeId: id,
        action: "charge.hook_failed",
        actorType: "system",
        afterJson: {
          appointment_id: id,
          // The class and codes of the error: its message may carry the query.
          error: errorSummary(err),
        },
      });
    } catch {
      // Best effort all the way.
    }
  }
}

/**
 * The answer of a booking whose slot cannot be booked. With a key that an
 * appointment of the organization already holds, this is that booking sent
 * again, and the slot it found taken is the one its first sending took: the
 * first appointment is answered, as any later repeat is. Otherwise the
 * refusal of the slot, with why.
 */
async function repeatOrConflict(
  input: CreateAppointmentInput,
  reason: SlotRefusal,
): Promise<BookResult> {
  if (input.idempotencyKey) {
    const existing = await findByIdempotencyKey(input.organizationId, input.idempotencyKey);
    if (existing) {
      await idemStore(input.organizationId, input.idempotencyKey, existing);
      return { status: "booked", appointment_id: existing };
    }
  }
  return { status: "slot_conflict", reason };
}

/**
 * Writes one planned appointment, and its event when the author is named, in
 * a transaction of its own: every lock it took is given back when it ends,
 * whatever it answers. `repeatOf` is the appointment that already holds the
 * booking's key, when the insert met it: the same booking sent again.
 */
async function writePlanned(plan: BookingPlan): Promise<Planted | { repeatOf: string }> {
  const { input } = plan;
  try {
    return await getDb().transaction(async (tx) => {
      const planted = await insertPlanned(tx, plan);
      if (planted === "booked" && input.author) await writeCreatedEvent(tx, plan, input.author);
      return planted;
    });
  } catch (err) {
    // The database's net under Redis: a second insert with the same key hits
    // the unique index. That is the same booking sent again: the appointment
    // it made the first time is answered, and nothing is written.
    if (input.idempotencyKey && isIdempotencyUniqueViolation(err)) {
      const existing = await findByIdempotencyKey(input.organizationId, input.idempotencyKey);
      if (existing) return { repeatOf: existing };
    }
    throw err;
  }
}

/**
 * Books an appointment as `scheduled`. Answers `slot_conflict` when the slot
 * cannot be booked, with why in `reason`: somebody took it (`slot_conflict`),
 * or nobody offers it (`slot_not_offered`: not a slot of the service on that
 * day, sooner than the booking notice, or a professional that does not offer
 * it). With no professional asked for, each one free in the slot is tried in
 * turn before that answer. Throws 404 for a service, a calendar, a customer
 * or a package that is not the organization's.
 */
export async function createAppointment(input: CreateAppointmentInput): Promise<BookResult> {
  const cached = await idemHit(input.organizationId, input.idempotencyKey);
  if (cached) return { status: "booked", appointment_id: cached };

  const plan = await planBooking(input, true);
  if ("refused" in plan) return repeatOrConflict(input, plan.refused);

  // The professional asked for, or the ones free in the slot, one at a time:
  // each in its own transaction, so that no two professionals are ever held
  // together and two requests that try them cannot wait for each other.
  const candidates = [plan.professionalId, ...plan.others];
  let taken = false;
  for (const [tried, professionalId] of candidates.entries()) {
    if (tried > 0 && input.idempotencyKey) {
      // The one before was not free. If that was this same booking, sent at
      // the same instant, taking it, no second professional is booked.
      const existing = await findByIdempotencyKey(input.organizationId, input.idempotencyKey);
      if (existing) break;
    }
    const attempt: BookingPlan = { ...plan, professionalId };
    const outcome = await writePlanned(attempt);
    if (typeof outcome === "object") {
      await idemStore(input.organizationId, input.idempotencyKey, outcome.repeatOf);
      return { status: "booked", appointment_id: outcome.repeatOf };
    }
    if (outcome === "booked") {
      await afterBooked(attempt);
      return { status: "booked", appointment_id: attempt.id };
    }
    if (outcome === "taken") taken = true;
  }
  // Everyone tried was free a moment ago. Taken, when somebody took the
  // place of one of them meanwhile; otherwise they stopped offering the slot.
  return repeatOrConflict(input, taken ? "slot_conflict" : "slot_not_offered");
}

// ---------------------------------------------------------------------------
// A reschedule
// ---------------------------------------------------------------------------

/** What a reschedule copies from the old appointment to the new one, and its status. */
interface RescheduleSource {
  status: string;
  calendar_id: string;
  service_id: string;
  professional_id: string;
  customer_id: string | null;
  customer_package_id: string | null;
  conversation_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  source: string;
}

const COPIED: ReadonlyArray<keyof RescheduleSource> = [
  "calendar_id",
  "service_id",
  "professional_id",
  "customer_id",
  "customer_package_id",
  "conversation_id",
  "customer_name",
  "customer_phone",
  "customer_email",
  "source",
];

/**
 * Reads the appointment of the organization, with the row lock when asked.
 * The customer comes through a join by organization: an id of another
 * organization's customer, stored before bookings checked it, is not carried
 * to the new appointment.
 */
async function readRescheduleSource(
  db: Db | Tx,
  orgId: string,
  id: string,
  lock: boolean,
): Promise<RescheduleSource | null> {
  const r = await db.execute(sql`
    SELECT a.status, a.calendar_id, a.service_id, a.professional_id, c.id AS customer_id,
           a.customer_package_id, a.conversation_id, a.customer_name, a.customer_phone,
           a.customer_email, a.source
    FROM appointments a
    LEFT JOIN customers c ON c.id = a.customer_id AND c.organization_id = a.organization_id
    WHERE a.id = ${id} AND a.organization_id = ${orgId}
    ${lock ? sql`FOR NO KEY UPDATE OF a` : sql``}`);
  return (r.rows[0] as RescheduleSource | undefined) ?? null;
}

/**
 * Moves an appointment to another slot: books a new one and cancels the old
 * one with the reason `rescheduled`, in one transaction, under a lock on the
 * old one. Only from `scheduled` or `confirmed`. The day (`date`) and the
 * time (`start_time`) of the new slot are both required.
 *
 * The order of the work, and why:
 *  1. the old appointment is read with no lock, and the new slot is checked
 *     against it (many reads, on other connections; no lock is held);
 *  2. in the transaction, the old appointment's row is locked and its status
 *     is judged there: what step 1 read decides nothing. If what step 1
 *     copied changed meanwhile, the work starts again;
 *  3. still under that lock, the professional's row and then the lock of the
 *     new slot's day are taken, the slot is judged again, the new appointment
 *     inserted and the old one cancelled.
 *
 * The answer says what happened (`RescheduleResult`); only an appointment
 * that is not the organization's throws (404). The fourth argument is not
 * used: the calendar's own time zone is read.
 *
 * The same reschedule twice. A reschedule is never a repeat by its status:
 * the old appointment is cancelled, and asked again it is refused. A caller
 * that sends its key (`idempotencyKey`) is the exception: the new
 * appointment holds the key, and the same reschedule sent again, refused by
 * the status, is answered the appointment it booked the first time.
 */
export async function rescheduleAppointment(
  orgId: string,
  id: string,
  b: { date?: string; start_time?: string; professional_id?: string | null },
  _calendarTimezone?: string,
  options: RescheduleWriteOptions = {},
): Promise<RescheduleResult> {
  const { date, start_time: startTime } = b;
  if (!isCalendarDate(date) || !isClockTime(startTime)) return { status: "time_required" };

  // Twice at most: the second time only when the appointment changed between
  // the read and the lock, which a third change would have to repeat.
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = await readRescheduleSource(getDb(), orgId, id, false);
    if (!read) throw errors.notFound("Appointment", id);

    // The plan is made only for an appointment that looks reschedulable; the
    // status that counts is the one under the lock, below.
    let plan: BookingPlan | null = null;
    let refused: SlotRefusal = "slot_conflict";
    let planned = false;
    if (decideAppointmentAction(read.status, "reschedule") === "apply") {
      const made = await planBooking(
        {
          organizationId: orgId,
          calendarId: read.calendar_id,
          serviceId: read.service_id,
          professionalId: b.professional_id ?? read.professional_id,
          customerId: read.customer_id,
          conversationId: read.conversation_id,
          customerName: read.customer_name,
          customerPhone: read.customer_phone,
          customerEmail: read.customer_email,
          customerPackageId: read.customer_package_id,
          date,
          startTime,
          source: read.source as "ai" | "manual",
          idempotencyKey: options.idempotencyKey,
        },
        false,
      );
      if ("refused" in made) refused = made.refused;
      else plan = { ...made, replaces: id };
      planned = true;
    }

    const outcome = await getDb().transaction(async (tx): Promise<RescheduleResult | "again"> => {
      // First lock: the appointment. Its status is decided here.
      const locked = await readRescheduleSource(tx, orgId, id, true);
      if (!locked) throw errors.notFound("Appointment", id);
      if (decideAppointmentAction(locked.status, "reschedule") !== "apply") {
        return { status: "invalid_state", current_status: locked.status as AppointmentStatus };
      }
      const late = await tx.execute(sql`
        SELECT 1 FROM appointments a
        JOIN service_policies sp ON sp.service_id = a.service_id
        WHERE a.id = ${id} AND a.organization_id = ${orgId}
          AND COALESCE(sp.reschedule_notice_minutes, 0) > 0
          AND a.start_at < now() + sp.reschedule_notice_minutes * interval '1 minute'`);
      if (late.rows.length > 0) return { status: "reschedule_notice" };

      if (!planned || COPIED.some((field) => locked[field] !== read[field])) return "again";
      if (!plan) return { status: "slot_conflict", reason: refused };

      // The other locks, inside `insertPlanned`: the professional's row, then
      // the day of the new slot, where the slot is judged again.
      const planted = await insertPlanned(tx, plan);
      if (planted !== "booked") {
        return {
          status: "slot_conflict",
          reason: planted === "taken" ? "slot_conflict" : "slot_not_offered",
        };
      }

      const cancelled = await tx.execute(sql`
        UPDATE appointments
        SET status = 'cancelled', cancelled_at = now(), cancellation_reason = 'rescheduled',
            updated_at = now()
        WHERE id = ${id} AND organization_id = ${orgId}
        RETURNING start_at`);
      await tx.execute(sql`
        INSERT INTO google_sync_outbox (id, organization_id, appointment_id, op, status)
        VALUES (${uuidv7()}, ${orgId}, ${id}, 'delete', 'pending')`);
      // The slot the old appointment leaves is offered to the waiting list.
      const freed = cancelled.rows[0] as { start_at: string } | undefined;
      if (freed) {
        await enqueueMatchIntentTx(tx, {
          organizationId: orgId,
          calendarId: locked.calendar_id,
          slotStartAt: new Date(freed.start_at),
          serviceId: locked.service_id,
          professionalId: locked.professional_id,
        });
      }
      if (options.author) {
        await writeCreatedEvent(tx, plan, options.author);
        await writeAuditEvent(
          tx,
          {
            organizationId: orgId,
            entityType: "appointment",
            entityId: id,
            action: "appointment.rescheduled",
            before: { status: locked.status },
            after: { status: "cancelled", replaced_by: plan.id },
          },
          options.author,
        );
      }
      return { status: "booked", appointment_id: plan.id, replaces: id };
    });

    if (outcome === "again") continue;
    if (outcome.status === "booked" && plan) {
      // After the commit: the two intents of the Google queue (the new
      // appointment's and the old one's) and the freed slot.
      await afterBooked(plan);
      nudgeWaitlistMatch();
    }
    if (outcome.status === "invalid_state" && options.idempotencyKey) {
      // The old appointment is cancelled, and an appointment of the
      // organization holds this reschedule's key: this is the same reschedule
      // sent again, and that appointment is the one it booked.
      const booked = await findByIdempotencyKey(orgId, options.idempotencyKey);
      if (outcome.current_status === "cancelled" && booked !== null && booked !== id) {
        return { status: "booked", appointment_id: booked, replaces: id };
      }
    }
    return outcome;
  }
  // The appointment kept changing under the reschedule. Nothing was written.
  return { status: "slot_conflict", reason: "slot_conflict" };
}

// ---------------------------------------------------------------------------
// A change of status
// ---------------------------------------------------------------------------

/**
 * Takes an appointment to `status`, by the rule of statuses, under a lock on
 * its row. A repeat answers the same and writes nothing (`changed: false`):
 * not the row, not the queues, not the trail. Throws 404 for an appointment
 * that is not the organization's and 409 `APPOINTMENT_INVALID_STATE`, with
 * the current status, when the rule refuses; nothing is written then either.
 *
 * `reason` is stored only by a cancel that is applied.
 */
export async function transitionAppointment(
  orgId: string,
  id: string,
  status: TransitionTarget,
  reason?: string | null,
  options: BookingWriteOptions = {},
): Promise<TransitionResult> {
  const action = ACTION_TO[status];

  // What was written, or null for a repeat.
  const written = await getDb().transaction(async (tx) => {
    // The row lock an update takes, asked for before the status is read: a
    // change that is not committed yet is waited for, and what is read then
    // is what it left.
    const cur = await tx.execute(sql`
      SELECT status, start_at, calendar_id, service_id, professional_id, customer_package_id
      FROM appointments
      WHERE id = ${id} AND organization_id = ${orgId}
      FOR NO KEY UPDATE`);
    const row = cur.rows[0] as
      | {
          status: string;
          start_at: string;
          calendar_id: string;
          service_id: string | null;
          professional_id: string | null;
          customer_package_id: string | null;
        }
      | undefined;
    if (!row) throw errors.notFound("Appointment", id);

    const decision = decideAppointmentAction(row.status, action);
    if (decision === "refuse") throw errors.appointmentInvalidState(id, action, row.status);
    if (decision === "repeat") return null;

    if (status === "cancelled") {
      await tx.execute(sql`
        UPDATE appointments
        SET status = 'cancelled', cancelled_at = now(), cancellation_reason = ${reason ?? null},
            updated_at = now()
        WHERE id = ${id} AND organization_id = ${orgId}`);
      await tx.execute(sql`
        INSERT INTO google_sync_outbox (id, organization_id, appointment_id, op, status)
        VALUES (${uuidv7()}, ${orgId}, ${id}, 'delete', 'pending')`);
      await enqueueMatchIntentTx(tx, {
        organizationId: orgId,
        calendarId: row.calendar_id,
        slotStartAt: new Date(row.start_at),
        serviceId: row.service_id,
        professionalId: row.professional_id,
      });
    } else {
      await tx.execute(sql`
        UPDATE appointments SET status = ${status}, updated_at = now()
        WHERE id = ${id} AND organization_id = ${orgId}`);
    }
    if (options.author) {
      await writeAuditEvent(
        tx,
        {
          organizationId: orgId,
          entityType: "appointment",
          entityId: id,
          action: `appointment.${status}`,
          before: { status: row.status },
          after: { status },
        },
        options.author,
      );
    }
    return { customerPackageId: row.customer_package_id };
  });

  if (written === null) return { ok: true, status, changed: false };
  const { customerPackageId } = written;

  if (status === "cancelled") {
    nudgeGooglePush();
    nudgeWaitlistMatch();
  }

  // A session of the customer's package is used up when the appointment is
  // completed, and on a no-show only when the organization's payment account
  // says so. After the commit, best effort, and only for a change that was
  // written: a repeat never uses a second session.
  if (customerPackageId !== null && (status === "completed" || status === "no_show")) {
    try {
      const repo = await import("@/modules/payments/repository.js");
      let shouldDecrement = status === "completed";
      if (!shouldDecrement) {
        shouldDecrement = await repo.getPaymentAccountNoShowFlag(orgId);
      }
      if (shouldDecrement) {
        const { decrementCustomerPackageForAppointment } =
          await import("@/modules/payments/service.js");
        await decrementCustomerPackageForAppointment(orgId, id, customerPackageId);
      }
    } catch (err) {
      // The change of status is committed and stays.
      try {
        const { logger } = await import("@/shared/logger.js");
        logger().error(
          { orgId, appointmentId: id, err: errorForLog(err) },
          "P4 package decrement hook unexpected throw (transition NOT regressed)",
        );
      } catch {
        // Best effort all the way.
      }
    }
  }

  return { ok: true, status, changed: true };
}
