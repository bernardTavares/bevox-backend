/**
 * Unit — the FAQ route table (src/modules/faq/route-table.ts): the
 * twenty-three routes, each once, and the one route only the staff has; each
 * route's minimum taken from `FAQ_MINIMUM` for what it does; writes are POST
 * or PATCH, reads GET; only the import has its own body limit; only the two
 * requests of a person who edits an item ask a staff member for no reason.
 * Then what each `handle` does with its params, query and body:
 * parsed with the module's schemas (a bad one throws the Zod error the error
 * handler turns into a 400, before the service runs), the service called
 * with the caller, the answer built by the `to*` builder.
 *
 * The service, the import, the bulk action, the two resyncs, the requests
 * that call a model and the test questions of the evaluation are replaced
 * here; the real ones run in the integration tests.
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
  getAiRequest: svc.getAiRequest,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  listEvaluationQuestions: svc.listEvaluationQuestions,
  createEvaluationQuestion: svc.createEvaluationQuestion,
  updateEvaluationQuestion: svc.updateEvaluationQuestion,
}));

import type { FaqEvaluationQuestionRow } from "@/modules/faq/evaluation.repository.js";
import { FAQ_MINIMUM, type FaqCaller } from "@/modules/faq/policy.js";
import type { FaqAiRequestRow, FaqItemView, FaqVersionRow } from "@/modules/faq/repository.js";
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
  toFaqEvaluationQuestion,
  toFaqItem,
} from "@/modules/faq/schemas.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ae000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099ae001";
const V1 = "01890a5d-ac96-774b-bcce-b302099ae002";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099ae003";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099ae004";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099ae005";
const ISO = "2026-01-02T03:04:05.000Z";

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

function versionRow(over: Partial<FaqVersionRow> = {}): FaqVersionRow {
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
  it("has exactly the twenty-three routes", () => {
    expect(FAQ_ROUTES).toHaveLength(23);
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
      expect(r.path, key(r)).toMatch(/^\/[a-z-]+(\/(:item_id|:request_id|:question_id|[a-z-]+))*$/);
    }
  });

  it("asks a staff member for no reason on the two requests of a person who edits an item, and only there", () => {
    const noReason = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES].filter((r) => r.staffReason === false);
    expect(noReason.map(key).sort()).toEqual([
      "POST /ai/suggest-answer",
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
    ["publish", "publish"],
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
  }

  it("a transition refuses a body with more than the base revision", async () => {
    const err = await thrown(
      route("POST", "/items/:item_id/publish").handle(
        ctx({ params: { item_id: ITEM }, body: { base_revision: 2, reason: "x" } }),
      ),
    );
    expect(err).toBeInstanceOf(ZodError);
    expect(svc.transitionItem).not.toHaveBeenCalled();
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
        },
      ],
      total: 1,
    });
    const res = await route("GET", "/items").handle(ctx({ query: { sort: "asked" } }));
    expect((res.body as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ source: "usage", asked_count: 7, last_asked_at: ISO }),
    ]);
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
      results: [{ item_id: ITEM, ok: true, error_code: null, revision: 3 }],
    });
    const items = [{ item_id: ITEM, base_revision: 2 }];
    const res = await route("POST", "/items/bulk").handle(
      ctx({ body: { action: "publish", items } }),
    );
    expect(svc.bulkTransition).toHaveBeenCalledWith(ORG, "publish", items, CALLER);
    expect(res).toEqual({
      status: 200,
      body: { results: [{ item_id: ITEM, ok: true, error_code: null, revision: 3 }] },
    });
  });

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
      evaluation: { active_questions: 12, min_questions: 50, max_questions: 200 },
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
      evaluation: { active_questions: 12, min_questions: 50, max_questions: 200 },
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
