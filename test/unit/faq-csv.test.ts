/**
 * Unit — the CSV reader of the FAQ import (src/modules/faq/csv.ts): plain
 * rows, quoted fields, doubled quotes, commas and line breaks inside quotes,
 * CRLF and LF, a byte-order mark, a trailing line break, empty lines, the
 * line where each record starts, and an unterminated quote. No database.
 */
import { describe, expect, it } from "vitest";

import { parseCsv } from "@/modules/faq/csv.js";

/** The error `fn` throws, or null. */
function thrown(fn: () => unknown): { name?: string; code?: string; details?: unknown } | null {
  try {
    fn();
  } catch (err) {
    return err as { name?: string; code?: string; details?: unknown };
  }
  return null;
}

describe("parseCsv", () => {
  it("reads plain rows, each with the line where it starts", () => {
    expect(parseCsv("question,answer\nWhat are your opening hours?,We open at nine.")).toEqual([
      { line: 1, cells: ["question", "answer"] },
      { line: 2, cells: ["What are your opening hours?", "We open at nine."] },
    ]);
  });

  it("keeps empty cells, at the start, in the middle and at the end", () => {
    expect(parseCsv(",a,,b,")).toEqual([{ line: 1, cells: ["", "a", "", "b", ""] }]);
  });

  it("reads quoted fields", () => {
    expect(parseCsv('"question","answer"\n"Do you park?","Yes."')).toEqual([
      { line: 1, cells: ["question", "answer"] },
      { line: 2, cells: ["Do you park?", "Yes."] },
    ]);
  });

  it("reads a doubled quote inside quotes as one quote", () => {
    expect(parseCsv('"He said ""hello""",x')).toEqual([
      { line: 1, cells: ['He said "hello"', "x"] },
    ]);
  });

  it("keeps a comma and a line break inside quotes", () => {
    expect(parseCsv('"one, two","first\nsecond"')).toEqual([
      { line: 1, cells: ["one, two", "first\nsecond"] },
    ]);
  });

  it("reads CRLF and LF alike, and a CRLF inside quotes becomes LF", () => {
    expect(parseCsv('a,b\r\nc,d\ne,"f\r\ng"\r\n')).toEqual([
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ["c", "d"] },
      { line: 3, cells: ["e", "f\ng"] },
    ]);
  });

  it("drops a byte-order mark at the start", () => {
    expect(parseCsv("﻿question,answer\nq,a")).toEqual([
      { line: 1, cells: ["question", "answer"] },
      { line: 2, cells: ["q", "a"] },
    ]);
  });

  it("a trailing line break does not make an empty last record", () => {
    expect(parseCsv("a\nb\n")).toEqual([
      { line: 1, cells: ["a"] },
      { line: 2, cells: ["b"] },
    ]);
    expect(parseCsv("a\r\nb\r\n")).toEqual([
      { line: 1, cells: ["a"] },
      { line: 2, cells: ["b"] },
    ]);
  });

  it("skips empty lines in the middle, and the line numbers stay right", () => {
    expect(parseCsv("a\n\n\nb\r\n\r\nc")).toEqual([
      { line: 1, cells: ["a"] },
      { line: 4, cells: ["b"] },
      { line: 6, cells: ["c"] },
    ]);
  });

  it("a quoted empty field on its own line is a record, not an empty line", () => {
    expect(parseCsv('a\n""\nb')).toEqual([
      { line: 1, cells: ["a"] },
      { line: 2, cells: [""] },
      { line: 3, cells: ["b"] },
    ]);
  });

  it("a record after a multi-line quoted field reports the line where it really starts", () => {
    const text = 'question,answer\n"Where?","Line one\nLine two\nLine three"\nNext?,Yes';
    expect(parseCsv(text)).toEqual([
      { line: 1, cells: ["question", "answer"] },
      { line: 2, cells: ["Where?", "Line one\nLine two\nLine three"] },
      { line: 5, cells: ["Next?", "Yes"] },
    ]);
  });

  it("an empty text has no records", () => {
    expect(parseCsv("")).toEqual([]);
    expect(parseCsv("\n\n")).toEqual([]);
    expect(parseCsv("﻿")).toEqual([]);
  });

  it("an unterminated quoted field is INVALID_INPUT, with the line where it starts", () => {
    const err = thrown(() => parseCsv('a,b\nc,"never closed\nstill open'));
    expect(err?.name).toBe("AppError");
    expect(err?.code).toBe("INVALID_INPUT");
    expect(err?.details).toEqual({ line: 2 });
  });

  it("a quote that does not open a field is kept as text", () => {
    expect(parseCsv('a"b,c')).toEqual([{ line: 1, cells: ['a"b', "c"] }]);
  });
});
