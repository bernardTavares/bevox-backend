/**
 * Unit — the rules of the auditor of an organization's FAQ that need no
 * database (src/modules/faq/audit-policy.ts):
 *
 *  - which text of an item a report is about, in every state of an item;
 *  - what a report is asked with: the two lists, the cut of the items in
 *    review and its count, and the two reasons there is no report;
 *  - the identity of a finding, which does not depend on the order of its
 *    items, on its severity, on its explanation or on its fix;
 *  - when a finding is stale;
 *  - what becomes of the findings of a result: stale, known or written, and
 *    the fix of a written one as its row stores it.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  aiAuditPayloadSchema,
  KNOWLEDGE_AUDIT_CHAT_ROLES,
  KNOWLEDGE_AUDIT_FINDING_TYPES,
  KNOWLEDGE_AUDIT_FIX_KINDS,
  KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
  KNOWLEDGE_AUDIT_SEVERITIES,
  type AiAuditFinding,
  type AiAuditInReviewItem,
  type AiAuditItemRef,
} from "@/integration/knowledge-messages.schema.js";
import {
  auditedVersion,
  auditFindingIdentity,
  auditFindingItemIds,
  auditFindingStale,
  auditFixWrite,
  auditItemsKey,
  FAQ_AUDIT_FINDING_ORIGINS,
  FAQ_AUDIT_FINDING_STATES,
  FAQ_AUDIT_FINDING_TYPES,
  FAQ_AUDIT_FIX_KINDS,
  FAQ_AUDIT_MESSAGE_ROLES,
  FAQ_AUDIT_PROPOSAL_OUTCOMES,
  FAQ_AUDIT_SEVERITIES,
  planAuditReport,
  sortAuditFindings,
  type FaqAuditedItem,
} from "@/modules/faq/audit-policy.js";
import { FAQ_AI_LOCALE_FALLBACK, itemStatus, type FaqItemState } from "@/modules/faq/policy.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a0${String(n).padStart(5, "0")}`;
const ITEM_A = id(1);
const ITEM_B = id(2);
const ITEM_C = id(3);
const VA = id(11);
const VB = id(12);
const VC = id(13);
const VA2 = id(21);

const ref = (itemId: string, versionId: string): AiAuditItemRef => ({
  item_id: itemId,
  version_id: versionId,
});

function finding(over: Partial<AiAuditFinding> = {}): AiAuditFinding {
  return {
    type: "contradiction",
    severity: "high",
    items: [ref(ITEM_A, VA), ref(ITEM_B, VB)],
    explanation: "The two items give different opening hours.",
    fix: null,
    ...over,
  };
}

describe("the names of the auditor", () => {
  it("are the contract's types, severities and kinds of fix, the most severe first", () => {
    expect(FAQ_AUDIT_FINDING_TYPES).toEqual([...KNOWLEDGE_AUDIT_FINDING_TYPES]);
    expect(FAQ_AUDIT_FINDING_TYPES).toEqual(["contradiction", "overlap", "ambiguity"]);
    expect(FAQ_AUDIT_SEVERITIES).toEqual([...KNOWLEDGE_AUDIT_SEVERITIES]);
    expect(FAQ_AUDIT_SEVERITIES).toEqual(["high", "medium", "low"]);
    expect(FAQ_AUDIT_FIX_KINDS).toEqual([...KNOWLEDGE_AUDIT_FIX_KINDS]);
  });

  it("and the four states and two origins the table accepts", () => {
    expect(FAQ_AUDIT_FINDING_STATES).toEqual(["open", "ignored", "applied", "outdated"]);
    expect(FAQ_AUDIT_FINDING_ORIGINS).toEqual(["report", "chat"]);
  });

  it("and, of the conversation, the two roles of the contract and what becomes of a proposal", () => {
    expect(FAQ_AUDIT_MESSAGE_ROLES).toEqual([...KNOWLEDGE_AUDIT_CHAT_ROLES]);
    expect(FAQ_AUDIT_MESSAGE_ROLES).toEqual(["user", "assistant"]);
    // Written or already open: a finding stands for it. Stale or with an id
    // that is not the organization's: dropped.
    expect(FAQ_AUDIT_PROPOSAL_OUTCOMES).toEqual(["written", "known", "stale", "unknown_item"]);
  });
});

describe("auditedVersion", () => {
  const published = { id: VA };
  const draft = { id: VA2, state: "draft" } as const;
  const inReview = { id: VA2, state: "in_review" } as const;

  const cases: Array<[string, FaqAuditedItem, ReturnType<typeof auditedVersion>]> = [
    ["a draft never published", { archived: false, published: null, pending: draft }, null],
    [
      "in review, never published",
      { archived: false, published: null, pending: inReview },
      { id: VA2, state: "in_review" },
    ],
    [
      "published, no pending change",
      { archived: false, published, pending: null },
      { id: VA, state: "published" },
    ],
    [
      "published, with a draft change",
      { archived: false, published, pending: draft },
      { id: VA, state: "published" },
    ],
    [
      "published, with a change in review",
      { archived: false, published, pending: inReview },
      { id: VA, state: "published" },
    ],
    ["archived, once published", { archived: true, published: null, pending: null }, null],
    ["archived, with what it had", { archived: true, published, pending: inReview }, null],
    ["with neither version", { archived: false, published: null, pending: null }, null],
  ];

  for (const [name, item, expected] of cases) {
    it(`${name}: ${expected === null ? "not audited" : `its ${expected.state} version`}`, () => {
      expect(auditedVersion(item)).toEqual(expected);
    });
  }

  it("says it from what the module reads of an item", () => {
    const state: FaqItemState = {
      itemId: ITEM_A,
      archived: false,
      published: { id: VA },
      pending: { id: VA2, state: "in_review", answer: "We open at nine." },
      latest: { id: VA2 },
      revision: 4,
    };
    expect(auditedVersion(state)).toEqual({ id: VA, state: "published" });
    expect(auditedVersion({ ...state, published: null })?.id).toBe(VA2);
  });

  it("an item is audited exactly when the list shows it published or in review", () => {
    for (const [name, item] of cases) {
      const status = itemStatus({
        archived: item.archived,
        published: item.published,
        pending: item.pending,
      }).status;
      const audited = auditedVersion(item);
      expect(audited !== null, name).toBe(status === "published" || status === "in_review");
      if (audited !== null) expect(audited.state, name).toBe(status);
    }
  });
});

describe("planAuditReport", () => {
  const inReview = (itemId: string, versionId: string): AiAuditInReviewItem => ({
    item_id: itemId,
    version_id: versionId,
    question: "Do you take cards?",
    answer: null,
    keywords: ["cards"],
    category: null,
    sensitive: false,
  });

  it("carries every published item at its version and the items in review with their text", () => {
    const plan = planAuditReport({
      locale: "en-GB",
      published: [ref(ITEM_A, VA), ref(ITEM_B, VB)],
      inReview: [inReview(ITEM_C, VC)],
      inReviewTotal: 1,
    });

    expect(plan).toEqual({
      ready: true,
      payload: {
        locale: "en-GB",
        published: [ref(ITEM_A, VA), ref(ITEM_B, VB)],
        in_review: [inReview(ITEM_C, VC)],
      },
      publishedCount: 2,
      inReviewCount: 1,
      inReviewLeftOut: 0,
    });
    if (!plan.ready) throw new Error("expected a plan");
    expect(aiAuditPayloadSchema.safeParse(plan.payload).success).toBe(true);
  });

  it("writes in the organization's language, or in the fallback without a usable one", () => {
    const plan = planAuditReport({
      locale: null,
      published: [ref(ITEM_A, VA), ref(ITEM_B, VB)],
      inReview: [],
      inReviewTotal: 0,
    });
    expect(plan.ready && plan.payload.locale).toBe(FAQ_AI_LOCALE_FALLBACK);
  });

  it("copies what it is given: the payload does not share its lists", () => {
    const given = inReview(ITEM_C, VC);
    const plan = planAuditReport({
      locale: "pt-BR",
      published: [ref(ITEM_A, VA)],
      inReview: [given],
      inReviewTotal: 1,
    });
    if (!plan.ready) throw new Error("expected a plan");
    expect(plan.payload.in_review[0]).not.toBe(given);
    expect(plan.payload.in_review[0]!.keywords).not.toBe(given.keywords);
  });

  it("cuts the items in review to what one request carries, in the order given, and counts the rest", () => {
    const many = Array.from({ length: KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS + 5 }, (_, n) =>
      inReview(id(1000 + n), id(3000 + n)),
    );
    const plan = planAuditReport({
      locale: "pt-BR",
      published: [],
      inReview: many,
      inReviewTotal: many.length + 7,
    });
    if (!plan.ready) throw new Error("expected a plan");
    expect(plan.payload.in_review).toHaveLength(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS);
    expect(plan.payload.in_review.map((entry) => entry.item_id)).toEqual(
      many.slice(0, KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS).map((entry) => entry.item_id),
    );
    expect(plan.inReviewCount).toBe(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS);
    // The ones the organization has in all, less the ones sent.
    expect(plan.inReviewLeftOut).toBe(12);
    expect(aiAuditPayloadSchema.safeParse(plan.payload).success).toBe(true);
  });

  it("a total below the ones given does not make the count negative", () => {
    const plan = planAuditReport({
      locale: "pt-BR",
      published: [ref(ITEM_A, VA)],
      inReview: [inReview(ITEM_C, VC)],
      inReviewTotal: 0,
    });
    expect(plan.ready && plan.inReviewLeftOut).toBe(0);
  });

  it("with fewer than two items in all there is nothing to compare", () => {
    for (const [published, review] of [
      [[], []],
      [[ref(ITEM_A, VA)], []],
      [[], [inReview(ITEM_C, VC)]],
    ] as const) {
      expect(
        planAuditReport({
          locale: "pt-BR",
          published,
          inReview: review,
          inReviewTotal: review.length,
        }),
      ).toEqual({ ready: false, reason: "nothing_to_compare" });
    }
    // One of each is two.
    expect(
      planAuditReport({
        locale: "pt-BR",
        published: [ref(ITEM_A, VA)],
        inReview: [inReview(ITEM_C, VC)],
        inReviewTotal: 1,
      }).ready,
    ).toBe(true);
  });

  it("with more published items than one request carries there is no report: none is left out unsaid", () => {
    const atLimit = Array.from({ length: KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS }, (_, n) =>
      ref(id(10_000 + n), id(40_000 + n)),
    );
    const fits = planAuditReport({
      locale: "pt-BR",
      published: atLimit,
      inReview: [],
      inReviewTotal: 0,
    });
    expect(fits.ready).toBe(true);

    expect(
      planAuditReport({
        locale: "pt-BR",
        published: [...atLimit, ref(id(90_000), id(90_001))],
        inReview: [],
        inReviewTotal: 0,
      }),
    ).toEqual({
      ready: false,
      reason: "too_many_items",
      limit: KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
    });
  });
});

describe("the identity of a finding", () => {
  it("is its type and the set of its pairs of item and version, whatever their order", () => {
    const forward = [ref(ITEM_A, VA), ref(ITEM_B, VB), ref(ITEM_C, VC)];
    const backward = [ref(ITEM_C, VC), ref(ITEM_B, VB), ref(ITEM_A, VA)];
    const mixed = [ref(ITEM_B, VB), ref(ITEM_A, VA), ref(ITEM_C, VC)];

    expect(auditItemsKey(forward)).toBe(`${ITEM_A}:${VA},${ITEM_B}:${VB},${ITEM_C}:${VC}`);
    expect(auditItemsKey(backward)).toBe(auditItemsKey(forward));
    expect(auditItemsKey(mixed)).toBe(auditItemsKey(forward));
    expect(auditFindingIdentity("overlap", auditItemsKey(backward))).toBe(
      auditFindingIdentity("overlap", auditItemsKey(forward)),
    );
  });

  it("does not depend on the case the ids were written in", () => {
    expect(auditItemsKey([ref(ITEM_A.toUpperCase(), VA), ref(ITEM_B, VB.toUpperCase())])).toBe(
      auditItemsKey([ref(ITEM_A, VA), ref(ITEM_B, VB)]),
    );
  });

  it("is another one for another version of an item, another item or another type", () => {
    const key = auditItemsKey([ref(ITEM_A, VA), ref(ITEM_B, VB)]);
    expect(auditItemsKey([ref(ITEM_A, VA2), ref(ITEM_B, VB)])).not.toBe(key);
    expect(auditItemsKey([ref(ITEM_A, VA), ref(ITEM_C, VC)])).not.toBe(key);
    expect(auditItemsKey([ref(ITEM_A, VA), ref(ITEM_B, VB), ref(ITEM_C, VC)])).not.toBe(key);
    expect(auditFindingIdentity("overlap", key)).not.toBe(
      auditFindingIdentity("contradiction", key),
    );
  });

  it("names the items of several findings once each, in order", () => {
    expect(
      auditFindingItemIds([
        finding({ items: [ref(ITEM_C, VC), ref(ITEM_A.toUpperCase(), VA)] }),
        finding({ items: [ref(ITEM_A, VA), ref(ITEM_B, VB)] }),
      ]),
    ).toEqual([ITEM_A, ITEM_B, ITEM_C]);
    expect(auditFindingItemIds([])).toEqual([]);
  });
});

describe("auditFindingStale", () => {
  const audited = new Map<string, string | null>([
    [ITEM_A, VA],
    [ITEM_B, VB],
    [ITEM_C, null],
  ]);

  it("is not stale while every item is at the version the finding names", () => {
    expect(auditFindingStale([ref(ITEM_A, VA), ref(ITEM_B, VB)], audited)).toBe(false);
    // Whatever the case of the ids.
    expect(
      auditFindingStale([ref(ITEM_A.toUpperCase(), VA.toUpperCase()), ref(ITEM_B, VB)], audited),
    ).toBe(false);
  });

  it("is stale when one of its items is at another version", () => {
    expect(auditFindingStale([ref(ITEM_A, VA2), ref(ITEM_B, VB)], audited)).toBe(true);
    expect(auditFindingStale([ref(ITEM_A, VA), ref(ITEM_B, VA2)], audited)).toBe(true);
  });

  it("is stale when one of its items is not audited any more, or is not known", () => {
    expect(auditFindingStale([ref(ITEM_A, VA), ref(ITEM_C, VC)], audited)).toBe(true);
    expect(auditFindingStale([ref(ITEM_A, VA), ref(id(99), VB)], audited)).toBe(true);
  });
});

describe("auditFixWrite", () => {
  it("no fix is none", () => {
    expect(auditFixWrite(null)).toBeNull();
  });

  it("a rewrite takes the text for its item, and archives nothing", () => {
    expect(
      auditFixWrite({
        kind: "rewrite",
        item_id: ITEM_A,
        question: "What are your opening hours?",
        answer: "We open at nine.",
      }),
    ).toEqual({
      kind: "rewrite",
      itemId: ITEM_A,
      archiveItemIds: null,
      question: "What are your opening hours?",
      answer: "We open at nine.",
    });
  });

  it("a merge takes the text for the item that stays, and names the ones to archive", () => {
    const archive = [ITEM_B, ITEM_C];
    const written = auditFixWrite({
      kind: "merge",
      keep_item_id: ITEM_A,
      archive_item_ids: archive,
      question: "What are your opening hours?",
      answer: "We open at nine.",
    });
    expect(written).toEqual({
      kind: "merge",
      itemId: ITEM_A,
      archiveItemIds: [ITEM_B, ITEM_C],
      question: "What are your opening hours?",
      answer: "We open at nine.",
    });
    expect(written?.archiveItemIds).not.toBe(archive);
  });
});

describe("sortAuditFindings", () => {
  const audited = new Map<string, string | null>([
    [ITEM_A, VA],
    [ITEM_B, VB],
    [ITEM_C, VC],
  ]);
  const identityOf = (f: AiAuditFinding) => auditFindingIdentity(f.type, auditItemsKey(f.items));

  it("writes a finding that is neither stale nor known, with its items in the order they came", () => {
    const one = finding({
      items: [ref(ITEM_B, VB), ref(ITEM_A, VA)],
      fix: {
        kind: "rewrite",
        item_id: ITEM_B,
        question: "When do you open?",
        answer: "At nine.",
      },
    });

    expect(sortAuditFindings([one], { audited, known: new Set() })).toEqual({
      written: [
        {
          type: "contradiction",
          severity: "high",
          explanation: "The two items give different opening hours.",
          itemIds: [ITEM_B, ITEM_A],
          versionIds: [VB, VA],
          itemsKey: `${ITEM_A}:${VA},${ITEM_B}:${VB}`,
          fix: {
            kind: "rewrite",
            itemId: ITEM_B,
            archiveItemIds: null,
            question: "When do you open?",
            answer: "At nine.",
          },
        },
      ],
      known: 0,
      stale: 0,
    });
  });

  it("counts a stale finding and does not write it", () => {
    const stale = finding({ items: [ref(ITEM_A, VA2), ref(ITEM_B, VB)] });
    expect(sortAuditFindings([stale], { audited, known: new Set() })).toEqual({
      written: [],
      known: 0,
      stale: 1,
    });
  });

  it("counts a finding the organization already has, whatever the order of its items", () => {
    const again = finding({ items: [ref(ITEM_B, VB), ref(ITEM_A, VA)], severity: "low" });
    const known = new Set([identityOf(finding())]);
    expect(sortAuditFindings([again], { audited, known })).toEqual({
      written: [],
      known: 1,
      stale: 0,
    });
  });

  it("the same items under another type are another finding", () => {
    const known = new Set([identityOf(finding())]);
    const sorted = sortAuditFindings([finding({ type: "overlap" })], { audited, known });
    expect(sorted.written).toHaveLength(1);
    expect(sorted.known).toBe(0);
  });

  it("two findings of one result with the same identity: the second is known", () => {
    const first = finding({ severity: "high", explanation: "First wording." });
    const second = finding({
      severity: "low",
      explanation: "Second wording.",
      items: [ref(ITEM_B, VB), ref(ITEM_A, VA)],
    });
    const sorted = sortAuditFindings([first, second], { audited, known: new Set() });
    expect(sorted.written.map((f) => f.explanation)).toEqual(["First wording."]);
    expect(sorted.known).toBe(1);
    expect(sorted.stale).toBe(0);
  });

  it("a finding that is both stale and known is stale", () => {
    const old = finding({ items: [ref(ITEM_A, VA2), ref(ITEM_B, VB)] });
    const sorted = sortAuditFindings([old], { audited, known: new Set([identityOf(old)]) });
    expect(sorted).toEqual({ written: [], known: 0, stale: 1 });
  });

  it("sorts each finding of a result on its own, and adds them up", () => {
    const fresh = finding({ type: "ambiguity", items: [ref(ITEM_B, VB), ref(ITEM_C, VC)] });
    const known = finding();
    const stale = finding({ items: [ref(ITEM_A, VA2), ref(ITEM_C, VC)] });
    const sorted = sortAuditFindings([stale, known, fresh, fresh], {
      audited,
      known: new Set([identityOf(known)]),
    });
    expect(sorted.written.map((f) => f.type)).toEqual(["ambiguity"]);
    expect(sorted.known).toBe(2);
    expect(sorted.stale).toBe(1);
    // The set it was given is not changed by what the result brought.
    expect(sortAuditFindings([], { audited, known: new Set() })).toEqual({
      written: [],
      known: 0,
      stale: 0,
    });
  });

  it("leaves the set of known identities it was given as it was", () => {
    const known = new Set<string>();
    sortAuditFindings([finding()], { audited, known });
    expect(known.size).toBe(0);
  });
});
