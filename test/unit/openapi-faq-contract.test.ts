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
  AiSuggestAnswerResult,
  AiValidateResult,
  KnowledgeIndexErrorCode,
  KnowledgeResultErrorCode,
  KnowledgeUsage,
} from "@/integration/knowledge-messages.schema.js";
import type {
  FaqAiAskedKind,
  FaqAiErrorCode,
  FaqAiState,
  FaqIndexError,
  FaqIndexState,
  FaqListSort,
  FaqValidationState,
} from "@/modules/faq/policy.js";
import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import type {
  faqAiSuggestAnswerSchema,
  faqAiValidateSchema,
  FaqAiRequestSchema,
  FaqAiSuggestAnswerResultSchema,
  FaqAiUsageSchema,
  FaqAiValidateResultSchema,
  FaqBulkResultSchema,
  faqBaseRevisionSchema,
  faqBulkSchema,
  FaqCategoriesSchema,
  faqImportSchema,
  FaqImportResultSchema,
  faqItemCreateSchema,
  FaqItemIndexSchema,
  FaqItemPageSchema,
  faqItemPatchSchema,
  FaqItemSchema,
  FaqItemSummarySchema,
  faqListQuerySchema,
  FaqResyncAllResultSchema,
  faqResyncSchema,
  FaqSummarySchema,
  FaqValidationFindingSchema,
  FaqVersionListSchema,
  FaqVersionSchema,
  FaqVersionValidationSchema,
} from "@/modules/faq/schemas.js";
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

/** The two requests that call a language model: taken now, answered later. */
const AI_POSTS = ["/ai/suggest-answer", "/items/:item_id/validate"];
const isAiPost = (route: FaqRoute) => route.method === "POST" && AI_POSTS.includes(route.path);

/** The success status of a route: 201 for the creation, 202 for a request that calls a model, 200 otherwise. */
const successOf = (route: FaqRoute) => {
  if (route.method === "POST" && route.path === "/items") return "201";
  return isAiPost(route) ? "202" : "200";
};

/** Every route the staff has: the table, and what only the staff has. */
const STAFF_ROUTES: readonly FaqRoute[] = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES];

const sides = [
  { side: "organization", prefix: ORGANIZATION_PREFIX, routes: FAQ_ROUTES },
  { side: "staff", prefix: STAFF_PREFIX, routes: STAFF_ROUTES },
] as const;

describe("openapi contract — FAQ routes", () => {
  it("has the nineteen routes to check, and the one only the staff has", () => {
    expect(FAQ_ROUTES).toHaveLength(19);
    expect(FAQ_STAFF_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /resync-all"]);
    expect(FAQ_ROUTES.filter(isAiPost)).toHaveLength(2);
  });

  it("is contract 1.20.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.20\.0$/m);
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

  it("lists FAQ_AI_DISABLED among the error codes", () => {
    const start = yamlLines.findIndex((line) => line === "    Error:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    expect(yamlLines.slice(start, end).join("\n")).toMatch(/^ {16}- FAQ_AI_DISABLED$/m);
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

  it("a request never shows a triage: the kinds are the two a person asks for", () => {
    const component = componentBlock("FaqAiRequest");
    expect(component).toMatch(
      /^ {8}kind:\n {10}type: string\n {10}enum: \[suggest_answer, validate\]$/m,
    );
    expect(component).not.toContain("triage");
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      expect(pathBlock(`${prefix}/ai/requests/{request_id}`) ?? "", prefix).not.toContain("triage");
    }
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
  Expect<Same<ListFilters<OrganizationListQuery>, ListFilters<z.input<typeof faqListQuerySchema>>>>,
  Expect<Same<ListFilters<StaffListQuery>, ListFilters<z.input<typeof faqListQuerySchema>>>>,
  Expect<Same<NonNullable<OrganizationListQuery["sort"]>, FaqListSort>>,
  // What the harness answers is what the routes show: a result the contract
  // of the harness accepts fits the backend's own format, field by field.
  Expect<AiSuggestAnswerResult extends Api["FaqAiSuggestAnswerResult"] ? true : false>,
  Expect<AiValidateResult extends Api["FaqAiValidateResult"] ? true : false>,
  Expect<KnowledgeUsage extends Api["FaqAiUsage"] ? true : false>,
];
