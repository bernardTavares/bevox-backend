/**
 * The evaluation rounds of an organization's FAQ (`ai.evaluate`, harness
 * contract 1.5.0).
 *
 * The evaluation measures how well the AI answers from what the organization
 * has published. A round asks the harness to answer each test question from
 * the search copy, as the organization's agent would, and to judge the
 * answer. A round is `full`, over what is published, or a `review`, with
 * pending changes laid over it; only full rounds are opened here so far.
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
  aiEvaluateQuestionSchema,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  type AiEvaluatePayload,
  type AiEvaluateResult,
} from "@/integration/knowledge-messages.schema.js";
import { errors } from "@/shared/errors.js";

import {
  roundQuestionOf,
  roundResultFault,
  roundTotals,
  type FaqEvaluationMode,
  type FaqEvaluationTrigger,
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
   * the content version was read.
   */
  questions(tx: FaqDbOrTx): Promise<FaqRoundQuestion[]>;
}

/**
 * Why a round is not opened: a full round of the organization is still on
 * its way, there is no question to ask, or the agent profiles stored for the
 * organization are not valid.
 */
export type FaqEvaluationRoundRefusal =
  | "evaluation_running"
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
      /**
       * Writes the round, with the id of its request, and one row per
       * question sent, once the request row exists. Returns the round as an
       * answer shows it.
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

/**
 * The payload of an `ai.evaluate`, and the questions it carries (`sent`):
 * the mode, the language of the round (`FAQ_AI_LOCALE_FALLBACK` without a
 * usable one), the agent configuration as a dispatch sends it, and each
 * question with what is expected of it, its reference and the item it refers
 * to. A question the contract does not take is left out, not sent wrong.
 *
 * Only a full round is built here: a review round also carries its changes.
 */
export function buildEvaluatePayload(v: {
  mode: FaqEvaluationMode;
  locale: string | null;
  agentConfig: AgentConfigWire;
  questions: readonly FaqRoundQuestion[];
}): { payload: AiEvaluatePayload; sent: FaqRoundQuestion[] } {
  if (v.mode !== "full") {
    throw errors.internal("faq evaluation: only a full round is opened here");
  }
  const kept = sendable(v.questions);
  return {
    payload: {
      mode: "full",
      locale: faqAiLocale(v.locale),
      agent_config: v.agentConfig,
      questions: kept.map((entry) => entry.wire),
    },
    sent: kept.map((entry) => entry.question),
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
 *     another mode does not hold a full one back;
 *  2. the organization's content version is read, before any content;
 *  3. the questions are read (`input.questions`), and the ones the contract
 *     takes are kept. With none, there is nothing to ask;
 *  4. the agent profiles stored for the organization must be valid.
 *
 * Nothing is written until the caller has inserted the request row and
 * calls `opened` with it: then the round is inserted with the same id, the
 * content version read in step 2 and how many questions are sent, and one
 * row per question sent, with what is expected of it and its last result at
 * that moment, in one statement.
 */
export async function prepareEvaluationRound(
  tx: FaqDbOrTx,
  organizationId: string,
  input: FaqEvaluationRoundInput,
): Promise<FaqEvaluationRoundPreparation> {
  if (input.mode === "full" && (await hasQueuedFaqEvaluationRun(tx, organizationId, "full"))) {
    return { ready: false, reason: "evaluation_running" };
  }
  // First of all that is read: a publication or an archiving that lands
  // after this makes the round look older than its content, never newer.
  const contentVersion = await readFaqContentVersion(tx, organizationId);
  const asked = sendable(await input.questions(tx)).map((entry) => entry.question);
  if (asked.length === 0) return { ready: false, reason: "no_questions" };
  // Judged last, and nothing of the profiles is said.
  if (input.agentConfig === null) return { ready: false, reason: "agent_config_invalid" };
  const { payload, sent } = buildEvaluatePayload({
    mode: input.mode,
    locale: input.locale,
    agentConfig: input.agentConfig,
    questions: asked,
  });

  return {
    ready: true,
    payload,
    questionCount: sent.length,
    contentVersion,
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
