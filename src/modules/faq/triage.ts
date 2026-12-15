/**
 * The triage of the searches that found nothing (`faq_unanswered`): what a
 * triage is sent with, and what its answer does.
 *
 * A search of the knowledge base that found nothing while the AI answered a
 * customer waits in a line (`unanswered.ts`). Each one is sent to the harness
 * (`ai.triage`, harness contract 1.4.0) with the organization's candidate
 * questions, and the harness answers one of three things: the search asks
 * what a candidate asks (`match`), it is a new question, written again clean
 * and with no personal data (`new`), or it is to be dropped (`discard`).
 *
 * A candidate is an item of source `usage` no version of which was ever
 * published: a question customers asked that the organization has not
 * answered yet. An archived one is still a candidate (someone discarded it):
 * the same question asked again is counted on it, not made again.
 *
 * This file holds what is the triage's own:
 *
 *  - `takeNextTriage`: the organization's next search and what its triage is
 *    sent with, inside the transaction that opens the request;
 *  - `planTriage`: what an outcome means, from the outcome and a few facts,
 *    with no database;
 *  - `applyTriageOutcome`: a done result, inside the transaction that closes
 *    the request.
 *
 * The request itself (one in flight per organization, its limit, its
 * deadline, its job, the next one after a result) is opened and closed by
 * `ai-requests.ts`, which calls the first and the last of these.
 *
 * | Outcome   | What is found                              | The search   | Besides                    |
 * |-----------|--------------------------------------------|--------------|----------------------------|
 * | `match`   | the item is a candidate                    | `matched`    | one more asking of it      |
 * | `match`   | anything else                              | `discarded`  | `invalid_match`            |
 * | `new`     | a candidate asks it already                | `matched`    | one more asking of it      |
 * | `new`     | another item, not archived, asks it        | `discarded`  | `already_exists`           |
 * | `new`     | the organization is at its item ceiling    | `discarded`  | `item_limit`               |
 * | `new`     | a blank question                           | `discarded`  | `invalid_question`         |
 * | `new`     | none of these                              | `created`    | a new candidate, in review |
 * | `discard` |                                            | `discarded`  | the harness's reason       |
 *
 * Whatever the outcome, the search leaves `waiting` and its text is erased
 * in one UPDATE. A triage that fails, or gets no result by its deadline,
 * changes nothing here: the search keeps waiting with its text, and its
 * attempt was counted when it was taken.
 *
 * One more asking of an item is not a content write: it never touches the
 * item's `revision` or `updated_at`.
 *
 * The text of a search is customer speech. It is read here only to build the
 * payload of the job, and goes nowhere else: not to the request row, a log
 * line, an audit event or an error. The clean question of a `new` outcome is
 * the organization's content from the moment the item exists: it is in the
 * item and in the audit event of its creation, as any question is. What this
 * file hands back for a log line carries ids, the outcome and the reason.
 */

import { env } from "@/config/env.js";
import {
  aiTriagePayloadSchema,
  KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS,
  type AiTriagePayload,
  type AiTriageResult,
} from "@/integration/knowledge-messages.schema.js";
import { writeAuditEvent, type AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import { faqAiLocale, normalizeQuestion, type FaqTriageDiscardReason } from "./policy.js";
import {
  closeFaqUnanswered,
  countActiveFaqItems,
  countFaqItemAsked,
  findLiveFaqQuestionKeys,
  insertFaqItem,
  insertFaqVersion,
  listFaqTriageCandidates,
  lockFaqOrganization,
  lockFaqTriageCandidate,
  lockFaqTriageCandidateByKey,
  lockWaitingFaqUnanswered,
  readFaqItem,
  readFaqOrganizationLocale,
  setFaqVersionState,
  takeNextFaqUnanswered,
  type FaqAiRequestRow,
  type FaqAuthorRef,
  type FaqDbOrTx,
  type FaqTriageCandidateRow,
} from "./repository.js";

/** Candidates one triage is told about: as many as the contract takes. */
export const FAQ_TRIAGE_CANDIDATES_MAX = KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS;

const SYSTEM: AuditAuthor = { kind: "system" };
const SYSTEM_REF: FaqAuthorRef = { type: "system", id: null };

// ----- What a triage is sent with -----

const candidatePayloadSchema = aiTriagePayloadSchema.shape.candidates.element;

/**
 * The payload of an `ai.triage`: the text of the search as it is, the
 * language a new question is written in (`FAQ_AI_LOCALE_FALLBACK` without a
 * usable one) and the candidates in the order given, at most
 * `FAQ_TRIAGE_CANDIDATES_MAX`. A candidate the contract does not take is
 * left out, not sent wrong.
 */
export function buildTriagePayload(v: {
  text: string;
  locale: string | null;
  candidates: readonly FaqTriageCandidateRow[];
}): AiTriagePayload {
  const candidates: AiTriagePayload["candidates"] = [];
  for (const candidate of v.candidates) {
    if (candidates.length >= FAQ_TRIAGE_CANDIDATES_MAX) break;
    const taken = candidatePayloadSchema.safeParse({
      item_id: candidate.item_id,
      question: candidate.question,
    });
    if (taken.success) candidates.push(taken.data);
  }
  return { text: v.text, locale: faqAiLocale(v.locale), candidates };
}

/** The search a triage is about, and what the triage is sent with. */
export interface TriageSubject {
  unansweredId: string;
  /** How many times the triage of this search was tried, this one included. */
  attempt: number;
  /** Carries the customer's text: for the job, and nothing else. */
  payload: AiTriagePayload;
}

/**
 * Takes the organization's next search for its triage, in the caller's
 * transaction: among the ones that wait with their text and were tried fewer
 * than `FAQ_AI_TRIAGE_MAX_ATTEMPTS` times, the one tried least, then the
 * oldest. The attempt is counted here, whatever becomes of the request. Then
 * the candidates are read, the most asked first. Returns null when the
 * organization has no search to send.
 */
export async function takeNextTriage(
  tx: FaqDbOrTx,
  organizationId: string,
): Promise<TriageSubject | null> {
  const search = await takeNextFaqUnanswered(tx, organizationId, env().FAQ_AI_TRIAGE_MAX_ATTEMPTS);
  if (search === null) return null;
  const candidates = await listFaqTriageCandidates(tx, organizationId, FAQ_TRIAGE_CANDIDATES_MAX);
  const locale = await readFaqOrganizationLocale(tx, organizationId);
  return {
    unansweredId: search.id,
    attempt: search.triage_attempts,
    payload: buildTriagePayload({ text: search.query_text, locale, candidates }),
  };
}

// ----- What an outcome means -----

/** A new question as an item stores it. */
export interface TriageQuestion {
  question: string;
  /** The key an item creation computes: `normalizeQuestion`. */
  questionKey: string;
  category: string | null;
}

/**
 * The question of a `new` outcome as an item creation would store it: the
 * question trimmed, its key, and the suggested category trimmed (none when
 * it is blank). Null when the question is blank: there is nothing to keep.
 */
export function triageQuestion(result: {
  question: string;
  category: string | null;
}): TriageQuestion | null {
  const question = result.question.trim();
  if (question.length === 0) return null;
  const category = (result.category ?? "").trim();
  return {
    question,
    questionKey: normalizeQuestion(question),
    category: category.length > 0 ? category : null,
  };
}

/** What the database says that an outcome depends on. */
export interface TriageFacts {
  /** For a `match`: whether the item it names is a candidate of the organization. */
  namedIsCandidate: boolean;
  /** For a `new`: the candidate whose head version already asks it, when there is one. */
  candidateWithKey: string | null;
  /** For a `new`: whether an item that is not archived, and is no candidate, already asks it. */
  askedElsewhere: boolean;
  /** For a `new`: whether the organization holds as many items as it may. */
  atItemLimit: boolean;
}

/** What becomes of the search. */
export type TriagePlan =
  | { status: "matched"; itemId: string }
  | ({ status: "created" } & TriageQuestion)
  | { status: "discarded"; reason: FaqTriageDiscardReason };

/**
 * What an outcome means, with no database (the table at the top of this
 * file). For a `new`, the facts are judged in this order: a candidate that
 * asks it, another item that asks it, the ceiling.
 */
export function planTriage(result: AiTriageResult, facts: TriageFacts): TriagePlan {
  switch (result.outcome) {
    case "discard":
      return { status: "discarded", reason: result.reason };

    case "match":
      return facts.namedIsCandidate
        ? { status: "matched", itemId: result.item_id }
        : { status: "discarded", reason: "invalid_match" };

    case "new": {
      const asked = triageQuestion(result);
      if (asked === null) return { status: "discarded", reason: "invalid_question" };
      if (facts.candidateWithKey !== null) {
        return { status: "matched", itemId: facts.candidateWithKey };
      }
      if (facts.askedElsewhere) return { status: "discarded", reason: "already_exists" };
      if (facts.atItemLimit) return { status: "discarded", reason: "item_limit" };
      return { status: "created", ...asked };
    }
  }
}

// ----- Applying a done result -----

/**
 * The facts `planTriage` needs for this result, each read only when the ones
 * before it do not already decide. A candidate that is found is locked until
 * the transaction ends, so it is still one when its asking is counted.
 */
async function readTriageFacts(
  tx: FaqDbOrTx,
  organizationId: string,
  result: AiTriageResult,
): Promise<TriageFacts> {
  const facts: TriageFacts = {
    namedIsCandidate: false,
    candidateWithKey: null,
    askedElsewhere: false,
    atItemLimit: false,
  };
  if (result.outcome === "match") {
    facts.namedIsCandidate = await lockFaqTriageCandidate(tx, organizationId, result.item_id);
    return facts;
  }
  if (result.outcome !== "new") return facts;
  const asked = triageQuestion(result);
  if (asked === null) return facts;

  facts.candidateWithKey = await lockFaqTriageCandidateByKey(tx, organizationId, asked.questionKey);
  if (facts.candidateWithKey !== null) return facts;
  const live = await findLiveFaqQuestionKeys(tx, organizationId, [asked.questionKey]);
  facts.askedElsewhere = live.has(asked.questionKey);
  if (facts.askedElsewhere) return facts;
  const count = await countActiveFaqItems(tx, organizationId);
  facts.atItemLimit = count >= env().FAQ_MAX_ITEMS_PER_ORGANIZATION;
  return facts;
}

/**
 * Creates the candidate of a new question: an item of source `usage`, by the
 * system, with one version already in review (the question and the suggested
 * category; no answer, no keyword, not sensitive), asked once, now. Recorded
 * as an item creation is (`faq.item_created`), by the system. Returns the
 * item's id.
 */
async function createCandidate(
  tx: FaqDbOrTx,
  organizationId: string,
  asked: TriageQuestion,
): Promise<string> {
  const itemId = uuidv7();
  const versionId = uuidv7();
  const fields = {
    question: asked.question,
    answer: null,
    category: asked.category,
    keywords: [] as string[],
    sensitive: false,
  };
  await insertFaqItem(tx, {
    id: itemId,
    organizationId,
    source: "usage",
    createdBy: SYSTEM_REF,
  });
  await insertFaqVersion(tx, {
    id: versionId,
    organizationId,
    itemId,
    number: 1,
    state: "draft",
    fields: { ...fields, questionKey: asked.questionKey },
    createdBy: SYSTEM_REF,
  });
  // Submitted at once: a candidate waits for a person to answer and publish it.
  await setFaqVersionState(tx, organizationId, versionId, "in_review", SYSTEM_REF);
  // The search that made it is its first asking.
  await countFaqItemAsked(tx, organizationId, itemId);

  const created = await readFaqItem(tx, organizationId, itemId);
  if (!created) throw errors.internal("faq triage: the candidate vanished inside its transaction");
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: "faq_item",
      entityId: itemId,
      action: "faq.item_created",
      reason: null,
      before: null,
      after: {
        ...fields,
        source: "usage",
        status: "in_review",
        version_id: versionId,
        revision: created.item.revision,
      },
    },
    SYSTEM,
  );
  return itemId;
}

/**
 * What a log line may say of a triage that was applied: the harness's
 * outcome, the search, what the search became (`unchanged` when it no longer
 * waited), the candidate when there is one and the reason of a discard.
 * Never a question, never the customer's text.
 */
export interface TriageApplied {
  outcome: AiTriageResult["outcome"];
  unanswered_id: string | null;
  unanswered_status: "matched" | "created" | "discarded" | "unchanged";
  item_id?: string;
  reason?: FaqTriageDiscardReason;
}

/**
 * Applies the done result of a triage, in the transaction that closes its
 * request: under the organization's FAQ lock, the search leaves `waiting`
 * with its text erased in the same UPDATE, and what the outcome asks for is
 * done (the table at the top of this file).
 *
 * A search that no longer waits (it expired meanwhile) is left as it is, and
 * nothing is counted or created for it: `unanswered_status` says `unchanged`.
 *
 * An unexpected error is thrown, for the caller's transaction to be undone:
 * the request stays open and the result is tried again.
 */
export async function applyTriageOutcome(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id" | "unanswered_id">,
  result: AiTriageResult,
): Promise<TriageApplied> {
  const organizationId = request.organization_id;
  const unansweredId = request.unanswered_id;
  const said = { outcome: result.outcome, unanswered_id: unansweredId };

  // The lock every creation of an item takes: the count of the organization's
  // items and the candidate that may be created run one after the other.
  await lockFaqOrganization(tx, organizationId);
  if (
    unansweredId === null ||
    !(await lockWaitingFaqUnanswered(tx, organizationId, unansweredId))
  ) {
    return { ...said, unanswered_status: "unchanged" };
  }

  const plan = planTriage(result, await readTriageFacts(tx, organizationId, result));
  let itemId: string | null = null;
  switch (plan.status) {
    case "matched":
      itemId = plan.itemId;
      await countFaqItemAsked(tx, organizationId, itemId);
      break;
    case "created":
      itemId = await createCandidate(tx, organizationId, plan);
      break;
    case "discarded":
      break;
  }

  const reason = plan.status === "discarded" ? plan.reason : null;
  const closed = await closeFaqUnanswered(tx, {
    organizationId,
    unansweredId,
    status: plan.status,
    itemId,
    discardReason: reason,
  });
  // Its row is locked since it was found waiting.
  if (!closed)
    throw errors.internal("faq triage: the search stopped waiting inside its transaction");

  const applied: TriageApplied = { ...said, unanswered_status: plan.status };
  if (itemId !== null) applied.item_id = itemId;
  if (reason !== null) applied.reason = reason;
  return applied;
}
