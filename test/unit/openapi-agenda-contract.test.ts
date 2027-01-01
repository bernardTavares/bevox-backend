/**
 * Contract test of the agenda's routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`AGENDA_ROUTES`) is declared under the
 *    organization prefix, with its method; the agenda operations the contract
 *    declares and no route serves yet are exactly the ones listed here
 *    (`NOT_SERVED_YET`), a list that only shrinks; the staff has no agenda
 *    route;
 *  - every success answer points at an `Agenda*` component, with the status
 *    the route answers, and no agenda route answers a free object;
 *  - a read declares no body and no `Idempotency-Key`;
 *  - the routes list the login, the embed access token and the partner key,
 *    and name their minimum role and the module `agenda`;
 *  - the period: `from` and `to` come together or not at all on the list
 *    (without them, the week of the business's today), both are required on
 *    the summary, and the list's answer always says its period;
 *  - what a caller with the role `professional_viewer` gets, and the same 404
 *    for an appointment that is not the caller's to read;
 *  - compile time: the zod wire formats of src/modules/agenda/schemas.ts and
 *    the contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  AGENDA_LIST_MAX_DAYS,
  AGENDA_MINIMUM,
  AGENDA_SUMMARY_MAX_DAYS,
} from "@/modules/agenda/policy.js";
import { AGENDA_MODULE, AGENDA_ROUTES, type AgendaRoute } from "@/modules/agenda/route-table.js";
import { AGENDA_ORGANIZATION_PREFIX } from "@/modules/agenda/routes.js";
import {
  AGENDA_SOURCES,
  AGENDA_STATUSES,
  type AgendaAppointmentListSchema,
  type AgendaAppointmentSchema,
  type AgendaCustomerSchema,
  type agendaListQuerySchema,
  type AgendaProfessionalSchema,
  type AgendaServiceSchema,
  type agendaSummaryQuerySchema,
  type AgendaSummarySchema,
} from "@/modules/agenda/schemas.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/agenda";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/agenda";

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
const label = (r: AgendaRoute) => `${r.method} ${r.path}`;
const operationOf = (r: AgendaRoute) => operationBlock(pathOf(r), r.method) ?? "";

/** The component each read answers. */
const READS: Record<string, string> = {
  "GET /appointments": "AgendaAppointmentList",
  "GET /summary": "AgendaSummary",
  "GET /appointments/:id": "AgendaAppointment",
};
const reads = AGENDA_ROUTES.filter((r) => label(r) in READS);

/**
 * What the contract declares under the agenda and no route of the table
 * serves yet: the routes that write, and what their form needs. A line leaves
 * this list when its route enters the table; nothing is ever added to it.
 */
const NOT_SERVED_YET = [
  `GET ${PREFIX}/options`,
  `GET ${PREFIX}/availability`,
  `POST ${PREFIX}/appointments`,
  `POST ${PREFIX}/appointments/{id}/confirm`,
  `POST ${PREFIX}/appointments/{id}/cancel`,
  `POST ${PREFIX}/appointments/{id}/reschedule`,
];

describe("openapi contract — agenda reads", () => {
  it("has the three reads to check, under the prefix the server mounts", () => {
    expect(reads.map(label).sort()).toEqual(Object.keys(READS).sort());
    expect(contractPath(AGENDA_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("is contract 1.35.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.35\.0$/m);
  });

  it("declares every route of the table with its method", () => {
    const missing = AGENDA_ROUTES.filter((r) => operationBlock(pathOf(r), r.method) === null).map(
      (r) => `${r.method} ${pathOf(r)}`,
    );
    expect(missing).toEqual([]);
  });

  it("declares no agenda operation besides the table's and the ones not served yet, and none for the staff", () => {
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
    const pending = NOT_SERVED_YET.filter((route) => !served.includes(route));
    expect(declared.sort()).toEqual([...served, ...pending].sort());
    expect(yamlLines.filter((line) => line.startsWith(`  ${STAFF_PREFIX}`))).toEqual([]);
  });

  it("answers every read with its Agenda component, and only with 200", () => {
    for (const r of reads) {
      expect(answerBlock(operationOf(r), "200"), label(r)).toContain(
        `$ref: "#/components/schemas/${READS[label(r)]}"`,
      );
      for (const other of ["201", "202", "204"]) {
        expect(answerBlock(operationOf(r), other), `${label(r)} ${other}`).toBeNull();
      }
      // A read conflicts with nothing.
      expect(answerBlock(operationOf(r), "409"), label(r)).toBeNull();
    }
  });

  it("a read declares no body and no Idempotency-Key, and says it writes nothing", () => {
    for (const r of reads) {
      const operation = operationOf(r);
      expect(r.write, label(r)).toBe(false);
      expect(operation, label(r)).not.toMatch(/^ {6}requestBody:/m);
      expect(operation, label(r)).not.toContain("IdempotencyKey");
      expect(text(operation), label(r)).toContain("Writes nothing.");
    }
  });

  it("answers no free object on any read", () => {
    for (const r of reads) {
      const operation = operationOf(r);
      expect(operation, label(r)).not.toContain("additionalProperties: true");
      expect(operation, label(r)).not.toContain("GenericResource");
      expect(operation, label(r)).not.toContain("ResourceList");
    }
  });

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of reads) {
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

  it("opens the reads to every organization role, under the module agenda", () => {
    expect(AGENDA_MODULE).toBe("agenda");
    for (const r of reads) {
      expect(r.minimum, label(r)).toBe(AGENDA_MINIMUM.read);
      expect(r.minimum, label(r)).toBe("professional_viewer");
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain(
        "with any organization role (`professional_viewer` or above)",
      );
      expect(operation, label(r)).toContain(
        "each only with the `agenda` module in its effective access",
      );
      expect(forbidden, label(r)).toContain(
        "A Bevox login or a partner's person does not have the `agenda` module (`details.module`)",
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
      // No role is refused: the 403 names none.
      expect(forbidden, label(r)).not.toContain("`details.required_role`");
    }
  });

  it("the list takes its period whole or not at all; the summary always", () => {
    const list = operationBlock(`${PREFIX}/appointments`, "GET") ?? "";
    const summary = operationBlock(`${PREFIX}/summary`, "GET") ?? "";
    const query = (operation: string) =>
      [...operation.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]);
    expect(query(list)).toEqual(["from", "to", "professional_id"]);
    expect(query(summary)).toEqual(["from", "to", "professional_id"]);

    for (const name of ["from", "to"]) {
      expect(parameterBlock(list, name), `list ${name}`).toContain("required: false");
      expect(parameterBlock(summary, name), `summary ${name}`).toContain("required: true");
      for (const operation of [list, summary]) {
        expect(parameterBlock(operation, name), name).toContain(
          "schema: { type: string, pattern: '^\\d{4}-\\d{2}-\\d{2}$' }",
        );
      }
    }
    for (const operation of [list, summary]) {
      const professional = parameterBlock(operation, "professional_id");
      expect(professional).toContain("required: false");
      expect(professional).toContain("schema: { type: string, format: uuid }");
      expect(text(professional)).toContain("matches nothing");
    }

    // Without the two, the week of the business's today.
    expect(text(list)).toContain("`from` and `to` come together or not at all");
    expect(text(list)).toContain("the week of the business's today, from its Monday to its Sunday");
    expect(text(parameterBlock(list, "from"))).toContain("Only together with `to`");
    expect(text(parameterBlock(list, "to"))).toContain("Only together with `from`");
    expect(text(answerBlock(list, "400"))).toContain("only one of `from` and `to`");
    expect(text(answerBlock(summary, "400"))).toContain("`from` or `to` missing or no date");

    // How long a period may be, as the rules have it.
    expect(AGENDA_LIST_MAX_DAYS).toBe(7);
    expect(AGENDA_SUMMARY_MAX_DAYS).toBe(42);
    expect(text(list)).toContain("at most seven days");
    expect(text(answerBlock(list, "400"))).toContain("more than seven days");
    expect(text(summary)).toContain("at most forty-two days");
    expect(text(answerBlock(summary, "400"))).toContain("more than forty-two days");
    for (const operation of [list, summary]) {
      expect(text(answerBlock(operation, "400"))).toContain("`to` before `from`");
      expect(text(operation)).toContain("both days counted in the business's time zone");
    }
  });

  it("the list's answer always says its period, in the business's time zone", () => {
    expect(componentBlock("AgendaAppointmentList")).toMatch(
      /^ {6}required: \[timezone, today, from, to, linked, items\]$/m,
    );
    expect(propertiesOf("AgendaAppointmentList")).toEqual([
      "timezone",
      "today",
      "from",
      "to",
      "linked",
      "items",
    ]);
    const list = componentBlock("AgendaAppointmentList");
    for (const name of ["today", "from", "to"]) {
      expect(list, name).toMatch(
        new RegExp(`^ {8}${name}:\\n {10}type: string\\n {10}pattern: '\\^\\\\d\\{4\\}-`, "m"),
      );
    }
    expect(text(list)).toContain("the one asked, or the Monday of the week of `today`");
    expect(text(list)).toContain("the one asked, or the Sunday of the week of `today`");
    expect(text(operationBlock(`${PREFIX}/appointments`, "GET"))).toContain(
      "The answer always says the period it covers (`from`, `to`)",
    );
    // The summary is asked with its period: it does not repeat it.
    expect(propertiesOf("AgendaSummary")).toEqual(["timezone", "today", "linked", "days"]);
    expect(componentBlock("AgendaSummary")).toMatch(
      /^ {6}required: \[timezone, today, linked, days\]$/m,
    );
    expect(componentBlock("AgendaSummary")).toContain("total: { type: integer, minimum: 1 }");
  });

  it("leaves the cancelled ones out of the list and the count, and reads one cancelled or not", () => {
    expect(text(operationBlock(`${PREFIX}/appointments`, "GET"))).toContain(
      "Cancelled appointments are left out",
    );
    expect(text(operationBlock(`${PREFIX}/summary`, "GET"))).toContain(
      "Cancelled appointments are not counted, and only the days that have some are answered",
    );
    expect(text(operationBlock(`${PREFIX}/appointments/{id}`, "GET"))).toContain(
      "One appointment of the organization, cancelled or not",
    );
  });

  it("says what a caller with the role professional_viewer gets", () => {
    for (const path of [`${PREFIX}/appointments`, `${PREFIX}/summary`]) {
      const operation = text(operationBlock(path, "GET"));
      expect(operation, path).toContain("A caller with the role `professional_viewer` gets only");
      expect(operation, path).toContain("whatever `professional_id` says");
      expect(operation, path).toContain("`linked` is false");
    }
    expect(text(operationBlock(`${PREFIX}/appointments`, "GET"))).toContain(
      "never another professional's agenda",
    );
    expect(text(componentBlock("AgendaCustomer"))).toContain(
      "Always null for a caller with the role `professional_viewer`",
    );
    expect(text(componentBlock("AgendaAppointment"))).toContain(
      "`customer.phone` and `cancellation_reason` null",
    );
  });

  it("says whose phone a customer's is: the card's, its channel's when the card has none, or what was typed", () => {
    const customer = text(componentBlock("AgendaCustomer"));
    expect(customer).toContain(
      "a card with no phone answers the phone of the customer's channel, the one its card shows as `channel_phone`",
    );
    expect(customer).toContain(
      "The customer's phone: the card's or, when the card has none, the one of the customer's channel",
    );
    expect(customer).toContain("what was typed at the booking for a customer with no card");
    // Still nothing of it for the lowest role.
    expect(customer).toContain("the server always answers `phone: null`");
    // The card says where that phone comes from.
    expect(text(componentBlock("CustomerCard"))).toContain("channel_phone");
  });

  it("answers an appointment that is not the caller's to read as one that does not exist", () => {
    const one = operationBlock(`${PREFIX}/appointments/{id}`, "GET") ?? "";
    expect(text(one)).toContain("answer 404, exactly as one that does not exist");
    const notFound = text(answerBlock(one, "404"));
    expect(notFound).toContain("The appointment is not the organization's");
    expect(notFound).toContain("(role `professional_viewer`) it is not of the professional");
    expect(notFound).toContain("(`NOT_FOUND`)");
    for (const r of reads) {
      expect(text(answerBlock(operationOf(r), "400")), label(r)).toContain(
        "a path id that is no UUID",
      );
      expect(text(answerBlock(operationOf(r), "404")), label(r)).toContain("(`NOT_FOUND`)");
    }
  });

  it("an appointment's days and times are the business's, strictly HH:MM, with the instants beside", () => {
    const appointment = componentBlock("AgendaAppointment");
    expect(propertiesOf("AgendaAppointment")).toEqual([
      "id",
      "date",
      "start_time",
      "end_time",
      "start_at",
      "end_at",
      "status",
      "source",
      "service",
      "professional",
      "customer",
      "cancellation_reason",
      "replaces",
      "replaced_by",
    ]);
    // Said only by the read of one appointment, so it is not among the required ones.
    expect(appointment).not.toMatch(/required: \[[^\]]*replaced_by/);
    expect(text(appointment)).toContain("Only in the answer of the read of one appointment");
    for (const name of ["start_time", "end_time"]) {
      expect(appointment, name).toMatch(
        new RegExp(
          `^ {8}${name}:\\n {10}type: string\\n {10}pattern: '\\^\\(\\[01\\]\\\\d\\|2\\[0-3\\]\\):\\[0-5\\]\\\\d\\$'`,
          "m",
        ),
      );
    }
    expect(appointment).toContain("start_at: { type: string, format: date-time }");
    expect(appointment).toContain("end_at: { type: string, format: date-time }");
    expect(appointment).toContain(`enum: [${AGENDA_STATUSES.join(", ")}]`);
    expect(appointment).toContain(`enum: [${AGENDA_SOURCES.join(", ")}]`);
    expect(text(appointment)).toContain("Null in every other answer");
  });

  it("never a professional's contact, a customer's e-mail or the team's notes", () => {
    expect(propertiesOf("AgendaProfessional")).toEqual(["id", "name"]);
    expect(propertiesOf("AgendaCustomer")).toEqual(["id", "name", "phone"]);
    expect(propertiesOf("AgendaService")).toEqual([
      "id",
      "name",
      "duration_minutes",
      "price_cents",
      "currency",
    ]);
    for (const name of ["AgendaAppointment", "AgendaCustomer", "AgendaProfessional"]) {
      expect(componentBlock(name), name).not.toMatch(/^ {8,}(\w*email|\w*notes\w*):/m);
    }
  });

  it("declares the formats of the reads as closed components", () => {
    for (const name of [
      "AgendaService",
      "AgendaProfessional",
      "AgendaCustomer",
      "AgendaAppointment",
      "AgendaAppointmentList",
      "AgendaSummary",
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

type List = paths["/api/v1/organizations/{organization_id}/agenda/appointments"]["get"];
type Summary = paths["/api/v1/organizations/{organization_id}/agenda/summary"]["get"];
type One = paths["/api/v1/organizations/{organization_id}/agenda/appointments/{id}"]["get"];

type ListAnswer = Json<List["responses"]["200"]>;
type SummaryAnswer = Json<Summary["responses"]["200"]>;
type OneAnswer = Json<One["responses"]["200"]>;
type ListQuery = NonNullable<List["parameters"]["query"]>;
type SummaryQuery = NonNullable<Summary["parameters"]["query"]>;
/** The periods as the zod queries read them. */
type ZodListQuery = z.input<typeof agendaListQuerySchema>;
type ZodSummaryQuery = z.input<typeof agendaSummaryQuerySchema>;

export type AgendaContractAssertions = [
  // Answers.
  Expect<Same<Api["AgendaService"], z.infer<typeof AgendaServiceSchema>>>,
  Expect<Same<Api["AgendaProfessional"], z.infer<typeof AgendaProfessionalSchema>>>,
  Expect<Same<Api["AgendaCustomer"], z.infer<typeof AgendaCustomerSchema>>>,
  Expect<Same<Api["AgendaAppointment"], z.infer<typeof AgendaAppointmentSchema>>>,
  Expect<Same<Api["AgendaAppointmentList"], z.infer<typeof AgendaAppointmentListSchema>>>,
  Expect<Same<Api["AgendaSummary"], z.infer<typeof AgendaSummarySchema>>>,
  Expect<Same<ListAnswer, Api["AgendaAppointmentList"]>>,
  Expect<Same<SummaryAnswer, Api["AgendaSummary"]>>,
  Expect<Same<OneAnswer, Api["AgendaAppointment"]>>,
  // The periods: optional on the list, required on the summary.
  Expect<Same<ListQuery, ZodListQuery>>,
  Expect<Same<SummaryQuery, ZodSummaryQuery>>,
  Expect<Equal<ListQuery["from"], string | undefined>>,
  Expect<Equal<ListQuery["to"], string | undefined>>,
  Expect<Equal<SummaryQuery["from"], string>>,
  Expect<Equal<SummaryQuery["to"], string>>,
  // The list always says its period.
  Expect<Equal<Api["AgendaAppointmentList"]["from"], string>>,
  Expect<Equal<Api["AgendaAppointmentList"]["to"], string>>,
  Expect<Equal<Api["AgendaAppointmentList"]["linked"], boolean>>,
  // Money in cents; nullable contact; never an e-mail, notes or a professional's contact.
  Expect<Equal<Api["AgendaService"]["price_cents"], number | null>>,
  Expect<Equal<Api["AgendaCustomer"]["phone"], string | null>>,
  Expect<Equal<Api["AgendaAppointment"]["cancellation_reason"], string | null>>,
  Expect<Equal<keyof Api["AgendaProfessional"], "id" | "name">>,
  Expect<Equal<keyof Api["AgendaCustomer"], "id" | "name" | "phone">>,
  Expect<Without<Api["AgendaAppointment"], "revision" | "organization_id" | "calendar_id">>,
];
