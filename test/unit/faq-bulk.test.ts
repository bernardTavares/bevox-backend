/**
 * Unit — bulk actions on FAQ items (src/modules/faq/bulk.ts, the body schema
 * and the answer in src/modules/faq/schemas.ts): the body's limits, repeated
 * ids and unknown actions; the caller below the action's minimum refused
 * before anything runs; each item through `transitionItem` in the order
 * given, an AppError becoming that item's result and any other error
 * propagating; the confirmation of a bulk publish, and what a refused
 * publication asks to be confirmed; and the review rounds a bulk submit
 * starts after the whole batch. `transitionItem` and `startReviewRounds` are
 * replaced here; the real ones run in test/integration/faq-import.test.ts
 * and test/integration/faq-evaluation-review.test.ts, and together, over a
 * store in memory, in test/unit/faq-evaluation-review.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { transitionItem, startReviewRounds } = vi.hoisted(() => ({
  transitionItem: vi.fn(),
  startReviewRounds: vi.fn(),
}));
vi.mock("@/modules/faq/service.js", () => ({ transitionItem }));
vi.mock("@/modules/faq/evaluation-review.js", () => ({ startReviewRounds }));

import { bulkTransition } from "@/modules/faq/bulk.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import { faqBulkSchema, toFaqBulkResult } from "@/modules/faq/schemas.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ad000";
const A = "01890a5d-ac96-774b-bcce-b302099ad001";
const B = "01890a5d-ac96-774b-bcce-b302099ad002";
const C = "01890a5d-ac96-774b-bcce-b302099ad003";
const RUN = "01890a5d-ac96-774b-bcce-b302099ad004";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099ad005";
/** The pending version of an item, by the item's id. */
const versionOf = (itemId: string) => itemId.replace(/d00(\d)$/, "d10$1");
/** What every item goes through `transitionItem` with: no confirmation, and the review left to the bulk. */
const PLAIN = { confirmEvaluation: false, deferReview: true };

function callerOf(role: "viewer" | "operator" | "admin"): FaqCaller {
  return {
    author: { kind: "user", userId: null },
    reason: null,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

/** What `transitionItem` returns, as far as the bulk reads it: the item, and its pending version. */
function viewWithRevision(revision: number, itemId: string = A, pending = true) {
  return { item: { id: itemId, revision }, pending: pending ? { id: versionOf(itemId) } : null };
}

async function rejection(promise: Promise<unknown>): Promise<{ code?: string; details?: unknown }> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as { code?: string; details?: unknown },
  );
}

beforeEach(() => {
  transitionItem.mockReset();
  startReviewRounds.mockReset();
  startReviewRounds.mockResolvedValue(true);
});

describe("faqBulkSchema", () => {
  const parses = (value: unknown) => faqBulkSchema.safeParse(value).success;
  const entry = (item_id: string, base_revision = 1) => ({ item_id, base_revision });
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `01890a5d-ac96-774b-bcce-${String(i).padStart(12, "0")}`);

  it("accepts each action with 1 to 500 entries", () => {
    for (const action of ["submit", "publish", "archive"]) {
      expect(parses({ action, items: [entry(A)] })).toBe(true);
    }
    expect(parses({ action: "submit", items: ids(500).map((id) => entry(id)) })).toBe(true);
  });

  it("refuses no entry and more than 500", () => {
    expect(parses({ action: "submit", items: [] })).toBe(false);
    expect(parses({ action: "submit", items: ids(501).map((id) => entry(id)) })).toBe(false);
  });

  it("refuses an unknown action, including the other transitions", () => {
    for (const action of ["unarchive", "return_to_draft", "discard_change", "save", "delete"]) {
      expect(parses({ action, items: [entry(A)] })).toBe(false);
    }
  });

  it("refuses a repeated item_id, in any case", () => {
    expect(parses({ action: "submit", items: [entry(A), entry(B), entry(A, 2)] })).toBe(false);
    expect(parses({ action: "submit", items: [entry(A), entry(A.toUpperCase())] })).toBe(false);
  });

  it("refuses a bad item_id or base_revision, and unknown keys", () => {
    expect(parses({ action: "submit", items: [entry("not-a-uuid")] })).toBe(false);
    expect(parses({ action: "submit", items: [entry(A, 0)] })).toBe(false);
    expect(parses({ action: "submit", items: [entry(A, 1.5)] })).toBe(false);
    expect(parses({ action: "submit", items: [{ item_id: A }] })).toBe(false);
    expect(parses({ action: "submit", items: [{ ...entry(A), extra: 1 }] })).toBe(false);
    expect(parses({ action: "submit", items: [entry(A)], extra: 1 })).toBe(false);
  });

  it("takes confirm_evaluation, a yes or a no, only with the action publish", () => {
    for (const confirm_evaluation of [true, false]) {
      expect(parses({ action: "publish", items: [entry(A)], confirm_evaluation })).toBe(true);
      for (const action of ["submit", "archive"]) {
        const parsed = faqBulkSchema.safeParse({ action, items: [entry(A)], confirm_evaluation });
        expect(parsed.success, action).toBe(false);
        // Named by its field.
        expect(parsed.error!.issues.map((issue) => issue.path.join("."))).toEqual([
          "confirm_evaluation",
        ]);
      }
    }
    for (const confirm_evaluation of ["true", 1, null]) {
      expect(parses({ action: "publish", items: [entry(A)], confirm_evaluation })).toBe(false);
    }
  });
});

describe("bulkTransition", () => {
  it("a caller below the action's minimum is refused before anything runs", async () => {
    for (const action of ["publish", "archive"] as const) {
      const err = await rejection(
        bulkTransition(ORG, action, [{ item_id: A, base_revision: 1 }], callerOf("operator")),
      );
      expect(err.code).toBe("FORBIDDEN");
      expect(err.details).toEqual({ required_role: "admin" });
    }
    const err = await rejection(
      bulkTransition(ORG, "submit", [{ item_id: A, base_revision: 1 }], callerOf("viewer")),
    );
    expect(err.details).toEqual({ required_role: "operator" });
    expect(transitionItem).not.toHaveBeenCalled();
  });

  it("refuses a body the schema refuses, before anything runs", async () => {
    const err = await rejection(
      bulkTransition(
        ORG,
        "submit",
        [
          { item_id: A, base_revision: 1 },
          { item_id: A, base_revision: 1 },
        ],
        callerOf("admin"),
      ),
    );
    expect(err.code).toBe("INVALID_INPUT");
    await expect(bulkTransition(ORG, "submit", [], callerOf("admin"))).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(
      bulkTransition(
        ORG,
        "unarchive" as "submit",
        [{ item_id: A, base_revision: 1 }],
        callerOf("admin"),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(transitionItem).not.toHaveBeenCalled();
  });

  it("runs each item in the order given; an AppError is that item's result, the others go on", async () => {
    transitionItem
      .mockResolvedValueOnce(viewWithRevision(3, A))
      .mockRejectedValueOnce(errors.faqVersionConflict(B, 5))
      .mockResolvedValueOnce(viewWithRevision(8, C));
    const caller = callerOf("operator");
    const targets = [
      { item_id: A, base_revision: 2 },
      { item_id: B, base_revision: 4 },
      { item_id: C, base_revision: 7 },
    ];

    const result = await bulkTransition(ORG, "submit", targets, caller);

    expect(result).toEqual({
      results: [
        { item_id: A, ok: true, error_code: null, revision: 3, evaluation: null },
        {
          item_id: B,
          ok: false,
          error_code: "FAQ_VERSION_CONFLICT",
          revision: null,
          evaluation: null,
        },
        { item_id: C, ok: true, error_code: null, revision: 8, evaluation: null },
      ],
    });
    expect(transitionItem.mock.calls).toEqual([
      [ORG, A, "submit", 2, caller, PLAIN],
      [ORG, B, "submit", 4, caller, PLAIN],
      [ORG, C, "submit", 7, caller, PLAIN],
    ]);
  });

  it("an error that is not an AppError propagates and stops the rest", async () => {
    transitionItem
      .mockResolvedValueOnce(viewWithRevision(2))
      .mockRejectedValueOnce(new TypeError("connection lost"));
    const err = await rejection(
      bulkTransition(
        ORG,
        "archive",
        [
          { item_id: A, base_revision: 1 },
          { item_id: B, base_revision: 1 },
          { item_id: C, base_revision: 1 },
        ],
        callerOf("admin"),
      ),
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(transitionItem).toHaveBeenCalledTimes(2);
  });

  describe("a bulk publish and its confirmation", () => {
    const targets = [
      { item_id: A, base_revision: 2 },
      { item_id: B, base_revision: 4 },
    ];

    it("hands the confirmation to every item of the request; false is the same as leaving it out", async () => {
      transitionItem.mockResolvedValue(viewWithRevision(3, A, false));
      const caller = callerOf("admin");

      await bulkTransition(ORG, "publish", targets, caller, { confirmEvaluation: true });
      expect(transitionItem.mock.calls).toEqual([
        [ORG, A, "publish", 2, caller, { confirmEvaluation: true, deferReview: true }],
        [ORG, B, "publish", 4, caller, { confirmEvaluation: true, deferReview: true }],
      ]);

      transitionItem.mockClear();
      await bulkTransition(ORG, "publish", targets, caller, { confirmEvaluation: false });
      await bulkTransition(ORG, "publish", targets, caller);
      expect(transitionItem.mock.calls.map((call) => call[5])).toEqual([
        PLAIN,
        PLAIN,
        PLAIN,
        PLAIN,
      ]);
    });

    it("an item refused for want of the confirmation says what to confirm; any other refusal says nothing of it", async () => {
      const asked = { state: "worse", run_id: RUN, worsened_count: 2, question_ids: [QUESTION] };
      transitionItem
        .mockRejectedValueOnce(
          errors.faqEvaluationConfirmationRequired({
            state: "worse",
            run_id: RUN,
            worsened_count: 2,
            question_ids: [QUESTION],
          }),
        )
        .mockRejectedValueOnce(errors.faqAnswerRequired(B));

      const result = await bulkTransition(ORG, "publish", targets, callerOf("admin"));

      expect(result).toEqual({
        results: [
          {
            item_id: A,
            ok: false,
            error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
            revision: null,
            evaluation: asked,
          },
          {
            item_id: B,
            ok: false,
            error_code: "FAQ_ANSWER_REQUIRED",
            revision: null,
            evaluation: null,
          },
        ],
      });
      expect(toFaqBulkResult(result)).toEqual(result);
    });

    it("the confirmation with another action is refused naming the field, before anything runs", async () => {
      for (const action of ["submit", "archive"] as const) {
        for (const confirmEvaluation of [true, false]) {
          const err = await rejection(
            bulkTransition(ORG, action, targets, callerOf("admin"), { confirmEvaluation }),
          );
          expect(err.code, action).toBe("INVALID_INPUT");
          expect(err.details, action).toEqual({ field: "confirm_evaluation" });
        }
      }
      expect(transitionItem).not.toHaveBeenCalled();
      expect(startReviewRounds).not.toHaveBeenCalled();
    });

    it("starts no review round", async () => {
      transitionItem.mockResolvedValue(viewWithRevision(3, A, false));
      await bulkTransition(ORG, "publish", targets, callerOf("admin"), {
        confirmEvaluation: true,
      });
      await bulkTransition(ORG, "archive", targets, callerOf("admin"));
      expect(startReviewRounds).not.toHaveBeenCalled();
    });
  });

  describe("a bulk submit and its review rounds", () => {
    it("starts them once, after the whole batch, by the caller, with the changes that were submitted, in the order of the request", async () => {
      const order: string[] = [];
      transitionItem.mockImplementation(async (_org: string, itemId: string) => {
        order.push(`submit:${itemId}`);
        if (itemId === B) throw errors.faqInvalidState(B, "submit", "in_review");
        return viewWithRevision(2, itemId);
      });
      startReviewRounds.mockImplementation(async () => {
        order.push("review");
        return true;
      });

      await bulkTransition(
        ORG,
        "submit",
        [C, B, A].map((item_id) => ({ item_id, base_revision: 1 })),
        callerOf("operator"),
      );

      expect(order).toEqual([`submit:${C}`, `submit:${B}`, `submit:${A}`, "review"]);
      expect(startReviewRounds.mock.calls).toEqual([
        [
          ORG,
          { type: "user", id: null },
          [
            { itemId: C, versionId: versionOf(C) },
            { itemId: A, versionId: versionOf(A) },
          ],
        ],
      ]);
    });

    it("with nothing submitted, nothing is started", async () => {
      transitionItem.mockRejectedValue(errors.faqVersionConflict(A, 5));
      await bulkTransition(ORG, "submit", [{ item_id: A, base_revision: 1 }], callerOf("operator"));
      expect(startReviewRounds).not.toHaveBeenCalled();
    });

    it("a batch stopped by an unexpected error still starts the rounds of what was submitted, and the error propagates", async () => {
      transitionItem
        .mockResolvedValueOnce(viewWithRevision(2, A))
        .mockRejectedValueOnce(new TypeError("connection lost"));

      const err = await rejection(
        bulkTransition(
          ORG,
          "submit",
          [A, B, C].map((item_id) => ({ item_id, base_revision: 1 })),
          callerOf("operator"),
        ),
      );

      expect(err).toBeInstanceOf(TypeError);
      expect(startReviewRounds.mock.calls).toEqual([
        [ORG, { type: "user", id: null }, [{ itemId: A, versionId: versionOf(A) }]],
      ]);
    });
  });
});

describe("toFaqBulkResult", () => {
  it("builds the answer with only the declared keys", () => {
    const results = [
      { item_id: A, ok: true, error_code: null, revision: 3, evaluation: null },
      { item_id: B, ok: false, error_code: "NOT_FOUND", revision: null, evaluation: null },
    ];
    expect(toFaqBulkResult({ results })).toEqual({ results });
  });

  it("what a refused publication asks to be confirmed leaves with its four keys, and nothing else", () => {
    const evaluation = {
      state: "missing" as const,
      run_id: null,
      worsened_count: 0,
      question_ids: [],
    };
    const refused = {
      item_id: A,
      ok: false,
      error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
      revision: null,
    };
    expect(
      toFaqBulkResult({
        results: [
          { ...refused, evaluation: { ...evaluation, text: "never a text" } as typeof evaluation },
        ],
      }),
    ).toEqual({ results: [{ ...refused, evaluation }] });
  });

  it("a result of the wrong shape is a server fault", () => {
    const faultOf = (results: Parameters<typeof toFaqBulkResult>[0]["results"]) => {
      try {
        toFaqBulkResult({ results });
      } catch (err) {
        return (err as { code?: string }).code;
      }
      return undefined;
    };
    const item = { item_id: A, ok: true, error_code: null, revision: 1 };
    expect(faultOf([{ ...item, item_id: "x", evaluation: null }])).toBe("INTERNAL");
    expect(
      faultOf([
        {
          ...item,
          evaluation: {
            state: "worse",
            run_id: "x",
            worsened_count: 1,
            question_ids: [],
          },
        },
      ]),
    ).toBe("INTERNAL");
  });
});
