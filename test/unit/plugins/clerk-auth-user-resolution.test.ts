/**
 * Unit test — clerk-auth admits a login to the organization of the request
 * only with an active membership there, and sets `req.user` to it.
 *
 * Covers, on a `requireClerkAuth()` route:
 *   - an active membership in the path's organization → `req.user` =
 *     `{ id, organization_id, role, email, name }` (the membership's id is
 *     the login's author id) and `req.loginAccess` (with the profile's role
 *     and modules and the adjustments as they are stored), read once, by the
 *     path's organization and the login id;
 *   - a stored access that could not be read does not matter here: it is
 *     carried as it is, and the route answers;
 *   - invited, disabled, none, another organization's → the same 403, with
 *     the same message and no details;
 *   - no membership at first: linking is tried once, and whatever it says the
 *     membership is read again, which alone decides;
 *   - a token claim that differs from the path: the path wins and the
 *     membership decides;
 *   - a route without an organization in the path: the claim's organization,
 *     with the same check; without a claim, 403 without a read;
 *   - a path organization that is not a UUID → 403 without a read;
 *   - a failed read is a server error (500), never a pass and never a 403.
 *
 * `findMembershipWithProfileByClerkUser` (the team repository) is mocked with `vi.mock`:
 * no Postgres and no Redis. Uses the test seam (`TEST_AUTH_BYPASS_ENABLED`,
 * `x-test-clerk-user` and `x-test-clerk-organization`).
 */

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FirstUseOutcome } from "@/modules/team/login-link.js";
import type { MembershipWithProfileRow } from "@/modules/team/repository.js";
import clerkAuth from "@/plugins/clerk-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";

const { findMembershipMock } = vi.hoisted(() => ({
  findMembershipMock:
    vi.fn<
      (organizationId: string, clerkUserId: string) => Promise<MembershipWithProfileRow | null>
    >(),
}));

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: (organizationId: string, clerkUserId: string) =>
    findMembershipMock(organizationId, clerkUserId),
}));

const { linkMock, acceptMock } = vi.hoisted(() => ({
  linkMock: vi.fn<(clerkUserId: string) => Promise<string>>(),
  acceptMock:
    vi.fn<(organizationId: string, membershipId: string, personId: string) => Promise<boolean>>(),
}));

vi.mock("@/modules/team/login-link.js", () => ({
  linkLoginAtFirstUse: (clerkUserId: string) => linkMock(clerkUserId),
  acceptInvitationAtLogin: (organizationId: string, membershipId: string, personId: string) =>
    acceptMock(organizationId, membershipId, personId),
}));

const ORG = "00000000-0000-7000-8000-000000000abc";
const OTHER_ORG = "00000000-0000-7000-8000-000000000abd";
// The membership's id: the login's author id in the organization.
const MEMBERSHIP_ID = "00000000-0000-7000-8000-000000000def";
const REFUSAL = "The login has no active access to this organization";

function membership(over: Partial<MembershipWithProfileRow> = {}): MembershipWithProfileRow {
  return {
    membership_id: MEMBERSHIP_ID,
    person_id: "00000000-0000-7000-8000-000000000aaa",
    organization_id: ORG,
    role: "operator",
    status: "active",
    profile_id: "00000000-0000-7000-8000-000000000bbb",
    adjustments: {},
    profile_role: "operator",
    profile_modules: [{ module: "faq", hidden: ["faq.import"] }],
    name: "Test User",
    email: "u@example.com",
    ...over,
  };
}

let app: FastifyInstance | null = null;

beforeEach(() => {
  findMembershipMock.mockReset();
  findMembershipMock.mockResolvedValue(membership());
  linkMock.mockReset();
  linkMock.mockResolvedValue("not_configured");
  acceptMock.mockReset();
  acceptMock.mockResolvedValue(false);
  vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "true");
});

afterEach(async () => {
  await app?.close();
  app = null;
  vi.unstubAllEnvs();
});

async function build(): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(clerkAuth);
  const whoami = async (req: { auth?: unknown; user?: unknown; loginAccess?: unknown }) => ({
    auth: req.auth,
    user: req.user,
    access: req.loginAccess,
  });
  app.get(
    "/api/v1/organizations/:organization_id/whoami",
    { preHandler: [app.requireClerkAuth()] },
    whoami,
  );
  app.get("/api/v1/customers/:id/whoami", { preHandler: [app.requireClerkAuth()] }, whoami);
  await app.ready();
  return app;
}

function get(url: string, headers: Record<string, string>): Promise<LightMyRequestResponse> {
  if (!app) throw new Error("build() first");
  return app.inject({ method: "GET", url, headers });
}

function errorOf(res: LightMyRequestResponse): {
  code: string;
  message: string;
  details?: unknown;
} {
  return (res.json() as { error: { code: string; message: string; details?: unknown } }).error;
}

const pathUrl = (org: string) => `/api/v1/organizations/${org}/whoami`;
const NO_PATH_URL = "/api/v1/customers/00000000-0000-7000-8000-000000000999/whoami";

describe("clerk-auth: the login's membership in the path's organization", () => {
  it("lets an active membership through and sets req.user and req.loginAccess", async () => {
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-organization": ORG });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      // req.auth (the token's claims) is left as it is.
      auth: { clerk_user_id: "test_clerk_user", organization_id: ORG, role: "member" },
      user: {
        id: MEMBERSHIP_ID,
        organization_id: ORG,
        role: "operator",
        email: "u@example.com",
        name: "Test User",
      },
      access: {
        organization_id: ORG,
        role: "operator",
        status: "active",
        profile_role: "operator",
        profile_modules: [{ module: "faq", hidden: ["faq.import"] }],
        adjustments: {},
      },
    });
    expect(findMembershipMock).toHaveBeenCalledOnce();
    expect(findMembershipMock).toHaveBeenCalledWith(ORG, "test_clerk_user");
  });

  it("carries a stored access that cannot be read as it is, and lets the login through", async () => {
    const unreadable = {
      profile_role: "not_a_role",
      profile_modules: { faq: true },
      adjustments: { unknown_key: true },
    };
    findMembershipMock.mockResolvedValue(membership(unreadable));
    await build();
    for (const [url, headers] of [
      [pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" }],
      [NO_PATH_URL, { "x-test-clerk-organization": ORG }],
    ] as const) {
      const res = await get(url, headers);
      expect(res.statusCode, res.body).toBe(200);
      expect((res.json() as { access: unknown }).access).toMatchObject(unreadable);
    }
  });

  const refused: Array<[string, MembershipWithProfileRow | null]> = [
    ["invited", membership({ status: "invited" })],
    ["disabled", membership({ status: "disabled" })],
    ["none", null],
    ["another organization's", membership({ organization_id: OTHER_ORG })],
  ];
  for (const [label, row] of refused) {
    it(`refuses a membership that is ${label} with the one 403, saying nothing more`, async () => {
      findMembershipMock.mockResolvedValue(row);
      await build();
      const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN", message: REFUSAL });
      expect(errorOf(res).details).toBeUndefined();
    });
  }

  // Whatever the lookup of this request ended as, another request of the same
  // login (or the webhook) may have linked it since the membership was read.
  for (const outcome of [
    "linked",
    "has_person",
    "not_configured",
    "cached",
    "paused",
    "no_email",
    "not_verified",
    "not_linked",
    "clerk_failed",
  ] satisfies FirstUseOutcome[]) {
    describe(`no membership, and linking at first use says ${outcome}`, () => {
      const ask = () => get(pathUrl(ORG), { "x-test-clerk-user": "test_new_login" });

      beforeEach(async () => {
        linkMock.mockResolvedValue(outcome);
        findMembershipMock.mockResolvedValueOnce(null);
        await build();
      });

      it("a membership there by now is let in, active or by its open invitation", async () => {
        findMembershipMock.mockResolvedValueOnce(membership());
        expect((await ask()).statusCode).toBe(200);
        expect(acceptMock).not.toHaveBeenCalled();
        findMembershipMock
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(membership({ status: "invited" }));
        acceptMock.mockResolvedValue(true);
        expect((await ask()).statusCode).toBe(200);
        expect(acceptMock).toHaveBeenCalledOnce();
      });

      for (const [label, row, reads] of [
        ["none", null, 2],
        ["disabled", membership({ status: "disabled" }), 2],
        ["invited with no open invitation", membership({ status: "invited" }), 3],
        ["another organization's", membership({ organization_id: OTHER_ORG }), 2],
      ] as const) {
        it(`${label}: refused, tried once and read no further`, async () => {
          findMembershipMock.mockResolvedValue(row);
          const res = await ask();
          expect(res.statusCode, res.body).toBe(403);
          expect(errorOf(res).message).toBe(REFUSAL);
          expect(errorOf(res).details).toBeUndefined();
          expect(linkMock).toHaveBeenCalledExactlyOnceWith("test_new_login");
          expect(findMembershipMock).toHaveBeenCalledTimes(reads);
        });
      }
    });
  }

  it("no membership: a login linked at first use is read again and let in", async () => {
    const adjustments = { remove_modules: ["faq"] };
    findMembershipMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(membership({ adjustments }));
    linkMock.mockResolvedValue("linked");
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_new_login" });
    expect(res.statusCode, res.body).toBe(200);
    expect(findMembershipMock).toHaveBeenCalledTimes(2);
    expect((res.json() as { user: { id: string } }).user.id).toBe(MEMBERSHIP_ID);
    // The second read carries the stored access too.
    expect((res.json() as { access: unknown }).access).toMatchObject({
      profile_role: "operator",
      adjustments,
    });
  });

  it("no membership: the login linked at first use accepts the invitation of this organization, by this entry", async () => {
    // Linking accepted nothing: the membership read again is still invited.
    findMembershipMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(membership({ status: "invited" }));
    linkMock.mockResolvedValue("linked");
    acceptMock.mockResolvedValue(true);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_new_login" });
    expect(res.statusCode, res.body).toBe(200);
    expect(acceptMock).toHaveBeenCalledExactlyOnceWith(
      ORG,
      MEMBERSHIP_ID,
      "00000000-0000-7000-8000-000000000aaa",
    );
    expect((res.json() as { access: { status: string } }).access.status).toBe("active");
  });

  it("no membership: linked, but the invitation here is not open any more: refused", async () => {
    // Read once without a person, then invited, and still invited when it is
    // read again after the acceptance that did not happen.
    findMembershipMock.mockResolvedValue(membership({ status: "invited" }));
    findMembershipMock.mockResolvedValueOnce(null);
    linkMock.mockResolvedValue("linked");
    acceptMock.mockResolvedValue(false);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_new_login" });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).message).toBe(REFUSAL);
    expect(findMembershipMock).toHaveBeenCalledTimes(3);
  });

  it("no membership: linked, and no invitation in this organization: refused, nothing accepted", async () => {
    findMembershipMock.mockResolvedValue(null);
    linkMock.mockResolvedValue("linked");
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_new_login" });
    expect(res.statusCode).toBe(403);
    expect(findMembershipMock).toHaveBeenCalledTimes(2);
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it("a membership there skips the linking", async () => {
    await build();
    await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    findMembershipMock.mockResolvedValue(membership({ status: "disabled" }));
    await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(linkMock).not.toHaveBeenCalled();
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it("an invited membership whose invitation is accepted by coming in is let in, active", async () => {
    const adjustments = { remove_modules: ["faq"] };
    findMembershipMock.mockResolvedValue(membership({ status: "invited", adjustments }));
    acceptMock.mockResolvedValue(true);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode, res.body).toBe(200);
    expect(acceptMock).toHaveBeenCalledExactlyOnceWith(
      ORG,
      MEMBERSHIP_ID,
      "00000000-0000-7000-8000-000000000aaa",
    );
    // Active now, with the stored access it was read with.
    expect((res.json() as { access: unknown }).access).toEqual({
      organization_id: ORG,
      role: "operator",
      status: "active",
      profile_role: "operator",
      profile_modules: [{ module: "faq", hidden: ["faq.import"] }],
      adjustments,
    });
  });

  it("an invitation another request of the login accepted a moment ago: read again and let in", async () => {
    // Two requests of the login at once: this one read the membership while
    // it was invited, and the other accepted it first.
    findMembershipMock
      .mockResolvedValueOnce(membership({ status: "invited" }))
      .mockResolvedValueOnce(membership({ status: "active" }));
    acceptMock.mockResolvedValue(false);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode, res.body).toBe(200);
    expect(acceptMock).toHaveBeenCalledOnce();
    expect(findMembershipMock).toHaveBeenCalledTimes(2);
    expect((res.json() as { access: { status: string } }).access.status).toBe("active");
  });

  it("an invitation that is not open, read again and still invited: refused", async () => {
    findMembershipMock.mockResolvedValue(membership({ status: "invited" }));
    acceptMock.mockResolvedValue(false);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).message).toBe(REFUSAL);
    expect(acceptMock).toHaveBeenCalledOnce();
    // Read once more, and no further.
    expect(findMembershipMock).toHaveBeenCalledTimes(2);
  });

  it("an invitation gone between the two reads (cancelled): refused", async () => {
    findMembershipMock
      .mockResolvedValueOnce(membership({ status: "invited" }))
      .mockResolvedValueOnce(null);
    acceptMock.mockResolvedValue(false);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode).toBe(403);
    expect(linkMock).not.toHaveBeenCalled();
  });

  it("an invited membership of another organization is not accepted here", async () => {
    findMembershipMock.mockResolvedValue(
      membership({ status: "invited", organization_id: OTHER_ORG }),
    );
    acceptMock.mockResolvedValue(true);
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode).toBe(403);
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it("the path wins over a different claim, and the membership there decides", async () => {
    findMembershipMock.mockImplementation(async (organizationId) =>
      organizationId === OTHER_ORG ? membership({ organization_id: OTHER_ORG }) : null,
    );
    await build();
    // The claim names ORG, the path OTHER_ORG: the login is a member of OTHER_ORG.
    const ok = await get(pathUrl(OTHER_ORG), { "x-test-clerk-organization": ORG });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as { user: { organization_id: string } }).user.organization_id).toBe(
      OTHER_ORG,
    );
    expect(findMembershipMock).toHaveBeenCalledWith(OTHER_ORG, "test_clerk_user");

    // The claim names OTHER_ORG (a membership there), the path ORG (none): refused.
    const refusedRes = await get(pathUrl(ORG), { "x-test-clerk-organization": OTHER_ORG });
    expect(refusedRes.statusCode).toBe(403);
    expect(errorOf(refusedRes).message).toBe(REFUSAL);
  });

  it("reads the membership of the login named by x-test-clerk-user", async () => {
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-user": "test_second_login" });
    expect(res.statusCode, res.body).toBe(200);
    expect(findMembershipMock).toHaveBeenCalledWith(ORG, "test_second_login");
  });

  it("refuses a path organization that is not a UUID without a read", async () => {
    await build();
    const res = await get(pathUrl("not-an-organization-id"), {
      "x-test-clerk-organization": ORG,
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).message).toBe(REFUSAL);
    expect(findMembershipMock).not.toHaveBeenCalled();
  });

  it("a failed read is a server error: never a pass, never a 403", async () => {
    findMembershipMock.mockRejectedValue(new Error("example database failure"));
    await build();
    const res = await get(pathUrl(ORG), { "x-test-clerk-organization": ORG });
    expect(res.statusCode).toBe(500);
    expect(errorOf(res).code).not.toBe("FORBIDDEN");
    expect(res.body).not.toContain("example database failure");
  });
});

describe("clerk-auth: a route without an organization in the path", () => {
  it("reads the claim's organization and lets an active membership through", async () => {
    await build();
    const res = await get(NO_PATH_URL, { "x-test-clerk-organization": ORG });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { user: { id: string } }).user.id).toBe(MEMBERSHIP_ID);
    expect(findMembershipMock).toHaveBeenCalledWith(ORG, "test_clerk_user");
  });

  it("refuses a disabled membership in the claim's organization", async () => {
    findMembershipMock.mockResolvedValue(membership({ status: "disabled" }));
    await build();
    const res = await get(NO_PATH_URL, { "x-test-clerk-organization": ORG });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).message).toBe(REFUSAL);
  });

  it("refuses a token without the claim with the one 403, without a read", async () => {
    await build();
    const res = await get(NO_PATH_URL, { "x-test-clerk-user": "test_clerk_user" });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN", message: REFUSAL });
    expect(findMembershipMock).not.toHaveBeenCalled();
  });
});
