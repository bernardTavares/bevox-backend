/**
 * Unit test — clerk-auth local user: `req.user` is the login's membership in
 * the organization of its token.
 *
 * Covers:
 *   - a valid login (test seam) with a membership in the token's
 *     organization → `req.user` = `{ id, organization_id, role, email,
 *     name }`, `id` being the membership's id, read by organization and
 *     login id;
 *   - no membership there → `req.user === null` (not a 401);
 *   - `req.auth` (the JWT claims) is left as it is in both cases;
 *   - a failed read does not break the request (fail-open, `req.user = null`);
 *   - a token organization that is not a UUID → `req.user === null`, without
 *     a read.
 *
 * `findLocalUser` (the team repository) is mocked with `vi.mock`: no Postgres
 * and no Redis. Uses the test seam (`TEST_AUTH_BYPASS_ENABLED` and the
 * `x-test-clerk-organization` header).
 */

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LocalUserRow } from "@/modules/team/repository.js";

// Mocked before the plugin is imported: `findLocalUser` is the only part of
// the team repository the plugin uses.
const findLocalUserMock =
  vi.fn<(organizationId: string, clerkUserId: string) => Promise<LocalUserRow | null>>();

vi.mock("@/modules/team/repository.js", () => ({
  findLocalUser: (organizationId: string, clerkUserId: string) =>
    findLocalUserMock(organizationId, clerkUserId),
}));

const TEST_ORG_ID = "00000000-0000-7000-8000-000000000abc";
// The membership's id: the login's author id in the organization.
const MEMBERSHIP_ID = "00000000-0000-7000-8000-000000000def";

const LOCAL_USER: LocalUserRow = {
  id: MEMBERSHIP_ID,
  organization_id: TEST_ORG_ID,
  role: "operator",
  email: "u@example.com",
  name: "Test User",
};

beforeEach(() => {
  findLocalUserMock.mockReset();
  process.env.NODE_ENV = "test";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("clerk-auth local user: the login's membership", () => {
  it("populates req.user from the membership in the token's organization", async () => {
    findLocalUserMock.mockResolvedValue(LOCAL_USER);

    const { default: clerkAuth } = await import("@/plugins/clerk-auth.js");

    const app = Fastify({ logger: false });
    await app.register(clerkAuth);
    app.get("/whoami", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
      auth: req.auth,
      user: req.user,
    }));

    const res = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { "x-test-clerk-organization": TEST_ORG_ID },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { auth: unknown; user: unknown };
    // req.auth (the JWT claims) is left as it is.
    expect(body.auth).toEqual({
      clerk_user_id: "test_clerk_user",
      organization_id: TEST_ORG_ID,
      role: "member",
    });
    // req.user is the membership, its id the login's author id.
    expect(body.user).toEqual(LOCAL_USER);
    expect(findLocalUserMock).toHaveBeenCalledOnce();
    expect(findLocalUserMock).toHaveBeenCalledWith(TEST_ORG_ID, "test_clerk_user");

    await app.close();
  });

  it("sets req.user to null when the login has no membership in the token's organization", async () => {
    findLocalUserMock.mockResolvedValue(null);

    const { default: clerkAuth } = await import("@/plugins/clerk-auth.js");

    const app = Fastify({ logger: false });
    await app.register(clerkAuth);
    app.get("/whoami", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
      auth: req.auth,
      user: req.user,
    }));

    const res = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { "x-test-clerk-organization": TEST_ORG_ID },
    });

    // 200: no membership is not a 401, the Clerk token is valid.
    expect(res.statusCode).toBe(200);
    const body = res.json() as { auth: unknown; user: unknown };
    expect(body.auth).toEqual({
      clerk_user_id: "test_clerk_user",
      organization_id: TEST_ORG_ID,
      role: "member",
    });
    expect(body.user).toBeNull();

    await app.close();
  });

  it("fails open (req.user = null) when the seam query throws — does NOT 500", async () => {
    findLocalUserMock.mockRejectedValue(new Error("db down"));

    const { default: clerkAuth } = await import("@/plugins/clerk-auth.js");

    const app = Fastify({ logger: false });
    await app.register(clerkAuth);
    app.get("/whoami", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
      auth: req.auth,
      user: req.user,
    }));

    const res = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { "x-test-clerk-organization": TEST_ORG_ID },
    });

    // Fail-open: a database outage must not 500 a request with a valid login.
    expect(res.statusCode).toBe(200);
    const body = res.json() as { auth: unknown; user: unknown };
    expect(body.user).toBeNull();
    expect(body.auth).toEqual({
      clerk_user_id: "test_clerk_user",
      organization_id: TEST_ORG_ID,
      role: "member",
    });

    await app.close();
  });

  it("sets req.user to null without a read when the token's organization is not a UUID", async () => {
    findLocalUserMock.mockResolvedValue(LOCAL_USER);

    const { default: clerkAuth } = await import("@/plugins/clerk-auth.js");

    const app = Fastify({ logger: false });
    await app.register(clerkAuth);
    app.get("/whoami", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
      user: req.user,
    }));

    const res = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { "x-test-clerk-organization": "not-an-organization-id" },
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { user: unknown }).user).toBeNull();
    expect(findLocalUserMock).not.toHaveBeenCalled();

    await app.close();
  });
});
