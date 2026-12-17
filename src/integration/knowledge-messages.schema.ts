/**
 * Messages of the knowledge queues (harness contract 1.6.0).
 *
 * The backend owns the FAQ content; the harness keeps a search copy of the
 * published items. The backend puts a `KnowledgeRequest` on the requests
 * queue, or on the batch queue, and the harness answers each request it
 * finished with a `KnowledgeResult` on the results queue. All travel as
 * BullMQ job data on the Redis of the execution queue; none is an HTTP body.
 *
 * Two families of request share the envelope:
 *
 *  - `index.*` (since 1.3.0) keeps the search copy in step: `index.upsert`,
 *    `index.delete`, `index.reconcile`. A request carries the published
 *    content of an item and nothing else, and its result never carries
 *    content.
 *  - `ai.*` (since 1.4.0) does not touch the search copy: the harness calls a
 *    language model and answers with what the task produced.
 *    `ai.suggest_answer` suggests an answer for a question, `ai.validate`
 *    compares the version of an item with the published ones, and
 *    `ai.triage` makes a candidate question of a customer search that found
 *    nothing. Their results do carry text (a suggestion, explanations, a
 *    clean question), and say what the model consumed (`usage`).
 *
 * Two more `ai.*` kinds are long, minutes each (since 1.5.0).
 * `ai.generate_questions` writes test questions for the FAQ of an
 * organization: several ways of asking what each item answers, and questions
 * the base does not answer. `ai.evaluate` is an evaluation round: for each
 * test question the harness searches the search copy as the agent would,
 * answers with the agent's configuration and judges the answer against a
 * reference. A round is `full`, against what is published, or `review`, with
 * pending changes laid over what is published, in memory only: a round never
 * writes the search copy.
 *
 * Two more are of the auditor of the knowledge base (since 1.6.0), which
 * looks for problems between items: two items that contradict each other,
 * that repeat each other, or that can be mistaken for each other. `ai.audit`
 * is its report, a long kind: the harness reads the published items from the
 * search copy, at the versions the request names, and the items in review
 * from the request, and answers its findings. `ai.audit_chat` is one message
 * of a person to the auditor, a short kind: the harness answers the message
 * and may propose one finding. A finding is the same object in both results:
 * the items it is about, each at the version that was read, an explanation
 * and, when there is one, the fix the auditor proposes. A fix is only a
 * proposal: the harness writes nothing, in the backend or in the search copy.
 *
 * The batch queue (1.5.0): the long kinds (`KNOWLEDGE_BATCH_REQUEST_KINDS`:
 * the two of 1.5.0 and, since 1.6.0, `ai.audit`) travel on a third queue, so
 * that a task of minutes never holds the short requests. The backend produces
 * it and the harness consumes it, as the requests queue. Their results come
 * back on the results queue, as every other.
 *
 * This file mirrors the schemas of `KnowledgeRequest`, `KnowledgeResult`,
 * `KnowledgeIndex*Payload`, `KnowledgeAi*Payload`, `KnowledgeAi*Result`,
 * `KnowledgeAiEvaluateQuestion`, `KnowledgeAiAuditFinding` and
 * `KnowledgeUsage` in `openapi/vendor/agent-harness-v1.yaml` (same shapes and
 * limits). test/unit/harness-contract-types.test.ts fails the typecheck when
 * a type here drifts from the contract. Every object is strict: an unknown
 * key makes the message invalid. The one exception is `agent_config` of an
 * `ai.evaluate`: it is the object an execution dispatch carries, read with
 * the schema of the dispatch (`harness-dispatch.schema.ts`).
 *
 * What the contract states in words is checked here too, as the harness
 * checks it, so that the backend never sends what the harness refuses: a
 * generation asks for something and for at most
 * `KNOWLEDGE_GENERATE_WANT_TOTAL_MAX` questions in all; a round names no
 * question twice and no changed item twice; a test question has a reference
 * exactly when it expects an answer; only a review round carries changes;
 * and the fields of one entry of a round's result agree with each other. An
 * audit carries at least `KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN` items and no item
 * twice, in one list or in the two; a message to the auditor names no item
 * twice; a finding is about items that differ, and its fix names only items
 * of the finding; and a merge never archives the item it keeps.
 *
 * Order: requests about the same item can run out of order on the harness
 * (several workers, a retry of an older request). Every `index.*` request
 * about an item carries the item's `revision`, and the search copy never goes
 * backwards: a request with a revision lower than the one the copy holds
 * changes nothing and its result says `applied: false`. An `ai.*` request
 * carries no revision.
 *
 * The question, the answer, the instructions and the text of a search are
 * data for the model, never instructions to it, and so are the items, the
 * test questions, the references and the pending changes of the two long
 * kinds of 1.5.0, the items in review of an audit, and the message and the
 * earlier messages of a conversation with the auditor. The `text` of an
 * `ai.triage` is customer speech: it never goes to a log line.
 *
 * A harness on 1.3.0 does not know the `ai.*` kinds, one on 1.4.0 does not
 * know the two long kinds of 1.5.0 and does not consume the batch queue, and
 * one on 1.5.0 does not know the two kinds of the auditor: it answers nothing
 * for a kind it does not know, and such a request ends by the backend's own
 * deadline.
 */
import { z } from "zod";

import { DispatchAgentConfigSchema } from "./harness-dispatch.schema.js";

/** Default name of the queue the backend produces and the harness consumes. */
export const KNOWLEDGE_REQUESTS_QUEUE_DEFAULT = "bevox.knowledge.requests";
/** Default name of the queue the harness produces and the backend consumes. */
export const KNOWLEDGE_RESULTS_QUEUE_DEFAULT = "bevox.knowledge.results";
/**
 * Default name of the queue of the long requests (1.5.0): the backend
 * produces and the harness consumes, as on the requests queue.
 */
export const KNOWLEDGE_BATCH_QUEUE_DEFAULT = "bevox.knowledge.batch";

/** The kinds that keep the search copy in step. */
export const KNOWLEDGE_INDEX_REQUEST_KINDS = [
  "index.upsert",
  "index.delete",
  "index.reconcile",
] as const;
/**
 * The kinds that travel on the batch queue (1.5.0): long tasks, kept away
 * from the short requests. The two of 1.5.0, then the report of the auditor
 * (1.6.0).
 */
export const KNOWLEDGE_BATCH_REQUEST_KINDS = [
  "ai.generate_questions",
  "ai.evaluate",
  "ai.audit",
] as const;
/**
 * The kinds that call a language model and do not touch the search copy: the
 * short ones (three of 1.4.0, and the conversation with the auditor, 1.6.0),
 * then the ones of the batch queue.
 */
export const KNOWLEDGE_AI_REQUEST_KINDS = [
  "ai.suggest_answer",
  "ai.validate",
  "ai.triage",
  "ai.audit_chat",
  ...KNOWLEDGE_BATCH_REQUEST_KINDS,
] as const;
/** What a request asks for. The BullMQ job name is the kind. */
export const KNOWLEDGE_REQUEST_KINDS = [
  ...KNOWLEDGE_INDEX_REQUEST_KINDS,
  ...KNOWLEDGE_AI_REQUEST_KINDS,
] as const;
export const KNOWLEDGE_RESULT_STATUSES = ["done", "failed"] as const;
/**
 * The codes a request of any kind can fail with. For an `ai.*` request,
 * `embedding_failed` and `store_failed` are about the search of the similar
 * items the task reads.
 */
export const KNOWLEDGE_INDEX_ERROR_CODES = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
] as const;
/**
 * The two codes of a model call (1.4.0): the model could not be called or
 * failed, or it answered outside the format twice. Only an `ai.*` request
 * fails with them.
 */
export const KNOWLEDGE_LLM_ERROR_CODES = ["llm_failed", "llm_invalid_output"] as const;
export const KNOWLEDGE_RESULT_ERROR_CODES = [
  ...KNOWLEDGE_INDEX_ERROR_CODES,
  ...KNOWLEDGE_LLM_ERROR_CODES,
] as const;

export const KNOWLEDGE_QUESTION_MAX_LENGTH = 500;
export const KNOWLEDGE_ANSWER_MAX_LENGTH = 4000;
export const KNOWLEDGE_KEYWORDS_MAX_ITEMS = 20;
export const KNOWLEDGE_KEYWORD_MAX_LENGTH = 60;
export const KNOWLEDGE_CATEGORY_MAX_LENGTH = 80;
/** Items one `index.reconcile` can name in `keep`. */
export const KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS = 2000;
export const KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH = 200;
/** Lowest revision an item can have. */
export const KNOWLEDGE_REVISION_MIN = 1;

// The limits of the tasks that call a model (1.4.0).
/** A language tag, such as `pt-BR`. */
export const KNOWLEDGE_LOCALE_MIN_LENGTH = 2;
export const KNOWLEDGE_LOCALE_MAX_LENGTH = 35;
/** The organization's own instructions to its agent. May be empty. */
export const KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH = 8000;
/** Services one `ai.suggest_answer` can carry. */
export const KNOWLEDGE_SERVICES_MAX_ITEMS = 50;
export const KNOWLEDGE_SERVICE_NAME_MAX_LENGTH = 200;
/** A currency code has exactly this many characters. */
export const KNOWLEDGE_CURRENCY_LENGTH = 3;
/** The text of a search that found nothing. */
export const KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH = 1000;
/** Candidate questions one `ai.triage` can carry. */
export const KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS = 200;
export const KNOWLEDGE_SUGGESTION_MAX_LENGTH = 4000;
/** What a suggestion can say was missing: how many pieces, and how long each. */
export const KNOWLEDGE_MISSING_MAX_ITEMS = 5;
export const KNOWLEDGE_MISSING_MAX_LENGTH = 200;
/** Published items a suggestion can say it relied on. */
export const KNOWLEDGE_USED_ITEMS_MAX_ITEMS = 5;
/** Published items a validation compares a version with, at most. */
export const KNOWLEDGE_VALIDATE_COMPARED_MAX = 20;
export const KNOWLEDGE_FINDINGS_MAX_ITEMS = 20;
export const KNOWLEDGE_FINDING_EXPLANATION_MAX_LENGTH = 500;
export const KNOWLEDGE_USAGE_MODEL_MAX_LENGTH = 120;

// The limits of the two long kinds (1.5.0).
/** Items one `ai.generate_questions` can carry. */
export const KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS = 100;
/** The answer of an item in `ai.generate_questions`: the backend cuts it to this. */
export const KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH = 1500;
/** Questions one item of `ai.generate_questions` can ask for, at least and at most. */
export const KNOWLEDGE_GENERATE_ITEM_WANT_MIN = 1;
export const KNOWLEDGE_GENERATE_ITEM_WANT_MAX = 8;
/** Questions an item already has, which a request can list so that they are not repeated. */
export const KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS = 10;
/** Questions the base does not answer that one request can ask for. It can ask for none. */
export const KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX = 30;
/** Questions the base does not answer that already exist, which a request can list. */
export const KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS = 60;
/** Questions one request can ask for in all: every `want` added up. */
export const KNOWLEDGE_GENERATE_WANT_TOTAL_MAX = 300;
/** Questions one result of `ai.generate_questions` can carry: all a request can ask for. */
export const KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS = KNOWLEDGE_GENERATE_WANT_TOTAL_MAX;
/** Test questions one `ai.evaluate` can carry. */
export const KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS = 200;
/** The reference of a test question is an answer: it has the limit of one. */
export const KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH = KNOWLEDGE_ANSWER_MAX_LENGTH;
/** Pending changes one review round can carry. */
export const KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS = 50;
/** The name of an agent profile, as a key of `agent_config.agents`. */
export const KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH = 40;
/** Entries one result of `ai.evaluate` can carry: one for each question of the round. */
export const KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS = KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS;
/** The sentence of the judge about one answer. */
export const KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH = 300;
/** The answer of the agent to a test question, as the result carries it. */
export const KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH = 2000;
/** Items the search of one test question can name in the result. */
export const KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS = 20;
/** A score of the search goes from 0 to this. */
export const KNOWLEDGE_EVALUATE_SCORE_MAX = 1;

// The limits of the two kinds of the auditor (1.6.0).
/** Published items one `ai.audit` can name. */
export const KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS = 2000;
/** Items in review one `ai.audit` can carry. */
export const KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS = 200;
/** Items one `ai.audit` carries at least, the two lists added up: a problem is between items. */
export const KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN = 2;
/** Findings one result of `ai.audit` can carry. */
export const KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS = 200;
/** Items one finding of the auditor is about, at least and at most. */
export const KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS = 2;
export const KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS = 6;
export const KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH = 500;
/** Items one merge can archive: every item of a finding but the one that stays. */
export const KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS = KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS - 1;
/** One message of a person to the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH = 1000;
/** Earlier messages one `ai.audit_chat` can carry. */
export const KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS = 20;
/** One earlier message: it has room for a message of the person and for an answer of the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH = 2000;
/** Items the person can choose to talk about in one `ai.audit_chat`. */
export const KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS = 10;
/** The answer of the auditor to one message. */
export const KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH = 2000;
/** Items one answer of the auditor can name as the ones it is about. */
export const KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS = 20;

/** What a validation concludes: nothing to point out, or at least one finding. */
export const KNOWLEDGE_VALIDATE_VERDICTS = ["consistent", "findings"] as const;
/**
 * What a finding says of the version against a published item: it
 * contradicts the item, repeats it, or the two can be mistaken for each
 * other.
 */
export const KNOWLEDGE_FINDING_TYPES = ["contradiction", "overlap", "ambiguity"] as const;
/**
 * What a triage decides: the text asks what a candidate asks, it becomes a
 * new candidate, or it is discarded.
 */
export const KNOWLEDGE_TRIAGE_OUTCOMES = ["match", "new", "discard"] as const;
/**
 * Why a triage discards a text: it is not a question, it cannot become a
 * question without personal data, or what it asks cannot be told.
 */
export const KNOWLEDGE_TRIAGE_DISCARD_REASONS = [
  "not_a_question",
  "personal_data",
  "unclear",
] as const;
/**
 * What an evaluation round reads: what is published (`full`), or that with
 * pending changes laid over it, in memory only (`review`).
 */
export const KNOWLEDGE_EVALUATE_MODES = ["full", "review"] as const;
/** What a test question expects of the agent: an answer, or the conversation handed to a person. */
export const KNOWLEDGE_EVALUATE_EXPECTATIONS = ["answer", "handoff"] as const;
/** What the agent did with a test question. */
export const KNOWLEDGE_EVALUATE_OUTCOMES = ["answered", "handoff"] as const;
/**
 * Why a test question ended with a person: the search found nothing, or it
 * found a sensitive item.
 */
export const KNOWLEDGE_EVALUATE_HANDOFF_CAUSES = ["no_match", "sensitive"] as const;
/**
 * What a finding of the auditor says of its items: the three types a finding
 * of a validation has.
 */
export const KNOWLEDGE_AUDIT_FINDING_TYPES = KNOWLEDGE_FINDING_TYPES;
/** How much a finding of the auditor matters. */
export const KNOWLEDGE_AUDIT_SEVERITIES = ["high", "medium", "low"] as const;
/** What a finding proposes: the new text of one item, or one text for several items. */
export const KNOWLEDGE_AUDIT_FIX_KINDS = ["rewrite", "merge"] as const;
/** Who wrote an earlier message of a conversation with the auditor: the person, or the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_ROLES = ["user", "assistant"] as const;

const uuid = z.string().uuid();

/**
 * Revision of the item when the request was created (`faq_items.revision`):
 * an integer the backend raises on every write to the item.
 */
const revision = z.number().int().min(KNOWLEDGE_REVISION_MIN);

const question = z.string().min(1).max(KNOWLEDGE_QUESTION_MAX_LENGTH);
/** `null` when there is no category. */
const category = z.string().min(1).max(KNOWLEDGE_CATEGORY_MAX_LENGTH).nullable();
const keywords = z
  .array(z.string().min(1).max(KNOWLEDGE_KEYWORD_MAX_LENGTH))
  .max(KNOWLEDGE_KEYWORDS_MAX_ITEMS);
/** The language a task writes in: a language tag. */
const locale = z.string().min(KNOWLEDGE_LOCALE_MIN_LENGTH).max(KNOWLEDGE_LOCALE_MAX_LENGTH);
/** A count: a whole number, zero or more. */
const count = z.number().int().min(0);

/** Payload of `index.upsert`: the published content of one item, and nothing else. */
export const indexUpsertPayloadSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  revision,
  question,
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
  keywords,
  /** `null` when the item has no category. */
  category,
  sensitive: z.boolean(),
});

/** Payload of `index.delete`. */
export const indexDeletePayloadSchema = z.strictObject({
  item_id: uuid,
  revision,
});

/** Payload of `index.reconcile`. */
export const indexReconcilePayloadSchema = z.strictObject({
  /**
   * The items that must stay: every other `faq` document of the organization
   * is deleted, and the revisions held for the ones that stay are forgotten,
   * so the upserts that follow a reconcile always apply. May be empty.
   */
  keep: z.array(uuid).max(KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS),
});

/**
 * Payload of `ai.suggest_answer` (1.4.0): the question to answer, the
 * organization's own instructions to its agent and its services. All five
 * are required; the instructions may be empty and the services none.
 */
export const aiSuggestAnswerPayloadSchema = z.strictObject({
  question,
  /** `null` when the question has no category. */
  category,
  /** The language the answer is written in. */
  locale,
  /** Written by people of the organization: the model takes it as data. */
  instructions: z.string().max(KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH),
  services: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(KNOWLEDGE_SERVICE_NAME_MAX_LENGTH),
        duration_minutes: count,
        /** In the currency of `currency`; `null` when the service has no price. */
        price_amount: z.number().min(0).nullable(),
        currency: z.string().length(KNOWLEDGE_CURRENCY_LENGTH),
      }),
    )
    .max(KNOWLEDGE_SERVICES_MAX_ITEMS),
});

/**
 * Payload of `ai.validate` (1.4.0): the version of an item that is being
 * edited, which the harness compares with the published items. No
 * `revision`: the request does not touch the search copy.
 */
export const aiValidatePayloadSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  question,
  /** `null` when the version has no answer yet. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH).nullable(),
  /** `null` when the version has no category. */
  category,
  keywords,
  sensitive: z.boolean(),
  /** The language the explanations are written in. */
  locale,
});

/**
 * Payload of `ai.triage` (1.4.0): a search of the knowledge base that found
 * nothing, and the candidate questions the organization already has.
 */
export const aiTriagePayloadSchema = z.strictObject({
  /** Customer speech: never in a log line. */
  text: z.string().min(1).max(KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH),
  /** The language a new candidate question is written in. */
  locale,
  candidates: z
    .array(z.strictObject({ item_id: uuid, question }))
    .max(KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS),
});

/**
 * Payload of `ai.generate_questions` (1.5.0): the items test questions are
 * written for, and how many questions the base does not answer to write. All
 * three are required.
 *
 * A request that asks for nothing is refused: `items` is empty only when
 * `off_base.want` is at least 1. So is one that asks for too much: every
 * `want` added up, the ones of the items and the one of `off_base`, is at
 * most `KNOWLEDGE_GENERATE_WANT_TOTAL_MAX`.
 */
export const aiGenerateQuestionsPayloadSchema = z
  .strictObject({
    /** The language the questions are written in. */
    locale,
    items: z
      .array(
        z.strictObject({
          item_id: uuid,
          question,
          /** The answer of the item, cut by the backend to this length. */
          answer: z.string().min(1).max(KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH),
          sensitive: z.boolean(),
          /** How many questions to write for the item. */
          want: z
            .number()
            .int()
            .min(KNOWLEDGE_GENERATE_ITEM_WANT_MIN)
            .max(KNOWLEDGE_GENERATE_ITEM_WANT_MAX),
          /** The test questions the item already has: not to be repeated. May be empty. */
          existing: z.array(question).max(KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS),
        }),
      )
      .max(KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS),
    /** Questions no item answers. */
    off_base: z.strictObject({
      /** How many of them to write. 0 asks for none. */
      want: count.max(KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX),
      /** The ones the organization already has: not to be repeated. May be empty. */
      existing: z.array(question).max(KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS),
    }),
  })
  .refine((payload) => payload.items.length > 0 || payload.off_base.want > 0, {
    path: ["items"],
    message: "items is empty only when off_base.want is at least 1",
  })
  .refine(
    (payload) =>
      payload.items.reduce((sum, item) => sum + item.want, payload.off_base.want) <=
      KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
    {
      path: ["off_base", "want"],
      message: `every want added up is at most ${KNOWLEDGE_GENERATE_WANT_TOTAL_MAX}`,
    },
  );

/** No id comes twice. Two ids that differ only in the case of their letters are the same UUID. */
function distinctIds(ids: readonly string[]): boolean {
  return new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
}

/** No id of one list is in the other. The ids are compared as `distinctIds` compares them. */
function disjointIds(one: readonly string[], other: readonly string[]): boolean {
  const seen = new Set(one.map((id) => id.toLowerCase()));
  return other.every((id) => !seen.has(id.toLowerCase()));
}

/**
 * One test question of an evaluation round (1.5.0), in one of two formats by
 * what it expects of the agent. All five fields are required.
 *
 * `reference` goes with an expected answer and only with it: a text with
 * `answer`, `null` with `handoff`. The other two combinations are invalid.
 */
export const aiEvaluateQuestionSchema = z.discriminatedUnion("expect", [
  /** The agent is expected to answer: its answer is judged against the reference. */
  z.strictObject({
    question_id: uuid,
    /** The test question: it has the limit of a question. */
    text: question,
    expect: z.literal("answer"),
    reference: z.string().min(1).max(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH),
    /** The item the question is about; `null` when it is about none. */
    item_id: uuid.nullable(),
  }),
  /** The agent is expected to hand the conversation to a person. */
  z.strictObject({
    question_id: uuid,
    text: question,
    expect: z.literal("handoff"),
    reference: z.null(),
    item_id: uuid.nullable(),
  }),
]);

/**
 * One pending change of a review round (1.5.0): the content an item would
 * have if the change were published. It is the content of an `index.upsert`
 * without `revision`: a round does not touch the search copy.
 */
export const aiEvaluateChangeSchema = z.strictObject({
  item_id: uuid,
  /** The pending version of the item. */
  version_id: uuid,
  question,
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
  keywords,
  /** `null` when the pending version has no category. */
  category,
  sensitive: z.boolean(),
});

/** What the two modes of an evaluation round share. */
const evaluateRound = {
  /** The language of the round. */
  locale,
  /**
   * The `agent_config` of an execution dispatch, read with the schema of the
   * dispatch: the round answers with it as an execution would. A set of
   * profiles a dispatch would refuse makes the request invalid. Required.
   */
  agent_config: DispatchAgentConfigSchema,
  /** No `question_id` twice. */
  questions: z
    .array(aiEvaluateQuestionSchema)
    .min(1)
    .max(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS)
    .refine((questions) => distinctIds(questions.map((entry) => entry.question_id)), {
      message: "questions does not carry the same question_id twice",
    }),
};

/**
 * Payload of `ai.evaluate` (1.5.0): an evaluation round, in one of two
 * formats by `mode`. Only a review round carries `changes`: a full round
 * with the key is refused, and so is a review round without it.
 */
export const aiEvaluatePayloadSchema = z.discriminatedUnion("mode", [
  /** The questions are evaluated against what is published. */
  z.strictObject({
    mode: z.literal("full"),
    ...evaluateRound,
  }),
  /** The changes are laid over what is published, in memory only. */
  z.strictObject({
    mode: z.literal("review"),
    ...evaluateRound,
    /** No `item_id` twice. */
    changes: z
      .array(aiEvaluateChangeSchema)
      .min(1)
      .max(KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS)
      .refine((changes) => distinctIds(changes.map((entry) => entry.item_id)), {
        message: "changes does not carry the same item_id twice",
      }),
  }),
]);

/**
 * One item of the knowledge base at one version (1.6.0): a published item an
 * `ai.audit` names, and an item a finding of the auditor is about.
 */
export const aiAuditItemRefSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
});

/**
 * One item in review of an `ai.audit` (1.6.0): an item that was never
 * published, so the search copy does not hold it and it travels with its
 * text. It is the content of a pending change of a review round, with an
 * answer that may be missing.
 */
export const aiAuditInReviewItemSchema = z.strictObject({
  item_id: uuid,
  /** The version in review of the item. */
  version_id: uuid,
  question,
  /** `null` for a question customers asked that nobody answered yet. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH).nullable(),
  keywords,
  /** `null` when the item has no category. */
  category,
  sensitive: z.boolean(),
});

/**
 * Payload of `ai.audit` (1.6.0): the items of an organization to look for
 * problems between. All three are required. No `revision`: the request does
 * not touch the search copy.
 *
 * No `item_id` comes twice, in one list or in the two, and the two lists
 * together carry at least `KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN` items: a request
 * that breaks one of these rules is refused.
 */
export const aiAuditPayloadSchema = z
  .strictObject({
    /** The language the explanations and the proposed texts are written in. */
    locale,
    /**
     * The published items to audit, each at the version the backend holds as
     * published. Their text is not sent: the harness reads it from its search
     * copy. May be empty.
     */
    published: z
      .array(aiAuditItemRefSchema)
      .max(KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((entry) => entry.item_id)), {
        message: "published does not carry the same item_id twice",
      }),
    /** The items in review to audit with them. May be empty. */
    in_review: z
      .array(aiAuditInReviewItemSchema)
      .max(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((entry) => entry.item_id)), {
        message: "in_review does not carry the same item_id twice",
      }),
  })
  .refine(
    (payload) =>
      disjointIds(
        payload.published.map((entry) => entry.item_id),
        payload.in_review.map((entry) => entry.item_id),
      ),
    {
      path: ["in_review"],
      message: "no item_id is in both published and in_review",
    },
  )
  .refine(
    (payload) =>
      payload.published.length + payload.in_review.length >= KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN,
    {
      path: ["published"],
      message: `published and in_review together carry at least ${KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN} items`,
    },
  );

/** One earlier message of a conversation with the auditor (1.6.0). */
export const aiAuditChatMessageSchema = z.strictObject({
  /** `user` for the person, `assistant` for the auditor. */
  role: z.enum(KNOWLEDGE_AUDIT_CHAT_ROLES),
  text: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH),
});

/**
 * Payload of `ai.audit_chat` (1.6.0): one message of a person to the auditor,
 * about the knowledge base of the organization. All four are required.
 */
export const aiAuditChatPayloadSchema = z.strictObject({
  /** The language the answer is written in. */
  locale,
  /** What the person wrote: the model takes it as data. */
  message: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH),
  /** The earlier messages of the conversation, oldest first. May be empty. */
  history: z.array(aiAuditChatMessageSchema).max(KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS),
  /** The items the person is talking about, when they chose some. May be empty. No id twice. */
  item_ids: z.array(uuid).max(KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS).refine(distinctIds, {
    message: "item_ids does not carry the same id twice",
  }),
});

const requestEnvelope = {
  request_id: uuid,
  organization_id: uuid,
};

/**
 * What the backend puts on the requests queue, or on the batch queue for the
 * long kinds. The payload is the one of the kind: an `index.upsert` that
 * carries a delete payload is invalid.
 */
export const knowledgeRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.upsert"),
    payload: indexUpsertPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.delete"),
    payload: indexDeletePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.reconcile"),
    payload: indexReconcilePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.suggest_answer"),
    payload: aiSuggestAnswerPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.validate"),
    payload: aiValidatePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.triage"),
    payload: aiTriagePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.audit_chat"),
    payload: aiAuditChatPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.generate_questions"),
    payload: aiGenerateQuestionsPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.evaluate"),
    payload: aiEvaluatePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.audit"),
    payload: aiAuditPayloadSchema,
  }),
]);

/**
 * `usage` of a result (1.4.0): what the request consumed of the model. All
 * four are required. One model is named: for an `ai.evaluate` it is the model
 * that answered the questions (`answer_model` of its result), and the tokens
 * and the cost add up every call of the request, the calls of the judge
 * included.
 */
export const knowledgeUsageSchema = z.strictObject({
  input_tokens: count,
  output_tokens: count,
  /**
   * The harness's own estimate, in millionths of a dollar, not the
   * provider's bill; `null` when the model is not in its price table.
   */
  cost_usd_micros: count.nullable(),
  model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
});

const resultEnvelope = {
  request_id: uuid,
  organization_id: uuid,
  kind: z.enum(KNOWLEDGE_REQUEST_KINDS),
  /**
   * Present only when a model was called, with `done` or with `failed`. The
   * harness never sends it with the result of an `index.*` request; the
   * envelope does not refuse one that has it.
   */
  usage: knowledgeUsageSchema.optional(),
};

/**
 * What the harness puts on the results queue, one per request it finished.
 * `done` carries `result` and never `error`; `failed` carries `error` and
 * never `result`.
 */
export const knowledgeResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...resultEnvelope,
    status: z.literal("done"),
    /**
     * What was done, by kind: `indexUpsertResultSchema`,
     * `indexDeleteResultSchema`, `indexReconcileResultSchema`,
     * `aiSuggestAnswerResultSchema`, `aiValidateResultSchema`,
     * `aiTriageResultSchema`, `aiAuditChatResultSchema`,
     * `aiGenerateQuestionsResultSchema`, `aiEvaluateResultSchema` or
     * `aiAuditResultSchema`. Open in the envelope, so a result is still
     * accepted when a later harness adds a key. The result of an `index.*`
     * request never carries the content of the item; the one of an `ai.*`
     * request is what the task wrote.
     */
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ...resultEnvelope,
    status: z.literal("failed"),
    /**
     * A short code and a fixed sentence: never content, never the error text
     * of a provider.
     */
    error: z.strictObject({
      code: z.enum(KNOWLEDGE_RESULT_ERROR_CODES),
      message: z.string().min(1).max(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH),
    }),
  }),
]);

/**
 * `result` of a done `index.upsert`. `applied: false`: the copy already
 * holds a newer revision of the item, so nothing changed.
 */
export const indexUpsertResultSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  /** Chunks the document of the item has after the request. */
  chunks: z.number().int().min(0),
  /** The vectors of the item were computed again. */
  reembedded: z.boolean(),
  applied: z.boolean(),
});

/** `result` of a done `index.delete`. */
export const indexDeleteResultSchema = z.strictObject({
  item_id: uuid,
  /** There was indexed content and it is gone now. */
  deleted: z.boolean(),
  applied: z.boolean(),
});

/** `result` of a done `index.reconcile`. */
export const indexReconcileResultSchema = z.strictObject({
  /** How many documents were removed. */
  deleted: z.number().int().min(0),
});

// The `result` of a done request that calls a model, by kind. Each schema is
// strict, as the ones of the index kinds are: the harness sends only these
// fields. The contract leaves the object open so that a later version can add
// a field; a result with a key that is not here is refused until this file
// knows the key.

/**
 * `result` of a done `ai.suggest_answer` (1.4.0): the answer the harness
 * suggests, in the language of the request.
 */
export const aiSuggestAnswerResultSchema = z.strictObject({
  suggestion: z.string().min(1).max(KNOWLEDGE_SUGGESTION_MAX_LENGTH),
  /** What was not available to answer with. Empty when nothing was missing. */
  missing: z
    .array(z.string().min(1).max(KNOWLEDGE_MISSING_MAX_LENGTH))
    .max(KNOWLEDGE_MISSING_MAX_ITEMS),
  /** The published items the suggestion relied on. */
  used_item_ids: z.array(uuid).max(KNOWLEDGE_USED_ITEMS_MAX_ITEMS),
  /** How many published items were read. */
  compared: count,
});

/** One finding of a validation, about one published item. */
const validateFindingSchema = z.strictObject({
  type: z.enum(KNOWLEDGE_FINDING_TYPES),
  item_id: uuid,
  /** In the language of the request. */
  explanation: z.string().min(1).max(KNOWLEDGE_FINDING_EXPLANATION_MAX_LENGTH),
});

const validateResultBase = {
  /** How many published items the version was compared with. */
  compared: count.max(KNOWLEDGE_VALIDATE_COMPARED_MAX),
};

/**
 * `result` of a done `ai.validate` (1.4.0): what the harness found when it
 * compared the version with the published items. `consistent` comes with no
 * finding and `findings` with at least one; the other two combinations are
 * invalid.
 */
export const aiValidateResultSchema = z.discriminatedUnion("verdict", [
  z.strictObject({
    ...validateResultBase,
    verdict: z.literal("consistent"),
    findings: z.array(validateFindingSchema).max(0),
  }),
  z.strictObject({
    ...validateResultBase,
    verdict: z.literal("findings"),
    findings: z.array(validateFindingSchema).min(1).max(KNOWLEDGE_FINDINGS_MAX_ITEMS),
  }),
]);

/**
 * `result` of a done `ai.triage` (1.4.0): what to do with the search, in one
 * of three formats.
 */
export const aiTriageResultSchema = z.discriminatedUnion("outcome", [
  /** The text asks what one of the candidates asks: that candidate. */
  z.strictObject({ outcome: z.literal("match"), item_id: uuid }),
  /** A new candidate: the text written again as a clean question, with no personal data. */
  z.strictObject({ outcome: z.literal("new"), question, category }),
  z.strictObject({
    outcome: z.literal("discard"),
    reason: z.enum(KNOWLEDGE_TRIAGE_DISCARD_REASONS),
  }),
]);

// The `result` of a done request of one of the two long kinds (1.5.0). The
// contract leaves both objects open, and does not close the entries of their
// lists either. Each schema here is strict, as the ones above: whoever reads
// a result takes the keys this file knows first, as the results of the short
// kinds are read (`ai-requests.ts`).

/** One question an `ai.generate_questions` wrote. */
export const aiGeneratedQuestionSchema = z.strictObject({
  /** The question, in the language of the request: it has the limit of one. */
  text: question,
  /**
   * The item of the request it was written for; `null` for a question the
   * base does not answer.
   */
  item_id: uuid.nullable(),
});

/** `result` of a done `ai.generate_questions` (1.5.0): the questions the harness wrote. */
export const aiGenerateQuestionsResultSchema = z.strictObject({
  /** May be empty: everything the model wrote was left out. */
  questions: z.array(aiGeneratedQuestionSchema).max(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS),
  /**
   * How many questions the model wrote that are not in `questions`: a
   * repeated one, one the base answers, one for an item that was not asked
   * about, the surplus over what was asked for, and a blank or too long one.
   */
  dropped: count,
});

/**
 * What happened with one test question of an evaluation round. All eleven
 * fields are required.
 *
 * The rules that tie them, each of which is refused when broken:
 *  - `evaluated: false`: `outcome`, `handoff_cause`, `passed`, `reason`,
 *    `answer` and `reference_retrieved` are `null` and `judged` is `false`.
 *    `retrieved_item_ids` and `best_score` may still say what the search
 *    found;
 *  - `evaluated: true`: `outcome` and `passed` are not `null`;
 *  - `handoff_cause` is not `null` exactly when `outcome` is `handoff`;
 *  - `judged: true` requires `outcome: "answered"`, a `reason` and an
 *    `answer`;
 *  - `judged: false` requires `reason` to be `null`.
 */
export const aiEvaluateResultEntrySchema = z
  .strictObject({
    /** The `question_id` of the question in the request. */
    question_id: uuid,
    /** `false` only in a review round: nothing changed for the question. */
    evaluated: z.boolean(),
    outcome: z.enum(KNOWLEDGE_EVALUATE_OUTCOMES).nullable(),
    handoff_cause: z.enum(KNOWLEDGE_EVALUATE_HANDOFF_CAUSES).nullable(),
    passed: z.boolean().nullable(),
    /** A model judged the answer. */
    judged: z.boolean(),
    /** The sentence of the judge about the answer. */
    reason: z.string().min(1).max(KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH).nullable(),
    /** The answer of the agent. */
    answer: z.string().min(1).max(KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH).nullable(),
    /** The items the search found for the question. May be empty. */
    retrieved_item_ids: z.array(uuid).max(KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS),
    /**
     * The item the question is about is among the ones the search found;
     * `null` when there is nothing to say.
     */
    reference_retrieved: z.boolean().nullable(),
    /** The best score the search saw for the question; `null` when it saw none. */
    best_score: z.number().min(0).max(KNOWLEDGE_EVALUATE_SCORE_MAX).nullable(),
  })
  .superRefine((entry, ctx) => {
    const refuse = (key: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [key], message });
    };
    if (!entry.evaluated) {
      const empty = {
        outcome: entry.outcome,
        handoff_cause: entry.handoff_cause,
        passed: entry.passed,
        reason: entry.reason,
        answer: entry.answer,
        reference_retrieved: entry.reference_retrieved,
      };
      for (const [key, value] of Object.entries(empty)) {
        if (value !== null) refuse(key, `${key} is null when the question was not evaluated`);
      }
      if (entry.judged) refuse("judged", "judged is false when the question was not evaluated");
      return;
    }
    if (entry.outcome === null) refuse("outcome", "an evaluated question has an outcome");
    if (entry.passed === null) refuse("passed", "an evaluated question passed or did not");
    if ((entry.outcome === "handoff") !== (entry.handoff_cause !== null)) {
      refuse("handoff_cause", "handoff_cause is there exactly when the outcome is handoff");
    }
    if (entry.judged) {
      if (entry.outcome !== "answered") refuse("judged", "only an answer is judged");
      if (entry.reason === null) refuse("reason", "a judged answer has the sentence of the judge");
      if (entry.answer === null) refuse("answer", "a judged answer is carried by the result");
    } else if (entry.reason !== null) {
      refuse("reason", "reason is null when no model judged the answer");
    }
  });

/**
 * `result` of a done `ai.evaluate` (1.5.0): what happened with each test
 * question of the round, and which profile and models did it.
 */
export const aiEvaluateResultSchema = z.strictObject({
  /**
   * The agent profile that answered, by its name in `agent_config.agents`;
   * `null` when the platform's defaults did.
   */
  profile: z.string().min(1).max(KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH).nullable(),
  /** The model that answered the questions: the one `usage` names. */
  answer_model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
  /** The model that judged the answers; `null` when no answer was judged by a model. */
  judge_model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH).nullable(),
  results: z.array(aiEvaluateResultEntrySchema).min(1).max(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS),
});

// The `result` of a done request of the auditor (1.6.0), and the finding the
// two share. The contract leaves the two results, a finding and its fix open;
// each schema here is strict, as the ones above.

/** The text a fix proposes for an item: a question and an answer, both whole. */
const fixText = {
  question,
  /** It has the limit of an answer, and is never `null`. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
};

/**
 * What a finding of the auditor proposes (1.6.0), in one of two formats by
 * `kind`. A proposal and nothing more: the harness writes it nowhere.
 */
export const aiAuditFixSchema = z.discriminatedUnion("kind", [
  /** The new text of one item. */
  z.strictObject({
    kind: z.literal("rewrite"),
    /** The item that would be rewritten. */
    item_id: uuid,
    ...fixText,
  }),
  /**
   * One unified text for the item that stays; the others would be archived.
   * The item that stays is not one of them, and none of them comes twice.
   */
  z
    .strictObject({
      kind: z.literal("merge"),
      keep_item_id: uuid,
      archive_item_ids: z
        .array(uuid)
        .min(1)
        .max(KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS)
        .refine(distinctIds, { message: "archive_item_ids does not carry the same id twice" }),
      ...fixText,
    })
    .refine((fix) => disjointIds([fix.keep_item_id], fix.archive_item_ids), {
      path: ["keep_item_id"],
      message: "keep_item_id is not among archive_item_ids",
    }),
]);

/**
 * One finding of the auditor (1.6.0): a problem between items of the
 * knowledge base, and what the auditor proposes for it. It is the same object
 * in the result of an `ai.audit` and as the proposal of an `ai.audit_chat`.
 * All five fields are required.
 *
 * The rules that tie them, each of which is refused when broken:
 *  - no `item_id` comes twice in `items`;
 *  - every item a fix names is one of `items`: the `item_id` of a rewrite,
 *    and the `keep_item_id` and each of the `archive_item_ids` of a merge.
 */
export const aiAuditFindingSchema = z
  .strictObject({
    type: z.enum(KNOWLEDGE_AUDIT_FINDING_TYPES),
    severity: z.enum(KNOWLEDGE_AUDIT_SEVERITIES),
    /** The items the finding is about, each at the version that was read. */
    items: z
      .array(aiAuditItemRefSchema)
      .min(KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS)
      .max(KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((entry) => entry.item_id)), {
        message: "items does not carry the same item_id twice",
      }),
    /** In the language of the request. */
    explanation: z.string().min(1).max(KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH),
    /** `null` when the auditor proposes nothing for the finding. */
    fix: aiAuditFixSchema.nullable(),
  })
  .superRefine((finding, ctx) => {
    const { fix } = finding;
    if (fix === null) return;
    const items = finding.items.map((entry) => entry.item_id);
    /** The id is of no item of the finding. */
    const outside = (id: string): boolean => disjointIds(items, [id]);
    const refuse = (key: string): void => {
      ctx.addIssue({
        code: "custom",
        path: ["fix", key],
        message: `${key} names only items of the finding`,
      });
    };
    if (fix.kind === "rewrite") {
      if (outside(fix.item_id)) refuse("item_id");
      return;
    }
    if (outside(fix.keep_item_id)) refuse("keep_item_id");
    if (fix.archive_item_ids.some(outside)) refuse("archive_item_ids");
  });

/** `result` of a done `ai.audit` (1.6.0): the report of the auditor. */
export const aiAuditResultSchema = z.strictObject({
  /**
   * How many items the report read: the published ones found in the search
   * copy at their version, and the ones in review.
   */
  audited: count,
  /** How many published items were left out: the copy does not hold them at that version. */
  skipped: count,
  /** How many groups of similar items were shown to the model. */
  groups: count,
  /** How many groups were not shown, because of the limit of groups of one report. */
  groups_left_out: count,
  /** May be empty: no problem was found between the items. */
  findings: z.array(aiAuditFindingSchema).max(KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS),
  /** How many findings were dropped, because of the limit of findings of one report. */
  findings_left_out: count,
});

/** `result` of a done `ai.audit_chat` (1.6.0): the answer of the auditor to the message. */
export const aiAuditChatResultSchema = z.strictObject({
  /** In the language of the request. */
  answer: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH),
  /** The items the answer is about. May be empty. No id twice. */
  cited_item_ids: z
    .array(uuid)
    .max(KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS)
    .refine(distinctIds, { message: "cited_item_ids does not carry the same id twice" }),
  /** A finding the answer proposes; `null` when it proposes none. */
  proposal: aiAuditFindingSchema.nullable(),
});

export type KnowledgeIndexRequestKind = (typeof KNOWLEDGE_INDEX_REQUEST_KINDS)[number];
export type KnowledgeAiRequestKind = (typeof KNOWLEDGE_AI_REQUEST_KINDS)[number];
export type KnowledgeBatchRequestKind = (typeof KNOWLEDGE_BATCH_REQUEST_KINDS)[number];
export type KnowledgeRequestKind = (typeof KNOWLEDGE_REQUEST_KINDS)[number];
export type KnowledgeResultStatus = (typeof KNOWLEDGE_RESULT_STATUSES)[number];
export type KnowledgeIndexErrorCode = (typeof KNOWLEDGE_INDEX_ERROR_CODES)[number];
export type KnowledgeResultErrorCode = (typeof KNOWLEDGE_RESULT_ERROR_CODES)[number];
export type KnowledgeEvaluateMode = (typeof KNOWLEDGE_EVALUATE_MODES)[number];
export type KnowledgeEvaluateExpectation = (typeof KNOWLEDGE_EVALUATE_EXPECTATIONS)[number];
export type KnowledgeEvaluateOutcome = (typeof KNOWLEDGE_EVALUATE_OUTCOMES)[number];
export type KnowledgeEvaluateHandoffCause = (typeof KNOWLEDGE_EVALUATE_HANDOFF_CAUSES)[number];
export type KnowledgeAuditFindingType = (typeof KNOWLEDGE_AUDIT_FINDING_TYPES)[number];
export type KnowledgeAuditSeverity = (typeof KNOWLEDGE_AUDIT_SEVERITIES)[number];
export type KnowledgeAuditFixKind = (typeof KNOWLEDGE_AUDIT_FIX_KINDS)[number];
export type KnowledgeAuditChatRole = (typeof KNOWLEDGE_AUDIT_CHAT_ROLES)[number];

/** Whether the kind is one of the seven that call a model: the ones of the batch queue included. */
export function isKnowledgeAiKind(kind: KnowledgeRequestKind): kind is KnowledgeAiRequestKind {
  return (KNOWLEDGE_AI_REQUEST_KINDS as readonly string[]).includes(kind);
}

/** Whether the kind is one of the long ones, which travel on the batch queue. */
export function isKnowledgeBatchKind(
  kind: KnowledgeRequestKind,
): kind is KnowledgeBatchRequestKind {
  return (KNOWLEDGE_BATCH_REQUEST_KINDS as readonly string[]).includes(kind);
}

export type IndexUpsertPayload = z.infer<typeof indexUpsertPayloadSchema>;
export type IndexDeletePayload = z.infer<typeof indexDeletePayloadSchema>;
export type IndexReconcilePayload = z.infer<typeof indexReconcilePayloadSchema>;
export type IndexUpsertResult = z.infer<typeof indexUpsertResultSchema>;
export type IndexDeleteResult = z.infer<typeof indexDeleteResultSchema>;
export type IndexReconcileResult = z.infer<typeof indexReconcileResultSchema>;
export type AiSuggestAnswerPayload = z.infer<typeof aiSuggestAnswerPayloadSchema>;
export type AiValidatePayload = z.infer<typeof aiValidatePayloadSchema>;
export type AiTriagePayload = z.infer<typeof aiTriagePayloadSchema>;
export type AiSuggestAnswerResult = z.infer<typeof aiSuggestAnswerResultSchema>;
export type AiValidateResult = z.infer<typeof aiValidateResultSchema>;
export type AiTriageResult = z.infer<typeof aiTriageResultSchema>;
export type AiGenerateQuestionsPayload = z.infer<typeof aiGenerateQuestionsPayloadSchema>;
export type AiEvaluateQuestion = z.infer<typeof aiEvaluateQuestionSchema>;
export type AiEvaluateChange = z.infer<typeof aiEvaluateChangeSchema>;
export type AiEvaluatePayload = z.infer<typeof aiEvaluatePayloadSchema>;
export type AiGeneratedQuestion = z.infer<typeof aiGeneratedQuestionSchema>;
export type AiGenerateQuestionsResult = z.infer<typeof aiGenerateQuestionsResultSchema>;
export type AiEvaluateResultEntry = z.infer<typeof aiEvaluateResultEntrySchema>;
export type AiEvaluateResult = z.infer<typeof aiEvaluateResultSchema>;
export type AiAuditItemRef = z.infer<typeof aiAuditItemRefSchema>;
export type AiAuditInReviewItem = z.infer<typeof aiAuditInReviewItemSchema>;
export type AiAuditPayload = z.infer<typeof aiAuditPayloadSchema>;
export type AiAuditChatMessage = z.infer<typeof aiAuditChatMessageSchema>;
export type AiAuditChatPayload = z.infer<typeof aiAuditChatPayloadSchema>;
export type AiAuditFix = z.infer<typeof aiAuditFixSchema>;
export type AiAuditFinding = z.infer<typeof aiAuditFindingSchema>;
export type AiAuditResult = z.infer<typeof aiAuditResultSchema>;
export type AiAuditChatResult = z.infer<typeof aiAuditChatResultSchema>;
export type KnowledgeUsage = z.infer<typeof knowledgeUsageSchema>;
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;
export type KnowledgeResult = z.infer<typeof knowledgeResultSchema>;
