import { describe, expect, it } from "vitest";

import { EnvValidationError, loadEnv } from "@/config/env.js";

/**
 * The FAQ limits: how many non-archived items an organization may hold, and
 * how many items one import may carry. Integers with bounds and defaults.
 */

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://localhost/db",
  REDIS_URL: "redis://localhost:6379",
} as const;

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

describe("env schema — FAQ limits", () => {
  it("defaults: 2000 items per organization, 500 per import", () => {
    const cfg = load({});
    expect(cfg.FAQ_MAX_ITEMS_PER_ORGANIZATION).toBe(2000);
    expect(cfg.FAQ_IMPORT_MAX_ITEMS).toBe(500);
  });

  it("an empty value counts as absent", () => {
    const cfg = load({ FAQ_MAX_ITEMS_PER_ORGANIZATION: "", FAQ_IMPORT_MAX_ITEMS: " " });
    expect(cfg.FAQ_MAX_ITEMS_PER_ORGANIZATION).toBe(2000);
    expect(cfg.FAQ_IMPORT_MAX_ITEMS).toBe(500);
  });

  it("accepts the bounds", () => {
    expect(load({ FAQ_MAX_ITEMS_PER_ORGANIZATION: "1" }).FAQ_MAX_ITEMS_PER_ORGANIZATION).toBe(1);
    expect(load({ FAQ_MAX_ITEMS_PER_ORGANIZATION: "100000" }).FAQ_MAX_ITEMS_PER_ORGANIZATION).toBe(
      100000,
    );
    expect(load({ FAQ_IMPORT_MAX_ITEMS: "1" }).FAQ_IMPORT_MAX_ITEMS).toBe(1);
    expect(load({ FAQ_IMPORT_MAX_ITEMS: "5000" }).FAQ_IMPORT_MAX_ITEMS).toBe(5000);
  });

  it("refuses values out of bounds or not whole numbers", () => {
    for (const value of ["0", "100001", "1.5", "many"]) {
      expect(issuePaths({ FAQ_MAX_ITEMS_PER_ORGANIZATION: value }), value).toContain(
        "FAQ_MAX_ITEMS_PER_ORGANIZATION",
      );
    }
    for (const value of ["0", "5001", "2.5", "many"]) {
      expect(issuePaths({ FAQ_IMPORT_MAX_ITEMS: value }), value).toContain("FAQ_IMPORT_MAX_ITEMS");
    }
  });
});
