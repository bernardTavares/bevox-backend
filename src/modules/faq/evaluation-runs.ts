/**
 * The evaluation rounds of an organization's FAQ (`ai.evaluate`, harness
 * contract 1.5.0).
 *
 * The evaluation measures how well the AI answers from what the organization
 * has published. A round asks the harness to answer each test question from
 * the search copy, as the organization's agent would, and to judge the
 * answer. A round is `full`, over what is published, or a `review`, with
 * pending changes laid over it (the harness lays them in memory, from the
 * `changes` of the request): the round of a change sent to review.
 *
 * A round is an AI request (`faq_ai_requests`, kind `evaluation`) and a row
 * of `faq_evaluation_runs` with the same id, with one row of
 * `faq_evaluation_results` per question it was asked with. The request
 * itself (its limit, its row, its job on the batch queue, its deadline) is
 * opened and closed by `ai-requests.ts`, which calls these:
 *
 *  - `prepareEvaluationRound`: what the transaction that opens a round does
 *    once the limit let it through. It takes the mode, what made the round
 *    run and what reads its questions, so that a round of another mode is
 *    opened the same way. `fullRoundQuestions` reads the questions of a full
 *    round: every question in use, against what is published.
 *    `reviewRoundQuestions` reads the same questions for a review round,
 *    each held against its item with the round's changes on top.
 *  - `checkEvaluationResult`: whether a done result agrees with its round,
 *    in the transaction that closes the request and before the statement
 *    that closes it. A result that does not closes the request as failed,
 *    and nothing of it is written.
 *  - `applyEvaluationResult`: what a done result changes, in that same
 *    transaction: the rows of the round, its totals and, for a full round,
 *    the last result of each question and what the organization's state
 *    says those results are of.
 *
 * And the two reads of the routes, `listEvaluationRuns` and
 * `getEvaluationRun`, which ask for the role that reads the FAQ.
 *
 * The content version: `faq_evaluation_state.content_version` goes up by one
 * every time what the organization has published changes (`service.ts`). A
 * round records the version it was asked at, read before any content: a
 * change that lands while the round is being opened makes the round look
 * older, never newer.
 *
 * The questions, the references, the answers of the AI and the sentences of
 * the judge are the organization's content. The first two go to the job and
 * nowhere else; the last two are written on the rows of the round's results
 * and nowhere else. Nothing here hands a text to a log line, an error or the
 * request row, which keeps counts only.
 */

import { getDb } from "@/db/client.js";
import type { AgentConfigWire } from "@/integration/agent-profiles.schema.js";
import {
  aiEvaluateChangeSchema,
  aiEvaluateQuestionSchema,
  KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  type AiEvaluateChange,
  type AiEvaluatePayload,
  type AiEvaluateResult,
} from "@/integration/knowledge-messages.schema.js";
import { errors } from "@/shared/errors.js";

import {
  evaluatedItemOver,
  roundQuestionOf,
  roundResultFault,
  roundTotals,
  type FaqEvaluationMode,
  type FaqEvaluationTrigger,
  type FaqReviewChange,
  type FaqRoundQuestion,
} from "./evaluation-policy.js";
import {
  fillFaqEvaluationResults,
  hasQueuedFaqEvaluationRun,
  insertFaqEvaluationResults,
  insertFaqEvaluationRun,
  keepFaqEvaluationCounts,
  keepFaqEvaluationLastResults,
  listActiveFaqEvaluationQuestions,
  listFaqEvaluationRoundRows,
  listFaqEvaluationRunResults,
  listFaqEvaluationRunsPage,
  readFaqContentVersion,
  readFaqEvaluationRound,
  readFaqEvaluationRun,
  setFaqEvaluationResultsVersion,
  setFaqEvaluationRunTotals,
  type FaqEvaluationResultRow,
  type FaqEvaluationRoundRow,
  type FaqEvaluationRunRow,
} from "./evaluation.repository.js";
import { faqAiLocale, requireFaqMinimum, type FaqCaller } from "./policy.js";
import {
  isFaqId,
  lockFaqOrganization,
  type FaqAiRequestRow,
  type FaqDbOrTx,
} from "./repository.js";
import {
  checkFaqInput,
  faqEvaluatedItemOf,
  faqEvaluationRunListQuerySchema,
  faqEvaluationRunQuerySchema,
  type FaqEvaluationRunListFilters,
  type FaqEvaluationRunQuery,
} from "./schemas.js";

export type {
  FaqEvaluationMode,
  FaqEvaluationTrigger,
  FaqReviewChange,
  FaqRoundQuestion,
} from "./evaluation-policy.js";
export type {
  FaqEvaluationResultRow,
  FaqEvaluationRoundRow,
  FaqEvaluationRunRow,
} from "./evaluation.repository.js";

const PER_PAGE_MAX = 100;

// ----- Opening a round -----

/** What a round is opened with. */
export interface FaqEvaluationRoundInput {
  mode: FaqEvaluationMode;
  /** What made the round run. */
  trigger: FaqEvaluationTrigger;
  /** The organization's language tag, as it is stored. */
  locale: string | null;
  /**
   * What an execution dispatch of the organization carries as its agent
   * configuration; null when the agent profiles stored for it are not valid.
   * Read by the caller before its transaction: it reads with a connection of
   * its own.
   */
  agentConfig: AgentConfigWire | null;
  /**
   * Reads what the round asks, in the transaction that opens it and after
   * the content version was read. A review round is handed the changes it
   * carries, to hold each question against its item with them on top; a full
   * round is handed none.
   */
  questions(tx: FaqDbOrTx, changes: readonly FaqReviewChange[]): Promise<FaqRoundQuestion[]>;
  /** What only a review round has; absent for a full round. */
  review?: {
    /**
     * Reads again, locked, the pending changes the round is for: the ones
     * that are still in review. In the transaction that opens the round,
     * before the content version is read.
     */
    changes(tx: FaqDbOrTx): Promise<FaqReviewChange[]>;
    /**
     * Records the round on the version of each change it carries, once the
     * round and its rows are written.
     */
    attached(tx: FaqDbOrTx, runId: string, changes: readonly FaqReviewChange[]): Promise<void>;
  };
}

/**
 * Why a round is not opened: a full round of the organization is still on
 * its way, none of the changes of a review round is still in review (or
 * none fits the contract), there is no question to ask, or the agent
 * profiles stored for the organization are not valid.
 */
export type FaqEvaluationRoundRefusal =
  | "evaluation_running"
  | "no_changes"
  | "no_questions"
  | "agent_config_invalid";

/** What the transaction that opens a round is left with. */
export type FaqEvaluationRoundPreparation =
  | { ready: false; reason: FaqEvaluationRoundRefusal }
  | {
      ready: true;
      /** Carries the organization's text and its agent's prompt: for the job, and nothing else. */
      payload: AiEvaluatePayload;
      /** The questions the round is sent with. */
      questionCount: number;
      /** The organization's content version the round is of. */
      contentVersion: number;
      /** The changes a review round is sent with, in the order given; none for a full round. */
      changes: FaqReviewChange[];
      /**
       * What the round's request is about: the item and the version of its
       * one change, when a review round carries exactly one; neither for a
       * round of several changes, and for a full round.
       */
      about: { itemId: string | null; versionId: string | null };
      /**
       * Writes the round, with the id of its request, and one row per
       * question sent, once the request row exists; a review round is then
       * recorded on the version of each of its changes. Returns the round as
       * an answer shows it.
       */
      opened(request: FaqAiRequestRow): Promise<FaqEvaluationRunRow>;
    };

/**
 * The questions of a full round: every question of the organization in use,
 * the oldest first, each with what a round over what is published expects of
 * it (`roundQuestionOf`, from the item it refers to as published). At most
 * as many as one request carries.
 */
export async function fullRoundQuestions(
  tx: FaqDbOrTx,
  organizationId: string,
): Promise<FaqRoundQuestion[]> {
  const rows = await listActiveFaqEvaluationQuestions(
    tx,
    organizationId,
    KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  );
  return rows.map((row) => roundQuestionOf(row, faqEvaluatedItemOf(row)));
}

/**
 * The questions of a review round: every question of the organization in
 * use, the oldest first, as a full round reads them and with the same cap,
 * each with what is expected of it with the round's changes on top
 * (`evaluatedItemOver`). A question that refers to an item the round carries
 * a change of is held against that item's version in review; every other
 * against what is published, as in a full round.
 */
export async function reviewRoundQuestions(
  tx: FaqDbOrTx,
  organizationId: string,
  changes: readonly FaqReviewChange[],
): Promise<FaqRoundQuestion[]> {
  const rows = await listActiveFaqEvaluationQuestions(
    tx,
    organizationId,
    KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  );
  const changeOf = new Map(changes.map((change) => [change.item_id.toLowerCase(), change]));
  return rows.map((row) =>
    roundQuestionOf(
      row,
      evaluatedItemOver(
        faqEvaluatedItemOf(row),
        row.item_id === null ? undefined : changeOf.get(row.item_id.toLowerCase()),
      ),
    ),
  );
}

/** A question a round is sent with, and how the job carries it. */
interface SentQuestion {
  question: FaqRoundQuestion;
  wire: AiEvaluatePayload["questions"][number];
}

/**
 * The questions a round can be sent with, in the order given: a question the
 * contract does not take, or that comes twice (two ids that differ only in
 * the case of their letters are the same question), is left out, not sent
 * wrong, and so is whatever passes what one request carries.
 */
function sendable(questions: readonly FaqRoundQuestion[]): SentQuestion[] {
  const kept: SentQuestion[] = [];
  const seen = new Set<string>();
  for (const question of questions) {
    if (kept.length >= KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS) break;
    const id = question.question_id.toLowerCase();
    if (seen.has(id)) continue;
    const taken = aiEvaluateQuestionSchema.safeParse({
      question_id: question.question_id,
      text: question.text,
      expect: question.expect,
      reference: question.reference,
      item_id: question.item_id,
    });
    if (!taken.success) continue;
    seen.add(id);
    kept.push({ question, wire: taken.data });
  }
  return kept;
}

/** A change a review round is sent with, and how the job carries it. */
interface SentChange {
  change: FaqReviewChange;
  wire: AiEvaluateChange;
}

/**
 * The changes a review round can be sent with, in the order given: a change
 * the contract does not take, or a second change of one item (two ids that
 * differ only in the case of their letters are the same item), is left out,
 * not sent wrong, and so is whatever passes what one request carries.
 */
function sendableChanges(changes: readonly FaqReviewChange[]): SentChange[] {
  const kept: SentChange[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (kept.length >= KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS) break;
    const itemId = change.item_id.toLowerCase();
    if (seen.has(itemId)) continue;
    const taken = aiEvaluateChangeSchema.safeParse({
      item_id: change.item_id,
      version_id: change.version_id,
      question: change.question,
      answer: change.answer,
      keywords: [...change.keywords],
      category: change.category,
      sensitive: change.sensitive,
    });
    if (!taken.success) continue;
    seen.add(itemId);
    kept.push({ change, wire: taken.data });
  }
  return kept;
}

/**
 * The payload of an `ai.evaluate`, and what it carries (`sent`, the
 * questions; `changes`, the changes): the mode, the language of the round
 * (`FAQ_AI_LOCALE_FALLBACK` without a usable one), the agent configuration
 * as a dispatch sends it, and each question with what is expected of it, its
 * reference and the item it refers to. A question the contract does not take
 * is left out, not sent wrong.
 *
 * A review round also carries its changes, each as the contract takes it:
 * the item, the version, and the content the item would have. A change the
 * contract does not take is left out, as a question is. A review round with
 * no change it can carry is not a round: a server fault. A full round
 * carries no change, whatever it is handed.
 */
export function buildEvaluatePayload(v: {
  mode: FaqEvaluationMode;
  locale: string | null;
  agentConfig: AgentConfigWire;
  questions: readonly FaqRoundQuestion[];
  /** The pending changes of a review round. */
  changes?: readonly FaqReviewChange[];
}): { payload: AiEvaluatePayload; sent: FaqRoundQuestion[]; changes: FaqReviewChange[] } {
  const kept = sendable(v.questions);
  const round = {
    locale: faqAiLocale(v.locale),
    agent_config: v.agentConfig,
    questions: kept.map((entry) => entry.wire),
  };
  const sent = kept.map((entry) => entry.question);
  if (v.mode === "full") return { payload: { mode: "full", ...round }, sent, changes: [] };

  const changes = sendableChanges(v.changes ?? []);
  if (changes.length === 0) {
    throw errors.internal("faq evaluation: a review round carries no change");
  }
  return {
    payload: { mode: "review", ...round, changes: changes.map((entry) => entry.wire) },
    sent,
    changes: changes.map((entry) => entry.change),
  };
}

/** A round as an answer shows it, from its own row and the row of its request. */
function runOf(
  round: FaqEvaluationRoundRow,
  request: FaqAiRequestRow,
  currentContentVersion: number,
): FaqEvaluationRunRow {
  return {
    ...round,
    state: request.state,
    error_code: request.error_code,
    requested_by_type: request.requested_by_type,
    requested_by_id: request.requested_by_id,
    input_tokens: request.input_tokens,
    output_tokens: request.output_tokens,
    cost_usd_micros: request.cost_usd_micros,
    model: request.model,
    deadline_at: request.deadline_at,
    finished_at: request.finished_at,
    current_content_version: currentContentVersion,
  };
}

/**
 * What the transaction that opens a round does, under the organization's FAQ
 * lock, which the caller holds, and after the limit let the round through.
 * In this order:
 *
 *  1. a full round is not opened while another full round of the
 *     organization is on its way, whatever made that one run. A round of
 *     another mode does not hold a full one back, and is not held back by
 *     one: several review rounds may be on their way at once;
 *  2. a review round reads its changes again, locked (`input.review.changes`):
 *     the versions that are still in review, and of them the ones the
 *     contract takes. With none left, there is nothing to evaluate;
 *  3. the organization's content version is read, before any published
 *     content;
 *  4. the questions are read (`input.questions`, with the changes of a
 *     review round), and the ones the contract takes are kept. With none,
 *     there is nothing to ask;
 *  5. the agent profiles stored for the organization must be valid.
 *
 * Nothing is written until the caller has inserted the request row and
 * calls `opened` with it: then the round is inserted with the same id, the
 * content version read in step 3 and how many questions are sent, and one
 * row per question sent, with what is expected of it and its last result at
 * that moment, in one statement; a review round is then recorded on the
 * version of each change it carries (`input.review.attached`).
 */
export async function prepareEvaluationRound(
  tx: FaqDbOrTx,
  organizationId: string,
  input: FaqEvaluationRoundInput,
): Promise<FaqEvaluationRoundPreparation> {
  if (input.mode === "full" && (await hasQueuedFaqEvaluationRun(tx, organizationId, "full"))) {
    return { ready: false, reason: "evaluation_running" };
  }
  const review = input.mode === "review" ? input.review : undefined;
  if (input.mode === "review" && review === undefined) {
    throw errors.internal("faq evaluation: a review round is opened without its changes");
  }
  // The versions in review, locked: their text does not change from here on,
  // so the round is of the text in review. A change the contract does not
  // take is not carried, and so not laid over what its item has published.
  const carried =
    review === undefined
      ? []
      : sendableChanges(await review.changes(tx)).map((entry) => entry.change);
  if (review !== undefined && carried.length === 0) return { ready: false, reason: "no_changes" };
  // Before anything published is read: a publication or an archiving that
  // lands after this makes the round look older than its content, never newer.
  const contentVersion = await readFaqContentVersion(tx, organizationId);
  const asked = sendable(await input.questions(tx, carried)).map((entry) => entry.question);
  if (asked.length === 0) return { ready: false, reason: "no_questions" };
  // Judged last, and nothing of the profiles is said.
  if (input.agentConfig === null) return { ready: false, reason: "agent_config_invalid" };
  const { payload, sent, changes } = buildEvaluatePayload({
    mode: input.mode,
    locale: input.locale,
    agentConfig: input.agentConfig,
    questions: asked,
    changes: carried,
  });
  const only = changes.length === 1 ? changes[0] : undefined;

  return {
    ready: true,
    payload,
    questionCount: sent.length,
    contentVersion,
    changes,
    about: { itemId: only?.item_id ?? null, versionId: only?.version_id ?? null },
    async opened(request) {
      const round = await insertFaqEvaluationRun(tx, {
        id: request.id,
        organizationId,
        mode: input.mode,
        trigger: input.trigger,
        contentVersion,
        questionCount: sent.length,
      });
      await insertFaqEvaluationResults(tx, {
        organizationId,
        runId: round.id,
        rows: sent.map((question) => ({
          questionId: question.question_id,
          expect: question.expect,
          passedBefore: question.passed_before,
        })),
      });
      if (review !== undefined) await review.attached(tx, round.id, changes);
      return runOf(round, request, contentVersion);
    },
  };
}

// ----- The result of a round -----

/**
 * What became of a round's result, as counts: what the request row keeps
 * (`questions`, `evaluated`, `passed`, `measured`, `worsened`) and, with the
 * rest, what a log line may say. Never a text.
 */
export interface FaqEvaluationApplied {
  mode: FaqEvaluationMode;
  trigger: FaqEvaluationTrigger;
  /** The questions the round was asked with. */
  questions: number;
  /** The questions the round evaluated. */
  evaluated: number;
  /** After the round: how many questions have a result, and how many of them passed. */
  passed: number;
  measured: number;
  /** The questions that passed before the round and fail in it. */
  worsened: number;
  /** The entries of the result whose question was no longer in the round. */
  skipped: number;
  answer_model: string;
  judge_model: string | null;
}

/**
 * Whether the done result of a round agrees with its round, in the
 * transaction that closes its request and before the statement that closes
 * it. Takes the organization's FAQ lock first, so that no question changes
 * and no round is opened while the result is applied. Returns the first
 * fault, or null:
 *
 *  - the request has no round;
 *  - the result does not have one entry per question the round was asked
 *    with;
 *  - a question comes twice;
 *  - a full round left a question not evaluated.
 *
 * `issue` is a short code and `field` a path: never a value.
 */
export async function checkEvaluationResult(
  tx: FaqDbOrTx,
  request: { id: string; organization_id: string },
  result: AiEvaluateResult,
): Promise<{ issue: string; field: string } | null> {
  await lockFaqOrganization(tx, request.organization_id);
  const round = await readFaqEvaluationRound(tx, request.organization_id, request.id);
  if (round === null) return { issue: "no_round", field: "request_id" };
  return roundResultFault(
    { mode: round.mode, questionCount: round.question_count },
    result.results,
  );
}

/**
 * Applies the done result of a round, in the transaction that closed its
 * request, under the organization's FAQ lock, once `checkEvaluationResult`
 * found no fault in it.
 *
 * Whatever the mode:
 *
 *  - each entry is written on its question's row of the round, in one
 *    statement. An entry whose row is not there any more is skipped: its
 *    question went with its item, or was changed while the round ran, so
 *    what was measured is no longer that question's;
 *  - the totals of the round are computed from its rows (`roundTotals`) and
 *    written on it, with the profile and the models that did it;
 *  - the request keeps the counts, and nothing else of the result.
 *
 * Only a full round:
 *
 *  - each question it evaluated carries that result as its last one. Not a
 *    change to the question: its `updated_at` stays;
 *  - the organization's state records that the questions' last results are
 *    of this round, and of the content version it was asked at.
 *
 * A review round writes neither: what it measured is not what is published.
 * Its results become the questions' last ones only if its change is then
 * published (`evaluation-review.ts`).
 *
 * An unexpected error is thrown, for the caller's transaction to be undone:
 * the request stays open and the result is tried again.
 */
export async function applyEvaluationResult(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id">,
  result: AiEvaluateResult,
): Promise<FaqEvaluationApplied> {
  const organizationId = request.organization_id;
  await lockFaqOrganization(tx, organizationId);
  const round = await readFaqEvaluationRound(tx, organizationId, request.id);
  if (round === null) {
    throw errors.internal("faq evaluation: the round to apply a result to was not found");
  }

  const filled = await fillFaqEvaluationResults(tx, {
    organizationId,
    runId: round.id,
    entries: result.results,
  });
  const totals = roundTotals(await listFaqEvaluationRoundRows(tx, organizationId, round.id));
  const written = await setFaqEvaluationRunTotals(tx, {
    organizationId,
    runId: round.id,
    totals,
    profile: result.profile,
    answerModel: result.answer_model,
    judgeModel: result.judge_model,
  });
  if (!written) throw errors.internal("faq evaluation: the round to write the totals on vanished");

  if (round.mode === "full") {
    await keepFaqEvaluationLastResults(tx, organizationId, round.id);
    await setFaqEvaluationResultsVersion(tx, {
      organizationId,
      contentVersion: round.content_version,
      runId: round.id,
    });
  }

  const counts = {
    questions: round.question_count,
    evaluated: totals.evaluated_count,
    passed: totals.passed_after,
    measured: totals.measured_after,
    worsened: totals.worsened_count,
  };
  // The request was closed, as done, by the statement before this function.
  if (!(await keepFaqEvaluationCounts(tx, { organizationId, requestId: request.id, counts }))) {
    throw errors.internal(
      "faq evaluation: the round's request to keep the counts on was not found",
    );
  }
  return {
    mode: round.mode,
    trigger: round.trigger,
    ...counts,
    skipped: result.results.length - filled.length,
    answer_model: result.answer_model,
    judge_model: result.judge_model,
  };
}

// ----- Reads -----

/**
 * A page of the organization's rounds, the newest first, and how many there
 * are with the same filter.
 */
export async function listEvaluationRuns(
  organizationId: string,
  filters: FaqEvaluationRunListFilters,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqEvaluationRunRow[]; total: number }> {
  requireFaqMinimum(caller, "read");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  const checked = checkFaqInput(faqEvaluationRunListQuerySchema, filters);
  if (!Number.isInteger(page) || page < 1) {
    throw errors.invalidInput("page: must be an integer of at least 1", { field: "page" });
  }
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
    throw errors.invalidInput(`per_page: must be an integer from 1 to ${PER_PAGE_MAX}`, {
      field: "per_page",
    });
  }
  return listFaqEvaluationRunsPage(getDb(), organizationId, checked, {
    limit: perPage,
    offset: (page - 1) * perPage,
  });
}

/**
 * One round of the organization with its results, in the questions' own
 * order. The results are empty until the round is `done`: until then its
 * rows only say what was asked. With `changed`, only the questions the round
 * evaluated whose result is not what it was before.
 *
 * A round of another organization, one that does not exist and an id that
 * is no UUID get the same `NOT_FOUND`.
 */
export async function getEvaluationRun(
  organizationId: string,
  runId: string,
  query: FaqEvaluationRunQuery,
  caller: FaqCaller,
): Promise<{ run: FaqEvaluationRunRow; results: FaqEvaluationResultRow[] }> {
  requireFaqMinimum(caller, "read");
  const checked = checkFaqInput(faqEvaluationRunQuerySchema, query);
  const db = getDb();
  const run = await readFaqEvaluationRun(db, organizationId, runId);
  if (!run) throw errors.notFound("FAQ evaluation run", runId);
  const results =
    run.state === "done"
      ? await listFaqEvaluationRunResults(db, organizationId, run.id, {
          changedOnly: checked.changed === true,
        })
      : [];
  return { run, results };
}
