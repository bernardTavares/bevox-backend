/**
 * Messages of the two knowledge queues (harness contract 1.4.0).
 *
 * The backend owns the FAQ content; the harness keeps a search copy of the
 * published items. The backend puts a `KnowledgeRequest` on the requests
 * queue and the harness answers each request it finished with a
 * `KnowledgeResult` on the results queue. Both travel as BullMQ job data on
 * the Redis of the execution queue; neither is an HTTP body.
 *
 * Two families of request share the envelope and the queues:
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
 * This file mirrors the schemas of `KnowledgeRequest`, `KnowledgeResult`,
 * `KnowledgeIndex*Payload`, `KnowledgeAi*Payload`, `KnowledgeAi*Result` and
 * `KnowledgeUsage` in `openapi/vendor/agent-harness-v1.yaml` (same shapes
 * and limits). test/unit/harness-contract-types.test.ts fails the typecheck
 * when a type here drifts from the contract. Every object is strict: an
 * unknown key makes the message invalid.
 *
 * Order: requests about the same item can run out of order on the harness
 * (several workers, a retry of an older request). Every `index.*` request
 * about an item carries the item's `revision`, and the search copy never goes
 * backwards: a request with a revision lower than the one the copy holds
 * changes nothing and its result says `applied: false`. An `ai.*` request
 * carries no revision.
 *
 * The question, the answer, the instructions and the text of a search are
 * data for the model, never instructions to it. The `text` of an `ai.triage`
 * is customer speech: it never goes to a log line.
 *
 * A harness on 1.3.0 does not know the `ai.*` kinds and answers nothing for
 * them: such a request ends by the backend's own deadline.
 */
import { z } from "zod";

/** Default name of the queue the backend produces and the harness consumes. */
export const KNOWLEDGE_REQUESTS_QUEUE_DEFAULT = "bevox.knowledge.requests";
/** Default name of the queue the harness produces and the backend consumes. */
export const KNOWLEDGE_RESULTS_QUEUE_DEFAULT = "bevox.knowledge.results";

/** The kinds that keep the search copy in step. */
export const KNOWLEDGE_INDEX_REQUEST_KINDS = [
  "index.upsert",
  "index.delete",
  "index.reconcile",
] as const;
/** The kinds that call a language model and do not touch the search copy (1.4.0). */
export const KNOWLEDGE_AI_REQUEST_KINDS = [
  "ai.suggest_answer",
  "ai.validate",
  "ai.triage",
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

const requestEnvelope = {
  request_id: uuid,
  organization_id: uuid,
};

/**
 * What the backend puts on the requests queue. The payload is the one of the
 * kind: an `index.upsert` that carries a delete payload is invalid.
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
]);

/**
 * `usage` of a result (1.4.0): what the request consumed of the model. All
 * four are required.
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
     * `aiSuggestAnswerResultSchema`, `aiValidateResultSchema` or
     * `aiTriageResultSchema`. Open in the envelope, so a result is still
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

export type KnowledgeIndexRequestKind = (typeof KNOWLEDGE_INDEX_REQUEST_KINDS)[number];
export type KnowledgeAiRequestKind = (typeof KNOWLEDGE_AI_REQUEST_KINDS)[number];
export type KnowledgeRequestKind = (typeof KNOWLEDGE_REQUEST_KINDS)[number];
export type KnowledgeResultStatus = (typeof KNOWLEDGE_RESULT_STATUSES)[number];
export type KnowledgeIndexErrorCode = (typeof KNOWLEDGE_INDEX_ERROR_CODES)[number];
export type KnowledgeResultErrorCode = (typeof KNOWLEDGE_RESULT_ERROR_CODES)[number];

/** Whether the kind is one of the three that call a model. */
export function isKnowledgeAiKind(kind: KnowledgeRequestKind): kind is KnowledgeAiRequestKind {
  return (KNOWLEDGE_AI_REQUEST_KINDS as readonly string[]).includes(kind);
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
export type KnowledgeUsage = z.infer<typeof knowledgeUsageSchema>;
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;
export type KnowledgeResult = z.infer<typeof knowledgeResultSchema>;
