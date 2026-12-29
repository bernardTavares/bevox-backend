/**
 * Unit test — the organization actor guard (`app.requireOrganizationActor()`)
 * and how the organization scope guard reads it.
 *
 * No database: the login's membership and a partner's person's stored access
 * (the team repository) are mocked. Every token
 * is made at run time with obviously fake secrets set through the
 * environment; no token is written in this file. Forged tokens (another
 * secret, a role outside the enum, RS256, `alg: none`) are built with `jose`
 * directly. The environment is restored after each case.
 */
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import type { MembershipRow, PartnerPersonAccess } from "@/modules/team/repository.js";
import {
  EMBED_ACCESS_REFUSAL,
  EMBED_AUDIENCE,
  type EmbedAccessClaims,
  signEmbedAccessToken,
} from "@/modules/embed/access-token.js";
import clerkAuth from "@/plugins/clerk-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import organizationActor from "@/plugins/organization-actor.js";
import organizationScope from "@/plugins/organization-scope.js";

const { findUserMock, personMock } = vi.hoisted(() => ({
  findUserMock:
    vi.fn<(organizationId: string, clerkUserId: string) => Promise<MembershipRow | null>>(),
  personMock:
    vi.fn<
      (
        organizationId: string,
        partnerPersonId: string,
        partnerId: string,
      ) => Promise<PartnerPersonAccess | null>
    >(),
}));

// No login is linked and no invitation accepted here (team/login-link.ts):
// the login guard decides with the membership read.
vi.mock("@/modules/team/login-link.js", () => ({
  linkLoginAtFirstUse: async () => "not_configured",
  acceptInvitationAtLogin: async () => false,
}));

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: (organizationId: string, clerkUserId: string) =>
    findUserMock(organizationId, clerkUserId),
  findPartnerPersonAccess: (organizationId: string, partnerPersonId: string, partnerId: string) =>
    personMock(organizationId, partnerPersonId, partnerId),
}));

const JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const OTHER_SECRET = "test-other-jwt-secret-not-a-real-one-00";
const SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ORG = "01890000-0000-7000-8000-000000000001";
const OTHER_ORG = "01890000-0000-7000-8000-000000000002";

const CLAIMS: EmbedAccessClaims = {
  person_id: "01890000-0000-7000-8000-0000000000b1",
  partner_id: "01890000-0000-7000-8000-0000000000a1",
  organization_id: ORG,
  role: "operator",
  modules: ["diagnostic", "agenda"],
};

const MEMBERSHIP_ID = "01890000-0000-7000-8000-0000000000c1";
const LOGIN_REFUSAL = "The login has no active access to this organization";
const PERSON_REFUSAL = "The person has no active access to this organization";

/** The login's membership as the team repository reads it. */
function membership(over: Partial<MembershipRow> = {}): MembershipRow {
  return {
    membership_id: MEMBERSHIP_ID,
    person_id: "01890000-0000-7000-8000-0000000000e1",
    organization_id: ORG,
    role: "operator",
    status: "active",
    profile_id: "01890000-0000-7000-8000-0000000000f1",
    adjustments: {},
    name: "Test User",
    email: "u@example.com",
    ...over,
  };
}

/** `req.user` for the membership above. */
const LOCAL_USER = {
  id: MEMBERSHIP_ID,
  organization_id: ORG,
  role: "operator",
  email: "u@example.com",
  name: "Test User",
};

/** A partner's person's stored access. */
function personAccess(status: PartnerPersonAccess["status"] = "active"): PartnerPersonAccess {
  return {
    membership_id: "01890000-0000-7000-8000-0000000000d1",
    status,
    profile: { role: "operator", modules: [{ module: "faq", hidden: [] }] },
    adjustments: {},
  };
}

interface WhoAmI {
  actor: unknown;
  auth: unknown;
  user: unknown;
}

let app: FastifyInstance | null = null;

function stubEnv(extra: Record<string, string> = {}): void {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", JWT_SECRET);
  vi.stubEnv("EMBED_SERVICE_SECRET", SERVICE_SECRET);
  vi.stubEnv("EMBED_ACCESS_TTL_SECONDS", "");
  vi.stubEnv("CLERK_JWKS_URL", "");
  vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "");
  for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
  __resetEnvCacheForTests();
}

beforeEach(() => {
  findUserMock.mockReset();
  findUserMock.mockResolvedValue(null);
  personMock.mockReset();
  personMock.mockResolvedValue(personAccess());
  stubEnv();
});

afterEach(async () => {
  await app?.close();
  app = null;
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

async function build(): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(clerkAuth);
  await app.register(organizationActor);
  // The organization's status is read without a database here.
  await app.register(organizationScope, { readStatus: async () => "active" });
  // `user` is "unset" when the guard left it undefined, so the JSON tells it
  // apart from a null lookup.
  app.get("/actor", { preHandler: [app.requireOrganizationActor()] }, async (req) => ({
    actor: req.orgActor ?? null,
    auth: req.auth ?? null,
    user: req.user === undefined ? "unset" : req.user,
  }));
  app.get("/login", { preHandler: [app.requireClerkAuth()] }, async (req) => ({
    auth: req.auth ?? null,
  }));
  // An organization route with the actor guard and no role guard (like the
  // organization's GET), and one without an organization in the path (like
  // realtime).
  app.get(
    "/api/v1/organizations/:organization_id",
    { preHandler: [app.requireOrganizationActor(), app.requireOrganizationScope()] },
    async (req) => ({ organization_id: req.organizationId, actor: req.orgActor ?? null }),
  );
  app.get(
    "/api/v1/realtime",
    { preHandler: [app.requireOrganizationActor(), app.requireOrganizationScope()] },
    async (req) => ({ organization_id: req.organizationId }),
  );
  await app.ready();
  return app;
}

function get(
  a: FastifyInstance,
  url: string,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return a.inject({ method: "GET", url, headers });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The code and message of an error response (no request id, no details). */
function errorOf(res: LightMyRequestResponse): { code: string; message: string } {
  const { code, message } = (res.json() as { error: { code: string; message: string } }).error;
  return { code, message };
}

async function validToken(): Promise<string> {
  return (await signEmbedAccessToken(CLAIMS)).token;
}

/** A token with the embed audience, signed with `jose` directly. */
async function forge(
  over: Record<string, unknown> = {},
  secret: string = JWT_SECRET,
): Promise<string> {
  return new SignJWT({
    partner_id: CLAIMS.partner_id,
    organization_id: CLAIMS.organization_id,
    role: CLAIMS.role,
    modules: CLAIMS.modules,
    ...over,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(CLAIMS.person_id)
    .setAudience(EMBED_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(new TextEncoder().encode(secret));
}

describe("requireOrganizationActor — a partner's person", () => {
  it("sets orgActor as partner_person and leaves auth and user unset", async () => {
    const a = await build();
    const res = await get(a, "/actor", bearer(await validToken()));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual<WhoAmI>({
      actor: {
        kind: "partner_person",
        organization_id: ORG,
        role: "operator",
        actor_id: CLAIMS.person_id,
        partner_id: CLAIMS.partner_id,
        modules: ["diagnostic", "agenda"],
      },
      auth: null,
      user: "unset",
    });
    expect(findUserMock).not.toHaveBeenCalled();
    // The person's membership: one read, with the token's organization,
    // person and partner.
    expect(personMock).toHaveBeenCalledOnce();
    expect(personMock).toHaveBeenCalledWith(ORG, CLAIMS.person_id, CLAIMS.partner_id);
  });

  for (const status of ["invited", "disabled"] as const) {
    it(`refuses a person whose membership is ${status}, on the organization's GET and on realtime`, async () => {
      personMock.mockResolvedValue(personAccess(status));
      const a = await build();
      for (const url of [`/api/v1/organizations/${ORG}`, "/api/v1/realtime"]) {
        const res = await get(a, url, bearer(await validToken()));
        expect(res.statusCode, url).toBe(403);
        expect(errorOf(res), url).toEqual({ code: "FORBIDDEN", message: PERSON_REFUSAL });
      }
    });
  }

  it("refuses a person without a stored access (no row or no membership) with the same 403", async () => {
    personMock.mockResolvedValue(null);
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${ORG}`, bearer(await validToken()));
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toEqual({ code: "FORBIDDEN", message: PERSON_REFUSAL });
  });

  it("a failed read of the person's membership is a server error, never a pass", async () => {
    personMock.mockRejectedValue(new Error("example database failure"));
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${ORG}`, bearer(await validToken()));
    expect(res.statusCode).toBe(500);
    expect(errorOf(res).code).not.toBe("FORBIDDEN");
  });

  it("an active person reaches realtime in the organization of its token", async () => {
    const a = await build();
    const res = await get(a, "/api/v1/realtime", bearer(await validToken()));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ organization_id: ORG });
  });

  it("refuses with 401 an expired token, one of another secret and one with a role outside the enum", async () => {
    const a = await build();
    const expired = (await signEmbedAccessToken(CLAIMS, new Date(Date.now() - 2 * 3600_000))).token;
    for (const [label, token] of [
      ["expired", expired],
      ["another secret", await forge({}, OTHER_SECRET)],
      ["role outside the enum", await forge({ role: "superuser" })],
    ] as const) {
      const res = await get(a, "/actor", bearer(token));
      expect(res.statusCode, label).toBe(401);
      expect(errorOf(res), label).toEqual({
        code: "UNAUTHENTICATED",
        message: EMBED_ACCESS_REFUSAL,
      });
    }
  });

  it("refuses a token with the embed audience signed RS256", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    const token = await new SignJWT({
      partner_id: CLAIMS.partner_id,
      organization_id: ORG,
      role: CLAIMS.role,
      modules: CLAIMS.modules,
    })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setSubject(CLAIMS.person_id)
      .setAudience(EMBED_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);
    const a = await build();
    const res = await get(a, "/actor", bearer(token));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).message).toBe(EMBED_ACCESS_REFUSAL);
  });

  it("refuses a token with the embed audience and alg none", async () => {
    const token = new UnsecuredJWT({
      partner_id: CLAIMS.partner_id,
      organization_id: ORG,
      role: CLAIMS.role,
      modules: CLAIMS.modules,
    })
      .setSubject(CLAIMS.person_id)
      .setAudience(EMBED_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("15m")
      .encode();
    const a = await build();
    const res = await get(a, "/actor", bearer(token));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).message).toBe(EMBED_ACCESS_REFUSAL);
  });

  it("refuses an embed token when the embed secrets are absent: it goes to the login path", async () => {
    const token = await validToken();
    stubEnv({ EMBED_JWT_SECRET: "", EMBED_SERVICE_SECRET: "" });
    const a = await build();
    const res = await get(a, "/actor", bearer(token));
    expect(res.statusCode, res.body).toBe(401);
    const error = errorOf(res);
    expect(error.code).toBe("UNAUTHENTICATED");
    // The login path's refusal, not the embed one.
    expect(error.message).not.toBe(EMBED_ACCESS_REFUSAL);
  });
});

describe("requireOrganizationActor — a user with a Bevox login", () => {
  it("through the test seam sets auth, user and orgActor as bevox_user with the membership's id", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    findUserMock.mockResolvedValue(membership());
    const a = await build();
    const res = await get(a, "/actor", { "x-test-clerk-organization": ORG });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual<WhoAmI>({
      actor: {
        kind: "bevox_user",
        organization_id: ORG,
        role: "member",
        actor_id: LOCAL_USER.id,
      },
      auth: { clerk_user_id: "test_clerk_user", organization_id: ORG, role: "member" },
      user: LOCAL_USER,
    });
    expect(findUserMock).toHaveBeenCalledWith(ORG, "test_clerk_user");
  });

  it("through the test seam refuses a login with no membership (no more actor_id null)", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    const a = await build();
    const res = await get(a, "/actor", { "x-test-clerk-organization": ORG });
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res)).toEqual({ code: "FORBIDDEN", message: LOGIN_REFUSAL });
  });

  it("on an organization route without the role guard, only an active membership gets in", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    const a = await build();
    const url = `/api/v1/organizations/${ORG}`;
    const headers = { "x-test-clerk-user": "test_clerk_user" };

    findUserMock.mockResolvedValue(membership());
    const ok = await get(a, url, headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({
      organization_id: ORG,
      actor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: MEMBERSHIP_ID },
    });

    for (const [label, row] of [
      ["invited", membership({ status: "invited" })],
      ["disabled", membership({ status: "disabled" })],
      ["none", null],
      ["another organization's", membership({ organization_id: OTHER_ORG })],
    ] as const) {
      findUserMock.mockResolvedValue(row);
      const res = await get(a, url, headers);
      expect(res.statusCode, label).toBe(403);
      expect(errorOf(res), label).toEqual({ code: "FORBIDDEN", message: LOGIN_REFUSAL });
    }
  });

  it("the actor's organization is the path's: a different claim does not refuse", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    findUserMock.mockImplementation(async (organizationId) =>
      organizationId === OTHER_ORG ? membership({ organization_id: OTHER_ORG }) : null,
    );
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${OTHER_ORG}`, {
      "x-test-clerk-organization": ORG,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      organization_id: OTHER_ORG,
      actor: { kind: "bevox_user", organization_id: OTHER_ORG },
    });
    expect(findUserMock).toHaveBeenCalledWith(OTHER_ORG, "test_clerk_user");
  });

  it("on realtime, a login reaches the claim's organization with an active membership, and is refused without a claim", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    findUserMock.mockResolvedValue(membership());
    const a = await build();
    const ok = await get(a, "/api/v1/realtime", { "x-test-clerk-organization": ORG });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ organization_id: ORG });

    findUserMock.mockClear();
    const noClaim = await get(a, "/api/v1/realtime", { "x-test-clerk-user": "test_clerk_user" });
    expect(noClaim.statusCode).toBe(403);
    expect(errorOf(noClaim)).toEqual({ code: "FORBIDDEN", message: LOGIN_REFUSAL });
    expect(findUserMock).not.toHaveBeenCalled();

    findUserMock.mockResolvedValue(membership({ status: "disabled" }));
    const disabled = await get(a, "/api/v1/realtime", { "x-test-clerk-organization": ORG });
    expect(disabled.statusCode).toBe(403);
  });

  it("answers 401 with no token at all", async () => {
    const a = await build();
    const res = await get(a, "/actor");
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });

  it("sends a token that cannot be decoded to the login path, which refuses it", async () => {
    const a = await build();
    const res = await get(a, "/actor", bearer("not-a-jwt"));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).message).not.toBe(EMBED_ACCESS_REFUSAL);
  });
});

describe("requireClerkAuth — unchanged for the routes that still use it", () => {
  it("refuses a valid embed token: it never becomes a login", async () => {
    const a = await build();
    const res = await get(a, "/login", bearer(await validToken()));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect(errorOf(res).message).not.toBe(EMBED_ACCESS_REFUSAL);
  });
});

describe("requireOrganizationScope — reads the organization from orgActor", () => {
  it("lets a partner's person into its organization", async () => {
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${ORG}`, bearer(await validToken()));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ organization_id: ORG });
  });

  it("refuses a partner's person in another organization with 403 FORBIDDEN", async () => {
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${OTHER_ORG}`, bearer(await validToken()));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });

  it("prefers orgActor over the test claim header", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    const a = await build();
    const res = await get(a, `/api/v1/organizations/${OTHER_ORG}`, {
      ...bearer(await validToken()),
      "x-test-claim-organization": OTHER_ORG,
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
  });
});
