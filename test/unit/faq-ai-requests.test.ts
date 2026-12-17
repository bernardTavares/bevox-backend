/**
 * Unit — the FAQ requests that call a language model on the harness
 * (src/modules/faq/ai-requests.ts): the limit of a kind and when to try
 * again, what each request carries, the request row and its job, the result
 * of the harness, the validation written on a version, and the deadline.
 * Then the triage, which the system opens: one in flight per organization,
 * the day's limit, its job, its result, and the next one after it. Then the
 * generation of test questions, which a person asks for: the day's limit,
 * one in flight per organization, its job on the batch queue, its result.
 *
 * The repository is replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store back
 * when it fails, the queue by a stand-in, and the logger by a recorder. The
 * statements themselves are checked in test/unit/faq-ai-repository.test.ts,
 * and all of it against a real Postgres and Redis in
 * test/integration/faq-ai-requests.test.ts.
 *
 * The triage's own part (`triage.ts`: which search is next, and what a done
 * result changes) is replaced too: here only the request is checked, and
 * that the two are called where they must be. What they do is in
 * test/unit/faq-triage.test.ts. The same goes for the generator's own part
 * (`evaluation-questions.ts`: what a generation asks for, the audit event of
 * whoever asked, and what a done result adds), checked in
 * test/unit/faq-evaluation-questions.test.ts. And for the part of the
 * evaluation rounds (`evaluation-runs.ts`): here a round only has nothing to
 * ask, so that the round the system starts after a generation is seen to be
 * tried, and when. The rounds themselves are in
 * test/unit/faq-evaluation-runs.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question, answer, instruction and result, and no request row, log line or
 * error may carry it. `SPOKEN` stands for customer speech: it is in the text
 * of a search, and only the job of its triage may carry it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  aiGenerateQuestionsResultSchema,
  aiSuggestAnswerPayloadSchema,
  aiSuggestAnswerResultSchema,
  aiTriageResultSchema,
  aiValidatePayloadSchema,
  aiValidateResultSchema,
  knowledgeRequestSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type {
  FaqAiRequestRow,
  FaqItemRow,
  FaqItemView,
  FaqServiceRow,
  FaqVersionView,
} from "@/modules/faq/repository.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

type StoredRequest = FaqAiRequestRow & { version_updated_at: Date | null };

const h = vi.hoisted(() => ({
  requests: new Map<string, FaqAiRequestRow & { version_updated_at: Date | null }>(),
  items: new Map<string, FaqItemView>(),
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  services: [] as FaqServiceRow[],
  instructions: "",
  /** What happened, in order: transactions, locks and jobs put on the queue. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  /** The time the stand-in database gives when a statement says `now()`. */
  dbNow: new Date("2026-03-01T12:00:00.000Z"),
  log: vi.fn(),
  add: vi.fn(),
  ready: true,
  /** The batch queue, of the long requests: its own stand-in. */
  batchAdd: vi.fn(),
  batchReady: true,
  /** The generator's own part (`evaluation-questions.ts`). */
  prepareGeneration: vi.fn(),
  recordGenerationRequested: vi.fn(),
  applyGeneratedQuestions: vi.fn(),
  /** The triage's own part (`triage.ts`). */
  takeNextTriage: vi.fn(),
  applyTriageOutcome: vi.fn(),
  /** The rounds' own part (`evaluation-runs.ts`): what opening one is told. */
  prepareEvaluationRound: vi.fn(),
  /** The organizations the sweep is told a triage can start for, and what it asked. */
  due: [] as string[],
  dueAsked: [] as unknown[],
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
  knowledgeRequestsQueueReady: () => h.ready,
  getKnowledgeBatchQueue: () => ({ add: h.batchAdd }),
  knowledgeBatchQueueReady: () => h.batchReady,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  prepareGeneration: (_tx: unknown, organizationId: string) => h.prepareGeneration(organizationId),
  recordGenerationRequested: (_tx: unknown, row: unknown, asked: unknown, caller: unknown) =>
    h.recordGenerationRequested(row, asked, caller),
  applyGeneratedQuestions: (_tx: unknown, request: unknown, result: unknown) =>
    h.applyGeneratedQuestions(request, result),
}));
vi.mock("@/modules/faq/triage.js", () => ({
  takeNextTriage: (_tx: unknown, organizationId: string) => h.takeNextTriage(organizationId),
  applyTriageOutcome: (_tx: unknown, request: unknown, result: unknown) =>
    h.applyTriageOutcome(request, result),
}));
vi.mock("@/modules/faq/evaluation-runs.js", () => ({
  prepareEvaluationRound: (_tx: unknown, organizationId: string, input: unknown) =>
    h.prepareEvaluationRound(organizationId, input),
  fullRoundQuestions: async () => [],
  checkEvaluationResult: async () => null,
  applyEvaluationResult: async () => {
    throw new Error("no round is applied in this file");
  },
}));
vi.mock("@/modules/orchestration/agent-profiles.js", () => ({
  AgentProfilesError: class AgentProfilesError extends Error {},
  getAgentDispatchConfig: async (organizationId: string) => {
    h.events.push(`agent-config:${organizationId}`);
    return { default_model: "example/model", system_prompt: h.instructions };
  },
  readAgentInstructions: async (organizationId: string) => {
    h.events.push(`instructions:${organizationId}`);
    return h.instructions;
  },
}));
vi.mock("@/db/client.js", () => {
  const copy = <T extends object>(row: T): T => ({ ...row });
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const requests = new Map([...h.requests].map(([id, row]) => [id, copy(row)]));
      const items = new Map(
        [...h.items].map(([id, view]) => [
          id,
          {
            item: copy(view.item),
            published: view.published ? copy(view.published) : null,
            pending: view.pending ? copy(view.pending) : null,
            latest: copy(view.latest),
            evaluation: { ...view.evaluation },
            open_findings: view.open_findings,
          },
        ]),
      );
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.requests.clear();
        for (const [id, row] of requests) h.requests.set(id, row);
        h.items.clear();
        for (const [id, view] of items) h.items.set(id, view);
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/modules/faq/repository.js", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const fail = (name: string) => {
    if (h.failing === name) {
      h.failing = null;
      throw new Error(`the database is not there (${name})`);
    }
  };
  /** The version with this id, wherever an item holds it. */
  const versionOf = (organizationId: string, versionId: string | null): FaqVersionView | null => {
    for (const view of h.items.values()) {
      for (const version of [view.pending, view.published, view.latest]) {
        if (version && version.id === versionId && version.organization_id === organizationId) {
          return version;
        }
      }
    }
    return null;
  };
  const shown = (row: FaqAiRequestRow & { version_updated_at: Date | null }): FaqAiRequestRow => {
    const { version_updated_at: _kept, ...rest } = row;
    return { ...rest };
  };
  return {
    isFaqId: (value: unknown) => typeof value === "string" && UUID.test(value),
    lockFaqOrganization: async (_db: unknown, organizationId: string) => {
      fail("lockFaqOrganization");
      h.events.push("lock-organization");
      return h.organizations.has(organizationId);
    },
    readFaqOrganizationLocale: async (_db: unknown, organizationId: string) => {
      fail("readFaqOrganizationLocale");
      return h.organizations.has(organizationId)
        ? (h.organizations.get(organizationId) ?? null)
        : null;
    },
    listFaqActiveServices: async (_db: unknown, _organizationId: string, limit: number) =>
      h.services.slice(0, limit),
    readFaqItem: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
      opts: { forUpdate?: boolean } = {},
    ) => {
      fail("readFaqItem");
      const view = h.items.get(itemId);
      if (!view || view.item.organization_id !== organizationId) return null;
      if (opts.forUpdate) h.events.push("lock-item");
      return view;
    },
    countFaqAiRequestsInWindow: async (
      _db: unknown,
      organizationId: string,
      kind: string,
      windowSeconds: number,
    ) => {
      fail("countFaqAiRequestsInWindow");
      const since = h.dbNow.getTime() - windowSeconds * 1000;
      const inside = [...h.requests.values()].filter(
        (row) =>
          row.organization_id === organizationId &&
          row.kind === kind &&
          row.created_at.getTime() > since,
      );
      const oldest = inside.reduce<Date | null>(
        (min, row) => (min === null || row.created_at < min ? row.created_at : min),
        null,
      );
      return { count: inside.length, oldest, now: h.dbNow };
    },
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
      fail("insertFaqAiRequest");
      const row = {
        id: v.id,
        organization_id: v.organizationId,
        kind: v.kind,
        state: "queued" as const,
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
        version_updated_at: versionOf(v.organizationId, v.versionId)?.updated_at ?? null,
      };
      h.requests.set(row.id, row);
      return shown(row);
    },
    hasQueuedFaqAiRequest: async (_db: unknown, organizationId: string, kind: string) => {
      fail("hasQueuedFaqAiRequest");
      return [...h.requests.values()].some(
        (row) =>
          row.organization_id === organizationId && row.kind === kind && row.state === "queued",
      );
    },
    listFaqTriageDueOrganizations: async (_db: unknown, asked: unknown) => {
      fail("listFaqTriageDueOrganizations");
      h.dueAsked.push(asked);
      return [...h.due];
    },
    findFaqAiRequest: async (_db: unknown, organizationId: string, requestId: string) => {
      fail("findFaqAiRequest");
      const row = h.requests.get(requestId);
      return row && row.organization_id === organizationId ? shown(row) : null;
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
      fail("closeFaqAiRequest");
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
      return shown(row);
    },
    expireFaqAiRequests: async (_db: unknown, now: Date, limit: number) => {
      fail("expireFaqAiRequests");
      h.events.push("expire");
      const due = [...h.requests.values()]
        .filter((row) => row.state === "queued" && row.deadline_at.getTime() < now.getTime())
        .sort((a, b) => a.deadline_at.getTime() - b.deadline_at.getTime() || (a.id < b.id ? -1 : 1))
        .slice(0, limit);
      for (const row of due) {
        row.state = "failed";
        row.error_code = "timeout";
        row.finished_at = now;
      }
      return due.map((row) => ({
        id: row.id,
        organization_id: row.organization_id,
        kind: row.kind,
      }));
    },
    writeFaqVersionValidation: async (
      _db: unknown,
      v: {
        organizationId: string;
        requestId: string;
        state: FaqVersionView["validation_state"];
        json: unknown;
      },
    ) => {
      fail("writeFaqVersionValidation");
      const request = h.requests.get(v.requestId);
      if (!request || request.organization_id !== v.organizationId) return false;
      const version = versionOf(v.organizationId, request.version_id);
      if (
        !version ||
        request.version_updated_at === null ||
        version.updated_at.getTime() !== request.version_updated_at.getTime() ||
        !["draft", "in_review", "published"].includes(version.state)
      ) {
        return false;
      }
      version.validation_state = v.state;
      version.validation_json = v.json;
      version.validated_at = h.dbNow;
      version.validation_request_id = request.id;
      return true;
    },
  };
});

import {
  aiRequestLimit,
  applyAiResult,
  buildSuggestAnswerPayload,
  buildValidatePayload,
  closeOverdueAiRequests,
  FAQ_AI_GENERATE_WINDOW_SECONDS,
  FAQ_AI_LOCALE_FALLBACK,
  FAQ_AI_SWEEP_BATCH_SIZE,
  FAQ_AI_SWEEP_MAX_BATCHES,
  FAQ_AI_TRIAGE_SWEEP_BATCH_SIZE,
  FAQ_AI_TRIAGE_WINDOW_SECONDS,
  getAiRequest,
  readAiResult,
  requestQuestionGeneration,
  requestSuggestion,
  requestValidation,
  startDueTriages,
  startTriage,
  validationTarget,
} from "@/modules/faq/ai-requests.js";
import { __resetIndexEnqueueForTests } from "@/modules/faq/request-queue.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f5000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099f5999";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f5001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099f5002";
const V1 = "01890a5d-ac96-774b-bcce-b302099f5003";
const V2 = "01890a5d-ac96-774b-bcce-b302099f5004";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f5005";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099f5006";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099f5007";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099f5008";
const UNKNOWN_ID = "01890a5d-ac96-774b-bcce-b302099f5009";
const SEARCH = "01890a5d-ac96-774b-bcce-b302099f500a";
const OTHER_SEARCH = "01890a5d-ac96-774b-bcce-b302099f500b";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-delivery-area-7a3c";
const QUESTION = `Do you deliver on weekends? ${MARKER}`;
const ANSWER = `We deliver on Saturdays. ${MARKER}`;
const INSTRUCTIONS = `Be brief and kind. ${MARKER}`;
const SUGGESTION = `Yes, on Saturdays until noon. ${MARKER}`;
const EXPLANATION = `The published item says there is no delivery. ${MARKER}`;

const SPOKEN = "SPOKEN-sunday-hours-9c1e";
const SEARCH_TEXT = `hi, are you open this sunday?? ${SPOKEN}`;
const CLEAN_QUESTION = `Do you open on Sundays? ${MARKER}`;

const CREATED = new Date("2026-02-01T08:00:00.000Z");
const UPDATED = new Date("2026-02-02T09:30:00.000Z");
const DB_NOW = new Date("2026-03-01T12:00:00.000Z");

const USER: AuditAuthor = { kind: "user", userId: USER_ID };

function callerOf(
  role: "viewer" | "operator" | "admin" = "operator",
  author: AuditAuthor = USER,
  reason: string | null = null,
): FaqCaller {
  return {
    author,
    reason,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

function versionRow(over: Partial<FaqVersionView> = {}): FaqVersionView {
  return {
    id: V1,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "published",
    question: QUESTION,
    question_key: QUESTION.toLowerCase(),
    answer: ANSWER,
    category: "Delivery",
    keywords: ["delivery", "weekend"],
    sensitive: false,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: UPDATED,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: CREATED,
    published_by_type: "user",
    published_by_id: USER_ID,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
    ...over,
  };
}

function itemRow(over: Partial<FaqItemRow> = {}): FaqItemRow {
  return {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 4,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: CREATED,
    updated_at: UPDATED,
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
    ...over,
  };
}

/** An item with a published version and, when given, a pending one. */
function seedItem(
  v: {
    item?: Partial<FaqItemRow>;
    published?: Partial<FaqVersionView> | null;
    pending?: Partial<FaqVersionView> | null;
  } = {},
): FaqItemView {
  const item = itemRow(v.item);
  const published =
    v.published === null
      ? null
      : versionRow({ item_id: item.id, organization_id: item.organization_id, ...v.published });
  const pending = v.pending
    ? versionRow({
        id: V2,
        number: 2,
        state: "draft",
        item_id: item.id,
        organization_id: item.organization_id,
        published_at: null,
        published_by_type: null,
        published_by_id: null,
        ...v.pending,
      })
    : null;
  const latest = pending ?? published;
  if (!latest) throw new Error("an item needs a version");
  const view: FaqItemView = {
    item,
    published,
    pending,
    latest,
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  };
  h.items.set(item.id, view);
  return view;
}

/** A request row planted in the store, as an earlier request left it. */
function seedRequest(over: Partial<StoredRequest> = {}): StoredRequest {
  const row: StoredRequest = {
    id: `01890a5d-ac96-774b-bcce-${String(h.requests.size + 1).padStart(12, "0")}`,
    organization_id: ORG,
    kind: "suggest_answer",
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
    deadline_at: new Date(DB_NOW.getTime() + 120_000),
    created_at: DB_NOW,
    finished_at: null,
    version_updated_at: null,
    ...over,
  };
  h.requests.set(row.id, row);
  return row;
}

const stored = (id: string) => h.requests.get(id)!;
const onlyRequest = () => {
  expect(h.requests.size).toBe(1);
  return [...h.requests.values()][0]!;
};

/** The jobs put on the queue: name, data and options. */
function jobs(): Array<{ name: string; data: KnowledgeRequest; opts: Record<string, unknown> }> {
  return h.add.mock.calls.map(([name, data, opts]) => ({
    name: name as string,
    data: data as KnowledgeRequest,
    opts: opts as Record<string, unknown>,
  }));
}

/** The jobs put on the batch queue, of the long requests. */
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
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "example/model",
};

type AiWireKind = "ai.suggest_answer" | "ai.validate" | "ai.triage" | "ai.generate_questions";

function done(
  kind: AiWireKind,
  requestId: string,
  result: Record<string, unknown>,
  over: Record<string, unknown> = {},
): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind,
    status: "done",
    result,
    ...over,
  } as KnowledgeResult;
}

function failed(
  kind: AiWireKind,
  requestId: string,
  code: string,
  over: Record<string, unknown> = {},
): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind,
    status: "failed",
    error: { code, message: `The model failed. ${MARKER}` },
    ...over,
  } as KnowledgeResult;
}

const suggestResult = {
  suggestion: SUGGESTION,
  missing: [`The delivery fee ${MARKER}`],
  used_item_ids: [OTHER_ITEM],
  compared: 4,
};
const finding = { type: "contradiction", item_id: OTHER_ITEM, explanation: EXPLANATION };
const findingsResult = { verdict: "findings", compared: 3, findings: [finding] };
const consistentResult = { verdict: "consistent", compared: 3, findings: [] };

beforeEach(() => {
  h.requests.clear();
  h.items.clear();
  h.organizations.clear();
  h.organizations.set(ORG, "pt-BR");
  h.organizations.set(OTHER_ORG, "en-GB");
  h.services = [];
  h.instructions = INSTRUCTIONS;
  h.events.length = 0;
  h.failing = null;
  h.dbNow = DB_NOW;
  h.ready = true;
  h.log.mockReset();
  h.add.mockReset();
  h.add.mockImplementation(async (name: string) => {
    h.events.push(`add:${name}`);
    return { id: "job" };
  });
  h.takeNextTriage.mockReset();
  // No search waits, unless a case says so.
  h.takeNextTriage.mockImplementation(async (organizationId: string) => {
    h.events.push(`take-next:${organizationId}`);
    return null;
  });
  h.applyTriageOutcome.mockReset();
  h.applyTriageOutcome.mockImplementation(
    async (request: FaqAiRequestRow, result: { outcome: string }) => {
      h.events.push("apply-outcome");
      return {
        outcome: result.outcome,
        unanswered_id: request.unanswered_id,
        unanswered_status: "matched",
        item_id: ITEM,
      };
    },
  );
  h.due = [];
  h.dueAsked.length = 0;
  h.batchReady = true;
  h.batchAdd.mockReset();
  h.batchAdd.mockImplementation(async (name: string) => {
    h.events.push(`add-batch:${name}`);
    return { id: "job" };
  });
  h.prepareGeneration.mockReset();
  // Nothing to ask for, unless a case says so.
  h.prepareGeneration.mockImplementation(async (organizationId: string) => {
    h.events.push(`prepare-generation:${organizationId}`);
    throw errors.faqNothingToGenerate();
  });
  h.recordGenerationRequested.mockReset();
  h.recordGenerationRequested.mockImplementation(async () => {
    h.events.push("record-generation");
  });
  h.applyGeneratedQuestions.mockReset();
  // As the real one: what was inserted, written on the request it was called for.
  h.applyGeneratedQuestions.mockImplementation(
    async (request: FaqAiRequestRow, result: { questions: unknown[]; dropped: number }) => {
      h.events.push("apply-generated");
      const applied = {
        written: result.questions.length,
        inserted: result.questions.length,
        skipped: 0,
        dropped: result.dropped,
      };
      h.requests.get(request.id)!.result_json = applied;
      return applied;
    },
  );
  h.prepareEvaluationRound.mockReset();
  // Nothing to ask a round, unless a case says so.
  h.prepareEvaluationRound.mockImplementation(async (organizationId: string) => {
    h.events.push(`prepare-round:${organizationId}`);
    return { ready: false, reason: "no_questions" };
  });
  h.env.FAQ_AI_GENERATE_PER_DAY = 5;
  h.env.FAQ_AI_GENERATE_TIMEOUT_SECONDS = 900;
  h.env.FAQ_AI_ENABLED = true;
  h.env.FAQ_AI_SUGGEST_PER_MINUTE = 10;
  h.env.FAQ_AI_VALIDATE_PER_MINUTE = 10;
  h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 120;
  h.env.FAQ_AI_TRIAGE_PER_DAY = 300;
  h.env.FAQ_AI_TRIAGE_TIMEOUT_SECONDS = 600;
  h.env.FAQ_AI_TRIAGE_MAX_ATTEMPTS = 2;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- The limit of a kind -----

describe("aiRequestLimit", () => {
  const now = new Date("2026-03-01T12:00:30.000Z");
  const at = (secondsAgo: number) => new Date(now.getTime() - secondsAgo * 1000);

  it("lets a request through below the limit", () => {
    expect(aiRequestLimit({ count: 0, oldest: null, now, limit: 10, windowSeconds: 60 })).toEqual({
      allowed: true,
    });
    expect(aiRequestLimit({ count: 9, oldest: at(59), now, limit: 10, windowSeconds: 60 })).toEqual(
      { allowed: true },
    );
  });

  it("refuses at the limit, until the oldest counted request leaves the window", () => {
    expect(
      aiRequestLimit({ count: 10, oldest: at(20), now, limit: 10, windowSeconds: 60 }),
    ).toEqual({ allowed: false, retryAfterSeconds: 40 });
    expect(
      aiRequestLimit({ count: 12, oldest: at(45), now, limit: 10, windowSeconds: 60 }),
    ).toEqual({ allowed: false, retryAfterSeconds: 15 });
  });

  it("rounds a part of a second up", () => {
    expect(
      aiRequestLimit({
        count: 1,
        oldest: new Date(now.getTime() - 20_400),
        now,
        limit: 1,
        windowSeconds: 60,
      }),
    ).toEqual({ allowed: false, retryAfterSeconds: 40 });
    expect(
      aiRequestLimit({
        count: 1,
        oldest: new Date(now.getTime() - 20_001),
        now,
        limit: 1,
        windowSeconds: 60,
      }),
    ).toEqual({ allowed: false, retryAfterSeconds: 40 });
  });

  it("never says less than one second", () => {
    for (const oldest of [at(59.9), at(60), at(75)]) {
      expect(aiRequestLimit({ count: 3, oldest, now, limit: 3, windowSeconds: 60 })).toEqual({
        allowed: false,
        retryAfterSeconds: 1,
      });
    }
  });

  it("a request made this instant waits the whole window; so does a count without its oldest", () => {
    expect(aiRequestLimit({ count: 1, oldest: now, now, limit: 1, windowSeconds: 60 })).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
    expect(aiRequestLimit({ count: 1, oldest: null, now, limit: 1, windowSeconds: 60 })).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });

  it("the window is the one it is given", () => {
    expect(
      aiRequestLimit({ count: 5, oldest: at(100), now, limit: 5, windowSeconds: 86_400 }),
    ).toEqual({ allowed: false, retryAfterSeconds: 86_300 });
  });
});

// ----- What a request carries -----

describe("buildSuggestAnswerPayload", () => {
  const base = {
    question: QUESTION,
    category: "Delivery",
    locale: "en-GB",
    instructions: INSTRUCTIONS,
    services: [] as FaqServiceRow[],
  };

  it("carries the question, the category, the language, the instructions and the services", () => {
    const payload = buildSuggestAnswerPayload({
      ...base,
      services: [
        { name: "Cut", duration_minutes: 30, price_amount: 45.5, currency: "BRL" },
        { name: "Evaluation", duration_minutes: 15, price_amount: null, currency: "BRL" },
      ],
    });
    expect(payload).toEqual({
      question: QUESTION,
      category: "Delivery",
      locale: "en-GB",
      instructions: INSTRUCTIONS,
      services: [
        { name: "Cut", duration_minutes: 30, price_amount: 45.5, currency: "BRL" },
        { name: "Evaluation", duration_minutes: 15, price_amount: null, currency: "BRL" },
      ],
    });
    expect(aiSuggestAnswerPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("no category travels as null, no instructions as an empty text, no service as an empty list", () => {
    const payload = buildSuggestAnswerPayload({ ...base, category: null, instructions: "" });
    expect(payload).toMatchObject({ category: null, instructions: "", services: [] });
    expect(aiSuggestAnswerPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("falls back to pt-BR when the organization has no usable language", () => {
    expect(FAQ_AI_LOCALE_FALLBACK).toBe("pt-BR");
    for (const locale of [null, "", "   ", "x", "l".repeat(36)]) {
      expect(buildSuggestAnswerPayload({ ...base, locale }).locale, String(locale)).toBe("pt-BR");
    }
    expect(buildSuggestAnswerPayload({ ...base, locale: " en " }).locale).toBe("en");
    expect(buildSuggestAnswerPayload({ ...base, locale: "l".repeat(35) }).locale).toHaveLength(35);
  });

  it("cuts the instructions to the contract's 8000 characters", () => {
    const long = buildSuggestAnswerPayload({ ...base, instructions: "i".repeat(9000) });
    expect(long.instructions).toHaveLength(8000);
    expect(
      buildSuggestAnswerPayload({ ...base, instructions: "i".repeat(8000) }).instructions,
    ).toHaveLength(8000);
    expect(aiSuggestAnswerPayloadSchema.safeParse(long).success).toBe(true);
  });

  it("never cuts in the middle of a character that takes two units", () => {
    const cut = buildSuggestAnswerPayload({
      ...base,
      instructions: `${"i".repeat(7999)}\u{1F600}tail`,
    });
    expect(cut.instructions).toBe("i".repeat(7999));
  });

  it("cuts a service's name to 200 characters, trimmed", () => {
    const [service] = buildSuggestAnswerPayload({
      ...base,
      services: [
        { name: `  ${"n".repeat(250)}  `, duration_minutes: 20, price_amount: 10, currency: "BRL" },
      ],
    }).services;
    expect(service!.name).toBe("n".repeat(200));
  });

  it("carries at most 50 services, the first ones", () => {
    const services = Array.from({ length: 60 }, (_unused, n) => ({
      name: `Service ${String(n).padStart(2, "0")}`,
      duration_minutes: 10,
      price_amount: null,
      currency: "BRL",
    }));
    const payload = buildSuggestAnswerPayload({ ...base, services });
    expect(payload.services).toHaveLength(50);
    expect(payload.services[49]!.name).toBe("Service 49");
    expect(aiSuggestAnswerPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("leaves out a service the contract does not take, and keeps the others", () => {
    const good = { name: "Cut", duration_minutes: 30, price_amount: 0, currency: "BRL" };
    const payload = buildSuggestAnswerPayload({
      ...base,
      services: [
        { ...good, name: "   " },
        { ...good, currency: "R$" },
        { ...good, duration_minutes: -5 },
        { ...good, duration_minutes: 12.5 },
        { ...good, price_amount: -1 },
        { ...good, price_amount: Number.NaN },
        good,
      ],
    });
    expect(payload.services).toEqual([good]);
    expect(aiSuggestAnswerPayloadSchema.safeParse(payload).success).toBe(true);
  });
});

describe("buildValidatePayload", () => {
  it("carries the version: its ids, its text, its keywords, its mark and the language", () => {
    const version = versionRow({ id: V2, sensitive: true });
    const payload = buildValidatePayload(version, "en-GB");
    expect(payload).toEqual({
      item_id: ITEM,
      version_id: V2,
      question: QUESTION,
      answer: ANSWER,
      category: "Delivery",
      keywords: ["delivery", "weekend"],
      sensitive: true,
      locale: "en-GB",
    });
    expect(aiValidatePayloadSchema.safeParse(payload).success).toBe(true);
    // A copy: the request does not share the row's list.
    expect(payload.keywords).not.toBe(version.keywords);
  });

  it("a version without an answer or a category carries null; without a language, pt-BR", () => {
    const payload = buildValidatePayload(
      versionRow({ answer: null, category: null, keywords: [] }),
      null,
    );
    expect(payload).toMatchObject({ answer: null, category: null, keywords: [], locale: "pt-BR" });
    expect(aiValidatePayloadSchema.safeParse(payload).success).toBe(true);
  });
});

describe("validationTarget", () => {
  it("the version being edited: the pending one", () => {
    const view = seedItem({ pending: { state: "draft" } });
    expect(validationTarget(view).id).toBe(V2);
    const inReview = seedItem({ pending: { state: "in_review" } });
    expect(validationTarget(inReview).id).toBe(V2);
  });

  it("with no pending version, the published one", () => {
    expect(validationTarget(seedItem()).id).toBe(V1);
  });

  it("an item never published validates its draft", () => {
    const view = seedItem({ published: null, pending: { id: V1, number: 1 } });
    expect(validationTarget(view).id).toBe(V1);
  });

  it("an archived item is refused: 409 FAQ_INVALID_STATE", () => {
    const view = seedItem({ item: { archived_at: UPDATED }, published: { state: "superseded" } });
    let refusal: Refusal = {};
    try {
      validationTarget({ ...view, published: null });
    } catch (err) {
      refusal = err as Refusal;
    }
    expect(refusal).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { item_id: ITEM, action: "validate", status: "archived" },
    });
  });

  it("an item with no version to validate is refused the same way", () => {
    const view = seedItem({ published: { state: "superseded" } });
    let refusal: Refusal = {};
    try {
      validationTarget({ ...view, published: null, pending: null });
    } catch (err) {
      refusal = err as Refusal;
    }
    expect(refusal).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { item_id: ITEM, action: "validate" },
    });
  });
});

// ----- Reading a result -----

describe("readAiResult", () => {
  it("reads a suggestion", () => {
    expect(readAiResult("suggest_answer", suggestResult)).toEqual({
      ok: true,
      value: suggestResult,
    });
  });

  it("ignores a key this version does not know, and does not keep it", () => {
    const read = readAiResult("suggest_answer", {
      ...suggestResult,
      confidence: 0.9,
      notes: MARKER,
    });
    expect(read).toEqual({ ok: true, value: suggestResult });
  });

  it("still requires every field of a suggestion, within its limits", () => {
    for (const key of Object.keys(suggestResult)) {
      const { [key as keyof typeof suggestResult]: _dropped, ...rest } = suggestResult;
      expect(readAiResult("suggest_answer", rest).ok, `without ${key}`).toBe(false);
    }
    for (const change of [
      { suggestion: "" },
      { suggestion: "s".repeat(4001) },
      { missing: Array.from({ length: 6 }, () => "m") },
      { missing: ["m".repeat(201)] },
      { used_item_ids: ["abc"] },
      { used_item_ids: Array.from({ length: 6 }, () => OTHER_ITEM) },
      { compared: -1 },
      { compared: 1.5 },
    ]) {
      expect(
        readAiResult("suggest_answer", { ...suggestResult, ...change, extra: 1 }).ok,
        Object.keys(change)[0],
      ).toBe(false);
    }
  });

  it("says where a result does not fit, by field, never with its content", () => {
    const read = readAiResult("suggest_answer", {
      ...suggestResult,
      suggestion: `${"s".repeat(4000)}${MARKER}`,
    });
    expect(read).toEqual({ ok: false, issue: "too_big", field: "suggestion" });
    const nested = readAiResult("validate", {
      ...findingsResult,
      findings: [finding, { ...finding, item_id: MARKER }],
    });
    expect(nested).toMatchObject({ ok: false, field: "findings.1.item_id" });
    expect(JSON.stringify(nested)).not.toContain(MARKER);
  });

  it("reads a validation: consistent with no finding, findings with at least one", () => {
    expect(readAiResult("validate", consistentResult)).toEqual({
      ok: true,
      value: consistentResult,
    });
    expect(readAiResult("validate", findingsResult)).toEqual({ ok: true, value: findingsResult });
  });

  it("ignores unknown keys of a validation, in the result and in each finding", () => {
    const read = readAiResult("validate", {
      ...findingsResult,
      summary: MARKER,
      findings: [{ ...finding, severity: "high" }],
    });
    expect(read).toEqual({ ok: true, value: findingsResult });
  });

  it("still refuses a validation that does not fit", () => {
    for (const result of [
      { verdict: "consistent", compared: 3, findings: [finding] },
      { verdict: "findings", compared: 3, findings: [] },
      { verdict: "unsure", compared: 3, findings: [] },
      { ...consistentResult, compared: 21 },
      { ...findingsResult, findings: Array.from({ length: 21 }, () => finding) },
      { ...findingsResult, findings: [{ ...finding, type: "typo" }] },
      { ...findingsResult, findings: [{ ...finding, explanation: "e".repeat(501) }] },
      { ...findingsResult, findings: ["text"] },
      { ...findingsResult, findings: "none" },
      { verdict: "consistent", findings: [] },
      {},
    ]) {
      expect(readAiResult("validate", result).ok, JSON.stringify(result).slice(0, 60)).toBe(false);
    }
  });

  it("agrees with the contract's own schema on a result that has no unknown key", () => {
    const suggestions: unknown[] = [
      suggestResult,
      { ...suggestResult, missing: [], used_item_ids: [], compared: 0 },
      { ...suggestResult, suggestion: "s".repeat(4000) },
      { ...suggestResult, suggestion: 7 },
      { ...suggestResult, missing: "none" },
    ];
    for (const result of suggestions) {
      expect(readAiResult("suggest_answer", result as Record<string, unknown>).ok).toBe(
        aiSuggestAnswerResultSchema.safeParse(result).success,
      );
    }
    const validations: unknown[] = [
      consistentResult,
      findingsResult,
      { ...consistentResult, compared: 20 },
      { ...consistentResult, compared: 21 },
      { ...findingsResult, findings: [] },
    ];
    for (const result of validations) {
      expect(readAiResult("validate", result as Record<string, unknown>).ok).toBe(
        aiValidateResultSchema.safeParse(result).success,
      );
    }
  });
});

// ----- Asking for a suggestion -----

describe("requestSuggestion", () => {
  it("inserts the request queued and puts its job on the queue after the commit", async () => {
    h.services = [{ name: "Cut", duration_minutes: 30, price_amount: 45.5, currency: "BRL" }];

    const row = await requestSuggestion(
      ORG,
      { question: `  ${QUESTION}  `, category: "Delivery" },
      callerOf(),
    );

    expect(row).toMatchObject({
      organization_id: ORG,
      kind: "suggest_answer",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      result_json: null,
      error_code: null,
      created_at: DB_NOW,
      deadline_at: new Date(DB_NOW.getTime() + 120_000),
      finished_at: null,
    });
    expect(row.id).toMatch(UUID_V7);
    expect(onlyRequest().id).toBe(row.id);

    const [job] = jobs();
    expect(jobs()).toHaveLength(1);
    expect(job!.name).toBe("ai.suggest_answer");
    expect(job!.data).toEqual({
      request_id: row.id,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      payload: {
        question: QUESTION,
        category: "Delivery",
        locale: "pt-BR",
        instructions: INSTRUCTIONS,
        services: [{ name: "Cut", duration_minutes: 30, price_amount: 45.5, currency: "BRL" }],
      },
    });
    expect(knowledgeRequestSchema.safeParse(job!.data).success).toBe(true);
    // The request id is the job's id; tried twice, soon; kept one hour either way.
    expect(job!.opts).toEqual({
      jobId: row.id,
      attempts: 2,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    // Under the organization's FAQ lock, and on the queue only after the commit.
    expect(h.events.filter((e) => !e.startsWith("instructions"))).toEqual([
      "begin",
      "lock-organization",
      "commit",
      "add:ai.suggest_answer",
    ]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it("reads what the request carries before it takes the organization's lock", async () => {
    await requestSuggestion(ORG, { question: QUESTION }, callerOf());
    expect(h.events.indexOf(`instructions:${ORG}`)).toBeLessThan(h.events.indexOf("begin"));
  });

  it("the deadline is the configured time after now", async () => {
    h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 45;
    const row = await requestSuggestion(ORG, { question: QUESTION }, callerOf());
    expect(row.deadline_at).toEqual(new Date(DB_NOW.getTime() + 45_000));
  });

  it("no category travels as null, and the organization's language as it is", async () => {
    h.organizations.set(ORG, "en-GB");
    await requestSuggestion(ORG, { question: QUESTION, category: null }, callerOf());
    expect(jobs()[0]!.data.payload).toMatchObject({ category: null, locale: "en-GB" });
  });

  it("an item of the organization goes on the row", async () => {
    seedItem();
    const row = await requestSuggestion(ORG, { question: QUESTION, item_id: ITEM }, callerOf());
    expect(row.item_id).toBe(ITEM);
    expect(row.version_id).toBeNull();
    // The item is not part of what the harness receives.
    expect(JSON.stringify(jobs()[0]!.data)).not.toContain(ITEM);
  });

  it("an item of another organization, or unknown, is not found: no row, no job", async () => {
    seedItem({ item: { id: OTHER_ITEM, organization_id: OTHER_ORG } });
    for (const item_id of [OTHER_ITEM, UNKNOWN_ID]) {
      const err = await rejection(
        requestSuggestion(ORG, { question: QUESTION, item_id }, callerOf()),
      );
      expect(err, item_id).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    }
    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("records who asked, as the module stores each kind of caller", async () => {
    const callers: Array<[AuditAuthor, string, string | null]> = [
      [{ kind: "user", userId: USER_ID }, "user", USER_ID],
      [{ kind: "user", userId: null }, "user", null],
      [
        { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "exampleprefix" },
        "partner",
        PARTNER_ID,
      ],
      [
        { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID },
        "partner_person",
        PERSON_ID,
      ],
      [{ kind: "staff", staffId: STAFF_ID, role: "bevox_support" }, "staff", STAFF_ID],
    ];
    for (const [author, type, id] of callers) {
      const row = await requestSuggestion(ORG, { question: QUESTION }, callerOf("admin", author));
      expect(
        { type: row.requested_by_type, id: row.requested_by_id },
        JSON.stringify(author.kind),
      ).toEqual({ type, id });
    }
    // Never a key's prefix: the row has nowhere to put one.
    expect(JSON.stringify([...h.requests.values()])).not.toContain("exampleprefix");
  });

  it("needs an operator", async () => {
    const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf("viewer")));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "operator" } });
    expect(h.events).toEqual([]);
  });

  it("checks the body again: a question is required, and an unknown key refused", async () => {
    for (const input of [{}, { question: "   " }, { question: QUESTION, reason: "Example" }]) {
      const err = await rejection(requestSuggestion(ORG, input as never, callerOf()));
      expect(err.code, JSON.stringify(input)).toBe("INVALID_INPUT");
      expect(JSON.stringify(err.details ?? {})).not.toContain(MARKER);
    }
    expect(h.requests.size).toBe(0);
  });

  it("with the requests turned off: 503 FAQ_AI_DISABLED, and nothing is read or written", async () => {
    h.env.FAQ_AI_ENABLED = false;
    const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
    expect(err).toMatchObject({ code: "FAQ_AI_DISABLED", httpStatus: 503 });
    expect(h.events).toEqual([]);
    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("an organization that does not exist is not found", async () => {
    const err = await rejection(requestSuggestion(UNKNOWN_ID, { question: QUESTION }, callerOf()));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(h.requests.size).toBe(0);
  });

  describe("the limit", () => {
    it("refuses the request past the limit with 429 and when to try again; no row is written", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 2;
      seedRequest({ created_at: new Date(DB_NOW.getTime() - 50_000) });
      seedRequest({ created_at: new Date(DB_NOW.getTime() - 10_000) });

      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));

      expect(err).toMatchObject({
        code: "RATE_LIMITED",
        httpStatus: 429,
        // The oldest one leaves the window in ten seconds.
        details: { retry_after_seconds: 10, scope: "faq-ai-suggest-answer" },
      });
      expect(h.requests.size).toBe(2);
      expect(h.add).not.toHaveBeenCalled();
      expect(h.events).toEqual([`instructions:${ORG}`, "begin", "lock-organization", "rollback"]);
    });

    it("counts under the organization's lock, so two requests at once cannot both pass", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      await requestSuggestion(ORG, { question: QUESTION }, callerOf());
      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
      expect(err).toMatchObject({ code: "RATE_LIMITED", details: { retry_after_seconds: 60 } });
      expect(h.requests.size).toBe(1);
    });

    it("a request that left the window does not count, whatever became of it", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedRequest({ created_at: new Date(DB_NOW.getTime() - 60_000), state: "done" });
      await expect(
        requestSuggestion(ORG, { question: QUESTION }, callerOf()),
      ).resolves.toMatchObject({ state: "queued" });
    });

    it("a request that failed inside the window counts as any other", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedRequest({ state: "failed", error_code: "not_queued", finished_at: DB_NOW });
      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
      expect(err.code).toBe("RATE_LIMITED");
    });

    it("each kind has its own limit, and each organization its own count", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedRequest({ kind: "validate" });
      seedRequest({ organization_id: OTHER_ORG });
      await expect(
        requestSuggestion(ORG, { question: QUESTION }, callerOf()),
      ).resolves.toMatchObject({ state: "queued" });
    });

    it("the limit is the configured one", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 3;
      for (let n = 0; n < 3; n++) await requestSuggestion(ORG, { question: QUESTION }, callerOf());
      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
      expect(err.code).toBe("RATE_LIMITED");
      expect(h.requests.size).toBe(3);
    });
  });

  describe("a queue that is down", () => {
    it("answers 502, and the row is failed with not_queued", async () => {
      h.add.mockRejectedValueOnce(new Error(`ERR job data too large: ${QUESTION}`));

      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));

      const row = onlyRequest();
      expect(err).toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        httpStatus: 502,
        details: { dependency: "knowledge_requests_queue", request_id: row.id },
      });
      expect(row).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
        result_json: null,
      });
      // One line: the ids, the kind and the class of the error.
      expect(h.log).toHaveBeenCalledTimes(1);
      const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
      expect(level).toBe("warn");
      expect(fields).toEqual({
        request_id: row.id,
        organization_id: ORG,
        kind: "ai.suggest_answer",
        error: "Error",
      });
      expect(everythingLogged()).not.toContain(MARKER);
      expect(`${err.message} ${JSON.stringify(err.details)} ${err.stack}`).not.toContain(MARKER);
    });

    it("a queue that does not answer is waited for about two seconds, not more", async () => {
      vi.useFakeTimers();
      h.ready = false;
      h.add.mockImplementation(() => new Promise(() => undefined));

      const asking = rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
      await vi.advanceTimersByTimeAsync(2000);
      const err = await asking;

      expect(err.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(onlyRequest()).toMatchObject({ state: "failed", error_code: "not_queued" });
      expect(h.log.mock.calls[0]![1]).toMatchObject({ error: "timeout" });
    });

    it("still answers 502 when the row cannot be closed; the deadline closes it later", async () => {
      h.add.mockRejectedValueOnce(new Error("Connection is closed."));
      h.failing = "closeFaqAiRequest";

      const err = await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));

      expect(err.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(onlyRequest().state).toBe("queued");
      expect(h.log).toHaveBeenCalledTimes(2);
      expect(everythingLogged()).not.toContain("the database is not there");
    });
  });

  it("when the insert fails nothing is queued, and the error is thrown", async () => {
    h.failing = "insertFaqAiRequest";
    await expect(requestSuggestion(ORG, { question: QUESTION }, callerOf())).rejects.toThrow(
      "the database is not there",
    );
    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("stores no text of the request", async () => {
    h.services = [
      { name: `Cut ${MARKER}`, duration_minutes: 30, price_amount: 1, currency: "BRL" },
    ];
    await requestSuggestion(
      ORG,
      { question: QUESTION, category: `Delivery ${MARKER}` },
      callerOf(),
    );
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
    // The job is the only place the text goes to.
    expect(JSON.stringify(jobs()[0]!.data)).toContain(MARKER);
  });
});

// ----- Asking for a validation -----

describe("requestValidation", () => {
  it("validates the pending version, with the item locked while it is read", async () => {
    seedItem({
      pending: {
        question: `Do you deliver? ${MARKER}`,
        answer: null,
        category: null,
        keywords: [],
      },
    });

    const row = await requestValidation(ORG, ITEM, callerOf());

    expect(row).toMatchObject({
      kind: "validate",
      state: "queued",
      item_id: ITEM,
      version_id: V2,
      requested_by_type: "user",
      requested_by_id: USER_ID,
      deadline_at: new Date(DB_NOW.getTime() + 120_000),
    });
    // The version's time of last change is kept with the request.
    expect(stored(row.id).version_updated_at).toEqual(UPDATED);

    const [job] = jobs();
    expect(job!.name).toBe("ai.validate");
    expect(job!.data).toEqual({
      request_id: row.id,
      organization_id: ORG,
      kind: "ai.validate",
      payload: {
        item_id: ITEM,
        version_id: V2,
        question: `Do you deliver? ${MARKER}`,
        answer: null,
        category: null,
        keywords: [],
        sensitive: false,
        locale: "pt-BR",
      },
    });
    expect(knowledgeRequestSchema.safeParse(job!.data).success).toBe(true);
    expect(job!.opts).toMatchObject({ jobId: row.id, attempts: 2 });
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      "lock-item",
      "commit",
      "add:ai.validate",
    ]);
  });

  it("with no pending version, validates the published one", async () => {
    seedItem();
    const row = await requestValidation(ORG, ITEM, callerOf());
    expect(row.version_id).toBe(V1);
    expect(jobs()[0]!.data.payload).toMatchObject({
      version_id: V1,
      question: QUESTION,
      answer: ANSWER,
      category: "Delivery",
      keywords: ["delivery", "weekend"],
    });
  });

  it("an archived item is refused: 409 FAQ_INVALID_STATE, no row, no job", async () => {
    seedItem({ item: { archived_at: UPDATED }, published: { state: "superseded" } });
    h.items.get(ITEM)!.published = null;

    const err = await rejection(requestValidation(ORG, ITEM, callerOf()));

    expect(err).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { item_id: ITEM, action: "validate", status: "archived" },
    });
    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("an item of another organization, or unknown, is not found", async () => {
    seedItem({ item: { id: OTHER_ITEM, organization_id: OTHER_ORG } });
    for (const itemId of [OTHER_ITEM, UNKNOWN_ID]) {
      const err = await rejection(requestValidation(ORG, itemId, callerOf()));
      expect(err, itemId).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    }
    expect(h.requests.size).toBe(0);
  });

  it("has its own limit, apart from the suggestions'", async () => {
    seedItem();
    h.env.FAQ_AI_VALIDATE_PER_MINUTE = 1;
    h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
    seedRequest({ kind: "suggest_answer" });

    await requestValidation(ORG, ITEM, callerOf());
    const err = await rejection(requestValidation(ORG, ITEM, callerOf()));

    expect(err).toMatchObject({
      code: "RATE_LIMITED",
      httpStatus: 429,
      details: { retry_after_seconds: 60, scope: "faq-ai-validate" },
    });
    expect([...h.requests.values()].filter((r) => r.kind === "validate")).toHaveLength(1);
  });

  it("needs an operator; turned off, answers 503", async () => {
    seedItem();
    expect(await rejection(requestValidation(ORG, ITEM, callerOf("viewer")))).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "operator" },
    });
    h.env.FAQ_AI_ENABLED = false;
    expect(await rejection(requestValidation(ORG, ITEM, callerOf()))).toMatchObject({
      code: "FAQ_AI_DISABLED",
      httpStatus: 503,
    });
    expect(h.events).toEqual([]);
  });

  it("a queue that is down: 502, and the row failed with not_queued", async () => {
    seedItem();
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));

    const err = await rejection(requestValidation(ORG, ITEM, callerOf()));

    expect(err.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(onlyRequest()).toMatchObject({
      kind: "validate",
      state: "failed",
      error_code: "not_queued",
    });
    // Nothing was written on the version.
    expect(h.items.get(ITEM)!.published!.validation_state).toBeNull();
  });

  it("records the staff account that asked, and keeps no reason", async () => {
    seedItem();
    const row = await requestValidation(
      ORG,
      ITEM,
      callerOf("admin", { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" }),
    );
    expect(row).toMatchObject({ requested_by_type: "staff", requested_by_id: STAFF_ID });
  });

  it("stores no text of the version on the request", async () => {
    seedItem({ pending: {} });
    await requestValidation(ORG, ITEM, callerOf());
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });
});

// ----- Reading a request -----

describe("getAiRequest", () => {
  it("reads the organization's request", async () => {
    const request = seedRequest();
    expect(await getAiRequest(ORG, request.id, callerOf())).toMatchObject({
      id: request.id,
      kind: "suggest_answer",
      state: "queued",
    });
  });

  it("another organization's request and an unknown one are the same 404", async () => {
    const theirs = seedRequest({ organization_id: OTHER_ORG });
    const forTheirs = await rejection(getAiRequest(ORG, theirs.id, callerOf()));
    const forUnknown = await rejection(getAiRequest(ORG, UNKNOWN_ID, callerOf()));
    expect(forTheirs).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(forUnknown).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(forTheirs.message!.replace(theirs.id, "")).toBe(
      forUnknown.message!.replace(UNKNOWN_ID, ""),
    );
  });

  it("a triage is not found, queued or ended: no answer shows one", async () => {
    const unknown = await rejection(getAiRequest(ORG, UNKNOWN_ID, callerOf("admin")));
    for (const over of [
      { state: "queued" },
      { state: "done", result_json: { outcome: "new" }, finished_at: DB_NOW },
      { state: "failed", error_code: "timeout", finished_at: DB_NOW },
    ] as const) {
      const triage = seedRequest({
        kind: "triage",
        requested_by_type: "system",
        requested_by_id: null,
        unanswered_id: SEARCH,
        ...over,
      });
      const refusal = await rejection(getAiRequest(ORG, triage.id, callerOf("admin")));
      expect(refusal, over.state).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      // The same answer as for a request that does not exist.
      expect(refusal.message!.replace(triage.id, "")).toBe(
        unknown.message!.replace(UNKNOWN_ID, ""),
      );
    }
  });

  it("needs an operator, and works with the requests turned off", async () => {
    const request = seedRequest();
    expect((await rejection(getAiRequest(ORG, request.id, callerOf("viewer")))).code).toBe(
      "FORBIDDEN",
    );
    h.env.FAQ_AI_ENABLED = false;
    await expect(getAiRequest(ORG, request.id, callerOf())).resolves.toMatchObject({
      id: request.id,
    });
  });
});

// ----- The harness's answer -----

describe("applyAiResult", () => {
  it("a suggestion that was done: the row is done with its result and what the model consumed", async () => {
    const request = seedRequest();

    expect(
      await applyAiResult(done("ai.suggest_answer", request.id, suggestResult, { usage })),
    ).toBe("applied");

    expect(stored(request.id)).toMatchObject({
      state: "done",
      result_json: suggestResult,
      error_code: null,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "example/model",
      finished_at: DB_NOW,
    });
    expect(h.events).toEqual(["begin", "commit"]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("logs ids, the kind, the state, counts and tokens, and nothing of the result", async () => {
    const request = seedRequest();

    await applyAiResult(done("ai.suggest_answer", request.id, suggestResult, { usage }));

    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("info");
    expect(fields).toEqual({
      request_id: request.id,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      state: "done",
      input_tokens: 1200,
      output_tokens: 85,
      compared: 4,
      missing: 1,
      used_items: 1,
    });
    expect(everythingLogged()).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain("Saturdays");
  });

  it("keeps only the keys this version knows: one a later harness adds is ignored", async () => {
    const request = seedRequest();

    expect(
      await applyAiResult(
        done("ai.suggest_answer", request.id, { ...suggestResult, confidence: 0.9 }),
      ),
    ).toBe("applied");

    expect(stored(request.id)).toMatchObject({ state: "done", result_json: suggestResult });
    // No usage came: the four columns stay empty.
    expect(stored(request.id)).toMatchObject({
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
    });
  });

  it("a failed result: the row is failed with the result's code, and usage is stored too", async () => {
    for (const code of [
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]) {
      const request = seedRequest();
      expect(await applyAiResult(failed("ai.suggest_answer", request.id, code, { usage }))).toBe(
        "applied",
      );
      expect(stored(request.id), code).toMatchObject({
        state: "failed",
        error_code: code,
        result_json: null,
        input_tokens: 1200,
        model: "example/model",
        finished_at: DB_NOW,
      });
    }
    // The sentence of the error is never kept, and never logged.
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
    expect(h.log.mock.calls.at(-1)![1]).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
    });
  });

  it("a done result that does not fit the kind closes the request as failed, internal", async () => {
    const request = seedRequest();

    expect(
      await applyAiResult(
        done(
          "ai.suggest_answer",
          request.id,
          { ...suggestResult, suggestion: `${"s".repeat(4000)}${MARKER}` },
          { usage },
        ),
      ),
    ).toBe("applied");

    expect(stored(request.id)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result_json: null,
      input_tokens: 1200,
      finished_at: DB_NOW,
    });
    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("warn");
    expect(fields).toMatchObject({
      request_id: request.id,
      kind: "ai.suggest_answer",
      state: "failed",
      error_code: "internal",
      issue: "too_big",
      field: "suggestion",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a result for a request nobody made concludes without effect: unknown", async () => {
    const other = { ...seedRequest() };

    expect(await applyAiResult(done("ai.suggest_answer", UNKNOWN_ID, suggestResult))).toBe(
      "unknown",
    );

    expect(stored(other.id)).toEqual(other);
    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("warn");
    expect(fields).toEqual({
      request_id: UNKNOWN_ID,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "done",
      outcome: "unknown",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a result that names another organization is unknown, and changes nothing", async () => {
    const request = { ...seedRequest() };
    expect(
      await applyAiResult(
        done("ai.suggest_answer", request.id, suggestResult, { organization_id: OTHER_ORG }),
      ),
    ).toBe("unknown");
    expect(stored(request.id)).toEqual(request);
  });

  it("a result of another kind than the request's is unknown, and changes nothing", async () => {
    const request = { ...seedRequest({ kind: "validate" }) };
    expect(await applyAiResult(done("ai.suggest_answer", request.id, suggestResult))).toBe(
      "unknown",
    );
    expect(stored(request.id)).toEqual(request);
  });

  it("the same result twice: the second one finds the request closed", async () => {
    const request = seedRequest();
    const result = done("ai.suggest_answer", request.id, suggestResult, { usage });

    expect(await applyAiResult(result)).toBe("applied");
    const after = { ...stored(request.id) };
    expect(await applyAiResult(result)).toBe("already_closed");

    expect(stored(request.id)).toEqual(after);
    expect(h.log.mock.calls.at(-1)![1]).toEqual({
      request_id: request.id,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "done",
      outcome: "already_closed",
    });
  });

  it("a result that comes after the deadline closed the request changes nothing", async () => {
    const request = {
      ...seedRequest({
        state: "failed",
        error_code: "timeout",
        finished_at: new Date(DB_NOW.getTime() - 5_000),
      }),
    };

    expect(
      await applyAiResult(done("ai.suggest_answer", request.id, suggestResult, { usage })),
    ).toBe("already_closed");

    expect(stored(request.id)).toEqual(request);
  });

  it("a failed result for a request already done changes nothing either", async () => {
    const request = {
      ...seedRequest({ state: "done", result_json: suggestResult, finished_at: DB_NOW }),
    };
    expect(await applyAiResult(failed("ai.suggest_answer", request.id, "llm_failed"))).toBe(
      "already_closed",
    );
    expect(stored(request.id)).toEqual(request);
  });

  it("an unexpected error is thrown, and nothing is half applied", async () => {
    const request = { ...seedRequest() };
    h.failing = "closeFaqAiRequest";

    await expect(
      applyAiResult(done("ai.suggest_answer", request.id, suggestResult)),
    ).rejects.toThrow("the database is not there");

    expect(stored(request.id)).toEqual(request);
    expect(h.events).toEqual(["begin", "rollback"]);
  });

  describe("a validation", () => {
    /** A queued validation of the item's pending version, as `requestValidation` leaves it. */
    function seedValidation(over: Partial<StoredRequest> = {}): StoredRequest {
      seedItem({ pending: {} });
      return seedRequest({
        kind: "validate",
        item_id: ITEM,
        version_id: V2,
        version_updated_at: UPDATED,
        ...over,
      });
    }
    const pending = () => h.items.get(ITEM)!.pending!;
    const item = () => h.items.get(ITEM)!.item;

    it("with findings: written on the version it was about, in the transaction that closes the request", async () => {
      const request = seedValidation();
      const before = { ...item() };

      expect(await applyAiResult(done("ai.validate", request.id, findingsResult, { usage }))).toBe(
        "applied",
      );

      expect(stored(request.id)).toMatchObject({ state: "done", result_json: findingsResult });
      expect(pending()).toMatchObject({
        validation_state: "findings",
        validation_json: { compared: 3, findings: [finding] },
        validated_at: DB_NOW,
        validation_request_id: request.id,
        // The version's own time of change stays.
        updated_at: UPDATED,
      });
      // Not a content write: the item's revision and time of change stay.
      expect(item()).toEqual(before);
      expect(h.events).toEqual(["begin", "commit"]);
      // The published version was not the one validated.
      expect(h.items.get(ITEM)!.published!.validation_state).toBeNull();
    });

    it("consistent: written with no finding", async () => {
      const request = seedValidation();

      await applyAiResult(done("ai.validate", request.id, consistentResult));

      expect(pending()).toMatchObject({
        validation_state: "consistent",
        validation_json: { compared: 3, findings: [] },
        validation_request_id: request.id,
      });
    });

    it("logs the counts and whether the version took it, never an explanation", async () => {
      const request = seedValidation();

      await applyAiResult(done("ai.validate", request.id, findingsResult, { usage }));

      expect(h.log).toHaveBeenCalledTimes(1);
      expect(h.log.mock.calls[0]![1]).toEqual({
        request_id: request.id,
        organization_id: ORG,
        kind: "ai.validate",
        state: "done",
        input_tokens: 1200,
        output_tokens: 85,
        compared: 3,
        findings: 1,
        validation_written: true,
      });
      expect(everythingLogged()).not.toContain(MARKER);
    });

    it("a version saved in between keeps its own state: the request is done all the same", async () => {
      const request = seedValidation();
      // A save: the text and its time of change moved on.
      pending().question = "Do you deliver on holidays?";
      pending().updated_at = new Date(UPDATED.getTime() + 60_000);

      expect(await applyAiResult(done("ai.validate", request.id, findingsResult))).toBe("applied");

      expect(stored(request.id)).toMatchObject({ state: "done", result_json: findingsResult });
      expect(pending()).toMatchObject({
        validation_state: null,
        validation_json: null,
        validated_at: null,
        validation_request_id: null,
      });
      expect(h.log.mock.calls[0]![1]).toMatchObject({ state: "done", validation_written: false });
    });

    it("a version that is no longer pending or published is left alone", async () => {
      for (const state of ["discarded", "superseded"] as const) {
        h.requests.clear();
        const request = seedValidation();
        pending().state = state;

        expect(await applyAiResult(done("ai.validate", request.id, consistentResult))).toBe(
          "applied",
        );

        expect(stored(request.id).state, state).toBe("done");
        expect(pending().validation_state, state).toBeNull();
      }
    });

    it("the published version takes it when it was the one validated", async () => {
      seedItem();
      const request = seedRequest({
        kind: "validate",
        item_id: ITEM,
        version_id: V1,
        version_updated_at: UPDATED,
      });

      await applyAiResult(done("ai.validate", request.id, consistentResult));

      expect(h.items.get(ITEM)!.published).toMatchObject({
        validation_state: "consistent",
        validation_request_id: request.id,
      });
    });

    it("a failed validation writes nothing on the version", async () => {
      const request = seedValidation();

      expect(await applyAiResult(failed("ai.validate", request.id, "llm_failed"))).toBe("applied");

      expect(stored(request.id)).toMatchObject({ state: "failed", error_code: "llm_failed" });
      expect(pending().validation_state).toBeNull();
    });

    it("a validation that does not fit writes nothing on the version: failed, internal", async () => {
      const request = seedValidation();

      await applyAiResult(
        done("ai.validate", request.id, {
          verdict: "consistent",
          compared: 3,
          findings: [finding],
        }),
      );

      expect(stored(request.id)).toMatchObject({ state: "failed", error_code: "internal" });
      expect(pending().validation_state).toBeNull();
      expect(everythingLogged()).not.toContain(MARKER);
    });

    it("a result that came late writes nothing on the version", async () => {
      const request = seedValidation({
        state: "failed",
        error_code: "timeout",
        finished_at: DB_NOW,
      });

      expect(await applyAiResult(done("ai.validate", request.id, findingsResult))).toBe(
        "already_closed",
      );

      expect(pending().validation_state).toBeNull();
    });

    it("when the write on the version fails, the request stays queued for the result to be tried again", async () => {
      const request = { ...seedValidation() };
      h.failing = "writeFaqVersionValidation";

      await expect(applyAiResult(done("ai.validate", request.id, findingsResult))).rejects.toThrow(
        "the database is not there",
      );

      expect(stored(request.id)).toEqual(request);
      expect(pending().validation_state).toBeNull();
    });
  });

  describe("a kind the contract names before this module handles it", () => {
    for (const status of ["done", "failed"] as const) {
      it(`concludes a ${status} one without effect, with one log line`, async () => {
        const request = { ...seedRequest() };
        const kind = "ai.summarize" as "ai.triage";
        const result =
          status === "done"
            ? done(kind, request.id, { summary: QUESTION })
            : failed(kind, request.id, "llm_failed");

        expect(await applyAiResult(result)).toBe("unhandled");

        expect(stored(request.id)).toEqual(request);
        // No transaction was opened.
        expect(h.events).toEqual([]);
        expect(h.log).toHaveBeenCalledTimes(1);
        const [level, fields] = h.log.mock.calls[0]! as [string, unknown];
        expect(level).toBe("warn");
        expect(fields).toEqual({
          request_id: request.id,
          organization_id: ORG,
          kind: "ai.summarize",
          status,
        });
        expect(everythingLogged()).not.toContain(MARKER);
      });
    }
  });
});

// ----- The deadline -----

describe("closeOverdueAiRequests", () => {
  const NOW = new Date("2026-03-01T12:10:00.000Z");
  const due = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * 1000);

  it("closes every queued request past its deadline as failed, timeout", async () => {
    const overdue = seedRequest({ deadline_at: due(1) });
    const validation = seedRequest({ kind: "validate", deadline_at: due(600) });
    const theirs = seedRequest({ organization_id: OTHER_ORG, deadline_at: due(30) });

    expect(await closeOverdueAiRequests(NOW)).toBe(3);

    for (const request of [overdue, validation, theirs]) {
      expect(stored(request.id)).toMatchObject({
        state: "failed",
        error_code: "timeout",
        finished_at: NOW,
        result_json: null,
      });
    }
  });

  it("leaves alone what is not overdue, and what already ended", async () => {
    const waiting = { ...seedRequest({ deadline_at: new Date(NOW.getTime() + 1_000) }) };
    const exactly = { ...seedRequest({ deadline_at: NOW }) };
    const finished = {
      ...seedRequest({
        state: "done",
        result_json: suggestResult,
        deadline_at: due(900),
        finished_at: due(800),
      }),
    };
    const failedOne = {
      ...seedRequest({
        state: "failed",
        error_code: "llm_failed",
        deadline_at: due(900),
        finished_at: due(800),
      }),
    };

    expect(await closeOverdueAiRequests(NOW)).toBe(0);

    expect(stored(waiting.id)).toEqual(waiting);
    expect(stored(exactly.id)).toEqual(exactly);
    expect(stored(finished.id)).toEqual(finished);
    expect(stored(failedOne.id)).toEqual(failedOne);
  });

  it("works in batches, and stops at the limit of a run", async () => {
    const total = FAQ_AI_SWEEP_BATCH_SIZE + 5;
    for (let n = 0; n < total; n++) seedRequest({ deadline_at: due(1 + n) });

    expect(await closeOverdueAiRequests(NOW)).toBe(total);

    expect(h.events).toEqual(["expire", "expire"]);
    expect(FAQ_AI_SWEEP_BATCH_SIZE).toBe(100);
    expect(FAQ_AI_SWEEP_MAX_BATCHES).toBe(10);
  });

  it("names each request it gave up on, by its ids and its kind", async () => {
    const overdue = seedRequest({ kind: "validate", deadline_at: due(5) });

    await closeOverdueAiRequests(NOW);

    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, unknown];
    expect(level).toBe("warn");
    expect(fields).toEqual({
      request_id: overdue.id,
      organization_id: ORG,
      kind: "ai.validate",
      state: "failed",
      error_code: "timeout",
    });
  });

  it("a result that arrives afterwards finds the request closed", async () => {
    const overdue = seedRequest({ deadline_at: due(5) });
    await closeOverdueAiRequests(NOW);

    expect(await applyAiResult(done("ai.suggest_answer", overdue.id, suggestResult))).toBe(
      "already_closed",
    );
    expect(stored(overdue.id)).toMatchObject({ state: "failed", error_code: "timeout" });
  });

  it("an unexpected error is thrown", async () => {
    h.failing = "expireFaqAiRequests";
    await expect(closeOverdueAiRequests(NOW)).rejects.toThrow("the database is not there");
  });
});

// ----- The triage: a request the system opens -----

const CANDIDATES = [{ item_id: ITEM, question: `Do you accept cards? ${MARKER}` }];

/** What `takeNextTriage` hands the opening: the search, the attempt and what the job carries. */
function nextSearch(over: Record<string, unknown> = {}) {
  return {
    unansweredId: SEARCH,
    attempt: 1,
    payload: { text: SEARCH_TEXT, locale: "pt-BR", candidates: CANDIDATES },
    ...over,
  };
}

/** The organization has one search to send, then none. */
function oneSearchWaits(over: Record<string, unknown> = {}): void {
  h.takeNextTriage.mockImplementationOnce(async (organizationId: string) => {
    h.events.push(`take-next:${organizationId}`);
    return nextSearch(over);
  });
}

/** A triage on its way, as `startTriage` leaves it. */
function seedTriage(over: Partial<StoredRequest> = {}): StoredRequest {
  return seedRequest({
    kind: "triage",
    requested_by_type: "system",
    requested_by_id: null,
    unanswered_id: SEARCH,
    deadline_at: new Date(DB_NOW.getTime() + 600_000),
    ...over,
  });
}

describe("readAiResult, a triage", () => {
  const match = { outcome: "match", item_id: ITEM };
  const fresh = { outcome: "new", question: CLEAN_QUESTION, category: "Hours" };
  const discard = { outcome: "discard", reason: "personal_data" };

  it("reads each of the three outcomes", () => {
    for (const result of [match, fresh, { ...fresh, category: null }, discard]) {
      expect(readAiResult("triage", result)).toEqual({ ok: true, value: result });
    }
  });

  it("ignores a key this version does not know, and does not keep it", () => {
    expect(readAiResult("triage", { ...match, confidence: 0.9, notes: MARKER })).toEqual({
      ok: true,
      value: match,
    });
    expect(readAiResult("triage", { ...fresh, language: "en" })).toEqual({
      ok: true,
      value: fresh,
    });
    expect(readAiResult("triage", { ...discard, detail: SPOKEN })).toEqual({
      ok: true,
      value: discard,
    });
  });

  it("keeps only the keys of the outcome it names: the ones of another outcome are dropped", () => {
    expect(
      readAiResult("triage", { ...match, question: CLEAN_QUESTION, reason: "unclear" }),
    ).toEqual({ ok: true, value: match });
    expect(readAiResult("triage", { ...discard, item_id: ITEM })).toEqual({
      ok: true,
      value: discard,
    });
  });

  it("still requires every field of the outcome, within its limits", () => {
    for (const result of [
      { outcome: "match" },
      { outcome: "match", item_id: "abc" },
      { outcome: "new", category: null },
      { outcome: "new", question: CLEAN_QUESTION },
      { outcome: "new", question: "", category: null },
      { outcome: "new", question: "q".repeat(501), category: null },
      { outcome: "new", question: CLEAN_QUESTION, category: "" },
      { outcome: "new", question: CLEAN_QUESTION, category: "c".repeat(81) },
      { outcome: "discard" },
      { outcome: "discard", reason: "spam" },
      { outcome: "merge", item_id: ITEM },
      { item_id: ITEM },
      {},
    ]) {
      expect(readAiResult("triage", { ...result, extra: 1 }).ok, JSON.stringify(result)).toBe(
        false,
      );
    }
  });

  it("says where a result does not fit, by field, never with its content", () => {
    const read = readAiResult("triage", {
      outcome: "new",
      question: `${"q".repeat(500)}${SPOKEN}`,
      category: null,
    });
    expect(read).toEqual({ ok: false, issue: "too_big", field: "question" });
    const unknown = readAiResult("triage", { outcome: `merge ${SPOKEN}`, item_id: ITEM });
    expect(unknown).toMatchObject({ ok: false, field: "outcome" });
    expect(JSON.stringify(unknown)).not.toContain(SPOKEN);
  });

  it("agrees with the contract's own schema on a result that has no unknown key", () => {
    const results: unknown[] = [
      match,
      fresh,
      discard,
      { outcome: "match", item_id: 7 },
      { outcome: "new", question: "q".repeat(500), category: "c".repeat(80) },
      { outcome: "new", question: 7, category: null },
      { outcome: "discard", reason: "not_a_question" },
      { outcome: "discard", reason: "unclear" },
      { outcome: "discard", reason: null },
    ];
    for (const result of results) {
      expect(readAiResult("triage", result as Record<string, unknown>).ok).toBe(
        aiTriageResultSchema.safeParse(result).success,
      );
    }
  });
});

describe("startTriage", () => {
  it("opens the request by the system and puts its job on the queue after the commit", async () => {
    oneSearchWaits();

    const start = await startTriage(ORG);

    const row = onlyRequest();
    expect(start).toEqual({ started: true, request_id: row.id, unanswered_id: SEARCH });
    expect(row.id).toMatch(UUID_V7);
    expect(row).toMatchObject({
      organization_id: ORG,
      kind: "triage",
      state: "queued",
      // Opened by the system, about the search: no caller, no item, no version.
      requested_by_type: "system",
      requested_by_id: null,
      unanswered_id: SEARCH,
      item_id: null,
      version_id: null,
      version_updated_at: null,
      result_json: null,
      error_code: null,
      created_at: DB_NOW,
      // Ten minutes to answer, by default.
      deadline_at: new Date(DB_NOW.getTime() + 600_000),
      finished_at: null,
    });

    const [job] = jobs();
    expect(jobs()).toHaveLength(1);
    expect(job!.name).toBe("ai.triage");
    expect(job!.data).toEqual({
      request_id: row.id,
      organization_id: ORG,
      kind: "ai.triage",
      payload: { text: SEARCH_TEXT, locale: "pt-BR", candidates: CANDIDATES },
    });
    expect(knowledgeRequestSchema.safeParse(job!.data).success).toBe(true);
    // The request id is the job's id; tried three times; the job carries
    // customer speech and is gone once it is done.
    expect(job!.opts).toEqual({
      jobId: row.id,
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: { age: 3600 },
    });
    // One transaction under the organization's FAQ lock; the queue only after it.
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      `take-next:${ORG}`,
      "commit",
      "add:ai.triage",
    ]);
  });

  it("says it in one log line: ids, the attempt and how many candidates, never a text", async () => {
    oneSearchWaits({ attempt: 2 });

    await startTriage(ORG);

    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("info");
    expect(fields).toEqual({
      request_id: onlyRequest().id,
      organization_id: ORG,
      kind: "ai.triage",
      unanswered_id: SEARCH,
      attempt: 2,
      candidates: 1,
    });
    expect(everythingLogged()).not.toContain(SPOKEN);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("stores no text of the search on the request", async () => {
    oneSearchWaits();
    await startTriage(ORG);
    const rows = JSON.stringify([...h.requests.values()]);
    expect(rows).not.toContain(SPOKEN);
    expect(rows).not.toContain(MARKER);
    // The job is the only place the text goes to.
    expect(JSON.stringify(jobs()[0]!.data)).toContain(SPOKEN);
  });

  it("the deadline is the triage's own, not the one of a request a person waits for", async () => {
    h.env.FAQ_AI_TRIAGE_TIMEOUT_SECONDS = 900;
    h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 45;
    oneSearchWaits();
    await startTriage(ORG);
    expect(onlyRequest().deadline_at).toEqual(new Date(DB_NOW.getTime() + 900_000));
  });

  it("with the requests turned off nothing happens: nothing is read, nothing written", async () => {
    h.env.FAQ_AI_ENABLED = false;
    oneSearchWaits();

    expect(await startTriage(ORG)).toEqual({ started: false, reason: "disabled" });

    expect(h.events).toEqual([]);
    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  describe("one at a time per organization", () => {
    it("while a triage of the organization is on the queue, no other starts and no search is taken", async () => {
      seedTriage();
      oneSearchWaits();

      expect(await startTriage(ORG)).toEqual({ started: false, reason: "in_flight" });

      expect(h.requests.size).toBe(1);
      expect(h.events).toEqual(["begin", "lock-organization", "commit"]);
      expect(h.add).not.toHaveBeenCalled();
      expect(h.log).not.toHaveBeenCalled();
    });

    it("two starts for the same organization: the second finds the first in flight", async () => {
      oneSearchWaits();
      oneSearchWaits({ unansweredId: OTHER_SEARCH });

      const [first, second] = [await startTriage(ORG), await startTriage(ORG)];

      expect(first.started).toBe(true);
      expect(second).toEqual({ started: false, reason: "in_flight" });
      expect(h.requests.size).toBe(1);
      expect(jobs()).toHaveLength(1);
    });

    it("a triage that ended, another organization's, and a request of another kind do not hold it back", async () => {
      seedTriage({ state: "done", result_json: { outcome: "new" }, finished_at: DB_NOW });
      seedTriage({ state: "failed", error_code: "timeout", finished_at: DB_NOW });
      seedTriage({ organization_id: OTHER_ORG });
      seedRequest({ kind: "suggest_answer" });
      seedRequest({ kind: "validate" });
      oneSearchWaits();

      expect((await startTriage(ORG)).started).toBe(true);
    });
  });

  describe("the day's limit", () => {
    it("at the limit nothing starts and no search is taken", async () => {
      h.env.FAQ_AI_TRIAGE_PER_DAY = 2;
      seedTriage({ state: "done", result_json: { outcome: "new" }, finished_at: DB_NOW });
      seedTriage({ state: "failed", error_code: "llm_failed", finished_at: DB_NOW });
      oneSearchWaits();

      expect(await startTriage(ORG)).toEqual({ started: false, reason: "limit" });

      expect(h.requests.size).toBe(2);
      expect(h.events).toEqual(["begin", "lock-organization", "commit"]);
      expect(h.add).not.toHaveBeenCalled();
      // Said once, with the organization and the limit.
      expect(h.log).toHaveBeenCalledTimes(1);
      expect(h.log.mock.calls[0]![0]).toBe("info");
      expect(h.log.mock.calls[0]![1]).toEqual({
        organization_id: ORG,
        kind: "ai.triage",
        limit: 2,
      });
    });

    it("counts the triages of the last 24 hours, whatever became of them", async () => {
      expect(FAQ_AI_TRIAGE_WINDOW_SECONDS).toBe(86_400);
      h.env.FAQ_AI_TRIAGE_PER_DAY = 1;
      seedTriage({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 86_399_000),
      });
      oneSearchWaits();
      expect(await startTriage(ORG)).toEqual({ started: false, reason: "limit" });
    });

    it("a triage older than a day, another organization's, and the other kinds do not count", async () => {
      h.env.FAQ_AI_TRIAGE_PER_DAY = 1;
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedTriage({
        state: "done",
        result_json: { outcome: "new" },
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 86_400_000),
      });
      seedTriage({
        organization_id: OTHER_ORG,
        state: "done",
        result_json: {},
        finished_at: DB_NOW,
      });
      seedRequest({ kind: "suggest_answer" });
      oneSearchWaits();

      expect((await startTriage(ORG)).started).toBe(true);
    });

    it("the triages do not count against what a person may ask for", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedTriage();
      await expect(
        requestSuggestion(ORG, { question: QUESTION }, callerOf()),
      ).resolves.toMatchObject({ kind: "suggest_answer", state: "queued" });
    });
  });

  it("with no search to send nothing is opened", async () => {
    expect(await startTriage(ORG)).toEqual({ started: false, reason: "nothing" });

    expect(h.requests.size).toBe(0);
    expect(h.events).toEqual(["begin", "lock-organization", `take-next:${ORG}`, "commit"]);
    expect(h.add).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  it("an organization that does not exist has nothing to send", async () => {
    oneSearchWaits();
    expect(await startTriage(UNKNOWN_ID)).toEqual({ started: false, reason: "nothing" });
    expect(h.takeNextTriage).not.toHaveBeenCalled();
    expect(h.requests.size).toBe(0);
  });

  it("a search the contract does not take is not sent: its attempt stays counted, and no row is opened", async () => {
    oneSearchWaits({ payload: { text: "", locale: "pt-BR", candidates: CANDIDATES } });

    expect(await startTriage(ORG)).toEqual({ started: false, reason: "unsendable" });

    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
    // The transaction that counted the attempt was not undone.
    expect(h.events).toEqual(["begin", "lock-organization", `take-next:${ORG}`, "commit"]);
    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("warn");
    expect(fields).toEqual({
      organization_id: ORG,
      kind: "ai.triage",
      unanswered_id: SEARCH,
      attempt: 1,
      field: "payload.text",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  describe("a queue that is down", () => {
    it("is not an error: the row is failed with not_queued, and the start says so", async () => {
      oneSearchWaits();
      h.add.mockRejectedValueOnce(new Error(`ERR job data too large: ${SEARCH_TEXT}`));

      const start = await startTriage(ORG);

      const row = onlyRequest();
      expect(start).toEqual({ started: false, reason: "not_queued", request_id: row.id });
      expect(row).toMatchObject({
        kind: "triage",
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
        result_json: null,
      });
      // One line: the ids, the kind and the class of the error.
      expect(h.log).toHaveBeenCalledTimes(1);
      const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
      expect(level).toBe("warn");
      expect(fields).toEqual({
        request_id: row.id,
        organization_id: ORG,
        kind: "ai.triage",
        error: "Error",
      });
      expect(everythingLogged()).not.toContain(SPOKEN);
    });

    it("no longer holds the organization back: the next start opens another", async () => {
      oneSearchWaits();
      h.add.mockRejectedValueOnce(new Error("Connection is closed."));
      await startTriage(ORG);
      oneSearchWaits({ unansweredId: OTHER_SEARCH });

      expect(await startTriage(ORG)).toMatchObject({ started: true, unanswered_id: OTHER_SEARCH });
      expect(h.requests.size).toBe(2);
    });

    it("still says so when the row cannot be closed; its deadline closes it later", async () => {
      oneSearchWaits();
      h.add.mockRejectedValueOnce(new Error("Connection is closed."));
      h.failing = "closeFaqAiRequest";

      expect(await startTriage(ORG)).toMatchObject({ started: false, reason: "not_queued" });

      expect(onlyRequest().state).toBe("queued");
      expect(h.log).toHaveBeenCalledTimes(2);
      expect(everythingLogged()).not.toContain("the database is not there");
    });
  });

  it("when the insert fails nothing is queued, and the error is thrown", async () => {
    oneSearchWaits();
    h.failing = "insertFaqAiRequest";

    await expect(startTriage(ORG)).rejects.toThrow("the database is not there");

    expect(h.requests.size).toBe(0);
    expect(h.add).not.toHaveBeenCalled();
    expect(h.events).toEqual(["begin", "lock-organization", `take-next:${ORG}`, "rollback"]);
  });
});

describe("startDueTriages", () => {
  it("starts one triage for each organization the listing names, and says how many", async () => {
    h.due = [ORG, OTHER_ORG];
    oneSearchWaits();
    oneSearchWaits({ unansweredId: OTHER_SEARCH });

    expect(await startDueTriages()).toBe(2);

    expect([...h.requests.values()].map((row) => [row.organization_id, row.unanswered_id])).toEqual(
      [
        [ORG, SEARCH],
        [OTHER_ORG, OTHER_SEARCH],
      ],
    );
    expect(jobs().map((job) => job.data.organization_id)).toEqual([ORG, OTHER_ORG]);
    // Each start is its own transaction, and its job is on the queue before the next one begins.
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      `take-next:${ORG}`,
      "commit",
      "add:ai.triage",
      "begin",
      "lock-organization",
      `take-next:${OTHER_ORG}`,
      "commit",
      "add:ai.triage",
    ]);
  });

  it("asks for the organizations with a search to send, none in flight and room in the day's limit", async () => {
    h.env.FAQ_AI_TRIAGE_MAX_ATTEMPTS = 3;
    h.env.FAQ_AI_TRIAGE_PER_DAY = 40;

    expect(await startDueTriages()).toBe(0);

    expect(FAQ_AI_TRIAGE_SWEEP_BATCH_SIZE).toBe(100);
    expect(h.dueAsked).toEqual([
      { maxAttempts: 3, perWindow: 40, windowSeconds: 86_400, limit: 100 },
    ]);
  });

  it("counts only what was started: an organization that has nothing by then is not counted", async () => {
    h.due = [ORG, OTHER_ORG];
    seedTriage({ organization_id: OTHER_ORG });
    // ORG has no search any more; OTHER_ORG got a triage in flight meanwhile.

    expect(await startDueTriages()).toBe(0);

    expect(h.requests.size).toBe(1);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("with the requests turned off starts nothing, and does not even ask", async () => {
    h.env.FAQ_AI_ENABLED = false;
    h.due = [ORG];
    oneSearchWaits();

    expect(await startDueTriages()).toBe(0);

    expect(h.dueAsked).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("stops at the first request the queue does not take: the rest waits for the next run", async () => {
    h.due = [ORG, OTHER_ORG];
    oneSearchWaits();
    oneSearchWaits({ unansweredId: OTHER_SEARCH });
    h.add.mockRejectedValueOnce(new Error("Connection is closed."));

    expect(await startDueTriages()).toBe(0);

    expect(h.requests.size).toBe(1);
    expect(onlyRequest()).toMatchObject({ organization_id: ORG, error_code: "not_queued" });
    expect(h.takeNextTriage).toHaveBeenCalledTimes(1);
  });

  it("an unexpected error is thrown", async () => {
    h.failing = "listFaqTriageDueOrganizations";
    await expect(startDueTriages()).rejects.toThrow("the database is not there");
  });
});

describe("applyAiResult, a triage", () => {
  const match = { outcome: "match", item_id: OTHER_ITEM };
  const fresh = { outcome: "new", question: CLEAN_QUESTION, category: `Hours ${MARKER}` };
  const discard = { outcome: "discard", reason: "not_a_question" };

  it("done: the request is closed and the outcome applied in the same transaction", async () => {
    const request = seedTriage();

    expect(await applyAiResult(done("ai.triage", request.id, match, { usage }))).toBe("applied");

    expect(stored(request.id)).toMatchObject({
      state: "done",
      result_json: match,
      error_code: null,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "example/model",
      finished_at: DB_NOW,
    });
    expect(h.applyTriageOutcome).toHaveBeenCalledTimes(1);
    const [closed, result] = h.applyTriageOutcome.mock.calls[0]! as [FaqAiRequestRow, unknown];
    expect(closed).toMatchObject({
      id: request.id,
      organization_id: ORG,
      kind: "triage",
      state: "done",
      unanswered_id: SEARCH,
    });
    expect(result).toEqual(match);
    // Inside the transaction that closed the request; the next start comes after it.
    expect(h.events.slice(0, 3)).toEqual(["begin", "apply-outcome", "commit"]);
  });

  it("keeps on the request what the harness decided, never the question it wrote", async () => {
    const kept: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [match, { outcome: "match", item_id: OTHER_ITEM }],
      [fresh, { outcome: "new" }],
      [discard, { outcome: "discard", reason: "not_a_question" }],
    ];
    for (const [result, expected] of kept) {
      const request = seedTriage({
        id: `01890a5d-ac96-774b-bcce-${String(h.requests.size + 50).padStart(12, "0")}`,
      });
      await applyAiResult(done("ai.triage", request.id, result));
      expect(stored(request.id).result_json, String(result["outcome"])).toEqual(expected);
      // The whole result is what the outcome is applied with.
      expect(h.applyTriageOutcome.mock.calls.at(-1)![1]).toEqual(result);
    }
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
  });

  it("logs ids, the outcome and what became of the search, and nothing of the question", async () => {
    const request = seedTriage();
    h.applyTriageOutcome.mockImplementationOnce(async () => ({
      outcome: "new",
      unanswered_id: SEARCH,
      unanswered_status: "discarded",
      reason: "item_limit",
    }));

    await applyAiResult(done("ai.triage", request.id, fresh, { usage }));

    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("info");
    expect(fields).toEqual({
      request_id: request.id,
      organization_id: ORG,
      kind: "ai.triage",
      state: "done",
      input_tokens: 1200,
      output_tokens: 85,
      outcome: "new",
      unanswered_id: SEARCH,
      unanswered_status: "discarded",
      reason: "item_limit",
    });
    expect(everythingLogged()).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain("Sundays");
  });

  it("ignores a key this version does not know", async () => {
    const request = seedTriage();

    expect(await applyAiResult(done("ai.triage", request.id, { ...match, confidence: 0.4 }))).toBe(
      "applied",
    );

    expect(stored(request.id)).toMatchObject({ state: "done", result_json: match });
    expect(h.applyTriageOutcome.mock.calls[0]![1]).toEqual(match);
  });

  it("a done result that does not fit closes the request as failed, internal, and applies nothing", async () => {
    for (const result of [
      { outcome: "match" },
      { outcome: "new", question: `${"q".repeat(500)}${MARKER}`, category: null },
      { outcome: "discard", reason: "spam" },
      { outcome: "merge", item_id: OTHER_ITEM },
    ]) {
      h.requests.clear();
      const request = seedTriage();

      expect(await applyAiResult(done("ai.triage", request.id, result, { usage }))).toBe("applied");

      expect(stored(request.id), JSON.stringify(result).slice(0, 40)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
        input_tokens: 1200,
      });
    }
    expect(h.applyTriageOutcome).not.toHaveBeenCalled();
    expect(h.log.mock.calls.every(([level]) => level === "warn")).toBe(true);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("failed: the request is closed with the harness's code, and nothing is applied", async () => {
    for (const code of ["llm_failed", "llm_invalid_output", "invalid_payload", "internal"]) {
      h.requests.clear();
      const request = seedTriage();

      expect(await applyAiResult(failed("ai.triage", request.id, code, { usage }))).toBe("applied");

      expect(stored(request.id), code).toMatchObject({
        state: "failed",
        error_code: code,
        result_json: null,
        model: "example/model",
      });
    }
    expect(h.applyTriageOutcome).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("when applying the outcome fails, the request stays queued for the result to be tried again", async () => {
    const request = { ...seedTriage() };
    h.applyTriageOutcome.mockRejectedValueOnce(new Error("the database is not there"));

    await expect(applyAiResult(done("ai.triage", request.id, match))).rejects.toThrow(
      "the database is not there",
    );

    expect(stored(request.id)).toEqual(request);
    // Nothing ended: no next triage is started.
    expect(h.events).toEqual(["begin", "rollback"]);
    expect(h.takeNextTriage).not.toHaveBeenCalled();
  });

  describe("the next one", () => {
    it("starts right after a done result: the organization's next search goes out", async () => {
      const request = seedTriage();
      oneSearchWaits({ unansweredId: OTHER_SEARCH });

      expect(await applyAiResult(done("ai.triage", request.id, match))).toBe("applied");

      const next = [...h.requests.values()].find((row) => row.id !== request.id)!;
      expect(next).toMatchObject({
        organization_id: ORG,
        kind: "triage",
        state: "queued",
        unanswered_id: OTHER_SEARCH,
      });
      expect(jobs().map((job) => job.data.request_id)).toEqual([next.id]);
      expect(h.events).toEqual([
        "begin",
        "apply-outcome",
        "commit",
        "begin",
        "lock-organization",
        `take-next:${ORG}`,
        "commit",
        "add:ai.triage",
      ]);
    });

    it("starts after a failed result, and after a done one that did not fit", async () => {
      for (const result of [
        (id: string) => failed("ai.triage", id, "llm_failed"),
        (id: string) => done("ai.triage", id, { outcome: "match" }),
      ]) {
        h.requests.clear();
        h.takeNextTriage.mockClear();
        const request = seedTriage();
        oneSearchWaits({ unansweredId: OTHER_SEARCH });

        expect(await applyAiResult(result(request.id))).toBe("applied");

        expect(h.takeNextTriage).toHaveBeenCalledTimes(1);
        expect(h.takeNextTriage).toHaveBeenCalledWith(ORG);
        expect(h.requests.size).toBe(2);
      }
    });

    it("does not start for a result that changed nothing: repeated, late, or for nobody", async () => {
      const ended = seedTriage({ state: "failed", error_code: "timeout", finished_at: DB_NOW });

      expect(await applyAiResult(done("ai.triage", ended.id, match))).toBe("already_closed");
      expect(await applyAiResult(done("ai.triage", UNKNOWN_ID, match))).toBe("unknown");

      expect(h.takeNextTriage).not.toHaveBeenCalled();
      expect(h.requests.size).toBe(1);
    });

    it("is of the organization of the result only", async () => {
      const request = seedTriage({ organization_id: OTHER_ORG });
      await applyAiResult(done("ai.triage", request.id, match, { organization_id: OTHER_ORG }));
      expect(h.takeNextTriage).toHaveBeenCalledTimes(1);
      expect(h.takeNextTriage).toHaveBeenCalledWith(OTHER_ORG);
    });

    it("when it cannot be started the result stays applied, and the sweep starts it", async () => {
      const request = seedTriage();
      h.takeNextTriage.mockRejectedValueOnce(new Error(`params: ${SEARCH_TEXT}`));

      expect(await applyAiResult(done("ai.triage", request.id, match))).toBe("applied");

      expect(stored(request.id).state).toBe("done");
      const [level, fields] = h.log.mock.calls.at(-1)! as [string, Record<string, unknown>];
      expect(level).toBe("error");
      expect(fields).toEqual({ organization_id: ORG, kind: "ai.triage", error: "Error" });
      expect(everythingLogged()).not.toContain(SPOKEN);
    });

    it("a suggestion or a validation that ends starts no triage", async () => {
      const request = seedRequest();
      await applyAiResult(done("ai.suggest_answer", request.id, suggestResult));
      expect(h.takeNextTriage).not.toHaveBeenCalled();
    });
  });

  it("the deadline closes a triage as any request, and names its kind", async () => {
    const overdue = seedTriage({ deadline_at: new Date(DB_NOW.getTime() - 1000) });

    expect(await closeOverdueAiRequests(DB_NOW)).toBe(1);

    expect(stored(overdue.id)).toMatchObject({ state: "failed", error_code: "timeout" });
    expect(h.log.mock.calls[0]![1]).toMatchObject({ request_id: overdue.id, kind: "ai.triage" });
    expect(await applyAiResult(done("ai.triage", overdue.id, match))).toBe("already_closed");
    expect(h.applyTriageOutcome).not.toHaveBeenCalled();
  });
});

// ----- The generation of test questions: a long request a person asks for -----

const GENERATED_ITEM_QUESTION = { text: `Do you bring orders home? ${MARKER}`, item_id: ITEM };
const GENERATED_OFF_BASE_QUESTION = { text: `Do you sell gift cards? ${MARKER}`, item_id: null };
const generateResult = {
  questions: [GENERATED_ITEM_QUESTION, GENERATED_OFF_BASE_QUESTION],
  dropped: 1,
};

/** What `prepareGeneration` hands the opening: what the job carries, and the counts of it. */
function generation(over: Record<string, unknown> = {}) {
  return {
    payload: {
      locale: "pt-BR",
      items: [
        {
          item_id: ITEM,
          question: QUESTION,
          answer: ANSWER,
          sensitive: false,
          want: 3,
          existing: [`Do you deliver on Sundays? ${MARKER}`],
        },
      ],
      off_base: { want: 10, existing: [] },
    },
    asked: { items: 1, item_questions: 3, off_base_questions: 10, questions: 13 },
    ...over,
  };
}

/** The organization has something to ask a generation for. */
function somethingToGenerate(over: Record<string, unknown> = {}): void {
  h.prepareGeneration.mockImplementation(async (organizationId: string) => {
    h.events.push(`prepare-generation:${organizationId}`);
    return generation(over);
  });
}

/** A generation on its way, as `requestQuestionGeneration` leaves it. */
function seedGeneration(over: Partial<StoredRequest> = {}): StoredRequest {
  return seedRequest({
    kind: "generate_questions",
    deadline_at: new Date(DB_NOW.getTime() + 900_000),
    ...over,
  });
}

describe("readAiResult, a generation", () => {
  it("reads the questions the harness wrote and how many it left out", () => {
    expect(readAiResult("generate_questions", generateResult)).toEqual({
      ok: true,
      value: generateResult,
    });
    // It may bring none: everything the model wrote was left out.
    expect(readAiResult("generate_questions", { questions: [], dropped: 7 })).toEqual({
      ok: true,
      value: { questions: [], dropped: 7 },
    });
  });

  it("ignores a key this version does not know, in the result and in each question", () => {
    const read = readAiResult("generate_questions", {
      ...generateResult,
      notes: MARKER,
      questions: [
        { ...GENERATED_ITEM_QUESTION, style: "informal" },
        { ...GENERATED_OFF_BASE_QUESTION, reason: MARKER },
      ],
    });
    expect(read).toEqual({ ok: true, value: generateResult });
  });

  it("still requires every field, within its limits", () => {
    for (const result of [
      { questions: [GENERATED_ITEM_QUESTION] },
      { dropped: 0 },
      { questions: "none", dropped: 0 },
      { questions: [GENERATED_ITEM_QUESTION], dropped: -1 },
      { questions: [GENERATED_ITEM_QUESTION], dropped: 1.5 },
      { questions: [{ text: GENERATED_ITEM_QUESTION.text }], dropped: 0 },
      { questions: [{ item_id: ITEM }], dropped: 0 },
      { questions: [{ text: "", item_id: null }], dropped: 0 },
      { questions: [{ text: "q".repeat(501), item_id: null }], dropped: 0 },
      { questions: [{ text: "Do you deliver?", item_id: "abc" }], dropped: 0 },
      { questions: ["Do you deliver?"], dropped: 0 },
      { questions: Array.from({ length: 301 }, () => GENERATED_OFF_BASE_QUESTION), dropped: 0 },
      {},
    ]) {
      expect(
        readAiResult("generate_questions", { ...result, extra: 1 }).ok,
        JSON.stringify(result).slice(0, 60),
      ).toBe(false);
    }
    // As many as one request can ask for.
    expect(
      readAiResult("generate_questions", {
        questions: Array.from({ length: 300 }, () => GENERATED_OFF_BASE_QUESTION),
        dropped: 0,
      }).ok,
    ).toBe(true);
  });

  it("says where a result does not fit, by field, never with its content", () => {
    const read = readAiResult("generate_questions", {
      questions: [GENERATED_ITEM_QUESTION, { text: `${"q".repeat(500)}${MARKER}`, item_id: null }],
      dropped: 0,
    });
    expect(read).toEqual({ ok: false, issue: "too_big", field: "questions.1.text" });
    const badItem = readAiResult("generate_questions", {
      questions: [{ text: "Do you deliver?", item_id: MARKER }],
      dropped: 0,
    });
    expect(badItem).toMatchObject({ ok: false, field: "questions.0.item_id" });
    expect(JSON.stringify(badItem)).not.toContain(MARKER);
  });

  it("agrees with the contract's own schema on a result that has no unknown key", () => {
    const results: unknown[] = [
      generateResult,
      { questions: [], dropped: 0 },
      { questions: [{ text: "q".repeat(500), item_id: null }], dropped: 300 },
      { questions: [{ text: 7, item_id: null }], dropped: 0 },
      { questions: [GENERATED_ITEM_QUESTION], dropped: null },
    ];
    for (const result of results) {
      expect(readAiResult("generate_questions", result as Record<string, unknown>).ok).toBe(
        aiGenerateQuestionsResultSchema.safeParse(result).success,
      );
    }
  });
});

describe("requestQuestionGeneration", () => {
  it("inserts the request queued and puts its job on the batch queue after the commit", async () => {
    somethingToGenerate();

    const row = await requestQuestionGeneration(ORG, callerOf("admin"));

    expect(row).toMatchObject({
      organization_id: ORG,
      kind: "generate_questions",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      // About no item, no version and no search.
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      error_code: null,
      created_at: DB_NOW,
      // Fifteen minutes to answer, by default.
      deadline_at: new Date(DB_NOW.getTime() + 900_000),
      finished_at: null,
    });
    expect(row.id).toMatch(UUID_V7);
    expect(onlyRequest().id).toBe(row.id);

    const [job] = batchJobs();
    expect(batchJobs()).toHaveLength(1);
    expect(job!.name).toBe("ai.generate_questions");
    expect(job!.data).toEqual({
      request_id: row.id,
      organization_id: ORG,
      kind: "ai.generate_questions",
      payload: generation().payload,
    });
    expect(knowledgeRequestSchema.safeParse(job!.data).success).toBe(true);
    // The request id is the job's id; a long request is tried once, and kept one hour either way.
    expect(job!.opts).toEqual({
      jobId: row.id,
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
    // Never on the queue of the short requests.
    expect(h.add).not.toHaveBeenCalled();
    // Under the organization's FAQ lock; recorded once the row exists; queued only after the commit.
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      `prepare-generation:${ORG}`,
      "record-generation",
      "commit",
      "add-batch:ai.generate_questions",
    ]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it("records who asked and what was asked for, with the row that was inserted", async () => {
    somethingToGenerate();
    const caller = callerOf(
      "admin",
      { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
      "Example reason",
    );

    const row = await requestQuestionGeneration(ORG, caller);

    expect(row).toMatchObject({ requested_by_type: "staff", requested_by_id: STAFF_ID });
    expect(h.recordGenerationRequested).toHaveBeenCalledTimes(1);
    const [recorded, asked, by] = h.recordGenerationRequested.mock.calls[0]! as [
      FaqAiRequestRow,
      unknown,
      unknown,
    ];
    expect(recorded).toMatchObject({
      id: row.id,
      organization_id: ORG,
      kind: "generate_questions",
    });
    expect(asked).toEqual({ items: 1, item_questions: 3, off_base_questions: 10, questions: 13 });
    // The caller as it came: the audit trail takes its author and its reason from it.
    expect(by).toBe(caller);
  });

  it("the deadline is the generation's own, not the one of a short request", async () => {
    h.env.FAQ_AI_GENERATE_TIMEOUT_SECONDS = 1200;
    h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 45;
    somethingToGenerate();
    const row = await requestQuestionGeneration(ORG, callerOf("admin"));
    expect(row.deadline_at).toEqual(new Date(DB_NOW.getTime() + 1_200_000));
  });

  it("needs an admin: an operator is refused before anything is read", async () => {
    somethingToGenerate();
    const err = await rejection(requestQuestionGeneration(ORG, callerOf("operator")));
    expect(err).toMatchObject({
      code: "FORBIDDEN",
      httpStatus: 403,
      details: { required_role: "admin" },
    });
    expect(h.events).toEqual([]);
    expect(h.requests.size).toBe(0);
  });

  it("with the requests turned off: 503 FAQ_AI_DISABLED, and nothing is read or written", async () => {
    h.env.FAQ_AI_ENABLED = false;
    somethingToGenerate();
    const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));
    expect(err).toMatchObject({ code: "FAQ_AI_DISABLED", httpStatus: 503 });
    expect(h.events).toEqual([]);
    expect(h.requests.size).toBe(0);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("an organization that does not exist is not found", async () => {
    somethingToGenerate();
    const err = await rejection(requestQuestionGeneration(UNKNOWN_ID, callerOf("admin")));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(h.prepareGeneration).not.toHaveBeenCalled();
    expect(h.requests.size).toBe(0);
  });

  describe("the day's limit", () => {
    it("refuses past it with 429 and when to try again; no row is written and nothing is prepared", async () => {
      h.env.FAQ_AI_GENERATE_PER_DAY = 2;
      seedGeneration({
        state: "done",
        result_json: { written: 0, inserted: 0, skipped: 0, dropped: 0 },
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 80_000_000),
      });
      seedGeneration({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 3_600_000),
      });
      somethingToGenerate();

      const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

      expect(FAQ_AI_GENERATE_WINDOW_SECONDS).toBe(86_400);
      expect(err).toMatchObject({
        code: "RATE_LIMITED",
        httpStatus: 429,
        // The oldest one leaves the 24 hours in 6 400 seconds.
        details: { retry_after_seconds: 6400, scope: "faq-ai-generate-questions" },
      });
      expect(h.requests.size).toBe(2);
      expect(h.prepareGeneration).not.toHaveBeenCalled();
      expect(h.recordGenerationRequested).not.toHaveBeenCalled();
      expect(h.batchAdd).not.toHaveBeenCalled();
      expect(h.events).toEqual(["begin", "lock-organization", "rollback"]);
    });

    it("counts the generations of the last 24 hours, whatever became of them", async () => {
      h.env.FAQ_AI_GENERATE_PER_DAY = 1;
      seedGeneration({
        state: "failed",
        error_code: "timeout",
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 86_399_000),
      });
      somethingToGenerate();
      expect((await rejection(requestQuestionGeneration(ORG, callerOf("admin")))).code).toBe(
        "RATE_LIMITED",
      );
    });

    it("one older than a day, another organization's and the other kinds do not count", async () => {
      h.env.FAQ_AI_GENERATE_PER_DAY = 1;
      seedGeneration({
        state: "done",
        result_json: { written: 0, inserted: 0, skipped: 0, dropped: 0 },
        finished_at: DB_NOW,
        created_at: new Date(DB_NOW.getTime() - 86_400_000),
      });
      seedGeneration({
        organization_id: OTHER_ORG,
        state: "failed",
        error_code: "timeout",
        finished_at: DB_NOW,
      });
      seedRequest({ kind: "suggest_answer" });
      seedRequest({ kind: "validate" });
      seedTriage();
      somethingToGenerate();

      await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
        kind: "generate_questions",
        state: "queued",
      });
    });

    it("the generations do not count against what a person who edits may ask for", async () => {
      h.env.FAQ_AI_SUGGEST_PER_MINUTE = 1;
      seedGeneration();
      await expect(
        requestSuggestion(ORG, { question: QUESTION }, callerOf()),
      ).resolves.toMatchObject({ kind: "suggest_answer", state: "queued" });
    });
  });

  describe("one at a time per organization", () => {
    it("asked while another is queued: 409 FAQ_INVALID_STATE, generation_running, and no row", async () => {
      const running = { ...seedGeneration() };
      somethingToGenerate();

      const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: { action: "generate_questions", reason: "generation_running" },
      });
      expect(h.requests.size).toBe(1);
      expect(stored(running.id)).toEqual(running);
      // Nothing was prepared, recorded or queued.
      expect(h.prepareGeneration).not.toHaveBeenCalled();
      expect(h.recordGenerationRequested).not.toHaveBeenCalled();
      expect(h.batchAdd).not.toHaveBeenCalled();
      expect(h.events).toEqual(["begin", "lock-organization", "rollback"]);
    });

    it("two asked one after the other: the second finds the first on its way", async () => {
      somethingToGenerate();

      const first = await requestQuestionGeneration(ORG, callerOf("admin"));
      const second = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

      expect(first.state).toBe("queued");
      expect(second).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { reason: "generation_running" },
      });
      expect(h.requests.size).toBe(1);
      expect(batchJobs()).toHaveLength(1);
    });

    it("a generation that ended, another organization's, and a request of another kind do not hold it back", async () => {
      seedGeneration({
        state: "done",
        result_json: { written: 2, inserted: 2, skipped: 0, dropped: 0 },
        finished_at: DB_NOW,
      });
      seedGeneration({ state: "failed", error_code: "timeout", finished_at: DB_NOW });
      seedGeneration({ organization_id: OTHER_ORG });
      seedRequest({ kind: "suggest_answer" });
      seedRequest({ kind: "validate" });
      seedTriage();
      somethingToGenerate();

      await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
        state: "queued",
      });
    });

    it("the limit is judged first: at the limit with one on its way, the answer is the limit's", async () => {
      h.env.FAQ_AI_GENERATE_PER_DAY = 1;
      seedGeneration();
      somethingToGenerate();
      const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));
      expect(err).toMatchObject({ code: "RATE_LIMITED", details: { retry_after_seconds: 86_400 } });
    });
  });

  it("with nothing to ask for: 409 FAQ_INVALID_STATE, nothing_to_generate, and no row", async () => {
    // The default of this file: `prepareGeneration` finds nothing to ask for.
    const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

    expect(err).toMatchObject({
      code: "FAQ_INVALID_STATE",
      httpStatus: 409,
      details: { action: "generate_questions", reason: "nothing_to_generate" },
    });
    expect(h.requests.size).toBe(0);
    expect(h.recordGenerationRequested).not.toHaveBeenCalled();
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      `prepare-generation:${ORG}`,
      "rollback",
    ]);
  });

  it("a refusal does not count against the day's limit: the next one that has something goes through", async () => {
    h.env.FAQ_AI_GENERATE_PER_DAY = 1;
    await rejection(requestQuestionGeneration(ORG, callerOf("admin")));
    somethingToGenerate();
    await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
      state: "queued",
    });
  });

  it("a payload the contract does not take is a server fault: no row, no job, no text in the error", async () => {
    const payload = generation().payload;
    somethingToGenerate({
      payload: { ...payload, items: [{ ...payload.items[0]!, want: 9 }] },
    });

    const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

    expect(err).toMatchObject({ code: "INTERNAL", httpStatus: 500 });
    expect(err.message).toContain("payload.items.0.want");
    expect(`${err.message} ${JSON.stringify(err.details ?? {})}`).not.toContain(MARKER);
    expect(h.requests.size).toBe(0);
    expect(h.recordGenerationRequested).not.toHaveBeenCalled();
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  describe("a batch queue that is down", () => {
    it("answers 502 naming the batch queue, and the row is failed with not_queued", async () => {
      somethingToGenerate();
      h.batchAdd.mockRejectedValueOnce(new Error(`ERR job data too large: ${ANSWER}`));

      const err = await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

      const row = onlyRequest();
      expect(err).toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        httpStatus: 502,
        details: { dependency: "knowledge_batch_queue", request_id: row.id },
      });
      expect(row).toMatchObject({
        kind: "generate_questions",
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
        result_json: null,
      });
      // One line: the ids, the kind and the class of the error.
      expect(h.log).toHaveBeenCalledTimes(1);
      const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
      expect(level).toBe("warn");
      expect(fields).toEqual({
        request_id: row.id,
        organization_id: ORG,
        kind: "ai.generate_questions",
        error: "Error",
      });
      expect(everythingLogged()).not.toContain(MARKER);
      expect(`${err.message} ${JSON.stringify(err.details)} ${err.stack}`).not.toContain(MARKER);
    });

    it("no longer holds the organization back: the next one asked opens another", async () => {
      somethingToGenerate();
      h.batchAdd.mockRejectedValueOnce(new Error("Connection is closed."));
      await rejection(requestQuestionGeneration(ORG, callerOf("admin")));

      await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
        state: "queued",
      });
      expect(h.requests.size).toBe(2);
    });

    it("a requests queue that is down does not stop a generation: each queue has its own pause", async () => {
      h.ready = false;
      h.add.mockRejectedValue(new Error("Connection is closed."));
      await rejection(requestSuggestion(ORG, { question: QUESTION }, callerOf()));
      somethingToGenerate();

      await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
        state: "queued",
      });
      expect(batchJobs()).toHaveLength(1);
    });
  });

  it("when the insert fails nothing is recorded or queued, and the error is thrown", async () => {
    somethingToGenerate();
    h.failing = "insertFaqAiRequest";
    await expect(requestQuestionGeneration(ORG, callerOf("admin"))).rejects.toThrow(
      "the database is not there",
    );
    expect(h.requests.size).toBe(0);
    expect(h.recordGenerationRequested).not.toHaveBeenCalled();
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("when the audit event cannot be written the request is not opened", async () => {
    somethingToGenerate();
    h.recordGenerationRequested.mockRejectedValueOnce(new Error("the database is not there"));
    await expect(requestQuestionGeneration(ORG, callerOf("admin"))).rejects.toThrow(
      "the database is not there",
    );
    expect(h.requests.size).toBe(0);
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(h.events.at(-1)).toBe("rollback");
  });

  it("stores no text of the request", async () => {
    somethingToGenerate();
    await requestQuestionGeneration(ORG, callerOf("admin"));
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
    // The job is the only place the text goes to.
    expect(JSON.stringify(batchJobs()[0]!.data)).toContain(MARKER);
  });

  it("whoever asked reads it as any request a person asked for", async () => {
    somethingToGenerate();
    const row = await requestQuestionGeneration(ORG, callerOf("admin"));
    // Reading asks for what reading the FAQ asks for.
    await expect(getAiRequest(ORG, row.id, callerOf("operator"))).resolves.toMatchObject({
      id: row.id,
      kind: "generate_questions",
      state: "queued",
    });
    expect((await rejection(getAiRequest(OTHER_ORG, row.id, callerOf("admin")))).code).toBe(
      "NOT_FOUND",
    );
  });
});

describe("applyAiResult, a generation", () => {
  it("done: the request is closed and the questions applied in the same transaction", async () => {
    const request = seedGeneration();

    expect(
      await applyAiResult(done("ai.generate_questions", request.id, generateResult, { usage })),
    ).toBe("applied");

    expect(stored(request.id)).toMatchObject({
      state: "done",
      error_code: null,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "example/model",
      finished_at: DB_NOW,
    });
    expect(h.applyGeneratedQuestions).toHaveBeenCalledTimes(1);
    const [closed, result] = h.applyGeneratedQuestions.mock.calls[0]! as [FaqAiRequestRow, unknown];
    expect(closed).toMatchObject({
      id: request.id,
      organization_id: ORG,
      kind: "generate_questions",
      state: "done",
    });
    // The whole result is what the questions are applied with.
    expect(result).toEqual(generateResult);
    expect(h.events.slice(0, 3)).toEqual(["begin", "apply-generated", "commit"]);
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
  });

  it("questions entered the set: a round over it is tried, by the system, after the commit", async () => {
    const request = seedGeneration();

    await applyAiResult(done("ai.generate_questions", request.id, generateResult));

    // The agent configuration is read before the round's own transaction,
    // which opens only once the generation's is committed.
    expect(h.events).toEqual([
      "begin",
      "apply-generated",
      "commit",
      `agent-config:${ORG}`,
      "begin",
      "lock-organization",
      `prepare-round:${ORG}`,
      "commit",
    ]);
    expect(h.prepareEvaluationRound).toHaveBeenCalledTimes(1);
    const [organizationId, input] = h.prepareEvaluationRound.mock.calls[0]! as [
      string,
      Record<string, unknown>,
    ];
    expect(organizationId).toBe(ORG);
    expect(input).toMatchObject({ mode: "full", trigger: "generator", locale: "pt-BR" });
    // Nothing to ask here: no request was opened for it, and nothing queued.
    expect(h.requests.size).toBe(1);
    expect(h.batchAdd).not.toHaveBeenCalled();
  });

  it("no question entered the set, or the generation did not end done: no round is tried", async () => {
    h.applyGeneratedQuestions.mockImplementationOnce(async () => ({
      written: 2,
      inserted: 0,
      skipped: 2,
      dropped: 0,
    }));
    await applyAiResult(done("ai.generate_questions", seedGeneration().id, generateResult));
    await applyAiResult(failed("ai.generate_questions", seedGeneration().id, "llm_failed"));
    await applyAiResult(
      done("ai.generate_questions", seedGeneration().id, { questions: "none", dropped: 0 }),
    );
    await applyAiResult(done("ai.generate_questions", UNKNOWN_ID, generateResult));

    expect(h.prepareEvaluationRound).not.toHaveBeenCalled();
    expect(h.events).not.toContain(`agent-config:${ORG}`);
  });

  it("a round that cannot be started leaves the generation applied, and says so in one line", async () => {
    const request = seedGeneration();
    h.prepareEvaluationRound.mockRejectedValueOnce(
      new Error(`the database is not there ${MARKER}`),
    );

    expect(await applyAiResult(done("ai.generate_questions", request.id, generateResult))).toBe(
      "applied",
    );

    expect(stored(request.id)).toMatchObject({ state: "done" });
    const [level, fields] = h.log.mock.calls.at(-1)! as [string, Record<string, unknown>];
    expect(level).toBe("error");
    expect(fields).toEqual({
      organization_id: ORG,
      kind: "ai.evaluate",
      trigger: "generator",
      error: "Error",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("the request is closed with counts, never a question, before the questions are applied", async () => {
    const request = seedGeneration();
    let closedWith: unknown = null;
    h.applyGeneratedQuestions.mockImplementationOnce(async (closed: FaqAiRequestRow) => {
      closedWith = closed.result_json;
      return { written: 2, inserted: 1, skipped: 1, dropped: 1 };
    });

    await applyAiResult(done("ai.generate_questions", request.id, generateResult));

    // What the result brought, with nothing inserted yet.
    expect(closedWith).toEqual({ written: 2, inserted: 0, skipped: 2, dropped: 1 });
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
  });

  it("the request keeps what the applying wrote on it: the counts of what entered the set", async () => {
    const request = seedGeneration();
    await applyAiResult(done("ai.generate_questions", request.id, generateResult));
    expect(stored(request.id).result_json).toEqual({
      written: 2,
      inserted: 2,
      skipped: 0,
      dropped: 1,
    });
  });

  it("logs ids, tokens and the counts, and nothing of a question", async () => {
    const request = seedGeneration();
    h.applyGeneratedQuestions.mockImplementationOnce(async () => ({
      written: 2,
      inserted: 1,
      skipped: 1,
      dropped: 1,
    }));

    await applyAiResult(done("ai.generate_questions", request.id, generateResult, { usage }));

    // The generation's own line, then the one of the round that had nothing to ask.
    expect(h.log).toHaveBeenCalledTimes(2);
    const [level, fields] = h.log.mock.calls[0]! as [string, Record<string, unknown>];
    expect(level).toBe("info");
    expect(fields).toEqual({
      request_id: request.id,
      organization_id: ORG,
      kind: "ai.generate_questions",
      state: "done",
      input_tokens: 1200,
      output_tokens: 85,
      written: 2,
      inserted: 1,
      skipped: 1,
      dropped: 1,
    });
    expect(h.log.mock.calls[1]).toEqual([
      "info",
      { organization_id: ORG, kind: "ai.evaluate", trigger: "generator", reason: "no_questions" },
      "faq evaluation: the round after a generation was not started",
    ]);
    expect(everythingLogged()).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain("gift cards");
  });

  it("ignores a key this version does not know", async () => {
    const request = seedGeneration();

    expect(
      await applyAiResult(
        done("ai.generate_questions", request.id, {
          ...generateResult,
          model_notes: "x",
          questions: generateResult.questions.map((question) => ({ ...question, score: 0.4 })),
        }),
      ),
    ).toBe("applied");

    expect(h.applyGeneratedQuestions.mock.calls[0]![1]).toEqual(generateResult);
  });

  it("a done result that does not fit closes the request as failed, internal, and applies nothing", async () => {
    for (const result of [
      { questions: [GENERATED_ITEM_QUESTION] },
      { questions: [{ text: `${"q".repeat(500)}${MARKER}`, item_id: null }], dropped: 0 },
      { questions: [{ text: "Do you deliver?", item_id: "abc" }], dropped: 0 },
      { questions: "none", dropped: 0 },
    ]) {
      h.requests.clear();
      const request = seedGeneration();

      expect(
        await applyAiResult(done("ai.generate_questions", request.id, result, { usage })),
      ).toBe("applied");

      expect(stored(request.id), JSON.stringify(result).slice(0, 40)).toMatchObject({
        state: "failed",
        error_code: "internal",
        result_json: null,
        input_tokens: 1200,
      });
    }
    expect(h.applyGeneratedQuestions).not.toHaveBeenCalled();
    expect(h.log.mock.calls.every(([level]) => level === "warn")).toBe(true);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("failed: the request is closed with the harness's code, and nothing is applied", async () => {
    for (const code of ["llm_failed", "llm_invalid_output", "invalid_payload", "internal"]) {
      h.requests.clear();
      const request = seedGeneration();

      expect(
        await applyAiResult(failed("ai.generate_questions", request.id, code, { usage })),
      ).toBe("applied");

      expect(stored(request.id), code).toMatchObject({
        state: "failed",
        error_code: code,
        result_json: null,
        model: "example/model",
      });
    }
    expect(h.applyGeneratedQuestions).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("repeated, late or for nobody: concluded without effect, and nothing is applied twice", async () => {
    const request = seedGeneration();
    const result = done("ai.generate_questions", request.id, generateResult);

    expect(await applyAiResult(result)).toBe("applied");
    const after = { ...stored(request.id) };
    expect(await applyAiResult(result)).toBe("already_closed");
    expect(await applyAiResult(failed("ai.generate_questions", request.id, "internal"))).toBe(
      "already_closed",
    );
    expect(await applyAiResult(done("ai.generate_questions", UNKNOWN_ID, generateResult))).toBe(
      "unknown",
    );
    expect(
      await applyAiResult(
        done("ai.generate_questions", request.id, generateResult, { organization_id: OTHER_ORG }),
      ),
    ).toBe("unknown");

    expect(stored(request.id)).toEqual(after);
    expect(h.applyGeneratedQuestions).toHaveBeenCalledTimes(1);
  });

  it("a result of another kind than the request's is unknown, and changes nothing", async () => {
    const request = { ...seedGeneration() };
    expect(await applyAiResult(done("ai.suggest_answer", request.id, suggestResult))).toBe(
      "unknown",
    );
    expect(stored(request.id)).toEqual(request);
    expect(h.applyGeneratedQuestions).not.toHaveBeenCalled();
  });

  it("when applying the questions fails, the request stays queued for the result to be tried again", async () => {
    const request = { ...seedGeneration() };
    h.applyGeneratedQuestions.mockRejectedValueOnce(new Error("the database is not there"));

    await expect(
      applyAiResult(done("ai.generate_questions", request.id, generateResult)),
    ).rejects.toThrow("the database is not there");

    expect(stored(request.id)).toEqual(request);
    expect(h.events).toEqual(["begin", "rollback"]);
  });

  it("starts no triage: a generation is not one", async () => {
    const request = seedGeneration();
    await applyAiResult(done("ai.generate_questions", request.id, generateResult));
    expect(h.takeNextTriage).not.toHaveBeenCalled();
  });

  it("once it ended the organization may ask for another", async () => {
    const request = seedGeneration();
    await applyAiResult(done("ai.generate_questions", request.id, generateResult));
    somethingToGenerate();
    await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
      state: "queued",
    });
  });

  it("the deadline closes a generation as any request, and names its kind", async () => {
    const overdue = seedGeneration({ deadline_at: new Date(DB_NOW.getTime() - 1000) });
    const waiting = { ...seedGeneration({ organization_id: OTHER_ORG }) };

    expect(await closeOverdueAiRequests(DB_NOW)).toBe(1);

    expect(stored(overdue.id)).toMatchObject({
      state: "failed",
      error_code: "timeout",
      finished_at: DB_NOW,
      result_json: null,
    });
    expect(stored(waiting.id)).toEqual(waiting);
    expect(h.log.mock.calls[0]![1]).toEqual({
      request_id: overdue.id,
      organization_id: ORG,
      kind: "ai.generate_questions",
      state: "failed",
      error_code: "timeout",
    });
    // The result that arrives afterwards adds nothing; and the organization is free again.
    expect(await applyAiResult(done("ai.generate_questions", overdue.id, generateResult))).toBe(
      "already_closed",
    );
    expect(h.applyGeneratedQuestions).not.toHaveBeenCalled();
    somethingToGenerate();
    await expect(requestQuestionGeneration(ORG, callerOf("admin"))).resolves.toMatchObject({
      state: "queued",
    });
  });
});
