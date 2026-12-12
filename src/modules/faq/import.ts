/**
 * Bulk import of an organization's FAQ items, from a CSV text or a list of
 * items.
 *
 * - `readImport` (pure) turns the body into lines and judges each one alone
 *   with the rules of the creation of one item (`faqItemCreateSchema`): a
 *   line that fails is rejected, with the field and the rule, and does not
 *   stop the others. The whole request is refused (`INVALID_INPUT`) for a
 *   CSV header with an unknown or repeated column or without `question`,
 *   for no line at all, and for more lines than `FAQ_IMPORT_MAX_ITEMS`.
 * - CSV: the first record is the header; column names are trimmed and
 *   compared case-insensitively (`question`, `answer`, `category`,
 *   `keywords`, `sensitive`). A record whose cells are all empty (or only
 *   spaces) is skipped. An empty cell is none for `answer` and `category`;
 *   `keywords` are split on `;`, trimmed, and empty pieces dropped;
 *   `sensitive` is `true`, `false` or empty (false), in any case. A record
 *   with more cells than the header is rejected; missing cells are empty.
 *   `line` is the line of the text where the record starts.
 * - JSON: each entry is one creation's body; `line` is its 1-based position.
 * - `importItems` then, in one transaction under the organization's FAQ
 *   lock: skips as `skipped_duplicate` a line whose normalized question is
 *   already the key of a `draft`, `in_review` or `published` version of an
 *   item not archived, or of an earlier line created by the same import;
 *   refuses the whole import with `FAQ_ITEM_LIMIT` when the items not
 *   archived plus the new ones would pass `FAQ_MAX_ITEMS_PER_ORGANIZATION`;
 *   creates the rest (source `import`, the caller as author, version 1 in
 *   `draft`) with a few statements; and writes one audit event for the
 *   import (`faq_import`, `faq.items_imported`) when it created anything.
 */

import type { z } from "zod";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { parseCsv } from "./csv.js";
import {
  faqAuthorRef,
  faqCallerReason,
  normalizeQuestion,
  requireFaqMinimum,
  type FaqCaller,
} from "./policy.js";
import {
  countActiveFaqItems,
  findLiveFaqQuestionKeys,
  insertFaqItems,
  insertFaqVersions,
  lockFaqOrganization,
} from "./repository.js";
import {
  checkFaqInput,
  faqImportSchema,
  faqItemCreateSchema,
  type FaqImportBody,
} from "./schemas.js";

export type { FaqImportBody } from "./schemas.js";

export interface FaqImportLine {
  /** 1-based: the line of the text where the record starts, or the position in the list. */
  line: number;
  outcome: "created" | "skipped_duplicate" | "rejected";
  item_id: string | null;
  /** Why it was rejected: the field and the rule. Null otherwise. */
  error: string | null;
}

/** The fields of one item to create, as the creation of one item would store them. */
export interface FaqImportItem {
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

/** One line of an import, judged alone. */
export type FaqImportCandidate =
  | { line: number; outcome: "accepted"; questionKey: string; input: FaqImportItem }
  | { line: number; outcome: "rejected"; error: string };

export interface FaqImportOutcome {
  created: number;
  skipped: number;
  rejected: number;
  lines: FaqImportLine[];
}

const CSV_COLUMNS = ["question", "answer", "category", "keywords", "sensitive"] as const;
type CsvColumn = (typeof CSV_COLUMNS)[number];

// ----- Reading -----

/** The first issue as "field: rule"; an issue of the whole entry is named `item`. */
function describeIssue(issue: z.ZodError["issues"][number] | undefined): string {
  if (!issue) return "item: invalid";
  const field = issue.path.length > 0 ? issue.path.map(String).join(".") : "item";
  return `${field}: ${issue.message}`;
}

/** Judges one entry with the rules of the creation of one item. */
function judge(line: number, entry: unknown): FaqImportCandidate {
  const parsed = faqItemCreateSchema.safeParse(entry);
  if (!parsed.success) {
    return { line, outcome: "rejected", error: describeIssue(parsed.error.issues[0]) };
  }
  const v = parsed.data;
  return {
    line,
    outcome: "accepted",
    questionKey: normalizeQuestion(v.question),
    input: {
      question: v.question,
      answer: v.answer ?? null,
      category: v.category ?? null,
      keywords: v.keywords ?? [],
      sensitive: v.sensitive ?? false,
    },
  };
}

function checkLineCount(count: number, maxItems: number): void {
  if (count === 0) throw errors.invalidInput("The import has no line", { lines: 0 });
  if (count > maxItems) {
    throw errors.invalidInput(`The import has ${count} lines; the limit is ${maxItems}`, {
      limit: maxItems,
      lines: count,
    });
  }
}

/** The column of each header cell, or the refusal of the whole request. */
function readHeader(cells: readonly string[]): CsvColumn[] {
  const columns: CsvColumn[] = [];
  for (const cell of cells) {
    const name = cell.trim().toLowerCase();
    if (!(CSV_COLUMNS as readonly string[]).includes(name)) {
      throw errors.invalidInput(`CSV header: unknown column "${name}"`, { column: name });
    }
    if (columns.includes(name as CsvColumn)) {
      throw errors.invalidInput(`CSV header: the column "${name}" is repeated`, { column: name });
    }
    columns.push(name as CsvColumn);
  }
  if (!columns.includes("question")) {
    throw errors.invalidInput('CSV header: the column "question" is missing', {
      column: "question",
    });
  }
  return columns;
}

/** One CSV record as a creation's body, or why it cannot be one. */
function csvEntry(
  columns: readonly CsvColumn[],
  cells: readonly string[],
): { entry: Record<string, unknown> } | { error: string } {
  if (cells.length > columns.length) {
    return { error: `line: has ${cells.length} cells; the header has ${columns.length}` };
  }
  const entry: Record<string, unknown> = {};
  for (const [index, column] of columns.entries()) {
    const cell = cells[index] ?? "";
    const empty = cell.trim() === "";
    switch (column) {
      case "question":
        entry["question"] = cell;
        break;
      case "answer":
      case "category":
        entry[column] = empty ? null : cell;
        break;
      case "keywords":
        entry["keywords"] = cell
          .split(";")
          .map((k) => k.trim())
          .filter((k) => k.length > 0);
        break;
      case "sensitive": {
        const value = cell.trim().toLowerCase();
        if (value === "true") entry["sensitive"] = true;
        else if (value === "false" || value === "") entry["sensitive"] = false;
        else return { error: "sensitive: must be true, false or empty" };
        break;
      }
    }
  }
  return { entry };
}

function readCsv(content: string, maxItems: number): FaqImportCandidate[] {
  const records = parseCsv(content);
  const header = records[0];
  if (!header) throw errors.invalidInput("CSV: the text has no header", { lines: 0 });
  const columns = readHeader(header.cells);

  const data = records.slice(1).filter((r) => r.cells.some((cell) => cell.trim() !== ""));
  checkLineCount(data.length, maxItems);

  return data.map((record) => {
    const read = csvEntry(columns, record.cells);
    if ("error" in read) return { line: record.line, outcome: "rejected", error: read.error };
    return judge(record.line, read.entry);
  });
}

/** Pure: the lines of an import body, each already judged (duplicates are not judged here). */
export function readImport(body: FaqImportBody, maxItems: number): FaqImportCandidate[] {
  if (body.format === "csv") return readCsv(body.content, maxItems);
  checkLineCount(body.items.length, maxItems);
  return body.items.map((entry, index) => judge(index + 1, entry));
}

// ----- Importing -----

/**
 * Imports the lines of `body` into the organization's FAQ; see the header
 * of this file. Returns the counts and the outcome of every line, in order.
 */
export async function importItems(
  organizationId: string,
  body: FaqImportBody,
  caller: FaqCaller,
): Promise<FaqImportOutcome> {
  requireFaqMinimum(caller, "import");
  const checked = checkFaqInput(faqImportSchema, body);
  const candidates = readImport(checked, env().FAQ_IMPORT_MAX_ITEMS);
  const author = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    if (!(await lockFaqOrganization(tx, organizationId))) {
      throw errors.notFound("Organization", organizationId);
    }

    const keys = [
      ...new Set(candidates.flatMap((c) => (c.outcome === "accepted" ? [c.questionKey] : []))),
    ];
    const existing = await findLiveFaqQuestionKeys(tx, organizationId, keys);

    const seen = new Set<string>();
    const lines: FaqImportLine[] = [];
    const toCreate: Array<{ itemId: string; versionId: string; item: FaqImportItem; key: string }> =
      [];
    for (const c of candidates) {
      if (c.outcome === "rejected") {
        lines.push({ line: c.line, outcome: "rejected", item_id: null, error: c.error });
        continue;
      }
      if (existing.has(c.questionKey) || seen.has(c.questionKey)) {
        lines.push({ line: c.line, outcome: "skipped_duplicate", item_id: null, error: null });
        continue;
      }
      seen.add(c.questionKey);
      const itemId = uuidv7();
      toCreate.push({ itemId, versionId: uuidv7(), item: c.input, key: c.questionKey });
      lines.push({ line: c.line, outcome: "created", item_id: itemId, error: null });
    }

    const outcome: FaqImportOutcome = {
      created: toCreate.length,
      skipped: lines.filter((l) => l.outcome === "skipped_duplicate").length,
      rejected: lines.filter((l) => l.outcome === "rejected").length,
      lines,
    };
    if (toCreate.length === 0) return outcome;

    const limit = env().FAQ_MAX_ITEMS_PER_ORGANIZATION;
    const count = await countActiveFaqItems(tx, organizationId);
    if (count + toCreate.length > limit) throw errors.faqItemLimit(limit);

    await insertFaqItems(
      tx,
      organizationId,
      toCreate.map((c) => ({ id: c.itemId, source: "import" as const, createdBy: author })),
    );
    await insertFaqVersions(
      tx,
      organizationId,
      toCreate.map((c) => ({
        id: c.versionId,
        itemId: c.itemId,
        number: 1,
        state: "draft" as const,
        fields: {
          question: c.item.question,
          questionKey: c.key,
          answer: c.item.answer,
          category: c.item.category,
          keywords: [...c.item.keywords],
          sensitive: c.item.sensitive,
        },
        createdBy: author,
      })),
    );

    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_import",
        entityId: null,
        action: "faq.items_imported",
        reason: faqCallerReason(caller),
        before: null,
        after: {
          created: outcome.created,
          skipped: outcome.skipped,
          rejected: outcome.rejected,
          item_ids: toCreate.map((c) => c.itemId),
        },
      },
      caller.author,
    );
    return outcome;
  });
}
