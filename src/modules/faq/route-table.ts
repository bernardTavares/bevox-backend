/**
 * Every FAQ route, once. The table is mounted twice: for the organization
 * (`routes.ts`, `/api/v1/organizations/:organization_id/faq`) and for the
 * staff (`staff.routes.ts`, `/api/v1/staff/organizations/:organization_id/faq`).
 * Each mount adds its own guards and builds the caller; the routes here are
 * the same on both sides.
 *
 * | Method and path                          | `FAQ_MINIMUM` of  | Answer                  |
 * |------------------------------------------|-------------------|-------------------------|
 * | GET   /items                             | read              | 200 page of summaries   |
 * | POST  /items                             | create            | 201 the item (`form`)   |
 * | GET   /items/:item_id                    | read              | 200 the item            |
 * | PATCH /items/:item_id                    | save              | 200 the item            |
 * | POST  /items/:item_id/submit             | submit            | 200 the item            |
 * | POST  /items/:item_id/return-to-draft    | return_to_draft   | 200 the item            |
 * | POST  /items/:item_id/discard-change     | discard_change    | 200 the item            |
 * | POST  /items/:item_id/publish            | publish           | 200 the item            |
 * | POST  /items/:item_id/archive            | archive           | 200 the item            |
 * | POST  /items/:item_id/unarchive          | unarchive         | 200 the item            |
 * | POST  /items/:item_id/resync             | resync            | 200 the item            |
 * | GET   /items/:item_id/versions           | read              | 200 the versions        |
 * | POST  /items/import                      | import            | 200 the import's result |
 * | POST  /items/bulk                        | (see below)       | 200 each item's result  |
 * | GET   /categories                        | read              | 200 the categories      |
 * | GET   /summary                           | read              | 200 the counts          |
 * | POST  /ai/suggest-answer                 | suggest_answer    | 202 the request         |
 * | POST  /items/:item_id/validate           | validate          | 202 the request         |
 * | GET   /ai/requests/:request_id           | read              | 200 the request         |
 * | GET   /evaluation/questions              | read              | 200 page of questions   |
 * | POST  /evaluation/questions              | manage_evaluation | 201 the question        |
 * | PATCH /evaluation/questions/:question_id | manage_evaluation | 200 the question        |
 * | POST  /evaluation/questions/generate     | manage_evaluation | 202 the request         |
 * | GET   /evaluation/runs                   | read              | 200 page of rounds      |
 * | POST  /evaluation/runs                   | manage_evaluation | 202 the round           |
 * | GET   /evaluation/runs/:run_id           | read              | 200 the round, results  |
 * | GET   /audit/runs                        | read              | 200 page of reports     |
 * | POST  /audit/runs                        | manage_audit      | 202 the report          |
 * | GET   /audit/findings                    | read              | 200 page of findings    |
 * | POST  /audit/findings/:finding_id/ignore | manage_audit      | 200 the finding         |
 * | POST  /audit/findings/:finding_id/apply  | manage_audit      | 200 the finding, item   |
 * | POST  /audit/findings/:finding_id/merge  | manage_audit      | 200 the finding, item   |
 * | GET   /audit/messages                    | manage_audit      | 200 page of messages    |
 * | POST  /audit/messages                    | manage_audit      | 202 the message         |
 * | GET   /starter-sets                      | manage_starter    | 200 the active sets     |
 * | POST  /starter-sets/:set_id/apply        | manage_starter    | 200 each item's outcome |
 * | GET   /readiness                         | read              | 200 the six criteria    |
 *
 * `GET /items` takes the filters and the order of the page (`sort`: `updated`
 * or `asked`) from the query. The candidate questions that came from use are
 * the items of `source=usage`; `sort=asked` puts the most asked first.
 * `confidence_below` keeps the items whose confidence is below a percentage.
 *
 * Every minimum comes from `FAQ_MINIMUM` (`policy.ts`). The bulk route takes
 * the lowest minimum of the actions it may apply; the service then checks the
 * action's own (`publish` and `archive` need admin). Only the import has its
 * own body limit (`FAQ_IMPORT_BODY_LIMIT`).
 *
 * A publication, of one item and in bulk, takes `confirm_evaluation` next to
 * the revision: the explicit confirmation a publication needs when the
 * evaluation of the change asks for one (`evaluation-review.ts`). Without
 * it such a publication is refused with 409
 * `FAQ_EVALUATION_CONFIRMATION_REQUIRED`; in bulk the refusal is the item's
 * result, which then says what to confirm. The other transitions keep the
 * body of a transition: there the field is an unknown one.
 *
 * The two requests that call a language model while a person edits
 * (`ai-requests.ts`) answer 202: the request is on its way, and whoever asked
 * reads it at `/ai/requests/:request_id` until it is `done` or `failed`. They
 * are writes (the organization mount asks them for an `Idempotency-Key` like
 * any other), but they change nothing of the organization's content, so they
 * are the only writes that ask a staff member for no reason
 * (`staffReason: false`): the request row records the staff account that
 * asked.
 *
 * The test questions of the evaluation (`evaluation-questions.ts`): the list
 * takes its filters from the query; a question added here is of origin
 * `manual`; a question has no revision, so its `PATCH` carries no
 * `base_revision`. `generate` asks the AI to write test
 * questions and answers 202 with the request, read as the other two; it adds
 * content to the organization, so a staff member gives a reason for it as for
 * any other write.
 *
 * The rounds of the evaluation (`evaluation-runs.ts`): `POST /evaluation/runs`
 * asks for a full round and answers 202 with the round, read at
 * `/evaluation/runs/:run_id` until it is `done` or `failed` (never at
 * `/ai/requests`: a round is not read as a request). It writes none of the
 * organization's content, so a staff member gives no reason for it
 * (`staffReason: false`), as for the two requests of a person who edits. The
 * read of one round answers the same 404 for a round that is not the
 * organization's and for an id that is no UUID: its `run_id` is handed to the
 * service as it came.
 *
 * The auditor (`audit-runs.ts`): `POST /audit/runs` asks for a report and
 * answers 202 with the report, which is read in the list of the reports
 * until it is `done` or `failed` (never at `/ai/requests`: a report is not
 * read as a request). As a round, it writes none of the organization's
 * content, so a staff member gives no reason for it (`staffReason: false`).
 * The list of findings takes its filters from the query. Setting a finding
 * aside (`ignore`) has no field of its own and no `base_revision`: a finding
 * has no revision. It changes what the organization keeps, so a staff member
 * gives a reason for it as for any other write.
 *
 * The fix of a finding (`audit-actions.ts`): `apply` takes the rewrite a
 * finding proposes and `merge` the merge, and each creates a pending change
 * of an item that is already in review; nothing is published by either. As
 * `ignore`, they have no field of their own and no `base_revision`, and a
 * staff member gives a reason: they write the organization's content. Both
 * answer the finding, as the list shows one, and the item the change is of,
 * as the item route shows it.
 *
 * The conversation with the auditor (`audit-chat.ts`): `POST /audit/messages`
 * sends one message of a person and answers 202 with it, `queued`; the answer
 * of the auditor comes later, as the next message of the conversation, which
 * `GET /audit/messages` lists, the newest first (never at `/ai/requests`: a
 * message is not read as a request). Sending writes none of the items, and
 * the message row records who wrote it, so a staff member gives no reason
 * for it (`staffReason: false`). Both routes ask for the minimum of whoever
 * manages the auditor, the read included: the conversation holds what those
 * people wrote. It is the one read of the table that asks for more than the
 * role that reads the FAQ, and each mount honours that in its own guard.
 *
 * The starter sets (`starter-sets-organization.ts`): the platform's lists of
 * ready questions, kept by the staff. `GET /starter-sets` lists the active
 * ones, the ones of the organization's niche first, with no page: the list
 * is small. `POST /starter-sets/:set_id/apply` copies one into the FAQ as
 * drafts; it writes the organization's content, so a staff member gives a
 * reason for it, and its body has no field of its own. Both ask for whoever
 * decides what the FAQ starts from; the list holds nothing of the
 * organization, so on the staff side it is read as any other read
 * (`staffObserverReads`).
 *
 * `GET /readiness` reads whether the FAQ is ready, six criteria from counts
 * (`readiness-policy.ts`): a read of whoever reads the FAQ.
 *
 * `FAQ_STAFF_ROUTES` holds what only the staff mount has, in the same form:
 *
 * | Method and path                       | Answer                              |
 * |---------------------------------------|-------------------------------------|
 * | POST  /resync-all                     | 200 `{ requested, reconciled }`     |
 *
 * Each `handle` parses the params, the query and the body with the schemas
 * of `schemas.ts` (a bad one throws the Zod error, which the error handler
 * answers with 400 `INVALID_INPUT` before the service runs), calls the
 * service and builds the answer with the `to*` builder. No rule lives here.
 */
import { z } from "zod";

import { paginationSchema } from "@/modules/staff-ops/schemas.js";

import {
  getAiRequest,
  requestAuditMessage,
  requestAuditRun,
  requestEvaluationRun,
  requestQuestionGeneration,
  requestSuggestion,
  requestValidation,
} from "./ai-requests.js";
import { applyAuditFinding, mergeAuditFinding } from "./audit-actions.js";
import { listAuditMessages } from "./audit-chat.js";
import { ignoreAuditFinding, listAuditFindings, listAuditRuns } from "./audit-runs.js";
import { bulkTransition } from "./bulk.js";
import {
  createEvaluationQuestion,
  listEvaluationQuestions,
  updateEvaluationQuestion,
} from "./evaluation-questions.js";
import { getEvaluationRun, listEvaluationRuns } from "./evaluation-runs.js";
import { importItems } from "./import.js";
import { resyncAll, resyncItem } from "./index-sync.js";
import { FAQ_MINIMUM, type FaqAction, type FaqCaller } from "./policy.js";
import {
  FAQ_BULK_ACTIONS,
  faqAiSuggestAnswerSchema,
  faqAiValidateSchema,
  faqAuditFindingApplySchema,
  faqAuditFindingIgnoreSchema,
  faqAuditFindingListQuerySchema,
  faqAuditFindingMergeSchema,
  faqAuditMessageSchema,
  faqAuditRunRequestSchema,
  faqBaseRevisionSchema,
  faqBulkSchema,
  faqEvaluationGenerateSchema,
  faqEvaluationQuestionCreateSchema,
  faqEvaluationQuestionListQuerySchema,
  faqEvaluationQuestionPatchSchema,
  faqEvaluationRunListQuerySchema,
  faqEvaluationRunQuerySchema,
  faqEvaluationRunRequestSchema,
  faqImportSchema,
  faqItemCreateSchema,
  faqItemPatchSchema,
  faqListQuerySchema,
  faqPublishSchema,
  faqResyncSchema,
  faqStarterSetApplySchema,
  toFaqAiRequest,
  toFaqAuditFinding,
  toFaqAuditFindingAction,
  toFaqAuditFindingPage,
  toFaqAuditMessage,
  toFaqAuditMessagePage,
  toFaqAuditRun,
  toFaqAuditRunPage,
  toFaqBulkResult,
  toFaqCategories,
  toFaqEvaluationQuestion,
  toFaqEvaluationQuestionPage,
  toFaqEvaluationRun,
  toFaqEvaluationRunDetail,
  toFaqEvaluationRunPage,
  toFaqImportResult,
  toFaqItem,
  toFaqItemPage,
  toFaqReadiness,
  toFaqResyncAllResult,
  toFaqStarterSetApplyResult,
  toFaqStarterSetList,
  toFaqSummary,
  toFaqVersionList,
} from "./schemas.js";
import {
  createItem,
  getItem,
  listCategories,
  listItems,
  listVersions,
  readiness,
  saveItem,
  summarize,
  transitionItem,
} from "./service.js";
import { applyStarterSet, listStarterSetsForOrganization } from "./starter-sets-organization.js";

export interface FaqRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: FaqCaller;
}

export interface FaqRoute {
  method: "GET" | "POST" | "PATCH";
  /** After `/faq`, with Fastify params: `/items/:item_id/publish`. */
  path: string;
  minimum: "operator" | "admin";
  write: boolean;
  /**
   * For the staff mount. A staff write carries a `reason` next to the route's
   * own fields, recorded with the change; `false` says this write asks for
   * none. A reason sent to such a route is an unknown field of its body.
   * Absent on a read, and on every write that does ask for one.
   */
  staffReason?: false;
  /**
   * For the staff mount, on a read whose minimum is `admin`: the staff role
   * that only reads may read it too, because it holds nothing of the
   * organization (the list of starter sets). Absent everywhere else.
   */
  staffObserverReads?: true;
  /** Only where the default body limit is too small. */
  bodyLimit?: number;
  handle(ctx: FaqRouteContext): Promise<{ status: 200 | 201 | 202; body: unknown }>;
}

/** The module a login and a partner's person must have been given to reach these routes. */
export const FAQ_MODULE = "faq";

/** The import's body limit: 4 MiB (the server's default is 1 MiB). */
export const FAQ_IMPORT_BODY_LIMIT = 4 * 1024 * 1024;

type Transition = Exclude<FaqAction, "save">;

const itemParamsSchema = z.object({ item_id: z.string().uuid() });
const requestParamsSchema = z.object({ request_id: z.string().uuid() });
const questionParamsSchema = z.object({ question_id: z.string().uuid() });
const findingParamsSchema = z.object({ finding_id: z.string().uuid() });
const setParamsSchema = z.object({ set_id: z.string().uuid() });

function itemIdOf(params: Record<string, string>): string {
  return itemParamsSchema.parse(params).item_id;
}

function requestIdOf(params: Record<string, string>): string {
  return requestParamsSchema.parse(params).request_id;
}

function questionIdOf(params: Record<string, string>): string {
  return questionParamsSchema.parse(params).question_id;
}

function findingIdOf(params: Record<string, string>): string {
  return findingParamsSchema.parse(params).finding_id;
}

function setIdOf(params: Record<string, string>): string {
  return setParamsSchema.parse(params).set_id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

/** Taken, not done yet: the answer of a request that calls a model. */
function accepted(body: unknown): { status: 202; body: unknown } {
  return { status: 202, body };
}

/** The lowest minimum among the bulk actions: what the bulk route asks before the service. */
const BULK_MINIMUM: "operator" | "admin" = FAQ_BULK_ACTIONS.some(
  (action) => FAQ_MINIMUM[action] === "operator",
)
  ? "operator"
  : "admin";

function transitionRoute(segment: string, action: Transition): FaqRoute {
  return {
    method: "POST",
    path: `/items/:item_id/${segment}`,
    minimum: FAQ_MINIMUM[action],
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      const { base_revision } = faqBaseRevisionSchema.parse(body);
      const view = await transitionItem(organizationId, itemId, action, base_revision, caller);
      return ok(toFaqItem(view));
    },
  };
}

export const FAQ_ROUTES: readonly FaqRoute[] = Object.freeze([
  {
    method: "GET",
    path: "/items",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const filters = faqListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listItems(organizationId, filters, page, perPage, caller);
      return ok(toFaqItemPage(rows, page, perPage, total));
    },
  },
  {
    method: "POST",
    path: "/items",
    minimum: FAQ_MINIMUM.create,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = faqItemCreateSchema.parse(body);
      const view = await createItem(organizationId, input, "form", caller);
      return { status: 201, body: toFaqItem(view) };
    },
  },
  {
    method: "GET",
    path: "/items/:item_id",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toFaqItem(await getItem(organizationId, itemIdOf(params), caller)));
    },
  },
  {
    method: "PATCH",
    path: "/items/:item_id",
    minimum: FAQ_MINIMUM.save,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      const { base_revision, ...patch } = faqItemPatchSchema.parse(body);
      const view = await saveItem(organizationId, itemId, base_revision, patch, caller);
      return ok(toFaqItem(view));
    },
  },
  transitionRoute("submit", "submit"),
  transitionRoute("return-to-draft", "return_to_draft"),
  transitionRoute("discard-change", "discard_change"),
  {
    // A transition with a body of its own: the revision, and the confirmation
    // a publication needs when the evaluation of the change asks for one.
    method: "POST",
    path: "/items/:item_id/publish",
    minimum: FAQ_MINIMUM.publish,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      const { base_revision, confirm_evaluation } = faqPublishSchema.parse(body);
      const view = await transitionItem(organizationId, itemId, "publish", base_revision, caller, {
        confirmEvaluation: confirm_evaluation === true,
      });
      return ok(toFaqItem(view));
    },
  },
  transitionRoute("archive", "archive"),
  transitionRoute("unarchive", "unarchive"),
  {
    // Sends the item to the search copy again. Not a write to the item: no
    // `base_revision`, and the body has no field (it may be absent).
    method: "POST",
    path: "/items/:item_id/resync",
    minimum: FAQ_MINIMUM.resync,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      faqResyncSchema.parse(body ?? {});
      return ok(toFaqItem(await resyncItem(organizationId, itemId, caller)));
    },
  },
  {
    method: "GET",
    path: "/items/:item_id/versions",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      return ok(toFaqVersionList(await listVersions(organizationId, itemIdOf(params), caller)));
    },
  },
  {
    method: "POST",
    path: "/items/import",
    minimum: FAQ_MINIMUM.import,
    write: true,
    bodyLimit: FAQ_IMPORT_BODY_LIMIT,
    async handle({ organizationId, body, caller }) {
      const input = faqImportSchema.parse(body);
      return ok(toFaqImportResult(await importItems(organizationId, input, caller)));
    },
  },
  {
    method: "POST",
    path: "/items/bulk",
    minimum: BULK_MINIMUM,
    write: true,
    async handle({ organizationId, body, caller }) {
      const { action, items, confirm_evaluation } = faqBulkSchema.parse(body);
      const done = await bulkTransition(organizationId, action, items, caller, {
        ...(confirm_evaluation === undefined ? {} : { confirmEvaluation: confirm_evaluation }),
      });
      return ok(toFaqBulkResult(done));
    },
  },
  {
    method: "GET",
    path: "/categories",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toFaqCategories(await listCategories(organizationId, caller)));
    },
  },
  {
    method: "GET",
    path: "/summary",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toFaqSummary(await summarize(organizationId, caller)));
    },
  },
  {
    // Asks the AI for an answer to a question. The answer comes later, on the request.
    method: "POST",
    path: "/ai/suggest-answer",
    minimum: FAQ_MINIMUM.suggest_answer,
    write: true,
    staffReason: false,
    async handle({ organizationId, body, caller }) {
      const input = faqAiSuggestAnswerSchema.parse(body);
      return accepted(toFaqAiRequest(await requestSuggestion(organizationId, input, caller)));
    },
  },
  {
    // Asks the AI to compare what is being edited with the published items.
    // Not a write to the item: no `base_revision`, and the body has no field
    // (it may be absent).
    method: "POST",
    path: "/items/:item_id/validate",
    minimum: FAQ_MINIMUM.validate,
    write: true,
    staffReason: false,
    async handle({ organizationId, params, body, caller }) {
      const itemId = itemIdOf(params);
      faqAiValidateSchema.parse(body ?? {});
      return accepted(toFaqAiRequest(await requestValidation(organizationId, itemId, caller)));
    },
  },
  {
    method: "GET",
    path: "/ai/requests/:request_id",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const requestId = requestIdOf(params);
      return ok(toFaqAiRequest(await getAiRequest(organizationId, requestId, caller)));
    },
  },
  {
    // The test questions of the evaluation, the newest first.
    method: "GET",
    path: "/evaluation/questions",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const filters = faqEvaluationQuestionListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listEvaluationQuestions(
        organizationId,
        filters,
        page,
        perPage,
        caller,
      );
      return ok(toFaqEvaluationQuestionPage(rows, page, perPage, total));
    },
  },
  {
    method: "POST",
    path: "/evaluation/questions",
    minimum: FAQ_MINIMUM.manage_evaluation,
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = faqEvaluationQuestionCreateSchema.parse(body);
      const question = await createEvaluationQuestion(organizationId, input, caller);
      return { status: 201, body: toFaqEvaluationQuestion(question) };
    },
  },
  {
    // A question has no revision: no `base_revision`.
    method: "PATCH",
    path: "/evaluation/questions/:question_id",
    minimum: FAQ_MINIMUM.manage_evaluation,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const questionId = questionIdOf(params);
      const patch = faqEvaluationQuestionPatchSchema.parse(body);
      const question = await updateEvaluationQuestion(organizationId, questionId, patch, caller);
      return ok(toFaqEvaluationQuestion(question));
    },
  },
  {
    // Asks the AI to write test questions. The questions come later, into the
    // organization's set; the request says how many. The body has no field
    // (it may be absent).
    method: "POST",
    path: "/evaluation/questions/generate",
    minimum: FAQ_MINIMUM.manage_evaluation,
    write: true,
    async handle({ organizationId, body, caller }) {
      faqEvaluationGenerateSchema.parse(body ?? {});
      return accepted(toFaqAiRequest(await requestQuestionGeneration(organizationId, caller)));
    },
  },
  {
    // The rounds of the evaluation, the newest first.
    method: "GET",
    path: "/evaluation/runs",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const filters = faqEvaluationRunListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listEvaluationRuns(
        organizationId,
        filters,
        page,
        perPage,
        caller,
      );
      return ok(toFaqEvaluationRunPage(rows, page, perPage, total));
    },
  },
  {
    // Asks for a full round: every question in use, against what is
    // published. The result comes later, on the round. The body has no field
    // (it may be absent), and a staff member gives no reason: the round
    // writes none of the organization's content.
    method: "POST",
    path: "/evaluation/runs",
    minimum: FAQ_MINIMUM.manage_evaluation,
    write: true,
    staffReason: false,
    async handle({ organizationId, body, caller }) {
      faqEvaluationRunRequestSchema.parse(body ?? {});
      return accepted(toFaqEvaluationRun(await requestEvaluationRun(organizationId, caller)));
    },
  },
  {
    // One round with its results. The id is handed over as it came: one that
    // is no UUID names no round, and answers as a round that does not exist.
    method: "GET",
    path: "/evaluation/runs/:run_id",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, query, caller }) {
      const filters = faqEvaluationRunQuerySchema.parse(query ?? {});
      const detail = await getEvaluationRun(
        organizationId,
        params["run_id"] ?? "",
        filters,
        caller,
      );
      return ok(toFaqEvaluationRunDetail(detail));
    },
  },
  {
    // The reports of the auditor, the newest first.
    method: "GET",
    path: "/audit/runs",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listAuditRuns(organizationId, page, perPage, caller);
      return ok(toFaqAuditRunPage(rows, page, perPage, total));
    },
  },
  {
    // Asks for a report of the auditor: the published items and the ones in
    // review are compared, and what is found between them comes later, as
    // findings. The body has no field (it may be absent), and a staff member
    // gives no reason: asking writes none of the organization's content.
    method: "POST",
    path: "/audit/runs",
    minimum: FAQ_MINIMUM.manage_audit,
    write: true,
    staffReason: false,
    async handle({ organizationId, body, caller }) {
      faqAuditRunRequestSchema.parse(body ?? {});
      return accepted(toFaqAuditRun(await requestAuditRun(organizationId, caller)));
    },
  },
  {
    // The findings of the auditor, the most severe first, then the newest.
    method: "GET",
    path: "/audit/findings",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const filters = faqAuditFindingListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listAuditFindings(
        organizationId,
        filters,
        page,
        perPage,
        caller,
      );
      return ok(toFaqAuditFindingPage(rows, page, perPage, total));
    },
  },
  {
    // Sets an open finding aside. A finding has no revision: no
    // `base_revision`, and the body has no field (it may be absent).
    method: "POST",
    path: "/audit/findings/:finding_id/ignore",
    minimum: FAQ_MINIMUM.manage_audit,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const findingId = findingIdOf(params);
      faqAuditFindingIgnoreSchema.parse(body ?? {});
      return ok(toFaqAuditFinding(await ignoreAuditFinding(organizationId, findingId, caller)));
    },
  },
  {
    // Applies the rewrite a finding proposes: a pending change of its item,
    // already in review. No `base_revision`, and the body has no field (it
    // may be absent): the text is the finding's own.
    method: "POST",
    path: "/audit/findings/:finding_id/apply",
    minimum: FAQ_MINIMUM.manage_audit,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const findingId = findingIdOf(params);
      faqAuditFindingApplySchema.parse(body ?? {});
      const done = await applyAuditFinding(organizationId, findingId, caller);
      return ok(toFaqAuditFindingAction(done));
    },
  },
  {
    // Takes the merge a finding proposes: a pending change of the item that
    // stays, already in review, which archives the other items when it is
    // published. The same body as an apply.
    method: "POST",
    path: "/audit/findings/:finding_id/merge",
    minimum: FAQ_MINIMUM.manage_audit,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const findingId = findingIdOf(params);
      faqAuditFindingMergeSchema.parse(body ?? {});
      const done = await mergeAuditFinding(organizationId, findingId, caller);
      return ok(toFaqAuditFindingAction(done));
    },
  },
  {
    // The conversation with the auditor, the newest message first. A read of
    // whoever manages the auditor, not of whoever reads the FAQ.
    method: "GET",
    path: "/audit/messages",
    minimum: FAQ_MINIMUM.manage_audit,
    write: false,
    async handle({ organizationId, query, caller }) {
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listAuditMessages(organizationId, page, perPage, caller);
      return ok(toFaqAuditMessagePage(rows, page, perPage, total));
    },
  },
  {
    // Sends one message to the auditor. The answer comes later, as the next
    // message of the conversation. A staff member gives no reason: the
    // message records who wrote it, and writes none of the items.
    method: "POST",
    path: "/audit/messages",
    minimum: FAQ_MINIMUM.manage_audit,
    write: true,
    staffReason: false,
    async handle({ organizationId, body, caller }) {
      const input = faqAuditMessageSchema.parse(body);
      return accepted(toFaqAuditMessage(await requestAuditMessage(organizationId, input, caller)));
    },
  },
  {
    // The active starter sets, the ones of the organization's niche first.
    // No page: the platform keeps few sets. The staff role that only reads
    // reads it too: it holds nothing of the organization.
    method: "GET",
    path: "/starter-sets",
    minimum: FAQ_MINIMUM.manage_starter,
    write: false,
    staffObserverReads: true,
    async handle({ organizationId, caller }) {
      return ok(toFaqStarterSetList(await listStarterSetsForOrganization(organizationId, caller)));
    },
  },
  {
    // Copies a starter set into the FAQ as drafts. The body has no field (it
    // may be absent); a staff member gives a reason, as for any write of
    // the organization's content.
    method: "POST",
    path: "/starter-sets/:set_id/apply",
    minimum: FAQ_MINIMUM.manage_starter,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const setId = setIdOf(params);
      faqStarterSetApplySchema.parse(body ?? {});
      return ok(toFaqStarterSetApplyResult(await applyStarterSet(organizationId, setId, caller)));
    },
  },
  {
    // Whether the FAQ is ready: six criteria, read from counts. Writes nothing.
    method: "GET",
    path: "/readiness",
    minimum: FAQ_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return ok(toFaqReadiness(await readiness(organizationId, caller)));
    },
  },
] satisfies FaqRoute[]);

/**
 * The routes only the staff mount has. The organization mount never reads
 * this list.
 */
export const FAQ_STAFF_ROUTES: readonly FaqRoute[] = Object.freeze([
  {
    // Sends the whole organization to the search copy again.
    method: "POST",
    path: "/resync-all",
    minimum: FAQ_MINIMUM.resync,
    write: true,
    async handle({ organizationId, body, caller }) {
      faqResyncSchema.parse(body ?? {});
      return ok(toFaqResyncAllResult(await resyncAll(organizationId, caller)));
    },
  },
] satisfies FaqRoute[]);
