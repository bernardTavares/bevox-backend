/**
 * The FAQ requests that call a language model on the harness (harness
 * contract 1.4.0): suggesting an answer for a question, validating the
 * version of an item that is being edited against the published items, and
 * triaging a search that found nothing. They travel on the same two queues
 * as the requests of the search copy (`index-sync.ts`), and do not touch
 * that copy. Since contract 1.5.0 there is a fourth, which takes minutes:
 * writing test questions for the evaluation of the FAQ. Its request travels
 * on the batch queue (the kind chooses the queue, `request-queue.ts`), and
 * its result comes back as every other.
 *
 * A request is a row of `faq_ai_requests` and a job on the requests queue;
 * the row's id is the job's `request_id`. It is `queued` until the harness
 * answers (`done` with its result, or `failed` with a code) or its deadline
 * passes (`failed`, `timeout`). There is no state for "running": the harness
 * does not say when it starts. Whoever asked reads the row until it ends.
 *
 *  - `requestSuggestion`, `requestValidation`: a person asks. In one
 *    transaction, under the organization's FAQ lock: the limit of the kind
 *    is counted (a refusal writes no row), what the request is about is
 *    read, and the row is inserted. After the commit the job goes on the
 *    queue; a job that cannot be queued leaves the row `failed` with
 *    `not_queued` and is answered `UPSTREAM_UNAVAILABLE`.
 *  - `requestQuestionGeneration`: a person asks for test questions, the
 *    same way, with two things of its own: an organization has at most one
 *    generation on its way, and asking is recorded in the audit trail (it
 *    adds content to the organization). What it asks for is decided by
 *    `prepareGeneration` (`evaluation-questions.ts`).
 *  - `startTriage`, `startDueTriages`: the system asks, and nobody waits.
 *    An organization has at most one triage on its way: two searches that
 *    ask the same new thing must not become two candidates. In one
 *    transaction, under the organization's FAQ lock: nothing happens while a
 *    triage of the organization is `queued` or at the day's limit; otherwise
 *    the next search is taken (`takeNextTriage`, `triage.ts`) and the row
 *    inserted. After the commit the job goes on the queue; a job that cannot
 *    be queued leaves the row `failed` with `not_queued`, and the function
 *    says so instead of throwing.
 *  - `applyAiResult`: the harness's answer, handed over by
 *    `applyIndexResult`. One UPDATE closes the row, and only while it is
 *    `queued`: a repeated result, one that arrives after the deadline and one
 *    for a request nobody made conclude without effect. A triage that ended
 *    is followed at once by the organization's next one.
 *  - `closeOverdueAiRequests`: the deadline, run by the FAQ sweep.
 *  - `getAiRequest`: the row, for whoever waits. A triage is never shown.
 *
 * A validation that was done is also written on the version it was about,
 * but only if that version is still as it was when the request was made. It
 * is not a content write: the item's `revision` and `updated_at` stay.
 *
 * A done triage is also applied to the search it was about
 * (`applyTriageOutcome`, `triage.ts`), in the transaction that closes the
 * request.
 *
 * A done generation is also applied to the organization's test questions
 * (`applyGeneratedQuestions`, `evaluation-questions.ts`), in the transaction
 * that closes the request: the questions enter the set, and the request
 * keeps counts only.
 *
 * Each kind is one entry of `AI_KINDS`: its name on the queue, its limit,
 * its deadline, its job options, how its result is read, what of it the row
 * keeps and what a done request changes besides its own row. A new kind is
 * its name in `FAQ_AI_KINDS` (`policy.ts`), its entry here and its case in
 * `applyAiResult`; until then its results are `unhandled`.
 *
 * The text a request is about (a question, an answer, the organization's
 * instructions, its services, the customer's words of a search) goes to the
 * job and nowhere else: never to the request row, a log line, an audit event
 * or an error. A result's text is kept on the row (`result_json`) and on the
 * version. A triage is the exception: the question it writes comes from
 * customer speech, so its row keeps the decision and never that question.
 * So is a generation: the questions it writes go to the organization's set,
 * and its row keeps how many. A log line carries ids, the kind, the state,
 * counts, tokens and short codes.
 */

import type { JobsOptions } from "bullmq";
import type { z } from "zod";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  aiGenerateQuestionsResultSchema,
  aiSuggestAnswerPayloadSchema,
  aiSuggestAnswerResultSchema,
  aiTriageResultSchema,
  aiValidateResultSchema,
  isKnowledgeBatchKind,
  KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH,
  KNOWLEDGE_SERVICE_NAME_MAX_LENGTH,
  KNOWLEDGE_SERVICES_MAX_ITEMS,
  knowledgeRequestSchema,
  type AiGenerateQuestionsResult,
  type AiSuggestAnswerPayload,
  type AiSuggestAnswerResult,
  type AiTriageResult,
  type AiValidatePayload,
  type AiValidateResult,
  type KnowledgeAiRequestKind,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import {
  KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS,
  KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
} from "@/lib/queues.js";
import { readAgentInstructions } from "@/modules/orchestration/agent-profiles.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  applyGeneratedQuestions,
  prepareGeneration,
  recordGenerationRequested,
} from "./evaluation-questions.js";
import {
  cutText,
  FAQ_AI_ASKED_KINDS,
  FAQ_AI_KINDS,
  faqAiLocale,
  faqAuthorRef,
  itemStatus,
  requireFaqMinimum,
  type FaqAiAskedKind,
  type FaqAiErrorCode,
  type FaqAiKind,
  type FaqCaller,
} from "./policy.js";
import {
  closeFaqAiRequest,
  countFaqAiRequestsInWindow,
  expireFaqAiRequests,
  findFaqAiRequest,
  hasQueuedFaqAiRequest,
  insertFaqAiRequest,
  listFaqActiveServices,
  listFaqTriageDueOrganizations,
  lockFaqOrganization,
  readFaqItem,
  readFaqOrganizationLocale,
  writeFaqVersionValidation,
  type FaqAiRequestRow,
  type FaqDbOrTx,
  type FaqItemView,
  type FaqServiceRow,
  type FaqVersionRow,
} from "./repository.js";
import { enqueueKnowledgeRequest, indexErrorFields } from "./request-queue.js";
import {
  checkFaqInput,
  faqAiSuggestAnswerSchema,
  faqItemStateOf,
  type FaqAiSuggestAnswerRequest,
} from "./schemas.js";
import { applyTriageOutcome, takeNextTriage } from "./triage.js";

export { FAQ_AI_LOCALE_FALLBACK } from "./policy.js";
export type { FaqAiAskedKind, FaqAiErrorCode, FaqAiKind, FaqAiState } from "./policy.js";
export type { FaqAiRequestRow } from "./repository.js";

/** The window the limit of a suggestion and of a validation is counted in. */
export const FAQ_AI_WINDOW_SECONDS = 60;
/** The window the limit of the triages is counted in: one day. */
export const FAQ_AI_TRIAGE_WINDOW_SECONDS = 86_400;
/** The window the limit of the generations of test questions is counted in: one day. */
export const FAQ_AI_GENERATE_WINDOW_SECONDS = 86_400;
/** Organizations one run of the sweep starts a triage for at most; the next run takes the rest. */
export const FAQ_AI_TRIAGE_SWEEP_BATCH_SIZE = 100;
/** Overdue requests one statement of the sweep closes. */
export const FAQ_AI_SWEEP_BATCH_SIZE = 100;
/** Statements one run of the sweep makes at most; the next run takes the rest. */
export const FAQ_AI_SWEEP_MAX_BATCHES = 10;

type Json = Record<string, unknown>;

// ----- The limit of a kind -----

/**
 * Whether one more request fits the limit, from how many of its kind the
 * organization made inside the window and when the oldest of them was made.
 * At the limit it is refused until that oldest one leaves the window: the
 * seconds until then, rounded up, at least 1.
 */
export function aiRequestLimit(v: {
  count: number;
  oldest: Date | null;
  now: Date;
  limit: number;
  windowSeconds: number;
}): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  if (v.count < v.limit) return { allowed: true };
  // Without the oldest one there is nothing to wait for but the whole window.
  const leavesAt = (v.oldest ?? v.now).getTime() + v.windowSeconds * 1000;
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil((leavesAt - v.now.getTime()) / 1000)),
  };
}

// ----- What a request carries -----

const servicePayloadSchema = aiSuggestAnswerPayloadSchema.shape.services.element;

/**
 * The payload of an `ai.suggest_answer`: the question and its category, the
 * language (`FAQ_AI_LOCALE_FALLBACK` without a usable one), the
 * organization's instructions to its agent cut to the contract's length, and
 * its services, at most as many as the contract takes, each with its name
 * trimmed and cut. A service the contract does not take (no name, a currency
 * that is not a code, a negative number) is left out, not sent wrong.
 */
export function buildSuggestAnswerPayload(v: {
  question: string;
  category: string | null;
  locale: string | null;
  instructions: string;
  services: readonly FaqServiceRow[];
}): AiSuggestAnswerPayload {
  const services: AiSuggestAnswerPayload["services"] = [];
  for (const service of v.services) {
    if (services.length >= KNOWLEDGE_SERVICES_MAX_ITEMS) break;
    const candidate = servicePayloadSchema.safeParse({
      name: cutText(service.name.trim(), KNOWLEDGE_SERVICE_NAME_MAX_LENGTH),
      duration_minutes: service.duration_minutes,
      price_amount: service.price_amount,
      currency: service.currency,
    });
    if (candidate.success) services.push(candidate.data);
  }
  return {
    question: v.question,
    category: v.category,
    locale: faqAiLocale(v.locale),
    instructions: cutText(v.instructions, KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH),
    services,
  };
}

/** The payload of an `ai.validate`: the version as it is, and the language. */
export function buildValidatePayload(
  version: FaqVersionRow,
  locale: string | null,
): AiValidatePayload {
  return {
    item_id: version.item_id,
    version_id: version.id,
    question: version.question,
    answer: version.answer,
    category: version.category,
    keywords: [...version.keywords],
    sensitive: version.sensitive,
    locale: faqAiLocale(locale),
  };
}

/**
 * The version a validation is about: the one being edited, that is the
 * pending version; with no pending version, the published one. Throws
 * `FAQ_INVALID_STATE` for an archived item and for one with neither.
 */
export function validationTarget(view: FaqItemView): FaqVersionRow {
  if (view.item.archived_at !== null) {
    throw errors.faqInvalidState(view.item.id, "validate", "archived");
  }
  const version = view.pending ?? view.published;
  if (!version) {
    throw errors.faqInvalidState(view.item.id, "validate", itemStatus(faqItemStateOf(view)).status);
  }
  return version;
}

// ----- Reading a result -----

/** A result read by its kind's schema, or the first place where it does not fit. */
export type AiResultRead<R> =
  | { ok: true; value: R }
  /** `issue` is the schema's code and `field` the path: never a value. */
  | { ok: false; issue: string; field: string };

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` with only the keys named: what this version of the contract knows. */
function knownKeys(value: Json, keys: readonly string[]): Json {
  const out: Json = {};
  for (const key of keys) if (Object.hasOwn(value, key)) out[key] = value[key];
  return out;
}

function readWith<S extends z.ZodType>(schema: S, value: unknown): AiResultRead<z.output<S>> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const first = parsed.error.issues[0];
  return {
    ok: false,
    issue: first?.code ?? "invalid",
    field: (first?.path ?? []).map(String).join("."),
  };
}

const SUGGEST_RESULT_KEYS = Object.keys(aiSuggestAnswerResultSchema.shape);
// Both formats of a validation have the same three keys.
const VALIDATE_RESULT_KEYS = Object.keys(aiValidateResultSchema.options[0].shape);
const FINDING_KEYS = Object.keys(aiValidateResultSchema.options[0].shape.findings.element.shape);

function readSuggestResult(result: Json): AiResultRead<AiSuggestAnswerResult> {
  return readWith(aiSuggestAnswerResultSchema, knownKeys(result, SUGGEST_RESULT_KEYS));
}

function readValidateResult(result: Json): AiResultRead<AiValidateResult> {
  const known = knownKeys(result, VALIDATE_RESULT_KEYS);
  const findings = known["findings"];
  if (Array.isArray(findings)) {
    known["findings"] = findings.map((entry: unknown) =>
      isPlainObject(entry) ? knownKeys(entry, FINDING_KEYS) : entry,
    );
  }
  return readWith(aiValidateResultSchema, known);
}

/** The keys of each of the three formats of a triage, by the outcome that names it. */
const TRIAGE_RESULT_KEYS = new Map<string, string[]>(
  aiTriageResultSchema.options.map((format) => [
    format.shape.outcome.value,
    Object.keys(format.shape),
  ]),
);

function readTriageResult(result: Json): AiResultRead<AiTriageResult> {
  const outcome = result["outcome"];
  const keys = typeof outcome === "string" ? TRIAGE_RESULT_KEYS.get(outcome) : undefined;
  // Without an outcome this version knows there is no format to read it by:
  // only the outcome is looked at, and the schema refuses it.
  return readWith(aiTriageResultSchema, knownKeys(result, keys ?? ["outcome"]));
}

const GENERATE_RESULT_KEYS = Object.keys(aiGenerateQuestionsResultSchema.shape);
const GENERATED_QUESTION_KEYS = Object.keys(
  aiGenerateQuestionsResultSchema.shape.questions.element.shape,
);

/** The contract closes neither the result nor its questions: the known keys of both are read. */
function readGenerateResult(result: Json): AiResultRead<AiGenerateQuestionsResult> {
  const known = knownKeys(result, GENERATE_RESULT_KEYS);
  const questions = known["questions"];
  if (Array.isArray(questions)) {
    known["questions"] = questions.map((entry: unknown) =>
      isPlainObject(entry) ? knownKeys(entry, GENERATED_QUESTION_KEYS) : entry,
    );
  }
  return readWith(aiGenerateQuestionsResultSchema, known);
}

// ----- The kinds -----

/** What the module needs to know of one kind of request. `R` is its result. */
interface AiKindSpec<R> {
  /** The kind on the queue. */
  wire: KnowledgeAiRequestKind;
  /** How many of the kind an organization may have in one window, and the window. */
  limit(): number;
  windowSeconds: number;
  /** How long a result is awaited. */
  timeoutSeconds(): number;
  /** The job options, without the `jobId` (always the request id). */
  jobOptions: JobsOptions;
  /**
   * `result` of a done request. Keys this version does not know are ignored
   * (the contract leaves these objects open, and a later harness may add
   * one); the required fields and the limits are checked.
   */
  readResult(result: Json): AiResultRead<R>;
  /** What a log line may say of a result: counts, never its text. */
  counts(result: R): Json;
  /** What of a done result the request row keeps; the whole result when absent. */
  kept?(result: R): Json;
  /**
   * What a done request changes besides its own row, in the transaction that
   * closes it. Returns what a log line may say of it.
   */
  afterDone?(tx: FaqDbOrTx, request: FaqAiRequestRow, result: R): Promise<Json>;
}

/** A kind a person asks for: past its limit the refusal names a scope. */
interface AskedKindSpec<R> extends AiKindSpec<R> {
  scope: string;
}

const AI_KINDS: {
  suggest_answer: AskedKindSpec<AiSuggestAnswerResult>;
  validate: AskedKindSpec<AiValidateResult>;
  triage: AiKindSpec<AiTriageResult>;
  generate_questions: AskedKindSpec<AiGenerateQuestionsResult>;
} = {
  suggest_answer: {
    wire: "ai.suggest_answer",
    limit: () => env().FAQ_AI_SUGGEST_PER_MINUTE,
    windowSeconds: FAQ_AI_WINDOW_SECONDS,
    scope: "faq-ai-suggest-answer",
    timeoutSeconds: () => env().FAQ_AI_REQUEST_TIMEOUT_SECONDS,
    jobOptions: KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
    readResult: readSuggestResult,
    counts: (result) => ({
      compared: result.compared,
      missing: result.missing.length,
      used_items: result.used_item_ids.length,
    }),
  },
  validate: {
    wire: "ai.validate",
    limit: () => env().FAQ_AI_VALIDATE_PER_MINUTE,
    windowSeconds: FAQ_AI_WINDOW_SECONDS,
    scope: "faq-ai-validate",
    timeoutSeconds: () => env().FAQ_AI_REQUEST_TIMEOUT_SECONDS,
    jobOptions: KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
    readResult: readValidateResult,
    counts: (result) => ({ compared: result.compared, findings: result.findings.length }),
    // The version takes the validation only if it is still as it was.
    async afterDone(tx, request, result) {
      const written = await writeFaqVersionValidation(tx, {
        organizationId: request.organization_id,
        requestId: request.id,
        state: result.verdict,
        json: { compared: result.compared, findings: result.findings },
      });
      return { validation_written: written };
    },
  },
  triage: {
    wire: "ai.triage",
    limit: () => env().FAQ_AI_TRIAGE_PER_DAY,
    windowSeconds: FAQ_AI_TRIAGE_WINDOW_SECONDS,
    timeoutSeconds: () => env().FAQ_AI_TRIAGE_TIMEOUT_SECONDS,
    jobOptions: KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS,
    readResult: readTriageResult,
    // What a log line says of a triage is what was done with it (`afterDone`).
    counts: () => ({}),
    // The decision, never the question of a `new`: that question is written
    // from customer speech, and belongs to the organization only once it is
    // an item.
    kept(result) {
      if (result.outcome === "match") return { outcome: result.outcome, item_id: result.item_id };
      if (result.outcome === "discard") return { outcome: result.outcome, reason: result.reason };
      return { outcome: result.outcome };
    },
    // The search leaves the waiting line, and the candidate is counted or created.
    afterDone: async (tx, request, result) => ({
      ...(await applyTriageOutcome(tx, request, result)),
    }),
  },
  generate_questions: {
    wire: "ai.generate_questions",
    limit: () => env().FAQ_AI_GENERATE_PER_DAY,
    windowSeconds: FAQ_AI_GENERATE_WINDOW_SECONDS,
    scope: "faq-ai-generate-questions",
    timeoutSeconds: () => env().FAQ_AI_GENERATE_TIMEOUT_SECONDS,
    // A long request: it travels on the batch queue, and is tried once.
    jobOptions: KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
    readResult: readGenerateResult,
    // What a log line says of a generation is what was done with it (`afterDone`).
    counts: () => ({}),
    // Counts, never a question. The row is closed with what the result
    // brought and nothing inserted yet: `afterDone` writes what was.
    kept: (result) => ({
      written: result.questions.length,
      inserted: 0,
      skipped: result.questions.length,
      dropped: result.dropped,
    }),
    // The questions enter the organization's set, and the row takes the counts.
    afterDone: async (tx, request, result) => ({
      ...(await applyGeneratedQuestions(tx, request, result)),
    }),
  },
};

/** The kind of a request row for a kind on the queue; null for one nothing here handles. */
function kindOfWire(wire: string): FaqAiKind | null {
  return FAQ_AI_KINDS.find((kind) => AI_KINDS[kind].wire === wire) ?? null;
}

/**
 * `result` of a done request of `kind`, read as `applyAiResult` reads it:
 * unknown keys ignored, everything else checked.
 */
export function readAiResult(kind: FaqAiKind, result: Json): AiResultRead<object> {
  return AI_KINDS[kind].readResult(result);
}

// ----- Asking -----

function requireAiEnabled(): void {
  if (!env().FAQ_AI_ENABLED) throw errors.faqAiDisabled();
}

/** What a request is about, read inside its transaction. */
interface AiSubject {
  itemId: string | null;
  versionId: string | null;
  /** The payload of the kind. Its text goes to the job only. */
  payload: unknown;
  /**
   * What asking records besides the request row, in the same transaction,
   * once the row is inserted. Absent for the requests that change nothing of
   * the organization's content: their row is the record.
   */
  opened?(row: FaqAiRequestRow): Promise<void>;
}

/**
 * Opens a request and sends it. In one transaction, under the organization's
 * FAQ lock: the limit of the kind (`RATE_LIMITED` at the limit, and no row),
 * then `subject`, then the row, `queued`, then what the subject records of
 * it (`opened`). After the commit the job goes on the queue, with the
 * bounded wait every knowledge request has.
 */
async function openAiRequest<R>(
  kind: FaqAiAskedKind,
  spec: AskedKindSpec<R>,
  organizationId: string,
  caller: FaqCaller,
  subject: (tx: FaqDbOrTx) => Promise<AiSubject>,
): Promise<FaqAiRequestRow> {
  const requestedBy = faqAuthorRef(caller.author);

  const { row, request } = await getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    const window = await countFaqAiRequestsInWindow(tx, organizationId, kind, spec.windowSeconds);
    const verdict = aiRequestLimit({
      ...window,
      limit: spec.limit(),
      windowSeconds: spec.windowSeconds,
    });
    if (!verdict.allowed) throw errors.rateLimited(verdict.retryAfterSeconds, spec.scope);

    const about = await subject(tx);
    const parsed = knowledgeRequestSchema.safeParse({
      request_id: uuidv7(),
      organization_id: organizationId,
      kind: spec.wire,
      payload: about.payload,
    });
    if (!parsed.success) {
      // By the field only: the message of an issue can quote the value.
      const field = (parsed.error.issues[0]?.path ?? []).map(String).join(".");
      throw errors.internal(
        `faq ai: the ${spec.wire} request does not fit the contract (${field})`,
      );
    }
    const inserted = await insertFaqAiRequest(tx, {
      id: parsed.data.request_id,
      organizationId,
      kind,
      requestedBy,
      itemId: about.itemId,
      versionId: about.versionId,
      unansweredId: null,
      timeoutSeconds: spec.timeoutSeconds(),
    });
    if (about.opened) await about.opened(inserted);
    return { row: inserted, request: parsed.data };
  });

  await sendAiRequest(spec, row, request);
  return row;
}

/**
 * After the commit: puts the request on the queue, the request id as the
 * job's id, and says whether the queue took it. A request that does not
 * reach the queue will never be answered: its row is closed as `failed` with
 * `not_queued`. Never throws.
 */
async function queueAiRequest<R>(
  spec: AiKindSpec<R>,
  row: FaqAiRequestRow,
  request: KnowledgeRequest,
): Promise<boolean> {
  const outcome = await enqueueKnowledgeRequest(request, {
    ...spec.jobOptions,
    jobId: request.request_id,
  });
  if (outcome.queued) return true;

  const fields = {
    request_id: row.id,
    organization_id: row.organization_id,
    kind: request.kind,
  };
  logger().warn({ ...fields, ...outcome.failure }, "faq ai: the request was not queued");
  try {
    await closeFaqAiRequest(getDb(), {
      organizationId: row.organization_id,
      requestId: row.id,
      kind: row.kind,
      state: "failed",
      result: null,
      errorCode: "not_queued" satisfies FaqAiErrorCode,
      usage: null,
    });
  } catch (err) {
    // The caller is told the truth all the same; the deadline closes the row.
    logger().error(
      { ...fields, ...indexErrorFields(err) },
      "faq ai: a request that was not queued could not be closed; its deadline will close it",
    );
  }
  return false;
}

/**
 * The same for a request a person waits for: one that does not reach the
 * queue is answered `UPSTREAM_UNAVAILABLE`, naming the request and the queue
 * of its kind.
 */
async function sendAiRequest<R>(
  spec: AiKindSpec<R>,
  row: FaqAiRequestRow,
  request: KnowledgeRequest,
): Promise<void> {
  if (await queueAiRequest(spec, row, request)) return;
  throw errors.upstreamUnavailable(undefined, {
    dependency: isKnowledgeBatchKind(request.kind)
      ? "knowledge_batch_queue"
      : "knowledge_requests_queue",
    request_id: row.id,
  });
}

/**
 * Asks for a suggested answer to a question. The request carries the
 * question and its category, the organization's language, the instructions
 * the organization wrote for its agent and its active services. When
 * `item_id` is given, the item must be the organization's (`NOT_FOUND`
 * otherwise) and is recorded on the request.
 *
 * Refuses with `FAQ_AI_DISABLED` (503) when these requests are turned off,
 * `RATE_LIMITED` (429) at `FAQ_AI_SUGGEST_PER_MINUTE`, and
 * `UPSTREAM_UNAVAILABLE` (502) when the job cannot be queued.
 */
export async function requestSuggestion(
  organizationId: string,
  input: FaqAiSuggestAnswerRequest,
  caller: FaqCaller,
): Promise<FaqAiRequestRow> {
  requireFaqMinimum(caller, "suggest_answer");
  const body = checkFaqInput(faqAiSuggestAnswerSchema, input);
  requireAiEnabled();

  // Read before the transaction: while it holds the organization's lock it
  // must not wait for a second connection.
  const db = getDb();
  const locale = await readFaqOrganizationLocale(db, organizationId);
  if (locale === null) throw errors.notFound("Organization", organizationId);
  const instructions = await readAgentInstructions(organizationId);
  const services = await listFaqActiveServices(db, organizationId, KNOWLEDGE_SERVICES_MAX_ITEMS);
  const payload = buildSuggestAnswerPayload({
    question: body.question,
    category: body.category ?? null,
    locale,
    instructions,
    services,
  });

  return openAiRequest(
    "suggest_answer",
    AI_KINDS.suggest_answer,
    organizationId,
    caller,
    async (tx) => {
      if (body.item_id !== undefined && !(await readFaqItem(tx, organizationId, body.item_id))) {
        throw errors.notFound("FAQ item", body.item_id);
      }
      return { itemId: body.item_id ?? null, versionId: null, payload };
    },
  );
}

/**
 * Asks for the validation of the version of an item that is being edited
 * (`validationTarget`) against the published items. The request records the
 * item, the version and the time the version was last changed, so that the
 * result is written on the version only if it did not change meanwhile.
 *
 * Refuses with `NOT_FOUND` for an item that is not the organization's,
 * `FAQ_INVALID_STATE` (409) for an archived item, and as `requestSuggestion`
 * does, with `FAQ_AI_VALIDATE_PER_MINUTE` as the limit.
 */
export async function requestValidation(
  organizationId: string,
  itemId: string,
  caller: FaqCaller,
): Promise<FaqAiRequestRow> {
  requireFaqMinimum(caller, "validate");
  requireAiEnabled();

  return openAiRequest("validate", AI_KINDS.validate, organizationId, caller, async (tx) => {
    // Locked: no save can change the version between this read and the row
    // that records its time of last change.
    const view = await readFaqItem(tx, organizationId, itemId, { forUpdate: true });
    if (!view) throw errors.notFound("FAQ item", itemId);
    const version = validationTarget(view);
    const locale = await readFaqOrganizationLocale(tx, organizationId);
    return {
      itemId: view.item.id,
      versionId: version.id,
      payload: buildValidatePayload(version, locale),
    };
  });
}

/**
 * Asks the AI to write test questions for the evaluation of the
 * organization's FAQ. What is asked for is decided here, not by whoever
 * asks (`prepareGeneration`): how many questions for which items, and how
 * many that no item answers. The request is about no item and no version.
 *
 * Inside the transaction that opens it, after the limit of the kind:
 *
 *  - an organization has one generation on its way at a time: asked while
 *    another is `queued`, it is refused with `FAQ_INVALID_STATE` and the
 *    reason `generation_running`;
 *  - with nothing to ask for (the set is full, or every item has what it
 *    should), it is refused with `FAQ_INVALID_STATE` and the reason
 *    `nothing_to_generate`. Neither refusal writes a row;
 *  - once the row is inserted, `faq.evaluation_generation_requested` is
 *    recorded by whoever asked, with the request and the counts of what was
 *    asked for: a generation adds content to the organization.
 *
 * Refuses with `FAQ_AI_DISABLED` (503) when these requests are turned off,
 * `RATE_LIMITED` (429) at `FAQ_AI_GENERATE_PER_DAY` in 24 hours, and
 * `UPSTREAM_UNAVAILABLE` (502) when the job cannot be put on the batch
 * queue. It has `FAQ_AI_GENERATE_TIMEOUT_SECONDS` to be answered.
 */
export async function requestQuestionGeneration(
  organizationId: string,
  caller: FaqCaller,
): Promise<FaqAiRequestRow> {
  requireFaqMinimum(caller, "manage_evaluation");
  requireAiEnabled();

  return openAiRequest(
    "generate_questions",
    AI_KINDS.generate_questions,
    organizationId,
    caller,
    async (tx) => {
      if (await hasQueuedFaqAiRequest(tx, organizationId, "generate_questions")) {
        throw errors.faqGenerationRunning();
      }
      const generation = await prepareGeneration(tx, organizationId);
      return {
        itemId: null,
        versionId: null,
        payload: generation.payload,
        opened: (row) => recordGenerationRequested(tx, row, generation.asked, caller),
      };
    },
  );
}

/**
 * The organization's request, for whoever waits for it. A request of
 * another organization, one that does not exist and one of a kind nobody
 * asks for (a triage, which the system opens) get the same `NOT_FOUND`.
 */
export async function getAiRequest(
  organizationId: string,
  requestId: string,
  caller: FaqCaller,
): Promise<FaqAiRequestRow> {
  requireFaqMinimum(caller, "read");
  const row = await findFaqAiRequest(getDb(), organizationId, requestId);
  if (!row || !FAQ_AI_ASKED_KINDS.some((kind) => kind === row.kind)) {
    throw errors.notFound("FAQ AI request", requestId);
  }
  return row;
}

// ----- The triage: the system asks -----

/**
 * What became of an attempt to start a triage:
 *
 *  - `started`: a request was opened for the organization's next search and
 *    its job is on the queue;
 *  - `disabled`: the requests that call a model are turned off;
 *  - `in_flight`: a triage of the organization is still on its way;
 *  - `limit`: the organization had its day's triages;
 *  - `nothing`: no search of the organization can be sent now;
 *  - `unsendable`: the next search does not fit the contract; its attempt
 *    was counted and nothing was sent;
 *  - `not_queued`: the request was opened and its job could not be queued;
 *    the request is closed as `failed`.
 */
export type TriageStart =
  | { started: true; request_id: string; unanswered_id: string }
  | { started: false; reason: "disabled" | "in_flight" | "limit" | "nothing" | "unsendable" }
  | { started: false; reason: "not_queued"; request_id: string };

/** What the transaction of a start leaves to do after its commit. */
type TriageOpening =
  | { reason: "in_flight" | "limit" | "nothing" }
  | { reason: "unsendable"; unansweredId: string; attempt: number; field: string }
  | {
      reason: null;
      row: FaqAiRequestRow;
      request: KnowledgeRequest;
      unansweredId: string;
      attempt: number;
      candidates: number;
    };

/**
 * Starts the triage of the organization's next search, when one may start.
 * Nobody asked and nobody waits: it says what happened and never refuses.
 *
 * In one transaction, under the organization's FAQ lock: nothing happens
 * while a triage of the organization is `queued` (one at a time, so two
 * searches that ask the same new thing never become two candidates) or when
 * the organization had `FAQ_AI_TRIAGE_PER_DAY` triages in the last 24 hours;
 * otherwise the next search is taken and its attempt counted
 * (`takeNextTriage`), and the request is inserted: by the system, about the
 * search, with `FAQ_AI_TRIAGE_TIMEOUT_SECONDS` to be answered. After the
 * commit the job goes on the queue, with the bounded wait every knowledge
 * request has; one that cannot be queued leaves the request `failed` with
 * `not_queued`, and the search waiting for a later attempt.
 *
 * The text of the search goes from its row to the job and nowhere else. An
 * unexpected error (the database is down) is thrown, with nothing opened.
 */
export async function startTriage(organizationId: string): Promise<TriageStart> {
  if (!env().FAQ_AI_ENABLED) return { started: false, reason: "disabled" };
  const spec = AI_KINDS.triage;
  const ids = { organization_id: organizationId, kind: spec.wire };

  const opening = await getDb().transaction(async (tx): Promise<TriageOpening> => {
    if (!(await lockFaqOrganization(tx, organizationId))) return { reason: "nothing" };
    if (await hasQueuedFaqAiRequest(tx, organizationId, "triage")) return { reason: "in_flight" };
    const window = await countFaqAiRequestsInWindow(
      tx,
      organizationId,
      "triage",
      spec.windowSeconds,
    );
    const verdict = aiRequestLimit({
      ...window,
      limit: spec.limit(),
      windowSeconds: spec.windowSeconds,
    });
    if (!verdict.allowed) return { reason: "limit" };

    const next = await takeNextTriage(tx, organizationId);
    if (next === null) return { reason: "nothing" };
    const parsed = knowledgeRequestSchema.safeParse({
      request_id: uuidv7(),
      organization_id: organizationId,
      kind: spec.wire,
      payload: next.payload,
    });
    if (!parsed.success) {
      // By the field only: the message of an issue can quote the value. The
      // attempt stays counted, so this search does not hold the line.
      return {
        reason: "unsendable",
        unansweredId: next.unansweredId,
        attempt: next.attempt,
        field: (parsed.error.issues[0]?.path ?? []).map(String).join("."),
      };
    }
    const row = await insertFaqAiRequest(tx, {
      id: parsed.data.request_id,
      organizationId,
      kind: "triage",
      requestedBy: { type: "system", id: null },
      itemId: null,
      versionId: null,
      unansweredId: next.unansweredId,
      timeoutSeconds: spec.timeoutSeconds(),
    });
    return {
      reason: null,
      row,
      request: parsed.data,
      unansweredId: next.unansweredId,
      attempt: next.attempt,
      candidates: next.payload.candidates.length,
    };
  });

  if (opening.reason === "limit") {
    logger().info(
      { ...ids, limit: spec.limit() },
      "faq triage: the organization had its day's triages; its searches wait",
    );
    return { started: false, reason: "limit" };
  }
  if (opening.reason === "unsendable") {
    logger().warn(
      {
        ...ids,
        unanswered_id: opening.unansweredId,
        attempt: opening.attempt,
        field: opening.field,
      },
      "faq triage: a search does not fit the contract; nothing was sent",
    );
    return { started: false, reason: "unsendable" };
  }
  if (opening.reason !== null) return { started: false, reason: opening.reason };

  const { row, request } = opening;
  if (!(await queueAiRequest(spec, row, request))) {
    return { started: false, reason: "not_queued", request_id: row.id };
  }
  logger().info(
    {
      ...ids,
      request_id: row.id,
      unanswered_id: opening.unansweredId,
      attempt: opening.attempt,
      candidates: opening.candidates,
    },
    "faq triage: a search was sent to its triage",
  );
  return { started: true, request_id: row.id, unanswered_id: opening.unansweredId };
}

/**
 * After a triage ended: the organization's next one, started without ever
 * failing what came before it. When it cannot be started (the database is
 * down) the sweep starts it, within a minute.
 */
async function startNextTriage(organizationId: string): Promise<void> {
  try {
    await startTriage(organizationId);
  } catch (err) {
    logger().error(
      { organization_id: organizationId, kind: AI_KINDS.triage.wire, ...indexErrorFields(err) },
      "faq triage: the next triage could not be started; the sweep starts it",
    );
  }
}

/**
 * The sweep's part: starts a triage for every organization that has a search
 * to send, none on its way and room in its day's limit, at most
 * `FAQ_AI_TRIAGE_SWEEP_BATCH_SIZE` organizations per run. Each start is its
 * own transaction under the organization's FAQ lock and checks again there,
 * so two worker processes never start two for the same organization: the
 * second finds the first one's request. With the requests that call a model
 * turned off, nothing is read.
 *
 * It is what starts the first triage of an organization, the one after a
 * triage that got no result by its deadline, and whatever a result could
 * not start. When the queue does not take a request the run stops there:
 * every further start would only open a request to close it.
 *
 * Returns how many triages were started.
 */
export async function startDueTriages(): Promise<number> {
  const cfg = env();
  if (!cfg.FAQ_AI_ENABLED) return 0;
  const spec = AI_KINDS.triage;
  const organizations = await listFaqTriageDueOrganizations(getDb(), {
    maxAttempts: cfg.FAQ_AI_TRIAGE_MAX_ATTEMPTS,
    perWindow: spec.limit(),
    windowSeconds: spec.windowSeconds,
    limit: FAQ_AI_TRIAGE_SWEEP_BATCH_SIZE,
  });
  let started = 0;
  for (const organizationId of organizations) {
    const start = await startTriage(organizationId);
    if (start.started) started += 1;
    else if (start.reason === "not_queued") break;
  }
  return started;
}

// ----- The harness's answer -----

/**
 * What became of a result of a request that calls a model:
 *
 *  - `applied`: the request was closed with it, as `done` or as `failed`;
 *  - `unknown`: no request of that organization and kind has that id;
 *  - `already_closed`: the request ended before (a repeated result, or one
 *    that arrived after the deadline);
 *  - `unhandled`: a kind of the contract nothing here handles yet.
 */
export type AiResultOutcome = "applied" | "unknown" | "already_closed" | "unhandled";

/** What a result makes of its request. */
type AiClosing<R> =
  | { state: "done"; result: R }
  | { state: "failed"; errorCode: FaqAiErrorCode; issue?: { issue: string; field: string } };

async function applyWith<R>(
  kind: FaqAiKind,
  spec: AiKindSpec<R>,
  result: KnowledgeResult,
): Promise<AiResultOutcome> {
  let closing: AiClosing<R>;
  if (result.status === "failed") {
    closing = { state: "failed", errorCode: result.error.code };
  } else {
    const read = spec.readResult(result.result);
    closing = read.ok
      ? { state: "done", result: read.value }
      : // Done, but not with what the contract says: nothing of it is kept.
        { state: "failed", errorCode: "internal", issue: { issue: read.issue, field: read.field } };
  }
  const usage = result.usage ?? null;
  const ids = {
    request_id: result.request_id,
    organization_id: result.organization_id,
    kind: result.kind,
  };

  const extra = await getDb().transaction(async (tx) => {
    const closed = await closeFaqAiRequest(tx, {
      organizationId: result.organization_id,
      requestId: result.request_id,
      kind,
      state: closing.state,
      result:
        closing.state === "done" ? (spec.kept ? spec.kept(closing.result) : closing.result) : null,
      errorCode: closing.state === "failed" ? closing.errorCode : null,
      usage,
    });
    if (!closed) return null;
    if (closing.state !== "done") return {};
    return {
      ...spec.counts(closing.result),
      ...(spec.afterDone ? await spec.afterDone(tx, closed, closing.result) : {}),
    };
  });

  if (extra === null) {
    // Nothing was closed: either nobody made that request, or it already ended.
    const existing = await findFaqAiRequest(getDb(), result.organization_id, result.request_id);
    const outcome: AiResultOutcome =
      existing !== null && existing.kind === kind ? "already_closed" : "unknown";
    logger().warn(
      { ...ids, status: result.status, outcome },
      "faq ai: a result arrived for a request that does not await one; nothing changed",
    );
    return outcome;
  }

  const fields: Json = { ...ids, state: closing.state };
  if (closing.state === "failed") fields["error_code"] = closing.errorCode;
  if (usage !== null) {
    fields["input_tokens"] = usage.input_tokens;
    fields["output_tokens"] = usage.output_tokens;
  }
  if (closing.state === "failed" && closing.issue) {
    logger().warn(
      { ...fields, ...closing.issue },
      "faq ai: a done result outside the contract closed its request as failed",
    );
  } else {
    logger().info({ ...fields, ...extra }, "faq ai: a request ended");
  }
  return "applied";
}

/**
 * Applies the result of a request that calls a model (`ai.*`), already read
 * as a `KnowledgeResult`.
 *
 * | Result                          | Request afterwards              |
 * |---------------------------------|---------------------------------|
 * | done, fits its kind             | `done`, with the result         |
 * | done, does not fit its kind     | `failed`, `internal`            |
 * | failed                          | `failed`, the result's code     |
 *
 * `usage`, when the result has it, is stored on the row in the three cases.
 * The row is closed by one UPDATE that only takes a `queued` request of that
 * organization and kind, so two workers never both apply, and a result that
 * is repeated, late or for nobody changes nothing (`AiResultOutcome`).
 *
 * A validation that was done is written on its version in the same
 * transaction, only if the version is still as it was when the request was
 * made; otherwise the request is `done` all the same and the version is left
 * alone.
 *
 * A triage that was done is applied to its search in the same transaction
 * (`applyTriageOutcome`): the search leaves the waiting line and its text is
 * erased. Of the result the row keeps the decision (the outcome, and the
 * item of a match or the reason of a discard), never the question a `new`
 * wrote. A triage that failed leaves its search waiting. Either way the
 * organization's triage in flight ended, and its next one is started right
 * after (`startTriage`), so that a line of searches does not wait for the
 * sweep once each; a result that changed nothing starts nothing.
 *
 * A generation of test questions that was done is applied to the
 * organization's set in the same transaction (`applyGeneratedQuestions`):
 * each question enters it, unless its text already exists, its item is no
 * longer the organization's or the set is full. Of the result the row keeps
 * the counts (`written`, `inserted`, `skipped`, `dropped`), never a
 * question. A generation that failed adds nothing.
 *
 * An unexpected error (the database is down) is thrown, with nothing half
 * applied: the queue tries the result again.
 */
export async function applyAiResult(result: KnowledgeResult): Promise<AiResultOutcome> {
  const kind = kindOfWire(result.kind);
  if (kind === null) {
    // Of the result only its ids, its kind and its status are logged: the
    // rest is text a model wrote.
    logger().warn(
      {
        request_id: result.request_id,
        organization_id: result.organization_id,
        kind: result.kind,
        status: result.status,
      },
      "faq ai: the result of a request that calls a model arrived and nothing handles it yet",
    );
    return "unhandled";
  }
  // One call per kind, so each result is read and applied with its own type.
  // A kind added to `FAQ_AI_KINDS` without its case here does not compile.
  switch (kind) {
    case "suggest_answer":
      return applyWith(kind, AI_KINDS.suggest_answer, result);
    case "validate":
      return applyWith(kind, AI_KINDS.validate, result);
    case "triage": {
      const outcome = await applyWith(kind, AI_KINDS.triage, result);
      if (outcome === "applied") await startNextTriage(result.organization_id);
      return outcome;
    }
    case "generate_questions":
      return applyWith(kind, AI_KINDS.generate_questions, result);
  }
}

// ----- The deadline -----

/**
 * Closes every request, of any organization and kind, that is still `queued`
 * past its deadline: `failed` with `timeout`, finished at `now`. In batches
 * of `FAQ_AI_SWEEP_BATCH_SIZE`, at most `FAQ_AI_SWEEP_MAX_BATCHES` per run,
 * each one statement that locks its rows and skips the locked ones: two
 * worker processes never close the same request. Returns how many it closed.
 *
 * A harness that does not know these kinds answers nothing for them: this is
 * what ends such a request.
 */
export async function closeOverdueAiRequests(now: Date): Promise<number> {
  const db = getDb();
  let closed = 0;
  for (let batch = 0; batch < FAQ_AI_SWEEP_MAX_BATCHES; batch++) {
    const rows = await expireFaqAiRequests(db, now, FAQ_AI_SWEEP_BATCH_SIZE);
    for (const row of rows) {
      logger().warn(
        {
          request_id: row.id,
          organization_id: row.organization_id,
          kind: `ai.${row.kind}`,
          state: "failed",
          error_code: "timeout" satisfies FaqAiErrorCode,
        },
        "faq ai: no result by the deadline; the request was closed",
      );
    }
    closed += rows.length;
    if (rows.length < FAQ_AI_SWEEP_BATCH_SIZE) break;
  }
  return closed;
}
