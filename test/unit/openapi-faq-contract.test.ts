/**
 * Contract test of the FAQ routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`FAQ_ROUTES`) is declared under both
 *    prefixes, the organization's and the staff's, with its method;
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

import { FAQ_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import type {
  FaqBulkResultSchema,
  faqBaseRevisionSchema,
  faqBulkSchema,
  FaqCategoriesSchema,
  faqImportSchema,
  FaqImportResultSchema,
  faqItemCreateSchema,
  FaqItemPageSchema,
  faqItemPatchSchema,
  FaqItemSchema,
  FaqItemSummarySchema,
  FaqSummarySchema,
  FaqVersionListSchema,
  FaqVersionSchema,
} from "@/modules/faq/schemas.js";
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

const sides = [
  { side: "organization", prefix: ORGANIZATION_PREFIX },
  { side: "staff", prefix: STAFF_PREFIX },
] as const;

describe("openapi contract — FAQ routes", () => {
  it("has the fifteen routes to check", () => {
    expect(FAQ_ROUTES).toHaveLength(15);
  });

  for (const { side, prefix } of sides) {
    it(`declares every route under the ${side} prefix, with its method`, () => {
      const missing = FAQ_ROUTES.filter(
        (r) => operationBlock(`${prefix}${contractPath(r.path)}`, r.method) === null,
      ).map((r) => `${r.method} ${prefix}${contractPath(r.path)}`);
      expect(missing).toEqual([]);
    });

    it(`answers every ${side} route with a Faq component, and only its success status`, () => {
      for (const r of FAQ_ROUTES) {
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
      for (const r of FAQ_ROUTES) {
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
      sides.flatMap(({ prefix }) => FAQ_ROUTES.map((r) => `${prefix}${contractPath(r.path)}`)),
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
    for (const r of FAQ_ROUTES) {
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
    ]) {
      expect(yaml, name).toMatch(new RegExp(`^ {4}${name}:\\s*$`, "m"));
    }
  });

  it("keeps src/types/api.ts generated from the current contract", () => {
    const types = readFileSync(resolve(root, "src/types/api.ts"), "utf8");
    expect(types).toContain('"/api/v1/organizations/{organization_id}/faq/items"');
    expect(types).toContain('"/api/v1/staff/organizations/{organization_id}/faq/items/bulk"');
    expect(types).toContain("FaqStaffImportRequest");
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
  Expect<Same<Api["FaqItemSummary"], z.infer<typeof FaqItemSummarySchema>>>,
  Expect<Same<Api["FaqItemPage"], z.infer<typeof FaqItemPageSchema>>>,
  Expect<Same<Api["FaqVersionList"], z.infer<typeof FaqVersionListSchema>>>,
  Expect<Same<Api["FaqCategories"], z.infer<typeof FaqCategoriesSchema>>>,
  Expect<Same<Api["FaqSummary"], z.infer<typeof FaqSummarySchema>>>,
  Expect<Same<Api["FaqImportResult"], z.infer<typeof FaqImportResultSchema>>>,
  Expect<Same<Api["FaqBulkResult"], z.infer<typeof FaqBulkResultSchema>>>,
  // Request bodies of the organization routes.
  Expect<Same<Api["FaqItemCreate"], CreateInput>>,
  Expect<Same<Api["FaqItemPatch"], z.input<typeof faqItemPatchSchema>>>,
  Expect<Same<Api["FaqBaseRevision"], z.input<typeof faqBaseRevisionSchema>>>,
  Expect<Same<ImportEnvelope<Api["FaqImportRequest"]>, ImportEnvelope<ImportInput>>>,
  Expect<Same<ImportEntry<Api["FaqImportRequest"]>, CreateInput>>,
  Expect<Same<Api["FaqBulkRequest"], z.input<typeof faqBulkSchema>>>,
  // Request bodies of the staff routes: the same, plus the reason.
  Expect<Same<Api["FaqStaffItemCreate"], WithReason<CreateInput>>>,
  Expect<Same<Api["FaqStaffItemPatch"], WithReason<z.input<typeof faqItemPatchSchema>>>>,
  Expect<Same<Api["FaqStaffBaseRevision"], WithReason<z.input<typeof faqBaseRevisionSchema>>>>,
  Expect<
    Same<ImportEnvelope<Api["FaqStaffImportRequest"]>, WithReason<ImportEnvelope<ImportInput>>>
  >,
  Expect<Same<ImportEntry<Api["FaqStaffImportRequest"]>, CreateInput>>,
  Expect<Same<Api["FaqStaffBulkRequest"], WithReason<z.input<typeof faqBulkSchema>>>>,
];
