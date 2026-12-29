/**
 * Clerk JWT verification tests — exercises the REAL `verifyClerkJwt`
 * (`src/plugins/clerk-auth.ts`) end-to-end against a mocked JWKS that is
 * keyed to a local RSA key pair. Without these tests the production
 * verification path was never exercised — only the `NODE_ENV=test` seam.
 *
 * Coverage:
 *   - Happy path (valid RS256, all claims present) → returns auth fields.
 *   - Forged token (signed with a DIFFERENT RSA key) → rejected.
 *   - Algorithm confusion (HS256 token offered to RS256 verifier) → rejected.
 *   - `alg: none` (unsigned token) → rejected.
 *   - Missing `organization_id` claim → accepted (the claim is optional).
 *   - `iss` and `azp` checked only when CLERK_ISSUER and
 *     CLERK_AUTHORIZED_PARTIES are set.
 *   - Missing `clerk_user_id` AND `sub` claim → rejected.
 *   - Expired token (`exp` in the past) → rejected.
 *   - Not-yet-valid token (`nbf` in the future, beyond clockTolerance) → rejected.
 *   - Tampered signature → rejected.
 *
 * Follow-up (NOT in this PR):
 *   - Integration test against a real Clerk dev tenant (issuer-bound JWKS).
 *   - Periodic RSA key rotation drill (JWKS cache invalidation).
 */
import { afterEach, describe, expect, it, beforeAll, vi } from "vitest";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type * as joseTypes from "jose";

import { __resetEnvCacheForTests } from "@/config/env.js";

// Generate one trusted key pair (the "real" issuer key) and one untrusted
// pair (the "attacker" key used to forge tokens). Both are RS256/2048.
const trusted = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const attacker = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

// HMAC secret used to forge an HS256 token (algorithm confusion attempt).
const HS256_SECRET = randomBytes(32);

// Mock the `jose` module: pass through everything except
// `createRemoteJWKSet`, which we substitute with a local function that
// returns the TRUSTED public key for any header. This is the cleanest way
// to test the verifier without booting a real JWKS HTTP endpoint, while
// keeping `jwtVerify` (the security-critical path) untouched.
vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof joseTypes>("jose");
  return {
    ...actual,
    createRemoteJWKSet: () => {
      // GetKeyFunction signature: (header, input) → KeyLike | Uint8Array.
      // We hand back the trusted SPKI imported as an RS256 key.
      return async () => actual.importSPKI(trusted.publicKey, "RS256");
    },
  };
});

beforeAll(() => {
  // Required so `getJwks()` doesn't bail on missing CLERK_JWKS_URL.
  // Value is arbitrary — `createRemoteJWKSet` is mocked.
  process.env.CLERK_JWKS_URL = "https://example.clerk.test/.well-known/jwks.json";
  // verifyClerkJwt reads DATABASE_URL/REDIS_URL via env(); seed both so
  // the zod parse in env() succeeds. Real fixtures would come from .env.
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.REDIS_URL ??= "redis://localhost:6379";
});

// Lazy import after mock is registered.
async function importVerifier() {
  const mod = await import("@/plugins/clerk-auth.js");
  return mod.verifyClerkJwt;
}

// Helper: sign a JWT with the given private key, alg, and payload.
async function signRS256(
  payload: Record<string, unknown>,
  opts: { privateKeyPem?: string; alg?: string } = {},
): Promise<string> {
  const { SignJWT, importPKCS8 } = await import("jose");
  const alg = opts.alg ?? "RS256";
  const pem = opts.privateKeyPem ?? trusted.privateKey;
  const key = await importPKCS8(pem, alg);
  return await new SignJWT(payload).setProtectedHeader({ alg, typ: "JWT" }).sign(key);
}

// Build a base64url-encoded JSON segment (header/payload).
function b64url(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

describe("verifyClerkJwt — real RS256 verification path", () => {
  it("accepts a valid token signed with the trusted key and returns claims", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_abc",
      organization_id: "org_xyz",
      role: "admin",
      iat: now,
      exp: now + 300,
    });
    const auth = await verify(token);
    expect(auth).toEqual({
      clerk_user_id: "user_abc",
      organization_id: "org_xyz",
      role: "admin",
    });
  });

  it("defaults role to 'member' when claim is absent", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_no_role",
      organization_id: "org_xyz",
      iat: now,
      exp: now + 300,
    });
    const auth = await verify(token);
    expect(auth.role).toBe("member");
  });

  it("prefers explicit clerk_user_id over sub when both are present", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "fallback_sub",
      clerk_user_id: "user_explicit",
      organization_id: "org_xyz",
      iat: now,
      exp: now + 300,
    });
    const auth = await verify(token);
    expect(auth.clerk_user_id).toBe("user_explicit");
  });

  it("rejects a forged token signed with an untrusted RSA key", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const forged = await signRS256(
      { sub: "user_attacker", organization_id: "org_pwned", iat: now, exp: now + 300 },
      { privateKeyPem: attacker.privateKey },
    );
    await expect(verify(forged)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("rejects an HS256 token (algorithm confusion attack)", async () => {
    const verify = await importVerifier();
    const { SignJWT } = await import("jose");
    const now = Math.floor(Date.now() / 1000);
    const hsToken = await new SignJWT({
      sub: "user_attacker",
      organization_id: "org_xyz",
      iat: now,
      exp: now + 300,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(HS256_SECRET);
    await expect(verify(hsToken)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("rejects an unsigned token (alg: none)", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    // jose refuses to mint `alg: none` tokens — craft manually.
    const header = b64url({ alg: "none", typ: "JWT" });
    const payload = b64url({
      sub: "user_attacker",
      organization_id: "org_xyz",
      iat: now,
      exp: now + 300,
    });
    const noneToken = `${header}.${payload}.`;
    await expect(verify(noneToken)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("accepts a valid signature without the organization_id claim: the claim is optional", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_abc",
      role: "admin",
      iat: now,
      exp: now + 300,
    });
    // Clerk's default session token has no organization: the organization of
    // a request is the path's.
    expect(await verify(token)).toEqual({ clerk_user_id: "user_abc", role: "admin" });
  });

  it("treats an empty-string organization_id as no claim", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_abc",
      organization_id: "",
      iat: now,
      exp: now + 300,
    });
    const auth = await verify(token);
    expect(auth.organization_id).toBeUndefined();
    expect(auth.clerk_user_id).toBe("user_abc");
  });

  it("rejects a valid signature missing BOTH clerk_user_id and sub", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      organization_id: "org_xyz",
      role: "admin",
      iat: now,
      exp: now + 300,
    });
    await expect(verify(token)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      message: expect.stringMatching(/clerk_user_id/i),
    });
  });

  it("rejects an expired token (exp in the past, beyond clockTolerance)", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_abc",
      organization_id: "org_xyz",
      iat: now - 3600,
      exp: now - 60, // expired 60s ago; tolerance is 5s
    });
    await expect(verify(token)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("rejects a not-yet-valid token (nbf in the future, beyond clockTolerance)", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const token = await signRS256({
      sub: "user_abc",
      organization_id: "org_xyz",
      iat: now,
      nbf: now + 600, // valid only in 10 min; tolerance is 5s
      exp: now + 1800,
    });
    await expect(verify(token)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("rejects a token whose signature segment has been tampered with", async () => {
    const verify = await importVerifier();
    const now = Math.floor(Date.now() / 1000);
    const good = await signRS256({
      sub: "user_abc",
      organization_id: "org_xyz",
      iat: now,
      exp: now + 300,
    });
    const parts = good.split(".");
    expect(parts).toHaveLength(3);
    const sig = parts[2]!;
    // Flip first character of the signature to invalidate it.
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const tampered = `${parts[0]}.${parts[1]}.${flipped}`;
    await expect(verify(tampered)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("rejects a structurally malformed token", async () => {
    const verify = await importVerifier();
    await expect(verify("not.a.jwt")).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(verify("only-one-segment")).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });
});

describe("verifyClerkJwt — the optional issuer and authorized-party checks", () => {
  const ISSUER = "https://issuer.example.test";
  const OTHER_ISSUER = "https://other-issuer.example.test";
  const PARTY = "https://console.example.test";
  const OTHER_PARTY = "https://elsewhere.example.test";

  function configure(vars: { CLERK_ISSUER?: string; CLERK_AUTHORIZED_PARTIES?: string }): void {
    vi.stubEnv("CLERK_ISSUER", vars.CLERK_ISSUER ?? "");
    vi.stubEnv("CLERK_AUTHORIZED_PARTIES", vars.CLERK_AUTHORIZED_PARTIES ?? "");
    __resetEnvCacheForTests();
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetEnvCacheForTests();
  });

  async function tokenWith(claims: Record<string, unknown>): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return signRS256({ sub: "user_abc", iat: now, exp: now + 300, ...claims });
  }

  it("both unset: neither iss nor azp is checked", async () => {
    configure({});
    const verify = await importVerifier();
    const auth = await verify(await tokenWith({ iss: OTHER_ISSUER, azp: OTHER_PARTY }));
    expect(auth.clerk_user_id).toBe("user_abc");
    expect(await verify(await tokenWith({}))).toMatchObject({ clerk_user_id: "user_abc" });
  });

  it("with CLERK_ISSUER: accepts the issuer, refuses another one and a token without iss", async () => {
    configure({ CLERK_ISSUER: ISSUER });
    const verify = await importVerifier();
    expect(await verify(await tokenWith({ iss: ISSUER }))).toMatchObject({
      clerk_user_id: "user_abc",
    });
    for (const claims of [{ iss: OTHER_ISSUER }, {}]) {
      await expect(verify(await tokenWith(claims))).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
    }
  });

  it("with CLERK_AUTHORIZED_PARTIES: azp must be present and one of them", async () => {
    configure({ CLERK_AUTHORIZED_PARTIES: ` ${OTHER_PARTY} , ${PARTY} ` });
    const verify = await importVerifier();
    expect(await verify(await tokenWith({ azp: PARTY }))).toMatchObject({
      clerk_user_id: "user_abc",
    });
    expect(await verify(await tokenWith({ azp: OTHER_PARTY }))).toMatchObject({
      clerk_user_id: "user_abc",
    });
    for (const claims of [{ azp: "https://unknown.example.test" }, {}, { azp: "" }]) {
      const refusal = verify(await tokenWith(claims));
      await expect(refusal).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      // The refusal never echoes the claim's value.
      await expect(refusal).rejects.not.toMatchObject({
        message: expect.stringContaining("unknown.example.test"),
      });
    }
  });

  it("with both set: both must match", async () => {
    configure({ CLERK_ISSUER: ISSUER, CLERK_AUTHORIZED_PARTIES: PARTY });
    const verify = await importVerifier();
    expect(await verify(await tokenWith({ iss: ISSUER, azp: PARTY }))).toMatchObject({
      clerk_user_id: "user_abc",
    });
    await expect(verify(await tokenWith({ iss: ISSUER }))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(verify(await tokenWith({ iss: OTHER_ISSUER, azp: PARTY }))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });
});

/**
 * A native app's session token carries no authorized party: its requests have
 * no Origin for the identity provider to record. CLERK_ACCEPT_TOKENS_WITHOUT_AZP
 * (off by default) lets such a token in, and only such a token:
 *
 *  - a token that carries `azp`, whatever its value or type, is held to the
 *    list, with the setting on or off;
 *  - "without" is the key not being in the token: empty, null or of another
 *    type is an `azp` that is refused;
 *  - a token without it must be a session token (`exp` and `sid` present),
 *    and every other check stays: the signature, RS256 only, the issuer, the
 *    expiry, `nbf`, `sub`;
 *  - the setting is the validated configuration's, never the environment's
 *    read on the spot.
 */
describe("verifyClerkJwt — a token without an authorized party (CLERK_ACCEPT_TOKENS_WITHOUT_AZP)", () => {
  const ISSUER = "https://issuer.example.test";
  const OTHER_ISSUER = "https://other-issuer.example.test";
  const PARTY = "https://console.example.test";
  const OTHER_PARTY = "https://app.example.test";
  const UNKNOWN_PARTY = "https://elsewhere.example.test";
  const SUB = "user_native_app_login";
  const SID = "sess_native_app_session";

  /** The three columns of the rule. With the setting on, an empty list does not load. */
  const COLUMNS = {
    noList: { CLERK_AUTHORIZED_PARTIES: "", CLERK_ACCEPT_TOKENS_WITHOUT_AZP: "" },
    listSettingOff: {
      CLERK_AUTHORIZED_PARTIES: `${PARTY},${OTHER_PARTY}`,
      CLERK_ACCEPT_TOKENS_WITHOUT_AZP: "",
    },
    listSettingOn: {
      CLERK_AUTHORIZED_PARTIES: `${PARTY},${OTHER_PARTY}`,
      CLERK_ACCEPT_TOKENS_WITHOUT_AZP: "true",
    },
  } as const;

  type Column = keyof typeof COLUMNS;

  function configure(column: Column, over: Record<string, string> = {}): void {
    vi.stubEnv("CLERK_ISSUER", ISSUER);
    for (const [key, value] of Object.entries({ ...COLUMNS[column], ...over })) {
      vi.stubEnv(key, value);
    }
    __resetEnvCacheForTests();
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetEnvCacheForTests();
  });

  /** The claims of a session token; `omit` leaves keys out, `claims` adds or replaces. */
  function sessionClaims(
    claims: Record<string, unknown> = {},
    omit: string[] = [],
  ): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    const all: Record<string, unknown> = {
      sub: SUB,
      sid: SID,
      iss: ISSUER,
      iat: now,
      nbf: now - 5,
      exp: now + 60,
      ...claims,
    };
    for (const key of omit) delete all[key];
    return all;
  }

  /** A session token signed by the trusted key. Without `azp` unless `claims` brings one. */
  function sessionToken(claims: Record<string, unknown> = {}, omit: string[] = []) {
    return signRS256(sessionClaims(claims, omit));
  }

  /** An `azp` that is in the token and is no listed party. */
  const INVALID_AZP: ReadonlyArray<readonly [string, unknown]> = [
    ["empty", ""],
    ["null", null],
    ["a number", 7],
    ["a list with a listed party in it", [PARTY]],
  ];

  /** The 401, saying nothing of the token. */
  async function expectRefused(token: string | Promise<string>): Promise<void> {
    const verify = await importVerifier();
    const err = (await verify(await token).then(
      () => null,
      (e: unknown) => e,
    )) as { code?: string; message?: string; details?: unknown } | null;
    expect(err, "the token was accepted").not.toBeNull();
    expect(err).toMatchObject({ code: "UNAUTHENTICATED" });
    expect(err?.details).toBeUndefined();
    for (const value of [SUB, SID, "example.test", "EXAMPLE.TEST"]) {
      expect(err?.message).not.toContain(value);
    }
  }

  async function expectAccepted(token: string | Promise<string>): Promise<void> {
    const verify = await importVerifier();
    expect(await verify(await token)).toEqual({ clerk_user_id: SUB, role: "member" });
  }

  /** The two outcomes under one column of the rule, configured anew for each token. */
  function under(column: Column) {
    return {
      accepted: (token: string | Promise<string>): Promise<void> => {
        configure(column);
        return expectAccepted(token);
      },
      refused: (token: string | Promise<string>): Promise<void> => {
        configure(column);
        return expectRefused(token);
      },
    };
  }

  // ----- The rule, cell by cell -----

  describe("no list of parties (the setting off): nothing of azp is checked", () => {
    const { accepted } = under("noList");

    it("azp of any origin: accepted", async () => {
      await accepted(sessionToken({ azp: PARTY }));
      await accepted(sessionToken({ azp: UNKNOWN_PARTY }));
    });

    it.each(INVALID_AZP)("azp %s: accepted", async (_name, azp) => {
      await accepted(sessionToken({ azp }));
    });

    it("no azp: accepted, session token or not", async () => {
      await accepted(sessionToken());
      await accepted(sessionToken({}, ["sid"]));
    });
  });

  describe("a list of parties, the setting off (the default)", () => {
    const { accepted, refused } = under("listSettingOff");

    it("azp on the list: accepted", async () => {
      await accepted(sessionToken({ azp: PARTY }));
      await accepted(sessionToken({ azp: OTHER_PARTY }));
    });

    it("azp not on the list: 401", async () => {
      await refused(sessionToken({ azp: UNKNOWN_PARTY }));
    });

    it.each(INVALID_AZP)("azp %s: 401", async (_name, azp) => {
      await refused(sessionToken({ azp }));
    });

    it("no azp: 401, even for a session token", async () => {
      await refused(sessionToken());
    });

    it.each(["false", "0", "no"])("the setting written as %j is off too", async (value) => {
      configure("listSettingOff", { CLERK_ACCEPT_TOKENS_WITHOUT_AZP: value });
      await expectRefused(sessionToken());
      await expectAccepted(sessionToken({ azp: PARTY }));
    });
  });

  describe("a list of parties, the setting on", () => {
    const { accepted, refused } = under("listSettingOn");

    it("azp on the list: accepted, as always", async () => {
      await accepted(sessionToken({ azp: PARTY }));
      await accepted(sessionToken({ azp: OTHER_PARTY }));
    });

    it("a token with a listed azp is judged as before: neither sid nor exp is asked of it", async () => {
      await accepted(sessionToken({ azp: PARTY }, ["sid"]));
      await accepted(sessionToken({ azp: PARTY }, ["exp"]));
      await accepted(sessionToken({ azp: PARTY }, ["sid", "exp", "nbf"]));
    });

    it("no azp, a session token of the right issuer and key: accepted", async () => {
      await accepted(sessionToken());
      // Nothing else of the token is read differently.
      configure("listSettingOn");
      const verify = await importVerifier();
      expect(
        await verify(
          await sessionToken({ fva: [3, -1], organization_id: "org_xyz", role: "admin" }),
        ),
      ).toEqual({
        clerk_user_id: SUB,
        organization_id: "org_xyz",
        role: "admin",
        first_factor_age_minutes: 3,
      });
    });

    // ----- A token that carries azp is always held to the list -----

    it("azp not on the list: 401, session token or not", async () => {
      await refused(sessionToken({ azp: UNKNOWN_PARTY }));
      await refused(sessionToken({ azp: UNKNOWN_PARTY }, ["sid"]));
    });

    it.each(INVALID_AZP)("azp %s: 401 (it is not a token without azp)", async (_name, azp) => {
      await refused(sessionToken({ azp }));
    });

    it.each([
      ["false", false],
      ["zero", 0],
      ["an object", {}],
      ["an empty list", []],
    ])("azp %s: 401", async (_name, azp) => {
      await refused(sessionToken({ azp }));
    });

    it.each([
      ["with a slash at the end", `${PARTY}/`],
      ["in capitals", PARTY.toUpperCase()],
      ["with a space before", ` ${PARTY}`],
      ["with a space after", `${PARTY} `],
      ["without its scheme", PARTY.replace("https://", "")],
    ])("azp equal to a listed party but %s: 401", async (_name, azp) => {
      await refused(sessionToken({ azp }));
    });

    // ----- A token without azp must be a session token -----

    it("no azp and no sid: 401", async () => {
      await refused(sessionToken({}, ["sid"]));
    });

    it.each([
      ["empty", ""],
      ["null", null],
      ["a number", 12],
    ])("no azp and a sid that is %s: 401", async (_name, sid) => {
      await refused(sessionToken({ sid }));
    });

    it("no azp and no exp: 401", async () => {
      await refused(sessionToken({}, ["exp"]));
    });

    it("no azp and expired: 401", async () => {
      const now = Math.floor(Date.now() / 1000);
      await refused(sessionToken({ iat: now - 3600, nbf: now - 3600, exp: now - 60 }));
    });

    it("no azp and nbf in the future: 401", async () => {
      const now = Math.floor(Date.now() / 1000);
      await refused(sessionToken({ nbf: now + 600, exp: now + 1800 }));
    });

    // ----- And every other check stays -----

    it("no azp and another issuer: 401", async () => {
      await refused(sessionToken({ iss: OTHER_ISSUER }));
    });

    it("no azp and no iss: 401", async () => {
      await refused(sessionToken({}, ["iss"]));
    });

    it("no azp, signed by another key: 401", async () => {
      await refused(signRS256(sessionClaims(), { privateKeyPem: attacker.privateKey }));
    });

    it("no azp, in HS256: 401", async () => {
      const { SignJWT } = await import("jose");
      await refused(
        new SignJWT(sessionClaims())
          .setProtectedHeader({ alg: "HS256", typ: "JWT" })
          .sign(HS256_SECRET),
      );
    });

    it("no azp, with alg none: 401", async () => {
      await refused(`${b64url({ alg: "none", typ: "JWT" })}.${b64url(sessionClaims())}.`);
    });

    it("no azp and no sub: 401", async () => {
      await refused(sessionToken({}, ["sub"]));
    });

    it("the library is asked for RS256 only and for the issuer, with or without azp", async () => {
      // The key set of this file hands the same RS256 key to any token, so a
      // wider list of algorithms would not show in a token's fate: what the
      // verifier asks of the library is read instead.
      configure("listSettingOn");
      const jose = await import("jose");
      const spy = vi.spyOn(jose, "jwtVerify");
      try {
        const verify = await importVerifier();
        await verify(await sessionToken());
        await verify(await sessionToken({ azp: PARTY }));
        expect(spy).toHaveBeenCalledTimes(2);
        for (const call of spy.mock.calls) {
          expect(call[2]).toEqual({ algorithms: ["RS256"], clockTolerance: "5s", issuer: ISSUER });
        }
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ----- The setting is the validated configuration's -----

  it("the environment read on the spot switches nothing: off stays off", async () => {
    configure("listSettingOff");
    const verify = await importVerifier();
    // The configuration is loaded, with the setting off.
    await expect(verify(await sessionToken())).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    vi.stubEnv("CLERK_ACCEPT_TOKENS_WITHOUT_AZP", "true");
    await expectRefused(sessionToken());
  });

  it("the setting is on when the configuration says so, however it was written", async () => {
    configure("listSettingOn", { CLERK_ACCEPT_TOKENS_WITHOUT_AZP: " YES " });
    await expectAccepted(sessionToken());
    // Loaded: the environment changing afterwards changes nothing.
    vi.stubEnv("CLERK_ACCEPT_TOKENS_WITHOUT_AZP", "false");
    await expectAccepted(sessionToken());
  });

  it.each([
    ["without the issuer", { CLERK_ISSUER: "" }],
    ["without the list of parties", { CLERK_AUTHORIZED_PARTIES: "" }],
    ["with a value that is neither true nor false", { CLERK_ACCEPT_TOKENS_WITHOUT_AZP: "enabled" }],
  ])("the setting %s lets no token in: the configuration does not load", async (_name, over) => {
    configure("listSettingOn", over);
    const verify = await importVerifier();
    for (const token of [await sessionToken(), await sessionToken({ azp: PARTY })]) {
      await expect(verify(token)).rejects.toMatchObject({ name: "EnvValidationError" });
    }
  });
});
