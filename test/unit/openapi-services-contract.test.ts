/**
 * Contract test of the services' routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`SERVICE_ROUTES`) is declared under the
 *    organization prefix, with its method, and no services path is declared
 *    that no route serves; the staff has no services route;
 *  - every success answer points at a `Service*` component, with the status
 *    the route answers, and no services path answers a free object;
 *  - every POST and PATCH declares its body, a `Service*` component; a read
 *    and the deactivation declare none;
 *  - the routes list the login, the embed access token and the partner key,
 *    name their minimum role (the one of `SERVICES_MINIMUM`) and the module
 *    `services`, and their POST and PATCH carry the `Idempotency-Key`
 *    parameter (the guard covers those two methods; a DELETE deactivates and
 *    may be repeated);
 *  - the refusals: the revision conflict of a change, the same 404 for a
 *    service that is not the organization's, the 400 of the two prices
 *    together and of a currency that is not the organization's;
 *  - money in cents, the list's filter, the professionals of a service
 *    without an e-mail or a phone, the contract's version;
 *  - compile time: the zod wire formats of src/modules/services/schemas.ts
 *    and the contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { PRICE_CENTS_MAX, SERVICES_MINIMUM } from "@/modules/services/policy.js";
import {
  SERVICE_ROUTES,
  SERVICES_MODULE,
  type ServiceRoute,
} from "@/modules/services/route-table.js";
import { SERVICES_ORGANIZATION_PREFIX } from "@/modules/services/routes.js";
import type {
  serviceCreateSchema,
  ServiceDeactivatedSchema,
  serviceListQuerySchema,
  ServiceListSchema,
  servicePatchSchema,
  ServiceProfessionalListSchema,
  ServiceProfessionalSchema,
  ServiceSchema,
} from "@/modules/services/schemas.js";
import { ERROR_CODES } from "@/shared/errors.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/services";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/services";

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (r: ServiceRoute) => `${PREFIX}${contractPath(r.path)}`;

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

const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const label = (r: ServiceRoute) => `${r.method} ${r.path || "(none)"}`;
const operationOf = (r: ServiceRoute) => operationBlock(pathOf(r), r.method) ?? "";

/** The success status of a route: 201 for a service created, 200 otherwise. */
const successOf = (r: ServiceRoute) => (r.method === "POST" ? "201" : "200");

/** The component each route answers, and the one of its body. */
const FORMATS: Record<string, { answer: string; body?: string }> = {
  "GET (none)": { answer: "ServiceList" },
  "POST (none)": { answer: "Service", body: "ServiceCreate" },
  "GET /:id": { answer: "Service" },
  "PATCH /:id": { answer: "Service", body: "ServicePatch" },
  "DELETE /:id": { answer: "ServiceDeactivated" },
  "GET /:id/professionals": { answer: "ServiceProfessionalList" },
};

describe("openapi contract — services routes", () => {
  it("has the six routes to check, under the prefix the server mounts", () => {
    expect(SERVICE_ROUTES).toHaveLength(6);
    expect(SERVICE_ROUTES.map(label).sort()).toEqual(Object.keys(FORMATS).sort());
    expect(contractPath(SERVICES_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("is contract 1.33.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.33\.0$/m);
  });

  it("declares every route with its method", () => {
    const missing = SERVICE_ROUTES.filter((r) => operationBlock(pathOf(r), r.method) === null).map(
      (r) => `${r.method} ${pathOf(r)}`,
    );
    expect(missing).toEqual([]);
  });

  it("declares no services operation that no route serves, and none for the staff", () => {
    const served = new Set(SERVICE_ROUTES.map((r) => `${r.method} ${pathOf(r)}`));
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/services(\/\S*)?):$/.exec(
        line,
      )?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    expect(declared.sort()).toEqual([...served].sort());
    expect(yamlLines.filter((line) => line.startsWith(`  ${STAFF_PREFIX}`))).toEqual([]);
  });

  it("answers every route with its Service component, and only its success status", () => {
    for (const r of SERVICE_ROUTES) {
      const success = answerBlock(operationOf(r), successOf(r));
      expect(success, label(r)).toContain(
        `$ref: "#/components/schemas/${FORMATS[label(r)]!.answer}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== successOf(r))) {
        expect(answerBlock(operationOf(r), other), `${label(r)} ${other}`).toBeNull();
      }
    }
  });

  it("declares a body on the POST and the PATCH, a Service component, and on nothing else", () => {
    for (const r of SERVICE_ROUTES) {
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

  it("answers no free object on any services path", () => {
    for (const r of SERVICE_ROUTES) {
      const operation = operationOf(r);
      expect(operation, label(r)).not.toContain("additionalProperties: true");
      expect(operation, label(r)).not.toContain("GenericResource");
      expect(operation, label(r)).not.toContain("ResourceList");
    }
  });

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of SERVICE_ROUTES) {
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

  it("puts the Idempotency-Key parameter on the POST and the PATCH, and only there", () => {
    for (const r of SERVICE_ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write && (r.method === "POST" || r.method === "PATCH"));
      if (has)
        expect(text(answerBlock(operationOf(r), "400")), label(r)).toContain(
          "no `Idempotency-Key`",
        );
    }
  });

  it("names the minimum role of every route, the one the rules give, and the module", () => {
    expect(SERVICES_MODULE).toBe("services");
    const minimumOf = (r: ServiceRoute) =>
      r.method === "GET"
        ? SERVICES_MINIMUM.read
        : r.method === "POST"
          ? SERVICES_MINIMUM.create
          : r.method === "PATCH"
            ? SERVICES_MINIMUM.update
            : SERVICES_MINIMUM.deactivate;
    for (const r of SERVICE_ROUTES) {
      expect(r.minimum, label(r)).toBe(minimumOf(r));
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain(`organization role \`${r.minimum}\` or above`);
      expect(operation, label(r)).toContain(
        "each only with the `services` module in its effective access",
      );
      expect(operation, label(r)).toContain("a login's role is checked first");
      // The 403 answer names what each refusal carries.
      expect(forbidden, label(r)).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      expect(forbidden, label(r)).toContain(
        "a Bevox login or a partner's person does not have the `services` module (`details.module`)",
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
      // The other minimum is not named: a read is not said to ask `admin`.
      const other = r.minimum === "admin" ? "operator" : "admin";
      expect(operation, label(r)).not.toContain(`organization role \`${other}\` or above`);
    }
  });

  it("answers a service that is not the organization's as one that does not exist", () => {
    for (const r of SERVICE_ROUTES) {
      const notFound = text(answerBlock(operationOf(r), "404"));
      expect(notFound, label(r)).toContain("(`NOT_FOUND`)");
      expect(notFound.includes("The service is not the organization's"), label(r)).toBe(
        r.path !== "",
      );
      expect(text(answerBlock(operationOf(r), "400")), label(r)).toContain(
        "a path id that is no UUID",
      );
    }
  });

  it("declares the revision conflict on the change, and on no other route", () => {
    for (const r of SERVICE_ROUTES) {
      const conflict = answerBlock(operationOf(r), "409");
      expect(conflict !== null, label(r)).toBe(r.method === "PATCH");
      if (conflict === null) continue;
      expect(conflict).toContain("SERVICE_VERSION_CONFLICT");
      expect(conflict).toContain("`details.current_revision`");
      expect(conflict).toContain("`details.service_id`");
    }
    expect(componentBlock("ServicePatch")).toMatch(/^ {6}required: \[base_revision\]$/m);
    expect(componentBlock("ServicePatch")).toContain(
      "base_revision: { type: integer, minimum: 1 }",
    );
    expect(componentBlock("ServicePatch")).toMatch(/^ {6}minProperties: 2$/m);
    expect(propertiesOf("Service")).toContain("revision");
    const patch = text(operationBlock(`${PREFIX}/{id}`, "PATCH"));
    expect(patch).toContain("A change that changes nothing writes nothing");
    expect(text(answerBlock(operationBlock(`${PREFIX}/{id}`, "PATCH") ?? "", "400"))).toContain(
      "no field besides `base_revision`",
    );
    // A deactivation carries no revision, and writes nothing on an inactive service.
    const deactivation = text(operationBlock(`${PREFIX}/{id}`, "DELETE"));
    expect(deactivation).toContain("no body and no `base_revision`");
    expect(deactivation).toContain("on one already inactive nothing is written");
  });

  it("lists SERVICE_VERSION_CONFLICT among the error codes, in the contract and in the code", () => {
    expect(componentBlock("Error")).toMatch(/^ {16}- SERVICE_VERSION_CONFLICT$/m);
    expect(ERROR_CODES).toContain("SERVICE_VERSION_CONFLICT");
  });

  it("money is an integer of cents, and the older decimal never travels with it", () => {
    expect(componentBlock("Service")).toMatch(
      /price_cents:\n {10}type: \[integer, "null"\]\n {10}minimum: 0\n {10}maximum: 99999999/,
    );
    for (const name of ["ServiceCreate", "ServicePatch"]) {
      expect(componentBlock(name), name).toMatch(
        /price_cents:\n {10}type: (integer|\[integer, "null"\])\n {10}minimum: 0\n {10}maximum: 99999999/,
      );
      expect(componentBlock(name), name).toMatch(
        /price_amount:\n {10}type: (number|\[number, "null"\])\n {10}minimum: 0\n {10}maximum: 999999\.99\n {10}deprecated: true/,
      );
      expect(text(componentBlock(name)), name).toContain("Never together with `price_cents` (400)");
      expect(text(componentBlock(name)), name).toContain(
        "it must be the organization's currency (400 otherwise)",
      );
    }
    expect(PRICE_CENTS_MAX).toBe(99999999);
    for (const [method, path] of [
      ["POST", PREFIX],
      ["PATCH", `${PREFIX}/{id}`],
    ] as const) {
      const badRequest = text(answerBlock(operationBlock(path, method) ?? "", "400"));
      expect(badRequest, method).toContain("`price_amount` together with `price_cents`");
      expect(badRequest, method).toContain("`price_amount` with more than two decimal places");
      expect(badRequest, method).toContain("a `currency` that is not the organization's");
    }
    // The currency is not asked: neither body requires it.
    expect(componentBlock("ServiceCreate")).toMatch(/^ {6}required: \[name, duration_minutes\]$/m);
    expect(componentBlock("Service")).toMatch(
      /price_amount:\n {10}type: \[string, "null"\]\n {10}deprecated: true/,
    );
  });

  it("bounds a new service's name and duration", () => {
    for (const name of ["ServiceCreate", "ServicePatch"]) {
      const block = componentBlock(name);
      expect(block, name).toContain("name: { type: string, minLength: 1, maxLength: 200 }");
      expect(block, name).toMatch(
        /duration_minutes:\n {10}type: integer\n {10}minimum: 1\n {10}maximum: 1440/,
      );
    }
  });

  it("the list takes the active filter, and no page", () => {
    const list = operationBlock(PREFIX, "GET") ?? "";
    const query = [...list.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]);
    expect(query).toEqual(["active"]);
    expect(list).toContain('enum: ["true", "false"]');
    expect(text(list)).toContain("by name (ignoring case)");
  });

  it("the professionals of a service leave without an e-mail or a phone", () => {
    expect(propertiesOf("ServiceProfessional")).toEqual(["professional_id", "name", "is_primary"]);
    expect(componentBlock("ServiceProfessional")).not.toMatch(/^ {8}\w*(mail|phone)\w*:/m);
    expect(text(operationBlock(`${PREFIX}/{id}/professionals`, "GET"))).toContain(
      "Never a professional's e-mail or phone",
    );
  });

  it("says that every write is recorded with the names of the fields, never their values", () => {
    expect(text(operationBlock(PREFIX, "POST"))).toContain("Recorded as `service.created`");
    const patch = text(operationBlock(`${PREFIX}/{id}`, "PATCH"));
    expect(patch).toContain("Recorded as `service.updated`");
    expect(patch).toContain("with the names of the fields changed, never their values");
    expect(text(operationBlock(`${PREFIX}/{id}`, "DELETE"))).toContain(
      "Recorded as `service.updated`",
    );
  });

  it("declares the services formats as closed components", () => {
    for (const name of [
      "Service",
      "ServiceList",
      "ServiceCreate",
      "ServicePatch",
      "ServiceDeactivated",
      "ServiceProfessional",
      "ServiceProfessionalList",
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

type Collection = paths["/api/v1/organizations/{organization_id}/services"];
type One = paths["/api/v1/organizations/{organization_id}/services/{id}"];
type Linked = paths["/api/v1/organizations/{organization_id}/services/{id}/professionals"];

type ListAnswer = Json<Collection["get"]["responses"]["200"]>;
type CreateAnswer = Json<Collection["post"]["responses"]["201"]>;
type CreateBody = Json<NonNullable<Collection["post"]["requestBody"]>>;
type ReadAnswer = Json<One["get"]["responses"]["200"]>;
type PatchAnswer = Json<One["patch"]["responses"]["200"]>;
type PatchBody = Json<NonNullable<One["patch"]["requestBody"]>>;
type DeactivateAnswer = Json<One["delete"]["responses"]["200"]>;
type LinkedAnswer = Json<Linked["get"]["responses"]["200"]>;
type ListQuery = NonNullable<Collection["get"]["parameters"]["query"]>;
/** The list's filter as the zod query reads it. */
type ZodListQuery = z.input<typeof serviceListQuerySchema>;

export type ServicesContractAssertions = [
  // Answers.
  Expect<Same<Api["Service"], z.infer<typeof ServiceSchema>>>,
  Expect<Same<Api["ServiceList"], z.infer<typeof ServiceListSchema>>>,
  Expect<Same<Api["ServiceDeactivated"], z.infer<typeof ServiceDeactivatedSchema>>>,
  Expect<Same<Api["ServiceProfessional"], z.infer<typeof ServiceProfessionalSchema>>>,
  Expect<Same<Api["ServiceProfessionalList"], z.infer<typeof ServiceProfessionalListSchema>>>,
  Expect<Same<ListAnswer, Api["ServiceList"]>>,
  Expect<Same<CreateAnswer, Api["Service"]>>,
  Expect<Same<ReadAnswer, Api["Service"]>>,
  Expect<Same<PatchAnswer, Api["Service"]>>,
  Expect<Same<DeactivateAnswer, Api["ServiceDeactivated"]>>,
  Expect<Same<LinkedAnswer, Api["ServiceProfessionalList"]>>,
  // Bodies.
  Expect<Same<Api["ServiceCreate"], z.input<typeof serviceCreateSchema>>>,
  Expect<Same<Api["ServicePatch"], z.input<typeof servicePatchSchema>>>,
  Expect<Same<CreateBody, Api["ServiceCreate"]>>,
  Expect<Same<PatchBody, Api["ServicePatch"]>>,
  // The list's filter.
  Expect<Same<keyof ListQuery, keyof ZodListQuery>>,
  Expect<Same<ListQuery["active"], ZodListQuery["active"]>>,
  // Money in cents, a revision, and never a professional's e-mail or phone.
  Expect<Equal<Api["Service"]["price_cents"], number | null>>,
  Expect<Equal<Api["Service"]["revision"], number>>,
  Expect<Equal<Api["ServicePatch"]["base_revision"], number>>,
  Expect<Without<Api["ServiceProfessional"], "email" | "phone">>,
  Expect<Equal<keyof Api["ServiceProfessional"], "professional_id" | "name" | "is_primary">>,
];
