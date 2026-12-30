/**
 * Contract test of the autonomy routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`AUTONOMY_ROUTES`) is declared under the
 *    organization prefix, with its method, and the contract declares no other
 *    there; the staff has no autonomy route;
 *  - both answer the `Autonomy` component with 200, and no free object;
 *  - the change declares its body, `AutonomyPatch`; the read declares none;
 *  - the routes list the login, the embed access token and the partner key,
 *    name their minimum role (the one of `AUTONOMY_MINIMUM`) and the module
 *    `autonomy`, and only the change carries the `Idempotency-Key` parameter;
 *  - the refusals: the revision conflict of a change, a change of the mode
 *    without a reason, nothing to change;
 *  - what the contract says of a change: one transaction for the mode and its
 *    event, a change that changes nothing, the stored objects applied by
 *    nothing, a channel's own mode read only;
 *  - compile time: the zod wire formats of src/modules/autonomy/schemas.ts
 *    and the contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  AUTONOMY_MINIMUM,
  AUTONOMY_MODES,
  AUTONOMY_MODULE,
  AUTONOMY_STORED_FIELDS,
} from "@/modules/autonomy/policy.js";
import { AUTONOMY_ROUTES, type AutonomyRoute } from "@/modules/autonomy/route-table.js";
import { AUTONOMY_ORGANIZATION_PREFIX } from "@/modules/autonomy/routes.js";
import {
  AUTONOMY_REASON_MAX,
  type AutonomyChannelOverrideSchema,
  type autonomyPatchSchema,
  type AutonomySchema,
} from "@/modules/autonomy/schemas.js";
import { ERROR_CODES } from "@/shared/errors.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const PREFIX = "/api/v1/organizations/{organization_id}/autonomy";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/autonomy";

/** A table path as the contract writes it: `{id}`, not `:id`. */
const contractPath = (path: string) => path.replace(/:([a-z_]+)/g, "{$1}");
const pathOf = (r: AutonomyRoute) => `${PREFIX}${contractPath(r.path)}`;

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

/** The text of the tag's own description. */
function tagBlock(name: string): string {
  const start = yamlLines.findIndex((line) => line === `  - name: ${name}`);
  expect(start, name).toBeGreaterThan(-1);
  const end = yamlLines.findIndex((line, i) => i > start && /^ {2}- name: /.test(line));
  return yamlLines.slice(start, end).join("\n");
}

const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const label = (r: AutonomyRoute) => `${r.method} ${r.path || "(none)"}`;
const operationOf = (r: AutonomyRoute) => operationBlock(pathOf(r), r.method) ?? "";
const read = () => operationBlock(PREFIX, "GET") ?? "";
const change = () => operationBlock(PREFIX, "PATCH") ?? "";

const MODES_ENUM = `enum: [${AUTONOMY_MODES.join(", ")}]`;

describe("openapi contract — autonomy routes", () => {
  it("has the two routes to check, under the prefix the server mounts", () => {
    expect(AUTONOMY_ROUTES.map(label)).toEqual(["GET (none)", "PATCH (none)"]);
    expect(contractPath(AUTONOMY_ORGANIZATION_PREFIX)).toBe(PREFIX);
  });

  it("is contract 1.34.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.34\.0$/m);
  });

  it("declares every route with its method", () => {
    const missing = AUTONOMY_ROUTES.filter((r) => operationBlock(pathOf(r), r.method) === null).map(
      (r) => `${r.method} ${pathOf(r)}`,
    );
    expect(missing).toEqual([]);
  });

  it("declares no autonomy operation that no route serves, and none for the staff", () => {
    const served = AUTONOMY_ROUTES.map((r) => `${r.method} ${pathOf(r)}`);
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/autonomy(\/\S*)?):$/.exec(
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

  it("answers both routes with the Autonomy component, and only with 200", () => {
    for (const r of AUTONOMY_ROUTES) {
      expect(answerBlock(operationOf(r), "200"), label(r)).toContain(
        '$ref: "#/components/schemas/Autonomy"',
      );
      for (const other of ["201", "202", "204"]) {
        expect(answerBlock(operationOf(r), other), `${label(r)} ${other}`).toBeNull();
      }
    }
  });

  it("declares a body on the change, the AutonomyPatch component, and none on the read", () => {
    expect(change()).toContain("requestBody:\n        required: true");
    expect(change().slice(change().indexOf("requestBody:"))).toContain(
      '$ref: "#/components/schemas/AutonomyPatch"',
    );
    expect(read()).not.toMatch(/^ {6}requestBody:/m);
  });

  it("answers no free object on either route", () => {
    for (const r of AUTONOMY_ROUTES) {
      const operation = operationOf(r);
      expect(operation, label(r)).not.toContain("additionalProperties: true");
      expect(operation, label(r)).not.toContain("GenericResource");
      expect(operation, label(r)).not.toContain("ResourceList");
    }
  });

  it("lists the login, the embed access token and the partner key, and no staff token", () => {
    for (const r of AUTONOMY_ROUTES) {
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

  it("puts the Idempotency-Key parameter on the change, and only there", () => {
    for (const r of AUTONOMY_ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write);
      expect(r.write, label(r)).toBe(r.method === "PATCH");
      const badRequest = text(answerBlock(operationOf(r), "400"));
      expect(badRequest.includes("no `Idempotency-Key`"), label(r)).toBe(r.write);
    }
    expect(text(change())).toContain(
      "Repeating the request with the same `Idempotency-Key` answers what the first one answered",
    );
  });

  it("names the minimum role of both routes, the one the rules give, and the module", () => {
    expect(AUTONOMY_MODULE).toBe("autonomy");
    expect(AUTONOMY_MINIMUM).toEqual({ read: "admin", change: "admin" });
    for (const r of AUTONOMY_ROUTES) {
      // Reading and changing how the AI works both ask an admin, and no less.
      expect(r.minimum, label(r)).toBe("admin");
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain("organization role `admin` or above");
      expect(operation, label(r)).toContain(
        "each only with the `autonomy` module in its effective access",
      );
      expect(operation, label(r)).toContain("a login's role is checked first");
      // The 403 answer names what each refusal carries.
      expect(forbidden, label(r)).toContain("below `admin` (`details.required_role`)");
      expect(forbidden, label(r)).toContain(
        "a Bevox login or a partner's person does not have the `autonomy` module (`details.module`)",
      );
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
      expect(operation, label(r)).not.toContain("organization role `operator` or above");
      expect(text(answerBlock(operationOf(r), "404")), label(r)).toContain(
        "(partner key) The organization is not the partner's (`NOT_FOUND`)",
      );
    }
    const tag = text(tagBlock("autonomy"));
    expect(tag).toContain(
      "under the `autonomy` module, with the organization role `admin` or above",
    );
  });

  it("declares the revision conflict on the change, and on no other route", () => {
    expect(answerBlock(read(), "409")).toBeNull();
    const conflict = answerBlock(change(), "409");
    expect(conflict).toContain("AUTONOMY_VERSION_CONFLICT");
    expect(conflict).toContain("`details.current_revision`");
    expect(componentBlock("AutonomyPatch")).toMatch(/^ {6}required: \[base_revision\]$/m);
    expect(componentBlock("AutonomyPatch")).toContain(
      "base_revision: { type: integer, minimum: 1 }",
    );
    expect(componentBlock("AutonomyPatch")).toMatch(/^ {6}minProperties: 2$/m);
    expect(componentBlock("Autonomy")).toContain("revision: { type: integer, minimum: 1 }");
    expect(text(read())).toContain(
      "The profile is made at the first read, as `manual_assisted`, at revision 1",
    );
    expect(text(change())).toContain("`revision` goes up by one");
  });

  it("lists AUTONOMY_VERSION_CONFLICT among the error codes, in the contract and in the code", () => {
    expect(componentBlock("Error")).toMatch(/^ {16}- AUTONOMY_VERSION_CONFLICT$/m);
    expect(ERROR_CODES).toContain("AUTONOMY_VERSION_CONFLICT");
  });

  it("asks a reason when the mode changes, bounded as the server bounds it", () => {
    expect(componentBlock("AutonomyPatch")).toContain(
      `reason: { type: string, minLength: 1, maxLength: ${AUTONOMY_REASON_MAX} }`,
    );
    const patch = text(componentBlock("AutonomyPatch"));
    expect(patch).toContain("`reason` is required when `current_mode` changes");
    expect(patch).toContain("trimmed; blank is refused");
    expect(patch).toContain("at least one of `current_mode` and the three stored objects");
    const badRequest = text(answerBlock(change(), "400"));
    expect(badRequest).toContain("a change of `current_mode` without a `reason`");
    expect(badRequest).toContain("no field to change");
    expect(badRequest).toContain("unknown");
  });

  it("says that the mode and its event are of one transaction, and what a change records", () => {
    const patch = text(change());
    expect(patch).toContain("`reason` is required when the mode changes");
    expect(patch).toContain(
      "the mode and its audit event (`autonomy.mode_changed`, with the author, the reason and the mode before and after) are written in one transaction",
    );
    expect(patch).toContain("A change that changes nothing writes nothing");
    expect(patch).toContain(
      "A change of a stored object is recorded as `autonomy.updated`, with the names of the fields changed, never their values",
    );
    expect(text(tagBlock("autonomy"))).toContain(
      "recorded with the change (`autonomy.mode_changed`)",
    );
  });

  it("names the three modes wherever a mode is taken or answered, as the rules list them", () => {
    for (const name of ["Autonomy", "AutonomyPatch", "AutonomyChannelOverride"]) {
      expect(componentBlock(name), name).toContain(MODES_ENUM);
      expect(componentBlock(name).match(/enum: \[/g), name).toHaveLength(1);
    }
    const tag = text(tagBlock("autonomy"));
    expect(tag).toContain("With `manual_assisted` and with `copilot`, what the AI prepares waits");
    expect(tag).toContain("what touches the agenda or money waits for a person in every mode");
  });

  it("says that the three objects are stored and applied by nothing, and still taken", () => {
    expect(propertiesOf("Autonomy")).toEqual([
      "id",
      "organization_id",
      "current_mode",
      "revision",
      "channel_overrides",
      ...AUTONOMY_STORED_FIELDS,
      "readiness_score",
    ]);
    expect(propertiesOf("AutonomyPatch")).toEqual([
      "base_revision",
      "current_mode",
      "reason",
      ...AUTONOMY_STORED_FIELDS,
    ]);
    // Each of the three, on the answer and on the body.
    for (const name of ["Autonomy", "AutonomyPatch"]) {
      expect(
        componentBlock(name).match(/^ {10}description: Stored, not applied\.$/gm),
        name,
      ).toHaveLength(3);
    }
    expect(text(componentBlock("Autonomy"))).toContain("no decision of the AI reads them");
    expect(text(change())).toContain("still taken and stored");
    expect(text(tagBlock("autonomy"))).toContain("stored, and applied by nothing");
  });

  it("answers a channel's own mode, read only: no request takes it", () => {
    expect(propertiesOf("AutonomyChannelOverride")).toEqual(["channel_connection_id", "mode"]);
    expect(componentBlock("AutonomyChannelOverride")).toMatch(
      /^ {6}required: \[channel_connection_id, mode\]$/m,
    );
    expect(propertiesOf("AutonomyPatch")).not.toContain("channel_overrides");
    expect(text(componentBlock("Autonomy"))).toContain("`channel_overrides` is read only");
    expect(text(read())).toContain("on such a channel its own mode wins; read only here");
  });

  it("declares the autonomy formats as closed components", () => {
    for (const name of ["AutonomyChannelOverride", "Autonomy", "AutonomyPatch"]) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
    }
    expect(componentBlock("Autonomy")).toMatch(
      /^ {6}required: \[id, organization_id, current_mode, revision, channel_overrides, allowed_actions_json, required_approvals_json, confidence_thresholds_json, readiness_score\]$/m,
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

type Root = paths["/api/v1/organizations/{organization_id}/autonomy"];
type ReadAnswer = Json<Root["get"]["responses"]["200"]>;
type ChangeAnswer = Json<Root["patch"]["responses"]["200"]>;
type ChangeBody = Json<NonNullable<Root["patch"]["requestBody"]>>;
type Mode = (typeof AUTONOMY_MODES)[number];

export type AutonomyContractAssertions = [
  // The answer.
  Expect<Same<Api["AutonomyChannelOverride"], z.infer<typeof AutonomyChannelOverrideSchema>>>,
  Expect<Same<Api["Autonomy"], z.infer<typeof AutonomySchema>>>,
  Expect<Same<ReadAnswer, Api["Autonomy"]>>,
  Expect<Same<ChangeAnswer, Api["Autonomy"]>>,
  // The body.
  Expect<Same<Api["AutonomyPatch"], z.input<typeof autonomyPatchSchema>>>,
  Expect<Same<ChangeBody, Api["AutonomyPatch"]>>,
  // The modes are the rules' own, wherever one is taken or answered.
  Expect<Equal<Api["Autonomy"]["current_mode"], Mode>>,
  Expect<Equal<NonNullable<Api["AutonomyPatch"]["current_mode"]>, Mode>>,
  Expect<Equal<Api["AutonomyChannelOverride"]["mode"], Mode>>,
  // A change carries the revision read; the answer, the one to send back.
  Expect<Equal<Api["AutonomyPatch"]["base_revision"], number>>,
  Expect<Equal<Api["Autonomy"]["revision"], number>>,
  // No request takes a channel's mode, an id or an author.
  Expect<
    Without<
      Api["AutonomyPatch"],
      "channel_overrides" | "id" | "organization_id" | "revision" | "readiness_score"
    >
  >,
];
