/**
 * Unit — the rules of the evaluation of a change that need no database
 * (src/modules/faq/evaluation-policy.ts): the item a review round holds a
 * question against, what a version shows of its evaluation, what the
 * evaluation of a version asks to be confirmed before it is published, and
 * when a publication promotes the results of its round.
 *
 * All texts are invented.
 */
import { describe, expect, it } from "vitest";

import {
  evaluatedItemOver,
  FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX,
  FAQ_EVALUATION_SKIPS,
  FAQ_PUBLISH_GATE_STATES,
  FAQ_VERSION_EVALUATION_STATES,
  promotableRound,
  publishGate,
  questionExpects,
  roundPromotion,
  versionEvaluation,
  type FaqEvaluatedItem,
  type FaqVersionRound,
} from "@/modules/faq/evaluation-policy.js";

const RUN = "01890a5d-ac96-774b-bcce-b302099f1001";
const VERSION = "01890a5d-ac96-774b-bcce-b302099f1002";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b302099f1003";

const PUBLISHED_ANSWER = "We open at nine, from Monday to Saturday.";
const CHANGED_ANSWER = "We open at ten, from Monday to Friday.";

/** A round as a version's read brings it: done, with nothing worse, unless said otherwise. */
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
    passed_after: 3,
    measured_after: 3,
    worsened_count: 0,
    ...over,
  };
}

/** A round whose request is still on the queue, or failed: nothing was measured. */
function unmeasured(state: "queued" | "failed", over: Partial<FaqVersionRound> = {}) {
  return round({
    state,
    error_code: state === "failed" ? "timeout" : null,
    evaluated_count: null,
    passed_before: null,
    measured_before: null,
    passed_after: null,
    measured_after: null,
    worsened_count: null,
    ...over,
  });
}

describe("the words of the evaluation of a change", () => {
  it("why no round was made, where a version's evaluation stands, and what a publication confirms", () => {
    expect(FAQ_EVALUATION_SKIPS).toEqual(["limit", "ai_disabled"]);
    expect(FAQ_VERSION_EVALUATION_STATES).toEqual(["running", "done", "failed", "skipped"]);
    expect(FAQ_PUBLISH_GATE_STATES).toEqual(["running", "failed", "worse", "missing"]);
    expect(FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX).toBe(50);
  });
});

describe("evaluatedItemOver", () => {
  const published: FaqEvaluatedItem = {
    archived: false,
    version: { answer: PUBLISHED_ANSWER, sensitive: false },
  };

  it("without a change of the item, the item as it is published", () => {
    expect(evaluatedItemOver(published, undefined)).toBe(published);
    expect(evaluatedItemOver(null, undefined)).toBeNull();
  });

  it("with a change of the item, its version in review: the answer and the mark of the change", () => {
    expect(evaluatedItemOver(published, { answer: CHANGED_ANSWER, sensitive: false })).toEqual({
      archived: false,
      version: { answer: CHANGED_ANSWER, sensitive: false },
    });
  });

  it("a change answers for an item that has nothing published yet", () => {
    const never: FaqEvaluatedItem = { archived: false, version: null };
    const over = evaluatedItemOver(never, { answer: CHANGED_ANSWER, sensitive: false });
    const question = { expectation: "item", expected_text: null } as const;
    // Against what is published a handoff is expected; with the change on top, its answer.
    expect(questionExpects(question, never)).toEqual({ expect: "handoff", reference: null });
    expect(questionExpects(question, over)).toEqual({
      expect: "answer",
      reference: CHANGED_ANSWER,
    });
  });

  it("a change that marks the item sensitive makes its questions expect a handoff", () => {
    const over = evaluatedItemOver(published, { answer: CHANGED_ANSWER, sensitive: true });
    expect(questionExpects({ expectation: "item", expected_text: null }, over)).toEqual({
      expect: "handoff",
      reference: null,
    });
  });
});

describe("versionEvaluation", () => {
  it("nothing to show for a version with neither a round nor a reason", () => {
    expect(versionEvaluation({ skip: null, round: null })).toBeNull();
  });

  it("running while the round's request is on the queue: no number yet", () => {
    expect(versionEvaluation({ skip: null, round: unmeasured("queued") })).toEqual({
      state: "running",
      skip: null,
      run_id: RUN,
      error_code: null,
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });
  });

  it("done: the six numbers of the round", () => {
    expect(
      versionEvaluation({
        skip: null,
        round: round({ passed_after: 1, worsened_count: 2 }),
      }),
    ).toEqual({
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

  it("failed: the code of the request, and no number", () => {
    expect(
      versionEvaluation({ skip: null, round: unmeasured("failed", { error_code: "not_queued" }) }),
    ).toEqual({
      state: "failed",
      skip: null,
      run_id: RUN,
      error_code: "not_queued",
      evaluated_count: null,
      passed_before: null,
      measured_before: null,
      passed_after: null,
      measured_after: null,
      worsened_count: null,
    });
  });

  it("the code is the request's only when it failed", () => {
    expect(
      versionEvaluation({ skip: null, round: round({ error_code: "timeout" }) })!.error_code,
    ).toBeNull();
    expect(
      versionEvaluation({ skip: null, round: unmeasured("queued", { error_code: "timeout" }) })!
        .error_code,
    ).toBeNull();
  });

  it("skipped, with why, when no round was made", () => {
    for (const skip of ["limit", "ai_disabled"] as const) {
      expect(versionEvaluation({ skip, round: null })).toEqual({
        state: "skipped",
        skip,
        run_id: null,
        error_code: null,
        evaluated_count: null,
        passed_before: null,
        measured_before: null,
        passed_after: null,
        measured_after: null,
        worsened_count: null,
      });
    }
  });
});

describe("publishGate", () => {
  it("a version with no round asks for a confirmation: missing", () => {
    expect(publishGate(null)).toEqual({ state: "missing", run_id: null, worsened_count: 0 });
  });

  it("a round still on its way: running", () => {
    expect(publishGate(unmeasured("queued"))).toEqual({
      state: "running",
      run_id: RUN,
      worsened_count: 0,
    });
  });

  it("a round that failed: failed, whatever its code", () => {
    for (const error_code of ["timeout", "not_queued", "llm_failed"]) {
      expect(publishGate(unmeasured("failed", { error_code }))).toEqual({
        state: "failed",
        run_id: RUN,
        worsened_count: 0,
      });
    }
  });

  it("a done round with a question that got worse: worse, with how many", () => {
    expect(publishGate(round({ worsened_count: 2 }))).toEqual({
      state: "worse",
      run_id: RUN,
      worsened_count: 2,
    });
  });

  it("a done round with nothing worse asks for nothing", () => {
    expect(publishGate(round({ worsened_count: 0 }))).toBeNull();
    // Questions that failed before and still fail are not worse.
    expect(publishGate(round({ passed_after: 0, worsened_count: 0 }))).toBeNull();
  });
});

describe("promotableRound", () => {
  it("a done round whose request is about this version and no other", () => {
    expect(promotableRound(VERSION, round())).toBe(true);
    // Two spellings of one id are the same version.
    expect(promotableRound(VERSION.toUpperCase(), round())).toBe(true);
  });

  it("not a round of several changes, of another version, not done, or no round", () => {
    expect(promotableRound(VERSION, round({ version_id: null }))).toBe(false);
    expect(promotableRound(VERSION, round({ version_id: OTHER_VERSION }))).toBe(false);
    expect(promotableRound(VERSION, unmeasured("queued"))).toBe(false);
    expect(promotableRound(VERSION, unmeasured("failed"))).toBe(false);
    expect(promotableRound(VERSION, null)).toBe(false);
  });
});

describe("roundPromotion", () => {
  /** The round was asked at content version 4, and the publication raises 4 to 5. */
  const publication = {
    versionId: VERSION,
    round: round({ content_version: 4 }),
    before: { content_version: 4, results_content_version: 4 },
    after: 5,
  };

  it("promotes the round of the one change published, when nothing published changed since it was asked for", () => {
    expect(roundPromotion(publication)).toEqual({ promoted: true, resultsStayCurrent: true });
  });

  it("a round that shows questions got worse is promoted like any other", () => {
    expect(roundPromotion({ ...publication, round: round({ worsened_count: 3 }) })).toEqual({
      promoted: true,
      resultsStayCurrent: true,
    });
  });

  it("the last results stay current only when they were current before the publication", () => {
    for (const results_content_version of [3, null]) {
      expect(
        roundPromotion({
          ...publication,
          before: { content_version: 4, results_content_version },
        }),
      ).toEqual({ promoted: true, resultsStayCurrent: false });
    }
  });

  it("an organization that never published anything: the round of content version 0", () => {
    expect(
      roundPromotion({
        versionId: VERSION,
        round: round({ content_version: 0 }),
        before: { content_version: 0, results_content_version: null },
        after: 1,
      }),
    ).toEqual({ promoted: true, resultsStayCurrent: false });
  });

  it("promotes nothing of a round that cannot be promoted", () => {
    const refused = { promoted: false };
    expect(roundPromotion({ ...publication, round: null })).toEqual(refused);
    expect(roundPromotion({ ...publication, round: round({ version_id: null }) })).toEqual(refused);
    expect(roundPromotion({ ...publication, round: round({ version_id: OTHER_VERSION }) })).toEqual(
      refused,
    );
    expect(roundPromotion({ ...publication, round: unmeasured("queued") })).toEqual(refused);
    expect(roundPromotion({ ...publication, round: unmeasured("failed") })).toEqual(refused);
  });

  it("promotes nothing when something was published between the round and this publication", () => {
    expect(
      roundPromotion({
        ...publication,
        before: { content_version: 5, results_content_version: 5 },
        after: 6,
      }),
    ).toEqual({ promoted: false });
  });

  it("promotes nothing when what is published changed while the publication was written", () => {
    // The state was read at 4, and the publication's own step gave 6: another write landed between.
    expect(roundPromotion({ ...publication, after: 6 })).toEqual({ promoted: false });
  });
});
