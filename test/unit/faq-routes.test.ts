/**
 * Unit — the two mounts of the FAQ route table: the organization's
 * (src/modules/faq/routes.ts) and the staff's (src/modules/faq/staff.routes.ts).
 *
 * The guards are stand-ins that record the order they run in and what they
 * were built with, so each mount is checked on its own: every route of the
 * table under its prefix; on the organization side the actor, scope and role
 * guards in that order, the role guard built with the route's minimum and the
 * `faq` module, and the idempotency guard on writes only; on the staff side
 * the roles of reads and writes, the organization that must exist (and not be
 * disabled, on a write), the reason taken out of the body; the caller each
 * side builds; the import's own body limit.
 *
 * The service, the import, the bulk action, the two resyncs and the
 * organization's status read are replaced; the real ones run in the
 * integration tests.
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
}));
vi.mock("@/modules/faq/import.js", () => ({ importItems: svc.importItems }));
vi.mock("@/modules/faq/bulk.js", () => ({ bulkTransition: svc.bulkTransition }));
vi.mock("@/modules/faq/index-sync.js", () => ({
  resyncItem: svc.resyncItem,
  resyncAll: svc.resyncAll,
}));
vi.mock("@/modules/organizations/repository.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getOrganizationStatus: (id: string) => svc.getOrganizationStatus(id),
}));

import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "@/modules/faq/route-table.js";
import { faqRoutes, organizationFaqCaller } from "@/modules/faq/routes.js";
import { staffFaqCaller, staffFaqRoutes } from "@/modules/faq/staff.routes.js";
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

const ORG_PREFIX = `/api/v1/organizations/${ORG}/faq`;

/** A concrete URL of a table path. */
const concrete = (path: string) => path.replace(":item_id", ITEM);

/** A body each route accepts, before the reason a staff write adds. */
function bodyOf(route: FaqRoute): Record<string, unknown> | undefined {
  if (!route.write) return undefined;
  if (route.path === "/items") return { question: "What are your opening hours?" };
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
    const reads = STAFF_ROUTES.filter((r) => !r.write).length;
    const sorted = (roles: StaffRole[]) => [...roles].sort().join(",");
    const seen = staffRolesByRoute.map(sorted);
    expect(seen.filter((s) => s === "bevox_admin,bevox_observer,bevox_support")).toHaveLength(
      reads,
    );
    expect(seen.filter((s) => s === "bevox_admin,bevox_support")).toHaveLength(
      STAFF_ROUTES.length - reads,
    );
  });

  it("refuses the observer on every write", async () => {
    app = await buildStaffApp();
    for (const r of STAFF_ROUTES.filter((x) => x.write)) {
      const res = await staffCall(r, {
        staffRole: "bevox_observer",
        body: { ...bodyOf(r), reason: "Example reason" },
      });
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(403);
    }
    expect(svc.getOrganizationStatus).not.toHaveBeenCalled();
  });

  it("answers 404 for an organization that does not exist or is deleted, on every route", async () => {
    app = await buildStaffApp();
    for (const status of [null, "deleted"]) {
      svc.getOrganizationStatus.mockResolvedValue(status);
      for (const r of STAFF_ROUTES) {
        const res = await staffCall(r, {
          body: r.write ? { ...bodyOf(r), reason: "R" } : undefined,
        });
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
