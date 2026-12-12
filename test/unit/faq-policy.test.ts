/**
 * Unit — the FAQ's pure rules (src/modules/faq/policy.ts): the status the
 * screen shows for an item, its head version, the normalized question, and
 * what each action does to an item in each state, or the refusal. No
 * database.
 */
import { describe, expect, it } from "vitest";

import {
  FAQ_MINIMUM,
  faqAuthorRef,
  headVersionId,
  itemStatus,
  normalizeQuestion,
  planAction,
  type FaqAction,
  type FaqItemState,
  type FaqPlan,
} from "@/modules/faq/policy.js";

const ITEM = "01890a5d-ac96-774b-bcce-b302099aa000";
const V1 = "01890a5d-ac96-774b-bcce-b302099aa001";
const V2 = "01890a5d-ac96-774b-bcce-b302099aa002";
const V3 = "01890a5d-ac96-774b-bcce-b302099aa003";
const OTHER = "01890a5d-ac96-774b-bcce-b302099aa0ff";
const ANSWER = "We open at nine.";

const DRAFT_ONLY: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: null,
  pending: { id: V1, state: "draft", answer: ANSWER },
  latest: { id: V1 },
};
const REVIEW_ONLY: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: null,
  pending: { id: V1, state: "in_review", answer: ANSWER },
  latest: { id: V1 },
};
const PUBLISHED: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: null,
  latest: { id: V1 },
};
const PUBLISHED_DRAFT: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: { id: V2, state: "draft", answer: ANSWER },
  latest: { id: V2 },
};
const PUBLISHED_REVIEW: FaqItemState = {
  itemId: ITEM,
  archived: false,
  published: { id: V1 },
  pending: { id: V2, state: "in_review", answer: ANSWER },
  latest: { id: V2 },
};
const ARCHIVED: FaqItemState = {
  itemId: ITEM,
  archived: true,
  published: null,
  pending: null,
  latest: { id: V3 },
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
          expect(codeOf(() => planAction(state, action, headVersionId(state)))).toBe(expected);
        });
      } else {
        it(`${name}: ${action} plans ${expected.kind}`, () => {
          expect(planAction(state, action, headVersionId(state))).toEqual(expected);
        });
      }
    }
  }

  describe("the version conflict comes first, for every action in every state", () => {
    for (const [name, state] of Object.entries(STATES)) {
      for (const action of ACTIONS) {
        it(`${name}: ${action} with a stale base`, () => {
          expect(codeOf(() => planAction(state, action, OTHER))).toBe("FAQ_VERSION_CONFLICT");
        });
      }
    }
  });

  it("a base that is a version of the item but not its head is a conflict", () => {
    // V1 is the published version; the head is the pending V2.
    expect(codeOf(() => planAction(PUBLISHED_DRAFT, "save", V1))).toBe("FAQ_VERSION_CONFLICT");
    expect(codeOf(() => planAction(PUBLISHED_REVIEW, "publish", V1))).toBe("FAQ_VERSION_CONFLICT");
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
    expect(codeOf(() => planAction(noAnswerDraft, "publish", V1))).toBe("FAQ_ANSWER_REQUIRED");
    expect(codeOf(() => planAction(noAnswerReview, "publish", V2))).toBe("FAQ_ANSWER_REQUIRED");
  });

  it("a pending version without an answer can still be saved, submitted and discarded", () => {
    const noAnswer: FaqItemState = {
      ...DRAFT_ONLY,
      pending: { id: V1, state: "draft", answer: null },
    };
    expect(planAction(noAnswer, "save", V1).kind).toBe("update_draft");
    expect(planAction(noAnswer, "submit", V1).kind).toBe("set_pending_state");
    expect(planAction(noAnswer, "discard_change", V1).kind).toBe("discard_pending");
  });

  it("the refusal names the item, the action and the status", () => {
    try {
      planAction(PUBLISHED_REVIEW, "save", V2);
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
  it("reading and the editing actions need an operator; publishing and archiving an admin", () => {
    expect(FAQ_MINIMUM).toEqual({
      read: "operator",
      create: "operator",
      save: "operator",
      submit: "operator",
      return_to_draft: "operator",
      discard_change: "operator",
      publish: "admin",
      archive: "admin",
      unarchive: "admin",
    });
  });

  it("cannot be changed at run time", () => {
    expect(Object.isFrozen(FAQ_MINIMUM)).toBe(true);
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
