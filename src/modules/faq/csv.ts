/**
 * The CSV reader of the FAQ import. Pure, and written here rather than taken
 * from a package: the import needs only RFC 4180 and the line where each
 * record starts.
 *
 * - Cells are separated by commas; records by CRLF or LF. A lone CR is an
 *   ordinary character.
 * - A cell that starts with a double quote is quoted: it runs to the next
 *   quote that is not doubled, and may hold commas, doubled quotes (read as
 *   one) and line breaks (a CRLF inside quotes is read as LF). Text after
 *   the closing quote, up to the next comma or line break, is kept as it is.
 *   A quote that does not start a cell is an ordinary character.
 * - A byte-order mark at the very start is dropped.
 * - A line that is completely empty is skipped, and so is the empty end
 *   after a trailing line break; they still count for the line numbers.
 */

import { errors } from "@/shared/errors.js";

/**
 * Reads CSV text (RFC 4180: comma, double-quoted fields, "" inside quotes,
 * CRLF or LF, an optional byte-order mark) into records. Each record keeps
 * the 1-based line of the text where it starts. Throws INVALID_INPUT on an
 * unterminated quoted field.
 */
export function parseCsv(text: string): Array<{ line: number; cells: string[] }> {
  const records: Array<{ line: number; cells: string[] }> = [];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;

  const atBreak = (at: number) => text[at] === "\n" || (text[at] === "\r" && text[at + 1] === "\n");

  while (i < n) {
    const recordLine = line;
    const cells: string[] = [];
    let quotedCell = false;

    for (;;) {
      let value = "";
      if (text[i] === '"') {
        quotedCell = true;
        const startLine = line;
        i += 1;
        for (;;) {
          if (i >= n) {
            throw errors.invalidInput(
              `CSV: the quoted field that starts on line ${startLine} is never closed`,
              { line: startLine },
            );
          }
          const c = text[i];
          if (c === '"') {
            if (text[i + 1] === '"') {
              value += '"';
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          if (c === "\r" && text[i + 1] === "\n") {
            value += "\n";
            i += 2;
            line += 1;
            continue;
          }
          if (c === "\n") line += 1;
          value += c;
          i += 1;
        }
      }
      // An unquoted cell, or what follows a closing quote.
      while (i < n && text[i] !== "," && !atBreak(i)) {
        value += text[i];
        i += 1;
      }
      cells.push(value);
      if (i < n && text[i] === ",") {
        i += 1;
        continue;
      }
      if (i < n) {
        i += text[i] === "\r" ? 2 : 1;
        line += 1;
      }
      break;
    }

    const emptyLine = cells.length === 1 && cells[0] === "" && !quotedCell;
    if (!emptyLine) records.push({ line: recordLine, cells });
  }
  return records;
}
