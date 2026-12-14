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

import type { KnowledgeIndexErrorCode } from "@/integration/knowledge-messages.schema.js";
import type { FaqIndexError, FaqIndexState } from "@/modules/faq/policy.js";
import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import type {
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
  FaqResyncAllResultSchema,
  faqResyncSchema,
  FaqSummarySchema,
  FaqVersionListSchema,
  FaqVersionSchema,
} from "@/modules/faq/schemas.js";
import type { staffReasonSchema } from "@/modules/organizations/staff.schemas.js";
import type { components } from "@/types/api.js";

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

/** The success status of a route: 201 for the creation, 200 otherwise. */
const successOf = (route: FaqRoute) =>
  route.method === "POST" && route.path === "/items" ? "201" : "200";

/** Every route the staff has: the table, and what only the staff has. */
const STAFF_ROUTES: readonly FaqRoute[] = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES];

const sides = [
  { side: "organization", prefix: ORGANIZATION_PREFIX, routes: FAQ_ROUTES },
  { side: "staff", prefix: STAFF_PREFIX, routes: STAFF_ROUTES },
] as const;

describe("openapi contract — FAQ routes", () => {
  it("has the sixteen routes to check, and the one only the staff has", () => {
    expect(FAQ_ROUTES).toHaveLength(16);
    expect(FAQ_STAFF_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /resync-all"]);
  });

  it("is contract 1.19.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.19\.0$/m);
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
        const other = successOf(r) === "201" ? "200" : "201";
        expect(answerBlock(operation, other), label).toBeNull();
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
          if (side === "staff") expect(ref, label).toMatch(/^FaqStaff/);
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
];
