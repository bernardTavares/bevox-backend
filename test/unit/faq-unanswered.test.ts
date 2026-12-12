/**
 * Unit test: the FAQ's waiting line (src/modules/faq/unanswered.ts and the
 * insert of src/modules/faq/repository.ts it calls). Only the database handle
 * and the logger are replaced.
 *
 *  - one `waiting` row per search, with the organization, the execution and
 *    the conversation;
 *  - an empty list does not touch the database;
 *  - a database failure does not propagate, and what is logged carries the
 *    ids, the count and the class and SQLSTATE of the error, never the text
 *    of a search.
 *
 * All texts are invented.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeGap } from "@/integration/harness-callbacks.schema.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  execute: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({ getDb: mocks.getDb }));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => mocks.log(level, ...args)]),
    ),
}));

import { recordUnanswered } from "@/modules/faq/unanswered.js";

const ORG = "00000000-0000-7000-8000-0000000000aa";
const EXEC = "00000000-0000-7000-8000-00000000000b";
const CONVERSATION = "00000000-0000-7000-8000-0000000000cc";
const MARKER = "MARKER-credit-cards-7f3a";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const gaps: KnowledgeGap[] = [
  { mode: "tool", query: `Do you accept ${MARKER}?`, best_score: 0.41 },
  { mode: "auto", query: `Is there parking nearby? ${MARKER}`, best_score: null },
];

function input(overrides: Partial<Parameters<typeof recordUnanswered>[0]> = {}) {
  return {
    organizationId: ORG,
    executionId: EXEC,
    conversationId: CONVERSATION,
    gaps,
    ...overrides,
  };
}

/** The statement the module sent, as text and parameters. */
function sentStatement(call = 0): { sql: string; params: unknown[] } {
  const statement = mocks.execute.mock.calls[call]![0] as SQL;
  return new PgDialect().sqlToQuery(statement);
}

/** Everything the logger received, errors included, as one text. */
function everythingLogged(): string {
  const seen = new Set<unknown>();
  const text = (value: unknown): string => {
    if (value instanceof Error) {
      if (seen.has(value)) return "";
      seen.add(value);
      return [value.name, value.message, value.stack ?? "", text(value.cause)].join("\n");
    }
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "";
      seen.add(value);
      return Object.entries(value)
        .map(([key, item]) => `${key}=${text(item)}`)
        .join("\n");
    }
    return String(value);
  };
  return mocks.log.mock.calls.map((call) => call.map(text).join("\n")).join("\n");
}

beforeEach(() => {
  mocks.getDb.mockReset();
  mocks.execute.mockReset();
  mocks.log.mockReset();
  mocks.getDb.mockReturnValue({ execute: mocks.execute });
  mocks.execute.mockResolvedValue({ rows: [] });
});

describe("recordUnanswered", () => {
  it("stores one waiting row per search, with the conversation", async () => {
    await expect(recordUnanswered(input())).resolves.toBeUndefined();

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sentStatement();
    expect(sql).toMatch(/^INSERT INTO faq_unanswered\s/);
    expect(sql).toMatch(
      /\(id, organization_id, execution_id, conversation_id, mode, query_text, best_score,\s+status\)/,
    );
    // Two rows, each `waiting`.
    expect(sql.match(/'waiting'/g)).toHaveLength(2);

    expect(params).toHaveLength(14);
    const rows = [params.slice(0, 7), params.slice(7, 14)];
    expect(rows[0]!.slice(1)).toEqual([
      ORG,
      EXEC,
      CONVERSATION,
      "tool",
      `Do you accept ${MARKER}?`,
      0.41,
    ]);
    expect(rows[1]!.slice(1)).toEqual([
      ORG,
      EXEC,
      CONVERSATION,
      "auto",
      `Is there parking nearby? ${MARKER}`,
      null,
    ]);
    // Each row has its own UUIDv7 id.
    const ids = rows.map((row) => row[0] as string);
    expect(ids[0]).toMatch(UUID_V7);
    expect(ids[1]).toMatch(UUID_V7);
    expect(ids[0]).not.toBe(ids[1]);

    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("stores the rows without a conversation when there is none", async () => {
    await recordUnanswered(input({ conversationId: null, gaps: [gaps[0]!] }));

    const { sql, params } = sentStatement();
    expect(sql.match(/'waiting'/g)).toHaveLength(1);
    expect(params.slice(1)).toEqual([ORG, EXEC, null, "tool", `Do you accept ${MARKER}?`, 0.41]);
  });

  it("stores five searches in one statement", async () => {
    const five: KnowledgeGap[] = Array.from({ length: 5 }, (_unused, i) => ({
      mode: "tool",
      query: `question ${i + 1}`,
      best_score: i / 10,
    }));

    await recordUnanswered(input({ gaps: five }));

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sentStatement();
    expect(sql.match(/'waiting'/g)).toHaveLength(5);
    expect(params.filter((p) => typeof p === "string" && p.startsWith("question "))).toEqual(
      five.map((gap) => gap.query),
    );
  });

  it("does nothing on an empty list: no database handle, no query, no log", async () => {
    await expect(recordUnanswered(input({ gaps: [] }))).resolves.toBeUndefined();

    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("a database error does not propagate, and the log has no text of a search", async () => {
    // A query error quotes the statement and its parameters.
    mocks.execute.mockRejectedValueOnce(
      new Error(`Failed query: INSERT INTO faq_unanswered ... params: ${gaps[0]!.query}`),
    );

    await expect(recordUnanswered(input())).resolves.toBeUndefined();

    expect(mocks.log).toHaveBeenCalledTimes(1);
    const [level, fields, message] = mocks.log.mock.calls[0]! as [
      string,
      Record<string, unknown>,
      string,
    ];
    expect(level).toBe("error");
    expect(fields).toEqual({ organization_id: ORG, execution_id: EXEC, count: 2, error: "Error" });
    expect(message).toBe("faq: storing the unanswered searches failed");
    expect(everythingLogged()).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain("parking");
  });

  it("logs the class and the SQLSTATE of the error, so the log says why", async () => {
    class QueryError extends Error {}
    const database = Object.assign(new Error(`value too long: ${MARKER}`), { code: "23514" });
    mocks.execute.mockRejectedValueOnce(
      new QueryError(`Failed query ... params: ${MARKER}`, { cause: database }),
    );

    await expect(recordUnanswered(input())).resolves.toBeUndefined();

    expect(mocks.log.mock.calls[0]![1]).toEqual({
      organization_id: ORG,
      execution_id: EXEC,
      count: 2,
      error: "QueryError",
      sqlstate: "23514",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a database that is not there does not propagate either", async () => {
    mocks.getDb.mockImplementationOnce(() => {
      throw new Error("database client is not initialized");
    });

    await expect(recordUnanswered(input())).resolves.toBeUndefined();

    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a rejection that is not an error is logged by its type", async () => {
    mocks.execute.mockRejectedValueOnce(`plain text with ${MARKER}`);

    await expect(recordUnanswered(input())).resolves.toBeUndefined();

    expect(mocks.log.mock.calls[0]![1]).toEqual({
      organization_id: ORG,
      execution_id: EXEC,
      count: 2,
      error: "string",
    });
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("still does not throw when the log itself fails", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("connection lost"));
    mocks.log.mockImplementationOnce(() => {
      throw new Error("log stream closed");
    });

    await expect(recordUnanswered(input())).resolves.toBeUndefined();
  });
});
