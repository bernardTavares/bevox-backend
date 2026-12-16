/**
 * The test questions of the evaluation of an organization's FAQ, and their
 * generator.
 *
 * The evaluation measures how well the AI answers from what the organization
 * has published. Each organization keeps a set of test questions
 * (`faq_evaluation_questions`), which its evaluation rounds ask. A question
 * says what is expected of the AI for it (`evaluation-policy.ts`) and where
 * it came from: a person added it (`manual`), the generator wrote it
 * (`generated`), or customers asked it and the organization then answered
 * (`usage`).
 *
 * The set, whatever the way in:
 *
 *  - `listEvaluationQuestions`, `createEvaluationQuestion`,
 *    `updateEvaluationQuestion`: the routes. Reading asks for the role that
 *    reads the FAQ; adding and changing a question, and asking for a
 *    generation, ask for `FAQ_MINIMUM.manage_evaluation`.
 *  - Every write runs in one transaction under the organization's FAQ lock.
 *    Two questions of an organization never have the same text (trimmed,
 *    inner whitespace collapsed, lower-cased): `FAQ_EVALUATION_QUESTION_EXISTS`,
 *    with the question that has it. An organization has at most
 *    `FAQ_EVALUATION_MAX_QUESTIONS` questions in use; turned off, a question
 *    does not count: `FAQ_EVALUATION_QUESTION_LIMIT`.
 *  - A change to what a question asks or expects (its text, its
 *    expectation, its item, its expected text) erases its last result: that
 *    result was of another question. Turning it on or off does not. The same
 *    change takes the question out of the rounds that are still on their
 *    way (its rows of `faq_evaluation_results` are deleted), so that what
 *    such a round measures of the old question never becomes the result of
 *    the new one.
 *  - Every write records one audit event (`entity_type`
 *    `faq_evaluation_question`), with before and after.
 *  - `addUsageQuestion`: the question of an item that came from use enters
 *    the set when the item is published for the first time, in the
 *    transaction of that publication (`service.ts`).
 *  - `summarizeEvaluation`: what the summary of the FAQ says of the set and
 *    of its rounds.
 *
 * The generator (`ai.generate_questions`, harness contract 1.5.0). The
 * request itself (its limit, one in flight per organization, its row, its
 * job, its deadline) is opened and closed by `ai-requests.ts`, which calls
 * the first and the last of these:
 *
 *  - `prepareGeneration`: what a generation asks for, inside the transaction
 *    that opens the request (`planGeneration` decides, with no database);
 *  - `buildGenerateQuestionsPayload`: what the job carries;
 *  - `recordGenerationRequested`: the audit event of whoever asked;
 *  - `applyGeneratedQuestions`: a done result, inside the transaction that
 *    closes the request. Each question the harness wrote enters the set, by
 *    the system, unless its text already exists, its item is no longer the
 *    organization's, or the set is full. The request keeps the counts, and
 *    the audit trail one event for the whole result, never one per question.
 *
 * The questions, the answers and the expected texts are the organization's
 * content: they are in the tables and in the audit event of a question, as
 * an item's are. None of them goes to a log line or an error message, and
 * the request of a generation keeps counts only. What this file hands back
 * for a log line carries ids and counts.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  aiGenerateQuestionsPayloadSchema,
  KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
  type AiGenerateQuestionsPayload,
  type AiGenerateQuestionsResult,
} from "@/integration/knowledge-messages.schema.js";
import { changedFields } from "@/modules/organizations/audit.js";
import { writeAuditEvent, type AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  changesTheQuestion,
  generationVersionId,
  planGeneration,
  questionShapeFault,
  resultsCurrent,
  type FaqEvaluationExpectation,
  type FaqGenerationPlan,
  type FaqGenerationQuestion,
} from "./evaluation-policy.js";
import {
  countActiveFaqEvaluationQuestions,
  deleteQueuedFaqEvaluationResults,
  findFaqEvaluationQuestionIdByKey,
  findFaqItemsOfOrganization,
  insertFaqEvaluationQuestion,
  keepFaqGenerationCounts,
  listFaqEvaluationQuestionRefs,
  listFaqEvaluationQuestionsPage,
  listFaqGenerationItems,
  readFaqEvaluationQuestion,
  readFaqGenerationContents,
  summarizeFaqEvaluation,
  updateFaqEvaluationQuestion,
  type FaqEvaluationQuestionFields,
  type FaqEvaluationQuestionRow,
} from "./evaluation.repository.js";
import {
  cutText,
  faqAiLocale,
  faqAuthorRef,
  faqCallerReason,
  normalizeQuestion,
  requireFaqMinimum,
  type FaqCaller,
} from "./policy.js";
import {
  isFaqId,
  lockFaqOrganization,
  readFaqOrganizationLocale,
  type FaqAiRequestRow,
  type FaqAuthorRef,
  type FaqDbOrTx,
} from "./repository.js";
import {
  checkFaqInput,
  faqEvaluationQuestionCreateSchema,
  faqEvaluationQuestionListQuerySchema,
  faqEvaluationQuestionPatchSchema,
  type FaqEvaluationQuestionInput,
  type FaqEvaluationQuestionListFilters,
  type FaqEvaluationQuestionPatch,
  type FaqEvaluationSummary,
} from "./schemas.js";

export type { FaqEvaluationQuestionRow } from "./evaluation.repository.js";

/** The `entity_type` of the audit events of one test question. */
export const FAQ_EVALUATION_QUESTION_ENTITY = "faq_evaluation_question";
/** The `entity_type` of the audit events of the evaluation as a whole; the entity is the organization. */
export const FAQ_EVALUATION_ENTITY = "faq_evaluation";

type Json = Record<string, unknown>;

const SYSTEM: AuditAuthor = { kind: "system" };
const SYSTEM_REF: FaqAuthorRef = { type: "system", id: null };

const PER_PAGE_MAX = 100;

// ----- Helpers -----

/** The fields of a question a person changes, as the audit trail records them. */
interface QuestionEditable {
  text: string;
  expectation: FaqEvaluationExpectation;
  item_id: string | null;
  expected_text: string | null;
  active: boolean;
}

function editableOf(row: FaqEvaluationQuestionRow): QuestionEditable {
  return {
    text: row.text,
    expectation: row.expectation,
    item_id: row.item_id,
    expected_text: row.expected_text,
    active: row.active,
  };
}

/** What a question stores, with the key of its text. */
function fieldsOf(question: QuestionEditable): FaqEvaluationQuestionFields {
  return {
    text: question.text,
    textKey: normalizeQuestion(question.text),
    expectation: question.expectation,
    itemId: question.item_id,
    expectedText: question.expected_text,
    active: question.active,
  };
}

/** Refuses a question that is not a valid one as a whole, naming the field. */
function requireValidQuestion(question: QuestionEditable): void {
  const fault = questionShapeFault(question);
  if (fault !== null) {
    throw errors.invalidInput(`${fault.field}: ${fault.message}`, { field: fault.field });
  }
}

/**
 * The item a question refers to must be the organization's: another
 * organization's and an unknown one get the same `NOT_FOUND`.
 */
async function requireItemOfOrganization(
  tx: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<void> {
  const found = await findFaqItemsOfOrganization(tx, organizationId, [itemId]);
  if (found.size === 0) throw errors.notFound("FAQ item", itemId);
}

/** Refuses when the organization already has as many questions in use as it may. */
async function requireRoomForOneMore(tx: FaqDbOrTx, organizationId: string): Promise<void> {
  const limit = env().FAQ_EVALUATION_MAX_QUESTIONS;
  const active = await countActiveFaqEvaluationQuestions(tx, organizationId);
  if (active >= limit) throw errors.faqEvaluationQuestionLimit(limit);
}

/** The refusal of a text the organization already has, naming the question that has it. */
async function questionExists(tx: FaqDbOrTx, organizationId: string, textKey: string) {
  const existing = await findFaqEvaluationQuestionIdByKey(tx, organizationId, textKey);
  if (existing === null) {
    throw errors.internal("faq evaluation: a repeated question was not found");
  }
  return errors.faqEvaluationQuestionExists(existing);
}

/** The question read back inside the transaction that wrote it. */
async function mustRead(
  tx: FaqDbOrTx,
  organizationId: string,
  questionId: string,
): Promise<FaqEvaluationQuestionRow> {
  const row = await readFaqEvaluationQuestion(tx, organizationId, questionId);
  if (!row) throw errors.internal("faq evaluation: the question vanished inside its transaction");
  return row;
}

// ----- Reads -----

/**
 * A page of the organization's test questions, the newest first, and how
 * many there are with the same filters.
 */
export async function listEvaluationQuestions(
  organizationId: string,
  filters: FaqEvaluationQuestionListFilters,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqEvaluationQuestionRow[]; total: number }> {
  requireFaqMinimum(caller, "read");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  const checked = checkFaqInput(faqEvaluationQuestionListQuerySchema, filters);
  if (!Number.isInteger(page) || page < 1) {
    throw errors.invalidInput("page: must be an integer of at least 1", { field: "page" });
  }
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
    throw errors.invalidInput(`per_page: must be an integer from 1 to ${PER_PAGE_MAX}`, {
      field: "per_page",
    });
  }
  return listFaqEvaluationQuestionsPage(getDb(), organizationId, checked, {
    limit: perPage,
    offset: (page - 1) * perPage,
  });
}

/**
 * What the summary of the FAQ says of the evaluation: how many test
 * questions are in use, and the least and the most an evaluation takes; of
 * the ones in use, how many have a last result and how many of those
 * passed; whether those last results are of what is published now
 * (`resultsCurrent`: null while no round's results are held) and the round
 * they are of; the full round that was done most recently, with what it
 * added up to; and what is on its way, a full round and a generation of test
 * questions.
 */
export async function summarizeEvaluation(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqEvaluationSummary> {
  const cfg = env();
  const read = await summarizeFaqEvaluation(db, organizationId);
  return {
    active_questions: read.active_questions,
    min_questions: cfg.FAQ_EVALUATION_MIN_QUESTIONS,
    max_questions: cfg.FAQ_EVALUATION_MAX_QUESTIONS,
    measured: read.measured,
    passed: read.passed,
    results_current: resultsCurrent({
      resultsRunId: read.results_run_id,
      resultsContentVersion: read.results_content_version,
      contentVersion: read.content_version,
    }),
    results_run_id: read.results_run_id,
    last_full_run:
      read.last_full_run === null
        ? null
        : {
            id: read.last_full_run.id,
            completed_at: read.last_full_run.completed_at.toISOString(),
            passed: read.last_full_run.passed,
            measured: read.last_full_run.measured,
          },
    queued_full_run_id: read.queued_full_run_id,
    queued_generation_id: read.queued_generation_id,
  };
}

// ----- Writes -----

/**
 * Adds a test question a person wrote (origin `manual`), in use, with the
 * caller as its author, and records `faq.evaluation_question_created`.
 *
 * Refuses with `NOT_FOUND` when the item it refers to is not the
 * organization's, `FAQ_EVALUATION_QUESTION_LIMIT` when the organization
 * already has as many questions in use as it may, and
 * `FAQ_EVALUATION_QUESTION_EXISTS` when it already has one with that text.
 */
export async function createEvaluationQuestion(
  organizationId: string,
  input: FaqEvaluationQuestionInput,
  caller: FaqCaller,
): Promise<FaqEvaluationQuestionRow> {
  requireFaqMinimum(caller, "manage_evaluation");
  const body = checkFaqInput(faqEvaluationQuestionCreateSchema, input);
  const question: QuestionEditable = {
    text: body.text,
    expectation: body.expectation,
    item_id: body.expectation === "handoff" ? null : (body.item_id ?? null),
    expected_text: body.expectation === "text" ? body.expected_text : null,
    active: true,
  };
  requireValidQuestion(question);
  const fields = fieldsOf(question);
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    if (fields.itemId !== null) await requireItemOfOrganization(tx, organizationId, fields.itemId);
    await requireRoomForOneMore(tx, organizationId);

    const id = uuidv7();
    const inserted = await insertFaqEvaluationQuestion(tx, {
      id,
      organizationId,
      fields,
      origin: "manual",
      createdBy: author,
    });
    if (!inserted) throw await questionExists(tx, organizationId, fields.textKey);

    const created = await mustRead(tx, organizationId, id);
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: FAQ_EVALUATION_QUESTION_ENTITY,
        entityId: id,
        action: "faq.evaluation_question_created",
        reason: faqCallerReason(caller),
        before: null,
        after: { ...question, origin: "manual" },
      },
      caller.author,
    );
    return created;
  });
}

/**
 * Changes a test question: its text, what it expects, the item it refers
 * to, its expected text, or whether it is in use. The question that results
 * must be a valid one as a whole (`INVALID_INPUT`, naming the field). A
 * change that changes nothing writes nothing and returns the question as it
 * is.
 *
 * A change to the text, the expectation, the item or the expected text
 * erases the question's last result; turning it on or off does not. In the
 * same transaction such a change deletes the question's rows in the rounds
 * whose request is still on the queue: the result those rounds bring was
 * measured on the question as it was, and is skipped when it arrives.
 * Turning a question on or off deletes nothing. Turning a question on is
 * refused with `FAQ_EVALUATION_QUESTION_LIMIT` at the ceiling, and a text
 * another question of the organization has with
 * `FAQ_EVALUATION_QUESTION_EXISTS`. Records `faq.evaluation_question_updated`.
 */
export async function updateEvaluationQuestion(
  organizationId: string,
  questionId: string,
  patch: FaqEvaluationQuestionPatch,
  caller: FaqCaller,
): Promise<FaqEvaluationQuestionRow> {
  requireFaqMinimum(caller, "manage_evaluation");
  const body = checkFaqInput(faqEvaluationQuestionPatchSchema, patch);

  return getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }
    const current = await readFaqEvaluationQuestion(tx, organizationId, questionId, {
      forUpdate: true,
    });
    if (!current) throw errors.notFound("FAQ evaluation question", questionId);

    const before = editableOf(current);
    const diff = changedFields({ ...before }, { ...body });
    if (!diff.changed) return current;

    // A field left out stays as it is; null clears the item or the expected text.
    const question: QuestionEditable = {
      text: body.text ?? before.text,
      expectation: body.expectation ?? before.expectation,
      item_id: body.item_id === undefined ? before.item_id : body.item_id,
      expected_text: body.expected_text === undefined ? before.expected_text : body.expected_text,
      active: body.active ?? before.active,
    };
    requireValidQuestion(question);
    const fields = fieldsOf(question);
    const changed = Object.keys(diff.after);

    if (changed.includes("item_id") && fields.itemId !== null) {
      await requireItemOfOrganization(tx, organizationId, fields.itemId);
    }
    if (fields.textKey !== current.text_key) {
      const other = await findFaqEvaluationQuestionIdByKey(tx, organizationId, fields.textKey);
      if (other !== null && other !== current.id) throw errors.faqEvaluationQuestionExists(other);
    }
    // Only a question that was off and is turned on takes one more place.
    if (!current.active && question.active) await requireRoomForOneMore(tx, organizationId);

    const eraseLastResult = changesTheQuestion(changed);
    const erased = eraseLastResult && current.last_passed !== null;
    const updated = await updateFaqEvaluationQuestion(tx, {
      organizationId,
      questionId: current.id,
      fields,
      eraseLastResult,
    });
    if (!updated) throw errors.internal("faq evaluation: the question to update was not found");
    // It is another question now: a round on its way measures the one it was.
    if (eraseLastResult) await deleteQueuedFaqEvaluationResults(tx, organizationId, current.id);

    const after = await mustRead(tx, organizationId, current.id);
    const auditBefore: Json = { ...diff.before };
    const auditAfter: Json = { ...diff.after };
    if (erased) {
      // The result that went with the question as it was.
      auditBefore["last_result"] = {
        passed: current.last_passed,
        outcome: current.last_outcome,
        evaluated_at: current.last_evaluated_at?.toISOString() ?? null,
        run_id: current.last_run_id,
      };
      auditAfter["last_result"] = null;
    }
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: FAQ_EVALUATION_QUESTION_ENTITY,
        entityId: current.id,
        action: "faq.evaluation_question_updated",
        reason: faqCallerReason(caller),
        before: auditBefore,
        after: auditAfter,
      },
      caller.author,
    );
    return after;
  });
}

/**
 * The question of an item that came from use enters the set: origin
 * `usage`, held against the item's answer, in use, by the system, with
 * `faq.evaluation_question_created` by the system. Skipped, with nothing
 * written, when the organization already has a question with that text or
 * as many questions in use as it may. Returns whether it was added.
 *
 * Runs in the caller's transaction, which already holds the organization's
 * FAQ lock: the count and the insert run one after the other.
 */
export async function addUsageQuestion(
  tx: FaqDbOrTx,
  organizationId: string,
  v: { itemId: string; text: string },
): Promise<boolean> {
  const text = v.text.trim();
  if (text.length === 0) return false;
  const active = await countActiveFaqEvaluationQuestions(tx, organizationId);
  if (active >= env().FAQ_EVALUATION_MAX_QUESTIONS) return false;

  const question: QuestionEditable = {
    text,
    expectation: "item",
    item_id: v.itemId,
    expected_text: null,
    active: true,
  };
  const id = uuidv7();
  const inserted = await insertFaqEvaluationQuestion(tx, {
    id,
    organizationId,
    fields: fieldsOf(question),
    origin: "usage",
    createdBy: SYSTEM_REF,
  });
  if (!inserted) return false;

  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: FAQ_EVALUATION_QUESTION_ENTITY,
      entityId: id,
      action: "faq.evaluation_question_created",
      reason: null,
      before: null,
      after: { ...question, origin: "usage" },
    },
    SYSTEM,
  );
  return true;
}

// ----- The generator: what a generation is sent with -----

/** What a generation is told about an item: the text of the version it writes about. */
export interface FaqGenerationContent {
  question: string;
  answer: string | null;
  sensitive: boolean;
}

const itemPayloadSchema = aiGenerateQuestionsPayloadSchema.shape.items.element;
const existingPayloadSchema = itemPayloadSchema.shape.existing.element;

/** The texts the contract takes as questions that already exist; another is left out. */
function sendable(texts: readonly string[]): string[] {
  return texts.filter((text) => existingPayloadSchema.safeParse(text).success);
}

/**
 * The payload of an `ai.generate_questions`: the language the questions are
 * written in (`FAQ_AI_LOCALE_FALLBACK` without a usable one), each item of
 * the plan with the question and the answer of the version it is written
 * about (the answer cut to the contract's 1500 characters), how many
 * questions to write for it and the ones it has, and the same for the
 * questions no item answers. An item whose text is not there, or that the
 * contract does not take, is left out, not sent wrong.
 */
export function buildGenerateQuestionsPayload(v: {
  locale: string | null;
  plan: FaqGenerationPlan;
  /** What each item of the plan is written about, by the item's id. */
  contents: ReadonlyMap<string, FaqGenerationContent>;
}): AiGenerateQuestionsPayload {
  const items: AiGenerateQuestionsPayload["items"] = [];
  for (const planned of v.plan.items) {
    const content = v.contents.get(planned.itemId);
    if (!content || content.answer === null) continue;
    const taken = itemPayloadSchema.safeParse({
      item_id: planned.itemId,
      question: content.question,
      answer: cutText(content.answer, KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH),
      sensitive: content.sensitive,
      want: planned.want,
      existing: sendable(planned.existing),
    });
    if (taken.success) items.push(taken.data);
  }
  return {
    locale: faqAiLocale(v.locale),
    items,
    off_base: { want: v.plan.offBase.want, existing: sendable(v.plan.offBase.existing) },
  };
}

/** What a generation asks for, as counts: what the audit trail and a log line may say of it. */
export interface FaqGenerationAsked {
  /** The items it writes about. */
  items: number;
  /** The questions asked for those items, added up. */
  item_questions: number;
  /** The questions asked for that no item answers. */
  off_base_questions: number;
  /** Every question asked for. */
  questions: number;
}

/** What a generation is about, and what it is sent with. */
export interface FaqGenerationSubject {
  /** Carries the organization's text: for the job, and nothing else. */
  payload: AiGenerateQuestionsPayload;
  asked: FaqGenerationAsked;
}

/**
 * What a generation of the organization asks for now, in the caller's
 * transaction, which holds the organization's FAQ lock.
 *
 * Read first, with no text: the items that are not archived and what says
 * which version of each a generation writes about (`generationVersionId`),
 * and every question of the organization. `planGeneration` then decides how
 * many questions to ask for each item and for the questions no item
 * answers; only the items it chose have their text read.
 *
 * Throws `FAQ_INVALID_STATE` with the reason `nothing_to_generate` when
 * nothing is asked for: the set is full, or every item has what it should
 * and so do the questions no item answers.
 */
export async function prepareGeneration(
  tx: FaqDbOrTx,
  organizationId: string,
): Promise<FaqGenerationSubject> {
  const cfg = env();
  const versionOf = new Map<string, string>();
  const eligible: Array<{ itemId: string; updatedAt: Date }> = [];
  for (const item of await listFaqGenerationItems(tx, organizationId)) {
    const versionId = generationVersionId({
      // The listing leaves the archived items out.
      archived: false,
      publishedVersionId: item.published_version_id,
      pending:
        item.pending === null
          ? null
          : {
              versionId: item.pending.version_id,
              state: item.pending.state,
              hasAnswer: item.pending.has_answer,
            },
    });
    if (versionId === null) continue;
    versionOf.set(item.item_id, versionId);
    eligible.push({ itemId: item.item_id, updatedAt: item.updated_at });
  }

  const ofItem = new Map<string, FaqGenerationQuestion[]>();
  const offBase: FaqGenerationQuestion[] = [];
  let activeQuestions = 0;
  for (const ref of await listFaqEvaluationQuestionRefs(tx, organizationId)) {
    if (ref.active) activeQuestions += 1;
    const counted = { text: ref.text, active: ref.active };
    if (ref.item_id !== null) {
      const list = ofItem.get(ref.item_id);
      if (list) list.push(counted);
      else ofItem.set(ref.item_id, [counted]);
    } else if (ref.expectation === "handoff") {
      offBase.push(counted);
    }
  }

  const plan = planGeneration({
    least: cfg.FAQ_EVALUATION_MIN_QUESTIONS,
    most: cfg.FAQ_EVALUATION_MAX_QUESTIONS,
    activeQuestions,
    items: eligible.map((item) => ({ ...item, questions: ofItem.get(item.itemId) ?? [] })),
    offBase,
  });
  if (plan.total === 0) throw errors.faqNothingToGenerate();

  const contents = new Map<string, FaqGenerationContent>();
  const versionIds = plan.items.flatMap((item) => versionOf.get(item.itemId) ?? []);
  for (const row of await readFaqGenerationContents(
    tx,
    organizationId,
    versionIds,
    KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
  )) {
    contents.set(row.item_id, {
      question: row.question,
      answer: row.answer,
      sensitive: row.sensitive,
    });
  }
  const payload = buildGenerateQuestionsPayload({
    locale: await readFaqOrganizationLocale(tx, organizationId),
    plan,
    contents,
  });

  const itemQuestions = payload.items.reduce((sum, item) => sum + item.want, 0);
  const asked: FaqGenerationAsked = {
    items: payload.items.length,
    item_questions: itemQuestions,
    off_base_questions: payload.off_base.want,
    questions: itemQuestions + payload.off_base.want,
  };
  // Every item of the plan was left out, and nothing else was asked for.
  if (asked.questions === 0) throw errors.faqNothingToGenerate();
  return { payload, asked };
}

/**
 * Records that a person asked for a generation: `faq.evaluation_generation_requested`,
 * on the organization (`entity_type` `faq_evaluation`), with the request and
 * the counts of what was asked for. In the transaction that opens the
 * request.
 */
export async function recordGenerationRequested(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id">,
  asked: FaqGenerationAsked,
  caller: FaqCaller,
): Promise<void> {
  await writeAuditEvent(
    tx,
    {
      organizationId: request.organization_id,
      entityType: FAQ_EVALUATION_ENTITY,
      entityId: request.organization_id,
      action: "faq.evaluation_generation_requested",
      reason: faqCallerReason(caller),
      before: null,
      after: { request_id: request.id, ...asked },
    },
    caller.author,
  );
}

// ----- The generator: applying a done result -----

/**
 * What became of the questions a generation brought, as counts: how many the
 * result carried (`written`), how many entered the set (`inserted`), how
 * many did not (`skipped`), and how many the harness itself left out
 * (`dropped`). It is what the request keeps, and what a log line may say.
 */
export interface FaqGenerationApplied {
  written: number;
  inserted: number;
  skipped: number;
  dropped: number;
}

/**
 * Applies the done result of a generation, in the transaction that closes
 * its request, under the organization's FAQ lock.
 *
 * Each question, in the order of the result, enters the set by the system,
 * origin `generated`, in use: held against the answer of its item when it
 * names one, and expecting a handoff when it names none. A question is
 * skipped when its text is blank, when the item it names is not the
 * organization's (it was removed meanwhile), and when the organization
 * already has a question with that text: the unique index decides, in the
 * insert itself. Insertion stops at the ceiling of questions in use; what is
 * left is skipped too.
 *
 * The counts are written on the request, which keeps nothing else of the
 * result, and recorded once by the system as
 * `faq.evaluation_questions_generated`.
 *
 * An unexpected error is thrown, for the caller's transaction to be undone:
 * the request stays open and the result is tried again.
 */
export async function applyGeneratedQuestions(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id">,
  result: AiGenerateQuestionsResult,
): Promise<FaqGenerationApplied> {
  const organizationId = request.organization_id;
  await lockFaqOrganization(tx, organizationId);

  const active = await countActiveFaqEvaluationQuestions(tx, organizationId);
  const room = Math.max(0, env().FAQ_EVALUATION_MAX_QUESTIONS - active);
  // Two ids that differ only in the case of their letters are the same item.
  const named = new Set<string>();
  for (const question of result.questions) {
    if (question.item_id !== null) named.add(question.item_id.toLowerCase());
  }
  const ours =
    room > 0 && named.size > 0
      ? await findFaqItemsOfOrganization(tx, organizationId, [...named])
      : new Set<string>();

  let inserted = 0;
  for (const question of result.questions) {
    if (inserted >= room) break;
    const text = question.text.trim();
    if (text.length === 0) continue;
    const itemId = question.item_id === null ? null : question.item_id.toLowerCase();
    if (itemId !== null && !ours.has(itemId)) continue;
    const taken = await insertFaqEvaluationQuestion(tx, {
      id: uuidv7(),
      organizationId,
      fields: fieldsOf({
        text,
        expectation: itemId === null ? "handoff" : "item",
        item_id: itemId,
        expected_text: null,
        active: true,
      }),
      origin: "generated",
      createdBy: SYSTEM_REF,
    });
    if (taken) inserted += 1;
  }

  const applied: FaqGenerationApplied = {
    written: result.questions.length,
    inserted,
    skipped: result.questions.length - inserted,
    dropped: result.dropped,
  };
  // The request was closed, as done, by the statement before this one.
  if (
    !(await keepFaqGenerationCounts(tx, { organizationId, requestId: request.id, counts: applied }))
  ) {
    throw errors.internal("faq evaluation: the generation to keep the counts on was not found");
  }
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: FAQ_EVALUATION_ENTITY,
      entityId: organizationId,
      action: "faq.evaluation_questions_generated",
      reason: null,
      before: null,
      after: { request_id: request.id, ...applied },
    },
    SYSTEM,
  );
  return applied;
}
