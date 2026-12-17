/**
 * Unit — the FAQ route table (src/modules/faq/route-table.ts): the thirty-seven
 * routes, each once, and the one route only the staff has; each route's
 * minimum taken from `FAQ_MINIMUM` for what it does; writes are POST or
 * PATCH, reads GET; only the import has its own body limit; only the two
 * requests of a person who edits an item, the request for an evaluation
 * round, the request for a report of the auditor and a message to the
 * auditor ask a staff member for no reason.
 * Then what each `handle` does with its params, query and body:
 * parsed with the module's schemas (a bad one throws the Zod error the error
 * handler turns into a 400, before the service runs), the service called
 * with the caller, the answer built by the `to*` builder.
 *
 * The service, the import, the bulk action, the two resyncs, the requests
 * that call a model, the test questions of the evaluation, its rounds, the
 * auditor, the two actions on the fix of a finding, the conversation with
 * the auditor, the starter sets and the readiness reading are replaced here;
 * the real ones run in the integration tests.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listItems: vi.fn(),
  getItem: vi.fn(),
  listVersions: vi.fn(),
  createItem: vi.fn(),
  saveItem: vi.fn(),
  transitionItem: vi.fn(),
  listCategories: vi.fn(),
  summarize: vi.fn(),
  importItems: vi.fn(),
  bulkTransition: vi.fn(),
  resyncItem: vi.fn(),
  resyncAll: vi.fn(),
  requestSuggestion: vi.fn(),
  requestValidation: vi.fn(),
  requestQuestionGeneration: vi.fn(),
  getAiRequest: vi.fn(),
  listEvaluationQuestions: vi.fn(),
  createEvaluationQuestion: vi.fn(),
  updateEvaluationQuestion: vi.fn(),
  requestEvaluationRun: vi.fn(),
  listEvaluationRuns: vi.fn(),
  getEvaluationRun: vi.fn(),
  requestAuditRun: vi.fn(),
  listAuditRuns: vi.fn(),
  listAuditFindings: vi.fn(),
  ignoreAuditFinding: vi.fn(),
  applyAuditFinding: vi.fn(),
  mergeAuditFinding: vi.fn(),
  requestAuditMessage: vi.fn(),
  listAuditMessages: vi.fn(),
  readiness: vi.fn(),
  listStarterSetsForOrganization: vi.fn(),
  applyStarterSet: vi.fn(),
}));
vi.mock("@/modules/faq/service.js", () => ({
  listItems: svc.listItems,
  getItem: svc.getItem,
  listVersions: svc.listVersions,
  createItem: svc.createItem,
  saveItem: svc.saveItem,
  transitionItem: svc.transitionItem,
  listCategories: svc.listCategories,
  summarize: svc.summarize,
  readiness: svc.readiness,
}));
vi.mock("@/modules/faq/starter-sets-organization.js", () => ({
  listStarterSetsForOrganization: svc.listStarterSetsForOrganization,
  applyStarterSet: svc.applyStarterSet,
}));
vi.mock("@/modules/faq/import.js", () => ({ importItems: svc.importItems }));
vi.mock("@/modules/faq/bulk.js", () => ({ bulkTransition: svc.bulkTransition }));
vi.mock("@/modules/faq/index-sync.js", () => ({
  resyncItem: svc.resyncItem,
  resyncAll: svc.resyncAll,
}));
vi.mock("@/modules/faq/ai-requests.js", () => ({
  requestSuggestion: svc.requestSuggestion,
  requestValidation: svc.requestValidation,
  requestQuestionGeneration: svc.requestQuestionGeneration,
  requestEvaluationRun: svc.requestEvaluationRun,
  requestAuditRun: svc.requestAuditRun,
  requestAuditMessage: svc.requestAuditMessage,
  getAiRequest: svc.getAiRequest,
}));
vi.mock("@/modules/faq/audit-chat.js", () => ({
  listAuditMessages: svc.listAuditMessages,
}));
vi.mock("@/modules/faq/audit-runs.js", () => ({
  listAuditRuns: svc.listAuditRuns,
  listAuditFindings: svc.listAuditFindings,
  ignoreAuditFinding: svc.ignoreAuditFinding,
}));
vi.mock("@/modules/faq/audit-actions.js", () => ({
  applyAuditFinding: svc.applyAuditFinding,
  mergeAuditFinding: svc.mergeAuditFinding,
}));
vi.mock("@/modules/faq/evaluation-runs.js", () => ({
  listEvaluationRuns: svc.listEvaluationRuns,
  getEvaluationRun: svc.getEvaluationRun,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  listEvaluationQuestions: svc.listEvaluationQuestions,
  createEvaluationQuestion: svc.createEvaluationQuestion,
  updateEvaluationQuestion: svc.updateEvaluationQuestion,
}));

import type {
  FaqAuditFindingView,
  FaqAuditMessageView,
  FaqAuditRunRow,
} from "@/modules/faq/audit.repository.js";
import type {
  FaqEvaluationQuestionRow,
  FaqEvaluationResultRow,
  FaqEvaluationRunRow,
} from "@/modules/faq/evaluation.repository.js";
import { FAQ_MINIMUM, type FaqCaller } from "@/modules/faq/policy.js";
import { errors } from "@/shared/errors.js";
import type { FaqAiRequestRow, FaqItemView, FaqVersionView } from "@/modules/faq/repository.js";
import {
  FAQ_IMPORT_BODY_LIMIT,
  FAQ_ROUTES,
  FAQ_STAFF_ROUTES,
  type FaqRoute,
  type FaqRouteContext,
} from "@/modules/faq/route-table.js";
import {
  FAQ_BULK_ACTIONS,
  toFaqAiRequest,
  toFaqAuditFinding,
  toFaqAuditFindingAction,
  toFaqAuditMessage,
  toFaqAuditRun,
  toFaqEvaluationQuestion,
  toFaqEvaluationRun,
  toFaqEvaluationRunDetail,
  toFaqItem,
} from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ae000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099ae001";
const V1 = "01890a5d-ac96-774b-bcce-b302099ae002";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099ae003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099ae004";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099ae005";
const RUN = "01890a5d-ac96-774b-bcce-b302099ae006";
const V2 = "01890a5d-ac96-774b-bcce-b302099ae007";
const FINDING = "01890a5d-ac96-774b-bcce-b302099ae008";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099ae009";
const MESSAGE = "01890a5d-ac96-774b-bcce-b302099ae00a";
const ANSWER = "01890a5d-ac96-774b-bcce-b302099ae00b";
const ISO = "2026-01-02T03:04:05.000Z";
/** Until when the result of a request of the auditor is awaited. */
const DEADLINE_ISO = "2026-01-02T03:19:05.000Z";

const CALLER: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: () => true,
  reason: null,
};

/** What each route does, in `FAQ_MINIMUM`'s words; `bulk` is checked on its own. */
const EXPECTED: ReadonlyArray<
  readonly [FaqRoute["method"], string, keyof typeof FAQ_MINIMUM | "bulk"]
> = [
  ["GET", "/items", "read"],
  ["POST", "/items", "create"],
  ["GET", "/items/:item_id", "read"],
  ["PATCH", "/items/:item_id", "save"],
  ["POST", "/items/:item_id/submit", "submit"],
  ["POST", "/items/:item_id/return-to-draft", "return_to_draft"],
  ["POST", "/items/:item_id/discard-change", "discard_change"],
  ["POST", "/items/:item_id/publish", "publish"],
  ["POST", "/items/:item_id/archive", "archive"],
  ["POST", "/items/:item_id/unarchive", "unarchive"],
  ["POST", "/items/:item_id/resync", "resync"],
  ["GET", "/items/:item_id/versions", "read"],
  ["POST", "/items/import", "import"],
  ["POST", "/items/bulk", "bulk"],
  ["GET", "/categories", "read"],
  ["GET", "/summary", "read"],
  ["POST", "/ai/suggest-answer", "suggest_answer"],
  ["POST", "/items/:item_id/validate", "validate"],
  ["GET", "/ai/requests/:request_id", "read"],
  ["GET", "/evaluation/questions", "read"],
  ["POST", "/evaluation/questions", "manage_evaluation"],
  ["PATCH", "/evaluation/questions/:question_id", "manage_evaluation"],
  ["POST", "/evaluation/questions/generate", "manage_evaluation"],
  ["GET", "/evaluation/runs", "read"],
  ["POST", "/evaluation/runs", "manage_evaluation"],
  ["GET", "/evaluation/runs/:run_id", "read"],
  ["GET", "/audit/runs", "read"],
  ["POST", "/audit/runs", "manage_audit"],
  ["GET", "/audit/findings", "read"],
  ["POST", "/audit/findings/:finding_id/ignore", "manage_audit"],
  ["POST", "/audit/findings/:finding_id/apply", "manage_audit"],
  ["POST", "/audit/findings/:finding_id/merge", "manage_audit"],
  ["GET", "/audit/messages", "manage_audit"],
  ["POST", "/audit/messages", "manage_audit"],
  ["GET", "/starter-sets", "manage_starter"],
  ["POST", "/starter-sets/:set_id/apply", "manage_starter"],
  ["GET", "/readiness", "read"],
];

const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

function route(method: FaqRoute["method"], path: string): FaqRoute {
  const found = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES].find(
    (r) => r.method === method && r.path === path,
  );
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found;
}

function ctx(over: Partial<FaqRouteContext> = {}): FaqRouteContext {
  return { organizationId: ORG, params: {}, query: {}, body: undefined, caller: CALLER, ...over };
}

function versionRow(over: Partial<FaqVersionView> = {}): FaqVersionView {
  return {
    id: V1,
    item_id: ITEM,
    organization_id: ORG,
    number: 1,
    state: "draft",
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: null,
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(ISO),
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
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
    ...over,
  };
}

function view(): FaqItemView {
  const draft = versionRow();
  return {
    item: {
      id: ITEM,
      organization_id: ORG,
      source: "form",
      archived_at: null,
      archived_by_type: null,
      archived_by_id: null,
      revision: 1,
      created_by_type: "user",
      created_by_id: USER_ID,
      created_at: new Date(ISO),
      updated_at: new Date(ISO),
      index_state: "not_indexed",
      index_request_id: null,
      index_requested_at: null,
      index_attempts: 0,
      index_error: null,
      indexed_version_id: null,
      indexed_at: null,
      asked_count: 0,
      last_asked_at: null,
    },
    published: null,
    pending: draft,
    latest: draft,
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  };
}

/** A request that calls a model, as the repository hands it. */
function requestRow(over: Partial<FaqAiRequestRow> = {}): FaqAiRequestRow {
  return {
    id: REQUEST,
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
    deadline_at: new Date(ISO),
    created_at: new Date(ISO),
    finished_at: null,
    ...over,
  };
}

/** A test question of the evaluation, as the repository hands it. */
function questionRow(over: Partial<FaqEvaluationQuestionRow> = {}): FaqEvaluationQuestionRow {
  return {
    id: QUESTION,
    organization_id: ORG,
    text: "Are you open on Sundays?",
    text_key: "are you open on sundays?",
    expectation: "handoff",
    item_id: null,
    expected_text: null,
    origin: "manual",
    active: true,
    last_run_id: null,
    last_passed: null,
    last_outcome: null,
    last_evaluated_at: null,
    created_by_type: "user",
    created_by_id: USER_ID,
    created_at: new Date(ISO),
    updated_at: new Date(ISO),
    item: null,
    ...over,
  };
}

/** A round of the evaluation on its way, as the repository hands it. */
function runRow(over: Partial<FaqEvaluationRunRow> = {}): FaqEvaluationRunRow {
  return {
    id: RUN,
    organization_id: ORG,
    mode: "full",
    trigger: "requested",
    content_version: 3,
    question_count: 1,
    evaluated_count: null,
    passed_before: null,
    measured_before: null,
    passed_after: null,
    measured_after: null,
    worsened_count: null,
    profile: null,
    answer_model: null,
    judge_model: null,
    created_at: new Date(ISO),
    state: "queued",
    error_code: null,
    requested_by_type: "user",
    requested_by_id: USER_ID,
    input_tokens: null,
    output_tokens: null,
    cost_usd_micros: null,
    model: null,
    deadline_at: new Date(ISO),
    finished_at: null,
    current_content_version: 3,
    ...over,
  };
}

/** A report of the auditor on its way, as the repository hands it. */
function auditRunRow(over: Partial<FaqAuditRunRow> = {}): FaqAuditRunRow {
  return {
    id: RUN,
    organization_id: ORG,
    published_count: 4,
    in_review_count: 1,
    in_review_left_out: 0,
    audited: null,
    skipped: null,
    groups: null,
    groups_left_out: null,
    findings_left_out: null,
    findings_new: null,
    findings_known: null,
    findings_stale: null,
    created_at: new Date(ISO),
    state: "queued",
    error_code: null,
    requested_by_type: "user",
    requested_by_id: USER_ID,
    deadline_at: new Date(DEADLINE_ISO),
    finished_at: null,
    ...over,
  };
}

/** An open finding between two items, with a fix, as the repository hands it. */
function findingView(over: Partial<FaqAuditFindingView> = {}): FaqAuditFindingView {
  return {
    id: FINDING,
    organization_id: ORG,
    origin: "report",
    run_id: RUN,
    type: "contradiction",
    severity: "high",
    state: "open",
    explanation: "The two items give different opening hours.",
    item_ids: [ITEM, OTHER_ITEM],
    version_ids: [V1, V2],
    fix: {
      kind: "rewrite",
      item_id: ITEM,
      archive_item_ids: [],
      question: "What are your opening hours?",
      answer: "We open at nine, from Monday to Saturday.",
    },
    state_changed_at: null,
    state_changed_by_type: null,
    state_changed_by_id: null,
    applied_version_id: null,
    created_at: new Date(ISO),
    items: [
      {
        item_id: ITEM,
        version_id: V1,
        question: "What are your opening hours?",
        archived: false,
        published_version_id: V1,
        pending_state: null,
      },
      {
        item_id: OTHER_ITEM,
        version_id: V2,
        question: "When do you open?",
        archived: false,
        published_version_id: null,
        pending_state: "in_review",
      },
    ],
    ...over,
  };
}

/** A message of a person to the auditor on its way, as the repository hands it. */
function messageView(over: Partial<FaqAuditMessageView> = {}): FaqAuditMessageView {
  return {
    id: MESSAGE,
    organization_id: ORG,
    role: "user",
    text: "What do we have about cancelling?",
    request_id: REQUEST,
    author_type: "user",
    author_id: USER_ID,
    item_ids: [ITEM],
    finding_id: null,
    created_at: new Date(ISO),
    request_state: "queued",
    request_error_code: null,
    request_deadline_at: new Date(DEADLINE_ISO),
    items: [
      {
        item_id: ITEM,
        question: "What are your opening hours?",
        archived: false,
        published_version_id: V1,
        pending_state: "draft",
      },
    ],
    finding: null,
    ...over,
  };
}

/** What a round measured of a question, as the repository hands it. */
function resultRow(): FaqEvaluationResultRow {
  return {
    question_id: QUESTION,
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
    question: {
      text: "Are you open on Sundays?",
      expectation: "handoff",
      item_id: null,
      active: true,
    },
  };
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );
}

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
});

// ----- The table -----

describe("FAQ_ROUTES", () => {
  it("has exactly the thirty-seven routes, twenty-three of them writes", () => {
    expect(FAQ_ROUTES).toHaveLength(37);
    expect(FAQ_ROUTES.filter((r) => r.write)).toHaveLength(23);
    expect(FAQ_ROUTES.map(key).sort()).toEqual(EXPECTED.map(([m, p]) => `${m} ${p}`).sort());
  });

  it("repeats no method and path", () => {
    const keys = FAQ_ROUTES.map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("takes each route's minimum from FAQ_MINIMUM, for what the route does", () => {
    for (const [method, path, what] of EXPECTED) {
      const expected =
        what === "bulk"
          ? // The lowest of the bulk actions' minimums: the service checks the action's own.
            FAQ_BULK_ACTIONS.some((a) => FAQ_MINIMUM[a] === "operator")
            ? "operator"
            : "admin"
          : FAQ_MINIMUM[what];
      expect(route(method, path).minimum, `${method} ${path}`).toBe(expected);
    }
  });

  it("makes every write a POST or a PATCH, and every read a GET", () => {
    for (const r of FAQ_ROUTES) {
      if (r.write) expect(["POST", "PATCH"], key(r)).toContain(r.method);
      else expect(r.method, key(r)).toBe("GET");
    }
    const writes = EXPECTED.filter(([m]) => m !== "GET").map(([m, p]) => `${m} ${p}`);
    expect(
      FAQ_ROUTES.filter((r) => r.write)
        .map(key)
        .sort(),
    ).toEqual(writes.sort());
  });

  it("gives only the import its own body limit, 4 MiB", () => {
    expect(FAQ_IMPORT_BODY_LIMIT).toBe(4_194_304);
    const limited = FAQ_ROUTES.filter((r) => r.bodyLimit !== undefined);
    expect(limited.map(key)).toEqual(["POST /items/import"]);
    expect(limited[0]!.bodyLimit).toBe(FAQ_IMPORT_BODY_LIMIT);
  });

  it("writes paths after /faq, with Fastify params", () => {
    for (const r of [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES]) {
      expect(r.path, key(r)).toMatch(
        /^\/[a-z-]+(\/(:item_id|:request_id|:question_id|:run_id|:finding_id|:set_id|[a-z-]+))*$/,
      );
    }
  });

  it("asks a staff member for no reason on the two requests of a person who edits an item, on a round, on a report and on a message to the auditor, and only there", () => {
    const noReason = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES].filter((r) => r.staffReason === false);
    // None of the five writes any of the organization's items.
    expect(noReason.map(key).sort()).toEqual([
      "POST /ai/suggest-answer",
      "POST /audit/messages",
      "POST /audit/runs",
      "POST /evaluation/runs",
      "POST /items/:item_id/validate",
    ]);
    // Only a write can ask for a reason at all.
    for (const r of noReason) expect(r.write, key(r)).toBe(true);
  });

  it("asks for a reason on the three writes of the evaluation, the generation included", () => {
    for (const [method, path] of [
      ["POST", "/evaluation/questions"],
      ["PATCH", "/evaluation/questions/:question_id"],
      ["POST", "/evaluation/questions/generate"],
    ] as const) {
      const r = route(method, path);
      expect(r.write, key(r)).toBe(true);
      expect(r.staffReason, key(r)).toBeUndefined();
      expect(r.minimum, key(r)).toBe("admin");
    }
    expect(route("GET", "/evaluation/questions")).toMatchObject({
      write: false,
      minimum: "operator",
    });
  });

  it("the rounds: asking for one is a write of whoever manages the evaluation; the two reads are of whoever reads the FAQ", () => {
    expect(route("POST", "/evaluation/runs")).toMatchObject({
      write: true,
      minimum: "admin",
      staffReason: false,
    });
    for (const path of ["/evaluation/runs", "/evaluation/runs/:run_id"]) {
      const r = route("GET", path);
      expect(r, path).toMatchObject({ write: false, minimum: "operator" });
      expect(r.staffReason, path).toBeUndefined();
    }
  });
});

describe("the routes of the auditor, in the table", () => {
  it("asking for a report is a write of whoever manages the auditor, with no reason from the staff", () => {
    expect(route("POST", "/audit/runs")).toMatchObject({
      write: true,
      minimum: "admin",
      staffReason: false,
    });
  });

  it("setting a finding aside is a write of whoever manages the auditor, and takes the staff's reason", () => {
    const r = route("POST", "/audit/findings/:finding_id/ignore");
    expect(r).toMatchObject({ write: true, minimum: "admin" });
    expect(r.staffReason).toBeUndefined();
  });

  it("the two reads are of whoever reads the FAQ", () => {
    for (const path of ["/audit/runs", "/audit/findings"]) {
      const r = route("GET", path);
      expect(r, path).toMatchObject({ write: false, minimum: "operator" });
      expect(r.staffReason, path).toBeUndefined();
    }
  });

  it("applying a rewrite and taking a merge are writes of whoever manages the auditor, and take the staff's reason", () => {
    for (const action of ["apply", "merge"]) {
      const r = route("POST", `/audit/findings/:finding_id/${action}`);
      expect(r, action).toMatchObject({ write: true, minimum: "admin" });
      expect(r.minimum, action).toBe(FAQ_MINIMUM.manage_audit);
      // They write the organization's content: a reason, as for any other write.
      expect(r.staffReason, action).toBeUndefined();
      expect(r.bodyLimit, action).toBeUndefined();
    }
  });
});

describe("the routes of the conversation with the auditor, in the table", () => {
  it("writing a message is a write of whoever manages the auditor, with no reason from the staff", () => {
    const r = route("POST", "/audit/messages");
    expect(r).toMatchObject({ write: true, minimum: "admin", staffReason: false });
    expect(r.minimum).toBe(FAQ_MINIMUM.manage_audit);
    expect(r.bodyLimit).toBeUndefined();
  });

  it("reading the conversation is a read of whoever manages the auditor too: the one read above the role that reads the FAQ", () => {
    const r = route("GET", "/audit/messages");
    expect(r).toMatchObject({ write: false, minimum: "admin" });
    expect(r.minimum).toBe(FAQ_MINIMUM.manage_audit);
    expect(r.staffReason).toBeUndefined();
    // The other read above it, the list of starter sets, holds nothing of
    // the organization: the staff role that only reads reads it.
    expect(FAQ_ROUTES.filter((x) => !x.write && x.minimum !== FAQ_MINIMUM.read).map(key)).toEqual([
      "GET /audit/messages",
      "GET /starter-sets",
    ]);
    expect(r.staffObserverReads).toBeUndefined();
  });
});

describe("FAQ_STAFF_ROUTES", () => {
  it("has the one route only the staff has: the resync of the whole organization", () => {
    expect(FAQ_STAFF_ROUTES.map(key)).toEqual(["POST /resync-all"]);
    expect(FAQ_STAFF_ROUTES[0]).toMatchObject({ write: true, minimum: FAQ_MINIMUM.resync });
    expect(FAQ_STAFF_ROUTES[0]!.bodyLimit).toBeUndefined();
  });

  it("is in no way part of the table both sides mount", () => {
    const shared = new Set(FAQ_ROUTES.map(key));
    for (const r of FAQ_STAFF_ROUTES) expect(shared.has(key(r)), key(r)).toBe(false);
    expect(Object.isFrozen(FAQ_STAFF_ROUTES)).toBe(true);
  });
});

// ----- What each route does -----

describe("the item routes", () => {
  it("POST /items creates from the form and answers 201 with the item", async () => {
    svc.createItem.mockResolvedValue(view());
    const body = { question: "What are your opening hours?", answer: "We open at nine." };
    const res = await route("POST", "/items").handle(ctx({ body }));
    expect(svc.createItem).toHaveBeenCalledWith(ORG, body, "form", CALLER);
    expect(res).toEqual({ status: 201, body: toFaqItem(view()) });
  });

  it("refuses a body with an unknown key before the service runs", async () => {
    const err = await thrown(
      route("POST", "/items").handle(ctx({ body: { question: "Q?", extra: 1 } })),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.createItem).not.toHaveBeenCalled();
  });

  it("refuses a missing body", async () => {
    const err = await thrown(route("POST", "/items").handle(ctx({ body: undefined })));
    expect(err).toBeInstanceOf(ZodError);
  });

  it("GET /items/:item_id reads the item", async () => {
    svc.getItem.mockResolvedValue(view());
    const res = await route("GET", "/items/:item_id").handle(ctx({ params: { item_id: ITEM } }));
    expect(svc.getItem).toHaveBeenCalledWith(ORG, ITEM, CALLER);
    expect(res).toEqual({ status: 200, body: toFaqItem(view()) });
  });

  it("refuses an item id that is not a UUID", async () => {
    const err = await thrown(
      route("GET", "/items/:item_id").handle(ctx({ params: { item_id: "not-a-uuid" } })),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.getItem).not.toHaveBeenCalled();
  });

  it("PATCH /items/:item_id passes the base revision apart from the fields", async () => {
    svc.saveItem.mockResolvedValue(view());
    const res = await route("PATCH", "/items/:item_id").handle(
      ctx({ params: { item_id: ITEM }, body: { base_revision: 3, answer: "We open at nine." } }),
    );
    expect(svc.saveItem).toHaveBeenCalledWith(ORG, ITEM, 3, { answer: "We open at nine." }, CALLER);
    expect(res.status).toBe(200);
  });

  it("PATCH refuses a body without a field to change", async () => {
    const err = await thrown(
      route("PATCH", "/items/:item_id").handle(
        ctx({ params: { item_id: ITEM }, body: { base_revision: 3 } }),
      ),
    );
    expect(err).toBeInstanceOf(ZodError);
  });

  for (const [segment, action] of [
    ["submit", "submit"],
    ["return-to-draft", "return_to_draft"],
    ["discard-change", "discard_change"],
    ["archive", "archive"],
    ["unarchive", "unarchive"],
  ] as const) {
    it(`POST /items/:item_id/${segment} is the transition ${action}`, async () => {
      svc.transitionItem.mockResolvedValue(view());
      const res = await route("POST", `/items/:item_id/${segment}`).handle(
        ctx({ params: { item_id: ITEM }, body: { base_revision: 2 } }),
      );
      expect(svc.transitionItem).toHaveBeenCalledWith(ORG, ITEM, action, 2, CALLER);
      expect(res).toEqual({ status: 200, body: toFaqItem(view()) });
    });

    it(`POST /items/:item_id/${segment} refuses a body with more than the base revision`, async () => {
      for (const extra of [{ reason: "x" }, { confirm_evaluation: true }]) {
        const err = await thrown(
          route("POST", `/items/:item_id/${segment}`).handle(
            ctx({ params: { item_id: ITEM }, body: { base_revision: 2, ...extra } }),
          ),
        );
        expect(err, JSON.stringify(extra)).toBeInstanceOf(ZodError);
      }
      expect(svc.transitionItem).not.toHaveBeenCalled();
    });
  }

  describe("POST /items/:item_id/publish", () => {
    const publish = (body: unknown) =>
      route("POST", "/items/:item_id/publish").handle(ctx({ params: { item_id: ITEM }, body }));

    it("is the transition publish, without the confirmation unless the body gives it", async () => {
      svc.transitionItem.mockResolvedValue(view());

      const res = await publish({ base_revision: 2 });

      expect(svc.transitionItem).toHaveBeenCalledWith(ORG, ITEM, "publish", 2, CALLER, {
        confirmEvaluation: false,
      });
      expect(res).toEqual({ status: 200, body: toFaqItem(view()) });
    });

    it("takes confirm_evaluation next to the revision: true confirms, false is the same as leaving it out", async () => {
      svc.transitionItem.mockResolvedValue(view());
      await publish({ base_revision: 2, confirm_evaluation: true });
      expect(svc.transitionItem).toHaveBeenLastCalledWith(ORG, ITEM, "publish", 2, CALLER, {
        confirmEvaluation: true,
      });
      await publish({ base_revision: 2, confirm_evaluation: false });
      expect(svc.transitionItem).toHaveBeenLastCalledWith(ORG, ITEM, "publish", 2, CALLER, {
        confirmEvaluation: false,
      });
    });

    it("refuses a confirmation that is not a yes or a no, any other field, and a body without the revision", async () => {
      for (const body of [
        { base_revision: 2, confirm_evaluation: "true" },
        { base_revision: 2, confirm_evaluation: 1 },
        { base_revision: 2, confirm_evaluation: null },
        { base_revision: 2, reason: "x" },
        { confirm_evaluation: true },
        { base_revision: 0, confirm_evaluation: true },
      ]) {
        expect(await thrown(publish(body)), JSON.stringify(body)).toBeInstanceOf(ZodError);
      }
      expect(svc.transitionItem).not.toHaveBeenCalled();
    });

    it("the refusal that asks for the confirmation is the service's, passed on as it is", async () => {
      const refusal = errors.faqEvaluationConfirmationRequired({
        state: "worse",
        run_id: V1,
        worsened_count: 1,
        question_ids: [V2],
      });
      svc.transitionItem.mockRejectedValue(refusal);
      expect(await thrown(publish({ base_revision: 2 }))).toBe(refusal);
    });
  });

  it("POST /items/:item_id/resync sends the item again and answers the item", async () => {
    svc.resyncItem.mockResolvedValue(view());
    for (const body of [undefined, {}]) {
      const res = await route("POST", "/items/:item_id/resync").handle(
        ctx({ params: { item_id: ITEM }, body }),
      );
      expect(res).toEqual({ status: 200, body: toFaqItem(view()) });
    }
    expect(svc.resyncItem).toHaveBeenCalledTimes(2);
    expect(svc.resyncItem).toHaveBeenLastCalledWith(ORG, ITEM, CALLER);
  });

  it("a resync takes no field: not even a base revision", async () => {
    for (const body of [{ base_revision: 2 }, { force: true }, [], "x"]) {
      const err = await thrown(
        route("POST", "/items/:item_id/resync").handle(ctx({ params: { item_id: ITEM }, body })),
      );
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    const badId = await thrown(
      route("POST", "/items/:item_id/resync").handle(ctx({ params: { item_id: "x" }, body: {} })),
    );
    expect(badId).toBeInstanceOf(ZodError);
    expect(svc.resyncItem).not.toHaveBeenCalled();
  });

  it("the item an answer shows carries how much it was asked", async () => {
    const asked = view();
    asked.item.source = "usage";
    asked.item.asked_count = 3;
    asked.item.last_asked_at = new Date(ISO);
    svc.getItem.mockResolvedValue(asked);
    const res = await route("GET", "/items/:item_id").handle(ctx({ params: { item_id: ITEM } }));
    expect(res.body).toMatchObject({ source: "usage", asked_count: 3, last_asked_at: ISO });
  });

  it("the item an answer shows carries its place in the search copy", async () => {
    const indexed = view();
    indexed.item.index_state = "failed";
    indexed.item.index_error = "timeout";
    indexed.item.indexed_version_id = V1;
    indexed.item.indexed_at = new Date(ISO);
    svc.getItem.mockResolvedValue(indexed);
    const res = await route("GET", "/items/:item_id").handle(ctx({ params: { item_id: ITEM } }));
    expect((res.body as { index: unknown }).index).toEqual({
      state: "failed",
      indexed_version_id: V1,
      indexed_at: ISO,
      error: "timeout",
    });
  });

  it("GET /items/:item_id/versions lists the versions", async () => {
    svc.listVersions.mockResolvedValue([versionRow()]);
    const res = await route("GET", "/items/:item_id/versions").handle(
      ctx({ params: { item_id: ITEM } }),
    );
    expect(svc.listVersions).toHaveBeenCalledWith(ORG, ITEM, CALLER);
    expect(res.status).toBe(200);
    expect((res.body as { versions: unknown[] }).versions).toHaveLength(1);
  });
});

describe("the list", () => {
  it("passes the filters and the page, and answers a page", async () => {
    svc.listItems.mockResolvedValue({ rows: [], total: 0 });
    const res = await route("GET", "/items").handle(
      ctx({ query: { status: "draft", q: "hours", page: "2", per_page: "5", other: "x" } }),
    );
    expect(svc.listItems).toHaveBeenCalledWith(ORG, { status: "draft", q: "hours" }, 2, 5, CALLER);
    expect(res).toEqual({
      status: 200,
      body: { data: [], pagination: { page: 2, per_page: 5, total: 0, total_pages: 1 } },
    });
  });

  it("reads the page as the staff lists do: 1 and 20 by default, at most 100", async () => {
    svc.listItems.mockResolvedValue({ rows: [], total: 0 });
    await route("GET", "/items").handle(ctx({ query: {} }));
    expect(svc.listItems).toHaveBeenLastCalledWith(ORG, {}, 1, 20, CALLER);
    await route("GET", "/items").handle(ctx({ query: { per_page: "500" } }));
    expect(svc.listItems).toHaveBeenLastCalledWith(ORG, {}, 1, 100, CALLER);
  });

  it("refuses a filter out of its list", async () => {
    const err = await thrown(route("GET", "/items").handle(ctx({ query: { status: "gone" } })));
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.listItems).not.toHaveBeenCalled();
  });

  it("passes the order asked for next to the filters, and none when none is asked", async () => {
    svc.listItems.mockResolvedValue({ rows: [], total: 0 });
    await route("GET", "/items").handle(ctx({ query: { source: "usage", sort: "asked" } }));
    expect(svc.listItems).toHaveBeenLastCalledWith(
      ORG,
      { source: "usage", sort: "asked" },
      1,
      20,
      CALLER,
    );
    await route("GET", "/items").handle(ctx({ query: { sort: "updated" } }));
    expect(svc.listItems).toHaveBeenLastCalledWith(ORG, { sort: "updated" }, 1, 20, CALLER);
    await route("GET", "/items").handle(ctx({ query: { source: "usage" } }));
    expect(svc.listItems).toHaveBeenLastCalledWith(ORG, { source: "usage" }, 1, 20, CALLER);
  });

  it("refuses an order it does not know", async () => {
    const err = await thrown(route("GET", "/items").handle(ctx({ query: { sort: "newest" } })));
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.listItems).not.toHaveBeenCalled();
  });

  it("each line of the page shows how much the item was asked", async () => {
    svc.listItems.mockResolvedValue({
      rows: [
        {
          id: ITEM,
          organization_id: ORG,
          source: "usage",
          status: "in_review",
          has_pending_change: false,
          pending_state: "in_review",
          head_version_id: V1,
          question: "Do you accept cards?",
          category: null,
          sensitive: false,
          revision: 1,
          updated_at: new Date(ISO),
          index_state: "not_indexed",
          asked_count: 7,
          last_asked_at: new Date(ISO),
          evaluation: { measured: 0, passed: 0 },
          open_findings: 2,
        },
      ],
      total: 1,
    });
    const res = await route("GET", "/items").handle(ctx({ query: { sort: "asked" } }));
    expect((res.body as { data: unknown[] }).data).toEqual([
      expect.objectContaining({
        source: "usage",
        asked_count: 7,
        last_asked_at: ISO,
        confidence: null,
        // How many open findings of the auditor name the item.
        open_findings: 2,
      }),
    ]);
  });

  it("passes confidence_below as a number, and each line shows the confidence of its item", async () => {
    svc.listItems.mockResolvedValue({
      rows: [
        {
          id: ITEM,
          organization_id: ORG,
          source: "form",
          status: "published",
          has_pending_change: false,
          pending_state: null,
          head_version_id: V1,
          question: "Do you accept cards?",
          category: null,
          sensitive: false,
          revision: 3,
          updated_at: new Date(ISO),
          index_state: "indexed",
          asked_count: 0,
          last_asked_at: null,
          evaluation: { measured: 3, passed: 1 },
          open_findings: 0,
        },
      ],
      total: 1,
    });

    const res = await route("GET", "/items").handle(
      ctx({ query: { confidence_below: "70", status: "published" } }),
    );

    expect(svc.listItems).toHaveBeenCalledWith(
      ORG,
      { confidence_below: 70, status: "published" },
      1,
      20,
      CALLER,
    );
    expect((res.body as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ confidence: { passed: 1, measured: 3, rate: 0.3333 } }),
    ]);
  });

  it("refuses a confidence_below that is no percentage from 1 to 100", async () => {
    for (const value of ["0", "101", "abc", "7.5"]) {
      const err = await thrown(
        route("GET", "/items").handle(ctx({ query: { confidence_below: value } })),
      );
      expect(err, value).toBeInstanceOf(ZodError);
    }
    expect(svc.listItems).not.toHaveBeenCalled();
  });
});

describe("import, bulk, categories and summary", () => {
  it("POST /items/import passes the parsed body and answers the result", async () => {
    svc.importItems.mockResolvedValue({ created: 0, skipped: 0, rejected: 0, lines: [] });
    const body = { format: "csv", content: "question\nWhat are your opening hours?\n" };
    const res = await route("POST", "/items/import").handle(ctx({ body }));
    expect(svc.importItems).toHaveBeenCalledWith(ORG, body, CALLER);
    expect(res).toEqual({
      status: 200,
      body: { created: 0, skipped: 0, rejected: 0, lines: [] },
    });
  });

  it("POST /items/import refuses an unknown format", async () => {
    const err = await thrown(
      route("POST", "/items/import").handle(ctx({ body: { format: "xml", content: "x" } })),
    );
    expect(err).toBeInstanceOf(ZodError);
  });

  it("POST /items/bulk passes the action and the items", async () => {
    svc.bulkTransition.mockResolvedValue({
      results: [{ item_id: ITEM, ok: true, error_code: null, revision: 3, evaluation: null }],
    });
    const items = [{ item_id: ITEM, base_revision: 2 }];
    const res = await route("POST", "/items/bulk").handle(
      ctx({ body: { action: "publish", items } }),
    );
    expect(svc.bulkTransition).toHaveBeenCalledWith(ORG, "publish", items, CALLER, {});
    expect(res).toEqual({
      status: 200,
      body: {
        results: [{ item_id: ITEM, ok: true, error_code: null, revision: 3, evaluation: null }],
      },
    });
  });

  it("POST /items/bulk passes the confirmation of a bulk publish, as it was given", async () => {
    svc.bulkTransition.mockResolvedValue({ results: [] });
    const items = [{ item_id: ITEM, base_revision: 2 }];
    for (const confirm_evaluation of [true, false]) {
      await route("POST", "/items/bulk").handle(
        ctx({ body: { action: "publish", items, confirm_evaluation } }),
      );
      expect(svc.bulkTransition).toHaveBeenLastCalledWith(ORG, "publish", items, CALLER, {
        confirmEvaluation: confirm_evaluation,
      });
    }
  });

  it("POST /items/bulk refuses the confirmation with another action, naming the field, before the service runs", async () => {
    const items = [{ item_id: ITEM, base_revision: 2 }];
    for (const action of ["submit", "archive"]) {
      for (const confirm_evaluation of [true, false]) {
        const err = await thrown(
          route("POST", "/items/bulk").handle(ctx({ body: { action, items, confirm_evaluation } })),
        );
        expect(err, action).toBeInstanceOf(ZodError);
        expect((err as ZodError).issues.map((issue) => issue.path.join("."))).toEqual([
          "confirm_evaluation",
        ]);
      }
    }
    // A confirmation that is not a yes or a no is refused with any action.
    expect(
      await thrown(
        route("POST", "/items/bulk").handle(
          ctx({ body: { action: "publish", items, confirm_evaluation: "yes" } }),
        ),
      ),
    ).toBeInstanceOf(ZodError);
    expect(svc.bulkTransition).not.toHaveBeenCalled();
  });

  it("POST /items/bulk answers what a refused publication asks to be confirmed, and no more", async () => {
    const evaluation = { state: "worse", run_id: V1, worsened_count: 2, question_ids: [V2] };
    svc.bulkTransition.mockResolvedValue({
      results: [
        {
          item_id: ITEM,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          // A key that is not the format's never leaves.
          evaluation: { ...evaluation, questions: [{ id: V2, text: "Are you open on Sundays?" }] },
        },
      ],
    });
    const res = await route("POST", "/items/bulk").handle(
      ctx({ body: { action: "publish", items: [{ item_id: ITEM, base_revision: 2 }] } }),
    );
    expect(res.body).toEqual({
      results: [
        {
          item_id: ITEM,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          evaluation,
        },
      ],
    });
  });

  /** What the summary says of the evaluation, with a round done and another on its way. */
  const EVALUATION = {
    active_questions: 12,
    min_questions: 50,
    max_questions: 200,
    measured: 10,
    passed: 7,
    results_current: false,
    results_run_id: RUN,
    last_full_run: { id: RUN, completed_at: ISO, passed: 7, measured: 10 },
    queued_full_run_id: REQUEST,
    queued_generation_id: null,
  };

  it("GET /categories and GET /summary", async () => {
    svc.listCategories.mockResolvedValue(["Hours"]);
    svc.summarize.mockResolvedValue({
      draft: 1,
      in_review: 0,
      published: 2,
      archived: 0,
      with_pending_change: 1,
      pending_in_review: 0,
      index_pending: 2,
      index_failed: 1,
      unanswered_waiting: 3,
      usage_candidates: 4,
      validated: 2,
      evaluation: EVALUATION,
      audit: {
        open_findings: 5,
        open_contradictions: 2,
        last_run: auditRunRow({ state: "done", finished_at: new Date(ISO) }),
        queued_run_id: REQUEST,
      },
    });
    expect(await route("GET", "/categories").handle(ctx())).toEqual({
      status: 200,
      body: { categories: ["Hours"] },
    });
    expect(svc.listCategories).toHaveBeenCalledWith(ORG, CALLER);
    const summary = await route("GET", "/summary").handle(ctx());
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({
      draft: 1,
      published: 2,
      index_pending: 2,
      index_failed: 1,
      unanswered_waiting: 3,
      usage_candidates: 4,
      validated: 2,
      evaluation: EVALUATION,
      audit: {
        open_findings: 5,
        open_contradictions: 2,
        // The last report as the list of reports shows one.
        last_run: toFaqAuditRun(auditRunRow({ state: "done", finished_at: new Date(ISO) })),
        queued_run_id: REQUEST,
      },
    });
    expect(svc.summarize).toHaveBeenCalledWith(ORG, CALLER);
  });

  it("POST /resync-all (staff only) sends the whole organization again", async () => {
    svc.resyncAll.mockResolvedValue({ requested: 4, reconciled: true });
    const res = await route("POST", "/resync-all").handle(ctx({ body: {} }));
    expect(svc.resyncAll).toHaveBeenCalledWith(ORG, CALLER);
    expect(res).toEqual({ status: 200, body: { requested: 4, reconciled: true } });
  });

  it("POST /resync-all takes no field", async () => {
    const err = await thrown(route("POST", "/resync-all").handle(ctx({ body: { keep: [] } })));
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.resyncAll).not.toHaveBeenCalled();
  });

  it("POST /resync-all answers only the declared fields", async () => {
    svc.resyncAll.mockResolvedValue({ requested: 0, reconciled: false, extra: "x" });
    const res = await route("POST", "/resync-all").handle(ctx({ body: {} }));
    expect(res.body).toEqual({ requested: 0, reconciled: false });
  });
});

describe("the requests that call a model", () => {
  it("POST /ai/suggest-answer asks for a suggestion and answers 202 with the request", async () => {
    svc.requestSuggestion.mockResolvedValue(requestRow({ item_id: ITEM }));
    const body = { question: "  Do you deliver?  ", category: "Delivery", item_id: ITEM };

    const res = await route("POST", "/ai/suggest-answer").handle(ctx({ body }));

    expect(svc.requestSuggestion).toHaveBeenCalledWith(
      ORG,
      { question: "Do you deliver?", category: "Delivery", item_id: ITEM },
      CALLER,
    );
    expect(res).toEqual({ status: 202, body: toFaqAiRequest(requestRow({ item_id: ITEM })) });
    expect(res.body).toMatchObject({ id: REQUEST, kind: "suggest_answer", state: "queued" });
  });

  it("POST /ai/suggest-answer refuses a body that does not fit, before the service", async () => {
    for (const body of [
      undefined,
      {},
      { question: "   " },
      { question: "q".repeat(501) },
      { question: "Do you deliver?", item_id: "not-a-uuid" },
      { question: "Do you deliver?", reason: "Example reason" },
      { question: "Do you deliver?", base_revision: 1 },
    ]) {
      const err = await thrown(route("POST", "/ai/suggest-answer").handle(ctx({ body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    expect(svc.requestSuggestion).not.toHaveBeenCalled();
  });

  it("POST /items/:item_id/validate asks for a validation and answers 202 with the request", async () => {
    const row = requestRow({ kind: "validate", item_id: ITEM, version_id: V1 });
    svc.requestValidation.mockResolvedValue(row);

    for (const body of [undefined, {}]) {
      const res = await route("POST", "/items/:item_id/validate").handle(
        ctx({ params: { item_id: ITEM }, body }),
      );
      expect(res).toEqual({ status: 202, body: toFaqAiRequest(row) });
    }
    expect(svc.requestValidation).toHaveBeenCalledTimes(2);
    expect(svc.requestValidation).toHaveBeenLastCalledWith(ORG, ITEM, CALLER);
  });

  it("a validation takes no field: not a base revision, not a reason", async () => {
    for (const body of [{ base_revision: 2 }, { reason: "Example reason" }, [], "x"]) {
      const err = await thrown(
        route("POST", "/items/:item_id/validate").handle(ctx({ params: { item_id: ITEM }, body })),
      );
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    const badId = await thrown(
      route("POST", "/items/:item_id/validate").handle(ctx({ params: { item_id: "x" }, body: {} })),
    );
    expect(badId).toBeInstanceOf(ZodError);
    expect(svc.requestValidation).not.toHaveBeenCalled();
  });

  it("GET /ai/requests/:request_id reads the request and answers 200", async () => {
    const row = requestRow({
      state: "done",
      result_json: { suggestion: "Yes.", missing: [], used_item_ids: [], compared: 2 },
      input_tokens: 10,
      output_tokens: 2,
      cost_usd_micros: null,
      model: "example/model",
      finished_at: new Date(ISO),
    });
    svc.getAiRequest.mockResolvedValue(row);

    const res = await route("GET", "/ai/requests/:request_id").handle(
      ctx({ params: { request_id: REQUEST } }),
    );

    expect(svc.getAiRequest).toHaveBeenCalledWith(ORG, REQUEST, CALLER);
    expect(res).toEqual({ status: 200, body: toFaqAiRequest(row) });
    expect(res.body).toMatchObject({
      state: "done",
      result: { suggestion: "Yes.", missing: [], used_item_ids: [], compared: 2 },
      usage: { input_tokens: 10, output_tokens: 2, cost_usd_micros: null, model: "example/model" },
    });
  });

  it("refuses a request id that is not a UUID", async () => {
    const err = await thrown(
      route("GET", "/ai/requests/:request_id").handle(ctx({ params: { request_id: "abc" } })),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.getAiRequest).not.toHaveBeenCalled();
  });

  it("these two routes answer 202", async () => {
    svc.requestSuggestion.mockResolvedValue(requestRow());
    svc.requestValidation.mockResolvedValue(requestRow({ kind: "validate", item_id: ITEM }));
    const suggested = await route("POST", "/ai/suggest-answer").handle(
      ctx({ body: { question: "Do you deliver?" } }),
    );
    const validated = await route("POST", "/items/:item_id/validate").handle(
      ctx({ params: { item_id: ITEM } }),
    );
    expect([suggested.status, validated.status]).toEqual([202, 202]);
  });
});

describe("the test questions of the evaluation", () => {
  it("GET /evaluation/questions passes the filters and the page, and answers a page", async () => {
    svc.listEvaluationQuestions.mockResolvedValue({ rows: [questionRow()], total: 1 });

    const res = await route("GET", "/evaluation/questions").handle(
      ctx({
        query: {
          active: "true",
          origin: "manual",
          item_id: ITEM,
          result: "unmeasured",
          q: " sundays ",
          page: "2",
          per_page: "5",
          other: "x",
        },
      }),
    );

    // A yes or no of the query string reaches the service as one.
    expect(svc.listEvaluationQuestions).toHaveBeenCalledWith(
      ORG,
      { active: true, origin: "manual", item_id: ITEM, result: "unmeasured", q: "sundays" },
      2,
      5,
      CALLER,
    );
    expect(res).toEqual({
      status: 200,
      body: {
        data: [toFaqEvaluationQuestion(questionRow())],
        pagination: { page: 2, per_page: 5, total: 1, total_pages: 1 },
      },
    });
  });

  it("reads the page as the list of items does: 1 and 20 by default, at most 100", async () => {
    svc.listEvaluationQuestions.mockResolvedValue({ rows: [], total: 0 });
    await route("GET", "/evaluation/questions").handle(ctx({ query: {} }));
    expect(svc.listEvaluationQuestions).toHaveBeenLastCalledWith(ORG, {}, 1, 20, CALLER);
    await route("GET", "/evaluation/questions").handle(
      ctx({ query: { active: "false", per_page: "500" } }),
    );
    expect(svc.listEvaluationQuestions).toHaveBeenLastCalledWith(
      ORG,
      { active: false },
      1,
      100,
      CALLER,
    );
  });

  it("refuses a filter out of its list, before the service", async () => {
    for (const query of [
      { active: "yes" },
      { origin: "imported" },
      { item_id: "not-a-uuid" },
      { result: "pending" },
      { q: "   " },
    ]) {
      const err = await thrown(route("GET", "/evaluation/questions").handle(ctx({ query })));
      expect(err, JSON.stringify(query)).toBeInstanceOf(ZodError);
    }
    expect(svc.listEvaluationQuestions).not.toHaveBeenCalled();
  });

  it("POST /evaluation/questions adds the question and answers 201 with it", async () => {
    const row = questionRow();
    svc.createEvaluationQuestion.mockResolvedValue(row);
    const body = { text: "  Are you open on Sundays?  ", expectation: "handoff" };

    const res = await route("POST", "/evaluation/questions").handle(ctx({ body }));

    expect(svc.createEvaluationQuestion).toHaveBeenCalledWith(
      ORG,
      { text: "Are you open on Sundays?", expectation: "handoff" },
      CALLER,
    );
    expect(res).toEqual({ status: 201, body: toFaqEvaluationQuestion(row) });
    expect(res.body).toMatchObject({
      id: QUESTION,
      origin: "manual",
      expects_now: "handoff",
      last_result: null,
    });
  });

  it("POST /evaluation/questions refuses a body that does not fit, before the service", async () => {
    for (const body of [
      undefined,
      {},
      { text: "Are you open on Sundays?" },
      { text: "   ", expectation: "handoff" },
      { text: "Are you open on Sundays?", expectation: "item" },
      { text: "Are you open on Sundays?", expectation: "text" },
      { text: "Are you open on Sundays?", expectation: "handoff", item_id: ITEM },
      { text: "Are you open on Sundays?", expectation: "item", item_id: ITEM, expected_text: "x" },
      { text: "Are you open on Sundays?", expectation: "handoff", origin: "generated" },
      { text: "Are you open on Sundays?", expectation: "handoff", active: false },
      { text: "Are you open on Sundays?", expectation: "handoff", reason: "Example reason" },
    ]) {
      const err = await thrown(route("POST", "/evaluation/questions").handle(ctx({ body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    expect(svc.createEvaluationQuestion).not.toHaveBeenCalled();
  });

  it("PATCH /evaluation/questions/:question_id passes the fields, with no base revision", async () => {
    const row = questionRow({ active: false });
    svc.updateEvaluationQuestion.mockResolvedValue(row);

    const res = await route("PATCH", "/evaluation/questions/:question_id").handle(
      ctx({ params: { question_id: QUESTION }, body: { active: false } }),
    );

    expect(svc.updateEvaluationQuestion).toHaveBeenCalledWith(
      ORG,
      QUESTION,
      { active: false },
      CALLER,
    );
    expect(res).toEqual({ status: 200, body: toFaqEvaluationQuestion(row) });
  });

  it("PATCH refuses a body with no field, an unknown key, or a question id that is no UUID", async () => {
    const patch = route("PATCH", "/evaluation/questions/:question_id");
    for (const body of [undefined, {}, { base_revision: 1, active: true }, { origin: "usage" }]) {
      const err = await thrown(patch.handle(ctx({ params: { question_id: QUESTION }, body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    const badId = await thrown(
      patch.handle(ctx({ params: { question_id: "abc" }, body: { active: true } })),
    );
    expect(badId).toBeInstanceOf(ZodError);
    expect(svc.updateEvaluationQuestion).not.toHaveBeenCalled();
  });

  it("POST /evaluation/questions/generate asks for a generation and answers 202 with the request", async () => {
    const row = requestRow({ kind: "generate_questions" });
    svc.requestQuestionGeneration.mockResolvedValue(row);

    for (const body of [undefined, {}]) {
      const res = await route("POST", "/evaluation/questions/generate").handle(ctx({ body }));
      expect(res).toEqual({ status: 202, body: toFaqAiRequest(row) });
    }
    expect(svc.requestQuestionGeneration).toHaveBeenCalledTimes(2);
    expect(svc.requestQuestionGeneration).toHaveBeenLastCalledWith(ORG, CALLER);
  });

  it("a generation takes no field: the server decides what to ask for", async () => {
    for (const body of [{ want: 10 }, { items: [ITEM] }, { reason: "Example reason" }, [], "x"]) {
      const err = await thrown(
        route("POST", "/evaluation/questions/generate").handle(ctx({ body })),
      );
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    expect(svc.requestQuestionGeneration).not.toHaveBeenCalled();
  });

  it("the request of a generation that was done shows its counts", async () => {
    svc.getAiRequest.mockResolvedValue(
      requestRow({
        kind: "generate_questions",
        state: "done",
        result_json: { written: 12, inserted: 9, skipped: 3, dropped: 1 },
        finished_at: new Date(ISO),
      }),
    );
    const res = await route("GET", "/ai/requests/:request_id").handle(
      ctx({ params: { request_id: REQUEST } }),
    );
    expect(res.body).toMatchObject({
      kind: "generate_questions",
      state: "done",
      item_id: null,
      version_id: null,
      result: { written: 12, inserted: 9, skipped: 3, dropped: 1 },
    });
  });
});

describe("the rounds of the evaluation", () => {
  it("POST /evaluation/runs asks for a full round and answers 202 with the round", async () => {
    const row = runRow();
    svc.requestEvaluationRun.mockResolvedValue(row);

    for (const body of [undefined, {}]) {
      const res = await route("POST", "/evaluation/runs").handle(ctx({ body }));
      expect(res).toEqual({ status: 202, body: toFaqEvaluationRun(row) });
    }
    expect(svc.requestEvaluationRun).toHaveBeenCalledTimes(2);
    expect(svc.requestEvaluationRun).toHaveBeenLastCalledWith(ORG, CALLER);
    expect(toFaqEvaluationRun(row)).toMatchObject({
      id: RUN,
      mode: "full",
      trigger: "requested",
      state: "queued",
      requested_by: { type: "user", id: USER_ID },
      content_current: true,
    });
  });

  it("a round takes no field: not a mode, not its questions, not a reason", async () => {
    for (const body of [
      { mode: "review" },
      { questions: [QUESTION] },
      { reason: "Example reason" },
      [],
      "x",
    ]) {
      const err = await thrown(route("POST", "/evaluation/runs").handle(ctx({ body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    expect(svc.requestEvaluationRun).not.toHaveBeenCalled();
  });

  it("GET /evaluation/runs passes the filter and the page, and answers the page", async () => {
    const rows = [runRow({ state: "done", finished_at: new Date(ISO) }), runRow()];
    svc.listEvaluationRuns.mockResolvedValue({ rows, total: 7 });

    const res = await route("GET", "/evaluation/runs").handle(
      ctx({ query: { mode: "full", page: "2", per_page: "2" } }),
    );

    expect(svc.listEvaluationRuns).toHaveBeenCalledWith(ORG, { mode: "full" }, 2, 2, CALLER);
    expect(res).toEqual({
      status: 200,
      body: {
        data: rows.map(toFaqEvaluationRun),
        pagination: { page: 2, per_page: 2, total: 7, total_pages: 4 },
      },
    });
  });

  it("GET /evaluation/runs with no query lists every round, the first page", async () => {
    svc.listEvaluationRuns.mockResolvedValue({ rows: [], total: 0 });
    await route("GET", "/evaluation/runs").handle(ctx({ query: undefined }));
    expect(svc.listEvaluationRuns).toHaveBeenCalledWith(ORG, {}, 1, 20, CALLER);
  });

  it("GET /evaluation/runs refuses a mode that is none of the two, before the service", async () => {
    const err = await thrown(
      route("GET", "/evaluation/runs").handle(ctx({ query: { mode: "partial" } })),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.listEvaluationRuns).not.toHaveBeenCalled();
  });

  it("GET /evaluation/runs/:run_id answers the round and its results", async () => {
    const detail = {
      run: runRow({ state: "done", finished_at: new Date(ISO) }),
      results: [resultRow()],
    };
    svc.getEvaluationRun.mockResolvedValue(detail);

    const res = await route("GET", "/evaluation/runs/:run_id").handle(
      ctx({ params: { run_id: RUN }, query: {} }),
    );

    expect(svc.getEvaluationRun).toHaveBeenCalledWith(ORG, RUN, {}, CALLER);
    expect(res).toEqual({ status: 200, body: toFaqEvaluationRunDetail(detail) });
    expect(res.body).toMatchObject({
      run: { id: RUN, state: "done" },
      results: [{ question_id: QUESTION, outcome: "handoff", passed: true }],
    });
  });

  it("passes `changed` as a yes or no, and refuses anything else", async () => {
    svc.getEvaluationRun.mockResolvedValue({ run: runRow(), results: [] });
    const read = route("GET", "/evaluation/runs/:run_id");

    await read.handle(ctx({ params: { run_id: RUN }, query: { changed: "true" } }));
    expect(svc.getEvaluationRun).toHaveBeenLastCalledWith(ORG, RUN, { changed: true }, CALLER);
    await read.handle(ctx({ params: { run_id: RUN }, query: { changed: "false" } }));
    expect(svc.getEvaluationRun).toHaveBeenLastCalledWith(ORG, RUN, { changed: false }, CALLER);

    const err = await thrown(
      read.handle(ctx({ params: { run_id: RUN }, query: { changed: "1" } })),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.getEvaluationRun).toHaveBeenCalledTimes(2);
  });

  it("hands a run id that is no UUID to the service as it came: it answers as a round that does not exist", async () => {
    const notFound = Object.assign(new Error("not found"), { code: "NOT_FOUND" });
    svc.getEvaluationRun.mockRejectedValue(notFound);

    const err = await thrown(
      route("GET", "/evaluation/runs/:run_id").handle(ctx({ params: { run_id: "abc" } })),
    );

    // Not the 400 of a parameter that does not parse.
    expect(err).toBe(notFound);
    expect(svc.getEvaluationRun).toHaveBeenCalledWith(ORG, "abc", {}, CALLER);
  });
});

// ----- The auditor -----

describe("the routes of the auditor", () => {
  it("POST /audit/runs asks for a report and answers 202 with it, with or without a body", async () => {
    svc.requestAuditRun.mockResolvedValue(auditRunRow());
    for (const body of [undefined, {}]) {
      const res = await route("POST", "/audit/runs").handle(ctx({ body }));
      expect(res).toEqual({ status: 202, body: toFaqAuditRun(auditRunRow()) });
    }
    expect(svc.requestAuditRun).toHaveBeenCalledTimes(2);
    expect(svc.requestAuditRun).toHaveBeenLastCalledWith(ORG, CALLER);
    // The report as an answer shows it: what was sent, and nothing back yet.
    expect(toFaqAuditRun(auditRunRow())).toEqual({
      id: RUN,
      state: "queued",
      error_code: null,
      requested_at: ISO,
      deadline_at: DEADLINE_ISO,
      finished_at: null,
      requested_by: { type: "user", id: USER_ID },
      published_count: 4,
      in_review_count: 1,
      in_review_left_out: 0,
      audited: null,
      skipped: null,
      groups: null,
      groups_left_out: null,
      findings_left_out: null,
      findings_new: null,
      findings_known: null,
      findings_stale: null,
    });
  });

  it("a report takes no field: not its items, not a reason", async () => {
    for (const body of [{ items: [ITEM] }, { reason: "Example reason" }, [], "x"]) {
      const err = await thrown(route("POST", "/audit/runs").handle(ctx({ body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    expect(svc.requestAuditRun).not.toHaveBeenCalled();
  });

  it("GET /audit/runs passes the page, and answers the page", async () => {
    const rows = [auditRunRow({ state: "done", finished_at: new Date(ISO) }), auditRunRow()];
    svc.listAuditRuns.mockResolvedValue({ rows, total: 5 });

    const res = await route("GET", "/audit/runs").handle(
      ctx({ query: { page: "2", per_page: "2" } }),
    );

    expect(svc.listAuditRuns).toHaveBeenCalledWith(ORG, 2, 2, CALLER);
    expect(res).toEqual({
      status: 200,
      body: {
        data: rows.map(toFaqAuditRun),
        pagination: { page: 2, per_page: 2, total: 5, total_pages: 3 },
      },
    });

    await route("GET", "/audit/runs").handle(ctx({ query: undefined }));
    expect(svc.listAuditRuns).toHaveBeenLastCalledWith(ORG, 1, 20, CALLER);
  });

  it("GET /audit/findings passes the filters and the page, and answers the page", async () => {
    const rows = [findingView()];
    svc.listAuditFindings.mockResolvedValue({ rows, total: 1 });

    const res = await route("GET", "/audit/findings").handle(
      ctx({
        query: {
          state: "open",
          type: "contradiction",
          severity: "high",
          origin: "report",
          item_id: ITEM,
          page: "1",
          per_page: "50",
        },
      }),
    );

    expect(svc.listAuditFindings).toHaveBeenCalledWith(
      ORG,
      { state: "open", type: "contradiction", severity: "high", origin: "report", item_id: ITEM },
      1,
      50,
      CALLER,
    );
    expect(res).toEqual({
      status: 200,
      body: {
        data: rows.map(toFaqAuditFinding),
        pagination: { page: 1, per_page: 50, total: 1, total_pages: 1 },
      },
    });

    await route("GET", "/audit/findings").handle(ctx({ query: undefined }));
    expect(svc.listAuditFindings).toHaveBeenLastCalledWith(ORG, {}, 1, 20, CALLER);
  });

  it("GET /audit/findings refuses a filter that does not parse, before the service", async () => {
    for (const query of [
      { state: "closed" },
      { type: "duplicate" },
      { severity: "critical" },
      { origin: "import" },
      { item_id: "abc" },
    ]) {
      const err = await thrown(route("GET", "/audit/findings").handle(ctx({ query })));
      expect(err, JSON.stringify(query)).toBeInstanceOf(ZodError);
    }
    expect(svc.listAuditFindings).not.toHaveBeenCalled();
  });

  it("POST /audit/findings/:finding_id/ignore sets the finding aside and answers it", async () => {
    const ignored = findingView({
      state: "ignored",
      state_changed_at: new Date(ISO),
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
    });
    svc.ignoreAuditFinding.mockResolvedValue(ignored);

    for (const body of [undefined, {}]) {
      const res = await route("POST", "/audit/findings/:finding_id/ignore").handle(
        ctx({ params: { finding_id: FINDING }, body }),
      );
      expect(res).toEqual({ status: 200, body: toFaqAuditFinding(ignored) });
    }
    expect(svc.ignoreAuditFinding).toHaveBeenCalledTimes(2);
    expect(svc.ignoreAuditFinding).toHaveBeenLastCalledWith(ORG, FINDING, CALLER);
    expect(toFaqAuditFinding(ignored)).toMatchObject({
      id: FINDING,
      state: "ignored",
      state_changed_at: ISO,
      state_changed_by: { type: "user", id: USER_ID },
    });
  });

  it("ignoring takes no field, and a finding id that is no UUID is refused before the service", async () => {
    const ignore = route("POST", "/audit/findings/:finding_id/ignore");
    for (const body of [{ base_revision: 1 }, { reason: "Example reason" }, [], "x"]) {
      const err = await thrown(ignore.handle(ctx({ params: { finding_id: FINDING }, body })));
      expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
    }
    const err = await thrown(ignore.handle(ctx({ params: { finding_id: "abc" }, body: {} })));
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.ignoreAuditFinding).not.toHaveBeenCalled();
  });

  describe("the conversation", () => {
    it("POST /audit/messages hands the text and the items to the service and answers 202 with the message", async () => {
      svc.requestAuditMessage.mockResolvedValue(messageView());

      const res = await route("POST", "/audit/messages").handle(
        ctx({ body: { text: "  What do we have about cancelling?  ", item_ids: [ITEM] } }),
      );

      // The text is trimmed before the service sees it.
      expect(svc.requestAuditMessage).toHaveBeenCalledWith(
        ORG,
        { text: "What do we have about cancelling?", item_ids: [ITEM] },
        CALLER,
      );
      expect(res).toEqual({ status: 202, body: toFaqAuditMessage(messageView()) });
      // The message as an answer shows it: on its way, with who wrote it and its items.
      expect(res.body).toEqual({
        id: MESSAGE,
        role: "user",
        text: "What do we have about cancelling?",
        created_at: ISO,
        request_id: REQUEST,
        state: "queued",
        error_code: null,
        deadline_at: DEADLINE_ISO,
        author: { type: "user", id: USER_ID },
        items: [{ item_id: ITEM, question: "What are your opening hours?", status: "published" }],
        finding: null,
      });

      // The items are optional.
      await route("POST", "/audit/messages").handle(ctx({ body: { text: "Anything else?" } }));
      expect(svc.requestAuditMessage).toHaveBeenLastCalledWith(
        ORG,
        { text: "Anything else?" },
        CALLER,
      );
    });

    it("refuses a body that does not fit, before the service: no text, too long, too many items, an item twice, a reason", async () => {
      for (const body of [
        undefined,
        {},
        { text: "   " },
        { text: "t".repeat(1001) },
        { text: "Hello?", item_ids: Array.from({ length: 11 }, () => ITEM) },
        { text: "Hello?", item_ids: [ITEM, ITEM.toUpperCase()] },
        { text: "Hello?", item_ids: ["abc"] },
        { text: "Hello?", reason: "Example reason" },
        { text: "Hello?", history: [] },
      ]) {
        const err = await thrown(route("POST", "/audit/messages").handle(ctx({ body })));
        expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
      }
      expect(svc.requestAuditMessage).not.toHaveBeenCalled();
    });

    it("GET /audit/messages passes the page, and answers the page", async () => {
      const answer = messageView({
        id: ANSWER,
        role: "assistant",
        text: "Two items talk about cancelling.",
        author_type: null,
        author_id: null,
        item_ids: [],
        items: [],
        finding_id: FINDING,
        finding: findingView(),
        request_state: "done",
      });
      const rows = [answer, messageView({ request_state: "done" })];
      svc.listAuditMessages.mockResolvedValue({ rows, total: 5 });

      const res = await route("GET", "/audit/messages").handle(
        ctx({ query: { page: "2", per_page: "2" } }),
      );

      expect(svc.listAuditMessages).toHaveBeenCalledWith(ORG, 2, 2, CALLER);
      expect(res).toEqual({
        status: 200,
        body: {
          data: rows.map(toFaqAuditMessage),
          pagination: { page: 2, per_page: 2, total: 5, total_pages: 3 },
        },
      });
      // An answer has no author, and shows the finding it points at as the list of findings does.
      expect(toFaqAuditMessage(answer)).toMatchObject({
        role: "assistant",
        state: "done",
        error_code: null,
        deadline_at: null,
        author: null,
        items: [],
        finding: toFaqAuditFinding(findingView()),
      });

      await route("GET", "/audit/messages").handle(ctx({ query: undefined }));
      expect(svc.listAuditMessages).toHaveBeenLastCalledWith(ORG, 1, 20, CALLER);
    });

    it("a message of a person shows the state of its request, and why it failed; an answer is always done", () => {
      expect(
        toFaqAuditMessage(messageView({ request_state: "failed", request_error_code: "timeout" })),
      ).toMatchObject({ state: "failed", error_code: "timeout" });
      // A code is shown only with the state it explains.
      expect(
        toFaqAuditMessage(messageView({ request_state: "done", request_error_code: "timeout" })),
      ).toMatchObject({ state: "done", error_code: null });
      expect(
        toFaqAuditMessage(messageView({ role: "assistant", author_type: null, author_id: null })),
      ).toMatchObject({ state: "done", error_code: null, author: null });
      // The deadline is the request's on a message of a person, whatever its state; an answer has none.
      for (const state of ["queued", "done", "failed"] as const) {
        expect(toFaqAuditMessage(messageView({ request_state: state })).deadline_at).toBe(
          DEADLINE_ISO,
        );
      }
      expect(
        toFaqAuditMessage(messageView({ role: "assistant", author_type: null, author_id: null }))
          .deadline_at,
      ).toBeNull();
      // A value outside what an answer can show is a server fault, not a silent pass.
      const bad: Array<Partial<FaqAuditMessageView>> = [
        { role: "system" as FaqAuditMessageView["role"] },
        { request_state: "running" as FaqAuditMessageView["request_state"] },
        { request_state: "failed", request_error_code: "some_new_code" },
        { request_id: "abc" },
      ];
      for (const over of bad) {
        expect(() => toFaqAuditMessage(messageView(over)), JSON.stringify(over)).toThrow();
      }
    });
  });

  describe("the fix of a finding", () => {
    /** The finding once its fix was applied, and the item with the change in review. */
    function done(): { finding: FaqAuditFindingView; item: FaqItemView } {
      const published = versionRow({ state: "published", published_at: new Date(ISO) });
      const change = versionRow({
        id: V2,
        number: 2,
        state: "in_review",
        answer: "We open at nine, from Monday to Saturday.",
        submitted_at: new Date(ISO),
        submitted_by_type: "user",
        submitted_by_id: USER_ID,
        audit_finding_id: FINDING,
        merge_archive_item_ids: [OTHER_ITEM],
        merge_archive: [
          {
            item_id: OTHER_ITEM,
            question: "When do you open?",
            archived: false,
            published_version_id: V2,
            pending_state: null,
          },
        ],
      });
      return {
        finding: findingView({
          state: "applied",
          state_changed_at: new Date(ISO),
          state_changed_by_type: "user",
          state_changed_by_id: USER_ID,
          applied_version_id: V2,
        }),
        item: { ...view(), published, pending: change, latest: change },
      };
    }

    const actions = [
      ["apply", svc.applyAuditFinding],
      ["merge", svc.mergeAuditFinding],
    ] as const;

    for (const [action, service] of actions) {
      it(`POST /audit/findings/:finding_id/${action} hands the finding to the service and answers the finding and the item`, async () => {
        service.mockResolvedValue(done());

        for (const body of [undefined, {}]) {
          const res = await route("POST", `/audit/findings/:finding_id/${action}`).handle(
            ctx({ params: { finding_id: FINDING }, body }),
          );
          expect(res).toEqual({ status: 200, body: toFaqAuditFindingAction(done()) });
        }
        expect(service).toHaveBeenCalledTimes(2);
        expect(service).toHaveBeenLastCalledWith(ORG, FINDING, CALLER);
        // Only its own service is called.
        for (const [, other] of actions) {
          if (other !== service) expect(other).not.toHaveBeenCalled();
        }
        expect(svc.ignoreAuditFinding).not.toHaveBeenCalled();
      });

      it(`${action} takes no field, and a finding id that is no UUID is refused before the service`, async () => {
        const r = route("POST", `/audit/findings/:finding_id/${action}`);
        for (const body of [
          { base_revision: 1 },
          { reason: "Example reason" },
          { question: "What are your opening hours?" },
          [],
          "x",
        ]) {
          const err = await thrown(r.handle(ctx({ params: { finding_id: FINDING }, body })));
          expect(err, JSON.stringify(body)).toBeInstanceOf(ZodError);
        }
        const err = await thrown(r.handle(ctx({ params: { finding_id: "abc" }, body: {} })));
        expect(err).toBeInstanceOf(ZodError);
        expect(service).not.toHaveBeenCalled();
      });

      it(`a refusal of ${action} is the service's, passed on as it is`, async () => {
        const refusal = errors.faqAuditPendingChange(action, ITEM);
        service.mockRejectedValue(refusal);

        const err = await thrown(
          route("POST", `/audit/findings/:finding_id/${action}`).handle(
            ctx({ params: { finding_id: FINDING }, body: {} }),
          ),
        );

        expect(err).toBe(refusal);
        expect(refusal).toMatchObject({
          code: "FAQ_INVALID_STATE",
          httpStatus: 409,
          details: { action, reason: "pending_change", item_id: ITEM },
        });
      });
    }

    it("the answer has the finding as the list shows one and the item as the item route shows it, and nothing else", () => {
      const answer = toFaqAuditFindingAction(done());

      expect(Object.keys(answer)).toEqual(["finding", "item"]);
      expect(answer.finding).toEqual(toFaqAuditFinding(done().finding));
      expect(answer.item).toEqual(toFaqItem(done().item));
      expect(answer.finding).toMatchObject({ state: "applied", applied_version_id: V2 });
      expect(answer.item.pending).toMatchObject({
        id: V2,
        state: "in_review",
        audit_finding_id: FINDING,
        merge_archive: [
          { item_id: OTHER_ITEM, question: "When do you open?", status: "published" },
        ],
      });
      expect(answer.item.published).toMatchObject({ audit_finding_id: null, merge_archive: [] });
    });

    it("the three refusals name the action, the reason and ids, and never a text", () => {
      expect(errors.faqAuditFindingNotOpen("applied", "merge").details).toEqual({
        action: "merge",
        reason: "finding_not_open",
        state: "applied",
      });
      // Setting a finding aside says what it always did.
      expect(errors.faqAuditFindingNotOpen("ignored").details).toEqual({
        action: "ignore",
        reason: "finding_not_open",
        state: "ignored",
      });
      for (const action of ["apply", "merge"] as const) {
        expect(errors.faqAuditFixUnavailable(action)).toMatchObject({
          code: "FAQ_INVALID_STATE",
          httpStatus: 409,
          details: { action, reason: "fix_unavailable" },
        });
        expect(Object.keys(errors.faqAuditFixUnavailable(action).details ?? {})).toEqual([
          "action",
          "reason",
        ]);
        expect(errors.faqAuditPendingChange(action, ITEM).details).toEqual({
          action,
          reason: "pending_change",
          item_id: ITEM,
        });
      }
    });
  });
});

// ----- The starter sets and the readiness reading -----

const STARTER_SET = "01890a5d-ac96-774b-bcce-b302099ae0a1";

describe("the starter sets and the readiness reading, in the table", () => {
  it("the list is a read of whoever decides what the FAQ starts from, which every staff role reads", () => {
    const r = route("GET", "/starter-sets");
    expect(r).toMatchObject({ write: false, minimum: "admin", staffObserverReads: true });
    expect(r.minimum).toBe(FAQ_MINIMUM.manage_starter);
    expect(r.staffReason).toBeUndefined();
    // No other route of either table carries the mark.
    expect(
      [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES].filter((x) => x.staffObserverReads === true).map(key),
    ).toEqual(["GET /starter-sets"]);
  });

  it("applying is a write of the same minimum, and takes the staff's reason", () => {
    const r = route("POST", "/starter-sets/:set_id/apply");
    expect(r).toMatchObject({ write: true, minimum: FAQ_MINIMUM.manage_starter });
    expect(r.staffReason).toBeUndefined();
    expect(r.bodyLimit).toBeUndefined();
  });

  it("the readiness reading is a read of whoever reads the FAQ", () => {
    const r = route("GET", "/readiness");
    expect(r).toMatchObject({ write: false, minimum: FAQ_MINIMUM.read });
    expect(r.staffObserverReads).toBeUndefined();
  });
});

describe("the starter sets and the readiness reading, what each route does", () => {
  const entry = {
    id: STARTER_SET,
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    description: "",
    item_count: 2,
    suggested: true,
  };

  it("GET /starter-sets hands the organization and the caller over, and answers the list", async () => {
    svc.listStarterSetsForOrganization.mockResolvedValue([{ ...entry, extra: 1 }]);
    const res = await route("GET", "/starter-sets").handle(ctx());
    expect(svc.listStarterSetsForOrganization).toHaveBeenCalledWith(ORG, CALLER);
    expect(res).toEqual({ status: 200, body: { sets: [entry] } });
  });

  it("POST /starter-sets/:set_id/apply applies the set of the path, with or without a body", async () => {
    const outcome = {
      created: 1,
      skipped: 1,
      lines: [
        { position: 1, outcome: "created" as const, item_id: ITEM },
        { position: 2, outcome: "skipped_duplicate" as const, item_id: null },
      ],
    };
    svc.applyStarterSet.mockResolvedValue(outcome);
    for (const body of [undefined, {}]) {
      const res = await route("POST", "/starter-sets/:set_id/apply").handle(
        ctx({ params: { set_id: STARTER_SET }, body }),
      );
      expect(res).toEqual({ status: 200, body: outcome });
    }
    expect(svc.applyStarterSet).toHaveBeenCalledWith(ORG, STARTER_SET, CALLER);
  });

  it("a body with a field, and a set id that is no UUID, are refused before the service", async () => {
    const apply = route("POST", "/starter-sets/:set_id/apply");
    const field = await thrown(
      apply.handle(ctx({ params: { set_id: STARTER_SET }, body: { x: 1 } })),
    );
    expect(field).toBeInstanceOf(ZodError);
    const id = await thrown(apply.handle(ctx({ params: { set_id: "not-a-uuid" }, body: {} })));
    expect(id).toBeInstanceOf(ZodError);
    expect(svc.applyStarterSet).not.toHaveBeenCalled();
  });

  it("a refusal of the service passes on as it is", async () => {
    svc.applyStarterSet.mockRejectedValue(errors.notFound("Starter set", STARTER_SET));
    const err = await thrown(
      route("POST", "/starter-sets/:set_id/apply").handle(ctx({ params: { set_id: STARTER_SET } })),
    );
    expect(err).toMatchObject({ code: "NOT_FOUND" });
  });

  it("GET /readiness answers the reading the service made", async () => {
    const reading = {
      ready: false,
      criteria: [
        { key: "has_content", passed: true, value: 3, required: 1 },
        { key: "synchronized", passed: false, value: 1, required: 0 },
        { key: "no_high_contradiction", passed: true, value: 0, required: 0 },
        { key: "question_set_complete", passed: false, value: 2, required: 50 },
        { key: "evaluation_current", passed: false, value: 2, required: 0 },
        { key: "pass_rate", passed: false, value: null, required: 80 },
      ],
    };
    svc.readiness.mockResolvedValue(reading);
    const res = await route("GET", "/readiness").handle(ctx());
    expect(svc.readiness).toHaveBeenCalledWith(ORG, CALLER);
    expect(res).toEqual({ status: 200, body: reading });
  });

  it("a reading of the wrong shape is a server fault", async () => {
    svc.readiness.mockResolvedValue({ ready: true, criteria: [{ key: "other" }] });
    const err = await thrown(route("GET", "/readiness").handle(ctx()));
    expect(err).toMatchObject({ code: "INTERNAL" });
  });
});
