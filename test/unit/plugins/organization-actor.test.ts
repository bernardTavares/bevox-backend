/**
 * Unit test — the organization actor guard (`app.requireOrganizationActor()`)
 * and how the organization scope guard reads it.
 *
 * No database: the local user lookup of the login path is mocked. Every token
 * is made at run time with obviously fake secrets set through the
 * environment; no token is written in this file. Forged tokens (another
 * secret, a role outside the enum, RS256, `alg: none`) are built with `jose`
 * directly. The environment is restored after each case.
 */
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import type { LocalUserRow } from "@/modules/team/repository.js";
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

const { findUserMock } = vi.hoisted(() => ({
  findUserMock:
    vi.fn<(organizationId: string, clerkUserId: string) => Promise<LocalUserRow | null>>(),
}));

vi.mock("@/modules/team/repository.js", () => ({
  findLocalUser: (organizationId: string, clerkUserId: string) =>
    findUserMock(organizationId, clerkUserId),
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

const LOCAL_USER: LocalUserRow = {
  id: "01890000-0000-7000-8000-0000000000c1",
  organization_id: ORG,
  role: "operator",
  email: "u@example.com",
  name: "Test User",
};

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
  app.get(
    "/api/v1/organizations/:organization_id",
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
  it("through the test seam sets auth, user and orgActor as bevox_user with the local user's id", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    findUserMock.mockResolvedValue(LOCAL_USER);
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

  it("through the test seam sets actor_id to null when there is no local user", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    const a = await build();
    const res = await get(a, "/actor", { "x-test-clerk-organization": ORG });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual<WhoAmI>({
      actor: { kind: "bevox_user", organization_id: ORG, role: "member", actor_id: null },
      auth: { clerk_user_id: "test_clerk_user", organization_id: ORG, role: "member" },
      user: null,
    });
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
    expect(res.json()).toEqual({ organization_id: ORG });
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
