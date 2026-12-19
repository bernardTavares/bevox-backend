/**
 * Contract test of the staff routes against openapi/bevox-backend-v1.yaml.
 *
 *  - every staff route declared in the code is in the contract;
 *  - every staff read answers with a declared format, never a free object;
 *  - compile time: the zod wire formats and the contract describe the same types.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type {
  StaffAuditEventSchema,
  StaffDashboardOverviewSchema,
  StaffExecutionAttemptSchema,
  StaffExecutionDetailSchema,
  StaffExecutionSummarySchema,
  StaffHarnessHealthSchema,
  StaffHarnessInstanceSchema,
  StaffDispatchQueueSchema,
  StaffIntentsSchema,
  StaffManualActionSchema,
  StaffMessageSchema,
  StaffOrganizationHealthListSchema,
  StaffOrganizationHealthSchema,
  StaffTraceSchema,
  StaffWindowDetailSchema,
  StaffWindowSummarySchema,
} from "@/modules/staff-ops/read.schemas.js";
import type {
  alertRuleUpdateBodySchema,
  StaffAlertChannelSchema,
  StaffAlertDeliverySchema,
  StaffAlertRuleChangeSchema,
  StaffAlertRuleEnvelopeSchema,
  StaffAlertRuleListSchema,
  StaffAlertRuleSchema,
  StaffAlertSchema,
  StaffAlertTestResultSchema,
} from "@/modules/alerts/schemas.js";
import type { StaffMe } from "@/modules/auth/schemas.js";
import type { faqItemCreateSchema } from "@/modules/faq/schemas.js";
import type {
  faqStarterSetCreateSchema,
  faqStarterSetUpdateSchema,
  StaffFaqStarterSetItemSchema,
  StaffFaqStarterSetPageSchema,
  StaffFaqStarterSetSchema,
  StaffFaqStarterSetSummarySchema,
} from "@/modules/faq/starter-sets.schemas.js";
import type {
  StaffPersonMembershipSchema,
  StaffPersonSchema,
} from "@/modules/team/people.staff.schemas.js";
import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const ROUTE_FILES = [
  "src/modules/staff-ops/read.routes.ts",
  "src/modules/staff-ops/actions.routes.ts",
  "src/modules/staff-ops/realtime.routes.ts",
  "src/modules/auth/routes.ts",
  "src/modules/alerts/routes.ts",
  "src/modules/organizations/staff.routes.ts",
  "src/modules/partners/staff.routes.ts",
  "src/modules/faq/starter-sets.staff.routes.ts",
  "src/modules/team/people.staff.routes.ts",
];
const STAFF_PREFIX = "/api/v1/staff";

/** Reads that do not answer JSON in a declared format: the event stream and the file export. */
const NOT_A_JSON_READ = new Set([
  `${STAFF_PREFIX}/realtime/events`,
  `${STAFF_PREFIX}/audit-events/export`,
]);

function staffRoutesInCode(): Array<{ method: string; path: string }> {
  const found: Array<{ method: string; path: string }> = [];
  for (const file of ROUTE_FILES) {
    const source = readFileSync(resolve(root, file), "utf8");
    for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(\s*[`"]([^`"]+)[`"]/g)) {
      const path = match[2]!.replace("${B}", STAFF_PREFIX).replace(/:([a-z_]+)/g, "{$1}");
      if (path.startsWith(`${STAFF_PREFIX}/`)) found.push({ method: match[1]!, path });
    }
  }
  return found;
}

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

describe("openapi contract — staff routes", () => {
  const routes = staffRoutesInCode();

  it("finds the staff routes in the code", () => {
    // 14 reads, 7 actions, 1 event stream, 6 in the auth module, 4 in the alerts module,
    // 7 of organizations, 13 of partners, 4 of the FAQ starter sets and the
    // search for a person.
    expect(routes.length).toBeGreaterThanOrEqual(57);
    expect(routes).toContainEqual({ method: "get", path: `${STAFF_PREFIX}/people` });
    expect(routes).toContainEqual({ method: "get", path: `${STAFF_PREFIX}/organizations` });
    expect(routes).toContainEqual({
      method: "post",
      path: `${STAFF_PREFIX}/partners/{partner_id}/credentials`,
    });
    expect(routes).toContainEqual({ method: "get", path: `${STAFF_PREFIX}/harness-health` });
    expect(routes).toContainEqual({ method: "get", path: `${STAFF_PREFIX}/alerts` });
    expect(routes).toContainEqual({ method: "patch", path: `${STAFF_PREFIX}/alert-rules/{id}` });
    expect(routes).toContainEqual({ method: "get", path: `${STAFF_PREFIX}/faq-starter-sets` });
    expect(routes).toContainEqual({ method: "post", path: `${STAFF_PREFIX}/faq-starter-sets` });
    expect(routes).toContainEqual({
      method: "get",
      path: `${STAFF_PREFIX}/faq-starter-sets/{set_id}`,
    });
    expect(routes).toContainEqual({
      method: "patch",
      path: `${STAFF_PREFIX}/faq-starter-sets/{set_id}`,
    });
  });

  it("declares every staff route of the code, with its method", () => {
    const missing = routes
      .filter(({ method, path }) => {
        const block = pathBlock(path);
        return block === null || !new RegExp(`^ {4}${method}:`, "m").test(block);
      })
      .map(({ method, path }) => `${method.toUpperCase()} ${path}`);
    expect(missing).toEqual([]);
  });

  it("answers every staff read with a declared format", () => {
    const loose = routes
      .filter(({ method, path }) => method === "get" && !NOT_A_JSON_READ.has(path))
      .filter(({ path }) => {
        const block = pathBlock(path) ?? "";
        return (
          !block.includes('$ref: "#/components/schemas/Staff') ||
          block.includes("additionalProperties: true")
        );
      })
      .map(({ path }) => path);
    expect(loose).toEqual([]);
  });

  it("declares the staff read formats as components", () => {
    for (const name of [
      "StaffPagination",
      "StaffExecutionSummary",
      "StaffExecutionDetail",
      "StaffExecutionAttempt",
      "StaffExecutionPage",
      "StaffExecutionList",
      "StaffExecutionEnvelope",
      "StaffManualAction",
      "StaffWindowSummary",
      "StaffWindowDetail",
      "StaffWindowPage",
      "StaffWindowEnvelope",
      "StaffMessage",
      "StaffTrace",
      "StaffTraceList",
      "StaffIntents",
      "StaffDashboardOverview",
      "StaffOrganizationHealth",
      "StaffOrganizationHealthList",
      "StaffAuditEvent",
      "StaffAuditEventPage",
      "StaffAuditExport",
      "StaffHarnessHealth",
      "StaffHarnessInstance",
      "StaffDispatchQueue",
      "StaffMe",
      "StaffLogout",
      "StaffAlert",
      "StaffAlertDelivery",
      "StaffAlertPage",
      "StaffAlertRule",
      "StaffAlertRuleChange",
      "StaffAlertChannel",
      "StaffAlertRuleList",
      "StaffAlertRuleEnvelope",
      "StaffAlertRuleUpdate",
      "StaffAlertTestResult",
      "StaffReasonRequest",
      "StaffOrganization",
      "StaffOrganizationPage",
      "StaffOrganizationCreateRequest",
      "StaffOrganizationPatchRequest",
      "StaffPartner",
      "StaffPartnerPage",
      "StaffPartnerDetail",
      "StaffPartnerCredential",
      "StaffPartnerCredentialIssued",
      "StaffPartnerChange",
      "StaffPartnerChangePage",
      "StaffFaqStarterSet",
      "StaffFaqStarterSetSummary",
      "StaffFaqStarterSetPage",
      "StaffFaqStarterSetItem",
      "StaffFaqStarterSetCreateRequest",
      "StaffFaqStarterSetUpdateRequest",
      "StaffPerson",
      "StaffPersonMembership",
    ]) {
      expect(yaml, name).toMatch(new RegExp(`^ {4}${name}:\\s*$`, "m"));
    }
  });

  it("keeps src/types/api.ts generated from the current contract", () => {
    const types = readFileSync(resolve(root, "src/types/api.ts"), "utf8");
    expect(types).toContain('"/api/v1/staff/me"');
    expect(types).toContain('"/api/v1/staff/sessions/logout"');
    expect(types).toContain('"/api/v1/staff/audit-events/export"');
    expect(types).toContain("StaffExecutionSummary");
    expect(types).toContain("StaffDashboardOverview");
    expect(types).toContain("StaffExecutionAttempt");
    expect(types).toContain('"/api/v1/staff/harness-health"');
    expect(types).toContain("StaffHarnessHealth");
    expect(types).toContain('"/api/v1/staff/alerts"');
    expect(types).toContain('"/api/v1/staff/alert-rules/{id}/test"');
    expect(types).toContain("StaffAlertRule");
    expect(types).toContain('"/api/v1/staff/faq-starter-sets/{set_id}"');
    expect(types).toContain("StaffFaqStarterSet");
    expect(types).toContain('"/api/v1/staff/people"');
    expect(types).toContain("StaffPerson");
  });

  it("declares the search for a person with its two parameters and no other", () => {
    const block = pathBlock(`${STAFF_PREFIX}/people`) ?? "";
    expect(block).toContain('$ref: "#/components/schemas/StaffPerson"');
    const names = [...block.matchAll(/^ {8}- name: (\S+)$/gm)].map((m) => m[1]);
    expect(names).toEqual(["email", "person_id"]);
    for (const status of ["200", "400", "401", "403", "404"]) {
      expect(block, status).toMatch(new RegExp(`^ {8}"${status}":`, "m"));
    }
    expect(block).not.toMatch(/^ {4}(post|put|patch|delete):/m);
  });

  it("declares the starter set routes with their refusals and the import's body limit", () => {
    const list = pathBlock(`${STAFF_PREFIX}/faq-starter-sets`) ?? "";
    const one = pathBlock(`${STAFF_PREFIX}/faq-starter-sets/{set_id}`) ?? "";
    expect(list).toMatch(/^ {4}get:/m);
    expect(list).toMatch(/^ {4}post:/m);
    expect(one).toMatch(/^ {4}get:/m);
    expect(one).toMatch(/^ {4}patch:/m);
    expect(list).toContain('$ref: "#/components/schemas/StaffFaqStarterSetPage"');
    expect(list).toContain('$ref: "#/components/schemas/StaffFaqStarterSetCreateRequest"');
    expect(one).toContain('$ref: "#/components/schemas/StaffFaqStarterSetUpdateRequest"');
    for (const status of ["201", "400", "401", "403", "413"]) {
      expect(list, status).toMatch(new RegExp(`^ {8}"${status}":`, "m"));
    }
    for (const status of ["200", "400", "401", "403", "404", "409", "413"]) {
      expect(one, status).toMatch(new RegExp(`^ {8}"${status}":`, "m"));
    }
    expect(one).toContain("FAQ_VERSION_CONFLICT");
    expect(one).toContain("current_revision");
  });

  it("declares the harness health read with no parameters, 503 included", () => {
    const block = pathBlock(`${STAFF_PREFIX}/harness-health`);
    expect(block).not.toBeNull();
    expect(block).toContain('$ref: "#/components/schemas/StaffHarnessHealth"');
    expect(block).not.toMatch(/^ {6}parameters:/m);
    expect(block).toMatch(/^ {8}"503":/m);
  });

  it("requires every field of the harness health format", () => {
    for (const [name, fields] of [
      [
        "StaffHarnessHealth",
        [
          "status",
          "checked_at",
          "expected_contract_version",
          "queue_wait_degraded_seconds",
          "instances",
          "queue",
          "last_completed_at",
        ],
      ],
      [
        "StaffHarnessInstance",
        [
          "instance_id",
          "version",
          "contract_version",
          "contract_matches",
          "started_at",
          "last_beat_at",
        ],
      ],
      [
        "StaffDispatchQueue",
        ["waiting", "active", "delayed", "failed", "oldest_waiting_age_seconds"],
      ],
    ] as const) {
      const start = yamlLines.findIndex((line) => line === `    ${name}:`);
      expect(start, name).toBeGreaterThan(-1);
      const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
      const block = yamlLines.slice(start, end).join("\n");
      // `required: [a, b]` or one `- a` line per field.
      const inline = /^ {6}required:\s*\[([^\]]*)\]/m.exec(block)?.[1];
      const listed = /^ {6}required:\s*\n((?: {8}- \S+\n?)+)/m.exec(block)?.[1];
      const required = inline
        ? inline.split(",").map((f) => f.trim())
        : (listed ?? "").split("\n").map((f) => f.replace(/^ {8}- /, "").trim());
      expect(required.filter(Boolean).sort(), name).toEqual([...fields].sort());
    }
  });

  it("keeps the execution summary to numbers: no step content in a list", () => {
    const start = yamlLines.findIndex((line) => line === "    StaffExecutionSummary:");
    const end = yamlLines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
    const block = yamlLines.slice(start, end).join("\n");
    for (const field of ["attempt_count", "total_tokens", "total_cost_usd_micros"]) {
      expect(block, field).toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
    for (const field of ["content", "input_json", "output_json", "error_summary", "attempts"]) {
      expect(block, field).not.toMatch(new RegExp(`^ {8}${field}:`, "m"));
    }
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format drifts. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
/** Resolves intersections (`allOf` in the contract), so two spellings of one shape compare equal. */
type Flat<T> = T extends readonly (infer U)[]
  ? Flat<U>[]
  : T extends object
    ? { [K in keyof T]: Flat<T[K]> }
    : T;
type Same<A, B> = Equal<Flat<A>, Flat<B>>;
type Api = components["schemas"];

// Whole formats: a field added, removed, renamed, retyped or made nullable on
// one side only breaks the build.
export type StaffReadAssertions = [
  Expect<Same<Api["StaffExecutionSummary"], z.infer<typeof StaffExecutionSummarySchema>>>,
  Expect<Same<Api["StaffManualAction"], z.infer<typeof StaffManualActionSchema>>>,
  Expect<Same<Api["StaffExecutionAttempt"], z.infer<typeof StaffExecutionAttemptSchema>>>,
  Expect<Same<Api["StaffExecutionDetail"], z.infer<typeof StaffExecutionDetailSchema>>>,
  Expect<Same<Api["StaffWindowSummary"], z.infer<typeof StaffWindowSummarySchema>>>,
  Expect<Same<Api["StaffMessage"], z.infer<typeof StaffMessageSchema>>>,
  Expect<Same<Api["StaffWindowDetail"], z.infer<typeof StaffWindowDetailSchema>>>,
  Expect<Same<Api["StaffTrace"], z.infer<typeof StaffTraceSchema>>>,
  Expect<Same<Api["StaffIntents"], z.infer<typeof StaffIntentsSchema>>>,
  Expect<Same<Api["StaffDashboardOverview"], z.infer<typeof StaffDashboardOverviewSchema>>>,
  Expect<Same<Api["StaffOrganizationHealth"], z.infer<typeof StaffOrganizationHealthSchema>>>,
  Expect<
    Same<Api["StaffOrganizationHealthList"], z.infer<typeof StaffOrganizationHealthListSchema>>
  >,
  Expect<Same<Api["StaffAuditEvent"], z.infer<typeof StaffAuditEventSchema>>>,
  Expect<Same<Api["StaffHarnessInstance"], z.infer<typeof StaffHarnessInstanceSchema>>>,
  Expect<Same<Api["StaffDispatchQueue"], z.infer<typeof StaffDispatchQueueSchema>>>,
  Expect<Same<Api["StaffHarnessHealth"], z.infer<typeof StaffHarnessHealthSchema>>>,
  Expect<Same<Api["StaffMe"], StaffMe>>,
  Expect<Same<Api["StaffAlertDelivery"], z.infer<typeof StaffAlertDeliverySchema>>>,
  Expect<Same<Api["StaffAlert"], z.infer<typeof StaffAlertSchema>>>,
  Expect<Same<Api["StaffAlertRuleChange"], z.infer<typeof StaffAlertRuleChangeSchema>>>,
  Expect<Same<Api["StaffAlertRule"], z.infer<typeof StaffAlertRuleSchema>>>,
  Expect<Same<Api["StaffAlertChannel"], z.infer<typeof StaffAlertChannelSchema>>>,
  Expect<Same<Api["StaffAlertRuleList"], z.infer<typeof StaffAlertRuleListSchema>>>,
  Expect<Same<Api["StaffAlertRuleEnvelope"], z.infer<typeof StaffAlertRuleEnvelopeSchema>>>,
  Expect<Same<Api["StaffAlertTestResult"], z.infer<typeof StaffAlertTestResultSchema>>>,
  // The request body of PATCH /alert-rules/{id}.
  Expect<Same<Api["StaffAlertRuleUpdate"], z.input<typeof alertRuleUpdateBodySchema>>>,
  Expect<Same<Api["StaffFaqStarterSetItem"], z.infer<typeof StaffFaqStarterSetItemSchema>>>,
  Expect<Same<Api["StaffFaqStarterSetSummary"], z.infer<typeof StaffFaqStarterSetSummarySchema>>>,
  Expect<Same<Api["StaffFaqStarterSet"], z.infer<typeof StaffFaqStarterSetSchema>>>,
  Expect<Same<Api["StaffFaqStarterSetPage"], z.infer<typeof StaffFaqStarterSetPageSchema>>>,
  Expect<Same<Api["StaffPersonMembership"], z.infer<typeof StaffPersonMembershipSchema>>>,
  Expect<Same<Api["StaffPerson"], z.infer<typeof StaffPersonSchema>>>,
  // The search's two parameters, as the route reads them.
  Expect<
    Same<
      NonNullable<paths["/api/v1/staff/people"]["get"]["parameters"]["query"]>,
      { email?: string; person_id?: string }
    >
  >,
  // The request bodies of POST and PATCH /faq-starter-sets: every field but the
  // items as Zod reads them, and each item as one creation of a FAQ item.
  Expect<
    Same<
      Omit<Api["StaffFaqStarterSetCreateRequest"], "items">,
      Omit<z.input<typeof faqStarterSetCreateSchema>, "items">
    >
  >,
  Expect<
    Same<
      Omit<Api["StaffFaqStarterSetUpdateRequest"], "items">,
      Omit<z.input<typeof faqStarterSetUpdateSchema>, "items">
    >
  >,
  Expect<
    Same<
      Api["StaffFaqStarterSetCreateRequest"]["items"][number],
      z.input<typeof faqItemCreateSchema>
    >
  >,
  Expect<
    Same<
      NonNullable<Api["StaffFaqStarterSetUpdateRequest"]["items"]>[number],
      z.input<typeof faqItemCreateSchema>
    >
  >,
];
