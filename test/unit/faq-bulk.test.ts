/**
 * Unit — bulk actions on FAQ items (src/modules/faq/bulk.ts, the body schema
 * and the answer in src/modules/faq/schemas.ts): the body's limits, repeated
 * ids and unknown actions; the caller below the action's minimum refused
 * before anything runs; each item through `transitionItem` in the order
 * given, an AppError becoming that item's result and any other error
 * propagating. `transitionItem` is replaced here; the real one runs in
 * test/integration/faq-import.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const transitionItem = vi.hoisted(() => vi.fn());
vi.mock("@/modules/faq/service.js", () => ({ transitionItem }));

import { bulkTransition } from "@/modules/faq/bulk.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import { faqBulkSchema, toFaqBulkResult } from "@/modules/faq/schemas.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099ad000";
const A = "01890a5d-ac96-774b-bcce-b302099ad001";
const B = "01890a5d-ac96-774b-bcce-b302099ad002";
const C = "01890a5d-ac96-774b-bcce-b302099ad003";

function callerOf(role: "viewer" | "operator" | "admin"): FaqCaller {
  return {
    author: { kind: "user", userId: null },
    reason: null,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

/** What `transitionItem` returns, as far as the bulk reads it. */
function viewWithRevision(revision: number) {
  return { item: { revision } };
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
      .mockResolvedValueOnce(viewWithRevision(3))
      .mockRejectedValueOnce(errors.faqVersionConflict(B, 5))
      .mockResolvedValueOnce(viewWithRevision(8));
    const caller = callerOf("operator");
    const targets = [
      { item_id: A, base_revision: 2 },
      { item_id: B, base_revision: 4 },
      { item_id: C, base_revision: 7 },
    ];

    const result = await bulkTransition(ORG, "submit", targets, caller);

    expect(result).toEqual({
      results: [
        { item_id: A, ok: true, error_code: null, revision: 3 },
        { item_id: B, ok: false, error_code: "FAQ_VERSION_CONFLICT", revision: null },
        { item_id: C, ok: true, error_code: null, revision: 8 },
      ],
    });
    expect(transitionItem.mock.calls).toEqual([
      [ORG, A, "submit", 2, caller],
      [ORG, B, "submit", 4, caller],
      [ORG, C, "submit", 7, caller],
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
});

describe("toFaqBulkResult", () => {
  it("builds the answer with only the declared keys", () => {
    const results = [
      { item_id: A, ok: true, error_code: null, revision: 3 },
      { item_id: B, ok: false, error_code: "NOT_FOUND", revision: null },
    ];
    expect(toFaqBulkResult({ results })).toEqual({ results });
  });

  it("a result of the wrong shape is a server fault", () => {
    let code: string | undefined;
    try {
      toFaqBulkResult({ results: [{ item_id: "x", ok: true, error_code: null, revision: 1 }] });
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("INTERNAL");
  });
});
