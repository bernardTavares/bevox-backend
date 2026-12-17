/**
 * Unit — the evaluation of a change sent to review, from the submit to the
 * publication:
 *
 *  - the review round a submit starts (src/modules/faq/evaluation-review.ts,
 *    opened by src/modules/faq/ai-requests.ts and
 *    src/modules/faq/evaluation-runs.ts): each reason not to start one and
 *    what the version records, the day's limit, what the job carries, the
 *    rows written, one change or several on the request row;
 *  - a submit and a bulk submit (src/modules/faq/service.ts,
 *    src/modules/faq/bulk.ts) starting it after their commit, and never
 *    failing because of it;
 *  - a return to draft, which clears what the version recorded;
 *  - the confirmation a publication asks for, in each state of the round,
 *    with and without it, for one item and in bulk, and what the audit trail
 *    records of a confirmed one;
 *  - the promotion of the results of the round of a published change, and
 *    each case that promotes nothing;
 *  - what an answer shows of a version's evaluation.
 *
 * The two repositories are replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store
 * back when it fails, the queues by stand-ins, the agent configuration by a
 * value a case sets, the audit trail and the logger by recorders. The
 * statements themselves are checked in
 * test/unit/faq-evaluation-review-repository.test.ts, and all of it against
 * a real Postgres and Redis in test/integration/faq-evaluation-review.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question, answer, keyword, category, expected text and sentence of a
 * result, and in the agent's prompt. Only the job, the rows of a round's
 * results and the audit trail of the organization may carry it: never the
 * request row, the round row, a log line or an error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  knowledgeRequestSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqEvaluationSkip, FaqRoundRow } from "@/modules/faq/evaluation-policy.js";
import type {
  FaqEvaluationQuestionRow,
  FaqEvaluationResultFill,
  FaqEvaluationRoundRow,
} from "@/modules/faq/evaluation.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type {
  FaqAiRequestRow,
  FaqItemRow,
  FaqItemView,
  FaqVersionRow,
  FaqVersionView,
} from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

/** A version as the store holds it: its own columns, and what it records of its evaluation. */
interface StoredVersion extends FaqVersionRow {
  evaluation_run_id: string | null;
  evaluation_skip: FaqEvaluationSkip | null;
}

/** A row of a round, as the store holds it. */
interface StoredResult {
  run_id: string;
  question_id: string;
  organization_id: string;
  expect: "answer" | "handoff";
  passed_before: boolean | null;
  evaluated: boolean | null;
  outcome: "answered" | "handoff" | null;
  passed: boolean | null;
}

interface StoredState {
  content_version: number;
  results_content_version: number | null;
  results_run_id: string | null;
}

const h = vi.hoisted(() => ({
  items: new Map<string, FaqItemRow>(),
  versions: new Map<string, StoredVersion>(),
  requests: new Map<string, FaqAiRequestRow>(),
  runs: new Map<string, FaqEvaluationRoundRow>(),
  results: [] as StoredResult[],
  questions: new Map<string, FaqEvaluationQuestionRow>(),
  state: new Map<string, StoredState>(),
  /** The audit events written, with their author. */
  audits: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  agentConfig: null as unknown,
  agentConfigFails: null as "profiles" | "database" | null,
  /** What happened, in order: transactions, locks, reads, writes and jobs put on the queue. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  dbNow: new Date("2026-03-01T12:00:00.000Z"),
  log: vi.fn(),
  add: vi.fn(),
  batchAdd: vi.fn(),
  env: {
    FAQ_MAX_ITEMS_PER_ORGANIZATION: 2000,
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
    FAQ_AI_EVALUATION_REVIEW_PER_DAY: 100,
    FAQ_AI_EVALUATION_TIMEOUT_SECONDS: 1800,
    FAQ_EVALUATION_MIN_QUESTIONS: 50,
    FAQ_EVALUATION_MAX_QUESTIONS: 200,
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
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_tx: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.events.push(`audit:${event.action}`);
    h.audits.push({ event: structuredClone(event), author });
  },
}));
vi.mock("@/modules/faq/index-sync.js", () => ({
  // The search copy is not this file's: nothing is marked, nothing is sent.
  markIndexPending: async () => null,
  enqueueIndexRequest: async () => undefined,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  addUsageQuestion: async () => false,
  summarizeEvaluation: async () => {
    throw new Error("no summary is read in this file");
  },
  prepareGeneration: async () => {
    throw new Error("no generation is asked for in this file");
  },
  recordGenerationRequested: async () => undefined,
  applyGeneratedQuestions: async () => {
    throw new Error("no generation is applied in this file");
  },
}));
vi.mock("@/modules/faq/triage.js", () => ({
  takeNextTriage: async () => null,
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
        throw new AgentProfilesError(["agents.reception.system_prompt: MARKER-review-6f0d"]);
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
        items: structuredClone([...h.items]),
        versions: structuredClone([...h.versions]),
        requests: structuredClone([...h.requests]),
        runs: structuredClone([...h.runs]),
        results: structuredClone(h.results),
        questions: structuredClone([...h.questions]),
        state: structuredClone([...h.state]),
        audits: [...h.audits],
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        const restore = <K, V>(map: Map<K, V>, entries: Array<[K, V]>) => {
          map.clear();
          for (const [key, value] of entries) map.set(key, value);
        };
        restore(h.items, before.items);
        restore(h.versions, before.versions);
        restore(h.requests, before.requests);
        restore(h.runs, before.runs);
        restore(h.questions, before.questions);
        restore(h.state, before.state);
        h.results.length = 0;
        h.results.push(...before.results);
        h.audits.length = 0;
        h.audits.push(...before.audits);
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

/** A version as a read shows it: with the round it records and that round's request. */
function viewOf(version: StoredVersion): FaqVersionView {
  const { evaluation_run_id, evaluation_skip, ...own } = version;
  const round = evaluation_run_id === null ? undefined : h.runs.get(evaluation_run_id);
  const request = round === undefined ? undefined : h.requests.get(round.id);
  return {
    ...structuredClone(own),
    evaluation_skip,
    evaluation_run:
      round === undefined || request === undefined
        ? null
        : {
            id: round.id,
            state: request.state,
            error_code: request.error_code,
            version_id: request.version_id,
            content_version: round.content_version,
            evaluated_count: round.evaluated_count,
            passed_before: round.passed_before,
            measured_before: round.measured_before,
            passed_after: round.passed_after,
            measured_after: round.measured_after,
            worsened_count: round.worsened_count,
          },
    // No version here was created from a finding of the auditor
    // (test/unit/faq-audit-merge-publish.test.ts).
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
  };
}

const versionsOfItem = (itemId: string) =>
  [...h.versions.values()].filter((version) => version.item_id === itemId);

// What a transition makes of the findings of the auditor is not this file's:
// no item here has one (test/unit/faq-audit-outdating.test.ts).
vi.mock("@/modules/faq/audit.repository.js", () => ({
  outdateFaqAuditFindings: async () => 0,
}));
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
  readFaqItem: async (
    _db: unknown,
    organizationId: string,
    itemId: string,
    opts: { forUpdate?: boolean } = {},
  ): Promise<FaqItemView | null> => {
    failOnce("readFaqItem");
    const item = h.items.get(itemId);
    if (!item || item.organization_id !== organizationId) return null;
    h.events.push(opts.forUpdate ? "lock-item" : "read-item");
    const versions = versionsOfItem(itemId);
    const latest = versions.reduce((a, b) => (b.number > a.number ? b : a));
    const published = versions.find((version) => version.state === "published");
    const pending = versions.find(
      (version) => version.state === "draft" || version.state === "in_review",
    );
    return {
      item: structuredClone(item),
      published: published ? viewOf(published) : null,
      pending: pending ? viewOf(pending) : null,
      latest: viewOf(latest),
      evaluation: { measured: 0, passed: 0 },
      open_findings: 0,
    };
  },
  listFaqVersions: async (_db: unknown, organizationId: string, itemId: string) =>
    versionsOfItem(itemId)
      .filter(
        (version) => version.organization_id === organizationId && version.state !== "discarded",
      )
      .sort((a, b) => b.number - a.number)
      .map(viewOf),
  countActiveFaqItems: async () => 0,
  maxFaqVersionNumber: async (_db: unknown, _organizationId: string, itemId: string) =>
    versionsOfItem(itemId).reduce((max, version) => Math.max(max, version.number), 0),
  lastPublishedFaqVersion: async (_db: unknown, _organizationId: string, itemId: string) => {
    const published = versionsOfItem(itemId)
      .filter((version) => version.published_at !== null)
      .sort((a, b) => b.number - a.number)[0];
    return published ? viewOf(published) : null;
  },
  setFaqVersionState: async (
    _db: unknown,
    _organizationId: string,
    versionId: string,
    to: FaqVersionRow["state"],
    author: { type: FaqVersionRow["created_by_type"]; id: string | null },
  ) => {
    failOnce("setFaqVersionState");
    h.events.push(`set-version-state:${to}`);
    const version = h.versions.get(versionId)!;
    version.state = to;
    version.updated_at = h.dbNow;
    if (to === "in_review") {
      version.submitted_at = h.dbNow;
      version.submitted_by_type = author.type;
      version.submitted_by_id = author.id;
    } else if (to === "published") {
      version.published_at = h.dbNow;
      version.published_by_type = author.type;
      version.published_by_id = author.id;
    } else if (to === "draft") {
      // As the statement: the submission goes, and with it what was recorded of the evaluation.
      version.submitted_at = null;
      version.submitted_by_type = null;
      version.submitted_by_id = null;
      version.evaluation_run_id = null;
      version.evaluation_skip = null;
    }
  },
  archiveFaqItemRow: async (_db: unknown, _organizationId: string, itemId: string) => {
    h.items.get(itemId)!.archived_at = h.dbNow;
  },
  touchFaqItem: async (_db: unknown, _organizationId: string, itemId: string) => {
    failOnce("touchFaqItem");
    h.events.push("touch");
    const item = h.items.get(itemId)!;
    item.revision += 1;
    item.updated_at = h.dbNow;
  },
  setFaqVersionEvaluation: async (
    _db: unknown,
    v: {
      organizationId: string;
      versionIds: readonly string[];
      runId: string | null;
      skip: FaqEvaluationSkip | null;
    },
  ) => {
    failOnce("setFaqVersionEvaluation");
    h.events.push(`set-version-evaluation:${v.runId === null ? v.skip : "round"}`);
    let written = 0;
    for (const id of v.versionIds) {
      const version = h.versions.get(id);
      // As the statement: only a version of the organization that is still in review.
      if (
        !version ||
        version.organization_id !== v.organizationId ||
        version.state !== "in_review"
      ) {
        continue;
      }
      version.evaluation_run_id = v.runId;
      version.evaluation_skip = v.skip;
      written += 1;
    }
    return written;
  },
  lockFaqReviewChanges: async (
    _db: unknown,
    organizationId: string,
    versionIds: readonly string[],
  ) => {
    failOnce("lockFaqReviewChanges");
    h.events.push(`lock-changes:${versionIds.length}`);
    const changes = [];
    for (const id of versionIds) {
      const version = h.versions.get(id);
      const item = version ? h.items.get(version.item_id) : undefined;
      if (
        !version ||
        !item ||
        version.organization_id !== organizationId ||
        version.state !== "in_review" ||
        version.answer === null ||
        item.archived_at !== null
      ) {
        continue;
      }
      changes.push({
        item_id: version.item_id,
        version_id: version.id,
        question: version.question,
        answer: version.answer,
        keywords: [...version.keywords],
        category: version.category,
        sensitive: version.sensitive,
      });
    }
    return changes;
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
    row.finished_at = h.dbNow;
    return { ...row };
  },
  listFaqActiveServices: async () => [],
  writeFaqVersionValidation: async () => false,
}));

vi.mock("@/modules/faq/evaluation.repository.js", () => {
  const resultsOf = (organizationId: string, runId: string) =>
    h.results.filter((row) => row.organization_id === organizationId && row.run_id === runId);
  const byAge = (a: FaqEvaluationQuestionRow, b: FaqEvaluationQuestionRow) =>
    a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1);
  /** A question with the item it refers to as the store holds it now. */
  const withItem = (question: FaqEvaluationQuestionRow): FaqEvaluationQuestionRow => {
    const row = structuredClone(question);
    const item = question.item_id === null ? undefined : h.items.get(question.item_id);
    if (!item) return { ...row, item: null };
    const versions = versionsOfItem(item.id);
    const published = versions.find((version) => version.state === "published");
    const head = versions.reduce((a, b) => (b.number > a.number ? b : a));
    return {
      ...row,
      item: {
        question: head.question,
        archived: item.archived_at !== null,
        published: published ? { answer: published.answer, sensitive: published.sensitive } : null,
      },
    };
  };
  const stateOf = (organizationId: string): StoredState =>
    h.state.get(organizationId) ?? {
      content_version: 0,
      results_content_version: null,
      results_run_id: null,
    };

  return {
    countActiveFaqEvaluationQuestions: async (_db: unknown, organizationId: string) => {
      failOnce("countActiveFaqEvaluationQuestions");
      h.events.push("count-questions");
      return [...h.questions.values()].filter(
        (row) => row.organization_id === organizationId && row.active,
      ).length;
    },
    readFaqContentVersion: async (_db: unknown, organizationId: string) => {
      failOnce("readFaqContentVersion");
      h.events.push("read-content-version");
      return stateOf(organizationId).content_version;
    },
    readFaqEvaluationState: async (_db: unknown, organizationId: string) => {
      failOnce("readFaqEvaluationState");
      h.events.push("read-state");
      return { ...stateOf(organizationId) };
    },
    bumpFaqContentVersion: async (_db: unknown, organizationId: string) => {
      failOnce("bumpFaqContentVersion");
      h.events.push("bump-content-version");
      const next = { ...stateOf(organizationId) };
      next.content_version += 1;
      h.state.set(organizationId, next);
      return next.content_version;
    },
    countFaqEvaluationRunsInWindow: async (
      _db: unknown,
      organizationId: string,
      v: { mode: string; trigger?: string; windowSeconds: number },
    ) => {
      failOnce("countFaqEvaluationRunsInWindow");
      h.events.push(`count-rounds:${v.mode}:${v.trigger ?? "any"}:${v.windowSeconds}`);
      const since = h.dbNow.getTime() - v.windowSeconds * 1000;
      const inside = [...h.runs.values()].filter(
        (row) =>
          row.organization_id === organizationId &&
          row.mode === v.mode &&
          (v.trigger === undefined || row.trigger === v.trigger) &&
          row.created_at.getTime() > since,
      );
      const oldest = inside.reduce<Date | null>(
        (min, row) => (min === null || row.created_at < min ? row.created_at : min),
        null,
      );
      return { count: inside.length, oldest, now: h.dbNow };
    },
    hasQueuedFaqEvaluationRun: async (_db: unknown, organizationId: string, mode: string) => {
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
        .map(withItem);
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
      h.events.push(`insert-run:${v.mode}:${v.trigger}`);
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
          passed: null,
        });
      }
    },
    readFaqEvaluationRound: async (_db: unknown, organizationId: string, runId: string) => {
      const row = h.runs.get(runId);
      return row && row.organization_id === organizationId ? { ...row } : null;
    },
    fillFaqEvaluationResults: async (
      _db: unknown,
      v: { organizationId: string; runId: string; entries: readonly FaqEvaluationResultFill[] },
    ) => {
      const filled: string[] = [];
      for (const entry of v.entries) {
        const row = resultsOf(v.organizationId, v.runId).find(
          (candidate) => candidate.question_id === entry.question_id,
        );
        if (!row) continue;
        row.evaluated = entry.evaluated;
        row.outcome = entry.outcome;
        row.passed = entry.passed;
        filled.push(row.question_id);
      }
      return filled;
    },
    listFaqEvaluationRoundRows: async (_db: unknown, organizationId: string, runId: string) =>
      resultsOf(organizationId, runId).map(
        (row): FaqRoundRow => ({
          passed_before: row.passed_before,
          evaluated: row.evaluated,
          passed: row.passed,
        }),
      ),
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
      const row = h.runs.get(v.runId);
      if (!row || row.organization_id !== v.organizationId) return false;
      Object.assign(row, v.totals, {
        profile: v.profile,
        answer_model: v.answerModel,
        judge_model: v.judgeModel,
      });
      return true;
    },
    keepFaqEvaluationLastResults: async (
      _db: unknown,
      organizationId: string,
      runId: string,
      opts: { unchangedSinceFinished?: boolean } = {},
    ) => {
      failOnce("keepFaqEvaluationLastResults");
      h.events.push(`keep-last-results:${opts.unchangedSinceFinished ? "unchanged-since" : "all"}`);
      const finishedAt = h.requests.get(runId)?.finished_at ?? null;
      let written = 0;
      for (const row of resultsOf(organizationId, runId)) {
        const question = h.questions.get(row.question_id);
        if (!question || row.evaluated !== true || row.passed === null) continue;
        // As the statement: a question changed after the round's request finished is left out.
        if (
          opts.unchangedSinceFinished &&
          (finishedAt === null || question.updated_at.getTime() > finishedAt.getTime())
        ) {
          continue;
        }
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
      h.state.set(v.organizationId, {
        content_version: stateOf(v.organizationId).content_version,
        results_content_version: v.contentVersion,
        results_run_id: v.runId,
      });
    },
    keepFaqEvaluationCounts: async (
      _db: unknown,
      v: { organizationId: string; requestId: string; counts: unknown },
    ) => {
      const request = h.requests.get(v.requestId);
      if (!request || request.kind !== "evaluation" || request.state !== "done") return false;
      request.result_json = v.counts;
      return true;
    },
    listFaqEvaluationWorsenedQuestions: async (
      _db: unknown,
      organizationId: string,
      runId: string,
      limit: number,
    ) => {
      failOnce("listFaqEvaluationWorsenedQuestions");
      h.events.push(`list-worsened:${limit}`);
      return resultsOf(organizationId, runId)
        .filter((row) => row.evaluated === true && row.passed_before === true && !row.passed)
        .map((row) => h.questions.get(row.question_id))
        .filter((question): question is FaqEvaluationQuestionRow => question !== undefined)
        .sort(byAge)
        .slice(0, limit)
        .map((question) => ({ id: question.id, text: question.text }));
    },
  };
});

import { applyAiResult, requestEvaluationRun } from "@/modules/faq/ai-requests.js";
import { bulkTransition } from "@/modules/faq/bulk.js";
import { startReviewRounds } from "@/modules/faq/evaluation-review.js";
import { buildEvaluatePayload } from "@/modules/faq/evaluation-runs.js";
import { __resetIndexEnqueueForTests } from "@/modules/faq/request-queue.js";
import { toFaqBulkResult, toFaqItem, toFaqVersionList } from "@/modules/faq/schemas.js";
import { getItem, listVersions, transitionItem } from "@/modules/faq/service.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f3000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099f3999";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f3001";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099f3002";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099f3003";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099f3004";
const UNKNOWN_ID = "01890a5d-ac96-774b-bcce-b302099f3005";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-review-6f0d";
const QUESTION = `What are your opening hours? ${MARKER}`;
const PUBLISHED_ANSWER = `We open at nine, from Monday to Saturday. ${MARKER}`;
const CHANGED_ANSWER = `We open at ten, from Monday to Friday. ${MARKER}`;
const EXPECTED = `No, we are closed on Sundays. ${MARKER}`;
const PROMPT = `You are the assistant of an example clinic. ${MARKER}`;

const DB_NOW = new Date("2026-03-01T12:00:00.000Z");
const CREATED = new Date("2026-02-01T08:00:00.000Z");
const CHANGED = new Date("2026-02-02T09:30:00.000Z");
const MEASURED = new Date("2026-02-20T09:00:00.000Z");
const DAY_SECONDS = 86_400;

const USER: AuditAuthor = { kind: "user", userId: USER_ID };
const USER_REF = { type: "user" as const, id: USER_ID };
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

/** A version planted in the store. */
function seedVersion(over: Partial<StoredVersion> & { item_id: string }): StoredVersion {
  const id = over.id ?? nextId();
  const question = over.question ?? QUESTION;
  const row: StoredVersion = {
    id,
    organization_id: ORG,
    number: 1,
    state: "draft",
    question,
    question_key: question.toLowerCase(),
    answer: CHANGED_ANSWER,
    category: `Hours ${MARKER}`,
    keywords: [`hours ${MARKER}`],
    sensitive: false,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: CREATED,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: null,
    published_by_type: null,
    published_by_id: null,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_run_id: null,
    evaluation_skip: null,
    ...over,
  };
  h.versions.set(row.id, row);
  return row;
}

interface SeededItem {
  itemId: string;
  /** The pending version: the change. */
  versionId: string;
  /** The published version, when the item has one. */
  publishedId: string | null;
}

/**
 * An item planted in the store with a pending version, a draft unless said
 * otherwise, at revision 1. With `published`, it also has a published
 * version, with the published answer.
 */
function seedItem(
  opts: {
    published?: boolean;
    pending?: "draft" | "in_review";
    organizationId?: string;
    change?: Partial<StoredVersion>;
  } = {},
): SeededItem {
  const itemId = nextId();
  const organizationId = opts.organizationId ?? ORG;
  h.items.set(itemId, {
    id: itemId,
    organization_id: organizationId,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 1,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: CREATED,
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
  });
  const published = opts.published
    ? seedVersion({
        item_id: itemId,
        organization_id: organizationId,
        number: 1,
        state: "published",
        answer: PUBLISHED_ANSWER,
        published_at: CREATED,
      })
    : null;
  const pending = seedVersion({
    item_id: itemId,
    organization_id: organizationId,
    number: published ? 2 : 1,
    state: opts.pending ?? "draft",
    ...opts.change,
  });
  return { itemId, versionId: pending.id, publishedId: published?.id ?? null };
}

/** A question planted in the store, in use, held against the item given, or expecting a handoff. */
function seedQuestion(over: Partial<FaqEvaluationQuestionRow> = {}): FaqEvaluationQuestionRow {
  const id = over.id ?? nextId();
  const text = over.text ?? `Question ${id.slice(-4)}? ${MARKER}`;
  const itemId = over.item_id ?? null;
  const row: FaqEvaluationQuestionRow = {
    id,
    organization_id: ORG,
    text,
    text_key: text.toLowerCase(),
    expectation: itemId === null ? "handoff" : "item",
    item_id: itemId,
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
    // Read from the store's items when the question is listed.
    item: null,
    ...over,
  };
  h.questions.set(row.id, row);
  return structuredClone(row);
}

/** A question whose last result passed, or failed. */
const measured = (passed: boolean, over: Partial<FaqEvaluationQuestionRow> = {}) =>
  seedQuestion({
    last_run_id: UNKNOWN_ID,
    last_passed: passed,
    last_outcome: passed ? "answered" : "handoff",
    last_evaluated_at: MEASURED,
    ...over,
  });

/** A round planted in the store with its request, as an earlier opening left them. */
function seedRound(
  over: Partial<FaqEvaluationRoundRow> & {
    request?: Partial<FaqAiRequestRow>;
    questions?: ReadonlyArray<{ id: string; before?: boolean | null; passed?: boolean | null }>;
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
    mode: "review",
    trigger: "submit",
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
    const evaluated = question.passed !== undefined && question.passed !== null;
    h.results.push({
      run_id: id,
      question_id: question.id,
      organization_id: organizationId,
      expect: "answer",
      passed_before: question.before ?? null,
      evaluated: question.passed === undefined ? null : evaluated,
      outcome: evaluated ? "answered" : null,
      passed: question.passed ?? null,
    });
  }
  return { ...row };
}

/**
 * The round of one version, as it stands once it ended: attached to the
 * version, its request about that version alone, and done with these totals
 * unless said otherwise.
 */
function roundOf(
  item: SeededItem,
  over: Parameters<typeof seedRound>[0] & { state?: "queued" | "done" | "failed" } = {},
): FaqEvaluationRoundRow {
  const { state = "done", request, ...round } = over;
  const totals =
    state === "done"
      ? {
          evaluated_count: 0,
          passed_before: 0,
          measured_before: 0,
          passed_after: 0,
          measured_after: 0,
          worsened_count: 0,
        }
      : {};
  const seeded = seedRound({
    ...totals,
    ...round,
    request: {
      item_id: item.itemId,
      version_id: item.versionId,
      state,
      result_json: state === "done" ? { questions: 0 } : null,
      error_code: state === "failed" ? "timeout" : null,
      finished_at: state === "queued" ? null : DB_NOW,
      ...request,
    },
  });
  h.versions.get(item.versionId)!.evaluation_run_id = seeded.id;
  return seeded;
}

const storedVersion = (id: string) => h.versions.get(id)!;
const storedItem = (id: string) => h.items.get(id)!;
const storedRequest = (id: string) => h.requests.get(id)!;
const storedRun = (id: string) => h.runs.get(id)!;
const storedQuestion = (id: string) => h.questions.get(id)!;
const rowsOf = (runId: string) => h.results.filter((row) => row.run_id === runId);
const stateOf = (organizationId = ORG) => h.state.get(organizationId);
const theRun = () => {
  expect(h.runs.size).toBe(1);
  return [...h.runs.values()][0]!;
};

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

/** What a job of a review round carries. */
interface ReviewPayload {
  mode: string;
  locale: string;
  agent_config: unknown;
  questions: Array<{
    question_id: string;
    text: string;
    expect: string;
    reference: string | null;
    item_id: string | null;
  }>;
  changes: Array<Record<string, unknown>>;
}
const payloadOf = (job: { data: KnowledgeRequest }) => job.data.payload as unknown as ReviewPayload;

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

/** What an error says, anywhere a server logs it. */
const saidBy = (err: Refusal) => `${err.message} ${JSON.stringify(err.details)} ${err.stack}`;

/** Starts the review round of these changes, as a submit of this user would. */
const review = (...items: SeededItem[]) =>
  startReviewRounds(
    ORG,
    USER_REF,
    items.map((item) => ({ itemId: item.itemId, versionId: item.versionId })),
  );

/** What the harness says of a question it answered. */
function answered(questionId: string, passed: boolean) {
  return {
    question_id: questionId,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed,
    judged: true,
    reason: `The answer was compared with the reference. ${MARKER}`,
    answer: `We open at ten. ${MARKER}`,
    retrieved_item_ids: [],
    reference_retrieved: null,
    best_score: 0.9,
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

function done(requestId: string, results: unknown[]): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.evaluate",
    status: "done",
    result: {
      profile: null,
      answer_model: "example/answer-model",
      judge_model: "example/judge-model",
      results,
    },
  } as KnowledgeResult;
}

beforeEach(() => {
  seq = 0;
  h.items.clear();
  h.versions.clear();
  h.requests.clear();
  h.runs.clear();
  h.results.length = 0;
  h.questions.clear();
  h.state.clear();
  h.audits.length = 0;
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
  h.env.FAQ_AI_ENABLED = true;
  h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 5;
  h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 100;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- What a review round carries -----

describe("buildEvaluatePayload, a review round", () => {
  const asked = () => ({
    question_id: nextId(),
    text: "Are you open on Sundays?",
    expect: "answer" as const,
    reference: CHANGED_ANSWER,
    item_id: null,
    passed_before: null,
  });
  const change = (over: Record<string, unknown> = {}) => ({
    item_id: nextId(),
    version_id: nextId(),
    question: QUESTION,
    answer: CHANGED_ANSWER,
    keywords: ["hours"],
    category: null,
    sensitive: false,
    ...over,
  });

  it("the mode, the questions and the changes, each as the contract takes it", () => {
    const question = asked();
    const first = change({ category: "Hours" });
    const second = change({ sensitive: true, keywords: [] });

    const built = buildEvaluatePayload({
      mode: "review",
      locale: "en-GB",
      agentConfig: AGENT_CONFIG,
      questions: [question],
      changes: [first, second],
    });

    expect(built.payload).toEqual({
      mode: "review",
      locale: "en-GB",
      agent_config: AGENT_CONFIG,
      questions: [
        {
          question_id: question.question_id,
          text: question.text,
          expect: "answer",
          reference: CHANGED_ANSWER,
          item_id: null,
        },
      ],
      changes: [first, second],
    });
    expect(built.sent).toEqual([question]);
    expect(built.changes).toEqual([first, second]);
  });

  it("a change the contract does not take is left out, not sent wrong; so is the same item twice", () => {
    const good = change();
    const built = buildEvaluatePayload({
      mode: "review",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: [asked()],
      changes: [
        change({ answer: "" }),
        change({ answer: "a".repeat(4001) }),
        change({ question: "q".repeat(501) }),
        change({ keywords: ["k".repeat(61)] }),
        change({ category: "" }),
        change({ item_id: "abc" }),
        good,
        // The same item again, whatever the case of its id: one change per item.
        change({ item_id: good.item_id.toUpperCase() }),
      ],
    });
    expect(built.changes).toEqual([good]);
    expect((built.payload as unknown as ReviewPayload).changes).toEqual([good]);
  });

  it("carries at most the changes one request takes", () => {
    const many = Array.from({ length: KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS + 3 }, () => change());
    const built = buildEvaluatePayload({
      mode: "review",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: [asked()],
      changes: many,
    });
    expect(built.changes).toEqual(many.slice(0, KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS));
  });

  it("a review round with no change it can carry is not built", () => {
    for (const changes of [undefined, [], [change({ answer: "" })]]) {
      expect(() =>
        buildEvaluatePayload({
          mode: "review",
          locale: "pt-BR",
          agentConfig: AGENT_CONFIG,
          questions: [asked()],
          changes,
        }),
      ).toThrow(expect.objectContaining({ code: "INTERNAL" }));
    }
  });

  it("a full round carries no change, whatever it is handed", () => {
    const built = buildEvaluatePayload({
      mode: "full",
      locale: "pt-BR",
      agentConfig: AGENT_CONFIG,
      questions: [asked()],
      changes: [change()],
    });
    expect(built.payload).not.toHaveProperty("changes");
    expect(built.changes).toEqual([]);
  });
});

// ----- Starting a review round -----

describe("startReviewRounds", () => {
  it("opens the request, the round and a row per question, records the round on the version, and puts its job on the batch queue after the commit", async () => {
    h.state.set(ORG, { content_version: 3, results_content_version: 3, results_run_id: null });
    const item = seedItem({ published: true, pending: "in_review" });
    const onItem = measured(true, { item_id: item.itemId });
    const offBase = seedQuestion();

    expect(await review(item)).toBe(true);

    // The request: of the kind of a round, by who submitted, about the one change.
    const run = theRun();
    expect(run.id).toMatch(UUID_V7);
    expect(h.requests.size).toBe(1);
    expect(storedRequest(run.id)).toEqual({
      id: run.id,
      organization_id: ORG,
      kind: "evaluation",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: item.itemId,
      version_id: item.versionId,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(DB_NOW.getTime() + 1_800_000),
      created_at: DB_NOW,
      finished_at: null,
    });
    // The round: a review, started by a submit, of the content version of now.
    expect(run).toEqual({
      id: run.id,
      organization_id: ORG,
      mode: "review",
      trigger: "submit",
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
    // One row per question: what is expected of it and its last result.
    expect(rowsOf(run.id)).toEqual([
      {
        run_id: run.id,
        question_id: onItem.id,
        organization_id: ORG,
        expect: "answer",
        passed_before: true,
        evaluated: null,
        outcome: null,
        passed: null,
      },
      {
        run_id: run.id,
        question_id: offBase.id,
        organization_id: ORG,
        expect: "handoff",
        passed_before: null,
        evaluated: null,
        outcome: null,
        passed: null,
      },
    ]);
    // The version: its round, and no reason.
    expect(storedVersion(item.versionId)).toMatchObject({
      evaluation_run_id: run.id,
      evaluation_skip: null,
    });

    // The job: on the batch queue, the request id as its id, tried once.
    expect(batchJobs()).toHaveLength(1);
    const [job] = batchJobs();
    expect(job!.name).toBe("ai.evaluate");
    expect(job!.data).toEqual({
      request_id: run.id,
      organization_id: ORG,
      kind: "ai.evaluate",
      payload: {
        mode: "review",
        locale: "pt-BR",
        agent_config: AGENT_CONFIG,
        questions: [
          {
            question_id: onItem.id,
            text: onItem.text,
            expect: "answer",
            // The answer of the version in review, not the published one.
            reference: CHANGED_ANSWER,
            item_id: item.itemId,
          },
          {
            question_id: offBase.id,
            text: offBase.text,
            expect: "handoff",
            reference: null,
            item_id: null,
          },
        ],
        changes: [
          {
            item_id: item.itemId,
            version_id: item.versionId,
            question: QUESTION,
            answer: CHANGED_ANSWER,
            keywords: [`hours ${MARKER}`],
            category: `Hours ${MARKER}`,
            sensitive: false,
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
    expect(h.add).not.toHaveBeenCalled();
  });

  it("does it in this order: the limit, the changes locked, the content version, the questions, the rows, and the job after the commit", async () => {
    const item = seedItem({ pending: "in_review" });
    seedQuestion({ item_id: item.itemId });

    await review(item);

    expect(h.events).toEqual([
      // Whether there is anything to ask, before the agent's configuration is read.
      "count-questions",
      // With a connection of its own: never while the organization's lock is held.
      `agent-config:${ORG}`,
      "begin",
      "lock-organization",
      // The review rounds of the day, whatever made them run.
      `count-rounds:review:any:${DAY_SECONDS}`,
      "lock-changes:1",
      "read-content-version",
      `list-questions:${KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS}`,
      "insert-request:evaluation",
      "insert-run:review:submit",
      "insert-results:1",
      "set-version-evaluation:round",
      "commit",
      "add-batch:ai.evaluate",
    ]);
  });

  it("says it in one line: ids and counts, and nothing of the change", async () => {
    const item = seedItem({ pending: "in_review" });
    seedQuestion({ item_id: item.itemId });

    await review(item);

    expect(logged()).toEqual([
      [
        "info",
        {
          organization_id: ORG,
          kind: "ai.evaluate",
          mode: "review",
          trigger: "submit",
          request_id: theRun().id,
          changes: 1,
          questions: 1,
          content_version: 0,
        },
        "faq evaluation: a review round was started for a submit",
      ],
    ]);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("stores no text: the change, the questions and the prompt go to the job and nowhere else", async () => {
    const item = seedItem({ published: true, pending: "in_review" });
    seedQuestion({ item_id: item.itemId });

    await review(item);

    expect(JSON.stringify(batchJobs()[0]!.data)).toContain(MARKER);
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(JSON.stringify([...h.runs.values()])).not.toContain(MARKER);
    expect(JSON.stringify(h.results)).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  describe("what is expected of each question, with the changes on top", () => {
    it("a question of a changed item is held against the version in review; every other against what is published", async () => {
      const changed = seedItem({ published: true, pending: "in_review" });
      const other = seedItem({ published: true });
      const onChanged = seedQuestion({ item_id: changed.itemId });
      const onOther = seedQuestion({ item_id: other.itemId });
      const againstText = seedQuestion({
        expectation: "text",
        item_id: changed.itemId,
        expected_text: EXPECTED,
      });
      const offBase = seedQuestion();

      await review(changed);

      expect(payloadOf(batchJobs()[0]!).questions).toEqual([
        {
          question_id: onChanged.id,
          text: onChanged.text,
          expect: "answer",
          reference: CHANGED_ANSWER,
          item_id: changed.itemId,
        },
        {
          question_id: onOther.id,
          text: onOther.text,
          expect: "answer",
          // The other item has a draft too, which nobody sent to review: it is not looked at.
          reference: PUBLISHED_ANSWER,
          item_id: other.itemId,
        },
        {
          question_id: againstText.id,
          text: againstText.text,
          expect: "answer",
          // Held against a text a person wrote: the change does not move it.
          reference: EXPECTED,
          item_id: changed.itemId,
        },
        {
          question_id: offBase.id,
          text: offBase.text,
          expect: "handoff",
          reference: null,
          item_id: null,
        },
      ]);
      expect(rowsOf(theRun().id).map((row) => row.expect)).toEqual([
        "answer",
        "answer",
        "answer",
        "handoff",
      ]);
    });

    it("an item never published answers once its change is laid over: an answer is expected, not a handoff", async () => {
      const item = seedItem({ pending: "in_review" });
      const question = seedQuestion({ item_id: item.itemId });

      await review(item);

      expect(payloadOf(batchJobs()[0]!).questions).toEqual([
        {
          question_id: question.id,
          text: question.text,
          expect: "answer",
          reference: CHANGED_ANSWER,
          item_id: item.itemId,
        },
      ]);
    });

    it("a change that marks its item sensitive makes the item's questions expect a handoff", async () => {
      const item = seedItem({
        published: true,
        pending: "in_review",
        change: { sensitive: true },
      });
      const question = seedQuestion({ item_id: item.itemId });

      await review(item);

      expect(payloadOf(batchJobs()[0]!).questions[0]).toMatchObject({
        question_id: question.id,
        expect: "handoff",
        reference: null,
      });
      expect(rowsOf(theRun().id)[0]).toMatchObject({ expect: "handoff" });
      expect(payloadOf(batchJobs()[0]!).changes[0]).toMatchObject({ sensitive: true });
    });
  });

  describe("one change, or several", () => {
    it("a round of several changes is about no item: its request names none, and each version records it", async () => {
      const first = seedItem({ published: true, pending: "in_review" });
      const second = seedItem({ pending: "in_review" });
      const onFirst = seedQuestion({ item_id: first.itemId });
      const onSecond = seedQuestion({ item_id: second.itemId });

      expect(await review(first, second)).toBe(true);

      const run = theRun();
      expect(storedRequest(run.id)).toMatchObject({ item_id: null, version_id: null });
      // In the order of the request.
      expect(payloadOf(batchJobs()[0]!).changes.map((change) => change["version_id"])).toEqual([
        first.versionId,
        second.versionId,
      ]);
      expect(payloadOf(batchJobs()[0]!).questions.map((q) => [q.question_id, q.expect])).toEqual([
        [onFirst.id, "answer"],
        [onSecond.id, "answer"],
      ]);
      for (const item of [first, second]) {
        expect(storedVersion(item.versionId).evaluation_run_id).toBe(run.id);
      }
      expect(logged()[0]![1]).toMatchObject({ changes: 2 });
    });

    it("more changes than one request takes are several rounds, in the order given", async () => {
      const items = Array.from({ length: 2 * KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS + 20 }, () =>
        seedItem({ pending: "in_review" }),
      );
      seedQuestion();

      expect(await review(...items)).toBe(true);

      // 120 changes: three rounds, of 50, 50 and 20.
      expect(h.runs.size).toBe(3);
      const jobs = batchJobs();
      expect(jobs.map((job) => payloadOf(job).changes.length)).toEqual([50, 50, 20]);
      expect(
        jobs.flatMap((job) => payloadOf(job).changes.map((change) => change["version_id"])),
      ).toEqual(items.map((item) => item.versionId));
      // Each version records the round that carries it.
      expect(storedVersion(items[0]!.versionId).evaluation_run_id).toBe(jobs[0]!.data.request_id);
      expect(storedVersion(items[50]!.versionId).evaluation_run_id).toBe(jobs[1]!.data.request_id);
      expect(storedVersion(items[119]!.versionId).evaluation_run_id).toBe(jobs[2]!.data.request_id);
      for (const request of h.requests.values()) {
        expect(request).toMatchObject({ item_id: null, version_id: null });
      }
    });

    it("fifty changes are one round; fifty-one are two, the second of one change", async () => {
      const items = Array.from({ length: KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS + 1 }, () =>
        seedItem({ pending: "in_review" }),
      );
      seedQuestion();

      await review(...items.slice(0, KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS));
      expect(h.runs.size).toBe(1);

      h.runs.clear();
      h.requests.clear();
      h.batchAdd.mockClear();
      await review(...items);
      expect(batchJobs().map((job) => payloadOf(job).changes.length)).toEqual([50, 1]);
      // The round of one change is about that change.
      const last = items.at(-1)!;
      expect(storedRequest(batchJobs()[1]!.data.request_id)).toMatchObject({
        item_id: last.itemId,
        version_id: last.versionId,
      });
    });

    it("nothing to start for no change", async () => {
      seedQuestion();
      expect(await review()).toBe(false);
      expect(h.events).toEqual([]);
    });
  });

  it("records who submitted on the request: a user, a partner, a partner's person, a staff account", async () => {
    const authors = [
      { type: "user", id: USER_ID },
      { type: "partner", id: PARTNER_ID },
      { type: "partner_person", id: PERSON_ID },
      { type: "staff", id: STAFF_ID },
    ] as const;
    seedQuestion();
    for (const author of authors) {
      const item = seedItem({ pending: "in_review" });
      await startReviewRounds(ORG, author, [{ itemId: item.itemId, versionId: item.versionId }]);
      const runId = storedVersion(item.versionId).evaluation_run_id!;
      expect(storedRequest(runId), author.type).toMatchObject({
        requested_by_type: author.type,
        requested_by_id: author.id,
      });
    }
    // Starting one is recorded in no audit event: the rows are the record.
    expect(h.audits).toEqual([]);
  });

  describe("a round that is not started", () => {
    /** Nothing of a round was written or queued. */
    const noRound = () => {
      expect(h.requests.size).toBe(0);
      expect(h.runs.size).toBe(0);
      expect(h.results).toEqual([]);
      expect(h.batchAdd).not.toHaveBeenCalled();
    };
    const recorded = (item: SeededItem) => {
      const { evaluation_run_id, evaluation_skip } = storedVersion(item.versionId);
      return { run: evaluation_run_id, skip: evaluation_skip };
    };

    it("with the requests turned off: no round, and each version records ai_disabled", async () => {
      h.env.FAQ_AI_ENABLED = false;
      const first = seedItem({ pending: "in_review" });
      const second = seedItem({ pending: "in_review" });
      seedQuestion();

      expect(await review(first, second)).toBe(true);

      noRound();
      expect(recorded(first)).toEqual({ run: null, skip: "ai_disabled" });
      expect(recorded(second)).toEqual({ run: null, skip: "ai_disabled" });
      // Nothing else is read: not the questions, not the agent's configuration.
      expect(h.events).toEqual(["set-version-evaluation:ai_disabled"]);
      expect(logged()).toEqual([
        [
          "info",
          {
            organization_id: ORG,
            kind: "ai.evaluate",
            mode: "review",
            trigger: "submit",
            changes: 2,
            reason: "disabled",
          },
          "faq evaluation: the review round of a submit was not started",
        ],
      ]);
    });

    it("turned off, it is recorded whether or not the organization has a test question", async () => {
      h.env.FAQ_AI_ENABLED = false;
      const item = seedItem({ pending: "in_review" });
      await review(item);
      expect(recorded(item)).toEqual({ run: null, skip: "ai_disabled" });
    });

    describe("the day's limit of review rounds", () => {
      it("at the limit: no round, and each version of the group records limit", async () => {
        h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 2;
        seedRound({ created_at: new Date(DB_NOW.getTime() - 80_000_000) });
        seedRound({ created_at: new Date(DB_NOW.getTime() - 3_600_000) });
        const first = seedItem({ pending: "in_review" });
        const second = seedItem({ pending: "in_review" });
        seedQuestion();

        expect(await review(first, second)).toBe(true);

        expect(h.runs.size).toBe(2);
        expect(h.batchAdd).not.toHaveBeenCalled();
        expect(recorded(first)).toEqual({ run: null, skip: "limit" });
        expect(recorded(second)).toEqual({ run: null, skip: "limit" });
        // Judged before anything of the round is read, and written under the lock.
        expect(h.events).toEqual([
          "count-questions",
          `agent-config:${ORG}`,
          "begin",
          "lock-organization",
          `count-rounds:review:any:${DAY_SECONDS}`,
          "set-version-evaluation:limit",
          "commit",
        ]);
        expect(logged()[0]).toEqual([
          "info",
          {
            organization_id: ORG,
            kind: "ai.evaluate",
            mode: "review",
            trigger: "submit",
            changes: 2,
            reason: "limit",
          },
          "faq evaluation: the review round of a submit was not started",
        ]);
      });

      it("counts the review rounds whatever their trigger and whatever became of them", async () => {
        h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 3;
        seedRound({ request: { state: "done", result_json: {}, finished_at: DB_NOW } });
        seedRound({ request: { state: "failed", error_code: "not_queued", finished_at: DB_NOW } });
        // A review round something else than a submit made run counts too.
        seedRound({ trigger: "requested" });
        const item = seedItem({ pending: "in_review" });
        seedQuestion();

        await review(item);

        expect(recorded(item)).toEqual({ run: null, skip: "limit" });
      });

      it("a full round, a review round older than a day and another organization's do not count", async () => {
        h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 1;
        seedRound({ mode: "full", trigger: "requested" });
        seedRound({ mode: "full", trigger: "generator" });
        seedRound({ created_at: new Date(DB_NOW.getTime() - DAY_SECONDS * 1000) });
        seedRound({ organization_id: OTHER_ORG });
        const item = seedItem({ pending: "in_review" });
        seedQuestion();

        await review(item);

        expect(recorded(item).run).not.toBeNull();
        expect(recorded(item).skip).toBeNull();
      });

      it("a round that was opened counts: the next change past the limit is skipped", async () => {
        h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 1;
        const first = seedItem({ pending: "in_review" });
        const second = seedItem({ pending: "in_review" });
        seedQuestion();

        await review(first);
        await review(second);

        expect(recorded(first).run).not.toBeNull();
        expect(recorded(second)).toEqual({ run: null, skip: "limit" });
        expect(h.runs.size).toBe(1);
      });

      it("a version that left review meanwhile is not marked", async () => {
        h.env.FAQ_AI_EVALUATION_REVIEW_PER_DAY = 1;
        seedRound();
        const left = seedItem({ pending: "draft" });
        seedQuestion();

        await review(left);

        expect(recorded(left)).toEqual({ run: null, skip: null });
      });

      it("the limit of the rounds a person asks for is another: it neither counts nor stops a review round", async () => {
        h.env.FAQ_AI_EVALUATION_FULL_PER_DAY = 1;
        // The organization had its full round of the day.
        seedRound({
          mode: "full",
          trigger: "requested",
          request: { state: "failed", error_code: "timeout", finished_at: DB_NOW },
        });
        const item = seedItem({ pending: "in_review" });
        seedQuestion();

        await review(item);

        expect(recorded(item).run).not.toBeNull();
        expect(h.events).not.toContain(`count-rounds:full:requested:${DAY_SECONDS}`);
      });
    });

    describe("the versions are read again, locked", () => {
      it("a version that is no longer in review, has no answer, or is of an archived item is dropped", async () => {
        const returned = seedItem({ pending: "draft" });
        const unanswered = seedItem({ pending: "in_review", change: { answer: null } });
        const archived = seedItem({ pending: "in_review" });
        storedItem(archived.itemId).archived_at = DB_NOW;
        const kept = seedItem({ pending: "in_review" });
        seedQuestion();

        expect(await review(returned, unanswered, archived, kept)).toBe(true);

        // The round carries the one that is left, and is about it alone.
        const run = theRun();
        expect(payloadOf(batchJobs()[0]!).changes.map((change) => change["version_id"])).toEqual([
          kept.versionId,
        ]);
        expect(storedRequest(run.id)).toMatchObject({
          item_id: kept.itemId,
          version_id: kept.versionId,
        });
        expect(recorded(kept)).toEqual({ run: run.id, skip: null });
        for (const dropped of [returned, unanswered, archived]) {
          expect(recorded(dropped)).toEqual({ run: null, skip: null });
        }
      });

      it("with none left, nothing happens: no row, no job, nothing recorded", async () => {
        const returned = seedItem({ pending: "draft" });
        seedQuestion();

        expect(await review(returned)).toBe(false);

        noRound();
        expect(recorded(returned)).toEqual({ run: null, skip: null });
        // Before the content version, and before any question is read.
        expect(h.events).not.toContain("read-content-version");
        expect(h.events.some((event) => event.startsWith("list-questions"))).toBe(false);
        expect(logged()[0]![1]).toMatchObject({ reason: "no_changes" });
      });

      it("a version of another organization is not this organization's to evaluate", async () => {
        const foreign = seedItem({ pending: "in_review", organizationId: OTHER_ORG });
        seedQuestion();
        expect(await review(foreign)).toBe(false);
        noRound();
        expect(recorded(foreign)).toEqual({ run: null, skip: null });
      });
    });

    it("with no question in use nothing happens, and the versions record nothing", async () => {
      const item = seedItem({ pending: "in_review" });
      seedQuestion({ active: false });
      seedQuestion({ organization_id: OTHER_ORG });

      expect(await review(item)).toBe(false);

      noRound();
      expect(recorded(item)).toEqual({ run: null, skip: null });
      // Not even the agent's configuration, which that read may create.
      expect(h.events).toEqual(["count-questions"]);
      // Said quietly: most submits are of organizations that have no test question yet.
      expect(logged()).toEqual([
        [
          "debug",
          {
            organization_id: ORG,
            kind: "ai.evaluate",
            mode: "review",
            trigger: "submit",
            changes: 1,
            reason: "no_questions",
          },
          "faq evaluation: the review round of a submit was not started",
        ],
      ]);
    });

    it("when no question fits the contract there is nothing to ask either", async () => {
      const item = seedItem({ pending: "in_review" });
      seedQuestion({ text: "q".repeat(501) });

      expect(await review(item)).toBe(false);

      noRound();
      expect(recorded(item)).toEqual({ run: null, skip: null });
      expect(h.events.at(-1)).toBe("commit");
    });

    it("with agent profiles that are not valid nothing happens, and nothing of the profiles is said", async () => {
      h.agentConfigFails = "profiles";
      const item = seedItem({ pending: "in_review" });
      seedQuestion();

      expect(await review(item)).toBe(false);

      noRound();
      expect(recorded(item)).toEqual({ run: null, skip: null });
      expect(logged()[0]![1]).toMatchObject({ reason: "agent_config_invalid" });
      expect(everythingLogged()).not.toContain(MARKER);
      expect(everythingLogged()).not.toContain("reception");
    });

    it("a change the contract does not take is left out, and its version gets no round", async () => {
      const odd = seedItem({ pending: "in_review", change: { answer: "a".repeat(4001) } });
      const good = seedItem({ pending: "in_review" });
      seedQuestion({ item_id: odd.itemId });

      await review(odd, good);

      const run = theRun();
      expect(payloadOf(batchJobs()[0]!).changes.map((change) => change["version_id"])).toEqual([
        good.versionId,
      ]);
      expect(recorded(good)).toEqual({ run: run.id, skip: null });
      expect(recorded(odd)).toEqual({ run: null, skip: null });
      // Its change is not laid over: its question is held against what is published, which is nothing.
      expect(payloadOf(batchJobs()[0]!).questions[0]).toMatchObject({ expect: "handoff" });
      // One change was carried: the round is about it.
      expect(storedRequest(run.id)).toMatchObject({ version_id: good.versionId });
    });
  });

  describe("a batch queue that is down", () => {
    it("leaves the request failed with not_queued; the version keeps the round", async () => {
      const item = seedItem({ pending: "in_review" });
      seedQuestion();
      h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${CHANGED_ANSWER}`));

      expect(await review(item)).toBe(true);

      const run = theRun();
      expect(storedRequest(run.id)).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
      });
      expect(storedVersion(item.versionId).evaluation_run_id).toBe(run.id);
      expect(logged()).toEqual([
        [
          "warn",
          { request_id: run.id, organization_id: ORG, kind: "ai.evaluate", error: "Error" },
          "faq ai: the request was not queued",
        ],
      ]);
      expect(everythingLogged()).not.toContain(MARKER);
    });
  });

  describe("never throws", () => {
    it("a write that fails leaves no round and nothing on the version, in one line with the error's class", async () => {
      for (const write of [
        "lockFaqReviewChanges",
        "insertFaqAiRequest",
        "insertFaqEvaluationRun",
        "insertFaqEvaluationResults",
        "setFaqVersionEvaluation",
      ]) {
        h.log.mockReset();
        const item = seedItem({ pending: "in_review" });
        seedQuestion();
        h.failing = write;

        expect(await review(item), write).toBe(false);

        expect(h.events.at(-1), write).toBe("rollback");
        expect(h.requests.size, write).toBe(0);
        expect(h.runs.size, write).toBe(0);
        expect(h.results, write).toEqual([]);
        expect(storedVersion(item.versionId), write).toMatchObject({
          evaluation_run_id: null,
          evaluation_skip: null,
        });
        expect(h.batchAdd, write).not.toHaveBeenCalled();
        expect(logged(), write).toEqual([
          [
            "error",
            {
              organization_id: ORG,
              kind: "ai.evaluate",
              mode: "review",
              trigger: "submit",
              changes: 1,
              item_id: item.itemId,
              version_id: item.versionId,
              error: "Error",
            },
            "faq evaluation: the review round of a submit could not be started; its changes are left with no round",
          ],
        ]);
      }
    });

    it("an organization that is gone is a line with the error's code, not an exception", async () => {
      const item = seedItem({ pending: "in_review" });
      seedQuestion();
      h.organizations.delete(ORG);

      expect(await review(item)).toBe(false);

      expect(logged()[0]![0]).toBe("error");
      expect(logged()[0]![1]).toMatchObject({ error: "AppError", code: "NOT_FOUND" });
    });

    it("when the agent configuration cannot be read at all, the same", async () => {
      h.agentConfigFails = "database";
      const item = seedItem({ pending: "in_review" });
      seedQuestion();
      expect(await review(item)).toBe(false);
      expect(logged()[0]![0]).toBe("error");
      expect(storedVersion(item.versionId).evaluation_run_id).toBeNull();
    });

    it("the turned-off mark that cannot be written is a line too", async () => {
      h.env.FAQ_AI_ENABLED = false;
      const item = seedItem({ pending: "in_review" });
      h.failing = "setFaqVersionEvaluation";
      expect(await review(item)).toBe(false);
      expect(logged()[0]![0]).toBe("error");
    });

    it("one group that fails does not stop the next", async () => {
      const items = Array.from({ length: KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS + 1 }, () =>
        seedItem({ pending: "in_review" }),
      );
      seedQuestion();
      h.failing = "insertFaqEvaluationRun";

      expect(await review(...items)).toBe(true);

      // The first fifty are left with no round; the last one has its own.
      expect(h.runs.size).toBe(1);
      expect(storedVersion(items[0]!.versionId).evaluation_run_id).toBeNull();
      expect(storedVersion(items.at(-1)!.versionId).evaluation_run_id).toBe(theRun().id);
      // Several changes: the line counts them, and names none.
      expect(logged()[0]![1]).toEqual({
        organization_id: ORG,
        kind: "ai.evaluate",
        mode: "review",
        trigger: "submit",
        changes: 50,
        error: "Error",
      });
    });
  });

  describe("a review round and a full round", () => {
    it("a full round on its way does not hold a review round back", async () => {
      seedRound({ mode: "full", trigger: "requested" });
      const item = seedItem({ pending: "in_review" });
      seedQuestion();

      expect(await review(item)).toBe(true);

      expect(h.runs.size).toBe(2);
      expect(storedVersion(item.versionId).evaluation_run_id).not.toBeNull();
      // Whether a full round is on its way is not even asked.
      expect(h.events).not.toContain("queued-round:full");
      expect(h.events).not.toContain("queued-round:review");
    });

    it("review rounds on their way do not hold a full round back, nor each other", async () => {
      const first = seedItem({ pending: "in_review" });
      const second = seedItem({ pending: "in_review" });
      seedQuestion();
      await review(first);
      await review(second);
      expect(h.runs.size).toBe(2);

      await expect(requestEvaluationRun(ORG, callerOf())).resolves.toMatchObject({
        mode: "full",
        state: "queued",
      });
      expect(h.runs.size).toBe(3);
    });
  });
});

// ----- The result of a review round -----

describe("the result of a review round", () => {
  it("fills the rows and the totals, and leaves the questions' last results and the state alone", async () => {
    h.state.set(ORG, {
      content_version: 4,
      results_content_version: 4,
      results_run_id: UNKNOWN_ID,
    });
    const item = seedItem({ published: true, pending: "in_review" });
    const worse = measured(true, { item_id: item.itemId });
    const untouched = measured(false);
    await review(item);
    const run = theRun();
    const questionsBefore = structuredClone([...h.questions.values()]);

    // The question of the change fails now; the other one was left as it was.
    expect(
      await applyAiResult(done(run.id, [answered(worse.id, false), leftAlone(untouched.id)])),
    ).toBe("applied");

    expect(storedRequest(run.id)).toMatchObject({
      state: "done",
      result_json: { questions: 2, evaluated: 1, passed: 0, measured: 2, worsened: 1 },
    });
    expect(storedRun(run.id)).toMatchObject({
      evaluated_count: 1,
      passed_before: 1,
      measured_before: 2,
      // The one left alone counts as it was before.
      passed_after: 0,
      measured_after: 2,
      worsened_count: 1,
    });
    expect(rowsOf(run.id)).toMatchObject([
      { question_id: worse.id, evaluated: true, passed: false },
      { question_id: untouched.id, evaluated: false, passed: null },
    ]);
    // Only a full round writes these two.
    expect([...h.questions.values()]).toEqual(questionsBefore);
    expect(stateOf()).toEqual({
      content_version: 4,
      results_content_version: 4,
      results_run_id: UNKNOWN_ID,
    });
    expect(h.events.some((event) => event.startsWith("keep-last-results"))).toBe(false);
    expect(h.events).not.toContain("set-results-version");
    // The version shows it.
    expect(toFaqItem(await getItem(ORG, item.itemId, callerOf())).pending!.evaluation).toEqual({
      state: "done",
      skip: null,
      run_id: run.id,
      error_code: null,
      evaluated_count: 1,
      passed_before: 1,
      measured_before: 2,
      passed_after: 0,
      measured_after: 2,
      worsened_count: 1,
    });
  });

  it("a result that leaves every question as it was is a valid one", async () => {
    const item = seedItem({ pending: "in_review" });
    const question = measured(true);
    await review(item);

    expect(await applyAiResult(done(theRun().id, [leftAlone(question.id)]))).toBe("applied");

    expect(storedRequest(theRun().id).state).toBe("done");
    expect(storedRun(theRun().id)).toMatchObject({ evaluated_count: 0, worsened_count: 0 });
  });
});

// ----- A submit -----

describe("a submit", () => {
  it("starts the review round after its commit, by who submitted, and answers the item with its evaluation on its way", async () => {
    const item = seedItem({ published: true });
    seedQuestion({ item_id: item.itemId });

    const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

    const run = theRun();
    expect(storedRequest(run.id)).toMatchObject({
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: item.itemId,
      version_id: item.versionId,
    });
    expect(payloadOf(batchJobs()[0]!).changes).toHaveLength(1);
    // The item's own transaction is over before anything of the round begins.
    const order = (name: string) => h.events.indexOf(name);
    expect(order("audit:faq.item_submitted")).toBeLessThan(order("commit"));
    expect(order("commit")).toBeLessThan(order("count-questions"));
    expect(h.events.filter((event) => event === "begin")).toHaveLength(2);
    // The answer shows the item as it is now: in review, its change being evaluated.
    const answer = toFaqItem(view);
    expect(answer).toMatchObject({ status: "published", pending_state: "in_review", revision: 2 });
    expect(answer.pending!.evaluation).toMatchObject({ state: "running", run_id: run.id });
    // The item's revision and time of change are the submit's own: the round touched neither.
    expect(storedItem(item.itemId).revision).toBe(2);
  });

  it("recording the round is not a write of content: the item's revision and the version's text stay", async () => {
    const item = seedItem({ published: true });
    seedQuestion();
    await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));
    const version = structuredClone(storedVersion(item.versionId));
    const revision = storedItem(item.itemId).revision;

    // Another round is started for the same change, later.
    h.dbNow = new Date(DB_NOW.getTime() + 60_000);
    await review(item);

    expect(storedItem(item.itemId)).toMatchObject({ revision, updated_at: DB_NOW });
    expect(storedVersion(item.versionId)).toEqual({
      ...version,
      evaluation_run_id: storedVersion(item.versionId).evaluation_run_id,
    });
    expect(storedVersion(item.versionId).evaluation_run_id).not.toBe(version.evaluation_run_id);
    expect(h.events.filter((event) => event === "touch")).toHaveLength(1);
  });

  it("with no test question in use it starts nothing, and answers what its transaction read", async () => {
    const item = seedItem();

    const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

    expect(h.runs.size).toBe(0);
    expect(toFaqItem(view).pending!.evaluation).toBeNull();
    // Nothing was recorded, so the item is not read again.
    expect(h.events.filter((event) => event === "read-item")).toHaveLength(1);
  });

  it("with the requests turned off the answer shows why no round was made", async () => {
    h.env.FAQ_AI_ENABLED = false;
    const item = seedItem();

    const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

    expect(toFaqItem(view).pending!.evaluation).toEqual({
      state: "skipped",
      skip: "ai_disabled",
      run_id: null,
      error_code: null,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });
  });

  describe("never fails because of its round", () => {
    it("a round that cannot be opened is one line; the submit stands, and the version has no round", async () => {
      const item = seedItem();
      seedQuestion();
      h.failing = "insertFaqEvaluationRun";

      const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

      expect(toFaqItem(view)).toMatchObject({ status: "in_review", revision: 2 });
      expect(toFaqItem(view).pending!.evaluation).toBeNull();
      expect(storedVersion(item.versionId)).toMatchObject({
        state: "in_review",
        evaluation_run_id: null,
        evaluation_skip: null,
      });
      expect(h.audits.map((audit) => audit.event.action)).toEqual(["faq.item_submitted"]);
      expect(logged()).toHaveLength(1);
      expect(logged()[0]![0]).toBe("error");
      expect(everythingLogged()).not.toContain(MARKER);
    });

    it("a queue that is down leaves the round failed, and the submit answered", async () => {
      const item = seedItem();
      seedQuestion();
      h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));

      const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

      expect(toFaqItem(view).pending!.evaluation).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        run_id: theRun().id,
      });
    });

    it("an item that cannot be read again is answered as its transaction read it", async () => {
      const item = seedItem();
      seedQuestion();
      // The reads of the submit's own transaction work; the one after the round does not.
      const queued = vi.spyOn(h.events, "push");
      queued.mockImplementation(function (this: string[], ...items: string[]) {
        if (items[0] === "add-batch:ai.evaluate") h.failing = "readFaqItem";
        return Array.prototype.push.apply(this, items);
      });

      const view = await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));

      queued.mockRestore();
      expect(h.failing).toBeNull();
      expect(toFaqItem(view)).toMatchObject({ status: "in_review", revision: 2 });
      // The round is there all the same.
      expect(storedVersion(item.versionId).evaluation_run_id).toBe(theRun().id);
      expect(logged().at(-1)).toEqual([
        "warn",
        { organization_id: ORG, item_id: item.itemId, error: "Error" },
        "faq evaluation: the item could not be read again after its review round; the answer shows it as it was submitted",
      ]);
    });
  });

  it("a submit that is refused starts nothing", async () => {
    const item = seedItem({ pending: "in_review" });
    seedQuestion();
    // Already in review.
    await expect(
      transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator")),
    ).rejects.toMatchObject({ code: "FAQ_INVALID_STATE" });
    await expect(
      transitionItem(ORG, seedItem().itemId, "submit", 7, callerOf("operator")),
    ).rejects.toMatchObject({ code: "FAQ_VERSION_CONFLICT" });
    expect(h.runs.size).toBe(0);
    expect(h.events).not.toContain("count-questions");
  });

  it("no other transition starts a round", async () => {
    seedQuestion();
    const returned = seedItem({ pending: "in_review" });
    await transitionItem(ORG, returned.itemId, "return_to_draft", 1, callerOf("operator"));
    const discarded = seedItem({ published: true });
    await transitionItem(ORG, discarded.itemId, "discard_change", 1, callerOf("operator"));
    const archived = seedItem({ pending: "in_review" });
    await transitionItem(ORG, archived.itemId, "archive", 1, callerOf());
    expect(h.runs.size).toBe(0);
    expect(h.events).not.toContain("count-questions");
  });
});

// ----- A bulk submit -----

describe("a bulk submit", () => {
  const target = (item: SeededItem, revision = 1) => ({
    item_id: item.itemId,
    base_revision: revision,
  });

  it("starts one round for the batch, after every item, with the changes that were submitted, in the order of the request", async () => {
    const first = seedItem();
    const stale = seedItem();
    const second = seedItem({ published: true });
    const alreadyInReview = seedItem({ pending: "in_review" });
    seedQuestion();

    const { results } = await bulkTransition(
      ORG,
      "submit",
      [target(first), target(stale, 9), target(second), target(alreadyInReview)],
      callerOf("operator"),
    );

    expect(results.map((result) => [result.ok, result.error_code])).toEqual([
      [true, null],
      [false, "FAQ_VERSION_CONFLICT"],
      [true, null],
      [false, "FAQ_INVALID_STATE"],
    ]);
    // One round, of the two that went to review now.
    const run = theRun();
    expect(payloadOf(batchJobs()[0]!).changes.map((change) => change["version_id"])).toEqual([
      first.versionId,
      second.versionId,
    ]);
    expect(storedRequest(run.id)).toMatchObject({
      item_id: null,
      version_id: null,
      requested_by_type: "user",
      requested_by_id: USER_ID,
    });
    expect(storedVersion(first.versionId).evaluation_run_id).toBe(run.id);
    expect(storedVersion(second.versionId).evaluation_run_id).toBe(run.id);
    // The one that was in review before this request is not this request's to evaluate.
    expect(storedVersion(alreadyInReview.versionId).evaluation_run_id).toBeNull();
    // After the whole batch: every submit is committed before the round is opened.
    const lastSubmit = h.events.lastIndexOf("audit:faq.item_submitted");
    expect(h.events.indexOf("count-questions")).toBeGreaterThan(lastSubmit);
    expect(h.events.filter((event) => event === "count-questions")).toHaveLength(1);
    // An item's result says nothing of the round.
    expect(results.every((result) => result.evaluation === null)).toBe(true);
  });

  it("fifty-one changes are two rounds; a hundred and twenty are three", async () => {
    seedQuestion();
    const items = Array.from({ length: 51 }, () => seedItem());
    await bulkTransition(
      ORG,
      "submit",
      items.map((item) => target(item)),
      callerOf("operator"),
    );
    expect(batchJobs().map((job) => payloadOf(job).changes.length)).toEqual([50, 1]);

    h.batchAdd.mockClear();
    const more = Array.from({ length: 120 }, () => seedItem());
    await bulkTransition(
      ORG,
      "submit",
      more.map((item) => target(item)),
      callerOf("operator"),
    );
    expect(batchJobs().map((job) => payloadOf(job).changes.length)).toEqual([50, 50, 20]);
  });

  it("a batch in which nothing was submitted starts nothing", async () => {
    seedQuestion();
    const { results } = await bulkTransition(
      ORG,
      "submit",
      [target(seedItem(), 9)],
      callerOf("operator"),
    );
    expect(results[0]).toMatchObject({ ok: false });
    expect(h.events).not.toContain("count-questions");
  });

  it("a round that cannot be opened never fails the batch", async () => {
    const item = seedItem();
    seedQuestion();
    h.failing = "insertFaqAiRequest";

    const { results } = await bulkTransition(ORG, "submit", [target(item)], callerOf("operator"));

    expect(results).toEqual([
      { item_id: item.itemId, ok: true, error_code: null, revision: 2, evaluation: null },
    ]);
    expect(storedVersion(item.versionId).state).toBe("in_review");
    expect(logged()[0]![0]).toBe("error");
  });

  it("a batch stopped by an unexpected error still starts the round of what was submitted", async () => {
    const first = seedItem();
    const second = seedItem();
    seedQuestion();
    // The second item's write fails: not an error of the item, so the batch stops.
    let touches = 0;
    const counting = vi.spyOn(h.events, "push");
    counting.mockImplementation(function (this: string[], ...items: string[]) {
      if (items[0] === "touch" && ++touches === 1) h.failing = "touchFaqItem";
      return Array.prototype.push.apply(this, items);
    });

    await expect(
      bulkTransition(ORG, "submit", [target(first), target(second)], callerOf("operator")),
    ).rejects.toThrow("the database is not there");

    counting.mockRestore();
    expect(storedVersion(first.versionId)).toMatchObject({
      state: "in_review",
      evaluation_run_id: theRun().id,
    });
    expect(storedVersion(second.versionId).state).toBe("draft");
  });

  it("a bulk archive and a bulk publish start none", async () => {
    seedQuestion();
    const item = seedItem({ pending: "in_review" });
    await bulkTransition(ORG, "archive", [target(item)], callerOf());
    expect(h.runs.size).toBe(0);
    expect(h.events).not.toContain("count-questions");
  });
});

// ----- A return to draft -----

describe("a return to draft", () => {
  it("clears the round the version recorded, in its own transaction; the round stays, attached to no version", async () => {
    const item = seedItem();
    seedQuestion();
    await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));
    const run = theRun();
    h.events.length = 0;

    const view = await transitionItem(ORG, item.itemId, "return_to_draft", 2, callerOf("operator"));

    expect(storedVersion(item.versionId)).toMatchObject({
      state: "draft",
      evaluation_run_id: null,
      evaluation_skip: null,
    });
    expect(toFaqItem(view).pending!.evaluation).toBeNull();
    // In the transition's transaction, with the state.
    expect(h.events).toEqual([
      "begin",
      "lock-item",
      "set-version-state:draft",
      "touch",
      "read-item",
      "audit:faq.item_returned_to_draft",
      "commit",
    ]);
    // The round that was running ends by itself.
    expect(storedRequest(run.id).state).toBe("queued");
    expect(h.runs.size).toBe(1);
    expect([...h.versions.values()].some((version) => version.evaluation_run_id === run.id)).toBe(
      false,
    );
  });

  it("clears the reason no round was made, too", async () => {
    h.env.FAQ_AI_ENABLED = false;
    const item = seedItem();
    await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));
    expect(storedVersion(item.versionId).evaluation_skip).toBe("ai_disabled");

    await transitionItem(ORG, item.itemId, "return_to_draft", 2, callerOf("operator"));

    expect(storedVersion(item.versionId).evaluation_skip).toBeNull();
  });

  it("submitting again starts another round", async () => {
    const item = seedItem();
    seedQuestion();
    await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));
    const first = theRun().id;
    await transitionItem(ORG, item.itemId, "return_to_draft", 2, callerOf("operator"));

    const view = await transitionItem(ORG, item.itemId, "submit", 3, callerOf("operator"));

    expect(h.runs.size).toBe(2);
    const second = storedVersion(item.versionId).evaluation_run_id!;
    expect(second).not.toBe(first);
    expect(toFaqItem(view).pending!.evaluation).toMatchObject({ state: "running", run_id: second });
  });

  it("the result of the round left behind is applied to its rows, and to no version", async () => {
    const item = seedItem();
    const question = measured(true, { item_id: item.itemId });
    await transitionItem(ORG, item.itemId, "submit", 1, callerOf("operator"));
    const run = theRun();
    await transitionItem(ORG, item.itemId, "return_to_draft", 2, callerOf("operator"));

    expect(await applyAiResult(done(run.id, [answered(question.id, false)]))).toBe("applied");

    expect(storedRun(run.id)).toMatchObject({ worsened_count: 1 });
    expect(toFaqItem(await getItem(ORG, item.itemId, callerOf())).pending!.evaluation).toBeNull();
  });
});

// ----- The confirmation to publish -----

describe("the confirmation to publish", () => {
  /** An item in review, published once before, in an organization with a question in use. */
  function inReview(): SeededItem {
    const item = seedItem({ published: true, pending: "in_review" });
    seedQuestion({ item_id: item.itemId });
    return item;
  }

  const publish = (item: SeededItem, confirm?: boolean) =>
    transitionItem(
      ORG,
      item.itemId,
      "publish",
      1,
      callerOf(),
      confirm === undefined ? {} : { confirmEvaluation: confirm },
    );

  /** Nothing of a publication was written. */
  const nothingPublished = (item: SeededItem) => {
    expect(storedVersion(item.versionId).state).toBe("in_review");
    expect(storedVersion(item.publishedId!).state).toBe("published");
    expect(storedItem(item.itemId).revision).toBe(1);
    expect(h.audits).toEqual([]);
    expect(stateOf()).toBeUndefined();
    expect(h.events.at(-1)).toBe("rollback");
  };

  const published = (item: SeededItem) => {
    expect(storedVersion(item.versionId).state).toBe("published");
    expect(storedVersion(item.publishedId!).state).toBe("superseded");
    expect(storedItem(item.itemId).revision).toBe(2);
  };

  describe("asks for it, in the four states", () => {
    it("missing: the version has no round", async () => {
      const item = inReview();

      const err = await rejection(publish(item));

      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
        httpStatus: 409,
        details: { state: "missing", run_id: null, worsened_count: 0, question_ids: [] },
      });
      expect(Object.keys(err.details!)).toEqual([
        "state",
        "run_id",
        "worsened_count",
        "question_ids",
      ]);
      nothingPublished(item);
    });

    it("missing, whatever the reason no round was made", async () => {
      for (const skip of ["limit", "ai_disabled"] as const) {
        const item = inReview();
        storedVersion(item.versionId).evaluation_skip = skip;
        expect((await rejection(publish(item))).details).toEqual({
          state: "missing",
          run_id: null,
          worsened_count: 0,
          question_ids: [],
        });
      }
    });

    it("missing: a draft published without ever going to review", async () => {
      const item = seedItem({ published: true });
      seedQuestion();
      expect((await rejection(publish(item))).details).toMatchObject({ state: "missing" });
    });

    it("running: the round's request is still on the queue", async () => {
      const item = inReview();
      const round = roundOf(item, { state: "queued" });

      const err = await rejection(publish(item));

      expect(err.details).toEqual({
        state: "running",
        run_id: round.id,
        worsened_count: 0,
        question_ids: [],
      });
      nothingPublished(item);
    });

    it("failed: the round ended with no result, whatever the code", async () => {
      for (const error_code of ["timeout", "not_queued", "llm_failed"]) {
        const item = inReview();
        const round = roundOf(item, { state: "failed", request: { error_code } });
        expect((await rejection(publish(item))).details, error_code).toEqual({
          state: "failed",
          run_id: round.id,
          worsened_count: 0,
          question_ids: [],
        });
      }
    });

    it("worse: the round shows questions that passed before and fail with the change, named in the questions' own order", async () => {
      const item = inReview();
      const first = measured(true);
      const stillFailing = measured(false);
      const second = measured(true);
      const stillPassing = measured(true);
      const round = roundOf(item, {
        worsened_count: 2,
        questions: [
          // Seeded out of order: the answer follows the questions' own.
          { id: second.id, before: true, passed: false },
          { id: stillFailing.id, before: false, passed: false },
          { id: first.id, before: true, passed: false },
          { id: stillPassing.id, before: true, passed: true },
        ],
      });

      const err = await rejection(publish(item));

      expect(err.details).toEqual({
        state: "worse",
        run_id: round.id,
        worsened_count: 2,
        question_ids: [first.id, second.id],
      });
      nothingPublished(item);
    });

    it("names at most fifty questions; the count is the round's", async () => {
      const item = inReview();
      const many = Array.from({ length: 53 }, () => measured(true));
      const round = roundOf(item, {
        worsened_count: 53,
        questions: many.map((question) => ({ id: question.id, before: true, passed: false })),
      });

      const err = await rejection(publish(item));

      expect(err.details).toMatchObject({ run_id: round.id, worsened_count: 53 });
      expect(err.details!["question_ids"]).toEqual(many.slice(0, 50).map((q) => q.id));
      expect(h.events).toContain("list-worsened:50");
    });

    it("says ids and counts only: no text of a question, an answer or a sentence anywhere in the error", async () => {
      const item = inReview();
      const worsened = measured(true);
      roundOf(item, {
        worsened_count: 1,
        questions: [{ id: worsened.id, before: true, passed: false }],
      });

      const err = await rejection(publish(item));

      expect(storedQuestion(worsened.id).text).toContain(MARKER);
      expect(saidBy(err)).not.toContain(MARKER);
      expect(everythingLogged()).not.toContain(MARKER);
      expect(err.message).toBe(
        "The evaluation of this change asks for a confirmation before it is published",
      );
    });

    it("confirm_evaluation false is the same as leaving it out", async () => {
      const item = inReview();
      expect((await rejection(publish(item, false))).code).toBe(
        "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
      );
      nothingPublished(item);
    });
  });

  describe("asks for nothing", () => {
    it("a done round with nothing worse", async () => {
      const item = inReview();
      roundOf(item, { worsened_count: 0, evaluated_count: 1 });

      await publish(item);

      published(item);
      // The questions that got worse are not even read.
      expect(h.events.some((event) => event.startsWith("list-worsened"))).toBe(false);
    });

    it("with the requests turned off, whatever the round says", async () => {
      h.env.FAQ_AI_ENABLED = false;
      const missing = inReview();
      await publish(missing);
      published(missing);

      const worse = inReview();
      roundOf(worse, { worsened_count: 3 });
      await publish(worse);
      published(worse);
      // Nothing of the evaluation is read for it.
      expect(h.events).not.toContain("count-questions");
    });

    it("with no test question in use in the organization", async () => {
      const item = seedItem({ published: true, pending: "in_review" });
      seedQuestion({ active: false });
      seedQuestion({ organization_id: OTHER_ORG });

      await publish(item);

      published(item);
      expect(h.audits[0]!.event.after).not.toHaveProperty("evaluation");
    });
  });

  describe("is asked after every refusal of the item's own, and before anything is written", () => {
    it("a stale revision, a state that does not allow it and a missing answer come first", async () => {
      const item = inReview();
      await expect(
        transitionItem(ORG, item.itemId, "publish", 7, callerOf()),
      ).rejects.toMatchObject({ code: "FAQ_VERSION_CONFLICT" });

      const nothingPending = seedItem({ published: true, pending: "in_review" });
      storedVersion(nothingPending.versionId).state = "discarded";
      await expect(publish(nothingPending)).rejects.toMatchObject({ code: "FAQ_INVALID_STATE" });

      const unanswered = seedItem({ pending: "in_review", change: { answer: null } });
      await expect(publish(unanswered)).rejects.toMatchObject({ code: "FAQ_ANSWER_REQUIRED" });
      // None of them looked at the evaluation.
      expect(h.events).not.toContain("count-questions");
    });

    it("the refusal comes before any write of the publication", async () => {
      const item = inReview();
      await rejection(publish(item));
      expect(h.events).toEqual([
        "begin",
        "lock-organization",
        // Read with no lock first: a publication learns here which items it
        // has to lock together with its own.
        "read-item",
        "lock-item",
        "count-questions",
        "rollback",
      ]);
    });

    it("needs who may publish: an operator is refused before anything is read", async () => {
      const item = inReview();
      await expect(
        transitionItem(ORG, item.itemId, "publish", 1, callerOf("operator"), {
          confirmEvaluation: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(h.events).toEqual([]);
    });
  });

  describe("with the confirmation, the publication goes on and the audit trail says what was confirmed", () => {
    it("missing", async () => {
      const item = inReview();

      const view = await publish(item, true);

      published(item);
      expect(toFaqItem(view)).toMatchObject({ status: "published", revision: 2 });
      expect(h.audits).toHaveLength(1);
      expect(h.audits[0]).toMatchObject({
        author: USER,
        event: {
          organizationId: ORG,
          entityType: "faq_item",
          entityId: item.itemId,
          action: "faq.item_published",
          before: {
            status: "published",
            revision: 1,
            published_version_id: item.publishedId,
            pending_version_id: item.versionId,
          },
          after: {
            status: "published",
            revision: 2,
            published_version_id: item.versionId,
            pending_version_id: null,
            evaluation: {
              confirmed: true,
              state: "missing",
              run_id: null,
              worsened_count: 0,
              questions: [],
            },
          },
        },
      });
    });

    it("running and failed: the round, and no question", async () => {
      for (const state of ["queued", "failed"] as const) {
        h.audits.length = 0;
        const item = inReview();
        const round = roundOf(item, { state });

        await publish(item, true);

        published(item);
        expect(h.audits[0]!.event.after!["evaluation"], state).toEqual({
          confirmed: true,
          state: state === "queued" ? "running" : "failed",
          run_id: round.id,
          worsened_count: 0,
          questions: [],
        });
      }
    });

    it("worse: the questions that got worse, each with its id and its text, at most fifty", async () => {
      const item = inReview();
      const first = measured(true);
      const second = measured(true);
      const round = roundOf(item, {
        worsened_count: 2,
        questions: [
          { id: first.id, before: true, passed: false },
          { id: second.id, before: true, passed: false },
        ],
      });

      await publish(item, true);

      published(item);
      expect(h.audits[0]!.event.after!["evaluation"]).toEqual({
        confirmed: true,
        state: "worse",
        run_id: round.id,
        worsened_count: 2,
        // The audit trail of the organization holds its texts.
        questions: [
          { id: first.id, text: first.text },
          { id: second.id, text: second.text },
        ],
      });
      // And nothing of it is logged.
      expect(everythingLogged()).not.toContain(MARKER);
    });

    it("when nothing needed confirming the confirmation is ignored, and the event gains nothing", async () => {
      const item = inReview();
      roundOf(item, { worsened_count: 0 });

      await publish(item, true);

      published(item);
      expect(h.audits[0]!.event.after).toEqual({
        status: "published",
        revision: 2,
        published_version_id: item.versionId,
        pending_version_id: null,
      });
    });

    it("a staff member's confirmation is recorded with the reason, as any staff write", async () => {
      const item = inReview();
      const staff: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_support" };

      await transitionItem(
        ORG,
        item.itemId,
        "publish",
        1,
        callerOf("admin", staff, "Asked by the owner"),
        {
          confirmEvaluation: true,
        },
      );

      expect(h.audits[0]).toMatchObject({
        author: staff,
        event: { reason: "Asked by the owner", after: { evaluation: { confirmed: true } } },
      });
    });
  });

  describe("a bulk publish", () => {
    const target = (item: SeededItem) => ({ item_id: item.itemId, base_revision: 1 });

    it("without the confirmation: each item that needs one is refused with what to confirm, and the others go on", async () => {
      const fine = inReview();
      roundOf(fine, { worsened_count: 0 });
      const missing = seedItem({ published: true, pending: "in_review" });
      const worse = seedItem({ published: true, pending: "in_review" });
      const worsened = measured(true);
      const round = roundOf(worse, {
        worsened_count: 1,
        questions: [{ id: worsened.id, before: true, passed: false }],
      });

      const bulk = await bulkTransition(
        ORG,
        "publish",
        [target(fine), target(missing), target(worse)],
        callerOf(),
      );

      expect(bulk.results).toEqual([
        { item_id: fine.itemId, ok: true, error_code: null, revision: 2, evaluation: null },
        {
          item_id: missing.itemId,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          evaluation: { state: "missing", run_id: null, worsened_count: 0, question_ids: [] },
        },
        {
          item_id: worse.itemId,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          evaluation: {
            state: "worse",
            run_id: round.id,
            worsened_count: 1,
            question_ids: [worsened.id],
          },
        },
      ]);
      expect(storedVersion(fine.versionId).state).toBe("published");
      expect(storedVersion(missing.versionId).state).toBe("in_review");
      expect(storedVersion(worse.versionId).state).toBe("in_review");
      // The answer of the route carries it as it is, and no text.
      const answer = toFaqBulkResult(bulk);
      expect(answer.results[2]!.evaluation).toEqual(bulk.results[2]!.evaluation);
      expect(JSON.stringify(answer)).not.toContain(MARKER);
    });

    it("with the confirmation, for every item of the request: all are published, each event says what was confirmed", async () => {
      const missing = inReview();
      const running = seedItem({ published: true, pending: "in_review" });
      const round = roundOf(running, { state: "queued" });

      const bulk = await bulkTransition(
        ORG,
        "publish",
        [target(missing), target(running)],
        callerOf(),
        {
          confirmEvaluation: true,
        },
      );

      expect(bulk.results.map((result) => [result.ok, result.evaluation])).toEqual([
        [true, null],
        [true, null],
      ]);
      expect(h.audits.map((audit) => audit.event.after!["evaluation"])).toEqual([
        { confirmed: true, state: "missing", run_id: null, worsened_count: 0, questions: [] },
        { confirmed: true, state: "running", run_id: round.id, worsened_count: 0, questions: [] },
      ]);
    });

    it("any other refusal of an item has no evaluation to show", async () => {
      const item = inReview();
      const bulk = await bulkTransition(
        ORG,
        "publish",
        [{ item_id: item.itemId, base_revision: 9 }],
        callerOf(),
      );
      expect(bulk.results).toEqual([
        {
          item_id: item.itemId,
          ok: false,
          error_code: "FAQ_VERSION_CONFLICT",
          revision: null,
          evaluation: null,
        },
      ]);
    });

    it("the confirmation is refused with another action, naming the field, before anything runs", async () => {
      const item = seedItem();
      for (const action of ["submit", "archive"] as const) {
        for (const confirmEvaluation of [true, false]) {
          const err = await rejection(
            bulkTransition(ORG, action, [target(item)], callerOf(), { confirmEvaluation }),
          );
          expect(err, `${action} ${confirmEvaluation}`).toMatchObject({
            code: "INVALID_INPUT",
            httpStatus: 400,
            details: { field: "confirm_evaluation" },
          });
        }
      }
      expect(h.events).toEqual([]);
      expect(storedVersion(item.versionId).state).toBe("draft");
    });
  });
});

// ----- After a publication: promoting the results of its round -----

describe("a publication promotes the results of its round", () => {
  /**
   * A change in review whose round is done: asked at the content version of
   * now (4), over three questions. `fixed` failed before and passes with the
   * change, `broken` passed before and fails with it, and `untouched` was
   * left as it was.
   */
  function promotable(over: Parameters<typeof roundOf>[1] = {}) {
    h.state.set(ORG, {
      content_version: 4,
      results_content_version: 4,
      results_run_id: UNKNOWN_ID,
    });
    const item = seedItem({ published: true, pending: "in_review" });
    const fixed = measured(false, { item_id: item.itemId });
    const broken = measured(true);
    const untouched = measured(true);
    const round = roundOf(item, {
      content_version: 4,
      evaluated_count: 2,
      worsened_count: 1,
      questions: [
        { id: fixed.id, before: false, passed: true },
        { id: broken.id, before: true, passed: false },
        { id: untouched.id, before: true, passed: null },
      ],
      ...over,
    });
    return { item, round, fixed, broken, untouched };
  }

  const publish = (item: SeededItem) =>
    transitionItem(ORG, item.itemId, "publish", 1, callerOf(), { confirmEvaluation: true });

  /** No question took a result, and the state is as the publication's own step left it. */
  const nothingPromoted = (questions: FaqEvaluationQuestionRow[], results: StoredState) => {
    for (const question of questions) {
      expect(storedQuestion(question.id)).toEqual({ ...question, item: null });
    }
    expect(stateOf()).toEqual(results);
    expect(h.events.some((event) => event.startsWith("keep-last-results"))).toBe(false);
    expect(h.events).not.toContain("set-results-version");
  };

  it("each question the round evaluated takes its result, and the last results stay current, of this round", async () => {
    const { item, round, fixed, broken, untouched } = promotable();
    h.dbNow = new Date(DB_NOW.getTime() + 3_600_000);

    await publish(item);

    expect(storedVersion(item.versionId).state).toBe("published");
    expect(storedQuestion(fixed.id)).toMatchObject({
      last_run_id: round.id,
      last_passed: true,
      last_outcome: "answered",
      last_evaluated_at: h.dbNow,
    });
    // A question that got worse shows as failed: the confirmation changes nothing of this.
    expect(storedQuestion(broken.id)).toMatchObject({ last_run_id: round.id, last_passed: false });
    // What the round did not evaluate keeps what it had.
    expect(storedQuestion(untouched.id)).toMatchObject({
      last_run_id: UNKNOWN_ID,
      last_passed: true,
      last_evaluated_at: MEASURED,
    });
    // Not a change to a question.
    for (const question of [fixed, broken, untouched]) {
      expect(storedQuestion(question.id).updated_at).toEqual(CHANGED);
    }
    // The results are of what is published now.
    expect(stateOf()).toEqual({
      content_version: 5,
      results_content_version: 5,
      results_run_id: round.id,
    });
  });

  it("reads the organization's state before raising the content version, in the publication's transaction", async () => {
    const { item } = promotable();

    await publish(item);

    const order = (name: string) => h.events.indexOf(name);
    expect(order("read-state")).toBeGreaterThan(order("set-version-state:published"));
    expect(order("read-state")).toBeLessThan(order("bump-content-version"));
    expect(order("bump-content-version")).toBeLessThan(order("keep-last-results:unchanged-since"));
    expect(order("keep-last-results:unchanged-since")).toBeLessThan(order("set-results-version"));
    expect(order("set-results-version")).toBeLessThan(order("commit"));
    expect(h.events.filter((event) => event === "begin")).toHaveLength(1);
  });

  it("a round with nothing worse needs no confirmation and is promoted the same", async () => {
    h.state.set(ORG, { content_version: 4, results_content_version: 4, results_run_id: null });
    const item = seedItem({ published: true, pending: "in_review" });
    const fixed = measured(false, { item_id: item.itemId });
    const round = roundOf(item, {
      content_version: 4,
      evaluated_count: 1,
      worsened_count: 0,
      questions: [{ id: fixed.id, before: false, passed: true }],
    });

    await transitionItem(ORG, item.itemId, "publish", 1, callerOf());

    expect(storedQuestion(fixed.id)).toMatchObject({ last_run_id: round.id, last_passed: true });
    expect(stateOf()).toEqual({
      content_version: 5,
      results_content_version: 5,
      results_run_id: round.id,
    });
  });

  it("a question changed after the round finished keeps what it has: what was measured is no longer its", async () => {
    const { item, round, fixed, broken } = promotable();
    // Changed a minute after the round's request finished.
    storedQuestion(broken.id).updated_at = new Date(DB_NOW.getTime() + 60_000);
    const changed = structuredClone(storedQuestion(broken.id));

    await publish(item);

    expect(storedQuestion(broken.id)).toEqual(changed);
    expect(storedQuestion(fixed.id).last_run_id).toBe(round.id);
    // The others' results are still of what is published now.
    expect(stateOf()).toMatchObject({ results_content_version: 5, results_run_id: round.id });
  });

  describe("promotes nothing", () => {
    it("a round of two changes: it measured both, and only one is published", async () => {
      const { item, fixed, broken, untouched } = promotable({ request: { version_id: null } });

      await publish(item);

      nothingPromoted([fixed, broken, untouched], {
        content_version: 5,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });
      // Not a candidate: the state is not even read.
      expect(h.events).not.toContain("read-state");
    });

    it("something published between the round and this publication", async () => {
      const { item, fixed, broken, untouched } = promotable();
      // Another item was published since: the content version moved from 4 to 5.
      h.state.set(ORG, {
        content_version: 5,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });

      await publish(item);

      nothingPromoted([fixed, broken, untouched], {
        content_version: 6,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });
    });

    it("a round that is not done: still on its way, or failed", async () => {
      for (const state of ["queued", "failed"] as const) {
        h.questions.clear();
        h.events.length = 0;
        const { item, fixed, broken, untouched } = promotable({ state });

        await publish(item);

        nothingPromoted([fixed, broken, untouched], {
          content_version: 5,
          results_content_version: 4,
          results_run_id: UNKNOWN_ID,
        });
      }
    });

    it("no round at all", async () => {
      h.state.set(ORG, {
        content_version: 4,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });
      const item = seedItem({ published: true, pending: "in_review" });
      const question = measured(true, { item_id: item.itemId });

      await publish(item);

      nothingPromoted([question], {
        content_version: 5,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });
    });

    it("a write that landed while the publication was written: the content version moved by more than this publication", async () => {
      const { item, fixed, broken, untouched } = promotable();
      // An archiving of another item lands between the read of the state and this publication's step.
      const landing = vi.spyOn(h.events, "push");
      landing.mockImplementation(function (this: string[], ...items: string[]) {
        if (items[0] === "read-state") {
          queueMicrotask(() => {
            h.state.get(ORG)!.content_version += 1;
          });
        }
        return Array.prototype.push.apply(this, items);
      });

      await publish(item);

      landing.mockRestore();
      nothingPromoted([fixed, broken, untouched], {
        content_version: 6,
        results_content_version: 4,
        results_run_id: UNKNOWN_ID,
      });
    });
  });

  it("results that were already older than what is published: the questions take theirs, and the state is not touched", async () => {
    const { item, round, fixed } = promotable();
    h.state.set(ORG, {
      content_version: 4,
      results_content_version: 3,
      results_run_id: UNKNOWN_ID,
    });

    await publish(item);

    expect(storedQuestion(fixed.id)).toMatchObject({ last_run_id: round.id, last_passed: true });
    expect(stateOf()).toEqual({
      content_version: 5,
      results_content_version: 3,
      results_run_id: UNKNOWN_ID,
    });
    expect(h.events).not.toContain("set-results-version");
  });

  it("an organization that holds no results yet: the questions take theirs, and it still holds none", async () => {
    const { item, round, fixed } = promotable({ content_version: 0 });
    h.state.clear();

    await publish(item);

    expect(storedQuestion(fixed.id).last_run_id).toBe(round.id);
    expect(stateOf()).toEqual({
      content_version: 1,
      results_content_version: null,
      results_run_id: null,
    });
  });

  it("when the promotion cannot be written the publication is undone", async () => {
    for (const write of ["keepFaqEvaluationLastResults", "setFaqEvaluationResultsVersion"]) {
      h.questions.clear();
      const { item, fixed } = promotable();
      h.failing = write;

      await expect(publish(item), write).rejects.toThrow("the database is not there");

      expect(storedVersion(item.versionId).state, write).toBe("in_review");
      expect(storedQuestion(fixed.id).last_run_id, write).toBe(UNKNOWN_ID);
      expect(stateOf(), write).toMatchObject({ content_version: 4, results_content_version: 4 });
    }
  });

  it("an archiving raises the content version and promotes nothing", async () => {
    const { item, fixed, broken, untouched } = promotable();

    await transitionItem(ORG, item.itemId, "archive", 1, callerOf());

    nothingPromoted([fixed, broken, untouched], {
      content_version: 5,
      results_content_version: 4,
      results_run_id: UNKNOWN_ID,
    });
    expect(h.events).not.toContain("read-state");
  });
});

// ----- What a version shows of its evaluation -----

describe("the evaluation of a change on the version", () => {
  it("the item shows it on its pending and on its published version; the versions list shows it on each", async () => {
    const item = seedItem({ published: true, pending: "in_review" });
    // The published version was evaluated when it went to review, and that round is done.
    const earlier = seedRound({
      evaluated_count: 4,
      passed_before: 3,
      measured_before: 4,
      passed_after: 4,
      measured_after: 4,
      worsened_count: 0,
      request: { state: "done", result_json: {}, finished_at: DB_NOW },
    });
    storedVersion(item.publishedId!).evaluation_run_id = earlier.id;
    const running = roundOf(item, { state: "queued" });

    const shown = toFaqItem(await getItem(ORG, item.itemId, callerOf("operator")));

    const none = {
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    };
    expect(shown.pending!.evaluation).toEqual({
      state: "running",
      skip: null,
      run_id: running.id,
      error_code: null,
      ...none,
    });
    expect(shown.published!.evaluation).toEqual({
      state: "done",
      skip: null,
      run_id: earlier.id,
      error_code: null,
      evaluated_count: 4,
      passed_before: 3,
      measured_before: 4,
      passed_after: 4,
      measured_after: 4,
      worsened_count: 0,
    });

    const { versions } = toFaqVersionList(
      await listVersions(ORG, item.itemId, callerOf("operator")),
    );
    expect(versions.map((version) => version.evaluation?.state ?? null)).toEqual([
      "running",
      "done",
    ]);
  });

  it("failed with the request's code, skipped with the reason, and nothing with neither", async () => {
    seedQuestion();
    const failed = seedItem({ pending: "in_review" });
    roundOf(failed, { state: "failed", request: { error_code: "llm_failed" } });
    const skipped = seedItem({ pending: "in_review" });
    storedVersion(skipped.versionId).evaluation_skip = "limit";
    const neither = seedItem({ pending: "in_review" });

    const pendingOf = async (item: SeededItem) =>
      toFaqItem(await getItem(ORG, item.itemId, callerOf("operator"))).pending!.evaluation;

    expect(await pendingOf(failed)).toMatchObject({
      state: "failed",
      error_code: "llm_failed",
      skip: null,
    });
    expect(await pendingOf(skipped)).toMatchObject({
      state: "skipped",
      skip: "limit",
      run_id: null,
      error_code: null,
    });
    expect(await pendingOf(neither)).toBeNull();
  });

  it("a version that names a round that is no longer there shows none", async () => {
    const item = seedItem({ pending: "in_review" });
    storedVersion(item.versionId).evaluation_run_id = UNKNOWN_ID;
    expect(
      toFaqItem(await getItem(ORG, item.itemId, callerOf("operator"))).pending!.evaluation,
    ).toBeNull();
    // And a publication asks for it as for one that never ran.
    seedQuestion();
    expect(
      (await rejection(transitionItem(ORG, item.itemId, "publish", 1, callerOf()))).details,
    ).toMatchObject({ state: "missing", run_id: null });
  });

  it("a published version keeps the round it was published with", async () => {
    const item = seedItem({ published: true, pending: "in_review" });
    seedQuestion();
    const round = roundOf(item, { worsened_count: 0, evaluated_count: 1 });

    const view = await transitionItem(ORG, item.itemId, "publish", 1, callerOf());

    expect(toFaqItem(view).published!.evaluation).toMatchObject({
      state: "done",
      run_id: round.id,
      evaluated_count: 1,
    });
    expect(toFaqItem(view).pending).toBeNull();
  });
});
