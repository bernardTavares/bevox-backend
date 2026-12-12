/**
 * Unit test — the organization role guard (`app.requireOrganizationRole()`)
 * and the order of roles (`roleAtLeast`).
 *
 * No database: the login's access is read through a test function
 * (`readLoginAccess`), and the auth repository is mocked so that the plugin's
 * default lookup can be observed. Most cases set `req.orgActor` (and
 * `req.auth`) with a stub preHandler in front of the guard, so each kind of
 * actor is tested on its own; one case runs the real actor and scope guards
 * through the login's test seam.
 */
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import clerkAuth from "@/plugins/clerk-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import organizationActor, { type OrgActor } from "@/plugins/organization-actor.js";
import organizationRole, {
  ORGANIZATION_ROLES,
  roleAtLeast,
  type LoginAccess,
  type OrganizationRole,
  type OrganizationRoleOptions,
} from "@/plugins/organization-role.js";
import organizationScope from "@/plugins/organization-scope.js";

const { defaultLookupMock } = vi.hoisted(() => ({
  defaultLookupMock: vi.fn<(clerkUserId: string) => Promise<LoginAccess | null>>(),
}));

vi.mock("@/modules/auth/repository.js", () => ({
  findUserByClerkUserId: async () => null,
  findLoginAccessByClerkUserId: (clerkUserId: string) => defaultLookupMock(clerkUserId),
}));

const ORG = "01890000-0000-7000-8000-000000000001";
const OTHER_ORG = "01890000-0000-7000-8000-000000000002";
const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const PERSON_ID = "01890000-0000-7000-8000-0000000000b1";
const USER_ID = "01890000-0000-7000-8000-0000000000c1";
const CLERK_USER = "test_clerk_user_example";

const URL = `/api/v1/organizations/${ORG}/role-check`;

/** What the stub preHandler puts on the request before the guard runs. */
let actor: OrgActor | undefined;
let auth: { clerk_user_id: string; organization_id: string; role: string } | undefined;

let app: FastifyInstance | null = null;

const lookup = vi.fn<(clerkUserId: string) => Promise<LoginAccess | null>>();

beforeEach(() => {
  actor = undefined;
  auth = undefined;
  lookup.mockReset();
  lookup.mockResolvedValue(null);
  defaultLookupMock.mockReset();
  defaultLookupMock.mockResolvedValue(null);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", "");
  vi.stubEnv("EMBED_SERVICE_SECRET", "");
  vi.stubEnv("CLERK_JWKS_URL", "");
  vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "");
  __resetEnvCacheForTests();
});

afterEach(async () => {
  await app?.close();
  app = null;
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

async function build(
  opts: OrganizationRoleOptions = { readLoginAccess: lookup },
): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(clerkAuth);
  await app.register(organizationActor);
  await app.register(organizationScope, { readStatus: async () => "active" });
  await app.register(organizationRole, opts);
  app.get(
    "/api/v1/organizations/:organization_id/role-check",
    {
      preHandler: [
        async (req) => {
          if (actor) req.orgActor = actor;
          if (auth) req.auth = auth;
        },
        app.requireOrganizationRole({ minimum: "operator", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole ?? null }),
  );
  app.get(
    "/api/v1/organizations/:organization_id/real-check",
    {
      preHandler: [
        app.requireOrganizationActor(),
        app.requireOrganizationScope(),
        app.requireOrganizationRole({ minimum: "admin", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole ?? null }),
  );
  await app.ready();
  return app;
}

function get(url = URL, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  if (!app) throw new Error("build() first");
  return app.inject({ method: "GET", url, headers });
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

function errorOf(res: LightMyRequestResponse): ErrorBody["error"] {
  return (res.json() as ErrorBody).error;
}

function asLogin(role = "member"): void {
  actor = { kind: "bevox_user", organization_id: ORG, role, actor_id: USER_ID };
  auth = { clerk_user_id: CLERK_USER, organization_id: ORG, role };
}

/** A partner's person; `modules: null` leaves the token's module list out. */
function asPerson(role: string, modules: string[] | null = ["faq", "agenda"]): void {
  actor = {
    kind: "partner_person",
    organization_id: ORG,
    role,
    actor_id: PERSON_ID,
    partner_id: PARTNER_ID,
    ...(modules === null ? {} : { modules }),
  };
}

function access(role: OrganizationRole, over: Partial<LoginAccess> = {}): LoginAccess {
  return { organization_id: ORG, role, status: "active", ...over };
}

// ----- roleAtLeast -----

describe("roleAtLeast", () => {
  it("orders the four roles: professional_viewer < operator < admin < owner", () => {
    expect(ORGANIZATION_ROLES).toEqual(["professional_viewer", "operator", "admin", "owner"]);
  });

  for (const [i, role] of ORGANIZATION_ROLES.entries()) {
    for (const [j, minimum] of ORGANIZATION_ROLES.entries()) {
      it(`${role} against ${minimum}: ${i >= j}`, () => {
        expect(roleAtLeast(role, minimum)).toBe(i >= j);
      });
    }
  }

  it("an unknown role, an empty one or a partner is below every minimum", () => {
    for (const minimum of ORGANIZATION_ROLES) {
      for (const role of ["member", "", "partner", "OWNER", " owner", "bevox_admin"]) {
        expect(roleAtLeast(role, minimum), `${JSON.stringify(role)} vs ${minimum}`).toBe(false);
      }
    }
  });
});

// ----- the guard -----

describe("requireOrganizationRole — no actor", () => {
  it("401 when the actor guard did not run", async () => {
    await build();
    const res = await get();
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses a minimum that is not a role when the route is declared", async () => {
    app = Fastify({ logger: false });
    await app.register(clerkAuth);
    await app.register(organizationActor);
    await app.register(organizationRole, { readLoginAccess: lookup });
    await app.ready();
    const a = app;
    expect(() =>
      a.requireOrganizationRole({ minimum: "member" as OrganizationRole, module: "faq" }),
    ).toThrow();
  });
});

describe("requireOrganizationRole — a partner key", () => {
  it("passes with the role partner, without reading any login", async () => {
    actor = {
      kind: "partner",
      organization_id: ORG,
      role: "",
      actor_id: PARTNER_ID,
      partner_id: PARTNER_ID,
      credential_prefix: "exampleprefix",
    };
    await build();
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "partner" });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("requireOrganizationRole — a partner's person", () => {
  for (const role of ["operator", "admin", "owner"] as const) {
    it(`passes with the module and the role ${role}, with the token's role`, async () => {
      asPerson(role);
      await build();
      const res = await get();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role });
      expect(lookup).not.toHaveBeenCalled();
    });
  }

  it("403 without the module, naming it", async () => {
    asPerson("owner", ["agenda"]);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("403 when the token has no module list", async () => {
    asPerson("owner", null);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("the module is checked before the role", async () => {
    asPerson("professional_viewer", []);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("403 when the role is below the minimum, naming the role required", async () => {
    asPerson("professional_viewer");
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });

  it("403 for a role the guard does not know", async () => {
    asPerson("member");
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });
});

describe("requireOrganizationRole — a Bevox login", () => {
  for (const role of ["operator", "admin", "owner"] as const) {
    it(`passes with the organization's role ${role}, read by the login id`, async () => {
      asLogin();
      lookup.mockResolvedValue(access(role));
      await build();
      const res = await get();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(CLERK_USER);
    });
  }

  it("403 for professional_viewer, naming the role required", async () => {
    asLogin();
    lookup.mockResolvedValue(access("professional_viewer"));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });

  it("the login token's role is not the organization role", async () => {
    asLogin("owner");
    lookup.mockResolvedValue(access("professional_viewer"));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
  });

  it("403 when the login has no row", async () => {
    asLogin();
    lookup.mockResolvedValue(null);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  it("403 when the row belongs to another organization, whatever its role", async () => {
    asLogin();
    lookup.mockResolvedValue(access("owner", { organization_id: OTHER_ORG }));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 when the row's status is ${status}, whatever its role`, async () => {
      asLogin();
      lookup.mockResolvedValue(access("owner", { status }));
      await build();
      const res = await get();
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
    });
  }

  it("401 when the login left no login id on the request", async () => {
    actor = { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: null };
    await build();
    const res = await get();
    expect(res.statusCode).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a failed lookup is a server error, never a permission", async () => {
    asLogin();
    lookup.mockRejectedValue(new Error("example database failure"));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(500);
    expect(errorOf(res).code).not.toBe("FORBIDDEN");
  });

  it("by default reads through the auth repository", async () => {
    asLogin();
    defaultLookupMock.mockResolvedValue(access("admin"));
    await build({});
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
    expect(defaultLookupMock).toHaveBeenCalledWith(CLERK_USER);
  });
});

describe("requireOrganizationRole — after the real actor and scope guards", () => {
  it("a login through the test seam: the row's role decides", async () => {
    vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "true");
    await build();
    const url = `/api/v1/organizations/${ORG}/real-check`;
    const headers = { "x-test-clerk-organization": ORG };

    lookup.mockResolvedValue(access("admin"));
    const ok = await get(url, headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ role: "admin" });
    expect(lookup).toHaveBeenCalledWith("test_clerk_user");

    lookup.mockResolvedValue(access("operator"));
    const low = await get(url, headers);
    expect(low.statusCode).toBe(403);
    expect(errorOf(low).details).toEqual({ required_role: "admin" });
  });

  it("no credentials: 401 from the actor guard, the role guard never reads", async () => {
    await build();
    const res = await get(`/api/v1/organizations/${ORG}/real-check`);
    expect(res.statusCode).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });
});
