/**
 * Unit — the login guards of src/plugins/clerk-auth.ts:
 *
 *  - `requireClerkAuth()`: the test seam is honored only with
 *    TEST_AUTH_BYPASS_ENABLED (the organization's membership is read without
 *    a database);
 *  - `requireLogin()`, for the login's own routes (no organization): the
 *    token verified as today (RS256 only, through the JWKS) or the test seam
 *    with `x-test-clerk-user`; a partner key, an embed access token and a
 *    staff token answer 401 and nothing else runs; then the per-login rate
 *    limit, then the person of the login (`ensureLoginPerson`), set as
 *    `req.loginPerson`; its refusals: 403 `email_not_verified`, 409
 *    `login_conflict`, 502 `UPSTREAM_UNAVAILABLE`. No membership is read. A
 *    person whose account was deleted is refused with 401, after the rate
 *    limit, with nothing of the person in the answer; only a route that asks
 *    for it (`admitDeletedAccount`) lets such a login through, as
 *    `req.deletedLoginPerson` (its id and where the deletion stands) and
 *    never as `req.loginPerson`;
 *  - the proof of a recent sign-in: the `fva` claim is read from a token
 *    that verified, and only then (`firstFactorAgeMinutes`): absent,
 *    malformed or negative is no proof. The test seam's `x-test-clerk-fva`
 *    stands for the claim only where the seam itself is open: without the
 *    flag, or next to a real token, the header is nothing.
 *
 * The JWKS is a local RSA key pair (jose's `createRemoteJWKSet` replaced);
 * the person and the rate limit are mocked. Every key and token is made in
 * the test and every value is synthetic.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type * as joseTypes from "jose";

import { __resetEnvCacheForTests } from "@/config/env.js";
import clerkAuth, { firstFactorAgeMinutes } from "@/plugins/clerk-auth.js";
import { errorHandler } from "@/bootstrap/error-handler.js";
import type { LoginPersonResult } from "@/modules/team/login-link.js";
import { issuePartnerKey } from "@/modules/partners/keys.js";
import type { LoginPersonRow, MembershipWithProfileRow } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";

const trusted = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

// A key the JWKS does not serve.
const untrusted = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

// The login's membership, read without a database: an active one in the
// organization asked, for whichever login asks. The person of a login and
// the rate limit, mocked.
const { findMembershipMock, ensurePersonMock, rateLimitMock } = vi.hoisted(() => ({
  findMembershipMock:
    vi.fn<
      (organizationId: string, clerkUserId: string) => Promise<MembershipWithProfileRow | null>
    >(),
  ensurePersonMock: vi.fn<(clerkUserId: string) => Promise<LoginPersonResult>>(),
  rateLimitMock:
    vi.fn<
      (
        reply: unknown,
        target: { scope: string; id: string },
        cfg: { max: number; windowSeconds: number },
      ) => Promise<void>
    >(),
}));

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: (organizationId: string, clerkUserId: string) =>
    findMembershipMock(organizationId, clerkUserId),
}));

vi.mock("@/modules/team/login-link.js", () => ({
  ensureLoginPerson: (clerkUserId: string) => ensurePersonMock(clerkUserId),
  linkLoginAtFirstUse: async () => "not_configured",
  acceptInvitationAtLogin: async () => false,
}));

vi.mock("@/plugins/rate-limit.js", () => ({
  enforceRateLimit: (
    reply: unknown,
    target: { scope: string; id: string },
    cfg: { max: number; windowSeconds: number },
  ) => rateLimitMock(reply, target, cfg),
}));

// The JWKS: the trusted public key for any header.
vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof joseTypes>("jose");
  return {
    ...actual,
    createRemoteJWKSet: () => async () => actual.importSPKI(trusted.publicKey, "RS256"),
  };
});

beforeAll(() => {
  // The JWKS is mocked; the address only has to be set. verifyClerkJwt reads
  // the configuration, which needs these two to parse.
  process.env.CLERK_JWKS_URL = "https://example.clerk.test/.well-known/jwks.json";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.REDIS_URL ??= "redis://localhost:6379";
});

function activeMembership(organizationId: string): MembershipWithProfileRow {
  return {
    membership_id: "00000000-0000-7000-8000-000000000def",
    person_id: "00000000-0000-7000-8000-000000000aaa",
    organization_id: organizationId,
    role: "operator",
    status: "active",
    profile_id: "00000000-0000-7000-8000-000000000bbb",
    adjustments: {},
    profile_role: "operator",
    profile_modules: [],
    name: "Test User",
    email: null,
  };
}

/**
 * Builds a Fastify app with the canonical error handler registered so that
 * `AppError` (thrown by `requireClerkAuth()`) is converted into the
 * canonical JSON shape with the right HTTP status (401 for
 * UNAUTHENTICATED). Without this, Fastify would treat the unhandled
 * AppError as a generic 500.
 */
async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(clerkAuth);
  return app;
}

/**
 * Test seam contract: the `x-test-clerk-organization` header is honored
 * ONLY when the explicit feature flag `TEST_AUTH_BYPASS_ENABLED=true`
 * is set. NODE_ENV=test alone (the default for vitest) is NOT sufficient
 * — finding `test-seam-auth-bypass-on-nodeenv-test`.
 *
 * When the flag is unset (or false), the preHandler MUST require a
 * Bearer token (401 without one) — the synthetic principal injection
 * is unreachable, even with the header present.
 */
describe("clerk-auth preHandler — test-seam guard", () => {
  const originalFlag = process.env.TEST_AUTH_BYPASS_ENABLED;

  beforeEach(() => {
    delete process.env.TEST_AUTH_BYPASS_ENABLED;
    findMembershipMock.mockReset();
    findMembershipMock.mockImplementation(async (organizationId) =>
      activeMembership(organizationId),
    );
  });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.TEST_AUTH_BYPASS_ENABLED;
    } else {
      process.env.TEST_AUTH_BYPASS_ENABLED = originalFlag;
    }
  });

  it("with flag enabled + header → injects synthetic principal", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await buildApp();
    app.get("/x", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
      org: req.auth?.organization_id,
      user: req.auth?.clerk_user_id,
      role: req.auth?.role,
    }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
      headers: { "x-test-clerk-organization": "00000000-0000-7000-8000-000000000123" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      org: "00000000-0000-7000-8000-000000000123",
      user: "test_clerk_user",
      role: "member",
    });
    await app.close();
  });

  it("with flag enabled + x-test-clerk-user → that login, on the path's organization", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await buildApp();
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireClerkAuth()] },
      async (req) => ({ auth: req.auth, user: req.user?.organization_id }),
    );
    const org = "00000000-0000-7000-8000-000000000123";
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${org}/x`,
      headers: { "x-test-clerk-user": "test_second_login" },
    });
    expect(res.statusCode, res.body).toBe(200);
    // No organization header: the token has no claim, and the path decides.
    expect(res.json()).toEqual({
      auth: { clerk_user_id: "test_second_login", role: "member" },
      user: org,
    });
    expect(findMembershipMock).toHaveBeenCalledWith(org, "test_second_login");
    await app.close();
  });

  it("with flag UNSET + x-test-clerk-user → 401 (header is ignored)", async () => {
    const app = await buildApp();
    app.get("/x", { preHandler: [app.requireClerkAuth()] }, async () => ({ ok: true }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
      headers: {
        "x-test-clerk-user": "test_second_login",
        "x-test-clerk-organization": "00000000-0000-7000-8000-000000000123",
      },
    });
    expect(res.statusCode).toBe(401);
    expect(findMembershipMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("with flag UNSET + header → 401 (header is ignored)", async () => {
    // Vitest default NODE_ENV=test; flag deleted in beforeEach.
    expect(process.env.TEST_AUTH_BYPASS_ENABLED).toBeUndefined();
    const app = await buildApp();
    app.get("/x", { preHandler: [app.requireClerkAuth()] }, async () => ({ ok: true }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
      headers: { "x-test-clerk-organization": "00000000-0000-7000-8000-000000000123" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("with flag explicitly 'false' + header → 401", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "false";
    const app = await buildApp();
    app.get("/x", { preHandler: [app.requireClerkAuth()] }, async () => ({ ok: true }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
      headers: { "x-test-clerk-organization": "00000000-0000-7000-8000-000000000123" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("with flag enabled but no header → falls through to Bearer requirement → 401", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await buildApp();
    app.get("/x", { preHandler: [app.requireClerkAuth()] }, async () => ({ ok: true }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe("requireLogin() — the login's own routes, without an organization", () => {
  const originalFlag = process.env.TEST_AUTH_BYPASS_ENABLED;
  const LOGIN = "user_test_own_routes";
  const PERSON: LoginPersonRow = {
    id: "00000000-0000-7000-8000-0000000000a1",
    name: "Example Person",
    email: "person@example.com",
    language: null,
  };
  const LIMIT = { max: 60, windowSeconds: 60 };

  async function rs256(
    payload: Record<string, unknown>,
    privateKey = trusted.privateKey,
  ): Promise<string> {
    const { SignJWT, importPKCS8 } = await import("jose");
    const key = await importPKCS8(privateKey, "RS256");
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iat: now, exp: now + 300, ...payload })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .sign(key);
  }

  async function hs256(payload: Record<string, unknown>): Promise<string> {
    const { SignJWT } = await import("jose");
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iat: now, exp: now + 300, ...payload })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(randomBytes(32));
  }

  async function ownRouteApp(): Promise<FastifyInstance> {
    const app = await buildApp();
    app.get("/api/v1/me", { preHandler: [app.requireLogin({ limit: LIMIT })] }, async (req) => ({
      auth: req.auth,
      person: req.loginPerson,
      user: req.user ?? null,
    }));
    return app;
  }

  beforeEach(() => {
    delete process.env.TEST_AUTH_BYPASS_ENABLED;
    findMembershipMock.mockReset();
    ensurePersonMock.mockReset();
    ensurePersonMock.mockResolvedValue({ ok: true, outcome: "existing", person: PERSON });
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.TEST_AUTH_BYPASS_ENABLED;
    else process.env.TEST_AUTH_BYPASS_ENABLED = originalFlag;
  });

  it("a valid login token: the login's person, no organization asked, no membership read", async () => {
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${await rs256({ sub: LOGIN })}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      auth: { clerk_user_id: LOGIN, role: "member" },
      person: PERSON,
      user: null,
    });
    expect(ensurePersonMock).toHaveBeenCalledExactlyOnceWith(LOGIN);
    expect(rateLimitMock).toHaveBeenCalledOnce();
    expect(rateLimitMock.mock.calls[0]![1]).toEqual({ scope: "login", id: LOGIN });
    expect(rateLimitMock.mock.calls[0]![2]).toEqual(LIMIT);
    expect(findMembershipMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("an organization claim in the token changes nothing: no membership is read", async () => {
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: {
        authorization: `Bearer ${await rs256({ sub: LOGIN, organization_id: "00000000-0000-7000-8000-000000000123" })}`,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(findMembershipMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("the test seam: x-test-clerk-user names the login, only with the flag", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ auth: { clerk_user_id: LOGIN }, person: PERSON });

    // The organization header alone does not open this seam.
    const orgOnly = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-organization": "00000000-0000-7000-8000-000000000123" },
    });
    expect(orgOnly.statusCode).toBe(401);
    await app.close();
  });

  it("the test seam without the flag: 401, nothing else runs", async () => {
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.statusCode).toBe(401);
    expect(ensurePersonMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("no token, an empty one or one that is not a JWT: 401", async () => {
    const app = await ownRouteApp();
    for (const authorization of [undefined, "Bearer ", "Bearer not-a-token", "Basic abc"]) {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: authorization === undefined ? {} : { authorization },
      });
      expect(res.statusCode, String(authorization)).toBe(401);
    }
    expect(ensurePersonMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("a token signed by another key, or expired: 401, and nothing else runs", async () => {
    const app = await ownRouteApp();
    const past = Math.floor(Date.now() / 1000) - 600;
    for (const [name, token] of [
      ["another key", await rs256({ sub: LOGIN }, untrusted.privateKey)],
      ["expired", await rs256({ sub: LOGIN, iat: past, exp: past + 60 })],
      ["no login id", await rs256({})],
    ] as const) {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode, name).toBe(401);
    }
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(ensurePersonMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("the issuer and the authorized party, when configured, are checked here too", async () => {
    process.env.CLERK_ISSUER = "https://issuer.example.com";
    process.env.CLERK_AUTHORIZED_PARTIES = "https://app.example.com";
    __resetEnvCacheForTests();
    const app = await ownRouteApp();
    const good = { sub: LOGIN, iss: "https://issuer.example.com", azp: "https://app.example.com" };
    try {
      for (const [name, payload, status] of [
        ["both right", good, 200],
        ["another issuer", { ...good, iss: "https://other.example.com" }, 401],
        ["another party", { ...good, azp: "https://other.example.com" }, 401],
        ["neither", { sub: LOGIN }, 401],
      ] as const) {
        const res = await app.inject({
          method: "GET",
          url: "/api/v1/me",
          headers: { authorization: `Bearer ${await rs256(payload)}` },
        });
        expect(res.statusCode, name).toBe(status);
      }
      expect(ensurePersonMock).toHaveBeenCalledOnce();
    } finally {
      delete process.env.CLERK_ISSUER;
      delete process.env.CLERK_AUTHORIZED_PARTIES;
      __resetEnvCacheForTests();
      await app.close();
    }
  });

  it("a partner key, an embed access token and a staff token: 401, and nothing else runs", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    const partnerKey = issuePartnerKey().key;
    const embedToken = await hs256({
      aud: "bevox-embed",
      sub: "00000000-0000-7000-8000-0000000000b1",
    });
    const staffToken = await hs256({
      sub: "00000000-0000-7000-8000-0000000000c1",
      role: "bevox_admin",
    });
    // Even an RS256 token that claims the embed audience is not a login.
    const embedShaped = await rs256({ sub: LOGIN, aud: "bevox-embed" });
    for (const [name, value] of [
      ["partner key", partnerKey],
      ["embed access token", embedToken],
      ["staff token", staffToken],
      ["RS256 with the embed audience", embedShaped],
    ] as const) {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { authorization: `Bearer ${value}` },
      });
      expect(res.statusCode, name).toBe(401);
      expect(res.json().error.code, name).toBe("UNAUTHENTICATED");
      expect(res.body, name).not.toContain(value);
    }
    expect(ensurePersonMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("the rate limit comes after the token and before the person: a 429 asks nothing of Clerk", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    rateLimitMock.mockRejectedValue(errors.rateLimited(30, "login"));
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.statusCode).toBe(429);
    expect(ensurePersonMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("without a limit given, none is applied", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await buildApp();
    app.get("/own", { preHandler: [app.requireLogin()] }, async (req) => req.loginPerson);
    const res = await app.inject({
      method: "GET",
      url: "/own",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(rateLimitMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("a route's own limit scope is counted apart, still by the login", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await buildApp();
    app.get(
      "/own",
      { preHandler: [app.requireLogin({ limit: LIMIT, limitScope: "login_tighter" })] },
      async (req) => req.loginPerson,
    );
    await app.inject({ method: "GET", url: "/own", headers: { "x-test-clerk-user": LOGIN } });
    expect(rateLimitMock.mock.calls[0]![1]).toEqual({ scope: "login_tighter", id: LOGIN });
    await app.close();
  });

  it.each(["pending", "deleted"] as const)(
    "a person whose account was deleted (%s): 401, and the person is not on the request",
    async (deletion) => {
      process.env.TEST_AUTH_BYPASS_ENABLED = "true";
      ensurePersonMock.mockResolvedValue({
        ok: false,
        refusal: "account_deleted",
        person: { id: PERSON.id, deletion },
      });
      const app = await ownRouteApp();
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json().error.code).toBe("UNAUTHENTICATED");
      expect(res.json().error.details).toBeUndefined();
      expect(res.body).not.toContain(PERSON.id);
      expect(res.body).not.toContain("account_deleted");
      expect(res.headers["retry-after"]).toBeUndefined();
      // The limit is counted first, as for every login.
      expect(rateLimitMock).toHaveBeenCalledOnce();
      await app.close();
    },
  );

  it("a deleted account is refused with a real token too", async () => {
    ensurePersonMock.mockResolvedValue({
      ok: false,
      refusal: "account_deleted",
      person: { id: PERSON.id, deletion: "pending" },
    });
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${await rs256({ sub: LOGIN })}` },
    });
    expect(res.statusCode, res.body).toBe(401);
    await app.close();
  });

  it("each refusal of the person, with its reason and nothing else", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    const cases = [
      ["email_not_verified", 403, "FORBIDDEN", { reason: "email_not_verified" }],
      ["login_conflict", 409, "CONFLICT", { reason: "login_conflict" }],
      ["clerk_unavailable", 502, "UPSTREAM_UNAVAILABLE", undefined],
    ] as const;
    for (const [refusal, status, code, details] of cases) {
      ensurePersonMock.mockResolvedValueOnce({ ok: false, refusal });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.statusCode, refusal).toBe(status);
      const error = res.json().error as { code: string; details?: unknown };
      expect(error.code, refusal).toBe(code);
      expect(error.details, refusal).toEqual(details);
      expect(res.body, refusal).not.toContain(LOGIN);
    }
    await app.close();
  });

  it("the identity provider to be asked again later: 502 with the wait, in the body and in Retry-After", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    for (const [seconds, header] of [
      [30, "30"],
      [1, "1"],
      // A fraction is rounded up: never less than what is left.
      [7.2, "8"],
    ] as const) {
      ensurePersonMock.mockResolvedValueOnce({
        ok: false,
        refusal: "clerk_unavailable",
        retryAfterSeconds: seconds,
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        details: { retry_after_seconds: Number(header) },
      });
      expect(res.headers["retry-after"]).toBe(header);
      expect(res.body).not.toContain(LOGIN);
    }
    // Without a wait to tell (the provider is not configured): no header, no details.
    ensurePersonMock.mockResolvedValueOnce({ ok: false, refusal: "clerk_unavailable" });
    const plain = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(plain.statusCode).toBe(502);
    expect(plain.headers["retry-after"]).toBeUndefined();
    expect(plain.json().error.details).toBeUndefined();
    await app.close();
  });

  it("the other refusals say no wait, whatever the lookup remembered", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    for (const refusal of ["email_not_verified", "login_conflict"] as const) {
      ensurePersonMock.mockResolvedValueOnce({ ok: false, refusal, retryAfterSeconds: 9 });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.json().error.details, refusal).toEqual({ reason: refusal });
      expect(res.headers["retry-after"], refusal).toBeUndefined();
    }
    await app.close();
  });

  it("a failed read of the person is a server error, never a pass", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    ensurePersonMock.mockRejectedValue(new Error("database down"));
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.statusCode).toBe(500);
    await app.close();
  });

  // -------------------------------------------------------------------------
  // A deleted account, on the routes that answer where its deletion stands
  // -------------------------------------------------------------------------

  /** A route that lets a deleted account through, and says what the guard set. */
  async function deletionRouteApp(): Promise<FastifyInstance> {
    const app = await buildApp();
    app.get(
      "/api/v1/me/deletion",
      { preHandler: [app.requireLogin({ limit: LIMIT, admitDeletedAccount: true })] },
      async (req) => ({
        auth: req.auth,
        person: req.loginPerson ?? null,
        deleted: req.deletedLoginPerson ?? null,
      }),
    );
    return app;
  }

  it.each(["pending", "deleted"] as const)(
    "a route that admits a deleted account (%s) gets its id and its state, never a person",
    async (deletion) => {
      process.env.TEST_AUTH_BYPASS_ENABLED = "true";
      ensurePersonMock.mockResolvedValue({
        ok: false,
        refusal: "account_deleted",
        person: { id: PERSON.id, deletion },
      });
      const app = await deletionRouteApp();
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me/deletion",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({
        auth: { clerk_user_id: LOGIN, role: "member" },
        person: null,
        deleted: { id: PERSON.id, deletion },
      });
      // The limit is counted first, as for every login.
      expect(rateLimitMock).toHaveBeenCalledOnce();
      await app.close();
    },
  );

  it("a route that admits a deleted account still gets a live person as its person", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await deletionRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me/deletion",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(res.json()).toMatchObject({ person: PERSON, deleted: null });
    await app.close();
  });

  it("admitting a deleted account changes no other refusal", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await deletionRouteApp();
    for (const [refusal, status] of [
      ["email_not_verified", 403],
      ["login_conflict", 409],
      ["clerk_unavailable", 502],
    ] as const) {
      ensurePersonMock.mockResolvedValueOnce({ ok: false, refusal });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/me/deletion",
        headers: { "x-test-clerk-user": LOGIN },
      });
      expect(res.statusCode, refusal).toBe(status);
    }
    // And no token is still no login.
    const none = await app.inject({ method: "GET", url: "/api/v1/me/deletion" });
    expect(none.statusCode).toBe(401);
    await app.close();
  });

  // -------------------------------------------------------------------------
  // The proof of a recent sign-in: the token's `fva` claim
  // -------------------------------------------------------------------------

  it("firstFactorAgeMinutes: the first number of a well-formed claim, and nothing else", () => {
    expect(firstFactorAgeMinutes([3, -1])).toBe(3);
    expect(firstFactorAgeMinutes([0, 0])).toBe(0);
    expect(firstFactorAgeMinutes([10, 2])).toBe(10);
    // The age is told as it is: how old is too old is not decided here.
    expect(firstFactorAgeMinutes([11, -1])).toBe(11);
    expect(firstFactorAgeMinutes([4000, 4000])).toBe(4000);

    for (const malformed of [
      undefined,
      null,
      "",
      "3,-1",
      3,
      true,
      {},
      { 0: 3, 1: -1, length: 2 },
      [],
      [3],
      [3, -1, 0],
      // The first factor was never verified in this session.
      [-1, -1],
      [-1, 5],
      [-2, -1],
      [3.5, -1],
      [3, 1.5],
      [3, -2],
      ["3", "-1"],
      [3, "-1"],
      [null, -1],
      [Number.NaN, -1],
      [Number.POSITIVE_INFINITY, -1],
      [Number.MAX_SAFE_INTEGER + 1, -1],
      [[3], -1],
    ]) {
      expect(firstFactorAgeMinutes(malformed), JSON.stringify(malformed)).toBeNull();
    }
  });

  it("a verified token's claim reaches the request; a token without one, or with a malformed one, proves nothing", async () => {
    const app = await ownRouteApp();
    const ask = async (payload: Record<string, unknown>) =>
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/me",
          headers: { authorization: `Bearer ${await rs256({ sub: LOGIN, ...payload })}` },
        })
      ).json() as { auth: Record<string, unknown> };

    expect((await ask({ fva: [3, -1] })).auth).toEqual({
      clerk_user_id: LOGIN,
      role: "member",
      first_factor_age_minutes: 3,
    });
    expect((await ask({ fva: [0, 7] })).auth["first_factor_age_minutes"]).toBe(0);
    for (const fva of [undefined, null, "0,-1", [-1, -1], [2], [2.5, -1], ["2", -1]]) {
      const auth = (await ask(fva === undefined ? {} : { fva })).auth;
      expect(auth, JSON.stringify(fva)).toEqual({ clerk_user_id: LOGIN, role: "member" });
    }
    await app.close();
  });

  it("the claim of a token that does not verify is never read", async () => {
    const app = await ownRouteApp();
    const forged = await rs256({ sub: LOGIN, fva: [0, -1] }, untrusted.privateKey);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(res.statusCode).toBe(401);
    expect(ensurePersonMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("the test seam: x-test-clerk-fva stands for the claim, and without it there is no proof", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    const ask = async (fva?: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/me",
          headers: {
            "x-test-clerk-user": LOGIN,
            ...(fva === undefined ? {} : { "x-test-clerk-fva": fva }),
          },
        })
      ).json() as { auth: Record<string, unknown> };

    expect((await ask("3,-1")).auth).toEqual({
      clerk_user_id: LOGIN,
      role: "member",
      first_factor_age_minutes: 3,
    });
    expect((await ask("0, 0")).auth["first_factor_age_minutes"]).toBe(0);
    expect((await ask("11,-1")).auth["first_factor_age_minutes"]).toBe(11);
    for (const malformed of [
      undefined,
      "",
      "3",
      "-1,-1",
      "abc",
      "3,-1,0",
      "3;-1",
      "3.5,-1",
      ",",
      "3,",
    ]) {
      expect((await ask(malformed)).auth, String(malformed)).toEqual({
        clerk_user_id: LOGIN,
        role: "member",
      });
    }
    await app.close();
  });

  it("the seam's header is nothing without the flag: a real token's own claim is the only proof", async () => {
    // No flag (the state of every deployment: the configuration refuses to
    // load with the flag in production, test/unit/config-env-test-auth-bypass).
    const app = await ownRouteApp();
    const alone = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN, "x-test-clerk-fva": "0,-1" },
    });
    expect(alone.statusCode).toBe(401);

    const withoutClaim = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: {
        authorization: `Bearer ${await rs256({ sub: LOGIN })}`,
        "x-test-clerk-fva": "0,-1",
      },
    });
    expect(withoutClaim.statusCode).toBe(200);
    expect(withoutClaim.json().auth).toEqual({ clerk_user_id: LOGIN, role: "member" });

    // The header never makes an old proof a recent one either.
    const oldClaim = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: {
        authorization: `Bearer ${await rs256({ sub: LOGIN, fva: [45, -1] })}`,
        "x-test-clerk-fva": "0,-1",
      },
    });
    expect(oldClaim.json().auth["first_factor_age_minutes"]).toBe(45);
    await app.close();
  });

  it("with the flag, the seam's header still counts only where the seam is open: next to a real token it is nothing", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = await ownRouteApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: {
        authorization: `Bearer ${await rs256({ sub: LOGIN })}`,
        "x-test-clerk-fva": "0,-1",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().auth).toEqual({ clerk_user_id: LOGIN, role: "member" });
    await app.close();
  });
});

/**
 * CLERK_ACCEPT_TOKENS_WITHOUT_AZP at the three login guards, which share one
 * verifier: `requireLogin()`, `requireClerkAuth()` and the login path of
 * `requireOrganizationActor()`. With the setting on, a session token without
 * an authorized party goes on to the person and to the membership like any
 * other token; a token that carries one is still held to the list; a partner
 * key, a staff token and an embed access token are still no login. With the
 * setting off, the token without one is refused as before.
 */
describe("a login token without an authorized party, at each login guard", () => {
  const ISSUER = "https://issuer.example.test";
  const PARTY = "https://app.example.test";
  const LOGIN = "user_test_native_app_login";
  const SESSION = "sess_test_native_app_session";
  const ORG = "00000000-0000-7000-8000-000000000123";
  const PERSON: LoginPersonRow = {
    id: "00000000-0000-7000-8000-0000000000a1",
    name: "Example Person",
    email: "person@example.com",
    language: null,
  };

  const GUARDS = [
    ["requireLogin()", "/api/v1/me"],
    ["requireClerkAuth()", `/api/v1/organizations/${ORG}/by-login`],
    ["requireOrganizationActor()", `/api/v1/organizations/${ORG}/by-actor`],
  ] as const;

  function configure(accept: "on" | "off"): void {
    vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "");
    vi.stubEnv("CLERK_ISSUER", ISSUER);
    vi.stubEnv("CLERK_AUTHORIZED_PARTIES", PARTY);
    vi.stubEnv("CLERK_ACCEPT_TOKENS_WITHOUT_AZP", accept === "on" ? "true" : "");
    __resetEnvCacheForTests();
  }

  /** A session token; without `azp` unless `claims` brings one. `omit` leaves keys out. */
  async function sessionToken(
    claims: Record<string, unknown> = {},
    omit: string[] = [],
    privateKey = trusted.privateKey,
  ): Promise<string> {
    const { SignJWT, importPKCS8 } = await import("jose");
    const now = Math.floor(Date.now() / 1000);
    const all: Record<string, unknown> = {
      sub: LOGIN,
      sid: SESSION,
      iss: ISSUER,
      iat: now,
      exp: now + 60,
      ...claims,
    };
    for (const key of omit) delete all[key];
    return new SignJWT(all)
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .sign(await importPKCS8(privateKey, "RS256"));
  }

  async function hs256(payload: Record<string, unknown>): Promise<string> {
    const { SignJWT } = await import("jose");
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iat: now, exp: now + 60, ...payload })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(randomBytes(32));
  }

  /** The three guards, each on a route of its own. No database: every read is a mock. */
  async function guardsApp(): Promise<FastifyInstance> {
    const { default: organizationActor } = await import("@/plugins/organization-actor.js");
    const app = await buildApp();
    await app.register(organizationActor, {
      partnerAuth: { lookup: async () => null, touch: async () => undefined },
      readOrganizationOwner: async () => null,
      readPartnerPersonAccess: async () => null,
    });
    app.get("/api/v1/me", { preHandler: [app.requireLogin()] }, async (req) => ({
      auth: req.auth,
      person: req.loginPerson ?? null,
      user: req.user ?? null,
    }));
    app.get(
      "/api/v1/organizations/:organization_id/by-login",
      { preHandler: [app.requireClerkAuth()] },
      async (req) => ({ auth: req.auth, user: req.user ?? null }),
    );
    app.get(
      "/api/v1/organizations/:organization_id/by-actor",
      { preHandler: [app.requireOrganizationActor()] },
      async (req) => ({ auth: req.auth, user: req.user ?? null, actor: req.orgActor ?? null }),
    );
    return app;
  }

  function ask(app: FastifyInstance, url: string, bearer: string) {
    return app.inject({ method: "GET", url, headers: { authorization: `Bearer ${bearer}` } });
  }

  /** A 401 that says nothing of the token, after which nothing was read. */
  function expectRefusedBeforeAnyRead(
    res: Awaited<ReturnType<typeof ask>>,
    name: string,
    bearer: string,
  ): void {
    expect(res.statusCode, name).toBe(401);
    expect(res.json().error.code, name).toBe("UNAUTHENTICATED");
    for (const value of [bearer, LOGIN, SESSION, "example.test"]) {
      expect(res.body, name).not.toContain(value);
    }
    expect(ensurePersonMock, name).not.toHaveBeenCalled();
    expect(findMembershipMock, name).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    findMembershipMock.mockReset();
    findMembershipMock.mockImplementation(async (organizationId) =>
      activeMembership(organizationId),
    );
    ensurePersonMock.mockReset();
    ensurePersonMock.mockResolvedValue({ ok: true, outcome: "existing", person: PERSON });
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetEnvCacheForTests();
  });

  describe.each(GUARDS)("%s", (guard, url) => {
    const ownRoute = guard === "requireLogin()";

    it("the setting on: a session token without azp goes on exactly as one with a listed azp", async () => {
      configure("on");
      const app = await guardsApp();
      const withAzp = await ask(app, url, await sessionToken({ azp: PARTY }));
      expect(withAzp.statusCode, withAzp.body).toBe(200);
      const without = await ask(app, url, await sessionToken());
      expect(without.statusCode, without.body).toBe(200);
      expect(without.json()).toEqual(withAzp.json());
      expect(without.json().auth).toEqual({ clerk_user_id: LOGIN, role: "member" });
      if (ownRoute) {
        // The person of the login, and no membership.
        expect(without.json().person).toEqual(PERSON);
        expect(ensurePersonMock).toHaveBeenCalledTimes(2);
        expect(ensurePersonMock).toHaveBeenLastCalledWith(LOGIN);
        expect(findMembershipMock).not.toHaveBeenCalled();
      } else {
        // The membership in the organization of the path.
        expect(without.json().user).toMatchObject({ organization_id: ORG });
        expect(findMembershipMock).toHaveBeenCalledTimes(2);
        expect(findMembershipMock).toHaveBeenLastCalledWith(ORG, LOGIN);
      }
      await app.close();
    });

    it("the setting on: what comes after the token still decides", async () => {
      configure("on");
      ensurePersonMock.mockResolvedValue({ ok: false, refusal: "email_not_verified" });
      findMembershipMock.mockResolvedValue(null);
      const app = await guardsApp();
      const res = await ask(app, url, await sessionToken());
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error.code).toBe("FORBIDDEN");
      await app.close();
    });

    it("the setting off: a session token without azp is refused, and nothing else runs", async () => {
      configure("off");
      const app = await guardsApp();
      const token = await sessionToken();
      expectRefusedBeforeAnyRead(await ask(app, url, token), "no azp", token);
      // The token with a listed azp passes, as before.
      const listed = await ask(app, url, await sessionToken({ azp: PARTY }));
      expect(listed.statusCode, listed.body).toBe(200);
      await app.close();
    });

    it("the setting on: a token that carries azp is still held to the list", async () => {
      configure("on");
      const app = await guardsApp();
      for (const [name, azp] of [
        ["another origin", "https://elsewhere.example.test"],
        ["empty", ""],
        ["null", null],
        ["a number", 7],
        ["a list with the listed party", [PARTY]],
        ["the listed party with a slash", `${PARTY}/`],
      ] as const) {
        const token = await sessionToken({ azp });
        expectRefusedBeforeAnyRead(await ask(app, url, token), name, token);
      }
      await app.close();
    });

    it("the setting on: a token without azp that is no session token, or fails another check, is refused", async () => {
      configure("on");
      const app = await guardsApp();
      const past = Math.floor(Date.now() / 1000) - 600;
      for (const [name, token] of [
        ["no sid", await sessionToken({}, ["sid"])],
        ["no exp", await sessionToken({}, ["exp"])],
        ["expired", await sessionToken({ iat: past, exp: past + 60 })],
        ["another issuer", await sessionToken({ iss: "https://other-issuer.example.test" })],
        ["no issuer", await sessionToken({}, ["iss"])],
        ["another key", await sessionToken({}, [], untrusted.privateKey)],
        ["no login id", await sessionToken({}, ["sub"])],
      ] as const) {
        expectRefusedBeforeAnyRead(await ask(app, url, token), name, token);
      }
      await app.close();
    });

    it("the setting on: a partner key, a staff token and an embed access token are still no login", async () => {
      configure("on");
      const app = await guardsApp();
      for (const [name, value] of [
        ["partner key", issuePartnerKey().key],
        [
          "staff token",
          await hs256({
            sub: "00000000-0000-7000-8000-0000000000c1",
            sid: SESSION,
            iss: ISSUER,
            role: "bevox_admin",
          }),
        ],
        [
          "embed access token",
          await hs256({
            aud: "bevox-embed",
            sub: "00000000-0000-7000-8000-0000000000b1",
            sid: SESSION,
            iss: ISSUER,
          }),
        ],
      ] as const) {
        expectRefusedBeforeAnyRead(await ask(app, url, value), name, value);
      }
      await app.close();
    });
  });

  it("the login's own routes: a signed session token without azp that claims the embed audience is no login", async () => {
    configure("on");
    const app = await guardsApp();
    const token = await sessionToken({ aud: "bevox-embed" });
    expectRefusedBeforeAnyRead(await ask(app, "/api/v1/me", token), "embed audience", token);
    const listed = await sessionToken({ aud: ["other", "bevox-embed"] });
    expectRefusedBeforeAnyRead(await ask(app, "/api/v1/me", listed), "embed audience", listed);
    expect(rateLimitMock).not.toHaveBeenCalled();
    await app.close();
  });
});
