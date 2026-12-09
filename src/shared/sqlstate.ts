/**
 * The SQLSTATE of a database error, looked up along its causes.
 *
 * For log lines about a failed write whose error must not be logged whole:
 * a query error carries the query parameters, which may hold content.
 */
export function sqlStateOf(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
