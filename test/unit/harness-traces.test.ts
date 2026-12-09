/**
 * How a /traces batch is judged before anything is stored: each entry on its
 * own (format, size, whether the database can hold it), the duplicates of
 * one batch, and the cap of trace rows per execution.
 */
import { describe, expect, it } from "vitest";

import {
  MAX_TRACE_ENTRY_BYTES,
  MAX_TRACES_PER_EXECUTION,
  judgeTraceBatch,
  selectTracesToStore,
  traceKey,
} from "@/integration/harness-traces.js";
import type { TraceEntry } from "@/integration/harness-callbacks.schema.js";

function step(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    step: n,
    type: "thought",
    content: `step ${n}`,
    timestamp: "2026-04-05T10:30:00.000Z",
    ...extra,
  };
}

/** An entry whose JSON serialization is exactly `bytes` bytes long (UTF-8). */
function entryOfBytes(bytes: number, filler = "x"): Record<string, unknown> {
  const base = step(0, { input: "" });
  const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  const fillerBytes = Buffer.byteLength(filler, "utf8");
  const missing = bytes - baseBytes;
  if (missing % fillerBytes !== 0) throw new Error("filler does not divide the gap");
  const entry = step(0, { input: filler.repeat(missing / fillerBytes) });
  expect(Buffer.byteLength(JSON.stringify(entry), "utf8")).toBe(bytes);
  return entry;
}

describe("judgeTraceBatch", () => {
  it("keeps a 1.1.0 entry (four fields) as attempt 1", () => {
    const judged = judgeTraceBatch([step(0)]);
    expect(judged.refused).toBe(0);
    expect(judged.entries).toHaveLength(1);
    expect(judged.entries[0]).toMatchObject({ step: 0, attempt: 1, type: "thought" });
  });

  it("refuses the malformed entries and keeps the valid ones, in order", () => {
    const judged = judgeTraceBatch([
      step(0),
      { step: 1, type: "daydream", content: "x", timestamp: "2026-04-05T10:30:00Z" },
      null,
      "not an entry",
      [step(2)],
      step(3),
    ]);
    expect(judged.refused).toBe(4);
    expect(judged.entries.map((e) => e.step)).toEqual([0, 3]);
  });

  it(`keeps an entry of exactly ${MAX_TRACE_ENTRY_BYTES} bytes and refuses one byte more`, () => {
    expect(MAX_TRACE_ENTRY_BYTES).toBe(16_384);
    expect(judgeTraceBatch([entryOfBytes(MAX_TRACE_ENTRY_BYTES)]).refused).toBe(0);
    expect(judgeTraceBatch([entryOfBytes(MAX_TRACE_ENTRY_BYTES + 1)]).refused).toBe(1);
  });

  it("measures the size in UTF-8 bytes, not in characters", () => {
    // "é" is 2 bytes: 9,000 of them are under the limit in characters, over it in bytes.
    const judged = judgeTraceBatch([step(0, { input: "é".repeat(9_000) })]);
    expect(judged.refused).toBe(1);
  });

  it("ignores a repeated (attempt, step) of the same batch without refusing it", () => {
    const judged = judgeTraceBatch([
      step(0, { content: "first" }),
      step(0, { content: "second", attempt: 1 }),
      step(0, { content: "other attempt", attempt: 2 }),
    ]);
    expect(judged.refused).toBe(0);
    expect(judged.entries.map((e) => [e.attempt, e.step, e.content])).toEqual([
      [1, 0, "first"],
      [2, 0, "other attempt"],
    ]);
  });

  it("a refused entry does not hide a later valid entry of the same step", () => {
    const judged = judgeTraceBatch([step(4, { type: "daydream" }), step(4)]);
    expect(judged.refused).toBe(1);
    expect(judged.entries.map((e) => e.step)).toEqual([4]);
  });

  it.each([
    ["a step beyond a 32-bit integer", step(2_147_483_648)],
    ["an attempt beyond a 32-bit integer", step(0, { attempt: 2_147_483_648 })],
    ["a token count beyond a 32-bit integer", step(0, { usage: { prompt_tokens: 2 ** 31 } })],
    ["a duration beyond a 32-bit integer", step(0, { duration_ms: 2 ** 31 })],
    ["a cost beyond a 32-bit integer", step(0, { cost_usd_micros: 2 ** 31 })],
    ["a NUL character in the content", step(0, { content: "a\u0000b" })],
    ["a NUL character in the name", step(0, { name: "a\u0000b" })],
    ["a NUL character inside the input", step(0, { input: { q: ["a\u0000b"] } })],
    ["a NUL character in a key of the output", step(0, { output: { "a\u0000b": 1 } })],
    ["a lone surrogate inside the input", step(0, { input: { q: "a\ud800b" } })],
    ["a timestamp in the year 0", step(0, { timestamp: "0000-01-01T00:00:00Z" })],
    [
      "an input nested deeper than the limit",
      step(0, { input: JSON.parse("[".repeat(200) + "]".repeat(200)) as unknown }),
    ],
  ])("refuses an entry the database could not hold: %s", (_label, entry) => {
    const judged = judgeTraceBatch([entry, step(9)]);
    expect(judged.refused).toBe(1);
    expect(judged.entries.map((e) => e.step)).toEqual([9]);
  });

  it("keeps the cost of a step in millionths of a dollar", () => {
    const judged = judgeTraceBatch([step(0, { cost_usd_micros: 231 })]);
    expect(judged.refused).toBe(0);
    expect(judged.entries[0]).toMatchObject({ cost_usd_micros: 231 });
  });

  it("drops the retired cents field instead of refusing the entry", () => {
    const judged = judgeTraceBatch([step(0, { cost_usd_cents: 1 })]);
    expect(judged.refused).toBe(0);
    expect(judged.entries[0]).not.toHaveProperty("cost_usd_cents");
    expect(judged.entries[0]).not.toHaveProperty("cost_usd_micros");
  });

  it("keeps the largest values a 32-bit column holds and a well-formed surrogate pair", () => {
    const judged = judgeTraceBatch([
      step(2_147_483_647, {
        attempt: 2_147_483_647,
        usage: { prompt_tokens: 2_147_483_647, completion_tokens: 0 },
        input: { emoji: "😀" },
      }),
    ]);
    expect(judged.refused).toBe(0);
  });
});

describe("selectTracesToStore", () => {
  const entries = (steps: number[], attempt = 1): TraceEntry[] =>
    judgeTraceBatch(steps.map((n) => step(n, { attempt }))).entries;

  it(`stores up to ${MAX_TRACES_PER_EXECUTION} rows: 498 stored and 5 new → 2 stored, 3 refused`, () => {
    expect(MAX_TRACES_PER_EXECUTION).toBe(500);
    const picked = selectTracesToStore(entries([10, 11, 12, 13, 14]), {
      count: 498,
      keys: new Set(),
    });
    expect(picked.toStore.map((e) => e.step)).toEqual([10, 11]);
    expect(picked.overCap).toBe(3);
  });

  it("an entry already stored is skipped: it neither uses the cap nor is refused", () => {
    const picked = selectTracesToStore(entries([1, 2, 3]), {
      count: 499,
      keys: new Set([traceKey(1, 1), traceKey(1, 2)]),
    });
    expect(picked.toStore.map((e) => e.step)).toEqual([3]);
    expect(picked.overCap).toBe(0);
  });

  it("the same step of another attempt is not already stored", () => {
    const picked = selectTracesToStore(entries([1], 2), {
      count: 1,
      keys: new Set([traceKey(1, 1)]),
    });
    expect(picked.toStore).toHaveLength(1);
  });

  it("nothing new fits once the execution holds the cap", () => {
    const picked = selectTracesToStore(entries([1, 2]), {
      count: MAX_TRACES_PER_EXECUTION,
      keys: new Set(),
    });
    expect(picked.toStore).toEqual([]);
    expect(picked.overCap).toBe(2);
  });
});
