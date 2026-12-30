/**
 * Handler da action seam `waitlist-add` (ADR-018). Valida params (zod
 * strict, fail-closed deliberado: chave extra desconhecida → error honesto
 * em vez de aceitar silenciosamente) ANTES de tocar o DB → falha = error
 * honesto sem escrita parcial. Idempotência: o idempotency_key vem do
 * harness no Proposal (harness-callbacks.schema.ts: z.string().min(1),
 * sempre não-nulo); o backend NÃO computa sha256 — usa um dedup Redis
 * waitlist:idem:.
 *
 * What the entry points at is never taken on a model's word. The calendar,
 * the service and the professional must be the organization's: an id of
 * another organization, or one that does not exist, is an error and nothing
 * is written. The customer is the customer of the conversation the answer
 * belongs to, with the name on the card and the number the conversation was
 * written from: the customer, the name, the phone and the e-mail a model
 * wrote are not read.
 *
 * RISCO RESIDUAL V1 (documentado, aceito): ao contrário de booking
 * (appointments tem o índice único appointments_org_idempotency_uniq como
 * rede DB), waitlist_entries NÃO tem índice único em
 * (organization_id, idempotency_key). O caso dominante (ADR-015) é replay
 * SEQUENCIAL do mesmo proposal → o 2º acerta a chave Redis e é deduplicado
 * corretamente. Só o double-fire CONCORRENTE da MESMA chave (ambos perdem
 * o GET) insere 2 entries — raro. Mitigação (follow-on, fora do escopo
 * desta task pois exige migration): coluna idempotency_key em
 * waitlist_entries + índice único parcial + catch 23505 espelhando
 * isIdempotencyUniqueViolation de booking.ts.
 */
import { z } from "zod";

import { getRedis } from "@/lib/redis.js";

import { waitlistIdemKey, WAITLIST_IDEM_TTL_SECONDS } from "./constants.js";
import {
  insertWaitlistEntry,
  readWaitlistTargets,
  serviceAllowsWaitlist,
  type WaitlistTargets,
} from "./repository.js";

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hm = z.string().regex(/^\d{2}:\d{2}$/);

const paramsSchema = z
  .object({
    calendar_id: z.string().uuid(),
    service_id: z.string().uuid().optional(),
    professional_id: z.string().uuid().optional(),
    // Taken, so that a proposal that carries them is still understood, and
    // never written: the entry is for the conversation's customer.
    customer_id: z.string().uuid().optional(),
    customer_name: z.string().min(1).max(200).optional(),
    customer_phone: z.string().min(1).max(40).optional(),
    customer_email: z.string().email().optional(),
    preferred_date_from: ymd.optional(),
    preferred_date_to: ymd.optional(),
    preferred_time_from: hm.optional(),
    preferred_time_to: hm.optional(),
    priority_score: z.coerce.number().finite().optional(),
  })
  .strict();

type WaitlistParams = z.infer<typeof paramsSchema>;

/**
 * Why a `waitlist-add` cannot be made, in the words an action of the agenda
 * uses: `conversation_unknown` (its customer is no longer the business's),
 * `professional_unknown`, or `not_understood` for the rest (parameters in
 * another form, a calendar that is not the business's, a service that takes
 * no waiting list).
 */
export type WaitlistAddProblem = "conversation_unknown" | "professional_unknown" | "not_understood";

type WaitlistAddReading =
  | { problem: WaitlistAddProblem }
  /** The same proposal was made before: its entry. */
  | { problem: null; entryId: string }
  | {
      problem: null;
      entryId: null;
      params: WaitlistParams;
      customer: NonNullable<WaitlistTargets["customer"]>;
    };

/**
 * Reads a `waitlist-add` against the business: the entry it would write, the
 * one it wrote before, or why it cannot be made. Writes nothing. One reading
 * for whoever makes it and for whoever says beforehand that it can be made,
 * so that the two never differ.
 */
async function readWaitlistAdd(
  organizationId: string,
  rawParams: unknown,
  idempotencyKey: string,
  conversationId: string,
): Promise<WaitlistAddReading> {
  const parsed = paramsSchema.safeParse(rawParams);
  if (!parsed.success) return { problem: "not_understood" };
  const params = parsed.data;

  const made = await getRedis().get(waitlistIdemKey(organizationId, idempotencyKey));
  if (made) return { problem: null, entryId: made };

  const targets = await readWaitlistTargets({
    organizationId,
    conversationId,
    calendarId: params.calendar_id,
    professionalId: params.professional_id ?? null,
  });
  if (targets.customer === null) return { problem: "conversation_unknown" };
  if (!targets.calendarIsOurs) return { problem: "not_understood" };
  if (!targets.professionalIsOurs) return { problem: "professional_unknown" };
  if (!(await serviceAllowsWaitlist(organizationId, params.service_id ?? null))) {
    return { problem: "not_understood" };
  }
  return { problem: null, entryId: null, params, customer: targets.customer };
}

/**
 * Why a `waitlist-add` cannot be made, or null when it can: for a screen that
 * shows, before the action is made, what approving does.
 */
export async function waitlistAddProblem(
  organizationId: string,
  rawParams: unknown,
  idempotencyKey: string,
  conversationId: string,
): Promise<WaitlistAddProblem | null> {
  return (await readWaitlistAdd(organizationId, rawParams, idempotencyKey, conversationId)).problem;
}

export type WaitlistAddOutcome =
  | { status: "success"; waitlist_entry_id: string }
  | { status: "error" };

export async function handleWaitlistAdd(
  organizationId: string,
  rawParams: Record<string, unknown>,
  idempotencyKey: string,
  /** The conversation of the answer that asks for the entry: its customer is the entry's. */
  conversationId: string,
): Promise<WaitlistAddOutcome> {
  const read = await readWaitlistAdd(organizationId, rawParams, idempotencyKey, conversationId);
  if (read.problem !== null) return { status: "error" };
  if (read.entryId !== null) return { status: "success", waitlist_entry_id: read.entryId };
  const { params: p, customer } = read;

  const id = await insertWaitlistEntry({
    organizationId,
    calendarId: p.calendar_id,
    serviceId: p.service_id ?? null,
    professionalId: p.professional_id ?? null,
    customerId: customer.id,
    customerName: customer.name,
    customerPhone: customer.phone,
    customerEmail: null,
    preferredDateFrom: p.preferred_date_from ?? null,
    preferredDateTo: p.preferred_date_to ?? null,
    preferredTimeFrom: p.preferred_time_from ?? null,
    preferredTimeTo: p.preferred_time_to ?? null,
    priorityScore: p.priority_score ?? 0,
  });
  await getRedis().set(
    waitlistIdemKey(organizationId, idempotencyKey),
    id,
    "EX",
    WAITLIST_IDEM_TTL_SECONDS,
  );
  return { status: "success", waitlist_entry_id: id };
}
