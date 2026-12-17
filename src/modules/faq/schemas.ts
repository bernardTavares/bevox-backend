/**
 * Wire formats of an organization's FAQ.
 *
 * Inputs (strict: an unknown key is refused; a route parses with `.parse`,
 * and the error handler turns the Zod failure into `INVALID_INPUT`; the
 * service checks again with `checkFaqInput`, which throws `INVALID_INPUT`
 * naming the field):
 *
 *  - `faqItemCreateSchema`: a new item, the question required.
 *  - `faqItemPatchSchema`: a save, with `base_revision` and at least one
 *    field; `answer: null` and `category: null` clear the field.
 *  - `faqBaseRevisionSchema`: the body of a transition, `{ base_revision }`.
 *  - `faqPublishSchema`: the body of a publication, `base_revision` and the
 *    optional `confirm_evaluation`. Only a publication takes it: on any
 *    other transition it is an unknown key.
 *  - `faqListQuerySchema`: the list's filters and its order (not strict:
 *    `page` and `per_page` sit next to them and go through the pagination
 *    schema).
 *  - `faqImportSchema`: an import, a CSV text or a list of items (each
 *    line is judged in `import.ts` with `faqItemCreateSchema`).
 *  - `faqBulkSchema`: a bulk action, 1 to 500 items with their
 *    `base_revision`, no item twice; `confirm_evaluation`, for every item of
 *    the request, only with the action `publish`.
 *  - `faqResyncSchema`: the body of a resync (of one item, or of the whole
 *    organization): no field.
 *  - `faqAiSuggestAnswerSchema`: the question to suggest an answer for, with
 *    an optional category and the item it is for.
 *  - `faqAiValidateSchema`: the body of a validation: no field.
 *  - `faqEvaluationQuestionCreateSchema`: a new test question of the
 *    evaluation, in one of three formats by what it expects of the AI.
 *  - `faqEvaluationQuestionPatchSchema`: a change to a test question, at
 *    least one field; `item_id: null` and `expected_text: null` clear the
 *    field. Whether the result is a valid question as a whole is judged by
 *    the service, against the question as it is stored.
 *  - `faqEvaluationQuestionListQuerySchema`: the filters of the list of test
 *    questions (not strict, as the list of items).
 *  - `faqEvaluationGenerateSchema`: the body of a request to generate test
 *    questions: no field.
 *  - `faqEvaluationRunRequestSchema`: the body of a request for an
 *    evaluation round: no field.
 *  - `faqEvaluationRunListQuerySchema`: the filter of the list of rounds (not
 *    strict, as the other lists).
 *  - `faqEvaluationRunQuerySchema`: what the read of one round takes from the
 *    query: whether only the questions whose result changed are wanted.
 *  - `faqAuditRunRequestSchema`: the body of a request for a report of the
 *    auditor: no field.
 *  - `faqAuditFindingListQuerySchema`: the filters of the list of findings
 *    (not strict, as the other lists).
 *  - `faqAuditFindingIgnoreSchema`: the body of the request that sets a
 *    finding aside: no field.
 *  - `faqAuditFindingApplySchema`, `faqAuditFindingMergeSchema`: the bodies
 *    of the two requests that turn the fix of a finding into a change in
 *    review: no field.
 *  - `faqAuditMessageSchema`: a message to the auditor, its text and the
 *    items it is about, at most ten and none twice.
 *  - `faqStarterSetApplySchema`: the body of the request that applies a
 *    starter set: no field.
 *
 * Every text is trimmed before it is measured and stored, and a text that is
 * empty after trimming is refused.
 *
 * Answers: built by `to*` functions that end in a parse, so only the
 * declared keys leave, dates leave as ISO 8601 strings (a date given as the
 * driver's text or as a `Date` gives the same string), and a value of the
 * wrong shape is a server fault rather than a silent pass.
 */
import { z } from "zod";

import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import type {
  FaqAuditFindingView,
  FaqAuditMessageView,
  FaqAuditRunRow,
  FaqAuditSummaryRow,
} from "./audit.repository.js";
import {
  itemConfidence,
  questionExpects,
  versionEvaluation,
  type FaqEvaluatedItem,
  type FaqItemConfidence,
  type FaqPublishRefusal,
} from "./evaluation-policy.js";
import type {
  FaqEvaluationQuestionRow,
  FaqEvaluationResultRow,
  FaqEvaluationRunRow,
} from "./evaluation.repository.js";
import type { FaqImportLine } from "./import.js";
import type {
  FaqStarterSetApplyOutcome,
  FaqStarterSetEntry as FaqStarterSetEntryView,
} from "./starter-sets-organization.js";
import { headVersionId, itemStatus, type FaqItemState } from "./policy.js";
import type { FaqReadiness } from "./readiness-policy.js";
import type {
  FaqAiRequestRow,
  FaqItemSummaryRow,
  FaqItemView,
  FaqSummaryCounts,
  FaqVersionRow,
  FaqVersionView,
} from "./repository.js";

export const FAQ_QUESTION_MAX = 500;
export const FAQ_ANSWER_MAX = 4000;
export const FAQ_CATEGORY_MAX = 80;
export const FAQ_KEYWORDS_MAX = 20;
export const FAQ_KEYWORD_MAX = 60;
export const FAQ_QUERY_MAX = 200;
/** The text a test question is held against: it has the limit of an answer. */
export const FAQ_EXPECTED_TEXT_MAX = FAQ_ANSWER_MAX;
/** One message of a person to the auditor, and how many items it can be about. */
export const FAQ_AUDIT_MESSAGE_MAX = 1000;
export const FAQ_AUDIT_MESSAGE_ITEMS_MAX = 10;

const ITEM_STATUSES = ["draft", "in_review", "published", "archived"] as const;
const PENDING_STATES = ["draft", "in_review"] as const;
const SOURCES = ["form", "import", "usage", "preset"] as const;
const VERSION_STATES = ["draft", "in_review", "published", "superseded", "discarded"] as const;
const INDEX_STATES = ["not_indexed", "pending", "indexed", "failed"] as const;
const INDEX_ERRORS = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
  "timeout",
  "superseded",
] as const;
const VALIDATION_STATES = ["consistent", "findings"] as const;
const FINDING_TYPES = ["contradiction", "overlap", "ambiguity"] as const;
const LIST_SORTS = ["updated", "asked"] as const;
// The kinds a person asks for. A triage, which the system opens, is not shown.
const AI_KINDS = ["suggest_answer", "validate", "generate_questions"] as const;
const AI_STATES = ["queued", "done", "failed"] as const;
const AI_ERRORS = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
  "llm_failed",
  "llm_invalid_output",
  "timeout",
  "not_queued",
] as const;
const EVALUATION_EXPECTATIONS = ["item", "text", "handoff"] as const;
const EVALUATION_ORIGINS = ["manual", "generated", "usage"] as const;
const EVALUATION_EXPECTS = ["answer", "handoff"] as const;
const EVALUATION_OUTCOMES = ["answered", "handoff"] as const;
const EVALUATION_RESULT_FILTERS = ["passed", "failed", "unmeasured"] as const;
const EVALUATION_MODES = ["full", "review"] as const;
const EVALUATION_TRIGGERS = ["requested", "generator", "submit"] as const;
const EVALUATION_HANDOFF_CAUSES = ["no_match", "sensitive"] as const;
const EVALUATION_SKIPS = ["limit", "ai_disabled"] as const;
const VERSION_EVALUATION_STATES = ["running", "done", "failed", "skipped"] as const;
const PUBLISH_GATE_STATES = ["running", "failed", "worse", "missing"] as const;
const AUDIT_SEVERITIES = ["high", "medium", "low"] as const;
const AUDIT_FINDING_STATES = ["open", "ignored", "applied", "outdated"] as const;
const AUDIT_FINDING_ORIGINS = ["report", "chat"] as const;
const AUDIT_FIX_KINDS = ["rewrite", "merge"] as const;
const AUDIT_MESSAGE_ROLES = ["user", "assistant"] as const;
// The criteria of the "FAQ ready" reading, in their order (`readiness-policy.ts`).
const READINESS_KEYS = [
  "has_content",
  "synchronized",
  "no_high_contradiction",
  "question_set_complete",
  "evaluation_current",
  "pass_rate",
] as const;

/** The lowest and the highest percentage `confidence_below` takes. */
export const FAQ_CONFIDENCE_BELOW_MIN = 1;
export const FAQ_CONFIDENCE_BELOW_MAX = 100;

// ----- Inputs -----

/** A text trimmed, then 1 to `max` characters. */
const text = (max: number) => z.string().trim().min(1).max(max);

const questionField = text(FAQ_QUESTION_MAX);
const answerField = text(FAQ_ANSWER_MAX);
const categoryField = text(FAQ_CATEGORY_MAX);
const keywordsField = z
  .array(text(FAQ_KEYWORD_MAX))
  .max(FAQ_KEYWORDS_MAX)
  .refine((keywords) => new Set(keywords.map((k) => k.toLowerCase())).size === keywords.length, {
    message: "must not repeat a keyword",
  });
const sensitiveField = z.boolean();
/** The item revision the caller read: every write to an existing item carries it. */
const baseRevisionField = z.number().int().min(1);

export const faqItemCreateSchema = z.strictObject({
  question: questionField,
  // null is the same as leaving it out: no answer, no category yet.
  answer: answerField.nullable().optional(),
  category: categoryField.nullable().optional(),
  keywords: keywordsField.optional(),
  sensitive: sensitiveField.optional(),
});
export type FaqItemInput = z.infer<typeof faqItemCreateSchema>;

const PATCH_FIELDS = ["question", "answer", "category", "keywords", "sensitive"] as const;

export const faqItemPatchSchema = z
  .strictObject({
    base_revision: baseRevisionField,
    question: questionField.optional(),
    answer: answerField.nullable().optional(),
    category: categoryField.nullable().optional(),
    keywords: keywordsField.optional(),
    sensitive: sensitiveField.optional(),
  })
  .refine((body) => PATCH_FIELDS.some((field) => body[field] !== undefined), {
    message: "at least one field to change",
  });
export type FaqItemPatchRequest = z.infer<typeof faqItemPatchSchema>;
/** The fields of a save, without the base version. */
export type FaqItemPatch = Omit<FaqItemPatchRequest, "base_revision">;

export const faqBaseRevisionSchema = z.strictObject({ base_revision: baseRevisionField });
export type FaqBaseRevisionRequest = z.infer<typeof faqBaseRevisionSchema>;

/**
 * The body of a publication: the item's revision the caller read, and
 * whether the caller confirms a publication that the evaluation of the
 * change asks to be confirmed (its round shows a question got worse, failed,
 * is still running or never ran). `false` is the same as leaving it out, and
 * it is ignored when nothing needs confirming.
 */
export const faqPublishSchema = z.strictObject({
  base_revision: baseRevisionField,
  confirm_evaluation: z.boolean().optional(),
});
export type FaqPublishRequest = z.infer<typeof faqPublishSchema>;

/**
 * A whole number of a query string (digits only), or the value it was
 * already read as, from `min` to `max`.
 */
const integerParam = (min: number, max: number) =>
  z
    .union([
      z.number(),
      z
        .string()
        .regex(/^\d{1,9}$/)
        .transform(Number),
    ])
    .pipe(z.number().int().min(min).max(max));

/**
 * Not strict: `page` and `per_page` sit next to the filters. `sort` is the
 * order of the page: `updated` (the most recently changed first) when it is
 * left out, or `asked` (the most asked first). `confidence_below` is a
 * percentage from 1 to 100: only the items that have a confidence, and one
 * below it.
 */
export const faqListQuerySchema = z.object({
  status: z.enum(ITEM_STATUSES).optional(),
  pending_state: z.enum(PENDING_STATES).optional(),
  category: categoryField.optional(),
  source: z.enum(SOURCES).optional(),
  q: text(FAQ_QUERY_MAX).optional(),
  sort: z.enum(LIST_SORTS).optional(),
  confidence_below: integerParam(FAQ_CONFIDENCE_BELOW_MIN, FAQ_CONFIDENCE_BELOW_MAX).optional(),
});
export type FaqListFilters = z.output<typeof faqListQuerySchema>;

/**
 * The body of an import: a CSV text (`content`, the first record is the
 * header) or a list of items (`items`, each judged as one creation). Each
 * line is judged in `import.ts`; this only checks the envelope.
 */
export const faqImportSchema = z.discriminatedUnion("format", [
  z.strictObject({ format: z.literal("csv"), content: z.string().min(1) }),
  z.strictObject({ format: z.literal("json"), items: z.array(z.unknown()).min(1) }),
]);
export type FaqImportBody = z.infer<typeof faqImportSchema>;

/** The transitions a bulk action may apply. */
export const FAQ_BULK_ACTIONS = ["submit", "publish", "archive"] as const;
export type FaqBulkAction = (typeof FAQ_BULK_ACTIONS)[number];
/** How many items one bulk action may name. */
export const FAQ_BULK_MAX = 500;

/**
 * A bulk action: the action, and each item with the revision the caller
 * read. `confirm_evaluation` confirms the publication of every item of the
 * request, as on the publication of one item: it goes only with the action
 * `publish`, and with any other it is refused, whatever its value.
 */
export const faqBulkSchema = z
  .strictObject({
    action: z.enum(FAQ_BULK_ACTIONS),
    items: z
      .array(z.strictObject({ item_id: z.string().uuid(), base_revision: baseRevisionField }))
      .min(1)
      .max(FAQ_BULK_MAX)
      .refine((items) => new Set(items.map((i) => i.item_id.toLowerCase())).size === items.length, {
        message: "must not repeat an item_id",
      }),
    confirm_evaluation: z.boolean().optional(),
  })
  .refine((body) => body.confirm_evaluation === undefined || body.action === "publish", {
    path: ["confirm_evaluation"],
    message: "only with the action publish",
  });
export type FaqBulkRequest = z.infer<typeof faqBulkSchema>;

/**
 * The body of a resync: no field. It carries no `base_revision`: sending an
 * item to the search copy again is not a write to the item.
 */
export const faqResyncSchema = z.strictObject({});
export type FaqResyncRequest = z.infer<typeof faqResyncSchema>;

/**
 * The body of a request for a suggested answer: the question, the category it
 * would go under, and the item it is for when there is one. The same on both
 * mounts: a staff member gives no `reason` here, and one is refused as any
 * unknown key.
 */
export const faqAiSuggestAnswerSchema = z.strictObject({
  question: questionField,
  // null is the same as leaving it out: no category.
  category: categoryField.nullable().optional(),
  item_id: z.string().uuid().optional(),
});
export type FaqAiSuggestAnswerRequest = z.infer<typeof faqAiSuggestAnswerSchema>;

/**
 * The body of a request to validate an item: no field. It carries no
 * `base_revision`: asking for a validation is not a write to the item.
 */
export const faqAiValidateSchema = z.strictObject({});
export type FaqAiValidateRequest = z.infer<typeof faqAiValidateSchema>;

const expectedTextField = text(FAQ_EXPECTED_TEXT_MAX);

/**
 * A new test question of the evaluation, in one of three formats by what it
 * expects of the AI: the answer of an item (`item`, with the item), a text a
 * person wrote (`text`, with the text; the item it is about is optional), or
 * the customer handed to a person (`handoff`, with neither). Each format is
 * strict: a field the expectation does not take is refused as any unknown
 * key.
 */
export const faqEvaluationQuestionCreateSchema = z.discriminatedUnion("expectation", [
  z.strictObject({
    text: questionField,
    expectation: z.literal("item"),
    item_id: z.string().uuid(),
  }),
  z.strictObject({
    text: questionField,
    expectation: z.literal("text"),
    expected_text: expectedTextField,
    item_id: z.string().uuid().optional(),
  }),
  z.strictObject({
    text: questionField,
    expectation: z.literal("handoff"),
  }),
]);
export type FaqEvaluationQuestionInput = z.infer<typeof faqEvaluationQuestionCreateSchema>;

const QUESTION_PATCH_FIELDS = [
  "text",
  "expectation",
  "item_id",
  "expected_text",
  "active",
] as const;

/**
 * A change to a test question: at least one field. A question has no
 * revision, so the body carries no `base_revision`. `item_id: null` and
 * `expected_text: null` clear the field. The question that results must be a
 * valid one as a whole: the service judges it, against the question as it is
 * stored.
 */
export const faqEvaluationQuestionPatchSchema = z
  .strictObject({
    text: questionField.optional(),
    expectation: z.enum(EVALUATION_EXPECTATIONS).optional(),
    item_id: z.string().uuid().nullable().optional(),
    expected_text: expectedTextField.nullable().optional(),
    active: z.boolean().optional(),
  })
  .refine((body) => QUESTION_PATCH_FIELDS.some((field) => body[field] !== undefined), {
    message: "at least one field to change",
  });
export type FaqEvaluationQuestionPatch = z.infer<typeof faqEvaluationQuestionPatchSchema>;

/** A yes or no of a query string, or the value it was already read as. */
const booleanParam = z.union([
  z.boolean(),
  z.enum(["true", "false"]).transform((value) => value === "true"),
]);

/**
 * The filters of the list of test questions. Not strict: `page` and
 * `per_page` sit next to them. `result` filters by the last result of a
 * question: it passed, it failed, or it was never measured.
 */
export const faqEvaluationQuestionListQuerySchema = z.object({
  active: booleanParam.optional(),
  origin: z.enum(EVALUATION_ORIGINS).optional(),
  item_id: z.string().uuid().optional(),
  result: z.enum(EVALUATION_RESULT_FILTERS).optional(),
  q: text(FAQ_QUERY_MAX).optional(),
});
export type FaqEvaluationQuestionListFilters = z.output<
  typeof faqEvaluationQuestionListQuerySchema
>;

/**
 * The body of a request to generate test questions: no field. What is asked
 * for is decided by the server, from what the organization has.
 */
export const faqEvaluationGenerateSchema = z.strictObject({});
export type FaqEvaluationGenerateRequest = z.infer<typeof faqEvaluationGenerateSchema>;

/**
 * The body of a request for an evaluation round: no field. A round asks
 * every test question in use, against what is published. The same on both
 * mounts: a staff member gives no `reason` here, and one is refused as any
 * unknown key.
 */
export const faqEvaluationRunRequestSchema = z.strictObject({});
export type FaqEvaluationRunRequest = z.infer<typeof faqEvaluationRunRequestSchema>;

/**
 * The filter of the list of rounds. Not strict: `page` and `per_page` sit
 * next to it.
 */
export const faqEvaluationRunListQuerySchema = z.object({
  mode: z.enum(EVALUATION_MODES).optional(),
});
export type FaqEvaluationRunListFilters = z.output<typeof faqEvaluationRunListQuerySchema>;

/**
 * What the read of one round takes from the query. `changed`: only the
 * questions the round evaluated whose result is not what it was before;
 * every question of the round when it is left out or `false`.
 */
export const faqEvaluationRunQuerySchema = z.object({
  changed: booleanParam.optional(),
});
export type FaqEvaluationRunQuery = z.output<typeof faqEvaluationRunQuerySchema>;

/**
 * The body of a request for a report of the auditor: no field. A report
 * reads every published item and the items in review. The same on both
 * mounts: a staff member gives no `reason` here, and one is refused as any
 * unknown key.
 */
export const faqAuditRunRequestSchema = z.strictObject({});
export type FaqAuditRunRequest = z.infer<typeof faqAuditRunRequestSchema>;

/**
 * The filters of the list of findings. Not strict: `page` and `per_page`
 * sit next to them. `item_id` keeps the findings that name that item.
 */
export const faqAuditFindingListQuerySchema = z.object({
  state: z.enum(AUDIT_FINDING_STATES).optional(),
  type: z.enum(FINDING_TYPES).optional(),
  severity: z.enum(AUDIT_SEVERITIES).optional(),
  origin: z.enum(AUDIT_FINDING_ORIGINS).optional(),
  item_id: z.string().uuid().optional(),
});
export type FaqAuditFindingListFilters = z.output<typeof faqAuditFindingListQuerySchema>;

/**
 * The body of the request that sets a finding aside: no field. A finding
 * has no revision, so it carries no `base_revision`.
 */
export const faqAuditFindingIgnoreSchema = z.strictObject({});
export type FaqAuditFindingIgnoreRequest = z.infer<typeof faqAuditFindingIgnoreSchema>;

/**
 * The body of the request that applies the rewrite a finding proposes: no
 * field. The text is the finding's own, and a finding has no revision, so it
 * carries no `base_revision`.
 */
export const faqAuditFindingApplySchema = z.strictObject({});
export type FaqAuditFindingApplyRequest = z.infer<typeof faqAuditFindingApplySchema>;

/**
 * The body of the request that takes the merge a finding proposes: no field,
 * as the body of an apply.
 */
export const faqAuditFindingMergeSchema = z.strictObject({});
export type FaqAuditFindingMergeRequest = z.infer<typeof faqAuditFindingMergeSchema>;

/**
 * A message of a person to the auditor: what they wrote, and the items they
 * are asking about when they chose some, at most ten and none twice (ids are
 * compared whatever their letters). The same on both mounts: a staff member
 * gives no `reason` here, and one is refused as any unknown key.
 */
export const faqAuditMessageSchema = z.strictObject({
  text: text(FAQ_AUDIT_MESSAGE_MAX),
  item_ids: z
    .array(z.string().uuid())
    .max(FAQ_AUDIT_MESSAGE_ITEMS_MAX)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: "must not repeat an item_id",
    })
    .optional(),
});
export type FaqAuditMessageRequest = z.infer<typeof faqAuditMessageSchema>;

/**
 * The body of the request that applies a starter set: no field. The set is
 * the one of the path.
 */
export const faqStarterSetApplySchema = z.strictObject({});
export type FaqStarterSetApplyRequest = z.infer<typeof faqStarterSetApplySchema>;

/**
 * Parses `value`, or throws `INVALID_INPUT` naming the first field at fault
 * (`details.field`), as the organizations module does.
 */
export function checkFaqInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue && issue.path.length > 0 ? String(issue.path[0]) : "input";
    throw errors.invalidInput(`${field}: ${issue?.message ?? "invalid"}`, { field });
  }
  return parsed.data;
}

// ----- Answers -----

const isoDate = z.iso.datetime();

export const FaqAuthorTypeSchema = z.enum(["user", "partner", "partner_person", "staff", "system"]);

/** One thing a validation points out, about one published item. */
export const FaqValidationFindingSchema = z.strictObject({
  type: z.enum(FINDING_TYPES),
  item_id: z.string().uuid(),
  explanation: z.string(),
});
export type FaqValidationFinding = z.infer<typeof FaqValidationFindingSchema>;

/**
 * What the last validation of a version against the published items
 * concluded: nothing to point out (`consistent`) or findings, how many
 * published items it was compared with, and when.
 */
export const FaqVersionValidationSchema = z.strictObject({
  state: z.enum(VALIDATION_STATES),
  compared: z.number().int(),
  findings: z.array(FaqValidationFindingSchema),
  validated_at: isoDate,
});
export type FaqVersionValidation = z.infer<typeof FaqVersionValidationSchema>;

/**
 * The evaluation of the change a version is, as the version shows it: where
 * it stands (`running` while its round is on its way, `done`, `failed`, or
 * `skipped` when no round was made), why none was made (`skip`), the round,
 * the code of the round's request when it failed, and the totals of the
 * round, null unless it is `done`. Counts and codes: never a text.
 */
export const FaqVersionEvaluationSchema = z.strictObject({
  state: z.enum(VERSION_EVALUATION_STATES),
  skip: z.enum(EVALUATION_SKIPS).nullable(),
  run_id: z.string().uuid().nullable(),
  error_code: z.enum(AI_ERRORS).nullable(),
  evaluated_count: z.number().int().nullable(),
  passed_before: z.number().int().nullable(),
  measured_before: z.number().int().nullable(),
  passed_after: z.number().int().nullable(),
  measured_after: z.number().int().nullable(),
  worsened_count: z.number().int().nullable(),
});
export type FaqVersionEvaluationShown = z.infer<typeof FaqVersionEvaluationSchema>;

/**
 * An item the publication of a version archives: the version of a merge
 * names it. `question` is the question of its head version, and `status`
 * what the list of items shows for it now.
 */
export const FaqVersionMergeItemSchema = z.strictObject({
  item_id: z.string().uuid(),
  question: z.string(),
  status: z.enum(ITEM_STATUSES),
});
export type FaqVersionMergeItem = z.infer<typeof FaqVersionMergeItemSchema>;

export const FaqVersionSchema = z.strictObject({
  id: z.string().uuid(),
  number: z.number().int(),
  state: z.enum(VERSION_STATES),
  question: z.string(),
  answer: z.string().nullable(),
  category: z.string().nullable(),
  keywords: z.array(z.string()),
  sensitive: z.boolean(),
  created_by: z.strictObject({ type: FaqAuthorTypeSchema, id: z.string().uuid().nullable() }),
  created_at: isoDate,
  updated_at: isoDate,
  submitted_at: isoDate.nullable(),
  published_at: isoDate.nullable(),
  /** Null when the version was never validated, or was saved since. */
  validation: FaqVersionValidationSchema.nullable(),
  /** Null when the version has neither a round nor a reason no round was made. */
  evaluation: FaqVersionEvaluationSchema.nullable(),
  /** The finding of the auditor the version was created from; null for a version a person wrote. */
  audit_finding_id: z.string().uuid().nullable(),
  /** The items the publication of the version archives, in the order of their ids; empty unless it is a merge. */
  merge_archive: z.array(FaqVersionMergeItemSchema),
});
export type FaqVersion = z.infer<typeof FaqVersionSchema>;

/**
 * Where the item stands in the search copy the harness keeps of the
 * published items: the state, the version the copy holds and since when, and
 * why the last request failed.
 */
export const FaqItemIndexSchema = z.strictObject({
  state: z.enum(INDEX_STATES),
  indexed_version_id: z.string().uuid().nullable(),
  indexed_at: isoDate.nullable(),
  error: z.enum(INDEX_ERRORS).nullable(),
});
export type FaqItemIndex = z.infer<typeof FaqItemIndexSchema>;

/**
 * How far an item can be trusted to be answered well: of the test questions
 * in use that refer to it and have a last result (`measured`), how many
 * passed, and the two as a rate from 0 to 1, rounded to four decimal places.
 */
export const FaqItemConfidenceSchema = z.strictObject({
  passed: z.number().int(),
  measured: z.number().int(),
  rate: z.number(),
});

export const FaqItemSchema = z.strictObject({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  source: z.enum(SOURCES),
  status: z.enum(ITEM_STATUSES),
  has_pending_change: z.boolean(),
  pending_state: z.enum(PENDING_STATES).nullable(),
  head_version_id: z.string().uuid(),
  revision: z.number().int(),
  published: FaqVersionSchema.nullable(),
  pending: FaqVersionSchema.nullable(),
  index: FaqItemIndexSchema,
  /** How many times customers asked what the item asks, and when last. */
  asked_count: z.number().int(),
  last_asked_at: isoDate.nullable(),
  /** Null for an archived item, one with nothing published, and one no question measured. */
  confidence: FaqItemConfidenceSchema.nullable(),
  /** How many open findings of the auditor name the item. */
  open_findings: z.number().int(),
  archived_at: isoDate.nullable(),
  created_at: isoDate,
  updated_at: isoDate,
});
export type FaqItem = z.infer<typeof FaqItemSchema>;

export const FaqItemSummarySchema = z.strictObject({
  id: z.string().uuid(),
  status: z.enum(ITEM_STATUSES),
  has_pending_change: z.boolean(),
  pending_state: z.enum(PENDING_STATES).nullable(),
  source: z.enum(SOURCES),
  head_version_id: z.string().uuid(),
  revision: z.number().int(),
  updated_at: isoDate,
  question: z.string(),
  category: z.string().nullable(),
  sensitive: z.boolean(),
  index_state: z.enum(INDEX_STATES),
  asked_count: z.number().int(),
  last_asked_at: isoDate.nullable(),
  /** As on the item: null when there is none to show. */
  confidence: FaqItemConfidenceSchema.nullable(),
  /** As on the item: how many open findings of the auditor name it. */
  open_findings: z.number().int(),
});
export type FaqItemSummary = z.infer<typeof FaqItemSummarySchema>;

export const FaqItemPageSchema = z.strictObject({
  data: z.array(FaqItemSummarySchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqItemPage = z.infer<typeof FaqItemPageSchema>;

export const FaqVersionListSchema = z.strictObject({ versions: z.array(FaqVersionSchema) });
export type FaqVersionList = z.infer<typeof FaqVersionListSchema>;

export const FaqCategoriesSchema = z.strictObject({ categories: z.array(z.string()) });
export type FaqCategories = z.infer<typeof FaqCategoriesSchema>;

/** The full round that was done most recently: when, and what it added up to. */
export const FaqEvaluationLastFullRunSchema = z.strictObject({
  id: z.string().uuid(),
  completed_at: isoDate,
  passed: z.number().int(),
  measured: z.number().int(),
});

/**
 * The evaluation, in the summary: how many test questions are in use, and
 * the least and the most an evaluation takes; of the ones in use, how many
 * have a last result (`measured`) and how many of those passed; whether
 * those last results are of what is published now (`results_current`, null
 * while no round's results are held) and the round they are of; the full
 * round that was done most recently; and what is on its way, a full round
 * and a generation of test questions.
 */
export const FaqEvaluationSummarySchema = z.strictObject({
  active_questions: z.number().int(),
  min_questions: z.number().int(),
  max_questions: z.number().int(),
  measured: z.number().int(),
  passed: z.number().int(),
  results_current: z.boolean().nullable(),
  results_run_id: z.string().uuid().nullable(),
  last_full_run: FaqEvaluationLastFullRunSchema.nullable(),
  queued_full_run_id: z.string().uuid().nullable(),
  queued_generation_id: z.string().uuid().nullable(),
});
export type FaqEvaluationSummary = z.infer<typeof FaqEvaluationSummarySchema>;

/**
 * A report of the auditor, as an answer shows it. `state`, `error_code`,
 * `requested_at`, `deadline_at`, `finished_at` and `requested_by` are of the
 * request the report is. The three counts of what was sent are there from the
 * start; the eight of what came back are null until the result is applied.
 * Never a text: the explanations and the fixes are in the findings.
 */
export const FaqAuditRunSchema = z.strictObject({
  id: z.string().uuid(),
  state: z.enum(AI_STATES),
  /** Why the report failed; null unless `state` is `failed`. */
  error_code: z.enum(AI_ERRORS).nullable(),
  requested_at: isoDate,
  /** Until when a result is awaited; past it the report fails with `timeout`. */
  deadline_at: isoDate,
  finished_at: isoDate.nullable(),
  requested_by: z.strictObject({ type: FaqAuthorTypeSchema, id: z.string().uuid().nullable() }),
  published_count: z.number().int(),
  in_review_count: z.number().int(),
  in_review_left_out: z.number().int(),
  audited: z.number().int().nullable(),
  skipped: z.number().int().nullable(),
  groups: z.number().int().nullable(),
  groups_left_out: z.number().int().nullable(),
  findings_left_out: z.number().int().nullable(),
  findings_new: z.number().int().nullable(),
  findings_known: z.number().int().nullable(),
  findings_stale: z.number().int().nullable(),
});
export type FaqAuditRun = z.infer<typeof FaqAuditRunSchema>;

export const FaqAuditRunPageSchema = z.strictObject({
  data: z.array(FaqAuditRunSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqAuditRunPage = z.infer<typeof FaqAuditRunPageSchema>;

/**
 * One item of a finding: the version of it the finding is about, the
 * question of that version, and the status of the item now, as the list of
 * items says it.
 */
export const FaqAuditFindingItemSchema = z.strictObject({
  item_id: z.string().uuid(),
  version_id: z.string().uuid(),
  question: z.string(),
  status: z.enum(ITEM_STATUSES),
});
export type FaqAuditFindingItem = z.infer<typeof FaqAuditFindingItemSchema>;

/**
 * What a finding proposes: the new text of one item (`rewrite`), or one text
 * for the item that stays while the others are archived (`merge`). `item_id`
 * is the item that takes the text; `archive_item_ids` is empty for a
 * rewrite. `question` and `answer` are the organization's content.
 */
export const FaqAuditFindingFixSchema = z.strictObject({
  kind: z.enum(AUDIT_FIX_KINDS),
  item_id: z.string().uuid(),
  archive_item_ids: z.array(z.string().uuid()),
  question: z.string(),
  answer: z.string(),
});
export type FaqAuditFindingFix = z.infer<typeof FaqAuditFindingFixSchema>;

/**
 * A finding of the auditor, as an answer shows it: a problem between items,
 * each at the version that was read. `explanation` and the fix are the
 * organization's content. `state_changed_by` says who took the finding out
 * of `open`, and is null while it is open.
 */
export const FaqAuditFindingSchema = z.strictObject({
  id: z.string().uuid(),
  origin: z.enum(AUDIT_FINDING_ORIGINS),
  /** The report it came from; null unless it came from one. */
  run_id: z.string().uuid().nullable(),
  type: z.enum(FINDING_TYPES),
  severity: z.enum(AUDIT_SEVERITIES),
  state: z.enum(AUDIT_FINDING_STATES),
  explanation: z.string(),
  items: z.array(FaqAuditFindingItemSchema),
  /** Null when the auditor proposes nothing for the finding. */
  fix: FaqAuditFindingFixSchema.nullable(),
  created_at: isoDate,
  state_changed_at: isoDate.nullable(),
  state_changed_by: z
    .strictObject({ type: FaqAuthorTypeSchema, id: z.string().uuid().nullable() })
    .nullable(),
  /** The version an applied finding created. */
  applied_version_id: z.string().uuid().nullable(),
});
export type FaqAuditFinding = z.infer<typeof FaqAuditFindingSchema>;

/**
 * What applying the fix of a finding answers: the finding, `applied`, as the
 * list of findings shows one, and the item the change is of (the one that
 * stays, for a merge), as the item route shows it, with its pending version.
 */
export const FaqAuditFindingActionSchema = z.strictObject({
  finding: FaqAuditFindingSchema,
  item: FaqItemSchema,
});
export type FaqAuditFindingAction = z.infer<typeof FaqAuditFindingActionSchema>;

export const FaqAuditFindingPageSchema = z.strictObject({
  data: z.array(FaqAuditFindingSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqAuditFindingPage = z.infer<typeof FaqAuditFindingPageSchema>;

/**
 * One item of a message of the conversation with the auditor, named by the
 * person or cited by the answer: the question of its head version (the
 * pending one; without one, the published), and the status of the item now,
 * as the list of items says it.
 */
export const FaqAuditMessageItemSchema = z.strictObject({
  item_id: z.string().uuid(),
  question: z.string(),
  status: z.enum(ITEM_STATUSES),
});
export type FaqAuditMessageItem = z.infer<typeof FaqAuditMessageItemSchema>;

/**
 * A message of the conversation with the auditor, as an answer shows it: of
 * a person (`user`) or of the auditor (`assistant`). `request_id` is the
 * request of the turn, which the message of the person and the answer to it
 * share. `state` is where that request stands for a message of a person,
 * and always `done` for an answer; `error_code` says why it failed. `author`
 * is who wrote a message of a person, null for an answer. `items` are the
 * items the person named, or the ones the answer cites. `finding` is the
 * finding an answer points at, as the list of findings shows one, with its
 * state now. `text` is the organization's content.
 */
export const FaqAuditMessageSchema = z.strictObject({
  id: z.string().uuid(),
  role: z.enum(AUDIT_MESSAGE_ROLES),
  text: z.string(),
  created_at: isoDate,
  request_id: z.string().uuid(),
  state: z.enum(AI_STATES),
  /** Why the request of the turn failed; null unless `state` is `failed`. */
  error_code: z.enum(AI_ERRORS).nullable(),
  /** Until when the answer to a message of a person is awaited; null on an answer. */
  deadline_at: isoDate.nullable(),
  author: z
    .strictObject({ type: FaqAuthorTypeSchema, id: z.string().uuid().nullable() })
    .nullable(),
  items: z.array(FaqAuditMessageItemSchema),
  /** Null for a message of a person, and for an answer that points at no finding. */
  finding: FaqAuditFindingSchema.nullable(),
});
export type FaqAuditMessage = z.infer<typeof FaqAuditMessageSchema>;

export const FaqAuditMessagePageSchema = z.strictObject({
  data: z.array(FaqAuditMessageSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqAuditMessagePage = z.infer<typeof FaqAuditMessagePageSchema>;

/**
 * The auditor, in the summary: how many findings are open and how many of
 * them are contradictions; the newest report that was done, as the list of
 * reports shows one; and the report on its way.
 */
export const FaqAuditSummarySchema = z.strictObject({
  open_findings: z.number().int(),
  open_contradictions: z.number().int(),
  last_run: FaqAuditRunSchema.nullable(),
  queued_run_id: z.string().uuid().nullable(),
});
export type FaqAuditSummary = z.infer<typeof FaqAuditSummarySchema>;

export const FaqSummarySchema = z.strictObject({
  draft: z.number().int(),
  in_review: z.number().int(),
  published: z.number().int(),
  archived: z.number().int(),
  with_pending_change: z.number().int(),
  pending_in_review: z.number().int(),
  index_pending: z.number().int(),
  index_failed: z.number().int(),
  unanswered_waiting: z.number().int(),
  /** Candidate questions that came from use: never published, not archived. */
  usage_candidates: z.number().int(),
  /**
   * Items whose published version was validated with nothing to point out,
   * and that are in no open finding of type `contradiction`.
   */
  validated: z.number().int(),
  evaluation: FaqEvaluationSummarySchema,
  audit: FaqAuditSummarySchema,
});
export type FaqSummary = z.infer<typeof FaqSummarySchema>;

/**
 * What the summary is built from: the counts of the items, the evaluation's,
 * and what the auditor's tables say.
 */
export interface FaqSummaryView extends FaqSummaryCounts {
  evaluation: FaqEvaluationSummary;
  audit: FaqAuditSummaryRow;
}

/** What a resync of the whole organization did. */
export const FaqResyncAllResultSchema = z.strictObject({
  requested: z.number().int().min(0),
  reconciled: z.boolean(),
});
export type FaqResyncAllResult = z.infer<typeof FaqResyncAllResultSchema>;

/** One active starter set as an organization sees it: no items. */
export const FaqStarterSetEntrySchema = z.strictObject({
  id: z.string().uuid(),
  name: z.string(),
  niche: z.string(),
  language: z.string(),
  description: z.string(),
  item_count: z.number().int().min(0),
  /** The set's niche is the organization's, trimmed and ignoring case. */
  suggested: z.boolean(),
});
export type FaqStarterSetEntry = z.infer<typeof FaqStarterSetEntrySchema>;

/** The active starter sets, the suggested first, then by name. */
export const FaqStarterSetListSchema = z.strictObject({
  sets: z.array(FaqStarterSetEntrySchema),
});
export type FaqStarterSetList = z.infer<typeof FaqStarterSetListSchema>;

/** What applying a starter set did, item by item in position order. */
export const FaqStarterSetApplyResultSchema = z.strictObject({
  created: z.number().int().min(0),
  skipped: z.number().int().min(0),
  lines: z.array(
    z.strictObject({
      position: z.number().int().min(1),
      outcome: z.enum(["created", "skipped_duplicate"]),
      item_id: z.string().uuid().nullable(),
    }),
  ),
});
export type FaqStarterSetApplyResult = z.infer<typeof FaqStarterSetApplyResultSchema>;

/** One criterion of the "FAQ ready" reading. */
export const FaqReadinessCriterionSchema = z.strictObject({
  key: z.enum(READINESS_KEYS),
  passed: z.boolean(),
  /** Null only for the pass rate with nothing measured. */
  value: z.number().int().min(0).nullable(),
  required: z.number().int().min(0),
});
export type FaqReadinessCriterionShown = z.infer<typeof FaqReadinessCriterionSchema>;

/** Whether the FAQ is ready: every criterion passes. The six criteria, in their order. */
export const FaqReadinessSchema = z.strictObject({
  ready: z.boolean(),
  criteria: z.array(FaqReadinessCriterionSchema),
});
export type FaqReadinessShown = z.infer<typeof FaqReadinessSchema>;

/** What a request consumed of the model; the cost is an estimate, in millionths of a dollar. */
export const FaqAiUsageSchema = z.strictObject({
  input_tokens: z.number().int(),
  output_tokens: z.number().int(),
  cost_usd_micros: z.number().int().nullable(),
  model: z.string(),
});
export type FaqAiUsage = z.infer<typeof FaqAiUsageSchema>;

/** What a request for a suggested answer produced. */
export const FaqAiSuggestAnswerResultSchema = z.strictObject({
  suggestion: z.string(),
  missing: z.array(z.string()),
  used_item_ids: z.array(z.string().uuid()),
  compared: z.number().int(),
});
export type FaqAiSuggestAnswerResult = z.infer<typeof FaqAiSuggestAnswerResultSchema>;

/** What a validation produced. */
export const FaqAiValidateResultSchema = z.strictObject({
  verdict: z.enum(VALIDATION_STATES),
  compared: z.number().int(),
  findings: z.array(FaqValidationFindingSchema),
});
export type FaqAiValidateResult = z.infer<typeof FaqAiValidateResultSchema>;

/**
 * What a generation of test questions produced, as counts: how many
 * questions the result brought (`written`), how many of them entered the
 * organization's set (`inserted`) and how many did not (`skipped`: the text
 * already existed, the item is no longer the organization's, or the set was
 * full), and how many the harness itself left out (`dropped`). Never a text.
 */
export const FaqAiGenerateQuestionsResultSchema = z.strictObject({
  written: z.number().int(),
  inserted: z.number().int(),
  skipped: z.number().int(),
  dropped: z.number().int(),
});
export type FaqAiGenerateQuestionsResult = z.infer<typeof FaqAiGenerateQuestionsResultSchema>;

/**
 * A request that calls a language model, as an answer shows it: where it
 * stands, what it is about, and, once it ended, what it produced or why it
 * failed. Never who asked, and never the text the request was about.
 */
export const FaqAiRequestSchema = z.strictObject({
  id: z.string().uuid(),
  kind: z.enum(AI_KINDS),
  state: z.enum(AI_STATES),
  item_id: z.string().uuid().nullable(),
  version_id: z.string().uuid().nullable(),
  /** The result of the kind; null unless `state` is `done`. */
  result: z
    .union([
      FaqAiSuggestAnswerResultSchema,
      FaqAiValidateResultSchema,
      FaqAiGenerateQuestionsResultSchema,
    ])
    .nullable(),
  /** Null unless `state` is `failed`. */
  error_code: z.enum(AI_ERRORS).nullable(),
  /** Null when no model was called, or not yet. */
  usage: FaqAiUsageSchema.nullable(),
  created_at: isoDate,
  deadline_at: isoDate,
  finished_at: isoDate.nullable(),
});
export type FaqAiRequest = z.infer<typeof FaqAiRequestSchema>;

/** The last result of a test question: whether it passed, what the AI did, when, and in which round. */
export const FaqEvaluationLastResultSchema = z.strictObject({
  passed: z.boolean(),
  outcome: z.enum(EVALUATION_OUTCOMES),
  evaluated_at: isoDate,
  run_id: z.string().uuid(),
});
export type FaqEvaluationLastResult = z.infer<typeof FaqEvaluationLastResultSchema>;

/**
 * A test question of the evaluation, as an answer shows it. `item_question`
 * is the question of the item it refers to, as it is now, for display.
 * `expects_now` is what a round over what is published would expect of it
 * today (`questionExpects`): it is computed, never stored.
 */
export const FaqEvaluationQuestionSchema = z.strictObject({
  id: z.string().uuid(),
  text: z.string(),
  expectation: z.enum(EVALUATION_EXPECTATIONS),
  item_id: z.string().uuid().nullable(),
  item_question: z.string().nullable(),
  expected_text: z.string().nullable(),
  origin: z.enum(EVALUATION_ORIGINS),
  active: z.boolean(),
  expects_now: z.enum(EVALUATION_EXPECTS),
  /** Null when the question was never measured. */
  last_result: FaqEvaluationLastResultSchema.nullable(),
  created_at: isoDate,
  updated_at: isoDate,
});
export type FaqEvaluationQuestion = z.infer<typeof FaqEvaluationQuestionSchema>;

export const FaqEvaluationQuestionPageSchema = z.strictObject({
  data: z.array(FaqEvaluationQuestionSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqEvaluationQuestionPage = z.infer<typeof FaqEvaluationQuestionPageSchema>;

/**
 * An evaluation round, as an answer shows it. `state`, `error`,
 * `requested_by`, `usage`, `deadline_at` and `finished_at` are of the
 * request the round is. `content_current`: nothing the organization has
 * published changed since the round was asked for. The totals and the names
 * of the profile and the models are null until the result is applied. Never
 * a text: the answers and the judge's sentences are in the round's results.
 */
export const FaqEvaluationRunSchema = z.strictObject({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  mode: z.enum(EVALUATION_MODES),
  trigger: z.enum(EVALUATION_TRIGGERS),
  state: z.enum(AI_STATES),
  /** Why the round failed; null unless `state` is `failed`. */
  error_code: z.enum(AI_ERRORS).nullable(),
  requested_by: z.strictObject({ type: FaqAuthorTypeSchema, id: z.string().uuid().nullable() }),
  content_version: z.number().int(),
  content_current: z.boolean(),
  question_count: z.number().int(),
  evaluated_count: z.number().int().nullable(),
  passed_before: z.number().int().nullable(),
  measured_before: z.number().int().nullable(),
  passed_after: z.number().int().nullable(),
  measured_after: z.number().int().nullable(),
  worsened_count: z.number().int().nullable(),
  profile: z.string().nullable(),
  answer_model: z.string().nullable(),
  judge_model: z.string().nullable(),
  /** Null when no model was called, or not yet. */
  usage: FaqAiUsageSchema.nullable(),
  created_at: isoDate,
  deadline_at: isoDate,
  finished_at: isoDate.nullable(),
});
export type FaqEvaluationRun = z.infer<typeof FaqEvaluationRunSchema>;

export const FaqEvaluationRunPageSchema = z.strictObject({
  data: z.array(FaqEvaluationRunSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type FaqEvaluationRunPage = z.infer<typeof FaqEvaluationRunPageSchema>;

/**
 * What a round measured of one question: the question as it is now, what the
 * round expected of it, whether it passed before the round, and what the
 * result said. `answer` is what the AI answered and `reason` the sentence of
 * the judge: the organization's content.
 */
export const FaqEvaluationResultSchema = z.strictObject({
  question_id: z.string().uuid(),
  question: z.strictObject({
    text: z.string(),
    expectation: z.enum(EVALUATION_EXPECTATIONS),
    item_id: z.string().uuid().nullable(),
    active: z.boolean(),
  }),
  expect: z.enum(EVALUATION_EXPECTS),
  passed_before: z.boolean().nullable(),
  evaluated: z.boolean(),
  outcome: z.enum(EVALUATION_OUTCOMES).nullable(),
  handoff_cause: z.enum(EVALUATION_HANDOFF_CAUSES).nullable(),
  passed: z.boolean().nullable(),
  judged: z.boolean(),
  reason: z.string().nullable(),
  answer: z.string().nullable(),
  retrieved_item_ids: z.array(z.string().uuid()),
  reference_retrieved: z.boolean().nullable(),
  best_score: z.number().nullable(),
});
export type FaqEvaluationResult = z.infer<typeof FaqEvaluationResultSchema>;

/** One round with its results: empty until the round is `done`. */
export const FaqEvaluationRunDetailSchema = z.strictObject({
  run: FaqEvaluationRunSchema,
  results: z.array(FaqEvaluationResultSchema),
});
export type FaqEvaluationRunDetail = z.infer<typeof FaqEvaluationRunDetailSchema>;

export const FaqImportResultSchema = z.strictObject({
  created: z.number().int().min(0),
  skipped: z.number().int().min(0),
  rejected: z.number().int().min(0),
  lines: z.array(
    z.strictObject({
      line: z.number().int().min(1),
      outcome: z.enum(["created", "skipped_duplicate", "rejected"]),
      item_id: z.string().uuid().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type FaqImportResult = z.infer<typeof FaqImportResultSchema>;

/**
 * What a publication asks to be confirmed: the details of
 * `FAQ_EVALUATION_CONFIRMATION_REQUIRED`, and what a bulk publish says of an
 * item it refused with that code. `state`: the round of the change is still
 * on its way (`running`), ended with no result (`failed`), shows a question
 * that got worse (`worse`), or never ran (`missing`). Ids and counts: never
 * a text.
 */
export const FaqEvaluationConfirmationSchema = z.strictObject({
  state: z.enum(PUBLISH_GATE_STATES),
  /** The round of the change; null when it has none. */
  run_id: z.string().uuid().nullable(),
  /** The questions that passed before the round and fail in it; 0 unless `worse`. */
  worsened_count: z.number().int(),
  /** Those questions, at most fifty; empty unless `worse`. */
  question_ids: z.array(z.string().uuid()),
});
export type FaqEvaluationConfirmation = z.infer<typeof FaqEvaluationConfirmationSchema>;

export const FaqBulkResultSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      item_id: z.string().uuid(),
      ok: z.boolean(),
      error_code: z.string().nullable(),
      revision: z.number().int().nullable(),
      /** Null but for an item refused with `FAQ_EVALUATION_CONFIRMATION_REQUIRED`. */
      evaluation: FaqEvaluationConfirmationSchema.nullable(),
    }),
  ),
});
export type FaqBulkResult = z.infer<typeof FaqBulkResultSchema>;

/**
 * A date as an ISO string, from a `Date` or the driver's text. Anything that
 * is not a date is left as it is, for the parse to refuse.
 */
function iso(value: Date | string | null): unknown {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`faq: unexpected ${what} shape`);
  return result.data;
}

/** What the rules need to know about an item, from its read. */
export function faqItemStateOf(view: FaqItemView): FaqItemState {
  const pending = view.pending;
  return {
    itemId: view.item.id,
    archived: view.item.archived_at !== null,
    published: view.published ? { id: view.published.id } : null,
    pending:
      pending && (pending.state === "draft" || pending.state === "in_review")
        ? { id: pending.id, state: pending.state, answer: pending.answer }
        : null,
    latest: { id: view.latest.id },
    revision: view.item.revision,
  };
}

/** A stored json value as an object, or an empty one for the parse to refuse. */
function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The declared keys of each finding; anything that is not a list is left for the parse to refuse. */
function findingsOf(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    const finding = objectOf(entry);
    return {
      type: finding["type"],
      item_id: finding["item_id"],
      explanation: finding["explanation"],
    };
  });
}

/** What a version shows of its last validation; null when it was never validated. */
function validationOf(row: FaqVersionRow): unknown {
  if (row.validation_state === null) return null;
  const stored = objectOf(row.validation_json);
  return {
    state: row.validation_state,
    compared: stored["compared"],
    findings: findingsOf(stored["findings"]),
    validated_at: iso(row.validated_at),
  };
}

/** What a version shows of its evaluation, with only its declared keys; null when there is none. */
function versionEvaluationOf(row: FaqVersionView): unknown {
  const shown = versionEvaluation({ skip: row.evaluation_skip, round: row.evaluation_run });
  if (shown === null) return null;
  return {
    state: shown.state,
    skip: shown.skip,
    run_id: shown.run_id,
    error_code: shown.error_code,
    evaluated_count: shown.evaluated_count,
    passed_before: shown.passed_before,
    measured_before: shown.measured_before,
    passed_after: shown.passed_after,
    measured_after: shown.measured_after,
    worsened_count: shown.worsened_count,
  };
}

export function toFaqVersion(row: FaqVersionView): FaqVersion {
  return parseOrFault(
    FaqVersionSchema,
    {
      id: row.id,
      number: row.number,
      state: row.state,
      question: row.question,
      answer: row.answer,
      category: row.category,
      keywords: row.keywords,
      sensitive: row.sensitive,
      created_by: { type: row.created_by_type, id: row.created_by_id },
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      submitted_at: iso(row.submitted_at),
      published_at: iso(row.published_at),
      validation: validationOf(row),
      evaluation: versionEvaluationOf(row),
      audit_finding_id: row.audit_finding_id,
      // The status of each item is the one the list of items shows for it now.
      merge_archive: row.merge_archive.map((item) => ({
        item_id: item.item_id,
        question: item.question,
        status: itemStatus({
          archived: item.archived,
          published: item.published_version_id === null ? null : { id: item.published_version_id },
          pending: item.pending_state === null ? null : { state: item.pending_state },
        }).status,
      })),
    },
    "version",
  );
}

/** The result of a done request, by kind: the declared keys of what was stored. */
function aiResultOf(row: FaqAiRequestRow): unknown {
  if (row.state !== "done") return null;
  const stored = objectOf(row.result_json);
  switch (row.kind) {
    case "suggest_answer":
      return parseOrFault(
        FaqAiSuggestAnswerResultSchema,
        {
          suggestion: stored["suggestion"],
          missing: stored["missing"],
          used_item_ids: stored["used_item_ids"],
          compared: stored["compared"],
        },
        "suggestion",
      );
    case "validate":
      return parseOrFault(
        FaqAiValidateResultSchema,
        {
          verdict: stored["verdict"],
          compared: stored["compared"],
          findings: findingsOf(stored["findings"]),
        },
        "validation",
      );
    case "generate_questions":
      return parseOrFault(
        FaqAiGenerateQuestionsResultSchema,
        {
          written: stored["written"],
          inserted: stored["inserted"],
          skipped: stored["skipped"],
          dropped: stored["dropped"],
        },
        "generation",
      );
    default:
      // A kind no answer shows as a request: a triage, which the system
      // opens, an evaluation round, which is read as a round, a report of
      // the auditor, which is read as a report, and a message to the
      // auditor, which is read in the conversation.
      throw errors.internal("faq: unexpected ai request shape");
  }
}

export function toFaqAiRequest(row: FaqAiRequestRow): FaqAiRequest {
  return parseOrFault(
    FaqAiRequestSchema,
    {
      id: row.id,
      kind: row.kind,
      state: row.state,
      item_id: row.item_id,
      version_id: row.version_id,
      result: aiResultOf(row),
      error_code: row.state === "failed" ? row.error_code : null,
      // The four come together: a result with usage names its model.
      usage:
        row.model === null
          ? null
          : {
              input_tokens: row.input_tokens,
              output_tokens: row.output_tokens,
              cost_usd_micros: row.cost_usd_micros,
              model: row.model,
            },
      created_at: iso(row.created_at),
      deadline_at: iso(row.deadline_at),
      finished_at: iso(row.finished_at),
    },
    "ai request",
  );
}

/** The confidence an answer shows, with only its three declared keys. */
function confidenceOf(confidence: FaqItemConfidence | null): unknown {
  return confidence === null
    ? null
    : { passed: confidence.passed, measured: confidence.measured, rate: confidence.rate };
}

export function toFaqItem(view: FaqItemView): FaqItem {
  const state = faqItemStateOf(view);
  const { status, has_pending_change, pending_state } = itemStatus(state);
  return parseOrFault(
    FaqItemSchema,
    {
      id: view.item.id,
      organization_id: view.item.organization_id,
      source: view.item.source,
      status,
      has_pending_change,
      pending_state,
      head_version_id: headVersionId(state),
      revision: view.item.revision,
      published: view.published ? toFaqVersion(view.published) : null,
      pending: view.pending ? toFaqVersion(view.pending) : null,
      index: {
        state: view.item.index_state,
        indexed_version_id: view.item.indexed_version_id,
        indexed_at: iso(view.item.indexed_at),
        error: view.item.index_error,
      },
      asked_count: view.item.asked_count,
      last_asked_at: iso(view.item.last_asked_at),
      confidence: confidenceOf(
        itemConfidence({
          archived: state.archived,
          published: state.published !== null,
          measured: view.evaluation.measured,
          passed: view.evaluation.passed,
        }),
      ),
      open_findings: view.open_findings,
      archived_at: iso(view.item.archived_at),
      created_at: iso(view.item.created_at),
      updated_at: iso(view.item.updated_at),
    },
    "item",
  );
}

export function toFaqItemSummary(row: FaqItemSummaryRow): FaqItemSummary {
  return parseOrFault(
    FaqItemSummarySchema,
    {
      id: row.id,
      status: row.status,
      has_pending_change: row.has_pending_change,
      pending_state: row.pending_state,
      source: row.source,
      head_version_id: row.head_version_id,
      revision: row.revision,
      updated_at: iso(row.updated_at),
      question: row.question,
      category: row.category,
      sensitive: row.sensitive,
      index_state: row.index_state,
      asked_count: row.asked_count,
      last_asked_at: iso(row.last_asked_at),
      // A line shows `published` only for an item that is not archived and has a published version.
      confidence: confidenceOf(
        itemConfidence({
          archived: row.status === "archived",
          published: row.status === "published",
          measured: row.evaluation.measured,
          passed: row.evaluation.passed,
        }),
      ),
      open_findings: row.open_findings,
    },
    "item summary",
  );
}

export function toFaqItemPage(
  rows: readonly FaqItemSummaryRow[],
  page: number,
  perPage: number,
  total: number,
): FaqItemPage {
  return parseOrFault(
    FaqItemPageSchema,
    paginated(rows.map(toFaqItemSummary), page, perPage, total),
    "item page",
  );
}

export function toFaqVersionList(rows: readonly FaqVersionView[]): FaqVersionList {
  return { versions: rows.map(toFaqVersion) };
}

export function toFaqCategories(categories: readonly string[]): FaqCategories {
  return parseOrFault(FaqCategoriesSchema, { categories: [...categories] }, "categories");
}

export function toFaqImportResult(result: {
  created: number;
  skipped: number;
  rejected: number;
  lines: readonly FaqImportLine[];
}): FaqImportResult {
  return parseOrFault(
    FaqImportResultSchema,
    {
      created: result.created,
      skipped: result.skipped,
      rejected: result.rejected,
      lines: result.lines.map((l) => ({
        line: l.line,
        outcome: l.outcome,
        item_id: l.item_id,
        error: l.error,
      })),
    },
    "import result",
  );
}

/**
 * What a refused publication asks to be confirmed, from the details of its
 * refusal (`FAQ_EVALUATION_CONFIRMATION_REQUIRED`), with only its declared
 * keys. Details of another shape are a server fault.
 */
export function toFaqPublishRefusal(details: unknown): FaqPublishRefusal {
  const said = objectOf(details);
  return parseOrFault(
    FaqEvaluationConfirmationSchema,
    {
      state: said["state"],
      run_id: said["run_id"],
      worsened_count: said["worsened_count"],
      question_ids: said["question_ids"],
    },
    "publication refusal",
  );
}

export function toFaqBulkResult(result: {
  results: ReadonlyArray<{
    item_id: string;
    ok: boolean;
    error_code: string | null;
    revision: number | null;
    evaluation: FaqPublishRefusal | null;
  }>;
}): FaqBulkResult {
  return parseOrFault(
    FaqBulkResultSchema,
    {
      results: result.results.map((r) => ({
        item_id: r.item_id,
        ok: r.ok,
        error_code: r.error_code,
        revision: r.revision,
        evaluation: r.evaluation === null ? null : toFaqPublishRefusal(r.evaluation),
      })),
    },
    "bulk result",
  );
}

/** The last full round as the summary shows it, with only its declared keys; null when there is none. */
function lastFullRunOf(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const run = objectOf(value);
  return {
    id: run["id"],
    completed_at: iso(run["completed_at"] as Date | string | null),
    passed: run["passed"],
    measured: run["measured"],
  };
}

/** A report as an answer shows it: the declared keys of the report and of its request. */
function auditRunOf(row: FaqAuditRunRow): unknown {
  return {
    id: row.id,
    state: row.state,
    error_code: row.state === "failed" ? row.error_code : null,
    requested_at: iso(row.created_at),
    deadline_at: iso(row.deadline_at),
    finished_at: iso(row.finished_at),
    requested_by: { type: row.requested_by_type, id: row.requested_by_id },
    published_count: row.published_count,
    in_review_count: row.in_review_count,
    in_review_left_out: row.in_review_left_out,
    audited: row.audited,
    skipped: row.skipped,
    groups: row.groups,
    groups_left_out: row.groups_left_out,
    findings_left_out: row.findings_left_out,
    findings_new: row.findings_new,
    findings_known: row.findings_known,
    findings_stale: row.findings_stale,
  };
}

export function toFaqAuditRun(row: FaqAuditRunRow): FaqAuditRun {
  return parseOrFault(FaqAuditRunSchema, auditRunOf(row), "audit run");
}

export function toFaqAuditRunPage(
  rows: readonly FaqAuditRunRow[],
  page: number,
  perPage: number,
  total: number,
): FaqAuditRunPage {
  return parseOrFault(
    FaqAuditRunPageSchema,
    paginated(rows.map(auditRunOf), page, perPage, total),
    "audit run page",
  );
}

/**
 * A finding as an answer shows it. The status of each of its items is the
 * one the list of items shows for it now (`itemStatus`).
 */
function auditFindingOf(view: FaqAuditFindingView): unknown {
  return {
    id: view.id,
    origin: view.origin,
    run_id: view.run_id,
    type: view.type,
    severity: view.severity,
    state: view.state,
    explanation: view.explanation,
    items: view.items.map((item) => ({
      item_id: item.item_id,
      version_id: item.version_id,
      question: item.question,
      status: itemStatus({
        archived: item.archived,
        published: item.published_version_id === null ? null : { id: item.published_version_id },
        pending: item.pending_state === null ? null : { state: item.pending_state },
      }).status,
    })),
    fix:
      view.fix === null
        ? null
        : {
            kind: view.fix.kind,
            item_id: view.fix.item_id,
            archive_item_ids: [...view.fix.archive_item_ids],
            question: view.fix.question,
            answer: view.fix.answer,
          },
    created_at: iso(view.created_at),
    state_changed_at: iso(view.state_changed_at),
    // Who and when come together: nobody changed the state of an open finding.
    state_changed_by:
      view.state_changed_by_type === null
        ? null
        : { type: view.state_changed_by_type, id: view.state_changed_by_id },
    applied_version_id: view.applied_version_id,
  };
}

export function toFaqAuditFinding(view: FaqAuditFindingView): FaqAuditFinding {
  return parseOrFault(FaqAuditFindingSchema, auditFindingOf(view), "audit finding");
}

/** What applying the fix of a finding answers: the finding and the item, each as its own route shows it. */
export function toFaqAuditFindingAction(done: {
  finding: FaqAuditFindingView;
  item: FaqItemView;
}): FaqAuditFindingAction {
  return parseOrFault(
    FaqAuditFindingActionSchema,
    { finding: auditFindingOf(done.finding), item: toFaqItem(done.item) },
    "audit finding action",
  );
}

export function toFaqAuditFindingPage(
  rows: readonly FaqAuditFindingView[],
  page: number,
  perPage: number,
  total: number,
): FaqAuditFindingPage {
  return parseOrFault(
    FaqAuditFindingPageSchema,
    paginated(rows.map(auditFindingOf), page, perPage, total),
    "audit finding page",
  );
}

/**
 * A message of the conversation as an answer shows it. An answer exists only
 * once its request was done, so its state is `done` whatever is read. The
 * status of each of its items is the one the list of items shows for it now
 * (`itemStatus`).
 */
function auditMessageOf(view: FaqAuditMessageView): unknown {
  const ofPerson = view.role === "user";
  return {
    id: view.id,
    role: view.role,
    text: view.text,
    created_at: iso(view.created_at),
    request_id: view.request_id,
    state: ofPerson ? view.request_state : "done",
    error_code: ofPerson && view.request_state === "failed" ? view.request_error_code : null,
    // Until when to wait for the answer: only a message of a person waits for one.
    deadline_at: ofPerson ? iso(view.request_deadline_at) : null,
    // Who and what come together: only a message of a person has an author.
    author:
      !ofPerson || view.author_type === null
        ? null
        : { type: view.author_type, id: view.author_id },
    items: view.items.map((item) => ({
      item_id: item.item_id,
      question: item.question,
      status: itemStatus({
        archived: item.archived,
        published: item.published_version_id === null ? null : { id: item.published_version_id },
        pending: item.pending_state === null ? null : { state: item.pending_state },
      }).status,
    })),
    finding: ofPerson || view.finding === null ? null : auditFindingOf(view.finding),
  };
}

export function toFaqAuditMessage(view: FaqAuditMessageView): FaqAuditMessage {
  return parseOrFault(FaqAuditMessageSchema, auditMessageOf(view), "audit message");
}

export function toFaqAuditMessagePage(
  rows: readonly FaqAuditMessageView[],
  page: number,
  perPage: number,
  total: number,
): FaqAuditMessagePage {
  return parseOrFault(
    FaqAuditMessagePageSchema,
    paginated(rows.map(auditMessageOf), page, perPage, total),
    "audit message page",
  );
}

export function toFaqSummary(counts: FaqSummaryView): FaqSummary {
  const evaluation = objectOf(counts.evaluation);
  return parseOrFault(
    FaqSummarySchema,
    {
      draft: counts.draft,
      in_review: counts.in_review,
      published: counts.published,
      archived: counts.archived,
      with_pending_change: counts.with_pending_change,
      pending_in_review: counts.pending_in_review,
      index_pending: counts.index_pending,
      index_failed: counts.index_failed,
      unanswered_waiting: counts.unanswered_waiting,
      usage_candidates: counts.usage_candidates,
      validated: counts.validated,
      evaluation: {
        active_questions: evaluation["active_questions"],
        min_questions: evaluation["min_questions"],
        max_questions: evaluation["max_questions"],
        measured: evaluation["measured"],
        passed: evaluation["passed"],
        results_current: evaluation["results_current"],
        results_run_id: evaluation["results_run_id"],
        last_full_run: lastFullRunOf(evaluation["last_full_run"]),
        queued_full_run_id: evaluation["queued_full_run_id"],
        queued_generation_id: evaluation["queued_generation_id"],
      },
      audit: {
        open_findings: counts.audit.open_findings,
        open_contradictions: counts.audit.open_contradictions,
        last_run: counts.audit.last_run === null ? null : auditRunOf(counts.audit.last_run),
        queued_run_id: counts.audit.queued_run_id,
      },
    },
    "summary",
  );
}

/**
 * The item a test question refers to, in the state that is published: what a
 * round over what is published evaluates. Null when the question refers to
 * no item.
 */
export function faqEvaluatedItemOf(row: FaqEvaluationQuestionRow): FaqEvaluatedItem | null {
  return row.item === null ? null : { archived: row.item.archived, version: row.item.published };
}

export function toFaqEvaluationQuestion(row: FaqEvaluationQuestionRow): FaqEvaluationQuestion {
  return parseOrFault(
    FaqEvaluationQuestionSchema,
    {
      id: row.id,
      text: row.text,
      expectation: row.expectation,
      item_id: row.item_id,
      item_question: row.item === null ? null : row.item.question,
      expected_text: row.expected_text,
      origin: row.origin,
      active: row.active,
      expects_now: questionExpects(row, faqEvaluatedItemOf(row)).expect,
      // Whether it passed and when it was measured come together.
      last_result:
        row.last_passed === null
          ? null
          : {
              passed: row.last_passed,
              outcome: row.last_outcome,
              evaluated_at: iso(row.last_evaluated_at),
              run_id: row.last_run_id,
            },
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    },
    "evaluation question",
  );
}

export function toFaqEvaluationQuestionPage(
  rows: readonly FaqEvaluationQuestionRow[],
  page: number,
  perPage: number,
  total: number,
): FaqEvaluationQuestionPage {
  return parseOrFault(
    FaqEvaluationQuestionPageSchema,
    paginated(rows.map(toFaqEvaluationQuestion), page, perPage, total),
    "evaluation question page",
  );
}

/** A round as an answer shows it: the declared keys of the round and of its request. */
function evaluationRunOf(row: FaqEvaluationRunRow): unknown {
  return {
    id: row.id,
    organization_id: row.organization_id,
    mode: row.mode,
    trigger: row.trigger,
    state: row.state,
    error_code: row.state === "failed" ? row.error_code : null,
    requested_by: { type: row.requested_by_type, id: row.requested_by_id },
    content_version: row.content_version,
    content_current: row.content_version === row.current_content_version,
    question_count: row.question_count,
    evaluated_count: row.evaluated_count,
    passed_before: row.passed_before,
    measured_before: row.measured_before,
    passed_after: row.passed_after,
    measured_after: row.measured_after,
    worsened_count: row.worsened_count,
    profile: row.profile,
    answer_model: row.answer_model,
    judge_model: row.judge_model,
    // The four come together: a result with usage names its model.
    usage:
      row.model === null
        ? null
        : {
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            cost_usd_micros: row.cost_usd_micros,
            model: row.model,
          },
    created_at: iso(row.created_at),
    deadline_at: iso(row.deadline_at),
    finished_at: iso(row.finished_at),
  };
}

export function toFaqEvaluationRun(row: FaqEvaluationRunRow): FaqEvaluationRun {
  return parseOrFault(FaqEvaluationRunSchema, evaluationRunOf(row), "evaluation run");
}

export function toFaqEvaluationRunPage(
  rows: readonly FaqEvaluationRunRow[],
  page: number,
  perPage: number,
  total: number,
): FaqEvaluationRunPage {
  return parseOrFault(
    FaqEvaluationRunPageSchema,
    paginated(rows.map(evaluationRunOf), page, perPage, total),
    "evaluation run page",
  );
}

/**
 * What a round measured of one question. A row the result did not fill reads
 * as not evaluated and not judged.
 */
function evaluationResultOf(row: FaqEvaluationResultRow): unknown {
  return {
    question_id: row.question_id,
    question: {
      text: row.question.text,
      expectation: row.question.expectation,
      item_id: row.question.item_id,
      active: row.question.active,
    },
    expect: row.expect,
    passed_before: row.passed_before,
    evaluated: row.evaluated ?? false,
    outcome: row.outcome,
    handoff_cause: row.handoff_cause,
    passed: row.passed,
    judged: row.judged ?? false,
    reason: row.reason,
    answer: row.answer,
    retrieved_item_ids: [...row.retrieved_item_ids],
    reference_retrieved: row.reference_retrieved,
    best_score: row.best_score,
  };
}

export function toFaqEvaluationRunDetail(detail: {
  run: FaqEvaluationRunRow;
  results: readonly FaqEvaluationResultRow[];
}): FaqEvaluationRunDetail {
  return parseOrFault(
    FaqEvaluationRunDetailSchema,
    { run: evaluationRunOf(detail.run), results: detail.results.map(evaluationResultOf) },
    "evaluation run detail",
  );
}

export function toFaqResyncAllResult(result: {
  requested: number;
  reconciled: boolean;
}): FaqResyncAllResult {
  return parseOrFault(
    FaqResyncAllResultSchema,
    { requested: result.requested, reconciled: result.reconciled },
    "resync result",
  );
}

export function toFaqStarterSetList(sets: readonly FaqStarterSetEntryView[]): FaqStarterSetList {
  return parseOrFault(
    FaqStarterSetListSchema,
    {
      sets: sets.map((set) => ({
        id: set.id,
        name: set.name,
        niche: set.niche,
        language: set.language,
        description: set.description,
        item_count: set.item_count,
        suggested: set.suggested,
      })),
    },
    "starter set list",
  );
}

export function toFaqStarterSetApplyResult(
  result: FaqStarterSetApplyOutcome,
): FaqStarterSetApplyResult {
  return parseOrFault(
    FaqStarterSetApplyResultSchema,
    {
      created: result.created,
      skipped: result.skipped,
      lines: result.lines.map((l) => ({
        position: l.position,
        outcome: l.outcome,
        item_id: l.item_id,
      })),
    },
    "starter set apply result",
  );
}

export function toFaqReadiness(reading: FaqReadiness): FaqReadinessShown {
  return parseOrFault(
    FaqReadinessSchema,
    {
      ready: reading.ready,
      criteria: reading.criteria.map((c) => ({
        key: c.key,
        passed: c.passed,
        value: c.value,
        required: c.required,
      })),
    },
    "readiness",
  );
}
