import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import Fastify, { type FastifyRequest } from "fastify";
import organizationScope from "@/plugins/organization-scope.js";

/** The status read of the cases that are not about the status: no database. */
const activeStatus = async (): Promise<string | null> => "active";

/**
 * Test seam contract: the `x-test-claim-organization` header is honored
 * ONLY when the explicit feature flag `TEST_AUTH_BYPASS_ENABLED=true`
 * is set. NODE_ENV=test alone (the default for vitest) is NOT sufficient
 * — finding `test-seam-auth-bypass-on-nodeenv-test`.
 */
describe("organization-scope guard", () => {
  const originalFlag = process.env.TEST_AUTH_BYPASS_ENABLED;

  beforeEach(() => {
    // Each test sets the flag explicitly so coverage is deliberate.
    delete process.env.TEST_AUTH_BYPASS_ENABLED;
  });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.TEST_AUTH_BYPASS_ENABLED;
    } else {
      process.env.TEST_AUTH_BYPASS_ENABLED = originalFlag;
    }
  });

  it("403 when path :organization_id != token claim (flag enabled)", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
      headers: { "x-test-claim-organization": "00000000-0000-7000-8000-000000000002" },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("200 + decorates request.organizationId when path :organization_id == token claim (flag enabled)", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async (req) => ({ org: req.organizationId }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
      headers: { "x-test-claim-organization": "00000000-0000-7000-8000-000000000001" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ org: "00000000-0000-7000-8000-000000000001" });
    await app.close();
  });

  it("401 when no authenticated principal is present", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "true";
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  // Defense-in-depth: with the flag unset, the header MUST be ignored,
  // even when NODE_ENV=test (vitest default). The plugin must respond
  // 401 UNAUTHENTICATED — never inject a synthetic principal.
  it("401 when flag is UNSET, even with x-test-claim-organization header set", async () => {
    // Vitest runs with NODE_ENV=test by default; the flag is deleted in beforeEach.
    expect(process.env.TEST_AUTH_BYPASS_ENABLED).toBeUndefined();
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
      headers: { "x-test-claim-organization": "00000000-0000-7000-8000-000000000001" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("401 when flag is explicitly set to 'false', even with header set", async () => {
    process.env.TEST_AUTH_BYPASS_ENABLED = "false";
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
      headers: { "x-test-claim-organization": "00000000-0000-7000-8000-000000000001" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  // Truthy aliases: the flag parser accepts "true", "1", "yes" (lowercased).
  it.each([
    ["1", 200],
    ["yes", 200],
    ["TRUE", 200],
    ["", 401],
    ["0", 401],
    ["no", 401],
    ["enabled", 401],
  ])("flag=%j yields HTTP %i", async (flagValue, expectedStatus) => {
    process.env.TEST_AUTH_BYPASS_ENABLED = flagValue;
    const app = Fastify();
    await app.register(organizationScope, { readStatus: activeStatus });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/00000000-0000-7000-8000-000000000001/x",
      headers: { "x-test-claim-organization": "00000000-0000-7000-8000-000000000001" },
    });
    expect(res.statusCode).toBe(expectedStatus);
    await app.close();
  });
});

/**
 * The organization's status, read after the guard knows which organization
 * the request is for and that the caller may reach it. A disabled
 * organization is closed to every kind of caller; a suspended one stays open.
 */
describe("organization-scope guard — the organization's status", () => {
  const ORG = "00000000-0000-7000-8000-000000000001";
  const OTHER = "00000000-0000-7000-8000-000000000002";

  type Caller = "login" | "partner_person" | "staff_impersonating";

  /** Sets the principal the way each auth plugin would, for the claimed organization. */
  function setPrincipal(req: FastifyRequest, caller: Caller, organizationId: string): void {
    if (caller === "login") {
      // As the login guard leaves it: the token's claims, and the active
      // membership it admitted the login with (its organization is the one
      // the scope guard compares with the path).
      req.auth = { clerk_user_id: "user_test", role: "operator" };
      req.user = {
        id: "00000000-0000-7000-8000-0000000000d1",
        organization_id: organizationId,
        role: "operator",
        email: null,
        name: "Test User",
      };
    } else if (caller === "partner_person") {
      req.orgActor = {
        kind: "partner_person",
        organization_id: organizationId,
        role: "operator",
        actor_id: "00000000-0000-7000-8000-0000000000b1",
        partner_id: "00000000-0000-7000-8000-0000000000a1",
        modules: ["agenda"],
      };
    } else {
      req.staff = {
        staff_id: "00000000-0000-7000-8000-0000000000c1",
        role: "bevox_support",
        impersonation_id: organizationId,
      };
    }
  }

  async function call(
    caller: Caller,
    status: string | null,
    opts: { claim?: string; path?: string } = {},
  ) {
    const readStatus = vi.fn(async (_organizationId: string) => status);
    const app = Fastify();
    await app.register(organizationScope, { readStatus });
    app.addHook("onRequest", async (req) => setPrincipal(req, caller, opts.claim ?? ORG));
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async (req) => ({ org: req.organizationId }),
    );
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/organizations/${opts.path ?? ORG}/x`,
    });
    await app.close();
    return { res, readStatus };
  }

  const CALLERS: Caller[] = ["login", "partner_person", "staff_impersonating"];

  it.each(CALLERS)("403 ORGANIZATION_DISABLED for a %s of a disabled organization", async (c) => {
    const { res, readStatus } = await call(c, "disabled");
    expect(res.statusCode).toBe(403);
    const body = res.json() as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe("ORGANIZATION_DISABLED");
    expect(body.error.details).toEqual({ organization_id: ORG });
    expect(readStatus).toHaveBeenCalledWith(ORG);
  });

  it.each(CALLERS.flatMap((c) => [[c, "active"] as const, [c, "suspended"] as const]))(
    "lets a %s of an organization that is %s through",
    async (c, status) => {
      const { res } = await call(c, status);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ org: ORG });
    },
  );

  it("does not read the status when the caller's organization is not the path's", async () => {
    const { res, readStatus } = await call("login", "disabled", { claim: OTHER });
    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe("FORBIDDEN");
    expect(readStatus).not.toHaveBeenCalled();
  });

  it("a login without an admitted membership has no organization: 401, fail closed", async () => {
    const readStatus = vi.fn(async (_organizationId: string) => "active");
    const app = Fastify();
    await app.register(organizationScope, { readStatus });
    app.addHook("onRequest", async (req) => {
      // A token claim alone is no longer an organization for the scope guard.
      req.auth = { clerk_user_id: "user_test", organization_id: ORG, role: "operator" };
    });
    app.get(
      "/api/v1/organizations/:organization_id/x",
      { preHandler: [app.requireOrganizationScope()] },
      async () => ({ ok: true }),
    );
    const res = await app.inject({ method: "GET", url: `/api/v1/organizations/${ORG}/x` });
    await app.close();
    expect(res.statusCode).toBe(401);
    expect(readStatus).not.toHaveBeenCalled();
  });

  it("answers an organization that does not exist as before: it goes on to the route", async () => {
    const { res } = await call("login", null);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ org: ORG });
  });
});
