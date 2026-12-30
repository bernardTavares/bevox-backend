/**
 * Contract test of the calendar routes from before the areas
 * (src/modules/calendar/routes.ts, `CALENDAR_ROUTES`) against
 * openapi/bevox-backend-v1.yaml:
 *
 *  - the ten routes of the table, each declared under the organization
 *    prefix with its method, and each with the minimum role the contract
 *    names;
 *  - only a Bevox login opens them, under the `agenda` module; their POST and
 *    PATCH carry `Idempotency-Key`, their reads do not;
 *  - the statuses the contract says each action refuses are the ones the rule
 *    of statuses refuses, and the ones it says are a repeat are the rule's
 *    repeats;
 *  - a reschedule requires its day and its time; a calendar's time zone has no
 *    default value;
 *  - compile time: the zod bodies of src/modules/calendar/schemas.ts and the
 *    contract's bodies describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  APPOINTMENT_STATUSES,
  type AppointmentAction,
  decideAppointmentAction,
} from "@/modules/calendar/booking.js";
import { CALENDAR_MODULE, CALENDAR_ROUTES, type CalendarRoute } from "@/modules/calendar/routes.js";
import type {
  availabilityQuery,
  calendarBody,
  cancelBody,
  createAppointmentBody,
  rescheduleBody,
  scheduleOverrideBody,
} from "@/modules/calendar/schemas.js";
import type { paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}";

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => `${PREFIX}${path.replace(/:([A-Za-z_]+)/g, "{$1}")}`;
const label = (r: Pick<CalendarRoute, "method" | "path">) => `${r.method} ${r.path}`;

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

/** The text of one operation of a path item, or an empty text. */
function operationOf(r: Pick<CalendarRoute, "method" | "path">): string {
  const block = pathBlock(contractPath(r.path));
  if (block === null) return "";
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === `    ${r.method.toLowerCase()}:`);
  if (start === -1) return "";
  const end = lines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

/** The text of one answer of an operation, or an empty text. */
function answerOf(operation: string, status: string): string {
  const lines = operation.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`        "${status}":`));
  if (start === -1) return "";
  const end = lines.findIndex((line, i) => i > start && /^ {0,8}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

const text = (block: string) => block.replace(/\s+/g, " ");

/** The statuses a text names, in the order of the list of statuses. */
const statusesIn = (block: string) =>
  APPOINTMENT_STATUSES.filter((status) => block.includes(`\`${status}\``));

/** The ten routes and the minimum the contract gives each. */
const EXPECTED: Array<[method: string, path: string, minimum: string, write: boolean]> = [
  ["GET", "/calendars", "operator", false],
  ["POST", "/calendars", "admin", true],
  ["POST", "/professionals/:professionalId/schedule-overrides", "admin", true],
  ["GET", "/calendars/:id/availability", "operator", false],
  ["POST", "/calendars/:id/appointments", "operator", true],
  ["PATCH", "/appointments/:id", "operator", true],
  ["POST", "/appointments/:id/cancel", "operator", true],
  ["POST", "/appointments/:id/confirm", "operator", true],
  ["POST", "/appointments/:id/complete", "operator", true],
  ["POST", "/appointments/:id/no-show", "operator", true],
];

/** The four changes of status: the last piece of the path, and the rule's action. */
const TRANSITIONS: Array<[verb: string, action: AppointmentAction]> = [
  ["cancel", "cancel"],
  ["confirm", "confirm"],
  ["complete", "complete"],
  ["no-show", "no_show"],
];

describe("openapi contract — the calendar routes from before the areas", () => {
  it("has the ten routes, each with the minimum the contract names", () => {
    expect(
      CALENDAR_ROUTES.map((r) => [r.method, r.path, r.minimum, r.write]).sort((a, b) =>
        `${a[1]} ${a[0]}`.localeCompare(`${b[1]} ${b[0]}`),
      ),
    ).toEqual([...EXPECTED].sort((a, b) => `${a[1]} ${a[0]}`.localeCompare(`${b[1]} ${b[0]}`)));
    expect(new Set(CALENDAR_ROUTES.map(label)).size).toBe(10);
    expect(CALENDAR_MODULE).toBe("agenda");
  });

  it("declares every route under the organization prefix, with its method", () => {
    expect(CALENDAR_ROUTES.filter((r) => operationOf(r) === "").map(label)).toEqual([]);
  });

  it("a write is a POST or a PATCH, a read a GET", () => {
    for (const r of CALENDAR_ROUTES) {
      expect(r.write, label(r)).toBe(r.method !== "GET");
    }
  });

  it("only a Bevox login opens them", () => {
    for (const r of CALENDAR_ROUTES) {
      const operation = operationOf(r);
      expect(operation, label(r)).toContain("- clerkBearer: []");
      for (const scheme of ["embedAccess", "partnerKey", "staffBearer"]) {
        expect(operation, `${label(r)} ${scheme}`).not.toContain(`- ${scheme}: []`);
      }
      expect(text(operation), label(r)).toContain(
        "A partner key and an embed access token are not taken here: 401.",
      );
      expect(answerOf(operation, "401"), label(r)).not.toBe("");
    }
  });

  it("names the minimum role and the agenda module of every route, and its 403", () => {
    for (const r of CALENDAR_ROUTES) {
      const operation = text(operationOf(r));
      expect(operation, label(r)).toContain(
        `a Bevox login with the organization role \`${r.minimum}\` or above and the \`${CALENDAR_MODULE}\` module`,
      );
      const forbidden = text(answerOf(operationOf(r), "403"));
      expect(forbidden, label(r)).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      expect(forbidden, label(r)).toContain(
        `the \`${CALENDAR_MODULE}\` module (\`details.module\`)`,
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
    }
  });

  it("puts the Idempotency-Key parameter on the writes, and only there", () => {
    for (const r of CALENDAR_ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write);
    }
  });

  it("refuses, for each change of status, exactly the statuses the rule refuses", () => {
    for (const [verb, action] of TRANSITIONS) {
      const operation = operationOf({ method: "POST", path: `/appointments/:id/${verb}` });
      const conflict = answerOf(operation, "409");
      expect(conflict, verb).toContain("APPOINTMENT_INVALID_STATE");
      expect(conflict, verb).toContain("`details.status`");
      expect(statusesIn(conflict), verb).toEqual(
        APPOINTMENT_STATUSES.filter(
          (status) => decideAppointmentAction(status, action) === "refuse",
        ),
      );
    }
  });

  it("says, for each change of status, where it starts, where it ends and what a repeat is", () => {
    for (const [verb, action] of TRANSITIONS) {
      const description = text(
        operationOf({ method: "POST", path: `/appointments/:id/${verb}` }),
      ).split("Kept from before")[0]!;
      const [taken, repeated] = description.split("; on one already ");
      expect(repeated, verb).toBeDefined();
      const applied = APPOINTMENT_STATUSES.filter(
        (status) => decideAppointmentAction(status, action) === "apply",
      );
      const repeat = APPOINTMENT_STATUSES.filter(
        (status) => decideAppointmentAction(status, action) === "repeat",
      );
      // "Takes an appointment from <the applied ones> to <the repeat>".
      expect(statusesIn(taken!.split(" to `")[0]!), verb).toEqual(applied);
      expect(statusesIn(repeated!), verb).toEqual(repeat);
      expect(repeated, verb).toContain("answers 200 and changes nothing");
    }
  });

  it("a reschedule requires the day and the time, and refuses the three final statuses", () => {
    const operation = operationOf({ method: "PATCH", path: "/appointments/:id" });
    expect(operation).toContain("required: [date, start_time]");
    expect(text(operation)).toContain("under a lock on this one");
    const conflict = answerOf(operation, "409");
    expect(conflict).toContain("APPOINTMENT_INVALID_STATE");
    expect(statusesIn(conflict)).toEqual(
      APPOINTMENT_STATUSES.filter(
        (status) => decideAppointmentAction(status, "reschedule") === "refuse",
      ),
    );
    expect(text(conflict)).toContain("CONFLICT, with the message `slot_conflict`");
    expect(text(conflict)).toContain("`details.reason` is `slot_conflict`");
    expect(text(conflict)).toContain("`slot_not_offered`");
    expect(text(answerOf(operation, "400"))).toContain(
      "`date` and `start_time` are both required to reschedule",
    );
  });

  it("a booking refuses a slot that is not free, and a customer of nobody", () => {
    const operation = operationOf({ method: "POST", path: "/calendars/:id/appointments" });
    expect(text(answerOf(operation, "409"))).toContain(
      "CONFLICT, with the message `slot_conflict`",
    );
    expect(text(answerOf(operation, "409"))).toContain("`details.reason` is `slot_conflict`");
    expect(text(answerOf(operation, "409"))).toContain("`slot_not_offered`");
    expect(answerOf(operation, "404")).not.toBe("");
    expect(operation).toContain("customer_package_id: { type: string, format: uuid }");
  });

  it("a calendar's time zone has no default: without one, the organization's", () => {
    const operation = operationOf({ method: "POST", path: "/calendars" });
    expect(operation).toContain("timezone: { type: string, minLength: 1 }");
    expect(operation).not.toContain("default:");
    expect(text(operation)).toContain("Without `timezone`, the calendar takes the organization's");
  });

  it("a schedule override that is a period needs its start and its end", () => {
    const operation = operationOf({
      method: "POST",
      path: "/professionals/:professionalId/schedule-overrides",
    });
    expect(text(operation)).toContain(
      "A `block` and an `extra` need `start_time` and `end_time`, the end after the start",
    );
  });
});

// ----- Compile time: `pnpm typecheck` fails when a body drifts. -----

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

type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
type Org<P extends string> = `/api/v1/organizations/{organization_id}${P}`;

type CalendarCreate = Json<paths[Org<"/calendars">]["post"]["requestBody"]>;
type OverrideCreate = Json<
  paths[Org<"/professionals/{professionalId}/schedule-overrides">]["post"]["requestBody"]
>;
type AvailabilityQuery = paths[Org<"/calendars/{id}/availability">]["get"]["parameters"]["query"];
type AppointmentCreate = Json<paths[Org<"/calendars/{id}/appointments">]["post"]["requestBody"]>;
type Reschedule = Json<paths[Org<"/appointments/{id}">]["patch"]["requestBody"]>;
type Cancel = Json<NonNullable<paths[Org<"/appointments/{id}/cancel">]["post"]["requestBody"]>>;

export type CalendarContractAssertions = [
  Expect<Same<CalendarCreate, z.input<typeof calendarBody>>>,
  Expect<Same<OverrideCreate, z.input<typeof scheduleOverrideBody>>>,
  Expect<Same<AvailabilityQuery, z.input<typeof availabilityQuery>>>,
  Expect<Same<AppointmentCreate, z.input<typeof createAppointmentBody>>>,
  Expect<Same<Reschedule, z.input<typeof rescheduleBody>>>,
  // Both required: a reschedule with no day took its day from a text that was no date.
  Expect<Equal<Reschedule["date"], string>>,
  Expect<Equal<Reschedule["start_time"], string>>,
  Expect<Same<Cancel, z.input<typeof cancelBody>>>,
];
