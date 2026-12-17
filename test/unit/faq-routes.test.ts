/**
 * Unit — the two mounts of the FAQ route table: the organization's
 * (src/modules/faq/routes.ts) and the staff's (src/modules/faq/staff.routes.ts).
 *
 * The guards are stand-ins that record the order they run in and what they
 * were built with, so each mount is checked on its own: every route of the
 * table under its prefix; on the organization side the actor, scope and role
 * guards in that order, the role guard built with the route's minimum and the
 * `faq` module, and the idempotency guard on writes only; on the staff side
 * the roles of reads and writes (and of the one read that asks an
 * organization for its admin), the organization that must exist (and not be
 * disabled, on a write), the reason taken out of the body; the caller each
 * side builds; the import's own body limit.
 *
 * The two requests of a person who edits an item are writes that ask a staff
 * member for no reason: on the staff mount their body is the route's own,
 * and a reason in it is refused as any unknown field. They answer 202. The
 * generation of test questions answers 202 too, and takes its reason as any
 * other write. The request for an evaluation round answers 202 with the
 * round, and asks a staff member for no reason either. So does the request
 * for a report of the auditor, with the report; setting a finding aside takes
 * the staff's reason as any other write, and so do the two actions that turn
 * the fix of a finding into a change in review. A message to the auditor
 * answers 202 with the message and asks a staff member for no reason; the
 * conversation is read by whoever manages the auditor, which on the staff
 * side is the two roles that write.
 *
 * The service, the import, the bulk action, the two resyncs, the requests
 * that call a model, the test questions of the evaluation, its rounds, the
 * auditor, the two actions on the fix of a finding, the conversation with
 * the auditor and the organization's status read are replaced; the real ones
 * run in the integration tests.
 */
import Fastify, { type FastifyInstance, type preHandlerHookHandler } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const svc = vi.hoisted(() => ({
  listItems: vi.fn(),
  getItem: vi.fn(),
  listVersions: vi.fn(),
  createItem: vi.fn(),
  saveItem: vi.fn(),
  transitionItem: vi.fn(),
  listCategories: vi.fn(),
  summarize: vi.fn(),
  importItems: vi.fn(),
  bulkTransition: vi.fn(),
  resyncItem: vi.fn(),
  resyncAll: vi.fn(),
  requestSuggestion: vi.fn(),
  requestValidation: vi.fn(),
  requestQuestionGeneration: vi.fn(),
  getAiRequest: vi.fn(),
  listEvaluationQuestions: vi.fn(),
  createEvaluationQuestion: vi.fn(),
  updateEvaluationQuestion: vi.fn(),
  requestEvaluationRun: vi.fn(),
  listEvaluationRuns: vi.fn(),
  getEvaluationRun: vi.fn(),
  requestAuditRun: vi.fn(),
  listAuditRuns: vi.fn(),
  listAuditFindings: vi.fn(),
  ignoreAuditFinding: vi.fn(),
  applyAuditFinding: vi.fn(),
  mergeAuditFinding: vi.fn(),
  requestAuditMessage: vi.fn(),
  listAuditMessages: vi.fn(),
  readiness: vi.fn(),
  listStarterSetsForOrganization: vi.fn(),
  applyStarterSet: vi.fn(),
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(),
}));
vi.mock("@/modules/faq/service.js", () => ({
  listItems: svc.listItems,
  getItem: svc.getItem,
  listVersions: svc.listVersions,
  createItem: svc.createItem,
  saveItem: svc.saveItem,
  transitionItem: svc.transitionItem,
  listCategories: svc.listCategories,
  summarize: svc.summarize,
  readiness: svc.readiness,
}));
vi.mock("@/modules/faq/starter-sets-organization.js", () => ({
  listStarterSetsForOrganization: svc.listStarterSetsForOrganization,
  applyStarterSet: svc.applyStarterSet,
}));
vi.mock("@/modules/faq/import.js", () => ({ importItems: svc.importItems }));
vi.mock("@/modules/faq/bulk.js", () => ({ bulkTransition: svc.bulkTransition }));
vi.mock("@/modules/faq/index-sync.js", () => ({
  resyncItem: svc.resyncItem,
  resyncAll: svc.resyncAll,
}));
vi.mock("@/modules/faq/ai-requests.js", () => ({
  requestSuggestion: svc.requestSuggestion,
  requestValidation: svc.requestValidation,
  requestQuestionGeneration: svc.requestQuestionGeneration,
  requestEvaluationRun: svc.requestEvaluationRun,
  requestAuditRun: svc.requestAuditRun,
  requestAuditMessage: svc.requestAuditMessage,
  getAiRequest: svc.getAiRequest,
}));
vi.mock("@/modules/faq/audit-chat.js", () => ({
  listAuditMessages: svc.listAuditMessages,
}));
vi.mock("@/modules/faq/audit-runs.js", () => ({
  listAuditRuns: svc.listAuditRuns,
  listAuditFindings: svc.listAuditFindings,
  ignoreAuditFinding: svc.ignoreAuditFinding,
}));
vi.mock("@/modules/faq/audit-actions.js", () => ({
  applyAuditFinding: svc.applyAuditFinding,
  mergeAuditFinding: svc.mergeAuditFinding,
}));
vi.mock("@/modules/faq/evaluation-runs.js", () => ({
  listEvaluationRuns: svc.listEvaluationRuns,
  getEvaluationRun: svc.getEvaluationRun,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  listEvaluationQuestions: svc.listEvaluationQuestions,
  createEvaluationQuestion: svc.createEvaluationQuestion,
  updateEvaluationQuestion: svc.updateEvaluationQuestion,
}));
vi.mock("@/modules/organizations/repository.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getOrganizationStatus: (id: string) => svc.getOrganizationStatus(id),
}));

import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import { faqRoutes, organizationFaqCaller } from "@/modules/faq/routes.js";
import { staffFaqCaller, staffFaqRoutes, staffRolesOf } from "@/modules/faq/staff.routes.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import type { OrgActor } from "@/plugins/organization-actor.js";
import type { OrganizationRoleRequirement } from "@/plugins/organization-role.js";
import type { StaffRole } from "@/plugins/staff-auth.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099af000";
const ITEM = "01890a5d-ac96-774b-bcce-b302099af001";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099af002";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099af003";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099af004";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099af005";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099af006";
const QUESTION = "01890a5d-ac96-774b-bcce-b302099af007";
const RUN = "01890a5d-ac96-774b-bcce-b302099af008";
const FINDING = "01890a5d-ac96-774b-bcce-b302099af009";
const AUDIT_RUN = "01890a5d-ac96-774b-bcce-b302099af00a";
const VERSION = "01890a5d-ac96-774b-bcce-b302099af00b";
const CHANGE = "01890a5d-ac96-774b-bcce-b302099af00c";
const MESSAGE = "01890a5d-ac96-774b-bcce-b302099af00d";
const STARTER_SET = "01890a5d-ac96-774b-bcce-b302099af00e";
const ISO = "2026-01-02T03:04:05.000Z";
/** Until when the result of a request of the auditor is awaited. */
const DEADLINE_ISO = "2026-01-02T03:19:05.000Z";

/** A request that calls a model, as the service hands it to a route. */
const REQUEST_ROW = {
  id: REQUEST,
  organization_id: ORG,
  kind: "suggest_answer",
  state: "queued",
  requested_by_type: "staff",
  requested_by_id: STAFF_ID,
  item_id: null,
  version_id: null,
  unanswered_id: null,
  result_json: null,
  error_code: null,
  input_tokens: null,
  output_tokens: null,
  cost_usd_micros: null,
  model: null,
  deadline_at: new Date(ISO),
  created_at: new Date(ISO),
  finished_at: null,
} as const;

const ORG_PREFIX = `/api/v1/organizations/${ORG}/faq`;

/** A concrete URL of a table path. */
const concrete = (path: string) =>
  path
    .replace(":item_id", ITEM)
    .replace(":request_id", REQUEST)
    .replace(":question_id", QUESTION)
    .replace(":run_id", RUN)
    .replace(":finding_id", FINDING)
    .replace(":set_id", STARTER_SET);

/** A report of the auditor on its way, as the service hands it to a route. */
const AUDIT_RUN_ROW = {
  id: AUDIT_RUN,
  organization_id: ORG,
  published_count: 3,
  in_review_count: 1,
  in_review_left_out: 0,
  audited: null,
  skipped: null,
  groups: null,
  groups_left_out: null,
  findings_left_out: null,
  findings_new: null,
  findings_known: null,
  findings_stale: null,
  created_at: new Date(ISO),
  state: "queued",
  error_code: null,
  requested_by_type: "staff",
  requested_by_id: STAFF_ID,
  deadline_at: new Date(DEADLINE_ISO),
  finished_at: null,
} as const;

/** A finding that was set aside, as the service hands it to a route. */
const FINDING_VIEW = {
  id: FINDING,
  organization_id: ORG,
  origin: "report",
  run_id: AUDIT_RUN,
  type: "overlap",
  severity: "medium",
  state: "ignored",
  explanation: "The two items answer the same question.",
  item_ids: [ITEM, QUESTION],
  version_ids: [VERSION, VERSION],
  fix: null,
  state_changed_at: new Date(ISO),
  state_changed_by_type: "staff",
  state_changed_by_id: STAFF_ID,
  applied_version_id: null,
  created_at: new Date(ISO),
  items: [
    {
      item_id: ITEM,
      version_id: VERSION,
      question: "What are your opening hours?",
      archived: false,
      published_version_id: VERSION,
      pending_state: null,
    },
  ],
} as const;

/** A message of a person to the auditor on its way, as the service hands it to a route. */
const MESSAGE_VIEW = {
  id: MESSAGE,
  organization_id: ORG,
  role: "user",
  text: "What do we have about cancelling?",
  request_id: REQUEST,
  author_type: "staff",
  author_id: STAFF_ID,
  item_ids: [],
  finding_id: null,
  created_at: new Date(ISO),
  request_state: "queued",
  request_error_code: null,
  request_deadline_at: new Date(DEADLINE_ISO),
  items: [],
  finding: null,
} as const;

/** A version of an item, as the service hands it to a route inside an item. */
const VERSION_VIEW = {
  id: VERSION,
  item_id: ITEM,
  organization_id: ORG,
  number: 1,
  state: "published",
  question: "What are your opening hours?",
  question_key: "what are your opening hours?",
  answer: "We open at nine.",
  category: null,
  keywords: [],
  sensitive: false,
  created_by_type: "staff",
  created_by_id: STAFF_ID,
  created_at: new Date(ISO),
  updated_at: new Date(ISO),
  submitted_at: null,
  submitted_by_type: null,
  submitted_by_id: null,
  published_at: new Date(ISO),
  published_by_type: "staff",
  published_by_id: STAFF_ID,
  validation_state: null,
  validation_json: null,
  validated_at: null,
  validation_request_id: null,
  evaluation_skip: null,
  evaluation_run: null,
  audit_finding_id: null,
  merge_archive_item_ids: null,
  merge_archive: [],
} as const;

/** The change the fix of a finding created: the pending version of the item, in review. */
const CHANGE_VIEW = {
  ...VERSION_VIEW,
  id: CHANGE,
  number: 2,
  state: "in_review",
  answer: "We open at nine, from Monday to Saturday.",
  submitted_at: new Date(ISO),
  submitted_by_type: "staff",
  submitted_by_id: STAFF_ID,
  published_at: null,
  published_by_type: null,
  published_by_id: null,
  audit_finding_id: FINDING,
} as const;

/** What an action on the fix of a finding hands to a route: the finding applied, and the item. */
const FIX_DONE = {
  finding: {
    ...FINDING_VIEW,
    state: "applied",
    applied_version_id: CHANGE,
  },
  item: {
    item: {
      id: ITEM,
      organization_id: ORG,
      source: "form",
      archived_at: null,
      archived_by_type: null,
      archived_by_id: null,
      revision: 5,
      created_by_type: "staff",
      created_by_id: STAFF_ID,
      created_at: new Date(ISO),
      updated_at: new Date(ISO),
      index_state: "indexed",
      index_request_id: null,
      index_requested_at: null,
      index_attempts: 0,
      index_error: null,
      indexed_version_id: VERSION,
      indexed_at: new Date(ISO),
      asked_count: 0,
      last_asked_at: null,
    },
    published: VERSION_VIEW,
    pending: CHANGE_VIEW,
    latest: CHANGE_VIEW,
    evaluation: { measured: 0, passed: 0 },
    open_findings: 0,
  },
} as const;

/** A round of the evaluation on its way, as the service hands it to a route. */
const RUN_ROW = {
  id: RUN,
  organization_id: ORG,
  mode: "full",
  trigger: "requested",
  content_version: 2,
  question_count: 3,
  evaluated_count: null,
  passed_before: null,
  measured_before: null,
  passed_after: null,
  measured_after: null,
  worsened_count: null,
  profile: null,
  answer_model: null,
  judge_model: null,
  created_at: new Date(ISO),
  state: "queued",
  error_code: null,
  requested_by_type: "staff",
  requested_by_id: STAFF_ID,
  input_tokens: null,
  output_tokens: null,
  cost_usd_micros: null,
  model: null,
  deadline_at: new Date(ISO),
  finished_at: null,
  current_content_version: 2,
} as const;

/** A test question of the evaluation, as the service hands it to a route. */
const QUESTION_ROW = {
  id: QUESTION,
  organization_id: ORG,
  text: "Are you open on Sundays?",
  text_key: "are you open on sundays?",
  expectation: "handoff",
  item_id: null,
  expected_text: null,
  origin: "manual",
  active: true,
  last_run_id: null,
  last_passed: null,
  last_outcome: null,
  last_evaluated_at: null,
  created_by_type: "staff",
  created_by_id: STAFF_ID,
  created_at: new Date(ISO),
  updated_at: new Date(ISO),
  item: null,
} as const;

/** A body each route accepts, before the reason a staff write adds. */
function bodyOf(route: FaqRoute): Record<string, unknown> | undefined {
  if (!route.write) return undefined;
  if (route.path === "/items") return { question: "What are your opening hours?" };
  if (route.path === "/ai/suggest-answer") return { question: "Do you deliver?" };
  // A validation takes no field.
  if (route.path === "/items/:item_id/validate") return {};
  if (route.path === "/evaluation/questions") {
    return { text: "Are you open on Sundays?", expectation: "handoff" };
  }
  if (route.path === "/evaluation/questions/:question_id") return { active: false };
  // A generation takes no field: the server decides what to ask for.
  if (route.path === "/evaluation/questions/generate") return {};
  // A round takes no field: it asks every question in use.
  if (route.path === "/evaluation/runs") return {};
  // A report of the auditor takes no field, and neither does setting a finding aside.
  if (route.path === "/audit/runs") return {};
  if (route.path === "/audit/findings/:finding_id/ignore") return {};
  // Nor applying the rewrite a finding proposes, nor taking its merge.
  if (route.path === "/audit/findings/:finding_id/apply") return {};
  if (route.path === "/audit/findings/:finding_id/merge") return {};
  // A message to the auditor is its text.
  if (route.path === "/audit/messages") return { text: "What do we have about cancelling?" };
  if (route.path === "/items/:item_id" && route.method === "PATCH") {
    return { base_revision: 1, answer: "We open at nine." };
  }
  if (route.path === "/items/import") {
    return { format: "csv", content: "question\nWhat are your opening hours?\n" };
  }
  if (route.path === "/items/bulk") {
    return { action: "submit", items: [{ item_id: ITEM, base_revision: 1 }] };
  }
  // A resync, of one item or of all, takes no field.
  if (route.path.endsWith("/resync") || route.path === "/resync-all") return {};
  // Applying a starter set takes no field: the set is the one of the path.
  if (route.path === "/starter-sets/:set_id/apply") return {};
  return { base_revision: 1 };
}

let calls: string[] = [];
let app: FastifyInstance | null = null;

beforeEach(() => {
  calls = [];
  for (const fn of Object.values(svc)) fn.mockReset();
  // Every service call ends in a refusal the handler passes on as it is: the
  // tests look at what reached the service, not at what it answers.
  for (const fn of [
    svc.listItems,
    svc.getItem,
    svc.listVersions,
    svc.createItem,
    svc.saveItem,
    svc.transitionItem,
    svc.listCategories,
    svc.summarize,
    svc.importItems,
    svc.bulkTransition,
    svc.resyncItem,
    svc.resyncAll,
    svc.requestSuggestion,
    svc.requestValidation,
    svc.requestQuestionGeneration,
    svc.getAiRequest,
    svc.listEvaluationQuestions,
    svc.createEvaluationQuestion,
    svc.updateEvaluationQuestion,
    svc.requestEvaluationRun,
    svc.listEvaluationRuns,
    svc.getEvaluationRun,
    svc.requestAuditRun,
    svc.listAuditRuns,
    svc.listAuditFindings,
    svc.ignoreAuditFinding,
    svc.applyAuditFinding,
    svc.mergeAuditFinding,
    svc.requestAuditMessage,
    svc.listAuditMessages,
    svc.readiness,
    svc.listStarterSetsForOrganization,
    svc.applyStarterSet,
  ]) {
    fn.mockRejectedValue(errors.notFound("FAQ item", ITEM));
  }
  svc.getOrganizationStatus.mockResolvedValue("active");
});

afterEach(async () => {
  await app?.close();
  app = null;
});

// ----- The organization mount -----

let actor: OrgActor | undefined;
let role: "professional_viewer" | "operator" | "admin" | "owner" | "partner" | undefined;
let requirements: OrganizationRoleRequirement[] = [];

async function buildOrganizationApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(errorHandlerPlugin);
  requirements = [];
  instance.decorate(
    "requireOrganizationActor",
    (): preHandlerHookHandler => async (req) => {
      calls.push("actor");
      req.orgActor = actor;
    },
  );
  instance.decorate(
    "requireOrganizationScope",
    (): preHandlerHookHandler => async (req) => {
      calls.push("scope");
      req.organizationId = (req.params as { organization_id: string }).organization_id;
    },
  );
  instance.decorate(
    "requireOrganizationRole",
    (requirement: OrganizationRoleRequirement): preHandlerHookHandler => {
      requirements.push(requirement);
      return async (req) => {
        calls.push(`role:${requirement.minimum}`);
        req.orgRole = role;
      };
    },
  );
  instance.decorate(
    "requireIdempotency",
    (): preHandlerHookHandler => async () => {
      calls.push("idempotency");
    },
  );
  await instance.register(faqRoutes);
  await instance.ready();
  return instance;
}

describe("the organization mount", () => {
  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "owner";
  });

  it("mounts every route of the table under /api/v1/organizations/:organization_id/faq", async () => {
    app = await buildOrganizationApp();
    for (const r of FAQ_ROUTES) {
      expect(
        app.hasRoute({
          method: r.method,
          url: `/api/v1/organizations/:organization_id/faq${r.path}`,
        }),
        `${r.method} ${r.path}`,
      ).toBe(true);
    }
  });

  it("builds each route's role guard with its minimum and the faq module", async () => {
    app = await buildOrganizationApp();
    expect(requirements).toHaveLength(FAQ_ROUTES.length);
    expect(new Set(requirements.map((r) => r.module))).toEqual(new Set(["faq"]));
    expect(requirements.map((r) => r.minimum).sort()).toEqual(
      FAQ_ROUTES.map((r) => r.minimum).sort(),
    );
  });

  it("runs actor, scope and role, then idempotency on writes only", async () => {
    app = await buildOrganizationApp();
    for (const r of FAQ_ROUTES) {
      calls = [];
      const body = bodyOf(r);
      await app.inject({
        method: r.method,
        url: `${ORG_PREFIX}${concrete(r.path)}`,
        ...(body ? { payload: body } : {}),
      });
      const expected = ["actor", "scope", `role:${r.minimum}`];
      if (r.write) expected.push("idempotency");
      expect(calls, `${r.method} ${r.path}`).toEqual(expected);
    }
  });

  it("does not mount what only the staff has", async () => {
    app = await buildOrganizationApp();
    for (const r of FAQ_STAFF_ROUTES) {
      expect(
        app.hasRoute({
          method: r.method,
          url: `/api/v1/organizations/:organization_id/faq${r.path}`,
        }),
        `${r.method} ${r.path}`,
      ).toBe(false);
      const res = await app.inject({
        method: r.method,
        url: `${ORG_PREFIX}${r.path}`,
        payload: {},
      });
      expect(res.statusCode).toBe(404);
    }
    expect(svc.resyncAll).not.toHaveBeenCalled();
  });

  it("a resync needs no body, and reaches the service with the caller", async () => {
    role = "admin";
    app = await buildOrganizationApp();
    const res = await app.inject({ method: "POST", url: `${ORG_PREFIX}/items/${ITEM}/resync` });
    expect(res.statusCode).toBe(404);
    const [org, itemId, caller] = svc.resyncItem.mock.calls[0]!;
    expect([org, itemId]).toEqual([ORG, ITEM]);
    expect(caller.atLeast("admin")).toBe(true);
  });

  it("passes the caller to the service: a login, its author and its role", async () => {
    role = "operator";
    app = await buildOrganizationApp();
    const res = await app.inject({ method: "GET", url: `${ORG_PREFIX}/items/${ITEM}` });
    expect(res.statusCode).toBe(404);
    const [org, itemId, caller] = svc.getItem.mock.calls[0]!;
    expect([org, itemId]).toEqual([ORG, ITEM]);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();
    expect(caller.atLeast("operator")).toBe(true);
    expect(caller.atLeast("admin")).toBe(false);
  });

  it("answers 400 for a body with an unknown key, before the service", async () => {
    app = await buildOrganizationApp();
    const res = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items`,
      payload: { question: "What are your opening hours?", extra: true },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
    expect(svc.createItem).not.toHaveBeenCalled();
  });

  it("accepts an import body over the server's 1 MiB default", async () => {
    svc.importItems.mockResolvedValue({ created: 0, skipped: 0, rejected: 0, lines: [] });
    app = await buildOrganizationApp();
    const content = `question,answer\n${`"What are your opening hours?","${"a".repeat(1000)}"\n`.repeat(1500)}`;
    expect(content.length).toBeGreaterThan(1_048_576);
    const res = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items/import`,
      payload: { format: "csv", content },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(svc.importItems).toHaveBeenCalledTimes(1);
  });

  it("keeps the 1 MiB default on the other writes", async () => {
    app = await buildOrganizationApp();
    const res = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items`,
      payload: { question: "What are your opening hours?", answer: "a".repeat(1_100_000) },
    });
    expect(res.statusCode).not.toBe(201);
    expect(svc.createItem).not.toHaveBeenCalled();
  });
});

describe("the organization mount, the requests that call a model", () => {
  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "operator";
  });

  it("answers 202 with the request, behind the idempotency guard like every write", async () => {
    svc.requestSuggestion.mockResolvedValue(REQUEST_ROW);
    svc.requestValidation.mockResolvedValue({ ...REQUEST_ROW, kind: "validate", item_id: ITEM });
    app = await buildOrganizationApp();

    const suggested = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/ai/suggest-answer`,
      payload: { question: "Do you deliver?" },
    });
    expect(suggested.statusCode, suggested.body).toBe(202);
    expect(suggested.json()).toMatchObject({
      id: REQUEST,
      kind: "suggest_answer",
      state: "queued",
    });
    expect(calls).toEqual(["actor", "scope", "role:operator", "idempotency"]);

    calls = [];
    // No body at all: a validation takes no field.
    const validated = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items/${ITEM}/validate`,
    });
    expect(validated.statusCode, validated.body).toBe(202);
    expect(validated.json()).toMatchObject({ kind: "validate", item_id: ITEM });
    expect(calls).toEqual(["actor", "scope", "role:operator", "idempotency"]);
    const [org, itemId, caller] = svc.requestValidation.mock.calls[0]!;
    expect([org, itemId]).toEqual([ORG, ITEM]);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();
  });

  it("reads a request as any read: no idempotency guard, 200", async () => {
    svc.getAiRequest.mockResolvedValue(REQUEST_ROW);
    app = await buildOrganizationApp();

    const res = await app.inject({ method: "GET", url: `${ORG_PREFIX}/ai/requests/${REQUEST}` });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: REQUEST, result: null, error_code: null, usage: null });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
    expect(svc.getAiRequest.mock.calls[0]!.slice(0, 2)).toEqual([ORG, REQUEST]);
  });

  it("passes the refusals on: 429 with Retry-After, 503, 502, and 400 for a request id that is no UUID", async () => {
    app = await buildOrganizationApp();
    const post = () =>
      app!.inject({
        method: "POST",
        url: `${ORG_PREFIX}/ai/suggest-answer`,
        payload: { question: "Do you deliver?" },
      });

    svc.requestSuggestion.mockRejectedValueOnce(errors.rateLimited(17, "faq-ai-suggest-answer"));
    const limited = await post();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("17");
    expect(limited.json().error).toMatchObject({
      code: "RATE_LIMITED",
      details: { retry_after_seconds: 17, scope: "faq-ai-suggest-answer" },
    });

    svc.requestSuggestion.mockRejectedValueOnce(errors.faqAiDisabled());
    const off = await post();
    expect(off.statusCode).toBe(503);
    expect(off.json().error.code).toBe("FAQ_AI_DISABLED");

    svc.requestSuggestion.mockRejectedValueOnce(
      errors.upstreamUnavailable(undefined, { dependency: "knowledge_requests_queue" }),
    );
    const down = await post();
    expect(down.statusCode).toBe(502);
    expect(down.json().error.code).toBe("UPSTREAM_UNAVAILABLE");

    const badId = await app.inject({ method: "GET", url: `${ORG_PREFIX}/ai/requests/abc` });
    expect(badId.statusCode).toBe(400);
    expect(svc.getAiRequest).not.toHaveBeenCalled();
  });
});

describe("the organization mount, the test questions of the evaluation", () => {
  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("the list is a read for an operator; the three writes ask for an admin and the idempotency guard", async () => {
    svc.listEvaluationQuestions.mockResolvedValue({ rows: [QUESTION_ROW], total: 1 });
    svc.createEvaluationQuestion.mockResolvedValue(QUESTION_ROW);
    svc.updateEvaluationQuestion.mockResolvedValue({ ...QUESTION_ROW, active: false });
    svc.requestQuestionGeneration.mockResolvedValue({
      ...REQUEST_ROW,
      kind: "generate_questions",
    });
    app = await buildOrganizationApp();

    const listed = await app.inject({
      method: "GET",
      url: `${ORG_PREFIX}/evaluation/questions?active=true&page=2&per_page=5`,
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toMatchObject({
      data: [{ id: QUESTION, expects_now: "handoff", last_result: null }],
      pagination: { page: 2, per_page: 5, total: 1 },
    });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
    expect(svc.listEvaluationQuestions.mock.calls[0]!.slice(0, 4)).toEqual([
      ORG,
      { active: true },
      2,
      5,
    ]);

    calls = [];
    const created = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/evaluation/questions`,
      payload: { text: "Are you open on Sundays?", expectation: "handoff" },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ id: QUESTION, origin: "manual" });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);

    calls = [];
    const patched = await app.inject({
      method: "PATCH",
      url: `${ORG_PREFIX}/evaluation/questions/${QUESTION}`,
      payload: { active: false },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({ id: QUESTION, active: false });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    const [org, questionId, patch, caller] = svc.updateEvaluationQuestion.mock.calls[0]!;
    expect([org, questionId, patch]).toEqual([ORG, QUESTION, { active: false }]);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();

    calls = [];
    // No body at all: a generation takes no field.
    const generated = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/evaluation/questions/generate`,
    });
    expect(generated.statusCode, generated.body).toBe(202);
    expect(generated.json()).toMatchObject({ id: REQUEST, kind: "generate_questions" });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    expect(svc.requestQuestionGeneration.mock.calls[0]![0]).toBe(ORG);
  });

  it("passes the refusals on: the two of a question, the two of a generation, the limit of the day", async () => {
    app = await buildOrganizationApp();
    const create = () =>
      app!.inject({
        method: "POST",
        url: `${ORG_PREFIX}/evaluation/questions`,
        payload: { text: "Are you open on Sundays?", expectation: "handoff" },
      });
    const generate = () =>
      app!.inject({ method: "POST", url: `${ORG_PREFIX}/evaluation/questions/generate` });

    svc.createEvaluationQuestion.mockRejectedValueOnce(
      errors.faqEvaluationQuestionExists(QUESTION),
    );
    const exists = await create();
    expect(exists.statusCode).toBe(409);
    expect(exists.json().error).toMatchObject({
      code: "FAQ_EVALUATION_QUESTION_EXISTS",
      details: { question_id: QUESTION },
    });

    svc.createEvaluationQuestion.mockRejectedValueOnce(errors.faqEvaluationQuestionLimit(200));
    const full = await create();
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toMatchObject({
      code: "FAQ_EVALUATION_QUESTION_LIMIT",
      details: { limit: 200 },
    });

    svc.requestQuestionGeneration.mockRejectedValueOnce(errors.faqGenerationRunning());
    const running = await generate();
    expect(running.statusCode).toBe(409);
    expect(running.json().error).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { action: "generate_questions", reason: "generation_running" },
    });

    svc.requestQuestionGeneration.mockRejectedValueOnce(errors.faqNothingToGenerate());
    const nothing = await generate();
    expect(nothing.statusCode).toBe(409);
    expect(nothing.json().error).toMatchObject({
      code: "FAQ_INVALID_STATE",
      details: { action: "generate_questions", reason: "nothing_to_generate" },
    });

    svc.requestQuestionGeneration.mockRejectedValueOnce(
      errors.rateLimited(3600, "faq-ai-generate-questions"),
    );
    const limited = await generate();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("3600");
    expect(limited.json().error).toMatchObject({
      code: "RATE_LIMITED",
      details: { retry_after_seconds: 3600, scope: "faq-ai-generate-questions" },
    });

    const badId = await app.inject({
      method: "PATCH",
      url: `${ORG_PREFIX}/evaluation/questions/abc`,
      payload: { active: true },
    });
    expect(badId.statusCode).toBe(400);
    expect(svc.updateEvaluationQuestion).not.toHaveBeenCalled();
  });
});

describe("the organization mount, the rounds of the evaluation", () => {
  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("asking for a round is a write of an admin, behind the idempotency guard, and answers 202 with the round", async () => {
    svc.requestEvaluationRun.mockResolvedValue(RUN_ROW);
    app = await buildOrganizationApp();

    // No body at all: a round takes no field.
    const asked = await app.inject({ method: "POST", url: `${ORG_PREFIX}/evaluation/runs` });

    expect(asked.statusCode, asked.body).toBe(202);
    expect(asked.json()).toMatchObject({
      id: RUN,
      mode: "full",
      trigger: "requested",
      state: "queued",
      question_count: 3,
      content_current: true,
    });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    const [org, caller] = svc.requestEvaluationRun.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();
  });

  it("the two reads are reads of an operator: no idempotency guard", async () => {
    svc.listEvaluationRuns.mockResolvedValue({ rows: [RUN_ROW], total: 1 });
    svc.getEvaluationRun.mockResolvedValue({ run: RUN_ROW, results: [] });
    app = await buildOrganizationApp();

    const listed = await app.inject({
      method: "GET",
      url: `${ORG_PREFIX}/evaluation/runs?mode=full&per_page=5`,
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toMatchObject({
      data: [{ id: RUN }],
      pagination: { page: 1, per_page: 5, total: 1, total_pages: 1 },
    });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
    expect(svc.listEvaluationRuns.mock.calls[0]!.slice(0, 4)).toEqual([
      ORG,
      { mode: "full" },
      1,
      5,
    ]);

    calls = [];
    const read = await app.inject({
      method: "GET",
      url: `${ORG_PREFIX}/evaluation/runs/${RUN}?changed=true`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ run: { id: RUN, state: "queued" }, results: [] });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
    expect(svc.getEvaluationRun.mock.calls[0]!.slice(0, 3)).toEqual([ORG, RUN, { changed: true }]);
  });

  it("passes the refusals on: the limit of the day, the three reasons, turned off, the queue down", async () => {
    app = await buildOrganizationApp();
    const ask = () => app!.inject({ method: "POST", url: `${ORG_PREFIX}/evaluation/runs` });

    svc.requestEvaluationRun.mockRejectedValueOnce(errors.rateLimited(3600, "faq-ai-evaluation"));
    const limited = await ask();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("3600");
    expect(limited.json().error).toMatchObject({
      code: "RATE_LIMITED",
      details: { retry_after_seconds: 3600, scope: "faq-ai-evaluation" },
    });

    for (const [refusal, reason] of [
      [errors.faqEvaluationRunning(), "evaluation_running"],
      [errors.faqEvaluationNoQuestions(), "no_questions"],
      [errors.faqEvaluationAgentConfigInvalid(), "agent_config_invalid"],
    ] as const) {
      svc.requestEvaluationRun.mockRejectedValueOnce(refusal);
      const res = await ask();
      expect(res.statusCode, reason).toBe(409);
      expect(res.json().error, reason).toMatchObject({
        code: "FAQ_INVALID_STATE",
        details: { action: "evaluate", reason },
      });
    }

    svc.requestEvaluationRun.mockRejectedValueOnce(errors.faqAiDisabled());
    expect((await ask()).statusCode).toBe(503);

    svc.requestEvaluationRun.mockRejectedValueOnce(
      errors.upstreamUnavailable(undefined, {
        dependency: "knowledge_batch_queue",
        request_id: RUN,
      }),
    );
    const down = await ask();
    expect(down.statusCode).toBe(502);
    expect(down.json().error).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { dependency: "knowledge_batch_queue", request_id: RUN },
    });
  });

  it("a body with a field is 400 before the service; a run id that is no UUID reaches it, and is its 404", async () => {
    app = await buildOrganizationApp();
    const extra = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/evaluation/runs`,
      payload: { mode: "review" },
    });
    expect(extra.statusCode).toBe(400);
    expect(svc.requestEvaluationRun).not.toHaveBeenCalled();

    svc.getEvaluationRun.mockRejectedValueOnce(errors.notFound("FAQ evaluation run", "abc"));
    const badId = await app.inject({ method: "GET", url: `${ORG_PREFIX}/evaluation/runs/abc` });
    expect(badId.statusCode).toBe(404);
    expect(badId.json().error.code).toBe("NOT_FOUND");
    expect(svc.getEvaluationRun.mock.calls[0]!.slice(0, 2)).toEqual([ORG, "abc"]);
  });
});

describe("organizationFaqCaller", () => {
  it("a partner key: the partner and its key's prefix, every minimum", () => {
    const caller = organizationFaqCaller(
      {
        kind: "partner",
        organization_id: ORG,
        role: "",
        actor_id: PARTNER_ID,
        partner_id: PARTNER_ID,
        credential_prefix: "bvxp_example",
      },
      "partner",
    );
    expect(caller.author).toEqual({
      kind: "partner",
      partnerId: PARTNER_ID,
      credentialPrefix: "bvxp_example",
    });
    expect(caller.atLeast("operator")).toBe(true);
    expect(caller.atLeast("admin")).toBe(true);
    expect(caller.reason).toBeNull();
  });

  it("a partner's person: the partner and the person, by its role", () => {
    const person: OrgActor = {
      kind: "partner_person",
      organization_id: ORG,
      role: "operator",
      actor_id: PERSON_ID,
      partner_id: PARTNER_ID,
      modules: ["faq"],
    };
    const operator = organizationFaqCaller(person, "operator");
    expect(operator.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER_ID,
      personId: PERSON_ID,
    });
    expect(operator.atLeast("operator")).toBe(true);
    expect(operator.atLeast("admin")).toBe(false);
    expect(organizationFaqCaller({ ...person, role: "admin" }, "admin").atLeast("admin")).toBe(
      true,
    );
  });

  it("a login: the user (null without a local user), by the role the guard read", () => {
    const login: OrgActor = {
      kind: "bevox_user",
      organization_id: ORG,
      role: "member",
      actor_id: null,
    };
    const owner = organizationFaqCaller(login, "owner");
    expect(owner.author).toEqual({ kind: "user", userId: null });
    expect(owner.atLeast("admin")).toBe(true);
    const viewer = organizationFaqCaller(login, "professional_viewer");
    expect(viewer.atLeast("operator")).toBe(false);
  });

  it("refuses without an actor or a role", () => {
    expect(() => organizationFaqCaller(undefined, "owner")).toThrow();
    expect(() =>
      organizationFaqCaller(
        { kind: "bevox_user", organization_id: ORG, role: "", actor_id: USER_ID },
        undefined,
      ),
    ).toThrow();
  });
});

// ----- The staff mount -----

let staffRolesByRoute: StaffRole[][] = [];

async function buildStaffApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(errorHandlerPlugin);
  staffRolesByRoute = [];
  instance.decorate("requireStaff", (opts: { roles?: StaffRole[] } = {}): preHandlerHookHandler => {
    const roles = opts.roles ?? [];
    staffRolesByRoute.push(roles);
    return async (req) => {
      calls.push("staff");
      const header = req.headers["x-test-staff-role"];
      const staffRole = (typeof header === "string" ? header : "bevox_admin") as StaffRole;
      req.staff = { staff_id: STAFF_ID, role: staffRole };
      if (!roles.includes(staffRole)) throw errors.forbidden("Staff role not permitted");
    };
  });
  await instance.register(staffFaqRoutes);
  await instance.ready();
  return instance;
}

function staffCall(
  route: FaqRoute,
  opts: { staffRole?: StaffRole; body?: unknown; organizationId?: string } = {},
) {
  const prefix = `/api/v1/staff/organizations/${opts.organizationId ?? ORG}/faq`;
  return app!.inject({
    method: route.method,
    url: `${prefix}${concrete(route.path)}`,
    headers: { "x-test-staff-role": opts.staffRole ?? "bevox_admin" },
    ...(opts.body === undefined ? {} : { payload: opts.body as Record<string, unknown> }),
  });
}

/** Every route the staff mount has: the table, and what only the staff has. */
const STAFF_ROUTES: readonly FaqRoute[] = [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES];

/** A body each write accepts on the staff mount: with the reason, where the route asks for one. */
function staffBodyOf(route: FaqRoute, reason = "Example reason"): Record<string, unknown> {
  return route.staffReason === false ? { ...bodyOf(route) } : { ...bodyOf(route), reason };
}

function routeOf(method: FaqRoute["method"], path: string): FaqRoute {
  const found = STAFF_ROUTES.find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found;
}

const errorCode = (body: string) => (JSON.parse(body) as { error: { code: string } }).error.code;

describe("the staff mount", () => {
  it("mounts every route of the table under /api/v1/staff/organizations/:organization_id/faq", async () => {
    app = await buildStaffApp();
    expect(STAFF_ROUTES).toHaveLength(FAQ_ROUTES.length + 1);
    for (const r of STAFF_ROUTES) {
      expect(
        app.hasRoute({
          method: r.method,
          url: `/api/v1/staff/organizations/:organization_id/faq${r.path}`,
        }),
        `${r.method} ${r.path}`,
      ).toBe(true);
    }
  });

  it("opens reads to the three staff roles and writes to admin and support", async () => {
    app = await buildStaffApp();
    expect(staffRolesByRoute).toHaveLength(STAFF_ROUTES.length);
    const sorted = (roles: StaffRole[]) => [...roles].sort().join(",");
    const seen = staffRolesByRoute.map(sorted);
    // But the one read that asks an organization for its admin: the two roles
    // that write. The list of starter sets asks for admin too, and holds
    // nothing of the organization: every role reads it.
    const guarded = STAFF_ROUTES.filter(
      (r) => !r.write && r.minimum === "admin" && r.staffObserverReads !== true,
    );
    expect(guarded.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /audit/messages"]);
    const reads = STAFF_ROUTES.filter((r) => !r.write).length - guarded.length;
    expect(seen.filter((s) => s === "bevox_admin,bevox_observer,bevox_support")).toHaveLength(
      reads,
    );
    expect(seen.filter((s) => s === "bevox_admin,bevox_support")).toHaveLength(
      STAFF_ROUTES.length - reads,
    );
    // Route by route: what each was mounted with is what the rule says of it.
    STAFF_ROUTES.forEach((r, at) => {
      expect(seen[at], `${r.method} ${r.path}`).toBe(sorted(staffRolesOf(r)));
    });
    expect(sorted(staffRolesOf({ write: false, minimum: "operator" }))).toBe(
      "bevox_admin,bevox_observer,bevox_support",
    );
    expect(sorted(staffRolesOf({ write: false, minimum: "admin" }))).toBe(
      "bevox_admin,bevox_support",
    );
    expect(sorted(staffRolesOf({ write: true, minimum: "operator" }))).toBe(
      "bevox_admin,bevox_support",
    );
    expect(sorted(staffRolesOf({ write: false, minimum: "admin", staffObserverReads: true }))).toBe(
      "bevox_admin,bevox_observer,bevox_support",
    );
    // The mark opens a read only: a write stays with the two roles that write.
    expect(sorted(staffRolesOf({ write: true, minimum: "admin", staffObserverReads: true }))).toBe(
      "bevox_admin,bevox_support",
    );
  });

  it("refuses the observer on every write", async () => {
    app = await buildStaffApp();
    for (const r of STAFF_ROUTES.filter((x) => x.write)) {
      const res = await staffCall(r, { staffRole: "bevox_observer", body: staffBodyOf(r) });
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(403);
    }
    expect(svc.getOrganizationStatus).not.toHaveBeenCalled();
  });

  it("answers 404 for an organization that does not exist or is deleted, on every route", async () => {
    app = await buildStaffApp();
    for (const status of [null, "deleted"]) {
      svc.getOrganizationStatus.mockResolvedValue(status);
      for (const r of STAFF_ROUTES) {
        const res = await staffCall(r, { body: r.write ? staffBodyOf(r, "R") : undefined });
        expect(res.statusCode, `${status} ${r.method} ${r.path}`).toBe(404);
        expect(errorCode(res.body)).toBe("NOT_FOUND");
      }
    }
    expect(svc.getItem).not.toHaveBeenCalled();
  });

  it("reads a disabled organization and refuses a write to it", async () => {
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    svc.listCategories.mockResolvedValue(["Hours"]);
    app = await buildStaffApp();
    const read = await staffCall(routeOf("GET", "/categories"), { staffRole: "bevox_observer" });
    expect(read.statusCode, read.body).toBe(200);
    const write = await staffCall(routeOf("POST", "/items"), {
      body: { question: "What are your opening hours?", reason: "Example reason" },
    });
    expect(write.statusCode).toBe(403);
    expect(errorCode(write.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.createItem).not.toHaveBeenCalled();
  });

  it("refuses a write without a reason, or with a blank one, before the service", async () => {
    app = await buildStaffApp();
    for (const body of [
      { question: "What are your opening hours?" },
      { question: "What are your opening hours?", reason: "   " },
      { question: "What are your opening hours?", reason: 3 },
    ]) {
      const res = await staffCall(routeOf("POST", "/items"), { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const noBody = await staffCall(routeOf("POST", "/items/:item_id/publish"));
    expect(noBody.statusCode).toBe(400);
    expect(svc.createItem).not.toHaveBeenCalled();
    expect(svc.transitionItem).not.toHaveBeenCalled();
  });

  it("takes the reason out of the body: the route sees only its own fields", async () => {
    app = await buildStaffApp();
    await staffCall(routeOf("POST", "/items/:item_id/publish"), {
      staffRole: "bevox_support",
      body: { base_revision: 4, reason: "  Example reason  " },
    });
    const [org, itemId, action, baseRevision, caller] = svc.transitionItem.mock.calls[0]!;
    expect([org, itemId, action, baseRevision]).toEqual([ORG, ITEM, "publish", 4]);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBe("Example reason");
    expect(caller.atLeast("admin")).toBe(true);

    await staffCall(routeOf("POST", "/items"), {
      body: { question: "What are your opening hours?", reason: "Example reason" },
    });
    expect(svc.createItem.mock.calls[0]![1]).toEqual({ question: "What are your opening hours?" });
  });

  it("the resync of the whole organization: admin and support, with a reason, and no other field", async () => {
    svc.resyncAll.mockResolvedValue({ requested: 3, reconciled: true });
    app = await buildStaffApp();
    const route = routeOf("POST", "/resync-all");

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const res = await staffCall(route, { staffRole, body: { reason: "  Example reason  " } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ requested: 3, reconciled: true });
    }
    expect(svc.resyncAll).toHaveBeenCalledTimes(2);
    const [org, caller] = svc.resyncAll.mock.calls[1]!;
    expect(org).toBe(ORG);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBe("Example reason");

    svc.resyncAll.mockClear();
    const observer = await staffCall(route, {
      staffRole: "bevox_observer",
      body: { reason: "Example reason" },
    });
    expect(observer.statusCode).toBe(403);
    for (const body of [undefined, {}, { reason: " " }, { reason: "Example reason", keep: [] }]) {
      const res = await staffCall(route, { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    const disabled = await staffCall(route, { body: { reason: "Example reason" } });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.resyncAll).not.toHaveBeenCalled();
  });

  it("a resync of one item passes the reason to the service, and nothing else", async () => {
    app = await buildStaffApp();
    await staffCall(routeOf("POST", "/items/:item_id/resync"), {
      staffRole: "bevox_support",
      body: { reason: "Example reason" },
    });
    const [org, itemId, caller] = svc.resyncItem.mock.calls[0]!;
    expect([org, itemId]).toEqual([ORG, ITEM]);
    expect(caller.reason).toBe("Example reason");
    const withRevision = await staffCall(routeOf("POST", "/items/:item_id/resync"), {
      body: { reason: "Example reason", base_revision: 3 },
    });
    expect(withRevision.statusCode).toBe(400);
    expect(svc.resyncItem).toHaveBeenCalledTimes(1);
  });

  it("needs no Idempotency-Key", async () => {
    app = await buildStaffApp();
    const res = await staffCall(routeOf("POST", "/items/bulk"), {
      body: { ...bodyOf(routeOf("POST", "/items/bulk")), reason: "Example reason" },
    });
    // The bulk action ran (and its replacement refused): no 400 for a missing key.
    expect(res.statusCode).toBe(404);
    expect(svc.bulkTransition).toHaveBeenCalledTimes(1);
  });
});

describe("the staff mount, the requests that call a model", () => {
  const suggest = () => routeOf("POST", "/ai/suggest-answer");
  const validate = () => routeOf("POST", "/items/:item_id/validate");
  const read = () => routeOf("GET", "/ai/requests/:request_id");

  it("admin and support ask without a reason, and get 202 with the request", async () => {
    svc.requestSuggestion.mockResolvedValue(REQUEST_ROW);
    svc.requestValidation.mockResolvedValue({ ...REQUEST_ROW, kind: "validate", item_id: ITEM });
    app = await buildStaffApp();

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const suggested = await staffCall(suggest(), {
        staffRole,
        body: { question: "Do you deliver?", category: "Delivery" },
      });
      expect(suggested.statusCode, suggested.body).toBe(202);
      expect(suggested.json()).toMatchObject({ id: REQUEST, state: "queued" });

      // A validation needs no body at all.
      const validated = await staffCall(validate(), { staffRole });
      expect(validated.statusCode, validated.body).toBe(202);
    }

    const [org, input, caller] = svc.requestSuggestion.mock.calls[1]!;
    expect(org).toBe(ORG);
    expect(input).toEqual({ question: "Do you deliver?", category: "Delivery" });
    // The staff account from the token is who asked; there is no reason to record.
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBeNull();
    expect(caller.atLeast("admin")).toBe(true);
    const [validatedOrg, itemId, validateCaller] = svc.requestValidation.mock.calls[1]!;
    expect([validatedOrg, itemId]).toEqual([ORG, ITEM]);
    expect(validateCaller.reason).toBeNull();
  });

  it("refuses a reason on these two as any unknown field", async () => {
    app = await buildStaffApp();
    const suggested = await staffCall(suggest(), {
      body: { question: "Do you deliver?", reason: "Example reason" },
    });
    expect(suggested.statusCode).toBe(400);
    expect(errorCode(suggested.body)).toBe("INVALID_INPUT");
    const validated = await staffCall(validate(), { body: { reason: "Example reason" } });
    expect(validated.statusCode).toBe(400);
    expect(errorCode(validated.body)).toBe("INVALID_INPUT");
    expect(svc.requestSuggestion).not.toHaveBeenCalled();
    expect(svc.requestValidation).not.toHaveBeenCalled();
  });

  it("refuses the observer, and a disabled organization, as on every write", async () => {
    app = await buildStaffApp();
    for (const r of [suggest(), validate()]) {
      const res = await staffCall(r, { staffRole: "bevox_observer", body: staffBodyOf(r) });
      expect(res.statusCode, r.path).toBe(403);
      expect(errorCode(res.body)).toBe("FORBIDDEN");
    }
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    for (const r of [suggest(), validate()]) {
      const res = await staffCall(r, { body: staffBodyOf(r) });
      expect(res.statusCode, r.path).toBe(403);
      expect(errorCode(res.body)).toBe("ORGANIZATION_DISABLED");
    }
    expect(svc.requestSuggestion).not.toHaveBeenCalled();
    expect(svc.requestValidation).not.toHaveBeenCalled();
  });

  it("the three staff roles read a request, of a disabled organization too", async () => {
    svc.getAiRequest.mockResolvedValue(REQUEST_ROW);
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
      const res = await staffCall(read(), { staffRole });
      expect(res.statusCode, `${staffRole}: ${res.body}`).toBe(200);
      expect(res.json()).toMatchObject({ id: REQUEST, kind: "suggest_answer" });
    }
    expect(svc.getAiRequest.mock.calls[0]!.slice(0, 2)).toEqual([ORG, REQUEST]);
  });

  it("every other write still needs its reason", async () => {
    app = await buildStaffApp();
    for (const r of STAFF_ROUTES.filter((x) => x.write && x.staffReason !== false)) {
      const res = await staffCall(r, { body: { ...bodyOf(r) } });
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(400);
    }
    expect(svc.createItem).not.toHaveBeenCalled();
    expect(svc.resyncAll).not.toHaveBeenCalled();
  });

  it("passes a limit on as 429 with Retry-After", async () => {
    svc.requestValidation.mockRejectedValueOnce(errors.rateLimited(3.2, "faq-ai-validate"));
    app = await buildStaffApp();
    const res = await staffCall(validate(), { body: {} });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("4");
    expect(errorCode(res.body)).toBe("RATE_LIMITED");
  });
});

describe("the staff mount, the test questions of the evaluation", () => {
  const list = () => routeOf("GET", "/evaluation/questions");
  const create = () => routeOf("POST", "/evaluation/questions");
  const patch = () => routeOf("PATCH", "/evaluation/questions/:question_id");
  const generate = () => routeOf("POST", "/evaluation/questions/generate");

  it("the three staff roles read the questions, of a disabled organization too", async () => {
    svc.listEvaluationQuestions.mockResolvedValue({ rows: [QUESTION_ROW], total: 1 });
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
      const res = await staffCall(list(), { staffRole });
      expect(res.statusCode, `${staffRole}: ${res.body}`).toBe(200);
      expect(res.json()).toMatchObject({ data: [{ id: QUESTION }] });
    }
  });

  it("admin and support write with a reason, taken out of the body and passed to the service", async () => {
    svc.createEvaluationQuestion.mockResolvedValue(QUESTION_ROW);
    svc.updateEvaluationQuestion.mockResolvedValue({ ...QUESTION_ROW, active: false });
    svc.requestQuestionGeneration.mockResolvedValue({
      ...REQUEST_ROW,
      kind: "generate_questions",
    });
    app = await buildStaffApp();

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const created = await staffCall(create(), {
        staffRole,
        body: {
          text: "Are you open on Sundays?",
          expectation: "handoff",
          reason: "  Example reason  ",
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const patched = await staffCall(patch(), {
        staffRole,
        body: { active: false, reason: "Example reason" },
      });
      expect(patched.statusCode, patched.body).toBe(200);
      // A generation's body is the reason and nothing else.
      const generated = await staffCall(generate(), {
        staffRole,
        body: { reason: "Example reason" },
      });
      expect(generated.statusCode, generated.body).toBe(202);
      expect(generated.json()).toMatchObject({ id: REQUEST, kind: "generate_questions" });
    }

    const [org, input, caller] = svc.createEvaluationQuestion.mock.calls[1]!;
    expect(org).toBe(ORG);
    // The route sees only its own fields.
    expect(input).toEqual({ text: "Are you open on Sundays?", expectation: "handoff" });
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBe("Example reason");
    expect(svc.updateEvaluationQuestion.mock.calls[0]!.slice(0, 3)).toEqual([
      ORG,
      QUESTION,
      { active: false },
    ]);
    const [generatedOrg, generateCaller] = svc.requestQuestionGeneration.mock.calls[1]!;
    expect(generatedOrg).toBe(ORG);
    expect(generateCaller.author).toEqual({
      kind: "staff",
      staffId: STAFF_ID,
      role: "bevox_support",
    });
    expect(generateCaller.reason).toBe("Example reason");
  });

  it("refuses each of the three writes without a reason, the generation included", async () => {
    app = await buildStaffApp();
    for (const r of [create(), patch(), generate()]) {
      const res = await staffCall(r, { body: { ...bodyOf(r) } });
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(400);
      expect(errorCode(res.body)).toBe("INVALID_INPUT");
    }
    // No body at all is no reason either.
    expect((await staffCall(generate())).statusCode).toBe(400);
    // A generation takes the reason, and no other field.
    const extra = await staffCall(generate(), { body: { reason: "Example reason", want: 5 } });
    expect(extra.statusCode).toBe(400);
    expect(svc.createEvaluationQuestion).not.toHaveBeenCalled();
    expect(svc.updateEvaluationQuestion).not.toHaveBeenCalled();
    expect(svc.requestQuestionGeneration).not.toHaveBeenCalled();
  });

  it("refuses the observer, and a disabled organization, on the three writes", async () => {
    app = await buildStaffApp();
    for (const r of [create(), patch(), generate()]) {
      const res = await staffCall(r, { staffRole: "bevox_observer", body: staffBodyOf(r) });
      expect(res.statusCode, r.path).toBe(403);
      expect(errorCode(res.body)).toBe("FORBIDDEN");
    }
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    for (const r of [create(), patch(), generate()]) {
      const res = await staffCall(r, { body: staffBodyOf(r) });
      expect(res.statusCode, r.path).toBe(403);
      expect(errorCode(res.body)).toBe("ORGANIZATION_DISABLED");
    }
    expect(svc.createEvaluationQuestion).not.toHaveBeenCalled();
    expect(svc.requestQuestionGeneration).not.toHaveBeenCalled();
  });
});

describe("the staff mount, the rounds of the evaluation", () => {
  const ask = () => routeOf("POST", "/evaluation/runs");
  const list = () => routeOf("GET", "/evaluation/runs");
  const read = () => routeOf("GET", "/evaluation/runs/:run_id");

  it("admin and support ask for a round without a reason, and get 202 with the round", async () => {
    svc.requestEvaluationRun.mockResolvedValue(RUN_ROW);
    app = await buildStaffApp();

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      // With an empty body, and with none at all.
      const withBody = await staffCall(ask(), { staffRole, body: {} });
      expect(withBody.statusCode, withBody.body).toBe(202);
      const without = await staffCall(ask(), { staffRole });
      expect(without.statusCode, without.body).toBe(202);
      expect(without.json()).toMatchObject({
        id: RUN,
        state: "queued",
        requested_by: { type: "staff", id: STAFF_ID },
      });
    }

    const [org, caller] = svc.requestEvaluationRun.mock.calls[3]!;
    expect(org).toBe(ORG);
    // The staff account from the token is who asked; there is no reason to record.
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBeNull();
    expect(caller.atLeast("admin")).toBe(true);
  });

  it("refuses a reason as any unknown field", async () => {
    app = await buildStaffApp();
    const res = await staffCall(ask(), { body: { reason: "Example reason" } });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res.body)).toBe("INVALID_INPUT");
    expect(svc.requestEvaluationRun).not.toHaveBeenCalled();
  });

  it("refuses the observer, and a disabled organization, as on every write", async () => {
    app = await buildStaffApp();
    const observer = await staffCall(ask(), { staffRole: "bevox_observer", body: {} });
    expect(observer.statusCode).toBe(403);
    expect(errorCode(observer.body)).toBe("FORBIDDEN");
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    const disabled = await staffCall(ask(), { body: {} });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.requestEvaluationRun).not.toHaveBeenCalled();
  });

  it("the three staff roles read the rounds, of a disabled organization too", async () => {
    svc.listEvaluationRuns.mockResolvedValue({ rows: [RUN_ROW], total: 1 });
    svc.getEvaluationRun.mockResolvedValue({ run: RUN_ROW, results: [] });
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
      const listed = await staffCall(list(), { staffRole });
      expect(listed.statusCode, `${staffRole}: ${listed.body}`).toBe(200);
      expect(listed.json()).toMatchObject({ data: [{ id: RUN }] });
      const one = await staffCall(read(), { staffRole });
      expect(one.statusCode, `${staffRole}: ${one.body}`).toBe(200);
      expect(one.json()).toMatchObject({ run: { id: RUN }, results: [] });
    }
    expect(svc.getEvaluationRun.mock.calls[0]!.slice(0, 2)).toEqual([ORG, RUN]);
  });

  it("passes a limit on as 429 with Retry-After", async () => {
    svc.requestEvaluationRun.mockRejectedValueOnce(errors.rateLimited(120, "faq-ai-evaluation"));
    app = await buildStaffApp();
    const res = await staffCall(ask(), { body: {} });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("120");
    expect(errorCode(res.body)).toBe("RATE_LIMITED");
  });
});

describe("the auditor, on both mounts", () => {
  const ask = () => routeOf("POST", "/audit/runs");
  const runs = () => routeOf("GET", "/audit/runs");
  const findings = () => routeOf("GET", "/audit/findings");
  const ignore = () => routeOf("POST", "/audit/findings/:finding_id/ignore");

  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("the organization: asking for a report is a write of an admin, behind the idempotency guard, and answers 202", async () => {
    svc.requestAuditRun.mockResolvedValue(AUDIT_RUN_ROW);
    app = await buildOrganizationApp();

    // No body at all: a report takes no field.
    const asked = await app.inject({ method: "POST", url: `${ORG_PREFIX}/audit/runs` });

    expect(asked.statusCode, asked.body).toBe(202);
    expect(asked.json()).toMatchObject({
      id: AUDIT_RUN,
      state: "queued",
      deadline_at: DEADLINE_ISO,
      published_count: 3,
      in_review_count: 1,
      findings_new: null,
    });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    const [org, caller] = svc.requestAuditRun.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();
  });

  it("the organization: the two reads are reads of an operator, and ignoring a write of an admin", async () => {
    svc.listAuditRuns.mockResolvedValue({ rows: [AUDIT_RUN_ROW], total: 1 });
    svc.listAuditFindings.mockResolvedValue({ rows: [FINDING_VIEW], total: 1 });
    svc.ignoreAuditFinding.mockResolvedValue(FINDING_VIEW);
    app = await buildOrganizationApp();

    calls = [];
    const listed = await app.inject({ method: "GET", url: `${ORG_PREFIX}/audit/runs?per_page=5` });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toMatchObject({
      data: [{ id: AUDIT_RUN }],
      pagination: { page: 1, per_page: 5, total: 1, total_pages: 1 },
    });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);

    calls = [];
    const found = await app.inject({
      method: "GET",
      url: `${ORG_PREFIX}/audit/findings?state=ignored&item_id=${ITEM}`,
    });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json()).toMatchObject({
      data: [{ id: FINDING, state: "ignored", items: [{ item_id: ITEM, status: "published" }] }],
    });
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
    expect(svc.listAuditFindings.mock.calls[0]!.slice(0, 2)).toEqual([
      ORG,
      { state: "ignored", item_id: ITEM },
    ]);

    calls = [];
    const ignored = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/audit/findings/${FINDING}/ignore`,
    });
    expect(ignored.statusCode, ignored.body).toBe(200);
    expect(ignored.json()).toMatchObject({
      id: FINDING,
      state: "ignored",
      state_changed_by: { type: "staff", id: STAFF_ID },
    });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    expect(svc.ignoreAuditFinding.mock.calls[0]!.slice(0, 2)).toEqual([ORG, FINDING]);
  });

  it("the organization: a refusal of a report passes on as it is", async () => {
    app = await buildOrganizationApp();
    for (const [refusal, status, reason] of [
      [errors.faqAuditRunning(), 409, "audit_running"],
      [errors.faqAuditNothingToCompare(), 409, "nothing_to_compare"],
      [errors.faqAuditTooManyItems(2000), 409, "too_many_items"],
    ] as const) {
      svc.requestAuditRun.mockRejectedValueOnce(refusal);
      const res = await app.inject({ method: "POST", url: `${ORG_PREFIX}/audit/runs` });
      expect(res.statusCode, reason).toBe(status);
      const error = (res.json() as { error: { code: string; details: Record<string, unknown> } })
        .error;
      expect(error.code).toBe("FAQ_INVALID_STATE");
      expect(error.details).toMatchObject({ action: "audit", reason });
    }
    svc.requestAuditRun.mockRejectedValueOnce(errors.rateLimited(3600, "faq-ai-audit"));
    const limited = await app.inject({ method: "POST", url: `${ORG_PREFIX}/audit/runs` });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("3600");

    svc.ignoreAuditFinding.mockRejectedValueOnce(errors.faqAuditFindingNotOpen("outdated"));
    const closed = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/audit/findings/${FINDING}/ignore`,
    });
    expect(closed.statusCode).toBe(409);
    expect(
      (closed.json() as { error: { details: Record<string, unknown> } }).error.details,
    ).toEqual({ action: "ignore", reason: "finding_not_open", state: "outdated" });
  });

  it("the staff: admin and support ask for a report without a reason, and a reason is refused", async () => {
    svc.requestAuditRun.mockResolvedValue(AUDIT_RUN_ROW);
    app = await buildStaffApp();

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const withBody = await staffCall(ask(), { staffRole, body: {} });
      expect(withBody.statusCode, withBody.body).toBe(202);
      const without = await staffCall(ask(), { staffRole });
      expect(without.statusCode, without.body).toBe(202);
      expect(without.json()).toMatchObject({
        id: AUDIT_RUN,
        requested_by: { type: "staff", id: STAFF_ID },
      });
    }
    const [org, caller] = svc.requestAuditRun.mock.calls[3]!;
    expect(org).toBe(ORG);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBeNull();

    svc.requestAuditRun.mockClear();
    const refused = await staffCall(ask(), { body: { reason: "Example reason" } });
    expect(refused.statusCode).toBe(400);
    expect(errorCode(refused.body)).toBe("INVALID_INPUT");
    expect(svc.requestAuditRun).not.toHaveBeenCalled();
  });

  it("the staff: ignoring takes the reason, hands it to the service, and is refused without it", async () => {
    svc.ignoreAuditFinding.mockResolvedValue(FINDING_VIEW);
    app = await buildStaffApp();

    const res = await staffCall(ignore(), { staffRole: "bevox_support", body: { reason: "Why" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: FINDING, state: "ignored" });
    const [org, findingId, caller] = svc.ignoreAuditFinding.mock.calls[0]!;
    expect([org, findingId]).toEqual([ORG, FINDING]);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBe("Why");

    svc.ignoreAuditFinding.mockClear();
    for (const body of [undefined, {}, { reason: "   " }]) {
      const refused = await staffCall(ignore(), { body });
      expect(refused.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(svc.ignoreAuditFinding).not.toHaveBeenCalled();
  });

  it("the staff: the observer reads the reports and the findings, of a disabled organization too, and is refused the two writes", async () => {
    svc.listAuditRuns.mockResolvedValue({ rows: [AUDIT_RUN_ROW], total: 1 });
    svc.listAuditFindings.mockResolvedValue({ rows: [FINDING_VIEW], total: 1 });
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
      const listed = await staffCall(runs(), { staffRole });
      expect(listed.statusCode, `${staffRole}: ${listed.body}`).toBe(200);
      expect(listed.json()).toMatchObject({ data: [{ id: AUDIT_RUN }] });
      const found = await staffCall(findings(), { staffRole });
      expect(found.statusCode, `${staffRole}: ${found.body}`).toBe(200);
      expect(found.json()).toMatchObject({ data: [{ id: FINDING }] });
    }

    svc.getOrganizationStatus.mockResolvedValue("active");
    for (const [route, body] of [
      [ask(), {}],
      [ignore(), { reason: "Example reason" }],
    ] as const) {
      const observer = await staffCall(route, { staffRole: "bevox_observer", body });
      expect(observer.statusCode, route.path).toBe(403);
      expect(errorCode(observer.body)).toBe("FORBIDDEN");
    }
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    const disabled = await staffCall(ask(), { body: {} });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.requestAuditRun).not.toHaveBeenCalled();
    expect(svc.ignoreAuditFinding).not.toHaveBeenCalled();
  });
});

describe("the conversation with the auditor, on both mounts", () => {
  const sendRoute = () => routeOf("POST", "/audit/messages");
  const readRoute = () => routeOf("GET", "/audit/messages");
  const BODY = { text: "What do we have about cancelling?", item_ids: [ITEM] };

  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("the organization: sending is a write of an admin, behind the idempotency guard, and answers 202 with the message", async () => {
    svc.requestAuditMessage.mockResolvedValue(MESSAGE_VIEW);
    app = await buildOrganizationApp();

    const sent = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/audit/messages`,
      payload: BODY,
    });

    expect(sent.statusCode, sent.body).toBe(202);
    expect(sent.json()).toEqual({
      id: MESSAGE,
      role: "user",
      text: "What do we have about cancelling?",
      created_at: ISO,
      request_id: REQUEST,
      state: "queued",
      error_code: null,
      deadline_at: DEADLINE_ISO,
      author: { type: "staff", id: STAFF_ID },
      items: [],
      finding: null,
    });
    expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    const [org, input, caller] = svc.requestAuditMessage.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(input).toEqual(BODY);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();
  });

  it("the organization: reading the conversation is a read of an admin too, with no idempotency guard", async () => {
    svc.listAuditMessages.mockResolvedValue({ rows: [MESSAGE_VIEW], total: 1 });
    app = await buildOrganizationApp();

    const read = await app.inject({
      method: "GET",
      url: `${ORG_PREFIX}/audit/messages?per_page=5`,
    });

    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      data: [{ id: MESSAGE, state: "queued" }],
      pagination: { page: 1, per_page: 5, total: 1, total_pages: 1 },
    });
    // The role guard is built with `admin`: an operator is stopped there.
    expect(calls).toEqual(["actor", "scope", "role:admin"]);
    expect(svc.listAuditMessages.mock.calls[0]!.slice(0, 3)).toEqual([ORG, 1, 5]);
  });

  it("the organization: a refusal of a message passes on as it is", async () => {
    app = await buildOrganizationApp();
    const send = () =>
      app!.inject({ method: "POST", url: `${ORG_PREFIX}/audit/messages`, payload: BODY });

    svc.requestAuditMessage.mockRejectedValueOnce(errors.rateLimited(3600, "faq-ai-audit-chat"));
    const limited = await send();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("3600");
    expect(
      (limited.json() as { error: { details: Record<string, unknown> } }).error.details,
    ).toMatchObject({ scope: "faq-ai-audit-chat", retry_after_seconds: 3600 });

    svc.requestAuditMessage.mockRejectedValueOnce(errors.faqAiDisabled());
    expect((await send()).statusCode).toBe(503);

    svc.requestAuditMessage.mockRejectedValueOnce(
      errors.upstreamUnavailable(undefined, {
        dependency: "knowledge_requests_queue",
        request_id: REQUEST,
      }),
    );
    const down = await send();
    expect(down.statusCode).toBe(502);
    expect(errorCode(down.body)).toBe("UPSTREAM_UNAVAILABLE");

    svc.requestAuditMessage.mockRejectedValueOnce(errors.notFound("FAQ item", ITEM));
    const missing = await send();
    expect(missing.statusCode).toBe(404);

    // A body that does not fit is refused before the service.
    svc.requestAuditMessage.mockClear();
    const bad = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/audit/messages`,
      payload: { text: "   " },
    });
    expect(bad.statusCode).toBe(400);
    expect(errorCode(bad.body)).toBe("INVALID_INPUT");
    expect(svc.requestAuditMessage).not.toHaveBeenCalled();
  });

  it("the staff: admin and support send with no reason, and a reason is refused as any unknown field", async () => {
    svc.requestAuditMessage.mockResolvedValue(MESSAGE_VIEW);
    app = await buildStaffApp();

    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const sent = await staffCall(sendRoute(), { staffRole, body: BODY });
      expect(sent.statusCode, sent.body).toBe(202);
      expect(sent.json()).toMatchObject({
        id: MESSAGE,
        state: "queued",
        author: { type: "staff", id: STAFF_ID },
      });
    }
    const [org, input, caller] = svc.requestAuditMessage.mock.calls[1]!;
    expect(org).toBe(ORG);
    // The body is the route's own: nothing was taken out of it.
    expect(input).toEqual(BODY);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBeNull();

    svc.requestAuditMessage.mockClear();
    for (const body of [{ ...BODY, reason: "Example reason" }, { reason: "Example reason" }, {}]) {
      const refused = await staffCall(sendRoute(), { body });
      expect(refused.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorCode(refused.body)).toBe("INVALID_INPUT");
    }
    expect(svc.requestAuditMessage).not.toHaveBeenCalled();
  });

  it("the staff: admin and support read the conversation, of a disabled organization too; the observer is refused both routes", async () => {
    svc.listAuditMessages.mockResolvedValue({ rows: [MESSAGE_VIEW], total: 1 });
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const read = await staffCall(readRoute(), { staffRole });
      expect(read.statusCode, `${staffRole}: ${read.body}`).toBe(200);
      expect(read.json()).toMatchObject({ data: [{ id: MESSAGE }] });
    }
    expect(svc.listAuditMessages).toHaveBeenCalledTimes(2);

    // What an organization keeps from whoever only reads its FAQ, the staff
    // role that only reads does not read either.
    svc.getOrganizationStatus.mockResolvedValue("active");
    svc.getOrganizationStatus.mockClear();
    for (const [route, body] of [
      [readRoute(), undefined],
      [sendRoute(), BODY],
    ] as const) {
      const observer = await staffCall(route, { staffRole: "bevox_observer", body });
      expect(observer.statusCode, `${route.method} ${route.path}`).toBe(403);
      expect(errorCode(observer.body)).toBe("FORBIDDEN");
    }
    // Refused by its role, before the organization is even looked at.
    expect(svc.getOrganizationStatus).not.toHaveBeenCalled();
    expect(svc.listAuditMessages).toHaveBeenCalledTimes(2);

    svc.getOrganizationStatus.mockResolvedValue("disabled");
    const disabled = await staffCall(sendRoute(), { body: BODY });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.requestAuditMessage).not.toHaveBeenCalled();
  });
});

describe("the fix of a finding, on both mounts", () => {
  const actions = [
    ["apply", svc.applyAuditFinding],
    ["merge", svc.mergeAuditFinding],
  ] as const;
  const actionRoute = (action: string) => routeOf("POST", `/audit/findings/:finding_id/${action}`);

  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("the organization: each is a write of an admin, behind the idempotency guard, with or without a body, and answers the finding and the item", async () => {
    app = await buildOrganizationApp();
    for (const [action, service] of actions) {
      service.mockResolvedValue(FIX_DONE);
      for (const payload of [undefined, {}]) {
        calls = [];
        const res = await app.inject({
          method: "POST",
          url: `${ORG_PREFIX}/audit/findings/${FINDING}/${action}`,
          ...(payload === undefined ? {} : { payload }),
        });
        expect(res.statusCode, `${action}: ${res.body}`).toBe(200);
        expect(Object.keys(res.json() as object)).toEqual(["finding", "item"]);
        expect(res.json()).toMatchObject({
          finding: { id: FINDING, state: "applied", applied_version_id: CHANGE },
          item: {
            id: ITEM,
            status: "published",
            has_pending_change: true,
            pending_state: "in_review",
            pending: { id: CHANGE, audit_finding_id: FINDING, merge_archive: [] },
          },
        });
        expect(calls, action).toEqual(["actor", "scope", "role:admin", "idempotency"]);
      }
      expect(service).toHaveBeenCalledTimes(2);
      const [org, findingId, caller] = service.mock.calls[0]!;
      expect([org, findingId]).toEqual([ORG, FINDING]);
      expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
      expect(caller.reason).toBeNull();
    }
  });

  it("the organization: a body with a field, and a finding id that is no UUID, are 400 before the service", async () => {
    app = await buildOrganizationApp();
    for (const [action, service] of actions) {
      for (const payload of [{ base_revision: 1 }, { reason: "Example reason" }]) {
        const res = await app.inject({
          method: "POST",
          url: `${ORG_PREFIX}/audit/findings/${FINDING}/${action}`,
          payload,
        });
        expect(res.statusCode, `${action} ${JSON.stringify(payload)}`).toBe(400);
        expect(errorCode(res.body)).toBe("INVALID_INPUT");
      }
      const notAnId = await app.inject({
        method: "POST",
        url: `${ORG_PREFIX}/audit/findings/abc/${action}`,
      });
      expect(notAnId.statusCode, action).toBe(400);
      expect(service).not.toHaveBeenCalled();
    }
  });

  it("the organization: each refusal passes on as it is, 409 with the action, the reason and ids", async () => {
    app = await buildOrganizationApp();
    for (const [action, service] of actions) {
      for (const [refusal, details] of [
        [
          errors.faqAuditFindingNotOpen("applied", action),
          { action, reason: "finding_not_open", state: "applied" },
        ],
        [errors.faqAuditFixUnavailable(action), { action, reason: "fix_unavailable" }],
        [
          errors.faqAuditPendingChange(action, ITEM),
          { action, reason: "pending_change", item_id: ITEM },
        ],
      ] as const) {
        service.mockRejectedValueOnce(refusal);
        const res = await app.inject({
          method: "POST",
          url: `${ORG_PREFIX}/audit/findings/${FINDING}/${action}`,
        });
        expect(res.statusCode, `${action} ${details.reason}`).toBe(409);
        const error = (res.json() as { error: { code: string; details: Record<string, unknown> } })
          .error;
        expect(error.code).toBe("FAQ_INVALID_STATE");
        expect(error.details).toEqual(details);
      }
      // A finding of another organization, and one that does not exist: the service's 404.
      service.mockRejectedValueOnce(errors.notFound("FAQ audit finding", FINDING));
      const missing = await app.inject({
        method: "POST",
        url: `${ORG_PREFIX}/audit/findings/${FINDING}/${action}`,
      });
      expect(missing.statusCode, action).toBe(404);
    }
  });

  it("the staff: admin and support act with the reason, which goes to the caller and not to the route", async () => {
    app = await buildStaffApp();
    for (const [action, service] of actions) {
      service.mockResolvedValue(FIX_DONE);
      for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
        const res = await staffCall(actionRoute(action), {
          staffRole,
          body: { reason: "  Example reason  " },
        });
        expect(res.statusCode, `${action} ${staffRole}: ${res.body}`).toBe(200);
        expect(res.json()).toMatchObject({
          finding: { id: FINDING, state: "applied" },
          item: { id: ITEM, pending: { id: CHANGE } },
        });
      }
      const [org, findingId, caller] = service.mock.calls[1]!;
      expect([org, findingId]).toEqual([ORG, FINDING]);
      expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
      expect(caller.reason).toBe("Example reason");
    }
  });

  it("the staff: refused without a reason, with a blank one, with a field of its own, for the observer and in a disabled organization", async () => {
    app = await buildStaffApp();
    for (const [action, service] of actions) {
      for (const body of [undefined, {}, { reason: "   " }]) {
        const res = await staffCall(actionRoute(action), { body });
        expect(res.statusCode, `${action} ${JSON.stringify(body)}`).toBe(400);
      }
      const extra = await staffCall(actionRoute(action), {
        body: { reason: "Example reason", base_revision: 1 },
      });
      expect(extra.statusCode, action).toBe(400);

      const observer = await staffCall(actionRoute(action), {
        staffRole: "bevox_observer",
        body: { reason: "Example reason" },
      });
      expect(observer.statusCode, action).toBe(403);
      expect(errorCode(observer.body)).toBe("FORBIDDEN");

      svc.getOrganizationStatus.mockResolvedValue("disabled");
      const disabled = await staffCall(actionRoute(action), { body: { reason: "Example reason" } });
      expect(disabled.statusCode, action).toBe(403);
      expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
      svc.getOrganizationStatus.mockResolvedValue("active");
      expect(service).not.toHaveBeenCalled();
    }
  });
});

describe("the confirmation to publish, on both mounts", () => {
  /** In the text of a question, as a careless refusal could carry it. */
  const MARKER = "MARKER-refusal-2e91";
  const refusal = () =>
    errors.faqEvaluationConfirmationRequired({
      state: "worse",
      run_id: RUN,
      worsened_count: 2,
      question_ids: [QUESTION],
    });
  const publishRoute = () => routeOf("POST", "/items/:item_id/publish");
  const bulkRoute = () => routeOf("POST", "/items/bulk");

  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
  });

  it("the organization's publish takes confirm_evaluation next to the revision, and hands it to the service", async () => {
    app = await buildOrganizationApp();
    for (const [body, confirmEvaluation] of [
      [{ base_revision: 4 }, false],
      [{ base_revision: 4, confirm_evaluation: false }, false],
      [{ base_revision: 4, confirm_evaluation: true }, true],
    ] as const) {
      svc.transitionItem.mockClear();
      await app.inject({
        method: "POST",
        url: `${ORG_PREFIX}/items/${ITEM}/publish`,
        payload: body,
      });
      const [org, itemId, action, baseRevision, , options] = svc.transitionItem.mock.calls[0]!;
      expect([org, itemId, action, baseRevision]).toEqual([ORG, ITEM, "publish", 4]);
      expect(options, JSON.stringify(body)).toEqual({ confirmEvaluation });
    }
  });

  it("the staff's publish takes it with the reason: the reason goes to the caller, the confirmation to the service", async () => {
    app = await buildStaffApp();
    await staffCall(publishRoute(), {
      staffRole: "bevox_support",
      body: { base_revision: 4, confirm_evaluation: true, reason: "Asked by the owner" },
    });
    const [, , action, baseRevision, caller, options] = svc.transitionItem.mock.calls[0]!;
    expect([action, baseRevision]).toEqual(["publish", 4]);
    expect(caller.reason).toBe("Asked by the owner");
    expect(options).toEqual({ confirmEvaluation: true });

    // The reason is still required.
    const noReason = await staffCall(publishRoute(), {
      body: { base_revision: 4, confirm_evaluation: true },
    });
    expect(noReason.statusCode).toBe(400);
    expect(svc.transitionItem).toHaveBeenCalledTimes(1);
  });

  it("the refusal is 409 with ids and counts, on both mounts", async () => {
    for (const side of ["organization", "staff"] as const) {
      app = side === "organization" ? await buildOrganizationApp() : await buildStaffApp();
      svc.transitionItem.mockRejectedValue(refusal());
      const res =
        side === "organization"
          ? await app.inject({
              method: "POST",
              url: `${ORG_PREFIX}/items/${ITEM}/publish`,
              payload: { base_revision: 4 },
            })
          : await staffCall(publishRoute(), { body: { base_revision: 4, reason: "Why" } });
      expect(res.statusCode, side).toBe(409);
      const { error } = res.json() as {
        error: { code: string; message: string; details: Record<string, unknown> };
      };
      expect(error.code, side).toBe("FAQ_EVALUATION_CONFIRMATION_REQUIRED");
      expect(error.details, side).toEqual({
        state: "worse",
        run_id: RUN,
        worsened_count: 2,
        question_ids: [QUESTION],
      });
      expect(res.body, side).not.toContain(MARKER);
      await app.close();
      app = null;
    }
  });

  it("the other transitions refuse confirm_evaluation as any unknown field, on both mounts", async () => {
    const others = ["submit", "return-to-draft", "discard-change", "archive", "unarchive"];
    app = await buildOrganizationApp();
    for (const segment of others) {
      const res = await app.inject({
        method: "POST",
        url: `${ORG_PREFIX}/items/${ITEM}/${segment}`,
        payload: { base_revision: 4, confirm_evaluation: true },
      });
      expect(res.statusCode, segment).toBe(400);
      expect(errorCode(res.body), segment).toBe("INVALID_INPUT");
    }
    await app.close();
    app = await buildStaffApp();
    for (const segment of others) {
      const res = await staffCall(routeOf("POST", `/items/:item_id/${segment}`), {
        body: { base_revision: 4, confirm_evaluation: true, reason: "Why" },
      });
      expect(res.statusCode, segment).toBe(400);
    }
    expect(svc.transitionItem).not.toHaveBeenCalled();
  });

  it("a bulk takes it for every item with the action publish, and refuses it with another, naming the field", async () => {
    const items = [{ item_id: ITEM, base_revision: 4 }];
    svc.bulkTransition.mockResolvedValue({
      results: [
        {
          item_id: ITEM,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          evaluation: { state: "missing", run_id: null, worsened_count: 0, question_ids: [] },
        },
      ],
    });

    app = await buildOrganizationApp();
    const asked = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items/bulk`,
      payload: { action: "publish", items },
    });
    expect(asked.statusCode).toBe(200);
    expect(asked.json()).toEqual({
      results: [
        {
          item_id: ITEM,
          ok: false,
          error_code: "FAQ_EVALUATION_CONFIRMATION_REQUIRED",
          revision: null,
          evaluation: { state: "missing", run_id: null, worsened_count: 0, question_ids: [] },
        },
      ],
    });
    expect(svc.bulkTransition.mock.calls[0]![4]).toEqual({});

    await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items/bulk`,
      payload: { action: "publish", items, confirm_evaluation: true },
    });
    expect(svc.bulkTransition.mock.calls[1]![4]).toEqual({ confirmEvaluation: true });

    const refused = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/items/bulk`,
      payload: { action: "submit", items, confirm_evaluation: true },
    });
    expect(refused.statusCode).toBe(400);
    const { error } = refused.json() as {
      error: { code: string; details: { issues: Array<{ path: string }> } };
    };
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.details.issues.map((issue) => issue.path)).toEqual(["confirm_evaluation"]);
    expect(svc.bulkTransition).toHaveBeenCalledTimes(2);
    await app.close();

    // The staff's, with the reason as today.
    app = await buildStaffApp();
    await staffCall(bulkRoute(), {
      body: { action: "publish", items, confirm_evaluation: true, reason: "Why" },
    });
    const [, action, , caller, options] = svc.bulkTransition.mock.calls[2]!;
    expect(action).toBe("publish");
    expect(caller.reason).toBe("Why");
    expect(options).toEqual({ confirmEvaluation: true });
  });
});

describe("staffFaqCaller", () => {
  it("the staff member from the token, every minimum, the reason given", () => {
    const caller = staffFaqCaller({ staff_id: STAFF_ID, role: "bevox_observer" }, null);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_observer" });
    expect(caller.atLeast("admin")).toBe(true);
    expect(caller.reason).toBeNull();
    expect(staffFaqCaller({ staff_id: STAFF_ID, role: "bevox_admin" }, "Why").reason).toBe("Why");
  });

  it("refuses without the staff token", () => {
    expect(() => staffFaqCaller(undefined, null)).toThrow();
  });
});

describe("the starter sets and the readiness reading, on both mounts", () => {
  const ENTRY = {
    id: STARTER_SET,
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    description: "",
    item_count: 2,
    suggested: true,
  };
  const APPLIED = {
    created: 1,
    skipped: 1,
    lines: [
      { position: 1, outcome: "created", item_id: ITEM },
      { position: 2, outcome: "skipped_duplicate", item_id: null },
    ],
  };
  const READING = {
    ready: true,
    criteria: [
      { key: "has_content", passed: true, value: 3, required: 1 },
      { key: "synchronized", passed: true, value: 0, required: 0 },
      { key: "no_high_contradiction", passed: true, value: 0, required: 0 },
      { key: "question_set_complete", passed: true, value: 50, required: 50 },
      { key: "evaluation_current", passed: true, value: 0, required: 0 },
      { key: "pass_rate", passed: true, value: 90, required: 80 },
    ],
  };
  const listRoute = () => routeOf("GET", "/starter-sets");
  const applyRoute = () => routeOf("POST", "/starter-sets/:set_id/apply");
  const readinessRoute = () => routeOf("GET", "/readiness");

  beforeEach(() => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: USER_ID };
    role = "admin";
    svc.listStarterSetsForOrganization.mockResolvedValue([ENTRY]);
    svc.applyStarterSet.mockResolvedValue(APPLIED);
    svc.readiness.mockResolvedValue(READING);
  });

  it("the organization: the list is a read of an admin, applying a write of an admin behind the idempotency guard, the reading a read of an operator", async () => {
    app = await buildOrganizationApp();
    calls = [];
    const list = await app.inject({ method: "GET", url: `${ORG_PREFIX}/starter-sets` });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toEqual({ sets: [ENTRY] });
    expect(calls).toEqual(["actor", "scope", "role:admin"]);

    for (const payload of [undefined, {}]) {
      calls = [];
      const res = await app.inject({
        method: "POST",
        url: `${ORG_PREFIX}/starter-sets/${STARTER_SET}/apply`,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual(APPLIED);
      expect(calls).toEqual(["actor", "scope", "role:admin", "idempotency"]);
    }
    const [org, setId, caller] = svc.applyStarterSet.mock.calls[0]!;
    expect([org, setId]).toEqual([ORG, STARTER_SET]);
    expect(caller.author).toEqual({ kind: "user", userId: USER_ID });
    expect(caller.reason).toBeNull();

    calls = [];
    const reading = await app.inject({ method: "GET", url: `${ORG_PREFIX}/readiness` });
    expect(reading.statusCode, reading.body).toBe(200);
    expect(reading.json()).toEqual(READING);
    expect(calls).toEqual(["actor", "scope", "role:operator"]);
  });

  it("the organization: applying with a field, or to a set id that is no UUID, is 400 before the service; a refusal passes on", async () => {
    app = await buildOrganizationApp();
    const field = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/starter-sets/${STARTER_SET}/apply`,
      payload: { reason: "Example reason" },
    });
    expect(field.statusCode).toBe(400);
    const notAnId = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/starter-sets/abc/apply`,
    });
    expect(notAnId.statusCode).toBe(400);
    expect(svc.applyStarterSet).not.toHaveBeenCalled();

    svc.applyStarterSet.mockRejectedValueOnce(errors.notFound("Starter set", STARTER_SET));
    const missing = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/starter-sets/${STARTER_SET}/apply`,
    });
    expect(missing.statusCode).toBe(404);
    svc.applyStarterSet.mockRejectedValueOnce(errors.faqItemLimit(10));
    const limit = await app.inject({
      method: "POST",
      url: `${ORG_PREFIX}/starter-sets/${STARTER_SET}/apply`,
    });
    expect(limit.statusCode).toBe(409);
    expect(errorCode(limit.body)).toBe("FAQ_ITEM_LIMIT");
  });

  it("the staff: the three roles read the list and the reading, of a disabled organization too", async () => {
    app = await buildStaffApp();
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    for (const staffRole of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
      const list = await staffCall(listRoute(), { staffRole });
      expect(list.statusCode, `${staffRole}: ${list.body}`).toBe(200);
      expect(list.json()).toEqual({ sets: [ENTRY] });
      const reading = await staffCall(readinessRoute(), { staffRole });
      expect(reading.statusCode, `${staffRole}: ${reading.body}`).toBe(200);
    }
    const caller = svc.listStarterSetsForOrganization.mock.calls[2]![1];
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_observer" });
  });

  it("the staff: admin and support apply with the reason, which goes to the caller and not to the route", async () => {
    app = await buildStaffApp();
    for (const staffRole of ["bevox_admin", "bevox_support"] as const) {
      const res = await staffCall(applyRoute(), {
        staffRole,
        body: { reason: "  Example reason  " },
      });
      expect(res.statusCode, `${staffRole}: ${res.body}`).toBe(200);
      expect(res.json()).toEqual(APPLIED);
    }
    const [org, setId, caller] = svc.applyStarterSet.mock.calls[1]!;
    expect([org, setId]).toEqual([ORG, STARTER_SET]);
    expect(caller.author).toEqual({ kind: "staff", staffId: STAFF_ID, role: "bevox_support" });
    expect(caller.reason).toBe("Example reason");
  });

  it("the staff: applying is refused without a reason, with a blank one, with a field of its own, for the observer and in a disabled organization", async () => {
    app = await buildStaffApp();
    for (const body of [undefined, {}, { reason: "   " }, { reason: "Example reason", x: 1 }]) {
      const res = await staffCall(applyRoute(), { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const observer = await staffCall(applyRoute(), {
      staffRole: "bevox_observer",
      body: { reason: "Example reason" },
    });
    expect(observer.statusCode).toBe(403);
    expect(errorCode(observer.body)).toBe("FORBIDDEN");
    svc.getOrganizationStatus.mockResolvedValue("disabled");
    const disabled = await staffCall(applyRoute(), { body: { reason: "Example reason" } });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled.body)).toBe("ORGANIZATION_DISABLED");
    expect(svc.applyStarterSet).not.toHaveBeenCalled();
  });
});
