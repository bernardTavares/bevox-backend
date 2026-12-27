/**
 * What a log line, a stored failure or an error tracker may say of an error:
 * `errorForLog`, the one function every such place goes through.
 *
 * Why: an error this code did not write carries whatever its author put in
 * it. The database driver's is the worst case: its message is the whole
 * statement followed by every parameter (`Failed query: … params: …`), so a
 * failed write of a person is that person's name, e-mail and login id in the
 * log; the Postgres error under it adds a `detail` with the row's values; a
 * Redis client's error carries the command with its arguments; an HTTP
 * client's may carry a URL or a body. A logger's redaction is by field name
 * and never looks inside a message, so the only safe rule is not to hand it
 * the message at all.
 *
 * What is kept is what an operator needs to find the problem, and nothing a
 * caller could have typed:
 *
 *  - `type`: the error's class (`DrizzleQueryError`, `DatabaseError`,
 *    `ReplyError`, `TypeError`, ...), and `name` when the error's own name
 *    says more than its class (`DOMException` named `TimeoutError`);
 *  - `code`: its own short code, when it is one token (a SQLSTATE, a Node
 *    errno such as `ECONNREFUSED`, a library's `ERR_…`); `status`, an HTTP
 *    status it carries;
 *  - for a database error, from the nearest one in the chain of causes:
 *    `sqlstate` and the names `constraint`, `table`, `column`, `schema` and
 *    `routine`. Names of the schema only, each checked to look like one;
 *    never `detail`, `where`, the statement or its parameters;
 *  - `stack`: the class and the frames (`at …` lines), without the message;
 *  - `cause`: the same of the error's cause, a few levels deep.
 *
 * Never kept: `message`, and any other property of the error.
 *
 * An `AppError` is this code's own: its `code`, HTTP status and `details`
 * are what the caller is answered with, so they are kept, and its message is
 * the log line's own text (the error handler writes it there). Its cause is
 * reduced like any other error, so an `AppError` wrapping a driver's error
 * says no more than the driver's class and codes. An `AppError` must not be
 * built from another error's message: that would put the message back.
 *
 * `errorSummary` is the same in one line, for a place that keeps a text (a
 * stored failure, a health answer). `scrubErrorEvent` applies it to an event
 * on its way to the error tracker.
 *
 * No import from the application: the tracker's bootstrap loads this file
 * before anything else.
 */

/** How deep the chain of causes is followed. */
const MAX_CAUSES = 4;
/** How many frames of a stack are kept. */
const MAX_FRAMES = 40;

/** A short code: one token, nothing a sentence or a value would pass as. */
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A name of the database's schema (a constraint, a table, a column). */
const SCHEMA_NAME = /^[A-Za-z0-9_.$]{1,128}$/;
/** A SQLSTATE: five characters, digits and capitals. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The names a Postgres error may carry, as the driver exposes them. */
const DATABASE_NAMES = ["constraint", "table", "column", "schema", "routine"] as const;
type DatabaseName = (typeof DATABASE_NAMES)[number];

/** What is said of an error; see the file's comment. Never a message. */
export interface ErrorForLog extends Partial<Record<DatabaseName, string>> {
  type: string;
  /** The error's own `name`, when it says more than its class. */
  name?: string;
  code?: string;
  status?: number;
  /** An `AppError`'s own details: what the caller was answered with. */
  details?: Record<string, unknown>;
  sqlstate?: string;
  stack?: string;
  cause?: ErrorForLog;
}

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null ? (value as Fields) : null;
}

function token(value: unknown): string | undefined {
  return typeof value === "string" && TOKEN.test(value) ? value : undefined;
}

/** The names that say nothing of what an error is. */
const GENERIC = new Set(["Error", "error", "Object"]);

/** The error's own `name`, when it is one token that says something. */
function nameOf(fields: Fields): string | undefined {
  const name = token(fields["name"]);
  return name === undefined || GENERIC.has(name) ? undefined : name;
}

/**
 * The error's class: its constructor's name; for a plain `Error` or object
 * that a library only named, that name. Never a text the error carries.
 */
function typeOf(err: unknown): string {
  const fields = fieldsOf(err);
  if (fields === null) return err === null ? "null" : typeof err;
  const ctor = fields["constructor"];
  const fromClass = typeof ctor === "function" ? token(ctor.name) : undefined;
  if (fromClass !== undefined && !GENERIC.has(fromClass)) return fromClass;
  return nameOf(fields) ?? fromClass ?? "Object";
}

/** Whether this is this code's own error (`src/shared/errors.ts`), by its shape. */
function isOwnError(fields: Fields): boolean {
  return (
    fields["name"] === "AppError" &&
    typeof fields["httpStatus"] === "number" &&
    typeof fields["code"] === "string"
  );
}

function statusOf(fields: Fields): number | undefined {
  for (const key of ["httpStatus", "statusCode", "status"]) {
    const value = fields[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
      return value;
    }
  }
  return undefined;
}

/** The frames of a stack under the class: every `at …` line, and no other. */
function framesOf(type: string, fields: Fields): string | undefined {
  const stack = fields["stack"];
  if (typeof stack !== "string") return undefined;
  const frames = stack
    .split("\n")
    .filter((line) => /^\s+at\s/.test(line))
    .slice(0, MAX_FRAMES);
  return frames.length === 0 ? undefined : [type, ...frames].join("\n");
}

/** The SQLSTATE and the schema names of a database error; empty for any other. */
function databaseFieldsOf(fields: Fields): Partial<Pick<ErrorForLog, "sqlstate" | DatabaseName>> {
  const code = fields["code"];
  // The driver's error has the SQLSTATE as `code`, with a severity beside it.
  if (typeof code !== "string" || !SQLSTATE.test(code)) return {};
  if (typeof fields["severity"] !== "string" && typeof fields["routine"] !== "string") return {};
  const found: Partial<Pick<ErrorForLog, "sqlstate" | DatabaseName>> = { sqlstate: code };
  for (const name of DATABASE_NAMES) {
    const value = fields[name];
    if (typeof value === "string" && SCHEMA_NAME.test(value)) found[name] = value;
  }
  return found;
}

function describe(err: unknown, depth: number): ErrorForLog {
  const type = typeOf(err);
  const fields = fieldsOf(err);
  if (fields === null) return { type };

  const said: ErrorForLog = { type };
  // A class that names its instances apart (`DOMException`: `TimeoutError`).
  const name = nameOf(fields);
  if (name !== undefined && name !== type) said.name = name;
  const code = token(fields["code"]);
  if (code !== undefined) said.code = code;
  const status = statusOf(fields);
  if (status !== undefined) said.status = status;
  if (isOwnError(fields)) {
    const details = fieldsOf(fields["details"]);
    if (details !== null) said.details = details;
  }
  Object.assign(said, databaseFieldsOf(fields));
  const stack = framesOf(type, fields);
  if (stack !== undefined) said.stack = stack;

  const cause = fields["cause"];
  if (cause !== undefined && cause !== null && depth < MAX_CAUSES) {
    said.cause = describe(cause, depth + 1);
  }
  return said;
}

/** The database fields of the nearest database error in the chain, if any. */
function nearestDatabaseFields(said: ErrorForLog): Partial<ErrorForLog> {
  for (let at: ErrorForLog | undefined = said; at !== undefined; at = at.cause) {
    if (at.sqlstate !== undefined) {
      const found: Partial<ErrorForLog> = { sqlstate: at.sqlstate };
      for (const name of DATABASE_NAMES) if (at[name] !== undefined) found[name] = at[name];
      return found;
    }
  }
  return {};
}

/**
 * What may be logged or stored of this error: its class, its codes, the
 * database's SQLSTATE and names, the frames of its stack and the same of its
 * causes. Never its message (see the file's comment). Any value may be
 * given: what was thrown is not always an error.
 */
export function errorForLog(err: unknown): ErrorForLog {
  const said = describe(err, 0);
  return { ...said, ...nearestDatabaseFields(said) };
}

/**
 * The same in one line, without the stack: the class and code of the error
 * and of each cause, then the database's names. For a place that keeps a
 * text: a stored failure, a health answer.
 */
export function errorSummary(err: unknown): string {
  const said = errorForLog(err);
  const chain: string[] = [];
  for (let at: ErrorForLog | undefined = said; at !== undefined; at = at.cause) {
    chain.push(at.code === undefined ? at.type : `${at.type} ${at.code}`);
  }
  const names = DATABASE_NAMES.filter((name) => said[name] !== undefined).map(
    (name) => `${name}=${said[name]}`,
  );
  return [chain.join(" <- "), ...names].join(" ");
}

/** An error tracker's event, as much of it as is rewritten here. */
export interface ErrorEventLike {
  message?: string;
  exception?: { values?: Array<{ type?: string; value?: string }> };
}

/**
 * Takes every error's message out of an event on its way to the error
 * tracker, which lists the error and its causes with the outermost last:
 * each one's text becomes its summary (class and codes). An `AppError`'s own
 * text is kept: this code wrote it. The event's own message goes too when it
 * repeats an error's.
 */
export function scrubErrorEvent<T extends ErrorEventLike>(event: T, original: unknown): T {
  const chain: unknown[] = [];
  for (
    let at: unknown = original;
    at !== undefined && at !== null && chain.length <= MAX_CAUSES;
    at = fieldsOf(at)?.["cause"]
  ) {
    chain.push(at);
  }
  const values = event.exception?.values ?? [];
  const messages = new Set<string>();
  values.forEach((entry, index) => {
    if (typeof entry.value === "string") messages.add(entry.value);
    // The tracker's order is the chain's, reversed.
    const error = chain[values.length - 1 - index];
    const fields = fieldsOf(error);
    if (fields !== null && isOwnError(fields)) return;
    entry.value = error === undefined ? "[message not sent]" : errorSummary(error);
  });
  if (typeof event.message === "string" && messages.has(event.message)) {
    event.message = values.at(-1)?.value ?? "[message not sent]";
  }
  return event;
}
