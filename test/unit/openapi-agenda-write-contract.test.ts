/**
 * Contract test of the agenda's routes that are not a read of it against
 * openapi/bevox-backend-v1.yaml: the form's options, the free slots, and the
 * four writes.
 *
 *  - every one of the six routes of the table (`AGENDA_ROUTES`) is declared
 *    under the organization prefix, with its method, and the table serves
 *    everything the contract declares under the agenda;
 *  - every success answer points at its `Agenda*` component, with the one
 *    status the route answers; a write names its body's component;
 *  - the routes list the login, the embed access token and the partner key,
 *    and name the minimum the table gives them, `operator`, and the module
 *    `agenda`: none is open to the role `professional_viewer`;
 *  - a write asks `Idempotency-Key`; the two reads declare no body, no key
 *    and no conflict, and say they write nothing;
 *  - the refusals: the 409 of a slot by `details.reason`, the 409 of a status
 *    with the current one, the 404 of what is not the organization's;
 *  - the period of the free slots, as the rules have it;
 *  - compile time: the zod formats of src/modules/agenda/schemas.ts and the
 *    contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { AGENDA_AVAILABILITY_MAX_DAYS, AGENDA_MINIMUM } from "@/modules/agenda/policy.js";
import { AGENDA_MODULE, AGENDA_ROUTES, type AgendaRoute } from "@/modules/agenda/route-table.js";
import type {
  agendaAppointmentCreateSchema,
  AgendaAppointmentSchema,
  agendaAvailabilityQuerySchema,
  AgendaAvailabilitySchema,
  agendaCancelSchema,
  agendaNoFieldSchema,
  AgendaOptionsSchema,
  agendaRescheduleSchema,
  AgendaSlotSchema,
} from "@/modules/agenda/schemas.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/agenda";

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (r: AgendaRoute) => `${PREFIX}${contractPath(r.path)}`;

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

/** The text of one query parameter of an operation, or null. */
function parameterBlock(operation: string, name: string): string | null {
  const lines = operation.split("\n");
  const start = lines.findIndex((line) => line === `        - name: ${name}`);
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
  const start = lines.findIndex((line) => /^ {6}properties:/.test(line));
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
const label = (r: AgendaRoute) => `${r.method} ${r.path}`;
const operationOf = (r: AgendaRoute) => operationBlock(pathOf(r), r.method) ?? "";

/**
 * What each route answers and takes, written here and not read from the
 * table: the status, the answer's component and, for a write, its body's.
 */
const EXPECTED: Record<string, { status: "200" | "201"; answer: string; body?: string }> = {
  "GET /options": { status: "200", answer: "AgendaOptions" },
  "GET /availability": { status: "200", answer: "AgendaAvailability" },
  "POST /appointments": {
    status: "201",
    answer: "AgendaAppointment",
    body: "AgendaAppointmentCreate",
  },
  "POST /appointments/:id/confirm": {
    status: "200",
    answer: "AgendaAppointment",
    body: "AgendaNoFieldRequest",
  },
  "POST /appointments/:id/cancel": {
    status: "200",
    answer: "AgendaAppointment",
    body: "AgendaCancelRequest",
  },
  "POST /appointments/:id/reschedule": {
    status: "200",
    answer: "AgendaAppointment",
    body: "AgendaRescheduleRequest",
  },
};
const routes = AGENDA_ROUTES.filter((r) => label(r) in EXPECTED);
const writes = routes.filter((r) => r.write);
const forms = routes.filter((r) => !r.write);

describe("openapi contract — the agenda beyond its reads", () => {
  it("has the six routes to check", () => {
    expect(routes.map(label).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(writes).toHaveLength(4);
    expect(forms.map(label)).toEqual(["GET /options", "GET /availability"]);
  });

  it("declares every one of them with its method, and the table serves all the contract declares", () => {
    const missing = routes
      .filter((r) => operationBlock(pathOf(r), r.method) === null)
      .map((r) => `${r.method} ${pathOf(r)}`);
    expect(missing).toEqual([]);

    const served = AGENDA_ROUTES.map((r) => `${r.method} ${pathOf(r)}`);
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/agenda(\/\S*)?):$/.exec(
        line,
      )?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    // Nothing is left to serve, and nothing is served that is not declared.
    expect(declared.sort()).toEqual([...served].sort());
  });

  it("answers every route with its component and only its own success status", () => {
    for (const r of routes) {
      const { status, answer } = EXPECTED[label(r)]!;
      expect(answerBlock(operationOf(r), status), label(r)).toContain(
        `$ref: "#/components/schemas/${answer}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== status)) {
        expect(answerBlock(operationOf(r), other), `${label(r)} ${other}`).toBeNull();
      }
      expect(operationOf(r), label(r)).not.toContain("additionalProperties: true");
      expect(operationOf(r), label(r)).not.toContain("GenericResource");
    }
    // Only a booking creates: every other write answers the appointment as it is now.
    expect(writes.filter((r) => EXPECTED[label(r)]!.status === "201").map(label)).toEqual([
      "POST /appointments",
    ]);
  });

  it("a write names its body's component and asks Idempotency-Key; a read has neither", () => {
    for (const r of routes) {
      const operation = operationOf(r);
      const body = EXPECTED[label(r)]!.body;
      expect(r.write, label(r)).toBe(body !== undefined);
      expect(operation.includes('$ref: "#/components/parameters/IdempotencyKey"'), label(r)).toBe(
        r.write,
      );
      if (body === undefined) {
        expect(operation, label(r)).not.toMatch(/^ {6}requestBody:/m);
        expect(text(operation), label(r)).toContain("Writes nothing.");
        expect(answerBlock(operation, "409"), label(r)).toBeNull();
      } else {
        expect(operation.slice(operation.indexOf("requestBody:")), label(r)).toContain(
          `$ref: "#/components/schemas/${body}"`,
        );
        expect(text(answerBlock(operation, "400")), label(r)).toContain("no `Idempotency-Key`");
        expect(answerBlock(operation, "409"), label(r)).not.toBeNull();
      }
    }
    // The bodies that may be absent, and the two that may not.
    const required = (name: string) =>
      /requestBody:\n {8}required: (true|false)/.exec(
        operationBlock(`${PREFIX}${name}`, "POST") ?? "",
      )?.[1];
    expect(required("/appointments")).toBe("true");
    expect(required("/appointments/{id}/reschedule")).toBe("true");
    expect(required("/appointments/{id}/confirm")).toBe("false");
    expect(required("/appointments/{id}/cancel")).toBe("false");
  });

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of routes) {
      const operation = operationOf(r);
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      expect(operation, label(r)).toMatch(/^ {8}"429":/m);
      expect(operation, label(r)).toMatch(/^ {8}"401":/m);
    }
  });

  it("asks operator of every one, under the module agenda: none is open to a professional_viewer", () => {
    expect(AGENDA_MODULE).toBe("agenda");
    for (const what of ["options", "availability", "book", "confirm", "cancel", "reschedule"]) {
      expect(AGENDA_MINIMUM[what as keyof typeof AGENDA_MINIMUM], what).toBe("operator");
    }
    for (const r of routes) {
      expect(r.minimum, label(r)).toBe("operator");
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain("organization role `operator` or above");
      expect(operation, label(r)).not.toContain("with any organization role");
      expect(operation, label(r)).toContain(
        "each only with the `agenda` module in its effective access",
      );
      expect(forbidden, label(r)).toContain(
        "The caller's role is below `operator` (`details.required_role`)",
      );
      expect(forbidden, label(r)).toContain("the `agenda` module (`details.module`)");
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
    }
    // The three reads are all that the lowest role is given.
    expect(AGENDA_ROUTES.filter((r) => r.minimum === "professional_viewer").map(label)).toEqual([
      "GET /appointments",
      "GET /summary",
      "GET /appointments/:id",
    ]);
  });

  it("refuses a slot by a reason, and a status with the current one", () => {
    const book = operationBlock(`${PREFIX}/appointments`, "POST") ?? "";
    expect(text(answerBlock(book, "409"))).toContain(
      "CONFLICT with `details.reason` `slot_conflict`",
    );
    expect(text(answerBlock(book, "409"))).toContain("or with `details.reason` `slot_not_offered`");
    expect(text(answerBlock(book, "409"))).toContain("Nothing is written");
    expect(answerBlock(book, "409")).not.toContain("APPOINTMENT_INVALID_STATE");

    for (const verb of ["confirm", "cancel", "reschedule"]) {
      const operation = operationBlock(`${PREFIX}/appointments/{id}/${verb}`, "POST") ?? "";
      const conflict = text(answerBlock(operation, "409"));
      expect(conflict, verb).toContain("APPOINTMENT_INVALID_STATE");
      expect(conflict, verb).toContain("`details.status` is the current one");
      expect(conflict, verb).toContain("`details.appointment_id` and `details.action`");
      expect(text(answerBlock(operation, "404")), verb).toContain(
        "The appointment is not the organization's",
      );
    }
    const reschedule = text(
      answerBlock(operationBlock(`${PREFIX}/appointments/{id}/reschedule`, "POST") ?? "", "409"),
    );
    expect(reschedule).toContain("`details.reason` `slot_conflict`");
    expect(reschedule).toContain("`details.reason` `slot_not_offered`");
    expect(reschedule).toContain("`details.reason` `reschedule_notice`");
    expect(reschedule).toContain("also when another reschedule got there first");
  });

  it("says what a repeat does on each write", () => {
    const of = (name: string) => text(operationBlock(`${PREFIX}${name}`, "POST"));
    expect(of("/appointments")).toContain(
      "Repeating the request with the same `Idempotency-Key` answers the first appointment and books nothing",
    );
    expect(of("/appointments/{id}/confirm")).toContain(
      "On one already `confirmed` it answers 200 and changes nothing",
    );
    expect(of("/appointments/{id}/cancel")).toContain(
      "On one already `cancelled` it answers 200 and changes nothing",
    );
    expect(of("/appointments/{id}/reschedule")).toContain("one answers 200 and the other 409");
    expect(of("/appointments/{id}/reschedule")).toContain(
      "Answers the new appointment, `scheduled`, with the old one's id in `replaces`",
    );
  });

  it("a booking refuses what is not the organization's as what does not exist", () => {
    const book = operationBlock(`${PREFIX}/appointments`, "POST") ?? "";
    const notFound = text(answerBlock(book, "404"));
    expect(notFound).toContain("The service is not an active service of the organization");
    expect(notFound).toContain("the customer is not the organization's");
    expect(notFound).toContain("(`NOT_FOUND`)");
    expect(text(answerBlock(book, "400"))).toContain(
      "both or neither of `customer_id` and `customer_name`, or `customer_phone` without `customer_name`",
    );
    expect(text(book)).toContain("no card is created");
  });

  it("the free slots take a service and a period of a week at most, and leave out what started", () => {
    const availability = operationBlock(`${PREFIX}/availability`, "GET") ?? "";
    const query = [...availability.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map(
      (m) => m[1],
    );
    expect(query).toEqual(["service_id", "from", "to"]);
    for (const name of ["service_id", "from", "to"]) {
      expect(parameterBlock(availability, name), name).toContain("required: true");
    }
    expect(parameterBlock(availability, "service_id")).toContain(
      "schema: { type: string, format: uuid }",
    );
    expect(AGENDA_AVAILABILITY_MAX_DAYS).toBe(7);
    expect(text(availability)).toContain("at most seven days");
    expect(text(answerBlock(availability, "400"))).toContain("more than seven days");
    expect(text(answerBlock(availability, "400"))).toContain("`to` before `from`");
    expect(text(availability)).toContain("A slot that has already started is not listed");
    expect(text(availability)).toContain(
      "one entry for each day, with an empty `slots` on a day that has none",
    );
    expect(text(answerBlock(availability, "404"))).toContain(
      "The service is not an active service of the organization",
    );
    // The form's options ask nothing.
    expect(operationBlock(`${PREFIX}/options`, "GET")).not.toMatch(/in: query/);
  });

  it("declares the formats as closed components, with nothing of a professional but its id and name", () => {
    for (const name of [
      "AgendaOptions",
      "AgendaSlot",
      "AgendaAvailability",
      "AgendaAppointmentCreate",
      "AgendaNoFieldRequest",
      "AgendaCancelRequest",
      "AgendaRescheduleRequest",
    ]) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
    }
    expect(propertiesOf("AgendaOptions")).toEqual([
      "timezone",
      "today",
      "services",
      "professionals",
    ]);
    expect(propertiesOf("AgendaSlot")).toEqual(["start_time", "end_time", "professionals"]);
    expect(componentBlock("AgendaSlot")).toContain("minItems: 1");
    expect(propertiesOf("AgendaAppointmentCreate")).toEqual([
      "service_id",
      "professional_id",
      "date",
      "start_time",
      "customer_id",
      "customer_name",
      "customer_phone",
    ]);
    expect(propertiesOf("AgendaCancelRequest")).toEqual(["reason"]);
    expect(propertiesOf("AgendaRescheduleRequest")).toEqual([
      "date",
      "start_time",
      "professional_id",
    ]);
    expect(componentBlock("AgendaNoFieldRequest")).toContain("properties: {}");
    // The bounds the formats repeat.
    expect(componentBlock("AgendaAppointmentCreate")).toContain(
      "customer_name: { type: string, minLength: 1, maxLength: 200 }",
    );
    expect(componentBlock("AgendaAppointmentCreate")).toContain(
      "customer_phone: { type: string, minLength: 1, maxLength: 40 }",
    );
    expect(text(componentBlock("AgendaCancelRequest"))).toContain("minLength: 1 maxLength: 500");
    for (const name of ["AgendaOptions", "AgendaSlot", "AgendaAvailability"]) {
      expect(componentBlock(name), name).not.toMatch(/^ {8,}(\w*email|\w*phone|\w*notes\w*):/m);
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

type Org = "/api/v1/organizations/{organization_id}/agenda";
type Options = paths[`${Org}/options`]["get"];
type Availability = paths[`${Org}/availability`]["get"];
type Book = paths[`${Org}/appointments`]["post"];
type Confirm = paths[`${Org}/appointments/{id}/confirm`]["post"];
type Cancel = paths[`${Org}/appointments/{id}/cancel`]["post"];
type Reschedule = paths[`${Org}/appointments/{id}/reschedule`]["post"];

type AvailabilityQuery = NonNullable<Availability["parameters"]["query"]>;
type BodyOf<T> = T extends { requestBody?: infer R } ? Json<NonNullable<R>> : never;

export type AgendaWriteContractAssertions = [
  // Answers.
  Expect<Same<Api["AgendaOptions"], z.infer<typeof AgendaOptionsSchema>>>,
  Expect<Same<Api["AgendaSlot"], z.infer<typeof AgendaSlotSchema>>>,
  Expect<Same<Api["AgendaAvailability"], z.infer<typeof AgendaAvailabilitySchema>>>,
  Expect<Same<Json<Options["responses"]["200"]>, Api["AgendaOptions"]>>,
  Expect<Same<Json<Availability["responses"]["200"]>, Api["AgendaAvailability"]>>,
  Expect<Same<Json<Book["responses"]["201"]>, z.infer<typeof AgendaAppointmentSchema>>>,
  Expect<Same<Json<Confirm["responses"]["200"]>, z.infer<typeof AgendaAppointmentSchema>>>,
  Expect<Same<Json<Cancel["responses"]["200"]>, z.infer<typeof AgendaAppointmentSchema>>>,
  Expect<Same<Json<Reschedule["responses"]["200"]>, z.infer<typeof AgendaAppointmentSchema>>>,
  // What the routes take.
  Expect<Same<AvailabilityQuery, z.input<typeof agendaAvailabilityQuerySchema>>>,
  Expect<Same<Api["AgendaAppointmentCreate"], z.input<typeof agendaAppointmentCreateSchema>>>,
  Expect<Same<Api["AgendaNoFieldRequest"], z.input<typeof agendaNoFieldSchema>>>,
  Expect<Same<Api["AgendaCancelRequest"], z.input<typeof agendaCancelSchema>>>,
  Expect<Same<Api["AgendaRescheduleRequest"], z.input<typeof agendaRescheduleSchema>>>,
  Expect<Same<BodyOf<Book>, Api["AgendaAppointmentCreate"]>>,
  Expect<Same<BodyOf<Confirm>, Api["AgendaNoFieldRequest"]>>,
  Expect<Same<BodyOf<Cancel>, Api["AgendaCancelRequest"]>>,
  Expect<Same<BodyOf<Reschedule>, Api["AgendaRescheduleRequest"]>>,
  // The day and the time of a reschedule are both required; a booking's customer is optional by field.
  Expect<Equal<Api["AgendaRescheduleRequest"]["date"], string>>,
  Expect<Equal<Api["AgendaRescheduleRequest"]["start_time"], string>>,
  Expect<Equal<Api["AgendaAppointmentCreate"]["customer_id"], string | undefined>>,
  Expect<Equal<Api["AgendaAppointmentCreate"]["customer_name"], string | undefined>>,
  // A slot names who is free: an id and a name, nothing else.
  Expect<Equal<keyof Api["AgendaSlot"]["professionals"][number], "id" | "name">>,
  Expect<Equal<keyof Api["AgendaOptions"]["professionals"][number], "id" | "name">>,
  // Only a reschedule's answer names what it replaced: a text or null, in every answer.
  Expect<Equal<Api["AgendaAppointment"]["replaces"], string | null>>,
];
