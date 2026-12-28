/**
 * Unit — the two routes through which a login deletes its own account
 * (src/modules/me/routes.ts), with the real login guard (through its test
 * seam), the real idempotency guard (over a memory store) and the real
 * proof of a recent sign-in; the person of the login, the rate limit and
 * what a deletion does are mocked.
 *
 *  - `GET /api/v1/me/deletion`: the preview; counted in the limit of the
 *    other reads; answered to a deleted account too, with where it stands;
 *  - `POST /api/v1/me/deletion`: its refusals in their order, each before
 *    anything is asked of the service that deletes: the guard's (401, 429),
 *    the proof (403 `reverification_required`), the `Idempotency-Key` and
 *    the body (400), then the service's own (502, 409);
 *  - its limit is its own (3 a minute, scope `login_delete_account`);
 *  - 200 for `deleted` and 202 for `pending`;
 *  - a repeat with the same key gets the first answer without the deletion
 *    being asked again, also once the account is deleted: the record is the
 *    person's, deleted or not;
 *  - every other route of the login still refuses a deleted account (401).
 *
 * Every value is synthetic.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { errorHandler } from "@/bootstrap/error-handler.js";
import type * as MeService from "@/modules/me/service.js";
import type { LoginPersonResult } from "@/modules/team/login-link.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";

const { ensurePersonMock, rateLimitMock, previewMock, requestMock, getMeMock } = vi.hoisted(() => ({
  ensurePersonMock: vi.fn<(clerkUserId: string) => Promise<LoginPersonResult>>(),
  rateLimitMock:
    vi.fn<
      (
        reply: unknown,
        target: { scope: string; id: string },
        cfg: { max: number; windowSeconds: number },
      ) => Promise<void>
    >(),
  previewMock: vi.fn(),
  requestMock: vi.fn(),
  getMeMock: vi.fn(),
}));

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: async () => null,
}));
vi.mock("@/modules/team/login-link.js", () => ({
  ensureLoginPerson: (clerkUserId: string) => ensurePersonMock(clerkUserId),
  linkLoginAtFirstUse: async () => "not_configured",
  acceptInvitationAtLogin: async () => false,
}));
vi.mock("@/plugins/rate-limit.js", () => ({
  enforceRateLimit: (
    reply: unknown,
    target: { scope: string; id: string },
    cfg: { max: number; windowSeconds: number },
  ) => rateLimitMock(reply, target, cfg),
}));
// The proof of a recent sign-in is the real one; what reads and deletes is not.
vi.mock("@/modules/me/service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MeService>();
  return {
    ...actual,
    getMe: getMeMock,
    previewDeletion: previewMock,
    requestDeletion: requestMock,
  };
});

import clerkAuth from "@/plugins/clerk-auth.js";
import idempotency from "@/plugins/idempotency.js";
import { ME_DELETE_RATE_LIMIT, ME_RATE_LIMIT, ME_ROUTES, meRoutes } from "@/modules/me/routes.js";

const LOGIN = "user_test_leaving";
const PERSON: LoginPersonRow = {
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Leaving Testperson",
  email: "leaving.person@example.com",
  language: null,
};
const ORG = "00000000-0000-7000-8000-0000000000c1";
const RECENT = "3,-1";

let app: FastifyInstance;
const originalFlag = process.env.TEST_AUTH_BYPASS_ENABLED;

beforeEach(async () => {
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  for (const fn of [ensurePersonMock, rateLimitMock, previewMock, requestMock, getMeMock]) {
    fn.mockReset();
  }
  ensurePersonMock.mockResolvedValue({ ok: true, outcome: "existing", person: PERSON });
  rateLimitMock.mockResolvedValue(undefined);
  previewMock.mockResolvedValue({ state: "none", organizations: [], pendingInvitations: 0 });
  requestMock.mockResolvedValue({ state: "deleted" });

  const store = new Map<string, string>();
  app = Fastify();
  app.setErrorHandler(errorHandler);
  app.decorate("__idempotencyRedis", {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    },
  });
  await app.register(clerkAuth);
  await app.register(idempotency);
  await app.register(meRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  if (originalFlag === undefined) delete process.env.TEST_AUTH_BYPASS_ENABLED;
  else process.env.TEST_AUTH_BYPASS_ENABLED = originalFlag;
});

interface Ask {
  login?: string | null;
  fva?: string | null;
  key?: string | null;
  body?: unknown;
}

function post(ask: Ask = {}) {
  const headers: Record<string, string> = {};
  if (ask.login !== null) headers["x-test-clerk-user"] = ask.login ?? LOGIN;
  if (ask.fva !== null) headers["x-test-clerk-fva"] = ask.fva ?? RECENT;
  if (ask.key !== null) headers["idempotency-key"] = ask.key ?? "key-1";
  return app.inject({
    method: "POST",
    url: "/api/v1/me/deletion",
    headers,
    payload: (ask.body === undefined ? { confirm_organization_ids: [] } : ask.body) as never,
  });
}

function get(headers: Record<string, string> = { "x-test-clerk-user": LOGIN }) {
  return app.inject({ method: "GET", url: "/api/v1/me/deletion", headers });
}

function deletedAccount(deletion: "pending" | "deleted"): void {
  ensurePersonMock.mockResolvedValue({
    ok: false,
    refusal: "account_deleted",
    person: { id: PERSON.id, deletion },
  });
}

describe("the routes of the module", () => {
  it("are five, the two of the deletion last", () => {
    expect(ME_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/v1/me",
      "PATCH /api/v1/me",
      "POST /api/v1/me/organizations",
      "GET /api/v1/me/deletion",
      "POST /api/v1/me/deletion",
    ]);
  });
});

describe("GET /api/v1/me/deletion", () => {
  it("answers the preview of the login's own person, with no proof asked", async () => {
    previewMock.mockResolvedValue({
      state: "none",
      organizations: [
        {
          membership_id: "00000000-0000-7000-8000-0000000000b1",
          organization: { id: ORG, name: "Example Clinic", status: "active" },
          effect: "organization_disabled",
          other_active_members: 1,
        },
      ],
      pendingInvitations: 2,
    });

    const res = await get();

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      state: "none",
      organizations: [
        {
          organization: { id: ORG, name: "Example Clinic" },
          membership_id: "00000000-0000-7000-8000-0000000000b1",
          effect: "organization_disabled",
          other_active_members: 1,
        },
      ],
      pending_invitations: 2,
    });
    expect(previewMock).toHaveBeenCalledExactlyOnceWith({
      personId: PERSON.id,
      clerkUserId: LOGIN,
      deletion: null,
    });
    // Counted with the other reads of the login.
    expect(rateLimitMock.mock.calls[0]![1]).toEqual({ scope: "login", id: LOGIN });
    expect(rateLimitMock.mock.calls[0]![2]).toEqual(ME_RATE_LIMIT);
  });

  it.each(["pending", "deleted"] as const)(
    "a deleted account (%s) is answered where it stands",
    async (deletion) => {
      deletedAccount(deletion);
      previewMock.mockResolvedValue({ state: deletion, organizations: [], pendingInvitations: 0 });

      const res = await get();

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ state: deletion, organizations: [], pending_invitations: 0 });
      expect(previewMock).toHaveBeenCalledExactlyOnceWith({
        personId: PERSON.id,
        clerkUserId: LOGIN,
        deletion,
      });
    },
  );

  it("no login: 401, and nothing is read", async () => {
    expect((await get({})).statusCode).toBe(401);
    expect(previewMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/me/deletion — the refusals, in their order", () => {
  it("no login: 401 before anything, whatever else the request carries", async () => {
    const res = await post({ login: null });
    expect(res.statusCode).toBe(401);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("the limit is its own: three a minute, counted apart from the other routes of the login", async () => {
    expect(ME_DELETE_RATE_LIMIT).toEqual({ max: 3, windowSeconds: 60 });
    await post();
    expect(rateLimitMock).toHaveBeenCalledOnce();
    expect(rateLimitMock.mock.calls[0]![1]).toEqual({ scope: "login_delete_account", id: LOGIN });
    expect(rateLimitMock.mock.calls[0]![2]).toEqual(ME_DELETE_RATE_LIMIT);
  });

  it("past the limit: 429 before the proof is looked at, and nothing is asked", async () => {
    rateLimitMock.mockRejectedValue(errors.rateLimited(20, "login_delete_account"));
    const res = await post({ fva: null, key: null, body: { wrong: true } });
    expect(res.statusCode).toBe(429);
    expect(ensurePersonMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no proof at all", null],
    ["a proof older than the window", "11,-1"],
    ["a first factor never verified", "-1,-1"],
    ["a malformed one", "soon"],
  ])("%s: 403 with the reason and the window, before the key and the body", async (_name, fva) => {
    // Everything else is wrong too: the proof is what is answered.
    const res = await post({ fva, key: null, body: { wrong: true } });

    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error).toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "reverification_required", max_age_minutes: 10 },
    });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("the edge of the window: ten minutes passes, eleven does not", async () => {
    expect((await post({ fva: "10,-1", key: "edge-10" })).statusCode).toBe(200);
    expect((await post({ fva: "11,-1", key: "edge-11" })).statusCode).toBe(403);
    expect((await post({ fva: "0,-1", key: "edge-0" })).statusCode).toBe(200);
  });

  it("no Idempotency-Key: 400, after the proof and before the body", async () => {
    const res = await post({ key: null, body: { wrong: true } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "INVALID_INPUT",
      details: { header: "Idempotency-Key" },
    });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no list", {}],
    ["another field", { confirm_organization_ids: [], confirm: true }],
    ["an id that is not one", { confirm_organization_ids: ["nope"] }],
    ["a list that is not one", { confirm_organization_ids: ORG }],
    [
      "more than fifty",
      {
        confirm_organization_ids: Array.from(
          { length: 51 },
          (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
        ),
      },
    ],
  ])("a body out of its format (%s): 400, and nothing is asked", async (_name, body) => {
    const res = await post({ body });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe("INVALID_INPUT");
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("the provider cannot be asked: the service's 502, with the wait in the body and in Retry-After", async () => {
    requestMock.mockRejectedValue(
      errors.upstreamUnavailable(undefined, { retry_after_seconds: 17 }),
    );
    const waiting = await post();
    expect(waiting.statusCode).toBe(502);
    expect(waiting.json().error).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { retry_after_seconds: 17 },
    });
    expect(waiting.headers["retry-after"]).toBe("17");

    requestMock.mockRejectedValue(errors.upstreamUnavailable());
    const plain = await post({ key: "key-2" });
    expect(plain.statusCode).toBe(502);
    expect(plain.headers["retry-after"]).toBeUndefined();
  });

  it("what was confirmed is not the plan: the service's 409", async () => {
    requestMock.mockRejectedValue(errors.conflict("changed", { reason: "deletion_plan_changed" }));
    const res = await post({ body: { confirm_organization_ids: [ORG] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "CONFLICT",
      details: { reason: "deletion_plan_changed" },
    });
  });

  it("a refusal carries nothing of the person", async () => {
    for (const ask of [{ fva: null }, { key: null }, { body: {} }] as Ask[]) {
      const res = await post(ask);
      for (const secret of [PERSON.name, PERSON.email!, PERSON.id, LOGIN]) {
        expect(res.body).not.toContain(secret);
      }
    }
  });
});

describe("POST /api/v1/me/deletion — the answers", () => {
  it("deleted: 200, with the organizations confirmed given to the service as they came", async () => {
    const res = await post({ body: { confirm_organization_ids: [ORG] } });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "deleted" });
    expect(requestMock).toHaveBeenCalledOnce();
    expect(requestMock.mock.calls[0]![0]).toEqual({
      personId: PERSON.id,
      clerkUserId: LOGIN,
      deletion: null,
    });
    expect(requestMock.mock.calls[0]![1]).toEqual([ORG]);
  });

  it("pending: 202", async () => {
    requestMock.mockResolvedValue({ state: "pending" });
    const res = await post();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ state: "pending" });
  });

  it("only the state leaves, whatever the service answers next to it", async () => {
    requestMock.mockResolvedValue({ state: "deleted", personId: PERSON.id, organizations: [ORG] });
    expect((await post()).json()).toEqual({ state: "deleted" });
  });

  it("a repeat with the same key gets the first answer, and the deletion is not asked again", async () => {
    requestMock.mockResolvedValueOnce({ state: "pending" });
    const first = await post({ key: "same" });
    const again = await post({ key: "same" });

    expect(first.statusCode).toBe(202);
    expect(again.statusCode).toBe(202);
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(again.json()).toEqual(first.json());
    expect(requestMock).toHaveBeenCalledOnce();
  });

  it("the record is the person's also once the account is deleted: the same key is repeated, another one asks where it stands", async () => {
    requestMock.mockResolvedValueOnce({ state: "pending" });
    const first = await post({ key: "same" });
    expect(first.statusCode).toBe(202);

    // The account is deleted now: the guard hands the route a deleted person.
    deletedAccount("pending");
    const again = await post({ key: "same" });
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(again.json()).toEqual({ state: "pending" });
    expect(requestMock).toHaveBeenCalledOnce();

    requestMock.mockResolvedValueOnce({ state: "deleted" });
    const other = await post({ key: "another" });
    expect(other.statusCode).toBe(200);
    expect(other.headers["idempotent-replay"]).toBeUndefined();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock.mock.calls[1]![0]).toEqual({
      personId: PERSON.id,
      clerkUserId: LOGIN,
      deletion: "pending",
    });
  });

  it("the key of one person is never another's answer", async () => {
    requestMock.mockResolvedValueOnce({ state: "pending" });
    await post({ key: "same" });

    ensurePersonMock.mockResolvedValue({
      ok: true,
      outcome: "existing",
      person: { ...PERSON, id: "00000000-0000-7000-8000-0000000000a2" },
    });
    const other = await post({ key: "same", login: "user_test_other" });
    expect(other.headers["idempotent-replay"]).toBeUndefined();
    expect(other.statusCode).toBe(200);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it("a deleted account without a recent proof is refused like any other: the proof comes first", async () => {
    deletedAccount("pending");
    const res = await post({ fva: null });
    expect(res.statusCode).toBe(403);
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("the other routes of the login", () => {
  it("still refuse a deleted account with 401", async () => {
    deletedAccount("pending");
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN },
    });
    expect(me.statusCode).toBe(401);
    expect(getMeMock).not.toHaveBeenCalled();

    const language = await app.inject({
      method: "PATCH",
      url: "/api/v1/me",
      headers: { "x-test-clerk-user": LOGIN, "idempotency-key": "k" },
      payload: { language: "en" },
    });
    expect(language.statusCode).toBe(401);

    const create = await app.inject({
      method: "POST",
      url: "/api/v1/me/organizations",
      headers: { "x-test-clerk-user": LOGIN, "idempotency-key": "k" },
      payload: { name: "Example", timezone: "America/Sao_Paulo", currency: "BRL", locale: "pt-BR" },
    });
    expect(create.statusCode).toBe(401);
  });
});
