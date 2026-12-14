import { describe, expect, it } from "vitest";

import { EnvValidationError, loadEnv } from "@/config/env.js";

import {
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
} from "@/integration/knowledge-messages.schema.js";

/**
 * The FAQ limits: how many non-archived items an organization may hold, how
 * many items one import may carry, and for how many hours the text of an
 * unanswered search is kept. Integers with bounds and defaults.
 *
 * And the synchronization of the search copy: whether it is on, how long a
 * request waits for its result before it is sent again, how many times it is
 * sent, and the names of the two knowledge queues.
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

  it("the text of an unanswered search is kept 24 hours by default", () => {
    expect(load({}).FAQ_UNANSWERED_TEXT_HOURS).toBe(24);
    expect(load({ FAQ_UNANSWERED_TEXT_HOURS: " " }).FAQ_UNANSWERED_TEXT_HOURS).toBe(24);
  });

  it("the hours go from 1 to 168 (one week), whole", () => {
    expect(load({ FAQ_UNANSWERED_TEXT_HOURS: "1" }).FAQ_UNANSWERED_TEXT_HOURS).toBe(1);
    expect(load({ FAQ_UNANSWERED_TEXT_HOURS: "168" }).FAQ_UNANSWERED_TEXT_HOURS).toBe(168);
    for (const value of ["0", "169", "-1", "1.5", "a day"]) {
      expect(issuePaths({ FAQ_UNANSWERED_TEXT_HOURS: value }), value).toContain(
        "FAQ_UNANSWERED_TEXT_HOURS",
      );
    }
  });
});

describe("env schema — FAQ search copy", () => {
  it("is on by default, and an empty value counts as absent", () => {
    expect(load({}).FAQ_INDEX_ENABLED).toBe(true);
    expect(load({ FAQ_INDEX_ENABLED: "" }).FAQ_INDEX_ENABLED).toBe(true);
    expect(load({ FAQ_INDEX_ENABLED: "  " }).FAQ_INDEX_ENABLED).toBe(true);
  });

  it("the text false turns it off", () => {
    for (const value of ["false", "FALSE", " false ", "0", "no"]) {
      expect(load({ FAQ_INDEX_ENABLED: value }).FAQ_INDEX_ENABLED, value).toBe(false);
    }
    for (const value of ["true", "TRUE", "1", "yes"]) {
      expect(load({ FAQ_INDEX_ENABLED: value }).FAQ_INDEX_ENABLED, value).toBe(true);
    }
  });

  it("refuses a value that is neither true nor false", () => {
    for (const value of ["flase", "off", "2", "maybe"]) {
      expect(issuePaths({ FAQ_INDEX_ENABLED: value }), value).toContain("FAQ_INDEX_ENABLED");
    }
  });

  it("a request waits 120 seconds for its result by default, from 30 to 3600", () => {
    expect(load({}).FAQ_INDEX_RETRY_SECONDS).toBe(120);
    expect(load({ FAQ_INDEX_RETRY_SECONDS: " " }).FAQ_INDEX_RETRY_SECONDS).toBe(120);
    expect(load({ FAQ_INDEX_RETRY_SECONDS: "30" }).FAQ_INDEX_RETRY_SECONDS).toBe(30);
    expect(load({ FAQ_INDEX_RETRY_SECONDS: "3600" }).FAQ_INDEX_RETRY_SECONDS).toBe(3600);
    for (const value of ["29", "3601", "60.5", "a minute"]) {
      expect(issuePaths({ FAQ_INDEX_RETRY_SECONDS: value }), value).toContain(
        "FAQ_INDEX_RETRY_SECONDS",
      );
    }
  });

  it("a request is sent 5 times by default, from 1 to 20", () => {
    expect(load({}).FAQ_INDEX_MAX_ATTEMPTS).toBe(5);
    expect(load({ FAQ_INDEX_MAX_ATTEMPTS: "" }).FAQ_INDEX_MAX_ATTEMPTS).toBe(5);
    expect(load({ FAQ_INDEX_MAX_ATTEMPTS: "1" }).FAQ_INDEX_MAX_ATTEMPTS).toBe(1);
    expect(load({ FAQ_INDEX_MAX_ATTEMPTS: "20" }).FAQ_INDEX_MAX_ATTEMPTS).toBe(20);
    for (const value of ["0", "21", "2.5", "many"]) {
      expect(issuePaths({ FAQ_INDEX_MAX_ATTEMPTS: value }), value).toContain(
        "FAQ_INDEX_MAX_ATTEMPTS",
      );
    }
  });

  it("the queue names default to the ones of the harness contract", () => {
    const cfg = load({});
    expect(cfg.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT);
    expect(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe(KNOWLEDGE_RESULTS_QUEUE_DEFAULT);
    expect(cfg.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe("bevox.knowledge.requests");
    expect(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe("bevox.knowledge.results");
    expect(load({ KNOWLEDGE_REQUESTS_QUEUE_NAME: " " }).KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe(
      KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
    );
  });

  it("takes other queue names, trimmed, and refuses one with a colon", () => {
    const cfg = load({
      KNOWLEDGE_REQUESTS_QUEUE_NAME: " test.knowledge.requests ",
      KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge.results",
    });
    expect(cfg.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe("test.knowledge.requests");
    expect(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe("test.knowledge.results");
    // A queue name with a colon is refused by the queue library.
    expect(issuePaths({ KNOWLEDGE_REQUESTS_QUEUE_NAME: "bevox:knowledge" })).toContain(
      "KNOWLEDGE_REQUESTS_QUEUE_NAME",
    );
    expect(issuePaths({ KNOWLEDGE_RESULTS_QUEUE_NAME: "bevox:knowledge" })).toContain(
      "KNOWLEDGE_RESULTS_QUEUE_NAME",
    );
  });

  it("refuses the same name for the two queues", () => {
    expect(
      issuePaths({
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_RESULTS_QUEUE_NAME: "same.queue",
      }),
    ).toContain("KNOWLEDGE_RESULTS_QUEUE_NAME");
  });
});
