/**
 * Unit — the FAQ's pure rules (src/modules/faq/policy.ts): the status the
 * screen shows for an item, its head version, the normalized question, and
 * what each action does to an item in each state, or the refusal. No
 * database.
 */
import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_AI_REQUEST_KINDS,
  KNOWLEDGE_INDEX_ERROR_CODES,
  KNOWLEDGE_LLM_ERROR_CODES,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_TRIAGE_DISCARD_REASONS,
  KNOWLEDGE_VALIDATE_VERDICTS,
} from "@/integration/knowledge-messages.schema.js";
import {
  FAQ_AI_ASKED_KINDS,
  FAQ_AI_ERRORS,
  FAQ_AI_KINDS,
  FAQ_AI_LOCALE_FALLBACK,
  FAQ_AI_STATES,
  FAQ_INDEX_ERRORS,
  FAQ_INDEX_STATES,
  FAQ_LIST_SORTS,
  FAQ_MINIMUM,
  FAQ_TRIAGE_DISCARD_REASONS,
  FAQ_UNANSWERED_STATUSES,
  FAQ_VALIDATION_STATES,
  cutText,
  faqAiLocale,
  faqAuthorRef,
  headVersionId,
  itemStatus,
  normalizeQuestion,
  planAction,
  type FaqAction,
  type FaqItemState,
  type FaqPlan,
} from "@/modules/faq/policy.js";
import { FaqItemIndexSchema } from "@/modules/faq/schemas.js";

const ITEM = "01890a5d-ac96-774b-bcce-b302099aa000";
const V1 = "01890a5d-ac96-774b-bcce-b302099aa001";
const V2 = "01890a5d-ac96-774b-bcce-b302099aa002";
const V3 = "01890a5d-ac96-774b-bcce-b302099aa003";
const ANSWER = "We open at nine.";

const DRAFT_ONLY: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: null,
  pending: { id: V1, state: "draft", answer: ANSWER },
  latest: { id: V1 },
  revision: 2,
};
const REVIEW_ONLY: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: null,
  pending: { id: V1, state: "in_review", answer: ANSWER },
  latest: { id: V1 },
  revision: 3,
};
const PUBLISHED: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: null,
  latest: { id: V1 },
  revision: 5,
};
const PUBLISHED_DRAFT: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: { id: V2, state: "draft", answer: ANSWER },
  latest: { id: V2 },
  revision: 6,
};
const PUBLISHED_REVIEW: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: { id: V2, state: "in_review", answer: ANSWER },
  latest: { id: V2 },
  revision: 7,
};
const ARCHIVED: FaqItemState = {
  itemId: ITEM,
  archived: true,
  published: null,
  pending: null,
  latest: { id: V3 },
  revision: 9,
};

const STATES: Record<string, FaqItemState> = {
  DRAFT_ONLY,
  REVIEW_ONLY,
  PUBLISHED,
  PUBLISHED_DRAFT,
  PUBLISHED_REVIEW,
  ARCHIVED,
};

const ACTIONS: readonly FaqAction[] = [
  "save",
  "submit",
  "return_to_draft",
  "discard_change",
  "publish",
  "archive",
  "unarchive",
];

/** The error code `fn` throws, or undefined when it does not throw. */
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    expect((err as { name?: string }).name).toBe("AppError");
    return (err as { code?: string }).code;
  }
  return undefined;
}

describe("itemStatus", () => {
  it("no published version, a pending draft: draft", () => {
    expect(itemStatus(DRAFT_ONLY)).toEqual({
      status: "draft",
      has_pending_change: false,
      pending_state: "draft",
    });
  });

  it("no published version, a pending version in review: in_review", () => {
    expect(itemStatus(REVIEW_ONLY)).toEqual({
      status: "in_review",
      has_pending_change: false,
      pending_state: "in_review",
    });
  });

  it("a published version and no pending one: published", () => {
    expect(itemStatus(PUBLISHED)).toEqual({
      status: "published",
      has_pending_change: false,
      pending_state: null,
    });
  });

  it("a published version and a pending draft or one in review: published, with the change", () => {
    expect(itemStatus(PUBLISHED_DRAFT)).toEqual({
      status: "published",
      has_pending_change: true,
      pending_state: "draft",
    });
    expect(itemStatus(PUBLISHED_REVIEW)).toEqual({
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
    });
  });

  it("archived, whatever the versions say: archived", () => {
    expect(itemStatus(ARCHIVED)).toEqual({
      status: "archived",
      has_pending_change: false,
      pending_state: null,
    });
    // Even with versions that an archived item should not have.
    expect(itemStatus({ ...PUBLISHED_REVIEW, archived: true })).toEqual({
      status: "archived",
      has_pending_change: false,
      pending_state: null,
    });
  });
});

describe("headVersionId", () => {
  it("is the pending version when there is one", () => {
    expect(headVersionId(DRAFT_ONLY)).toBe(V1);
    expect(headVersionId(PUBLISHED_DRAFT)).toBe(V2);
    expect(headVersionId(PUBLISHED_REVIEW)).toBe(V2);
  });

  it("is the published version without a pending one", () => {
    expect(headVersionId(PUBLISHED)).toBe(V1);
  });

  it("is the latest version without either", () => {
    expect(headVersionId(ARCHIVED)).toBe(V3);
  });
});

describe("normalizeQuestion", () => {
  it("trims, collapses inner whitespace and lower-cases", () => {
    expect(normalizeQuestion("  What Are   your HOURS?  ")).toBe("what are your hours?");
  });

  it("treats tabs and newlines as whitespace", () => {
    expect(normalizeQuestion("\tWhat\nare\r\n your\t\thours?\n")).toBe("what are your hours?");
  });

  it("leaves an already normal question as it is", () => {
    expect(normalizeQuestion("what are your opening hours?")).toBe("what are your opening hours?");
  });

  it("gives an empty key for blank text", () => {
    expect(normalizeQuestion(" \t\n ")).toBe("");
  });

  it("lower-cases letters outside ASCII", () => {
    expect(normalizeQuestion("QUAL É O HORÁRIO?")).toBe("qual é o horário?");
  });
});

/**
 * What each action does in each state: a plan, or the error code. The base
 * version is the item's head, so no conflict is involved.
 */
const EXPECTED: Record<string, Record<FaqAction, FaqPlan | string>> = {
  DRAFT_ONLY: {
    save: { kind: "update_draft", versionId: V1 },
    submit: { kind: "set_pending_state", versionId: V1, to: "in_review" },
    return_to_draft: "FAQ_INVALID_STATE",
    discard_change: { kind: "discard_pending", versionId: V1, archiveItem: true },
    publish: { kind: "publish", versionId: V1, supersede: null },
    archive: { kind: "archive", supersede: null, discard: V1 },
    unarchive: "FAQ_INVALID_STATE",
  },
  REVIEW_ONLY: {
    save: "FAQ_INVALID_STATE",
    submit: "FAQ_INVALID_STATE",
    return_to_draft: { kind: "set_pending_state", versionId: V1, to: "draft" },
    discard_change: { kind: "discard_pending", versionId: V1, archiveItem: true },
    publish: { kind: "publish", versionId: V1, supersede: null },
    archive: { kind: "archive", supersede: null, discard: V1 },
    unarchive: "FAQ_INVALID_STATE",
  },
  PUBLISHED: {
    save: { kind: "create_pending_from_published", fromVersionId: V1 },
    submit: "FAQ_INVALID_STATE",
    return_to_draft: "FAQ_INVALID_STATE",
    discard_change: "FAQ_INVALID_STATE",
    publish: "FAQ_INVALID_STATE",
    archive: { kind: "archive", supersede: V1, discard: null },
    unarchive: "FAQ_INVALID_STATE",
  },
  PUBLISHED_DRAFT: {
    save: { kind: "update_draft", versionId: V2 },
    submit: { kind: "set_pending_state", versionId: V2, to: "in_review" },
    return_to_draft: "FAQ_INVALID_STATE",
    discard_change: { kind: "discard_pending", versionId: V2, archiveItem: false },
    publish: { kind: "publish", versionId: V2, supersede: V1 },
    archive: { kind: "archive", supersede: V1, discard: V2 },
    unarchive: "FAQ_INVALID_STATE",
  },
  PUBLISHED_REVIEW: {
    save: "FAQ_INVALID_STATE",
    submit: "FAQ_INVALID_STATE",
    return_to_draft: { kind: "set_pending_state", versionId: V2, to: "draft" },
    discard_change: { kind: "discard_pending", versionId: V2, archiveItem: false },
    publish: { kind: "publish", versionId: V2, supersede: V1 },
    archive: { kind: "archive", supersede: V1, discard: V2 },
    unarchive: "FAQ_INVALID_STATE",
  },
  ARCHIVED: {
    save: "FAQ_INVALID_STATE",
    submit: "FAQ_INVALID_STATE",
    return_to_draft: "FAQ_INVALID_STATE",
    discard_change: "FAQ_INVALID_STATE",
    publish: "FAQ_INVALID_STATE",
    archive: "FAQ_INVALID_STATE",
    unarchive: { kind: "unarchive" },
  },
};

describe("planAction", () => {
  for (const [name, state] of Object.entries(STATES)) {
    for (const action of ACTIONS) {
      const expected = EXPECTED[name]![action];
      if (typeof expected === "string") {
        it(`${name}: ${action} is refused with ${expected}`, () => {
          expect(codeOf(() => planAction(state, action, state.revision))).toBe(expected);
        });
      } else {
        it(`${name}: ${action} plans ${expected.kind}`, () => {
          expect(planAction(state, action, state.revision)).toEqual(expected);
        });
      }
    }
  }

  describe("the version conflict comes first, for every action in every state", () => {
    for (const [name, state] of Object.entries(STATES)) {
      for (const action of ACTIONS) {
        it(`${name}: ${action} with a stale revision`, () => {
          expect(codeOf(() => planAction(state, action, state.revision - 1))).toBe(
            "FAQ_VERSION_CONFLICT",
          );
        });
      }
    }
  });

  it("a revision behind or ahead of the item's is a conflict that names the current revision", () => {
    for (const base of [1, 5, 8, 100]) {
      try {
        planAction(PUBLISHED_REVIEW, "publish", base);
        expect.unreachable("a stale revision must be refused");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("FAQ_VERSION_CONFLICT");
        expect((err as { details?: unknown }).details).toEqual({
          item_id: ITEM,
          current_revision: 7,
        });
      }
    }
  });

  it("a draft edited in place keeps its version id; only the revision tells the writes apart", () => {
    // The same head, one write later: the base read before that write is stale.
    const later: FaqItemState = { ...DRAFT_ONLY, revision: DRAFT_ONLY.revision + 1 };
    expect(headVersionId(later)).toBe(headVersionId(DRAFT_ONLY));
    expect(codeOf(() => planAction(later, "save", DRAFT_ONLY.revision))).toBe(
      "FAQ_VERSION_CONFLICT",
    );
    expect(planAction(later, "save", later.revision)).toEqual({
      kind: "update_draft",
      versionId: V1,
    });
  });

  it("publishing a pending version without an answer is FAQ_ANSWER_REQUIRED", () => {
    const noAnswerDraft: FaqItemState = {
      ...DRAFT_ONLY,
      pending: { id: V1, state: "draft", answer: null },
    };
    const noAnswerReview: FaqItemState = {
      ...PUBLISHED_REVIEW,
      pending: { id: V2, state: "in_review", answer: null },
    };
    expect(codeOf(() => planAction(noAnswerDraft, "publish", noAnswerDraft.revision))).toBe(
      "FAQ_ANSWER_REQUIRED",
    );
    expect(codeOf(() => planAction(noAnswerReview, "publish", noAnswerReview.revision))).toBe(
      "FAQ_ANSWER_REQUIRED",
    );
  });

  it("a pending version without an answer can still be saved, submitted and discarded", () => {
    const noAnswer: FaqItemState = {
      ...DRAFT_ONLY,
      pending: { id: V1, state: "draft", answer: null },
    };
    expect(planAction(noAnswer, "save", noAnswer.revision).kind).toBe("update_draft");
    expect(planAction(noAnswer, "submit", noAnswer.revision).kind).toBe("set_pending_state");
    expect(planAction(noAnswer, "discard_change", noAnswer.revision).kind).toBe("discard_pending");
  });

  it("the refusal names the item, the action and the status", () => {
    try {
      planAction(PUBLISHED_REVIEW, "save", PUBLISHED_REVIEW.revision);
      expect.unreachable("save in review must be refused");
    } catch (err) {
      expect((err as { details?: unknown }).details).toEqual({
        item_id: ITEM,
        action: "save",
        status: "published",
      });
    }
  });
});

describe("FAQ_MINIMUM", () => {
  it("reading, importing and the editing actions need an operator; publishing, archiving, resyncing and managing the evaluation, the auditor and the starter sets an admin", () => {
    expect(FAQ_MINIMUM).toEqual({
      read: "operator",
      create: "operator",
      import: "operator",
      save: "operator",
      submit: "operator",
      return_to_draft: "operator",
      discard_change: "operator",
      publish: "admin",
      archive: "admin",
      unarchive: "admin",
      resync: "admin",
      suggest_answer: "operator",
      validate: "operator",
      manage_evaluation: "admin",
      manage_audit: "admin",
      manage_starter: "admin",
    });
  });

  it("seeing and applying the starter sets need what publishing needs", () => {
    expect(FAQ_MINIMUM.manage_starter).toBe(FAQ_MINIMUM.publish);
  });

  it("managing the evaluation needs what publishing needs; reading its questions, what reading needs", () => {
    expect(FAQ_MINIMUM.manage_evaluation).toBe(FAQ_MINIMUM.publish);
    expect(FAQ_MINIMUM.read).toBe("operator");
  });

  it("asking for a report of the auditor and setting a finding aside need what publishing needs", () => {
    expect(FAQ_MINIMUM.manage_audit).toBe(FAQ_MINIMUM.publish);
    expect(FAQ_MINIMUM.manage_audit).toBe(FAQ_MINIMUM.manage_evaluation);
  });

  it("asking for a suggestion or a validation needs what editing needs", () => {
    expect(FAQ_MINIMUM.suggest_answer).toBe(FAQ_MINIMUM.save);
    expect(FAQ_MINIMUM.validate).toBe(FAQ_MINIMUM.save);
  });

  it("cannot be changed at run time", () => {
    expect(Object.isFrozen(FAQ_MINIMUM)).toBe(true);
  });

  it("has no role for the triage: no person asks for one", () => {
    expect(Object.keys(FAQ_MINIMUM)).not.toContain("triage");
  });

  it("has no role of its own for a generation: it is part of managing the evaluation", () => {
    expect(Object.keys(FAQ_MINIMUM)).not.toContain("generate_questions");
    // The two a person asks for while editing an item each have their own.
    const minimums: Record<string, string> = FAQ_MINIMUM;
    expect(FAQ_AI_ASKED_KINDS.filter((kind) => minimums[kind] !== undefined)).toEqual([
      "suggest_answer",
      "validate",
    ]);
  });
});

describe("the states of an item in the search copy", () => {
  it("are the four the table accepts, and the six reasons a request can fail for", () => {
    expect(FAQ_INDEX_STATES).toEqual(["not_indexed", "pending", "indexed", "failed"]);
    expect(FAQ_INDEX_ERRORS).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "timeout",
      "superseded",
    ]);
    // The harness's own reasons for an index request are all among them.
    for (const code of KNOWLEDGE_INDEX_ERROR_CODES) expect(FAQ_INDEX_ERRORS).toContain(code);
    // The two of a model call are not: no index request calls a model.
    for (const code of KNOWLEDGE_LLM_ERROR_CODES) expect(FAQ_INDEX_ERRORS).not.toContain(code);
  });

  it("are the ones an item's answer can show", () => {
    expect([...FaqItemIndexSchema.shape.state.options].sort()).toEqual(
      [...FAQ_INDEX_STATES].sort(),
    );
    expect([...FaqItemIndexSchema.shape.error.unwrap().options].sort()).toEqual(
      [...FAQ_INDEX_ERRORS].sort(),
    );
  });
});

describe("the requests that call a model", () => {
  it("are of the seven kinds of the contract that call a model, none left aside", () => {
    expect(FAQ_AI_KINDS).toEqual([
      "suggest_answer",
      "validate",
      "triage",
      "audit_chat",
      "generate_questions",
      "evaluation",
      "audit",
    ]);
    // By the same names as on the queue, and in the same order, but for a
    // round: the contract calls it `ai.evaluate`.
    expect(
      FAQ_AI_KINDS.map((kind) => (kind === "evaluation" ? "ai.evaluate" : `ai.${kind}`)),
    ).toEqual([...KNOWLEDGE_AI_REQUEST_KINDS]);
  });

  it("a person asks for three of them and reads them as requests; a triage, a message to the auditor, a round and a report are not read that way", () => {
    expect(FAQ_AI_ASKED_KINDS).toEqual(["suggest_answer", "validate", "generate_questions"]);
    for (const kind of FAQ_AI_ASKED_KINDS) expect(FAQ_AI_KINDS).toContain(kind);
    // A triage is opened by the system; a message to the auditor, a round
    // and a report of the auditor are read through their own routes.
    expect(
      FAQ_AI_KINDS.filter((kind) => !FAQ_AI_ASKED_KINDS.some((asked) => asked === kind)),
    ).toEqual(["triage", "audit_chat", "evaluation", "audit"]);
  });

  it("carry a text the contract takes only up to a length cut to it, never in the middle of a character", () => {
    expect(cutText("abc", 3)).toBe("abc");
    expect(cutText("abcd", 3)).toBe("abc");
    expect(cutText("", 3)).toBe("");
    // A character that takes two units is left out whole, not cut in half.
    expect(cutText(`ab\u{1F600}tail`, 3)).toBe("ab");
    expect(cutText(`ab\u{1F600}tail`, 4)).toBe(`ab\u{1F600}`);
  });

  it("are written in the organization's language, or in pt-BR without a usable one", () => {
    expect(FAQ_AI_LOCALE_FALLBACK).toBe("pt-BR");
    for (const locale of [null, "", "   ", "x", "l".repeat(36)]) {
      expect(faqAiLocale(locale), String(locale)).toBe("pt-BR");
    }
    expect(faqAiLocale("en-GB")).toBe("en-GB");
    expect(faqAiLocale(" en ")).toBe("en");
    expect(faqAiLocale("l".repeat(35))).toHaveLength(35);
  });

  it("are queued, done or failed: nothing says when one starts", () => {
    expect(FAQ_AI_STATES).toEqual(["queued", "done", "failed"]);
  });

  it("fail with one of the harness's codes, or one of the backend's two", () => {
    expect(FAQ_AI_ERRORS).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES, "timeout", "not_queued"]);
    expect(new Set(FAQ_AI_ERRORS).size).toBe(FAQ_AI_ERRORS.length);
  });

  it("a validation concludes what the contract's verdict says", () => {
    expect(FAQ_VALIDATION_STATES).toEqual([...KNOWLEDGE_VALIDATE_VERDICTS]);
  });
});

describe("the searches that found nothing", () => {
  it("wait, match a candidate, become one, are discarded, or expire", () => {
    expect(FAQ_UNANSWERED_STATUSES).toEqual([
      "waiting",
      "matched",
      "created",
      "discarded",
      "expired",
    ]);
  });

  it("are discarded for one of the harness's reasons, or one of the backend's four", () => {
    expect(FAQ_TRIAGE_DISCARD_REASONS).toEqual([
      ...KNOWLEDGE_TRIAGE_DISCARD_REASONS,
      "invalid_match",
      "invalid_question",
      "already_exists",
      "item_limit",
    ]);
    expect(new Set(FAQ_TRIAGE_DISCARD_REASONS).size).toBe(FAQ_TRIAGE_DISCARD_REASONS.length);
  });
});

describe("the order of the list", () => {
  it("is by the last change, or by how much an item was asked", () => {
    expect(FAQ_LIST_SORTS).toEqual(["updated", "asked"]);
  });
});

describe("faqAuthorRef", () => {
  const ID = "01890a5d-ac96-774b-bcce-b302099aa0aa";
  const PARTNER = "01890a5d-ac96-774b-bcce-b302099aa0bb";

  it("stores each author with its kind and its own id", () => {
    expect(faqAuthorRef({ kind: "user", userId: ID })).toEqual({ type: "user", id: ID });
    expect(faqAuthorRef({ kind: "user", userId: null })).toEqual({ type: "user", id: null });
    expect(
      faqAuthorRef({ kind: "partner", partnerId: PARTNER, credentialPrefix: "exampleprefix" }),
    ).toEqual({ type: "partner", id: PARTNER });
    expect(faqAuthorRef({ kind: "partner_person", partnerId: PARTNER, personId: ID })).toEqual({
      type: "partner_person",
      id: ID,
    });
    expect(faqAuthorRef({ kind: "staff", staffId: ID, role: "bevox_support" })).toEqual({
      type: "staff",
      id: ID,
    });
    expect(faqAuthorRef({ kind: "system" })).toEqual({ type: "system", id: null });
  });

  it("the command line is stored as system: the tables have no kind for it", () => {
    expect(faqAuthorRef({ kind: "cli" })).toEqual({ type: "system", id: null });
  });
});
