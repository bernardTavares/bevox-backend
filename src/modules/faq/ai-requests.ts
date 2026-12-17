/**
 * The FAQ requests that call a language model on the harness (harness
 * contract 1.4.0): suggesting an answer for a question, validating the
 * version of an item that is being edited against the published items, and
 * triaging a search that found nothing. They travel on the same two queues
 * as the requests of the search copy (`index-sync.ts`), and do not touch
 * that copy. Since contract 1.5.0 there are two more, which take minutes:
 * writing test questions for the evaluation of the FAQ, and running an
 * evaluation round over them. Their requests travel on the batch queue (the
 * kind chooses the queue, `request-queue.ts`), and their results come back
 * as every other. Since contract 1.6.0 a third long one travels there: a
 * report of the auditor, which looks for problems between the items; and a
 * short one travels with the first three: one message of a person to the
 * auditor, which gets one answer.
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
 *  - `requestEvaluationRun`: a person asks for a full evaluation round. An
 *    organization has at most one full round on its way; what counts
 *    against the day's limit is the rounds a person asked for
 *    (`faq_evaluation_runs`), not the requests of the kind. What the round
 *    asks is decided by `prepareEvaluationRound` (`evaluation-runs.ts`). No
 *    audit event: the rows are the record.
 *  - `requestAuditRun`: a person asks for a report of the auditor. An
 *    organization has at most one report on its way, and that is looked at
 *    before the day's limit. What the report is asked with is decided by
 *    `prepareAuditReport` (`audit-runs.ts`). No audit event: the rows are
 *    the record.
 *  - `requestAuditMessage`: a person writes to the auditor. A short request,
 *    opened as a suggestion is: the limit of the day, then what the message
 *    names and carries (`prepareAuditMessage`, `audit-chat.ts`), the request
 *    row and the message row. Several may be on their way at once. No audit
 *    event either.
 *  - `startGeneratorRound`: the system asks for a full round, after a
 *    generation that added questions. It counts against no limit, and says
 *    what happened instead of refusing.
 *  - `startReviewRound`: a change was sent to review, and a review round
 *    evaluates it laid over what is published. Several may be on their way
 *    at once. It is held to a limit of its own, of review rounds in a day;
 *    at that limit, and with these requests turned off, no round is made and
 *    the versions record why. It says what happened instead of refusing
 *    (`evaluation-review.ts` calls it after the commit of a submit).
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
 *    is followed at once by the organization's next one, and a generation
 *    that added questions by a round over the organization's set.
 *  - `closeOverdueAiRequests`: the deadline, run by the FAQ sweep.
 *  - `getAiRequest`: the row, for whoever waits. A triage is never shown,
 *    and neither is a round, a report of the auditor nor a message to it,
 *    which are read through their own routes.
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
 * A done round is also applied to its rows and to the questions it measured
 * (`applyEvaluationResult`, `evaluation-runs.ts`), in the transaction that
 * closes the request, once the result was found to agree with its round
 * (`checkEvaluationResult`), before the statement that closes it. A result
 * that does not agree closes the request as failed, with nothing written.
 *
 * A done report of the auditor is checked the same way (`checkAuditResult`,
 * `audit-runs.ts`: every item its findings name is the organization's) and
 * then applied in the transaction that closes the request
 * (`applyAuditResult`): the findings that are new are written, and the
 * report takes the counts.
 *
 * A done message to the auditor is applied in the transaction that closes
 * the request (`applyAuditChatResult`, `audit-chat.ts`): the answer is
 * written and, when it proposes a finding that is kept, the finding. Nothing
 * of it is checked beforehand: an id that is not the organization's is
 * dropped, and never fails the request.
 *
 * Each kind is one entry of `AI_KINDS`: its name on the queue, its limit and
 * what counts against it, its deadline, its job options, how its result is
 * read, what a done result must agree with, what of it the row keeps and
 * what a done request changes besides its own row. A new kind is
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
 * and its row keeps how many. And so is a round: the answers and the judge's
 * sentences go to the rows of its results, and its request keeps counts. And
 * so is a report of the auditor: the explanations and the fixes go to the
 * rows of its findings, and its request keeps counts. And so is a message to
 * the auditor: the answer goes to the conversation and what it proposes to
 * the row of a finding, and its request keeps counts and codes. A log line
 * carries ids, the kind, the state, counts, tokens, the names of the models
 * and short codes.
 */

import type { JobsOptions } from "bullmq";
import type { z } from "zod";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import type { AgentConfigWire } from "@/integration/agent-profiles.schema.js";
import {
  aiAuditChatResultSchema,
  aiAuditFindingSchema,
  aiAuditFixSchema,
  aiAuditResultSchema,
  aiEvaluateResultEntrySchema,
  aiEvaluateResultSchema,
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
  type AiAuditChatResult,
  type AiAuditResult,
  type AiEvaluateResult,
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
import {
  AgentProfilesError,
  getAgentDispatchConfig,
  readAgentInstructions,
} from "@/modules/orchestration/agent-profiles.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  applyAuditChatResult,
  prepareAuditMessage,
  type FaqAuditChatApplied,
  type FaqAuditMessageView,
} from "./audit-chat.js";
import {
  applyAuditResult,
  checkAuditResult,
  prepareAuditReport,
  type FaqAuditApplied,
  type FaqAuditRunRow,
} from "./audit-runs.js";
import type {
  FaqEvaluationMode,
  FaqEvaluationSkip,
  FaqEvaluationTrigger,
  FaqReviewChange,
} from "./evaluation-policy.js";
import {
  applyGeneratedQuestions,
  prepareGeneration,
  recordGenerationRequested,
  type FaqGenerationApplied,
} from "./evaluation-questions.js";
import {
  applyEvaluationResult,
  checkEvaluationResult,
  fullRoundQuestions,
  prepareEvaluationRound,
  reviewRoundQuestions,
  type FaqEvaluationApplied,
  type FaqEvaluationRoundRefusal,
  type FaqEvaluationRunRow,
  type FaqRoundQuestion,
} from "./evaluation-runs.js";
import {
  countActiveFaqEvaluationQuestions,
  countFaqEvaluationRunsInWindow,
} from "./evaluation.repository.js";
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
  lockFaqReviewChanges,
  readFaqItem,
  readFaqOrganizationLocale,
  setFaqVersionEvaluation,
  writeFaqVersionValidation,
  type FaqAiRequestRow,
  type FaqAuthorRef,
  type FaqDbOrTx,
  type FaqItemView,
  type FaqServiceRow,
  type FaqVersionRow,
} from "./repository.js";
import { enqueueKnowledgeRequest, indexErrorFields } from "./request-queue.js";
import {
  checkFaqInput,
  faqAiSuggestAnswerSchema,
  faqAuditMessageSchema,
  faqItemStateOf,
  type FaqAiSuggestAnswerRequest,
  type FaqAuditMessageRequest,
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
/** The window the limit of the evaluation rounds a person asks for is counted in: one day. */
export const FAQ_AI_EVALUATION_WINDOW_SECONDS = 86_400;
/** The window the limit of the reports of the auditor is counted in: one day. */
export const FAQ_AI_AUDIT_WINDOW_SECONDS = 86_400;
/** The window the limit of the messages to the auditor is counted in: one day. */
export const FAQ_AI_AUDIT_CHAT_WINDOW_SECONDS = 86_400;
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

const EVALUATE_RESULT_KEYS = Object.keys(aiEvaluateResultSchema.shape);
// The schema of an entry is refined, and still an object: its fields are its shape.
const EVALUATE_ENTRY_KEYS = Object.keys(aiEvaluateResultEntrySchema.shape);

/** The contract closes neither the result nor its entries: the known keys of both are read. */
function readEvaluateResult(result: Json): AiResultRead<AiEvaluateResult> {
  const known = knownKeys(result, EVALUATE_RESULT_KEYS);
  const entries = known["results"];
  if (Array.isArray(entries)) {
    known["results"] = entries.map((entry: unknown) =>
      isPlainObject(entry) ? knownKeys(entry, EVALUATE_ENTRY_KEYS) : entry,
    );
  }
  return readWith(aiEvaluateResultSchema, known);
}

const AUDIT_RESULT_KEYS = Object.keys(aiAuditResultSchema.shape);
// The schema of a finding is refined, and still an object: its fields are its shape.
const AUDIT_FINDING_KEYS = Object.keys(aiAuditFindingSchema.shape);
/** The keys of each of the two formats of a fix, by the kind that names it. */
const AUDIT_FIX_KEYS = new Map<string, string[]>(
  aiAuditFixSchema.options.map((format) => [format.shape.kind.value, Object.keys(format.shape)]),
);

/**
 * A finding of the auditor with only the keys this version knows, of the
 * finding and of its fix: the same object in the result of a report and as
 * the proposal of a conversation. The items of a finding are closed.
 * Anything that is no object is left as it is, for the schema to refuse.
 */
function knownAuditFinding(entry: unknown): unknown {
  if (!isPlainObject(entry)) return entry;
  const finding = knownKeys(entry, AUDIT_FINDING_KEYS);
  const fix = finding["fix"];
  if (isPlainObject(fix)) {
    const kind = fix["kind"];
    const keys = typeof kind === "string" ? AUDIT_FIX_KEYS.get(kind) : undefined;
    // Without a kind this version knows there is no format to read the fix
    // by: only the kind is looked at, and the schema refuses it.
    finding["fix"] = knownKeys(fix, keys ?? ["kind"]);
  }
  return finding;
}

/**
 * The contract closes neither the result, nor a finding, nor its fix: the
 * known keys of the three are read. The items of a finding are closed.
 */
function readAuditResult(result: Json): AiResultRead<AiAuditResult> {
  const known = knownKeys(result, AUDIT_RESULT_KEYS);
  const findings = known["findings"];
  if (Array.isArray(findings)) known["findings"] = findings.map(knownAuditFinding);
  return readWith(aiAuditResultSchema, known);
}

const AUDIT_CHAT_RESULT_KEYS = Object.keys(aiAuditChatResultSchema.shape);

/**
 * The answer to a message, read as the result of a report is: the known keys
 * of the result, of the finding it proposes and of the fix of that finding.
 */
function readAuditChatResult(result: Json): AiResultRead<AiAuditChatResult> {
  const known = knownKeys(result, AUDIT_CHAT_RESULT_KEYS);
  if (Object.hasOwn(known, "proposal")) known["proposal"] = knownAuditFinding(known["proposal"]);
  return readWith(aiAuditChatResultSchema, known);
}

// ----- The kinds -----

/** How many requests count against a limit inside its window, the oldest of them, and the clock. */
interface AiWindowCount {
  count: number;
  oldest: Date | null;
  now: Date;
}

/** A limit an organization is held to: how many in one window, and what counts against it. */
interface AiLimit {
  /** How many an organization may have in one window, and the window. */
  limit(): number;
  windowSeconds: number;
  /**
   * What counts against the limit, read in the transaction that opens a
   * request. Absent, it is every request of the kind the organization made
   * inside the window (`countFaqAiRequestsInWindow`).
   */
  countInWindow?(tx: FaqDbOrTx, organizationId: string): Promise<AiWindowCount>;
}

/**
 * What the module needs to know of one kind of request: its limit, and the
 * rest. `R` is its result, and `A` what applying a done one hands back.
 */
interface AiKindSpec<R, A extends object = Json> extends AiLimit {
  /** The kind on the queue. */
  wire: KnowledgeAiRequestKind;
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
   * What a done result must agree with that only the tables know, checked in
   * the transaction that closes the request and before the statement that
   * closes it. A fault (a short code and a path, never a value) closes the
   * request as `failed` with `internal`, and nothing of the result is kept.
   */
  agrees?(
    tx: FaqDbOrTx,
    request: { id: string; organization_id: string },
    result: R,
  ): Promise<{ issue: string; field: string } | null>;
  /**
   * What a done request changes besides its own row, in the transaction that
   * closes it. Returns what a log line may say of it.
   */
  afterDone?(tx: FaqDbOrTx, request: FaqAiRequestRow, result: R): Promise<A>;
}

/** A kind a person asks for: past its limit the refusal names a scope. */
interface AskedKindSpec<R, A extends object = Json> extends AiKindSpec<R, A> {
  scope: string;
}

const AI_KINDS: {
  suggest_answer: AskedKindSpec<AiSuggestAnswerResult>;
  validate: AskedKindSpec<AiValidateResult>;
  triage: AiKindSpec<AiTriageResult>;
  audit_chat: AskedKindSpec<AiAuditChatResult, FaqAuditChatApplied>;
  generate_questions: AskedKindSpec<AiGenerateQuestionsResult, FaqGenerationApplied>;
  evaluation: AskedKindSpec<AiEvaluateResult, FaqEvaluationApplied>;
  audit: AskedKindSpec<AiAuditResult, FaqAuditApplied>;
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
  audit_chat: {
    wire: "ai.audit_chat",
    // Every message an organization sent in the window counts, whatever
    // became of it: each is one request of the kind.
    limit: () => env().FAQ_AI_AUDIT_CHAT_PER_DAY,
    windowSeconds: FAQ_AI_AUDIT_CHAT_WINDOW_SECONDS,
    scope: "faq-ai-audit-chat",
    // A short request, which a person waits for: the deadline and the job
    // options of a suggestion.
    timeoutSeconds: () => env().FAQ_AI_REQUEST_TIMEOUT_SECONDS,
    jobOptions: KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
    readResult: readAuditChatResult,
    // What a log line says of an answer is what was done with it (`afterDone`).
    counts: () => ({}),
    // Counts, never the answer, an explanation nor a fix. The row is closed
    // with what the result brought and nothing kept yet: `afterDone` writes
    // what was.
    kept: (result) =>
      ({
        cited_items: result.cited_item_ids.length,
        cited_dropped: 0,
        proposal: result.proposal !== null,
        proposal_kept: false,
        proposal_outcome: null,
      }) satisfies FaqAuditChatApplied,
    // The answer is written and, when it proposes a finding that is kept,
    // the finding. Nothing is checked beforehand: a conversation never fails
    // for an id that is not the organization's.
    afterDone: (tx, request, result) => applyAuditChatResult(tx, request, result),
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
    afterDone: (tx, request, result) => applyGeneratedQuestions(tx, request, result),
  },
  evaluation: {
    wire: "ai.evaluate",
    limit: () => env().FAQ_AI_EVALUATION_FULL_PER_DAY,
    windowSeconds: FAQ_AI_EVALUATION_WINDOW_SECONDS,
    scope: "faq-ai-evaluation",
    // What a person may ask for in a day is full rounds: the rounds a person
    // asked for count, whatever became of them, and no other round does.
    countInWindow: (tx, organizationId) =>
      countFaqEvaluationRunsInWindow(tx, organizationId, {
        mode: "full",
        trigger: "requested",
        windowSeconds: FAQ_AI_EVALUATION_WINDOW_SECONDS,
      }),
    timeoutSeconds: () => env().FAQ_AI_EVALUATION_TIMEOUT_SECONDS,
    // A long request: it travels on the batch queue, and is tried once.
    jobOptions: KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
    readResult: readEvaluateResult,
    // What a log line says of a round is what was done with it (`afterDone`).
    counts: () => ({}),
    // Counts, never an answer nor a sentence of the judge. The row is closed
    // with how many questions the result brought: `afterDone` writes the rest.
    kept: (result) => ({
      questions: result.results.length,
      evaluated: 0,
      passed: 0,
      measured: 0,
      worsened: 0,
    }),
    // One entry per question of the round, none twice, and a full round
    // evaluates them all: known only with the round's row in hand.
    agrees: (tx, request, result) => checkEvaluationResult(tx, request, result),
    // The rows of the round take the result and, of a full round, the
    // questions their last one.
    afterDone: (tx, request, result) => applyEvaluationResult(tx, request, result),
  },
  audit: {
    wire: "ai.audit",
    // Every report an organization asked for in the window counts, whatever
    // became of it: each is one request of the kind.
    limit: () => env().FAQ_AI_AUDIT_PER_DAY,
    windowSeconds: FAQ_AI_AUDIT_WINDOW_SECONDS,
    scope: "faq-ai-audit",
    timeoutSeconds: () => env().FAQ_AI_AUDIT_TIMEOUT_SECONDS,
    // A long request: it travels on the batch queue, and is tried once.
    jobOptions: KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
    readResult: readAuditResult,
    // What a log line says of a report is what was done with it (`afterDone`).
    counts: () => ({}),
    // Counts, never an explanation nor a fix. The row is closed with what
    // the result brought and nothing written yet: `afterDone` writes what was.
    kept: (result) => ({
      audited: result.audited,
      skipped: result.skipped,
      groups: result.groups,
      groups_left_out: result.groups_left_out,
      findings_left_out: result.findings_left_out,
      findings_new: 0,
      findings_known: 0,
      findings_stale: 0,
    }),
    // Every item a finding names is the organization's: known only with the
    // tables in hand.
    agrees: (tx, request, result) => checkAuditResult(tx, request, result),
    // The findings that are new are written, and the report takes the counts.
    afterDone: (tx, request, result) => applyAuditResult(tx, request, result),
  },
};

/** The kind of a request row for a kind on the queue; null for one nothing here handles. */
function kindOfWire(wire: string): FaqAiKind | null {
  return FAQ_AI_KINDS.find((kind) => AI_KINDS[kind].wire === wire) ?? null;
}

/** The kind on the queue of a request row's kind, for a log line. */
function wireOfKind(kind: string): string {
  const known = FAQ_AI_KINDS.find((name) => name === kind);
  return known === undefined ? `ai.${kind}` : AI_KINDS[known].wire;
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
 * Whether one more request of the kind fits a limit of the organization,
 * read in the transaction that would open it: what counts against the limit
 * is what the limit says (`countInWindow`), or every request of the kind the
 * organization made inside the window.
 */
async function limitVerdict(
  tx: FaqDbOrTx,
  kind: FaqAiKind,
  limit: AiLimit,
  organizationId: string,
): Promise<ReturnType<typeof aiRequestLimit>> {
  const window = limit.countInWindow
    ? await limit.countInWindow(tx, organizationId)
    : await countFaqAiRequestsInWindow(tx, organizationId, kind, limit.windowSeconds);
  return aiRequestLimit({ ...window, limit: limit.limit(), windowSeconds: limit.windowSeconds });
}

/**
 * Checks a request against the contract and inserts its row, `queued`, with
 * who asked and the deadline of its kind. A request the contract does not
 * take is a server fault, named by its field only: the message of an issue
 * can quote the value.
 */
async function insertRequestRow<R, A extends object>(
  tx: FaqDbOrTx,
  kind: FaqAiKind,
  spec: AiKindSpec<R, A>,
  organizationId: string,
  requestedBy: FaqAuthorRef,
  about: Pick<AiSubject, "itemId" | "versionId" | "payload">,
): Promise<{ row: FaqAiRequestRow; request: KnowledgeRequest }> {
  const parsed = knowledgeRequestSchema.safeParse({
    request_id: uuidv7(),
    organization_id: organizationId,
    kind: spec.wire,
    payload: about.payload,
  });
  if (!parsed.success) {
    const field = (parsed.error.issues[0]?.path ?? []).map(String).join(".");
    throw errors.internal(`faq ai: the ${spec.wire} request does not fit the contract (${field})`);
  }
  const row = await insertFaqAiRequest(tx, {
    id: parsed.data.request_id,
    organizationId,
    kind,
    requestedBy,
    itemId: about.itemId,
    versionId: about.versionId,
    unansweredId: null,
    timeoutSeconds: spec.timeoutSeconds(),
  });
  return { row, request: parsed.data };
}

/**
 * Opens a request and sends it. In one transaction, under the organization's
 * FAQ lock: the limit of the kind (`RATE_LIMITED` at the limit, and no row),
 * then `subject`, then the row, `queued`, then what the subject records of
 * it (`opened`). After the commit the job goes on the queue, with the
 * bounded wait every knowledge request has.
 */
async function openAiRequest<R, A extends object>(
  kind: FaqAiAskedKind,
  spec: AskedKindSpec<R, A>,
  organizationId: string,
  caller: FaqCaller,
  subject: (tx: FaqDbOrTx) => Promise<AiSubject>,
): Promise<FaqAiRequestRow> {
  const requestedBy = faqAuthorRef(caller.author);

  const { row, request } = await getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    const verdict = await limitVerdict(tx, kind, spec, organizationId);
    if (!verdict.allowed) throw errors.rateLimited(verdict.retryAfterSeconds, spec.scope);

    const about = await subject(tx);
    const inserted = await insertRequestRow(tx, kind, spec, organizationId, requestedBy, about);
    if (about.opened) await about.opened(inserted.row);
    return inserted;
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
async function queueAiRequest<R, A extends object>(
  spec: AiKindSpec<R, A>,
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
async function sendAiRequest<R, A extends object>(
  spec: AiKindSpec<R, A>,
  row: FaqAiRequestRow,
  request: KnowledgeRequest,
): Promise<void> {
  if (await queueAiRequest(spec, row, request)) return;
  throw notQueued(row, request);
}

/** The refusal of a request a person waits for that did not reach the queue of its kind. */
function notQueued(row: Pick<FaqAiRequestRow, "id">, request: Pick<KnowledgeRequest, "kind">) {
  return errors.upstreamUnavailable(undefined, {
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
 * Asks for a report of the auditor: the harness compares the items of the
 * organization that are alike, and answers what it finds between them. The
 * answer is the report, `queued`; whoever asked reads it through the routes
 * of the reports until it is `done` or `failed`.
 *
 * Refuses, in this order:
 *
 *  1. `FAQ_AI_DISABLED` (503) when the requests that call a model are turned
 *     off;
 *  2. `FAQ_INVALID_STATE` (409), `audit_running`, while a report of the
 *     organization is on its way: one at a time;
 *  3. `RATE_LIMITED` (429) when the organization asked for
 *     `FAQ_AI_AUDIT_PER_DAY` reports in the last 24 hours, whatever became
 *     of them;
 *  4. `FAQ_INVALID_STATE` (409), `nothing_to_compare`, with fewer than two
 *     items that are published or in review; and `too_many_items`, with more
 *     published items than one request carries (`details.limit`);
 *  5. `UPSTREAM_UNAVAILABLE` (502) when the job cannot be put on the batch
 *     queue: the request is left `failed` with `not_queued`.
 *
 * None of the first four writes a row. A request the contract does not take
 * is a server fault, and nothing is queued. The report has
 * `FAQ_AI_AUDIT_TIMEOUT_SECONDS` to be answered. Asking is recorded in no
 * audit event: the report is the record, with who asked.
 *
 * In one transaction, under the organization's FAQ lock: the report on its
 * way, the limit, what the report is asked with (`prepareAuditReport`), then
 * the request row, `queued`, by whoever asked and about no item, and the
 * report with the same id. After the commit the job goes on the batch queue.
 */
export async function requestAuditRun(
  organizationId: string,
  caller: FaqCaller,
): Promise<FaqAuditRunRow> {
  requireFaqMinimum(caller, "manage_audit");
  requireAiEnabled();
  const spec = AI_KINDS.audit;
  const requestedBy = faqAuthorRef(caller.author);

  const { row, request, run } = await getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    if (await hasQueuedFaqAiRequest(tx, organizationId, "audit")) {
      throw errors.faqAuditRunning();
    }
    const verdict = await limitVerdict(tx, "audit", spec, organizationId);
    if (!verdict.allowed) throw errors.rateLimited(verdict.retryAfterSeconds, spec.scope);

    const locale = await readFaqOrganizationLocale(tx, organizationId);
    const prepared = await prepareAuditReport(tx, organizationId, { locale });
    if (!prepared.ready) {
      throw prepared.reason === "too_many_items"
        ? errors.faqAuditTooManyItems(prepared.limit)
        : errors.faqAuditNothingToCompare();
    }
    const inserted = await insertRequestRow(tx, "audit", spec, organizationId, requestedBy, {
      itemId: null,
      versionId: null,
      payload: prepared.payload,
    });
    return { ...inserted, run: await prepared.opened(inserted.row) };
  });

  await sendAiRequest(spec, row, request);
  return run;
}

/**
 * Sends a message of a person to the auditor: what do we have about a
 * subject, do these two items say the same thing. The answer is the message,
 * `queued`; whoever wrote reads the conversation until it is `done`, with
 * the answer next to it, or `failed`. `item_ids` are the items the person is
 * asking about, when they chose some.
 *
 * Refuses, in this order:
 *
 *  1. `INVALID_INPUT` (400) for a body that does not fit: the text is 1 to
 *     1,000 characters once trimmed, and the items are at most 10, none
 *     twice;
 *  2. `FAQ_AI_DISABLED` (503) when the requests that call a model are turned
 *     off;
 *  3. `RATE_LIMITED` (429) when the organization sent
 *     `FAQ_AI_AUDIT_CHAT_PER_DAY` messages in the last 24 hours, whatever
 *     became of them;
 *  4. `NOT_FOUND` for an item named that is not the organization's, the same
 *     as for an unknown item anywhere else;
 *  5. `UPSTREAM_UNAVAILABLE` (502) when the job cannot be put on the
 *     requests queue: the request is left `failed` with `not_queued`, and the
 *     message stays, with that state.
 *
 * None of the first four writes a row. A request the contract does not take
 * is a server fault, and nothing is queued. The message has
 * `FAQ_AI_REQUEST_TIMEOUT_SECONDS` to be answered, as the other short
 * requests. Several messages of an organization may be on their way at once:
 * each is its own request. Writing is recorded in no audit event: the
 * message is the record, with who wrote it.
 *
 * In one transaction, under the organization's FAQ lock: the limit, the
 * items named and what the job carries (`prepareAuditMessage`), then the
 * request row, `queued`, by whoever wrote and about no item, and the message
 * of the person with that request. After the commit the job goes on the
 * requests queue.
 */
export async function requestAuditMessage(
  organizationId: string,
  input: FaqAuditMessageRequest,
  caller: FaqCaller,
): Promise<FaqAuditMessageView> {
  requireFaqMinimum(caller, "manage_audit");
  const body = checkFaqInput(faqAuditMessageSchema, input);
  requireAiEnabled();
  const spec = AI_KINDS.audit_chat;
  const requestedBy = faqAuthorRef(caller.author);

  const { row, request, message } = await getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    const verdict = await limitVerdict(tx, "audit_chat", spec, organizationId);
    if (!verdict.allowed) throw errors.rateLimited(verdict.retryAfterSeconds, spec.scope);

    const prepared = await prepareAuditMessage(tx, organizationId, {
      locale: await readFaqOrganizationLocale(tx, organizationId),
      text: body.text,
      itemIds: body.item_ids ?? [],
      author: requestedBy,
    });
    const inserted = await insertRequestRow(tx, "audit_chat", spec, organizationId, requestedBy, {
      itemId: null,
      versionId: null,
      payload: prepared.payload,
    });
    return { ...inserted, message: await prepared.opened(inserted.row) };
  });

  await sendAiRequest(spec, row, request);
  return message;
}

/**
 * The organization's request, for whoever waits for it. A request of
 * another organization, one that does not exist and one of a kind that is
 * not read as a request (a triage, which the system opens, an evaluation
 * round, which is read as a round, a report of the auditor, which is read
 * as a report, and a message to the auditor, which is read in the
 * conversation) get the same `NOT_FOUND`.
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

// ----- The evaluation rounds -----

const SYSTEM_REF: FaqAuthorRef = { type: "system", id: null };

/** What a round is opened with, whoever asks for it. */
interface EvaluationRoundOpening {
  mode: FaqEvaluationMode;
  /** What made the round run. */
  trigger: FaqEvaluationTrigger;
  requestedBy: FaqAuthorRef;
  /**
   * Reads what the round asks, in the transaction that opens it; a review
   * round is handed the changes it carries.
   */
  questions(tx: FaqDbOrTx, changes: readonly FaqReviewChange[]): Promise<FaqRoundQuestion[]>;
  /** What only a review round has; absent for a full round. */
  review?: {
    /** Reads again, locked, the changes the round is for: the ones still in review. */
    changes(tx: FaqDbOrTx): Promise<FaqReviewChange[]>;
    /** What a round stopped by its limit leaves on its versions, in the same transaction. */
    limited(tx: FaqDbOrTx): Promise<void>;
    /** Records the round on the version of each change it carries. */
    attached(tx: FaqDbOrTx, runId: string, changes: readonly FaqReviewChange[]): Promise<void>;
  };
}

/** The limit of the review rounds: how many an organization may have in a day, whatever made them run. */
const REVIEW_ROUND_LIMIT: AiLimit = {
  limit: () => env().FAQ_AI_EVALUATION_REVIEW_PER_DAY,
  windowSeconds: FAQ_AI_EVALUATION_WINDOW_SECONDS,
  // Every review round counts, whatever its trigger and whatever became of it.
  countInWindow: (tx, organizationId) =>
    countFaqEvaluationRunsInWindow(tx, organizationId, {
      mode: "review",
      windowSeconds: FAQ_AI_EVALUATION_WINDOW_SECONDS,
    }),
};

/**
 * The limit a round is held to, by the kind of round it is; null when it is
 * held to none.
 *
 * | The round                         | Its limit                                    |
 * |-----------------------------------|----------------------------------------------|
 * | full, a person asked for it       | `FAQ_AI_EVALUATION_FULL_PER_DAY`, of such rounds |
 * | review                            | `FAQ_AI_EVALUATION_REVIEW_PER_DAY`, of review rounds |
 * | full, started after a generation  | none                                         |
 */
function evaluationRoundLimit(
  mode: FaqEvaluationMode,
  trigger: FaqEvaluationTrigger,
): AiLimit | null {
  if (mode === "review") return REVIEW_ROUND_LIMIT;
  return trigger === "requested" ? AI_KINDS.evaluation : null;
}

/**
 * What became of an attempt to open a round:
 *
 *  - `started`: the round was opened and its job is on the batch queue;
 *  - `limit`: the organization had as many rounds of that kind as it may;
 *  - `evaluation_running`, `no_changes`, `no_questions`,
 *    `agent_config_invalid`: what `prepareEvaluationRound` refuses with. No
 *    row was written;
 *  - `not_queued`: the round was opened and its job could not be queued; its
 *    request is closed as `failed`.
 */
type EvaluationRoundStart =
  | { started: true; run: FaqEvaluationRunRow; changes: number }
  | { started: false; reason: "limit"; retryAfterSeconds: number }
  | { started: false; reason: FaqEvaluationRoundRefusal }
  | { started: false; reason: "not_queued"; request_id: string };

/** What the transaction of an opening leaves to do after its commit. */
type EvaluationRoundOpened =
  | { reason: "limit"; retryAfterSeconds: number }
  | { reason: FaqEvaluationRoundRefusal }
  | {
      reason: null;
      row: FaqAiRequestRow;
      request: KnowledgeRequest;
      run: FaqEvaluationRunRow;
      /** The changes the round carries; 0 for a full round. */
      changes: number;
    };

/**
 * What an execution dispatch of the organization carries as its agent
 * configuration, or null when the agent profiles stored for it are not
 * valid. Nothing of the profiles leaves this function but the configuration
 * itself: the error that names what is wrong with them is not passed on.
 */
async function roundAgentConfig(organizationId: string): Promise<AgentConfigWire | null> {
  try {
    return await getAgentDispatchConfig(organizationId);
  } catch (err) {
    if (err instanceof AgentProfilesError) return null;
    throw err;
  }
}

/**
 * Opens an evaluation round and sends it, whoever asks: a person, or the
 * system. It says what happened and refuses nothing itself.
 *
 * The organization's language and its agent configuration are read first,
 * outside the transaction: the configuration is read with a connection of
 * its own (and that read creates the organization's configuration row when
 * it has none, as a dispatch does), and a transaction that holds the
 * organization's lock must not wait for a second connection.
 *
 * Then, in one transaction, under the organization's FAQ lock: the limit of
 * the kind of round (`evaluationRoundLimit`), when it has one; then what
 * `prepareEvaluationRound` does (the round already on its way, the changes
 * of a review round, the content version, the questions, the agent
 * configuration); then the request row, `queued`, by whoever asked, about no
 * item and no version, but for a review round of exactly one change, which
 * is about that change's item and version; then the round and the rows of
 * its questions (`opened`). A refusal writes no row; a review round stopped
 * by its limit leaves on its versions why no round was made
 * (`review.limited`), in that same transaction.
 *
 * After the commit the job goes on the batch queue, with the bounded wait
 * every knowledge request has; one that cannot be queued leaves the request
 * `failed` with `not_queued`.
 *
 * Throws `NOT_FOUND` for an organization that does not exist, and an
 * unexpected error (the database is down) as it is, with nothing opened.
 */
async function openEvaluationRound(
  organizationId: string,
  v: EvaluationRoundOpening,
): Promise<EvaluationRoundStart> {
  const spec = AI_KINDS.evaluation;
  const locale = await readFaqOrganizationLocale(getDb(), organizationId);
  if (locale === null) throw errors.notFound("Organization", organizationId);
  const agentConfig = await roundAgentConfig(organizationId);

  const opened = await getDb().transaction(async (tx): Promise<EvaluationRoundOpened> => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    const limit = evaluationRoundLimit(v.mode, v.trigger);
    if (limit !== null) {
      const verdict = await limitVerdict(tx, "evaluation", limit, organizationId);
      if (!verdict.allowed) {
        if (v.review) await v.review.limited(tx);
        return { reason: "limit", retryAfterSeconds: verdict.retryAfterSeconds };
      }
    }
    const prepared = await prepareEvaluationRound(tx, organizationId, {
      mode: v.mode,
      trigger: v.trigger,
      locale,
      agentConfig,
      questions: v.questions,
      ...(v.review ? { review: { changes: v.review.changes, attached: v.review.attached } } : {}),
    });
    if (!prepared.ready) return { reason: prepared.reason };

    const { row, request } = await insertRequestRow(
      tx,
      "evaluation",
      spec,
      organizationId,
      v.requestedBy,
      {
        itemId: prepared.about.itemId,
        versionId: prepared.about.versionId,
        payload: prepared.payload,
      },
    );
    return {
      reason: null,
      row,
      request,
      run: await prepared.opened(row),
      changes: prepared.changes.length,
    };
  });

  if (opened.reason === "limit") {
    return { started: false, reason: "limit", retryAfterSeconds: opened.retryAfterSeconds };
  }
  if (opened.reason !== null) return { started: false, reason: opened.reason };
  if (!(await queueAiRequest(spec, opened.row, opened.request))) {
    return { started: false, reason: "not_queued", request_id: opened.row.id };
  }
  return { started: true, run: opened.run, changes: opened.changes };
}

/**
 * Asks for a full evaluation round: every test question of the organization
 * in use is answered from what it has published, as its agent would answer,
 * and judged. The answer is the round, `queued`; whoever asked reads it
 * through the routes of the rounds until it is `done` or `failed`.
 *
 * Refuses, in this order:
 *
 *  1. `FAQ_AI_DISABLED` (503) when the requests that call a model are turned
 *     off;
 *  2. `RATE_LIMITED` (429) when the organization asked for
 *     `FAQ_AI_EVALUATION_FULL_PER_DAY` full rounds in the last 24 hours.
 *     Only the rounds a person asked for count, whatever became of them: a
 *     round the system started does not;
 *  3. `FAQ_INVALID_STATE` (409), `evaluation_running`, while a full round of
 *     the organization is on its way, whatever made it run;
 *  4. `FAQ_INVALID_STATE` (409), `no_questions`, when the organization has
 *     no test question in use;
 *  5. `FAQ_INVALID_STATE` (409), `agent_config_invalid`, when the agent
 *     profiles stored for the organization are not valid. Nothing of the
 *     profiles is said;
 *  6. `UPSTREAM_UNAVAILABLE` (502) when the job cannot be put on the batch
 *     queue: the request is left `failed` with `not_queued`.
 *
 * None of the first five writes a row. The round has
 * `FAQ_AI_EVALUATION_TIMEOUT_SECONDS` to be answered. Asking is recorded in
 * no audit event: the round is the record, with who asked.
 */
export async function requestEvaluationRun(
  organizationId: string,
  caller: FaqCaller,
): Promise<FaqEvaluationRunRow> {
  requireFaqMinimum(caller, "manage_evaluation");
  requireAiEnabled();

  const start = await openEvaluationRound(organizationId, {
    mode: "full",
    trigger: "requested",
    requestedBy: faqAuthorRef(caller.author),
    questions: (tx) => fullRoundQuestions(tx, organizationId),
  });
  if (start.started) return start.run;
  switch (start.reason) {
    case "limit":
      throw errors.rateLimited(start.retryAfterSeconds, AI_KINDS.evaluation.scope);
    case "evaluation_running":
      throw errors.faqEvaluationRunning();
    case "no_changes":
      throw errors.internal("faq evaluation: a full round was held to changes it does not have");
    case "no_questions":
      throw errors.faqEvaluationNoQuestions();
    case "agent_config_invalid":
      throw errors.faqEvaluationAgentConfigInvalid();
    case "not_queued":
      throw notQueued({ id: start.request_id }, { kind: AI_KINDS.evaluation.wire });
  }
}

/**
 * What became of the round the system starts after a generation of test
 * questions:
 *
 *  - `started`: a full round was opened and its job is on the batch queue;
 *  - `disabled`: the requests that call a model are turned off;
 *  - `evaluation_running`: a full round of the organization is on its way,
 *    and will measure the new questions or be followed by a person's;
 *  - `no_questions`: the organization has no test question in use;
 *  - `agent_config_invalid`: the agent profiles stored for it are not valid;
 *  - `not_queued`: the round was opened and its job could not be queued; its
 *    request is closed as `failed`.
 */
export type GeneratorRoundStart =
  | { started: true; run_id: string }
  | {
      started: false;
      reason: "disabled" | FullRoundRefusal;
    }
  | { started: false; reason: "not_queued"; request_id: string };

/** Why a full round is not opened: it has no changes to be left without. */
type FullRoundRefusal = Exclude<FaqEvaluationRoundRefusal, "no_changes">;

/**
 * Starts a full evaluation round for the organization, by the system, after
 * a generation added test questions to its set: the new questions are
 * measured without anyone asking. Nobody waits: it says what happened and
 * never refuses.
 *
 * It does not count against the limit of the rounds a person asks for, and
 * is not stopped by it. A round that is not started is said in one `info`
 * line, with ids and the reason as a short code. An unexpected error (the
 * database is down) is thrown, with nothing opened.
 */
export async function startGeneratorRound(organizationId: string): Promise<GeneratorRoundStart> {
  const ids = {
    organization_id: organizationId,
    kind: AI_KINDS.evaluation.wire,
    trigger: "generator" satisfies FaqEvaluationTrigger,
  };
  const skipped = (reason: "disabled" | FullRoundRefusal): GeneratorRoundStart => {
    logger().info(
      { ...ids, reason },
      "faq evaluation: the round after a generation was not started",
    );
    return { started: false, reason };
  };
  if (!env().FAQ_AI_ENABLED) return skipped("disabled");

  const start = await openEvaluationRound(organizationId, {
    mode: "full",
    trigger: "generator",
    requestedBy: SYSTEM_REF,
    questions: (tx) => fullRoundQuestions(tx, organizationId),
  });
  if (start.started) {
    logger().info(
      {
        ...ids,
        request_id: start.run.id,
        questions: start.run.question_count,
        content_version: start.run.content_version,
      },
      "faq evaluation: a round was started after a generation",
    );
    return { started: true, run_id: start.run.id };
  }
  // The queue's failure was logged where it happened.
  if (start.reason === "not_queued") return start;
  if (start.reason === "limit") {
    throw errors.internal("faq evaluation: a round of the system was held to a limit");
  }
  if (start.reason === "no_changes") {
    throw errors.internal("faq evaluation: a full round was held to changes it does not have");
  }
  return skipped(start.reason);
}

// ----- The review round of a change -----

/**
 * What became of the round of the changes a submit sent to review:
 *
 *  - `started`: a review round was opened and its job is on the batch queue;
 *    the version of each change it carries records it;
 *  - `disabled`: the requests that call a model are turned off; each version
 *    records `ai_disabled`;
 *  - `limit`: the organization had its day's review rounds; each version
 *    still in review records `limit`;
 *  - `no_questions`: the organization has no test question in use; nothing
 *    is recorded;
 *  - `no_changes`: none of the versions is still in review with an answer,
 *    of an item that is not archived, in a form the contract takes; nothing
 *    is recorded;
 *  - `agent_config_invalid`: the agent profiles stored for the organization
 *    are not valid; nothing is recorded;
 *  - `not_queued`: the round was opened and its job could not be queued; its
 *    request is closed as `failed`, and the versions keep the round.
 */
export type ReviewRoundStart =
  | { started: true; run_id: string }
  | { started: false; reason: ReviewRoundSkip }
  | { started: false; reason: "not_queued"; request_id: string };

/** Why no review round was opened. A full round on its way is not among them: it holds none back. */
type ReviewRoundSkip =
  | "disabled"
  | "limit"
  | Exclude<FaqEvaluationRoundRefusal, "evaluation_running">;

/**
 * Starts the review round of changes that were sent to review: at most as
 * many as one request carries, by whoever submitted them. Each is evaluated
 * laid over what the organization has published, in the harness's memory.
 * Nobody waits for it: it says what happened and never refuses.
 *
 * With the requests that call a model turned off there is no round, and each
 * version records why (`ai_disabled`). With no test question in use nothing
 * happens at all, and nothing more is read: not even the organization's
 * agent configuration, a read that creates its row when it has none. That
 * look is made before the transaction; the transaction reads the questions
 * again, under the lock.
 *
 * Otherwise `openEvaluationRound` opens it: under the organization's FAQ
 * lock, the day's limit of review rounds first (at the limit each version
 * still in review records `limit`); then the versions are read again,
 * locked; then the content version, the questions with the changes on top,
 * and the rows. A review round does not hold a full round back, and is not
 * held back by one.
 *
 * What a version records of its evaluation (`setFaqVersionEvaluation`) is
 * not a write of content: the item's `revision` and `updated_at` stay.
 *
 * What happened is said in one line, with ids and counts and never a text.
 * An unexpected error (the database is down) is thrown, with nothing opened:
 * the caller, which must not fail a submit, catches it.
 */
export async function startReviewRound(
  organizationId: string,
  v: { requestedBy: FaqAuthorRef; versionIds: readonly string[] },
): Promise<ReviewRoundStart> {
  const ids = {
    organization_id: organizationId,
    kind: AI_KINDS.evaluation.wire,
    mode: "review" satisfies FaqEvaluationMode,
    trigger: "submit" satisfies FaqEvaluationTrigger,
  };
  const versionIds = [...v.versionIds];
  const record = async (db: FaqDbOrTx, skip: FaqEvaluationSkip): Promise<void> => {
    await setFaqVersionEvaluation(db, { organizationId, versionIds, runId: null, skip });
  };
  const skipped = (reason: ReviewRoundSkip): ReviewRoundStart => {
    const line = [
      { ...ids, changes: versionIds.length, reason },
      "faq evaluation: the review round of a submit was not started",
    ] as const;
    // Most submits are of organizations that have no test question yet.
    if (reason === "no_questions") logger().debug(...line);
    else logger().info(...line);
    return { started: false, reason };
  };

  if (!env().FAQ_AI_ENABLED) {
    await record(getDb(), "ai_disabled");
    return skipped("disabled");
  }
  if ((await countActiveFaqEvaluationQuestions(getDb(), organizationId)) === 0) {
    return skipped("no_questions");
  }

  const start = await openEvaluationRound(organizationId, {
    mode: "review",
    trigger: "submit",
    requestedBy: v.requestedBy,
    questions: (tx, changes) => reviewRoundQuestions(tx, organizationId, changes),
    review: {
      changes: (tx) => lockFaqReviewChanges(tx, organizationId, versionIds),
      limited: (tx) => record(tx, "limit"),
      attached: async (tx, runId, changes) => {
        await setFaqVersionEvaluation(tx, {
          organizationId,
          versionIds: changes.map((change) => change.version_id),
          runId,
          skip: null,
        });
      },
    },
  });
  if (start.started) {
    logger().info(
      {
        ...ids,
        request_id: start.run.id,
        changes: start.changes,
        questions: start.run.question_count,
        content_version: start.run.content_version,
      },
      "faq evaluation: a review round was started for a submit",
    );
    return { started: true, run_id: start.run.id };
  }
  // The queue's failure was logged where it happened.
  if (start.reason === "not_queued") return start;
  if (start.reason === "evaluation_running") {
    throw errors.internal("faq evaluation: a review round was held back by another round");
  }
  return skipped(start.reason);
}

/**
 * After a generation added questions: the round over the organization's set,
 * started without ever failing what came before it. The generation stays
 * applied whatever happens here.
 */
async function startRoundAfterGeneration(organizationId: string): Promise<void> {
  try {
    await startGeneratorRound(organizationId);
  } catch (err) {
    logger().error(
      {
        organization_id: organizationId,
        kind: AI_KINDS.evaluation.wire,
        trigger: "generator" satisfies FaqEvaluationTrigger,
        ...indexErrorFields(err),
      },
      "faq evaluation: the round after a generation could not be started",
    );
  }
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
    const verdict = await limitVerdict(tx, "triage", spec, organizationId);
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

/** What applying a result came to: the outcome, and what a done one handed back. */
interface AiApplied<A> {
  outcome: AiResultOutcome;
  /** What `afterDone` returned; null unless the request was closed as `done` by a kind that has one. */
  after: A | null;
}

async function applyWith<R, A extends object>(
  kind: FaqAiKind,
  spec: AiKindSpec<R, A>,
  result: KnowledgeResult,
): Promise<AiApplied<A>> {
  let read: AiClosing<R>;
  if (result.status === "failed") {
    read = { state: "failed", errorCode: result.error.code };
  } else {
    const parsed = spec.readResult(result.result);
    read = parsed.ok
      ? { state: "done", result: parsed.value }
      : // Done, but not with what the contract says: nothing of it is kept.
        {
          state: "failed",
          errorCode: "internal",
          issue: { issue: parsed.issue, field: parsed.field },
        };
  }
  const usage = result.usage ?? null;
  const ids = {
    request_id: result.request_id,
    organization_id: result.organization_id,
    kind: result.kind,
  };

  const closed = await getDb().transaction(async (tx) => {
    let closing = read;
    if (closing.state === "done" && spec.agrees) {
      // Before the statement that closes the request: a result that does not
      // agree with what the tables hold closes it as failed, in one write.
      const fault = await spec.agrees(
        tx,
        { id: result.request_id, organization_id: result.organization_id },
        closing.result,
      );
      if (fault !== null) closing = { state: "failed", errorCode: "internal", issue: fault };
    }
    const row = await closeFaqAiRequest(tx, {
      organizationId: result.organization_id,
      requestId: result.request_id,
      kind,
      state: closing.state,
      result:
        closing.state === "done" ? (spec.kept ? spec.kept(closing.result) : closing.result) : null,
      errorCode: closing.state === "failed" ? closing.errorCode : null,
      usage,
    });
    if (!row) return null;
    if (closing.state !== "done") return { closing, extra: {} as Json, after: null };
    const after = spec.afterDone ? await spec.afterDone(tx, row, closing.result) : null;
    const extra: Json = { ...spec.counts(closing.result), ...(after ?? {}) };
    return { closing, extra, after };
  });

  if (closed === null) {
    // Nothing was closed: either nobody made that request, or it already ended.
    const existing = await findFaqAiRequest(getDb(), result.organization_id, result.request_id);
    const outcome: AiResultOutcome =
      existing !== null && existing.kind === kind ? "already_closed" : "unknown";
    logger().warn(
      { ...ids, status: result.status, outcome },
      "faq ai: a result arrived for a request that does not await one; nothing changed",
    );
    return { outcome, after: null };
  }

  const { closing, extra, after } = closed;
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
  return { outcome: "applied", after };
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
 * question. A generation that failed adds nothing. One that inserted at
 * least one question is followed, after its transaction committed, by a full
 * round over the organization's set, by the system (`startGeneratorRound`):
 * the new questions are measured without anyone asking. A round that cannot
 * be started is logged, and the generation stays applied.
 *
 * A round that was done is checked against its round before the request is
 * closed (`checkEvaluationResult`: one entry per question it was asked with,
 * none twice, and a full round evaluates them all) and then applied in the
 * same transaction (`applyEvaluationResult`). A result that does not agree,
 * as one that does not fit the contract, closes the request as `failed`
 * with `internal` and writes nothing else. Of the result the row keeps
 * counts, never an answer nor a sentence of the judge.
 *
 * A report of the auditor that was done is checked before the request is
 * closed (`checkAuditResult`: every item its findings name is the
 * organization's) and then applied in the same transaction
 * (`applyAuditResult`): a finding about a version that is no longer current
 * is stale, one the organization already has open or ignored is known, and
 * every other is written. A result that does not agree closes the request as
 * `failed` with `internal`, and nothing of it is kept. Of the result the row
 * keeps counts, never an explanation nor a fix.
 *
 * A message to the auditor that was done is applied in the same transaction
 * (`applyAuditChatResult`): the answer is written in the conversation, with
 * the items it cites that are the organization's, and the finding it
 * proposes is written, pointed at when the organization already has it open,
 * or dropped when it is stale or names an id that is not the organization's.
 * Nothing of that fails the request. Of the result the row keeps counts and
 * codes, never the answer, an explanation nor a fix. A message that failed
 * gets no answer.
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
      return (await applyWith(kind, AI_KINDS.suggest_answer, result)).outcome;
    case "validate":
      return (await applyWith(kind, AI_KINDS.validate, result)).outcome;
    case "triage": {
      const { outcome } = await applyWith(kind, AI_KINDS.triage, result);
      if (outcome === "applied") await startNextTriage(result.organization_id);
      return outcome;
    }
    case "generate_questions": {
      const { outcome, after } = await applyWith(kind, AI_KINDS.generate_questions, result);
      // The transaction committed: the questions that entered the set are measured.
      if (after !== null && after.inserted >= 1) {
        await startRoundAfterGeneration(result.organization_id);
      }
      return outcome;
    }
    case "evaluation":
      return (await applyWith(kind, AI_KINDS.evaluation, result)).outcome;
    case "audit":
      return (await applyWith(kind, AI_KINDS.audit, result)).outcome;
    case "audit_chat":
      return (await applyWith(kind, AI_KINDS.audit_chat, result)).outcome;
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
          kind: wireOfKind(row.kind),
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
