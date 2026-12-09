/**
 * How a /traces batch (harness contract 1.2.0) is judged before anything is
 * stored. Pure functions: the repository applies them inside the transaction
 * that stores the batch.
 *
 *  - Each entry is judged on its own: one that fails `TraceEntrySchema`, whose
 *    JSON is over 16 KB, or that the database could not hold, is refused and
 *    counted, and the others of the batch go on.
 *  - An entry is identified by (attempt, step). A repeat inside one batch, or
 *    of an entry already stored, is ignored: not stored again, not refused.
 *  - An execution keeps at most 500 trace rows; the new entries past that are
 *    refused.
 *  - The execution token opens /traces while the execution runs and for
 *    `TRACE_GRACE_AFTER_END_MINUTES` after it ends; the rules above are the
 *    same in that time.
 */

import { type TraceEntry, TraceEntrySchema } from "./harness-callbacks.schema.js";

/** Largest JSON serialization of one entry, as received, in UTF-8 bytes. */
export const MAX_TRACE_ENTRY_BYTES = 16_384;

/** Most trace rows one execution keeps. */
export const MAX_TRACES_PER_EXECUTION = 500;

/**
 * How long after an execution ends its token still opens /traces (harness
 * contract 1.2.0), so the harness can send its last steps after /complete.
 * The end is `COALESCE(completed_at, updated_at)`.
 */
export const TRACE_GRACE_AFTER_END_MINUTES = 10;

/** Deepest nesting of `input` or `output` that is stored. */
const MAX_JSON_DEPTH = 64;

/** The integer columns are 32-bit. */
const MAX_INT32 = 2_147_483_647;

// A NUL character, or a UTF-16 surrogate without its pair: Postgres refuses
// both in text and in jsonb.
const UNSTORABLE_CHARACTER =
  /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function traceKey(attempt: number, step: number): string {
  return `${attempt}:${step}`;
}

function storableString(value: string): boolean {
  return !UNSTORABLE_CHARACTER.test(value);
}

function storableJson(value: unknown, depth: number): boolean {
  if (typeof value === "string") return storableString(value);
  if (value === null || typeof value !== "object") return true;
  if (depth >= MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => storableJson(item, depth + 1));
  return Object.entries(value).every(
    ([key, item]) => storableString(key) && storableJson(item, depth + 1),
  );
}

/**
 * Whether the database can hold a valid entry: the integers fit their 32-bit
 * columns, no text carries a character Postgres refuses, the time has a year
 * Postgres accepts (not 0000), and `input` and `output` are not nested deeper
 * than the limit. An entry that fails here would fail the whole batch's
 * transaction, so it is refused alone instead.
 */
function storable(entry: TraceEntry): boolean {
  const integers = [
    entry.step,
    entry.attempt,
    entry.duration_ms,
    entry.usage?.prompt_tokens,
    entry.usage?.completion_tokens,
    entry.cost_usd_micros,
  ];
  if (integers.some((n) => n !== undefined && n > MAX_INT32)) return false;
  if (entry.timestamp.startsWith("0000")) return false;
  const texts = [entry.content, entry.name, entry.model];
  if (texts.some((t) => t !== undefined && !storableString(t))) return false;
  return storableJson(entry.input, 0) && storableJson(entry.output, 0);
}

function withinSize(item: unknown): boolean {
  const json = JSON.stringify(item) as string | undefined;
  return json !== undefined && Buffer.byteLength(json, "utf8") <= MAX_TRACE_ENTRY_BYTES;
}

export interface JudgedTraceBatch {
  /** Valid entries, one per (attempt, step), in the order received. */
  entries: TraceEntry[];
  /** Entries refused: malformed, too large or not storable. */
  refused: number;
}

/**
 * Splits the items of a batch into the valid entries and the count of those
 * refused. Of two valid entries with the same (attempt, step), the first is
 * kept and the second ignored without being refused.
 */
export function judgeTraceBatch(items: readonly unknown[]): JudgedTraceBatch {
  const entries: TraceEntry[] = [];
  const seen = new Set<string>();
  let refused = 0;
  for (const item of items) {
    const parsed = withinSize(item) ? TraceEntrySchema.safeParse(item) : null;
    if (!parsed?.success || !storable(parsed.data)) {
      refused++;
      continue;
    }
    const key = traceKey(parsed.data.attempt, parsed.data.step);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(parsed.data);
  }
  return { entries, refused };
}

export interface StoredTraces {
  /** Trace rows the execution already holds. */
  count: number;
  /** (attempt, step) of the entries already stored, as `traceKey`. */
  keys: ReadonlySet<string>;
}

/**
 * Of the judged entries, those to store now: the entries already stored are
 * dropped (they do not use up the cap), and of the new ones only as many as
 * fit under the cap are kept, in order. `overCap` is how many new entries did
 * not fit.
 */
export function selectTracesToStore(
  entries: readonly TraceEntry[],
  stored: StoredTraces,
): { toStore: TraceEntry[]; overCap: number } {
  const fresh = entries.filter((e) => !stored.keys.has(traceKey(e.attempt, e.step)));
  const room = Math.max(0, MAX_TRACES_PER_EXECUTION - stored.count);
  return { toStore: fresh.slice(0, room), overCap: Math.max(0, fresh.length - room) };
}
