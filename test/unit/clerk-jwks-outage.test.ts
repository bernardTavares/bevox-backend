/**
 * Unit — a login token whose signature cannot be checked because the
 * identity provider's key set is out of reach (`verifyClerkJwt` and the
 * login guards, src/plugins/clerk-auth.ts), against a key set server of its
 * own, on 127.0.0.1, that fails in each way:
 *
 *  - the server answers 500, answers something that is not JSON, answers
 *    JSON that is not a key set, does not answer in time, or is not there:
 *    502 `UPSTREAM_UNAVAILABLE`. Nothing is known about the token, so it is
 *    not "signed out";
 *  - the key set was read and the token does not verify (another key's
 *    signature, expired, a key id the set does not have): 401, as before;
 *  - once the server is back, the same token passes: nothing of the outage
 *    is kept;
 *  - every login guard answers the same: the organization routes'
 *    (`requireClerkAuth()`) and the login's own (`requireLogin()`);
 *  - neither the answer nor the log carries anything of the token.
 *
 * The real `jose` verifies and fetches; only the team's reads are mocked.
 */
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import Fastify, { type FastifyInstance } from "fastify";
import { exportJWK, importPKCS8, importSPKI, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: async (organizationId: string) => ({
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
  }),
}));
vi.mock("@/modules/team/login-link.js", () => ({
  ensureLoginPerson: async () => ({
    ok: true,
    outcome: "existing",
    person: {
      id: "00000000-0000-7000-8000-0000000000a1",
      name: "Test",
      email: null,
      language: null,
    },
  }),
  linkLoginAtFirstUse: async () => "not_configured",
  acceptInvitationAtLogin: async () => false,
}));

const ORG = "00000000-0000-7000-8000-000000000abc";
const LOGIN = "user_test_keyset_login";
const KID = "test-key-1";

const pair = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const trusted = pair();
const attacker = pair();

// ----- The key set server -----

type Mode = "ok" | "http500" | "not_json" | "not_a_key_set" | "hang";
let mode: Mode = "ok";
let served = 0;
let keySet: Record<string, unknown> = {};
const hanging = new Set<ServerResponse>();
let server: Server;
let url = "";
/** An address of this machine where nothing listens: a port taken and given back. */
let nowhere = "";

beforeAll(async () => {
  const jwk = await exportJWK(await importSPKI(trusted.publicKey, "RS256"));
  keySet = { keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] };
  server = createServer((_req, res) => {
    served += 1;
    if (mode === "hang") {
      hanging.add(res);
      return;
    }
    if (mode === "http500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ code: "internal" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "not_json") res.end("<html>maintenance</html>");
    else if (mode === "not_a_key_set") res.end(JSON.stringify({ status: "ok" }));
    else res.end(JSON.stringify(keySet));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`;

  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  nowhere = `http://127.0.0.1:${(gone.address() as AddressInfo).port}/.well-known/jwks.json`;
  await new Promise<void>((resolve) => gone.close(() => resolve()));
});

afterAll(async () => {
  for (const res of hanging) res.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ----- The verifier, fresh in each case (its key set is kept per module) -----

const logLines: string[] = [];
let app: FastifyInstance | null = null;

beforeEach(() => {
  mode = "ok";
  served = 0;
  logLines.length = 0;
  vi.resetModules();
  vi.stubEnv("CLERK_JWKS_URL", url);
  vi.stubEnv("DATABASE_URL", "postgres://test:test@localhost:5432/test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "");
  vi.stubEnv("CLERK_ISSUER", "");
  vi.stubEnv("CLERK_AUTHORIZED_PARTIES", "");
});

afterEach(async () => {
  await app?.close();
  app = null;
  for (const res of hanging) res.destroy();
  hanging.clear();
  vi.unstubAllEnvs();
});

async function verifier(): Promise<(token: string) => Promise<unknown>> {
  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  return (await import("@/plugins/clerk-auth.js")).verifyClerkJwt;
}

async function build(): Promise<FastifyInstance> {
  const { __resetEnvCacheForTests } = await import("@/config/env.js");
  __resetEnvCacheForTests();
  const { default: errorHandlerPlugin } = await import("@/plugins/error-handler.js");
  const { default: clerkAuth } = await import("@/plugins/clerk-auth.js");
  const instance = Fastify({
    logger: { level: "trace", stream: { write: (line: string) => void logLines.push(line) } },
  });
  await instance.register(errorHandlerPlugin);
  await instance.register(clerkAuth);
  instance.get(
    "/api/v1/organizations/:organization_id/whoami",
    { preHandler: [instance.requireClerkAuth()] },
    async (req) => ({ user: req.user }),
  );
  instance.get("/api/v1/me", { preHandler: [instance.requireLogin()] }, async (req) => ({
    person: req.loginPerson,
  }));
  await instance.ready();
  app = instance;
  return instance;
}

interface TokenOptions {
  privateKey?: string;
  kid?: string;
  expiresIn?: number;
}

async function token(options: TokenOptions = {}): Promise<string> {
  const key = await importPKCS8(options.privateKey ?? trusted.privateKey, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: LOGIN, iat: now - 600, exp: now + (options.expiresIn ?? 300) })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: options.kid ?? KID })
    .sign(key);
}

/** Nothing of the token: none of its three parts, nor the login it names. */
function expectNothingOfTheToken(text: string, jwt: string): void {
  for (const part of jwt.split(".")) expect(text).not.toContain(part);
  expect(text).not.toContain(LOGIN);
}

const OUTAGES: Array<[string, Mode | "down"]> = [
  ["answers 500", "http500"],
  ["answers something that is not JSON", "not_json"],
  ["answers JSON that is not a key set", "not_a_key_set"],
  ["is not there (connection refused)", "down"],
];

describe("verifyClerkJwt: the key set out of reach is not a token that does not verify", () => {
  it("the key set read: a good token passes", async () => {
    const verify = await verifier();
    await expect(verify(await token())).resolves.toMatchObject({ clerk_user_id: LOGIN });
    expect(served).toBe(1);
  });

  for (const [name, outage] of OUTAGES) {
    it(`the key set server ${name}: 502 UPSTREAM_UNAVAILABLE`, async () => {
      if (outage === "down") vi.stubEnv("CLERK_JWKS_URL", nowhere);
      else mode = outage;
      const verify = await verifier();
      const jwt = await token();
      const refusal = await verify(jwt).then(
        () => null,
        (err: unknown) => err as { code: string; httpStatus: number; message: string },
      );
      expect(refusal).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", httpStatus: 502 });
      expectNothingOfTheToken(JSON.stringify({ ...refusal, message: refusal!.message }), jwt);
    });
  }

  it("the key set server does not answer in time: 502", async () => {
    mode = "hang";
    const verify = await verifier();
    const started = Date.now();
    await expect(verify(await token())).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      httpStatus: 502,
    });
    // The library's own time for the key set, not forever.
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);

  it("a token that would not verify anyway gets the same 502: nothing is known about it", async () => {
    mode = "http500";
    const verify = await verifier();
    for (const bad of [
      await token({ privateKey: attacker.privateKey }),
      await token({ expiresIn: -300 }),
      await token({ kid: "test-key-unknown" }),
    ]) {
      await expect(verify(bad)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    }
  });

  it("the key set read, and the token does not verify: 401, as before", async () => {
    const verify = await verifier();
    const cases: Array<[string, string]> = [
      ["signed by another key", await token({ privateKey: attacker.privateKey })],
      ["expired", await token({ expiresIn: -300 })],
      ["a key id the set does not have", await token({ kid: "test-key-unknown" })],
      ["not a token", "not.a.jwt"],
    ];
    for (const [name, bad] of cases) {
      const refusal = await verify(bad).then(
        () => null,
        (err: unknown) => err as { code: string; httpStatus: number; message: string },
      );
      expect(refusal, name).toMatchObject({ code: "UNAUTHENTICATED", httpStatus: 401 });
      expect(refusal!.message, name).toBe("Clerk JWT verification failed");
    }
    expect(served).toBeGreaterThan(0);
  });

  it("a key id the set does not have, and the set cannot be read again: 502", async () => {
    // The first read fails outright, so the set was never fetched.
    mode = "not_json";
    const verify = await verifier();
    await expect(verify(await token({ kid: "test-key-unknown" }))).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
  });

  it("once the server is back, the same token passes: nothing of the outage is kept", async () => {
    mode = "http500";
    const verify = await verifier();
    const jwt = await token();
    await expect(verify(jwt)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    mode = "ok";
    await expect(verify(jwt)).resolves.toMatchObject({ clerk_user_id: LOGIN });
    // And an outage after the set was read does not matter while it is fresh.
    mode = "http500";
    await expect(verify(jwt)).resolves.toMatchObject({ clerk_user_id: LOGIN });
  });
});

describe("every login guard answers the outage with 502, and says nothing of the token", () => {
  const routes = [`/api/v1/organizations/${ORG}/whoami`, "/api/v1/me"];

  it("502 UPSTREAM_UNAVAILABLE on the organization routes and on the login's own", async () => {
    mode = "http500";
    const server = await build();
    const jwt = await token();
    for (const route of routes) {
      logLines.length = 0;
      const res = await server.inject({
        method: "GET",
        url: route,
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(res.statusCode, route).toBe(502);
      expect(res.json().error, route).toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        message: "Upstream dependency unavailable",
      });
      expectNothingOfTheToken(res.body, jwt);
      const logged = logLines.join("");
      expectNothingOfTheToken(logged, jwt);
      expect(logged).not.toContain("Bearer");
      // The log says what failed: the library's class and code, under the 502.
      const line = logLines
        .map((l) => JSON.parse(l))
        .find((l) => l.msg?.startsWith("request failed"));
      expect(line, route).toMatchObject({
        level: 50,
        code: "UPSTREAM_UNAVAILABLE",
        status: 502,
        err: { type: "AppError", cause: { type: "JOSEError", code: "ERR_JOSE_GENERIC" } },
      });
    }
  });

  it("401 on both when the key set was read and the token does not verify, with nothing of it in the log", async () => {
    const server = await build();
    const expired = await token({ expiresIn: -300 });
    for (const route of routes) {
      logLines.length = 0;
      const res = await server.inject({
        method: "GET",
        url: route,
        headers: { authorization: `Bearer ${expired}` },
      });
      expect(res.statusCode, route).toBe(401);
      expect(res.json().error.code, route).toBe("UNAUTHENTICATED");
      expectNothingOfTheToken(res.body, expired);
      expectNothingOfTheToken(logLines.join(""), expired);
      const line = logLines
        .map((l) => JSON.parse(l))
        .find((l) => l.msg?.startsWith("request failed"));
      expect(line.err.cause, route).toMatchObject({ type: "JWTExpired", code: "ERR_JWT_EXPIRED" });
    }
  });

  it("a good token passes on both once the key set is read", async () => {
    const server = await build();
    const jwt = await token();
    for (const route of routes) {
      const res = await server.inject({
        method: "GET",
        url: route,
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(res.statusCode, route).toBe(200);
    }
  });
});
