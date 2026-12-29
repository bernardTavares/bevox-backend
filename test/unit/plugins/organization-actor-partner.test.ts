/**
 * Unit test — the partner path of the organization actor guard
 * (`app.requireOrganizationActor()` with a partner key) and how the
 * organization scope guard reads it.
 *
 * No database and no Redis: the credential lookup, the `last_used_at`
 * update and the organization's owner are injected through the plugin
 * options, the organization's status through the scope plugin's option, and
 * Redis is an in-memory stand-in for the rate limiter. Keys are issued at
 * run time by `issuePartnerKey` and embed tokens are signed at run time with
 * an obviously fake secret: no key and no token is written in this file.
 */
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import type { MembershipRow, PartnerPersonAccess } from "@/modules/team/repository.js";
import { signEmbedAccessToken } from "@/modules/embed/access-token.js";
import { issuePartnerKey, type IssuedKey } from "@/modules/partners/keys.js";
import type { PartnerCredentialLookupRow } from "@/modules/partners/repository.js";
import clerkAuth from "@/plugins/clerk-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import organizationActor, { type OrganizationOwner } from "@/plugins/organization-actor.js";
import organizationScope from "@/plugins/organization-scope.js";
import partnerAuth, { PARTNER_AUTH_REFUSAL } from "@/plugins/partner-auth.js";
import rateLimit from "@/plugins/rate-limit.js";

const { findUserMock, redisMock, buckets } = vi.hoisted(() => {
  const buckets = new Map<string, number[]>();
  return {
    buckets,
    findUserMock:
      vi.fn<(organizationId: string, clerkUserId: string) => Promise<MembershipRow | null>>(),
    // The rate limiter's Lua script, in memory: a count per key and window.
    redisMock: {
      defineCommand: () => undefined,
      rateLimitSlide: async (
        key: string,
        windowMs: string,
        max: string,
        cutoff: string,
        now: string,
      ): Promise<[number, number, number]> => {
        const kept = (buckets.get(key) ?? []).filter((t) => t > Number(cutoff));
        if (kept.length >= Number(max)) {
          buckets.set(key, kept);
          return [0, kept.length, Math.floor(Number(windowMs) / 1000)];
        }
        kept.push(Number(now));
        buckets.set(key, kept);
        return [1, kept.length, Math.floor(Number(windowMs) / 1000)];
      },
    },
  };
});

vi.mock("@/modules/team/repository.js", () => ({
  findMembershipWithProfileByClerkUser: (organizationId: string, clerkUserId: string) =>
    findUserMock(organizationId, clerkUserId),
  findPartnerPersonAccess: async () => null,
}));

/** A partner's person's stored access: active, so the embed token passes the actor guard. */
const ACTIVE_PERSON: PartnerPersonAccess = {
  membership_id: "01890000-0000-7000-8000-0000000000d1",
  status: "active",
  profile: { role: "operator", modules: [] },
  adjustments: {},
};
vi.mock("@/lib/redis.js", () => ({ getRedis: () => redisMock }));

const JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const OTHER_PARTNER_ID = "01890000-0000-7000-8000-0000000000a2";
const PARTNER_PUBLIC_ID = `ptn_${"t".repeat(20)}`;
const CREDENTIAL_ID = "01890000-0000-7000-8000-0000000000c1";

const ORG_OWN = "01890000-0000-7000-8000-000000000001";
const ORG_OTHER_PARTNER = "01890000-0000-7000-8000-000000000002";
const ORG_NO_PARTNER = "01890000-0000-7000-8000-000000000003";
const ORG_DELETED = "01890000-0000-7000-8000-000000000004";
const ORG_MISSING = "01890000-0000-7000-8000-000000000005";
const ORG_DISABLED = "01890000-0000-7000-8000-000000000006";
const ORG_SUSPENDED = "01890000-0000-7000-8000-000000000007";

const OWNERS: Record<string, OrganizationOwner> = {
  [ORG_OWN]: { partner_id: PARTNER_ID, status: "active" },
  [ORG_OTHER_PARTNER]: { partner_id: OTHER_PARTNER_ID, status: "active" },
  [ORG_NO_PARTNER]: { partner_id: null, status: "active" },
  [ORG_DELETED]: { partner_id: PARTNER_ID, status: "deleted" },
  [ORG_DISABLED]: { partner_id: PARTNER_ID, status: "disabled" },
  [ORG_SUSPENDED]: { partner_id: PARTNER_ID, status: "suspended" },
};

type Lookup = (prefix: string) => Promise<PartnerCredentialLookupRow | null>;
type Touch = (credentialId: string) => Promise<void>;
type ReadOwner = (organizationId: string) => Promise<OrganizationOwner | null>;

function rowFor(
  issued: IssuedKey,
  over: Partial<PartnerCredentialLookupRow> = {},
): PartnerCredentialLookupRow {
  return {
    credential_id: CREDENTIAL_ID,
    key_hash: issued.hash,
    revoked_at: null,
    partner_id: PARTNER_ID,
    partner_public_id: PARTNER_PUBLIC_ID,
    partner_status: "active",
    ...over,
  };
}

let app: FastifyInstance | null = null;
let logLines: string[] = [];

function stubEnv(extra: Record<string, string> = {}): void {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", JWT_SECRET);
  vi.stubEnv("EMBED_SERVICE_SECRET", SERVICE_SECRET);
  vi.stubEnv("EMBED_ACCESS_TTL_SECONDS", "");
  vi.stubEnv("CLERK_JWKS_URL", "");
  vi.stubEnv("TEST_AUTH_BYPASS_ENABLED", "");
  vi.stubEnv("PARTNER_RATE_LIMIT_PER_MINUTE", "");
  for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
  __resetEnvCacheForTests();
}

beforeEach(() => {
  findUserMock.mockReset();
  findUserMock.mockResolvedValue(null);
  buckets.clear();
  stubEnv();
});

afterEach(async () => {
  await app?.close();
  app = null;
  logLines = [];
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

interface Deps {
  lookup: ReturnType<typeof vi.fn<Lookup>>;
  touch: ReturnType<typeof vi.fn<Touch>>;
  readOwner: ReturnType<typeof vi.fn<ReadOwner>>;
}

async function build(lookup: Lookup): Promise<{ app: FastifyInstance; deps: Deps }> {
  const deps: Deps = {
    lookup: vi.fn<Lookup>(lookup),
    touch: vi.fn<Touch>(async () => {}),
    readOwner: vi.fn<ReadOwner>(async (id) => OWNERS[id] ?? null),
  };
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  app = Fastify({ logger: { level: "trace", stream } });
  await app.register(errorHandlerPlugin);
  await app.register(rateLimit);
  await app.register(clerkAuth);
  await app.register(partnerAuth, { lookup: deps.lookup, touch: deps.touch });
  await app.register(organizationActor, {
    partnerAuth: { lookup: deps.lookup, touch: deps.touch },
    readOrganizationOwner: deps.readOwner,
    readPartnerPersonAccess: async () => ACTIVE_PERSON,
  });
  await app.register(organizationScope, {
    readStatus: async (id) => OWNERS[id]?.status ?? null,
  });
  app.get(
    "/api/v1/organizations/:organization_id",
    { preHandler: [app.requireOrganizationActor(), app.requireOrganizationScope()] },
    async (req) => ({
      actor: req.orgActor ?? null,
      partner: req.partner ?? null,
      organization_id: req.organizationId ?? null,
      auth: req.auth ?? null,
    }),
  );
  app.get(
    "/api/v1/realtime",
    { preHandler: [app.requireOrganizationActor(), app.requireOrganizationScope()] },
    async () => ({ ok: true }),
  );
  app.get(
    "/api/v1/organizations/:organization_id/users",
    { preHandler: [app.requireClerkAuth(), app.requireOrganizationScope()] },
    async () => ({ ok: true }),
  );
  await app.ready();
  return { app, deps };
}

function get(
  a: FastifyInstance,
  url: string,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return a.inject({ method: "GET", url, headers });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const orgUrl = (id: string) => `/api/v1/organizations/${id}`;

/** The error of a response, without its request id. */
function errorOf(res: LightMyRequestResponse): Record<string, unknown> {
  const { request_id: _ignored, ...rest } = (res.json() as { error: Record<string, unknown> })
    .error;
  return rest;
}

describe("requireOrganizationActor — a partner key", () => {
  it("makes the partner the actor of its own organization, with the key's prefix", async () => {
    const issued = issuePartnerKey();
    const { app: a, deps } = await build(async () => rowFor(issued));

    const res = await get(a, orgUrl(ORG_OWN), bearer(issued.key));

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      actor: {
        kind: "partner",
        organization_id: ORG_OWN,
        role: "",
        actor_id: PARTNER_ID,
        partner_id: PARTNER_ID,
        credential_prefix: issued.prefix,
      },
      partner: {
        id: PARTNER_ID,
        public_id: PARTNER_PUBLIC_ID,
        credential_id: CREDENTIAL_ID,
        credential_prefix: issued.prefix,
      },
      organization_id: ORG_OWN,
      auth: null,
    });
    expect(deps.lookup).toHaveBeenCalledWith(issued.prefix);
    expect(deps.readOwner).toHaveBeenCalledWith(ORG_OWN);
    expect(findUserMock).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.touch).toHaveBeenCalledWith(CREDENTIAL_ID);
  });

  it("lets the partner into a suspended organization of its own", async () => {
    const issued = issuePartnerKey();
    const { app: a } = await build(async () => rowFor(issued));
    const res = await get(a, orgUrl(ORG_SUSPENDED), bearer(issued.key));
    expect(res.statusCode, res.body).toBe(200);
  });

  it("answers the same 404 for another partner's, a partnerless, a deleted and a missing organization", async () => {
    const issued = issuePartnerKey();
    const { app: a } = await build(async () => rowFor(issued));

    for (const [label, id] of [
      ["another partner's", ORG_OTHER_PARTNER],
      ["no partner", ORG_NO_PARTNER],
      ["deleted", ORG_DELETED],
      ["does not exist", ORG_MISSING],
    ] as const) {
      const res = await get(a, orgUrl(id), bearer(issued.key));
      expect(res.statusCode, label).toBe(404);
      expect(errorOf(res), label).toEqual({
        code: "NOT_FOUND",
        message: `Organization "${id}" not found`,
        details: { resource: "Organization", id },
      });
    }
  });

  it("answers 404 for an organization id that is not a UUID, without reading it", async () => {
    const issued = issuePartnerKey();
    const { app: a, deps } = await build(async () => rowFor(issued));
    const res = await get(a, orgUrl("not-a-uuid"), bearer(issued.key));
    expect(res.statusCode, res.body).toBe(404);
    expect(errorOf(res).code).toBe("NOT_FOUND");
    expect(deps.readOwner).not.toHaveBeenCalled();
  });

  it("answers 403 ORGANIZATION_DISABLED for a disabled organization of its own (scope guard)", async () => {
    const issued = issuePartnerKey();
    const { app: a } = await build(async () => rowFor(issued));
    const res = await get(a, orgUrl(ORG_DISABLED), bearer(issued.key));
    expect(res.statusCode, res.body).toBe(403);
    expect(errorOf(res).code).toBe("ORGANIZATION_DISABLED");
  });

  it("answers the same 401 for a revoked, a disabled partner's, a malformed and an unknown key", async () => {
    const revoked = issuePartnerKey();
    const disabled = issuePartnerKey();
    const valid = issuePartnerKey();
    const unknown = issuePartnerKey();
    const { app: a, deps } = await build(async (prefix) => {
      if (prefix === revoked.prefix) return rowFor(revoked, { revoked_at: new Date() });
      if (prefix === disabled.prefix) return rowFor(disabled, { partner_status: "disabled" });
      if (prefix === valid.prefix) return rowFor(valid);
      return null;
    });

    const cases: Array<[string, string]> = [
      ["revoked", revoked.key],
      ["disabled partner", disabled.key],
      ["malformed", `${valid.key}x`],
      ["malformed head only", "bvxp_short"],
      ["unknown", unknown.key],
      ["wrong secret", `bvxp_${valid.prefix}_${unknown.key.slice(-43)}`],
    ];
    for (const [label, key] of cases) {
      const res = await get(a, orgUrl(ORG_OWN), bearer(key));
      expect(res.statusCode, label).toBe(401);
      expect(errorOf(res), label).toEqual({
        code: "UNAUTHENTICATED",
        message: PARTNER_AUTH_REFUSAL,
      });
    }
    expect(deps.readOwner).not.toHaveBeenCalled();
    expect(deps.touch).not.toHaveBeenCalled();
    // A key never reaches the login path.
    expect(findUserMock).not.toHaveBeenCalled();
  });

  it("never tries a key as a login, even with the login test seam on", async () => {
    stubEnv({ TEST_AUTH_BYPASS_ENABLED: "true" });
    const unknown = issuePartnerKey();
    const { app: a } = await build(async () => null);
    const res = await get(a, orgUrl(ORG_OWN), {
      ...bearer(unknown.key),
      "x-test-clerk-organization": ORG_OWN,
    });
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).message).toBe(PARTNER_AUTH_REFUSAL);
    expect(findUserMock).not.toHaveBeenCalled();
  });

  it("never tries a JWT as a key: an embed token stays a partner's person", async () => {
    const issued = issuePartnerKey();
    const { app: a, deps } = await build(async () => rowFor(issued));
    const { token } = await signEmbedAccessToken({
      person_id: "01890000-0000-7000-8000-0000000000b1",
      partner_id: PARTNER_ID,
      organization_id: ORG_OWN,
      role: "operator",
      modules: ["agenda"],
    });
    const res = await get(a, orgUrl(ORG_OWN), bearer(token));
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { actor: { kind: string } }).actor.kind).toBe("partner_person");
    expect(deps.lookup).not.toHaveBeenCalled();
  });

  it("is not a login on a route that takes only the login", async () => {
    const issued = issuePartnerKey();
    const { app: a, deps } = await build(async () => rowFor(issued));
    const res = await get(a, `${orgUrl(ORG_OWN)}/users`, bearer(issued.key));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect(deps.lookup).not.toHaveBeenCalled();
  });

  it("applies the per-key limit (PARTNER_RATE_LIMIT_PER_MINUTE)", async () => {
    stubEnv({ PARTNER_RATE_LIMIT_PER_MINUTE: "2" });
    const issued = issuePartnerKey();
    const { app: a } = await build(async () => rowFor(issued));

    expect((await get(a, orgUrl(ORG_OWN), bearer(issued.key))).statusCode).toBe(200);
    expect((await get(a, orgUrl(ORG_OWN), bearer(issued.key))).statusCode).toBe(200);
    const over = await get(a, orgUrl(ORG_OWN), bearer(issued.key));
    expect(over.statusCode, over.body).toBe(429);
    expect(errorOf(over).code).toBe("RATE_LIMITED");
    expect(over.headers["retry-after"]).toBeDefined();
    expect([...buckets.keys()]).toEqual([`ratelimit:partner:${CREDENTIAL_ID}`]);
  });

  it("refuses a key with 401 on a route without an organization in the path", async () => {
    const issued = issuePartnerKey();
    const { app: a, deps } = await build(async () => rowFor(issued));
    const res = await get(a, "/api/v1/realtime", bearer(issued.key));
    expect(res.statusCode, res.body).toBe(401);
    expect(errorOf(res)).toEqual({ code: "UNAUTHENTICATED", message: PARTNER_AUTH_REFUSAL });
    expect(deps.lookup).not.toHaveBeenCalled();
  });

  it("logs neither a key nor its prefix, whatever the outcome", async () => {
    const valid = issuePartnerKey();
    const revoked = issuePartnerKey();
    const unknown = issuePartnerKey();
    const { app: a } = await build(async (prefix) => {
      if (prefix === valid.prefix) return rowFor(valid);
      if (prefix === revoked.prefix) return rowFor(revoked, { revoked_at: new Date() });
      return null;
    });

    await get(a, orgUrl(ORG_OWN), bearer(valid.key));
    await get(a, orgUrl(ORG_OTHER_PARTNER), bearer(valid.key));
    await get(a, orgUrl(ORG_DISABLED), bearer(valid.key));
    await get(a, orgUrl(ORG_OWN), bearer(revoked.key));
    await get(a, orgUrl(ORG_OWN), bearer(unknown.key));
    await get(a, "/api/v1/realtime", bearer(valid.key));
    await new Promise((resolve) => setImmediate(resolve));

    const all = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const issued of [valid, revoked, unknown]) {
      expect(all).not.toContain(issued.prefix);
      expect(all).not.toContain(issued.key.slice(-43));
    }
  });
});
