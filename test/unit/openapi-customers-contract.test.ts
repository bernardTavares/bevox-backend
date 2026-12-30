/**
 * Contract test of the customers' routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`CUSTOMER_ROUTES`) is declared under the
 *    organization prefix, with its method, and the contract declares no other
 *    there; the staff has no customers route;
 *  - the three older reads without an organization in the path
 *    (`CUSTOMER_LOGIN_READS`) are declared too: a login only, the same module,
 *    the minimum of their rule; and so is the one older write beside them
 *    (`CUSTOMER_LOGIN_WRITES`), of a fact;
 *  - every success answer points at a `Customer*` component, with the status
 *    the route answers, and no customers path answers a free object;
 *  - every POST and PATCH declares its body, a `Customer*` component; a GET
 *    declares none;
 *  - the routes list the login, the embed access token and the partner key,
 *    name their minimum role (the one of `CUSTOMERS_MINIMUM`) and the module
 *    `customers`, and the creation and the change carry the
 *    `Idempotency-Key` parameter; the search, a read in a POST, does not;
 *  - the refusals: the revision conflict of a change, the same 404 for a
 *    customer that is not the organization's;
 *  - personal data: a line of a list has the name and the end of the phone
 *    and nothing else, a search term travels in a body and is repeated by no
 *    answer, and the audit events carry ids and the names of fields;
 *  - compile time: the zod wire formats of src/modules/customers/schemas.ts
 *    and the contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { CUSTOMERS_MINIMUM, CUSTOMERS_MODULE } from "@/modules/customers/policy.js";
import {
  CUSTOMER_LOGIN_READS,
  CUSTOMER_LOGIN_WRITES,
  CUSTOMER_ROUTES,
  type CustomerRoute,
} from "@/modules/customers/route-table.js";
import {
  CUSTOMERS_LOGIN_PREFIX,
  CUSTOMERS_ORGANIZATION_PREFIX,
} from "@/modules/customers/routes.js";
import {
  CUSTOMER_APPOINTMENTS_PER_PAGE,
  CUSTOMER_APPOINTMENTS_PER_PAGE_MAX,
  type CustomerAppointmentPageSchema,
  type CustomerAppointmentSchema,
  type customerAppointmentsQuerySchema,
  type CustomerCardSchema,
  type customerCreateSchema,
  type CustomerExportSchema,
  type CustomerFactListSchema,
  type CustomerFactSchema,
  type customerListQuerySchema,
  type CustomerPageSchema,
  type customerPatchSchema,
  type CustomerProfileSchema,
  type customerSearchSchema,
  type CustomerSummarySchema,
  CUSTOMERS_PER_PAGE,
  CUSTOMERS_PER_PAGE_MAX,
} from "@/modules/customers/schemas.js";
import { ERROR_CODES } from "@/shared/errors.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/customers";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/customers";

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (r: CustomerRoute) => `${PREFIX}${contractPath(r.path)}`;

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

/** The text of one component schema. */
function componentBlock(name: string): string {
  const start = yamlLines.findIndex((line) => line === `    ${name}:`);
  expect(start, name).toBeGreaterThan(-1);
  const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
  return yamlLines.slice(start, end).join("\n");
}

/** The names of the properties a component declares at its first level. */
function propertiesOf(name: string): string[] {
  const lines = componentBlock(name).split("\n");
  const start = lines.findIndex((line) => line === "      properties:");
  expect(start, name).toBeGreaterThan(-1);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,6}\S/.test(line)) break;
    const match = /^ {8}([a-z_]+):/.exec(line);
    if (match) names.push(match[1]!);
  }
  return names;
}

/** The names of the query parameters an operation declares. */
const queryOf = (operation: string) =>
  [...operation.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]);

const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const label = (r: CustomerRoute) => `${r.method} ${r.path || "(none)"}`;
const operationOf = (r: CustomerRoute) => operationBlock(pathOf(r), r.method) ?? "";

/** The success status of a route: 201 for a customer created, 200 otherwise. */
const successOf = (r: CustomerRoute) => (r.method === "POST" && r.path === "" ? "201" : "200");

/** The component each route answers, and the one of its body. */
const FORMATS: Record<string, { answer: string; body?: string }> = {
  "GET (none)": { answer: "CustomerPage" },
  "POST /search": { answer: "CustomerPage", body: "CustomerSearch" },
  "POST (none)": { answer: "CustomerCard", body: "CustomerCreate" },
  "GET /:id": { answer: "CustomerCard" },
  "PATCH /:id": { answer: "CustomerCard", body: "CustomerPatch" },
  "GET /:id/appointments": { answer: "CustomerAppointmentPage" },
};

/** The line of `CUSTOMERS_MINIMUM` each route takes its minimum from. */
const ACTION: Record<string, keyof typeof CUSTOMERS_MINIMUM> = {
  "GET (none)": "read",
  "POST /search": "search",
  "POST (none)": "create",
  "GET /:id": "read",
  "PATCH /:id": "update",
  "GET /:id/appointments": "appointments",
};

describe("openapi contract — customers routes", () => {
  it("has the six routes to check, under the prefix the server mounts", () => {
    expect(CUSTOMER_ROUTES).toHaveLength(6);
    expect(CUSTOMER_ROUTES.map(label).sort()).toEqual(Object.keys(FORMATS).sort());
    expect(contractPath(CUSTOMERS_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("is contract 1.34.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.34\.0$/m);
  });

  it("declares every route with its method", () => {
    const missing = CUSTOMER_ROUTES.filter((r) => operationBlock(pathOf(r), r.method) === null).map(
      (r) => `${r.method} ${pathOf(r)}`,
    );
    expect(missing).toEqual([]);
  });

  it("declares no customers operation that no route serves, and none for the staff", () => {
    const served = CUSTOMER_ROUTES.map((r) => `${r.method} ${pathOf(r)}`);
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/customers(\/\S*)?):$/.exec(
        line,
      )?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    expect(declared.sort()).toEqual(served.sort());
    expect(yamlLines.filter((line) => line.startsWith(`  ${STAFF_PREFIX}`))).toEqual([]);
  });

  it("answers every route with its Customer component, and only its success status", () => {
    for (const r of CUSTOMER_ROUTES) {
      const success = answerBlock(operationOf(r), successOf(r));
      expect(success, label(r)).toContain(
        `$ref: "#/components/schemas/${FORMATS[label(r)]!.answer}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== successOf(r))) {
        expect(answerBlock(operationOf(r), other), `${label(r)} ${other}`).toBeNull();
      }
    }
  });

  it("declares a body on every POST and on the PATCH, a Customer component, and on no GET", () => {
    for (const r of CUSTOMER_ROUTES) {
      const operation = operationOf(r);
      const body = FORMATS[label(r)]!.body;
      expect(body !== undefined, label(r)).toBe(r.method === "POST" || r.method === "PATCH");
      if (body) {
        expect(operation, label(r)).toContain("requestBody:\n        required: true");
        expect(operation.slice(operation.indexOf("requestBody:")), label(r)).toContain(
          `$ref: "#/components/schemas/${body}"`,
        );
      } else {
        expect(operation, label(r)).not.toMatch(/^ {6}requestBody:/m);
      }
    }
  });

  it("answers no free object on any customers path of the table", () => {
    for (const r of CUSTOMER_ROUTES) {
      const operation = operationOf(r);
      expect(operation, label(r)).not.toContain("additionalProperties: true");
      expect(operation, label(r)).not.toContain("GenericResource");
      expect(operation, label(r)).not.toContain("ResourceList");
    }
  });

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of CUSTOMER_ROUTES) {
      const operation = operationOf(r);
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      // The per-key limit of the partner key.
      expect(operation, label(r)).toMatch(/^ {8}"429":/m);
      expect(operation, label(r)).toMatch(/^ {8}"401":/m);
    }
  });

  it("puts the Idempotency-Key parameter on the creation and the change, and only there", () => {
    for (const r of CUSTOMER_ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write);
      expect(r.write, label(r)).toBe(label(r) === "POST (none)" || label(r) === "PATCH /:id");
      const badRequest = text(answerBlock(operationOf(r), "400"));
      expect(badRequest.includes("no `Idempotency-Key`"), label(r)).toBe(r.write);
    }
    // The search is a read that travels in a body: it says so.
    const search = text(operationBlock(`${PREFIX}/search`, "POST"));
    expect(search).toContain("It is a read: it writes nothing, takes no `Idempotency-Key`");
  });

  it("names the minimum role of every route, the one the rules give, and the module", () => {
    expect(CUSTOMERS_MODULE).toBe("customers");
    for (const r of CUSTOMER_ROUTES) {
      expect(r.minimum, label(r)).toBe(CUSTOMERS_MINIMUM[ACTION[label(r)]!]);
      // Every route of the customers asks the front desk's role, and no more.
      expect(r.minimum, label(r)).toBe("operator");
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain("organization role `operator` or above");
      expect(operation, label(r)).toContain(
        "each only with the `customers` module in its effective access",
      );
      expect(operation, label(r)).toContain("a login's role is checked first");
      // The 403 answer names what each refusal carries.
      expect(forbidden, label(r)).toContain("below `operator` (`details.required_role`)");
      expect(forbidden, label(r)).toContain(
        "a Bevox login or a partner's person does not have the `customers` module (`details.module`)",
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
      expect(operation, label(r)).not.toContain("organization role `admin` or above");
    }
  });

  it("answers a customer that is not the organization's as one that does not exist", () => {
    for (const r of CUSTOMER_ROUTES) {
      const notFound = text(answerBlock(operationOf(r), "404"));
      expect(notFound, label(r)).toContain("(`NOT_FOUND`)");
      expect(notFound.includes("The customer is not the organization's"), label(r)).toBe(
        r.path.includes(":id"),
      );
      expect(text(answerBlock(operationOf(r), "400")), label(r)).toContain(
        "a path id that is no UUID",
      );
    }
    const card = text(operationBlock(`${PREFIX}/{id}`, "GET"));
    expect(card).toContain(
      "A customer of another organization, a deleted one and one that does not exist answer the same 404",
    );
    expect(text(operationBlock(`${PREFIX}/search`, "POST"))).toContain(
      "A customer of another organization is never found",
    );
  });

  it("declares the revision conflict on the change, and on no other route", () => {
    for (const r of CUSTOMER_ROUTES) {
      const conflict = answerBlock(operationOf(r), "409");
      expect(conflict !== null, label(r)).toBe(r.method === "PATCH");
      if (conflict === null) continue;
      expect(conflict).toContain("CUSTOMER_VERSION_CONFLICT");
      expect(conflict).toContain("`details.current_revision`");
      expect(conflict).toContain("`details.customer_id`");
    }
    expect(componentBlock("CustomerPatch")).toMatch(/^ {6}required: \[base_revision\]$/m);
    expect(componentBlock("CustomerPatch")).toContain(
      "base_revision: { type: integer, minimum: 1 }",
    );
    expect(componentBlock("CustomerPatch")).toMatch(/^ {6}minProperties: 2$/m);
    expect(propertiesOf("CustomerCard")).toContain("revision");
    const patch = text(operationBlock(`${PREFIX}/{id}`, "PATCH"));
    expect(patch).toContain("A change that changes nothing writes nothing");
    expect(text(answerBlock(operationBlock(`${PREFIX}/{id}`, "PATCH") ?? "", "400"))).toContain(
      "no field besides `base_revision`",
    );
    expect(text(operationBlock(PREFIX, "POST"))).toContain("Creates a customer, at revision 1");
  });

  it("lists CUSTOMER_VERSION_CONFLICT among the error codes, in the contract and in the code", () => {
    expect(componentBlock("Error")).toMatch(/^ {16}- CUSTOMER_VERSION_CONFLICT$/m);
    expect(ERROR_CODES).toContain("CUSTOMER_VERSION_CONFLICT");
  });

  it("a line of a list has the name and the end of the phone, and nothing else", () => {
    expect(propertiesOf("CustomerSummary")).toEqual(["id", "full_name", "phone_tail"]);
    expect(componentBlock("CustomerSummary")).toMatch(
      /^ {6}required: \[id, full_name, phone_tail\]$/m,
    );
    expect(componentBlock("CustomerSummary")).toContain("pattern: '^\\d{4}$'");
    expect(componentBlock("CustomerSummary")).not.toMatch(/^ {8}\w*(mail|notes|primary)\w*:/m);
    expect(componentBlock("CustomerPage")).toContain(
      '$ref: "#/components/schemas/CustomerSummary"',
    );
    expect(propertiesOf("CustomerPage")).toEqual(["data", "pagination"]);
    expect(text(operationBlock(PREFIX, "GET"))).toContain("by name (ignoring case)");
    expect(text(operationBlock(`${PREFIX}/search`, "POST"))).toContain("The same page as the list");
    expect(text(operationBlock(PREFIX, "GET"))).toContain(
      "never the whole phone, the e-mail or the notes, which only the card has",
    );
    expect(text(operationBlock(PREFIX, "GET"))).toContain("A deleted customer is not listed");
    // Only the card has the contact and the notes.
    expect(propertiesOf("CustomerCard")).toEqual([
      "id",
      "organization_id",
      "full_name",
      "preferred_name",
      "primary_phone",
      "channel_phone",
      "primary_email",
      "notes_internal",
      "ai_opt_out",
      "status",
      "revision",
    ]);
  });

  it("the channel's phone is on the card, read only, and stands in for the card's in a line", () => {
    expect(text(componentBlock("CustomerCard"))).toContain(
      "`channel_phone` is read only: no request takes it",
    );
    for (const name of ["CustomerCreate", "CustomerPatch", "CustomerSummary", "CustomerSearch"]) {
      expect(propertiesOf(name), name).not.toContain("channel_phone");
    }
    expect(text(componentBlock("CustomerSummary"))).toContain(
      "when the card has none, of its channel's (`channel_phone`)",
    );
    expect(text(operationBlock(`${PREFIX}/search`, "POST"))).toContain(
      "the phone of the card or the one of its channel",
    );
  });

  it("the appointments: the newest first, the cancelled ones too, at the business's time", () => {
    const operation = operationBlock(`${PREFIX}/{id}/appointments`, "GET") ?? "";
    expect(queryOf(operation)).toEqual(["page", "per_page"]);
    expect(operation).toContain(
      `schema: { type: integer, minimum: 1, maximum: ${CUSTOMER_APPOINTMENTS_PER_PAGE_MAX}, default: ${CUSTOMER_APPOINTMENTS_PER_PAGE} }`,
    );
    for (const said of [
      "the newest first (by start)",
      "the cancelled ones included",
      "in the business's time zone",
      "answer the same 404",
    ]) {
      expect(text(operation), said).toContain(said);
    }
    // Names, and no contact, no note and no reason.
    expect(propertiesOf("CustomerAppointment")).toEqual([
      "id",
      "date",
      "start_time",
      "service_name",
      "professional_name",
      "status",
    ]);
  });

  it("the three older reads: a login only, the module, and an admin for the export", () => {
    const answers = {
      profile: "CustomerProfile",
      facts: "CustomerFactList",
      export: "CustomerExport",
    };
    const minimums = { profile: "operator", facts: "operator", export: "admin" };
    expect(CUSTOMER_LOGIN_READS.map((r) => `${r.method} ${r.path} ${r.write}`)).toEqual(
      Object.keys(answers).map((name) => `GET /:id/${name} false`),
    );
    for (const r of CUSTOMER_LOGIN_READS) {
      const name = r.path.replace("/:id/", "") as keyof typeof answers;
      const operation = operationBlock(
        contractPath(`${CUSTOMERS_LOGIN_PREFIX}${r.path}`),
        r.method,
      );
      expect(r.minimum, name).toBe(minimums[name]);
      expect(answerBlock(operation ?? "", "200"), name).toContain(
        `$ref: "#/components/schemas/${answers[name]}"`,
      );
      expect(operation, name).toContain("- clerkBearer: []");
      expect(operation, name).not.toMatch(/- (embedAccess|partnerKey|staffBearer): \[\]/);
      expect(text(operation), name).toContain(
        `a Bevox login with the organization role \`${minimums[name]}\` or above and the \`customers\` module`,
      );
      expect(text(answerBlock(operation ?? "", "403")), name).toContain(
        `below \`${minimums[name]}\` (\`details.required_role\`)`,
      );
    }
  });

  it("the older write of a fact: a login only, the module, an operator, and its key", () => {
    expect(
      CUSTOMER_LOGIN_WRITES.map((r) => `${r.method} ${r.path} ${r.minimum} ${r.write}`),
    ).toEqual(["POST /:id/facts operator true"]);
    expect(CUSTOMER_LOGIN_WRITES[0]!.minimum).toBe(CUSTOMERS_MINIMUM.add_fact);
    const operation = operationBlock(contractPath(`${CUSTOMERS_LOGIN_PREFIX}/:id/facts`), "POST");
    expect(operation).not.toBeNull();
    // A login only: no partner key, no embed access token, no staff token.
    expect(operation).toContain("- clerkBearer: []");
    expect(operation).not.toMatch(/- (embedAccess|partnerKey|staffBearer): \[\]/);
    expect(text(operation)).toContain(
      "a Bevox login with the organization role `operator` or above and the `customers` module",
    );
    expect(text(operation)).toContain(
      "A partner key and an embed access token are not taken here: 401.",
    );
    expect(text(operation)).toContain("the `organization_id` claim of the login's token");
    const forbidden = text(answerBlock(operation ?? "", "403"));
    expect(forbidden).toContain("below `operator` (`details.required_role`)");
    expect(forbidden).toContain("does not have the `customers` module (`details.module`)");
    expect(forbidden).toContain("`ORGANIZATION_DISABLED`");
    // A write: it carries the key, and says what a repeat does.
    expect(operation).toContain('$ref: "#/components/parameters/IdempotencyKey"');
    expect(text(answerBlock(operation ?? "", "400"))).toContain("no `Idempotency-Key`");
    expect(text(operation)).toContain("adds nothing again");
    expect(answerBlock(operation ?? "", "201")).not.toBeNull();
    expect(text(answerBlock(operation ?? "", "404"))).toContain(
      "The customer is not the organization's (`NOT_FOUND`)",
    );
    // The tag no longer says that the write asks nothing.
    const tag = text(
      yamlLines
        .slice(yamlLines.indexOf("  - name: customers"), yamlLines.indexOf("  - name: harness"))
        .join("\n"),
    );
    expect(tag).toContain(
      "`POST /api/v1/customers/{id}/facts`, asks the same: a Bevox login, the `customers` module and the role `operator`",
    );
    expect(tag).not.toContain("is as it was");
  });

  it("the list takes a page from the address, and the search everything from its body", () => {
    const list = operationBlock(PREFIX, "GET") ?? "";
    expect(queryOf(list)).toEqual(["page", "per_page"]);
    expect(list).toContain(
      `schema: { type: integer, minimum: 1, maximum: ${CUSTOMERS_PER_PAGE_MAX}, default: ${CUSTOMERS_PER_PAGE} }`,
    );
    expect(text(list)).toContain("It takes no search term");
    const paged = ["", "/:id/appointments"];
    for (const r of CUSTOMER_ROUTES.filter((route) => !paged.includes(route.path))) {
      expect(queryOf(operationOf(r)), label(r)).toEqual([]);
    }
    expect(propertiesOf("CustomerSearch")).toEqual(["q", "page", "per_page"]);
    expect(componentBlock("CustomerSearch")).toMatch(/^ {6}required: \[q\]$/m);
    expect(componentBlock("CustomerSearch")).toContain(
      "q: { type: string, minLength: 2, maxLength: 80 }",
    );
    expect(componentBlock("CustomerSearch")).toContain(
      `per_page: { type: integer, minimum: 1, maximum: ${CUSTOMERS_PER_PAGE_MAX}, default: ${CUSTOMERS_PER_PAGE} }`,
    );
  });

  it("says how a term finds a customer, and that it is repeated nowhere", () => {
    const search = text(operationBlock(`${PREFIX}/search`, "POST"));
    expect(search).toContain("matches a customer whose name contains it, ignoring case");
    expect(search).toContain(
      "when it has three digits or more, whose phone's digits contain its digits",
    );
    expect(search).toContain("a name or a phone never goes in an address");
    expect(search).toContain("its term is written to no log line, audit event or error");
    expect(text(answerBlock(operationBlock(`${PREFIX}/search`, "POST") ?? "", "400"))).toContain(
      "The answer does not repeat `q`",
    );
  });

  it("bounds a customer's fields, and leaves the two older ones in the bodies", () => {
    for (const name of ["CustomerCreate", "CustomerPatch"]) {
      const block = componentBlock(name);
      expect(block, name).toContain("full_name: { type: string, minLength: 1, maxLength: 200 }");
      expect(block, name).toMatch(
        /primary_phone: \{ type: (string|\[string, "null"\]), maxLength: 40 \}/,
      );
      expect(block, name).toMatch(
        /primary_email: \{ type: (string|\[string, "null"\]), format: email, maxLength: 320 \}/,
      );
      expect(block, name).toMatch(
        /notes_internal: \{ type: (string|\[string, "null"\]), maxLength: 8000 \}/,
      );
      expect(block, name).toMatch(
        /preferred_name: \{ type: (string|\[string, "null"\]), maxLength: 120 \}/,
      );
    }
    expect(componentBlock("CustomerCreate")).toMatch(/^ {6}required: \[full_name\]$/m);
    expect(propertiesOf("CustomerCreate")).not.toContain("ai_opt_out");
    expect(propertiesOf("CustomerPatch")).toContain("ai_opt_out");
    expect(text(operationBlock(PREFIX, "POST"))).toContain("Two customers may have the same phone");
  });

  it("says that every write is recorded with ids and the names of the fields, never their values", () => {
    const create = text(operationBlock(PREFIX, "POST"));
    expect(create).toContain("Recorded as `customer.created`, with the id only");
    const patch = text(operationBlock(`${PREFIX}/{id}`, "PATCH"));
    expect(patch).toContain("Recorded as `customer.updated`");
    expect(patch).toContain("with the names of the fields changed, never their values");
  });

  it("declares the customers formats of the table as closed components", () => {
    for (const name of [
      "CustomerSummary",
      "CustomerPage",
      "CustomerSearch",
      "CustomerCard",
      "CustomerCreate",
      "CustomerPatch",
      "CustomerAppointment",
      "CustomerAppointmentPage",
      "CustomerFact",
      "CustomerFactList",
      "CustomerProfile",
      "CustomerExport",
    ]) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
    }
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format drifts. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
/** Resolves intersections, so two spellings of one shape compare equal. */
type Flat<T> = T extends readonly (infer U)[]
  ? Flat<U>[]
  : T extends object
    ? { [K in keyof T]: Flat<T[K]> }
    : T;
type Same<A, B> = Equal<Flat<A>, Flat<B>>;
type Api = components["schemas"];
type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
/** Whether a format has none of the keys. */
type Without<T, K extends string> = Extract<keyof T, K> extends never ? true : false;

type Collection = paths["/api/v1/organizations/{organization_id}/customers"];
type Search = paths["/api/v1/organizations/{organization_id}/customers/search"];
type One = paths["/api/v1/organizations/{organization_id}/customers/{id}"];

type History = paths["/api/v1/organizations/{organization_id}/customers/{id}/appointments"];
type HistoryAnswer = Json<History["get"]["responses"]["200"]>;
type HistoryQuery = NonNullable<History["get"]["parameters"]["query"]>;
type ProfileAnswer = Json<paths["/api/v1/customers/{id}/profile"]["get"]["responses"]["200"]>;
type FactsAnswer = Json<paths["/api/v1/customers/{id}/facts"]["get"]["responses"]["200"]>;
type ExportAnswer = Json<paths["/api/v1/customers/{id}/export"]["get"]["responses"]["200"]>;

type ListAnswer = Json<Collection["get"]["responses"]["200"]>;
type SearchAnswer = Json<Search["post"]["responses"]["200"]>;
type SearchBody = Json<NonNullable<Search["post"]["requestBody"]>>;
type CreateAnswer = Json<Collection["post"]["responses"]["201"]>;
type CreateBody = Json<NonNullable<Collection["post"]["requestBody"]>>;
type ReadAnswer = Json<One["get"]["responses"]["200"]>;
type PatchAnswer = Json<One["patch"]["responses"]["200"]>;
type PatchBody = Json<NonNullable<One["patch"]["requestBody"]>>;
type ListQuery = NonNullable<Collection["get"]["parameters"]["query"]>;
/** The list's page as the zod query reads it. */
type ZodListQuery = z.input<typeof customerListQuerySchema>;

export type CustomersContractAssertions = [
  // Answers.
  Expect<Same<Api["CustomerSummary"], z.infer<typeof CustomerSummarySchema>>>,
  Expect<Same<Api["CustomerPage"], z.infer<typeof CustomerPageSchema>>>,
  Expect<Same<Api["CustomerCard"], z.infer<typeof CustomerCardSchema>>>,
  Expect<Same<ListAnswer, Api["CustomerPage"]>>,
  Expect<Same<SearchAnswer, Api["CustomerPage"]>>,
  Expect<Same<CreateAnswer, Api["CustomerCard"]>>,
  Expect<Same<ReadAnswer, Api["CustomerCard"]>>,
  Expect<Same<PatchAnswer, Api["CustomerCard"]>>,
  Expect<Same<Api["CustomerAppointment"], z.infer<typeof CustomerAppointmentSchema>>>,
  Expect<Same<HistoryAnswer, z.infer<typeof CustomerAppointmentPageSchema>>>,
  Expect<Same<keyof HistoryQuery, keyof z.input<typeof customerAppointmentsQuerySchema>>>,
  Expect<Same<Api["CustomerFact"], z.infer<typeof CustomerFactSchema>>>,
  Expect<Same<FactsAnswer, z.infer<typeof CustomerFactListSchema>>>,
  Expect<Same<ProfileAnswer, z.infer<typeof CustomerProfileSchema>>>,
  Expect<Same<ExportAnswer, z.infer<typeof CustomerExportSchema>>>,
  // Bodies.
  Expect<Same<Api["CustomerCreate"], z.input<typeof customerCreateSchema>>>,
  Expect<Same<Api["CustomerPatch"], z.input<typeof customerPatchSchema>>>,
  // The generated type of a body with defaults is the body after its defaults.
  Expect<Same<Api["CustomerSearch"], z.output<typeof customerSearchSchema>>>,
  Expect<Equal<keyof z.input<typeof customerSearchSchema>, "q" | "page" | "per_page">>,
  Expect<Same<CreateBody, Api["CustomerCreate"]>>,
  Expect<Same<PatchBody, Api["CustomerPatch"]>>,
  Expect<Same<SearchBody, Api["CustomerSearch"]>>,
  // The list's page.
  Expect<Same<keyof ListQuery, keyof ZodListQuery>>,
  // A line of a list: the name and the end of the phone, and never the contact.
  Expect<Equal<keyof Api["CustomerSummary"], "id" | "full_name" | "phone_tail">>,
  Expect<Equal<Api["CustomerSummary"]["phone_tail"], string | null>>,
  Expect<Without<Api["CustomerSummary"], "primary_phone" | "primary_email" | "notes_internal">>,
  Expect<Equal<ListAnswer["data"][number], Api["CustomerSummary"]>>,
  Expect<Equal<SearchAnswer["data"][number], Api["CustomerSummary"]>>,
  // The card has the contact, the notes and the revision a change sends back.
  Expect<Equal<Api["CustomerCard"]["primary_phone"], string | null>>,
  Expect<Equal<Api["CustomerCard"]["channel_phone"], string | null>>,
  Expect<Without<Api["CustomerCreate"], "channel_phone">>,
  Expect<Without<Api["CustomerPatch"], "channel_phone">>,
  Expect<Equal<Api["CustomerCard"]["revision"], number>>,
  Expect<Equal<Api["CustomerPatch"]["base_revision"], number>>,
  // A search has a term and a page: nothing else travels with it.
  Expect<Equal<keyof Api["CustomerSearch"], "q" | "page" | "per_page">>,
];
