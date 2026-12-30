/**
 * Contract test of the four areas of an organization (services,
 * professionals, customers, agenda and the AI's autonomy) in
 * openapi/bevox-backend-v1.yaml, written before their routes.
 *
 * It holds what must not drift while several people write the routes and the
 * screens from the contract:
 *
 *  - the list of routes, each with its method, its minimum role, its module
 *    and its answers, and no other route under the areas' paths;
 *  - who the routes take (a Bevox login, a partner's person and a partner key;
 *    the older routes, a login only), and where `Idempotency-Key` is asked (a
 *    POST and a PATCH that write, never a read, a PUT or a DELETE);
 *  - the personal data: a list never carries a whole phone, an e-mail or
 *    notes; no answer carries a professional's e-mail or phone; a search term
 *    travels in a body, never in an address; what a member with the role
 *    `professional_viewer` gets of the agenda is said in the routes and in the
 *    formats;
 *  - the revision conflicts, the error codes and the closed formats.
 *
 * Each module's own test, written with its routes, compares its route table
 * and its zod formats with the contract, as the team's and the FAQ's do.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const ORG = "/api/v1/organizations/{organization_id}";

type Role = "professional_viewer" | "operator" | "admin";
type Module = "services" | "professionals" | "customers" | "agenda" | "autonomy";

interface AreaRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  minimum: Role;
  module: Module;
  /** The success status and the component it answers. */
  success: [status: "200" | "201", component: string];
  /** The component of the body, when the route takes one. */
  body?: string;
  /** Asks for `Idempotency-Key`: a POST or a PATCH that writes. */
  idempotent: boolean;
  /** Names a 409 with this code. */
  conflict?: string;
  /** Only a Bevox login opens it: an older route without the partner's door. */
  loginOnly: boolean;
}

/**
 * The routes of the areas, one a line: the method, the path (after the
 * organization's prefix, or whole), the minimum role, the module, the success
 * status and its component, and then what applies: `body=` the component of
 * the body, `key` for `Idempotency-Key`, `409=` the code of its conflict,
 * `login` for an older route that only a Bevox login opens.
 */
const TABLE = `
GET    /services                                  operator            services      200 ServiceList
POST   /services                                  admin               services      201 Service                    body=ServiceCreate key
GET    /services/{id}                             operator            services      200 Service
PATCH  /services/{id}                             admin               services      200 Service                    body=ServicePatch key 409=SERVICE_VERSION_CONFLICT
DELETE /services/{id}                             admin               services      200 ServiceDeactivated
GET    /services/{id}/professionals               operator            services      200 ServiceProfessionalList
GET    /professionals                             operator            professionals 200 ProfessionalList
POST   /professionals                             admin               professionals 201 ProfessionalCard           body=ProfessionalCreate key
GET    /professionals/{id}                        operator            professionals 200 ProfessionalCard
PATCH  /professionals/{id}                        admin               professionals 200 ProfessionalCard           body=ProfessionalPatch key 409=PROFESSIONAL_VERSION_CONFLICT
DELETE /professionals/{id}                        admin               professionals 200 ProfessionalDeactivated
PUT    /professionals/{id}/hours                  admin               professionals 200 ProfessionalCard           body=ProfessionalHoursPut 409=PROFESSIONAL_VERSION_CONFLICT
PUT    /professionals/{id}/services               admin               professionals 200 ProfessionalCard           body=ProfessionalServicesPut 409=PROFESSIONAL_VERSION_CONFLICT
GET    /professionals/{id}/time-off               operator            professionals 200 ProfessionalTimeOffList
POST   /professionals/{id}/time-off               admin               professionals 201 ProfessionalTimeOffCreated body=ProfessionalTimeOffCreate key
DELETE /professionals/{id}/time-off/{time_off_id} admin               professionals 200 ProfessionalTimeOffDeleted
GET    /customers                                 operator            customers     200 CustomerPage
POST   /customers/search                          operator            customers     200 CustomerPage               body=CustomerSearch
POST   /customers                                 operator            customers     201 CustomerCard               body=CustomerCreate key
GET    /customers/{id}                            operator            customers     200 CustomerCard
PATCH  /customers/{id}                            operator            customers     200 CustomerCard               body=CustomerPatch key 409=CUSTOMER_VERSION_CONFLICT
GET    /customers/{id}/appointments               operator            customers     200 CustomerAppointmentPage
GET    /api/v1/customers/{id}/profile             operator            customers     200 CustomerProfile            login
GET    /api/v1/customers/{id}/facts               operator            customers     200 CustomerFactList           login
GET    /api/v1/customers/{id}/export              admin               customers     200 CustomerExport             login
GET    /agenda/appointments                       professional_viewer agenda        200 AgendaAppointmentList
GET    /agenda/summary                            professional_viewer agenda        200 AgendaSummary
GET    /agenda/appointments/{id}                  professional_viewer agenda        200 AgendaAppointment
GET    /agenda/options                            operator            agenda        200 AgendaOptions
GET    /agenda/availability                       operator            agenda        200 AgendaAvailability
POST   /agenda/appointments                       operator            agenda        201 AgendaAppointment          body=AgendaAppointmentCreate key 409=CONFLICT
POST   /agenda/appointments/{id}/confirm          operator            agenda        200 AgendaAppointment          body=AgendaNoFieldRequest key 409=APPOINTMENT_INVALID_STATE
POST   /agenda/appointments/{id}/cancel           operator            agenda        200 AgendaAppointment          body=AgendaCancelRequest key 409=APPOINTMENT_INVALID_STATE
POST   /agenda/appointments/{id}/reschedule       operator            agenda        200 AgendaAppointment          body=AgendaRescheduleRequest key 409=APPOINTMENT_INVALID_STATE
GET    /autonomy                                  admin               autonomy      200 Autonomy
PATCH  /autonomy                                  admin               autonomy      200 Autonomy                   body=AutonomyPatch key 409=AUTONOMY_VERSION_CONFLICT
`;

const ROUTES: AreaRoute[] = TABLE.trim()
  .split("\n")
  .map((line) => {
    const [method, path, minimum, module, status, component, ...more] = line.trim().split(/\s+/);
    const option = (name: string) => more.find((m) => m.startsWith(`${name}=`))?.split("=")[1];
    return {
      method: method as AreaRoute["method"],
      path: path!.startsWith("/api/") ? path! : `${ORG}${path!}`,
      minimum: minimum as Role,
      module: module as Module,
      success: [status as "200" | "201", component!],
      body: option("body"),
      idempotent: more.includes("key"),
      conflict: option("409"),
      loginOnly: more.includes("login"),
    };
  });

/** The calendar routes from before the areas: a login only, under the `agenda` module. */
const OLD_CALENDAR: Array<[method: string, path: string, minimum: Role]> = [
  ["GET", `${ORG}/calendars`, "operator"],
  ["POST", `${ORG}/calendars`, "admin"],
  ["POST", `${ORG}/professionals/{professionalId}/schedule-overrides`, "admin"],
  ["GET", `${ORG}/calendars/{id}/availability`, "operator"],
  ["POST", `${ORG}/calendars/{id}/appointments`, "operator"],
  ["PATCH", `${ORG}/appointments/{id}`, "operator"],
  ["POST", `${ORG}/appointments/{id}/cancel`, "operator"],
  ["POST", `${ORG}/appointments/{id}/confirm`, "operator"],
  ["POST", `${ORG}/appointments/{id}/complete`, "operator"],
  ["POST", `${ORG}/appointments/{id}/no-show`, "operator"],
];

/**
 * The one operation under the areas' paths that is no route of the list: the
 * older write of a fact, whose body and answer are as they were. Who may call
 * it is in the customers' own contract test.
 */
const OLDER_WRITE = ["POST /api/v1/customers/{id}/facts"];

const label = (r: Pick<AreaRoute, "method" | "path">) => `${r.method} ${r.path}`;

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
  [...operation.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]!);

const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const operationOf = (r: Pick<AreaRoute, "method" | "path">) =>
  operationBlock(r.path, r.method) ?? "";

/** Every format a route of the areas answers or takes, and the ones they are made of. */
const AREA_COMPONENTS = yamlLines
  .slice(yamlLines.indexOf("  schemas:"), yamlLines.indexOf("  responses:"))
  .map(
    (line) => /^ {4}((?:Service|Professional|Customer|Agenda|Autonomy)[A-Za-z]*):$/.exec(line)?.[1],
  )
  .filter((name): name is string => name !== undefined);

describe("openapi contract — the four areas", () => {
  it("has the thirty-six routes of the areas, and is contract 1.34.0", () => {
    expect(ROUTES).toHaveLength(36);
    expect(new Set(ROUTES.map(label)).size).toBe(36);
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.34\.0$/m);
  });

  it("declares every route with its method", () => {
    expect(ROUTES.filter((r) => operationBlock(r.path, r.method) === null).map(label)).toEqual([]);
  });

  it("declares nothing under the areas' paths that is not in the list", () => {
    const known = new Set([...ROUTES.map(label), ...OLDER_WRITE]);
    const old = new Set(OLD_CALENDAR.map(([, path]) => path));
    const areaPath =
      /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/(services|professionals|customers|agenda|autonomy)(\/\S*)?|\/api\/v1\/customers\/\S+):$/;
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = areaPath.exec(line)?.[1];
      if (path === undefined || old.has(path)) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    expect(declared.length).toBe(ROUTES.length + OLDER_WRITE.length);
    expect(declared.filter((route) => !known.has(route))).toEqual([]);
  });

  it("answers every route with its component, only its success status, and its refusals", () => {
    for (const r of ROUTES) {
      const operation = operationOf(r);
      const [status, component] = r.success;
      expect(answerBlock(operation, status), label(r)).toContain(
        `$ref: "#/components/schemas/${component}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== status)) {
        expect(answerBlock(operation, other), `${label(r)} ${other}`).toBeNull();
      }
      for (const refusal of ["400", "401", "403", "404"]) {
        expect(answerBlock(operation, refusal), `${label(r)} ${refusal}`).not.toBeNull();
      }
      expect(answerBlock(operation, "400"), label(r)).toContain("`INVALID_INPUT`");
      expect(answerBlock(operation, "404"), label(r)).toContain("(`NOT_FOUND`)");
      expect(answerBlock(operation, "409") !== null, label(r)).toBe(r.conflict !== undefined);
      if (r.conflict) expect(answerBlock(operation, "409"), label(r)).toContain(r.conflict);
    }
  });

  it("takes a body where the route has one, a component of its area", () => {
    for (const r of ROUTES) {
      const operation = operationOf(r);
      if (r.body) {
        expect(operation, label(r)).toContain(
          `requestBody:\n        required: ${/NoField|Cancel/.test(r.body) ? "false" : "true"}`,
        );
        expect(operation.slice(operation.indexOf("requestBody:")), label(r)).toContain(
          `$ref: "#/components/schemas/${r.body}"`,
        );
      } else {
        expect(operation, label(r)).not.toMatch(/^ {6}requestBody:/m);
      }
    }
  });

  it("answers no free object on any route of the areas", () => {
    for (const r of ROUTES) {
      expect(operationOf(r), label(r)).not.toContain("additionalProperties: true");
      expect(operationOf(r), label(r)).not.toContain("GenericResource");
      expect(operationOf(r), label(r)).not.toContain("ResourceList");
    }
  });

  it("names the minimum role and the module of every route, in its description and its 403", () => {
    for (const r of ROUTES) {
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain(`\`${r.minimum}\``);
      expect(operation, label(r)).toContain(`\`${r.module}\` module`);
      expect(forbidden, label(r)).toContain(`the \`${r.module}\` module (\`details.module\`)`);
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
      if (r.minimum === "professional_viewer") {
        expect(operation, label(r)).toContain("with any organization role");
      } else {
        expect(operation, label(r)).toContain(`organization role \`${r.minimum}\` or above`);
        expect(forbidden, label(r)).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      }
    }
  });

  it("takes a login, a partner's person and a partner key; the older routes, a login only", () => {
    for (const r of ROUTES) {
      const operation = operationOf(r);
      expect(operation, label(r)).toContain("- clerkBearer: []");
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      for (const scheme of ["embedAccess", "partnerKey"]) {
        expect(operation.includes(`- ${scheme}: []`), `${label(r)} ${scheme}`).toBe(!r.loginOnly);
      }
      // The per-key limit of the partner key.
      expect(/^ {8}"429":/m.test(operation), label(r)).toBe(!r.loginOnly);
      if (r.loginOnly) {
        expect(text(operation), label(r)).toContain(
          "A partner key and an embed access token are not taken here: 401.",
        );
      } else {
        expect(text(operation), label(r)).toContain(
          `each only with the \`${r.module}\` module in its effective access`,
        );
      }
    }
  });

  it("asks Idempotency-Key of the POST and PATCH writes, and of nothing else", () => {
    for (const r of ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.idempotent);
      if (r.idempotent) expect(["POST", "PATCH"], label(r)).toContain(r.method);
    }
    // A search is a read that travels in a body: no key, and its route says so.
    expect(text(operationOf({ method: "POST", path: `${ORG}/customers/search` }))).toContain(
      "takes no `Idempotency-Key`",
    );
  });

  it("carries the revision in every change of a service, a professional, a customer and the mode", () => {
    for (const r of ROUTES.filter((route) => route.conflict?.endsWith("_VERSION_CONFLICT"))) {
      expect(answerBlock(operationOf(r), "409"), label(r)).toContain("`details.current_revision`");
      expect(componentBlock(r.body!), r.body).toMatch(/^ {6}required: \[base_revision(, \w+)?\]$/m);
      expect(componentBlock(r.body!), r.body).toContain(
        "base_revision: { type: integer, minimum: 1 }",
      );
    }
    for (const name of [
      "Service",
      "ProfessionalSummary",
      "ProfessionalCard",
      "CustomerCard",
      "Autonomy",
    ]) {
      expect(propertiesOf(name), name).toContain("revision");
    }
    // An appointment has no revision: its status decides.
    expect(propertiesOf("AgendaAppointment")).not.toContain("revision");
    for (const verb of ["confirm", "cancel", "reschedule"]) {
      const conflict = answerBlock(
        operationOf({ method: "POST", path: `${ORG}/agenda/appointments/{id}/${verb}` }),
        "409",
      );
      expect(conflict, verb).toContain("`details.status`");
    }
  });

  it("lists the error codes of the areas", () => {
    const error = componentBlock("Error");
    for (const code of [
      "SERVICE_VERSION_CONFLICT",
      "PROFESSIONAL_VERSION_CONFLICT",
      "CUSTOMER_VERSION_CONFLICT",
      "AUTONOMY_VERSION_CONFLICT",
      "APPOINTMENT_INVALID_STATE",
    ]) {
      expect(error, code).toMatch(new RegExp(`^ {16}- ${code}$`, "m"));
    }
  });

  it("declares the formats of the areas as closed components", () => {
    expect(AREA_COMPONENTS.length).toBe(52);
    for (const name of AREA_COMPONENTS) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
    }
  });

  it("names the five modules of the areas where an access names its modules", () => {
    for (const name of ["TeamAdjustments", "TeamProfileModule"]) {
      const enums = componentBlock(name).match(/enum: \[diagnostic, [a-z, ]+\]/g) ?? [];
      expect(enums.length, name).toBeGreaterThan(0);
      for (const line of enums) {
        // The two modules after them are held by the contract test of the approvals.
        expect(line, name).toMatch(
          /^enum: \[diagnostic, faq, team, services, professionals, customers, agenda, autonomy(, [a-z]+)*\]$/,
        );
      }
    }
  });

  // ----- Personal data -----

  it("a line of the customers' list has the name and the end of the phone, nothing else", () => {
    expect(propertiesOf("CustomerSummary")).toEqual(["id", "full_name", "phone_tail"]);
    expect(componentBlock("CustomerSummary")).toContain("pattern: '^\\d{4}$'");
    expect(componentBlock("CustomerPage")).toContain(
      '$ref: "#/components/schemas/CustomerSummary"',
    );
    // The list and the search answer that page, and only the card has the contact.
    for (const [method, path] of [
      ["GET", `${ORG}/customers`],
      ["POST", `${ORG}/customers/search`],
    ] as const) {
      expect(answerBlock(operationOf({ method, path }), "200"), path).toContain(
        '$ref: "#/components/schemas/CustomerPage"',
      );
    }
    for (const field of ["primary_phone", "primary_email", "notes_internal"]) {
      expect(propertiesOf("CustomerCard"), field).toContain(field);
    }
  });

  it("a search term travels in a body, never in an address", () => {
    const list = operationOf({ method: "GET", path: `${ORG}/customers` });
    expect(queryOf(list)).toEqual(["page", "per_page"]);
    expect(propertiesOf("CustomerSearch")).toEqual(["q", "page", "per_page"]);
    expect(componentBlock("CustomerSearch")).toContain(
      "q: { type: string, minLength: 2, maxLength: 80 }",
    );
    // No route of the areas takes a name, a phone, an e-mail or a free text in its address.
    const allowed = new Set([
      "active",
      "page",
      "per_page",
      "from",
      "to",
      "professional_id",
      "service_id",
    ]);
    for (const r of ROUTES) {
      expect(
        queryOf(operationOf(r)).filter((name) => !allowed.has(name)),
        label(r),
      ).toEqual([]);
    }
  });

  it("no answer carries a professional's e-mail or phone", () => {
    for (const name of [
      "ProfessionalSummary",
      "ProfessionalCard",
      "ProfessionalServiceRef",
      "ServiceProfessional",
      "AgendaProfessional",
    ]) {
      const properties = propertiesOf(name);
      expect(
        properties.filter((p) => /mail|phone/.test(p)),
        name,
      ).toEqual([]);
    }
    expect(propertiesOf("AgendaProfessional")).toEqual(["id", "name"]);
    expect(propertiesOf("ProfessionalSummary")).toContain("hours_summary");
    expect(propertiesOf("ProfessionalCard")).toEqual(
      expect.arrayContaining(["timezone", "hours", "services"]),
    );
  });

  it("the customer of an appointment is a name and a phone: no e-mail, no notes", () => {
    expect(propertiesOf("AgendaCustomer")).toEqual(["id", "name", "phone"]);
    expect(propertiesOf("CustomerAppointment")).toEqual([
      "id",
      "date",
      "start_time",
      "service_name",
      "professional_name",
      "status",
    ]);
    for (const name of ["AgendaAppointment", "AgendaCustomer", "CustomerAppointment"]) {
      expect(componentBlock(name), name).not.toMatch(/^ {8,}(\w*email|\w*notes\w*):/m);
    }
  });

  it("says what a member with the role professional_viewer gets of the agenda", () => {
    const customer = text(componentBlock("AgendaCustomer"));
    expect(customer).toContain("Always null for a caller with the role `professional_viewer`");
    const appointment = text(componentBlock("AgendaAppointment"));
    expect(appointment).toContain("only ever gets an appointment of the professional");
    expect(appointment).toContain("`customer.phone` and `cancellation_reason` null");
    for (const path of [`${ORG}/agenda/appointments`, `${ORG}/agenda/summary`]) {
      const operation = text(operationOf({ method: "GET", path }));
      expect(operation, path).toContain("A caller with the role `professional_viewer` gets only");
      expect(operation, path).toContain("whatever `professional_id` says");
      expect(operation, path).toContain("`linked` is false");
    }
    const one = operationOf({ method: "GET", path: `${ORG}/agenda/appointments/{id}` });
    expect(text(one)).toContain("answer 404, exactly as one that does not exist");
    expect(text(answerBlock(one, "404"))).toContain("(role `professional_viewer`)");
    for (const name of ["AgendaAppointmentList", "AgendaSummary"]) {
      expect(propertiesOf(name), name).toEqual(
        expect.arrayContaining(["timezone", "today", "linked"]),
      );
    }
    // It reads its own agenda and nothing else: every other route of the areas asks more.
    const open = ROUTES.filter((r) => r.minimum === "professional_viewer").map(label);
    expect(open).toEqual([
      `GET ${ORG}/agenda/appointments`,
      `GET ${ORG}/agenda/summary`,
      `GET ${ORG}/agenda/appointments/{id}`,
    ]);
  });

  it("says that the dates and the times of the agenda are in the business's time zone", () => {
    for (const name of [
      "AgendaAppointment",
      "AgendaAppointmentCreate",
      "AgendaRescheduleRequest",
    ]) {
      expect(text(componentBlock(name)), name).toContain("business's time zone");
    }
    for (const name of ["AgendaAppointmentList", "AgendaSummary", "AgendaOptions"]) {
      expect(text(componentBlock(name)), name).toContain(
        "Today's date in the business's time zone.",
      );
    }
    expect(propertiesOf("AgendaAppointment")).toEqual(
      expect.arrayContaining(["date", "start_time", "end_time", "start_at", "end_at"]),
    );
  });

  it("money is an integer of cents", () => {
    for (const name of ["Service", "AgendaService"]) {
      expect(componentBlock(name), name).toMatch(
        /price_cents:\n {10}type: \[integer, "null"\]\n {10}minimum: 0\n {10}maximum: 99999999/,
      );
    }
    expect(componentBlock("ServiceCreate")).toMatch(
      /price_cents:\n {10}type: integer\n {10}minimum: 0\n {10}maximum: 99999999/,
    );
  });

  it("the calendar routes from before the areas take a login only, under the agenda module", () => {
    for (const [method, path, minimum] of OLD_CALENDAR) {
      const operation = operationBlock(path, method) ?? "";
      const name = `${method} ${path}`;
      expect(operation, name).toContain("- clerkBearer: []");
      for (const scheme of ["embedAccess", "partnerKey", "staffBearer"]) {
        expect(operation, `${name} ${scheme}`).not.toContain(`- ${scheme}: []`);
      }
      expect(text(operation), name).toContain(
        `a Bevox login with the organization role \`${minimum}\` or above and the \`agenda\` module`,
      );
      expect(text(answerBlock(operation, "403")), name).toContain(
        `below \`${minimum}\` (\`details.required_role\`)`,
      );
    }
  });

  it("keeps src/types/api.ts generated from the contract of the areas", () => {
    const types = readFileSync(resolve(root, "src/types/api.ts"), "utf8");
    for (const r of ROUTES) expect(types, r.path).toContain(`"${r.path}"`);
    for (const name of AREA_COMPONENTS)
      expect(types, name).toMatch(new RegExp(`^ {8}${name}: \\S`, "m"));
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format gains what it must not carry. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type Api = components["schemas"];
type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
/** Whether a format has none of the keys. */
type Without<T, K extends string> = Extract<keyof T, K> extends never ? true : false;

type CustomerListAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/customers"]["get"]["responses"]["200"]
>;
type CustomerSearchAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/customers/search"]["post"]["responses"]["200"]
>;
type CustomerListQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/customers"]["get"]["parameters"]["query"]
>;
type AgendaListAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/agenda/appointments"]["get"]["responses"]["200"]
>;
type RescheduleAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/agenda/appointments/{id}/reschedule"]["post"]["responses"]["200"]
>;

export type AreasContractAssertions = [
  // A line of a list of customers: the name and the end of the phone.
  Expect<Equal<keyof Api["CustomerSummary"], "id" | "full_name" | "phone_tail">>,
  Expect<Equal<CustomerListAnswer["data"][number], Api["CustomerSummary"]>>,
  Expect<Equal<CustomerSearchAnswer, CustomerListAnswer>>,
  Expect<Equal<keyof CustomerListQuery, "page" | "per_page">>,
  // A professional never comes with its e-mail or phone.
  Expect<Without<Api["ProfessionalSummary"], "email" | "phone">>,
  Expect<Without<Api["ProfessionalCard"], "email" | "phone">>,
  Expect<Equal<keyof Api["AgendaProfessional"], "id" | "name">>,
  // The customer of an appointment: a name and a phone that may be withheld.
  Expect<Equal<keyof Api["AgendaCustomer"], "id" | "name" | "phone">>,
  Expect<Equal<Api["AgendaCustomer"]["phone"], string | null>>,
  Expect<Equal<Api["AgendaAppointment"]["cancellation_reason"], string | null>>,
  Expect<Equal<AgendaListAnswer["items"][number], Api["AgendaAppointment"]>>,
  Expect<Equal<AgendaListAnswer["linked"], boolean>>,
  Expect<Equal<RescheduleAnswer, Api["AgendaAppointment"]>>,
  // Money in cents; a revision on what two people may change at once.
  Expect<Equal<Api["Service"]["price_cents"], number | null>>,
  Expect<Equal<Api["ServicePatch"]["base_revision"], number>>,
  Expect<Equal<Api["ProfessionalPatch"]["base_revision"], number>>,
  Expect<Equal<Api["ProfessionalHoursPut"]["base_revision"], number>>,
  Expect<Equal<Api["ProfessionalServicesPut"]["base_revision"], number>>,
  Expect<Equal<Api["CustomerPatch"]["base_revision"], number>>,
  Expect<Equal<Api["AutonomyPatch"]["base_revision"], number>>,
];
