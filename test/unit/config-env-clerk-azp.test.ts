/**
 * Unit — the setting that lets a login token without an authorized party in
 * (`CLERK_ACCEPT_TOKENS_WITHOUT_AZP`, src/config/env.ts):
 *
 *  - off unless it is switched on, and a value that is neither true nor false
 *    is refused: a typo switches nothing;
 *  - on, the configuration loads only with the issuer, the key set's address
 *    and the list of authorized parties, in every NODE_ENV. The refusal names
 *    the variable that is missing and carries no value;
 *  - off, nothing is asked that was not asked before;
 *  - the warning a process logs at start says the setting is on by its name,
 *    never a value, and the server logs it once when it is built
 *    (`buildServer`, src/bootstrap/server.ts, with its real logger writing to
 *    a list; the error tracker and the cache are mocked as in
 *    server-sentry.test.ts, so that nothing is opened).
 *
 * Every value is synthetic.
 */
import type * as fastifyTypes from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

// What the server's logger wrote, one JSON line each.
const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));

// The real framework, with the logger's lines kept here instead of written out.
vi.mock("fastify", async () => {
  const actual = await vi.importActual<typeof fastifyTypes>("fastify");
  const build = (options: fastifyTypes.FastifyServerOptions = {}) =>
    actual.default({
      ...options,
      logger: {
        ...(typeof options.logger === "object" ? options.logger : {}),
        stream: { write: (line: string) => void logged.push(line) },
      },
    });
  return { ...actual, default: build, fastify: build };
});

vi.mock("@sentry/node", () => ({
  setupFastifyErrorHandler: vi.fn(() => undefined),
  init: vi.fn(() => undefined),
  captureException: vi.fn(() => undefined),
  close: vi.fn(async () => true),
}));

vi.mock("@/lib/redis.js", () => ({
  getRedis: () => ({ defineCommand: () => undefined }),
  createBullMQConnection: () => ({}),
  closeRedis: async () => undefined,
  __resetRedisStateForTests: () => undefined,
}));

import { buildServer } from "@/bootstrap/server.js";
import {
  __resetEnvCacheForTests,
  EnvValidationError,
  loadEnv,
  startupWarnings,
} from "@/config/env.js";

const FLAG = "CLERK_ACCEPT_TOKENS_WITHOUT_AZP";
const ISSUER = "https://issuer.example.test";
const JWKS_URL = "https://keys.example.test/.well-known/jwks.json";
const PARTY = "https://app.example.test";
const OTHER_PARTY = "https://console.example.test";

/** The three variables the setting needs, each with a value. */
const NEEDED = {
  CLERK_ISSUER: ISSUER,
  CLERK_JWKS_URL: JWKS_URL,
  CLERK_AUTHORIZED_PARTIES: `${PARTY},${OTHER_PARTY}`,
} as const;
type Needed = keyof typeof NEEDED;
const NEEDED_KEYS = Object.keys(NEEDED) as Needed[];

/** Enough to load in every NODE_ENV, production included; nothing of the login's checks. */
const base = {
  DATABASE_URL: "postgres://test:test@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  CLERK_WEBHOOK_SECRET: "test-webhook-secret",
  STAFF_JWT_SECRET: "x".repeat(48),
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  GOOGLE_REDIRECT_URI: "https://example.com/oauth",
  GOOGLE_WEBHOOK_SECRET: "test-google-webhook-secret",
  GOOGLE_TOKEN_ENC_KEY: "x".repeat(44),
  STRIPE_SECRET_KEY: "test-stripe-key",
  META_API_BASE_URL: "https://meta-api.example.com",
  META_API_APP_ID: "00000000-0000-7000-8000-000000000001",
  META_API_KEY_ID: "00000000-0000-7000-8000-000000000002",
  META_API_PRIVATE_KEY_PEM: "test-not-a-key",
  AEAD_MASTER_KEY: "a".repeat(64),
  META_API_TIMEOUT_MS: "12000",
  STRIPE_WEBHOOK_SECRET: "test-stripe-webhook-secret",
  STRIPE_PLATFORM_ACCOUNT_ID: "test-platform-account",
  STRIPE_CONNECT_CLIENT_ID: "test-connect-client",
  STRIPE_WEBHOOK_SECRET_PLATFORM: "test-stripe-platform-secret",
  LOG_LEVEL: "info",
} as const;

const NODE_ENVS = ["development", "test", "staging", "production"] as const;

function load(vars: Record<string, string>) {
  return loadEnv({ ...base, ...vars } as unknown as NodeJS.ProcessEnv);
}

/** The refusal of a configuration that must not load. */
function refusalOf(vars: Record<string, string>): EnvValidationError {
  try {
    load(vars);
  } catch (err) {
    expect(err).toBeInstanceOf(EnvValidationError);
    return err as EnvValidationError;
  }
  throw new Error("the configuration loaded");
}

/** The three needed variables without one of them. */
function without(key: Needed): Record<string, string> {
  return { ...NEEDED, [key]: "" };
}

describe("env schema — CLERK_ACCEPT_TOKENS_WITHOUT_AZP", () => {
  it.each([undefined, "", "   "])("is off when it is not set (%j)", (value) => {
    const cfg = load({
      NODE_ENV: "development",
      ...NEEDED,
      ...(value === undefined ? {} : { [FLAG]: value }),
    });
    expect(cfg.CLERK_ACCEPT_TOKENS_WITHOUT_AZP).toBe(false);
  });

  it.each(["false", "0", "no", " FALSE "])("is off with %j", (value) => {
    expect(load({ NODE_ENV: "development", ...NEEDED, [FLAG]: value })).toMatchObject({
      [FLAG]: false,
    });
  });

  it.each(["true", "1", "yes", " TRUE "])(
    "is on with %j, when the issuer, the key set and the parties are set",
    (value) => {
      expect(load({ NODE_ENV: "development", ...NEEDED, [FLAG]: value })).toMatchObject({
        [FLAG]: true,
      });
    },
  );

  it.each(["on", "enabled", "tru", "2", "y", "enable-please"])(
    "a value that is neither true nor false (%j) is refused, and switches nothing on",
    (value) => {
      const refusal = refusalOf({ NODE_ENV: "development", ...NEEDED, [FLAG]: value });
      expect(refusal.issues.map((i) => i.path)).toEqual([FLAG]);
      if (value.length > 3) expect(refusal.message).not.toContain(value);
    },
  );

  describe.each(NODE_ENVS)("on, in NODE_ENV=%s", (nodeEnv) => {
    it("loads with the three variables", () => {
      expect(load({ NODE_ENV: nodeEnv, ...NEEDED, [FLAG]: "true" })).toMatchObject({
        [FLAG]: true,
        CLERK_ISSUER: ISSUER,
        CLERK_AUTHORIZED_PARTIES: [PARTY, OTHER_PARTY],
      });
    });

    it.each(NEEDED_KEYS)("does not load without %s, and the refusal names it", (key) => {
      const refusal = refusalOf({ NODE_ENV: nodeEnv, ...without(key), [FLAG]: "true" });
      // Nothing else is wrong with this configuration.
      expect(new Set(refusal.issues.map((i) => i.path))).toEqual(new Set([key]));
      expect(refusal.message).toContain(key);
    });
  });

  it("on without any of the three: each one is named", () => {
    const refusal = refusalOf({ NODE_ENV: "development", [FLAG]: "true" });
    expect(new Set(refusal.issues.map((i) => i.path))).toEqual(new Set(NEEDED_KEYS));
  });

  it.each([",", " , ", " ,, "])("a list of parties with no party in it (%j) is no list", (list) => {
    const refusal = refusalOf({
      NODE_ENV: "development",
      ...NEEDED,
      CLERK_AUTHORIZED_PARTIES: list,
      [FLAG]: "true",
    });
    expect(refusal.issues.map((i) => i.path)).toEqual(["CLERK_AUTHORIZED_PARTIES"]);
  });

  it.each(NEEDED_KEYS)("the refusal for a missing %s carries no value", (key) => {
    const refusal = refusalOf({ NODE_ENV: "production", ...without(key), [FLAG]: "true" });
    const said = `${refusal.message} ${JSON.stringify(refusal.issues)}`;
    for (const value of [ISSUER, JWKS_URL, PARTY, OTHER_PARTY, "example.test"]) {
      expect(said).not.toContain(value);
    }
  });

  it.each(["", "false"])("off (%j), nothing more is asked than before", (value) => {
    for (const vars of [{}, without("CLERK_ISSUER"), without("CLERK_AUTHORIZED_PARTIES")]) {
      expect(load({ NODE_ENV: "development", ...vars, [FLAG]: value })).toMatchObject({
        [FLAG]: false,
      });
    }
    // Production still asks for the key set, as it did, and for nothing else.
    expect(load({ NODE_ENV: "production", CLERK_JWKS_URL: JWKS_URL, [FLAG]: value })).toMatchObject(
      { [FLAG]: false },
    );
  });
});

describe("startupWarnings — the setting said once at start", () => {
  it("off: nothing to say", () => {
    expect(startupWarnings(load({ NODE_ENV: "production", ...NEEDED }))).toEqual([]);
    expect(startupWarnings(load({ NODE_ENV: "development" }))).toEqual([]);
  });

  it("on: one line, with the setting's name and no value", () => {
    const warnings = startupWarnings(load({ NODE_ENV: "production", ...NEEDED, [FLAG]: "true" }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(FLAG);
    for (const value of [ISSUER, JWKS_URL, PARTY, OTHER_PARTY, "example.test", "https://"]) {
      expect(warnings[0]).not.toContain(value);
    }
  });
});

describe("buildServer — the warning in the server's log", () => {
  afterEach(() => {
    logged.length = 0;
    vi.unstubAllEnvs();
    __resetEnvCacheForTests();
  });

  /** Builds the server with this environment and gives back what it logged. */
  async function logOfServerBuiltWith(vars: Record<string, string>) {
    for (const [key, value] of Object.entries({ ...base, NODE_ENV: "test", ...vars })) {
      vi.stubEnv(key, value);
    }
    __resetEnvCacheForTests();
    logged.length = 0;
    const app = await buildServer();
    await app.close();
    return logged.map((line) => JSON.parse(line) as { level: number; msg?: string });
  }

  it("on: one warning names the setting, and no line of the log carries a value", async () => {
    const lines = await logOfServerBuiltWith({ ...NEEDED, [FLAG]: "true" });
    const warnings = lines.filter((line) => line.level === 40 && line.msg?.includes(FLAG));
    expect(warnings).toHaveLength(1);
    for (const value of [ISSUER, JWKS_URL, PARTY, OTHER_PARTY, "example.test"]) {
      expect(logged.join("")).not.toContain(value);
    }
  });

  it("off: the log does not speak of the setting", async () => {
    const lines = await logOfServerBuiltWith({ ...NEEDED });
    expect(lines.filter((line) => line.msg?.includes(FLAG))).toEqual([]);
    expect(logged.join("")).not.toContain(FLAG);
  });
});
