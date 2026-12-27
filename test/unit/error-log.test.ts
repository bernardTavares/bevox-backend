/**
 * Unit — what may be logged or stored of an error (src/shared/error-log.ts):
 *
 *  - `errorForLog`: the class, the short codes, the database's SQLSTATE and
 *    names, the frames of the stack and the same of the causes; never a
 *    message, and never another property of the error (a statement, its
 *    parameters, a `detail`, a command and its arguments);
 *  - an `AppError`: its own code, status and details, and its cause reduced
 *    like any other error;
 *  - `errorSummary`: the same in one line;
 *  - `scrubErrorEvent`: an event of the error tracker loses every error's
 *    message, and keeps an `AppError`'s own;
 *  - no place in `src/` hands a caught error to a log line, or keeps its
 *    message, without going through here.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";

import { errorForLog, errorSummary, scrubErrorEvent } from "@/shared/error-log.js";
import { AppError, errors } from "@/shared/errors.js";

// A person's data, as it travels in the errors of the libraries.
const NAME = "Secret Example Name";
const EMAIL = "secret.person@example.com";
const LOGIN = "user_test_secret_login";
const STATEMENT = "insert into people (id, name, email, clerk_user_id) values ($1, $2, $3, $4)";

class DatabaseError extends Error {}

/** The driver's error of a unique violation: the message, the detail and the where carry values. */
function databaseError(over: Record<string, unknown> = {}): Error {
  return Object.assign(
    new DatabaseError(`duplicate key value violates unique constraint "people_email_lower_uniq"`),
    {
      name: "error",
      severity: "ERROR",
      code: "23505",
      detail: `Key (lower(email))=(${EMAIL}) already exists.`,
      where: `SQL statement with ${NAME}`,
      hint: `try another than ${EMAIL}`,
      internalQuery: `select '${EMAIL}'`,
      schema: "public",
      table: "people",
      column: "email",
      constraint: "people_email_lower_uniq",
      file: "nbtinsert.c",
      line: "666",
      routine: "_bt_check_unique",
      ...over,
    },
  );
}

function failedQuery(cause: Error = databaseError()): Error {
  return new DrizzleQueryError(STATEMENT, ["an-id", NAME, EMAIL, LOGIN], cause);
}

function expectNothingPersonal(value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const personal of [NAME, EMAIL, LOGIN, "Secret", "secret.person", "insert into"]) {
    expect(text).not.toContain(personal);
  }
}

describe("errorForLog", () => {
  it("a failed query: the class, the SQLSTATE and the names; no statement, parameter, detail or message", () => {
    const said = errorForLog(failedQuery());
    expectNothingPersonal(said);
    expect(said).toMatchObject({
      type: "DrizzleQueryError",
      sqlstate: "23505",
      constraint: "people_email_lower_uniq",
      table: "people",
      column: "email",
      schema: "public",
      routine: "_bt_check_unique",
      cause: {
        type: "DatabaseError",
        code: "23505",
        sqlstate: "23505",
        constraint: "people_email_lower_uniq",
        table: "people",
      },
    });
    // Only the keys it is meant to have: nothing else of the error is copied.
    expect(Object.keys(said).sort()).toEqual(
      [
        "cause",
        "column",
        "constraint",
        "routine",
        "schema",
        "sqlstate",
        "stack",
        "table",
        "type",
      ].sort(),
    );
    expect(Object.keys(said.cause!).sort()).toEqual(
      [
        "code",
        "column",
        "constraint",
        "routine",
        "schema",
        "sqlstate",
        "stack",
        "table",
        "type",
      ].sort(),
    );
  });

  it("the stack: the class, then the frames, and never the message's lines", () => {
    const said = errorForLog(failedQuery());
    const lines = said.stack!.split("\n");
    expect(lines[0]).toBe("DrizzleQueryError");
    expect(lines.length).toBeGreaterThan(1);
    for (const frame of lines.slice(1)) expect(frame).toMatch(/^\s+at\s/);
    // The driver's message has two lines (the statement, then the parameters).
    expect(said.stack).not.toContain("params:");
    expect(errorForLog(new Error("line one\nline two\n    at a fake frame")).stack).not.toContain(
      "line",
    );
  });

  it("a name that does not look like one is left out: a value never passes as a name", () => {
    const said = errorForLog(
      databaseError({ table: `people where email = '${EMAIL}'`, constraint: `${NAME}` }),
    );
    expect(said.sqlstate).toBe("23505");
    expect(said.table).toBeUndefined();
    expect(said.constraint).toBeUndefined();
    expectNothingPersonal(said);
  });

  it("a code that is not one short token is left out", () => {
    expect(errorForLog(Object.assign(new Error("x"), { code: "ECONNREFUSED" })).code).toBe(
      "ECONNREFUSED",
    );
    expect(errorForLog(Object.assign(new Error("x"), { code: "ERR_JWKS_TIMEOUT" })).code).toBe(
      "ERR_JWKS_TIMEOUT",
    );
    for (const code of [`failed for ${EMAIL}`, "two words", "x".repeat(65), 42, { a: 1 }]) {
      expect(errorForLog(Object.assign(new Error("x"), { code })).code).toBeUndefined();
    }
  });

  it("five characters are a SQLSTATE only on a database error", () => {
    const notDatabase = errorForLog(
      Object.assign(new Error("x"), { code: "EPIPE", table: "people" }),
    );
    expect(notDatabase).toMatchObject({ type: "Error", code: "EPIPE" });
    expect(notDatabase.sqlstate).toBeUndefined();
    expect(notDatabase.table).toBeUndefined();
  });

  it("the class is the constructor's, never a text the error carries", () => {
    expect(errorForLog(new TypeError(`bad ${EMAIL}`)).type).toBe("TypeError");
    // The driver sets `name` to "error": the class still says what it is.
    expect(errorForLog(databaseError()).type).toBe("DatabaseError");
    expect(errorForLog(Object.assign(new Error("x"), { name: `oops ${EMAIL}` })).type).toBe(
      "Error",
    );
    // A plain error or object that a library only named: that name, when it is a token.
    expect(errorForLog(Object.assign(new Error(EMAIL), { name: "ReplyError" })).type).toBe(
      "ReplyError",
    );
    expect(errorForLog({ name: "ReplyError", message: EMAIL, command: { args: [EMAIL] } })).toEqual(
      { type: "ReplyError" },
    );
    expect(errorForLog({ name: `not a token ${EMAIL}` })).toEqual({ type: "Object" });
    // A class that names its instances apart keeps both.
    expect(errorForLog(new DOMException(`aborted ${EMAIL}`, "TimeoutError"))).toMatchObject({
      type: "DOMException",
      name: "TimeoutError",
    });
  });

  it("an HTTP status the error carries is kept", () => {
    expect(errorForLog(Object.assign(new Error("x"), { statusCode: 503 })).status).toBe(503);
    expect(errorForLog(Object.assign(new Error("x"), { status: 429 })).status).toBe(429);
    for (const status of [0, 99, 600, 200.5, "500"]) {
      expect(errorForLog(Object.assign(new Error("x"), { status })).status).toBeUndefined();
    }
  });

  it("what is thrown is not always an error: its kind, never its text", () => {
    expect(errorForLog(`text with ${EMAIL}`)).toEqual({ type: "string" });
    expect(errorForLog(undefined)).toEqual({ type: "undefined" });
    expect(errorForLog(null)).toEqual({ type: "null" });
    expect(errorForLog(42)).toEqual({ type: "number" });
    expectNothingPersonal(errorForLog({ email: EMAIL, name: NAME, nested: { login: LOGIN } }));
  });

  it("the causes are followed a few levels, and a loop does not hang", () => {
    let chain: Error = new Error("innermost");
    for (let i = 0; i < 10; i++) chain = new Error(`level ${i}`, { cause: chain });
    let depth = 0;
    for (let at = errorForLog(chain).cause; at !== undefined; at = at.cause) depth++;
    expect(depth).toBe(4);

    const loop = new Error("loop") as Error & { cause?: unknown };
    loop.cause = loop;
    expect(errorForLog(loop).type).toBe("Error");
  });

  it("the nearest database error in the chain gives the names at the top", () => {
    const said = errorForLog(
      new Error("outer", { cause: new Error("middle", { cause: failedQuery() }) }),
    );
    expect(said).toMatchObject({ type: "Error", sqlstate: "23505", table: "people" });
    expectNothingPersonal(said);
  });
});

describe("errorForLog: this code's own errors", () => {
  it("an AppError: its code, its status and its details, and no message", () => {
    const said = errorForLog(errors.teamInvalidState("last_owner", { membership_id: "an-id" }));
    expect(said).toMatchObject({
      type: "AppError",
      code: "TEAM_INVALID_STATE",
      status: 409,
      details: { reason: "last_owner", membership_id: "an-id" },
    });
    expect(Object.keys(said).sort()).toEqual(["code", "details", "stack", "status", "type"]);
  });

  it("its cause is reduced like any other error", () => {
    const said = errorForLog(errors.upstreamUnavailable(failedQuery(), { dependency: "database" }));
    expectNothingPersonal(said);
    expect(said).toMatchObject({
      type: "AppError",
      code: "UPSTREAM_UNAVAILABLE",
      status: 502,
      details: { dependency: "database" },
      sqlstate: "23505",
      cause: { type: "DrizzleQueryError", cause: { type: "DatabaseError", code: "23505" } },
    });
  });

  it("an error of another class never gets its details kept", () => {
    const foreign = Object.assign(new Error("x"), { details: { email: EMAIL }, httpStatus: 500 });
    expect(errorForLog(foreign).details).toBeUndefined();
    expectNothingPersonal(errorForLog(foreign));
  });
});

describe("errorSummary", () => {
  it("is one line: the class and code of each error of the chain, then the database's names", () => {
    expect(errorSummary(failedQuery())).toBe(
      "DrizzleQueryError <- DatabaseError 23505 constraint=people_email_lower_uniq table=people column=email schema=public routine=_bt_check_unique",
    );
    expect(errorSummary(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe(
      "TypeError <- Object ECONNREFUSED",
    );
    expect(errorSummary(`text with ${EMAIL}`)).toBe("string");
    expectNothingPersonal(errorSummary(failedQuery()));
  });
});

describe("scrubErrorEvent", () => {
  const event = (values: Array<{ type: string; value: string }>, message?: string) => ({
    ...(message === undefined ? {} : { message }),
    exception: { values },
    tags: { kept: "as it is" },
  });

  it("a failed query on its way to the tracker loses the statement and the parameters", () => {
    const error = failedQuery();
    // The tracker lists the cause first and the error itself last.
    const sent = scrubErrorEvent(
      event([
        { type: "error", value: error.cause instanceof Error ? error.cause.message : "" },
        { type: "Error", value: error.message },
      ]),
      error,
    );
    expectNothingPersonal(sent);
    expect(sent.exception.values.map((v) => v.value)).toEqual([
      "DatabaseError 23505 constraint=people_email_lower_uniq table=people column=email schema=public routine=_bt_check_unique",
      errorSummary(error),
    ]);
    expect(sent.tags).toEqual({ kept: "as it is" });
  });

  it("an AppError keeps its own text, and its cause loses its message", () => {
    const error = errors.internal("the person could not be stored", failedQuery());
    const sent = scrubErrorEvent(
      event([
        { type: "error", value: "duplicate key" },
        { type: "Error", value: failedQuery().message },
        { type: "AppError", value: error.message },
      ]),
      error,
    );
    expectNothingPersonal(sent);
    expect(sent.exception.values.at(-1)!.value).toBe("the person could not be stored");
  });

  it("the event's own message goes when it repeats an error's", () => {
    const error = failedQuery();
    const sent = scrubErrorEvent(
      event([{ type: "Error", value: error.message }], error.message),
      error,
    );
    expectNothingPersonal(sent);
    expect(sent.message).toBe(sent.exception.values[0]!.value);
  });

  it("an event with more errors than the chain has, or without the error: nothing of a message is left", () => {
    const sent = scrubErrorEvent(
      event([
        { type: "Error", value: `unknown ${EMAIL}` },
        { type: "Error", value: `Failed query: ${STATEMENT} params: ${NAME}` },
      ]),
      undefined,
    );
    expectNothingPersonal(sent);
    expect(sent.exception.values.map((v) => v.value)).toEqual([
      "[message not sent]",
      "[message not sent]",
    ]);
    // An event with no error at all is returned as it is.
    expect(scrubErrorEvent({ message: "a plain message" }, undefined)).toEqual({
      message: "a plain message",
    });
  });

  it("an AppError made by hand passes for one only with its whole shape", () => {
    const forged = { name: "AppError", message: `leak ${EMAIL}` };
    const sent = scrubErrorEvent(event([{ type: "AppError", value: forged.message }]), forged);
    expectNothingPersonal(sent);
    expect(new AppError({ code: "INTERNAL", message: "x" }).name).toBe("AppError");
  });
});

// ---------------------------------------------------------------------------
// No place in src/ goes around the function
// ---------------------------------------------------------------------------

const SRC = join(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

/** The code of a file without its comments: a comment may quote what the code must not do. */
function codeOf(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/** A caught error's usual names. */
const CAUGHT = "(?:err|error|e|ex|cause|reason)";

describe("no caught error reaches a log line, a stored text or an answer as it is", () => {
  const files = sourceFiles(SRC).filter((path) => !path.endsWith(join("types", "api.ts")));

  /** Every line of `src/` that matches, as `file:line`. */
  function found(pattern: RegExp, allowed: readonly string[] = []): string[] {
    const hits: string[] = [];
    for (const path of files) {
      const name = relative(SRC, path).split("\\").join("/");
      if (allowed.includes(name)) continue;
      codeOf(path)
        .split("\n")
        .forEach((line, index) => {
          if (pattern.test(line)) hits.push(`${name}:${index + 1}: ${line.trim()}`);
        });
    }
    return hits;
  }

  it("reads the sources it means to read", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((path) => path.endsWith(join("bootstrap", "error-handler.ts")))).toBe(true);
  });

  it("no log object carries the error itself: `{ err }`, `{ err: e }`, `{ error }`", () => {
    // `err` (or `error`) as a shorthand property of an object (not of a
    // statement's `${…}`), or given a caught error as it is.
    const shorthand = /(?<!\$)\{(?:[^{}]*,)?\s*(?:err|error)\s*[,}]/;
    const assigned = new RegExp(`\\b(?:err|error)\\s*:\\s*${CAUGHT}\\s*[,}]`);
    expect(found(shorthand)).toEqual([]);
    expect(found(assigned)).toEqual([]);
  });

  it("no text is made of a caught error's message", () => {
    const message = new RegExp(`\\b${CAUGHT}(?:\\s+as\\s+\\w+\\))?\\.message\\b`);
    const stringified = new RegExp(`\\bString\\(\\s*${CAUGHT}\\s*\\)`);
    // The places that may: each reads an error this code wrote, or one that
    // comes from neither the database, the cache nor another service.
    const own = [
      // The error handler answers with an AppError's own message.
      "bootstrap/error-handler.ts",
      "plugins/organization-scope.ts",
      // A command line prints an AppError's own message, or its arguments' parser's.
      "modules/team/cli.ts",
      "modules/partners/cli.ts",
      // A staff token checked with a local secret: the library's fixed text.
      "plugins/staff-auth.ts",
      // The staff's diagnosis of the gateway's key, read from the local configuration.
      "modules/channels/metaapi/routes.ts",
      // The start of the process prints a configuration error, which names variables only.
      "index.ts",
    ];
    expect(found(message, own)).toEqual([]);
    expect(found(stringified, own)).toEqual([]);
  });
});
