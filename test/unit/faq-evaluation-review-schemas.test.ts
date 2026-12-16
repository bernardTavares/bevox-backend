/**
 * Unit — the wire formats of the evaluation of a change
 * (src/modules/faq/schemas.ts): the body of a publication, what a version
 * shows of its evaluation, and what a publication asks to be confirmed, as
 * the refusal says it and as a bulk publish answers it. The body of a bulk
 * action is in test/unit/faq-bulk.test.ts. No database.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  FAQ_EVALUATION_SKIPS,
  FAQ_PUBLISH_GATE_STATES,
  FAQ_VERSION_EVALUATION_STATES,
  type FaqVersionRound,
} from "@/modules/faq/evaluation-policy.js";
import { FAQ_AI_ERRORS } from "@/modules/faq/policy.js";
import type { FaqVersionView } from "@/modules/faq/repository.js";
import {
  faqBaseRevisionSchema,
  FaqEvaluationConfirmationSchema,
  faqPublishSchema,
  FaqVersionEvaluationSchema,
  toFaqPublishRefusal,
  toFaqVersion,
} from "@/modules/faq/schemas.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f4000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099f4001";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f4002";
const RUN = "01890a5d-ac96-774b-bcce-b302099f4003";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099f4004";
const AT = new Date("2026-03-01T12:00:00.000Z");

function version(over: Partial<FaqVersionView> = {}): FaqVersionView {
  return {
    id: VERSION,
    item_id: ITEM,
    organization_id: ORG,
    number: 2,
    state: "in_review",
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: "We open at nine.",
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "system",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    submitted_at: AT,
    submitted_by_type: "system",
    submitted_by_id: null,
    published_at: null,
    published_by_type: null,
    published_by_id: null,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
    ...over,
  };
}

function round(over: Partial<FaqVersionRound> = {}): FaqVersionRound {
  return {
    id: RUN,
    state: "done",
    error_code: null,
    version_id: VERSION,
    content_version: 4,
    evaluated_count: 3,
    passed_before: 2,
    measured_before: 3,
    passed_after: 1,
    measured_after: 3,
    worsened_count: 2,
    ...over,
  };
}

function thrown(run: () => unknown): { code?: string } | undefined {
  try {
    run();
  } catch (err) {
    return err as { code?: string };
  }
  return undefined;
}

describe("faqPublishSchema", () => {
  const parses = (value: unknown) => faqPublishSchema.safeParse(value).success;

  it("takes the revision, and the confirmation when given", () => {
    expect(faqPublishSchema.parse({ base_revision: 3 })).toEqual({ base_revision: 3 });
    for (const confirm_evaluation of [true, false]) {
      expect(faqPublishSchema.parse({ base_revision: 3, confirm_evaluation })).toEqual({
        base_revision: 3,
        confirm_evaluation,
      });
    }
  });

  it("refuses a confirmation that is not a yes or a no, a missing or bad revision, and any other key", () => {
    for (const body of [
      { base_revision: 3, confirm_evaluation: "true" },
      { base_revision: 3, confirm_evaluation: 1 },
      { base_revision: 3, confirm_evaluation: null },
      { confirm_evaluation: true },
      { base_revision: 0 },
      { base_revision: 1.5 },
      { base_revision: 3, reason: "x" },
      { base_revision: 3, confirm: true },
      null,
      [],
    ]) {
      expect(parses(body), JSON.stringify(body)).toBe(false);
    }
  });

  it("the body of every other transition does not take the confirmation", () => {
    expect(
      faqBaseRevisionSchema.safeParse({ base_revision: 3, confirm_evaluation: true }).success,
    ).toBe(false);
    expect(faqBaseRevisionSchema.safeParse({ base_revision: 3 }).success).toBe(true);
  });
});

describe("toFaqVersion, the evaluation", () => {
  const none = {
    evaluated_count: null,
    passed_before: null,
    measured_before: null,
    passed_after: null,
    measured_after: null,
    worsened_count: null,
  };

  it("a version with neither a round nor a reason shows none", () => {
    expect(toFaqVersion(version()).evaluation).toBeNull();
  });

  it("done: the round and its six numbers", () => {
    expect(toFaqVersion(version({ evaluation_run: round() })).evaluation).toEqual({
      state: "done",
      skip: null,
      run_id: RUN,
      error_code: null,
      evaluated_count: 3,
      passed_before: 2,
      measured_before: 3,
      passed_after: 1,
      measured_after: 3,
      worsened_count: 2,
    });
  });

  it("running and failed: the round, the code of a failure, and no number", () => {
    const queued = round({ state: "queued", ...none });
    expect(toFaqVersion(version({ evaluation_run: queued })).evaluation).toEqual({
      state: "running",
      skip: null,
      run_id: RUN,
      error_code: null,
      ...none,
    });
    const failed = round({ state: "failed", error_code: "not_queued", ...none });
    expect(toFaqVersion(version({ evaluation_run: failed })).evaluation).toEqual({
      state: "failed",
      skip: null,
      run_id: RUN,
      error_code: "not_queued",
      ...none,
    });
  });

  it("skipped: why no round was made, and nothing else", () => {
    for (const skip of FAQ_EVALUATION_SKIPS) {
      expect(toFaqVersion(version({ evaluation_skip: skip })).evaluation).toEqual({
        state: "skipped",
        skip,
        run_id: null,
        error_code: null,
        ...none,
      });
    }
  });

  it("shows nothing of what the round's request is about, nor of its content version", () => {
    const shown = toFaqVersion(version({ evaluation_run: round({ content_version: 123456 }) }));
    expect(Object.keys(shown.evaluation!)).toEqual([
      "state",
      "skip",
      "run_id",
      "error_code",
      "evaluated_count",
      "passed_before",
      "measured_before",
      "passed_after",
      "measured_after",
      "worsened_count",
    ]);
    expect(JSON.stringify(shown.evaluation)).not.toContain("123456");
    expect(JSON.stringify(shown.evaluation)).not.toContain(VERSION);
  });

  it("every state, every reason and every code the module names is one an answer can show", () => {
    expect(FaqVersionEvaluationSchema.shape.state.options).toEqual([
      ...FAQ_VERSION_EVALUATION_STATES,
    ]);
    expect(FaqVersionEvaluationSchema.shape.skip.unwrap().options).toEqual([
      ...FAQ_EVALUATION_SKIPS,
    ]);
    for (const error_code of FAQ_AI_ERRORS) {
      const failed = round({ state: "failed", error_code, ...none });
      expect(toFaqVersion(version({ evaluation_run: failed })).evaluation!.error_code).toBe(
        error_code,
      );
    }
  });

  it("a stored evaluation that does not fit is an error, not a silent pass", () => {
    const badCode = round({ state: "failed", error_code: "something else", ...none });
    expect(thrown(() => toFaqVersion(version({ evaluation_run: badCode })))?.code).toBe("INTERNAL");
    const badSkip = version({ evaluation_skip: "later" as FaqVersionView["evaluation_skip"] });
    expect(thrown(() => toFaqVersion(badSkip))?.code).toBe("INTERNAL");
    const badRun = version({ evaluation_run: round({ id: "abc" }) });
    expect(thrown(() => toFaqVersion(badRun))?.code).toBe("INTERNAL");
  });
});

describe("what a publication asks to be confirmed", () => {
  it("the refusal says the state, the round, how many questions got worse and which: four keys", () => {
    const err = errors.faqEvaluationConfirmationRequired({
      state: "worse",
      run_id: RUN,
      worsened_count: 1,
      question_ids: [QUESTION],
    });
    expect(err).toMatchObject({ code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED", httpStatus: 409 });
    expect(err.details).toEqual({
      state: "worse",
      run_id: RUN,
      worsened_count: 1,
      question_ids: [QUESTION],
    });
    // One fixed sentence, whatever is confirmed.
    expect(err.message).toBe(
      errors.faqEvaluationConfirmationRequired({
        state: "missing",
        run_id: null,
        worsened_count: 0,
        question_ids: [],
      }).message,
    );
  });

  it("toFaqPublishRefusal reads it back with only its four keys", () => {
    const details = {
      state: "missing",
      run_id: null,
      worsened_count: 0,
      question_ids: [],
      questions: [{ id: QUESTION, text: "Are you open on Sundays?" }],
    };
    expect(toFaqPublishRefusal(details)).toEqual({
      state: "missing",
      run_id: null,
      worsened_count: 0,
      question_ids: [],
    });
  });

  it("every state a publication can be asked to confirm is one an answer can show", () => {
    expect(FaqEvaluationConfirmationSchema.shape.state.options).toEqual([
      ...FAQ_PUBLISH_GATE_STATES,
    ]);
    for (const state of FAQ_PUBLISH_GATE_STATES) {
      expect(
        toFaqPublishRefusal({ state, run_id: RUN, worsened_count: 0, question_ids: [] }).state,
      ).toBe(state);
    }
  });

  it("details of another shape are a server fault", () => {
    for (const details of [
      undefined,
      null,
      "text",
      {},
      { state: "done", run_id: RUN, worsened_count: 0, question_ids: [] },
      { state: "worse", run_id: "abc", worsened_count: 1, question_ids: [] },
      { state: "worse", run_id: RUN, worsened_count: 1.5, question_ids: [] },
      { state: "worse", run_id: RUN, worsened_count: 1, question_ids: ["abc"] },
      { state: "worse", run_id: RUN, worsened_count: 1 },
    ]) {
      expect(thrown(() => toFaqPublishRefusal(details))?.code, JSON.stringify(details)).toBe(
        "INTERNAL",
      );
    }
  });
});
