/**
 * Contract test of the team routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every route of the table (`TEAM_ROUTES`) is declared under the
 *    organization prefix, and every route the staff mounts
 *    (`TEAM_STAFF_MOUNTED`, all but `me`) under the staff prefix, with its
 *    method; `me` is not under the staff prefix, and no team path is
 *    declared that no route serves;
 *  - every success answer points at a `Team*` component, and no team path
 *    answers a free object;
 *  - every write declares its body, a `TeamStaff*` component on the staff
 *    side (with the reason), and a `Team*` one without `Staff` on the
 *    organization side;
 *  - the organization routes list the login, the embed access token and the
 *    partner key, name their minimum role (and their part of the module, when
 *    they have one), and their POST and PATCH writes carry the
 *    `Idempotency-Key` parameter (the guard covers those two methods; a PUT
 *    and a DELETE are idempotent by themselves); the staff routes list the
 *    staff token only, and no `Idempotency-Key`;
 *  - the refusals of the writes, the list's filters, the professionals'
 *    filter and their answer without an e-mail or a phone, the contract's
 *    version 1.34.0 and the legacy list of users, deprecated;
 *  - compile time: the zod wire formats of src/modules/team/schemas.ts and
 *    the contract's components describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type { staffReasonSchema } from "@/modules/organizations/staff.schemas.js";
import { TEAM_ROUTES, type TeamRoute } from "@/modules/team/route-table.js";
import type {
  TeamAccessSchema,
  TeamAdjustmentsSchema,
  teamBaseRevisionSchema,
  TeamCancelResultSchema,
  teamProfessionalLinkSchema,
  teamProfessionalListQuerySchema,
  TeamProfessionalListSchema,
  TeamProfessionalSchema,
  teamProfileCreateSchema,
  TeamProfileDeleteResultSchema,
  TeamProfileListSchema,
  TeamProfileModuleSchema,
  teamProfilePatchSchema,
  TeamProfileSchema,
  TeamMemberCardSchema,
  TeamMemberDoorsSchema,
  TeamMemberInvitationSchema,
  teamMemberInviteSchema,
  teamMemberListQuerySchema,
  TeamMemberPageSchema,
  teamMemberPatchSchema,
  TeamMemberSchema,
  TeamMeSchema,
  teamNoFieldSchema,
  TeamProfileRefSchema,
} from "@/modules/team/schemas.js";
import { TEAM_STAFF_MOUNTED } from "@/modules/team/staff.routes.js";
import { TEAM_REFUSAL_REASONS } from "@/modules/team/team-policy.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const ORGANIZATION_PREFIX = "/api/v1/organizations/{organization_id}/team";
const STAFF_PREFIX = "/api/v1/staff/organizations/{organization_id}/team";

/** A table path as the contract writes it: `{membership_id}`, not `:membership_id`. */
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

/** The text of one component schema. */
function componentBlock(name: string): string {
  const start = yamlLines.findIndex((line) => line === `    ${name}:`);
  expect(start, name).toBeGreaterThan(-1);
  const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
  return yamlLines.slice(start, end).join("\n");
}

/** The success status of a route: 201 for an invitation and a profile created, 200 otherwise. */
const successOf = (route: TeamRoute) =>
  route.method === "POST" && (route.path === "/members" || route.path === "/profiles")
    ? "201"
    : "200";

const sides = [
  { side: "organization", prefix: ORGANIZATION_PREFIX, routes: TEAM_ROUTES },
  { side: "staff", prefix: STAFF_PREFIX, routes: TEAM_STAFF_MOUNTED },
] as const;

const label = (r: TeamRoute) => `${r.method} ${r.path}`;

describe("openapi contract — team routes", () => {
  it("has the sixteen routes to check, fifteen of them for the staff", () => {
    expect(TEAM_ROUTES).toHaveLength(16);
    expect(TEAM_STAFF_MOUNTED).toHaveLength(15);
    expect(TEAM_ROUTES.filter((r) => r.organizationOnly).map(label)).toEqual(["GET /me"]);
  });

  it("is contract 1.34.0", () => {
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.34\.0$/m);
  });

  it("declares nothing under the staff prefix that only the organization has", () => {
    for (const r of TEAM_ROUTES.filter((route) => route.organizationOnly)) {
      const path = `${STAFF_PREFIX}${contractPath(r.path)}`;
      expect(pathBlock(path), path).toBeNull();
    }
  });

  it("declares no team path that no route serves", () => {
    const served = new Set(
      sides.flatMap(({ prefix, routes }) => routes.map((r) => `${prefix}${contractPath(r.path)}`)),
    );
    const declared = yamlLines
      .filter((line) =>
        /^ {2}\/api\/v1\/(staff\/)?organizations\/\{organization_id\}\/team\//.test(line),
      )
      .map((line) => line.trim().replace(/:$/, ""));
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((path) => !served.has(path))).toEqual([]);
  });

  for (const { side, prefix, routes } of sides) {
    it(`declares every route under the ${side} prefix, with its method`, () => {
      const missing = routes
        .filter((r) => operationBlock(`${prefix}${contractPath(r.path)}`, r.method) === null)
        .map((r) => `${r.method} ${prefix}${contractPath(r.path)}`);
      expect(missing).toEqual([]);
    });

    it(`answers every ${side} route with a Team component, and only its success status`, () => {
      for (const r of routes) {
        const name = `${side} ${label(r)}`;
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        const success = answerBlock(operation, successOf(r));
        expect(success, name).not.toBeNull();
        expect(success, name).toMatch(/\$ref: "#\/components\/schemas\/Team[A-Za-z]+"/);
        for (const other of ["200", "201", "202"].filter((status) => status !== successOf(r))) {
          expect(answerBlock(operation, other), `${name} ${other}`).toBeNull();
        }
      }
    });

    it(`declares a request body on every ${side} write, and a Team component for it`, () => {
      for (const r of routes) {
        const name = `${side} ${label(r)}`;
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        if (r.write) {
          expect(operation, name).toMatch(/^ {6}requestBody:/m);
          const body = operation.slice(operation.indexOf("requestBody:"));
          const ref = /\$ref: "#\/components\/schemas\/(Team[A-Za-z]+)"/.exec(body)?.[1];
          expect(ref, name).toBeDefined();
          if (side === "staff") expect(ref, name).toMatch(/^TeamStaff/);
          else expect(ref, name).not.toMatch(/^TeamStaff/);
        } else {
          expect(operation, name).not.toMatch(/^ {6}requestBody:/m);
        }
      }
    });

    it(`declares the ${side} refusals of every write`, () => {
      for (const r of routes.filter((route) => route.write)) {
        const name = `${side} ${label(r)}`;
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        expect(answerBlock(operation, "409") ?? "", name).toContain("TEAM_INVALID_STATE");
        expect(answerBlock(operation, "409") ?? "", name).toContain("`owner_only`");
        expect(answerBlock(operation, "403"), name).not.toBeNull();
        expect(answerBlock(operation, "404"), name).not.toBeNull();
        const revised = r.method === "PATCH" || /\/(disable|enable)$/.test(r.path);
        const conflict = answerBlock(operation, "409") ?? "";
        expect(conflict.includes("TEAM_VERSION_CONFLICT"), name).toBe(revised);
        if (revised) expect(conflict, name).toContain("`details.current_revision`");
      }
    });
  }

  it("answers no free object on any team path", () => {
    const all = new Set(
      sides.flatMap(({ prefix, routes }) => routes.map((r) => `${prefix}${contractPath(r.path)}`)),
    );
    for (const path of all) {
      expect(pathBlock(path) ?? "", path).not.toContain("additionalProperties: true");
    }
  });

  it("lists the login, the embed access token and the partner key on organization routes", () => {
    for (const r of TEAM_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      expect(operation, label(r)).toMatch(/^ {8}"429":/m);
    }
  });

  it("puts the Idempotency-Key parameter on organization POST and PATCH writes, and only there", () => {
    for (const r of TEAM_ROUTES) {
      const operation = operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method);
      const has = (operation ?? "").includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.write && (r.method === "POST" || r.method === "PATCH"));
    }
  });

  it("names the part of the module of every route that has one, on both sides", () => {
    for (const { prefix, routes } of sides) {
      for (const r of routes) {
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        if (r.part)
          expect(operation, label(r)).toContain(`Part \`${r.part}\` of the \`team\` module`);
        else expect(operation, label(r)).not.toContain("Part `team.");
      }
    }
  });

  it("names the refusals of the profiles and of the link", () => {
    const op = (method: string, path: string) =>
      [ORGANIZATION_PREFIX, STAFF_PREFIX].map(
        (prefix) => answerBlock(operationBlock(`${prefix}${path}`, method) ?? "", "409") ?? "",
      );
    for (const conflict of op("POST", "/profiles")) expect(conflict).toContain("`name_taken`");
    for (const conflict of op("PATCH", "/profiles/{profile_id}")) {
      for (const reason of ["platform_profile", "name_taken", "owner_only", "last_owner"]) {
        expect(conflict, reason).toContain(`\`${reason}\``);
      }
    }
    for (const conflict of op("DELETE", "/profiles/{profile_id}")) {
      expect(conflict).toContain("`profile_in_use`");
      expect(conflict).toContain("`platform_profile`");
    }
    for (const conflict of op("PUT", "/members/{membership_id}/professional")) {
      expect(conflict).toContain("`professional_linked`");
    }
  });

  it("lists only the staff token on staff routes, with no Idempotency-Key", () => {
    for (const r of TEAM_STAFF_MOUNTED) {
      const operation = operationBlock(`${STAFF_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      expect(operation, label(r)).toContain("- staffBearer: []");
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).not.toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("IdempotencyKey");
      expect(operation, label(r)).toMatch(/^ {8}"404":/m);
    }
  });

  it("names the minimum role in every organization route's description, and the module", () => {
    for (const r of TEAM_ROUTES) {
      const operation =
        operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      expect(operation, label(r)).toContain(`\`${r.minimum}\``);
      if (r.skipModule) expect(operation, label(r)).toContain("belongs to no module");
      else expect(operation, label(r)).toContain("`team` module");
    }
  });

  it("says that a login needs the module too, after the role, in every route but `me`", () => {
    for (const r of TEAM_ROUTES) {
      const operation =
        operationBlock(`${ORGANIZATION_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      const text = operation.replace(/\s+/g, " ");
      if (r.skipModule) {
        expect(text, label(r)).not.toContain("details.module");
        continue;
      }
      expect(text, label(r)).toContain("each only with the `team` module in its effective access");
      expect(text, label(r)).toContain("a login's role is checked first");
      // The 403 answer names what each refusal carries.
      expect(text, label(r)).toContain(`below \`${r.minimum}\` (\`details.required_role\`)`);
      expect(text, label(r)).toContain(
        "a Bevox login or a partner's person does not have the `team` module (`details.module`)",
      );
    }
  });

  it("the staff reads are open to the observer; the writes are not", () => {
    for (const r of TEAM_STAFF_MOUNTED) {
      const operation = operationBlock(`${STAFF_PREFIX}${contractPath(r.path)}`, r.method) ?? "";
      if (r.write) expect(operation, label(r)).toContain("bevox_observer answers 403");
      else expect(operation, label(r)).toContain("any staff role");
    }
  });

  it("the list takes its four filters on both sides, and the page", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/members`, "GET") ?? "";
      for (const name of ["status", "profile_id", "business_function", "q", "page", "per_page"]) {
        expect(operation, `${prefix} ${name}`).toContain(`- name: ${name}\n          in: query`);
      }
      expect(operation, prefix).toContain("never searched");
    }
  });

  it("the professionals' list takes unlinked on both sides, and answers no e-mail or phone", () => {
    for (const prefix of [ORGANIZATION_PREFIX, STAFF_PREFIX]) {
      const operation = operationBlock(`${prefix}/professionals`, "GET") ?? "";
      expect(operation, prefix).toContain("- name: unlinked\n          in: query");
      expect(operation, prefix).not.toContain("- name: page");
      expect(answerBlock(operation, "200") ?? "", prefix).toContain(
        '$ref: "#/components/schemas/TeamProfessionalList"',
      );
    }
    const professional = componentBlock("TeamProfessional");
    expect(professional).toMatch(
      /required: \[id, name, role_type, is_active, is_bookable, linked_membership_id\]/,
    );
    expect(professional).not.toMatch(/^ {8}(email|phone):/m);
  });

  it("lists TEAM_VERSION_CONFLICT among the error codes, and names every reason of the team", () => {
    const error = componentBlock("Error");
    expect(error).toMatch(/^ {16}- TEAM_INVALID_STATE$/m);
    expect(error).toMatch(/^ {16}- TEAM_VERSION_CONFLICT$/m);
    const tag = yaml.slice(yaml.indexOf("  - name: team\n"), yaml.indexOf("components:\n"));
    for (const reason of TEAM_REFUSAL_REASONS) {
      expect(tag, reason).toContain(`\`${reason}\``);
    }
  });

  it("names owner_needs_team on the writes of an access, in both prefixes, and on no other", () => {
    const writesOfAccess = new Set([
      "POST /members",
      "PATCH /members/:membership_id",
      "PATCH /profiles/:profile_id",
    ]);
    for (const [prefix, routes] of [
      [ORGANIZATION_PREFIX, TEAM_ROUTES],
      [STAFF_PREFIX, TEAM_STAFF_MOUNTED],
    ] as const) {
      for (const r of routes.filter((route) => route.write)) {
        const operation = operationBlock(`${prefix}${contractPath(r.path)}`, r.method) ?? "";
        const conflict = answerBlock(operation, "409") ?? "";
        const name = `${prefix} ${label(r)}`;
        if (writesOfAccess.has(label(r))) expect(conflict, name).toContain("`owner_needs_team`");
        else expect(conflict, name).not.toContain("owner_needs_team");
      }
    }
    expect([...writesOfAccess].every((l) => TEAM_ROUTES.some((r) => label(r) === l))).toBe(true);
  });

  it("marks the legacy list of users deprecated, pointing at the team's list", () => {
    const operation = operationBlock("/api/v1/organizations/{organization_id}/users", "GET") ?? "";
    expect(operation).toMatch(/^ {6}deprecated: true$/m);
    expect(operation).toContain("`GET /api/v1/organizations/{organization_id}/team/members`");
    // It answers the team's names and e-mails, so it asks what that list asks.
    expect(operation).toContain("organization role `admin`");
    expect(operation).toContain("`details.required_role`");
    expect(operation).toContain("`details.module`");
  });

  it("declares the team formats as closed components", () => {
    for (const name of [
      "TeamProfileRef",
      "TeamMember",
      "TeamMemberPage",
      "TeamAdjustments",
      "TeamAccess",
      "TeamMemberDoors",
      "TeamMemberInvitation",
      "TeamMemberCard",
      "TeamCancelResult",
      "TeamMe",
      "TeamMemberInvite",
      "TeamMemberPatch",
      "TeamBaseRevision",
      "TeamNoFieldRequest",
      "TeamStaffMemberInvite",
      "TeamStaffMemberPatch",
      "TeamStaffBaseRevision",
      "TeamStaffReasonRequest",
      "TeamProfileModule",
      "TeamProfile",
      "TeamProfileList",
      "TeamProfileDeleteResult",
      "TeamProfileCreate",
      "TeamProfilePatch",
      "TeamProfessionalLink",
      "TeamProfessional",
      "TeamProfessionalList",
      "TeamStaffProfileCreate",
      "TeamStaffProfilePatch",
      "TeamStaffProfessionalLink",
    ]) {
      expect(componentBlock(name), name).toContain("additionalProperties: false");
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

/** A staff write's body: the organization's, plus the reason. */
type WithReason<T> = T extends unknown ? T & { reason: string } : never;

type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;

type ListQuery = Omit<
  NonNullable<
    paths["/api/v1/organizations/{organization_id}/team/members"]["get"]["parameters"]["query"]
  >,
  "page" | "per_page"
>;
type StaffListQuery = Omit<
  NonNullable<
    paths["/api/v1/staff/organizations/{organization_id}/team/members"]["get"]["parameters"]["query"]
  >,
  "page" | "per_page"
>;
type MeAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/me"]["get"]["responses"]["200"]
>;
type InviteAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/members"]["post"]["responses"]["201"]
>;
type ProfileListAnswer = Json<
  paths["/api/v1/staff/organizations/{organization_id}/team/profiles"]["get"]["responses"]["200"]
>;
type ProfileCreateAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/profiles"]["post"]["responses"]["201"]
>;
type ProfileDeleteAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/profiles/{profile_id}"]["delete"]["responses"]["200"]
>;
type LinkAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/members/{membership_id}/professional"]["put"]["responses"]["200"]
>;
type ProfessionalListAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/team/professionals"]["get"]["responses"]["200"]
>;
type StaffProfessionalListAnswer = Json<
  paths["/api/v1/staff/organizations/{organization_id}/team/professionals"]["get"]["responses"]["200"]
>;
type ProfessionalListQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/team/professionals"]["get"]["parameters"]["query"]
>;
type StaffProfessionalListQuery = NonNullable<
  paths["/api/v1/staff/organizations/{organization_id}/team/professionals"]["get"]["parameters"]["query"]
>;
type CancelAnswer = Json<
  paths["/api/v1/staff/organizations/{organization_id}/team/members/{membership_id}/cancel"]["post"]["responses"]["200"]
>;

/** The list's filters as the zod query reads them, all optional strings or the status. */
type ZodListQuery = z.input<typeof teamMemberListQuerySchema>;
/** The professionals' filter as the zod query reads it. */
type ZodProfessionalListQuery = z.input<typeof teamProfessionalListQuerySchema>;

export type TeamContractAssertions = [
  // Answers.
  Expect<Same<Api["TeamProfileRef"], z.infer<typeof TeamProfileRefSchema>>>,
  Expect<Same<Api["TeamMember"], z.infer<typeof TeamMemberSchema>>>,
  Expect<Same<Api["TeamMemberPage"], z.infer<typeof TeamMemberPageSchema>>>,
  Expect<Same<Api["TeamAdjustments"], z.infer<typeof TeamAdjustmentsSchema>>>,
  Expect<Same<Api["TeamAccess"], z.infer<typeof TeamAccessSchema>>>,
  Expect<Same<Api["TeamMemberDoors"], z.infer<typeof TeamMemberDoorsSchema>>>,
  Expect<Same<Api["TeamMemberInvitation"], z.infer<typeof TeamMemberInvitationSchema>>>,
  Expect<Same<Api["TeamMemberCard"], z.infer<typeof TeamMemberCardSchema>>>,
  Expect<Same<Api["TeamCancelResult"], z.infer<typeof TeamCancelResultSchema>>>,
  Expect<Same<Api["TeamMe"], z.infer<typeof TeamMeSchema>>>,
  Expect<Same<MeAnswer, Api["TeamMe"]>>,
  Expect<Same<InviteAnswer, Api["TeamMemberCard"]>>,
  Expect<Same<CancelAnswer, Api["TeamCancelResult"]>>,
  Expect<Same<Api["TeamProfileModule"], z.infer<typeof TeamProfileModuleSchema>>>,
  Expect<Same<Api["TeamProfile"], z.infer<typeof TeamProfileSchema>>>,
  Expect<Same<Api["TeamProfileList"], z.infer<typeof TeamProfileListSchema>>>,
  Expect<Same<Api["TeamProfileDeleteResult"], z.infer<typeof TeamProfileDeleteResultSchema>>>,
  Expect<Same<ProfileListAnswer, Api["TeamProfileList"]>>,
  Expect<Same<ProfileCreateAnswer, Api["TeamProfile"]>>,
  Expect<Same<ProfileDeleteAnswer, Api["TeamProfileDeleteResult"]>>,
  Expect<Same<LinkAnswer, Api["TeamMemberCard"]>>,
  Expect<Same<Api["TeamProfessional"], z.infer<typeof TeamProfessionalSchema>>>,
  Expect<Same<Api["TeamProfessionalList"], z.infer<typeof TeamProfessionalListSchema>>>,
  Expect<Same<ProfessionalListAnswer, Api["TeamProfessionalList"]>>,
  Expect<Same<StaffProfessionalListAnswer, Api["TeamProfessionalList"]>>,
  // Bodies, the organization's and the staff's.
  Expect<Same<Api["TeamMemberInvite"], z.input<typeof teamMemberInviteSchema>>>,
  Expect<Same<Api["TeamMemberPatch"], z.input<typeof teamMemberPatchSchema>>>,
  Expect<Same<Api["TeamBaseRevision"], z.input<typeof teamBaseRevisionSchema>>>,
  Expect<Same<Api["TeamNoFieldRequest"], z.input<typeof teamNoFieldSchema>>>,
  Expect<Same<Api["TeamStaffMemberInvite"], WithReason<z.input<typeof teamMemberInviteSchema>>>>,
  Expect<Same<Api["TeamStaffMemberPatch"], WithReason<z.input<typeof teamMemberPatchSchema>>>>,
  Expect<Same<Api["TeamStaffBaseRevision"], WithReason<z.input<typeof teamBaseRevisionSchema>>>>,
  Expect<Same<Api["TeamStaffReasonRequest"], z.input<typeof staffReasonSchema>>>,
  Expect<Same<Api["TeamProfileCreate"], z.input<typeof teamProfileCreateSchema>>>,
  Expect<Same<Api["TeamProfilePatch"], z.input<typeof teamProfilePatchSchema>>>,
  Expect<Same<Api["TeamProfessionalLink"], z.input<typeof teamProfessionalLinkSchema>>>,
  Expect<Same<Api["TeamStaffProfileCreate"], WithReason<z.input<typeof teamProfileCreateSchema>>>>,
  Expect<Same<Api["TeamStaffProfilePatch"], WithReason<z.input<typeof teamProfilePatchSchema>>>>,
  Expect<
    Same<Api["TeamStaffProfessionalLink"], WithReason<z.input<typeof teamProfessionalLinkSchema>>>
  >,
  // The list's filters, on both sides.
  Expect<Same<ListQuery, StaffListQuery>>,
  Expect<Same<keyof ListQuery, keyof ZodListQuery>>,
  Expect<Same<ListQuery["status"], ZodListQuery["status"]>>,
  // The professionals' filter, on both sides.
  Expect<Same<ProfessionalListQuery, StaffProfessionalListQuery>>,
  Expect<Same<keyof ProfessionalListQuery, keyof ZodProfessionalListQuery>>,
  Expect<Same<ProfessionalListQuery["unlinked"], ZodProfessionalListQuery["unlinked"]>>,
];
