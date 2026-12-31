/**
 * Contract test of the FAQ routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`FAQ_ROUTES`) is declared under both
 *    prefixes, the organization's and the staff's, with its method;
 *  - every route only the staff has (`FAQ_STAFF_ROUTES`) is declared under
 *    the staff prefix, with the same rules, and not under the organization's;
 *  - every success answer points at a `Faq*` component, and no FAQ path
 *    answers a free object;
 *  - the organization routes list the login, the embed access token and the
 *    partner key, and their writes carry the `Idempotency-Key` parameter;
 *  - the staff routes list the staff token only, and no `Idempotency-Key`;
 *  - the two requests that call a language model answer 202, take no reason
 *    from the staff (the same body component on both sides) and declare
 *    their refusals: the limit with `Retry-After`, turned off, the queue down;
 *  - what came from use: the list takes `sort` on both sides, an item and a
 *    line of the list show how much they were asked, the summary counts the
 *    candidates and the validated items, and a request never shows a triage;
 *  - the test questions of the evaluation: the four routes on both sides,
 *    the filters of the list, the two refusals of a question and the two of a
 *    generation, the staff forms with their reason, and what the summary and
 *    a request say of them;
 *  - the rounds of the evaluation: the three routes on both sides, asking for
 *    one with no reason from the staff and its refusals, the filter of the
 *    list, what the read of one takes, a round and its results, the
 *    confidence of an item with its filter, and what the summary says of the
 *    rounds;
 *  - the evaluation of a change: the body of a publication and of a bulk
 *    action with `confirm_evaluation`, on both sides, the refusal that asks
 *    for it, what a bulk publish says of an item it refused, and what a
 *    version shows of its evaluation;
 *  - the auditor: the four routes on both sides, asking for a report with no
 *    reason from the staff and its refusals, the filters of the list of
 *    findings, setting a finding aside with the staff's reason and its
 *    refusal, a report, a finding with its items and its fix, and what the
 *    summary, an item and a line of the list say of the findings;
 *  - the fix of a finding: the two routes on both sides, their bodies with
 *    the staff's reason, their answer, their refusals in their order, what a
 *    version shows of the finding it came from and of the items it archives,
 *    and what a publication, a return to draft and a discarded change say of
 *    a merge;
 *  - the conversation with the auditor: the two routes on both sides, both
 *    for whoever manages the auditor (on the staff side, the two roles that
 *    write), a message sent with no reason from the staff and its refusals,
 *    a message with its state, its author, its items and its finding, and
 *    the page;
 *  - the starter sets and the readiness reading: the three routes on both
 *    sides, applying a set with no field from the organization and the
 *    reason from the staff, an entry of the list, and the six criteria;
 *  - compile time: the zod wire formats of src/modules/faq/schemas.ts and the
 *    contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type {
  AiAuditFinding,
  AiEvaluateResultEntry,
  AiSuggestAnswerResult,
  AiValidateResult,
  KnowledgeIndexErrorCode,
  KnowledgeResultErrorCode,
  KnowledgeUsage,
} from "@/integration/knowledge-messages.schema.js";
import {
  FAQ_AUDIT_FIX_ACTIONS,
  type FaqAuditFindingOrigin,
  type FaqAuditFindingState,
  type FaqAuditFindingType,
  type FaqAuditFixKind,
  type FaqAuditMessageRole,
  type FaqAuditSeverity,
} from "@/modules/faq/audit-policy.js";
import type {
  FaqEvaluationExpect,
  FaqEvaluationExpectation,
  FaqEvaluationHandoffCause,
  FaqEvaluationMode,
  FaqEvaluationOrigin,
  FaqEvaluationOutcome,
  FaqEvaluationResultFilter,
  FaqEvaluationSkip,
  FaqEvaluationTrigger,
  FaqItemConfidence,
  FaqPublishGateState,
  FaqPublishRefusal,
  FaqVersionEvaluation,
  FaqVersionEvaluationState,
} from "@/modules/faq/evaluation-policy.js";
import type { FaqGenerationApplied } from "@/modules/faq/evaluation-questions.js";
import type {
  FaqAiAskedKind,
  FaqAiErrorCode,
  FaqAiState,
  FaqAuthorType,
  FaqIndexError,
  FaqIndexState,
  FaqListSort,
  FaqValidationState,
} from "@/modules/faq/policy.js";
import {
  FAQ_READINESS_KEYS,
  type FaqReadiness,
  type FaqReadinessKey,
} from "@/modules/faq/readiness-policy.js";
import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import type {
  FaqAiGenerateQuestionsResultSchema,
  faqAiSuggestAnswerSchema,
  faqAiValidateSchema,
  FaqAiRequestSchema,
  FaqAiSuggestAnswerResultSchema,
  FaqAiUsageSchema,
  FaqAiValidateResultSchema,
  FaqAuditFindingActionSchema,
  faqAuditFindingApplySchema,
  FaqAuditFindingFixSchema,
  faqAuditFindingIgnoreSchema,
  FaqAuditFindingItemSchema,
  faqAuditFindingListQuerySchema,
  faqAuditFindingMergeSchema,
  FaqAuditFindingPageSchema,
  FaqAuditFindingSchema,
  FaqAuditMessageItemSchema,
  FaqAuditMessagePageSchema,
  faqAuditMessageSchema,
  FaqAuditMessageSchema,
  FaqAuditRunPageSchema,
  faqAuditRunRequestSchema,
  FaqAuditRunSchema,
  FaqAuditSummarySchema,
  FaqBulkResultSchema,
  faqBaseRevisionSchema,
  faqBulkSchema,
  FaqCategoriesSchema,
  FaqEvaluationConfirmationSchema,
  faqEvaluationGenerateSchema,
  FaqEvaluationLastFullRunSchema,
  FaqEvaluationLastResultSchema,
  faqEvaluationQuestionCreateSchema,
  faqEvaluationQuestionListQuerySchema,
  FaqEvaluationQuestionPageSchema,
  faqEvaluationQuestionPatchSchema,
  FaqEvaluationQuestionSchema,
  FaqEvaluationResultSchema,
  FaqEvaluationRunDetailSchema,
  faqEvaluationRunListQuerySchema,
  FaqEvaluationRunPageSchema,
  faqEvaluationRunQuerySchema,
  faqEvaluationRunRequestSchema,
  FaqEvaluationRunSchema,
  FaqEvaluationSummarySchema,
  faqImportSchema,
  FaqImportResultSchema,
  FaqItemConfidenceSchema,
  faqItemCreateSchema,
  FaqItemIndexSchema,
  FaqItemPageSchema,
  faqItemPatchSchema,
  FaqItemSchema,
  FaqItemSummarySchema,
  faqListQuerySchema,
  faqPublishSchema,
  FaqReadinessCriterionSchema,
  FaqReadinessSchema,
  FaqResyncAllResultSchema,
  faqResyncSchema,
  FaqStarterSetApplyResultSchema,
  faqStarterSetApplySchema,
  FaqStarterSetEntrySchema,
  FaqStarterSetListSchema,
  FaqSummarySchema,
  FaqValidationFindingSchema,
  FaqVersionEvaluationSchema,
  FaqVersionListSchema,
  FaqVersionMergeItemSchema,
  FaqVersionSchema,
  FaqVersionValidationSchema,
} from "@/modules/faq/schemas.js";
import { ERROR_CODES } from "@/shared/errors.js";
import type { staffReasonSchema } from "@/modules/organizations/staff.schemas.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const ORGANIZATION_PREFIX = "/api/v1/organizations/{organization_id}/faq";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/faq";

/** A table path as the contract writes it: `{item_id}`, not `:item_id`. */
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");

/** The text of one path item: from its line to the next path or top-level key. */
function pathBlock(path: string): string | null {
  const start = yamlLines.findIndex((line) => line === `  ${path}:`);
  if (start === -1) return null;
  let end = yamlLines.length;
  for (let i = start + 1; i < yamlLines.length; i++) {
    if (/^ {2}\/\S/.test(yamlLines[i]!) || /^\S/.test(yamlLines[i]!)) {
      end = i;
      break;
    }
  }
  return yamlLines.slice(start, end).join("\n");
}

/** The text of one operation of a path item, or null. */
function operationBlock(path: string, method: string): string | null {
  const block = pathBlock(path);
  if (block === null) return null;
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === `    ${method.toLowerCase()}:`);
  if (start === -1) return null;
  const end = lines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

/** The text of one answer of an operation, or null. */
function answerBlock(operation: string, status: string): string | null {
  const lines = operation.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`        "${status}":`));
  if (start === -1) return null;
  const end = lines.findIndex((line, i) => i > start && /^ {0,8}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

/** The two requests of a person who edits an item: taken now, answered later, with no reason from the staff. */
const AI_POSTS = ["/ai/suggest-answer", "/items/:item_id/validate"];
const isAiPost = (route: FaqRoute) => route.method === "POST" && AI_POSTS.includes(route.path);

/** The generation of test questions: taken now, answered later, with the staff's reason. */
const GENERATE = "/evaluation/questions/generate";
/** The rounds of the evaluation: asking for one is taken now and answered later, with no reason from the staff. */
const RUNS = "/evaluation/runs";
/** The reports of the auditor: asking for one is taken now and answered later, with no reason from the staff. */
const AUDIT_RUNS = "/audit/runs";
/** The conversation with the auditor: a message is taken now and answered later, with no reason from the staff. */
const AUDIT_MESSAGES = "/audit/messages";
/** The two creations: an item, and a test question. */
const CREATIONS = ["/items", "/evaluation/questions"];

/** The success status of a route: 201 for a creation, 202 for a request that calls a model, 200 otherwise. */
const successOf = (route: FaqRoute) => {
  if (route.method === "POST" && CREATIONS.includes(route.path)) return "201";
  if (route.method !== "POST") return "200";
  return isAiPost(route) || [GENERATE, RUNS, AUDIT_RUNS, AUDIT_MESSAGES].includes(route.path)
    ? "202"
    : "200";
};

/** Every route the staff has: the table, and what only the staff has. */
const STAFF_ROUTES: readonly FaqRoute[] = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES];

const sides = [
  { side: "organization", prefix: ORGANIZATION_PREFIX, routes: FAQ_ROUTES },
  { side: "staff", prefix: STAFF_PREFIX, routes: STAFF_ROUTES },
] as const;

describe("openapi contract — FAQ routes", () => {
  it("has the thirty-seven routes to check, and the one only the staff has", () => {
    expect(FAQ_ROUTES).toHaveLength(37);
    expect(FAQ_ROUTES.filter((r) => r.write)).toHaveLength(23);
    expect(FAQ_STAFF_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /resync-all"]);
    expect(FAQ_ROUTES.filter(isAiPost)).toHaveLength(2);
    // The six that answer 202: the two of a person who edits, the generation,
    // a round, a report, and a message to the auditor.
    expect(FAQ_ROUTES.filter((r) => successOf(r) === "202").map((r) => r.path)).toEqual([
      ...AI_POSTS,
      GENERATE,
      RUNS,
      AUDIT_RUNS,
      AUDIT_MESSAGES,
    ]);
    // The writes that ask a staff member for no reason: the two of a person
    // who edits, a round, a report of the auditor, and a message to it.
    expect(
      FAQ_ROUTES.filter((r) => r.staffReason === false).map((r) => `${r.method} ${r.path}`),
    ).toEqual([
      ...AI_POSTS.map((path) => `POST ${path}`),
      `POST ${RUNS}`,
      `POST ${AUDIT_RUNS}`,
      `POST ${AUDIT_MESSAGES}`,
    ]);
    expect(FAQ_ROUTES.filter((r) => successOf(r) === "201").map((r) => r.path)).toEqual(CREATIONS);
  });

  it("is contract 1.33.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.33\.0$/m);
  });

  it("declares nothing under the organization prefix that only the staff has", () => {
    for (const r of FAQ_STAFF_ROUTES) {
      const path = `${ORGANIZATION_PREFIX}${contractPath(r.path)}`;
      expect(pathBlock(path), path).toBeNull();
    }
  });

  it("declares no FAQ path that no route serves", () => {
    const served = new Set(
      sides.flatMap(({ prefix, routes }) => routes.map((r) => `${prefix}${contractPath(r.path)}`)),
    );
    const declared = yamlLines
      .filter((line) =>
        /^ {2}\/api\/v1\/(staff\/)?organizations\/\{organization_id\}\/faq\//.test(line),
      )
      .map((line) => line.trim().replace(/:$/, ""));
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((path) => !served.has(path))).toEqual([]);
  });

  for (const { side, prefix, routes } of sides) {
    it(`declares every route under the ${side} prefix, with its method`, () => {
      const missing = routes
        .filter((r) => operationBlock(`${prefix}${contractPath(r.path)}`, r.method) === null)
        .map((r) => `${r.method} ${prefix}${contractPath(r.path)}`);
      expect(missing).toEqual([]);
    });

    it(`answers every ${side} route with a Faq component, and only its success status`, () => {
      for (const r of routes) {
        const label = `${side} ${r.method} ${r.path}`;
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        const success = answerBlock(operation, successOf(r));
        expect(success, label).not.toBeNull();
        expect(success, label).toMatch(/\$ref: "#\/components\/schemas\/Faq[A-Za-z]+"/);
        for (const other of ["200", "201", "202"].filter((status) => status !== successOf(r))) {
          expect(answerBlock(operation, other), `${label} ${other}`).toBeNull();
        }
      }
    });

    it(`declares a request body on every ${side} write, and a Faq component for it`, () => {
      for (const r of routes) {
        const label = `${side} ${r.method} ${r.path}`;
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        if (r.write) {
          expect(operation, label).toMatch(/^ {6}requestBody:/m);
          const body = operation.slice(operation.indexOf("requestBody:"));
          const ref = /\$ref: "#\/components\/schemas\/(Faq[A-Za-z]+)"/.exec(body)?.[1];
          expect(ref, label).toBeDefined();
          // A staff body is the organization's plus the reason, a component of
          // its own; a write that asks for no reason has the organization's.
          if (side === "staff" && r.staffReason !== false) expect(ref, label).toMatch(/^FaqStaff/);
          else expect(ref, label).not.toMatch(/^FaqStaff/);
        } else {
          expect(operation, label).not.toMatch(/^ {6}requestBody:/m);
        }
      }
    });
  }

  it("answers no free object on any FAQ path", () => {
    const paths = new Set(
      sides.flatMap(({ prefix, routes }) => routes.map((r) => `${prefix}${contractPath(r.path)}`)),
    );
    for (const path of paths) {
      expect(pathBlock(path) ?? "", path).not.toContain("additionalProperties: true");
    }
  });

  it("lists the login, the embed access token and the partner key on organization routes", () => {
    for (const r of FAQ_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      const label = `${r.method} ${r.path}`;
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label).not.toContain("- staffBearer: []");
      expect(operation, label).toMatch(/^ {8}"429":/m);
    }
  });

  it("puts the Idempotency-Key parameter on organization writes, and only there", () => {
    for (const r of FAQ_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      const has = (operation ?? "").includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, `${r.method} ${r.path}`).toBe(r.write);
    }
  });

  it("lists only the staff token on staff routes, with no Idempotency-Key", () => {
    for (const r of STAFF_ROUTES) {
      const operation = operationBlock(`${STAFF_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      const label = `${r.method} ${r.path}`;
      expect(operation, label).toContain("- staffBearer: []");
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label} ${scheme}`).not.toContain(`- ${scheme}: []`);
      }
      expect(operation, label).not.toContain("IdempotencyKey");
      expect(operation, label).toMatch(/^ {8}"404":/m);
    }
  });

  it("names the minimum role in every organization route's description", () => {
    for (const r of FAQ_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      expect(operation, `${r.method} ${r.path}`).toContain(`\`${r.minimum}\``);
    }
  });

  it("says that a login needs the module too, after the role, in every organization route", () => {
    for (const r of FAQ_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      const text = (operation ?? "").replace(/\s+/g, " ");
      const label = `${r.method} ${r.path}`;
      expect(text, label).toContain("each only with the `faq` module in its effective access");
      expect(text, label).toContain("a login's role is checked first");
      // The 403 answer names what each refusal carries.
      expect(text, label).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      expect(text, label).toContain(
        "a Bevox login or a partner's person does not have the `faq` module (`details.module`)",
      );
    }
  });

  it("declares the FAQ formats as components", () => {
    for (const name of [
      "FaqVersion",
      "FaqItem",
      "FaqItemSummary",
      "FaqItemPage",
      "FaqVersionList",
      "FaqCategories",
      "FaqSummary",
      "FaqItemCreate",
      "FaqItemPatch",
      "FaqBaseRevision",
      "FaqImportRequest",
      "FaqImportResult",
      "FaqBulkRequest",
      "FaqBulkResult",
      "FaqStaffItemCreate",
      "FaqStaffItemPatch",
      "FaqStaffBaseRevision",
      "FaqStaffImportRequest",
      "FaqStaffBulkRequest",
      "FaqItemIndex",
      "FaqResyncRequest",
      "FaqResyncAllResult",
      "FaqStaffResyncRequest",
      "FaqVersionValidation",
      "FaqValidationFinding",
      "FaqAiSuggestAnswerRequest",
      "FaqAiValidateRequest",
      "FaqAiRequest",
      "FaqAiSuggestAnswerResult",
      "FaqAiValidateResult",
      "FaqAiUsage",
      "FaqAiGenerateQuestionsResult",
      "FaqEvaluationSummary",
      "FaqEvaluationQuestion",
      "FaqEvaluationLastResult",
      "FaqEvaluationQuestionPage",
      "FaqEvaluationQuestionCreate",
      "FaqEvaluationQuestionPatch",
      "FaqEvaluationGenerateRequest",
      "FaqStaffEvaluationQuestionCreate",
      "FaqStaffEvaluationQuestionPatch",
      "FaqStaffEvaluationGenerateRequest",
      "FaqItemConfidence",
      "FaqEvaluationLastFullRun",
      "FaqEvaluationRunRequest",
      "FaqEvaluationRun",
      "FaqEvaluationRunPage",
      "FaqEvaluationResult",
      "FaqEvaluationRunDetail",
      "FaqPublishRequest",
      "FaqStaffPublishRequest",
      "FaqVersionEvaluation",
      "FaqEvaluationConfirmation",
      "FaqAuditSummary",
      "FaqAuditRunRequest",
      "FaqAuditRun",
      "FaqAuditRunPage",
      "FaqAuditFinding",
      "FaqAuditFindingItem",
      "FaqAuditFindingFix",
      "FaqAuditFindingPage",
      "FaqAuditFindingIgnoreRequest",
      "FaqStaffAuditFindingIgnoreRequest",
      "FaqVersionMergeItem",
      "FaqAuditFindingApplyRequest",
      "FaqAuditFindingMergeRequest",
      "FaqAuditFindingAction",
      "FaqStaffAuditFindingApplyRequest",
      "FaqStaffAuditFindingMergeRequest",
      "FaqAuditMessageRequest",
      "FaqAuditMessage",
      "FaqAuditMessageItem",
      "FaqAuditMessagePage",
      "FaqStarterSetEntry",
      "FaqStarterSetList",
      "FaqStarterSetApplyRequest",
      "FaqStaffStarterSetApplyRequest",
      "FaqStarterSetApplyLine",
      "FaqStarterSetApplyResult",
      "FaqReadinessCriterion",
      "FaqReadiness",
    ]) {
      expect(yaml, name).toMatch(new RegExp(`^ {4}${name}:\\s*$`, "m"));
    }
  });

  it("declares the refusals of a resync: nothing to send, or the synchronization off", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/items/{item_id}/resync`, "POST") ?? "";
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_INVALID_STATE");
      expect(conflict, prefix).toContain("nothing_to_send");
      expect(conflict, prefix).toContain("index_disabled");
      // Not a write to the item: no revision to conflict with.
      expect(conflict, prefix).not.toContain("FAQ_VERSION_CONFLICT");
    }
    const all = operationBlock(`${STAFF_PREFIX}/resync-all`, "POST") ?? "";
    expect(answerBlock(all, "409") ?? "").toContain("index_disabled");
    expect(answerBlock(all, "502") ?? "").toContain("UPSTREAM_UNAVAILABLE");
    expect(answerBlock(all, "200") ?? "").toContain("FaqResyncAllResult");
  });

  it("an organization's resync may come without a body; a staff one carries the reason", () => {
    const organization =
      operationBlock(`${ORGANIZATION_PREFIX}/items/{item_id}/resync`, "POST") ?? "";
    expect(organization).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    for (const path of ["/items/{item_id}/resync", "/resync-all"]) {
      const staff = operationBlock(`${STAFF_PREFIX}${path}`, "POST") ?? "";
      expect(staff, path).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
      expect(staff, path).toContain('$ref: "#/components/schemas/FaqStaffResyncRequest"');
    }
  });

  it("the two requests that call a model answer 202 with the request, on both sides", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      for (const path of AI_POSTS) {
        const operation = operationBlock(`${prefix}${contractPath(path)}`, "POST") ?? "";
        const label = `${prefix}${path}`;
        expect(answerBlock(operation, "202") ?? "", label).toContain(
          '$ref: "#/components/schemas/FaqAiRequest"',
        );
      }
      const read = operationBlock(`${prefix}/ai/requests/{request_id}`, "GET") ?? "";
      expect(answerBlock(read, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAiRequest"',
      );
      expect(read, prefix).toContain('$ref: "#/components/parameters/FaqAiRequestId"');
      expect(answerBlock(read, "404") ?? "", prefix).toContain("NOT_FOUND");
    }
  });

  it("they take the same body on both sides: the staff gives no reason", () => {
    const bodies: Record<string, string> = {
      "/ai/suggest-answer": "FaqAiSuggestAnswerRequest",
      "/items/:item_id/validate": "FaqAiValidateRequest",
    };
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      for (const [path, component] of Object.entries(bodies)) {
        const operation = operationBlock(`${prefix}${contractPath(path)}`, "POST") ?? "";
        const body = operation.slice(
          operation.indexOf("requestBody:"),
          operation.indexOf("      responses:"),
        );
        expect(body, `${prefix}${path}`).toContain(`$ref: "#/components/schemas/${component}"`);
        expect(body, `${prefix}${path}`).not.toContain("FaqStaff");
      }
      // A suggestion needs its question; a validation has no field, and may come without a body.
      expect(operationBlock(`${prefix}/ai/suggest-answer`, "POST") ?? "", prefix).toMatch(
        /^ {6}requestBody:\n {8}required: true$/m,
      );
      expect(operationBlock(`${prefix}/items/{item_id}/validate`, "POST") ?? "", prefix).toMatch(
        /^ {6}requestBody:\n {8}required: false$/m,
      );
    }
    // The component itself has no reason to give.
    const start = yamlLines.findIndex((line) => line === "    FaqAiSuggestAnswerRequest:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const component = yamlLines.slice(start, end).join("\n");
    expect(component).toContain("additionalProperties: false");
    expect(component).not.toMatch(/^ {8}reason:/m);
  });

  it("they declare their refusals: the limit with Retry-After, turned off, the queue down", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      for (const path of AI_POSTS) {
        const operation = operationBlock(`${prefix}${contractPath(path)}`, "POST") ?? "";
        const label = `${prefix}${path}`;
        const limited = answerBlock(operation, "429") ?? "";
        expect(limited, label).toContain("RATE_LIMITED");
        expect(limited, label).toContain("retry_after_seconds");
        expect(limited, label).toMatch(/^ {10}headers:\n {12}Retry-After:/m);
        expect(answerBlock(operation, "503") ?? "", label).toContain("FAQ_AI_DISABLED");
        expect(answerBlock(operation, "502") ?? "", label).toContain("UPSTREAM_UNAVAILABLE");
        // Not a write to the item: no revision to conflict with.
        expect(operation, label).not.toContain("FAQ_VERSION_CONFLICT");
        expect(operation, label).not.toContain("base_revision` is");
      }
      const validate = operationBlock(`${prefix}/items/{item_id}/validate`, "POST") ?? "";
      expect(answerBlock(validate, "409") ?? "", prefix).toContain("FAQ_INVALID_STATE");
      expect(answerBlock(validate, "404") ?? "", prefix).toContain("item");
      const suggest = operationBlock(`${prefix}/ai/suggest-answer`, "POST") ?? "";
      expect(answerBlock(suggest, "409"), prefix).toBeNull();
    }
  });

  it("lists FAQ_AI_DISABLED and the two codes of a test question among the error codes", () => {
    const start = yamlLines.findIndex((line) => line === "    Error:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const component = yamlLines.slice(start, end).join("\n");
    for (const code of [
      "FAQ_AI_DISABLED",
      "FAQ_EVALUATION_QUESTION_EXISTS",
      "FAQ_EVALUATION_QUESTION_LIMIT",
    ]) {
      expect(component, code).toMatch(new RegExp(`^ {16}- ${code}$`, "m"));
    }
  });

  it("a version shows its validation, or null", () => {
    const start = yamlLines.findIndex((line) => line === "    FaqVersion:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const component = yamlLines.slice(start, end).join("\n");
    expect(component).toMatch(/^ {8}- validation$/m);
    expect(component).toContain('$ref: "#/components/schemas/FaqVersionValidation"');
    expect(component).toMatch(/^ {8}validation:[\s\S]*- type: "null"/m);
  });

  /** The text of one component, from its line to the next one. */
  function componentBlock(name: string): string {
    const start = yamlLines.findIndex((line) => line === `    ${name}:`);
    expect(start, name).toBeGreaterThan(-1);
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    return yamlLines.slice(start, end).join("\n");
  }

  it("the list takes sort on both sides: updated by default, or asked", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/items`, "GET") ?? "";
      expect(operation, prefix).toMatch(
        /^ {8}- name: sort\n {10}in: query\n {10}required: false\n {10}description: \|\n(?: {12}.*\n)+ {10}schema:\n {12}type: string\n {12}enum: \[updated, asked\]\n {12}default: updated$/m,
      );
      // What each order is, and what selects the candidates that came from use.
      expect(operation, prefix).toContain("`asked_count`");
      expect(operation, prefix).toContain("`source=usage`");
    }
  });

  it("an item and a line of the list show how much they were asked", () => {
    for (const name of ["FaqItem", "FaqItemSummary"]) {
      const component = componentBlock(name);
      expect(component, name).toMatch(/^ {8}- asked_count$/m);
      expect(component, name).toMatch(/^ {8}- last_asked_at$/m);
      expect(component, name).toMatch(/^ {8}asked_count:\n {10}type: integer\n {10}minimum: 0$/m);
      expect(component, name).toMatch(
        /^ {8}last_asked_at:\n {10}type: \[string, "null"\]\n {10}format: date-time$/m,
      );
    }
    // Counting an asking is not a write to the item.
    expect(componentBlock("FaqItem")).toMatch(
      /without a change of\s+`revision` or of `updated_at`/,
    );
  });

  it("the summary counts the candidates that came from use and the validated items", () => {
    const component = componentBlock("FaqSummary");
    for (const field of ["usage_candidates", "validated"]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: integer, minimum: 0 \\}$`, "m"),
      );
      expect(component, field).toContain(`(\`${field}\`)`);
    }
  });

  it("a request never shows a triage: the kinds are the three a person asks for", () => {
    const component = componentBlock("FaqAiRequest");
    expect(component).toMatch(
      /^ {8}kind:\n {10}type: string\n {10}enum: \[suggest_answer, validate, generate_questions\]$/m,
    );
    expect(component).not.toContain("triage");
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(pathBlock(`${prefix}/ai/requests/{request_id}`) ?? "", prefix).not.toContain("triage");
    }
  });

  // ----- The test questions of the evaluation -----

  const QUESTIONS = "/evaluation/questions";
  const QUESTION = "/evaluation/questions/{question_id}";

  it("the list of test questions takes its filters on both sides", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${QUESTIONS}`, "GET") ?? "";
      expect(operation, prefix).toMatch(
        /^ {8}- name: active\n {10}in: query\n {10}required: false\n {10}description: .*\n {10}schema: \{ type: boolean \}$/m,
      );
      expect(operation, prefix).toMatch(
        /^ {8}- name: origin\n {10}in: query\n {10}required: false\n {10}description: .*\n {10}schema:\n {12}type: string\n {12}enum: \[manual, generated, usage\]$/m,
      );
      expect(operation, prefix).toMatch(
        /^ {8}- name: item_id\n {10}in: query\n {10}required: false\n {10}description: .*\n {10}schema: \{ type: string, format: uuid \}$/m,
      );
      expect(operation, prefix).toMatch(
        /^ {8}- name: result\n {10}in: query\n {10}required: false\n {10}description: \|\n(?: {12}.*\n)+ {10}schema:\n {12}type: string\n {12}enum: \[passed, failed, unmeasured\]$/m,
      );
      expect(operation, prefix).toMatch(/^ {8}- name: q\n {10}in: query\n {10}required: false$/m);
      for (const name of ["page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toMatch(new RegExp(`^ {8}- name: ${name}$`, "m"));
      }
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationQuestionPage"',
      );
    }
  });

  it("adding and changing a test question answer the question, and declare their refusals", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const create = operationBlock(`${prefix}${QUESTIONS}`, "POST") ?? "";
      const patch = operationBlock(`${prefix}${QUESTION}`, "PATCH") ?? "";
      expect(answerBlock(create, "201") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationQuestion"',
      );
      expect(answerBlock(patch, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationQuestion"',
      );
      expect(patch, prefix).toContain('$ref: "#/components/parameters/FaqEvaluationQuestionId"');
      for (const [label, operation] of [
        ["create", create],
        ["patch", patch],
      ] as const) {
        const conflict = answerBlock(operation, "409") ?? "";
        expect(conflict, `${prefix} ${label}`).toContain("FAQ_EVALUATION_QUESTION_EXISTS");
        expect(conflict, `${prefix} ${label}`).toContain("`details.question_id`");
        expect(conflict, `${prefix} ${label}`).toContain("FAQ_EVALUATION_QUESTION_LIMIT");
        expect(conflict, `${prefix} ${label}`).toContain("`details.limit`");
        expect(answerBlock(operation, "404") ?? "", `${prefix} ${label}`).toContain("`item_id`");
        // A question has no revision to conflict with.
        expect(operation, `${prefix} ${label}`).not.toContain("FAQ_VERSION_CONFLICT");
        expect(operation, `${prefix} ${label}`).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
      }
      expect(patch, prefix).toContain("erases the question's last result");
    }
    // The two audit actions are named where the write is described.
    const organization = pathBlock(`${ORGANIZATION_PREFIX}${QUESTIONS}`) ?? "";
    expect(organization).toContain("`faq.evaluation_question_created`");
    expect(pathBlock(`${ORGANIZATION_PREFIX}${QUESTION}`) ?? "").toContain(
      "`faq.evaluation_question_updated`",
    );
  });

  it("the bodies of a test question: three formats to add one, any field to change one", () => {
    for (const name of ["FaqEvaluationQuestionCreate", "FaqStaffEvaluationQuestionCreate"]) {
      const component = componentBlock(name);
      expect(component.match(/^ {8}- type: object$/gm), name).toHaveLength(3);
      expect(component.match(/^ {10}additionalProperties: false$/gm), name).toHaveLength(3);
      for (const expectation of ["item", "text", "handoff"]) {
        expect(component, `${name} ${expectation}`).toContain(
          `expectation: { type: string, enum: [${expectation}] }`,
        );
      }
    }
    const reason = (name: string) => (componentBlock(name).match(/^ {12}reason:$/gm) ?? []).length;
    expect(reason("FaqEvaluationQuestionCreate")).toBe(0);
    expect(reason("FaqStaffEvaluationQuestionCreate")).toBe(3);

    const patch = componentBlock("FaqEvaluationQuestionPatch");
    expect(patch).toMatch(/^ {6}additionalProperties: false\n {6}minProperties: 1$/m);
    expect(patch).not.toContain("base_revision:");
    expect(patch).not.toMatch(/^ {8}reason:/m);
    const staffPatch = componentBlock("FaqStaffEvaluationQuestionPatch");
    expect(staffPatch).toMatch(
      /^ {6}required: \[reason\]\n {6}additionalProperties: false\n {6}minProperties: 2$/m,
    );
    expect(staffPatch).toMatch(/^ {8}reason:/m);
  });

  it("a generation answers 202 with the request on both sides; the staff gives its reason", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${GENERATE}`, "POST") ?? "";
      expect(answerBlock(operation, "202") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAiRequest"',
      );
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_INVALID_STATE");
      expect(conflict, prefix).toContain("`generation_running`");
      expect(conflict, prefix).toContain("`nothing_to_generate`");
      const limited = answerBlock(operation, "429") ?? "";
      expect(limited, prefix).toContain("RATE_LIMITED");
      expect(limited, prefix).toContain("FAQ_AI_GENERATE_PER_DAY");
      expect(limited, prefix).toContain("retry_after_seconds");
      expect(limited, prefix).toMatch(/^ {10}headers:\n {12}Retry-After:/m);
      expect(answerBlock(operation, "503") ?? "", prefix).toContain("FAQ_AI_DISABLED");
      expect(answerBlock(operation, "502") ?? "", prefix).toContain("UPSTREAM_UNAVAILABLE");
      expect(operation, prefix).toContain("`faq.evaluation_generation_requested`");
      expect(operation, prefix).toContain("`faq.evaluation_questions_generated`");
    }
    // The organization's body has no field and may be absent; the staff's is the reason.
    const organization = operationBlock(`${ORGANIZATION_PREFIX}${GENERATE}`, "POST") ?? "";
    expect(organization).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    expect(organization).toContain('$ref: "#/components/schemas/FaqEvaluationGenerateRequest"');
    const staff = operationBlock(`${STAFF_PREFIX}${GENERATE}`, "POST") ?? "";
    expect(staff).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
    expect(staff).toContain('$ref: "#/components/schemas/FaqStaffEvaluationGenerateRequest"');
    expect(componentBlock("FaqEvaluationGenerateRequest")).not.toMatch(/^ {8}reason:/m);
    expect(componentBlock("FaqStaffEvaluationGenerateRequest")).toMatch(
      /^ {6}required: \[reason\]$/m,
    );
  });

  it("a request shows what a generation produced: counts, and nothing else", () => {
    const request = componentBlock("FaqAiRequest");
    expect(request).toContain('- $ref: "#/components/schemas/FaqAiGenerateQuestionsResult"');
    const result = componentBlock("FaqAiGenerateQuestionsResult");
    expect(result).toMatch(/^ {6}required: \[written, inserted, skipped, dropped\]$/m);
    expect(result).toMatch(/^ {6}additionalProperties: false$/m);
    for (const field of ["written", "inserted", "skipped", "dropped"]) {
      expect(result, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: integer, minimum: 0 \\}$`, "m"),
      );
    }
    expect(result).not.toMatch(/type: (string|array)/);
  });

  it("a test question shows what it expects today, and its last result or null", () => {
    const component = componentBlock("FaqEvaluationQuestion");
    for (const field of [
      "id",
      "text",
      "expectation",
      "item_id",
      "item_question",
      "expected_text",
      "origin",
      "active",
      "expects_now",
      "last_result",
      "created_at",
      "updated_at",
    ]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
    }
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(
      /^ {8}expects_now:\n {10}type: string\n {10}enum: \[answer, handoff\]$/m,
    );
    expect(component).toContain('$ref: "#/components/schemas/FaqEvaluationLastResult"');
    expect(component).toMatch(/^ {8}last_result:[\s\S]*- type: "null"/m);
    expect(componentBlock("FaqEvaluationLastResult")).toMatch(
      /^ {6}required: \[passed, outcome, evaluated_at, run_id\]$/m,
    );
  });

  it("the summary says of the evaluation its questions, their last results, its last full round and what is on its way", () => {
    const summary = componentBlock("FaqSummary");
    expect(summary).toMatch(/^ {8}- evaluation$/m);
    expect(summary).toMatch(
      /^ {8}evaluation:\n {10}\$ref: "#\/components\/schemas\/FaqEvaluationSummary"$/m,
    );
    const evaluation = componentBlock("FaqEvaluationSummary");
    for (const field of [
      "active_questions",
      "min_questions",
      "max_questions",
      "measured",
      "passed",
      "results_current",
      "results_run_id",
      "last_full_run",
      "queued_full_run_id",
      "queued_generation_id",
    ]) {
      expect(evaluation, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(evaluation, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(evaluation).toMatch(/^ {6}additionalProperties: false$/m);
    expect(evaluation).toMatch(/^ {8}active_questions: \{ type: integer, minimum: 0 \}$/m);
    for (const field of ["measured", "passed"]) {
      expect(evaluation, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: integer, minimum: 0 \\}$`, "m"),
      );
    }
    // Neither current nor not while no round's results are held.
    expect(evaluation).toMatch(/^ {8}results_current:\n {10}type: \[boolean, "null"\]$/m);
    for (const field of ["results_run_id", "queued_full_run_id", "queued_generation_id"]) {
      expect(evaluation, field).toMatch(
        new RegExp(`^ {8}${field}:\\n {10}type: \\[string, "null"\\]\\n {10}format: uuid$`, "m"),
      );
    }
    expect(evaluation).toContain('$ref: "#/components/schemas/FaqEvaluationLastFullRun"');
    expect(evaluation).toMatch(/^ {8}last_full_run:[\s\S]*- type: "null"/m);
    const last = componentBlock("FaqEvaluationLastFullRun");
    expect(last).toMatch(/^ {6}required: \[id, completed_at, passed, measured\]$/m);
    expect(last).toMatch(/^ {6}additionalProperties: false$/m);
  });

  // ----- The rounds of the evaluation -----

  const RUN = "/evaluation/runs/{run_id}";

  it("asking for a round answers 202 with the round on both sides, and declares its refusals", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${RUNS}`, "POST") ?? "";
      expect(answerBlock(operation, "202") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationRun"',
      );
      // Read as a round, never as a request.
      expect(answerBlock(operation, "202") ?? "", prefix).toContain("evaluation/runs/{run_id}");
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_INVALID_STATE");
      for (const reason of ["evaluation_running", "no_questions", "agent_config_invalid"]) {
        expect(conflict, `${prefix} ${reason}`).toContain(`\`${reason}\``);
      }
      const limited = answerBlock(operation, "429") ?? "";
      expect(limited, prefix).toContain("RATE_LIMITED");
      expect(limited, prefix).toContain("FAQ_AI_EVALUATION_FULL_PER_DAY");
      expect(limited, prefix).toContain("`faq-ai-evaluation`");
      expect(limited, prefix).toContain("retry_after_seconds");
      expect(limited, prefix).toMatch(/^ {10}headers:\n {12}Retry-After:/m);
      expect(answerBlock(operation, "503") ?? "", prefix).toContain("FAQ_AI_DISABLED");
      const down = answerBlock(operation, "502") ?? "";
      expect(down, prefix).toContain("UPSTREAM_UNAVAILABLE");
      expect(down, prefix).toContain("not_queued");
      // Not a write to an item, and not recorded in the audit trail.
      expect(operation, prefix).not.toContain("FAQ_VERSION_CONFLICT");
      expect(operation, prefix).toContain("no audit event");
    }
  });

  it("a round takes the same body on both sides, with no field: the staff gives no reason", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${RUNS}`, "POST") ?? "";
      const body = operation.slice(
        operation.indexOf("requestBody:"),
        operation.indexOf("      responses:"),
      );
      expect(body, prefix).toContain('$ref: "#/components/schemas/FaqEvaluationRunRequest"');
      expect(body, prefix).not.toContain("FaqStaff");
      // No field: the body may be absent.
      expect(operation, prefix).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    }
    expect(operationBlock(`${STAFF_PREFIX}${RUNS}`, "POST") ?? "").toContain(
      "the body carries no `reason`",
    );
    const component = componentBlock("FaqEvaluationRunRequest");
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).not.toMatch(/^ {6}properties:/m);
    expect(component).not.toMatch(/^ {8}reason:/m);
  });

  it("the list of rounds takes the mode and the page on both sides", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${RUNS}`, "GET") ?? "";
      expect(operation, prefix).toMatch(
        /^ {8}- name: mode\n {10}in: query\n {10}required: false\n {10}description: .*\n {10}schema:\n {12}type: string\n {12}enum: \[full, review\]$/m,
      );
      for (const name of ["page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toMatch(new RegExp(`^ {8}- name: ${name}$`, "m"));
      }
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationRunPage"',
      );
      expect(operation, prefix).toContain("the newest first");
    }
  });

  it("the read of a round takes `changed`, and answers the same 404 for an id that is no UUID", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${RUN}`, "GET") ?? "";
      expect(operation, prefix).toContain('$ref: "#/components/parameters/FaqEvaluationRunId"');
      expect(operation, prefix).toMatch(
        /^ {8}- name: changed\n {10}in: query\n {10}required: false\n {10}description: \|\n(?: {12}.*\n)+ {10}schema: \{ type: boolean, default: false \}$/m,
      );
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqEvaluationRunDetail"',
      );
      const missing = answerBlock(operation, "404") ?? "";
      expect(missing, prefix).toContain("NOT_FOUND");
      expect(missing, prefix).toContain("`run_id` is no UUID");
      expect(operation, prefix).toContain("empty until the round is");
    }
    // The parameter does not ask for a UUID: one that is none answers 404, not 400.
    const start = yamlLines.findIndex((line) => line === "    FaqEvaluationRunId:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const parameter = yamlLines.slice(start, end).join("\n");
    expect(start).toBeGreaterThan(-1);
    expect(parameter).toContain("name: run_id");
    expect(parameter).not.toContain("format: uuid");
  });

  it("a round shows where it stands, who asked, its content version and its totals, and never a text", () => {
    const component = componentBlock("FaqEvaluationRun");
    for (const field of [
      "id",
      "organization_id",
      "mode",
      "trigger",
      "state",
      "error_code",
      "requested_by",
      "content_version",
      "content_current",
      "question_count",
      "evaluated_count",
      "passed_before",
      "measured_before",
      "passed_after",
      "measured_after",
      "worsened_count",
      "profile",
      "answer_model",
      "judge_model",
      "usage",
      "created_at",
      "deadline_at",
      "finished_at",
    ]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(/^ {8}mode:\n {10}type: string\n {10}enum: \[full, review\]$/m);
    expect(component).toMatch(
      /^ {8}trigger:\n {10}type: string\n {10}enum: \[requested, generator, submit\]$/m,
    );
    expect(component).toMatch(
      /^ {8}state:\n {10}type: string\n {10}enum: \[queued, done, failed\]$/m,
    );
    expect(component).toContain('$ref: "#/components/schemas/FaqAiUsage"');
    // The totals are null until the result is applied.
    for (const field of ["evaluated_count", "passed_after", "measured_after", "worsened_count"]) {
      expect(component, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: \\[integer, "null"\\], minimum: 0 \\}$`, "m"),
      );
    }
    // No answer and no sentence of the judge: those are in the results.
    expect(component).not.toMatch(/^ {8}(answer|reason|results):/m);
  });

  it("a result shows the question as it is now, what was expected, and what the AI did", () => {
    const component = componentBlock("FaqEvaluationResult");
    for (const field of [
      "question_id",
      "question",
      "expect",
      "passed_before",
      "evaluated",
      "outcome",
      "handoff_cause",
      "passed",
      "judged",
      "reason",
      "answer",
      "retrieved_item_ids",
      "reference_retrieved",
      "best_score",
    ]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(component).toMatch(/^ {10}required: \[text, expectation, item_id, active\]$/m);
    expect(component.match(/additionalProperties: false/g)).toHaveLength(2);
    expect(component).toMatch(/^ {8}expect:\n {10}type: string\n {10}enum: \[answer, handoff\]$/m);
    expect(component).toMatch(
      /^ {8}handoff_cause:\n {10}type: \[string, "null"\]\n {10}enum: \[no_match, sensitive, null\]$/m,
    );
    const detail = componentBlock("FaqEvaluationRunDetail");
    expect(detail).toMatch(/^ {6}required: \[run, results\]$/m);
    expect(detail).toContain('$ref: "#/components/schemas/FaqEvaluationRun"');
    expect(detail).toContain('$ref: "#/components/schemas/FaqEvaluationResult"');
  });

  it("an item and a line of the list show their confidence, or null", () => {
    for (const name of ["FaqItem", "FaqItemSummary"]) {
      const component = componentBlock(name);
      expect(component, name).toMatch(/^ {8}- confidence$/m);
      expect(component, name).toContain('$ref: "#/components/schemas/FaqItemConfidence"');
      expect(component, name).toMatch(/^ {8}confidence:[\s\S]*- type: "null"/m);
    }
    const confidence = componentBlock("FaqItemConfidence");
    expect(confidence).toMatch(/^ {6}required: \[passed, measured, rate\]$/m);
    expect(confidence).toMatch(/^ {6}additionalProperties: false$/m);
    expect(confidence).toMatch(/^ {8}rate: \{ type: number, minimum: 0, maximum: 1 \}$/m);
    // A confidence there is has at least one question measured.
    expect(confidence).toMatch(/^ {8}measured: \{ type: integer, minimum: 1 \}$/m);
    expect(confidence).toContain("four decimal");
  });

  it("the list takes confidence_below on both sides: a percentage from 1 to 100", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/items`, "GET") ?? "";
      expect(operation, prefix).toMatch(
        /^ {8}- name: confidence_below\n {10}in: query\n {10}required: false\n {10}description: \|\n(?: {12}.*\n)+ {10}schema: \{ type: integer, minimum: 1, maximum: 100 \}$/m,
      );
      // An item with no confidence is left out, and the filter combines with the others.
      expect(operation, prefix).toContain("is left out");
      expect(operation, prefix).toContain("combines with the other filters");
    }
  });

  // ----- The evaluation of a change -----

  /** The request body of an operation: from `requestBody:` to `responses:`. */
  const bodyBlock = (operation: string) =>
    operation.slice(operation.indexOf("requestBody:"), operation.indexOf("      responses:"));

  it("a publication has a body of its own on both sides; the other transitions keep theirs", () => {
    const bodies = [
      [ORGANIZATION_PREFIX, "FaqPublishRequest", "FaqBaseRevision"],
      [STAFF_PREFIX, "FaqStaffPublishRequest", "FaqStaffBaseRevision"],
    ] as const;
    for (const [prefix, publish, transition] of bodies) {
      const operation = operationBlock(`${prefix}/items/{item_id}/publish`, "POST") ?? "";
      expect(bodyBlock(operation), prefix).toContain(`$ref: "#/components/schemas/${publish}"`);
      expect(operation, prefix).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
      expect(operation, prefix).toContain("`confirm_evaluation: true`");
      for (const segment of [
        "submit",
        "return-to-draft",
        "discard-change",
        "archive",
        "unarchive",
      ]) {
        const other = operationBlock(`${prefix}/items/{item_id}/${segment}`, "POST") ?? "";
        expect(bodyBlock(other), `${prefix} ${segment}`).toContain(
          `$ref: "#/components/schemas/${transition}"`,
        );
        // Nothing but a publication asks for the confirmation.
        expect(other, `${prefix} ${segment}`).not.toContain("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
      }
    }
    // The two bodies: closed, the confirmation optional, the staff's with its reason.
    const organization = componentBlock("FaqPublishRequest");
    expect(organization).toContain("required: [base_revision]");
    expect(organization).toContain("additionalProperties: false");
    expect(organization).toMatch(/^ {8}confirm_evaluation:\n {10}type: boolean$/m);
    expect(organization).not.toMatch(/^ {8}reason:/m);
    const staff = componentBlock("FaqStaffPublishRequest");
    expect(staff).toContain("required: [base_revision, reason]");
    expect(staff).toContain("additionalProperties: false");
    expect(staff).toMatch(/^ {8}confirm_evaluation:\n {10}type: boolean$/m);
    // The body of the other transitions does not take it.
    expect(componentBlock("FaqBaseRevision")).not.toContain("confirm_evaluation");
    expect(componentBlock("FaqStaffBaseRevision")).not.toContain("confirm_evaluation");
  });

  it("a publication declares the refusal that asks for the confirmation: 409, with ids and counts", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/items/{item_id}/publish`, "POST") ?? "";
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
      for (const key of ["state", "run_id", "worsened_count", "question_ids"]) {
        expect(conflict, `${prefix} ${key}`).toContain(`\`${key}\``);
      }
      expect(conflict, prefix).toContain("FaqEvaluationConfirmation");
      // The refusals it had are still there, and come first.
      for (const code of ["FAQ_VERSION_CONFLICT", "FAQ_INVALID_STATE", "FAQ_ANSWER_REQUIRED"]) {
        expect(conflict, `${prefix} ${code}`).toContain(code);
      }
      expect(conflict.indexOf("FAQ_ANSWER_REQUIRED"), prefix).toBeLessThan(
        conflict.indexOf("FAQ_EVALUATION_CONFIRMATION_REQUIRED"),
      );
      // The four states, and that nothing is asked with the AI turned off or with no question in use.
      for (const state of ["running", "failed", "worse", "missing"]) {
        expect(operation, `${prefix} ${state}`).toContain(`\`${state}\``);
      }
      expect(operation, prefix).toContain("no test question in use");
    }
  });

  it("lists FAQ_EVALUATION_CONFIRMATION_REQUIRED among the error codes, and every FAQ code the server has", () => {
    const component = componentBlock("Error");
    expect(component).toMatch(/^ {16}- FAQ_EVALUATION_CONFIRMATION_REQUIRED$/m);
    for (const code of ERROR_CODES.filter((name) => name.startsWith("FAQ_"))) {
      expect(component, code).toMatch(new RegExp(`^ {16}- ${code}$`, "m"));
    }
  });

  it("a bulk takes confirm_evaluation with publish on both sides, and says what a refused item asks to confirm", () => {
    for (const [prefix, component] of [
      [ORGANIZATION_PREFIX, "FaqBulkRequest"],
      [STAFF_PREFIX, "FaqStaffBulkRequest"],
    ] as const) {
      const operation = operationBlock(`${prefix}/items/bulk`, "POST") ?? "";
      expect(bodyBlock(operation), prefix).toContain(`$ref: "#/components/schemas/${component}"`);
      expect(operation, prefix).toContain("`confirm_evaluation`");
      expect(operation, prefix).toContain("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
      // An item's refusal is its result: the route itself answers no 409.
      expect(answerBlock(operation, "409"), prefix).toBeNull();
      expect(answerBlock(operation, "200") ?? "", prefix).toContain("FaqBulkResult");
      const body = componentBlock(component);
      expect(body, component).toMatch(/^ {8}confirm_evaluation:\n {10}type: boolean$/m);
      // Whatever the line it breaks on.
      expect(body.replace(/\s+/g, " "), component).toContain("only with the action `publish`");
      expect(body, component).not.toMatch(/required: \[.*confirm_evaluation/);
    }
    const result = componentBlock("FaqBulkResult");
    expect(result).toContain("required: [item_id, ok, error_code, revision, evaluation]");
    expect(result).toMatch(
      /^ {14}evaluation:[\s\S]*\$ref: "#\/components\/schemas\/FaqEvaluationConfirmation"[\s\S]*- type: "null"/m,
    );
  });

  it("what a publication asks to be confirmed: a state, the round, a count and ids, and never a text", () => {
    const component = componentBlock("FaqEvaluationConfirmation");
    expect(component).toContain("required: [state, run_id, worsened_count, question_ids]");
    expect(component).toContain("additionalProperties: false");
    expect(component).toContain("enum: [running, failed, worse, missing]");
    expect(component).toMatch(/^ {8}run_id: \{ type: \[string, "null"\], format: uuid \}$/m);
    expect(component).toContain("maxItems: 50");
    expect(component).toContain("items: { type: string, format: uuid }");
    for (const key of ["text", "answer", "reason", "questions"]) {
      expect(component, key).not.toMatch(new RegExp(`^ {8}${key}:`, "m"));
    }
  });

  it("a version shows the evaluation of its change, or null", () => {
    const version = componentBlock("FaqVersion");
    expect(version).toMatch(/^ {8}- evaluation$/m);
    expect(version).toMatch(
      /^ {8}evaluation:[\s\S]*\$ref: "#\/components\/schemas\/FaqVersionEvaluation"[\s\S]*- type: "null"/m,
    );
    const component = componentBlock("FaqVersionEvaluation");
    expect(component).toContain("additionalProperties: false");
    expect(component).toContain("enum: [running, done, failed, skipped]");
    expect(component).toContain("enum: [limit, ai_disabled, null]");
    for (const key of [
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
    ]) {
      expect(component, key).toMatch(new RegExp(`^ {8}- ${key}$`, "m"));
      expect(component, key).toMatch(new RegExp(`^ {8}${key}:`, "m"));
    }
    // The codes of a failed round are the ones a round and a request show.
    expect(component).toContain("not_queued");
    expect(component).toContain("llm_invalid_output");
  });

  it("a submit says it starts a review round, and a return to draft that it clears it, on both sides", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const submit = operationBlock(`${prefix}/items/{item_id}/submit`, "POST") ?? "";
      expect(submit, prefix).toContain("review round");
      expect(submit, prefix).toContain("never fails");
      const back = operationBlock(`${prefix}/items/{item_id}/return-to-draft`, "POST") ?? "";
      expect(back, prefix).toContain("clears");
      const bulk = operationBlock(`${prefix}/items/bulk`, "POST") ?? "";
      expect(bulk, prefix).toContain("one round for every 50");
    }
  });

  // ----- The auditor -----

  const FINDINGS = "/audit/findings";
  const IGNORE = "/audit/findings/{finding_id}/ignore";

  it("asking for a report answers 202 with the report on both sides, and declares its refusals", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_RUNS}`, "POST") ?? "";
      const taken = answerBlock(operation, "202") ?? "";
      expect(taken, prefix).toContain('$ref: "#/components/schemas/FaqAuditRun"');
      // Read as a report, never as a request.
      expect(taken, prefix).toContain("the list of reports");
      expect(operation, prefix).toContain("it is not read at `ai/requests/{request_id}`");
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_INVALID_STATE");
      for (const reason of ["audit_running", "nothing_to_compare", "too_many_items"]) {
        expect(conflict, `${prefix} ${reason}`).toContain(`\`${reason}\``);
      }
      expect(conflict, prefix).toContain("`details.limit`");
      const limited = answerBlock(operation, "429") ?? "";
      expect(limited, prefix).toContain("RATE_LIMITED");
      expect(limited, prefix).toContain("FAQ_AI_AUDIT_PER_DAY");
      expect(limited, prefix).toContain("`faq-ai-audit`");
      expect(limited, prefix).toContain("retry_after_seconds");
      expect(limited, prefix).toMatch(/^ {10}headers:\n {12}Retry-After:/m);
      expect(answerBlock(operation, "503") ?? "", prefix).toContain("FAQ_AI_DISABLED");
      const down = answerBlock(operation, "502") ?? "";
      expect(down, prefix).toContain("UPSTREAM_UNAVAILABLE");
      expect(down, prefix).toContain("not_queued");
      // Not a write to an item; what it records is the findings, with counts only.
      expect(operation, prefix).not.toContain("FAQ_VERSION_CONFLICT");
      expect(operation.replace(/\s+/g, " "), prefix).toContain("recorded in no audit event");
      expect(operation, prefix).toContain("`faq.audit_findings_reported`");
      // What a report is about, and what becomes of each finding.
      for (const count of [
        "in_review_left_out",
        "findings_stale",
        "findings_known",
        "findings_new",
      ]) {
        expect(operation, `${prefix} ${count}`).toContain(`\`${count}\``);
      }
    }
  });

  it("a report takes the same body on both sides, with no field: the staff gives no reason", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_RUNS}`, "POST") ?? "";
      expect(bodyBlock(operation), prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditRunRequest"',
      );
      expect(bodyBlock(operation), prefix).not.toContain("FaqStaff");
      // No field: the body may be absent.
      expect(operation, prefix).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    }
    expect(operationBlock(`${STAFF_PREFIX}${AUDIT_RUNS}`, "POST") ?? "").toContain(
      "the body carries no `reason`",
    );
    const component = componentBlock("FaqAuditRunRequest");
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).not.toMatch(/^ {6}properties:/m);
    expect(component).not.toMatch(/^ {8}reason:/m);
  });

  it("the list of reports takes the page on both sides, the newest first", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_RUNS}`, "GET") ?? "";
      for (const name of ["page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toMatch(new RegExp(`^ {8}- name: ${name}$`, "m"));
      }
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditRunPage"',
      );
      expect(operation, prefix).toContain("the newest first");
    }
  });

  it("a report shows where it stands, who asked, what was sent and what came back, and never a text", () => {
    const component = componentBlock("FaqAuditRun");
    const sent = ["published_count", "in_review_count", "in_review_left_out"];
    const back = [
      "audited",
      "skipped",
      "groups",
      "groups_left_out",
      "findings_left_out",
      "findings_new",
      "findings_known",
      "findings_stale",
    ];
    for (const field of [
      "id",
      "state",
      "error_code",
      "requested_at",
      "deadline_at",
      "finished_at",
      "requested_by",
      ...sent,
      ...back,
    ]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(component.match(/^ {8}- /gm)).toHaveLength(18);
    // Until when the result of its request is awaited, as a round shows its own.
    expect(component).toMatch(/^ {8}deadline_at:\n {10}type: string\n {10}format: date-time$/m);
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(
      /^ {8}state:\n {10}type: string\n {10}enum: \[queued, done, failed\]$/m,
    );
    for (const field of sent) {
      expect(component, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: integer, minimum: 0 \\}$`, "m"),
      );
    }
    // What came back is null until the result is applied.
    for (const field of back) {
      expect(component, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: \\[integer, "null"\\], minimum: 0 \\}$`, "m"),
      );
    }
    // No explanation and no fix: those are in the findings.
    expect(component).not.toMatch(/^ {8}(explanation|fix|findings|usage):/m);
  });

  it("the list of findings takes its filters and the page on both sides, the most severe first", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${FINDINGS}`, "GET") ?? "";
      const enums: Record<string, string> = {
        state: "open, ignored, applied, outdated",
        type: "contradiction, overlap, ambiguity",
        severity: "high, medium, low",
        origin: "report, chat",
      };
      for (const [name, values] of Object.entries(enums)) {
        expect(operation, `${prefix} ${name}`).toContain(
          `        - name: ${name}\n          in: query\n          required: false\n`,
        );
        expect(operation, `${prefix} ${name}`).toContain(`enum: [${values}]`);
      }
      expect(operation, prefix).toMatch(
        /^ {8}- name: item_id\n {10}in: query\n {10}required: false\n {10}description: .*\n {10}schema: \{ type: string, format: uuid \}$/m,
      );
      for (const name of ["page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toMatch(new RegExp(`^ {8}- name: ${name}$`, "m"));
      }
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditFindingPage"',
      );
      expect(operation, prefix).toContain("the most severe first");
      expect(operation, prefix).toContain("then the newest");
    }
  });

  it("a finding shows its items with their question and status, its fix or null, and who changed its state", () => {
    const component = componentBlock("FaqAuditFinding");
    for (const field of [
      "id",
      "origin",
      "run_id",
      "type",
      "severity",
      "state",
      "explanation",
      "items",
      "fix",
      "created_at",
      "state_changed_at",
      "state_changed_by",
      "applied_version_id",
    ]) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(component.match(/^ {8}- /gm)).toHaveLength(13);
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toContain("enum: [report, chat]");
    expect(component).toContain("enum: [contradiction, overlap, ambiguity]");
    expect(component).toContain("enum: [high, medium, low]");
    expect(component).toContain("enum: [open, ignored, applied, outdated]");
    expect(component).toContain('$ref: "#/components/schemas/FaqAuditFindingItem"');
    expect(component).toMatch(
      /^ {8}fix:[\s\S]*\$ref: "#\/components\/schemas\/FaqAuditFindingFix"[\s\S]*- type: "null"/m,
    );
    expect(component).toMatch(/^ {8}state_changed_by:[\s\S]*- type: "null"/m);
    // A new report never closes a finding it did not find again.
    expect(component).toContain("never closes a");

    const item = componentBlock("FaqAuditFindingItem");
    expect(item).toMatch(/^ {6}required: \[item_id, version_id, question, status\]$/m);
    expect(item).toMatch(/^ {6}additionalProperties: false$/m);
    expect(item).toContain("enum: [draft, in_review, published, archived]");

    const fix = componentBlock("FaqAuditFindingFix");
    expect(fix).toMatch(/^ {6}required: \[kind, item_id, archive_item_ids, question, answer\]$/m);
    expect(fix).toMatch(/^ {6}additionalProperties: false$/m);
    expect(fix).toContain("enum: [rewrite, merge]");
    expect(fix).toContain("empty for a rewrite");
  });

  it("setting a finding aside answers the finding; the staff gives its reason, and both declare the refusal", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${IGNORE}`, "POST") ?? "";
      expect(operation, prefix).toContain('$ref: "#/components/parameters/FaqAuditFindingId"');
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditFinding"',
      );
      const conflict = answerBlock(operation, "409") ?? "";
      expect(conflict, prefix).toContain("FAQ_INVALID_STATE");
      expect(conflict, prefix).toContain("`finding_not_open`");
      expect(conflict, prefix).toContain("`details.state`");
      expect(answerBlock(operation, "404") ?? "", prefix).toContain("finding");
      // A finding has no revision to conflict with.
      expect(operation, prefix).not.toContain("FAQ_VERSION_CONFLICT");
      expect(operation, prefix).toContain("`faq.audit_finding_ignored`");
    }
    // The organization's body has no field and may be absent; the staff's is the reason.
    const organization = operationBlock(`${ORGANIZATION_PREFIX}${IGNORE}`, "POST") ?? "";
    expect(organization).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    expect(bodyBlock(organization)).toContain(
      '$ref: "#/components/schemas/FaqAuditFindingIgnoreRequest"',
    );
    const staff = operationBlock(`${STAFF_PREFIX}${IGNORE}`, "POST") ?? "";
    expect(staff).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
    expect(bodyBlock(staff)).toContain(
      '$ref: "#/components/schemas/FaqStaffAuditFindingIgnoreRequest"',
    );
    const body = componentBlock("FaqAuditFindingIgnoreRequest");
    expect(body).toMatch(/^ {6}additionalProperties: false$/m);
    expect(body).not.toMatch(/^ {6}properties:/m);
    expect(componentBlock("FaqStaffAuditFindingIgnoreRequest")).toMatch(
      /^ {6}required: \[reason\]$/m,
    );
    // The parameter asks for a UUID.
    const start = yamlLines.findIndex((line) => line === "    FaqAuditFindingId:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const parameter = yamlLines.slice(start, end).join("\n");
    expect(start).toBeGreaterThan(-1);
    expect(parameter).toContain("name: finding_id");
    expect(parameter).toContain("format: uuid");
  });

  it("the summary says of the auditor its open findings, its last report and the one on its way", () => {
    const summary = componentBlock("FaqSummary");
    expect(summary).toMatch(/^ {8}- audit$/m);
    expect(summary).toMatch(/^ {8}audit:\n {10}\$ref: "#\/components\/schemas\/FaqAuditSummary"$/m);
    // What a validation found consistent is not validated while the auditor says it contradicts.
    expect(summary.replace(/\s+/g, " ")).toContain(
      "are in no open finding of the auditor of type `contradiction` (`validated`)",
    );
    const audit = componentBlock("FaqAuditSummary");
    expect(audit).toMatch(
      /^ {6}required:\n {8}- open_findings\n {8}- open_contradictions\n {8}- last_run\n {8}- queued_run_id$/m,
    );
    expect(audit).toMatch(/^ {6}additionalProperties: false$/m);
    for (const field of ["open_findings", "open_contradictions"]) {
      expect(audit, field).toMatch(
        new RegExp(`^ {8}${field}: \\{ type: integer, minimum: 0 \\}$`, "m"),
      );
    }
    expect(audit).toMatch(
      /^ {8}last_run:[\s\S]*\$ref: "#\/components\/schemas\/FaqAuditRun"[\s\S]*- type: "null"/m,
    );
    expect(audit).toMatch(
      /^ {8}queued_run_id:\n {10}type: \[string, "null"\]\n {10}format: uuid$/m,
    );
  });

  it("an item and a line of the list count the open findings that name them", () => {
    for (const name of ["FaqItem", "FaqItemSummary"]) {
      const component = componentBlock(name);
      expect(component, name).toMatch(/^ {8}- open_findings$/m);
      expect(component, name).toMatch(/^ {8}open_findings:\n {10}type: integer\n {10}minimum: 0$/m);
    }
  });

  // ----- The fix of a finding -----

  /** The two actions, each with its body on both sides, its audit event and what its fix is. */
  const FIX_ACTIONS = [
    {
      action: "apply",
      body: "FaqAuditFindingApplyRequest",
      staffBody: "FaqStaffAuditFindingApplyRequest",
      event: "`faq.audit_finding_applied`",
      kind: "`rewrite`",
    },
    {
      action: "merge",
      body: "FaqAuditFindingMergeRequest",
      staffBody: "FaqStaffAuditFindingMergeRequest",
      event: "`faq.audit_finding_merged`",
      kind: "`merge`",
    },
  ] as const;

  it("the two actions on the fix of a finding are the ones the rules name", () => {
    expect(FIX_ACTIONS.map((entry) => entry.action)).toEqual([...FAQ_AUDIT_FIX_ACTIONS]);
    for (const { action } of FIX_ACTIONS) {
      const route = FAQ_ROUTES.find(
        (r) => r.method === "POST" && r.path === `/audit/findings/:finding_id/${action}`,
      );
      expect(route, action).toMatchObject({ write: true, minimum: "admin" });
      // A staff member gives a reason: the action writes the organization's content.
      expect(route?.staffReason, action).toBeUndefined();
    }
  });

  it("applying a rewrite and taking a merge answer the finding and the item, on both sides", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      for (const { action, event, kind } of FIX_ACTIONS) {
        const label = `${prefix} ${action}`;
        const operation =
          operationBlock(`${prefix}/audit/findings/{finding_id}/${action}`, "POST") ?? "";
        expect(operation, label).toContain('$ref: "#/components/parameters/FaqAuditFindingId"');
        expect(answerBlock(operation, "200") ?? "", label).toContain(
          '$ref: "#/components/schemas/FaqAuditFindingAction"',
        );
        expect(answerBlock(operation, "404") ?? "", label).toContain("finding");
        // Whatever the line a sentence breaks on.
        const said = operation.replace(/\s+/g, " ");
        // What it creates, and that nothing is published by it.
        expect(said, label).toContain(`\`fix.kind\` ${kind}`);
        expect(said, label).toContain("already in review");
        expect(said, label).toContain("Nothing is published");
        expect(said, label).toContain("`audit_finding_id`");
        expect(said, label).toContain("`applied_version_id`");
        // The review round of the change, which never fails the action.
        expect(said, label).toContain("as after a submit");
        expect(said, label).toContain("never fails for it");
        // The two audit events.
        expect(said, label).toContain("`faq.item_updated`");
        expect(said, label).toContain(event);
        // A finding has no revision to conflict with.
        expect(operation, label).not.toContain("FAQ_VERSION_CONFLICT");
        expect(operation, label).not.toContain("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
      }
      // A merge archives nothing by itself: the publication of its version does.
      const merge = (
        operationBlock(`${prefix}/audit/findings/{finding_id}/merge`, "POST") ?? ""
      ).replace(/\s+/g, " ");
      expect(merge, prefix).toContain("nothing is archived");
      expect(merge, prefix).toContain("`merge_archive`");
    }
  });

  it("they declare their refusals in their order: 409 with the action, the reason and ids", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      for (const { action } of FIX_ACTIONS) {
        const label = `${prefix} ${action}`;
        const operation =
          operationBlock(`${prefix}/audit/findings/{finding_id}/${action}`, "POST") ?? "";
        const conflict = answerBlock(operation, "409") ?? "";
        expect(conflict, label).toContain("FAQ_INVALID_STATE");
        expect(conflict, label).toContain(`\`details.action\` \`${action}\``);
        for (const said of [
          "`details.reason`",
          "`finding_not_open`",
          "`details.state`",
          "`fix_unavailable`",
          "`pending_change`",
          "`details.item_id`",
        ]) {
          expect(conflict, `${label} ${said}`).toContain(said);
        }
        // In the order the server decides them.
        expect(conflict.indexOf("`finding_not_open`"), label).toBeLessThan(
          conflict.indexOf("`fix_unavailable`"),
        );
        expect(conflict.indexOf("`fix_unavailable`"), label).toBeLessThan(
          conflict.indexOf("`pending_change`"),
        );
        // Two people at once, and no text in a refusal.
        expect(conflict, label).toContain("one succeeds");
        expect(conflict, label).toContain("never a text");
      }
      // Only a merge compares the marks of several items, after the pending changes.
      const merge = answerBlock(
        operationBlock(`${prefix}/audit/findings/{finding_id}/merge`, "POST") ?? "",
        "409",
      );
      expect(merge, prefix).toContain("sensitive");
      expect(merge!.lastIndexOf("`fix_unavailable`"), prefix).toBeGreaterThan(
        merge!.indexOf("`pending_change`"),
      );
      const apply = answerBlock(
        operationBlock(`${prefix}/audit/findings/{finding_id}/apply`, "POST") ?? "",
        "409",
      );
      expect(apply, prefix).not.toContain("sensitive");
    }
  });

  it("their body has no field for the organization and may be absent; the staff's is the reason", () => {
    for (const { action, body, staffBody } of FIX_ACTIONS) {
      const organization =
        operationBlock(`${ORGANIZATION_PREFIX}/audit/findings/{finding_id}/${action}`, "POST") ??
        "";
      expect(organization, action).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
      expect(bodyBlock(organization), action).toContain(`$ref: "#/components/schemas/${body}"`);
      expect(organization, action).toContain("The body has no field.");
      const staff =
        operationBlock(`${STAFF_PREFIX}/audit/findings/{finding_id}/${action}`, "POST") ?? "";
      expect(staff, action).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
      expect(bodyBlock(staff), action).toContain(`$ref: "#/components/schemas/${staffBody}"`);
      expect(staff.replace(/\s+/g, " "), action).toContain(
        "The body carries `reason` and nothing else",
      );

      const component = componentBlock(body);
      expect(component, body).toMatch(/^ {6}additionalProperties: false$/m);
      expect(component, body).not.toMatch(/^ {6}properties:/m);
      const staffComponent = componentBlock(staffBody);
      expect(staffComponent, staffBody).toMatch(/^ {6}required: \[reason\]$/m);
      expect(staffComponent, staffBody).toMatch(/^ {6}additionalProperties: false$/m);
      expect(staffComponent.match(/^ {8}[a-z_]+:$/gm), staffBody).toEqual(["        reason:"]);
    }
  });

  it("the answer of the two actions is the finding and the item, each as its own route shows it", () => {
    const component = componentBlock("FaqAuditFindingAction");
    expect(component).toMatch(/^ {6}required: \[finding, item\]$/m);
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(
      /^ {8}finding:\n {10}\$ref: "#\/components\/schemas\/FaqAuditFinding"$/m,
    );
    expect(component).toMatch(/^ {8}item:\n {10}\$ref: "#\/components\/schemas\/FaqItem"$/m);
    expect(component.match(/^ {8}[a-z_]+:$/gm)).toEqual(["        finding:", "        item:"]);
  });

  it("a version shows the finding it came from and the items its publication archives", () => {
    const version = componentBlock("FaqVersion");
    for (const field of ["audit_finding_id", "merge_archive"]) {
      expect(version, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(version, field).toMatch(new RegExp(`^ {8}${field}:$`, "m"));
    }
    // Seventeen fields in all: the fifteen it had, and these two.
    expect(version.match(/^ {8}- /gm)).toHaveLength(17);
    expect(version).toMatch(
      /^ {8}audit_finding_id:\n {10}type: \[string, "null"\]\n {10}format: uuid$/m,
    );
    expect(version).toMatch(
      /^ {8}merge_archive:\n {10}type: array\n[\s\S]*\$ref: "#\/components\/schemas\/FaqVersionMergeItem"/m,
    );
    expect(version).toContain("Empty for any other version");

    const item = componentBlock("FaqVersionMergeItem");
    expect(item).toMatch(/^ {6}required: \[item_id, question, status\]$/m);
    expect(item).toMatch(/^ {6}additionalProperties: false$/m);
    expect(item).toContain("enum: [draft, in_review, published, archived]");
    expect(item).toContain("head version");
  });

  it("a publication says what it does with a merge, a return to draft that it keeps it, and a discarded change that it archives nothing", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const publish = operationBlock(`${prefix}/items/{item_id}/publish`, "POST") ?? "";
      for (const said of [
        "`merge_archive`",
        "also archives those",
        "in the order of their ids",
        "`faq.item_archived`",
        "`merged_into_item_id`",
        "already archived is skipped",
        "`archived_item_ids`",
        "`moved_questions`",
      ]) {
        expect(publish, `${prefix} ${said}`).toContain(said);
      }
      // The test questions go along, and the round is never promoted.
      expect(publish.replace(/\s+/g, " "), prefix).toContain(
        "now expects the answer of this item, and loses its last result",
      );
      expect(publish.replace(/\s+/g, " "), prefix).toContain(
        "never takes the results of its round as the last results of the test questions",
      );
      const back = operationBlock(`${prefix}/items/{item_id}/return-to-draft`, "POST") ?? "";
      expect(back.replace(/\s+/g, " "), prefix).toContain(
        "still archives its items when it is published",
      );
      const discard = operationBlock(`${prefix}/items/{item_id}/discard-change`, "POST") ?? "";
      expect(discard.replace(/\s+/g, " "), prefix).toContain(
        "A discarded version of a merge archives nothing, and the finding it came from stays `applied`",
      );
      const bulk = operationBlock(`${prefix}/items/bulk`, "POST") ?? "";
      expect(bulk.replace(/\s+/g, " "), prefix).toContain("archives the items that version names");
    }
    expect(componentBlock("FaqAuditFindingFix").replace(/\s+/g, " ")).toContain(
      "with `…/apply` for a rewrite and with `…/merge` for a merge",
    );
  });

  // ----- The conversation with the auditor -----

  it("a message to the auditor answers 202 with the message on both sides, and declares its refusals", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_MESSAGES}`, "POST") ?? "";
      const taken = answerBlock(operation, "202") ?? "";
      expect(taken, prefix).toContain('$ref: "#/components/schemas/FaqAuditMessage"');
      // Read in the conversation, never as a request.
      expect(taken, prefix).toContain("read the conversation");
      expect(operation, prefix).toContain("it is not read at `ai/requests/{request_id}`");
      const limited = answerBlock(operation, "429") ?? "";
      expect(limited, prefix).toContain("RATE_LIMITED");
      expect(limited, prefix).toContain("FAQ_AI_AUDIT_CHAT_PER_DAY");
      expect(limited, prefix).toContain("`faq-ai-audit-chat`");
      expect(limited, prefix).toContain("retry_after_seconds");
      expect(limited, prefix).toMatch(/^ {10}headers:\n {12}Retry-After:/m);
      expect(answerBlock(operation, "503") ?? "", prefix).toContain("FAQ_AI_DISABLED");
      const down = answerBlock(operation, "502") ?? "";
      expect(down, prefix).toContain("UPSTREAM_UNAVAILABLE");
      expect(down, prefix).toContain("not_queued");
      // An item named that is not the organization's.
      expect(answerBlock(operation, "404") ?? "", prefix).toContain("`item_ids`");
      // No state of an item or of a report stops a message: nothing to conflict with.
      expect(answerBlock(operation, "409"), prefix).toBeNull();
      expect(operation, prefix).not.toContain("FAQ_VERSION_CONFLICT");
      expect(operation.replace(/\s+/g, " "), prefix).toContain("recorded in no audit event");
      // What becomes of the finding an answer proposes.
      const said = operation.replace(/\s+/g, " ");
      expect(said, prefix).toContain("`origin` `chat`");
      expect(said, prefix).toContain("the answer points at that one");
      expect(said, prefix).toContain("is dropped, and the answer stays");
      expect(said, prefix).toContain("ignored the same finding before");
    }
  });

  it("a message takes the same body on both sides, with its text: the staff gives no reason", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_MESSAGES}`, "POST") ?? "";
      expect(bodyBlock(operation), prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditMessageRequest"',
      );
      expect(bodyBlock(operation), prefix).not.toContain("FaqStaff");
      // A message is its text: the body is required.
      expect(operation, prefix).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
    }
    expect(operationBlock(`${STAFF_PREFIX}${AUDIT_MESSAGES}`, "POST") ?? "").toContain(
      "the body carries no `reason`",
    );
    const component = componentBlock("FaqAuditMessageRequest");
    expect(component).toMatch(/^ {6}required: \[text\]$/m);
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(/^ {8}text: \{ type: string, minLength: 1, maxLength: 1000 \}$/m);
    expect(component).toMatch(
      /^ {8}item_ids:\n {10}type: array\n {10}maxItems: 10\n {10}items: \{ type: string, format: uuid \}$/m,
    );
    expect(component).not.toMatch(/^ {8}reason:/m);
  });

  it("the conversation is read by page on both sides, the newest first, by whoever manages the auditor", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}${AUDIT_MESSAGES}`, "GET") ?? "";
      for (const name of ["page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toMatch(new RegExp(`^ {8}- name: ${name}$`, "m"));
      }
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/FaqAuditMessagePage"',
      );
      expect(operation, prefix).toContain("the newest message first");
      expect(operation.replace(/\s+/g, " "), prefix).toContain("the answer before its question");
      // Refused by the role, on both sides.
      expect(answerBlock(operation, "403") ?? "", prefix).toContain("FORBIDDEN");
    }
    // The organization asks for `admin`, not for the role that reads the FAQ.
    const organization = operationBlock(`${ORGANIZATION_PREFIX}${AUDIT_MESSAGES}`, "GET") ?? "";
    expect(organization).toContain("organization role `admin` or above");
    expect(answerBlock(organization, "403") ?? "").toContain("below `admin`");
    expect(organization).not.toContain("`operator`");
    // The staff: the two roles that write, on this one read.
    const staff = operationBlock(`${STAFF_PREFIX}${AUDIT_MESSAGES}`, "GET") ?? "";
    expect(staff).toContain(
      "Who may call: bevox_admin and bevox_support; bevox_observer answers 403",
    );
    expect(staff).not.toContain("any staff role");
    expect(answerBlock(staff, "403") ?? "").toContain("bevox_observer");
    // Every other read of the FAQ stays open to the three staff roles.
    const otherReads = STAFF_ROUTES.filter((r) => !r.write && r.path !== AUDIT_MESSAGES);
    expect(otherReads.length).toBeGreaterThan(0);
    for (const r of otherReads) {
      const read = operationBlock(`${STAFF_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      expect(read, `${r.method} ${r.path}`).toContain("Who may call: any staff role");
    }
  });

  it("a message shows who wrote it, where it stands, its items and the finding it points at", () => {
    const component = componentBlock("FaqAuditMessage");
    const fields = [
      "id",
      "role",
      "text",
      "created_at",
      "request_id",
      "state",
      "error_code",
      "deadline_at",
      "author",
      "items",
      "finding",
    ];
    for (const field of fields) {
      expect(component, field).toMatch(new RegExp(`^ {8}- ${field}$`, "m"));
      expect(component, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    expect(component.match(/^ {8}- /gm)).toHaveLength(fields.length);
    expect(component).toMatch(/^ {6}additionalProperties: false$/m);
    expect(component).toMatch(/^ {8}role:\n {10}type: string\n {10}enum: \[user, assistant\]$/m);
    expect(component).toMatch(
      /^ {8}state:\n {10}type: string\n {10}enum: \[queued, done, failed\]$/m,
    );
    expect(component).toMatch(/^ {8}author:[\s\S]*- type: "null"/m);
    // The deadline of the request of the turn on a message of a person; null on an answer.
    expect(component).toMatch(
      /^ {8}deadline_at:\n {10}type: \[string, "null"\]\n {10}format: date-time$/m,
    );
    expect(component).toContain('$ref: "#/components/schemas/FaqAuditMessageItem"');
    expect(component).toMatch(
      /^ {8}finding:[\s\S]*\$ref: "#\/components\/schemas\/FaqAuditFinding"[\s\S]*- type: "null"/m,
    );
    // Never who is not its author, and nothing of the request but its state.
    expect(component).not.toMatch(/^ {8}(usage|organization_id|finding_id|item_ids):/m);

    const item = componentBlock("FaqAuditMessageItem");
    expect(item).toMatch(/^ {6}required: \[item_id, question, status\]$/m);
    expect(item).toMatch(/^ {6}additionalProperties: false$/m);
    expect(item).toContain("enum: [draft, in_review, published, archived]");
    // No version: a message names items, not versions of them.
    expect(item).not.toMatch(/^ {8}version_id:/m);

    const page = componentBlock("FaqAuditMessagePage");
    expect(page).toMatch(/^ {6}required: \[data, pagination\]$/m);
    expect(page).toContain('$ref: "#/components/schemas/FaqAuditMessage"');
  });

  it("the starter sets: the list and applying one, on both sides, with their answers", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const list = operationBlock(`${prefix}/starter-sets`, "GET") ?? "";
      expect(answerBlock(list, "200"), prefix).toContain(
        '$ref: "#/components/schemas/FaqStarterSetList"',
      );
      expect(list, prefix).not.toMatch(/name: page/);
      const apply = operationBlock(`${prefix}/starter-sets/{set_id}/apply`, "POST") ?? "";
      expect(apply, prefix).toContain('$ref: "#/components/parameters/FaqStarterSetId"');
      expect(answerBlock(apply, "200"), prefix).toContain(
        '$ref: "#/components/schemas/FaqStarterSetApplyResult"',
      );
      for (const status of ["404", "409"]) {
        expect(apply, `${prefix} ${status}`).toMatch(new RegExp(`^ {8}"${status}":`, "m"));
      }
      expect(apply, prefix).toContain("FAQ_ITEM_LIMIT");
      expect(apply, prefix).toContain("faq.starter_set_applied");
    }
    // The staff role that only reads reads the list; applying is of the two that write.
    const staffList = operationBlock(`${STAFF_PREFIX}/starter-sets`, "GET") ?? "";
    expect(staffList).toContain("Who may call: any staff role.");
    const staffApply = operationBlock(`${STAFF_PREFIX}/starter-sets/{set_id}/apply`, "POST") ?? "";
    expect(staffApply).toContain("bevox_observer answers 403");
    const parameter = componentBlock("FaqStarterSetId");
    expect(parameter).toContain("name: set_id");
    expect(parameter).toContain("format: uuid");
  });

  it("applying a starter set: no field for the organization, and the body may be absent; the staff's is the reason", () => {
    const organization =
      operationBlock(`${ORGANIZATION_PREFIX}/starter-sets/{set_id}/apply`, "POST") ?? "";
    expect(organization).toMatch(/^ {6}requestBody:\n {8}required: false$/m);
    expect(bodyBlock(organization)).toContain(
      '$ref: "#/components/schemas/FaqStarterSetApplyRequest"',
    );
    const staff = operationBlock(`${STAFF_PREFIX}/starter-sets/{set_id}/apply`, "POST") ?? "";
    expect(staff).toMatch(/^ {6}requestBody:\n {8}required: true$/m);
    expect(bodyBlock(staff)).toContain(
      '$ref: "#/components/schemas/FaqStaffStarterSetApplyRequest"',
    );
    const body = componentBlock("FaqStarterSetApplyRequest");
    expect(body).toMatch(/^ {6}additionalProperties: false$/m);
    expect(body).not.toMatch(/^ {6}properties:/m);
    const staffBody = componentBlock("FaqStaffStarterSetApplyRequest");
    expect(staffBody).toMatch(/^ {6}required: \[reason\]$/m);
    expect(staffBody.match(/^ {8}[a-z_]+:$/gm)).toEqual(["        reason:"]);
  });

  it("an entry of the list says whether it is suggested, and shows no item", () => {
    const entry = componentBlock("FaqStarterSetEntry");
    expect(entry).toMatch(
      /^ {6}required: \[id, name, niche, language, description, item_count, suggested\]$/m,
    );
    expect(entry).not.toMatch(/^ {8}items:/m);
    expect(entry).toMatch(/^ {6}additionalProperties: false$/m);
  });

  it("the readiness reading: on both sides, six criteria with a key of the six", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const reading = operationBlock(`${prefix}/readiness`, "GET") ?? "";
      expect(answerBlock(reading, "200"), prefix).toContain(
        '$ref: "#/components/schemas/FaqReadiness"',
      );
    }
    const readiness = componentBlock("FaqReadiness");
    expect(readiness).toMatch(/^ {6}required: \[ready, criteria\]$/m);
    expect(readiness).toMatch(/^ {10}minItems: 6$/m);
    expect(readiness).toMatch(/^ {10}maxItems: 6$/m);
    const criterion = componentBlock("FaqReadinessCriterion");
    expect(criterion).toMatch(/^ {6}required: \[key, passed, value, required\]$/m);
    expect(criterion.match(/^ {12}- [a-z_]+$/gm)?.map((line) => line.trim().slice(2))).toEqual([
      ...FAQ_READINESS_KEYS,
    ]);
  });

  it("documents knowledge_gaps as an optional field of the /complete callback", () => {
    const start = yamlLines.findIndex((line) => line === "    ExecutionCompleteCallback:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const component = yamlLines.slice(start, end).join("\n");
    expect(start).toBeGreaterThan(-1);
    expect(component).toMatch(/^ {8}knowledge_gaps:\n {10}type: array\n {10}maxItems: 5$/m);
    expect(component).toContain("required: [mode, query, best_score]");
    // Optional: not among the callback's required fields.
    expect(component).toContain("required: [response_text, sentiment, strategy, usage]");
    expect(component).toContain("never in the execution's `result_payload`");
  });

  it("keeps src/types/api.ts generated from the current contract", () => {
    const types = readFileSync(resolve(root, "src/types/api.ts"), "utf8");
    expect(types).toContain('"/api/v1/organizations/{organization_id}/faq/items"');
    expect(types).toContain('"/api/v1/staff/organizations/{organization_id}/faq/items/bulk"');
    expect(types).toContain("FaqStaffImportRequest");
    expect(types).toContain('"/api/v1/organizations/{organization_id}/faq/items/{item_id}/resync"');
    expect(types).toContain(
      '"/api/v1/staff/organizations/{organization_id}/faq/items/{item_id}/resync"',
    );
    expect(types).toContain('"/api/v1/staff/organizations/{organization_id}/faq/resync-all"');
    expect(types).not.toContain('"/api/v1/organizations/{organization_id}/faq/resync-all"');
    expect(types).toContain("FaqItemIndex");
    expect(types).toContain("unanswered_waiting");
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/ai/suggest-answer"`);
      expect(types).toContain(`"${prefix}/items/{item_id}/validate"`);
      expect(types).toContain(`"${prefix}/ai/requests/{request_id}"`);
    }
    expect(types).toContain("FaqAiRequest");
    expect(types).toContain("FaqVersionValidation");
    expect(types).toContain("asked_count: number;");
    expect(types).toContain("last_asked_at: string | null;");
    expect(types).toContain("usage_candidates: number;");
    expect(types).toContain("validated: number;");
    expect(types).toContain('sort?: "updated" | "asked";');
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/evaluation/questions"`);
      expect(types).toContain(`"${prefix}/evaluation/questions/{question_id}"`);
      expect(types).toContain(`"${prefix}/evaluation/questions/generate"`);
    }
    for (const name of [
      "FaqEvaluationQuestion",
      "FaqEvaluationQuestionPage",
      "FaqEvaluationQuestionCreate",
      "FaqEvaluationQuestionPatch",
      "FaqStaffEvaluationQuestionCreate",
      "FaqStaffEvaluationQuestionPatch",
      "FaqStaffEvaluationGenerateRequest",
      "FaqAiGenerateQuestionsResult",
      "FaqEvaluationSummary",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain('expects_now: "answer" | "handoff";');
    expect(types).toContain('kind: "suggest_answer" | "validate" | "generate_questions";');
    expect(types).toContain('result?: "passed" | "failed" | "unmeasured";');
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/evaluation/runs"`);
      expect(types).toContain(`"${prefix}/evaluation/runs/{run_id}"`);
    }
    for (const name of [
      "FaqItemConfidence",
      "FaqEvaluationLastFullRun",
      "FaqEvaluationRunRequest",
      "FaqEvaluationRun",
      "FaqEvaluationRunPage",
      "FaqEvaluationResult",
      "FaqEvaluationRunDetail",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain('mode: "full" | "review";');
    expect(types).toContain('trigger: "requested" | "generator" | "submit";');
    expect(types).toContain("content_current: boolean;");
    expect(types).toContain("results_current: boolean | null;");
    expect(types).toContain("confidence_below?: number;");
    expect(types).toContain('confidence: components["schemas"]["FaqItemConfidence"] | null;');
    expect(types).toContain("changed?: boolean;");
    for (const name of [
      "FaqPublishRequest",
      "FaqStaffPublishRequest",
      "FaqVersionEvaluation",
      "FaqEvaluationConfirmation",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain("confirm_evaluation?: boolean;");
    expect(types).toContain('evaluation: components["schemas"]["FaqVersionEvaluation"] | null;');
    expect(types).toContain(
      'evaluation: components["schemas"]["FaqEvaluationConfirmation"] | null;',
    );
    expect(types).toContain('state: "running" | "done" | "failed" | "skipped";');
    expect(types).toContain('state: "running" | "failed" | "worse" | "missing";');
    expect(types).toContain('skip: "limit" | "ai_disabled" | null;');
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/audit/runs"`);
      expect(types).toContain(`"${prefix}/audit/findings"`);
      expect(types).toContain(`"${prefix}/audit/findings/{finding_id}/ignore"`);
      expect(types).toContain(`"${prefix}/audit/findings/{finding_id}/apply"`);
      expect(types).toContain(`"${prefix}/audit/findings/{finding_id}/merge"`);
    }
    for (const name of [
      "FaqAuditSummary",
      "FaqAuditRunRequest",
      "FaqAuditRun",
      "FaqAuditRunPage",
      "FaqAuditFinding",
      "FaqAuditFindingItem",
      "FaqAuditFindingFix",
      "FaqAuditFindingPage",
      "FaqAuditFindingIgnoreRequest",
      "FaqStaffAuditFindingIgnoreRequest",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain("open_findings: number;");
    expect(types).toContain("open_contradictions: number;");
    expect(types).toContain('audit: components["schemas"]["FaqAuditSummary"];');
    expect(types).toContain('last_run: components["schemas"]["FaqAuditRun"] | null;');
    expect(types).toContain('state: "open" | "ignored" | "applied" | "outdated";');
    expect(types).toContain('severity?: "high" | "medium" | "low";');
    expect(types).toContain('fix: components["schemas"]["FaqAuditFindingFix"] | null;');
    for (const name of [
      "FaqVersionMergeItem",
      "FaqAuditFindingApplyRequest",
      "FaqAuditFindingMergeRequest",
      "FaqAuditFindingAction",
      "FaqStaffAuditFindingApplyRequest",
      "FaqStaffAuditFindingMergeRequest",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain("audit_finding_id: string | null;");
    expect(types).toContain('merge_archive: components["schemas"]["FaqVersionMergeItem"][];');
    expect(types).toContain('finding: components["schemas"]["FaqAuditFinding"];');
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/audit/messages"`);
    }
    for (const name of [
      "FaqAuditMessageRequest",
      "FaqAuditMessage",
      "FaqAuditMessageItem",
      "FaqAuditMessagePage",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
    expect(types).toContain('role: "user" | "assistant";');
    expect(types).toContain('finding: components["schemas"]["FaqAuditFinding"] | null;');
    expect(types).toContain('items: components["schemas"]["FaqAuditMessageItem"][];');
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(types).toContain(`"${prefix}/starter-sets"`);
      expect(types).toContain(`"${prefix}/starter-sets/{set_id}/apply"`);
      expect(types).toContain(`"${prefix}/readiness"`);
    }
    for (const name of [
      "FaqStarterSetEntry",
      "FaqStarterSetList",
      "FaqStarterSetApplyRequest",
      "FaqStaffStarterSetApplyRequest",
      "FaqStarterSetApplyLine",
      "FaqStarterSetApplyResult",
      "FaqReadinessCriterion",
      "FaqReadiness",
    ]) {
      expect(types, name).toContain(`${name}: `);
    }
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format drifts. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
/** Resolves intersections (`allOf` in the contract), so two spellings of one shape compare equal. */
type Flat<T> = T extends readonly (infer U)[]
  ? Flat<U>[]
  : T extends object
    ? { [K in keyof T]: Flat<T[K]> }
    : T;
type Same<A, B> = Equal<Flat<A>, Flat<B>>;
type Api = components["schemas"];

/** A staff write's body: the organization's, plus the reason (distributed over a union). */
type WithReason<T> = T extends unknown ? T & { reason: string } : never;

/**
 * An import's envelope, whatever an entry of `items` is: the server takes any
 * value there and judges each line alone, while the contract says what a
 * line that is accepted looks like (`FaqItemCreate`).
 */
type ImportEnvelope<T> = T extends { items: unknown } ? Omit<T, "items"> & { items: unknown[] } : T;
type ImportEntry<T> = T extends { items: readonly (infer E)[] } ? E : never;

/** The query of the list as the contract declares it, without the page. */
type OrganizationListQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/items"]["get"]["parameters"]["query"]
>;
type StaffListQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/items"]["get"]["parameters"]["query"]
>;
type ListFilters<T> = Omit<T, "page" | "per_page">;

type CreateInput = z.input<typeof faqItemCreateSchema>;
type ImportInput = z.input<typeof faqImportSchema>;

/** The query of the list of test questions as the contract declares it, on both sides. */
type OrganizationQuestionQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/evaluation/questions"]["get"]["parameters"]["query"]
>;
type StaffQuestionQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/evaluation/questions"]["get"]["parameters"]["query"]
>;
/** The filters as the service receives them: a yes or no of the query string is read as one. */
type QuestionFilters = z.output<typeof faqEvaluationQuestionListQuerySchema>;
type QuestionCreateInput = z.input<typeof faqEvaluationQuestionCreateSchema>;
type QuestionPatchInput = z.input<typeof faqEvaluationQuestionPatchSchema>;

/** The query of the list of items as the service receives it: a number of the query string is read as one. */
type ItemFilters = z.output<typeof faqListQuerySchema>;
/** The query of the list of rounds as the contract declares it, on both sides. */
type OrganizationRunListQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/evaluation/runs"]["get"]["parameters"]["query"]
>;
type StaffRunListQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/evaluation/runs"]["get"]["parameters"]["query"]
>;
/** What the read of one round takes from the query, on both sides. */
type OrganizationRunQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/evaluation/runs/{run_id}"]["get"]["parameters"]["query"]
>;
type StaffRunQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/evaluation/runs/{run_id}"]["get"]["parameters"]["query"]
>;
/** What the harness says of one question, without the id: what a result of a round shows of it. */
type HarnessEntry = Omit<AiEvaluateResultEntry, "question_id">;
/** The body of a publication as the contract declares it under each prefix. */
type OrganizationPublishBody =
  paths["/api/v1/organizations/{organization_id}/faq/items/{item_id}/publish"]["post"]["requestBody"]["content"]["application/json"];
type StaffPublishBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/items/{item_id}/publish"]["post"]["requestBody"]["content"]["application/json"];
/** The body of every other transition, under each prefix. */
type OrganizationSubmitBody =
  paths["/api/v1/organizations/{organization_id}/faq/items/{item_id}/submit"]["post"]["requestBody"]["content"]["application/json"];
type StaffSubmitBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/items/{item_id}/submit"]["post"]["requestBody"]["content"]["application/json"];
/** One item's result of a bulk action. */
type BulkItemResult = Api["FaqBulkResult"]["results"][number];
/** The query of the list of findings as the contract declares it, on both sides. */
type OrganizationFindingQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/findings"]["get"]["parameters"]["query"]
>;
type StaffFindingQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/findings"]["get"]["parameters"]["query"]
>;
/** The query of the list of reports: the page, and nothing else. */
type OrganizationAuditRunQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/runs"]["get"]["parameters"]["query"]
>;
/** The body of the two writes of the auditor as the contract declares it under each prefix. */
type OrganizationAuditRunBody = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/runs"]["post"]["requestBody"]
>["content"]["application/json"];
type StaffAuditRunBody = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/runs"]["post"]["requestBody"]
>["content"]["application/json"];
type OrganizationIgnoreBody = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/findings/{finding_id}/ignore"]["post"]["requestBody"]
>["content"]["application/json"];
type StaffIgnoreBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/findings/{finding_id}/ignore"]["post"]["requestBody"]["content"]["application/json"];
/** The body of the two actions on the fix of a finding, and their answer, under each prefix. */
type OrganizationApplyBody = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/findings/{finding_id}/apply"]["post"]["requestBody"]
>["content"]["application/json"];
type StaffApplyBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/findings/{finding_id}/apply"]["post"]["requestBody"]["content"]["application/json"];
type OrganizationMergeBody = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/findings/{finding_id}/merge"]["post"]["requestBody"]
>["content"]["application/json"];
type StaffMergeBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/findings/{finding_id}/merge"]["post"]["requestBody"]["content"]["application/json"];
type OrganizationApplyAnswer =
  paths["/api/v1/organizations/{organization_id}/faq/audit/findings/{finding_id}/apply"]["post"]["responses"]["200"]["content"]["application/json"];
type StaffMergeAnswer =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/findings/{finding_id}/merge"]["post"]["responses"]["200"]["content"]["application/json"];
/** The conversation with the auditor: the body of a message, its answer and the page, under each prefix. */
type OrganizationMessageBody =
  paths["/api/v1/organizations/{organization_id}/faq/audit/messages"]["post"]["requestBody"]["content"]["application/json"];
type StaffMessageBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/messages"]["post"]["requestBody"]["content"]["application/json"];
type OrganizationMessageAnswer =
  paths["/api/v1/organizations/{organization_id}/faq/audit/messages"]["post"]["responses"]["202"]["content"]["application/json"];
type StaffMessageAnswer =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/messages"]["post"]["responses"]["202"]["content"]["application/json"];
type OrganizationMessagePage =
  paths["/api/v1/organizations/{organization_id}/faq/audit/messages"]["get"]["responses"]["200"]["content"]["application/json"];
type StaffMessagePage =
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/messages"]["get"]["responses"]["200"]["content"]["application/json"];
/** The query of the conversation: the page, and nothing else. */
type OrganizationMessageQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/audit/messages"]["get"]["parameters"]["query"]
>;
type StaffMessageQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/faq/audit/messages"]["get"]["parameters"]["query"]
>;

/** The starter sets and the readiness reading, under each prefix. */
type OrganizationStarterSetList =
  paths["/api/v1/organizations/{organization_id}/faq/starter-sets"]["get"]["responses"]["200"]["content"]["application/json"];
type StaffStarterSetList =
  paths["/api/v1/staff/organizations/{organization_id}/faq/starter-sets"]["get"]["responses"]["200"]["content"]["application/json"];
type OrganizationApplyStarterBody = NonNullable<
  paths["/api/v1/organizations/{organization_id}/faq/starter-sets/{set_id}/apply"]["post"]["requestBody"]
>["content"]["application/json"];
type StaffApplyStarterBody =
  paths["/api/v1/staff/organizations/{organization_id}/faq/starter-sets/{set_id}/apply"]["post"]["requestBody"]["content"]["application/json"];
type OrganizationApplyStarterAnswer =
  paths["/api/v1/organizations/{organization_id}/faq/starter-sets/{set_id}/apply"]["post"]["responses"]["200"]["content"]["application/json"];
type StaffApplyStarterAnswer =
  paths["/api/v1/staff/organizations/{organization_id}/faq/starter-sets/{set_id}/apply"]["post"]["responses"]["200"]["content"]["application/json"];
type OrganizationReadiness =
  paths["/api/v1/organizations/{organization_id}/faq/readiness"]["get"]["responses"]["200"]["content"]["application/json"];
type StaffReadiness =
  paths["/api/v1/staff/organizations/{organization_id}/faq/readiness"]["get"]["responses"]["200"]["content"]["application/json"];

// Whole formats: a field added, removed, renamed, retyped or made nullable on
// one side only breaks the build.
export type FaqContractAssertions = [
  // Answers.
  Expect<Same<Api["FaqVersion"], z.infer<typeof FaqVersionSchema>>>,
  Expect<Same<Api["FaqItem"], z.infer<typeof FaqItemSchema>>>,
  Expect<Same<Api["FaqItemIndex"], z.infer<typeof FaqItemIndexSchema>>>,
  Expect<Same<Api["FaqItemSummary"], z.infer<typeof FaqItemSummarySchema>>>,
  Expect<Same<Api["FaqItemPage"], z.infer<typeof FaqItemPageSchema>>>,
  Expect<Same<Api["FaqVersionList"], z.infer<typeof FaqVersionListSchema>>>,
  Expect<Same<Api["FaqCategories"], z.infer<typeof FaqCategoriesSchema>>>,
  Expect<Same<Api["FaqSummary"], z.infer<typeof FaqSummarySchema>>>,
  Expect<Same<Api["FaqImportResult"], z.infer<typeof FaqImportResultSchema>>>,
  Expect<Same<Api["FaqBulkResult"], z.infer<typeof FaqBulkResultSchema>>>,
  Expect<Same<Api["FaqResyncAllResult"], z.infer<typeof FaqResyncAllResultSchema>>>,
  // A version's validation, and a request that calls a model with its results.
  Expect<Same<Api["FaqVersionValidation"], z.infer<typeof FaqVersionValidationSchema>>>,
  Expect<Same<Api["FaqValidationFinding"], z.infer<typeof FaqValidationFindingSchema>>>,
  Expect<Same<Api["FaqAiRequest"], z.infer<typeof FaqAiRequestSchema>>>,
  Expect<Same<Api["FaqAiUsage"], z.infer<typeof FaqAiUsageSchema>>>,
  Expect<Same<Api["FaqAiSuggestAnswerResult"], z.infer<typeof FaqAiSuggestAnswerResultSchema>>>,
  Expect<Same<Api["FaqAiValidateResult"], z.infer<typeof FaqAiValidateResultSchema>>>,
  // Request bodies of the organization routes.
  Expect<Same<Api["FaqItemCreate"], CreateInput>>,
  Expect<Same<Api["FaqItemPatch"], z.input<typeof faqItemPatchSchema>>>,
  Expect<Same<Api["FaqBaseRevision"], z.input<typeof faqBaseRevisionSchema>>>,
  Expect<Same<ImportEnvelope<Api["FaqImportRequest"]>, ImportEnvelope<ImportInput>>>,
  Expect<Same<ImportEntry<Api["FaqImportRequest"]>, CreateInput>>,
  Expect<Same<Api["FaqBulkRequest"], z.input<typeof faqBulkSchema>>>,
  // A resync's body has no field: an empty closed object on both sides.
  Expect<Same<Api["FaqResyncRequest"], z.input<typeof faqResyncSchema>>>,
  Expect<Same<Api["FaqResyncRequest"], Record<string, never>>>,
  // The two requests that call a model: the same body for the organization
  // and for the staff, with no reason. A validation's body has no field.
  Expect<Same<Api["FaqAiSuggestAnswerRequest"], z.input<typeof faqAiSuggestAnswerSchema>>>,
  Expect<Same<Api["FaqAiValidateRequest"], z.input<typeof faqAiValidateSchema>>>,
  Expect<Same<Api["FaqAiValidateRequest"], Record<string, never>>>,
  // Request bodies of the staff routes: the same, plus the reason.
  Expect<Same<Api["FaqStaffItemCreate"], WithReason<CreateInput>>>,
  Expect<Same<Api["FaqStaffItemPatch"], WithReason<z.input<typeof faqItemPatchSchema>>>>,
  Expect<Same<Api["FaqStaffBaseRevision"], WithReason<z.input<typeof faqBaseRevisionSchema>>>>,
  Expect<
    Same<ImportEnvelope<Api["FaqStaffImportRequest"]>, WithReason<ImportEnvelope<ImportInput>>>
  >,
  Expect<Same<ImportEntry<Api["FaqStaffImportRequest"]>, CreateInput>>,
  Expect<Same<Api["FaqStaffBulkRequest"], WithReason<z.input<typeof faqBulkSchema>>>>,
  // A staff resync's body: the reason, and no field of the route's own.
  Expect<Same<Api["FaqStaffResyncRequest"], z.input<typeof staffReasonSchema>>>,
  // What the module records about the search copy is what an answer can show.
  Expect<Same<Api["FaqItemIndex"]["state"], FaqIndexState>>,
  Expect<Same<NonNullable<Api["FaqItemIndex"]["error"]>, FaqIndexError>>,
  Expect<Same<Api["FaqItemSummary"]["index_state"], FaqIndexState>>,
  // Every reason the harness can give for the failure of an index request is
  // one an item can show.
  Expect<KnowledgeIndexErrorCode extends FaqIndexError ? true : false>,
  // What the module records about a request that calls a model is what an
  // answer can show; every code the harness can fail one with is among them.
  // Only the kinds a person asks for: a triage is never shown.
  Expect<Same<Api["FaqAiRequest"]["kind"], FaqAiAskedKind>>,
  Expect<Same<Api["FaqAiRequest"]["state"], FaqAiState>>,
  Expect<Same<NonNullable<Api["FaqAiRequest"]["error_code"]>, FaqAiErrorCode>>,
  Expect<KnowledgeResultErrorCode extends FaqAiErrorCode ? true : false>,
  Expect<Same<Api["FaqVersionValidation"]["state"], FaqValidationState>>,

  // The query of the list, on both sides: the filters and the order.
  Expect<Same<ListFilters<OrganizationListQuery>, ItemFilters>>,
  Expect<Same<ListFilters<StaffListQuery>, ItemFilters>>,
  Expect<Same<NonNullable<OrganizationListQuery["sort"]>, FaqListSort>>,
  // What the harness answers is what the routes show: a result the contract
  // of the harness accepts fits the backend's own format, field by field.
  Expect<AiSuggestAnswerResult extends Api["FaqAiSuggestAnswerResult"] ? true : false>,
  Expect<AiValidateResult extends Api["FaqAiValidateResult"] ? true : false>,
  Expect<KnowledgeUsage extends Api["FaqAiUsage"] ? true : false>,

  // The test questions of the evaluation: the answers.
  Expect<Same<Api["FaqEvaluationQuestion"], z.infer<typeof FaqEvaluationQuestionSchema>>>,
  Expect<Same<Api["FaqEvaluationLastResult"], z.infer<typeof FaqEvaluationLastResultSchema>>>,
  Expect<Same<Api["FaqEvaluationQuestionPage"], z.infer<typeof FaqEvaluationQuestionPageSchema>>>,
  Expect<Same<Api["FaqEvaluationSummary"], z.infer<typeof FaqEvaluationSummarySchema>>>,
  Expect<Same<Api["FaqSummary"]["evaluation"], z.infer<typeof FaqEvaluationSummarySchema>>>,
  // What a generation produced, as a request shows it and as the module keeps it.
  Expect<
    Same<Api["FaqAiGenerateQuestionsResult"], z.infer<typeof FaqAiGenerateQuestionsResultSchema>>
  >,
  Expect<Same<Api["FaqAiGenerateQuestionsResult"], FaqGenerationApplied>>,
  // The bodies of the organization routes. A generation's has no field.
  Expect<Same<Api["FaqEvaluationQuestionCreate"], QuestionCreateInput>>,
  Expect<Same<Api["FaqEvaluationQuestionPatch"], QuestionPatchInput>>,
  Expect<Same<Api["FaqEvaluationGenerateRequest"], z.input<typeof faqEvaluationGenerateSchema>>>,
  Expect<Same<Api["FaqEvaluationGenerateRequest"], Record<string, never>>>,
  // The bodies of the staff routes: the same, plus the reason, the generation's included.
  Expect<Same<Api["FaqStaffEvaluationQuestionCreate"], WithReason<QuestionCreateInput>>>,
  Expect<Same<Api["FaqStaffEvaluationQuestionPatch"], WithReason<QuestionPatchInput>>>,
  Expect<Same<Api["FaqStaffEvaluationGenerateRequest"], z.input<typeof staffReasonSchema>>>,
  // The filters of the list, on both sides.
  Expect<Same<ListFilters<OrganizationQuestionQuery>, QuestionFilters>>,
  Expect<Same<ListFilters<StaffQuestionQuery>, QuestionFilters>>,
  // What the module's rules name is what an answer can show.
  Expect<Same<Api["FaqEvaluationQuestion"]["expectation"], FaqEvaluationExpectation>>,
  Expect<Same<Api["FaqEvaluationQuestion"]["origin"], FaqEvaluationOrigin>>,
  Expect<Same<Api["FaqEvaluationQuestion"]["expects_now"], FaqEvaluationExpect>>,
  Expect<Same<Api["FaqEvaluationLastResult"]["outcome"], FaqEvaluationOutcome>>,
  Expect<Same<NonNullable<OrganizationQuestionQuery["result"]>, FaqEvaluationResultFilter>>,

  // The rounds of the evaluation: the answers.
  Expect<Same<Api["FaqEvaluationRun"], z.infer<typeof FaqEvaluationRunSchema>>>,
  Expect<Same<Api["FaqEvaluationRunPage"], z.infer<typeof FaqEvaluationRunPageSchema>>>,
  Expect<Same<Api["FaqEvaluationResult"], z.infer<typeof FaqEvaluationResultSchema>>>,
  Expect<Same<Api["FaqEvaluationRunDetail"], z.infer<typeof FaqEvaluationRunDetailSchema>>>,
  Expect<Same<Api["FaqEvaluationLastFullRun"], z.infer<typeof FaqEvaluationLastFullRunSchema>>>,
  // The confidence of an item, as an answer shows it and as the rules compute it.
  Expect<Same<Api["FaqItemConfidence"], z.infer<typeof FaqItemConfidenceSchema>>>,
  Expect<Same<Api["FaqItemConfidence"], FaqItemConfidence>>,
  Expect<Same<Api["FaqItem"]["confidence"], Api["FaqItemSummary"]["confidence"]>>,
  // Asking for a round: a body with no field, the same for the organization and for the staff.
  Expect<Same<Api["FaqEvaluationRunRequest"], z.input<typeof faqEvaluationRunRequestSchema>>>,
  Expect<Same<Api["FaqEvaluationRunRequest"], Record<string, never>>>,
  // The filter of the list of rounds and what the read of one takes, on both sides.
  Expect<
    Same<ListFilters<OrganizationRunListQuery>, z.output<typeof faqEvaluationRunListQuerySchema>>
  >,
  Expect<Same<ListFilters<StaffRunListQuery>, z.output<typeof faqEvaluationRunListQuerySchema>>>,
  Expect<Same<OrganizationRunQuery, z.output<typeof faqEvaluationRunQuerySchema>>>,
  Expect<Same<StaffRunQuery, z.output<typeof faqEvaluationRunQuerySchema>>>,
  // What the module's rules name is what a round and a result can show.
  Expect<Same<Api["FaqEvaluationRun"]["mode"], FaqEvaluationMode>>,
  Expect<Same<NonNullable<OrganizationRunListQuery["mode"]>, FaqEvaluationMode>>,
  Expect<Same<Api["FaqEvaluationRun"]["trigger"], FaqEvaluationTrigger>>,
  Expect<Same<Api["FaqEvaluationRun"]["state"], FaqAiState>>,
  Expect<Same<NonNullable<Api["FaqEvaluationRun"]["error_code"]>, FaqAiErrorCode>>,
  Expect<Same<Api["FaqEvaluationRun"]["requested_by"]["type"], FaqAuthorType>>,
  Expect<Same<Api["FaqEvaluationRun"]["usage"], Api["FaqAiRequest"]["usage"]>>,
  Expect<Same<Api["FaqEvaluationResult"]["expect"], FaqEvaluationExpect>>,
  Expect<Same<NonNullable<Api["FaqEvaluationResult"]["outcome"]>, FaqEvaluationOutcome>>,
  Expect<Same<NonNullable<Api["FaqEvaluationResult"]["handoff_cause"]>, FaqEvaluationHandoffCause>>,
  Expect<Same<Api["FaqEvaluationResult"]["question"]["expectation"], FaqEvaluationExpectation>>,
  // What the harness says of a question is what a result shows of it, field by field.
  Expect<HarnessEntry extends Pick<Api["FaqEvaluationResult"], keyof HarnessEntry> ? true : false>,

  // The evaluation of a change. The body of a publication: the revision and the
  // confirmation, with the staff's reason on its side; the other transitions keep theirs.
  Expect<Same<Api["FaqPublishRequest"], z.input<typeof faqPublishSchema>>>,
  Expect<Same<Api["FaqStaffPublishRequest"], WithReason<z.input<typeof faqPublishSchema>>>>,
  Expect<Same<OrganizationPublishBody, Api["FaqPublishRequest"]>>,
  Expect<Same<StaffPublishBody, Api["FaqStaffPublishRequest"]>>,
  Expect<Same<OrganizationSubmitBody, Api["FaqBaseRevision"]>>,
  Expect<Same<StaffSubmitBody, Api["FaqStaffBaseRevision"]>>,
  // What a version shows of its evaluation, as an answer shows it and as the rules compute it.
  Expect<Same<Api["FaqVersionEvaluation"], z.infer<typeof FaqVersionEvaluationSchema>>>,
  Expect<Same<Api["FaqVersion"]["evaluation"], Api["FaqVersionEvaluation"] | null>>,
  Expect<Same<Api["FaqVersionEvaluation"]["state"], FaqVersionEvaluationState>>,
  Expect<Same<NonNullable<Api["FaqVersionEvaluation"]["skip"]>, FaqEvaluationSkip>>,
  Expect<Same<NonNullable<Api["FaqVersionEvaluation"]["error_code"]>, FaqAiErrorCode>>,
  Expect<
    Same<Omit<Api["FaqVersionEvaluation"], "error_code">, Omit<FaqVersionEvaluation, "error_code">>
  >,
  // What a publication asks to be confirmed: the details of the refusal, and
  // what a bulk publish says of an item it refused.
  Expect<Same<Api["FaqEvaluationConfirmation"], z.infer<typeof FaqEvaluationConfirmationSchema>>>,
  Expect<Same<Api["FaqEvaluationConfirmation"], FaqPublishRefusal>>,
  Expect<Same<Api["FaqEvaluationConfirmation"]["state"], FaqPublishGateState>>,
  Expect<Same<BulkItemResult["evaluation"], Api["FaqEvaluationConfirmation"] | null>>,

  // The auditor: the answers.
  Expect<Same<Api["FaqAuditRun"], z.infer<typeof FaqAuditRunSchema>>>,
  Expect<Same<Api["FaqAuditRunPage"], z.infer<typeof FaqAuditRunPageSchema>>>,
  Expect<Same<Api["FaqAuditFinding"], z.infer<typeof FaqAuditFindingSchema>>>,
  Expect<Same<Api["FaqAuditFindingItem"], z.infer<typeof FaqAuditFindingItemSchema>>>,
  Expect<Same<Api["FaqAuditFindingFix"], z.infer<typeof FaqAuditFindingFixSchema>>>,
  Expect<Same<Api["FaqAuditFindingPage"], z.infer<typeof FaqAuditFindingPageSchema>>>,
  Expect<Same<Api["FaqAuditSummary"], z.infer<typeof FaqAuditSummarySchema>>>,
  Expect<Same<Api["FaqSummary"]["audit"], z.infer<typeof FaqAuditSummarySchema>>>,
  Expect<Same<Api["FaqItem"]["open_findings"], Api["FaqItemSummary"]["open_findings"]>>,
  // Asking for a report: a body with no field, the same for the organization and for the staff.
  Expect<Same<Api["FaqAuditRunRequest"], z.input<typeof faqAuditRunRequestSchema>>>,
  Expect<Same<Api["FaqAuditRunRequest"], Record<string, never>>>,
  Expect<Same<OrganizationAuditRunBody, Api["FaqAuditRunRequest"]>>,
  Expect<Same<StaffAuditRunBody, Api["FaqAuditRunRequest"]>>,
  // Setting a finding aside: no field for the organization, the reason alone for the staff.
  Expect<Same<Api["FaqAuditFindingIgnoreRequest"], z.input<typeof faqAuditFindingIgnoreSchema>>>,
  Expect<Same<Api["FaqAuditFindingIgnoreRequest"], Record<string, never>>>,
  Expect<Same<Api["FaqStaffAuditFindingIgnoreRequest"], z.input<typeof staffReasonSchema>>>,
  Expect<Same<OrganizationIgnoreBody, Api["FaqAuditFindingIgnoreRequest"]>>,
  Expect<Same<StaffIgnoreBody, Api["FaqStaffAuditFindingIgnoreRequest"]>>,
  // The filters of the list of findings, on both sides; the list of reports takes the page only.
  Expect<
    Same<ListFilters<OrganizationFindingQuery>, z.output<typeof faqAuditFindingListQuerySchema>>
  >,
  Expect<Same<ListFilters<StaffFindingQuery>, z.output<typeof faqAuditFindingListQuerySchema>>>,
  Expect<Same<ListFilters<OrganizationAuditRunQuery>, Record<never, never>>>,
  // What the module's rules name is what a report and a finding can show.
  Expect<Same<Api["FaqAuditRun"]["state"], FaqAiState>>,
  Expect<Same<NonNullable<Api["FaqAuditRun"]["error_code"]>, FaqAiErrorCode>>,
  Expect<Same<Api["FaqAuditRun"]["requested_by"]["type"], FaqAuthorType>>,
  Expect<Same<Api["FaqAuditRun"]["requested_by"], Api["FaqEvaluationRun"]["requested_by"]>>,
  // A report shows its deadline as a round shows its own.
  Expect<Same<Api["FaqAuditRun"]["deadline_at"], Api["FaqEvaluationRun"]["deadline_at"]>>,
  Expect<Same<Api["FaqAuditFinding"]["type"], FaqAuditFindingType>>,
  Expect<Same<Api["FaqAuditFinding"]["severity"], FaqAuditSeverity>>,
  Expect<Same<Api["FaqAuditFinding"]["state"], FaqAuditFindingState>>,
  Expect<Same<Api["FaqAuditFinding"]["origin"], FaqAuditFindingOrigin>>,
  Expect<Same<Api["FaqAuditFindingFix"]["kind"], FaqAuditFixKind>>,
  Expect<Same<Api["FaqAuditFindingItem"]["status"], Api["FaqItemSummary"]["status"]>>,
  Expect<Same<NonNullable<Api["FaqAuditFinding"]["state_changed_by"]>["type"], FaqAuthorType>>,
  Expect<Same<NonNullable<OrganizationFindingQuery["state"]>, FaqAuditFindingState>>,
  // What the harness says of a finding is what a finding shows of it.
  Expect<AiAuditFinding["type"] extends Api["FaqAuditFinding"]["type"] ? true : false>,
  Expect<AiAuditFinding["severity"] extends Api["FaqAuditFinding"]["severity"] ? true : false>,

  // The fix of a finding. What a version shows of the finding it came from
  // and of the items its publication archives.
  Expect<Same<Api["FaqVersionMergeItem"], z.infer<typeof FaqVersionMergeItemSchema>>>,
  Expect<Same<Api["FaqVersion"]["merge_archive"], Api["FaqVersionMergeItem"][]>>,
  Expect<Same<Api["FaqVersion"]["audit_finding_id"], string | null>>,
  Expect<Same<Api["FaqVersionMergeItem"]["status"], Api["FaqItemSummary"]["status"]>>,
  // The answer of the two actions: the finding and the item, on both sides.
  Expect<Same<Api["FaqAuditFindingAction"], z.infer<typeof FaqAuditFindingActionSchema>>>,
  Expect<Same<Api["FaqAuditFindingAction"]["finding"], Api["FaqAuditFinding"]>>,
  Expect<Same<Api["FaqAuditFindingAction"]["item"], Api["FaqItem"]>>,
  Expect<Same<OrganizationApplyAnswer, Api["FaqAuditFindingAction"]>>,
  Expect<Same<StaffMergeAnswer, Api["FaqAuditFindingAction"]>>,
  // Their bodies: no field for the organization, the reason alone for the staff.
  Expect<Same<Api["FaqAuditFindingApplyRequest"], z.input<typeof faqAuditFindingApplySchema>>>,
  Expect<Same<Api["FaqAuditFindingApplyRequest"], Record<string, never>>>,
  Expect<Same<Api["FaqAuditFindingMergeRequest"], z.input<typeof faqAuditFindingMergeSchema>>>,
  Expect<Same<Api["FaqAuditFindingMergeRequest"], Record<string, never>>>,
  Expect<Same<Api["FaqStaffAuditFindingApplyRequest"], z.input<typeof staffReasonSchema>>>,
  Expect<Same<Api["FaqStaffAuditFindingMergeRequest"], z.input<typeof staffReasonSchema>>>,
  Expect<Same<OrganizationApplyBody, Api["FaqAuditFindingApplyRequest"]>>,
  Expect<Same<StaffApplyBody, Api["FaqStaffAuditFindingApplyRequest"]>>,
  Expect<Same<OrganizationMergeBody, Api["FaqAuditFindingMergeRequest"]>>,
  Expect<Same<StaffMergeBody, Api["FaqStaffAuditFindingMergeRequest"]>>,

  // The conversation with the auditor: the answers.
  Expect<Same<Api["FaqAuditMessage"], z.infer<typeof FaqAuditMessageSchema>>>,
  Expect<Same<Api["FaqAuditMessageItem"], z.infer<typeof FaqAuditMessageItemSchema>>>,
  Expect<Same<Api["FaqAuditMessagePage"], z.infer<typeof FaqAuditMessagePageSchema>>>,
  Expect<Same<OrganizationMessageAnswer, Api["FaqAuditMessage"]>>,
  Expect<Same<StaffMessageAnswer, Api["FaqAuditMessage"]>>,
  Expect<Same<OrganizationMessagePage, Api["FaqAuditMessagePage"]>>,
  Expect<Same<StaffMessagePage, Api["FaqAuditMessagePage"]>>,
  // A message: the same body for the organization and for the staff, with no reason.
  Expect<Same<Api["FaqAuditMessageRequest"], z.input<typeof faqAuditMessageSchema>>>,
  Expect<Same<OrganizationMessageBody, Api["FaqAuditMessageRequest"]>>,
  Expect<Same<StaffMessageBody, Api["FaqAuditMessageRequest"]>>,
  // The conversation takes the page only, on both sides.
  Expect<Same<ListFilters<OrganizationMessageQuery>, Record<never, never>>>,
  Expect<Same<ListFilters<StaffMessageQuery>, Record<never, never>>>,
  // What the module's rules name is what a message can show.
  Expect<Same<Api["FaqAuditMessage"]["role"], FaqAuditMessageRole>>,
  Expect<Same<Api["FaqAuditMessage"]["state"], FaqAiState>>,
  Expect<Same<NonNullable<Api["FaqAuditMessage"]["error_code"]>, FaqAiErrorCode>>,
  Expect<Same<NonNullable<Api["FaqAuditMessage"]["author"]>["type"], FaqAuthorType>>,
  Expect<Same<NonNullable<Api["FaqAuditMessage"]["author"]>, Api["FaqAuditRun"]["requested_by"]>>,
  Expect<Same<Api["FaqAuditMessage"]["finding"], Api["FaqAuditFinding"] | null>>,
  Expect<Same<Api["FaqAuditMessage"]["items"], Api["FaqAuditMessageItem"][]>>,
  // The deadline of the request of the turn, on a message of a person; null on an answer.
  Expect<Same<Api["FaqAuditMessage"]["deadline_at"], string | null>>,
  Expect<Same<Api["FaqAuditMessageItem"]["status"], Api["FaqItemSummary"]["status"]>>,
  // An item of a message is shown as an item the publication of a merge archives is.
  Expect<Same<Api["FaqAuditMessageItem"], Api["FaqVersionMergeItem"]>>,

  // The starter sets: the list, applying one and what it did.
  Expect<Same<Api["FaqStarterSetEntry"], z.infer<typeof FaqStarterSetEntrySchema>>>,
  Expect<Same<Api["FaqStarterSetList"], z.infer<typeof FaqStarterSetListSchema>>>,
  Expect<Same<Api["FaqStarterSetApplyResult"], z.infer<typeof FaqStarterSetApplyResultSchema>>>,
  Expect<Same<Api["FaqStarterSetApplyLine"], Api["FaqStarterSetApplyResult"]["lines"][number]>>,
  Expect<Same<OrganizationStarterSetList, Api["FaqStarterSetList"]>>,
  Expect<Same<StaffStarterSetList, Api["FaqStarterSetList"]>>,
  Expect<Same<OrganizationApplyStarterAnswer, Api["FaqStarterSetApplyResult"]>>,
  Expect<Same<StaffApplyStarterAnswer, Api["FaqStarterSetApplyResult"]>>,
  // Applying: a body with no field for the organization; the reason for the staff.
  Expect<Same<Api["FaqStarterSetApplyRequest"], z.input<typeof faqStarterSetApplySchema>>>,
  Expect<Same<Api["FaqStarterSetApplyRequest"], Record<string, never>>>,
  Expect<Same<Api["FaqStaffStarterSetApplyRequest"], z.input<typeof staffReasonSchema>>>,
  Expect<Same<OrganizationApplyStarterBody, Api["FaqStarterSetApplyRequest"]>>,
  Expect<Same<StaffApplyStarterBody, Api["FaqStaffStarterSetApplyRequest"]>>,
  // The readiness reading, as an answer shows it and as the rules compute it.
  Expect<Same<Api["FaqReadiness"], z.infer<typeof FaqReadinessSchema>>>,
  Expect<Same<Api["FaqReadinessCriterion"], z.infer<typeof FaqReadinessCriterionSchema>>>,
  Expect<Same<Api["FaqReadinessCriterion"]["key"], FaqReadinessKey>>,
  Expect<Same<Api["FaqReadiness"], FaqReadiness>>,
  Expect<Same<OrganizationReadiness, Api["FaqReadiness"]>>,
  Expect<Same<StaffReadiness, Api["FaqReadiness"]>>,
];
