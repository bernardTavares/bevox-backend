/**
 * Unit — the staff routes of the FAQ starter sets
 * (src/modules/faq/starter-sets.staff.routes.ts): each role on each route
 * (reads for the three, writes for `bevox_admin` only), the reason required
 * and the strict bodies of the writes, 400 for a `set_id` that is not a UUID
 * and 404 for an unknown one, the author taken from the token, the filters
 * and the page of the list, 201 on a creation, and the body limit of the two
 * writes (the FAQ import's): a set of 500 items at their limits fits, a body
 * over 4 MiB is 413.
 *
 * The staff guard is a stand-in that takes the role from a test header; the
 * service is replaced. The real ones run in
 * test/integration/faq-starter-sets.test.ts.
 */
import Fastify, { type FastifyInstance, type preHandlerHookHandler } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const svc = vi.hoisted(() => ({
  listStarterSets: vi.fn(),
  getStarterSet: vi.fn(),
  createStarterSet: vi.fn(),
  updateStarterSet: vi.fn(),
}));
vi.mock("@/modules/faq/starter-sets.js", () => svc);

import { FAQ_IMPORT_BODY_LIMIT } from "@/modules/faq/route-table.js";
import {
  FAQ_ANSWER_MAX,
  FAQ_CATEGORY_MAX,
  FAQ_KEYWORD_MAX,
  FAQ_KEYWORDS_MAX,
  FAQ_QUESTION_MAX,
} from "@/modules/faq/schemas.js";
import {
  FAQ_STARTER_SET_BODY_LIMIT,
  staffFaqStarterSetRoutes,
} from "@/modules/faq/starter-sets.staff.routes.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import type { StaffRole } from "@/plugins/staff-auth.js";
import { errors } from "@/shared/errors.js";

const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099af100";
const SET = "01890a5d-ac96-774b-bcce-b302099af101";
const ISO = "2026-01-02T03:04:05.000Z";
const URL = "/api/v1/staff/faq-starter-sets";

const SET_VIEW = {
  id: SET,
  name: "Bakery basics",
  niche: "bakery",
  language: "pt-BR",
  description: "",
  active: true,
  revision: 1,
  item_count: 1,
  created_at: ISO,
  updated_at: ISO,
  items: [
    {
      position: 1,
      question: "Do you open on Sundays?",
      answer: null,
      category: null,
      keywords: [],
      sensitive: false,
    },
  ],
};

const CREATE = {
  reason: "First set for bakeries",
  name: "Bakery basics",
  niche: "bakery",
  language: "pt-BR",
  items: [{ question: "Do you open on Sundays?" }],
};
const PATCH = { reason: "Turn it off", base_revision: 1, active: false };

let app: FastifyInstance | null = null;
let rolesByRoute: StaffRole[][] = [];

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(errorHandlerPlugin);
  rolesByRoute = [];
  instance.decorate("requireStaff", (opts: { roles?: StaffRole[] } = {}): preHandlerHookHandler => {
    const roles = opts.roles ?? [];
    rolesByRoute.push(roles);
    return async (req) => {
      const header = req.headers["x-test-staff-role"];
      if (header === "none") throw errors.unauthenticated();
      const role = (typeof header === "string" ? header : "bevox_admin") as StaffRole;
      req.staff = { staff_id: STAFF_ID, role };
      if (!roles.includes(role)) throw errors.forbidden("Staff role not permitted");
    };
  });
  await instance.register(staffFaqStarterSetRoutes);
  await instance.ready();
  return instance;
}

type Method = "GET" | "POST" | "PATCH";

function call(
  method: Method,
  url: string,
  opts: { role?: StaffRole | "none"; body?: unknown; raw?: string } = {},
) {
  return app!.inject({
    method,
    url,
    headers: {
      "x-test-staff-role": opts.role ?? "bevox_admin",
      ...(opts.raw === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(opts.raw !== undefined
      ? { payload: opts.raw }
      : opts.body === undefined
        ? {}
        : { payload: opts.body as Record<string, unknown> }),
  });
}

const errorOf = (body: string) =>
  (JSON.parse(body) as { error: { code: string; details?: unknown } }).error;

const ROUTES: Array<{ method: Method; url: string; body?: unknown; write: boolean }> = [
  { method: "GET", url: URL, write: false },
  { method: "GET", url: `${URL}/${SET}`, write: false },
  { method: "POST", url: URL, body: CREATE, write: true },
  { method: "PATCH", url: `${URL}/${SET}`, body: PATCH, write: true },
];

beforeEach(() => {
  svc.listStarterSets.mockResolvedValue({
    data: [],
    pagination: { page: 1, per_page: 20, total: 0, total_pages: 1 },
  });
  svc.getStarterSet.mockResolvedValue(SET_VIEW);
  svc.createStarterSet.mockResolvedValue(SET_VIEW);
  svc.updateStarterSet.mockResolvedValue({ ...SET_VIEW, active: false, revision: 2 });
});

afterEach(async () => {
  await app?.close();
  app = null;
  vi.clearAllMocks();
});

describe("staff routes of the FAQ starter sets", () => {
  it("mounts the four routes", async () => {
    app = await buildApp();
    for (const [method, url] of [
      ["GET", URL],
      ["GET", `${URL}/:set_id`],
      ["POST", URL],
      ["PATCH", `${URL}/:set_id`],
    ] as const) {
      expect(app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
    // Two guards, as the alerts' routes: one for the reads, one for the writes.
    expect(rolesByRoute.map((roles) => [...roles].sort().join(","))).toEqual([
      "bevox_admin,bevox_observer,bevox_support",
      "bevox_admin",
    ]);
  });

  it("opens the reads to the three roles and the writes to bevox_admin only", async () => {
    app = await buildApp();
    for (const route of ROUTES) {
      for (const role of ["bevox_admin", "bevox_support", "bevox_observer"] as const) {
        const res = await call(route.method, route.url, { role, body: route.body });
        const expected = !route.write || role === "bevox_admin" ? [200, 201] : [403];
        expect(expected, `${role} ${route.method} ${route.url}: ${res.body}`).toContain(
          res.statusCode,
        );
      }
      const anonymous = await call(route.method, route.url, { role: "none", body: route.body });
      expect(anonymous.statusCode, `${route.method} ${route.url}`).toBe(401);
    }
    // Only the admin's writes reached the service.
    expect(svc.createStarterSet).toHaveBeenCalledTimes(1);
    expect(svc.updateStarterSet).toHaveBeenCalledTimes(1);
  });

  it("lists with the filters and the page", async () => {
    app = await buildApp();
    const res = await call("GET", `${URL}?active=false&niche=%20Bakery%20&page=2&per_page=5`, {
      role: "bevox_observer",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(svc.listStarterSets).toHaveBeenCalledWith({ active: false, niche: "Bakery" }, 2, 5);
    const bad = await call("GET", `${URL}?active=maybe`);
    expect(bad.statusCode).toBe(400);
    expect(errorOf(bad.body).code).toBe("INVALID_INPUT");
  });

  it("reads one set; 400 for a set_id that is not a UUID, 404 for an unknown one", async () => {
    app = await buildApp();
    const ok = await call("GET", `${URL}/${SET}`, { role: "bevox_support" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual(SET_VIEW);
    expect(svc.getStarterSet).toHaveBeenCalledWith(SET);

    const malformed = await call("GET", `${URL}/not-a-uuid`);
    expect(malformed.statusCode).toBe(400);
    expect(errorOf(malformed.body).code).toBe("INVALID_INPUT");

    svc.getStarterSet.mockRejectedValueOnce(errors.notFound("FaqStarterSet", SET));
    const unknown = await call("GET", `${URL}/${SET}`);
    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown.body).code).toBe("NOT_FOUND");

    const patchMalformed = await call("PATCH", `${URL}/not-a-uuid`, { body: PATCH });
    expect(patchMalformed.statusCode).toBe(400);
    svc.updateStarterSet.mockRejectedValueOnce(errors.notFound("FaqStarterSet", SET));
    const patchUnknown = await call("PATCH", `${URL}/${SET}`, { body: PATCH });
    expect(patchUnknown.statusCode).toBe(404);
    expect(svc.updateStarterSet).toHaveBeenCalledTimes(1);
  });

  it("creates with 201 and the author from the token, never from the body", async () => {
    app = await buildApp();
    const res = await call("POST", URL, { body: CREATE });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual(SET_VIEW);
    expect(svc.createStarterSet).toHaveBeenCalledWith(CREATE, STAFF_ID);
  });

  it("changes a set with 200 and passes the 409 of a stale revision through", async () => {
    app = await buildApp();
    const res = await call("PATCH", `${URL}/${SET}`, { body: PATCH });
    expect(res.statusCode, res.body).toBe(200);
    expect(svc.updateStarterSet).toHaveBeenCalledWith(SET, PATCH, STAFF_ID);

    svc.updateStarterSet.mockRejectedValueOnce(errors.faqStarterSetVersionConflict(SET, 4));
    const stale = await call("PATCH", `${URL}/${SET}`, { body: PATCH });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body)).toMatchObject({
      code: "FAQ_VERSION_CONFLICT",
      details: { set_id: SET, current_revision: 4 },
    });
  });

  it("requires the reason on both writes, and refuses a blank one", async () => {
    app = await buildApp();
    for (const [method, url, body] of [
      ["POST", URL, CREATE],
      ["PATCH", `${URL}/${SET}`, PATCH],
    ] as const) {
      const { reason: _reason, ...without } = body;
      for (const sent of [without, { ...body, reason: "   " }]) {
        const res = await call(method, url, { body: sent });
        expect(res.statusCode, `${method} ${JSON.stringify(sent)}`).toBe(400);
        expect(errorOf(res.body).code).toBe("INVALID_INPUT");
      }
    }
    expect(svc.createStarterSet).not.toHaveBeenCalled();
    expect(svc.updateStarterSet).not.toHaveBeenCalled();
  });

  it("refuses an unknown field on both writes (strict bodies)", async () => {
    app = await buildApp();
    for (const [method, url, body] of [
      ["POST", URL, { ...CREATE, organization_id: SET }],
      ["PATCH", `${URL}/${SET}`, { ...PATCH, revision: 3 }],
      ["PATCH", `${URL}/${SET}`, { reason: "Nothing", base_revision: 1 }],
    ] as const) {
      const res = await call(method, url, { body });
      expect(res.statusCode, `${method} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(svc.createStarterSet).not.toHaveBeenCalled();
    expect(svc.updateStarterSet).not.toHaveBeenCalled();
  });

  it("gives the two writes the FAQ import's body limit: 500 items at their limits fit, more than 4 MiB does not", async () => {
    expect(FAQ_STARTER_SET_BODY_LIMIT).toBe(FAQ_IMPORT_BODY_LIMIT);
    expect(FAQ_STARTER_SET_BODY_LIMIT).toBe(4 * 1024 * 1024);
    app = await buildApp();
    const items = Array.from({ length: 500 }, (_, i) => ({
      question: `${i} `.padEnd(FAQ_QUESTION_MAX, "q"),
      answer: "a".repeat(FAQ_ANSWER_MAX),
      category: "c".repeat(FAQ_CATEGORY_MAX),
      keywords: Array.from({ length: FAQ_KEYWORDS_MAX }, (_, k) =>
        `${k}`.padEnd(FAQ_KEYWORD_MAX, "k"),
      ),
      sensitive: true,
    }));
    const full = JSON.stringify({ ...CREATE, items });
    // Over the server's default of 1 MiB, under the import's 4 MiB.
    expect(full.length).toBeGreaterThan(1024 * 1024);
    expect(full.length).toBeLessThan(FAQ_STARTER_SET_BODY_LIMIT);

    const created = await call("POST", URL, { raw: full });
    expect(created.statusCode, created.body.slice(0, 200)).toBe(201);
    const changed = await call("PATCH", `${URL}/${SET}`, {
      raw: JSON.stringify({ ...PATCH, items }),
    });
    expect(changed.statusCode, changed.body.slice(0, 200)).toBe(200);

    const tooBig = JSON.stringify({
      ...CREATE,
      description: "d".repeat(FAQ_STARTER_SET_BODY_LIMIT),
    });
    for (const [method, url] of [
      ["POST", URL],
      ["PATCH", `${URL}/${SET}`],
    ] as const) {
      const res = await call(method, url, { raw: tooBig });
      expect(res.statusCode, method).toBe(413);
      expect(errorOf(res.body).code).toBe("INVALID_INPUT");
    }
  });
});
