/**
 * Contract test of the professionals' routes against
 * openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`PROFESSIONALS_ROUTES`) is declared under the
 *    organization prefix, with its method, and the contract declares no
 *    operation under that prefix that the table does not serve, but another
 *    module's;
 *  - every success answer points at its `Professional*` component, with only
 *    its success status, and no route answers a free object;
 *  - the creations, the change and the two PUTs declare their body; a read, a
 *    deactivation and a deletion take none;
 *  - the routes list the login, the embed access token and the partner key,
 *    name their minimum role and the module, and only the POSTs and the PATCH
 *    carry the `Idempotency-Key` parameter;
 *  - a write that carries the professional's revision (the change, the
 *    working week and the services attended), and no other route, names the
 *    version conflict, with what its details carry; every route with an id
 *    answers 404 for a professional that is not the organization's;
 *  - the working week and the services attended are written as the contract
 *    says: the same pattern of a time of day, at most seven days, at most
 *    200 services and none twice, and each names its audit event;
 *  - the days off and blocked periods are written as the contract says: the
 *    longest reason, what the count counts, their audit events;
 *  - no answer format has a professional's e-mail or phone, while the two
 *    bodies still take them;
 *  - compile time: the zod wire formats of
 *    src/modules/professionals/schemas.ts and the contract's components
 *    describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  PROFESSIONAL_HOURS_CHANGED,
  PROFESSIONAL_SERVICES_CHANGED,
  PROFESSIONAL_TIME_OFF_ADDED,
  PROFESSIONAL_TIME_OFF_DELETED,
  PROFESSIONALS_MODULE,
  WORKING_TIME,
} from "@/modules/professionals/policy.js";
import {
  PROFESSIONALS_ROUTES,
  type ProfessionalsRoute,
} from "@/modules/professionals/route-table.js";
import { PROFESSIONALS_ORGANIZATION_PREFIX } from "@/modules/professionals/routes.js";
import {
  PROFESSIONAL_SERVICES_MAX,
  type ProfessionalCardSchema,
  type professionalCreateSchema,
  type ProfessionalDeactivatedSchema,
  type professionalHoursDayInputSchema,
  type ProfessionalHoursDaySchema,
  type professionalHoursPutSchema,
  type ProfessionalHoursSummaryDaySchema,
  type professionalListQuerySchema,
  type ProfessionalListSchema,
  type professionalPatchSchema,
  type ProfessionalServiceRefSchema,
  type professionalServicesPutSchema,
  type ProfessionalSummarySchema,
  type professionalTimeOffCreateSchema,
  type ProfessionalTimeOffCreatedSchema,
  type ProfessionalTimeOffDeletedSchema,
  type professionalTimeOffListQuerySchema,
  type ProfessionalTimeOffListSchema,
  type ProfessionalTimeOffSchema,
  TIME_OFF_REASON_MAX,
} from "@/modules/professionals/schemas.js";
import { ERROR_CODES } from "@/shared/errors.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/professionals";

/** Under the prefix, and another module's: the calendar's schedule overrides. */
const OF_ANOTHER_MODULE = ["POST /:professionalId/schedule-overrides"];

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => path.replace(/:([a-zA-Z_]+)/g, "{$1}");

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

const label = (r: Pick<ProfessionalsRoute, "method" | "path">) => `${r.method} ${r.path}`;
const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const operationOf = (r: Pick<ProfessionalsRoute, "method" | "path">) =>
  operationBlock(`${PREFIX}${contractPath(r.path)}`, r.method) ?? "";

/**
 * What each route answers and takes, one line a route; `revised` for a write
 * that carries the professional's revision, and so may meet a conflict. A
 * route that enters the table gets its line here.
 */
const FORMATS: Record<
  string,
  { status: "200" | "201"; answer: string; body?: string; revised?: true }
> = {
  "GET ": { status: "200", answer: "ProfessionalList" },
  "POST ": { status: "201", answer: "ProfessionalCard", body: "ProfessionalCreate" },
  "GET /:id": { status: "200", answer: "ProfessionalCard" },
  "PATCH /:id": {
    status: "200",
    answer: "ProfessionalCard",
    body: "ProfessionalPatch",
    revised: true,
  },
  "DELETE /:id": { status: "200", answer: "ProfessionalDeactivated" },
  "PUT /:id/hours": {
    status: "200",
    answer: "ProfessionalCard",
    body: "ProfessionalHoursPut",
    revised: true,
  },
  "PUT /:id/services": {
    status: "200",
    answer: "ProfessionalCard",
    body: "ProfessionalServicesPut",
    revised: true,
  },
  "GET /:id/time-off": { status: "200", answer: "ProfessionalTimeOffList" },
  "POST /:id/time-off": {
    status: "201",
    answer: "ProfessionalTimeOffCreated",
    body: "ProfessionalTimeOffCreate",
  },
  "DELETE /:id/time-off/:time_off_id": { status: "200", answer: "ProfessionalTimeOffDeleted" },
};

describe("openapi contract — professionals routes", () => {
  it("has the ten routes to check, under the contract's prefix, and is contract 1.34.0", () => {
    expect(PROFESSIONALS_ROUTES).toHaveLength(10);
    expect(new Set(PROFESSIONALS_ROUTES.map(label)).size).toBe(10);
    expect(PROFESSIONALS_ROUTES.map(label).sort()).toEqual(Object.keys(FORMATS).sort());
    expect(contractPath(PROFESSIONALS_ORGANIZATION_PREFIX)).toBe(PREFIX);
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.34\.0$/m);
  });

  it("declares every route under the organization prefix, with its method", () => {
    const missing = PROFESSIONALS_ROUTES.filter(
      (r) => operationBlock(`${PREFIX}${contractPath(r.path)}`, r.method) === null,
    ).map(label);
    expect(missing).toEqual([]);
  });

  it("declares nothing under the prefix that the table does not serve, but another module's", () => {
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      if (line !== `  ${PREFIX}:` && !line.startsWith(`  ${PREFIX}/`)) return;
      const path = line.trim().replace(/:$/, "").slice(PREFIX.length);
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    const served = PROFESSIONALS_ROUTES.map((r) => `${r.method} ${contractPath(r.path)}`);
    const others = OF_ANOTHER_MODULE.map(contractPath);
    expect(declared.sort()).toEqual([...served, ...others].sort());
  });

  it("answers every route with its component, and only its success status", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const { status, answer } = FORMATS[label(r)]!;
      const operation = operationOf(r);
      expect(answerBlock(operation, status), label(r)).toContain(
        `$ref: "#/components/schemas/${answer}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== status)) {
        expect(answerBlock(operation, other), `${label(r)} ${other}`).toBeNull();
      }
      expect(operation, label(r)).not.toContain("additionalProperties: true");
      expect(operation, label(r)).not.toContain("GenericResource");
    }
  });

  it("declares the body of the creations, of the change and of the two PUTs, and none elsewhere", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const { body } = FORMATS[label(r)]!;
      const operation = operationOf(r);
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

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const operation = operationOf(r);
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      // The per-key limit of the partner key.
      expect(operation, label(r)).toMatch(/^ {8}"429":/m);
      expect(answerBlock(operation, "401"), label(r)).not.toBeNull();
    }
  });

  it("puts the Idempotency-Key parameter on the POST and the PATCH, and only there", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write && (r.method === "POST" || r.method === "PATCH"));
    }
  });

  it("names the minimum role and the module of every route, in its description and its 403", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain(`organization role \`${r.minimum}\` or above`);
      expect(operation, label(r)).toContain(
        `each only with the \`${PROFESSIONALS_MODULE}\` module in its effective access`,
      );
      expect(operation, label(r)).toContain("a login's role is checked first");
      expect(forbidden, label(r)).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      expect(forbidden, label(r)).toContain(
        `does not have the \`${PROFESSIONALS_MODULE}\` module (\`details.module\`)`,
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
    }
  });

  it("names the version conflict on a write that carries the revision, and on no other route", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const { revised, body } = FORMATS[label(r)]!;
      const conflict = answerBlock(operationOf(r), "409");
      if (!revised) {
        expect(conflict, label(r)).toBeNull();
        continue;
      }
      expect(conflict, label(r)).toContain("PROFESSIONAL_VERSION_CONFLICT");
      expect(conflict, label(r)).toContain("`details.current_revision`");
      expect(conflict, label(r)).toContain("`details.professional_id`");
      // Its body cannot be sent without the revision the caller read.
      expect(componentBlock(body!), label(r)).toMatch(/^ {6}required: \[base_revision(, \w+)?\]$/m);
    }
    expect(componentBlock("ProfessionalPatch")).toMatch(/^ {6}minProperties: 2$/m);
    // The code is the server's too, and the contract lists it.
    expect(ERROR_CODES).toContain("PROFESSIONAL_VERSION_CONFLICT");
    expect(componentBlock("Error")).toMatch(/^ {16}- PROFESSIONAL_VERSION_CONFLICT$/m);
  });

  it("answers 400 and 404 on every route, the 404 of an id for one that is not the organization's", () => {
    for (const r of PROFESSIONALS_ROUTES) {
      const operation = operationOf(r);
      expect(answerBlock(operation, "400"), label(r)).toContain("`INVALID_INPUT`");
      const notFound = text(answerBlock(operation, "404"));
      expect(notFound, label(r)).toContain("(`NOT_FOUND`)");
      expect(notFound.includes("The professional is not the organization's"), label(r)).toBe(
        r.path.includes(":id"),
      );
    }
  });

  it("writes the working week as the contract says: the time of day, the days, the event", () => {
    // The same pattern of a time of day, character by character.
    const day = componentBlock("ProfessionalHoursDayInput");
    const patterns = [...day.matchAll(/^ {10}pattern: '(.+)'$/gm)].map((match) => match[1]);
    expect(patterns).toEqual(Array.from({ length: 4 }, () => WORKING_TIME.source));
    expect(day).toMatch(/^ {6}required: \[day_of_week, start_time, end_time\]$/m);
    expect(propertiesOf("ProfessionalHoursDayInput")).toEqual([
      "day_of_week",
      "start_time",
      "end_time",
      "break_start",
      "break_end",
    ]);
    // A break may be absent or null, never a field the day must carry.
    for (const end of ["break_start", "break_end"]) {
      expect(day).toMatch(new RegExp(`^ {8}${end}:\\n {10}type: \\[string, "null"\\]$`, "m"));
    }
    const week = componentBlock("ProfessionalHoursPut");
    expect(week).toMatch(/^ {10}maxItems: 7$/m);
    expect(week).toMatch(/^ {6}additionalProperties: false$/m);
    expect(day).toMatch(/^ {6}additionalProperties: false$/m);
    const operation = text(operationOf({ method: "PUT", path: "/:id/hours" }));
    expect(operation).toContain(`Recorded as \`${PROFESSIONAL_HOURS_CHANGED}\``);
    expect(operation).toContain("a day that is not sent is a day off");
    expect(operation).toContain("Appointments already made do not change");
    expect(operation).toContain("the week sent as it is stored writes nothing");
  });

  it("writes the services attended as the contract says: the ids, their number, the event", () => {
    const set = componentBlock("ProfessionalServicesPut");
    expect(set).toMatch(new RegExp(`^ {10}maxItems: ${PROFESSIONAL_SERVICES_MAX}$`, "m"));
    expect(set).toMatch(/^ {10}uniqueItems: true$/m);
    expect(set).toMatch(/^ {10}items: \{ type: string, format: uuid \}$/m);
    expect(set).toMatch(/^ {6}additionalProperties: false$/m);
    const operation = text(operationOf({ method: "PUT", path: "/:id/services" }));
    expect(operation).toContain(`Recorded as \`${PROFESSIONAL_SERVICES_CHANGED}\``);
    expect(operation).toContain("active or not");
    expect(operation).toContain("the set sent as it is stored writes nothing");
    // An id of another organization is the caller's mistake, never a 404 of the service.
    expect(
      text(answerBlock(operationOf({ method: "PUT", path: "/:id/services" }), "400")),
    ).toContain("an id that is no service of the organization");
  });

  it("writes the time off as the contract says: the reason, the count, the events", () => {
    const body = componentBlock("ProfessionalTimeOffCreate");
    expect(body).toMatch(/^ {6}required: \[date\]$/m);
    expect(body).toMatch(/^ {6}additionalProperties: false$/m);
    expect(body).toContain(
      `reason: { type: string, minLength: 1, maxLength: ${TIME_OFF_REASON_MAX} }`,
    );
    expect(text(componentBlock("ProfessionalTimeOffCreated"))).toContain("scheduled or confirmed");
    const added = text(operationOf({ method: "POST", path: "/:id/time-off" }));
    const deleted = text(operationOf({ method: "DELETE", path: "/:id/time-off/:time_off_id" }));
    for (const [operation, action] of [
      [added, PROFESSIONAL_TIME_OFF_ADDED],
      [deleted, PROFESSIONAL_TIME_OFF_DELETED],
    ]) {
      expect(operation).toContain(
        `Recorded in the audit trail as \`${action}\`, with its id and its date, never its reason`,
      );
      expect(operation).toContain("The professional's `revision` does not move");
    }
    const list = operationOf({ method: "GET", path: "/:id/time-off" });
    expect(
      [...list.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]),
    ).toEqual(["from"]);
  });

  it("the list takes only `active`, and has no page", () => {
    const list = operationOf({ method: "GET", path: "" });
    const query = [...list.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]);
    expect(query).toEqual(["active"]);
    expect(list).toContain('enum: ["true", "false"]');
  });

  it("no answer format has a professional's e-mail or phone; the bodies still take them", () => {
    for (const name of [
      "ProfessionalSummary",
      "ProfessionalCard",
      "ProfessionalHoursDay",
      "ProfessionalHoursSummaryDay",
      "ProfessionalServiceRef",
      "ProfessionalList",
      "ProfessionalDeactivated",
      "ProfessionalTimeOff",
      "ProfessionalTimeOffList",
      "ProfessionalTimeOffCreated",
      "ProfessionalTimeOffDeleted",
    ]) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
      expect(componentBlock(name), name).not.toMatch(/^ {8,}(e?mail|phone)\w*:/m);
    }
    for (const name of ["ProfessionalCreate", "ProfessionalPatch"]) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
      expect(propertiesOf(name), name).toEqual(expect.arrayContaining(["email", "phone"]));
    }
    expect(propertiesOf("ProfessionalCreate")).toEqual([
      "name",
      "is_bookable",
      "role_type",
      "email",
      "phone",
      "bio",
      "can_take_handoffs",
    ]);
    expect(componentBlock("ProfessionalCreate")).toMatch(/^ {6}required: \[name\]$/m);
    expect(propertiesOf("ProfessionalSummary")).toContain("hours_summary");
    expect(propertiesOf("ProfessionalCard")).toEqual(
      expect.arrayContaining(["revision", "timezone", "hours", "services"]),
    );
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

type Collection = paths["/api/v1/organizations/{organization_id}/professionals"];
type One = paths["/api/v1/organizations/{organization_id}/professionals/{id}"];
type Hours = paths["/api/v1/organizations/{organization_id}/professionals/{id}/hours"];
type Links = paths["/api/v1/organizations/{organization_id}/professionals/{id}/services"];
type TimeOff = paths["/api/v1/organizations/{organization_id}/professionals/{id}/time-off"];
type OneTimeOff =
  paths["/api/v1/organizations/{organization_id}/professionals/{id}/time-off/{time_off_id}"];

type TimeOffListAnswer = Json<TimeOff["get"]["responses"]["200"]>;
type TimeOffAddAnswer = Json<TimeOff["post"]["responses"]["201"]>;
type TimeOffDeleteAnswer = Json<OneTimeOff["delete"]["responses"]["200"]>;
type TimeOffBody = Json<NonNullable<TimeOff["post"]["requestBody"]>>;
type TimeOffQuery = NonNullable<TimeOff["get"]["parameters"]["query"]>;
type ListAnswer = Json<Collection["get"]["responses"]["200"]>;
type CreateAnswer = Json<Collection["post"]["responses"]["201"]>;
type CardAnswer = Json<One["get"]["responses"]["200"]>;
type PatchAnswer = Json<One["patch"]["responses"]["200"]>;
type DeleteAnswer = Json<One["delete"]["responses"]["200"]>;
type HoursAnswer = Json<Hours["put"]["responses"]["200"]>;
type LinksAnswer = Json<Links["put"]["responses"]["200"]>;
type HoursBody = Json<NonNullable<Hours["put"]["requestBody"]>>;
type LinksBody = Json<NonNullable<Links["put"]["requestBody"]>>;
type CreateBody = Json<NonNullable<Collection["post"]["requestBody"]>>;
type PatchBody = Json<NonNullable<One["patch"]["requestBody"]>>;
type ListQuery = NonNullable<Collection["get"]["parameters"]["query"]>;
/** The list's filter as the zod query reads it. */
type ZodListQuery = z.input<typeof professionalListQuerySchema>;

export type ProfessionalsContractAssertions = [
  // Answers.
  Expect<Same<Api["ProfessionalHoursDay"], z.infer<typeof ProfessionalHoursDaySchema>>>,
  Expect<
    Same<Api["ProfessionalHoursSummaryDay"], z.infer<typeof ProfessionalHoursSummaryDaySchema>>
  >,
  Expect<Same<Api["ProfessionalServiceRef"], z.infer<typeof ProfessionalServiceRefSchema>>>,
  Expect<Same<Api["ProfessionalSummary"], z.infer<typeof ProfessionalSummarySchema>>>,
  Expect<Same<Api["ProfessionalList"], z.infer<typeof ProfessionalListSchema>>>,
  Expect<Same<Api["ProfessionalCard"], z.infer<typeof ProfessionalCardSchema>>>,
  Expect<Same<Api["ProfessionalDeactivated"], z.infer<typeof ProfessionalDeactivatedSchema>>>,
  Expect<Same<ListAnswer, Api["ProfessionalList"]>>,
  Expect<Same<CreateAnswer, Api["ProfessionalCard"]>>,
  Expect<Same<CardAnswer, Api["ProfessionalCard"]>>,
  Expect<Same<PatchAnswer, Api["ProfessionalCard"]>>,
  Expect<Same<DeleteAnswer, Api["ProfessionalDeactivated"]>>,
  Expect<Same<HoursAnswer, Api["ProfessionalCard"]>>,
  Expect<Same<LinksAnswer, Api["ProfessionalCard"]>>,
  // A professional never comes with its e-mail or phone, from the server either.
  Expect<Without<z.infer<typeof ProfessionalSummarySchema>, "email" | "phone">>,
  Expect<Without<z.infer<typeof ProfessionalCardSchema>, "email" | "phone">>,
  // Bodies.
  Expect<Same<Api["ProfessionalCreate"], z.input<typeof professionalCreateSchema>>>,
  Expect<Same<Api["ProfessionalPatch"], z.input<typeof professionalPatchSchema>>>,
  Expect<Same<CreateBody, Api["ProfessionalCreate"]>>,
  Expect<Same<PatchBody, Api["ProfessionalPatch"]>>,
  Expect<Same<Api["ProfessionalHoursDayInput"], z.input<typeof professionalHoursDayInputSchema>>>,
  Expect<Same<Api["ProfessionalHoursPut"], z.input<typeof professionalHoursPutSchema>>>,
  Expect<Same<Api["ProfessionalServicesPut"], z.input<typeof professionalServicesPutSchema>>>,
  Expect<Same<HoursBody, Api["ProfessionalHoursPut"]>>,
  Expect<Same<LinksBody, Api["ProfessionalServicesPut"]>>,
  // The days off and blocked periods.
  Expect<Same<Api["ProfessionalTimeOff"], z.infer<typeof ProfessionalTimeOffSchema>>>,
  Expect<Same<Api["ProfessionalTimeOffList"], z.infer<typeof ProfessionalTimeOffListSchema>>>,
  Expect<Same<Api["ProfessionalTimeOffCreated"], z.infer<typeof ProfessionalTimeOffCreatedSchema>>>,
  Expect<Same<Api["ProfessionalTimeOffDeleted"], z.infer<typeof ProfessionalTimeOffDeletedSchema>>>,
  Expect<Same<Api["ProfessionalTimeOffCreate"], z.input<typeof professionalTimeOffCreateSchema>>>,
  Expect<Same<TimeOffListAnswer, Api["ProfessionalTimeOffList"]>>,
  Expect<Same<TimeOffAddAnswer, Api["ProfessionalTimeOffCreated"]>>,
  Expect<Same<TimeOffDeleteAnswer, Api["ProfessionalTimeOffDeleted"]>>,
  Expect<Same<TimeOffBody, Api["ProfessionalTimeOffCreate"]>>,
  Expect<Same<TimeOffQuery, z.input<typeof professionalTimeOffListQuerySchema>>>,
  // The list's filter.
  Expect<Same<keyof ListQuery, keyof ZodListQuery>>,
  Expect<Same<ListQuery["active"], ZodListQuery["active"]>>,
];
