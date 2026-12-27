/**
 * Unit test — the organization role guard (`app.requireOrganizationRole()`)
 * and the order of roles (`roleAtLeast`).
 *
 * No database: the login's membership and a partner's person's stored access
 * are read through test functions (`readLoginAccess`,
 * `readPartnerPersonAccess`), and the team repository is mocked so that the
 * plugin's default lookups can be observed (the check of a stored access,
 * `readStoredAccess`, is the real one). Most cases set `req.orgActor` (and
 * `req.auth`) with a stub preHandler in front of the guard, so each kind of
 * actor is tested on its own; one case runs the real actor and scope guards
 * through the login's test seam.
 */
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import { signEmbedAccessToken } from "@/modules/embed/access-token.js";
import clerkAuth from "@/plugins/clerk-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import organizationActor, { type OrgActor } from "@/plugins/organization-actor.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { AccessAdjustments } from "@/modules/team/access.js";
import type * as TeamRepository from "@/modules/team/repository.js";
import organizationRole, {
  ORGANIZATION_ROLES,
  roleAtLeast,
  type LoginAccess,
  type OrganizationRole,
  type OrganizationRoleOptions,
  type PartnerPersonAccess,
} from "@/plugins/organization-role.js";
import organizationScope from "@/plugins/organization-scope.js";

type LoginLookup = (organizationId: string, clerkUserId: string) => Promise<LoginAccess | null>;
type PersonLookup = (
  organizationId: string,
  partnerPersonId: string,
  partnerId: string,
) => Promise<PartnerPersonAccess | null>;

const { defaultLookupMock, defaultPersonLookupMock } = vi.hoisted(() => ({
  defaultLookupMock: vi.fn<(organizationId: string, clerkUserId: string) => Promise<unknown>>(),
  defaultPersonLookupMock:
    vi.fn<
      (organizationId: string, partnerPersonId: string, partnerId: string) => Promise<unknown>
    >(),
}));

vi.mock("@/modules/team/repository.js", async (importOriginal) => ({
  readStoredAccess: (await importOriginal<typeof TeamRepository>()).readStoredAccess,
  findLocalUser: async () => null,
  findMembershipWithProfileByClerkUser: (organizationId: string, clerkUserId: string) =>
    defaultLookupMock(organizationId, clerkUserId),
  findPartnerPersonAccess: (organizationId: string, partnerPersonId: string, partnerId: string) =>
    defaultPersonLookupMock(organizationId, partnerPersonId, partnerId),
}));

const ORG = "01890000-0000-7000-8000-000000000001";
const OTHER_ORG = "01890000-0000-7000-8000-000000000002";
const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const PERSON_ID = "01890000-0000-7000-8000-0000000000b1";
const USER_ID = "01890000-0000-7000-8000-0000000000c1";
const CLERK_USER = "test_clerk_user_example";

const URL = `/api/v1/organizations/${ORG}/role-check`;
const ADMIN_URL = `/api/v1/organizations/${ORG}/admin-check`;
/** A route of no module (`module: null`), as the team's `GET /me`, with the minimum operator. */
const NO_MODULE_URL = `/api/v1/organizations/${ORG}/no-module-check`;

/** What the stub preHandler puts on the request before the guard runs. */
let actor: OrgActor | undefined;
let auth: { clerk_user_id: string; organization_id: string; role: string } | undefined;
/** What the login guard would have kept on the request. */
let kept: LoginAccess | undefined;

let app: FastifyInstance | null = null;

const lookup = vi.fn<LoginLookup>();
const personLookup = vi.fn<PersonLookup>();

/** The stored access of a partner's person: a platform profile, adjustments, a status. */
function stored(
  profileKey: "owner" | "admin" | "reception" | "professional",
  over: { status?: PartnerPersonAccess["status"]; adjustments?: AccessAdjustments } = {},
): PartnerPersonAccess {
  const profile = PLATFORM_PROFILES.find((p) => p.key === profileKey)!;
  return {
    membership_id: "01890000-0000-7000-8000-0000000000d1",
    status: over.status ?? "active",
    profile: { role: profile.role, modules: profile.modules.map((m) => ({ ...m })) },
    adjustments: over.adjustments ?? {},
  };
}

beforeEach(() => {
  actor = undefined;
  auth = undefined;
  kept = undefined;
  lookup.mockReset();
  lookup.mockResolvedValue(null);
  personLookup.mockReset();
  personLookup.mockResolvedValue(stored("owner"));
  defaultLookupMock.mockReset();
  defaultLookupMock.mockResolvedValue(null);
  defaultPersonLookupMock.mockReset();
  defaultPersonLookupMock.mockResolvedValue(null);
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
  opts: OrganizationRoleOptions = {
    readLoginAccess: lookup,
    readPartnerPersonAccess: personLookup,
  },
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
          if (kept) req.loginAccess = kept;
        },
        app.requireOrganizationRole({ minimum: "operator", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole ?? null }),
  );
  app.get(
    "/api/v1/organizations/:organization_id/admin-check",
    {
      preHandler: [
        async (req) => {
          if (actor) req.orgActor = actor;
          if (auth) req.auth = auth;
          if (kept) req.loginAccess = kept;
        },
        app.requireOrganizationRole({ minimum: "admin", module: "faq" }),
      ],
    },
    async (req) => ({ role: req.orgRole ?? null }),
  );
  app.get(
    "/api/v1/organizations/:organization_id/no-module-check",
    {
      preHandler: [
        async (req) => {
          if (actor) req.orgActor = actor;
          if (auth) req.auth = auth;
          if (kept) req.loginAccess = kept;
        },
        app.requireOrganizationRole({ minimum: "operator", module: null }),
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

/** The stored access of a role's platform profile, without adjustments, as the database gives it. */
function storedOf(
  role: OrganizationRole,
): Pick<LoginAccess, "profile_role" | "profile_modules" | "adjustments"> {
  const profile = PLATFORM_PROFILES.find((p) => p.role === role)!;
  return { profile_role: profile.role, profile_modules: profile.modules, adjustments: {} };
}

/** A login's membership with the role, and that role's platform profile. */
function access(role: OrganizationRole, over: Partial<LoginAccess> = {}): LoginAccess {
  return { organization_id: ORG, role, status: "active", ...storedOf(role), ...over };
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
    await app.register(organizationRole, {
      readLoginAccess: lookup,
      readPartnerPersonAccess: personLookup,
    });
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
    expect(personLookup).not.toHaveBeenCalled();
  });
});

describe("requireOrganizationRole — a partner's person", () => {
  for (const role of ["operator", "admin", "owner"] as const) {
    it(`passes with the module and the role ${role}, the token's role under an owner's access`, async () => {
      asPerson(role);
      await build();
      const res = await get();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role });
      expect(lookup).not.toHaveBeenCalled();
      expect(personLookup).toHaveBeenCalledTimes(1);
      expect(personLookup).toHaveBeenCalledWith(ORG, PERSON_ID, PARTNER_ID);
    });
  }

  it("403 without the module in the token, naming it", async () => {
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

  it("a role too low for the module loses the module: 403 naming the module", async () => {
    // The FAQ's minimum role is operator: a professional_viewer never has it.
    asPerson("professional_viewer");
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("403 when the role is below the minimum, naming the role required", async () => {
    asPerson("operator");
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toEqual({ required_role: "admin" });
  });

  it("403 for a role the guard does not know", async () => {
    asPerson("member");
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });

  it("403 when the person has no stored access (no row or no membership)", async () => {
    asPerson("owner");
    personLookup.mockResolvedValue(null);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(errorOf(res).details).toBeUndefined();
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 when the membership is ${status}, whatever the token asks`, async () => {
      asPerson("owner");
      personLookup.mockResolvedValue(stored("owner", { status }));
      await build();
      const res = await get();
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
      expect(errorOf(res).details).toBeUndefined();
    });
  }

  it("403 naming the module when the stored access lost it, though the token still asks for it", async () => {
    asPerson("owner", ["faq", "diagnostic"]);
    personLookup.mockResolvedValue(stored("owner", { adjustments: { remove_modules: ["faq"] } }));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("a token asking a higher role than stored gets the stored one", async () => {
    // Stored: reception (operator). Asked: owner.
    asPerson("owner");
    personLookup.mockResolvedValue(stored("reception"));
    await build();
    const ok = await get();
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ role: "operator" });

    const refused = await get(ADMIN_URL);
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused).details).toEqual({ required_role: "admin" });
  });

  it("a token asking a lower role than stored gets the one asked", async () => {
    asPerson("operator");
    personLookup.mockResolvedValue(stored("owner"));
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "admin" });
  });

  it("the stored adjustments count: a role raised by the membership's adjustments", async () => {
    asPerson("owner");
    personLookup.mockResolvedValue(stored("reception", { adjustments: { role: "admin" } }));
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
  });

  it("a failed read is a server error, never a permission", async () => {
    asPerson("owner");
    personLookup.mockRejectedValue(new Error("example database failure"));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(500);
    expect(errorOf(res).code).not.toBe("FORBIDDEN");
  });

  it("by default reads through the team repository", async () => {
    asPerson("admin");
    defaultPersonLookupMock.mockResolvedValue(stored("admin"));
    await build({});
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
    expect(defaultPersonLookupMock).toHaveBeenCalledWith(ORG, PERSON_ID, PARTNER_ID);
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
      expect(lookup).toHaveBeenCalledWith(ORG, CLERK_USER);
      expect(personLookup).not.toHaveBeenCalled();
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

  it("403 when the login has no membership in the organization", async () => {
    asLogin();
    lookup.mockResolvedValue(null);
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  it("403 when the membership read belongs to another organization, whatever its role", async () => {
    asLogin();
    lookup.mockResolvedValue(access("owner", { organization_id: OTHER_ORG }));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`403 when the membership's status is ${status}, whatever its role`, async () => {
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

  it("by default reads through the team repository", async () => {
    asLogin();
    defaultLookupMock.mockResolvedValue(access("admin"));
    await build({});
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
    expect(defaultLookupMock).toHaveBeenCalledWith(ORG, CLERK_USER);
  });
});

/** Stored accesses that cannot be read: each one a server error on a module's route. */
const UNREADABLE: Array<[string, Partial<LoginAccess>]> = [
  ["an adjustment the schema does not know", { adjustments: { unknown_key: true } }],
  ["an adjustment naming an unknown module", { adjustments: { add_modules: ["not_a_module"] } }],
  ["an adjustment naming an unknown part", { adjustments: { hide: ["faq.not_a_part"] } }],
  ["no adjustments at all", { adjustments: undefined }],
  ["modules that are not a list", { profile_modules: { faq: true } }],
  ["a profile role that is not a role", { profile_role: "member" }],
];

describe("requireOrganizationRole — a Bevox login and the route's module", () => {
  const WITHOUT_FAQ = { adjustments: { remove_modules: ["faq"] } };

  it("403 naming only the module, when the role is enough and the module was taken out", async () => {
    asLogin();
    lookup.mockResolvedValue(access("admin", WITHOUT_FAQ));
    await build();
    for (const url of [URL, ADMIN_URL]) {
      const res = await get(url);
      expect(res.statusCode, res.body).toBe(403);
      expect(errorOf(res).code).toBe("FORBIDDEN");
      expect(errorOf(res).message).toBe("This module was not given to this person");
      expect(errorOf(res).details).toEqual({ module: "faq" });
    }
  });

  it("403 naming the module when the profile does not have it, even for an owner", async () => {
    asLogin();
    lookup.mockResolvedValue(
      access("owner", { profile_modules: [{ module: "team", hidden: [] }] }),
    );
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("passes when an adjustment gives the module the profile does not have", async () => {
    asLogin();
    lookup.mockResolvedValue(
      access("admin", { profile_modules: [], adjustments: { add_modules: ["faq"] } }),
    );
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
  });

  it("a hidden part takes no module away", async () => {
    asLogin();
    lookup.mockResolvedValue(access("admin", { adjustments: { hide: ["faq.import"] } }));
    await build();
    expect((await get()).statusCode).toBe(200);
  });

  for (const [label, over] of [
    ["with the module", {}],
    ["without the module", WITHOUT_FAQ],
  ] as const) {
    it(`the role is checked first: below the minimum ${label}, only required_role`, async () => {
      asLogin();
      lookup.mockResolvedValue(access("operator", over));
      await build();
      const res = await get(ADMIN_URL);
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).details).toEqual({ required_role: "admin" });
    });
  }

  it("the role checked is the membership's; the module follows the profile's role", async () => {
    // Stored apart: the membership says admin, the profile professional_viewer,
    // which does not reach the module's own minimum. The narrower one counts.
    asLogin();
    lookup.mockResolvedValue(access("admin", { profile_role: "professional_viewer" }));
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
  });

  it("a module the catalog does not know, stored in the profile, is left out and stops nothing", async () => {
    asLogin();
    lookup.mockResolvedValue(
      access("admin", {
        profile_modules: [
          { module: "not_a_module", hidden: [] },
          { module: "faq", hidden: [] },
        ],
      }),
    );
    await build();
    expect((await get()).statusCode).toBe(200);
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`a membership that is ${status} is refused before the role and the module, without a reason`, async () => {
      asLogin();
      lookup.mockResolvedValue(access("professional_viewer", { status, ...WITHOUT_FAQ }));
      await build();
      const res = await get();
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).details).toBeUndefined();
    });
  }

  for (const [label, over] of UNREADABLE) {
    it(`a stored access with ${label} is a server error: never a pass, never a 403`, async () => {
      asLogin();
      lookup.mockResolvedValue(access("owner", over));
      await build();
      const res = await get();
      expect(res.statusCode, res.body).toBe(500);
      expect(errorOf(res).code).toBe("INTERNAL");
    });

    it(`a route of no module does not look at it: ${label}`, async () => {
      asLogin();
      lookup.mockResolvedValue(access("operator", over));
      await build();
      const res = await get(NO_MODULE_URL);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ role: "operator" });
    });
  }

  it("a role below the minimum is a 403 even when the stored access cannot be read", async () => {
    asLogin();
    lookup.mockResolvedValue(access("operator", { adjustments: { unknown_key: true } }));
    await build();
    const res = await get(ADMIN_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "admin" });
  });

  it("a route of no module checks the role only, whatever the modules", async () => {
    asLogin();
    lookup.mockResolvedValue(access("operator", { profile_modules: [] }));
    await build();
    expect((await get(NO_MODULE_URL)).statusCode).toBe(200);

    lookup.mockResolvedValue(access("professional_viewer", { profile_modules: [] }));
    const low = await get(NO_MODULE_URL);
    expect(low.statusCode).toBe(403);
    expect(errorOf(low).details).toEqual({ required_role: "operator" });
  });

  it("what the login guard kept is reused when it is the actor's organization", async () => {
    asLogin();
    kept = access("admin", WITHOUT_FAQ);
    lookup.mockResolvedValue(access("admin"));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("what was kept of another organization is not used: this one's is read", async () => {
    asLogin();
    kept = access("owner", { organization_id: OTHER_ORG });
    lookup.mockResolvedValue(access("admin", WITHOUT_FAQ));
    await build();
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ module: "faq" });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(ORG, CLERK_USER);
  });
});

/** The login's membership as the team repository reads it (the login guard's read). */
function membershipRow(role: OrganizationRole, status: LoginAccess["status"] = "active") {
  return {
    membership_id: USER_ID,
    person_id: "01890000-0000-7000-8000-0000000000e1",
    organization_id: ORG,
    role,
    status,
    profile_id: "01890000-0000-7000-8000-0000000000f1",
    ...storedOf(role),
    name: "Test User",
    email: null,
  };
}

describe("requireOrganizationRole — after the real actor and scope guards", () => {
  it("a login through the test seam: the membership's role decides, read once per request", async () => {
    vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "true");
    await build();
    const url = `/api/v1/organizations/${ORG}/real-check`;
    const headers = { "x-test-clerk-user": "test_clerk_user" };

    defaultLookupMock.mockResolvedValue(membershipRow("admin"));
    const ok = await get(url, headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ role: "admin" });
    // One read: the login guard's, which the role guard reuses.
    expect(defaultLookupMock).toHaveBeenCalledTimes(1);
    expect(defaultLookupMock).toHaveBeenCalledWith(ORG, "test_clerk_user");
    expect(lookup).not.toHaveBeenCalled();

    defaultLookupMock.mockResolvedValue(membershipRow("operator"));
    const low = await get(url, headers);
    expect(low.statusCode).toBe(403);
    expect(errorOf(low).details).toEqual({ required_role: "admin" });
    expect(defaultLookupMock).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();

    // The same read carries the profile and the adjustments: the module is
    // checked without another one.
    defaultLookupMock.mockResolvedValue({
      ...membershipRow("admin"),
      adjustments: { remove_modules: ["faq"] },
    });
    const without = await get(url, headers);
    expect(without.statusCode).toBe(403);
    expect(errorOf(without).details).toEqual({ module: "faq" });
    expect(defaultLookupMock).toHaveBeenCalledTimes(3);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a login with a disabled membership is refused by the login guard, the same 403", async () => {
    vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "true");
    await build();
    defaultLookupMock.mockResolvedValue(membershipRow("owner", "disabled"));
    const res = await get(`/api/v1/organizations/${ORG}/real-check`, {
      "x-test-clerk-user": "test_clerk_user",
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).message).toBe("The login has no active access to this organization");
    expect(errorOf(res).details).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a partner's person: the actor guard's read is the only one", async () => {
    vi.stubEnv("EMBED_JWT_SECRET", "test-embed-jwt-secret-not-a-real-one-000");
    vi.stubEnv("EMBED_SERVICE_SECRET", "test-embed-service-secret-not-real-0000");
    __resetEnvCacheForTests();
    defaultPersonLookupMock.mockResolvedValue(stored("admin"));
    await build();
    const { token } = await signEmbedAccessToken({
      person_id: PERSON_ID,
      partner_id: PARTNER_ID,
      organization_id: ORG,
      role: "admin",
      modules: ["faq"],
    });
    const res = await get(`/api/v1/organizations/${ORG}/real-check`, {
      authorization: `Bearer ${token}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "admin" });
    expect(defaultPersonLookupMock).toHaveBeenCalledTimes(1);
    expect(defaultPersonLookupMock).toHaveBeenCalledWith(ORG, PERSON_ID, PARTNER_ID);
    expect(personLookup).not.toHaveBeenCalled();
  });

  it("no credentials: 401 from the actor guard, the role guard never reads", async () => {
    await build();
    const res = await get(`/api/v1/organizations/${ORG}/real-check`);
    expect(res.statusCode).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("requireOrganizationRole — a route of no module (module: null)", () => {
  it("a partner's person passes without any module, by its role", async () => {
    asPerson("owner", []);
    await build();
    const res = await get(NO_MODULE_URL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "owner" });
  });

  it("a token with no module list passes too", async () => {
    asPerson("operator", null);
    await build();
    const res = await get(NO_MODULE_URL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "operator" });
  });

  it("the role is still checked: below the minimum is 403 naming the role, not a module", async () => {
    asPerson("professional_viewer", []);
    await build();
    const res = await get(NO_MODULE_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toEqual({ required_role: "operator" });
  });

  it("a stored access that is not active is still refused", async () => {
    asPerson("owner", []);
    personLookup.mockResolvedValue(stored("owner", { status: "disabled" }));
    await build();
    const res = await get(NO_MODULE_URL);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).details).toBeUndefined();
  });

  it("a login passes by its organization role", async () => {
    asLogin();
    lookup.mockResolvedValue(access("operator"));
    await build();
    const res = await get(NO_MODULE_URL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ role: "operator" });
  });

  it("only null says no module: an empty module is still refused when the route is declared", async () => {
    await build();
    const a = app!;
    expect(() => a.requireOrganizationRole({ minimum: "operator", module: "" })).toThrow();
    expect(() =>
      a.requireOrganizationRole({ minimum: "operator", module: undefined as unknown as null }),
    ).toThrow();
    expect(() => a.requireOrganizationRole({ minimum: "operator", module: null })).not.toThrow();
  });
});
