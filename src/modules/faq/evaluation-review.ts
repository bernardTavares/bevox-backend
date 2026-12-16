/**
 * The evaluation of a change sent to review, from the submit to the
 * publication.
 *
 * The evaluation measures how well the AI answers from what the organization
 * has published. A change (the pending version of an item) is evaluated when
 * it is sent to review, by a review round (`ai.evaluate`, mode `review`):
 * the harness lays the change over what is published, in memory, and answers
 * the test questions again. The version records its round
 * (`faq_item_versions.evaluation_run_id`), or why none was made
 * (`evaluation_skip`). A version in review cannot be saved, so its round is
 * always of the text in review; a return to draft clears both, in the
 * statement that returns it (`setFaqVersionState`), and the round that was
 * running ends by itself, attached to no version.
 *
 * What is here, each called by `service.ts` or `bulk.ts`:
 *
 *  - `startReviewRounds`, `reviewSubmitted`: after the commit of a submit,
 *    outside the item's transaction. One round for every
 *    `KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS` changes, in the order given,
 *    each opened by `startReviewRound` (`ai-requests.ts`, where every round
 *    is opened). They never fail the submit: whatever goes wrong is one log
 *    line, and the version is left with no round.
 *  - `confirmPublication`: in the transaction of a publication, after every
 *    refusal of the item's own and before anything is written. Publishing a
 *    change whose round shows a question got worse, failed, is still running
 *    or never ran asks for an explicit confirmation
 *    (`FAQ_EVALUATION_CONFIRMATION_REQUIRED`); a confirmed one is recorded in
 *    the audit event of the publication.
 *  - `planRoundPromotion`, `promoteRound`: in that same transaction, around
 *    the step that raises the organization's content version. A round that
 *    measured exactly what is now published has its results taken as the
 *    questions' last ones (`roundPromotion`, `evaluation-policy.ts`).
 *
 * The questions, the answers and the judge's sentences are the
 * organization's content. A refusal carries ids and counts only, because an
 * error is logged by the server; the text of a question that got worse goes
 * to the audit trail of the organization, which already holds its texts, and
 * nowhere else. A log line here carries ids, counts and short codes.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS } from "@/integration/knowledge-messages.schema.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";

import { startReviewRound } from "./ai-requests.js";
import {
  FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX,
  promotableRound,
  publishGate,
  roundPromotion,
  type FaqEvaluationMode,
  type FaqEvaluationTrigger,
  type FaqPublishGateState,
  type FaqVersionRound,
} from "./evaluation-policy.js";
import {
  countActiveFaqEvaluationQuestions,
  keepFaqEvaluationLastResults,
  listFaqEvaluationWorsenedQuestions,
  readFaqEvaluationState,
  setFaqEvaluationResultsVersion,
  type FaqEvaluationStateRow,
} from "./evaluation.repository.js";
import {
  readFaqItem,
  type FaqAuthorRef,
  type FaqDbOrTx,
  type FaqItemView,
  type FaqVersionView,
} from "./repository.js";
import { indexErrorFields } from "./request-queue.js";

// ----- After a submit: the review round -----

/** A change that was sent to review: the item, and its version in review. */
export interface FaqReviewTarget {
  itemId: string;
  versionId: string;
}

/**
 * Starts the review rounds of changes that were just sent to review, by
 * whoever submitted them: one round for every
 * `KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS` changes, in the order given (120
 * changes are three rounds). Called after the commit of the submit, outside
 * the item's transaction.
 *
 * It never throws, so it never fails a submit: a group whose round cannot be
 * started is one `error` line (ids, how many changes, the error's class and
 * its code; never a text), its versions are left with no round, and the next
 * group is still tried.
 *
 * Returns whether anything was recorded on a version: a round, or the reason
 * none was made. False when nothing happened at all (no test question in
 * use, nothing left in review, agent profiles that are not valid).
 */
export async function startReviewRounds(
  organizationId: string,
  requestedBy: FaqAuthorRef,
  targets: readonly FaqReviewTarget[],
): Promise<boolean> {
  let recorded = false;
  for (let from = 0; from < targets.length; from += KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS) {
    const group = targets.slice(from, from + KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS);
    try {
      const start = await startReviewRound(organizationId, {
        requestedBy,
        versionIds: group.map((target) => target.versionId),
      });
      // A round, also one whose job was not queued; or the reason there is none.
      if (
        start.started ||
        start.reason === "not_queued" ||
        start.reason === "disabled" ||
        start.reason === "limit"
      ) {
        recorded = true;
      }
    } catch (err) {
      const only = group.length === 1 ? group[0] : undefined;
      logger().error(
        {
          organization_id: organizationId,
          kind: "ai.evaluate",
          mode: "review" satisfies FaqEvaluationMode,
          trigger: "submit" satisfies FaqEvaluationTrigger,
          changes: group.length,
          // One change is named; several are counted.
          ...(only ? { item_id: only.itemId, version_id: only.versionId } : {}),
          ...indexErrorFields(err),
        },
        "faq evaluation: the review round of a submit could not be started; its changes are left with no round",
      );
    }
  }
  return recorded;
}

/**
 * After the commit of a submit of one item: starts the review round of its
 * change, and hands back the item for the answer. When something was
 * recorded on the version (its round, or why it has none) the item is read
 * again, so that the answer shows its evaluation; otherwise it is the item
 * as the submit's transaction read it. Never throws: an item that cannot be
 * read again is answered as it was submitted.
 */
export async function reviewSubmitted(
  organizationId: string,
  submitted: FaqItemView,
  requestedBy: FaqAuthorRef,
): Promise<FaqItemView> {
  const version = submitted.pending;
  if (version === null) return submitted;
  const recorded = await startReviewRounds(organizationId, requestedBy, [
    { itemId: submitted.item.id, versionId: version.id },
  ]);
  if (!recorded) return submitted;
  try {
    return (await readFaqItem(getDb(), organizationId, submitted.item.id)) ?? submitted;
  } catch (err) {
    logger().warn(
      { organization_id: organizationId, item_id: submitted.item.id, ...indexErrorFields(err) },
      "faq evaluation: the item could not be read again after its review round; the answer shows it as it was submitted",
    );
    return submitted;
  }
}

// ----- The confirmation to publish -----

/**
 * What a publication that went on although its evaluation asked for a
 * confirmation records in its audit event: what was confirmed, and the
 * questions that got worse, each with its id and its text.
 */
export interface FaqPublishConfirmation {
  confirmed: true;
  state: FaqPublishGateState;
  /** The round of the change; null when it has none. */
  run_id: string | null;
  worsened_count: number;
  /** At most `FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX`; empty unless the state is `worse`. */
  questions: Array<{ id: string; text: string }>;
}

/**
 * Whether the version about to be published may be, in the transaction of
 * its publication: after every refusal of the item's own, before anything is
 * written, under the organization's FAQ lock (which a publication holds, so
 * no result of a round is applied meanwhile).
 *
 * Nothing is asked with the requests that call a model turned off, nor when
 * the organization has no test question in use. Otherwise the round the
 * version is read with says what is asked (`publishGate`): `running`,
 * `failed`, `worse` or `missing`; a done round with nothing worse asks for
 * nothing.
 *
 * In those four states:
 *
 *  - without the confirmation, throws `FAQ_EVALUATION_CONFIRMATION_REQUIRED`
 *    (409) with the state, the round, how many questions got worse and which
 *    (at most fifty, in the questions' own order): ids and counts only;
 *  - with it, returns what the audit event of the publication records.
 *
 * Returns null when nothing needed confirming: the confirmation is then
 * ignored.
 */
export async function confirmPublication(
  tx: FaqDbOrTx,
  organizationId: string,
  version: Pick<FaqVersionView, "evaluation_run">,
  confirmed: boolean,
): Promise<FaqPublishConfirmation | null> {
  if (!env().FAQ_AI_ENABLED) return null;
  // What the round says first: a done round with nothing worse reads nothing more.
  const gate = publishGate(version.evaluation_run);
  if (gate === null) return null;
  if ((await countActiveFaqEvaluationQuestions(tx, organizationId)) === 0) return null;

  const worsened =
    gate.state === "worse" && gate.run_id !== null
      ? await listFaqEvaluationWorsenedQuestions(
          tx,
          organizationId,
          gate.run_id,
          FAQ_EVALUATION_CONFIRMATION_QUESTIONS_MAX,
        )
      : [];
  if (!confirmed) {
    throw errors.faqEvaluationConfirmationRequired({
      state: gate.state,
      run_id: gate.run_id,
      worsened_count: gate.worsened_count,
      question_ids: worsened.map((question) => question.id),
    });
  }
  return {
    confirmed: true,
    state: gate.state,
    run_id: gate.run_id,
    worsened_count: gate.worsened_count,
    questions: worsened.map((question) => ({ id: question.id, text: question.text })),
  };
}

// ----- After a publication: promoting the results of its round -----

/** What a publication read, before raising the content version, to promote its round with. */
export interface FaqRoundPromotionPlan {
  /** The version being published. */
  versionId: string;
  round: FaqVersionRound;
  /** The organization's state as the publication found it. */
  before: FaqEvaluationStateRow;
}

/**
 * Before a publication raises the organization's content version: reads the
 * organization's state, when the round of the version being published is one
 * a publication can promote (`promotableRound`: done, and about this version
 * alone). Null otherwise: nothing will be promoted, and nothing is read.
 */
export async function planRoundPromotion(
  tx: FaqDbOrTx,
  organizationId: string,
  version: Pick<FaqVersionView, "id" | "evaluation_run">,
): Promise<FaqRoundPromotionPlan | null> {
  const round = version.evaluation_run;
  if (round === null || !promotableRound(version.id, round)) return null;
  return {
    versionId: version.id,
    round,
    before: await readFaqEvaluationState(tx, organizationId),
  };
}

/**
 * After a publication raised the organization's content version to
 * `contentVersion`, in the same transaction: promotes the results of the
 * round of the version it published, when that round measured exactly what
 * is published now (`roundPromotion`: it was asked at the content version
 * the publication found, and this publication's step is the only one since).
 *
 *  - Each question the round evaluated takes that result as its last one,
 *    without its `updated_at`; but a question changed after the round's
 *    request finished, which keeps what it has.
 *  - When the questions' last results were of what was published before,
 *    they stay current: the state records them as of the content version of
 *    now, and of this round. When they were already older, the state is not
 *    touched.
 *
 * In every other case nothing is promoted, and the last results are older
 * than what is published until the next full round. A round that shows
 * questions got worse is promoted like any other. Returns whether the round
 * was promoted.
 */
export async function promoteRound(
  tx: FaqDbOrTx,
  organizationId: string,
  plan: FaqRoundPromotionPlan,
  contentVersion: number,
): Promise<boolean> {
  const decided = roundPromotion({
    versionId: plan.versionId,
    round: plan.round,
    before: plan.before,
    after: contentVersion,
  });
  if (!decided.promoted) return false;
  await keepFaqEvaluationLastResults(tx, organizationId, plan.round.id, {
    unchangedSinceFinished: true,
  });
  if (decided.resultsStayCurrent) {
    await setFaqEvaluationResultsVersion(tx, {
      organizationId,
      contentVersion,
      runId: plan.round.id,
    });
  }
  return true;
}
