/**
 * The one HTTP call both senders make: a POST that reads only the status.
 *
 * The URL may hold a secret (the Telegram bot token is in its path), so a
 * failure is reduced to a short code before it leaves this function: the
 * caught error is never rethrown, wrapped as `cause` or logged. Nothing here
 * logs.
 */

import { AlertSendError } from "./types.js";

export const DEFAULT_ALERT_SEND_TIMEOUT_MS = 5_000;

export interface AlertPostRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

function summarize(err: unknown): string {
  const name = typeof err === "object" && err !== null && "name" in err ? err.name : undefined;
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
}

/** Resolves on a 2xx answer; rejects with AlertSendError otherwise. */
export async function postAlert(request: AlertPostRequest): Promise<void> {
  let response: Response | undefined;
  let failure: string | undefined;
  try {
    response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch (err) {
    failure = summarize(err);
  }
  if (response === undefined) throw new AlertSendError(failure ?? "network");

  // Only the status is read; the body is discarded.
  response.body?.cancel().catch(() => undefined);

  if (response.status < 200 || response.status > 299) {
    throw new AlertSendError(`HTTP ${response.status}`);
  }
}
