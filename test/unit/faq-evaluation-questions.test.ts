/**
 * Unit — the test questions of the FAQ evaluation and their generator
 * (src/modules/faq/evaluation-questions.ts): the list, adding a question,
 * changing one (and when its last result goes), the question that comes from
 * use, what the summary says, what a generation is sent with, the audit
 * event of whoever asked, and what a done result adds to the set.
 *
 * The two repositories are replaced by a small store in memory with the same
 * functions (the store refuses a repeated text of an organization on a
 * change, as the unique index does), the database handle by one whose
 * transaction puts the store back when it fails, and the audit trail by a
 * recorder. The statements themselves are checked in
 * test/unit/faq-evaluation-repository.test.ts, the opening and the closing
 * of a generation's request in test/unit/faq-ai-requests.test.ts, and all of
 * it against a real Postgres and Redis in
 * test/integration/faq-evaluation-questions.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question, answer and expected text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  aiGenerateQuestionsPayloadSchema,
  type AiGenerateQuestionsResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqGenerationPlan } from "@/modules/faq/evaluation-policy.js";
import type {
  FaqEvaluationQuestionFields,
  FaqEvaluationQuestionRow,
} from "@/modules/faq/evaluation.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

type StoredQuestion = Omit<FaqEvaluationQuestionRow, "item">;
interface StoredItem {
  id: string;
  organization_id: string;
  archived: boolean;
  updated_at: Date;
  published: { id: string; question: string; answer: string | null; sensitive: boolean } | null;
  pending: {
    id: string;
    state: "draft" | "in_review";
    question: string;
    answer: string | null;
    sensitive: boolean;
  } | null;
}
interface StoredRequest {
  id: string;
  organization_id: string;
  kind: string;
  state: string;
  result_json: unknown;
}

const h = vi.hoisted(() => ({
  questions: new Map<string, Omit<FaqEvaluationQuestionRow, "item">>(),
  items: new Map<
    string,
    {
      id: string;
      organization_id: string;
      archived: boolean;
      updated_at: Date;
      published: { id: string; question: string; answer: string | null; sensitive: boolean } | null;
      pending: {
        id: string;
        state: "draft" | "in_review";
        question: string;
        answer: string | null;
        sensitive: boolean;
      } | null;
    }
  >(),
  requests: new Map<
    string,
    { id: string; organization_id: string; kind: string; state: string; result_json: unknown }
  >(),
  /** The rows of the rounds: one per question a round was asked with. */
  results: [] as Array<{ run_id: string; question_id: string; organization_id: string }>,
  /** What the summary reads of the rounds and of the organization's state, by organization. */
  rounds: new Map<
    string,
    {
      content_version: number;
      results_content_version: number | null;
      results_run_id: string | null;
      last_full_run: { id: string; completed_at: Date; passed: number; measured: number } | null;
      queued_full_run_id: string | null;
      queued_generation_id: string | null;
    }
  >(),
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  audit: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** What happened, in order: transactions, locks and what the repository was asked. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  /** Every question the store was handed to insert, inserted or not. */
  insertTried: 0,
  /** The time the stand-in database gives when a statement says `now()`. */
  dbNow: new Date("2026-03-01T12:00:00.000Z"),
  env: {
    FAQ_EVALUATION_MIN_QUESTIONS: 50,
    FAQ_EVALUATION_MAX_QUESTIONS: 200,
  },
}));

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_db: unknown, event: AuditEventInput, author: AuditAuthor) => {
    if (h.failing === "writeAuditEvent") {
      h.failing = null;
      throw new Error("the database is not there (writeAuditEvent)");
    }
    h.events.push(`audit:${event.action}`);
    h.audit.push({ event, author });
  },
}));
vi.mock("@/db/client.js", () => {
  const copy = <T extends object>(row: T): T => ({ ...row });
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const questions = new Map([...h.questions].map(([id, row]) => [id, copy(row)]));
      const requests = new Map([...h.requests].map(([id, row]) => [id, copy(row)]));
      const audit = [...h.audit];
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.questions.clear();
        for (const [id, row] of questions) h.questions.set(id, row);
        h.requests.clear();
        for (const [id, row] of requests) h.requests.set(id, row);
        h.audit.length = 0;
        h.audit.push(...audit);
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

vi.mock("@/modules/faq/repository.js", () => ({
  isFaqId: (value: unknown) => typeof value === "string" && UUID_SHAPE.test(value),
  lockFaqOrganization: async (_db: unknown, organizationId: string) => {
    if (h.failing === "lockFaqOrganization") {
      h.failing = null;
      throw new Error("the database is not there (lockFaqOrganization)");
    }
    h.events.push("lock-organization");
    return h.organizations.has(organizationId);
  },
  readFaqOrganizationLocale: async (_db: unknown, organizationId: string) =>
    h.organizations.has(organizationId) ? (h.organizations.get(organizationId) ?? null) : null,
}));

vi.mock("@/modules/faq/evaluation.repository.js", () => {
  const fail = (name: string) => {
    if (h.failing === name) {
      h.failing = null;
      throw new Error(`the database is not there (${name})`);
    }
  };
  /** A question as the repository reads it: with the item it refers to, as it stands. */
  const shown = (row: Omit<FaqEvaluationQuestionRow, "item">): FaqEvaluationQuestionRow => {
    const item = row.item_id === null ? undefined : h.items.get(row.item_id);
    return {
      ...row,
      item:
        !item || item.organization_id !== row.organization_id
          ? null
          : {
              question: (item.pending ?? item.published)!.question,
              archived: item.archived,
              published: item.published
                ? { answer: item.published.answer, sensitive: item.published.sensitive }
                : null,
            },
    };
  };
  const newestFirst = (
    a: Omit<FaqEvaluationQuestionRow, "item">,
    b: Omit<FaqEvaluationQuestionRow, "item">,
  ) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1);
  const ofOrganization = (organizationId: string) =>
    [...h.questions.values()].filter((row) => row.organization_id === organizationId);

  return {
    readFaqEvaluationQuestion: async (
      _db: unknown,
      organizationId: string,
      questionId: string,
      opts: { forUpdate?: boolean } = {},
    ) => {
      fail("readFaqEvaluationQuestion");
      const row = h.questions.get(questionId);
      if (!row || row.organization_id !== organizationId) return null;
      if (opts.forUpdate) h.events.push("lock-question");
      return shown(row);
    },
    findFaqEvaluationQuestionIdByKey: async (
      _db: unknown,
      organizationId: string,
      textKey: string,
    ) => ofOrganization(organizationId).find((row) => row.text_key === textKey)?.id ?? null,
    countActiveFaqEvaluationQuestions: async (_db: unknown, organizationId: string) => {
      fail("countActiveFaqEvaluationQuestions");
      h.events.push("count-active");
      return ofOrganization(organizationId).filter((row) => row.active).length;
    },
    findFaqItemsOfOrganization: async (
      _db: unknown,
      organizationId: string,
      itemIds: readonly string[],
    ) => {
      fail("findFaqItemsOfOrganization");
      h.events.push(`find-items:${itemIds.length}`);
      return new Set(itemIds.filter((id) => h.items.get(id)?.organization_id === organizationId));
    },
    insertFaqEvaluationQuestion: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        fields: FaqEvaluationQuestionFields;
        origin: FaqEvaluationQuestionRow["origin"];
        createdBy: { type: FaqEvaluationQuestionRow["created_by_type"]; id: string | null };
      },
    ) => {
      fail("insertFaqEvaluationQuestion");
      h.insertTried += 1;
      // The unique index decides: a repeated text of the organization is not inserted.
      if (ofOrganization(v.organizationId).some((row) => row.text_key === v.fields.textKey)) {
        return false;
      }
      h.questions.set(v.id, {
        id: v.id,
        organization_id: v.organizationId,
        text: v.fields.text,
        text_key: v.fields.textKey,
        expectation: v.fields.expectation,
        item_id: v.fields.itemId,
        expected_text: v.fields.expectedText,
        origin: v.origin,
        active: v.fields.active,
        last_run_id: null,
        last_passed: null,
        last_outcome: null,
        last_evaluated_at: null,
        created_by_type: v.createdBy.type,
        created_by_id: v.createdBy.id,
        created_at: h.dbNow,
        updated_at: h.dbNow,
      });
      return true;
    },
    updateFaqEvaluationQuestion: async (
      _db: unknown,
      v: {
        organizationId: string;
        questionId: string;
        fields: FaqEvaluationQuestionFields;
        eraseLastResult: boolean;
      },
    ) => {
      fail("updateFaqEvaluationQuestion");
      const row = h.questions.get(v.questionId);
      if (!row || row.organization_id !== v.organizationId) return false;
      // As the unique index would: a text another question of the organization has.
      if (
        ofOrganization(v.organizationId).some(
          (other) => other.id !== row.id && other.text_key === v.fields.textKey,
        )
      ) {
        throw new Error("duplicate key value violates unique constraint");
      }
      h.events.push(v.eraseLastResult ? "update-question:erase" : "update-question");
      row.text = v.fields.text;
      row.text_key = v.fields.textKey;
      row.expectation = v.fields.expectation;
      row.item_id = v.fields.itemId;
      row.expected_text = v.fields.expectedText;
      row.active = v.fields.active;
      if (v.eraseLastResult) {
        row.last_run_id = null;
        row.last_passed = null;
        row.last_outcome = null;
        row.last_evaluated_at = null;
      }
      row.updated_at = h.dbNow;
      return true;
    },
    listFaqEvaluationQuestionsPage: async (
      _db: unknown,
      organizationId: string,
      filters: {
        active?: boolean;
        origin?: string;
        item_id?: string;
        result?: string;
        q?: string;
      },
      page: { limit: number; offset: number },
    ) => {
      fail("listFaqEvaluationQuestionsPage");
      h.events.push(`list:${JSON.stringify(filters)}:${page.limit}:${page.offset}`);
      const matching = ofOrganization(organizationId)
        .filter((row) => filters.active === undefined || row.active === filters.active)
        .filter((row) => filters.origin === undefined || row.origin === filters.origin)
        .filter((row) => filters.item_id === undefined || row.item_id === filters.item_id)
        .filter((row) => {
          if (filters.result === "passed") return row.last_passed === true;
          if (filters.result === "failed") return row.last_passed === false;
          if (filters.result === "unmeasured") return row.last_passed === null;
          return true;
        })
        .filter(
          (row) =>
            filters.q === undefined || row.text.toLowerCase().includes(filters.q.toLowerCase()),
        )
        .sort(newestFirst);
      return {
        rows: matching.slice(page.offset, page.offset + page.limit).map(shown),
        total: matching.length,
      };
    },
    listFaqEvaluationQuestionRefs: async (_db: unknown, organizationId: string) => {
      fail("listFaqEvaluationQuestionRefs");
      h.events.push("list-refs");
      return ofOrganization(organizationId)
        .sort(newestFirst)
        .map((row) => ({
          text: row.text,
          item_id: row.item_id,
          expectation: row.expectation,
          active: row.active,
        }));
    },
    listFaqGenerationItems: async (_db: unknown, organizationId: string) => {
      fail("listFaqGenerationItems");
      h.events.push("list-items");
      return [...h.items.values()]
        .filter(
          (item) =>
            item.organization_id === organizationId &&
            !item.archived &&
            (item.published !== null || item.pending?.state === "in_review"),
        )
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((item) => ({
          item_id: item.id,
          updated_at: item.updated_at,
          published_version_id: item.published?.id ?? null,
          pending: item.pending
            ? {
                version_id: item.pending.id,
                state: item.pending.state,
                has_answer: item.pending.answer !== null,
              }
            : null,
        }));
    },
    readFaqGenerationContents: async (
      _db: unknown,
      organizationId: string,
      versionIds: readonly string[],
      answerMax: number,
    ) => {
      fail("readFaqGenerationContents");
      h.events.push(`read-contents:${[...versionIds].sort().join(",")}:${answerMax}`);
      const rows = [];
      for (const item of h.items.values()) {
        if (item.organization_id !== organizationId) continue;
        for (const version of [item.published, item.pending]) {
          if (version && versionIds.includes(version.id)) {
            rows.push({
              version_id: version.id,
              item_id: item.id,
              question: version.question,
              // As the statement does: by characters, not by units.
              answer:
                version.answer === null ? null : [...version.answer].slice(0, answerMax).join(""),
              sensitive: version.sensitive,
            });
          }
        }
      }
      return rows;
    },
    deleteQueuedFaqEvaluationResults: async (
      _db: unknown,
      organizationId: string,
      questionId: string,
    ) => {
      fail("deleteQueuedFaqEvaluationResults");
      h.events.push("delete-queued-results");
      const going = (row: (typeof h.results)[number]) =>
        row.organization_id === organizationId &&
        row.question_id === questionId &&
        h.requests.get(row.run_id)?.state === "queued";
      const before = h.results.length;
      const kept = h.results.filter((row) => !going(row));
      h.results.length = 0;
      h.results.push(...kept);
      return before - kept.length;
    },
    summarizeFaqEvaluation: async (_db: unknown, organizationId: string) => {
      fail("summarizeFaqEvaluation");
      h.events.push("summarize");
      const active = ofOrganization(organizationId).filter((row) => row.active);
      return {
        active_questions: active.length,
        measured: active.filter((row) => row.last_passed !== null).length,
        passed: active.filter((row) => row.last_passed === true).length,
        content_version: 0,
        results_content_version: null,
        results_run_id: null,
        last_full_run: null,
        queued_full_run_id: null,
        queued_generation_id: null,
        ...h.rounds.get(organizationId),
      };
    },
    keepFaqGenerationCounts: async (
      _db: unknown,
      v: { organizationId: string; requestId: string; counts: unknown },
    ) => {
      fail("keepFaqGenerationCounts");
      h.events.push("keep-counts");
      const request = h.requests.get(v.requestId);
      if (
        !request ||
        request.organization_id !== v.organizationId ||
        request.kind !== "generate_questions" ||
        request.state !== "done"
      ) {
        return false;
      }
      request.result_json = v.counts;
      return true;
    },
  };
});

import { getDb } from "@/db/client.js";
import {
  addUsageQuestion,
  applyGeneratedQuestions,
  buildGenerateQuestionsPayload,
  createEvaluationQuestion,
  FAQ_EVALUATION_ENTITY,
  FAQ_EVALUATION_QUESTION_ENTITY,
  listEvaluationQuestions,
  prepareGeneration,
  recordGenerationRequested,
  summarizeEvaluation,
  updateEvaluationQuestion,
  type FaqGenerationContent,
} from "@/modules/faq/evaluation-questions.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099e3000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099e3999";
const ITEM = "01890a5d-ac96-774b-bcce-b302099e3001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b302099e3002";
const THEIR_ITEM = "01890a5d-ac96-774b-bcce-b302099e3003";
const UNKNOWN_ID = "01890a5d-ac96-774b-bcce-b302099e3004";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099e3005";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099e3006";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099e3007";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099e3008";
const RUN = "01890a5d-ac96-774b-bcce-b302099e3009";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099e300a";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-opening-hours-5d2a";
const TEXT = `Are you open on Sundays? ${MARKER}`;
const ITEM_QUESTION = `What are your opening hours? ${MARKER}`;
const ANSWER = `We open at nine, from Monday to Saturday. ${MARKER}`;
const EXPECTED = `No, we are closed on Sundays. ${MARKER}`;

const DB_NOW = new Date("2026-03-01T12:00:00.000Z");
const MEASURED = new Date("2026-02-20T09:00:00.000Z");

const USER: AuditAuthor = { kind: "user", userId: USER_ID };
const tx = getDb();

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
/** The id of a version of an item: the item's own, with one character of its last group changed. */
const versionIdOf = (itemId: string, which: "published" | "pending") =>
  `${itemId.slice(0, 24)}${which === "published" ? "c" : "d"}${itemId.slice(25)}`;

/** An item with a published version and, when given, a pending one. */
function seedItem(
  over: Partial<Omit<StoredItem, "published" | "pending">> & {
    published?: Partial<NonNullable<StoredItem["published"]>> | null;
    pending?: Partial<NonNullable<StoredItem["pending"]>> | null;
  } = {},
): StoredItem {
  const id = over.id ?? ITEM;
  const item: StoredItem = {
    id,
    organization_id: over.organization_id ?? ORG,
    archived: over.archived ?? false,
    updated_at: over.updated_at ?? DB_NOW,
    published:
      over.published === null
        ? null
        : {
            id: versionIdOf(id, "published"),
            question: ITEM_QUESTION,
            answer: ANSWER,
            sensitive: false,
            ...over.published,
          },
    pending: over.pending
      ? {
          id: versionIdOf(id, "pending"),
          state: "in_review",
          question: ITEM_QUESTION,
          answer: ANSWER,
          sensitive: false,
          ...over.pending,
        }
      : null,
  };
  h.items.set(id, item);
  return item;
}

/** A question planted in the store, as an earlier write left it. Returns a copy of what was planted. */
function seedQuestion(over: Partial<StoredQuestion> = {}): StoredQuestion {
  const id = over.id ?? nextId();
  const text = over.text ?? `Question ${id.slice(-4)}? ${MARKER}`;
  const row: StoredQuestion = {
    id,
    organization_id: ORG,
    text,
    text_key: text.trim().replace(/\s+/g, " ").toLowerCase(),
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
    created_at: new Date(DB_NOW.getTime() - 60_000 + seq),
    updated_at: new Date(DB_NOW.getTime() - 60_000 + seq),
    ...over,
  };
  h.questions.set(id, row);
  return { ...row };
}

/** A question with a last result. */
const measured = (over: Partial<StoredQuestion> = {}) =>
  seedQuestion({
    last_run_id: RUN,
    last_passed: true,
    last_outcome: "answered",
    last_evaluated_at: MEASURED,
    ...over,
  });

/** `count` questions in use, of the organization. */
function seedActive(count: number, over: Partial<StoredQuestion> = {}): void {
  for (let n = 0; n < count; n++) seedQuestion(over);
}

/** A request planted in the store, of that kind and in that state. Returns its id, which is also its round's. */
function seedRequestOf(kind: string, state: string): string {
  const id = nextId();
  h.requests.set(id, { id, organization_id: ORG, kind, state, result_json: null });
  return id;
}

const stored = (id: string) => h.questions.get(id)!;
const questionsOf = (organizationId = ORG) =>
  [...h.questions.values()].filter((row) => row.organization_id === organizationId);

interface Refusal {
  code?: string;
  httpStatus?: number;
  details?: Record<string, unknown>;
  message?: string;
}

async function rejection(promise: Promise<unknown>): Promise<Refusal> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as Refusal,
  );
}

beforeEach(() => {
  seq = 0;
  h.questions.clear();
  h.items.clear();
  h.requests.clear();
  h.results.length = 0;
  h.rounds.clear();
  h.organizations.clear();
  h.organizations.set(ORG, "pt-BR");
  h.organizations.set(OTHER_ORG, "en-GB");
  h.audit.length = 0;
  h.events.length = 0;
  h.failing = null;
  h.insertTried = 0;
  h.dbNow = DB_NOW;
  h.env.FAQ_EVALUATION_MIN_QUESTIONS = 50;
  h.env.FAQ_EVALUATION_MAX_QUESTIONS = 200;
});

// ----- The list -----

describe("listEvaluationQuestions", () => {
  it("answers a page of the organization's questions, the newest first, and how many there are", async () => {
    const older = seedQuestion({ created_at: new Date(DB_NOW.getTime() - 3_600_000) });
    const newer = seedQuestion({ created_at: new Date(DB_NOW.getTime() - 60_000) });
    seedQuestion({ organization_id: OTHER_ORG });

    const page = await listEvaluationQuestions(ORG, {}, 1, 20, callerOf("operator"));

    expect(page.total).toBe(2);
    expect(page.rows.map((row) => row.id)).toEqual([newer.id, older.id]);
    expect(h.events).toEqual(["list:{}:20:0"]);
  });

  it("passes the filters and the page to the repository", async () => {
    seedItem();
    await listEvaluationQuestions(
      ORG,
      { active: true, origin: "generated", item_id: ITEM, result: "failed", q: "sundays" },
      3,
      10,
      callerOf("operator"),
    );
    expect(h.events).toEqual([
      `list:${JSON.stringify({
        active: true,
        origin: "generated",
        item_id: ITEM,
        result: "failed",
        q: "sundays",
      })}:10:20`,
    ]);
  });

  it("each question comes with the item it refers to, as it stands", async () => {
    seedItem({ pending: { question: `When do you open? ${MARKER}`, state: "draft" } });
    seedQuestion({ expectation: "item", item_id: ITEM });

    const { rows } = await listEvaluationQuestions(ORG, {}, 1, 20, callerOf("operator"));

    expect(rows[0]!.item).toEqual({
      question: `When do you open? ${MARKER}`,
      archived: false,
      published: { answer: ANSWER, sensitive: false },
    });
  });

  it("needs the role that reads the FAQ", async () => {
    const err = await rejection(listEvaluationQuestions(ORG, {}, 1, 20, callerOf("viewer")));
    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "operator" } });
    expect(h.events).toEqual([]);
  });

  it("checks the filters and the page again", async () => {
    for (const [filters, page, perPage, field] of [
      [{ origin: "imported" }, 1, 20, "origin"],
      [{ result: "pending" }, 1, 20, "result"],
      [{ item_id: "x" }, 1, 20, "item_id"],
      [{}, 0, 20, "page"],
      [{}, 1.5, 20, "page"],
      [{}, 1, 0, "per_page"],
      [{}, 1, 101, "per_page"],
    ] as const) {
      const err = await rejection(
        listEvaluationQuestions(ORG, filters as never, page, perPage, callerOf()),
      );
      expect(err, field).toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    expect(h.events).toEqual([]);
  });

  it("an organization id that is no UUID names no organization", async () => {
    const err = await rejection(listEvaluationQuestions("abc", {}, 1, 20, callerOf()));
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
  });
});

describe("summarizeEvaluation", () => {
  it("how many questions are in use, and the least and the most of an evaluation", async () => {
    seedActive(3);
    seedQuestion({ active: false });
    seedQuestion({ organization_id: OTHER_ORG });
    h.env.FAQ_EVALUATION_MIN_QUESTIONS = 40;
    h.env.FAQ_EVALUATION_MAX_QUESTIONS = 120;

    expect(await summarizeEvaluation(tx, ORG)).toEqual({
      active_questions: 3,
      min_questions: 40,
      max_questions: 120,
      // No round ever ran: nothing measured, and no results to be current or not.
      measured: 0,
      passed: 0,
      results_current: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: null,
      queued_generation_id: null,
    });
    expect(await summarizeEvaluation(tx, UNKNOWN_ID)).toMatchObject({ active_questions: 0 });
    // One read of the tables each.
    expect(h.events).toEqual(["summarize", "summarize"]);
  });

  it("of the questions in use, how many have a last result and how many passed", async () => {
    seedQuestion({ last_run_id: RUN, last_passed: true, last_evaluated_at: MEASURED });
    seedQuestion({ last_run_id: RUN, last_passed: true, last_evaluated_at: MEASURED });
    seedQuestion({ last_run_id: RUN, last_passed: false, last_evaluated_at: MEASURED });
    seedQuestion();
    // Turned off: its last result does not count.
    seedQuestion({
      active: false,
      last_run_id: RUN,
      last_passed: true,
      last_evaluated_at: MEASURED,
    });

    expect(await summarizeEvaluation(tx, ORG)).toMatchObject({
      active_questions: 4,
      measured: 3,
      passed: 2,
    });
  });

  it("the results are current while nothing published changed since their round was asked for", async () => {
    h.rounds.set(ORG, {
      content_version: 7,
      results_content_version: 7,
      results_run_id: RUN,
      last_full_run: { id: RUN, completed_at: MEASURED, passed: 31, measured: 38 },
      queued_full_run_id: null,
      queued_generation_id: null,
    });
    expect(await summarizeEvaluation(tx, ORG)).toMatchObject({
      results_current: true,
      results_run_id: RUN,
      // When it ended and what it added up to, the date as text.
      last_full_run: { id: RUN, completed_at: MEASURED.toISOString(), passed: 31, measured: 38 },
    });

    // Something was published or archived since.
    h.rounds.set(ORG, { ...h.rounds.get(ORG)!, content_version: 8 });
    expect(await summarizeEvaluation(tx, ORG)).toMatchObject({
      results_current: false,
      results_run_id: RUN,
    });
  });

  it("content changed and no round's results held: neither current nor not", async () => {
    h.rounds.set(ORG, {
      content_version: 3,
      results_content_version: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: null,
      queued_generation_id: null,
    });
    expect(await summarizeEvaluation(tx, ORG)).toMatchObject({
      results_current: null,
      results_run_id: null,
      last_full_run: null,
    });
  });

  it("says what is on its way: a full round, and a generation of test questions", async () => {
    h.rounds.set(ORG, {
      content_version: 1,
      results_content_version: null,
      results_run_id: null,
      last_full_run: null,
      queued_full_run_id: RUN,
      queued_generation_id: REQUEST,
    });
    expect(await summarizeEvaluation(tx, ORG)).toMatchObject({
      queued_full_run_id: RUN,
      queued_generation_id: REQUEST,
    });
  });
});

// ----- Adding a question -----

describe("createEvaluationQuestion", () => {
  it("adds a question a person wrote: manual, in use, never measured, by the caller", async () => {
    const row = await createEvaluationQuestion(
      ORG,
      { text: `  ${TEXT}  `, expectation: "handoff" },
      callerOf(),
    );

    expect(row.id).toMatch(UUID_V7);
    expect(row).toMatchObject({
      organization_id: ORG,
      text: TEXT,
      text_key: TEXT.toLowerCase(),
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
      item: null,
    });
    expect(stored(row.id)).toMatchObject({ text: TEXT, origin: "manual" });
    // One transaction, under the organization's FAQ lock; the count before the insert.
    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      "count-active",
      "audit:faq.evaluation_question_created",
      "commit",
    ]);
  });

  it("held against an item of the organization: the item is checked, and comes back with the question", async () => {
    seedItem();
    const row = await createEvaluationQuestion(
      ORG,
      { text: TEXT, expectation: "item", item_id: ITEM },
      callerOf(),
    );
    expect(row).toMatchObject({ expectation: "item", item_id: ITEM, expected_text: null });
    expect(row.item).toMatchObject({ question: ITEM_QUESTION, archived: false });
    expect(h.events.slice(0, 4)).toEqual([
      "begin",
      "lock-organization",
      "find-items:1",
      "count-active",
    ]);
  });

  it("held against a text: the text, and the item it is about when given", async () => {
    seedItem();
    const alone = await createEvaluationQuestion(
      ORG,
      { text: TEXT, expectation: "text", expected_text: `  ${EXPECTED} ` },
      callerOf(),
    );
    expect(alone).toMatchObject({ expectation: "text", expected_text: EXPECTED, item_id: null });
    const about = await createEvaluationQuestion(
      ORG,
      { text: `${TEXT} again`, expectation: "text", expected_text: EXPECTED, item_id: ITEM },
      callerOf(),
    );
    expect(about).toMatchObject({ expectation: "text", expected_text: EXPECTED, item_id: ITEM });
  });

  it("records the creation: the question after, nothing before", async () => {
    seedItem();
    const row = await createEvaluationQuestion(
      ORG,
      { text: TEXT, expectation: "item", item_id: ITEM },
      callerOf(),
    );
    expect(h.audit).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_evaluation_question",
          entityId: row.id,
          action: "faq.evaluation_question_created",
          reason: null,
          before: null,
          after: {
            text: TEXT,
            expectation: "item",
            item_id: ITEM,
            expected_text: null,
            active: true,
            origin: "manual",
          },
        },
        author: USER,
      },
    ]);
    expect(FAQ_EVALUATION_QUESTION_ENTITY).toBe("faq_evaluation_question");
  });

  it("records each kind of author as the FAQ does, a staff member with the reason", async () => {
    const callers: Array<[AuditAuthor, string | null, string, string | null]> = [
      [{ kind: "user", userId: USER_ID }, null, "user", USER_ID],
      [{ kind: "user", userId: null }, null, "user", null],
      [
        { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "exampleprefix" },
        null,
        "partner",
        PARTNER_ID,
      ],
      [
        { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID },
        null,
        "partner_person",
        PERSON_ID,
      ],
      [
        { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
        "  Example reason  ",
        "staff",
        STAFF_ID,
      ],
    ];
    for (const [n, [author, reason, type, id]] of callers.entries()) {
      const row = await createEvaluationQuestion(
        ORG,
        { text: `${TEXT} ${n}`, expectation: "handoff" },
        callerOf("admin", author, reason),
      );
      expect({ type: row.created_by_type, id: row.created_by_id }, author.kind).toEqual({
        type,
        id,
      });
      const recorded = h.audit.at(-1)!;
      // The audit trail takes the author as it came, and the reason trimmed.
      expect(recorded.author, author.kind).toBe(author);
      expect(recorded.event.reason, author.kind).toBe(reason === null ? null : "Example reason");
    }
    // Never a key's prefix on a question.
    expect(JSON.stringify([...h.questions.values()])).not.toContain("exampleprefix");
  });

  it("an item of another organization, or unknown, is the same NOT_FOUND: nothing is written", async () => {
    seedItem({ id: THEIR_ITEM, organization_id: OTHER_ORG });
    const refusals = [];
    for (const item_id of [THEIR_ITEM, UNKNOWN_ID]) {
      const err = await rejection(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "item", item_id }, callerOf()),
      );
      expect(err, item_id).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      refusals.push(err.message!.replace(item_id, ""));
    }
    expect(refusals[0]).toBe(refusals[1]);
    expect(h.questions.size).toBe(0);
    expect(h.audit).toEqual([]);
  });

  describe("a text the organization already has", () => {
    it("is refused with 409 FAQ_EVALUATION_QUESTION_EXISTS, naming the question that has it", async () => {
      const existing = seedQuestion({ text: TEXT });

      const err = await rejection(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
      );

      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_EXISTS",
        httpStatus: 409,
        details: { question_id: existing.id },
      });
      expect(JSON.stringify(err.details)).not.toContain(MARKER);
      expect(err.message).not.toContain(MARKER);
      expect(h.questions.size).toBe(1);
      expect(h.audit).toEqual([]);
      expect(h.events.at(-1)).toBe("rollback");
    });

    it("the same text is the same trimmed, with inner whitespace collapsed and whatever the case", async () => {
      const existing = seedQuestion({ text: "Are you open on Sundays?" });
      for (const text of [
        "are you open on sundays?",
        "  ARE YOU   OPEN\ton Sundays?  ",
        "Are you open on\nSundays?",
      ]) {
        const err = await rejection(
          createEvaluationQuestion(ORG, { text, expectation: "handoff" }, callerOf()),
        );
        expect(err, JSON.stringify(text)).toMatchObject({
          code: "FAQ_EVALUATION_QUESTION_EXISTS",
          details: { question_id: existing.id },
        });
      }
      // Another punctuation is another text.
      await expect(
        createEvaluationQuestion(
          ORG,
          { text: "Are you open on Sundays", expectation: "handoff" },
          callerOf(),
        ),
      ).resolves.toMatchObject({ text: "Are you open on Sundays" });
    });

    it("a question that is turned off still holds its text", async () => {
      const off = seedQuestion({ text: TEXT, active: false });
      const err = await rejection(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
      );
      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_EXISTS",
        details: { question_id: off.id },
      });
    });

    it("another organization's question with that text does not count", async () => {
      seedQuestion({ text: TEXT, organization_id: OTHER_ORG });
      await expect(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
      ).resolves.toMatchObject({ text: TEXT, organization_id: ORG });
    });
  });

  describe("the ceiling", () => {
    it("at the most questions in use: 409 FAQ_EVALUATION_QUESTION_LIMIT with the limit", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 3;
      seedActive(3);

      const err = await rejection(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
      );

      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_LIMIT",
        httpStatus: 409,
        details: { limit: 3 },
      });
      expect(h.questions.size).toBe(3);
      expect(h.insertTried).toBe(0);
      expect(h.audit).toEqual([]);
    });

    it("the questions turned off do not count, nor another organization's", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 3;
      seedActive(2);
      seedActive(5, { active: false });
      seedActive(4, { organization_id: OTHER_ORG });

      await expect(
        createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
      ).resolves.toMatchObject({ active: true });
      // And that one took the last place.
      const err = await rejection(
        createEvaluationQuestion(ORG, { text: `${TEXT} 2`, expectation: "handoff" }, callerOf()),
      );
      expect(err.code).toBe("FAQ_EVALUATION_QUESTION_LIMIT");
    });

    it("is counted under the organization's lock, before the insert", async () => {
      await createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf());
      const order = (name: string) => h.events.indexOf(name);
      expect(order("lock-organization")).toBeLessThan(order("count-active"));
      expect(h.insertTried).toBe(1);
    });
  });

  it("needs an admin: an operator is refused before anything is read", async () => {
    const err = await rejection(
      createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf("operator")),
    );
    expect(err).toMatchObject({
      code: "FORBIDDEN",
      httpStatus: 403,
      details: { required_role: "admin" },
    });
    expect(h.events).toEqual([]);
  });

  it("checks the body again, naming the field and never the text", async () => {
    for (const [input, field] of [
      [{ expectation: "handoff" }, "text"],
      [{ text: "   ", expectation: "handoff" }, "text"],
      [{ text: TEXT, expectation: "item" }, "item_id"],
      [{ text: TEXT, expectation: "text" }, "expected_text"],
      [{ text: TEXT, expectation: "answer" }, "expectation"],
    ] as const) {
      const err = await rejection(createEvaluationQuestion(ORG, input as never, callerOf()));
      expect(err, JSON.stringify(input)).toMatchObject({
        code: "INVALID_INPUT",
        details: { field },
      });
      expect(JSON.stringify(err.details)).not.toContain(MARKER);
    }
    // A field the expectation forbids is refused too.
    const forbidden = await rejection(
      createEvaluationQuestion(
        ORG,
        { text: TEXT, expectation: "handoff", item_id: ITEM } as never,
        callerOf(),
      ),
    );
    expect(forbidden.code).toBe("INVALID_INPUT");
    expect(h.events).toEqual([]);
  });

  it("an organization that does not exist is not found", async () => {
    const err = await rejection(
      createEvaluationQuestion(UNKNOWN_ID, { text: TEXT, expectation: "handoff" }, callerOf()),
    );
    expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    expect(h.questions.size).toBe(0);
  });

  it("when the audit event cannot be written the question is not kept", async () => {
    h.failing = "writeAuditEvent";
    await expect(
      createEvaluationQuestion(ORG, { text: TEXT, expectation: "handoff" }, callerOf()),
    ).rejects.toThrow("the database is not there");
    expect(h.questions.size).toBe(0);
    expect(h.events.at(-1)).toBe("rollback");
  });
});

// ----- Changing a question -----

describe("updateEvaluationQuestion", () => {
  const lastResultOf = (id: string) => {
    const row = stored(id);
    return [row.last_run_id, row.last_passed, row.last_outcome, row.last_evaluated_at];
  };
  const MEASURED_RESULT = [RUN, true, "answered", MEASURED];
  const ERASED = [null, null, null, null];

  describe("turning a question on or off", () => {
    it("turns it off and keeps its last result", async () => {
      const question = measured();

      const row = await updateEvaluationQuestion(ORG, question.id, { active: false }, callerOf());

      expect(row.active).toBe(false);
      expect(lastResultOf(question.id)).toEqual(MEASURED_RESULT);
      expect(row).toMatchObject({ last_passed: true, last_outcome: "answered" });
      expect(h.events).toEqual([
        "begin",
        "lock-organization",
        "lock-question",
        "update-question",
        "audit:faq.evaluation_question_updated",
        "commit",
      ]);
      expect(h.audit).toEqual([
        {
          event: {
            organizationId: ORG,
            entityType: "faq_evaluation_question",
            entityId: question.id,
            action: "faq.evaluation_question_updated",
            reason: null,
            before: { active: true },
            after: { active: false },
          },
          author: USER,
        },
      ]);
    });

    it("turns it on again and keeps its last result; the ceiling is counted only then", async () => {
      const question = measured({ active: false });

      const row = await updateEvaluationQuestion(ORG, question.id, { active: true }, callerOf());

      expect(row.active).toBe(true);
      expect(lastResultOf(question.id)).toEqual(MEASURED_RESULT);
      expect(h.events).toContain("count-active");
      expect(h.audit[0]!.event).toMatchObject({
        before: { active: false },
        after: { active: true },
      });
    });

    it("turning one on at the ceiling: 409 FAQ_EVALUATION_QUESTION_LIMIT, and it stays off", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 2;
      seedActive(2);
      const off = seedQuestion({ active: false });

      const err = await rejection(
        updateEvaluationQuestion(ORG, off.id, { active: true }, callerOf()),
      );

      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_LIMIT",
        httpStatus: 409,
        details: { limit: 2 },
      });
      expect(stored(off.id).active).toBe(false);
      expect(h.audit).toEqual([]);
    });

    it("at the ceiling a question in use can still be changed, and turned off", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 2;
      seedActive(1);
      const question = seedQuestion();

      await expect(
        updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf()),
      ).resolves.toMatchObject({ text: TEXT, active: true });
      await expect(
        updateEvaluationQuestion(ORG, question.id, { active: false }, callerOf()),
      ).resolves.toMatchObject({ active: false });
      // The ceiling was never even counted: neither change takes a place.
      expect(h.events).not.toContain("count-active");
    });
  });

  describe("a change that makes it another question erases its last result", () => {
    it("the text", async () => {
      const question = measured();

      const row = await updateEvaluationQuestion(
        ORG,
        question.id,
        { text: ` ${TEXT} ` },
        callerOf(),
      );

      expect(row).toMatchObject({ text: TEXT, text_key: TEXT.toLowerCase(), last_passed: null });
      expect(lastResultOf(question.id)).toEqual(ERASED);
      expect(h.events).toContain("update-question:erase");
    });

    it("the expectation, with what the new one demands", async () => {
      seedItem();
      const question = measured({ expectation: "item", item_id: ITEM });

      const row = await updateEvaluationQuestion(
        ORG,
        question.id,
        { expectation: "text", expected_text: EXPECTED },
        callerOf(),
      );

      // Held against a text now; the item it is about stays.
      expect(row).toMatchObject({ expectation: "text", expected_text: EXPECTED, item_id: ITEM });
      expect(lastResultOf(question.id)).toEqual(ERASED);
    });

    it("the item", async () => {
      seedItem();
      seedItem({ id: OTHER_ITEM });
      const question = measured({ expectation: "item", item_id: ITEM });

      const row = await updateEvaluationQuestion(
        ORG,
        question.id,
        { item_id: OTHER_ITEM },
        callerOf(),
      );

      expect(row.item_id).toBe(OTHER_ITEM);
      expect(lastResultOf(question.id)).toEqual(ERASED);
    });

    it("the expected text", async () => {
      const question = measured({ expectation: "text", expected_text: EXPECTED });

      await updateEvaluationQuestion(
        ORG,
        question.id,
        { expected_text: `${EXPECTED} Always.` },
        callerOf(),
      );

      expect(stored(question.id).expected_text).toBe(`${EXPECTED} Always.`);
      expect(lastResultOf(question.id)).toEqual(ERASED);
    });

    it("takes the question out of the rounds still on their way, and leaves the ones that ended", async () => {
      const question = measured();
      const other = seedQuestion();
      const queued = seedRequestOf("evaluation", "queued");
      const alsoQueued = seedRequestOf("evaluation", "queued");
      const ended = seedRequestOf("evaluation", "done");
      const failedRun = seedRequestOf("evaluation", "failed");
      for (const run of [queued, alsoQueued, ended, failedRun]) {
        h.results.push({ run_id: run, question_id: question.id, organization_id: ORG });
        h.results.push({ run_id: run, question_id: other.id, organization_id: ORG });
      }

      await updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf());

      // What those rounds bring was measured on the question as it was.
      expect(h.results.filter((row) => row.question_id === question.id)).toEqual([
        { run_id: ended, question_id: question.id, organization_id: ORG },
        { run_id: failedRun, question_id: question.id, organization_id: ORG },
      ]);
      // Another question's rows stay, in every round.
      expect(h.results.filter((row) => row.question_id === other.id)).toHaveLength(4);
      // In the transaction of the change, once the question was written.
      expect(h.events).toEqual([
        "begin",
        "lock-organization",
        "lock-question",
        "update-question:erase",
        "delete-queued-results",
        "audit:faq.evaluation_question_updated",
        "commit",
      ]);
    });

    it("each of the four fields takes it out; a question never measured too", async () => {
      seedItem();
      seedItem({ id: OTHER_ITEM });
      const changes = [
        [{ expectation: "handoff" as const }, { text: TEXT }],
        [{ expectation: "item" as const, item_id: ITEM }, { item_id: OTHER_ITEM }],
        [
          { expectation: "item" as const, item_id: ITEM },
          { expectation: "text" as const, expected_text: EXPECTED },
        ],
        [
          { expectation: "text" as const, expected_text: EXPECTED },
          { expected_text: `${EXPECTED} Always.` },
        ],
      ] as const;
      for (const [seeded, change] of changes) {
        h.results.length = 0;
        const question = seedQuestion(seeded);
        const queued = seedRequestOf("evaluation", "queued");
        h.results.push({ run_id: queued, question_id: question.id, organization_id: ORG });

        await updateEvaluationQuestion(ORG, question.id, change, callerOf());

        expect(h.results, JSON.stringify(change)).toEqual([]);
      }
    });

    it("turning it on or off deletes nothing", async () => {
      const question = measured();
      const queued = seedRequestOf("evaluation", "queued");
      h.results.push({ run_id: queued, question_id: question.id, organization_id: ORG });

      await updateEvaluationQuestion(ORG, question.id, { active: false }, callerOf());
      await updateEvaluationQuestion(ORG, question.id, { active: true }, callerOf());

      expect(h.results).toHaveLength(1);
      expect(h.events).not.toContain("delete-queued-results");
    });

    it("a change that changes nothing deletes nothing", async () => {
      const question = measured({ text: TEXT });
      const queued = seedRequestOf("evaluation", "queued");
      h.results.push({ run_id: queued, question_id: question.id, organization_id: ORG });

      await updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf());

      expect(h.results).toHaveLength(1);
      expect(h.events).not.toContain("delete-queued-results");
    });

    it("when the rows cannot be deleted the change is undone", async () => {
      const question = measured();
      h.failing = "deleteQueuedFaqEvaluationResults";

      await expect(
        updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf()),
      ).rejects.toThrow("the database is not there");

      expect(h.events.at(-1)).toBe("rollback");
      expect(h.audit).toEqual([]);
    });

    it("together with turning it off: the result goes all the same", async () => {
      const question = measured();
      await updateEvaluationQuestion(ORG, question.id, { text: TEXT, active: false }, callerOf());
      expect(stored(question.id)).toMatchObject({ text: TEXT, active: false });
      expect(lastResultOf(question.id)).toEqual(ERASED);
    });

    it("the audit event says what changed, and the result that went with the question as it was", async () => {
      const question = measured({ text: "Do you open on Sundays?" });

      await updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf());

      expect(h.audit[0]!.event).toMatchObject({
        action: "faq.evaluation_question_updated",
        before: {
          text: "Do you open on Sundays?",
          last_result: {
            passed: true,
            outcome: "answered",
            evaluated_at: MEASURED.toISOString(),
            run_id: RUN,
          },
        },
        after: { text: TEXT, last_result: null },
      });
    });

    it("a question never measured has no result to record as erased", async () => {
      const question = seedQuestion();
      await updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf());
      expect(h.audit[0]!.event.before).toEqual({ text: question.text });
      expect(h.audit[0]!.event.after).toEqual({ text: TEXT });
    });
  });

  describe("the question as a whole", () => {
    it("a change that leaves a field the expectation forbids is refused, naming the field", async () => {
      seedItem();
      const held = seedQuestion({ expectation: "item", item_id: ITEM });
      const text = seedQuestion({ expectation: "text", expected_text: EXPECTED });
      const handoff = seedQuestion();

      const cases: Array<[string, Record<string, unknown>, string]> = [
        // To a handoff, with its item left behind.
        [held.id, { expectation: "handoff" }, "item_id"],
        // Held against an item, with no item.
        [held.id, { item_id: null }, "item_id"],
        [handoff.id, { expectation: "item" }, "item_id"],
        // Held against an item, with a text of its own.
        [held.id, { expected_text: EXPECTED }, "expected_text"],
        // Held against a text, with none.
        [text.id, { expected_text: null }, "expected_text"],
        [held.id, { expectation: "text" }, "expected_text"],
        // A handoff, with an item or a text.
        [handoff.id, { item_id: ITEM }, "item_id"],
        [handoff.id, { expected_text: EXPECTED }, "expected_text"],
        [text.id, { expectation: "handoff" }, "expected_text"],
      ];
      for (const [id, patch, field] of cases) {
        const before = { ...stored(id) };
        const err = await rejection(updateEvaluationQuestion(ORG, id, patch as never, callerOf()));
        expect(err, JSON.stringify(patch)).toMatchObject({
          code: "INVALID_INPUT",
          httpStatus: 400,
          details: { field },
        });
        expect(JSON.stringify(err.details)).not.toContain(MARKER);
        expect(stored(id)).toEqual(before);
      }
      expect(h.audit).toEqual([]);
    });

    it("the same change with what the new expectation demands goes through", async () => {
      seedItem();
      const held = seedQuestion({ expectation: "item", item_id: ITEM });
      const handoff = seedQuestion();

      await expect(
        updateEvaluationQuestion(
          ORG,
          held.id,
          { expectation: "handoff", item_id: null },
          callerOf(),
        ),
      ).resolves.toMatchObject({ expectation: "handoff", item_id: null, expected_text: null });
      await expect(
        updateEvaluationQuestion(
          ORG,
          handoff.id,
          { expectation: "item", item_id: ITEM },
          callerOf(),
        ),
      ).resolves.toMatchObject({ expectation: "item", item_id: ITEM });
    });

    it("null clears the item of a question held against a text", async () => {
      seedItem();
      const question = seedQuestion({
        expectation: "text",
        expected_text: EXPECTED,
        item_id: ITEM,
      });
      const row = await updateEvaluationQuestion(ORG, question.id, { item_id: null }, callerOf());
      expect(row).toMatchObject({ expectation: "text", item_id: null, item: null });
    });
  });

  it("an item of another organization, or unknown, is the same NOT_FOUND", async () => {
    seedItem();
    seedItem({ id: THEIR_ITEM, organization_id: OTHER_ORG });
    const question = seedQuestion({ expectation: "item", item_id: ITEM });
    for (const item_id of [THEIR_ITEM, UNKNOWN_ID]) {
      const err = await rejection(
        updateEvaluationQuestion(ORG, question.id, { item_id }, callerOf()),
      );
      expect(err, item_id).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
    }
    expect(stored(question.id).item_id).toBe(ITEM);
  });

  it("the item is checked only when it changes", async () => {
    seedItem();
    const question = seedQuestion({ expectation: "item", item_id: ITEM });
    await updateEvaluationQuestion(ORG, question.id, { text: TEXT, item_id: ITEM }, callerOf());
    expect(h.events.some((event) => event.startsWith("find-items"))).toBe(false);
  });

  describe("a text another question of the organization has", () => {
    it("is refused with 409 FAQ_EVALUATION_QUESTION_EXISTS, naming that question", async () => {
      const other = seedQuestion({ text: TEXT });
      const question = measured();

      const err = await rejection(
        updateEvaluationQuestion(
          ORG,
          question.id,
          { text: `  ${TEXT.toUpperCase()} ` },
          callerOf(),
        ),
      );

      expect(err).toMatchObject({
        code: "FAQ_EVALUATION_QUESTION_EXISTS",
        httpStatus: 409,
        details: { question_id: other.id },
      });
      // Nothing was written: the text and the last result stay.
      expect(stored(question.id).text).toBe(question.text);
      expect(lastResultOf(question.id)).toEqual(MEASURED_RESULT);
      expect(h.audit).toEqual([]);
    });

    it("its own text written another way is not a repetition", async () => {
      const question = seedQuestion({ text: "Are you open on Sundays?" });
      const row = await updateEvaluationQuestion(
        ORG,
        question.id,
        { text: "ARE YOU OPEN ON SUNDAYS?" },
        callerOf(),
      );
      expect(row).toMatchObject({
        text: "ARE YOU OPEN ON SUNDAYS?",
        text_key: "are you open on sundays?",
      });
    });

    it("another organization's question with that text does not count", async () => {
      seedQuestion({ text: TEXT, organization_id: OTHER_ORG });
      const question = seedQuestion();
      await expect(
        updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf()),
      ).resolves.toMatchObject({ text: TEXT });
    });
  });

  it("a change that changes nothing writes nothing, and answers the question as it is", async () => {
    seedItem();
    const question = measured({ expectation: "item", item_id: ITEM, text: TEXT });
    const before = { ...stored(question.id) };

    const row = await updateEvaluationQuestion(
      ORG,
      question.id,
      { text: TEXT, expectation: "item", item_id: ITEM, expected_text: null, active: true },
      callerOf(),
    );

    expect(row).toMatchObject({ id: question.id, text: TEXT, last_passed: true });
    expect(stored(question.id)).toEqual(before);
    expect(h.audit).toEqual([]);
    expect(h.events).toEqual(["begin", "lock-organization", "lock-question", "commit"]);
  });

  it("another organization's question and an unknown one are the same NOT_FOUND", async () => {
    const theirs = seedQuestion({ organization_id: OTHER_ORG });
    const refusals = [];
    for (const id of [theirs.id, UNKNOWN_ID]) {
      const err = await rejection(updateEvaluationQuestion(ORG, id, { active: false }, callerOf()));
      expect(err, id).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      refusals.push(err.message!.replace(id, ""));
    }
    expect(refusals[0]).toBe(refusals[1]);
    expect(stored(theirs.id).active).toBe(true);
  });

  it("needs an admin, and checks the body again", async () => {
    const question = seedQuestion();
    expect(
      await rejection(
        updateEvaluationQuestion(ORG, question.id, { active: false }, callerOf("operator")),
      ),
    ).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    for (const patch of [{}, { text: "   " }, { base_revision: 1, active: false }]) {
      const err = await rejection(
        updateEvaluationQuestion(ORG, question.id, patch as never, callerOf()),
      );
      expect(err.code, JSON.stringify(patch)).toBe("INVALID_INPUT");
    }
    expect(h.events).toEqual([]);
  });

  it("records a staff member's change with the reason", async () => {
    const question = seedQuestion();
    const staff: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" };
    await updateEvaluationQuestion(
      ORG,
      question.id,
      { active: false },
      callerOf("admin", staff, "Example reason"),
    );
    expect(h.audit[0]).toMatchObject({
      event: { action: "faq.evaluation_question_updated", reason: "Example reason" },
      author: staff,
    });
  });

  it("when the audit event cannot be written the change is undone", async () => {
    const question = measured();
    h.failing = "writeAuditEvent";
    await expect(
      updateEvaluationQuestion(ORG, question.id, { text: TEXT }, callerOf()),
    ).rejects.toThrow("the database is not there");
    expect(stored(question.id).text).toBe(question.text);
    expect(lastResultOf(question.id)).toEqual(MEASURED_RESULT);
  });
});

// ----- A question from use -----

describe("addUsageQuestion", () => {
  it("adds the question of the item: from use, held against the item, in use, by the system", async () => {
    seedItem();

    expect(await addUsageQuestion(tx, ORG, { itemId: ITEM, text: ` ${ITEM_QUESTION} ` })).toBe(
      true,
    );

    const [row] = questionsOf();
    expect(row!.id).toMatch(UUID_V7);
    expect(row).toMatchObject({
      organization_id: ORG,
      text: ITEM_QUESTION,
      text_key: ITEM_QUESTION.toLowerCase(),
      expectation: "item",
      item_id: ITEM,
      expected_text: null,
      origin: "usage",
      active: true,
      created_by_type: "system",
      created_by_id: null,
      last_passed: null,
    });
    expect(h.audit).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_evaluation_question",
          entityId: row!.id,
          action: "faq.evaluation_question_created",
          reason: null,
          before: null,
          after: {
            text: ITEM_QUESTION,
            expectation: "item",
            item_id: ITEM,
            expected_text: null,
            active: true,
            origin: "usage",
          },
        },
        author: { kind: "system" },
      },
    ]);
  });

  it("is skipped, with nothing written, when the organization already has that text", async () => {
    seedItem();
    const existing = { ...seedQuestion({ text: ITEM_QUESTION.toUpperCase(), active: false }) };

    expect(await addUsageQuestion(tx, ORG, { itemId: ITEM, text: ITEM_QUESTION })).toBe(false);

    expect(questionsOf()).toEqual([existing]);
    expect(h.audit).toEqual([]);
  });

  it("is skipped, with nothing written, at the ceiling of questions in use", async () => {
    h.env.FAQ_EVALUATION_MAX_QUESTIONS = 2;
    seedItem();
    seedActive(2);

    expect(await addUsageQuestion(tx, ORG, { itemId: ITEM, text: ITEM_QUESTION })).toBe(false);

    expect(h.questions.size).toBe(2);
    expect(h.insertTried).toBe(0);
    expect(h.audit).toEqual([]);
  });

  it("takes the last place when there is one; turned-off questions leave room", async () => {
    h.env.FAQ_EVALUATION_MAX_QUESTIONS = 2;
    seedItem();
    seedActive(1);
    seedActive(3, { active: false });
    expect(await addUsageQuestion(tx, ORG, { itemId: ITEM, text: ITEM_QUESTION })).toBe(true);
  });

  it("opens no transaction and takes no lock of its own: its caller holds both", async () => {
    seedItem();
    await addUsageQuestion(tx, ORG, { itemId: ITEM, text: ITEM_QUESTION });
    expect(h.events).toEqual(["count-active", "audit:faq.evaluation_question_created"]);
  });

  it("a blank text adds nothing; an unexpected error is thrown", async () => {
    seedItem();
    expect(await addUsageQuestion(tx, ORG, { itemId: ITEM, text: "   " })).toBe(false);
    expect(h.events).toEqual([]);
    h.failing = "insertFaqEvaluationQuestion";
    await expect(addUsageQuestion(tx, ORG, { itemId: ITEM, text: ITEM_QUESTION })).rejects.toThrow(
      "the database is not there",
    );
  });
});

// ----- The generator: what a generation is sent with -----

describe("buildGenerateQuestionsPayload", () => {
  const plan: FaqGenerationPlan = {
    items: [
      { itemId: ITEM, want: 3, existing: [`Do you open on Sundays? ${MARKER}`] },
      { itemId: OTHER_ITEM, want: 8, existing: [] },
    ],
    offBase: { want: 10, existing: [`Do you sell cars? ${MARKER}`] },
    total: 21,
  };
  const contents = new Map<string, FaqGenerationContent>([
    [ITEM, { question: ITEM_QUESTION, answer: ANSWER, sensitive: false }],
    [OTHER_ITEM, { question: `Do you deliver? ${MARKER}`, answer: "Yes.", sensitive: true }],
  ]);

  it("carries the language, each item with its text and what to write, and off base", () => {
    const payload = buildGenerateQuestionsPayload({ locale: "en-GB", plan, contents });
    expect(payload).toEqual({
      locale: "en-GB",
      items: [
        {
          item_id: ITEM,
          question: ITEM_QUESTION,
          answer: ANSWER,
          sensitive: false,
          want: 3,
          existing: [`Do you open on Sundays? ${MARKER}`],
        },
        {
          item_id: OTHER_ITEM,
          question: `Do you deliver? ${MARKER}`,
          answer: "Yes.",
          sensitive: true,
          want: 8,
          existing: [],
        },
      ],
      off_base: { want: 10, existing: [`Do you sell cars? ${MARKER}`] },
    });
    expect(aiGenerateQuestionsPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("falls back to pt-BR when the organization has no usable language", () => {
    for (const locale of [null, "", "x", "l".repeat(36)]) {
      expect(buildGenerateQuestionsPayload({ locale, plan, contents }).locale).toBe("pt-BR");
    }
  });

  it("cuts an answer to the contract's 1500 characters, never in the middle of one", () => {
    const long = new Map(contents);
    long.set(ITEM, { question: ITEM_QUESTION, answer: "a".repeat(4000), sensitive: false });
    long.set(OTHER_ITEM, {
      question: ITEM_QUESTION,
      answer: `${"a".repeat(1499)}\u{1F600}tail`,
      sensitive: false,
    });
    const payload = buildGenerateQuestionsPayload({ locale: "pt-BR", plan, contents: long });
    expect(payload.items[0]!.answer).toHaveLength(1500);
    expect(payload.items[1]!.answer).toBe("a".repeat(1499));
    expect(aiGenerateQuestionsPayloadSchema.safeParse(payload).success).toBe(true);
    // One of exactly the limit goes whole.
    long.set(ITEM, { question: ITEM_QUESTION, answer: "a".repeat(1500), sensitive: false });
    expect(
      buildGenerateQuestionsPayload({ locale: "pt-BR", plan, contents: long }).items[0]!.answer,
    ).toHaveLength(1500);
  });

  it("leaves out an item whose text is not there, or has no answer, and keeps the others", () => {
    const missing = new Map([[OTHER_ITEM, contents.get(OTHER_ITEM)!]]);
    expect(
      buildGenerateQuestionsPayload({ locale: "pt-BR", plan, contents: missing }).items.map(
        (item) => item.item_id,
      ),
    ).toEqual([OTHER_ITEM]);
    const noAnswer = new Map(contents);
    noAnswer.set(ITEM, { question: ITEM_QUESTION, answer: null, sensitive: false });
    expect(
      buildGenerateQuestionsPayload({ locale: "pt-BR", plan, contents: noAnswer }).items.map(
        (item) => item.item_id,
      ),
    ).toEqual([OTHER_ITEM]);
  });

  it("leaves out what the contract does not take, not sent wrong", () => {
    const odd: FaqGenerationPlan = {
      items: [
        // Asks for more than an item may.
        { itemId: ITEM, want: 9, existing: [] },
        { itemId: OTHER_ITEM, want: 2, existing: ["", "q".repeat(501), "Do you ship abroad?"] },
      ],
      offBase: { want: 5, existing: ["Any jobs?", ""] },
      total: 16,
    };
    const payload = buildGenerateQuestionsPayload({ locale: "pt-BR", plan: odd, contents });
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      item_id: OTHER_ITEM,
      want: 2,
      existing: ["Do you ship abroad?"],
    });
    expect(payload.off_base).toEqual({ want: 5, existing: ["Any jobs?"] });
    expect(aiGenerateQuestionsPayloadSchema.safeParse(payload).success).toBe(true);
  });
});

describe("prepareGeneration", () => {
  /** `count` items, each published, numbered from 1; a higher number was changed more recently. */
  function seedItems(count: number): string[] {
    const ids = [];
    for (let n = 1; n <= count; n++) {
      const id = `01890a5d-ac96-774b-bcce-b302099e4${String(n).padStart(3, "0")}`;
      seedItem({
        id,
        updated_at: new Date(DB_NOW.getTime() + n * 60_000),
        published: { question: `Item ${n}? ${MARKER}`, answer: `Answer ${n}. ${MARKER}` },
      });
      ids.push(id);
    }
    return ids;
  }

  it("asks for what the plan decides, with the text of the items it chose", async () => {
    const ids = seedItems(10);

    const { payload, asked } = await prepareGeneration(tx, ORG);

    // Ten items of four each and the ten off base reach the least of fifty.
    expect(asked).toEqual({
      items: 10,
      item_questions: 40,
      off_base_questions: 10,
      questions: 50,
    });
    expect(payload.locale).toBe("pt-BR");
    expect(payload.off_base).toEqual({ want: 10, existing: [] });
    // None has a question: the most recently changed first.
    expect(payload.items.map((item) => item.item_id)).toEqual([...ids].reverse());
    expect(payload.items[0]).toEqual({
      item_id: ids[9],
      question: `Item 10? ${MARKER}`,
      answer: `Answer 10. ${MARKER}`,
      sensitive: false,
      want: 4,
      existing: [],
    });
    expect(aiGenerateQuestionsPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("reads the items and the questions without their text first, then the text of the chosen ones only", async () => {
    const ids = seedItems(3);
    // Full: with a target of eight, this one wants nothing and its text is not read.
    seedActive(8, { expectation: "item", item_id: ids[0]! });

    await prepareGeneration(tx, ORG);

    expect(h.events).toEqual([
      "list-items",
      "list-refs",
      `read-contents:${[ids[1]!, ids[2]!]
        .map((id) => versionIdOf(id, "published"))
        .sort()
        .join(",")}:1500`,
    ]);
  });

  it("uses the organization's least and most", async () => {
    seedItems(4);
    h.env.FAQ_EVALUATION_MIN_QUESTIONS = 20;
    h.env.FAQ_EVALUATION_MAX_QUESTIONS = 14;

    const { asked } = await prepareGeneration(tx, ORG);

    // (20 - 10) / 4 is 3 each; room for 14: the ten off base, then four for the items.
    expect(asked).toEqual({ items: 2, item_questions: 4, off_base_questions: 10, questions: 14 });
  });

  describe("the version it writes about", () => {
    it("the pending version when it is in review and has an answer, otherwise the published one", async () => {
      seedItem({
        pending: { state: "in_review", question: `Reviewed? ${MARKER}`, answer: "The new answer." },
      });
      seedItem({
        id: OTHER_ITEM,
        pending: { state: "draft", question: `Drafted? ${MARKER}`, answer: "A draft." },
      });

      const { payload } = await prepareGeneration(tx, ORG);

      const byItem = new Map(payload.items.map((item) => [item.item_id, item]));
      expect(byItem.get(ITEM)).toMatchObject({
        question: `Reviewed? ${MARKER}`,
        answer: "The new answer.",
      });
      // A draft is ignored: the published version is what there is.
      expect(byItem.get(OTHER_ITEM)).toMatchObject({ question: ITEM_QUESTION, answer: ANSWER });
    });

    it("a change in review with no answer leaves the published version", async () => {
      seedItem({ pending: { state: "in_review", question: `Reviewed? ${MARKER}`, answer: null } });
      const { payload } = await prepareGeneration(tx, ORG);
      expect(payload.items[0]).toMatchObject({ question: ITEM_QUESTION, answer: ANSWER });
    });

    it("an item never published is written about from its change in review", async () => {
      seedItem({
        published: null,
        pending: { state: "in_review", question: `New? ${MARKER}`, answer: "Brand new." },
      });
      const { payload } = await prepareGeneration(tx, ORG);
      expect(payload.items).toHaveLength(1);
      expect(payload.items[0]).toMatchObject({ question: `New? ${MARKER}`, answer: "Brand new." });
    });

    it("an archived item, a draft never published and one in review with no answer are not written about", async () => {
      seedItem({ archived: true });
      seedItem({ id: OTHER_ITEM, published: null, pending: { state: "draft" } });
      seedItem({
        id: THEIR_ITEM,
        published: null,
        pending: { state: "in_review", answer: null },
      });

      const { payload, asked } = await prepareGeneration(tx, ORG);

      expect(payload.items).toEqual([]);
      // With no eligible item, off base is all there is: up to its thirty.
      expect(asked).toEqual({ items: 0, item_questions: 0, off_base_questions: 30, questions: 30 });
    });

    it("carries the mark of a sensitive subject, and cuts a long answer", async () => {
      seedItem({ published: { sensitive: true, answer: "a".repeat(4000) } });
      const { payload } = await prepareGeneration(tx, ORG);
      expect(payload.items[0]).toMatchObject({ sensitive: true });
      expect(payload.items[0]!.answer).toHaveLength(1500);
    });
  });

  describe("the questions the organization has", () => {
    it("an item is told the questions that refer to it, in use or not, and wants less for the ones in use", async () => {
      const [first, second] = seedItems(2);
      seedQuestion({ expectation: "item", item_id: first!, text: `In use? ${MARKER}` });
      seedQuestion({
        expectation: "text",
        expected_text: EXPECTED,
        item_id: first!,
        text: `About it? ${MARKER}`,
      });
      seedQuestion({
        expectation: "item",
        item_id: first!,
        active: false,
        text: `Turned off? ${MARKER}`,
      });

      const { payload } = await prepareGeneration(tx, ORG);

      const byItem = new Map(payload.items.map((item) => [item.item_id, item]));
      // Two in use of the eight; the one turned off does not count, and is told all the same.
      expect(byItem.get(first!)!.want).toBe(6);
      expect([...byItem.get(first!)!.existing].sort()).toEqual(
        [`In use? ${MARKER}`, `About it? ${MARKER}`, `Turned off? ${MARKER}`].sort(),
      );
      expect(byItem.get(second!)).toMatchObject({ want: 8, existing: [] });
      // The one with no question in use goes first.
      expect(payload.items.map((item) => item.item_id)).toEqual([second, first]);
    });

    it("off base is the questions with no item that expect a handoff; one held against a text is neither", async () => {
      seedItems(10);
      seedQuestion({ text: `Do you sell cars? ${MARKER}` });
      seedQuestion({ text: `Any jobs? ${MARKER}`, active: false });
      seedQuestion({
        expectation: "text",
        expected_text: EXPECTED,
        text: `What is your motto? ${MARKER}`,
      });

      const { payload } = await prepareGeneration(tx, ORG);

      // One in use of the ten off base.
      expect(payload.off_base.want).toBe(9);
      expect([...payload.off_base.existing].sort()).toEqual(
        [`Do you sell cars? ${MARKER}`, `Any jobs? ${MARKER}`].sort(),
      );
      expect(JSON.stringify(payload)).not.toContain("motto");
    });

    it("every question in use takes room, whatever it refers to; another organization's takes none", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 20;
      seedItems(2);
      // 15 in use held against a text, about no item of the two.
      seedActive(15, { expectation: "text", expected_text: EXPECTED });
      seedActive(30, { organization_id: OTHER_ORG });

      const { asked } = await prepareGeneration(tx, ORG);

      // Room for five: all of it goes to off base, which is served first.
      expect(asked).toEqual({ items: 0, item_questions: 0, off_base_questions: 5, questions: 5 });
    });

    it("a question of an item that is not eligible is counted in the room, and its item not written about", async () => {
      seedItem({ archived: true });
      seedItem({ id: OTHER_ITEM });
      seedQuestion({ expectation: "item", item_id: ITEM });

      const { payload } = await prepareGeneration(tx, ORG);

      expect(payload.items.map((item) => item.item_id)).toEqual([OTHER_ITEM]);
    });
  });

  describe("nothing to ask for", () => {
    it("the set is full: 409 FAQ_INVALID_STATE, nothing_to_generate, and no text is read", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 12;
      seedItems(3);
      seedActive(12);

      const err = await rejection(prepareGeneration(tx, ORG));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: { action: "generate_questions", reason: "nothing_to_generate" },
      });
      expect(h.events).toEqual(["list-items", "list-refs"]);
    });

    it("every item has what it should, and off base too", async () => {
      const ids = seedItems(10);
      for (const id of ids) seedActive(4, { expectation: "item", item_id: id });
      seedActive(10);

      const err = await rejection(prepareGeneration(tx, ORG));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { reason: "nothing_to_generate" },
      });
    });

    it("an organization with no item and no question still has off base to ask for", async () => {
      const { asked } = await prepareGeneration(tx, ORG);
      expect(asked).toEqual({ items: 0, item_questions: 0, off_base_questions: 30, questions: 30 });
    });
  });

  it("is of one organization: another's items and questions are not read", async () => {
    seedItem({ id: THEIR_ITEM, organization_id: OTHER_ORG });
    seedQuestion({ organization_id: OTHER_ORG, text: `Theirs? ${MARKER}` });
    const { payload } = await prepareGeneration(tx, ORG);
    expect(JSON.stringify(payload)).not.toContain(THEIR_ITEM);
    expect(JSON.stringify(payload)).not.toContain("Theirs?");
  });

  it("writes in the organization's language", async () => {
    seedItem({ id: THEIR_ITEM, organization_id: OTHER_ORG });
    expect((await prepareGeneration(tx, OTHER_ORG)).payload.locale).toBe("en-GB");
    h.organizations.set(OTHER_ORG, null);
    expect((await prepareGeneration(tx, OTHER_ORG)).payload.locale).toBe("pt-BR");
  });

  it("opens no transaction and takes no lock of its own, and writes nothing", async () => {
    seedItems(2);
    await prepareGeneration(tx, ORG);
    expect(h.events.filter((event) => ["begin", "lock-organization"].includes(event))).toEqual([]);
    expect(h.questions.size).toBe(0);
    expect(h.audit).toEqual([]);
  });
});

describe("recordGenerationRequested", () => {
  const asked = { items: 3, item_questions: 24, off_base_questions: 26, questions: 50 };

  it("records who asked, on the organization, with the request and the counts", async () => {
    await recordGenerationRequested(tx, { id: REQUEST, organization_id: ORG }, asked, callerOf());

    expect(FAQ_EVALUATION_ENTITY).toBe("faq_evaluation");
    expect(h.audit).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_evaluation",
          entityId: ORG,
          action: "faq.evaluation_generation_requested",
          reason: null,
          before: null,
          after: { request_id: REQUEST, ...asked },
        },
        author: USER,
      },
    ]);
  });

  it("a staff member's with the reason; counts only, never a text", async () => {
    const staff: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_support" };
    await recordGenerationRequested(
      tx,
      { id: REQUEST, organization_id: ORG },
      asked,
      callerOf("admin", staff, " Example reason "),
    );
    expect(h.audit[0]).toMatchObject({ event: { reason: "Example reason" }, author: staff });
    for (const value of Object.values(h.audit[0]!.event.after ?? {})) {
      expect(typeof value === "number" || value === REQUEST).toBe(true);
    }
  });
});

// ----- The generator: applying a done result -----

describe("applyGeneratedQuestions", () => {
  const request = { id: REQUEST, organization_id: ORG };
  const question = (text: string, item_id: string | null = null) => ({ text, item_id });

  /** The generation's request, closed as done by the statement before the applying. */
  function seedDoneRequest(over: Partial<StoredRequest> = {}): void {
    h.requests.set(REQUEST, {
      id: REQUEST,
      organization_id: ORG,
      kind: "generate_questions",
      state: "done",
      result_json: { written: 0, inserted: 0, skipped: 0, dropped: 0 },
      ...over,
    });
  }

  beforeEach(() => {
    seedDoneRequest();
  });

  it("each question enters the set: generated, in use, by the system", async () => {
    seedItem();
    const result: AiGenerateQuestionsResult = {
      questions: [
        question(`Do you open early? ${MARKER}`, ITEM),
        question(`Do you sell cars? ${MARKER}`),
      ],
      dropped: 1,
    };

    const applied = await applyGeneratedQuestions(tx, request, result);

    expect(applied).toEqual({ written: 2, inserted: 2, skipped: 0, dropped: 1 });
    const rows = questionsOf();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.id).toMatch(UUID_V7);
      expect(row).toMatchObject({
        organization_id: ORG,
        origin: "generated",
        active: true,
        created_by_type: "system",
        created_by_id: null,
        expected_text: null,
        last_passed: null,
      });
    }
    // With an item: held against its answer. Without: the AI must hand over.
    expect(rows.find((row) => row.item_id === ITEM)).toMatchObject({
      text: `Do you open early? ${MARKER}`,
      text_key: `do you open early? ${MARKER.toLowerCase()}`,
      expectation: "item",
    });
    expect(rows.find((row) => row.item_id === null)).toMatchObject({
      text: `Do you sell cars? ${MARKER}`,
      expectation: "handoff",
    });
  });

  it("runs under the organization's FAQ lock, and counts the ceiling there", async () => {
    seedItem();
    await applyGeneratedQuestions(tx, request, {
      questions: [question("Do you open early?", ITEM)],
      dropped: 0,
    });
    expect(h.events).toEqual([
      "lock-organization",
      "count-active",
      "find-items:1",
      "keep-counts",
      "audit:faq.evaluation_questions_generated",
    ]);
  });

  it("the request keeps the counts and nothing else", async () => {
    seedItem();
    await applyGeneratedQuestions(tx, request, {
      questions: [question(`Do you open early? ${MARKER}`, ITEM)],
      dropped: 4,
    });
    expect(h.requests.get(REQUEST)!.result_json).toEqual({
      written: 1,
      inserted: 1,
      skipped: 0,
      dropped: 4,
    });
    expect(JSON.stringify([...h.requests.values()])).not.toContain(MARKER);
  });

  it("records the whole result once, by the system: the counts and the request, never one event per question", async () => {
    seedItem();
    await applyGeneratedQuestions(tx, request, {
      questions: [
        question(`Do you open early? ${MARKER}`, ITEM),
        question(`Do you sell cars? ${MARKER}`),
        question(`Any jobs? ${MARKER}`),
      ],
      dropped: 2,
    });

    expect(h.audit).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_evaluation",
          entityId: ORG,
          action: "faq.evaluation_questions_generated",
          reason: null,
          before: null,
          after: { request_id: REQUEST, written: 3, inserted: 3, skipped: 0, dropped: 2 },
        },
        author: { kind: "system" },
      },
    ]);
    expect(JSON.stringify(h.audit)).not.toContain(MARKER);
  });

  describe("what is skipped", () => {
    it("a text the organization already has, in use or not: the unique index decides", async () => {
      seedQuestion({ text: "Do you sell cars?" });
      seedQuestion({ text: "Any jobs?", active: false });

      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [
          question("do you sell cars?"),
          question("  ANY   JOBS? "),
          question("Do you fix bikes?"),
        ],
        dropped: 0,
      });

      expect(applied).toEqual({ written: 3, inserted: 1, skipped: 2, dropped: 0 });
      // Each was handed to the insert: nothing looked the text up first.
      expect(h.insertTried).toBe(3);
      expect(
        questionsOf()
          .map((row) => row.text)
          .sort(),
      ).toEqual(["Any jobs?", "Do you fix bikes?", "Do you sell cars?"]);
    });

    it("a text the result itself brings twice enters once", async () => {
      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("Do you sell cars?"), question("Do you sell CARS?")],
        dropped: 0,
      });
      expect(applied).toMatchObject({ inserted: 1, skipped: 1 });
    });

    it("a question for an item that is no longer the organization's", async () => {
      seedItem();
      seedItem({ id: THEIR_ITEM, organization_id: OTHER_ORG });

      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [
          question("Do you open early?", ITEM),
          question("Do you close late?", UNKNOWN_ID),
          question("Do you open on holidays?", THEIR_ITEM),
        ],
        dropped: 0,
      });

      expect(applied).toEqual({ written: 3, inserted: 1, skipped: 2, dropped: 0 });
      expect(questionsOf().map((row) => row.item_id)).toEqual([ITEM]);
      // Neither was even handed to the insert, and nothing went to the other organization.
      expect(h.insertTried).toBe(1);
      expect(questionsOf(OTHER_ORG)).toEqual([]);
    });

    it("an archived item is still the organization's: its question enters", async () => {
      seedItem({ archived: true });
      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("Do you open early?", ITEM)],
        dropped: 0,
      });
      expect(applied.inserted).toBe(1);
    });

    it("the items are looked up once, whatever the case of their ids", async () => {
      seedItem();
      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [
          question("Do you open early?", ITEM.toUpperCase()),
          question("Do you close late?", ITEM),
        ],
        dropped: 0,
      });
      expect(applied.inserted).toBe(2);
      expect(questionsOf().every((row) => row.item_id === ITEM)).toBe(true);
      expect(h.events.filter((event) => event.startsWith("find-items"))).toEqual(["find-items:1"]);
    });

    it("a text that is blank once trimmed", async () => {
      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("   "), question(" Do you sell cars? ")],
        dropped: 0,
      });
      expect(applied).toMatchObject({ inserted: 1, skipped: 1 });
      expect(questionsOf()[0]!.text).toBe("Do you sell cars?");
    });
  });

  describe("the ceiling", () => {
    it("insertion stops at the most questions in use; what is left is skipped", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 5;
      seedActive(3);

      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [
          question("First?"),
          question("Second?"),
          question("Third?"),
          question("Fourth?"),
        ],
        dropped: 0,
      });

      expect(applied).toEqual({ written: 4, inserted: 2, skipped: 2, dropped: 0 });
      expect(questionsOf().filter((row) => row.active)).toHaveLength(5);
      // In the order of the result: the first two took the room.
      expect(questionsOf().map((row) => row.text)).toEqual(
        expect.arrayContaining(["First?", "Second?"]),
      );
      expect(h.insertTried).toBe(2);
    });

    it("a question that is skipped takes no place: the ones after it fill the room", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 5;
      seedActive(3);
      seedQuestion({ text: "First?", active: false });

      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("First?"), question("Second?"), question("Third?")],
        dropped: 0,
      });

      expect(applied).toEqual({ written: 3, inserted: 2, skipped: 1, dropped: 0 });
      expect(questionsOf().filter((row) => row.active)).toHaveLength(5);
    });

    it("with the set already full nothing enters, and no item is looked up", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 3;
      seedItem();
      seedActive(3);

      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("Do you open early?", ITEM), question("Do you sell cars?")],
        dropped: 1,
      });

      expect(applied).toEqual({ written: 2, inserted: 0, skipped: 2, dropped: 1 });
      expect(h.questions.size).toBe(3);
      expect(h.insertTried).toBe(0);
      expect(h.events.some((event) => event.startsWith("find-items"))).toBe(false);
      // The counts are kept and recorded all the same.
      expect(h.requests.get(REQUEST)!.result_json).toEqual(applied);
      expect(h.audit).toHaveLength(1);
    });

    it("turned-off questions leave room", async () => {
      h.env.FAQ_EVALUATION_MAX_QUESTIONS = 3;
      seedActive(1);
      seedActive(5, { active: false });
      const applied = await applyGeneratedQuestions(tx, request, {
        questions: [question("First?"), question("Second?"), question("Third?")],
        dropped: 0,
      });
      expect(applied.inserted).toBe(2);
    });
  });

  it("a result that brings no question: the counts are kept and recorded", async () => {
    const applied = await applyGeneratedQuestions(tx, request, { questions: [], dropped: 9 });
    expect(applied).toEqual({ written: 0, inserted: 0, skipped: 0, dropped: 9 });
    expect(h.requests.get(REQUEST)!.result_json).toEqual(applied);
    expect(h.audit[0]!.event.after).toEqual({ request_id: REQUEST, ...applied });
  });

  it("a request that is not a done generation to keep the counts on is a server fault", async () => {
    seedDoneRequest({ state: "queued" });
    const err = await rejection(
      applyGeneratedQuestions(tx, request, { questions: [question("First?")], dropped: 0 }),
    );
    expect(err).toMatchObject({ code: "INTERNAL", httpStatus: 500 });
    expect(h.audit).toEqual([]);
  });

  it("an unexpected error is thrown, for the caller's transaction to be undone", async () => {
    for (const name of [
      "lockFaqOrganization",
      "countActiveFaqEvaluationQuestions",
      "insertFaqEvaluationQuestion",
      "keepFaqGenerationCounts",
      "writeAuditEvent",
    ]) {
      h.failing = name;
      await expect(
        applyGeneratedQuestions(tx, request, { questions: [question(`${name}?`)], dropped: 0 }),
        name,
      ).rejects.toThrow("the database is not there");
    }
  });
});
