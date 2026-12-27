/**
 * Contract test of the login's own routes (`/api/v1/me`, src/modules/me)
 * against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the module (`ME_ROUTES`) is declared with its method, and
 *    no `/api/v1/me` path is declared that no route serves;
 *  - each one lists the login only (`clerkBearer`): no partner key, no embed
 *    access token, no staff token;
 *  - each one answers its success (201 for the creation, 200 for the others)
 *    with a `Me*` component, and declares the 401, the 429 of the per-login
 *    limit, and the refusals of the person of a first login: 403
 *    `email_not_verified`, 409 `login_conflict`, 502 `UPSTREAM_UNAVAILABLE`;
 *  - a write requires the `Idempotency-Key` header and takes a `Me*` body,
 *    with its 400; a read has neither;
 *  - the creation declares its own refusals: 409 `already_has_organization`
 *    and 403 `signup_not_released`;
 *  - the `Me*` components are closed (`additionalProperties: false`), and no
 *    `/api/v1/me` path answers a free object;
 *  - the contract's version 1.29.0;
 *  - compile time: the zod wire formats of src/modules/me/schemas.ts and the
 *    contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { ME_ROUTES } from "@/modules/me/routes.js";
import type {
  MeLanguageUpdateSchema,
  MeMembershipSchema,
  MeOrganizationCreatedSchema,
  MeOrganizationCreateSchema,
  MePersonSchema,
  MeSchema,
} from "@/modules/me/schemas.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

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

/** The success of each route: a creation is 201. */
const success = (r: (typeof ME_ROUTES)[number]) => (r.method === "POST" ? "201" : "200");

const label = (r: (typeof ME_ROUTES)[number]) => `${r.method} ${r.path}`;

describe("openapi contract — the login's own routes", () => {
  it("has the routes to check", () => {
    expect(ME_ROUTES.map(label)).toEqual([
      "GET /api/v1/me",
      "PATCH /api/v1/me",
      "POST /api/v1/me/organizations",
    ]);
  });

  it("is contract 1.29.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.29\.0$/m);
  });

  it("declares every route with its method, and no /api/v1/me path that no route serves", () => {
    for (const r of ME_ROUTES) {
      expect(operationBlock(r.path, r.method), label(r)).not.toBeNull();
    }
    const served = new Set<string>(ME_ROUTES.map((r) => r.path));
    const declared = yamlLines
      .filter((line) => /^ {2}\/api\/v1\/me(\/|:)/.test(line))
      .map((line) => line.trim().replace(/:$/, ""));
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((path) => !served.has(path))).toEqual([]);
  });

  it("lists the login only", () => {
    for (const r of ME_ROUTES) {
      const operation = operationBlock(r.path, r.method) ?? "";
      expect(operation, label(r)).toContain("- clerkBearer: []");
      for (const other of ["embedAccess", "partnerKey", "staffBearer", "embedService"]) {
        expect(operation, `${label(r)} ${other}`).not.toContain(`- ${other}: []`);
      }
      expect(operation, label(r)).toMatch(/^ {6}tags: \[me\]$/m);
    }
  });

  it("answers its success with a Me component, and declares the refusals of a first login", () => {
    for (const r of ME_ROUTES) {
      const name = label(r);
      const operation = operationBlock(r.path, r.method) ?? "";
      expect(answerBlock(operation, success(r)) ?? "", name).toMatch(
        /\$ref: "#\/components\/schemas\/Me[A-Za-z]*"/,
      );
      // One success only.
      expect(operation.match(/^ {8}"2\d\d":/gm), name).toHaveLength(1);
      expect(answerBlock(operation, "401") ?? "", name).toContain("partner key");
      expect(answerBlock(operation, "403") ?? "", name).toContain("`email_not_verified`");
      expect(answerBlock(operation, "409") ?? "", name).toContain("`login_conflict`");
      expect(answerBlock(operation, "429"), name).toContain(
        '$ref: "#/components/responses/TooManyRequests"',
      );
      expect(answerBlock(operation, "502") ?? "", name).toContain("UPSTREAM_UNAVAILABLE");
      // The GET has no body and no Idempotency-Key.
      if (r.method === "GET") {
        expect(operation, name).not.toMatch(/^ {6}requestBody:/m);
        expect(operation, name).not.toContain('$ref: "#/components/parameters/IdempotencyKey"');
      } else {
        expect(operation, name).toContain('$ref: "#/components/parameters/IdempotencyKey"');
        expect(operation, name).toMatch(
          /^ {6}requestBody:\n {8}required: true\n {8}content:\n {10}application\/json:\n {12}schema:\n {14}\$ref: "#\/components\/schemas\/Me[A-Za-z]*"$/m,
        );
        expect(answerBlock(operation, "400"), name).not.toBeNull();
      }
    }
  });

  it("the creation declares its own refusals", () => {
    const operation = operationBlock("/api/v1/me/organizations", "POST") ?? "";
    expect(answerBlock(operation, "403") ?? "").toContain("`signup_not_released`");
    expect(answerBlock(operation, "409") ?? "").toContain("`already_has_organization`");
  });

  it("says that an invitation is accepted only by coming in, and never decides the creation", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    // Reading accepts nothing, and an invitation not accepted never counts.
    const read = flat(operationBlock("/api/v1/me", "GET") ?? "");
    expect(read).toContain("accepts no invitation");
    expect(read).toContain("`disabled` where the person was once active");
    const me = flat(componentBlock("Me"));
    expect(me).toContain("An invitation the person has not accepted never makes it false");
    expect(me).not.toContain("no membership at all");
    const creation = flat(operationBlock("/api/v1/me/organizations", "POST") ?? "");
    expect(creation).toContain("An invitation the person has not accepted does not count");
    expect(creation).not.toContain("no membership at all");
    // The 409 no longer says that nothing at all is written: a first call
    // has linked the login before the refusal.
    const conflict = flat(
      answerBlock(
        creation.length > 0 ? (operationBlock("/api/v1/me/organizations", "POST") ?? "") : "",
        "409",
      ) ?? "",
    );
    expect(conflict).toContain("No organization and no membership is written");
    expect(conflict).toContain("has still been linked to its person");
    // The tags: linking is not accepting.
    const tags = flat(yaml.slice(yaml.indexOf("  - name: team\n"), yaml.indexOf("components:\n")));
    expect(tags).toContain(
      "An invitation is accepted only by the person coming into the organization that sent it",
    );
    expect(tags).toContain("none of its invitations is accepted by that");
    expect(tags).not.toContain("its open invitations are accepted");
  });

  it("declares the wait of a first login's 502 on every route, and how long a refusal is repeated", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    for (const r of ME_ROUTES) {
      const name = label(r);
      const unavailable = answerBlock(operationBlock(r.path, r.method) ?? "", "502") ?? "";
      expect(flat(unavailable), name).toContain("`Retry-After` and `details.retry_after_seconds`");
      expect(unavailable, name).toMatch(
        /^ {10}headers:\n {12}Retry-After:\n {14}schema: \{ type: integer, minimum: 1 \}$/m,
      );
      const refused = flat(answerBlock(operationBlock(r.path, r.method) ?? "", "403") ?? "");
      expect(refused, name).toContain("10 seconds");
    }
    const tag = flat(yaml.slice(yaml.indexOf("  - name: me\n"), yaml.indexOf("components:\n")));
    expect(tag).toContain("does not make the backend ask the provider on every request");
    expect(tag).toContain("at most 60 seconds");
  });

  it("says that the key set out of reach is a 502, not a 401, for every login route", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const schemes = yaml.slice(
      yaml.indexOf("  securitySchemes:\n"),
      yaml.indexOf("    staffBearer:\n"),
    );
    expect(flat(schemes)).toContain(
      "the answer is 502 `UPSTREAM_UNAVAILABLE` instead, on every route",
    );
    expect(flat(schemes)).toContain("does not take the person for signed out");
    const responses = yaml.slice(
      yaml.indexOf("    Unauthorized:\n"),
      yaml.indexOf("    Forbidden:\n"),
    );
    expect(flat(responses)).toContain("it is 502 `UPSTREAM_UNAVAILABLE`");
    for (const r of ME_ROUTES) {
      const operation = operationBlock(r.path, r.method) ?? "";
      expect(flat(answerBlock(operation, "502") ?? ""), label(r)).toContain(
        "key set could not be read",
      );
      expect(flat(answerBlock(operation, "401") ?? ""), label(r)).toContain("that is the 502");
    }
  });

  it("the creation takes four required fields, and the reserved niche is documented", () => {
    const create = componentBlock("MeOrganizationCreate");
    expect(create).toContain("required: [name, timezone, currency, locale]");
    expect(create).not.toMatch(/^ {8}niche:/m);
    expect(create).not.toContain("default:");
    expect(componentBlock("MeOrganizationCreated")).toContain("`to_be_defined`");
  });

  it("answers no free object on any /api/v1/me path, and its components are closed", () => {
    for (const r of ME_ROUTES) {
      expect(pathBlock(r.path) ?? "", r.path).not.toContain("additionalProperties: true");
    }
    for (const name of [
      "Me",
      "MePerson",
      "MeMembership",
      "MeLanguageUpdate",
      "MeOrganizationCreate",
      "MeOrganizationCreated",
    ]) {
      const block = componentBlock(name);
      expect(block, name).toContain("additionalProperties: false");
      expect(block, name).not.toContain("additionalProperties: true");
    }
    // The organization created is closed too.
    const created = componentBlock("MeOrganizationCreated");
    expect(created.match(/additionalProperties: false/g)).toHaveLength(2);
    // The organization of a membership is closed too, and the access reuses TeamAccess.
    const membership = componentBlock("MeMembership");
    expect(membership.match(/additionalProperties: false/g)).toHaveLength(2);
    expect(membership).toContain('$ref: "#/components/schemas/TeamAccess"');
    expect(membership).toContain('$ref: "#/components/schemas/TeamProfileRef"');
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

type LanguageBody = Json<paths["/api/v1/me"]["patch"]["requestBody"]>;
type LanguageAnswer = Json<paths["/api/v1/me"]["patch"]["responses"]["200"]>;
type CreateBody = Json<paths["/api/v1/me/organizations"]["post"]["requestBody"]>;
type CreateAnswer = Json<paths["/api/v1/me/organizations"]["post"]["responses"]["201"]>;
type MeAnswer = Json<paths["/api/v1/me"]["get"]["responses"]["200"]>;

export type MeContractAssertions = [
  Expect<Same<Api["MePerson"], z.infer<typeof MePersonSchema>>>,
  Expect<Same<Api["MeMembership"], z.infer<typeof MeMembershipSchema>>>,
  Expect<Same<Api["Me"], z.infer<typeof MeSchema>>>,
  Expect<Same<MeAnswer, Api["Me"]>>,
  Expect<Same<Api["MeLanguageUpdate"], z.infer<typeof MeLanguageUpdateSchema>>>,
  Expect<Same<LanguageBody, Api["MeLanguageUpdate"]>>,
  Expect<Same<LanguageAnswer, Api["MePerson"]>>,
  Expect<Same<Api["MeOrganizationCreate"], z.infer<typeof MeOrganizationCreateSchema>>>,
  Expect<Same<CreateBody, Api["MeOrganizationCreate"]>>,
  Expect<Same<Api["MeOrganizationCreated"], z.infer<typeof MeOrganizationCreatedSchema>>>,
  Expect<Same<CreateAnswer, Api["MeOrganizationCreated"]>>,
];
