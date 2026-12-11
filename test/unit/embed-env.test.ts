import { afterEach, describe, expect, it } from "vitest";

import {
  __resetEnvCacheForTests,
  EnvValidationError,
  embedEnabled,
  loadEnv,
} from "@/config/env.js";

/**
 * The embedded access variables: two secrets that come together or not at
 * all (each at least 32 characters), and three integers with bounds and
 * defaults. Neither secret is required in production. Values are obviously
 * fake.
 */

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://localhost/db",
  REDIS_URL: "redis://localhost:6379",
} as const;

const JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const EMBED_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_CODE_TTL_SECONDS",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;
const BASE_KEYS = ["NODE_ENV", "DATABASE_URL", "REDIS_URL"] as const;

function load(extra: Record<string, string>) {
  return loadEnv({ ...base, ...extra } as unknown as NodeJS.ProcessEnv);
}

function issuePaths(extra: Record<string, string>): string[] {
  try {
    load(extra);
  } catch (err) {
    expect(err).toBeInstanceOf(EnvValidationError);
    return (err as EnvValidationError).issues.map((i) => i.path);
  }
  throw new Error("loadEnv should have thrown");
}

describe("env schema — embedded access", () => {
  it("with no embed variable, the defaults hold and both secrets are absent", () => {
    const cfg = load({});
    expect(cfg.EMBED_JWT_SECRET).toBeUndefined();
    expect(cfg.EMBED_SERVICE_SECRET).toBeUndefined();
    expect(cfg.EMBED_CODE_TTL_SECONDS).toBe(60);
    expect(cfg.EMBED_ACCESS_TTL_SECONDS).toBe(900);
    expect(cfg.PARTNER_RATE_LIMIT_PER_MINUTE).toBe(120);
  });

  it("an empty value counts as absent", () => {
    const cfg = load({
      EMBED_JWT_SECRET: "",
      EMBED_SERVICE_SECRET: "  ",
      EMBED_CODE_TTL_SECONDS: "",
      EMBED_ACCESS_TTL_SECONDS: "",
      PARTNER_RATE_LIMIT_PER_MINUTE: "",
    });
    expect(cfg.EMBED_JWT_SECRET).toBeUndefined();
    expect(cfg.EMBED_SERVICE_SECRET).toBeUndefined();
    expect(cfg.EMBED_CODE_TTL_SECONDS).toBe(60);
    expect(cfg.EMBED_ACCESS_TTL_SECONDS).toBe(900);
    expect(cfg.PARTNER_RATE_LIMIT_PER_MINUTE).toBe(120);
  });

  it("accepts both secrets together", () => {
    const cfg = load({ EMBED_JWT_SECRET: JWT_SECRET, EMBED_SERVICE_SECRET: SERVICE_SECRET });
    expect(cfg.EMBED_JWT_SECRET).toBe(JWT_SECRET);
    expect(cfg.EMBED_SERVICE_SECRET).toBe(SERVICE_SECRET);
  });

  it("refuses the JWT secret without the service secret", () => {
    expect(issuePaths({ EMBED_JWT_SECRET: JWT_SECRET })).toContain("EMBED_SERVICE_SECRET");
  });

  it("refuses the service secret without the JWT secret", () => {
    expect(issuePaths({ EMBED_SERVICE_SECRET: SERVICE_SECRET })).toContain("EMBED_JWT_SECRET");
  });

  it.each(["EMBED_JWT_SECRET", "EMBED_SERVICE_SECRET"] as const)(
    "refuses a 31-character %s and accepts a 32-character one",
    (name) => {
      const other = name === "EMBED_JWT_SECRET" ? "EMBED_SERVICE_SECRET" : "EMBED_JWT_SECRET";
      const pair = { [other]: "y".repeat(40) };
      expect(issuePaths({ ...pair, [name]: "x".repeat(31) })).toContain(name);
      const cfg = load({ ...pair, [name]: "x".repeat(32) });
      expect(cfg[name]).toBe("x".repeat(32));
    },
  );

  it("does not require the secrets in production", () => {
    let issues: string[] = [];
    try {
      load({ NODE_ENV: "production" });
    } catch (err) {
      issues = (err as EnvValidationError).issues.map((i) => i.path);
    }
    expect(issues).not.toContain("EMBED_JWT_SECRET");
    expect(issues).not.toContain("EMBED_SERVICE_SECRET");
  });

  it.each([
    ["EMBED_CODE_TTL_SECONDS", 10, 600],
    ["EMBED_ACCESS_TTL_SECONDS", 30, 3600],
    ["PARTNER_RATE_LIMIT_PER_MINUTE", 1, 10000],
  ] as const)("%s accepts %i to %i and refuses outside", (name, min, max) => {
    expect(load({ [name]: String(min) })[name]).toBe(min);
    expect(load({ [name]: String(max) })[name]).toBe(max);
    expect(issuePaths({ [name]: String(min - 1) })).toContain(name);
    expect(issuePaths({ [name]: String(max + 1) })).toContain(name);
    expect(issuePaths({ [name]: `${min}.5` })).toContain(name);
    expect(issuePaths({ [name]: "many" })).toContain(name);
  });
});

describe("embedEnabled", () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of [...EMBED_KEYS, ...BASE_KEYS]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    __resetEnvCacheForTests();
  });

  function setEnv(values: Partial<Record<(typeof EMBED_KEYS)[number], string>>): void {
    for (const key of [...EMBED_KEYS, ...BASE_KEYS]) {
      if (!(key in saved)) saved[key] = process.env[key];
      delete process.env[key];
    }
    Object.assign(process.env, base, values);
    __resetEnvCacheForTests();
  }

  it("is false with no secret", () => {
    setEnv({});
    expect(embedEnabled()).toBe(false);
  });

  it("is true with both secrets", () => {
    setEnv({ EMBED_JWT_SECRET: JWT_SECRET, EMBED_SERVICE_SECRET: SERVICE_SECRET });
    expect(embedEnabled()).toBe(true);
  });
});
