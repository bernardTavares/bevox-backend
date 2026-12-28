/**
 * Unit — the Clerk Backend API client (src/modules/team/clerk-client.ts):
 *
 *  - each call: the method, the URL under the configured base, the bearer
 *    key, and the body (an invitation carries only the membership id in its
 *    public metadata, `notify`, `ignore_existing` and the redirect when set);
 *  - each failure reduced to its short code: timeout, network, 429
 *    (`rate_limited`, with `Retry-After`), 4xx, 5xx, a 2xx that is not what
 *    the documentation says (`invalid_response`);
 *  - the deletion of a user: `DELETE`, no body; any 2xx is done, and a 404 is
 *    "already gone", for this call only;
 *  - the key, the URL and the answer's body never in an error;
 *  - the base URL and the key from the variables (`clerkClientFromEnv`, and
 *    `CLERK_API_BASE_URL`'s default);
 *  - reading a Clerk user and its primary e-mail.
 *
 * `fetch` is replaced with `vi.spyOn(globalThis, "fetch")`; no network. The
 * key is obviously fake.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import { loadEnv } from "@/config/env.js";
import {
  ClerkApiError,
  clerkClientFromEnv,
  clerkFailureCode,
  createClerkClient,
  primaryEmailOf,
  readClerkUser,
} from "@/modules/team/clerk-client.js";

const KEY = "sk_test_fake_key_not_real";
const BASE = "http://127.0.0.1:9/clerk-fake";
const EMAIL = "invitee@example.com";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000aa";

let fetchSpy: MockInstance<typeof fetch>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** The URL, method, headers and body of the n-th call to fetch. */
function sent(n = 0): {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  redirect: unknown;
  signal: unknown;
} {
  const [url, init] = fetchSpy.mock.calls[n]!;
  const i = (init ?? {}) as RequestInit;
  return {
    url: String(url),
    method: String(i.method),
    headers: i.headers as Record<string, string>,
    body: typeof i.body === "string" ? (JSON.parse(i.body) as Record<string, unknown>) : null,
    redirect: i.redirect,
    signal: i.signal,
  };
}

async function failure(promise: Promise<unknown>): Promise<ClerkApiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ClerkApiError);
    const e = err as ClerkApiError;
    // Never the key, the URL or what Clerk answered.
    const text = `${e.message} ${JSON.stringify(e)} ${String(e.stack)} ${String(e.cause)}`;
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(BASE);
    expect(text).not.toContain("clerk-secret-detail");
    expect(e.cause).toBeUndefined();
    return e;
  }
  throw new Error("expected a failure");
}

const client = () => createClerkClient({ secretKey: KEY, baseUrl: `${BASE}/`, timeoutMs: 50 });

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createInvitation", () => {
  it("posts the invitation with the bearer key, the membership id only, and the redirect", async () => {
    fetchSpy.mockResolvedValue(json(200, { id: "inv_test_1", status: "pending" }));

    const invitation = await client().createInvitation({
      emailAddress: EMAIL,
      membershipId: MEMBERSHIP,
      redirectUrl: "https://console.example.com/sign-up",
    });

    expect(invitation).toEqual({ id: "inv_test_1", status: "pending" });
    const call = sent();
    expect(call.url).toBe(`${BASE}/v1/invitations`);
    expect(call.method).toBe("POST");
    expect(call.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.redirect).toBe("error");
    expect(call.signal).toBeInstanceOf(AbortSignal);
    expect(call.body).toEqual({
      email_address: EMAIL,
      public_metadata: { membership_id: MEMBERSHIP },
      notify: true,
      ignore_existing: true,
      redirect_url: "https://console.example.com/sign-up",
    });
  });

  it("sends no redirect when none is configured", async () => {
    fetchSpy.mockResolvedValue(json(200, { id: "inv_test_1", status: "pending" }));
    await client().createInvitation({ emailAddress: EMAIL, membershipId: MEMBERSHIP });
    expect(sent().body).not.toHaveProperty("redirect_url");
  });

  it("a 2xx answer without an id is invalid_response", async () => {
    fetchSpy.mockResolvedValue(json(200, { status: "pending" }));
    const err = await failure(
      client().createInvitation({ emailAddress: EMAIL, membershipId: MEMBERSHIP }),
    );
    expect(err.code).toBe("invalid_response");
  });

  it("a 2xx answer that is not JSON is invalid_response", async () => {
    fetchSpy.mockResolvedValue(new Response("not json", { status: 200 }));
    const err = await failure(
      client().createInvitation({ emailAddress: EMAIL, membershipId: MEMBERSHIP }),
    );
    expect(err.code).toBe("invalid_response");
  });
});

describe("revokeInvitation", () => {
  it("posts to the invitation's revoke path, with the id encoded", async () => {
    fetchSpy.mockResolvedValue(json(200, { id: "inv_test_1", status: "revoked" }));
    await client().revokeInvitation("inv_test/1");
    const call = sent();
    expect(call.url).toBe(`${BASE}/v1/invitations/inv_test%2F1/revoke`);
    expect(call.method).toBe("POST");
    expect(call.headers["authorization"]).toBe(`Bearer ${KEY}`);
  });
});

describe("getUser", () => {
  it("gets the user and reads its addresses and primary address", async () => {
    fetchSpy.mockResolvedValue(
      json(200, {
        id: "user_test_1",
        first_name: "Test",
        last_name: null,
        primary_email_address_id: "idn_2",
        email_addresses: [
          { id: "idn_1", email_address: "other@example.com", verification: { status: "verified" } },
          { id: "idn_2", email_address: ` ${EMAIL} `, verification: { status: "verified" } },
        ],
      }),
    );
    const user = await client().getUser("user_test_1");
    const call = sent();
    expect(call.url).toBe(`${BASE}/v1/users/user_test_1`);
    expect(call.method).toBe("GET");
    expect(call.body).toBeNull();
    expect(user.primaryEmailAddressId).toBe("idn_2");
    expect(primaryEmailOf(user)).toEqual({ email: EMAIL, verified: true });
  });

  it("an answer without an id is invalid_response", async () => {
    fetchSpy.mockResolvedValue(json(200, { object: "user" }));
    expect((await failure(client().getUser("user_test_1"))).code).toBe("invalid_response");
  });
});

describe("deleteUser", () => {
  it("deletes the user at its path, with the id encoded, the bearer key and no body", async () => {
    fetchSpy.mockResolvedValue(
      json(200, {
        object: "user",
        id: "user_test/1",
        deleted: true,
        detail: "clerk-secret-detail",
      }),
    );
    expect(await client().deleteUser("user_test/1")).toBe("deleted");
    const call = sent();
    expect(call.url).toBe(`${BASE}/v1/users/user_test%2F1`);
    expect(call.method).toBe("DELETE");
    expect(call.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(call.headers["content-type"]).toBeUndefined();
    expect(call.body).toBeNull();
    expect(call.redirect).toBe("error");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("any 2xx is deleted, whatever the body is: it is not read", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await client().deleteUser("user_test_1")).toBe("deleted");
    fetchSpy.mockResolvedValueOnce(new Response("not json at all", { status: 200 }));
    expect(await client().deleteUser("user_test_1")).toBe("deleted");
  });

  it("a 404 is no failure: the user is already gone", async () => {
    fetchSpy.mockResolvedValue(
      json(404, { errors: [{ code: "resource_not_found", message: "clerk-secret-detail" }] }),
    );
    expect(await client().deleteUser("user_test_1")).toBe("already_gone");
  });

  it("only its own 404 means gone: every other 4xx is a failure", async () => {
    for (const status of [400, 401, 403, 409, 410, 422]) {
      fetchSpy.mockResolvedValueOnce(json(status, { detail: "clerk-secret-detail" }));
      expect((await failure(client().deleteUser("user_test_1"))).code, String(status)).toBe(
        "http_4xx",
      );
    }
  });

  it("a 404 stays a failure for every other call", async () => {
    fetchSpy.mockResolvedValue(json(404, {}));
    expect((await failure(client().getUser("user_test_1"))).code).toBe("http_4xx");
    expect((await failure(client().revokeInvitation("inv_test_1"))).code).toBe("http_4xx");
  });
});

describe("failures, each reduced to a short code", () => {
  const calls = {
    createInvitation: () =>
      client().createInvitation({ emailAddress: EMAIL, membershipId: MEMBERSHIP }),
    revokeInvitation: () => client().revokeInvitation("inv_test_1"),
    getUser: () => client().getUser("user_test_1"),
    deleteUser: () => client().deleteUser("user_test_1"),
  };

  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: 429 is rate_limited, with Retry-After in seconds`, async () => {
      fetchSpy.mockResolvedValue(
        json(429, { errors: [{ message: "clerk-secret-detail" }] }, { "retry-after": "120" }),
      );
      const err = await failure(call());
      expect(err.code).toBe("rate_limited");
      expect(err.retryAfterSeconds).toBe(120);
    });

    it(`${name}: 5xx is http_5xx, 4xx is http_4xx`, async () => {
      fetchSpy.mockResolvedValueOnce(json(503, { detail: "clerk-secret-detail" }));
      expect((await failure(call())).code).toBe("http_5xx");
      fetchSpy.mockResolvedValueOnce(json(422, { detail: "clerk-secret-detail" }));
      expect((await failure(call())).code).toBe("http_4xx");
      // A 404 too, but for the deletion of a user, where it means "already gone".
      if (name !== "deleteUser") {
        fetchSpy.mockResolvedValueOnce(json(404, {}));
        expect((await failure(call())).code).toBe("http_4xx");
      }
    });

    it(`${name}: a timeout is timeout, anything thrown otherwise is network`, async () => {
      fetchSpy.mockRejectedValueOnce(
        Object.assign(new Error(`timed out ${BASE} ${KEY}`), { name: "TimeoutError" }),
      );
      expect((await failure(call())).code).toBe("timeout");
      fetchSpy.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
      expect((await failure(call())).code).toBe("timeout");
      fetchSpy.mockRejectedValueOnce(new TypeError(`fetch failed ${BASE}/v1 ${KEY}`));
      expect((await failure(call())).code).toBe("network");
    });
  }

  it("a 429 without Retry-After has none", async () => {
    fetchSpy.mockResolvedValue(json(429, {}));
    const err = await failure(client().getUser("user_test_1"));
    expect(err.retryAfterSeconds).toBeNull();
  });

  it("a real timeout of the signal is timeout", async () => {
    fetchSpy.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          (init as RequestInit).signal!.addEventListener("abort", () =>
            reject((init as RequestInit).signal!.reason),
          );
        }),
    );
    expect((await failure(client().getUser("user_test_1"))).code).toBe("timeout");
  });

  it("clerkFailureCode: a ClerkApiError's code, anything else network", () => {
    expect(clerkFailureCode(new ClerkApiError("http_5xx"))).toBe("http_5xx");
    expect(clerkFailureCode(new Error("x"))).toBe("network");
  });
});

describe("the variables", () => {
  const base = {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://localhost/db",
    REDIS_URL: "redis://localhost:6379",
  };

  it("without CLERK_SECRET_KEY there is no client; the base URL defaults to Clerk's", () => {
    const cfg = loadEnv(base as unknown as NodeJS.ProcessEnv);
    expect(cfg.CLERK_SECRET_KEY).toBeUndefined();
    expect(cfg.CLERK_API_BASE_URL).toBe("https://api.clerk.com");
    expect(cfg.CLERK_INVITE_REDIRECT_URL).toBeUndefined();
    expect(clerkClientFromEnv(cfg)).toBeNull();

    const empty = loadEnv({
      ...base,
      CLERK_SECRET_KEY: " ",
      CLERK_API_BASE_URL: "",
      CLERK_INVITE_REDIRECT_URL: "",
    } as unknown as NodeJS.ProcessEnv);
    expect(empty.CLERK_SECRET_KEY).toBeUndefined();
    expect(empty.CLERK_API_BASE_URL).toBe("https://api.clerk.com");
  });

  it("the client calls the base URL of CLERK_API_BASE_URL with CLERK_SECRET_KEY", async () => {
    const cfg = loadEnv({
      ...base,
      CLERK_SECRET_KEY: KEY,
      CLERK_API_BASE_URL: "http://127.0.0.1:9",
      CLERK_INVITE_REDIRECT_URL: "https://console.example.com/sign-up",
    } as unknown as NodeJS.ProcessEnv);
    expect(cfg.CLERK_INVITE_REDIRECT_URL).toBe("https://console.example.com/sign-up");
    fetchSpy.mockResolvedValue(json(200, { id: "user_test_1" }));
    await clerkClientFromEnv(cfg)!.getUser("user_test_1");
    expect(sent().url).toBe("http://127.0.0.1:9/v1/users/user_test_1");
    expect(sent().headers["authorization"]).toBe(`Bearer ${KEY}`);
  });

  it("a base URL or a redirect that is not http(s) is refused", () => {
    expect(() =>
      loadEnv({ ...base, CLERK_API_BASE_URL: "ftp://example.com" } as unknown as NodeJS.ProcessEnv),
    ).toThrow();
    expect(() =>
      loadEnv({
        ...base,
        CLERK_INVITE_REDIRECT_URL: "not a url",
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow();
  });

  it("production does not require the Clerk API variables", () => {
    // Only the absence of an issue on these three names is checked here.
    try {
      loadEnv({ ...base, NODE_ENV: "production" } as unknown as NodeJS.ProcessEnv);
    } catch (err) {
      const paths = (err as { issues: Array<{ path: string }> }).issues.map((i) => i.path);
      expect(paths).not.toContain("CLERK_SECRET_KEY");
      expect(paths).not.toContain("CLERK_API_BASE_URL");
      expect(paths).not.toContain("CLERK_INVITE_REDIRECT_URL");
    }
  });
});

describe("readClerkUser and primaryEmailOf", () => {
  it("no id: null; addresses without an id or a text are left out", () => {
    expect(readClerkUser({ email_addresses: [] })).toBeNull();
    expect(readClerkUser(null)).toBeNull();
    const user = readClerkUser({
      id: "user_test_1",
      email_addresses: [{ email_address: EMAIL }, { id: "idn_1", email_address: " " }, "x"],
    })!;
    expect(user.emailAddresses).toEqual([]);
  });

  it("the primary address is the one of primary_email_address_id; verified only as Clerk says", () => {
    const user = readClerkUser({
      id: "user_test_1",
      primary_email_address_id: "idn_1",
      email_addresses: [
        { id: "idn_1", email_address: EMAIL, verification: { status: "unverified" } },
      ],
    })!;
    expect(primaryEmailOf(user)).toEqual({ email: EMAIL, verified: false });
    expect(primaryEmailOf({ ...user, primaryEmailAddressId: null })).toBeNull();
    expect(primaryEmailOf({ ...user, primaryEmailAddressId: "idn_other" })).toBeNull();
  });
});
