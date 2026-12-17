import { describe, expect, it } from "vitest";

import { EnvValidationError, loadEnv } from "@/config/env.js";

import {
  KNOWLEDGE_BATCH_QUEUE_DEFAULT,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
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
 * sent, and the names of the three knowledge queues, which must differ.
 *
 * And the requests that call a model: whether they are on, how many an
 * organization may make, how long one waits for its result, and how many
 * times an unanswered search is triaged.
 *
 * And the test questions and the evaluation rounds: how many generations and
 * rounds an organization may have in one day, how long each waits for its
 * result, and the least and the most test questions of an evaluation.
 *
 * And the auditor: how many reports an organization may ask for in one day,
 * how many messages it may send the auditor, and how long a report waits for
 * its result.
 *
 * And the "FAQ ready" reading: the least pass rate of the measured test
 * questions, in percent.
 */

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://localhost/db",
  REDIS_URL: "redis://localhost:6379",
} as const;

function load(extra: Record<string, string>) {
  return loadEnv({ ...base, ...extra } as unknown as NodeJS.ProcessEnv);
}

function issuesOf(extra: Record<string, string>): Array<{ path: string; message: string }> {
  try {
    load(extra);
  } catch (err) {
    expect(err).toBeInstanceOf(EnvValidationError);
    return (err as EnvValidationError).issues;
  }
  throw new Error("loadEnv should have thrown");
}

function issuePaths(extra: Record<string, string>): string[] {
  return issuesOf(extra).map((i) => i.path);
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
    expect(cfg.KNOWLEDGE_BATCH_QUEUE_NAME).toBe(KNOWLEDGE_BATCH_QUEUE_DEFAULT);
    expect(cfg.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe("bevox.knowledge.requests");
    expect(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe("bevox.knowledge.results");
    expect(cfg.KNOWLEDGE_BATCH_QUEUE_NAME).toBe("bevox.knowledge.batch");
    expect(load({ KNOWLEDGE_REQUESTS_QUEUE_NAME: " " }).KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe(
      KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
    );
    expect(load({ KNOWLEDGE_BATCH_QUEUE_NAME: " " }).KNOWLEDGE_BATCH_QUEUE_NAME).toBe(
      KNOWLEDGE_BATCH_QUEUE_DEFAULT,
    );
  });

  it("takes other queue names, trimmed, and refuses one with a colon", () => {
    const cfg = load({
      KNOWLEDGE_REQUESTS_QUEUE_NAME: " test.knowledge.requests ",
      KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge.results",
      KNOWLEDGE_BATCH_QUEUE_NAME: " test.knowledge.batch ",
    });
    expect(cfg.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe("test.knowledge.requests");
    expect(cfg.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe("test.knowledge.results");
    expect(cfg.KNOWLEDGE_BATCH_QUEUE_NAME).toBe("test.knowledge.batch");
    // A queue name with a colon is refused by the queue library.
    expect(issuePaths({ KNOWLEDGE_REQUESTS_QUEUE_NAME: "bevox:knowledge" })).toContain(
      "KNOWLEDGE_REQUESTS_QUEUE_NAME",
    );
    expect(issuePaths({ KNOWLEDGE_RESULTS_QUEUE_NAME: "bevox:knowledge" })).toContain(
      "KNOWLEDGE_RESULTS_QUEUE_NAME",
    );
    expect(issuePaths({ KNOWLEDGE_BATCH_QUEUE_NAME: "bevox:knowledge" })).toContain(
      "KNOWLEDGE_BATCH_QUEUE_NAME",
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

  it("the three queue names differ: each pair that is the same is refused, and named", () => {
    expect(
      issuesOf({
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_RESULTS_QUEUE_NAME: "same.queue",
      }),
    ).toEqual([
      {
        path: "KNOWLEDGE_RESULTS_QUEUE_NAME",
        message: "KNOWLEDGE_RESULTS_QUEUE_NAME must differ from KNOWLEDGE_REQUESTS_QUEUE_NAME",
      },
    ]);
    expect(
      issuesOf({
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_BATCH_QUEUE_NAME: "same.queue",
      }),
    ).toEqual([
      {
        path: "KNOWLEDGE_BATCH_QUEUE_NAME",
        message: "KNOWLEDGE_BATCH_QUEUE_NAME must differ from KNOWLEDGE_REQUESTS_QUEUE_NAME",
      },
    ]);
    expect(
      issuesOf({
        KNOWLEDGE_RESULTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_BATCH_QUEUE_NAME: "same.queue",
      }),
    ).toEqual([
      {
        path: "KNOWLEDGE_BATCH_QUEUE_NAME",
        message: "KNOWLEDGE_BATCH_QUEUE_NAME must differ from KNOWLEDGE_RESULTS_QUEUE_NAME",
      },
    ]);
  });

  it("a batch queue named as the default of another queue is refused too", () => {
    // Only one name was set: the other is the default it collides with.
    expect(issuePaths({ KNOWLEDGE_BATCH_QUEUE_NAME: KNOWLEDGE_REQUESTS_QUEUE_DEFAULT })).toEqual([
      "KNOWLEDGE_BATCH_QUEUE_NAME",
    ]);
    expect(issuePaths({ KNOWLEDGE_BATCH_QUEUE_NAME: KNOWLEDGE_RESULTS_QUEUE_DEFAULT })).toEqual([
      "KNOWLEDGE_BATCH_QUEUE_NAME",
    ]);
    expect(issuePaths({ KNOWLEDGE_REQUESTS_QUEUE_NAME: KNOWLEDGE_BATCH_QUEUE_DEFAULT })).toEqual([
      "KNOWLEDGE_BATCH_QUEUE_NAME",
    ]);
  });

  it("the three names the same are refused once per pair", () => {
    expect(
      issuePaths({
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_RESULTS_QUEUE_NAME: "same.queue",
        KNOWLEDGE_BATCH_QUEUE_NAME: "same.queue",
      }).sort(),
    ).toEqual([
      "KNOWLEDGE_BATCH_QUEUE_NAME",
      "KNOWLEDGE_BATCH_QUEUE_NAME",
      "KNOWLEDGE_RESULTS_QUEUE_NAME",
    ]);
  });
});

describe("env schema — FAQ requests that call a model", () => {
  const numbers = [
    { name: "FAQ_AI_SUGGEST_PER_MINUTE", fallback: 10, min: 1, max: 1000 },
    { name: "FAQ_AI_VALIDATE_PER_MINUTE", fallback: 10, min: 1, max: 1000 },
    { name: "FAQ_AI_TRIAGE_PER_DAY", fallback: 300, min: 1, max: 100_000 },
    { name: "FAQ_AI_REQUEST_TIMEOUT_SECONDS", fallback: 120, min: 30, max: 3600 },
    { name: "FAQ_AI_TRIAGE_TIMEOUT_SECONDS", fallback: 600, min: 60, max: 7200 },
    { name: "FAQ_AI_TRIAGE_MAX_ATTEMPTS", fallback: 2, min: 1, max: 10 },
  ] as const;

  it("are on by default, and an empty value counts as absent", () => {
    expect(load({}).FAQ_AI_ENABLED).toBe(true);
    expect(load({ FAQ_AI_ENABLED: "" }).FAQ_AI_ENABLED).toBe(true);
    expect(load({ FAQ_AI_ENABLED: "  " }).FAQ_AI_ENABLED).toBe(true);
  });

  it("the text false turns them off", () => {
    for (const value of ["false", "FALSE", " false ", "0", "no"]) {
      expect(load({ FAQ_AI_ENABLED: value }).FAQ_AI_ENABLED, value).toBe(false);
    }
    for (const value of ["true", "TRUE", "1", "yes"]) {
      expect(load({ FAQ_AI_ENABLED: value }).FAQ_AI_ENABLED, value).toBe(true);
    }
  });

  it("refuses a value that is neither true nor false", () => {
    for (const value of ["flase", "off", "2", "maybe"]) {
      expect(issuePaths({ FAQ_AI_ENABLED: value }), value).toContain("FAQ_AI_ENABLED");
    }
  });

  it("turning them off leaves the search copy on, and the other way round", () => {
    const aiOff = load({ FAQ_AI_ENABLED: "false" });
    expect(aiOff.FAQ_AI_ENABLED).toBe(false);
    expect(aiOff.FAQ_INDEX_ENABLED).toBe(true);
    const indexOff = load({ FAQ_INDEX_ENABLED: "false" });
    expect(indexOff.FAQ_AI_ENABLED).toBe(true);
    expect(indexOff.FAQ_INDEX_ENABLED).toBe(false);
  });

  it("defaults: 10 suggestions and 10 validations a minute, 300 triages a day, 120 and 600 seconds, 2 attempts", () => {
    const cfg = load({});
    expect({
      suggest: cfg.FAQ_AI_SUGGEST_PER_MINUTE,
      validate: cfg.FAQ_AI_VALIDATE_PER_MINUTE,
      triage: cfg.FAQ_AI_TRIAGE_PER_DAY,
      requestTimeout: cfg.FAQ_AI_REQUEST_TIMEOUT_SECONDS,
      triageTimeout: cfg.FAQ_AI_TRIAGE_TIMEOUT_SECONDS,
      triageAttempts: cfg.FAQ_AI_TRIAGE_MAX_ATTEMPTS,
    }).toEqual({
      suggest: 10,
      validate: 10,
      triage: 300,
      requestTimeout: 120,
      triageTimeout: 600,
      triageAttempts: 2,
    });
  });

  for (const { name, fallback, min, max } of numbers) {
    it(`${name} is ${fallback} by default, from ${min} to ${max}, whole`, () => {
      expect(load({})[name]).toBe(fallback);
      expect(load({ [name]: "" })[name]).toBe(fallback);
      expect(load({ [name]: " " })[name]).toBe(fallback);
      expect(load({ [name]: String(min) })[name]).toBe(min);
      expect(load({ [name]: String(max) })[name]).toBe(max);
      for (const value of [String(min - 1), String(max + 1), "-1", `${min}.5`, "many"]) {
        expect(issuePaths({ [name]: value }), value).toContain(name);
      }
    });
  }
});

describe("env schema — FAQ test questions and evaluation rounds", () => {
  const numbers = [
    { name: "FAQ_AI_GENERATE_PER_DAY", fallback: 5, min: 1, max: 1000 },
    { name: "FAQ_AI_EVALUATION_FULL_PER_DAY", fallback: 5, min: 1, max: 1000 },
    { name: "FAQ_AI_EVALUATION_REVIEW_PER_DAY", fallback: 100, min: 1, max: 100_000 },
    { name: "FAQ_AI_GENERATE_TIMEOUT_SECONDS", fallback: 900, min: 60, max: 7200 },
    { name: "FAQ_AI_EVALUATION_TIMEOUT_SECONDS", fallback: 1800, min: 60, max: 14_400 },
  ] as const;
  const outOfBounds = ["0", "201", "-1", "1.5", "many"];

  it("defaults: 5 generations, 5 full rounds and 100 review rounds a day, 900 and 1800 seconds, 50 to 200 questions", () => {
    const cfg = load({});
    expect({
      generate: cfg.FAQ_AI_GENERATE_PER_DAY,
      full: cfg.FAQ_AI_EVALUATION_FULL_PER_DAY,
      review: cfg.FAQ_AI_EVALUATION_REVIEW_PER_DAY,
      generateTimeout: cfg.FAQ_AI_GENERATE_TIMEOUT_SECONDS,
      evaluationTimeout: cfg.FAQ_AI_EVALUATION_TIMEOUT_SECONDS,
      minQuestions: cfg.FAQ_EVALUATION_MIN_QUESTIONS,
      maxQuestions: cfg.FAQ_EVALUATION_MAX_QUESTIONS,
    }).toEqual({
      generate: 5,
      full: 5,
      review: 100,
      generateTimeout: 900,
      evaluationTimeout: 1800,
      minQuestions: 50,
      maxQuestions: 200,
    });
  });

  for (const { name, fallback, min, max } of numbers) {
    it(`${name} is ${fallback} by default, from ${min} to ${max}, whole`, () => {
      expect(load({})[name]).toBe(fallback);
      expect(load({ [name]: "" })[name]).toBe(fallback);
      expect(load({ [name]: " " })[name]).toBe(fallback);
      expect(load({ [name]: String(min) })[name]).toBe(min);
      expect(load({ [name]: String(max) })[name]).toBe(max);
      for (const value of [String(min - 1), String(max + 1), "-1", `${min}.5`, "many"]) {
        expect(issuePaths({ [name]: value }), value).toContain(name);
      }
    });
  }

  it("FAQ_EVALUATION_MIN_QUESTIONS is 50 by default, from 1 to 200, whole", () => {
    expect(load({ FAQ_EVALUATION_MIN_QUESTIONS: "" }).FAQ_EVALUATION_MIN_QUESTIONS).toBe(50);
    expect(load({ FAQ_EVALUATION_MIN_QUESTIONS: " " }).FAQ_EVALUATION_MIN_QUESTIONS).toBe(50);
    expect(load({ FAQ_EVALUATION_MIN_QUESTIONS: "1" }).FAQ_EVALUATION_MIN_QUESTIONS).toBe(1);
    expect(load({ FAQ_EVALUATION_MIN_QUESTIONS: "200" }).FAQ_EVALUATION_MIN_QUESTIONS).toBe(200);
    for (const value of outOfBounds) {
      expect(issuePaths({ FAQ_EVALUATION_MIN_QUESTIONS: value }), value).toContain(
        "FAQ_EVALUATION_MIN_QUESTIONS",
      );
    }
  });

  it("FAQ_EVALUATION_MAX_QUESTIONS is 200 by default, from 1 to 200, whole", () => {
    // The least is lowered with it, so that only the bounds are judged.
    const withMax = (value: string) => ({
      FAQ_EVALUATION_MIN_QUESTIONS: "1",
      FAQ_EVALUATION_MAX_QUESTIONS: value,
    });
    expect(load(withMax("")).FAQ_EVALUATION_MAX_QUESTIONS).toBe(200);
    expect(load(withMax(" ")).FAQ_EVALUATION_MAX_QUESTIONS).toBe(200);
    expect(load(withMax("1")).FAQ_EVALUATION_MAX_QUESTIONS).toBe(1);
    expect(load(withMax("200")).FAQ_EVALUATION_MAX_QUESTIONS).toBe(200);
    for (const value of outOfBounds) {
      expect(issuePaths(withMax(value)), value).toContain("FAQ_EVALUATION_MAX_QUESTIONS");
    }
  });

  it("200 is the most questions one round of the contract carries", () => {
    expect(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS).toBe(200);
    expect(load({}).FAQ_EVALUATION_MAX_QUESTIONS).toBe(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS);
    expect(
      issuePaths({
        FAQ_EVALUATION_MAX_QUESTIONS: String(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS + 1),
      }),
    ).toContain("FAQ_EVALUATION_MAX_QUESTIONS");
  });

  it("the most test questions cannot be below the least", () => {
    const refusal = {
      path: "FAQ_EVALUATION_MAX_QUESTIONS",
      message: "FAQ_EVALUATION_MAX_QUESTIONS must not be below FAQ_EVALUATION_MIN_QUESTIONS",
    };
    expect(
      issuesOf({ FAQ_EVALUATION_MIN_QUESTIONS: "60", FAQ_EVALUATION_MAX_QUESTIONS: "59" }),
    ).toEqual([refusal]);
    // Against the default of the other one too: 49 is below the default least.
    expect(issuesOf({ FAQ_EVALUATION_MAX_QUESTIONS: "49" })).toEqual([refusal]);

    // The same number for both is accepted.
    const same = load({ FAQ_EVALUATION_MIN_QUESTIONS: "80", FAQ_EVALUATION_MAX_QUESTIONS: "80" });
    expect(same.FAQ_EVALUATION_MIN_QUESTIONS).toBe(80);
    expect(same.FAQ_EVALUATION_MAX_QUESTIONS).toBe(80);
    const apart = load({ FAQ_EVALUATION_MIN_QUESTIONS: "10", FAQ_EVALUATION_MAX_QUESTIONS: "40" });
    expect(apart.FAQ_EVALUATION_MIN_QUESTIONS).toBe(10);
    expect(apart.FAQ_EVALUATION_MAX_QUESTIONS).toBe(40);
  });
});

describe("env schema — FAQ auditor", () => {
  const numbers = [
    { name: "FAQ_AI_AUDIT_PER_DAY", fallback: 5, min: 1, max: 1000 },
    { name: "FAQ_AI_AUDIT_CHAT_PER_DAY", fallback: 60, min: 1, max: 10_000 },
    { name: "FAQ_AI_AUDIT_TIMEOUT_SECONDS", fallback: 900, min: 60, max: 7200 },
  ] as const;

  it("defaults: 5 reports and 60 messages to the auditor a day, 900 seconds for a report", () => {
    const cfg = load({});
    expect({
      audit: cfg.FAQ_AI_AUDIT_PER_DAY,
      auditChat: cfg.FAQ_AI_AUDIT_CHAT_PER_DAY,
      auditTimeout: cfg.FAQ_AI_AUDIT_TIMEOUT_SECONDS,
    }).toEqual({
      audit: 5,
      auditChat: 60,
      auditTimeout: 900,
    });
  });

  for (const { name, fallback, min, max } of numbers) {
    it(`${name} is ${fallback} by default, from ${min} to ${max}, whole`, () => {
      expect(load({})[name]).toBe(fallback);
      expect(load({ [name]: "" })[name]).toBe(fallback);
      expect(load({ [name]: " " })[name]).toBe(fallback);
      expect(load({ [name]: String(min) })[name]).toBe(min);
      expect(load({ [name]: String(max) })[name]).toBe(max);
      for (const value of [String(min - 1), String(max + 1), "-1", `${min}.5`, "many"]) {
        expect(issuePaths({ [name]: value }), value).toContain(name);
      }
    });
  }

  it("a report is limited and awaited as a generation of test questions is", () => {
    const cfg = load({});
    expect(cfg.FAQ_AI_AUDIT_PER_DAY).toBe(cfg.FAQ_AI_GENERATE_PER_DAY);
    expect(cfg.FAQ_AI_AUDIT_TIMEOUT_SECONDS).toBe(cfg.FAQ_AI_GENERATE_TIMEOUT_SECONDS);
    // The same bounds: what one takes the other takes, and what one refuses
    // the other refuses.
    const taken = (name: string, value: string): boolean => {
      try {
        load({ [name]: value });
        return true;
      } catch {
        return false;
      }
    };
    for (const [value, expected] of [
      ["0", false],
      ["1", true],
      ["1000", true],
      ["1001", false],
    ] as const) {
      expect(taken("FAQ_AI_AUDIT_PER_DAY", value), value).toBe(expected);
      expect(taken("FAQ_AI_GENERATE_PER_DAY", value), value).toBe(expected);
    }
    for (const [value, expected] of [
      ["59", false],
      ["60", true],
      ["7200", true],
      ["7201", false],
    ] as const) {
      expect(taken("FAQ_AI_AUDIT_TIMEOUT_SECONDS", value), value).toBe(expected);
      expect(taken("FAQ_AI_GENERATE_TIMEOUT_SECONDS", value), value).toBe(expected);
    }
  });

  it("a message to the auditor is awaited as any short request: the variable there already was", () => {
    const cfg = load({ FAQ_AI_AUDIT_TIMEOUT_SECONDS: "1800" });
    expect(cfg.FAQ_AI_AUDIT_TIMEOUT_SECONDS).toBe(1800);
    expect(cfg.FAQ_AI_REQUEST_TIMEOUT_SECONDS).toBe(120);
  });
});

describe("env schema — FAQ readiness", () => {
  const name = "FAQ_READINESS_MIN_PASS_RATE";

  it("the least pass rate is 80 by default, and an empty value counts as absent", () => {
    expect(load({})[name]).toBe(80);
    expect(load({ [name]: "" })[name]).toBe(80);
    expect(load({ [name]: " " })[name]).toBe(80);
  });

  it("goes from 1 to 100, whole", () => {
    expect(load({ [name]: "1" })[name]).toBe(1);
    expect(load({ [name]: "100" })[name]).toBe(100);
    expect(load({ [name]: "65" })[name]).toBe(65);
    for (const value of ["0", "101", "-1", "80.5", "many"]) {
      expect(issuePaths({ [name]: value }), value).toContain(name);
    }
  });
});
