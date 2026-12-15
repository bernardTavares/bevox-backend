/**
 * Unit — the evaluation rounds of an organization's FAQ: asking for a full
 * round and the round the system starts after a generation
 * (src/modules/faq/ai-requests.ts), what a round asks and what its result
 * changes, and the two reads (src/modules/faq/evaluation-runs.ts).
 *
 *  - asking: each refusal and their order, what the job carries, the rows
 *    written, and what is never stored or logged;
 *  - the result: applied to the rows of the round, its totals, the last
 *    result of each question and the organization's state; each way a result
 *    can be out of the contract, writing nothing; the rows that are gone; a
 *    round that is not a full one;
 *  - the round after a generation: started, each reason it is not, and that
 *    it never fails the generation;
 *  - the reads: the list, one round, its results.
 *
 * The two repositories are replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store
 * back when it fails, the two queues by stand-ins, the agent configuration
 * by a value a case sets, and the logger by a recorder. The statements
 * themselves are checked in test/unit/faq-evaluation-runs-repository.test.ts,
 * and all of it against a real Postgres and Redis in
 * test/integration/faq-evaluation-runs.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question, reference, answer of the AI and sentence of the judge, and in
 * the agent's prompt. Only the job and the rows of a round's results may
 * carry it: never the request row, the round row, a log line or an error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
  knowledgeRequestSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqRoundRow } from "@/modules/faq/evaluation-policy.js";
import type {
  FaqEvaluationQuestionRow,
  FaqEvaluationResultFill,
  FaqEvaluationResultRow,
  FaqEvaluationRoundRow,
  FaqEvaluationRunRow,
} from "@/modules/faq/evaluation.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqAiRequestRow } from "@/modules/faq/repository.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

/** A row of a round, as the store holds it: what it was opened with, and what the result wrote. */
interface StoredResult {
  run_id: string;
  question_id: string;
  organization_id: string;
  expect: "answer" | "handoff";
  passed_before: boolean | null;
  evaluated: boolean | null;
  outcome: "answered" | "handoff" | null;
  handoff_cause: "no_match" | "sensitive" | null;
  passed: boolean | null;
  judged: boolean | null;
  reason: string | null;
  answer: string | null;
  retrieved_item_ids: string[];
  reference_retrieved: boolean | null;
  best_score: number | null;
}

interface StoredState {
  content_version: number;
  results_content_version: number | null;
  results_run_id: string | null;
}

const h = vi.hoisted(() => ({
  requests: new Map<string, FaqAiRequestRow>(),
  runs: new Map<string, FaqEvaluationRoundRow>(),
  results: [] as StoredResult[],
  questions: new Map<string, FaqEvaluationQuestionRow>(),
  state: new Map<string, StoredState>(),
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  /** What a dispatch of the organization carries; a case may replace it. */
  agentConfig: null as unknown,
  /** How reading the agent configuration fails: its profiles are not valid, or the database is down. */
  agentConfigFails: null as "profiles" | "database" | null,
  /** What happened, in order: transactions, locks, reads, writes and jobs put on the queue. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  /** The time the stand-in database gives when a statement says `now()`. */
  dbNow: new Date("2026-03-01T12:00:00.000Z"),
  log: vi.fn(),
  add: vi.fn(),
  batchAdd: vi.fn(),
  /** The generator's own part (`evaluation-questions.ts`). */
  applyGeneratedQuestions: vi.fn(),
  takeNextTriage: vi.fn(),
  env: {
    FAQ_AI_ENABLED: true,
    FAQ_AI_SUGGEST_PER_MINUTE: 10,
    FAQ_AI_VALIDATE_PER_MINUTE: 10,
    FAQ_AI_REQUEST_TIMEOUT_SECONDS: 120,
    FAQ_AI_TRIAGE_PER_DAY: 300,
    FAQ_AI_TRIAGE_TIMEOUT_SECONDS: 600,
    FAQ_AI_TRIAGE_MAX_ATTEMPTS: 2,
    FAQ_AI_GENERATE_PER_DAY: 5,
    FAQ_AI_GENERATE_TIMEOUT_SECONDS: 900,
    FAQ_AI_EVALUATION_FULL_PER_DAY: 5,
    FAQ_AI_EVALUATION_TIMEOUT_SECONDS: 1800,
  },
}));

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => h.log(level, ...args)]),
    ),
}));
vi.mock("@/lib/queues.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKnowledgeRequestsQueue: () => ({ add: h.add }),
  knowledgeRequestsQueueReady: () => true,
  getKnowledgeBatchQueue: () => ({ add: h.batchAdd }),
  knowledgeBatchQueueReady: () => true,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  prepareGeneration: async () => {
    throw new Error("no generation is asked for in this file");
  },
  recordGenerationRequested: async () => undefined,
  applyGeneratedQuestions: (_tx: unknown, request: unknown, result: unknown) =>
    h.applyGeneratedQuestions(request, result),
}));
vi.mock("@/modules/faq/triage.js", () => ({
  takeNextTriage: (_tx: unknown, organizationId: string) => h.takeNextTriage(organizationId),
  applyTriageOutcome: async () => ({}),
}));
vi.mock("@/modules/orchestration/agent-profiles.js", () => {
  class AgentProfilesError extends Error {
    constructor(readonly issues: string[]) {
      super(`Invalid agent profiles: ${issues.join("; ")}`);
      this.name = "AgentProfilesError";
    }
  }
  return {
    AgentProfilesError,
    getAgentDispatchConfig: async (organizationId: string) => {
      h.events.push(`agent-config:${organizationId}`);
      if (h.agentConfigFails === "profiles") {
        // As the real one: the message names what is wrong with the profiles.
        throw new AgentProfilesError(["agents.reception.system_prompt: MARKER-round-5e1b"]);
      }
      if (h.agentConfigFails === "database") throw new Error("the database is not there");
      return h.agentConfig;
    },
    readAgentInstructions: async () => "",
  };
});
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = {
        requests: structuredClone([...h.requests]),
        runs: structuredClone([...h.runs]),
        results: structuredClone(h.results),
        questions: structuredClone([...h.questions]),
        state: structuredClone([...h.state]),
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.requests.clear();
        for (const [id, row] of before.requests) h.requests.set(id, row);
        h.runs.clear();
        for (const [id, row] of before.runs) h.runs.set(id, row);
        h.results.length = 0;
        h.results.push(...before.results);
        h.questions.clear();
        for (const [id, row] of before.questions) h.questions.set(id, row);
        h.state.clear();
        for (const [id, row] of before.state) h.state.set(id, row);
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failOnce(name: string): void {
  if (h.failing === name) {
    h.failing = null;
    throw new Error(`the database is not there (${name})`);
  }
}

vi.mock("@/modules/faq/repository.js", () => ({
  isFaqId: (value: unknown) => typeof value === "string" && UUID_SHAPE.test(value),
  lockFaqOrganization: async (_db: unknown, organizationId: string) => {
    failOnce("lockFaqOrganization");
    h.events.push("lock-organization");
    return h.organizations.has(organizationId);
  },
  readFaqOrganizationLocale: async (_db: unknown, organizationId: string) => {
    failOnce("readFaqOrganizationLocale");
    return h.organizations.has(organizationId)
      ? (h.organizations.get(organizationId) ?? null)
      : null;
  },
  countFaqAiRequestsInWindow: async () => {
    // A round counts rounds, never the requests of its kind.
    throw new Error("the requests of a kind are not counted for a round");
  },
  hasQueuedFaqAiRequest: async () => false,
  insertFaqAiRequest: async (
    _db: unknown,
    v: {
      id: string;
      organizationId: string;
      kind: FaqAiRequestRow["kind"];
      requestedBy: { type: FaqAiRequestRow["requested_by_type"]; id: string | null };
      itemId: string | null;
      versionId: string | null;
      unansweredId: string | null;
      timeoutSeconds: number;
    },
  ) => {
    failOnce("insertFaqAiRequest");
    h.events.push(`insert-request:${v.kind}`);
    const row: FaqAiRequestRow = {
      id: v.id,
      organization_id: v.organizationId,
      kind: v.kind,
      state: "queued",
      requested_by_type: v.requestedBy.type,
      requested_by_id: v.requestedBy.id,
      item_id: v.itemId,
      version_id: v.versionId,
      unanswered_id: v.unansweredId,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(h.dbNow.getTime() + v.timeoutSeconds * 1000),
      created_at: h.dbNow,
      finished_at: null,
    };
    h.requests.set(row.id, row);
    return { ...row };
  },
  findFaqAiRequest: async (_db: unknown, organizationId: string, requestId: string) => {
    const row = h.requests.get(requestId);
    return row && row.organization_id === organizationId ? { ...row } : null;
  },
  closeFaqAiRequest: async (
    _db: unknown,
    v: {
      organizationId: string;
      requestId: string;
      kind: string;
      state: "done" | "failed";
      result: unknown;
      errorCode: string | null;
      usage: {
        input_tokens: number;
        output_tokens: number;
        cost_usd_micros: number | null;
        model: string;
      } | null;
    },
  ) => {
    failOnce("closeFaqAiRequest");
    h.events.push(`close-request:${v.state}`);
    const row = h.requests.get(v.requestId);
    if (
      !row ||
      row.organization_id !== v.organizationId ||
      row.kind !== v.kind ||
      row.state !== "queued"
    ) {
      return null;
    }
    row.state = v.state;
    row.result_json = v.result ?? null;
    row.error_code = v.errorCode;
    row.input_tokens = v.usage?.input_tokens ?? null;
    row.output_tokens = v.usage?.output_tokens ?? null;
    row.cost_usd_micros = v.usage?.cost_usd_micros ?? null;
    row.model = v.usage?.model ?? null;
    row.finished_at = h.dbNow;
    return { ...row };
  },
  expireFaqAiRequests: async (_db: unknown, now: Date, limit: number) => {
    const due = [...h.requests.values()]
      .filter((row) => row.state === "queued" && row.deadline_at.getTime() < now.getTime())
      .slice(0, limit);
    for (const row of due) {
      row.state = "failed";
      row.error_code = "timeout";
      row.finished_at = now;
    }
    return due.map((row) => ({ id: row.id, organization_id: row.organization_id, kind: row.kind }));
  },
  listFaqTriageDueOrganizations: async () => [],
  listFaqActiveServices: async () => [],
  readFaqItem: async () => null,
  writeFaqVersionValidation: async () => false,
}));

vi.mock("@/modules/faq/evaluation.repository.js", () => {
  const resultsOf = (organizationId: string, runId: string) =>
    h.results.filter((row) => row.organization_id === organizationId && row.run_id === runId);
  const byAge = (a: FaqEvaluationQuestionRow, b: FaqEvaluationQuestionRow) =>
    a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1);
  /** A round as an answer shows it: with its request, and the content version of now. */
  const shown = (round: FaqEvaluationRoundRow): FaqEvaluationRunRow | null => {
    const request = h.requests.get(round.id);
    if (!request) return null;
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
      current_content_version: h.state.get(round.organization_id)?.content_version ?? 0,
    };
  };

  return {
    readFaqContentVersion: async (_db: unknown, organizationId: string) => {
      failOnce("readFaqContentVersion");
      h.events.push("read-content-version");
      return h.state.get(organizationId)?.content_version ?? 0;
    },
    countFaqEvaluationRunsInWindow: async (
      _db: unknown,
      organizationId: string,
      v: { mode: string; trigger: string; windowSeconds: number },
    ) => {
      failOnce("countFaqEvaluationRunsInWindow");
      h.events.push(`count-rounds:${v.mode}:${v.trigger}:${v.windowSeconds}`);
      const since = h.dbNow.getTime() - v.windowSeconds * 1000;
      const inside = [...h.runs.values()].filter(
        (row) =>
          row.organization_id === organizationId &&
          row.mode === v.mode &&
          row.trigger === v.trigger &&
          row.created_at.getTime() > since,
      );
      const oldest = inside.reduce<Date | null>(
        (min, row) => (min === null || row.created_at < min ? row.created_at : min),
        null,
      );
      return { count: inside.length, oldest, now: h.dbNow };
    },
    hasQueuedFaqEvaluationRun: async (_db: unknown, organizationId: string, mode: string) => {
      failOnce("hasQueuedFaqEvaluationRun");
      h.events.push(`queued-round:${mode}`);
      return [...h.runs.values()].some(
        (row) =>
          row.organization_id === organizationId &&
          row.mode === mode &&
          h.requests.get(row.id)?.state === "queued",
      );
    },
    listActiveFaqEvaluationQuestions: async (
      _db: unknown,
      organizationId: string,
      limit: number,
    ) => {
      failOnce("listActiveFaqEvaluationQuestions");
      h.events.push(`list-questions:${limit}`);
      return [...h.questions.values()]
        .filter((row) => row.organization_id === organizationId && row.active)
        .sort(byAge)
        .slice(0, limit)
        .map((row) => structuredClone(row));
    },
    insertFaqEvaluationRun: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        mode: FaqEvaluationRoundRow["mode"];
        trigger: FaqEvaluationRoundRow["trigger"];
        contentVersion: number;
        questionCount: number;
      },
    ) => {
      failOnce("insertFaqEvaluationRun");
      h.events.push("insert-run");
      // As the foreign key would: the round is its request.
      if (!h.requests.has(v.id)) throw new Error("violates foreign key constraint");
      const row: FaqEvaluationRoundRow = {
        id: v.id,
        organization_id: v.organizationId,
        mode: v.mode,
        trigger: v.trigger,
        content_version: v.contentVersion,
        question_count: v.questionCount,
        evaluated_count: null,
        passed_before: null,
        measured_before: null,
        passed_after: null,
        measured_after: null,
        worsened_count: null,
        profile: null,
        answer_model: null,
        judge_model: null,
        created_at: h.dbNow,
      };
      h.runs.set(row.id, row);
      return { ...row };
    },
    insertFaqEvaluationResults: async (
      _db: unknown,
      v: {
        organizationId: string;
        runId: string;
        rows: Array<{
          questionId: string;
          expect: "answer" | "handoff";
          passedBefore: boolean | null;
        }>;
      },
    ) => {
      failOnce("insertFaqEvaluationResults");
      // One statement, whatever the number of questions.
      h.events.push(`insert-results:${v.rows.length}`);
      for (const row of v.rows) {
        h.results.push({
          run_id: v.runId,
          question_id: row.questionId,
          organization_id: v.organizationId,
          expect: row.expect,
          passed_before: row.passedBefore,
          evaluated: null,
          outcome: null,
          handoff_cause: null,
          passed: null,
          judged: null,
          reason: null,
          answer: null,
          retrieved_item_ids: [],
          reference_retrieved: null,
          best_score: null,
        });
      }
    },
    readFaqEvaluationRound: async (_db: unknown, organizationId: string, runId: string) => {
      failOnce("readFaqEvaluationRound");
      h.events.push("read-round");
      const row = h.runs.get(runId);
      return row && row.organization_id === organizationId ? { ...row } : null;
    },
    fillFaqEvaluationResults: async (
      _db: unknown,
      v: { organizationId: string; runId: string; entries: readonly FaqEvaluationResultFill[] },
    ) => {
      failOnce("fillFaqEvaluationResults");
      h.events.push(`fill-results:${v.entries.length}`);
      const filled: string[] = [];
      for (const entry of v.entries) {
        const row = resultsOf(v.organizationId, v.runId).find(
          (candidate) => candidate.question_id.toLowerCase() === entry.question_id.toLowerCase(),
        );
        if (!row) continue;
        row.evaluated = entry.evaluated;
        row.outcome = entry.outcome;
        row.handoff_cause = entry.handoff_cause;
        row.passed = entry.passed;
        row.judged = entry.judged;
        row.reason = entry.reason;
        row.answer = entry.answer;
        row.retrieved_item_ids = [...entry.retrieved_item_ids];
        row.reference_retrieved = entry.reference_retrieved;
        row.best_score = entry.best_score;
        filled.push(row.question_id);
      }
      return filled;
    },
    listFaqEvaluationRoundRows: async (_db: unknown, organizationId: string, runId: string) => {
      failOnce("listFaqEvaluationRoundRows");
      h.events.push("list-round-rows");
      return resultsOf(organizationId, runId).map(
        (row): FaqRoundRow => ({
          passed_before: row.passed_before,
          evaluated: row.evaluated,
          passed: row.passed,
        }),
      );
    },
    setFaqEvaluationRunTotals: async (
      _db: unknown,
      v: {
        organizationId: string;
        runId: string;
        totals: Record<string, number>;
        profile: string | null;
        answerModel: string;
        judgeModel: string | null;
      },
    ) => {
      failOnce("setFaqEvaluationRunTotals");
      h.events.push("set-totals");
      const row = h.runs.get(v.runId);
      if (!row || row.organization_id !== v.organizationId) return false;
      Object.assign(row, v.totals, {
        profile: v.profile,
        answer_model: v.answerModel,
        judge_model: v.judgeModel,
      });
      return true;
    },
    keepFaqEvaluationLastResults: async (_db: unknown, organizationId: string, runId: string) => {
      failOnce("keepFaqEvaluationLastResults");
      h.events.push("keep-last-results");
      let written = 0;
      for (const row of resultsOf(organizationId, runId)) {
        const question = h.questions.get(row.question_id);
        if (!question || row.evaluated !== true || row.passed === null) continue;
        question.last_run_id = runId;
        question.last_passed = row.passed;
        question.last_outcome = row.outcome;
        question.last_evaluated_at = h.dbNow;
        written += 1;
      }
      return written;
    },
    setFaqEvaluationResultsVersion: async (
      _db: unknown,
      v: { organizationId: string; contentVersion: number; runId: string },
    ) => {
      failOnce("setFaqEvaluationResultsVersion");
      h.events.push("set-results-version");
      const current = h.state.get(v.organizationId);
      h.state.set(v.organizationId, {
        content_version: current?.content_version ?? 0,
        results_content_version: v.contentVersion,
        results_run_id: v.runId,
      });
    },
    keepFaqEvaluationCounts: async (
      _db: unknown,
      v: { organizationId: string; requestId: string; counts: unknown },
    ) => {
      failOnce("keepFaqEvaluationCounts");
      h.events.push("keep-counts");
      const request = h.requests.get(v.requestId);
      if (
        !request ||
        request.organization_id !== v.organizationId ||
        request.kind !== "evaluation" ||
        request.state !== "done"
      ) {
        return false;
      }
      request.result_json = v.counts;
      return true;
    },
    readFaqEvaluationRun: async (_db: unknown, organizationId: string, runId: string) => {
      if (!UUID_SHAPE.test(organizationId) || !UUID_SHAPE.test(runId)) return null;
      const row = h.runs.get(runId);
      return row && row.organization_id === organizationId ? shown(row) : null;
    },
    listFaqEvaluationRunsPage: async (
      _db: unknown,
      organizationId: string,
      filters: { mode?: string },
      page: { limit: number; offset: number },
    ) => {
      h.events.push(`list-runs:${JSON.stringify(filters)}:${page.limit}:${page.offset}`);
      const matching = [...h.runs.values()]
        .filter((row) => row.organization_id === organizationId)
        .filter((row) => filters.mode === undefined || row.mode === filters.mode)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1));
      return {
        rows: matching
          .slice(page.offset, page.offset + page.limit)
          .map(shown)
          .filter((row): row is FaqEvaluationRunRow => row !== null),
        total: matching.length,
      };
    },
    listFaqEvaluationRunResults: async (
      _db: unknown,
      organizationId: string,
      runId: string,
      opts: { changedOnly: boolean },
    ) => {
      h.events.push(`list-results:${opts.changedOnly ? "changed" : "all"}`);
      const rows: FaqEvaluationResultRow[] = [];
      for (const row of resultsOf(organizationId, runId)) {
        const question = h.questions.get(row.question_id);
        if (!question) continue;
        if (opts.changedOnly && !(row.evaluated === true && row.passed !== row.passed_before)) {
          continue;
        }
        const { run_id: _run, organization_id: _organization, ...own } = row;
        rows.push({
          ...own,
          question: {
            text: question.text,
            expectation: question.expectation,
            item_id: question.item_id,
            active: question.active,
          },
        });
      }
      return rows.sort((a, b) =>
        byAge(h.questions.get(a.question_id)!, h.questions.get(b.question_id)!),
      );
    },
  };
});

import {
  applyAiResult,
  closeOverdueAiRequests,
  FAQ_AI_EVALUATION_WINDOW_SECONDS,
  getAiRequest,
  readAiResult,
  requestEvaluationRun,
  startGeneratorRound,
} from "@/modules/faq/ai-requests.js";
import {
  buildEvaluatePayload,
  getEvaluationRun,
  listEvaluationRuns,
} from "@/modules/faq/evaluation-runs.js";
import { __resetIndexEnqueueForTests } from "@/modules/faq/request-queue.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e7000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099e7999";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e7001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099e7002";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099e7003";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099e7004";
const UNKNOWN_ID = "01890a5d-ac96-774b-bcce-b302099e7005";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-round-5e1b";
const ITEM_QUESTION = `What are your opening hours? ${MARKER}`;
const ITEM_ANSWER = `We open at nine, from Monday to Saturday. ${MARKER}`;
const EXPECTED = `No, we are closed on Sundays. ${MARKER}`;
const PROMPT = `You are the assistant of an example clinic. ${MARKER}`;
const AI_ANSWER = `We open at nine. ${MARKER}`;
const JUDGE_SENTENCE = `The answer agrees with the reference. ${MARKER}`;

const DB_NOW = new Date("2026-03-01T12:00:00.000Z");
const CREATED = new Date("2026-02-01T08:00:00.000Z");
const CHANGED = new Date("2026-02-02T09:30:00.000Z");
const MEASURED = new Date("2026-02-20T09:00:00.000Z");

const USER: AuditAuthor = { kind: "user", userId: USER_ID };
const AGENT_CONFIG = { default_model: "example/answer-model", system_prompt: PROMPT };

function callerOf(
  role: "viewer" | "operator" | "admin" = "admin",
  author: AuditAuthor = USER,
  reason: string | null = null,
): FaqCaller {
  return {
    author,
    reason,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

let seq = 0;
/** An id that sorts after every one made before it. */
const nextId = () => `01890a5d-ac96-774b-bcce-${String(++seq).padStart(12, "0")}`;

/** A question planted in the store, in use, held against a published item unless said otherwise. */
function seedQuestion(over: Partial<FaqEvaluationQuestionRow> = {}): FaqEvaluationQuestionRow {
  const id = over.id ?? nextId();
  const text = over.text ?? `Question ${id.slice(-4)}? ${MARKER}`;
  const row: FaqEvaluationQuestionRow = {
    id,
    organization_id: ORG,
    text,
    text_key: text.toLowerCase(),
    expectation: "item",
    item_id: ITEM,
    expected_text: null,
    origin: "manual",
    active: true,
    last_run_id: null,
    last_passed: null,
    last_outcome: null,
    last_evaluated_at: null,
    created_by_type: "user",
    created_by_id: USER_ID,
    // Each a second after the one before: the questions' own order.
    created_at: new Date(CREATED.getTime() + seq * 1000),
    updated_at: CHANGED,
    item: {
      question: ITEM_QUESTION,
      archived: false,
      published: { answer: ITEM_ANSWER, sensitive: false },
    },
    ...over,
  };
  h.questions.set(row.id, row);
  return structuredClone(row);
}

/** A question that expects a handoff: no item, no text. */
const seedOffBase = (over: Partial<FaqEvaluationQuestionRow> = {}) =>
  seedQuestion({ expectation: "handoff", item_id: null, item: null, ...over });

/** A request of a round and its round, planted in the store as an earlier opening left them. */
function seedRound(
  over: Partial<FaqEvaluationRoundRow> & {
    request?: Partial<FaqAiRequestRow>;
    questions?: ReadonlyArray<{
      id: string;
      expect?: "answer" | "handoff";
      before?: boolean | null;
    }>;
  } = {},
): FaqEvaluationRoundRow {
  const { request, questions, ...round } = over;
  const id = round.id ?? nextId();
  const organizationId = round.organization_id ?? ORG;
  const createdAt = round.created_at ?? DB_NOW;
  h.requests.set(id, {
    id,
    organization_id: organizationId,
    kind: "evaluation",
    state: "queued",
    requested_by_type: "user",
    requested_by_id: USER_ID,
    item_id: null,
    version_id: null,
    unanswered_id: null,
    result_json: null,
    error_code: null,
    input_tokens: null,
    output_tokens: null,
    cost_usd_micros: null,
    model: null,
    deadline_at: new Date(createdAt.getTime() + 1_800_000),
    created_at: createdAt,
    finished_at: null,
    ...request,
  });
  const row: FaqEvaluationRoundRow = {
    id,
    organization_id: organizationId,
    mode: "full",
    trigger: "requested",
    content_version: 0,
    question_count: questions?.length ?? 0,
    evaluated_count: null,
    passed_before: null,
    measured_before: null,
    passed_after: null,
    measured_after: null,
    worsened_count: null,
    profile: null,
    answer_model: null,
    judge_model: null,
    created_at: createdAt,
    ...round,
  };
  h.runs.set(id, row);
  for (const question of questions ?? []) {
    h.results.push({
      run_id: id,
      question_id: question.id,
      organization_id: organizationId,
      expect: question.expect ?? "answer",
      passed_before: question.before ?? null,
      evaluated: null,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: null,
      reason: null,
      answer: null,
      retrieved_item_ids: [],
      reference_retrieved: null,
      best_score: null,
    });
  }
  return { ...row };
}

/** A round that ended, as its request says. */
const endedRound = (state: "done" | "failed", over: Parameters<typeof seedRound>[0] = {}) =>
  seedRound({
    ...over,
    request: {
      state,
      result_json:
        state === "done"
          ? { questions: 0, evaluated: 0, passed: 0, measured: 0, worsened: 0 }
          : null,
      error_code: state === "failed" ? "timeout" : null,
      finished_at: DB_NOW,
      ...over.request,
    },
  });

const storedRequest = (id: string) => h.requests.get(id)!;
const storedRun = (id: string) => h.runs.get(id)!;
const storedQuestion = (id: string) => h.questions.get(id)!;
const rowsOf = (runId: string) => h.results.filter((row) => row.run_id === runId);
const rowOf = (runId: string, questionId: string) =>
  h.results.find((row) => row.run_id === runId && row.question_id === questionId)!;

/** The jobs put on the batch queue: name, data and options. */
function batchJobs(): Array<{
  name: string;
  data: KnowledgeRequest;
  opts: Record<string, unknown>;
}> {
  return h.batchAdd.mock.calls.map(([name, data, opts]) => ({
    name: name as string,
    data: data as KnowledgeRequest,
    opts: opts as Record<string, unknown>,
  }));
}

/** Everything the logger received, errors included, as one text. */
function everythingLogged(): string {
  const seen = new Set<unknown>();
  const text = (value: unknown): string => {
    if (value instanceof Error) {
      if (seen.has(value)) return "";
      seen.add(value);
      return [value.name, value.message, value.stack ?? "", text(value.cause)].join("\n");
    }
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "";
      seen.add(value);
      return Object.entries(value)
        .map(([key, item]) => `${key}=${text(item)}`)
        .join("\n");
    }
    return String(value);
  };
  return h.log.mock.calls.map((call) => call.map(text).join("\n")).join("\n");
}

/** The lines the logger received, as level, fields and message. */
const logged = () =>
  h.log.mock.calls.map(
    ([level, fields, message]) => [level, fields, message] as [string, unknown, string],
  );

interface Refusal {
  name?: string;
  code?: string;
  httpStatus?: number;
  details?: Record<string, unknown>;
  message?: string;
  stack?: string;
}

async function rejection(promise: Promise<unknown>): Promise<Refusal> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as Refusal,
  );
}

const usage = {
  input_tokens: 42_000,
  output_tokens: 3100,
  cost_usd_micros: 18_500,
  model: "example/answer-model",
};

/** What the harness says of a question it answered and a model judged. */
function answered(questionId: string, passed = true, over: Record<string, unknown> = {}) {
  return {
    question_id: questionId,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed,
    judged: true,
    reason: JUDGE_SENTENCE,
    answer: AI_ANSWER,
    retrieved_item_ids: [ITEM],
    reference_retrieved: true,
    best_score: 0.91,
    ...over,
  };
}

/** What it says of a question it handed to a person. */
function handedOver(questionId: string, passed = true, over: Record<string, unknown> = {}) {
  return {
    question_id: questionId,
    evaluated: true,
    outcome: "handoff",
    handoff_cause: "no_match",
    passed,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: null,
    ...over,
  };
}

/** What it says of a question a review round left as it was. */
function leftAlone(questionId: string) {
  return {
    question_id: questionId,
    evaluated: false,
    outcome: null,
    handoff_cause: null,
    passed: null,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: null,
  };
}

function evaluateResult(results: unknown[], over: Record<string, unknown> = {}) {
  return {
    profile: "reception",
    answer_model: "example/answer-model",
    judge_model: "example/judge-model",
    results,
    ...over,
  };
}

function done(
  requestId: string,
  result: Record<string, unknown>,
  over: Record<string, unknown> = {},
): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.evaluate",
    status: "done",
    result,
    ...over,
  } as KnowledgeResult;
}

function failed(requestId: string, code: string): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.evaluate",
    status: "failed",
    error: { code, message: `The round failed. ${MARKER}` },
  } as KnowledgeResult;
}

/** Everything a round could have written besides closing its request. */
function writtenByARound() {
  return {
    runs: structuredClone([...h.runs.values()]),
    results: structuredClone(h.results),
    questions: structuredClone([...h.questions.values()]),
    state: structuredClone([...h.state]),
  };
}

beforeEach(() => {
  seq = 0;
  h.requests.clear();
  h.runs.clear();
  h.results.length = 0;
  h.questions.clear();
  h.state.clear();
  h.organizations.clear();
  h.organizations.set(ORG, "pt-BR");
  h.organizations.set(OTHER_ORG, "en-GB");
  h.agentConfig = AGENT_CONFIG;
  h.agentConfigFails = null;
  h.events.length = 0;
  h.failing = null;
  h.dbNow = DB_NOW;
  h.log.mockReset();
  h.add.mockReset();
  h.batchAdd.mockReset();
  h.batchAdd.mockImplementation(async (name: string) => {
    h.events.push(`add-batch:${name}`);
    return { id: "job" };
  });
  h.applyGeneratedQuestions.mockReset();
  h.takeNextTriage.mockReset();
  h.takeNextTriage.mockResolvedValue(null);
  h.env.FAQ_AI_ENABLED = true;
  h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 5;
  h.env.FAQ_AI_EVALUATION_TIMEOUT_SECONDS = 1800;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- What a round carries -----

describe("buildEvaluatePayload", () => {
  const asked = (over: Record<string, unknown> = {}) => ({
    question_id: nextId(),
    text: "Are you open on Sundays?",
    expect: "answer" as const,
    reference: ITEM_ANSWER,
    item_id: ITEM,
    passed_before: null,
    ...over,
  });

  it("a full round: the mode, the language, the agent configuration and the questions as the contract takes them", () => {
    const first = asked({ passed_before: true });
    const second = asked({ expect: "handoff", reference: null, item_id: null });
    const { payload, sent } = buildEvaluatePayload({
      mode: "full",
      locale: "en-GB",
      agentConfig: AGENT_CONFIG,
      questions: [first, second],
    });

    expect(payload).toEqual({
      mode: "full",
      locale: "en-GB",
      agent_config: AGENT_CONFIG,
      questions: [
        {
          question_id: first.question_id,
          text: "Are you open on Sundays?",
          expect: "answer",
          reference: ITEM_ANSWER,
          item_id: ITEM,
        },
        {
          question_id: second.question_id,
          text: "Are you open on Sundays?",
          expect: "handoff",
          reference: null,
          item_id: null,
        },
      ],
    });
    // What the question was before is the backend's to keep: the job does not carry it.
    expect(JSON.stringify(payload)).not.toContain("passed_before");
    expect(sent).toEqual([first, second]);
  });

  it("without a usable language, the fallback", () => {
    for (const locale of [null, "", "x"]) {
      expect(
        buildEvaluatePayload({
          mode: "full",
          locale,
          agentConfig: AGENT_CONFIG,
          questions: [asked()],
        }).payload.locale,
      ).toBe("pt-BR");
    }
  });

  it("a question the contract does not take is left out, not sent wrong", () => {
    const good = asked();
    const { payload, sent } = buildEvaluatePayload({
      mode: "full",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: [
        asked({ text: "q".repeat(501) }),
        asked({ text: "" }),
        // An answer is expected, and there is nothing to judge it against.
        asked({ reference: null }),
        asked({ reference: "" }),
        // A handoff is expected, and it came with a reference.
        asked({ expect: "handoff" }),
        asked({ question_id: "abc" }),
        asked({ item_id: "abc" }),
        good,
      ],
    });
    expect(sent).toEqual([good]);
    expect(payload.questions.map((question) => question.question_id)).toEqual([good.question_id]);
  });

  it("a question that comes twice is sent once, whatever the case of its id", () => {
    const first = asked();
    const { sent } = buildEvaluatePayload({
      mode: "full",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: [first, { ...first }, { ...first, question_id: first.question_id.toUpperCase() }],
    });
    expect(sent).toEqual([first]);
  });

  it("carries at most what one request takes", () => {
    const many = Array.from({ length: KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS + 5 }, () => asked());
    const { payload, sent } = buildEvaluatePayload({
      mode: "full",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: many,
    });
    expect(payload.questions).toHaveLength(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS);
    expect(sent).toEqual(many.slice(0, KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS));
  });

  it("a review round is not built without its changes", () => {
    // What a review round carries is in test/unit/faq-evaluation-review.test.ts.
    expect(() =>
      buildEvaluatePayload({
        mode: "review",
        locale: "pt-BR",
        agentConfig: AGENT_CONFIG,
        questions: [asked()],
      }),
    ).toThrow(expect.objectContaining({ code: "INTERNAL" }));
  });
});

// ----- Asking for a full round -----

describe("requestEvaluationRun", () => {
  it("opens the request, the round and a row per question, and puts its job on the batch queue after the commit", async () => {
    h.state.set(ORG, { content_version: 3, results_content_version: null, results_run_id: null });
    const onItem = seedQuestion({
      last_run_id: UNKNOWN_ID,
      last_passed: false,
      last_outcome: "handoff",
      last_evaluated_at: MEASURED,
    });
    const offBase = seedOffBase();

    const run = await requestEvaluationRun(ORG, callerOf());

    // The request: of the kind of a round, by who asked, about no item and no version.
    expect(h.requests.size).toBe(1);
    const request = storedRequest(run.id);
    expect(request).toEqual({
      id: run.id,
      organization_id: ORG,
      kind: "evaluation",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      // Thirty minutes to answer, by default.
      deadline_at: new Date(DB_NOW.getTime() + 1_800_000),
      created_at: DB_NOW,
      finished_at: null,
    });
    expect(run.id).toMatch(UUID_V7);

    // The round: the same id, what made it run, the content version and the questions sent.
    expect(h.runs.size).toBe(1);
    expect(storedRun(run.id)).toEqual({
      id: run.id,
      organization_id: ORG,
      mode: "full",
      trigger: "requested",
      content_version: 3,
      question_count: 2,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
      profile: null,
      answer_model: null,
      judge_model: null,
      created_at: DB_NOW,
    });

    // One row per question: what is expected of it and its last result; the rest waits.
    const empty = {
      evaluated: null,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: null,
      reason: null,
      answer: null,
      retrieved_item_ids: [],
      reference_retrieved: null,
      best_score: null,
    };
    expect(rowsOf(run.id)).toEqual([
      {
        run_id: run.id,
        question_id: onItem.id,
        organization_id: ORG,
        expect: "answer",
        passed_before: false,
        ...empty,
      },
      {
        run_id: run.id,
        question_id: offBase.id,
        organization_id: ORG,
        expect: "handoff",
        passed_before: null,
        ...empty,
      },
    ]);

    // The job: on the batch queue, the request id as its id, tried once.
    const [job] = batchJobs();
    expect(batchJobs()).toHaveLength(1);
    expect(job!.name).toBe("ai.evaluate");
    expect(job!.data).toEqual({
      request_id: run.id,
      organization_id: ORG,
      kind: "ai.evaluate",
      payload: {
        mode: "full",
        locale: "pt-BR",
        agent_config: AGENT_CONFIG,
        questions: [
          {
            question_id: onItem.id,
            text: onItem.text,
            expect: "answer",
            reference: ITEM_ANSWER,
            item_id: ITEM,
          },
          {
            question_id: offBase.id,
            text: offBase.text,
            expect: "handoff",
            reference: null,
            item_id: null,
          },
        ],
      },
    });
    expect(knowledgeRequestSchema.safeParse(job!.data).success).toBe(true);
    expect(job!.opts).toEqual({
      jobId: run.id,
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    // Never on the queue of the short requests.
    expect(h.add).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();

    // The answer: the round as it stands, on its way.
    expect(run).toEqual({
      ...storedRun(run.id),
      state: "queued",
      error_code: null,
      requested_by_type: "user",
      requested_by_id: USER_ID,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(DB_NOW.getTime() + 1_800_000),
      finished_at: null,
      current_content_version: 3,
    });
  });

  it("does it in this order: the agent configuration before the transaction, the content version before any content, the job after the commit", async () => {
    seedQuestion();

    await requestEvaluationRun(ORG, callerOf());

    expect(h.events).toEqual([
      // With a connection of its own: never while the organization's lock is held.
      `agent-config:${ORG}`,
      "begin",
      "lock-organization",
      `count-rounds:full:requested:${FAQ_AI_EVALUATION_WINDOW_SECONDS}`,
      "queued-round:full",
      "read-content-version",
      `list-questions:${KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS}`,
      "insert-request:evaluation",
      "insert-run",
      // Every row in one statement.
      "insert-results:1",
      "commit",
      "add-batch:ai.evaluate",
    ]);
    expect(FAQ_AI_EVALUATION_WINDOW_SECONDS).toBe(86_400);
  });

  it("a content version that moves while the round is opened makes the round older, never newer", async () => {
    h.state.set(ORG, { content_version: 6, results_content_version: null, results_run_id: null });
    seedQuestion();
    // An archiving lands between the two reads: it does not take the organization's lock.
    const version = h.state.get(ORG)!;
    const listing = vi.spyOn(h.events, "push");
    listing.mockImplementation(function (this: string[], ...items: string[]) {
      if (items[0]?.startsWith("list-questions")) version.content_version = 7;
      return Array.prototype.push.apply(this, items);
    });

    const run = await requestEvaluationRun(ORG, callerOf());

    listing.mockRestore();
    expect(run.content_version).toBe(6);
    expect(storedRun(run.id).content_version).toBe(6);
  });

  it("a round over an organization that never published anything is of content version 0", async () => {
    seedOffBase();
    const run = await requestEvaluationRun(ORG, callerOf());
    expect(run).toMatchObject({ content_version: 0, current_content_version: 0 });
    expect(h.state.size).toBe(0);
  });

  describe("what the job carries", () => {
    it("the questions in use, the oldest first, each with what a round over what is published expects of it", async () => {
      const archived = seedQuestion({
        item: {
          question: ITEM_QUESTION,
          archived: true,
          published: { answer: ITEM_ANSWER, sensitive: false },
        },
      });
      const unpublished = seedQuestion({
        item_id: OTHER_ITEM,
        item: { question: ITEM_QUESTION, archived: false, published: null },
      });
      const sensitive = seedQuestion({
        item: {
          question: ITEM_QUESTION,
          archived: false,
          published: { answer: ITEM_ANSWER, sensitive: true },
        },
      });
      const unanswered = seedQuestion({
        item: {
          question: ITEM_QUESTION,
          archived: false,
          published: { answer: null, sensitive: false },
        },
      });
      const text = seedQuestion({ expectation: "text", expected_text: EXPECTED });
      const textAlone = seedQuestion({
        expectation: "text",
        expected_text: EXPECTED,
        item_id: null,
        item: null,
      });
      const offBase = seedOffBase();
      const onItem = seedQuestion();
      seedQuestion({ active: false });
      seedQuestion({ organization_id: OTHER_ORG });

      const run = await requestEvaluationRun(ORG, callerOf());

      const payload = batchJobs()[0]!.data.payload as { questions: unknown[] };
      expect(payload.questions).toEqual([
        // A handoff is expected of each of these four, and the item is still named.
        {
          question_id: archived.id,
          text: archived.text,
          expect: "handoff",
          reference: null,
          item_id: ITEM,
        },
        {
          question_id: unpublished.id,
          text: unpublished.text,
          expect: "handoff",
          reference: null,
          item_id: OTHER_ITEM,
        },
        {
          question_id: sensitive.id,
          text: sensitive.text,
          expect: "handoff",
          reference: null,
          item_id: ITEM,
        },
        {
          question_id: unanswered.id,
          text: unanswered.text,
          expect: "handoff",
          reference: null,
          item_id: ITEM,
        },
        // Held against a text: that text, with the item it is about when there is one.
        {
          question_id: text.id,
          text: text.text,
          expect: "answer",
          reference: EXPECTED,
          item_id: ITEM,
        },
        {
          question_id: textAlone.id,
          text: textAlone.text,
          expect: "answer",
          reference: EXPECTED,
          item_id: null,
        },
        {
          question_id: offBase.id,
          text: offBase.text,
          expect: "handoff",
          reference: null,
          item_id: null,
        },
        // Held against a published item: its answer.
        {
          question_id: onItem.id,
          text: onItem.text,
          expect: "answer",
          reference: ITEM_ANSWER,
          item_id: ITEM,
        },
      ]);
      expect(run.question_count).toBe(8);
      expect(rowsOf(run.id).map((row) => row.expect)).toEqual([
        "handoff",
        "handoff",
        "handoff",
        "handoff",
        "answer",
        "answer",
        "handoff",
        "answer",
      ]);
    });

    it("the agent configuration exactly as a dispatch sends it, profiles and routing included", async () => {
      const config = {
        default_model: "example/answer-model",
        system_prompt: PROMPT,
        agents: {
          reception: {
            system_prompt: `Greet the customer. ${MARKER}`,
            tools: ["knowledge_search"],
          },
        },
        routing: { default: "reception" },
      };
      h.agentConfig = config;
      seedQuestion();

      await requestEvaluationRun(ORG, callerOf());

      const payload = batchJobs()[0]!.data.payload as { agent_config: unknown };
      expect(payload.agent_config).toEqual(config);
    });

    it("the organization's language, or the fallback when it has no usable one", async () => {
      seedQuestion();
      h.organizations.set(ORG, "en-GB");
      await requestEvaluationRun(ORG, callerOf());
      expect((batchJobs()[0]!.data.payload as { locale: string }).locale).toBe("en-GB");

      h.organizations.set(OTHER_ORG, "x");
      seedQuestion({ organization_id: OTHER_ORG });
      await requestEvaluationRun(OTHER_ORG, callerOf());
      expect((batchJobs()[1]!.data.payload as { locale: string }).locale).toBe("pt-BR");
    });

    it("a reference longer than the contract takes is cut to it", async () => {
      const long = `${"a".repeat(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH)} and more`;
      seedQuestion({
        item: {
          question: ITEM_QUESTION,
          archived: false,
          published: { answer: long, sensitive: false },
        },
      });

      await requestEvaluationRun(ORG, callerOf());

      const [question] = (
        batchJobs()[0]!.data.payload as { questions: Array<{ reference: string }> }
      ).questions;
      expect(question!.reference).toBe("a".repeat(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH));
      expect(knowledgeRequestSchema.safeParse(batchJobs()[0]!.data).success).toBe(true);
    });

    it("a question the contract does not take is left out of the job, of the count and of the rows", async () => {
      const good = seedQuestion();
      seedQuestion({ text: `${"q".repeat(501)}` });

      const run = await requestEvaluationRun(ORG, callerOf());

      const payload = batchJobs()[0]!.data.payload as { questions: Array<{ question_id: string }> };
      expect(payload.questions.map((question) => question.question_id)).toEqual([good.id]);
      expect(run.question_count).toBe(1);
      expect(rowsOf(run.id).map((row) => row.question_id)).toEqual([good.id]);
    });
  });

  it("records who asked: a staff account, with no reason and no audit event", async () => {
    seedQuestion();
    const run = await requestEvaluationRun(
      ORG,
      callerOf("admin", { kind: "staff", staffId: STAFF_ID, role: "bevox_support" }),
    );
    expect(run).toMatchObject({ requested_by_type: "staff", requested_by_id: STAFF_ID });
    expect(storedRequest(run.id)).toMatchObject({
      requested_by_type: "staff",
      requested_by_id: STAFF_ID,
    });
  });

  it("the deadline is the round's own, not the one of a short request", async () => {
    h.env.FAQ_AI_EVALUATION_TIMEOUT_SECONDS = 600;
    h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 45;
    seedQuestion();
    const run = await requestEvaluationRun(ORG, callerOf());
    expect(run.deadline_at).toEqual(new Date(DB_NOW.getTime() + 600_000));
  });

  it("stores no text: the questions, the references and the prompt go to the job and nowhere else", async () => {
    seedQuestion();
    seedQuestion({ expectation: "text", expected_text: EXPECTED });

    await requestEvaluationRun(ORG, callerOf());

    expect(JSON.stringify(batchJobs()[0]!.data)).toContain(MARKER);
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(JSON.stringify([...h.runs.values()])).not.toContain(MARKER);
    expect(JSON.stringify(h.results)).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a round is not read as a request: its id answers as a request that does not exist", async () => {
    seedQuestion();
    const run = await requestEvaluationRun(ORG, callerOf());
    const asRound = await rejection(getAiRequest(ORG, run.id, callerOf()));
    const unknown = await rejection(getAiRequest(ORG, UNKNOWN_ID, callerOf()));
    expect(asRound).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(asRound.code).toBe(unknown.code);
    expect(asRound.httpStatus).toBe(unknown.httpStatus);
  });

  describe("the refusals", () => {
    /** Nothing of a round was written, queued or logged. */
    const nothingWritten = () => {
      expect(h.requests.size).toBe(0);
      expect(h.runs.size).toBe(0);
      expect(h.results).toEqual([]);
      expect(h.batchAdd).not.toHaveBeenCalled();
    };

    it("needs whoever manages the evaluation: an operator is refused before anything is read", async () => {
      seedQuestion();
      const err = await rejection(requestEvaluationRun(ORG, callerOf("operator")));
      expect(err).toMatchObject({
        code: "FORBIDDEN",
        httpStatus: 403,
        details: { required_role: "admin" },
      });
      expect(h.events).toEqual([]);
      nothingWritten();
    });

    it("with the requests turned off: 503 FAQ_AI_DISABLED, and nothing is read or written", async () => {
      h.env.FAQ_AI_ENABLED = false;
      seedQuestion();
      const err = await rejection(requestEvaluationRun(ORG, callerOf()));
      expect(err).toMatchObject({ code: "FAQ_AI_DISABLED", httpStatus: 503 });
      // Not even the agent configuration, which that read may create.
      expect(h.events).toEqual([]);
      nothingWritten();
    });

    it("an organization that does not exist is not found, and no configuration is read for it", async () => {
      const err = await rejection(requestEvaluationRun(UNKNOWN_ID, callerOf()));
      expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      expect(h.events).toEqual([]);
      nothingWritten();
    });

    describe("the day's limit", () => {
      it("refuses past it with 429 and when to try again, and writes no row", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 2;
        endedRound("done", { created_at: new Date(DB_NOW.getTime() - 80_000_000) });
        endedRound("failed", { created_at: new Date(DB_NOW.getTime() - 3_600_000) });
        seedQuestion();

        const err = await rejection(requestEvaluationRun(ORG, callerOf()));

        expect(err).toMatchObject({
          code: "RATE_LIMITED",
          httpStatus: 429,
          // The oldest one leaves the 24 hours in 6 400 seconds.
          details: { retry_after_seconds: 6400, scope: "faq-ai-evaluation" },
        });
        expect(h.requests.size).toBe(2);
        expect(h.runs.size).toBe(2);
        expect(h.batchAdd).not.toHaveBeenCalled();
        // Judged before anything of the round is read.
        expect(h.events).toEqual([
          `agent-config:${ORG}`,
          "begin",
          "lock-organization",
          `count-rounds:full:requested:${FAQ_AI_EVALUATION_WINDOW_SECONDS}`,
          "commit",
        ]);
      });

      it("counts the rounds a person asked for, whatever became of them: done, failed, never queued", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 3;
        endedRound("done");
        endedRound("failed");
        endedRound("failed", { request: { error_code: "not_queued" } });
        seedQuestion();
        expect((await rejection(requestEvaluationRun(ORG, callerOf()))).code).toBe("RATE_LIMITED");
      });

      it("a round the system started, a review round, one older than a day and another organization's do not count", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 1;
        endedRound("done", { trigger: "generator" });
        endedRound("done", { mode: "review", trigger: "submit" });
        endedRound("done", { created_at: new Date(DB_NOW.getTime() - 86_400_000) });
        endedRound("done", { organization_id: OTHER_ORG });
        seedQuestion();

        await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
          state: "queued",
        });
      });

      it("a refusal does not count: the next one that can run goes through", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 1;
        // Nothing to ask yet.
        expect((await rejection(requestEvaluationRun(ORG, callerOf()))).details).toMatchObject({
          reason: "no_questions",
        });
        seedQuestion();
        await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
          state: "queued",
        });
        // And that one counted.
        expect((await rejection(requestEvaluationRun(ORG, callerOf()))).code).toBe("RATE_LIMITED");
      });
    });

    describe("one full round at a time", () => {
      it("asked while a full round is queued: 409 FAQ_INVALID_STATE, evaluation_running, and no row", async () => {
        const running = seedRound();
        seedQuestion();

        const err = await rejection(requestEvaluationRun(ORG, callerOf()));

        expect(err).toMatchObject({
          code: "FAQ_INVALID_STATE",
          httpStatus: 409,
          details: { action: "evaluate", reason: "evaluation_running" },
        });
        expect([...h.requests.keys()]).toEqual([running.id]);
        expect([...h.runs.keys()]).toEqual([running.id]);
        expect(h.batchAdd).not.toHaveBeenCalled();
        // Before the content version, and before any question is read.
        expect(h.events).not.toContain("read-content-version");
        expect(h.events.some((event) => event.startsWith("list-questions"))).toBe(false);
      });

      it("whatever made the queued one run", async () => {
        seedRound({ trigger: "generator", request: { requested_by_type: "system" } });
        seedQuestion();
        expect((await rejection(requestEvaluationRun(ORG, callerOf()))).details).toMatchObject({
          reason: "evaluation_running",
        });
      });

      it("a queued review round does not hold a full one back: the mode is what tells them apart", async () => {
        seedRound({ mode: "review", trigger: "submit" });
        seedQuestion();
        await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
          mode: "full",
          state: "queued",
        });
      });

      it("a full round that ended, and another organization's, do not hold it back", async () => {
        endedRound("done");
        endedRound("failed");
        seedRound({ organization_id: OTHER_ORG });
        seedQuestion();
        await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
          state: "queued",
        });
      });

      it("two asked one after the other: the second finds the first on its way", async () => {
        seedQuestion();
        const first = await requestEvaluationRun(ORG, callerOf());
        const second = await rejection(requestEvaluationRun(ORG, callerOf()));
        expect(first.state).toBe("queued");
        expect(second.details).toMatchObject({ reason: "evaluation_running" });
        expect(h.runs.size).toBe(1);
        expect(batchJobs()).toHaveLength(1);
      });
    });

    it("with no question in use: 409 FAQ_INVALID_STATE, no_questions, and no row", async () => {
      seedQuestion({ active: false });
      seedQuestion({ organization_id: OTHER_ORG });

      const err = await rejection(requestEvaluationRun(ORG, callerOf()));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: { action: "evaluate", reason: "no_questions" },
      });
      nothingWritten();
    });

    it("when no question fits the contract there is nothing to ask either", async () => {
      seedQuestion({ text: "q".repeat(501) });
      expect((await rejection(requestEvaluationRun(ORG, callerOf()))).details).toMatchObject({
        reason: "no_questions",
      });
      nothingWritten();
    });

    it("with agent profiles that are not valid: 409 FAQ_INVALID_STATE, agent_config_invalid, and nothing of the profiles", async () => {
      h.agentConfigFails = "profiles";
      seedQuestion();

      const err = await rejection(requestEvaluationRun(ORG, callerOf()));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: { action: "evaluate", reason: "agent_config_invalid" },
      });
      expect(Object.keys(err.details!)).toEqual(["action", "reason"]);
      // What is wrong with the profiles stays where it was read.
      expect(`${err.message} ${JSON.stringify(err.details)} ${err.stack}`).not.toContain(MARKER);
      expect(`${err.message}`).not.toContain("reception");
      expect(everythingLogged()).not.toContain(MARKER);
      nothingWritten();
    });

    it("judges them in this order: the limit, the round on its way, the questions, the agent configuration", async () => {
      h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 1;
      h.agentConfigFails = "profiles";
      const reasonOf = async () => {
        const err = await rejection(requestEvaluationRun(ORG, callerOf()));
        return err.code === "RATE_LIMITED" ? "limit" : err.details!["reason"];
      };

      // Everything is wrong at once: at the limit, one on its way, no question, bad profiles.
      const queued = seedRound();
      expect(await reasonOf()).toBe("limit");

      // The limit lifted: the one on its way was asked for by the system, and does not count.
      storedRun(queued.id).trigger = "generator";
      expect(await reasonOf()).toBe("evaluation_running");

      // It ended.
      storedRequest(queued.id).state = "failed";
      storedRequest(queued.id).error_code = "timeout";
      expect(await reasonOf()).toBe("no_questions");

      seedQuestion();
      expect(await reasonOf()).toBe("agent_config_invalid");

      h.agentConfigFails = null;
      await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
        state: "queued",
      });
    });

    it("when the agent configuration cannot be read at all the error is thrown, and nothing is opened", async () => {
      h.agentConfigFails = "database";
      seedQuestion();
      await expect(requestEvaluationRun(ORG, callerOf())).rejects.toThrow(
        "the database is not there",
      );
      expect(h.events).toEqual([`agent-config:${ORG}`]);
      nothingWritten();
    });

    describe("a batch queue that is down", () => {
      it("answers 502 naming the batch queue, and the request is failed with not_queued", async () => {
        const question = seedQuestion();
        h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${ITEM_ANSWER}`));

        const err = await rejection(requestEvaluationRun(ORG, callerOf()));

        expect(h.requests.size).toBe(1);
        const [request] = [...h.requests.values()];
        expect(err).toMatchObject({
          code: "UPSTREAM_UNAVAILABLE",
          httpStatus: 502,
          details: { dependency: "knowledge_batch_queue", request_id: request!.id },
        });
        expect(request).toMatchObject({
          kind: "evaluation",
          state: "failed",
          error_code: "not_queued",
          finished_at: DB_NOW,
          result_json: null,
        });
        // The round is the record of what was asked: it stays, with nothing measured.
        expect(storedRun(request!.id)).toMatchObject({ question_count: 1, evaluated_count: null });
        expect(rowOf(request!.id, question.id)).toMatchObject({ evaluated: null, passed: null });
        expect(storedQuestion(question.id).last_passed).toBeNull();
        // One line: the ids, the kind and the class of the error.
        expect(logged()).toEqual([
          [
            "warn",
            {
              request_id: request!.id,
              organization_id: ORG,
              kind: "ai.evaluate",
              error: "Error",
            },
            "faq ai: the request was not queued",
          ],
        ]);
        expect(everythingLogged()).not.toContain(MARKER);
        expect(`${err.message} ${JSON.stringify(err.details)} ${err.stack}`).not.toContain(MARKER);
      });

      it("no longer holds the organization back, and counts against the day's limit", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 2;
        seedQuestion();
        h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
        await rejection(requestEvaluationRun(ORG, callerOf()));
        __resetIndexEnqueueForTests();

        await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
          state: "queued",
        });
        expect(h.runs.size).toBe(2);
        // Two were asked for today.
        storedRequest([...h.requests.keys()][1]!).state = "done";
        expect((await rejection(requestEvaluationRun(ORG, callerOf()))).code).toBe("RATE_LIMITED");
      });
    });

    it("when a write fails nothing is left behind, nothing is queued, and the error is thrown", async () => {
      for (const write of [
        "insertFaqAiRequest",
        "insertFaqEvaluationRun",
        "insertFaqEvaluationResults",
      ]) {
        seedQuestion();
        h.failing = write;
        await expect(requestEvaluationRun(ORG, callerOf()), write).rejects.toThrow(
          "the database is not there",
        );
        expect(h.events.at(-1), write).toBe("rollback");
        nothingWritten();
      }
    });
  });
});

// ----- The harness's answer -----

describe("readAiResult, a round", () => {
  const question = "01890a5d-ac96-774b-bcce-b302099e7010";

  it("reads what the harness says of each question, and which profile and models did it", () => {
    const result = evaluateResult([answered(question), handedOver(UNKNOWN_ID, false)]);
    expect(readAiResult("evaluation", result)).toEqual({ ok: true, value: result });
  });

  it("ignores a key this version does not know, in the result and in each entry", () => {
    const result = evaluateResult([answered(question)]);
    const read = readAiResult("evaluation", {
      ...result,
      duration_ms: 91_000,
      results: [{ ...answered(question), retrieval_ms: 12, notes: MARKER }],
    });
    expect(read).toEqual({ ok: true, value: result });
  });

  it("says where a result does not fit, by the field and never by the value", () => {
    for (const [result, field] of [
      [evaluateResult([answered(question)], { answer_model: undefined }), "answer_model"],
      [evaluateResult([]), "results"],
      [evaluateResult("none" as unknown as unknown[]), "results"],
      [evaluateResult([answered(question, true, { outcome: "ignored" })]), "results.0.outcome"],
      // A judged answer has the sentence of the judge.
      [evaluateResult([answered(question, true, { reason: null })]), "results.0.reason"],
      // A handoff has its cause.
      [
        evaluateResult([handedOver(question, true, { handoff_cause: null })]),
        "results.0.handoff_cause",
      ],
      [evaluateResult([answered("abc")]), "results.0.question_id"],
      [evaluateResult([{ ...answered(question), best_score: 1.5 }]), "results.0.best_score"],
      [evaluateResult([`${MARKER}`]), "results.0"],
    ] as const) {
      const read = readAiResult("evaluation", result as Record<string, unknown>);
      expect(read.ok, field).toBe(false);
      expect(read, field).toMatchObject({ field });
      expect(JSON.stringify(read)).not.toContain(MARKER);
    }
  });
});

describe("applyAiResult, a round", () => {
  /** A full round on its way over three questions, of content version 4. */
  function fullRound(over: Parameters<typeof seedRound>[0] = {}) {
    h.state.set(ORG, { content_version: 4, results_content_version: null, results_run_id: null });
    const passing = seedQuestion({
      last_run_id: UNKNOWN_ID,
      last_passed: true,
      last_outcome: "answered",
      last_evaluated_at: MEASURED,
    });
    const failing = seedQuestion({
      last_run_id: UNKNOWN_ID,
      last_passed: false,
      last_outcome: "handoff",
      last_evaluated_at: MEASURED,
    });
    const fresh = seedOffBase();
    const round = seedRound({
      content_version: 4,
      questions: [
        { id: passing.id, before: true },
        { id: failing.id, before: false },
        { id: fresh.id, expect: "handoff" },
      ],
      ...over,
    });
    return { round, passing, failing, fresh };
  }

  it("done: the rows take the result, the round its totals, each question its last result, and the state what they are of", async () => {
    const { round, passing, failing, fresh } = fullRound();
    // Something was published while the round ran.
    h.state.get(ORG)!.content_version = 5;

    const outcome = await applyAiResult(
      done(
        round.id,
        evaluateResult([
          // Passed before, fails now.
          answered(passing.id, false),
          // Failed before, passes now.
          answered(failing.id, true),
          // Never measured: handed to a person, as expected.
          handedOver(fresh.id, true),
        ]),
        { usage },
      ),
    );

    expect(outcome).toBe("applied");
    // The request: done, with counts and nothing else of the result.
    expect(storedRequest(round.id)).toMatchObject({
      state: "done",
      error_code: null,
      result_json: { questions: 3, evaluated: 3, passed: 2, measured: 3, worsened: 1 },
      input_tokens: 42_000,
      output_tokens: 3100,
      cost_usd_micros: 18_500,
      model: "example/answer-model",
      finished_at: DB_NOW,
    });
    // The rows of the round.
    expect(rowOf(round.id, passing.id)).toMatchObject({
      expect: "answer",
      passed_before: true,
      evaluated: true,
      outcome: "answered",
      handoff_cause: null,
      passed: false,
      judged: true,
      reason: JUDGE_SENTENCE,
      answer: AI_ANSWER,
      retrieved_item_ids: [ITEM],
      reference_retrieved: true,
      best_score: 0.91,
    });
    expect(rowOf(round.id, fresh.id)).toMatchObject({
      expect: "handoff",
      passed_before: null,
      evaluated: true,
      outcome: "handoff",
      handoff_cause: "no_match",
      passed: true,
      judged: false,
      reason: null,
      answer: null,
      retrieved_item_ids: [],
      reference_retrieved: null,
      best_score: null,
    });
    // The totals, the profile and the models.
    expect(storedRun(round.id)).toMatchObject({
      question_count: 3,
      evaluated_count: 3,
      passed_before: 1,
      measured_before: 2,
      passed_after: 2,
      measured_after: 3,
      worsened_count: 1,
      profile: "reception",
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
    });
    // Each question carries the round's result as its last one.
    expect(storedQuestion(passing.id)).toMatchObject({
      last_run_id: round.id,
      last_passed: false,
      last_outcome: "answered",
      last_evaluated_at: DB_NOW,
    });
    expect(storedQuestion(failing.id)).toMatchObject({ last_run_id: round.id, last_passed: true });
    expect(storedQuestion(fresh.id)).toMatchObject({
      last_run_id: round.id,
      last_passed: true,
      last_outcome: "handoff",
    });
    // Not a change to the question.
    for (const question of [passing, failing, fresh]) {
      expect(storedQuestion(question.id).updated_at).toEqual(CHANGED);
    }
    // The results are of the content version the round was asked at, not of today's.
    expect(h.state.get(ORG)).toEqual({
      content_version: 5,
      results_content_version: 4,
      results_run_id: round.id,
    });
  });

  it("checks the result against its round before closing the request, under the organization's lock, in one transaction", async () => {
    const { round, passing, failing, fresh } = fullRound();

    await applyAiResult(
      done(
        round.id,
        evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
      ),
    );

    expect(h.events).toEqual([
      "begin",
      // The check: the lock first, then the round.
      "lock-organization",
      "read-round",
      "close-request:done",
      // The applying.
      "lock-organization",
      "read-round",
      // Every entry in one statement.
      "fill-results:3",
      "list-round-rows",
      "set-totals",
      "keep-last-results",
      "set-results-version",
      "keep-counts",
      "commit",
    ]);
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
  });

  it("the request is closed with counts before the round is applied, and keeps what the applying wrote", async () => {
    const { round, passing, failing, fresh } = fullRound();
    let closedWith: unknown = null;
    const closing = vi.spyOn(h.events, "push");
    closing.mockImplementation(function (this: string[], ...items: string[]) {
      if (items[0] === "fill-results:3") closedWith = structuredClone(storedRequest(round.id));
      return Array.prototype.push.apply(this, items);
    });

    await applyAiResult(
      done(
        round.id,
        evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
      ),
    );

    closing.mockRestore();
    // What the result brought, with nothing measured yet.
    expect(closedWith).toMatchObject({
      state: "done",
      result_json: { questions: 3, evaluated: 0, passed: 0, measured: 0, worsened: 0 },
    });
    expect(storedRequest(round.id).result_json).toEqual({
      questions: 3,
      evaluated: 3,
      passed: 3,
      measured: 3,
      worsened: 0,
    });
  });

  it("logs ids, tokens, counts and the models, and nothing of an answer", async () => {
    const { round, passing, failing, fresh } = fullRound({ trigger: "generator" });

    await applyAiResult(
      done(
        round.id,
        evaluateResult([answered(passing.id, false), answered(failing.id), handedOver(fresh.id)]),
        { usage },
      ),
    );

    expect(logged()).toEqual([
      [
        "info",
        {
          request_id: round.id,
          organization_id: ORG,
          kind: "ai.evaluate",
          state: "done",
          input_tokens: 42_000,
          output_tokens: 3100,
          mode: "full",
          trigger: "generator",
          questions: 3,
          evaluated: 3,
          passed: 2,
          measured: 3,
          worsened: 1,
          skipped: 0,
          answer_model: "example/answer-model",
          judge_model: "example/judge-model",
        },
        "faq ai: a request ended",
      ],
    ]);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("the answers and the judge's sentences are on the rows of the round, and nowhere else", async () => {
    const { round, passing, failing, fresh } = fullRound();

    await applyAiResult(
      done(
        round.id,
        evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
        { usage },
      ),
    );

    expect(JSON.stringify(rowsOf(round.id))).toContain(MARKER);
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(JSON.stringify([...h.runs.values()])).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("ignores a key this version does not know, in the result and in each entry", async () => {
    const { round, passing, failing, fresh } = fullRound();

    expect(
      await applyAiResult(
        done(round.id, {
          ...evaluateResult([
            { ...answered(passing.id), retrieval_ms: 12 },
            { ...answered(failing.id), notes: "x" },
            handedOver(fresh.id),
          ]),
          duration_ms: 91_000,
        }),
      ),
    ).toBe("applied");

    expect(storedRequest(round.id).state).toBe("done");
    expect(Object.keys(rowOf(round.id, passing.id))).not.toContain("retrieval_ms");
  });

  it("no answer judged by a model, and no profile: the round says so", async () => {
    const fresh = seedOffBase();
    const round = seedRound({ questions: [{ id: fresh.id, expect: "handoff" }] });

    await applyAiResult(
      done(round.id, evaluateResult([handedOver(fresh.id)], { profile: null, judge_model: null })),
    );

    expect(storedRun(round.id)).toMatchObject({
      profile: null,
      answer_model: "example/answer-model",
      judge_model: null,
      evaluated_count: 1,
      measured_before: 0,
      passed_before: 0,
      measured_after: 1,
      passed_after: 1,
      worsened_count: 0,
    });
  });

  describe("a result out of the contract", () => {
    /** Applies `result` to a fresh full round and checks that only the request changed. */
    async function refused(
      result: (ids: { passing: string; failing: string; fresh: string }) => unknown,
      issue: { issue: string; field: string },
    ) {
      const { round, passing, failing, fresh } = fullRound();
      const before = writtenByARound();

      const outcome = await applyAiResult(
        done(
          round.id,
          result({ passing: passing.id, failing: failing.id, fresh: fresh.id }) as Record<
            string,
            unknown
          >,
          { usage },
        ),
      );

      // The job is concluded, not tried again.
      expect(outcome).toBe("applied");
      expect(storedRequest(round.id)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
        // What the model consumed is kept all the same.
        input_tokens: 42_000,
        finished_at: DB_NOW,
      });
      // Nothing else: no row filled, no total, no last result, the state as it was.
      expect(writtenByARound()).toEqual(before);
      expect(logged()).toEqual([
        [
          "warn",
          {
            request_id: round.id,
            organization_id: ORG,
            kind: "ai.evaluate",
            state: "failed",
            error_code: "internal",
            input_tokens: 42_000,
            output_tokens: 3100,
            ...issue,
          },
          "faq ai: a done result outside the contract closed its request as failed",
        ],
      ]);
      expect(everythingLogged()).not.toContain(MARKER);
      // One statement closed the request: it was never done and then failed.
      expect(h.events.filter((event) => event.startsWith("close-request"))).toEqual([
        "close-request:failed",
      ]);
      return round;
    }

    it("the schema does not accept it", async () => {
      await refused(
        ({ passing, failing, fresh }) =>
          evaluateResult([
            answered(passing, true, { reason: null }),
            answered(failing),
            handedOver(fresh),
          ]),
        { issue: "custom", field: "results.0.reason" },
      );
      // Nothing of the tables was even read.
      expect(h.events).toEqual(["begin", "close-request:failed", "commit"]);
    });

    it("fewer entries than the round has questions", async () => {
      await refused(
        ({ passing, failing }) => evaluateResult([answered(passing), answered(failing)]),
        {
          issue: "question_count",
          field: "results",
        },
      );
      // Known with the round in hand, and before the request was closed.
      expect(h.events).toEqual([
        "begin",
        "lock-organization",
        "read-round",
        "close-request:failed",
        "commit",
      ]);
    });

    it("more entries than the round has questions", async () => {
      await refused(
        ({ passing, failing, fresh }) =>
          evaluateResult([
            answered(passing),
            answered(failing),
            handedOver(fresh),
            handedOver(UNKNOWN_ID),
          ]),
        { issue: "question_count", field: "results" },
      );
    });

    it("a question twice", async () => {
      await refused(
        ({ passing, failing }) =>
          evaluateResult([answered(passing), answered(failing), answered(passing, false)]),
        { issue: "repeated_question", field: "results.2.question_id" },
      );
    });

    it("in a full round, a question that was not evaluated", async () => {
      await refused(
        ({ passing, failing, fresh }) =>
          evaluateResult([answered(passing), leftAlone(failing), handedOver(fresh)]),
        { issue: "not_evaluated", field: "results.1.evaluated" },
      );
    });

    it("a request that has no round", async () => {
      const orphan = seedRound();
      h.runs.delete(orphan.id);
      const before = writtenByARound();

      expect(await applyAiResult(done(orphan.id, evaluateResult([handedOver(UNKNOWN_ID)])))).toBe(
        "applied",
      );

      expect(storedRequest(orphan.id)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
      });
      expect(writtenByARound()).toEqual(before);
      expect(logged()[0]![1]).toMatchObject({ issue: "no_round", field: "request_id" });
    });

    it("the organization may ask for another round afterwards", async () => {
      const round = await refused(({ passing }) => evaluateResult([answered(passing)]), {
        issue: "question_count",
        field: "results",
      });
      h.log.mockReset();
      await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
        state: "queued",
      });
      expect(storedRequest(round.id).state).toBe("failed");
    });
  });

  describe("a question that is no longer in the round", () => {
    it("an entry whose row is gone is skipped: the others are applied, and the totals are of the rows that are left", async () => {
      const { round, passing, failing, fresh } = fullRound();
      // The question was changed while the round ran: its row was deleted.
      const gone = h.results.findIndex(
        (row) => row.run_id === round.id && row.question_id === passing.id,
      );
      h.results.splice(gone, 1);
      storedQuestion(passing.id).last_run_id = null;
      storedQuestion(passing.id).last_passed = null;
      storedQuestion(passing.id).last_outcome = null;
      storedQuestion(passing.id).last_evaluated_at = null;

      expect(
        await applyAiResult(
          done(
            round.id,
            evaluateResult([
              answered(passing.id, true),
              answered(failing.id, true),
              handedOver(fresh.id, true),
            ]),
          ),
        ),
      ).toBe("applied");

      // What was measured on the old question never becomes the result of the new one.
      expect(storedQuestion(passing.id)).toMatchObject({ last_run_id: null, last_passed: null });
      expect(rowsOf(round.id).map((row) => row.question_id)).toEqual([failing.id, fresh.id]);
      expect(storedQuestion(failing.id)).toMatchObject({
        last_run_id: round.id,
        last_passed: true,
      });
      expect(storedRun(round.id)).toMatchObject({
        // The round was asked with three.
        question_count: 3,
        evaluated_count: 2,
        passed_before: 0,
        measured_before: 1,
        passed_after: 2,
        measured_after: 2,
        worsened_count: 0,
      });
      expect(storedRequest(round.id).result_json).toEqual({
        questions: 3,
        evaluated: 2,
        passed: 2,
        measured: 2,
        worsened: 0,
      });
      expect(logged()[0]![1]).toMatchObject({ skipped: 1, evaluated: 2 });
    });

    it("a question that went with its item is skipped the same way, and gets no last result", async () => {
      const { round, passing, failing, fresh } = fullRound();
      h.questions.delete(fresh.id);
      const gone = h.results.findIndex(
        (row) => row.run_id === round.id && row.question_id === fresh.id,
      );
      h.results.splice(gone, 1);

      await applyAiResult(
        done(
          round.id,
          evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
        ),
      );

      expect(storedRequest(round.id).state).toBe("done");
      expect(h.questions.has(fresh.id)).toBe(false);
      expect(storedRun(round.id)).toMatchObject({ evaluated_count: 2, measured_after: 2 });
    });

    it("every row gone: the round is done all the same, with nothing measured", async () => {
      const { round, passing, failing, fresh } = fullRound();
      h.results.length = 0;

      await applyAiResult(
        done(
          round.id,
          evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
        ),
      );

      expect(storedRequest(round.id)).toMatchObject({
        state: "done",
        result_json: { questions: 3, evaluated: 0, passed: 0, measured: 0, worsened: 0 },
      });
      expect(storedRun(round.id)).toMatchObject({ evaluated_count: 0, measured_after: 0 });
      // The questions keep the results they had.
      expect(storedQuestion(passing.id)).toMatchObject({
        last_run_id: UNKNOWN_ID,
        last_passed: true,
      });
    });

    it("a question turned off while the round ran still takes its result", async () => {
      const { round, passing, failing, fresh } = fullRound();
      storedQuestion(passing.id).active = false;

      await applyAiResult(
        done(
          round.id,
          evaluateResult([answered(passing.id, false), answered(failing.id), handedOver(fresh.id)]),
        ),
      );

      expect(storedQuestion(passing.id)).toMatchObject({
        active: false,
        last_run_id: round.id,
        last_passed: false,
      });
    });
  });

  describe("a round that is not a full one", () => {
    it("takes its rows and its totals, and leaves the questions' last results and the state alone", async () => {
      h.state.set(ORG, {
        content_version: 4,
        results_content_version: 3,
        results_run_id: UNKNOWN_ID,
      });
      const changed = seedQuestion({
        last_run_id: UNKNOWN_ID,
        last_passed: true,
        last_outcome: "answered",
        last_evaluated_at: MEASURED,
      });
      const untouched = seedQuestion({
        last_run_id: UNKNOWN_ID,
        last_passed: false,
        last_outcome: "handoff",
        last_evaluated_at: MEASURED,
      });
      const round = seedRound({
        mode: "review",
        trigger: "submit",
        content_version: 4,
        questions: [
          { id: changed.id, before: true },
          { id: untouched.id, before: false },
        ],
      });
      const questionsBefore = structuredClone([...h.questions.values()]);

      expect(
        await applyAiResult(
          done(round.id, evaluateResult([answered(changed.id, false), leftAlone(untouched.id)])),
        ),
      ).toBe("applied");

      // The rows and the totals: as any round.
      expect(rowOf(round.id, changed.id)).toMatchObject({ evaluated: true, passed: false });
      expect(rowOf(round.id, untouched.id)).toMatchObject({ evaluated: false, passed: null });
      expect(storedRun(round.id)).toMatchObject({
        evaluated_count: 1,
        passed_before: 1,
        measured_before: 2,
        // The one left alone counts as it was before.
        passed_after: 0,
        measured_after: 2,
        worsened_count: 1,
      });
      expect(storedRequest(round.id)).toMatchObject({
        state: "done",
        result_json: { questions: 2, evaluated: 1, passed: 0, measured: 2, worsened: 1 },
      });
      // Only a full round writes these two.
      expect([...h.questions.values()]).toEqual(questionsBefore);
      expect(h.state.get(ORG)).toEqual({
        content_version: 4,
        results_content_version: 3,
        results_run_id: UNKNOWN_ID,
      });
      expect(h.events).not.toContain("keep-last-results");
      expect(h.events).not.toContain("set-results-version");
      expect(logged()[0]![1]).toMatchObject({ mode: "review", trigger: "submit" });
    });
  });

  it("failed: the request takes the harness's code, and nothing of a round is written", async () => {
    for (const code of ["llm_failed", "llm_invalid_output", "invalid_payload", "internal"]) {
      h.requests.clear();
      h.runs.clear();
      h.results.length = 0;
      h.questions.clear();
      const { round } = fullRound();
      const before = writtenByARound();

      expect(await applyAiResult(failed(round.id, code))).toBe("applied");

      expect(storedRequest(round.id), code).toMatchObject({
        state: "failed",
        error_code: code,
        result_json: null,
      });
      expect(writtenByARound(), code).toEqual(before);
    }
    // The harness's sentence about the failure is not logged.
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("the deadline closes a round as any request, names its kind, and a result that comes late changes nothing", async () => {
    const { round, passing, failing, fresh } = fullRound({
      request: { deadline_at: new Date(DB_NOW.getTime() - 1000) },
    });
    const waiting = seedRound({ organization_id: OTHER_ORG });
    const before = writtenByARound();

    expect(await closeOverdueAiRequests(DB_NOW)).toBe(1);

    expect(storedRequest(round.id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
      finished_at: DB_NOW,
      result_json: null,
    });
    expect(storedRequest(waiting.id).state).toBe("queued");
    expect(logged()[0]![1]).toEqual({
      request_id: round.id,
      organization_id: ORG,
      // The kind as the queue names it.
      kind: "ai.evaluate",
      state: "failed",
      error_code: "timeout",
    });

    // The result that arrives afterwards is concluded without effect.
    expect(
      await applyAiResult(
        done(
          round.id,
          evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
        ),
      ),
    ).toBe("already_closed");
    expect(storedRequest(round.id)).toMatchObject({ state: "failed", error_code: "timeout" });
    expect(writtenByARound()).toEqual(before);
    // And the organization is free to ask again.
    await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({ state: "queued" });
  });

  it("repeated, for nobody, or of another organization: concluded without effect, and nothing is applied twice", async () => {
    const { round, passing, failing, fresh } = fullRound();
    const result = evaluateResult([
      answered(passing.id, false),
      answered(failing.id),
      handedOver(fresh.id),
    ]);

    expect(await applyAiResult(done(UNKNOWN_ID, result))).toBe("unknown");
    expect(await applyAiResult(done(round.id, result, { organization_id: OTHER_ORG }))).toBe(
      "unknown",
    );
    expect(storedRequest(round.id).state).toBe("queued");
    expect(rowsOf(round.id).every((row) => row.evaluated === null)).toBe(true);

    expect(await applyAiResult(done(round.id, result))).toBe("applied");
    const after = { request: structuredClone(storedRequest(round.id)), ...writtenByARound() };

    // The same again, a different one, and a failure after the fact.
    expect(await applyAiResult(done(round.id, result))).toBe("already_closed");
    expect(
      await applyAiResult(
        done(
          round.id,
          evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
        ),
      ),
    ).toBe("already_closed");
    expect(await applyAiResult(failed(round.id, "internal"))).toBe("already_closed");
    expect({ request: storedRequest(round.id), ...writtenByARound() }).toEqual(after);
    expect(h.events.filter((event) => event === "keep-last-results")).toHaveLength(1);
  });

  it("a result of another kind than the request's is unknown, and changes nothing", async () => {
    const { round } = fullRound();
    const before = writtenByARound();
    expect(
      await applyAiResult({
        ...done(round.id, { questions: [], dropped: 0 }),
        kind: "ai.generate_questions",
      } as KnowledgeResult),
    ).toBe("unknown");
    expect(storedRequest(round.id).state).toBe("queued");
    expect(writtenByARound()).toEqual(before);
  });

  it("when a write fails the whole of it is undone, and the request stays queued for the result to be tried again", async () => {
    for (const write of [
      "fillFaqEvaluationResults",
      "setFaqEvaluationRunTotals",
      "keepFaqEvaluationLastResults",
      "setFaqEvaluationResultsVersion",
      "keepFaqEvaluationCounts",
    ]) {
      h.requests.clear();
      h.runs.clear();
      h.results.length = 0;
      h.questions.clear();
      const { round, passing, failing, fresh } = fullRound();
      const before = { request: structuredClone(storedRequest(round.id)), ...writtenByARound() };
      h.failing = write;

      await expect(
        applyAiResult(
          done(
            round.id,
            evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
          ),
        ),
        write,
      ).rejects.toThrow("the database is not there");

      expect({ request: storedRequest(round.id), ...writtenByARound() }, write).toEqual(before);
      expect(h.events.at(-1), write).toBe("rollback");
    }
  });

  it("starts nothing after it: no triage, no other round", async () => {
    const { round, passing, failing, fresh } = fullRound();
    await applyAiResult(
      done(
        round.id,
        evaluateResult([answered(passing.id), answered(failing.id), handedOver(fresh.id)]),
      ),
    );
    expect(h.takeNextTriage).not.toHaveBeenCalled();
    expect(h.runs.size).toBe(1);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });
});

// ----- The round after a generation -----

describe("the round the system starts after a generation", () => {
  const GENERATED = {
    questions: [{ text: `Do you open early? ${MARKER}`, item_id: null }],
    dropped: 0,
  };

  /** A generation on its way, and what applying its result will say entered the set. */
  function seedGeneration(inserted: number): string {
    const id = nextId();
    h.requests.set(id, {
      id,
      organization_id: ORG,
      kind: "generate_questions",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(DB_NOW.getTime() + 900_000),
      created_at: DB_NOW,
      finished_at: null,
    });
    h.applyGeneratedQuestions.mockImplementation(async () => {
      h.events.push("apply-generated");
      return { written: 1, inserted, skipped: 1 - inserted, dropped: 0 };
    });
    return id;
  }

  const generationDone = (requestId: string): KnowledgeResult =>
    ({
      request_id: requestId,
      organization_id: ORG,
      kind: "ai.generate_questions",
      status: "done",
      result: GENERATED,
    }) as KnowledgeResult;

  /** The rounds of the organization, without the generation's request. */
  const rounds = () => [...h.runs.values()];

  it("a generation that inserted a question is followed by a full round, by the system, after its commit", async () => {
    h.state.set(ORG, { content_version: 2, results_content_version: null, results_run_id: null });
    const question = seedQuestion();
    const generation = seedGeneration(1);

    expect(await applyAiResult(generationDone(generation))).toBe("applied");

    expect(rounds()).toHaveLength(1);
    const [round] = rounds();
    expect(round).toMatchObject({
      organization_id: ORG,
      mode: "full",
      trigger: "generator",
      content_version: 2,
      question_count: 1,
    });
    expect(storedRequest(round!.id)).toMatchObject({
      kind: "evaluation",
      state: "queued",
      requested_by_type: "system",
      requested_by_id: null,
    });
    expect(rowOf(round!.id, question.id)).toMatchObject({ expect: "answer", evaluated: null });
    expect(batchJobs().map((job) => [job.name, job.opts["jobId"]])).toEqual([
      ["ai.evaluate", round!.id],
    ]);
    // The generation's transaction is over before the round's begins.
    expect(h.events).toEqual([
      "begin",
      "close-request:done",
      "apply-generated",
      "commit",
      `agent-config:${ORG}`,
      "begin",
      "lock-organization",
      "queued-round:full",
      "read-content-version",
      `list-questions:${KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS}`,
      "insert-request:evaluation",
      "insert-run",
      "insert-results:1",
      "commit",
      "add-batch:ai.evaluate",
    ]);
    // Two lines: the generation that ended, and the round that started.
    expect(logged().map(([level, , message]) => [level, message])).toEqual([
      ["info", "faq ai: a request ended"],
      ["info", "faq evaluation: a round was started after a generation"],
    ]);
    expect(logged()[1]![1]).toEqual({
      organization_id: ORG,
      kind: "ai.evaluate",
      trigger: "generator",
      request_id: round!.id,
      questions: 1,
      content_version: 2,
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a generation that inserted nothing starts none", async () => {
    seedQuestion();
    const generation = seedGeneration(0);

    expect(await applyAiResult(generationDone(generation))).toBe("applied");

    expect(rounds()).toEqual([]);
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(h.events).toEqual(["begin", "close-request:done", "apply-generated", "commit"]);
    expect(logged()).toHaveLength(1);
  });

  it("a generation that failed, and a result that changed nothing, start none", async () => {
    seedQuestion();
    const generation = seedGeneration(1);
    await applyAiResult({
      request_id: generation,
      organization_id: ORG,
      kind: "ai.generate_questions",
      status: "failed",
      error: { code: "llm_failed", message: "The model failed." },
    } as KnowledgeResult);
    // The same generation again: it is closed already.
    expect(await applyAiResult(generationDone(generation))).toBe("already_closed");
    expect(await applyAiResult(generationDone(UNKNOWN_ID))).toBe("unknown");

    expect(rounds()).toEqual([]);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("does not count against the day's limit of a person, and is not stopped by it", async () => {
    h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 1;
    seedQuestion();
    // The organization had its day's round.
    endedRound("done");

    expect(await startGeneratorRound(ORG)).toMatchObject({ started: true });
    // The limit was not even counted.
    expect(h.events.some((event) => event.startsWith("count-rounds"))).toBe(false);

    // Nor does it take a place of the day: once it ended, a person is still at the limit of one.
    const started = rounds().find((round) => round.trigger === "generator")!;
    storedRequest(started.id).state = "done";
    h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 2;
    await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({ state: "queued" });
  });

  describe("is skipped, with one line that says why", () => {
    /** One `info` line with the reason, no row, no job. */
    async function skipped(reason: string) {
      const requestsBefore = h.requests.size;
      const runsBefore = h.runs.size;

      expect(await startGeneratorRound(ORG)).toEqual({ started: false, reason });

      expect(h.requests.size).toBe(requestsBefore);
      expect(h.runs.size).toBe(runsBefore);
      expect(h.batchAdd).not.toHaveBeenCalled();
      expect(logged()).toEqual([
        [
          "info",
          { organization_id: ORG, kind: "ai.evaluate", trigger: "generator", reason },
          "faq evaluation: the round after a generation was not started",
        ],
      ]);
      expect(everythingLogged()).not.toContain(MARKER);
    }

    it("the requests that call a model are turned off", async () => {
      h.env.FAQ_AI_ENABLED = false;
      seedQuestion();
      await skipped("disabled");
      // Nothing was read: not the agent configuration, not a table.
      expect(h.events).toEqual([]);
    });

    it("a full round is already on its way", async () => {
      seedQuestion();
      seedRound();
      await skipped("evaluation_running");
    });

    it("there is no question in use", async () => {
      seedQuestion({ active: false });
      await skipped("no_questions");
    });

    it("the agent profiles stored for the organization are not valid", async () => {
      h.agentConfigFails = "profiles";
      seedQuestion();
      await skipped("agent_config_invalid");
    });

    it("and the generation that came before it stays applied", async () => {
      h.agentConfigFails = "profiles";
      seedQuestion();
      const generation = seedGeneration(2);

      expect(await applyAiResult(generationDone(generation))).toBe("applied");

      expect(storedRequest(generation).state).toBe("done");
      expect(rounds()).toEqual([]);
      expect(
        logged().map(([level, fields]) => [level, (fields as { reason?: string }).reason]),
      ).toEqual([
        ["info", undefined],
        ["info", "agent_config_invalid"],
      ]);
    });
  });

  describe("never fails the generation", () => {
    it("a round that cannot be started is logged with the error's class, and the generation stays applied", async () => {
      h.agentConfigFails = "database";
      seedQuestion();
      const generation = seedGeneration(1);

      expect(await applyAiResult(generationDone(generation))).toBe("applied");

      expect(storedRequest(generation).state).toBe("done");
      expect(rounds()).toEqual([]);
      expect(logged().at(-1)).toEqual([
        "error",
        { organization_id: ORG, kind: "ai.evaluate", trigger: "generator", error: "Error" },
        "faq evaluation: the round after a generation could not be started",
      ]);
    });

    it("a write that fails while the round is opened leaves no round, and the generation applied", async () => {
      seedQuestion();
      const generation = seedGeneration(1);
      h.failing = "insertFaqEvaluationRun";

      expect(await applyAiResult(generationDone(generation))).toBe("applied");

      expect(storedRequest(generation).state).toBe("done");
      expect(rounds()).toEqual([]);
      expect([...h.requests.values()].map((row) => row.kind)).toEqual(["generate_questions"]);
      expect(logged().at(-1)![0]).toBe("error");
    });

    it("an organization that is gone is an error logged with its code, not thrown", async () => {
      seedQuestion();
      const generation = seedGeneration(1);
      const unlocked = vi.spyOn(h.organizations, "has").mockReturnValue(false);

      expect(await applyAiResult(generationDone(generation))).toBe("applied");

      unlocked.mockRestore();
      expect(logged().at(-1)![1]).toEqual({
        organization_id: ORG,
        kind: "ai.evaluate",
        trigger: "generator",
        error: "AppError",
        code: "NOT_FOUND",
      });
    });

    it("a job that cannot be queued leaves the round's request failed with not_queued", async () => {
      seedQuestion();
      const generation = seedGeneration(1);
      h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${ITEM_ANSWER}`));

      expect(await applyAiResult(generationDone(generation))).toBe("applied");

      expect(storedRequest(generation).state).toBe("done");
      const [round] = rounds();
      expect(round).toMatchObject({ trigger: "generator", question_count: 1 });
      expect(storedRequest(round!.id)).toMatchObject({
        kind: "evaluation",
        state: "failed",
        error_code: "not_queued",
      });
      expect(logged().at(-1)).toEqual([
        "warn",
        { request_id: round!.id, organization_id: ORG, kind: "ai.evaluate", error: "Error" },
        "faq ai: the request was not queued",
      ]);
      expect(everythingLogged()).not.toContain(MARKER);
    });

    it("asked directly, a queue that is down is said, not thrown", async () => {
      seedQuestion();
      h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
      const start = await startGeneratorRound(ORG);
      expect(start).toEqual({
        started: false,
        reason: "not_queued",
        request_id: [...h.requests.keys()][0],
      });
    });
  });
});

// ----- The reads -----

describe("listEvaluationRuns", () => {
  it("lists the organization's rounds, the newest first, by page", async () => {
    const oldest = endedRound("done", { created_at: new Date(DB_NOW.getTime() - 3000) });
    const middle = endedRound("failed", { created_at: new Date(DB_NOW.getTime() - 2000) });
    const newest = seedRound({ created_at: new Date(DB_NOW.getTime() - 1000) });
    seedRound({ organization_id: OTHER_ORG });

    const first = await listEvaluationRuns(ORG, {}, 1, 2, callerOf("operator"));
    expect(first.total).toBe(3);
    expect(first.rows.map((row) => row.id)).toEqual([newest.id, middle.id]);
    expect(first.rows.map((row) => row.state)).toEqual(["queued", "failed"]);
    const second = await listEvaluationRuns(ORG, {}, 2, 2, callerOf("operator"));
    expect(second.rows.map((row) => row.id)).toEqual([oldest.id]);
    expect(h.events).toEqual(["list-runs:{}:2:0", "list-runs:{}:2:2"]);
  });

  it("filters by the mode", async () => {
    const full = seedRound();
    const review = seedRound({ mode: "review", trigger: "submit" });

    expect(
      (await listEvaluationRuns(ORG, { mode: "review" }, 1, 20, callerOf())).rows.map(
        (row) => row.id,
      ),
    ).toEqual([review.id]);
    expect(
      (await listEvaluationRuns(ORG, { mode: "full" }, 1, 20, callerOf())).rows.map(
        (row) => row.id,
      ),
    ).toEqual([full.id]);
  });

  it("each round says whether what is published changed since it was asked for", async () => {
    h.state.set(ORG, { content_version: 5, results_content_version: null, results_run_id: null });
    seedRound({ content_version: 4 });
    seedRound({ content_version: 5 });
    const { rows } = await listEvaluationRuns(ORG, {}, 1, 20, callerOf());
    expect(rows.map((row) => row.content_version === row.current_content_version).sort()).toEqual([
      false,
      true,
    ]);
  });

  it("asks for the role that reads the FAQ", async () => {
    seedRound();
    await expect(listEvaluationRuns(ORG, {}, 1, 20, callerOf("operator"))).resolves.toMatchObject({
      total: 1,
    });
    const err = await rejection(listEvaluationRuns(ORG, {}, 1, 20, callerOf("viewer")));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "operator" } });
  });

  it("refuses a page, a page size or a mode that does not fit, before reading", async () => {
    for (const [filters, page, perPage, field] of [
      [{}, 0, 20, "page"],
      [{}, 1.5, 20, "page"],
      [{}, 1, 0, "per_page"],
      [{}, 1, 101, "per_page"],
      [{ mode: "partial" }, 1, 20, "mode"],
    ] as const) {
      const err = await rejection(
        listEvaluationRuns(ORG, filters as { mode?: "full" }, page, perPage, callerOf()),
      );
      expect(err, field).toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    expect(h.events).toEqual([]);
  });

  it("an organization id that is no UUID names no organization", async () => {
    const err = await rejection(listEvaluationRuns("abc", {}, 1, 20, callerOf()));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
  });
});

describe("getEvaluationRun", () => {
  /** A full round that was done over three questions: one worsened, one improved, one stayed. */
  async function doneRound() {
    const worsened = seedQuestion({ last_passed: true, last_evaluated_at: MEASURED });
    const improved = seedQuestion({ last_passed: false, last_evaluated_at: MEASURED });
    const same = seedQuestion({ last_passed: true, last_evaluated_at: MEASURED });
    const fresh = seedOffBase();
    const round = seedRound({
      questions: [
        { id: worsened.id, before: true },
        { id: improved.id, before: false },
        { id: same.id, before: true },
        { id: fresh.id, expect: "handoff" },
      ],
    });
    await applyAiResult(
      done(
        round.id,
        evaluateResult([
          answered(worsened.id, false),
          answered(improved.id, true),
          answered(same.id, true),
          handedOver(fresh.id, true),
        ]),
        { usage },
      ),
    );
    h.events.length = 0;
    return { round, worsened, improved, same, fresh };
  }

  it("reads a done round with what it measured of each question, in the questions' own order", async () => {
    const { round, worsened, improved, same, fresh } = await doneRound();

    const detail = await getEvaluationRun(ORG, round.id, {}, callerOf("operator"));

    expect(detail.run).toMatchObject({
      id: round.id,
      state: "done",
      evaluated_count: 4,
      passed_before: 2,
      measured_before: 3,
      passed_after: 3,
      measured_after: 4,
      worsened_count: 1,
      model: "example/answer-model",
    });
    expect(detail.results.map((row) => row.question_id)).toEqual([
      worsened.id,
      improved.id,
      same.id,
      fresh.id,
    ]);
    expect(detail.results[0]).toMatchObject({
      expect: "answer",
      passed_before: true,
      evaluated: true,
      passed: false,
      answer: AI_ANSWER,
      reason: JUDGE_SENTENCE,
      question: { text: worsened.text, expectation: "item", item_id: ITEM, active: true },
    });
    expect(h.events).toEqual(["list-results:all"]);
  });

  it("with changed, only the questions whose result is not what it was before; none before counts as changed", async () => {
    const { round, worsened, improved, fresh } = await doneRound();

    const detail = await getEvaluationRun(ORG, round.id, { changed: true }, callerOf());

    expect(detail.results.map((row) => row.question_id)).toEqual([
      worsened.id,
      improved.id,
      fresh.id,
    ]);
    expect(h.events).toEqual(["list-results:changed"]);
    // Said as false, it is every question.
    expect(
      (await getEvaluationRun(ORG, round.id, { changed: false }, callerOf())).results,
    ).toHaveLength(4);
  });

  it("shows each question as it is now: turned off since, it is still listed", async () => {
    const { round, same } = await doneRound();
    storedQuestion(same.id).active = false;
    const detail = await getEvaluationRun(ORG, round.id, {}, callerOf());
    expect(detail.results.find((row) => row.question_id === same.id)!.question.active).toBe(false);
  });

  it("the results are empty until the round is done: queued, failed", async () => {
    const question = seedQuestion();
    const queued = seedRound({ questions: [{ id: question.id }] });
    const failedRound = endedRound("failed", { questions: [{ id: question.id }] });

    for (const round of [queued, failedRound]) {
      const detail = await getEvaluationRun(ORG, round.id, {}, callerOf());
      expect(detail.run.id).toBe(round.id);
      expect(detail.results).toEqual([]);
    }
    // The rows were not even read.
    expect(h.events).toEqual([]);
  });

  it("a round of another organization, one that does not exist and an id that is no UUID are the same not found", async () => {
    const theirs = seedRound({ organization_id: OTHER_ORG });

    const refusals = [
      await rejection(getEvaluationRun(ORG, theirs.id, {}, callerOf())),
      await rejection(getEvaluationRun(ORG, UNKNOWN_ID, {}, callerOf())),
      await rejection(getEvaluationRun(ORG, "abc", {}, callerOf())),
      await rejection(getEvaluationRun(ORG, "", {}, callerOf())),
    ];

    for (const err of refusals) {
      expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      expect(err.details).toMatchObject({ resource: "FAQ evaluation run" });
    }
  });

  it("asks for the role that reads the FAQ, before anything is read", async () => {
    const round = seedRound();
    const err = await rejection(getEvaluationRun(ORG, round.id, {}, callerOf("viewer")));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "operator" } });
  });
});
