/**
 * The calls the backend makes to Clerk's Backend API (ADR-013), with plain
 * `fetch` (no Clerk SDK):
 *
 *  - `createInvitation`: `POST {base}/v1/invitations`, an application
 *    invitation (Clerk sends the e-mail). The body carries the e-mail
 *    address, the membership id in `public_metadata` (never a name or an
 *    e-mail there), `notify: true`, `ignore_existing: true` (a resend and an
 *    address that already has a login are not refused) and, when configured,
 *    `redirect_url`.
 *  - `revokeInvitation`: `POST {base}/v1/invitations/{id}/revoke`.
 *  - `getUser`: `GET {base}/v1/users/{id}`, read with `readClerkUser`.
 *  - `deleteUser`: `DELETE {base}/v1/users/{id}`, the login of a person whose
 *    account was deleted here. Any 2xx is `deleted` (the answer's body is not
 *    read), and a 404 is `already_gone`: the user is not there, which is what
 *    was asked. Only this call reads a 404 so; for every other it is a
 *    failure.
 *
 * Authenticated with `Authorization: Bearer <secret key>`. The base URL comes
 * from `CLERK_API_BASE_URL` (default `https://api.clerk.com`), so tests and
 * local runs point at a fake Clerk.
 *
 * A failure is reduced to a short code before it leaves this file
 * (`ClerkApiError.code`): `timeout`, `network`, `rate_limited` (429, with
 * `Retry-After` in seconds when Clerk gives it), `http_4xx`, `http_5xx`, and
 * `invalid_response` (a 2xx answer that is not what the documentation says).
 * The caught error is never rethrown, wrapped as `cause` or logged, and the
 * key, the URL and the answer's body never reach an error. Nothing here logs.
 */

import { env, type Env } from "@/config/env.js";

/** How long one call to Clerk may take. */
export const CLERK_API_TIMEOUT_MS = 10_000;

export const CLERK_FAILURE_CODES = [
  "timeout",
  "network",
  "rate_limited",
  "http_4xx",
  "http_5xx",
  "invalid_response",
] as const;
export type ClerkFailureCode = (typeof CLERK_FAILURE_CODES)[number];

/** A call to Clerk that failed, by its short code only. */
export class ClerkApiError extends Error {
  public readonly code: ClerkFailureCode;
  /** Seconds Clerk asked to wait (429 with `Retry-After`), or null. */
  public readonly retryAfterSeconds: number | null;

  constructor(code: ClerkFailureCode, retryAfterSeconds: number | null = null) {
    super(`Clerk API request failed: ${code}`);
    this.name = "ClerkApiError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The short code of any failure of a Clerk call (an unexpected error is `network`). */
export function clerkFailureCode(err: unknown): ClerkFailureCode {
  return err instanceof ClerkApiError ? err.code : "network";
}

/** An application invitation as Clerk answers it (the fields this backend reads). */
export interface ClerkInvitation {
  id: string;
  /** `pending`, `accepted`, `revoked` or `expired`. */
  status: string;
}

/** One e-mail address of a Clerk user. */
export interface ClerkEmailAddress {
  id: string;
  emailAddress: string;
  /** `verified`, `unverified`, ... or null when Clerk gives none. */
  verificationStatus: string | null;
}

/** A Clerk user, as this backend reads it (the API answer and the webhook's `data`). */
export interface ClerkUser {
  id: string;
  firstName: string | null;
  lastName: string | null;
  primaryEmailAddressId: string | null;
  emailAddresses: ClerkEmailAddress[];
}

export interface ClerkClient {
  createInvitation(input: {
    emailAddress: string;
    membershipId: string;
    redirectUrl?: string;
  }): Promise<ClerkInvitation>;
  revokeInvitation(invitationId: string): Promise<void>;
  getUser(userId: string): Promise<ClerkUser>;
}

/** What deleting a user did: deleted now, or there was none to delete. */
export type ClerkUserDeletion = "deleted" | "already_gone";

/**
 * The deletion of a user, a part of its own: only the deletion of an account
 * takes it (`account-sweep.ts`), and nothing that invites or looks a login up
 * can reach it.
 */
export interface ClerkUserDeleter {
  /** Deletes the user; `already_gone` when Clerk has no such user (its 404). */
  deleteUser(userId: string): Promise<ClerkUserDeletion>;
}

/** Every call this backend makes to Clerk. */
export type ClerkApi = ClerkClient & ClerkUserDeleter;

/** What `call` resolves with for a 404 the caller asked to be told about. */
const NOT_FOUND = Symbol("clerk: not found");

export interface ClerkClientConfig {
  secretKey: string;
  baseUrl: string;
  timeoutMs?: number;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Reads a Clerk user object (snake_case, as the Backend API and the webhook
 * send it). Null when it has no id. Addresses without an id or a text are
 * left out.
 */
export function readClerkUser(data: unknown): ClerkUser | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  const id = text(d["id"]);
  if (!id) return null;
  const raw = Array.isArray(d["email_addresses"]) ? (d["email_addresses"] as unknown[]) : [];
  const emailAddresses: ClerkEmailAddress[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const addressId = text(e["id"]);
    const address = typeof e["email_address"] === "string" ? e["email_address"].trim() : "";
    if (!addressId || address.length === 0) continue;
    const verification = e["verification"];
    const status =
      typeof verification === "object" && verification !== null
        ? text((verification as Record<string, unknown>)["status"])
        : null;
    emailAddresses.push({ id: addressId, emailAddress: address, verificationStatus: status });
  }
  return {
    id,
    firstName: text(d["first_name"]),
    lastName: text(d["last_name"]),
    primaryEmailAddressId: text(d["primary_email_address_id"]),
    emailAddresses,
  };
}

/**
 * The user's primary e-mail (the address whose id is
 * `primary_email_address_id`) and whether Clerk verified it. Null when the
 * user has no primary address.
 */
export function primaryEmailOf(user: ClerkUser): { email: string; verified: boolean } | null {
  if (!user.primaryEmailAddressId) return null;
  const primary = user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId);
  if (!primary) return null;
  return { email: primary.emailAddress, verified: primary.verificationStatus === "verified" };
}

function failureOfThrown(err: unknown): ClerkFailureCode {
  const name = typeof err === "object" && err !== null && "name" in err ? err.name : undefined;
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
}

function retryAfterOf(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (raw === null) return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** A client for this key and base URL. */
export function createClerkClient(config: ClerkClientConfig): ClerkApi {
  const base = config.baseUrl.replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? CLERK_API_TIMEOUT_MS;

  /**
   * One call; resolves with the parsed JSON of a 2xx answer (or null when
   * `readBody` is false). With `notFoundIsAnAnswer`, a 404 resolves with
   * `NOT_FOUND` instead of failing.
   */
  async function call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: Record<string, unknown> | undefined,
    readBody: boolean,
    notFoundIsAnAnswer = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.secretKey}`,
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ClerkApiError(failureOfThrown(err));
    }

    if (response.status < 200 || response.status > 299) {
      response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && notFoundIsAnAnswer) return NOT_FOUND;
      if (response.status === 429) throw new ClerkApiError("rate_limited", retryAfterOf(response));
      if (response.status >= 500) throw new ClerkApiError("http_5xx");
      throw new ClerkApiError("http_4xx");
    }
    if (!readBody) {
      response.body?.cancel().catch(() => undefined);
      return null;
    }
    try {
      return (await response.json()) as unknown;
    } catch (err) {
      const code = failureOfThrown(err);
      throw new ClerkApiError(code === "timeout" ? "timeout" : "invalid_response");
    }
  }

  return {
    async createInvitation(input) {
      const answer = await call(
        "POST",
        "/v1/invitations",
        {
          email_address: input.emailAddress,
          public_metadata: { membership_id: input.membershipId },
          notify: true,
          ignore_existing: true,
          ...(input.redirectUrl !== undefined ? { redirect_url: input.redirectUrl } : {}),
        },
        true,
      );
      const a = (typeof answer === "object" && answer !== null ? answer : {}) as Record<
        string,
        unknown
      >;
      const id = text(a["id"]);
      if (!id) throw new ClerkApiError("invalid_response");
      return { id, status: text(a["status"]) ?? "pending" };
    },

    async revokeInvitation(invitationId) {
      await call("POST", `/v1/invitations/${encodeURIComponent(invitationId)}/revoke`, {}, false);
    },

    async getUser(userId) {
      const answer = await call("GET", `/v1/users/${encodeURIComponent(userId)}`, undefined, true);
      const user = readClerkUser(answer);
      if (!user) throw new ClerkApiError("invalid_response");
      return user;
    },

    async deleteUser(userId) {
      const answer = await call(
        "DELETE",
        `/v1/users/${encodeURIComponent(userId)}`,
        undefined,
        false,
        true,
      );
      return answer === NOT_FOUND ? "already_gone" : "deleted";
    },
  };
}

/** The client of the configured Clerk, or null when `CLERK_SECRET_KEY` is not set. */
export function clerkClientFromEnv(
  cfg: Pick<Env, "CLERK_SECRET_KEY" | "CLERK_API_BASE_URL"> = env(),
): ClerkApi | null {
  if (!cfg.CLERK_SECRET_KEY) return null;
  return createClerkClient({ secretKey: cfg.CLERK_SECRET_KEY, baseUrl: cfg.CLERK_API_BASE_URL });
}
